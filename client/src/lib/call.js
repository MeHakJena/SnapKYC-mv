// WebRTC call between the customer and the agent.
//
// 1. Both browsers connect to the server's Socket.IO room for the session.
// 2. The CUSTOMER always makes the offer (so the two sides never both offer at once).
// 3. Offer, answer and ICE candidates travel through the server ("signaling").
// 4. After that, video flows browser-to-browser, or via the TURN relay if a
//    direct path is blocked. The server never sees the video.
import { io } from 'socket.io-client';
import { Room, RoomEvent, Track } from 'livekit-client';
import { api, API_BASE } from './api.js';

export async function startCall({
  role,
  sessionId,
  auth,
  localStream,
  onRemoteStream,
  onState,
  onCallEnded,
  onRoute,
  onCustomerLeft,
  onDefenseAlert,
  onDefenseReport,
  onChallenge,
  onChallengeDone,
  onChallengeResult,
  onIdHint,
  onIdAutoCapture,
}) {
  const defenseCfg = await api('/api/defense/config').catch(() => ({ enabled: false, transport: 'p2p' }));
  const socket = io(API_BASE || undefined, {
    auth: { sessionId, ...auth },
    autoConnect: false,
    transports: ['websocket', 'polling'],
    reconnectionDelay: 5000,
    reconnectionDelayMax: 30000,
    reconnectionAttempts: 6,
  });

  socket.on('connect_error', (err) => onState(`error: ${err.message}`));
  socket.on('call-ended', () => onCallEnded?.());
  socket.on('customer-left', () => onCustomerLeft?.());
  if (onDefenseAlert) socket.on('defense:alert', onDefenseAlert);
  if (onDefenseReport) socket.on('defense:report', onDefenseReport);
  if (onChallenge) socket.on('defense:challenge', onChallenge);
  if (onChallengeDone) socket.on('defense:challenge_done', onChallengeDone);
  if (onChallengeResult) socket.on('defense:challenge_result', onChallengeResult);
  if (onIdHint) socket.on('defense:id_hint', onIdHint);
  if (onIdAutoCapture) socket.on('defense:id_auto_capture', onIdAutoCapture);

  if (defenseCfg?.enabled && defenseCfg?.transport === 'livekit') {
    return startLiveKitCall({
      sessionId,
      auth,
      localStream,
      socket,
      onRemoteStream,
      onState,
      onRoute,
    });
  }

  const iceServers = await api(`/api/ice-servers?sessionId=${encodeURIComponent(sessionId)}`, {
    token: auth?.staffToken,
    secret: auth?.secret,
  });

  let pc = null;
  let pendingCandidates = [];
  let fallbackStream = null;
  let retryTimer = null;
  let restartedIce = false;

  async function checkRoute() {
    if (!pc) return;
    try {
      const stats = await pc.getStats();
      let selectedPair;
      stats.forEach((report) => {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPair = stats.get(report.selectedCandidatePairId);
        } else if (
          report.type === 'candidate-pair' &&
          (report.selected || (report.state === 'succeeded' && report.nominated))
        ) {
          selectedPair = report;
        }
      });
      if (selectedPair) {
        const localCand = stats.get(selectedPair.localCandidateId);
        if (localCand?.candidateType) {
          onRoute?.(localCand.candidateType === 'relay' ? 'relay' : 'direct');
          return true;
        }
      }
    } catch {}
    return false;
  }

  function clearRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function handleStateUpdate() {
    if (!pc) return;
    const cs = pc.connectionState;
    const ics = pc.iceConnectionState;
    console.info('[call]', role, 'connectionState=' + cs, 'iceConnectionState=' + ics);

    if (cs === 'connected' || ics === 'connected' || ics === 'completed') {
      clearRetry();
      onState('connected');
      checkRoute();
      setTimeout(checkRoute, 1000);
      return;
    }

    if (cs === 'failed' || ics === 'failed') {
      clearRetry();
      if (role === 'customer' && !restartedIce) {
        restartedIce = true;
        console.warn('[call] ICE failed; restarting ICE once');
        makeOffer({ iceRestart: true }).catch(() => onState('error: network blocked the video call'));
      } else {
        onState('error: network blocked the video call (ICE failed)');
      }
      return;
    }

    onState(cs || ics || 'connecting');
  }

  function newPeer({ keepPendingCandidates = false } = {}) {
    clearRetry();
    if (pc) pc.close();
    if (!keepPendingCandidates) pendingCandidates = [];
    fallbackStream = new MediaStream();
    pc = new RTCPeerConnection({ iceServers });
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
    pc.ontrack = (e) => {
      if (e.streams?.[0]) {
        onRemoteStream(e.streams[0]);
      } else if (e.track) {
        fallbackStream.addTrack(e.track);
        onRemoteStream(new MediaStream(fallbackStream.getTracks()));
      }
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit('signal', { candidate: e.candidate });
    };
    pc.onconnectionstatechange = handleStateUpdate;
    pc.oniceconnectionstatechange = handleStateUpdate;
    return pc;
  }

  async function flushCandidates() {
    const queued = pendingCandidates;
    pendingCandidates = [];
    for (const c of queued) await pc.addIceCandidate(c).catch(() => {});
  }

  async function makeOffer(offerOptions = {}) {
    if (!offerOptions.iceRestart) {
      restartedIce = false;
      newPeer();
    } else if (!pc) {
      newPeer();
    }
    await pc.setLocalDescription(await pc.createOffer(offerOptions));
    socket.emit('signal', { description: pc.localDescription });
    onState('connecting');
    clearRetry();
    if (!offerOptions.iceRestart) {
      retryTimer = setTimeout(() => {
        if (pc && pc.connectionState !== 'connected' && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
          if (!restartedIce) {
            restartedIce = true;
            console.warn('[call] Call still connecting after 6s; triggering ICE restart');
            makeOffer({ iceRestart: true }).catch(() => {});
          }
        }
      }, 6000);
    }
  }

  socket.on('connect', () => onState('waiting'));

  // Who is already in the room when we join, and who arrives later.
  socket.on('peers', (roles) => {
    if (role === 'customer' && roles.includes('agent')) makeOffer();
  });
  socket.on('peer-joined', (who) => {
    if (role === 'customer' && who === 'agent') makeOffer();
  });
  socket.on('peer-left', () => {
    clearRetry();
    onRemoteStream(null);
    onState('peer-left');
  });

  socket.on('signal', async ({ description, candidate }) => {
    try {
      if (description?.type === 'offer') {
        const isIceRestart = Boolean(pc && pc.signalingState !== 'closed');
        if (!isIceRestart) newPeer({ keepPendingCandidates: true });
        await pc.setRemoteDescription(description);
        await flushCandidates();
        await pc.setLocalDescription(await pc.createAnswer());
        socket.emit('signal', { description: pc.localDescription });
      } else if (description?.type === 'answer' && pc) {
        await pc.setRemoteDescription(description);
        await flushCandidates();
      } else if (candidate) {
        // Candidates can arrive before the offer/answer is applied: keep them until then.
        if (pc?.remoteDescription) await pc.addIceCandidate(candidate).catch(() => {});
        else pendingCandidates.push(candidate);
      }
    } catch (err) {
      console.error('signaling error', err);
      onState('error: could not connect the call');
    }
  });

  // Connect only after all listeners (especially 'connect' and 'peers') are registered.
  socket.connect();

  return {
    endCall: () => socket.emit('call-ended'),
    leaveCall: () => socket.emit('customer-left'),
    getVideoStats: async () => {
      if (!pc) return null;
      try {
        const stats = await pc.getStats();
        let out = null;
        stats.forEach((r) => {
          if (r.type === 'outbound-rtp' && r.kind === 'video') {
            out = {
              frameWidth: r.frameWidth,
              frameHeight: r.frameHeight,
              framesPerSecond: r.framesPerSecond,
              framesSent: r.framesSent,
              framesEncoded: r.framesEncoded,
            };
          }
        });
        return out;
      } catch {
        return null;
      }
    },
    close: () => {
      clearRetry();
      if (pc) pc.close();
      socket.disconnect();
    },
  };
}

