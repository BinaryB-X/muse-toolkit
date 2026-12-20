import assert from "node:assert";
import test from "node:test";
import { latencyEntry } from "../src/latency.mjs";

const rec = {
  receivedAt: "2026-12-19T05:03:24.441Z",
  forwardedAt: "2026-12-19T05:04:51.198Z",
  repliedAt: "2026-12-19T05:04:52.590Z",
  complexity: "high",
};

test("merged batch entry is flagged so patrol can exclude its claim", () => {
  const merged = latencyEntry(rec, "reply", { merged: true });
  assert.equal(merged.merged, true);
  assert.equal(merged.claim_ms, 86757);
  assert.equal(merged.gen_ms, 1392);
  const plain = latencyEntry(rec);
  assert.equal(plain.merged, false);
});

test("supplementary send is flagged for patrol dedupe", () => {
  assert.equal(latencyEntry(rec, "reply", { supplementary: true }).supplementary, true);
  assert.equal(latencyEntry(rec).supplementary, false);
});
