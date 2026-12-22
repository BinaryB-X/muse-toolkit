// 复杂度标签（平移 QQ v2.7，Gemini #001）：守护层本地规则，保守判 high。
// low 仅限短闲聊无任务/疑问/代码特征；worker 据此限工具轮次与输出长度。
// 短行动指令也是 high（2026-12-19 巡检：'好现在先去看看' 被判 low，
// 实际是承接上文的任务，gen 57s 且回复 847 字，low 预算形同虚设）。
// 浏览/推送类短指令同理（同日二次巡检：修复后 '推一下最近的科技新帖给我看看'
// 仍判 low，实际要搜索汇总，gen 36s 回复 860 字）。
// 疑问式跟进/健康风险/指代刚发媒体也是 high（2026-12-19 17:16 巡检：
// 图片鉴定话题三条短跟进全判 low——'想菌丝' claim 60.4s/gen 39.4s、
// '如果是菌丝这些菌丝会不会至病' gen 33.4s、'墙边就刚刚给你发的图片'
// gen 16.7s，low 总耗时 P50 49.9s/生成 P50 33.4s 双超阈值。它们要结合
// 上文图片与健康判断，不是零工具短闲聊；无问号的疑问式（会不会/是不是…）
// 此前不在词表里）。
// 2026-12-20 巡检同步 QQ：设置/性格/人设类创作任务判 high（误判 low 时 gen 67.5s）。
const HIGH_RE = /代码|配置|脚本|部署|报错|bug|接口|服务器|优化|升级|查|搜|资料|新闻|价格|邮件|日程|情报|核实|为什么|怎么|区别|对比|推荐|帮我|发给|提醒|记住|总结|写|订|买|安排|处理|分析|解释|方案|设置|性格|人设|设定|提示词|prompt|生成|制作|去看看|先去|去查|盯紧|推一下|推给我|给我看看|发来看看|新帖|帖子|最新|最近有什么|来几条|整几条|刷一下|逛一下|会不会|是不是|能不能|可不可以|有没有|要不要|行不行|对不对|菌丝|霉菌|致病|中毒|过敏|感染|传染|有毒|发霉|刚刚.*(图片|发的|那个)|刚才.*(图片|发的|那个)|上面那个|这个东西|？|\?/i;

// 短问候/在吗类即使带问号也是 low（2026-12-19 巡检：'小妮你还在吗？' 被误判 high 拖慢）
const GREETING_RE = /^(小妮|neko|猫猫|在吗|在不在|还在吗|你还在吗|早|早安|晚安|hi|hello|哈喽|喂)[\s，。！？?~～]*$/i;

export function classifyComplexity(text, attachments) {
  const t = (text || "").trim();
  if (attachments?.length) return "high";
  if (t.length <= 12 && GREETING_RE.test(t.replace(/^(小妮|neko|猫猫)[，,、\s]*/i, ""))) return "low";
  if (t.length <= 12 && GREETING_RE.test(t)) return "low";
  if (t.length > 60) return "high";
  if (HIGH_RE.test(t)) return "high";
  return "low";
}

// 批次复杂度：任一条 high 则整批 high（综合回复按最难一条定预算）。
export function batchComplexity(records = []) {
  return records.some((r) => (r.complexity || classifyComplexity(r.text, r.attachments)) === "high")
    ? "high"
    : "low";
}
