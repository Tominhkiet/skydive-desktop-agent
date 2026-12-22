import http from 'node:http';
import net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXECUTION_MODES,
  MAX_BLOCK_STEPS,
  MAX_CONTINUOUS_BLOCK_STEPS,
  VALID_ACTION_KINDS as SAFETY_VALID_ACTION_KINDS,
  isBrowserWindow,
  evaluateActionSafety,
  validateActionBatch,
  RepeatGuard,
  ProgressGuard,
  VerifyBudget,
  createAppliedUnverifiedReceipt,
} from './safety-gate.mjs';
import {
  pruneTurnImages,
  SessionMemory,
  PersistentMemoryStore,
  buildProviderCacheHints,
  MAX_PERSISTENT_MEMORY_CHARS,
} from './session-memory.mjs';
import {
  MICRO_USD_PER_USD,
  sanitizeErrorString,
  LedgerWriter,
  SessionMeter,
} from './telemetry.mjs';
import {
  GroundingCache,
  groundTarget,
  assessLocalDecider,
} from './grounder.mjs';
import {
  RealtimeSessionDriver,
  capRealtimeJpegBase64,
} from './realtime-driver.mjs';
import { PhoWhisper } from './phowhisper.mjs';
import { runDoctor } from './doctor.mjs';
import { resolveDefaultPipePath } from './mcp-server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const DATA_DIR = process.env.SKYDIVE_DATA_DIR ? resolve(process.env.SKYDIVE_DATA_DIR) : join(ROOT_DIR, 'data');
const PHO_ROOT = join(DATA_DIR, 'pho-runtime');
const PUBLIC_INDEX = join(ROOT_DIR, 'public', 'index.html');
const SETTINGS_PATH = join(DATA_DIR, 'settings.local.json');
const PID_PATH = join(DATA_DIR, 'server.pid');
const TOKEN_PATH = join(DATA_DIR, 'control.token');

mkdirSync(DATA_DIR, { recursive: true });

function loadDotEnv(envFile) {
  if (!existsSync(envFile)) return;
  try {
    const lines = readFileSync(envFile, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {}
}

loadDotEnv(join(ROOT_DIR, '.env'));

const PORT = Math.max(1024, Math.min(65535, Number.parseInt(process.env.PORT || '17890', 10) || 17890));
const HOST = process.env.HOST || '127.0.0.1';
const APP_VERSION = '2.0.0';
const INSTANCE_ID = randomBytes(8).toString('hex');
const CONTROL_TOKEN = String(process.env.SKYDIVE_TOKEN || '').trim() || randomBytes(24).toString('base64url');
const PIPE_PATH = process.env.SKYDIVE_DISABLE_PIPE === '1' ? '' : resolveDefaultPipePath();

const VALID_PROVIDERS = new Set(['auto', 'openai-api', 'codex-cli']);
const VALID_STT_ENGINES = new Set(['provider', 'phowhisper']);
const VALID_HOTKEYS = new Set(['F9', 'Ctrl+Shift+Space', 'Alt+Q', 'Alt+Backquote']);
const VALID_MODES = new Set(['agent', 'paste', 'ask']);
const VALID_EXECUTION_MODES = new Set(EXECUTION_MODES);
const VALID_PACINGS = new Set(['fast', 'standard', 'calm']);
const VALID_ACTION_KINDS = new Set(SAFETY_VALID_ACTION_KINDS);

const FORBIDDEN_RESUME_FIELDS = new Set([
  'execution_mode',
  'executionMode',
  'mode',
  'approve',
  'approved',
  'approve_review',
  'approveReview',
  'confirm',
  'presentation_id',
  'presentationId',
  'bypass_safety',
  'bypassSafety',
]);

const defaultSttEngine = process.env.STT_ENGINE?.trim().toLowerCase()
  || (existsSync(join(PHO_ROOT, 'config.json')) ? 'phowhisper' : 'provider');
if (!VALID_STT_ENGINES.has(defaultSttEngine)) throw new Error('STT_ENGINE must be phowhisper or provider');

// An explicit but invalid configuration must not enable unattended execution.
const configuredMode = process.env.SKYDIVE_EXECUTION_MODE ?? 'full_access';
const DEFAULT_SETTINGS = {
  sttEngine: defaultSttEngine,
  provider: VALID_PROVIDERS.has(process.env.SKYDIVE_PROVIDER) ? process.env.SKYDIVE_PROVIDER : 'auto',
  openaiBaseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').trim(),
  openaiApiKey: (process.env.OPENAI_API_KEY || '').trim(),
  openaiVisionModel: (process.env.OPENAI_VISION_MODEL || 'gpt-4.1-mini').trim(),
  openaiSttModel: (process.env.OPENAI_STT_MODEL || 'gpt-4o-mini-transcribe').trim(),
  codexCliModel: (process.env.CODEX_CLI_MODEL || 'gpt-5-codex').trim(),
  sttLanguage: (process.env.STT_LANGUAGE || 'vi').trim() || 'vi',
  hotkeyEnabled: true,
  hotkeyPreset: 'F9',
  voiceMode: 'agent',
  voiceAutoEnter: false,
  executionMode: VALID_EXECUTION_MODES.has(configuredMode) ? configuredMode : 'standard',
  pacing: VALID_PACINGS.has(process.env.SKYDIVE_PACING) ? process.env.SKYDIVE_PACING : 'standard',
  sessionBudgetUsd: Math.max(0.05, Math.min(1000, Number(process.env.SKYDIVE_BUDGET_USD) || 5)),
};

function loadSettings() {
  const merged = { ...DEFAULT_SETTINGS };
  if (existsSync(SETTINGS_PATH)) {
    try {
      const saved = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        if (VALID_STT_ENGINES.has(saved.sttEngine)) merged.sttEngine = saved.sttEngine;
        if (VALID_PROVIDERS.has(saved.provider)) merged.provider = saved.provider;
        if (typeof saved.openaiBaseUrl === 'string' && saved.openaiBaseUrl.trim()) merged.openaiBaseUrl = saved.openaiBaseUrl.trim();
        if (typeof saved.openaiApiKey === 'string' && saved.openaiApiKey.trim()) merged.openaiApiKey = saved.openaiApiKey.trim();
        if (typeof saved.openaiVisionModel === 'string' && saved.openaiVisionModel.trim()) merged.openaiVisionModel = saved.openaiVisionModel.trim();
        if (typeof saved.openaiSttModel === 'string' && saved.openaiSttModel.trim()) merged.openaiSttModel = saved.openaiSttModel.trim();
        if (typeof saved.codexCliModel === 'string' && saved.codexCliModel.trim()) merged.codexCliModel = saved.codexCliModel.trim();
        if (typeof saved.sttLanguage === 'string' && saved.sttLanguage.trim()) merged.sttLanguage = saved.sttLanguage.trim();
        if (typeof saved.hotkeyEnabled === 'boolean') merged.hotkeyEnabled = saved.hotkeyEnabled;
        if (VALID_HOTKEYS.has(saved.hotkeyPreset)) merged.hotkeyPreset = saved.hotkeyPreset;
        if (VALID_MODES.has(saved.voiceMode)) merged.voiceMode = saved.voiceMode;
        if (typeof saved.voiceAutoEnter === 'boolean') merged.voiceAutoEnter = saved.voiceAutoEnter;
        if (Object.hasOwn(saved, 'executionMode')) {
          merged.executionMode = VALID_EXECUTION_MODES.has(saved.executionMode) ? saved.executionMode : 'standard';
        }
        if (VALID_PACINGS.has(saved.pacing)) merged.pacing = saved.pacing;
        if (typeof saved.sessionBudgetUsd === 'number' && Number.isFinite(saved.sessionBudgetUsd) && saved.sessionBudgetUsd >= 0.05 && saved.sessionBudgetUsd <= 1000) {
          merged.sessionBudgetUsd = Math.round(saved.sessionBudgetUsd * 100) / 100;
        }
      } else if (merged.executionMode === 'full_access') {
        merged.executionMode = 'standard';
      }
    } catch {
      if (merged.executionMode === 'full_access') merged.executionMode = 'standard';
    }
  }
  return merged;
}

let settings = loadSettings();
const phoWhisper = new PhoWhisper(PHO_ROOT, broadcastStatus);

function saveSettings() {
  try {
    writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

function usdToMicroUsd(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return 5_000_000n;
  return BigInt(Math.round(n * Number(MICRO_USD_PER_USD)));
}

function microUsdToUsdNumber(micro) {
  if (micro === null || micro === undefined) return null;
  const n = typeof micro === 'bigint' ? Number(micro) : Number(micro);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n / 1_000_000) * 1000000) / 1000000;
}

const sessionMemory = new SessionMemory();
const persistentMemoryStore = new PersistentMemoryStore(
  process.env.SKYDIVE_MEMORY_PATH ? { filePath: process.env.SKYDIVE_MEMORY_PATH } : {}
);
const ledgerWriter = new LedgerWriter({ dir: join(DATA_DIR, 'telemetry') });
const sessionMeter = new SessionMeter({
  maxSessionMicroUsd: usdToMicroUsd(settings.sessionBudgetUsd),
});
const groundingCache = new GroundingCache(8);
const repeatGuard = new RepeatGuard();
const progressGuard = new ProgressGuard();
const verifyBudget = new VerifyBudget();
const inFlightControllers = new Set();

function serializeSessionMeterSnapshot() {
  const snap = sessionMeter.getSnapshot();
  return {
    retiredBaseMicroUsd: snap.retiredBase.toString(),
    sessionMicroUsd: snap.sessionMicroUsd.toString(),
    reservedMicroUsd: snap.reservedMicroUsd.toString(),
    totalMicroUsd: snap.totalMicroUsd.toString(),
    effectiveMicroUsd: snap.effectiveMicroUsd.toString(),
    maxSessionMicroUsd: snap.maxSessionMicroUsd === null ? null : snap.maxSessionMicroUsd.toString(),
    remainingMicroUsd: snap.remainingMicroUsd === null ? null : snap.remainingMicroUsd.toString(),
    sessionUsd: microUsdToUsdNumber(snap.sessionMicroUsd),
    totalUsd: microUsdToUsdNumber(snap.totalMicroUsd),
    maxSessionUsd: microUsdToUsdNumber(snap.maxSessionMicroUsd),
    remainingUsd: microUsdToUsdNumber(snap.remainingMicroUsd),
    overBudget: snap.overBudget,
    activeReservations: snap.activeReservations,
    httpCalls: snap.httpCalls,
    freeLocalCalls: snap.freeLocalCalls,
    inputTokens: Number(snap.inputTokens),
    cachedInputTokens: Number(snap.cachedInputTokens),
    outputTokens: Number(snap.outputTokens),
  };
}

function readCodexCliAuth() {
  const codexHome = process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(homedir(), '.codex');
  const authFile = join(codexHome, 'auth.json');
  if (!existsSync(authFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(authFile, 'utf8'));
    const accessToken = String(raw?.tokens?.access_token || raw?.access_token || '').trim();
    const accountId = String(raw?.tokens?.account_id || raw?.account_id || '').trim() || null;
    if (!accessToken) return null;
    return { accessToken, accountId };
  } catch {
    return null;
  }
}

function resolveActiveProvider() {
  const hasApiKey = Boolean(settings.openaiApiKey && settings.openaiApiKey.length > 4);
  const cliAuth = readCodexCliAuth();
  const hasCodexCli = Boolean(cliAuth?.accessToken);

  let active = settings.provider;
  if (active === 'auto') {
    active = hasApiKey ? 'openai-api' : hasCodexCli ? 'codex-cli' : 'unconfigured';
  } else if (active === 'openai-api' && !hasApiKey) {
    active = 'unconfigured';
  } else if (active === 'codex-cli' && !hasCodexCli) {
    active = 'unconfigured';
  }

  return {
    configuredProvider: settings.provider,
    resolvedProvider: active,
    ready: active === 'openai-api' || active === 'codex-cli',
    hasApiKey,
    hasCodexCli,
    cliAuth,
  };
}

function maskApiKey(k) {
  if (!k || k.length < 8) return k ? '****' : '';
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

const runtimeStats = {
  executionEpoch: 1,
  paused: false,
  micHealth: 'standby',
  micHealthDetail: '',
  safetyBlocks: 0,
  totalCount: 0,
  totalAudioSec: 0,
  speculativeHits: 0,
  fastPathHits: 0,
  earlyStreamActions: 0,
  continuousSteps: 0,
  lastItem: null,
  recentItems: [],
  sessionTurns: [],
  pendingConfirm: null,
  latestObservation: null,
  activeAnnotations: [],
};

const sseClients = new Set();

function buildStatusPayload() {
  const prov = resolveActiveProvider();
  const now = Date.now();
  runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => now - (t.atMs || 0) <= 20 * 60_000).slice(-8);
  return {
    ok: true,
    version: APP_VERSION,
    instance: INSTANCE_ID,
    port: PORT,
    pipePath: PIPE_PATH || null,
    executionEpoch: runtimeStats.executionEpoch,
    executionMode: settings.executionMode,
    pacing: settings.pacing,
    sessionBudgetUsd: settings.sessionBudgetUsd,
    paused: runtimeStats.paused,
    micHealth: runtimeStats.micHealth,
    micHealthDetail: runtimeStats.micHealthDetail,
    pendingConfirm: runtimeStats.pendingConfirm
      ? {
          presentationId: runtimeStats.pendingConfirm.presentationId,
          action: runtimeStats.pendingConfirm.action,
          epoch: runtimeStats.pendingConfirm.epoch,
          reason: runtimeStats.pendingConfirm.reason,
          code: runtimeStats.pendingConfirm.code,
          createdAt: runtimeStats.pendingConfirm.createdAt,
        }
      : null,
    activeAnnotations: runtimeStats.activeAnnotations,
    latestObservationId: runtimeStats.latestObservation?.observationId || null,
    capabilities: {
      dynamicWindowStt: settings.sttEngine === 'provider',
      uiaSetOfMark: true,
      multiMonitorFocusCrop: true,
      adaptiveScreenSettle: true,
      postActionVerification: true,
      speculativeEarlyStt: true,
      expandedFastRouter: true,
      streamingFirstAction: true,
      continuousAutopilot: true,
      voiceBargeIn: true,
      safetyGateV2: true,
      executionEpoch: true,
      persistentMemory: true,
      namedPipeIpc: Boolean(PIPE_PATH),
      mcpBridge: true,
      passiveWatch: true,
      realtimeDriverReady: typeof RealtimeSessionDriver === 'function',
    },
    provider: {
      configured: prov.configuredProvider,
      resolved: prov.resolvedProvider,
      ready: prov.ready,
      hasApiKey: prov.hasApiKey,
      maskedApiKey: maskApiKey(settings.openaiApiKey),
      hasCodexCli: prov.hasCodexCli,
      openaiBaseUrl: settings.openaiBaseUrl,
      openaiVisionModel: settings.openaiVisionModel,
      openaiSttModel: settings.openaiSttModel,
      codexCliModel: settings.codexCliModel,
      sttEngine: settings.sttEngine,
      sttLanguage: settings.sttEngine === 'phowhisper' ? 'vi' : settings.sttLanguage,
      providerSttLanguage: settings.sttLanguage,
      phoWhisper: settings.sttEngine === 'phowhisper' ? phoWhisper.status : null,
    },
    hotkeyEnabled: settings.hotkeyEnabled,
    hotkeyPreset: settings.hotkeyPreset,
    voiceMode: settings.voiceMode,
    voiceAutoEnter: settings.voiceAutoEnter,
    telemetry: {
      meter: serializeSessionMeterSnapshot(),
      metrics: ledgerWriter.getMetrics(),
      groundingCache: groundingCache.stats(),
    },
    stats: {
      executionEpoch: runtimeStats.executionEpoch,
      safetyBlocks: runtimeStats.safetyBlocks,
      totalCount: runtimeStats.totalCount,
      totalAudioSec: runtimeStats.totalAudioSec,
      speculativeHits: runtimeStats.speculativeHits,
      fastPathHits: runtimeStats.fastPathHits,
      earlyStreamActions: runtimeStats.earlyStreamActions,
      continuousSteps: runtimeStats.continuousSteps,
      lastItem: runtimeStats.lastItem,
      recentItems: runtimeStats.recentItems,
      sessionTurns: runtimeStats.sessionTurns,
    },
  };
}

function broadcastSseEvent(eventName, payload) {
  if (sseClients.size === 0) return;
  const serialized = JSON.stringify(payload);
  const msg = eventName ? `event: ${eventName}\ndata: ${serialized}\n\n` : `data: ${serialized}\n\n`;
  for (const res of sseClients) {
    if (res.destroyed || res.writableEnded) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastStatus() {
  if (sseClients.size === 0) return;
  broadcastSseEvent('', buildStatusPayload());
}

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

export function isLoopbackHost(hostHeader) {
  const h = String(hostHeader || '').trim();
  if (!h) return false;
  return LOOPBACK_HOST_RE.test(h);
}

export function isAllowedOrigin(originHeader) {
  const o = String(originHeader || '').trim();
  if (!o) return true;
  return LOOPBACK_ORIGIN_RE.test(o);
}

function verifyToken(req, urlObj = null, allowQueryToken = false) {
  const hdrTok = String(req.headers['x-skydive-token'] || '').trim();
  if (hdrTok.length > 0 && hdrTok === CONTROL_TOKEN) return true;
  if (allowQueryToken && urlObj) {
    const qTok = String(urlObj.searchParams.get('token') || '').trim();
    if (qTok.length > 0 && qTok === CONTROL_TOKEN) return true;
  }
  return false;
}

function registerInFlightController() {
  const controller = new AbortController();
  inFlightControllers.add(controller);
  const cleanup = () => {
    inFlightControllers.delete(controller);
  };
  return { controller, cleanup };
}

function combineAbortSignals(signals) {
  const valid = signals.filter(Boolean);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(valid);
  }
  const combined = new AbortController();
  for (const sig of valid) {
    if (sig.aborted) {
      combined.abort(sig.reason);
      return combined.signal;
    }
    sig.addEventListener('abort', () => combined.abort(sig.reason), { once: true });
  }
  return combined.signal;
}

function interruptSession(reason = 'user_interrupt', { terminate = false } = {}) {
  runtimeStats.executionEpoch += 1;
  runtimeStats.paused = !terminate;
  const hadConfirm = Boolean(runtimeStats.pendingConfirm);
  runtimeStats.pendingConfirm = null;

  let abortedCount = 0;
  for (const ctrl of inFlightControllers) {
    try {
      ctrl.abort(new Error(`interrupted:${reason}`));
      abortedCount += 1;
    } catch {}
  }
  inFlightControllers.clear();

  sessionMemory.recordEvent('interrupted', `epoch=${runtimeStats.executionEpoch} reason=${reason}`);
  ledgerWriter.append(
    {
      event: 'session_interrupt',
      reason,
      terminate: Boolean(terminate),
      executionEpoch: runtimeStats.executionEpoch,
      abortedCount,
      clearedPendingConfirm: hadConfirm,
    },
    'session'
  );

  broadcastSseEvent('interrupt', {
    executionEpoch: runtimeStats.executionEpoch,
    reason,
    terminate: Boolean(terminate),
    abortedCount,
    at: new Date().toISOString(),
  });
  broadcastStatus();

  return {
    ok: true,
    status: terminate ? 'terminated' : 'interrupted',
    executionEpoch: runtimeStats.executionEpoch,
    epoch: runtimeStats.executionEpoch,
    abortedCount,
    clearedPendingConfirm: hadConfirm,
    paused: runtimeStats.paused,
  };
}

async function readBodyBuffer(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const STT_VI_PROMPT =
  'Ra lệnh điều khiển máy tính Windows bằng tiếng Việt: mở Gmail, mở YouTube, Facebook, Zalo, Messenger, Discord, GitHub, ChatGPT, Google, Shopee, TikTok, Chrome, Edge, VS Code, Notepad, Terminal, Task Manager, File Explorer, bấm vào, cuộn xuống, cuộn lên, đóng tab, mở tab mới, tìm kiếm, soạn thư, phát bài đầu tiên, cho tao, giúp tao.';

function decodeBase64Header(val, maxB64 = 2400, maxOut = 420) {
  const b64 = String(val || '').trim();
  if (!b64 || b64.length > maxB64) return '';
  try {
    return Buffer.from(b64, 'base64')
      .toString('utf8')
      .replace(/[\u0000-\u001F\u007F]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, maxOut);
  } catch {
    return '';
  }
}

export function decodeWindowContextHeader(req) {
  return decodeBase64Header(req.headers['x-window-context-b64'], 2400, 420);
}

export function buildDynamicSttPrompt(lang = 'vi', windowContext = '') {
  const isVi = String(lang || 'vi').toLowerCase().startsWith('vi');
  const base = isVi
    ? STT_VI_PROMPT
    : 'Voice commands controlling a Windows desktop PC: open browser tabs, click UI buttons, search YouTube, Gmail, GitHub, VS Code, scroll, switch tabs.';
  if (!windowContext) return base;
  return isVi
    ? `${base} Các cửa sổ và tiêu đề đang hiển thị trên màn hình: ${windowContext}.`
    : `${base} Active windows and tabs currently on screen: ${windowContext}.`;
}

export function normalizeTranscriptText(rawText, lang = 'vi') {
  let text = String(rawText || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (
    lower.includes('ra lệnh điều khiển máy tính windows bằng tiếng việt') ||
    lower.includes('các cửa sổ và tiêu đề đang hiển thị trên màn hình') ||
    /^(?:hãy\s+subscribe|đăng\s+ký\s+kênh|cảm\s+ơn\s+các\s+bạn\s+đã\s+(?:xem|theo\s+dõi)|hẹn\s+gặp\s+lại\s+các\s+bạn|ghiền\s+mì\s+gõ|subtitles\s+by|amara\.org)/iu.test(text)
  ) {
    return '';
  }
  if (lang.toLowerCase().startsWith('vi')) {
    text = text
      .replace(/^(?:hello|hi|hey)\s*,\s*/iu, '')
      .replace(/\b(mở|vào|lên|vô|bật)\s*,\s+/giu, '$1 ')
      .replace(/(?:^|\s)(?:mọi\s+người\s+mang|mở\s+người\s+mang)(?=\s+(?:cho\s+tao|cháu\s+tao|giúp\s+tao|nha|nhé|đi))/giu, ' mở Gmail')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:cửa\s+mấy|cờ\s*mêu|gờ\s*mêu|gi\s*mêu|gờ\s*mail|gi\s*mail|g[\s\-]+mail|game\s+(?:cho\s+)?taylor|game\s+mail|mail)(?=\s|$|[\.,!\?])/giu, ' $1 Gmail')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:du\s*túp|diu\s*túp|iu\s*túp|y\s*túp|dư\s*túp)(?=\s|$|[\.,!\?])/giu, ' $1 YouTube')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:phây\s*búc|fây\s*búc|phây\s*bút)(?=\s|$|[\.,!\?])/giu, ' $1 Facebook')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:gít\s*hấp|gít\s*húp|git\s*hấp)(?=\s|$|[\.,!\?])/giu, ' $1 GitHub')
      .replace(/(?:^|\s)(mở|vào|lên|vô|bật)\s+(?:sốp\s*pi|shóp\s*pi|xốp\s*pi)(?=\s|$|[\.,!\?])/giu, ' $1 Shopee')
      .replace(/\b(?:theo\s+bao|cháu\s+tao)\s+(nha|nhé|đi)\b/giu, 'cho tao $1')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return text;
}

