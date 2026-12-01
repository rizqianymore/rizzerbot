import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";

const TERMUX_PREFIX = process.env.PREFIX || "/data/data/com.termux/files/usr";

export function isAndroid() {
  return (
    process.platform === "android" ||
    !!process.env.TERMUX_VERSION ||
    fs.existsSync("/data/data/com.termux/files/usr/bin/ffmpeg") ||
    (process.env.PREFIX || "").includes("com.termux")
  );
}

export function isTermux() {
  return (
    !!process.env.TERMUX_VERSION ||
    (process.env.PREFIX || "").includes("com.termux") ||
    fs.existsSync("/data/data/com.termux/files") ||
    process.platform === "android"
  );
}

export function isLowMemoryDevice() {
  try {
    const total = os.totalmem();
    if (total > 0 && total < 3 * 1024 * 1024 * 1024) return true;
  } catch (_) {}
  return isTermux() || isAndroid();
}

function existsExecutable(p) {
  try {
    if (!p || !fs.existsSync(p)) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

let _cachedFfmpegPath = null;
let _cachedFfmpegEnv = null;

function commandOnPath(cmd) {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, process.platform === "win32" ? `${cmd}.exe` : cmd);
    if (existsExecutable(candidate)) return candidate;
  }
  try {
    const res = spawnSync(cmd, ["-version"], { stdio: "ignore", timeout: 5000 });
    if (!res.error && res.status === 0) return cmd;
  } catch (_) {}
  return null;
}

export function ffmpegCandidates() {
  const list = [];
  if (process.env.FFMPEG_PATH) list.push(process.env.FFMPEG_PATH);
  list.push(
    path.join(process.cwd(), "bin", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"),
    path.join(TERMUX_PREFIX, "bin", "ffmpeg"),
    "/data/data/com.termux/files/usr/bin/ffmpeg",
    "/usr/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/opt/homebrew/bin/ffmpeg",
    path.join(os.homedir(), ".termux", "bin", "ffmpeg")
  );
  return [...new Set(list.filter(Boolean))];
}

export function resolveFfmpegPath() {
  const currentEnv = process.env.FFMPEG_PATH || "";
  if (_cachedFfmpegPath && _cachedFfmpegEnv === currentEnv) {
    return _cachedFfmpegPath;
  }
  _cachedFfmpegEnv = currentEnv;
  for (const p of ffmpegCandidates()) {
    if (existsExecutable(p)) {
      _cachedFfmpegPath = p;
      return p;
    }
  }
  const onPath = commandOnPath("ffmpeg");
  _cachedFfmpegPath = onPath || "ffmpeg";
  return _cachedFfmpegPath;
}

export function ffmpegAvailable() {
  const p = resolveFfmpegPath();
  if (p !== "ffmpeg" && existsExecutable(p)) return true;
  try {
    execFileSync(p, ["-version"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch (_) {
    return false;
  }
}

export function resolveChromiumPath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    path.join(TERMUX_PREFIX, "bin", "chromium"),
    path.join(TERMUX_PREFIX, "bin", "chromium-browser"),
    "/data/data/com.termux/files/usr/bin/chromium",
    "/data/data/com.termux/files/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsExecutable(p)) return p;
  }
  return commandOnPath("chromium") || commandOnPath("chromium-browser") || commandOnPath("google-chrome") || null;
}

export function getTermuxTmpDir() {
  const candidates = [
    process.env.TMPDIR,
    isTermux() ? path.join(TERMUX_PREFIX, "tmp") : null,
    os.tmpdir(),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) {
        fs.accessSync(dir, fs.constants.W_OK);
        return dir;
      }
    } catch (_) {}
  }
  return os.tmpdir();
}

export function termuxInstallHint() {
  return "Jalankan: pkg update && pkg install nodejs ffmpeg python yt-dlp libvips";
}
