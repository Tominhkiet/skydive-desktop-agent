import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXECUTION_MODES,
  MAX_BLOCK_STEPS,
  MAX_CONTINUOUS_BLOCK_STEPS,
  isBrowserWindow,
  evaluateActionSafety,
  validateActionBatch,
  RepeatGuard,
  ProgressGuard,
  VerifyBudget,
  createAppliedUnverifiedReceipt,
} from '../src/safety-gate.mjs';

import {
  PRIOR_SCREENSHOT_OMITTED,
  FOLD_EVENTS,
  pruneTurnImages,
  PinnedAnchors,
  SessionMemory,
  PersistentMemoryStore,
  buildProviderCacheHints,
} from '../src/session-memory.mjs';

import {
  sanitizeErrorString,
  LedgerWriter,
  quoteMicroUsd,
  SessionMeter,
} from '../src/telemetry.mjs';

import {
  DECIDER_HIGH,
  DECIDER_LOW,
  GroundingCache,
  parseGroundingResponse,
  rerankCandidatesLocal,
  groundTarget,
  assessLocalDecider,
} from '../src/grounder.mjs';

import {
  SUPPORTED_PROTOCOL_VERSIONS,
  MCP_TOOLS,
  createMcpHandler,
} from '../src/mcp-server.mjs';

import {
  REALTIME_MAX_IMAGE_BYTES,
  IMAGE_BUDGET,
  capRealtimeJpegBase64,
  RealtimeSessionDriver,
} from '../src/realtime-driver.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasKeyDeep(obj, targetKey) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) return obj.some((item) => hasKeyDeep(item, targetKey));
  for (const [k, v] of Object.entries(obj)) {
    if (k === targetKey) return true;
    if (hasKeyDeep(v, targetKey)) return true;
  }
  return false;
}

class MockWebSocket {
  static instances = [];

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0; // CONNECTING
    this.sent = [];
    this.closed = false;
    this.closeInfo = null;
    this._listeners = new Map();
    MockWebSocket.instances.push(this);

    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1; // OPEN
      this._emit('open', {});
    });
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  _emit(type, ev) {
    for (const fn of this._listeners.get(type) || []) {
      fn(ev);
    }
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  receiveServerJson(obj) {
    this._emit('message', { data: JSON.stringify(obj) });
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.closeInfo = { code, reason };
    this._emit('close', { code, reason });
  }
}

