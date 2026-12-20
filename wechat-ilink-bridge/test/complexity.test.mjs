import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyComplexity, batchComplexity } from "../src/complexity.mjs";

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

test("短闲聊 low、附件 high、批次任一 high 整批 high", () => {
  assert.equal(classifyComplexity("对咯，收集信息又不违法", []), "low"); // 讨论而非指令
  assert.equal(classifyComplexity("哈哈好的", []), "low");
  assert.equal(classifyComplexity("哈哈", [{ kind: "image" }]), "high");
  assert.equal(batchComplexity([{ text: "哈哈" }, { text: "去看看" }]), "high");
  assert.equal(batchComplexity([{ text: "哈哈" }, { text: "早安" }]), "low");
});
