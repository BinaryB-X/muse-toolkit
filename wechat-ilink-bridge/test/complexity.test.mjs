import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyComplexity, batchComplexity, classifyWithInFlight } from "../src/complexity.mjs";

// 2026-12-19 速度巡检回归：问候误判 high、短行动指令误判 low。
test("短问候即使带问号也是 low", () => {
  assert.equal(classifyComplexity("小妮你还在吗？", []), "low");
  assert.equal(classifyComplexity("在吗", []), "low");
  assert.equal(classifyComplexity("早安", []), "low");
});

test("短行动指令是 high", () => {
  assert.equal(classifyComplexity("好现在先去看看", []), "high");
  assert.equal(classifyComplexity("帮我查一下价格", []), "high");
  assert.equal(classifyComplexity("盯紧上面的消息", []), "high");
  // 2026-12-19 二次巡检回归：浏览/推送类短指令
  assert.equal(classifyComplexity("推一下最近的科技新帖给我看看", []), "high");
  assert.equal(classifyComplexity("最近有什么新帖", []), "high");
  assert.equal(classifyComplexity("来几条科技新闻", []), "high");
});

test("疑问式跟进/健康风险/指代刚发图片是 high（17:16 巡检样本）", () => {
  assert.equal(classifyComplexity("想菌丝", []), "high");
  assert.equal(classifyComplexity("如果是菌丝这些菌丝会不会至病", []), "high");
  assert.equal(classifyComplexity("墙边就刚刚给你发的图片", []), "high");
  assert.equal(classifyComplexity("这个会不会有毒", []), "high");
  assert.equal(classifyComplexity("在吗", []), "low"); // 问候不受疑问式规则影响
});

test("链接/看一下/价格指代跟进是 high（2026-12-23 巡检样本）", () => {
  assert.equal(classifyComplexity("https://nodeseek.com/post-1149783-1", []), "high");
  assert.equal(classifyComplexity("看一下这一篇", []), "high");
  assert.equal(classifyComplexity("对的18美元一年那个是啥", []), "high");
  assert.equal(classifyComplexity("这个多少钱", []), "high");
  assert.equal(classifyComplexity("哈哈好的", []), "low"); // 纯闲聊不受影响
});

test("短闲聊 low、附件 high、批次任一 high 整批 high", () => {
  assert.equal(classifyComplexity("对咯，收集信息又不违法", []), "low"); // 讨论而非指令
  assert.equal(classifyComplexity("哈哈好的", []), "low");
  assert.equal(classifyComplexity("哈哈", [{ kind: "image" }]), "high");
  assert.equal(batchComplexity([{ text: "哈哈" }, { text: "去看看" }]), "high");
  assert.equal(batchComplexity([{ text: "哈哈" }, { text: "早安" }]), "low");
});

test("时效查询整类是 high（2026-12-23/24 连续误判样本）", () => {
  assert.equal(classifyComplexity("今天社区有什么好玩的", []), "high");
  assert.equal(classifyComplexity("看看社区有啥好玩的", []), "high");
  assert.equal(classifyComplexity("今天有什么新的", []), "high");
  assert.equal(classifyComplexity("最近有啥热榜", []), "high");
  assert.equal(classifyComplexity("哈哈好的", []), "low");
});

test("促销/价格时效查询是 high（2026-12-24 10:41 巡检样本）", () => {
  assert.equal(classifyComplexity("Google的ai是否有打折", []), "high");
  assert.equal(classifyComplexity("最近有优惠吗", []), "high");
  assert.equal(classifyComplexity("这个降价了没", []), "high");
  assert.equal(classifyComplexity("有啥羊毛", []), "high");
  assert.equal(classifyComplexity("哈哈好的", []), "low");
});

test("外部评审反馈整类是 high（2026-12-27 巡检样本）", () => {
  assert.equal(classifyComplexity("大师点评了几个你需要改的地方", []), "high");
  assert.equal(classifyComplexity("大师回复了", []), "high");
  assert.equal(classifyComplexity("review 结果出来了", []), "high");
  assert.equal(classifyComplexity("这几个地方改一下", []), "high");
  assert.equal(classifyComplexity("哈哈好的", []), "low");
});

test("在途 high 上下文继承（2026-12-24 11:31 巡检样本）", () => {
  const t0 = "2026-12-24T03:25:18.719Z";
  const followUpAt = "2026-12-24T03:25:53.429Z";
  const stmt = "主要是国内机房不给打VPN搭了会被官方打电话国内警告";
  assert.equal(classifyComplexity(stmt, []), "low"); // 单条看是陈述句
  // high 在途未回复时追加 → 继承 high
  assert.equal(classifyWithInFlight(stmt, [], [
    { complexity: "high", fromUserId: "u1", receivedAt: t0, repliedAt: null },
  ], { fromUserId: "u1", receivedAt: followUpAt }), "high");
  // 认领兜底时 high 已回复、但回复时刻在本条到达之后 → 仍继承
  assert.equal(classifyWithInFlight(stmt, [], [
    { complexity: "high", fromUserId: "u1", receivedAt: t0, repliedAt: "2026-12-24T03:28:16.532Z" },
  ], { fromUserId: "u1", receivedAt: followUpAt }), "high");
  // high 已在本条到达前回复完 → 不继承，纯闲聊仍 low
  assert.equal(classifyWithInFlight("哈哈好的", [], [
    { complexity: "high", fromUserId: "u1", receivedAt: t0, repliedAt: "2026-12-24T03:25:30.000Z" },
  ], { fromUserId: "u1", receivedAt: followUpAt }), "low");
  // 超过 15 分钟窗口的陈年未回复 high 不污染
  assert.equal(classifyWithInFlight("哈哈好的", [], [
    { complexity: "high", fromUserId: "u1", receivedAt: "2026-12-24T02:00:00.000Z", repliedAt: null },
  ], { fromUserId: "u1", receivedAt: followUpAt }), "low");
  // 其他用户的在途 high 不影响本条
  assert.equal(classifyWithInFlight("哈哈好的", [], [
    { complexity: "high", fromUserId: "u2", receivedAt: t0, repliedAt: null },
  ], { fromUserId: "u1", receivedAt: followUpAt }), "low");
});

test("索取链接/出处整类是 high（2026-12-27 巡检样本）", () => {
  assert.equal(classifyComplexity("发链接给我围观一下", []), "high");
  assert.equal(classifyComplexity("链接给我", []), "high");
  assert.equal(classifyComplexity("以后巡检时间调到上午十点", []), "high");
  assert.equal(classifyComplexity("把晚报改到九点发", []), "high");
  assert.equal(classifyComplexity("定时任务改一下", []), "high");
  assert.equal(classifyComplexity("出处发我一下", []), "high");
  assert.equal(classifyComplexity("哈哈好的", []), "low");
});
