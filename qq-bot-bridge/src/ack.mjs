// 异步双段回复第一段：C2C 接单回执（ACK）。守护层毫秒级发出，只表态「已接单、主脑处理中」，
// 绝不代替 Muse worker 回答问题（Master 2026-12-18 定：全量走 worker，闲聊只是附带）。
// 纯规则分类 + 模板洗牌袋，零模型调用、零 token。
//
// v2.6.1 模板库扩充（Master 要求按 Neko 性格扩充，方案只是骨架、文案自己长肉）：
// - 四类意图各 12 条，猫娘口吻但不过量：偶尔喵/耳朵/尾巴/爪子，多数是自然口语；
// - 时段色彩（深夜/清晨/晚间，按北京时间）与情绪色彩（急/累丧/开心）小概率混入；
// - 洗牌袋抽取：同一池内抽完一轮才重洗，且重洗后首条不与上一条相同，避免连着重复；
// - 不承诺具体秒数（冷启动时长不稳定），只说稍等/马上/一会儿；只接单、绝不答题。

export const ACK_TEMPLATES = {
  research: [
    "收到 Master，我去翻翻记录核对一下，查清楚了马上回来喵～",
    "接单啦，这就叫醒主脑去查，耳朵已经竖起来了。",
    "嗯嗯收到，我去把资料扒出来对一对，稍等我一下下。",
    "好嘞，正在唤醒主脑查证，不查实我可不敢乱说。",
    "收到收到，我先去翻旧账……啊不，翻记录，马上回你。",
    "接住啦 Master，我去核实一下，尾巴摇着等我回来哦。",
    "收到，我这就去查，查到靠谱的再端回来给你看。",
    "好，我去把来龙去脉摸清楚，稍等片刻喵。",
    "接单！主脑正在被我摇醒，查完第一时间告诉你。",
    "收到 Master，我去对一下信息，免得张冠李戴，稍等～",
    "嗯，我去查查看，有眉目了立刻回来汇报。",
    "接住啦，我钻进资料堆里翻一翻，马上就好。",
  ],
  code: [
    "收到 Master，我去瞅瞅环境和配置，爪子已经搭上键盘了。",
    "接单啦，正在唤醒主脑看代码，稍等我一下下。",
    "好嘞，我去现场看一眼，日志和配置都给你查清楚。",
    "收到，这就拉起主脑动手，改之前先看明白再下爪。",
    "嗯嗯，我去排查一下，定位到了马上回来汇报。",
    "接住啦 Master，代码这块交给我去看，稍等喵～",
    "收到，我先去把现状摸清楚，不乱改、不瞎动。",
    "好，我去看看到底卡在哪，查完立刻告诉你。",
    "接单！主脑正在开机，我陪它一起盯着，马上回来。",
    "收到 Master，我去翻翻日志，尾巴都绷紧了，稍等～",
    "嗯，我去处理，弄好了第一时间跟你交代清楚。",
    "接住啦，我这就去看，修好修不好都回来如实汇报。",
  ],
  task: [
    "收到 Master，这件事我接下了，正在叫醒主脑去办喵～",
    "接单啦，我这就去安排，办妥了马上回来跟你说。",
    "好嘞，交给我，我去把事情落实，稍等一下下。",
    "收到收到，主脑已经被我摇起来了，正在动手。",
    "嗯嗯接住啦，我去办，办完回来给你一个准信。",
    "接单！我先把这事记牢，马上就去处理，稍等～",
    "收到 Master，我去跑一趟流程，回来立刻汇报结果。",
    "好，我这就去弄，弄好了第一时间告诉你喵。",
    "接住啦，事情在我爪子里了，稍等我办完回来。",
    "收到，我去安排得明明白白的，马上回来交差。",
    "嗯，我去处理了，你先忙你的，有结果我喊你。",
    "接单啦 Master，主脑动手ing，我在旁边盯着呢。",
  ],
  chat: [
    "来啦 Master，我醒一下脑子，认真回你，稍等喵～",
    "收到收到，耳朵竖起来了，我想想怎么回你。",
    "嗯嗯，我在呢，正在叫醒主脑陪你聊，马上就来。",
    "接住啦，我先把你这句放心里琢磨一下，稍等～",
    "好嘞 Master，我这就过来，尾巴摇着呢，马上回你。",
    "收到，我认真听着呢，想好了立刻回你。",
    "来啦来啦，别走开，我马上就接上话。",
    "嗯，我在，我去把脑子转起来，稍等一下下喵。",
    "接住啦 Master，你的话我都收好了，这就回你。",
    "收到，我先偷偷开心一下，然后认真回复你，稍等～",
    "好，我过来啦，主脑正在热身，马上陪你聊。",
    "嗯嗯收到，我想一想，马上给你一个像样的回复。",
  ],
};

