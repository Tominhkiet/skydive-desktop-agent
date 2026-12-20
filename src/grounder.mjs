import { createHash } from 'node:crypto';

export const DECIDER_HIGH = 0.8;
export const DECIDER_LOW = 0.2;
export const DEFAULT_GROUNDER_CACHE_SIZE = 8;
export const DEFAULT_DECIDER_TIMEOUT_MS = 250;
export const DEFAULT_GROUNDER_TIMEOUT_MS = 15000;

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function normalizeRoi(roi) {
  if (!roi || typeof roi !== 'object') {
    return { x: 0, y: 0, w: 1, h: 1 };
  }
  const x = clamp01(roi.x ?? roi.left ?? 0);
  const y = clamp01(roi.y ?? roi.top ?? 0);
  let w = roi.w ?? roi.width;
  let h = roi.h ?? roi.height;
  if (w == null && roi.right != null) w = Number(roi.right) - x;
  if (h == null && roi.bottom != null) h = Number(roi.bottom) - y;
  w = clamp01(w == null ? 1 - x : w);
  h = clamp01(h == null ? 1 - y : h);
  if (w <= 0) w = 1 - x || 1;
  if (h <= 0) h = 1 - y || 1;
  return { x, y, w, h };
}

function formatRoiKey(roi) {
  const r = normalizeRoi(roi);
  return `${r.x.toFixed(4)},${r.y.toFixed(4)},${r.w.toFixed(4)},${r.h.toFixed(4)}`;
}

function decodeDataUrlBuffer(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) return null;
  const trimmed = dataUrl.trim();
  const commaIdx = trimmed.indexOf(',');
  const b64 = trimmed.startsWith('data:') && commaIdx !== -1 ? trimmed.slice(commaIdx + 1) : trimmed;
  if (!b64) return null;
  try {
    return Buffer.from(b64, 'base64');
  } catch {
    return null;
  }
}

function ensureBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

/**
 * Byte-verified LRU cache for visual grounding results.
 * Keyed by sha256(cropBuffer) + width + height + normalized query + roiKey.
 * Explicitly excludes observation_id so identical crops across turns hit immediately.
 * Verifies exact Buffer.equals(entry.cropBuffer, cropBuffer) on lookup to guarantee 0 collisions.
 */
export class GroundingCache {
  constructor(maxEntries = DEFAULT_GROUNDER_CACHE_SIZE) {
    this.maxEntries = Math.max(1, Number.isInteger(maxEntries) ? maxEntries : DEFAULT_GROUNDER_CACHE_SIZE);
    this._map = new Map();
    this._hits = 0;
    this._misses = 0;
    this._collisionsRejected = 0;
  }

  get size() {
    return this._map.size;
  }

  makeKey({ cropBuffer, width = 0, height = 0, query = '', roi = null }) {
    const buf = ensureBuffer(cropBuffer);
    if (!buf || buf.length === 0) return null;
    const hash = createHash('sha256').update(buf).digest('hex');
    const normQuery = normalizeText(query);
    const roiKey = formatRoiKey(roi);
    const w = Math.max(0, Math.round(Number(width) || 0));
    const h = Math.max(0, Math.round(Number(height) || 0));
    return `${hash}|${w}x${h}|${normQuery}|${roiKey}`;
  }

  get({ cropBuffer, width = 0, height = 0, query = '', roi = null }) {
    const buf = ensureBuffer(cropBuffer);
    if (!buf || buf.length === 0) {
      this._misses += 1;
      return null;
    }
    const key = this.makeKey({ cropBuffer: buf, width, height, query, roi });
    if (!key || !this._map.has(key)) {
      this._misses += 1;
      return null;
    }
    const entry = this._map.get(key);
    if (!Buffer.isBuffer(entry.cropBuffer) || !entry.cropBuffer.equals(buf)) {
      this._collisionsRejected += 1;
      this._misses += 1;
      return null;
    }
    // Refresh LRU recency
    this._map.delete(key);
    this._map.set(key, entry);
    this._hits += 1;
    return {
      x: entry.x,
      y: entry.y,
      bbox: entry.bbox ? [...entry.bbox] : null,
      label: entry.label,
      confidence: entry.confidence,
      space: 'normalized',
      cachedAt: entry.cachedAt,
    };
  }

