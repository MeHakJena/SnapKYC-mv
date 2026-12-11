import { describe, it, expect, beforeAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initDb, query } from '../../src/db.js';
import { DetectorRegistry } from '../../src/defense/registry.js';
import { createSessionPipeline } from '../../src/defense/pipeline.js';
import { createDefenseStore } from '../../src/defense/store.js';
import { createDeepfakeLiveEffB4Detector, createDeepfakePostCallEffB4Detector } from '../../src/defense/detectors/deepfakeEffB4.js';
import {
  createDeepfakeFreqArtifactsDetector,
  createDeepfakeIdentityDriftDetector,
  createDeepfakeRppgDetector,
} from '../../src/defense/detectors/deepfakePostCall.js';
import { simulateVideoFile } from '../../src/defense/simulate.js';

function makeSmoothFrame(width = 120, height = 90) {
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const v = 130 + Math.round(12 * Math.sin(x / 16) * Math.cos(y / 14));
      rgb[i] = v;
      rgb[i + 1] = v - 10;
      rgb[i + 2] = v - 20;
    }
  }
  return { rgb, width, height, box: { x1: 0.25, y1: 0.2, x2: 0.75, y2: 0.8 } };
}

function makeArtifactFrame(width = 120, height = 90) {
  const { rgb, box } = makeSmoothFrame(width, height);
  const x1 = Math.floor(box.x1 * width);
  const x2 = Math.ceil(box.x2 * width);
  const y1 = Math.floor(box.y1 * height);
  const y2 = Math.ceil(box.y2 * height);

  // Inject strong GAN-like 2x2 checkerboard upsampling noise inside the face ROI
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const i = (y * width + x) * 3;
      const delta = (x + y) % 2 === 0 ? 48 : -48;
      rgb[i] = Math.max(0, Math.min(255, rgb[i] + delta));
      rgb[i + 1] = Math.max(0, Math.min(255, rgb[i + 1] + delta));
      rgb[i + 2] = Math.max(0, Math.min(255, rgb[i + 2] + delta));
    }
  }
  return { rgb, width, height, box };
}

function makeRppgFrames({ coherent = true, count = 10, width = 100, height = 80 }) {
  const frames = [];
  const box = { x1: 0.2, y1: 0.2, x2: 0.8, y2: 0.8 };
  for (let t = 0; t < count; t++) {
    const rgb = Buffer.alloc(width * height * 3);
    const pulseLeft = Math.sin((t * Math.PI) / 3) * 14;
    const pulseRight = coherent ? pulseLeft : -pulseLeft; // anti-correlated on incoherent deepfake

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 3;
        const isLeft = x < width * 0.5;
        const p = isLeft ? pulseLeft : pulseRight;
        rgb[i] = 140;
        rgb[i + 1] = Math.max(0, Math.min(255, Math.round(115 + p)));
        rgb[i + 2] = 95;
      }
    }
    frames.push({ rgb, width, height, box, timestampMs: t * 300 });
  }
  return frames;
}

