// Persistence layer for defense_events, alerts, officer_actions, and defense_reports.
// Uses the backend Postgres pool (service role / direct DB) and Supabase Storage for thumbnails.
import crypto from 'node:crypto';
import { query as defaultQuery, getSession as defaultGetSession } from '../db.js';
import {
  saveFile as defaultSaveFile,
  viewUrl as defaultViewUrl,
  readFileBuffer as defaultReadFileBuffer,
} from '../storage.js';
import { evaluateSessionRisk } from './riskEngine.js';
import { buildDefenseReportPdf } from './pdfReport.js';
import { generateGroundedAiSummary } from './llmSummary.js';

const SEVERITY_ORDER = { info: 1, warning: 2, critical: 3 };

/**
 * Create a defense storage adapter. Dependencies are injectable for clean testing.
 */
export function createDefenseStore(deps = {}) {
  const query = deps.query || defaultQuery;
  const getSession = deps.getSession || defaultGetSession;
  const saveFile = deps.saveFile || defaultSaveFile;
  const viewUrl = deps.viewUrl || defaultViewUrl;
  const readFileBuffer = deps.readFileBuffer || defaultReadFileBuffer;

  async function saveDefenseEvent(sessionId, layer, mode, result) {
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO defense_events
        (id, session_id, detector, layer, mode, version, score, passed, severity, reason_code, message, suggested_action, evidence, timestamp_ms, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        id,
        sessionId,
        result.detector,
        layer,
        mode,
        result.version,
        result.score,
        result.passed,
        result.severity || null,
        result.reasonCode,
        result.message,
        result.suggestedAction || null,
        JSON.stringify(result.evidence || {}),
        Math.round(result.timestampMs || 0),
        new Date(),
      ]
    );
    return id;
  }

  async function saveThumbnail(sessionId, jpegBuffer) {
    if (!jpegBuffer) return null;
    const key = `${sessionId}/defense-alert-${Date.now()}-${crypto.randomInt(1000, 9999)}.jpg`;
    await saveFile(key, jpegBuffer, 'image/jpeg');
    return key;
  }

  async function createAlert(sessionId, layer, result, thumbnailKey, baseUrl = '') {
    const alertId = crypto.randomUUID();
    const now = new Date();
    const tOffsetMs = Math.round(result.timestampMs || 0);
    await query(
      `INSERT INTO alerts
        (id, session_id, severity, layer, detector, reason_code, message, confidence, suggested_action, evidence_thumbnail_key, t_offset_ms, status, occurrence_count, last_seen_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14,$14)`,
      [
        alertId,
        sessionId,
        result.severity,
        layer,
        result.detector,
        result.reasonCode,
        result.message,
        result.score,
        result.suggestedAction || null,
        thumbnailKey || null,
        tOffsetMs,
        'open',
        1,
        now,
      ]
    );
    const evidenceThumbnailUrl = thumbnailKey ? await viewUrl(thumbnailKey, baseUrl) : null;
    return {
      sessionId,
      alertId,
      severity: result.severity,
      layer,
      detector: result.detector,
      reasonCode: result.reasonCode,
      message: result.message,
      confidence: result.score,
      suggestedAction: result.suggestedAction || null,
      evidenceThumbnailUrl,
      tOffsetMs,
      status: 'open',
      occurrenceCount: 1,
    };
  }

  async function updateAlert(alertId, sessionId, layer, result, occurrenceCount, thumbnailKey = null, baseUrl = '') {
    const now = new Date();
    const tOffsetMs = Math.round(result.timestampMs || 0);
    const { rows } = await query(
      `UPDATE alerts
       SET severity = $2,
           message = $3,
           confidence = $4,
           suggested_action = $5,
           t_offset_ms = $6,
           occurrence_count = $7,
           evidence_thumbnail_key = COALESCE(evidence_thumbnail_key, $8),
           last_seen_at = $9,
           updated_at = $9
       WHERE id = $1
       RETURNING id, status, evidence_thumbnail_key`,
      [
        alertId,
        result.severity,
        result.message,
        result.score,
        result.suggestedAction || null,
        tOffsetMs,
        occurrenceCount,
        thumbnailKey || null,
        now,
      ]
    );
    const row = rows[0] || {};
    const finalKey = row.evidence_thumbnail_key || thumbnailKey || null;
    const evidenceThumbnailUrl = finalKey ? await viewUrl(finalKey, baseUrl) : null;
    return {
      sessionId,
      alertId,
      severity: result.severity,
      layer,
      detector: result.detector,
      reasonCode: result.reasonCode,
      message: result.message,
      confidence: result.score,
      suggestedAction: result.suggestedAction || null,
      evidenceThumbnailUrl,
      tOffsetMs,
      status: row.status || 'open',
      occurrenceCount,
    };
  }

  async function listAlerts(sessionId, baseUrl = '') {
    const { rows } = await query(
      `SELECT id, session_id, severity, layer, detector, reason_code, message, confidence,
              suggested_action, evidence_thumbnail_key, t_offset_ms, status, occurrence_count,
              last_seen_at, created_at
       FROM alerts WHERE session_id = $1 ORDER BY created_at DESC`,
      [sessionId]
    );
    return Promise.all(
      rows.map(async (r) => ({
        sessionId: r.session_id,
        alertId: r.id,
        severity: r.severity,
        layer: r.layer,
        detector: r.detector,
        reasonCode: r.reason_code,
        message: r.message,
        confidence: r.confidence,
        suggestedAction: r.suggested_action,
        evidenceThumbnailUrl: r.evidence_thumbnail_key ? await viewUrl(r.evidence_thumbnail_key, baseUrl) : null,
        tOffsetMs: r.t_offset_ms,
        status: r.status,
        occurrenceCount: r.occurrence_count,
        lastSeenAt: r.last_seen_at,
        createdAt: r.created_at,
      }))
    );
  }

  async function listDefenseEvents(sessionId) {
    const { rows } = await query(
      `SELECT id, detector, layer, mode, version, score, passed, severity, reason_code,
              message, suggested_action, evidence, timestamp_ms, created_at
       FROM defense_events WHERE session_id = $1 ORDER BY timestamp_ms ASC, created_at ASC`,
      [sessionId]
    );
    return rows.map((r) => ({
      ...r,
      evidence: typeof r.evidence === 'string' ? JSON.parse(r.evidence) : r.evidence,
    }));
  }

  async function listOfficerActions(sessionId) {
    const { rows } = await query(
      `SELECT id, alert_id, officer_id, action, reason, created_at
       FROM officer_actions WHERE session_id = $1 ORDER BY created_at ASC`,
      [sessionId]
    );
    return rows;
  }

  async function saveIdDocumentFile(sessionId, jpegBuffer) {
    if (!jpegBuffer) return null;
    const key = `${sessionId}/id-doc-${Date.now()}-${crypto.randomInt(1000, 9999)}.jpg`;
    await saveFile(key, jpegBuffer, 'image/jpeg');
    await query('UPDATE sessions SET id_document_key = $2, updated_at = $3 WHERE id = $1', [
      sessionId,
      key,
      new Date(),
    ]);
    return key;
  }

  async function saveDocumentCheck({ sessionId, docType, documentKey = null, ocrFields = {}, checks = {} }) {
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO document_checks (id, session_id, doc_type, document_key, ocr_fields, checks, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, sessionId, docType || 'unknown', documentKey, JSON.stringify(ocrFields), JSON.stringify(checks), new Date()]
    );
    return id;
  }

  async function listDocumentChecks(sessionId, baseUrl = '') {
    const { rows } = await query(
      `SELECT id, doc_type, document_key, ocr_fields, checks, created_at
       FROM document_checks WHERE session_id = $1 ORDER BY created_at DESC`,
      [sessionId]
    );
    return Promise.all(
      rows.map(async (r) => {
        const parsedChecks = typeof r.checks === 'string' ? JSON.parse(r.checks) : r.checks || {};
        return {
          id: r.id,
          docType: r.doc_type,
          documentUrl: r.document_key ? await viewUrl(r.document_key, baseUrl) : null,
          ocrFields: typeof r.ocr_fields === 'string' ? JSON.parse(r.ocr_fields) : r.ocr_fields,
          checks: parsedChecks,
          retakeCount: parsedChecks.retakeCount ?? 0,
          reasonCodes: parsedChecks.reasonCodes || [],
          createdAt: r.created_at,
        };
      })
    );
  }

  async function saveFaceEmbedding({ sessionId, source, embedding }) {
    if (!Array.isArray(embedding) || !embedding.length) return null;
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO face_embeddings (id, session_id, source, embedding, created_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [id, sessionId, source, JSON.stringify(embedding), new Date()]
    );
    return id;
  }

  async function listSessionEmbeddings(sessionId) {
    const { rows } = await query(
      `SELECT id, source, embedding, created_at FROM face_embeddings WHERE session_id = $1 ORDER BY created_at DESC`,
      [sessionId]
    );
    return rows.map((r) => ({
      ...r,
      embedding: typeof r.embedding === 'string' ? JSON.parse(r.embedding) : r.embedding,
    }));
  }

  async function listPriorLiveEmbeddings(excludeSessionId) {
    const { rows } = await query(
      `SELECT session_id, embedding FROM face_embeddings
       WHERE source = 'live' AND session_id <> $1
       ORDER BY created_at DESC LIMIT 200`,
      [excludeSessionId]
    );
    return rows.map((r) => ({
      session_id: r.session_id,
      embedding: typeof r.embedding === 'string' ? JSON.parse(r.embedding) : r.embedding,
    }));
  }

  async function addWatchlistEntry({ label, idHash = null, embedding = null, reason }) {
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO fraud_watchlist (id, label, id_hash, embedding, reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, label, idHash, embedding ? JSON.stringify(embedding) : null, reason, new Date()]
    );
    return { id, label, reason };
  }

  async function listWatchlist() {
    const { rows } = await query(
      `SELECT id, label, id_hash, embedding, reason, created_at FROM fraud_watchlist ORDER BY created_at DESC LIMIT 200`
    );
    return rows.map((r) => ({
      ...r,
      embedding: typeof r.embedding === 'string' ? JSON.parse(r.embedding) : r.embedding,
    }));
  }

  async function recordOfficerAction({ sessionId, alertId, officerId, action, reason = '' }) {
    if (!['acknowledge', 'dismiss'].includes(action)) {
      throw new Error('Action must be acknowledge or dismiss');
    }
    const cleanReason = String(reason || '').trim().slice(0, 500);
    if (action === 'dismiss' && !cleanReason) {
      throw new Error('Dismissing an alert requires a reason');
    }

    const nextStatus = action === 'acknowledge' ? 'acknowledged' : 'dismissed';
    const now = new Date();
    const { rows } = await query(
      `UPDATE alerts SET status = $2, updated_at = $3 WHERE id = $1 AND session_id = $4 RETURNING id`,
      [alertId, nextStatus, now, sessionId]
    );
    if (!rows.length) return null;

    const actionId = crypto.randomUUID();
    await query(
      `INSERT INTO officer_actions (id, session_id, alert_id, officer_id, action, reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [actionId, sessionId, alertId, officerId, action, cleanReason || null, now]
    );

    return { actionId, alertId, status: nextStatus, action, reason: cleanReason || null, officerId, createdAt: now };
  }

  async function listChallenges(sessionId) {
    const { rows } = await query(
      `SELECT id, type, payload, issued_at, expires_at, response, result, latency_ms, used
       FROM challenges WHERE session_id = $1 ORDER BY issued_at ASC`,
      [sessionId]
    );
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
      result: typeof r.result === 'string' ? JSON.parse(r.result) : r.result,
      latencyMs: r.latency_ms,
      used: r.used,
      issuedAt: r.issued_at,
      expiresAt: r.expires_at,
    }));
  }

  async function buildAndSaveReportSkeleton(sessionId, baseUrl = '') {
    const session = await getSession(sessionId);
    if (!session) return null;

    const [events, alerts, officerActions, documentChecks, challenges] = await Promise.all([
      listDefenseEvents(sessionId),
      listAlerts(sessionId, baseUrl),
      listOfficerActions(sessionId),
      listDocumentChecks(sessionId, baseUrl),
      listChallenges(sessionId),
    ]);

    let maxSeverity = 'none';
    for (const a of alerts) {
      if ((SEVERITY_ORDER[a.severity] || 0) > (SEVERITY_ORDER[maxSeverity] || 0)) {
        maxSeverity = a.severity;
      }
    }

    const firedMap = new Map();
    for (const ev of events) {
      if (ev.passed) continue;
      const cur = firedMap.get(ev.detector);
      if (!cur) {
        firedMap.set(ev.detector, {
          detector: ev.detector,
          layer: ev.layer,
          mode: ev.mode,
          reasonCode: ev.reason_code,
          severity: ev.severity || 'warning',
          maxScore: ev.score,
          hits: 1,
          message: ev.message,
        });
      } else {
        cur.hits += 1;
        if (ev.score > cur.maxScore) {
          cur.maxScore = ev.score;
          cur.reasonCode = ev.reason_code;
          cur.severity = ev.severity || cur.severity;
          cur.message = ev.message;
        }
      }
    }
    const firedDetectors = Array.from(firedMap.values());
    const postCallAnalysis = events
      .filter((e) => e.mode === 'post_call')
      .map((e) => ({
        detector: e.detector,
        version: e.version,
        score: e.score,
        passed: e.passed,
        severity: e.severity,
        reasonCode: e.reason_code,
        message: e.message,
        evidence: e.evidence,
      }));

    // Phase 6: Risk Fusion + SHAP-style explainability + check-by-check table
    const explainability = evaluateSessionRisk({ events, alerts, challenges });

    // Recording SHA-256 integrity hash (prefer precomputed hash from upload event to avoid re-downloading video)
    let recordingSha256 = null;
    if (session.recording_key) {
      const { rows: recEvs } = await query(
        `SELECT detail FROM events WHERE session_id = $1 AND action = 'recording_saved' ORDER BY created_at DESC LIMIT 1`,
        [sessionId]
      ).catch(() => ({ rows: [] }));
      const recDetail =
        recEvs[0]?.detail && (typeof recEvs[0].detail === 'string' ? JSON.parse(recEvs[0].detail) : recEvs[0].detail);
      if (recDetail?.sha256) {
        recordingSha256 = recDetail.sha256;
      } else if (!process.env.SUPABASE_URL) {
        try {
          const recBuf = await readFileBuffer(session.recording_key);
          if (recBuf?.length) {
            recordingSha256 = crypto.createHash('sha256').update(recBuf).digest('hex');
          }
        } catch {}
      }
    }

    const identityChecks = events
      .filter((e) => ['face_match_1to1', 'identity_data_match', 'identity_dedupe'].includes(e.detector))
      .map((e) => ({
        detector: e.detector,
        score: e.score,
        passed: e.passed,
        reasonCode: e.reason_code,
        message: e.message,
        evidence: e.evidence,
      }));

    const flagTimeline = alerts.map((a) => ({
      alertId: a.alertId,
      tOffsetMs: a.tOffsetMs,
      severity: a.severity,
      reasonCode: a.reasonCode,
      detector: a.detector,
      message: a.message,
      status: a.status,
      evidenceThumbnailUrl: a.evidenceThumbnailUrl || null,
    }));

    const finalDecision = session.reviewer_decision || session.agent_decision || null;
    const systemRec = explainability.recommendation;
    const agreedWithCopilot =
      finalDecision === null
        ? null
        : systemRec === 'approve'
        ? finalDecision === 'approve'
        : systemRec === 'reject'
        ? finalDecision === 'reject'
        : true; // 'review' leaves judgment to officer

    const { rows: decisionLogs } = await query(
      `SELECT actor_id, detail, created_at FROM events
       WHERE session_id = $1 AND action = 'copilot_decision_logged'
       ORDER BY created_at DESC LIMIT 5`,
      [sessionId]
    ).catch(() => ({ rows: [] }));

    const sessionDetails = {
      status: session.status,
      agentId: session.agent_id,
      agentDecision: session.agent_decision || null,
      agentNote: session.agent_note || null,
      reviewerId: session.reviewer_id,
      reviewerDecision: session.reviewer_decision || null,
      reviewerReason: session.reviewer_reason || null,
      kycName: session.kyc_name,
      idLast4: session.id_last4,
      inIndia: session.in_india,
      locationPlace: session.location_place || null,
      idDocumentUrl: session.id_document_key ? await viewUrl(session.id_document_key, baseUrl) : null,
      createdAt: session.created_at,
    };

    const reportJson = {
      schemaVersion: '1.0.0-phase6',
      sessionId,
      generatedAt: new Date().toISOString(),
      trustTier: explainability.trustTier,
      sessionInfo: sessionDetails,
      sessionDetails,
      summary: {
        recommendation: explainability.recommendation,
        riskScore: explainability.riskScore,
        riskTier: explainability.riskTier,
        totalEvents: events.length,
        flaggedEvents: events.filter((e) => !e.passed).length,
        alertsCount: alerts.length,
        openAlerts: alerts.filter((a) => a.status === 'open').length,
        documentChecksCount: documentChecks.length,
        challengesCount: challenges.length,
        firedDetectorsCount: firedDetectors.length,
        maxSeverity,
      },
      explainability,
      checkTable: explainability.checkTable,
      flagTimeline,
      firedDetectors,
      postCallAnalysis,
      alerts,
      officerActions,
      challenges,
      documentChecks,
      identityChecks,
      officerDecision: {
        systemRecommendation: systemRec,
        agentDecision: session.agent_decision || null,
        agentNote: session.agent_note || null,
        reviewerDecision: session.reviewer_decision || null,
        reviewerReason: session.reviewer_reason || null,
        agreedWithCopilot,
        logs: decisionLogs.map((l) => ({
          officerId: l.actor_id,
          detail: typeof l.detail === 'string' ? JSON.parse(l.detail) : l.detail,
          at: l.created_at,
        })),
      },
      audit: {
        recordingKey: session.recording_key || null,
        recordingSha256,
        idDocumentKey: session.id_document_key || null,
        trustTier: explainability.trustTier,
      },
      events,
    };

    reportJson.aiSummary = await generateGroundedAiSummary(reportJson);

    const serialized = JSON.stringify(reportJson);
    const sha256Hash = crypto.createHash('sha256').update(serialized).digest('hex');
    reportJson.audit.reportSha256 = sha256Hash;
    const now = new Date();

    let pdfKey = null;
    try {
      const pdfBuffer = buildDefenseReportPdf(reportJson, sha256Hash);
      pdfKey = `${sessionId}/defense-report-${sha256Hash.slice(0, 8)}.pdf`;
      await saveFile(pdfKey, pdfBuffer, 'application/pdf');
    } catch (err) {
      console.warn(`[defense] PDF generation/upload failed for ${sessionId}:`, err.message);
      pdfKey = null;
    }

    const { rows: existing } = await query('SELECT session_id FROM defense_reports WHERE session_id = $1', [sessionId]);
    if (existing.length) {
      await query(
        `UPDATE defense_reports SET report_json = $2, pdf_key = COALESCE($3, pdf_key), sha256_hash = $4, generated_at = $5 WHERE session_id = $1`,
        [sessionId, JSON.stringify(reportJson), pdfKey, sha256Hash, now]
      );
    } else {
      await query(
        `INSERT INTO defense_reports (session_id, report_json, pdf_key, sha256_hash, generated_at)
         VALUES ($1,$2,$3,$4,$5)`,
        [sessionId, JSON.stringify(reportJson), pdfKey, sha256Hash, now]
      );
    }

    const pdfUrl = pdfKey ? await viewUrl(pdfKey, baseUrl).catch(() => null) : null;
    return { sessionId, report: reportJson, pdfKey, pdfUrl, sha256Hash, generatedAt: now };
  }

  async function getReport(sessionId, baseUrl = '') {
    const { rows } = await query(
      `SELECT session_id, report_json, pdf_key, sha256_hash, generated_at
       FROM defense_reports WHERE session_id = $1`,
      [sessionId]
    );
    if (!rows.length) return null;
    const r = rows[0];
    const pdfUrl = r.pdf_key ? await viewUrl(r.pdf_key, baseUrl).catch(() => null) : null;
    return {
      sessionId: r.session_id,
      report: typeof r.report_json === 'string' ? JSON.parse(r.report_json) : r.report_json,
      pdfKey: r.pdf_key,
      pdfUrl,
      sha256Hash: r.sha256_hash,
      generatedAt: r.generated_at,
    };
  }

  return {
    saveDefenseEvent,
    saveThumbnail,
    createAlert,
    updateAlert,
    listAlerts,
    listDefenseEvents,
    listOfficerActions,
    saveIdDocumentFile,
    saveDocumentCheck,
    listDocumentChecks,
    listChallenges,
    saveFaceEmbedding,
    listSessionEmbeddings,
    listPriorLiveEmbeddings,
    addWatchlistEntry,
    listWatchlist,
    recordOfficerAction,
    buildAndSaveReportSkeleton,
    getReport,
  };
}
