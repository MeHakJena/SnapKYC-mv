// Server-side replay protection (Phase 1 security):
// - 128-bit single-use join nonce with 15 min expiry
// - Per-request { sessionId, nonce, seq, clientTs } validation on customer defense inputs
// - Server is the sole source of truth for nonce state, sequence counters, and clocks
import crypto from 'node:crypto';
import { query, getSession } from '../db.js';
import { hashSecret, newCustomerSecret } from '../auth.js';
import { STATUS } from '../rules.js';
import { defenseConfig } from '../../config/defense.config.js';
import { emitAlertToOfficers, getDefenseStore } from './manager.js';

export function generateJoinNonce() {
  return crypto.randomBytes(16).toString('hex'); // 128-bit hex nonce
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Persist a REPLAY_SUSPECTED defense event and immediately push a critical alert
 * to the authenticated officer channel (never to the customer).
 */
export async function recordReplaySuspected(sessionId, checkFailed, details = {}, baseUrl = '') {
  const store = getDefenseStore();
  const result = {
    detector: 'replay_guard',
    version: '1.0.0',
    score: 1,
    passed: false,
    severity: 'critical',
    reasonCode: 'REPLAY_SUSPECTED',
    message: `Potential replay or stale request blocked (${checkFailed})`,
    suggestedAction: 'Verify customer is on a live session and re-issue a fresh invite if needed',
    evidence: { checkFailed, ...details },
    timestampMs: Math.max(0, Number(details.serverTs || Date.now()) - Number(details.sessionCreatedMs || Date.now())),
  };

  if (sessionId) {
    try {
      await store.saveDefenseEvent(sessionId, 'injection', 'live', result);
      const alert = await store.createAlert(sessionId, 'injection', result, null, baseUrl);
      emitAlertToOfficers(sessionId, alert);
    } catch (err) {
      console.warn('[replayGuard] failed to persist REPLAY_SUSPECTED:', err.message);
    }
  }
}

/**
 * Officer-created KYC session with a 128-bit single-use join nonce (15 min expiry).
 */
export async function createOfficerSession({ officerId }) {
  const sessionId = crypto.randomUUID();
  const nonce = generateJoinNonce();
  const secret = newCustomerSecret();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + defenseConfig.replay.joinNonceTtlMs);

  await query(
    `INSERT INTO sessions
       (id, customer_secret_hash, status, agent_id, defense_enabled, join_nonce, join_nonce_expires_at, join_nonce_used_at, last_client_seq, created_at, updated_at)
     VALUES ($1,$2,$3,$4,TRUE,$5,$6,NULL,0,$7,$7)`,
    [sessionId, hashSecret(secret), STATUS.WAITING, officerId, nonce, expiresAt, now]
  );

  return {
    sessionId,
    nonce,
    expiresAt: expiresAt.toISOString(),
    joinUrl: `/customer?sessionId=${encodeURIComponent(sessionId)}&nonce=${encodeURIComponent(nonce)}`,
  };
}

/**
 * Single-use redemption of a customer join link / nonce.
 * Atomically marks join_nonce_used_at in Postgres so replay or concurrent reuse fails.
 */
export async function redeemJoinNonce(sessionId, providedNonce, baseUrl = '') {
  const session = await getSession(sessionId);
  if (!session) {
    return { ok: false, code: 404, error: 'Session not found' };
  }

  const now = new Date();
  const sessionCreatedMs = new Date(session.created_at).getTime();

  if (!session.join_nonce || !timingSafeEqualStr(String(providedNonce || ''), session.join_nonce)) {
    await recordReplaySuspected(sessionId, 'WRONG_JOIN_NONCE', { serverTs: now.getTime(), sessionCreatedMs }, baseUrl);
    return { ok: false, code: 403, error: 'Invalid session join link', reasonCode: 'REPLAY_SUSPECTED' };
  }

  if (session.join_nonce_used_at) {
    await recordReplaySuspected(sessionId, 'REUSED_JOIN_LINK', { serverTs: now.getTime(), sessionCreatedMs }, baseUrl);
    return { ok: false, code: 409, error: 'Join link has already been used', reasonCode: 'REPLAY_SUSPECTED' };
  }

  if (!session.join_nonce_expires_at || new Date(session.join_nonce_expires_at).getTime() <= now.getTime()) {
    await recordReplaySuspected(sessionId, 'EXPIRED_JOIN_LINK', { serverTs: now.getTime(), sessionCreatedMs }, baseUrl);
    return { ok: false, code: 410, error: 'Join link has expired', reasonCode: 'REPLAY_SUSPECTED' };
  }

  const newSecret = newCustomerSecret();
  const { rows } = await query(
    `UPDATE sessions
     SET join_nonce_used_at = $2,
         customer_secret_hash = $3,
         updated_at = $2
     WHERE id = $1
       AND join_nonce = $4
       AND join_nonce_used_at IS NULL
       AND join_nonce_expires_at > $2
     RETURNING id`,
    [sessionId, now, hashSecret(newSecret), session.join_nonce]
  );

  if (!rows.length) {
    await recordReplaySuspected(sessionId, 'REUSED_JOIN_LINK_RACE', { serverTs: now.getTime(), sessionCreatedMs }, baseUrl);
    return { ok: false, code: 409, error: 'Join link has already been used', reasonCode: 'REPLAY_SUSPECTED' };
  }

  return {
    ok: true,
    sessionId,
    secret: newSecret,
    nonce: session.join_nonce,
  };
}

