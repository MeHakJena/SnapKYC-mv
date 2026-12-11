// Phase 6 risk engine: config-driven hard-fail rules + fused logistic risk score
// with additive SHAP-style baseline-centered per-feature contributions.
import { defenseConfig } from '../../config/defense.config.js';

function sigmoid(z) {
  if (z > 20) return 1;
  if (z < -20) return 0;
  return 1 / (1 + Math.exp(-z));
}

/**
 * Aggregate raw defense events into a check-by-check summary table (one row per detector).
 */
export function buildCheckTable(events = []) {
  const byDetector = new Map();
  for (const ev of events) {
    const key = ev.detector;
    const prev = byDetector.get(key);
    if (!prev) {
      byDetector.set(key, {
        detector: ev.detector,
        layer: ev.layer,
        mode: ev.mode,
        version: ev.version,
        score: Number(ev.score ?? 0),
        passed: Boolean(ev.passed),
        severity: ev.severity || null,
        reasonCode: ev.reason_code || ev.reasonCode,
        message: ev.message,
        hits: 1,
        failedHits: ev.passed ? 0 : 1,
      });
    } else {
      prev.hits += 1;
      if (!ev.passed) prev.failedHits += 1;
      // Keep the highest-risk observation for this detector
      if ((ev.score ?? 0) >= prev.score || (!ev.passed && prev.passed)) {
        prev.score = Number(Math.max(prev.score, Number(ev.score ?? 0)).toFixed(4));
        prev.passed = prev.passed && Boolean(ev.passed);
        prev.severity = ev.severity || prev.severity;
        if (!ev.passed) {
          prev.reasonCode = ev.reason_code || ev.reasonCode;
          prev.message = ev.message;
        }
      }
    }
  }
  return Array.from(byDetector.values());
}

/**
 * Compute fused risk score (0..100), hard-fail overrides, SHAP-style feature contributions,
 * and a co-pilot recommendation ("approve" | "review" | "reject").
 */
export function evaluateSessionRisk({ events = [], alerts = [], challenges = [] }, riskCfg = defenseConfig.riskEngine) {
  const checkTable = buildCheckTable(events);
  const hardSet = new Set(riskCfg.hardFailReasonCodes || []);
  const hardFails = [];
  const seenHard = new Set();

  const registerHard = (source, reasonCode, detector, message) => {
    if (!reasonCode || !hardSet.has(reasonCode) || seenHard.has(reasonCode)) return;
    seenHard.add(reasonCode);
    hardFails.push({ source, reasonCode, detector, message });
  };

  for (const row of checkTable) {
    if (!row.passed) registerHard('detector', row.reasonCode, row.detector, row.message);
  }
  for (const a of alerts) {
    if (a.status !== 'dismissed') {
      registerHard('alert', a.reasonCode || a.reason_code, a.detector, a.message);
    }
  }
  for (const ch of challenges) {
    if (ch.result && ch.result.passed === false) {
      const code = `${String(ch.type || '').toUpperCase()}_CHALLENGE_FAILED`;
      if (hardSet.has(code)) registerHard('challenge', code, ch.type, ch.result.reason || 'Challenge failed');
    }
  }

  const baseline = Number(riskCfg.baselineFeatureScore ?? 0.1);
  let linearScore = Number(riskCfg.intercept ?? -1.65);
  const contributions = [];

  for (const row of checkTable) {
    const weight = Number(riskCfg.weights?.[row.detector] ?? riskCfg.defaultWeight ?? 1.4);
    const featureVal = Number(Math.max(0, Math.min(1, row.score ?? 0)));
    const delta = Number((featureVal - baseline).toFixed(4));
    const shapValue = Number((weight * delta).toFixed(4));
    linearScore += shapValue;
    contributions.push({
      feature: row.detector,
      layer: row.layer,
      featureValue: featureVal,
      baseline,
      weight,
      shapValue,
      passed: row.passed,
      reasonCode: row.reasonCode,
    });
  }

  contributions.sort((a, b) => Math.abs(b.shapValue) - Math.abs(a.shapValue));

  const logisticProb = sigmoid(linearScore);
  let riskScore = Math.round(logisticProb * 100);
  if (hardFails.length > 0) {
    riskScore = Math.max(riskScore, 85);
  }

  let recommendation = 'review';
  if (hardFails.length > 0 || riskScore >= (riskCfg.rejectMinScore ?? 70)) {
    recommendation = 'reject';
  } else if (riskScore <= (riskCfg.approveMaxScore ?? 34)) {
    recommendation = 'approve';
  }

  const riskTier =
    riskScore >= 75 ? 'critical' : riskScore >= 50 ? 'high' : riskScore >= 35 ? 'medium' : 'low';

  return {
    trustTier: riskCfg.trustTierNotice || 'web trust tier: no device attestation available',
    recommendation,
    officerMustDecide: true,
    riskScore,
    riskTier,
    rawLinearScore: Number(linearScore.toFixed(4)),
    hardFails,
    featureContributions: contributions,
    topFactors: contributions.slice(0, 5),
    checkTable,
  };
}
