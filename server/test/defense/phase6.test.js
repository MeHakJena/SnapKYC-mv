import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { initDb } from '../../src/db.js';
import { config } from '../../src/config.js';
import { defenseConfig } from '../../config/defense.config.js';
import { createApp } from '../../src/app.js';
import { evaluateSessionRisk } from '../../src/defense/riskEngine.js';
import { buildDefenseReportPdf } from '../../src/defense/pdfReport.js';
import { generateGroundedAiSummary } from '../../src/defense/llmSummary.js';

describe('Phase 6 unit tests — Risk engine, SHAP attribution, PDF export, grounded AI summary', () => {
  it('computes fused logistic risk, exact additive SHAP values, and approve/review/reject recommendations', () => {
    const clean = evaluateSessionRisk({
      events: [
        { detector: 'face_count', layer: 'biometric', mode: 'live', version: '1.0.0', score: 0.05, passed: true, reason_code: 'FACE_COUNT_OK', message: '1 face' },
        { detector: 'client_integrity', layer: 'injection', mode: 'live', version: '1.0.0', score: 0.02, passed: true, reason_code: 'CLIENT_INTEGRITY_OK', message: 'ok' },
        { detector: 'face_match_1to1', layer: 'biometric', mode: 'live', version: '1.0.0', score: 0.08, passed: true, reason_code: 'FACE_MATCH_OK', message: 'ok' },
      ],
    });
    expect(clean.recommendation).toBe('approve');
    expect(clean.riskScore).toBeLessThanOrEqual(34);
    expect(clean.hardFails.length).toBe(0);
    expect(clean.trustTier).toBe('web trust tier: no device attestation available');

    // Verify SHAP values sum cleanly with intercept to rawLinearScore
    const sumShap = clean.featureContributions.reduce((acc, f) => acc + f.shapValue, defenseConfig.riskEngine.intercept);
    expect(sumShap).toBeCloseTo(clean.rawLinearScore, 3);

    // Moderate non-hard-fail warning pushes score into "review" band
    const review = evaluateSessionRisk({
      events: [
        { detector: 'face_quality', layer: 'pad', mode: 'live', version: '1.0.0', score: 0.9, passed: false, reason_code: 'BLURRY_FACE', message: 'blur' },
        { detector: 'webrtc_stats', layer: 'injection', mode: 'live', version: '1.0.0', score: 0.85, passed: false, reason_code: 'FPS_JUMP', message: 'fps jump' },
      ],
    });
    expect(['review', 'reject']).toContain(review.recommendation);
    expect(review.riskScore).toBeGreaterThan(clean.riskScore);

    // Hard-fail rule overrides to reject (>= 85)
    const hardFail = evaluateSessionRisk({
      events: [
        { detector: 'client_integrity', layer: 'injection', mode: 'live', version: '1.0.0', score: 0.95, passed: false, severity: 'critical', reason_code: 'VIRTUAL_CAMERA_LABEL', message: 'OBS' },
      ],
    });
    expect(hardFail.recommendation).toBe('reject');
    expect(hardFail.riskScore).toBeGreaterThanOrEqual(85);
    expect(hardFail.hardFails[0].reasonCode).toBe('VIRTUAL_CAMERA_LABEL');
  });

  it('builds a valid multi-section %PDF-1.4 audit buffer containing trust tier and audit hash', () => {
    const sampleReport = {
      sessionId: 'sess-pdf-1234',
      generatedAt: '2026-12-11T00:00:00Z',
      trustTier: 'web trust tier: no device attestation available',
      summary: { totalEvents: 2, flaggedEvents: 1, alertsCount: 1, maxSeverity: 'critical' },
      sessionDetails: { kycName: 'Priya Nair', idLast4: '4321', status: 'rejected', inIndia: true, agentId: 'agent1', reviewerId: 'reviewer1' },
      explainability: {
        recommendation: 'reject',
        riskScore: 92,
        riskTier: 'critical',
        hardFails: [{ reasonCode: 'VIRTUAL_CAMERA_LABEL' }],
        topFactors: [{ feature: 'client_integrity', layer: 'injection', featureValue: 0.95, weight: 2.8, shapValue: 2.38, reasonCode: 'VIRTUAL_CAMERA_LABEL' }],
        checkTable: [{ detector: 'client_integrity', layer: 'injection', mode: 'live', version: '1.0.0', passed: false, score: 0.95, reasonCode: 'VIRTUAL_CAMERA_LABEL' }],
      },
      flagTimeline: [{ tOffsetMs: 120, severity: 'critical', reasonCode: 'VIRTUAL_CAMERA_LABEL', message: 'OBS Virtual Camera' }],
      challenges: [],
      documentChecks: [],
      officerDecision: { systemRecommendation: 'reject', agentDecision: 'reject', reviewerDecision: 'reject', agreedWithCopilot: true },
      audit: { recordingKey: 'sess/rec.webm', recordingSha256: 'abc123' },
    };

    const pdf = buildDefenseReportPdf(sampleReport, 'deadbeefhash');
    const txt = pdf.toString('utf8');
    expect(txt.startsWith('%PDF-1.4')).toBe(true);
    expect(txt).toContain('%%EOF');
    expect(txt).toContain('WEB TRUST TIER: NO DEVICE ATTESTATION AVAILABLE');
    expect(txt).toContain('VIRTUAL_CAMERA_LABEL');
    expect(txt).toContain('deadbeefhash');
  });

  it('keeps optional AI summary off by default and strictly grounds prompt when enabled', async () => {
    const off = await generateGroundedAiSummary({ sessionId: 's1' });
    expect(off.enabled).toBe(false);
    expect(off.label).toBe('AI-generated summary');
    expect(off.text).toBeNull();

    let capturedPrompt = '';
    const on = await generateGroundedAiSummary(
      { sessionId: 's1', trustTier: 'web trust tier: no device attestation available', firedDetectors: [] },
      {
        cfg: { enabled: true, provider: 'openai', openaiApiKey: 'sk-test', openaiModel: 'gpt-4o-mini', timeoutMs: 2000 },
        fetchFn: async (_url, opts) => {
          capturedPrompt = opts.body;
          return {
            ok: true,
            json: async () => ({ choices: [{ message: { content: 'Session s1 had zero fired detectors.' } }] }),
          };
        },
      }
    );
    expect(on.enabled).toBe(true);
    expect(on.label).toBe('AI-generated summary');
    expect(on.text).toContain('Session s1');
    expect(capturedPrompt).toContain('FORBIDDEN: Do not infer');
  });
});

