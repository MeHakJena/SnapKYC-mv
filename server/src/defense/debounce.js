// Debounce + de-duplication engine for live defense alerts.
// - Single spikes are NOT surfaced live (they remain in defense_events / the post-call report).
// - Only raises an alert if >= requiredHits of the last windowSize samples fail for that reasonCode.
// - Never creates a duplicate alert for the same reasonCode within dedupWindowMs (30 s);
//   instead updates the existing alert's count, confidence, and offset.

/** @typedef {import('./types.js').DetectorResult} DetectorResult */
/** @typedef {import('./types.js').DefenseLayer} DefenseLayer */

export class DebounceEngine {
  /**
   * @param {Object} [options]
   * @param {number} [options.windowSize=5]
   * @param {number} [options.requiredHits=3]
   * @param {number} [options.dedupWindowMs=30000]
   */
  constructor(options = {}) {
    this.windowSize = options.windowSize ?? 5;
    this.requiredHits = options.requiredHits ?? 3;
    this.dedupWindowMs = options.dedupWindowMs ?? 30000;

    /** @type {Map<string, boolean[]>} key = `${detector}:${reasonCode}` */
    this.windows = new Map();

    /**
     * Active/recent alerts indexed by reasonCode.
     * @type {Map<string, { alertId: string, lastTimestampMs: number, occurrenceCount: number, status: string }>}
     */
    this.recentAlerts = new Map();
  }

  /**
   * Advance sliding windows for a detector evaluation and return whether an alert should be
   * created or updated.
   *
   * @param {DetectorResult} result
   * @param {DefenseLayer} layer
   * @returns {{ type: "none" } | { type: "create", result: DetectorResult, layer: DefenseLayer } | { type: "update", alertId: string, result: DetectorResult, layer: DefenseLayer, occurrenceCount: number }}
   */
  process(result, layer) {
    const detectorPrefix = `${result.detector}:`;

    // Record false for any other reasonCode tracked for this same detector on this frame,
    // so alternating / passing frames advance all windows accurately.
    for (const [key, ring] of this.windows.entries()) {
      if (!key.startsWith(detectorPrefix)) continue;
      const code = key.slice(detectorPrefix.length);
      if (result.passed || code !== result.reasonCode) {
        ring.push(false);
        if (ring.length > this.windowSize) ring.shift();
      }
    }

    if (result.passed || !result.severity) {
      return { type: 'none' };
    }

    const key = `${result.detector}:${result.reasonCode}`;
    const ring = this.windows.get(key) || [];
    ring.push(true);
    if (ring.length > this.windowSize) ring.shift();
    this.windows.set(key, ring);

    const hits = ring.filter(Boolean).length;
    if (hits < this.requiredHits) {
      return { type: 'none' };
    }

    const existing = this.recentAlerts.get(result.reasonCode);
    const withinDedup =
      existing && result.timestampMs - existing.lastTimestampMs <= this.dedupWindowMs;

    if (withinDedup) {
      existing.lastTimestampMs = result.timestampMs;
      existing.occurrenceCount += 1;
      return {
        type: 'update',
        alertId: existing.alertId,
        result,
        layer,
        occurrenceCount: existing.occurrenceCount,
      };
    }

    return { type: 'create', result, layer };
  }

  /**
   * Record an alert created in storage so subsequent hits within dedupWindowMs update it.
   * @param {string} reasonCode
   * @param {string} alertId
   * @param {number} timestampMs
   */
  markAlertCreated(reasonCode, alertId, timestampMs) {
    this.recentAlerts.set(reasonCode, {
      alertId,
      lastTimestampMs: timestampMs,
      occurrenceCount: 1,
      status: 'open',
    });
  }
}
