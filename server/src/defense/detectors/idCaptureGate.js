// Server-side Guided ID Window quality gate & anti-tamper frame comparison:
// 1. Crop normalized ID card box (~1.59:1 aspect ratio, 60% width, centered)
// 2. Card-in-box edge/rectangle fill check (ID_NOT_IN_FRAME)
// 3. Sharpness via Laplacian variance inside box (ID_BLURRY)
// 4. Glare via near-white pixel ratio inside box (ID_GLARE)
// 5. Face presence STRICTLY inside the cropped box (ID_PHOTO_NOT_FOUND)
// 6. Anti-tamper pixel comparison between customer high-res un-mirrored upload and LiveKit frame (ID_IMAGE_MISMATCH)
import { defenseConfig } from '../../../config/defense.config.js';
import { resizeRgb } from '../image.js';
import { detectFacesOnRgb } from './faceCount.js';

/**
 * Crop a normalized [x1, y1, x2, y2] rectangle from an RGB24 frame.
 */
export function cropNormalizedBox(rgb, width, height, box) {
  const bx1 = Math.max(0, Math.min(width - 2, Math.floor((box?.x1 ?? 0.2) * width)));
  const by1 = Math.max(0, Math.min(height - 2, Math.floor((box?.y1 ?? 0.165) * height)));
  const bx2 = Math.max(bx1 + 4, Math.min(width, Math.ceil((box?.x2 ?? 0.8) * width)));
  const by2 = Math.max(by1 + 4, Math.min(height, Math.ceil((box?.y2 ?? 0.835) * height)));
  const cw = bx2 - bx1;
  const ch = by2 - by1;
  const out = Buffer.allocUnsafe(cw * ch * 3);

  for (let y = 0; y < ch; y++) {
    const srcStart = ((by1 + y) * width + bx1) * 3;
    const dstStart = y * cw * 3;
    Buffer.from(rgb.buffer, rgb.byteOffset + srcStart, cw * 3).copy(out, dstStart);
  }
  return { rgb: out, width: cw, height: ch };
}

function luma(rgb, width, x, y) {
  const i = (y * width + x) * 3;
  return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
}

/**
 * Compute card fill/border edges, Laplacian sharpness, interior contrast, and glare inside a cropped ID box.
 */
export function measureBoxQualityMetrics(cropRgb, cw, ch) {
  if (cw < 16 || ch < 16) {
    return { edgeFillRatio: 0, interiorContrast: 0, laplacianVariance: 0, glareRatio: 1 };
  }

  let lumaSum = 0;
  let lumaSqSum = 0;
  let lapSum = 0;
  let lapSqSum = 0;
  let glarePixels = 0;
  let count = 0;
  const thresh = defenseConfig.detectors.idCapture.glarePixelThreshold;

  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      const i = (y * cw + x) * 3;
      const r = cropRgb[i];
      const g = cropRgb[i + 1];
      const b = cropRgb[i + 2];
      const c = 0.299 * r + 0.587 * g + 0.114 * b;

      if (c >= thresh || (r >= thresh && g >= thresh && b >= thresh)) {
        glarePixels++;
      }

      const lap =
        luma(cropRgb, cw, x - 1, y) +
        luma(cropRgb, cw, x + 1, y) +
        luma(cropRgb, cw, x, y - 1) +
        luma(cropRgb, cw, x, y + 1) -
        4 * c;

      lumaSum += c;
      lumaSqSum += c * c;
      lapSum += lap;
      lapSqSum += lap * lap;
      count++;
    }
  }

  const meanLuma = lumaSum / count;
  const interiorContrast = Math.sqrt(Math.max(0, lumaSqSum / count - meanLuma * meanLuma));
  const lapMean = lapSum / count;
  const laplacianVariance = Math.max(0, lapSqSum / count - lapMean * lapMean);
  const glareRatio = glarePixels / count;

  // Check card rectangle border presence across outer 15% strips of the cropped box
  const gradMin = 14;
  const bandX = Math.max(2, Math.floor(cw * 0.15));
  const bandY = Math.max(2, Math.floor(ch * 0.15));
  let hTopHits = 0;
  let hBotHits = 0;
  for (let x = 2; x < cw - 2; x++) {
    let topMax = 0;
    let botMax = 0;
    for (let y = 1; y <= bandY; y++) {
      topMax = Math.max(topMax, Math.abs(luma(cropRgb, cw, x, y + 1) - luma(cropRgb, cw, x, y - 1)));
      const by = ch - 1 - y;
      botMax = Math.max(botMax, Math.abs(luma(cropRgb, cw, x, by + 1) - luma(cropRgb, cw, x, by - 1)));
    }
    if (topMax >= gradMin) hTopHits++;
    if (botMax >= gradMin) hBotHits++;
  }

  let vLeftHits = 0;
  let vRightHits = 0;
  for (let y = 2; y < ch - 2; y++) {
    let leftMax = 0;
    let rightMax = 0;
    for (let x = 1; x <= bandX; x++) {
      leftMax = Math.max(leftMax, Math.abs(luma(cropRgb, cw, x + 1, y) - luma(cropRgb, cw, x - 1, y)));
      const rx = cw - 1 - x;
      rightMax = Math.max(rightMax, Math.abs(luma(cropRgb, cw, rx + 1, y) - luma(cropRgb, cw, rx - 1, y)));
    }
    if (leftMax >= gradMin) vLeftHits++;
    if (rightMax >= gradMin) vRightHits++;
  }

  const wSpan = Math.max(1, cw - 4);
  const hSpan = Math.max(1, ch - 4);
  const horizScore = (hTopHits / wSpan + hBotHits / wSpan) * 0.5;
  const vertScore = (vLeftHits / hSpan + vRightHits / hSpan) * 0.5;
  const edgeFillRatio = Number(Math.min(horizScore, vertScore).toFixed(4));

  return {
    edgeFillRatio,
    interiorContrast: Number(interiorContrast.toFixed(2)),
    laplacianVariance: Number(laplacianVariance.toFixed(2)),
    glareRatio: Number(glareRatio.toFixed(4)),
  };
}

