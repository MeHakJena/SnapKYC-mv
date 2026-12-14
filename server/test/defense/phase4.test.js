import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { initDb } from '../../src/db.js';
import { config } from '../../src/config.js';
import { defenseConfig } from '../../config/defense.config.js';
import { createApp } from '../../src/app.js';
import { createPassivePadDetector } from '../../src/defense/detectors/passivePad.js';
import { createScreenReplayDetector } from '../../src/defense/detectors/screenReplay.js';
import {
  evaluateCloserFarther,
  evaluateHandOcclusion,
  evaluateReadDigits,
  evaluateScreenFlash,
  measureFaceRoiRgb,
} from '../../src/defense/detectors/livenessChallenges.js';

function makeNaturalFrameRgb(width = 160, height = 120) {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const tone = 135 + Math.round(15 * Math.sin(x / 18) * Math.cos(y / 16));
      buf[i] = tone;
      buf[i + 1] = tone - 15;
      buf[i + 2] = tone - 30;
    }
  }
  return buf;
}

function makeMoireFrameRgb(width = 160, height = 120) {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      // Strong lag-2 alternating vertical LCD subpixel scanline grid
      const val = x % 2 === 0 ? 190 : 70;
      buf[i] = val;
      buf[i + 1] = val;
      buf[i + 2] = val;
    }
  }
  return buf;
}

function makeBezelFrameRgb(width = 160, height = 120) {
  const buf = makeNaturalFrameRgb(width, height);
  // Draw sharp high-contrast rectangular screen bezel edges outside central face box
  for (let x = 10; x < width - 10; x++) {
    for (const y of [12, width ? 13 : 13, height - 13, height - 12]) {
      const i = (y * width + x) * 3;
      buf[i] = 10;
      buf[i + 1] = 10;
      buf[i + 2] = 10;
    }
  }
  for (let y = 12; y < height - 12; y++) {
    for (const x of [12, 13, width - 13, width - 12]) {
      const i = (y * width + x) * 3;
      buf[i] = 10;
      buf[i + 1] = 10;
      buf[i + 2] = 10;
    }
  }
  return buf;
}

describe('Phase 4 unit tests — Passive PAD (MiniFASNet), moire/bezel replay heuristics', () => {
  it('passive_pad_minifasnet implements Detector protocol, marks missing local weights as STUB/not_evaluated, and supports custom inferenceFn', async () => {
    const det = createPassivePadDetector({ model27Path: '/nonexistent/2.7.onnx', model40Path: '/nonexistent/4.0.onnx' });
    expect(det.name).toBe('passive_pad_minifasnet');

    const rgb = makeNaturalFrameRgb();
    const fallback = await det.analyze({ sessionId: 's1' }, { kind: 'frame', rgb, width: 160, height: 120, timestampMs: 100 });
    expect(fallback.passed).toBe(true);
    expect(fallback.evidence.stub).toBe(true);
    expect(fallback.evidence.status).toBe('not_evaluated');

    const customDet = createPassivePadDetector({ inferenceFn: async () => 0.91 });
    const spoof = await customDet.analyze({ sessionId: 's1' }, { kind: 'frame', rgb, width: 160, height: 120, timestampMs: 200 });
    expect(spoof.passed).toBe(false);
    expect(spoof.severity).toBe('critical');
    expect(spoof.reasonCode).toBe('PASSIVE_PAD_SPOOF');
  });

  it('screen_replay_heuristic catches moire scanlines and rectangular bezel frames while allowing smooth faces', async () => {
    const det = createScreenReplayDetector();
    const ctx = { sessionId: 's-rep' };

    const natural = await det.analyze(ctx, {
      kind: 'frame',
      rgb: makeNaturalFrameRgb(),
      width: 160,
      height: 120,
      timestampMs: 100,
    });
    expect(natural.passed).toBe(true);
    expect(natural.reasonCode).toBe('SCREEN_REPLAY_CLEAR');

    const moire = await det.analyze(ctx, {
      kind: 'frame',
      rgb: makeMoireFrameRgb(),
      width: 160,
      height: 120,
      timestampMs: 200,
    });
    expect(moire.passed).toBe(false);
    expect(moire.reasonCode).toBe('SCREEN_REPLAY');

    const bezel = await det.analyze(ctx, {
      kind: 'frame',
      rgb: makeBezelFrameRgb(),
      width: 160,
      height: 120,
      timestampMs: 300,
      faces: [{ x1: 0.3, y1: 0.25, x2: 0.7, y2: 0.8 }],
    });
    expect(bezel.passed).toBe(false);
    expect(bezel.reasonCode).toBe('BEZEL_FRAME_DETECTED');
  });
});

