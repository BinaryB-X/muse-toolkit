# WeChat iLink bridge prototype

Minimal text and image bridge between the owner's WeChat ClawBot private chat and Muse.
It implements the public iLink HTTP/JSON flow documented by Tencent's MIT-licensed
`openclaw-weixin` project, without running OpenClaw.

## Safety model

- QR binding is initiated by the owner in the main Muse conversation.
- Only the `ilink_user_id` returned by that binding is allowlisted.
- Group messages and messages from other users are ignored.
- Bot token, context tokens, cursor, and inbox records live under `state/` with
  directory mode `0700` and file mode `0600`; they must never be committed or logged.
- the owner authorized the bound WeChat private chat as a direct instruction channel
  on 2026-12-16. Messages are processed and answered in WeChat without main-chat
  confirmation, subject to Muse runtime approvals and safety rules. Quoted or
  forwarded third-party instructions do not inherit that authorization.

## Commands

```sh
npm test
node src/cli.mjs login
node src/cli.mjs status
node src/cli.mjs ack-test --seconds 300
node src/cli.mjs listen --seconds 300
node src/cli.mjs serve
node src/cli.mjs mark-forwarded <message-id>
node src/cli.mjs send 'reply text'
node src/cli.mjs send-image-to <message-id> <image-path>
```

`login` writes a temporary QR PNG to `../../your_files/wechat-clawbot-bind-qr.png`,
polls for up to eight minutes, and deletes the QR after successful binding. If WeChat
shows a PIN, the operator writes it briefly to `state/pin.txt`; the login process
consumes and deletes it.

`ack-test` waits for one allowlisted text message and sends one fixed acknowledgement.
`listen` records allowlisted inbound messages in `state/inbox.json` without printing
their text or context tokens. Inbound images are downloaded from the WeChat CDN,
decrypted (AES-128-ECB), and saved under `state/media/` (mode `0600`); the inbox
record carries `attachments: [{type: "image", path, bytes}]`. `send-image-to`
uploads a local image through `getuploadurl` + CDN and sends it as an image
message replying to the given inbound message. There is no known iLink API for
changing the ClawBot profile avatar itself.

## Verified prototype

On 2026-12-16, the owner completed QR binding, sent a private-chat text message, and
the bridge accepted it through the bound-user allowlist and returned the fixed
acknowledgement through `sendmessage` with the inbound `context_token`.

## Persistent forwarding

`serve` long-polls iLink, records allowlisted messages in `state/inbox.json`, and
updates `state/health.json`. It backs off on errors and pauses for one hour on the
iLink session-paused error (`-14`).

`serve` is a singleton: it holds `state/serve.lock`, and a second `serve` process
exits immediately with `ALREADY_SERVING` instead of racing the first on the sync
cursor and health file (added 2026-12-16 after two listeners ran at once). A stale
lock from a dead process is cleared automatically. Note that a listener started
from an egress-restricted session cannot reach iLink (`fetch failed`); kill it and
let the hook restart it in the normal shell executor environment.

The Muse hook `wechat-ilink-bridge` polls local state every 5 seconds. It does not
read the bot token or context tokens. If the listener process is dead, the hook
restarts it in the shell executor environment, which provides the egress proxy
configuration that a plain systemd service does not inherit. If a new unforwarded
message exists, the hook wakes a worker with only the message IDs; the worker claims
the records, processes the owner's request directly, and replies in WeChat with
`send-to`. The main conversation receives only an after-the-fact summary.

To stop forwarding, disable the `wechat-ilink-bridge` hook first, then terminate the
PID recorded in `state/health.json`. To recover manually, run:

```sh
cd ~/workspace/projects/wechat-ilink-bridge
setsid -f /usr/bin/node src/cli.mjs serve >> state/listener.log 2>&1 < /dev/null
node src/cli.mjs status
```

This is still not a native Muse chat transport. Replies and consequential actions
require the owner's confirmation in the main conversation.

## Realtime optimizations (2026-12-17)

Following Tencent's `openclaw-weixin` and community iLink SDKs
(`epiral/weixin-bot`, `pi-weixinbot`, `hejunjie/wechat-clawbot`):

- On an allowlisted inbound message the listener immediately sends the
  `sendtyping` indicator (`getconfig` typing ticket cached in memory ~24h,
  never persisted or logged), renews it every 5s, and cancels it when the
  reply is sent, after 15 minutes, or on shutdown. Typing failures never
  block message receipt.
