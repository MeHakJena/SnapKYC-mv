// Phase 5 post-call deepfake detectors (run over the full recording / keyframe sequence):
// 1. STUB_deepfake_frame_classifier: aggregate frame classifier (pluggable model/stub)
// 2. deepfake_freq_artifacts: GAN checkerboard upsampling & face-boundary seam discontinuities
// 3. deepfake_identity_drift: temporal MobileFaceNet identity-embedding cosine drift across frames
// 4. deepfake_rppg_coherence: bilateral cheek CHROM rPPG pulse coherence across frames
import { defenseConfig } from '../../../config/defense.config.js';
import { cosineSimilarity, extractEmbeddingFromRgb } from './faceMatch.js';

/**
 * 1. Post-call aggregate frame classifier (STUB unless custom inferenceFn/model supplied).
 */
export function createDeepfakeFrameClassifierStubDetector({ modelPath, inferenceFn } = {}) {
  const cfg = defenseConfig.detectors.deepfakePostCall;
  const configuredPath = modelPath || cfg.frameClassifierModelPath || '';

  return {
    name: 'STUB_deepfake_frame_classifier',
    layer: 'deepfake',
    mode: 'post_call',
    sampleKinds: ['frame_sequence'],
    version: '1.0.0-STUB',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame_sequence') {
        throw new Error('STUB_deepfake_frame_classifier expects a frame_sequence sample');
      }
      const frames = sample.data?.frames || [];
      const timestampMs = sample.timestampMs || 0;

      if (typeof inferenceFn === 'function' && frames.length > 0) {
        const scores = [];
        for (const f of frames.slice(0, 16)) {
          const s = await inferenceFn(f);
          scores.push(Math.max(0, Math.min(1, s)));
        }
        const meanScore = Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(4));
        const maxScore = Number(Math.max(...scores).toFixed(4));
        const flagged = meanScore >= cfg.frameClassifierThreshold;
        return {
          detector: 'STUB_deepfake_frame_classifier',
          version: '1.0.0-STUB',
          score: meanScore,
          passed: !flagged,
          severity: flagged ? 'critical' : null,
          reasonCode: flagged ? 'DEEPFAKE_POSTCALL_DETECTED' : 'DEEPFAKE_POSTCALL_CLEAR',
          message: flagged
            ? `Post-call deepfake frame classifier flagged video (mean=${meanScore}, max=${maxScore})`
            : `Post-call frame classifier clear (mean=${meanScore})`,
          suggestedAction: flagged ? 'Reject session — strong synthetic video classifier signal' : null,
          evidence: { stub: false, framesAnalyzed: scores.length, meanScore, maxScore },
          timestampMs,
        };
      }

      return {
        detector: 'STUB_deepfake_frame_classifier',
        version: '1.0.0-STUB',
        score: 0.04,
        passed: true,
        severity: null,
        reasonCode: 'STUB_DEEPFAKE_FRAME_CLEAR',
        message: `[STUB] Post-call deepfake classifier analyzed ${frames.length} frames (model not loaded)`,
        suggestedAction: null,
        evidence: {
          stub: true,
          framesAnalyzed: frames.length,
          modelConfigured: Boolean(configuredPath),
          requiresProductionModel: 'Supply full-video frame classifier via DEFENSE_DEEPFAKE_FRAME_MODEL_PATH',
        },
        timestampMs,
      };
    },
  };
}

/**
 * Pure helper: measure GAN checkerboard / high-frequency Laplacian vs smooth energy inside face ROI
 * plus abrupt bounding-box seam gradient discontinuities.
 */
