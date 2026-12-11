// Defense layer HTTP routes.
// - GET /api/defense/config: returns public { enabled } flag + transport mode (no secrets).
// - POST /api/defense/sessions: officer creates a session with a 128-bit single-use join nonce.
// - POST /api/defense/sessions/:id/join: customer redeems single-use join link (nonce + expiry).
// - POST /api/defense/sessions/:id/token: issues short-lived role-bound LiveKit token (<=10 min).
// - Customer defense endpoints (/metadata, /events, /challenges/:challengeId/respond) enforce
//   { sessionId, nonce, seq, clientTs } replay protection on the server.
// - Officer-only routes (agent/reviewer JWT required): alerts, alert actions, challenges, reports.
import { Router } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import { getSession, query } from '../db.js';
import { customerOwnsSession, verifyStaffToken } from '../auth.js';
import { STATUS } from '../rules.js';
import { baseUrl } from './shared.js';
import { viewUrl } from '../storage.js';
import { createLiveKitToken, isLiveKitConfigured } from '../defense/livekitWorker.js';
import {
  ensureSessionDefense,
  finalizeSessionDefense,
  getDefenseStore,
} from '../defense/manager.js';
import {
  createOfficerSession,
  redeemJoinNonce,
  verifyCustomerReplayPayload,
} from '../defense/replayGuard.js';
import { defenseConfig } from '../../config/defense.config.js';
import {
  issueChallenge,
  markChallengeCompleted,
  submitChallengeResponse,
  VALID_CHALLENGE_TYPES,
} from '../defense/challenges.js';
import { emitToSessionRoom } from '../defense/manager.js';
import { buildDefenseReportPdf } from '../defense/pdfReport.js';
import { logEvent } from '../events.js';

export const defenseRouter = Router();
const uploadDoc = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

function requireStaff(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Please log in' });
  try {
    req.user = verifyStaffToken(token);
  } catch {
    return res.status(401).json({ error: 'Login expired, please log in again' });
  }
  if (!req.user.roles?.some((r) => r === 'agent' || r === 'reviewer')) {
    return res.status(403).json({ error: 'Officer access required' });
  }
  next();
}

async function requireCustomerReplayGuard(req, res, next) {
  if (!config.defenseEnabled) {
    return res.status(404).json({ error: 'Defense layer is disabled' });
  }
  const secret = req.get('x-session-secret');
  const session = await getSession(req.params.id);
  if (!customerOwnsSession(session, secret)) {
    return res.status(404).json({ error: 'Session not found' });
  }
  const check = await verifyCustomerReplayPayload(req.params.id, req.body, baseUrl(req));
  if (!check.ok) {
    return res.status(check.code).json({ error: check.error, reasonCode: check.reasonCode });
  }
  req.defenseSession = check.session;
  req.replayMeta = { seq: check.seq, clientTs: check.clientTs };
  next();
}

// Public feature-flag check (returns no secrets, no scores, no alerts).
defenseRouter.get('/config', (_req, res) => {
  res.json({
    enabled: config.defenseEnabled,
    transport: config.defenseEnabled && isLiveKitConfigured() ? 'livekit' : 'p2p',
    livekitUrl: config.defenseEnabled && isLiveKitConfigured() ? config.livekit.url : null,
    idCapture: {
      box: defenseConfig.detectors.idCapture.box,
      maxAttempts: defenseConfig.detectors.idCapture.maxAttempts,
    },
  });
});

// Officer creates a session with a 128-bit single-use join nonce (15 min expiry).
defenseRouter.post('/sessions', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) {
    return res.status(404).json({ error: 'Defense layer is disabled' });
  }
  const invited = await createOfficerSession({ officerId: req.user.id });
  res.status(201).json(invited);
});

// Customer redeems a single-use join link bound to { sessionId, nonce }.
defenseRouter.post('/sessions/:id/join', async (req, res) => {
  if (!config.defenseEnabled) {
    return res.status(404).json({ error: 'Defense layer is disabled' });
  }
  const result = await redeemJoinNonce(req.params.id, req.body?.nonce, baseUrl(req));
  if (!result.ok) {
    return res.status(result.code).json({ error: result.error, reasonCode: result.reasonCode });
  }
  res.json({
    ok: true,
    sessionId: result.sessionId,
    secret: result.secret,
    nonce: result.nonce,
  });
});

