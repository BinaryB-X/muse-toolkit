import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildBaseInfo } from "./ilink.mjs";

export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

export function encryptAesEcb(plaintext, key) {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptAesEcb(ciphertext, key) {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/** Parse CDNMedia.aes_key: base64 of 16 raw bytes, or base64 of a 32-char hex string. */
export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(String(aesKeyBase64 || ""), "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error("Invalid media aes_key encoding");
}

export function detectImageExtension(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpg";
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.subarray(0, 6).toString("ascii"))) return "gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (buffer.length >= 2 && buffer.subarray(0, 2).toString("ascii") === "BM") return "bmp";
  return "bin";
}

function assertCdnUrl(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !(host.endsWith(".qq.com") || host === "qq.com")) {
    const error = new Error("Refusing non-WeChat CDN media URL");
    error.retryable = false;
    throw error;
  }
  return url.toString();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Streaming AES-128-ECB decryptor. ECB blocks are independent, so plaintext
 * can be emitted as ciphertext arrives; only the final block is held back
 * so PKCS#7 padding is validated and stripped exactly once at the end.
 */
export class AesEcbStreamDecryptor {
  constructor(key) {
    this.decipher = createDecipheriv("aes-128-ecb", key, null);
    this.decipher.setAutoPadding(false);
    this.leftover = Buffer.alloc(0);
  }

  update(chunk) {
    const buf = this.leftover.length ? Buffer.concat([this.leftover, chunk]) : chunk;
    // Decrypt every complete block except the last one, which may carry padding.
    const decryptLength = Math.floor(buf.length / 16) * 16 - 16;
    if (decryptLength <= 0) {
      this.leftover = Buffer.from(buf);
      return Buffer.alloc(0);
    }
    this.leftover = Buffer.from(buf.subarray(decryptLength));
    return this.decipher.update(buf.subarray(0, decryptLength));
  }

  final() {
    const tail = this.leftover;
    this.leftover = Buffer.alloc(0);
    if (!tail.length || tail.length % 16 !== 0) {
      const error = new Error("Encrypted media length is not a multiple of the AES block size");
      error.retryable = false;
      throw error;
    }
    const plain = Buffer.concat([this.decipher.update(tail), this.decipher.final()]);
    const pad = plain[plain.length - 1];
    if (pad < 1 || pad > 16 || pad > plain.length) {
      const error = new Error("Encrypted media has invalid PKCS#7 padding");
      error.retryable = false;
      throw error;
    }
    for (let i = plain.length - pad; i < plain.length; i += 1) {
      if (plain[i] !== pad) {
        const error = new Error("Encrypted media has invalid PKCS#7 padding");
        error.retryable = false;
        throw error;
      }
    }
    return plain.subarray(0, plain.length - pad);
  }
}

