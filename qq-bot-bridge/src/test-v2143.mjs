// v2.14.3 按钮前置 ACK：文案生成 + 发送判定（单聊/开关/幂等）
import assert from "node:assert";
import { buttonAckText } from "./ack.mjs";
import { shouldButtonAck, interactionToInbox, encodeButtonData } from "./interaction.mjs";

assert.equal(buttonAckText("不错"), "收到啦，选了「不错」，我这就处理~");
assert.equal(buttonAckText("  先不用 "), "收到啦，选了「先不用」，我这就处理~");
assert.equal(buttonAckText(""), "收到啦，我这就处理~");
assert.equal(buttonAckText(null), "收到啦，我这就处理~");
assert.ok(buttonAckText("选".repeat(50)).length < 50, "超长选择应截断");

const rec = interactionToInbox({ id: "evt1", d: { id: "i1", type: 11, scene: "c2c", chat_type: 2,
  user_openid: "U1", data: { resolved: { button_data: encodeButtonData("g1", "不错") } } } });
assert.equal(shouldButtonAck(rec, true, true), true, "单聊首次点击应 ACK");
assert.equal(shouldButtonAck(rec, false, true), false, "ACK 关闭不发");
assert.equal(shouldButtonAck(rec, true, false), false, "重复 interaction 未落 inbox 不发");
assert.equal(shouldButtonAck({ ...rec, ackAt: new Date().toISOString() }, true, true), false, "已 ACK 不重复发");
const grec = interactionToInbox({ id: "evt2", d: { id: "i2", type: 11, scene: "group", chat_type: 1,
  group_openid: "G1", group_member_openid: "GM1",
  data: { resolved: { button_data: encodeButtonData("g2", "取消") } } } });
assert.equal(shouldButtonAck(grec, true, true), false, "群聊按钮不开 ACK 防刷屏");
assert.equal(shouldButtonAck(null, true, true), false);

console.log("test-v2143 button-ack OK");
