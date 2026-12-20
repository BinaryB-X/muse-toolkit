# 第三方平台回复速度阈值巡检（2026-12-19 Master 要求）

- `patrol.mjs`：纯脚本判定，不耗模型 token。读微信/QQ 两桥接 `state/latency.jsonl` 最近 60 分钟窗口。
- hook `latency-patrol` 每 15 分钟跑一次；无异常 silent，有异常且过冷却才 wake worker。
- **脚本只负责检测和唤起，不做自动糊弄式自愈**（守护僵尸重启仍由各桥接 hook 自带巡检负责）。
  触发后由 Neko 本人（Muse worker）亲自诊断根因并动手修复：查账本/守护/inbox 积压、
  查 hook 提示工具预算是否被违反、改提示或代码、重启、验证，修完微信报告 Master。
- **不懂/修不了/根因不明 → 问 Gemini 大师**：先读《Neko 难题求助协作规范与提问模板》
  （id 在 ~/workspace/google-docs/config.json），按模板在《Neko 难题求助》写新问题（编号顺延、脱敏），
  然后微信提醒 Master 让大师回复；大师回复后落地 → Review 请求 → 补丁 → 致谢统一 VERIFIED 闭环。

## 阈值（patrol.mjs THRESHOLDS）
| 规则 | 阈值 |
|---|---|
| low 总耗时 P50（n≥3） | >40s |
| low 单条总耗时 | >120s |
| high 单条总耗时 | >300s |
| 认领 claim P50（n≥3） | >30s |
| 单条认领 | >60s |
| low 生成 gen P50（n≥3） | >30s（疑工具预算被违反） |
| 守护心跳未更新 | >180s |
| inbox 窗口内未回复积压（等>5min） | >5 |

防抖：同 channel+rule 冷却 2 小时不重复唤起；巡检账本 `state/patrol-ledger.jsonl`。
测试：`node test-patrol.mjs`（今早慢数据触发、正常/旧数据不误报）。
