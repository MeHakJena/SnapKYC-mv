// Rate-limited frame sampler with a bounded latest-only queue (max 1-2 items).
// Always analyzes the newest frame and drops stale intermediate frames so memory stays flat.

export class FrameSampler {
  /**
   * @param {Object} options
   * @param {number} [options.targetFps=3.5]
   * @param {number} [options.maxQueueSize=2]
   * @param {(frame: any) => Promise<void>} options.onFrame
   */
  constructor({ targetFps = 3.5, maxQueueSize = 2, onFrame }) {
    this.minIntervalMs = Math.round(1000 / Math.max(0.5, targetFps));
    this.maxQueueSize = Math.max(1, Math.min(2, maxQueueSize));
    this.onFrame = onFrame;

    this.lastAcceptedAt = -Infinity;
    this.queue = [];
    this.processing = false;
    this.closed = false;
    this.frameCounter = 0;
    this.droppedCount = 0;
    this.idleResolvers = [];
  }

  /**
   * Push a raw frame candidate into the bounded queue if the fps interval has elapsed.
   * @param {Object} frameData
   * @param {number} [timestampMs]
   * @returns {boolean} true if enqueued, false if skipped by fps cap or closed
   */
  push(frameData, timestampMs = Date.now()) {
    if (this.closed) return false;
    if (timestampMs - this.lastAcceptedAt < this.minIntervalMs) {
      return false;
    }
    this.lastAcceptedAt = timestampMs;

    // Bounded queue: drop oldest stale frame if queue is full so we always analyze the latest.
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
      this.droppedCount += 1;
    }

    this.frameCounter += 1;
    this.queue.push({ ...frameData, frameId: this.frameCounter });
    this.#drain();
    return true;
  }

  async #drain() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        // Always pull the latest frame or FIFO within 1-2 items (max 2 means at most 1 waiting)
        const next = this.queue.shift();
        await this.onFrame(next);
      }
    } finally {
      this.processing = false;
      if (this.queue.length === 0) {
        const waiters = this.idleResolvers.splice(0);
        waiters.forEach((resolve) => resolve());
      }
    }
  }

  /** Wait until currently queued frames finish processing (used by tests & simulation). */
  flush() {
    if (!this.processing && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  close() {
    this.closed = true;
    this.queue.length = 0;
    const waiters = this.idleResolvers.splice(0);
    waiters.forEach((resolve) => resolve());
  }
}
