import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ILinkClient,
  JsonStateStore,
  encodeClientVersion,
  extractText,
  isAllowedInbound,
  normalizeLongPollTimeoutMs,
  validateRedirectHost,
} from "../src/ilink.mjs";

test("encodes iLink client version", () => {
  assert.equal(encodeClientVersion("2.4.10"), 0x0002040a);
});

test("validates redirect hosts", () => {
  assert.equal(validateRedirectHost("ilinkai.weixin.qq.com"), "ilinkai.weixin.qq.com");
  assert.equal(validateRedirectHost("evil.example.com"), null);
  assert.equal(validateRedirectHost("weixin.qq.com.evil.com"), null);
});

test("extracts text and enforces allowlist", () => {
  const message = {
    from_user_id: "user-1",
    message_type: 1,
    item_list: [
      { type: 1, text_item: { text: "你好" } },
      { type: 2, image_item: {} },
      { type: 1, text_item: { text: "Kavi" } },
    ],
  };
  assert.equal(extractText(message), "你好\nKavi");
  assert.equal(isAllowedInbound(message, { ilinkUserId: "user-1" }), true);
  assert.equal(isAllowedInbound({ ...message, group_id: "g1" }, { ilinkUserId: "user-1" }), false);
  assert.equal(isAllowedInbound(message, { ilinkUserId: "other" }), false);
});

test("state store writes private files atomically", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilink-state-"));
  const file = path.join(dir, "nested", "account.json");
  const store = new JsonStateStore(file);
  store.write({ ok: true });
  assert.deepEqual(store.read(), { ok: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
});

test("client sends expected QR, updates, and text requests", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    let body;
    if (String(url).includes("get_bot_qrcode")) {
      body = { qrcode: "qr-secret", qrcode_img_content: "https://example.invalid/qr" };
    } else if (String(url).includes("getupdates")) {
      body = { ret: 0, msgs: [], get_updates_buf: "cursor-2" };
    } else {
      body = { ret: 0 };
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const client = new ILinkClient({ token: "bot-secret", fetchImpl });
  await client.fetchQrCode();
  await client.getUpdates("cursor-1");
  await client.sendText({ toUserId: "user-1", text: "收到", contextToken: "ctx" });

  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(calls[1].options.headers.Authorization, "Bearer bot-secret");
  assert.equal(JSON.parse(calls[1].options.body).base_info.bot_agent, "Muse-Kavi/0.1.0");
  const sendBody = JSON.parse(calls[2].options.body);
  assert.equal(sendBody.msg.context_token, "ctx");
  assert.equal(sendBody.msg.item_list[0].text_item.text, "收到");
});

test("honors server longpolling_timeout_ms and treats local timeout as empty round", async () => {
  assert.equal(normalizeLongPollTimeoutMs(35000), 35000);
  assert.equal(normalizeLongPollTimeoutMs(1000), 5000);
  assert.equal(normalizeLongPollTimeoutMs(999999), 120000);
  assert.equal(normalizeLongPollTimeoutMs("nope"), null);

  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    if (call === 1) {
      return new Response(
        JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "c2", longpolling_timeout_ms: 20000 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  };
  const client = new ILinkClient({ token: "bot-secret", fetchImpl });
  await client.getUpdates("c1");
  assert.equal(client.nextLongPollTimeoutMs, 20000);
  const empty = await client.getUpdates("c2");
  assert.equal(empty.ret, 0);
  assert.deepEqual(empty.msgs, []);
  assert.equal(empty.get_updates_buf, "c2");
});

test("getConfig and sendTyping send expected requests", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    const body = String(url).includes("getconfig")
      ? { ret: 0, typing_ticket: "ticket-1" }
      : { ret: 0 };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const client = new ILinkClient({ token: "bot-secret", fetchImpl });
  const config = await client.getConfig({ ilinkUserId: "user-1", contextToken: "ctx" });
  assert.equal(config.typing_ticket, "ticket-1");
  assert.match(calls[0].url, /ilink\/bot\/getconfig$/);
  assert.equal(calls[0].body.ilink_user_id, "user-1");
  assert.equal(calls[0].body.context_token, "ctx");

  await client.sendTyping({ ilinkUserId: "user-1", typingTicket: "ticket-1", status: 1 });
  assert.match(calls[1].url, /ilink\/bot\/sendtyping$/);
  assert.equal(calls[1].body.typing_ticket, "ticket-1");
  assert.equal(calls[1].body.status, 1);
  await assert.rejects(
    client.sendTyping({ ilinkUserId: "user-1", typingTicket: "t", status: 3 }),
    /status must be 1 or 2/,
  );
});