// Issue a short-lived (<= 10 min) role-bound LiveKit room token.
defenseRouter.post('/sessions/:id/token', async (req, res) => {
  if (!config.defenseEnabled) {
    return res.status(404).json({ error: 'Defense layer is disabled' });
  }
  if (!isLiveKitConfigured()) {
    return res.status(503).json({ error: 'LiveKit media server is not configured' });
  }

  const session = await getSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    let user;
    try {
      user = verifyStaffToken(authHeader.slice(7));
    } catch {
      return res.status(401).json({ error: 'Login expired' });
    }
    if (session.agent_id !== user.id || session.status !== STATUS.IN_CALL) {
      return res.status(403).json({ error: 'Pick up this call first' });
    }
    await query('UPDATE sessions SET defense_enabled = TRUE WHERE id = $1', [session.id]).catch(() => {});
    await ensureSessionDefense(session.id, { agentId: user.id, baseUrl: baseUrl(req) });
    const token = await createLiveKitToken({
      sessionId: session.id,
      identity: `agent:${user.id}`,
      name: user.name,
      role: 'agent',
      canPublish: true,
    });
    return res.json({ token, url: config.livekit.url, room: `session:${session.id}` });
  }

  const secret = req.get('x-session-secret') || req.body?.secret;
  if (customerOwnsSession(session, secret)) {
    await query('UPDATE sessions SET defense_enabled = TRUE WHERE id = $1', [session.id]).catch(() => {});
    await ensureSessionDefense(session.id, { agentId: session.agent_id, baseUrl: baseUrl(req) });
    const token = await createLiveKitToken({
      sessionId: session.id,
      identity: `customer:${session.id}`,
      name: session.kyc_name || 'Customer',
      role: 'customer',
      canPublish: true,
    });
    return res.json({ token, url: config.livekit.url, room: `session:${session.id}` });
  }

  return res.status(401).json({ error: 'Not allowed' });
});

// --- Replay-protected customer telemetry & challenge response endpoints ---

defenseRouter.post('/sessions/:id/metadata', requireCustomerReplayGuard, async (req, res) => {
  const metadata = req.body?.metadata || {};
  const entry = await ensureSessionDefense(req.params.id, {
    agentId: req.defenseSession.agent_id,
    baseUrl: baseUrl(req),
  });
  await entry.pipeline.evaluateJoin({
    metadata,
    ip: req.ip,
    sessionRow: req.defenseSession,
    timestampMs: Math.max(0, Date.now() - new Date(req.defenseSession.created_at).getTime()),
  });
  res.json({ ok: true, seq: req.replayMeta.seq });
});

defenseRouter.post('/sessions/:id/events', requireCustomerReplayGuard, async (req, res) => {
  const eventType = String(req.body?.eventType || 'client_event').slice(0, 80);
  const timestampMs = Math.max(0, Date.now() - new Date(req.defenseSession.created_at).getTime());

  if (eventType === 'webrtc_stats') {
    const entry = await ensureSessionDefense(req.params.id, {
      agentId: req.defenseSession.agent_id,
      baseUrl: baseUrl(req),
    });
    await entry.pipeline.evaluateStats({
      stats: req.body?.payload || {},
      timestampMs,
    });
  } else {
    await getDefenseStore().saveDefenseEvent(req.params.id, 'context', 'live', {
      detector: 'client_event_ingest',
      version: '1.0.0',
      score: 0,
      passed: true,
      severity: null,
      reasonCode: 'CLIENT_EVENT_RECEIVED',
      message: `Client event: ${eventType}`,
      suggestedAction: null,
      evidence: {
        seq: req.replayMeta.seq,
        clientTs: req.replayMeta.clientTs,
        eventType,
        payload: req.body?.payload || {},
      },
      timestampMs,
    });
  }
  res.json({ ok: true, seq: req.replayMeta.seq });
});

defenseRouter.post('/sessions/:id/challenges/:challengeId/respond', requireCustomerReplayGuard, async (req, res) => {
  const result = await submitChallengeResponse({
    sessionId: req.params.id,
    challengeId: req.params.challengeId,
    response: req.body?.response || {},
    baseUrl: baseUrl(req),
  });
  if (!result.ok) {
    return res.status(result.code).json({ error: result.error, reasonCode: result.reasonCode });
  }
  res.json({ ok: true, challengeId: result.challengeId, latencyMs: result.latencyMs });
});

// --- Officer-only routes below ---