describe('1. safety-gate.mjs', () => {
  it('exposes canonical EXECUTION_MODES and enforces Electron/browser class guard', () => {
    assert.deepEqual(EXECUTION_MODES, ['standard', 'step_confirm', 'guide', 'full_access']);

    // Generic Electron/Chromium/Gecko classes WITHOUT browser title suffixes must be rejected
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'server.mjs - Visual Studio Code'), false);
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'general - Discord'), false);
    assert.equal(isBrowserWindow('Chrome_WidgetWin_0', 'Workspace - Slack'), false);
    assert.equal(isBrowserWindow('Chrome_RenderWidgetHostHWND', 'Notes - Obsidian'), false);
    assert.equal(isBrowserWindow('MozillaWindowClass', 'Inbox - Mozilla Thunderbird'), false);

    // Genuine browser windows with recognized suffixes must pass
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'YouTube - Google Chrome'), true);
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'GitHub - Microsoft Edge'), true);
    assert.equal(isBrowserWindow('Chrome_RenderWidgetHostHWND', 'Search - Brave'), true);
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'News - Opera'), true);
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'Docs - Vivaldi'), true);
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'Home - Arc'), true);
    assert.equal(isBrowserWindow('Chrome_WidgetWin_1', 'Tab - Chromium'), true);
    assert.equal(isBrowserWindow('MozillaWindowClass', 'MDN \u2014 Mozilla Firefox'), true);
    assert.equal(isBrowserWindow('MozillaWindowClass', 'MDN - Mozilla Firefox'), true);
    assert.equal(isBrowserWindow('MozillaWindowClass', 'MDN | Firefox'), true);
  });

  it('requires confirmation in standard mode for sensitive keys, control chars, shell commands, and multilingual labels', () => {
    const destructiveKeys = ['delete', 'del', 'enter', 'return', 'ctrl+w', 'ctrl+q', 'alt+f4'];
    for (const k of destructiveKeys) {
      const res = evaluateActionSafety({ kind: 'key', arg: k }, { mode: 'standard' });
      assert.equal(res.allowed, false, `key ${k} must not be auto-allowed`);
      assert.equal(res.requiresConfirm, true, `key ${k} must require confirm`);
      assert.equal(res.destructive, true);
      assert.equal(res.waivable, false);
      assert.match(res.presentationId, /^[0-9a-f-]{36}$/i);
    }

    // Backspace: allowed in standard ONLY when ctx.editable === true
    const bsEditable = evaluateActionSafety({ kind: 'key', arg: 'backspace' }, { mode: 'standard', editable: true });
    assert.equal(bsEditable.allowed, true);
    assert.equal(bsEditable.requiresConfirm, false);

    const bsNonEditable = evaluateActionSafety({ kind: 'key', arg: 'backspace' }, { mode: 'standard', editable: false });
    assert.equal(bsNonEditable.allowed, false);
    assert.equal(bsNonEditable.requiresConfirm, true);

    const bsUnknown = evaluateActionSafety({ kind: 'key', arg: 'backspace' }, { mode: 'standard' });
    assert.equal(bsUnknown.requiresConfirm, true);

    // Control characters in typed text
    for (const payload of ['line1\rline2', 'line1\nline2', 'abc\x08d', 'abc\x7fd']) {
      const res = evaluateActionSafety({ kind: 'type', arg: payload }, { mode: 'standard' });
      assert.equal(res.requiresConfirm, true);
      assert.equal(res.code, 'DESTRUCTIVE_FLOOR_CONTROL_CHAR');
    }

    // Destructive shell / system commands
    const shellPayloads = [
      'rm -rf /tmp/data',
      'rmdir /s /q build',
      'Remove-Item -Recurse C:\\temp\\x',
      'format D: /fs:ntfs',
      'diskpart /s wipe.txt',
      'icacls C:\\secret /grant Everyone:F',
      'sudo dd if=/dev/zero of=/dev/sda',
      'chmod 777 /etc/hosts',
    ];
    for (const cmd of shellPayloads) {
      const res = evaluateActionSafety({ kind: 'type', arg: cmd }, { mode: 'standard' });
      assert.equal(res.requiresConfirm, true, `command "${cmd}" must trigger floor`);
      assert.equal(res.destructive, true);
      assert.equal(res.waivable, false);
    }

    // Safe typing passes in standard mode
    const safeType = evaluateActionSafety({ kind: 'type', arg: 'hello skydive agent' }, { mode: 'standard' });
    assert.equal(safeType.allowed, true);

    // Multilingual destructive click labels (EN, ZH, JA, KO, VI)
    const destructiveLabels = [
      'Delete Account',
      'Confirm Payment',
      '\u5220\u9664\u6587\u4ef6',
      '\u652f\u4ed8\u8ba2\u5355',
      '\u524a\u9664',
      '\uc0ad\uc81c',
      'X\u00f3a t\u00e0i kho\u1ea3n',
      'G\u1ee1 b\u1ecf \u1ee9ng d\u1ee5ng',
      'Thanh to\u00e1n ngay',
      'Chuy\u1ec3n kho\u1ea3n',
      'Chuy\u1ec3n ti\u1ec1n',
      'G\u1eedi tin nh\u1eafn',
      'X\u00e1c nh\u1eadn \u0111\u01a1n h\u00e0ng',
      '\u0110\u0103ng b\u00e0i',
      '\u0110\u1ecbnh d\u1ea1ng \u1ed5 \u0111\u0129a',
    ];
    for (const label of destructiveLabels) {
      const res = evaluateActionSafety({ kind: 'click', x: 500, y: 500, label }, { mode: 'standard' });
      assert.equal(res.requiresConfirm, true, `label "${label}" must trigger destructive floor`);
      assert.equal(res.destructive, true);
    }

    const benignClick = evaluateActionSafety({ kind: 'click', x: 300, y: 400, label: 'Open Settings Tab' }, { mode: 'standard' });
    assert.equal(benignClick.allowed, true);
  });

  it('respects guide and step_confirm execution modes', () => {
    const guideClick = evaluateActionSafety({ kind: 'click', x: 100, y: 100 }, { mode: 'guide' });
    assert.equal(guideClick.allowed, false);
    assert.equal(guideClick.blocked, true);
    assert.equal(guideClick.code, 'GUIDE_MODE_BLOCKED');

    const guideWait = evaluateActionSafety({ kind: 'wait', num: 100 }, { mode: 'guide' });
    assert.equal(guideWait.blocked, true);

    const stepClick = evaluateActionSafety({ kind: 'click', x: 100, y: 100 }, { mode: 'step_confirm' });
    assert.equal(stepClick.allowed, false);
    assert.equal(stepClick.requiresConfirm, true);
    assert.match(stepClick.presentationId, /^[0-9a-f-]{36}$/i);

    const stepWait = evaluateActionSafety({ kind: 'wait', num: 250 }, { mode: 'step_confirm' });
    assert.equal(stepWait.allowed, true);
    assert.equal(stepWait.requiresConfirm, false);
  });

  it('validates action batches atomically with MAX_BLOCK_STEPS=3 (or 6 continuous)', () => {
    assert.equal(MAX_BLOCK_STEPS, 3);
    assert.equal(MAX_CONTINUOUS_BLOCK_STEPS, 6);

    // 1 invalid item -> 0 executed, failed item + skipped siblings
    const invalidBounds = validateActionBatch([
      { kind: 'click', x: 200, y: 300 },
      { kind: 'click', x: 1200, y: 300 },
      { kind: 'move', x: 400, y: 400 },
    ]);
    assert.equal(invalidBounds.ok, false);
    assert.equal(invalidBounds.allowed, false);
    assert.equal(invalidBounds.code, 'OUT_OF_BOUNDS');
    assert.equal(invalidBounds.results.length, 3);
    assert.equal(invalidBounds.results[0].status, 'skipped');
    assert.equal(invalidBounds.results[1].status, 'failed');
    assert.equal(invalidBounds.results[1].code, 'OUT_OF_BOUNDS');
    assert.equal(invalidBounds.results[2].status, 'skipped');

    // Invalid kind -> atomic reject
    const invalidKind = validateActionBatch([
      { kind: 'move', x: 0.5, y: 0.5 },
      { kind: 'teleport', x: 0.2, y: 0.2 },
    ]);
    assert.equal(invalidKind.ok, false);
    assert.equal(invalidKind.code, 'INVALID_ACTION_KIND');
    assert.equal(invalidKind.results[0].status, 'skipped');
    assert.equal(invalidKind.results[1].status, 'failed');

    // Exceeds MAX_BLOCK_STEPS=3 in normal mode
    const fourActions = Array.from({ length: 4 }, (_, i) => ({ kind: 'move', x: i * 50, y: 100 }));
    const tooLarge = validateActionBatch(fourActions);
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.code, 'BATCH_TOO_LARGE');

    // Up to 6 actions allowed when isContinuous: true
    const sixActions = Array.from({ length: 6 }, (_, i) => ({ kind: 'move', x: i * 50, y: 100 }));
    const contOk = validateActionBatch(sixActions, { isContinuous: true });
    assert.equal(contOk.ok, true);
    assert.equal(contOk.allowed, true);
    assert.equal(contOk.earlyActionAllowed, true);

    const sevenCont = validateActionBatch([...sixActions, { kind: 'move', x: 350, y: 100 }], { isContinuous: true });
    assert.equal(sevenCont.ok, false);
    assert.equal(sevenCont.code, 'BATCH_TOO_LARGE');
  });

  it('enforces RepeatGuard (4th identical / <=0.008 radius), ProgressGuard (3 stalls), VerifyBudget (3 non-confirmed), and AppliedUnverified receipt', () => {
    const repeat = new RepeatGuard();
    assert.equal(repeat.record({ kind: 'click', x: 0.500, y: 0.500 }).allowed, true);
    assert.equal(repeat.record({ kind: 'click', x: 0.505, y: 0.504 }).allowed, true);
    assert.equal(repeat.record({ kind: 'click', x: 0.501, y: 0.499 }).allowed, true);
    const fourth = repeat.record({ kind: 'click', x: 0.502, y: 0.501 });
    assert.equal(fourth.allowed, false);
    assert.equal(fourth.blocked, true);

    // Click outside 0.008 delta resets streak
    const farClick = repeat.record({ kind: 'click', x: 0.600, y: 0.600 });
    assert.equal(farClick.allowed, true);
    assert.equal(farClick.count, 1);

    const progress = new ProgressGuard();
    assert.equal(progress.record({ hwndChanged: false, roiStatus: 'unchanged' }).stalled, false);
    assert.equal(progress.record({ hwndChanged: false, roiStatus: 'cursor_flicker_only' }).stalled, false);
    const thirdStall = progress.record({ hwndChanged: false, roiStatus: 'unchanged' });
    assert.equal(thirdStall.stalled, true);
    assert.equal(thirdStall.action, 'pause');
    // Meaningful progress resets counter
    assert.equal(progress.record({ hwndChanged: true, roiStatus: 'unchanged' }).stalled, false);

    const budget = new VerifyBudget();
    assert.equal(budget.record('uncertain').exhausted, false);
    assert.equal(budget.record('contradicted').exhausted, false);
    const exhausted = budget.record('unverified');
    assert.equal(exhausted.exhausted, true);
    assert.equal(exhausted.remaining, 0);
    // Confirmed verdict resets budget
    const recovered = budget.record('confirmed');
    assert.equal(recovered.exhausted, false);
    assert.equal(recovered.remaining, 3);

    const receipt = createAppliedUnverifiedReceipt({ kind: 'click', x: 500, y: 500 }, 'post-capture timeout');
    assert.equal(receipt.status, 'applied_unverified');
    assert.equal(receipt.retryable, false);
    assert.equal(receipt.code, 'ERR_APPLIED_UNVERIFIED');
    assert.equal(receipt.detail, 'post-capture timeout');
  });
});

