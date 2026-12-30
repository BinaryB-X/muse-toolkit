import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireSendLocks,
  releaseSendLocks,
  sendLockPath,
  logDuplicateSuppressed,
  SEND_LOCK_TTL_MS,
} from "../src/send-fence.mjs";

// 2026-12-27 #007 c:补唤醒多 worker 并发/先后处理同一批次时,
// 终态发送只能有一个赢家;崩溃残留锁过期后可接管,不永久卡死。
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "send-fence-"));
}

test("同 id 二次上锁被拒,冲突回滚已抢的 --also 锁", () => {
  const dir = tmpDir();
  const first = acquireSendLocks(dir, ["111", "222"], { now: 1_000_000 });
  assert.equal(first.ok, true);
  // 第二个 worker 同批次(primary 相同):拒。
  const dup = acquireSendLocks(dir, ["111"], { now: 1_001_000 });
  assert.equal(dup.ok, false);
  assert.equal(dup.conflictId, "111");
  // 第二个 worker primary 不同但 --also 撞上已锁的 222:整单拒,
  // 且它先抢到的 333 被回滚,不留残锁堵后续发送。
  const dupAlso = acquireSendLocks(dir, ["333", "222"], { now: 1_002_000 });
  assert.equal(dupAlso.ok, false);
  assert.equal(dupAlso.conflictId, "222");
  assert.equal(fs.existsSync(sendLockPath(dir, "333")), false);
  assert.equal(fs.existsSync(sendLockPath(dir, "111")), true);
});

test("过期锁可原子接管,未过期不可抢;释放只认自己 token", () => {
  const dir = tmpDir();
  const t0 = 2_000_000;
  const first = acquireSendLocks(dir, ["111"], { now: t0 });
  assert.equal(first.ok, true);
  const early = acquireSendLocks(dir, ["111"], { now: t0 + SEND_LOCK_TTL_MS - 1 });
  assert.equal(early.ok, false);
  const takeover = acquireSendLocks(dir, ["111"], { now: t0 + SEND_LOCK_TTL_MS + 1 });
  assert.equal(takeover.ok, true);
  assert.notEqual(takeover.token, first.token);
  // 旧持有者迟到释放不能删掉接管者的锁。
  releaseSendLocks(dir, ["111"], first.token);
  assert.equal(fs.existsSync(sendLockPath(dir, "111")), true);
  releaseSendLocks(dir, ["111"], takeover.token);
  assert.equal(fs.existsSync(sendLockPath(dir, "111")), false);
});

test("发送失败释放后可重试;id 去重与文件名净化", () => {
  const dir = tmpDir();
  const first = acquireSendLocks(dir, ["111", "111"], { now: 3_000_000 });
  assert.deepEqual(first.ids, ["111"]);
  releaseSendLocks(dir, first.ids, first.token);
  const retry = acquireSendLocks(dir, ["111"], { now: 3_001_000 });
  assert.equal(retry.ok, true);
  assert.equal(sendLockPath(dir, "../evil").includes(".."), false);
});

test("duplicate_reply_suppressed 落账本", () => {
  const dir = tmpDir();
  logDuplicateSuppressed(dir, { id: "222", primaryId: "111", reason: "send_lock_held" });
  const rows = fs.readFileSync(path.join(dir, "send-fence.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, "duplicate_reply_suppressed");
  assert.equal(rows[0].id, "222");
  assert.equal(rows[0].reason, "send_lock_held");
});
