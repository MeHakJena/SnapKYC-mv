// Heuristic screen-replay detectors:
// 1. Moire / periodic high-frequency grid detector (1D row & column scanline alternation ratio)
// 2. Rectangular bezel / monitor edge detector outside the customer face bounding box
import { defenseConfig } from '../../../config/defense.config.js';

function rgbToLumaArray(rgb, width, height) {
  const luma = new Float32Array(width * height);
  for (let i = 0, p = 0; i < luma.length; i++, p += 3) {
    luma[i] = 0.299 * rgb[p] + 0.587 * rgb[p + 1] + 0.114 * rgb[p + 2];
  }
  return luma;
}

/**
 * Estimate periodic grid / moire high-frequency energy in [0..1].
 * Natural faces are piecewise smooth; LCD moire & synthetic stripes have strong lag-2/3/4 autocorrelation.
 */
function measureMoirePeriodicRatio(luma, width, height) {
  if (width < 24 || height < 24) return 0;
  let totalHighFreq = 0;
  let totalPeriodic = 0;
  let rowCount = 0;

  const yStart = Math.floor(height * 0.15);
  const yEnd = Math.floor(height * 0.85);
  const stepY = Math.max(1, Math.floor((yEnd - yStart) / 16));

  for (let y = yStart; y < yEnd; y += stepY) {
    const rowOff = y * width;
    let diffEnergy = 0;
    let lag2Corr = 0;
    let lag3Corr = 0;
    let lag4Corr = 0;

    // High-pass 1st-difference signal
    const hp = new Float32Array(width - 1);
    for (let x = 0; x < width - 1; x++) {
      const d = luma[rowOff + x + 1] - luma[rowOff + x];
      hp[x] = d;
      diffEnergy += d * d;
    }
    if (diffEnergy < width * 8) continue; // flat/dark region, skip noise

    for (let x = 0; x < hp.length - 4; x++) {
      lag2Corr += hp[x] * hp[x + 2];
      lag3Corr += hp[x] * hp[x + 3];
      lag4Corr += hp[x] * hp[x + 4];
    }
    const maxPeriodic = Math.max(0, lag2Corr, lag3Corr, lag4Corr);
    totalHighFreq += diffEnergy;
    totalPeriodic += maxPeriodic;
    rowCount++;
  }

  if (rowCount === 0 || totalHighFreq === 0) return 0;
  return Number(Math.max(0, Math.min(1, totalPeriodic / totalHighFreq)).toFixed(4));
}

/**
 * Scan outer frame margins for long straight horizontal & vertical bezel edges (screen held to camera).
 */
function measureBezelEdgeDensity(luma, width, height, faceBox = null) {
  if (width < 24 || height < 24) return 0;
  const edgeThreshold = 24;

  // Exclude the central face bounding box if known
  const fx1 = faceBox ? Math.floor(faceBox.x1 * width) : Math.floor(width * 0.25);
  const fx2 = faceBox ? Math.ceil(faceBox.x2 * width) : Math.floor(width * 0.75);
  const fy1 = faceBox ? Math.floor(faceBox.y1 * height) : Math.floor(height * 0.2);
  const fy2 = faceBox ? Math.ceil(faceBox.y2 * height) : Math.floor(height * 0.8);

  let bestHorizRowRatio = 0;
  for (let y = 2; y < height - 2; y++) {
    if (y >= fy1 && y <= fy2) continue;
    let hits = 0;
    let count = 0;
    for (let x = 2; x < width - 2; x++) {
      const gy = Math.abs(luma[(y + 1) * width + x] - luma[(y - 1) * width + x]);
      if (gy >= edgeThreshold) hits++;
      count++;
    }
    if (count > 0) bestHorizRowRatio = Math.max(bestHorizRowRatio, hits / count);
  }

  let bestVertColRatio = 0;
  for (let x = 2; x < width - 2; x++) {
    if (x >= fx1 && x <= fx2) continue;
    let hits = 0;
    let count = 0;
    for (let y = 2; y < height - 2; y++) {
      const gx = Math.abs(luma[y * width + (x + 1)] - luma[y * width + (x - 1)]);
      if (gx >= edgeThreshold) hits++;
      count++;
    }
    if (count > 0) bestVertColRatio = Math.max(bestVertColRatio, hits / count);
  }

  return Number(Math.min(bestHorizRowRatio, bestVertColRatio).toFixed(4));
}

/**
 * Pure helper to analyze a single RGB24 frame for moire patterns or rectangular device bezels.
 */
export function analyzeScreenReplayHeuristics(rgb, width, height, faceBox = null) {
  const luma = rgbToLumaArray(rgb, width, height);
  const moireRatio = measureMoirePeriodicRatio(luma, width, height);
  const bezelDensity = measureBezelEdgeDensity(luma, width, height, faceBox);
  return { moireRatio, bezelDensity };
}

/**
 * Create the screen_replay_heuristic Detector.
 * @returns {import('../types.js').Detector}
 */
export function createScreenReplayDetector() {
  const cfg = defenseConfig.detectors.screenReplay;

  return {
    name: 'screen_replay_heuristic',
    layer: 'pad',
    mode: 'both',
    sampleKinds: ['frame'],
    version: '1.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame') {
        throw new Error('screen_replay_heuristic expects a frame sample');
      }

      const timestampMs = sample.timestampMs || 0;
      const faceBox = sample.faces?.[0] || null;
      const metrics = analyzeScreenReplayHeuristics(sample.rgb, sample.width, sample.height, faceBox);

      if (metrics.bezelDensity >= cfg.bezelLineDensityMin) {
        return {
          detector: 'screen_replay_heuristic',
          version: '1.0.0',
          score: cfg.bezelScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'BEZEL_FRAME_DETECTED',
          message: `Straight rectangular screen/device bezel edges detected around customer (density ${metrics.bezelDensity})`,
          suggestedAction: 'Trigger screen-flash or closer/farther challenge to rule out screen replay',
          evidence: metrics,
          timestampMs,
        };
      }

      if (metrics.moireRatio >= cfg.moirePeakRatioMin) {
        return {
          detector: 'screen_replay_heuristic',
          version: '1.0.0',
          score: cfg.moireScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'SCREEN_REPLAY',
          message: `Possible screen replay — periodic moire/scanline pattern detected (ratio ${metrics.moireRatio})`,
          suggestedAction: 'Ask the customer to move the camera closer, then farther, or run Screen-Flash challenge',
          evidence: metrics,
          timestampMs,
        };
      }

      return {
        detector: 'screen_replay_heuristic',
        version: '1.0.0',
        score: Number(Math.max(metrics.moireRatio * 0.4, metrics.bezelDensity * 0.4).toFixed(4)),
        passed: true,
        severity: null,
        reasonCode: 'SCREEN_REPLAY_CLEAR',
        message: 'No screen moire or bezel frame detected',
        suggestedAction: null,
        evidence: metrics,
        timestampMs,
      };
    },
  };
}
