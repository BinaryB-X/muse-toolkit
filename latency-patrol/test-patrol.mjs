import assert from 'node:assert';
import { evaluateChannel, runPatrol } from './patrol.mjs';
const now = Date.parse('2026-12-19T00:40:00Z');
const row = (minAgo, complexity, claim, gen) => ({ at: new Date(now - minAgo * 60000).toISOString(), complexity, claim_ms: claim * 1000, gen_ms: gen * 1000, total_ms: (claim + gen) * 1000 });
const okDiag = { healthStatus: 'listening', healthAgeMs: 5000, backlog: 0 };

// 今早慢数据形态: low 75s/233s, high 179s claim39s
const slow = evaluateChannel('wechat', [row(17,'low',17.5,57.4), row(9,'high',39,139.8), row(7,'high',114.2,61.4), row(25,'low',27.4,206), row(30,'low',16.4,44)], okDiag, now);
const rules = slow.breaches.map(b => b.rule);
assert(rules.includes('low_total_p50'), rules.join());
assert(rules.includes('low_single_total'), rules.join());
assert(rules.includes('claim_single'), rules.join());
assert(rules.includes('low_gen_p50'), rules.join());

// 正常数据不误报
const fine = evaluateChannel('qq', [row(5,'low',8,10), row(15,'low',12,14), row(25,'low',6,9), row(10,'high',15,60)], okDiag, now);
assert.equal(fine.breaches.length, 0, JSON.stringify(fine.breaches));

// 窗口外旧慢数据不触发
const old = evaluateChannel('qq', [row(300,'low',90,300), row(400,'low',90,300), row(500,'low',90,300)], okDiag, now);
assert.equal(old.breaches.length, 0);

// 旧消息事后标记的超长假样本不触发（total > 窗口）
const staleMark = evaluateChannel('wechat', [row(1,'high',27,4839)], okDiag, now);
assert.equal(staleMark.breaches.length, 0, JSON.stringify(staleMark.breaches));
assert.equal(staleMark.stats.samples, 0);

// 守护僵尸+积压
const sick = evaluateChannel('wechat', [], { healthStatus: 'error', healthAgeMs: 600000, backlog: 9 }, now);
assert.deepEqual(sick.breaches.map(b => b.rule).sort(), ['daemon_health_stale','inbox_backlog']);

// merged 合并样本 claim 不触发（等长任务≠冷启动），total 仍计
const mergedRow = { ...row(5,'high',86.8,1.4), merged: true };
const mergedRes = evaluateChannel('wechat', [mergedRow, row(10,'high',11,50), row(15,'high',12,45), row(20,'high',13,48)], okDiag, now);
assert(!mergedRes.breaches.some(b => b.rule.startsWith('claim')), JSON.stringify(mergedRes.breaches));
assert.equal(mergedRes.stats.mergedSamples, 1);
assert.equal(mergedRes.stats.maxClaimS, 13);

// 真实账本冒烟（不抛错、结构齐）
const live = runPatrol();
assert(live.channels.wechat && live.channels.qq && typeof live.breachCount === 'number');
console.log('test-patrol OK; live breachCount=', live.breachCount, JSON.stringify(Object.values(live.channels).flatMap(c=>c.breaches)));
// pending_stale：在途未回复 >180s 即触发（QQ 哥哥 502s 样本盲区回归）
import { evaluateChannel as _ev } from './patrol.mjs';
const _p = _ev('qq', [], { healthStatus:'connected', healthAgeMs:1000, backlog:0, pendingOldestMs:502000, pendingCount:1 }, Date.now());
if (!_p.breaches.some(b=>b.rule==='pending_stale')) throw new Error('pending_stale not triggered');
console.log('pending_stale OK');

// 同一条消息两次发送两账（claim_ms 相同）只计一条，取最终交付 total
// （2026-12-19 17:05 微信 low claim 60445ms 两账误报「共 2 条」回归）
const dupA = { at: new Date(now - 5 * 60000).toISOString(), scene: 'wechat', complexity: 'low', claim_ms: 60445, gen_ms: 2363, total_ms: 62808 };
const dupB = { ...dupA, at: new Date(now - 4 * 60000).toISOString(), gen_ms: 39390, total_ms: 99835, supplementary: true };
const dupRes = evaluateChannel('wechat', [dupA, dupB], okDiag, now);
assert.equal(dupRes.stats.samples, 1, JSON.stringify(dupRes.stats));
assert.equal(dupRes.stats.maxTotalS, 99.8);
const dupBreach = dupRes.breaches.find(b => b.rule === 'claim_single');
assert(dupBreach && dupBreach.detail.includes('共 1 条'), JSON.stringify(dupRes.breaches));
console.log('duplicate-ledger dedupe OK');

// close-merged 补关的被覆盖旧条目与主回复同 at：单条超时只计主回复，
// 防 pending_stale 已报告的同一事件再以 high_single_total 重复唤起
// (2026-12-19 17:11 微信图片批次 pending 416s、17:12 被查菌回复覆盖)
const coverAt = new Date(now - 3 * 60000).toISOString();
const covered = evaluateChannel('wechat', [
  { at: coverAt, scene: 'wechat', complexity: 'high', claim_ms: 27665, gen_ms: 40315, total_ms: 67980, merged: true },
  { at: coverAt, scene: 'wechat', complexity: 'high', claim_ms: 15464, gen_ms: 459591, total_ms: 475055, merged: true, superseded: true },
  { at: coverAt, scene: 'wechat', complexity: 'high', claim_ms: 10625, gen_ms: 459591, total_ms: 470216, merged: true, superseded: true },
], okDiag, now);
assert(!covered.breaches.some(b => b.rule === 'high_single_total'), JSON.stringify(covered.breaches));
// 真慢的合并批次(全 merged 同 at)仍触发且只数 1 条
const slowBatch = evaluateChannel('wechat', [
  { at: coverAt, scene: 'wechat', complexity: 'high', claim_ms: 10000, gen_ms: 390000, total_ms: 400000, merged: true },
  { at: coverAt, scene: 'wechat', complexity: 'high', claim_ms: 15000, gen_ms: 385000, total_ms: 400000, merged: true },
], okDiag, now);
const sb = slowBatch.breaches.find(b => b.rule === 'high_single_total');
assert(sb && sb.detail.includes('共 1 条'), JSON.stringify(slowBatch.breaches));
console.log('delivery-dedupe OK');

// session_paused 是主动 1h 退避，不算心跳过期（与微信 hook/僵尸接管豁免一致）
const paused = evaluateChannel('wechat', [], { healthStatus: 'session_paused', healthAgeMs: 3600000, backlog: 0 }, now);
assert.equal(paused.breaches.length, 0, JSON.stringify(paused.breaches));
console.log('session_paused exempt OK');
