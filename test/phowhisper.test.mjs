import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { PhoWhisper } from '../src/phowhisper.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-pho-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeWorker(t) {
  const root = tempDir(t);
  mkdirSync(join(root, 'venv', 'Scripts'), { recursive: true });
  mkdirSync(join(root, 'models', 'small'), { recursive: true });
  writeFileSync(join(root, 'venv', 'Scripts', 'python.exe'), '');
  writeFileSync(join(root, 'models', 'small', 'model.bin'), '');
  writeFileSync(join(root, 'config.json'), '{"model":"small","device":"auto"}');
  const children = [];
  const client = new PhoWhisper(root, () => {}, () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.send = reply => child.stdout.write(JSON.stringify(reply) + '\n');
    child.ready = () => child.send({ ready: true, device: 'cpu', compute: 'int8' });
    child.kill = () => { child.killed = true; child.stdout.end(); };
    children.push(child);
    return child;
  });
  t.after(() => client.stop());
  return { client, children };
}

test('keeps one warm model and drains an aborted frame before the next request', async t => {
  const { client, children } = fakeWorker(t);
  const abort = new AbortController();
  const first = client.transcribe(Buffer.from('partial'), abort.signal);
  const child = children[0];
  assert.equal(client.status.state, 'loading');
  assert.equal(child.stdin.readableLength, 0);
  child.ready();
  assert.deepEqual(client.status, { state: 'ready', device: 'cpu', compute: 'int8', model: 'small' });
  const frame = child.stdin.read();
  assert.equal(frame.readUInt32BE(), 1);
  assert.equal(frame.readUInt32BE(4), 7);
  assert.equal(frame.subarray(8).toString(), 'partial');
  abort.abort();
  await assert.rejects(first, { name: 'AbortError' });
  const final = client.transcribe(Buffer.from('full'));
  assert.equal(child.stdin.readableLength, 0);
  child.send({ id: 1, text: 'dừng lại' });
  assert.equal(child.stdin.read().readUInt32BE(), 2);
  child.send({ id: 2, text: 'mở cài đặt' });
  assert.equal(await final, 'mở cài đặt');
  assert.equal(children.length, 1);
});

test('bounds the queue, cancels waiting requests and rejects malformed audio without a restart', async t => {
  const { client, children } = fakeWorker(t);
  const audio = Buffer.alloc(200);
  await assert.rejects(client.transcribe(Buffer.alloc(0)), /âm thanh/);
  const abort = new AbortController();
  const waiting = client.transcribe(audio, abort.signal);
  const invalid = client.transcribe(audio);
  await assert.rejects(client.transcribe(audio), /đang bận/);
  abort.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  const child = children[0];
  child.ready();
  assert.equal(child.stdin.read().readUInt32BE(), 2);
  child.send({ id: 2, error: 'invalid_audio' });
  await assert.rejects(invalid, /WAV/);
  const silence = client.transcribe(audio);
  child.send({ id: 3, text: '' });
  assert.equal(await silence, '');
  assert.equal(children.length, 1);
});

test('rejects a mismatched reply and recovers after a failed worker', async t => {
  const { client, children } = fakeWorker(t);
  const audio = Buffer.alloc(200);
  const active = client.transcribe(audio);
  children[0].ready();
  const pending = client.transcribe(audio);
  children[0].send({ id: 100, text: 'stale' });
  await Promise.all([assert.rejects(active), assert.rejects(pending)]);
  assert.equal(client.status.state, 'error');
  assert.ok(children[0].killed);
  const attempt = client.transcribe(audio);
  children[0].emit('close');
  children[1].ready();
  assert.equal(client.status.state, 'ready');
  client.stop();
  await assert.rejects(attempt, /dừng/);
  assert.ok(children[1].killed);
  assert.equal(client.status.state, 'stopped');
});

