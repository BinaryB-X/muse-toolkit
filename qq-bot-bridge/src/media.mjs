// 入站附件落盘（v2.9.0 起）：官方附件 URL 带时效签名，守护收到即下载到
// state/media/，inbox 记录 localPath，worker 用 muse.read 直接看图/帧。
// 出网走沙盒统一代理（https_proxy），与网关连接一致。
//
// v2.12.3（Master 实测反馈「优化一下接收」）：
// - 根因：以「文件」形式发送的视频/图片，官方 content_type 是字面量 "file"
//   （不是 video/mp4），旧过滤器只认 image/*、video/*，这类附件被直接跳过、
//   从未下载，worker 只看到文件名。现按 content_type + 文件名扩展名判 kind，
//   file 类一律落盘，视频抽帧、图片直读。
// - 图片下载此前 20s 硬超时即放弃（实测连超时两次）：图片放宽 45s、
//   视频/文件 60s，超时/网络错误自动重试 1 次；守护是异步下载不阻塞回复，
//   worker fetch-media 兜底时最坏多等一轮，但能拿到图。
// - 上限：图片 15MB，视频/文件/音频 64MB（文件视频常超旧 10MB 上限）。
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import https from "node:https";
import http from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";
import { STATE } from "./qq.mjs";
import { getMessage, updateMessage } from "./inbox.mjs";
import { execFileSync } from "node:child_process";
import { qqAsrText, transcribeAttachment } from "./voice.mjs";

export const MEDIA_DIR = join(STATE, "media");
const EXT_BY_TYPE = { "image/gif": "gif", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/ogg": "ogg", "audio/amr": "amr" };
const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "webm", "avi", "m4v", "3gp"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "amr", "m4a", "silk", "flac", "aac"]);

// 附件真实类型：content_type 优先；官方 file 类（content_type="file"）看文件名扩展名。
export function attachmentKind(a) {
  const ct = String(a?.content_type || "").toLowerCase();
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("audio/")) return "audio";
  const ext = extname(String(a?.filename || "")).slice(1).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "file";
}
export function attachmentExt(a) {
  const byType = EXT_BY_TYPE[String(a?.content_type || "").toLowerCase()];
  if (byType) return byType;
  const ext = extname(String(a?.filename || "")).slice(1).toLowerCase().replace(/[^a-z0-9]/g, "");
  return ext || "bin";
}
function limitsFor(kind) {
  return kind === "image"
    ? { maxBytes: 15 * 1024 * 1024, deadlineMs: 45_000 }
    : { maxBytes: 64 * 1024 * 1024, deadlineMs: 60_000 };
}

