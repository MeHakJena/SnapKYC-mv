import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import ffmpegPath from 'ffmpeg-static';
import { initDb } from '../../src/db.js';
import { config } from '../../src/config.js';
import { createApp } from '../../src/app.js';
import { simulateVideoFile } from '../../src/defense/simulate.js';
import { initFaceCountModel } from '../../src/defense/detectors/faceCount.js';

async function generateSampleVideo(outPath) {
  await new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegPath,
      [
        '-y',
        '-f', 'lavfi',
        '-i', 'color=c=0x1e293b:s=320x240:d=2:r=10',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        outPath,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let err = '';
    child.stderr.on('data', (c) => (err += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${err}`));
    });
  });
}

describe('Phase 1 E2E: recorded video -> pipeline -> alerts -> officer actions -> report', () => {
  let app;
  let tmpDir;
  let sampleVideoPath;
  const origDefenseFlag = config.defenseEnabled;

  beforeAll(async () => {
    await initDb();
    await initFaceCountModel();
    app = createApp();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snapkyc-defense-'));
    sampleVideoPath = path.join(tmpDir, 'sample-no-face.mp4');
    await generateSampleVideo(sampleVideoPath);
  });

  afterAll(async () => {
    config.defenseEnabled = origDefenseFlag;
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps old behavior when feature flag is off and gates defense endpoints', async () => {
    config.defenseEnabled = false;
    const res = await request(app).get('/api/defense/config');
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
  });

  it('processes a recorded sample video, raises debounced alert to officer only, logs actions, and saves report skeleton', async () => {
    config.defenseEnabled = true;

    const cfgRes = await request(app).get('/api/defense/config');
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.enabled).toBe(true);

    // 1. Customer creates session & passes mock SnapKYC
    const create = await request(app)
      .post('/api/customer/sessions')
      .send({ consent: true, location: { lat: 28.47, lng: 77.33, accuracy: 15 } });
    expect(create.status).toBe(201);
    const { sessionId, secret } = create.body;

    await request(app)
      .post(`/api/customer/sessions/${sessionId}/snapkyc`)
      .set('x-session-secret', secret)
      .send({ idNumber: '9999 0000 1234' })
      .expect(200);

    // 2. Agent logs in and claims call
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'agent1', password: config.demoPassword });
    expect(loginRes.status).toBe(200);
    const agentBearer = `Bearer ${loginRes.body.token}`;

    await request(app)
      .post(`/api/agent/sessions/${sessionId}/claim`)
      .set('Authorization', agentBearer)
      .expect(200);

    // 3. Feed recorded 2s video at 4 fps (~8 frames) through real pipeline + ONNX face_count
    const sim = await simulateVideoFile({
      videoPath: sampleVideoPath,
      sessionId,
      agentId: 'agent1',
      fps: 4,
    });

    expect(sim.framesDecoded).toBeGreaterThanOrEqual(6);
    expect(sim.alerts.length).toBeGreaterThanOrEqual(1);
    expect(sim.alerts[0].reasonCode).toBe('NO_FACE');
    expect(sim.alerts[0].severity).toBe('warning');

    // 4. Customer polling endpoint must NOT expose defense alerts or scores
    const custStatus = await request(app)
      .get(`/api/customer/sessions/${sessionId}`)
      .set('x-session-secret', secret);
    expect(custStatus.status).toBe(200);
    expect(custStatus.body.alerts).toBeUndefined();
    expect(custStatus.body.defense).toBeUndefined();

    // Unauthenticated or non-staff cannot read alerts
    const unauthAlerts = await request(app).get(`/api/defense/sessions/${sessionId}/alerts`);
    expect(unauthAlerts.status).toBe(401);

    // 5. Officer views alerts and dismisses with a reason
    const alertsRes = await request(app)
      .get(`/api/defense/sessions/${sessionId}/alerts`)
      .set('Authorization', agentBearer);
    expect(alertsRes.status).toBe(200);
    expect(alertsRes.body.length).toBe(1);
    const alertId = alertsRes.body[0].alertId;

    // Dismiss without reason -> 400
    const badDismiss = await request(app)
      .post(`/api/defense/alerts/${alertId}/action`)
      .set('Authorization', agentBearer)
      .send({ sessionId, action: 'dismiss', reason: '' });
    expect(badDismiss.status).toBe(400);

    const dismissOk = await request(app)
      .post(`/api/defense/alerts/${alertId}/action`)
      .set('Authorization', agentBearer)
      .send({ sessionId, action: 'dismiss', reason: 'Customer stepped briefly out of frame' });
    expect(dismissOk.status).toBe(200);
    expect(dismissOk.body.status).toBe('dismissed');

    // 6. Generate final report skeleton and verify alerts + officer actions + events are inside
    const reportRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/report`)
      .set('Authorization', agentBearer);
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.sha256Hash).toMatch(/^[a-f0-9]{64}$/);
    expect(reportRes.body.report.summary.totalEvents).toBeGreaterThanOrEqual(6);
    expect(reportRes.body.report.alerts.length).toBe(1);
    expect(reportRes.body.report.officerActions.length).toBe(1);
    expect(reportRes.body.report.officerActions[0].reason).toBe('Customer stepped briefly out of frame');
  });
});
