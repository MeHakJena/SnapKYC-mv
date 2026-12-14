// Passive Presentation Attack Detection (PAD) using Silent-Face-Anti-Spoofing MiniFASNet ONNX:
// - 2.7x crop scale: 2.7_80x80_MiniFASNetV2.onnx (Apache-2.0)
// - 4.0x crop scale: 4_0_0_80x80_MiniFASNetV1SE.onnx (Apache-2.0)
// Optional comparison switch: face-antispoof-onnx (128x128 MiniFASNetV2-SE quantized/FP32)
// controlled by config (`defenseConfig.detectors.passivePad.variant` / DEFENSE_PAD_VARIANT).
// Falls back cleanly to a `not_evaluated` stub if local model weights have not been downloaded.
import fs from 'node:fs';
import * as ort from 'onnxruntime-node';
import { defenseConfig } from '../../../config/defense.config.js';
import { encodeRgbToJpeg, resizeRgb } from '../image.js';
import { detectFacesOnRgb } from './faceCount.js';

const sessionCache = new Map();

function softmax(logits) {
  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    if (logits[i] > max) max = logits[i];
  }
  let sum = 0;
  const exps = new Array(logits.length);
  for (let i = 0; i < logits.length; i++) {
    const e = Math.exp(logits[i] - max);
    exps[i] = e;
    sum += e;
  }
  return exps.map((e) => (sum > 0 ? e / sum : 0));
}

async function getOrLoadSession(modelPath, intraOpNumThreads = 1) {
  if (!modelPath || !fs.existsSync(modelPath)) return null;
  if (sessionCache.has(modelPath)) return sessionCache.get(modelPath);

  const promise = ort.InferenceSession.create(modelPath, {
    intraOpNumThreads,
    enableCpuMemArena: false,
    enableMemPattern: false,
    logSeverityLevel: 3,
  });
  sessionCache.set(modelPath, promise);
  return promise;
}

/**
 * Exact Minivision Silent-Face `CropImage._get_new_box` implementation.
 * Converts a normalized [0..1] face box (or pixel xyxy) and expands by `scale`,
 * shifting boundaries inward to remain inside [0..width-1, 0..height-1].
 */
export function computeSilentFaceCropBox(width, height, faceBox, scale = 2.7) {
  let x1 = 0;
  let y1 = 0;
  let x2 = width;
  let y2 = height;

  if (faceBox && typeof faceBox.x1 === 'number') {
    const isNorm = faceBox.x2 <= 1.05 && faceBox.y2 <= 1.05 && faceBox.x1 >= -0.05;
    x1 = isNorm ? faceBox.x1 * width : faceBox.x1;
    y1 = isNorm ? faceBox.y1 * height : faceBox.y1;
    x2 = isNorm ? faceBox.x2 * width : faceBox.x2;
    y2 = isNorm ? faceBox.y2 * height : faceBox.y2;
  } else {
    x1 = width * 0.25;
    y1 = height * 0.2;
    x2 = width * 0.75;
    y2 = height * 0.8;
  }

  const boxW = Math.max(4, x2 - x1);
  const boxH = Math.max(4, y2 - y1);
  const effScale = Math.min((height - 1) / boxH, (width - 1) / boxW, scale);

  const newW = boxW * effScale;
  const newH = boxH * effScale;
  const cx = x1 + boxW / 2;
  const cy = y1 + boxH / 2;

  let left = cx - newW / 2;
  let top = cy - newH / 2;
  let right = cx + newW / 2;
  let bottom = cy + newH / 2;

  if (left < 0) {
    right -= left;
    left = 0;
  }
  if (top < 0) {
    bottom -= top;
    top = 0;
  }
  if (right > width - 1) {
    left -= right - width + 1;
    right = width - 1;
  }
  if (bottom > height - 1) {
    top -= bottom - height + 1;
    bottom = height - 1;
  }

  return {
    left: Math.max(0, Math.trunc(left)),
    top: Math.max(0, Math.trunc(top)),
    right: Math.min(width - 1, Math.trunc(right)),
    bottom: Math.min(height - 1, Math.trunc(bottom)),
  };
}

