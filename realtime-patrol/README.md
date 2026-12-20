# 实时数据巡检（2026-12-20 Master 要求）

所有实时性数据都要巡检，获取失败/超时/过期触发巡检。复用 latency-patrol 模式：
脚本只检测唤起、不耗 token，异常由 Neko 本人诊断修复，同类冷却 2h，健康账本落盘。

- `patrol.mjs`：纯脚本判定本地账本/心跳新鲜度。覆盖情报推送台账（>25h）、
  情报补科普账本（>30h/最近失败）、AgentRouter 签到（CST 10:30 后无当天记录/最近失败）、
  Muse 额度 hook 日志（>70min）、latency-patrol 账本（>20min）、
  微信/QQ 守护心跳（>5min，通讯状态同步本地代理信号）、日记 GitHub 同步记录（>48h）。
- hook `realtime-patrol` 每 15 分钟跑一次；无异常 silent，异常过冷却才 wake。
  被唤起的 worker 复核情报站 listIntel asOf、技术站 getHome 与各 cron.runs
  （脚本无 artifact 通道），诊断修复并验证，情报跳过班次补刷新后补发。
- 账本 `state/patrol-ledger.jsonl`。

## 2026-12-20 情报站超时根因与修复
07:00 早报班次内 refreshIntel 两次超时（180s+）跳过，数据停在 12-19 09:50。
诊断：抓取阶段已治理（单源 10s/并发 8/截止 30s），瓶颈在蒸馏推理阶段耗时波动——
09:10 手动刷新实测总 74.5s，其中抓取仅 3.4s、蒸馏 70.4s，入库 42 条。
修复：新增早晚报前 30 分钟静默预刷新 cron（qingbao-pre-refresh-0630/2130，
space_action 直调 refreshIntel），班次内刷新失败也有新鲜存量兜底；
巡检阈值保证再跳过时 25h 内被唤起诊断补发。
