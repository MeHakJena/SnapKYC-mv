import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { initDb, query } from '../../src/db.js';
import { config } from '../../src/config.js';
import { createApp } from '../../src/app.js';
import { createLiveKitToken } from '../../src/defense/livekitWorker.js';
import { issueChallenge } from '../../src/defense/challenges.js';

describe('Phase 1 replay protection (nonce, seq, clientTs, challenges, LiveKit token grants)', () => {
  let app;
  let agentBearer;
  const origDefense = config.defenseEnabled;
  const origLk = { ...config.livekit };

  beforeAll(async () => {
    await initDb();
    app = createApp();
    config.defenseEnabled = true;

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'agent1', password: config.demoPassword });
    expect(loginRes.status).toBe(200);
    agentBearer = `Bearer ${loginRes.body.token}`;
  });

  afterAll(() => {
    config.defenseEnabled = origDefense;
    config.livekit = origLk;
  });

  async function createInvitedAndJoin() {
    const invite = await request(app)
      .post('/api/defense/sessions')
      .set('Authorization', agentBearer);
    expect(invite.status).toBe(201);
    const { sessionId, nonce } = invite.body;
    expect(nonce).toMatch(/^[a-f0-9]{32}$/); // 128-bit hex

    const join1 = await request(app)
      .post(`/api/defense/sessions/${sessionId}/join`)
      .send({ nonce });
    expect(join1.status).toBe(200);
    expect(join1.body.secret).toBeTruthy();

    return { sessionId, nonce: join1.body.nonce, secret: join1.body.secret };
  }

  it('rejects a reused join link and an expired join link, logging REPLAY_SUSPECTED', async () => {
    const invite = await request(app)
      .post('/api/defense/sessions')
      .set('Authorization', agentBearer);
    expect(invite.status).toBe(201);
    const { sessionId, nonce } = invite.body;

    // 1st redemption succeeds
    const first = await request(app)
      .post(`/api/defense/sessions/${sessionId}/join`)
      .send({ nonce });
    expect(first.status).toBe(200);

    // 2nd redemption (reused join link) -> 409 REPLAY_SUSPECTED
    const reused = await request(app)
      .post(`/api/defense/sessions/${sessionId}/join`)
      .send({ nonce });
    expect(reused.status).toBe(409);
    expect(reused.body.reasonCode).toBe('REPLAY_SUSPECTED');

    // Expired join link -> 410 REPLAY_SUSPECTED
    const invite2 = await request(app)
      .post('/api/defense/sessions')
      .set('Authorization', agentBearer);
    await query(
      `UPDATE sessions SET join_nonce_expires_at = $2 WHERE id = $1`,
      [invite2.body.sessionId, new Date(Date.now() - 60000)]
    );
    const expired = await request(app)
      .post(`/api/defense/sessions/${invite2.body.sessionId}/join`)
      .send({ nonce: invite2.body.nonce });
    expect(expired.status).toBe(410);
    expect(expired.body.reasonCode).toBe('REPLAY_SUSPECTED');

    const alerts = await request(app)
      .get(`/api/defense/sessions/${sessionId}/alerts`)
      .set('Authorization', agentBearer);
    expect(alerts.body.some((a) => a.reasonCode === 'REPLAY_SUSPECTED' && a.severity === 'critical')).toBe(true);
  });

  it('rejects reused or non-increasing seq while accepting strictly increasing seq', async () => {
    const { sessionId, nonce, secret } = await createInvitedAndJoin();

    // seq = 1 succeeds
    const ok1 = await request(app)
      .post(`/api/defense/sessions/${sessionId}/events`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 1, clientTs: Date.now(), eventType: 'cam_ready' });
    expect(ok1.status).toBe(200);

    // Reused seq = 1 fails -> 403 REPLAY_SUSPECTED
    const replaySeq = await request(app)
      .post(`/api/defense/sessions/${sessionId}/events`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 1, clientTs: Date.now(), eventType: 'cam_ready' });
    expect(replaySeq.status).toBe(403);
    expect(replaySeq.body.reasonCode).toBe('REPLAY_SUSPECTED');

    // Lower seq = 0 fails -> 403
    const lowerSeq = await request(app)
      .post(`/api/defense/sessions/${sessionId}/events`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 0, clientTs: Date.now(), eventType: 'cam_ready' });
    expect(lowerSeq.status).toBe(403);

    // Higher seq = 2 succeeds
    const ok2 = await request(app)
      .post(`/api/defense/sessions/${sessionId}/metadata`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 2, clientTs: Date.now(), metadata: { label: 'FaceTime HD' } });
    expect(ok2.status).toBe(200);
  });

  it('rejects stale or future-skewed clientTs outside +/-30s', async () => {
    const { sessionId, nonce, secret } = await createInvitedAndJoin();

    // 45 seconds old -> rejected
    const stale = await request(app)
      .post(`/api/defense/sessions/${sessionId}/metadata`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 1, clientTs: Date.now() - 45000, metadata: {} });
    expect(stale.status).toBe(403);
    expect(stale.body.reasonCode).toBe('REPLAY_SUSPECTED');

    // 45 seconds in the future -> rejected
    const future = await request(app)
      .post(`/api/defense/sessions/${sessionId}/metadata`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 2, clientTs: Date.now() + 45000, metadata: {} });
    expect(future.status).toBe(403);
    expect(future.body.reasonCode).toBe('REPLAY_SUSPECTED');
  });

  it('rejects wrong session nonce and logs REPLAY_SUSPECTED alert for officer', async () => {
    const { sessionId, secret } = await createInvitedAndJoin();

    const wrong = await request(app)
      .post(`/api/defense/sessions/${sessionId}/events`)
      .set('x-session-secret', secret)
      .send({
        sessionId,
        nonce: '00000000000000000000000000000000',
        seq: 1,
        clientTs: Date.now(),
        eventType: 'spoofed',
      });
    expect(wrong.status).toBe(403);
    expect(wrong.body.reasonCode).toBe('REPLAY_SUSPECTED');

    const alerts = await request(app)
      .get(`/api/defense/sessions/${sessionId}/alerts`)
      .set('Authorization', agentBearer);
    expect(alerts.body.some((a) => a.reasonCode === 'REPLAY_SUSPECTED' && a.severity === 'critical')).toBe(true);
  });

  it('rejects unknown, reused, and expired challenges', async () => {
    const { sessionId, nonce, secret } = await createInvitedAndJoin();

    // 1. Unknown challengeId -> 404 REPLAY_SUSPECTED
    const unknown = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges/does-not-exist/respond`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 1, clientTs: Date.now(), response: {} });
    expect(unknown.status).toBe(404);
    expect(unknown.body.reasonCode).toBe('REPLAY_SUSPECTED');

    // 2. Officer issues a valid challenge -> first response succeeds
    const ch = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges`)
      .set('Authorization', agentBearer)
      .send({ type: 'head_pose' });
    expect(ch.status).toBe(201);
    const { challengeId } = ch.body;
    expect(ch.body.payload.directions.length).toBe(3);

    const ok = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges/${challengeId}/respond`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 2, clientTs: Date.now(), response: { completed: true } });
    expect(ok.status).toBe(200);

    // 3. Reused challengeId -> 409 REPLAY_SUSPECTED
    const reused = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges/${challengeId}/respond`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 3, clientTs: Date.now(), response: { completed: true } });
    expect(reused.status).toBe(409);
    expect(reused.body.reasonCode).toBe('REPLAY_SUSPECTED');

    // 4. Expired challengeId -> 410 REPLAY_SUSPECTED
    const expiredCh = await issueChallenge(sessionId, { type: 'head_pose', ttlMs: -5000 });
    const expiredRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/challenges/${expiredCh.challengeId}/respond`)
      .set('x-session-secret', secret)
      .send({ sessionId, nonce, seq: 4, clientTs: Date.now(), response: { completed: true } });
    expect(expiredRes.status).toBe(410);
    expect(expiredRes.body.reasonCode).toBe('REPLAY_SUSPECTED');
  });

  it('mints short-lived (<=10 min) role-bound LiveKit tokens with strict customer grants', async () => {
    config.livekit = {
      url: 'wss://example.livekit.cloud',
      apiKey: 'devkey-123456',
      apiSecret: 'super-secret-signing-key-at-least-32-chars',
    };

    const customerJwt = await createLiveKitToken({
      sessionId: 'sess-123',
      identity: 'customer:sess-123',
      name: 'Customer',
      role: 'customer',
      canPublish: true,
    });
    const decoded = jwt.decode(customerJwt);
    expect(decoded.sub).toBe('customer:sess-123');
    const ttlSec = decoded.exp - (decoded.iat || decoded.nbf);
    expect(ttlSec).toBeGreaterThan(0);
    expect(ttlSec).toBeLessThanOrEqual(600); // <= 10 min
    expect(decoded.video.room).toBe('session:sess-123');
    expect(decoded.video.canPublishData).toBe(false);
    expect(decoded.video.canUpdateOwnMetadata).toBe(false);
    expect(decoded.attributes.role).toBe('customer');
  });
});
