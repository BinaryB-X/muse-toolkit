# bridge-ensure：换 VM / 宿主停滞后的桥接自愈（零 LLM）

微信 / QQ 桥接守护跑在 Muse 的 guest VM 里。真实踩坑结论（2026-12-30 实测）：
**宿主更新是整机换新 VM，`/etc/systemd/system/` 里的 unit 会被清掉**；VM 本身
几秒就启动好，但没人启动桥接，要等外部 hook 轮询把 agent 冷唤醒、agent 再手动
把注册补回去——这一圈就是 5~16 分钟的消息空窗。user systemd 也救不了：guest 里
没有 user manager / bus（`systemctl --user` 报 No medium found），user unit 部署了
也不会自启；cron `@reboot` 同理，状态文件不在 home，换 VM 一样被清。

本模块的解法一句话：**不再只靠那张会被清掉的值班表**。把「怎么启动桥接」写成
脚本和 unit 模板放在不会被清的 home 里，由两个纯脚本的环去执行，全程零 LLM、
不依赖 agent 冷启动。

## 两环结构

```
第一环（5 秒）：Muse event hook 轮询脚本（hooks/*.sh）
  └─ 第一行就跑 ensure-bridges.sh（非阻塞、flock 防重入）
       ├─ /etc unit 缺失/漂移 → 从 ~/workspace/autostart/units/ 重装 + daemon-reload + enable
       ├─ 桥接 inactive → systemctl start --no-block（30 秒冷却防崩溃环锤打）
       ├─ systemd 不可用 → setsid 直拉 node src/cli.mjs serve 兜底
       └─ ensure timer 没在跑 → 顺手拉起（第二环自愈）
  └─ 然后才做原来的事：查 inbox 新消息 / 健康判定，健康静默，异常才唤醒 agent

第二环（1 分钟）：neko-bridge-ensure.timer → 同一个 ensure-bridges.sh
  └─ 覆盖「VM 活着但 unit/进程被清、hook 调度卡住」，把这类空窗压到 ≤1 分钟+启动数秒
```

`ensure-bridges.sh` 是唯一事实源：hook 胶水和 timer 都只调用它，不各写一份逻辑。
幂等、无 sleep、健康时毫秒级空转退出；每次动作记一行 JSON 到
`autostart/state/ensure-ledger.jsonl`，心跳文件 `last-ensure-epoch.txt` 可证明
胶水真的在执行（而不是「以为装了」）。

## 健康判定（防「心跳新鲜但已挂死」）

2026-12-29 的教训：微信长轮询 fetch 挂死后，守护进程还活着、心跳还新鲜，
健康检查判 healthy，消息静默了 46 分钟。现在的判定（`hooks/wechat-ilink-bridge.sh`）：

- health 里带 `lastSuccessPollAt`（最后一次成功轮询时间）；
- 超过 240 秒无成功轮询 = 不健康，不管 status 写的是什么；
- fetch 强制 abort（≤65 秒）、watchdog 180 秒自杀、墙钟跳变 >30 秒自退
  （宿主冻结后恢复，旧进程的时间观已不可信）、退避封顶 15 秒、连续失败 5 次自杀
  交给 systemd `Restart=on-failure` 拉新进程。

## 残余空窗（治不了，写清楚）

VM 本身不在运行 + 平台 hook 调度恢复延迟：实测约 5~16 分钟，无上限保证，
VM 内部任何机制都治不了。能做的是恢复后秒级拉起 + 消息租约补转发
（hook 胶水里的 rewake lease：未回复消息按 150s/180s 租约重唤，仍失败发
确定性通知，不让消息无声蒸发）。根治只有把监听外置到常开服务器，或平台侧保活。

## 安装

前置：两个桥接已在 `~/workspace/projects/{wechat-ilink-bridge,qq-bot-bridge}`
（仓库根目录 `bash install.sh` 一键完成全套，含本模块）。

