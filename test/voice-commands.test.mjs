import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeVoiceCommand as parse, compileDictionary, TOPIC_TTL_MS, tryInstantFastPath } from '../src/voice-commands.mjs';
import { createVoiceRuntime } from '../src/voice-runtime.mjs';
import { RepeatGuard, validateActionBatch } from '../src/safety-gate.mjs';

function createFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const runtime = createVoiceRuntime(dir, () => now);
  return { dir, runtime, advance: ms => { now += ms; } };
}

const chrome = { activeWindowClass: 'Chrome_WidgetWin_1', activeWindowTitle: 'Tab - Google Chrome' };
const electron = { ...chrome, activeWindowTitle: 'main.js - Visual Studio Code' };

test('Vietnamese app aliases and platform names match complete phrases', () => {
  for (const [spoken, target] of [
    ['MỞ, DIU TÚP nhé!', 'https://www.youtube.com/'], ['mở phây búc', 'https://www.facebook.com/'],
    ['mở gi mail', 'https://mail.google.com/'], ['mở gít hấp', 'https://github.com/'],
    ['mở gu gồ máp', 'https://www.google.com/maps'], ['mở vi ét cốt', 'code'],
    ['mở ghi chú', 'notepad.exe'], ['mở cài đặt mic', 'ms-settings:privacy-microphone'],
    ['mở cài đặt Wi-Fi', 'ms-settings:network-wifi'], ['mở cài đặt âm thanh', 'ms-settings:sound'],
    ['mở cài đặt blue tooth', 'ms-settings:bluetooth'], ['mở cài đặt màn hình', 'ms-settings:display'],
    ['mở chát gi pi ti', 'https://chatgpt.com/'], ['mở tích tóc', 'https://www.tiktok.com/'],
  ]) assert.equal(tryInstantFastPath(spoken.normalize('NFD'))?.actions[0].arg, target, spoken);
  assert.equal(parse('tôi đang nói về du túp').plan, null);
  assert.equal(parse('mở du túp chưa').plan, null);
  assert.equal(parse('mở du túp rồi tìm mèo rồi bấm video đầu tiên').plan.done, false);
  assert.equal(parse('mở du túp rồi tìm mèo rồi bấm video đầu tiên').plan.topic.query, 'mèo');
});

test('personal corrections persist, honor word boundaries, and override built-ins locally', t => {
  const { runtime, dir } = createFixture(t);
  runtime.save([{ from: 'du túp', to: 'GitHub' }, { from: 'kiệt', to: 'Kiệt' },
    { from: 'anh kiệt', to: 'Tominhkiet' }, { from: 'c++', to: 'C plus plus' }]);
  const loaded = createVoiceRuntime(dir);
  assert.equal(loaded.analyze('mở du túp').plan.actions[0].arg, 'https://github.com/');
  const plan = loaded.analyze('tìm Anh Kiệt, kiệt, c++ và kiệtquệ trên du túp').plan;
  assert.equal(new URL(plan.actions[0].arg).searchParams.get('q'), 'Tominhkiet, Kiệt, C plus plus và kiệtquệ');
  assert.equal(loaded.analyze('gõ cho tôi anh kiệt').text, 'gõ cho tôi anh kiệt');
  assert.throws(() => loaded.save([{ from: 'a', to: 'b' }, { from: 'A', to: 'c' }]));
  assert.throws(() => loaded.save([{ from: 'dừng', to: 'Google' }]));
  assert.throws(() => loaded.save([{ from: 'mình', to: 'run.exe /S' }]));
  assert.throws(() => compileDictionary(Array(129).fill({ from: 'tên', to: 'mới' })));
  assert.equal(createVoiceRuntime(dir).status().entries.length, 4);
  const file = join(dir, 'voice-dictionary.local.json');
  writeFileSync(file, '{', 'utf8');
  assert.ok(createVoiceRuntime(dir).status().loadError);
  assert.equal(readFileSync(file, 'utf8'), '{');
});

test('a saved app alias including an optional noun wins over the shorter name', t => {
  const { runtime } = createFixture(t);
  runtime.save([{ from: 'trang nhà', to: 'GitHub' }, { from: 'nhà', to: 'Google' }, { from: 'máy hát', to: 'YouTube' }]);
  const preview = runtime.preview(['mở trang nhà', 'tìm máy hát', 'mở trang du túp', 'mở ứng dụng vi ét cốt']);
  assert.deepEqual(preview.map(r => r.actions[0].arg), [
    'https://github.com/', 'https://github.com/search?q=YouTube', 'https://www.youtube.com/', 'code',
  ]);
  assert.equal(runtime.status().context, null);
});

