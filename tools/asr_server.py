#!/usr/bin/env python3
"""
Local offline Vosk ASR HTTP microservice for SnapKYC MV `read_digits` challenges.
Grammar-constrained to digit words ("zero".."nine" + "oh" + "[unk]").

Run:
  pip3 install vosk
  python3 tools/download_models.py
  python3 tools/asr_server.py
"""

import base64
import io
import json
import os
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer

try:
    from vosk import KaldiRecognizer, Model, SetLogLevel
except ImportError as exc:
    raise SystemExit(
        "Missing Python package 'vosk'. Install it locally with:\n  pip3 install vosk"
    ) from exc

SetLogLevel(-1)

DEFAULT_MODEL_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "server",
    "models",
    "local",
    "vosk-model-small-en-us-0.15",
)
MODEL_PATH = os.environ.get("VOSK_MODEL_PATH", DEFAULT_MODEL_PATH)
HOST = os.environ.get("ASR_HOST", "127.0.0.1")
PORT = int(os.environ.get("ASR_PORT", "5055"))

DEFAULT_GRAMMAR = [
    "zero",
    "oh",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "[unk]",
]

if not os.path.isdir(MODEL_PATH):
    raise SystemExit(
        f"Vosk model directory not found: {MODEL_PATH}\n"
        "Run `python3 tools/download_models.py` first."
    )

print(f"[asr] Loading Vosk model from {MODEL_PATH} ...")
VOSK_MODEL = Model(MODEL_PATH)
print(f"[asr] Listening on http://{HOST}:{PORT}")


def transcribe_wav(wav_bytes: bytes, grammar: list[str] | None = None) -> dict:
    """Run grammar-constrained Vosk recognition over 16kHz mono PCM WAV bytes."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        if wf.getnchannels() != 1 or wf.getsampwidth() != 2 or wf.getframerate() != 16000:
            raise ValueError(
                f"Expected 16kHz mono 16-bit PCM WAV, got "
                f"{wf.getframerate()}Hz ch={wf.getnchannels()} width={wf.getsampwidth()}"
            )
        pcm_frames = wf.readframes(wf.getnframes())

    active_grammar = grammar or DEFAULT_GRAMMAR
    if "[unk]" not in active_grammar:
        active_grammar = [*active_grammar, "[unk]"]

    rec = KaldiRecognizer(VOSK_MODEL, 16000, json.dumps(active_grammar))
    rec.SetWords(True)
    rec.AcceptWaveform(pcm_frames)
    final_res = json.loads(rec.FinalResult() or "{}")

    text = str(final_res.get("text", "")).strip()
    words = [w for w in text.split() if w and w != "[unk]"]
    return {
        "ok": True,
        "transcript": " ".join(words),
        "rawText": text,
        "words": final_res.get("result", []),
    }


class AsrHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, format: str, *args) -> None:
        return

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send_json(200, {"ok": True, "modelLoaded": True, "modelPath": MODEL_PATH})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if self.path != "/transcribe":
            self._send_json(404, {"ok": False, "error": "Not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length)
            payload = json.loads(raw_body.decode("utf-8"))
            b64 = payload.get("pcmWavBase64", "")
            if not b64:
                self._send_json(400, {"ok": False, "error": "pcmWavBase64 is required"})
                return
            wav_bytes = base64.b64decode(b64)
            result = transcribe_wav(wav_bytes, payload.get("grammar"))
            self._send_json(200, result)
        except Exception as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})


if __name__ == "__main__":
    HTTPServer((HOST, PORT), AsrHandler).serve_forever()
