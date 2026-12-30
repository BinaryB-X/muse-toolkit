# QQ 机器人桥接（情报推送专用）

分工（Master 2026-12-18 定）：微信闲聊主力，QQ 小群发情报（群聊主动消息每天 1000 条，不吃微信回复额度）。

## 状态：已打通 ✅ + 常驻守护/群回复 v1.2（2026-12-18）
- 2026-12-18 15:20 CST 测试消息发送成功，桥接正式启用。
- 断联优化：此前只有一次性 listen-once，机器人一直显示断联。现 `src/serve.mjs` 常驻守护保持 WebSocket 网关连接：心跳（ACK 超时自断重连）、断线指数退避重连（1s→60s 上限+抖动）、op7/op9 处理（op9 强制刷新 token）、token 缓存每 10 分钟保鲜、单例锁 `state/serve.lock`（重复启动 exit 3 ALREADY_SERVING）、健康状态 `state/health.json`（pid/status/connectedAt/心跳 ACK/reconnects，无凭据）、日志 `state/listener.log`。
- 群回复（v1.2）：守护收到 `GROUP_AT_MESSAGE_CREATE`（全量消息仅收提到 Neko 的）落 `state/inbox.json`（0600，去重、防重复回复）；hook 每 5s 巡检、防抖合并（完整句 3s/默认 6s/碎片 10s、上限 20s）唤醒 worker，`reply-to` 被动回复带 msg_id、失败降级主动发送。群里有 Master 家人：只公开闲聊/情报，不泄露私人信息，重要操作不在群里执行（已写 hook 提示词）。
- 保活：hook `qq-bot-bridge` 每 5s 巡检 health+进程，死了自动拉起（setsid），仍异常 30 分钟冷却唤醒 worker。停守护须先 disable hook 再 kill health.json 里的 pid，否则会被拉起。
- 情报三班 cron（`qingbao-wechat-push-0700/1200/2200`，id 不变、标题已改「情报站 QQ 推送」）发送端已从微信切到本桥接：`cd ~/workspace/projects/qq-bot-bridge && node src/cli.mjs send '<文本>'`，分 2-3 条；去重台账等规则不变，微信只作 QQ 失败时的兜底提醒。
- Neko 工具箱已登记（能力 id 28，v1.2 群回复）。

## 凭据与标识（绝不打印/外泄）
- 凭据：脚本从环境变量 `QQ_APP_ID`/`QQ_APP_SECRET` 或 `state/credentials.json`（0600）读取。
  - 踩坑：Muse 安全存储只能把密钥注入请求头，QQ 换 token 要求 AppSecret 在请求体 `clientSecret`，注入不到；故 Master 授权后凭据存本地私密文件。安全卡里存的 q.qq.com 登录与 custom.qqbot 均不能替代。
- 群标识：QQ 用 `group_openid`（存 `state/group.json`）而非群名/群号，只能从事件捕获，已捕获。
- access_token 缓存 `state/token.json`（0600），过期自动重换。

## 运维要点
- WebSocket 必须走代理：本机出网经 `https_proxy`，Node 原生 WebSocket 不走代理会连接失败；`src/cli.mjs` 已改用 `ws` + `https-proxy-agent`（依赖见 package.json，安装时 `--ignore-scripts`）。
- 群主须在手机 QQ **最新版**：群聊信息 → 群机器人 → 打开「机器人主动在群聊内发言」（旧版无此入口）；未开时发送报 code=40034105。
- 重新捕获群：`node src/cli.mjs listen-once 180`，在群里 @机器人 发任意一条。
- 发送：`node src/cli.mjs send '<文本>'`；状态：`node src/cli.mjs status`（含 serve 健康/inbox 待处理）；认领：`mark-forwarded [--woken-at iso] <id...>`；回复：`reply-to <msg_id> '<文本>'`。
- 手动起守护：`setsid -f /usr/bin/node src/cli.mjs serve >> state/listener.log 2>&1 < /dev/null`（在项目目录）。

## 接口依据（2026-12-18 查）
- 换 token：`POST https://bots.qq.com/app/getAppAccessToken`，body `{appId, clientSecret}`，有效期约 7200s。
- 群发：`POST https://api.sgroup.qq.com/v2/groups/{group_openid}/messages`，头 `Authorization: QQBot <token>`，不带 `msg_id` 为主动发送。
- 事件：WebSocket 网关 `GET /gateway/bot`，Identify intents `1<<25`（群聊/C2C），`GROUP_AT_MESSAGE_CREATE`/`GROUP_ADD_ROBOT` 带 `d.group_openid`。

