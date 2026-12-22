// QQ 富媒体分片上传（v2.13.0，Master 2026-12-21 拍板，学 Hermes qqbot 设计 MIT 只学不复制）：
// 本地文件 >5MB 走官方分片流程破直传上限（平台硬上限 200MB）：
//   1. POST /v2/{groups|users}/{id}/upload_prepare {file_type,file_name,file_size,md5,sha1,md5_10m}
//      → upload_id, block_size, parts[{part_index,presigned_url,block_size}], concurrency, retry_timeout
//   2. 每片 PUT 字节到 COS 预签名 URL → POST upload_part_finish {upload_id,part_index,block_size,md5}
//      biz_code 40093001 可重试（retry_timeout 内）；40093002 日额度不可重试；850031 超平台上限
//   3. POST /v2/.../files {upload_id} → file_info
// api/put 可注入便于单测 mock；默认 put 走 https + 沙盒代理（与 media 下载一致）。
import { createHash } from "node:crypto";
import { openSync, readSync, closeSync, statSync } from "node:fs";
import https from "node:https";
import http from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";

export const CHUNKED_THRESHOLD = 5 * 1024 * 1024;
export const PLATFORM_HARD_LIMIT = 200 * 1024 * 1024;
// 大师 #006：默认上限收紧 50MB 防手滑/代理流量，QQ_UPLOAD_MAX_MB 可调（封顶平台 200MB）
export const DEFAULT_UPLOAD_LIMIT = Math.min(PLATFORM_HARD_LIMIT,
  Math.max(1, Number(process.env.QQ_UPLOAD_MAX_MB || 50)) * 1024 * 1024);
const MD5_10M_SIZE = 10_002_432; // 官方 md5_10m 取前 N 字节
const PART_PUT_TIMEOUT_MS = 60_000; // 大师 #006：单片超时 60s
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function computeFileHashes(path, size) {
  const md5 = createHash("md5"), sha1 = createHash("sha1"), md5_10m = createHash("md5");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    let read = 0, n;
    while ((n = readSync(fd, buf, 0, buf.length, read)) > 0) {
      const chunk = buf.subarray(0, n);
      md5.update(chunk); sha1.update(chunk);
      if (read < MD5_10M_SIZE) md5_10m.update(chunk.subarray(0, Math.min(n, MD5_10M_SIZE - read)));
      read += n;
    }
    if (read !== size) throw new Error(`文件读取不完整：期望 ${size} 字节，读到 ${read}`);
  } finally { closeSync(fd); }
  const full = md5.digest("hex");
  return { md5: full, sha1: sha1.digest("hex"), md5_10m: size > MD5_10M_SIZE ? md5_10m.digest("hex") : full };
}

function readChunk(path, offset, length) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, offset);
    if (n !== length) throw new Error(`分片短读：offset=${offset} 期望 ${length} 读到 ${n}（文件可能被截断）`);
    return buf;
  } finally { closeSync(fd); }
}

export function parsePrepareResponse(raw) {
  const src = raw?.data && typeof raw.data === "object" ? raw.data : raw;
  const upload_id = String(src?.upload_id || "");
  if (!upload_id) throw new Error(`upload_prepare 响应缺 upload_id: ${JSON.stringify(raw).slice(0, 200)}`);
  const rawParts = src.parts || src.part_list || [];
  if (!Array.isArray(rawParts) || !rawParts.length)
    throw new Error(`upload_prepare 响应缺 parts: ${JSON.stringify(raw).slice(0, 200)}`);
  const parts = rawParts.filter((p) => p && typeof p === "object").map((p) => ({
    index: Number(p.part_index ?? p.index ?? 0),
    presigned_url: String(p.presigned_url || p.url || ""),
    block_size: Number(p.block_size || 0),
  }));
  if (parts.some((p) => !p.index || !p.presigned_url)) throw new Error("upload_prepare parts 缺 part_index/presigned_url");
  return {
    upload_id, block_size: Number(src.block_size || 0), parts,
    concurrency: Math.min(Math.max(Number(src.concurrency || 1), 1), 3), // 大师 #006：并发封顶3防代理拥塞拖断WS
    retry_timeout: Math.min(Number(src.retry_timeout || 0) || 30, 30), // 大师 #006：客户端硬上限30s
  };
}

// 默认 COS PUT：https + 代理，硬超时；非 2xx 抛错带状态码（不带预签名 URL，防泄漏）
export function httpPut(url, data) {
  return new Promise((resolve, reject) => {
    const proxy = process.env.https_proxy || process.env.HTTPS_PROXY;
    const lib = url.startsWith("https:") ? https : http;
    const agent = proxy && url.startsWith("https:") ? new HttpsProxyAgent(proxy) : null;
    const req = lib.request(url, { method: "PUT", ...(agent ? { agent } : {}),
      headers: { "Content-Length": String(data.length) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => { if (Buffer.concat(chunks).length < 512) chunks.push(c); });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode });
        else reject(new Error(`COS PUT 返回 ${res.statusCode}: ${Buffer.concat(chunks).toString("utf8").slice(0, 200)}`));
      });
    });
    const timer = setTimeout(() => { req.destroy(new Error(`COS PUT 硬超时 ${PART_PUT_TIMEOUT_MS / 1000}s`)); }, PART_PUT_TIMEOUT_MS);
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.on("close", () => clearTimeout(timer));
    req.end(data);
  });
}

