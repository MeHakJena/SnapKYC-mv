// Pure-JS image utilities: convert WebRTC I420 / RGBA frames to downscaled RGB24
// and encode small JPEG thumbnails without heavy native image dependencies.
import jpeg from 'jpeg-js';

/**
 * Downscale an RGB24 buffer using bilinear-friendly box/nearest sampling.
 * Keeps output strictly bounded (e.g. 320x240) to protect memory on Render.
 * @param {Buffer|Uint8Array} srcRgb
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} dstW
 * @param {number} dstH
 * @returns {Buffer}
 */
export function resizeRgb(srcRgb, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) {
    return Buffer.isBuffer(srcRgb) ? srcRgb : Buffer.from(srcRgb);
  }
  const out = Buffer.allocUnsafe(dstW * dstH * 3);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(y * yRatio));
    const syRow = sy * srcW;
    const dyRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(x * xRatio));
      const si = (syRow + sx) * 3;
      const di = (dyRow + x) * 3;
      out[di] = srcRgb[si];
      out[di + 1] = srcRgb[si + 1];
      out[di + 2] = srcRgb[si + 2];
    }
  }
  return out;
}

/**
 * Convert an I420 (YUV 4:2:0 planar) buffer directly into a downscaled RGB24 buffer.
 * LiveKit remote VideoFrames commonly arrive in I420 format.
 * @param {Uint8Array} data
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} dstW
 * @param {number} dstH
 * @returns {Buffer}
 */
export function i420ToResizedRgb(data, srcW, srcH, dstW, dstH) {
  const out = Buffer.allocUnsafe(dstW * dstH * 3);
  const ySize = srcW * srcH;
  const uvW = srcW >> 1;
  const uOffset = ySize;
  const vOffset = ySize + uvW * (srcH >> 1);

  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(y * yRatio));
    const uvY = sy >> 1;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(x * xRatio));
      const uvX = sx >> 1;

      const Y = data[sy * srcW + sx];
      const U = data[uOffset + uvY * uvW + uvX] - 128;
      const V = data[vOffset + uvY * uvW + uvX] - 128;

      const r = Y + 1.402 * V;
      const g = Y - 0.344136 * U - 0.714136 * V;
      const b = Y + 1.772 * U;

      const di = (y * dstW + x) * 3;
      out[di] = r < 0 ? 0 : r > 255 ? 255 : r | 0;
      out[di + 1] = g < 0 ? 0 : g > 255 ? 255 : g | 0;
      out[di + 2] = b < 0 ? 0 : b > 255 ? 255 : b | 0;
    }
  }
  return out;
}

/**
 * Convert an RGBA buffer directly into a downscaled RGB24 buffer.
 * @param {Uint8Array} data
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} dstW
 * @param {number} dstH
 * @returns {Buffer}
 */
export function rgbaToResizedRgb(data, srcW, srcH, dstW, dstH) {
  const out = Buffer.allocUnsafe(dstW * dstH * 3);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(y * yRatio));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(x * xRatio));
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 3;
      out[di] = data[si];
      out[di + 1] = data[si + 1];
      out[di + 2] = data[si + 2];
    }
  }
  return out;
}

/**
 * Compute target dimensions clamped to maxWidth while preserving aspect ratio.
 * @param {number} width
 * @param {number} height
 * @param {number} maxWidth
 * @returns {{ width: number, height: number }}
 */
export function fitWidth(width, height, maxWidth = 320) {
  if (!width || !height) return { width: maxWidth, height: Math.round((maxWidth * 3) / 4) };
  if (width <= maxWidth) return { width, height };
  const scale = maxWidth / width;
  return {
    width: maxWidth,
    height: Math.max(16, Math.round(height * scale)),
  };
}

/**
 * Encode an RGB24 buffer as a compact JPEG for officer alert evidence thumbnails.
 * @param {Buffer|Uint8Array} rgb
 * @param {number} width
 * @param {number} height
 * @param {number} quality
 * @returns {Buffer}
 */
export function encodeRgbToJpeg(rgb, width, height, quality = 75) {
  const rgba = Buffer.allocUnsafe(width * height * 4);
  for (let i = 0, j = 0; i < width * height * 3; i += 3, j += 4) {
    rgba[j] = rgb[i];
    rgba[j + 1] = rgb[i + 1];
    rgba[j + 2] = rgb[i + 2];
    rgba[j + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data: rgba, width, height }, quality).data);
}

/**
 * Decode a JPEG buffer into RGB24 pixels + dimensions.
 * @param {Buffer|Uint8Array} jpegBuffer
 * @returns {{ rgb: Buffer, width: number, height: number }}
 */
export function decodeJpegToRgb(jpegBuffer) {
  const decoded = jpeg.decode(jpegBuffer, { useTArray: true });
  const { width, height, data } = decoded;
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, j = 0; i < width * height * 4; i += 4, j += 3) {
    rgb[j] = data[i];
    rgb[j + 1] = data[i + 1];
    rgb[j + 2] = data[i + 2];
  }
  return { rgb, width, height };
}