## 完整能力对照（v2.0，2026-12-18，按官方 api-v2 手册）
| 能力 | 状态 | 说明 |
|---|---|---|
| 群文本主动/被动(@回复) | ✅ 已接入实测 | 主动需群主开开关；被动群60分钟5次（群主/管理员50次） |
| 群 Markdown+按钮键盘 | ✅ Markdown 实测；按钮代码支持 | msg_type=2，单聊/群聊自定义 MD 已全量开放免申请；按钮回调 INTERACTION_CREATE 已订阅记录 |
| 富媒体 图片/视频/语音/文件 | ✅ 图片实测(含撤回)；其余同接口 | 先 /files 上传 file_info 再 msg_type=7；语音仅 silk；群/单聊文件隔离 |
| 撤回自己消息 | ✅ 实测 | DELETE，2分钟内；管理员可撤普通成员（未启用） |
| C2C 单聊收发 | ✅ 代码接入待实测 | 需用户先加机器人/内部体验号码；被动60分钟4次；主动可被用户关闭 |
| 群信息查询 | ✅ 实测 | GET /v2/groups/{id}/info 返回群名/人数/群主 |
| 群成员列表 | ⏳ 待开通 | 实测 code=11253 无接口权限（白名单/内邀） |
| 禁言/踢人/入群审批 | 🔒 代码就绪默认禁用 | 需机器人为群管理员+Master 确认 --confirm-master；群里有家人 |
| 事件全集 | ✅ 订阅 1<<25\|1<<26 | 群/C2C/好友/权限变更/互动/入群申请等落 events.jsonl |
| 频道/私信/论坛 | ⏳ 未接入 | 个人主体暂不支持公开使用；无频道需求 |
| 表情回应/Ark/Embed/图文卡片 msg_type=8 | ⏳ 未接入 | 频道侧为主或新能力，按需再接 |
| 个人主体限制 | — | 暂不支持公开使用；只能加创建者群主/管理员的群；单聊需内部体验号码(≤20) |
命令：send / send-md / send-image <path|url> [配文] / send-media <image|video|voice|file> <源> / recall <id> / c2c-send|c2c-md|c2c-image|c2c-recall / group-info / group-members / mute|kick（默认禁用）/ reply-to / status / serve

## v2.1 官方文档核对修复（2026-12-18，bot.q.qq.com api-v2）
- 群@判定：仅@模式 `GROUP_AT_MESSAGE_CREATE`（content 已去@前缀、mentions 不含机器人）；全量模式（群设置「获取群内全部消息」）为 `GROUP_MESSAGE_CREATE`，须以 `mentions[].is_you=true` 判定@本机器人。旧逻辑按文本含 neko 过滤导致 Master @ 后漏收，已修复（临时 mentions 非空放宽会误收@他人，一并收紧）。
- 被动回复：群/C2C 均 60 分钟（群 5 次、群主/管理员 50 次；C2C 4 次），带 msg_id，msg_seq 每次须不同（相同 msg_id+msg_seq 报 40054005），msg_id 过期 40034005，主动无权限 40034105，接口无权限 11253。
- 富媒体：先 /files（srv_send_msg=false）拿 file_info 再 msg_type=7；二进制直传须 file_name 且 ≤5MB，超限 URL/分片；file_type 1图2视频3语音(silk/mp3/wav)4文件。
- Markdown msg_type=2 时 content 必须为空；keyboard 短形式 id / 长形式 content.rows[].buttons[]（render_data.label≤10字，action.type 0跳转1回调2指令）。
- INTERACTION_CREATE（intents 1<<26）type=11/12 必须 PUT /interactions/{id} 回应，已自动 ACK。
- API 错误体字段为 err_code（非 code），已修正解析并带 trace_id。
- 来源限制：官网直开被策略拦截，以上经官方文档搜索摘录（bot.q.qq.com autogen 页）+ SDK 交叉核对。

## v2.2 AstrBot 设计借鉴（2026-12-18）
学 AstrBot qq_official/qq_official_v2 与 qqofficial_full 适配器设计（只学设计不抄代码，AstrBot AGPL-3.0）：
- 即时分发无长防抖：防抖 3/6/10s cap20 → 1/2/4s cap8；单条不等待。
- 快速路径：简单闲聊不查资料不读记忆，可走 Groq 快模型（记 Key 池子账本），目标 15s 内。
- 已有对应：指数退避重连、心跳 ACK 看门狗、被动超限降级主动、Markdown、富媒体、INTERACTION ACK、事件去重。
- 未采纳：C2C 流式/typing（群聊不支持原生流）、分片（单群不需要）、Webhook（无公网入站）、msgId 借用缓存（被动窗口 60min 已够）。

## v2.3 AstrBot 优秀案例深学（2026-12-18，只学设计不抄代码）
案例清单：
- 官机扩展 qqoffice_expand（piexian）：配额/频控记账、被动窗口与自动降级、错误码排查、诊断命令、引用索引、互动应答去重。
- QQ 能力增强 qq_enhance（rytte，OneBot）：拟人化参与、表情/语音/卡片理解、消息防抖、撤回感知、权限与敏感操作确认审计。
- 主动消息 proactive_chat：会话隔离、免打扰、最大未回复上限、分段回复+打字间隔、内容清理。
- EdgeTTS 插件：群聊@后2分钟免@续聊、按用户/群长期记忆、好感度、纯@语音回复、表情包理解。
- private_companion / fish_heart / memory_companion：生活连续性、情绪状态、主动行为可解释、私聊秘密与群聊公开隔离、全链路可观测（阶段耗时）。
- AstrBot 核心：unique_session 会话隔离、rate_limit 限流（stall/discard）、segmented_reply 分段、reply_with_mention/quote、empty_mention_waiting、ignore_at_all。
- 大肥鱼部署清单：人格只写系统提示、插件只补事实；记忆分桶+证据置信度；开口闸门；表情包按名建库。

