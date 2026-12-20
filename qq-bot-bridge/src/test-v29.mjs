// v2.9.0 自测：faceType 解析、单独@分类口径、hook hold jq 逻辑等价校验
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { parseFaceTags } from "./face.mjs";

// 实测样本：ext 解码 {"text":"[偷看]"}
const ext = Buffer.from(JSON.stringify({ text: "[偷看]" })).toString("base64");
const r1 = parseFaceTags(`<faceType=6,faceId="0",ext="${ext}">`);
assert.equal(r1.displayText, "[表情包：偷看]");
assert.deepEqual(r1.faces, [{ faceType: 6, faceId: "0", name: "偷看" }]);
// 无 ext / 坏 ext 不崩
assert.equal(parseFaceTags('<faceType=1,faceId="14">').displayText, "[表情包]");
assert.equal(parseFaceTags('<faceType=6,faceId="0",ext="!!!notbase64json">').displayText, "[表情包]");
// 图文混排
assert.equal(parseFaceTags(`看这个<faceType=6,faceId="0",ext="${ext}">哈哈`).displayText, "看这个[表情包：偷看]哈哈");
// 普通文本不变
assert.equal(parseFaceTags("表情包你能收到吗？").displayText, "表情包你能收到吗？");

// hook hold jq：全 bare_mention 未过期 -> 返回 holdUntil；混入后续消息 -> 空（立即唤醒合并）
const jqProg = '[.messages[]? | select((.forwardedAt // null) == null and (.repliedAt // null) == null)] | if length>0 and all(.kind == "bare_mention") then ([.[].holdUntil // empty] | max // "") else "" end';
const run = (obj) => execFileSync("jq", ["-r", jqProg], { input: JSON.stringify(obj) }).toString().trim();
const hold = new Date(Date.now() + 10_000).toISOString();
assert.equal(run({ messages: [{ kind: "bare_mention", holdUntil: hold }] }), hold);
assert.equal(run({ messages: [{ kind: "bare_mention", holdUntil: hold }, { kind: "text", text: "[表情包：偷看]" }] }), "");
assert.equal(run({ messages: [{ kind: "text", text: "hi" }] }), "");
assert.equal(run({ messages: [] }), "");
console.log("test-v29 all passed");
