// QQ 表情包标签解析（v2.9.0）：content 里 <faceType=6,faceId="0",ext="base64">
// ext 解码为 JSON，text 是表情名（如 [偷看]）。原样呈现给 worker 无法理解，
// 替换为「[表情包：偷看]」，图片本体在 attachments 里另行落盘（media.mjs）。
const FACE_RE = /<faceType=(\d+),faceId="?([^",>]*)"?(?:,ext="([^"]*)")?>/g;

export function parseFaceTags(text) {
  const faces = [];
  const displayText = String(text || "").replace(FACE_RE, (_m, faceType, faceId, ext) => {
    let name = null;
    if (ext) {
      try {
        const j = JSON.parse(Buffer.from(ext, "base64").toString("utf8"));
        if (j?.text) name = String(j.text).replace(/^\[|\]$/g, "");
      } catch {}
    }
    faces.push({ faceType: Number(faceType), faceId, name });
    return name ? `[表情包：${name}]` : "[表情包]";
  }).trim();
  return { displayText, faces };
}
