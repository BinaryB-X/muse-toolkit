// 引用消息解析（v2.8.0，Master 报「引用体看不到内容」）。
// 官方 api-v2 口径（bot.q.qq.com 群@机器人消息/群消息全量模式）：
// 入站引用不在 message_reference（那是出站/频道字段），而在：
//   msg_elements[] 中 message_type=103 的元素（content/attachments/msg_idx，递归嵌套）
//   message_scene.ext 的 ref_msg_idx=被引用消息索引、msg_idx=本条消息索引
// 此前只读 message_reference.message_id，恒为 null，引用内容被整段丢弃。
export function parseSceneExt(d) {
  const ext = {};
  for (const kv of d?.message_scene?.ext || []) {
    const i = String(kv).indexOf("=");
    if (i > 0) ext[String(kv).slice(0, i)] = String(kv).slice(i + 1);
  }
  return ext;
}
function findQuoteElement(elements) {
  for (const el of elements || []) {
    if (el?.message_type === 103) return el;
    const nested = findQuoteElement(el?.msg_elements);
    if (nested) return nested;
  }
  return null;
}
const mapAtt = (list) => (list || []).map(a => ({ content_type: a.content_type, url: a.url, filename: a.filename || null, asr_refer_text: a.asr_refer_text || null, voice_wav_url: a.voice_wav_url || null }));
// 返回 { msgIdx, quote|null }；quote={refIdx, content, attachments, source}
export function parseQuote(d) {
  const ext = parseSceneExt(d);
  const el = findQuoteElement(d?.msg_elements);
  const refIdx = ext.ref_msg_idx || el?.msg_idx || d?.message_reference?.message_id || null;
  if (!el && !refIdx) return { msgIdx: ext.msg_idx || null, quote: null };
  return {
    msgIdx: ext.msg_idx || null,
    quote: {
      refIdx,
      content: (el?.content || "").trim() || null,
      attachments: mapAtt(el?.attachments),
      source: el ? "msg_elements" : "ref_only",
    },
  };
}
// 引用内容为空时按 refIdx 回查本地 inbox（入站 msgIdx / 出站 replyRefIdx），查不到明说不在本地记录
export function resolveQuoteLocal(quote, messages) {
  if (!quote || quote.content || !quote.refIdx) return quote;
  const hit = (messages || []).find(m => m.msgIdx === quote.refIdx || m.replyRefIdx === quote.refIdx);
  if (!hit) return { ...quote, content: null, source: "not_in_local" };
  const content = hit.msgIdx === quote.refIdx ? (hit.text || null) : (hit.replyText || null);
  return { ...quote, content, author: hit.author?.username || null, source: "local_inbox" };
}
export const QUOTE_MISSING_NOTE = "引用内容不在本地记录";
// 入站空值分类（v2.8.0）：content 为空不等于表情——引用消息正文在 msg_elements、
// 纯@无正文、附件消息 content 可空。此前 worker 拿到 text="" 猜成表情贴纸，误导用户。
export function describeInbound(d, text, quote) {
  const elementTypes = (d?.msg_elements || []).map(e => e?.message_type ?? null);
  const kind = (text || "").trim() ? "text"
    : quote ? "quote_only"
    : (d?.attachments || []).length ? "attachment_only"
    : "empty_unknown";
  return { kind, diag: { messageType: d?.message_type ?? null, elementTypes, attachmentCount: (d?.attachments || []).length, contentLen: (d?.content || "").length, rawKeys: Object.keys(d || {}) } };
}
