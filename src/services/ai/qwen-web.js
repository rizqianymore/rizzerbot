import { AI_TIMEOUT_MS, AIError, mkWaiter, buildMessages, stripThink } from "./util.js";

const QWEN_WEB_URL = "https://chat.qwen.ai/api/chat/completions";
const DEFAULT_MODEL = "qwen-max-latest";

function parseSseOrJson(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { text: "", model: DEFAULT_MODEL, usage: null };

  if (trimmed.startsWith("{")) {
    const json = JSON.parse(trimmed);
    const text = json?.choices?.[0]?.message?.content || json?.choices?.[0]?.text || "";
    return { text, model: json?.model || DEFAULT_MODEL, usage: json?.usage || null };
  }

  let fullText = "";
  let model = DEFAULT_MODEL;
  let usage = null;

  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l.startsWith("data:")) continue;
    const payload = l.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload);
      if (chunk?.model) model = chunk.model;
      if (chunk?.usage) usage = chunk.usage;
      const delta = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.message?.content ?? "";
      if (delta) fullText += delta;
    } catch (_) { }
  }

  return { text: fullText, model, usage };
}

export async function askQwenWeb(prompt, options = {}) {
  const clean = String(prompt || "").trim();
  if (!clean) throw new AIError("Prompt kosong.", { source: "qwen", code: "INPUT" });

  const cookie = String(options.cookie || process.env.QWEN_COOKIE || "").trim();
  if (!cookie) {
    throw new AIError("QWEN_COOKIE belum dikonfigurasi.", { source: "qwen", code: "AUTH" });
  }

  const wait = options.wait || mkWaiter(options.timeoutMs || AI_TIMEOUT_MS);
  const model = options.model || DEFAULT_MODEL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, wait.remaining()));

  try {
    const res = await fetch(QWEN_WEB_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: "https://chat.qwen.ai",
        Referer: "https://chat.qwen.ai/",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({
        model,
        messages: buildMessages(clean, options),
        stream: false,
      }),
    });

    const raw = await res.text();
    if (!res.ok) {
      const code = res.status === 401 || res.status === 403 ? "AUTH" : res.status === 429 ? "RATE" : "NETWORK";
      throw new AIError(`Qwen Web HTTP ${res.status}: ${raw.slice(0, 160)}`, { source: "qwen", code });
    }

    const parsed = parseSseOrJson(raw);
    const text = stripThink(parsed.text);
    if (!text) {
      throw new AIError("Qwen Web mengembalikan respons kosong (cookie mungkin kedaluwarsa).", {
        source: "qwen",
        code: "EMPTY",
      });
    }

    return {
      text,
      model: parsed.model || model,
      source: "qwen",
      usage: parsed.usage,
    };
  } catch (err) {
    if (err instanceof AIError) throw err;
    throw new AIError(err?.message || "Qwen Web gagal merespons.", {
      source: "qwen",
      code: err?.name === "AbortError" ? "TIMEOUT" : "NETWORK",
      cause: err,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function isQwenWebConfigured() {
  return Boolean(String(process.env.QWEN_COOKIE || "").trim());
}

export const qwenWebCapabilities = { history: true, seed: false };

export default askQwenWeb;
