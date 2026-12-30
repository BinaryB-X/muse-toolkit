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
// 2026-12-23 巡检：链接/看一下/价格指代跟进判 high。三条 low 样本全是误判——
// 纯链接（35 字、无任务词）走万能解析要抓取 gen 45.8s；'看一下这一篇' 不在词表；
// '对的18美元一年那个是啥' 是承接上文的价格档位追问要查证 gen 88.4s。
// low 总耗时 P50 61.4s、生成 P50 45.8s 双超阈值。含链接一律 high（万能解析/任务
// 都要工具），'看一下/这篇/是啥/是什么/多少钱/美元' 等跟进追问同理。
// 2026-12-24 巡检：时效查询整类判 high——12-23「今天社区有什么好玩的」与
// 12-24「看看社区有啥好玩的」连续两天误判 low，实际都要联网查社区动态；
// 社区/热榜/今天有什么/有啥好玩/看看 等信号一并补齐，不再逐词打补丁。
// 2026-12-24 10:41 巡检：促销/价格时效查询同属时效类——「Google的ai是否
// 有打折」误判 low（是否有不在疑问词表、打折/优惠不在价格词表），实际要
// 联网核当前促销，补充回复 gen 187.1s/总 213.2s。是否式提问与打折/优惠/
// 折扣/促销/降价/羊毛/限免/特价 一并判 high。
// 2026-12-27 巡检：外部评审反馈整类判 high——「大师点评了几个你需要改
// 的地方」误判 low，实际要读 Gemini 大师文档逐项核改多处代码，
// claim 137.0s/gen 411.6s/总 548.6s 触发 pending_stale，且 low 标签下
// worker 未发长任务进度。大师/点评/评审/review/LGTM/需要改/改一下/
// 修一下/逐项 一并判 high，不再逐词打补丁。
// 2026-12-27 巡检：索取链接/出处整类判 high——「发链接给我围观一下」
// 误判 low，实际要结合上文定位文档链接，claim 42.2s/gen 57.1s/总 99.4s。
// 此前只覆盖「消息里含 URL」，没覆盖「向我要链接」；链接/网址/出处/
// 围观/给我发 一并判 high。
// 2026-12-28 巡检：改定时任务指令整类判 high——「以后巡检时间调到
// 上午十点」误判 low，实际要改 cron 班次并核语义。调到/改到/改成+
// 时间、巡检/定时/班次+改/调 一并判 high，不再逐词打补丁。
const SCHEDULE_CHANGE_RE = /(调到|改到|改成|调整到|挪到|提前到|推迟到).*(点|时|上午|下午|晚上|早上|中午|凌晨|\d)|(巡检|定时|班次|cron).*(改|调|调整|挪|提前|推迟)|(改|调|调整|挪).*(巡检|定时|班次|cron)/i;
const URL_RE = /https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}/i;
const HIGH_RE = /代码|配置|脚本|部署|报错|bug|接口|服务器|优化|升级|查|搜|资料|新闻|价格|多少钱|美元|邮件|日程|情报|核实|为什么|怎么|区别|对比|推荐|帮我|发给|链接|网址|出处|围观|给我发|提醒|记住|总结|写|订|买|安排|处理|分析|解释|方案|设置|性格|人设|设定|提示词|prompt|生成|制作|大师|点评|评审|review|lgtm|需要改|要改|改的地方|改一下|修一下|整改|逐项|去看看|看一下|看下|瞅一下|这一篇|这篇|先去|去查|盯紧|推一下|推给我|给我看看|发来看看|新帖|帖子|最新|最近有什么|社区|热榜|有啥好玩|有什么好玩|今天有什么|今天有啥|有什么新的|有啥新的|最近有啥|现在有什么|看看|来几条|整几条|刷一下|逛一下|会不会|是不是|是否|打折|优惠|折扣|促销|降价|特价|活动价|羊毛|限免|免费额度|能不能|可不可以|有没有|要不要|行不行|对不对|是啥|是什么|啥意思|菌丝|霉菌|致病|中毒|过敏|感染|传染|有毒|发霉|刚刚.*(图片|发的|那个)|刚才.*(图片|发的|那个)|上面那个|这个东西|？|\?/i;

// 短问候/在吗类即使带问号也是 low（2026-12-19 巡检：'小妮你还在吗？' 被误判 high 拖慢）
const GREETING_RE = /^(小妮|neko|猫猫|在吗|在不在|还在吗|你还在吗|早|早安|晚安|hi|hello|哈喽|喂)[\s，。！？?~～]*$/i;

export function classifyComplexity(text, attachments) {
  const t = (text || "").trim();
  if (attachments?.length) return "high";
  if (URL_RE.test(t)) return "high";
  if (t.length <= 12 && GREETING_RE.test(t.replace(/^(小妮|neko|猫猫)[，,、\s]*/i, ""))) return "low";
  if (t.length <= 12 && GREETING_RE.test(t)) return "low";
  if (t.length > 60) return "high";
  if (HIGH_RE.test(t) || SCHEDULE_CHANGE_RE.test(t)) return "high";
  return "low";
}

// 批次复杂度：任一条 high 则整批 high（综合回复按最难一条定预算）。
export function batchComplexity(records = []) {
  return records.some((r) => (r.complexity || classifyComplexity(r.text, r.attachments)) === "high")
    ? "high"
    : "low";
}

// 在途上下文继承（2026-12-24 11:31 巡检）：high 任务进行中追加的
// 陈述句（无任务词、26 字）被单条规则判 low，实际是给在途任务补
// 上下文，只能串行排队等 high worker 合并交付，claim 114.6s/
// total 143.1s 把 low P50（n=3）顶到 143.1s。逐词补丁治不了
// 「看上下文才知道是跟进」的整类问题，故分类时看在途状态：同用户
// 15 分钟内有 high 消息在本条到达时尚未回复（repliedAt 为空或晚于
// 本条 receivedAt），本条直接继承 high——它的实际交付路径就是等
// 在途任务合并，预算与账本标签都应按 high 计。窗口与 merge.mjs
// olderPending 的 15 分钟一致，防陈年未回复 high 长期污染分类。
export const IN_FLIGHT_WINDOW_MS = 900_000;

export function classifyWithInFlight(text, attachments, messages = [], { fromUserId = null, receivedAt = null } = {}) {
  const base = classifyComplexity(text, attachments);
  if (base === "high") return "high";
  const atMs = receivedAt ? Date.parse(receivedAt) : Date.now();
  if (!Number.isFinite(atMs)) return base;
  const inFlight = (messages || []).some((m) => {
    if (!m || m.complexity !== "high") return false;
    if (fromUserId && m.fromUserId !== fromUserId) return false;
    const mAt = Date.parse(m.receivedAt || "");
    if (!Number.isFinite(mAt) || mAt > atMs || atMs - mAt > IN_FLIGHT_WINDOW_MS) return false;
    // 本条到达时该 high 尚未回复（未回复，或回复时刻在本条之后）。
    return !m.repliedAt || Date.parse(m.repliedAt) > atMs;
  });
  return inFlight ? "high" : base;
}
