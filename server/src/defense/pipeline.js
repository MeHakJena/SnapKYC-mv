// Session defense pipeline: connects the bounded frame sampler, detector registry,
// debounce/de-dup engine, DB store, and officer-only alert callback.
import { defenseConfig } from '../../config/defense.config.js';
import { DebounceEngine } from './debounce.js';
import { FrameSampler } from './sampler.js';
import { encodeRgbToJpeg } from './image.js';
import { createDefenseStore } from './store.js';

/**
 * Create a per-call SessionDefensePipeline instance.
 */
export function createSessionPipeline({
  sessionId,
  agentId = null,
  registry,
  store = createDefenseStore(),
  onAlert = () => {},
  baseUrl = '',
  startedAtMs = Date.now(),
  config = defenseConfig,
}) {
  const ctx = { sessionId, startedAtMs, agentId };
  const debounce = new DebounceEngine(config.debounce);

  const sampler = new FrameSampler({
    targetFps: config.sampleFps,
    maxQueueSize: config.workerQueueMaxSize,
    onFrame: async (frame) => {
      const sample = {
        kind: 'frame',
        frameId: frame.frameId,
        width: frame.width,
        height: frame.height,
        rgb: frame.rgb,
        timestampMs: frame.timestampMs,
      };

      const outputs = await registry.runLiveFrame(ctx, sample);
      for (const { detector, result } of outputs) {
        try {
          await store.saveDefenseEvent(sessionId, detector.layer, detector.mode, result);
        } catch (err) {
          console.warn(`[defense] failed to persist event for ${sessionId}:`, err.message);
        }

        const decision = debounce.process(result, detector.layer);
        if (decision.type === 'none') continue;

        let thumbKey = null;
        if (decision.type === 'create') {
          try {
            const jpeg = encodeRgbToJpeg(sample.rgb, sample.width, sample.height, 75);
            thumbKey = await store.saveThumbnail(sessionId, jpeg);
          } catch (err) {
            console.warn(`[defense] thumbnail save failed for ${sessionId}:`, err.message);
          }
          const alert = await store.createAlert(sessionId, detector.layer, result, thumbKey, baseUrl);
          debounce.markAlertCreated(result.reasonCode, alert.alertId, result.timestampMs);
          onAlert(alert);
        } else if (decision.type === 'update') {
          const alert = await store.updateAlert(
            decision.alertId,
            sessionId,
            detector.layer,
            result,
            decision.occurrenceCount,
            null,
            baseUrl
          );
          onAlert(alert);
        }
      }
    },
  });

  return {
    sessionId,
    /** Enqueue a downscaled RGB24 frame; rate-limited to 3-4 fps with bounded queue. */
    pushFrame({ rgb, width, height, timestampMs }) {
      const offsetMs = typeof timestampMs === 'number' ? timestampMs : Date.now() - startedAtMs;
      return sampler.push({ rgb, width, height, timestampMs: offsetMs }, offsetMs);
    },
    flush() {
      return sampler.flush();
    },
    async finalize() {
      await sampler.flush();
      sampler.close();
      return store.buildAndSaveReportSkeleton(sessionId, baseUrl);
    },
    close() {
      sampler.close();
    },
  };
}
