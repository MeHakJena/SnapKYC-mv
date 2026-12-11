// Singleton coordinator for the fraud-defense co-pilot layer.
// Loads ONNX session once on cold start, tracks active session pipelines,
// logs dev memory usage every 30 s, and routes alerts strictly to officers.
import { config } from '../config.js';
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
import { createPassivePadStubDetector } from './detectors/passivePadStub.js';
import { createScreenReplayDetector } from './detectors/screenReplay.js';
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
registry.register(createPassivePadStubDetector());
registry.register(createScreenReplayDetector());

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
    const [faceRes, poseRes, matchRes] = await Promise.all([
      initFaceCountModel(),
      initHeadPoseModel(),
      initFaceMatchModel(),
    ]);
    coldStartMs = Date.now() - t0;
    initialized = true;
    console.log(
      `[defense] Ready (face_count=${faceRes.loadMs}ms, head_pose=${poseRes.loadMs}ms, face_match=${matchRes.loadMs}ms, total=${coldStartMs}ms)`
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