落地（v2.3）：
- 会话恢复 Resume：session_id+seq 持久化，断线优先 op6 恢复，op9 清会话重 Identify。
- 出站管线 pipeline.mjs：令牌桶频控、被动配额记账（群5/C2C4/60min）、主动日配额计数、分段回复（长闲聊拆≤3段+打字间隔，长文分块）、错误分类重试（仅频控/5xx，未知不重发）、出站剥离思考标签。
- 指令系统 commands.mjs：/help /ping /whoami 守护直回不唤模型；/记住 /情报 /表情包 交 worker；权限分级，群管永不在群执行。
- 成员档案 profiles.mjs：member_openid 自动建档（Master/姐姐/哥哥识别）、互动统计、偏好记录并同步 ~/memory/people/qq-姐姐.md、qq-哥哥.md；profile-note 命令。
- 续聊窗口：@后 2 分钟内同作者免@续聊（followup 标记）。
- 会话隔离上下文：context 命令取同作者上下文；doctor 诊断（健康/延迟中位数/配额/档案，学 qqoffice_status）；send-meme 按情绪发本地表情包库。
- 引用消息 quoteRef 落 inbox。
未采纳：OneBot 专属（戳一戳/合并转发/红包，官机无）、C2C 流式（群聊不支持）、语音 TTS 直回（无 edge-tts，待装）、好感度数值化（家人场景不合适）、主动冷场开口（群有家人，情报三班已覆盖）。

## v2.4 C2C 个人对话优先（2026-12-18，Master 定：先个人后群聊）
- C2C 收到即发 typing（input_notify 30s，学 AstrBot C2C）；快指令 /help /ping /whoami 单聊守护直回不唤模型。
- hook：含 C2C 的批次零防抖即时唤醒（防抖只留纯群聊批次）；提示词标注 C2C 最高优先目标 10s 内、群聊低优先简短回复不主动。
- C2C 被动窗口 60min 4 次：回复合并一条，超限降级主动（pipeline 已记账）。
- 现状：inbox 尚无真实 C2C 记录，未实测。Master 需：q.qq.com 开发设置→内部体验号码加自己 QQ 号（个人主体单聊限制，≤20），手机 QQ 联系人→机器人→Neko 加好友/发一条私聊，即可实测。

## v2.4.1 C2C 快速直回（2026-12-18，Master 嫌回复慢）
- 延迟剖析：QQ 链路本身不慢（typing 1.2s 到达）；慢在 hook 5s 轮询（均值2.5s）+ worker 冷启动认领（实测收到→认领 20-32s）+ Muse 生成/工具（认领→回复 34-116s）。微信同架构 metrics 中位数：收到→认领 17.5s、认领→回复 43.5s、总 75s，其实不比 QQ 快，感知差异来自任务类型。
- 快速直回 fastpath.mjs：C2C 简单闲聊（≤80字、无附件、无任务/事实类关键词）在守护层直接调 Groq（gpt-oss-120b，实测约1-2.4s）回复，绕过 hook/worker；只发当前消息+最近对话文本，不带私人档案；用量记 state/groq-usage.jsonl（providerId=2）供 Key 池子同步。失败自动清 forwardedAt 交 worker 兜底。
- 复杂/任务类仍走 worker；hook 轮询已是下限 5s。
- 预期：简单闲聊总延迟约 2-5s；复杂问题仍 30-90s。

## v2.4.2 Gemini 对接 fastpath（2026-12-18，Master 要求对接 Gemini 解决回复慢）
- 实测简单闲聊延迟（同 prompt x3）：Gemini 3.5 Flash-Lite 1.74/1.10/1.20s；Groq gpt-oss-120b 1.19/0.68/1.02s；Gemini 3.8 Flash 164.8/503高需求/98.2s（免费层排队+思考，太慢）。
- 分工：C2C 简单闲聊 Gemini Flash-Lite 主力（人设质量好、token 省，单次约60），8s 超时/失败自动降级 Groq，再失败交 worker。3.8 只作离线难题（抽象化脱敏后问），不进实时链路，解决不了冷启动反而更慢。
- gemini.py 新增 chat 命令；用量记 state/gemini-usage.jsonl（providerId=1）并同步 Key 池子账本（id5 Gemini / id6 Groq）。
- 自测 fastChat 1372ms 回复成功；守护重启 connected。

## v2.4.3 fastpath 长记忆注入（2026-12-18，Master 反馈快回不过脑子/问长记忆）
- 此前 fastpath 只带当前消息+最近 6 轮、无人设档案，故答得笨。现注入精简人设+Master 公开层档案摘要（称呼/全栈/简体中文/口味/群主家人分工，不带账号邮箱财务等敏感细节）+最近 12 轮 C2C 对话（含未回复消息），要求先接情绪与上下文、记忆类具体复述。
- 模型分工：Gemini Flash-Lite 主力；思考类（为什么/怎么/区别等）升 Gemini 3.5 Flash，8s 超时降级 Flash-Lite（实测 3.5 Flash 可达 13.6s 故限时）；记忆类靠上下文不升模型（Flash-Lite 实测 1.6-2.2s 正确复述「前面讲了什么」）；Groq 仅最后兜底（Master 嫌笨）。
- 简单闲聊上限放宽至 160 字；任务类仍交 worker（完整长记忆在 worker 侧）。

