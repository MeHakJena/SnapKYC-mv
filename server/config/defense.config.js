// Centralized thresholds and runtime settings for the real-time fraud-defense co-pilot.
// Nothing is hard-coded inside detectors or the debounce engine.
import { fileURLToPath } from 'node:url';

export const defenseConfig = {
  // Feature flag: must be explicitly set to "true" to activate the defense layer.
  enabled: process.env.DEFENSE_LAYER_ENABLED === 'true',

  // Sampling & memory bounds (kept low for Render 512 MB free tier).
  sampleFps: Number(process.env.DEFENSE_SAMPLE_FPS || 3.5),
  frameMaxWidth: Number(process.env.DEFENSE_FRAME_MAX_WIDTH || 320),
  frameMaxHeight: Number(process.env.DEFENSE_FRAME_MAX_HEIGHT || 240),
  workerQueueMaxSize: Number(process.env.DEFENSE_QUEUE_MAX_SIZE || 2),

  // Debounce & de-duplication rules.
  debounce: {
    windowSize: 5,       // examine last N samples per detector/reasonCode
    requiredHits: 3,     // raise alert when at least M of the last N samples failed
    dedupWindowMs: 30000 // update existing alert instead of creating a new one within 30 s
  },

  // Replay & token security rules.
  replay: {
    joinNonceTtlMs: Number(process.env.DEFENSE_JOIN_NONCE_TTL_MS || 15 * 60 * 1000), // 15 min
    clientTsSkewMs: Number(process.env.DEFENSE_CLIENT_TS_SKEW_MS || 30 * 1000),       // +/- 30 s
    livekitTokenTtl: '10m',                                                         // <= 10 min
    challengeTtlMs: Number(process.env.DEFENSE_CHALLENGE_TTL_MS || 60 * 1000),      // 60 s
  },

  // Live detectors configuration.
  detectors: {
    faceCount: {
      modelPath: fileURLToPath(new URL('../models/version-RFB-320.onnx', import.meta.url)),
      scoreThreshold: 0.65,   // minimum confidence for a detected face box
      iouThreshold: 0.3,      // NMS overlap threshold
      noFaceScore: 0.8,       // attack score emitted when 0 faces are found
      multiFaceScore: 0.92,   // attack score emitted when > 1 faces are found
      intraOpNumThreads: 1,   // limit ONNX threads to keep memory & CPU low on Render
    },
  },
};
