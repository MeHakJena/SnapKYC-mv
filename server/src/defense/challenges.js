// Server-generated, single-use, expiring liveness challenges with crypto-random payloads:
// - head_pose: 3 random directions verified via FSANet head pose
// - closer_farther: random closer/farther order verified via face box scale change
// - screen_flash: random RGB flash sequence verified via face-ROI reflection correlation + lag
// - hand_occlusion: brief hand cover + recovery face tracking check
// - read_digits: 4 random digits verified via pluggable ASR / STUB_asr_digits
// Customers only receive neutral prompts; pass/fail alerts go strictly to officers.
import crypto from 'node:crypto';
import { query } from '../db.js';
import { defenseConfig } from '../../config/defense.config.js';
import { emitAlertToOfficers, emitToOfficerRoom, emitToSessionRoom, getDefenseStore } from './manager.js';
import { recordReplaySuspected } from './replayGuard.js';
import { estimateHeadPose, evaluateHeadPoseSequence } from './detectors/headPose.js';
import {
  evaluateCloserFarther,
  evaluateHandOcclusion,
  evaluateReadDigits,
  evaluateScreenFlash,
  measureFaceRoiRgb,
} from './detectors/livenessChallenges.js';

export const VALID_CHALLENGE_TYPES = [
  'head_pose',
  'closer_farther',
  'screen_flash',
  'read_digits',
  'hand_occlusion',
];

const HEAD_DIRECTIONS = ['left', 'right', 'up', 'down'];
const FLASH_COLORS = ['red', 'green', 'blue'];

/** @type {Map<string, any>} */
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
  if (type === 'closer_farther') {
    const sequence = crypto.randomInt(0, 2) === 0 ? ['closer', 'farther'] : ['farther', 'closer'];
    return { sequence, token };
  }
  if (type === 'screen_flash') {
    const cfg = defenseConfig.detectors.screenFlash;
    const colors = [];
    for (let i = 0; i < cfg.steps; i++) {
      let next = FLASH_COLORS[crypto.randomInt(0, FLASH_COLORS.length)];
      while (i > 0 && next === colors[i - 1]) {
        next = FLASH_COLORS[crypto.randomInt(0, FLASH_COLORS.length)];
      }
      colors.push(next);
    }
    return { colors, stepMs: cfg.stepMs, token };
  }
  if (type === 'read_digits') {
    const count = defenseConfig.detectors.readDigits.digitCount;
    let digits = '';
    for (let i = 0; i < count; i++) digits += String(crypto.randomInt(0, 10));
    return { digits, token };
  }
  if (type === 'hand_occlusion') {
    return { prompt: 'Cover half of your face briefly with your hand, then remove it', token };
  }
  return { token };
}

function challengeFailureMeta(type, evalResult) {
  switch (type) {
    case 'closer_farther':
      return {
        detector: 'closer_farther',
        version: '1.0.0',
        score: defenseConfig.detectors.closerFarther.failScore,
        reasonCode: 'CLOSER_FARTHER_CHALLENGE_FAILED',
        message: `Distance liveness challenge failed (${evalResult.reason})`,
        suggestedAction: 'Static photo or screen suspected — ask customer to move closer to camera again',
      };
    case 'screen_flash':
      return {
        detector: 'screen_flash',
        version: '1.0.0',
        score: defenseConfig.detectors.screenFlash.failScore,
        reasonCode: 'SCREEN_FLASH_SYNC_FAILED',
        message: `Screen-flash reflection sync failed (${evalResult.reason}, corr=${evalResult.correlation ?? 0})`,
        suggestedAction: 'Possible recorded video replay — reject or repeat in darker lighting',
      };
    case 'hand_occlusion':
      return {
        detector: 'hand_occlusion',
        version: '1.0.0',
        score: defenseConfig.detectors.handOcclusion.failScore,
        reasonCode: 'HAND_OCCLUSION_FAILED',
        message: `Hand-occlusion tracking check failed (${evalResult.reason})`,
        suggestedAction: 'Face tracking failed or customer did not occlude face — inspect closely',
      };
    case 'read_digits':
      return {
        detector: 'STUB_asr_digits',
        version: '1.0.0-STUB',
        score: defenseConfig.detectors.readDigits.failScore,
        reasonCode: 'READ_DIGITS_FAILED',
        message: `Random digit speech challenge failed (${evalResult.reason})`,
        suggestedAction: 'Verify spoken digits live on audio before continuing',
      };
    default:
      return {
        detector: 'head_pose',
        version: '1.0.0-fsanet',
        score: defenseConfig.detectors.headPose.failScore,
        reasonCode: 'HEAD_POSE_CHALLENGE_FAILED',
        message: `Head-pose challenge failed (${evalResult.reason})`,
        suggestedAction: 'Static image or unresponsive feed suspected — reject or repeat live verification',
      };
  }
}