test('an explicit search verb correction connects misheard Vietnamese phrases without rewriting dictation', t => {
  const { runtime } = createFixture(t);
  const phrases = ['mở youtube.', 'tim nhạc quý.', 'đổi sang google.', 'mở ghi chúng.'];
  assert.equal(runtime.preview(phrases)[1].local, false);
  runtime.save([{ from: 'tim', to: 'tìm' }, { from: 'nhạc quý', to: 'nhạc Huế' }, { from: 'ghi chúng', to: 'ghi chú' }]);
  const results = runtime.preview(phrases);
  assert.deepEqual(results.map(r => r.usedContext), [false, true, true, false]);
  assert.equal(new URL(results[1].actions[0].arg).searchParams.get('search_query'), 'nhạc Huế');
  assert.equal(new URL(results[2].actions[0].arg).searchParams.get('q'), 'nhạc Huế');
  assert.equal(results[3].actions[0].arg, 'notepad.exe');
  assert.equal(runtime.analyze('gõ tim nhạc quý').text, 'gõ tim nhạc quý');
  assert.equal(runtime.analyze('đừng tim nhạc quý').plan.actions.length, 0);
  assert.equal(runtime.status().context, null);
});

test('search corrections leave the same word intact in Vietnamese titles and queries', t => {
  const { runtime } = createFixture(t);
  runtime.save([{ from: 'tim', to: 'tìm' }]);
  const results = runtime.preview([
    'mở giùm mình du túp', 'tim trái tim', 'tìm lại trên gu gồ',
    'tìm nhạc ở Huế trên gít hấp', 'tìm tim mạch, trên gu gồ',
  ]);
  assert.equal(new URL(results[1].actions[0].arg).searchParams.get('search_query'), 'trái tim');
  assert.equal(new URL(results[2].actions[0].arg).searchParams.get('q'), 'trái tim');
  assert.equal(new URL(results[3].actions[0].arg).searchParams.get('q'), 'nhạc ở Huế');
  assert.equal(new URL(results[4].actions[0].arg).searchParams.get('q'), 'tim mạch');
  assert.equal(runtime.analyze('tìm lại trên Google').plan, null);
  assert.equal(runtime.analyze('mở du túp rồi tìm trái tim').plan.topic.query, 'trái tim');
});

test('Vietnamese punctuation, accents and next shortcuts keep their intended meaning', () => {
  const plan = parse('mở du túp, rồi tìm nhạc Huế rồi mở kết quả thứ hai').plan;
  assert.equal(plan.topic.query, 'nhạc Huế');
  assert.equal(plan.done, false);
  assert.equal(plan.subgoals[1].title, 'mở kết quả thứ hai');
  assert.deepEqual(parse('đừng mở Gmail'.normalize('NFD')).plan.actions, []);
  assert.equal(parse('tab tiếp theo', chrome).plan.actions[0].arg, 'ctrl+tab');
  assert.equal(parse('chuyển sang tab tiếp theo', chrome).plan.actions[0].arg, 'ctrl+tab');
  assert.equal(parse('tab tiếp theo', electron).plan, null);
  assert.equal(parse('bài tiếp theo').plan.actions[0].arg, 'media_next');
  assert.equal(parse('bật nhạc').plan.actions[0].arg, 'media_play_pause');
});

test('stop, negation, media and continuous operation are distinct', () => {
  for (const text of ['dừng lại.', 'thôi đi', 'stop', 'đừng làm nữa']) assert.ok(tryInstantFastPath(text).stopAutopilot);
  for (const text of ['đừng mở Gmail', 'không mở YouTube', 'chớ đóng tab']) assert.deepEqual(tryInstantFastPath(text).actions, []);
  assert.equal(tryInstantFastPath('dừng nhạc').actions[0].arg, 'media_play_pause');
  assert.equal(tryInstantFastPath('ngừng nhạc').actions[0].arg, 'media_play_pause');
  assert.equal(tryInstantFastPath('chơi liên tục'), null);
});

