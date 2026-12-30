// v2.14.2 回调按钮选择：button_data 编解码 + 同组只处理第一次的持久幂等账本。
// data 格式 neko_cb:<groupId>:<choice>（choice 可含冒号）；旧版裸 data 按 choice 处理、
// 以所在消息 id 作组键。账本 state/button-choice-groups.json，7 天/500 组环形清理。
import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// 不 import qq.mjs 的 STATE：qq.mjs 反过来 import 本模块的 encodeButtonData，循环依赖会 TDZ
const STATE = join(dirname(fileURLToPath(import.meta.url)), "..", "state");

export const BUTTON_DATA_PREFIX = "neko_cb:";
const LEDGER = join(STATE, "button-choice-groups.json");
const TTL_MS = 7 * 24 * 3600 * 1000, MAX_GROUPS = 500;

export function encodeButtonData(groupId, choice) {
  return `${BUTTON_DATA_PREFIX}${groupId}:${choice}`;
}
export function parseButtonData(raw, fallbackGroup = null) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (s.startsWith(BUTTON_DATA_PREFIX)) {
    const rest = s.slice(BUTTON_DATA_PREFIX.length);
    const i = rest.indexOf(":");
    if (i > 0 && rest.slice(i + 1).trim())
      return { groupId: rest.slice(0, i), choice: rest.slice(i + 1).trim() };
    return null;
  }
  return { groupId: fallbackGroup, choice: s };
}

export function loadButtonGroups(file = LEDGER, now = Date.now()) {
  try {
    const d = JSON.parse(readFileSync(file, "utf8"));
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const out = {};
      for (const [k, v] of Object.entries(d))
        if (v?.at && now - v.at < TTL_MS) out[k] = v;
      return out;
    }
  } catch {}
  return {};
}
function saveButtonGroups(groups, file = LEDGER) {
  const entries = Object.entries(groups).sort((a, b) => a[1].at - b[1].at).slice(-MAX_GROUPS);
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries), null, 2), { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch {}
}
// 同组第一次点击返回 true 并落账；重复点击/同组另一按钮返回 false（幂等，不重复注入）。
export function claimButtonGroup(groupId, choice, interactionId, file = LEDGER, now = Date.now()) {
  if (!groupId) return true; // 无组键（旧裸 data 且无消息 id）不拦截，靠 interaction id 去重
  const groups = loadButtonGroups(file, now);
  if (groups[groupId]) return false;
  groups[groupId] = { choice, interactionId: interactionId || null, at: now };
  saveButtonGroups(groups, file);
  return true;
}

// v2.14.3 按钮前置 ACK 判定：仅单聊（群聊不开防刷屏，与普通 C2C ACK 一致）、
// ACK 开关开启、已落 inbox 且未 ACK 过才发；同组重复点击在 claimButtonGroup
// 已被拦截不会走到这里，ackAt 再兜一层防重放重复 ACK。
export function shouldButtonAck(rec, ackEnabled, added = true) {
  return Boolean(added && ackEnabled && rec?.scene === "c2c" && rec?.user_openid && !rec?.ackAt);
}

// INTERACTION_CREATE（type=11）→ inbox 记录；scene c2c/group，其余返回 null。
// 外层事件 id（msg.id）作 event_id 被动回复，d.id 是 interaction_id 只用于 PUT 应答。
export function interactionToInbox(msg, profile = null) {
  const d = msg?.d || {};
  if (d.type !== 11 || !d.id) return null;
  const scene = d.scene === "group" || d.chat_type === 1 ? "group"
    : d.scene === "c2c" || d.chat_type === 2 ? "c2c" : null;
  if (!scene) return null;
  const parsed = parseButtonData(d.data?.resolved?.button_data, d.message_id || null);
  if (!parsed) return null;
  const uid = scene === "c2c" ? (d.user_openid || null) : (d.group_member_openid || null);
  return {
    id: `interaction-${d.id}`,
    eventType: "INTERACTION_CREATE",
    scene,
    kind: "button_choice",
    complexity: "low",
    text: parsed.choice,
    buttonChoice: {
      groupId: parsed.groupId, choice: parsed.choice,
      buttonId: d.data?.resolved?.button_id || null,
      interactionId: d.id, messageId: d.message_id || null,
    },
    eventId: msg.id || null,
    ...(scene === "c2c" ? { user_openid: uid } : { group_openid: d.group_openid || null }),
    author: { id: uid, username: profile?.username || null, role: profile?.role || null, label: profile?.label || null },
    attachments: [],
    timestamp: d.timestamp || null,
    receivedAt: new Date().toISOString(),
    forwardedAt: null, repliedAt: null,
  };
}
