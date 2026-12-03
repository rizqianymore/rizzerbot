import path from "node:path";
import { fileURLToPath } from "node:url";
import { pruneStaleSessionFiles } from "@/src/core/session-recovery.js";
import { formatSimpleTree } from "@/src/utils/format.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default {
  name: "clearsession",
  aliases: ["resetsession", "fixsession"],
  description: "Bersihkan file sesi Signal lama tanpa menghapus login (creds.json)",
  usage: "[--force]",
  ownerOnly: true,
  category: "OWNER",
  run: async (_sock, _msg, args, { reply }) => {
    const forceAllSignal = (args || []).some((a) => a === "--force" || a === "-f" || a === "all");
    const authDir = path.resolve(__dirname, "../../../assets/sessions/primary_bot");
    const res = pruneStaleSessionFiles(authDir, { forceAllSignal });

    return reply(
      formatSimpleTree("SESSION CLEANUP", [
        ["MODE", forceAllSignal ? "FORCE SIGNAL RESET" : "PRUNE STALE (>7 HARI / >300 FILE)"],
        ["DIHAPUS", `${res.removed} FILE`],
        ["TERSISA", `${res.remaining} FILE`],
        ["CREDS.JSON", "AMAN (TIDAK DIHAPUS)"],
      ])
    );
  },
};