const CODEX_CHATGPT_ORIGIN = (process.env.SKYDIVE_CODEX_ORIGIN || 'https://chatgpt.com').replace(/\/+$/, '');

async function transcribeAudioBuffer(rawBuf, blobType, fileExt, windowContext = '', externalSignal = null) {
  if (settings.sttEngine === 'phowhisper') {
    // Local recognition never requires planner credentials or retries through a provider.
    return normalizeTranscriptText(await phoWhisper.transcribe(rawBuf, externalSignal), 'vi');
  }
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`. Hãy mở Control Panel (:' + PORT + ') để cấu hình.');
  }
  const lang = settings.sttLanguage || 'vi';
  const promptHint = buildDynamicSttPrompt(lang, windowContext);
  const reqSignal = combineAbortSignals([externalSignal, AbortSignal.timeout(25_000)]);

  if (prov.resolvedProvider === 'openai-api') {
    const base = settings.openaiBaseUrl.replace(/\/+$/, '');
    const modelsToTry = [settings.openaiSttModel || 'gpt-4o-mini-transcribe'];
    if (!modelsToTry.includes('whisper-1')) modelsToTry.push('whisper-1');

    let lastErr = '';
    for (const sttModel of modelsToTry) {
      const fd = new FormData();
      fd.append('file', new Blob([rawBuf], { type: blobType }), `voice.${fileExt}`);
      fd.append('model', sttModel);
      if (lang) fd.append('language', lang);
      if (promptHint) fd.append('prompt', promptHint);

      const resp = await fetch(`${base}/audio/transcriptions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.openaiApiKey}`,
          'Accept-Language': lang.startsWith('vi') ? 'vi-VN,vi;q=0.95,en-US;q=0.6' : 'en-US,en;q=0.9',
        },
        body: fd,
        signal: reqSignal,
      });
      const raw = await resp.text();
      if (resp.status === 200) {
        const j = JSON.parse(raw || '{}');
        return normalizeTranscriptText(j.text, lang);
      }
      lastErr = sanitizeErrorString(`STT HTTP ${resp.status}: ${raw.slice(0, 200)}`);
      if (resp.status !== 400 && resp.status !== 404) break;
    }
    throw new Error(lastErr || 'Lỗi gọi /audio/transcriptions');
  }

  const fd = new FormData();
  fd.append('file', new Blob([rawBuf], { type: blobType }), `voice.${fileExt}`);
  if (lang) fd.append('language', lang);
  if (promptHint) fd.append('prompt', promptHint);

  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/transcribe`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      'Accept-Language': lang.startsWith('vi') ? 'vi-VN,vi;q=0.95,en-US;q=0.6' : 'en-US,en;q=0.9',
      Originator: 'Codex Desktop',
      'User-Agent': `skydive-desktop-agent/${APP_VERSION}`,
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: fd,
    signal: reqSignal,
  });
  const raw = await resp.text();
  if (resp.status !== 200) {
    throw new Error(sanitizeErrorString(`Codex CLI Transcribe HTTP ${resp.status}: ${raw.slice(0, 200)}`));
  }
  const j = JSON.parse(raw || '{}');
  return normalizeTranscriptText(j.text, lang);
}

// Actions-first strict JSON Schema so streaming SSE yields executable actions[0] before reply finishes generating.
const AGENT_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['actions', 'done', 'finish_on_success', 'subgoals', 'reply'],
  properties: {
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'x', 'y', 'toX', 'toY', 'arg', 'num', 'query'],
        properties: {
          kind: {
            type: 'string',
            enum: [
              'click',
              'click_id',
              'right_click',
              'double_click',
              'move',
              'drag',
              'scroll',
              'type',
              'type_enter',
              'key',
              'open',
              'wait',
            ],
          },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          arg: { type: 'string' },
          num: { type: 'integer' },
          query: { type: 'string' },
        },
      },
    },
    done: { type: 'boolean' },
    finish_on_success: { type: 'boolean' },
    subgoals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'done'],
        properties: {
          title: { type: 'string' },
          done: { type: 'boolean' },
        },
      },
    },
    reply: { type: 'string' },
  },
};

const AGENT_SYSTEM_PROMPT =
  'Bạn là Skydive Desktop Computer-Use Agent thời gian thực trên Windows. Nhìn khung hình màn hình trực tiếp (kèm nhãn số Set-of-Mark [#ID] từ Win32 UIAutomation và ảnh phóng đại Focus Crop) để thao tác chính xác theo giọng nói của người dùng.\n' +
  '- BẮT BUỘC trả về DUY NHẤT một JSON object hợp lệ với ĐÚNG thứ tự trường `actions` ĐẦU TIÊN để hệ thống thực thi tức thì trên luồng stream:\n' +
  '  {"actions": [{"kind": string, "x": number, "y": number, "toX": number, "toY": number, "arg": string, "num": number, "query": string}], "done": boolean, "finish_on_success": boolean, "subgoals": [{"title": string, "done": boolean}], "reply": string}.\n' +
  '- Đặt `finish_on_success=true` khi đây là bước cuối cùng và nếu thao tác thành công sau kiểm chứng thì không cần gọi lại LLM thêm một lượt tóm tắt.\n' +
  '- Tọa độ chuẩn hóa: x từ 0 (trái) đến 1000 (phải), y từ 0 (trên) đến 1000 (dưới) trên màn hình đang chụp.\n' +
  '- Giới hạn khối thao tác: tối đa 3 action mỗi lượt thường (tối đa 6 trong Autopilot liên tục).\n' +
  '- ƯU TIÊN SỐ 1 — SET-OF-MARK UI AUTOMATION ([#ID]):\n' +
  '  + Khi phần tử cần bấm hoặc nhập chữ có mặt trong "Danh sách phần tử UIAutomation [#ID]", LUÔN ƯU TIÊN dùng `click_id` với `num = ID` (hoặc `type` / `type_enter` với `num = ID` của ô nhập) để bấm trúng 100% tâm pixel thật thay vì đoán tọa độ x, y.\n' +
  '  + Nếu không có `#ID` và cần grounder hỗ trợ tìm phần tử theo tên hiển thị, điền mô tả ngắn gọn vào `query` (để rỗng `""` khi đã có `#ID` hoặc tọa độ chính xác).\n' +
  '- Ý nghĩa các action (trường không dùng điền mặc định x=0, y=0, toX=0, toY=0, arg="", num=0, query=""):\n' +
  '  + click_id: bấm chuột trái chính xác vào tâm phần tử UIAutomation có mã `num` (ví dụ num=3 cho [#3]).\n' +
  '  + click / right_click / double_click / move: dùng tọa độ x, y (hoặc điền thêm num=ID nếu muốn nhắm thẳng vào [#ID]).\n' +
  '  + type / type_enter: dán chuỗi Unicode trong `arg` (type_enter tự nhấn Enter sau khi dán; nếu điền `num=ID` của ô Edit thì hệ thống tự click focus ô [#ID] trước khi dán).\n' +
  '  + drag: kéo chuột từ (x, y) tới (toX, toY).\n' +
  '  + scroll: đặt x, y tại vùng cuộn, num âm (như -6) để cuộn xuống dưới, num dương (như 6) để cuộn lên trên.\n' +
  '  + key: nhấn tổ hợp phím trong arg (ví dụ "ctrl+l", "ctrl+t", "ctrl+w", "enter", "esc", "space", "volume_up").\n' +
  '  + open: mở thẳng URL hoặc ứng dụng trong arg (ví dụ "https://www.youtube.com/", "https://mail.google.com/", "notepad.exe").\n' +
  '  + wait: chờ thêm num mili-giây.\n' +
  '- QUY TẮC AN TOÀN, CHỐNG LẶP & AUTOPILOT:\n' +
  '  + Khi nhận được biên nhận `applied_unverified` (retryable=false), TUYỆT ĐỐI KHÔNG tự động lặp lại hành động vừa rồi; hãy quan sát lại trạng thái mới hoặc hỏi người dùng.\n' +
  '  + Đọc kỹ phản hồi kiểm chứng sau thao tác trong Lịch sử để đổi sang `#ID` / tọa độ đúng ở bước kế, KHÔNG lặp lại y hệt tọa độ vừa trượt.\n' +
  '  + Khi đang ở CHẾ ĐỘ AUTOPILOT TỰ HÀNH LIÊN TỤC: giữ `done=false` giữa trận; khi chờ tải hoặc giao tranh xuất `wait(3200)` với `done=false`.\n' +
  '  + TUYỆT ĐỐI KHÔNG bấm "win+tab" hay "ctrl+alt+tab" trừ khi người dùng yêu cầu mở Task View.\n' +
  '  + Không dùng biểu tượng cảm xúc trong `reply`.';

export function extractCompletedActionsFromPartialJson(partialText) {
  if (typeof partialText !== 'string' || partialText.length < 12) return [];
  const keyMatch = /"actions"\s*:\s*\[/.exec(partialText);
  if (!keyMatch) return [];
  let i = keyMatch.index + keyMatch[0].length;
  const len = partialText.length;
  const out = [];

  while (i < len) {
    while (i < len && (partialText[i] === ' ' || partialText[i] === '\t' || partialText[i] === '\r' || partialText[i] === '\n' || partialText[i] === ',')) {
      i++;
    }
    if (i >= len || partialText[i] === ']') break;
    if (partialText[i] !== '{') break;

    const objStart = i;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let objEnd = -1;

    for (let j = objStart; j < len; j++) {
      const ch = partialText[j];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          objEnd = j + 1;
          break;
        }
      }
    }

    if (objEnd < 0) break;
    try {
      const parsedAct = JSON.parse(partialText.slice(objStart, objEnd));
      if (parsedAct && typeof parsedAct === 'object') out.push(parsedAct);
    } catch {
      break;
    }
    i = objEnd;
  }
  return out;
}

async function consumeSseLines(bodyStream, onDataPayload) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  for await (const chunk of bodyStream) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      onDataPayload(d);
    }
  }
  const rem = buffer.trim();
  if (rem.startsWith('data:')) {
    const d = rem.slice(5).trim();
    if (d && d !== '[DONE]') onDataPayload(d);
  }
}

