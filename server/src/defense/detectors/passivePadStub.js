// STUB: Passive Presentation Attack Detection (PAD) detector interface.
// Production deployment loads custom anti-spoofing ONNX weights via DEFENSE_PAD_MODEL_PATH
// or an injected inferenceFn({ rgb, width, height, faceBox }). Until custom weights are supplied,
// this clearly labeled STUB returns deterministic baseline scores under the Detector contract.
import { defenseConfig } from '../../../config/defense.config.js';

/**
 * Create the STUB_passive_pad Detector.
 * @param {{ modelPath?: string, inferenceFn?: (input: { rgb: Buffer, width: number, height: number, faceBox: object|null }) => Promise<number> }} [opts]
 * @returns {import('../types.js').Detector}
 */
export function createPassivePadStubDetector({ modelPath, inferenceFn } = {}) {
  const cfg = defenseConfig.detectors.passivePad;
  const configuredPath = modelPath || cfg.modelPath || '';

  return {
    name: 'STUB_passive_pad',
    layer: 'pad',
    mode: 'both',
    sampleKinds: ['frame'],
    version: '1.0.0-STUB',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame') {
        throw new Error('STUB_passive_pad expects a frame sample');
      }

      const timestampMs = sample.timestampMs || 0;
      const faceBox = sample.faces?.[0] || null;

      if (typeof inferenceFn === 'function') {
        const score = Number(
          Math.max(0, Math.min(1, await inferenceFn({ rgb: sample.rgb, width: sample.width, height: sample.height, faceBox }))).toFixed(4)
        );
        const spoof = score >= cfg.threshold;
        return {
          detector: 'STUB_passive_pad',
          version: '1.0.0-STUB',
          score,
          passed: !spoof,
          severity: spoof ? 'critical' : null,
          reasonCode: spoof ? 'PASSIVE_PAD_SPOOF' : 'PASSIVE_PAD_LIVE',
          message: spoof
            ? `Passive PAD flagged possible presentation attack (score ${score})`
            : 'Passive PAD passed',
          suggestedAction: spoof ? 'Trigger a screen-flash or closer/farther liveness challenge' : null,
          evidence: { stub: false, modelConfigured: Boolean(configuredPath), threshold: cfg.threshold },
          timestampMs,
        };
      }

      return {
        detector: 'STUB_passive_pad',
        version: '1.0.0-STUB',
        score: cfg.stubClearScore,
        passed: true,
        severity: null,
        reasonCode: 'STUB_PAD_CLEAR',
        message: '[STUB] Passive PAD baseline clear (custom ONNX PAD weights not loaded)',
        suggestedAction: null,
        evidence: {
          stub: true,
          requiresProductionModel: 'Supply custom anti-spoofing ONNX model via DEFENSE_PAD_MODEL_PATH',
          modelConfigured: Boolean(configuredPath),
        },
        timestampMs,
      };
    },
  };
}
