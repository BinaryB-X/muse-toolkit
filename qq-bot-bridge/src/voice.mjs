// 入站语音转录（v2.13.0，Master 2026-12-21 拍板，学 Hermes qqbot 设计）：
// 优先级：腾讯内置 asr_refer_text（免费、零外发）→ STT 回退（Groq Whisper 免费层）。
// 家人语音属 L3（大师 #006/#003 红线）：STT 外发回退默认关闭，显式 QQ_STT=1 才开启。
// 转录结果写附件 transcript/transcriptSource，worker 上下文直接可读；失败留 transcriptError。
import { execFile } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { dirname, join, extname } from "node:path";
import { fileURLToPath } from "node:url";

const STT_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "stt_groq.py");
const STT_OK_EXTS = new Set(["wav", "mp3", "m4a", "ogg", "flac", "webm", "mp4", "mpeg", "mpga"]);

export function isVoiceAttachment(a) {
  const ct = String(a?.content_type || "").toLowerCase();
  if (ct.startsWith("audio/")) return true;
  const ext = extname(String(a?.filename || "")).slice(1).toLowerCase();
  return ["amr", "silk", "m4a", "mp3", "wav", "ogg", "aac", "flac"].includes(ext);
}

// 腾讯内置 ASR 文本（附件字段 asr_refer_text，空串视为无）
export function qqAsrText(a) {
  const t = typeof a?.asr_refer_text === "string" ? a.asr_refer_text.trim() : "";
  return t || null;
}

function runStt(path, runner) {
  return new Promise((resolve, reject) => {
    runner(path, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim().slice(0, 300)));
      const text = String(stdout || "").trim();
      text ? resolve(text) : reject(new Error("STT 返回空文本"));
    });
  });
}
const defaultRunner = (path, cb) =>
  execFile("python3", [STT_SCRIPT, path], { timeout: 130_000 }, cb);

// amr/silk 等 Whisper 不认的格式先 ffmpeg 转 wav；转不了抛错由调用方记 transcriptError
function toWav(path, runner) {
  return new Promise((resolve, reject) => {
    const out = path.replace(/\.[^.]+$/, "") + ".stt.wav";
    if (existsSync(out)) return resolve(out);
    // 大师 #006：ffmpeg 15s 超时防畸形文件挂死
    const run = runner || ((args, cb) => execFile("ffmpeg", args, { timeout: 15_000 }, cb));
    run(["-y", "-v", "error", "-i", path, "-ar", "16000", "-ac", "1", out],
      (err) => err ? reject(new Error(`ffmpeg 转 wav 失败: ${err.message}`)) : resolve(out));
  });
}

// 给单个音频附件补 transcript（原地返回新对象）。opts.sttRunner/ffmpegRunner 可注入单测。
export async function transcribeAttachment(att, opts = {}) {
  if (att.transcript) return att;
  const asr = qqAsrText(att);
  if (asr) return { ...att, transcript: asr, transcriptSource: "qq-asr" };
  if (process.env.QQ_STT !== "1" && !opts.sttRunner)
    return { ...att, transcriptError: "[语音：腾讯未提供文字转录] STT 外发回退默认关闭（QQ_STT=1 显式开启）" };
  const local = att.wavLocalPath || att.localPath;
  if (!local || !existsSync(local))
    return { ...att, transcriptError: "无腾讯 ASR 且语音文件未落盘，无法 STT" };
  let tmpWav = null;
  try {
    const ext = extname(local).slice(1).toLowerCase();
    const sttPath = STT_OK_EXTS.has(ext) ? local : (tmpWav = await toWav(local, opts.ffmpegRunner));
    const text = await runStt(sttPath, opts.sttRunner || defaultRunner);
    return { ...att, transcript: text, transcriptSource: "groq-whisper" };
  } catch (e) {
    return { ...att, transcriptError: `语音转录失败: ${e.message}` };
  } finally {
    if (tmpWav) try { unlinkSync(tmpWav); } catch {} // 大师 #006：临时 wav 用完即清
  }
}
