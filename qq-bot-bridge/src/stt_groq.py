#!/usr/bin/env python3
"""Groq Whisper STT 回退（QQ 语音无腾讯 asr_refer_text 时才调用）。
用法: stt_groq.py <audio_path> → stdout 输出转录文本。
凭据走 custom.groq surrogate，key 不落盘不打印。家人语音属敏感内容：
仅在腾讯内置 ASR 缺失时外发到 Groq 免费层（不留存推理输入输出）。"""
import json, os, sys, urllib.request, urllib.error, uuid
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

HOST = "api.groq.com"
MODEL = os.environ.get("QQ_STT_MODEL", "whisper-large-v3-turbo")

def main():
    path = sys.argv[1]
    data = open(path, "rb").read()
    boundary = uuid.uuid4().hex
    def field(name, value):
        return (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").encode()
    body = b"".join([
        field("model", MODEL),
        field("language", "zh"),
        (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
         f"filename=\"{os.path.basename(path)}\"\r\nContent-Type: application/octet-stream\r\n\r\n").encode(),
        data, f"\r\n--{boundary}--\r\n".encode(),
    ])
    req = urllib.request.Request(f"https://{HOST}/openai/v1/audio/transcriptions", data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}",
                 "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"})
    add_surrogate_to_request(req, "custom.groq", allowed_hosts=[HOST])
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            resp = read_json_response(r)
    except urllib.error.HTTPError as e:
        raise SystemExit(f"HTTP {e.code}: {e.read().decode(errors='replace')[:300]}")
    print((resp.get("text") or "").strip())

if __name__ == "__main__":
    main()
