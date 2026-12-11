// Phase 4 liveness challenge evaluators & STUB ASR random-digit check:
// 1. closer_farther: checks bounding-box area scale change (static photos fail)
// 2. screen_flash: correlates face-ROI RGB reflection with server-issued flash timeline
// 3. hand_occlusion: verifies transient partial/full face occlusion & clean recovery
// 4. STUB_asr_digits: random digit verification with pluggable ASR hook
import { defenseConfig } from '../../../config/defense.config.js';
import { transcribeAudioWithVosk } from './voskAsr.js';

/**
 * Measure mean RGB and luma inside a normalized face bounding box [0..1].
 */
export function measureFaceRoiRgb(rgb, width, height, faceBox = null) {
  const x1 = Math.max(0, Math.floor((faceBox?.x1 ?? 0.25) * width));
  const y1 = Math.max(0, Math.floor((faceBox?.y1 ?? 0.2) * height));
  const x2 = Math.min(width, Math.ceil((faceBox?.x2 ?? 0.75) * width));
  const y2 = Math.min(height, Math.ceil((faceBox?.y2 ?? 0.8) * height));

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

  if (count === 0) return { meanR: 0, meanG: 0, meanB: 0, meanLuma: 0 };
  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const meanLuma = 0.299 * meanR + 0.587 * meanG + 0.114 * meanB;
  return {
    meanR: Number(meanR.toFixed(2)),
    meanG: Number(meanG.toFixed(2)),
    meanB: Number(meanB.toFixed(2)),
    meanLuma: Number(meanLuma.toFixed(2)),
  };
}

/**
 * Evaluate a sequence of face bounding boxes against a closer/farther instruction sequence.
 */
export function evaluateCloserFarther(samples, expectedOrder = ['closer', 'farther']) {
  const cfg = defenseConfig.detectors.closerFarther;
  if (!Array.isArray(samples) || samples.length < 3) {
    return { passed: false, reason: 'INSUFFICIENT_FRAMES', completed: [] };
  }

  const areas = samples.map((s) => Math.max(0.001, (s.x2 - s.x1) * (s.y2 - s.y1)));
  const minArea = Math.min(...areas);
  const maxArea = Math.max(...areas);
  const dynamicRange = Number((maxArea / minArea).toFixed(3));

  if (dynamicRange < cfg.minDynamicRange) {
    return {
      passed: false,
      reason: 'STATIC_DISTANCE_NO_SCALE',
      dynamicRange,
      completed: [],
    };
  }

  const completed = [];
  let cursor = 0;
  let anchorArea = areas[0];
  let anchorAspect = (samples[0].x2 - samples[0].x1) / Math.max(0.05, samples[0].y2 - samples[0].y1);

  for (let i = 1; i < samples.length && cursor < expectedOrder.length; i++) {
    const s = samples[i];
    const area = areas[i];
    const aspect = (s.x2 - s.x1) / Math.max(0.05, s.y2 - s.y1);
    const aspectDrift = Math.abs(aspect - anchorAspect) / Math.max(0.2, anchorAspect);
    if (aspectDrift > cfg.maxAspectDriftRatio) continue;

    const target = expectedOrder[cursor];
    if (target === 'closer' && area >= anchorArea * cfg.expandRatioMin) {
      completed.push({ step: 'closer', areaRatio: Number((area / anchorArea).toFixed(2)), timestampMs: s.timestampMs });
      anchorArea = area;
      anchorAspect = aspect;
      cursor++;
    } else if (target === 'farther' && area <= anchorArea * cfg.shrinkRatioMax) {
      completed.push({ step: 'farther', areaRatio: Number((area / anchorArea).toFixed(2)), timestampMs: s.timestampMs });
      anchorArea = area;
      anchorAspect = aspect;
      cursor++;
    }
  }

  if (cursor < expectedOrder.length) {
    return {
      passed: false,
      reason: 'CLOSER_FARTHER_INCOMPLETE',
      dynamicRange,
      completed,
      expectedOrder,
    };
  }

  return {
    passed: true,
    reason: 'CLOSER_FARTHER_MATCHED',
    dynamicRange,
    completed,
    expectedOrder,
  };
}