  set({ cropBuffer, width = 0, height = 0, query = '', roi = null, result }) {
    const buf = ensureBuffer(cropBuffer);
    if (!buf || buf.length === 0 || !result || !Number.isFinite(result.x) || !Number.isFinite(result.y)) {
      return false;
    }
    const key = this.makeKey({ cropBuffer: buf, width, height, query, roi });
    if (!key) return false;

    const entry = {
      cropBuffer: Buffer.from(buf),
      x: clamp01(result.x),
      y: clamp01(result.y),
      bbox: Array.isArray(result.bbox) && result.bbox.length === 4 ? result.bbox.map(clamp01) : null,
      label: typeof result.label === 'string' ? result.label : '',
      confidence: Number.isFinite(result.confidence) ? clamp01(result.confidence) : 1,
      cachedAt: Date.now(),
    };

    if (this._map.has(key)) {
      this._map.delete(key);
    }
    this._map.set(key, entry);

    while (this._map.size > this.maxEntries) {
      const oldestKey = this._map.keys().next().value;
      this._map.delete(oldestKey);
    }
    return true;
  }

  clear() {
    this._map.clear();
  }

  stats() {
    return {
      size: this._map.size,
      maxEntries: this.maxEntries,
      hits: this._hits,
      misses: this._misses,
      collisionsRejected: this._collisionsRejected,
    };
  }
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/["'`“”‘’[\]()]/g, ' ')
    .replace(/[^\p{L}\p{N}\s._:/+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const UI_AFFIX_PREFIXES = [
  'the ',
  'a ',
  'an ',
  'click ',
  'press ',
  'tap ',
  'select ',
  'open ',
  'button ',
  'btn ',
  'icon ',
  'tab ',
  'link ',
  'menu ',
  'item ',
  'field ',
  'input ',
  'checkbox ',
  'radio ',
  'toggle ',
  'switch ',
  'nut ',
  'nút ',
  'bieu tuong ',
  'biểu tượng ',
  'o ',
  'ô ',
];

const UI_AFFIX_SUFFIXES = [
  ' button',
  ' btn',
  ' icon',
  ' tab',
  ' link',
  ' menu item',
  ' menu',
  ' item',
  ' field',
  ' input',
  ' box',
  ' checkbox',
  ' radio',
  ' toggle',
  ' switch',
  ' control',
];

function stripUiAffixes(text) {
  let s = normalizeText(text);
  let changed = true;
  while (changed && s.length > 0) {
    changed = false;
    for (const prefix of UI_AFFIX_PREFIXES) {
      if (s.startsWith(prefix)) {
        s = s.slice(prefix.length).trim();
        changed = true;
      }
    }
    for (const suffix of UI_AFFIX_SUFFIXES) {
      if (s.endsWith(suffix)) {
        s = s.slice(0, -suffix.length).trim();
        changed = true;
      }
    }
  }
  return s;
}

function getCandidateLabel(cand) {
  if (!cand || typeof cand !== 'object') return '';
  return String(cand.label ?? cand.name ?? cand.text ?? cand.title ?? '').trim();
}

/**
 * Deterministic local candidate reranker.
 * Matches normalized exact label or "the <X> button" stripped label.
 * Ties always return null so ambiguous targets never silently pick the wrong control.
 */
export function rerankCandidatesLocal(query, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const rawQuery = normalizeText(query);
  const strippedQuery = stripUiAffixes(query);
  if (!rawQuery && !strippedQuery) return null;

  // Tier 1: exact normalized label match
  const exactMatches = [];
  for (const cand of candidates) {
    const label = normalizeText(getCandidateLabel(cand));
    if (label && label === rawQuery) {
      exactMatches.push(cand);
    }
  }
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) return null;

  // Tier 2: stripped UI-affix match ("the Save button" <-> "Save")
  if (strippedQuery) {
    const strippedMatches = [];
    for (const cand of candidates) {
      const candLabel = getCandidateLabel(cand);
      const normLabel = normalizeText(candLabel);
      const strippedLabel = stripUiAffixes(candLabel);
      if (
        (normLabel && normLabel === strippedQuery) ||
        (strippedLabel && strippedLabel === strippedQuery)
      ) {
        strippedMatches.push(cand);
      }
    }
    if (strippedMatches.length === 1) return strippedMatches[0];
    if (strippedMatches.length > 1) return null;
  }

  return null;
}

function extractJsonPayload(rawText) {
  if (rawText && typeof rawText === 'object') return rawText;
  const text = String(rawText || '').trim();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {}

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(text.slice(firstBrace, lastBrace + 1));
    } catch {}
  }

  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      return JSON.parse(text.slice(firstBracket, lastBracket + 1));
    } catch {}
  }

  return null;
}

