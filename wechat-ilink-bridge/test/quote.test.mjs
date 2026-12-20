import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseIlinkJson } from "../src/ilink.mjs";
import { parseQuote, resolvePartialQuote, resolveQuoteLocal } from "../src/quote.mjs";

test("lossless id parsing keeps uint64 ids and leaves strings alone", () => {
  const raw =
    '{"msgs":[{"message_id":7539864272045019123,"item_list":[{"type":1,' +
    '"text_item":{"text":"提到 \\"svr_id\\": 123 的文本"},' +
    '"ref_msg":{"svr_id":7539864272045019999}}]}]}';
  const parsed = parseIlinkJson(raw);
  assert.equal(parsed.msgs[0].message_id, "7539864272045019123");
  assert.equal(parsed.msgs[0].item_list[0].ref_msg.svr_id, "7539864272045019999");
  assert.match(parsed.msgs[0].item_list[0].text_item.text, /svr_id/);
  assert.deepEqual(parseIlinkJson(""), {});
  assert.deepEqual(parseIlinkJson('{"ret":0}'), { ret: 0 });
});

test("inline quote body from title and message_item", () => {
  const quote = parseQuote({
    item_list: [
      {
        type: 1,
        text_item: { text: "研究一下这个" },
        ref_msg: {
          title: "免费气象 API qc-meteo",
          message_item: { type: 1, msg_id: "111", text_item: { text: "https://example.com" } },
        },
      },
    ],
  });
  assert.equal(quote.refId, "111");
  assert.equal(quote.content, "免费气象 API qc-meteo | https://example.com");
  assert.equal(quote.source, "inline");
  assert.equal(parseQuote({ item_list: [{ type: 1, text_item: { text: "hi" } }] }), null);
});

test("svr_id-only quote resolves from local inbox and bot replies", () => {
  const messages = [
    { id: "9001", text: "Master 的原话", attachments: [] },
    { id: "9002", text: "问题", replyText: "Neko 的回复", replyMessageId: "8001" },
  ];
  const fromMaster = resolveQuoteLocal(
    parseQuote({ item_list: [{ type: 1, ref_msg: { svr_id: "9001" } }] }),
    messages,
  );
  assert.equal(fromMaster.content, "Master 的原话");
  assert.equal(fromMaster.author, "Master");
  assert.equal(fromMaster.source, "local_inbox");

  const fromBot = resolveQuoteLocal(
    parseQuote({ item_list: [{ type: 1, ref_msg: { svr_id: "8001" } }] }),
    messages,
  );
  assert.equal(fromBot.content, "Neko 的回复");
  assert.equal(fromBot.author, "Neko");

  const missing = resolveQuoteLocal(
    parseQuote({ item_list: [{ type: 1, ref_msg: { svr_id: "4242" } }] }),
    messages,
  );
  assert.equal(missing.content, null);
  assert.equal(missing.source, "not_in_local");
});

test("partial quote resolves substring with md5 check", () => {
  const full = "前文 目标片段 后文";
  const partial = {
    start: "目标",
    end: "片段",
    startindex: 0,
    endindex: 0,
    quotemd5: createHash("md5").update("目标片段", "utf8").digest("hex"),
  };
  assert.equal(resolvePartialQuote(full, partial), "目标片段");
  assert.equal(resolvePartialQuote(full, { ...partial, quotemd5: "0".repeat(32) }), null);

  const quote = resolveQuoteLocal(
    parseQuote({
      item_list: [{ type: 1, ref_msg: { svr_id: "9001", partial_text: partial } }],
    }),
    [{ id: "9001", text: full, attachments: [] }],
  );
  assert.equal(quote.content, "目标片段");
});
