import { getSiswaInfoText, getMultiSiswaInfoText, parseMultiNis } from "@/src/services/osint/ceknis.js";
import { lookupNisnDataKemendikdasmen } from "@/src/services/osint/ceknis.js";

export default {
  name: "ceknis",
  aliases: ["siswa", "datanis", "ceknisnis", "carinis"],
  description: "Cek data siswa berdasarkan NIS/NISN via database sekolah + fallback reCAPTCHA otomatis",
  usage: "<nis|nisn, cth: 539241249 atau 0012345678>",
  premiumOnly: true,
  cooldownMs: 8000,
  category: "OSINT",
  run: async (sock, msg, args, { reply, sendTyping, prefix, _senderJid, _isOwner, _isAdmin, logger }) => {
    const currentPrefix = prefix || ".";
    const input = (args || []).join(" ").trim();

    if (!input) {
      return reply(
        `Masukkan NIS atau NISN! Contoh:\n` +
        `│ \`${currentPrefix}ceknis 539241249\` (NIS)\n` +
        `│ \`${currentPrefix}ceknis 0012345678\` (NISN)\n` +
        `Multi (maks 5): \`${currentPrefix}ceknis 539241249, 539241250\``
      );
    }

    sendTyping();

    try {
      const showFullPhone = true;
      const { valid, invalid } = parseMultiNis(input, 5);

      if (valid.length === 0) {
        return reply(
          `Format NIS/NISN salah${invalid.length ? `: ${invalid.slice(0, 3).join(", ")}` : ""}.\n\n` +
          `Gunakan: \`${currentPrefix}ceknis <nis|nisn>\`\n` +
          `Contoh: \`${currentPrefix}ceknis 539241249\``
        );
      }

      if (valid.length === 1) {
        const nisnOnly = /^\d{10}$/.test(valid[0]);
        const result = await getSiswaInfoText(valid[0], nisnOnly ? "nisn" : "nis", { showFullPhone, logger });

        if (result.error) {
          if (!nisnOnly) {
            return reply(
              `${result.error}\n\n` +
              `Gunakan: \`${currentPrefix}ceknis <nis|nisn>\`\n` +
              `Contoh: \`${currentPrefix}ceknis 539241249\``
            );
          }
          sendTyping();
          const official = await lookupNisnDataKemendikdasmen(valid[0], { logger });
          if (official?.ok && official.data && Object.keys(official.data).length > 0) {
            const detail = official.data.data || official.data;
            const lines = Object.entries(detail)
              .slice(0, 25)
              .map(([k, v]) => `└─ ${String(k).replace(/_/g, " ").toUpperCase()}: ${v ?? "-"}`);
            return reply(
              `*DATA NISN (${valid[0]})*\nSumber: ${official.source}\n` +
              `└─ reCAPTCHA: ${official.captcha || "auto"} (terdeteksi & dijawab otomatis)\n\n` +
              lines.join("\n")
            );
          }
          return reply(
            `${result.error}\n\n` +
            `_Fallback resmi: ${official?.message || "data tidak ditemukan"}_`
          );
        }
        return reply(result.text);
      }

      const results = await getMultiSiswaInfoText(valid, { showFullPhone, logger });
      const blocks = results.map((r) => (r.text ? r.text : `*DATA SISWA*\nNIS: ${r.nis}\nError: ${r.error}`));
      let text = blocks.join("\n\n");
      if (invalid.length > 0) {
        text += `\n\n_Diabaikan (bukan NIS/NISN): ${invalid.slice(0, 5).join(", ")}_`;
      }
      return reply(text);
    } catch (err) {
      logger?.warn?.(`[ceknis] gagal: ${err.message}`);
      return reply(`Gagal memproses: ${err.message}`);
    }
  },
};
