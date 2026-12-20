// 合并转发解析（v2.12.1）：官方 api-v2 把合并转发以文本形态下发在 content：
// [群聊的聊天记录]\n=== 消息 1 ===\n[发送者] 昵称\n正文\n[附件1] 类型:图片 文件名:x.jpg 尺寸:.. 大小:.. URL:https://...
// 此前只进群上下文且被 500 字截断，附件 URL 断裂、worker 取不到原文件（Master 实测）。
// 现在结构化解析子消息，附件走正常落盘链，上下文只留摘要+详情路径。
const TYPE_MAP = { "图片": "image/jpeg", "视频": "video/mp4", "语音": "audio/amr", "文件": "application/octet-stream" };

export function parseMergedForward(content) {
  const t = String(content || "");
  if (!/^\[(群聊的)?聊天记录\]/.test(t.trim()) && !/=== 消息 \d+ ===/.test(t)) return null;
  const parts = t.split(/=== 消息 \d+ ===/).slice(1);
  if (!parts.length) return { title: "聊天记录", entries: [], raw: t.slice(0, 2000) };
  const entries = parts.map((part) => {
    const sender = (part.match(/\[发送者\]\s*(.+)/) || [])[1]?.trim() || "未知";
    const attachments = [];
    for (const m of part.matchAll(/\[附件\d+\]\s*类型:(\S+)(?:\s+文件名:(\S+))?(?:\s+尺寸:(\S+))?(?:\s+大小:(\S+))?\s+URL:(\S+)/g)) {
      attachments.push({ type: m[1], content_type: TYPE_MAP[m[1]] || "application/octet-stream",
        filename: m[2] || null, size: m[4] || null, url: m[5] });
    }
    const text = part
      .replace(/\[发送者\].*/g, "")
      .replace(/\[附件\d+\][^\n]*/g, "")
      .trim().slice(0, 500);
    return { sender, text, attachments };
  });
  return { title: "聊天记录", entries };
}

export function mergedSummary(parsed) {
  if (!parsed) return "";
  const atts = parsed.entries.flatMap((e) => e.attachments);
  const byType = {};
  for (const a of atts) byType[a.type] = (byType[a.type] || 0) + 1;
  const senders = [...new Set(parsed.entries.map((e) => e.sender))].join("、");
  const attText = Object.entries(byType).map(([k, v]) => `${k}${v}`).join("、");
  const firstText = parsed.entries.find((e) => e.text)?.text?.slice(0, 60) || "";
  return `[合并转发：${parsed.entries.length}条${attText ? `，含${attText}` : ""}，发送者 ${senders}${firstText ? `，首条「${firstText}」` : ""}]`;
}

// 详情落盘 state/merged/<hash>.json + 附件下载到 state/media（非@合并转发也存，
// 后续 @ 引用时 worker 按 detailPath 取子消息与 localPath，不再被截断丢文件）
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { STATE } from "./qq.mjs";
import { downloadUrl, MEDIA_DIR, attachmentKind, attachmentExt } from "./media.mjs";

export async function storeMergedForward(msgId, parsed) {
  const dir = join(STATE, "merged");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });
  for (const e of parsed.entries) {
    for (const a of e.attachments) {
      if (!a.url) continue; // v2.12.3：文件类附件也落盘，不再只认 image/video
      try {
        const kind = attachmentKind(a); a.kind = kind;
        const buf = await downloadUrl(a.url, kind === "image" ? {} : { maxBytes: 64 * 1024 * 1024, deadlineMs: 60_000 });
        const ext = attachmentExt(a);
        const path = join(MEDIA_DIR, `${createHash("sha256").update(buf).digest("hex").slice(0, 16)}.${ext}`);
        if (!existsSync(path)) writeFileSync(path, buf, { mode: 0o600 });
        a.localPath = path; a.bytes = buf.length;
      } catch (err) { a.downloadError = err.message; }
      delete a.url; // 签名 URL 不落盘
    }
  }
  const detailPath = join(dir, `${createHash("sha256").update(String(msgId)).digest("hex").slice(0, 16)}.json`);
  writeFileSync(detailPath, JSON.stringify({ msgId, at: new Date().toISOString(), ...parsed }, null, 2), { mode: 0o600 });
  return detailPath;
}
