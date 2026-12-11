import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { initDb } from '../../src/db.js';
import { config } from '../../src/config.js';
import { createApp } from '../../src/app.js';
import { defenseConfig } from '../../config/defense.config.js';
import { encodeRgbToJpeg } from '../../src/defense/image.js';
import {
  cropNormalizedBox,
  evaluateIdBoxQuality,
  compareUploadedCropWithLiveKitFrame,
} from '../../src/defense/detectors/idCaptureGate.js';
import { createSessionPipeline } from '../../src/defense/pipeline.js';
import { DetectorRegistry } from '../../src/defense/registry.js';
import { evaluateSessionRisk } from '../../src/defense/riskEngine.js';

const BOX = defenseConfig.detectors.idCapture.box;

/** Build a blank dark RGB frame of w x h. */
function makeRgb(w, h, r = 30, g = 35, b = 42) {
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
  }
  return buf;
}

function setPixel(rgb, w, h, x, y, r, g, b) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const i = (y * w + x) * 3;
  rgb[i] = r;
  rgb[i + 1] = g;
  rgb[i + 2] = b;
}

/** Draw an asymmetric textured card strictly INSIDE the normalized box (top-left bright stripes, bottom-right dark). */
function drawSharpAsymmetricCardInBox(w = 320, h = 180, box = BOX) {
  const rgb = makeRgb(w, h, 20, 24, 30);
  const bx1 = Math.floor(box.x1 * w) + 4;
  const by1 = Math.floor(box.y1 * h) + 4;
  const bx2 = Math.ceil(box.x2 * w) - 4;
  const by2 = Math.ceil(box.y2 * h) - 4;

  // Card body with bright outer border for edgeFillRatio + interior high-frequency stripes for Laplacian variance
  for (let y = by1; y < by2; y++) {
    for (let x = bx1; x < bx2; x++) {
      const onBorder = x - bx1 < 3 || bx2 - x <= 3 || y - by1 < 3 || by2 - y <= 3;
      if (onBorder) {
        setPixel(rgb, w, h, x, y, 220, 225, 232);
      } else {
        // Asymmetric layout: left half has crisp text bars, right half darker portrait area
        const relX = (x - bx1) / (bx2 - bx1);
        const relY = (y - by1) / (by2 - by1);
        if (relX < 0.45 && (x % 4 === 0 || y % 5 === 0)) {
          setPixel(rgb, w, h, x, y, 40, 50, 95);
        } else if (relX >= 0.45 && relY < 0.6) {
          setPixel(rgb, w, h, x, y, 145, 165, 190);
        } else {
          setPixel(rgb, w, h, x, y, 185, 190, 198);
        }
      }
    }
  }
  return rgb;
}

/** Horizontally flip an RGB buffer (simulates buggy mirrored canvas capture). */
function flipHorizontalRgb(rgb, w, h) {
  const out = Buffer.alloc(rgb.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const src = (y * w + (w - 1 - x)) * 3;
      const dst = (y * w + x) * 3;
      out[dst] = rgb[src];
      out[dst + 1] = rgb[src + 1];
      out[dst + 2] = rgb[src + 2];
    }
  }
  return out;
}