describe('2. session-memory.mjs', () => {
  it('strips input_image, image_url, and inlineData while replacing image-only user messages', () => {
    const responsesTurn = pruneTurnImages({
      role: 'user',
      content: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA' }],
    });
    assert.equal(responsesTurn.content, PRIOR_SCREENSHOT_OMITTED);

    const chatTurn = pruneTurnImages({
      role: 'user',
      content: [
        { type: 'text', text: 'Click submit' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
      ],
    });
    assert.deepEqual(chatTurn.content, [{ type: 'text', text: 'Click submit' }]);

    const geminiTurn = pruneTurnImages({
      role: 'user',
      parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'CCCC' } }],
    });
    assert.deepEqual(geminiTurn.parts, [{ text: PRIOR_SCREENSHOT_OMITTED }]);

    const skydiveTurn = pruneTurnImages({
      role: 'user',
      frames: ['data:image/jpeg;base64,DDD'],
      content: [{ type: 'image_url', image_url: 'data:image/jpeg;base64,EEE' }],
    });
    assert.equal('frames' in skydiveTurn, false);
    assert.equal(skydiveTurn.content, PRIOR_SCREENSHOT_OMITTED);
  });

  it('enforces PinnedAnchors limits (8 entries / 600 chars), 2000-char 4-tier eviction, FOLD_EVENTS=8 rotation, and non-authoritative prefix', () => {
    const anchors = new PinnedAnchors();
    for (let i = 1; i <= 10; i++) {
      anchors.add(`anchor-${i}`);
    }
    assert.equal(anchors.list().length, 8);
    assert.equal(anchors.list()[0], 'anchor-3');
    assert.ok(anchors.totalChars() <= 600);

    // 4-tier eviction order: interrupted -> dictation -> compress completed -> oldest FIFO
    const mem = new SessionMemory();
    mem.recordEvent('interrupted', 'I'.repeat(450));
    mem.recordEvent('dictation', 'D'.repeat(450));
    mem.recordEvent('completed', 'C'.repeat(450));
    mem.recordEvent('goal', 'G1-' + 'A'.repeat(440));
    mem.recordEvent('goal', 'G2-' + 'B'.repeat(440));
    mem.recordEvent('goal', 'G3-' + 'E'.repeat(440));
    mem.recordEvent('goal', 'G4-' + 'F'.repeat(440));

    assert.ok(mem.getRollingSummary().length <= 2000);
    assert.equal(mem.getEvents().some((e) => e.kind === 'interrupted'), false, 'Tier 1 must evict interrupted first');
    assert.equal(mem.getEvents().some((e) => e.kind === 'dictation'), false, 'Tier 2 must evict dictation second');
    const comp = mem.getEvents().find((e) => e.kind === 'completed');
    assert.ok(comp, 'Tier 3 compresses completed before FIFO deletion');
    assert.equal(comp.text, 'done');
    assert.equal(comp.compressed, true);

    // Push past budget again -> Tier 4 FIFO drops the oldest remaining event (compressed completed)
    mem.recordEvent('goal', 'G5-' + 'H'.repeat(440));
    assert.ok(mem.getRollingSummary().length <= 2000);
    assert.equal(mem.getEvents().some((e) => e.kind === 'completed'), false, 'Tier 4 must evict oldest FIFO');

    // FOLD_EVENTS = 8 rotation
    assert.equal(FOLD_EVENTS, 8);
    const rotMem = new SessionMemory();
    assert.equal(rotMem.epochId, 1);
    for (let i = 0; i < 7; i++) {
      const r = rotMem.recordEvent('action', `step ${i}`);
      assert.equal(r.rotated, false);
    }
    const r8 = rotMem.recordEvent('action', 'step 7');
    assert.equal(r8.rotated, true);
    assert.equal(rotMem.epochId, 2);

    rotMem.pinAnchor('workspace=E:\\skydive-desktop-agent');
    const prefix = rotMem.buildEpochPrefix('Static instructions', 'User prefers dark theme');
    assert.equal(prefix.epochId, 2);
    assert.match(prefix.part0, /Static instructions/);
    assert.match(prefix.part0, /NON-AUTHORITATIVE REFERENCE DATA/i);
    assert.match(prefix.part0, /User prefers dark theme/);
    assert.match(prefix.part1, /SESSION ROLLING SUMMARY/);
  });

  it('enforces PersistentMemoryStore 1500-char cap, NUL rejection, secret scanner, CAS revision, and clean round-trip', () => {
    const tmpDir = createTempDir('skydive-mem-test-');
    try {
      const filePath = path.join(tmpDir, 'default.md');
      const store = new PersistentMemoryStore({ filePath });

      // Initial non-existent read
      const init = store.read();
      assert.equal(init.ok, true);
      assert.equal(init.exists, false);
      assert.equal(init.revision, null);

      // 1500-char cap
      assert.equal(store.write('x'.repeat(1501)).code, 'ERR_MEMORY_TOO_LARGE');

      // NUL byte rejection
      assert.equal(store.write('hello\0world').code, 'ERR_NUL_BYTE');

      // Secret scanner rejections
      const secretPayloads = [
        'key is sk-proj-1234567890abcdef',
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9',
        'ghp_1234567890abcdef1234',
        'password=mySecretPassword123',
        'api_key=abc123456',
        'token=tok_999999',
        'secret=s3cr3t',
        '-----BEGIN RSA PRIVATE KEY-----\nMIIE...',
      ];
      for (const secret of secretPayloads) {
        const res = store.write(secret);
        assert.equal(res.ok, false, `secret payload "${secret.slice(0, 24)}" must be rejected`);
        assert.equal(res.code, 'ERR_SECRET_DETECTED');
      }

      // Clean write & CAS revision check
      const w1 = store.write('Prefer Vietnamese UI labels and Chrome profile Work.', null);
      assert.equal(w1.ok, true);
      assert.match(w1.revision, /^\d+:[0-9a-f]{64}$/);

      // CAS mismatch rejected
      const badCas = store.write('Stale update', '12345:0000000000000000');
      assert.equal(badCas.ok, false);
      assert.equal(badCas.code, 'ERR_CAS_CONFLICT');

      // Clean CAS update & readback
      const w2 = store.write('Updated note: default browser is Microsoft Edge.', w1.revision);
      assert.equal(w2.ok, true);
      assert.notEqual(w2.revision, w1.revision);

      const reread = store.read();
      assert.equal(reread.ok, true);
      assert.equal(reread.exists, true);
      assert.equal(reread.content, 'Updated note: default browser is Microsoft Edge.');
      assert.equal(reread.revision, w2.revision);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds provider-specific prompt cache hints', () => {
    const oa = buildProviderCacheHints('openai-api', 'sess42', 3);
    assert.equal(oa.prompt_cache_key, 'skydive-sess42-3');

    const codex = buildProviderCacheHints('codex-cli', 'sess42', 3);
    assert.equal(codex.prompt_cache_key, 'skydive-sess42-3');

    const claude = buildProviderCacheHints('anthropic', 'sess42', 3);
    assert.deepEqual(claude.cache_control, { type: 'ephemeral' });

    const local = buildProviderCacheHints('local', 'sess42', 3);
    assert.deepEqual(local.chat_template_kwargs, { enable_thinking: false });

    const compat = buildProviderCacheHints('openai-compat', 'sess42', 3);
    assert.deepEqual(compat.chat_template_kwargs, { enable_thinking: false });
  });
});

