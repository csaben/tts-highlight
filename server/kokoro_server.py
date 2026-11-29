# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["kokoro>=0.9.4", "soundfile", "numpy"]
# ///
"""Minimal voice server for the Read Aloud extension, using Kokoro-82M (Apache-2.0).

    uv run server/kokoro_server.py                                  # :50300, voice af_heart
    PORT=50301 VOICE=am_michael uv run server/kokoro_server.py      # second voice

Voices: https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md
The first letter of the voice picks the language (a = US English, b = UK English, ...).

API (what the extension expects):
    GET  /health      -> {"loaded": bool, "busy": bool}
    POST /synthesize  {"text": str, "format": "wav", "num_steps": int} -> audio/wav
                      (num_steps is ignored: Kokoro has no sampling steps)
"""
import io
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import numpy as np
import soundfile as sf
from kokoro import KPipeline

PORT = int(os.environ.get("PORT", "50300"))
HOST = os.environ.get("HOST", "127.0.0.1")
VOICE = os.environ.get("VOICE", "af_heart")
RATE = 24000

pipeline = KPipeline(lang_code=VOICE[0])
lock = threading.Lock()
busy = False


def synthesize(text: str) -> tuple[bytes, float]:
    global busy
    with lock:
        busy = True
        try:
            parts = [np.asarray(audio) for _, _, audio in pipeline(text, voice=VOICE) if audio is not None]
        finally:
            busy = False
    audio = np.concatenate(parts) if parts else np.zeros(1, dtype=np.float32)
    buf = io.BytesIO()
    sf.write(buf, audio, RATE, format="WAV")
    return buf.getvalue(), len(audio) / RATE


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype, extra=None):
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        self.send_header("access-control-allow-origin", "*")
        self.send_header("access-control-allow-headers", "content-type")
        self.send_header("access-control-expose-headers", "x-audio-duration")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, b"", "text/plain")

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, json.dumps({"loaded": True, "busy": busy}).encode(), "application/json")
        self._send(404, b"not found", "text/plain")

    def do_POST(self):
        if self.path != "/synthesize":
            return self._send(404, b"not found", "text/plain")
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
            text = str(req.get("text", "")).strip()
            if not text:
                return self._send(400, b"empty text", "text/plain")
            wav, dur = synthesize(text)
        except Exception as e:  # keep serving; the extension retries the next sentence
            return self._send(500, str(e).encode(), "text/plain")
        self._send(200, wav, "audio/wav", {"x-audio-duration": f"{dur:.3f}"})

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    print(f"Read Aloud voice server: http://{HOST}:{PORT}  voice={VOICE}")
    HTTPServer((HOST, PORT), Handler).serve_forever()