describe('Guided ID Capture unit tests — box gate, blur, glare, photo-in-box, anti-tamper, pre-ID live face', () => {
  it('detects card outside vs inside box (ID_NOT_IN_FRAME when empty inside box)', async () => {
    const w = 320;
    const h = 180;
    // Place sharp stripes ONLY outside the box (left edge margin) while inside box is plain wall
    const outsideOnly = makeRgb(w, h, 110, 115, 120);
    for (let y = 10; y < h - 10; y++) {
      for (let x = 4; x < 45; x++) {
        const v = (x + y) % 2 === 0 ? 230 : 30;
        setPixel(outsideOnly, w, h, x, y, v, v, v);
      }
    }
    const outsideRes = await evaluateIdBoxQuality(outsideOnly, w, h, BOX, {
      detectFacesFn: async () => [{ x: 10, y: 10, width: 20, height: 20, confidence: 0.9 }],
    });
    expect(outsideRes.passed).toBe(false);
    expect(outsideRes.reasonCode).toBe('ID_NOT_IN_FRAME');

    // Card properly centered inside box passes
    const cardFrame = drawSharpAsymmetricCardInBox(w, h, BOX);
    const insideRes = await evaluateIdBoxQuality(cardFrame, w, h, BOX, {
      detectFacesFn: async () => [{ x: 12, y: 12, width: 32, height: 36, confidence: 0.92 }],
    });
    expect(insideRes.passed).toBe(true);
    expect(insideRes.reasonCode).toBe('ID_BOX_QUALITY_OK');
  });

  it('rejects blurry card inside box with ID_BLURRY', async () => {
    const w = 320;
    const h = 180;
    const rgb = makeRgb(w, h, 25, 25, 25);
    const bx1 = Math.floor(BOX.x1 * w);
    const by1 = Math.floor(BOX.y1 * h);
    const bx2 = Math.ceil(BOX.x2 * w);
    const by2 = Math.ceil(BOX.y2 * h);

    // Out-of-focus blurry card: 8px soft ramp around perimeter (linear ramp -> Laplacian ~0, gradient >= 14), smooth cosine shading inside
    for (let y = by1; y < by2; y++) {
      for (let x = bx1; x < bx2; x++) {
        const dx = Math.min(x - bx1, bx2 - 1 - x);
        const dy = Math.min(y - by1, by2 - 1 - y);
        const edgeDist = Math.min(dx, dy);
        const borderRamp = Math.min(1, edgeDist / 8);
        const smoothShade = 120 + Math.round(55 * Math.sin(((x - bx1) / (bx2 - bx1)) * Math.PI));
        const val = Math.round(25 + borderRamp * (smoothShade - 25));
        setPixel(rgb, w, h, x, y, val, val, val);
      }
    }

    const res = await evaluateIdBoxQuality(rgb, w, h, BOX, {
      detectFacesFn: async () => [{ x: 10, y: 10, width: 30, height: 30, confidence: 0.9 }],
    });
    expect(res.passed).toBe(false);
    expect(res.reasonCode).toBe('ID_BLURRY');
  });

  it('rejects glare inside box with ID_GLARE', async () => {
    const w = 320;
    const h = 180;
    const rgb = drawSharpAsymmetricCardInBox(w, h, BOX);
    const bx1 = Math.floor(BOX.x1 * w) + 12;
    const by1 = Math.floor(BOX.y1 * h) + 12;
    // Add big bright glare hotspot (>14% near-white >= 245) inside the box
    for (let y = by1; y < by1 + 65; y++) {
      for (let x = bx1; x < bx1 + 110; x++) {
        setPixel(rgb, w, h, x, y, 255, 255, 255);
      }
    }

    const res = await evaluateIdBoxQuality(rgb, w, h, BOX, {
      detectFacesFn: async () => [{ x: 10, y: 10, width: 30, height: 30, confidence: 0.9 }],
    });
    expect(res.passed).toBe(false);
    expect(res.reasonCode).toBe('ID_GLARE');
  });

  it('raises ID_PHOTO_NOT_FOUND when no face is in the box even if a live face exists outside the box', async () => {
    const w = 320;
    const h = 180;
    const rgb = drawSharpAsymmetricCardInBox(w, h, BOX);

    // Mock face detector: returns a face ONLY when given full frame (width >= 300), empty inside box crop!
    const strictScopedFaceDetector = async (_buf, cw, _ch) => {
      if (cw >= 300) {
        return [{ x: 5, y: 5, width: 35, height: 35, confidence: 0.95 }]; // face outside box
      }
      return []; // no portrait inside cropped box!
    };

    const res = await evaluateIdBoxQuality(rgb, w, h, BOX, {
      detectFacesFn: strictScopedFaceDetector,
    });
    expect(res.passed).toBe(false);
    expect(res.reasonCode).toBe('ID_PHOTO_NOT_FOUND');
  });

  it('matches un-mirrored upload vs LiveKit frame and catches horizontally mirrored or forged uploads (ID_IMAGE_MISMATCH)', async () => {
    const w = 320;
    const h = 180;
    const lkRgb = drawSharpAsymmetricCardInBox(w, h, BOX);
    const crop = cropNormalizedBox(lkRgb, w, h, BOX);

    // 1. Un-mirrored crop matches LiveKit server frame
    const unmirroredCmp = compareUploadedCropWithLiveKitFrame(
      crop.rgb,
      crop.width,
      crop.height,
      lkRgb,
      w,
      h,
      BOX
    );
    expect(unmirroredCmp.matched).toBe(true);

    // 2. Mirrored crop fails server comparison -> ID_IMAGE_MISMATCH
    const mirroredRgb = flipHorizontalRgb(crop.rgb, crop.width, crop.height);
    const mirroredCmp = compareUploadedCropWithLiveKitFrame(
      mirroredRgb,
      crop.width,
      crop.height,
      lkRgb,
      w,
      h,
      BOX
    );
    expect(mirroredCmp.matched).toBe(false);

    // 3. Totally different uploaded image raises critical ID_IMAGE_MISMATCH, skips OCR, and triggers riskEngine hard-fail
    const events = [];
    const alerts = [];
    const docChecks = [];
    const fakeStore = {
      async saveDefenseEvent(_sid, _layer, _mode, r) { events.push(r); },
      async createAlert(sid, layer, r) {
        const a = { alertId: `a-${alerts.length + 1}`, sessionId: sid, layer, severity: r.severity, reasonCode: r.reasonCode, status: 'open' };
        alerts.push(a);
        return a;
      },
      async saveThumbnail() { return 'thumb-k'; },
      async saveIdDocumentFile() { throw new Error('Should NOT save tampered upload as valid ID'); },
      async saveDocumentCheck(row) { docChecks.push(row); },
      async saveFaceEmbedding() {},
    };

    let ocrCalled = false;
    const registry = new DetectorRegistry();
    registry.register({
      name: 'doc_ocr',
      layer: 'document',
      mode: 'live',
      version: '1.0.0',
      async analyze() {
        ocrCalled = true;
        return { detector: 'doc_ocr', version: '1.0.0', score: 0, passed: true, severity: null, reasonCode: 'DOC_OCR_OK', message: 'ok', suggestedAction: null, evidence: {}, timestampMs: 0 };
      },
    });

    const pipeline = createSessionPipeline({
      sessionId: 'sess-mismatch',
      registry,
      store: fakeStore,
    });

    // Swapped forged card upload (inverted stripes)
    const swappedRgb = makeRgb(crop.width, crop.height, 240, 240, 240);
    for (let y = 0; y < crop.height; y++) {
      for (let x = 0; x < crop.width; x++) {
        if (x > crop.width * 0.55) setPixel(swappedRgb, crop.width, crop.height, x, y, 25, 25, 40);
      }
    }
    const swappedJpeg = encodeRgbToJpeg(swappedRgb, crop.width, crop.height, 92);

    const out = await pipeline.verifyGuidedIdUpload({
      imageBuffer: swappedJpeg,
      challengeId: 'ch-1',
      requestId: 'req-1',
      attempt: 1,
      box: BOX,
      liveKitFrame: { rgb: lkRgb, width: w, height: h },
      detectFacesFn: async () => [{ x: 10, y: 10, width: 30, height: 30, confidence: 0.9 }],
    });

    expect(out.captured).toBe(false);
    expect(out.reasonCode).toBe('ID_IMAGE_MISMATCH');
    expect(ocrCalled).toBe(false);
    expect(alerts.some((a) => a.reasonCode === 'ID_IMAGE_MISMATCH' && a.severity === 'critical')).toBe(true);
    expect(docChecks[0].checks.reasonCodes).toContain('ID_IMAGE_MISMATCH');

    // Risk engine hard-fails on ID_IMAGE_MISMATCH
    const risk = evaluateSessionRisk({
      events: [{ detector: 'id_capture_gate', layer: 'injection', score: 0.96, passed: false, severity: 'critical', reasonCode: 'ID_IMAGE_MISMATCH', timestamp_ms: 1000 }],
      alerts,
      challenges: [],
    });
    expect(risk.hardFails.some((h) => h.reasonCode === 'ID_IMAGE_MISMATCH')).toBe(true);
    expect(risk.recommendation).toBe('reject');
  });

  it('freezes pre-ID live face BEFORE Request ID and never pulls live face from inside the ID box', async () => {
    const faceCheckLog = [];
    const fakeStore = {
      async saveDefenseEvent() {},
      async createAlert() { return { alertId: 'a1' }; },
      async saveThumbnail() { return null; },
      async saveIdDocumentFile() { return 'doc-key'; },
      async saveDocumentCheck() {},
      async saveFaceEmbedding() {},
    };
    const registry = new DetectorRegistry();
    // Register face detector marking pixel marker R=211 on frame BEFORE request
    registry.register({
      name: 'face_count',
      layer: 'biometric',
      mode: 'live',
      version: '1.0.0',
      async analyze(_ctx, sample) {
        sample.faces = [{ x: 20, y: 20, width: 40, height: 40, confidence: 0.95 }];
        return { detector: 'face_count', version: '1.0.0', score: 0, passed: true, severity: null, reasonCode: 'FACE_COUNT_OK', message: '1 face', suggestedAction: null, evidence: {}, timestampMs: sample.timestampMs };
      },
    });
    registry.register({
      name: 'face_match_1to1',
      layer: 'biometric',
      mode: 'live',
      version: '1.0.0',
      async analyze(_ctx, sample) {
        if (sample.kind === 'face_pair') faceCheckLog.push(sample.data);
        return { detector: 'face_match_1to1', version: '1.0.0', score: 0, passed: true, severity: null, reasonCode: 'FACE_MATCH_OK', message: 'ok', suggestedAction: null, evidence: {}, timestampMs: 0 };
      },
    });

    const pipeline = createSessionPipeline({
      sessionId: 'sess-live-freeze',
      registry,
      store: fakeStore,
      config: { ...defenseConfig, sampleFps: 100 },
    });

    // Frame BEFORE ID request: R=211, G=120, B=90
    const preIdRgb = makeRgb(160, 90, 211, 120, 90);
    await pipeline.pushFrame({ rgb: preIdRgb, width: 160, height: 90, timestampMs: 100 });
    await pipeline.flush();

    // Officer triggers Request ID -> freezes preIdLiveFaceFrame!
    const frozen = pipeline.freezeLiveFaceForIdRequest();
    expect(frozen).not.toBeNull();
    expect(frozen.rgb[0]).toBe(211);

    // Subsequent LiveKit frame AFTER Request ID shows card with R=55 inside (and a photo face)
    const lkCardRgb = drawSharpAsymmetricCardInBox(320, 180, BOX);
    await pipeline.pushFrame({ rgb: lkCardRgb, width: 320, height: 180, timestampMs: 600 });
    await pipeline.flush();

    // Frozen live face STILL holds the pre-ID frame (R=211), NOT the post-request frame (R=20)!
    expect(pipeline.getFrozenLiveFaceFrame().rgb[0]).toBe(211);

    // Upload matching crop from lkCardRgb
    const crop = cropNormalizedBox(lkCardRgb, 320, 180, BOX);
    const cropJpeg = encodeRgbToJpeg(crop.rgb, crop.width, crop.height, 92);

    const res = await pipeline.verifyGuidedIdUpload({
      imageBuffer: cropJpeg,
      challengeId: 'ch-freeze',
      requestId: 'req-freeze',
      attempt: 1,
      box: BOX,
      liveKitFrame: { rgb: lkCardRgb, width: 320, height: 180 },
      detectFacesFn: async () => [{ x: 10, y: 10, width: 28, height: 28, confidence: 0.9 }],
    });
    expect(res.captured).toBe(true);
    expect(faceCheckLog.length).toBe(1);
    pipeline.close();
  });
});

