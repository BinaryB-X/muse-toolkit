// QQ 官方机器人桥接核心：换 access_token + 群聊主动发送。
// 凭据只从环境变量或 state/credentials.json（0600）读取，绝不打印。
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const STATE = join(ROOT, "state");
const TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const API_BASE = process.env.QQ_API_BASE || "https://api.sgroup.qq.com";

export function loadCredentials() {
  if (process.env.QQ_APP_ID && process.env.QQ_APP_SECRET) {
    return { appId: process.env.QQ_APP_ID, clientSecret: process.env.QQ_APP_SECRET };
  }
  const p = join(STATE, "credentials.json");
  if (existsSync(p)) {
    const c = JSON.parse(readFileSync(p, "utf8"));
    if (c.appId && c.clientSecret) return c;
  }
  return null;
}

function readJson(p) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}
function writePrivate(p, obj) {
  writeFileSync(p, JSON.stringify(obj, null, 2), { mode: 0o600 });
  try { chmodSync(p, 0o600); } catch {}
}

export async function getAccessToken(force = false) {
  const cachePath = join(STATE, "token.json");
  const cache = readJson(cachePath);
  if (!force && cache?.access_token && cache.expires_at > Date.now() + 60_000) {
    return cache.access_token;
  }
  const cred = loadCredentials();
  if (!cred) throw new Error("缺少 QQ 凭据：未找到环境变量或 state/credentials.json");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: cred.appId, clientSecret: cred.clientSecret }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`换取 access_token 失败 HTTP ${res.status} code=${data.code ?? "?"} msg=${data.message ?? ""}`);
  }
  const ttl = Number(data.expires_in || 7200) * 1000;
  writePrivate(cachePath, { access_token: data.access_token, expires_at: Date.now() + ttl });
  return data.access_token;
}

export async function api(path, options = {}) {
  const token = await getAccessToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `QQBot ${token}`,
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`QQ API ${path} 失败 HTTP ${res.status} code=${data.err_code ?? data.code ?? "?"} msg=${data.message ?? ""} trace=${data.trace_id ?? ""}`);
  }
  return data;
}

