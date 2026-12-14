#!/usr/bin/env python3
"""
Standalone FastAPI ML inference service for SnapKYC MV (Free-Tier Split).
Hosts MiniFASNet PAD, DeepfakeBench EfficientNet-B4, and Vosk digit ASR
with preprocessing matching server/src/defense/detectors/{passivePad,deepfakeEffB4}.js 1:1.
"""

import base64
import io
import json
import os
import wave
from pathlib import Path
from typing import List, Optional

import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, Header, HTTPException
from PIL import Image
from pydantic import BaseModel

try:
    from vosk import KaldiRecognizer, Model as VoskModel, SetLogLevel

    SetLogLevel(-1)
except ImportError:
    VoskModel = None
    KaldiRecognizer = None

MODELS_DIR = Path(
    os.environ.get(
        "ML_MODELS_DIR",
        str(Path(__file__).resolve().parent.parent.parent / "server" / "models" / "local"),
    )
)
ML_API_TOKEN = os.environ.get("ML_API_TOKEN", "").strip()

PAD_27_PATH = Path(os.environ.get("PAD_27_MODEL_PATH", str(MODELS_DIR / "2.7_80x80_MiniFASNetV2.onnx")))
PAD_40_PATH = Path(os.environ.get("PAD_40_MODEL_PATH", str(MODELS_DIR / "4_0_0_80x80_MiniFASNetV1SE.onnx")))
PAD_128_PATH = Path(os.environ.get("PAD_128_MODEL_PATH", str(MODELS_DIR / "minifas_128.onnx")))
EFFB4_PATH = Path(os.environ.get("DEEPFAKE_EFFB4_MODEL_PATH", str(MODELS_DIR / "deepfakebench_effb4.onnx")))
VOSK_DIR = Path(os.environ.get("VOSK_MODEL_PATH", str(MODELS_DIR / "vosk-model-small-en-us-0.15")))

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


def load_ort_session(path: Path) -> Optional[ort.InferenceSession]:
    if not path.is_file():
        return None
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = int(os.environ.get("ORT_INTRA_THREADS", "2"))
    opts.enable_cpu_mem_arena = False
    opts.enable_mem_pattern = False
    return ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])


SESS_PAD_27 = load_ort_session(PAD_27_PATH)
SESS_PAD_40 = load_ort_session(PAD_40_PATH)
SESS_PAD_128 = load_ort_session(PAD_128_PATH)
SESS_EFFB4 = load_ort_session(EFFB4_PATH)
VOSK_MODEL = VoskModel(str(VOSK_DIR)) if (VoskModel is not None and VOSK_DIR.is_dir()) else None

app = FastAPI(title="SnapKYC MV ML Service", version="1.0.0")


class FaceBox(BaseModel):
    x1: float
    y1: float
    x2: float
    y2: float


class PadRequest(BaseModel):
    imageBase64: str
    faceBox: Optional[FaceBox] = None
    variant: str = "minifasnet"


class DeepfakeFrameItem(BaseModel):
    imageBase64: str
    faceBox: Optional[FaceBox] = None


class DeepfakeBatchRequest(BaseModel):
    frames: List[DeepfakeFrameItem]


class TranscribeRequest(BaseModel):
    pcmWavBase64: str
    grammar: Optional[List[str]] = None


def verify_auth(authorization: Optional[str]) -> None:
    if not ML_API_TOKEN:
        return
    expected = f"Bearer {ML_API_TOKEN}"
    if authorization != expected:
        raise HTTPException(status_code=401, detail="Unauthorized")


def decode_rgb_image(b64: str) -> np.ndarray:
    if "," in b64 and b64.lstrip().startswith("data:"):
        b64 = b64.split(",", 1)[1]
    raw = base64.b64decode(b64)
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    return np.asarray(img, dtype=np.uint8)


def softmax_np(logits: np.ndarray) -> np.ndarray:
    m = float(np.max(logits))
    e = np.exp(logits.astype(np.float64) - m)
    s = float(np.sum(e))
    return e / s if s > 0 else np.zeros_like(e)


