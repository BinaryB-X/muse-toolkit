import { test } from "node:test";
import assert from "node:assert/strict";
import { autoMergeTargets } from "../src/merge.mjs";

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

test("不误伤:high 旧条目/未认领/带附件/超 120s/已回复/他人均不自动关", () => {
  const cases = [
    { ...orphan, complexity: "high" },
    { ...orphan, forwardedAt: null },
    { ...orphan, attachments: [{ kind: "image" }] },
    { ...orphan, mediaPending: true },
    { ...orphan, receivedAt: "2026-12-19T13:55:00.000Z" },
    { ...orphan, repliedAt: "2026-12-19T13:59:00.000Z" },
    { ...orphan, fromUserId: "u2" },
    { ...orphan, receivedAt: "2026-12-19T13:59:30.000Z" }, // 更新消息不被旧回复关掉
  ];
  for (const c of cases) assert.deepEqual(autoMergeTargets([c, primary], primary), []);
});

test("primary 为 high 时不自动关(长任务回复不猜测覆盖范围)", () => {
  assert.deepEqual(autoMergeTargets([orphan, primary], { ...primary, complexity: "high" }), []);
});