/** Run async tasks over items with a bounded number in flight. */
export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function inboundImageSource(item, cdnBaseUrl) {
  const image = item?.image_item;
  const media = image?.media;
  if (!media?.encrypt_query_param && !media?.full_url) return null;
  const url = media.full_url
    ? media.full_url
    : `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
  const aesKeyBase64 = image.aeskey
    ? Buffer.from(image.aeskey, "hex").toString("base64")
    : media.aes_key;
  return { url, key: aesKeyBase64 ? parseAesKey(aesKeyBase64) : null };
}

/**
 * One download attempt: stream the CDN response, decrypting ECB blocks as
 * they arrive, and hand each plaintext chunk to `onChunk`. Node's fetch
 * (undici) pools keep-alive connections per origin by default, so parallel
 * downloads to the CDN reuse connections without extra configuration.
 */
async function streamDownloadOnce(url, key, onChunk, { fetchImpl, timeoutMs }) {
  const response = await fetchImpl(assertCdnUrl(url), { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    const error = new Error(`CDN download failed with HTTP ${response.status}`);
    error.retryable = response.status === 429 || response.status >= 500;
    throw error;
  }
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_MEDIA_BYTES) {
    const error = new Error("Inbound media exceeds size limit");
    error.retryable = false;
    throw error;
  }
  const decryptor = key ? new AesEcbStreamDecryptor(key) : null;
  let downloaded = 0;
  let produced = 0;
  const emit = async (chunk) => {
    if (!chunk.length) return;
    produced += chunk.length;
    if (produced > MAX_MEDIA_BYTES) {
      const error = new Error("Inbound media exceeds size limit");
      error.retryable = false;
      throw error;
    }
    await onChunk(chunk);
  };
  const reader = response.body?.getReader?.();
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.length;
      if (downloaded > MAX_MEDIA_BYTES) {
        const error = new Error("Inbound media exceeds size limit");
        error.retryable = false;
        throw error;
      }
      await emit(decryptor ? decryptor.update(Buffer.from(value)) : Buffer.from(value));
    }
  } else {
    const buffer = Buffer.from(await response.arrayBuffer());
    downloaded = buffer.length;
    if (downloaded > MAX_MEDIA_BYTES) {
      const error = new Error("Inbound media exceeds size limit");
      error.retryable = false;
      throw error;
    }
    await emit(decryptor ? decryptor.update(buffer) : buffer);
  }
  if (decryptor) await emit(decryptor.final());
  return produced;
}

async function streamDownloadWithRetries(item, makeSink, {
  fetchImpl = fetch,
  cdnBaseUrl = CDN_BASE_URL,
  timeoutMs = 30_000,
  attempts = 3,
  retryBaseDelayMs = 300,
  sleepImpl = sleep,
} = {}) {
  const source = inboundImageSource(item, cdnBaseUrl);
  if (!source) return null;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const sink = makeSink();
    try {
      const bytes = await streamDownloadOnce(source.url, source.key, sink.onChunk, { fetchImpl, timeoutMs });
      return await sink.finish(bytes);
    } catch (error) {
      await sink.abort?.();
      lastError = error;
      if (error?.retryable === false || attempt === attempts) throw error;
      await sleepImpl(retryBaseDelayMs * 3 ** (attempt - 1));
    }
  }
  throw lastError;
}

/**
 * Download (and decrypt when a key is present) one inbound image item.
 * Returns { buffer, extension } or null when the item carries no media reference.
 * Never logs the download parameter, full URL, or AES key.
 */
export async function downloadInboundImage(item, options = {}) {
  return streamDownloadWithRetries(item, () => {
    const chunks = [];
    return {
      onChunk: (chunk) => chunks.push(chunk),
      finish: () => {
        const buffer = Buffer.concat(chunks);
        return { buffer, extension: detectImageExtension(buffer) };
      },
    };
  }, options);
}

/**
 * Stream one inbound image straight to state/media (decrypting in flight),
 * so large images never sit in memory as multiple full-size buffers.
 * Returns { path, bytes, extension } or null without a media reference.
 */
export async function downloadInboundImageToFile(item, { stateDir, messageId, index, ...options } = {}) {
  const mediaDir = path.join(stateDir, "media");
  return streamDownloadWithRetries(item, () => {
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(mediaDir, 0o700); } catch {}
    const tempPath = path.join(mediaDir, `.tmp-${process.pid}-${randomUUID()}`);
    const stream = fs.createWriteStream(tempPath, { mode: 0o600 });
    const headChunks = [];
    let headLength = 0;
    return {
      onChunk: async (chunk) => {
        if (headLength < 12) {
          headChunks.push(chunk.subarray(0, 12 - headLength));
          headLength += headChunks[headChunks.length - 1].length;
        }
        if (!stream.write(chunk)) {
          await new Promise((resolve, reject) => {
            stream.once("drain", resolve);
            stream.once("error", reject);
          });
        }
      },
      finish: async (bytes) => {
        await new Promise((resolve, reject) => stream.end((error) => (error ? reject(error) : resolve())));
        const extension = detectImageExtension(Buffer.concat(headChunks));
        const safeId = String(messageId).replace(/[^A-Za-z0-9_-]/g, "_");
        const fileName = `${safeId}-${index}.${extension}`;
        fs.renameSync(tempPath, path.join(mediaDir, fileName));
        fs.chmodSync(path.join(mediaDir, fileName), 0o600);
        return { path: path.join("state", "media", fileName), bytes, extension };
      },
      abort: async () => {
        // Wait for close so the temp file exists before unlinking it.
        await new Promise((resolve) => {
          if (stream.closed) return resolve();
          stream.once("close", resolve);
          stream.destroy();
        });
        try { fs.unlinkSync(tempPath); } catch {}
      },
    };
  }, options);
}

/** Save an inbound image under state/media with private permissions. Returns the relative path. */
export function saveInboundImage(stateDir, messageId, index, { buffer, extension }) {
  const mediaDir = path.join(stateDir, "media");
  fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(mediaDir, 0o700); } catch {}
  const safeId = String(messageId).replace(/[^A-Za-z0-9_-]/g, "_");
  const fileName = `${safeId}-${index}.${extension}`;
  const filePath = path.join(mediaDir, fileName);
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  return path.join("state", "media", fileName);
}

async function uploadImageToCdn(client, { toUserId, plaintext, fetchImpl = fetch, cdnBaseUrl = CDN_BASE_URL }) {
  const rawsize = plaintext.length;
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = randomBytes(16).toString("hex");
  const aeskey = randomBytes(16);
  const result = await client.post(
    "ilink/bot/getuploadurl",
    {
      filekey,
      media_type: 1,
      to_user_id: toUserId,
      rawsize,
      rawfilemd5: createHash("md5").update(plaintext).digest("hex"),
      filesize,
      no_need_thumb: true,
      aeskey: aeskey.toString("hex"),
      base_info: buildBaseInfo(),
    },
    { label: "getuploadurl" },
  );
  const uploadUrl = result.upload_full_url?.trim()
    ? result.upload_full_url.trim()
    : result.upload_param
      ? `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(result.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : "";
  if (!uploadUrl) throw new Error("getuploadurl returned no upload URL");
  const ciphertext = encryptAesEcb(plaintext, aeskey);
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetchImpl(assertCdnUrl(uploadUrl), {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(ciphertext),
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status >= 400 && response.status < 500) {
        throw new Error(`CDN upload client error HTTP ${response.status}`);
      }
      if (response.status !== 200) throw new Error(`CDN upload server error HTTP ${response.status}`);
      const downloadParam = response.headers.get("x-encrypted-param");
      if (!downloadParam) throw new Error("CDN upload response missing x-encrypted-param");
      return {
        downloadEncryptedQueryParam: downloadParam,
        aeskeyHex: aeskey.toString("hex"),
        fileSizeCiphertext: filesize,
      };
    } catch (error) {
      lastError = error;
      if (String(error.message).includes("client error")) throw error;
    }
  }
  throw lastError || new Error("CDN upload failed");
}

