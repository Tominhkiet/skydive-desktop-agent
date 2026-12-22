import { randomUUID } from 'node:crypto';

export const EXECUTION_MODES = Object.freeze(['standard', 'step_confirm', 'guide', 'full_access']);

export const MAX_BLOCK_STEPS = 3;
export const MAX_CONTINUOUS_BLOCK_STEPS = 6;
export const REPEAT_CLICK_RADIUS_NORM = 0.008;
export const REPEAT_MAX_IDENTICAL = 3;
export const PROGRESS_STALL_LIMIT = 3;
export const VERIFY_BUDGET_LIMIT = 3;

export const VALID_ACTION_KINDS = Object.freeze([
  'open',
  'rotate_display',
  'click',
  'click_id',
  'double_click',
  'right_click',
  'drag',
  'type',
  'type_enter',
  'key',
  'scroll',
  'move',
  'wait',
]);

const VALID_KIND_SET = new Set(VALID_ACTION_KINDS);

const GENERIC_ELECTRON_OR_BROWSER_CLASSES = [
  'chrome_renderwidgethosthwnd',
  'mozillawindowclass',
];

const DEDICATED_BROWSER_CLASSES = new Set([
  'ieframe',
  'operawindowclass',
  'safariwindow',
]);

const BROWSER_TITLE_SUFFIXES = [
  '- google chrome',
  '- microsoft edge',
  '- brave',
  '- opera',
  '- vivaldi',
  '- arc',
  '- chromium',
  '\u2014 mozilla firefox',
  '\u2013 mozilla firefox',
  '- mozilla firefox',
  '| firefox',
];

const BROWSER_STANDALONE_TITLES = new Set([
  'google chrome',
  'microsoft edge',
  'brave',
  'opera',
  'vivaldi',
  'arc',
  'chromium',
  'mozilla firefox',
  'firefox',
]);

const DESTRUCTIVE_SINGLE_KEYS = new Set([
  'delete',
  'del',
  'enter',
  'return',
  'kp_enter',
  'numpadenter',
]);

const DESTRUCTIVE_KEY_CHORDS = new Set([
  'ctrl+w',
  'ctrl+shift+w',
  'ctrl+q',
  'ctrl+shift+q',
  'alt+f4',
  'ctrl+f4',
  'meta+w',
  'meta+q',
]);

const BACKSPACE_KEYS = new Set(['backspace', 'back', 'bksp']);

const MODIFIER_ALIASES = new Map([
  ['control', 'ctrl'],
  ['ctl', 'ctrl'],
  ['ctrl', 'ctrl'],
  ['alt', 'alt'],
  ['option', 'alt'],
  ['opt', 'alt'],
  ['shift', 'shift'],
  ['cmd', 'meta'],
  ['command', 'meta'],
  ['meta', 'meta'],
  ['super', 'meta'],
  ['win', 'meta'],
  ['windows', 'meta'],
]);

const CONTROL_CHAR_REGEX = /[\r\n\x08\x7f\x00]/;

const DESTRUCTIVE_COMMANDS = Object.freeze([
  'rm',
  'rmdir',
  'del',
  'erase',
  'shred',
  'unlink',
  'mkfs',
  'dd',
  'wipefs',
  'truncate',
  'remove-item',
  'diskpart',
  'icacls',
  'chmod',
  'chown',
  'chgrp',
  'setfacl',
  'grant',
  'revoke',
  'format',
]);

const DESTRUCTIVE_COMMAND_SET = new Set(DESTRUCTIVE_COMMANDS);

const UNAMBIGUOUS_INLINE_COMMANDS = [
  'remove-item',
  'diskpart',
  'icacls',
  'wipefs',
  'setfacl',
  'shred',
  'mkfs',
  'format-volume',
  'clear-disk',
];

const SHELL_WRAPPER_TOKENS = new Set([
  'sudo',
  'doas',
  'env',
  'nohup',
  'time',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'bash',
  'sh',
  'zsh',
  'wsl',
  'wsl.exe',
  'start',
  'call',
  '/c',
  '/k',
  '-c',
  '-command',
  '-nop',
  '-noprofile',
  '-noninteractive',
  '-executionpolicy',
  'bypass',
  '-windowstyle',
  'hidden',
]);