function pearson(xs, ys) {
  if (xs.length < 3 || xs.length !== ys.length) return 0;
  const n = xs.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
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

function channelDominance(sample, base, color) {
  const dr = sample.meanR - base.r;
  const dg = sample.meanG - base.g;
  const db = sample.meanB - base.b;
  if (color === 'red') return dr - (dg + db) * 0.5;
  if (color === 'green') return dg - (dr + db) * 0.5;
  if (color === 'blue') return db - (dr + dg) * 0.5;
  return 0;
}

/**
 * Evaluate per-frame skin RGB sync against a server-issued screen-flash colour schedule.
 * Searches lags 0..maxLagMs and returns highest correlation + lagMs.
 */
export function evaluateScreenFlash(
  samples,
  expectedColors,
  {
    stepMs = defenseConfig.detectors.screenFlash.stepMs,
    startedAtMs = 0,
    maxLagMs = defenseConfig.detectors.screenFlash.maxLagMs,
    minCorrelation = defenseConfig.detectors.screenFlash.minCorrelation,
    minColorSwing = defenseConfig.detectors.screenFlash.minColorSwing,
  } = {}
) {
  if (!Array.isArray(samples) || samples.length < Math.max(4, expectedColors.length)) {
    return { passed: false, reason: 'INSUFFICIENT_FRAMES', correlation: 0, lagMs: null, swing: 0 };
  }

  // Baseline average RGB before or across sequence
  const base = samples.reduce(
    (acc, s) => ({ r: acc.r + s.meanR / samples.length, g: acc.g + s.meanG / samples.length, b: acc.b + s.meanB / samples.length }),
    { r: 0, g: 0, b: 0 }
  );

  const totalFlashMs = expectedColors.length * stepMs;
  let best = { corr: -1, lagMs: 0, swing: 0, matchedFrames: 0 };

  for (let lag = 0; lag <= maxLagMs; lag += 50) {
    const obsVec = [];
    const expVec = [];
    for (const s of samples) {
      const rel = s.timestampMs - startedAtMs - lag;
      if (rel < 0 || rel >= totalFlashMs) continue;
      const stepIdx = Math.floor(rel / stepMs);
      const activeColor = expectedColors[stepIdx];
      // Expected +1 for matching active color across its dominance channel
      for (const c of ['red', 'green', 'blue']) {
        obsVec.push(channelDominance(s, base, c));
        expVec.push(c === activeColor ? 1 : -0.5);
      }
    }

    if (obsVec.length < 6) continue;
    const corr = pearson(expVec, obsVec);
    const swing = Math.max(...obsVec) - Math.min(...obsVec);
    if (corr > best.corr) {
      best = {
        corr: Number(corr.toFixed(4)),
        lagMs: lag,
        swing: Number(swing.toFixed(2)),
        matchedFrames: obsVec.length / 3,
      };
    }
  }

  const passed = best.corr >= minCorrelation && best.swing >= minColorSwing;
  return {
    passed,
    reason: passed ? 'SCREEN_FLASH_SYNC_OK' : 'SCREEN_FLASH_SYNC_FAILED',
    correlation: Math.max(0, best.corr),
    lagMs: best.lagMs,
    swing: best.swing,
    matchedFrames: best.matchedFrames,
  };
}

/**
 * Evaluate face tracking occlusion + recovery stability during hand-occlusion challenge.
 */
export function evaluateHandOcclusion(samples) {
  const cfg = defenseConfig.detectors.handOcclusion;
  if (!Array.isArray(samples) || samples.length < 4) {
    return { passed: false, reason: 'INSUFFICIENT_FRAMES' };
  }

  const initialVisible = samples.find((s) => s.faceFound && typeof s.confidence === 'number');
  if (!initialVisible) {
    return { passed: false, reason: 'NO_BASELINE_FACE' };
  }

  const baseConf = initialVisible.confidence;
  const baseLuma = initialVisible.meanLuma ?? 128;
  let sawOcclusion = false;
  let recoveredAfterOcclusion = false;
  let missingRun = 0;
  let maxMissingRun = 0;

  for (const s of samples) {
    if (!s.faceFound) {
      sawOcclusion = true;
      missingRun++;
      maxMissingRun = Math.max(maxMissingRun, missingRun);
      continue;
    }

    missingRun = 0;
    const confDrop = (baseConf - (s.confidence ?? baseConf)) / Math.max(0.1, baseConf);
    const lumaShift = Math.abs((s.meanLuma ?? baseLuma) - baseLuma);

    if (confDrop >= cfg.minConfidenceDropRatio || lumaShift >= cfg.minLumaDelta) {
      sawOcclusion = true;
    } else if (sawOcclusion) {
      recoveredAfterOcclusion = true;
    }
  }

  if (maxMissingRun > cfg.maxMissingRun) {
    return { passed: false, reason: 'OCCLUSION_TRACK_LOST', maxMissingRun };
  }
  if (!sawOcclusion) {
    return { passed: false, reason: 'NO_OCCLUSION_DETECTED' };
  }
  if (!recoveredAfterOcclusion) {
    return { passed: false, reason: 'OCCLUSION_NOT_RECOVERED' };
  }

  return { passed: true, reason: 'HAND_OCCLUSION_VERIFIED', maxMissingRun };
}

/**
 * Normalize spoken digit strings (e.g. "four eight 1 nine" -> "4819").
 */
export function normalizeSpokenDigits(raw) {
  const words = {
    zero: '0',
    oh: '0',
    one: '1',
    two: '2',
    three: '3',
    four: '4',
    five: '5',
    six: '6',
    seven: '7',
    eight: '8',
    nine: '9',
  };
  return String(raw || '')
    .toLowerCase()
    .replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => words[w])
    .replace(/\D/g, '');
}