/** Upload a local image file and send it as an image message to the bound user. */
export async function sendImageFile(client, { toUserId, contextToken, filePath, fetchImpl = fetch }) {
  if (!toUserId || !contextToken) throw new Error("toUserId and contextToken are required");
  const plaintext = fs.readFileSync(filePath);
  if (!plaintext.length || plaintext.length > MAX_MEDIA_BYTES) {
    throw new Error("Image file is empty or exceeds size limit");
  }
  if (detectImageExtension(plaintext) === "bin") throw new Error("File is not a recognized image");
  const uploaded = await uploadImageToCdn(client, { toUserId, plaintext, fetchImpl });
  const clientId = `muse-kavi-${randomUUID()}`;
  const result = await client.post(
    "ilink/bot/sendmessage",
    {
      msg: {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [
          {
            type: 2,
            image_item: {
              media: {
                encrypt_query_param: uploaded.downloadEncryptedQueryParam,
                // iLink expects base64 of the hex key string for outbound media.
                aes_key: Buffer.from(uploaded.aeskeyHex, "utf8").toString("base64"),
                encrypt_type: 1,
              },
              mid_size: uploaded.fileSizeCiphertext,
            },
          },
        ],
      },
      base_info: buildBaseInfo(),
    },
    { label: "sendmessage-image" },
  );
  if (result.ret !== undefined && result.ret !== 0) {
    throw new Error(`sendmessage image failed with ret=${result.ret}`);
  }
  return { clientId, serverMessageId: result.message_id || null };
}
