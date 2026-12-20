// v2.11 自测：分层上下文/@全体判定/重复冷却逻辑（纯函数层）
import assert from "node:assert";
import { buildLayeredContext } from "./group-context.mjs";
const pack = buildLayeredContext(15);
assert.ok(Array.isArray(pack.recent) && pack.recent.length <= 15, "recent<=15");
assert.ok(Array.isArray(pack.present), "present array");
if (pack.summary) { assert.ok(pack.summary.count > 0 && pack.summary.speakers, "summary speakers"); }
// @全体判定（与 serve 同逻辑）
const mentionsBot = (ms) => ms.some(m => m.is_you === true && m.scope !== "all");
assert.equal(mentionsBot([{is_you:true, scope:"all"}]), false, "@all ignored");
assert.equal(mentionsBot([{is_you:true, scope:"single"}]), true, "single @");
assert.equal(mentionsBot([{is_you:true, scope:"all"},{is_you:true, scope:"single"}]), true, "all+single");
// 重复@冷却
const recent = new Map(); const dup = (k, now) => now - (recent.get(k)||0) < 30_000;
recent.set("a|hi", 1000); assert.equal(dup("a|hi", 2000), true); assert.equal(dup("a|hi", 40_000), false);
console.log("test-v211 全过", JSON.stringify({recent: pack.recent.length, present: pack.present.length, summaryCount: pack.summary?.count ?? 0}));
