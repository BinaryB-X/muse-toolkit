// v2.13.1 大师 #006 Review 落地自测
import assert from "node:assert";
import { writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePrepareResponse, chunkedUpload, DEFAULT_UPLOAD_LIMIT } from "./chunked-upload.mjs";
import { transcribeAttachment } from "./voice.mjs";
import { assertPublicUrl } from "./media.mjs";

// 并发封顶3 / retry_timeout 硬上限30
const prep = parsePrepareResponse({ upload_id: "u", block_size: 1000, concurrency: 10, retry_timeout: 600,
  parts: [{ part_index: 1, presigned_url: "https://cos.example/1" }] });
assert.equal(prep.concurrency, 3); assert.equal(prep.retry_timeout, 30);
assert.ok(DEFAULT_UPLOAD_LIMIT <= 50 * 1024 * 1024);

// PUT 403 不重试
const dir = mkdtempSync(join(tmpdir(), "qq006-"));
const file = join(dir, "big.bin"); writeFileSync(file, Buffer.alloc(2500, 7));
let putCalls = 0;
await assert.rejects(chunkedUpload({ scene: "group", target: "g", fileType: 4, path: file, fileName: "big.bin",
  api: async (path) => path.endsWith("/upload_prepare")
    ? { upload_id: "up403", block_size: 2500, concurrency: 1, retry_timeout: 5,
        parts: [{ part_index: 1, presigned_url: "https://cos.example/1", block_size: 2500 }] } : {},
  put: async () => { putCalls++; throw new Error("COS PUT 返回 403: expired"); },
  log: () => {} }), /403/);
assert.equal(putCalls, 1);

// 语音默认不外发（无 QQ_STT=1、无注入 runner）
delete process.env.QQ_STT;
const wav = join(dir, "v.wav"); writeFileSync(wav, Buffer.alloc(100));
const t = await transcribeAttachment({ content_type: "audio/wav", localPath: wav });
assert.match(t.transcriptError, /腾讯未提供文字转录/);
assert.equal(t.transcript, undefined);

// SSRF 私网拦截 / 公网放行
for (const bad of ["http://127.0.0.1/x", "http://10.0.0.1/x", "http://172.16.0.1/x",
  "http://192.168.1.1/x", "http://169.254.169.254/latest/meta-data", "http://localhost/x", "file:///etc/passwd"])
  assert.throws(() => assertPublicUrl(bad), /拦截|不允许/, bad);
assert.equal(assertPublicUrl("https://multimedia.nt.qq.com.cn/x").hostname, "multimedia.nt.qq.com.cn");

console.log("test-v2131 all passed");
