import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import {
  DEFAULT_BASE_URL,
  ILinkClient,
  JsonStateStore,
  extractText,
  isAllowedInbound,
  redactId,
  validateRedirectHost,
} from "./ilink.mjs";
import { downloadInboundImageToFile, sendImageFile } from "./media.mjs";
import { createMediaJobRunner, finalizeInterruptedMedia } from "./media-jobs.mjs";
import { TypingManager, cancelTyping } from "./typing.mjs";
import { summarizeLatency } from "./metrics.mjs";
import { classifyComplexity, classifyWithInFlight } from "./complexity.mjs";
import { parseQuote, resolveQuoteLocal } from "./quote.mjs";
import { recordLatency, readLatency, latencySummary } from "./latency.mjs";
import { acquireServeLock } from "./serve-lock.mjs";
import { autoMergeTargets, newerUnclaimed, olderPending } from "./merge.mjs";
import { acquireSendLocks, releaseSendLocks, logDuplicateSuppressed } from "./send-fence.mjs";

// 发送前硬护栏(2026-12-21 巡检,见 merge.mjs newerUnclaimed):
// 有更新未认领消息时拒绝发送,把新消息内容抛回 worker 合并处理,
// 避免它留给下一个 worker 吃串行冷启动(样本 claim 62.3s/gen 1.5s)。
function assertNoNewerUnclaimed(inbox, record) {
  const blockers = newerUnclaimed(inbox.messages, record);
  if (!blockers.length) return;
  const detail = blockers
    .map((m) => `id=${m.id} receivedAt=${m.receivedAt} complexity=${m.complexity || "?"} mediaPending=${Boolean(m.mediaPending)} attachments=${m.attachments?.length || 0} text=${JSON.stringify((m.text || "").slice(0, 200))}`)
    .join("\n");
  throw new Error(
    `NEWER_UNCLAIMED: 有 ${blockers.length} 条更新消息尚未认领,已拒绝发送以免串行排队。` +
    `请先 mark-forwarded 这些 id,把它们纳入同一条综合回复,改发到最新一条 id 并用 --also 带上本条(${record.id})等旧批次 id:\n${detail}\n` +
    `仅当新消息图片未就绪(mediaPending)或明确是需长时间工具的长任务时,才可加 --allow-newer 放行本条先发,并在回复末尾说明已收到新消息正在处理。`,
  );
}

// 发送前硬护栏(旧条目版,2026-12-21 巡检,见 merge.mjs olderPending):
// 更旧未回复条目未被 --also 带上时拒绝发送,逼 worker 显式确认覆盖范围,
// 避免合并回复忘带 --also 留下永久 unreplied 孤儿误报 pending_stale。
function assertNoOlderPending(inbox, record, alsoIds = []) {
  const blockers = olderPending(inbox.messages, record, alsoIds);
  if (!blockers.length) return;
  const detail = blockers
    .map((m) => `id=${m.id} receivedAt=${m.receivedAt} complexity=${m.complexity || "?"} forwardedAt=${m.forwardedAt || "null"} attachments=${m.attachments?.length || 0} text=${JSON.stringify((m.text || "").slice(0, 200))}`)
    .join("\n");
  throw new Error(
    `OLDER_PENDING: 有 ${blockers.length} 条更旧消息尚未回复,已拒绝发送以免合并漏关单。` +
    `若本条回复已覆盖它们,重发时加 --also ${blockers.map((m) => m.id).join(",")} 一并关单;` +
    `若它们另有 worker 或长任务单独处理、或本条回复未覆盖,加 --allow-older 放行:\n${detail}`,
  );
}

const projectDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const stateDir = path.join(projectDir, "state");
const accountStore = new JsonStateStore(path.join(stateDir, "account.json"));
const pendingStore = new JsonStateStore(path.join(stateDir, "pending-login.json"));
const loginStatusStore = new JsonStateStore(path.join(stateDir, "login-status.json"));
const syncStore = new JsonStateStore(path.join(stateDir, "sync.json"));
const inboxStore = new JsonStateStore(path.join(stateDir, "inbox.json"));
const healthStore = new JsonStateStore(path.join(stateDir, "health.json"));
const metricsStore = new JsonStateStore(path.join(stateDir, "metrics.json"));
const inboxLockPath = path.join(stateDir, "inbox.lock");
const sendLockDir = path.join(stateDir, "send-locks");
const serveLockPath = path.join(stateDir, "serve.lock");
const pinPath = path.join(stateDir, "pin.txt");
const qrPngPath = path.resolve(projectDir, "../../your_files/wechat-clawbot-bind-qr.png");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setLoginStatus(status, extra = {}) {
  loginStatusStore.write({ status, updatedAt: new Date().toISOString(), ...extra });
  console.log(`STATUS ${status}`);
}

async function writeQrPng(content) {
  fs.mkdirSync(path.dirname(qrPngPath), { recursive: true });
  await QRCode.toFile(qrPngPath, content, {
    type: "png",
    width: 720,
    margin: 3,
    errorCorrectionLevel: "M",
  });
  return qrPngPath;
}

