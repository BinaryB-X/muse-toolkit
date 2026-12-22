// v2.10.0 群聊上下文自测：落档/去重/环形上限/载荷话题链（合成事件序列模拟截图场景）
import assert from "node:assert";
import { appendGroupContext, loadGroupContext, GROUP_CONTEXT_FILE } from "./group-context.mjs";
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";

const backup = existsSync(GROUP_CONTEXT_FILE) ? readFileSync(GROUP_CONTEXT_FILE, "utf8") : null;
try {
  if (existsSync(GROUP_CONTEXT_FILE)) rmSync(GROUP_CONTEXT_FILE);
  // 合成全量事件序列：姐姐质疑原创 -> Master 回应 -> @Neko 解释一下
  const seq = [
    { id: "t1", author: "姐姐", role: "sister", text: "你这个图不是原创吧" },
    { id: "t2", author: "无名小道丶墨", role: "master", text: "他会自己创的" },
    { id: "t3", author: "姐姐", role: "sister", text: "那不会存在抄袭咩" },
    { id: "t4", author: "姐姐", role: "sister", text: "上次谢娜那个ai照片很火的" },
    { id: "t5", author: "无名小道丶墨", role: "master", text: "开源的原图" },
    { id: "t6", author: "Neko", role: "self", self: true, text: "哈哈好" },
    { id: "t7", author: "无名小道丶墨", role: "master", text: "@Neko 你解释一下", mention: true },
  ];
  for (const e of seq) assert.equal(appendGroupContext(e), true);
  assert.equal(appendGroupContext(seq[0]), false, "同 id 去重");
  const ctx = loadGroupContext(15);
  assert.equal(ctx.length, 7);
  assert.equal(ctx[0].author, "姐姐");
  assert.match(ctx.map((c) => c.text).join("|"), /谢娜.*开源的原图.*解释一下/s, "话题链完整");
  assert.equal(ctx.at(-1).mention, true);
  // 环形上限
  for (let i = 0; i < 130; i++) appendGroupContext({ id: "bulk" + i, author: "家人", role: "family", text: "消息" + i });
  const all = loadGroupContext(1000);
  assert.ok(all.length <= 120, `环形上限生效 (${all.length})`);
  assert.equal(all.at(-1).text, "消息129");
  console.log("test-v210 全过：落档/去重/话题链/环形上限");
} finally {
  if (backup != null) writeFileSync(GROUP_CONTEXT_FILE, backup, { mode: 0o600 });
  else if (existsSync(GROUP_CONTEXT_FILE)) rmSync(GROUP_CONTEXT_FILE);
}
