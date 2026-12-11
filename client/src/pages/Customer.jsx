// Customer journey: consent + location -> mock SnapKYC -> live call -> result.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, store } from '../lib/api.js';
import { getCamera, startCall, stopStream } from '../lib/call.js';
import { StreamVideo, QrImage, ErrorBox, CallControlsBar } from '../components/common.jsx';

const KEY = 'snapkyc_customer';
const DEMO_ID = '9999 0000 1234';

function stepFor(status) {
  if (!status || status === 'consented') return 'snapkyc';
  if (status === 'waiting' || status === 'in_call') return 'call';
  return 'result';
}

export default function Customer() {
  const [saved, setSaved] = useState(() => store.get(KEY)); // { sessionId, secret }
  const [session, setSession] = useState(null);
  const [step, setStep] = useState(saved ? 'loading' : 'consent');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (!saved) return null;
    try {
      const s = await api(`/api/customer/sessions/${saved.sessionId}`, { secret: saved.secret });
      setSession(s);
      return s;
    } catch (err) {
      if (err.status === 404) restart();
      else setError(err.message);
      return null;
    }
  }, [saved]);

  // Redeem single-use invite link (?sessionId=...&nonce=...) if opened via officer link.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const inviteId = params.get('sessionId');
    const inviteNonce = params.get('nonce');
    if (!inviteId || !inviteNonce) return;

    window.history.replaceState({}, '', window.location.pathname);
    setStep('loading');
    api(`/api/defense/sessions/${encodeURIComponent(inviteId)}/join`, {
      method: 'POST',
      body: { nonce: inviteNonce },
    })
      .then((res) => {
        const nextSaved = { sessionId: res.sessionId, secret: res.secret, joinNonce: res.nonce };
        store.set(KEY, nextSaved);
        setSaved(nextSaved);
      })
      .catch((err) => {
        setError(err.message);
        setStep('consent');
      });
  }, []);

  // On load (or refresh of the page), resume where the customer left off.
  useEffect(() => {
    if (saved && step === 'loading') refresh().then((s) => s && setStep(stepFor(s.status)));
  }, [saved, step, refresh]);

  // While waiting for the review, check the status every few seconds.
  useEffect(() => {
    if (step !== 'result' || ['approved', 'rejected'].includes(session?.status)) return;
    let cooldownUntil = 0;
    const t = setInterval(async () => {
      if (document.hidden || Date.now() < cooldownUntil) return;
      const s = await refresh();
      if (!s) cooldownUntil = Date.now() + 15000;
    }, 6000);
    return () => clearInterval(t);
  }, [step, session?.status, refresh]);

  const finishCall = useCallback(async () => {
    await refresh();
    setStep('result');
  }, [refresh]);

  function restart() {
    store.remove(KEY);
    setSaved(null);
    setSession(null);
    setError('');
    setStep('consent');
  }

  return (
    <div className="customer">
      <Stepper step={step} />
      <ErrorBox error={error} />
      {step === 'loading' && <p className="muted">Loading your session…</p>}
      {step === 'consent' && (
        <ConsentStep
          onDone={(s) => {
            store.set(KEY, s);
            setSaved(s);
            setStep('snapkyc');
          }}
        />
      )}
      {step === 'snapkyc' && saved && <SnapkycStep saved={saved} onDone={() => setStep('call')} />}
      {step === 'call' && saved && (
        <CallStep saved={saved} onFinished={finishCall} onLeft={() => setStep('left')} refresh={refresh} />
      )}
      {step === 'left' && <LeftStep onRejoin={() => setStep('call')} onRestart={restart} refresh={refresh} />}
      {step === 'result' && session && <ResultStep session={session} onRestart={restart} />}
      {saved && !['result', 'left'].includes(step) && (
        <p className="muted small center">
          <button className="btn link" onClick={restart}>Start over</button>
        </p>
      )}
    </div>
  );
}

function Stepper({ step }) {
  const steps = [['consent', 'Consent & location'], ['snapkyc', 'SnapKYC check'], ['call', 'Video call'], ['result', 'Result']];
  const activeKey = step === 'left' ? 'call' : step;
  const idx = steps.findIndex(([k]) => k === activeKey);
  return (
    <ol className="stepper">
      {steps.map(([k, label], i) => (
        <li key={k} className={i < idx ? 'done' : i === idx ? 'active' : ''}>
          <span>{i + 1}</span> {label}
        </li>
      ))}
    </ol>
  );
}