export function analyzeFrequencyArtifacts(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { framesAnalyzed: 0, meanArtifactScore: 0, meanCheckerboard: 0, meanSeamRatio: 0 };
  }

  let totalChecker = 0;
  let totalSeam = 0;
  let count = 0;

  for (const f of frames) {
    const { rgb, width, height, box } = f;
    if (!rgb || width < 16 || height < 16) continue;

    const x1 = Math.max(2, Math.floor((box?.x1 ?? 0.25) * width));
    const y1 = Math.max(2, Math.floor((box?.y1 ?? 0.2) * height));
    const x2 = Math.min(width - 2, Math.ceil((box?.x2 ?? 0.75) * width));
    const y2 = Math.min(height - 2, Math.ceil((box?.y2 ?? 0.8) * height));
    if (x2 - x1 < 8 || y2 - y1 < 8) continue;

    const luma = (x, y) => {
      const i = (y * width + x) * 3;
      return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
    };

    // Measure 2D Laplacian checkerboard residual vs directional gradient inside ROI
    let lapSum = 0;
    let gradSum = 0;
    let pxCount = 0;
    for (let y = y1 + 1; y < y2 - 1; y += 2) {
      for (let x = x1 + 1; x < x2 - 1; x += 2) {
        const c = luma(x, y);
        const avg4 = (luma(x - 1, y) + luma(x + 1, y) + luma(x, y - 1) + luma(x, y + 1)) * 0.25;
        const dx = Math.abs(luma(x + 1, y) - luma(x - 1, y)) * 0.5;
        const dy = Math.abs(luma(x, y + 1) - luma(x, y - 1)) * 0.5;
        lapSum += Math.abs(c - avg4);
        gradSum += dx + dy;
        pxCount++;
      }
    }

    const checkerboard = pxCount > 0 && gradSum + lapSum > 10 ? lapSum / (lapSum + gradSum * 0.65) : 0;

    // Measure face-seam discontinuity right at left/right ROI border if box is provided
    let seamSum = 0;
    let seamCount = 0;
    if (box) {
      for (let y = y1; y < y2; y += 2) {
        seamSum += Math.abs(luma(x1, y) - luma(x1 - 2, y));
        seamSum += Math.abs(luma(x2, y) - luma(x2 + 2, y));
        seamCount += 2;
      }
    }
    const avgInteriorGrad = pxCount > 0 ? gradSum / pxCount : 1;
    const seamRatio = seamCount > 0 ? Math.min(1, seamSum / seamCount / Math.max(12, avgInteriorGrad * 6)) : 0;

    totalChecker += checkerboard;
    totalSeam += seamRatio;
    count++;
  }

  if (count === 0) return { framesAnalyzed: 0, meanArtifactScore: 0, meanCheckerboard: 0, meanSeamRatio: 0 };
  const meanCheckerboard = Number((totalChecker / count).toFixed(4));
  const meanSeamRatio = Number((totalSeam / count).toFixed(4));
  const meanArtifactScore = Number(Math.max(meanCheckerboard, (meanCheckerboard + meanSeamRatio) * 0.6).toFixed(4));
  return { framesAnalyzed: count, meanArtifactScore, meanCheckerboard, meanSeamRatio };
}

/**
 * 2. Frequency & face-seam artifact post-call detector.
 */
export function createDeepfakeFreqArtifactsDetector() {
  const cfg = defenseConfig.detectors.deepfakePostCall;

  return {
    name: 'deepfake_freq_artifacts',
    layer: 'deepfake',
    mode: 'post_call',
    sampleKinds: ['frame_sequence'],
    version: '1.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame_sequence') {
        throw new Error('deepfake_freq_artifacts expects a frame_sequence sample');
      }
      const timestampMs = sample.timestampMs || 0;
      const metrics = analyzeFrequencyArtifacts(sample.data?.frames || []);
      const flagged = metrics.framesAnalyzed > 0 && metrics.meanArtifactScore >= cfg.freqArtifactThreshold;

      return {
        detector: 'deepfake_freq_artifacts',
        version: '1.0.0',
        score: metrics.meanArtifactScore,
        passed: !flagged,
        severity: flagged ? 'warning' : null,
        reasonCode: flagged ? 'DEEPFAKE_FREQ_ARTIFACTS' : 'DEEPFAKE_FREQ_CLEAR',
        message: flagged
          ? `Frequency/seam upsampling artifacts detected across ${metrics.framesAnalyzed} frames (score=${metrics.meanArtifactScore})`
          : `No abnormal frequency-domain artifacts (${metrics.framesAnalyzed} frames checked)`,
        suggestedAction: flagged ? 'Inspect recording closely for face-swap blending halos or GAN grid noise' : null,
        evidence: metrics,
        timestampMs,
      };
    },
  };
}

/**
 * Pure helper: extract up to 8 keyframes' identity embeddings and measure pairwise cosine drift.
 */
