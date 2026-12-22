import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('../sidecars/phowhisper_worker.py', import.meta.url));
const SETUP_ERROR = 'Chưa cài PhoWhisper. Chạy npm run setup:phowhisper rồi khởi động lại Skydive.';
const START_ERROR = 'Không tải được PhoWhisper. Kiểm tra cài đặt bằng npm run setup:phowhisper.';
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export function readInstallation(root) {
  const python = join(root, 'venv', 'Scripts', 'python.exe');
  try {
    const { model, device } = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
    if (!['small', 'medium', 'large'].includes(model) || !['auto', 'cuda', 'cpu'].includes(device)) return null;
    const folder = join(root, 'models', model);
    if (existsSync(python) && existsSync(join(folder, 'model.bin'))) return { python, folder, model, device };
  } catch {}
  return null;
}

function launch({ python, folder, device }) {
  // The worker needs the OS runtime, never the planner's credentials.
  const env = {};
  for (const key of ['SystemRoot', 'PATH', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'CUDA_VISIBLE_DEVICES']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return spawn(python, ['-I', '-u', WORKER, '--model-dir', folder, '--device', device], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
}

// One resident model, one decode in flight. A cancelled partial must never supply
// the result for a later utterance, even if it finishes after the client left.
export class PhoWhisper {
  constructor(root, onChange = () => {}, spawnWorker = launch) {
    this.root = root;
    this.onChange = onChange;
    this.spawnWorker = spawnWorker;
    this.pending = [];
    this.sequence = 0;
    this.status = { state: 'stopped' };
  }

  setStatus(status) {
    this.status = status;
    this.onChange();
  }

  start() {
    if (this.child) return;
    const installation = readInstallation(this.root);
    if (!installation) {
      this.setStatus({ state: 'error', error: SETUP_ERROR });
      return;
    }
    let child;
    try {
      child = this.spawnWorker(installation);
    } catch {
      this.setStatus({ state: 'error', error: START_ERROR });
      return;
    }
    this.child = child;
    const fail = () => {
      if (this.child === child) this.stop(this.status.state === 'loading' ? START_ERROR : 'PhoWhisper đã dừng. Hãy thử lại.');
    };
    child.on('error', fail);
    child.on('close', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', fail);
    lines.on('line', line => {
      if (this.child !== child) return;
      let reply;
      try { reply = JSON.parse(line); } catch { return fail(); }
      if (this.status.state === 'loading') {
        if (!reply?.ready || !['cpu', 'cuda'].includes(reply.device)) return fail();
        clearTimeout(this.watchdog);
        this.setStatus({ state: 'ready', model: installation.model, device: reply.device, compute: reply.compute });
      } else {
        const job = this.active;
        if (!job || reply?.id !== job.id) return fail();
        clearTimeout(this.watchdog);
        if (reply.error === 'invalid_audio') {
          job.reject(Object.assign(new Error('PhoWhisper cần âm thanh WAV, WebM, Ogg hoặc MP4 hợp lệ, tối đa 5 phút.'), { statusCode: 422 }));
        } else if (typeof reply.text === 'string') {
          job.resolve(reply.text);
        } else {
          return fail();
        }
        this.active = null;
      }
      this.dispatch();
    });
    this.watchdog = setTimeout(fail, 120_000);
    this.setStatus({ state: 'loading', model: installation.model });
  }

  transcribe(audio, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (!Buffer.isBuffer(audio) || !audio.length || audio.length > MAX_AUDIO_BYTES) {
        throw new Error('Kích thước âm thanh không hợp lệ.');
      }
      if (this.pending.length >= 2) throw Object.assign(new Error('PhoWhisper đang bận. Hãy thử lại.'), { statusCode: 429 });
      this.start();
      if (!this.child) throw new Error(this.status.error);
      const job = {
        id: this.sequence = (this.sequence + 1) >>> 0,
        audio,
        resolve: text => { cleanup(); resolve(text); },
        reject: error => { cleanup(); reject(error); },
      };
      const cancel = () => {
        this.pending = this.pending.filter(entry => entry !== job);
        // Leave an active frame in place until its matching reply is drained.
        job.reject(signal.reason);
      };
      const cleanup = () => signal?.removeEventListener('abort', cancel);
      signal?.addEventListener('abort', cancel, { once: true });
      this.pending.push(job);
      this.dispatch();
    });
  }

  dispatch() {
    if (this.status.state !== 'ready' || this.active || !this.pending.length) return;
    const job = this.active = this.pending.shift();
    const header = Buffer.alloc(8);
    header.writeUInt32BE(job.id, 0);
    header.writeUInt32BE(job.audio.length, 4);
    this.watchdog = setTimeout(() => this.stop('PhoWhisper quá thời gian xử lý.'), 30_000);
    this.child.stdin.write(header);
    this.child.stdin.write(job.audio);
    job.audio = null;
  }

  stop(error) {
    clearTimeout(this.watchdog);
    const child = this.child;
    this.child = null;
    child?.kill();
    const reason = new Error(error || 'Đã dừng PhoWhisper.');
    this.active?.reject(reason);
    this.active = null;
    for (const job of this.pending.splice(0)) job.reject(reason);
    this.setStatus(error ? { state: 'error', error } : { state: 'stopped' });
  }
}
