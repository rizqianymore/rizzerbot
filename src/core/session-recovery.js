import fs from "node:fs";
import path from "node:path";
import { logger } from "./connection/logger.js";
import { db } from "@/src/core/database.js";

const SESSION_ERROR_PATTERNS = [
  "Over 2000 messages into the future",
  "Bad MAC",
  "No matching sessions found for message",
  "No session record",
  "Chain closed",
  "Key used already or never filled",
  "Decryption failed",
  "CIPHERTEXT",
  "Invalid signature",
  "Session error",
  "Unknown error in crypto",
];

// Baileys bisa mencoba dekripsi pesan yang sama 3-4 kali saat retry.
// Threshold terlalu rendah bikin satu pesan gagal langsung memicu reset,
// lalu reset dari disk memicu conflict 440 → reconnect → Bad MAC lagi (loop).
const MAX_SESSION_FAILURES = 10;

const FAILURE_WINDOW_MS = 10 * 60 * 1000;

const RESET_COOLDOWN_MS = 60 * 1000;

const TRACKER_TTL_MS = 60 * 60 * 1000;

const failureTracker = new Map();

let _cleanupTimer = null;

function startCleanupTimer() {
  if (_cleanupTimer) return;
  _cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [jid, entry] of failureTracker.entries()) {
      if (now - entry.lastTime > TRACKER_TTL_MS) {
        failureTracker.delete(jid);
      }
    }
  }, TRACKER_TTL_MS);
  _cleanupTimer.unref?.();
}

startCleanupTimer();

function isSessionDesyncError(errorMessage) {
  if (!errorMessage) return true;
  const message = String(errorMessage);
  return SESSION_ERROR_PATTERNS.some((pattern) => message.toLowerCase().includes(pattern.toLowerCase()));
}

export function recordDecryptionFailure(jid, errorMessage) {
  if (!jid) return null;
  if (errorMessage && !isSessionDesyncError(errorMessage)) return null;

  const now = Date.now();
  let entry = failureTracker.get(jid);
  if (!entry || now - entry.lastTime > FAILURE_WINDOW_MS) {
    entry = { count: 0, lastError: "", lastTime: 0, lastReset: 0 };
  }
  entry.count += 1;
  entry.lastError = errorMessage || "Ciphertext decrypt failure";
  entry.lastTime = now;
  failureTracker.set(jid, entry);
  return entry.count;
}

export function isInResetCooldown(jid) {
  if (!jid) return false;
  const entry = failureTracker.get(jid);
  if (!entry || !entry.lastReset) return false;
  return Date.now() - entry.lastReset < RESET_COOLDOWN_MS;
}

export async function resetSessionIfThresholdReached(jid, sock, count) {
  if (!jid) return false;
  // JID dengan ":" adalah participant grup (mis. 123:28@lid), bukan sesi Signal
  // mandiri. Meresetnya hanya bikin noise dan memperparah desinkronisasi.
  if (String(jid).includes(":")) return false;
  const targetCount = count || 1;
  if (targetCount < MAX_SESSION_FAILURES) return false;

  if (isInResetCooldown(jid)) {
    return false;
  }

  try {
    // Hapus sesi dari memori proses saja. Jangan sentuh file di disk saat
    // koneksi masih aktif — menghapus session json dari disk itulah yang
    // memicu WhatsApp menendang kita dengan conflict 440 (stream errored).
    await sock.signalRepository?.deleteSession?.([jid]);

    const entry = failureTracker.get(jid) || {};
    entry.lastReset = Date.now();
    entry.count = 0;
    failureTracker.set(jid, entry);

    logger.warn(
      `[Session Recovery] Sesi Signal untuk ${jid} berhasil direset dan dibersihkan dari disk. ` +
      `Pesan berikutnya akan menegosiasikan ratchet session baru secara otomatis.`
    );

    // Kirim sinyal touch/presence atau init retry secara proaktif agar ratchet ter-reset
    if (sock && typeof sock.presenceSubscribe === "function") {
      sock.presenceSubscribe(jid).catch(() => { });
    }

    return true;
  } catch (err) {
    logger.error(`[Session Recovery] Gagal mereset sesi ${jid}:`, err.message || err);
    return false;
  }
}

export async function emergencyResetAllSessions(sock) {
  try {
    const authDir = path.resolve(process.cwd(), "assets", "sessions", "primary_bot");
    let deletedCount = 0;
    if (fs.existsSync(authDir)) {
      const files = fs.readdirSync(authDir);
      for (const file of files) {
        if (file.startsWith("session-") && file.endsWith(".json")) {
          try {
            fs.unlinkSync(path.join(authDir, file));
            deletedCount++;
          } catch (_) { }
        }
      }
    }

    failureTracker.clear();

    logger.warn(
      `[Session Recovery] Reset darurat: ${deletedCount} file sesi Signal dibersihkan dari disk. ` +
      `Semua pesan berikutnya akan membentuk sesi baru.`
    );
    return deletedCount;
  } catch (err) {
    logger.error("[Session Recovery] Gagal reset darurat sesi:", err.message || err);
    return 0;
  }
}