function inferCoordSpace(explicitSpace, values, dims = {}) {
  const s = String(explicitSpace || '').toLowerCase().trim();
  if (s === 'norm1000' || s === '0_1000' || s === '1000') return 'norm1000';
  if (s === 'normalized' || s === 'norm' || s === '0_1' || s === 'unit') return 'normalized';
  if (s === 'pixel' || s === 'pixels' || s === 'px') return 'pixel';

  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return 'normalized';
  const maxVal = Math.max(...finite.map((v) => Math.abs(v)));
  if (maxVal <= 1.0) return 'normalized';
  if (maxVal <= 1000.0) return 'norm1000';
  if (dims.width > 0 && dims.height > 0) return 'pixel';
  return 'norm1000';
}

function scaleCoordValue(val, axis, space, dims = {}) {
  const n = Number(val);
  if (!Number.isFinite(n)) return NaN;
  if (space === 'normalized') return clamp01(n);
  if (space === 'norm1000') return clamp01(n / 1000);
  if (space === 'pixel') {
    const denom = axis === 'x' ? Number(dims.width) : Number(dims.height);
    if (Number.isFinite(denom) && denom > 0) {
      return clamp01(n / denom);
    }
    return clamp01(n / 1000);
  }
  return clamp01(n);
}

function parseBboxObject(rawBbox, explicitSpace, dims = {}) {
  let arr = null;
  if (Array.isArray(rawBbox) && rawBbox.length === 4) {
    arr = rawBbox.map(Number);
  } else if (rawBbox && typeof rawBbox === 'object') {
    if (
      rawBbox.x1 != null &&
      rawBbox.y1 != null &&
      rawBbox.x2 != null &&
      rawBbox.y2 != null
    ) {
      arr = [Number(rawBbox.x1), Number(rawBbox.y1), Number(rawBbox.x2), Number(rawBbox.y2)];
    } else if (
      rawBbox.left != null &&
      rawBbox.top != null &&
      rawBbox.right != null &&
      rawBbox.bottom != null
    ) {
      arr = [Number(rawBbox.left), Number(rawBbox.top), Number(rawBbox.right), Number(rawBbox.bottom)];
    } else if (
      rawBbox.x != null &&
      rawBbox.y != null &&
      (rawBbox.w != null || rawBbox.width != null) &&
      (rawBbox.h != null || rawBbox.height != null)
    ) {
      const x = Number(rawBbox.x);
      const y = Number(rawBbox.y);
      const w = Number(rawBbox.w ?? rawBbox.width);
      const h = Number(rawBbox.h ?? rawBbox.height);
      arr = [x, y, x + w, y + h];
    }
  }
  if (!arr || arr.some((v) => !Number.isFinite(v))) return null;

  const space = inferCoordSpace(explicitSpace, arr, dims);
  const x1 = scaleCoordValue(arr[0], 'x', space, dims);
  const y1 = scaleCoordValue(arr[1], 'y', space, dims);
  const x2 = scaleCoordValue(arr[2], 'x', space, dims);
  const y2 = scaleCoordValue(arr[3], 'y', space, dims);

  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);

  return {
    bbox: [minX, minY, maxX, maxY],
    x: clamp01((minX + maxX) / 2),
    y: clamp01((minY + maxY) / 2),
    space,
  };
}

