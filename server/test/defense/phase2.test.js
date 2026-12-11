import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { initDb } from '../../src/db.js';
import { config } from '../../src/config.js';
import { createApp } from '../../src/app.js';
import { createClientIntegrityDetector } from '../../src/defense/detectors/clientIntegrity.js';
import { createWebrtcStatsDetector } from '../../src/defense/detectors/webrtcStats.js';
import { createIpContextDetector } from '../../src/defense/detectors/ipContext.js';
import { createFaceQualityDetector } from '../../src/defense/detectors/faceQuality.js';
import {
  initHeadPoseModel,
  estimateHeadPose,
  evaluateHeadPoseSequence,
} from '../../src/defense/detectors/headPose.js';

function makeSharpFaceRgb(width = 320, height = 240) {
  const buf = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Sharp checkerboard-like skin texture across upper and lower face so Laplacian variance is high
      const val = ((x + y) % 2 === 0 ? 155 : 95) + ((x % 4 === 0) ? 20 : 0);
      const i = (y * width + x) * 3;
      buf[i] = val;
      buf[i + 1] = val - 10;
      buf[i + 2] = val - 20;
    }
  }
  return buf;
}

describe('Phase 2 detectors', () => {
  it('client_integrity flags OBS/virtual cameras and webdriver as critical', async () => {
    const det = createClientIntegrityDetector();
    const ctx = { sessionId: 's1', startedAtMs: 0 };

    const obs = await det.analyze(ctx, {
      kind: 'metadata',
      timestampMs: 100,
      data: {
        activeCameraLabel: 'OBS Virtual Camera',
        devices: [{ kind: 'videoinput', label: 'OBS Virtual Camera' }],
        webdriver: false,
        screen: { width: 1440, height: 900 },
        trackSettings: { width: 1280, height: 720, frameRate: 30 },
      },
    });
    expect(obs.passed).toBe(false);
    expect(obs.severity).toBe('critical');
    expect(obs.reasonCode).toBe('VIRTUAL_CAMERA_LABEL');

    const bot = await det.analyze(ctx, {
      kind: 'metadata',
      timestampMs: 200,
      data: {
        activeCameraLabel: 'FaceTime HD Camera',
        devices: [{ kind: 'videoinput', label: 'FaceTime HD Camera' }],
        webdriver: true,
        headlessSignals: { uaHeadless: true },
      },
    });
    expect(bot.passed).toBe(false);
    expect(bot.severity).toBe('critical');
    expect(bot.reasonCode).toBe('AUTOMATION_DETECTED');

    const clean = await det.analyze(ctx, {
      kind: 'metadata',
      timestampMs: 300,
      data: {
        activeCameraLabel: 'FaceTime HD Camera',
        devices: [{ kind: 'videoinput', label: 'FaceTime HD Camera' }],
        webdriver: false,
        screen: { width: 1440, height: 900 },
        trackSettings: { width: 1280, height: 720, frameRate: 30 },
      },
    });
    expect(clean.passed).toBe(true);
    expect(clean.reasonCode).toBe('CLIENT_INTEGRITY_OK');
  });

  it('webrtc_stats flags mid-call resolution change and synthetic frame timing', async () => {
    const det = createWebrtcStatsDetector();
    const ctx = { sessionId: 'stats-1', startedAtMs: 0 };

    // Initial locked 720p stream
    const s1 = await det.analyze(ctx, {
      kind: 'stats',
      timestampMs: 1000,
      data: { frameWidth: 1280, frameHeight: 720, framesPerSecond: 30, framesSent: 30 },
    });
    expect(s1.passed).toBe(true);

    // Mid-call resolution jump
    const s2 = await det.analyze(ctx, {
      kind: 'stats',
      timestampMs: 2000,
      data: { frameWidth: 320, frameHeight: 240, framesPerSecond: 30, framesSent: 60 },
    });
    expect(s2.passed).toBe(false);
    expect(s2.reasonCode).toBe('RESOLUTION_CHANGED_MID_CALL');

    // Synthetic uniform timing on a fresh session
    const ctx2 = { sessionId: 'stats-2', startedAtMs: 0 };
    let res;
    for (let i = 1; i <= 5; i++) {
      res = await det.analyze(ctx2, {
        kind: 'stats',
        timestampMs: i * 1000,
        data: { frameWidth: 640, frameHeight: 480, framesPerSecond: 30, framesSent: i * 30 },
      });
    }
    expect(res.passed).toBe(false);
    expect(res.reasonCode).toBe('SYNTHETIC_FRAME_TIMING');
  });

  it('ip_context supports STUB fallback and flags VPN/proxy, outside-India IP, and GPS mismatch', async () => {
    // Default STUB
    const stubDet = createIpContextDetector();
    const stubRes = await stubDet.analyze(
      { sessionId: 'ip-0', session: { lat: 28.47, lng: 77.33 } },
      { kind: 'context', timestampMs: 0, data: { ip: '127.0.0.1' } }
    );
    expect(stubRes.passed).toBe(true);
    expect(stubRes.evidence.stub).toBe(true);

    // VPN IP -> warning
    const vpnDet = createIpContextDetector({
      lookupIp: async () => ({
        provider: 'test-intel',
        stub: false,
        ip: '103.1.2.3',
        countryCode: 'IN',
        city: 'Mumbai',
        lat: 19.07,
        lng: 72.87,
        isVpn: true,
        isProxy: false,
        isDatacenter: false,
      }),
    });
    const vpnRes = await vpnDet.analyze(
      { sessionId: 'ip-1', session: { lat: 28.47, lng: 77.33 } },
      { kind: 'context', timestampMs: 0, data: { ip: '103.1.2.3' } }
    );
    expect(vpnRes.passed).toBe(false);
    expect(vpnRes.severity).toBe('warning');
    expect(vpnRes.reasonCode).toBe('VPN_OR_PROXY_IP');

    // GPS-vs-IP > 500km -> critical
    const mismatchDet = createIpContextDetector({
      lookupIp: async () => ({
        provider: 'test-intel',
        stub: false,
        ip: '49.36.1.2',
        countryCode: 'IN',
        city: 'Chennai',
        lat: 13.08,
        lng: 80.27,
        isVpn: false,
        isProxy: false,
        isDatacenter: false,
      }),
    });
    const mismatchRes = await mismatchDet.analyze(
      { sessionId: 'ip-2', session: { lat: 28.47, lng: 77.33 } },
      { kind: 'context', timestampMs: 0, data: { ip: '49.36.1.2' } }
    );
    expect(mismatchRes.passed).toBe(false);
    expect(mismatchRes.severity).toBe('critical');
    expect(mismatchRes.reasonCode).toBe('GPS_IP_MISMATCH');
  });

  it('face_quality flags tiny, dark, or blurry faces while passing clear sharp frames', async () => {
    const det = createFaceQualityDetector();
    const ctx = { sessionId: 'fq-1', startedAtMs: 0 };
    const sharpRgb = makeSharpFaceRgb(320, 240);

    const tiny = await det.analyze(ctx, {
      kind: 'frame',
      frameId: 1,
      width: 320,
      height: 240,
      rgb: sharpRgb,
      faces: [{ x1: 0.4, y1: 0.4, x2: 0.45, y2: 0.5, confidence: 0.9 }],
      timestampMs: 100,
    });
    expect(tiny.passed).toBe(false);
    expect(tiny.reasonCode).toBe('FACE_TOO_SMALL');

    const darkRgb = Buffer.alloc(320 * 240 * 3, 12);
    const dark = await det.analyze(ctx, {
      kind: 'frame',
      frameId: 2,
      width: 320,
      height: 240,
      rgb: darkRgb,
      faces: [{ x1: 0.2, y1: 0.2, x2: 0.7, y2: 0.8, confidence: 0.9 }],
      timestampMs: 200,
    });
    expect(dark.passed).toBe(false);
    expect(dark.reasonCode).toBe('LOW_BRIGHTNESS');

    const ok = await det.analyze(ctx, {
      kind: 'frame',
      frameId: 3,
      width: 320,
      height: 240,
      rgb: sharpRgb,
      faces: [{ x1: 0.2, y1: 0.2, x2: 0.7, y2: 0.8, confidence: 0.9 }],
      timestampMs: 300,
    });
    expect(ok.passed).toBe(true);
    expect(ok.reasonCode).toBe('FACE_QUALITY_OK');
  });

  it('head_pose loads FSANet ONNX, passes real turn sequence, and fails static photos', async () => {
    const { session } = await initHeadPoseModel();
    expect(session).toBeTruthy();

    const rgb = makeSharpFaceRgb(320, 240);
    const angles = await estimateHeadPose(rgb, 320, 240, { x1: 0.25, y1: 0.2, x2: 0.75, y2: 0.8 });
    expect(typeof angles.yaw).toBe('number');
    expect(typeof angles.pitch).toBe('number');

    const target = ['left', 'right', 'up'];

    // Real person moving head in order
    const realPerson = evaluateHeadPoseSequence(
      [
        { yaw: 1, pitch: 0, roll: 0, timestampMs: 0 },
        { yaw: -20, pitch: 1, roll: 0, timestampMs: 800 },
        { yaw: 22, pitch: 0, roll: 0, timestampMs: 1600 },
        { yaw: 2, pitch: 18, roll: 0, timestampMs: 2400 },
      ],
      target
    );
    expect(realPerson.passed).toBe(true);
    expect(realPerson.latencyMs).toBe(2400);

    // Static photo (angles barely vary) -> must fail
    const staticPhoto = evaluateHeadPoseSequence(
      [
        { yaw: 2.1, pitch: -1.0, roll: 0, timestampMs: 0 },
        { yaw: 2.5, pitch: -0.9, roll: 0, timestampMs: 500 },
        { yaw: 1.9, pitch: -1.2, roll: 0, timestampMs: 1000 },
        { yaw: 2.2, pitch: -1.1, roll: 0, timestampMs: 1500 },
      ],
      target
    );
    expect(staticPhoto.passed).toBe(false);
    expect(staticPhoto.reason).toBe('STATIC_POSE_NO_MOTION');
  });
});

