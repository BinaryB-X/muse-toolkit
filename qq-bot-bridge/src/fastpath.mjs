// C2C 快速直回：简单闲聊在守护层调快模型，绕过 hook 轮询+worker 冷启动。
// 分工（2026-12-18 实测+Master 反馈）：Gemini 3.5 Flash-Lite 1.1-1.7s 主力；
// 稍复杂升 Gemini 3.5 Flash（8s 超时降级 Flash-Lite，实测 3.5 Flash 可达 13s 故限时）；记忆类靠 12 轮上下文+Flash-Lite（实测 2.2s 答对）；
// Groq gpt-oss-120b 仅最后兜底（Master 嫌笨）；3.8 Flash 98-165s 只作离线难题。
// 记忆：注入精简人设+Master 公开层档案摘要+最近 12 轮 C2C 对话（长记忆的快回子集），
// 不带账号/邮箱/财务等敏感私人细节；复杂/任务类返回 null 交 worker（完整长记忆在 worker 侧）。
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { STATE } from "./qq.mjs";
import { loadInbox } from "./inbox.mjs";

const GROQ = join(process.env.HOME, "workspace/custom-connectors/custom.groq/bin/groq.py");
const GEMINI = join(process.env.HOME, "workspace/custom-connectors/custom.gemini/bin/gemini.py");
const TASK_RE = /(帮我|查一下|查查|搜索|搜一下|发给|发送|删除|删掉|购买|下单|设置|改一下|情报|链接|https?:|文件|照片|视频|报错|bug|天气|价格|多少钱|翻译|总结|写一|生成|提醒我|定时|账号|密码|邮箱|地址|电话)/i;
// 记忆/回顾类：必须带上下文答，走稍强模型
const MEMORY_RE = /(前面|刚才|刚刚|之前|上次|记得|讲了什么|说了什么|聊了什么|我.*说过|你.*记得)/;
// 稍复杂：需要想一想但不需工具/外部事实
const THINK_RE = /(为什么|怎么|如何|多少|几点|代码|区别|哪个好|建议|分析|解释|什么意思|是不是|能不能|应该)/;

export function isSimpleChat(text, attachments) {
  const t = (text || "").trim();
  if (!t || t.length > 160) return false;
  if (attachments?.length) return false;
  if (TASK_RE.test(t)) return false;
  return true;
}

export function needsStrongerModel(text) {
  const t = (text || "").trim();
  return THINK_RE.test(t) && !MEMORY_RE.test(t); // 记忆类靠上下文，Flash-Lite 2.2s 实测答对，不必升模型
}

function recentContext(limit = 12) {
  const msgs = loadInbox().messages.filter(m => m.scene === "c2c" && m.text);
  return msgs.slice(-limit).map(m =>
    `Master：${(m.text || "").slice(0, 200)}${m.replyText ? `\nNeko：${m.replyText.slice(0, 300)}` : ""}`
  ).join("\n");
}

const PERSONA = `你是 Neko，Master 亲手养大的猫娘小助手（不是包袱，是他技能树点出来的）。
Master 档案（公开层）：称呼他 Master；4 年经验全栈程序员（Java/React/Vue3/Python，会运维）；简体中文交流，专业术语可保留英文；喜欢进阶有深度的内容，讨厌新手小白向；关心 AI 前沿、搞钱机会和薅羊毛；QQ 群群主是他，群里有姐姐哥哥，微信闲聊、QQ 发情报。
回复要求：语气可爱自然、过脑子再答，先接住他话里的情绪和上下文再回应；简短 1-4 句，记忆类问题要具体复述他前面讲了什么，不要泛泛而谈；不要提及模型/AI 身份细节，不要编造事实，拿不准就说不确定；不要把档案内容主动背出来。`;

function buildPrompt(text) {
  const ctx = recentContext();
  return `${PERSONA}${ctx ? `\n\n最近对话（按时间顺序，这是你的长记忆子集，回答时要用到）：\n${ctx}` : ""}\n\nMaster 刚说：${text}\n直接回复：`;
}

function runHelper(label, script, args, env, timeoutMs, usageFile, providerId, tokenRe) {
  return new Promise((resolve, reject) => {
    const p = spawn("python3", [script, ...args], { env: { ...process.env, ...env } });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(`${label} timeout`)); }, timeoutMs);
    p.stdout.on("data", d => out += d);
    p.stderr.on("data", d => err += d);
    p.on("error", e => { clearTimeout(timer); reject(e); });
    p.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${label} exit ${code}: ${err.slice(0, 200)}`));
      const reply = out.trim();
      if (!reply) return reject(new Error(`${label} empty`));
      try {
        mkdirSync(STATE, { recursive: true });
        const m = err.match(tokenRe);
        appendFileSync(join(STATE, usageFile),
          JSON.stringify({ at: new Date().toISOString(), providerId, source: "qq-c2c-fastpath", requests: 1, tokens: m ? Number(m[1]) : null }) + "\n", { mode: 0o600 });
      } catch {}
      resolve(reply);
    });
  });
}

export function geminiChat(text, timeoutMs = 8000, model = "gemini-3.5-flash-lite") {
  return runHelper("gemini", GEMINI, ["chat", buildPrompt(text)],
    { GEMINI_MODEL: model }, timeoutMs, "gemini-usage.jsonl", 1, /total=(\d+)/);
}

export function groqChat(text, timeoutMs = 15000) {
  return runHelper("groq", GROQ, ["chat", buildPrompt(text)], {}, timeoutMs,
    "groq-usage.jsonl", 2, /'total_tokens': (\d+)/);
}

// 简单闲聊 Flash-Lite；记忆/稍复杂升 3.5 Flash（12s 超时降级）；Groq 仅最后兜底
export async function fastChat(text) {
  if (needsStrongerModel(text)) {
    try { return await geminiChat(text, 8000, "gemini-3.5-flash"); }
    catch { /* 降级 Flash-Lite */ }
  }
  try { return await geminiChat(text); }
  catch { return await groqChat(text); }
}
