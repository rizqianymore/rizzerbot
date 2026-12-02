import { parseNisQuery, fetchSiswaByNis } from "./fetch.js";

function neat(v) {
  const s = String(v ?? "").trim();
  return s || "-";
}

function val(row, ...keys) {
  for (const key of keys) {
    const hit = row?.[key];
    if (hit !== undefined && hit !== null && String(hit).trim() !== "") return String(hit).trim();
  }
  return "-";
}

export function maskPhone(phone) {
  const d = String(phone ?? "").replace(/\D/g, "");
  if (!d) return "-";
  if (d.length <= 7) return `${d.slice(0, 2)}****`;
  return `${d.slice(0, 4)}****${d.slice(-4)}`;
}

export function formatSiswa(row, { showFullPhone = true } = {}) {
  const nis = val(row, "NIS", "nis");
  const nisn = val(row, "NISN", "nisn");
  const nama = val(row, "NAMA SISWA", "nama_siswa", "nama", "NAMA");
  const kelas = val(row, "KELAS", "kelas");
  const gender = val(row, "JENIS KELAMIN", "jenis_kelamin");
  const tempatLahir = val(row, "TEMPAT LAHIR", "tempat_lahir");
  const tanggalLahir = val(row, "TANGGAL LAHIR", "tanggal_lahir");
  const ibu = val(row, "NAMA IBU KANDUNG", "nama_ibu_kandung", "nama_ibu");
  const sekolah = val(row, "SEKOLAH", "sekolah", "NAMA SEKOLAH", "nama_sekolah");
  const npsn = val(row, "NPSN", "npsn");
  const tema = val(row, "TEMA", "tema");
  const judul = val(row, "JUDUL", "judul");
  const pembimbing = val(row, "GURU PEMBIMBING", "guru_pembimbing");
  const status = val(row, "STATUS", "status");
  const phoneRaw = val(row, "NO HP", "no_hp", "NO_Hp", "phone");
  const phone = showFullPhone ? phoneRaw : maskPhone(phoneRaw);

  let text = `*DATA SISWA${nisn !== "-" ? " (NISN)" : ""}*\n`;
  if (nisn !== "-") text += `└─ NISN       : ${nisn}\n`;
  if (nis !== "-") text += `└─ NIS        : ${nis}\n`;
  text += `└─ Nama       : ${nama}\n`;
  if (kelas !== "-") text += `└─ Kelas      : ${kelas}\n`;
  if (gender !== "-") text += `└─ Jenis Kelamin: ${gender}\n`;
  if (tempatLahir !== "-") text += `└─ Tempat Lahir: ${tempatLahir}\n`;
  if (tanggalLahir !== "-") text += `└─ Tanggal Lahir: ${tanggalLahir}\n`;
  if (ibu !== "-") text += `└─ Nama Ibu   : ${ibu}\n`;
  if (sekolah !== "-") text += `└─ Sekolah    : ${sekolah}\n`;
  if (npsn !== "-") text += `└─ NPSN       : ${npsn}\n`;
  if (tema !== "-") text += `└─ Tema       : ${tema}\n`;
  if (judul !== "-") text += `└─ Judul      : ${judul}\n`;
  if (pembimbing !== "-") text += `└─ Pembimbing : ${pembimbing}\n`;
  if (phone !== "-") text += `└─ No HP      : ${phone}\n`;
  if (status !== "-") text += `└─ Status     : ${status}\n`;

  const known = ["NIS", "nis", "NISN", "nisn", "NAMA SISWA", "nama_siswa", "nama", "NAMA", "KELAS", "kelas", "JENIS KELAMIN", "jenis_kelamin", "TEMPAT LAHIR", "tempat_lahir", "TANGGAL LAHIR", "tanggal_lahir", "NAMA IBU KANDUNG", "nama_ibu_kandung", "nama_ibu", "SEKOLAH", "sekolah", "NAMA SEKOLAH", "nama_sekolah", "NPSN", "npsn", "TEMA", "tema", "JUDUL", "judul", "GURU PEMBIMBING", "guru_pembimbing", "STATUS", "status", "NO HP", "no_hp", "NO_Hp", "phone", "NO", "no"];
  const extras = Object.entries(row || {}).filter(([k, v]) => !known.includes(k) && neat(v) !== "-" && v !== undefined && v !== null);
  if (extras.length) {
    text += `│\n└─ Lainnya   : ${extras.slice(0, 5).map(([k, v]) => `${k}: ${neat(v)}`).join(" | ")}\n`;
  }
  text += `│\n`;
  return text;
}

export async function getSiswaInfoText(input, mode = "nis", opts = {}) {
  const parsed = parseNisQuery(input);
  if (!parsed.valid) return { error: parsed.reason };
  try {
    const useMode = parsed.isNisn ? "nisn" : mode;
    const rows = await fetchSiswaByNis(parsed.query, useMode, opts);
    if (!rows || rows.length === 0) {
      if (parsed.isNisn) {
        return { error: `Data NISN "${parsed.query}" tidak ditemukan di database sekolah.` };
      }
      return { error: `Data NIS "${parsed.query}" tidak ditemukan.` };
    }
    if (rows.length === 1) return { text: formatSiswa(rows[0], opts) };
    const shown = rows.slice(0, 10);
    const out = [`*DATA SISWA (${rows.length} hasil)*`, ``];
    shown.forEach((r, i) => {
      out.push(`${i + 1}. *${neat(val(r, "NAMA SISWA", "nama_siswa", "nama"))}* — NIS: ${neat(val(r, "NIS", "nis"))} | ${neat(val(r, "KELAS", "kelas"))}`);
    });
    if (rows.length > 10) out.push(`_... dan ${rows.length - 10} lainnya. Persempit dengan NIS/NISN spesifik._`);
    out.push(``, `Detail: \`.ceknis <nis/nisn>\``);
    return { text: out.join("\n") };
  } catch (err) {
    opts?.logger?.warn?.(`[ceknis] gagal nis=${parsed.query}: ${err.message}`);
    if (err?.name === "AbortError" || err?.name === "TimeoutError")
      return { error: "Timeout menghubungi server data. Coba lagi." };
    return { error: `Gagal mengambil data: ${err.message}` };
  }
}

export async function getMultiSiswaInfoText(nisList, opts = {}) {
  const unique = [...new Set(nisList)].slice(0, 5);
  const results = await Promise.all(
    unique.map(async (nis) => {
      try {
        const isNisn = /^\d{10}$/.test(String(nis));
        const rows = await fetchSiswaByNis(nis, isNisn ? "nisn" : "nis", opts);
        if (!rows?.length) return { nis, error: "tidak ditemukan" };
        return { nis, text: formatSiswa(rows[0], opts) };
      } catch (err) {
        return { nis, error: err.message };
      }
    })
  );
  return results;
}
