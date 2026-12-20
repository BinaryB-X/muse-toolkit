// 群聊主动插话低频版（v2.12.0，Master 2026-12-18 拍板）。
// 设计借鉴 AstrBot proactive_chat / smart_wakeup（灵犀）退却节律，只学设计不抄代码：
// 沉默计时+随机间隔+免打扰+日上限+未回复退却+厌烦词退却+话题去重。
// 守护层只做确定性闸门与触发，生成必须走 Muse worker（hook 唤醒），worker 可 [SKIP]；
// 发送前 cli proactive-send 复核群里已有新对话则放弃，避免插错时机。
import { readFileSync, appendFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { STATE } from "./qq.mjs";

export const PROACTIVE_LEDGER = join(STATE, "proactive-group.jsonl");
export const PROACTIVE_PARAMS = {
  quietStartHour: 23, quietEndHour: 8,        // 北京时间 23:00-08:00 不主动
  dailyCap: 2,                                // 每日最多主动发送 2 次
  dailyTriggerCap: 3,                         // 每日最多唤醒 worker 3 次（防 SKIP 循环烧额度）
  silenceBaseMin: 45, silenceJitterMin: 45,   // 冷场 45~90 分钟随机（话题指纹定抖动，同话题稳定）
  topicWindowHours: 8, topicMinMsgs: 4, topicMinAuthors: 2, topicMinChars: 30,
  staleAfterHours: 6,                         // 最后一句超过 6 小时话题已凉透，不硬接
  minGapHours: 3,                             // 两次主动发送最小间隔
  unansweredWindowMin: 60,                    // 主动后 60 分钟无人接话算未回复
  pushBlackoutMin: 30,                        // 情报推送后 30 分钟内不主动（07:00/22:00 班次+自发言识别）
  selfQuietMin: 30,                           // 自己刚说过话 30 分钟内不主动
};
export const ANNOY_WORDS = ["别吵", "安静点", "安静一下", "别说话", "太吵", "闭嘴", "别插话", "不要主动", "别主动", "少说话"];

export function beijingParts(now = Date.now()) {
  const d = new Date(now + 8 * 3600_000);
  return { hour: d.getUTCHours(), minute: d.getUTCMinutes(),
    date: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}` };
}
export function inQuietHours(now = Date.now()) {
  const { hour } = beijingParts(now);
  return hour >= PROACTIVE_PARAMS.quietStartHour || hour < PROACTIVE_PARAMS.quietEndHour;
}

export function loadProactiveLedger() {
  try {
    return readFileSync(PROACTIVE_LEDGER, "utf8").trim().split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
export function logProactive(event) {
  try {
    mkdirSync(STATE, { recursive: true });
    appendFileSync(PROACTIVE_LEDGER, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });
    try { chmodSync(PROACTIVE_LEDGER, 0o600); } catch {}
  } catch {}
}

export function topicFingerprint(msgs) {
  const norm = msgs.map((m) => String(m.text || "").replace(/\s+/g, "").slice(0, 60)).join("|");
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}
function jitterMin(fp) {
  return parseInt(fp.slice(0, 4), 16) % (PROACTIVE_PARAMS.silenceJitterMin + 1);
}

// 未回复退却等级：连续主动发送后窗口内无人接话的次数（有人接话清零）
export function retreatLevel(ledger, context, now = Date.now()) {
  const sent = ledger.filter((e) => e.type === "sent");
  let level = 0;
  for (let i = sent.length - 1; i >= 0; i--) {
    const t = new Date(sent[i].at).getTime();
    if (now - t < PROACTIVE_PARAMS.unansweredWindowMin * 60_000) break; // 还没到判定窗口
    const answered = context.some((e) => !e.self && e.role !== "system"
      && new Date(e.at).getTime() > t
      && new Date(e.at).getTime() < t + PROACTIVE_PARAMS.unansweredWindowMin * 60_000);
    if (answered) break;
    level++;
  }
  return Math.min(level, 3);
}

// 纯函数闸门：context=群上下文条目，ledger=主动账本，pendingGroup=未处理群消息数
export function evaluateProactive({ context = [], ledger = [], now = Date.now(), pendingGroup = 0 } = {}) {
  const P = PROACTIVE_PARAMS;
  const no = (reason, extra = {}) => ({ ok: false, reason, ...extra });
  if (inQuietHours(now)) return no("quiet_hours");
  const today = beijingParts(now).date;
  const todayEvents = ledger.filter((e) => beijingParts(new Date(e.at).getTime()).date === today);
  if (todayEvents.some((e) => e.type === "retreat" && e.reason === "annoy_words")) return no("annoy_retreat_today");
  const sentToday = todayEvents.filter((e) => e.type === "sent").length;
  if (sentToday >= P.dailyCap) return no("daily_cap", { sentToday });
  const triggersToday = todayEvents.filter((e) => e.type === "trigger").length;
  if (triggersToday >= P.dailyTriggerCap) return no("daily_trigger_cap", { triggersToday });
  if (pendingGroup > 0) return no("pending_group_messages");
  // 情报推送黑out：07:00/22:00 班次后 30 分钟
  const { hour, minute } = beijingParts(now);
  if ((hour === 7 || hour === 22) && minute < P.pushBlackoutMin) return no("push_blackout");
  const sorted = [...context].sort((a, b) => new Date(a.at) - new Date(b.at));
  const human = sorted.filter((e) => !e.self && e.role !== "system");
  const self = sorted.filter((e) => e.self);
  if (!human.length) return no("no_topic");
  const lastHuman = human[human.length - 1];
  const lastHumanAt = new Date(lastHuman.at).getTime();
  const silenceMin = (now - lastHumanAt) / 60_000;
  if (silenceMin > P.staleAfterHours * 60) return no("topic_stale", { silenceMin: Math.round(silenceMin) });
  // 厌烦词：今天群里出现过立刻停当日（守护落 retreat 账，这里也兜底判定）
  const annoy = human.some((e) => beijingParts(new Date(e.at).getTime()).date === today
    && ANNOY_WORDS.some((w) => String(e.text || "").includes(w)));
  if (annoy) return no("annoy_words");
  // 真实话题：窗口内消息数/作者数/实质字数
  const windowMsgs = human.filter((e) => now - new Date(e.at).getTime() < P.topicWindowHours * 3600_000);
  const authors = new Set(windowMsgs.map((e) => e.author));
  const chars = windowMsgs.reduce((s, e) => s + String(e.text || "").replace(/\[图片\]|\[表情包[^\]]*\]|\[附件[^\]]*\]/g, "").length, 0);
  if (windowMsgs.length < P.topicMinMsgs || authors.size < P.topicMinAuthors || chars < P.topicMinChars)
    return no("topic_too_thin", { msgs: windowMsgs.length, authors: authors.size, chars });
  const fp = topicFingerprint(windowMsgs.slice(-6));
  // 话题去重：同一话题已主动过/已触发过不重复插
  if (ledger.some((e) => (e.type === "sent" || e.type === "trigger") && e.fingerprint === fp))
    return no("topic_duplicate", { fingerprint: fp });
  // 未回复退却：沉默门槛按 2^level 拉长；当日已有未回复则两次间隔再拉长
  const level = retreatLevel(ledger, sorted, now);
  const requiredSilence = (P.silenceBaseMin + jitterMin(fp)) * Math.pow(2, level);
  if (silenceMin < requiredSilence)
    return no("silence_not_enough", { silenceMin: Math.round(silenceMin), requiredSilence, retreatLevel: level });
  const lastSent = [...ledger].reverse().find((e) => e.type === "sent");
  if (lastSent) {
    const gapH = (now - new Date(lastSent.at).getTime()) / 3600_000;
    const requiredGap = P.minGapHours * (level > 0 ? 2 : 1); // 当日降频：未回复后间隔翻倍
    if (gapH < requiredGap) return no("min_gap", { gapH: Math.round(gapH * 10) / 10, requiredGap, retreatLevel: level });
  }
  if (self.length) {
    const lastSelf = self[self.length - 1];
    const selfAgeMin = (now - new Date(lastSelf.at).getTime()) / 60_000;
    if (selfAgeMin < P.selfQuietMin) return no("self_recent", { selfAgeMin: Math.round(selfAgeMin) });
    if (/情报|早报|晚报/.test(String(lastSelf.text || "")) && selfAgeMin < P.pushBlackoutMin)
      return no("push_blackout_self");
  }
  return { ok: true, fingerprint: fp, silenceMin: Math.round(silenceMin), requiredSilence,
    retreatLevel: level, sentToday, topicMsgs: windowMsgs.length };
}

export function proactiveSummary(now = Date.now()) {
  const ledger = loadProactiveLedger();
  const today = beijingParts(now).date;
  const todayEvents = ledger.filter((e) => beijingParts(new Date(e.at).getTime()).date === today);
  const last = ledger[ledger.length - 1] || null;
  return {
    today_sent: todayEvents.filter((e) => e.type === "sent").length,
    today_triggers: todayEvents.filter((e) => e.type === "trigger").length,
    today_skips: todayEvents.filter((e) => e.type === "skip").length,
    daily_cap: PROACTIVE_PARAMS.dailyCap,
    annoy_retreat_today: todayEvents.some((e) => e.type === "retreat" && e.reason === "annoy_words"),
    quiet_hours_now: inQuietHours(now),
    last_event: last ? { type: last.type, reason: last.reason || null, at: last.at } : null,
  };
}