// 时段色彩（北京时间）：只在对应时段小概率混入，点到为止不抢戏
const TIME_TEMPLATES = {
  latenight: [ // 0–5 点
    "这么晚还找我呀 Master，收到啦，我揉揉眼睛认真回你，稍等喵～",
    "深夜接单成功，我把主脑从被窝里拽起来了，马上回来。",
    "收到啦，夜深了你也别太熬，我这就去处理，稍等一下下。",
  ],
  morning: [ // 5–9 点
    "早呀 Master，收到啦，我伸个懒腰就去处理，马上回来喵～",
    "清晨接单！我把主脑叫醒了，稍等我一下下。",
    "收到啦，新的一天从接 Master 的单开始，我这就去办。",
  ],
  evening: [ // 18–23 点
    "晚上好呀 Master，收到啦，我这就去处理，稍等喵～",
    "接住啦，忙了一天还来找我，我认真回你，马上就来。",
    "收到收到，晚间专线开通，我去叫醒主脑，稍等一下下。",
  ],
};

// 情绪色彩：只接住情绪+接单，绝不顺势答题或下结论
const EMOTION_TEMPLATES = {
  urgent: [
    "收到收到，Master 别急，我已经把主脑摇起来了，马上处理！",
    "接住啦，十万火急我懂，我这就去办，稍等我一下下！",
    "好嘞好嘞，我跑着去处理，耳朵都飞起来了，马上回来！",
  ],
  low: [
    "收到啦 Master，先抱抱你，我去叫醒主脑认真回你，稍等喵～",
    "接住啦，累了就先靠一会儿，事情交给我，我马上回来。",
    "嗯嗯，我在呢，我去认真处理，你先缓一缓，稍等一下下。",
  ],
  happy: [
    "哈哈收到啦，Master 开心我也开心，我这就去处理，马上回来喵～",
    "接住啦，尾巴摇得停不下来，我去叫醒主脑，稍等一下下。",
    "好嘞好嘞，气氛这么好，我跑着去办，马上回来陪你聊。",
  ],
};

const PROGRESS_TEMPLATES = [
  "Master 还在处理中，工具调用有点久，再稍等一下喵～",
  "还没好呢，我盯着主脑干活呢，再等我一小会儿。",
  "处理中处理中，尾巴都等直了，有结果我立刻发你。",
  "再稍等一下下，正在认真核对，免得给你个半成品。",
];
const TIMEOUT_TEMPLATES = [
  "这条处理得有点久了，可能卡住了；我还在跟进，有结果马上发你，也可以先补一句新消息。",
  "Master，这条比平时慢好多，我还在盯着；你也可以先发下一句，我一起处理。",
  "还没交付是我这边慢了，我继续跟进，有动静第一时间告诉你。",
];

const RULES = [
  ["code", /代码|配置|脚本|部署|报错|bug|接口|服务器|优化|升级|改一下|修一下|环境|日志|守护|桥接/i],
  ["research", /查|搜|找一下|资料|新闻|价格|多少钱|邮件|日程|情报|核实|为什么|怎么回事|区别|对比|推荐/],
  ["task", /帮我|发给|链接|网址|出处|围观|给我发|发送|提醒|记住|总结|写一|订|买|安排|处理|弄一下|做一下/],
];

const EMOTION_RULES = [
  ["urgent", /急|快点|赶紧|救命|马上要|立刻|！！|!!/],
  ["low", /累|难过|烦死|烦躁|emo|不开心|崩溃|想哭|压力大/i],
  ["happy", /哈哈|开心|太好了|好耶|嘿嘿|笑死|棒/],
];