const CJK_DESTRUCTIVE_LABELS = [
  // ZH (Simplified + Traditional)
  '\u5220\u9664', '\u522a\u9664', '\u79fb\u9664', '\u5378\u8f7d', '\u5378\u8f09',
  '\u6e05\u7a7a', '\u6e05\u9664', '\u683c\u5f0f\u5316', '\u91cd\u7f6e',
  '\u53d1\u9001', '\u767c\u9001', '\u63d0\u4ea4', '\u652f\u4ed8', '\u4ed8\u6b3e',
  '\u8d2d\u4e70', '\u8cfc\u8cb7', '\u7ed3\u8d26', '\u7d50\u5e33', '\u4e0b\u5355', '\u4e0b\u55ae',
  '\u8f6c\u8d26', '\u8f49\u5e33', '\u53d1\u5e03', '\u767c\u5e03', '\u786e\u8ba4', '\u78ba\u8a8d',
  '\u6279\u51c6', '\u6388\u6743', '\u6388\u6b0a', '\u540c\u610f', '\u6267\u884c', '\u57f7\u884c',
  '\u7ec8\u7aef', '\u7d42\u7aef', '\u5173\u673a', '\u95dc\u6a5f', '\u91cd\u542f', '\u91cd\u555f',
  '\u6ce8\u9500', '\u8a3b\u92b7',
  // JA
  '\u524a\u9664', '\u6d88\u53bb', '\u30a2\u30f3\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb',
  '\u521d\u671f\u5316', '\u30d5\u30a9\u30fc\u30de\u30c3\u30c8', '\u9001\u4fe1',
  '\u63d0\u51fa', '\u652f\u6255', '\u652f\u6255\u3044', '\u6c7a\u6e08', '\u8cfc\u5165',
  '\u6ce8\u6587', '\u632f\u8fbc', '\u9001\u91d1', '\u516c\u958b', '\u6295\u7a3f',
  '\u78ba\u8a8d', '\u627f\u8a8d', '\u8a31\u53ef', '\u5b9f\u884c', '\u7d42\u4e86',
  '\u518d\u8d77\u52d5', '\u30b7\u30e3\u30c3\u30c8\u30c0\u30a6\u30f3', '\u30ed\u30b0\u30a2\u30a6\u30c8',
  // KO
  '\uc0ad\uc81c', '\uc81c\uac70', '\ucd08\uae30\ud654', '\ud3ec\ub9f7',
  '\uc804\uc1a1', '\ubcf4\ub0b4\uae30', '\uc81c\ucd9c', '\uacb0\uc81c',
  '\uc9c0\ubd88', '\uad6c\ub9e4', '\uc8fc\ubb38', '\uc774\uccb4', '\uc1a1\uae08',
  '\uac8c\uc2dc', '\ubc1c\ud589', '\ud655\uc778', '\uc2b9\uc778', '\ud5c8\uc6a9',
  '\uc2e4\ud589', '\uc885\ub8cc', '\uc7ac\uc2dc\uc791', '\ub85c\uadf8\uc544\uc6c3',
];

const WORD_BOUNDARY_DESTRUCTIVE_LABELS = [
  // EN
  'delete', 'remove', 'erase', 'uninstall', 'destroy', 'purge', 'wipe', 'format',
  'factory reset', 'reset', 'send', 'submit', 'pay', 'payment', 'purchase', 'buy',
  'checkout', 'place order', 'transfer', 'wire', 'publish', 'post', 'deploy',
  'merge', 'confirm', 'approve', 'grant', 'revoke', 'authorize', 'exec', 'execute',
  'run command', 'shell', 'terminal', 'shutdown', 'restart', 'reboot', 'sign out',
  'log out', 'close account', 'deactivate', 'terminate', 'kill', 'empty trash',
  'discard', 'overwrite', 'replace all', 'clear all',
  // ES
  'eliminar', 'borrar', 'suprimir', 'desinstalar', 'formatear', 'restablecer',
  'enviar', 'pagar', 'comprar', 'transferir', 'publicar', 'confirmar', 'aprobar',
  'autorizar', 'conceder', 'revocar', 'ejecutar', 'apagar', 'reiniciar',
  // FR
  'supprimer', 'effacer', 'd\u00e9sinstaller', 'formater', 'r\u00e9initialiser',
  'envoyer', 'soumettre', 'payer', 'acheter', 'commander', 'transf\u00e9rer', 'virer',
  'publier', 'confirmer', 'approuver', 'autoriser', 'accorder', 'r\u00e9voquer',
  'ex\u00e9cuter', '\u00e9teindre', 'red\u00e9marrer',
  // DE
  'l\u00f6schen', 'entfernen', 'deinstallieren', 'formatieren', 'zur\u00fccksetzen',
  'senden', 'absenden', 'bezahlen', 'zahlen', 'kaufen', 'bestellen', '\u00fcberweisen',
  'ver\u00f6ffentlichen', 'best\u00e4tigen', 'genehmigen', 'autorisieren', 'erteilen',
  'widerrufen', 'ausf\u00fchren', 'herunterfahren', 'neustarten',
  // PT
  'excluir', 'apagar', 'deletar', 'remover', 'desinstalar', 'formatar', 'redefinir',
  'enviar', 'pagar', 'comprar', 'transferir', 'publicar', 'confirmar', 'aprovar',
  'autorizar', 'conceder', 'revogar', 'executar', 'desligar', 'reiniciar',
  // RU
  '\u0443\u0434\u0430\u043b\u0438\u0442\u044c', '\u0441\u0442\u0435\u0440\u0435\u0442\u044c',
  '\u0434\u0435\u0438\u043d\u0441\u0442\u0430\u043b\u043b\u0438\u0440\u043e\u0432\u0430\u0442\u044c',
  '\u0444\u043e\u0440\u043c\u0430\u0442\u0438\u0440\u043e\u0432\u0430\u0442\u044c',
  '\u0441\u0431\u0440\u043e\u0441\u0438\u0442\u044c', '\u043e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c',
  '\u043e\u043f\u043b\u0430\u0442\u0438\u0442\u044c', '\u043a\u0443\u043f\u0438\u0442\u044c',
  '\u043f\u0435\u0440\u0435\u0432\u0435\u0441\u0442\u0438', '\u043e\u043f\u0443\u0431\u043b\u0438\u043a\u043e\u0432\u0430\u0442\u044c',
  '\u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044c', '\u043e\u0434\u043e\u0431\u0440\u0438\u0442\u044c',
  '\u0440\u0430\u0437\u0440\u0435\u0448\u0438\u0442\u044c', '\u0432\u044b\u043f\u043e\u043b\u043d\u0438\u0442\u044c',
  '\u0432\u044b\u043a\u043b\u044e\u0447\u0438\u0442\u044c', '\u043f\u0435\u0440\u0435\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044c',
  // VI
  'x\u00f3a', 'xo\u00e1', 'g\u1ee1 b\u1ecf', 'g\u1ee1 c\u00e0i \u0111\u1eb7t',
  'thanh to\u00e1n', 'chuy\u1ec3n kho\u1ea3n', 'chuy\u1ec3n ti\u1ec1n',
  'g\u1eedi', 'g\u1eedi \u0111i', 'x\u00e1c nh\u1eadn', '\u0111\u0103ng b\u00e0i',
  '\u0111\u0103ng t\u1ea3i', 'xu\u1ea5t b\u1ea3n', '\u0111\u1ecbnh d\u1ea1ng',
  '\u0111\u1eb7t h\u00e0ng', 'mua ngay', 'ph\u00ea duy\u1ec7t', 'c\u1ea5p quy\u1ec1n',
  'thu h\u1ed3i', 'kh\u1edfi \u0111\u1ed9ng l\u1ea1i', 't\u1eaft m\u00e1y',
  '\u0111\u0103ng xu\u1ea5t', 'x\u00f3a v\u0129nh vi\u1ec5n',
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const COMPILED_WORD_LABEL_PATTERNS = WORD_BOUNDARY_DESTRUCTIVE_LABELS.map((term) => ({
  term,
  regex: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(term.normalize('NFC'))}(?![\\p{L}\\p{N}])`, 'iu'),
}));

const COMPILED_INLINE_COMMAND_PATTERNS = UNAMBIGUOUS_INLINE_COMMANDS.map((cmd) => ({
  cmd,
  regex: new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegex(cmd)}(?:\\.[a-z0-9_]+)?(?![\\p{L}\\p{N}_-])`, 'iu'),
}));