test('HTTP voice routing', { timeout: 15000 }, async t => {
  const dir = tempDir(t);
  Object.assign(process.env, {
    SKYDIVE_DATA_DIR: dir, SKYDIVE_DISABLE_PIPE: '1', SKYDIVE_TOKEN: 'local-test-only',
    CODEX_HOME: join(dir, 'no-login'), OPENAI_API_KEY: '', SKYDIVE_PROVIDER: 'auto',
    STT_ENGINE: 'phowhisper', STT_LANGUAGE: 'en',
  });
  const { server, buildStatusPayload } = await import('../src/server.mjs');
  const localFetch = globalThis.fetch;
  const remote = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'provider result' }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function post(path, body, headers = {}, signal) {
    const res = await localFetch(base + path, {
      method: 'POST', body, signal, headers: { 'X-Skydive-Token': 'local-test-only', ...headers },
    });
    return { code: res.status, ...await res.json() };
  }
  const settings = patch => post('/api/settings', JSON.stringify(patch));
  const voice = (mode, headers, signal) => post('/api/voice/transcribe', Buffer.alloc(300),
    { 'Content-Type': 'audio/wav', 'X-Voice-Mode': mode, ...headers }, signal);

  await t.test('missing installation stays local even with a configured provider', async () => {
    const status = buildStatusPayload();
    assert.equal(status.provider.ready, false);
    assert.equal(status.provider.sttLanguage, 'vi');
    assert.equal(status.provider.phoWhisper.state, 'error');
    assert.equal((await settings({ sttEngine: 'unknown' })).code, 400);
    await settings({ openaiApiKey: 'test-only-value', openaiBaseUrl: 'http://127.0.0.1:1/v1' });
    const failure = await voice('paste');
    assert.equal(failure.code, 502);
    assert.match(failure.error, /setup:phowhisper/);
    assert.equal(remote.mock.callCount(), 0);
    await settings({ openaiApiKey: '' });
  });

  await t.test('preview and paste need no provider, partial commands preserve stop control', async t => {
    let text = 'dừng lại.';
    t.mock.method(PhoWhisper.prototype, 'transcribe', async (buf, signal) => {
      assert.equal(buf.length, 300);
      await new Promise(resolve => setImmediate(resolve));
      signal.throwIfAborted();
      return text;
    });
    const epoch = buildStatusPayload().executionEpoch;
    const preview = await voice('preview');
    assert.equal(preview.code, 200);
    assert.equal(preview.text, text);
    assert.equal(preview.instantPlan, undefined);
    assert.equal(buildStatusPayload().executionEpoch, epoch);
    assert.equal(buildStatusPayload().stats.totalCount, 0);
    text = 'mở du túp';
    const paste = await voice('paste');
    assert.equal(paste.text, text, 'dictation preserves the original transcript');
    assert.equal(paste.reply, null);
    const agent = await voice('agent', { 'X-Speculative': '1' });
    assert.equal(agent.text, 'mở YouTube');
    assert.equal(agent.speculative, true);
    assert.equal(agent.instantPlan.fastPath, true);
    text = 'dừng lại.';
    const stop = await voice('agent', { 'X-Speculative': '1' });
    assert.equal(stop.instantPlan.stopAutopilot, true);
    assert.equal(buildStatusPayload().executionEpoch, epoch + 1);
    assert.equal(buildStatusPayload().stats.totalCount, 1);
    assert.equal(remote.mock.callCount(), 0);
  });

  await t.test('interrupt and client disconnect discard an unfinished transcription', async t => {
    const events = new EventEmitter();
    t.mock.method(PhoWhisper.prototype, 'transcribe', async (_, signal) => {
      events.emit('started');
      await once(signal, 'abort');
      events.emit('cancelled');
      return 'dừng lại';
    });
    const epoch = buildStatusPayload().executionEpoch;
    let started = once(events, 'started');
    const old = voice('agent');
    await started;
    await post('/api/session/interrupt', '{}');
    assert.equal((await old).code, 499);
    const abort = new AbortController();
    started = once(events, 'started');
    const cancelled = once(events, 'cancelled');
    const pending = voice('agent', {}, abort.signal);
    await started;
    abort.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await cancelled;
    assert.equal(buildStatusPayload().executionEpoch, epoch + 1);
    assert.equal(buildStatusPayload().stats.totalCount, 1);
  });

  await t.test('persists explicit provider mode and rejects a recording from a stale panel', async () => {
    const changed = await settings({ sttEngine: 'provider', openaiApiKey: 'test-only-value' });
    assert.equal(changed.provider.phoWhisper, null);
    assert.equal(changed.provider.sttLanguage, 'en');
    assert.equal(JSON.parse(readFileSync(join(dir, 'settings.local.json'), 'utf8')).sttEngine, 'provider');
    assert.equal((await voice('preview', { 'X-STT-Engine': 'phowhisper' })).code, 409);
    assert.equal(remote.mock.callCount(), 0);
    const result = await voice('paste');
    assert.equal(result.text, 'provider result');
    assert.equal(remote.mock.callCount(), 1);
    assert.equal(remote.mock.calls[0].arguments[0], 'http://127.0.0.1:1/v1/audio/transcriptions');
  });
});
