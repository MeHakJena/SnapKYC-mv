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
}) {
  const defenseCfg = await api('/api/defense/config').catch(() => ({ enabled: false, transport: 'p2p' }));
  const socket = io(API_BASE || undefined, {
    auth: { sessionId, ...auth },
    autoConnect: false,
  });

  socket.on('connect_error', (err) => onState(`error: ${err.message}`));
  socket.on('call-ended', () => onCallEnded?.());
  socket.on('customer-left', () => onCustomerLeft?.());
  if (onDefenseAlert) socket.on('defense:alert', onDefenseAlert);
  if (onDefenseReport) socket.on('defense:report', onDefenseReport);
  if (onChallenge) socket.on('defense:challenge', onChallenge);
  if (onChallengeDone) socket.on('defense:challenge_done', onChallengeDone);
  if (onChallengeResult) socket.on('defense:challenge_result', onChallengeResult);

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

  function newPeer() {
    if (pc) pc.close();
    pendingCandidates = [];
    pc = new RTCPeerConnection({ iceServers });
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
    pc.ontrack = (e) => onRemoteStream(e.streams[0]);
    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit('signal', { candidate: e.candidate });
    };
    pc.onconnectionstatechange = () => {
      onState(pc.connectionState);
      if (pc.connectionState === 'connected') {
        checkRoute();
        setTimeout(checkRoute, 1000);
      }
    };
    return pc;
  }

  async function flushCandidates() {
    for (const c of pendingCandidates) await pc.addIceCandidate(c).catch(() => {});
    pendingCandidates = [];
  }

  async function makeOffer() {
    newPeer();
    await pc.setLocalDescription(await pc.createOffer());
    socket.emit('signal', { description: pc.localDescription });
    onState('connecting');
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
    onRemoteStream(null);
    onState('peer-left');
  });

  socket.on('signal', async ({ description, candidate }) => {
    try {
      if (description?.type === 'offer') {
        newPeer();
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
    await room.localParticipant.publishTrack(track);
  }

  // Connect only after all listeners (especially 'connect' and 'peers') are registered.
  socket.connect();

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
