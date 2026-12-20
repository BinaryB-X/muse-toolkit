// 出站富媒体准备（v2.9.1）：官方上传接口 file_type=1 只认 png/jpg，
// webp/gif/bmp 直传报 850019 不支持格式（表情包库约 43% 是 webp，send-meme 随机抽必中招）。
// 本地图片非 png/jpg 时用 ffmpeg 转 png（动图取首帧）缓存到 state/media-out/。
import { readFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const STATE = join(dirname(fileURLToPath(import.meta.url)), "..", "state");

export function sniffImageFormat(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("ascii", 0, 6))) return "gif";
  if (buf.length >= 2 && buf.toString("ascii", 0, 2) === "BM") return "bmp";
  return "unknown";
}

// 返回 { path, format, converted }；png/jpg 原样，非此转 png 缓存
export function prepareImageForQQ(source) {
  const buf = readFileSync(source);
  const format = sniffImageFormat(buf);
  if (format === "png" || format === "jpg") return { path: source, format, converted: false };
  if (format === "unknown") throw new Error(`无法识别图片格式（${basename(source)}），QQ 富媒体图片只支持 png/jpg`);
  const dir = join(STATE, "media-out");
  mkdirSync(dir, { recursive: true });
  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 16);
  const out = join(dir, `${hash}.png`);
  if (!existsSync(out)) {
    // -frames:v 1 动图取首帧；-y 覆盖半成品
    execFileSync("ffmpeg", ["-y", "-v", "error", "-i", source, "-frames:v", "1", out], { timeout: 30000 });
  }
  return { path: out, format, converted: true };
}

// 出站账本：只记场景/类型/格式/成败/错误码，不记 file_info/token/目标 id
export function logOutbound(entry) {
  try {
    appendFileSync(join(STATE, "outbound.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
  } catch {}
}
