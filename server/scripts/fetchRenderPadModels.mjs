#!/usr/bin/env node
// Pure-Node downloader for the two tiny Apache-2.0 MiniFASNet PAD ONNX models (~3.5 MB total)
// used on Render free tier (512 MB RAM). Heavy EffB4 & Vosk stay local/external.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LOCAL_MODELS_DIR = path.resolve(__dirname, '../models/local');

export const RENDER_PAD_MODELS = [
  {
    filename: '2.7_80x80_MiniFASNetV2.onnx',
    url: 'https://raw.githubusercontent.com/QingHeYang/Silent-Face-Anti-Spoofing-onnx/main/onnx/2.7_80x80_MiniFASNetV2.onnx',
    sha256: '0cbe5caec95c31de9d2ef845cb85407d76aecd1b6a2c0e343f7d35306bfbccb8',
  },
  {
    filename: '4_0_0_80x80_MiniFASNetV1SE.onnx',
    url: 'https://raw.githubusercontent.com/QingHeYang/Silent-Face-Anti-Spoofing-onnx/main/onnx/4_0_0_80x80_MiniFASNetV1SE.onnx',
    sha256: 'a25886a85cdcfa2c4ea23edb71de35f250c17827b4cadd253a972b28c80fdf1e',
  },
];

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function ensureRenderPadModels({
  destDir = LOCAL_MODELS_DIR,
  models = RENDER_PAD_MODELS,
  fetchImpl = fetch,
} = {}) {
  await fs.mkdir(destDir, { recursive: true });
  const results = [];

  for (const item of models) {
    const destPath = path.join(destDir, item.filename);
    try {
      const existing = await fs.readFile(destPath).catch(() => null);
      if (existing && sha256Buffer(existing) === item.sha256) {
        results.push({ filename: item.filename, status: 'cached' });
        continue;
      }

      let lastErr = null;
      let downloaded = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetchImpl(item.url, { signal: AbortSignal.timeout(20000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          const actualHash = sha256Buffer(buf);
          if (actualHash !== item.sha256) {
            throw new Error(`SHA-256 mismatch (got ${actualHash})`);
          }
          downloaded = buf;
          break;
        } catch (err) {
          lastErr = err;
        }
      }

      if (!downloaded) {
        console.warn(`[fetch:pad] Skipped ${item.filename} (${lastErr?.message || 'download failed'})`);
        results.push({ filename: item.filename, status: 'failed', error: lastErr?.message });
        continue;
      }

      await fs.writeFile(destPath, downloaded);
      results.push({ filename: item.filename, status: 'downloaded', bytes: downloaded.length });
    } catch (err) {
      console.warn(`[fetch:pad] Error handling ${item.filename}: ${err.message}`);
      results.push({ filename: item.filename, status: 'failed', error: err.message });
    }
  }

  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const out = await ensureRenderPadModels();
  console.log('[fetch:pad]', JSON.stringify(out));
}