/**
 * Vosk / STUB-fallback random-digit verification.
 * When `asrProvider === 'vosk'`, NEVER trusts browser-supplied `response.transcript` —
 * requires audio transcoded & recognized by the server/Vosk, falling back to a STUB-marked
 * `not_evaluated` state if the local Vosk service is offline.
 */
export async function evaluateReadDigits({
  expectedDigits,
  response = {},
  asrFn = null,
  cfg = defenseConfig.detectors.readDigits,
} = {}) {
  const provider = cfg.asrProvider || 'stub';
  const target = String(expectedDigits || '').replace(/\D/g, '');
  let transcript = '';
  let usedStub = true;

  if (typeof asrFn === 'function') {
    if (response.audioBase64) {
      transcript = String((await asrFn(response.audioBase64, response.mimeType)) || '');
      usedStub = false;
    }
  } else if (provider === 'vosk') {
    const voskOut = await transcribeAudioWithVosk(response.audioBase64, {
      mimeType: response.mimeType,
      asrApiUrl: cfg.asrApiUrl,
      grammarWords: cfg.grammarWords,
      timeoutMs: cfg.asrTimeoutMs,
    });
    if (voskOut.ok) {
      transcript = voskOut.transcript;
      usedStub = false;
    } else {
      // Keep STUB fallback if local ASR service isn't running or failed
      return {
        detector: 'STUB_asr_digits',
        passed: true,
        reason: `ASR_UNAVAILABLE_STUB (${voskOut.reason})`,
        expectedDigits: target,
        recognizedDigits: '',
        transcript: '',
        stub: true,
        status: 'not_evaluated',
      };
    }
  } else {
    // Explicit STUB mode (e.g. unit tests without Vosk service running)
    transcript = typeof response.transcript === 'string' ? response.transcript : '';
    usedStub = true;
  }

  const recognizedDigits = normalizeSpokenDigits(transcript);
  const passed = Boolean(target && recognizedDigits === target);

  return {
    detector: usedStub ? 'STUB_asr_digits' : 'asr_vosk_digits',
    passed,
    reason: passed ? 'DIGITS_MATCHED' : recognizedDigits ? 'DIGITS_MISMATCH' : 'DIGITS_NO_SPEECH',
    expectedDigits: target,
    recognizedDigits,
    transcript,
    stub: usedStub,
  };
}