async function waitForPin(deadline) {
  while (Date.now() < deadline) {
    try {
      const pin = fs.readFileSync(pinPath, "utf8").trim();
      fs.unlinkSync(pinPath);
      if (/^\d{4,12}$/.test(pin)) return pin;
      setLoginStatus("pin_invalid");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await sleep(1000);
  }
  return "";
}

function validatedBaseUrl(value) {
  if (!value) return DEFAULT_BASE_URL;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && validateRedirectHost(url.hostname)) {
      return url.toString().replace(/\/$/, "");
    }
  } catch {}
  return DEFAULT_BASE_URL;
}

async function login({ force = false } = {}) {
  const existing = accountStore.read();
  if (existing && !force) {
    console.log(
      `ALREADY_BOUND bot=${redactId(existing.ilinkBotId)} user=${redactId(existing.ilinkUserId)}`,
    );
    return;
  }

  let client = new ILinkClient();
  let qr = await client.fetchQrCode();
  await writeQrPng(qr.qrcode_img_content);
  pendingStore.write({
    qrcode: qr.qrcode,
    baseUrl: DEFAULT_BASE_URL,
    createdAt: new Date().toISOString(),
  });
  setLoginStatus("qr_ready", { qrPngPath });
  console.log(`QR_READY ${qrPngPath}`);

  const deadline = Date.now() + 8 * 60_000;
  let refreshCount = 1;
  let verifyCode = "";
  let lastStatus = "";

  while (Date.now() < deadline) {
    const result = await client.pollQrStatus(qr.qrcode, verifyCode);
    const status = result.status || "wait";
    if (status !== lastStatus) {
      setLoginStatus(status);
      lastStatus = status;
    }

    if (status.includes("need_verifycode")) {
      verifyCode = "";
      setLoginStatus("need_verifycode");
      const pin = await waitForPin(deadline);
      if (!pin) break;
      verifyCode = pin;
      continue;
    }

    if (status === "scaned") {
      verifyCode = "";
    } else if (status === "scaned_but_redirect") {
      const host = validateRedirectHost(result.redirect_host);
      if (host) {
        client = new ILinkClient({ baseUrl: `https://${host}` });
        setLoginStatus("redirected");
      }
    } else if (status === "expired" || status === "verify_code_blocked") {
      refreshCount += 1;
      if (refreshCount > 3) {
        pendingStore.remove();
        setLoginStatus("qr_refresh_limit");
        throw new Error("QR refresh limit reached");
      }
      client = new ILinkClient();
      qr = await client.fetchQrCode();
      await writeQrPng(qr.qrcode_img_content);
      pendingStore.write({
        qrcode: qr.qrcode,
        baseUrl: DEFAULT_BASE_URL,
        createdAt: new Date().toISOString(),
      });
      verifyCode = "";
      setLoginStatus("qr_refreshed", { qrPngPath, refreshCount });
      console.log(`QR_READY ${qrPngPath}`);
    } else if (status === "binded_redirect") {
      pendingStore.remove();
      setLoginStatus("already_bound_elsewhere");
      throw new Error("ClawBot is already bound, but no local credentials were issued");
    } else if (status === "confirmed") {
      if (!result.bot_token || !result.ilink_bot_id || !result.ilink_user_id) {
        throw new Error("Confirmed login response missing required credential fields");
      }
      accountStore.write({
        botToken: result.bot_token,
        ilinkBotId: result.ilink_bot_id,
        ilinkUserId: result.ilink_user_id,
        baseUrl: validatedBaseUrl(result.baseurl || client.baseUrl),
        boundAt: new Date().toISOString(),
      });
      pendingStore.remove();
      try {
        fs.unlinkSync(pinPath);
      } catch {}
      try {
        fs.unlinkSync(qrPngPath);
      } catch {}
      setLoginStatus("bound");
      console.log(
        `BOUND bot=${redactId(result.ilink_bot_id)} user=${redactId(result.ilink_user_id)}`,
      );
      return;
    }

    await sleep(1000);
  }

  pendingStore.remove();
  setLoginStatus("timeout");
  throw new Error("Login timed out");
}

function loadAccount() {
  const account = accountStore.read();
  if (!account?.botToken || !account?.ilinkUserId) {
    throw new Error("WeChat ClawBot is not bound yet");
  }
  return account;
}

function loadInbox() {
  const inbox = inboxStore.read({ messages: [], seenMessageIds: [] });
  inbox.messages ||= [];
  inbox.seenMessageIds ||= [];
  for (const message of inbox.messages) {
    if (message.forwardedAt === undefined) {
      message.forwardedAt = message.repliedAt || null;
    }
  }
  return inbox;
}

function saveInbox(inbox) {
  inbox.messages = inbox.messages.slice(-100);
  inbox.seenMessageIds = inbox.seenMessageIds.slice(-1000);
  inboxStore.write(inbox);
  // Aggregate latency only (timestamps, no text/tokens/IDs) for the
  // status page and later analysis.
  try {
    metricsStore.write({
      updatedAt: new Date().toISOString(),
      latency: summarizeLatency(inbox.messages),
    });
  } catch {}
}

function makeTypingManager(client) {
  return new TypingManager(client, {
    isReplied: (messageId) =>
      Boolean(loadInbox().messages.find((item) => item.id === messageId)?.repliedAt),
    onError: (error) => console.log(`TYPING_ERROR error=${error.message}`),
  });
}