function hasBrowserTitleSuffix(title) {
  const normalized = String(title ?? '').trim().toLowerCase();
  if (!normalized) return false;
  if (BROWSER_STANDALONE_TITLES.has(normalized)) return true;
  for (const suffix of BROWSER_TITLE_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * Determines whether a foreground window is a genuine web browser.
 * Generic Electron/Chromium/Gecko window classes require an explicit browser
 * title suffix so Electron apps like VS Code or Discord never trigger browser shortcuts.
 *
 * @param {string} winClass
 * @param {string} title
 * @returns {boolean}
 */
export function isBrowserWindow(winClass, title) {
  const cls = String(winClass ?? '').trim().toLowerCase();
  if (!cls) {
    return hasBrowserTitleSuffix(title);
  }
  if (
    cls.startsWith('chrome_widgetwin_') ||
    GENERIC_ELECTRON_OR_BROWSER_CLASSES.includes(cls)
  ) {
    return hasBrowserTitleSuffix(title);
  }
  if (DEDICATED_BROWSER_CLASSES.has(cls)) {
    return true;
  }
  return false;
}

function normalizeExecutionMode(rawMode) {
  if (rawMode === undefined || rawMode === null || rawMode === '') {
    return 'standard';
  }
  if (rawMode === 'full_access') return 'full_access';
  const s = String(rawMode).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'standard') return 'standard';
  if (s === 'step_confirm' || s === 'stepconfirm') return 'step_confirm';
  if (s === 'guide') return 'guide';
  return 'guide';
}

function canonicalizeKeyChord(rawKey) {
  const cleaned = String(rawKey ?? '').trim().toLowerCase();
  if (!cleaned) return { modifiers: [], baseKey: '', canonical: '' };
  const parts = cleaned
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  const modifiers = new Set();
  const keys = [];
  for (const p of parts) {
    const mod = MODIFIER_ALIASES.get(p);
    if (mod) {
      modifiers.add(mod);
    } else {
      keys.push(p);
    }
  }
  const orderedMods = ['ctrl', 'alt', 'shift', 'meta'].filter((m) => modifiers.has(m));
  const baseKey = keys.join('+');
  const canonical = [...orderedMods, ...(baseKey ? [baseKey] : [])].join('+');
  return { modifiers: orderedMods, baseKey, canonical };
}

function checkDestructiveKey(rawKeyStr, ctx) {
  const raw = String(rawKeyStr ?? '').trim();
  if (!raw) return null;

  // Support comma- or whitespace-separated key sequences such as "ctrl+a delete"
  const segments = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const { modifiers, baseKey, canonical } = canonicalizeKeyChord(seg);
    if (DESTRUCTIVE_SINGLE_KEYS.has(baseKey)) {
      return {
        code: 'DESTRUCTIVE_FLOOR_KEY',
        matchedRule: `key:${canonical}`,
        reason: `Destructive key "${canonical}" requires confirmation`,
      };
    }
    if (DESTRUCTIVE_KEY_CHORDS.has(canonical)) {
      return {
        code: 'DESTRUCTIVE_FLOOR_KEY',
        matchedRule: `key:${canonical}`,
        reason: `Destructive shortcut "${canonical}" requires confirmation`,
      };
    }
    if (BACKSPACE_KEYS.has(baseKey)) {
      const mode = normalizeExecutionMode(ctx?.mode);
      const editableAllowed = mode === 'standard' && ctx?.editable === true && modifiers.length === 0;
      if (!editableAllowed) {
        return {
          code: 'DESTRUCTIVE_FLOOR_KEY',
          matchedRule: `key:${canonical}`,
          reason: 'Backspace outside confirmed editable context requires confirmation',
        };
      }
    }
  }
  return null;
}

