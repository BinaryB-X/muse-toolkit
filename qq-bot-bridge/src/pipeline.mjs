// 出站管线（学 AstrBot 官机扩展 qqoffice_expand + 核心 segmented_reply/rate_limit 设计，只学设计）：
// 频控令牌桶、被动回复配额记账、主动消息日配额、分段回复、Markdown 降级、错误分类重试。
import { readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { STATE } from "./qq.mjs";

const QUOTA_FILE = join(STATE, "quota.json");
const SEQ_FILE = join(STATE, "msgseq.json");
const LOCK_FILE = join(STATE, "pipeline.lock");

// 跨进程文件锁：守护（ACK/进度提示）与 cli（worker 正式回复）会并发分配 msg_seq/记配额，
// 必须串行化读-改-写，否则同一 msg_id 可能分配到相同 msg_seq（官方报 40054005）。
function withFileLock(fn) {
  mkdirSync(STATE, { recursive: true });
  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try { fd = openSync(LOCK_FILE, "wx"); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      // 陈旧锁（进程崩溃残留）超时清理
      try { if (Date.now() - statSync(LOCK_FILE).mtimeMs > 10_000) { unlinkSync(LOCK_FILE); continue; } } catch {}
      if (Date.now() > deadline) throw new Error("pipeline 锁等待超时");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try { return fn(); } finally { try { closeSync(fd); } catch {} try { unlinkSync(LOCK_FILE); } catch {} }
}
const PASSIVE_WINDOW_MS = 60 * 60 * 1000;
export const PASSIVE_LIMIT = { group: 5, groupAdmin: 50, c2c: 4 };
export const PROACTIVE_DAILY_LIMIT = 1000;

// ---- 频控：令牌桶（突发 5，恢复 2/s），避免刷屏触发平台频控 ----
let tokens = 5, lastRefill = Date.now();
export async function throttle() {
  const now = Date.now();
  tokens = Math.min(5, tokens + ((now - lastRefill) / 1000) * 2);
  lastRefill = now;
  if (tokens >= 1) { tokens -= 1; return; }
  const wait = Math.ceil((1 - tokens) / 2 * 1000);
  await new Promise((r) => setTimeout(r, wait));
  tokens = 0; lastRefill = Date.now();
}

// ---- 配额记账 ----
function loadQuota() {
  try { return JSON.parse(readFileSync(QUOTA_FILE, "utf8")); } catch { return { passive: {}, proactive: {} }; }
}
function saveQuota(q) {
  mkdirSync(STATE, { recursive: true });
  const tmp = QUOTA_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(q, null, 2), { mode: 0o600 });
  renameSync(tmp, QUOTA_FILE);
  try { chmodSync(QUOTA_FILE, 0o600); } catch {}
}
const todayKey = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });

export function passiveRemaining(msgId, scene = "group", isAdmin = false) {
  const limit = scene === "c2c" ? PASSIVE_LIMIT.c2c : isAdmin ? PASSIVE_LIMIT.groupAdmin : PASSIVE_LIMIT.group;
  const rec = loadQuota().passive[msgId];
  if (!rec || Date.now() - rec.firstAt > PASSIVE_WINDOW_MS) return limit;
  return Math.max(0, limit - rec.count);
}
export function recordPassive(msgId) {
  return withFileLock(() => {
    const q = loadQuota(); const now = Date.now();
    // 顺手清理过期窗口，防文件膨胀
    for (const [k, v] of Object.entries(q.passive)) if (now - v.firstAt > PASSIVE_WINDOW_MS) delete q.passive[k];
    const rec = q.passive[msgId] || { firstAt: now, count: 0 };
    rec.count += 1; q.passive[msgId] = rec; saveQuota(q);
    return rec.count;
  });
}