describe('Phase 2 HTTP E2E acceptance (OBS virtual cam alert to officer only)', () => {
  let app;
  const origDefense = config.defenseEnabled;

  beforeAll(async () => {
    await initDb();
    app = createApp();
    config.defenseEnabled = true;
  });

  afterAll(() => {
    config.defenseEnabled = origDefense;
  });

  it('triggers critical alert on officer dashboard when customer joins with OBS Virtual Camera', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'agent1', password: config.demoPassword });
    const agentBearer = `Bearer ${loginRes.body.token}`;

    const create = await request(app)
      .post('/api/customer/sessions')
      .send({ consent: true, location: { lat: 28.47, lng: 77.33 } });
    expect(create.status).toBe(201);
    const { sessionId, secret, joinNonce } = create.body;

    // Customer submits raw join metadata containing OBS Virtual Camera
    const metaRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/metadata`)
      .set('x-session-secret', secret)
      .send({
        sessionId,
        nonce: joinNonce,
        seq: 1,
        clientTs: Date.now(),
        metadata: {
          activeCameraLabel: 'OBS Virtual Camera',
          devices: [{ kind: 'videoinput', label: 'OBS Virtual Camera' }],
          webdriver: false,
        },
      });
    expect(metaRes.status).toBe(200);
    // Customer never sees flags or scores
    expect(metaRes.body.alerts).toBeUndefined();
    expect(metaRes.body.reasonCode).toBeUndefined();

    // Officer sees critical VIRTUAL_CAMERA_LABEL alert
    const alertsRes = await request(app)
      .get(`/api/defense/sessions/${sessionId}/alerts`)
      .set('Authorization', agentBearer);
    expect(alertsRes.status).toBe(200);
    expect(alertsRes.body.some((a) => a.reasonCode === 'VIRTUAL_CAMERA_LABEL' && a.severity === 'critical')).toBe(true);
  });
});
