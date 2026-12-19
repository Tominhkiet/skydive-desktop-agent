import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const DATA_DIR = process.env.SKYDIVE_DATA_DIR ? resolve(process.env.SKYDIVE_DATA_DIR) : join(ROOT_DIR, 'data');
const PUBLIC_INDEX = join(ROOT_DIR, 'public', 'index.html');
const SETTINGS_PATH = join(DATA_DIR, 'settings.local.json');
const PID_PATH = join(DATA_DIR, 'server.pid');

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
const APP_VERSION = '1.0.0';
const INSTANCE_ID = randomBytes(8).toString('hex');
const CONTROL_TOKEN = randomBytes(24).toString('base64url');

const VALID_PROVIDERS = new Set(['auto', 'openai-api', 'codex-cli']);
const VALID_HOTKEYS = new Set(['F9', 'Ctrl+Shift+Space', 'Alt+Q', 'Alt+Backquote']);
const VALID_MODES = new Set(['agent', 'paste', 'ask']);

const DEFAULT_SETTINGS = {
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
};

function loadSettings() {
  const merged = { ...DEFAULT_SETTINGS };
  if (existsSync(SETTINGS_PATH)) {
    try {
      const saved = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      if (saved && typeof saved === 'object') {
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
      }
    } catch {}
  }
  return merged;
}

let settings = loadSettings();

function saveSettings() {
  try {
    writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf8');
  } catch {}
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
  totalCount: 0,
  totalAudioSec: 0,
  lastItem: null,
  recentItems: [],
  sessionTurns: [],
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
      sttLanguage: settings.sttLanguage,
    },
    hotkeyEnabled: settings.hotkeyEnabled,
    hotkeyPreset: settings.hotkeyPreset,
    voiceMode: settings.voiceMode,
    voiceAutoEnter: settings.voiceAutoEnter,
    stats: {
      totalCount: runtimeStats.totalCount,
      totalAudioSec: runtimeStats.totalAudioSec,
      lastItem: runtimeStats.lastItem,
      recentItems: runtimeStats.recentItems,
      sessionTurns: runtimeStats.sessionTurns,
    },
  };
}

