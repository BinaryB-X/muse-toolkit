// v2.14.2 回调按钮：data 编解码、同组幂等、INTERACTION_CREATE→inbox 记录
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeButtonData, parseButtonData, claimButtonGroup, interactionToInbox } from "./interaction.mjs";

assert.deepEqual(parseButtonData(encodeButtonData("g123", "上:150元")), { groupId: "g123", choice: "上:150元" });
assert.deepEqual(parseButtonData("裸选择", "msg1"), { groupId: "msg1", choice: "裸选择" });
assert.equal(parseButtonData(""), null);
assert.equal(parseButtonData("neko_cb:onlygroup"), null);

// 同组只处理第一次：首点 true，同组另一按钮/重复点击 false，异组 true
const ledger = join(mkdtempSync(join(tmpdir(), "qqbtn-")), "groups.json");
assert.equal(claimButtonGroup("g1", "不错", "i1", ledger), true);
assert.equal(claimButtonGroup("g1", "先不用", "i2", ledger), false);
assert.equal(claimButtonGroup("g1", "不错", "i1", ledger), false);
assert.equal(claimButtonGroup("g2", "先不用", "i3", ledger), true);

// C2C 事件 → inbox：text=选择、eventId=外层 id、interactionId=d.id
const rec = interactionToInbox({ id: "evt-outer-1", t: "INTERACTION_CREATE", d: {
  id: "inter-1", type: 11, scene: "c2c", chat_type: 2, user_openid: "U1", message_id: "M1",
  data: { type: 11, resolved: { button_id: "g1_1", button_data: encodeButtonData("g1", "不错") } },
}}, { username: "Master", role: "master", label: "Master（群主）" });
assert.equal(rec.id, "interaction-inter-1");
assert.equal(rec.scene, "c2c");
assert.equal(rec.kind, "button_choice");
assert.equal(rec.text, "不错");
assert.equal(rec.eventId, "evt-outer-1");
assert.equal(rec.user_openid, "U1");
assert.equal(rec.buttonChoice.groupId, "g1");
// 群聊事件
const grec = interactionToInbox({ id: "evt2", d: { id: "inter-2", type: 11, scene: "group", chat_type: 1,
  group_openid: "G1", group_member_openid: "GM1",
  data: { resolved: { button_id: "g9_2", button_data: encodeButtonData("g9", "取消") } } } });
assert.equal(grec.scene, "group");
assert.equal(grec.group_openid, "G1");
assert.equal(grec.author.id, "GM1");
// 非按钮/频道不注入
assert.equal(interactionToInbox({ id: "e", d: { id: "x", type: 12, scene: "c2c", user_openid: "U" } }), null);
assert.equal(interactionToInbox({ id: "e", d: { id: "x", type: 11, scene: "guild", data: { resolved: { button_data: "a" } } } }), null);

console.log("test-v2142 callback OK");