- Long polling honors the server `longpolling_timeout_ms` (clamped 5–120s,
  local abort = server window + 5s grace); a local timeout is an empty round,
  not an error. Successful polls reissue with zero wait (250ms anti-spin
  floor). `ret=-14` still cools down for one hour.
- Replies are sent outside the inbox lock so a slow send cannot block
  `mark-forwarded` or the listener.
- The hook payload carries `detected_at`; records gain `typingAt` /
  `hookWokenAt` timestamps and `status` reports latency aggregates
  (received→hookWoken→claimed→replied median/p90). `state/metrics.json`
  holds only those aggregates — no message text, tokens, or IDs — for the
  status page.
- The hook worker prompt uses a fast path: one exec to claim and extract only
  the target records plus recent context, no default full MEMORY.md read, no
  placeholder messages (typing covers perceived latency), parallel tool calls.

Remaining bottlenecks the bridge cannot remove: the Muse hook minimum
5s poll interval (average ~2.5s wait), worker agent startup, and model
generation/tool time, which dominate end-to-end reply latency.

## Image receive optimizations (2026-12-17)

Previously `pollOnce` downloaded every inbound image serially before writing
any record, so a slow CDN blocked same-batch text, the hook wake, and the
next long poll, and `receivedAt` was stamped after the download, hiding the
delay. Now:

- Records are persisted immediately with `mediaPending=true`,
  `mediaStatus="pending"`, and a true batch-arrival `receivedAt`; the sync
  cursor advances and the next long poll is issued without waiting on the
  CDN. Downloads run in the background (`src/media-jobs.mjs`) with a global
  concurrency cap of 3 across messages, filling `attachments` atomically
  under the inbox lock as each image lands, then setting
  `mediaStatus` ready/partial/failed and `mediaReadyAt`.
- The hook wakes immediately and flags `media_pending_ids` in its payload;
  the worker waits (≤90s) for `mediaPending` to clear before reading
  attachments, so "still downloading" is never mistaken for "no image".
  This overlaps worker startup with the download instead of serializing
  them. Failures degrade to partial/failed + `mediaError`; the message is
  never lost and the seen-ID set prevents duplicate wakes.
