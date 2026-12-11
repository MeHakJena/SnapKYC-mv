#!/usr/bin/env node
// Offline defense simulation CLI: feeds any local video file through the real
// SnapKYC defense pipeline (sampler -> detectors -> debounce -> DB -> JSON report).
// Usage: node scripts/simulateSession.js <path-to-video> [sessionId]
import crypto from 'node:crypto';
import { initDb, query } from '../src/db.js';
import { initFaceCountModel } from '../src/defense/detectors/faceCount.js';
import { simulateVideoFile } from '../src/defense/simulate.js';

const videoPath = process.argv[2];
if (!videoPath) {
  console.error('Usage: node scripts/simulateSession.js <video-file> [session-id]');
  process.exit(1);
}

const sessionId = process.argv[3] || crypto.randomUUID();
const now = new Date();

await initDb();
const { loadMs } = await initFaceCountModel();
console.log(`[simulate] ONNX face_count model ready in ${loadMs} ms`);

// Ensure a parent session row exists so FK constraints pass cleanly.
await query(
  `INSERT INTO sessions (id, customer_secret_hash, status, kyc_name, agent_id, defense_enabled, created_at, updated_at)
   VALUES ($1, $2, 'in_call', 'Simulated Customer', 'agent1', TRUE, $3, $3)
   ON CONFLICT (id) DO NOTHING`,
  [sessionId, 'sim-secret-hash', now]
);

const result = await simulateVideoFile({ videoPath, sessionId });
console.log(
  JSON.stringify(
    {
      sessionId: result.sessionId,
      framesDecoded: result.framesDecoded,
      detectorScores: result.detectorScores,
      firedDetectors: result.firedDetectors,
      postCallAnalysis: result.postCallAnalysis,
      alertsRaisedOrUpdated: result.alerts.length,
      reportSummary: result.report?.report?.summary,
      recommendation: result.report?.report?.explainability?.recommendation,
      riskScore: result.report?.report?.explainability?.riskScore,
      report: result.report?.report,
    },
    null,
    2
  )
);