export async function analyzeTemporalIdentityDrift(frames, { extractFn = extractEmbeddingFromRgb } = {}) {
  if (!Array.isArray(frames) || frames.length < 2) {
    return { embeddingsCount: 0, meanCosine: 1, minCosine: 1, stdDev: 0 };
  }

  const maxSamples = 8;
  const step = Math.max(1, Math.floor(frames.length / maxSamples));
  const picked = [];
  for (let i = 0; i < frames.length && picked.length < maxSamples; i += step) {
    picked.push(frames[i]);
  }

  const embeddings = [];
  for (const f of picked) {
    if (Array.isArray(f.embedding) && f.embedding.length > 0) {
      embeddings.push(f.embedding);
    } else if (f.rgb && f.width && f.height) {
      const ext = await extractFn(f.rgb, f.width, f.height, f.box || null);
      if (ext?.embedding) embeddings.push(ext.embedding);
    }
  }

  if (embeddings.length < 2) {
    return { embeddingsCount: embeddings.length, meanCosine: 1, minCosine: 1, stdDev: 0 };
  }

  const sims = [];
  for (let i = 0; i < embeddings.length; i++) {
    for (let j = i + 1; j < embeddings.length; j++) {
      sims.push(cosineSimilarity(embeddings[i], embeddings[j]));
    }
  }

  const mean = sims.reduce((a, b) => a + b, 0) / sims.length;
  const minCosine = Math.min(...sims);
  const variance = sims.reduce((a, b) => a + (b - mean) ** 2, 0) / sims.length;
  const stdDev = Math.sqrt(variance);

  return {
    embeddingsCount: embeddings.length,
    pairsChecked: sims.length,
    meanCosine: Number(mean.toFixed(4)),
    minCosine: Number(minCosine.toFixed(4)),
    stdDev: Number(stdDev.toFixed(4)),
  };
}

/**
 * 3. Temporal identity-embedding variance detector (using MobileFaceNet).
 */
export function createDeepfakeIdentityDriftDetector({ extractFn } = {}) {
  const cfg = defenseConfig.detectors.deepfakePostCall;

  return {
    name: 'deepfake_identity_drift',
    layer: 'deepfake',
    mode: 'post_call',
    sampleKinds: ['frame_sequence'],
    version: '1.0.0-mbf',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame_sequence') {
        throw new Error('deepfake_identity_drift expects a frame_sequence sample');
      }
      const timestampMs = sample.timestampMs || 0;
      const stats = await analyzeTemporalIdentityDrift(sample.data?.frames || [], { extractFn });
      const drifted =
        stats.embeddingsCount >= 2 &&
        (stats.meanCosine < cfg.minMeanPairwiseCosine || stats.stdDev > cfg.maxCosineStdDev);

      const attackScore =
        stats.embeddingsCount < 2
          ? 0.05
          : Number(Math.max(0, Math.min(1, 1 - stats.meanCosine + stats.stdDev)).toFixed(4));

      return {
        detector: 'deepfake_identity_drift',
        version: '1.0.0-mbf',
        score: drifted ? Math.max(cfg.driftScore, attackScore) : attackScore,
        passed: !drifted,
        severity: drifted ? 'critical' : null,
        reasonCode: drifted ? 'TEMPORAL_ID_DRIFT' : 'TEMPORAL_ID_STABLE',
        message: drifted
          ? `Face identity drifted across recording (mean cosine=${stats.meanCosine}, stdDev=${stats.stdDev})`
          : `Temporal face identity consistent across ${stats.embeddingsCount} keyframes`,
        suggestedAction: drifted ? 'Strong face-swap flicker indicator — review recording frame-by-frame' : null,
        evidence: stats,
        timestampMs,
      };
    },
  };
}

function roiMeanChrominance(rgb, width, height, rx1, ry1, rx2, ry2) {
  const x1 = Math.max(0, Math.floor(rx1 * width));
  const y1 = Math.max(0, Math.floor(ry1 * height));
  const x2 = Math.min(width, Math.ceil(rx2 * width));
  const y2 = Math.min(height, Math.ceil(ry2 * height));
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const i = (y * width + x) * 3;
      sumR += rgb[i];
      sumG += rgb[i + 1];
      sumB += rgb[i + 2];
      count++;
    }
  }
  if (count === 0) return { chrom: 0, green: 0 };
  const r = sumR / count;
  const g = sumG / count;
  const b = sumB / count;
  return { chrom: g - 0.5 * (r + b), green: g };
}