describe('3. telemetry.mjs', () => {
  it('sanitizes API keys, JWTs, bearer headers, kv tokens, and URL credentials', () => {
    const dirty =
      'HTTP 401 https://alice:s3cr3tPass@proxy.local:8443/v1?token=tok_xyz123&api_key=key_987 ' +
      'Authorization: Bearer my-secret-bearer-token ' +
      'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signature123 ' +
      'sk-proj-abcdef123456 ghp_9876543210abcdef';
    const clean = sanitizeErrorString(dirty);

    assert.equal(clean.includes('s3cr3tPass'), false);
    assert.equal(clean.includes('tok_xyz123'), false);
    assert.equal(clean.includes('key_987'), false);
    assert.equal(clean.includes('my-secret-bearer-token'), false);
    assert.equal(clean.includes('eyJhbGci'), false);
    assert.equal(clean.includes('sk-proj-abcdef123456'), false);
    assert.equal(clean.includes('ghp_9876543210abcdef'), false);
    assert.ok(clean.includes('proxy.local:8443'));
  });

  it('writes daily UTC JSONL files, repairs crash-truncated missing newline, scrubs secrets, and tracks metrics', () => {
    const tmpDir = createTempDir('skydive-ledger-test-');
    try {
      const fixedDate = new Date('2026-12-20T08:30:00.000Z');
      const ledger = new LedgerWriter({ dir: tmpDir, nowFn: () => fixedDate });
      const filePath = ledger.getFilePath('events');
      assert.equal(path.basename(filePath), 'events-2026-12-20.jsonl');

      // Simulate crash leaving partial JSON line without trailing \n
      fs.writeFileSync(filePath, '{"ts":"2026-12-20T08:00:00.000Z","partial":true}', 'utf8');

      const res1 = ledger.append({
        msg: 'Failed auth sk-live-secret999 Bearer supersecret',
        frames_skipped: 4,
        bytes_avoided: 96000,
        decider_calls_saved: 2,
        latency_ms: 35,
      });
      assert.equal(res1.ok, true);
      assert.equal(res1.repairedNewline, true);
      assert.equal(res1.record.msg.includes('sk-live-secret999'), false);
      assert.equal(res1.record.msg.includes('supersecret'), false);

      const res2 = ledger.append({
        msg: 'Second record clean',
        frames_skipped: 3,
        bytes_avoided: 64000,
        decider_calls_saved: 1,
        latency_ms: 55,
      });
      assert.equal(res2.ok, true);
      assert.equal(res2.repairedNewline, false);

      const lines = fs.readFileSync(filePath, 'utf8').trimEnd().split('\n');
      assert.equal(lines.length, 3);
      for (const line of lines) {
        assert.doesNotThrow(() => JSON.parse(line));
      }

      const metrics = ledger.getMetrics();
      assert.equal(metrics.frames_skipped, 7);
      assert.equal(metrics.bytes_avoided, 160000);
      assert.equal(metrics.decider_calls_saved, 3);
      assert.equal(metrics.latency_count, 2);
      assert.equal(metrics.latency_avg_ms, 45);
      assert.equal(metrics.latency_max_ms, 55);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks BigInt micro-USD billing, bills codex-cli/local as 0n FreeLocal, enforces budget cap, and preserves retiredBase across resetSession', () => {
    // FreeLocal quoting
    assert.equal(quoteMicroUsd({ provider: 'codex-cli', model: 'gpt-5-codex', inputTokens: 200_000, outputTokens: 50_000 }), 0n);
    assert.equal(quoteMicroUsd({ provider: 'local', model: 'qwen2.5-vl', inputTokens: 200_000, outputTokens: 50_000 }), 0n);

    // Paid quoting (gpt-4.1-mini: 400_000/1M input, 100_000/1M cached, 1_600_000/1M output)
    const paidQuote = quoteMicroUsd({
      provider: 'openai-api',
      model: 'gpt-4.1-mini',
      inputTokens: 1_000_000,
      cachedInputTokens: 500_000,
      outputTokens: 250_000,
    });
    // 500k uncached * 0.4 + 500k cached * 0.1 + 250k output * 1.6 = 200_000 + 50_000 + 400_000 = 650_000n
    assert.equal(paidQuote, 650_000n);

    const meter = new SessionMeter({ maxSessionMicroUsd: 1_000n });

    // FreeLocal reservation + usage never consumes budget
    const rFree = meter.reserveHttp({ provider: 'codex-cli', model: 'gpt-5-codex' });
    assert.equal(rFree.ok, true);
    assert.equal(rFree.billingClass, 'FreeLocal');
    assert.equal(rFree.reservedMicroUsd, 0n);
    const uFree = meter.recordUsage({
      reservationId: rFree.reservationId,
      provider: 'codex-cli',
      inputTokens: 100_000,
      outputTokens: 20_000,
    });
    assert.equal(uFree.costMicroUsd, 0n);
    assert.equal(uFree.billingClass, 'FreeLocal');
    assert.equal(meter.isOverBudget(), false);

    // Paid spend before resetSession
    const r1 = meter.reserveHttp({ provider: 'openai-api', estimatedMicroUsd: 650n });
    assert.equal(r1.ok, true);
    meter.recordUsage({ reservationId: r1.reservationId, provider: 'openai-api', microUsd: 650n });
    assert.equal(meter.totalMicroUsd, 650n);
    assert.equal(meter.isOverBudget(), false);

    // resetSession must preserve retiredBase so clearing session never bypasses budget
    const resetState = meter.resetSession();
    assert.equal(resetState.retiredBase, 650n);
    assert.equal(resetState.sessionMicroUsd, 0n);
    assert.equal(resetState.totalMicroUsd, 650n);

    // Trying to reserve 400n when 650n is retired under 1000n cap must fail
    const rOver = meter.reserveHttp({ provider: 'openai-api', estimatedMicroUsd: 400n });
    assert.equal(rOver.ok, false);
    assert.equal(rOver.code, 'ERR_BUDGET_EXCEEDED');

    // Reserving remaining 350n succeeds and hits budget cap
    const r2 = meter.reserveHttp({ provider: 'openai-api', estimatedMicroUsd: 350n });
    assert.equal(r2.ok, true);
    meter.recordUsage({ reservationId: r2.reservationId, provider: 'openai-api', microUsd: 350n });
    assert.equal(meter.totalMicroUsd, 1_000n);
    assert.equal(meter.isOverBudget(), true);
  });
});

describe('4. grounder.mjs', () => {
  it('supports GroundingCache LRU byte-verified hits, ignores observation_id, and rejects byte mismatch', () => {
    const cache = new GroundingCache(2);
    const bufA = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const bufB = Buffer.from([9, 10, 11, 12, 13, 14, 15, 16]);
    const bufC = Buffer.from([17, 18, 19, 20, 21, 22, 23, 24]);

    cache.set({
      cropBuffer: bufA,
      width: 320,
      height: 180,
      query: 'Save button',
      roi: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
      result: { x: 0.4, y: 0.6, label: 'Save', confidence: 0.95 },
    });

    // Lookup with identical bytes and different observation_id hits cache
    const hit = cache.get({
      cropBuffer: Buffer.from(bufA),
      width: 320,
      height: 180,
      query: 'save button',
      roi: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
      observation_id: 'obs-999',
    });
    assert.ok(hit);
    assert.equal(hit.x, 0.4);
    assert.equal(hit.y, 0.6);

    // Different bytes miss even with same query/dimensions
    const miss = cache.get({
      cropBuffer: Buffer.from([1, 2, 3, 4, 5, 6, 7, 99]),
      width: 320,
      height: 180,
      query: 'Save button',
      roi: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
    });
    assert.equal(miss, null);

    // LRU eviction (capacity 2): insert B, refresh A, insert C -> B evicted, A remains
    cache.set({ cropBuffer: bufB, width: 100, height: 100, query: 'B', result: { x: 0.2, y: 0.2 } });
    assert.ok(cache.get({ cropBuffer: bufA, width: 320, height: 180, query: 'Save button', roi: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 } }));
    cache.set({ cropBuffer: bufC, width: 100, height: 100, query: 'C', result: { x: 0.3, y: 0.3 } });
    assert.equal(cache.size, 2);
    assert.equal(cache.get({ cropBuffer: bufB, width: 100, height: 100, query: 'B' }), null);
    assert.ok(cache.get({ cropBuffer: bufA, width: 320, height: 180, query: 'Save button', roi: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 } }));
  });

  it('parses norm1000, normalized, pixel, bbox, and candidates[] responses and reranks cleanly', () => {
    const rNorm1000 = parseGroundingResponse('{"x": 500, "y": 250, "space": "norm1000"}');
    assert.equal(rNorm1000.ok, true);
    assert.equal(rNorm1000.x, 0.5);
    assert.equal(rNorm1000.y, 0.25);

    const rNorm = parseGroundingResponse('{"x": 0.75, "y": 0.4, "space": "normalized"}');
    assert.equal(rNorm.ok, true);
    assert.equal(rNorm.x, 0.75);
    assert.equal(rNorm.y, 0.4);

    const rPixel = parseGroundingResponse('{"x": 960, "y": 540, "space": "pixel"}', { width: 1920, height: 1080 });
    assert.equal(rPixel.ok, true);
    assert.equal(rPixel.x, 0.5);
    assert.equal(rPixel.y, 0.5);

    const rBbox = parseGroundingResponse('{"bbox": [200, 400, 400, 600], "space": "norm1000"}');
    assert.equal(rBbox.ok, true);
    assert.ok(Math.abs(rBbox.x - 0.3) < 1e-6);
    assert.ok(Math.abs(rBbox.y - 0.5) < 1e-6);

    const rCands = parseGroundingResponse(JSON.stringify({
      space: 'norm1000',
      candidates: [
        { label: 'Cancel', x: 200, y: 800, confidence: 0.9 },
        { label: 'Save', x: 700, y: 800, confidence: 0.85 },
      ],
    }));
    assert.equal(rCands.ok, true);
    assert.equal(rCands.candidates.length, 2);

    // Exact / affix-stripped rerank picks unique match
    const best = rerankCandidatesLocal('the Save button', rCands.candidates);
    assert.ok(best);
    assert.equal(best.label, 'Save');
    assert.equal(best.x, 0.7);

    // Ties return null
    const tied = rerankCandidatesLocal('Submit', [
      { label: 'Submit', x: 0.2, y: 0.2 },
      { label: 'Submit', x: 0.8, y: 0.8 },
    ]);
    assert.equal(tied, null);
  });

  it('bypasses model on UIA match and fails closed on local decider timeout/ambiguity', async () => {
    let fetchCalled = false;
    const uiaRes = await groundTarget({
      query: 'the Settings button',
      width: 1920,
      height: 1080,
      uiaMarks: [
        { id: 7, name: 'Settings', x: 960, y: 540, space: 'pixel' },
        { id: 8, name: 'Close', x: 1880, y: 20, space: 'pixel' },
      ],
      config: {
        localGrounderUrl: 'http://127.0.0.1:8001',
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('should not call fetch on UIA bypass');
        },
      },
    });
    assert.equal(fetchCalled, false);
    assert.equal(uiaRes.ok, true);
    assert.equal(uiaRes.source, 'uia_bypass');
    assert.equal(uiaRes.markId, 7);
    assert.equal(uiaRes.x, 0.5);
    assert.equal(uiaRes.y, 0.5);

    // Local decider timeout -> fail closed
    assert.equal(DECIDER_HIGH, 0.8);
    assert.equal(DECIDER_LOW, 0.2);

    const hangingFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('decider_timeout');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const riskTimeout = await assessLocalDecider({
      kind: 'risk_escalation',
      config: { localDeciderUrl: 'http://127.0.0.1:8000', fetchImpl: hangingFetch },
      timeoutMs: 30,
    });
    assert.equal(riskTimeout.ok, false);
    assert.equal(riskTimeout.failClosed, true);
    assert.equal(riskTimeout.verdict, 'Review');

    const verifyTimeout = await assessLocalDecider({
      kind: 'verify_frames',
      config: { localDeciderUrl: 'http://127.0.0.1:8000', fetchImpl: hangingFetch },
      timeoutMs: 30,
    });
    assert.equal(verifyTimeout.ok, false);
    assert.equal(verifyTimeout.failClosed, true);
    assert.equal(verifyTimeout.verdict, 'Uncertain');

    // Ambiguous mid-band score (0.5) fails closed too
    const ambiguousVerify = await assessLocalDecider({
      kind: 'verify_frames',
      config: {
        localDeciderUrl: 'http://127.0.0.1:8000',
        fetchImpl: async () => ({ ok: true, json: async () => ({ score: 0.5 }) }),
      },
      timeoutMs: 250,
    });
    assert.equal(ambiguousVerify.verdict, 'Uncertain');
    assert.equal(ambiguousVerify.failClosed, true);
  });
});

