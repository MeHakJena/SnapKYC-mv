import { describe, it, expect } from 'vitest';
import {
  computeSilentFaceCropBox,
  preprocessMiniFasNetTensor,
  preprocessMini128Tensor,
  createPassivePadDetector,
} from '../../src/defense/detectors/passivePad.js';
import {
  preprocessEffB4Tensor,
  createDeepfakeLiveEffB4Detector,
  createDeepfakePostCallEffB4Detector,
} from '../../src/defense/detectors/deepfakeEffB4.js';
import { transcribeAudioWithVosk } from '../../src/defense/detectors/voskAsr.js';
import { evaluateReadDigits } from '../../src/defense/detectors/livenessChallenges.js';
import { buildCheckTable, evaluateSessionRisk } from '../../src/defense/riskEngine.js';
import { ensureRenderPadModels, sha256Buffer } from '../../scripts/fetchRenderPadModels.mjs';

function makeTestRgb(w = 160, h = 120) {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      buf[i] = 200;     // R
      buf[i + 1] = 110; // G
      buf[i + 2] = 40;  // B
    }
  }
  return buf;
}

/** Build a valid minimal 16kHz mono 16-bit PCM WAV buffer for ASR transport tests. */
function makeSilence16kWav(samples = 1600) {
  const dataLen = samples * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);      // PCM
  buf.writeUInt16LE(1, 22);      // mono
  buf.writeUInt32LE(16000, 24);  // 16kHz
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);     // 16-bit
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  return buf;
}

describe('MiniFASNet PAD & DeepfakeBench EfficientNet-B4 preprocessing + config switches', () => {
  it('computes exact Silent-Face 2.7x and 4.0x crop bounds shifted inside frame boundaries', () => {
    const face = { x1: 0.35, y1: 0.25, x2: 0.65, y2: 0.65 };
    const b27 = computeSilentFaceCropBox(320, 240, face, 2.7);
    const b40 = computeSilentFaceCropBox(320, 240, face, 4.0);

    expect(b27.left).toBeGreaterThanOrEqual(0);
    expect(b27.top).toBeGreaterThanOrEqual(0);
    expect(b27.right).toBeLessThan(320);
    expect(b27.bottom).toBeLessThan(240);
    expect(b40.right - b40.left).toBeGreaterThanOrEqual(b27.right - b27.left);

    // Near top-left corner shifts box right/down instead of shrinking below scale when possible
    const corner = computeSilentFaceCropBox(320, 240, { x1: 0.0, y1: 0.0, x2: 0.2, y2: 0.2 }, 2.7);
    expect(corner.left).toBe(0);
    expect(corner.top).toBe(0);
    expect(corner.right).toBeGreaterThan(64);
  });

  it('produces BGR [0..255] NCHW (1,3,80,80) for MiniFASNet and [0..1] (1,3,128,128) for optional Mini128', () => {
    const rgb = makeTestRgb(160, 120);
    const face = { x1: 0.25, y1: 0.2, x2: 0.75, y2: 0.8 };

    const t80 = preprocessMiniFasNetTensor(rgb, 160, 120, face, 2.7, 80);
    expect(t80.dims).toEqual([1, 3, 80, 80]);
    const plane80 = 80 * 80;
    // Pixel (R=200, G=110, B=40) -> BGR order means channel 0 ~ 40, channel 1 ~ 110, channel 2 ~ 200
    expect(t80.data[0]).toBeCloseTo(40, 0);
    expect(t80.data[plane80]).toBeCloseTo(110, 0);
    expect(t80.data[2 * plane80]).toBeCloseTo(200, 0);

    const t128 = preprocessMini128Tensor(rgb, 160, 120, face, 1.5, 128);
    expect(t128.dims).toEqual([1, 3, 128, 128]);
    const plane128 = 128 * 128;
    expect(t128.data[0]).toBeCloseTo(40 / 255, 2);
    expect(t128.data[2 * plane128]).toBeCloseTo(200 / 255, 2);
  });

  it('produces RGB [-1..1] NCHW (1,3,256,256) matching DeepfakeBench EfficientNet-B4 normalization', () => {
    const rgb = makeTestRgb(320, 240);
    const face = { x1: 0.25, y1: 0.2, x2: 0.75, y2: 0.8 };
    const t256 = preprocessEffB4Tensor(rgb, 320, 240, face);
    expect(t256.dims).toEqual([1, 3, 256, 256]);
    const plane = 256 * 256;
    // (R=200/255 - 0.5) / 0.5, (G=110/255 - 0.5) / 0.5, (B=40/255 - 0.5) / 0.5
    expect(t256.data[0]).toBeCloseTo((200 / 255 - 0.5) / 0.5, 2);
    expect(t256.data[plane]).toBeCloseTo((110 / 255 - 0.5) / 0.5, 2);
    expect(t256.data[2 * plane]).toBeCloseTo((40 / 255 - 0.5) / 0.5, 2);
  });

  it('switches cleanly between passive_pad_minifasnet variants via config/opts', async () => {
    const det = createPassivePadDetector({ variant: 'both', inferenceFn: async () => 0.88 });
    expect(det.name).toBe('passive_pad_minifasnet');
    const out = await det.analyze({ sessionId: 's-pad' }, { kind: 'frame', rgb: makeTestRgb(), width: 160, height: 120, timestampMs: 10 });
    expect(out.passed).toBe(false);
    expect(out.reasonCode).toBe('PASSIVE_PAD_SPOOF');
    expect(out.evidence.variant).toBe('both');
  });
});