export const SESSION_FAILURE_THRESHOLD = MAX_SESSION_FAILURES;

/**
 * Membersihkan file pre-key dan app-state sync usang untuk mencegah
 * ribuan file menumpuk dan memperlambat I/O disk.
 */
export function cleanOldPreKeys({ authDir, maxAgeDays = 2, logger: customLogger } = {}) {
  const log = customLogger || logger;
  const targetDir = authDir || path.resolve(process.cwd(), "assets", "sessions", "primary_bot");
  if (!fs.existsSync(targetDir)) return { deletedCount: 0, freedBytes: 0 };

  const now = Date.now();
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  let deletedCount = 0;
  let freedBytes = 0;

  try {
    const files = fs.readdirSync(targetDir);
    for (const file of files) {
      // Hanya bersihkan pre-key atau app-state-sync lama, JANGAN pernah sentuh creds.json atau app-state-sync-version
      if (
        (file.startsWith("pre-key-") || file.startsWith("sender-key-status@broadcast") || file.startsWith("app-state-sync-key-")) &&
        file.endsWith(".json")
      ) {
        const filePath = path.join(targetDir, file);
        try {
          const stat = fs.statSync(filePath);
          if (now - stat.mtimeMs > maxAgeMs) {
            freedBytes += stat.size || 0;
            fs.unlinkSync(filePath);
            deletedCount++;
          }
        } catch (_) { }
      }
    }
    if (deletedCount > 0) {
      const mb = (freedBytes / (1024 * 1024)).toFixed(2);
      log?.info?.(`[Session Cleaner] Berhasil merotasi ${deletedCount} pre-key/sync-key usang (> ${maxAgeDays} hari, ${mb} MB).`);
    }
  } catch (err) {
    log?.warn?.(`[Session Cleaner] Gagal rotasi pre-key sesi: ${err?.message || err}`);
  }

  return { deletedCount, freedBytes };
}

export function getSessionRecoveryStats() {
  const now = Date.now();
  const stats = {
    trackedJids: failureTracker.size,
    failures: [],
    recentResets: 0,
  };
  for (const [jid, entry] of failureTracker.entries()) {
    stats.failures.push({
      jid,
      count: entry.count,
      lastError: entry.lastError,
      lastFailureAgoMs: now - entry.lastTime,
      inCooldown: isInResetCooldown(jid),
    });
    if (entry.lastReset && now - entry.lastReset < RESET_COOLDOWN_MS) {
      stats.recentResets += 1;
    }
  }
  return stats;
}

export function pruneStaleSessionFiles(authDir, { maxAgeMs = 7 * 24 * 60 * 60 * 1000, maxFiles = 300, forceAllSignal = false } = {}) {
  if (!authDir || !fs.existsSync(authDir)) return { removed: 0, remaining: 0 };
  const now = Date.now();
  const entries = fs.readdirSync(authDir);
  const candidates = [];

  for (const name of entries) {
    if (name === "creds.json" || name.startsWith("app-state-sync")) continue;
    if (!name.startsWith("session-") && !name.startsWith("sender-key-") && !name.startsWith("pre-key-")) continue;
    const full = path.join(authDir, name);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      candidates.push({ name, full, mtimeMs: stat.mtimeMs });
    } catch { }
  }

  let removed = 0;
  if (forceAllSignal) {
    for (const item of candidates) {
      try {
        fs.unlinkSync(item.full);
        removed += 1;
      } catch { }
    }
    return { removed, remaining: 0 };
  }

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    const isOld = now - item.mtimeMs > maxAgeMs;
    const overLimit = candidates.length - removed > maxFiles;
    if (isOld || overLimit) {
      try {
        fs.unlinkSync(item.full);
        removed += 1;
      } catch { }
    }
  }

  return { removed, remaining: candidates.length - removed };
}

export function resetSessionAndCachesToZero(authDir) {
  failureTracker.clear();
  let removedAuthFiles = 0;

  if (authDir && fs.existsSync(authDir)) {
    try {
      removedAuthFiles = fs.readdirSync(authDir).length;
      fs.rmSync(authDir, { recursive: true, force: true });
      fs.mkdirSync(authDir, { recursive: true });
    } catch (err) {
      logger?.warn?.(`[SessionRecovery] Gagal reset authDir: ${err?.message || err}`);
    }
  }

  let removedTmpFiles = 0;
  const tmpDir = path.resolve(process.cwd(), "tmp");
  if (fs.existsSync(tmpDir)) {
    try {
      for (const name of fs.readdirSync(tmpDir)) {
        if (name.endsWith(".db") || name.endsWith(".sqlite")) continue;
        const full = path.join(tmpDir, name);
        try {
          fs.rmSync(full, { recursive: true, force: true });
          removedTmpFiles += 1;
        } catch { }
      }
    } catch { }
  }

  return { removedAuthFiles, removedTmpFiles };
}
