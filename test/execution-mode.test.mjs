import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PhoWhisper } from '../src/phowhisper.mjs';
import { evaluateActionSafety, validateActionBatch } from '../src/safety-gate.mjs';

test('full access permits sensitive steps and retains validation and classification', () => {
  const actions = [
    { kind: 'type_enter', arg: 'demo' },
    { kind: 'key', arg: 'ctrl+w' },
    { kind: 'click', x: 220, y: 400 },
  ];
  const ctx = { mode: 'full_access', itemContexts: [{}, {}, { targetLabel: 'Delete' }] };
  for (const isContinuous of [false, true]) {
    const batch = validateActionBatch(actions, { ...ctx, isContinuous });
    assert.equal(batch.allowed, true);
    assert.equal(batch.requiresConfirm, false);
    assert.equal(batch.presentationId, undefined);
    for (const { decision } of batch.results) {
      assert.equal(decision.destructive, true);
      assert.equal(decision.allowed, true);
      assert.equal(decision.requiresConfirm, false);
      assert.equal(decision.presentationId, null);
    }
  }
  assert.equal(validateActionBatch([...actions, actions[0]], ctx).code, 'BATCH_TOO_LARGE');
  assert.equal(validateActionBatch([{ kind: 'click', x: -1, y: 10 }], ctx).ok, false);
  assert.equal(evaluateActionSafety(actions[1], { mode: 'unknown' }).blocked, true);
  assert.equal(evaluateActionSafety(actions[1], { mode: 'standard' }).requiresConfirm, true);
});

