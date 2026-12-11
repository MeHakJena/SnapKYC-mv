import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { initDb } from '../../src/db.js';
import { config } from '../../src/config.js';
import { createApp } from '../../src/app.js';
import {
  verifyVerhoeff,
  appendVerhoeffDigit,
  isValidPan,
  parseMaskedAadhaar,
  extractIdFieldsFromText,
} from '../../src/defense/detectors/verhoeff.js';
import { createDocOcrDetector } from '../../src/defense/detectors/docOcr.js';
import { createAadhaarEkycStubDetector } from '../../src/defense/detectors/aadhaarEkycStub.js';
import {
  initFaceMatchModel,
  cosineSimilarity,
  createFaceMatchDetector,
} from '../../src/defense/detectors/faceMatch.js';
import {
  nameSimilarity,
  normalizeDob,
  createIdentityDataMatchDetector,
} from '../../src/defense/detectors/nameMatch.js';
import { createIdentityDedupeDetector } from '../../src/defense/detectors/identityDedupe.js';

describe('Phase 3 unit tests — document OCR, Verhoeff, PAN, eKYC STUB', () => {
  it('validates 12-digit Aadhaar Verhoeff checksums and masked Aadhaar', () => {
    const valid = appendVerhoeffDigit('99990000123');
    expect(verifyVerhoeff(valid)).toBe(true);
    // Flip last digit -> checksum must fail
    const flippedLast = valid.slice(0, 11) + String((Number(valid[11]) + 1) % 10);
    expect(verifyVerhoeff(flippedLast)).toBe(false);

    const masked = parseMaskedAadhaar('Aadhaar No: XXXX XXXX 1234');
    expect(masked).toEqual({ masked: true, display: 'XXXX XXXX 1234', last4: '1234' });
  });

  it('validates PAN format regex and extracts structured fields', () => {
    expect(isValidPan('ABCDE1234F')).toBe(true);
    expect(isValidPan('ABC1E1234F')).toBe(false);

    const validAadhaar = appendVerhoeffDigit('23456789012');
    const fields = extractIdFieldsFromText(
      `Government of India\nMehak Jena\nDOB: 14/08/1998\n${validAadhaar.slice(0, 4)} ${validAadhaar.slice(4, 8)} ${validAadhaar.slice(8)}`
    );
    expect(fields.docType).toBe('aadhaar');
    expect(fields.dob).toBe('14/08/1998');
    expect(fields.idLast4).toBe(validAadhaar.slice(8));
  });

  it('doc_ocr flags bad Aadhaar checksum and invalid PAN, accepts masked Aadhaar & valid PAN', async () => {
    const det = createDocOcrDetector();
    const ctx = { sessionId: 's-doc', startedAtMs: 0 };

    const validAadhaar = appendVerhoeffDigit('55551111222');
    const badAadhaar = validAadhaar.slice(0, 11) + String((Number(validAadhaar[11]) + 3) % 10);

    const failVerhoeff = await det.analyze(ctx, {
      kind: 'document',
      timestampMs: 500,
      data: { rawText: `Rohan Verma\nDOB: 01/01/1995\n${badAadhaar}` },
    });
    expect(failVerhoeff.passed).toBe(false);
    expect(failVerhoeff.severity).toBe('critical');
    expect(failVerhoeff.reasonCode).toBe('AADHAAR_CHECKSUM_INVALID');

    const badPan = await det.analyze(ctx, {
      kind: 'document',
      timestampMs: 600,
      data: { rawText: 'Income Tax Department\nMehak Jena', claimedPan: 'NOTAPAN12' },
    });
    expect(badPan.passed).toBe(false);
    expect(badPan.reasonCode).toBe('PAN_FORMAT_INVALID');

    const maskedRes = await det.analyze(ctx, {
      kind: 'document',
      timestampMs: 700,
      data: { rawText: 'Government of India\nPriya Nair\nXXXX XXXX 4321' },
    });
    expect(maskedRes.passed).toBe(true);
    expect(maskedRes.reasonCode).toBe('MASKED_AADHAAR_DETECTED');
  });

  it('STUB_aadhaar_ekyc clearly identifies itself as STUB and validates structure', async () => {
    const det = createAadhaarEkycStubDetector();
    expect(det.name).toContain('STUB');

    const missing = await det.analyze({ sessionId: 's1' }, { kind: 'ekyc', timestampMs: 100, data: {} });
    expect(missing.passed).toBe(false);
    expect(missing.message).toContain('[STUB]');
    expect(missing.evidence.stub).toBe(true);

    const ok = await det.analyze(
      { sessionId: 's1' },
      { kind: 'ekyc', timestampMs: 200, data: { xml: '<OfflinePaperlessKyc><Signature/></OfflinePaperlessKyc>' } }
    );
    expect(ok.passed).toBe(true);
    expect(ok.reasonCode).toBe('STUB_EKYC_STRUCTURE_OK');
  });
});