defenseRouter.post(
  '/sessions/:id/id-capture/:challengeId/upload',
  uploadDoc.single('file'),
  requireCustomerReplayGuard,
  async (req, res) => {
    const imageBuffer = req.file?.buffer || null;
    if (!imageBuffer) {
      return res.status(400).json({ error: 'ID crop image file is required' });
    }

    const { rows } = await query(
      `SELECT id, session_id, type, payload, expires_at, used FROM challenges WHERE id = $1 AND session_id = $2`,
      [req.params.challengeId, req.params.id]
    );
    if (!rows.length || rows[0].type !== 'id_capture') {
      return res.status(404).json({ error: 'Unknown ID capture request' });
    }
    const ch = rows[0];
    if (ch.used) {
      return res.status(409).json({ error: 'ID capture request already used' });
    }
    if (new Date(ch.expires_at).getTime() <= Date.now()) {
      return res.status(410).json({ error: 'ID capture request expired' });
    }

    const payload = typeof ch.payload === 'string' ? JSON.parse(ch.payload) : ch.payload || {};
    const entry = await ensureSessionDefense(req.params.id, {
      agentId: req.defenseSession.agent_id,
      baseUrl: baseUrl(req),
    });

    const out = await entry.pipeline.verifyGuidedIdUpload({
      imageBuffer,
      challengeId: ch.id,
      requestId: req.body?.requestId || payload.requestId,
      attempt: payload.attempt || 1,
      maxAttempts: payload.maxAttempts || defenseConfig.detectors.idCapture.maxAttempts,
      box: payload.box || defenseConfig.detectors.idCapture.box,
      rawText: req.body?.rawText ?? null,
      claimedPan: req.body?.claimedPan ?? null,
      sessionRow: req.defenseSession,
    });

    // If photo wasn't found and attempts remain, issue neutral hint & keep session flow safe; otherwise finish challenge
    if (!out.captured && out.canRetake) {
      emitToSessionRoom(req.params.id, 'defense:id_hint', {
        challengeId: ch.id,
        requestId: payload.requestId,
        hint: 'Could not find ID photo inside the box — hold card steady inside the box and try again.',
      });
    }

    await markChallengeCompleted({
      sessionId: req.params.id,
      challengeId: ch.id,
      type: 'id_capture',
      evalResult: {
        passed: Boolean(out.captured),
        reason: out.reasonCode,
        reasonCode: out.reasonCode,
        attempt: out.attempt,
        retakeCount: out.retakeCount,
        idDocumentUrl: out.documentKey ? await viewUrl(out.documentKey, baseUrl(req)) : null,
      },
      response: { requestId: req.body?.requestId || payload.requestId, attempt: out.attempt },
    });

    // Customer never sees fraud alerts, scores, or reason codes
    res.json({
      ok: true,
      captured: Boolean(out.captured),
      needRetake: Boolean(!out.captured && out.canRetake),
      attempt: out.attempt,
      hint: out.captured
        ? 'ID captured cleanly.'
        : out.canRetake
        ? 'Hold your ID steady inside the box so the officer can retake.'
        : 'Wait for officer instructions.',
    });
  }
);

defenseRouter.post('/sessions/:id/challenges', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const session = await getSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const type = String(req.body?.type || 'head_pose');
  if (!VALID_CHALLENGE_TYPES.includes(type)) {
    return res.status(400).json({ error: `Invalid challenge type. Expected one of: ${VALID_CHALLENGE_TYPES.join(', ')}` });
  }
  const attempt = Math.max(1, Number(req.body?.attempt) || 1);
  if (type === 'id_capture') {
    if (attempt > defenseConfig.detectors.idCapture.maxAttempts) {
      return res.status(400).json({
        error: `Maximum ${defenseConfig.detectors.idCapture.maxAttempts} ID capture attempts reached`,
      });
    }
    const entry = await ensureSessionDefense(session.id, {
      agentId: session.agent_id,
      baseUrl: baseUrl(req),
    });
    entry.pipeline.freezeLiveFaceForIdRequest();
  }
  const challenge = await issueChallenge(session.id, { type, attempt, baseUrl: baseUrl(req) });
  res.status(201).json(challenge);
});

defenseRouter.get('/sessions/:id/alerts', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.json([]);
  const alerts = await getDefenseStore().listAlerts(req.params.id, baseUrl(req));
  res.json(alerts);
});

// Phase 3: Officer clicks "Capture ID" during the call -> OCR + format check + 1:1 face match.
defenseRouter.post(
  '/sessions/:id/capture-id',
  requireStaff,
  uploadDoc.fields([
    { name: 'file', maxCount: 1 },
    { name: 'liveFile', maxCount: 1 },
  ]),
  async (req, res) => {
    if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
    const session = await getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const imageBuffer = req.files?.file?.[0]?.buffer || null;
    const liveImageBuffer = req.files?.liveFile?.[0]?.buffer || null;
    const rawText = req.body?.rawText ?? null;
    const claimedPan = req.body?.claimedPan ?? null;

    if (!imageBuffer && rawText === null) {
      return res.status(400).json({ error: 'Provide an ID image file or rawText' });
    }

    const entry = await ensureSessionDefense(session.id, { agentId: session.agent_id, baseUrl: baseUrl(req) });
    const out = await entry.pipeline.captureAndVerifyDocument({
      imageBuffer,
      rawText,
      claimedPan,
      liveImageBuffer,
      sessionRow: session,
    });

    res.json({
      ok: true,
      idDocumentUrl: out.documentKey ? await viewUrl(out.documentKey, baseUrl(req)) : null,
      results: out.results,
    });
  }
);