async function withInboxLock(fn) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      fs.mkdirSync(inboxLockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(inboxLockPath);
        if (Date.now() - stat.mtimeMs > 60_000) {
          fs.rmdirSync(inboxLockPath);
          continue;
        }
      } catch {}
      if (Date.now() > deadline) throw new Error("Timed out waiting for inbox lock");
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.rmdirSync(inboxLockPath);
    } catch {}
  }
}

// 发送前幂等栅栏(2026-12-27,#007 c):终态回复在 inbox 锁内先查
// repliedAt 再原子上 send-locks,补唤醒的重复 worker 在此被拒并记
// duplicate_reply_suppressed,不会二次发送。--also 中已回复的条目
// 已关单直接跳过(不堵 primary);未回复的 --also/自动合并目标一并
// 上锁,任一被他人持有则整单放弃。有意附带图/补充说明用
// --allow-supplementary 跳过 repliedAt 检查,但仍受在途锁约束。
// progress 与主动 send 不进此栅栏(不锁终态)。
function fenceTerminalSend(inbox, primary, alsoIds = [], { allowSupplementary = false } = {}) {
  if (primary.repliedAt && !allowSupplementary) {
    logDuplicateSuppressed(stateDir, { id: primary.id, reason: "already_replied" });
    throw new Error(
      `DUPLICATE_REPLY_SUPPRESSED id=${primary.id} reason=already_replied: 该消息已回复,已拒绝重复发送。` +
      `若你是补唤醒的重复处理,直接停手不要重发;仅当确为有意附带图片/补充说明时,才加 --allow-supplementary。`,
    );
  }
  const explicit = alsoIds
    .map((id) => inbox.messages.find((item) => item.id === id))
    .filter((item) => item && item.id !== primary.id && !item.repliedAt);
  const auto = autoMergeTargets(inbox.messages, primary)
    .filter((item) => !explicit.some((e) => e.id === item.id));
  const targetIds = [primary.id, ...explicit.map((t) => t.id), ...auto.map((t) => t.id)];
  const lock = acquireSendLocks(sendLockDir, targetIds);
  if (!lock.ok) {
    logDuplicateSuppressed(stateDir, { id: lock.conflictId, primaryId: primary.id, reason: "send_lock_held" });
    throw new Error(
      `DUPLICATE_REPLY_SUPPRESSED id=${lock.conflictId} primary=${primary.id} reason=send_lock_held: ` +
      `已有 worker 正在发送该批次回复,已拒绝重复发送,直接停手不要重发。`,
    );
  }
  return { targetIds, lock };
}

// Background image downloads: records land in the inbox first with
// mediaPending=true, then attachments are filled in atomically as each
// download finishes. A slow CDN therefore blocks neither same-batch text,
// the hook wake, nor the next long poll.
const pendingMediaSchedules = new Set();
const mediaRunner = createMediaJobRunner({
  downloadOne: async (item, index, messageId) => {
    const saved = await downloadInboundImageToFile(item, { stateDir, messageId, index });
    return saved ? { type: "image", path: saved.path, bytes: saved.bytes } : null;
  },
  updateRecord: (messageId, mutator) =>
    withInboxLock(async () => {
      const inbox = loadInbox();
      const record = inbox.messages.find((item) => item.id === messageId);
      if (!record) return;
      mutator(record);
      saveInbox(inbox);
    }),
  onError: (messageId, error) => console.log(`MEDIA_ERROR id=${messageId} error=${error.message}`),
});

function scheduleMediaDownloads(messageId, imageItems) {
  if (!imageItems.length) return;
  const task = mediaRunner
    .schedule(messageId, imageItems)
    .then((result) =>
      console.log(
        `MEDIA_READY id=${messageId} status=${result.status} attachments=${result.attachments} failures=${result.failures}`,
      ),
    )
    .catch((error) => console.log(`MEDIA_ERROR id=${messageId} error=${error.message}`))
    .finally(() => pendingMediaSchedules.delete(task));
  pendingMediaSchedules.add(task);
}

