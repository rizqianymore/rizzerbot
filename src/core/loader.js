import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginsDir = path.join(__dirname, "..", "..", "plugins");

export const commands = new Map();
export const mediaHandlers = new Map();
const watchers = new Map();

function getFilesRecursive(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const list = fs.readdirSync(dir, { withFileTypes: true });
  for (const file of list) {
    const fullPath = path.join(dir, file.name);
    if (file.isDirectory()) {
      const sub = getFilesRecursive(fullPath, baseDir);
      for (let i = 0; i < sub.length; i++) results.push(sub[i]);
    } else if (file.isFile() && file.name.endsWith(".js")) {
      if (file.name.startsWith("_")) continue;
      results.push({
        absolutePath: fullPath,
        relativePath: path.relative(baseDir, fullPath),
      });
    }
  }
  return results;
}

function getDirectoriesRecursive(dir) {
  const results = [dir];
  if (!fs.existsSync(dir)) return results;
  const list = fs.readdirSync(dir, { withFileTypes: true });
  for (const file of list) {
    const fullPath = path.join(dir, file.name);
    if (file.isDirectory()) {
      const sub = getDirectoriesRecursive(fullPath);
      for (let i = 0; i < sub.length; i++) results.push(sub[i]);
    }
  }
  return results;
}

export async function reloadPluginFile(absolutePath, relativePath, { isReload = true } = {}) {
  if (!absolutePath.endsWith(".js")) return;
  if (path.basename(absolutePath).startsWith("_")) return;

  if (!fs.existsSync(absolutePath)) {
    for (const [key, cmd] of commands.entries()) {
      if (cmd.filePath === absolutePath) {
        commands.delete(key);
      }
    }
    console.log(`  ✗ Removed plugin: ${relativePath} (file deleted)`);
    return;
  }

  try {
    const baseUrl = pathToFileURL(absolutePath).href;
    const fileUrl = isReload ? `${baseUrl}?update=${Date.now()}` : baseUrl;
    const module = await import(fileUrl);
    const exports = module.default || module;
    const cmds = Array.isArray(exports) ? exports : [exports];

    let loadedAny = false;

    for (const [key, existingCmd] of commands.entries()) {
      if (existingCmd.filePath === absolutePath) {
        commands.delete(key);
      }
    }
    for (const [key] of mediaHandlers.entries()) {
      const handler = mediaHandlers.get(key);
      if (handler?.filePath === absolutePath) mediaHandlers.delete(key);
    }

    function inferCategoryFromPath(relativePath) {
      const parts = String(relativePath || "").split(/[\\/]/).filter(Boolean);
      if (parts.length <= 1) return "General";
      const top = parts[0].toLowerCase();
      const map = {
        ai: "AI",
        bug: "Bug",
        downloader: "Downloader & Media",
        group: "Group",
        osint: "OSINT",
        owner: "Owner",
        premium: "Premium",
        shop: "Shop",
        sticker: "Sticker",
        tools: "Tools & Utilities",
        user: "User",
      };
      return map[top] || top.charAt(0).toUpperCase() + top.slice(1);
    }

    for (const cmd of cmds) {
      if (cmd && cmd.name && typeof cmd.run === "function") {
        cmd.filePath = absolutePath;
        if (!cmd.category || typeof cmd.category !== "string" || !cmd.category.trim()) {
          cmd.category = inferCategoryFromPath(relativePath);
        }

        commands.set(cmd.name.toLowerCase(), cmd);
        if (Array.isArray(cmd.aliases)) {
          for (const alias of cmd.aliases) {
            commands.set(alias.toLowerCase(), cmd);
          }
        }
        console.log(`  ✓ Plugin loaded/updated: ${cmd.name} (${relativePath})`);
        loadedAny = true;
      }

      if (cmd && cmd.name && typeof cmd.onMedia === "function") {
        cmd.filePath = absolutePath;
        mediaHandlers.set(cmd.name.toLowerCase(), cmd.onMedia);
        console.log(`  ✓ Media handler registered: ${cmd.name} (${relativePath})`);
        loadedAny = true;
      }
    }

    if (!loadedAny) {
      console.log(`  ! Plugin file ${relativePath} did not export any valid commands.`);
    }
  } catch (err) {
    console.error(`  ✗ Failed to load/reload plugin ${relativePath}: ${err.message}`);
  }
}

const reloadDebounceTimers = new Map();

function debouncedReload(absolutePath, relativePath) {
  if (reloadDebounceTimers.has(absolutePath)) {
    clearTimeout(reloadDebounceTimers.get(absolutePath));
  }
  const timer = setTimeout(async () => {
    reloadDebounceTimers.delete(absolutePath);
    await reloadPluginFile(absolutePath, relativePath);
  }, 150);
  reloadDebounceTimers.set(absolutePath, timer);
}

let _updateWatchersTimer = null;
function scheduleUpdateDirectoryWatchers() {
  if (_updateWatchersTimer) return;
  _updateWatchersTimer = setTimeout(() => {
    _updateWatchersTimer = null;
    updateDirectoryWatchers();
  }, 500);
  if (_updateWatchersTimer.unref) _updateWatchersTimer.unref();
}

function watchDirectory(dirPath, baseDir) {
  if (watchers.has(dirPath)) return;

  try {
    const watcher = fs.watch(dirPath, async (eventType, filename) => {
      scheduleUpdateDirectoryWatchers();

      if (filename && filename.endsWith(".js") && !filename.startsWith("_")) {
        const absolutePath = path.join(dirPath, filename);
        const relativePath = path.relative(baseDir, absolutePath);
        debouncedReload(absolutePath, relativePath);
      }
    });
    watchers.set(dirPath, watcher);
  } catch (err) {
    console.error(`Failed to watch directory ${dirPath}:`, err.message);
  }
}

function updateDirectoryWatchers() {
  try {
    const pDirs = getDirectoriesRecursive(pluginsDir);
    for (const dir of pDirs) {
      if (!watchers.has(dir)) {
        watchDirectory(dir, pluginsDir);
      }
    }

    for (const [dir, watcher] of watchers.entries()) {
      if (!fs.existsSync(dir)) {
        watcher.close();
        watchers.delete(dir);
      }
    }
  } catch (err) {
    console.error("Failed to update directory watchers:", err.message);
  }
}

export async function loadPlugins() {
  commands.clear();
  mediaHandlers.clear();

  for (const watcher of watchers.values()) {
    watcher.close();
  }
  watchers.clear();

  if (!fs.existsSync(pluginsDir)) {
    fs.mkdirSync(pluginsDir, { recursive: true });
  }

  let files = [];
  try {
    files = files.concat(getFilesRecursive(pluginsDir));
  } catch (err) {
    console.error("Failed to read directories:", err.message);
  }

  const BATCH_SIZE = 16;
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map((file) => reloadPluginFile(file.absolutePath, file.relativePath, { isReload: false }))
    );
  }
  console.log(`Loaded ${commands.size} command entries (names + aliases) in total.`);

  updateDirectoryWatchers();
  console.log(`Watching plugins directory for automatic hot-reloads.`);
}
