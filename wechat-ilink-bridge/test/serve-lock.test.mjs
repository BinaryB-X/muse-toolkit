import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireServeLock, claimStaleLock } from "../src/serve-lock.mjs";

// 2026-12-19 17:18 巡检重启竞态回归：hook 自愈与手工重启同时清陈旧锁，
// 旧 unlink 逻辑把先到者的新锁删掉，起了两个 serve。
function tmpLock(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "serve-lock-"));
  const lock = path.join(dir, "serve.lock");
  if (content != null) fs.writeFileSync(lock, content);
  return lock;
}

test("陈旧锁（死 pid）可接管，活锁不可抢", () => {
  const stale = tmpLock("999999\n");
  assert.equal(acquireServeLock(stale, { isAlive: () => false }), true);
  assert.equal(Number(fs.readFileSync(stale, "utf8").trim()), process.pid);

  const live = tmpLock("424242\n");
  assert.equal(acquireServeLock(live, { isAlive: () => true }), false);
  assert.equal(fs.readFileSync(live, "utf8").trim(), "424242");
});

test("claimStaleLock 抢到活锁时还原并认输", () => {
  // 模拟竞态：我读到死 pid 111 后，先到者已把锁换成自己的 222，
  // 我的 rename 抢到的是 222 的活锁，必须还原、不能删。
  const lock = tmpLock("222\n");
  assert.equal(claimStaleLock(lock, 111), "live");
  assert.equal(fs.readFileSync(lock, "utf8").trim(), "222");
  // 内容确为预期死 pid 时才清掉
  assert.equal(claimStaleLock(lock, 222), "claimed");
  assert.equal(fs.existsSync(lock), false);
  assert.equal(claimStaleLock(lock, 222), "gone");
});