function ConsentStep({ onDone }) {
  const [text, setText] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/api/customer/consent-text').then((r) => setText(r.text)).catch((e) => setError(e.message));
  }, []);

  function getLocation() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('This browser cannot share location.'));
      navigator.geolocation.getCurrentPosition(
        async (p) => {
          let place = null;
          try {
            const r = await fetch(
              `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${p.coords.latitude}&longitude=${p.coords.longitude}&localityLanguage=en`,
              { signal: AbortSignal.timeout(2500) }
            );
            if (r.ok) {
              const d = await r.json();
              const city = d.city || d.locality;
              const state = d.principalSubdivision;
              const country = d.countryName;
              const parts = [city, state, country].filter(Boolean);
              const deduped = parts.filter((part, i) => parts.indexOf(part) === i);
              if (deduped.length) place = deduped.join(', ');
            }
          } catch {}
          resolve({
            lat: p.coords.latitude,
            lng: p.coords.longitude,
            accuracy: p.coords.accuracy,
            capturedAt: new Date(p.timestamp).toISOString(),
            place,
          });
        },
        (err) =>
          reject(new Error(err.code === 1 ? 'Location permission was denied. Allow location for this site and try again.' : 'Could not get your location. Try again.')),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
      );
    });
  }

  async function submit() {
    setBusy(true);
    setError('');
    try {
      const location = await getLocation();
      const s = await api('/api/customer/sessions', { method: 'POST', body: { consent: true, location } });
      onDone(s);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card narrow">
      <h2>Before we start</h2>
      <p className="muted">Video KYC lets you verify your identity on a live call instead of visiting a branch.</p>
      <label className="consent">
        <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
        <span>{text || 'Loading consent text…'}</span>
      </label>
      <p className="muted small">Next, your browser will ask to share your location. This service is only available in India.</p>
      <ErrorBox error={error} />
      <button className="btn primary" disabled={!agreed || busy} onClick={submit}>
        {busy ? 'Getting location…' : 'I agree, share my location'}
      </button>
    </div>
  );
}