// 群聊主动消息：不带 msg_id 即主动发送，受群主动发言开关与配额限制。
export async function sendGroupText(groupOpenid, content) {
  if (!groupOpenid) throw new Error("缺少 group_openid，先在群里 @机器人 发一条并运行 listen-once 捕获");
  if (!content?.trim()) throw new Error("内容为空");
  return api(`/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
    method: "POST",
    body: JSON.stringify({ msg_type: 0, content }),
  });
}

// 被动回复：带 msg_id 回复群消息（不占主动配额）；失败由调用方降级主动发送。
export async function replyGroupText(groupOpenid, content, msgId, msgSeq) {
  if (!groupOpenid) throw new Error("缺少 group_openid");
  if (!content?.trim()) throw new Error("内容为空");
  // msg_seq 由 pipeline.nextMsgSeq 严格递增分配（v2.6）；未传时省略，官方默认 1
  const body = { msg_type: 0, content, msg_id: msgId };
  if (msgSeq != null) body.msg_seq = msgSeq;
  return api(`/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function loadGroup() {
  return readJson(join(STATE, "group.json"));
}
export function saveGroup(groupOpenid, sourceEvent) {
  writePrivate(join(STATE, "group.json"), {
    group_openid: groupOpenid,
    source_event: sourceEvent,
    captured_at: new Date().toISOString(),
  });
}

// ---- v2.0 完整能力（官方 api-v2）----
import { readFileSync as _rf, statSync as _stat } from "node:fs";
import { basename as _bn } from "node:path";
async function sendMsg(path, body, msgId, msgSeq) {
  if (msgId) { body.msg_id = msgId; if (msgSeq != null) body.msg_seq = msgSeq; }
  return api(path, { method: "POST", body: JSON.stringify(body) });
}
export const groupPath = g => `/v2/groups/${encodeURIComponent(g)}/messages`;
export const c2cPath = u => `/v2/users/${encodeURIComponent(u)}/messages`;
export async function sendGroupMarkdown(g, md, msgId, keyboard, msgSeq) {
  const b = { msg_type: 2, markdown: { content: md } }; if (keyboard) b.keyboard = keyboard;
  return sendMsg(groupPath(g), b, msgId, msgSeq);
}
export async function sendC2CText(u, content, msgId, msgSeq) { return sendMsg(c2cPath(u), { msg_type: 0, content }, msgId, msgSeq); }
export async function sendC2CMarkdown(u, md, msgId, keyboard, msgSeq) {
  const b = { msg_type: 2, markdown: { content: md } }; if (keyboard) b.keyboard = keyboard;
  return sendMsg(c2cPath(u), b, msgId, msgSeq);
}
// typing 不带 msg_id（v2.6）：避免占用被动回复配额与 msg_seq=1，ACK 才能占 seq=1
export async function sendC2CTyping(u, secs=10) { return sendMsg(c2cPath(u), { msg_type: 6, input_notify: { input_type: 1, input_second: secs } }); }
// 富媒体：file_type 1图片 2视频 3语音(silk) 4文件；本地文件 base64 或 URL
// v2.9.1：file_type=1 上传接口只认 png/jpg（webp/gif/bmp 报 850019），本地图片先转 png；
// 出站成败落 state/outbound.jsonl，此前失败无日志导致「收不到」无从排查。
import { prepareImageForQQ, logOutbound } from "./outbound.mjs";
import { chunkedUpload, CHUNKED_THRESHOLD } from "./chunked-upload.mjs";
export async function uploadMedia(scene, target, fileType, source) {
  const body = { file_type: fileType, srv_send_msg: false };
  let meta = {};
  if (/^https?:\/\//.test(source)) {
    if (fileType === 1 && /\.(webp|gif|bmp)(\?|$)/i.test(source))
      throw new Error("URL 图片为 webp/gif/bmp，QQ 上传接口只认 png/jpg，请先下载本地再发（自动转 png）");
    body.url = source; meta = { via: "url" };
  } else { // 本地文件：≤5MB 二进制直传（带 file_name）；>5MB 走 COS 分片（v2.13.0，硬上限 200MB）
    let path = source;
    if (fileType === 1) { const p = prepareImageForQQ(source); path = p.path; meta = { format: p.format, converted: p.converted }; }
    const size = _stat(path).size;
    if (size > CHUNKED_THRESHOLD) {
      try {
        const file_info = await chunkedUpload({ scene, target, fileType, path, fileName: _bn(path), api });
        logOutbound({ scene, fileType, stage: "upload", ok: true, via: "chunked", bytes: size, ...meta });
        return file_info;
      } catch (e) {
        logOutbound({ scene, fileType, stage: "upload", ok: false, via: "chunked", bytes: size, error: e.message, ...meta });
        throw e; // 40093002/850031 已在 chunkedUpload 内明确报错，不降级重试刷额度
      }
    }
    meta = { via: "inline", bytes: size, ...meta };
    body.file_name = _bn(path); body.file_data = _rf(path).toString("base64");
  }
  const base = scene === "group" ? `/v2/groups/${encodeURIComponent(target)}/files` : `/v2/users/${encodeURIComponent(target)}/files`;
  try {
    const r = await api(base, { method: "POST", body: JSON.stringify(body) });
    if (!r.file_info) throw new Error("上传未返回 file_info");
    logOutbound({ scene, fileType, stage: "upload", ok: true, ...meta });
    return r.file_info;
  } catch (e) {
    logOutbound({ scene, fileType, stage: "upload", ok: false, error: e.message, ...meta });
    // 学 Hermes qqbot：日累计上传额度 biz_code=40093002 为不可重试错误，
    // 明确提示明天再发，避免反复重发刷额度/误判通道故障
    if (/40093002/.test(e.message)) throw new Error("QQ 今日上传额度已用完（40093002），明天再发，不要反复重试");
    throw e;
  }
}
export async function sendMedia(scene, target, fileType, source, caption, msgId, msgSeq) {
  const file_info = await uploadMedia(scene, target, fileType, source);
  const path = scene === "group" ? groupPath(target) : c2cPath(target);
  try {
    const r = await sendMsg(path, { msg_type: 7, media: { file_info }, ...(caption ? { content: caption } : {}) }, msgId, msgSeq);
    logOutbound({ scene, fileType, stage: "send", ok: true, passive: !!msgId });
    return r;
  } catch (e) {
    logOutbound({ scene, fileType, stage: "send", ok: false, passive: !!msgId, error: e.message });
    throw e;
  }
}
export async function recallGroup(g, messageId) { return api(`/v2/groups/${encodeURIComponent(g)}/messages/${encodeURIComponent(messageId)}`, { method: "DELETE" }); }
export async function recallC2C(u, messageId) { return api(`/v2/users/${encodeURIComponent(u)}/messages/${encodeURIComponent(messageId)}`, { method: "DELETE" }); }
export async function groupInfo(g) { return api(`/v2/groups/${encodeURIComponent(g)}/info`); }
export async function groupMembers(g, limit=100) { return api(`/v2/groups/${encodeURIComponent(g)}/members?limit=${limit}`); }
// 群管危险操作：默认禁用，须显式 confirm（Master 确认后由调用方传）
export async function muteMember(g, memberOpenid, expireAt, confirm) {
  if (!confirm) throw new Error("群管操作默认禁用：需 Master 确认后加 --confirm-master");
  return api(`/v2/groups/${encodeURIComponent(g)}/restrict_chat_setting`, { method: "POST",
    body: JSON.stringify({ members: [{ op: expireAt ? "add" : "del", member_openid: memberOpenid, mute_expire_at: expireAt || "" }] }) });
}
export async function removeMembers(g, memberOpenids, confirm) {
  if (!confirm) throw new Error("群管操作默认禁用：需 Master 确认后加 --confirm-master");
  return api(`/v2/groups/${encodeURIComponent(g)}/members/batch_remove`, { method: "POST",
    body: JSON.stringify({ member_openids: memberOpenids }) });
}
export async function interactionAck(interactionId, code=0) {
  return api(`/interactions/${encodeURIComponent(interactionId)}`, { method: "PUT", body: JSON.stringify({ code }) });
}