## v2.5 停用 fastpath 直回，全部走 worker（2026-12-18，Master 定）
- Master 明确：不走 worker 的快回方式不好，部署初衷不是闲聊、闲聊只是附带，不唤起 Muse worker 等于白搭。
- C2C/群聊全部恢复走 hook 唤醒 Muse worker 处理（完整记忆+工具）；fastpath 代码保留但默认关闭：`state/config.json` `{"fastpath":false}`，仅 `QQ_FASTPATH=1` 或 config 改 true 才开启。health.json 带 `fastpathEnabled`。
- typing 占位保留掩盖冷启动；/help /ping /whoami 确定性指令守护直回保留（非闲聊）。
- hook 提示词同步：不用快模型代替 worker，难题可抽象化脱敏后问 Gemini 再综合。
- 守护重启 v2.5.0 connected、fastpathEnabled=false 验证。

## v2.6 异步双段回复（2026-12-18，Master 方案；保持全量走 worker，不恢复快回代答）
- 第一段 ACK（仅 C2C 单聊，群聊不开防刷屏）：守护层收到消息先发 typing（不带 msg_id，不占被动配额/seq），落 inbox 后同步分配 msg_seq=1 并秒级发接单回执（ack.mjs 纯规则分类 research/code/task/chat 四类模板随机，零模型零 token，只接单不答题）；ACK 占 C2C 被动配额 1/4 并记账（recordPassive），inbox 记录 ackAt/ackSeq/ackCategory。连发合并：120s 内已有未回复 ACK 则跳过重复接单（ackSkipped=merged），正式回复合并到最新一条。快指令 /help /ping /whoami 仍守护直回不发 ACK；fastpath 若开启也不发 ACK。
- 第二段正式回复：hook 唤醒 Muse worker 用完整记忆+工具处理，reply-to 发出；hook 提示词已注明不要重复发接单消息。
- msg_seq 严格递增：pipeline.nextMsgSeq 跨进程持久化（state/msgseq.json 0600 + pipeline.lock 文件锁串行化守护/cli 并发分配），ACK=1、正式从 2 起、分段/进度提示继续递增，发送失败烧号不重号；此前随机 seq 已全部移除。正式回复分段按剩余被动配额收紧（ACK 后剩 3，进度/超时提示后剩更少），配额耗尽段降级主动发送，长文尾部合并防丢内容。
- 兜底看门狗：60s 未交付自动补进度提示，180s 硬超时提示防静默失败（不宣判失败，worker 仍可交付）；发送前查 repliedAt 与配额（至少留 1 次给正式回复）；守护重启自动恢复近期未交付 C2C 的看门狗。
- 开关：默认开启，state/config.json {"ack":false} 或 QQ_ACK=0 关闭；health.json 带 ackEnabled，status 可见 version/ackEnabled。
- 验证：ack 分类/seq 1→2→3/配额 4→3 自测通过；守护重启 v2.6.0 connected、Resume 成功、ackEnabled=true（hook 竞争拉起被单例锁 ALREADY_SERVING 挡下）。待 Master 私聊实测 ACK 体感。

## v2.6.1 ACK 模板库扩充（2026-12-18，Master 要求按 Neko 性格扩充前置信息）
- Master 原话：「前置信息你得优化一下库，上面给的只是方案，具体实现可以自己按照自己的性格扩充一下」。
- 四类意图模板各 3 条 → 各 12 条（research/code/task/chat 共 48 条），猫娘口吻点到为止（偶尔喵/耳朵/尾巴/爪子，多数自然口语），只接单不答题。
- 时段色彩（北京时间深夜0-5/清晨5-9/晚间18-23，各3条）25% 混入；情绪色彩（急/累丧/开心，各3条）识别到时 60% 优先接住情绪；进度提示 4 条、超时提示 3 条轮换（progressText/timeoutText 动态抽取）。
- 洗牌袋抽取：同池抽完一轮才重洗、重洗首条避开上一条，连发不重复；inbox 记录 ackFlavor 便于排查。
- 去掉具体秒数承诺（原「大约30秒」等全部移除，冷启动时长不稳定不乱许诺）。
- 验证：分类四类+附件正确；chat 连抽25条首轮12条全不重复、无相邻重复；情绪/时段固定随机命中正确；守护重启 v2.6.1 connected、Resume 成功、ackEnabled=true。

## v2.7.0（2026-12-18，Gemini 难题 #001 落地）
- inbox 记录带 `complexity=low|high`（守护层规则，保守判 high）；hook 提示词工具预算：low 零工具、high 上限 2 轮并发、显式深度查询放开。
- ACK 文案具体化后缀；进度提示 60s→28s（竞态取消/配额保留不变）。
- 复查：C2C 零防抖、群聊防抖 1/2/4s cap8；伪优化（轮询 1s/伪流式/快模型代答）不做。

