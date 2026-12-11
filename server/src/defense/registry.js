// Registry for pluggable defense detectors.
// Supports frame detectors ("live"), join metadata/context checks, and stats stream checks.

/** @typedef {import('./types.js').Detector} Detector */
/** @typedef {import('./types.js').SessionContext} SessionContext */
/** @typedef {import('./types.js').DetectorResult} DetectorResult */

export class DetectorRegistry {
  constructor() {
    /** @type {Map<string, Detector>} */
    this.detectors = new Map();
  }

  /** @param {Detector} detector */
  register(detector) {
    if (!detector?.name || typeof detector.analyze !== 'function') {
      throw new Error('Detector must expose a name and analyze()');
    }
    this.detectors.set(detector.name, detector);
  }

  /** @param {"live"|"post_call"|"both"} mode */
  list(mode = null, sampleKind = null) {
    const all = Array.from(this.detectors.values());
    return all.filter((d) => {
      const modeOk = !mode || d.mode === mode || d.mode === 'both';
      const kindOk = !sampleKind || !d.sampleKinds || d.sampleKinds.includes(sampleKind);
      return modeOk && kindOk;
    });
  }

  /**
   * Run all matching live detectors for a sample sequentially.
   * @param {SessionContext} ctx
   * @param {any} sample
   * @returns {Promise<Array<{ detector: Detector, result: DetectorResult }>>}
   */
  async runForSample(ctx, sample) {
    const out = [];
    for (const detector of this.list('live', sample.kind)) {
      const result = await detector.analyze(ctx, sample);
      if (result) out.push({ detector, result });
    }
    return out;
  }

  /** Backwards-compatible helper for Phase 1 callers. */
  runLiveFrame(ctx, sample) {
    return this.runForSample(ctx, sample);
  }

  /** Run all post_call detectors matching sample.kind. */
  async runPostCall(ctx, sample) {
    const out = [];
    for (const detector of this.list('post_call', sample.kind)) {
      const result = await detector.analyze(ctx, sample);
      if (result) out.push({ detector, result });
    }
    return out;
  }
}
