import { Boom } from "@hapi/boom";
import { DisconnectReason } from "baileys";
import qrcode from "qrcode-terminal";
import { db } from "@/src/core/database.js";
import { enqueueMessage } from "@/src/core/queue.js";
import { attachEchoTracker } from "@/src/core/dispatch/echo.js";
import { deleteFolderRecursive, invalidateGroupMeta } from "@/src/utils/helper.js";
import { handleIncomingStatus } from "@/src/utils/status-saver.js";
import { logger } from "./logger.js";
import { connectionState } from "./state.js";
import {
  recordDecryptionFailure,
  resetSessionIfThresholdReached,
  emergencyResetAllSessions,
  resetSessionAndCachesToZero,
  SESSION_FAILURE_THRESHOLD,
} from "@/src/core/session-recovery.js";

export function attachConnectionEvents(sock, { authDir, usePairingCode, timers, restart }) {
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !usePairingCode) {
      logger.info("New QR Code generated. Scan the code below to pair your WhatsApp account:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      if (timers.pairingTimeout) clearTimeout(timers.pairingTimeout);
      // Saat putus, bot tidak "fresh": jangan pernah proses pesan yang masuk
      // sampai koneksi open lagi dan startedAtSec di-refresh.
      connectionState.isReady = false;
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || lastDisconnect?.error || "Unknown";
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      logger.warn(
        `Primary connection closed. Reason: ${reason} (Status Code: ${statusCode || "N/A"
        }). Reconnecting: ${shouldReconnect}`
      );

      connectionState.lastDisconnectAt = Date.now();
      const wasRegistered = Boolean(sock.authState?.creds?.registered);

      try {
        const { setPrimaryOnline, notifyOwner } = await import("@/src/services/system/health.js");
        setPrimaryOnline(false);

        if (!shouldReconnect && wasRegistered) {
          notifyOwner("Peringatan: primary bot logout, perlu pairing ulang.").catch(() => { });
        }
      } catch (_) { }

      if (!wasRegistered) {
        const is401Reject = statusCode === DisconnectReason.loggedOut;

        if (is401Reject) {
          connectionState.unregisteredFailures = 0;
          logger.warn(
            `[Pairing] Sesi pairing ditolak WhatsApp (Status 401). Membersihkan sesi lama dan meminta pairing baru...`
          );
          try {
            deleteFolderRecursive(authDir);
          } catch (e) {
            logger.error("Gagal menghapus folder sesi pairing:", e.message);
          }
          if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
          connectionState.reconnectTimer = setTimeout(() => {
            connectionState.reconnectTimer = null;
            restart().catch((err) => {
              logger.error("Gagal inisialisasi sesi pairing baru:", err);
            });
          }, 3000);
          return;
        }

        connectionState.unregisteredFailures = (connectionState.unregisteredFailures || 0) + 1;
        if (connectionState.unregisteredFailures >= 3 && (statusCode === 405 || statusCode === 401)) {
          connectionState.unregisteredFailures = 0;
          const cleaned = resetSessionAndCachesToZero(authDir);
          logger.warn(
            `[Pairing] Gagal berulang (${statusCode}). Reset total ke 0 (auth: ${cleaned.removedAuthFiles}, tmp: ${cleaned.removedTmpFiles}) dan jeda 30 detik...`
          );
          if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
          connectionState.reconnectTimer = setTimeout(() => {
            connectionState.reconnectTimer = null;
            restart().catch((err) => {
              logger.error("Gagal inisialisasi sesi pairing baru:", err);
            });
          }, 30000);
          return;
        }
        const attempt = Math.min(connectionState.unregisteredFailures - 1, 5);
        const waitMs =
          connectionState.unregisteredFailures >= 10
            ? 60000
            : Math.min(3000 * Math.pow(2, attempt), 30000) + Math.floor(Math.random() * 1000);
        logger.info(
          `Mempertahankan sesi pairing (attempt ${connectionState.unregisteredFailures}). ` +
          `Menghubungkan kembali soket dalam ${(waitMs / 1000).toFixed(1)} detik...`
        );
        if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
        connectionState.reconnectTimer = setTimeout(() => {
          connectionState.reconnectTimer = null;
          restart().catch((err) => {
            logger.error("Gagal menghubungkan kembali soket:", err);
          });
        }, waitMs);
        return;
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        logger.error(
          "[Connection] Sesi digantikan oleh koneksi lain (440 connectionReplaced). " +
          "Menghentikan auto-reconnect agar tidak bentrok. Pastikan hanya 1 instance bot yang berjalan!"
        );
        return;
      }

      if (statusCode === DisconnectReason.restartRequired) {
        logger.info("[Connection] WhatsApp meminta restart soket (515 restartRequired). Reconnecting...");
        if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
        connectionState.reconnectTimer = setTimeout(() => {
          connectionState.reconnectTimer = null;
          restart().catch((err) => {
            logger.error("Gagal restart bot (515):", err);
          });
        }, 1000);
        return;
      }

      if (shouldReconnect) {
        const attempt = Math.min(connectionState.reconnectAttempts || 0, 6);
        const baseDelay = Math.min(1000 * Math.pow(2, attempt), 30000);
        const jitter = Math.floor(Math.random() * 1000);
        const reconnectDelay = baseDelay + jitter;
        connectionState.reconnectAttempts = attempt + 1;
        logger.info(`Mencoba menghubungkan kembali (reconnect #${attempt + 1}) dalam ${(reconnectDelay / 1000).toFixed(1)} detik...`);
        if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
        connectionState.reconnectTimer = setTimeout(() => {
          connectionState.reconnectTimer = null;
          restart().catch((err) => {
            logger.error("Gagal restart bot:", err);
          });
        }, reconnectDelay);
        return;
      }

      connectionState.unregisteredFailures = 0;
      logger.error("Log out terdeteksi dari WhatsApp. Membersihkan seluruh sesi & cache ke 0...");
      resetSessionAndCachesToZero(authDir);
      logger.info("Membuat sesi baru dalam 3 detik...");
      if (connectionState.reconnectTimer) clearTimeout(connectionState.reconnectTimer);
      connectionState.reconnectTimer = setTimeout(() => {
        connectionState.reconnectTimer = null;
        restart().catch((err) => {
          logger.error("Gagal inisialisasi sesi baru:", err);
        });
      }, 3000);
    } else if (connection === "open") {
      connectionState.unregisteredFailures = 0;
      connectionState.reconnectAttempts = 0;
      // Tandai garis waktu fresh TEPAT saat koneksi siap, sebelum event messages masuk.
      connectionState.startedAtSec = Math.floor(Date.now() / 1000);
      connectionState.isReady = true;
      if (timers.pairingTimeout) clearTimeout(timers.pairingTimeout);
      logger.info("🎉 Primary Rizzer Bot BERHASIL TERHUBUNG dan sekarang ONLINE!");
      try {
        const { setPrimaryOnline, notifyOwner } = await import("@/src/services/system/health.js");
        setPrimaryOnline(true);
        if (connectionState.lastDisconnectAt && Date.now() - connectionState.lastDisconnectAt > 60 * 1000) {
          const menit = Math.round((Date.now() - connectionState.lastDisconnectAt) / 60000);
          notifyOwner(`Primary bot kembali online setelah down ±${menit} menit.`).catch(() => { });
        }
      } catch (_) { }
      connectionState.lastDisconnectAt = 0;
      if (sock.user?.id) {
        db.registerBotJid(sock.user.id);
        try {
          if (typeof db.setMainBotJid === "function") db.setMainBotJid(sock.user.id);
        } catch (_) { }
      }
    }
  });
}

