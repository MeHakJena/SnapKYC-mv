// Server-generated, single-use, expiring challenges with cryptographically random IDs/payloads.
// Verifies head-pose sequences server-side over live frames (static photos fail).
// Customers only receive neutral prompts; pass/fail alerts go strictly to officers.
import crypto from 'node:crypto';
import { query } from '../db.js';
import { defenseConfig } from '../../config/defense.config.js';
import { emitAlertToOfficers, emitToOfficerRoom, emitToSessionRoom, getDefenseStore } from './manager.js';
import { recordReplaySuspected } from './replayGuard.js';
import { estimateHeadPose, evaluateHeadPoseSequence } from './detectors/headPose.js';

const HEAD_DIRECTIONS = ['left', 'right', 'up', 'down'];

/** @type {Map<string, { challengeId: string, type: string, directions: string[], issuedAtMs: number, expiresAtMs: number, samples: Array<any>, timer: any }>} */
const activeChallenges = new Map();

function generateChallengePayload(type) {
  const token = crypto.randomBytes(8).toString('hex');
  if (type === 'head_pose') {
    const directions = [];
    for (let i = 0; i < 3; i++) {
      let next = HEAD_DIRECTIONS[crypto.randomInt(0, HEAD_DIRECTIONS.length)];
      while (i > 0 && next === directions[i - 1]) {
        next = HEAD_DIRECTIONS[crypto.randomInt(0, HEAD_DIRECTIONS.length)];
      }
      directions.push(next);
    }
    return { directions, token };
  }
  return { token };
}

async function emitHeadPoseFailure(sessionId, challengeId, evalResult, baseUrl = '') {
  const store = getDefenseStore();
  const detResult = {
    detector: 'head_pose',
    version: '1.0.0-fsanet',
    score: defenseConfig.detectors.headPose.failScore,
    passed: false,
    severity: 'critical',
    reasonCode: 'HEAD_POSE_CHALLENGE_FAILED',
    message: `Head-pose challenge failed (${evalResult.reason})`,
    suggestedAction: 'Static image or unresponsive feed suspected — reject or repeat live verification',
    evidence: { challengeId, ...evalResult },
    timestampMs: 0,
  };
  await store.saveDefenseEvent(sessionId, 'pad', 'live', detResult).catch(() => {});
  const alert = await store.createAlert(sessionId, 'pad', detResult, null, baseUrl).catch(() => null);
  if (alert) emitAlertToOfficers(sessionId, alert);
}

/**
 * Officer issues a new single-use challenge tied to a session.
 */
export async function issueChallenge(
  sessionId,
  { type = 'head_pose', ttlMs = defenseConfig.replay.challengeTtlMs, baseUrl = '' } = {}
) {
  // Clean up any stale in-memory challenge for this session
  const existing = activeChallenges.get(sessionId);
  if (existing?.timer) clearTimeout(existing.timer);

  const challengeId = crypto.randomBytes(16).toString('hex');
  const payload = generateChallengePayload(type);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  await query(
    `INSERT INTO challenges (id, session_id, type, payload, issued_at, expires_at, used)
     VALUES ($1,$2,$3,$4,$5,$6,FALSE)`,
    [challengeId, sessionId, type, JSON.stringify(payload), now, expiresAt]
  );

  if (ttlMs > 0 && type === 'head_pose') {
    const timer = setTimeout(async () => {
      const active = activeChallenges.get(sessionId);
      if (!active || active.challengeId !== challengeId) return;
      activeChallenges.delete(sessionId);

      const evalResult = evaluateHeadPoseSequence(active.samples, active.directions);
      await query(
        `UPDATE challenges SET used = TRUE, result = $3 WHERE id = $1 AND session_id = $2 AND used = FALSE`,
        [challengeId, sessionId, JSON.stringify({ ...evalResult, expired: true })]
      ).catch(() => {});

      await emitHeadPoseFailure(sessionId, challengeId, evalResult, baseUrl);
      emitToSessionRoom(sessionId, 'defense:challenge_done', { challengeId });
      emitToOfficerRoom(sessionId, 'defense:challenge_result', {
        challengeId,
        type,
        ...evalResult,
      });
    }, ttlMs);
    timer.unref?.();

    activeChallenges.set(sessionId, {
      challengeId,
      type,
      directions: payload.directions,
      issuedAtMs: now.getTime(),
      expiresAtMs: expiresAt.getTime(),
      samples: [],
      timer,
    });
  }

  const publicPrompt = { challengeId, type, payload, expiresAt: expiresAt.toISOString() };
  emitToSessionRoom(sessionId, 'defense:challenge', publicPrompt);
  return publicPrompt;
}

/**
 * Evaluate incoming live/simulated frame against an active head_pose challenge.
 */