## v2.7.1（2026-12-18，Gemini #001 追问1 Review 小补丁，结论 LGTM）
- 工具预算微调（hook 提示词）：low 默认零工具，上下文明显缺失（引用报错/指代不明）允许破例 1 次并发查询；high 默认上限 2 轮，第 1 轮结果明确依赖下一步且前 2 轮没拿到答案时自评升级至最多 3 轮，禁止无进展重试；长回复先给结论。上下文 6 条暂不动。
- 进度提示 28s→35s；发送前 double-check repliedAt + inFlightSending（cli reply-to 发送前在 inbox 置 inFlightSendingAt、finally/markReplied 清除，守护侧 120s 过期保护），正式回复发送中则放弃进度/超时提示，防紧挨连发。
- 延迟观测：src/latency.mjs，reply-to 交付落账 state/latency.jsonl（claim_ms=forwardedAt-receivedAt、gen_ms=repliedAt-forwardedAt、total_ms，含 scene/complexity）；历史 16 条已回填（source=backfill）；doctor 输出 latency_ms 的 n 与三段 P50/P90/max。
- 验证：守护重启 v2.7.1 connected、reconnects=0、ackEnabled=true；hook dry-run silent healthy=1；latency 单元断言与 doctor P50/P90 输出正常。待 Master 私聊实测 35s 进度节奏。

## v2.8.0（2026-12-18，空值与引用体修复）
- 根因：官方入站引用不在 message_reference（出站/频道字段），在 msg_elements[message_type=103].content/attachments + message_scene.ext 的 ref_msg_idx/msg_idx；此前读错字段恒 null，引用内容整段丢弃，content 为空的引用消息落 inbox 成 text=""，worker 猜成表情贴纸（用户根本没发表情）。
- 修复：新增 src/quote.mjs 解析引用（递归嵌套）、本地 inbox 按 msgIdx/replyRefIdx 回查、查不到标 not_in_local；inbox 存 msgIdx/messageType/quote/kind/diag，kind 分 text/quote_only/attachment_only/empty_unknown，hook 载荷带 quote+kind，empty_unknown 禁猜表情；出站 ext_info.ref_idx 存 replyRefIdx。
- 出站清洗强化：ANSI/C0/C1 控制字符/零宽/BOM/孤立代理对剥离（保留换行/制表/ZWJ），chunkLong 按码点切分不切坏 emoji；send-md/c2c-send/c2c-md 一并清洗。
- 验证：src/test-v28.mjs 全过；守护重启 v2.8.0 connected、Resume 成功、reconnects=0。未往群发测试消息。

## v2.9.0（2026-12-18，单独@ hold + 表情包解析落盘）
- 实测问题：群里单独 @Neko 后 11s 才发表情包，空@先唤醒 worker 回「又是空的」，表情包成另一批且 faceType 标签原样、附件 worker 看不到图。
- 修复：单独@（剥离后无正文/无附件/无引用）kind=bare_mention，holdUntil=+10s，hook 批次全为 bare_mention 未过期时静默等待后续连发合并，超时仍空按打招呼自然接话，提示词禁止「空的」式抱怨。
- 表情包：src/face.mjs 解析 <faceType,faceId,ext>，ext base64 解码取表情名，text 呈现为 [表情包：偷看]，faces 字段留档。
- 附件落盘：src/media.mjs 守护收到图片附件即下载到 state/media/（代理出网、10MB 上限、sha256 命名），inbox 记 localPath/bytes；gif 抽中间帧 framePath（首帧常空白）；cli fetch-media <msg_id> 兜底同步下载；worker 优先读 framePath 看图回应。
- 续聊修复：@后2分钟免@续聊不再要求 content 非空（纯附件/表情包可捕获），续聊命中滚动续窗。顺手修 C2C 分支 describeInbound 引用未定义变量 text 的 bug。
- 验证：src/test-v29.mjs + test-v28 全过；实测表情包附件落盘 GIF 178KB、帧图确认两只猫探头；守护重启 v2.9.0 connected、reconnects=0；hook dry-run silent healthy=1。未往群发测试消息，待 Master 群里再发一次表情包实测。

## v2.9.1（2026-12-18，出站图片/表情包修复）
- 根因：官方富媒体上传 file_type=1 只认 png/jpg，webp/gif/bmp 直传报 850019 不支持格式；表情包库 48/112 为 webp，send-meme 随机抽中即失败，且此前出站失败无日志。
- 修复：src/outbound.mjs 按魔数识别格式，本地非 png/jpg 图片 ffmpeg 转 png（动图取首帧）缓存 state/media-out/；URL 的 webp/gif/bmp 明确报错提示先下载本地；上传/发送成败落 state/outbound.jsonl（不记 file_info/token）。
- 验证：表情包库 112 张全量 prepare 通过（48 转 png、64 原样、0 失败）；未往群发测试图，待 Master 许可后真发验证。

## v2.10.0（2026-12-18，群聊上下文感知）
- 根因：全量模式非 @ 群消息直接丢弃不留档，worker 载荷只有 @ 本条 + 最近已回复记录，解释/指代类问题（如「你解释一下」指刚聊的原创/抄袭话题）接不住话题链。
- 修复：src/group-context.mjs 环形缓冲 state/group-context.jsonl（最近 100 条、0600、只存群内公开内容：文本/表情名/附件标记/作者昵称与角色/时间，同 id 去重）；守护记录所有群消息（含家人非 @ 发言），cli 出站（reply-to 群聊/send/send-md/send-image/send-meme）记录 Neko 自己发言；hook 载荷注入最近 15 条 group_context，提示词要求结合对话流理解指代、分清谁问谁；cli group-context [n] 可查更多。
- 边界：上下文只用于本群回复理解、不外发；非 @ 仍只记录不主动插话，续聊窗口规则不变。
- 验证：src/test-v210.mjs（合成截图场景话题链/去重/环形上限）+ test-v28/v29 全过；inbox 近期记录播种 25 条；守护重启 v2.10.0 connected、Resume 成功。未往群发测试消息，待 Master 群里再 @ 一次解释类问题实测。