/**
 * Extract cropped RGB buffer and convert to MiniFASNet ONNX tensor:
 * BGR channel order, unnormalized float32 in [0, 255], NCHW (1, 3, 80, 80).
 */
export function preprocessMiniFasNetTensor(rgb, width, height, faceBox, scale = 2.7, outSize = 80) {
  const { left, top, right, bottom } = computeSilentFaceCropBox(width, height, faceBox, scale);
  const cw = Math.max(2, right - left + 1);
  const ch = Math.max(2, bottom - top + 1);
  const cropped = Buffer.allocUnsafe(cw * ch * 3);

  for (let y = 0; y < ch; y++) {
    const sy = Math.min(height - 1, top + y);
    const srcOffset = (sy * width + left) * 3;
    const dstOffset = y * cw * 3;
    Buffer.from(rgb.buffer, rgb.byteOffset + srcOffset, cw * 3).copy(cropped, dstOffset);
  }

  const resized = resizeRgb(cropped, cw, ch, outSize, outSize);
  const plane = outSize * outSize;
  const data = new Float32Array(3 * plane);

  // Silent-Face OpenCV order: B, G, R in [0, 255]
  for (let i = 0; i < plane; i++) {
    const si = i * 3;
    data[i] = resized[si + 2];             // B
    data[plane + i] = resized[si + 1];     // G
    data[2 * plane + i] = resized[si];     // R
  }

  return new ort.Tensor('float32', data, [1, 3, outSize, outSize]);
}

/**
 * Preprocess crop for optional `face-antispoof-onnx` (MiniFASNetV2-SE 128x128):
 * Square expansion around face center, aspect-preserved letterbox resize to 128x128,
 * BGR normalized to [0.0, 1.0], NCHW (1, 3, 128, 128).
 */
export function preprocessMini128Tensor(rgb, width, height, faceBox, expansion = 1.5, outSize = 128) {
  const x1 = (faceBox?.x1 ?? 0.25) * width;
  const y1 = (faceBox?.y1 ?? 0.2) * height;
  const x2 = (faceBox?.x2 ?? 0.75) * width;
  const y2 = (faceBox?.y2 ?? 0.8) * height;
  const bw = Math.max(4, x2 - x1);
  const bh = Math.max(4, y2 - y1);
  const maxDim = Math.max(bw, bh);
  const cx = x1 + bw / 2;
  const cy = y1 + bh / 2;
  const cropSize = Math.max(8, Math.round(maxDim * expansion));
  const sx = Math.round(cx - cropSize / 2);
  const sy = Math.round(cy - cropSize / 2);

  // Reflect-pad out-of-bounds pixels (matching cv2.BORDER_REFLECT_101)
  const reflect = (idx, limit) => {
    let v = idx;
    while (v < 0 || v >= limit) {
      if (v < 0) v = -v;
      if (v >= limit) v = Math.max(0, 2 * limit - 2 - v);
    }
    return Math.min(limit - 1, Math.max(0, v));
  };

  const square = Buffer.allocUnsafe(cropSize * cropSize * 3);
  for (let dy = 0; dy < cropSize; dy++) {
    const ry = reflect(sy + dy, height);
    for (let dx = 0; dx < cropSize; dx++) {
      const rx = reflect(sx + dx, width);
      const si = (ry * width + rx) * 3;
      const di = (dy * cropSize + dx) * 3;
      square[di] = rgb[si];
      square[di + 1] = rgb[si + 1];
      square[di + 2] = rgb[si + 2];
    }
  }

  const resized = resizeRgb(square, cropSize, cropSize, outSize, outSize);
  const plane = outSize * outSize;
  const data = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const si = i * 3;
    data[i] = resized[si + 2] / 255.0;             // B
    data[plane + i] = resized[si + 1] / 255.0;     // G
    data[2 * plane + i] = resized[si] / 255.0;     // R
  }
  return new ort.Tensor('float32', data, [1, 3, outSize, outSize]);
}

