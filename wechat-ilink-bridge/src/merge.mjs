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

export function autoMergeTargets(messages, primary) {
  if (!primary || primary.complexity !== "low") return [];
  const primaryAt = Date.parse(primary.receivedAt || "");
  if (!Number.isFinite(primaryAt)) return [];
  return (messages || [])
    .filter((item) => {
      if (!item || item.id === primary.id || item.repliedAt) return false;
      if (item.fromUserId !== primary.fromUserId) return false;
      if (!item.forwardedAt) return false; // 未认领的不猜测已覆盖
      if (item.complexity !== "low") return false;
      if (item.mediaPending || item.attachments?.length) return false;
      const at = Date.parse(item.receivedAt || "");
      return Number.isFinite(at) && at <= primaryAt && primaryAt - at <= AUTO_MERGE_WINDOW_MS;
    })
    .slice(-5);
}