describe('Phase 3 unit tests — name/DOB consistency, 1:1 face match, 1:N dedupe', () => {
  it('identity_data_match handles Indian transliteration, initials, DOB, and last-4 mismatches', async () => {
    expect(nameSimilarity('Preeya Sharma', 'Priya Sarma')).toBeGreaterThanOrEqual(0.95);
    expect(nameSimilarity('Mehak J', 'Mehak Jena')).toBeGreaterThanOrEqual(0.9);
    expect(nameSimilarity('Arjun Kapoor', 'Sunita Verma')).toBeLessThan(0.5);
    expect(normalizeDob('14/08/1998')).toBe('1998-08-14');

    const det = createIdentityDataMatchDetector();
    const ctx = { sessionId: 's-data' };

    const ok = await det.analyze(ctx, {
      kind: 'identity_compare',
      timestampMs: 100,
      data: {
        extracted: { name: 'Preeya Sharma', dob: '14/08/1998', idLast4: '4321' },
        expected: { name: 'Priya Sarma', dob: '1998-08-14', idLast4: '4321' },
      },
    });
    expect(ok.passed).toBe(true);

    const badLast4 = await det.analyze(ctx, {
      kind: 'identity_compare',
      timestampMs: 200,
      data: {
        extracted: { name: 'Priya Sarma', dob: '1998-08-14', idLast4: '9999' },
        expected: { name: 'Priya Sarma', dob: '1998-08-14', idLast4: '4321' },
      },
    });
    expect(badLast4.passed).toBe(false);
    expect(badLast4.severity).toBe('critical');
    expect(badLast4.reasonCode).toBe('ID_LAST4_MISMATCH');

    const badName = await det.analyze(ctx, {
      kind: 'identity_compare',
      timestampMs: 300,
      data: {
        extracted: { name: 'Vikram Rathore', dob: '1998-08-14', idLast4: '4321' },
        expected: { name: 'Priya Sarma', dob: '1998-08-14', idLast4: '4321' },
      },
    });
    expect(badName.passed).toBe(false);
    expect(badName.reasonCode).toBe('NAME_MISMATCH');
  });

  it('face_match_1to1 loads MobileFaceNet ONNX model and distinguishes match vs mismatch', async () => {
    const { session, loadMs } = await initFaceMatchModel();
    expect(session).toBeTruthy();
    expect(loadMs).toBeGreaterThanOrEqual(0);

    const det = createFaceMatchDetector();
    const embA = new Array(512).fill(0);
    embA[0] = 0.8;
    embA[1] = 0.6;
    const embB = new Array(512).fill(0);
    embB[10] = 1.0;

    expect(cosineSimilarity(embA, embA)).toBeCloseTo(1, 3);
    expect(cosineSimilarity(embA, embB)).toBe(0);

    const match = await det.analyze(
      { sessionId: 's-fm' },
      { kind: 'face_pair', timestampMs: 100, data: { liveEmbedding: embA, idEmbedding: embA } }
    );
    expect(match.passed).toBe(true);
    expect(match.reasonCode).toBe('FACE_MATCH_OK');

    const mismatch = await det.analyze(
      { sessionId: 's-fm' },
      { kind: 'face_pair', timestampMs: 200, data: { liveEmbedding: embA, idEmbedding: embB } }
    );
    expect(mismatch.passed).toBe(false);
    expect(mismatch.severity).toBe('critical');
    expect(mismatch.reasonCode).toBe('FACE_MISMATCH');
  });

  it('identity_dedupe catches fraud watchlist hits and 1:N duplicate embeddings', async () => {
    const det = createIdentityDedupeDetector();
    const emb = new Array(512).fill(0);
    emb[5] = 1;

    const watchHit = await det.analyze(
      { sessionId: 'sess-new' },
      {
        kind: 'dedupe',
        timestampMs: 100,
        data: {
          embedding: emb,
          watchlist: [{ id: 'w1', label: 'Known Impersonator', reason: 'Repeat spoofing', embedding: emb }],
          priorEmbeddings: [],
        },
      }
    );
    expect(watchHit.passed).toBe(false);
    expect(watchHit.severity).toBe('critical');
    expect(watchHit.reasonCode).toBe('WATCHLIST_HIT');

    const dupHit = await det.analyze(
      { sessionId: 'sess-new' },
      {
        kind: 'dedupe',
        timestampMs: 200,
        data: {
          embedding: emb,
          watchlist: [],
          priorEmbeddings: [{ session_id: 'sess-old-999', embedding: emb }],
        },
      }
    );
    expect(dupHit.passed).toBe(false);
    expect(dupHit.severity).toBe('warning');
    expect(dupHit.reasonCode).toBe('DUPLICATE_IDENTITY_1TON');

    const clear = await det.analyze(
      { sessionId: 'sess-new' },
      { kind: 'dedupe', timestampMs: 300, data: { embedding: emb, watchlist: [], priorEmbeddings: [] } }
    );
    expect(clear.passed).toBe(true);
    expect(clear.reasonCode).toBe('IDENTITY_DEDUPE_CLEAR');
  });
});