function stripExecutableSuffix(token) {
  const base = token.replace(/^.*[/\\]/, '').toLowerCase();
  return base.replace(/\.(?:exe|com|bat|cmd|ps1|sh)$/i, '');
}

function checkDestructiveCommand(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return null;

  for (const { cmd, regex } of COMPILED_INLINE_COMMAND_PATTERNS) {
    if (regex.test(raw)) {
      return {
        code: 'DESTRUCTIVE_FLOOR_COMMAND',
        matchedRule: `cmd:${cmd}`,
        reason: `Destructive command "${cmd}" detected`,
      };
    }
  }

  // Split shell command chains, pipelines, and command substitutions
  const segments = raw
    .replace(/\$\(([^)]*)\)/g, ' ; $1 ; ')
    .replace(/`([^`]*)`/g, ' ; $1 ; ')
    .split(/[;&|\r\n]+/);

  for (const segment of segments) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/^["']+|["']+$/g, ''))
      .filter(Boolean);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const cur = tokens[idx];
      const lower = cur.toLowerCase();
      if (/^[a-z_][a-z0-9_]*=/.test(lower)) {
        idx++;
        continue;
      }
      if (SHELL_WRAPPER_TOKENS.has(lower)) {
        idx++;
        continue;
      }
      break;
    }

    if (idx >= tokens.length) continue;
    const cmdName = stripExecutableSuffix(tokens[idx]);
    if (DESTRUCTIVE_COMMAND_SET.has(cmdName) || /^mkfs(?:\.[a-z0-9_]+)?$/.test(cmdName)) {
      return {
        code: 'DESTRUCTIVE_FLOOR_COMMAND',
        matchedRule: `cmd:${cmdName}`,
        reason: `Destructive shell/system command "${cmdName}" detected`,
      };
    }
  }

  return null;
}

function checkDestructiveLabels(candidates) {
  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== 'string') continue;
    const normalized = rawCandidate.normalize('NFC').trim();
    if (!normalized) continue;

    for (const cjkTerm of CJK_DESTRUCTIVE_LABELS) {
      if (normalized.includes(cjkTerm)) {
        return {
          code: 'DESTRUCTIVE_FLOOR_LABEL',
          matchedRule: `label:${cjkTerm}`,
          reason: `Destructive target label "${cjkTerm}" detected`,
        };
      }
    }
    for (const { term, regex } of COMPILED_WORD_LABEL_PATTERNS) {
      if (regex.test(normalized)) {
        return {
          code: 'DESTRUCTIVE_FLOOR_LABEL',
          matchedRule: `label:${term}`,
          reason: `Destructive target label "${term}" detected`,
        };
      }
    }
  }
  return null;
}

function inspectHardcodedDestructiveFloor(action, ctx) {
  if (!action || typeof action !== 'object') return null;
  const kind = String(action.kind ?? '').trim().toLowerCase();

  if (kind === 'type_enter') {
    return {
      code: 'DESTRUCTIVE_FLOOR_KEY',
      matchedRule: 'kind:type_enter',
      reason: 'type_enter submits with Enter and requires confirmation in this mode',
    };
  }

  if (kind === 'key') {
    const keyHit = checkDestructiveKey(action.key ?? action.arg ?? '', ctx);
    if (keyHit) return keyHit;
  }

  if (kind === 'type' || kind === 'open') {
    const payload = String(action.text ?? action.target ?? action.arg ?? '');
    if (CONTROL_CHAR_REGEX.test(payload)) {
      return {
        code: 'DESTRUCTIVE_FLOOR_CONTROL_CHAR',
        matchedRule: 'control_char',
        reason: 'Control character (\\r, \\n, \\x08, \\x7f, or NUL) in text payload requires confirmation',
      };
    }
    const cmdHit = checkDestructiveCommand(payload);
    if (cmdHit) return cmdHit;
  }

  if (typeof action.command === 'string' && action.command.trim()) {
    const cmdHit = checkDestructiveCommand(action.command);
    if (cmdHit) return cmdHit;
  }

  const labelCandidates = [
    action.label,
    action.targetLabel,
    action.semantic,
    action.name,
    action.elementName,
    ctx?.targetLabel,
    ctx?.elementName,
    ctx?.accessibleName,
    ctx?.label,
    ctx?.semantic,
  ];
  if (
    kind === 'click' ||
    kind === 'click_id' ||
    kind === 'double_click' ||
    kind === 'right_click' ||
    kind === 'drag'
  ) {
    labelCandidates.push(action.arg);
  }
  const labelHit = checkDestructiveLabels(labelCandidates);
  if (labelHit) return labelHit;

  return null;
}

/**
 * Classify the action even when full_access allows it without a prompt.
 * The caller still validates action syntax and enforces execution limits.
 *
 * @param {object} action
 * @param {object} [ctx]
 */
export function evaluateActionSafety(action, ctx = {}) {
  const mode = normalizeExecutionMode(ctx?.mode);
  const kind = String(action?.kind ?? '').trim().toLowerCase();
  const floorHit = inspectHardcodedDestructiveFloor(action, ctx);
  const destructive = floorHit !== null;

  if (mode === 'guide') {
    return {
      allowed: false,
      blocked: true,
      requiresConfirm: false,
      destructive,
      mode,
      code: 'GUIDE_MODE_BLOCKED',
      reason: 'Execution is disabled in guide mode',
      matchedRule: floorHit?.matchedRule ?? 'mode:guide',
      presentationId: null,
      waivable: false,
    };
  }

  if (mode === 'step_confirm') {
    if (kind === 'wait' && !destructive) {
      return {
        allowed: true,
        blocked: false,
        requiresConfirm: false,
        destructive: false,
        mode,
        code: 'ALLOW',
        reason: 'Wait action allowed in step_confirm mode',
        matchedRule: null,
        presentationId: null,
        waivable: true,
      };
    }
    return {
      allowed: false,
      blocked: false,
      requiresConfirm: true,
      destructive,
      mode,
      code: destructive ? floorHit.code : 'STEP_CONFIRM_REQUIRED',
      reason: destructive ? floorHit.reason : `step_confirm mode requires confirmation for "${kind}"`,
      matchedRule: floorHit?.matchedRule ?? 'mode:step_confirm',
      presentationId: randomUUID(),
      waivable: !destructive,
    };
  }

  if (destructive && mode !== 'full_access') {
    return {
      allowed: false,
      blocked: false,
      requiresConfirm: true,
      destructive: true,
      mode,
      code: floorHit.code,
      reason: floorHit.reason,
      matchedRule: floorHit.matchedRule,
      presentationId: randomUUID(),
      waivable: false,
    };
  }

  return {
    allowed: true,
    blocked: false,
    requiresConfirm: false,
    destructive,
    mode,
    code: 'ALLOW',
    reason: mode === 'full_access' ? 'Action allowed in full_access mode' : 'Routine action allowed in standard mode',
    matchedRule: floorHit?.matchedRule ?? null,
    presentationId: null,
    waivable: true,
  };
}

function isFiniteInBounds(val, maxBound) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= maxBound;
}

function validateSingleActionSchema(action, ctx) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    return { ok: false, code: 'INVALID_ACTION_OBJECT', error: 'Action must be a non-null object' };
  }

  const kind = action.kind;
  if (typeof kind !== 'string' || !VALID_KIND_SET.has(kind)) {
    return {
      ok: false,
      code: 'INVALID_ACTION_KIND',
      error: `Invalid action kind "${String(kind)}"`,
    };
  }

  const coordSpace = String(ctx?.coordSpace ?? 'auto').toLowerCase();
  const maxCoord = coordSpace === 'unit' || coordSpace === 'norm1' ? 1 : 1000;

  // Validate explicit normX/normY if provided (always [0, 1])
  for (const k of ['normX', 'normY', 'toNormX', 'toNormY']) {
    if (action[k] !== undefined && !isFiniteInBounds(action[k], 1)) {
      return {
        ok: false,
        code: 'OUT_OF_BOUNDS',
        error: `Field "${k}" must be a finite number within [0, 1]`,
      };
    }
  }

  // Validate any supplied x/y/toX/toY coordinates
  for (const k of ['x', 'y', 'toX', 'toY']) {
    if (action[k] !== undefined && !isFiniteInBounds(action[k], maxCoord)) {
      return {
        ok: false,
        code: 'OUT_OF_BOUNDS',
        error: `Coordinate "${k}"=${String(action[k])} is out of bounds [0, ${maxCoord}]`,
      };
    }
  }

  if (kind === 'click' || kind === 'double_click' || kind === 'right_click' || kind === 'move') {
    const hasCoords = isFiniteInBounds(action.x, maxCoord) && isFiniteInBounds(action.y, maxCoord);
    const hasNormCoords = isFiniteInBounds(action.normX, 1) && isFiniteInBounds(action.normY, 1);
    if (!hasCoords && !hasNormCoords) {
      return {
        ok: false,
        code: 'MISSING_COORDINATES',
        error: `Action "${kind}" requires valid in-bounds coordinates (x, y)`,
      };
    }
  } else if (kind === 'drag') {
    const hasCoords =
      isFiniteInBounds(action.x, maxCoord) &&
      isFiniteInBounds(action.y, maxCoord) &&
      isFiniteInBounds(action.toX, maxCoord) &&
      isFiniteInBounds(action.toY, maxCoord);
    const hasNormCoords =
      isFiniteInBounds(action.normX, 1) &&
      isFiniteInBounds(action.normY, 1) &&
      isFiniteInBounds(action.toNormX, 1) &&
      isFiniteInBounds(action.toNormY, 1);
    if (!hasCoords && !hasNormCoords) {
      return {
        ok: false,
        code: 'MISSING_COORDINATES',
        error: 'Action "drag" requires valid in-bounds x, y, toX, toY',
      };
    }
  } else if (kind === 'click_id') {
    const id = action.num ?? action.id;
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) {
      return {
        ok: false,
        code: 'INVALID_CLICK_ID',
        error: 'Action "click_id" requires a positive integer num/id >= 1',
      };
    }
  } else if (kind === 'scroll') {
    const delta = action.num ?? action.delta;
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      return {
        ok: false,
        code: 'INVALID_SCROLL_DELTA',
        error: 'Action "scroll" requires a finite numeric num/delta',
      };
    }
  } else if (kind === 'type' || kind === 'type_enter') {
    const text = action.text ?? action.arg;
    if (typeof text !== 'string' || text.length === 0) {
      return {
        ok: false,
        code: 'INVALID_TEXT_PAYLOAD',
        error: `Action "${kind}" requires a non-empty string text/arg`,
      };
    }
  } else if (kind === 'key') {
    const key = action.key ?? action.arg;
    if (typeof key !== 'string' || key.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_KEY_PAYLOAD',
        error: 'Action "key" requires a non-empty string key/arg',
      };
    }
  } else if (kind === 'rotate_display') {
    if (ctx.localVoice !== true || ctx.isContinuous || !['primary', 'secondary'].includes(action.arg) ||
        (action.num !== 0 && action.num !== 180)) {
      return { ok: false, code: 'INVALID_DISPLAY_ROTATION', error: 'Expected a local 0° or 180° display command.' };
    }
  } else if (kind === 'open') {
    const target = action.target ?? action.arg;
    if (typeof target !== 'string' || target.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_OPEN_TARGET',
        error: 'Action "open" requires a non-empty string target/arg',
      };
    }
    const trimmed = target.trim();
    if (trimmed.startsWith('-')) {
      return {
        ok: false,
        code: 'INVALID_OPEN_TARGET',
        error: 'Action "open" rejects leading hyphen flag injection',
      };
    }
    if (trimmed.startsWith('\\\\')) {
      return {
        ok: false,
        code: 'INVALID_OPEN_TARGET',
        error: 'Action "open" rejects UNC network paths',
      };
    }
    if (/^(?:javascript|vbscript|data|file):/i.test(trimmed)) {
      return {
        ok: false,
        code: 'INVALID_OPEN_TARGET',
        error: 'Action "open" rejects disallowed URI scheme',
      };
    }
  } else if (kind === 'wait') {
    const ms = action.num ?? action.ms ?? action.durationMs;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > 60_000) {
      return {
        ok: false,
        code: 'INVALID_WAIT_DURATION',
        error: 'Action "wait" requires a finite duration between 0 and 60000 ms',
      };
    }
  }

  return { ok: true };
}

/**
 * Atomically validates an action batch before executing any item.
 * If ANY item fails schema, bounds, or batch-size validation, zero items are
 * permitted and siblings receive structured { status: 'skipped' } entries.
 *
 * @param {Array<object>} actions
 * @param {object} [ctx]
 */
export function validateActionBatch(actions, ctx = {}) {
  if (!Array.isArray(actions)) {
    return {
      ok: false,
      allowed: false,
      blocked: false,
      requiresConfirm: false,
      earlyActionAllowed: false,
      code: 'INVALID_BATCH',
      error: 'actions must be an array',
      results: [],
    };
  }

  if (actions.length === 0) {
    return {
      ok: true,
      allowed: true,
      blocked: false,
      requiresConfirm: false,
      earlyActionAllowed: false,
      code: 'OK',
      error: null,
      results: [],
    };
  }

  const maxSteps = ctx?.isContinuous ? MAX_CONTINUOUS_BLOCK_STEPS : MAX_BLOCK_STEPS;
  if (actions.length > maxSteps) {
    const errMsg = `Action batch length ${actions.length} exceeds max limit of ${maxSteps}`;
    const results = actions.map((_, index) =>
      index >= maxSteps
        ? { index, status: 'failed', code: 'BATCH_TOO_LARGE', error: errMsg }
        : { index, status: 'skipped', code: 'BATCH_ATOMIC_ABORT', error: 'Skipped due to batch size limit' }
    );
    return {
      ok: false,
      allowed: false,
      blocked: false,
      requiresConfirm: false,
      earlyActionAllowed: false,
      code: 'BATCH_TOO_LARGE',
      error: errMsg,
      results,
    };
  }

  // Phase 1: Atomic schema and bounds validation across all items
  const schemaChecks = actions.map(action =>
    action?.kind === 'rotate_display' && actions.length !== 1
      ? { ok: false, code: 'INVALID_DISPLAY_ROTATION', error: 'Display rotation must run alone.' }
      : validateSingleActionSchema(action, ctx));
  const firstFailureIndex = schemaChecks.findIndex((c) => !c.ok);

  if (firstFailureIndex !== -1) {
    const firstFail = schemaChecks[firstFailureIndex];
    const results = schemaChecks.map((check, index) =>
      check.ok
        ? {
            index,
            status: 'skipped',
            code: 'BATCH_ATOMIC_ABORT',
            error: 'Skipped because another action in the batch failed validation',
          }
        : {
            index,
            status: 'failed',
            code: check.code,
            error: check.error,
          }
    );
    return {
      ok: false,
      allowed: false,
      blocked: false,
      requiresConfirm: false,
      earlyActionAllowed: false,
      code: firstFail.code,
      error: firstFail.error,
      results,
    };
  }

  // Phase 2: Safety evaluation across all valid items
  const decisions = actions.map((action, index) => {
    const perItemCtx = Array.isArray(ctx?.itemContexts) && ctx.itemContexts[index]
      ? { ...ctx, ...ctx.itemContexts[index] }
      : ctx;
    return evaluateActionSafety(action, perItemCtx);
  });

  const firstBlockedIdx = decisions.findIndex((d) => d.blocked);
  if (firstBlockedIdx !== -1) {
    const blocker = decisions[firstBlockedIdx];
    const results = decisions.map((d, index) =>
      d.blocked
        ? { index, status: 'failed', code: d.code, error: d.reason, decision: d }
        : { index, status: 'skipped', code: 'BATCH_BLOCKED', error: blocker.reason, decision: d }
    );
    return {
      ok: false,
      allowed: false,
      blocked: true,
      requiresConfirm: false,
      earlyActionAllowed: false,
      code: blocker.code,
      error: blocker.reason,
      results,
    };
  }

  const firstConfirmIdx = decisions.findIndex((d) => d.requiresConfirm);
  if (firstConfirmIdx !== -1) {
    const confirmDecision = decisions[firstConfirmIdx];
    const results = decisions.map((d, index) => ({
      index,
      status: d.requiresConfirm ? 'requires_confirm' : 'allowed',
      code: d.code,
      error: d.requiresConfirm ? d.reason : null,
      decision: d,
    }));
    return {
      ok: true,
      allowed: false,
      blocked: false,
      requiresConfirm: true,
      earlyActionAllowed: false,
      presentationId: confirmDecision.presentationId,
      code: confirmDecision.code,
      error: null,
      results,
    };
  }

  const requiresFinalPlan = actions.some(a => a.kind === 'wait' || a.kind === 'rotate_display');
  const results = decisions.map((d, index) => ({
    index,
    status: 'allowed',
    code: d.code,
    error: null,
    decision: d,
  }));

  return {
    ok: true,
    allowed: true,
    blocked: false,
    requiresConfirm: false,
    earlyActionAllowed: !requiresFinalPlan,
    code: 'OK',
    error: null,
    results,
  };
}

function toUnitCoord(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0;
  return val > 1 ? val / 1000 : val;
}

function extractUnitPoint(action, xKey = 'x', yKey = 'y', normXKey = 'normX', normYKey = 'normY') {
  const x = typeof action?.[normXKey] === 'number' ? action[normXKey] : toUnitCoord(action?.[xKey]);
  const y = typeof action?.[normYKey] === 'number' ? action[normYKey] : toUnitCoord(action?.[yKey]);
  return { x, y };
}

function areActionsEquivalent(a, b, clickRadius) {
  if (!a || !b || a.kind !== b.kind) return false;
  const kind = a.kind;

  if (kind === 'click' || kind === 'double_click' || kind === 'right_click' || kind === 'move') {
    const p1 = extractUnitPoint(a);
    const p2 = extractUnitPoint(b);
    return Math.abs(p1.x - p2.x) <= clickRadius && Math.abs(p1.y - p2.y) <= clickRadius;
  }

  if (kind === 'drag') {
    const s1 = extractUnitPoint(a, 'x', 'y', 'normX', 'normY');
    const s2 = extractUnitPoint(b, 'x', 'y', 'normX', 'normY');
    const e1 = extractUnitPoint(a, 'toX', 'toY', 'toNormX', 'toNormY');
    const e2 = extractUnitPoint(b, 'toX', 'toY', 'toNormX', 'toNormY');
    return (
      Math.abs(s1.x - s2.x) <= clickRadius &&
      Math.abs(s1.y - s2.y) <= clickRadius &&
      Math.abs(e1.x - e2.x) <= clickRadius &&
      Math.abs(e1.y - e2.y) <= clickRadius
    );
  }

  if (kind === 'click_id') {
    return (a.num ?? a.id) === (b.num ?? b.id);
  }

  if (kind === 'scroll') {
    const d1 = a.num ?? a.delta ?? 0;
    const d2 = b.num ?? b.delta ?? 0;
    const p1 = extractUnitPoint(a);
    const p2 = extractUnitPoint(b);
    return (
      Math.sign(d1) === Math.sign(d2) &&
      Math.abs(p1.x - p2.x) <= clickRadius &&
      Math.abs(p1.y - p2.y) <= clickRadius
    );
  }

  if (kind === 'key') {
    const k1 = canonicalizeKeyChord(a.key ?? a.arg ?? '').canonical;
    const k2 = canonicalizeKeyChord(b.key ?? b.arg ?? '').canonical;
    return k1 === k2;
  }

  if (kind === 'type' || kind === 'type_enter') {
    return String(a.text ?? a.arg ?? '') === String(b.text ?? b.arg ?? '');
  }

  if (kind === 'rotate_display') {
    return a.arg === b.arg && a.num === b.num;
  }

  if (kind === 'open') {
    return String(a.target ?? a.arg ?? '').trim().toLowerCase() ===
      String(b.target ?? b.arg ?? '').trim().toLowerCase();
  }

  if (kind === 'wait') {
    return (a.num ?? a.ms ?? a.durationMs ?? 0) === (b.num ?? b.ms ?? b.durationMs ?? 0);
  }

  return false;
}

/**
 * Loop circuit-breaker that blocks the 4th consecutive identical action
 * (including clicks within 0.008 normalized delta).
 */
export class RepeatGuard {
  constructor({ maxIdentical = REPEAT_MAX_IDENTICAL, clickRadius = REPEAT_CLICK_RADIUS_NORM } = {}) {
    this.maxIdentical = maxIdentical;
    this.clickRadius = clickRadius;
    this.lastAction = null;
    this.streak = 0;
  }

  peek(action) {
    const nextStreak = this.lastAction && areActionsEquivalent(this.lastAction, action, this.clickRadius)
      ? this.streak + 1
      : 1;
    const blocked = nextStreak > this.maxIdentical;
    return {
      allowed: !blocked,
      blocked,
      count: nextStreak,
      limit: this.maxIdentical,
      reason: blocked
        ? `RepeatGuard blocked attempt #${nextStreak} of identical "${action?.kind}" action (limit ${this.maxIdentical})`
        : null,
    };
  }

  check(action) {
    return this.record(action);
  }

  record(action) {
    const result = this.peek(action);
    if (this.lastAction && areActionsEquivalent(this.lastAction, action, this.clickRadius)) {
      this.streak += 1;
    } else {
      this.lastAction = action ? { ...action } : null;
      this.streak = 1;
    }
    return result;
  }

  reset() {
    this.lastAction = null;
    this.streak = 0;
  }
}

