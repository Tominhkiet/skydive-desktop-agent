import { EventEmitter } from 'node:events';

export const REALTIME_MAX_IMAGE_BYTES = 262144; // 256 KiB
export const IMAGE_BUDGET = 128;
export const CONTEXT_BUDGET = 96000;
export const PING_INTERVAL_MS = 20000;
export const RETIRED_RING_SIZE = 32;

function parseDataUrl(input) {
  if (Buffer.isBuffer(input)) {
    const base64 = input.toString('base64');
    return { mimeType: 'image/jpeg', base64, buffer: input };
  }
  const str = String(input || '').trim();
  const match = str.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (match) {
    const base64 = match[2].replace(/\s+/g, '');
    return { mimeType: match[1], base64, buffer: Buffer.from(base64, 'base64') };
  }
  const clean = str.replace(/\s+/g, '');
  return { mimeType: 'image/jpeg', base64: clean, buffer: Buffer.from(clean, 'base64') };
}

/**
 * Losslessly strips non-essential JPEG APP1/APP2/APP13/APP14/COM metadata segments
 * while keeping SOF/DHT/DQT/SOS image scan data intact.
 */
function stripJpegMetadata(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return buf;
  }
  const parts = [buf.subarray(0, 2)];
  let pos = 2;
  while (pos + 1 < buf.length) {
    if (buf[pos] !== 0xff) {
      parts.push(buf.subarray(pos));
      break;
    }
    let markerStart = pos;
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const marker = buf[pos];
    pos += 1;

    // SOS (0xDA) starts entropy-coded image scan until EOI
    if (marker === 0xda) {
      parts.push(buf.subarray(markerStart));
      break;
    }
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      parts.push(buf.subarray(markerStart, pos));
      if (marker === 0xd9) break;
      continue;
    }
    if (pos + 2 > buf.length) {
      parts.push(buf.subarray(markerStart));
      break;
    }
    const segLen = buf.readUInt16BE(pos);
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > buf.length) {
      parts.push(buf.subarray(markerStart));
      break;
    }
    // Strip APP1 (EXIF/XMP), APP2 (ICC), APP13 (IPTC), APP14 (Adobe), COM (0xFE)
    const isStrippable =
      marker === 0xe1 || marker === 0xe2 || marker === 0xed || marker === 0xee || marker === 0xfe;
    if (!isStrippable) {
      parts.push(buf.subarray(markerStart, segEnd));
    }
    pos = segEnd;
  }
  return Buffer.concat(parts);
}

/**
 * Enforces the 256 KiB realtime image cap on a JPEG data URL or base64 string.
 * First tries lossless JPEG metadata stripping; if still oversized and `options.rescaler`
 * is provided, iteratively rescales by 0.75x (up to 6 steps) until base64 <= maxBytes.
 */
export function capRealtimeJpegBase64(dataUrl, maxBytes = REALTIME_MAX_IMAGE_BYTES, options = {}) {
  const limit = Math.max(1024, Number(maxBytes) || REALTIME_MAX_IMAGE_BYTES);
  const { mimeType, base64, buffer } = parseDataUrl(dataUrl);
  if (!base64) {
    return {
      ok: false,
      mimeType,
      base64: '',
      dataUrl: '',
      bytes: 0,
      base64Bytes: 0,
      maxBytes: limit,
      scaled: false,
      scale: 1,
      reason: 'empty_image',
    };
  }

  let curBuf = buffer;
  let curB64 = base64;
  let scaled = false;
  let scale = 1.0;

  if (curB64.length <= limit) {
    return {
      ok: true,
      mimeType,
      base64: curB64,
      dataUrl: `data:${mimeType};base64,${curB64}`,
      bytes: curBuf.length,
      base64Bytes: curB64.length,
      maxBytes: limit,
      scaled: false,
      scale: 1.0,
    };
  }

  // Attempt 1: lossless JPEG metadata strip
  const stripped = stripJpegMetadata(curBuf);
  if (stripped.length < curBuf.length) {
    curBuf = stripped;
    curB64 = curBuf.toString('base64');
    if (curB64.length <= limit) {
      return {
        ok: true,
        mimeType,
        base64: curB64,
        dataUrl: `data:${mimeType};base64,${curB64}`,
        bytes: curBuf.length,
        base64Bytes: curB64.length,
        maxBytes: limit,
        scaled: false,
        scale: 1.0,
        metadataStripped: true,
      };
    }
  }

  // Attempt 2: optional rescaler stepping 0.75x
  const rescaler = typeof options.rescaler === 'function' ? options.rescaler : null;
  if (rescaler) {
    const qualities = [75, 65, 55, 45, 40, 35];
    for (let step = 0; step < 6; step += 1) {
      scale = Number((scale * 0.75).toFixed(4));
      const next = rescaler(curBuf, scale, qualities[step] || 40);
      if (!next) break;
      const parsed = parseDataUrl(next);
      curBuf = parsed.buffer;
      curB64 = parsed.base64;
      scaled = true;
      if (curB64.length <= limit) {
        return {
          ok: true,
          mimeType: parsed.mimeType || mimeType,
          base64: curB64,
          dataUrl: `data:${parsed.mimeType || mimeType};base64,${curB64}`,
          bytes: curBuf.length,
          base64Bytes: curB64.length,
          maxBytes: limit,
          scaled,
          scale,
        };
      }
    }
  }

  return {
    ok: false,
    oversized: true,
    mimeType,
    base64: '',
    dataUrl: '',
    bytes: curBuf.length,
    base64Bytes: curB64.length,
    maxBytes: limit,
    scaled,
    scale,
    reason: 'exceeds_max_bytes',
  };
}

