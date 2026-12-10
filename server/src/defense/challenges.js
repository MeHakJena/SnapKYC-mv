// Server-generated, single-use, expiring challenges with cryptographically random IDs/payloads.
// Customers only receive neutral prompts; any unknown, reused, or expired challenge response
// is rejected and logged as REPLAY_SUSPECTED.
import crypto from 'node:crypto';
import { query } from '../db.js';
import { defenseConfig } from '../../config/defense.config.js';
import { emitToSessionRoom } from './manager.js';
import { recordReplaySuspected } from './replayGuard.js';

const HEAD_DIRECTIONS = ['left', 'right', 'up', 'down'];

function generateChallengePayload(type) {
  const token = crypto.randomBytes(8).toString('hex');
  if (type === 'head_pose') {
    const directions = [];
    for (let i = 0; i < 3; i++) {
      directions.push(HEAD_DIRECTIONS[crypto.randomInt(0, HEAD_DIRECTIONS.length)]);
    }
    return { directions, token };
  }
  return { token };
}

/**
 * Officer issues a new single-use challenge tied to a session.
 */
export async function issueChallenge(sessionId, { type = 'head_pose', ttlMs = defenseConfig.replay.challengeTtlMs } = {}) {
  const challengeId = crypto.randomBytes(16).toString('hex');
  const payload = generateChallengePayload(type);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  await query(
    `INSERT INTO challenges (id, session_id, type, payload, issued_at, expires_at, used)
     VALUES ($1,$2,$3,$4,$5,$6,FALSE)`,
    [challengeId, sessionId, type, JSON.stringify(payload), now, expiresAt]
  );

  const publicPrompt = { challengeId, type, payload, expiresAt: expiresAt.toISOString() };
  emitToSessionRoom(sessionId, 'defense:challenge', publicPrompt);
  return publicPrompt;
}

/**
 * Verify and consume a challenge response once. Rejects unknown, expired, or reused IDs.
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
    await recordReplaySuspected(sessionId, 'CHALLENGE_EXPIRED', { challengeId, serverTs: now.getTime() }, baseUrl);
    return { ok: false, code: 410, error: 'Challenge has expired', reasonCode: 'REPLAY_SUSPECTED' };
  }

  const latencyMs = Math.max(0, now.getTime() - new Date(ch.issued_at).getTime());
  const result = { received: true, latencyMs };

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

  return { ok: true, challengeId, latencyMs };
}
