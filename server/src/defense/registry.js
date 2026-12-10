// Registry for pluggable defense detectors.
// Keeps detection uniform across live, post-call, and metadata checks.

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
  list(mode = null) {
    const all = Array.from(this.detectors.values());
    if (!mode) return all;
    return all.filter((d) => d.mode === mode || d.mode === 'both');
  }

  /**
   * Run all live frame detectors sequentially (predictable memory footprint).
   * @param {SessionContext} ctx
   * @param {import('./types.js').FrameSample} sample
   * @returns {Promise<Array<{ detector: Detector, result: DetectorResult }>>}
   */
  async runLiveFrame(ctx, sample) {
    const out = [];
    for (const detector of this.list('live')) {
      const result = await detector.analyze(ctx, sample);
      if (result) out.push({ detector, result });
    }
    return out;
  }
}