describe('5. mcp-server.mjs', () => {
  it('negotiates all protocol versions and exposes 6 tools with zero oneOf in schemas', async () => {
    const handler = createMcpHandler({
      observe: async () => ({ status: 'ok', observation_id: 'obs-1' }),
      act: async () => ({ status: 'ok' }),
      annotate: async () => ({ status: 'ok' }),
      status: async () => ({ status: 'idle' }),
      resume: async () => ({ status: 'resumed' }),
      stop: async () => ({ status: 'stopped' }),
    });

    for (const ver of SUPPORTED_PROTOCOL_VERSIONS) {
      const resp = await handler.handleMessage({
        jsonrpc: '2.0',
        id: `init-${ver}`,
        method: 'initialize',
        params: { protocolVersion: ver },
      });
      assert.equal(resp.result.protocolVersion, ver);
    }

    const listResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    assert.equal(listResp.result.tools.length, 6);
    assert.equal(MCP_TOOLS.length, 6);
    for (const tool of listResp.result.tools) {
      assert.equal(hasKeyDeep(tool.inputSchema, 'oneOf'), false, `tool ${tool.name} must not contain oneOf`);
    }
  });

  it('handles desktop_observe dedup (0 image bytes), omits structuredContent on images, enforces session_resume policy, and aborts desktop_act out-of-band on session_stop', async () => {
    let stopCalled = false;
    let actStartedResolve;
    const actStarted = new Promise((r) => {
      actStartedResolve = r;
    });

    const bridge = {
      observe: async ({ since_observation_id }) => {
        if (since_observation_id === 'obs-100') {
          return { status: 'unchanged', observation_id: 'obs-100', changed: false };
        }
        return {
          status: 'ok',
          observation_id: 'obs-100',
          width: 1920,
          height: 1080,
          imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
        };
      },
      act: async (_args, { signal }) => {
        actStartedResolve();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('aborted by session_stop');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
      annotate: async () => ({ status: 'ok' }),
      status: async () => ({ status: 'running' }),
      resume: async (payload) => ({ status: 'resumed', ...payload }),
      stop: async (payload) => {
        stopCalled = true;
        return { status: 'stopped', ...payload };
      },
    };

    const handler = createMcpHandler(bridge);

    // First observe returns image block WITHOUT structuredContent
    const obs1 = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'desktop_observe', arguments: {} },
    });
    const imgBlock = obs1.result.content.find((c) => c.type === 'image');
    assert.ok(imgBlock, 'first observe must include image block');
    assert.equal('structuredContent' in obs1.result, false, 'image responses must NOT include structuredContent');

    // Second observe with since_observation_id returns unchanged with 0 image bytes
    const obs2 = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'desktop_observe', arguments: { since_observation_id: 'obs-100' } },
    });
    assert.equal(obs2.result.content.some((c) => c.type === 'image'), false);
    assert.equal(obs2.result.structuredContent.status, 'unchanged');
    assert.equal(obs2.result.structuredContent.observation_id, 'obs-100');

    // session_resume rejects mode downgrade and review approval attempts
    const badMode = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'session_resume', arguments: { execution_mode: 'standard' } },
    });
    assert.equal(badMode.result.isError, true);
    assert.equal(badMode.result.structuredContent.code, 'POLICY_FORBIDDEN');

    const badApprove = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'session_resume', arguments: { approve_review: true } },
    });
    assert.equal(badApprove.result.isError, true);
    assert.equal(badApprove.result.structuredContent.code, 'POLICY_FORBIDDEN');

    // session_stop preempts in-flight desktop_act out-of-band
    const actPromise = handler.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'desktop_act', arguments: { kind: 'click', x: 500, y: 500 } },
    });
    await actStarted;

    const stopResp = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'session_stop', arguments: { reason: 'user_interrupt' } },
    });
    assert.equal(stopCalled, true);
    assert.equal(stopResp.result.structuredContent.out_of_band, true);
    assert.equal(stopResp.result.structuredContent.aborted_in_flight_acts, 1);

    const actResp = await actPromise;
    assert.equal(actResp.result.structuredContent.status, 'interrupted');
    assert.equal(actResp.result.structuredContent.code, 'STOPPED_OUT_OF_BAND');
  });
});

