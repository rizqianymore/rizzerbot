import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  Browsers,
  fetchLatestWaWebVersion,
} from "baileys";
import pino from "pino";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { loadPlugins } from "@/src/core/loader.js";
import { db } from "@/src/core/database.js";
import { startAutoCleanInterval } from "@/src/utils/cleaner.js";
import { deleteFolderRecursive } from "@/src/utils/helper.js";
import { createTtlCache } from "@/src/utils/ttl-cache.js";
import { logger } from "./logger.js";
import { connectionState } from "./state.js";
import { attachConnectionEvents, attachMessageHandler } from "./handlers.js";
import { startKeepAlive, startStabilityWatchdog } from "./keepalive.js";
import { recordDecryptionFailure, resetSessionIfThresholdReached, pruneStaleSessionFiles } from "@/src/core/session-recovery.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const STABLE_WA_VERSION = [2, 3000, 1057583332];

export async function startBot() {
  if (connectionState.isStarting) {
    logger.warn("startBot is already initializing in the background. Skipping redundant call.");
    return connectionState.primarySock;
  }
  connectionState.isStarting = true;
  connectionState.isReady = false;
  connectionState.startedAtSec = 0;

  if (connectionState.reconnectTimer) {
    clearTimeout(connectionState.reconnectTimer);
    connectionState.reconnectTimer = null;
  }

  if (connectionState.primarySock) {
    try {
      connectionState.primarySock.ev.removeAllListeners();
      connectionState.primarySock.end();
    } catch (_) { }
    connectionState.primarySock = null;
  }
  try {
    connectionState.keepAliveStop?.();
  } catch (_) { }
  connectionState.keepAliveStop = null;
  try {
    connectionState.stabilityStop?.();
  } catch (_) { }
  connectionState.stabilityStop = null;

  try {
    const activeSettings = db.getSettings();

    if (!connectionState.isPluginsLoaded) {
      await loadPlugins();
      connectionState.isPluginsLoaded = true;
    }

    if (!connectionState.cleanIntervalStarted) {
      connectionState.cleanIntervalStarted = true;
      startAutoCleanInterval(logger);
    }

    const authDir = path.join(__dirname, "..", "..", "..", "assets", "sessions", "primary_bot");
    if (!fs.existsSync(authDir)) {
      fs.mkdirSync(authDir, { recursive: true });
    }
    const pruned = pruneStaleSessionFiles(authDir);
    if (pruned.removed > 0) {
      logger.info(`[SessionRecovery] Membersihkan ${pruned.removed} file sesi lama (sisa: ${pruned.remaining}).`);
    }

    const credsPath = path.join(authDir, "creds.json");
    if (fs.existsSync(credsPath)) {
      try {
        const stats = fs.statSync(credsPath);
        if (stats.size === 0) {
          throw new Error("creds.json kosong");
        }
        const parsed = JSON.parse(fs.readFileSync(credsPath, "utf-8"));
        if (!parsed || typeof parsed !== "object" || !parsed.noiseKey) {
          throw new Error("Format creds.json korup");
        }

        if (!parsed.registered && parsed.me) {
          delete parsed.me;
          fs.writeFileSync(credsPath, JSON.stringify(parsed, null, 2));
        }
      } catch (err) {
        logger.warn(
          `Sesi lama tidak valid (${err.message}). Menghapus sesi lama dan membuat sesi baru secara bersih...`
        );
        deleteFolderRecursive(authDir);
        fs.mkdirSync(authDir, { recursive: true });
      }
    }

    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    if (state.creds && !state.creds.registered && state.creds.me) {
      delete state.creds.me;
    }

    let waVersion = STABLE_WA_VERSION;
    try {
      const latest = await fetchLatestWaWebVersion();
      if (latest?.isLatest && Array.isArray(latest?.version) && latest.version.length === 3) {
        waVersion = latest.version;
      }
    } catch (_) { }

    logger.info(`Initializing Rizzer Bot connection (WA Version: ${waVersion.join(".")})...`);

    const usePairingCode = activeSettings.usePairingCode;
    const msgRetryCounterCache = createTtlCache({ ttlMs: 15 * 60 * 1000, max: 2000 });
    const messageStore = createTtlCache({ ttlMs: 10 * 60 * 1000, max: 500 });
    const groupMetaCache = createTtlCache({ ttlMs: 5 * 60 * 1000, max: 300 });

    let sockInstance = null;
    let _lastWarningTarget = "";
    let _lastWarningTime = 0;
    let _suppressedWarningCount = 0;

    const baileysPino = pino(
      { level: "warn" },
      {
        write(str) {
          try {
            const data = JSON.parse(str);
            const msg = data.msg || "";
            if (
              msg.includes("failed to decrypt") ||
              msg.includes("Failed to decrypt") ||
              msg.includes("Session error")
            ) {
              const target = data.author || data.sender;
              const errText = data.err?.message || msg;
              const now = Date.now();

              // Throttle log spam jika target yang sama membanjiri dalam beberapa detik
              if (target && target === _lastWarningTarget && now - _lastWarningTime < 3000) {
                _suppressedWarningCount++;
              } else {
                if (_suppressedWarningCount > 0) {
                  logger.warn(`[Baileys Session Warning] (${_suppressedWarningCount} peringatan duplikat serupa disembunyikan)`);
                  _suppressedWarningCount = 0;
                }
                logger.warn(`[Baileys Session Warning] ${msg}${target ? ` (target: ${target})` : ""}`);
                _lastWarningTarget = target || "";
                _lastWarningTime = now;
              }

              if (target && sockInstance) {
                const failCount = recordDecryptionFailure(target, errText);
                resetSessionIfThresholdReached(target, sockInstance, failCount || 1).catch(() => { });
              }
            }
          } catch (_) { }
        },
      }
    );

    const sock = makeWASocket({
      version: waVersion,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysPino),
      },
      logger: baileysPino,
      printQRInTerminal: !usePairingCode,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: activeSettings.autoOnline,
      syncFullHistory: false,
      msgRetryCounterCache,
      getMessage: async (key) => {
        if (!key?.id) return undefined;
        return messageStore.get(`${key.remoteJid || ""}:${key.id}`) || messageStore.get(key.id);
      },
      cachedGroupMetadata: async (jid) => {
        if (!jid) return undefined;
        return groupMetaCache.get(jid);
      },
      generateHighQualityLinkPreview: false,
      shouldIgnoreJid: (jid) => jid?.endsWith("@broadcast") && jid !== "status@broadcast",
      keepAliveIntervalMs: 20000,
      // Timeout lebih pendek = gagal cepat & reconnect cepat, bukan bot "nyala tapi diam".
      connectTimeoutMs: 20000,
      defaultQueryTimeoutMs: 20000,
      // Izinkan event pesan dari akun sendiri (fromMe=true) agar mode self tetap jalan;
      // echo balasan bot sendiri sudah difilter oleh isBotEchoMessage di access.js.
      emitOwnEvents: true,
      fireInitQueries: true,
      retryRequestDelayMs: 350,
      maxMsgRetryCount: 5,
      autoFollowNewsletterOnConnect: false,
    });

    sockInstance = sock;
    connectionState.primarySock = sock;

    sock.ev.on("creds.update", saveCreds);
    const timers = { pairingTimeout: null };

    if (usePairingCode && !sock.authState?.creds?.registered) {
      const rawNumber =
        activeSettings.pairingNumber ||
        activeSettings.ownerNumber ||
        process.env.PAIRING_NUMBER ||
        process.env.OWNER_NUMBER;
      const phoneNumber = String(rawNumber || "").replace(/\D/g, "");

      if (!phoneNumber || phoneNumber.length < 8) {
        logger.error("Nomor pairing tidak valid di config/settings.js!");
      } else {
        const requestPairing = async () => {
          if (sock.authState?.creds?.registered) {
            return;
          }

          try {
            logger.info(`Meminta kode pairing untuk: +${phoneNumber}...`);
            const code = await sock.requestPairingCode(phoneNumber);
            console.log(`🔑 \x1b[1m\x1b[32mYOUR WHATSAPP PAIRING CODE:\x1b[0m \x1b[1m\x1b[4m\x1b[33m${code}\x1b[0m 🔑`);
            console.log(`   Masukkan di WhatsApp → Perangkat Tertaut → Tautkan dengan nomor telepon.`);
          } catch (err) {
            logger.warn(`Gagal meminta kode pairing (${err?.message || err}). Mencoba lagi dalam 10 detik...`);
            timers.pairingTimeout = setTimeout(requestPairing, 10000);
          }
        };

        timers.pairingTimeout = setTimeout(requestPairing, 3000);
      }
    }

    attachConnectionEvents(sock, { authDir, usePairingCode, timers, restart: () => startBot() });

    sock.isSubBot = false;
    sock.ev.on("messages.upsert", ({ messages }) => {
      if (!Array.isArray(messages)) return;
      for (const m of messages) {
        if (m?.key?.id && m?.message) {
          messageStore.set(`${m.key.remoteJid || ""}:${m.key.id}`, m.message);
          messageStore.set(m.key.id, m.message);
        }
      }
    });
    sock.ev.on("groups.update", (updates) => {
      if (!Array.isArray(updates)) return;
      for (const u of updates) {
        if (u?.id) groupMetaCache.delete?.(u.id);
      }
    });
    attachMessageHandler(sock);
    connectionState.keepAliveStop = startKeepAlive(sock, { logger, restart: () => startBot() });
    if (!connectionState.stabilityStop) {
      connectionState.stabilityStop = startStabilityWatchdog({ logger });
    }

    connectionState.isStarting = false;
    return sock;
  } catch (error) {
    connectionState.isStarting = false;
    logger.error("Fatal error during startBot initialization:", error);
    if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
    connectionState.reconnectTimer = setTimeout(() => {
      connectionState.reconnectTimer = null;
      startBot().catch(() => { });
    }, 5000);
    return null;
  }
}
