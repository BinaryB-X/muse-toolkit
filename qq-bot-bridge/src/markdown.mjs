// Markdown 发送三级降级（v2.12.0，学 AstrBot _send_with_markdown_fallback 设计，只学设计）：
// 1) Markdown msg_type=2 直发；2) 失败降级为去 Markdown 标记的纯文本 msg_type=0；
// 3) 纯文本仍失败（多为超长）按段截断分片发送，保住标题与前段内容不整条丢失。
// 情报早晚报走此链：排版好看优先，任何一环被拒都不丢推送。

export function stripMarkdown(md) {
  return String(md || "")
    .replace(/```[a-zA-Z]*\n?/g, "").replace(/```/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1 $2")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "· ")
    .replace(/^\s*\d+[.、)]\s+/gm, (m) => m.trim() + " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1").replace(/__([^_]+)__/g, "$1")
    .replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^---+$/gm, "———")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function chunkPlain(text, max = 1800) {
  const chunks = []; let cur = "";
  for (const para of String(text).split(/\n{2,}/)) {
    const p = para.trim(); if (!p) continue;
    if (p.length > max) { // 超长段按行再切
      if (cur) { chunks.push(cur); cur = ""; }
      let line = "";
      for (const l of p.split("\n")) {
        if ((line + "\n" + l).length > max && line) { chunks.push(line); line = l; }
        else line = line ? line + "\n" + l : l;
        while (line.length > max) { chunks.push(line.slice(0, max)); line = line.slice(max); }
      }
      if (line) cur = line;
    } else if ((cur + "\n\n" + p).length > max && cur) { chunks.push(cur); cur = p; }
    else cur = cur ? cur + "\n\n" + p : p;
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [String(text).slice(0, max)];
}

// senders: { markdown(text)->Promise<result>, plain(text)->Promise<result> } 注入便于自测
export async function sendMarkdownWithFallback(md, senders) {
  const content = String(md || "").trim();
  if (!content) throw new Error("内容为空");
  try {
    const r = await senders.markdown(content);
    return { ...r, mode: "markdown", segments: 1 };
  } catch (e1) {
    const plain = stripMarkdown(content);
    try {
      const r = await senders.plain(plain);
      return { ...r, mode: "plain_fallback", segments: 1, markdownError: e1.message };
    } catch (e2) {
      const chunks = chunkPlain(plain);
      let last = null;
      for (const c of chunks) last = await senders.plain(c);
      return { ...last, mode: "plain_chunked_fallback", segments: chunks.length,
        markdownError: e1.message, plainError: e2.message };
    }
  }
}