def compute_silent_face_crop_box(w: int, h: int, box: Optional[FaceBox], scale: float):
    if box is not None:
        is_norm = box.x2 <= 1.05 and box.y2 <= 1.05 and box.x1 >= -0.05
        x1 = box.x1 * w if is_norm else box.x1
        y1 = box.y1 * h if is_norm else box.y1
        x2 = box.x2 * w if is_norm else box.x2
        y2 = box.y2 * h if is_norm else box.y2
    else:
        x1, y1, x2, y2 = w * 0.25, h * 0.2, w * 0.75, h * 0.8

    bw = max(4.0, x2 - x1)
    bh = max(4.0, y2 - y1)
    eff = min((h - 1) / bh, (w - 1) / bw, scale)
    nw, nh = bw * eff, bh * eff
    cx, cy = x1 + bw / 2.0, y1 + bh / 2.0

    left, top = cx - nw / 2.0, cy - nh / 2.0
    right, bottom = cx + nw / 2.0, cy + nh / 2.0

    if left < 0:
        right -= left
        left = 0.0
    if top < 0:
        bottom -= top
        top = 0.0
    if right > w - 1:
        left -= right - w + 1
        right = float(w - 1)
    if bottom > h - 1:
        top -= bottom - h + 1
        bottom = float(h - 1)

    return (
        max(0, int(left)),
        max(0, int(top)),
        min(w - 1, int(right)),
        min(h - 1, int(bottom)),
    )


def preprocess_minifas_tensor(rgb: np.ndarray, box: Optional[FaceBox], scale: float, out_size: int = 80) -> np.ndarray:
    h, w = rgb.shape[:2]
    left, top, right, bottom = compute_silent_face_crop_box(w, h, box, scale)
    crop = rgb[top : max(top + 2, bottom + 1), left : max(left + 2, right + 1)]
    resized = np.asarray(Image.fromarray(crop).resize((out_size, out_size), Image.Resampling.BILINEAR), dtype=np.float32)
    # RGB -> BGR in [0..255], NCHW
    bgr = resized[:, :, ::-1].transpose(2, 0, 1)
    return np.ascontiguousarray(bgr[None, ...], dtype=np.float32)


def preprocess_mini128_tensor(rgb: np.ndarray, box: Optional[FaceBox], expansion: float = 1.5, out_size: int = 128) -> np.ndarray:
    h, w = rgb.shape[:2]
    x1 = (box.x1 if box else 0.25) * w
    y1 = (box.y1 if box else 0.2) * h
    x2 = (box.x2 if box else 0.75) * w
    y2 = (box.y2 if box else 0.8) * h
    bw, bh = max(4.0, x2 - x1), max(4.0, y2 - y1)
    crop_size = max(8, round(max(bw, bh) * expansion))
    sx = round((x1 + bw / 2.0) - crop_size / 2.0)
    sy = round((y1 + bh / 2.0) - crop_size / 2.0)

    def reflect_idx(idx_arr: np.ndarray, limit: int) -> np.ndarray:
        out = idx_arr.copy()
        while np.any((out < 0) | (out >= limit)):
            out = np.where(out < 0, -out, out)
            out = np.where(out >= limit, np.maximum(0, 2 * limit - 2 - out), out)
        return np.clip(out, 0, limit - 1)

    ys = reflect_idx(np.arange(sy, sy + crop_size), h)[:, None]
    xs = reflect_idx(np.arange(sx, sx + crop_size), w)[None, :]
    square = rgb[ys, xs]
    resized = np.asarray(Image.fromarray(square).resize((out_size, out_size), Image.Resampling.BILINEAR), dtype=np.float32)
    bgr_norm = (resized[:, :, ::-1] / 255.0).transpose(2, 0, 1)
    return np.ascontiguousarray(bgr_norm[None, ...], dtype=np.float32)


def preprocess_effb4_tensor(rgb: np.ndarray, box: Optional[FaceBox], out_size: int = 256, crop_scale: float = 1.3) -> np.ndarray:
    h, w = rgb.shape[:2]
    fx1 = (box.x1 if box else 0.15) * w
    fy1 = (box.y1 if box else 0.1) * h
    fx2 = (box.x2 if box else 0.85) * w
    fy2 = (box.y2 if box else 0.9) * h
    bw, bh = max(8.0, fx2 - fx1), max(8.0, fy2 - fy1)
    side = max(bw, bh) * crop_scale
    cx, cy = fx1 + bw / 2.0, fy1 + bh / 2.0
    x1 = max(0, int(np.floor(cx - side / 2.0)))
    y1 = max(0, int(np.floor(cy - side / 2.0)))
    x2 = min(w, int(np.ceil(cx + side / 2.0)))
    y2 = min(h, int(np.ceil(cy + side / 2.0)))
    crop = rgb[y1 : max(y1 + 8, y2), x1 : max(x1 + 8, x2)]
    resized = np.asarray(Image.fromarray(crop).resize((out_size, out_size), Image.Resampling.BILINEAR), dtype=np.float32)
    norm = ((resized / 255.0) - 0.5) / 0.5
    return np.ascontiguousarray(norm.transpose(2, 0, 1)[None, ...], dtype=np.float32)