async function runTextAsk(questionText, externalSignal = null) {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`.');
  }
  const sys = 'Trả lời trực diện, rõ ràng và súc tích bằng tiếng Việt cho câu hỏi giọng nói của người dùng (không dùng biểu tượng cảm xúc).';
  const reqSignal = combineAbortSignals([externalSignal, AbortSignal.timeout(40_000)]);

  if (prov.resolvedProvider === 'openai-api') {
    const base = settings.openaiBaseUrl.replace(/\/+$/, '');
    const resp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: settings.openaiVisionModel || 'gpt-4.1-mini',
        temperature: 0.2,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: questionText },
        ],
      }),
      signal: reqSignal,
    });
    const raw = await resp.text();
    if (resp.status !== 200) throw new Error(sanitizeErrorString(`API HTTP ${resp.status}: ${raw.slice(0, 200)}`));
    const j = JSON.parse(raw);
    if (j?.usage) {
      sessionMeter.recordUsage({
        provider: 'openai-api',
        model: settings.openaiVisionModel || 'gpt-4.1-mini',
        inputTokens: j.usage.prompt_tokens || 0,
        cachedInputTokens: j.usage.prompt_tokens_details?.cached_tokens || 0,
        outputTokens: j.usage.completion_tokens || 0,
      });
    }
    return String(j?.choices?.[0]?.message?.content || '').trim() || null;
  }

  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/codex/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      Originator: 'Codex Desktop',
      'User-Agent': `skydive-desktop-agent/${APP_VERSION}`,
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: JSON.stringify({
      model: settings.codexCliModel || 'gpt-5-codex',
      instructions: sys,
      stream: true,
      store: false,
      input: [{ role: 'user', content: [{ type: 'input_text', text: questionText }] }],
    }),
    signal: reqSignal,
  });
  if (resp.status !== 200) {
    const errRaw = await resp.text();
    throw new Error(sanitizeErrorString(`Codex CLI HTTP ${resp.status}: ${errRaw.slice(0, 200)}`));
  }
  let acc = '';
  let doneText = null;
  await consumeSseLines(resp.body, d => {
    try {
      const ev = JSON.parse(d);
      if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') acc += ev.delta;
      else if (ev?.type === 'response.output_text.done' && typeof ev.text === 'string') doneText = ev.text;
    } catch {}
  });
  sessionMeter.recordUsage({ provider: 'codex-cli', model: settings.codexCliModel || 'gpt-5-codex' });
  return String(doneText ?? acc).trim();
}

function isOfficialOpenAiBaseUrl(baseUrl) {
  return /^https:\/\/api\.openai\.com(?:\/|$)/i.test(String(baseUrl || '').trim());
}

async function callVisionPlannerStream({
  frames,
  focusCrop,
  focusCropLabel,
  systemPart0,
  systemPart1,
  priorMessages = [],
  userPromptText,
  epochId = 1,
  onPartialText,
  signal = null,
}) {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`. Hãy mở http://127.0.0.1:' + PORT + '/ để cài đặt.');
  }

  const reqSignal = combineAbortSignals([signal, AbortSignal.timeout(45_000)]);
  const prunedHistory = Array.isArray(priorMessages) && priorMessages.length > 0
    ? pruneTurnImages(priorMessages).filter(m => m && typeof m === 'object' && m.role && m.content)
    : [];

  if (prov.resolvedProvider === 'openai-api') {
    const base = settings.openaiBaseUrl.replace(/\/+$/, '');
    const model = settings.openaiVisionModel || 'gpt-4.1-mini';
    const isOfficial = isOfficialOpenAiBaseUrl(base);
    const cacheHints = buildProviderCacheHints(isOfficial ? 'openai-api' : 'openai-compat', INSTANCE_ID, epochId);

    const content = [];
    if (frames.length === 2) {
      content.push({ type: 'text', text: '[Khung hình màn hình trước đó để nhận diện chuyển động]:' });
      content.push({ type: 'image_url', image_url: { url: frames[0], detail: 'low' } });
      content.push({ type: 'text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
      content.push({ type: 'image_url', image_url: { url: frames[1], detail: 'high' } });
    } else if (frames.length === 1) {
      content.push({ type: 'text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
      content.push({ type: 'image_url', image_url: { url: frames[0], detail: 'high' } });
    }
    if (focusCrop) {
      content.push({ type: 'text', text: `[Ảnh phóng đại sắc nét 1:1 vùng trọng tâm (${focusCropLabel || 'Cửa sổ đang active'})]:` });
      content.push({ type: 'image_url', image_url: { url: focusCrop, detail: 'high' } });
    }
    content.push({ type: 'text', text: userPromptText });

    const messages = [{ role: 'system', content: systemPart0 || AGENT_SYSTEM_PROMPT }];
    if (systemPart1) {
      messages.push({ role: 'system', content: systemPart1 });
    }
    for (const hm of prunedHistory) {
      messages.push({ role: hm.role === 'assistant' ? 'assistant' : 'user', content: hm.content });
    }
    messages.push({ role: 'user', content });

    const buildBody = (useStrictSchema, includeStreamOpts) => {
      const payload = {
        model,
        temperature: 0.1,
        stream: true,
        response_format: useStrictSchema
          ? {
              type: 'json_schema',
              json_schema: {
                name: 'skydive_agent_plan',
                strict: true,
                schema: AGENT_PLAN_SCHEMA,
              },
            }
          : { type: 'json_object' },
        messages,
      };
      if (includeStreamOpts) {
        payload.stream_options = { include_usage: true };
      }
      if (cacheHints.prompt_cache_key) {
        payload.prompt_cache_key = cacheHints.prompt_cache_key;
      }
      if (cacheHints.chat_template_kwargs) {
        payload.chat_template_kwargs = cacheHints.chat_template_kwargs;
      }
      return payload;
    };

    const doFetch = (useStrictSchema, includeStreamOpts) =>
      fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          Authorization: `Bearer ${settings.openaiApiKey}`,
        },
        body: JSON.stringify(buildBody(useStrictSchema, includeStreamOpts)),
        signal: reqSignal,
      });

    let resp = await doFetch(true, true);
    if (resp.status === 400 || resp.status === 422) {
      // Fallback from strict json_schema (or stream_options) to json_object
      try { await resp.text(); } catch {}
      resp = await doFetch(false, false);
    }

    if (resp.status !== 200) {
      const errRaw = await resp.text();
      throw new Error(sanitizeErrorString(`Vision API HTTP ${resp.status}: ${errRaw.slice(0, 220)}`));
    }

    let usage = null;
    const ct = String(resp.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('event-stream')) {
      const rawJson = await resp.text();
      const parsed = JSON.parse(rawJson);
      usage = parsed?.usage || null;
      const full = String(parsed?.choices?.[0]?.message?.content || '').trim();
      if (full && onPartialText) onPartialText(full);
      return { text: full, usage, provider: 'openai-api', model };
    }

    let acc = '';
    await consumeSseLines(resp.body, d => {
      try {
        const chunk = JSON.parse(d);
        if (chunk?.usage) usage = chunk.usage;
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          acc += delta;
          if (onPartialText) onPartialText(acc);
        }
      } catch {}
    });
    return { text: acc.trim(), usage, provider: 'openai-api', model };
  }

  const model = settings.codexCliModel || 'gpt-5-codex';
  const cacheHints = buildProviderCacheHints('codex-cli', INSTANCE_ID, epochId);
  const userContent = [];
  if (frames.length === 2) {
    userContent.push({ type: 'input_text', text: '[Khung hình màn hình trước đó để nhận diện chuyển động]:' });
    userContent.push({ type: 'input_image', image_url: frames[0], detail: 'low' });
    userContent.push({ type: 'input_text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
    userContent.push({ type: 'input_image', image_url: frames[1], detail: 'high' });
  } else if (frames.length === 1) {
    userContent.push({ type: 'input_text', text: '[Khung hình trực tiếp hiện tại (có gắn nhãn vàng [#ID] UIAutomation và tâm đỏ vị trí chuột)]:' });
    userContent.push({ type: 'input_image', image_url: frames[0], detail: 'high' });
  }
  if (focusCrop) {
    userContent.push({ type: 'input_text', text: `[Ảnh phóng đại sắc nét 1:1 vùng trọng tâm (${focusCropLabel || 'Cửa sổ đang active'})]:` });
    userContent.push({ type: 'input_image', image_url: focusCrop, detail: 'high' });
  }
  userContent.push({ type: 'input_text', text: (systemPart1 ? `${systemPart1}\n\n` : '') + userPromptText });

  const inputItems = [];
  for (const hm of prunedHistory) {
    const txt = typeof hm.content === 'string' ? hm.content : JSON.stringify(hm.content);
    inputItems.push({
      role: hm.role === 'assistant' ? 'assistant' : 'user',
      content: [{ type: hm.role === 'assistant' ? 'output_text' : 'input_text', text: txt }],
    });
  }
  inputItems.push({ role: 'user', content: userContent });

  const reqPayload = {
    model,
    instructions: systemPart0 || AGENT_SYSTEM_PROMPT,
    stream: true,
    store: false,
    text: {
      format: {
        type: 'json_schema',
        name: 'skydive_agent_plan',
        strict: true,
        schema: AGENT_PLAN_SCHEMA,
      },
    },
    input: inputItems,
  };
  if (cacheHints.prompt_cache_key) {
    reqPayload.prompt_cache_key = cacheHints.prompt_cache_key;
  }

  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/codex/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      Originator: 'Codex Desktop',
      'User-Agent': `skydive-desktop-agent/${APP_VERSION}`,
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: JSON.stringify(reqPayload),
    signal: reqSignal,
  });

  if (resp.status !== 200) {
    const errRaw = await resp.text();
    throw new Error(sanitizeErrorString(`Codex CLI Agent HTTP ${resp.status}: ${errRaw.slice(0, 220)}`));
  }

  let acc = '';
  let doneText = null;
  let usage = null;
  await consumeSseLines(resp.body, d => {
    try {
      const ev = JSON.parse(d);
      if (ev?.response?.usage) usage = ev.response.usage;
      if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
        acc += ev.delta;
        if (onPartialText) onPartialText(acc);
      } else if (ev?.type === 'response.output_text.done' && typeof ev.text === 'string') {
        doneText = ev.text;
        if (onPartialText) onPartialText(doneText);
      }
    } catch {}
  });
  return { text: String(doneText ?? acc).trim(), usage, provider: 'codex-cli', model };
}

function recordSessionTurn(userText, replyStr, actList) {
  const nowMs = Date.now();
  runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => t && nowMs - (t.atMs || 0) <= 20 * 60_000).slice(-8);
  const actSum = Array.isArray(actList) && actList.length > 0
    ? actList.map(a => `${a.kind}(${a.kind === 'click_id' ? `#${a.num}` : (a.arg || `${a.x},${a.y}`)})`).join(', ')
    : 'none';
  const prev = runtimeStats.sessionTurns.at(-1);
  if (prev && prev.userText === userText && nowMs - prev.atMs < 12_000) {
    prev.reply = replyStr || prev.reply;
    if (actSum !== 'none') {
      prev.actionsSummary = prev.actionsSummary && prev.actionsSummary !== 'none'
        ? `${prev.actionsSummary} -> ${actSum}`
        : actSum;
    }
    prev.atMs = nowMs;
  } else {
    runtimeStats.sessionTurns.push({
      atMs: nowMs,
      at: new Date(nowMs).toISOString(),
      userText,
      reply: replyStr,
      actionsSummary: actSum,
    });
    if (runtimeStats.sessionTurns.length > 8) runtimeStats.sessionTurns.shift();
  }
}

const DIRECT_TARGETS = {
  youtube: ['https://www.youtube.com/', 'YouTube'],
  gmail: ['https://mail.google.com/', 'Gmail'],
  email: ['https://mail.google.com/', 'Gmail'],
  mail: ['https://mail.google.com/', 'Gmail'],
  google: ['https://www.google.com/', 'Google'],
  facebook: ['https://www.facebook.com/', 'Facebook'],
  zalo: ['https://chat.zalo.me/', 'Zalo'],
  messenger: ['https://www.messenger.com/', 'Messenger'],
  github: ['https://github.com/', 'GitHub'],
  chatgpt: ['https://chatgpt.com/', 'ChatGPT'],
  tiktok: ['https://www.tiktok.com/', 'TikTok'],
  discord: ['https://discord.com/app', 'Discord'],
  netflix: ['https://www.netflix.com/', 'Netflix'],
  spotify: ['https://open.spotify.com/', 'Spotify'],
  shopee: ['https://shopee.vn/', 'Shopee'],
  drive: ['https://drive.google.com/', 'Google Drive'],
  'google drive': ['https://drive.google.com/', 'Google Drive'],
  maps: ['https://www.google.com/maps', 'Google Maps'],
  'google maps': ['https://www.google.com/maps', 'Google Maps'],
  'bản đồ': ['https://www.google.com/maps', 'Google Maps'],
  translate: ['https://translate.google.com/', 'Google Dịch'],
  'google dịch': ['https://translate.google.com/', 'Google Dịch'],
  notepad: ['notepad.exe', 'Notepad'],
  calculator: ['calc.exe', 'Calculator'],
  'máy tính': ['calc.exe', 'Calculator'],
  explorer: ['explorer.exe', 'File Explorer'],
  'file explorer': ['explorer.exe', 'File Explorer'],
  'this pc': ['explorer.exe', 'File Explorer'],
  vscode: ['code', 'VS Code'],
  'vs code': ['code', 'VS Code'],
  'visual studio code': ['code', 'VS Code'],
  cmd: ['cmd.exe', 'Command Prompt'],
  'command prompt': ['cmd.exe', 'Command Prompt'],
  powershell: ['powershell.exe', 'PowerShell'],
  terminal: ['wt.exe', 'Windows Terminal'],
  'task manager': ['taskmgr.exe', 'Task Manager'],
  'quản lý tác vụ': ['taskmgr.exe', 'Task Manager'],
  settings: ['ms-settings:', 'Windows Settings'],
  'cài đặt': ['ms-settings:', 'Windows Settings'],
  paint: ['mspaint.exe', 'Paint'],
};

const SEARCH_URL_BUILDERS = {
  youtube: [q => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, 'YouTube'],
  google: [q => `https://www.google.com/search?q=${encodeURIComponent(q)}`, 'Google'],
  github: [q => `https://github.com/search?q=${encodeURIComponent(q)}`, 'GitHub'],
  facebook: [q => `https://www.facebook.com/search/top/?q=${encodeURIComponent(q)}`, 'Facebook'],
  tiktok: [q => `https://www.tiktok.com/search?q=${encodeURIComponent(q)}`, 'TikTok'],
  shopee: [q => `https://shopee.vn/search?keyword=${encodeURIComponent(q)}`, 'Shopee'],
  maps: [q => `https://www.google.com/maps/search/${encodeURIComponent(q)}`, 'Google Maps'],
  'google maps': [q => `https://www.google.com/maps/search/${encodeURIComponent(q)}`, 'Google Maps'],
};

function makeAction(kind, { x = 0, y = 0, toX = 0, toY = 0, arg = '', num = 0, query = '' } = {}) {
  return { kind, x, y, toX, toY, arg, num, query };
}

export function isStopAutopilotCommand(rawText) {
  const t = String(rawText || '').trim();
  if (!t || /\bnhạc\b/iu.test(t)) return false;
  return /^(?:(?:alo|ê|ok|oke|rồi|thôi)\s*,?\s*)*(?:dừng(?:\s+lại)?|ngừng(?:\s+lại|\s+chơi|\s+thao\s+tác)?|thôi(?:\s+đi|\s+nha|\s+nhé|\s+khỏi|\s+nghỉ|\s+dừng|\s+đừng\s+(?:chơi|làm|bấm)\s+nữa)?|nghỉ(?:\s+đi|\s+nha|\s+tay|\s+chơi)?|đừng\s+(?:chơi|bấm|làm)\s+nữa|tắt\s+auto(?:pilot)?|tắt\s+chế\s+độ\s+liên\s+tục|đủ\s+rồi|stop(?:\s+playing|\s+now|\s+autopilot)?|pause|cancel|abort)(?:\s+(?:đi|nha|nhé|cho\s+tao|liền|ngay))?[\s.,!?]*$/iu.test(t);
}

export function detectContinuousAgentIntent(rawText) {
  const t = String(rawText || '').trim();
  if (!t || isStopAutopilotCommand(t)) return false;
  return /\b(?:chơi\s+(?:game|tiếp|liên\s+tục|đi|luôn|hết\s+trận|cho\s+tao|giúp\s+tao|tft|đấu\s+trường)|tự\s+(?:chơi|đánh|thao\s+tác|chạy|hoạt\s+động)|đánh\s+(?:tiếp|hết\s+trận|trận\s+này)|leo\s+rank|top\s*[1234]|đừng\s+afk|\bafk\b|liên\s+tục|treo\s+máy|canh\s+(?:màn\s+hình|trận|game|cho\s+tới)|theo\s+dõi\s+liên\s+tục|(?:làm|chạy|chơi|bấm|canh)\s+cho\s+(?:tới|đến)\s+khi|đừng\s+(?:dừng|nghỉ|ngừng)|autopilot|auto[\s-]*play|keep\s+(?:playing|going|running)|play\s+(?:the\s+game|continuously))\b/iu.test(t);
}

