import { lookupNisn } from "@/src/services/osint/ceknis-solver.js";

export async function lookupNisnDataKemendikdasmen(nisn, { timeoutMs = 25000, logger } = {}) {
  try {
    const res = await lookupNisn(nisn, { timeoutMs, logger });
    return {
      ok: res.ok,
      source: res.ok
        ? "nisn.data.kemendikdasmen.go.id (api + reCAPTCHA otomatis)"
        : "nisn.data.kemendikdasmen.go.id (api)",
      data: res.data,
      id: res.id,
      captcha: res.captcha,
      statusCode: res.statusCode,
      message: res.ok ? "" : res.message || "Data tidak ditemukan.",
    };
  } catch (apiErr) {
    logger?.warn?.(`[ceknis] auto-solve reCAPTCHA gagal: ${apiErr.message}`);
    return {
      ok: false,
      source: "nisn.data.kemendikdasmen.go.id",
      message: `Auto-solve reCAPTCHA gagal: ${apiErr.message}`,
      captcha: "none",
    };
  }
}