describe('Phase 5 unit tests — EfficientNet-B4 live & post-call deepfake suite', () => {
  beforeAll(async () => {
    await initDb();
  });

  it('deepfake_live_effb4 marks missing weights as not_evaluated STUB and debounces live alerts (3-of-5)', async () => {
    let calls = 0;
    const liveDet = createDeepfakeLiveEffB4Detector({
      inferenceFn: async () => {
        calls++;
        return calls >= 2 && calls <= 4 ? 0.92 : 0.05;
      },
    });
    expect(liveDet.name).toBe('deepfake_live_effb4');

    const defaultStub = createDeepfakeLiveEffB4Detector({ modelPath: '/nonexistent/effb4.onnx' });
    const res = await defaultStub.analyze(
      { sessionId: 'df-stub' },
      { kind: 'frame', ...makeSmoothFrame(), timestampMs: 100 }
    );
    expect(res.passed).toBe(true);
    expect(res.evidence.stub).toBe(true);
    expect(res.evidence.status).toBe('not_evaluated');

    // Run through pipeline debounce: 3 hits raise 1 alert
    const reg = new DetectorRegistry();
    reg.register(liveDet);
    const sid = 'df-debounce-1';
    await query(
      `INSERT INTO sessions (id, customer_secret_hash, status, kyc_name, agent_id, defense_enabled, created_at, updated_at)
       VALUES ($1, 'h', 'in_call', 'Sim', 'agent1', TRUE, NOW(), NOW()) ON CONFLICT (id) DO NOTHING`,
      [sid]
    );
    const alerts = [];
    const pipe = createSessionPipeline({
      sessionId: sid,
      registry: reg,
      store: createDefenseStore(),
      onAlert: (a) => alerts.push(a),
      config: { sampleFps: 1000, workerQueueMaxSize: 5, debounce: { windowSize: 5, requiredHits: 3, dedupWindowMs: 30000 } },
    });

    const f = makeSmoothFrame();
    for (let i = 0; i < 5; i++) {
      pipe.pushFrame({ rgb: f.rgb, width: f.width, height: f.height, timestampMs: i * 100 });
      await pipe.flush();
    }
    expect(alerts.length).toBe(1);
    expect(alerts[0].reasonCode).toBe('DEEPFAKE_LIVE_DETECTED');
    pipe.close();
  });

  it('deepfake_postcall_effb4 aggregates frame scores and falls back cleanly when weights missing', async () => {
    const stub = createDeepfakePostCallEffB4Detector({ modelPath: '/nonexistent/effb4.onnx' });
    expect(stub.name).toBe('deepfake_postcall_effb4');
    const stubOut = await stub.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: [makeSmoothFrame()] }, timestampMs: 0 }
    );
    expect(stubOut.passed).toBe(true);
    expect(stubOut.evidence.stub).toBe(true);
    expect(stubOut.evidence.status).toBe('not_evaluated');

    const custom = createDeepfakePostCallEffB4Detector({ inferenceFn: async () => 0.85 });
    const flagOut = await custom.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: [makeSmoothFrame(), makeSmoothFrame()] }, timestampMs: 0 }
    );
    expect(flagOut.passed).toBe(false);
    expect(flagOut.reasonCode).toBe('DEEPFAKE_POSTCALL_DETECTED');
  });

  it('deepfake_freq_artifacts detects GAN checkerboard noise while passing smooth faces', async () => {
    const det = createDeepfakeFreqArtifactsDetector();
    const clean = await det.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: [makeSmoothFrame(), makeSmoothFrame()] }, timestampMs: 0 }
    );
    expect(clean.passed).toBe(true);
    expect(clean.reasonCode).toBe('DEEPFAKE_FREQ_CLEAR');

    const bad = await det.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: [makeArtifactFrame(), makeArtifactFrame()] }, timestampMs: 0 }
    );
    expect(bad.passed).toBe(false);
    expect(bad.reasonCode).toBe('DEEPFAKE_FREQ_ARTIFACTS');
  });

  it('deepfake_identity_drift flags unstable embedding flicker and passes stable embeddings', async () => {
    const det = createDeepfakeIdentityDriftDetector();
    const embA = new Array(512).fill(0);
    embA[0] = 1;
    const embB = new Array(512).fill(0);
    embB[7] = 1;

    const stable = await det.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: [{ embedding: embA }, { embedding: embA }, { embedding: embA }] }, timestampMs: 0 }
    );
    expect(stable.passed).toBe(true);
    expect(stable.reasonCode).toBe('TEMPORAL_ID_STABLE');

    const drifted = await det.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: [{ embedding: embA }, { embedding: embB }, { embedding: embA }] }, timestampMs: 0 }
    );
    expect(drifted.passed).toBe(false);
    expect(drifted.severity).toBe('critical');
    expect(drifted.reasonCode).toBe('TEMPORAL_ID_DRIFT');
  });

  it('deepfake_rppg_coherence passes coherent bilateral cheek pulse and flags incoherent synthetic pulse', async () => {
    const det = createDeepfakeRppgDetector();
    const good = await det.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: makeRppgFrames({ coherent: true }) }, timestampMs: 0 }
    );
    expect(good.passed).toBe(true);
    expect(good.reasonCode).toBe('RPPG_COHERENT');

    const fake = await det.analyze(
      { sessionId: 's' },
      { kind: 'frame_sequence', data: { frames: makeRppgFrames({ coherent: false }) }, timestampMs: 0 }
    );
    expect(fake.passed).toBe(false);
    expect(fake.reasonCode).toBe('RPPG_INCOHERENT');
  });
});

describe('Phase 5 E2E red-team simulation (simulateVideoFile + firedDetectors report)', () => {
  it('feeds a synthetic deepfake-artifact video file through simulateVideoFile and outputs firedDetectors', async () => {
    await initDb();
    const ffmpegMod = await import('ffmpeg-static');
    const ffmpegBin = ffmpegMod.default || 'ffmpeg';
    const tmpMp4 = path.join(os.tmpdir(), `redteam-df-${Date.now()}.mp4`);

    // Create 1.5s video with checkerboard frequency artifacts (triggers post-call deepfake_freq_artifacts + live detectors)
    const frame = makeArtifactFrame(320, 240);
    const rawStream = Buffer.concat(Array.from({ length: 15 }, () => frame.rgb));

    await new Promise((resolve, reject) => {
      const ff = spawn(ffmpegBin, [
        '-y',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        '-s', '320x240',
        '-r', '10',
        '-i', 'pipe:0',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        tmpMp4,
      ]);
      ff.stdin.write(rawStream);
      ff.stdin.end();
      ff.on('error', reject);
      ff.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`ffmpeg synth exited ${c}`))));
    });

    try {
      const sessionId = 'sim-redteam-df';
      await query(
        `INSERT INTO sessions (id, customer_secret_hash, status, kyc_name, agent_id, defense_enabled, created_at, updated_at)
         VALUES ($1, 'h', 'in_call', 'RedTeam Sim', 'agent1', TRUE, NOW(), NOW()) ON CONFLICT (id) DO NOTHING`,
        [sessionId]
      );

      const simRes = await simulateVideoFile({ videoPath: tmpMp4, sessionId, fps: 4 });
      expect(simRes.framesDecoded).toBeGreaterThanOrEqual(4);
      expect(Array.isArray(simRes.firedDetectors)).toBe(true);
      expect(simRes.firedDetectors.length).toBeGreaterThan(0);
      expect(Array.isArray(simRes.postCallAnalysis)).toBe(true);
      expect(simRes.postCallAnalysis.length).toBeGreaterThanOrEqual(4);
      expect(simRes.report?.report?.schemaVersion).toMatch(/^1\.0\.0/);
    } finally {
      await fs.unlink(tmpMp4).catch(() => {});
    }
  }, 15000);
});