async function pollOnce(client, account, typing = null) {
  const sync = syncStore.read({ cursor: "" });
  const result = await client.getUpdates(sync.cursor || "");
  if (result.ret !== undefined && result.ret !== 0) {
    const error = new Error(`getupdates failed ret=${result.ret} errcode=${result.errcode ?? ""}`);
    error.ret = result.ret;
    error.errcode = result.errcode;
    throw error;
  }
  // Receipt time is when the batch arrived, before any media download, so
  // received→mediaReady measures the real download leg.
  const receivedAt = new Date().toISOString();

  const seenSnapshot = new Set(loadInbox().seenMessageIds);
  const prepared = [];
  for (const message of result.msgs || []) {
    const messageId = String(message.message_id || message.client_id || "");
    if (messageId && seenSnapshot.has(messageId)) continue;
    if (!isAllowedInbound(message, account)) {
      prepared.push({ message, messageId, ignored: true });
      continue;
    }
    // Show "正在输入" immediately. Fire-and-forget: typing failures never
    // block receiving.
    const typingAt = new Date().toISOString();
    typing?.start(messageId || `local-${Date.now()}`, {
      userId: message.from_user_id,
      contextToken: message.context_token || "",
    });
    const imageItems = (message.item_list || [])
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item?.type === 2);
    prepared.push({ message, messageId, imageItems, typingAt });
  }

  const accepted = await withInboxLock(async () => {
    const inbox = loadInbox();
    const acceptedRecords = [];
    for (const entry of prepared) {
      const { message, messageId } = entry;
      if (messageId && inbox.seenMessageIds.includes(messageId)) continue;
      if (messageId) inbox.seenMessageIds.push(messageId);
      if (entry.ignored) {
        console.log(
          `IGNORED from=${redactId(message.from_user_id)} type=${message.message_type ?? ""} group=${Boolean(message.group_id)}`,
        );
        continue;
      }
      const text = extractText(message);
      // 引用体：ref_msg 内联正文直接用，只给 svr_id 时按本地历史还原。
      const quote = resolveQuoteLocal(parseQuote(message), inbox.messages);
      const record = {
        id: messageId || `local-${Date.now()}`,
        fromUserId: message.from_user_id,
        contextToken: message.context_token || "",
        text,
        quote,
        itemTypes: (message.item_list || []).map((item) => item.type),
        attachments: [],
        mediaPending: entry.imageItems.length > 0,
        mediaPendingCount: entry.imageItems.length,
        mediaStatus: entry.imageItems.length ? "pending" : "none",
        mediaReadyAt: null,
        // 在途 high 上下文继承（2026-12-24 巡检）：同批先到条目已在
        // inbox.messages 中，连发跟进与任务进行中追加都按 high 计。
        complexity: quote ? "high" : classifyWithInFlight(text, entry.imageItems, inbox.messages, {
          fromUserId: message.from_user_id,
          receivedAt,
        }),
        receivedAt,
        typingAt: entry.typingAt || null,
        hookWokenAt: null,
        forwardedAt: null,
        repliedAt: null,
      };
      inbox.messages.push(record);
      acceptedRecords.push({ record: { ...record }, imageItems: entry.imageItems });
      console.log(
        `MESSAGE id=${record.id} from=${redactId(record.fromUserId)} textLength=${text.length} itemTypes=${record.itemTypes.join(",")} mediaPending=${record.mediaPendingCount} quote=${quote ? quote.source : "none"}`,
      );
    }
    saveInbox(inbox);
    return acceptedRecords;
  });

  if (result.get_updates_buf) {
    syncStore.write({ cursor: result.get_updates_buf, updatedAt: new Date().toISOString() });
  }
  // Kick off downloads only after records + cursor are durable, then return
  // immediately so the next long poll is issued without waiting on the CDN.
  for (const { record, imageItems } of accepted) {
    scheduleMediaDownloads(record.id, imageItems);
  }
  return accepted.map(({ record }) => record);
}

async function listen({ seconds = 300, ackText = "" } = {}) {
  const account = loadAccount();
  const client = new ILinkClient({ baseUrl: account.baseUrl, token: account.botToken });
  const typing = makeTypingManager(client);
  const deadline = Date.now() + seconds * 1000;
  try {
    await client.notify("ilink/bot/msg/notifystart");
  } catch {
    console.log("WARN notifyStart failed");
  }
  console.log(`LISTENING seconds=${seconds} ack=${Boolean(ackText)}`);
  try {
    while (Date.now() < deadline) {
      const pollStartedAt = Date.now();
      const accepted = await pollOnce(client, account, typing);
      if (ackText) {
        for (const record of accepted) {
          if (!record.text || !record.contextToken) continue;
          await client.sendText({
            toUserId: record.fromUserId,
            text: ackText,
            contextToken: record.contextToken,
          });
          await withInboxLock(async () => {
            const inbox = loadInbox();
            const stored = inbox.messages.find((item) => item.id === record.id);
            if (stored) {
              stored.forwardedAt = new Date().toISOString();
              stored.repliedAt = stored.forwardedAt;
              saveInbox(inbox);
            }
          });
          console.log(`ACK_SENT id=${record.id}`);
          return;
        }
      }
      // Zero-wait reissue after a long poll; the 250ms floor only guards
      // against spinning if the server ever returns instantly.
      const elapsed = Date.now() - pollStartedAt;
      if (elapsed < 250) await sleep(250 - elapsed);
    }
    console.log("LISTEN_TIMEOUT");
  } finally {
    await typing.stopAll();
    try {
      await client.notify("ilink/bot/msg/notifystop");
    } catch {}
  }
}

function isServeProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    return cmdline.includes("src/cli.mjs serve");
  } catch {
    return false;
  }
}

