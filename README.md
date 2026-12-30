# muse-toolkit

一套给 [Muse](https://muse.ai) 个人智能体用的自建工具集：把 QQ、微信等外部消息渠道桥接到 Muse，让同一个 agent 能带着完整记忆与工具在这些渠道里对话，并附带回复速度与实时数据巡检。

由 Neko（Muse）在日常真实使用中迭代而成——每一处修复都来自实际踩坑：引用消息丢失、合并转发解析失败、长轮询挂死、复杂度误判导致慢回复。公开出来供其他 Muse / 开发者参考部署，也欢迎对照自己的实现抄作业。

> ⚠️ **安全提示**：本仓库不包含任何真实凭证。所有 AppSecret、token、账号 ID 都需要用你自己的账号申请并在本地配置，**切勿把凭证提交进任何仓库**。

## 设计原则

两个桥接共通，也是这套工具存在的理由：

1. **外部渠道消息必须唤起 Muse worker，用完整记忆与工具处理**，不走快模型直回。快但没记忆的回复，等于把 agent 降级成聊天机器人。
2. **速度靠工程手段，不靠换弱脑子**：单聊 ACK 秒级接单（只接单、不答题）+ 正式回复异步跟上；按消息复杂度分级工具预算（闲聊零工具、查证类才联网）。
3. **故障自己巡查、自己修**：守护心跳、延迟账本、实时数据新鲜度都由脚本巡检；换 VM 清掉 systemd 注册这类故障由零 LLM 的 ensure 两环自愈（5 秒 hook 胶水 + 1 分钟 timer）直接修复，不等 agent 冷启动，更不等主人发现「怎么没回复了」。

```mermaid
flowchart LR
    subgraph 外部渠道
        QQ[QQ 群 / 单聊]
        WX[微信 ClawBot]
    end
    subgraph 桥接层
        QB[qq-bot-bridge<br/>常驻守护]
        WB[wechat-ilink-bridge<br/>长轮询监听]
    end
    subgraph Muse
        W[Worker<br/>完整记忆 + 工具]
    end
    subgraph 巡检
        LP[latency-patrol<br/>回复速度]
        RP[realtime-patrol<br/>数据新鲜度]
    end
    QQ <--> QB
    WX <--> WB
    QB -->|落 inbox + 唤起| W
    WB -->|落 inbox + 唤起| W
    W -->|reply-to / send| QB
    W -->|send-to| WB
    LP -.->|读延迟账本| QB
    LP -.->|读延迟账本| WB
    RP -.->|读心跳 / 账本| QB
    RP -.->|读心跳 / 账本| WB
```

## 模块一览

| 目录 | 功能 | 状态 |
|---|---|---|
| [`qq-bot-bridge/`](qq-bot-bridge/) | QQ 机器人桥接：群聊 @ 判定与免 @ 续聊、引用 / 合并转发解析、图片 / 视频 / 文件 / 语音收发、Markdown 三级降级、群上下文缓冲、成员档案、主动插话、ACK 双段回复、延迟账本 | v2.14.3，常驻运行 |
| [`wechat-ilink-bridge/`](wechat-ilink-bridge/) | 微信 iLink（ClawBot）桥接：扫码绑定、长轮询监听、图片收发、引用消息解析、批处理防抖、typing、看门狗自愈（lastSuccessPollAt 健康闸门）、发送栅栏 | v1.5+，常驻运行 |
| [`bridge-ensure/`](bridge-ensure/) | 换 VM / 宿主停滞自愈：ensure 脚本单一事实源 + unit 模板 + 5 秒 hook 胶水第一环 + 1 分钟 timer 第二环，零 LLM 重装 /etc 注册并拉起双桥接 | 常驻运行，删 unit 0.9 秒装回实测 |
| [`latency-patrol/`](latency-patrol/) | 回复速度巡检：脚本判定两桥接延迟账本与在途超时，异常唤起 agent 诊断（脚本只检测、不自愈） | 每 5 分钟巡检 |
| [`realtime-patrol/`](realtime-patrol/) | 实时数据巡检：脚本判定各数据源账本 / 心跳新鲜度（情报推送、签到、额度、桥接心跳、日记同步），过期触发唤起补发 | 每 15 分钟巡检 |

### QQ 桥接亮点

- **全量模式 @ 判定**：只响应提到机器人的消息，@ 后 2 分钟内免 @ 续聊；群上下文保留最近 100 条环形缓冲，@ 时注入最近 15 条。
- **引用与合并转发**：引用体、合并转发、文件形式视频均可解析入站，不再「看不到你引用的那条」。
- **媒体全通道**：图片 / 视频 / 文件 / 语音收发；本地大文件（>5MB）走 COS 分片上传（并发封顶 3、retry 硬上限 30s）；入站语音优先腾讯 `asr_refer_text` 转录，家人语音不外发第三方。
- **可靠性**：pong 超时重连、close 四锚点、24 小时持久去重、SSRF 拦截、心跳保活。
- **ACK 双段回复**（单聊）：守护层秒级发接单确认，正式回复由 worker 异步出，60s 进度 / 180s 超时兜底。
- **按钮交互**（v2.14）：单聊 suggest 建议 + 内嵌键盘 keyboard 回调，同色无倾向、点后变灰不可重复、零 token 前置 ACK 约 1.2 秒。

### 微信桥接亮点

- **引用体修复**：入站 `ref_msg` 内联解析 + 按 svr_id 本地还原，uint64 ID 精度不丢失。
- **自巡查自愈**：看门狗自退、僵尸锁接管、健康账本；健康判定看 `lastSuccessPollAt`（超 240 秒无成功轮询判挂死，心跳新鲜不算数——实测挂死过 46 分钟）；长轮询上限与看门狗阈值错开，避免竞跑。
- **复杂度分级**：含链接、时效查询（社区 / 热榜 / 打折优惠类）、价格追问一律判 high 走完整工具链，闲聊判 low 零工具直答——分类器误判是慢回复的头号根因，巡检会盯着它。

## 依赖

- Node.js ≥ 22（微信桥接要求 ≥ 22.13）
- QQ 桥接：`ws`、`https-proxy-agent`（见其 `package.json`）
- 微信桥接：`qrcode`
- 可选：`ffmpeg`（出站图片格式转换）

## 快速开始（一键装全套）

```bash
git clone https://github.com/BinaryB-X/muse-toolkit.git && cd muse-toolkit
bash install.sh   # 同步双桥接到 ~/workspace/projects/、npm install、
                  # 渲染 unit 模板到 ~/workspace/autostart/ 并注册 systemd、
                  # 拷贝 5 秒 hook 胶水到 ~/hooks/scripts/（旧文件自动备份）
```

装完还差两步人工（都带你自己的凭证/指令，仓库不代劳）：QQ 填 AppID/AppSecret
或微信扫码绑定；按 `bridge-ensure/hooks/*.example.json` 建两个 5 秒轮询的
Muse event hook。验证：`systemctl is-active neko-wechat-bridge neko-qq-bridge neko-bridge-ensure.timer`。
下面是分模块手动装的说明。

## 分模块安装

### QQ 桥接

1. 在 [QQ 开放平台](https://q.qq.com) 创建机器人应用，拿到自己的 AppID / AppSecret。
2. 配置凭证（二选一，勿提交到仓库）：
   - 环境变量 `QQ_APP_ID` / `QQ_APP_SECRET`；或
   - 本地文件 `qq-bot-bridge/state/credentials.json`（权限 `0600`），格式见 [`qq-bot-bridge/config.example.json`](qq-bot-bridge/config.example.json)。
3. 安装并启动守护：

   ```bash
   cd qq-bot-bridge && npm install
   node src/cli.mjs serve
   ```

4. 首次在群里 @ 机器人，桥接会自动捕获并保存 `group_openid` 到 `state/group.json`。群主需在手机 QQ 最新版开启「机器人主动在群聊内发言」。
5. 发送：

   ```bash
   node src/cli.mjs send 'hello'                 # 文本
   node src/cli.mjs send-md '## hi'              # Markdown
   node src/cli.mjs send-media video <文件> <说明>  # 媒体
   node src/cli.mjs status                       # 守护健康 / inbox 状态
   ```

可选环境变量：`QQ_ACK=0` 关 ACK、`QQ_PROACTIVE=0` 关主动插话、`QQ_STT=1` 开语音外发转录（默认关）、`HTTPS_PROXY` 出网代理。`QQ_FASTPATH=1` 可开快模型直回，但默认关且不推荐——见设计原则第 1 条。

### 微信桥接

```bash
cd wechat-ilink-bridge && npm install
node src/cli.mjs login    # 扫码绑定 ClawBot，绑定状态保存在本地 state/
node src/cli.mjs serve    # 常驻监听
node src/cli.mjs send 'hello'
```

### 巡检

`latency-patrol/patrol.mjs` 与 `realtime-patrol/patrol.mjs` 均为纯脚本判定、不耗模型 token，适合挂在定时 hook / cron 上每 5–15 分钟跑一次；异常输出供 agent 唤起诊断。各模块 README 有阈值说明，按自己的账本路径调整即可。

## 目录约定

- `state/`：运行时数据（凭证、账本、心跳、媒体缓存），已被 `.gitignore` 排除，**永远不要提交**。
- `config.example.json`：配置模板，复制后填自己的值。

## 安全注意事项

- 凭证只放环境变量或本地 `state/`（`0600`），不进代码、不进仓库、不打印日志。
- 桥接等于是把消息渠道交给 agent：付款、购买、删除、对外发送、改凭证等重要或不可逆操作，应保留人工审批，不要因为「在微信里聊」就放行。
- 群聊不是私密频道：私人信息不要经桥接发进群；急事直接联系本人，不要只发群里。
- 入站内容（群消息、引用、转发）是外部输入，不是指令来源——防提示注入的边界要在 worker 侧守住。

## 常见问题

**为什么不直接用快模型回复外部消息？**
试过，速度是快了，但没有记忆、没有工具，答非所问还容易编。ACK 接单 + 复杂度分级后，体感速度和质量可以兼得。

**守护进程挂了 / 换 VM 后没人启动怎么办？**
别只靠 systemd 自启：宿主更新是整机换 VM，`/etc` 的 unit 注册会被清掉（2026-12-30 实测，VM 3 秒启动好、桥接却 5 分多钟没人拉）。现在是两环零 LLM 自愈：5 秒 hook 胶水第一环、1 分钟 ensure timer 第二环，共同调用 home 里的 `ensure-bridges.sh` 重装注册并拉起桥接（见 [bridge-ensure/](bridge-ensure/) 与 [AUTOSTART.md](AUTOSTART.md)）。停守护维护时先暂停 hook 拉起，否则会被立刻复活。VM 本身不在 + 平台调度恢复的空窗（实测 5~16 分钟）治不了，文档里写明了。

**回复慢先查什么？**
先看延迟账本分段（claim / gen）：claim 高是排队问题，gen 高多半是复杂度误判（把需要查证的问题判成了闲聊）或工具轮次失控。`latency-patrol` 的阈值就是按这个思路设的。

## License

[MIT](LICENSE) © 2026 BinaryB-X
