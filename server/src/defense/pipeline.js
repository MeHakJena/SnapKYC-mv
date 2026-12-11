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
import { detectFacesOnRgb } from './detectors/faceCount.js';
import { compareUploadedCropWithLiveKitFrame, cropNormalizedBox } from './detectors/idCaptureGate.js';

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
  let latestRawFrame = null;
  let preIdLiveFaceFrame = null;
  let idCaptureReasonCodes = [];
  let idCaptureRetakeCount = 0;
  const maxPostCallFrames = config.maxPostCallFrames || 24;
  const collectedFrames = [];
  let frameCounter = 0;

  function recordIdReasonCode(code) {
    if (code && !idCaptureReasonCodes.includes(code)) {
      idCaptureReasonCodes.push(code);
    }
  }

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

      if (sample.rgb) {
        latestRawFrame = {
          rgb: Buffer.from(sample.rgb),
          width: sample.width,
          height: sample.height,
          timestampMs: sample.timestampMs,
        };
      }

      if (sample.faces?.length === 1 && !preIdLiveFaceFrame) {
        latestGoodFrame = {
          rgb: Buffer.from(sample.rgb),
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

    /** Freeze the best single-face live frame BEFORE an ID request is sent so live face is never replaced by the card photo. */
    freezeLiveFaceForIdRequest() {
      if (!preIdLiveFaceFrame && latestGoodFrame) {
        preIdLiveFaceFrame = {
          rgb: Buffer.from(latestGoodFrame.rgb),
          width: latestGoodFrame.width,
          height: latestGoodFrame.height,
          box: latestGoodFrame.box,
          timestampMs: latestGoodFrame.timestampMs,
        };
      }
      recordIdReasonCode('ID_CAPTURE_REQUESTED');
      return preIdLiveFaceFrame;
    },

    getLatestRawFrame() {
      return latestRawFrame;
    },

    getFrozenLiveFaceFrame() {
      return preIdLiveFaceFrame;
    },

    /**
     * Guided ID Capture verification:
     * 1. Decode customer high-res un-mirrored box crop upload.
     * 2. Compare against LiveKit server frame cropped to the same box -> raise ID_IMAGE_MISMATCH (critical) if tampered/mirrored.
     * 3. Run OCR + format + data comparison ONLY if upload matches LiveKit frame.
     * 4. Detect portrait face STRICTLY inside the uploaded ID crop (never full frame); raise ID_PHOTO_NOT_FOUND if absent.
     * 5. Compare ID portrait face vs frozen pre-ID live face (`preIdLiveFaceFrame`).
     */
    async verifyGuidedIdUpload({
      imageBuffer,
      challengeId = null,
      requestId = null,
      attempt = 1,
      maxAttempts = config.detectors?.idCapture?.maxAttempts || 3,
      box = config.detectors?.idCapture?.box,
      rawText = null,
      claimedPan = null,
      liveKitFrame = null,
      liveEmbedding = null,
      detectFacesFn = detectFacesOnRgb,
      sessionRow = null,
      timestampMs,
    }) {
      const offsetMs = typeof timestampMs === 'number' ? timestampMs : Date.now() - startedAtMs;
      const s = sessionRow || ctx.session;
      const results = [];
      idCaptureRetakeCount = Math.max(idCaptureRetakeCount, Math.max(0, Number(attempt) - 1));
      recordIdReasonCode('ID_CAPTURE_REQUESTED');

      const upRgb = decodeJpegToRgb(imageBuffer);
      const lk = liveKitFrame || latestRawFrame;

      // Step 1: Anti-tamper verification against server-side LiveKit frame cropped to the same box
      if (lk?.rgb) {
        const cmp = compareUploadedCropWithLiveKitFrame(
          upRgb.rgb,
          upRgb.width,
          upRgb.height,
          lk.rgb,
          lk.width,
          lk.height,
          box
        );
        if (!cmp.matched) {
          recordIdReasonCode('ID_IMAGE_MISMATCH');
          const mismatchResult = {
            detector: 'id_capture_gate',
            version: '1.0.0',
            score: config.detectors.idCapture.mismatchScore,
            passed: false,
            severity: 'critical',
            reasonCode: 'ID_IMAGE_MISMATCH',
            message: `Uploaded ID image does not match live camera feed inside box (sim=${cmp.similarity}, mae=${cmp.mae})`,
            suggestedAction: 'Possible virtual upload, mirrored crop, or tampered still — reject or inspect carefully',
            evidence: {
              challengeId,
              requestId,
              attempt,
              similarity: cmp.similarity,
              mae: cmp.mae,
              minSimilarity: cmp.minSimilarity,
              maxMae: cmp.maxMae,
            },
            timestampMs: offsetMs,
          };
          await raiseSingleShotResult(
            { layer: 'injection', mode: 'live' },
            mismatchResult,
            imageBuffer
          );
          await store.saveDocumentCheck({
            sessionId,
            docType: 'unknown',
            documentKey: null,
            ocrFields: {},
            checks: {
              reasonCodes: [...idCaptureReasonCodes],
              retakeCount: idCaptureRetakeCount,
              mismatch: true,
              similarity: cmp.similarity,
              mae: cmp.mae,
            },
          });
          results.push(mismatchResult);
          return {
            captured: false,
            canRetake: attempt < maxAttempts,
            attempt,
            retakeCount: idCaptureRetakeCount,
            reasonCode: 'ID_IMAGE_MISMATCH',
            reasonCodes: [...idCaptureReasonCodes],
            documentKey: null,
            results,
          };
        }
      }

      // Step 2: Detect ID portrait STRICTLY inside the uploaded ID crop (never fall back to full frame)
      const idFaces = await detectFacesFn(upRgb.rgb, upRgb.width, upRgb.height);
      if (!Array.isArray(idFaces) || idFaces.length === 0) {
        recordIdReasonCode('ID_PHOTO_NOT_FOUND');
        idCaptureRetakeCount = Math.max(idCaptureRetakeCount, Number(attempt));
        const noPhotoRes = {
          detector: 'id_capture_gate',
          version: '1.0.0',
          score: config.detectors.idCapture.noPhotoScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'ID_PHOTO_NOT_FOUND',
          message: 'No portrait photo detected inside the guided ID box — retake required',
          suggestedAction: 'Click Request ID (Retake) and ask customer to align ID portrait inside the box',
          evidence: {
            challengeId,
            requestId,
            attempt,
            canRetake: attempt < maxAttempts,
          },
          timestampMs: offsetMs,
        };
        await raiseSingleShotResult({ layer: 'document', mode: 'live' }, noPhotoRes, imageBuffer);
        await store.saveDocumentCheck({
          sessionId,
          docType: 'unknown',
          documentKey: null,
          ocrFields: {},
          checks: {
            reasonCodes: [...idCaptureReasonCodes],
            retakeCount: idCaptureRetakeCount,
            idPhotoFound: false,
          },
        });
        results.push(noPhotoRes);
        return {
          captured: false,
          canRetake: attempt < maxAttempts,
          attempt,
          retakeCount: idCaptureRetakeCount,
          reasonCode: 'ID_PHOTO_NOT_FOUND',
          reasonCodes: [...idCaptureReasonCodes],
          documentKey: null,
          results,
        };
      }

      // Step 3: Save matched high-res un-mirrored ID still and run OCR + data consistency + 1:1 match
      const documentKey = await store.saveIdDocumentFile(sessionId, imageBuffer);
      recordIdReasonCode('ID_CAPTURED');

      const capturedEvent = {
        detector: 'id_capture_gate',
        version: '1.0.0',
        score: 0,
        passed: true,
        severity: null,
        reasonCode: 'ID_CAPTURED',
        message: 'Guided ID still verified against live feed and captured cleanly',
        suggestedAction: null,
        evidence: { challengeId, requestId, attempt, retakeCount: idCaptureRetakeCount },
        timestampMs: offsetMs,
      };
      await store.saveDefenseEvent(sessionId, 'document', 'live', capturedEvent).catch(() => {});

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
          checks: {
            ...(docRes.evidence?.checks || {}),
            retakeCount: idCaptureRetakeCount,
            reasonCodes: [...idCaptureReasonCodes],
            idPhotoFound: true,
          },
        });
      } else {
        await store.saveDocumentCheck({
          sessionId,
          docType: 'unknown',
          documentKey,
          ocrFields: {},
          checks: {
            retakeCount: idCaptureRetakeCount,
            reasonCodes: [...idCaptureReasonCodes],
            idPhotoFound: true,
          },
        });
      }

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

      const faceDet = registry.detectors.get('face_match_1to1');
      if (faceDet) {
        const liveRefFrame = preIdLiveFaceFrame || latestGoodFrame;
        let resolvedLiveEmb = liveEmbedding;
        if (!resolvedLiveEmb && liveRefFrame) {
          const ext = await extractEmbeddingFromRgb(
            liveRefFrame.rgb,
            liveRefFrame.width,
            liveRefFrame.height,
            liveRefFrame.box
          );
          resolvedLiveEmb = ext.embedding;
        }
        const idFaceBox = idFaces[0];
        const idExt = await extractEmbeddingFromRgb(upRgb.rgb, upRgb.width, upRgb.height, idFaceBox);
        const resolvedIdEmb = idExt.embedding;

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

      return {
        captured: true,
        canRetake: false,
        attempt,
        retakeCount: idCaptureRetakeCount,
        reasonCode: 'ID_CAPTURED',
        reasonCodes: [...idCaptureReasonCodes],
        documentKey,
        results,
      };
    },

    /**
     * Phase 3: Capture ID document, run OCR + format check, name/DOB comparison,
     * and 1:1 biometric face match against frozen pre-ID live video / provided live image.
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
        const liveRefFrame = preIdLiveFaceFrame || latestGoodFrame;
        if (!resolvedLiveEmb && liveImageBuffer) {
          const liveRgb = decodeJpegToRgb(liveImageBuffer);
          const ext = await extractEmbeddingFromRgb(liveRgb.rgb, liveRgb.width, liveRgb.height);
          resolvedLiveEmb = ext.embedding;
        } else if (!resolvedLiveEmb && liveRefFrame) {
          const ext = await extractEmbeddingFromRgb(
            liveRefFrame.rgb,
            liveRefFrame.width,
            liveRefFrame.height,
            liveRefFrame.box
          );
          resolvedLiveEmb = ext.embedding;
        }

        let resolvedIdEmb = idEmbedding;
        if (!resolvedIdEmb && imageBuffer) {
          try {
            const idRgb = decodeJpegToRgb(imageBuffer);
            const idFaces = await detectFacesOnRgb(idRgb.rgb, idRgb.width, idRgb.height);
            if (idFaces.length > 0) {
              const ext = await extractEmbeddingFromRgb(idRgb.rgb, idRgb.width, idRgb.height, idFaces[0]);
              resolvedIdEmb = ext.embedding;
            }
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
      latestRawFrame = null;
      preIdLiveFaceFrame = null;
      return store.buildAndSaveReportSkeleton(sessionId, baseUrl);
    },

    close() {
      sampler.close();
      collectedFrames.length = 0;
      latestGoodFrame = null;
      latestRawFrame = null;
      preIdLiveFaceFrame = null;
      clearActiveChallenge(sessionId);
      registry.detectors.get('webrtc_stats')?.clearSession?.(sessionId);
    },
  };
}
