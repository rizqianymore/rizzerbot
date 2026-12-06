import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  Browsers,
  fetchLatestWaWebVersion,
} from "baileys";
import pino from "pino";
import path from "path";
import fs from "fs";
import { logger } from "@/src/core/connection.js";
import { db } from "@/src/core/database.js";
import { attachEchoTracker } from "@/src/core/dispatch/echo.js";
import { deleteFolderRecursive } from "@/src/utils/helper.js";
import { createTtlCache } from "@/src/utils/ttl-cache.js";
import { subBots, baseSessionsDir } from "./store.js";
import { setupSubBotEvents } from "./events.js";

function teardownSubBot(botId) {
  const existing = subBots.get(botId);
  if (!existing) return false;
  try {
    existing.sock?.ev?.removeAllListeners?.("connection.update");
    existing.sock?.ev?.removeAllListeners?.("messages.upsert");
    existing.sock?.ev?.removeAllListeners?.("creds.update");
    existing.sock?.end?.();
  } catch (_) {}
  subBots.delete(botId);
  return true;
}

export async function createSubBot(number, onPairingCode, assignedOwner = null) {
  const cleanNumber = number.replace(/[^0-9]/g, "");
  if (!cleanNumber || cleanNumber.length < 8) {
    throw new Error("Nomor WhatsApp tidak valid! Gunakan format internasional (contoh: 628xxx).");
  }

  const botId = `sub_${cleanNumber}`;
  const existing = subBots.get(botId);
  if (existing) {
    if (existing.status === "online") {
      throw new Error(`Bot dengan nomor ${cleanNumber} sudah aktif online!`);
    }
    teardownSubBot(botId);
  }

  const sessionDir = path.join(baseSessionsDir, botId);
  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  const credsPath = path.join(sessionDir, "creds.json");
  if (fs.existsSync(credsPath)) {
    try {
      const stats = fs.statSync(credsPath);
      if (stats.size === 0) throw new Error("creds.json kosong");
      const parsed = JSON.parse(fs.readFileSync(credsPath, "utf-8"));
      if (!parsed || typeof parsed !== "object" || !parsed.noiseKey) {
        throw new Error("Format creds subbot korup");
      }
    } catch (err) {
      logger.warn(`[SubBot ${cleanNumber}] Sesi lama rusak (${err.message}). Mereset sesi subbot...`);
      deleteFolderRecursive(sessionDir);
      fs.mkdirSync(sessionDir, { recursive: true });
    }
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const latestWa = await fetchLatestWaWebVersion().catch(() => null);
  const version =
    latestWa?.isLatest && Array.isArray(latestWa?.version) && latestWa.version.length === 3
      ? latestWa.version
      : [2, 3000, 1057583332];

  const subbotLogger = pino({ level: "silent" });
  const msgRetryCounterCache = createTtlCache({ ttlMs: 15 * 60 * 1000, max: 1000 });
  const messageStore = createTtlCache({ ttlMs: 10 * 60 * 1000, max: 300 });
  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, subbotLogger),
    },
    logger: subbotLogger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: true,
    syncFullHistory: false,
    msgRetryCounterCache,
    getMessage: async (key) => {
      if (!key?.id) return undefined;
      return messageStore.get(`${key.remoteJid || ""}:${key.id}`) || messageStore.get(key.id);
    },
    generateHighQualityLinkPreview: false,
    shouldIgnoreJid: (jid) => jid?.endsWith("@broadcast") && jid !== "status@broadcast",
    keepAliveIntervalMs: 15000,
    connectTimeoutMs: 90000,
    defaultQueryTimeoutMs: 90000,
    emitOwnEvents: true,
    maxMsgRetryCount: 5,
    autoFollowNewsletterOnConnect: false,
  });

  sock.isSubBot = true;
  sock.subBotNumber = cleanNumber;
  sock.ev.on("messages.upsert", ({ messages }) => {
    if (!Array.isArray(messages)) return;
    for (const m of messages) {
      if (m?.key?.id && m?.message) {
        messageStore.set(`${m.key.remoteJid || ""}:${m.key.id}`, m.message);
        messageStore.set(m.key.id, m.message);
      }
    }
  });
  attachEchoTracker(sock);

  const botEntry = {
    id: botId,
    number: cleanNumber,
    sock,
    status: "connecting",
    startedAt: Date.now(),
  };
  subBots.set(botId, botEntry);

  const targetJid = `${cleanNumber}@s.whatsapp.net`;
  db.registerBotJid(targetJid);

  const seed = {
    botName: `SubBot (+${cleanNumber})`,
  };
  if (assignedOwner) {
    const normOwner = db.normalizeJid(assignedOwner);
    if (normOwner) seed.ownerNumber = normOwner;
  }
  db.ensureSubStore(targetJid, seed);

  setupSubBotEvents({
    sock,
    botEntry,
    cleanNumber,
    botId,
    sessionDir,
    saveCreds,
    onPairingCode,
    reconnectFn: () => createSubBot(cleanNumber, onPairingCode, assignedOwner),
  });

  return botEntry;
}

export async function stopSubBot(identifier) {
  const clean = String(identifier || "").replace(/[^0-9]/g, "");
  const botId = clean ? `sub_${clean}` : String(identifier || "");
  teardownSubBot(botId);
  try {
    db.invalidateSubDigitsCache();
  } catch (_) {}

  try {
    deleteFolderRecursive(path.join(baseSessionsDir, botId));
  } catch (_) {}

  return true;
}
