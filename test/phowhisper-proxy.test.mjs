import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { PhoWhisperProxy } from '../src/phowhisper-proxy.mjs';

function recording(headers = {}, url = '/') {
  const audio = Buffer.alloc(32044);
  audio.write('RIFF');
  audio.write('WAVE', 8);
  audio.writeUInt32LE(32000, 28);
  return Object.assign(Readable.from([audio]), { headers, url });
}

test('proxy preview stays local and returns the original Vietnamese text', async t => {
  const local = new PhoWhisperProxy('');
  local.setStatus({ state: 'ready', model: 'large', device: 'cuda', compute: 'float16' });
  const net = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network'); });
  const worker = t.mock.method(local, 'transcribe', async audio => {
    assert.equal(audio.length, 32044);
    return '  mở cài đặt.  ';
  });
  const header = { 'x-voice-mode': 'preview', 'x-stt-engine': 'phowhisper' };
  const result = await local.transcribeRequest(recording(header), { defaultMode: 'agent' });
  assert.deepEqual(result, {
    mode: 'preview', text: 'mở cài đặt.', audioSec: 1,
    sttEngine: 'phowhisper', sttLanguage: 'vi', phoWhisper: local.status,
  });
  assert.equal((await local.transcribeRequest(recording())).mode, 'preview');
  assert.equal((await local.transcribeRequest(recording({}, '/?mode=preview'), { defaultMode: 'ask' })).mode, 'preview');
  for (const mode of ['agent', 'ask', 'paste']) {
    const req = recording({ 'x-voice-mode': mode, 'x-audio-sec': '2.31' });
    const out = await local.transcribeRequest(req);
    assert.equal(out.mode, mode);
    assert.equal(out.audioSec, 2.3);
  }
  assert.equal((await local.transcribeRequest(recording(), { defaultMode: 'agent' })).mode, 'agent');
  assert.equal(worker.mock.callCount(), 7);
  assert.equal(net.mock.callCount(), 0);
});

test('proxy rejects stale engine, ambiguous mode and invalid size before decoding', async t => {
  const local = new PhoWhisperProxy('');
  const worker = t.mock.method(local, 'transcribe', async () => 'never');
  for (const [req, statusCode] of [
    [recording({ 'x-stt-engine': 'provider' }), 409],
    [recording({ 'x-voice-mode': 'mistake' }), 400],
    [recording({ 'x-voice-mode': 'agent' }, '/?mode=preview'), 400],
    [recording({}, '/?mode=agent&mode=preview'), 400],
    [recording({ 'content-length': '26214401' }), 413],
    [Object.assign(Readable.from([Buffer.alloc(40)]), { headers: {}, url: '/' }), 400],
  ]) {
    await assert.rejects(local.transcribeRequest(req), { statusCode });
  }
  assert.equal(worker.mock.callCount(), 0);
});

test('proxy returns HTTP 413 for a chunked upload without losing the response socket', async t => {
  const local = new PhoWhisperProxy('');
  const server = createServer(async (req, res) => {
    try {
      await local.transcribeRequest(req, { maxBytes: 1024 });
      res.writeHead(200).end();
    } catch (error) {
      res.writeHead(error.statusCode || 500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const r = await fetch('http://127.0.0.1:' + server.address().port, {
    method: 'POST', body: Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), duplex: 'half',
  });
  assert.equal(r.status, 413);
});

test('proxy discards cancelled speech and does not retry failed recognition online', async t => {
  const local = new PhoWhisperProxy('');
  const net = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network'); });
  const stop = new AbortController();
  const worker = t.mock.method(local, 'transcribe', async (_, signal) => {
    assert.equal(signal, stop.signal);
    stop.abort();
    return 'dừng lại';
  });
  await assert.rejects(local.transcribeRequest(recording(), { signal: stop.signal }), { name: 'AbortError' });
  worker.mock.restore();
  await assert.rejects(local.transcribeRequest(recording()), /setup:phowhisper/);
  assert.equal(local.voiceStatus.phoWhisper.state, 'error');
  assert.equal(net.mock.callCount(), 0);
});
