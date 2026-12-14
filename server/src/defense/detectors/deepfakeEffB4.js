// DeepfakeBench EfficientNet-B4 ONNX Detectors (live + post-call):
// - deepfake_live_effb4 (mode: "live"): runs on sampled LiveKit frames -> 3-of-5 debounce
// - deepfake_postcall_effb4 (mode: "post_call"): runs on keyframes / simulateSession video frames
// Matches DeepfakeBench preprocessing exactly: 1.3x face crop -> 256x256 RGB ->
// normalized with mean=[0.5, 0.5, 0.5], std=[0.5, 0.5, 0.5], NCHW (1, 3, 256, 256).
// Falls back cleanly to `not_evaluated` stub when local weights are absent.
import fs from 'node:fs';
import * as ort from 'onnxruntime-node';
import { defenseConfig } from '../../../config/defense.config.js';
import { encodeRgbToJpeg, resizeRgb } from '../image.js';
import { detectFacesOnRgb } from './faceCount.js';

const sessionCache = new Map();

function softmax2(logits) {
  if (logits.length === 1) {
    // Sigmoid single output: fake probability
    return 1 / (1 + Math.exp(-logits[0]));
  }
  const max = Math.max(logits[0], logits[1]);
  const eReal = Math.exp(logits[0] - max);
  const eFake = Math.exp(logits[1] - max);
  const sum = eReal + eFake;
  return sum > 0 ? eFake / sum : 0;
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
 * Extract expanded square face crop (1.3x DeepfakeBench alignment margin), resize to 256x256 RGB,
 * and normalize using DeepfakeBench EfficientNet-B4 config: mean=[0.5,0.5,0.5], std=[0.5,0.5,0.5].
 */
export function preprocessEffB4Tensor(
  rgb,
  width,
  height,
  faceBox,
  {
    inputSize = 256,
    cropScale = 1.3,
    mean = [0.5, 0.5, 0.5],
    std = [0.5, 0.5, 0.5],
  } = {}
) {
  const fx1 = (faceBox?.x1 ?? 0.15) * width;
  const fy1 = (faceBox?.y1 ?? 0.1) * height;
  const fx2 = (faceBox?.x2 ?? 0.85) * width;
  const fy2 = (faceBox?.y2 ?? 0.9) * height;

  const bw = Math.max(8, fx2 - fx1);
  const bh = Math.max(8, fy2 - fy1);
  const side = Math.max(bw, bh) * cropScale;
  const cx = fx1 + bw / 2;
  const cy = fy1 + bh / 2;

  const x1 = Math.max(0, Math.floor(cx - side / 2));
  const y1 = Math.max(0, Math.floor(cy - side / 2));
  const x2 = Math.min(width, Math.ceil(cx + side / 2));
  const y2 = Math.min(height, Math.ceil(cy + side / 2));

  const cw = Math.max(8, x2 - x1);
  const ch = Math.max(8, y2 - y1);
  const cropped = Buffer.allocUnsafe(cw * ch * 3);

  for (let y = 0; y < ch; y++) {
    const srcStart = ((y1 + y) * width + x1) * 3;
    const dstStart = y * cw * 3;
    Buffer.from(rgb.buffer, rgb.byteOffset + srcStart, cw * 3).copy(cropped, dstStart);
  }

  const resized = resizeRgb(cropped, cw, ch, inputSize, inputSize);
  const plane = inputSize * inputSize;
  const data = new Float32Array(3 * plane);

  for (let i = 0; i < plane; i++) {
    const si = i * 3;
    data[i] = (resized[si] / 255.0 - mean[0]) / std[0];
    data[plane + i] = (resized[si + 1] / 255.0 - mean[1]) / std[1];
    data[2 * plane + i] = (resized[si + 2] / 255.0 - mean[2]) / std[2];
  }

  return new ort.Tensor('float32', data, [1, 3, inputSize, inputSize]);
}

async function runEffB4Inference(session, rgb, width, height, faceBox, cfg) {
  const tensor = preprocessEffB4Tensor(rgb, width, height, faceBox, cfg);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  const logits = outputs[session.outputNames[0]].data;
  return Number(Math.max(0, Math.min(1, softmax2(logits))).toFixed(4));
}

export async function initDeepfakeEffB4Model(
  modelPath = defenseConfig.detectors.deepfakeLive.modelPath,
  intraOpNumThreads = 1
) {
  const start = Date.now();
  const session = await getOrLoadSession(modelPath, intraOpNumThreads);
  return { session, loadMs: Date.now() - start };
}

async function runRemoteDeepfakeSingle(cfg, rgb, width, height, faceBox, fetchImpl = fetch) {
  const endpoint = `${cfg.apiUrl.replace(/\/+$/, '')}/deepfake`;
  const jpeg = encodeRgbToJpeg(rgb, width, height, 85);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;

  const resp = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      imageBase64: jpeg.toString('base64'),
      faceBox: faceBox ? { x1: faceBox.x1, y1: faceBox.y1, x2: faceBox.x2, y2: faceBox.y2 } : null,
    }),
    signal: AbortSignal.timeout(cfg.apiTimeoutMs || 5000),
  });
  if (!resp.ok) throw new Error(`Deepfake HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data?.ok || typeof data.score !== 'number') {
    throw new Error(data?.error || 'Deepfake invalid remote response');
  }
  return Number(Math.max(0, Math.min(1, data.score)).toFixed(4));
}

async function runRemoteDeepfakeBatch(cfg, framePayloads, fetchImpl = fetch) {
  const endpoint = `${cfg.apiUrl.replace(/\/+$/, '')}/deepfake/batch`;
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiToken) headers.Authorization = `Bearer ${cfg.apiToken}`;

  const resp = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ frames: framePayloads }),
    signal: AbortSignal.timeout(cfg.apiTimeoutMs || 15000),
  });
  if (!resp.ok) throw new Error(`Deepfake batch HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data?.ok || !Array.isArray(data.scores)) {
    throw new Error(data?.error || 'Deepfake batch invalid remote response');
  }
  return data.scores.map((s) => Number(Math.max(0, Math.min(1, Number(s))).toFixed(4)));
}

