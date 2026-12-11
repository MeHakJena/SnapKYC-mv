// Face quality gate detector: blur (Laplacian variance), brightness, face size ratio,
// and upper-vs-lower face occlusion check on downscaled RGB24 frames.
import { defenseConfig } from '../../../config/defense.config.js';

function lumaAt(rgb, width, x, y) {
  const i = (y * width + x) * 3;
  return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
}

function measureRoiQuality(rgb, width, height, box) {
  const x1 = Math.max(1, Math.floor((box?.x1 ?? 0.2) * width));
  const y1 = Math.max(1, Math.floor((box?.y1 ?? 0.2) * height));
  const x2 = Math.min(width - 2, Math.ceil((box?.x2 ?? 0.8) * width));
  const y2 = Math.min(height - 2, Math.ceil((box?.y2 ?? 0.8) * height));

  if (x2 <= x1 + 4 || y2 <= y1 + 4) {
    return { brightness: 0, blurVariance: 0, occlusionRatio: 1 };
  }

  let lumaSum = 0;
  let lapSum = 0;
  let lapSqSum = 0;
  let count = 0;

  const midY = Math.floor((y1 + y2) / 2);
  let upperSum = 0;
  let upperSqSum = 0;
  let upperCount = 0;
  let lowerSum = 0;
  let lowerSqSum = 0;
  let lowerCount = 0;

  for (let y = y1; y <= y2; y++) {
    for (let x = x1; x <= x2; x++) {
      const c = lumaAt(rgb, width, x, y);
      const lap =
        lumaAt(rgb, width, x - 1, y) +
        lumaAt(rgb, width, x + 1, y) +
        lumaAt(rgb, width, x, y - 1) +
        lumaAt(rgb, width, x, y + 1) -
        4 * c;

      lumaSum += c;
      lapSum += lap;
      lapSqSum += lap * lap;
      count += 1;

      if (y < midY) {
        upperSum += c;
        upperSqSum += c * c;
        upperCount += 1;
      } else {
        lowerSum += c;
        lowerSqSum += c * c;
        lowerCount += 1;
      }
    }
  }

  const brightness = lumaSum / count;
  const lapMean = lapSum / count;
  const blurVariance = Math.max(0, lapSqSum / count - lapMean * lapMean);

  const upperVar = upperCount ? Math.max(0, upperSqSum / upperCount - (upperSum / upperCount) ** 2) : 1;
  const lowerVar = lowerCount ? Math.max(0, lowerSqSum / lowerCount - (lowerSum / lowerCount) ** 2) : 1;
  const occlusionRatio = upperVar > 20 ? lowerVar / upperVar : 1;

  return {
    brightness: Number(brightness.toFixed(1)),
    blurVariance: Number(blurVariance.toFixed(1)),
    occlusionRatio: Number(occlusionRatio.toFixed(3)),
  };
}

/**
 * Create the face_quality Detector. Reuses sample.faces populated by face_count when present.
 * @returns {import('../types.js').Detector}
 */
export function createFaceQualityDetector() {
  const cfg = defenseConfig.detectors.faceQuality;

  return {
    name: 'face_quality',
    layer: 'pad',
    mode: 'live',
    sampleKinds: ['frame'],
    version: '1.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'frame') {
        throw new Error('face_quality expects a FrameSample');
      }

      const faces = Array.isArray(sample.faces) ? sample.faces : [];
      if (faces.length === 0) {
        // face_count already flags NO_FACE; avoid double-reporting quality on empty frames
        return {
          detector: 'face_quality',
          version: '1.0.0',
          score: 0,
          passed: true,
          severity: null,
          reasonCode: 'QUALITY_SKIPPED_NO_FACE',
          message: 'Skipped quality check (no face detected)',
          suggestedAction: null,
          evidence: { frameId: sample.frameId },
          timestampMs: sample.timestampMs,
        };
      }

      const primary = faces[0];
      const areaRatio = Math.max(0, (primary.x2 - primary.x1) * (primary.y2 - primary.y1));
      const metrics = measureRoiQuality(sample.rgb, sample.width, sample.height, primary);
      const evidence = {
        frameId: sample.frameId,
        faceAreaRatio: Number(areaRatio.toFixed(4)),
        ...metrics,
      };

      if (areaRatio < cfg.minFaceAreaRatio) {
        return {
          detector: 'face_quality',
          version: '1.0.0',
          score: cfg.lowQualityScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'FACE_TOO_SMALL',
          message: 'Customer face is too far from the camera',
          suggestedAction: 'Ask the customer to move closer to the camera',
          evidence,
          timestampMs: sample.timestampMs,
        };
      }

      if (metrics.brightness < cfg.brightnessMin || metrics.brightness > cfg.brightnessMax) {
        return {
          detector: 'face_quality',
          version: '1.0.0',
          score: cfg.lowQualityScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'LOW_BRIGHTNESS',
          message:
            metrics.brightness < cfg.brightnessMin
              ? 'Video feed is too dark for reliable KYC verification'
              : 'Video feed is overexposed / washed out',
          suggestedAction: 'Ask the customer to face a light source evenly',
          evidence,
          timestampMs: sample.timestampMs,
        };
      }

      if (metrics.blurVariance < cfg.blurVarianceMin) {
        return {
          detector: 'face_quality',
          version: '1.0.0',
          score: cfg.lowQualityScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'BLURRY_FACE',
          message: 'Customer face appears blurry or out of focus',
          suggestedAction: 'Ask the customer to hold still and clean the camera lens',
          evidence,
          timestampMs: sample.timestampMs,
        };
      }

      if (metrics.occlusionRatio < cfg.occlusionContrastRatioMin) {
        return {
          detector: 'face_quality',
          version: '1.0.0',
          score: cfg.lowQualityScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'FACE_OCCLUDED',
          message: 'Lower face appears occluded or uniformly covered',
          suggestedAction: 'Ask the customer to remove any mask, hand, or object covering their face',
          evidence,
          timestampMs: sample.timestampMs,
        };
      }

      return {
        detector: 'face_quality',
        version: '1.0.0',
        score: 0.05,
        passed: true,
        severity: null,
        reasonCode: 'FACE_QUALITY_OK',
        message: 'Face lighting, sharpness, and size are clear',
        suggestedAction: null,
        evidence,
        timestampMs: sample.timestampMs,
      };
    },
  };
}
