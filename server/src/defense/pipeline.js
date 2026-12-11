// Session defense pipeline: connects the bounded frame sampler, detector registry,
// single-shot metadata/IP context evaluation, WebRTC stats drift, active challenges,
// Phase 3 document OCR + 1:1 face match + 1:N dedupe, debounce engine, and officer alerts.
import { defenseConfig } from '../../config/defense.config.js';
import { DebounceEngine } from './debounce.js';
import { FrameSampler } from './sampler.js';
import { decodeJpegToRgb, encodeRgbToJpeg, fitWidth, resizeRgb } from './image.js';
import { createDefenseStore } from './store.js';
import { clearActiveChallenge, processFrameForChallenge } from './challenges.js';
import { extractEmbeddingFromRgb } from './detectors/faceMatch.js';

/**
 * Create a per-call SessionDefensePipeline instance.
 */
export function createSessionPipeline({
  sessionId,
  agentId = null,
  session = null,
  registry,
  store = createDefenseStore(),
  onAlert = () => {},
  baseUrl = '',
  startedAtMs = Date.now(),
  config = defenseConfig,
}) {
  const ctx = { sessionId, startedAtMs, agentId, session };
  const debounce = new DebounceEngine(config.debounce);
  let latestGoodFrame = null;
  const maxPostCallFrames = config.maxPostCallFrames || 24;
  const collectedFrames = [];
  let frameCounter = 0;

  async function raiseSingleShotResult(detector, result, thumbBuffer = null) {
    await store.saveDefenseEvent(sessionId, detector.layer, detector.mode, result).catch(() => {});
    if (!result.passed && result.severity) {
      let thumbKey = null;
      if (thumbBuffer) {
        thumbKey = await store.saveThumbnail(sessionId, thumbBuffer).catch(() => null);
      }
      const alert = await store.createAlert(sessionId, detector.layer, result, thumbKey, baseUrl);
      onAlert(alert);
    }
  }

  async function handleContinuousResult(detector, result, frameSample = null) {
    try {
      await store.saveDefenseEvent(sessionId, detector.layer, detector.mode, result);
    } catch (err) {
      console.warn(`[defense] failed to persist event for ${sessionId}:`, err.message);
    }

    const decision = debounce.process(result, detector.layer);
    if (decision.type === 'none') return;

    let thumbKey = null;
    if (decision.type === 'create') {
      if (frameSample?.rgb) {
        try {
          const jpeg = encodeRgbToJpeg(frameSample.rgb, frameSample.width, frameSample.height, 75);
          thumbKey = await store.saveThumbnail(sessionId, jpeg);
        } catch (err) {
          console.warn(`[defense] thumbnail save failed for ${sessionId}:`, err.message);
        }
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
        faces: null,
      };

      const outputs = await registry.runLiveFrame(ctx, sample);
      for (const { detector, result } of outputs) {
        await handleContinuousResult(detector, result, sample);
      }

      if (sample.faces?.length === 1) {
        latestGoodFrame = {
          rgb: sample.rgb,
          width: sample.width,
          height: sample.height,
          box: sample.faces[0],
          timestampMs: sample.timestampMs,
        };
      }
      frameCounter += 1;
      if (sample.rgb && (collectedFrames.length < maxPostCallFrames || frameCounter % 2 === 0)) {
        // Keep compact 160px RGB keyframes (~57 KB each) so 12 frames use < 0.7 MB total RAM
        const kfDim = fitWidth(sample.width, sample.height, 160);
        const keyframe = {
          rgb: resizeRgb(sample.rgb, sample.width, sample.height, kfDim.width, kfDim.height),
          width: kfDim.width,
          height: kfDim.height,
          box: sample.faces?.[0] || null,
          timestampMs: sample.timestampMs,
        };
        if (collectedFrames.length < maxPostCallFrames) {
          collectedFrames.push(keyframe);
        } else {
          const slot = frameCounter % maxPostCallFrames;
          collectedFrames[slot] = keyframe;
        }
      }
      await processFrameForChallenge(sessionId, sample, baseUrl).catch((err) => {
        console.warn(`[defense] challenge check error (${sessionId}):`, err.message);
      });
    },
  });

  return {
    sessionId,
    /** Enqueue a downscaled RGB24 frame; rate-limited to 3-4 fps with bounded queue. */
    pushFrame({ rgb, width, height, timestampMs }) {
      const offsetMs = typeof timestampMs === 'number' ? timestampMs : Date.now() - startedAtMs;
      return sampler.push({ rgb, width, height, timestampMs: offsetMs }, offsetMs);
    },

    /** Evaluate single-shot join metadata + IP context immediately (no 3/5 wait). */
    async evaluateJoin({ metadata = {}, ip = '', sessionRow = null, timestampMs }) {
      const offsetMs = typeof timestampMs === 'number' ? timestampMs : Date.now() - startedAtMs;
      const evalCtx = { ...ctx, session: sessionRow || ctx.session };
      const results = [];

      const metaOutputs = await registry.runForSample(evalCtx, {
        kind: 'metadata',
        data: metadata,
        timestampMs: offsetMs,
      });
      const ctxOutputs = await registry.runForSample(evalCtx, {
        kind: 'context',
        data: { ip, lat: evalCtx.session?.lat, lng: evalCtx.session?.lng },
        timestampMs: offsetMs,
      });

      for (const { detector, result } of [...metaOutputs, ...ctxOutputs]) {
        results.push(result);
        await raiseSingleShotResult(detector, result);
      }
      return results;
    },

    /** Evaluate periodic WebRTC stats sample through the debounce engine. */
    async evaluateStats({ stats = {}, timestampMs }) {
      const offsetMs = typeof timestampMs === 'number' ? timestampMs : Date.now() - startedAtMs;
      const outputs = await registry.runForSample(ctx, {
        kind: 'stats',
        data: stats,
        timestampMs: offsetMs,
      });
      for (const { detector, result } of outputs) {
        await handleContinuousResult(detector, result, null);
      }
      return outputs.map((o) => o.result);
    },

    /**
     * Phase 3: Capture ID document, run OCR + format check, name/DOB comparison,
     * and 1:1 biometric face match against live video / provided live image.
     */
    async captureAndVerifyDocument({
      imageBuffer = null,
      rawText = null,
      claimedPan = null,
      liveImageBuffer = null,
      liveEmbedding = null,
      idEmbedding = null,
      sessionRow = null,
      timestampMs,
    }) {
      const offsetMs = typeof timestampMs === 'number' ? timestampMs : Date.now() - startedAtMs;
      const s = sessionRow || ctx.session;
      const results = [];

      let documentKey = null;
      if (imageBuffer) {
        documentKey = await store.saveIdDocumentFile(sessionId, imageBuffer);
      }

      // 1. Document OCR + format checks
      const docDet = registry.detectors.get('doc_ocr');
      let docRes = null;
      if (docDet) {
        docRes = await docDet.analyze(ctx, {
          kind: 'document',
          data: { imageBuffer, rawText, claimedPan },
          timestampMs: offsetMs,
        });
        results.push(docRes);
        await raiseSingleShotResult(docDet, docRes, imageBuffer);

        await store.saveDocumentCheck({
          sessionId,
          docType: docRes.evidence?.docType || 'unknown',
          documentKey,
          ocrFields: {
            name: docRes.evidence?.name || null,
            dob: docRes.evidence?.dob || null,
            pan: docRes.evidence?.pan || null,
            idLast4: docRes.evidence?.idLast4 || null,
          },
          checks: docRes.evidence?.checks || {},
        });
      }

      // 2. Identity data consistency (name + DOB + last4 vs SnapKYC profile)
      const dataDet = registry.detectors.get('identity_data_match');
      if (dataDet && docRes && s) {
        const cmpRes = await dataDet.analyze(ctx, {
          kind: 'identity_compare',
          data: {
            extracted: {
              name: docRes.evidence?.name,
              dob: docRes.evidence?.dob,
              idLast4: docRes.evidence?.idLast4,
            },
            expected: {
              name: s.kyc_name,
              dob: s.kyc_dob,
              idLast4: s.id_last4,
            },
          },
          timestampMs: offsetMs,
        });
        results.push(cmpRes);
        await raiseSingleShotResult(dataDet, cmpRes);
      }

      // 3. 1:1 Face Match (live face vs captured ID document face)
      const faceDet = registry.detectors.get('face_match_1to1');
      if (faceDet) {
        let resolvedLiveEmb = liveEmbedding;
        if (!resolvedLiveEmb && liveImageBuffer) {
          const liveRgb = decodeJpegToRgb(liveImageBuffer);
          const ext = await extractEmbeddingFromRgb(liveRgb.rgb, liveRgb.width, liveRgb.height);
          resolvedLiveEmb = ext.embedding;
        } else if (!resolvedLiveEmb && latestGoodFrame) {
          const ext = await extractEmbeddingFromRgb(
            latestGoodFrame.rgb,
            latestGoodFrame.width,
            latestGoodFrame.height,
            latestGoodFrame.box
          );
          resolvedLiveEmb = ext.embedding;
        }

        let resolvedIdEmb = idEmbedding;
        if (!resolvedIdEmb && imageBuffer) {
          try {
            const idRgb = decodeJpegToRgb(imageBuffer);
            const ext = await extractEmbeddingFromRgb(idRgb.rgb, idRgb.width, idRgb.height);
            resolvedIdEmb = ext.embedding;
          } catch {}
        }

        if (resolvedLiveEmb) {
          await store.saveFaceEmbedding({ sessionId, source: 'live', embedding: resolvedLiveEmb }).catch(() => {});
        }
        if (resolvedIdEmb) {
          await store.saveFaceEmbedding({ sessionId, source: 'id_document', embedding: resolvedIdEmb }).catch(() => {});
        }

        const matchRes = await faceDet.analyze(ctx, {
          kind: 'face_pair',
          data: { liveEmbedding: resolvedLiveEmb, idEmbedding: resolvedIdEmb },
          timestampMs: offsetMs,
        });
        results.push(matchRes);
        await raiseSingleShotResult(faceDet, matchRes, imageBuffer);
      }

      return { documentKey, results };
    },

    /** Evaluate Aadhaar Offline eKYC XML / Secure QR (STUB interface). */
    async verifyEkycArtifact({ xml, qrPayload, timestampMs }) {
      const offsetMs = typeof timestampMs === 'number' ? timestampMs : Date.now() - startedAtMs;
      const det = registry.detectors.get('STUB_aadhaar_ekyc');
      if (!det) return null;
      const res = await det.analyze(ctx, {
        kind: 'ekyc',
        data: { xml, qrPayload },
        timestampMs: offsetMs,
      });
      await raiseSingleShotResult(det, res);
      return res;
    },

    flush() {
      return sampler.flush();
    },

    async finalize({ recordingFrames = null } = {}) {
      await sampler.flush();
      sampler.close();
      clearActiveChallenge(sessionId);
      registry.detectors.get('webrtc_stats')?.clearSession?.(sessionId);

      // Phase 5: Post-call deepfake suite (frame classifier stub, frequency artifacts, ID drift, rPPG)
      const seqFrames = Array.isArray(recordingFrames) && recordingFrames.length > 0 ? recordingFrames : collectedFrames;
      if (seqFrames.length > 0) {
        try {
          const postOutputs = await registry.runPostCall(ctx, {
            kind: 'frame_sequence',
            data: { frames: seqFrames },
            timestampMs: Math.max(0, Date.now() - startedAtMs),
          });
          for (const { detector, result } of postOutputs) {
            await raiseSingleShotResult(detector, result);
          }
        } catch (err) {
          console.warn(`[defense] post-call deepfake job error (${sessionId}):`, err.message);
        }
      }

      // Post-call 1:N deduplication + fraud watchlist check
      const dedupeDet = registry.detectors.get('identity_dedupe');
      if (dedupeDet) {
        try {
          let embeddings = await store.listSessionEmbeddings(sessionId);
          let liveEmb = embeddings.find((e) => e.source === 'live')?.embedding || null;
          if (!liveEmb && latestGoodFrame) {
            const ext = await extractEmbeddingFromRgb(
              latestGoodFrame.rgb,
              latestGoodFrame.width,
              latestGoodFrame.height,
              latestGoodFrame.box
            );
            if (ext.embedding) {
              liveEmb = ext.embedding;
              await store.saveFaceEmbedding({ sessionId, source: 'live', embedding: liveEmb });
            }
          }
          if (liveEmb) {
            const [priorEmbeddings, watchlist] = await Promise.all([
              store.listPriorLiveEmbeddings(sessionId),
              store.listWatchlist(),
            ]);
            const dedupeRes = await dedupeDet.analyze(ctx, {
              kind: 'dedupe',
              data: { embedding: liveEmb, priorEmbeddings, watchlist },
              timestampMs: Math.max(0, Date.now() - startedAtMs),
            });
            await raiseSingleShotResult(dedupeDet, dedupeRes);
          }
        } catch (err) {
          console.warn(`[defense] post-call dedupe error (${sessionId}):`, err.message);
        }
      }

      collectedFrames.length = 0;
      latestGoodFrame = null;
      return store.buildAndSaveReportSkeleton(sessionId, baseUrl);
    },

    close() {
      sampler.close();
      collectedFrames.length = 0;
      latestGoodFrame = null;
      clearActiveChallenge(sessionId);
      registry.detectors.get('webrtc_stats')?.clearSession?.(sessionId);
    },
  };
}
