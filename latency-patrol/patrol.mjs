#!/usr/bin/env node
// 第三方平台（微信/QQ）回复速度阈值巡检。纯脚本判定，不耗模型 token；
// 异常才由 hook 唤 worker 诊断修复。Master 2026-12-19 要求。
// 用法: node patrol.mjs [--now ISO] [--window-min 60]
// 输出 JSON: {at, windowMin, channels:{wechat:{stats,breaches,diagnosis},qq:{...}}, breachCount}
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const THRESHOLDS = {
  windowMin: 60,
  minSamples: 3,          // P50 类规则最少样本，防单条误报
  lowTotalP50Ms: 40_000,  // low 总耗时 P50 > 40s
  lowSingleTotalMs: 120_000, // low 单条总耗时 > 120s
  highSingleTotalMs: 300_000, // high 单条 > 300s（长任务宽容线）
  claimP50Ms: 30_000,     // 认领 P50 > 30s（冷启动/排队异常）
  claimSingleMs: 60_000,  // 单条认领 > 60s
  lowGenP50Ms: 30_000,    // low 生成 P50 > 30s 疑工具预算被违反
  healthStaleMs: 180_000, // 守护心跳过期
  backlogMax: 5,          // inbox 未回复积压
  pendingStaleMs: 180_000, // 单条在途未回复 >180s（不等回复完成落账才发现）
};

const CHANNELS = {
  wechat: 'workspace/projects/wechat-ilink-bridge',
  qq: 'workspace/projects/qq-bot-bridge',
};

const pct = (arr, q) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const sec = (ms) => Math.round(ms / 100) / 10;

export function evaluateChannel(name, rows, diag, nowMs, th = THRESHOLDS) {
  // total 超过窗口长度的样本多为旧未回复消息被事后标记的账本假象
  // （2026-12-19 实测 gen 4839s），主体发生在窗口外，不计入统计防误报。
  const winRaw = rows.filter(r => nowMs - Date.parse(r.at) <= th.windowMin * 60_000 && Date.parse(r.at) <= nowMs
    && (r.total_ms ?? 0) <= th.windowMin * 60_000);
  // 同一条消息被多次发送（先短答/表情包、后补充正文）会各落一账：
  // claim_ms 精确到毫秒相同即同一条，只保留 total 最大（最终交付）一行。
  // 2026-12-19 17:05 实测：一条 low 两账 claim 均为 60445ms，巡检误报
  // 「认领 >60s 共 2 条」且 lowGenP50 被补充发送的 gen 扭曲。合并批次
  // 各成员 receivedAt 不同、claim_ms 不同，不会被误合并。
  const byKey = new Map();
  for (const r of winRaw) {
    if (r.claim_ms == null) { byKey.set(Symbol(), r); continue; }
    const k = `${r.scene ?? name}|${r.complexity}|${r.claim_ms}`;
    const prev = byKey.get(k);
    if (!prev || (r.total_ms ?? 0) > (prev.total_ms ?? 0)) byKey.set(k, r);
  }
  const win = [...byKey.values()];
  const low = win.filter(r => r.complexity === 'low');
  const high = win.filter(r => r.complexity !== 'low');
  // merged 样本的 claim 含等同批长任务处理完的时间，不是冷启动/排队，
  // claim 规则排除之（total/gen 仍计）；2026-12-19 实测合并跟进条
  // claim 86.8s/gen 1.4s 误触发 claim_single。
  const claimRows = win.filter(r => !r.merged);
  const stats = {
    samples: win.length, lowSamples: low.length, highSamples: high.length,
    lowTotalP50s: low.length ? sec(pct(low.map(r => r.total_ms), 0.5)) : null,
    lowGenP50s: low.length ? sec(pct(low.map(r => r.gen_ms), 0.5)) : null,
    claimP50s: claimRows.length ? sec(pct(claimRows.map(r => r.claim_ms), 0.5)) : null,
    mergedSamples: win.length - claimRows.length,
    maxTotalS: win.length ? sec(Math.max(...win.map(r => r.total_ms))) : null,
    maxClaimS: claimRows.length ? sec(Math.max(...claimRows.map(r => r.claim_ms))) : null,
  };
  const breaches = [];
  const add = (rule, detail) => breaches.push({ channel: name, rule, detail });
  if (low.length >= th.minSamples && pct(low.map(r => r.total_ms), 0.5) > th.lowTotalP50Ms)
    add('low_total_p50', `low 总耗时 P50 ${stats.lowTotalP50s}s > ${th.lowTotalP50Ms / 1000}s (n=${low.length})`);
  // 同一交付时刻(at 相同)的多行只算一次单条超时：合并批次各成员同 at，
  // 此前会数成多条；close-merged 补关的被覆盖旧条目与主回复同 at，其
  // total 含等后续同主题回复的时间，该事件已由 pending_stale 报告，
  // 只以主回复(非 merged)一行计，防同一事件换规则重复唤起
  // (2026-12-19 17:11 微信图片批次 pending 416s 实测)。
  const byDelivery = new Map();
  for (const r of win) {
    const prev = byDelivery.get(r.at);
    if (!prev || (prev.superseded && !r.superseded)
      || (Boolean(prev.superseded) === Boolean(r.superseded) && prev.merged && !r.merged)
      || (Boolean(prev.superseded) === Boolean(r.superseded) && Boolean(prev.merged) === Boolean(r.merged) && (r.total_ms ?? 0) > (prev.total_ms ?? 0)))
      byDelivery.set(r.at, r);
  }
  // superseded(被后续同主题回复覆盖补关单)不计单条超时：事件已由
  // pending_stale 报告过，total 含等后续回复时间(2026-12-19 17:11)。
  const deliveries = [...byDelivery.values()].filter(r => !r.superseded);
  const slowLow = deliveries.filter(r => r.complexity === 'low' && r.total_ms > th.lowSingleTotalMs);
  if (slowLow.length) add('low_single_total', `low 单条 >${th.lowSingleTotalMs / 1000}s 共 ${slowLow.length} 条，最慢 ${sec(Math.max(...slowLow.map(r => r.total_ms)))}s`);
  const slowHigh = deliveries.filter(r => r.complexity !== 'low' && r.total_ms > th.highSingleTotalMs);
  if (slowHigh.length) add('high_single_total', `high 单条 >${th.highSingleTotalMs / 1000}s 共 ${slowHigh.length} 条，最慢 ${sec(Math.max(...slowHigh.map(r => r.total_ms)))}s`);
  if (claimRows.length >= th.minSamples && pct(claimRows.map(r => r.claim_ms), 0.5) > th.claimP50Ms)
    add('claim_p50', `认领 P50 ${stats.claimP50s}s > ${th.claimP50Ms / 1000}s (n=${claimRows.length})，疑冷启动排队/串行积压`);
  const slowClaim = claimRows.filter(r => r.claim_ms > th.claimSingleMs);
  if (slowClaim.length) add('claim_single', `单条认领 >${th.claimSingleMs / 1000}s 共 ${slowClaim.length} 条，最慢 ${sec(Math.max(...slowClaim.map(r => r.claim_ms)))}s`);
  if (low.length >= th.minSamples && pct(low.map(r => r.gen_ms), 0.5) > th.lowGenP50Ms)
    add('low_gen_p50', `low 生成 P50 ${stats.lowGenP50s}s > ${th.lowGenP50Ms / 1000}s，疑 low 零工具预算被违反（查记忆/读文件/串行工具）`);
  // session_paused is an intentional 1h backoff (ret=-14): the wechat hook
  // and zombie takeover already exempt it; patrol must too, else it wakes
  // a worker every cooldown for a known-paused daemon.
  if (diag.healthStatus !== 'session_paused' && diag.healthAgeMs != null && diag.healthAgeMs > th.healthStaleMs)
    add('daemon_health_stale', `守护心跳 ${sec(diag.healthAgeMs)}s 未更新（status=${diag.healthStatus}）`);
  if (diag.backlog != null && diag.backlog > th.backlogMax)
    add('inbox_backlog', `inbox 未回复积压 ${diag.backlog} > ${th.backlogMax}`);
  if (diag.pendingOldestMs != null && diag.pendingOldestMs > th.pendingStaleMs)
    add('pending_stale', `在途未回复最久 ${sec(diag.pendingOldestMs)}s > ${th.pendingStaleMs / 1000}s（共 ${diag.pendingCount ?? 1} 条），不等落账即巡检`);
  return { stats, breaches, diagnosis: diag };
}

