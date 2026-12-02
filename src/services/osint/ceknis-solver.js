import crypto from "crypto";
import { stealthBrowser } from "@/src/utils/request/browser.js";
import { waitForClearance } from "@/src/utils/request/protection.js";

export const NISN_SITE_URL = "https://nisn.data.kemendikdasmen.go.id";
export const NISN_SITEKEY = "6LdRG58sAAAAABCvUHQGPY2YEI8RSWGCBE6Yd-iV";

const AES_KEY = Buffer.from("Dd16c36E/54F4a4E!@#b46E90a57fd8A", "utf8");
const AES_IV = Buffer.from("7B1$7eb73!@#8d35", "utf8");
const UA =
  "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";

let tokenPagePromise = null;
let tokenLock = Promise.resolve();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export function encryptPayload(body) {
  const cipher = crypto.createCipheriv("aes-256-cbc", AES_KEY, AES_IV);
  return Buffer.concat([cipher.update(JSON.stringify(body || {}), "utf8"), cipher.final()]).toString("base64");
}

export function decryptPayload(text) {
  const raw = String(text || "").trim();
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(raw)) return decodeJwt(raw);
  try {
    const decipher = crypto.createDecipheriv("aes-256-cbc", AES_KEY, AES_IV);
    const parsed = JSON.parse(Buffer.concat([decipher.update(raw, "base64"), decipher.final()]).toString("utf8"));
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.data === "string" && /^eyJ/.test(parsed.data)) {
        const nested = decryptPayload(parsed.data);
        if (nested) return nested;
      }
      if (typeof parsed.response === "string") {
        const nested = decryptPayload(parsed.response);
        if (nested) return nested;
      }
    }
    return parsed && typeof parsed === "object" ? parsed : { data: parsed };
  } catch (_) {
    return null;
  }
}

function decodeJwt(jwt) {
  try {
    const parsed = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : { data: parsed };
  } catch (_) {
    return null;
  }
}

export function detectRecaptcha({ html = "", body = "" } = {}) {
  const blob = `${html} ${body}`.toLowerCase();
  if (!blob.trim()) return { detected: false, type: "none" };
  if (/grecaptcha|recaptcha|6ldrg58s|recaptcha_token|captcha/i.test(blob)) {
    return { detected: true, type: "recaptcha-v3" };
  }
  if (/turnstile|cf-turnstile|challenges\.cloudflare\.com/i.test(blob)) {
    return { detected: true, type: "turnstile" };
  }
  if (/hcaptcha/i.test(blob)) return { detected: true, type: "hcaptcha" };
  return { detected: false, type: "none" };
}

async function getTokenPage() {
  if (tokenPagePromise) {
    try {
      const existing = await tokenPagePromise;
      if (existing && !existing.isClosed?.() && existing.browser?.()?.connected) return existing;
    } catch (_) {}
    tokenPagePromise = null;
  }

  tokenPagePromise = (async () => {
    const page = await stealthBrowser.newPage();
    try {
      await page.setUserAgent(UA);
      await page.goto(`${NISN_SITE_URL}/nisn`, { waitUntil: "domcontentloaded", timeout: 30000 });
      let ready = false;
      for (let attempt = 0; attempt < 3 && !ready; attempt++) {
        try {
          await page.waitForFunction(
            () => typeof grecaptcha !== "undefined" && typeof grecaptcha.execute === "function",
            { timeout: 12000 }
          );
          ready = true;
        } catch (_) {
          await waitForClearance(page, { timeoutMs: 6000, clickCheckbox: true }).catch(() => {});
          await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
        }
      }
      if (!ready) throw new Error("grecaptcha tidak termuat setelah 3 percobaan");
      return page;
    } catch (err) {
      await stealthBrowser.closePage(page).catch(() => {});
      tokenPagePromise = null;
      throw err;
    }
  })().catch((err) => {
    tokenPagePromise = null;
    throw err;
  });

  return tokenPagePromise;
}

function runSerialized(fn) {
  const run = tokenLock.then(fn, fn);
  tokenLock = run.catch(() => {});
  return run;
}