describe('Guided ID Capture API integration tests — nonce, max 3 attempts, customer isolation, report documentChecks', () => {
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

  it('issues nonce-bound id_capture, enforces max 3 attempts, keeps reason codes hidden from customer, and persists retakes in report', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'agent1', password: config.demoPassword });
    const agentBearer = `Bearer ${loginRes.body.token}`;

    const create = await request(app)
      .post('/api/customer/sessions')
      .send({ consent: true, location: { lat: 28.47, lng: 77.33 } });
    expect(create.status).toBe(201);
    const { sessionId, secret, joinNonce } = create.body;

    // 1. Public defense config includes normalized box
    const cfgRes = await request(app).get('/api/defense/config');
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.idCapture?.box?.widthRatio).toBe(0.6);
    expect(cfgRes.body.idCapture?.maxAttempts).toBe(3);

    // 2. Officer issues Attempt 1
    const ch1 = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges`)
      .set('Authorization', agentBearer)
      .send({ type: 'id_capture', attempt: 1 });
    expect(ch1.status).toBe(201);
    expect(ch1.body.type).toBe('id_capture');
    expect(ch1.body.payload?.box?.aspectRatio).toBe(1.59);
    expect(ch1.body.payload?.requestId).toBeTruthy();

    // Attempt 4 must be rejected (max 3 attempts)
    const ch4 = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges`)
      .set('Authorization', agentBearer)
      .send({ type: 'id_capture', attempt: 4 });
    expect(ch4.status).toBe(400);

    // 3. Customer uploads un-mirrored flat crop with NO face portrait -> server returns neutral hint only, marks ID_PHOTO_NOT_FOUND for officer
    const blankCrop = makeRgb(180, 114, 175, 180, 188);
    const blankJpeg = encodeRgbToJpeg(blankCrop, 180, 114, 90);

    const up1 = await request(app)
      .post(`/api/defense/sessions/${sessionId}/id-capture/${ch1.body.challengeId}/upload`)
      .set('x-session-secret', secret)
      .field('sessionId', sessionId)
      .field('nonce', joinNonce)
      .field('seq', '1')
      .field('clientTs', String(Date.now()))
      .field('requestId', ch1.body.payload.requestId)
      .attach('file', blankJpeg, 'id_crop.jpg');

    expect(up1.status).toBe(200);
    expect(up1.body.captured).toBe(false);
    expect(up1.body.needRetake).toBe(true);
    // Customer never sees internal reason codes or fraud alerts
    expect(up1.body.reasonCode).toBeUndefined();
    expect(up1.body.reasonCodes).toBeUndefined();

    // 4. Reusing same challengeId is rejected (single-use)
    const reuseUp = await request(app)
      .post(`/api/defense/sessions/${sessionId}/id-capture/${ch1.body.challengeId}/upload`)
      .set('x-session-secret', secret)
      .field('sessionId', sessionId)
      .field('nonce', joinNonce)
      .field('seq', '2')
      .field('clientTs', String(Date.now()))
      .field('requestId', ch1.body.payload.requestId)
      .attach('file', blankJpeg, 'id_crop.jpg');
    expect(reuseUp.status).toBe(409);

    // 5. Finalize report and confirm retakeCount & guided reason codes appear in documentChecks
    const repRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/report`)
      .set('Authorization', agentBearer);
    expect(repRes.status).toBe(200);
    const docs = repRes.body.report.documentChecks;
    expect(Array.isArray(docs) && docs.length >= 1).toBe(true);
    const lastDoc = docs[docs.length - 1];
    expect(lastDoc.retakeCount).toBeGreaterThanOrEqual(1);
    expect(lastDoc.reasonCodes).toContain('ID_CAPTURE_REQUESTED');
    expect(lastDoc.reasonCodes).toContain('ID_PHOTO_NOT_FOUND');

    // Officer alerts include ID_PHOTO_NOT_FOUND
    const alertsRes = await request(app)
      .get(`/api/defense/sessions/${sessionId}/alerts`)
      .set('Authorization', agentBearer);
    expect(alertsRes.status).toBe(200);
    expect(alertsRes.body.some((a) => a.reasonCode === 'ID_PHOTO_NOT_FOUND')).toBe(true);
  });
});
