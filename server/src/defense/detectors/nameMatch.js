// Fuzzy, Indian-transliteration-aware name matching + DOB & ID last-4 consistency check.
import { defenseConfig } from '../../../config/defense.config.js';

const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'smt', 'kumari', 'md', 'mohd']);

/**
 * Normalize Indian names across common English transliteration variations:
 * e.g., Priya/Preeya, Meera/Mira, Kumar/Kumaar, Verma/Warma, Sharma/Sarma,
 * and initials like "Mehak J" vs "Mehak Jena".
 */
export function transliterateNormalize(str) {
  let s = String(str || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = s.split(' ').filter((t) => t && !HONORIFICS.has(t));
  return tokens.map((tok) =>
    tok
      .replace(/ph/g, 'f')
      .replace(/ksh/g, 'x')
      .replace(/sh/g, 's')
      .replace(/v/g, 'w')
      .replace(/ee/g, 'i')
      .replace(/oo/g, 'u')
      .replace(/aa/g, 'a')
      .replace(/th/g, 't')
      .replace(/dh/g, 'd')
      .replace(/bh/g, 'b')
      .replace(/(.)\1+/g, '$1')
  );
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function tokenSim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  // Handle single-letter initials: "j" matches "jena"
  if (a.length === 1 && b.startsWith(a)) return 0.9;
  if (b.length === 1 && a.startsWith(b)) return 0.9;
  const dist = levenshtein(a, b);
  return Math.max(0, 1 - dist / Math.max(a.length, b.length));
}

/**
 * Compute fuzzy, order-tolerant similarity in [0..1] between two Indian names.
 */
export function nameSimilarity(nameA, nameB) {
  const tokA = transliterateNormalize(nameA);
  const tokB = transliterateNormalize(nameB);
  if (!tokA.length || !tokB.length) return 0;

  const [shorter, longer] = tokA.length <= tokB.length ? [tokA, tokB] : [tokB, tokA];
  let sum = 0;
  for (const t of shorter) {
    let best = 0;
    for (const candidate of longer) {
      best = Math.max(best, tokenSim(t, candidate));
    }
    sum += best;
  }
  return Number((sum / shorter.length).toFixed(3));
}

export function normalizeDob(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[\/\-](\d{2})[\/\-](\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // DD/MM/YYYY or DD-MM-YYYY
  m = s.match(/^(\d{2})[\/\-](\d{2})[\/\-](\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

/**
 * Create the identity_data_match Detector.
 * @returns {import('../types.js').Detector}
 */
export function createIdentityDataMatchDetector() {
  const cfg = defenseConfig.detectors.identityMatch;

  return {
    name: 'identity_data_match',
    layer: 'data',
    mode: 'both',
    sampleKinds: ['identity_compare'],
    version: '1.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'identity_compare') {
        throw new Error('identity_data_match expects an identity_compare sample');
      }

      const timestampMs = sample.timestampMs || 0;
      const { extracted = {}, expected = {} } = sample.data || {};

      const nameSim = extracted.name && expected.name ? nameSimilarity(extracted.name, expected.name) : null;
      const extDob = normalizeDob(extracted.dob);
      const expDob = normalizeDob(expected.dob);
      const dobMatches = extDob && expDob ? extDob === expDob : null;
      const last4Matches =
        extracted.idLast4 && expected.idLast4
          ? String(extracted.idLast4) === String(expected.idLast4)
          : null;

      const evidence = {
        extractedName: extracted.name || null,
        expectedName: expected.name || null,
        nameSimilarity: nameSim,
        extractedDob: extDob,
        expectedDob: expDob,
        dobMatches,
        extractedLast4: extracted.idLast4 || null,
        expectedLast4: expected.idLast4 || null,
        last4Matches,
      };

      if (last4Matches === false) {
        return {
          detector: 'identity_data_match',
          version: '1.0.0',
          score: cfg.last4MismatchScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'ID_LAST4_MISMATCH',
          message: `ID last 4 digits on document (${extracted.idLast4}) do not match KYC profile (${expected.idLast4})`,
          suggestedAction: 'Confirm customer is presenting the same ID used during onboarding',
          evidence,
          timestampMs,
        };
      }

      if (dobMatches === false) {
        return {
          detector: 'identity_data_match',
          version: '1.0.0',
          score: cfg.dobMismatchScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'DOB_MISMATCH',
          message: `DOB on document (${extDob}) does not match KYC profile (${expDob})`,
          suggestedAction: 'Verify date of birth manually with the customer',
          evidence,
          timestampMs,
        };
      }

      if (nameSim !== null && nameSim < cfg.minNameSimilarity) {
        return {
          detector: 'identity_data_match',
          version: '1.0.0',
          score: cfg.nameMismatchScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'NAME_MISMATCH',
          message: `Name on ID ("${extracted.name}") differs from KYC profile ("${expected.name}")`,
          suggestedAction: 'Ask customer about spelling or name variation on the document',
          evidence,
          timestampMs,
        };
      }

      return {
        detector: 'identity_data_match',
        version: '1.0.0',
        score: nameSim !== null ? Number((1 - nameSim).toFixed(3)) : 0.05,
        passed: true,
        severity: null,
        reasonCode: 'IDENTITY_DATA_OK',
        message: 'Name, DOB, and ID details are consistent',
        suggestedAction: null,
        evidence,
        timestampMs,
      };
    },
  };
}