function SnapkycStep({ saved, onDone }) {
  const [idNumber, setIdNumber] = useState('');
  const [profile, setProfile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      setProfile(await api(`/api/customer/sessions/${saved.sessionId}/snapkyc`, { method: 'POST', secret: saved.secret, body: { idNumber } }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (profile) {
    return (
      <div className="card narrow">
        <h2>SnapKYC check passed</h2>
        <div className="profile">
          <img src={profile.photo} alt="Photo returned by mock SnapKYC" />
          <dl>
            <dt>Name</dt><dd>{profile.name}</dd>
            <dt>Date of birth</dt><dd>{profile.dob}</dd>
            <dt>ID</dt><dd>XXXX XXXX {profile.idLast4}</dd>
            <dt>Reference</dt><dd><code>{profile.ref}</code></dd>
          </dl>
        </div>
        <p className="muted small">These details are dummy data from a mock SnapKYC service. Only the last 4 ID digits are stored.</p>
        <button className="btn primary" onClick={onDone}>Join the video call</button>
      </div>
    );
  }

  return (
    <div className="card narrow">
      <h2>SnapKYC check (mock)</h2>
      <p className="muted">
        In the real product you would approve this request in your Aadhaar app. Here, enter any <strong>dummy</strong> 12-digit number.
        Never enter a real Aadhaar number.
      </p>
      <form onSubmit={submit} className="stack">
        <label>
          Dummy ID number
          <input inputMode="numeric" value={idNumber} onChange={(e) => setIdNumber(e.target.value)} placeholder="12 digits" />
        </label>
        <button type="button" className="btn link left" onClick={() => setIdNumber(DEMO_ID)}>Use demo ID {DEMO_ID}</button>
        <ErrorBox error={error} />
        <button className="btn primary" disabled={busy || idNumber.replace(/\s/g, '').length !== 12}>
          {busy ? 'Checking…' : 'Run SnapKYC check'}
        </button>
      </form>
    </div>
  );
}

function CallStep({ saved, onFinished, onLeft, refresh }) {
  const [local, setLocal] = useState(null);
  const [remote, setRemote] = useState(null);
  const [state, setState] = useState('starting');
  const [route, setRoute] = useState(null);
  const [challengePrompt, setChallengePrompt] = useState(null);
  const [flashColor, setFlashColor] = useState(null);
  const [idRequest, setIdRequest] = useState(null);
  const [idHint, setIdHint] = useState('');
  const [idUploading, setIdUploading] = useState(false);
  const [digitsChallenge, setDigitsChallenge] = useState(null);
  const [digitsRecording, setDigitsRecording] = useState(false);
  const [digitsSubmitting, setDigitsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [isMuted, setIsMuted] = useState(false);
  const [isVideoOff, setIsVideoOff] = useState(false);
  const callRef = useRef(null);
  const seqRef = useRef(0);
  const pipVideoRef = useRef(null);
  const idVideoRef = useRef(null);
  const activeIdRequestRef = useRef(null);
  const capturedIdsRef = useRef(new Set());
  const localStreamRef = useRef(null);
  const audioRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);

  const submitDigitsAudioBlob = useCallback(
    async (challengeId, blob, mimeType) => {
      const nonce = saved.joinNonce || saved.nonce;
      if (!nonce || !challengeId || !blob || blob.size === 0) return;
      setDigitsSubmitting(true);
      try {
        const audioBase64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const res = String(reader.result || '');
            const idx = res.indexOf(',');
            resolve(idx >= 0 ? res.slice(idx + 1) : res);
          };
          reader.onerror = () => reject(new Error('Could not read recorded audio'));
          reader.readAsDataURL(blob);
        });
        seqRef.current += 1;
        await api(`/api/defense/sessions/${saved.sessionId}/challenges/${challengeId}/respond`, {
          method: 'POST',
          secret: saved.secret,
          body: {
            sessionId: saved.sessionId,
            nonce,
            seq: seqRef.current,
            clientTs: Date.now(),
            response: { audioBase64, mimeType },
          },
        });
        setDigitsChallenge(null);
        setChallengePrompt(null);
      } catch (err) {
        setError(err.message);
      } finally {
        setDigitsSubmitting(false);
      }
    },
    [saved.sessionId, saved.secret, saved.joinNonce, saved.nonce]
  );

  const stopDigitsRecording = useCallback(() => {
    try {
      if (audioRecorderRef.current && audioRecorderRef.current.state !== 'inactive') {
        audioRecorderRef.current.stop();
      }
    } catch {}
  }, []);

  const startDigitsRecording = useCallback(
    (ch) => {
      const s = localStreamRef.current;
      const audioTracks = s?.getAudioTracks?.() || [];
      if (audioTracks.length === 0 || typeof MediaRecorder === 'undefined') return;
      try {
        const audioOnlyStream = new MediaStream([audioTracks[0]]);
        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
        const rec = mimeType ? new MediaRecorder(audioOnlyStream, { mimeType }) : new MediaRecorder(audioOnlyStream);
        audioChunksRef.current = [];
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
        };
        rec.onstop = () => {
          setDigitsRecording(false);
          const finalType = rec.mimeType || mimeType || 'audio/webm';
          const blob = new Blob(audioChunksRef.current, { type: finalType });
          audioRecorderRef.current = null;
          submitDigitsAudioBlob(ch.challengeId, blob, finalType);
        };
        audioRecorderRef.current = rec;
        rec.start(250);
        setDigitsRecording(true);
        setTimeout(() => {
          if (audioRecorderRef.current === rec && rec.state === 'recording') {
            rec.stop();
          }
        }, 5500);
      } catch {}
    },
    [submitDigitsAudioBlob]
  );

  const uploadGuidedIdCrop = useCallback(
    async (req) => {
      if (!req?.challengeId || capturedIdsRef.current.has(req.challengeId)) return;
      const videoEl = idVideoRef.current || pipVideoRef.current;
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return;
      const nonce = saved.joinNonce || saved.nonce;
      if (!nonce) return;

      capturedIdsRef.current.add(req.challengeId);
      setIdUploading(true);
      setIdHint('Capturing ID…');
      try {
        const vw = videoEl.videoWidth;
        const vh = videoEl.videoHeight;
        const box = req.box || { x1: 0.2, y1: 0.165, x2: 0.8, y2: 0.835 };
        const bx1 = Math.max(0, Math.floor((box.x1 ?? 0.2) * vw));
        const by1 = Math.max(0, Math.floor((box.y1 ?? 0.165) * vh));
        const bx2 = Math.min(vw, Math.ceil((box.x2 ?? 0.8) * vw));
        const by2 = Math.min(vh, Math.ceil((box.y2 ?? 0.835) * vh));
        const cw = Math.max(16, bx2 - bx1);
        const ch = Math.max(16, by2 - by1);

        // Capture full-resolution UN-MIRRORED crop directly from camera pixel buffer
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(videoEl, bx1, by1, cw, ch, 0, 0, cw, ch);

        const blob = await new Promise((resolve, reject) => {
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Capture failed'))), 'image/jpeg', 0.92);
        });

        seqRef.current += 1;
        const form = new FormData();
        form.append('file', blob, 'id_crop.jpg');
        form.append('sessionId', saved.sessionId);
        form.append('nonce', nonce);
        form.append('seq', String(seqRef.current));
        form.append('clientTs', String(Date.now()));
        form.append('requestId', String(req.requestId || ''));

        const res = await api(`/api/defense/sessions/${saved.sessionId}/id-capture/${req.challengeId}/upload`, {
          method: 'POST',
          secret: saved.secret,
          form,
        });
        if (res?.hint) setIdHint(res.hint);
        if (res?.captured) {
          activeIdRequestRef.current = null;
          setIdRequest(null);
          setChallengePrompt(null);
        }
      } catch (err) {
        capturedIdsRef.current.delete(req.challengeId);
        setIdHint(err.message || 'Could not upload ID. Hold steady and try again.');
      } finally {
        setIdUploading(false);
      }
    },
    [saved.sessionId, saved.secret, saved.joinNonce, saved.nonce]
  );

  useEffect(() => {
    let cancelled = false;
    let stream;
    (async () => {
      try {
        stream = await getCamera();
        if (cancelled) return stopStream(stream);
        localStreamRef.current = stream;
        setLocal(stream);
        const call = await startCall({
          role: 'customer',
          sessionId: saved.sessionId,
          auth: { secret: saved.secret },
          localStream: stream,
          onRemoteStream: setRemote,
          onState: setState,
          onRoute: setRoute,
          onCallEnded: () => onFinished(),
          onChallenge: (ch) => {
            // Customer UI shows ONLY a neutral prompt, never alerts or scores.
            const p = ch?.payload || {};
            if (ch?.type === 'head_pose' && p.directions?.length) {
              setChallengePrompt(`Please turn your head in order: ${p.directions.join(' → ')}`);
            } else if (ch?.type === 'closer_farther' && p.sequence?.length) {
              setChallengePrompt(`Please move your face in order: ${p.sequence.join(', then ')}`);
            } else if (ch?.type === 'read_digits' && p.digits) {
              setChallengePrompt(`Please read these digits aloud clearly: ${p.digits.split('').join(' ')}`);
              setDigitsChallenge({ challengeId: ch.challengeId, digits: p.digits });
              startDigitsRecording(ch);
            } else if (ch?.type === 'hand_occlusion') {
              setChallengePrompt(p.prompt || 'Briefly cover half your face with your hand, then remove it.');
            } else if (ch?.type === 'screen_flash' && p.colors?.length) {
              setChallengePrompt('Look directly at the screen during the brief colour lighting check.');
              const stepMs = Number(p.stepMs) || 500;
              const nonce = saved.joinNonce || saved.nonce;
              if (nonce && ch.challengeId) {
                seqRef.current += 1;
                api(`/api/defense/sessions/${saved.sessionId}/challenges/${ch.challengeId}/respond`, {
                  method: 'POST',
                  secret: saved.secret,
                  body: {
                    sessionId: saved.sessionId,
                    nonce,
                    seq: seqRef.current,
                    clientTs: Date.now(),
                    response: { phase: 'started' },
                  },
                }).catch(() => {});
              }
              p.colors.forEach((col, i) => {
                setTimeout(() => setFlashColor(col), i * stepMs);
              });
              setTimeout(() => setFlashColor(null), p.colors.length * stepMs + 150);
            } else if (ch?.type === 'id_capture') {
              const req = {
                challengeId: ch.challengeId,
                requestId: p.requestId,
                box: p.box || { x1: 0.2, y1: 0.165, x2: 0.8, y2: 0.835 },
                prompt: p.prompt || 'Hold your ID inside the box',
                attempt: p.attempt || 1,
                maxAttempts: p.maxAttempts || 3,
              };
              activeIdRequestRef.current = req;
              setIdRequest(req);
              setIdHint(req.prompt);
              setChallengePrompt(req.prompt);
            } else {
              setChallengePrompt('Please follow the officer instructions.');
            }
          },
          onIdHint: (ev) => {
            if (activeIdRequestRef.current && ev?.challengeId === activeIdRequestRef.current.challengeId && ev.hint) {
              setIdHint(ev.hint);
            }
          },
          onIdAutoCapture: (ev) => {
            const current = activeIdRequestRef.current;
            if (current && (!ev?.challengeId || ev.challengeId === current.challengeId)) {
              uploadGuidedIdCrop(current);
            }
          },
          onChallengeDone: (ev) => {
            setChallengePrompt(null);
            setFlashColor(null);
            setDigitsChallenge(null);
            setDigitsRecording(false);
            if (!ev?.challengeId || activeIdRequestRef.current?.challengeId === ev.challengeId) {
              activeIdRequestRef.current = null;
              setIdRequest(null);
              setIdHint('');
            }
          },
        });
        if (cancelled) {
          call?.close();
          stopStream(stream);
          return;
        }
        callRef.current = call;
        const nonce = saved.joinNonce || saved.nonce;
        if (nonce) {
          const videoTrack = stream.getVideoTracks?.()[0];
          const rawDevices = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []);
          const metadata = {
            activeCameraLabel: videoTrack?.label || '',
            trackSettings: videoTrack?.getSettings?.() || {},
            devices: (rawDevices || []).map((d) => ({ kind: d.kind, label: d.label })),
            webdriver: Boolean(navigator.webdriver),
            headlessSignals: {
              uaHeadless: /headless/i.test(navigator.userAgent || ''),
              pluginsLength: navigator.plugins?.length ?? 0,
              languagesEmpty: !(navigator.languages?.length),
              cdcProps: Boolean(window.cdc_adoQpoasnfa76pfcZLmcfl_Array),
            },
            screen: { width: window.screen?.width || 0, height: window.screen?.height || 0 },
            userAgent: navigator.userAgent || '',
          };
          seqRef.current += 1;
          api(`/api/defense/sessions/${saved.sessionId}/metadata`, {
            method: 'POST',
            secret: saved.secret,
            body: {
              sessionId: saved.sessionId,
              nonce,
              seq: seqRef.current,
              clientTs: Date.now(),
              metadata,
            },
          }).catch(() => {});
        }
      } catch (err) {
        setError(err.message);
      }
    })();
    return () => {
      cancelled = true;
      callRef.current?.close();
      stopStream(stream);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved.sessionId]);

  // Periodically send raw outbound video stats while connected (server judges timing/resolution drift).
  useEffect(() => {
    const nonce = saved.joinNonce || saved.nonce;
    if (state !== 'connected' || !nonce) return;
    let cooldownUntil = 0;
    const t = setInterval(async () => {
      if (document.hidden || Date.now() < cooldownUntil) return;
      const stats = await callRef.current?.getVideoStats?.();
      if (!stats) return;
      seqRef.current += 1;
      api(`/api/defense/sessions/${saved.sessionId}/events`, {
        method: 'POST',
        secret: saved.secret,
        body: {
          sessionId: saved.sessionId,
          nonce,
          seq: seqRef.current,
          clientTs: Date.now(),
          eventType: 'webrtc_stats',
          payload: stats,
        },
      }).catch((e) => {
        if (e.status === 429) cooldownUntil = Date.now() + 30000;
      });
    }, 6000);
    return () => clearInterval(t);
  }, [state, saved.sessionId, saved.secret, saved.joinNonce, saved.nonce]);

  // Safety net: if the agent's "call ended" message is missed, notice the status change.
  useEffect(() => {
    let cooldownUntil = 0;
    const t = setInterval(async () => {
      if (document.hidden || Date.now() < cooldownUntil) return;
      const s = await refresh();
      if (!s) {
        cooldownUntil = Date.now() + 15000;
        return;
      }
      if (!['waiting', 'in_call'].includes(s.status)) onFinished();
    }, 8000);
    return () => clearInterval(t);
  }, [refresh, onFinished]);

  const toggleMute = () => {
    if (!local) return;
    const next = !isMuted;
    local.getAudioTracks().forEach((track) => {
      track.enabled = !next;
    });
    setIsMuted(next);
  };

  const toggleVideo = () => {
    if (!local) return;
    const next = !isVideoOff;
    local.getVideoTracks().forEach((track) => {
      track.enabled = !next;
    });
    setIsVideoOff(next);
  };

  const handleHangUp = async () => {
    if (window.confirm('Are you sure you want to leave this video KYC call?')) {
      try {
        await api(`/api/customer/sessions/${saved.sessionId}/leave`, {
          method: 'POST',
          secret: saved.secret,
        });
      } catch {}
      callRef.current?.leaveCall();
      callRef.current?.close();
      stopStream(local);
      onLeft();
    }
  };

  const message =
    state === 'connected' ? 'Connected to your KYC officer. This call is being recorded.'
      : state === 'peer-left' ? 'The officer disconnected. Please wait, they may rejoin.'
        : state === 'failed' || state === 'disconnected' ? 'Connection interrupted. Retrying…'
          : state.startsWith('error') ? state.replace('error: ', 'Problem: ')
            : remote ? 'Connecting…' : 'Waiting for a KYC officer to join. Please keep this page open.';

  return (
    <div className="card call-card">
      <div className="row between call-header">
        <h2>Live Video KYC Call</h2>
        <span className="badge badge-in_call">V-CIP Session</span>
      </div>
      <ErrorBox error={error} />
      {flashColor && (
        <div
          className="screen-flash-overlay"
          style={{
            backgroundColor:
              flashColor === 'red'
                ? 'rgba(239, 68, 68, 0.72)'
                : flashColor === 'green'
                ? 'rgba(34, 197, 94, 0.72)'
                : 'rgba(59, 130, 246, 0.72)',
          }}
        />
      )}
      {idRequest && (
        <div className="alert alert-ok">
          <strong>ID Capture:</strong> {idHint || idRequest.prompt || 'Hold your ID inside the box'}
        </div>
      )}
      {!idRequest && challengePrompt && (
        <div className="alert alert-ok row between">
          <span>{challengePrompt}</span>
          {digitsChallenge && (
            <button
              type="button"
              className="btn small primary"
              disabled={digitsSubmitting || !digitsRecording}
              onClick={stopDigitsRecording}
            >
              {digitsSubmitting ? 'Verifying speech…' : digitsRecording ? 'Done speaking' : 'Recording…'}
            </button>
          )}
        </div>
      )}
      <div className={`status-line ${state === 'connected' ? 'ok' : ''}`}>
        {state === 'connected' && <span className="rec-dot" />} {message}
      </div>
      <div className="video-stage">
        {idRequest && local ? (
          <div className="id-align-stage">
            <StreamVideo stream={local} muted videoRef={idVideoRef} className="video-main id-unmirrored" />
            <div className="id-capture-overlay" aria-hidden="true">
              <div
                className="id-capture-box"
                style={{
                  left: `${((idRequest.box?.x1 ?? 0.2) * 100).toFixed(2)}%`,
                  top: `${((idRequest.box?.y1 ?? 0.165) * 100).toFixed(2)}%`,
                  width: `${(((idRequest.box?.x2 ?? 0.8) - (idRequest.box?.x1 ?? 0.2)) * 100).toFixed(2)}%`,
                  height: `${(((idRequest.box?.y2 ?? 0.835) - (idRequest.box?.y1 ?? 0.165)) * 100).toFixed(2)}%`,
                }}
              >
                <span className="id-capture-label">{idHint || 'Hold your ID inside the box'}</span>
              </div>
            </div>
            <button
              type="button"
              className="btn small primary id-manual-btn"
              disabled={idUploading}
              onClick={() => uploadGuidedIdCrop(idRequest)}
            >
              {idUploading ? 'Capturing…' : 'Capture ID now'}
            </button>
          </div>
        ) : remote ? (
          <StreamVideo stream={remote} className="video-main" />
        ) : (
          <div className="video-main placeholder">
            <div className="pulse-indicator" />
            <p>Waiting for the KYC officer to join…</p>
            <span className="muted small">Your camera is live and ready</span>
          </div>
        )}

        {local && !idRequest && (
          <div className="video-pip-container">
            <StreamVideo stream={local} muted mirrored videoRef={pipVideoRef} className={`video-pip ${isVideoOff ? 'pip-hidden' : ''}`} />
            {isVideoOff && (
              <div className="pip-video-off">
                <span>📷 Camera Off</span>
              </div>
            )}
            {isMuted && <span className="pip-mute-badge">🔇 Muted</span>}
          </div>
        )}

        <CallControlsBar
          isMuted={isMuted}
          onToggleMute={toggleMute}
          isVideoOff={isVideoOff}
          onToggleVideo={toggleVideo}
          onHangUp={handleHangUp}
          hangUpLabel="Leave Call"
          state={state}
          route={route}
        />
      </div>
      <p className="muted small center">
        Keep your face clearly visible and your dummy ID card ready. The officer will ask you a few questions.
      </p>
    </div>
  );
}