async function startLiveKitCall({ sessionId, auth, localStream, socket, onRemoteStream, onState, onRoute }) {
  const { token, url } = await api(`/api/defense/sessions/${sessionId}/token`, {
    method: 'POST',
    token: auth?.staffToken,
    secret: auth?.secret,
  });

  const room = new Room({ adaptiveStream: false, dynacast: true });
  const remoteTracks = new Map();

  function syncRemoteStream() {
    const tracks = Array.from(remoteTracks.values());
    if (tracks.length === 0) {
      onRemoteStream(null);
      return;
    }
    onRemoteStream(new MediaStream(tracks));
    onState('connected');
    onRoute?.('relay');
  }

  room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
    if (participant?.identity?.startsWith('defense-worker')) return;
    if (track.mediaStreamTrack) {
      remoteTracks.set(track.sid, track.mediaStreamTrack);
      syncRemoteStream();
    }
  });

  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    remoteTracks.delete(track.sid);
    syncRemoteStream();
  });

  room.on(RoomEvent.ParticipantDisconnected, (participant) => {
    if (participant?.identity?.startsWith('defense-worker')) return;
    remoteTracks.clear();
    onRemoteStream(null);
    onState('peer-left');
  });

  room.on(RoomEvent.Reconnecting, () => onState('connecting'));
  room.on(RoomEvent.Disconnected, () => onState('peer-left'));

  onState('waiting');
  socket.connect();
  await room.connect(url, token);
  for (const participant of room.remoteParticipants.values()) {
    if (participant?.identity?.startsWith('defense-worker')) continue;
    for (const pub of participant.trackPublications.values()) {
      if (pub.isSubscribed && pub.track?.mediaStreamTrack) {
        remoteTracks.set(pub.track.sid, pub.track.mediaStreamTrack);
      }
    }
  }
  if (remoteTracks.size > 0) syncRemoteStream();
  for (const track of localStream.getTracks()) {
    await room.localParticipant.publishTrack(track, {
      source: track.kind === 'video' ? Track.Source.Camera : Track.Source.Microphone,
    });
  }

  return {
    endCall: () => socket.emit('call-ended'),
    leaveCall: () => socket.emit('customer-left'),
    getVideoStats: async () => {
      try {
        const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
        const report = await pub?.track?.getRTCStatsReport?.();
        if (!report) return null;
        let out = null;
        report.forEach((r) => {
          if (r.type === 'outbound-rtp' && r.kind === 'video') {
            out = {
              frameWidth: r.frameWidth,
              frameHeight: r.frameHeight,
              framesPerSecond: r.framesPerSecond,
              framesSent: r.framesSent,
              framesEncoded: r.framesEncoded,
            };
          }
        });
        return out;
      } catch {
        return null;
      }
    },
    close: () => {
      room.disconnect().catch(() => {});
      socket.disconnect();
    },
  };
}

export async function getCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser cannot access the camera. Use Chrome, Edge, Firefox or Safari over HTTPS.');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    if (err.name === 'NotAllowedError') throw new Error('Camera/microphone permission was denied. Allow it in the browser and try again.');
    if (err.name === 'NotFoundError') throw new Error('No camera or microphone found.');
    throw new Error(`Could not start camera: ${err.message}`);
  }
}

export const stopStream = (stream) => stream?.getTracks().forEach((t) => t.stop());