/**
 * Run all 4 guided ID checks STRICTLY inside the normalized box crop.
 * Returns { passed, reasonCode, hint, metrics, crop, idFaces }.
 */
export async function evaluateIdBoxQuality(
  rgb,
  width,
  height,
  box = defenseConfig.detectors.idCapture.box,
  { detectFacesFn = detectFacesOnRgb } = {}
) {
  const cfg = defenseConfig.detectors.idCapture;
  const crop = cropNormalizedBox(rgb, width, height, box);
  const metrics = measureBoxQualityMetrics(crop.rgb, crop.width, crop.height);

  // 1. Card fills box (rectangle boundary + textured card body)
  if (metrics.edgeFillRatio < cfg.minCardBorderEdgeRatio || metrics.interiorContrast < cfg.minInteriorContrast) {
    return {
      passed: false,
      reasonCode: 'ID_NOT_IN_FRAME',
      hint: 'Hold your ID inside the box — move closer',
      metrics,
      crop,
      idFaces: [],
    };
  }

  // 2. Sharpness (Laplacian variance)
  if (metrics.laplacianVariance < cfg.minLaplacianVariance) {
    return {
      passed: false,
      reasonCode: 'ID_BLURRY',
      hint: 'Hold still — ID looks blurry',
      metrics,
      crop,
      idFaces: [],
    };
  }

  // 3. Glare check
  if (metrics.glareRatio > cfg.maxGlareRatio) {
    return {
      passed: false,
      reasonCode: 'ID_GLARE',
      hint: 'Avoid glare — tilt your ID slightly',
      metrics,
      crop,
      idFaces: [],
    };
  }

  // 4. Portrait face detected STRICTLY inside the cropped box (never full frame)
  const idFaces = await detectFacesFn(crop.rgb, crop.width, crop.height);
  if (!Array.isArray(idFaces) || idFaces.length === 0) {
    return {
      passed: false,
      reasonCode: 'ID_PHOTO_NOT_FOUND',
      hint: 'Align your ID photo inside the box',
      metrics,
      crop,
      idFaces: [],
    };
  }

  return {
    passed: true,
    reasonCode: 'ID_BOX_QUALITY_OK',
    hint: 'Hold steady — capturing ID…',
    metrics,
    crop,
    idFaces,
  };
}

function lumaVector32x20(rgb, width, height) {
  const w = 32;
  const h = 20;
  const resized = resizeRgb(rgb, width, height, w, h);
  const vec = new Float32Array(w * h);
  for (let i = 0, p = 0; i < vec.length; i++, p += 3) {
    vec[i] = (0.299 * resized[p] + 0.587 * resized[p + 1] + 0.114 * resized[p + 2]) / 255;
  }
  return vec;
}

function zeroMeanCosineAndMae(a, b) {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  let maeSum = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
    maeSum += Math.abs(a[i] - b[i]);
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    num += da * db;
    va += da * da;
    vb += db * db;
  }
  const denom = Math.sqrt(va * vb);
  const cosine = denom > 1e-6 ? num / denom : maeSum < 0.05 ? 1 : 0;
  return {
    similarity: Number(cosine.toFixed(4)),
    mae: Number((maeSum / n).toFixed(4)),
  };
}

/**
 * Compare customer's uploaded high-res un-mirrored crop against the LiveKit server frame cropped to the same box.
 * Detects swapped/forged uploads AND mirrored uploads (un-mirrored upload matches un-mirrored LiveKit frame).
 */
export function compareUploadedCropWithLiveKitFrame(
  uploadedRgb,
  upW,
  upH,
  liveKitRgb,
  lkW,
  lkH,
  box = defenseConfig.detectors.idCapture.box
) {
  const cfg = defenseConfig.detectors.idCapture;
  const lkCrop = cropNormalizedBox(liveKitRgb, lkW, lkH, box);
  const vecUp = lumaVector32x20(uploadedRgb, upW, upH);
  const vecLk = lumaVector32x20(lkCrop.rgb, lkCrop.width, lkCrop.height);
  const { similarity, mae } = zeroMeanCosineAndMae(vecUp, vecLk);

  const matched = similarity >= cfg.minServerMatchSimilarity && mae <= cfg.maxServerMatchMae;
  return { matched, similarity, mae, minSimilarity: cfg.minServerMatchSimilarity, maxMae: cfg.maxServerMatchMae };
}