describe('Phase 6 HTTP E2E acceptance (risk fusion, agreement log, PDF download, customer isolation)', () => {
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

  it('generates Phase 6 report, logs officer override vs co-pilot, and exports PDF for staff only', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'agent1', password: config.demoPassword });
    const agentBearer = `Bearer ${loginRes.body.token}`;

    const create = await request(app)
      .post('/api/customer/sessions')
      .send({ consent: true, location: { lat: 28.47, lng: 77.33 } });
    const { sessionId, secret, joinNonce } = create.body;

    // Trigger hard-fail virtual camera
    await request(app)
      .post(`/api/defense/sessions/${sessionId}/metadata`)
      .set('x-session-secret', secret)
      .send({
        sessionId,
        nonce: joinNonce,
        seq: 1,
        clientTs: Date.now(),
        metadata: { activeCameraLabel: 'OBS Virtual Camera', devices: [{ kind: 'videoinput', label: 'OBS Virtual Camera' }] },
      });

    // Generate Phase 6 report
    const repRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/report`)
      .set('Authorization', agentBearer);
    expect(repRes.status).toBe(200);
    expect(repRes.body.report.schemaVersion).toBe('1.0.0-phase6');
    expect(repRes.body.report.trustTier).toBe('web trust tier: no device attestation available');
    expect(repRes.body.report.explainability.recommendation).toBe('reject');
    expect(repRes.body.report.explainability.hardFails.some((h) => h.reasonCode === 'VIRTUAL_CAMERA_LABEL')).toBe(true);
    expect(repRes.body.sha256Hash).toMatch(/^[0-9a-f]{64}$/);
    expect(repRes.body.pdfUrl).toBeTruthy();

    // Officer decision log records override if officer approves against reject suggestion
    const logRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/decision-log`)
      .set('Authorization', agentBearer)
      .send({ decision: 'approve', role: 'agent', note: 'Manual override test' });
    expect(logRes.status).toBe(200);
    expect(logRes.body.systemRecommendation).toBe('reject');
    expect(logRes.body.agreedWithCopilot).toBe(false);

    // Staff can download PDF bytes directly
    const pdfRes = await request(app)
      .get(`/api/defense/sessions/${sessionId}/report.pdf?download=1`)
      .set('Authorization', agentBearer);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(pdfRes.body.toString('utf8').startsWith('%PDF-1.4')).toBe(true);

    // Unauthenticated PDF access blocked
    const noAuthPdf = await request(app).get(`/api/defense/sessions/${sessionId}/report.pdf`);
    expect(noAuthPdf.status).toBe(401);

    // Customer endpoint never leaks risk score, alerts, or PDF
    const custStatus = await request(app)
      .get(`/api/customer/sessions/${sessionId}`)
      .set('x-session-secret', secret);
    expect(custStatus.status).toBe(200);
    expect(custStatus.body.explainability).toBeUndefined();
    expect(custStatus.body.riskScore).toBeUndefined();
  });
});
