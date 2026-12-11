// Head-pose estimation using FSANet ONNX (fsanet-var.onnx, 64x64 face crop -> [yaw, pitch, roll]).
// Session is created once at startup with intraOpNumThreads: 1.
import * as ort from 'onnxruntime-node';
import { defenseConfig } from '../../../config/defense.config.js';

const INPUT_SIZE = 64;
const CROP_PAD = 0.3;

let sharedSession = null;
let sessionPromise = null;

/**
 * Initialize FSANet ONNX session once at startup.
 */
export async function initHeadPoseModel() {
  if (sharedSession) return { session: sharedSession, loadMs: 0 };
  if (sessionPromise) return sessionPromise;

  sessionPromise = (async () => {
    const start = Date.now();
    const cfg = defenseConfig.detectors.headPose;
    sharedSession = await ort.InferenceSession.create(cfg.modelPath, {
      intraOpNumThreads: cfg.intraOpNumThreads,
      enableCpuMemArena: false,
      enableMemPattern: false,
      logSeverityLevel: 3,
    });
    return { session: sharedSession, loadMs: Date.now() - start };
  })();

  return sessionPromise;
}

/**
 * Crop padded face box from RGB24 image, resize to 64x64, and build NCHW BGR tensor
 * normalized as (px - 127.5) / 127.5 (matching lite.ai.toolkit FSANet).
 */
function preprocessFaceCrop(rgb, width, height, box) {
  const x1 = Math.max(0, Math.floor((box?.x1 ?? 0.2) * width));
  const y1 = Math.max(0, Math.floor((box?.y1 ?? 0.2) * height));
  const x2 = Math.min(width, Math.ceil((box?.x2 ?? 0.8) * width));
  const y2 = Math.min(height, Math.ceil((box?.y2 ?? 0.8) * height));

  const bw = Math.max(8, x2 - x1);
  const bh = Math.max(8, y2 - y1);
  const padX = Math.round((bw * CROP_PAD) / 2);
  const padY = Math.round((bh * CROP_PAD) / 2);

  const cx1 = x1 - padX;
  const cy1 = y1 - padY;
  const cw = bw + padX * 2;
  const ch = bh + padY * 2;

  const plane = INPUT_SIZE * INPUT_SIZE;
  const data = new Float32Array(3 * plane);

  for (let dy = 0; dy < INPUT_SIZE; dy++) {
    const sy = Math.floor(cy1 + (dy * ch) / INPUT_SIZE);
    for (let dx = 0; dx < INPUT_SIZE; dx++) {
      const sx = Math.floor(cx1 + (dx * cw) / INPUT_SIZE);
      const outIdx = dy * INPUT_SIZE + dx;

      if (sx < 0 || sx >= width || sy < 0 || sy >= height) {
        // Zero-padded border matches cv::Mat(nh, nw, CV_8UC3, Scalar(0,0,0))
        const zeroNorm = -1.0;
        data[outIdx] = zeroNorm;
        data[plane + outIdx] = zeroNorm;
        data[2 * plane + outIdx] = zeroNorm;
      } else {
        const si = (sy * width + sx) * 3;
        const r = rgb[si];
        const g = rgb[si + 1];
        const b = rgb[si + 2];
        // BGR channel order expected by OpenCV-trained FSANet ONNX
        data[outIdx] = (b - 127.5) / 127.5;
        data[plane + outIdx] = (g - 127.5) / 127.5;
        data[2 * plane + outIdx] = (r - 127.5) / 127.5;
      }
    }
  }

  return new ort.Tensor('float32', data, [1, 3, INPUT_SIZE, INPUT_SIZE]);
}

/**
 * Estimate Euler angles { yaw, pitch, roll } in degrees from a downscaled RGB24 frame + face box.
 */
export async function estimateHeadPose(rgb, width, height, faceBox) {
  const { session } = await initHeadPoseModel();
  const tensor = preprocessFaceCrop(rgb, width, height, faceBox);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  const vals = outputs[session.outputNames[0]].data;
  return {
    yaw: Number(vals[0].toFixed(2)),
    pitch: Number(vals[1].toFixed(2)),
    roll: Number(vals[2].toFixed(2)),
  };
}

/**
 * Classify head direction relative to baseline angles.
 */
export function classifyPoseDirection(sample, baseline, cfg = defenseConfig.detectors.headPose) {
  const dyaw = sample.yaw - baseline.yaw;
  const dpitch = sample.pitch - baseline.pitch;

  if (Math.abs(dyaw) >= cfg.yawDeg && Math.abs(dyaw) >= Math.abs(dpitch)) {
    return dyaw < 0 ? 'left' : 'right';
  }
  if (Math.abs(dpitch) >= cfg.pitchDeg) {
    return dpitch > 0 ? 'up' : 'down';
  }
  return 'center';
}

/**
 * Verify that observed head-pose angles pass through targetDirections in order
 * and demonstrate real motion (static photos fail motion range + sequence checks).
 */
export function evaluateHeadPoseSequence(samples, targetDirections, cfg = defenseConfig.detectors.headPose) {
  if (!Array.isArray(samples) || samples.length < 2) {
    return {
      passed: false,
      reason: 'INSUFFICIENT_POSE_SAMPLES',
      matchedSteps: 0,
      observedSequence: [],
      yawRange: 0,
      pitchRange: 0,
      latencyMs: null,
    };
  }

  const yaws = samples.map((s) => s.yaw);
  const pitches = samples.map((s) => s.pitch);
  const yawRange = Number((Math.max(...yaws) - Math.min(...yaws)).toFixed(2));
  const pitchRange = Number((Math.max(...pitches) - Math.min(...pitches)).toFixed(2));

  if (Math.max(yawRange, pitchRange) < cfg.minMotionRangeDeg) {
    return {
      passed: false,
      reason: 'STATIC_POSE_NO_MOTION',
      matchedSteps: 0,
      observedSequence: [],
      yawRange,
      pitchRange,
      latencyMs: null,
    };
  }

  const baseline = { yaw: samples[0].yaw, pitch: samples[0].pitch };
  const observedSequence = [];
  let stepIdx = 0;

  for (const s of samples) {
    const dir = classifyPoseDirection(s, baseline, cfg);
    if (dir !== 'center' && observedSequence[observedSequence.length - 1] !== dir) {
      observedSequence.push(dir);
    }
    if (stepIdx < targetDirections.length && dir === targetDirections[stepIdx]) {
      stepIdx += 1;
      if (stepIdx === targetDirections.length) {
        return {
          passed: true,
          reason: 'SEQUENCE_MATCHED',
          matchedSteps: stepIdx,
          observedSequence,
          yawRange,
          pitchRange,
          latencyMs: Math.max(0, (s.timestampMs ?? 0) - (samples[0].timestampMs ?? 0)),
        };
      }
    }
  }

  return {
    passed: false,
    reason: 'SEQUENCE_INCOMPLETE',
    matchedSteps: stepIdx,
    observedSequence,
    yawRange,
    pitchRange,
    latencyMs: null,
  };
}