export function tryInstantFastPath(goal, { activeWindowClass = '', activeWindowTitle = '' } = {}) {
  if (isStopAutopilotCommand(goal)) {
    return {
      done: true,
      finishOnSuccess: true,
      stopAutopilot: true,
      continuous: false,
      reply: 'Đã dừng chế độ tự hành liên tục theo lệnh của bạn.',
      subgoals: [],
      actions: [],
    };
  }
  if (detectContinuousAgentIntent(goal)) return null;
  const cleanGoal = String(goal || '')
    .replace(/^[\s,\.\!\?\-]+|[\s,\.\!\?\-]+$/g, '')
    .replace(/^(?:alo|ê|ơi|này|ok|oke|rồi\s+ok|rồi\s+oke|rồi|hãy|làm\s+ơn|ý\s+là|mày(?:\s+ơi)?|giúp\s+tao|cho\s+tao|please)\s*,?\s*/iu, '')
    .replace(/\b(mở|lên|vào|vô|bật|open)\s*,\s*/giu, '$1 ')
    .replace(/\s+(?:cho\s+tao|giúp\s+tao|giùm\s+tao|dùm\s+tao|cho\s+mình|nha|nhé|đi|với|coi|liền|ngay|now|please)$/iu, '')
    .trim();

  if (!cleanGoal) return null;
  if (/(?:chưa|sao\s+không|đâu\s+rồi|nãy\s+giờ|là\s+gì|như\s+thế\s+nào)\s*$/iu.test(cleanGoal)) return null;

  // 1. Multi-platform search
  const mSearchFirst = cleanGoal.match(
    /^(?:mày\s+)?(?:mở|lên|vào|vô|bật|open)\s+(youtube|google\s+maps|google|github|facebook|tiktok|shopee|maps)(?:\s+rồi|\s+xong)?\s+(?:tìm(?:\s+kiếm)?|search|kiếm|tra|nghe|xem|for)\s+(.+)$/iu
  );
  const mSearchOn = !mSearchFirst && cleanGoal.match(
    /^(?:tìm(?:\s+kiếm)?|search|kiếm|tra)\s+(.+?)\s+(?:trên|ở|trong|on|in)\s+(youtube|google\s+maps|google|github|facebook|tiktok|shopee|maps)$/iu
  );

  if (mSearchFirst || mSearchOn) {
    const rawPlatform = (mSearchFirst ? mSearchFirst[1] : mSearchOn[2]).toLowerCase().replace(/\s+/g, ' ');
    let rawQuery = (mSearchFirst ? mSearchFirst[2] : mSearchOn[1]).trim();
    const builderEntry = SEARCH_URL_BUILDERS[rawPlatform];
    if (builderEntry && rawQuery.length >= 1) {
      let followUpTask = '';
      const followMatch = rawQuery.match(/^(.+?)\s+(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then)\s+((?:bấm|click|nhấn|chọn|mở|phát| bật|xem|đọc)\b.+)$/iu);
      if (followMatch && followMatch[1].trim().length >= 1) {
        rawQuery = followMatch[1].trim();
        followUpTask = followMatch[2].trim();
      }
      rawQuery = rawQuery.replace(/\s+(?:cho\s+tao|giúp\s+tao|nha|nhé|đi)$/iu, '').trim();
      if (rawQuery.length >= 1) {
        const targetUrl = builderEntry[0](rawQuery);
        const label = builderEntry[1];
        if (followUpTask) {
          return {
            done: false,
            finishOnSuccess: false,
            reply: `Đang mở ${label} tìm "${rawQuery}", sau đó sẽ tiếp tục: ${followUpTask}.`,
            subgoals: [
              { title: `Mở ${label} tìm "${rawQuery}"`, done: true },
              { title: followUpTask, done: false },
            ],
            actions: [makeAction('open', { arg: targetUrl })],
          };
        }
        return {
          done: true,
          finishOnSuccess: true,
          reply: `Đã mở ${label} tìm "${rawQuery}".`,
          subgoals: [{ title: `Mở ${label} tìm "${rawQuery}"`, done: true }],
          actions: [makeAction('open', { arg: targetUrl })],
        };
      }
    }
  }

  if (/(?:^|\s)(?:sau\s+đó|xong\s+rồi|tiếp\s+theo|\brồi\b|then)(?:\s|$)/iu.test(cleanGoal)) {
    const mCompoundOpen = cleanGoal.match(
      /^(?:mở|lên|vào|vô|bật|open)\s+(youtube|gmail|email|mail|google\s+drive|google\s+maps|google\s+dịch|google|facebook|zalo|messenger|github|chatgpt|tiktok|discord|netflix|spotify|shopee|notepad|calculator|máy\s+tính|file\s+explorer|explorer|vs\s*code|vscode|terminal|task\s+manager|settings|cài\s+đặt)\s+(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then)\s+(.+)$/iu
    );
    if (mCompoundOpen) {
      const k = mCompoundOpen[1].toLowerCase().replace(/\s+/g, ' ');
      const hit = DIRECT_TARGETS[k === 'vscode' ? 'vscode' : k];
      const remTask = mCompoundOpen[2].trim();
      if (hit && remTask.length >= 2) {
        return {
          done: false,
          finishOnSuccess: false,
          reply: `Đang mở ${hit[1]}, chờ giao diện tải xong sẽ thực hiện: ${remTask}.`,
          subgoals: [
            { title: `Mở ${hit[1]}`, done: true },
            { title: remTask, done: false },
          ],
          actions: [makeAction('open', { arg: hit[0] })],
        };
      }
    }
    return null;
  }

  // 2. Direct single-step Web / Desktop App open
  const targetKeysPattern = Object.keys(DIRECT_TARGETS)
    .sort((a, b) => b.length - a.length)
    .map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('|');
  const reDirect = new RegExp(
    `^(?:(?:ý\\s+là\\s+)?(?:mày\\s+)?(?:mở|lên|vào|vô|bật|khởi\\s+động|chạy|open|launch)(?:\\s+lại)?(?:\\s+trang|\\s+web|\\s+ứng\\s+dụng|\\s+app|\\s+phần\\s+mềm)?\\s+)?(${targetKeysPattern})(?:\\s+lên)?$`,
    'iu'
  );
  const mDirect = cleanGoal.match(reDirect);
  if (mDirect) {
    const key = mDirect[1].toLowerCase().replace(/\s+/g, ' ');
    const hit = DIRECT_TARGETS[key];
    if (hit) {
      return {
        done: true,
        finishOnSuccess: true,
        reply: `Đã mở ${hit[1]} lên trước màn hình cho bạn.`,
        subgoals: [{ title: `Mở ${hit[1]}`, done: true }],
        actions: [makeAction('open', { arg: hit[0] })],
      };
    }
  }

  // 3. Browser Tabs & Navigation (Electron-guarded via isBrowserWindow)
  const lower = cleanGoal.toLowerCase();
  const hasWindowInfo = Boolean(String(activeWindowClass || '').trim() || String(activeWindowTitle || '').trim());
  const browserAllowed = !hasWindowInfo || isBrowserWindow(activeWindowClass, activeWindowTitle);

  if (browserAllowed) {
    if (/^(?:mở\s+tab\s+mới|tab\s+mới|new\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã mở tab mới.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+t' })] };
    }
    if (/^(?:đóng\s+tab(?:\s+này|\s+hiện\s+tại)?|tắt\s+tab(?:\s+này|\s+hiện\s+tại)?|close\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã đóng tab hiện tại.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+w' })] };
    }
    if (/^(?:mở\s+lại\s+tab(?:\s+vừa\s+đóng|\s+cũ)?|khôi\s+phục\s+tab|reopen\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã khôi phục tab vừa đóng.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+shift+t' })] };
    }
    if (/^(?:chuyển\s+(?:sang\s+)?tab\s+(?:tiếp(?:\s+theo)?|kế(?:\s+tiếp)?|sau)|tab\s+(?:tiếp(?:\s+theo)?|kế(?:\s+tiếp)?)|next\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã chuyển sang tab kế tiếp.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+tab' })] };
    }
    if (/^(?:chuyển\s+(?:về\s+|lại\s+)?tab\s+trước(?:\s+đó)?|tab\s+trước(?:\s+đó)?|previous\s+tab|prev\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã quay về tab trước.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+shift+tab' })] };
    }
    if (/^(?:tải\s+lại(?:\s+trang)?|làm\s+mới(?:\s+trang)?|refresh(?:\s+page)?|reload(?:\s+page)?|nhấn\s+f5|bấm\s+f5)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã tải lại trang.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+r' })] };
    }
    if (/^(?:quay\s+lại\s+trang\s+trước|lùi\s+trang|go\s+back|navigate\s+back)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã quay lại trang trước.', subgoals: [], actions: [makeAction('key', { arg: 'alt+left' })] };
    }
    if (/^(?:tiến\s+tới\s+trang\s+sau|trang\s+tiếp|go\s+forward)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã tiến tới trang sau.', subgoals: [], actions: [makeAction('key', { arg: 'alt+right' })] };
    }
  }

  if (/^(?:bật\s+toàn\s+màn\s+hình|toàn\s+màn\s+hình|thoát\s+toàn\s+màn\s+hình|fullscreen|full\s+screen)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển chế độ toàn màn hình.', subgoals: [], actions: [makeAction('key', { arg: 'f11' })] };
  }

  // Scrolling
  if (/^(?:cuộn\s+xuống|kéo\s+xuống|lăn\s+xuống|scroll\s+down)(?:\s+(?:dưới|nữa|tiếp))?$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn xuống.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: -7 })] };
  }
  if (/^(?:cuộn\s+xuống\s+(?:nhiều|sâu|mạnh)|kéo\s+xuống\s+(?:nhiều|sâu|mạnh))$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn xuống sâu.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: -15 })] };
  }
  if (/^(?:cuộn\s+lên|kéo\s+lên|lăn\s+lên|scroll\s+up)(?:\s+(?:trên|nữa|tiếp))?$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn lên.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: 7 })] };
  }
  if (/^(?:cuộn\s+lên\s+(?:nhiều|mạnh)|kéo\s+lên\s+(?:nhiều|mạnh))$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn lên nhiều.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: 15 })] };
  }
  if (/^(?:lên\s+đầu\s+trang|cuộn\s+lên\s+đầu(?:\s+trang)?|về\s+đầu\s+trang|scroll\s+to\s+top)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã lên đầu trang.', subgoals: [], actions: [makeAction('key', { arg: 'home' })] };
  }
  if (/^(?:xuống\s+cuối\s+trang|cuộn\s+xuống\s+cuối(?:\s+trang)?|về\s+cuối\s+trang|scroll\s+to\s+bottom)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã xuống cuối trang.', subgoals: [], actions: [makeAction('key', { arg: 'end' })] };
  }

  // Window & Desktop management
  if (/^(?:thu\s+nhỏ\s+cửa\s+sổ|ẩn\s+cửa\s+sổ\s+này|minimize(?:\s+window)?)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã thu nhỏ cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'win+down' })] };
  }
  if (/^(?:phóng\s+to\s+cửa\s+sổ|cực\s+đại\s+cửa\s+sổ|maximize(?:\s+window)?)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã phóng to cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'win+up' })] };
  }
  if (/^(?:ra\s+màn\s+hình\s+chính|về\s+màn\s+hình\s+chính|ẩn\s+hết\s+cửa\s+sổ|hiện\s+desktop|show\s+desktop)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã hiển thị màn hình Desktop.', subgoals: [], actions: [makeAction('key', { arg: 'win+d' })] };
  }
  if (/^(?:chuyển\s+cửa\s+sổ|đổi\s+cửa\s+sổ|switch\s+window)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'alt+tab' })] };
  }
  if (/^(?:chụp\s+màn\s+hình|chụp\s+ảnh\s+màn\s+hình|take\s+screenshot|screenshot)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã mở công cụ chụp màn hình Windows.', subgoals: [], actions: [makeAction('key', { arg: 'win+shift+s' })] };
  }

  // Media & Volume
  if (/^(?:tăng\s+âm\s+lượng|to\s+tiếng\s+lên|tăng\s+tiếng|volume\s+up)$/iu.test(lower)) {
    return {
      done: true,
      finishOnSuccess: true,
      reply: 'Đã tăng âm lượng.',
      subgoals: [],
      actions: [makeAction('key', { arg: 'volume_up' }), makeAction('key', { arg: 'volume_up' }), makeAction('key', { arg: 'volume_up' })],
    };
  }
  if (/^(?:giảm\s+âm\s+lượng|nhỏ\s+tiếng\s+xuống|giảm\s+tiếng|volume\s+down)$/iu.test(lower)) {
    return {
      done: true,
      finishOnSuccess: true,
      reply: 'Đã giảm âm lượng.',
      subgoals: [],
      actions: [makeAction('key', { arg: 'volume_down' }), makeAction('key', { arg: 'volume_down' }), makeAction('key', { arg: 'volume_down' })],
    };
  }
  if (/^(?:tắt\s+tiếng|bật\s+tiếng|ắt\s+âm|mute|unmute)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển trạng thái tắt/bật tiếng.', subgoals: [], actions: [makeAction('key', { arg: 'volume_mute' })] };
  }
  if (/^(?:tạm\s+dừng\s+nhạc|tiếp\s+tục\s+phát(?:\s+nhạc)?|dừng\s+nhạc|phát\s+nhạc|play\s+pause)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã bấm Play/Pause đa phương tiện.', subgoals: [], actions: [makeAction('key', { arg: 'media_play_pause' })] };
  }
  if (/^(?:bài\s+tiếp\s+theo|qua\s+bài(?:\s+mới)?|next\s+track|next\s+song)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển sang bài tiếp theo.', subgoals: [], actions: [makeAction('key', { arg: 'media_next' })] };
  }
  if (/^(?:bài\s+trước(?:\s+đó)?|lùi\s+bài|previous\s+track|previous\s+song)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã quay lại bài trước.', subgoals: [], actions: [makeAction('key', { arg: 'media_prev' })] };
  }

  // Clipboard & Quick Keys
  if (/^(?:sao\s+chép|copy(?:\s+nó)?)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã sao chép (Ctrl+C).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+c' })] };
  }
  if (/^(?:dán(?:\s+ra|\s+vào)?|paste)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã dán (Ctrl+V).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+v' })] };
  }
  if (/^(?:hoàn\s+tác|quay\s+lại\s+bước\s+trước|undo)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã hoàn tác (Ctrl+Z).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+z' })] };
  }
  if (/^(?:chọn\s+tất\s+cả|bôi\s+đen\s+tất\s+cả|select\s+all)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chọn tất cả (Ctrl+A).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+a' })] };
  }
  if (/^(?:lưu\s+lại|lưu\s+file|save)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã lưu (Ctrl+S).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+s' })] };
  }
  if (/^(?:nhấn\s+enter|bấm\s+enter|gửi\s+đi)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã nhấn Enter.', subgoals: [], actions: [makeAction('key', { arg: 'enter' })] };
  }

  return null;
}

function normalizeRawAction(a, { isContinuous = false } = {}) {
  if (!a || typeof a !== 'object') return null;
  const k = String(a.kind || '').trim().toLowerCase();
  if (!VALID_ACTION_KINDS.has(k)) return null;
  const argVal = String(a.arg ?? a.text ?? a.key ?? a.target ?? '').trim();
  const queryVal = String(a.query || '').trim();
  const labelVal = String(a.label || a.targetLabel || a.name || '').trim();
  let numVal = Math.trunc(Number(a.num ?? a.id ?? a.delta ?? a.duration_ms ?? a.durationMs ?? 0) || 0);
  if (k === 'wait') {
    numVal = isContinuous
      ? Math.max(500, Math.min(6000, numVal > 0 ? numVal : 3000))
      : Math.max(40, Math.min(2500, numVal > 0 ? numVal : 250));
  }
  const out = {
    kind: k,
    x: Number(a.x) || 0,
    y: Number(a.y) || 0,
    toX: Number(a.toX ?? a.x2) || 0,
    toY: Number(a.toY ?? a.y2) || 0,
    arg: argVal,
    num: numVal,
  };
  if (queryVal) out.query = queryVal;
  if (labelVal) out.label = labelVal;
  return out;
}

function buildItemSafetyContexts(actions, uiMarks = []) {
  const markMap = new Map();
  for (const m of uiMarks) {
    if (m && Number.isInteger(m.id)) markMap.set(m.id, m);
  }
  return actions.map(act => {
    const id = act?.num ?? act?.id;
    const mark = Number.isInteger(id) && id > 0 ? markMap.get(id) : null;
    if (!mark) return {};
    return {
      targetLabel: mark.name || '',
      elementName: mark.name || '',
    };
  });
}

function buildAntiLoopContext(hist, goal, { isContinuous = false, verificationNote = '' } = {}) {
  const prevClicks = [];
  const prevClickIds = new Set();
  const prevKeys = new Set();
  const prevOpens = new Set();
  const prevStepNoChange = /CHƯA thay đổi \(diff=0\)/i.test(verificationNote);
  const antiLoopHistSlice = isContinuous
    ? (prevStepNoChange ? hist.slice(-1) : [])
    : hist;
  const histText = antiLoopHistSlice.join(' | ');
  const allHistText = hist.join(' | ');
  for (const cm of histText.matchAll(/(?:double_click|right_click|click)\((\d+),(\d+)\)/gi)) {
    prevClicks.push([Number(cm[1]), Number(cm[2])]);
  }
  for (const im of histText.matchAll(/click_id\(#(\d+)/gi)) {
    prevClickIds.add(Number(im[1]));
  }
  if (!isContinuous) {
    for (const km of histText.matchAll(/key\(([^)]+)\)/gi)) {
      prevKeys.add(km[1].trim().toLowerCase());
    }
  }
  for (const om of allHistText.matchAll(/open\(([^)]+)\)/gi)) {
    prevOpens.add(om[1].trim().toLowerCase().replace(/\/+$/, ''));
  }

  const filterAction = a => {
    const normalized = normalizeRawAction(a, { isContinuous });
    if (!normalized) return { allowed: false, blocked: false };
    const k = normalized.kind;
    const argVal = normalized.arg;
    const numVal = normalized.num;

    if (k === 'key') {
      const kl = argVal.toLowerCase();
      if ((kl === 'win+tab' || kl === 'ctrl+alt+tab') && (hist.length > 0 || !/\b(?:task\s*view|cửa\s+sổ)\b/i.test(goal))) {
        return { allowed: false, blocked: true };
      }
      if (!isContinuous && prevKeys.has(kl) && kl !== 'enter' && kl !== 'tab' && kl !== 'backspace' && !kl.startsWith('volume_')) {
        return { allowed: false, blocked: true };
      }
    } else if (k === 'open') {
      const ol = argVal.toLowerCase().replace(/\/+$/, '');
      if (ol && prevOpens.has(ol)) {
        return { allowed: false, blocked: true };
      }
    } else if (k === 'click_id') {
      if (numVal <= 0) return { allowed: false, blocked: false };
      if (prevClickIds.has(numVal)) {
        return { allowed: false, blocked: true };
      }
    } else if (k === 'click' || k === 'double_click' || k === 'right_click') {
      const ax = normalized.x;
      const ay = normalized.y;
      const rad = isContinuous ? 16 : 24;
      if (numVal > 0 && prevClickIds.has(numVal)) {
        return { allowed: false, blocked: true };
      }
      if (numVal <= 0 && !normalized.query && prevClicks.some(([px, py]) => Math.hypot(ax - px, ay - py) <= rad)) {
        return { allowed: false, blocked: true };
      }
    }

    return { allowed: true, blocked: false, normalized };
  };

  return { filterAction };
}

