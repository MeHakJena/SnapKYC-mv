// Optional AI-generated summary STRICTLY grounded in structured report JSON.
// Off by default unless LLM_SUMMARY_ENABLED=true and an API key is configured.
import { defenseConfig } from '../../config/defense.config.js';

const SYSTEM_PROMPT = [
  'You are an audit report summarizer for video KYC compliance officers.',
  'STRICT RULE: Summarize ONLY facts, numbers, detector names, alerts, challenges, and decisions explicitly present in the provided JSON.',
  'FORBIDDEN: Do not infer, speculate, invent findings, or mention checks not explicitly in the JSON.',
  'Write 3-5 clear, concise sentences suitable for compliance review.',
].join(' ');

function compactReportForPrompt(reportJson) {
  return {
    sessionId: reportJson.sessionId,
    trustTier: reportJson.trustTier,
    summary: reportJson.summary,
    explainability: {
      recommendation: reportJson.explainability?.recommendation,
      riskScore: reportJson.explainability?.riskScore,
      hardFails: reportJson.explainability?.hardFails,
      topFactors: reportJson.explainability?.topFactors,
    },
    firedDetectors: reportJson.firedDetectors,
    challenges: (reportJson.challenges || []).map((c) => ({
      type: c.type,
      passed: c.result?.passed,
      reason: c.result?.reason,
      latencyMs: c.latencyMs,
    })),
    documentChecks: (reportJson.documentChecks || []).map((d) => ({
      docType: d.docType,
      checks: d.checks,
    })),
    officerDecision: reportJson.officerDecision,
  };
}

/**
 * Optionally generate an "AI-generated summary" paragraph strictly from structured report JSON.
 * Never throws or blocks report creation.
 */
export async function generateGroundedAiSummary(reportJson, { cfg = defenseConfig.llmSummary, fetchFn = fetch } = {}) {
  const baseMeta = {
    label: 'AI-generated summary',
    enabled: false,
    provider: cfg.provider || 'none',
    text: null,
  };

  if (!cfg?.enabled) return baseMeta;
  const compact = JSON.stringify(compactReportForPrompt(reportJson));

  try {
    if (cfg.provider === 'openai' && cfg.openaiApiKey) {
      const res = await fetchFn('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.openaiApiKey}`,
        },
        body: JSON.stringify({
          model: cfg.openaiModel,
          temperature: 0,
          max_tokens: 220,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: `Report JSON:\n${compact}` },
          ],
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs || 6000),
      });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content?.trim() || null;
      return { ...baseMeta, enabled: Boolean(text), text };
    }

    if (cfg.provider === 'gemini' && cfg.geminiApiKey) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.geminiModel)}:generateContent?key=${encodeURIComponent(cfg.geminiApiKey)}`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `${SYSTEM_PROMPT}\n\nReport JSON:\n${compact}` }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 220 },
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs || 6000),
      });
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
      return { ...baseMeta, enabled: Boolean(text), text };
    }
  } catch (err) {
    return { ...baseMeta, error: err.message };
  }

  return baseMeta;
}
