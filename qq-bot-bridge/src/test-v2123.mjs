// v2.12.3 自测：file 类附件（content_type="file"）按文件名判 kind/ext，不再被跳过
import assert from "node:assert";
import { attachmentKind, attachmentExt } from "./media.mjs";

// Master 实测样本：以「文件」发送的视频
assert.equal(attachmentKind({ content_type: "file", filename: "VID_20230205_101307.mp4" }), "video");
assert.equal(attachmentExt({ content_type: "file", filename: "VID_20230205_101307(1).mp4" }), "mp4");
// 文件形式的图片/音频/普通文件
assert.equal(attachmentKind({ content_type: "file", filename: "photo.JPG" }), "image");
assert.equal(attachmentKind({ content_type: "file", filename: "voice.amr" }), "audio");
assert.equal(attachmentKind({ content_type: "file", filename: "doc.pdf" }), "file");
assert.equal(attachmentExt({ content_type: "file", filename: "doc.pdf" }), "pdf");
// 正常 content_type 不受影响
assert.equal(attachmentKind({ content_type: "image/jpeg", filename: "x.jpg" }), "image");
assert.equal(attachmentKind({ content_type: "video/mp4", filename: "x.mp4" }), "video");
assert.equal(attachmentExt({ content_type: "image/jpeg", filename: "x.whatever" }), "jpg");
// 合并转发文件类
assert.equal(attachmentKind({ content_type: "application/octet-stream", filename: "clip.mov" }), "video");
// 无文件名兜底
assert.equal(attachmentKind({ content_type: "file", filename: null }), "file");
assert.equal(attachmentExt({ content_type: "file", filename: null }), "bin");
console.log("test-v2123 all passed");
