// v2.14.0 suggest_prompt 自动建议自测
import assert from "node:assert";
import { normalizeSuggest } from "./qq.mjs";

// 基本：字符串数组 -> [{text}]
assert.deepEqual(normalizeSuggest(["看到了", "不错", "先不用"]),
  [{ text: "看到了" }, { text: "不错" }, { text: "先不用" }]);
// {text} 数组同样接受
assert.deepEqual(normalizeSuggest([{ text: "继续" }]), [{ text: "继续" }]);
// 空/空白过滤、全空返回 undefined（不带字段）
assert.deepEqual(normalizeSuggest(["", "  ", "好"]), [{ text: "好" }]);
assert.equal(normalizeSuggest(["", " "]), undefined);
assert.equal(normalizeSuggest(undefined), undefined);
assert.equal(normalizeSuggest("不是数组"), undefined);
assert.equal(normalizeSuggest([]), undefined);
// 超长截断 20 字
const long = "一二三四五六七八九十一二三四五六七八九十多余";
assert.equal(normalizeSuggest([long])[0].text.length, 20);
// 封顶 3 条 + 去重
assert.equal(normalizeSuggest(["a", "b", "c", "d"]).length, 3);
assert.deepEqual(normalizeSuggest(["好", "好", "行"]), [{ text: "好" }, { text: "行" }]);
// 首尾空白修剪
assert.deepEqual(normalizeSuggest([" 继续 "]), [{ text: "继续" }]);

console.log("test-v214 suggest_prompt OK");