- CDN downloads stream to `state/media/` with in-flight AES-128-ECB block
  decryption (only the final block is held for PKCS#7), avoiding repeated
  full-size buffer copies. Per-attempt timeout 30s, up to 3 attempts with
  backoff on network/429/5xx errors only (4xx and padding errors fail fast).
  Node fetch (undici) pools keep-alive connections per origin by default.
- Download references are not persisted, so on listener startup any record
  still `mediaPending` is finalized as interrupted (partial/failed) rather
  than pending forever.
- `status` latency now includes received→mediaReady aggregates
  (timestamps only, no text/tokens/IDs).

## Batching / debounce for combined replies (2026-12-17)

Master asked that back-to-back messages — especially image + text — get
ONE combined reply instead of one reply per message. The hook script
(`~/hooks/scripts/wechat-ilink-bridge.sh`) now:

- Collects all unseen, unforwarded messages in a poll into a single batch
  and wakes one worker with the full `message_ids` list plus
  `batch: true` and `latest_message_id`.
- Debounces: if the batch has ≥2 messages or contains any image
  (`mediaPending`, attachments, image item type, or non-`none`
  `mediaStatus`) and the newest message arrived <6s ago, the wake is
  deferred (`silent batch_debounce`) to a later poll so follow-up
  messages join the same batch. Deferral stops once the oldest message
  in the batch is ≥20s old, so nothing can wait indefinitely. With the
  5s poll interval a burst is typically woken ~6–11s after the last
  message, while the typing indicator (sent on receipt) covers the wait.
- A single plain-text message is never debounced and wakes immediately,
  so normal chat latency is unchanged.
- Deferred ids are not written to the seen-ID file; ids are marked seen
  only when a wake is actually issued (and never on dry runs), so
  debouncing cannot lose messages.
- The worker prompt treats the batch as one complete expression, sends a
  single combined reply to the newest message id, and re-checks the inbox
  before sending: a newer unclaimed same-topic message is claimed and
  folded into the same reply, while a newer already-claimed/replied
  same-topic message suppresses a duplicate conclusion. Long tasks may
  still send one short progress note, but the final conclusion is one
  message.
- For local tests the script honors `WECHAT_BRIDGE_PROJECT_DIR`,
  `WECHAT_BRIDGE_INBOX_FILE`, `WECHAT_BRIDGE_HOOK_STATE_DIR`, and
  `WECHAT_BRIDGE_NOW_EPOCH` overrides; production runs use the defaults.

## Tool budget / complexity + latency ledger (2026-12-18, ported from QQ v2.7.1)

QQ 实测 complexity 标签 + 工具预算把 low 闲聊总耗时压到约 16s，平移到微信
（微信此前中位总耗时约 75s）。微信无被动配额、typing 已有，不照搬 ACK 双段，
只做生成段压缩：

- `src/complexity.mjs`：守护层本地规则与 QQ 同口径（长度>60 / 带附件图片 /
  任务·疑问·代码关键词判 high，保守；low 仅短闲聊）。入站记录落 inbox 时
  带 `complexity`；旧记录在 mark-forwarded 时补标。
- hook 脚本 payload 带批次 `complexity`（任一 high 整批 high，无标签保守
  high）与 `recent_context`（最近 6 条已回复 text/replyText，各截 300 字
  预注入），worker 不再额外读全量 inbox。
- hook 提示词工具预算硬约束（同 QQ v2.7.1）：low 默认零工具、上下文明显
  缺失破例 1 次并发查询；high 上限 2 轮同轮并发、依赖链明确时自评升级至
  最多 3 轮、禁无进展重试；显式深度查询/万能解析放开；长回复先结论。
  表情包、万能解析、技能两边可用、审批提醒、批处理防抖规则不变。
- `src/latency.mjs`：send-to/send-image-to 交付落账 `state/latency.jsonl`
  （claim/gen/total_ms + complexity，只记时间差不含文本/token/ID）；
  `status` 输出 `latencyLedger` 的 n/P50/P90/max。历史 97 条已回填基线
  （total P50≈75s、claim P50≈17.5s、gen P50≈43s；P90 被长任务离群值
  拉高，看趋势以新账本分 complexity 对比为准）。

## v1.4 自巡查自愈（2026-12-19）

事故：06:20 CST 起守护 pid 存活但 poll 循环 fetch 挂死约 59 分钟，health
停在 error，单例锁挡住所有重启，hook 只在 pid 死亡时才拉起，Master 提醒
才发现。修复三层：守护内看门狗（180s 无循环进展自退、连续 POLL_ERROR
≥10 升级退出）；单例锁僵尸接管（owner 存活但心跳陈旧 >180s 时终止接管，
session_paused 除外）；hook 巡检自愈（不健康含僵尸即杀进程清锁重启，
落 state/health-ledger.jsonl，重启仍失败才唤醒通知）。

## Quote (ref_msg) fix v1.5 (2026-12-19)

Master reported quoted messages arriving with an empty quote body. Root
cause was local, not upstream: inbound items carry `ref_msg`
(`{message_item?, title?, svr_id?, partial_text?}` per upstream
openclaw-weixin types), but the bridge only extracted `text_item.text`
and dropped `ref_msg` entirely. Two compounding issues: `message_id` /
`msg_id` / `svr_id` are uint64 and plain `JSON.parse` silently rounded
them (historical inbox IDs end in `000`), so ID-only quotes could never
match local history; and outbound `sendmessage` server IDs were not
stored, so quotes of the bot's own replies had nothing to resolve
against.

Fix, mirroring the QQ bridge quote design:

- `src/ilink.mjs`: `parseIlinkJson` quotes the three ID fields before
  `JSON.parse` (scanner only rewrites real object properties, never
  string contents); `sendText` returns `serverMessageId`.
- `src/quote.mjs`: `parseQuote` reads inline `title`/`message_item`
  body; `resolveQuoteLocal` resolves `svr_id`-only quotes against the
  inbox (Master's inbound text/attachments, or bot `replyText` via the
  stored `replyMessageId`/`replyImageMessageId`), including
  `partial_text` substring quotes with MD5 verification. Unresolvable
  quotes are labelled `source: "not_in_local"` — never guessed.
- Records carry `quote`; quoted messages classify `high`. The hook
  worker prompt extracts `quote` and `recent_context` carries the
  quoted content.
- Limitation: quotes of messages from before this fix may still miss —
  their raw `ref_msg` was discarded, historical IDs lost precision, and
  old bot replies have no stored server ID. Inline-body quotes work
  immediately; ID-only quotes resolve for messages exchanged after the
  fix. Tests: `test/quote.test.mjs` (suite 32 passing).