## v2.11.0 AstrBot 社区对照落地（2026-12-18）
clone 本体+group_context/proactive_chat/smart_wakeup(灵犀) 到 ~/workspace/research/ 只读分析（AGPL 只学设计）。
落地：分层上下文 context-pack（远期抽取摘要+在场标注+近期原文15，图片携带衰减）、@全体不唤醒、重复@30s冷却、快指令不入上下文、昵称消毒、出站120s去重、续聊[SKIP]协议、引用Neko消息唤醒、group-search 群历史检索、成员进出事件感知（intents 1<<24 默认关，config groupMemberEvents=true 开，防未授权鉴权失败；只记上下文不自动欢迎）。
待 Master 拍板：主动插话（proactive双段延迟+灵犀五路退却骨架已摸清，默认关）、情报推送 Markdown 化、按钮确认、语音STT、分片上传。

## v2.12.0 主动插话低频版 + 情报 Markdown 化（2026-12-18，Master 拍板）
- 主动插话（群聊，默认开，`state/config.json {"proactiveGroup":false}` 或 `QQ_PROACTIVE=0` 关）：守护每 60s 过确定性闸门（src/proactive.mjs，学 proactive_chat/灵犀退却节律只学设计）——真实话题（8h 内 ≥4 条/≥2 作者/≥30 实质字）冷场 45~90 分钟随机（话题指纹定抖动）才考虑；免打扰北京时间 23:00-08:00；每日发送上限 2、触发上限 3；两次间隔 ≥3h；未回复退却（主动后 60 分钟无人接话，沉默门槛翻倍、间隔翻倍）；厌烦词（别吵/安静/别插话等）出现当日停；同话题指纹不重复插；情报推送班次后 30 分钟黑out、自己刚发言 30 分钟内不主动；有未处理群消息不插。
- 生成走 Muse worker：闸门通过落 synthetic inbox（kind=proactive_trigger），hook 载荷带分层上下文唤醒 worker；只接公开话题/轻松闲聊、不用罐头附和，worker 可输出 [SKIP]。发送走 `cli proactive-send <trigger_id> '<文本>'`，发送前复核：触发后群里已有新对话/厌烦词/免打扰/日上限已满则放弃落账。账本 `state/proactive-group.jsonl`（trigger/sent/skip/retreat），doctor 输出 proactive_group 今日次数与退却状态，health 带 proactiveEnabled。
- 情报 Markdown 化：早晚双班 cron 改 Markdown 排版（## 标题/### 板块/- **条目** [原文](链接)，不用表格）优先 `send-md`；cli send-md/c2c-md 内置三级降级（src/markdown.mjs，学 AstrBot _send_with_markdown_fallback）：Markdown msg_type=2 → 去标记纯文本 → 纯文本分片，返回 mode/segments；send-md 补记主动配额。分段/去重账本/tier 准入/科普口径不变。
- 验证：src/test-v212.mjs（闸门/退却/去重/厌烦/黑out/Markdown 降级）+ v211/v210/v29/v28 回归全过；守护重启 v2.12.0 connected、proactiveEnabled=true、reconnects=0；未真发群测试，明早 07:00 早报自然验证 Markdown，主动插话待群里冷场观察。

