// 群聊上下文环形缓冲（v2.10.0）：全量模式下所有群消息落档作上下文，不触发回复。
// 背景：此前非 @ 消息直接丢弃，worker 只有 @ 本条，解释/指代类问题接不住话题链。
// 只存群内公开内容（文本/表情名/附件标记/作者昵称与角色/时间），上限 100 条，0600。
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { STATE } from "./qq.mjs";

export const GROUP_CONTEXT_FILE = join(STATE, "group-context.jsonl");
const MAX_ENTRIES = 100;
const TRIM_AT = 120;

export function loadGroupContext(n = 15) {
  try {
    const lines = readFileSync(GROUP_CONTEXT_FILE, "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function countLines() {
  try { return readFileSync(GROUP_CONTEXT_FILE, "utf8").split("\n").filter(Boolean).length; } catch { return 0; }
}

// entry: {id, at, author, role, text, mention?, self?}；同 id 去重（事件重投/Resume 重放）
export function appendGroupContext(entry) {
  if (!entry || (!entry.text && !entry.attachments)) return false;
  try {
    mkdirSync(STATE, { recursive: true });
    if (entry.id && loadGroupContext(20).some((e) => e.id === entry.id)) return false;
    const rec = {
      id: entry.id || null,
      at: entry.at || new Date().toISOString(),
      author: String(entry.author || "家人").replace(/[\[\]:：\n\r]/g, "").slice(0, 24) || "家人", // 昵称消毒防归因注入（学灵犀）
      role: entry.role || "family",
      text: String(entry.text || "").slice(0, 500),
      ...(entry.attachments ? { attachments: entry.attachments } : {}),
      ...(entry.mention ? { mention: true } : {}),
      ...(entry.self ? { self: true } : {}),
    };
    appendFileSync(GROUP_CONTEXT_FILE, JSON.stringify(rec) + "\n", { mode: 0o600 });
    try { chmodSync(GROUP_CONTEXT_FILE, 0o600); } catch {}
    if (countLines() > TRIM_AT) {
      const keep = loadGroupContext(MAX_ENTRIES);
      writeFileSync(GROUP_CONTEXT_FILE, keep.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 });
    }
    return true;
  } catch { return false; }
}

export function groupContextExists() { return existsSync(GROUP_CONTEXT_FILE); }

// 分层上下文（v2.11.0，学 AstrBot 灵犀/核心压缩设计，只学设计）：
// 近期原文 recentN 条 + 远期确定性抽取摘要（不调模型、不代答）+ 在场标注。
// 摘要只做统计与原句摘录（未答问题/发言分布/媒体计数），不生成新结论，防摘要幻觉。
export function buildLayeredContext(recentN = 15, now = Date.now()) {
  const all = loadGroupContext(MAX_ENTRIES);
  const recent = all.slice(-recentN);
  const older = all.slice(0, Math.max(0, all.length - recentN));
  const presentMap = new Map();
  for (const e of all) {
    const t = new Date(e.at).getTime();
    if (now - t < 30 * 60 * 1000) presentMap.set(e.author, { author: e.author, role: e.role });
  }
  const speakers = {};
  let media = 0; const questions = [];
  for (const e of older) {
    speakers[e.author] = (speakers[e.author] || 0) + 1;
    if (e.attachments?.length) media += e.attachments.length;
    if (/[？?]\s*$/.test(e.text || "") && questions.length < 3) questions.push(`${e.author}：${e.text.slice(0, 60)}`);
  }
  const summary = older.length ? {
    span: `${older[0].at} ~ ${older[older.length - 1].at}`,
    count: older.length, speakers, mediaCount: media,
    earlierQuestions: questions,
    note: "远期摘要；细节 cli group-context 30",
  } : null;
  // 图片携带轮次衰减（学 group_context image_carry_rounds）：recent 内较旧图片只留占位
  const recentOut = recent.map((e, i) => {
    const age = recent.length - i;
    const t = String(e.text || "").slice(0, 220); // v2.12.1 载荷瘦身：原文够理解指代即可
    return { at: e.at, author: e.author, role: e.role,
      text: age > 6 ? t.replace(/\[图片\]|\[表情包[^\]]*\]/g, "[图片·已省略]") : t };
  });
  return { summary, present: [...presentMap.values()], recent: recentOut };
}