test('full access across voice, streaming plans, desktop actions and settings', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-mode-'));
  const settings = join(dir, 'settings.local.json');
  Object.assign(process.env, {
    SKYDIVE_DATA_DIR: dir, SKYDIVE_MEMORY_PATH: join(dir, 'memory.md'),
    SKYDIVE_DISABLE_PIPE: '1', SKYDIVE_TOKEN: 'mode-test-only',
    SKYDIVE_PROVIDER: 'openai-api', OPENAI_API_KEY: 'test-only', CODEX_HOME: dir,
    OPENAI_BASE_URL: 'http://127.0.0.1:1/v1', STT_ENGINE: 'phowhisper',
  });
  delete process.env.SKYDIVE_EXECUTION_MODE;
  const localFetch = globalThis.fetch;
  t.mock.method(PhoWhisper.prototype, 'start', () => {});
  t.mock.method(PhoWhisper.prototype, 'transcribe', async () => 'đóng tab');
  const planner = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'http://127.0.0.1:1/v1/chat/completions');
    const content = JSON.stringify({
      actions: [{ kind: 'key', arg: 'enter' }, { kind: 'key', arg: 'ctrl+w' }],
      done: true, finish_on_success: true, subgoals: [], reply: 'OK',
    });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const { server, buildStatusPayload } = await import('../src/server.mjs');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, headers = {}) => localFetch(origin + path, {
    method: 'POST', body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: { 'X-Skydive-Token': 'mode-test-only', ...headers },
  });
  const setMode = mode => post('/api/settings', { executionMode: mode });
  const goal = {
    goal: 'đóng tab', step: 1,
    activeWindowClass: 'MozillaWindowClass', activeWindowTitle: 'Example - Mozilla Firefox',
  };

  assert.equal(buildStatusPayload().executionMode, 'full_access');
  const audio = await post('/api/voice/transcribe', Buffer.alloc(300), {
    'X-Voice-Mode': 'agent', 'Content-Type': 'audio/wav',
    'X-Active-Window-Class': goal.activeWindowClass, 'X-Active-Window-Title': goal.activeWindowTitle,
  });
  assert.equal(audio.status, 200);
  const { instantPlan } = await audio.json();
  assert.equal(instantPlan?.fastPath, true);
  assert.equal(instantPlan.actions[0].arg, 'ctrl+w');
  assert.ok(!instantPlan.requiresConfirm);
  const fast = await (await post('/api/voice/agent-step', { ...goal, executionMode: 'standard' })).json();
  assert.equal(fast.fastPath, true);
  assert.ok(!fast.requiresConfirm);
  assert.equal(planner.mock.callCount(), 0);
  const stream = await post('/api/voice/agent-step?stream=1', { goal: 'demo', step: 2, continuous: true, voiceReceipt: true, sttMs: 71 });
  const events = (await stream.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => e.type), ['plan_done']);
  assert.deepEqual(events[0].actions.map(a => a.arg), ['enter', 'ctrl+w']);
  assert.equal(planner.mock.callCount(), 1);
  assert.equal(events[0].timings.route, 'planner');
  assert.ok(Number.isFinite(events[0].timings.planMs));
  assert.ok(events[0].receiptId);
  const receipt = { receiptId: events[0].receiptId, ok: true, executionMs: 8, sinceFinalMs: 96 };
  assert.ok((await (await post('/api/voice/receipt', receipt)).json()).recorded);
  assert.ok(!(await (await post('/api/voice/receipt', receipt)).json()).recorded);
  const tools = await (await localFetch(origin + '/api/voice/tools', { headers: { 'X-Skydive-Token': 'mode-test-only' } })).json();
  assert.equal(tools.timings.filter(t => t.route === 'planner').length, 1);
  assert.equal(tools.timings[0].executionMs, 8);
  assert.equal(tools.timings[0].sttMs, 71);
  const del = { kind: 'key', arg: 'delete' };
  assert.equal((await (await post('/api/desktop/act', del)).json()).status, 'accepted');
  assert.equal((await (await post('/api/mcp/act', { kind: 'key', arg: 'enter' })).json()).status, 'accepted');
  assert.equal(buildStatusPayload().pendingConfirm, null);

  assert.equal((await setMode('unknown')).status, 400);
  assert.equal((await setMode('standard')).status, 200);
  const review = await (await post('/api/voice/agent-step', { ...goal, executionMode: 'full_access' })).json();
  assert.equal(review.requiresConfirm, true);
  assert.equal(buildStatusPayload().pendingConfirm.presentationId, review.presentationId);
  assert.equal((await post('/api/settings', { executionMode: 'full_access', pacing: 'invalid' })).status, 400);
  assert.equal(buildStatusPayload().executionMode, 'standard');
  const next = await (await setMode('full_access')).json();
  assert.equal(next.pendingConfirm, null);
  assert.equal(next.executionMode, 'full_access');
  assert.equal((await post('/api/session/confirm', {
    presentationId: review.presentationId, physicalAttested: true, approved: true,
  })).status, 409);
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).executionMode, 'full_access');
  assert.equal((await post('/api/voice/agent-step', { ...goal, epoch: review.epoch })).status, 409);
  assert.equal((await (await post('/api/voice/agent-step', goal)).json()).actions[0].arg, 'ctrl+w');

  process.env.SKYDIVE_EXECUTION_MODE = 'step_confirm';
  const restart = await import('../src/server.mjs?restart');
  assert.equal(restart.buildStatusPayload().executionMode, 'full_access');
  writeFileSync(settings, JSON.stringify({ executionMode: 'guide' }));
  const previous = await import('../src/server.mjs?previous');
  assert.equal(previous.buildStatusPayload().executionMode, 'guide');
  rmSync(settings);
  const configured = await import('../src/server.mjs?configured');
  assert.equal(configured.buildStatusPayload().executionMode, 'step_confirm');
  process.env.SKYDIVE_EXECUTION_MODE = 'invalid';
  const invalid = await import('../src/server.mjs?invalid-env');
  assert.equal(invalid.buildStatusPayload().executionMode, 'standard');
  delete process.env.SKYDIVE_EXECUTION_MODE;
  for (const [id, data] of ['{"executionMode":"typo"}', '{', '[]'].entries()) {
    writeFileSync(settings, data);
    const fallback = await import('../src/server.mjs?invalid-file=' + id);
    assert.equal(fallback.buildStatusPayload().executionMode, 'standard');
  }
});