test('browser shortcuts honor the active app and supported native key tokens', () => {
  for (const [text, keys] of [
    ['tab thứ ba', ['ctrl+3']], ['sang tab cuối', ['ctrl+9']],
    ['mở lịch sử duyệt web', ['ctrl+h']], ['sao chép link trang này', ['ctrl+l', 'ctrl+c', 'esc']],
    ['vào thanh địa chỉ', ['ctrl+l']], ['tìm trong trang', ['ctrl+f']],
    ['sao chép liên kết trang này', ['ctrl+l', 'ctrl+c', 'esc']],
    ['mở danh sách tải xuống', ['ctrl+j']], ['mở tab ẩn danh', ['ctrl+shift+n']],
  ]) {
    const result = tryInstantFastPath(text, chrome);
    assert.deepEqual(result.actions.map(a => a.arg), keys, text);
    assert.equal(validateActionBatch(result.actions, { mode: 'full_access' }).allowed, true);
    assert.equal(tryInstantFastPath(text, electron), null);
  }
  assert.equal(tryInstantFastPath('tab thứ 10', chrome), null);
  assert.equal(tryInstantFastPath('cuộn xuống một chút').actions[0].num, -3);
  assert.equal(tryInstantFastPath('ghim cửa sổ sang phải').actions[0].arg, 'win+right');
});

test('a conversation keeps only a recent platform and query, with explicit targets taking priority', t => {
  const { runtime, advance } = createFixture(t);
  const run = text => {
    const turn = runtime.analyze(text, chrome);
    assert.ok(turn.plan, text);
    runtime.prepare(turn, { epoch: 1, sttMs: 45 });
    return turn;
  };
  run('mở du túp');
  assert.equal(run('tìm nhạc Huế').plan.topic.query, 'nhạc Huế');
  assert.equal(run('đổi sang gu gồ').plan.topic.platform, 'google');
  assert.equal(run('tìm cái đó trên gít hấp').plan.topic.query, 'nhạc Huế');
  assert.equal(run('mở lại nó').plan.topic.platform, 'github');
  assert.equal(run('còn trên gu gồ thì sao?').plan.topic.platform, 'google');
  assert.equal(runtime.status().context.query, 'nhạc Huế');
  assert.equal(run('tìm cơm tấm trên google maps').plan.topic.platform, 'google maps');
  assert.match(runtime.hint('mở kết quả thứ hai'), /cơm tấm/u);
  assert.equal(runtime.analyze('mở kết quả thứ hai').plan, null);
  assert.equal(runtime.analyze('tìm bún trên một trang khác').plan, null);
  advance(TOPIC_TTL_MS);
  assert.equal(runtime.analyze('mở lại').plan, null);
  assert.equal(runtime.analyze('tìm cái đó trên Google').plan, null);
  assert.equal(runtime.hint('mở kết quả thứ hai'), '');
  run('mở Gmail');
  runtime.clear();
  assert.equal(runtime.status().context, null);
  assert.equal(runtime.analyze('mở lại nó').plan, null);
});

test('only an accepted final receipt can commit a speculative turn and execution timings', t => {
  const { runtime, advance } = createFixture(t);
  const start = text => runtime.prepare(runtime.analyze(text), { epoch: 4, speculative: true, sttMs: 90, audioSec: 2 });
  const done = (result, epoch = 4, ok = true) => runtime.accept({ ...result, ok, executionMs: 12, sinceFinalMs: 45 }, epoch);
  const first = start('mở Google');
  const last = start('mở YouTube');
  assert.equal(runtime.status().context, null);
  assert.equal(runtime.status().timings.length, 0);
  assert.ok(done(last));
  assert.equal(done(first), null);
  assert.equal(done(last), null);
  assert.equal(runtime.status().context.platform, 'youtube');
  assert.equal(runtime.status().timings[0].executionMs, 12);
  assert.equal(runtime.status().timings[0].sinceFinalMs, 45);
  assert.equal(done(start('mở Google'), 3), null);
  assert.equal(done(start('mở Gmail'), 4, false), null);
  assert.equal(runtime.status().context.platform, 'youtube');
  const stale = start('mở GitHub');
  advance(31_000);
  assert.equal(done(stale), null);
  const cleared = start('mở Google');
  runtime.clear();
  assert.equal(done(cleared), null);
  assert.equal(runtime.status().context, null);
});

