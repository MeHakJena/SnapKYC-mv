// Real live detector: counts faces in the customer's video frame using UltraFace ONNX.
// Creates a single InferenceSession at startup with intraOpNumThreads: 1.
import * as ort from 'onnxruntime-node';
import { defenseConfig } from '../../../config/defense.config.js';
import { resizeRgb } from '../image.js';

const MODEL_WIDTH = 320;
const MODEL_HEIGHT = 240;

let sharedSession = null;
let sessionPromise = null;

/**
 * Initialize the ONNX session once at server/worker startup and measure load time.
 * @returns {Promise<{ session: ort.InferenceSession, loadMs: number }>}
 */
export async function initFaceCountModel() {
  if (sharedSession) return { session: sharedSession, loadMs: 0 };
  if (sessionPromise) return sessionPromise;

  sessionPromise = (async () => {
    const start = Date.now();
    const cfg = defenseConfig.detectors.faceCount;
    sharedSession = await ort.InferenceSession.create(cfg.modelPath, {
      intraOpNumThreads: cfg.intraOpNumThreads,
      enableCpuMemArena: false,
      enableMemPattern: false,
      logSeverityLevel: 3,
    });
    const loadMs = Date.now() - start;
    return { session: sharedSession, loadMs };
  })();

  return sessionPromise;
}

/**
 * Convert an RGB24 frame into an NCHW Float32 tensor normalized for UltraFace (1, 3, 240, 320).
 * @param {Buffer|Uint8Array} rgb
 * @param {number} width
 * @param {number} height
 * @returns {ort.Tensor}
 */
function preprocessFrame(rgb, width, height) {
  const resized = resizeRgb(rgb, width, height, MODEL_WIDTH, MODEL_HEIGHT);
  const planeSize = MODEL_WIDTH * MODEL_HEIGHT;
  const data = new Float32Array(3 * planeSize);

  for (let i = 0; i < planeSize; i++) {
    const base = i * 3;
    data[i] = (resized[base] - 127.0) / 128.0;
    data[planeSize + i] = (resized[base + 1] - 127.0) / 128.0;
    data[2 * planeSize + i] = (resized[base + 2] - 127.0) / 128.0;
  }

  return new ort.Tensor('float32', data, [1, 3, MODEL_HEIGHT, MODEL_WIDTH]);
}

function boxIou(a, b) {
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  return inter / (areaA + areaB - inter + 1e-6);
}

function nms(candidates, iouThreshold) {
  candidates.sort((a, b) => b.confidence - a.confidence);
  const kept = [];
  for (const box of candidates) {
    const overlaps = kept.some((k) => boxIou(k, box) > iouThreshold);
    if (!overlaps) kept.push(box);
  }
  return kept;
}

/**
 * Decode UltraFace outputs into deduplicated face bounding boxes.
 * @param {Float32Array} scoresData
 * @param {Float32Array} boxesData
 * @param {number} count
 * @param {number} scoreThreshold
 * @param {number} iouThreshold
 */
function decodeDetections(scoresData, boxesData, count, scoreThreshold, iouThreshold) {
  const candidates = [];
  for (let i = 0; i < count; i++) {
    const faceScore = scoresData[i * 2 + 1];
    if (faceScore < scoreThreshold) continue;
    const b = i * 4;
    candidates.push({
      x1: Number(boxesData[b].toFixed(3)),
      y1: Number(boxesData[b + 1].toFixed(3)),
      x2: Number(boxesData[b + 2].toFixed(3)),
      y2: Number(boxesData[b + 3].toFixed(3)),
      confidence: Number(faceScore.toFixed(3)),
    });
  }
  return nms(candidates, iouThreshold);
}

/**
 * Run UltraFace face detection on any RGB24 frame/image and return normalized boxes [0..1].
 */
export async function detectFacesOnRgb(rgb, width, height) {
  const cfg = defenseConfig.detectors.faceCount;
  const { session } = await initFaceCountModel();
  const inputTensor = preprocessFrame(rgb, width, height);
  const outputs = await session.run({ [session.inputNames[0]]: inputTensor });
  const scoresTensor = outputs.scores;
  const boxesTensor = outputs.boxes;
  return decodeDetections(
    scoresTensor.data,
    boxesTensor.data,
    scoresTensor.dims[1],
    cfg.scoreThreshold,
    cfg.iouThreshold
  );
}

/**
 * Create the face_count Detector instance implementing the common Detector interface.
 * @returns {import('../types.js').Detector}
 */
export function createFaceCountDetector() {
  const cfg = defenseConfig.detectors.faceCount;

  return {
    name: 'face_count',
    layer: 'pad',
    mode: 'live',
    sampleKinds: ['frame'],
    version: '1.0.0-ultraface',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame') {
        throw new Error('face_count detector expects a FrameSample');
      }

      const faces = await detectFacesOnRgb(sample.rgb, sample.width, sample.height);
      sample.faces = faces; // share detections with downstream detectors on the same frame

      const faceCount = faces.length;
      const evidence = {
        frameId: sample.frameId,
        width: sample.width,
        height: sample.height,
        faceCount,
        boxes: faces,
      };

      if (faceCount === 0) {
        return {
          detector: 'face_count',
          version: '1.0.0-ultraface',
          score: cfg.noFaceScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'NO_FACE',
          message: 'No face visible in customer frame',
          suggestedAction: 'Ask the customer to center their face in good lighting',
          evidence,
          timestampMs: sample.timestampMs,
        };
      }

      if (faceCount > 1) {
        return {
          detector: 'face_count',
          version: '1.0.0-ultraface',
          score: cfg.multiFaceScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'SECOND_FACE',
          message: `${faceCount} faces detected in frame (possible third-party coaching or impersonation)`,
          suggestedAction: 'Ask the customer to confirm they are alone and pan the camera slowly',
          evidence,
          timestampMs: sample.timestampMs,
        };
      }

      return {
        detector: 'face_count',
        version: '1.0.0-ultraface',
        score: Number((1 - faces[0].confidence).toFixed(3)),
        passed: true,
        severity: null,
        reasonCode: 'FACE_OK',
        message: 'Single face clearly visible',
        suggestedAction: null,
        evidence,
        timestampMs: sample.timestampMs,
      };
    },
  };
}
