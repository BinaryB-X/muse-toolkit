import assert from "node:assert/strict";
import test from "node:test";
import { createMediaJobRunner, finalizeInterruptedMedia } from "../src/media-jobs.mjs";
import { summarizeLatency } from "../src/metrics.mjs";

function fakeStore(record) {
  return {
    record,
    updateRecord: async (messageId, mutator) => {
      assert.equal(messageId, record.id);
      mutator(record);
    },
  };
}

test("media jobs fill attachments asynchronously and mark ready", async () => {
  const record = {
    id: "m1",
    attachments: [],
    mediaPending: true,
    mediaPendingCount: 2,
    mediaStatus: "pending",
    mediaReadyAt: null,
  };
  const store = fakeStore(record);
  let releaseFirst;
  const runner = createMediaJobRunner({
    concurrency: 3,
    updateRecord: store.updateRecord,
    downloadOne: async (item, index) => {
      if (index === 0) await new Promise((resolve) => { releaseFirst = resolve; });
      return { type: "image", path: `state/media/m1-${index}.jpg`, bytes: 10 + index };
    },
  });
  const done = runner.schedule("m1", [
    { item: {}, index: 0 },
    { item: {}, index: 1 },
  ]);
  // Second image lands while the first is still downloading; record stays
  // pending so the worker knows not to conclude "no image".
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(record.mediaPending, true);
  assert.equal(record.attachments.length, 1);
  releaseFirst();
  const result = await done;
  assert.equal(result.status, "ready");
  assert.equal(record.mediaPending, false);
  assert.equal(record.mediaStatus, "ready");
  assert.ok(record.mediaReadyAt);
  assert.deepEqual(record.attachments.map((a) => a.index), [0, 1]);
});

test("media job failures degrade to partial/failed instead of losing the message", async () => {
  const record = { id: "m2", attachments: [], mediaPending: true, mediaStatus: "pending" };
  const store = fakeStore(record);
  const runner = createMediaJobRunner({
    updateRecord: store.updateRecord,
    downloadOne: async (item, index) => {
      if (index === 1) throw new Error("CDN download failed with HTTP 500");
      if (index === 2) return null;
      return { type: "image", path: "state/media/m2-0.jpg", bytes: 5 };
    },
  });
  const result = await runner.schedule("m2", [
    { item: {}, index: 0 },
    { item: {}, index: 1 },
    { item: {}, index: 2 },
  ]);
  assert.equal(result.status, "partial");
  assert.equal(record.mediaPending, false);
  assert.equal(record.mediaStatus, "partial");
  assert.match(record.mediaError, /HTTP 500/);
  assert.match(record.mediaError, /no media reference/);
  assert.equal(record.attachments.length, 1);
});

test("media jobs run in parallel up to the global cap", async () => {
  const record = { id: "m3", attachments: [], mediaPending: true, mediaStatus: "pending" };
  const store = fakeStore(record);
  let active = 0;
  let maxActive = 0;
  const runner = createMediaJobRunner({
    concurrency: 2,
    updateRecord: store.updateRecord,
    downloadOne: async (item, index) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { type: "image", path: `state/media/m3-${index}.jpg`, bytes: 1 };
    },
  });
  await runner.schedule("m3", [0, 1, 2, 3].map((index) => ({ item: {}, index })));
  assert.equal(maxActive, 2);
  assert.equal(record.attachments.length, 4);
});

test("interrupted pending media is finalized on restart", () => {
  const messages = [
    { id: "a", mediaPending: true, attachments: [] },
    { id: "b", mediaPending: true, attachments: [{ type: "image", path: "x", bytes: 1 }] },
    { id: "c", mediaPending: false, attachments: [] },
  ];
  assert.equal(finalizeInterruptedMedia(messages, "2026-12-17T00:00:00.000Z"), 2);
  assert.equal(messages[0].mediaStatus, "failed");
  assert.equal(messages[1].mediaStatus, "partial");
  assert.equal(messages[0].mediaPending, false);
  assert.ok(messages[0].mediaReadyAt);
});

test("latency summary includes received to media ready", () => {
  const summary = summarizeLatency([
    {
      receivedAt: "2026-12-17T00:00:00.000Z",
      mediaReadyAt: "2026-12-17T00:00:02.000Z",
    },
    {
      receivedAt: "2026-12-17T00:01:00.000Z",
      mediaReadyAt: "2026-12-17T00:01:04.000Z",
    },
    { receivedAt: "2026-12-17T00:02:00.000Z", mediaReadyAt: null },
  ]);
  assert.equal(summary.receivedToMediaReady.samples, 2);
  assert.equal(summary.receivedToMediaReady.medianMs, 2000);
  assert.equal(summary.receivedToMediaReady.p90Ms, 4000);
});
