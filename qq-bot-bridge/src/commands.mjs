// 指令系统（学 AstrBot 指令/权限分级设计，只学设计）：
// 确定性快指令在守护侧直接回（不唤模型，毫秒级）；其余指令标注后交 hook worker。
// 权限：master > family；群管/重要操作永不在群里执行（边界不变）。
export const COMMANDS = [
  { name: "help", aliases: ["帮助", "菜单"], usage: "/help", desc: "看指令菜单", tier: "all", fast: true },
  { name: "ping", aliases: ["在吗", "状态"], usage: "/ping", desc: "看 Neko 在线状态", tier: "all", fast: true },
  { name: "whoami", aliases: ["我是谁", "档案"], usage: "/whoami", desc: "看你的档案与偏好记录", tier: "all", fast: true },
  { name: "remember", aliases: ["记住", "记一下"], usage: "/记住 <内容>", desc: "记一条你的偏好到档案", tier: "all", fast: false },
  { name: "intel", aliases: ["情报"], usage: "/情报", desc: "最新情报摘要", tier: "all", fast: false },
  { name: "meme", aliases: ["表情包", "来张图"], usage: "/表情包 [情绪]", desc: "来一张表情包", tier: "all", fast: false },
];

export function parseCommand(text) {
  const t = (text || "").trim();
  const m = t.match(/^[/／](\S+)\s*([\s\S]*)$/) || t.match(/^(帮助|菜单|在吗|我是谁|档案|情报|表情包|来张图)$/);
  if (!m) return null;
  const word = m[1].toLowerCase();
  const cmd = COMMANDS.find((c) => c.name === word || c.aliases.includes(word));
  if (!cmd) return { unknown: word, args: (m[2] || "").trim() };
  return { ...cmd, args: (m[2] || "").trim() };
}

export function helpText() {
  return "Neko 指令菜单喵：\n" + COMMANDS.map((c) => `${c.usage} — ${c.desc}`).join("\n")
    + "\n直接 @我 聊天也可以，@完两分钟内不用再 @ 就能续聊哦。";
}
