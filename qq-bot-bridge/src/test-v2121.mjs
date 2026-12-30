// v2.12.1 自测：延迟瘦身（claim 合并/载荷裁剪/复杂度任务词），不真发群
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { classifyComplexity } from "./ack.mjs";
import { buildLayeredContext } from "./group-context.mjs";

// 任务类短句判 high（此前「拿猫图片做动画」判 low，gen 72s）
assert.equal(classifyComplexity("拿我家猫的图片和视频做一个动画形象", []), "high");
assert.equal(classifyComplexity("帮我生成一张图", []), "high");
// 17:16 巡检同步：疑问式跟进/健康风险/指代刚发媒体判 high
assert.equal(classifyComplexity("如果是菌丝这些菌丝会不会至病", []), "high");
assert.equal(classifyComplexity("墙边就刚刚给你发的图片", []), "high");
// 2026-12-23 巡检同步微信：链接/看一下/价格指代跟进判 high
assert.equal(classifyComplexity("https://nodeseek.com/post-1149783-1", []), "high");
assert.equal(classifyComplexity("看一下这一篇", []), "high");
assert.equal(classifyComplexity("对的18美元一年那个是啥", []), "high");
// 2026-12-27 巡检同步微信：外部评审反馈整类判 high
assert.equal(classifyComplexity("大师点评了几个你需要改的地方", []), "high");
assert.equal(classifyComplexity("以后巡检时间调到上午十点", []), "high");
assert.equal(classifyComplexity("把晚报改到九点发", []), "high");
assert.equal(classifyComplexity("定时任务改一下", []), "high");
assert.equal(classifyComplexity("这几个地方改一下", []), "high");
assert.equal(classifyComplexity("哈哈哈有道理", []), "low");
assert.equal(classifyComplexity("对咯", []), "low");

// claim 合并命令：不存在的 id 也返回完整结构，不报错
const out = JSON.parse(execFileSync("node", ["src/cli.mjs", "claim", "--woken-at", "2026-12-18T14:00:00Z", "nonexistent-test-id"], { encoding: "utf8" }));
assert.equal(out.marked, 0);
assert.ok(Array.isArray(out.batch) && Array.isArray(out.recentReplied) && Array.isArray(out.newerUnclaimed));
assert.ok(out.recentReplied.length <= 6);

// 载荷裁剪：recent 文本 ≤220、present 无 lastAt、questions ≤3
const pack = buildLayeredContext(15);
for (const e of pack.recent) assert.ok((e.text || "").length <= 220);
for (const p of pack.present) assert.ok(!("lastAt" in p));
if (pack.summary) assert.ok(pack.summary.earlierQuestions.length <= 3);
const bytes = Buffer.byteLength(JSON.stringify(pack));
assert.ok(bytes < 6000, `context-pack ${bytes}B`);
console.log(`test-v2121 ok, context-pack=${bytes}B`);

// 合并转发解析（Master 22:11 实测形态）
import { parseMergedForward, mergedSummary } from "./merged.mjs";
const sample = `[群聊的聊天记录]
=== 消息 1 ===
[发送者] 无名小道丶墨
[附件1] 类型:图片 文件名:B1870A33.jpg 尺寸:1080x1920 大小:265.6KB URL:https://example.com/a.jpg?x=1

=== 消息 2 ===
[发送者] 姐姐
咪咪躲门后面
[附件1] 类型:视频 文件名:v.mp4 尺寸:1138x640 大小:5.3MB URL:https://example.com/v.mp4`;
const parsed = parseMergedForward(sample);
assert.equal(parsed.entries.length, 2);
assert.equal(parsed.entries[0].attachments[0].content_type, "image/jpeg");
assert.equal(parsed.entries[1].attachments[0].content_type, "video/mp4");
assert.equal(parsed.entries[1].text, "咪咪躲门后面");
assert.ok(mergedSummary(parsed).includes("合并转发：2条"));
assert.equal(parseMergedForward("普通消息"), null);
console.log("merged-forward parse ok");
