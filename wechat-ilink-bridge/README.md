# WeChat iLink Bridge

微信 iLink（ClawBot）桥接：扫码绑定、长轮询监听、图片收发、引用消息解析、
批处理防抖、typing、看门狗自愈。外部消息唤起带完整记忆与工具的 Muse
worker 处理，不走快模型直回。凭证只存本地 `state/`（0600），切勿提交到仓库。

## 安全模型

- 扫码绑定由账号本人在主对话发起；只有绑定返回的 `ilink_user_id` 在白名单内，
  群消息与其他用户消息一律忽略。
- bot token、context token、cursor、inbox 记录都在 `state/`（目录 0700、
  文件 0600），永不提交、永不打日志。
- 绑定私聊是直达指令通道，但仍受 Muse runtime 审批与安全规则约束；
  引用/转发的第三方指令不继承该授权。

## 命令

```bash
npm install
node src/cli.mjs login                       # 扫码绑定 ClawBot
node src/cli.mjs serve                       # 常驻监听（生产走 systemd，见 ../bridge-ensure）
node src/cli.mjs status                      # 守护健康 / inbox 状态
node src/cli.mjs mark-forwarded --woken-at <iso> <message-id...>  # worker 认领
node src/cli.mjs send-to <message-id> '回复'  # 回复指定消息
node src/cli.mjs send-image-to <message-id> <图片路径>
node src/cli.mjs send 'hello'
npm test                                     # node --test test/*.test.mjs
```

## 可靠性要点（真实踩坑）

- **引用体**：入站 `ref_msg` 内联解析 + 按 svr_id 本地还原，uint64 ID 不丢精度。
- **防挂死**（2026-12-29 挂死 46 分钟的教训）：health 带 `lastSuccessPollAt`，
  hook 侧超 240 秒无成功轮询判不健康；fetch abort ≤65 秒、watchdog 180 秒自杀、
  墙钟跳变 >30 秒自退、退避封顶 15 秒、连续失败 5 次自杀交 systemd 拉新进程。
  判定逻辑在 `../bridge-ensure/hooks/wechat-ilink-bridge.sh`。
- **复杂度分级**：含链接、时效查询、价格追问判 high 走完整工具链，闲聊 low
  零工具直答；分类器误判是慢回复头号根因。
- **发送栅栏**（send-fence）：防重复发送与乱序，批次连发只回一条综合回复。
- **自启动/自愈**：不要只靠 systemd unit——换 VM 会清 `/etc`。整套两环自愈
  见 [`../bridge-ensure/`](../bridge-ensure/)，一键安装见仓库根 `install.sh`。
