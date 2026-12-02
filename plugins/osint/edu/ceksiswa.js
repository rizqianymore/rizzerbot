import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import { searchSimcardByPhone, searchSimcardByNik } from "@/src/services/osint/simcardService.js";
import { searchByNik as searchDukcapilByNik } from "@/src/services/osint/dukcapilService.js";
import { formatSimpleTree } from "@/src/utils/format.js";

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

function calcAge(tglLahir) {
  const m = String(tglLahir || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [, y, mo, d] = m.map(Number);
  const now = new Date();
  let age = now.getFullYear() - y;
  const monthDiff = now.getMonth() + 1 - mo;
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < d)) {
    age--;
  }
  return age >= 0 ? age : null;
}

async function formatStudentEntries(row, enrich = true) {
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

  const age = calcAge(row.tgl_lahir);
  const jkLabel = row.jk === "L" ? "LAKI-LAKI (L)" : row.jk === "P" ? "PEREMPUAN (P)" : String(row.jk || "-").toUpperCase();

  return [
    ["NAMA", String(row.nama || "-").toUpperCase()],
    ["JK", jkLabel],
    ["TGL LAHIR", `${row.tgl_lahir}${age !== null ? ` (${age} TAHUN)` : ""}`],
    ["NIK", row.nik],
    ["NISN", row.nisn],
    ["ROMBEL", String(row.rombel || "-").toUpperCase()],
    ["IBU KANDUNG", String(row.nama_ibu || "-").toUpperCase()],
    ...(phones.length > 0 ? [["NO. HP", phones.join(", ")]] : []),
    ...(kk !== "-" ? [["NO. KK", kk]] : []),
    ...(alamat !== "-" ? [["ALAMAT", String(alamat).toUpperCase()]] : []),
  ];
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
      const formatted = await Promise.all(rows.map((row) => formatStudentEntries(row, enrich)));
      const body = formatted
        .map((entries) =>
          entries.map((e, i) => `${i === entries.length - 1 ? "└──" : "├──"} ${e[0]} : ${e[1]}`).join("\n")
        )
        .join("\n\n");
      const footer =
        rows.length === 15
          ? `\n\n_Menampilkan 15 hasil pertama. Persempit kata kunci._`
          : "";

      const header =
        `*SMKS TELKOM SANDHY PUTRA JAKARTA (20104462)*\n` +
        `AKREDITASI A • KEPSEK: ROSYANTO • 924 SISWA\n\n`;

      if (rows.length === 1) {
        return reply(
          formatSimpleTree(
            "SMKS TELKOM SANDHY PUTRA JAKARTA (20104462)",
            [
              ["SEKOLAH", "AKREDITASI A | KEPSEK: ROSYANTO"],
              ...formatted[0],
            ],
            footer.trim()
          )
        );
      }

      return reply(`${header}${body}${footer}`);
    } catch (err) {
      logger?.warn?.(`[ceksiswa] gagal: ${err.message}`);
      return reply(`Gagal memproses: ${err.message}`);
    }
  },
};