// Phase 3: Aadhaar Secure-QR / Offline eKYC XML check (STUB interface).
defenseRouter.post('/sessions/:id/ekyc-check', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const session = await getSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const entry = await ensureSessionDefense(session.id, { agentId: session.agent_id, baseUrl: baseUrl(req) });
  const result = await entry.pipeline.verifyEkycArtifact({
    xml: req.body?.xml,
    qrPayload: req.body?.qrPayload,
  });
  res.json({ ok: true, result });
});

// Phase 3: Officer-only fraud watchlist management (for 1:N dedupe / watchlist hits).
defenseRouter.get('/watchlist', requireStaff, async (_req, res) => {
  if (!config.defenseEnabled) return res.json([]);
  res.json(await getDefenseStore().listWatchlist());
});

defenseRouter.post('/watchlist', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const { label, reason, embedding, idHash } = req.body || {};
  if (!label || !reason) return res.status(400).json({ error: 'label and reason are required' });
  const entry = await getDefenseStore().addWatchlistEntry({ label, reason, embedding, idHash });
  res.status(201).json(entry);
});

defenseRouter.post('/alerts/:alertId/action', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const { sessionId, action, reason } = req.body || {};
  if (!sessionId) return res.status(400).json({ error: 'sessionId is required' });
  try {
    const updated = await getDefenseStore().recordOfficerAction({
      sessionId,
      alertId: req.params.alertId,
      officerId: req.user.id,
      action,
      reason,
    });
    if (!updated) return res.status(404).json({ error: 'Alert not found' });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

defenseRouter.post('/sessions/:id/report', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const report = await finalizeSessionDefense(req.params.id, baseUrl(req));
  if (!report) return res.status(404).json({ error: 'Session not found' });
  res.json(report);
});

defenseRouter.get('/sessions/:id/report', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const existing = await getDefenseStore().getReport(req.params.id, baseUrl(req));
  if (existing) return res.json(existing);
  const generated = await getDefenseStore().buildAndSaveReportSkeleton(req.params.id, baseUrl(req));
  if (!generated) return res.status(404).json({ error: 'Session not found' });
  res.json(generated);
});

// Phase 6: Download or obtain signed URL for the PDF audit report.
defenseRouter.get('/sessions/:id/report.pdf', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const store = getDefenseStore();
  let rep = await store.getReport(req.params.id, baseUrl(req));
  if (!rep) {
    rep = await store.buildAndSaveReportSkeleton(req.params.id, baseUrl(req));
  }
  if (!rep) return res.status(404).json({ error: 'Session not found' });

  if (req.query.download === '1' || req.query.download === 'true') {
    const pdfBuf = buildDefenseReportPdf(rep.report, rep.sha256Hash);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="snapkyc-defense-${req.params.id.slice(0, 8)}.pdf"`);
    return res.send(pdfBuf);
  }
  return res.json({ ok: true, pdfUrl: rep.pdfUrl, sha256Hash: rep.sha256Hash });
});

// Phase 6: Log whether officer's recommendation/decision agreed with co-pilot recommendation.
defenseRouter.post('/sessions/:id/decision-log', requireStaff, async (req, res) => {
  if (!config.defenseEnabled) return res.status(404).json({ error: 'Defense layer is disabled' });
  const session = await getSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const { decision, role = 'officer', note = '' } = req.body || {};
  if (!['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be approve or reject' });
  }

  const store = getDefenseStore();
  let rep = await store.getReport(session.id, baseUrl(req));
  if (!rep) rep = await store.buildAndSaveReportSkeleton(session.id, baseUrl(req));
  const systemRecommendation = rep?.report?.explainability?.recommendation || 'review';
  const agreed =
    systemRecommendation === 'approve'
      ? decision === 'approve'
      : systemRecommendation === 'reject'
      ? decision === 'reject'
      : true;

  await logEvent(session.id, role, req.user.id, 'copilot_decision_logged', {
    officerDecision: decision,
    systemRecommendation,
    agreedWithCopilot: agreed,
    note: String(note || '').slice(0, 500),
  });

  const updated = await store.buildAndSaveReportSkeleton(session.id, baseUrl(req));
  res.json({
    ok: true,
    agreedWithCopilot: agreed,
    systemRecommendation,
    report: updated,
  });
});
