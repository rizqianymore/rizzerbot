import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import { searchSimcardByPhone, searchSimcardByNik } from "@/src/services/osint/simcardService.js";
import { searchByNik as searchDukcapilByNik } from "@/src/services/osint/dukcapilService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SISWA_DB_PATH = path.resolve(__dirname, "../../../database/smktelkomjkt.db");

let dbInstance = null;

function getSiswaDb() {
  if (dbInstance) return dbInstance;
  if (!fs.existsSync(SISWA_DB_PATH)) return null;

  dbInstance = new DatabaseSync(SISWA_DB_PATH, { readOnly: true });
  dbInstance.exec("PRAGMA query_only = 1;");
  return dbInstance;
}

function isPhoneInput(raw) {
  const cleaned = String(raw || "").replace(/[\s\-().+]/g, "");
  if (!/^\d+$/.test(cleaned)) return false;
  if (cleaned.startsWith("08") || cleaned.startsWith("628")) return cleaned.length >= 9 && cleaned.length <= 15;
  return cleaned.length >= 9 && cleaned.length <= 15 && cleaned.length !== 10 && cleaned.length !== 16;
}

async function formatStudent(row, index, total, enrich = true) {
  const simRows = searchSimcardByNik(row.nik);
  const phones = [...new Set(simRows.map((s) => s.phone).filter(Boolean))];

  let kk = "-";
  let alamat = "-";

  if (enrich) {
    try {
      const duk = await searchDukcapilByNik(row.nik);
      const d = duk?.data?.[0];
      if (d) {
        if (d.kk) kk = d.kk;
        const alamatParts = [d.alamat, d.kelurahan, d.kecamatan, d.kota_kab, d.provinsi].filter(Boolean);
        if (alamatParts.length > 0) alamat = alamatParts.join(", ");
      } else if (duk?.nikInfo?.valid) {
        const wil = [duk.nikInfo.kecamatan, duk.nikInfo.kotakab, duk.nikInfo.provinsi].filter(Boolean);
        if (wil.length > 0) alamat = `${wil.join(", ")} (NIK)`;
      }
    } catch {
      // Abaikan jika dukcapil.db tidak tersedia
    }
  }

  const lines = [
    total > 1 ? `[#${index + 1}] ${row.nama}` : `NAMA        : ${row.nama}`,
    ...(total > 1 ? [`NAMA        : ${row.nama}`] : []),
    `JK          : ${row.jk === "L" ? "Laki-laki (L)" : row.jk === "P" ? "Perempuan (P)" : row.jk}`,
    `TGL LAHIR   : ${row.tgl_lahir}`,
    `NIK         : ${row.nik}`,
    `NISN        : ${row.nisn}`,
    `ROMBEL      : ${row.rombel}`,
    `IBU KANDUNG : ${row.nama_ibu}`,
    `NO. HP      : ${phones.length > 0 ? phones.join(", ") : "-"}`,
    `NO. KK      : ${kk}`,
    `ALAMAT      : ${alamat}`,
  ];

  return lines.join("\n");
}

export default {
  name: "ceksiswa",
  aliases: ["siswa", "carisiswa"],
  description: "Cek data siswa SMKS Telkom Sandhy Putra Jakarta by nama atau nomor HP",
  usage: "<nama siswa / nomor HP / NIK / NISN>",
  premiumOnly: true,
  cooldownMs: 5000,
  category: "OSINT",
  run: async (_sock, _msg, args, { reply, sendTyping, prefix, logger }) => {
    const p = prefix || ".";
    const input = (args || []).join(" ").trim();

    if (!input) {
      return reply(
        `*CEK SISWA — SMKS TELKOM SANDHY PUTRA JAKARTA*\n\n` +
        `Masukkan nama siswa atau nomor HP.\n\n` +
        `*Contoh:*\n` +
        `│ \`${p}ceksiswa Muhammad Askar\`\n` +
        `│ \`${p}ceksiswa 081234567890\`\n` +
        `│ \`${p}ceksiswa 3103094817\` _(NISN)_`
      );
    }

    const db = getSiswaDb();
    if (!db) {
      return reply("Database `smktelkomjkt.db` tidak ditemukan.");
    }

    await sendTyping();

    try {
      let rows = [];
      let searchMode = "Nama";
      const digits = input.replace(/\D/g, "");

      if (isPhoneInput(input)) {
        searchMode = "Nomor HP";
        const simResults = searchSimcardByPhone(input);
        const niks = [...new Set(simResults.map((r) => String(r.nik || "").trim()).filter(Boolean))];
        if (niks.length > 0) {
          const placeholders = niks.map(() => "?").join(", ");
          rows = db.prepare(`SELECT * FROM siswa WHERE nik IN (${placeholders}) LIMIT 15`).all(...niks);
        }
      } else if (digits.length === 16 && digits === input.replace(/\s+/g, "")) {
        searchMode = "NIK";
        rows = db.prepare("SELECT * FROM siswa WHERE nik = ? LIMIT 10").all(digits);
      } else if (digits.length === 10 && digits === input.replace(/\s+/g, "")) {
        searchMode = "NISN";
        rows = db.prepare("SELECT * FROM siswa WHERE nisn = ? LIMIT 10").all(digits);
      } else {
        rows = db.prepare("SELECT * FROM siswa WHERE LOWER(nama) LIKE LOWER(?) ORDER BY no ASC LIMIT 15").all(`%${input}%`);
      }

      if (!rows || rows.length === 0) {
        return reply(
          `Data siswa untuk *${input}* (pencarian via ${searchMode}) tidak ditemukan di database SMKS Telkom Sandhy Putra Jakarta.`
        );
      }

      const enrich = rows.length <= 3;
      const formatted = await Promise.all(rows.map((row, idx) => formatStudent(row, idx, rows.length, enrich)));
      const body = formatted.join("\n----------------------------------------------------\n");
      const footer =
        rows.length === 15
          ? `\n[WARN] Menampilkan 15 hasil pertama. Persempit kata kunci.`
          : "";

      return reply(
        `\`\`\`\n` +
        `root@rizzerbot:~# ./ceksiswa --${searchMode.toLowerCase().replace(/\s+/g, "-")} "${input}"\n` +
        `[200 OK] SMKS TELKOM SANDHY PUTRA JAKARTA (NPSN: 20104462)\n` +
        `[FOUND] ${rows.length} record(s)\n` +
        `----------------------------------------------------\n` +
        `${body}\n` +
        `----------------------------------------------------\n` +
        `[SRC] smktelkomjkt.db | simcard.db | dukcapil.db${footer}\n` +
        `\`\`\``
      );
    } catch (err) {
      logger?.warn?.(`[ceksiswa] gagal: ${err.message}`);
      return reply(`Gagal memproses: ${err.message}`);
    }
  },
};
