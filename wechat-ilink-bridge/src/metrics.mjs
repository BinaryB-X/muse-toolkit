// Aggregate latency metrics for the bridge pipeline.
//
// Derived only from per-message timestamps already stored in the inbox
// (receivedAt / hookWokenAt / forwardedAt=claimed / repliedAt). Message
// text, context tokens, and user IDs never enter the summary, so
// state/metrics.json is safe for the status page to read.

function percentile(sorted, ratio) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(ratio * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function legStats(messages, fromKey, toKey) {
  const durations = [];
  for (const message of messages) {
    const from = Date.parse(message?.[fromKey] || "");
    const to = Date.parse(message?.[toKey] || "");
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) {
      durations.push(to - from);
    }
  }
  durations.sort((a, b) => a - b);
  return {
    samples: durations.length,
    medianMs: percentile(durations, 0.5),
    p90Ms: percentile(durations, 0.9),
  };
}

export function summarizeLatency(messages = []) {
  return {
    messages: messages.length,
    receivedToHookWoken: legStats(messages, "receivedAt", "hookWokenAt"),
    hookWokenToClaimed: legStats(messages, "hookWokenAt", "forwardedAt"),
    receivedToClaimed: legStats(messages, "receivedAt", "forwardedAt"),
    receivedToMediaReady: legStats(messages, "receivedAt", "mediaReadyAt"),
    claimedToReplied: legStats(messages, "forwardedAt", "repliedAt"),
    receivedToReplied: legStats(messages, "receivedAt", "repliedAt"),
  };
}
