// Singleton coordinator for the fraud-defense co-pilot layer.
// Loads ONNX session once on cold start, tracks active session pipelines,
// logs dev memory usage every 30 s, and routes alerts strictly to officers.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { readFileBuffer } from '../storage.js';
import { defenseConfig } from '../../config/defense.config.js';
import { DetectorRegistry } from './registry.js';
import { createFaceCountDetector, initFaceCountModel } from './detectors/faceCount.js';
import { createFaceQualityDetector } from './detectors/faceQuality.js';
import { createClientIntegrityDetector } from './detectors/clientIntegrity.js';
import { createWebrtcStatsDetector } from './detectors/webrtcStats.js';
import { createIpContextDetector } from './detectors/ipContext.js';
import { initHeadPoseModel } from './detectors/headPose.js';
import { createDocOcrDetector } from './detectors/docOcr.js';
import { createAadhaarEkycStubDetector } from './detectors/aadhaarEkycStub.js';
import { createFaceMatchDetector, initFaceMatchModel } from './detectors/faceMatch.js';
import { createIdentityDataMatchDetector } from './detectors/nameMatch.js';
import { createIdentityDedupeDetector } from './detectors/identityDedupe.js';
import { createPassivePadDetector, initPassivePadModels } from './detectors/passivePad.js';
import { createScreenReplayDetector } from './detectors/screenReplay.js';
import {
  createDeepfakeLiveEffB4Detector,
  createDeepfakePostCallEffB4Detector,
  initDeepfakeEffB4Model,
} from './detectors/deepfakeEffB4.js';
import {
  createDeepfakeFreqArtifactsDetector,
  createDeepfakeIdentityDriftDetector,
  createDeepfakeRppgDetector,
} from './detectors/deepfakePostCall.js';
import { createDefenseStore } from './store.js';
import { createSessionPipeline } from './pipeline.js';
import { isLiveKitConfigured, startLiveKitWorker } from './livekitWorker.js';

const registry = new DetectorRegistry();
registry.register(createFaceCountDetector());
registry.register(createFaceQualityDetector());
registry.register(createClientIntegrityDetector());
registry.register(createWebrtcStatsDetector());
registry.register(createIpContextDetector());
registry.register(createDocOcrDetector());
registry.register(createAadhaarEkycStubDetector());
registry.register(createFaceMatchDetector());
registry.register(createIdentityDataMatchDetector());
registry.register(createIdentityDedupeDetector());
registry.register(createPassivePadDetector());
registry.register(createScreenReplayDetector());
registry.register(createDeepfakeLiveEffB4Detector());
registry.register(createDeepfakePostCallEffB4Detector());
registry.register(createDeepfakeFreqArtifactsDetector());
registry.register(createDeepfakeIdentityDriftDetector());
registry.register(createDeepfakeRppgDetector());

const store = createDefenseStore();
const activeSessions = new Map(); // sessionId -> { pipeline, worker }
let ioRef = null;
let memTimer = null;
let initialized = false;
let coldStartMs = null;

export function setDefenseSocketServer(io) {
  ioRef = io;
}

export function getDefenseRegistry() {
  return registry;
}

export function getDefenseStore() {
  return store;
}

export function getColdStartMs() {
  return coldStartMs;
}

/**
 * Emit an alert strictly to authenticated officer sockets in `defense:<sessionId>`.
 * Customer sockets are never added to this room.
 */
export function emitAlertToOfficers(sessionId, alert) {
  if (!ioRef) return;
  ioRef.to(`defense:${sessionId}`).emit('defense:alert', alert);
}

/**
 * Emit officer-only updates (e.g. challenge verification result) to `defense:<sessionId>`.
 */
export function emitToOfficerRoom(sessionId, eventName, payload) {
  if (!ioRef) return;
  ioRef.to(`defense:${sessionId}`).emit(eventName, payload);
}

/**
 * Emit neutral session messages (e.g. challenge prompts) to the session room.
 */
export function emitToSessionRoom(sessionId, eventName, payload) {
  if (!ioRef) return;
  ioRef.to(`session:${sessionId}`).emit(eventName, payload);
}

/**
 * Initialize ONNX models once on server startup when DEFENSE_LAYER_ENABLED=true.
 * Logs cold-start duration and schedules dev-only memory logging.
 */