async function runMiniFasSingle(session, rgb, width, height, faceBox, scale) {
  const tensor = preprocessMiniFasNetTensor(rgb, width, height, faceBox, scale, 80);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  const outTensor = outputs[session.outputNames[0]];
  const probs = softmax(outTensor.data);
  // Silent-Face class mapping: index 1 = Live/Real, index 0 & 2 = Print/Replay Spoof
  return {
    probs,
    liveProb: probs[1] ?? 0,
    spoofScore: Math.max(0, Math.min(1, 1 - (probs[1] ?? 0))),
  };
}

async function runMini128Single(session, rgb, width, height, faceBox, cfg) {
  const tensor = preprocessMini128Tensor(rgb, width, height, faceBox, cfg.mini128Scale, cfg.mini128Size);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  const logits = outputs[session.outputNames[0]].data;
  const probs = softmax(logits);
  // face-antispoof-onnx: logits[0] = real, logits[1] = spoof
  const spoofScore = Math.max(0, Math.min(1, probs[1] ?? 0));
  return {
    probs,
    realLogit: Number(logits[0] ?? 0),
    spoofLogit: Number(logits[1] ?? 0),
    spoofScore,
  };
}

/**
 * Initialize Silent-Face MiniFASNet ONNX sessions once (or skip cleanly if local files are absent).
 */
export async function initPassivePadModels(cfg = defenseConfig.detectors.passivePad) {
  const start = Date.now();
  const [s27, s40, s128] = await Promise.all([
    cfg.variant !== 'mini128' ? getOrLoadSession(cfg.model27Path, cfg.intraOpNumThreads) : null,
    cfg.variant !== 'mini128' ? getOrLoadSession(cfg.model40Path, cfg.intraOpNumThreads) : null,
    cfg.variant === 'mini128' || cfg.variant === 'both'
      ? getOrLoadSession(cfg.mini128Path, cfg.intraOpNumThreads)
      : null,
  ]);
  return {
    session27: s27,
    session40: s40,
    session128: s128,
    loadMs: Date.now() - start,
  };
}

/**
 * Call external FastAPI PAD endpoint when local ONNX weights are absent (e.g. Render free tier).
 */