export function attachWelcomeHandler(sock) {
  sock.ev.on("group-participants.update", async (update) => {
    try {
      const jid = update?.id;
      if (!jid || !jid.endsWith("@g.us")) return;

      invalidateGroupMeta(jid, sock);

      if (!db.getGroupSetting?.(jid, "welcome")) return;
      const action = update.action;
      if (action !== "add") return;
      const participants = Array.isArray(update.participants) ? update.participants : [];
      if (!participants.length) return;
      const meta = await sock.groupMetadata(jid).catch(() => null);
      const subject = meta?.subject || jid;
      for (const p of participants) {
        const num = String(p || "").split("@")[0];
        const text = `Halo @${num} 👋\nSelamat datang di *${subject}*!\nBaca deskripsi grup ya.`;
        try {
          await sock.sendMessage(jid, { text, mentions: [p] });
        } catch (err) {
          logger?.warn?.(`[Welcome] Gagal kirim pesan welcome ke ${jid} untuk ${p}: ${err?.message || err}`);
        }
      }
    } catch (_) { }
  });
}

export function attachMessageHandler(sock) {
  attachEchoTracker(sock);
  attachWelcomeHandler(sock);

  sock.ev.on("lid-mapping.update", (mapping) => {
    try {
      if (mapping && typeof mapping === "object") {
        const { lid, pn } = mapping;
        if (lid && pn) db.rememberLidPn(lid, pn);
      }
    } catch (_) { }
  });

  // Dedup pesan yang masuk dua kali (retry / sync / append).
  const seenIds = new Map();
  const SEEN_TTL_MS = 2 * 60 * 1000;
  const SEEN_MAX = 2000;

  function isDuplicate(id) {
    const now = Date.now();
    if (seenIds.size > SEEN_MAX) {
      for (const [key, ts] of seenIds) if (now - ts > SEEN_TTL_MS) seenIds.delete(key);
    }
    const prev = seenIds.get(id);
    if (prev && now - prev < SEEN_TTL_MS) return true;
    seenIds.set(id, now);
    return false;
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") {
      if (messages?.length) {
        logger.info(`[Upsert Skip] type=${type}, count=${messages.length}`);
      }
      return;
    }
    if (!connectionState.isReady || !connectionState.startedAtSec) {
      logger.warn(`[Upsert Skip] not ready (isReady=${connectionState.isReady}, startedAtSec=${connectionState.startedAtSec})`);
      return;
    }

    for (const msg of messages) {
      try {
        if (!msg.key || !msg.key.remoteJid || !msg.key.id) continue;
        if (isDuplicate(msg.key.id)) continue;
        const rjid = msg.key.remoteJid;
        if (rjid === "status@broadcast") {
          const autoRead = Boolean(db.getSettings?.()?.autoRead);
          handleIncomingStatus(sock, msg, autoRead).catch(() => { });
          continue;
        }
        if (rjid.endsWith("@newsletter") || rjid.endsWith("@broadcast")) continue;

        try {
          const pLid = msg.key.participant?.endsWith("@lid")
            ? msg.key.participant
            : msg.key.remoteJid?.endsWith("@lid")
              ? msg.key.remoteJid
              : null;
          const pPn = [msg.key.participantPn, msg.key.participantAlt, msg.key.remoteJidAlt, msg.key.senderPn].find(
            (x) => typeof x === "string" && x.endsWith("@s.whatsapp.net")
          );
          if (pLid && pPn) {
            db.rememberLidPn(pLid, pPn);
          }
        } catch (_) { }

        if (msg.message?.deviceSentMessage?.message) {
          msg.message = msg.message.deviceSentMessage.message;
        }
        if (msg.message?.ephemeralMessage?.message) {
          msg.message = msg.message.ephemeralMessage.message;
        }
        if (msg.message?.viewOnceMessage?.message) {
          msg.message = msg.message.viewOnceMessage.message;
        }
        if (msg.message?.viewOnceMessageV2?.message) {
          msg.message = msg.message.viewOnceMessageV2.message;
        }

        const rawMsg = msg.message;
        if (rawMsg) {
          if (
            rawMsg.protocolMessage ||
            rawMsg.reactionMessage ||
            rawMsg.pollUpdateMessage ||
            rawMsg.senderKeyDistributionMessage
          ) {
            continue;
          }
        }

        // Filter "fresh": tolak semua pesan yang timestamp-nya lebih tua dari
        // saat koneksi open. Pesan sebelum bot aktif = history, bukan perintah baru.
        const ts = Number(msg.messageTimestamp);
        if (Number.isFinite(ts) && ts > 0) {
          const sender = msg.key.participant || rjid;
          const isOwnerSender =
            Boolean(msg.key.fromMe) ||
            db.isOwner(sender) ||
            db.isOwner(rjid) ||
            (sock?.user?.id && db.sameUser(sender, sock.user.id)) ||
            (sock?.user?.lid && db.sameUser(sender, sock.user.lid));

          // Owner boleh kirim sedikit sebelum open (misal HP/VPS clock skew), user biasa tidak.
          const startupBase = connectionState.startedAtSec;
          const backfillSec = isOwnerSender ? 60 : 5;
          if (ts < startupBase - backfillSec) continue;

          const ageMs = Date.now() - ts * 1000;
          const maxAgeMs = isOwnerSender ? 5 * 60 * 1000 : 60 * 1000;
          if (ageMs > maxAgeMs) continue;
        }

        const stubType = Number(msg.messageStubType) || 0;
        const stubStr = String(msg.messageStubType || "").toLowerCase();
        const isDecryptionFailure = stubType === 2 || stubStr === "ciphertext";

        const preview =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          msg.message?.imageMessage?.caption ||
          (msg.message ? `[${Object.keys(msg.message)[0]}]` : isDecryptionFailure ? "[CIPHERTEXT]" : "");
        if (preview && !preview.startsWith("[protocolMessage]") && !preview.startsWith("[reactionMessage]")) {
          logger.info(`[Msg In] ${rjid} (fromMe=${Boolean(msg.key.fromMe)}): ${String(preview).slice(0, 60)}`);
        }

        try {
          const autoRead = Boolean(db.getSettings?.()?.autoRead);
          if (autoRead && !msg.key.fromMe) {
            sock.readMessages([msg.key]).catch(() => { });
          }
        } catch (_) { }

        if (isDecryptionFailure) {
          const senderJid = msg.key.participant || msg.key.remoteJid;
          const decryptErr =
            Array.isArray(msg.messageStubParameters) && msg.messageStubParameters.length > 0
              ? String(msg.messageStubParameters[0] || "")
              : "Decryption failure (Ciphertext)";

          const failureCount = recordDecryptionFailure(senderJid, decryptErr);
          if (failureCount) {
            logger.warn(
              `[Session] Gagal dekripsi dari ${senderJid} (${failureCount}/${SESSION_FAILURE_THRESHOLD}): ${decryptErr}`
            );
            await resetSessionIfThresholdReached(senderJid, sock, failureCount);
            continue;
          }
        }

        if (!msg.message && !isDecryptionFailure) {
          continue;
        }

        enqueueMessage(sock, msg, logger);
      } catch (err) {
        logger?.error?.(`[Message Handler Error] ${err?.stack || err?.message || err}`);
      }
    }
  });
}
