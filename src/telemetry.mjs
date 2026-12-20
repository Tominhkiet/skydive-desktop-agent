import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const MICRO_USD_PER_USD = 1_000_000n;

const FREE_LOCAL_PROVIDERS = new Set([
  'codex-cli',
  'codex',
  'local',
  'ollama',
  'vllm',
  'lmstudio',
  'llama.cpp',
  'free-local',
  'freelocal',
]);

// Micro-USD per 1,000,000 tokens (1 USD = 1_000_000n micro-USD)
export const DEFAULT_TARIFFS = Object.freeze({
  'gpt-4.1-mini': Object.freeze({
    inputPerMillionMicroUsd: 400_000n,
    cachedInputPerMillionMicroUsd: 100_000n,
    outputPerMillionMicroUsd: 1_600_000n,
  }),
  'gpt-4.1-nano': Object.freeze({
    inputPerMillionMicroUsd: 100_000n,
    cachedInputPerMillionMicroUsd: 25_000n,
    outputPerMillionMicroUsd: 400_000n,
  }),
  'gpt-4.1': Object.freeze({
    inputPerMillionMicroUsd: 2_000_000n,
    cachedInputPerMillionMicroUsd: 500_000n,
    outputPerMillionMicroUsd: 8_000_000n,
  }),
  'gpt-4o-mini': Object.freeze({
    inputPerMillionMicroUsd: 150_000n,
    cachedInputPerMillionMicroUsd: 75_000n,
    outputPerMillionMicroUsd: 600_000n,
  }),
  'gpt-4o': Object.freeze({
    inputPerMillionMicroUsd: 2_500_000n,
    cachedInputPerMillionMicroUsd: 1_250_000n,
    outputPerMillionMicroUsd: 10_000_000n,
  }),
  'gpt-5-codex': Object.freeze({
    inputPerMillionMicroUsd: 1_250_000n,
    cachedInputPerMillionMicroUsd: 125_000n,
    outputPerMillionMicroUsd: 10_000_000n,
  }),
  'deepseek-chat': Object.freeze({
    inputPerMillionMicroUsd: 270_000n,
    cachedInputPerMillionMicroUsd: 70_000n,
    outputPerMillionMicroUsd: 1_100_000n,
  }),
  'claude-sonnet-4': Object.freeze({
    inputPerMillionMicroUsd: 3_000_000n,
    cachedInputPerMillionMicroUsd: 300_000n,
    outputPerMillionMicroUsd: 15_000_000n,
  }),
  default: Object.freeze({
    inputPerMillionMicroUsd: 500_000n,
    cachedInputPerMillionMicroUsd: 125_000n,
    outputPerMillionMicroUsd: 2_000_000n,
  }),
});

/**
 * Strips API keys, bearer tokens, JWTs, query/kv secrets, PEM blocks,
 * and credentials embedded in URLs from arbitrary error or log strings.
 *
 * @param {string} str
 * @returns {string}
 */
export function sanitizeErrorString(str) {
  if (str === null || str === undefined) return '';
  let out = String(str);

  // PEM key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
    '[REDACTED_PEM]'
  );

  // Credentials in URLs: scheme://user:pass@host -> scheme://[REDACTED]@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@');

  // Authorization header tokens (Bearer / Basic)
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 [REDACTED]');

  // JWT tokens (eyJ...)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+){1,2}/g, '[REDACTED_JWT]');

  // OpenAI / Anthropic / Stripe sk- keys
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-|svcacct-)?[A-Za-z0-9_-]{4,}/gi, '[REDACTED_KEY]');

  // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_)
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{4,}|github_pat_[A-Za-z0-9_]{4,})/g, '[REDACTED_KEY]');

  // Key-value / query string secrets: token=..., api_key=..., password=..., secret=...
  out = out.replace(
    /\b(access_token|refresh_token|id_token|auth_token|api_key|apikey|api-key|client_secret|secret_key|secret|password|passwd|pwd|token)\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s&,;'"}\]]+)/gi,
    '$1$2[REDACTED]'
  );

  return out;
}

function scrubValueDeep(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return sanitizeErrorString(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => scrubValueDeep(item, seen));
  }
  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (/^(?:authorization|api_?key|secret|password|access_?token|refresh_?token)$/i.test(k)) {
      clean[k] = '[REDACTED]';
    } else {
      clean[k] = scrubValueDeep(v, seen);
    }
  }
  return clean;
}

