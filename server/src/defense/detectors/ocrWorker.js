// Runs Tesseract.js OCR inside an isolated Node worker_thread that exits immediately
// after recognizing the image, preventing native WASM memory bloat on Render's 512 MB RAM tier.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

if (!isMainThread) {
  (async () => {
    const { createWorker } = await import('tesseract.js');
    const worker = await createWorker('eng', 1, { cachePath: '/tmp' });
    try {
      const result = await worker.recognize(Buffer.from(workerData.imageBuffer));
      parentPort.postMessage({ ok: true, text: result?.data?.text || '' });
    } finally {
      await worker.terminate();
    }
  })().catch((err) => {
    parentPort.postMessage({ ok: false, error: err.message });
  });
}

/**
 * Run OCR on a JPEG/PNG image buffer inside an isolated Worker thread.
 * @param {Buffer} imageBuffer
 * @param {number} [timeoutMs=12000]
 * @returns {Promise<string>}
 */
export function runOcrInWorker(imageBuffer, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), {
      workerData: { imageBuffer },
    });

    const timer = setTimeout(() => {
      worker.terminate().catch(() => {});
      reject(new Error(`OCR timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    worker.on('message', (msg) => {
      clearTimeout(timer);
      if (msg?.ok) resolve(msg.text || '');
      else reject(new Error(msg?.error || 'OCR failed'));
    });

    worker.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    worker.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`OCR worker exited with code ${code}`));
    });
  });
}
