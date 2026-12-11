// Post-call 1:N identity deduplication against previous sessions' face embeddings
// and a fraud watchlist table.
import { defenseConfig } from '../../../config/defense.config.js';
import { cosineSimilarity } from './faceMatch.js';

/**
 * Create the identity_dedupe Detector.
 * @returns {import('../types.js').Detector}
 */
export function createIdentityDedupeDetector() {
  const cfg = defenseConfig.detectors.dedupe;

  return {
    name: 'identity_dedupe',
    layer: 'biometric',
    mode: 'post_call',
    sampleKinds: ['dedupe'],
    version: '1.0.0',

    async analyze(ctx, sample) {
      if (!sample || sample.kind !== 'dedupe') {
        throw new Error('identity_dedupe expects a dedupe sample');
      }

      const timestampMs = sample.timestampMs || 0;
      const { embedding, priorEmbeddings = [], watchlist = [] } = sample.data || {};
      if (!Array.isArray(embedding) || embedding.length === 0) {
        return {
          detector: 'identity_dedupe',
          version: '1.0.0',
          score: 0,
          passed: true,
          severity: null,
          reasonCode: 'DEDUPE_SKIPPED_NO_EMBEDDING',
          message: 'No face embedding available for 1:N deduplication',
          suggestedAction: null,
          evidence: {},
          timestampMs,
        };
      }

      // 1. Fraud watchlist check (critical)
      let bestWatch = null;
      for (const w of watchlist) {
        if (!Array.isArray(w.embedding)) continue;
        const sim = cosineSimilarity(embedding, w.embedding);
        if (!bestWatch || sim > bestWatch.similarity) {
          bestWatch = { id: w.id, label: w.label, reason: w.reason, similarity: sim };
        }
      }
      if (bestWatch && bestWatch.similarity >= cfg.minCosineSimilarity) {
        return {
          detector: 'identity_dedupe',
          version: '1.0.0',
          score: cfg.watchlistScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'WATCHLIST_HIT',
          message: `Face matches fraud watchlist entry "${bestWatch.label}" (${bestWatch.reason})`,
          suggestedAction: 'Do not approve — escalate to fraud/compliance team immediately',
          evidence: { match: bestWatch, threshold: cfg.minCosineSimilarity },
          timestampMs,
        };
      }

      // 2. 1:N duplicate identity check across previous sessions
      let bestPrior = null;
      for (const p of priorEmbeddings) {
        if (p.session_id === ctx.sessionId || !Array.isArray(p.embedding)) continue;
        const sim = cosineSimilarity(embedding, p.embedding);
        if (!bestPrior || sim > bestPrior.similarity) {
          bestPrior = { matchedSessionId: p.session_id, similarity: sim };
        }
      }
      if (bestPrior && bestPrior.similarity >= cfg.minCosineSimilarity) {
        return {
          detector: 'identity_dedupe',
          version: '1.0.0',
          score: cfg.duplicateScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'DUPLICATE_IDENTITY_1TON',
          message: `Face matches an earlier KYC session (${bestPrior.matchedSessionId.slice(0, 8)}, similarity ${bestPrior.similarity})`,
          suggestedAction: 'Review earlier session to confirm this is not multi-account abuse',
          evidence: { match: bestPrior, threshold: cfg.minCosineSimilarity },
          timestampMs,
        };
      }

      return {
        detector: 'identity_dedupe',
        version: '1.0.0',
        score: 0.05,
        passed: true,
        severity: null,
        reasonCode: 'IDENTITY_DEDUPE_CLEAR',
        message: 'No watchlist hit or 1:N duplicate face found',
        suggestedAction: null,
        evidence: {
          checkedWatchlist: watchlist.length,
          checkedPriorSessions: priorEmbeddings.length,
        },
        timestampMs,
      };
    },
  };
}