// ---- msg_seq 严格递增（v2.6 双段回复）：同一 msg_id 的被动回复序号跨进程持久化分配。
// ACK 占 seq=1，正式回复从 2 开始，分段/进度提示继续递增；发送失败也烧号，保证不重号。
function loadSeq() {
  try { return JSON.parse(readFileSync(SEQ_FILE, "utf8")); } catch { return {}; }
}
function saveSeq(s) {
  mkdirSync(STATE, { recursive: true });
  const tmp = SEQ_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  renameSync(tmp, SEQ_FILE);
  try { chmodSync(SEQ_FILE, 0o600); } catch {}
}
export function nextMsgSeq(msgId) {
  return withFileLock(() => {
    const s = loadSeq(); const now = Date.now();
    for (const [k, v] of Object.entries(s)) if (now - v.firstAt > PASSIVE_WINDOW_MS * 2) delete s[k];
    const rec = s[msgId] || { firstAt: now, seq: 0 };
    rec.seq += 1; s[msgId] = rec; saveSeq(s);
    return rec.seq;
  });
}
export function peekMsgSeq(msgId) {
  return loadSeq()[msgId]?.seq || 0;
}
export function proactiveUsedToday() { return loadQuota().proactive[todayKey()] || 0; }
export function recordProactive(n = 1) {
  return withFileLock(() => {
    const q = loadQuota(); const k = todayKey();
    q.proactive = { [k]: (q.proactive[k] || 0) + n }; // 只留今天
    saveQuota(q);
    return q.proactive[k];
  });
}
export function quotaSnapshot() {
  const q = loadQuota(); const now = Date.now();
  const active = Object.values(q.passive).filter((v) => now - v.firstAt <= PASSIVE_WINDOW_MS);
  return {
    proactive_today: proactiveUsedToday(), proactive_limit: PROACTIVE_DAILY_LIMIT,
    passive_windows_active: active.length,
    passive_replies_in_window: active.reduce((s, v) => s + v.count, 0),
  };
}

// ---- 分段回复（学 segmented_reply）：长闲聊拆短句更像真人；长文不切碎 ----
export function segmentText(text, { threshold = 180, maxSegments = 3 } = {}) {
  const t = (text || "").trim();
  if (t.length <= threshold) return [t];
  if (t.length > 900) return chunkLong(t); // 长文按上限分块，不按句切碎
  const parts = t.match(/.*?[。？！~…\n]+|.+$/gs)?.map((s) => s.trim()).filter(Boolean) || [t];
  if (parts.length <= 1) return [t];
  // 合并过短片段，控制段数（被动配额只有 5 次）
  const segs = [];
  for (const p of parts) {
    if (segs.length && (segs[segs.length - 1].length < 40 || segs.length >= maxSegments)) segs[segs.length - 1] += p;
    else segs.push(p);
  }
  return segs.slice(0, maxSegments);
}
export function chunkLong(text, max = 1800) {
  const out = []; let rest = text;
  while (cpLen(rest) > max) {
    const head = cpSlice(rest, 0, max);
    let cut = head.lastIndexOf("\n");
    if (cut < max * 0.5) cut = max; else cut = cpLen(head.slice(0, cut));
    out.push(cpSlice(rest, 0, cut)); rest = cpSlice(rest, cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}
export const segmentIntervalMs = (seg) => Math.min(2500, 600 + seg.length * 12); // 模拟打字间隔（对数感）

// ---- 错误分类与重试（学官机扩展：仅明确可重试才重试，未知结果不重发防重复）----
export function classifyError(e) {
  const m = String(e?.message || e);
  if (/HTTP 401|code=1124[0-9]|token/i.test(m)) return "auth";
  if (/HTTP 429|频控|rate/i.test(m)) return "rate_limit";
  if (/HTTP 5\d\d/.test(m)) return "server";
  if (/40034005|40054005/.test(m)) return "passive_expired";
  if (/40034105/.test(m)) return "proactive_denied";
  if (/11253/.test(m)) return "no_permission";
  return "other";
}
export async function withRetry(fn, { tries = 2 } = {}) {
  let last;
  for (let i = 0; i <= tries; i++) {
    try { return await fn(i); } catch (e) {
      last = e;
      const kind = classifyError(e);
      if (!["rate_limit", "server"].includes(kind) || i === tries) throw e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1) + Math.random() * 400));
    }
  }
  throw last;
}

// 出站清洗（v2.8.0 强化，Master 报「传输偶尔出现控制」）：剥离思考/脚手架标签、
// ANSI 转义、C0/C1 控制字符（保留 \n \t）、零宽空格/BOM、孤立代理对与替换字符，
// 避免 QQ 客户端把控制符渲染成方框/乱码。ZWJ/ZWNJ 保留（emoji 组合需要）。
export function cleanOutbound(text) {
  return String(text || "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // ANSI CSI
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // ANSI OSC
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\/?(thinking|reasoning|system|tool_call|function_calls|invoke|parameter)[^>]*>/gi, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/[\u200b\ufeff\ufffd]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "") // 孤立代理对
    .trim();
}
// 码点安全长度/切片：按 Array.from（码点）计，避免切坏 emoji 代理对产生乱码
export const cpLen = (s) => Array.from(s || "").length;
export function cpSlice(s, start, end) { return Array.from(s || "").slice(start, end).join(""); }
