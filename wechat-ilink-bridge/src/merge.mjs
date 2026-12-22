// 连发短消息自动合并关单（2026-12-19 22:06 速度巡检）。
// 事故样本：Master 6 秒内连发「感谢妮妮的关系」+「关心」(改错字)，
// worker 只对最新一条 send-to 综合回复，前一条永远 unreplied，
// 437s 后巡检 pending_stale 误报为在途未回复。--also 靠 worker 自觉
// 传参、hook 提示又没写明，已多次靠 close-merged 事后补关单。
// 故在 cli 层兜底：对最新一条 low 回复时，自动把同用户、已认领、
// 120s 内连发、同样 low 且无附件的未回复旧条目一并关单(merged)。
// 收窄条件防误伤：high 旧条目(可能长任务处理中)、未认领、带附件/
// 图片未就绪、超过 120s 的一律不自动关，仍靠显式 --also / 巡检暴露。
export const AUTO_MERGE_WINDOW_MS = 120_000;

// 发送前硬护栏(2026-12-21 14:28 巡检):图片条 14:27:10 到达、14:27:20
// 唤起 worker,跟进短问 14:27:23 到达(已在第一条 gen 期间),第一条
// worker 未执行 hook 提示第 3 条的发送前合并检查,14:28:12 单独回复;
// 第二条 worker 被串行队列挡到 14:28:25 才认领,claim 62.3s 触发巡检,
// 而其 gen 仅 1.5s。提示词靠自觉已失效,故 cli 层拦截:对某条回复时
// 若同用户有更新、未回复、未认领(forwardedAt 空)的消息,拒绝发送并
// 把新消息抛回 worker,强制其 mark-forwarded 后合并成一条综合回复。
// 已被其他 worker 认领(forwardedAt 非空)的不拦,避免与在途处理打架;
// --also 里带了但没 mark-forwarded 的仍拦,逼 worker 先认领再合并,
// 否则该条 claim_ms 为空、延迟账本失真。例外(新消息图片未就绪/
// 明确长任务)由 worker 显式传 --allow-newer 放行,见 hook 提示第 3 条。
export function newerUnclaimed(messages, primary) {
  if (!primary) return [];
  const primaryAt = Date.parse(primary.receivedAt || "");
  if (!Number.isFinite(primaryAt)) return [];
  return (messages || []).filter((item) => {
    if (!item || item.id === primary.id || item.repliedAt) return false;
    if (item.fromUserId !== primary.fromUserId) return false;
    if (item.forwardedAt) return false; // 已有 worker 在处理,不拦
    const at = Date.parse(item.receivedAt || "");
    return Number.isFinite(at) && at > primaryAt;
  });
}

// 同批认领自动关单(2026-12-21 14:36 巡检):图片(high,带附件)14:36:51
// +「看看这个」(low)14:36:54 同一次 mark-forwarded 认领(forwardedAt
// 毫秒相同)、worker 只对最新 low 条 send-to 且忘带 --also,旧 autoMerge
// 因 high/带附件不关,图片条永久 unreplied 误报 pending_stale。
// forwardedAt 完全相同 = 同一 worker 同一批次认领(两次独立认领同毫秒
// 可忽略),回复必然覆盖整批,故不分 complexity/附件一并关单;仅排除
// mediaPending(图未就绪时回复未必覆盖)。窗口放宽到 10 分钟:积压批次
// 可跨数分钟连发被一次认领。
export const SAME_CLAIM_WINDOW_MS = 600_000;

export function autoMergeTargets(messages, primary) {
  if (!primary) return [];
  const primaryAt = Date.parse(primary.receivedAt || "");
  if (!Number.isFinite(primaryAt)) return [];
  return (messages || [])
    .filter((item) => {
      if (!item || item.id === primary.id || item.repliedAt) return false;
      if (item.fromUserId !== primary.fromUserId) return false;
      if (!item.forwardedAt) return false; // 未认领的不猜测已覆盖
      if (item.mediaPending) return false;
      const at = Date.parse(item.receivedAt || "");
      if (!Number.isFinite(at) || at > primaryAt) return false;
      // 同批认领:整批一并关,不分 complexity/附件。
      if (primary.forwardedAt && item.forwardedAt === primary.forwardedAt) {
        return primaryAt - at <= SAME_CLAIM_WINDOW_MS;
      }
      // 跨批连发:维持原收窄条件(low primary + low 无附件旧条目)。
      if (primary.complexity !== "low") return false;
      if (item.complexity !== "low" || item.attachments?.length) return false;
      return primaryAt - at <= AUTO_MERGE_WINDOW_MS;
    })
    .slice(-5);
}

// 发送前护栏(旧条目版,2026-12-21 14:38 巡检):14:38:19「要核实到位」
// 与 14:39:41 新问题被同一回复「两条一起回」覆盖,但 send-to 只发最新
// 条且忘带 --also,旧 high 条目永久 unreplied 误报 pending_stale。
// 与 newerUnclaimed 对称:回复某条时若同用户有更旧、未回复、15 分钟内
// 的条目且未被 --also 带上、也非同批认领(同批由 autoMerge 关),拒绝
// 发送并抛回 worker 显式二选一:--also 表示本条回复已覆盖旧条目一并
// 关单;--allow-older 表示旧条目另有 worker/长任务单独处理。cli 不猜
// 覆盖范围。已发进度(progressAt,长任务在途)与图片未就绪的不拦;
// 超 15 分钟的陈年孤儿不拦(靠 pending_stale 巡检暴露,不堵新回复)。
export const OLDER_PENDING_WINDOW_MS = 900_000;

export function olderPending(messages, primary, alsoIds = []) {
  if (!primary) return [];
  const primaryAt = Date.parse(primary.receivedAt || "");
  if (!Number.isFinite(primaryAt)) return [];
  const also = new Set(alsoIds);
  return (messages || []).filter((item) => {
    if (!item || item.id === primary.id || item.repliedAt) return false;
    if (item.fromUserId !== primary.fromUserId) return false;
    if (also.has(item.id)) return false;
    if (item.mediaPending || item.progressAt) return false;
    if (primary.forwardedAt && item.forwardedAt === primary.forwardedAt) return false;
    const at = Date.parse(item.receivedAt || "");
    return Number.isFinite(at) && at < primaryAt && primaryAt - at <= OLDER_PENDING_WINDOW_MS;
  });
}
