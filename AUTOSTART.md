# 桥接守护自启动规范（systemd）

QQ / 微信桥接守护是常驻进程，**必须注册到 Muse guest systemd 自启动队列**，不能只靠 hook 轮询拉起：宿主机停滞/重启后，hook 轮询恢复有空窗（实测约 12 分钟），systemd 在 guest 启动时即拉起守护，`Restart=on-failure` 还能在进程崩溃时秒级重启。hook 自愈保留为第二道防线，两者靠单例锁共存。

## 要点

1. **guest 实际到达的 target**：Muse guest systemd 只启动最小 `default.target`，不是 `multi-user.target`。unit 的 `[Install] WantedBy=default.target`，挂错 target 等于没自启。先 `systemctl get-default` 确认。
2. **canonical unit 存 persistent home**：unit 源文件放在项目目录 `systemd/` 下（随 home 持久化），安装到 `/etc/systemd/system/`。`/etc` 在 VM replacement 后可能不保留，见下方兜底。
3. **绝对路径 + 前台运行**：`ExecStart`/`WorkingDirectory` 用绝对路径，守护前台运行（不要 setsid/daemonize，交给 systemd 监管）。
4. **Restart 策略**：`Restart=on-failure`、`RestartSec=5`、`StartLimitIntervalSec=600` + `StartLimitBurst=10` 防重启风暴；`KillMode=control-group`、`TimeoutStopSec=30`。
5. **单例冲突退出码**：QQ 守护发现已有实例时以退出码 3 退出，unit 必须加 `RestartPreventExitStatus=3`，否则与 hook 拉起的实例共存时会重启环。微信守护单例冲突时干净退出（0），`on-failure` 不会重启它。
6. **出网代理环境**：systemd 服务不继承 hook/tool 的环境变量。桥接出网走 Muse 沙盒代理，unit 里显式写 `HTTP_PROXY=http://hatch-egress-proxy:3128`（及小写/ALL_PROXY）、`NODE_USE_ENV_PROXY=1`、`NODE_EXTRA_CA_CERTS=/run/hatch/egress-tls/ca-bundle.pem`。不要把带凭据的代理 URL 写进 unit。
7. **日志**：`StandardOutput/StandardError=append:<项目>/state/listener.log`，与 hook 拉起时同一日志文件。

## 安装

```bash
bash qq-bot-bridge/systemd/install.sh   # 幂等：拷贝 unit、daemon-reload、enable、未运行则 start
systemctl is-enabled neko-qq-bridge.service neko-wechat-bridge.service
systemctl is-active  neko-qq-bridge.service neko-wechat-bridge.service
```

unit 示例见 `qq-bot-bridge/systemd/neko-qq-bridge.service` 与 `wechat-ilink-bridge/systemd/neko-wechat-bridge.service`，路径按自己的项目位置调整。

## 与 hook 自愈共存

- systemd 是第一道：开机自启 + 崩溃重启。
- hook 轮询是第二道：判健康静默；不健康时先 `systemctl start <unit>`，失败再跑 `systemd/install.sh` 重装后 start，最后才 setsid 直拉兜底。
- 两边同时拉起时单例锁保证只有一个守护存活；注意同时启动的竞态可能短暂双进程，健康检查以 `state/health.json` 的 pid 为准，清掉非 systemd 的重复进程。
- 停守护维护时：先 `systemctl stop <unit>` 并暂停 hook 拉起，否则会被立刻复活。

## VM replacement 后恢复（持久化兜底）

unit 文件与 `install.sh` 都在 persistent home 的项目目录里。replacement 后若 `/etc/systemd/system/` 的 unit 丢失，runtime 恢复的 hook 在首次判不健康时会自动跑 `install.sh` 重装 + enable + start，守护先恢复、unit 随后补齐。**注意**：replacement 后 guest 是否自动 enable 已装 unit 需以实际 replacement 观测为准，未观测前不要宣称已证实；hook 兜底路径保证最坏情况下守护仍被拉起。

## 验证步骤

1. `systemctl is-enabled <unit>` → `enabled`；`is-active` → `active`。
2. `state/health.json` 心跳时间持续推进，pid 与 `systemctl show <unit> -p MainPID` 一致。
3. 受控重启：`systemctl restart <unit>` 后 health 在数秒内恢复（微信 listening / QQ connected），无重复 serve 进程，无消息积压。
4. hook dry-run 判 healthy 静默，不误唤 worker。
