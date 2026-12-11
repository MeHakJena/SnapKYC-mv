// STUB: Live frame-level deepfake detector interface.
// Supports injecting a real ONNX frame classifier via DEFENSE_DEEPFAKE_LIVE_MODEL_PATH or inferenceFn.
// Alerts are always debounced (3-of-5 frames) by the session pipeline before reaching the officer screen.
import { defenseConfig } from '../../../config/defense.config.js';

/**
 * Create the STUB_deepfake_live Detector.
 * @param {{ modelPath?: string, inferenceFn?: (input: { rgb: Buffer, width: number, height: number, faceBox: object|null }) => Promise<number> }} [opts]
 * @returns {import('../types.js').Detector}
 */
export function createDeepfakeLiveStubDetector({ modelPath, inferenceFn } = {}) {
  const cfg = defenseConfig.detectors.deepfakeLive;
  const configuredPath = modelPath || cfg.modelPath || '';

  return {
    name: 'STUB_deepfake_live',
    layer: 'deepfake',
    mode: 'live',
    sampleKinds: ['frame'],
    version: '1.0.0-STUB',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame') {
        throw new Error('STUB_deepfake_live expects a frame sample');
      }

      const timestampMs = sample.timestampMs || 0;
      const faceBox = sample.faces?.[0] || null;

      if (typeof inferenceFn === 'function') {
        const rawScore = await inferenceFn({
          rgb: sample.rgb,
          width: sample.width,
          height: sample.height,
          faceBox,
        });
        const score = Number(Math.max(0, Math.min(1, rawScore)).toFixed(4));
        const flagged = score >= cfg.threshold;
        return {
          detector: 'STUB_deepfake_live',
          version: '1.0.0-STUB',
          score,
          passed: !flagged,
          severity: flagged ? 'critical' : null,
          reasonCode: flagged ? 'DEEPFAKE_LIVE_DETECTED' : 'DEEPFAKE_LIVE_CLEAR',
          message: flagged
            ? `Live frame classifier detected potential face-swap / deepfake (score ${score})`
            : 'Live deepfake classifier clear',
          suggestedAction: flagged
            ? 'Trigger Hand Occlusion or Head-Pose challenge to stress-test face synthesis'
            : null,
          evidence: { stub: false, modelConfigured: Boolean(configuredPath), threshold: cfg.threshold },
          timestampMs,
        };
      }

      return {
        detector: 'STUB_deepfake_live',
        version: '1.0.0-STUB',
        score: cfg.stubClearScore,
        passed: true,
        severity: null,
        reasonCode: 'STUB_DEEPFAKE_LIVE_CLEAR',
        message: '[STUB] Live deepfake classifier baseline clear (custom model weights not loaded)',
        suggestedAction: null,
        evidence: {
          stub: true,
          requiresProductionModel: 'Supply lightweight deepfake classifier via DEFENSE_DEEPFAKE_LIVE_MODEL_PATH',
          modelConfigured: Boolean(configuredPath),
        },
        timestampMs,
      };
    },
  };
}
