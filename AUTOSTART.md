# 桥接守护自启动与自愈规范（2026-12-30 实测修订）

> 旧版结论「systemd 是第一道、hook 是第二道」已被实测推翻：宿主更新是整机
> 换新 VM，`/etc/systemd/system/` 的 unit 会被清掉，开机时根本没有 unit 可自启。
> 现在的顺序反过来——**hook 胶水（5 秒）是第一环，systemd timer（1 分钟）是
> 第二环，systemd unit 本身只是被这两环维护的执行层**。完整实现与安装见
> [`bridge-ensure/`](bridge-ensure/)，本文只留规范要点。

## 实测事实

1. **换 VM 清 /etc**：2026-12-30 实测，新 VM 启动 3 秒完成，但桥接 5 分多钟后
   才被拉起——中间 VM 是开着的，只是 unit 注册没了、没人启动桥接。空窗 =
   VM 缺席时长 + 平台 hook 调度恢复延迟（实测 hook 同在约 5 分钟后恢复首轮），
   与单个 hook 的轮询间隔无关。
2. **user systemd 不可用**：guest 无 user manager/bus（`systemctl --user` 报
   No medium found，无 `/run/user`），linger 无从谈起。cron `@reboot` 同理，
   状态不在 home，换 VM 一样被清。**第一环只能挂在平台侧的 hook 轮询上**
   （它不随 VM 换机消失），第二环是能被第一环重装的 systemd timer。
3. **guest 到达的 target**：最小 `default.target`，不是 `multi-user.target`。
   unit 的 `[Install] WantedBy=default.target`，挂错等于没自启。

## 规范

1. **canonical 副本存 persistent home**：unit 模板与 ensure 脚本放在
   `~/workspace/autostart/`（由 `bridge-ensure/install.sh` 从仓库模板渲染），
   `/etc` 里的副本随时可丢、由 ensure 按 cmp 漂移检测自动重装。
2. **单一事实源**：所有恢复逻辑只写在 `ensure-bridges.sh` 一处；hook 胶水与
   timer 都只调用它。flock 非阻塞、无 sleep、绝对路径、30 秒重启冷却、
   `systemctl start --no-block`、systemd 不可用降级 setsid 直拉。
3. **unit 写法**：绝对路径、前台运行；`Restart=on-failure`、`RestartSec=5`、
   `StartLimitIntervalSec=600` + `StartLimitBurst=10` 防重启风暴；
   `KillMode=control-group`、`TimeoutStopSec=30`。QQ 守护单例冲突退出码 3，
   unit 必须 `RestartPreventExitStatus=3`；微信单例冲突干净退出（0）。
4. **出网代理环境**：systemd 服务不继承 hook/tool 环境。unit 显式写
   `HTTP_PROXY=http://hatch-egress-proxy:3128`（及小写/ALL_PROXY）、
   `NODE_USE_ENV_PROXY=1`、`NODE_EXTRA_CA_CERTS=/run/hatch/egress-tls/ca-bundle.pem`。
   不要把带凭据的代理 URL 写进 unit。
5. **健康判定看成功轮询，不看心跳新鲜度**：health 带 `lastSuccessPollAt`，
   超 240 秒无成功轮询判不健康（进程活着、心跳新鲜也可能是挂死，实测挂过
   46 分钟）。守护侧 fetch abort ≤65 秒、watchdog 180 秒、墙钟跳变 >30 秒自退。
6. **日志与账本**：守护日志 `state/listener.log`；ensure 动作记
   `autostart/state/ensure-ledger.jsonl`，心跳文件证明胶水真的在跑。

## 验证

```bash
systemctl is-enabled neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer
systemctl is-active  neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer
# 删 unit 自愈（受控）：rm /etc/systemd/system/neko-bridge-ensure.timer 后
# 等一个 hook 周期，unit 应被装回（实测约 0.9 秒）
```

停守护维护时先暂停 hook 拉起，否则 5 秒内被复活——预期行为。真实换 VM 的
调度恢复延迟不在本规范控制内，未观测前不要宣称空窗已消除。