function readJsonl(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
}
function diagnose(base, nowMs) {
  const diag = { healthStatus: null, healthAgeMs: null, backlog: null, pendingOldestMs: null, pendingCount: 0 };
  try {
    const h = JSON.parse(readFileSync(join(base, 'state/health.json'), 'utf8'));
    diag.healthStatus = h.status ?? null;
    const upd = h.updatedAt || h.lastHeartbeatAckAt;
    if (upd) diag.healthAgeMs = nowMs - Date.parse(upd);
  } catch {}
  try {
    const inbox = JSON.parse(readFileSync(join(base, 'state/inbox.json'), 'utf8'));
    const arr = Array.isArray(inbox) ? inbox : (inbox.messages || []);
    // 只算窗口内收到、已等 >5 分钟仍未回复的，历史遗留不误报
    diag.backlog = arr.filter(m => !m.repliedAt && m.receivedAt &&
      nowMs - Date.parse(m.receivedAt) > 5 * 60_000 &&
      nowMs - Date.parse(m.receivedAt) <= THRESHOLDS.windowMin * 60_000).length;
    // 在途未回复（窗口内收到）：最久一条年龄，防回复完成落账前巡检盲区
    // （2026-12-19 QQ 哥哥消息 total 502s，巡检 06:06:15 跑时尚未落账）。
    const pending = arr.filter(m => !m.repliedAt && m.receivedAt &&
      nowMs - Date.parse(m.receivedAt) <= THRESHOLDS.windowMin * 60_000 &&
      nowMs >= Date.parse(m.receivedAt));
    diag.pendingCount = pending.length;
    if (pending.length) diag.pendingOldestMs = Math.max(...pending.map(m => nowMs - Date.parse(m.receivedAt)));
  } catch {}
  return diag;
}

export function runPatrol(nowMs = Date.now(), root = homedir()) {
  const channels = {};
  let breachCount = 0;
  for (const [name, rel] of Object.entries(CHANNELS)) {
    const base = join(root, rel);
    const rows = readJsonl(join(base, 'state/latency.jsonl'));
    channels[name] = evaluateChannel(name, rows, diagnose(base, nowMs), nowMs);
    breachCount += channels[name].breaches.length;
  }
  return { at: new Date(nowMs).toISOString(), windowMin: THRESHOLDS.windowMin, thresholds: THRESHOLDS, channels, breachCount };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const i = process.argv.indexOf('--now');
  const nowMs = i >= 0 ? Date.parse(process.argv[i + 1]) : Date.now();
  console.log(JSON.stringify(runPatrol(nowMs), null, 1));
}