function parseSingleEntry(obj, fallbackSpace, dims = {}) {
  if (!obj || typeof obj !== 'object') return null;
  const declaredSpace = obj.space ?? obj.coord_space ?? obj.coordinate_space ?? fallbackSpace;

  let rawX = obj.x ?? obj.cx ?? obj.norm_x ?? obj.normX;
  let rawY = obj.y ?? obj.cy ?? obj.norm_y ?? obj.normY;
  if (Array.isArray(obj.point) && obj.point.length >= 2) {
    rawX = obj.point[0];
    rawY = obj.point[1];
  } else if (obj.point && typeof obj.point === 'object') {
    rawX = obj.point.x;
    rawY = obj.point.y;
  }

  const rawBbox = obj.bbox ?? obj.box ?? obj.bounds ?? obj.rect;
  const parsedBbox = rawBbox ? parseBboxObject(rawBbox, declaredSpace, dims) : null;

  let x = NaN;
  let y = NaN;
  let inferredSpace = parsedBbox ? parsedBbox.space : null;

  if (rawX != null && rawY != null) {
    const nx = Number(rawX);
    const ny = Number(rawY);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      const space = inferCoordSpace(declaredSpace, [nx, ny], dims);
      x = scaleCoordValue(nx, 'x', space, dims);
      y = scaleCoordValue(ny, 'y', space, dims);
      inferredSpace = space;
    }
  } else if (parsedBbox) {
    x = parsedBbox.x;
    y = parsedBbox.y;
  }

  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

  return {
    x,
    y,
    bbox: parsedBbox ? parsedBbox.bbox : null,
    label: getCandidateLabel(obj),
    confidence: Number.isFinite(Number(obj.confidence ?? obj.score))
      ? clamp01(Number(obj.confidence ?? obj.score))
      : 1,
    rawSpace: inferredSpace || 'normalized',
  };
}

/**
 * Parses model grounding output supporting norm1000 ([0,1000] -> [0,1]),
 * normalized ([0,1]), pixel, bbox, and candidates[].
 */
export function parseGroundingResponse(rawText, dims = {}) {
  const payload = extractJsonPayload(rawText);
  if (!payload) {
    return {
      ok: false,
      x: null,
      y: null,
      bbox: null,
      label: '',
      confidence: 0,
      space: 'normalized',
      rawSpace: null,
      candidates: [],
      notFound: false,
      reason: 'invalid_json',
    };
  }

  if (Array.isArray(payload)) {
    // Either a bare [x, y] point, [x1, y1, x2, y2] bbox, or array of candidate objects
    if (payload.length === 2 && payload.every((v) => Number.isFinite(Number(v)))) {
      const entry = parseSingleEntry({ point: payload }, null, dims);
      if (entry) {
        return {
          ok: true,
          ...entry,
          space: 'normalized',
          candidates: [entry],
          notFound: false,
          reason: null,
        };
      }
    }
    if (payload.length === 4 && payload.every((v) => Number.isFinite(Number(v)))) {
      const entry = parseSingleEntry({ bbox: payload }, null, dims);
      if (entry) {
        return {
          ok: true,
          ...entry,
          space: 'normalized',
          candidates: [entry],
          notFound: false,
          reason: null,
        };
      }
    }
    const candidates = payload
      .map((item) => parseSingleEntry(item, null, dims))
      .filter(Boolean);
    if (candidates.length > 0) {
      return {
        ok: true,
        ...candidates[0],
        space: 'normalized',
        candidates,
        notFound: false,
        reason: null,
      };
    }
    return {
      ok: false,
      x: null,
      y: null,
      bbox: null,
      label: '',
      confidence: 0,
      space: 'normalized',
      rawSpace: null,
      candidates: [],
      notFound: true,
      reason: 'empty_candidates',
    };
  }

  if (payload.found === false || payload.not_found === true || payload.status === 'not_found') {
    return {
      ok: false,
      x: null,
      y: null,
      bbox: null,
      label: '',
      confidence: 0,
      space: 'normalized',
      rawSpace: payload.space || null,
      candidates: [],
      notFound: true,
      reason: String(payload.reason || 'target_not_found'),
    };
  }

  const rootSpace = payload.space ?? payload.coord_space ?? payload.coordinate_space ?? null;
  const candidates = Array.isArray(payload.candidates)
    ? payload.candidates.map((c) => parseSingleEntry(c, rootSpace, dims)).filter(Boolean)
    : [];

  const primary = parseSingleEntry(payload, rootSpace, dims);
  if (primary) {
    return {
      ok: true,
      ...primary,
      space: 'normalized',
      candidates: candidates.length > 0 ? candidates : [primary],
      notFound: false,
      reason: null,
    };
  }

  if (candidates.length > 0) {
    return {
      ok: true,
      ...candidates[0],
      space: 'normalized',
      candidates,
      notFound: false,
      reason: null,
    };
  }

  return {
    ok: false,
    x: null,
    y: null,
    bbox: null,
    label: '',
    confidence: 0,
    space: 'normalized',
    rawSpace: rootSpace,
    candidates: [],
    notFound: true,
    reason: 'no_coordinates_parsed',
  };
}

