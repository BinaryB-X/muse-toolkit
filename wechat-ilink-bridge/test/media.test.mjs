import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AesEcbStreamDecryptor,
  decryptAesEcb,
  detectImageExtension,
  downloadInboundImage,
  downloadInboundImageToFile,
  encryptAesEcb,
  mapWithConcurrency,
  parseAesKey,
  sendImageFile,
} from "../src/media.mjs";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("fake-png-body"),
]);

test("parses both aes_key encodings and round-trips AES-128-ECB", () => {
  const key = Buffer.from("0123456789abcdef", "utf8");
  assert.deepEqual(parseAesKey(key.toString("base64")), key);
  assert.deepEqual(parseAesKey(Buffer.from(key.toString("hex"), "utf8").toString("base64")), key);
  assert.deepEqual(decryptAesEcb(encryptAesEcb(PNG, key), key), PNG);
  assert.throws(() => parseAesKey(Buffer.from("short").toString("base64")));
});

test("detects image extensions from magic bytes", () => {
  assert.equal(detectImageExtension(PNG), "png");
  assert.equal(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "jpg");
  assert.equal(detectImageExtension(Buffer.from("not an image")), "bin");
});

test("downloads and decrypts an inbound image item", async () => {
  const key = Buffer.from("0123456789abcdef", "utf8");
  const ciphertext = encryptAesEcb(PNG, key);
  let requestedUrl = "";
  const fetchImpl = async (url) => {
    requestedUrl = String(url);
    return new Response(new Uint8Array(ciphertext), { status: 200 });
  };
  const item = {
    type: 2,
    image_item: {
      aeskey: key.toString("hex"),
      media: { encrypt_query_param: "param-1" },
    },
  };
  const image = await downloadInboundImage(item, { fetchImpl });
  assert.deepEqual(image.buffer, PNG);
  assert.equal(image.extension, "png");
  assert.match(requestedUrl, /novac2c\.cdn\.weixin\.qq\.com\/c2c\/download\?encrypted_query_param=param-1/);
  assert.equal(await downloadInboundImage({ type: 2, image_item: {} }, { fetchImpl }), null);
});

test("uploads and sends an image message", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilink-media-"));
  const filePath = path.join(dir, "avatar.png");
  fs.writeFileSync(filePath, PNG);
  const posts = [];
  const client = {
    async post(endpoint, body) {
      posts.push({ endpoint, body });
      if (endpoint === "ilink/bot/getuploadurl") return { upload_param: "up-1" };
      return { ret: 0 };
    },
  };
  let uploadUrl = "";
  const fetchImpl = async (url, options) => {
    uploadUrl = String(url);
    assert.equal(options.method, "POST");
    return new Response("", { status: 200, headers: { "x-encrypted-param": "down-1" } });
  };
  await sendImageFile(client, {
    toUserId: "user-1",
    contextToken: "ctx",
    filePath,
    fetchImpl,
  });
  assert.match(uploadUrl, /\/c2c\/upload\?encrypted_query_param=up-1&filekey=[0-9a-f]{32}/);
  assert.equal(posts[0].body.media_type, 1);
  assert.equal(posts[0].body.no_need_thumb, true);
  const sendBody = posts[1].body;
  assert.equal(sendBody.msg.context_token, "ctx");
  assert.equal(sendBody.msg.item_list[0].type, 2);
  assert.equal(sendBody.msg.item_list[0].image_item.media.encrypt_query_param, "down-1");
  assert.equal(sendBody.msg.item_list[0].image_item.media.encrypt_type, 1);
  // aes_key is base64 of the 32-char hex key string.
  assert.match(Buffer.from(sendBody.msg.item_list[0].image_item.media.aes_key, "base64").toString("utf8"), /^[0-9a-f]{32}$/);
});

test("streaming ECB decryptor handles odd chunk sizes and validates padding", () => {
  const key = Buffer.from("0123456789abcdef", "utf8");
  const plaintext = Buffer.concat([PNG, Buffer.alloc(1000, 7)]);
  const ciphertext = encryptAesEcb(plaintext, key);
  const decryptor = new AesEcbStreamDecryptor(key);
  const parts = [];
  let offset = 0;
  for (const size of [1, 15, 16, 17, 3, 64, 31]) {
    parts.push(decryptor.update(ciphertext.subarray(offset, offset + size)));
    offset += size;
  }
  parts.push(decryptor.update(ciphertext.subarray(offset)));
  parts.push(decryptor.final());
  assert.deepEqual(Buffer.concat(parts), plaintext);

  const corrupted = Buffer.from(ciphertext);
  corrupted[corrupted.length - 1] ^= 0xff;
  const bad = new AesEcbStreamDecryptor(key);
  bad.update(corrupted);
  assert.throws(() => bad.final(), /padding/);
});

test("streams download to file, retrying transient CDN 500s", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilink-media-"));
  const key = Buffer.from("0123456789abcdef", "utf8");
  const ciphertext = encryptAesEcb(PNG, key);
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return new Response("boom", { status: 500 });
    // Deliver in tiny chunks to exercise the streaming decryptor.
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < ciphertext.length; i += 5) {
          controller.enqueue(new Uint8Array(ciphertext.subarray(i, i + 5)));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  };
  const item = {
    type: 2,
    image_item: { aeskey: key.toString("hex"), media: { encrypt_query_param: "param-1" } },
  };
  const saved = await downloadInboundImageToFile(item, {
    stateDir: dir,
    messageId: "msg-1",
    index: 0,
    fetchImpl,
    retryBaseDelayMs: 1,
  });
  assert.equal(calls, 2);
  assert.equal(saved.extension, "png");
  assert.equal(saved.bytes, PNG.length);
  assert.deepEqual(fs.readFileSync(path.join(dir, "media", "msg-1-0.png")), PNG);
  assert.equal(fs.statSync(path.join(dir, "media", "msg-1-0.png")).mode & 0o777, 0o600);
  // No temp files left behind.
  assert.deepEqual(fs.readdirSync(path.join(dir, "media")), ["msg-1-0.png"]);
});

test("does not retry CDN 404 and cleans up temp files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilink-media-"));
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response("nope", { status: 404 });
  };
  const item = { type: 2, image_item: { media: { encrypt_query_param: "gone" } } };
  await assert.rejects(
    downloadInboundImageToFile(item, {
      stateDir: dir,
      messageId: "msg-2",
      index: 0,
      fetchImpl,
      retryBaseDelayMs: 1,
    }),
    /HTTP 404/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(fs.readdirSync(path.join(dir, "media")), []);
});

test("mapWithConcurrency bounds parallelism but still overlaps", async () => {
  let active = 0;
  let maxActive = 0;
  const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (value) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12]);
  assert.equal(maxActive, 2);
});