function resolveDefaultTelemetryDir() {
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(localAppData, 'SkydiveAgent', 'telemetry');
}

function formatUtcDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().slice(0, 10);
}

function sanitizeKind(kind) {
  const s = String(kind ?? 'events')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_');
  return s || 'events';
}

function fileEndsWithNewline(filePath) {
  const stat = lstatSync(filePath);
  if (stat.size === 0) return true;
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(1);
    const bytesRead = readSync(fd, buf, 0, 1, stat.size - 1);
    return bytesRead === 1 && buf[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Append-only daily UTC JSONL telemetry ledger ({kind}-YYYY-MM-DD.jsonl)
 * with symlink rejection, crash-safe trailing newline repair, secret-prefix
 * scrubbing, and built-in savings/latency metrics tracking.
 */
export class LedgerWriter {
  constructor(options = {}) {
    if (typeof options === 'string') {
      this.dir = resolve(options);
      this.defaultKind = 'events';
      this.nowFn = () => new Date();
    } else {
      this.dir = resolve(options.dir || resolveDefaultTelemetryDir());
      this.defaultKind = sanitizeKind(options.kind || 'events');
      this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => new Date();
    }
    this.metrics = {
      frames_skipped: 0,
      bytes_avoided: 0,
      decider_calls_saved: 0,
      latency_ms_total: 0,
      latency_count: 0,
      latency_max_ms: 0,
      records_written: 0,
    };
  }

  getFilePath(kind = this.defaultKind, date = this.nowFn()) {
    const safeKind = sanitizeKind(kind);
    const utcDay = formatUtcDate(date);
    return join(this.dir, `${safeKind}-${utcDay}.jsonl`);
  }

  updateMetricsFromRecord(record) {
    if (!record || typeof record !== 'object') return;
    if (typeof record.frames_skipped === 'number' && Number.isFinite(record.frames_skipped)) {
      this.metrics.frames_skipped += record.frames_skipped;
    }
    if (typeof record.bytes_avoided === 'number' && Number.isFinite(record.bytes_avoided)) {
      this.metrics.bytes_avoided += record.bytes_avoided;
    }
    if (typeof record.decider_calls_saved === 'number' && Number.isFinite(record.decider_calls_saved)) {
      this.metrics.decider_calls_saved += record.decider_calls_saved;
    }
    if (typeof record.latency_ms === 'number' && Number.isFinite(record.latency_ms) && record.latency_ms >= 0) {
      this.metrics.latency_ms_total += record.latency_ms;
      this.metrics.latency_count += 1;
      if (record.latency_ms > this.metrics.latency_max_ms) {
        this.metrics.latency_max_ms = record.latency_ms;
      }
    }
  }

  append(record, kind = undefined) {
    const now = this.nowFn();
    const resolvedKind = sanitizeKind(kind ?? record?.kind ?? this.defaultKind);

    if (existsSync(this.dir) && lstatSync(this.dir).isSymbolicLink()) {
      return {
        ok: false,
        code: 'ERR_SYMLINK_REJECTED',
        error: `Refusing to write to symlink telemetry directory: ${this.dir}`,
      };
    }

    mkdirSync(this.dir, { recursive: true });
    if (lstatSync(this.dir).isSymbolicLink()) {
      return {
        ok: false,
        code: 'ERR_SYMLINK_REJECTED',
        error: `Refusing to write to symlink telemetry directory: ${this.dir}`,
      };
    }

    const filePath = this.getFilePath(resolvedKind, now);
    if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
      return {
        ok: false,
        code: 'ERR_SYMLINK_REJECTED',
        error: `Refusing to append to symlink ledger file: ${filePath}`,
      };
    }

    const enriched = {
      ts: (now instanceof Date ? now : new Date(now)).toISOString(),
      kind: resolvedKind,
      ...(record && typeof record === 'object' ? record : { value: record }),
    };
    const scrubbed = scrubValueDeep(enriched);
    const line = `${JSON.stringify(scrubbed)}\n`;

    let prefix = '';
    if (existsSync(filePath) && !fileEndsWithNewline(filePath)) {
      prefix = '\n';
    }

    appendFileSync(filePath, `${prefix}${line}`, { encoding: 'utf8', mode: 0o600 });
    this.updateMetricsFromRecord(record);
    this.metrics.records_written += 1;

    return {
      ok: true,
      filePath,
      repairedNewline: prefix === '\n',
      record: scrubbed,
    };
  }

  write(record, kind = undefined) {
    return this.append(record, kind);
  }

  recordMetric(metricRecord, kind = 'metrics') {
    return this.append(metricRecord, kind);
  }

  getMetrics() {
    const avg =
      this.metrics.latency_count > 0
        ? this.metrics.latency_ms_total / this.metrics.latency_count
        : 0;
    return {
      frames_skipped: this.metrics.frames_skipped,
      bytes_avoided: this.metrics.bytes_avoided,
      decider_calls_saved: this.metrics.decider_calls_saved,
      latency_ms: this.metrics.latency_ms_total,
      latency_ms_total: this.metrics.latency_ms_total,
      latency_count: this.metrics.latency_count,
      latency_avg_ms: avg,
      latency_max_ms: this.metrics.latency_max_ms,
      records_written: this.metrics.records_written,
    };
  }

  resetMetrics() {
    this.metrics = {
      frames_skipped: 0,
      bytes_avoided: 0,
      decider_calls_saved: 0,
      latency_ms_total: 0,
      latency_count: 0,
      latency_max_ms: 0,
      records_written: 0,
    };
  }
}

function toNonNegativeBigInt(val, fallback = 0n) {
  if (typeof val === 'bigint') return val < 0n ? 0n : val;
  if (typeof val === 'number' && Number.isFinite(val)) {
    const t = Math.trunc(val);
    return t < 0 ? 0n : BigInt(t);
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    return BigInt(val.trim());
  }
  return fallback;
}

function isFreeLocalProvider(provider) {
  const p = String(provider ?? '').trim().toLowerCase();
  return FREE_LOCAL_PROVIDERS.has(p);
}

function resolveTariff(tariffOrModel, extraTariffs = {}) {
  if (tariffOrModel && typeof tariffOrModel === 'object') {
    return {
      inputPerMillionMicroUsd: toNonNegativeBigInt(
        tariffOrModel.inputPerMillionMicroUsd ?? tariffOrModel.input ?? 0n
      ),
      cachedInputPerMillionMicroUsd: toNonNegativeBigInt(
        tariffOrModel.cachedInputPerMillionMicroUsd ?? tariffOrModel.cachedInput ?? 0n
      ),
      outputPerMillionMicroUsd: toNonNegativeBigInt(
        tariffOrModel.outputPerMillionMicroUsd ?? tariffOrModel.output ?? 0n
      ),
      freeLocal: Boolean(tariffOrModel.freeLocal),
    };
  }

  const key = String(tariffOrModel ?? '').trim().toLowerCase();
  if (key && extraTariffs[key]) return resolveTariff(extraTariffs[key]);
  if (key && DEFAULT_TARIFFS[key]) return DEFAULT_TARIFFS[key];

  // Prefix match for dated model snapshots (e.g., gpt-4.1-mini-2025-04-14)
  for (const [k, v] of Object.entries(extraTariffs)) {
    if (key.startsWith(k.toLowerCase())) return resolveTariff(v);
  }
  for (const [k, v] of Object.entries(DEFAULT_TARIFFS)) {
    if (k !== 'default' && key.startsWith(k)) return v;
  }

  return DEFAULT_TARIFFS.default;
}

function ceilDivMillion(tokens, ratePerMillionMicroUsd) {
  if (tokens <= 0n || ratePerMillionMicroUsd <= 0n) return 0n;
  return (tokens * ratePerMillionMicroUsd + 999_999n) / 1_000_000n;
}

/**
 * Computes integer BigInt micro-USD cost for a token usage record.
 * Providers 'codex-cli' and 'local' always quote 0n (FreeLocal).
 *
 * @param {object} usage
 * @param {string|object} [tariffOrModel]
 * @returns {bigint}
 */
export function quoteMicroUsd(usage = {}, tariffOrModel = undefined) {
  const provider = usage.provider ?? '';
  if (isFreeLocalProvider(provider)) {
    return 0n;
  }

  const tariff = resolveTariff(tariffOrModel ?? usage.model);
  if (tariff.freeLocal) {
    return 0n;
  }

  const totalInput = toNonNegativeBigInt(
    usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? 0n
  );
  const rawCached = toNonNegativeBigInt(
    usage.cachedInputTokens ?? usage.cached_input_tokens ?? usage.cached_tokens ?? 0n
  );
  const cachedInput = rawCached > totalInput ? totalInput : rawCached;
  const uncachedInput = totalInput - cachedInput;
  const output = toNonNegativeBigInt(
    usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? 0n
  );

  return (
    ceilDivMillion(uncachedInput, tariff.inputPerMillionMicroUsd) +
    ceilDivMillion(cachedInput, tariff.cachedInputPerMillionMicroUsd) +
    ceilDivMillion(output, tariff.outputPerMillionMicroUsd)
  );
}

/**
 * Integer BigInt micro-USD session billing meter and budget guard.
 * Preserves retiredBase across resetSession() so session clears never bypass
 * the configured maxSessionMicroUsd budget cap.
 */
export class SessionMeter {
  constructor({
    maxSessionMicroUsd = 5_000_000n,
    defaultReserveMicroUsd = 50_000n,
    tariffs = {},
  } = {}) {
    this.maxSessionMicroUsd =
      maxSessionMicroUsd === null ? null : toNonNegativeBigInt(maxSessionMicroUsd);
    this.defaultReserveMicroUsd = toNonNegativeBigInt(defaultReserveMicroUsd, 50_000n);
    this.tariffs = { ...tariffs };

    this.retiredBase = 0n;
    this.sessionMicroUsd = 0n;
    this.reservedMicroUsd = 0n;
    this.activeReservations = new Map();

    this.httpCalls = 0;
    this.freeLocalCalls = 0;
    this.inputTokens = 0n;
    this.cachedInputTokens = 0n;
    this.outputTokens = 0n;
  }

  get totalMicroUsd() {
    return this.retiredBase + this.sessionMicroUsd;
  }

  get effectiveMicroUsd() {
    return this.retiredBase + this.sessionMicroUsd + this.reservedMicroUsd;
  }

  quoteMicroUsd(usage, tariffOrModel) {
    const provider = usage?.provider ?? '';
    if (isFreeLocalProvider(provider)) return 0n;
    const tariff = resolveTariff(tariffOrModel ?? usage?.model, this.tariffs);
    return quoteMicroUsd(usage, tariff);
  }

  remainingMicroUsd() {
    if (this.maxSessionMicroUsd === null) return null;
    const rem = this.maxSessionMicroUsd - this.effectiveMicroUsd;
    return rem > 0n ? rem : 0n;
  }

  isOverBudget(additionalMicroUsd = 0n) {
    if (this.maxSessionMicroUsd === null) return false;
    const extra = toNonNegativeBigInt(additionalMicroUsd, 0n);
    if (extra > 0n) {
      return this.effectiveMicroUsd + extra > this.maxSessionMicroUsd;
    }
    if (this.maxSessionMicroUsd === 0n) {
      return this.effectiveMicroUsd > 0n;
    }
    return this.effectiveMicroUsd >= this.maxSessionMicroUsd;
  }

  reserveHttp({
    provider = 'openai-api',
    model = '',
    estimatedMicroUsd = undefined,
    estimatedUsage = undefined,
  } = {}) {
    const reservationId = randomUUID();
    if (isFreeLocalProvider(provider)) {
      this.activeReservations.set(reservationId, {
        amountMicroUsd: 0n,
        provider,
        model,
        billingClass: 'FreeLocal',
        createdAtMs: Date.now(),
      });
      return {
        ok: true,
        reservationId,
        reservedMicroUsd: 0n,
        billingClass: 'FreeLocal',
        remainingMicroUsd: this.remainingMicroUsd(),
      };
    }

    const amount =
      estimatedMicroUsd !== undefined
        ? toNonNegativeBigInt(estimatedMicroUsd)
        : estimatedUsage
          ? this.quoteMicroUsd({ ...estimatedUsage, provider, model }, model)
          : this.defaultReserveMicroUsd;

    if (this.maxSessionMicroUsd !== null && this.effectiveMicroUsd + amount > this.maxSessionMicroUsd) {
      return {
        ok: false,
        code: 'ERR_BUDGET_EXCEEDED',
        error: `Reservation of ${amount} micro-USD exceeds remaining budget (${this.remainingMicroUsd()} micro-USD)`,
        reservationId: null,
        reservedMicroUsd: 0n,
        billingClass: 'Paid',
        remainingMicroUsd: this.remainingMicroUsd(),
      };
    }

    this.reservedMicroUsd += amount;
    this.activeReservations.set(reservationId, {
      amountMicroUsd: amount,
      provider,
      model,
      billingClass: 'Paid',
      createdAtMs: Date.now(),
    });

    return {
      ok: true,
      reservationId,
      reservedMicroUsd: amount,
      billingClass: 'Paid',
      remainingMicroUsd: this.remainingMicroUsd(),
    };
  }

  releaseReservation(reservationId) {
    if (!reservationId || !this.activeReservations.has(reservationId)) {
      return false;
    }
    const entry = this.activeReservations.get(reservationId);
    this.activeReservations.delete(reservationId);
    this.reservedMicroUsd -= entry.amountMicroUsd;
    if (this.reservedMicroUsd < 0n) this.reservedMicroUsd = 0n;
    return true;
  }

  recordUsage({
    reservationId = undefined,
    provider = 'openai-api',
    model = '',
    inputTokens = 0,
    cachedInputTokens = 0,
    outputTokens = 0,
    input_tokens = undefined,
    cached_input_tokens = undefined,
    output_tokens = undefined,
    microUsd = undefined,
    tariff = undefined,
  } = {}) {
    if (reservationId) {
      this.releaseReservation(reservationId);
    }

    const inTok = toNonNegativeBigInt(input_tokens ?? inputTokens);
    const cachedTok = toNonNegativeBigInt(cached_input_tokens ?? cachedInputTokens);
    const outTok = toNonNegativeBigInt(output_tokens ?? outputTokens);

    this.inputTokens += inTok;
    this.cachedInputTokens += cachedTok;
    this.outputTokens += outTok;

    const freeLocal = isFreeLocalProvider(provider);
    const billingClass = freeLocal ? 'FreeLocal' : 'Paid';
    const costMicroUsd = freeLocal
      ? 0n
      : microUsd !== undefined
        ? toNonNegativeBigInt(microUsd)
        : this.quoteMicroUsd(
            {
              provider,
              model,
              inputTokens: inTok,
              cachedInputTokens: cachedTok,
              outputTokens: outTok,
            },
            tariff ?? model
          );

    if (freeLocal) {
      this.freeLocalCalls += 1;
    } else {
      this.httpCalls += 1;
    }

    this.sessionMicroUsd += costMicroUsd;

    return {
      costMicroUsd,
      billingClass,
      sessionMicroUsd: this.sessionMicroUsd,
      retiredBase: this.retiredBase,
      totalMicroUsd: this.totalMicroUsd,
      overBudget: this.isOverBudget(),
      remainingMicroUsd: this.remainingMicroUsd(),
    };
  }

  resetSession() {
    this.retiredBase += this.sessionMicroUsd;
    this.sessionMicroUsd = 0n;
    this.activeReservations.clear();
    this.reservedMicroUsd = 0n;
    this.httpCalls = 0;
    this.freeLocalCalls = 0;
    this.inputTokens = 0n;
    this.cachedInputTokens = 0n;
    this.outputTokens = 0n;

    return {
      retiredBase: this.retiredBase,
      sessionMicroUsd: this.sessionMicroUsd,
      totalMicroUsd: this.totalMicroUsd,
      overBudget: this.isOverBudget(),
    };
  }

  getSnapshot() {
    return {
      retiredBase: this.retiredBase,
      sessionMicroUsd: this.sessionMicroUsd,
      reservedMicroUsd: this.reservedMicroUsd,
      totalMicroUsd: this.totalMicroUsd,
      effectiveMicroUsd: this.effectiveMicroUsd,
      maxSessionMicroUsd: this.maxSessionMicroUsd,
      remainingMicroUsd: this.remainingMicroUsd(),
      overBudget: this.isOverBudget(),
      activeReservations: this.activeReservations.size,
      httpCalls: this.httpCalls,
      freeLocalCalls: this.freeLocalCalls,
      inputTokens: this.inputTokens,
      cachedInputTokens: this.cachedInputTokens,
      outputTokens: this.outputTokens,
    };
  }
}
