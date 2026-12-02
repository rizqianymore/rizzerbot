import { lookupNisnDataKemendikdasmen, postNisnApi } from "@/src/services/osint/ceknis.js";

export default {
  name: "ceknisn",
  aliases: ["nisn", "carinisn"],
  description: "Cek data NISN (reCAPTCHA otomatis) dari nisn.data.kemendikdasmen.go.id",
  usage: "<nisn> [nama ibu kandung]",
  category: "OSINT",
  cooldownMs: 10000,
  run: async (_sock, _msg, args, { reply, prefix, sendTyping, logger }) => {
    const p = prefix || ".";
    const raw = (args || []).join(" ").trim();
    const nisn = String(args[0] || "").replace(/\D/g, "");
    if (!nisn || nisn.length < 8) {
      return reply(`Masukkan NISN yang valid!\nContoh: \`${p}ceknisn 0012345678\``);
    }

    sendTyping();

    try {
      const ibu = raw.replace(args[0] || "", "").trim();
      let res;

      if (ibu) {
        res = await postNisnApi(
          "/v1/nisn-service/pencarian/pencarian-nisn",
          { nisn, nama_ibu_kandung: ibu },
          { action: "search", logger }
        );
        const code = Number(res?.data?.status_code);
        res = {
          ok: code === 200 || Boolean(res?.data?.data?.id),
          source: "nisn.data.kemendikdasmen.go.id (api + recaptcha otomatis)",
          data: res?.data,
          captcha: res?.captcha?.type,
          message: res?.data?.message,
        };
      } else {
        res = await lookupNisnDataKemendikdasmen(nisn, { logger });
      }

      if (!res?.ok) {
        return reply(
          `Data NISN *${nisn}* tidak ditemukan di nisn.data.kemendikdasmen.go.id.\n` +
          (res?.message ? `_${res.message}_` : "")
        );
      }

      if (res.data) {
        const preview = JSON.stringify(res.data, null, 2).slice(0, 3000);
        return reply(
          `*HASIL CEK NISN (${nisn})*\nSumber: ${res.source}\n` +
          `reCAPTCHA: ${res.captcha || "auto"} (terdeteksi & dijawab otomatis)\n\n` +
          `\`\`\`json\n${preview}\n\`\`\``
        );
      }
      return reply(`*HASIL CEK NISN (${nisn})*\nSumber: ${res.source}\n\n${res.rawText}`);
    } catch (err) {
      return reply(`Gagal cek NISN: ${err?.message || err}`);
    }
  },
};
