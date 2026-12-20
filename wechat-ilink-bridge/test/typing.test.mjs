import assert from "node:assert/strict";
import test from "node:test";
import { TypingManager, cancelTyping } from "../src/typing.mjs";
import { summarizeLatency } from "../src/metrics.mjs";

function fakeClient({ failConfig = false } = {}) {
  const calls = { getConfig: 0, typing: [] };
  return {
    calls,
    async getConfig() {
      calls.getConfig += 1;
      if (failConfig) throw new Error("getconfig down");
      return { ret: 0, typing_ticket: "ticket-secret" };
    },
    async sendTyping({ status }) {
      calls.typing.push(status);
      return { ret: 0 };
    },
  };
}

function fakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setIntervalImpl(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return { id, unref() {} };
    },
    clearIntervalImpl(timer) {
      timers.delete(timer.id);
    },
    async fireAll() {
      for (const { fn } of [...timers.values()]) await fn();
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("typing starts immediately, caches ticket, renews, and cancels on reply", async () => {
  const client = fakeClient();
  const timers = fakeTimers();
  let replied = false;
  const manager = new TypingManager(client, {
    ...timers,
    isReplied: () => replied,
  });
  manager.start("m1", { userId: "user-1", contextToken: "ctx" });
  await flush();
  assert.deepEqual(client.calls.typing, [1]);
  assert.equal(client.calls.getConfig, 1);

  await timers.fireAll();
  assert.deepEqual(client.calls.typing, [1, 1]);
  assert.equal(client.calls.getConfig, 1, "ticket must be cached");

  replied = true;
  await timers.fireAll();
  assert.deepEqual(client.calls.typing, [1, 1, 2]);
  assert.equal(manager.activeCount, 0);
  assert.equal(timers.timers.size, 0, "renewal timer must not leak");
});

test("typing failures never throw into the receive path", async () => {
  const client = fakeClient({ failConfig: true });
  const timers = fakeTimers();
  const errors = [];
  const manager = new TypingManager(client, {
    ...timers,
    onError: (error) => errors.push(error.message),
  });
  manager.start("m1", { userId: "user-1", contextToken: "ctx" });
  await flush();
  assert.deepEqual(client.calls.typing, []);
  assert.equal(errors.length, 1);
  await manager.stopAll();
  assert.equal(manager.activeCount, 0);
});

test("typing stops at the max duration cap", async () => {
  const client = fakeClient();
  const timers = fakeTimers();
  let now = 1_000_000;
  const manager = new TypingManager(client, {
    ...timers,
    now: () => now,
    maxTypingMs: 60_000,
  });
  manager.start("m1", { userId: "user-1", contextToken: "ctx" });
  await flush();
  now += 61_000;
  await timers.fireAll();
  assert.deepEqual(client.calls.typing, [1, 2]);
  assert.equal(manager.activeCount, 0);
});

test("cancelTyping is best-effort", async () => {
  const ok = fakeClient();
  assert.equal(await cancelTyping(ok, { userId: "user-1" }), true);
  assert.deepEqual(ok.calls.typing, [2]);
  const bad = fakeClient({ failConfig: true });
  assert.equal(await cancelTyping(bad, { userId: "user-1" }), false);
});

test("latency summary aggregates timestamps without message content", () => {
  const base = Date.parse("2026-12-17T00:00:00Z");
  const at = (offsetMs) => new Date(base + offsetMs).toISOString();
  const summary = summarizeLatency([
    {
      text: "secret text",
      contextToken: "secret-token",
      receivedAt: at(0),
      hookWokenAt: at(2_000),
      forwardedAt: at(5_000),
      repliedAt: at(20_000),
    },
    {
      receivedAt: at(0),
      hookWokenAt: at(4_000),
      forwardedAt: at(9_000),
      repliedAt: at(40_000),
    },
    { receivedAt: at(0), forwardedAt: null, repliedAt: null },
  ]);
  assert.equal(summary.receivedToHookWoken.samples, 2);
  assert.equal(summary.receivedToHookWoken.medianMs, 2_000);
  assert.equal(summary.receivedToReplied.medianMs, 20_000);
  assert.equal(summary.receivedToReplied.p90Ms, 40_000);
  assert.ok(!JSON.stringify(summary).includes("secret"));
});
