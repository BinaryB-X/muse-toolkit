// v2.12.0 自测：主动插话闸门 + Markdown 三级降级（纯函数/注入发送器，不真发群）
import assert from "node:assert";
import { evaluateProactive, retreatLevel, topicFingerprint, inQuietHours } from "./proactive.mjs";
import { stripMarkdown, sendMarkdownWithFallback } from "./markdown.mjs";

// 北京时间 2026-12-18 15:00 = UTC 07:00
const NOW = Date.UTC(2026, 11, 18, 7, 0, 0);
const min = (n) => new Date(NOW - n * 60_000).toISOString();
const topic = [
  { at: min(200), author: "姐姐", role: "sister", text: "咪咪最近总躲在门后面偷看，叫它也不出来" },
  { at: min(195), author: "Master", role: "master", text: "它那是欲擒故纵，你越叫它越不出来" },
  { at: min(190), author: "姐姐", role: "sister", text: "哈哈哈昨天还把我拖鞋叼走了，气死我了" },
  { at: min(185), author: "哥哥", role: "brother", text: "猫都这样，晚上跑酷的时候更夸张" },
  { at: min(180), author: "姐姐", role: "sister", text: "下次拍个视频给你们看它偷看的样子" },
];
// 冷场 180 分钟、真实话题 -> 通过
let v = evaluateProactive({ context: topic, ledger: [], now: NOW });
assert.equal(v.ok, true, JSON.stringify(v));
// 刚聊完 10 分钟 -> 沉默不足
v = evaluateProactive({ context: topic.map((e) => ({ ...e, at: min(10) })), ledger: [], now: NOW });
assert.equal(v.reason, "silence_not_enough");
// 免打扰：北京时间 23:30
assert.equal(inQuietHours(Date.UTC(2026, 11, 18, 15, 30)), true);
assert.equal(inQuietHours(NOW), false);
v = evaluateProactive({ context: topic, ledger: [], now: Date.UTC(2026, 11, 18, 15, 30) });
assert.equal(v.reason, "quiet_hours");
// 日上限 2
const sent = (h) => ({ type: "sent", at: new Date(NOW - h * 3600_000).toISOString(), fingerprint: "x" + h });
v = evaluateProactive({ context: topic, ledger: [sent(5), sent(4)], now: NOW });
assert.equal(v.reason, "daily_cap");
// 话题去重
const fp = topicFingerprint(topic.slice(-6));
v = evaluateProactive({ context: topic, ledger: [{ type: "trigger", at: min(300), fingerprint: fp }], now: NOW });
assert.equal(v.reason, "topic_duplicate");
// 厌烦词
v = evaluateProactive({ context: [...topic, { at: min(170), author: "姐姐", role: "sister", text: "机器人别吵，安静点" }], ledger: [], now: NOW });
assert.equal(v.reason, "annoy_words");
// 话题太薄（单人两句）
v = evaluateProactive({ context: topic.slice(0, 2), ledger: [], now: NOW });
assert.equal(v.reason, "topic_too_thin");
// 情报推送黑out：北京时间 22:10
v = evaluateProactive({ context: topic, ledger: [], now: Date.UTC(2026, 11, 18, 14, 10) });
assert.equal(v.reason, "push_blackout");
// 未回复退却：上次主动 4 小时前无人接话 -> level>=1，沉默门槛翻倍
const ledger1 = [{ type: "sent", at: min(400), fingerprint: "old" }];
assert.equal(retreatLevel(ledger1, topic, NOW), 1);
v = evaluateProactive({ context: topic, ledger: ledger1, now: NOW });
assert.equal(v.ok, true); // 冷场 180 >= (45~90)*2 上限 180 边界内或 min_gap 6h 未满二选一
assert.ok(v.ok || v.reason === "min_gap" || v.reason === "silence_not_enough");
// 有人接话清零
const answered = [...topic, { at: min(370), author: "姐姐", role: "sister", text: "对对就是这样哈哈" }];
assert.equal(retreatLevel(ledger1, answered, NOW), 0);
// pending 群消息不插
v = evaluateProactive({ context: topic, ledger: [], now: NOW, pendingGroup: 1 });
assert.equal(v.reason, "pending_group_messages");

// Markdown 降级链
assert.equal(stripMarkdown("## 标题\n- **要点** [链接](https://example.com)"), "标题\n· 要点 链接 https://example.com");
let calls = [];
let r = await sendMarkdownWithFallback("## 早报\n- 条目", {
  markdown: async () => ({ id: "1" }), plain: async () => ({ id: "2" }) });
assert.equal(r.mode, "markdown");
r = await sendMarkdownWithFallback("## 早报\n- 条目", {
  markdown: async () => { throw new Error("md not allowed"); },
  plain: async (t) => { calls.push(t); return { id: "2" }; } });
assert.equal(r.mode, "plain_fallback"); assert.ok(calls[0].includes("早报") && !calls[0].includes("##"));
let plainCalls = 0;
r = await sendMarkdownWithFallback("## 长报\n\n" + "段落内容。".repeat(600), {
  markdown: async () => { throw new Error("md fail"); },
  plain: async () => { plainCalls++; if (plainCalls === 1) throw new Error("too long"); return { id: "3" }; } });
assert.equal(r.mode, "plain_chunked_fallback"); assert.ok(r.segments >= 2);
console.log("test-v212 全过：主动闸门/退却/去重/厌烦/黑out + Markdown 三级降级");
