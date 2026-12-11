// Decodes a local video file at 3-4 fps using ffmpeg (devDependency ffmpeg-static
// or system ffmpeg) and feeds frames through the defense pipeline without WebRTC.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { defenseConfig } from '../../config/defense.config.js';
import { createSessionPipeline } from './pipeline.js';
import { getDefenseRegistry, getDefenseStore } from './manager.js';

async function resolveFfmpegPath() {
  try {
    const mod = await import('ffmpeg-static');
    if (mod?.default) return mod.default;
  } catch {}
  return 'ffmpeg';
}

export async function hasFfmpegBinary() {
  const bin = await resolveFfmpegPath();
  if (bin !== 'ffmpeg') return true;
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

/**
 * Decode up to maxFrames downscaled RGB24 frames from a video file using ffmpeg.
 */
export async function decodeVideoFramesWithFfmpeg(
  videoPath,
  {
    fps = defenseConfig.sampleFps,
    width = defenseConfig.frameMaxWidth,
    height = defenseConfig.frameMaxHeight,
    maxFrames = defenseConfig.maxPostCallFrames || 24,
  } = {}
) {
  const ffmpegBin = await resolveFfmpegPath();
  const frameByteLength = width * height * 3;
  const frameStepMs = Math.round(1000 / fps);
  const frames = [];

  await new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-i', videoPath,
      '-vf', `fps=${fps},scale=${width}:${height}`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ];
    const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let pending = Buffer.alloc(0);
    let stderr = '';

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.stdout.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= frameByteLength) {
        const rgb = pending.subarray(0, frameByteLength);
        pending = pending.subarray(frameByteLength);
        if (frames.length < maxFrames) {
          frames.push({
            rgb: Buffer.from(rgb),
            width,
            height,
            box: null,
            timestampMs: frames.length * frameStepMs,
          });
        }
      }
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
      resolve();
    });
  });

  return frames;
}

/**
 * Run a local video file through the live frame defense pipeline and return alerts + JSON report.
 */
export async function simulateVideoFile({
  videoPath,
  sessionId,
  agentId = 'agent1',
  registry = getDefenseRegistry(),
  store = getDefenseStore(),
  baseUrl = '',
  fps = defenseConfig.sampleFps,
  width = defenseConfig.frameMaxWidth,
  height = defenseConfig.frameMaxHeight,
}) {
  await fs.access(videoPath);
  const ffmpegBin = await resolveFfmpegPath();

  const alerts = [];
  const pipeline = createSessionPipeline({
    sessionId,
    agentId,
    registry,
    store,
    baseUrl,
    startedAtMs: 0,
    config: { ...defenseConfig, sampleFps: fps },
    onAlert: (alert) => alerts.push(alert),
  });

  const frameByteLength = width * height * 3;
  const frameStepMs = Math.round(1000 / fps);
  let framesDecoded = 0;

  await new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-i', videoPath,
      '-vf', `fps=${fps},scale=${width}:${height}`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ];
    const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let pending = Buffer.alloc(0);
    let stderr = '';
    let chain = Promise.resolve();

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.stdout.on('data', (chunk) => {
      chain = chain.then(async () => {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length < frameByteLength) return;

        child.stdout.pause();
        try {
          while (pending.length >= frameByteLength) {
            const rgb = pending.subarray(0, frameByteLength);
            pending = pending.subarray(frameByteLength);
            const timestampMs = framesDecoded * frameStepMs;
            framesDecoded += 1;
            pipeline.pushFrame({ rgb: Buffer.from(rgb), width, height, timestampMs });
            await pipeline.flush();
          }
        } finally {
          child.stdout.resume();
        }
      });
    });

    child.on('error', reject);
    child.on('close', async (code) => {
      try {
        await chain;
        if (code !== 0) {
          return reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
        }
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });

  const report = await pipeline.finalize();
  const checkTable = report?.report?.explainability?.checkTable || [];
  const detectorScores = checkTable.map((row) => ({
    detector: row.detector,
    layer: row.layer,
    mode: row.mode,
    status: row.status || (row.passed ? 'passed' : 'failed'),
    score: row.score,
    reasonCode: row.reasonCode,
  }));
  return {
    sessionId,
    framesDecoded,
    alerts,
    detectorScores,
    firedDetectors: report?.report?.firedDetectors || [],
    postCallAnalysis: report?.report?.postCallAnalysis || [],
    report,
  };
}