async function runRemotePad(cfg, sample, faceBox, fetchImpl = fetch) {
  const endpoint = `${cfg.apiUrl.replace(/\/+$/, '')}/pad`;
  const jpeg = encodeRgbToJpeg(sample.rgb, sample.width, sample.height, 85);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;

  const resp = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      imageBase64: jpeg.toString('base64'),
      faceBox: faceBox ? { x1: faceBox.x1, y1: faceBox.y1, x2: faceBox.x2, y2: faceBox.y2 } : null,
      variant: cfg.variant,
    }),
    signal: AbortSignal.timeout(cfg.apiTimeoutMs || 5000),
  });
  if (!resp.ok) throw new Error(`PAD HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data?.ok || typeof data.score !== 'number') {
    throw new Error(data?.error || 'PAD invalid remote response');
  }
  return data;
}

/**
 * Create the `passive_pad_minifasnet` Detector.
 * @param {{ model27Path?: string, model40Path?: string, mini128Path?: string, variant?: string, apiUrl?: string, apiTimeoutMs?: number, apiToken?: string, fetchImpl?: Function, inferenceFn?: Function }} [opts]
 * @returns {import('../types.js').Detector}
 */
export function createPassivePadDetector(opts = {}) {
  const baseCfg = defenseConfig.detectors.passivePad;
  const cfg = {
    ...baseCfg,
    ...(opts.variant ? { variant: opts.variant } : {}),
    ...(opts.model27Path ? { model27Path: opts.model27Path } : {}),
    ...(opts.model40Path ? { model40Path: opts.model40Path } : {}),
    ...(opts.mini128Path ? { mini128Path: opts.mini128Path } : {}),
    ...(opts.apiUrl !== undefined ? { apiUrl: opts.apiUrl } : {}),
    ...(opts.apiTimeoutMs ? { apiTimeoutMs: opts.apiTimeoutMs } : {}),
    ...(opts.apiToken !== undefined ? { apiToken: opts.apiToken } : {}),
  };
  const inferenceFn = opts.inferenceFn;
  const fetchImpl = opts.fetchImpl || fetch;

  return {
    name: 'passive_pad_minifasnet',
    layer: 'pad',
    mode: 'both',
    sampleKinds: ['frame'],
    version: '2.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame') {
        throw new Error('passive_pad_minifasnet expects a frame sample');
      }

      const timestampMs = sample.timestampMs || 0;
      let faceBox = sample.faces?.[0] || null;

      // Custom test hook support
      if (typeof inferenceFn === 'function') {
        const raw = await inferenceFn({
          rgb: sample.rgb,
          width: sample.width,
          height: sample.height,
          faceBox,
        });
        const score = Number(Math.max(0, Math.min(1, raw)).toFixed(4));
        const spoof = score >= cfg.threshold;
        return {
          detector: 'passive_pad_minifasnet',
          version: '2.0.0',
          score,
          passed: !spoof,
          severity: spoof ? 'critical' : null,
          reasonCode: spoof ? 'PASSIVE_PAD_SPOOF' : 'PASSIVE_PAD_LIVE',
          message: spoof
            ? `MiniFASNet passive PAD flagged possible presentation attack (score=${score})`
            : `MiniFASNet passive PAD clear (score=${score})`,
          suggestedAction: spoof ? 'Trigger a screen-flash or closer/farther liveness challenge' : null,
          evidence: { stub: false, threshold: cfg.threshold, variant: cfg.variant },
          timestampMs,
        };
      }

      const { session27, session40, session128 } = await initPassivePadModels(cfg);
      const hasMiniFas = Boolean(session27 || session40);
      const hasMini128 = Boolean(session128);
      const useRemote = !hasMiniFas && !hasMini128 && Boolean(cfg.apiUrl);

      if (!hasMiniFas && !hasMini128 && !useRemote) {
        return {
          detector: 'passive_pad_minifasnet',
          version: '2.0.0-STUB',
          score: cfg.stubClearScore,
          passed: true,
          severity: null,
          reasonCode: 'STUB_PAD_UNAVAILABLE',
          message: '[STUB] Passive PAD model weights not downloaded yet (run tools/download_models.py)',
          suggestedAction: null,
          evidence: {
            stub: true,
            status: 'not_evaluated',
            variant: cfg.variant,
            expectedPaths: [cfg.model27Path, cfg.model40Path],
          },
          timestampMs,
        };
      }

      if (!faceBox) {
        try {
          const faces = await detectFacesOnRgb(sample.rgb, sample.width, sample.height);
          faceBox = faces?.[0] || null;
        } catch {}
      }

      if (!faceBox) {
        return {
          detector: 'passive_pad_minifasnet',
          version: '2.0.0',
          score: 0,
          passed: true,
          severity: null,
          reasonCode: 'PAD_NO_FACE',
          message: 'Passive PAD skipped frame (no face detected)',
          suggestedAction: null,
          evidence: { stub: false, faceFound: false },
          timestampMs,
        };
      }

      if (useRemote) {
        try {
          const remote = await runRemotePad(cfg, sample, faceBox, fetchImpl);
          const finalScore = Number(Math.max(0, Math.min(1, remote.score)).toFixed(4));
          const spoof = finalScore >= cfg.threshold;
          return {
            detector: 'passive_pad_minifasnet',
            version: '2.0.0',
            score: finalScore,
            passed: !spoof,
            severity: spoof ? 'critical' : null,
            reasonCode: spoof ? 'PASSIVE_PAD_SPOOF' : 'PASSIVE_PAD_LIVE',
            message: spoof
              ? `Passive PAD (MiniFASNet remote) flagged possible spoof/replay (score=${finalScore})`
              : `Passive PAD (MiniFASNet remote) live (score=${finalScore})`,
            suggestedAction: spoof ? 'Trigger a screen-flash or closer/farther challenge to confirm liveness' : null,
            evidence: {
              stub: false,
              remote: true,
              variant: cfg.variant,
              threshold: cfg.threshold,
              minifasScore: remote.minifasScore ?? finalScore,
              ...(remote.mini128Score != null ? { mini128Score: remote.mini128Score } : {}),
            },
            timestampMs,
          };
        } catch (err) {
          return {
            detector: 'passive_pad_minifasnet',
            version: '2.0.0-STUB',
            score: cfg.stubClearScore,
            passed: true,
            severity: null,
            reasonCode: 'STUB_PAD_UNAVAILABLE',
            message: `[STUB] Remote Passive PAD unavailable (${err.message})`,
            suggestedAction: null,
            evidence: { stub: true, status: 'not_evaluated', remoteError: err.message },
            timestampMs,
          };
        }
      }

      const branches = [];
      let minifasScore = null;
      let mini128Score = null;

      if (hasMiniFas) {
        const subProbs = [];
        const modelDetails = {};
        if (session27) {
          const r27 = await runMiniFasSingle(session27, sample.rgb, sample.width, sample.height, faceBox, cfg.scale27);
          subProbs.push(r27.probs);
          modelDetails.scale27 = { liveProb: Number(r27.liveProb.toFixed(4)), spoofScore: Number(r27.spoofScore.toFixed(4)) };
        }
        if (session40) {
          const r40 = await runMiniFasSingle(session40, sample.rgb, sample.width, sample.height, faceBox, cfg.scale40);
          subProbs.push(r40.probs);
          modelDetails.scale40 = { liveProb: Number(r40.liveProb.toFixed(4)), spoofScore: Number(r40.spoofScore.toFixed(4)) };
        }
        // Silent-Face fusion: sum/average softmax vectors across 2.7x + 4.0x
        const fusedLive = subProbs.reduce((s, p) => s + (p[1] ?? 0), 0) / subProbs.length;
        minifasScore = Number(Math.max(0, Math.min(1, 1 - fusedLive)).toFixed(4));
        branches.push(minifasScore);
        modelDetails.fusedLiveProb = Number(fusedLive.toFixed(4));
      }

      if (hasMini128) {
        const r128 = await runMini128Single(session128, sample.rgb, sample.width, sample.height, faceBox, cfg);
        mini128Score = Number(r128.spoofScore.toFixed(4));
        branches.push(mini128Score);
      }

      const finalScore = Number(
        (branches.reduce((a, b) => a + b, 0) / Math.max(1, branches.length)).toFixed(4)
      );
      const spoof = finalScore >= cfg.threshold;

      return {
        detector: 'passive_pad_minifasnet',
        version: '2.0.0',
        score: finalScore,
        passed: !spoof,
        severity: spoof ? 'critical' : null,
        reasonCode: spoof ? 'PASSIVE_PAD_SPOOF' : 'PASSIVE_PAD_LIVE',
        message: spoof
          ? `Passive PAD (MiniFASNet) flagged possible spoof/replay (score=${finalScore})`
          : `Passive PAD (MiniFASNet) live (score=${finalScore})`,
        suggestedAction: spoof ? 'Trigger a screen-flash or closer/farther challenge to confirm liveness' : null,
        evidence: {
          stub: false,
          variant: cfg.variant,
          threshold: cfg.threshold,
          minifasScore,
          ...(mini128Score !== null ? { mini128Score } : {}),
        },
        timestampMs,
      };
    },
  };
}
