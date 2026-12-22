import { test } from "node:test";
import assert from "node:assert/strict";
import { autoMergeTargets, newerUnclaimed, olderPending } from "../src/merge.mjs";

const base = {
  fromUserId: "u1",
  complexity: "low",
  forwardedAt: "2026-12-19T13:58:56.826Z",
  attachments: [],
  mediaPending: false,
};
const orphan = { ...base, id: "a", receivedAt: "2026-12-19T13:58:43.921Z" };
const primary = { ...base, id: "b", receivedAt: "2026-12-19T13:58:50.015Z" };

test("连发改错字:6s 前已认领 low 旧条目自动合并关单(22:06 巡检样本)", () => {
  assert.deepEqual(autoMergeTargets([orphan, primary], primary).map((x) => x.id), ["a"]);
});

test("不误伤:跨批 high 旧条目/未认领/带附件/超 120s/已回复/他人均不自动关", () => {
  const cross = { ...orphan, forwardedAt: "2026-12-19T13:58:40.000Z" };
  const cases = [
    { ...cross, complexity: "high" },
    { ...cross, forwardedAt: null },
    { ...cross, attachments: [{ kind: "image" }] },
    { ...cross, mediaPending: true },
    { ...cross, receivedAt: "2026-12-19T13:55:00.000Z" },
    { ...cross, repliedAt: "2026-12-19T13:59:00.000Z" },
    { ...cross, fromUserId: "u2" },
    { ...cross, receivedAt: "2026-12-19T13:59:30.000Z" }, // 更新消息不被旧回复关掉
  ];
  for (const c of cases) assert.deepEqual(autoMergeTargets([c, primary], primary), []);
});

test("primary 为 high 且跨批时不自动关(长任务回复不猜测覆盖范围)", () => {
  const cross = { ...orphan, forwardedAt: "2026-12-19T13:58:40.000Z" };
  assert.deepEqual(autoMergeTargets([cross, primary], { ...primary, complexity: "high" }), []);
});

// 2026-12-21 14:36 巡检样本:图片 high+文字 low 同批认领,只回最新条
// 忘带 --also,图片条永久 unreplied。同 forwardedAt = 同批,整批关单。
test("同批认领:high 图片旧条目随 low 最新条一并关单(2026-12-21 巡检样本)", () => {
  const img = { id: "img2", fromUserId: "u1", complexity: "high", receivedAt: "2026-12-21T06:36:51.169Z", forwardedAt: "2026-12-21T06:37:10.800Z", attachments: [{ kind: "image" }], mediaPending: false };
  const txt = { id: "txt2", fromUserId: "u1", complexity: "low", receivedAt: "2026-12-21T06:36:54.029Z", forwardedAt: "2026-12-21T06:37:10.800Z", attachments: [], mediaPending: false };
  assert.deepEqual(autoMergeTargets([img, txt], txt).map((x) => x.id), ["img2"]);
  // 同批但图片未就绪不关;超 10 分钟窗口不关
  assert.deepEqual(autoMergeTargets([{ ...img, mediaPending: true }, txt], txt), []);
  assert.deepEqual(autoMergeTargets([{ ...img, receivedAt: "2026-12-21T06:20:00.000Z" }, txt], txt), []);
});

// 2026-12-21 14:38 巡检样本:两条 high 被一条回复覆盖但忘带 --also。
test("旧条目护栏:更旧未回复 high 条目拦截,逼 --also/--allow-older 二选一", () => {
  const older = { id: "old1", fromUserId: "u1", complexity: "high", receivedAt: "2026-12-21T06:38:19.317Z", forwardedAt: "2026-12-21T06:39:04.920Z", attachments: [] };
  const newer = { id: "new1", fromUserId: "u1", complexity: "high", receivedAt: "2026-12-21T06:39:41.351Z", forwardedAt: "2026-12-21T06:40:58.770Z", attachments: [] };
  assert.deepEqual(olderPending([older, newer], newer).map((x) => x.id), ["old1"]);
  assert.deepEqual(olderPending([older, newer], newer, ["old1"]), []); // --also 已带
});

test("旧条目护栏不误伤:已回复/同批/进度在途/图未就绪/超15分钟/他人/更新条目均不拦", () => {
  const newer = { id: "new1", fromUserId: "u1", complexity: "high", receivedAt: "2026-12-21T06:39:41.351Z", forwardedAt: "2026-12-21T06:40:58.770Z", attachments: [] };
  const older = { id: "old1", fromUserId: "u1", complexity: "high", receivedAt: "2026-12-21T06:38:19.317Z", forwardedAt: "2026-12-21T06:39:04.920Z", attachments: [] };
  const cases = [
    { ...older, repliedAt: "2026-12-21T06:40:00.000Z" },
    { ...older, forwardedAt: newer.forwardedAt },
    { ...older, progressAt: "2026-12-21T06:39:30.000Z" },
    { ...older, mediaPending: true },
    { ...older, receivedAt: "2026-12-21T06:20:00.000Z" },
    { ...older, fromUserId: "u2" },
    { ...older, receivedAt: "2026-12-21T06:41:00.000Z" },
  ];
  for (const c of cases) assert.deepEqual(olderPending([c, newer], newer), []);
  assert.deepEqual(olderPending([], null), []);
});

// 2026-12-21 14:28 巡检样本:图片条 gen 期间跟进短问到达且未认领,
// 第一条单独回复导致第二条 claim 62.3s(串行排队)而 gen 仅 1.5s。
const imgPrimary = {
  id: "img", fromUserId: "u1", complexity: "high",
  receivedAt: "2026-12-21T06:27:10.099Z",
  forwardedAt: "2026-12-21T06:27:26.968Z", attachments: [{ kind: "image" }],
};
const followUp = {
  id: "follow", fromUserId: "u1", complexity: "high",
  receivedAt: "2026-12-21T06:27:23.315Z", forwardedAt: null, attachments: [],
};

test("发送前护栏:更新未认领跟进消息拦截合并(2026-12-21 巡检样本)", () => {
  assert.deepEqual(newerUnclaimed([imgPrimary, followUp], imgPrimary).map((x) => x.id), ["follow"]);
});

test("发送前护栏不误伤:已认领/已回复/更旧/他人/自身均不拦", () => {
  const cases = [
    { ...followUp, forwardedAt: "2026-12-21T06:27:30.000Z" }, // 已有 worker 在处理
    { ...followUp, repliedAt: "2026-12-21T06:28:00.000Z" },
    { ...followUp, receivedAt: "2026-12-21T06:27:05.000Z" }, // 更旧条目
    { ...followUp, fromUserId: "u2" },
    { ...followUp, id: "img" },
  ];
  for (const c of cases) assert.deepEqual(newerUnclaimed([imgPrimary, c], imgPrimary), []);
  assert.deepEqual(newerUnclaimed([imgPrimary], imgPrimary), []);
  assert.deepEqual(newerUnclaimed([], null), []);
});
