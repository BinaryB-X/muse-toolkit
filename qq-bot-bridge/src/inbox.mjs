// QQ 群消息 inbox：守护落盘，hook 巡检，worker 认领/回复。无凭据。
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, renameSync } from "node:fs";
import { join } from "node:path";
import { STATE } from "./qq.mjs";

export const INBOX = join(STATE, "inbox.json");

export function loadInbox() {
  try { const d = JSON.parse(readFileSync(INBOX, "utf8")); if (Array.isArray(d.messages)) return d; } catch {}
  return { messages: [] };
}
function saveInbox(data) {
  mkdirSync(STATE, { recursive: true });
  const tmp = INBOX + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, INBOX);
  try { chmodSync(INBOX, 0o600); } catch {}
}

// 返回 true=新消息已落盘，false=重复 id 已忽略
export function appendMessage(rec) {
  const data = loadInbox();
  if (data.messages.some((m) => m.id === rec.id)) return false;
  data.messages.push(rec);
  if (data.messages.length > 500) data.messages = data.messages.slice(-500);
  saveInbox(data);
  return true;
}

export function markForwarded(ids, wokenAt) {
  const data = loadInbox(); let n = 0;
  for (const m of data.messages) if (ids.includes(m.id) && !m.forwardedAt) { m.forwardedAt = new Date().toISOString(); if (wokenAt) m.hookWokenAt = wokenAt; n++; }
  saveInbox(data); return n;
}

export function markReplied(id, replyText, replyId) {
  const data = loadInbox();
  const m = data.messages.find((x) => x.id === id);
  if (m) { m.repliedAt = new Date().toISOString(); m.replyText = replyText; m.inFlightSendingAt = null; if (replyId) m.replyId = replyId; saveInbox(data); }
  return m || null;
}

export function getMessage(id) { return loadInbox().messages.find((m) => m.id === id) || null; }

export function updateMessage(id, patch) {
  const data = loadInbox();
  const m = data.messages.find((x) => x.id === id);
  if (m) { Object.assign(m, patch); saveInbox(data); }
  return m || null;
}