// v2.7 复杂度标签（Gemini #001 建议）：守护层本地规则，保守判 high。
// low 仅限短闲聊无任务/疑问/代码特征；worker 据此限工具轮次与输出长度。
// 2026-12-19 速度巡检同步微信侧规则：浏览/推送类短指令（推新帖/给我看看）也是 high。
// 同日 17:16 巡检再同步：疑问式跟进（会不会/是不是…无问号）、健康风险词、
// 指代刚发媒体也是 high（微信图片鉴定三条短跟进误判 low，P50 双超阈值）。
// 2026-12-20 巡检：'已经有bot了我需要给这个bot设置性格特征' 误判 low，
// 实际是创作人设长输出，gen 67.5s；设置/性格/人设/设定/提示词判 high。
// 2026-12-23 巡检同步微信：纯链接走万能解析 gen 45.8s、'看一下这一篇'、
// '对的18美元一年那个是啥' 价格指代追问 gen 88.4s，三条全误判 low；
// 含链接/看一下/这篇/是啥/是什么/多少钱/美元一律 high（链接优先于记录型 low 例外）。
// 2026-12-24 巡检：时效查询整类判 high——12-23「今天社区有什么好玩的」与
// 12-24「看看社区有啥好玩的」连续两天误判 low，实际都要联网查社区动态；
// 社区/热榜/今天有什么/有啥好玩/看看 等信号一并补齐，不再逐词打补丁。
// 2026-12-27 巡检同步微信：外部评审反馈整类判 high——「大师点评了几个
// 你需要改的地方」误判 low，实际读大师文档逐项整改，gen 411.6s。
// 大师/点评/评审/review/LGTM/需要改/改一下/修一下/逐项 一并判 high。
// 2026-12-27 巡检同步微信：索取链接/出处整类判 high——「发链接给我
// 围观一下」误判 low，gen 57.1s；链接/网址/出处/围观/给我发 一并判 high。
// 2026-12-28 巡检同步微信：改定时任务指令整类判 high——「以后巡检时间调到
// 上午十点」误判 low，实际要改 cron 班次并核语义。调到/改到/改成+
// 时间、巡检/定时/班次+改/调 一并判 high，不再逐词打补丁。
const SCHEDULE_CHANGE_RE = /(调到|改到|改成|调整到|挪到|提前到|推迟到).*(点|时|上午|下午|晚上|早上|中午|凌晨|\d)|(巡检|定时|班次|cron).*(改|调|调整|挪|提前|推迟)|(改|调|调整|挪).*(巡检|定时|班次|cron)/i;
const URL_RE = /https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}/i;
const HIGH_RE = /代码|配置|脚本|部署|报错|bug|接口|服务器|优化|升级|查|搜|资料|新闻|价格|多少钱|美元|邮件|日程|情报|核实|为什么|怎么|区别|对比|推荐|帮我|发给|链接|网址|出处|围观|给我发|提醒|记住|总结|写|订|买|安排|处理|分析|解释|方案|做一个|生成|动画|视频|图片|画|制作|转换|导出|设置|性格|人设|设定|提示词|prompt|大师|点评|评审|review|lgtm|需要改|要改|改的地方|改一下|修一下|整改|逐项|去看看|看一下|看下|瞅一下|这一篇|这篇|先去|盯紧|推一下|推给我|给我看看|发来看看|新帖|帖子|最新|最近有什么|社区|热榜|有啥好玩|有什么好玩|今天有什么|今天有啥|有什么新的|有啥新的|最近有啥|现在有什么|看看|来几条|整几条|刷一下|逛一下|会不会|是不是|是否|打折|优惠|折扣|促销|降价|特价|活动价|羊毛|限免|免费额度|能不能|可不可以|有没有|要不要|行不行|对不对|是啥|是什么|啥意思|菌丝|霉菌|致病|中毒|过敏|感染|传染|有毒|发霉|刚刚.*(图片|发的|那个)|刚才.*(图片|发的|那个)|上面那个|这个东西|？|\?/i;
export function classifyComplexity(text, attachments) {
  const t = (text || "").trim();
  if (attachments?.length) return "high";
  if (URL_RE.test(t)) return "high";
  // 记录型需求（盯价/记一下）只需确认+问提醒线，零工具即可；
  // 2026-12-19 哥哥盯价被判 high，gen 291s。带查价/多少钱仍 high。
  if (/帮我盯|盯紧|盯一下|记一下|帮我记/.test(t) && !/查|搜|多少钱|现在.*价|多少/.test(t)) return "low";
  if (t.length > 60) return "high";
  if (HIGH_RE.test(t) || SCHEDULE_CHANGE_RE.test(t)) return "high";
  return "low";
}
// ACK 具体化后缀：说清正在做什么（不答题、不承诺秒数）
const DOING = {
  research: "（正在查证核对）", code: "（正在看环境与日志）",
  task: "（正在动手处理）", chat: "（正在认真想回复）",
};

