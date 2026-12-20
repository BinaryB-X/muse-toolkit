// 微信引用体解析（2026-12-19 修复「引用看不见」）。
//
// 协议事实（对照腾讯 openclaw-weixin 上游 types / quote-cache 文档）：
// 入站 item 可带 ref_msg: { message_item?, title?, svr_id?, partial_text? }。
// 旧版客户端把被引用正文内联在 message_item/title 里；新版可能只给
// svr_id（服务端消息 ID），正文要靠本地历史按 ID 还原。此前桥接只提取
// text_item.text，ref_msg 被整段丢弃，所以 worker 只看到新发的那句话。
//
// 本模块只做解析与本地还原，不落盘、不下载媒体：
// - parseQuote(message) -> { refId, content, title, itemType, partial } | null
// - resolveQuoteLocal(quote, messages) 用 inbox 历史补 content/attachments，
//   source 标注 inline / local_inbox / not_in_local，绝不编造引用内容。
import { createHash } from "node:crypto";

const MEDIA_LABELS = { 2: "[图片]", 4: "[文件]", 5: "[视频]" };

export function itemBody(item) {
  if (!item) return "";
  if (item.type === 1 && typeof item.text_item?.text === "string") return item.text_item.text;
  if (item.type === 3 && typeof item.voice_item?.text === "string") return item.voice_item.text;
  if (item.type === 4 && item.file_item?.file_name) return `[文件: ${item.file_item.file_name}]`;
  return MEDIA_LABELS[item.type] || "";
}

function normalizePartial(partial) {
  if (!partial || typeof partial !== "object") return null;
  const start = typeof partial.start === "string" ? partial.start : "";
  const end = typeof partial.end === "string" ? partial.end : "";
  if (!start || !end) return null;
  return {
    start,
    end,
    startindex: Number.isInteger(partial.startindex) ? partial.startindex : 0,
    endindex: Number.isInteger(partial.endindex) ? partial.endindex : 0,
    quotemd5: typeof partial.quotemd5 === "string" ? partial.quotemd5 : "",
  };
}

export function parseQuote(message) {
  const item = (message?.item_list || []).find((entry) => entry?.ref_msg);
  const ref = item?.ref_msg;
  if (!ref) return null;
  const refId = String(ref.svr_id || ref.message_item?.msg_id || "").trim() || null;
  const title = typeof ref.title === "string" ? ref.title.trim() : "";
  const body = itemBody(ref.message_item).trim();
  const parts = [title, body].filter((part, index, all) => part && all.indexOf(part) === index);
  return {
    refId,
    content: parts.length ? parts.join(" | ") : null,
    title: title || null,
    itemType: ref.message_item?.type ?? null,
    partial: normalizePartial(ref.partial_text),
    source: parts.length ? "inline" : null,
    attachments: [],
  };
}

function nthIndexOf(text, value, occurrence, fromIndex = 0) {
  if (!value || !Number.isInteger(occurrence) || occurrence < 0) return -1;
  let position = fromIndex;
  for (let current = 0; current <= occurrence; current++) {
    position = text.indexOf(value, position);
    if (position < 0) return -1;
    if (current < occurrence) position += value.length;
  }
  return position;
}

// partial_text 是「引用了原文中的一段」：用 start/end + 出现序号定位，
// quotemd5 存在时校验，校验不过就不还原（宁可给全文/占位也不伪造）。
export function resolvePartialQuote(fullText, partial) {
  if (!fullText || !partial?.start || !partial?.end) return null;
  const candidate = (mode) => {
    const start = nthIndexOf(fullText, partial.start, partial.startindex);
    if (start < 0) return null;
    const end =
      mode === "global"
        ? nthIndexOf(fullText, partial.end, partial.endindex)
        : nthIndexOf(fullText, partial.end, partial.endindex, start + partial.start.length);
    return end < start ? null : fullText.slice(start, end + partial.end.length);
  };
  const candidates = [candidate("global"), candidate("relative")].filter(
    (value, index, all) => Boolean(value) && all.indexOf(value) === index,
  );
  if (!partial.quotemd5) return candidates[0] || null;
  const expected = partial.quotemd5.toLowerCase();
  return (
    candidates.find(
      (value) => createHash("md5").update(value, "utf8").digest("hex") === expected,
    ) || null
  );
}

// svr_id 只给 ID 时按本地 inbox 还原：命中入站记录取其 text/attachments，
// 命中机器人回复（replyMessageId / replyImageMessageId，sendmessage 回包
// 的 message_id）取 replyText。修复前历史记录的 ID 有精度损失、无回复
// ID，命不中时 source=not_in_local，如实标注不猜。
export function resolveQuoteLocal(quote, messages) {
  if (!quote) return null;
  if (quote.content && !quote.partial) return quote;
  if (!quote.refId) return { ...quote, source: quote.source || "not_in_local" };
  const list = messages || [];
  const inbound = list.find((m) => m.id === quote.refId);
  const reply = inbound
    ? null
    : list.find(
        (m) => m.replyMessageId === quote.refId || m.replyImageMessageId === quote.refId,
      );
  const hit = inbound || reply;
  if (!hit) {
    return { ...quote, source: quote.content ? "inline" : "not_in_local" };
  }
  let body = inbound
    ? hit.text || (hit.attachments?.length ? "[图片]" : "")
    : hit.replyMessageId === quote.refId
      ? hit.replyText || ""
      : "[图片]";
  if (quote.partial && body) {
    body = resolvePartialQuote(body, quote.partial) || body;
  }
  const attachments = inbound
    ? hit.attachments || []
    : hit.replyImageMessageId === quote.refId && hit.replyImagePath
      ? [{ type: "image", path: hit.replyImagePath }]
      : [];
  return {
    ...quote,
    content: body || quote.content,
    author: inbound ? "Master" : "Neko",
    attachments,
    source: "local_inbox",
  };
}