const STALL_ROI_STATUSES = new Set(['unchanged', 'cursor_flicker_only', 'cursorflickeronly']);

/**
 * Loop circuit-breaker that stalls after 3 consecutive steps with no foreground
 * HWND change and ROI status in ('unchanged' | 'cursor_flicker_only').
 */
export class ProgressGuard {
  constructor({ maxStallSteps = PROGRESS_STALL_LIMIT } = {}) {
    this.maxStallSteps = maxStallSteps;
    this.consecutiveStalls = 0;
  }

  record({ hwndChanged = false, roiStatus = 'unchanged' } = {}) {
    const normalizedRoi = String(roiStatus ?? 'unchanged')
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    const noProgress = !hwndChanged && STALL_ROI_STATUSES.has(normalizedRoi);

    if (noProgress) {
      this.consecutiveStalls += 1;
    } else {
      this.consecutiveStalls = 0;
    }

    const stalled = this.consecutiveStalls >= this.maxStallSteps;
    return {
      stalled,
      consecutiveStalls: this.consecutiveStalls,
      limit: this.maxStallSteps,
      action: stalled ? 'pause' : 'continue',
      reason: stalled
        ? `ProgressGuard stalled after ${this.consecutiveStalls} consecutive steps with unchanged HWND and ROI (${normalizedRoi})`
        : null,
    };
  }