/**
 * Unified Duplex Realtime WebSocket driver for OpenAI Realtime and Gemini Live.
 * Features:
 * - Native Node v24 globalThis.WebSocket (injectable for tests)
 * - create_response: false explicit turn control
 * - after_screen barrier: holds response.create while a frame send is in flight
 * - activeResponseId + retiredResponses ring: drops stale audio/tool events before base64 decoding
 * - 20s ping keepalive
 * - Warm-swap socket rotation at IMAGE_BUDGET=128, CONTEXT_BUDGET=96000, or goAway
 */
export class RealtimeSessionDriver extends EventEmitter {
  constructor(options = {}) {
    super();
    this.protocol = options.protocol === 'gemini-live' ? 'gemini-live' : 'openai-realtime';
    this.url = String(options.url || '').trim();
    this.apiKey = String(options.apiKey || '').trim();
    this.model = String(
      options.model ||
        (this.protocol === 'gemini-live' ? 'models/gemini-2.0-flash-live-001' : 'gpt-4o-realtime-preview')
    ).trim();
    this.instructions = String(options.instructions || '').trim();
    this.voice = String(options.voice || (this.protocol === 'gemini-live' ? 'Puck' : 'alloy')).trim();
    this.tools = Array.isArray(options.tools) ? options.tools : [];
    this.createResponse = false;

    this.imageBudget = Math.max(1, Number(options.imageBudget) || IMAGE_BUDGET);
    this.contextBudget = Math.max(1000, Number(options.contextBudget) || CONTEXT_BUDGET);
    this.pingIntervalMs = Math.max(1000, Number(options.pingIntervalMs) || PING_INTERVAL_MS);
    this.maxImageBytes = Math.max(1024, Number(options.maxImageBytes) || REALTIME_MAX_IMAGE_BYTES);
    this.rescaler = typeof options.rescaler === 'function' ? options.rescaler : null;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.retiredRingSize = Math.max(4, Number(options.retiredRingSize) || RETIRED_RING_SIZE);

    this._ws = null;
    this._pingTimer = null;
    this._connected = false;
    this._closing = false;
    this._swapping = false;
    this._epoch = 1;
    this._sessionSummary = String(options.sessionSummary || '');

    // Budgets
    this.imageCount = 0;
    this.contextTokens = 0;

    // after_screen barrier state
    this._frameInFlight = false;
    this._queuedFrame = null;
    this._pendingResponseCreate = null;

    // Response lifecycle & stale event filter
    this.activeResponseId = null;
    this.retiredResponses = [];
    this._retiredSet = new Set();

    // Runtime counters
    this.stats = {
      framesSent: 0,
      framesDroppedOversize: 0,
      audioChunksSent: 0,
      audioChunksReceived: 0,
      droppedStaleEvents: 0,
      warmSwaps: 0,
      pingsSent: 0,
      responsesCreated: 0,
    };
  }

  get connected() {
    return this._connected;
  }

  get epoch() {
    return this._epoch;
  }

  get frameInFlight() {
    return this._frameInFlight;
  }

  updateSessionSummary(summary) {
    this._sessionSummary = String(summary || '');
  }

  isResponseRetired(responseId) {
    if (!responseId) return false;
    return this._retiredSet.has(String(responseId));
  }