```bash
bash bridge-ensure/install.sh        # 渲染 unit 模板到 ~/workspace/autostart/units/
                                     # 拷贝 ensure-bridges.sh、注册 /etc、enable+start
systemctl is-enabled neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer
systemctl is-active  neko-wechat-bridge.service neko-qq-bridge.service neko-bridge-ensure.timer
```

然后建两个 Muse event hook（5 秒轮询、script_timeout 30 秒），模板在
`hooks/wechat-hook.example.json` 与 `hooks/qq-hook.example.json`：脚本路径指向
`~/hooks/scripts/*.sh`（install.sh 已拷贝胶水），prompt 按自己的 agent 改称呼/
语言/工具预算，认领与回复命令保持原样。

路径都可改：`BRIDGE_ENSURE_BASE`（默认 `~/workspace/autostart`）、
`BRIDGE_PROJECTS_DIR`（默认 `~/workspace/projects`）。可选的本地网关复活
（127.0.0.1:18766 healthz）只在 `local-gateway/gateway.py` 存在时启用，
`BRIDGE_ENSURE_GATEWAY=0` 可关。

## 只跑一个桥接（QQ-only / 微信-only）

`BRIDGE_ENSURE_BRIDGES` 选择 ensure 负责拉起的桥接：默认 `wechat,qq`（两个都管），
`qq` 为 QQ-only、`wechat` 为微信-only、`none` 只保 timer。未选中的桥接是
「只搭建不启动」：unit 模板照常渲染、装进 `/etc`，但不 enable、不 start，
setsid 兜底也不会把它拉起来；以后想启用改回选择即可，不用重装。

```bash
BRIDGE_ENSURE_BRIDGES=qq bash bridge-ensure/install.sh   # QQ-only 部署
```

install.sh 会把选择写进 `~/workspace/autostart/bridges.conf`（home 里，换 VM 不丢），
ensure 每次运行按「环境变量 > bridges.conf > 默认双桥」读取，所以 hook 胶水和
timer 都不用改。临时覆盖：`BRIDGE_ENSURE_BRIDGES=wechat,qq bash ~/workspace/autostart/ensure-bridges.sh`。

还有一个锁的坑（2026-12-30 实测踩到）：ensure 用 flock 防重入，setsid 拉起的
守护（桥接兜底/网关）若继承了锁 fd，会把锁占一辈子，之后每次 ensure 都在锁上
静默退出、自愈全死但表面无异常。脚本里所有 setsid 启动都带 `9>&-` 关锁 fd，
改脚本时别丢。

另外注意 `systemctl mask` 的语义：mask 是明确的「永不启动」，ensure 现在尊重它——
被 mask 的 unit 不重装模板覆盖 `/dev/null` 软链、不 enable、不 start，尤其不会在
`systemctl start` 失败后走 setsid 兜底把桥接偷偷拉起来（旧版的坑）。维护停桥接
请用 mask 或改 `BRIDGE_ENSURE_BRIDGES`，单纯 `stop` 会被 ensure 按设计复活。

## 验证（别只看「装上了」）

1. 删 unit 自愈：`rm /etc/systemd/system/neko-bridge-ensure.timer` 后等一个
   hook 周期（5 秒）或手动跑 `bash ~/workspace/autostart/ensure-bridges.sh`，
   unit 应被装回且 timer active（实测约 0.9 秒）。
2. 停桥接自愈：`systemctl stop neko-wechat-bridge` 后 5 秒内应被 hook 胶水
   拉起（30 秒冷却内除外）；维护时要先暂停 hook，否则会被立刻复活——这是预期行为。
3. 心跳推进：`cat ~/workspace/autostart/state/last-ensure-epoch.txt` 应每分钟内更新。
4. 真实换 VM 观测：以上都是受控验证；换 VM 后首轮 hook 恢复的调度延迟不在
   本模块控制内，观测到之前不要宣称空窗已消除。