function mapRoiToScreen(roiCoords, roi) {
  const r = normalizeRoi(roi);
  const x = clamp01(r.x + clamp01(roiCoords.x) * r.w);
  const y = clamp01(r.y + clamp01(roiCoords.y) * r.h);
  let bbox = null;
  if (Array.isArray(roiCoords.bbox) && roiCoords.bbox.length === 4) {
    bbox = [
      clamp01(r.x + clamp01(roiCoords.bbox[0]) * r.w),
      clamp01(r.y + clamp01(roiCoords.bbox[1]) * r.h),
      clamp01(r.x + clamp01(roiCoords.bbox[2]) * r.w),
      clamp01(r.y + clamp01(roiCoords.bbox[3]) * r.h),
    ];
  }
  return { x, y, bbox };
}

function matchUiaMarks(query, uiaMarks, dims = {}) {
  if (!Array.isArray(uiaMarks) || uiaMarks.length === 0 || !query) return null;
  const prepared = [];
  for (const mark of uiaMarks) {
    if (!mark || typeof mark !== 'object') continue;
    const label = getCandidateLabel(mark);
    if (!label) continue;
    const parsed = parseSingleEntry(mark, mark.space ?? null, dims);
    if (!parsed) continue;
    prepared.push({
      ...parsed,
      label,
      id: mark.id ?? mark.markId ?? null,
      controlType: mark.controlType ?? mark.role ?? null,
    });
  }
  if (prepared.length === 0) return null;
  return rerankCandidatesLocal(query, prepared);
}

function buildCompletionsEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

/**
 * Grounds a visual target query to normalized screen coordinates.
 * 1) Bypasses model calls when uiaMarks already matches cleanly.
 * 2) Checks byte-verified GroundingCache (ROI-relative).
 * 3) Calls LOCAL_GROUNDER_URL or OpenAI-compatible 1-shot stateless endpoint with enable_thinking: false and temperature: 0.
 */
