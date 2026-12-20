// 回复延迟观测（v2.7.1，Gemini #001 Review）：reply-to 交付时落账 state/latency.jsonl，doctor 输出 P50/P90。
// claim_ms = forwardedAt-receivedAt（hook 轮询+worker 冷启动认领段）
// gen_ms   = repliedAt-forwardedAt（worker 生成+工具段）
// total_ms = repliedAt-receivedAt
// 无 forwardedAt（如守护直回/历史记录）时 claim/gen 为 null，只记 total。
import { readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { STATE } from "./qq.mjs";

export const LATENCY_FILE = join(STATE, "latency.jsonl");

const ms = (a, b) => (a && b ? new Date(a) - new Date(b) : null);

export function latencyEntry(rec, source = "reply") {
  return {
    at: rec.repliedAt || new Date().toISOString(),
    scene: rec.scene || "group",
    complexity: rec.complexity || null,
    claim_ms: ms(rec.forwardedAt, rec.receivedAt),
    gen_ms: ms(rec.repliedAt, rec.forwardedAt),
    total_ms: ms(rec.repliedAt, rec.receivedAt),
    source,
  };
}

export function recordLatency(rec, source = "reply") {
  try {
    mkdirSync(STATE, { recursive: true });
    appendFileSync(LATENCY_FILE, JSON.stringify(latencyEntry(rec, source)) + "\n", { mode: 0o600 });
  } catch {}
}

export function readLatency() {
  try {
    return readFileSync(LATENCY_FILE, "utf8").trim().split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function latencySummary(rows = readLatency()) {
  const seg = (key) => {
    const vals = rows.map((r) => r[key]).filter((v) => typeof v === "number" && v >= 0).sort((a, b) => a - b);
    return vals.length ? { n: vals.length, p50: pct(vals, 50), p90: pct(vals, 90), max: vals[vals.length - 1] } : null;
  };
  return { n: rows.length, claim_ms: seg("claim_ms"), gen_ms: seg("gen_ms"), total_ms: seg("total_ms") };
}
