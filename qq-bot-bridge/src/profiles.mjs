// 成员档案（学 AstrBot 按用户记忆/会话隔离设计，只学设计）：
// 以 member_openid 为键自动建档，记录称呼、角色、互动统计与偏好备注。
// 家人档案文件在 ~/memory/people/qq-姐姐.md / qq-哥哥.md，本模块只存运行态索引。
import { readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { STATE } from "./qq.mjs";

const FILE = join(STATE, "profiles.json");
const PEOPLE_DIR = join(homedir(), "memory", "people");

export function loadProfiles() {
  try { const d = JSON.parse(readFileSync(FILE, "utf8")); if (d && typeof d === "object") return d; } catch {}
  return {};
}
function saveProfiles(d) {
  mkdirSync(STATE, { recursive: true });
  const tmp = FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  renameSync(tmp, FILE);
  try { chmodSync(FILE, 0o600); } catch {}
}
function masterId() {
  try { return JSON.parse(readFileSync(join(STATE, "members.json"), "utf8")).master_member_openid; } catch { return null; }
}
export function roleOf(authorId, username) {
  if (authorId && authorId === masterId()) return "master";
  if (/姐姐/.test(username || "")) return "sister";
  if (/哥哥/.test(username || "")) return "brother";
  return "family";
}
export const ROLE_LABEL = { master: "Master（群主）", sister: "姐姐", brother: "哥哥", family: "家人" };

// 收到消息时调用：建档/更新统计，返回档案摘要（不含 openid 全量给上层展示时自行脱敏）
export function touchProfile(authorId, username, scene = "group") {
  if (!authorId) return null;
  const d = loadProfiles();
  const now = new Date().toISOString();
  const p = d[authorId] || { username: username || null, role: roleOf(authorId, username), firstSeenAt: now, interactions: 0, preferences: [], notes: [] };
  if (username) p.username = username;
  p.role = roleOf(authorId, p.username);
  p.lastSeenAt = now;
  p.lastScene = scene;
  p.interactions = (p.interactions || 0) + 1;
  d[authorId] = p;
  saveProfiles(d);
  return { role: p.role, label: ROLE_LABEL[p.role], username: p.username, interactions: p.interactions, preferences: p.preferences || [] };
}

export function addPreference(authorId, text, kind = "preference") {
  const d = loadProfiles();
  const p = d[authorId];
  if (!p) throw new Error("无此成员档案，先让对方在群里 @Neko 一次建档");
  const entry = { text, at: new Date().toISOString() };
  (kind === "note" ? (p.notes ||= []) : (p.preferences ||= [])).push(entry);
  saveProfiles(d);
  // 同步到家人档案文件（姐姐/哥哥），Master 档案不写 people 文件
  const file = p.role === "sister" ? "qq-姐姐.md" : p.role === "brother" ? "qq-哥哥.md" : null;
  if (file && existsSync(join(PEOPLE_DIR, file))) {
    appendFileSync(join(PEOPLE_DIR, file), `- ${entry.at.slice(0, 10)} ${kind === "note" ? "备注" : "偏好"}：${text}（QQ群聊记录）\n`);
  }
  return p;
}

export function listProfiles() {
  return Object.entries(loadProfiles()).map(([id, p]) => ({
    id_suffix: id.slice(-4), username: p.username, role: p.role, label: ROLE_LABEL[p.role],
    interactions: p.interactions, lastSeenAt: p.lastSeenAt,
    preferences: (p.preferences || []).map((x) => x.text), notes: (p.notes || []).map((x) => x.text),
  }));
}
export function findProfile(query) {
  const d = loadProfiles();
  for (const [id, p] of Object.entries(d)) {
    if (id === query || p.username === query || p.role === query || ROLE_LABEL[p.role] === query) return { id, ...p };
  }
  return null;
}