test('Windows display commands preserve explicit targets, spoken angles and the reset to zero', () => {
  for (const [phrase, arg, num] of [
    ['Xoay màn hình 180 độ.', 'primary', 180],
    ['Skydive ơi, xoay màn hình 180° cho t đi!', 'primary', 180],
    ['quay màn hình chính một trăm tám mươi độ', 'primary', 180],
    ['xoay giúp mình màn hình phụ 180 độ nhé', 'secondary', 180],
    ['lật ngược màn hình', 'primary', 180],
    ['đảo màn hình phụ ngược lại', 'secondary', 180],
    ['xoay lại màn hình về 0 độ', 'primary', 0],
    ['trả màn hình chính về bình thường', 'primary', 0],
    ['đưa màn hình phụ về như cũ', 'secondary', 0],
    ['khôi phục hướng màn hình', 'primary', 0],
    ['xoay màn hình không độ', 'primary', 0],
    ['đặt lại hướng màn hình phụ', 'secondary', 0],
  ]) {
    const plan = tryInstantFastPath(phrase.normalize('NFD'));
    assert.ok(plan?.done && plan.finishOnSuccess, phrase);
    assert.equal(plan.actions.length, 1, phrase);
    const action = plan.actions[0];
    assert.deepEqual([action.kind, action.arg, action.num], ['rotate_display', arg, num], phrase);
    assert.ok(plan.reply.includes(num + '°'));
  }
});

test('questions, negation, ambiguous goals, recording, dictation and search cannot rotate a display', () => {
  for (const phrase of [
    'xoay màn hình?', 'xoay màn hình phụ?', 'xoay màn hình 180 độ?',
    'làm thế nào xoay màn hình 180 độ', 'có thể xoay màn hình chính được không?',
    'đừng xoay màn hình', 'không xoay màn hình 180 độ', 'khôi phục màn hình ngược',
    'xoay màn hình 90 độ', 'xoay màn hình', 'xoay màn hình 180 độ rồi mở Gmail',
    'xoay màn hình 1800 độ', 'xoay màn hình phụ thứ hai 180 độ',
  ]) {
    const plan = parse(phrase).plan;
    assert.equal(plan?.done, true, phrase);
    assert.deepEqual(plan.actions, [], phrase);
  }
  for (const phrase of ['quay màn hình', 'quay màn hình 5 phút', 'gõ xoay màn hình 180 độ',
    'tìm cách xoay màn hình 180 độ trên Google', 'liên tục xoay màn hình 180 độ']) {
    assert.ok(!parse(phrase).plan?.actions.some(a => a.kind === 'rotate_display'), phrase);
  }
  assert.equal(parse('mở cài đặt màn hình').plan.actions[0].arg, 'ms-settings:display');
});

test('display rotation is a single, final, local action with a strict target and angle', () => {
  const action = { kind: 'rotate_display', arg: 'primary', num: 180 };
  const ctx = { mode: 'full_access', localVoice: true };
  const check = (actions, options = {}) => validateActionBatch(actions, { ...ctx, ...options });
  const allowed = check([action]);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.earlyActionAllowed, false);
  assert.equal(allowed.requiresConfirm, false);
  assert.equal(check([action], { mode: 'guide' }).allowed, false);
  assert.equal(check([action], { mode: 'step_confirm' }).requiresConfirm, true);
  assert.equal(check([action], { isContinuous: true }).allowed, false);
  assert.equal(validateActionBatch([action], { mode: 'full_access' }).allowed, false);
  for (const num of [null, undefined, '0', false, 0.5, 90, -180, 360, NaN]) {
    assert.equal(check([{ ...action, num }]).code, 'INVALID_DISPLAY_ROTATION');
  }
  for (const arg of ['all', 'primary ', '', null]) assert.equal(check([{ ...action, arg }]).allowed, false);
  const mixed = check([{ kind: 'key', arg: 'enter' }, action]);
  assert.equal(mixed.allowed, false);
  assert.deepEqual(mixed.results.map(r => r.status), ['skipped', 'failed']);
  const guard = new RepeatGuard({ maxIdentical: 1 });
  guard.record(action);
  assert.equal(guard.peek(action).blocked, true);
  assert.equal(guard.peek({ ...action, num: 0 }).blocked, false);
  assert.equal(guard.peek({ ...action, arg: 'secondary' }).blocked, false);
});

test('rotation stays pending until the tray verifies Windows, even without a receipt header', t => {
  const { runtime } = createFixture(t);
  const request = () => runtime.prepare(runtime.analyze('xoay màn hình 180 độ'), { epoch: 5 });
  const rejected = request();
  assert.ok(rejected.receiptId);
  assert.deepEqual(runtime.status().timings, []);
  assert.equal(runtime.accept({ ...rejected, ok: false }, 5), null);
  assert.equal(runtime.status().timings[0].success, false);
  const ok = request();
  assert.ok(runtime.accept({ ...ok, ok: true }, 5));
  assert.equal(runtime.accept({ ...ok, ok: true }, 5), null);
  assert.equal(runtime.status().timings[0].success, true);
  const expired = request();
  runtime.clear();
  assert.equal(runtime.accept({ ...expired, ok: true }, 5), null);
});