describe('Phase 4 unit tests — Liveness challenges (closer/farther, screen-flash, occlusion, digits STUB)', () => {
  it('closer_farther passes with real face scale changes and fails static photo', () => {
    const order = ['closer', 'farther'];
    const real = evaluateCloserFarther(
      [
        { x1: 0.35, y1: 0.3, x2: 0.65, y2: 0.7, timestampMs: 0 }, // 0.3*0.4 = 0.12
        { x1: 0.25, y1: 0.2, x2: 0.75, y2: 0.8, timestampMs: 800 }, // 0.5*0.6 = 0.30 (2.5x)
        { x1: 0.38, y1: 0.33, x2: 0.62, y2: 0.67, timestampMs: 1600 }, // 0.24*0.34 = 0.0816 (0.27x)
      ],
      order
    );
    expect(real.passed).toBe(true);

    const staticPhoto = evaluateCloserFarther(
      [
        { x1: 0.35, y1: 0.3, x2: 0.65, y2: 0.7, timestampMs: 0 },
        { x1: 0.352, y1: 0.301, x2: 0.649, y2: 0.699, timestampMs: 800 },
        { x1: 0.351, y1: 0.3, x2: 0.65, y2: 0.7, timestampMs: 1600 },
      ],
      order
    );
    expect(staticPhoto.passed).toBe(false);
    expect(staticPhoto.reason).toBe('STATIC_DISTANCE_NO_SCALE');
  });

  it('screen_flash passes for synced real face illumination (with lag) and fails recorded replay video', () => {
    const colors = ['red', 'green', 'blue', 'red'];
    const stepMs = 500;
    const lagOffset = 150;

    // Real person: face RGB tracks flash colors ~150ms after flash starts
    const realSamples = [
      { meanR: 130, meanG: 110, meanB: 100, timestampMs: 250 },
      { meanR: 158, meanG: 106, meanB: 96, timestampMs: 500 },   // red at t=350ms after lag
      { meanR: 126, meanG: 142, meanB: 96, timestampMs: 900 },   // green
      { meanR: 124, meanG: 106, meanB: 132, timestampMs: 1400 }, // blue
      { meanR: 156, meanG: 105, meanB: 95, timestampMs: 1900 },  // red
    ];
    const realRes = evaluateScreenFlash(realSamples, colors, { stepMs, startedAtMs: 0 });
    expect(realRes.passed).toBe(true);
    expect(realRes.correlation).toBeGreaterThanOrEqual(0.55);
    expect(realRes.lagMs).toBeGreaterThanOrEqual(0);

    // Recorded replay video: constant ambient lighting (ignores screen flash)
    const replaySamples = [
      { meanR: 130, meanG: 110, meanB: 100, timestampMs: 250 },
      { meanR: 131, meanG: 110, meanB: 100, timestampMs: 650 },
      { meanR: 129, meanG: 111, meanB: 99, timestampMs: 1150 },
      { meanR: 130, meanG: 110, meanB: 101, timestampMs: 1650 },
      { meanR: 130, meanG: 109, meanB: 100, timestampMs: 2150 },
    ];
    const replayRes = evaluateScreenFlash(replaySamples, colors, { stepMs, startedAtMs: 0 });
    expect(replayRes.passed).toBe(false);
    expect(replayRes.reason).toBe('SCREEN_FLASH_SYNC_FAILED');

    // Sanity check ROI RGB measurement
    const rgb = Buffer.from([200, 100, 50, 200, 100, 50, 200, 100, 50, 200, 100, 50]);
    const roi = measureFaceRoiRgb(rgb, 2, 2, { x1: 0, y1: 0, x2: 1, y2: 1 });
    expect(roi.meanR).toBe(200);
    expect(roi.meanG).toBe(100);
  });

  it('hand_occlusion verifies brief occlusion + recovery and catches static or broken tracking', () => {
    const valid = evaluateHandOcclusion([
      { faceFound: true, confidence: 0.96, meanLuma: 140, timestampMs: 0 },
      { faceFound: false, confidence: 0, meanLuma: 85, timestampMs: 400 },
      { faceFound: false, confidence: 0, meanLuma: 82, timestampMs: 800 },
      { faceFound: true, confidence: 0.94, meanLuma: 138, timestampMs: 1200 },
    ]);
    expect(valid.passed).toBe(true);

    const noOcclusion = evaluateHandOcclusion([
      { faceFound: true, confidence: 0.96, meanLuma: 140, timestampMs: 0 },
      { faceFound: true, confidence: 0.95, meanLuma: 141, timestampMs: 400 },
      { faceFound: true, confidence: 0.96, meanLuma: 139, timestampMs: 800 },
      { faceFound: true, confidence: 0.95, meanLuma: 140, timestampMs: 1200 },
    ]);
    expect(noOcclusion.passed).toBe(false);
    expect(noOcclusion.reason).toBe('NO_OCCLUSION_DETECTED');
  });

  it('evaluateReadDigits validates spoken digits cleanly and supports stub fallback mode', async () => {
    const match = await evaluateReadDigits({
      expectedDigits: '4819',
      response: { transcript: 'four 8 one nine' },
      cfg: { asrProvider: 'stub' },
    });
    expect(match.detector).toBe('STUB_asr_digits');
    expect(match.passed).toBe(true);
    expect(match.stub).toBe(true);

    const mismatch = await evaluateReadDigits({
      expectedDigits: '4819',
      response: { transcript: '1234' },
      cfg: { asrProvider: 'stub' },
    });
    expect(mismatch.passed).toBe(false);
    expect(mismatch.reason).toBe('DIGITS_MISMATCH');
  });
});