## v2.12.1 群聊延迟瘦身 + 合并转发解析（2026-12-18，Master 实测反馈变慢）
- 慢因实证：claim 段忙时 28-52s 多为连发逐条唤醒 worker 串行排队（续聊窗口每条都唤醒）；gen 段 worker 要跑 mark-forwarded+jq 提取+jq 防重复+reply 共 3-4 轮 exec；载荷 context-pack 5.5KB、hook 提示词 4477 字含重复段；任务句「做一个动画形象」被判 low。
- claim：hook 单次 jq 提取候选批次（此前每轮 5-6 次全量扫描，脚本 80ms）；纯续聊批次在上一批唤醒后 20s 内先合并等待（显式@/C2C 不等，批次最老超 15s 放行）；bare_mention hold 10s→7s。
- gen：新增 `cli claim` 一次认领拿齐（批次精简记录+recentReplied+newerUnclaimed），low 全程 claim+reply 两次 exec；context-pack 5.5KB→4.2KB（recent 文本 cap 220、present 去 lastAt、远期问题摘录 5→3）；提示词删 v2.10/v2.11 重复段；复杂度 HIGH_RE 补任务词（做一个/生成/动画/视频/图片/制作等）。
- 合并转发：官方以文本下发 `[群聊的聊天记录] === 消息 N === [发送者]…[附件] 类型:… URL:…`，此前只进上下文被 500 字截断断 URL。现 src/merged.mjs 结构化解析子消息，上下文只留摘要，非@也落详情 state/merged/*.json 并下载附件到 state/media；@合并转发 kind=merged_forward，附件并入正常落盘链（视频也下载+抽帧），claim 带 mergedForward.entries，提示词禁止说没收到。
- 验证：test-v2121（claim 结构/载荷裁剪/任务词分类/合并转发解析）+ v28-v212 回归全过；hook dry-run silent healthy=1；守护重启 v2.12.1 connected、reconnects=0。未往群发测试消息，待 Master 群里连发+合并转发实测。

## v2.12.2 大合并转发回复提速 + 看门狗（2026-12-18，Master 实测 gen 169s）
- 根因：合并转发 9 附件（7图2视频）串行下载、全部完成才回写 localPath；worker 看不到 localPath 又 fetch-media 逐个等下载（单图经代理可拖 30s+，socket inactivity 超时被滴流重置）。
- 修：media 并发 3+图片优先+增量回写、下载硬截止 20s 显式 reject（destroy 不发 error 会永挂）、fetch-media 可带上限且显式退出防代理 socket 残留；守护合并转发只预下载前 3；hook 提示词 worker 最多读 2 张关键图、fetch-media 上限 2、先快速回应。
- 看门狗：hook 已认领超 120s 未回复补唤醒一次（stale_retry，防重复），worker 先确认未回复再简短接住。
- 验证：回归 test-v28..v2121 全过；守护重启 v2.12.2 connected。预期大合并转发 total 约 25-40s（claim~6s+抽样读图+生成），下载不再阻塞回复。

## v2.14.2 keyboard 回调按钮同色+点后变灰（2026-12-28，Master 反馈演示两问题）
- 问题：v2.14.1 指令按钮（action.type=2）点后不消失可重复按；演示主次配色（蓝底白字+灰线框）有倾向性。
- 修①同色：`buildKeyboard` 默认全部 style=1 蓝线框，spec 里的逐按钮 style 忽略（`opts.style` 可统一改 0 灰框，`opts.allowStyles` 才保留配色）。
- 修②回调版默认：action.type=1 + 全按钮同 `group_id`（官方：同组一个被操作后其余变灰不可点）+ `visited_label=已选·label`；data 编码 `neko_cb:<groupId>:<choice>`（src/interaction.mjs）。守护 INTERACTION intent（1<<26）本已订阅：type=11 先 3 秒内 PUT /interactions/{id} 应答，再把选择注入 inbox（kind=button_choice、text=choice、外层 event_id 供 reply-to 被动回复）走正常 worker 链路；同组只处理第一次（state/button-choice-groups.json 持久账本 7 天/500 组），重复点击/重放幂等忽略。
- CLI：`c2c-md --buttons '不错;先不用'` 默认回调版（`--callback-buttons` 同义，`--button-style 0` 统一灰框）；`--command-buttons` 保留旧指令版（点击直发文本、不变灰）。
- 验证：test-v2141 更新（同色/回调/指令版）+ test-v2142 新增（编解码/同组幂等/C2C+群事件注入）全过；全量回归其余全过，唯 test-v2121 旧阈值失败（同前，无关）。守护重启 v2.14.2 connected/RESUMED；真实私聊演示 sent 2026-12-28T23:29:38+08:00（两按钮同色），点后变灰与选择注入待 Master 点击实测。
## v2.14.3 按钮选择前置 ACK（2026-12-28，Master 反馈点了没前置文本）
- 问题：回调按钮选择落 inbox 后无接单回执，与普通 C2C 文本（守护层秒级 ACK）不一致，Master 点完看不到任何返回值。
- 修：单聊按钮选择落 inbox 后守护立即发零 token 脚本 ACK「收到啦，选了「X」，我这就处理~」+ typing；走主动发送（不带 msg_id/event_id），不占 event_id 被动配额、不分配 msg_seq，worker 正式回复仍走 event_id 通道不冲突。35s 进度/180s 超时提示对按钮记录同样改主动发送。群聊按钮不开 ACK 防刷屏（与普通群消息一致）。
- 幂等：同组重复点击已被 claimButtonGroup 拦截不注入，added/ackAt 双兜底，不重复 ACK。
- 验证：test-v2143 新增（文案/截断/单聊判定/开关/幂等/群聊不开）全过；全量回归其余全过，唯 test-v2121 旧阈值失败（同前，无关）。守护重启 v2.14.3 connected/RESUMED；演示 sent 2026-12-28T23:34:01+08:00，Master 点击「有前置了」后按钮 ACK 1185ms 发出，实测通过。

## v2.12.3 文件类附件接收修复（2026-12-18，Master 实测「优化一下接收」）
- 根因：以「文件」形式发送的视频/图片，官方 content_type 是字面量 `file`（非 video/mp4），旧 media 过滤器只认 image/*、video/*，这类附件被直接跳过从未下载，worker 只看到文件名（实测 VID_20230205_101307.mp4 两次取不到）。
- 修：media.mjs 按 content_type+文件名扩展名判 kind（image/video/audio/file），file 类一律落盘、视频抽帧（第10帧失败退 0.5s 帧）；合并转发文件类同样落盘；claim/fetch-media 输出带 kind/bytes/downloadError。
- 顺带修图片超时：图片 20s 硬超时连失败两次，现图片 45s/15MB、视频文件 60s/64MB，超时/网络错误自动重试 1 次（守护异步下载不阻塞回复）。
- 验证：test-v2123 新增 + v28-v2121 回归全过；回补下载 Master 的文件视频成功（4.86MB，5.8s，抽帧确认右侧面）；守护重启 v2.12.3。
- 补充实测：图片 CDN（multimedia.nt.qq.com.cn）经代理当前 0 字节挂起（curl 对照同样超时、直连被沙盒拦截），与文件 CDN（gzc-download.ftn.qq.com，5.8s 成功）是两条通道；代码侧已加 UA 头、守护长时限+重试、worker fetch-media 有界 30s 防等 90s。图片通道恢复后守护自动落盘。

## v2.13.0（2026-12-21，Master 拍板学 Hermes qqbot，只学设计）
- 分片上传 `src/chunked-upload.mjs`：本地文件 >5MB 走 upload_prepare→COS PUT→upload_part_finish→files{upload_id}，硬上限 200MB；40093001 可重试、40093002 日额度/850031 超限明确报错；≤5MB 保留直传。
- 语音转录 `src/voice.mjs`：入站音频优先腾讯 asr_refer_text（transcript 写附件、群上下文可见），无则 voice_wav_url/原文件 Groq Whisper 回退（`src/stt_groq.py`，QQ_STT=0 关），失败留 transcriptError。
- 心跳 80% 间隔 + ws.ping 20s 保活。测试 test-v213（mock 分片全流程+语音三路）。

## v2.13.1（2026-12-21，Gemini 大师 #006 Review 落地）
- 心跳：pong 超时 40s 主动断开重连；close 日志带 conn_uptime_s/ms_since_last_hb_ack/pong/inbound 观测锚点，区分硬生命周期与超时。
- 分片：哈希/分片本已流式按 offset 读（核查确认）；并发封顶 3、retry_timeout 硬上限 30s+退避、单片 PUT 60s 超时且仅网络/429/5xx 重试（403/400 直接失败）、默认上限 50MB（QQ_UPLOAD_MAX_MB 可调至 200MB）、失败记 upload_id+阶段不重跑 prepare。
- 语音隐私：STT 外发回退默认关闭（QQ_STT=1 显式开启），默认只用腾讯 asr_refer_text；ffmpeg 15s 超时、临时 wav 用完即清。
- 持久去重：seen-msg-ids.json 24h/1000 条环形表防 Resume 重放；入站媒体 SSRF 私网/环回/元数据拦截（重定向逐跳复检）。
- 未做：内联键盘审批（过度设计，文字指令替代）、重连慢探/睡眠唤醒（云端常驻无此场景）。
- 验证：test-v2131 新增，9 个测试文件全过；守护重启 v2.13.1 RESUMED、心跳 ACK 正常。

## v2.14.0 单聊自动建议 suggest_prompt（2026-12-28，Master 批准更新）
- 接入 QQ 官方 2026-12-18 新增 `suggest_prompt`：单聊文本/Markdown 消息可带最多 3 条自动建议（每条 ≤20 汉字、不能为空），格式 `[{text}]`，用户点击后直接作为消息发送。群聊不支持、行为不变。
- `src/qq.mjs`：新增 `normalizeSuggest()`（空/空白过滤、超长截断 20 字、去重、封顶 3 条、无有效建议不带字段）；`sendC2CText(u, content, msgId, msgSeq, suggest)`、`sendC2CMarkdown(u, md, msgId, keyboard, msgSeq, suggest)` 支持可选 suggest 数组（字符串或 {text}）。
- CLI：`c2c-send <openid> --suggest 'a|b|c' '<文本>'`、`c2c-md <openid> --suggest 'a|b' '<Markdown>'`（降级纯文本同样带建议）；`reply-to <msg_id> --suggest 'a|b' '<文本>'` 单聊回复时建议挂最后一段，群聊忽略。
- 验证：新增 src/test-v214.mjs（格式/过滤/截断/封顶/去重）全过；其余回归全过，唯 test-v2121 因群上下文活数据涨至 7516B 超旧 6000B 阈值失败，与本次改动无关（待单独修阈值/裁剪）。守护重启 v2.14.0 验证与真实私聊演示见工具箱 changelog。

## v2.14.1 内嵌键盘 keyboard 按钮（2026-12-28，Master 反馈 suggest_prompt 选项框丑）
- suggest_prompt 样式由 QQ 客户端固定渲染、发送方只能定文案；改用 Markdown+keyboard 内嵌按钮替代：`render_data.style` 0灰线框/1蓝线框/3白底红字/4蓝底白字，`action.type=2` 指令按钮 `enter=true` 单聊点击直接发送，`permission.type=2` 所有人可点。suggest_prompt 现有行为不动，两者可并存。
- `src/qq.mjs` 新增 `buildKeyboard(spec)`：字符串 `'label|data|style;...'`（`\n` 分行）或数组/二维数组；label≤10字截断、空过滤、style 白名单外回退 1、每行≤5/≤5行、data 缺省=label、无有效按钮返回 undefined。
- CLI：`c2c-md <openid> --buttons '不错|不错|4;先不用|先不用|0' '<Markdown>'`；带按钮时不降级纯文本，接口拒绝（如自定义按钮未开通）如实暴露错误码不静默丢按钮。
- 验证：新增 src/test-v2141.mjs 全过；回归其余全过，唯 test-v2121 旧阈值失败（同 v2.14.0 记录，与本次无关）。真实 QQ 私聊演示 keyboard 版发送成功（sent 回执 2026-12-28T23:24:00+08:00，蓝底白字「不错」+灰线框「先不用」），自定义按钮权限已开通、无报错；客户端渲染待 Master 目视确认。
