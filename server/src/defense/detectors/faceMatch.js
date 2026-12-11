// Live 1:1 biometric face match using InsightFace MobileFaceNet (w600k_mbf.onnx).
// Computes 512-dim L2-normalized embeddings and cosine similarity between live face & ID portrait.
import * as ort from 'onnxruntime-node';
import { defenseConfig } from '../../../config/defense.config.js';
import { detectFacesOnRgb } from './faceCount.js';

const EMBED_SIZE = 112;
let sharedSession = null;
let sessionPromise = null;

/**
 * Initialize MobileFaceNet ONNX session once at startup with intraOpNumThreads: 1.
 */
export async function initFaceMatchModel() {
  if (sharedSession) return { session: sharedSession, loadMs: 0 };
  if (sessionPromise) return sessionPromise;

  sessionPromise = (async () => {
    const start = Date.now();
    const cfg = defenseConfig.detectors.faceMatch;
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

function l2Normalize(arr) {
  let normSq = 0;
  for (let i = 0; i < arr.length; i++) normSq += arr[i] * arr[i];
  const norm = Math.sqrt(normSq) || 1;
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = Number((arr[i] / norm).toFixed(6));
  return out;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? Number((dot / denom).toFixed(4)) : 0;
}

function cropToArcFaceTensor(rgb, width, height, box) {
  const x1 = Math.max(0, Math.floor((box?.x1 ?? 0) * width));
  const y1 = Math.max(0, Math.floor((box?.y1 ?? 0) * height));
  const x2 = Math.min(width, Math.ceil((box?.x2 ?? 1) * width));
  const y2 = Math.min(height, Math.ceil((box?.y2 ?? 1) * height));
  const bw = Math.max(8, x2 - x1);
  const bh = Math.max(8, y2 - y1);

  const plane = EMBED_SIZE * EMBED_SIZE;
  const data = new Float32Array(3 * plane);

  for (let dy = 0; dy < EMBED_SIZE; dy++) {
    const sy = Math.min(height - 1, y1 + Math.floor((dy * bh) / EMBED_SIZE));
    for (let dx = 0; dx < EMBED_SIZE; dx++) {
      const sx = Math.min(width - 1, x1 + Math.floor((dx * bw) / EMBED_SIZE));
      const si = (sy * width + sx) * 3;
      const oi = dy * EMBED_SIZE + dx;
      data[oi] = (rgb[si] - 127.5) / 127.5;
      data[plane + oi] = (rgb[si + 1] - 127.5) / 127.5;
      data[2 * plane + oi] = (rgb[si + 2] - 127.5) / 127.5;
    }
  }
  return new ort.Tensor('float32', data, [1, 3, EMBED_SIZE, EMBED_SIZE]);
}

/**
 * Extract a 512-dim L2-normalized embedding from an RGB image and optional face box.
 */
export async function extractEmbeddingFromRgb(rgb, width, height, faceBox = null) {
  const { session } = await initFaceMatchModel();
  let box = faceBox;
  if (!box) {
    const faces = await detectFacesOnRgb(rgb, width, height);
    box = faces[0] || null;
  }
  if (!box) return { embedding: null, faceFound: false };

  const tensor = cropToArcFaceTensor(rgb, width, height, box);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  const raw = outputs[session.outputNames[0]].data;
  return { embedding: l2Normalize(raw), faceFound: true, box };
}

/**
 * Create the face_match_1to1 Detector.
 * Compares liveEmbedding/liveImage vs idEmbedding/idImage.
 * @returns {import('../types.js').Detector}
 */
export function createFaceMatchDetector() {
  const cfg = defenseConfig.detectors.faceMatch;

  return {
    name: 'face_match_1to1',
    layer: 'biometric',
    mode: 'both',
    sampleKinds: ['face_pair'],
    version: '1.0.0-mbf',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'face_pair') {
        throw new Error('face_match_1to1 expects a face_pair sample');
      }

      const timestampMs = sample.timestampMs || 0;
      const d = sample.data || {};

      let liveEmb = d.liveEmbedding || null;
      if (!liveEmb && d.liveRgb) {
        const res = await extractEmbeddingFromRgb(d.liveRgb.rgb, d.liveRgb.width, d.liveRgb.height, d.liveBox);
        liveEmb = res.embedding;
      }

      let idEmb = d.idEmbedding || null;
      if (!idEmb && d.idRgb) {
        const res = await extractEmbeddingFromRgb(d.idRgb.rgb, d.idRgb.width, d.idRgb.height, d.idBox);
        idEmb = res.embedding;
      }

      if (!liveEmb || !idEmb) {
        return {
          detector: 'face_match_1to1',
          version: '1.0.0-mbf',
          score: cfg.noIdFaceScore,
          passed: false,
          severity: 'warning',
          reasonCode: !idEmb ? 'ID_FACE_NOT_DETECTED' : 'LIVE_FACE_NOT_DETECTED',
          message: !idEmb
            ? 'Could not detect a clear portrait face on the captured ID document'
            : 'Could not extract live customer face for 1:1 matching',
          suggestedAction: 'Hold the ID card closer to the camera in even lighting and re-capture',
          evidence: { hasLiveEmbedding: Boolean(liveEmb), hasIdEmbedding: Boolean(idEmb) },
          timestampMs,
        };
      }

      const similarity = cosineSimilarity(liveEmb, idEmb);
      const passed = similarity >= cfg.minCosineSimilarity;
      const attackScore = Number(Math.max(0, Math.min(1, 1 - similarity)).toFixed(4));

      if (!passed) {
        return {
          detector: 'face_match_1to1',
          version: '1.0.0-mbf',
          score: Math.max(cfg.mismatchScore, attackScore),
          passed: false,
          severity: 'critical',
          reasonCode: 'FACE_MISMATCH',
          message: `Live face does not match captured ID portrait (similarity ${similarity} < ${cfg.minCosineSimilarity})`,
          suggestedAction: 'Inspect ID photo closely against customer and consider rejecting for impersonation',
          evidence: { similarity, threshold: cfg.minCosineSimilarity },
          timestampMs,
        };
      }

      return {
        detector: 'face_match_1to1',
        version: '1.0.0-mbf',
        score: attackScore,
        passed: true,
        severity: null,
        reasonCode: 'FACE_MATCH_OK',
        message: `1:1 face match passed (similarity ${similarity})`,
        suggestedAction: null,
        evidence: { similarity, threshold: cfg.minCosineSimilarity },
        timestampMs,
      };
    },
  };
}
