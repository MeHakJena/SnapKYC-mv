// WebRTC stats detector: monitors frame-timing regularity and mid-call resolution/FPS jumps.
import { defenseConfig } from '../../../config/defense.config.js';

function stdDev(values) {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Create a webrtc_stats Detector with per-session rolling state.
 * @returns {import('../types.js').Detector}
 */
export function createWebrtcStatsDetector() {
  const cfg = defenseConfig.detectors.webrtcStats;
  /** @type {Map<string, { initialRes: string|null, fpsHistory: number[], interFrameIntervals: number[], lastStatTs: number|null, lastFramesSent: number|null }>} */
  const sessions = new Map();

  return {
    name: 'webrtc_stats',
    layer: 'injection',
    mode: 'live',
    sampleKinds: ['stats'],
    version: '1.0.0',

    clearSession(sessionId) {
      sessions.delete(sessionId);
    },

    async analyze(ctx, sample) {
      if (!sample || sample.kind !== 'stats') {
        throw new Error('webrtc_stats expects a stats sample');
      }
      const d = sample.data || {};
      const timestampMs = sample.timestampMs || 0;
      const state = sessions.get(ctx.sessionId) || {
        initialRes: null,
        fpsHistory: [],
        interFrameIntervals: [],
        lastStatTs: null,
        lastFramesSent: null,
      };
      sessions.set(ctx.sessionId, state);

      const width = Number(d.frameWidth) || 0;
      const height = Number(d.frameHeight) || 0;
      const fps = Number(d.framesPerSecond) || 0;
      const framesSent = Number(d.framesSent ?? d.framesEncoded ?? 0);

      const resStr = width && height ? `${width}x${height}` : null;
      if (resStr && !state.initialRes) {
        state.initialRes = resStr;
      }

      if (fps > 0) state.fpsHistory.push(fps);
      if (state.fpsHistory.length > 10) state.fpsHistory.shift();

      if (state.lastStatTs !== null && state.lastFramesSent !== null && framesSent > state.lastFramesSent) {
        const dt = timestampMs - state.lastStatTs;
        const df = framesSent - state.lastFramesSent;
        if (dt > 0 && df > 0) {
          state.interFrameIntervals.push(dt / df);
          if (state.interFrameIntervals.length > 10) state.interFrameIntervals.shift();
        }
      }
      state.lastStatTs = timestampMs;
      state.lastFramesSent = framesSent;

      // 1. Mid-call resolution jump (common when swapping feeds/OBS sources mid-call)
      if (resStr && state.initialRes && resStr !== state.initialRes) {
        const prev = state.initialRes;
        state.initialRes = resStr;
        return {
          detector: 'webrtc_stats',
          version: '1.0.0',
          score: cfg.resolutionJumpScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'RESOLUTION_CHANGED_MID_CALL',
          message: `Video resolution changed mid-call (${prev} -> ${resStr})`,
          suggestedAction: 'Watch for video feed switching and re-verify customer identity',
          evidence: { previousResolution: prev, currentResolution: resStr, fps },
          timestampMs,
        };
      }

      // 2. Sudden FPS jump/drop
      if (state.fpsHistory.length >= 2) {
        const prevFps = state.fpsHistory[state.fpsHistory.length - 2];
        const ratio = Math.abs(fps - prevFps) / Math.max(1, prevFps);
        if (prevFps >= 10 && ratio >= cfg.fpsJumpRatio) {
          return {
            detector: 'webrtc_stats',
            version: '1.0.0',
            score: cfg.frameTimingScore,
            passed: false,
            severity: 'warning',
            reasonCode: 'FRAME_RATE_JUMP',
            message: `Sudden camera FPS change detected (${prevFps} -> ${fps} fps)`,
            suggestedAction: 'Monitor for pre-recorded replay or virtual source switching',
            evidence: { prevFps, fps, ratio: Number(ratio.toFixed(2)) },
            timestampMs,
          };
        }
      }

      // 3. Synthetic frame-timing regularity (near-zero variance across repeated intervals)
      if (state.interFrameIntervals.length >= cfg.minSamplesForTimingCheck) {
        const mean = state.interFrameIntervals.reduce((a, b) => a + b, 0) / state.interFrameIntervals.length;
        const cv = mean > 0 ? stdDev(state.interFrameIntervals) / mean : 0;
        if (cv < cfg.timingRegularityCvMin) {
          return {
            detector: 'webrtc_stats',
            version: '1.0.0',
            score: cfg.frameTimingScore,
            passed: false,
            severity: 'warning',
            reasonCode: 'SYNTHETIC_FRAME_TIMING',
            message: 'Unusually uniform frame timing (consistent with virtual/synthetic feed)',
            suggestedAction: 'Trigger a live movement or head-pose challenge',
            evidence: { timingCv: Number(cv.toFixed(4)), meanIntervalMs: Number(mean.toFixed(2)) },
            timestampMs,
          };
        }
      }

      return {
        detector: 'webrtc_stats',
        version: '1.0.0',
        score: 0.05,
        passed: true,
        severity: null,
        reasonCode: 'WEBRTC_STATS_OK',
        message: 'WebRTC video stream timing and resolution are stable',
        suggestedAction: null,
        evidence: { resolution: resStr, fps },
        timestampMs,
      };
    },
  };
}