def score_effb4_rgb(rgb: np.ndarray, box: Optional[FaceBox]) -> float:
    if SESS_EFFB4 is None:
        raise HTTPException(status_code=503, detail="Deepfake model not loaded")
    tensor = preprocess_effb4_tensor(rgb, box)
    logits = SESS_EFFB4.run(None, {SESS_EFFB4.get_inputs()[0].name: tensor})[0][0]
    if len(logits) == 1:
        prob = 1.0 / (1.0 + float(np.exp(-logits[0])))
    else:
        prob = float(softmax_np(logits)[1])
    return round(max(0.0, min(1.0, prob)), 4)


@app.get("/health")
def health():
    return {
        "ok": True,
        "modelsDir": str(MODELS_DIR),
        "pad27Loaded": SESS_PAD_27 is not None,
        "pad40Loaded": SESS_PAD_40 is not None,
        "pad128Loaded": SESS_PAD_128 is not None,
        "deepfakeLoaded": SESS_EFFB4 is not None,
        "asrLoaded": VOSK_MODEL is not None,
        "authRequired": bool(ML_API_TOKEN),
    }


@app.post("/pad")
def run_pad(req: PadRequest, authorization: Optional[str] = Header(default=None)):
    verify_auth(authorization)
    variant = (req.variant or "minifasnet").lower()
    use_minifas = variant != "mini128" and (SESS_PAD_27 is not None or SESS_PAD_40 is not None)
    use_mini128 = variant in ("mini128", "both") and SESS_PAD_128 is not None
    if not use_minifas and not use_mini128:
        raise HTTPException(status_code=503, detail="Passive PAD models not loaded")

    rgb = decode_rgb_image(req.imageBase64)
    branches = []
    minifas_score = None
    mini128_score = None

    if use_minifas:
        sub_probs = []
        if SESS_PAD_27 is not None:
            t27 = preprocess_minifas_tensor(rgb, req.faceBox, 2.7, 80)
            l27 = SESS_PAD_27.run(None, {SESS_PAD_27.get_inputs()[0].name: t27})[0][0]
            sub_probs.append(softmax_np(l27))
        if SESS_PAD_40 is not None:
            t40 = preprocess_minifas_tensor(rgb, req.faceBox, 4.0, 80)
            l40 = SESS_PAD_40.run(None, {SESS_PAD_40.get_inputs()[0].name: t40})[0][0]
            sub_probs.append(softmax_np(l40))
        fused_live = float(sum(float(p[1]) for p in sub_probs) / len(sub_probs))
        minifas_score = round(max(0.0, min(1.0, 1.0 - fused_live)), 4)
        branches.append(minifas_score)

    if use_mini128:
        t128 = preprocess_mini128_tensor(rgb, req.faceBox, 1.5, 128)
        l128 = SESS_PAD_128.run(None, {SESS_PAD_128.get_inputs()[0].name: t128})[0][0]
        p128 = softmax_np(l128)
        mini128_score = round(max(0.0, min(1.0, float(p128[1]))), 4)
        branches.append(mini128_score)

    final_score = round(sum(branches) / max(1, len(branches)), 4)
    return {
        "ok": True,
        "score": final_score,
        "minifasScore": minifas_score,
        "mini128Score": mini128_score,
    }


@app.post("/deepfake")
def run_deepfake(req: DeepfakeFrameItem, authorization: Optional[str] = Header(default=None)):
    verify_auth(authorization)
    rgb = decode_rgb_image(req.imageBase64)
    return {"ok": True, "score": score_effb4_rgb(rgb, req.faceBox)}


@app.post("/deepfake/batch")
def run_deepfake_batch(req: DeepfakeBatchRequest, authorization: Optional[str] = Header(default=None)):
    verify_auth(authorization)
    scores = [score_effb4_rgb(decode_rgb_image(item.imageBase64), item.faceBox) for item in req.frames[:32]]
    return {"ok": True, "scores": scores}


@app.post("/transcribe")
def run_transcribe(req: TranscribeRequest, authorization: Optional[str] = Header(default=None)):
    verify_auth(authorization)
    if VOSK_MODEL is None or KaldiRecognizer is None:
        raise HTTPException(status_code=503, detail="Vosk ASR model not loaded")

    wav_bytes = base64.b64decode(req.pcmWavBase64)
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        if wf.getnchannels() != 1 or wf.getsampwidth() != 2 or wf.getframerate() != 16000:
            raise HTTPException(status_code=400, detail="Expected 16kHz mono 16-bit PCM WAV")
        pcm_frames = wf.readframes(wf.getnframes())

    active_grammar = list(req.grammar or DEFAULT_GRAMMAR)
    if "[unk]" not in active_grammar:
        active_grammar.append("[unk]")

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