/**
 * Live sampled-frame EfficientNet-B4 deepfake detector (`deepfake_live_effb4`).
 */
export function createDeepfakeLiveEffB4Detector({
  modelPath,
  apiUrl,
  apiTimeoutMs,
  apiToken,
  fetchImpl = fetch,
  inferenceFn,
} = {}) {
  const baseCfg = defenseConfig.detectors.deepfakeLive;
  const cfg = {
    ...baseCfg,
    ...(apiUrl !== undefined ? { apiUrl } : {}),
    ...(apiTimeoutMs ? { apiTimeoutMs } : {}),
    ...(apiToken !== undefined ? { apiToken } : {}),
  };
  const resolvedPath = modelPath || cfg.modelPath || '';

  return {
    name: 'deepfake_live_effb4',
    layer: 'deepfake',
    mode: 'live',
    sampleKinds: ['frame'],
    version: '2.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame') {
        throw new Error('deepfake_live_effb4 expects a frame sample');
      }

      const timestampMs = sample.timestampMs || 0;
      let faceBox = sample.faces?.[0] || null;

      if (typeof inferenceFn === 'function') {
        const raw = await inferenceFn({
          rgb: sample.rgb,
          width: sample.width,
          height: sample.height,
          faceBox,
        });
        const score = Number(Math.max(0, Math.min(1, raw)).toFixed(4));
        const flagged = score >= cfg.threshold;
        return {
          detector: 'deepfake_live_effb4',
          version: '2.0.0',
          score,
          passed: !flagged,
          severity: flagged ? 'critical' : null,
          reasonCode: flagged ? 'DEEPFAKE_LIVE_DETECTED' : 'DEEPFAKE_LIVE_CLEAR',
          message: flagged
            ? `EfficientNet-B4 detected potential face-swap / deepfake (score=${score})`
            : `EfficientNet-B4 live frame clear (score=${score})`,
          suggestedAction: flagged
            ? 'Trigger Hand Occlusion or Head-Pose challenge to stress-test face synthesis'
            : null,
          evidence: { stub: false, modelConfigured: Boolean(resolvedPath), threshold: cfg.threshold },
          timestampMs,
        };
      }

      const session = await getOrLoadSession(resolvedPath, cfg.intraOpNumThreads);
      const useRemote = !session && Boolean(cfg.apiUrl);
      if (!session && !useRemote) {
        return {
          detector: 'deepfake_live_effb4',
          version: '2.0.0-STUB',
          score: cfg.stubClearScore,
          passed: true,
          severity: null,
          reasonCode: 'STUB_DEEPFAKE_LIVE_UNAVAILABLE',
          message: '[STUB] DeepfakeBench EfficientNet-B4 ONNX not exported yet (run tools/export_deepfakebench_onnx.py)',
          suggestedAction: null,
          evidence: { stub: true, status: 'not_evaluated', expectedPath: resolvedPath },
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
          detector: 'deepfake_live_effb4',
          version: '2.0.0',
          score: 0,
          passed: true,
          severity: null,
          reasonCode: 'DEEPFAKE_LIVE_NO_FACE',
          message: 'Live deepfake classifier skipped frame (no face detected)',
          suggestedAction: null,
          evidence: { stub: false, faceFound: false },
          timestampMs,
        };
      }

      let score;
      if (useRemote) {
        try {
          score = await runRemoteDeepfakeSingle(cfg, sample.rgb, sample.width, sample.height, faceBox, fetchImpl);
        } catch (err) {
          return {
            detector: 'deepfake_live_effb4',
            version: '2.0.0-STUB',
            score: cfg.stubClearScore,
            passed: true,
            severity: null,
            reasonCode: 'STUB_DEEPFAKE_LIVE_UNAVAILABLE',
            message: `[STUB] Remote DeepfakeBench EfficientNet-B4 unavailable (${err.message})`,
            suggestedAction: null,
            evidence: { stub: true, status: 'not_evaluated', remoteError: err.message },
            timestampMs,
          };
        }
      } else {
        score = await runEffB4Inference(session, sample.rgb, sample.width, sample.height, faceBox, cfg);
      }

      const flagged = score >= cfg.threshold;
      return {
        detector: 'deepfake_live_effb4',
        version: '2.0.0',
        score,
        passed: !flagged,
        severity: flagged ? 'critical' : null,
        reasonCode: flagged ? 'DEEPFAKE_LIVE_DETECTED' : 'DEEPFAKE_LIVE_CLEAR',
        message: flagged
          ? `DeepfakeBench EfficientNet-B4 detected synthetic/deepfake face (score=${score})`
          : `DeepfakeBench EfficientNet-B4 live check clear (score=${score})`,
        suggestedAction: flagged
          ? 'Trigger Hand Occlusion or Head-Pose challenge to stress-test face synthesis'
          : null,
        evidence: { stub: false, ...(useRemote ? { remote: true } : {}), threshold: cfg.threshold },
        timestampMs,
      };
    },
  };
}

