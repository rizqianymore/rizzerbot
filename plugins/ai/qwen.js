import { makeAICommand } from "./_shared.js";

export default makeAICommand({
  name: "qwen",
  aliases: ["qw", "qwenweb"],
  model: "qwen",
  description: "Chat Qwen Web via Cookie (butuh QWEN_COOKIE)",
  extra: "Butuh QWEN_COOKIE dari chat.qwen.ai. Tanpa cookie, plugin otomatis jatuh ke engine gratis lain.",
});