export async function getNisnRecaptchaToken({ action = "search" } = {}) {
  return runSerialized(async () => {
    const page = await getTokenPage();
    try {
      const token = await page.evaluate(
        (sitekey, act) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("timeout grecaptcha.execute (15 dtk)")), 15000);
            try {
              grecaptcha.ready(() => {
                grecaptcha
                  .execute(sitekey, { action: act })
                  .then((t) => {
                    clearTimeout(timer);
                    resolve(t);
                  })
                  .catch((e) => {
                    clearTimeout(timer);
                    reject(e);
                  });
              });
            } catch (e) {
              clearTimeout(timer);
              reject(e);
            }
          }),
        NISN_SITEKEY,
        action
      );
      if (!token || token.length < 100) throw new Error("token reCAPTCHA kosong/pendek");
      return token;
    } catch (err) {
      await stealthBrowser.closePage(page).catch(() => {});
      tokenPagePromise = null;
      throw new Error(`Gagal membuat token reCAPTCHA: ${err.message}`);
    }
  });
}

export async function closeNisnRecaptchaBrowser() {
  try {
    if (tokenPagePromise) {
      await stealthBrowser.closePage(await tokenPagePromise.catch(() => null)).catch(() => {});
    }
  } catch (_) {}
  tokenPagePromise = null;
}

export async function postNisnApi(path, body, { action = "search", retry = 1, timeoutMs = 30000, logger } = {}) {
  const url = `${NISN_SITE_URL}${path}`;
  let lastErr = null;

  for (let attempt = 0; attempt <= retry; attempt++) {
    try {
      const token = await getNisnRecaptchaToken({ action });
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: NISN_SITE_URL,
          Referer: `${NISN_SITE_URL}/nisn`,
          Accept: "application/json, text/plain, */*",
          "User-Agent": UA,
        },
        body: JSON.stringify({ payload: encryptPayload({ ...body, recaptcha_token: token }) }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const text = await res.text().catch(() => "");
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (_) {
        throw new Error(`Respons bukan JSON (HTTP ${res.status}): ${text.slice(0, 120)}`);
      }

      const captcha = detectRecaptcha({ body: text });
      const decrypted = decryptPayload(json?.response || json?.data?.response || "");
      const data = decrypted || { status_code: json?.status_code, message: json?.message, data: json?.data || {} };
      const statusCode = Number(data.status_code ?? json?.status_code);

      if (
        statusCode === 403 ||
        /terindikasi bot|verifikasi recaptcha gagal/i.test(String(data.message || json?.message || ""))
      ) {
        const err = new Error(data.message || json?.message || "Permintaan terindikasi bot (reCAPTCHA gagal)");
        err.captcha = captcha;
        err.retryable = true;
        throw err;
      }

      return { ok: true, data, raw: json, captcha, statusCode, message: data.message || "" };
    } catch (err) {
      lastErr = err;
      logger?.warn?.(`[ceknis-solver] attempt ${attempt + 1} gagal: ${err.message}`);
      if (err.retryable && attempt < retry) {
        await delay(1200 * (attempt + 1));
        continue;
      }
      if (err?.name === "TimeoutError" || /timeout/i.test(err?.message || "")) {
        await stealthBrowser.closePage(await tokenPagePromise.catch(() => null)).catch(() => {});
        tokenPagePromise = null;
      }
      break;
    }
  }

  throw lastErr;
}

export async function lookupNisn(nisn, { namaIbu = "000000000", action = "search", timeoutMs, logger } = {}) {
  const clean = String(nisn || "").replace(/\D/g, "");
  if (!clean || clean.length < 8) throw new Error("Format NISN tidak valid.");

  const res = await postNisnApi(
    "/v1/nisn-service/pencarian/pencarian-nisn",
    { nisn: clean, nama_ibu_kandung: namaIbu },
    { action, timeoutMs, logger }
  );
  const data = res.data || {};
  const code = Number(res.statusCode ?? data.status_code);
  const id = data?.data?.id || data?.id;

  return {
    ok: code === 200 && Boolean(id),
    statusCode: code,
    message: res.message || data.message || "",
    id,
    data,
    captcha: res.captcha?.type || "none",
    source: "nisn.data.kemendikdasmen.go.id",
  };
}

export default {
  NISN_SITE_URL,
  NISN_SITEKEY,
  encryptPayload,
  decryptPayload,
  detectRecaptcha,
  getNisnRecaptchaToken,
  postNisnApi,
  lookupNisn,
  closeNisnRecaptchaBrowser,
};