function pearson(xs, ys) {
  if (xs.length < 4 || xs.length !== ys.length) return 0;
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  return denom > 1e-6 ? num / denom : 0;
}

/**
 * Pure helper: bilateral left-cheek vs right-cheek CHROM rPPG coherence over time.
 */
export function analyzeRppgCoherence(frames) {
  if (!Array.isArray(frames) || frames.length < 6) {
    return { framesAnalyzed: frames?.length || 0, bilateralCorr: 1, acAmplitude: 1, skipped: true };
  }

  const leftSeries = [];
  const rightSeries = [];
  const greenSeries = [];

  for (const f of frames) {
    const { rgb, width, height, box } = f;
    // Skip frames explicitly marked as having no detected face (box === null)
    if (!rgb || !width || !height || box === null) continue;
    const bx1 = box?.x1 ?? 0.25;
    const bx2 = box?.x2 ?? 0.75;
    const by1 = box?.y1 ?? 0.2;
    const by2 = box?.y2 ?? 0.8;
    const bw = bx2 - bx1;
    const bh = by2 - by1;

    const l = roiMeanChrominance(rgb, width, height, bx1 + bw * 0.16, by1 + bh * 0.45, bx1 + bw * 0.44, by1 + bh * 0.72);
    const r = roiMeanChrominance(rgb, width, height, bx1 + bw * 0.56, by1 + bh * 0.45, bx1 + bw * 0.84, by1 + bh * 0.72);

    leftSeries.push(l.chrom);
    rightSeries.push(r.chrom);
    greenSeries.push((l.green + r.green) * 0.5);
  }

  if (leftSeries.length < 6) {
    return { framesAnalyzed: leftSeries.length, bilateralCorr: 1, acAmplitude: 1, skipped: true };
  }

  const meanL = leftSeries.reduce((a, b) => a + b, 0) / leftSeries.length;
  const meanR = rightSeries.reduce((a, b) => a + b, 0) / rightSeries.length;
  const detL = leftSeries.map((v) => v - meanL);
  const detR = rightSeries.map((v) => v - meanR);

  const bilateralCorr = Number(pearson(detL, detR).toFixed(4));
  const combined = detL.map((v, i) => (v + detR[i]) * 0.5);
  const acAmplitude = Number(Math.sqrt(combined.reduce((a, b) => a + b * b, 0) / combined.length).toFixed(4));

  return {
    framesAnalyzed: leftSeries.length,
    bilateralCorr,
    acAmplitude,
    skipped: false,
  };
}

/**
 * 4. rPPG pulse chrominance coherence detector.
 */
export function createDeepfakeRppgDetector() {
  const cfg = defenseConfig.detectors.deepfakePostCall;

  return {
    name: 'deepfake_rppg_coherence',
    layer: 'deepfake',
    mode: 'post_call',
    sampleKinds: ['frame_sequence'],
    version: '1.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame_sequence') {
        throw new Error('deepfake_rppg_coherence expects a frame_sequence sample');
      }
      const timestampMs = sample.timestampMs || 0;
      const rppg = analyzeRppgCoherence(sample.data?.frames || []);
      const incoherent =
        !rppg.skipped && (rppg.bilateralCorr < cfg.minRppgBilateralCorr || rppg.acAmplitude < cfg.minRppgSnr);

      const score = rppg.skipped
        ? 0.05
        : incoherent
        ? cfg.rppgScore
        : Number(Math.max(0.05, 0.35 - Math.max(0, rppg.bilateralCorr) * 0.3).toFixed(4));

      return {
        detector: 'deepfake_rppg_coherence',
        version: '1.0.0',
        score,
        passed: !incoherent,
        severity: incoherent ? 'warning' : null,
        reasonCode: incoherent ? 'RPPG_INCOHERENT' : 'RPPG_COHERENT',
        message: rppg.skipped
          ? `rPPG check skipped (fewer than 6 face frames collected)`
          : incoherent
          ? `Bilateral cheek rPPG signal incoherent (corr=${rppg.bilateralCorr}, ac=${rppg.acAmplitude})`
          : `Bilateral rPPG chrominance coherent (corr=${rppg.bilateralCorr})`,
        suggestedAction: incoherent
          ? 'Synthetic texture or loop suspected — check live liveness challenges'
          : null,
        evidence: rppg,
        timestampMs,
      };
    },
  };
}
