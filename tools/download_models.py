#!/usr/bin/env python3
"""
Download pretrained local research models into `server/models/local/` with SHA-256 verification.
All downloaded artifacts stay ignored by git (`server/models/local/` is in `.gitignore`).

Usage:
  python3 tools/download_models.py               # core PAD + DeepfakeBench + Vosk
  python3 tools/download_models.py --with-mini128  # also fetch optional 128x128 MiniFAS comparison ONNX
"""

import argparse
import hashlib
import os
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
LOCAL_MODELS_DIR = ROOT_DIR / "server" / "models" / "local"

MODELS = [
    {
        "key": "minifasnet_27",
        "filename": "2.7_80x80_MiniFASNetV2.onnx",
        "url": "https://raw.githubusercontent.com/QingHeYang/Silent-Face-Anti-Spoofing-onnx/main/onnx/2.7_80x80_MiniFASNetV2.onnx",
        "sha256": "0cbe5caec95c31de9d2ef845cb85407d76aecd1b6a2c0e343f7d35306bfbccb8",
        "license": "Apache-2.0",
        "optional": False,
    },
    {
        "key": "minifasnet_40",
        "filename": "4_0_0_80x80_MiniFASNetV1SE.onnx",
        "url": "https://raw.githubusercontent.com/QingHeYang/Silent-Face-Anti-Spoofing-onnx/main/onnx/4_0_0_80x80_MiniFASNetV1SE.onnx",
        "sha256": "a25886a85cdcfa2c4ea23edb71de35f250c17827b4cadd253a972b28c80fdf1e",
        "license": "Apache-2.0",
        "optional": False,
    },
    {
        "key": "deepfakebench_effb4_pth",
        "filename": "effnb4_best.pth",
        "url": "https://huggingface.co/ADPer/verity-weights/resolve/main/deepfakebench/effnb4_best.pth",
        "sha256": "74cbd82d7be1bf5e6adec717824274a95b4509b02e1e78401608d32b3cbeaf0f",
        "license": "CC BY-NC 4.0 (Research only)",
        "optional": False,
    },
    {
        "key": "vosk_small_en_us",
        "filename": "vosk-model-small-en-us-0.15.zip",
        "url": "https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
        "sha256": "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498",
        "extract_dir": "vosk-model-small-en-us-0.15",
        "license": "Apache-2.0",
        "optional": False,
    },
    {
        "key": "face_antispoof_mini128",
        "filename": "minifas_128.onnx",
        "url": "https://raw.githubusercontent.com/facenox/face-antispoof-onnx/main/models/best_model_quantized.onnx",
        "sha256": "fde20585635cae62ed1d41796f76b6f8bc4b92cd91ec1cf0f1bc6485d2d587a9",
        "license": "MIT",
        "optional": True,
    },
]


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def download_with_curl(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    cmd = ["curl", "-fL", "--retry", "3", "--progress-bar", "-o", str(tmp), url]
    subprocess.check_call(cmd)
    tmp.replace(dest)


def main() -> int:
    parser = argparse.ArgumentParser(description="Download local research models with SHA-256 verification")
    parser.add_argument("--with-mini128", action="store_true", help="Also download optional 128x128 face-antispoof ONNX")
    parser.add_argument("--force", action="store_true", help="Re-download existing files")
    args = parser.parse_args()

    LOCAL_MODELS_DIR.mkdir(parents=True, exist_ok=True)
    failures = 0

    for item in MODELS:
        if item["optional"] and not args.with_mini128:
            continue

        dest = LOCAL_MODELS_DIR / item["filename"]
        if not dest.exists() or args.force:
            print(f"\n[{item['key']}] Downloading {item['filename']} ({item['license']})...")
            try:
                download_with_curl(item["url"], dest)
            except Exception as exc:
                print(f"[ERROR] Failed to download {item['filename']}: {exc}")
                print(f"        Manual URL: {item['url']}")
                failures += 1
                continue
        else:
            print(f"[{item['key']}] Already exists: {dest.name}")

        actual_hash = file_sha256(dest)
        expected = item.get("sha256")
        if expected and actual_hash != expected:
            print(f"[ERROR] SHA-256 mismatch for {dest.name}!")
            print(f"        expected: {expected}")
            print(f"        actual:   {actual_hash}")
            failures += 1
            continue
        print(f"        SHA-256: {actual_hash} ({'VERIFIED' if expected else 'recorded'})")

        extract_dir = item.get("extract_dir")
        if extract_dir:
            target_dir = LOCAL_MODELS_DIR / extract_dir
            if not target_dir.exists() or args.force:
                print(f"        Extracting {dest.name} -> {target_dir} ...")
                with zipfile.ZipFile(dest, "r") as zf:
                    zf.extractall(LOCAL_MODELS_DIR)

    if failures:
        print(f"\nCompleted with {failures} error(s).", file=sys.stderr)
        return 1

    print("\nAll local model assets ready in server/models/local/.")
    print("Next step (if converting DeepfakeBench checkpoint to ONNX):")
    print("  python3 tools/export_deepfakebench_onnx.py")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