/**
 * Post-call keyframe sequence EfficientNet-B4 deepfake detector (`deepfake_postcall_effb4`).
 */
export function createDeepfakePostCallEffB4Detector({
  modelPath,
  apiUrl,
  apiTimeoutMs,
  apiToken,
  fetchImpl = fetch,
  inferenceFn,
} = {}) {
  const baseCfg = defenseConfig.detectors.deepfakePostCall;
  const cfg = {
    ...baseCfg,
    ...(apiUrl !== undefined ? { apiUrl } : {}),
    ...(apiTimeoutMs ? { apiTimeoutMs } : {}),
    ...(apiToken !== undefined ? { apiToken } : {}),
  };
  const resolvedPath = modelPath || cfg.frameClassifierModelPath || '';

  return {
    name: 'deepfake_postcall_effb4',
    layer: 'deepfake',
    mode: 'post_call',
    sampleKinds: ['frame_sequence'],
    version: '2.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame_sequence') {
        throw new Error('deepfake_postcall_effb4 expects a frame_sequence sample');
      }
      const frames = sample.data?.frames || [];
      const timestampMs = sample.timestampMs || 0;

      if (typeof inferenceFn === 'function' && frames.length > 0) {
        const scores = [];
        for (const f of frames.slice(0, 32)) {
          const s = await inferenceFn(f);
          scores.push(Math.max(0, Math.min(1, s)));
        }
        const meanScore = Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(4));
        const maxScore = Number(Math.max(...scores).toFixed(4));
        const flagged = meanScore >= cfg.frameClassifierThreshold;
        return {
          detector: 'deepfake_postcall_effb4',
          version: '2.0.0',
          score: meanScore,
          passed: !flagged,
          severity: flagged ? 'critical' : null,
          reasonCode: flagged ? 'DEEPFAKE_POSTCALL_DETECTED' : 'DEEPFAKE_POSTCALL_CLEAR',
          message: flagged
            ? `Post-call EfficientNet-B4 flagged video (mean=${meanScore}, max=${maxScore})`
            : `Post-call EfficientNet-B4 clear (mean=${meanScore})`,
          suggestedAction: flagged ? 'Reject session — strong synthetic video classifier signal' : null,
          evidence: { stub: false, framesAnalyzed: scores.length, meanScore, maxScore, threshold: cfg.frameClassifierThreshold },
          timestampMs,
        };
      }

      const session = await getOrLoadSession(resolvedPath, cfg.intraOpNumThreads);
      const useRemote = !session && Boolean(cfg.apiUrl);
      if ((!session && !useRemote) || frames.length === 0) {
        return {
          detector: 'deepfake_postcall_effb4',
          version: '2.0.0-STUB',
          score: 0.04,
          passed: true,
          severity: null,
          reasonCode: 'STUB_DEEPFAKE_FRAME_UNAVAILABLE',
          message:
            session || useRemote
              ? `[STUB] No frames collected for post-call EfficientNet-B4`
              : `[STUB] DeepfakeBench EfficientNet-B4 ONNX not exported yet (analyzed 0/${frames.length} frames)`,
          suggestedAction: null,
          evidence: {
            stub: true,
            status: 'not_evaluated',
            framesAnalyzed: frames.length,
            expectedPath: resolvedPath,
          },
          timestampMs,
        };
      }

      const validFrames = [];
      for (const f of frames.slice(0, 32)) {
        if (!f?.rgb || f.width < 16 || f.height < 16) continue;
        let box = f.box || null;
        if (!box) {
          try {
            const detected = await detectFacesOnRgb(f.rgb, f.width, f.height);
            box = detected?.[0] || null;
          } catch {}
        }
        if (!box) continue;
        validFrames.push({ rgb: f.rgb, width: f.width, height: f.height, box });
      }

      if (validFrames.length === 0) {
        return {
          detector: 'deepfake_postcall_effb4',
          version: '2.0.0',
          score: 0,
          passed: true,
          severity: null,
          reasonCode: 'DEEPFAKE_POSTCALL_NO_FACE',
          message: 'Post-call EfficientNet-B4 skipped (no face detected in keyframes)',
          suggestedAction: null,
          evidence: { stub: false, framesAnalyzed: 0 },
          timestampMs,
        };
      }

      let scores;
      if (useRemote) {
        try {
          const payloads = validFrames.map((vf) => ({
            imageBase64: encodeRgbToJpeg(vf.rgb, vf.width, vf.height, 85).toString('base64'),
            faceBox: { x1: vf.box.x1, y1: vf.box.y1, x2: vf.box.x2, y2: vf.box.y2 },
          }));
          scores = await runRemoteDeepfakeBatch(cfg, payloads, fetchImpl);
        } catch (err) {
          return {
            detector: 'deepfake_postcall_effb4',
            version: '2.0.0-STUB',
            score: 0.04,
            passed: true,
            severity: null,
            reasonCode: 'STUB_DEEPFAKE_FRAME_UNAVAILABLE',
            message: `[STUB] Remote post-call EfficientNet-B4 unavailable (${err.message})`,
            suggestedAction: null,
            evidence: {
              stub: true,
              status: 'not_evaluated',
              framesAnalyzed: validFrames.length,
              remoteError: err.message,
            },
            timestampMs,
          };
        }
      } else {
        scores = [];
        for (const vf of validFrames) {
          scores.push(await runEffB4Inference(session, vf.rgb, vf.width, vf.height, vf.box, cfg));
        }
      }

      if (scores.length === 0) {
        return {
          detector: 'deepfake_postcall_effb4',
          version: '2.0.0',
          score: 0,
          passed: true,
          severity: null,
          reasonCode: 'DEEPFAKE_POSTCALL_NO_FACE',
          message: 'Post-call EfficientNet-B4 skipped (no face detected in keyframes)',
          suggestedAction: null,
          evidence: { stub: false, framesAnalyzed: 0 },
          timestampMs,
        };
      }

      const meanScore = Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(4));
      const maxScore = Number(Math.max(...scores).toFixed(4));
      const flagged = meanScore >= cfg.frameClassifierThreshold;
      return {
        detector: 'deepfake_postcall_effb4',
        version: '2.0.0',
        score: meanScore,
        passed: !flagged,
        severity: flagged ? 'critical' : null,
        reasonCode: flagged ? 'DEEPFAKE_POSTCALL_DETECTED' : 'DEEPFAKE_POSTCALL_CLEAR',
        message: flagged
          ? `DeepfakeBench EfficientNet-B4 flagged recording (mean=${meanScore}, max=${maxScore})`
          : `DeepfakeBench EfficientNet-B4 post-call check clear (mean=${meanScore})`,
        suggestedAction: flagged ? 'Reject session — post-call deepfake classifier exceeded threshold' : null,
        evidence: {
          stub: false,
          ...(useRemote ? { remote: true } : {}),
          framesAnalyzed: scores.length,
          meanScore,
          maxScore,
          frameScores: scores.map((s) => Number(s.toFixed(3))),
          threshold: cfg.frameClassifierThreshold,
        },
        timestampMs,
      };
    },
  };
}
