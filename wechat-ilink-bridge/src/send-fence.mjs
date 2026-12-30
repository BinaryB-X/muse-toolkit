// 发送前幂等栅栏(2026-12-27,Gemini 大师 #007 c 条务实版)。
// 补唤醒(hook 租约)会让同一条消息被多个 worker 先后/同时处理,发送侧
// 必须原子置位防重复:终态回复(send-to 非 progress / send-image-to)
// 发送前对 primary + --also + 自动合并目标逐个以 wx 独占创建
// state/send-locks/<id>.lock;任一锁被他人持有且未过期 -> 整单放弃
// (回滚已抢到的锁),记 duplicate_reply_suppressed。已 repliedAt 的
// primary 同样拒绝(见 cli.mjs),有意附带图/补充走 --allow-supplementary
// 显式放行,但仍受 SENDING 锁约束。
// 锁 TTL 300s:覆盖图片上传慢发送;发送进程崩溃残留锁过期后可被
// 补唤醒 worker 原子接管(rename 抢占,只有一个赢家),不会永久卡死。
// 发送成功后锁保留作墓碑(终态判定靠 repliedAt,锁只防在途并发);
// 发送失败释放本 token 的锁,允许重试。progress/主动 send 不上锁。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const SEND_LOCK_TTL_MS = 300_000;
const PRUNE_AGE_MS = 7 * 24 * 3600_000;

export function sendLockPath(lockDir, id) {
  // id 是 uint64 数字串;仍做文件名净化防路径穿越。
  return path.join(lockDir, `${String(id).replace(/[^A-Za-z0-9_-]/g, "_")}.lock`);
}

function readLock(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function lockExpired(file, now) {
  const data = readLock(file);
  if (data && Number.isFinite(data.expiresAt)) return data.expiresAt <= now;
  // 损坏/半写锁:以 mtime 兜底,超过 TTL 才可接管。
  try {
    return now - fs.statSync(file).mtimeMs > SEND_LOCK_TTL_MS;
  } catch {
    return true; // 文件已消失,视为可抢
  }
}

function tryCreate(file, payload) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(payload));
  } finally {
    fs.closeSync(fd);
  }
}

// 原子抢占过期锁:rename 只有一个赢家,输家看到 ENOENT/新锁后认输。
function stealExpired(file, payload, now) {
  const trash = `${file}.steal-${payload.token}`;
  try {
    fs.renameSync(file, trash);
  } catch {
    return false;
  }
  try {
    if (!lockExpired(trash, now)) {
      // 抢到的其实是未过期锁(竞态下被别人刚刷新):尽量还原后认输。
      try {
        fs.linkSync(trash, file);
      } catch {}
      return false;
    }
    tryCreate(file, payload);
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.unlinkSync(trash);
    } catch {}
  }
}

function pruneOldLocks(lockDir, now) {
  let names = [];
  try {
    names = fs.readdirSync(lockDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".lock")) continue;
    const file = path.join(lockDir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > PRUNE_AGE_MS) fs.unlinkSync(file);
    } catch {}
  }
}

// ids 去重后逐个上锁;全部成功返回 {ok:true, token, ids},
// 任一冲突回滚已抢锁并返回 {ok:false, conflictId, token}。
export function acquireSendLocks(lockDir, ids, { now = Date.now(), ttlMs = SEND_LOCK_TTL_MS, token = randomUUID() } = {}) {
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  pruneOldLocks(lockDir, now);
  const unique = [...new Set((ids || []).map(String).filter(Boolean))];
  const acquired = [];
  for (const id of unique) {
    const file = sendLockPath(lockDir, id);
    const payload = { id, token, pid: process.pid, acquiredAt: now, expiresAt: now + ttlMs };
    let got = false;
    try {
      tryCreate(file, payload);
      got = true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (lockExpired(file, now)) got = stealExpired(file, payload, now);
    }
    if (!got) {
      releaseSendLocks(lockDir, acquired, token);
      return { ok: false, conflictId: id, token, ids: [] };
    }
    acquired.push(id);
  }
  return { ok: true, token, ids: acquired };
}

// 只释放自己 token 的锁,防误删接管者的锁。
export function releaseSendLocks(lockDir, ids, token) {
  for (const id of ids || []) {
    const file = sendLockPath(lockDir, id);
    const data = readLock(file);
    if (data?.token !== token) continue;
    try {
      fs.unlinkSync(file);
    } catch {}
  }
}

export function logDuplicateSuppressed(stateDir, { id, reason, primaryId = "" }) {
  const row = {
    at: new Date().toISOString(),
    event: "duplicate_reply_suppressed",
    id: String(id),
    primaryId: primaryId ? String(primaryId) : String(id),
    reason,
  };
  try {
    fs.appendFileSync(path.join(stateDir, "send-fence.jsonl"), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch {}
  console.error(`DUPLICATE_REPLY_SUPPRESSED id=${row.id} primary=${row.primaryId} reason=${reason}`);
  return row;
}