async function withRetries(fn, { retries = 2, baseDelayMs = 1000, label, retryable = () => true }) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try { return await fn(); }
    catch (e) { last = e; if (!retryable(e)) throw e; if (attempt < retries) await sleep(baseDelayMs * 2 ** attempt); }
  }
  throw new Error(`${label} 重试 ${retries + 1} 次仍失败: ${last.message}`);
}

// 主入口：api(path, options) 为 qq.mjs 的 api；返回 file_info
export async function chunkedUpload({ scene, target, fileType, path, fileName, api, put = httpPut, log = () => {} }) {
  const size = statSync(path).size;
  if (size > DEFAULT_UPLOAD_LIMIT)
    throw new Error(`文件 ${(size / 1024 / 1024).toFixed(1)}MB 超过本地上传上限 ${Math.round(DEFAULT_UPLOAD_LIMIT / 1024 / 1024)}MB（QQ_UPLOAD_MAX_MB 可调，平台硬上限 200MB），无法发送`);
  const base = scene === "group" ? `/v2/groups/${encodeURIComponent(target)}` : `/v2/users/${encodeURIComponent(target)}`;
  const hashes = computeFileHashes(path, size);
  let raw;
  try {
    raw = await api(`${base}/upload_prepare`, { method: "POST", body: JSON.stringify({
      file_type: fileType, file_name: fileName, file_size: size, ...hashes }) });
  } catch (e) {
    if (/40093002/.test(e.message)) throw new Error("QQ 今日上传额度已用完（40093002），明天再发，不要反复重试");
    if (/850031/.test(e.message)) throw new Error(`文件超过 QQ 平台大小上限（850031，硬上限 200MB）`);
    throw e;
  }
  const prep = parsePrepareResponse(raw);
  log(`分片上传 prepare 完成 parts=${prep.parts.length} block=${prep.block_size} concurrency=${prep.concurrency}`);
  let cursor = 0, done = 0;
  async function worker() {
    while (cursor < prep.parts.length) {
      const part = prep.parts[cursor++];
      const offset = (part.index - 1) * prep.block_size;
      const length = Math.min(part.block_size > 0 ? part.block_size : prep.block_size, size - offset);
      if (length <= 0) throw new Error(`分片 ${part.index} 长度异常 length=${length}`);
      const data = readChunk(path, offset, length);
      const md5 = createHash("md5").update(data).digest("hex");
      await withRetries(() => put(part.presigned_url, data), { label: `分片 ${part.index}/${prep.parts.length} PUT`,
        // 大师 #006：仅网络错/429/5xx 重试，403预签名过期/400直接失败
        retryable: (e) => !/COS PUT 返回 (400|401|403|404)/.test(e.message) });
      // part_finish：40093001 在 retry_timeout 内每秒重试，其余错误直接抛
      const start = Date.now();
      for (;;) {
        try {
          await api(`${base}/upload_part_finish`, { method: "POST", body: JSON.stringify({
            upload_id: prep.upload_id, part_index: part.index, block_size: length, md5 }) });
          break;
        } catch (e) {
          if (!/40093001/.test(e.message)) throw e;
          if (Date.now() - start >= prep.retry_timeout * 1000)
            throw new Error(`upload_part_finish 分片 ${part.index} 可重试错误持续 ${prep.retry_timeout}s 仍未成功: ${e.message}`);
          await sleep(Math.min(2000, 1000 * 2 ** Math.floor((Date.now() - start) / 2000))); // 轻量退避
        }
      }
      done++; log(`分片 ${part.index}/${prep.parts.length} 完成（${done}/${prep.parts.length}）`);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(prep.concurrency, prep.parts.length) }, worker));
  } catch (e) {
    // 大师 #006：失败记 upload_id+阶段（服务端 TTL 回收），禁止自动重跑 prepare 防重复扣额度
    log(`分片上传失败 upload_id=${prep.upload_id} stage=parts done=${done}/${prep.parts.length}: ${e.message}`);
    throw e;
  }
  const r = await withRetries(
    () => api(`${base}/files`, { method: "POST", body: JSON.stringify({ upload_id: prep.upload_id }) }),
    { baseDelayMs: 2000, label: "complete_upload" });
  const file_info = r?.file_info || r?.data?.file_info;
  if (!file_info) throw new Error("分片上传完成未返回 file_info");
  return file_info;
}