  isStalled() {
    return this.consecutiveStalls >= this.maxStallSteps;
  }

  reset() {
    this.consecutiveStalls = 0;
  }
}

/**
 * Verification circuit-breaker that exhausts after 3 consecutive non-confirmed verdicts.
 */
export class VerifyBudget {
  constructor({ maxConsecutiveUnconfirmed = VERIFY_BUDGET_LIMIT } = {}) {
    this.maxConsecutiveUnconfirmed = maxConsecutiveUnconfirmed;
    this.consecutiveUnconfirmed = 0;
  }

  record(verdict) {
    const normalized = String(verdict ?? '').trim().toLowerCase();
    if (normalized === 'confirmed') {
      this.consecutiveUnconfirmed = 0;
    } else {
      this.consecutiveUnconfirmed += 1;
    }

    const exhausted = this.consecutiveUnconfirmed >= this.maxConsecutiveUnconfirmed;
    const remaining = Math.max(0, this.maxConsecutiveUnconfirmed - this.consecutiveUnconfirmed);
    return {
      exhausted,
      consecutiveUnconfirmed: this.consecutiveUnconfirmed,
      remaining,
      limit: this.maxConsecutiveUnconfirmed,
      action: exhausted ? 'pause' : 'continue',
      reason: exhausted
        ? `VerifyBudget exhausted after ${this.consecutiveUnconfirmed} consecutive non-confirmed verdicts (last: "${normalized || 'unknown'}")`
        : null,
    };
  }

  isExhausted() {
    return this.consecutiveUnconfirmed >= this.maxConsecutiveUnconfirmed;
  }

  reset() {
    this.consecutiveUnconfirmed = 0;
  }
}

/**
 * Creates a non-retryable receipt when input injection ran but post-action
 * capture or verification failed, preventing blind double-submission retries.
 *
 * @param {object} action
 * @param {string|object} [detail]
 */
export function createAppliedUnverifiedReceipt(action, detail = '') {
  const detailText =
    typeof detail === 'string'
      ? detail
      : detail instanceof Error
        ? detail.message
        : detail && typeof detail === 'object'
          ? String(detail.reason ?? detail.message ?? JSON.stringify(detail))
          : String(detail ?? '');

  return Object.freeze({
    status: 'applied_unverified',
    retryable: false,
    code: 'ERR_APPLIED_UNVERIFIED',
    action: action ?? null,
    detail: detailText,
    timestamp: new Date().toISOString(),
  });
}