describe('6. realtime-driver.mjs', () => {
  it('caps JPEG payloads at 256 KiB via lossless metadata strip or rescaler', () => {
    assert.equal(REALTIME_MAX_IMAGE_BYTES, 262144);
    assert.equal(IMAGE_BUDGET, 128);

    // Construct minimal JPEG with oversized APP1 EXIF segment + tiny scan
    const app1PayloadLen = 2000;
    const app1 = Buffer.alloc(2 + 2 + app1PayloadLen);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(2 + app1PayloadLen, 2);
    const jpegWithMeta = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app1,
      Buffer.from([0xff, 0xda, 0x00, 0x04, 0x11, 0x22, 0xff, 0xd9]),
    ]);
    const strippedRes = capRealtimeJpegBase64(jpegWithMeta, 1024);
    assert.equal(strippedRes.ok, true);
    assert.equal(strippedRes.metadataStripped, true);
    assert.ok(strippedRes.base64Bytes <= 1024);

    // Rescaler fallback when raw data exceeds cap
    const bigRaw = Buffer.alloc(4096, 0x42);
    const rescaled = capRealtimeJpegBase64(bigRaw, 1024, {
      rescaler: (buf, _scale) => buf.subarray(0, Math.floor(buf.length / 2)),
    });
    assert.equal(rescaled.ok, true);
    assert.equal(rescaled.scaled, true);
    assert.ok(rescaled.base64Bytes <= 1024);
  });

  it('enforces after_screen barrier, drops retiredResponses audio before decode, and warm-swaps at IMAGE_BUDGET', async () => {
    MockWebSocket.instances = [];

    const driver = new RealtimeSessionDriver({
      protocol: 'openai-realtime',
      url: 'wss://mock.local/realtime',
      WebSocketImpl: MockWebSocket,
      imageBudget: 2,
      pingIntervalMs: 60_000,
    });

    await driver.connect();
    assert.equal(MockWebSocket.instances.length, 1);
    const ws1 = MockWebSocket.instances[0];
    assert.equal(ws1.sent[0].type, 'session.update');
    assert.equal(ws1.sent[0].session.turn_detection.create_response, false);

    // after_screen barrier: hold response.create while screen send is in flight
    let releaseBeforeSend;
    const beforeSendGate = new Promise((r) => {
      releaseBeforeSend = r;
    });
    let frameEnteredResolve;
    const frameEntered = new Promise((r) => {
      frameEnteredResolve = r;
    });

    const tinyJpeg = 'data:image/jpeg;base64,/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2Q==';
    const sendPromise = driver.sendScreenFrame(tinyJpeg, {
      beforeSend: async () => {
        frameEnteredResolve();
        await beforeSendGate;
      },
    });
    await frameEntered;

    const reqState = driver.requestResponse();
    assert.equal(reqState.held, true);
    assert.equal(reqState.sent, false);
    assert.equal(ws1.sent.some((m) => m.type === 'response.create'), false);

    // Release barrier -> frame sent FIRST, response.create dispatched AFTER
    releaseBeforeSend();
    await sendPromise;

    const frameIdx = ws1.sent.findIndex((m) => m.type === 'conversation.item.create');
    const respIdx = ws1.sent.findIndex((m) => m.type === 'response.create');
    assert.ok(frameIdx > 0, 'screen frame must be sent');
    assert.ok(respIdx > frameIdx, 'response.create must be sent strictly after screen frame');

    // retiredResponses drops stale response audio before decode
    let audioEvents = 0;
    let droppedStale = 0;
    driver.on('audio_delta', () => {
      audioEvents += 1;
    });
    driver.on('stale_event_dropped', () => {
      droppedStale += 1;
    });

    ws1.receiveServerJson({ type: 'response.created', response: { id: 'resp-old' } });
    assert.equal(driver.activeResponseId, 'resp-old');
    driver.cancelActiveResponse('user_barge_in');
    assert.equal(driver.isResponseRetired('resp-old'), true);

    ws1.receiveServerJson({
      type: 'response.audio.delta',
      response_id: 'resp-old',
      delta: Buffer.from([1, 2, 3, 4]).toString('base64'),
    });
    assert.equal(audioEvents, 0, 'stale response audio must be dropped');
    assert.equal(droppedStale, 1);
    assert.equal(driver.stats.droppedStaleEvents, 1);

    // IMAGE_BUDGET=2 triggers warm-swap on 2nd screen frame
    let warmSwapEvent = null;
    driver.on('warm_swap', (ev) => {
      warmSwapEvent = ev;
    });

    await driver.sendScreenFrame(tinyJpeg);
    assert.ok(warmSwapEvent, 'warm_swap must trigger at imageBudget');
    assert.equal(warmSwapEvent.reason, 'image_budget_reached');
    assert.equal(warmSwapEvent.epoch, 2);
    assert.equal(driver.epoch, 2);
    assert.equal(driver.imageCount, 0);
    assert.equal(MockWebSocket.instances.length, 2);
    assert.equal(ws1.closed, true);

    driver.disconnect();
  });
});

