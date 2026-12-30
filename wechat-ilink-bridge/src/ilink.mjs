import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const PLUGIN_VERSION = "2.4.10";
export const CHANNEL_VERSION = `${PLUGIN_VERSION}/muse-kavi-0.1.0`;
export const BOT_AGENT = "Muse-Kavi/0.1.0";
export const ILINK_APP_ID = "bot";

const ALLOWED_REDIRECT_SUFFIXES = [".weixin.qq.com", ".qq.com"];

export function encodeClientVersion(version = PLUGIN_VERSION) {
  const [major = 0, minor = 0, patch = 0] = version
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf8").toString("base64");
}

export function buildHeaders({ token, json = false } = {}) {
  const headers = {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(encodeClientVersion()),
  };
  if (json) {
    headers["Content-Type"] = "application/json";
    headers.AuthorizationType = "ilink_bot_token";
    headers["X-WECHAT-UIN"] = randomWechatUin();
  }
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export function buildBaseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

function normalizeBaseUrl(baseUrl = DEFAULT_BASE_URL) {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:") throw new Error("iLink base URL must use HTTPS");
  return url.toString().replace(/\/$/, "");
}

export function validateRedirectHost(host) {
  if (!host || typeof host !== "string") return null;
  const normalized = host.trim().toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(normalized)) return null;
  if (!ALLOWED_REDIRECT_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return null;
  return normalized;
}

// message_id / msg_id / svr_id 是 uint64，超过 JS 安全整数：直接
// JSON.parse 会丢精度（历史 inbox 的 ID 尾数被抹成 000），导致引用
// svr_id 永远对不上本地记录。解析前把这三个字段的数字字面量加引号
// 转成字符串；扫描器只改真正的对象属性，不碰字符串内容里的同名文本。
const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

export function parseIlinkJson(rawText) {
  if (!rawText.trim()) return {};
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;
    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;
    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;
    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

async function parseJsonResponse(response, label) {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label} failed with HTTP ${response.status}`);
  }
  try {
    return parseIlinkJson(text);
  } catch {
    throw new Error(`${label} returned non-JSON response`);
  }
}

export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
// Grace beyond the server-suggested long-poll window before the local
// abort fires, so a normal server-side timeout response is not cut off.
const LONG_POLL_GRACE_MS = 5_000;

export function normalizeLongPollTimeoutMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  // Cap at 60s (was 120s): health is only written after a poll round, and
  // the serve watchdog / patrol stale threshold sit at 120s/180s. A 120s
  // server window + grace left no margin — one hung fetch (2026-12-22
  // 19:12 fetch failed, next poll hung past abort) crossed the 180s
  // health-stale line before any recovery could fire. Local abort is
  // already treated as an empty round with the cursor unchanged.
  return Math.min(60_000, Math.max(5_000, Math.round(parsed)));
}

export class ILinkClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, token = "", fetchImpl = fetch } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.nextLongPollTimeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS;
  }

  async post(endpoint, body, { token = this.token, timeoutMs = 15_000, label = endpoint, closeConnection = false } = {}) {
    // #013: AbortSignal covers fetch + body read; Promise.race is the
    // hard backstop if abort itself is swallowed by a half-open proxy
    // socket. Race firing = undici/socket wedged -> caller exits.
    const headers = buildHeaders({ token, json: true });
    if (closeConnection) headers.Connection = "close";
    const work = (async () => {
      const response = await this.fetchImpl(`${this.baseUrl}/${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return parseJsonResponse(response, label);
    })();
    let timer;
    const hard = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`${label} hard timeout ${timeoutMs + 10_000}ms`);
        e.code = "HARD_TIMEOUT";
        reject(e);
      }, timeoutMs + 10_000);
    });
    try { return await Promise.race([work, hard]); }
    finally { clearTimeout(timer); }
  }

  async fetchQrCode() {
    const result = await this.post(
      "ilink/bot/get_bot_qrcode?bot_type=3",
      { local_token_list: [] },
      { token: "", label: "get_bot_qrcode" },
    );
    if (!result.qrcode || !result.qrcode_img_content) {
      throw new Error("get_bot_qrcode response missing QR fields");
    }
    return result;
  }

  async pollQrStatus(qrcode, verifyCode = "") {
    const params = new URLSearchParams({ qrcode });
    if (verifyCode) params.set("verify_code", verifyCode);
    try {
      const response = await this.fetchImpl(
        `${this.baseUrl}/ilink/bot/get_qrcode_status?${params}`,
        {
          method: "GET",
          headers: buildHeaders(),
          signal: AbortSignal.timeout(35_000),
        },
      );
      return await parseJsonResponse(response, "get_qrcode_status");
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        return { status: "wait" };
      }
      throw error;
    }
  }

  async getUpdates(cursor = "") {
    try {
      const result = await this.post(
        "ilink/bot/getupdates",
        { get_updates_buf: cursor, base_info: buildBaseInfo() },
        {
          timeoutMs: this.nextLongPollTimeoutMs + LONG_POLL_GRACE_MS,
          label: "getupdates",
          closeConnection: true,
        },
      );
      // Honor the server-suggested window for the next long poll.
      const suggested = normalizeLongPollTimeoutMs(result?.longpolling_timeout_ms);
      if (suggested) this.nextLongPollTimeoutMs = suggested;
      return result;
    } catch (error) {
      // A local abort after the server window is an empty round, not a
      // failure: the caller immediately issues the next long poll.
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        return {
          ret: 0,
          msgs: [],
          get_updates_buf: cursor,
          longpolling_timeout_ms: this.nextLongPollTimeoutMs,
        };
      }
      throw error;
    }
  }

  async getConfig({ ilinkUserId, contextToken } = {}) {
    if (!ilinkUserId) throw new Error("ilinkUserId is required");
    return this.post(
      "ilink/bot/getconfig",
      {
        ilink_user_id: ilinkUserId,
        ...(contextToken ? { context_token: contextToken } : {}),
        base_info: buildBaseInfo(),
      },
      { timeoutMs: 10_000, label: "getconfig" },
    );
  }

  async sendTyping({ ilinkUserId, typingTicket, status } = {}) {
    if (!ilinkUserId) throw new Error("ilinkUserId is required");
    if (!typingTicket) throw new Error("typingTicket is required");
    if (status !== 1 && status !== 2) throw new Error("typing status must be 1 or 2");
    return this.post(
      "ilink/bot/sendtyping",
      {
        ilink_user_id: ilinkUserId,
        typing_ticket: typingTicket,
        status,
        base_info: buildBaseInfo(),
      },
      { timeoutMs: 5_000, label: "sendtyping" },
    );
  }

  async sendText({ toUserId, text, contextToken }) {
    if (!toUserId) throw new Error("toUserId is required");
    if (!text) throw new Error("text is required");
    if (!contextToken) throw new Error("contextToken is required for prototype replies");
    const clientId = `muse-kavi-${randomUUID()}`;
    const result = await this.post(
      "ilink/bot/sendmessage",
      {
        msg: {
          from_user_id: "",
          to_user_id: toUserId,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          context_token: contextToken,
          item_list: [{ type: 1, text_item: { text } }],
        },
        base_info: buildBaseInfo(),
      },
      { label: "sendmessage", timeoutMs: 20_000 },
    );
    if (result.ret !== undefined && result.ret !== 0) {
      throw new Error(`sendmessage failed with ret=${result.ret}`);
    }
    // 服务端 message_id 存下来，Master 引用这条回复时靠它本地还原。
    return { clientId, result, serverMessageId: result.message_id || null };
  }

  async notify(endpoint) {
    return this.post(endpoint, { base_info: buildBaseInfo() }, { label: endpoint });
  }
}

export function extractText(message) {
  const items = Array.isArray(message?.item_list) ? message.item_list : [];
  return items
    .filter((item) => item?.type === 1 && typeof item?.text_item?.text === "string")
    .map((item) => item.text_item.text)
    .join("\n")
    .trim();
}

export function isAllowedInbound(message, account) {
  return Boolean(
    account?.ilinkUserId &&
      message?.from_user_id === account.ilinkUserId &&
      message?.message_type === 1 &&
      !message?.group_id,
  );
}

export class JsonStateStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  read(fallback = null) {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return fallback;
      throw error;
    }
  }

  write(value) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
    const tempPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
  }

  remove() {
    try {
      fs.unlinkSync(this.filePath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

export function redactId(value) {
  if (!value) return "";
  const text = String(value);
  if (text.length <= 8) return "***";
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}