export function downloadUrl(url, opts = {}) { return download(url, opts); }
// 大师 #006：入站媒体 SSRF 私网校验（字面 IP/localhost/元数据地址拦截，重定向逐跳复检）
export function assertPublicUrl(url) {
  let u; try { u = new URL(url); } catch { throw new Error("附件 URL 非法"); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error(`附件 URL 协议不允许: ${u.protocol}`);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  const priv = host === "localhost" || host.endsWith(".local") || host === "::1"
    || host.startsWith("fe80:") || host.startsWith("fc") && host.includes(":") || host.startsWith("fd") && host.includes(":")
    || (v4 && (v4[1] === "127" || v4[1] === "10" || v4[1] === "0"
      || (v4[1] === "172" && +v4[2] >= 16 && +v4[2] <= 31)
      || (v4[1] === "192" && v4[2] === "168")
      || (v4[1] === "169" && v4[2] === "254")));
  if (priv) throw new Error(`附件 URL 指向私网/环回/元数据地址，已拦截: ${host}`);
  return u;
}
function download(url, { redirects = 3, maxBytes = 15 * 1024 * 1024, deadlineMs = 45_000 } = {}) {
  try { assertPublicUrl(url); } catch (e) { return Promise.reject(e); }
  return new Promise((resolve, reject) => {
    const proxy = process.env.https_proxy || process.env.HTTPS_PROXY;
    const lib = url.startsWith("https:") ? https : http;
    const agent = proxy && url.startsWith("https:") ? new HttpsProxyAgent(proxy) : null;
    const req = lib.get(url, { ...(agent ? { agent } : {}), headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36", Accept: "*/*" } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).href, { redirects: redirects - 1, maxBytes, deadlineMs }));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = []; let size = 0;
      res.on("data", (c) => { size += c.length; if (size > maxBytes) { req.destroy(new Error(`附件超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`)); } else chunks.push(c); });
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    // 硬截止：socket inactivity 超时会被慢速滴流重置，到点直接断。
    let settled = false;
    const _resolve = resolve, _reject = reject;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(deadline); fn(v); } };
    let sock = null; req.on("socket", (sk) => { sock = sk; });
    const deadline = setTimeout(() => { try { sock?.destroy(); agent?.destroy(); } catch {} req.destroy(); done(_reject, new Error(`附件下载硬超时 ${Math.round(deadlineMs / 1000)}s`)); }, deadlineMs);
    req.on("error", (e) => done(_reject, e));
    resolve = (v) => done(_resolve, v); reject = (e) => done(_reject, e);
  });
}

// 超时/网络错误重试 1 次（代理偶发卡顿）；HTTP 状态错误与超限不重试。
async function downloadWithRetry(url, kind, { deadlineMs, retries = 1 } = {}) {
  const opts = { ...limitsFor(kind), ...(deadlineMs ? { deadlineMs } : {}) };
  try { return await download(url, opts); }
  catch (e) {
    if (retries <= 0 || /^HTTP |超过 .* 上限/.test(e.message)) throw e;
    return download(url, opts);
  }
}

function extractFrame(path, ext) {
  const frame = path.slice(0, -(ext.length + 1)) + ".frame.jpg";
  if (existsSync(frame)) return frame;
  // 先取第 10 帧避开黑场/首帧空白；短视频取不到再退到 0.5s 处一帧。
  for (const args of [
    ["-y", "-v", "error", "-i", path, "-vf", "select='eq(n\\,10)'", "-vframes", "1", frame],
    ["-y", "-v", "error", "-ss", "0.5", "-i", path, "-vframes", "1", frame],
  ]) {
    try { execFileSync("ffmpeg", args, { timeout: 15_000 }); } catch {}
    if (existsSync(frame)) return frame;
  }
  return null;
}

// 下载一条消息的附件并回写 localPath（v2.12.2：并发3+增量回写+图片优先；
// v2.12.3：file 类附件也下载，按 kind 排序 image > video > audio > file）。
export async function fetchMessageMedia(msgId, maxFetch = Infinity, opts = {}) {
  const rec = getMessage(msgId);
  if (!rec?.attachments?.length) return rec?.attachments || [];
  mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });
  // 语音转录 v2.13.0：腾讯 asr_refer_text 立即可见（不等下载）；无 ASR 的音频落盘后 STT 回退
  const atts = rec.attachments.map((a) => {
    const kind = attachmentKind(a);
    const asr = kind === "audio" ? qqAsrText(a) : null;
    return { ...a, kind, ...(asr && !a.transcript ? { transcript: asr, transcriptSource: "qq-asr" } : {}) };
  });
  updateMessage(msgId, { attachments: atts });
  const rank = { image: 0, video: 1, audio: 2, file: 3 };
  const order = atts.map((a, i) => [a, i])
    .filter(([a]) => a.url
      && !(a.localPath && existsSync(a.localPath) && (a.kind !== "video" && a.content_type !== "image/gif" || a.framePath)))
    .sort((x, y) => rank[x[0].kind] - rank[y[0].kind])
    .slice(0, maxFetch);
  let cursor = 0;
  async function worker() {
    while (cursor < order.length) {
      const [a, i] = order[cursor++];
      try {
        const buf = await downloadWithRetry(a.url, a.kind, opts);
        const ext = attachmentExt(a);
        const name = `${createHash("sha256").update(buf).digest("hex").slice(0, 16)}.${ext}`;
        const path = join(MEDIA_DIR, name);
        if (!existsSync(path)) writeFileSync(path, buf, { mode: 0o600 });
        let att = { ...a, localPath: path, bytes: buf.length };
        delete att.downloadError;
        if (a.kind === "video" || a.content_type === "image/gif") {
          const frame = extractFrame(path, ext);
          if (frame) att.framePath = frame;
        }
        if (a.kind === "audio" && !att.transcript) {
          // voice_wav_url 是腾讯预转 wav，优先下它喂 STT（免 SILK 解码）；失败用原文件
          if (a.voice_wav_url) {
            try {
              const wav = await downloadWithRetry(a.voice_wav_url, "audio", opts);
              const wavPath = join(MEDIA_DIR, `${createHash("sha256").update(wav).digest("hex").slice(0, 16)}.wav`);
              if (!existsSync(wavPath)) writeFileSync(wavPath, wav, { mode: 0o600 });
              att = { ...att, wavLocalPath: wavPath };
            } catch {}
          }
          att = await transcribeAttachment(att, opts);
        }
        atts[i] = att;
      } catch (e) {
        atts[i] = { ...a, downloadError: e.message };
      }
      updateMessage(msgId, { attachments: atts }); // 增量回写，先落盘的先可见
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, order.length) }, worker));
  // 已落盘但未转录的音频（旧记录/上次 STT 失败）补转一轮
  for (let i = 0; i < atts.length; i++) {
    if (atts[i].kind === "audio" && !atts[i].transcript && atts[i].localPath)
      atts[i] = await transcribeAttachment(atts[i], opts);
  }
  updateMessage(msgId, { attachments: atts });
  return atts;
}