function updateCachedObservation({
  frameDataUrl = '',
  focusCrop = '',
  sigHash64 = '',
  width = 1920,
  height = 1080,
  focus = null,
  marks = [],
  observationId = null,
} = {}) {
  const prev = runtimeStats.latestObservation;
  const sig = String(sigHash64 || '').trim();
  const sameSig = Boolean(prev && sig && prev.sigHash64 && prev.sigHash64 === sig);
  const obsId = observationId || (sameSig ? prev.observationId : `obs_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`);

  runtimeStats.latestObservation = {
    observationId: obsId,
    frameDataUrl: frameDataUrl || (sameSig ? prev.frameDataUrl : ''),
    focusCrop: focusCrop || (sameSig ? prev.focusCrop : ''),
    sigHash64: sig || (prev?.sigHash64 || ''),
    width: Number(width) || prev?.width || 1920,
    height: Number(height) || prev?.height || 1080,
    focus: focus || prev?.focus || null,
    marks: Array.isArray(marks) ? marks : (prev?.marks || []),
    atMs: Date.now(),
  };
  return runtimeStats.latestObservation;
}

function handleDesktopObserve(params = {}) {
  if (params.updateObservation === true || (typeof params.frameDataUrl === 'string' && params.frameDataUrl.startsWith('data:image/'))) {
    updateCachedObservation({
      frameDataUrl: params.frameDataUrl,
      focusCrop: params.focusCrop,
      sigHash64: params.sigHash64,
      width: params.width,
      height: params.height,
      focus: params.focus,
      marks: params.marks || params.uiMarks,
      observationId: params.observationId || params.observation_id || null,
    });
  }

  const obs = runtimeStats.latestObservation;
  const sinceId = typeof params.since_observation_id === 'string' && params.since_observation_id.trim()
    ? params.since_observation_id.trim()
    : null;

  if (!obs) {
    return {
      ok: true,
      status: 'empty',
      changed: false,
      observation_id: null,
      epoch: runtimeStats.executionEpoch,
      width: null,
      height: null,
      active_window: null,
      uia_marks: [],
    };
  }

  if (sinceId && obs.observationId === sinceId) {
    const avoidedBytes = Buffer.byteLength(obs.frameDataUrl || '', 'utf8');
    ledgerWriter.recordMetric({
      event: 'observe_dedup_unchanged',
      frames_skipped: 1,
      bytes_avoided: avoidedBytes,
    });
    return {
      ok: true,
      status: 'unchanged',
      changed: false,
      observation_id: obs.observationId,
    };
  }

  const includeImage = params.include_image !== false;
  const includeUia = params.include_uia !== false;
  let outImage = '';
  if (includeImage && obs.frameDataUrl) {
    const capped = capRealtimeJpegBase64(obs.frameDataUrl);
    outImage = capped.ok ? capped.dataUrl : obs.frameDataUrl;
  }

  return {
    ok: true,
    status: 'ok',
    changed: true,
    observation_id: obs.observationId,
    epoch: runtimeStats.executionEpoch,
    width: obs.width,
    height: obs.height,
    sig_hash64: obs.sigHash64 || null,
    active_window: obs.focus || null,
    uia_marks: includeUia ? obs.marks : undefined,
    ...(includeImage && outImage ? { imageDataUrl: outImage } : {}),
  };
}

async function resolveActionQueryWithGrounder(action, { frameDataUrl, width, height, uiMarks }) {
  if (!action || typeof action.query !== 'string' || !action.query.trim()) {
    return action;
  }
  const needsGrounding =
    (action.kind === 'click' || action.kind === 'double_click' || action.kind === 'right_click' || action.kind === 'move') &&
    (!action.num || action.num <= 0) &&
    action.x === 0 &&
    action.y === 0;
  if (!needsGrounding) return action;

  const res = await groundTarget({
    query: action.query,
    imageDataUrl: frameDataUrl || '',
    width: width || 1920,
    height: height || 1080,
    uiaMarks: uiMarks || [],
    config: {
      openaiBaseUrl: settings.openaiBaseUrl,
      openaiApiKey: settings.openaiApiKey,
      openaiVisionModel: settings.openaiVisionModel,
    },
    cache: groundingCache,
  });

  if (!res.ok) return action;
  if (res.source === 'uia_bypass' && Number.isInteger(res.markId) && res.markId > 0) {
    return {
      ...action,
      kind: action.kind === 'click' ? 'click_id' : action.kind,
      num: res.markId,
      x: Math.round(res.x * 1000),
      y: Math.round(res.y * 1000),
      label: res.label || action.label || action.query,
    };
  }
  return {
    ...action,
    x: Math.round(res.x * 1000),
    y: Math.round(res.y * 1000),
    label: res.label || action.label || action.query,
  };
}

async function handleDesktopAct(params = {}) {
  const normalized = normalizeRawAction(params, { isContinuous: false });
  if (!normalized) {
    return {
      httpStatus: 400,
      ok: false,
      status: 'failed',
      code: 'INVALID_ACTION',
      error: 'Invalid desktop action payload',
    };
  }

  const obs = runtimeStats.latestObservation;
  const groundedAction = await resolveActionQueryWithGrounder(normalized, {
    frameDataUrl: obs?.frameDataUrl || '',
    width: obs?.width || 1920,
    height: obs?.height || 1080,
    uiMarks: obs?.marks || [],
  });

  const editable = Boolean(obs?.focus?.isEditable);
  const itemContexts = buildItemSafetyContexts([groundedAction], obs?.marks || []);
  const batchCheck = validateActionBatch([groundedAction], {
    mode: settings.executionMode,
    editable,
    isContinuous: false,
    itemContexts,
  });

  if (!batchCheck.ok) {
    if (batchCheck.blocked) runtimeStats.safetyBlocks += 1;
    broadcastStatus();
    return {
      httpStatus: batchCheck.blocked ? 403 : 400,
      ok: false,
      status: batchCheck.blocked ? 'blocked' : 'failed',
      code: batchCheck.code,
      error: batchCheck.error,
      results: batchCheck.results,
    };
  }

  if (batchCheck.requiresConfirm) {
    const firstConfirm = batchCheck.results.find(r => r.status === 'requires_confirm');
    const presentationId = batchCheck.presentationId || randomUUID();
    const reason = firstConfirm?.error || 'Action requires physical confirmation';
    runtimeStats.pendingConfirm = {
      presentationId,
      action: groundedAction,
      actions: [groundedAction],
      epoch: runtimeStats.executionEpoch,
      reason,
      code: batchCheck.code,
      createdAt: new Date().toISOString(),
    };
    broadcastSseEvent('confirm_required', {
      presentationId,
      action: groundedAction,
      reason,
      code: batchCheck.code,
      epoch: runtimeStats.executionEpoch,
    });
    broadcastStatus();
    return {
      httpStatus: 202,
      ok: true,
      status: 'requires_confirm',
      requiresConfirm: true,
      presentationId,
      code: batchCheck.code,
      reason,
      action: groundedAction,
      epoch: runtimeStats.executionEpoch,
    };
  }

  const rep = repeatGuard.record(groundedAction);
  if (rep.blocked) {
    runtimeStats.safetyBlocks += 1;
    broadcastStatus();
    return {
      httpStatus: 409,
      ok: false,
      status: 'blocked',
      code: 'REPEAT_GUARD_BLOCKED',
      error: rep.reason,
    };
  }

  sessionMemory.recordEvent('action', `desktop_act ${groundedAction.kind}`);
  ledgerWriter.append({ event: 'desktop_act', action: groundedAction, epoch: runtimeStats.executionEpoch }, 'actions');
  broadcastSseEvent('desktop_act', {
    epoch: runtimeStats.executionEpoch,
    action: groundedAction,
    finishOnSuccess: Boolean(params.finish_on_success),
    expectedEffect: String(params.expected_effect || '').slice(0, 200),
    at: new Date().toISOString(),
  });

  return {
    httpStatus: 200,
    ok: true,
    status: 'accepted',
    epoch: runtimeStats.executionEpoch,
    action: groundedAction,
    finishOnSuccess: Boolean(params.finish_on_success),
  };
}

function handleOverlayAnnotate(params = {}) {
  const clear = Boolean(params.clear);
  const incoming = Array.isArray(params.annotations) ? params.annotations : [];
  const validKinds = new Set(['box', 'arrow', 'ripple', 'label']);
  const cleaned = incoming
    .filter(a => a && typeof a === 'object' && validKinds.has(String(a.kind || '').toLowerCase()))
    .slice(0, 32)
    .map(a => ({
      kind: String(a.kind).toLowerCase(),
      x: Math.max(0, Math.min(1, Number(a.x) || 0)),
      y: Math.max(0, Math.min(1, Number(a.y) || 0)),
      w: Math.max(0, Math.min(1, Number(a.w) || 0)),
      h: Math.max(0, Math.min(1, Number(a.h) || 0)),
      x2: Math.max(0, Math.min(1, Number(a.x2) || 0)),
      y2: Math.max(0, Math.min(1, Number(a.y2) || 0)),
      label: String(a.label || '').slice(0, 120),
      color: String(a.color || '#14b8a6').slice(0, 32),
      ttl_ms: Math.max(100, Math.min(30000, Math.trunc(Number(a.ttl_ms) || 3500))),
    }));

  if (clear) {
    runtimeStats.activeAnnotations = cleaned;
  } else if (cleaned.length > 0) {
    runtimeStats.activeAnnotations = [...runtimeStats.activeAnnotations, ...cleaned].slice(-32);
  }

  broadcastSseEvent('overlay_annotate', {
    clear,
    annotations: runtimeStats.activeAnnotations,
    epoch: runtimeStats.executionEpoch,
    at: new Date().toISOString(),
  });
  broadcastStatus();

  return {
    ok: true,
    status: 'ok',
    clear,
    count: runtimeStats.activeAnnotations.length,
    annotations: runtimeStats.activeAnnotations,
  };
}

function handleSessionResume(params = {}) {
  if (params && typeof params === 'object') {
    for (const k of Object.keys(params)) {
      if (FORBIDDEN_RESUME_FIELDS.has(k)) {
        return {
          httpStatus: 403,
          ok: false,
          status: 'denied',
          code: 'POLICY_FORBIDDEN',
          error: `session_resume never lowers execution mode or approves pending reviews (rejected field: ${k})`,
        };
      }
    }
  }
  const reason = typeof params?.reason === 'string' ? params.reason.slice(0, 200) : '';
  // Never lower executionMode and never clear or approve pendingConfirm!
  const hasPendingConfirm = Boolean(runtimeStats.pendingConfirm);
  if (!hasPendingConfirm) {
    runtimeStats.paused = false;
  }
  sessionMemory.recordEvent('decision', `session_resume${reason ? `: ${reason}` : ''}`);
  broadcastStatus();
  return {
    httpStatus: 200,
    ok: true,
    status: hasPendingConfirm ? 'awaiting_physical_confirm' : 'resumed',
    paused: runtimeStats.paused,
    executionEpoch: runtimeStats.executionEpoch,
    executionMode: settings.executionMode,
    hasPendingConfirm,
  };
}

function handleSessionStatus(params = {}) {
  const payload = buildStatusPayload();
  if (params && params.include_telemetry === false) {
    const { telemetry, ...rest } = payload;
    return rest;
  }
  return payload;
}

async function dispatchIpcCommand(msg) {
  const rawOp = String(msg?.op || msg?.method || '').trim().toLowerCase();
  const params = msg?.params && typeof msg.params === 'object' ? msg.params : {};

  switch (rawOp) {
    case 'observe':
    case 'desktop_observe':
      return handleDesktopObserve(params);
    case 'act':
    case 'desktop_act': {
      const res = await handleDesktopAct(params);
      const { httpStatus, ...body } = res;
      return body;
    }
    case 'annotate':
    case 'overlay_annotate':
      return handleOverlayAnnotate(params);
    case 'status':
    case 'session_status':
      return handleSessionStatus(params);
    case 'resume':
    case 'session_resume': {
      const res = handleSessionResume(params);
      const { httpStatus, ...body } = res;
      return body;
    }
    case 'stop':
    case 'session_stop':
      return interruptSession(String(params.reason || 'ipc_stop'), { terminate: Boolean(params.terminate) });
    default:
      throw new Error(`Unknown IPC operation: ${rawOp || '(empty)'}`);
  }
}

let pipeServer = null;