describe('Local Vosk ASR verification & anti-spoof browser isolation', () => {
  it('posts 16kHz mono PCM WAV and digit grammar to Vosk HTTP endpoint without trusting browser transcript', async () => {
    const wav = makeSilence16kWav();
    let postedBody = null;
    const fakeFetch = async (_url, opts) => {
      postedBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({ ok: true, transcript: 'seven oh three nine' }),
      };
    };

    const voskOut = await transcribeAudioWithVosk(wav.toString('base64'), {
      mimeType: 'audio/wav',
      asrApiUrl: 'http://127.0.0.1:5055',
      grammarWords: ['zero', 'oh', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
      fetchImpl: fakeFetch,
    });
    expect(voskOut.ok).toBe(true);
    expect(voskOut.transcript).toBe('seven oh three nine');
    expect(postedBody.grammar).toContain('oh');
    expect(postedBody.grammar).toContain('[unk]');

    // When asrProvider=vosk, spoofed browser transcript ("4819") MUST be ignored!
    const ignoredClientTranscript = await evaluateReadDigits({
      expectedDigits: '4819',
      response: { transcript: '4819', audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
      asrFn: async () => 'nine one one two',
      cfg: { asrProvider: 'vosk' },
    });
    expect(ignoredClientTranscript.detector).toBe('asr_vosk_digits');
    expect(ignoredClientTranscript.passed).toBe(false);
    expect(ignoredClientTranscript.recognizedDigits).toBe('9112');
    expect(ignoredClientTranscript.stub).toBe(false);

    // Real spoken match passes cleanly
    const verifiedPass = await evaluateReadDigits({
      expectedDigits: '4819',
      response: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
      asrFn: async () => 'four eight one nine',
      cfg: { asrProvider: 'vosk' },
    });
    expect(verifiedPass.detector).toBe('asr_vosk_digits');
    expect(verifiedPass.passed).toBe(true);
    expect(verifiedPass.stub).toBe(false);
  });

  it('falls back gracefully to not_evaluated STUB if local Vosk ASR service is offline', async () => {
    const wav = makeSilence16kWav();
    const res = await evaluateReadDigits({
      expectedDigits: '4819',
      response: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
      cfg: { asrProvider: 'vosk', asrApiUrl: 'http://127.0.0.1:59999', asrTimeoutMs: 400 },
    });
    expect(res.detector).toBe('STUB_asr_digits');
    expect(res.stub).toBe(true);
    expect(res.status).toBe('not_evaluated');
  });
});

describe('Risk engine: treats remaining STUB results as not_evaluated instead of passed', () => {
  it('excludes STUB / not_evaluated rows from PASS counts and linear/SHAP risk calculations', () => {
    const events = [
      {
        detector: 'face_count',
        layer: 'biometric',
        mode: 'live',
        version: '1.0.0',
        score: 0.02,
        passed: true,
        reason_code: 'FACE_COUNT_OK',
        message: '1 face',
        evidence: { stub: false },
      },
      {
        detector: 'STUB_aadhaar_ekyc',
        layer: 'document',
        mode: 'live',
        version: '1.0.0-STUB',
        score: 0.05,
        passed: true,
        reason_code: 'STUB_EKYC_VALID',
        message: '[STUB] eKYC mock valid',
        evidence: { stub: true },
      },
      {
        detector: 'passive_pad_minifasnet',
        layer: 'pad',
        mode: 'both',
        version: '2.0.0-STUB',
        score: 0.05,
        passed: true,
        reason_code: 'STUB_PAD_UNAVAILABLE',
        message: '[STUB] weights missing',
        evidence: { stub: true, status: 'not_evaluated' },
      },
    ];

    const table = buildCheckTable(events);
    const ekycRow = table.find((r) => r.detector === 'STUB_aadhaar_ekyc');
    const padRow = table.find((r) => r.detector === 'passive_pad_minifasnet');
    const faceRow = table.find((r) => r.detector === 'face_count');

    expect(ekycRow.status).toBe('not_evaluated');
    expect(ekycRow.passed).toBeNull();
    expect(padRow.status).toBe('not_evaluated');
    expect(padRow.passed).toBeNull();
    expect(faceRow.status).toBe('passed');
    expect(faceRow.passed).toBe(true);

    const risk = evaluateSessionRisk({ events, alerts: [], challenges: [] });
    // Only non-stub `face_count` enters featureContributions / risk weighting!
    expect(risk.featureContributions.map((f) => f.feature)).toEqual(['face_count']);
  });
});

describe('Remote ML HTTP inference fallbacks (Free-Tier Split)', () => {
  it('routes PAD, deepfake live/batch, and Vosk ASR to remote HTTP endpoints with optional Bearer token', async () => {
    const face = { x1: 0.25, y1: 0.2, x2: 0.75, y2: 0.8 };
    const rgb = makeTestRgb(160, 120);
    const seenAuth = [];
    const seenUrls = [];

    const mockFetch = async (url, opts) => {
      seenUrls.push(url);
      seenAuth.push(opts.headers?.Authorization);
      const body = JSON.parse(opts.body);
      if (url.endsWith('/pad')) {
        expect(body.faceBox).toEqual(face);
        expect(typeof body.imageBase64).toBe('string');
        return { ok: true, json: async () => ({ ok: true, score: 0.82, minifasScore: 0.82 }) };
      }
      if (url.endsWith('/deepfake')) {
        expect(body.faceBox).toEqual(face);
        return { ok: true, json: async () => ({ ok: true, score: 0.77 }) };
      }
      if (url.endsWith('/deepfake/batch')) {
        expect(body.frames.length).toBe(2);
        return { ok: true, json: async () => ({ ok: true, scores: [0.71, 0.79] }) };
      }
      if (url.endsWith('/transcribe')) {
        return { ok: true, json: async () => ({ ok: true, transcript: 'one two three four' }) };
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const missing = '/tmp/nonexistent-snapkyc-model.onnx';
    const padDet = createPassivePadDetector({
      model27Path: missing,
      model40Path: missing,
      mini128Path: missing,
      apiUrl: 'https://example.hf.space/',
      apiToken: 'secret-tok',
      fetchImpl: mockFetch,
    });
    const padRes = await padDet.analyze(
      { sessionId: 's-rem' },
      { kind: 'frame', rgb, width: 160, height: 120, faces: [face], timestampMs: 100 }
    );
    expect(padRes.passed).toBe(false);
    expect(padRes.reasonCode).toBe('PASSIVE_PAD_SPOOF');
    expect(padRes.evidence.remote).toBe(true);
    expect(padRes.evidence.stub).toBe(false);

    const dfLiveDet = createDeepfakeLiveEffB4Detector({
      modelPath: missing,
      apiUrl: 'https://example.hf.space',
      apiToken: 'secret-tok',
      fetchImpl: mockFetch,
    });
    const dfLiveRes = await dfLiveDet.analyze(
      { sessionId: 's-rem' },
      { kind: 'frame', rgb, width: 160, height: 120, faces: [face], timestampMs: 200 }
    );
    expect(dfLiveRes.passed).toBe(false);
    expect(dfLiveRes.reasonCode).toBe('DEEPFAKE_LIVE_DETECTED');
    expect(dfLiveRes.evidence.remote).toBe(true);

    const dfPostDet = createDeepfakePostCallEffB4Detector({
      modelPath: missing,
      apiUrl: 'https://example.hf.space',
      apiToken: 'secret-tok',
      fetchImpl: mockFetch,
    });
    const dfPostRes = await dfPostDet.analyze(
      { sessionId: 's-rem' },
      {
        kind: 'frame_sequence',
        timestampMs: 300,
        data: {
          frames: [
            { rgb, width: 160, height: 120, box: face },
            { rgb, width: 160, height: 120, box: face },
          ],
        },
      }
    );
    expect(dfPostRes.passed).toBe(false);
    expect(dfPostRes.reasonCode).toBe('DEEPFAKE_POSTCALL_DETECTED');
    expect(dfPostRes.evidence.remote).toBe(true);
    expect(dfPostRes.score).toBeCloseTo(0.75, 2);

    const wav = makeSilence16kWav();
    const asrRes = await transcribeAudioWithVosk(wav.toString('base64'), {
      mimeType: 'audio/wav',
      asrApiUrl: 'https://example.hf.space',
      apiToken: 'secret-tok',
      fetchImpl: mockFetch,
    });
    expect(asrRes.ok).toBe(true);
    expect(seenUrls).toEqual([
      'https://example.hf.space/pad',
      'https://example.hf.space/deepfake',
      'https://example.hf.space/deepfake/batch',
      'https://example.hf.space/transcribe',
    ]);
    expect(seenAuth.every((a) => a === 'Bearer secret-tok')).toBe(true);
  });

  it('degrades remote PAD and deepfake HTTP failures safely to not_evaluated stubs', async () => {
    const face = { x1: 0.25, y1: 0.2, x2: 0.75, y2: 0.8 };
    const rgb = makeTestRgb(160, 120);
    const missing = '/tmp/nonexistent-snapkyc-model.onnx';
    const failFetch = async () => ({ ok: false, status: 503 });

    const padDet = createPassivePadDetector({
      model27Path: missing,
      model40Path: missing,
      apiUrl: 'https://example.hf.space',
      fetchImpl: failFetch,
    });
    const padOut = await padDet.analyze(
      { sessionId: 's-down' },
      { kind: 'frame', rgb, width: 160, height: 120, faces: [face], timestampMs: 10 }
    );
    expect(padOut.evidence.stub).toBe(true);
    expect(padOut.evidence.status).toBe('not_evaluated');

    const dfPostDet = createDeepfakePostCallEffB4Detector({
      modelPath: missing,
      apiUrl: 'https://example.hf.space',
      fetchImpl: failFetch,
    });
    const dfOut = await dfPostDet.analyze(
      { sessionId: 's-down' },
      { kind: 'frame_sequence', timestampMs: 20, data: { frames: [{ rgb, width: 160, height: 120, box: face }] } }
    );
    expect(dfOut.evidence.stub).toBe(true);
    expect(dfOut.evidence.status).toBe('not_evaluated');
  });

  it('fetches and SHA-256 verifies tiny Apache-2.0 MiniFASNet PAD models idempotently', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snapkyc-pad-fetch-'));
    try {
      const payload = Buffer.from('mock-minifas-onnx-bytes');
      const models = [{ filename: 'tiny_pad.onnx', url: 'https://example.invalid/tiny_pad.onnx', sha256: sha256Buffer(payload) }];
      let fetches = 0;
      const mockFetch = async () => {
        fetches++;
        return { ok: true, arrayBuffer: async () => payload };
      };

      const first = await ensureRenderPadModels({ destDir: tmpDir, models, fetchImpl: mockFetch });
      expect(first[0]).toMatchObject({ filename: 'tiny_pad.onnx', status: 'downloaded' });
      expect(fetches).toBe(1);

      // Second run uses cached file without re-downloading
      const second = await ensureRenderPadModels({ destDir: tmpDir, models, fetchImpl: mockFetch });
      expect(second[0]).toMatchObject({ filename: 'tiny_pad.onnx', status: 'cached' });
      expect(fetches).toBe(1);

      // Corrupt hash fails cleanly without throwing
      const bad = await ensureRenderPadModels({
        destDir: tmpDir,
        models: [{ filename: 'bad.onnx', url: 'https://example.invalid/bad.onnx', sha256: 'deadbeef' }],
        fetchImpl: mockFetch,
      });
      expect(bad[0].status).toBe('failed');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
