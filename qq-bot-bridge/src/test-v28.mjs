// v2.8.0 自测：控制字符清洗 / 码点安全分段 / 引用解析与本地回查
import assert from "node:assert";
import { cleanOutbound, chunkLong, segmentText, cpLen } from "./pipeline.mjs";
import { parseQuote, resolveQuoteLocal } from "./quote.mjs";

// 控制字符/ANSI/脚手架/孤立代理对
assert.equal(cleanOutbound("你好\x00\x07\x1b[31m红\x1b[0m世界"), "你好红世界");
assert.equal(cleanOutbound("<think>内部</think>正文"), "正文");
assert.equal(cleanOutbound("a\u200bb\ufeffc\ufffdd"), "abcd");
assert.equal(cleanOutbound("孤立\ud83d代理\ude00对"), "孤立代理对");
assert.equal(cleanOutbound("保留\n换行\t制表"), "保留\n换行\t制表");
assert.equal(cleanOutbound("emoji👩‍👩‍👧‍👦保留"), "emoji👩‍👩‍👧‍👦保留"); // ZWJ 不误删

// 分段不切坏代理对
const long = "😀".repeat(2000);
const chunks = chunkLong(long, 1800);
assert.equal(chunks.join(""), long);
assert.ok(chunks.every(c => cpLen(c) <= 1800));
assert.ok(segmentText("好。".repeat(200)).length >= 1);

// 引用：msg_elements 103 + message_scene.ext（官方入站口径）
const d = {
  content: "这个怎么说", message_type: 103,
  message_scene: { ext: ["msg_idx=REFIDX_new==", "ref_msg_idx=REFIDX_old=="] },
  msg_elements: [{ msg_idx: "REFIDX_old==", message_type: 103, content: "被引用的原文", attachments: [{ content_type: "image/png", url: "https://x/y.png" }] }],
};
const q = parseQuote(d);
assert.equal(q.msgIdx, "REFIDX_new==");
assert.equal(q.quote.refIdx, "REFIDX_old==");
assert.equal(q.quote.content, "被引用的原文");
assert.equal(q.quote.attachments.length, 1);
// 嵌套引用元素
assert.equal(parseQuote({ msg_elements: [{ message_type: 101, msg_elements: [{ message_type: 103, content: "嵌套" }] }] }).quote.content, "嵌套");
// 无引用
assert.equal(parseQuote({ content: "普通" }).quote, null);
// 只有 ref 无内容 -> 本地回查 / 查不到标注
const refOnly = parseQuote({ message_scene: { ext: ["ref_msg_idx=REFIDX_a=="] } }).quote;
assert.equal(resolveQuoteLocal(refOnly, [{ msgIdx: "REFIDX_a==", text: "本地原文", author: { username: "姐姐" } }]).content, "本地原文");
assert.equal(resolveQuoteLocal(refOnly, [{ replyRefIdx: "REFIDX_a==", replyText: "机器人旧回复" }]).content, "机器人旧回复");
assert.equal(resolveQuoteLocal(refOnly, []).source, "not_in_local");
console.log("v2.8.0 self-test all passed");
import { describeInbound } from "./quote.mjs";
assert.equal(describeInbound({content:"",message_type:103,msg_elements:[{message_type:103}]},"",{content:"x"}).kind,"quote_only");
assert.equal(describeInbound({content:"",attachments:[{content_type:"image/png"}]},"",null).kind,"attachment_only");
assert.equal(describeInbound({content:""},"",null).kind,"empty_unknown");
assert.equal(describeInbound({content:"hi"},"hi",null).kind,"text");
console.log("empty-kind tests passed");
