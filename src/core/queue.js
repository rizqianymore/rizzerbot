import { handleMessage } from "@/src/core/handler.js";
import { db } from "@/src/core/database.js";

function getSockJid(sock) {
  try {
    const jid = db.normalizeJid(sock?.user?.id || "");
    if (jid) return jid;
  } catch (_) {}
  return "";
}

function getTaskBotJid(sock) {
  const jid = getSockJid(sock);
  if (jid) return jid;
  if (sock?.isSubBot && sock?.subBotNumber) {
    return db.normalizeJid(`${String(sock.subBotNumber).replace(/\D/g, "")}@s.whatsapp.net`);
  }
  return "";
}

const chatQueues = new Map();
const QUEUE_DELAY_MS = 0;

const MAX_CONCURRENT_PER_CHAT = 3;

const TASK_TIMEOUT_MS = 60000;
// Pesan yang sudah lebih tua dari ini tidak layak diproses — terutama setelah
// reconnect, antrean bisa berisi sisa pesan lama yang bikin bot kerasa lelet.
const STALE_TASK_MS = 60 * 1000;

function isStale(task, now = Date.now()) {
  const ts = Number(task.msg?.messageTimestamp);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  return now - ts * 1000 > STALE_TASK_MS;
}

async function runTask(key, task, logger) {
  const { sock, msg } = task;
  let timer;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Queue task execution timeout (60s)")), TASK_TIMEOUT_MS);
    });
    await Promise.race([
      db.runWithBot(getTaskBotJid(sock), () => handleMessage(sock, msg, logger)),
      timeoutPromise,
    ]);
  } catch (err) {
    if (logger) {
      logger.error(`[Queue Error] Failed to handle message in ${key}:`, err?.message || err);
    } else {
      console.error(`[Queue Error] Failed to handle message in ${key}:`, err?.message || err);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pumpQueue(key, logger) {
  const queue = chatQueues.get(key);
  if (!queue) return;
  while (queue.active < MAX_CONCURRENT_PER_CHAT && queue.head < queue.tasks.length) {
    const task = queue.tasks[queue.head++];

    if (queue.head > 50 && queue.head > queue.tasks.length / 2) {
      queue.tasks = queue.tasks.slice(queue.head);
      queue.head = 0;
    }

    // Buang task basi tanpa menjalankan handler / tanpa menunggu timeout 60 detik.
    if (isStale(task)) continue;

    queue.active += 1;
    runTask(key, task, logger).finally(() => {
      const q = chatQueues.get(key);
      if (!q) return;
      q.active -= 1;
      if (q.head < q.tasks.length) {
        if (QUEUE_DELAY_MS > 0) {
          setTimeout(() => pumpQueue(key, logger), QUEUE_DELAY_MS);
        } else {
          pumpQueue(key, logger);
        }
      } else if (q.active <= 0) {
        chatQueues.delete(key);
      }
    });
  }

  // Kalau semua task ternyata basi dan tidak ada yang aktif, hapus antrean.
  if (queue.active <= 0 && queue.head >= queue.tasks.length) {
    chatQueues.delete(key);
  }
}

function getSockIdentity(sock) {
  const jid = getSockJid(sock);
  if (jid) return jid;
  if (sock?.isSubBot) return `sub_${sock?.subBotNumber || "unknown"}`;
  return "main";
}

function getQueueKey(sock, remoteJid) {
  return `${getSockIdentity(sock)}::${remoteJid}`;
}

const MAX_QUEUE_PER_CHAT = 50;

export function enqueueMessage(sock, msg, logger) {
  if (!msg.key || !msg.key.remoteJid) return;
  if (isStale(msg)) return;

  const key = getQueueKey(sock, msg.key.remoteJid);

  if (!chatQueues.has(key)) {
    chatQueues.set(key, {
      tasks: [],
      head: 0,
      active: 0,
    });
  }

  const queue = chatQueues.get(key);
  const pending = queue.tasks.length - queue.head;
  if (pending >= MAX_QUEUE_PER_CHAT) {
    if (logger) {
      logger.warn(
        `[Queue Overflow] Chat ${key} exceeded max queue capacity (${MAX_QUEUE_PER_CHAT}). Dropping oldest task.`
      );
    }
    queue.head++;
    if (queue.head > 50 && queue.head > queue.tasks.length / 2) {
      queue.tasks = queue.tasks.slice(queue.head);
      queue.head = 0;
    }
  }

  try {
    const sender = msg.key.participant || msg.key.remoteJid || "";
    if (Boolean(msg.key.fromMe) || (sender && db.isOwner(sender))) {
      queue.tasks.splice(queue.head, 0, { sock, msg });
    } else {
      queue.tasks.push({ sock, msg });
    }
  } catch (_) {
    queue.tasks.push({ sock, msg });
  }

  pumpQueue(key, logger);
}
