import { MAX_AUDIO_BYTES, PhoWhisper } from './phowhisper.mjs';

const MODES = new Set(['preview', 'paste', 'agent', 'ask']);

function rejectUpload(req, statusCode, message) {
  // Drain the request so the caller can still send an HTTP error for chunked uploads.
  req.resume();
  throw Object.assign(new Error(message), { statusCode });
}

async function readRecording(req, limit) {
  const tooLarge = 'Đoạn thu âm vượt giới hạn ' + Math.round(limit / 1048576) + ' MiB.';
  if (Number(req.headers['content-length']) > limit) rejectUpload(req, 413, tooLarge);
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) rejectUpload(req, 413, tooLarge);
    chunks.push(chunk);
  }
  if (size < 128) rejectUpload(req, 400, 'Đoạn thu âm quá ngắn hoặc rỗng.');
  return Buffer.concat(chunks, size);
}

function recordingSeconds(audio, header) {
  const reported = Number(header);
  if (Number.isFinite(reported) && reported > 0) return Math.round(reported * 10) / 10;
  const wav = audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE';
  const rate = wav ? Math.max(8000, audio.readUInt32LE(28) || 32000) : 16000;
  return Math.max(0.5, Math.round(((audio.length - (wav ? 44 : 0)) / rate) * 10) / 10);
}

// Embed a single worker directly in a Node HTTP server. The host authenticates
// requests first and decides how to handle non-preview transcripts afterwards.
export class PhoWhisperProxy extends PhoWhisper {
  get voiceStatus() {
    return { sttEngine: 'phowhisper', sttLanguage: 'vi', phoWhisper: this.status };
  }

  async transcribeRequest(req, { signal, defaultMode = 'preview', maxBytes = MAX_AUDIO_BYTES } = {}) {
    const expected = String(req.headers['x-stt-engine'] || '').trim().toLowerCase();
    if (expected && expected !== 'phowhisper') {
      rejectUpload(req, 409, 'Máy chủ này chỉ nhận dạng bằng PhoWhisper.');
    }
    const header = String(req.headers['x-voice-mode'] || '').trim().toLowerCase();
    const modes = new URL(req.url, 'http://localhost').searchParams.getAll('mode');
    const query = String(modes[0] || '').trim().toLowerCase();
    const mode = header || query || defaultMode;
    if (modes.length > 1 || (header && query && header !== query) || !MODES.has(mode)) {
      rejectUpload(req, 400, 'Chế độ giọng nói không hợp lệ.');
    }

    const audio = await readRecording(req, Math.min(maxBytes, MAX_AUDIO_BYTES));
    signal?.throwIfAborted();
    const audioSec = recordingSeconds(audio, req.headers['x-audio-sec']);
    const text = (await this.transcribe(audio, signal)).trim();
    signal?.throwIfAborted();
    return { mode, text, audioSec, ...this.voiceStatus };
  }
}