export async function groundTarget({
  query,
  roi = null,
  imageDataUrl = '',
  cropBuffer = null,
  width = 0,
  height = 0,
  uiaMarks = null,
  config = {},
  cache = null,
} = {}) {
  const trimmedQuery = String(query || '').trim();
  if (!trimmedQuery) {
    return { ok: false, source: 'invalid', x: null, y: null, reason: 'empty_query' };
  }

  const dims = { width: Number(width) || 0, height: Number(height) || 0 };

  // 1. UIA bypass when UI Automation marks already resolve the target cleanly
  const uiaMatch = matchUiaMarks(trimmedQuery, uiaMarks, dims);
  if (uiaMatch) {
    return {
      ok: true,
      source: 'uia_bypass',
      x: uiaMatch.x,
      y: uiaMatch.y,
      roiX: uiaMatch.x,
      roiY: uiaMatch.y,
      bbox: uiaMatch.bbox,
      label: uiaMatch.label,
      markId: uiaMatch.id,
      confidence: uiaMatch.confidence,
      cached: false,
      latencyMs: 0,
    };
  }

  const effectiveBuffer = ensureBuffer(cropBuffer) || decodeDataUrlBuffer(imageDataUrl);
  const normRoi = normalizeRoi(roi);

  // 2. Byte-verified GroundingCache check (ROI-relative)
  if (cache && typeof cache.get === 'function' && effectiveBuffer) {
    const hit = cache.get({
      cropBuffer: effectiveBuffer,
      width: dims.width,
      height: dims.height,
      query: trimmedQuery,
      roi: normRoi,
    });
    if (hit) {
      const mapped = mapRoiToScreen(hit, normRoi);
      return {
        ok: true,
        source: 'cache',
        x: mapped.x,
        y: mapped.y,
        roiX: hit.x,
        roiY: hit.y,
        bbox: mapped.bbox,
        label: hit.label,
        confidence: hit.confidence,
        cached: true,
        latencyMs: 0,
      };
    }
  }

  // 3. Stateless 1-shot local grounder or OpenAI-compatible VLM call
  const localUrl = String(config.localGrounderUrl ?? process.env.LOCAL_GROUNDER_URL ?? '').trim();
  const openaiBase = String(config.openaiBaseUrl ?? process.env.OPENAI_BASE_URL ?? '').trim();
  const useLocal = Boolean(localUrl);
  const endpoint = buildCompletionsEndpoint(useLocal ? localUrl : openaiBase);
  if (!endpoint) {
    return { ok: false, source: 'unconfigured', x: null, y: null, reason: 'grounder_endpoint_unconfigured' };
  }

  let dataUrl = String(imageDataUrl || '').trim();
  if (!dataUrl && effectiveBuffer) {
    dataUrl = `data:image/jpeg;base64,${effectiveBuffer.toString('base64')}`;
  }
  if (!dataUrl) {
    return { ok: false, source: 'invalid', x: null, y: null, reason: 'missing_image' };
  }

  const model = useLocal
    ? String(config.localGrounderModel ?? process.env.LOCAL_GROUNDER_MODEL ?? 'grounder').trim()
    : String(config.openaiVisionModel ?? process.env.OPENAI_VISION_MODEL ?? 'gpt-4.1-mini').trim();
  const apiKey = useLocal
    ? String(config.localGrounderApiKey ?? process.env.LOCAL_GROUNDER_API_KEY ?? '').trim()
    : String(config.openaiApiKey ?? process.env.OPENAI_API_KEY ?? '').trim();

  const systemPrompt =
    'You are a stateless UI element grounder. Locate the requested target in the image and reply with strict JSON only: ' +
    '{"space":"norm1000","x":<0..1000>,"y":<0..1000>,"bbox":[x1,y1,x2,y2],"label":"<exact visible label>","candidates":[{"label":"...","x":<0..1000>,"y":<0..1000>,"bbox":[x1,y1,x2,y2]}]}. ' +
    'If the target is not visible, reply {"found":false,"reason":"not_visible"}. No markdown or prose.';

  const body = {
    model,
    temperature: 0,
    max_tokens: 220,
    enable_thinking: false,
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          { type: 'text', text: `Target: ${trimmedQuery}` },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
  };

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const timeoutMs = Math.max(500, Number(config.timeoutMs) || DEFAULT_GROUNDER_TIMEOUT_MS);
  const fetchImpl = typeof config.fetchImpl === 'function' ? config.fetchImpl : globalThis.fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('grounder_timeout')), timeoutMs);

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return {
        ok: false,
        source: useLocal ? 'local_grounder' : 'cloud_grounder',
        x: null,
        y: null,
        reason: `http_${res.status}`,
        latencyMs,
      };
    }

    const json = await res.json();
    const rawContent =
      json?.choices?.[0]?.message?.content ??
      json?.output_text ??
      (typeof json === 'string' ? json : JSON.stringify(json));

    const parsed = parseGroundingResponse(rawContent, dims);
    if (!parsed.ok) {
      return {
        ok: false,
        source: useLocal ? 'local_grounder' : 'cloud_grounder',
        x: null,
        y: null,
        notFound: parsed.notFound,
        reason: parsed.reason || 'parse_failed',
        latencyMs,
      };
    }

    let chosen = {
      x: parsed.x,
      y: parsed.y,
      bbox: parsed.bbox,
      label: parsed.label,
      confidence: parsed.confidence,
    };

    if (parsed.candidates.length > 1) {
      const reranked = rerankCandidatesLocal(trimmedQuery, parsed.candidates);
      if (reranked) {
        chosen = reranked;
      }
    }

    // Store ROI-relative normalized coordinates in cache
    if (cache && typeof cache.set === 'function' && effectiveBuffer) {
      cache.set({
        cropBuffer: effectiveBuffer,
        width: dims.width,
        height: dims.height,
        query: trimmedQuery,
        roi: normRoi,
        result: chosen,
      });
    }

    const mapped = mapRoiToScreen(chosen, normRoi);
    return {
      ok: true,
      source: useLocal ? 'local_grounder' : 'cloud_grounder',
      x: mapped.x,
      y: mapped.y,
      roiX: chosen.x,
      roiY: chosen.y,
      bbox: mapped.bbox,
      label: chosen.label,
      confidence: chosen.confidence,
      candidates: parsed.candidates,
      cached: false,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err?.name === 'AbortError' || String(err?.message || '').includes('timeout');
    return {
      ok: false,
      source: useLocal ? 'local_grounder' : 'cloud_grounder',
      x: null,
      y: null,
      reason: isAbort ? 'timeout' : 'network_error',
      latencyMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

function failClosedVerdict(kind, reason, latencyMs = 0) {
  const verdict = kind === 'risk_escalation' ? 'Review' : 'Uncertain';
  return {
    ok: false,
    verdict,
    confidence: 0,
    score: null,
    failClosed: true,
    reason,
    latencyMs,
  };
}

function resolveDeciderUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.endsWith('/v1/decider') || clean.endsWith('/v1/systemone')) {
    return clean;
  }
  return `${clean}/v1/decider`;
}