export async function processFrameForChallenge(sessionId, { rgb, width, height, faces, timestampMs }, baseUrl = '') {
  const active = activeChallenges.get(sessionId);
  if (!active || active.type !== 'head_pose' || !Array.isArray(faces) || faces.length !== 1) {
    return null;
  }

  const angles = await estimateHeadPose(rgb, width, height, faces[0]);
  active.samples.push({ ...angles, timestampMs });

  const evalResult = evaluateHeadPoseSequence(active.samples, active.directions);
  if (!evalResult.passed) return evalResult;

  // Passed! Consume challenge atomically and notify officer (neutral clear on customer)
  if (active.timer) clearTimeout(active.timer);
  activeChallenges.delete(sessionId);

  const latencyMs = Math.max(0, Date.now() - active.issuedAtMs);
  const fullResult = { ...evalResult, latencyMs };

  await query(
    `UPDATE challenges SET used = TRUE, result = $3, latency_ms = $4
     WHERE id = $1 AND session_id = $2 AND used = FALSE`,
    [active.challengeId, sessionId, JSON.stringify(fullResult), latencyMs]
  ).catch(() => {});

  const store = getDefenseStore();
  await store
    .saveDefenseEvent(sessionId, 'pad', 'live', {
      detector: 'head_pose',
      version: '1.0.0-fsanet',
      score: 0.05,
      passed: true,
      severity: null,
      reasonCode: 'HEAD_POSE_CHALLENGE_PASSED',
      message: `Head-pose challenge passed (${active.directions.join(' -> ')})`,
      suggestedAction: null,
      evidence: { challengeId: active.challengeId, ...fullResult },
      timestampMs,
    })
    .catch(() => {});

  emitToSessionRoom(sessionId, 'defense:challenge_done', { challengeId: active.challengeId });
  emitToOfficerRoom(sessionId, 'defense:challenge_result', {
    challengeId: active.challengeId,
    type: 'head_pose',
    directions: active.directions,
    ...fullResult,
  });

  return fullResult;
}

export function getActiveChallenge(sessionId) {
  return activeChallenges.get(sessionId) || null;
}

export function clearActiveChallenge(sessionId) {
  const active = activeChallenges.get(sessionId);
  if (active?.timer) clearTimeout(active.timer);
  activeChallenges.delete(sessionId);
}

/**
 * Verify and consume a challenge response once. Rejects unknown, expired, or reused IDs.
 * Never trusts client-provided pass/fail flags.
 */
export async function submitChallengeResponse({ sessionId, challengeId, response, baseUrl = '' }) {
  const { rows } = await query(
    `SELECT id, session_id, type, payload, issued_at, expires_at, used
     FROM challenges WHERE id = $1 AND session_id = $2`,
    [challengeId, sessionId]
  );

  const now = new Date();
  if (!rows.length) {
    await recordReplaySuspected(sessionId, 'CHALLENGE_UNKNOWN', { challengeId, serverTs: now.getTime() }, baseUrl);
    return { ok: false, code: 404, error: 'Unknown challenge', reasonCode: 'REPLAY_SUSPECTED' };
  }

  const ch = rows[0];
  if (ch.used) {
    await recordReplaySuspected(sessionId, 'CHALLENGE_REUSED', { challengeId, serverTs: now.getTime() }, baseUrl);
    return { ok: false, code: 409, error: 'Challenge has already been used', reasonCode: 'REPLAY_SUSPECTED' };
  }

  if (new Date(ch.expires_at).getTime() <= now.getTime()) {
    clearActiveChallenge(sessionId);
    await recordReplaySuspected(sessionId, 'CHALLENGE_EXPIRED', { challengeId, serverTs: now.getTime() }, baseUrl);
    return { ok: false, code: 410, error: 'Challenge has expired', reasonCode: 'REPLAY_SUSPECTED' };
  }

  const active = activeChallenges.get(sessionId);
  let evalResult = { passed: true, reason: 'MANUAL_SUBMIT', latencyMs: null };
  if (active && active.challengeId === challengeId && active.type === 'head_pose') {
    evalResult = evaluateHeadPoseSequence(active.samples, active.directions);
    clearActiveChallenge(sessionId);
    if (!evalResult.passed) {
      await emitHeadPoseFailure(sessionId, challengeId, evalResult, baseUrl);
    }
  }

  const latencyMs = Math.max(0, now.getTime() - new Date(ch.issued_at).getTime());
  const result = { ...evalResult, received: true, latencyMs };

  const { rows: updated } = await query(
    `UPDATE challenges
     SET used = TRUE, response = $3, result = $4, latency_ms = $5
     WHERE id = $1 AND session_id = $2 AND used = FALSE AND expires_at > $6
     RETURNING id`,
    [challengeId, sessionId, JSON.stringify(response || {}), JSON.stringify(result), latencyMs, now]
  );

  if (!updated.length) {
    await recordReplaySuspected(sessionId, 'CHALLENGE_REUSED_RACE', { challengeId, serverTs: now.getTime() }, baseUrl);
    return { ok: false, code: 409, error: 'Challenge has already been used', reasonCode: 'REPLAY_SUSPECTED' };
  }

  return { ok: true, challengeId, latencyMs, passed: evalResult.passed };
}