  _retireResponseId(responseId) {
    if (!responseId) return;
    const id = String(responseId);
    if (this._retiredSet.has(id)) return;
    this.retiredResponses.push(id);
    this._retiredSet.add(id);
    while (this.retiredResponses.length > this.retiredRingSize) {
      const evicted = this.retiredResponses.shift();
      this._retiredSet.delete(evicted);
    }
  }

  _buildSocketUrl() {
    if (this.url) return this.url;
    if (this.protocol === 'gemini-live') {
      const keyParam = this.apiKey ? `?key=${encodeURIComponent(this.apiKey)}` : '';
      return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent${keyParam}`;
    }
    return `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(this.model)}`;
  }

  _buildSocketProtocolsOrOptions() {
    if (this.protocol === 'openai-realtime' && this.apiKey) {
      return [
        'realtime',
        `openai-insecure-api-key.${this.apiKey}`,
        'openai-beta.realtime-v1',
      ];
    }
    return undefined;
  }

  _buildEffectiveInstructions() {
    if (!this._sessionSummary) return this.instructions;
    return `${this.instructions}\n\n[Session summary epoch ${this._epoch}]\n${this._sessionSummary}`.trim();
  }

  _buildSessionSetupPayload() {
    const instructions = this._buildEffectiveInstructions();
    if (this.protocol === 'gemini-live') {
      return {
        setup: {
          model: this.model,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: this.voice },
              },
            },
          },
          systemInstruction: instructions ? { parts: [{ text: instructions }] } : undefined,
          tools: this.tools.length > 0 ? [{ functionDeclarations: this.tools }] : undefined,
          realtimeInputConfig: {
            automaticActivityDetection: { disabled: false },
          },
        },
      };
    }

    return {
      type: 'session.update',
      session: {
        modalities: ['text', 'audio'],
        instructions,
        voice: this.voice,
        input_audio_format: 'pcm16',
        output_audio_format: 'pcm16',
        turn_detection: {
          type: 'server_vad',
          create_response: false,
        },
        tools: this.tools,
      },
    };
  }

  _openSocket() {
    if (typeof this.WebSocketImpl !== 'function') {
      throw new Error('WebSocket implementation unavailable (Node.js >= 22 required)');
    }
    const wsUrl = this._buildSocketUrl();
    const protocols = this._buildSocketProtocolsOrOptions();
    const ws = protocols ? new this.WebSocketImpl(wsUrl, protocols) : new this.WebSocketImpl(wsUrl);

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(ws);
      };
      const onError = (ev) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(ev instanceof Error ? ev : new Error(ev?.message || 'websocket_connect_failed'));
      };
      const cleanup = () => {
        ws.removeEventListener?.('open', onOpen);
        ws.removeEventListener?.('error', onError);
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
    });
  }

  _attachSocketListeners(ws) {
    ws.addEventListener('message', (event) => {
      if (ws !== this._ws) return;
      this._handleIncomingRaw(event?.data);
    });
    ws.addEventListener('close', (event) => {
      if (ws !== this._ws) return;
      this._connected = false;
      this._stopPing();
      this.emit('close', { code: event?.code ?? 1000, reason: event?.reason ?? '' });
    });
    ws.addEventListener('error', (event) => {
      if (ws !== this._ws) return;
      this.emit('error', event instanceof Error ? event : new Error(event?.message || 'websocket_error'));
    });
  }

  _sendJson(ws, obj) {
    if (!ws || ws.readyState !== 1) {
      return false;
    }
    ws.send(JSON.stringify(obj));
    return true;
  }

  _startPing() {
    this._stopPing();
    this._pingTimer = setInterval(() => {
      if (!this._connected || !this._ws || this._ws.readyState !== 1) return;
      this.stats.pingsSent += 1;
      if (typeof this._ws.ping === 'function') {
        try {
          this._ws.ping();
        } catch {}
      } else {
        // Standard WHATWG WebSocket has no client ping() method; emit keepalive event
        this.emit('ping', { at: Date.now(), epoch: this._epoch });
      }
    }, this.pingIntervalMs);
    if (typeof this._pingTimer.unref === 'function') {
      this._pingTimer.unref();
    }
  }

  _stopPing() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  async connect() {
    this._closing = false;
    const ws = await this._openSocket();
    this._ws = ws;
    this._connected = true;
    this._attachSocketListeners(ws);
    this._sendJson(ws, this._buildSessionSetupPayload());
    this._startPing();
    this.emit('connected', { protocol: this.protocol, epoch: this._epoch });
    return true;
  }

  disconnect(code = 1000, reason = 'client_disconnect') {
    this._closing = true;
    this._stopPing();
    this._connected = false;
    this._frameInFlight = false;
    this._queuedFrame = null;
    this._pendingResponseCreate = null;
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try {
        ws.close(code, reason);
      } catch {}
    }
  }

  sendAudioChunk(pcmBufferOrBase64) {
    if (!this._connected || !this._ws) return false;
    const base64 = Buffer.isBuffer(pcmBufferOrBase64)
      ? pcmBufferOrBase64.toString('base64')
      : String(pcmBufferOrBase64 || '').trim();
    if (!base64) return false;

    const ok =
      this.protocol === 'gemini-live'
        ? this._sendJson(this._ws, {
            realtimeInput: {
              mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: base64 }],
            },
          })
        : this._sendJson(this._ws, {
            type: 'input_audio_buffer.append',
            audio: base64,
          });

    if (ok) this.stats.audioChunksSent += 1;
    return ok;
  }

  /**
   * Sends a capped JPEG screen frame through the `after_screen` barrier.
   * While a frame send is in flight, any `requestResponse()` call is held until
   * the send finishes and no newer queued frame remains.
   */
  async sendScreenFrame(dataUrl, opts = {}) {
    if (!this._connected || !this._ws) {
      return { ok: false, reason: 'not_connected' };
    }

    if (this._frameInFlight) {
      // Newest-wins single pending slot so stale intermediate frames are skipped
      this._queuedFrame = { dataUrl, opts };
      return { ok: true, queued: true };
    }

    const capped = capRealtimeJpegBase64(dataUrl, this.maxImageBytes, { rescaler: this.rescaler });
    if (!capped.ok) {
      this.stats.framesDroppedOversize += 1;
      this.emit('frame_dropped', { reason: capped.reason, bytes: capped.base64Bytes, maxBytes: capped.maxBytes });
      return capped;
    }

    this._frameInFlight = true;
    try {
      if (typeof opts.beforeSend === 'function') {
        await opts.beforeSend(capped);
      }

      const payload =
        this.protocol === 'gemini-live'
          ? {
              realtimeInput: {
                mediaChunks: [{ mimeType: capped.mimeType, data: capped.base64 }],
              },
            }
          : {
              type: 'conversation.item.create',
              item: {
                type: 'message',
                role: 'user',
                content: [
                  {
                    type: 'input_image',
                    image_url: capped.dataUrl,
                  },
                ],
              },
            };

      const sent = this._sendJson(this._ws, payload);
      if (sent) {
        this.imageCount += 1;
        this.stats.framesSent += 1;
        this.emit('frame_sent', {
          epoch: this._epoch,
          imageCount: this.imageCount,
          base64Bytes: capped.base64Bytes,
        });
      }

      if (typeof opts.afterSend === 'function') {
        await opts.afterSend(capped);
      }
    } finally {
      this._frameInFlight = false;
    }

    // Drain newest queued frame before releasing the after_screen barrier
    if (this._queuedFrame) {
      const next = this._queuedFrame;
      this._queuedFrame = null;
      await this.sendScreenFrame(next.dataUrl, next.opts);
    } else {
      this._flushPendingResponseCreate();
    }

    // Check IMAGE_BUDGET warm-swap threshold
    if (this.imageCount >= this.imageBudget && !this._swapping && !this._closing) {
      await this.warmSwap('image_budget_reached');
    }

    return { ok: true, imageCount: this.imageCount, base64Bytes: capped.base64Bytes };
  }

  /**
   * Triggers a model response, respecting the `after_screen` barrier:
   * if a screen frame is currently in flight (or queued), holds `response.create`
   * until the screen frame completes.
   */
  requestResponse(opts = {}) {
    if (!this._connected || !this._ws) {
      return { sent: false, held: false, reason: 'not_connected' };
    }
    if (this._frameInFlight || this._queuedFrame) {
      this._pendingResponseCreate = { ...opts };
      this.emit('response_held', { reason: 'after_screen_barrier' });
      return { sent: false, held: true };
    }
    this._dispatchResponseCreate(opts);
    return { sent: true, held: false };
  }

  _flushPendingResponseCreate() {
    if (!this._pendingResponseCreate || this._frameInFlight || this._queuedFrame) return;
    if (!this._connected || !this._ws) return;
    const opts = this._pendingResponseCreate;
    this._pendingResponseCreate = null;
    this._dispatchResponseCreate(opts);
  }

  _dispatchResponseCreate(opts = {}) {
    const payload =
      this.protocol === 'gemini-live'
        ? {
            clientContent: {
              turns: opts.text ? [{ role: 'user', parts: [{ text: String(opts.text) }] }] : [],
              turnComplete: true,
            },
          }
        : {
            type: 'response.create',
            response: {
              modalities: opts.modalities || ['text', 'audio'],
              ...(opts.instructions ? { instructions: opts.instructions } : {}),
            },
          };

    if (this._sendJson(this._ws, payload)) {
      this.stats.responsesCreated += 1;
      this.emit('response_requested', { epoch: this._epoch });
    }
  }

  sendToolResult(callId, output) {
    if (!this._connected || !this._ws) return false;
    const serialized = typeof output === 'string' ? output : JSON.stringify(output ?? {});
    if (this.protocol === 'gemini-live') {
      return this._sendJson(this._ws, {
        toolResponse: {
          functionResponses: [{ id: String(callId), response: { result: serialized } }],
        },
      });
    }
    return this._sendJson(this._ws, {
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: String(callId),
        output: serialized,
      },
    });
  }

  /**
   * Cancels the currently active response and records its ID in retiredResponses
   * so any late audio/tool frames from that response are dropped before base64 decoding.
   */
  cancelActiveResponse(reason = 'barge_in') {
    const prevId = this.activeResponseId;
    if (prevId) {
      this._retireResponseId(prevId);
      this.activeResponseId = null;
    }
    this._pendingResponseCreate = null;
    if (this._connected && this._ws && this.protocol === 'openai-realtime') {
      this._sendJson(this._ws, { type: 'response.cancel' });
    }
    this.emit('response_cancelled', { responseId: prevId, reason });
    return prevId;
  }

  /**
   * Warm-swap socket rotation without dropping frames:
   * opens a new socket for epoch+1 with updated setup/summary, swaps atomically,
   * resets image/context budgets, and closes the old socket cleanly.
   */
  async warmSwap(reason = 'budget') {
    if (this._swapping || this._closing) return false;
    this._swapping = true;
    const oldWs = this._ws;
    const previousImages = this.imageCount;
    const previousTokens = this.contextTokens;
    const nextEpoch = this._epoch + 1;

    try {
      const nextWs = await this._openSocket();
      this._epoch = nextEpoch;
      this._ws = nextWs;
      this._connected = true;
      this.imageCount = 0;
      this.contextTokens = 0;
      this.activeResponseId = null;

      this._attachSocketListeners(nextWs);
      this._sendJson(nextWs, this._buildSessionSetupPayload());
      this._startPing();
      this.stats.warmSwaps += 1;

      if (oldWs) {
        try {
          oldWs.close(1000, `warm_swap:${reason}`);
        } catch {}
      }

      this.emit('warm_swap', {
        reason,
        epoch: this._epoch,
        previousImages,
        previousTokens,
      });

      // Flush any frame/response queued during swap
      if (this._queuedFrame && !this._frameInFlight) {
        const queued = this._queuedFrame;
        this._queuedFrame = null;
        await this.sendScreenFrame(queued.dataUrl, queued.opts);
      } else {
        this._flushPendingResponseCreate();
      }
      return true;
    } catch (err) {
      this.emit('error', err);
      return false;
    } finally {
      this._swapping = false;
    }
  }

  _handleIncomingRaw(rawData) {
    let text;
    if (typeof rawData === 'string') {
      text = rawData;
    } else if (Buffer.isBuffer(rawData)) {
      text = rawData.toString('utf8');
    } else if (rawData instanceof ArrayBuffer) {
      text = Buffer.from(rawData).toString('utf8');
    } else {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (this.protocol === 'gemini-live') {
      this._handleGeminiMessage(msg);
    } else {
      this._handleOpenAiMessage(msg);
    }
  }

  _handleOpenAiMessage(msg) {
    const type = String(msg?.type || '');
    const responseId = msg?.response_id || msg?.response?.id || null;

    if (type === 'response.created' && responseId) {
      if (!this.isResponseRetired(responseId)) {
        this.activeResponseId = String(responseId);
      }
      this.emit('response_created', { responseId: String(responseId) });
      return;
    }

    // Stale event gate: drop BEFORE any base64 decoding or tool emission!
    if (responseId && this.isResponseRetired(responseId)) {
      this.stats.droppedStaleEvents += 1;
      this.emit('stale_event_dropped', { type, responseId: String(responseId) });
      return;
    }

    if (type === 'response.audio.delta' || type === 'response.output_audio.delta') {
      if (typeof msg.delta === 'string' && msg.delta.length > 0) {
        const pcm = Buffer.from(msg.delta, 'base64');
        this.stats.audioChunksReceived += 1;
        this.emit('audio_delta', { responseId, pcm });
      }
      return;
    }

    if (type === 'response.text.delta' || type === 'response.audio_transcript.delta') {
      this.emit('text_delta', { responseId, delta: String(msg.delta || '') });
      return;
    }

    if (type === 'response.function_call_arguments.done') {
      let args = {};
      try {
        args = msg.arguments ? JSON.parse(msg.arguments) : {};
      } catch {}
      this.emit('tool_call', {
        responseId,
        callId: String(msg.call_id || ''),
        name: String(msg.name || ''),
        arguments: args,
      });
      return;
    }

    if (type === 'response.done') {
      const totalTokens = Number(msg?.response?.usage?.total_tokens || 0);
      if (Number.isFinite(totalTokens) && totalTokens > 0) {
        this.contextTokens = Math.max(this.contextTokens, totalTokens);
      }
      if (responseId && this.activeResponseId === String(responseId)) {
        this.activeResponseId = null;
      }
      this.emit('response_done', { responseId, usage: msg?.response?.usage || null });
      if (this.contextTokens >= this.contextBudget && !this._swapping && !this._closing) {
        void this.warmSwap('context_budget_reached');
      }
      return;
    }

    if (type === 'session.go_away' || type === 'goAway') {
      void this.warmSwap('go_away');
      return;
    }

    this.emit('event', msg);
  }

  _handleGeminiMessage(msg) {
    if (msg.goAway) {
      void this.warmSwap('go_away');
      return;
    }

    const totalTokens = Number(msg?.usageMetadata?.totalTokenCount || 0);
    if (Number.isFinite(totalTokens) && totalTokens > 0) {
      this.contextTokens = Math.max(this.contextTokens, totalTokens);
    }

    const responseId = msg?.responseId || msg?.serverContent?.turnId || this.activeResponseId || null;
    if (responseId && this.isResponseRetired(responseId)) {
      this.stats.droppedStaleEvents += 1;
      this.emit('stale_event_dropped', { type: 'gemini_message', responseId: String(responseId) });
      return;
    }

    const parts = msg?.serverContent?.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (part?.inlineData?.data && String(part.inlineData.mimeType || '').startsWith('audio/')) {
          const pcm = Buffer.from(part.inlineData.data, 'base64');
          this.stats.audioChunksReceived += 1;
          this.emit('audio_delta', { responseId, pcm, mimeType: part.inlineData.mimeType });
        } else if (typeof part?.text === 'string' && part.text) {
          this.emit('text_delta', { responseId, delta: part.text });
        }
      }
    }

    const functionCalls = msg?.toolCall?.functionCalls;
    if (Array.isArray(functionCalls)) {
      for (const fc of functionCalls) {
        this.emit('tool_call', {
          responseId,
          callId: String(fc.id || fc.name || ''),
          name: String(fc.name || ''),
          arguments: fc.args && typeof fc.args === 'object' ? fc.args : {},
        });
      }
    }

    if (msg?.serverContent?.turnComplete) {
      if (responseId && this.activeResponseId === String(responseId)) {
        this.activeResponseId = null;
      }
      this.emit('response_done', { responseId, usage: msg?.usageMetadata || null });
      if (this.contextTokens >= this.contextBudget && !this._swapping && !this._closing) {
        void this.warmSwap('context_budget_reached');
      }
    }
  }

  getState() {
    return {
      protocol: this.protocol,
      connected: this._connected,
      epoch: this._epoch,
      createResponse: this.createResponse,
      frameInFlight: this._frameInFlight,
      hasPendingResponseCreate: Boolean(this._pendingResponseCreate),
      activeResponseId: this.activeResponseId,
      retiredResponses: [...this.retiredResponses],
      imageCount: this.imageCount,
      imageBudget: this.imageBudget,
      contextTokens: this.contextTokens,
      contextBudget: this.contextBudget,
      stats: { ...this.stats },
    };
  }
}