function applyDeciderThresholds(kind, payload) {
  const scoreRaw = payload?.score ?? payload?.probability ?? payload?.prob_yes ?? payload?.confidence;
  const hasScore = scoreRaw != null && Number.isFinite(Number(scoreRaw));
  const score = hasScore ? clamp01(Number(scoreRaw)) : null;
  const rawVerdict = String(payload?.verdict || '').trim();

  if (kind === 'risk_escalation') {
    if (score !== null) {
      if (score >= DECIDER_HIGH) return { verdict: 'Review', score };
      if (score <= DECIDER_LOW) return { verdict: 'Allow', score };
      // Ambiguous band fails closed to Review for safety
      return { verdict: 'Review', score };
    }
    if (rawVerdict === 'Allow' || rawVerdict === 'Review') {
      return { verdict: rawVerdict, score };
    }
    return { verdict: 'Review', score };
  }

  if (kind === 'assess_condition') {
    if (score !== null) {
      if (score >= DECIDER_HIGH) return { verdict: 'True', score };
      if (score <= DECIDER_LOW) return { verdict: 'False', score };
      return { verdict: 'Uncertain', score };
    }
    if (rawVerdict === 'True' || rawVerdict === 'False' || rawVerdict === 'Uncertain') {
      return { verdict: rawVerdict, score };
    }
    return { verdict: 'Uncertain', score };
  }

  // Default: verify_frames
  if (score !== null) {
    if (score >= DECIDER_HIGH) return { verdict: 'Confirmed', score };
    if (score <= DECIDER_LOW) return { verdict: 'Contradicted', score };
    return { verdict: 'Uncertain', score };
  }
  if (rawVerdict === 'Confirmed' || rawVerdict === 'Contradicted' || rawVerdict === 'Uncertain') {
    return { verdict: rawVerdict, score };
  }
  return { verdict: 'Uncertain', score };
}

/**
 * Calls optional local System-1 decider sidecar (/v1/decider or /v1/systemone)
 * with HIGH=0.8 / LOW=0.2 thresholds and strict fail-closed semantics on timeout/error.
 */
export async function assessLocalDecider({
  kind = 'verify_frames',
  beforeDataUrl = null,
  afterDataUrl = null,
  expectedEffect = '',
  condition = '',
  action = null,
  config = {},
  timeoutMs = DEFAULT_DECIDER_TIMEOUT_MS,
} = {}) {
  const baseUrl = String(config.localDeciderUrl ?? process.env.LOCAL_DECIDER_URL ?? '').trim();
  const endpoint = resolveDeciderUrl(baseUrl);
  if (!endpoint) {
    return failClosedVerdict(kind, 'local_decider_unconfigured', 0);
  }

  const effectiveTimeout = Math.max(10, Number(timeoutMs) || DEFAULT_DECIDER_TIMEOUT_MS);
  const fetchImpl = typeof config.fetchImpl === 'function' ? config.fetchImpl : globalThis.fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('decider_timeout')), effectiveTimeout);

  const payload = {
    kind,
    before_image: beforeDataUrl || null,
    after_image: afterDataUrl || null,
    expected_effect: expectedEffect || '',
    condition: condition || '',
    action: action || null,
    thresholds: { high: DECIDER_HIGH, low: DECIDER_LOW },
  };

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return failClosedVerdict(kind, `http_${res.status}`, latencyMs);
    }

    const data = await res.json();
    const { verdict, score } = applyDeciderThresholds(kind, data);
    const failClosed =
      (kind === 'risk_escalation' && verdict === 'Review' && score !== null && score < DECIDER_HIGH && score > DECIDER_LOW) ||
      (kind !== 'risk_escalation' && verdict === 'Uncertain');

    return {
      ok: true,
      verdict,
      confidence: score !== null ? score : Number(data?.confidence ?? 0),
      score,
      failClosed,
      reason: typeof data?.reason === 'string' ? data.reason : null,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout = err?.name === 'AbortError' || String(err?.message || '').includes('timeout');
    return failClosedVerdict(kind, isTimeout ? 'timeout' : 'network_error', latencyMs);
  } finally {
    clearTimeout(timer);
  }
}
