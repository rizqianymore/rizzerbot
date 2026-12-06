import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const ALIAS_DIRS = ["src", "config", "custom", "plugins", "database", "assets"];
const CORE_FILES = [
  "index.js",
  "src/core/connection/start.js",
  "src/core/connection/handlers.js",
  "src/core/connection/keepalive.js",
  "src/core/session-recovery.js",
  "src/core/dispatch/access.js",
  "src/utils/format.js",
];

function fixAliasSymlinks() {
  const scopeDir = path.join(ROOT, "node_modules", "@");
  fs.mkdirSync(scopeDir, { recursive: true });
  let created = 0;
  for (const dir of ALIAS_DIRS) {
    const target = path.join(ROOT, dir);
    const link = path.join(scopeDir, dir);
    if (fs.existsSync(target) && !fs.existsSync(link)) {
      fs.symlinkSync(target, link, "dir");
      created += 1;
    }
  }
  return created;
}

function cleanTmpJunk() {
  const tmpDir = path.join(ROOT, "tmp");
  if (!fs.existsSync(tmpDir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(tmpDir)) {
    if (name.endsWith(".db") || name.endsWith(".sqlite")) continue;
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
      removed += 1;
    } catch { }
  }
  return removed;
}

async function run() {
  const symlinksCreated = fixAliasSymlinks();
  const { pruneStaleSessionFiles } = await import("@/src/core/session-recovery.js");

  const authDir = path.join(ROOT, "assets", "sessions", "primary_bot");
  const sessionRes = pruneStaleSessionFiles(authDir);
  const tmpRemoved = cleanTmpJunk();

  let syntaxOk = 0;
  for (const file of CORE_FILES) {
    const full = path.join(ROOT, file);
    if (fs.existsSync(full)) {
      execFileSync(process.execPath, ["--check", full], { stdio: "pipe" });
      syntaxOk += 1;
    }
  }

  console.log(
    JSON.stringify(
      {
        status: "OK",
        symlinksCreated,
        staleSessionsRemoved: sessionRes.removed,
        sessionsRemaining: sessionRes.remaining,
        tmpRemoved,
        syntaxChecked: syntaxOk,
      },
      null,
      2
    )
  );
}

run().catch((err) => {
  console.error("[autofix] FAILED:", err?.message || err);
  process.exit(1);
});
