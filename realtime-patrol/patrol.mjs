#!/usr/bin/env node
// 实时数据巡检（Master 2026-12-20 要求：所有实时性数据都要巡检，
// 获取失败/超时/过期触发巡检）。纯脚本判定本地账本/心跳新鲜度，不耗 token；
// 异常才由 hook 唤 worker 亲自诊断修复（复用 latency-patrol 模式）。
// 覆盖：情报站推送/补科普账本、AgentRouter 签到、Muse 额度 hook、
// latency-patrol 自身存活、微信/QQ 守护心跳（通讯状态同步的本地代理信号）、
// Obsidian 日记 GitHub 同步记录。情报站/技术站 artifact 本体新鲜度由
// 被唤起的 worker 用 listIntel/getHome + cron.runs 复核（脚本无 artifact 通道）。
import { readFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const THRESHOLDS = {
  intelPushLedgerStaleH: 25,   // 早晚双班允许一班无新跳过（最大正常间隔约24h）；>25h 疑刷新/推送链断（2026-12-20 早报跳过时账本龄26.2h）
  intelBackfillStaleH: 30,     // 每日 15:50 补科普
  quotaHookStaleMin: 70,       // 30 分钟轮询
  latencyLedgerStaleMin: 20,   // 5 分钟轮询
  bridgeHealthStaleMin: 5,     // 守护心跳
  diarySyncStaleH: 48,         // 每晚 23:30 同步，允许一晚失败补推
  checkinDeadlineCst: '10:30', // AgentRouter 每日约 09:41 签到
};

const H = homedir();
const ageH = (ms, now) => (now - ms) / 3600_000;
function lastJsonl(p) {
  if (!existsSync(p)) return null;
  const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch {} }
  return null;
}
function mtime(p) { try { return statSync(p).mtimeMs; } catch { return null; } }

export function runPatrol(nowMs = Date.now(), root = H) {
  const breaches = [], checks = {};
  const add = (source, rule, detail) => breaches.push({ source, rule, detail });
  const stale = (source, rule, tsMs, maxH, label) => {
    checks[source] = tsMs ? { ageH: Math.round(ageH(tsMs, nowMs) * 10) / 10 } : { missing: true };
    if (!tsMs) add(source, rule, `${label} 账本缺失/不可读`);
    else if (ageH(tsMs, nowMs) > maxH) add(source, rule, `${label} 已 ${checks[source].ageH}h 未更新（阈值 ${maxH}h）`);
  };

  const push = lastJsonl(join(root, 'workspace/goals/ai/hidden_files/qingbao-push-ledger.jsonl'));
  stale('intel_push', 'ledger_stale', push?.sentAt ? Date.parse(push.sentAt) : null,
    THRESHOLDS.intelPushLedgerStaleH, '情报推送台账');
  const back = lastJsonl(join(root, 'workspace/goals/ai/hidden_files/backfill-ledger.jsonl'));
  stale('intel_backfill', 'ledger_stale', back?.ts ? Date.parse(back.ts) : null,
    THRESHOLDS.intelBackfillStaleH, '情报补科普账本');
  if (back && back.ok === false) add('intel_backfill', 'last_failed', '情报补科普最近一次执行失败');

  // AgentRouter 签到：CST 当天 10:30 后仍无当天成功记录
  const cst = new Date(nowMs + 8 * 3600_000);
  const todayCst = cst.toISOString().slice(0, 10);
  const hhmm = cst.toISOString().slice(11, 16);
  const chk = lastJsonl(join(root, 'workspace/goals/ai-key/hidden_files/agentrouter-checkin.jsonl'));
  checks.agentrouter_checkin = { lastDate: chk?.date ?? null, result: chk?.result ?? null, todayCst };
  if (chk && chk.result !== 'success') add('agentrouter_checkin', 'last_failed', `签到最近记录 ${chk.date} result=${chk.result}`);
  else if (hhmm >= THRESHOLDS.checkinDeadlineCst && chk?.date !== todayCst)
    add('agentrouter_checkin', 'missing_today', `CST ${hhmm} 仍无 ${todayCst} 签到记录（最近 ${chk?.date ?? '无'}）`);

  stale('quota_hook', 'log_stale', mtime(join(root, 'hooks/logs/muse-quota-alert.jsonl')),
    THRESHOLDS.quotaHookStaleMin / 60, 'Muse 额度 hook 日志');
  stale('latency_patrol', 'ledger_stale', mtime(join(root, 'workspace/projects/latency-patrol/state/patrol-ledger.jsonl')),
    THRESHOLDS.latencyLedgerStaleMin / 60, 'latency-patrol 账本');

  for (const [name, dir] of [['wechat_bridge', 'wechat-ilink-bridge'], ['qq_bridge', 'qq-bot-bridge']]) {
    let ts = null, status = null;
    try {
      const h = JSON.parse(readFileSync(join(root, `workspace/projects/${dir}/state/health.json`), 'utf8'));
      status = h.status ?? null;
      const upd = h.updatedAt || h.lastHeartbeatAckAt;
      if (upd) ts = Date.parse(upd);
    } catch {}
    checks[name] = { status, ageMin: ts ? Math.round((nowMs - ts) / 6000) / 10 : null };
    if (!ts || nowMs - ts > THRESHOLDS.bridgeHealthStaleMin * 60_000)
      add(name, 'health_stale', `${name} 守护心跳过期（status=${status}）`);
  }

  stale('diary_sync', 'record_stale', mtime(join(root, 'workspace/obsidian-vault.muse-github-snapshot-sync.json')),
    THRESHOLDS.diarySyncStaleH, 'Obsidian 日记 GitHub 同步记录');

  return { at: new Date(nowMs).toISOString(), thresholds: THRESHOLDS, checks, breaches, breachCount: breaches.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const i = process.argv.indexOf('--now');
  console.log(JSON.stringify(runPatrol(i >= 0 ? Date.parse(process.argv[i + 1]) : Date.now()), null, 1));
}