function startNamedPipeServer() {
  if (!PIPE_PATH) return null;
  const ps = net.createServer(socket => {
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk;
      let nlIdx;
      while ((nlIdx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nlIdx).trim();
        buf = buf.slice(nlIdx + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          try {
            socket.write(`${JSON.stringify({ id: null, ok: false, error: 'Invalid JSON' })}\n`);
          } catch {}
          continue;
        }
        const reqId = parsed?.id ?? null;
        dispatchIpcCommand(parsed)
          .then(result => {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify({ id: reqId, ok: result?.ok !== false, result })}\n`);
            }
          })
          .catch(err => {
            if (!socket.destroyed) {
              socket.write(
                `${JSON.stringify({ id: reqId, ok: false, error: sanitizeErrorString(err?.message || String(err)) })}\n`
              );
            }
          });
      }
    });
    socket.on('error', () => {});
  });

  ps.on('error', err => {
    const code = err?.code || '';
    if (code === 'EADDRINUSE') {
      console.warn(`[skydive-desktop-agent] named pipe already in use (${PIPE_PATH}); HTTP API remains active.`);
    } else {
      console.warn(`[skydive-desktop-agent] named pipe warning: ${sanitizeErrorString(err?.message || String(err))}`);
    }
  });

  try {
    ps.listen(PIPE_PATH, () => {
      console.log(`[skydive-desktop-agent v${APP_VERSION}] IPC named pipe listening on ${PIPE_PATH}`);
    });
  } catch (err) {
    console.warn(`[skydive-desktop-agent] failed to bind named pipe: ${sanitizeErrorString(err?.message || String(err))}`);
    return null;
  }
  return ps;
}

function parsePlanJson(rawPlanText) {
  let plan = null;
  try {
    plan = JSON.parse(rawPlanText);
  } catch {
    const m = String(rawPlanText || '').match(/\{[\s\S]*\}/);
    if (m) {
      try {
        plan = JSON.parse(m[0]);
      } catch {}
    }
  }
  return plan && typeof plan === 'object' ? plan : null;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathOnly = urlObj.pathname;

  const isBootstrapIndex = req.method === 'GET' && (pathOnly === '/' || pathOnly === '/index.html');
  const isHealthProbe = req.method === 'GET' && pathOnly === '/health';

  // DNS-rebinding & CSRF hardening on every non-GET / request
  if (!isBootstrapIndex) {
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden host (loopback only)' });
      return;
    }
    if (!isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: 'Forbidden origin (loopback only)' });
      return;
    }
  }

  if (isBootstrapIndex) {
    const html = readFileSync(PUBLIC_INDEX, 'utf8')
      .replaceAll('__SKYDIVE_TOKEN__', CONTROL_TOKEN)
      .replaceAll('__SKYDIVE_VERSION__', APP_VERSION);
    const buf = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return;
  }

  if (isHealthProbe) {
    sendJson(res, 200, {
      ok: true,
      service: 'skydive-desktop-agent',
      version: APP_VERSION,
      instance: INSTANCE_ID,
      port: PORT,
      executionEpoch: runtimeStats.executionEpoch,
    });
    return;
  }

  // All remaining routes require X-Skydive-Token (or ?token= for SSE /api/events)
  const allowQueryTok = req.method === 'GET' && pathOnly === '/api/events';
  if (!verifyToken(req, urlObj, allowQueryTok)) {
    sendJson(res, 403, { error: 'Invalid or missing control token' });
    return;
  }

  if (req.method === 'GET' && (pathOnly === '/status' || pathOnly === '/api/status')) {
    sendJson(res, 200, buildStatusPayload());
    return;
  }

  if (req.method === 'GET' && pathOnly === '/api/events') {
    res.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify(buildStatusPayload())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && pathOnly === '/api/doctor') {
    try {
      const report = await runDoctor({ port: PORT, provider: settings.provider });
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: sanitizeErrorString(err?.message || 'Doctor check failed') });
    }
    return;
  }

  if (req.method === 'GET' && pathOnly === '/api/telemetry') {
    sendJson(res, 200, {
      ok: true,
      executionEpoch: runtimeStats.executionEpoch,
      safetyBlocks: runtimeStats.safetyBlocks,
      meter: serializeSessionMeterSnapshot(),
      metrics: ledgerWriter.getMetrics(),
      groundingCache: groundingCache.stats(),
    });
    return;
  }

  if (req.method === 'GET' && pathOnly === '/api/memory') {
    const readRes = persistentMemoryStore.read();
    if (!readRes.ok) {
      sendJson(res, 400, {
        ok: false,
        code: readRes.code,
        error: sanitizeErrorString(readRes.error || 'Failed to read memory'),
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      content: readRes.content,
      revision: readRes.revision,
      exists: readRes.exists,
      path: readRes.path,
      length: readRes.content.length,
      maxChars: MAX_PERSISTENT_MEMORY_CHARS,
    });
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/memory') {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 64 * 1024);
      body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    const content = typeof body.content === 'string' ? body.content : null;
    if (content === null) {
      sendJson(res, 400, { ok: false, code: 'ERR_INVALID_CONTENT', error: 'Missing string content field' });
      return;
    }
    const expectedRevision = body.expectedRevision !== undefined ? body.expectedRevision : undefined;
    const writeRes = persistentMemoryStore.write(content, expectedRevision);
    if (!writeRes.ok) {
      const status = writeRes.code === 'ERR_CAS_CONFLICT' ? 409 : 400;
      sendJson(res, status, {
        ok: false,
        code: writeRes.code,
        error: sanitizeErrorString(writeRes.error || 'Memory write failed'),
        ...(writeRes.actualRevision !== undefined ? { actualRevision: writeRes.actualRevision } : {}),
        ...(writeRes.matchedRule ? { matchedRule: writeRes.matchedRule } : {}),
      });
      return;
    }
    sessionMemory.rotateEpoch();
    ledgerWriter.append({ event: 'memory_updated', length: writeRes.length, revision: writeRes.revision }, 'memory');
    sendJson(res, 200, {
      ok: true,
      revision: writeRes.revision,
      path: writeRes.path,
      length: writeRes.length,
      maxChars: MAX_PERSISTENT_MEMORY_CHARS,
    });
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/settings') {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 64 * 1024);
      body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    if (body.sttEngine !== undefined && !VALID_STT_ENGINES.has(body.sttEngine)) {
      sendJson(res, 400, { error: 'Invalid sttEngine' });
      return;
    }
    if (body.provider !== undefined) {
      if (!VALID_PROVIDERS.has(body.provider)) { sendJson(res, 400, { error: 'Invalid provider' }); return; }
      settings.provider = body.provider;
    }
    if (typeof body.openaiBaseUrl === 'string' && body.openaiBaseUrl.trim()) {
      settings.openaiBaseUrl = body.openaiBaseUrl.trim();
    }
    if (typeof body.openaiApiKey === 'string') {
      const trimmed = body.openaiApiKey.trim();
      if (!trimmed.includes('****')) {
        settings.openaiApiKey = trimmed;
      }
    }
    if (typeof body.openaiVisionModel === 'string' && body.openaiVisionModel.trim()) {
      settings.openaiVisionModel = body.openaiVisionModel.trim();
    }
    if (typeof body.openaiSttModel === 'string' && body.openaiSttModel.trim()) {
      settings.openaiSttModel = body.openaiSttModel.trim();
    }
    if (typeof body.codexCliModel === 'string' && body.codexCliModel.trim()) {
      settings.codexCliModel = body.codexCliModel.trim();
    }
    if (typeof body.sttLanguage === 'string' && body.sttLanguage.trim()) {
      settings.sttLanguage = body.sttLanguage.trim();
    }
    if (typeof body.hotkeyEnabled === 'boolean') {
      settings.hotkeyEnabled = body.hotkeyEnabled;
    }
    if (body.hotkeyPreset !== undefined) {
      if (!VALID_HOTKEYS.has(body.hotkeyPreset)) { sendJson(res, 400, { error: 'Invalid hotkeyPreset' }); return; }
      settings.hotkeyPreset = body.hotkeyPreset;
    }
    if (body.voiceMode !== undefined) {
      if (!VALID_MODES.has(body.voiceMode)) { sendJson(res, 400, { error: 'Invalid voiceMode' }); return; }
      settings.voiceMode = body.voiceMode;
    }
    if (typeof body.voiceAutoEnter === 'boolean') {
      settings.voiceAutoEnter = body.voiceAutoEnter;
    }
    if (body.executionMode !== undefined && !VALID_EXECUTION_MODES.has(body.executionMode)) {
      sendJson(res, 400, { error: 'Invalid executionMode. Expected one of ' + EXECUTION_MODES.join(', ') });
      return;
    }
    if (body.pacing !== undefined) {
      if (!VALID_PACINGS.has(body.pacing)) {
        sendJson(res, 400, { error: 'Invalid pacing (must be fast, standard, or calm)' });
        return;
      }
      settings.pacing = body.pacing;
    }
    if (body.sessionBudgetUsd !== undefined) {
      const b = Number(body.sessionBudgetUsd);
      if (!Number.isFinite(b) || b < 0.05 || b > 1000) {
        sendJson(res, 400, { error: 'Invalid sessionBudgetUsd (must be between 0.05 and 1000)' });
        return;
      }
      settings.sessionBudgetUsd = Math.round(b * 100) / 100;
      sessionMeter.maxSessionMicroUsd = usdToMicroUsd(settings.sessionBudgetUsd);
    }

    if (body.executionMode !== undefined && body.executionMode !== settings.executionMode) {
      settings.executionMode = body.executionMode;
      // Discard pending work instead of replaying it under the new mode.
      if (runtimeStats.pendingConfirm || inFlightControllers.size) interruptSession('execution_mode_changed');
    }
    if (body.sttEngine !== undefined) {
      settings.sttEngine = body.sttEngine;
      if (settings.sttEngine === 'phowhisper') phoWhisper.start();
      else if (phoWhisper.status.state !== 'stopped') phoWhisper.stop();
    }
    saveSettings();
    broadcastStatus();
    sendJson(res, 200, buildStatusPayload());
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/session/clear') {
    runtimeStats.sessionTurns = [];
    runtimeStats.recentItems = [];
    runtimeStats.lastItem = null;
    runtimeStats.pendingConfirm = null;
    runtimeStats.paused = false;
    sessionMemory.clear();
    sessionMeter.resetSession();
    repeatGuard.reset();
    progressGuard.reset();
    verifyBudget.reset();
    broadcastStatus();
    sendJson(res, 200, buildStatusPayload());
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/session/interrupt') {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 32 * 1024);
      if (raw.length > 0) body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {}
    const result = interruptSession(String(body.reason || 'http_interrupt'), {
      terminate: Boolean(body.terminate),
    });
    if (Number.isInteger(Number(body.epoch)) && Number(body.epoch) > runtimeStats.executionEpoch) {
      runtimeStats.executionEpoch = Number(body.epoch);
      result.executionEpoch = runtimeStats.executionEpoch;
      broadcastStatus();
    }
    sendJson(res, 200, result);
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/session/resume') {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 32 * 1024);
      if (raw.length > 0) body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    const resObj = handleSessionResume(body);
    const { httpStatus, ...payload } = resObj;
    sendJson(res, httpStatus, payload);
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/session/confirm') {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 32 * 1024);
      body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }

    if (body.physicalAttested !== true) {
      sendJson(res, 403, {
        ok: false,
        code: 'PHYSICAL_ATTESTATION_REQUIRED',
        error: 'Safety confirmation requires physicalAttested === true',
      });
      return;
    }

    const presentationId = String(body.presentationId || '').trim();
    const pending = runtimeStats.pendingConfirm;
    if (!pending || !presentationId || pending.presentationId !== presentationId) {
      sendJson(res, 409, {
        ok: false,
        code: 'CONFIRM_MISMATCH',
        error: 'No matching pending confirmation for presentationId',
      });
      return;
    }
    if (pending.epoch !== runtimeStats.executionEpoch) {
      runtimeStats.pendingConfirm = null;
      broadcastStatus();
      sendJson(res, 409, {
        ok: false,
        code: 'STALE_EPOCH',
        staleEpoch: true,
        error: 'Pending confirmation expired due to execution epoch change',
      });
      return;
    }

    const approved = body.approved === true;
    runtimeStats.pendingConfirm = null;

    if (!approved) {
      runtimeStats.executionEpoch += 1;
      sessionMemory.recordEvent('interrupted', `confirm_denied presentationId=${presentationId}`);
      ledgerWriter.append({ event: 'confirm_denied', presentationId, epoch: runtimeStats.executionEpoch }, 'safety');
      broadcastStatus();
      sendJson(res, 200, {
        ok: true,
        approved: false,
        presentationId,
        executionEpoch: runtimeStats.executionEpoch,
      });
      return;
    }

    sessionMemory.recordEvent('decision', `confirm_approved presentationId=${presentationId}`);
    ledgerWriter.append(
      { event: 'confirm_approved', presentationId, action: pending.action, epoch: runtimeStats.executionEpoch },
      'safety'
    );
    broadcastStatus();
    sendJson(res, 200, {
      ok: true,
      approved: true,
      presentationId,
      action: pending.action,
      actions: pending.actions || [pending.action],
      executionEpoch: runtimeStats.executionEpoch,
    });
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/session/health') {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 16 * 1024);
      if (raw.length > 0) body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    if (typeof body.micHealth === 'string' && body.micHealth.trim()) {
      runtimeStats.micHealth = body.micHealth.trim().slice(0, 48);
    }
    if (typeof body.detail === 'string') {
      runtimeStats.micHealthDetail = body.detail.trim().slice(0, 180);
    }
    broadcastStatus();
    sendJson(res, 200, { ok: true, micHealth: runtimeStats.micHealth, detail: runtimeStats.micHealthDetail });
    return;
  }

  if (req.method === 'POST' && (pathOnly === '/api/overlay/annotate' || pathOnly === '/api/mcp/annotate')) {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 128 * 1024);
      body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    sendJson(res, 200, handleOverlayAnnotate(body));
    return;
  }

  if (req.method === 'POST' && (pathOnly === '/api/desktop/observe' || pathOnly === '/api/mcp/observe')) {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 20 * 1024 * 1024);
      if (raw.length > 0) body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    sendJson(res, 200, handleDesktopObserve(body));
    return;
  }

  if (req.method === 'POST' && (pathOnly === '/api/desktop/act' || pathOnly === '/api/mcp/act')) {
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 256 * 1024);
      body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    const result = await handleDesktopAct(body);
    const { httpStatus, ...payload } = result;
    sendJson(res, httpStatus, payload);
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/voice/transcribe') {
    const t0 = Date.now();
    const { controller: sttAbortCtrl, cleanup: cleanupSttCtrl } = registerInFlightController();
    const onReqClose = () => {
      if (!res.writableEnded) {
        try { sttAbortCtrl.abort(new Error('client_socket_closed')); } catch {}
      }
    };
    // IncomingMessage closes when the POST finishes, even during a healthy decode.
    res.on('close', onReqClose);
    const engine = req.headers['x-stt-engine'] || settings.sttEngine;

    let rawBuf;
    try {
      rawBuf = await readBodyBuffer(req);
    } catch (err) {
      res.off('close', onReqClose);
      cleanupSttCtrl();
      sendJson(res, err?.statusCode || 400, { error: sanitizeErrorString(err?.message || 'Failed to read audio payload') });
      return;
    }
    if (!rawBuf || rawBuf.length < 128) {
      res.off('close', onReqClose);
      cleanupSttCtrl();
      sendJson(res, 400, { error: 'Audio payload too short' });
      return;
    }

    const isSpeculative = String(req.headers['x-speculative'] || '') === '1';
    const windowContext = decodeWindowContextHeader(req);
    const activeWindowClass =
      String(req.headers['x-active-window-class'] || req.headers['x-window-class'] || '').trim() ||
      decodeBase64Header(req.headers['x-window-class-b64'], 512, 160);
    const activeWindowTitle =
      String(req.headers['x-active-window-title'] || req.headers['x-window-title'] || '').trim() ||
      decodeBase64Header(req.headers['x-window-title-b64'], 1024, 220);

    const rawMime = String(req.headers['content-type'] || 'audio/wav').split(';')[0].trim().toLowerCase() || 'audio/wav';
    const isWav = rawMime.includes('wav') || (rawBuf.length > 44 && rawBuf.subarray(0, 4).toString('ascii') === 'RIFF');
    const fileExt = isWav ? 'wav' : rawMime.includes('ogg') ? 'ogg' : rawMime.includes('mp4') ? 'm4a' : 'webm';
    const blobType = isWav ? 'audio/wav' : rawMime;
    const wavBytesPerSec = (isWav && rawBuf.length >= 44) ? Math.max(8000, rawBuf.readUInt32LE(28) || 32000) : 32000;
    const hdrSec = Number(req.headers['x-audio-sec']);
    const audioSec = Number.isFinite(hdrSec) && hdrSec > 0
      ? Math.round(hdrSec * 10) / 10
      : isWav
        ? Math.max(0.5, Math.round((Math.max(0, rawBuf.length - 44) / wavBytesPerSec) * 10) / 10)
        : Math.max(0.5, Math.round((rawBuf.length / 16000) * 10) / 10);

    const reqMode = String(req.headers['x-voice-mode'] || urlObj.searchParams.get('mode') || settings.voiceMode).trim().toLowerCase();
    const effMode = VALID_MODES.has(reqMode) ? reqMode : settings.voiceMode;

    try {
      if (engine !== settings.sttEngine) {
        sendJson(res, 409, { error: 'Đã đổi bộ nhận dạng. Hãy thu âm lại.' });
        return;
      }
      const cleanText = await transcribeAudioBuffer(rawBuf, blobType, fileExt, windowContext, sttAbortCtrl.signal);
      sttAbortCtrl.signal.throwIfAborted();
      if (reqMode === 'preview') {
        // The microphone test must never stop a session, plan actions, or call Q&A.
        sendJson(res, 200, { ok: true, mode: 'preview', text: cleanText, audioSec, durationMs: Date.now() - t0 });
        return;
      }
      let replyText = null;
      let instantPlan = null;

      // Instant stop on partial or final "dung" / "stop" / "cancel"
      if (cleanText.length > 0 && isStopAutopilotCommand(cleanText)) {
        const stopRes = interruptSession(`voice_stop:${cleanText}`);
        instantPlan = {
          ok: true,
          step: 1,
          epoch: stopRes.executionEpoch,
          reply: 'Đã dừng ngay lập tức theo lệnh giọng nói.',
          done: true,
          finishOnSuccess: true,
          continuous: false,
          stopAutopilot: true,
          fastPath: true,
          subgoals: [],
          actions: [],
        };
        replyText = instantPlan.reply;
      } else if (effMode === 'agent' && cleanText.length > 0) {
        const fastHit = tryInstantFastPath(cleanText, { activeWindowClass, activeWindowTitle });
        if (fastHit) {
          const batchSafety = validateActionBatch(fastHit.actions || [], {
            mode: settings.executionMode,
            editable: false,
            isContinuous: false,
          });
          if (batchSafety.ok && batchSafety.requiresConfirm) {
            const firstConfirm = batchSafety.results.find(r => r.status === 'requires_confirm');
            const presentationId = batchSafety.presentationId || randomUUID();
            const confirmReason = firstConfirm?.error || 'Action requires physical confirmation';
            const confirmAct = (fastHit.actions || [])[firstConfirm?.index ?? 0];
            runtimeStats.pendingConfirm = {
              presentationId,
              action: confirmAct,
              actions: fastHit.actions || [],
              epoch: runtimeStats.executionEpoch,
              reason: confirmReason,
              code: batchSafety.code,
              createdAt: new Date().toISOString(),
            };
            broadcastSseEvent('confirm_required', {
              presentationId,
              action: confirmAct,
              reason: confirmReason,
              code: batchSafety.code,
              epoch: runtimeStats.executionEpoch,
            });
            broadcastStatus();
            instantPlan = {
              ok: true,
              step: 1,
              epoch: runtimeStats.executionEpoch,
              requiresConfirm: true,
              presentationId,
              reason: confirmReason,
              code: batchSafety.code,
              reply: `Cần xác nhận vật lý trước khi thực hiện: ${confirmReason}`,
              done: false,
              finishOnSuccess: false,
              continuous: false,
              stopAutopilot: false,
              fastPath: true,
              subgoals: fastHit.subgoals || [],
              actions: fastHit.actions || [],
            };
            replyText = instantPlan.reply;
          } else if (batchSafety.ok && batchSafety.allowed) {
            instantPlan = {
              ok: true,
              step: 1,
              epoch: runtimeStats.executionEpoch,
              reply: fastHit.reply,
              done: Boolean(fastHit.done),
              finishOnSuccess: Boolean(fastHit.finishOnSuccess),
              continuous: false,
              stopAutopilot: Boolean(fastHit.stopAutopilot),
              fastPath: true,
              subgoals: fastHit.subgoals || [],
              actions: fastHit.actions || [],
            };
            if (!isSpeculative) {
              runtimeStats.fastPathHits += 1;
              replyText = fastHit.reply;
              recordSessionTurn(cleanText, fastHit.reply, fastHit.actions || []);
              sessionMemory.recordEvent('completed', `fastPath: ${cleanText}`);
            }
          }
        }
      } else if (!isSpeculative && effMode === 'ask' && cleanText.length > 0) {
        replyText = await runTextAsk(cleanText, sttAbortCtrl.signal);
        if (replyText) replyText = replyText.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '').trim();
        sessionMemory.recordEvent('dictation', cleanText);
      } else if (!isSpeculative && effMode === 'paste' && cleanText.length > 0) {
        sessionMemory.recordEvent('dictation', cleanText);
      }

      const durationMs = Math.max(1, Date.now() - t0);
      ledgerWriter.recordMetric({
        event: 'voice_transcribe',
        engine,
        speculative: isSpeculative,
        mode: effMode,
        audioSec,
        latency_ms: durationMs,
        fastPath: Boolean(instantPlan),
      });

      if (!isSpeculative && cleanText.length > 0) {
        const item = {
          at: new Date().toISOString(),
          text: cleanText,
          reply: replyText,
          mode: effMode,
          audioSec,
          durationMs,
        };
        runtimeStats.totalCount += 1;
        runtimeStats.totalAudioSec = Math.round((runtimeStats.totalAudioSec + audioSec) * 10) / 10;
        runtimeStats.lastItem = item;
        runtimeStats.recentItems.unshift(item);
        if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
        broadcastStatus();
      }

      if (!res.writableEnded) {
        sendJson(res, 200, {
          ok: true,
          epoch: runtimeStats.executionEpoch,
          speculative: isSpeculative,
          text: cleanText,
          reply: replyText,
          instantPlan,
          mode: effMode,
          autoEnter: settings.voiceAutoEnter,
          audioSec,
          durationMs,
        });
      }
    } catch (err) {
      if (!res.writableEnded) {
        const aborted = sttAbortCtrl.signal.aborted || err?.name === 'AbortError';
        sendJson(res, aborted ? 499 : 502, {
          ok: false,
          aborted,
          error: sanitizeErrorString(err?.message || 'Transcription failed'),
        });
      }
    } finally {
      res.off('close', onReqClose);
      cleanupSttCtrl();
    }
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/voice/agent-step') {
    const t0 = Date.now();
    const wantNdjsonStream =
      urlObj.searchParams.get('stream') === '1' ||
      String(req.headers.accept || '').includes('application/x-ndjson');

    let payload = {};
    try {
      const raw = await readBodyBuffer(req);
      payload = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }

    // 1. ExecutionEpoch guard
    if (payload.epoch !== undefined && Number(payload.epoch) !== runtimeStats.executionEpoch) {
      const stalePayload = {
        ok: false,
        staleEpoch: true,
        expectedEpoch: runtimeStats.executionEpoch,
        receivedEpoch: Number(payload.epoch),
        error: 'Stale execution epoch',
      };
      if (wantNdjsonStream) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ type: 'plan_error', ...stalePayload }) + '\n');
      } else {
        sendJson(res, 409, stalePayload);
      }
      return;
    }
    const stepEpoch = runtimeStats.executionEpoch;

    const goal = String(payload.goal || '').trim();
    if (!goal) {
      sendJson(res, 400, { ok: false, error: 'Missing goal' });
      return;
    }

    const isContinuous = !isStopAutopilotCommand(goal) && (Boolean(payload.continuous) || detectContinuousAgentIntent(goal));
    const step = Math.max(1, Math.min(500, Number(payload.step) || 1));
    const maxSteps = isContinuous
      ? Math.max(20, Math.min(500, Number(payload.maxSteps) || 240))
      : Math.max(1, Math.min(12, Number(payload.maxSteps) || 6));
    const fromSpeculative = Boolean(payload.fromSpeculative);
    const speculativeAudioSec = Math.max(0, Number(payload.audioSec) || 0);
    const activeWindowClass = String(payload.activeWindowClass || '').trim().slice(0, 140);
    const activeWinTitle = String(payload.activeWindowTitle || '').trim().slice(0, 180);
    const isEditable = Boolean(payload.isEditable);
    const passiveWatch = Boolean(payload.passiveWatch);
    const frameUnchanged = Boolean(payload.frameUnchanged);

    if (step === 1) {
      repeatGuard.reset();
      progressGuard.reset();
      verifyBudget.reset();
      runtimeStats.paused = false;
    }

    // 2. Passive Watch skip when frame unchanged
    if (passiveWatch && frameUnchanged) {
      const avoidedBytes = Number(payload.frameBytes) || 120_000;
      ledgerWriter.recordMetric({
        event: 'passive_watch_skip',
        frames_skipped: 1,
        bytes_avoided: avoidedBytes,
        latency_ms: Math.max(1, Date.now() - t0),
      });
      const skipPayload = {
        ok: true,
        skipped: true,
        step,
        epoch: stepEpoch,
        done: false,
        finishOnSuccess: false,
        continuous: isContinuous,
        reply: '',
        subgoals: Array.isArray(payload.subgoals) ? payload.subgoals : [],
        actions: [],
        earlyCount: 0,
        durationMs: Math.max(1, Date.now() - t0),
      };
      if (wantNdjsonStream) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ type: 'plan_done', ...skipPayload }) + '\n');
      } else {
        sendJson(res, 200, skipPayload);
      }
      return;
    }

    if (isContinuous) {
      runtimeStats.continuousSteps += 1;
    }

    if (step === 1 && fromSpeculative) {
      runtimeStats.speculativeHits += 1;
      if (speculativeAudioSec > 0) {
        runtimeStats.totalAudioSec = Math.round((runtimeStats.totalAudioSec + speculativeAudioSec) * 10) / 10;
      }
    }

    const nowMs = Date.now();
    runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => t && nowMs - (t.atMs || 0) <= 20 * 60_000).slice(-8);

    // 3. Instant Stop or Fast-Path on Step 1
    if (step === 1 || isStopAutopilotCommand(goal)) {
      if (isStopAutopilotCommand(goal)) {
        const stopRes = interruptSession(`agent_step_stop:${goal}`);
        const stopPayload = {
          ok: true,
          step: 1,
          epoch: stopRes.executionEpoch,
          reply: 'Đã dừng chế độ tự hành liên tục theo lệnh của bạn.',
          done: true,
          finishOnSuccess: true,
          continuous: false,
          stopAutopilot: true,
          fastPath: true,
          subgoals: [],
          actions: [],
          earlyCount: 0,
          durationMs: Math.max(1, Date.now() - t0),
        };
        if (wantNdjsonStream) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ type: 'plan_done', ...stopPayload }) + '\n');
        } else {
          sendJson(res, 200, stopPayload);
        }
        return;
      }

      const fastHit = tryInstantFastPath(goal, { activeWindowClass, activeWindowTitle: activeWinTitle });
      if (fastHit) {
        const fastSafety = validateActionBatch(fastHit.actions || [], {
          mode: settings.executionMode,
          editable: isEditable,
          isContinuous: false,
        });
        if (fastSafety.ok && fastSafety.requiresConfirm) {
          const firstConfirm = fastSafety.results.find(r => r.status === 'requires_confirm');
          const presentationId = fastSafety.presentationId || randomUUID();
          const confirmReason = firstConfirm?.error || 'Action requires physical confirmation';
          const confirmAct = fastHit.actions[firstConfirm?.index ?? 0];
          runtimeStats.pendingConfirm = {
            presentationId,
            action: confirmAct,
            actions: fastHit.actions,
            epoch: stepEpoch,
            reason: confirmReason,
            code: fastSafety.code,
            createdAt: new Date().toISOString(),
          };
          broadcastSseEvent('confirm_required', {
            presentationId,
            action: confirmAct,
            reason: confirmReason,
            code: fastSafety.code,
            epoch: stepEpoch,
          });
          broadcastStatus();
          const confirmPayload = {
            ok: true,
            step: 1,
            epoch: stepEpoch,
            requiresConfirm: true,
            presentationId,
            action: confirmAct,
            reason: confirmReason,
            code: fastSafety.code,
            done: false,
            finishOnSuccess: false,
            actions: [],
            reply: `Cần xác nhận vật lý trước khi thực hiện: ${confirmReason}`,
            durationMs: Math.max(1, Date.now() - t0),
          };
          if (wantNdjsonStream) {
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
            res.write(JSON.stringify({ type: 'confirm_required', presentationId, action: confirmAct, reason: confirmReason, code: fastSafety.code, epoch: stepEpoch }) + '\n');
            res.end(JSON.stringify({ type: 'plan_done', ...confirmPayload }) + '\n');
          } else {
            sendJson(res, 200, confirmPayload);
          }
          return;
        }
        if (fastSafety.ok && fastSafety.allowed) {
          const fastDur = Math.max(1, Date.now() - t0);
          runtimeStats.fastPathHits += 1;
          recordSessionTurn(goal, fastHit.reply, fastHit.actions);
          sessionMemory.recordEvent('completed', `fastPath: ${goal}`);
          if (runtimeStats.lastItem && runtimeStats.lastItem.text === goal) {
            runtimeStats.lastItem.reply = fastHit.reply;
            runtimeStats.lastItem.mode = 'agent';
            runtimeStats.lastItem.durationMs = (runtimeStats.lastItem.durationMs || 0) + fastDur;
          } else {
            const item = {
              at: new Date().toISOString(),
              text: goal,
              reply: fastHit.reply,
              mode: 'agent',
              audioSec: speculativeAudioSec,
              durationMs: fastDur,
            };
            runtimeStats.totalCount += 1;
            runtimeStats.lastItem = item;
            runtimeStats.recentItems.unshift(item);
            if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
          }
          broadcastStatus();

          const fastResult = {
            ok: true,
            step: 1,
            epoch: stepEpoch,
            reply: fastHit.reply,
            done: Boolean(fastHit.done),
            finishOnSuccess: Boolean(fastHit.finishOnSuccess),
            continuous: false,
            stopAutopilot: Boolean(fastHit.stopAutopilot),
            fastPath: true,
            subgoals: fastHit.subgoals || [],
            actions: fastHit.actions,
            earlyCount: 0,
            durationMs: fastDur,
          };
          if (wantNdjsonStream) {
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ type: 'plan_done', ...fastResult }) + '\n');
          } else {
            sendJson(res, 200, fastResult);
          }
          return;
        }
      }
    }

    // 4. Budget Guard before invoking paid LLM
    const activeProv = resolveActiveProvider();
    if (activeProv.resolvedProvider === 'openai-api' && sessionMeter.isOverBudget()) {
      const budgetPayload = {
        ok: false,
        code: 'ERR_BUDGET_EXCEEDED',
        overBudget: true,
        epoch: stepEpoch,
        error: 'Session budget cap reached. Increase Session Budget in Control Panel to continue.',
      };
      if (wantNdjsonStream) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ type: 'plan_error', ...budgetPayload }) + '\n');
      } else {
        sendJson(res, 402, budgetPayload);
      }
      return;
    }

    const sw = Math.max(320, Number(payload.screenWidth) || 1920);
    const sh = Math.max(240, Number(payload.screenHeight) || 1080);
    const monIdx = Number.isInteger(payload.monitorIndex) ? payload.monitorIndex : 0;
    const normCurX = Math.max(0, Math.min(1000, Math.round(((Number(payload.cursorX) || 0) / sw) * 1000)));
    const normCurY = Math.max(0, Math.min(1000, Math.round(((Number(payload.cursorY) || 0) / sh) * 1000)));
    const frames = Array.isArray(payload.frames)
      ? payload.frames.filter(f => typeof f === 'string' && f.startsWith('data:image/')).slice(-2)
      : [];
    const focusCrop = (typeof payload.focusCrop === 'string' && payload.focusCrop.startsWith('data:image/'))
      ? payload.focusCrop
      : '';
    const focusCropLabel = String(payload.focusCropLabel || '').trim().slice(0, 160);
    const uiMarks = Array.isArray(payload.uiMarks)
      ? payload.uiMarks
          .filter(m => m && Number.isInteger(Number(m.id)) && Number(m.id) > 0)
          .slice(0, 36)
          .map(m => ({
            id: Number(m.id),
            role: String(m.role || 'Control').slice(0, 28),
            name: String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 72),
            x: Math.max(0, Math.min(1000, Math.round(Number(m.x) || 0))),
            y: Math.max(0, Math.min(1000, Math.round(Number(m.y) || 0))),
          }))
      : [];

    if (frames.length > 0) {
      updateCachedObservation({
        frameDataUrl: frames.at(-1),
        focusCrop,
        sigHash64: payload.sigHash64,
        width: sw,
        height: sh,
        focus: {
          windowClass: activeWindowClass,
          title: activeWinTitle,
          hwnd: payload.activeHwnd || null,
          isEditable,
        },
        marks: uiMarks,
      });
    }

    // 5. ProgressGuard, VerifyBudget, Optional Local Decider & AppliedUnverified Receipt
    if (step > 1 && (payload.roiStatus !== undefined || payload.hwndChanged !== undefined || payload.frameUnchanged !== undefined)) {
      const prog = progressGuard.record({
        hwndChanged: Boolean(payload.hwndChanged),
        roiStatus: payload.roiStatus || (frameUnchanged ? 'unchanged' : 'meaningful_change'),
      });
      if (prog.stalled && !isContinuous) {
        sessionMemory.recordEvent('interrupted', prog.reason || 'progress_stalled');
        const stallPayload = {
          ok: true,
          step,
          epoch: stepEpoch,
          stalled: true,
          done: true,
          finishOnSuccess: false,
          continuous: false,
          subgoals: Array.isArray(payload.subgoals) ? payload.subgoals : [],
          actions: [],
          earlyCount: 0,
          reply: 'Tạm dừng vì giao diện không thay đổi qua 3 bước liên tiếp. Hãy kiểm tra cửa sổ hoặc ra lệnh lại.',
          durationMs: Math.max(1, Date.now() - t0),
        };
        if (wantNdjsonStream) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ type: 'plan_done', ...stallPayload }) + '\n');
        } else {
          sendJson(res, 200, stallPayload);
        }
        return;
      }
    }

    let deciderNote = '';
    let verifyVerdict = typeof payload.verifyVerdict === 'string' ? payload.verifyVerdict.trim() : '';
    if (!verifyVerdict && frames.length === 2 && payload.expectedEffect && process.env.LOCAL_DECIDER_URL) {
      const deciderRes = await assessLocalDecider({
        kind: 'verify_frames',
        beforeDataUrl: frames[0],
        afterDataUrl: frames[1],
        expectedEffect: String(payload.expectedEffect),
        timeoutMs: 250,
      });
      verifyVerdict = deciderRes.verdict;
      deciderNote = `LocalDecider=${deciderRes.verdict} (failClosed=${deciderRes.failClosed}, ${deciderRes.latencyMs}ms)`;
    }
    if (step > 1 && verifyVerdict) {
      const vb = verifyBudget.record(verifyVerdict);
      if (vb.exhausted && !isContinuous) {
        sessionMemory.recordEvent('interrupted', vb.reason || 'verify_budget_exhausted');
        const vbPayload = {
          ok: true,
          step,
          epoch: stepEpoch,
          verifyBudgetExhausted: true,
          done: true,
          finishOnSuccess: false,
          continuous: false,
          subgoals: Array.isArray(payload.subgoals) ? payload.subgoals : [],
          actions: [],
          earlyCount: 0,
          reply: 'Tạm dừng vì 3 bước liên tiếp chưa xác minh được kết quả trên màn hình.',
          durationMs: Math.max(1, Date.now() - t0),
        };
        if (wantNdjsonStream) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ type: 'plan_done', ...vbPayload }) + '\n');
        } else {
          sendJson(res, 200, vbPayload);
        }
        return;
      }
    }

    let appliedUnverifiedNote = '';
    if (payload.appliedUnverified) {
      const rawAu = payload.appliedUnverified;
      const receipt = createAppliedUnverifiedReceipt(
        typeof rawAu === 'object' ? rawAu.action || null : null,
        typeof rawAu === 'object' ? rawAu.detail || '' : String(payload.verificationNote || 'post-action verification failed')
      );
      sessionMemory.recordEvent('fact', `${receipt.code}: ${receipt.detail}`);
      ledgerWriter.append({ event: 'applied_unverified', receipt, epoch: stepEpoch }, 'safety');
      appliedUnverifiedNote = `BIÊN NHẬN KHÔNG ĐƯỢC THỬ LẠI (${receipt.code}, retryable=false): Hành động trước đã gửi đầu vào nhưng chưa chụp xác minh được (${receipt.detail}). TUYỆT ĐỐI KHÔNG lặp lại hành động đó.\n`;
    }

    const hist = Array.isArray(payload.history)
      ? payload.history.map(x => String(x || '').trim()).filter(Boolean).slice(isContinuous ? -6 : -8)
      : [];
    const recentReplies = Array.isArray(payload.recentReplies)
      ? payload.recentReplies.map(x => String(x || '').trim()).filter(Boolean).slice(-3)
      : [];
    const prevSubgoals = Array.isArray(payload.subgoals)
      ? payload.subgoals
          .filter(sg => sg && typeof sg.title === 'string' && sg.title.trim())
          .slice(0, 8)
          .map(sg => ({ title: sg.title.trim().slice(0, 100), done: Boolean(sg.done) }))
      : [];
    const verificationNote = [String(payload.verificationNote || '').trim(), deciderNote]
      .filter(Boolean)
      .join(' | ')
      .slice(0, 320);

    const priorTurnsBlock = runtimeStats.sessionTurns.length > 0
      ? 'Ngữ cảnh các câu hội thoại gần nhất trong phiên:\n' +
        runtimeStats.sessionTurns
          .map((t, idx) => `  ${idx + 1}. Người dùng: "${t.userText}" -> Đã chạy: [${t.actionsSummary}] -> Trả lời: "${t.reply}"`)
          .join('\n') + '\n'
      : '';

    const uiaBlock = uiMarks.length > 0
      ? 'Danh sách phần tử tương tác thực tế từ Win32 UIAutomation [#ID]:\n' +
        uiMarks.map(m => `  [#${m.id}] ${m.role}${m.name ? ` "${m.name}"` : ''} @ (${m.x}, ${m.y})`).join('\n') + '\n'
      : '';

    const subgoalBlock = prevSubgoals.length > 0
      ? 'Tiến độ subgoals hiện tại:\n' +
        prevSubgoals.map((sg, idx) => `  ${idx + 1}. [${sg.done ? 'DONE' : 'PENDING'}] ${sg.title}`).join('\n') + '\n'
      : '';

    const recentTacticsBlock = (isContinuous && recentReplies.length > 0)
      ? 'Trạng thái / Chiến thuật các nhịp gần nhất:\n' +
        recentReplies.map(r => `  - ${r}`).join('\n') + '\n'
      : '';

    const verifyBlock = verificationNote
      ? `Kiểm chứng hậu thao tác ngay trước bước này: ${verificationNote}\n`
      : '';

    const stepHeaderLine = isContinuous
      ? `Chế độ: AUTOPILOT TỰ HÀNH LIÊN TỤC (Nhịp #${step}, trần an toàn ${maxSteps}) | Mode: ${settings.executionMode} | Màn hình #${monIdx + 1} (${sw}x${sh})${activeWinTitle ? ` | Cửa sổ Foreground: "${activeWinTitle}"` : ''} | Chuột (0..1000): (${normCurX}, ${normCurY})\n`
      : `Bước: ${step}/${maxSteps} | Mode: ${settings.executionMode} | Màn hình #${monIdx + 1} (${sw}x${sh})${activeWinTitle ? ` | Cửa sổ Foreground: "${activeWinTitle}"` : ''} | Chuột (0..1000): (${normCurX}, ${normCurY})\n`;

    const baseUserPromptText =
      priorTurnsBlock +
      `Yêu cầu hiện tại của người dùng: "${goal}"\n` +
      stepHeaderLine +
      `Lịch sử thao tác gần nhất: ${hist.length ? hist.join(' -> ') : '(nhịp đầu tiên)'}\n` +
      recentTacticsBlock +
      appliedUnverifiedNote +
      verifyBlock +
      subgoalBlock +
      uiaBlock +
      (isContinuous
        ? (step >= maxSteps
            ? 'Đã chạm trần an toàn của phiên tự hành, bắt buộc đặt done=true và tóm tắt trạng thái.'
            : 'CHẾ ĐỘ AUTOPILOT ĐANG BẬT: Giữ `done=false` để tiếp tục liên tục. Nếu đang chờ tải/giao tranh, xuất `wait(3200)` với `done=false`.')
        : (step >= maxSteps ? 'Đây là bước cuối cùng, bắt buộc đặt done=true và tóm tắt kết quả.' : ''));

    // Build KV-cache friendly two-part prefix from SessionMemory + PersistentMemoryStore
    const memRead = persistentMemoryStore.read();
    const memoryMdText = memRead.ok ? memRead.content : '';
    const { part0: systemPart0, part1: systemPart1, epochId } = sessionMemory.buildEpochPrefix(
      AGENT_SYSTEM_PROMPT,
      memoryMdText
    );

    const antiLoop = buildAntiLoopContext(hist, goal, { isContinuous, verificationNote });
    const maxBatchLimit = isContinuous ? MAX_CONTINUOUS_BLOCK_STEPS : MAX_BLOCK_STEPS;
    const earlyDispatched = [];
    let inspectedRawCount = 0;
    let loopBlocked = false;
    let earlyRawConsumed = 0;
    let earlyHalted = false;

    const { controller: llmAbortCtrl, cleanup: cleanupLlmCtrl } = registerInFlightController();
    const onReqClose = () => {
      if (!res.writableEnded) {
        try { llmAbortCtrl.abort(new Error('client_socket_closed')); } catch {}
      }
    };
    req.on('close', onReqClose);

    const reservation = sessionMeter.reserveHttp({
      provider: activeProv.resolvedProvider,
      model: activeProv.resolvedProvider === 'openai-api' ? settings.openaiVisionModel : settings.codexCliModel,
    });
    if (!reservation.ok) {
      req.off('close', onReqClose);
      cleanupLlmCtrl();
      const errPayload = {
        ok: false,
        code: reservation.code || 'ERR_BUDGET_EXCEEDED',
        overBudget: true,
        error: reservation.error || 'Session budget exceeded',
      };
      if (wantNdjsonStream) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ type: 'plan_error', ...errPayload }) + '\n');
      } else {
        sendJson(res, 402, errPayload);
      }
      return;
    }

    if (wantNdjsonStream) {
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
    }

    const onPartialText = wantNdjsonStream
      ? partial => {
          if (res.destroyed || res.writableEnded || runtimeStats.executionEpoch !== stepEpoch) return;
          // Only stream routine actions. Sensitive actions wait for the complete plan.
          if (settings.executionMode !== 'standard' && settings.executionMode !== 'full_access') return;
          const extracted = extractCompletedActionsFromPartialJson(partial);
          while (inspectedRawCount < extracted.length && !earlyHalted && earlyDispatched.length < maxBatchLimit) {
            const cand = extracted[inspectedRawCount];
            const check = antiLoop.filterAction(cand);
            if (check.blocked) {
              loopBlocked = true;
              inspectedRawCount += 1;
              earlyRawConsumed = inspectedRawCount;
              continue;
            }
            if (!check.allowed) {
              inspectedRawCount += 1;
              earlyRawConsumed = inspectedRawCount;
              continue;
            }
            const act = check.normalized;
            // Halt early streaming on wait, query needing grounding, destructive/confirm/blocked, or repeat guard
            if (act.kind === 'wait' || (act.query && act.x === 0 && act.y === 0 && !act.num)) {
              earlyHalted = true;
              break;
            }
            const itemCtx = buildItemSafetyContexts([act], uiMarks)[0] || {};
            const safety = evaluateActionSafety(act, {
              mode: settings.executionMode,
              editable: isEditable,
              ...itemCtx,
            });
            if (!safety.allowed || safety.requiresConfirm || safety.blocked || safety.destructive) {
              earlyHalted = true;
              break;
            }
            if (!repeatGuard.peek(act).allowed) {
              loopBlocked = true;
              earlyHalted = true;
              break;
            }
            inspectedRawCount += 1;
            earlyRawConsumed = inspectedRawCount;
            const outIdx = earlyDispatched.length;
            earlyDispatched.push(act);
            repeatGuard.record(act);
            runtimeStats.earlyStreamActions += 1;
            try {
              res.write(JSON.stringify({ type: 'early_action', index: outIdx, action: act, epoch: stepEpoch }) + '\n');
            } catch {}
          }
        }
      : null;

    try {
      let plan = null;
      let rawPlanText = '';
      let lastUsage = null;
      let lastModel = activeProv.resolvedProvider === 'openai-api' ? settings.openaiVisionModel : settings.codexCliModel;
      let validationFeedback = '';
      const maxAttempts = 3; // 1 initial + up to 2 self-correction retries

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (runtimeStats.executionEpoch !== stepEpoch || llmAbortCtrl.signal.aborted) {
          throw new Error('Execution epoch interrupted');
        }
        const promptForAttempt = validationFeedback
          ? `${baseUserPromptText}\n[SELF-CORRECTION RETRY ${attempt}/2]: Your previous JSON plan was invalid (${validationFeedback}). Return strictly valid JSON matching the schema with at most ${maxBatchLimit} in-bounds actions.`
          : baseUserPromptText;

        const callRes = await callVisionPlannerStream({
          frames,
          focusCrop,
          focusCropLabel,
          systemPart0,
          systemPart1,
          priorMessages: Array.isArray(payload.priorMessages) ? payload.priorMessages : [],
          userPromptText: promptForAttempt,
          epochId,
          onPartialText: attempt === 0 ? onPartialText : null,
          signal: llmAbortCtrl.signal,
        });

        rawPlanText = callRes.text;
        lastUsage = callRes.usage;
        lastModel = callRes.model;

        const parsed = parsePlanJson(rawPlanText);
        if (!parsed) {
          validationFeedback = 'Output was not valid JSON object';
          if (earlyDispatched.length > 0 || attempt === maxAttempts - 1) {
            plan = null;
            break;
          }
          continue;
        }

        // Check batch schema/bounds/size before accepting (skip retry if early actions already streamed)
        const candRaw = Array.isArray(parsed.actions) ? parsed.actions : [];
        const candNorm = candRaw.map(a => normalizeRawAction(a, { isContinuous })).filter(Boolean);
        const schemaCheck = validateActionBatch(candNorm, {
          mode: settings.executionMode,
          editable: isEditable,
          isContinuous,
          itemContexts: buildItemSafetyContexts(candNorm, uiMarks),
        });
        if (!schemaCheck.ok && !schemaCheck.blocked && earlyDispatched.length === 0 && attempt < maxAttempts - 1) {
          validationFeedback = `${schemaCheck.code}: ${schemaCheck.error}`;
          continue;
        }

        plan = parsed;
        break;
      }

      sessionMeter.recordUsage({
        reservationId: reservation.reservationId,
        provider: activeProv.resolvedProvider,
        model: lastModel,
        inputTokens: lastUsage?.prompt_tokens ?? lastUsage?.input_tokens ?? 0,
        cachedInputTokens: lastUsage?.prompt_tokens_details?.cached_tokens ?? lastUsage?.input_tokens_details?.cached_tokens ?? 0,
        outputTokens: lastUsage?.completion_tokens ?? lastUsage?.output_tokens ?? 0,
      });

      if (runtimeStats.executionEpoch !== stepEpoch) {
        const stalePayload = { ok: false, staleEpoch: true, expectedEpoch: runtimeStats.executionEpoch, error: 'Interrupted during planning' };
        if (wantNdjsonStream) {
          res.end(JSON.stringify({ type: 'plan_error', ...stalePayload }) + '\n');
        } else {
          sendJson(res, 409, stalePayload);
        }
        return;
      }

      if (!plan) {
        const errPayload = {
          ok: false,
          error: sanitizeErrorString(`Model did not return valid JSON plan: ${rawPlanText.slice(0, 180)}`),
        };
        if (wantNdjsonStream) {
          res.end(JSON.stringify({ type: 'plan_error', ...errPayload }) + '\n');
        } else {
          sendJson(res, 502, errPayload);
        }
        return;
      }

      const reply = String(plan.reply || '')
        .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

      const outSubgoals = Array.isArray(plan.subgoals)
        ? plan.subgoals
            .filter(sg => sg && typeof sg.title === 'string' && sg.title.trim())
            .slice(0, 8)
            .map(sg => ({ title: sg.title.trim().slice(0, 100), done: Boolean(sg.done) }))
        : prevSubgoals;

      const rawActions = Array.isArray(plan.actions) ? plan.actions.slice(0, maxBatchLimit) : [];
      const freshAntiLoop = buildAntiLoopContext(hist, goal, { isContinuous, verificationNote });
      const remainingCandidates = [];

      for (let idx = earlyRawConsumed; idx < rawActions.length; idx++) {
        const check = freshAntiLoop.filterAction(rawActions[idx]);
        if (check.blocked) {
          loopBlocked = true;
          continue;
        }
        if (check.allowed) {
          const grounded = await resolveActionQueryWithGrounder(check.normalized, {
            frameDataUrl: frames.at(-1) || '',
            width: sw,
            height: sh,
            uiMarks,
          });
          remainingCandidates.push(grounded);
        }
      }

      const cappedRemaining = remainingCandidates.slice(0, Math.max(0, maxBatchLimit - earlyDispatched.length));
      const batchSafety = validateActionBatch(cappedRemaining, {
        mode: settings.executionMode,
        editable: isEditable,
        isContinuous,
        itemContexts: buildItemSafetyContexts(cappedRemaining, uiMarks),
      });

      if (batchSafety.blocked) {
        runtimeStats.safetyBlocks += 1;
        sessionMemory.recordEvent('interrupted', `safety_blocked:${batchSafety.code}`);
        ledgerWriter.append({ event: 'safety_blocked', code: batchSafety.code, reason: batchSafety.error, epoch: stepEpoch }, 'safety');
        broadcastStatus();
        const blockedPayload = {
          ok: true,
          step,
          epoch: stepEpoch,
          blocked: true,
          safetyCode: batchSafety.code,
          safetyReason: batchSafety.error,
          reply: reply || `Đã chặn thao tác theo chế độ an toàn (${settings.executionMode}): ${batchSafety.error}`,
          done: true,
          finishOnSuccess: false,
          continuous: false,
          subgoals: outSubgoals,
          actions: [...earlyDispatched],
          earlyCount: earlyDispatched.length,
          durationMs: Math.max(1, Date.now() - t0),
        };
        if (wantNdjsonStream) {
          res.end(JSON.stringify({ type: 'plan_done', ...blockedPayload }) + '\n');
        } else {
          sendJson(res, 200, blockedPayload);
        }
        return;
      }

      if (batchSafety.requiresConfirm) {
        const firstConfirm = batchSafety.results.find(r => r.status === 'requires_confirm');
        const confirmIdx = firstConfirm?.index ?? 0;
        const confirmAct = cappedRemaining[confirmIdx];
        const confirmReason = firstConfirm?.error || 'Action requires physical confirmation';
        const presentationId = batchSafety.presentationId || randomUUID();
        runtimeStats.pendingConfirm = {
          presentationId,
          action: confirmAct,
          actions: cappedRemaining.slice(confirmIdx),
          epoch: stepEpoch,
          reason: confirmReason,
          code: batchSafety.code,
          createdAt: new Date().toISOString(),
        };
        ledgerWriter.append(
          { event: 'confirm_required', presentationId, code: batchSafety.code, action: confirmAct, epoch: stepEpoch },
          'safety'
        );
        broadcastSseEvent('confirm_required', {
          presentationId,
          action: confirmAct,
          reason: confirmReason,
          code: batchSafety.code,
          epoch: stepEpoch,
        });
        broadcastStatus();

        const confirmPayload = {
          ok: true,
          step,
          epoch: stepEpoch,
          requiresConfirm: true,
          presentationId,
          action: confirmAct,
          reason: confirmReason,
          code: batchSafety.code,
          reply: reply || `Cần xác nhận vật lý trước khi thực hiện: ${confirmReason}`,
          done: false,
          finishOnSuccess: false,
          continuous: isContinuous,
          subgoals: outSubgoals,
          actions: [...earlyDispatched],
          earlyCount: earlyDispatched.length,
          durationMs: Math.max(1, Date.now() - t0),
        };
        if (wantNdjsonStream) {
          res.write(
            JSON.stringify({
              type: 'confirm_required',
              presentationId,
              action: confirmAct,
              reason: confirmReason,
              code: batchSafety.code,
              epoch: stepEpoch,
            }) + '\n'
          );
          res.end(JSON.stringify({ type: 'plan_done', ...confirmPayload }) + '\n');
        } else {
          sendJson(res, 200, confirmPayload);
        }
        return;
      }

      const actions = [...earlyDispatched];
      if (batchSafety.ok && batchSafety.allowed) {
        for (const act of cappedRemaining) {
          const rep = repeatGuard.record(act);
          if (rep.blocked) {
            loopBlocked = true;
            runtimeStats.safetyBlocks += 1;
            continue;
          }
          actions.push(act);
        }
      }

      const nonWaitActions = actions.filter(a => a.kind !== 'wait');
      const onlyOpen = nonWaitActions.length > 0 && nonWaitActions.every(a => a.kind === 'open');
      const hasMultiStepIntent =
        isContinuous ||
        /\b(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then|soạn|gửi|điền|viết|bấm\s+vào|chọn|phát\s+bài)\b/iu.test(goal) ||
        outSubgoals.some(sg => !sg.done);
      let done = Boolean(plan.done);
      if (isContinuous) {
        if (step >= maxSteps) done = true;
        if (!done && actions.length === 0) {
          actions.push(makeAction('wait', { num: 2800 }));
        }
      } else if (step >= maxSteps || loopBlocked || nonWaitActions.length === 0 || (onlyOpen && !hasMultiStepIntent)) {
        done = true;
      }
      const finalActions = (!isContinuous && done && earlyDispatched.length === 0) ? nonWaitActions : actions;
      const finishOnSuccess = Boolean(plan.finish_on_success) || (done && !isContinuous && finalActions.length > 0);
      const durationMs = Math.max(1, Date.now() - t0);

      recordSessionTurn(goal, reply, finalActions);
      sessionMemory.recordEvent(done ? 'completed' : 'action', `${goal} -> ${reply || finalActions.map(a => a.kind).join(',')}`);
      ledgerWriter.recordMetric({
        event: 'agent_step',
        step,
        epoch: stepEpoch,
        done,
        finishOnSuccess,
        actionsCount: finalActions.length,
        latency_ms: durationMs,
      });

      if (runtimeStats.lastItem && runtimeStats.lastItem.text === goal) {
        runtimeStats.lastItem.reply = reply || runtimeStats.lastItem.reply;
        runtimeStats.lastItem.mode = 'agent';
        runtimeStats.lastItem.durationMs = (runtimeStats.lastItem.durationMs || 0) + durationMs;
      } else if (step === 1) {
        const item = {
          at: new Date().toISOString(),
          text: goal,
          reply,
          mode: 'agent',
          audioSec: speculativeAudioSec,
          durationMs,
        };
        runtimeStats.totalCount += 1;
        runtimeStats.lastItem = item;
        runtimeStats.recentItems.unshift(item);
        if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
      }
      broadcastStatus();

      const donePayload = {
        ok: true,
        step,
        epoch: stepEpoch,
        reply,
        done,
        finishOnSuccess,
        continuous: isContinuous,
        subgoals: outSubgoals,
        actions: finalActions,
        earlyCount: earlyDispatched.length,
        durationMs,
      };

      if (wantNdjsonStream) {
        res.end(JSON.stringify({ type: 'plan_done', ...donePayload }) + '\n');
      } else {
        sendJson(res, 200, donePayload);
      }
    } catch (err) {
      sessionMeter.releaseReservation(reservation.reservationId);
      const errMsg = sanitizeErrorString(err?.message || 'Agent execution failed');
      ledgerWriter.append({ event: 'agent_step_error', error: errMsg, epoch: stepEpoch }, 'errors');
      if (!res.writableEnded) {
        if (wantNdjsonStream) {
          res.end(JSON.stringify({ type: 'plan_error', ok: false, epoch: stepEpoch, error: errMsg }) + '\n');
        } else {
          sendJson(res, 502, { ok: false, epoch: stepEpoch, error: errMsg });
        }
      }
    } finally {
      req.off('close', onReqClose);
      cleanupLlmCtrl();
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.on('listening', () => {
  if (settings.sttEngine === 'phowhisper') phoWhisper.start();
});
server.on('close', () => phoWhisper.stop());

function shutdownGracefully() {
  phoWhisper.stop();
  for (const ctrl of inFlightControllers) {
    try { ctrl.abort(new Error('server_shutdown')); } catch {}
  }
  inFlightControllers.clear();
  try { pipeServer?.close(); } catch {}
  try { server.close(); } catch {}
}

process.on('SIGINT', () => {
  shutdownGracefully();
  process.exit(0);
});
process.on('SIGTERM', () => {
  shutdownGracefully();
  process.exit(0);
});

const isMainModule =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  server.listen(PORT, HOST, () => {
    try { writeFileSync(PID_PATH, String(process.pid), 'ascii'); } catch {}
    try { writeFileSync(TOKEN_PATH, CONTROL_TOKEN, { encoding: 'ascii', mode: 0o600 }); } catch {}
    pipeServer = startNamedPipeServer();
    console.log(`[skydive-desktop-agent v${APP_VERSION}] listening on http://${HOST}:${PORT}`);
  });
}

export { server, buildStatusPayload, interruptSession, handleDesktopObserve, handleDesktopAct, handleOverlayAnnotate, handleSessionResume };