/**
 * Validate { sessionId, nonce, seq, clientTs } against server state.
 * - nonce must match session.join_nonce
 * - clientTs must be within +/- 30s of server time
 * - seq must be strictly greater than session.last_client_seq (updated atomically)
 */
export async function verifyCustomerReplayPayload(paramSessionId, body, baseUrl = '') {
  const { sessionId, nonce, seq, clientTs } = body || {};
  const serverTs = Date.now();
  const targetId = paramSessionId;

  const session = await getSession(targetId);
  if (!session) {
    return { ok: false, code: 404, error: 'Session not found' };
  }
  const sessionCreatedMs = new Date(session.created_at).getTime();

  if (!sessionId || sessionId !== targetId) {
    await recordReplaySuspected(targetId, 'SESSION_ID_MISMATCH', { serverTs, sessionCreatedMs }, baseUrl);
    return { ok: false, code: 403, error: 'Session mismatch', reasonCode: 'REPLAY_SUSPECTED' };
  }

  if (!session.join_nonce || !timingSafeEqualStr(String(nonce || ''), session.join_nonce)) {
    await recordReplaySuspected(targetId, 'WRONG_SESSION_NONCE', { serverTs, sessionCreatedMs }, baseUrl);
    return { ok: false, code: 403, error: 'Invalid session nonce', reasonCode: 'REPLAY_SUSPECTED' };
  }

  const parsedTs = Number(clientTs);
  const skew = Math.abs(serverTs - parsedTs);
  if (!Number.isFinite(parsedTs) || skew > defenseConfig.replay.clientTsSkewMs) {
    await recordReplaySuspected(
      targetId,
      'STALE_TIMESTAMP',
      { serverTs, clientTs: parsedTs, skewMs: skew, sessionCreatedMs },
      baseUrl
    );
    return { ok: false, code: 403, error: 'Stale or invalid client timestamp', reasonCode: 'REPLAY_SUSPECTED' };
  }

  const parsedSeq = Number(seq);
  if (!Number.isInteger(parsedSeq) || parsedSeq <= Number(session.last_client_seq || 0)) {
    await recordReplaySuspected(
      targetId,
      'REUSED_OR_OUT_OF_ORDER_SEQ',
      { serverTs, seq: parsedSeq, lastSeq: session.last_client_seq, sessionCreatedMs },
      baseUrl
    );
    return { ok: false, code: 403, error: 'Sequence number must strictly increase', reasonCode: 'REPLAY_SUSPECTED' };
  }

  const { rows } = await query(
    `UPDATE sessions
     SET last_client_seq = $2, updated_at = $3
     WHERE id = $1 AND last_client_seq < $2
     RETURNING id`,
    [targetId, parsedSeq, new Date(serverTs)]
  );

  if (!rows.length) {
    await recordReplaySuspected(
      targetId,
      'REUSED_SEQ_RACE',
      { serverTs, seq: parsedSeq, sessionCreatedMs },
      baseUrl
    );
    return { ok: false, code: 403, error: 'Sequence number already used', reasonCode: 'REPLAY_SUSPECTED' };
  }

  return { ok: true, session, seq: parsedSeq, clientTs: parsedTs };
}
