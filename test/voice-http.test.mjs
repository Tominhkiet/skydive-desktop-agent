import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PhoWhisper } from '../src/phowhisper.mjs';

test('voice tools, speculative results and stream plans share one local session', { timeout: 35000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-voice-http-'));
  Object.assign(process.env, {
    SKYDIVE_DATA_DIR: dir, SKYDIVE_MEMORY_PATH: join(dir, 'test.md'),
    SKYDIVE_DISABLE_PIPE: '1', SKYDIVE_TOKEN: 'local-voice-test', CODEX_HOME: dir,
    SKYDIVE_EXECUTION_MODE: 'full_access', STT_ENGINE: 'phowhisper',
    SKYDIVE_PROVIDER: 'openai-api', OPENAI_API_KEY: 'test-only', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
  });
  let spoken = 'mở kênh nhà';
  t.mock.method(PhoWhisper.prototype, 'start', () => {});
  t.mock.method(PhoWhisper.prototype, 'transcribe', async () => spoken);
  const localFetch = globalThis.fetch;
  const external = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected remote call'); });
  const { server } = await import('../src/server.mjs');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = (route, body, headers = {}) => localFetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Skydive-Token': 'local-voice-test', ...headers },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const json = async (...args) => {
    const res = await get(...args);
    const data = await res.json();
    assert.equal(res.status, 200, data.error);
    return data;
  };
  const tools = () => json('/api/voice/tools');
  const voice = (mode, headers) => json('/api/voice/transcribe', Buffer.alloc(300), {
    'Content-Type': 'audio/wav', 'X-Voice-Mode': mode, ...headers,
  });
  const post = (route, body) => json('/api/voice/' + route, body);
  assert.equal((await localFetch(base + '/api/voice/tools')).status, 403);
  assert.equal((await get('/api/voice/dictionary', { entries: [{}] })).status, 400);
  await post('dictionary', { entries: [{ from: 'kênh nhà', to: 'YouTube' }] });
  assert.equal((await tools()).entries.length, 1);
  const phrases = [spoken, 'tìm nhạc Huế', 'đổi sang gu gồ'];
  const trial = await post('preview-command', { phrases });
  assert.deepEqual(trial.results.map(r => r.usedContext), [false, true, true]);
  assert.equal(new URL(trial.results[2].actions[0].arg).searchParams.get('q'), 'nhạc Huế');
  assert.equal((await tools()).context, null);
  assert.equal((await tools()).timings.length, 0);
  assert.equal((await voice('preview')).text, spoken);
  assert.equal((await voice('paste')).text, spoken);
  const steering = await voice('agent', { 'X-Voice-Steer': '1' });
  assert.equal(steering.text, 'mở YouTube');
  assert.equal(steering.instantPlan, null);
  assert.equal((await tools()).context, null);
  assert.equal((await tools()).timings.length, 0);
  const spec = await voice('agent', { 'X-Speculative': '1', 'X-Voice-Receipt': '1' });
  assert.equal(spec.text, 'mở YouTube');
  assert.equal(spec.instantPlan.actions[0].arg, 'https://www.youtube.com/');
  assert.ok(spec.receiptId);
  assert.equal((await tools()).context, null);
  const receipt = { receiptId: spec.receiptId, ok: true, executionMs: 22, sinceFinalMs: 75 };
  assert.equal((await post('receipt', receipt)).recorded, true);
  assert.equal((await post('receipt', receipt)).recorded, false);
  const stats = await tools();
  assert.equal(stats.context.platform, 'youtube');
  assert.equal(stats.timings[0].executionMs, 22);
  assert.ok(Number.isFinite(stats.timings[0].sttMs));
  assert.ok(Number.isFinite(stats.timings[0].routeMs));
  spoken = 'tìm nhạc Huế';
  const second = await voice('agent', { 'X-Voice-Receipt': '1' });
  assert.equal(second.timings.usedContext, true);
  assert.ok((await post('receipt', { ...receipt, receiptId: second.receiptId })).recorded);
  const follow = await post('agent-step?stream=1', { goal: 'đổi sang Google', step: 1 });
  assert.equal(follow.type, 'plan_done');
  assert.equal(follow.timings.route, 'local');
  assert.equal(new URL(follow.actions[0].arg).searchParams.get('q'), 'nhạc Huế');
  const short = await post('agent-step', { goal: 'chuyển sang tab thứ ba', activeWindowClass: 'MozillaWindowClass', activeWindowTitle: 'App - Mozilla Firefox' });
  assert.equal(short.actions[0].arg, 'ctrl+3');
  spoken = 'sao chép link trang này';
  const browser = await voice('agent', {
    'X-Active-Window-Class': 'Chrome_WidgetWin_1',
    'X-Window-Title-B64': Buffer.from('Nhạc - Google Chrome').toString('base64'),
  });
  assert.deepEqual(browser.instantPlan.actions.map(a => a.arg), ['ctrl+l', 'ctrl+c', 'esc']);
  const app = await voice('agent', {
    'X-Active-Window-Class': 'Chrome_WidgetWin_1',
    'X-Window-Title-B64': Buffer.from('Nhạc - Visual Studio Code').toString('base64'),
  });
  assert.equal(app.instantPlan, null);
  const beforeRotation = await tools();
  const dry = await post('preview-command', { phrases: ['xoay màn hình 180 độ', 'đưa màn hình phụ về bình thường', 'xoay màn hình?'] });
  assert.deepEqual(dry.results.map(r => r.actions), [
    [{ kind: 'rotate_display', arg: 'primary', num: 180 }],
    [{ kind: 'rotate_display', arg: 'secondary', num: 0 }], [],
  ]);
  assert.match(dry.results[2].reply, /Chưa đổi hướng/u);
  assert.deepEqual(await tools(), beforeRotation);
  spoken = 'quay màn hình một trăm tám mươi độ';
  const flip = await voice('agent');
  assert.equal(flip.instantPlan.actions[0].kind, 'rotate_display');
  assert.equal(flip.instantPlan.actions[0].num, 180);
  assert.ok(flip.receiptId);
  assert.deepEqual(await tools(), beforeRotation);
  assert.equal((await post('receipt', { receiptId: flip.receiptId, ok: false })).recorded, false);
  assert.equal((await tools()).timings[0].success, false);
  const restore = await post('agent-step?stream=1', { goal: 'đưa màn hình về bình thường', step: 1 });
  assert.equal(restore.type, 'plan_done');
  assert.equal(restore.earlyCount, 0);
  assert.equal(restore.actions[0].num, 0);
  assert.equal(restore.actions[0].arg, 'primary');
  assert.ok(restore.receiptId);
  assert.equal((await tools()).timings[0].success, false);
  assert.equal((await post('receipt', { receiptId: restore.receiptId, ok: true })).recorded, true);
  assert.equal((await tools()).timings[0].success, true);
  assert.deepEqual((await post('agent-step', { goal: 'xoay màn hình 90 độ', step: 1 })).actions, []);
  spoken = 'mở Gmail';
  const obsolete = await voice('agent', { 'X-Speculative': '1' });
  await json('/api/session/clear', {});
  assert.equal((await post('receipt', { ...receipt, receiptId: obsolete.receiptId })).recorded, false);
  assert.equal((await tools()).context, null);
  assert.equal((await tools()).entries.length, 1);
  if (process.platform === 'win32') {
    const { stdout } = await promisify(execFile)('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', fileURLToPath(new URL('./tray-receipts.ps1', import.meta.url)),
      '-Port', String(server.address().port), '-BuildDir', join(dir, 'native'),
    ], { windowsHide: true, timeout: 25_000, env: { ...process.env, SKYDIVE_TEST_TOKEN: 'local-voice-test' } });
    assert.match(stdout, /Tray receipt checks passed/);
    assert.equal((await tools()).context.platform, 'youtube');
  }
  assert.equal(external.mock.callCount(), 0);
});