async function emitChallengeFailure(sessionId, challengeId, type, evalResult, baseUrl = '') {
  const store = getDefenseStore();
  const meta = challengeFailureMeta(type, evalResult);
  const detResult = {
    detector: meta.detector,
    version: meta.version,
    score: meta.score,
    passed: false,
    severity: 'critical',
    reasonCode: meta.reasonCode,
    message: meta.message,
    suggestedAction: meta.suggestedAction,
    evidence: { challengeId, type, ...evalResult },
    timestampMs: 0,
  };
  await store.saveDefenseEvent(sessionId, 'pad', 'live', detResult).catch(() => {});
  const alert = await store.createAlert(sessionId, 'pad', detResult, null, baseUrl).catch(() => null);
  if (alert) emitAlertToOfficers(sessionId, alert);
}

async function completeChallengeSuccess(sessionId, active, evalResult, response = {}) {
  if (active.timer) clearTimeout(active.timer);
  activeChallenges.delete(sessionId);

  const latencyMs = Math.max(0, Date.now() - active.issuedAtMs);
  const fullResult = { ...evalResult, latencyMs };

  await query(
    `UPDATE challenges SET used = TRUE, response = $3, result = $4, latency_ms = $5
     WHERE id = $1 AND session_id = $2 AND used = FALSE`,
    [active.challengeId, sessionId, JSON.stringify(response), JSON.stringify(fullResult), latencyMs]
  ).catch(() => {});

  const meta = challengeFailureMeta(active.type, evalResult);
  const store = getDefenseStore();
  await store
    .saveDefenseEvent(sessionId, 'pad', 'live', {
      detector: meta.detector,
      version: meta.version,
      score: 0.05,
      passed: true,
      severity: null,
      reasonCode: `${active.type.toUpperCase()}_PASSED`,
      message: `${active.type} challenge passed`,
      suggestedAction: null,
      evidence: { challengeId: active.challengeId, ...fullResult },
      timestampMs: active.lastTimestampMs || 0,
    })
    .catch(() => {});

  emitToSessionRoom(sessionId, 'defense:challenge_done', { challengeId: active.challengeId });
  emitToOfficerRoom(sessionId, 'defense:challenge_result', {
    challengeId: active.challengeId,
    type: active.type,
    payload: active.payload,
    ...fullResult,
  });

  return fullResult;
}

function evaluateActiveSamples(active) {
  if (active.type === 'head_pose') {
    return evaluateHeadPoseSequence(active.samples, active.payload.directions);
  }
  if (active.type === 'closer_farther') {
    return evaluateCloserFarther(active.samples, active.payload.sequence);
  }
  if (active.type === 'screen_flash') {
    return evaluateScreenFlash(active.samples, active.payload.colors, {
      stepMs: active.payload.stepMs,
      startedAtMs: active.flashStartedAtMs ?? active.issuedFrameTs ?? 0,
    });
  }
  if (active.type === 'hand_occlusion') {
    return evaluateHandOcclusion(active.samples);
  }
  return { passed: false, reason: 'EXPIRED_NO_RESPONSE' };
}

/**
 * Officer issues a new single-use challenge tied to a session.
 */
export async function issueChallenge(
  sessionId,
  { type = 'head_pose', ttlMs = defenseConfig.replay.challengeTtlMs, baseUrl = '' } = {}
) {
  if (!VALID_CHALLENGE_TYPES.includes(type)) {
    throw new Error(`Unsupported challenge type: ${type}`);
  }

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

  if (ttlMs > 0) {
    const timer = setTimeout(async () => {
      const active = activeChallenges.get(sessionId);
      if (!active || active.challengeId !== challengeId) return;
      activeChallenges.delete(sessionId);

      const evalResult = evaluateActiveSamples(active);
      if (evalResult.passed) {
        // e.g. screen_flash collected frames cleanly over the flash window
        await completeChallengeSuccess(sessionId, active, evalResult);
        return;
      }

      await query(
        `UPDATE challenges SET used = TRUE, result = $3 WHERE id = $1 AND session_id = $2 AND used = FALSE`,
        [challengeId, sessionId, JSON.stringify({ ...evalResult, expired: true })]
      ).catch(() => {});

      await emitChallengeFailure(sessionId, challengeId, type, evalResult, baseUrl);
      emitToSessionRoom(sessionId, 'defense:challenge_done', { challengeId });
      emitToOfficerRoom(sessionId, 'defense:challenge_result', {
        challengeId,
        type,
        payload,
        ...evalResult,
      });
    }, ttlMs);
    timer.unref?.();

    activeChallenges.set(sessionId, {
      challengeId,
      type,
      payload,
      directions: payload.directions || null,
      issuedAtMs: now.getTime(),
      expiresAtMs: expiresAt.getTime(),
      flashStartedAtMs: null,
      issuedFrameTs: null,
      lastTimestampMs: 0,
      samples: [],
      timer,
    });
  }

  const publicPrompt = { challengeId, type, payload, expiresAt: expiresAt.toISOString() };
  emitToSessionRoom(sessionId, 'defense:challenge', publicPrompt);
  return publicPrompt;
}