function LeftStep({ onRejoin, onRestart, refresh }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleRejoin() {
    setBusy(true);
    setError('');
    const s = await refresh();
    setBusy(false);
    if (s && ['waiting', 'in_call'].includes(s.status)) {
      onRejoin();
    } else {
      setError(
        s?.status === 'approved' || s?.status === 'rejected'
          ? 'This session has already been decided by the reviewer.'
          : 'This session is no longer waiting for a call.'
      );
    }
  }

  return (
    <div className="card narrow center">
      <div className="big-icon bad">⏏</div>
      <h2>You left the call</h2>
      <p className="muted">You disconnected from the video KYC call before it was completed.</p>
      <ErrorBox error={error} />
      <div className="row center">
        <button className="btn primary" onClick={handleRejoin} disabled={busy}>
          {busy ? 'Checking session…' : 'Rejoin call'}
        </button>
        <button className="btn" onClick={onRestart}>Start over</button>
      </div>
    </div>
  );
}

function ResultStep({ session, onRestart }) {
  if (session.status === 'approved') {
    const verifyUrl = `${window.location.origin}/verify#token=${session.token}`;
    return (
      <div className="card narrow center">
        <div className="big-icon ok">✓</div>
        <h2>KYC approved</h2>
        <p className="muted">A second officer approved your video KYC. This signed token proves it. Anyone can scan the QR or paste the token on the check page.</p>
        <QrImage text={verifyUrl} />
        <textarea className="token" readOnly value={session.token} rows={5} onFocus={(e) => e.target.select()} />
        <div className="row center">
          <button className="btn" onClick={() => navigator.clipboard?.writeText(session.token)}>Copy token</button>
          <Link className="btn primary" to={`/verify#token=${session.token}`}>Open check page</Link>
        </div>
        <p className="muted small">Valid until {new Date(session.tokenExpiresAt).toLocaleString()}</p>
      </div>
    );
  }
  if (session.status === 'rejected') {
    return (
      <div className="card narrow center">
        <div className="big-icon bad">✕</div>
        <h2>KYC not approved</h2>
        <div className="alert alert-error">Reason: {session.rejectionReason}</div>
        <p className="muted">You can try again with a new session.</p>
        <button className="btn primary" onClick={onRestart}>Try again</button>
      </div>
    );
  }
  return (
    <div className="card narrow center">
      <div className="spinner" />
      <h2>Your call is being reviewed</h2>
      <p className="muted">A second officer checks every video KYC before it is approved. This page updates automatically.</p>
    </div>
  );
}