describe('Phase 3 HTTP E2E acceptance (Capture ID, eKYC STUB, watchlist, report)', () => {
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

  it('officer captures ID, flags mismatched/invalid details ONLY for officer, checks eKYC stub, and sees documentChecks in report', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'agent1', password: config.demoPassword });
    const agentBearer = `Bearer ${loginRes.body.token}`;

    const create = await request(app)
      .post('/api/customer/sessions')
      .send({ consent: true, location: { lat: 28.47, lng: 77.33 } });
    expect(create.status).toBe(201);
    const { sessionId, secret } = create.body;

    // Deliberately invalid Aadhaar checksum + wrong last4
    const validAadhaar = appendVerhoeffDigit('44445555666');
    const badAadhaar = validAadhaar.slice(0, 11) + String((Number(validAadhaar[11]) + 2) % 10);

    const capRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/capture-id`)
      .set('Authorization', agentBearer)
      .send({
        rawText: `Government of India\nTotally Different Name\nDOB: 01/01/1990\n${badAadhaar}`,
      });
    expect(capRes.status).toBe(200);
    expect(capRes.body.ok).toBe(true);
    expect(Array.isArray(capRes.body.results)).toBe(true);
    expect(capRes.body.results.some((r) => r.reasonCode === 'AADHAAR_CHECKSUM_INVALID')).toBe(true);

    // Officer alerts include critical document/identity findings
    const alertsRes = await request(app)
      .get(`/api/defense/sessions/${sessionId}/alerts`)
      .set('Authorization', agentBearer);
    expect(alertsRes.status).toBe(200);
    expect(alertsRes.body.some((a) => a.severity === 'critical')).toBe(true);

    // Customer status MUST NOT expose alerts, scores, or document failure codes
    const custStatus = await request(app)
      .get(`/api/customer/sessions/${sessionId}`)
      .set('x-session-secret', secret);
    expect(custStatus.status).toBe(200);
    expect(custStatus.body.alerts).toBeUndefined();
    expect(custStatus.body.documentChecks).toBeUndefined();

    // eKYC stub endpoint works
    const ekycRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/ekyc-check`)
      .set('Authorization', agentBearer)
      .send({ qrPayload: 'UIDAI_SECURE_QR_SAMPLE_PAYLOAD_123456' });
    expect(ekycRes.status).toBe(200);
    expect(ekycRes.body.result.detector).toBe('STUB_aadhaar_ekyc');

    // Watchlist add + list works for staff
    const wlPost = await request(app)
      .post('/api/defense/watchlist')
      .set('Authorization', agentBearer)
      .send({ label: 'Test Fraudster', reason: 'Synthetic test case' });
    expect(wlPost.status).toBe(201);

    // Finalize report and confirm documentChecks appear in the Phase 3 report skeleton
    const repRes = await request(app)
      .post(`/api/defense/sessions/${sessionId}/report`)
      .set('Authorization', agentBearer);
    expect(repRes.status).toBe(200);
    expect(repRes.body.report.schemaVersion).toBe('1.0.0-phase3');
    expect(Array.isArray(repRes.body.report.documentChecks)).toBe(true);
    expect(repRes.body.report.documentChecks.length).toBeGreaterThanOrEqual(1);
  });
});
