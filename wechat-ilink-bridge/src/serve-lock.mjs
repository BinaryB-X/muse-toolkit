// 单例锁（2026-12-19 17:18 巡检重启实测竞态）：守护被 kill 后 hook 自愈与
// 手工重启几乎同时启动，两边都读到陈旧锁里的死 pid、都 unlink——后 unlink
// 的一方删掉的是先到者刚建的新锁，于是两个 serve 同时长轮询同一账号。
// 修法：清陈旧锁不用 unlink，改原子 rename 到自己名下再核对内容：
// rename 到的若不是预期的死 pid（说明抢到了别人刚建的活锁），立刻用
// link 还原并认输；只有内容确为死 pid 才删除并继续抢建（wx 独占创建）。
import fs from "node:fs";
import path from "node:path";

// 返回 "claimed"（陈旧锁已清，可继续抢建）| "live"（锁属活进程，认输）
// | "gone"（锁已被别人清掉，回去重试抢建）。
export function claimStaleLock(lockPath, expectedPid) {
  const trash = `${lockPath}.stale.${process.pid}`;
  try {
    fs.renameSync(lockPath, trash);
  } catch {
    return "gone";
  }
  let grabbed = NaN;
  try {
    grabbed = Number(fs.readFileSync(trash, "utf8").trim());
  } catch {}
  if (grabbed !== expectedPid) {
    // 抢到的是活锁：还原（link 独占，目标已存在说明又有人建了锁，
    // 那把也是活的，同样认输），删掉自己名下的副本。
    try { fs.linkSync(trash, lockPath); } catch {}
    try { fs.unlinkSync(trash); } catch {}
    return "live";
  }
  try { fs.unlinkSync(trash); } catch {}
  return "claimed";
}

// isAlive(pid) -> bool；tryZombieTakeover(ownerPid) -> bool（true=已终止
// 僵尸 owner，可清锁接管）。返回 true 表示拿到锁。
export function acquireServeLock(lockPath, { isAlive, tryZombieTakeover = () => false } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let ownerPid = NaN;
      try {
        ownerPid = Number(fs.readFileSync(lockPath, "utf8").trim());
      } catch {
        continue; // 锁刚被清掉，回去抢建
      }
      if (isAlive(ownerPid)) {
        if (tryZombieTakeover(ownerPid)) {
          if (claimStaleLock(lockPath, ownerPid) === "live") return false;
          continue;
        }
        return false;
      }
      if (claimStaleLock(lockPath, ownerPid) === "live") return false;
      // claimed/gone 都回去抢建，wx 决定唯一赢家
    }
  }
  return false;
}
