// QQ 桥接常驻守护：保持 WebSocket 网关连接，机器人不再显示断联。
// 心跳 + 断线指数退避重连 + token 自动刷新 + 单例锁 + state/health.json（无凭据）。
import { readFileSync, writeFileSync, existsSync, unlinkSync, mkdirSync, readlinkSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import { STATE, api, getAccessToken, loadGroup, saveGroup, interactionAck } from "./qq.mjs";
import { appendMessage, markReplied, updateMessage, loadInbox, getMessage } from "./inbox.mjs";
import { isSimpleChat, fastChat } from "./fastpath.mjs";
import { touchProfile, ROLE_LABEL, roleOf } from "./profiles.mjs";
import { appendGroupContext } from "./group-context.mjs";
import { parseCommand, helpText } from "./commands.mjs";
import { replyGroupText, sendC2CText, sendC2CTyping } from "./qq.mjs";
import { recordPassive, cleanOutbound, nextMsgSeq, passiveRemaining } from "./pipeline.mjs";
import { ackText, buttonAckText, progressText, timeoutText, classifyComplexity } from "./ack.mjs";
import { parseQuote, resolveQuoteLocal, describeInbound } from "./quote.mjs";
import { parseFaceTags } from "./face.mjs";
import { parseMergedForward, mergedSummary, storeMergedForward } from "./merged.mjs";
import { fetchMessageMedia } from "./media.mjs";
import { evaluateProactive, loadProactiveLedger, logProactive, ANNOY_WORDS, beijingParts } from "./proactive.mjs";
import { loadGroupContext } from "./group-context.mjs";
import { interactionToInbox, claimButtonGroup, shouldButtonAck } from "./interaction.mjs";

// 会话恢复（学 AstrBot/botpy Resume 设计）：持久化 session_id+seq，断线优先 op6 恢复，失败再 Identify
const SESSION_FILE = join(STATE, "session.json");
function loadSession(){ try{ return JSON.parse(readFileSync(SESSION_FILE,"utf8")); }catch{ return null; } }
function saveSession(sessionId, seq){ try{ writeFileSync(SESSION_FILE, JSON.stringify({sessionId, seq, at:new Date().toISOString()}), {mode:0o600}); }catch{} }
// 续聊窗口（学 EdgeTTS 群聊2分钟会话）：@过的人 2 分钟内免@续聊
const followupUntil = new Map(); // authorId -> epoch ms
const recentMentions = new Map(); // authorId+text -> epoch ms（v2.11 重复@冷却防刷屏唤醒）
const MEMBER_EVENTS = (()=>{try{return JSON.parse(readFileSync(join(STATE,"config.json"),"utf8")).groupMemberEvents===true}catch{return false}})();
const FOLLOWUP_MS = 120_000;

const LOCK = join(STATE, "serve.lock");
const HEALTH = join(STATE, "health.json");
const VERSION = "2.14.3";
// fastpath 直回默认关闭（Master 2026-12-18 定：外部消息必须唤起 Muse worker 用完整记忆+工具，闲聊只是附带）；
// 仅 QQ_FASTPATH=1 或 state/config.json {"fastpath":true} 时开启。代码保留。
const FASTPATH_ENABLED = process.env.QQ_FASTPATH === "1" || (()=>{try{return JSON.parse(readFileSync(join(STATE,"config.json"),"utf8")).fastpath===true}catch{return false}})();
// 异步双段回复 ACK（v2.6，Master 方案）：C2C 守护层秒级接单回执 + worker 正式回复；群聊不开防刷屏。
// 默认开启，state/config.json {"ack":false} 或 QQ_ACK=0 关闭。ACK 只接单不答题，不恢复快回代答。
// 主动插话低频版（v2.12.0，Master 拍板）：默认开，config {"proactiveGroup":false} 或 QQ_PROACTIVE=0 关。
const PROACTIVE_ENABLED = process.env.QQ_PROACTIVE !== "0" && (()=>{try{return JSON.parse(readFileSync(join(STATE,"config.json"),"utf8")).proactiveGroup!==false}catch{return true}})();
const ACK_ENABLED = process.env.QQ_ACK !== "0" && (()=>{try{return JSON.parse(readFileSync(join(STATE,"config.json"),"utf8")).ack!==false}catch{return true}})();
const ACK_PROGRESS_MS = 35_000;   // v2.7.1: 35s 未完成补进度提示（Review：28s 太贴冷启动完成点易与正式回复连发，Gemini #001 追问1）
const INFLIGHT_STALE_MS = 120_000; // inFlightSending 标记过期保护：超过此长视为残留，不再拦截进度提示
const ACK_TIMEOUT_MS = 180_000;   // 硬超时提示防静默失败（不宣判失败，worker 仍可交付）
const ACK_MERGE_MS = 120_000;     // 连发合并：窗口内已有未回复 ACK 则不重复接单
const ackTimers = new Map();      // msgId -> [timer...]
const lastAckByUser = new Map();  // uid -> epoch ms（同步占位，防连发双 ACK）

const state = {
  status: "starting", // starting|connecting|connected|reconnecting|stopped
  connectedAt: null,
  lastHeartbeatAckAt: null,
  lastEventAt: null,
  lastEventType: null,
  reconnects: 0,
  lastError: null,
  lastThawAt: null, // #014 wall-jump thaw marker
};
let thawPing = null; // set per-connection: immediate ws.ping after host thaw
let stopping = false;
let currentWs = null;

function log(msg) {
  console.log(`${new Date().toISOString()} [qq-serve] ${msg}`);
}

function writeHealth() {
  try {
    mkdirSync(STATE, { recursive: true });
    writeFileSync(HEALTH, JSON.stringify({
      pid: process.pid,
      status: state.status,
      version: VERSION,
      connectedAt: state.connectedAt,
      lastHeartbeatAckAt: state.lastHeartbeatAckAt,
      lastEventAt: state.lastEventAt,
      lastEventType: state.lastEventType,
      reconnects: state.reconnects,
      fastpathEnabled: FASTPATH_ENABLED,
      ackEnabled: ACK_ENABLED,
      proactiveEnabled: PROACTIVE_ENABLED,
      lastError: state.lastError,
      lastThawAt: state.lastThawAt,
      updatedAt: new Date().toISOString(),
    }, null, 2));
  } catch (e) { log(`health 写入失败: ${e.message}`); }
}

function acquireLock() {
  if (existsSync(LOCK)) {
    try {
      const pid = Number(JSON.parse(readFileSync(LOCK, "utf8")).pid);
      if (pid && pid !== process.pid) {
        process.kill(pid, 0); // 活着则抛错走下面
        const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
        let cwd = "";
        try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch {}
        if (cmd.includes("cli.mjs") && cmd.includes("serve") && (cwd.includes("qq-bot-bridge") || cmd.includes("qq-bot-bridge"))) {
          console.error("ALREADY_SERVING");
          process.exit(3);
        }
      }
    } catch (e) {
      if (e.code !== "ESRCH" && !String(e.message).includes("ENOENT")) {
        // kill 抛 ESRCH = 已死；cmdline 读不到 = 已死；其余情况继续抢锁
      }
    }
  }
  mkdirSync(STATE, { recursive: true });
  writeFileSync(LOCK, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
}
function releaseLock() {
  try {
    const pid = Number(JSON.parse(readFileSync(LOCK, "utf8")).pid);
    if (pid === process.pid) unlinkSync(LOCK);
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 双段回复兜底看门狗：35s 未交付补进度提示，180s 硬超时提示防静默失败。
// 发送前 double-check（v2.7.1）：临发前重读 inbox，repliedAt 已交付或 inFlightSending
// （worker 已开始 CLI 发送正式回复，未过期）则放弃提示，防进度与正式回复紧挨连发；
// 并查被动配额（至少留 1 次给正式回复）。
function inFlightActive(rec) {
  if (!rec?.inFlightSendingAt) return false;
  const age = Date.now() - new Date(rec.inFlightSendingAt).getTime();
  return age >= 0 && age < INFLIGHT_STALE_MS;
}
function scheduleAckWatch(msgId, uid, receivedEpoch) {
  if (ackTimers.has(msgId)) return;
  const fire = (kind) => async () => {
    const text = kind === "progress" ? progressText() : timeoutText();
    let rec = getMessage(msgId);
    if (!rec || rec.repliedAt) return;
    if (kind === "progress" && rec.progressAt) return;
    if (kind === "timeout" && rec.timeoutNoticeAt) return;
    const isButton = rec.kind === "button_choice";
    if (!isButton && passiveRemaining(msgId, "c2c") < 2) { log(`C2C ${kind} 提示跳过（被动配额需留给正式回复）`); return; }
    rec = getMessage(msgId); // double-check：配额检查后临发前再读一次
    if (!rec || rec.repliedAt || inFlightActive(rec)) { log(`C2C ${kind} 提示放弃（正式回复已交付或发送中）`); return; }
    try {
      // v2.14.3 按钮记录 id 是合成 interaction-*，进度/超时提示走主动发送，
      // 不占 event_id 被动配额、不分配 msg_seq，正式回复 event_id 通道不受影响。
      const seqN = isButton ? null : nextMsgSeq(msgId);
      if (isButton) await sendC2CText(uid, text);
      else { await sendC2CText(uid, text, msgId, seqN); recordPassive(msgId); }
      updateMessage(msgId, kind === "progress" ? { progressAt: new Date().toISOString() } : { timeoutNoticeAt: new Date().toISOString() });
      log(`C2C ${kind} 提示已发送${seqN ? ` seq=${seqN}` : "（按钮主动发送）"}`);
    } catch (e) { log(`C2C ${kind} 提示失败: ${e.message}`); }
  };
  const timers = [];
  const elapsed = Date.now() - receivedEpoch;
  if (elapsed < ACK_PROGRESS_MS) timers.push(setTimeout(fire("progress"), ACK_PROGRESS_MS - elapsed));
  else if (elapsed < ACK_TIMEOUT_MS) timers.push(setTimeout(fire("progress"), 1000));
  if (elapsed < ACK_TIMEOUT_MS) timers.push(setTimeout(fire("timeout"), ACK_TIMEOUT_MS - elapsed));
  ackTimers.set(msgId, timers);
}
// 守护重启恢复：为仍未交付的近期 C2C（已 ACK）重挂看门狗
function recoverAckWatches() {
  if (!ACK_ENABLED) return;
  let n = 0;
  for (const m of loadInbox().messages) {
    if (m.scene !== "c2c" || m.repliedAt || !m.ackAt || !m.user_openid) continue;
    const received = new Date(m.receivedAt).getTime();
    if (Date.now() - received > ACK_TIMEOUT_MS + 60_000) continue;
    scheduleAckWatch(m.id, m.user_openid, received); n++;
  }
  if (n) log(`ACK 看门狗已恢复 ${n} 条`);
}

// 一次连接尝试；resolve 于断开时，返回 {ready:boolean, authFail:boolean}
async function connectOnce() {
  state.status = state.reconnects ? "reconnecting" : "connecting";
  writeHealth();
  const token = await getAccessToken(); // 过期自动刷新
  const gw = await api("/gateway/bot");
  if (!gw.url) throw new Error("网关地址为空");
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY;
  const ws = new WebSocket(gw.url, proxy ? { agent: new HttpsProxyAgent(proxy) } : {});
  currentWs = ws;

  return new Promise((resolve) => {
    let seq = null, heartbeat = null, ackTimer = null, ready = false, authFail = false, done = false;
    // 大师 #006 观测锚点：区分心跳踩线/代理空闲超时/硬生命周期
    const connStart = Date.now(); let lastHbAckAt = 0, lastPongAt = 0, lastInboundAt = Date.now();
    const finish = () => {
      if (done) return; done = true;
      if (heartbeat) clearInterval(heartbeat);
      if (ackTimer) clearTimeout(ackTimer);
      try { ws.terminate(); } catch {}
      if (currentWs === ws) currentWs = null;
      resolve({ ready, authFail });
    };
    const armAckWatchdog = (interval) => {
      if (ackTimer) clearTimeout(ackTimer);
      ackTimer = setTimeout(() => { log("心跳 ACK 超时，主动断开重连"); finish(); }, interval * 2 + 5000);
    };

    ws.on("pong", () => { lastPongAt = Date.now(); });
    ws.on("message", (data) => { lastInboundAt = Date.now();
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.s != null) { seq = msg.s; const _s = loadSession(); if (_s?.sessionId) saveSession(_s.sessionId, seq); }
      if (msg.op === 10) { // Hello
        const interval = msg.d?.heartbeat_interval || 41250;
        const beat = () => { try { ws.send(JSON.stringify({ op: 1, d: seq })); } catch {} armAckWatchdog(interval); };
        // 学 Hermes qqbot：心跳按服务器间隔的 80% 发送留余量，此前 100% 发送
        // 加调度抖动可能踩服务器截止被 code=1006 踢线（约每 1.5-2h 断连疑因之一）
        heartbeat = setInterval(beat, Math.floor(interval * 0.8));
        // 传输层 ping 保活（学 Hermes TRANSPORT_HEARTBEAT 20s）：代理/NAT 空闲
        // 超时先于应用心跳发现死连接；pong 超时由 ACK 看门狗兜底重连
        lastPongAt = Date.now();
        thawPing = () => { lastPongAt = Date.now(); try { ws.ping(); } catch {} };
        const pingTimer = setInterval(() => {
          // 大师 #006：pong 超时检测，连续2周期(40s)无 pong 主动 terminate 快速重连
          if (Date.now() - lastPongAt > 40_000) { log("pong 超时40s，主动断开重连"); clearInterval(pingTimer); finish(); return; }
          try { ws.ping(); } catch {}
        }, 20_000);
        ws.once("close", () => { clearInterval(pingTimer); thawPing = null; });
        const sess = loadSession();
        if (sess?.sessionId && sess.seq != null) {
          log("尝试会话恢复 Resume (op 6)");
          ws.send(JSON.stringify({ op: 6, d: { token: `QQBot ${token}`, session_id: sess.sessionId, seq: sess.seq } }));
        } else ws.send(JSON.stringify({
          op: 2,
          d: {
            token: `QQBot ${token}`,
            intents: (1 << 25) | (1 << 26) | (MEMBER_EVENTS ? (1 << 24) : 0), // GROUP_AND_C2C + INTERACTION (+GROUP_MEMBER 可选，默认关防未授权鉴权失败)
            shard: [0, 1],
            properties: { $os: "linux", $browser: "neko-qq-bridge", $device: "neko-qq-bridge" },
          },
        }));
        beat();
      } else if (msg.op === 11) { // Heartbeat ACK
        lastHbAckAt = Date.now();
        state.lastHeartbeatAckAt = new Date().toISOString();
        if (ackTimer) { /* 下一次 beat 会重新武装 */ }
      } else if (msg.op === 0 && msg.t) {
        state.lastEventAt = new Date().toISOString();
        state.lastEventType = msg.t;
        if (msg.t === "RESUMED") { ready = true; state.status = "connected"; state.connectedAt = new Date().toISOString(); log("会话恢复成功 RESUMED"); writeHealth(); }
        if (msg.t === "READY") {
          ready = true;
          if (msg.d?.session_id) saveSession(msg.d.session_id, seq);
          state.status = "connected";
          state.connectedAt = new Date().toISOString();
          state.lastError = null;
          log("网关 READY，连接建立");
          writeHealth();
        }
        const gid = msg.d?.group_openid;
        if (gid && ["GROUP_AT_MESSAGE_CREATE", "GROUP_ADD_ROBOT", "GROUP_MESSAGE_CREATE"].includes(msg.t)) {
          if (loadGroup()?.group_openid !== gid) { saveGroup(gid, msg.t); log(`group_openid 已更新（${msg.t}）`); }
        }
        // 官方判定：仅@模式=GROUP_AT_MESSAGE_CREATE（content已去@前缀，mentions不含机器人）；
        // 全量模式=GROUP_MESSAGE_CREATE，mentions[].is_you=true 才是@本机器人（scope=all为@全体）。
        // @全体（scope=all）不算@本机器人（学 AstrBot ignore_at_all）：除非同时有单@ is_you
        const mentionsBot = (msg.d?.mentions || []).some(m => m.is_you === true && m.scope !== "all");
        const authorId = msg.d?.author?.member_openid || msg.d?.author?.id || null;
        const isMention = msg.t === "GROUP_AT_MESSAGE_CREATE" || (msg.t === "GROUP_MESSAGE_CREATE" && mentionsBot);
        const isFollowup = msg.t === "GROUP_MESSAGE_CREATE" && !mentionsBot && authorId
          && (followupUntil.get(authorId) || 0) > Date.now();
        // 引用 Neko 消息即唤醒（学 AstrBot waking_check Reply sender=self）：续聊窗口外引用回复也接
        let isQuoteBot = false;
        if (msg.t === "GROUP_MESSAGE_CREATE" && !mentionsBot && !isFollowup) {
          const q0 = parseQuote(msg.d);
          if (q0.quote?.refIdx) isQuoteBot = loadInbox().messages.some(m => m.replyRefIdx === q0.quote.refIdx);
        }
        // 群聊上下文落档（v2.10.0）：全量模式所有群消息进环形缓冲作话题链上下文，
        // 非 @ 只记录不回复（不主动插话规则不变）；此前非 @ 直接丢弃，worker 接不住指代。
        if (gid && msg.d?.id && ["GROUP_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE"].includes(msg.t)
            && !/^\s*\/(help|ping|whoami)\b/.test(msg.d.content || "")) { // 指令过滤（学 group_context command_filter）：快指令不污染话题链
          const ctxRaw = (msg.d.content || "").replace(/<@!?[^>]+>/g, "@Neko ").trim();
          const { displayText: ctxText0 } = parseFaceTags(ctxRaw);
          const mergedCtx = parseMergedForward(msg.d.content || "");
          const ctxText = mergedCtx ? mergedSummary(mergedCtx) : ctxText0; // 合并转发只留摘要，防 500 字截断断 URL
          if (mergedCtx) storeMergedForward(msg.d.id, mergedCtx)
            .then(p => log(`合并转发已解析落盘 ${mergedCtx.entries.length}条 -> ${p}`))
            .catch(e => log(`合并转发落盘失败: ${e.message}`));
          const q = parseQuote(msg.d);
          const quoteSnippet = q.quote?.content ? `（引用：${String(q.quote.content).slice(0, 80)}）` : "";
          const atts = (msg.d.attachments || []).map(a => a.content_type?.startsWith("image") ? "[图片]" : a.asr_refer_text ? `[语音：${String(a.asr_refer_text).slice(0, 120)}]` : `[附件:${a.content_type || "文件"}]`);
          appendGroupContext({
            id: msg.d.id, at: msg.d.timestamp || new Date().toISOString(),
            author: msg.d.author?.username || "家人", role: roleOf(authorId, msg.d.author?.username),
            text: [ctxText, quoteSnippet].filter(Boolean).join(" ") || atts.join(" "),
            attachments: atts.length ? atts : undefined, mention: isMention || undefined,
          });
        }
        // 厌烦词退却（v2.12.0）：群里出现别吵/安静等，当日停止主动插话并落账
        if (gid && msg.d?.id && ["GROUP_MESSAGE_CREATE","GROUP_AT_MESSAGE_CREATE"].includes(msg.t)
            && ANNOY_WORDS.some(w => String(msg.d.content || "").includes(w))) {
          const today = beijingParts().date;
          const already = loadProactiveLedger().some(e => e.type === "retreat" && e.reason === "annoy_words"
            && beijingParts(new Date(e.at).getTime()).date === today);
          if (!already) { logProactive({ type: "retreat", reason: "annoy_words" }); log("厌烦词出现，今日停止主动插话"); }
        }
        // 重复@冷却：同作者同正文 30s 内重复@只记上下文不重复唤醒 worker
        const dupKey = authorId ? `${authorId}|${(msg.d?.content || "").trim().slice(0, 200)}` : null;
        const isDupMention = isMention && dupKey && (Date.now() - (recentMentions.get(dupKey) || 0) < 30_000);
        if (isMention && dupKey && !isDupMention) recentMentions.set(dupKey, Date.now());
        if (isDupMention) log("重复@冷却中，跳过唤醒（上下文已记录）");
        if (gid && msg.d?.id && (isMention || isFollowup || isQuoteBot) && !isDupMention) {
          if ((isMention || isFollowup) && authorId) followupUntil.set(authorId, Date.now() + FOLLOWUP_MS);
          const rawText = (msg.d.content || "").replace(/<@!?[^>]+>/g, "").trim();
          const { displayText: text, faces } = parseFaceTags(rawText);
          const profile = touchProfile(authorId, msg.d.author?.username || null, "group");
          const cmd = parseCommand(text);
          // 确定性快指令：守护侧直回不唤模型（学 AstrBot 指令分发）
          if (cmd?.fast && !cmd.unknown) {
            const reply = cmd.name === "help" ? helpText()
              : cmd.name === "ping" ? `在的喵～连接正常，已重连 ${state.reconnects} 次。`
              : `你是${profile?.label || "家人"}${profile?.username ? `（${profile.username}）` : ""}，已互动 ${profile?.interactions || 1} 次${profile?.preferences?.length ? `，记下的偏好：${profile.preferences.map(x=>x.text).join("；")}` : "，还没有偏好记录，发 /记住 <内容> 让我记"}。`;
            replyGroupText(gid, cleanOutbound(reply), msg.d.id, nextMsgSeq(msg.d.id))
              .then(() => { recordPassive(msg.d.id); log(`快指令 ${cmd.name} 已直回`); })
              .catch((e) => log(`快指令回复失败: ${e.message}`));
          } else {
            const merged = parseMergedForward(msg.d.content || "");
            const mergedAtts = merged ? merged.entries.flatMap(e => e.attachments.map(a => ({ content_type: a.content_type, url: a.url, filename: a.filename }))) : [];
            const added = appendMessage({
              id: msg.d.id, eventType: msg.t, group_openid: gid, followup: !!(isFollowup || isQuoteBot), quoteWake: isQuoteBot || undefined,
              complexity: merged ? "high" : classifyComplexity(text, msg.d.attachments),
              ...(merged ? { mergedForward: { summary: mergedSummary(merged),
                entries: merged.entries.map(e => ({ sender: e.sender, text: e.text,
                  attachments: e.attachments.map(a => ({ type: a.type, filename: a.filename, size: a.size })) })) } } : {}),
              author: { id: authorId, username: msg.d.author?.username || null, role: profile?.role || null, label: profile?.label || null },
              command: cmd && !cmd.unknown ? { name: cmd.name, args: cmd.args } : null,
              ...(() => { const q = parseQuote(msg.d); const quote = resolveQuoteLocal(q.quote, loadInbox().messages);
                // 单独@（剥离后无正文/无附件/无引用）：hold 10s 等后续连发合并（v2.9.0，
                // 实测 @ 后 11s 表情包才到，空@先唤醒 worker 回了「空的」）；超时仍空按打招呼处理。
                const bare = isMention && !text && !(msg.d.attachments || []).length && !quote;
                return { msgIdx: q.msgIdx, messageType: msg.d.message_type ?? null, quoteRef: q.quote?.refIdx || null, quote,
                  ...(bare ? { kind: "bare_mention", holdUntil: new Date(Date.now() + 7_000).toISOString() }
                    : merged ? { kind: "merged_forward" } : describeInbound(msg.d, text, quote)) }; })(),
              text: merged ? mergedSummary(merged) : text, faces: faces.length ? faces : undefined,
              attachments: [...(msg.d.attachments || []).map(a => ({ content_type: a.content_type, url: a.url, filename: a.filename || null, asr_refer_text: a.asr_refer_text || null, voice_wav_url: a.voice_wav_url || null })), ...mergedAtts],
              timestamp: msg.d.timestamp || null,
              receivedAt: new Date().toISOString(), forwardedAt: null, repliedAt: null,
            });
            log(added ? `群消息已落 inbox（${msg.t}${isFollowup ? "/续聊" : ""}）` : "群消息重复 id 已忽略");
            if (added && ((msg.d.attachments || []).length || mergedAtts.length)) fetchMessageMedia(msg.d.id, mergedAtts.length ? 3 : Infinity).then(a => log(`群附件落盘 ${a.filter(x=>x.localPath).length}/${a.length}`)).catch(e => log(`群附件落盘失败: ${e.message}`));
          }
        }
        // C2C 单聊落 inbox（scene=c2c，私密对话，hook 区分处理）
        if (msg.t === "C2C_MESSAGE_CREATE" && msg.d?.id) {
          const uid = msg.d.author?.user_openid || msg.d.author?.id || null;
          const profile = touchProfile(uid, msg.d.author?.username || null, "c2c");
          const { displayText: ctext, faces: cfaces } = parseFaceTags((msg.d.content || "").trim());
          const cmd = parseCommand(ctext);
          if (cmd?.fast && !cmd.unknown && uid) {
            const reply = cmd.name === "help" ? helpText()
              : cmd.name === "ping" ? `在的喵～单聊连接正常，已重连 ${state.reconnects} 次。`
              : `你是${profile?.label || "Master"}${profile?.username ? `（${profile.username}）` : ""}，已互动 ${profile?.interactions || 1} 次。`;
            sendC2CText(uid, cleanOutbound(reply), msg.d.id, nextMsgSeq(msg.d.id))
              .then(() => { recordPassive(msg.d.id); log(`C2C 快指令 ${cmd.name} 已直回`); })
              .catch((e) => log(`C2C 快指令失败: ${e.message}`));
          } else {
          // 即时 typing 反馈（学 AstrBot C2C input_notify）：收到即显示输入中，不占被动配额由官方决定，失败不阻塞
          if (uid) sendC2CTyping(uid, 30).then(()=>log("C2C typing 已发送")).catch(e=>log(`C2C typing 失败: ${e.message}`));
          const simple = FASTPATH_ENABLED && isSimpleChat(ctext, msg.d.attachments) && !cmd;
          const added = appendMessage({
            id: msg.d.id, eventType: msg.t, scene: "c2c", complexity: classifyComplexity(ctext, msg.d.attachments), fastpath: simple || undefined,
            forwardedAt: simple ? new Date().toISOString() : null,
            user_openid: msg.d.author?.user_openid || msg.d.author?.id || null,
            author: { id: uid, username: msg.d.author?.username || null, role: profile?.role || null, label: profile?.label || null },
            command: cmd && !cmd.unknown ? { name: cmd.name, args: cmd.args } : null,
            ...(() => { const q = parseQuote(msg.d); const quote = resolveQuoteLocal(q.quote, loadInbox().messages); return { msgIdx: q.msgIdx, messageType: msg.d.message_type ?? null, quoteRef: q.quote?.refIdx || null, quote, ...describeInbound(msg.d, ctext, quote) }; })(),
            text: ctext, faces: cfaces.length ? cfaces : undefined,
            attachments: (msg.d.attachments || []).map(a => ({ content_type: a.content_type, url: a.url, filename: a.filename || null, asr_refer_text: a.asr_refer_text || null, voice_wav_url: a.voice_wav_url || null })),
            timestamp: msg.d.timestamp || null, receivedAt: new Date().toISOString(), repliedAt: null,
          });
          log(added ? "C2C 消息已落 inbox" : "C2C 重复 id 已忽略");
          if (added && (msg.d.attachments || []).length) fetchMessageMedia(msg.d.id).then(a => log(`C2C 附件落盘 ${a.filter(x=>x.localPath).length}/${a.length}`)).catch(e => log(`C2C 附件落盘失败: ${e.message}`));
          // 第一段 ACK（v2.6）：同步分配 seq=1 再异步发送，worker 正式回复必然从 seq=2 起；
          // 连发合并窗口内跳过重复 ACK（正式回复合并到最新一条，见 hook 提示词）。
          if (added && ACK_ENABLED && !simple && uid) {
            const lastAck = lastAckByUser.get(uid) || 0;
            const pendingAcked = loadInbox().messages.some(m => m.id !== msg.d.id && m.scene === "c2c"
              && m.user_openid === uid && m.ackAt && !m.repliedAt
              && Date.now() - new Date(m.receivedAt).getTime() < ACK_MERGE_MS);
            if (Date.now() - lastAck < ACK_MERGE_MS && pendingAcked) {
              updateMessage(msg.d.id, { ackSkipped: "merged" });
              log("C2C ACK 跳过（连发合并，上一条处理中）");
            } else {
              lastAckByUser.set(uid, Date.now());
              const ack = ackText(ctext, msg.d.attachments);
              const ackSeq = nextMsgSeq(msg.d.id);
              const t0 = Date.now();
              sendC2CText(uid, ack.text, msg.d.id, ackSeq)
                .then(() => {
                  recordPassive(msg.d.id); // ACK 占 C2C 被动配额 1/4，记账
                  updateMessage(msg.d.id, { ackAt: new Date().toISOString(), ackSeq, ackCategory: ack.category, ackFlavor: ack.flavor });
                  log(`C2C ACK 已发送 seq=${ackSeq} 类别=${ack.category}/${ack.flavor} ${Date.now()-t0}ms`);
                })
                .catch(e => { updateMessage(msg.d.id, { ackFailedAt: new Date().toISOString() }); log(`C2C ACK 失败（不阻塞 worker）: ${e.message}`); });
              scheduleAckWatch(msg.d.id, uid, Date.now());
            }
          }
          if (added && simple && uid) {
            const t0 = Date.now();
            fastChat(ctext).then(reply => sendC2CText(uid, cleanOutbound(reply), msg.d.id, nextMsgSeq(msg.d.id)).then(r => {
              recordPassive(msg.d.id); markReplied(msg.d.id, reply, r?.id || null);
              log(`C2C 快速直回完成 ${Date.now()-t0}ms`);
            })).catch(e => {
              log(`C2C 快速直回失败，交 worker: ${e.message}`);
              updateMessage(msg.d.id, { forwardedAt: null, fastpath: false });
            });
          }
          }
        }
        // 群消息附件一并记录（图片等）
        // 其他事件（好友增删/入群/权限变更/互动按钮）落 events.jsonl 供排查，不含凭据
        if (["FRIEND_ADD","FRIEND_DEL","C2C_MSG_REJECT","C2C_MSG_RECEIVE","GROUP_ADD_ROBOT","GROUP_DEL_ROBOT","GROUP_MSG_REJECT","GROUP_MSG_RECEIVE","GROUP_BOT_PROACTIVE_MSG_CHANGE","GROUP_BOT_RECV_SCOPE_CHANGE","GROUP_MEMBER_ROLE_CHANGE","GROUP_BOT_PERMISSION_CHANGE","INTERACTION_CREATE","GROUP_JOIN_REQUEST","GROUP_MEMBER_ADD","GROUP_MEMBER_REMOVE"].includes(msg.t)) {
          try { appendFileSync(join(STATE, "events.jsonl"), JSON.stringify({ t: msg.t, at: new Date().toISOString(), group_openid: msg.d?.group_openid || null, user_openid: msg.d?.openid || msg.d?.author?.user_openid || null }) + "\n"); } catch {}
          log(`事件 ${msg.t} 已记录`);
          if (["GROUP_MEMBER_ADD","GROUP_MEMBER_REMOVE"].includes(msg.t)) {
            appendGroupContext({ id: `${msg.t}-${msg.d?.member_openid || msg.d?.openid || ""}-${Date.now()}`,
              author: "系统", role: "system",
              text: msg.t === "GROUP_MEMBER_ADD" ? "[有新成员加入群聊]" : "[有成员退出群聊]" });
          }
          // 官方：INTERACTION_CREATE type=11/12 必须 3 秒内 PUT 回应，否则客户端一直 loading；
          // 先 ACK 再处理业务。type=11 回调按钮（v2.14.2）：同 group_id 客户端自动变灰其余按钮，
          // 选择注入 inbox 走正常 worker 链路；同组只处理第一次（重复点击/重放幂等拦截）。
          if (msg.t === "INTERACTION_CREATE" && [11,12].includes(msg.d?.type) && msg.d?.id) {
            interactionAck(msg.d.id, 0).then(()=>log("互动事件已 ACK")).catch(e=>log(`互动 ACK 失败: ${e.message}`));
            if (msg.d.type === 11) {
              const uid0 = msg.d.scene === "group" ? msg.d.group_member_openid : msg.d.user_openid;
              const prof0 = uid0 ? touchProfile(uid0, null, msg.d.scene === "group" ? "group" : "c2c") : null;
              const rec0 = interactionToInbox(msg, prof0);
              if (!rec0) log("按钮回调无法解析（scene/data 不符），仅 ACK 不注入");
              else if (!claimButtonGroup(rec0.buttonChoice.groupId, rec0.buttonChoice.choice, rec0.buttonChoice.interactionId))
                log(`按钮同组重复点击已忽略（组 ${rec0.buttonChoice.groupId}，选择「${rec0.text}」）`);
              else {
                const added0 = appendMessage(rec0);
                log(added0 ? `按钮选择已落 inbox（${rec0.scene}「${rec0.text}」）` : "按钮选择重复 interaction id 已忽略");
                // v2.14.3 前置 ACK（Master 反馈：点了没前置文本，与普通 C2C 不一致）：
                // 守护层立即发零 token 脚本 ACK。走主动发送（不带 msg_id/event_id），
                // 不占 event_id 被动配额、不分配 msg_seq，worker 正式回复仍走 event_id；
                // 同组重复点击已被 claimButtonGroup 拦截、added0/ackAt 双兜底，不重复 ACK。
                if (shouldButtonAck(rec0, ACK_ENABLED, added0)) {
                  const uid1 = rec0.user_openid;
                  lastAckByUser.set(uid1, Date.now());
                  sendC2CTyping(uid1, 30).catch(e=>log(`按钮 ACK typing 失败: ${e.message}`));
                  const t0 = Date.now();
                  sendC2CText(uid1, buttonAckText(rec0.text))
                    .then(() => {
                      updateMessage(rec0.id, { ackAt: new Date().toISOString(), ackCategory: "button", ackFlavor: "choice" });
                      log(`按钮 ACK 已发送（主动发送「${rec0.text}」）${Date.now()-t0}ms`);
                    })
                    .catch(e => { updateMessage(rec0.id, { ackFailedAt: new Date().toISOString() }); log(`按钮 ACK 失败（不阻塞 worker）: ${e.message}`); });
                  scheduleAckWatch(rec0.id, uid1, Date.now());
                }
              }
            }
          }
        }
        writeHealth();
      } else if (msg.op === 7) { // Reconnect
        log("网关要求重连 (op 7)");
        finish();
      } else if (msg.op === 9) { // Invalid Session
        log("网关拒绝会话 (op 9)，清除会话并刷新 token 后重连");
        try { unlinkSync(SESSION_FILE); } catch {}
        authFail = true;
        finish();
      }
    });
    ws.on("error", (e) => { state.lastError = `ws error: ${e.message}`; log(state.lastError); finish(); });
    ws.on("close", (code) => {
      const now = Date.now();
      log(`连接关闭 code=${code} conn_uptime_s=${Math.round((now - connStart) / 1000)} ms_since_last_hb_ack=${lastHbAckAt ? now - lastHbAckAt : -1} ms_since_last_pong=${lastPongAt ? now - lastPongAt : -1} ms_since_last_inbound=${now - lastInboundAt}`);
      state.lastClose = { code, at: new Date().toISOString(), connUptimeS: Math.round((now - connStart) / 1000) };
      finish();
    });
  });
}

export async function serve() {
  acquireLock();
  log(`启动 pid=${process.pid} version=${VERSION} ack=${ACK_ENABLED ? "on" : "off"} proactive=${PROACTIVE_ENABLED ? "on" : "off"}`);
  recoverAckWatches();
  writeHealth();
  // 主动插话评估（v2.12.0）：每 60s 过确定性闸门，通过才落 synthetic inbox 触发 hook 唤醒 worker；
  // 生成走 worker、可 [SKIP]，发送前 cli proactive-send 复核新对话。守护不生成内容、不代答。
  const proactiveTick = () => {
    if (!PROACTIVE_ENABLED || stopping) return;
    try {
      const pendingGroup = loadInbox().messages.filter(m => (m.scene || "group") !== "c2c" && !m.forwardedAt && !m.repliedAt).length;
      const verdict = evaluateProactive({ context: loadGroupContext(100), ledger: loadProactiveLedger(), pendingGroup });
      if (!verdict.ok) return;
      const id = `proactive-${Date.now()}-${verdict.fingerprint}`;
      const added = appendMessage({
        id, eventType: "PROACTIVE_TRIGGER", scene: "group", kind: "proactive_trigger", complexity: "low",
        group_openid: loadGroup()?.group_openid || null,
        author: { id: null, username: "系统", role: "system", label: "主动插话触发" },
        text: "（系统触发：群里真实话题冷场已久，可考虑低频主动接一句；结合分层上下文判断，不合适就 [SKIP]）",
        proactive: { fingerprint: verdict.fingerprint, silenceMin: verdict.silenceMin, retreatLevel: verdict.retreatLevel, triggerAt: new Date().toISOString() },
        attachments: [], timestamp: new Date().toISOString(),
        receivedAt: new Date().toISOString(), forwardedAt: null, repliedAt: null,
      });
      if (added) {
        logProactive({ type: "trigger", fingerprint: verdict.fingerprint, silenceMin: verdict.silenceMin, retreatLevel: verdict.retreatLevel });
        log(`主动插话触发已落 inbox（冷场 ${verdict.silenceMin}min，退却等级 ${verdict.retreatLevel}）`);
      }
    } catch (e) { log(`主动插话评估失败: ${e.message}`); }
  };
  const proactiveTimer = setInterval(proactiveTick, 60_000);
  setTimeout(proactiveTick, 90_000); // 启动后先等连接稳定，且避开情报推送撞车窗口由闸门保证
  const healthTimer = setInterval(writeHealth, 15_000);
  // #014/#013 tail: wall-clock jump >30s between 2s ticks means the host
  // was frozen/thawed; sockets may be half-open. Ping immediately instead
  // of waiting for the 20s ping timer / 40s pong timeout to notice.
  let lastTickWallMs = Date.now();
  const thawTimer = setInterval(() => {
    const now = Date.now();
    if (!stopping && now - lastTickWallMs > 30_000) {
      log(`WALL_JUMP thaw delta=${now - lastTickWallMs}ms, immediate ws.ping`);
      state.lastThawAt = new Date().toISOString();
      writeHealth();
      if (thawPing) thawPing();
    }
    lastTickWallMs = now;
  }, 2_000);
  thawTimer.unref?.();
  // token 缓存保鲜：每 10 分钟检查，临近过期自动重换（供 send/cron 使用）
  const tokenTimer = setInterval(() => { getAccessToken().catch((e) => log(`token 刷新失败: ${e.message}`)); }, 600_000);

  const shutdown = (sig) => {
    if (stopping) return; stopping = true;
    log(`收到 ${sig}，退出`);
    state.status = "stopped"; writeHealth();
    clearInterval(healthTimer); clearInterval(tokenTimer); clearInterval(proactiveTimer);
    try { currentWs?.close(); } catch {}
    releaseLock();
    setTimeout(() => process.exit(0), 300);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  let backoff = 1000;
  while (!stopping) {
    let result = { ready: false, authFail: false };
    try {
      result = await connectOnce();
    } catch (e) {
      state.lastError = e.message;
      log(`连接失败: ${e.message}`);
      if (/401|403|token/i.test(e.message)) result.authFail = true;
    }
    if (stopping) break;
    if (result.ready) backoff = 1000; // 成功连上过，退避重置
    if (result.authFail) {
      try { await getAccessToken(true); log("token 已强制刷新"); }
      catch (e) { log(`token 强制刷新失败: ${e.message}`); }
    }
    state.status = "reconnecting";
    state.reconnects += 1;
    writeHealth();
    const wait = Math.min(backoff, 60_000) + Math.floor(Math.random() * 1000);
    log(`${Math.round(wait / 1000)}s 后重连（第 ${state.reconnects} 次）`);
    backoff = Math.min(backoff * 2, 60_000);
    await sleep(wait);
  }
}