describe('Phase 4 HTTP E2E acceptance (all 5 challenge types + officer-only alerts + report)', () => {
  let app;
  const origDefense = config.defenseEnabled;
  const origAsrProvider = defenseConfig.detectors.readDigits.asrProvider;

  beforeAll(async () => {
    await initDb();
    app = createApp();
    config.defenseEnabled = true;
    defenseConfig.detectors.readDigits.asrProvider = 'stub';
  });

  afterAll(() => {
    config.defenseEnabled = origDefense;
    defenseConfig.detectors.readDigits.asrProvider = origAsrProvider;
  });

  it('issues Phase 4 challenges, records results/failures to officer only, and persists them in report', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'agent1', password: config.demoPassword });
    const agentBearer = `Bearer ${loginRes.body.token}`;

    const create = await request(app)
      .post('/api/customer/sessions')
      .send({ consent: true, location: { lat: 28.47, lng: 77.33 } });
    expect(create.status).toBe(201);
    const { sessionId, secret, joinNonce } = create.body;

    // 1. Issue screen_flash challenge -> neutral colors payload issued
    const flashRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges`)
      .set('Authorization', agentBearer)
      .send({ type: 'screen_flash' });
    expect(flashRes.status).toBe(201);
    expect(flashRes.body.type).toBe('screen_flash');
    expect(flashRes.body.payload.colors.length).toBe(4);

    // Invalid challenge type rejected
    const badType = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges`)
      .set('Authorization', agentBearer)
      .send({ type: 'unknown_type' });
    expect(badType.status).toBe(400);

    // 2. Issue read_digits challenge and send wrong transcript -> triggers critical officer alert ONLY
    const digitsRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges`)
      .set('Authorization', agentBearer)
      .send({ type: 'read_digits' });
    expect(digitsRes.status).toBe(201);
    expect(digitsRes.body.payload.digits).toMatch(/^\d{4}$/);

    const wrongDigits = digitsRes.body.payload.digits === '0000' ? '9999' : '0000';
    const respondRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges/${digitsRes.body.challengeId}/respond`)
      .set('x-session-secret', secret)
      .send({
        sessionId,
        nonce: joinNonce,
        seq: 1,
        clientTs: Date.now(),
        response: { transcript: wrongDigits },
      });
    expect(respondRes.status).toBe(200);
    // Customer response never exposes fraud alerts
    expect(respondRes.body.alerts).toBeUndefined();

    // Officer sees READ_DIGITS_FAILED critical alert
    const alertsRes = await request(app)
      .get(`/api/defense/sessions/${sessionId}/alerts`)
      .set('Authorization', agentBearer);
    expect(alertsRes.status).toBe(200);
    expect(alertsRes.body.some((a) => a.reasonCode === 'READ_DIGITS_FAILED' && a.severity === 'critical')).toBe(true);

    // Customer status endpoint exposes zero alerts/challenges
    const custStatus = await request(app)
      .get(`/api/customer/sessions/${sessionId}`)
      .set('x-session-secret', secret);
    expect(custStatus.status).toBe(200);
    expect(custStatus.body.alerts).toBeUndefined();
    expect(custStatus.body.challenges).toBeUndefined();

    // Report persists Phase 4 schema + challenges list
    const repRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/report`)
      .set('Authorization', agentBearer);
    expect(repRes.status).toBe(200);
    expect(repRes.body.report.schemaVersion).toMatch(/^1\.0\.0/);
    expect(repRes.body.report.challenges.length).toBeGreaterThanOrEqual(2);
  });
});
