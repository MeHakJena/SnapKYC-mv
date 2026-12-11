// LiveKit media bridge: mints short-lived role-bound room tokens (<= 10 min) and joins
// as a hidden server-side subscriber to tap the customer's video track at 3-4 fps.
import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { config } from '../config.js';
import { defenseConfig } from '../../config/defense.config.js';
import { fitWidth, resizeRgb, rgbaToResizedRgb } from './image.js';

export function isLiveKitConfigured() {
  return Boolean(config.livekit?.url && config.livekit?.apiKey && config.livekit?.apiSecret);
}

/**
 * Create a scoped, short-lived (<= 10 min) LiveKit AccessToken bound to room + identity + role.
 * - Customer: can publish only CAMERA/MICROPHONE tracks, cannot publish data or update metadata.
 * - Agent: can publish and subscribe to room tracks.
 * - Worker: hidden subscriber only (cannot publish).
 */
export async function createLiveKitToken({
  sessionId,
  identity,
  name,
  role = 'customer',
  canPublish = true,
  hidden = false,
}) {
  if (!isLiveKitConfigured()) {
    throw new Error('LiveKit credentials are not configured');
  }
  const at = new AccessToken(config.livekit.apiKey, config.livekit.apiSecret, {
    identity,
    name: name || identity,
    ttl: defenseConfig.replay.livekitTokenTtl, // <= 10m
    metadata: JSON.stringify({ role, sessionId }),
    attributes: { role, sessionId },
  });

  const grant = {
    roomJoin: true,
    room: `session:${sessionId}`,
    canPublish,
    canSubscribe: true,
    canUpdateOwnMetadata: false,
    hidden,
  };

  if (role === 'customer') {
    grant.canPublishSources = [TrackSource.CAMERA, TrackSource.MICROPHONE];
    grant.canPublishData = false;
  } else if (role === 'defense-worker') {
    grant.canPublish = false;
    grant.canPublishData = false;
  }

  at.addGrant(grant);
  return at.toJwt();
}

/**
 * Convert an incoming LiveKit VideoFrame to downscaled RGB24 (max 320px wide).
 * @param {import('@livekit/rtc-node').VideoFrame} frame
 */
function frameToDownscaledRgb(frame, VideoBufferType) {
  const { width, height } = fitWidth(frame.width, frame.height, defenseConfig.frameMaxWidth);
  try {
    const rgbFrame = frame.type === VideoBufferType.RGB24 ? frame : frame.convert(VideoBufferType.RGB24);
    const rgb = resizeRgb(rgbFrame.data, rgbFrame.width, rgbFrame.height, width, height);
    return { rgb, width, height };
  } catch {
    const rgbaFrame = frame.type === VideoBufferType.RGBA ? frame : frame.convert(VideoBufferType.RGBA);
    const rgb = rgbaToResizedRgb(rgbaFrame.data, rgbaFrame.width, rgbaFrame.height, width, height);
    return { rgb, width, height };
  }
}

/**
 * Join a LiveKit room as a hidden server worker and forward customer video frames
 * to the session defense pipeline.
 */
export async function startLiveKitWorker({ sessionId, pipeline }) {
  if (!isLiveKitConfigured()) {
    console.warn('[defense] LIVEKIT_* env vars missing; live room frame tap inactive');
    return { stop: async () => {} };
  }

  const { Room, RoomEvent, TrackKind, VideoBufferType, VideoStream } = await import('@livekit/rtc-node');

  const token = await createLiveKitToken({
    sessionId,
    identity: `defense-worker:${sessionId}`,
    name: 'Defense Worker',
    role: 'defense-worker',
    canPublish: false,
    hidden: true,
  });

  const room = new Room();
  let stopped = false;
  const activeStreams = new Set();
  const minIntervalMs = Math.max(100, Math.floor(1000 / (defenseConfig.sampleFps || 3.5)));

  room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
    if (stopped) return;
    const isCustomer = participant?.identity?.startsWith('customer:');
    if (!isCustomer || track.kind !== TrackKind.KIND_VIDEO) return;

    const videoStream = new VideoStream(track);
    activeStreams.add(videoStream);

    (async () => {
      let lastDecodedAt = 0;
      try {
        for await (const event of videoStream) {
          if (stopped) break;
          const now = Date.now();
          if (now - lastDecodedAt < minIntervalMs) continue;
          lastDecodedAt = now;
          const downscaled = frameToDownscaledRgb(event.frame, VideoBufferType);
          pipeline.pushFrame(downscaled);
        }
      } catch (err) {
        if (!stopped) {
          console.warn(`[defense] LiveKit video stream error (${sessionId}):`, err.message);
        }
      } finally {
        activeStreams.delete(videoStream);
      }
    })();
  });

  await room.connect(config.livekit.url, token, { autoSubscribe: true });

  return {
    stop: async () => {
      stopped = true;
      for (const s of activeStreams) {
        try {
          await s.close?.();
        } catch {}
      }
      activeStreams.clear();
      try {
        await room.disconnect();
      } catch {}
    },
  };
}