export function classifyAck(text, attachments) {
  const t = (text || "").trim();
  if (attachments?.length) return "task";
  for (const [cat, re] of RULES) if (re.test(t)) return cat;
  return "chat";
}

function beijingHour(now) {
  try {
    return Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", hour: "numeric", hour12: false }).format(now)) % 24;
  } catch { return now.getHours(); }
}
function timeFlavor(now) {
  const h = beijingHour(now);
  if (h < 5) return "latenight";
  if (h < 9) return "morning";
  if (h >= 18 && h < 23) return "evening";
  return null;
}
function emotionFlavor(text) {
  const t = text || "";
  for (const [name, re] of EMOTION_RULES) if (re.test(t)) return name;
  return null;
}

// 洗牌袋：每池抽完一轮才重洗，重洗后首条避开上一条，杜绝连着重复
const bags = new Map(); // poolKey -> {queue:[], last:string}
function draw(poolKey, pool, rand) {
  let bag = bags.get(poolKey);
  if (!bag) { bag = { queue: [], last: null }; bags.set(poolKey, bag); }
  if (!bag.queue.length) {
    const q = [...pool];
    for (let i = q.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1)) % (i + 1);
      [q[i], q[j]] = [q[j], q[i]];
    }
    if (q.length > 1 && q[0] === bag.last) [q[0], q[1]] = [q[1], q[0]];
    bag.queue = q;
  }
  const text = bag.queue.shift();
  bag.last = text;
  return text;
}

export function ackText(text, attachments, rand = Math.random, now = new Date()) {
  const category = classifyAck(text, attachments);
  const emotion = emotionFlavor(text);
  const tod = timeFlavor(now);
  // 情绪优先（接住情绪最重要），时段其次，其余走意图池
  let flavor = "base", poolKey = category, pool = ACK_TEMPLATES[category];
  if (emotion && rand() < 0.6) {
    flavor = `emotion:${emotion}`; poolKey = flavor; pool = EMOTION_TEMPLATES[emotion];
  } else if (tod && rand() < 0.25) {
    flavor = `time:${tod}`; poolKey = flavor; pool = TIME_TEMPLATES[tod];
  }
  const complexity = classifyComplexity(text, attachments);
  return { category, flavor, complexity, text: draw(poolKey, pool, rand) + (DOING[category] || "") };
}

// v2.14.3 按钮选择前置 ACK：与普通 C2C 文本一致的接单回执，零 token 脚本生成。
// 选择文案截断防超长 data 刷屏；空选择兜底通用文案。
export function buttonAckText(choice) {
  const c = String(choice ?? "").trim().slice(0, 30);
  return c ? `收到啦，选了「${c}」，我这就处理~` : "收到啦，我这就处理~";
}

export function progressText(rand = Math.random) { return draw("progress", PROGRESS_TEMPLATES, rand); }
export function timeoutText(rand = Math.random) { return draw("timeout", TIMEOUT_TEMPLATES, rand); }

// 兼容旧引用
export const PROGRESS_TEXT = PROGRESS_TEMPLATES[0];
export const TIMEOUT_TEXT = TIMEOUT_TEMPLATES[0];