/**
 * Evaluate incoming live/simulated frame against an active frame-based liveness challenge.
 */
export async function processFrameForChallenge(sessionId, { rgb, width, height, faces, timestampMs }, baseUrl = '') {
  const active = activeChallenges.get(sessionId);
  if (!active || active.type === 'read_digits') return null;

  active.lastTimestampMs = timestampMs;
  if (active.issuedFrameTs === null) active.issuedFrameTs = timestampMs;

  const hasSingleFace = Array.isArray(faces) && faces.length === 1;

  if (active.type === 'head_pose') {
    if (!hasSingleFace) return null;
    const angles = await estimateHeadPose(rgb, width, height, faces[0]);
    active.samples.push({ ...angles, timestampMs });
  } else if (active.type === 'closer_farther') {
    if (!hasSingleFace) return null;
    active.samples.push({ ...faces[0], timestampMs });
  } else if (active.type === 'screen_flash') {
    if (!hasSingleFace) return null;
    const rgbMean = measureFaceRoiRgb(rgb, width, height, faces[0]);
    active.samples.push({ ...rgbMean, timestampMs });
    // Wait until full flash schedule window has elapsed before checking correlation
    const startTs = active.flashStartedAtMs ?? active.issuedFrameTs ?? 0;
    const flashDuration = active.payload.colors.length * active.payload.stepMs;
    if (timestampMs - startTs < flashDuration) return { passed: false, reason: 'FLASH_IN_PROGRESS' };
  } else if (active.type === 'hand_occlusion') {
    const faceBox = Array.isArray(faces) && faces.length > 0 ? faces[0] : null;
    const roi = measureFaceRoiRgb(rgb, width, height, faceBox);
    active.samples.push({
      faceFound: Boolean(faceBox),
      confidence: faceBox?.confidence ?? 0,
      meanLuma: roi.meanLuma,
      timestampMs,
    });
  }

  const evalResult = evaluateActiveSamples(active);
  if (!evalResult.passed) return evalResult;

  return completeChallengeSuccess(sessionId, active, evalResult);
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
export async function submitChallengeResponse({ sessionId, challengeId, response, baseUrl = '', asrFn = null }) {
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

  const parsedPayload = typeof ch.payload === 'string' ? JSON.parse(ch.payload) : ch.payload || {};
  const active = activeChallenges.get(sessionId);

  // If screen_flash sends a flash-start signal before completion, anchor timing and keep challenge open
  if (ch.type === 'screen_flash' && response?.phase === 'started' && active?.challengeId === challengeId) {
    active.flashStartedAtMs = Number(response.startedOffsetMs) || active.lastTimestampMs || 0;
    return { ok: true, challengeId, pending: true };
  }

  let evalResult = { passed: true, reason: 'MANUAL_SUBMIT' };
  if (ch.type === 'read_digits') {
    evalResult = await evaluateReadDigits({
      expectedDigits: parsedPayload.digits,
      response: response || {},
      asrFn,
    });
    clearActiveChallenge(sessionId);
  } else if (active && active.challengeId === challengeId) {
    evalResult = evaluateActiveSamples(active);
    clearActiveChallenge(sessionId);
  }

  if (!evalResult.passed) {
    await emitChallengeFailure(sessionId, challengeId, ch.type, evalResult, baseUrl);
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

  emitToSessionRoom(sessionId, 'defense:challenge_done', { challengeId });
  emitToOfficerRoom(sessionId, 'defense:challenge_result', {
    challengeId,
    type: ch.type,
    payload: parsedPayload,
    ...result,
  });

  return { ok: true, challengeId, latencyMs, passed: evalResult.passed, result };
}