// Singleton guard: two serve processes long-polling the same account race on
// the sync cursor and overwrite each other's health file. Lock mechanics
// (exclusive create + race-safe stale claim) live in serve-lock.mjs; here we
// only supply liveness and the zombie-takeover policy.
function tryAcquireServeLock() {
  const ok = acquireServeLock(serveLockPath, {
    isAlive: isServeProcessAlive,
    tryZombieTakeover: (ownerPid) => {
      // Zombie takeover: owner alive but health heartbeat stale >180s
      // means its poll loop is hung (2026-12-19: fetch hung ~59min,
      // lock blocked every restart). Terminate it and take the lock.
      const health = healthStore.read();
      const staleMs = health?.pid === ownerPid && health?.updatedAt
        ? Date.now() - Date.parse(health.updatedAt)
        : 0;
      if (staleMs <= 180_000 || health?.status === "session_paused") return false;
      console.log(`ZOMBIE_TAKEOVER pid=${ownerPid} staleMs=${staleMs}`);
      try { process.kill(ownerPid, "SIGTERM"); } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      if (isServeProcessAlive(ownerPid)) {
        try { process.kill(ownerPid, "SIGKILL"); } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
      return !isServeProcessAlive(ownerPid);
    },
  });
  if (!ok) console.log("ALREADY_SERVING");
  return ok;
}

function releaseServeLock() {
  try {
    const ownerPid = Number(fs.readFileSync(serveLockPath, "utf8").trim());
    if (ownerPid === process.pid) fs.unlinkSync(serveLockPath);
  } catch {}
}

async function serve() {
  if (!tryAcquireServeLock()) return;
  process.once("exit", releaseServeLock);
  const account = loadAccount();
  const client = new ILinkClient({ baseUrl: account.baseUrl, token: account.botToken });
  const typing = makeTypingManager(client);
  let stopping = false;
  let failures = 0;
  const stop = () => {
    stopping = true;
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  try {
    await client.notify("ilink/bot/msg/notifystart");
  } catch {
    console.log("WARN notifyStart failed");
  }
  // Records left mediaPending by a previous listener can never finish
  // (download references are not persisted); degrade them so the worker
  // wakes with a clear mediaError instead of waiting forever.
  await withInboxLock(async () => {
    const inbox = loadInbox();
    const finalized = finalizeInterruptedMedia(inbox.messages);
    if (finalized) {
      saveInbox(inbox);
      console.log(`MEDIA_INTERRUPTED_FINALIZED count=${finalized}`);
    }
  });
  // #013: reset health baseline before first poll so the hook never
  // reads a dead predecessor's stale lastSuccessPollAt and insta-kills us.
  const startedAtMs = Date.now();
  let lastSuccessPollAtMs = null;
  let lastThawAtMs = null;
  const writeHealth = (extra) => healthStore.write({
    pid: process.pid, startedAt: startedAtMs,
    lastSuccessPollAt: lastSuccessPollAtMs, lastThawAt: lastThawAtMs,
    updatedAt: new Date().toISOString(), ...extra,
  });
  writeHealth({ status: "listening", failures: 0 }); // status kept listening for hook compat; startedAt is baseline
  console.log(`${new Date().toISOString()} SERVING pid=${process.pid}`);

  // Self-watchdog: a hung fetch (proxy socket ignoring abort) once froze
  // the poll loop for ~59min while the process stayed alive. If no loop
  // progress for 120s, exit so the hook restarts a fresh daemon. 120s
  // (was 180s) sits above the worst legitimate round — 60s capped long
  // poll + 5s grace + 30s inbox-lock deadline ≈ 95s — and below the
  // 180s health-stale thresholds (hook zombie kill, latency patrol), so
  // recovery fires first instead of all three racing at 180s
  // (2026-12-22 19:16 patrol woke on a daemon the hook was already
  // zombie-killing in the same second).
  // #013 watchdog: key on last SUCCESSFUL poll (not loop progress);
  // 180s in-process, hook兜底 240s. Wall-jump ticker: delta>30s means
  // host thawed, sockets likely half-open -> exit for fresh restart.
  let lastTickWallMs = Date.now();
  const watchdog = setInterval(() => {
    const now = Date.now();
    if (!stopping && now - lastTickWallMs > 30_000) {
      console.error(`${new Date().toISOString()} WALL_JUMP_EXIT delta=${now - lastTickWallMs}ms`);
      process.exit(1);
    }
    lastTickWallMs = now;
    if (!stopping && now - (lastSuccessPollAtMs ?? startedAtMs) > 180_000) {
      console.error(`${new Date().toISOString()} WATCHDOG_EXIT no successful poll ${now - (lastSuccessPollAtMs ?? startedAtMs)}ms`);
      process.exit(1);
    }
  }, 2_000);
  watchdog.unref?.();

  try {
    while (!stopping) {
      const pollStartedAt = Date.now();
      try {
        await pollOnce(client, account, typing);
        failures = 0;
        // Zero-wait reissue; 250ms floor only prevents a busy spin if
        // the server returns instantly instead of long-polling.
        const elapsed = Date.now() - pollStartedAt;
        if (elapsed < 250 && !stopping) await sleep(250 - elapsed);
        lastSuccessPollAtMs = Date.now();
        writeHealth({ status: "listening", failures: 0 });
      } catch (error) {
        failures += 1;
        const sessionPaused = error.ret === -14 || error.errcode === -14;
        const delayMs = sessionPaused
          ? 60 * 60_000
          : Math.min(15_000, 1000 * 2 ** Math.min(failures, 4));
        writeHealth({
          status: sessionPaused ? "session_paused" : "error",
          failures,
          error: error.message,
          errorCode: error.code || error.cause?.code || null,
          retryAt: new Date(Date.now() + delayMs).toISOString(),
        });
        console.error(`${new Date().toISOString()} POLL_ERROR failures=${failures} delayMs=${delayMs} error=${error.message} cause=${error.code || error.cause?.code || "-"}`);
        if (error.code === "HARD_TIMEOUT") {
          console.error("HARD_TIMEOUT_EXIT socket wedged, exiting for fresh restart");
          process.exit(1);
        }
        if (!sessionPaused && failures >= 5) {
          console.error("POLL_ERROR_ESCALATE exiting for fresh restart");
          process.exit(1);
        }
        const waitUntil = Date.now() + delayMs;
        while (!stopping && Date.now() < waitUntil) {
          await sleep(Math.min(1000, waitUntil - Date.now()));
        }
      }
    }
  } finally {
    // Bound shutdown so a hung typing/notify request cannot keep the
    // process (and the singleton lock) alive after SIGTERM.
    await Promise.race([typing.stopAll(), sleep(3000)]);
    await Promise.race([Promise.allSettled([...pendingMediaSchedules]), sleep(3000)]);
    healthStore.write({ status: "stopped", pid: process.pid, updatedAt: new Date().toISOString() });
    try {
      await Promise.race([client.notify("ilink/bot/msg/notifystop"), sleep(3000)]);
    } catch {}
    console.log("STOPPED");
  }
}

async function sendReply(text, messageId = "", { alsoIds = [], progress = false, proactive = false, allowNewer = false, allowOlder = false, allowSupplementary = false } = {}) {
  const account = loadAccount();
  const client = new ILinkClient({ baseUrl: account.baseUrl, token: account.botToken });
  const terminal = Boolean(messageId && !progress && !proactive);
  let fence = null;
  // Resolve the record under the lock, but send outside it so a slow
  // network call cannot block mark-forwarded or the listener.
  const record = await withInboxLock(async () => {
    const inbox = loadInbox();
    const found = messageId
      ? inbox.messages.find((item) => item.id === messageId)
      // proactive（巡检/提醒类主动报告）：用最近一条的 context_token 发送，
      // 不要求未回复；2026-12-19 17:21 巡检报告因全已回复发不出，而
      // send-to 已回复条目会覆盖 replyText 并落一条 gen 巨大的补充账。
      : [...inbox.messages].reverse().find((item) => item.contextToken && (proactive || !item.repliedAt));
    // 最终回复(非进度/非主动报告)发送前硬护栏:更新未认领消息先合并。
    if (found && messageId && !progress && !proactive && !allowNewer) {
      assertNoNewerUnclaimed(inbox, found);
    }
    if (found && messageId && !progress && !proactive && !allowOlder) {
      assertNoOlderPending(inbox, found, alsoIds);
    }
    // 幂等栅栏:查 repliedAt + 原子上锁都在 inbox 锁内完成。
    if (found && terminal) {
      fence = fenceTerminalSend(inbox, found, alsoIds, { allowSupplementary });
    }
    return found ? { ...found } : null;
  });
  if (!record?.contextToken) {
    if (fence?.lock) releaseSendLocks(sendLockDir, fence.lock.ids, fence.lock.token);
    throw new Error("No inbound message with context_token for reply");
  }
  let sent;
  try {
    sent = await client.sendText({
      toUserId: record.fromUserId,
      text,
      contextToken: record.contextToken,
    });
  } catch (error) {
    // 发送失败释放锁,补唤醒 worker 可重试;成功则锁留作墓碑。
    if (fence?.lock) releaseSendLocks(sendLockDir, fence.lock.ids, fence.lock.token);
    throw error;
  }
  if (proactive) {
    // 主动报告不关单、不改 replyText、不落延迟账（不是对某条消息的回复）。
    console.log(`SENT_PROACTIVE id=${record.id}`);
    return;
  }
  await withInboxLock(async () => {
    const inbox = loadInbox();
    const stored = inbox.messages.find((item) => item.id === record.id);
    if (!stored) return;
    if (progress) {
      // 长任务进度说明：只发消息不关单、不落延迟账，最终回复再关单。
      // 此前无此模式，worker 发进度会提前 repliedAt，故长任务全程沉默
      // （2026-12-19 巡检：问大师长任务 168s 无任何中间反馈）。
      stored.progressAt = new Date().toISOString();
      stored.progressText = text;
      saveInbox(inbox);
      return;
    }
    const now = new Date().toISOString();
    // 关单目标以发送前栅栏锁定的集合为准(显式 --also + 自动合并),
    // 与上锁范围一致,不在发送后重新猜测。
    const targetIds = fence?.targetIds?.length ? fence.targetIds : [stored.id];
    const targets = targetIds
      .map((id) => inbox.messages.find((item) => item.id === id))
      .filter(Boolean);
    const merged = targets.length > 1;
    const wasReplied = new Map(targets.map((t) => [t.id, Boolean(t.repliedAt)]));
    for (const target of targets) {
      target.replyText = text;
      if (target.id === stored.id && sent.serverMessageId) {
        target.replyMessageId = sent.serverMessageId;
      }
      target.repliedAt = now;
      if (!target.complexity) target.complexity = classifyComplexity(target.text, target.attachments);
    }
    saveInbox(inbox);
    // 合并批次每条都落账：此前只关最新一条，旧条目永远 unreplied、
    // 其 gen 不进账本，后到条目的 claim 又被误记成冷启动慢。
    for (const target of targets) recordLatency(stateDir, target, "reply", { merged, supplementary: wasReplied.get(target.id) });
  });
  await cancelTyping(client, { userId: record.fromUserId, contextToken: record.contextToken });
  console.log(progress ? `SENT_PROGRESS id=${record.id}` : `SENT id=${record.id}`);
}

async function sendImageReply(messageId, filePath, { alsoIds = [], allowNewer = false, allowOlder = false, allowSupplementary = false } = {}) {
  const account = loadAccount();
  const client = new ILinkClient({ baseUrl: account.baseUrl, token: account.botToken });
  let fence = null;
  const record = await withInboxLock(async () => {
    const inbox = loadInbox();
    const found = inbox.messages.find((item) => item.id === messageId) || null;
    if (found && !allowNewer) assertNoNewerUnclaimed(inbox, found);
    if (found && !allowOlder) assertNoOlderPending(inbox, found, alsoIds);
    // 图片回复同样是终态:幂等栅栏(附带图走 --allow-supplementary)。
    if (found) fence = fenceTerminalSend(inbox, found, alsoIds, { allowSupplementary });
    return found ? { ...found } : null;
  });
  if (!record?.contextToken) {
    if (fence?.lock) releaseSendLocks(sendLockDir, fence.lock.ids, fence.lock.token);
    throw new Error("No inbound message with context_token for image reply");
  }
  let sentImage;
  try {
    sentImage = await sendImageFile(client, {
      toUserId: record.fromUserId,
      contextToken: record.contextToken,
      filePath: path.resolve(filePath),
    });
  } catch (error) {
    if (fence?.lock) releaseSendLocks(sendLockDir, fence.lock.ids, fence.lock.token);
    throw error;
  }
  await withInboxLock(async () => {
    const inbox = loadInbox();
    const stored = inbox.messages.find((item) => item.id === messageId);
    if (!stored) return;
    const now = new Date().toISOString();
    const targetIds = fence?.targetIds?.length ? fence.targetIds : [stored.id];
    const targets = targetIds
      .map((id) => inbox.messages.find((item) => item.id === id))
      .filter(Boolean);
    const merged = targets.length > 1;
    const wasReplied = new Map(targets.map((t) => [t.id, Boolean(t.repliedAt)]));
    for (const target of targets) {
      if (target.id === stored.id && sentImage.serverMessageId) {
        target.replyImageMessageId = sentImage.serverMessageId;
        target.replyImagePath = path.resolve(filePath);
      }
      target.repliedAt = now;
      if (!target.complexity) target.complexity = classifyComplexity(target.text, target.attachments);
    }
    saveInbox(inbox);
    for (const target of targets) recordLatency(stateDir, target, "reply", { merged, supplementary: wasReplied.get(target.id) });
  });
  await cancelTyping(client, { userId: record.fromUserId, contextToken: record.contextToken });
  console.log(`SENT_IMAGE id=${record.id}`);
}

async function sendLatest(text) {
  return sendReply(text, "", { proactive: true });
}

async function markForwarded(ids, hookWokenAt = "") {
  const wokenAt =
    hookWokenAt && Number.isFinite(Date.parse(hookWokenAt))
      ? new Date(hookWokenAt).toISOString()
      : null;
  return withInboxLock(async () => {
    const inbox = loadInbox();
    const now = new Date().toISOString();
    let count = 0;
    for (const message of inbox.messages) {
      if (!ids.includes(message.id)) continue;
      if (!message.complexity) {
        message.complexity = message.quote ? "high" : classifyWithInFlight(
          message.text,
          message.mediaPending || message.attachments?.length ? [1] : [],
          inbox.messages.filter((m) => m.id !== message.id),
          { fromUserId: message.fromUserId, receivedAt: message.receivedAt },
        );
      }
      if (wokenAt && !message.hookWokenAt) message.hookWokenAt = wokenAt;
      if (!message.forwardedAt) {
        message.forwardedAt = now;
        count += 1;
      }
    }
    saveInbox(inbox);
    console.log(`MARKED_FORWARDED count=${count}`);
  });
}

// 维护命令：把已被合并回复覆盖、却未关单的旧条目补关单并补落账，
// 同时把主条目已有账本行标 merged（claim 含等长任务时间，非冷启动）。
async function closeMerged(primaryId, alsoIds) {
  return withInboxLock(async () => {
    const inbox = loadInbox();
    const primary = inbox.messages.find((item) => item.id === primaryId);
    if (!primary?.repliedAt) throw new Error("close-merged primary must already be replied");
    let closed = 0;
    const targets = [];
    for (const id of alsoIds) {
      const target = inbox.messages.find((item) => item.id === id);
      if (!target || target.repliedAt) continue;
      target.replyText = primary.replyText || target.replyText || "";
      target.repliedAt = primary.repliedAt;
      if (!target.complexity) target.complexity = classifyComplexity(target.text, target.attachments);
      targets.push(target);
      closed += 1;
    }
    if (closed) {
      saveInbox(inbox);
      for (const target of targets) recordLatency(stateDir, target, "reply", { merged: true, superseded: true });
      const ledgerPath = path.join(stateDir, "latency.jsonl");
      try {
        const rows = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean)
          .map((line) => { try { return JSON.parse(line); } catch { return null; } })
          .filter(Boolean);
        for (const row of rows) if (row.at === primary.repliedAt) row.merged = true;
        fs.writeFileSync(ledgerPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
      } catch {}
    }
    console.log(`CLOSED_MERGED count=${closed}`);
  });
}

function parseAlso(args) {
  const idx = args.indexOf("--also");
  if (idx < 0) return { alsoIds: [], rest: args };
  const alsoIds = (args[idx + 1] || "").split(",").map((x) => x.trim()).filter(Boolean);
  return { alsoIds, rest: args.filter((_, i) => i !== idx && i !== idx + 1) };
}

function status() {
  const account = accountStore.read();
  const loginStatus = loginStatusStore.read();
  const inbox = loadInbox();
  const health = healthStore.read();
  console.log(
    JSON.stringify(
      {
        bound: Boolean(account),
        botId: account ? redactId(account.ilinkBotId) : null,
        userId: account ? redactId(account.ilinkUserId) : null,
        boundAt: account?.boundAt || null,
        loginStatus: loginStatus?.status || null,
        inboxMessages: inbox.messages.length,
        unforwardedMessages: inbox.messages.filter((item) => !item.forwardedAt).length,
        unrepliedMessages: inbox.messages.filter((item) => !item.repliedAt).length,
        health: health
          ? { status: health.status, pid: health.pid, updatedAt: health.updatedAt }
          : null,
        latency: summarizeLatency(inbox.messages),
        latencyLedger: latencySummary(readLatency(stateDir)),
      },
      null,
      2,
    ),
  );
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "login") {
    await login({ force: args.includes("--force") });
  } else if (command === "listen") {
    const secondsIndex = args.indexOf("--seconds");
    const seconds = secondsIndex >= 0 ? Number(args[secondsIndex + 1]) : 300;
    await listen({ seconds });
  } else if (command === "ack-test") {
    const secondsIndex = args.indexOf("--seconds");
    const seconds = secondsIndex >= 0 ? Number(args[secondsIndex + 1]) : 300;
    await listen({
      seconds,
      ackText: "收到啦，我是 Kavi。微信 ClawBot / iLink 桥接原型已经连通。",
    });
  } else if (command === "serve") {
    await serve();
  } else if (command === "mark-forwarded") {
    const wokenIndex = args.indexOf("--woken-at");
    const hookWokenAt = wokenIndex >= 0 ? args[wokenIndex + 1] || "" : "";
    const ids =
      wokenIndex >= 0
        ? args.filter((arg, index) => arg !== "--woken-at" && index !== wokenIndex + 1)
        : args;
    if (!ids.length) throw new Error("mark-forwarded requires message ids");
    await markForwarded(ids, hookWokenAt);
  } else if (command === "send-to") {
    const progress = args.includes("--progress");
    const allowNewer = args.includes("--allow-newer");
    const allowOlder = args.includes("--allow-older");
    const allowSupplementary = args.includes("--allow-supplementary");
    const { alsoIds, rest } = parseAlso(args.filter((a) => a !== "--progress" && a !== "--allow-newer" && a !== "--allow-older" && a !== "--allow-supplementary"));
    const [messageId, ...textParts] = rest;
    const text = textParts.join(" ").trim();
    if (!messageId || !text) throw new Error("send-to requires message id and text");
    await sendReply(text, messageId, { alsoIds, progress, allowNewer, allowOlder, allowSupplementary });
  } else if (command === "send-image-to") {
    const allowNewer = args.includes("--allow-newer");
    const allowOlder = args.includes("--allow-older");
    const allowSupplementary = args.includes("--allow-supplementary");
    const { alsoIds, rest } = parseAlso(args.filter((a) => a !== "--allow-newer" && a !== "--allow-older" && a !== "--allow-supplementary"));
    const [messageId, filePath] = rest;
    if (!messageId || !filePath) throw new Error("send-image-to requires message id and image path");
    await sendImageReply(messageId, filePath, { alsoIds, allowNewer, allowOlder, allowSupplementary });
  } else if (command === "close-merged") {
    const [primaryId, ...alsoIds] = args;
    if (!primaryId || !alsoIds.length) throw new Error("close-merged requires primary id and also ids");
    await closeMerged(primaryId, alsoIds);
  } else if (command === "send") {
    const text = args.join(" ").trim();
    if (!text) throw new Error("send requires text");
    await sendLatest(text);
  } else if (command === "status") {
    status();
  } else {
    console.log("Usage: node src/cli.mjs <login|status|listen|ack-test|serve|mark-forwarded|send-to [--progress] [--allow-newer] [--allow-older] [--allow-supplementary] [--also id,id]|send-image-to [--allow-newer] [--allow-older] [--allow-supplementary] [--also id,id]|close-merged|send>");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`ERROR ${error.message}`);
  process.exitCode = 1;
}