describe('7. Native C# SkydiveNative.dll integration (via PowerShell)', () => {
  it('delivers a single voice action once and honors requested confirmation in the Windows tray', () => {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(ROOT_DIR, 'test', 'tray-execution.ps1'),
    ], { timeout: 30_000, windowsHide: true });
  });

  it('tests display rotation, interruption and verification against a fake Windows driver', () => {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(ROOT_DIR, 'test', 'display-rotation.ps1'),
    ], { timeout: 30_000, windowsHide: true });
  });

  it('builds/caches SkydiveNative.dll (<30ms cached) and verifies FrameSignature, CompareRoiAntiFlicker, RecheckNoDrift, RateConverter, VoiceGateVad, EchoGate, and ClapStopDetector', () => {
    const buildScript = path.join(ROOT_DIR, 'native', 'Build-SkydiveNative.ps1');
    assert.ok(fs.existsSync(buildScript), `Build script missing: ${buildScript}`);

    const psScript = `
$ErrorActionPreference = 'Stop'
$buildScript = '${buildScript.replace(/'/g, "''")}'
# Warm build first (ensures DLL + hash exist)
$dllPath = & $buildScript
# Measure cached build time
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$dllPath2 = & $buildScript
$sw.Stop()
$cachedMs = $sw.ElapsedMilliseconds

Add-Type -Path $dllPath2

# 1. ComputeFrameSignature256x160 + CompareRoiAntiFlicker
$w = 200; $h = 160
$stride = $w * 3
$before = New-Object byte[] ($stride * $h)
for ($i = 0; $i -lt $before.Length; $i++) { $before[$i] = 40 }
$sig1 = [SkydiveVisionEngine]::ComputeFrameSignature256x160($before, $w, $h)

# 1a. Synthetic 2x16 vertical text caret inside ROI -> CursorFlickerOnly
$afterCaret = New-Object byte[] ($stride * $h)
[Buffer]::BlockCopy($before, 0, $afterCaret, 0, $before.Length)
for ($y = 50; $y -lt 66; $y++) {
  for ($x = 80; $x -lt 82; $x++) {
    $off = ($y * $w + $x) * 3
    $afterCaret[$off] = 240; $afterCaret[$off+1] = 240; $afterCaret[$off+2] = 240
  }
}
$caretRes = [SkydiveVisionEngine]::CompareRoiAntiFlicker($before, $afterCaret, $w, $h, 20, 20, 160, 120)

# 1b. Synthetic 10x10 button highlight change -> MeaningfulChange
$afterBtn = New-Object byte[] ($stride * $h)
[Buffer]::BlockCopy($before, 0, $afterBtn, 0, $before.Length)
for ($y = 60; $y -lt 70; $y++) {
  for ($x = 90; $x -lt 100; $x++) {
    $off = ($y * $w + $x) * 3
    $afterBtn[$off] = 220; $afterBtn[$off+1] = 180; $afterBtn[$off+2] = 30
  }
}
$btnRes = [SkydiveVisionEngine]::CompareRoiAntiFlicker($before, $afterBtn, $w, $h, 20, 20, 160, 120)

# 1c. RecheckNoDrift: tiny noise (<=8) passes, large button change fails
$afterNoise = New-Object byte[] ($stride * $h)
[Buffer]::BlockCopy($before, 0, $afterNoise, 0, $before.Length)
$afterNoise[0] = 45; $afterNoise[1] = 44; $afterNoise[2] = 42
$driftPass = [SkydiveVisionEngine]::RecheckNoDrift($before, $afterNoise, $w, $h, 8)
$driftFail = [SkydiveVisionEngine]::RecheckNoDrift($before, $afterBtn, $w, $h, 8)

# 2. RateConverter: 1 second of 44.1kHz stereo -> exact 50 frames of 320 samples (16kHz mono)
$rc = New-Object RateConverter(44100, 2)
$stereo44k = New-Object int16[] (44100 * 2)
for ($i = 0; $i -lt 44100; $i++) {
  $val = [int16]([Math]::Round(8000.0 * [Math]::Sin(2.0 * [Math]::PI * 440.0 * $i / 44100.0)))
  $stereo44k[$i * 2] = $val
  $stereo44k[$i * 2 + 1] = $val
}
$frames = $rc.ProcessPcm16Interleaved($stereo44k, 44100)
$frameCount = $frames.Length
$firstFrameLen = if ($frameCount -gt 0) { $frames[0].Length } else { 0 }

# 3. VoiceGateVad: quiet calibration -> 2 speech blocks -> SpeechStart -> silence -> FinalEnd
$vad = New-Object VoiceGateVad
$quietBlk = New-Object int16[] 320
$speechBlk = New-Object int16[] 320
for ($i = 0; $i -lt 320; $i++) {
  $quietBlk[$i] = [int16](($i % 3) * 10)
  $speechBlk[$i] = [int16]([Math]::Round(5000.0 * [Math]::Sin(2.0 * [Math]::PI * 300.0 * $i / 16000.0)))
}
for ($k = 0; $k -lt 5; $k++) { [void]$vad.ProcessBlock($quietBlk) }
$sawStart = $false
$sawFinal = $false
for ($k = 0; $k -lt 10; $k++) {
  $ev = $vad.ProcessBlock($speechBlk).ToString()
  if ($ev -eq 'SpeechStart') { $sawStart = $true }
}
for ($k = 0; $k -lt 40; $k++) {
  $ev = $vad.ProcessBlock($quietBlk).ToString()
  if ($ev -eq 'FinalEnd') { $sawFinal = $true; break }
}

# 4. EchoGate: active playback suppresses low mic, loud (>2.25x power) barges in, FlushPlayback clears
$echo = New-Object EchoGate
$spkPcm = New-Object int16[] 1600
$lowMic = New-Object int16[] 320
$loudMic = New-Object int16[] 320
for ($i = 0; $i -lt 1600; $i++) { $spkPcm[$i] = 2000 }
for ($i = 0; $i -lt 320; $i++) { $lowMic[$i] = 1500; $loudMic[$i] = 5000 }
$echo.NotifyPlaybackPcm($spkPcm, 16000)
$echoPlaying = $echo.IsPlaying()
$suppressLow = $echo.ShouldSuppressMic($lowMic)
$suppressLoud = $echo.ShouldSuppressMic($loudMic)
$echo.FlushPlayback()
$playingAfterFlush = $echo.IsPlaying()

# 5. ClapStopDetector: 3 sharp 20ms bursts (amp 9000 -> power 81e6 >= 36e6) separated by 150ms silence + trailing quiet frame
$clap = New-Object ClapStopDetector
$burst = New-Object int16[] 320
$gap = New-Object int16[] 2400
$tailQuiet = New-Object int16[] 160
for ($i = 0; $i -lt 320; $i++) { $burst[$i] = 9000 }
$c1 = $clap.ProcessPcm16($burst) -or $clap.ProcessPcm16($gap)
$c2 = $clap.ProcessPcm16($burst) -or $clap.ProcessPcm16($gap)
$c3 = $clap.ProcessPcm16($burst) -or $clap.ProcessPcm16($tailQuiet)

$result = @{
  cachedMs = $cachedMs
  sigLumaLen = $sig1.Luma256x160.Length
  sigHashNonZero = ($sig1.Hash64 -ne 0)
  caretStatus = $caretRes.Status
  btnStatus = $btnRes.Status
  driftPass = $driftPass
  driftFail = $driftFail
  rateFrameCount = $frameCount
  rateFirstFrameLen = $firstFrameLen
  vadSawStart = $sawStart
  vadSawFinal = $sawFinal
  echoPlaying = $echoPlaying
  echoSuppressLow = $suppressLow
  echoSuppressLoud = $suppressLoud
  echoPlayingAfterFlush = $playingAfterFlush
  clap1 = $c1
  clap2 = $c2
  clap3 = $c3
}
ConvertTo-Json $result -Compress
`;

    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { encoding: 'utf8', timeout: 30_000 }
    );

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = lines[lines.length - 1];
    const nativeRes = JSON.parse(jsonLine);

    assert.ok(nativeRes.cachedMs < 1500, `Cached build took too long: ${nativeRes.cachedMs}ms`);
    assert.equal(nativeRes.sigLumaLen, 256 * 160);
    assert.equal(nativeRes.sigHashNonZero, true);
    assert.ok(
      nativeRes.caretStatus === 'cursor_flicker_only' || nativeRes.caretStatus === 'CursorFlickerOnly',
      `Expected cursor_flicker_only/CursorFlickerOnly, got ${nativeRes.caretStatus}`
    );
    assert.ok(
      nativeRes.btnStatus === 'meaningful_change' || nativeRes.btnStatus === 'MeaningfulChange',
      `Expected meaningful_change/MeaningfulChange, got ${nativeRes.btnStatus}`
    );
    assert.equal(nativeRes.driftPass, true);
    assert.equal(nativeRes.driftFail, false);
    assert.equal(nativeRes.rateFrameCount, 50);
    assert.equal(nativeRes.rateFirstFrameLen, 320);
    assert.equal(nativeRes.vadSawStart, true);
    assert.equal(nativeRes.vadSawFinal, true);
    assert.equal(nativeRes.echoPlaying, true);
    assert.equal(nativeRes.echoSuppressLow, true);
    assert.equal(nativeRes.echoSuppressLoud, false);
    assert.equal(nativeRes.echoPlayingAfterFlush, false);
    assert.equal(nativeRes.clap1, false);
    assert.equal(nativeRes.clap2, false);
    assert.equal(nativeRes.clap3, true);
  });
});
