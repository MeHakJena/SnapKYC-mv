# Local Fraud-Defense Model Card (Research / PoC Use Only)

> **IMPORTANT:** The models stored in `server/models/local/` are open research models downloaded locally for academic / proof-of-concept evaluation. DeepfakeBench weights are **CC BY-NC 4.0 (Non-Commercial)** and must **never** be committed to the public repository (`server/models/local/` is excluded via `.gitignore`) or used in production without commercial licensing or retraining.

---

## 1. Passive PAD — Silent-Face-Anti-Spoofing (MiniFASNet)
- **Files:**
  - `2.7_80x80_MiniFASNetV2.onnx` (crop scale `2.7`, `80×80` BGR `[0..255]`)
  - `4_0_0_80x80_MiniFASNetV1SE.onnx` (crop scale `4.0`, `80×80` BGR `[0..255]`)
- **Upstream Source:** `minivision-ai/Silent-Face-Anti-Spoofing` (ONNX export via `QingHeYang/Silent-Face-Anti-Spoofing-onnx`)
- **License:** Apache-2.0
- **Training Data:** Minivision internal face anti-spoofing dataset (live faces vs. printed paper photos & replayed mobile/tablet screens).
- **Outputs:** 3-class softmax `[attack_paper/other, live, attack_replay]`, fused across both scales (`spoofScore = 1 - mean(live_prob_2.7, live_prob_4.0)`).

### Optional Comparison Variant (`DEFENSE_PAD_VARIANT=mini128` or `both`)
- **File:** `minifas_128.onnx`
- **Source:** `facenox/face-antispoof-onnx` (`best_model_quantized.onnx`)
- **License:** MIT
- **Preprocessing:** Square reflected face expansion (`1.5×`), `128×128` BGR `[0..1]`, 2-class logits `[real, spoof]`.

---

## 2. Deepfake Detection — DeepfakeBench EfficientNet-B4
- **Files:**
  - `effnb4_best.pth` (PyTorch checkpoint)
  - `deepfakebench_effb4.onnx` (exported via `tools/export_deepfakebench_onnx.py`)
- **Upstream Source:** `SCLBD/DeepfakeBench` (`https://github.com/SCLBD/DeepfakeBench`, checkpoint hosted via `ADPer/verity-weights`)
- **License:** **CC BY-NC 4.0 (Non-Commercial Research Use Only)**
- **Training Data:** FaceForensics++ (`FF++ c23`: Deepfakes, Face2Face, FaceSwap, NeuralTextures).
- **Preprocessing:** `1.3×` expanded face crop, `256×256` RGB, normalized with `mean=[0.5, 0.5, 0.5]`, `std=[0.5, 0.5, 0.5]`.
- **Used in:** Both `deepfake_live_effb4` (live sampled frames + 3-of-5 debounce) and `deepfake_postcall_effb4` (collected keyframes & offline simulation).

---

## 3. Speech / Random Digits ASR — Vosk Small English
- **Directory:** `vosk-model-small-en-us-0.15/` (archive `vosk-model-small-en-us-0.15.zip`)
- **Upstream Source:** Alpha Cephei (`https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip`)
- **SHA-256 (zip):** `30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498`
- **License:** Apache-2.0
- **Training Data:** Librispeech, TED-LIUM, Mozilla Common Voice, and Kaldi open speech corpora.
- **Usage:** Runs locally via `tools/asr_server.py` (`16 kHz` mono PCM WAV), restricted to digit grammar (`zero`, `oh`, `one`–`nine`, `[unk]`).
