// v2.14.1 keyboard 内嵌按钮自测（v2.14.2 默认回调版+同色，指令版保留）
import assert from "node:assert";
import { buildKeyboard } from "./qq.mjs";

// 默认回调版：spec 里写不同 style 也统一同色 style1（防倾向性配色），同 group_id，visited_label 已选
const kb = buildKeyboard("不错|不错|4;先不用|先不用|0");
assert.equal(kb.content.rows.length, 1);
const [b1, b2] = kb.content.rows[0].buttons;
assert.equal(b1.render_data.style, 1);
assert.equal(b2.render_data.style, 1);
assert.equal(b1.group_id, b2.group_id);
assert.equal(b1.render_data.visited_label, "已选·不错");
assert.equal(b1.action.type, 1);
assert.match(b1.action.data, new RegExp(`^neko_cb:${b1.group_id}:不错$`));
assert.notEqual(b1.id, b2.id);
// 统一改灰框
assert.equal(buildKeyboard("a;b", { style: 0 }).content.rows[0].buttons[1].render_data.style, 0);
// 指令版保留：type2 enter 直发，同样默认同色
const kc = buildKeyboard("不错|不错|4;先不用|先不用|0", { mode: "command" });
assert.deepEqual(kc.content.rows[0].buttons[0].action, { type: 2, permission: { type: 2 }, data: "不错", enter: true });
assert.equal(kc.content.rows[0].buttons[0].render_data.style, 1);
assert.equal(kc.content.rows[0].buttons[1].render_data.style, 1);
// data 缺省=label
const kb2 = buildKeyboard("继续;取消");
assert.match(kb2.content.rows[0].buttons[0].action.data, /:继续$/);
// label 截断 10 字、空过滤、全空 undefined
assert.equal(buildKeyboard("一二三四五六七八九十多余|x|1").content.rows[0].buttons[0].render_data.label.length, 10);
assert.equal(buildKeyboard(""), undefined);
assert.equal(buildKeyboard(undefined), undefined);
assert.equal(buildKeyboard(" ; |x|1"), undefined);
// \n 分行、每行封顶 5
const kb3 = buildKeyboard("a|a|1;b|b|1\\nc|c|3");
assert.equal(kb3.content.rows.length, 2);
assert.equal(kb3.content.rows[1].buttons[0].render_data.style, 1);
const many = buildKeyboard(Array.from({length:7},(_,i)=>`b${i}|b${i}|1`).join(";"));
assert.equal(many.content.rows[0].buttons.length, 5);
// 数组入参
const kb4 = buildKeyboard([{ label: "好", data: "好", style: 4 }]);
assert.equal(kb4.content.rows[0].buttons[0].render_data.style, 1);

console.log("test-v2141 keyboard OK");
