// Local Vosk ASR bridge: transcodes browser WebM/Opus/Ogg audio into 16kHz mono PCM WAV
// using ffmpeg-static (or system ffmpeg) and forwards it to the local Vosk HTTP service (`ASR_API_URL`).
// Never accepts browser transcripts — only transcribes real server-received audio.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { defenseConfig } from '../../../config/defense.config.js';

async function resolveFfmpegBin() {
  try {
    const mod = await import('ffmpeg-static');
    if (mod?.default) return mod.default;
  } catch {}
  return 'ffmpeg';
}

function is16kMonoPcmWav(buf) {
  if (!buf || buf.length < 44) return false;
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF') return false;
  if (buf.subarray(8, 12).toString('ascii') !== 'WAVE') return false;
  const audioFormat = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  return audioFormat === 1 && channels === 1 && sampleRate === 16000 && bitsPerSample === 16;
}

function guessExtFromMime(mimeType = '') {
  const m = String(mimeType).toLowerCase();
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('wav')) return 'wav';
  return 'webm';
}

/**
 * Convert an arbitrary compressed audio buffer (WebM/Opus/Ogg/WAV) to 16kHz mono 16-bit PCM WAV.
 */
export async function transcodeAudioTo16kWav(audioBuffer, mimeType = 'audio/webm') {
  if (is16kMonoPcmWav(audioBuffer)) return audioBuffer;

  const ffmpegBin = await resolveFfmpegBin();
  const token = crypto.randomBytes(6).toString('hex');
  const ext = guessExtFromMime(mimeType);
  const inPath = path.join(os.tmpdir(), `snapkyc-asr-in-${token}.${ext}`);
  const outPath = path.join(os.tmpdir(), `snapkyc-asr-out-${token}.wav`);

  await fs.writeFile(inPath, audioBuffer);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(
        ffmpegBin,
        ['-y', '-v', 'error', '-i', inPath, '-ac', '1', '-ar', '16000', '-f', 'wav', '-acodec', 'pcm_s16le', outPath],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += c.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`ffmpeg audio transcode failed (${code}): ${stderr.trim()}`));
        resolve();
      });
    });
    return await fs.readFile(outPath);
  } finally {
    await Promise.all([fs.unlink(inPath).catch(() => {}), fs.unlink(outPath).catch(() => {})]);
  }
}

/**
 * Send audioBase64 to the local Vosk ASR HTTP service (`POST /transcribe`).
 * Returns `{ ok: true, transcript }` or `{ ok: false, reason }` if service is offline.
 */
export async function transcribeAudioWithVosk(
  audioBase64,
  {
    mimeType = 'audio/webm',
    asrApiUrl = defenseConfig.detectors.readDigits.asrApiUrl,
    grammarWords = defenseConfig.detectors.readDigits.grammarWords,
    timeoutMs = defenseConfig.detectors.readDigits.asrTimeoutMs,
    apiToken = defenseConfig.detectors.readDigits.apiToken,
    fetchImpl = fetch,
  } = {}
) {
  if (!audioBase64) return { ok: false, reason: 'NO_AUDIO_PROVIDED' };
  if (!asrApiUrl) return { ok: false, reason: 'ASR_URL_NOT_CONFIGURED' };

  const rawBuf = Buffer.from(String(audioBase64).replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (rawBuf.length < 32) return { ok: false, reason: 'AUDIO_TOO_SHORT' };

  let wavBuf;
  try {
    wavBuf = await transcodeAudioTo16kWav(rawBuf, mimeType);
  } catch (err) {
    return { ok: false, reason: `AUDIO_TRANSCODE_ERROR: ${err.message}` };
  }

  try {
    const endpoint = `${asrApiUrl.replace(/\/+$/, '')}/transcribe`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        pcmWavBase64: wavBuf.toString('base64'),
        grammar: [...(grammarWords || []), '[unk]'],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      return { ok: false, reason: `ASR_HTTP_${resp.status}` };
    }
    const data = await resp.json();
    if (!data?.ok) {
      return { ok: false, reason: data?.error || 'ASR_RESPONSE_NOT_OK' };
    }
    return {
      ok: true,
      transcript: String(data.transcript || '').trim(),
      words: data.words || [],
    };
  } catch (err) {
    return { ok: false, reason: `ASR_UNREACHABLE: ${err.message}` };
  }
}
