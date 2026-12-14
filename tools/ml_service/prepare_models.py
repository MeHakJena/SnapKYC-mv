#!/usr/bin/env python3
"""
Self-contained model downloader & ONNX exporter for the Dockerized ML service.
Downloads MiniFASNet (2.7x + 4.0x + optional 128x128), DeepfakeBench EffB4, and Vosk,
verifies SHA-256 hashes, exports deepfakebench_effb4.onnx, and removes PyTorch/.pth/.zip clutter.
"""

import hashlib
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

MODELS_DIR = Path(os.environ.get("ML_MODELS_DIR", "/models"))
MODELS_DIR.mkdir(parents=True, exist_ok=True)
CACHE_DIR = Path("/tmp/ml_build_cache")
CACHE_DIR.mkdir(parents=True, exist_ok=True)

ARTIFACTS = [
    (
        "2.7_80x80_MiniFASNetV2.onnx",
        "https://raw.githubusercontent.com/QingHeYang/Silent-Face-Anti-Spoofing-onnx/main/onnx/2.7_80x80_MiniFASNetV2.onnx",
        "0cbe5caec95c31de9d2ef845cb85407d76aecd1b6a2c0e343f7d35306bfbccb8",
    ),
    (
        "4_0_0_80x80_MiniFASNetV1SE.onnx",
        "https://raw.githubusercontent.com/QingHeYang/Silent-Face-Anti-Spoofing-onnx/main/onnx/4_0_0_80x80_MiniFASNetV1SE.onnx",
        "a25886a85cdcfa2c4ea23edb71de35f250c17827b4cadd253a972b28c80fdf1e",
    ),
    (
        "minifas_128.onnx",
        "https://raw.githubusercontent.com/facenox/face-antispoof-onnx/main/models/best_model_quantized.onnx",
        "fde20585635cae62ed1d41796f76b6f8bc4b92cd91ec1cf0f1bc6485d2d587a9",
    ),
    (
        "effnb4_best.pth",
        "https://huggingface.co/ADPer/verity-weights/resolve/main/deepfakebench/effnb4_best.pth",
        "74cbd82d7be1bf5e6adec717824274a95b4509b02e1e78401608d32b3cbeaf0f",
    ),
    (
        "vosk-model-small-en-us-0.15.zip",
        "https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
        "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498",
    ),
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def download_all() -> None:
    for name, url, expected in ARTIFACTS:
        target = (CACHE_DIR if name.endswith((".pth", ".zip")) else MODELS_DIR) / name
        print(f"[prepare] Downloading {name}...")
        subprocess.check_call(["curl", "-fsSL", "--retry", "3", "-o", str(target), url])
        actual = sha256_file(target)
        if actual != expected:
            raise RuntimeError(f"SHA-256 mismatch for {name}: expected {expected}, got {actual}")

    vosk_zip = CACHE_DIR / "vosk-model-small-en-us-0.15.zip"
    with zipfile.ZipFile(vosk_zip, "r") as zf:
        zf.extractall(MODELS_DIR)
    vosk_zip.unlink(missing_ok=True)


def export_deepfakebench() -> None:
    bench_dir = CACHE_DIR / "DeepfakeBench"
    subprocess.check_call(
        ["git", "clone", "--depth", "1", "https://github.com/SCLBD/DeepfakeBench.git", str(bench_dir)]
    )
    sys.path.insert(0, str(bench_dir / "training"))

    import numpy as np
    import onnxruntime as ort
    import torch
    import torch.nn as nn
    from networks.efficientnetb4 import EfficientNetB4

    class Wrapper(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.backbone = EfficientNetB4(
                {"num_classes": 2, "inc": 3, "dropout": False, "mode": "Original", "pretrained": None}
            )

        def forward(self, image: torch.Tensor) -> torch.Tensor:
            return self.backbone.classifier(self.backbone.features(image))

    ckpt_path = CACHE_DIR / "effnb4_best.pth"
    raw = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    if isinstance(raw, dict):
        state = raw.get("state_dict") or raw.get("model") or raw
    else:
        state = raw

    cleaned = {}
    for k, v in state.items():
        name = k[7:] if k.startswith("module.") else k
        if not name.startswith("backbone."):
            name = f"backbone.{name}"
        cleaned[name] = v

    model = Wrapper().eval()
    missing, unexpected = model.load_state_dict(cleaned, strict=False)
    print(f"[prepare] Loaded EffB4 weights (missing={len(missing)}, unexpected={len(unexpected)})")

    out_onnx = MODELS_DIR / "deepfakebench_effb4.onnx"
    dummy = torch.randn(1, 3, 256, 256, dtype=torch.float32)
    with torch.no_grad():
        pt_out = model(dummy).numpy()

    torch.onnx.export(
        model,
        dummy,
        str(out_onnx),
        input_names=["image"],
        output_names=["logits"],
        dynamic_axes={"image": {0: "batch"}, "logits": {0: "batch"}},
        opset_version=14,
        do_constant_folding=True,
        dynamo=False,
    )
    sess = ort.InferenceSession(str(out_onnx), providers=["CPUExecutionProvider"])
    ort_out = sess.run(["logits"], {"image": dummy.numpy()})[0]
    max_diff = float(np.max(np.abs(pt_out - ort_out)))
    if max_diff > 1e-3:
        raise RuntimeError(f"ONNX parity drift exceeded tolerance: {max_diff}")
    print(f"[prepare] Exported {out_onnx} ({out_onnx.stat().st_size / (1024 * 1024):.1f} MB, diff={max_diff:.6f})")


def main() -> None:
    download_all()
    export_deepfakebench()
    shutil.rmtree(CACHE_DIR, ignore_errors=True)
    print("[prepare] Done! Ready in", MODELS_DIR)


if __name__ == "__main__":
    main()
