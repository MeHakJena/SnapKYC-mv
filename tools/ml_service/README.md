---
title: SnapKYC ML Service
emoji: 🛡️
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# SnapKYC MV — Remote ML Inference Service (Free-Tier Split)

Hosts the heavy ML models outside Render's 512 MB free-tier Node container:
- **Passive PAD:** Silent-Face MiniFASNet (`2.7x` + `4.0x` + optional `128x128`) -> `POST /pad`
- **Deepfake Detection:** DeepfakeBench EfficientNet-B4 (`deepfakebench_effb4.onnx`) -> `POST /deepfake`, `POST /deepfake/batch`
- **Random-Digit ASR:** Vosk (`vosk-model-small-en-us-0.15`) -> `POST /transcribe`

> **Notice:** DeepfakeBench EfficientNet-B4 weights (`effnb4_best.pth`) are **CC BY-NC 4.0 (research / demo use only)**. Set `ML_API_TOKEN` as a Space/Cloud Run secret and matching `ML_API_TOKEN` on Render to lock down endpoints.

## Deploy to Hugging Face Spaces (Free 16 GB RAM CPU)
1. Create a new Space at `https://huggingface.co/new-space` with **SDK = Docker** and **Hardware = CPU basic (free, 16 GB RAM)**.
2. Upload all files inside `tools/ml_service/` (`Dockerfile`, `prepare_models.py`, `requirements.txt`, `app.py`, `README.md`) to the Space repo.
3. Optional (recommended): under Space **Settings → Variables and secrets**, add secret `ML_API_TOKEN` (any random string).
4. Once `GET /health` returns `{"ok": true, "deepfakeLoaded": true, ...}`, copy your Space URL (`https://<user>-<space>.hf.space`) into Render env vars:
   - `DEFENSE_LAYER_ENABLED=true`
   - `DEFENSE_ASR_PROVIDER=vosk`
   - `PAD_API_URL=https://<user>-<space>.hf.space`
   - `DEEPFAKE_API_URL=https://<user>-<space>.hf.space`
   - `ASR_API_URL=https://<user>-<space>.hf.space`
   - `ML_API_TOKEN=<same-secret-if-set>`

## Test locally against existing `server/models/local/`
```bash
pip3 install -r tools/ml_service/requirements.txt
uvicorn --app-dir tools/ml_service app:app --host 127.0.0.1 --port 7860
```
