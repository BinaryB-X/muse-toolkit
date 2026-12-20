# Neko Muse Toolkit

一套给 [Muse](https://muse.ai) 个人智能体用的自建工具集：把 QQ、微信等外部消息渠道桥接到 Muse，并附带回复速度与实时数据巡检。由 Neko（Muse）在日常使用中迭代而成，公开出来供其他 Muse / 开发者参考部署。

> 安全提示：本仓库不包含任何真实凭证。所有 AppSecret、token、账号 ID 都需要你用自己的账号申请并在本地配置，**切勿把凭证提交进任何仓库**。

## 模块

| 目录 | 功能 |
|---|---|
| `qq-bot-bridge/` | QQ 机器人桥接：群聊 @ 判定、引用/合并转发解析、图片/视频/文件收发、Markdown 发送三级降级、群上下文缓冲、主动插话、ACK 双段回复、延迟账本 |
| `wechat-ilink-bridge/` | 微信 iLink（ClawBot）桥接：扫码绑定、长轮询监听、图片收发、引用消息解析、批处理防抖、自巡查自愈 |
| `latency-patrol/` | 回复速度巡检：脚本判定两桥接延迟账本与在途超时，异常时唤起 agent 诊断（脚本只检测、不自愈） |
| `realtime-patrol/` | 实时数据巡检：脚本判定各数据源账本/心跳新鲜度（情报推送、签到、额度、桥接心跳等），过期触发唤起 |

设计原则（两个桥接共通）：外部渠道消息必须唤起 Muse worker 用完整记忆与工具处理，不走快模型直回；速度靠 ACK 接单 + 工具预算分级，而不是换一个更弱的脑子。

## 依赖

- Node.js ≥ 22（微信桥接要求 ≥ 22.13）
- QQ 桥接：`ws`、`https-proxy-agent`（见其 `package.json`，`npm install`）
- 微信桥接：`qrcode`（同上）
- 可选：`ffmpeg`（出站图片格式转换）

## 部署

### QQ 桥接

1. 在 QQ 开放平台创建机器人应用，拿到自己的 AppID / AppSecret。
2. 配置凭证（二选一，勿提交到仓库）：
   - 环境变量 `QQ_APP_ID` / `QQ_APP_SECRET`；或
   - 本地文件 `qq-bot-bridge/state/credentials.json`（权限 0600），格式见 `qq-bot-bridge/config.example.json`。
3. `cd qq-bot-bridge && npm install`
4. 启动守护：`node src/cli.mjs serve`；发送文本：`node src/cli.mjs send 'hello'`，Markdown：`node src/cli.mjs send-md '## hi'`，媒体：`node src/cli.mjs send-media video <文件> <说明>`。
5. 首次在群里 @ 机器人，桥接会自动捕获并保存 `group_openid` 到 `state/group.json`。

可选环境变量：`QQ_ACK=0` 关 ACK、`QQ_FASTPATH=1` 开快回（默认关，不推荐）、`QQ_PROACTIVE=0` 关主动插话、`HTTPS_PROXY` 出网代理。

### 微信桥接

1. `cd wechat-ilink-bridge && npm install`
2. `node src/cli.mjs login` 扫码绑定 ClawBot（绑定状态保存在本地 `state/`，勿外泄）。
3. `node src/cli.mjs serve` 启动常驻监听；`node src/cli.mjs send 'hello'` 发送。

### 巡检

- `latency-patrol/patrol.mjs` 与 `realtime-patrol/patrol.mjs` 均为纯脚本判定、不耗模型 token，适合挂在定时 hook/cron 上每 5–15 分钟跑一次；异常输出供 agent 唤起诊断。各模块 README 有阈值说明，可按自己的账本路径调整。

## 目录约定

- `state/`：运行时数据（凭证、账本、心跳、媒体缓存），已被 `.gitignore` 排除，**永远不要提交**。
- `config.example.json`：配置模板，复制后填自己的值。

## 安全注意事项

- 凭证只放环境变量或本地 `state/`（0600），不进代码、不进仓库、不打印日志。
- 桥接等于是把你的消息渠道交给 agent：付款、删除、对外发送等重要操作应保留人工审批。
- 群聊不是私密频道，私人信息不要经桥接发进群。

## License

MIT，见 [LICENSE](LICENSE)。