function broadcastStatus() {
  if (sseClients.size === 0) return;
  const msg = `data: ${JSON.stringify(buildStatusPayload())}\n\n`;
  for (const res of sseClients) {
    if (res.destroyed || res.writableEnded) {
      sseClients.delete(res);
      continue;
    }
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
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

function verifyToken(req) {
  const tok = String(req.headers['x-skydive-token'] || '').trim();
  return tok.length > 0 && tok === CONTROL_TOKEN;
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
  'Ra lệnh điều khiển máy tính Windows bằng tiếng Việt: mở Gmail, mở YouTube, Facebook, Zalo, Messenger, Discord, GitHub, ChatGPT, Google, Chrome, Edge, VS Code, Notepad, Terminal, File Explorer, bấm vào, cuộn xuống, cuộn lên, đóng tab, tìm kiếm, cho tao, giúp tao.';

export function normalizeTranscriptText(rawText, lang = 'vi') {
  let text = String(rawText || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (
    lower.includes('ra lệnh điều khiển máy tính windows bằng tiếng việt') ||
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
      .replace(/\b(?:theo\s+bao|cháu\s+tao)\s+(nha|nhé|đi)\b/giu, 'cho tao $1')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return text;
}

const CODEX_CHATGPT_ORIGIN = (process.env.SKYDIVE_CODEX_ORIGIN || 'https://chatgpt.com').replace(/\/+$/, '');

async function transcribeAudioBuffer(rawBuf, blobType, fileExt) {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`. Hãy mở Control Panel (:17890) để cấu hình.');
  }
  const lang = settings.sttLanguage || 'vi';
  const promptHint = lang.startsWith('vi') ? STT_VI_PROMPT : '';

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
        signal: AbortSignal.timeout(25_000),
      });
      const raw = await resp.text();
      if (resp.status === 200) {
        const j = JSON.parse(raw || '{}');
        return normalizeTranscriptText(j.text, lang);
      }
      lastErr = `STT HTTP ${resp.status}: ${raw.slice(0, 200)}`;
      if (resp.status !== 400 && resp.status !== 404) break;
    }
    throw new Error(lastErr || 'Lỗi gọi /audio/transcriptions');
  }

  // codex-cli OAuth provider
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
      'User-Agent': 'skydive-desktop-agent/1.0.0',
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: fd,
    signal: AbortSignal.timeout(25_000),
  });
  const raw = await resp.text();
  if (resp.status !== 200) {
    throw new Error(`Codex CLI Transcribe HTTP ${resp.status}: ${raw.slice(0, 200)}`);
  }
  const j = JSON.parse(raw || '{}');
  return normalizeTranscriptText(j.text, lang);
}

const AGENT_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'done', 'actions'],
  properties: {
    reply: { type: 'string' },
    done: { type: 'boolean' },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'x', 'y', 'toX', 'toY', 'arg', 'num'],
        properties: {
          kind: {
            type: 'string',
            enum: ['click', 'right_click', 'double_click', 'move', 'drag', 'scroll', 'type', 'type_enter', 'key', 'open', 'wait'],
          },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          arg: { type: 'string' },
          num: { type: 'integer' },
        },
      },
    },
  },
};

const AGENT_SYSTEM_PROMPT =
  'Bạn là Skydive Desktop Computer-Use Agent thời gian thực trên Windows. Nhìn khung hình màn hình trực tiếp và thao tác chính xác theo giọng nói của người dùng.\n' +
  '- Trả về DUY NHẤT một JSON object hợp lệ theo cấu trúc: {"reply": string, "done": boolean, "actions": [{"kind": string, "x": number, "y": number, "toX": number, "toY": number, "arg": string, "num": number}]}.\n' +
  '- Tọa độ chuẩn hóa: x từ 0 (trái) đến 1000 (phải), y từ 0 (trên) đến 1000 (dưới).\n' +
  '- Ý nghĩa các action (trường không dùng điền mặc định x=0, y=0, toX=0, toY=0, arg="", num=0):\n' +
  '  + open: mở thẳng URL hoặc ứng dụng trong arg (ví dụ "https://www.youtube.com/", "https://mail.google.com/", "notepad.exe"). Khi dùng open để mở web/app, BẮT BUỘC đặt done=true ngay ở Bước 1 (KHÔNG thêm wait và KHÔNG đặt done=false trừ khi người dùng yêu cầu rõ bước thao tác thứ hai bên trong trang đó).\n' +
  '  + click / right_click / double_click / move: dùng x, y.\n' +
  '  + drag: kéo từ x, y tới toX, toY.\n' +
  '  + scroll: đặt x, y tại vùng cuộn, num âm (như -5) để cuộn xuống dưới, num dương (như 5) để cuộn lên trên.\n' +
  '  + type / type_enter: dán chuỗi Unicode trong arg (type_enter tự nhấn Enter ngay sau khi nhập).\n' +
  '  + key: nhấn tổ hợp phím trong arg (ví dụ "ctrl+l", "ctrl+t", "ctrl+w", "enter", "esc", "space").\n' +
  '  + wait: chờ num mili-giây.\n' +
  '- QUY TẮC NGỮ CẢNH & CHỐNG LẶP VÒNG:\n' +
  '  + Luôn đọc phần "Ngữ cảnh các câu hội thoại gần nhất trong phiên" để hiểu mạch nói chuyện liên tiếp ("nó", "mở chưa?", "mở lại đi", "cái đầu tiên").\n' +
  '  + TUYỆT ĐỐI KHÔNG bấm "win+tab", "ctrl+alt+tab", "alt+tab" hay click dò bừa vào ứng dụng không liên quan.\n' +
  '  + Nếu chỉ là câu hỏi/trò chuyện hoặc nhìn màn hình kiểm tra, trả actions=[] và done=true, trả lời ngắn gọn, không dùng biểu tượng cảm xúc trong reply.';

async function runTextAsk(questionText) {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`.');
  }
  const sys = 'Trả lời trực diện, rõ ràng và súc tích bằng tiếng Việt cho câu hỏi giọng nói của người dùng (không dùng biểu tượng cảm xúc).';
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
      signal: AbortSignal.timeout(40_000),
    });
    const raw = await resp.text();
    if (resp.status !== 200) throw new Error(`API HTTP ${resp.status}: ${raw.slice(0, 200)}`);
    const j = JSON.parse(raw);
    return String(j?.choices?.[0]?.message?.content || '').trim() || null;
  }

  // codex-cli OAuth standard streaming responses call
  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/codex/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      Originator: 'Codex Desktop',
      'User-Agent': 'skydive-desktop-agent/1.0.0',
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: JSON.stringify({
      model: settings.codexCliModel || 'gpt-5-codex',
      instructions: sys,
      stream: true,
      store: false,
      input: [{ role: 'user', content: [{ type: 'input_text', text: questionText }] }],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const sseRaw = await resp.text();
  if (resp.status !== 200) throw new Error(`Codex CLI HTTP ${resp.status}: ${sseRaw.slice(0, 200)}`);
  return extractTextFromSse(sseRaw);
}

function extractTextFromSse(sseRaw) {
  let acc = '';
  let doneText = null;
  for (const line of String(sseRaw || '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const d = line.slice(5).trim();
    if (!d || d === '[DONE]') continue;
    try {
      const ev = JSON.parse(d);
      if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') acc += ev.delta;
      else if (ev?.type === 'response.output_text.done' && typeof ev.text === 'string') doneText = ev.text;
    } catch {}
  }
  return String(doneText ?? acc).trim();
}

async function callVisionPlanner(frames, userPromptText) {
  const prov = resolveActiveProvider();
  if (!prov.ready) {
    throw new Error('Chưa cấu hình API Key hoặc đăng nhập `codex login`. Hãy mở http://127.0.0.1:' + PORT + '/ để cài đặt.');
  }

  if (prov.resolvedProvider === 'openai-api') {
    const base = settings.openaiBaseUrl.replace(/\/+$/, '');
    const content = [];
    if (frames.length === 2) {
      content.push({ type: 'text', text: '[Khung hình màn hình trước đó để nhận diện chuyển động]:' });
      content.push({ type: 'image_url', image_url: { url: frames[0], detail: 'low' } });
      content.push({ type: 'text', text: '[Khung hình trực tiếp hiện tại (vòng tròn tâm đỏ là vị trí trỏ chuột)]:' });
      content.push({ type: 'image_url', image_url: { url: frames[1], detail: 'high' } });
    } else if (frames.length === 1) {
      content.push({ type: 'text', text: '[Khung hình trực tiếp hiện tại (vòng tròn tâm đỏ là vị trí trỏ chuột)]:' });
      content.push({ type: 'image_url', image_url: { url: frames[0], detail: 'high' } });
    }
    content.push({ type: 'text', text: userPromptText });

    const resp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: settings.openaiVisionModel || 'gpt-4.1-mini',
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: AGENT_SYSTEM_PROMPT },
          { role: 'user', content },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const raw = await resp.text();
    if (resp.status !== 200) {
      throw new Error(`Vision API HTTP ${resp.status}: ${raw.slice(0, 220)}`);
    }
    const parsed = JSON.parse(raw);
    return String(parsed?.choices?.[0]?.message?.content || '').trim();
  }

  // codex-cli OAuth provider
  const userContent = [];
  if (frames.length === 2) {
    userContent.push({ type: 'input_text', text: '[Khung hình màn hình trước đó để nhận diện chuyển động]:' });
    userContent.push({ type: 'input_image', image_url: frames[0], detail: 'low' });
    userContent.push({ type: 'input_text', text: '[Khung hình trực tiếp hiện tại (vòng tròn tâm đỏ là vị trí trỏ chuột)]:' });
    userContent.push({ type: 'input_image', image_url: frames[1], detail: 'high' });
  } else if (frames.length === 1) {
    userContent.push({ type: 'input_text', text: '[Khung hình trực tiếp hiện tại (vòng tròn tâm đỏ là vị trí trỏ chuột)]:' });
    userContent.push({ type: 'input_image', image_url: frames[0], detail: 'high' });
  }
  userContent.push({ type: 'input_text', text: userPromptText });

  const resp = await fetch(`${CODEX_CHATGPT_ORIGIN}/backend-api/codex/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${prov.cliAuth.accessToken}`,
      Originator: 'Codex Desktop',
      'User-Agent': 'skydive-desktop-agent/1.0.0',
      ...(prov.cliAuth.accountId ? { 'ChatGPT-Account-Id': prov.cliAuth.accountId } : {}),
    },
    body: JSON.stringify({
      model: settings.codexCliModel || 'gpt-5-codex',
      instructions: AGENT_SYSTEM_PROMPT,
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
      input: [{ role: 'user', content: userContent }],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const sseRaw = await resp.text();
  if (resp.status !== 200) {
    throw new Error(`Codex CLI Agent HTTP ${resp.status}: ${sseRaw.slice(0, 220)}`);
  }
  return extractTextFromSse(sseRaw);
}

function recordSessionTurn(userText, replyStr, actList) {
  const nowMs = Date.now();
  runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => t && nowMs - (t.atMs || 0) <= 20 * 60_000).slice(-8);
  const actSum = Array.isArray(actList) && actList.length > 0
    ? actList.map(a => `${a.kind}(${a.arg || `${a.x},${a.y}`})`).join(', ')
    : 'none';
  const prev = runtimeStats.sessionTurns.at(-1);
  if (prev && prev.userText === userText && nowMs - prev.atMs < 8_000) {
    prev.reply = replyStr || prev.reply;
    if (actSum !== 'none') prev.actionsSummary = actSum;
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

function tryInstantFastPath(goal) {
  const cleanGoal = String(goal || '')
    .replace(/^[\s,\.\!\?\-]+|[\s,\.\!\?\-]+$/g, '')
    .replace(/^(?:alo|ê|ơi|này|ok|oke|rồi\s+ok|rồi\s+oke|rồi|hãy|làm\s+ơn|ý\s+là|mày(?:\s+ơi)?|please)\s*,?\s*/iu, '')
    .replace(/\b(mở|lên|vào|vô|bật|open)\s*,\s*/giu, '$1 ')
    .trim();

  if (!cleanGoal) return null;
  if (/(?:chưa|sao\s+không|đâu\s+rồi|nãy\s+giờ)\s*$/iu.test(cleanGoal)) return null;
  if (/(?:^|\s)(?:sau\s+đó|xong\s+rồi|tiếp\s+theo|bấm|click|nhấn|đóng|tắt|cuộn|kéo|then)(?:\s|$)/iu.test(cleanGoal)) return null;

  const directSiteMap = {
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
    notepad: ['notepad.exe', 'Notepad'],
    calculator: ['calc.exe', 'Calculator'],
    'máy tính': ['calc.exe', 'Calculator'],
    explorer: ['explorer.exe', 'File Explorer'],
    'file explorer': ['explorer.exe', 'File Explorer'],
  };

  const mDirect = cleanGoal.match(
    /^(?:(?:ý\s+là\s+)?(?:mày\s+)?(?:mở|lên|vào|vô|bật|open)(?:\s+lại)?(?:\s+trang|\s+web|\s+ứng\s+dụng|\s+app)?\s+)?(youtube|gmail|email|mail|google|facebook|zalo|messenger|github|chatgpt|tiktok|discord|notepad|calculator|máy\s+tính|explorer|file\s+explorer)(?:\s+email)?(?:\s+(?:lên|ngay|liền|cho\s+tao|giúp\s+tao|giùm\s+tao|dùm\s+tao|cho\s+mình|nha|nhé|đi|với|coi|now|please))*$/iu
  );
  if (mDirect) {
    const key = mDirect[1].toLowerCase().replace(/\s+/g, ' ');
    const hit = directSiteMap[key];
    if (hit) {
      return {
        reply: `Đã mở ${hit[1]} lên trước màn hình cho bạn.`,
        actions: [{ kind: 'open', x: 0, y: 0, toX: 0, toY: 0, arg: hit[0], num: 0 }],
      };
    }
  }

  const mSearch = cleanGoal.match(
    /^(?:mày\s+)?(?:mở|lên|vào|vô|open)\s+(youtube|google)\s+(?:tìm(?:\s+kiếm)?|search|kiếm|mở|nghe|xem|for)\s+(.+?)(?:\s+(?:cho\s+tao|giúp\s+tao|dùm\s+tao|nha|nhé|đi))?$/iu
  );
  if (mSearch && mSearch[2].trim().length >= 2) {
    const eng = mSearch[1].toLowerCase();
    const q = mSearch[2].trim();
    const url = eng === 'youtube'
      ? `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`
      : `https://www.google.com/search?q=${encodeURIComponent(q)}`;
    return {
      reply: `Đã mở ${eng === 'youtube' ? 'YouTube' : 'Google'} tìm "${q}".`,
      actions: [{ kind: 'open', x: 0, y: 0, toX: 0, toY: 0, arg: url, num: 0 }],
    };
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathOnly = urlObj.pathname;

  if (req.method === 'GET' && (pathOnly === '/' || pathOnly === '/index.html')) {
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

  if (req.method === 'GET' && pathOnly === '/health') {
    sendJson(res, 200, { ok: true, service: 'skydive-desktop-agent', version: APP_VERSION, instance: INSTANCE_ID, port: PORT });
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

  if (req.method === 'POST' && pathOnly === '/api/settings') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    let body = {};
    try {
      const raw = await readBodyBuffer(req, 64 * 1024);
      body = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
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

    saveSettings();
    broadcastStatus();
    sendJson(res, 200, buildStatusPayload());
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/session/clear') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    runtimeStats.sessionTurns = [];
    runtimeStats.recentItems = [];
    runtimeStats.lastItem = null;
    broadcastStatus();
    sendJson(res, 200, buildStatusPayload());
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/voice/transcribe') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    const t0 = Date.now();
    let rawBuf;
    try {
      rawBuf = await readBodyBuffer(req);
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: err?.message || 'Failed to read audio payload' });
      return;
    }
    if (!rawBuf || rawBuf.length < 128) {
      sendJson(res, 400, { error: 'Audio payload too short' });
      return;
    }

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
      const cleanText = await transcribeAudioBuffer(rawBuf, blobType, fileExt);
      let replyText = null;
      if (effMode === 'ask' && cleanText.length > 0) {
        replyText = await runTextAsk(cleanText);
        if (replyText) replyText = replyText.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '').trim();
      }

      const durationMs = Math.max(1, Date.now() - t0);
      if (cleanText.length > 0) {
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

      sendJson(res, 200, {
        ok: true,
        text: cleanText,
        reply: replyText,
        mode: effMode,
        autoEnter: settings.voiceAutoEnter,
        audioSec,
        durationMs,
      });
    } catch (err) {
      sendJson(res, 502, { error: err?.message || 'Transcription failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathOnly === '/api/voice/agent-step') {
    if (!verifyToken(req)) { sendJson(res, 403, { error: 'Invalid control token' }); return; }
    const t0 = Date.now();
    let payload = {};
    try {
      const raw = await readBodyBuffer(req);
      payload = JSON.parse(raw.toString('utf8') || '{}') || {};
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    const goal = String(payload.goal || '').trim();
    if (!goal) {
      sendJson(res, 400, { error: 'Missing goal' });
      return;
    }

    const step = Math.max(1, Math.min(4, Number(payload.step) || 1));
    const maxSteps = Math.max(1, Math.min(4, Number(payload.maxSteps) || 3));

    const nowMs = Date.now();
    runtimeStats.sessionTurns = runtimeStats.sessionTurns.filter(t => t && nowMs - (t.atMs || 0) <= 20 * 60_000).slice(-8);

    if (step === 1) {
      const fastHit = tryInstantFastPath(goal);
      if (fastHit) {
        const fastDur = Math.max(1, Date.now() - t0);
        recordSessionTurn(goal, fastHit.reply, fastHit.actions);
        if (runtimeStats.lastItem && runtimeStats.lastItem.text === goal) {
          runtimeStats.lastItem.reply = fastHit.reply;
          runtimeStats.lastItem.mode = 'agent';
          runtimeStats.lastItem.durationMs = (runtimeStats.lastItem.durationMs || 0) + fastDur;
        } else {
          const item = { at: new Date().toISOString(), text: goal, reply: fastHit.reply, mode: 'agent', audioSec: 0, durationMs: fastDur };
          runtimeStats.totalCount += 1;
          runtimeStats.lastItem = item;
          runtimeStats.recentItems.unshift(item);
          if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
        }
        broadcastStatus();
        sendJson(res, 200, {
          ok: true,
          step: 1,
          reply: fastHit.reply,
          done: true,
          fastPath: true,
          actions: fastHit.actions,
          durationMs: fastDur,
        });
        return;
      }
    }

    const sw = Math.max(320, Number(payload.screenWidth) || 1920);
    const sh = Math.max(240, Number(payload.screenHeight) || 1080);
    const normCurX = Math.max(0, Math.min(1000, Math.round(((Number(payload.cursorX) || 0) / sw) * 1000)));
    const normCurY = Math.max(0, Math.min(1000, Math.round(((Number(payload.cursorY) || 0) / sh) * 1000)));
    const frames = Array.isArray(payload.frames)
      ? payload.frames.filter(f => typeof f === 'string' && f.startsWith('data:image/')).slice(-2)
      : [];
    const hist = Array.isArray(payload.history)
      ? payload.history.map(x => String(x || '').trim()).filter(Boolean).slice(-6)
      : [];

    const priorTurnsBlock = runtimeStats.sessionTurns.length > 0
      ? 'Ngữ cảnh các câu hội thoại gần nhất trong phiên (dùng để hiểu mạch nói chuyện liên tiếp như "nó", "mở chưa?", "mở lại", "cái đầu tiên"):\n' +
        runtimeStats.sessionTurns
          .map((t, idx) => `  ${idx + 1}. Người dùng: "${t.userText}" -> Đã chạy: [${t.actionsSummary}] -> Trả lời: "${t.reply}"`)
          .join('\n') + '\n'
      : '';

    const userPromptText =
      priorTurnsBlock +
      `Yêu cầu hiện tại của người dùng: "${goal}"\n` +
      `Bước: ${step}/${maxSteps} | Độ phân giải thật: ${sw}x${sh} | Tọa độ chuột hiện tại (thang 0..1000): (${normCurX}, ${normCurY})\n` +
      `Lịch sử thao tác trong câu này: ${hist.length ? hist.join(' -> ') : '(bước đầu tiên)'}\n` +
      (step >= maxSteps ? 'Đây là bước cuối cùng, bắt buộc đặt done=true và tóm tắt kết quả.' : '');

    try {
      const rawPlanText = await callVisionPlanner(frames, userPromptText);
      let plan = null;
      try {
        plan = JSON.parse(rawPlanText);
      } catch {
        const m = rawPlanText.match(/\{[\s\S]*\}/);
        if (m) {
          try { plan = JSON.parse(m[0]); } catch {}
        }
      }
      if (!plan || typeof plan !== 'object') {
        sendJson(res, 502, { error: 'Model did not return valid JSON plan', raw: rawPlanText.slice(0, 220) });
        return;
      }

      const reply = String(plan.reply || '')
        .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      const rawActions = Array.isArray(plan.actions) ? plan.actions.slice(0, 6) : [];

      const prevClicks = [];
      const prevKeys = new Set();
      const prevOpens = new Set();
      const histText = hist.join(' | ');
      for (const cm of histText.matchAll(/(?:double_click|right_click|click)\((\d+),(\d+)\)/gi)) {
        prevClicks.push([Number(cm[1]), Number(cm[2])]);
      }
      for (const km of histText.matchAll(/key\(([^)]+)\)/gi)) {
        prevKeys.add(km[1].trim().toLowerCase());
      }
      for (const om of histText.matchAll(/open\(([^)]+)\)/gi)) {
        prevOpens.add(om[1].trim().toLowerCase().replace(/\/+$/, ''));
      }

      let loopBlocked = false;
      const actions = [];
      for (const a of rawActions) {
        if (!a || typeof a !== 'object') continue;
        const k = String(a.kind || '').trim().toLowerCase();
        const argVal = String(a.arg || '').trim();
        if (k === 'key') {
          const kl = argVal.toLowerCase();
          if ((kl === 'win+tab' || kl === 'ctrl+alt+tab') && (hist.length > 0 || !/\b(?:task\s*view|cửa\s+sổ)\b/i.test(goal))) {
            loopBlocked = true;
            continue;
          }
          if (prevKeys.has(kl)) {
            loopBlocked = true;
            continue;
          }
        } else if (k === 'open') {
          const ol = argVal.toLowerCase().replace(/\/+$/, '');
          if (ol && prevOpens.has(ol)) {
            loopBlocked = true;
            continue;
          }
        } else if (k === 'click' || k === 'double_click' || k === 'right_click') {
          const ax = Number(a.x) || 0;
          const ay = Number(a.y) || 0;
          if (prevClicks.some(([px, py]) => Math.hypot(ax - px, ay - py) <= 28)) {
            loopBlocked = true;
            continue;
          }
        }
        actions.push({
          kind: k,
          x: Number(a.x) || 0,
          y: Number(a.y) || 0,
          toX: Number(a.toX) || 0,
          toY: Number(a.toY) || 0,
          arg: argVal,
          num: Math.trunc(Number(a.num) || 0),
        });
      }

      const nonWaitActions = actions.filter(a => a.kind !== 'wait');
      const onlyOpen = nonWaitActions.length > 0 && nonWaitActions.every(a => a.kind === 'open');
      const hasMultiStepIntent = /\b(?:rồi|sau\s+đó|xong\s+rồi|tiếp\s+theo|then)\b/i.test(goal);
      let done = Boolean(plan.done);
      if (step >= maxSteps || loopBlocked || nonWaitActions.length === 0 || (onlyOpen && !hasMultiStepIntent)) {
        done = true;
      }
      const finalActions = done ? nonWaitActions : actions;
      const durationMs = Math.max(1, Date.now() - t0);

      recordSessionTurn(goal, reply, finalActions);
      if (runtimeStats.lastItem && runtimeStats.lastItem.text === goal) {
        runtimeStats.lastItem.reply = reply || runtimeStats.lastItem.reply;
        runtimeStats.lastItem.mode = 'agent';
        runtimeStats.lastItem.durationMs = (runtimeStats.lastItem.durationMs || 0) + durationMs;
      } else if (step === 1) {
        const item = { at: new Date().toISOString(), text: goal, reply, mode: 'agent', audioSec: 0, durationMs };
        runtimeStats.totalCount += 1;
        runtimeStats.lastItem = item;
        runtimeStats.recentItems.unshift(item);
        if (runtimeStats.recentItems.length > 12) runtimeStats.recentItems.length = 12;
      }
      broadcastStatus();

      sendJson(res, 200, {
        ok: true,
        step,
        reply,
        done,
        actions: finalActions,
        durationMs,
      });
    } catch (err) {
      sendJson(res, 502, { error: err?.message || 'Agent execution failed' });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  try { writeFileSync(PID_PATH, String(process.pid), 'ascii'); } catch {}
  console.log(`[skydive-desktop-agent v${APP_VERSION}] listening on http://${HOST}:${PORT}`);
});