export async function initDefense() {
  if (!config.defenseEnabled || initialized) return { enabled: config.defenseEnabled, coldStartMs };
  const t0 = Date.now();
  try {
    // Load only the primary live face_count model at boot; headPose & faceMatch lazy-load on demand
    // to keep RSS comfortably inside Render's 512 MB limit.
    const faceRes = await initFaceCountModel();
    const [padRes, dfRes] = await Promise.all([
      initPassivePadModels().catch(() => ({})),
      initDeepfakeEffB4Model().catch(() => ({})),
    ]);
    const localModels = [
      padRes?.session27 || padRes?.session40 ? 'minifasnet' : null,
      padRes?.session128 ? 'mini128' : null,
      dfRes?.session ? 'effb4' : null,
    ].filter(Boolean);
    const remoteModels = [
      !(padRes?.session27 || padRes?.session40 || padRes?.session128) && defenseConfig.detectors.passivePad.apiUrl
        ? 'pad'
        : null,
      !dfRes?.session && defenseConfig.detectors.deepfakeLive.apiUrl ? 'deepfake' : null,
      defenseConfig.detectors.readDigits.asrProvider === 'vosk' && defenseConfig.detectors.readDigits.asrApiUrl
        ? 'asr'
        : null,
    ].filter(Boolean);
    coldStartMs = Date.now() - t0;
    initialized = true;
    console.log(
      `[defense] Ready (face_count=${faceRes.loadMs}ms, local=${localModels.length ? localModels.join('+') : 'none'}, remote=${remoteModels.length ? remoteModels.join('+') : 'none'}, lazy=head_pose+face_match)`
    );
  } catch (err) {
    console.error('[defense] Failed to initialize ONNX models:', err.message);
  }

  if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test' && !memTimer) {
    memTimer = setInterval(() => {
      const m = process.memoryUsage();
      const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
      console.log(`[defense:mem] rss=${mb(m.rss)} heapUsed=${mb(m.heapUsed)} external=${mb(m.external)}`);
    }, 30000);
    memTimer.unref();
  }

  return { enabled: true, coldStartMs };
}

/**
 * Start or return the defense pipeline + LiveKit hidden worker for a live session.
 */
export async function ensureSessionDefense(sessionId, { agentId = null, baseUrl = '' } = {}) {
  if (!config.defenseEnabled) return null;
  if (!initialized) await initDefense();

  const existing = activeSessions.get(sessionId);
  if (existing) return existing;

  const pipeline = createSessionPipeline({
    sessionId,
    agentId,
    registry,
    store,
    baseUrl,
    config: defenseConfig,
    onAlert: (alert) => emitAlertToOfficers(sessionId, alert),
  });

  const entry = { pipeline, worker: null };
  activeSessions.set(sessionId, entry);

  if (isLiveKitConfigured()) {
    try {
      entry.worker = await startLiveKitWorker({ sessionId, pipeline });
    } catch (err) {
      console.warn(`[defense] Could not start LiveKit worker for ${sessionId}:`, err.message);
    }
  }

  return entry;
}

/**
 * Flush pending frames, disconnect the LiveKit worker, and persist the JSON report skeleton.
 */
export async function finalizeSessionDefense(sessionId, baseUrl = '') {
  if (!config.defenseEnabled) return null;
  const entry = activeSessions.get(sessionId);
  if (entry) {
    activeSessions.delete(sessionId);
    try {
      await entry.worker?.stop();
    } catch {}
    const report = await entry.pipeline.finalize();
    if (ioRef && report) {
      ioRef.to(`defense:${sessionId}`).emit('defense:report', report);
    }
    return report;
  }
  return store.buildAndSaveReportSkeleton(sessionId, baseUrl);
}

/**
 * Non-blocking post-call background job over an uploaded recording file (when ffmpeg is available).
 * Falls back gracefully if ffmpeg is absent in production (Render), since live keyframes already ran.
 */
export function schedulePostCallRecordingAnalysis({ sessionId, recordingKey, baseUrl = '' }) {
  if (!config.defenseEnabled || !recordingKey) return;
  const run = async () => {
    const { hasFfmpegBinary, decodeVideoFramesWithFfmpeg } = await import('./simulate.js');
    if (!(await hasFfmpegBinary())) return; // Skip downloading video in production when ffmpeg is absent
    const buf = await readFileBuffer(recordingKey).catch(() => null);
    if (!buf) return;

    const tmpPath = path.join(os.tmpdir(), `snapkyc-rec-${sessionId}-${Date.now()}.webm`);
    await fs.writeFile(tmpPath, buf);
    try {
      const frames = await decodeVideoFramesWithFfmpeg(tmpPath, {
        fps: 2,
        maxFrames: defenseConfig.maxPostCallFrames,
      });
      if (!frames.length) return;

      const ctx = { sessionId, startedAtMs: Date.now(), agentId: null, session: null };
      const postOutputs = await registry.runPostCall(ctx, {
        kind: 'frame_sequence',
        data: { frames },
        timestampMs: 0,
      });
      for (const { detector, result } of postOutputs) {
        await store.saveDefenseEvent(sessionId, detector.layer, detector.mode, result).catch(() => {});
        if (!result.passed && result.severity) {
          const alert = await store.createAlert(sessionId, detector.layer, result, null, baseUrl).catch(() => null);
          if (alert) emitAlertToOfficers(sessionId, alert);
        }
      }
      const updatedReport = await store.buildAndSaveReportSkeleton(sessionId, baseUrl);
      if (ioRef && updatedReport) {
        ioRef.to(`defense:${sessionId}`).emit('defense:report', updatedReport);
      }
    } finally {
      await fs.unlink(tmpPath).catch(() => {});
    }
  };
  setImmediate(() => {
    run().catch((err) => {
      console.warn(`[defense] background recording analysis skipped (${sessionId}):`, err.message);
    });
  });
}
