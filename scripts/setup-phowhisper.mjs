import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const project = fileURLToPath(new URL('../', import.meta.url));
const root = join(resolve(process.env.SKYDIVE_DATA_DIR || join(project, 'data')), 'pho-runtime');
const manifest = JSON.parse(readFileSync(new URL('./phowhisper-models.json', import.meta.url), 'utf8'));
const tmp = join(root, 'tmp');
const env = {
  ...process.env, TEMP: tmp, TMP: tmp, UV_CACHE_DIR: join(root, 'cache'),
  UV_PYTHON_INSTALL_DIR: join(root, 'python'), UV_NO_PROGRESS: '1',
};

function run(command, args) {
  const result = spawnSync(command, args, { env, windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' failed. See the message above.');
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function download(folder, { repo, revision, files }) {
  mkdirSync(folder, { recursive: true });
  for (const [name, expected] of Object.entries(files)) {
    const path = join(folder, name);
    if (existsSync(path) && await sha256(path) === expected) continue;
    const part = path + '.part-' + process.pid;
    console.log('Downloading ' + repo + '/' + name);
    try {
      run('curl.exe', [
        '-q', '--fail', '--location', '--proto', '=https', '--retry', '3',
        '--connect-timeout', '30', '--progress-bar', '--output', part,
        'https://huggingface.co/' + repo + '/resolve/' + revision + '/' + name,
      ]);
      if (await sha256(part) !== expected) throw new Error('SHA-256 mismatch for ' + name);
      renameSync(part, path);
    } finally {
      rmSync(part, { force: true });
    }
  }
}

async function install() {
  const { values } = parseArgs({ options: {
    model: { type: 'string' }, device: { type: 'string', default: 'auto' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('npm run setup:phowhisper -- [--model small|medium|large] [--device auto|cpu|cuda]');
    return;
  }
  const device = values.device;
  if (!['auto', 'cpu', 'cuda'].includes(device)) throw new Error('Invalid --device, expected auto, cpu or cuda');
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 is required.');
  const gpu = spawnSync('nvidia-smi.exe', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], {
    windowsHide: true, encoding: 'utf8', timeout: 5000,
  });
  const vram = gpu.status === 0 ? Number.parseInt(gpu.stdout, 10) : 0;
  const useCuda = device === 'cuda' || (device === 'auto' && vram > 0);
  const model = values.model ?? (useCuda && vram >= 6000 ? 'large' : 'small');
  if (!Object.hasOwn(manifest, model)) throw new Error('Invalid --model, expected small, medium or large');
  if (spawnSync('uv', ['--version'], { windowsHide: true }).status !== 0) {
    throw new Error('Install uv first (winget install --id astral-sh.uv -e), then reopen the terminal.');
  }

  const venv = join(root, 'venv');
  const python = join(venv, 'Scripts', 'python.exe');
  const folder = join(root, 'models', model);
  mkdirSync(tmp, { recursive: true });
  console.log('Installing PhoWhisper ' + model + ' (' + device + ') in ' + root);
  if (!existsSync(python)) {
    run('uv', ['python', 'install', '3.12', '--no-bin']);
    run('uv', ['venv', '--managed-python', '--python', '3.12', venv]);
  }
  const packages = [
    'faster-whisper==1.2.1', 'ctranslate2==4.9.4', 'av==19.1.0', 'numpy==2.5.5', 'onnxruntime==1.32.0',
  ];
  if (useCuda) packages.push(
    'nvidia-cublas-cu12==12.9.2.10', 'nvidia-cudnn-cu12==9.10.2.21', 'nvidia-cuda-runtime-cu12==12.9.79',
  );
  run('uv', ['pip', 'install', '--python', python, '--only-binary', ':all:', ...packages]);
  await download(folder, manifest[model]);
  console.log('Testing the model with offline inference...');
  run(python, ['-I', '-u', join(project, 'sidecars', 'phowhisper_worker.py'),
    '--model-dir', folder, '--device', device, '--check']);
  const config = join(root, 'config.json');
  const pending = config + '.tmp-' + process.pid;
  writeFileSync(pending, JSON.stringify({ model, device }, null, 2) + '\n');
  renameSync(pending, config);
  console.log('Ready. Restart Skydive and select PhoWhisper in the control panel if needed.');
}

install().catch(error => {
  console.error('PhoWhisper setup failed: ' + error.message);
  process.exitCode = 1;
});
