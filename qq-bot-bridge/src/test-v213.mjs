// v2.13.0 自测：分片上传（mock api/put）+ 语音转录（腾讯 ASR 优先/STT 回退/失败留痕）
import assert from "node:assert";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { chunkedUpload, parsePrepareResponse, computeFileHashes } from "./chunked-upload.mjs";
import { qqAsrText, isVoiceAttachment, transcribeAttachment } from "./voice.mjs";

const dir = mkdtempSync(join(tmpdir(), "qqchunk-"));
const file = join(dir, "big.bin");
const data = Buffer.alloc(2500, 7); // 3 片 × 1000
writeFileSync(file, data);

// hashes
const h = computeFileHashes(file, data.length);
assert.equal(h.md5, createHash("md5").update(data).digest("hex"));
assert.equal(h.md5_10m, h.md5); // 小文件 md5_10m=全量 md5

// parsePrepareResponse 两种包裹
assert.equal(parsePrepareResponse({ upload_id: "u1", block_size: 1000, parts: [{ part_index: 1, presigned_url: "https://x/1" }] }).upload_id, "u1");
assert.equal(parsePrepareResponse({ data: { upload_id: "u2", block_size: 1000, part_list: [{ index: 1, url: "https://x/1" }] } }).parts[0].index, 1);
assert.throws(() => parsePrepareResponse({}), /缺 upload_id/);

// 全流程 mock：prepare→3×PUT→part_finish（第2片先 40093001 一次）→files
const calls = [];
let finish2 = 0;
const api = async (path, opts) => {
  const body = JSON.parse(opts.body); calls.push([path, body]);
  if (path.endsWith("/upload_prepare")) {
    assert.equal(body.file_size, 2500); assert.equal(body.md5, h.md5);
    return { upload_id: "up1", block_size: 1000, concurrency: 2, retry_timeout: 10,
      parts: [1, 2, 3].map(i => ({ part_index: i, presigned_url: `https://cos.example/${i}`, block_size: 1000 })) };
  }
  if (path.endsWith("/upload_part_finish")) {
    if (body.part_index === 2 && finish2++ === 0) throw new Error("QQ API 失败 code=40093001");
    assert.equal(body.md5, createHash("md5").update(data.subarray((body.part_index - 1) * 1000, (body.part_index - 1) * 1000 + body.block_size)).digest("hex"));
    return {};
  }
  if (path.endsWith("/files")) { assert.equal(body.upload_id, "up1"); return { file_info: "FI-OK" }; }
  throw new Error("unexpected " + path);
};
const puts = [];
const put = async (url, buf) => { puts.push([url, buf.length]); return { status: 200 }; };
const fi = await chunkedUpload({ scene: "group", target: "g1", fileType: 4, path: file, fileName: "big.bin", api, put });
assert.equal(fi, "FI-OK");
assert.deepEqual(puts.map(p => p[1]).sort((a, b) => a - b), [500, 1000, 1000]);

// 日额度 40093002 不重试明确报错
await assert.rejects(
  chunkedUpload({ scene: "c2c", target: "u", fileType: 2, path: file, fileName: "big.bin",
    api: async () => { throw new Error("code=40093002"); }, put }),
  /今日上传额度已用完/);
// 超平台上限 850031
await assert.rejects(
  chunkedUpload({ scene: "c2c", target: "u", fileType: 2, path: file, fileName: "big.bin",
    api: async () => { throw new Error("code=850031"); }, put }),
  /平台大小上限/);

// 语音：腾讯 ASR 优先（不调 STT）
assert.equal(qqAsrText({ asr_refer_text: " 你好 " }), "你好");
assert.equal(qqAsrText({ asr_refer_text: "  " }), null);
assert.ok(isVoiceAttachment({ content_type: "audio/amr" }));
let sttCalled = false;
const t1 = await transcribeAttachment({ content_type: "audio/amr", asr_refer_text: "晚上吃啥" },
  { sttRunner: (p, cb) => { sttCalled = true; cb(null, "x", ""); } });
assert.equal(t1.transcript, "晚上吃啥"); assert.equal(t1.transcriptSource, "qq-asr"); assert.equal(sttCalled, false);

// STT 回退（mock runner）
const wav = join(dir, "v.wav"); writeFileSync(wav, Buffer.alloc(100));
const t2 = await transcribeAttachment({ content_type: "audio/wav", localPath: wav },
  { sttRunner: (p, cb) => cb(null, "回退转录成功\n", "") });
assert.equal(t2.transcript, "回退转录成功"); assert.equal(t2.transcriptSource, "groq-whisper");

// STT 失败留痕不抛
const t3 = await transcribeAttachment({ content_type: "audio/wav", localPath: wav },
  { sttRunner: (p, cb) => cb(new Error("boom"), "", "HTTP 429") });
assert.match(t3.transcriptError, /转录失败/); assert.equal(t3.transcript, undefined);

// 无 ASR 未落盘
const t4 = await transcribeAttachment({ content_type: "audio/amr" }, { sttRunner: (p, cb) => cb(null, "x", "") });
assert.match(t4.transcriptError, /未落盘/);

console.log("test-v213 all passed");
