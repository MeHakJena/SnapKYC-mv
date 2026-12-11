#!/usr/bin/env python3
"""
Export DeepfakeBench's EfficientNet-B4 checkpoint (`effnb4_best.pth`) to ONNX
using DeepfakeBench's own model definition (`training/networks/efficientnetb4.py`).

Notice: DeepfakeBench weights are licensed CC BY-NC 4.0 (research use only) and
must stay in `server/models/local/` (git-ignored).

Usage:
  pip3 install torch onnx onnxruntime efficientnet-pytorch pyyaml
  python3 tools/export_deepfakebench_onnx.py
"""

import argparse
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
import torch
import torch.nn as nn

ROOT_DIR = Path(__file__).resolve().parent.parent
LOCAL_DIR = ROOT_DIR / "server" / "models" / "local"
DEFAULT_CKPT = LOCAL_DIR / "effnb4_best.pth"
DEFAULT_OUT = LOCAL_DIR / "deepfakebench_effb4.onnx"
DEFAULT_BENCH_DIR = LOCAL_DIR / ".cache" / "DeepfakeBench"


def ensure_deepfakebench_repo(bench_dir: Path) -> Path:
    if (bench_dir / "training" / "networks" / "efficientnetb4.py").exists():
        return bench_dir
    bench_dir.parent.mkdir(parents=True, exist_ok=True)
    print(f"[export] Shallow-cloning SCLBD/DeepfakeBench into {bench_dir} ...")
    subprocess.check_call(
        ["git", "clone", "--depth", "1", "https://github.com/SCLBD/DeepfakeBench.git", str(bench_dir)]
    )
    return bench_dir


def build_deepfakebench_effb4(bench_dir: Path, num_classes: int = 2) -> nn.Module:
    """
    Instantiate DeepfakeBench's exact `EfficientNetB4` architecture from `training/networks/efficientnetb4.py`.
    """
    training_dir = bench_dir / "training"
    if str(training_dir) not in sys.path:
        sys.path.insert(0, str(training_dir))

    try:
        from networks.efficientnetb4 import EfficientNetB4
    except ImportError as exc:
        raise SystemExit(
            f"Could not import DeepfakeBench EfficientNetB4 ({exc}). "
            "Install dependencies locally with:\n  pip3 install efficientnet-pytorch pyyaml"
        ) from exc

    backbone_cfg = {
        "num_classes": num_classes,
        "inc": 3,
        "dropout": False,
        "mode": "Original",
        "pretrained": None,
    }

    class DeepfakeBenchEffB4Wrapper(nn.Module):
        """Wraps DeepfakeBench EfficientNetB4 features + classifier head returning logits [B, 2]."""

        def __init__(self) -> None:
            super().__init__()
            self.backbone = EfficientNetB4(backbone_cfg)

        def forward(self, image: torch.Tensor) -> torch.Tensor:
            feat = self.backbone.features(image)
            return self.backbone.classifier(feat)

    return DeepfakeBenchEffB4Wrapper()


def load_checkpoint_weights(model: nn.Module, ckpt_path: Path) -> None:
    raw = torch.load(str(ckpt_path), map_location="cpu", weights_only=False)
    if isinstance(raw, dict):
        if "state_dict" in raw:
            state = raw["state_dict"]
        elif "model" in raw:
            state = raw["model"]
        else:
            state = raw
    else:
        state = raw

    cleaned = {}
    for k, v in state.items():
        name = k[7:] if k.startswith("module.") else k
        if not name.startswith("backbone."):
            name = f"backbone.{name}"
        cleaned[name] = v

    missing, unexpected = model.load_state_dict(cleaned, strict=False)
    if missing:
        print(f"[export] Warning — missing keys ({len(missing)}): {missing[:5]}")
    if unexpected:
        print(f"[export] Note — ignored unexpected keys ({len(unexpected)}): {unexpected[:5]}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Export DeepfakeBench EfficientNet-B4 checkpoint to ONNX")
    parser.add_argument("--checkpoint", type=Path, default=DEFAULT_CKPT)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--deepfakebench-dir", type=Path, default=DEFAULT_BENCH_DIR)
    parser.add_argument("--resolution", type=int, default=256)
    args = parser.parse_args()

    if not args.checkpoint.exists():
        print(f"[ERROR] Checkpoint not found: {args.checkpoint}", file=sys.stderr)
        print("        Run `python3 tools/download_models.py` first.", file=sys.stderr)
        return 1

    bench_dir = ensure_deepfakebench_repo(args.deepfakebench_dir)
    model = build_deepfakebench_effb4(bench_dir)
    load_checkpoint_weights(model, args.checkpoint)
    model.eval()

    dummy = torch.randn(1, 3, args.resolution, args.resolution, dtype=torch.float32)
    with torch.no_grad():
        pt_out = model(dummy).numpy()

    args.output.parent.mkdir(parents=True, exist_ok=True)
    ext_data = Path(str(args.output) + ".data")
    if ext_data.exists():
        ext_data.unlink()

    torch.onnx.export(
        model,
        dummy,
        str(args.output),
        input_names=["image"],
        output_names=["logits"],
        opset_version=14,
        do_constant_folding=True,
        dynamo=False,
        dynamic_axes={"image": {0: "batch"}, "logits": {0: "batch"}},
    )
    print(f"[export] Saved ONNX model to {args.output} ({args.output.stat().st_size / (1024 * 1024):.1f} MB)")

    sess = ort.InferenceSession(str(args.output), providers=["CPUExecutionProvider"])
    ort_out = sess.run(["logits"], {"image": dummy.numpy()})[0]
    max_diff = float(np.max(np.abs(pt_out - ort_out)))
    print(f"[export] PyTorch vs ONNX parity check: max_abs_diff = {max_diff:.6f}")
    if max_diff > 1e-3:
        print("[ERROR] ONNX parity drift exceeded tolerance!", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
