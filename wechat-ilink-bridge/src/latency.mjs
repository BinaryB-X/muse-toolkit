// 回复延迟观测（平移 QQ v2.7.1）：send-to/send-image-to 交付时落账
// state/latency.jsonl，status 输出 P50/P90。
// claim_ms = forwardedAt-receivedAt（hook 轮询+worker 冷启动认领段）
// gen_ms   = repliedAt-forwardedAt（worker 生成+工具段）
// total_ms = repliedAt-receivedAt
// 只记时间戳差与标签，不含消息文本/token/用户 ID。
import fs from "node:fs";
import path from "node:path";

const ms = (a, b) => (a && b ? Date.parse(a) - Date.parse(b) : null);

export function latencyEntry(rec, source = "reply", extra = {}) {
  return {
    at: rec.repliedAt || new Date().toISOString(),
    scene: "wechat",
    complexity: rec.complexity || null,
    claim_ms: ms(rec.forwardedAt, rec.receivedAt),
    gen_ms: ms(rec.repliedAt, rec.forwardedAt),
    total_ms: ms(rec.repliedAt, rec.receivedAt),
    source,
    // merged=true：本条与同批其他消息合并成一条综合回复交付。
    // 其中后到消息的 claim 含等前一条长任务处理完的时间，不是冷启动，
    // 巡检的 claim 规则须排除 merged（total/gen 仍计，2026-12-19 巡检）。
    merged: Boolean(extra.merged ?? rec.merged),
    // supplementary=true：同一条消息的补充发送（首答已关单后又补发）。
    // 与首答账 claim_ms 相同，巡检按 claim_ms 去重只计最终交付一行，
    // 防一条消息被数成两条（2026-12-19 17:05 巡检误报 2 条）。
    supplementary: Boolean(extra.supplementary),
    // superseded=true：本条久未回复、被后续同主题回复覆盖后由
    // close-merged 补关单。其 total 含等后续回复的时间，该事件已由
    // 巡检 pending_stale 报告，单条超时规则须排除，防换规则重复唤起
    // (2026-12-19 17:11 图片批次 pending 416s、17:12 被查菌回复覆盖)。
    superseded: Boolean(extra.superseded),
  };
}

export function recordLatency(stateDir, rec, source = "reply", extra = {}) {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(
      path.join(stateDir, "latency.jsonl"),
      JSON.stringify(latencyEntry(rec, source, extra)) + "\n",
      { mode: 0o600 },
    );
  } catch {}
}

export function readLatency(stateDir) {
  try {
    return fs.readFileSync(path.join(stateDir, "latency.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function latencySummary(rows) {
  const seg = (key) => {
    const vals = rows.map((r) => r[key])
      .filter((v) => typeof v === "number" && v >= 0)
      .sort((a, b) => a - b);
    return vals.length
      ? { n: vals.length, p50: pct(vals, 50), p90: pct(vals, 90), max: vals[vals.length - 1] }
      : null;
  };
  return { n: rows.length, claim_ms: seg("claim_ms"), gen_ms: seg("gen_ms"), total_ms: seg("total_ms") };
}
