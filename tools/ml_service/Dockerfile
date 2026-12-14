# Multi-stage Docker build:
# Stage 1 (builder): downloads verified weights + exports DeepfakeBench ONNX using CPU PyTorch
# Stage 2 (runtime): slim Python 3.11 + FastAPI + onnxruntime + vosk (zero PyTorch in final image)

FROM python:3.11-slim AS builder

ENV DEBIAN_FRONTEND=noninteractive \
    ML_MODELS_DIR=/models

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
    --extra-index-url https://download.pytorch.org/whl/cpu \
    torch torchvision \
    numpy onnx onnxruntime efficientnet-pytorch pyyaml

COPY prepare_models.py /tmp/prepare_models.py
RUN python3 /tmp/prepare_models.py

FROM python:3.11-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ML_MODELS_DIR=/models \
    PORT=7860

WORKDIR /app

COPY --from=builder /models /models
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY app.py /app/app.py

# Support Hugging Face Spaces non-root execution (UID 1000) & Google Cloud Run
RUN chmod -R a+rX /models /app

EXPOSE 7860

CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${PORT:-7860}"]
