import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
]);

export const SERVER_INFO = Object.freeze({
  name: 'skydive-desktop-agent',
  version: '2.0.0',
});

/**
 * 6 MCP tool definitions.
 * Hygiene invariant: ZERO `oneOf` anywhere in any `inputSchema`.
 */
export const MCP_TOOLS = Object.freeze([
  {
    name: 'desktop_observe',
    description:
      'Capture the current desktop observation (screenshot + active window + UIA marks). Pass since_observation_id to avoid sending image bytes when the screen has not changed.',
    inputSchema: {
      type: 'object',
      properties: {
        since_observation_id: {
          type: 'string',
          description: 'Previous observation_id; when unchanged, returns { status: "unchanged", observation_id } with 0 image bytes.',
        },
        include_image: {
          type: 'boolean',
          description: 'Include screenshot image block when changed (default true).',
        },
        include_uia: {
          type: 'boolean',
          description: 'Include foreground UI Automation Set-of-Mark elements (default true).',
        },
        max_edge: {
          type: 'integer',
          minimum: 320,
          maximum: 2560,
          description: 'Optional maximum image edge in pixels.',
        },
        roi: {
          type: 'object',
          description: 'Optional normalized region of interest [0,1].',
          properties: {
            x: { type: 'number', minimum: 0, maximum: 1 },
            y: { type: 'number', minimum: 0, maximum: 1 },
            w: { type: 'number', minimum: 0, maximum: 1 },
            h: { type: 'number', minimum: 0, maximum: 1 },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_act',
    description:
      'Execute a single gated desktop action (click, click_id, double_click, right_click, move, drag, scroll, type, type_enter, key, open, wait) subject to the safety floor and execution epoch.',
    inputSchema: {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: {
          type: 'string',
          enum: [
            'click',
            'click_id',
            'double_click',
            'right_click',
            'move',
            'drag',
            'scroll',
            'type',
            'type_enter',
            'key',
            'open',
            'wait',
          ],
          description: 'Elementary desktop action kind.',
        },
        x: { type: 'number', minimum: 0, maximum: 1000, description: 'Target X coordinate ([0,1] normalized or [0,1000] norm1000).' },
        y: { type: 'number', minimum: 0, maximum: 1000, description: 'Target Y coordinate ([0,1] normalized or [0,1000] norm1000).' },
        x2: { type: 'number', minimum: 0, maximum: 1000, description: 'Drag destination X coordinate.' },
        y2: { type: 'number', minimum: 0, maximum: 1000, description: 'Drag destination Y coordinate.' },
        id: { type: 'integer', minimum: 1, description: 'UIA Set-of-Mark element ID for click_id.' },
        text: { type: 'string', description: 'Text to type for type / type_enter.' },
        key: { type: 'string', description: 'Key or shortcut chord for key (e.g. "Ctrl+L", "Escape").' },
        target: { type: 'string', description: 'Application name or http(s) URL for open.' },
        delta: { type: 'integer', description: 'Scroll delta (negative scrolls down, positive scrolls up).' },
        duration_ms: { type: 'integer', minimum: 0, maximum: 10000, description: 'Wait duration in milliseconds.' },
        label: { type: 'string', description: 'Visible target label for safety evaluation and overlay feedback.' },
        query: { type: 'string', description: 'Optional grounding query if x/y/id are omitted.' },
        expected_effect: { type: 'string', description: 'Expected visible outcome for verification.' },
        finish_on_success: { type: 'boolean', description: 'Short-circuit summary turn if verified.' },
        observation_id: { type: 'string', description: 'Observation ID this action is anchored to.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'overlay_annotate',
    description:
      'Draw transient visual annotations (boxes, arrows, ripples, labels) on the capture-excluded desktop HUD canvas, or clear existing annotations.',
    inputSchema: {
      type: 'object',
      properties: {
        clear: {
          type: 'boolean',
          description: 'Clear all current overlay annotations before applying any new ones.',
        },
        annotations: {
          type: 'array',
          description: 'List of visual annotations in normalized [0,1] screen coordinates.',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['box', 'arrow', 'ripple', 'label'] },
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              w: { type: 'number', minimum: 0, maximum: 1 },
              h: { type: 'number', minimum: 0, maximum: 1 },
              x2: { type: 'number', minimum: 0, maximum: 1 },
              y2: { type: 'number', minimum: 0, maximum: 1 },
              label: { type: 'string' },
              color: { type: 'string' },
              ttl_ms: { type: 'integer', minimum: 100, maximum: 30000 },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'session_status',
    description: 'Read current Skydive session status, execution mode, execution epoch, active window, and budget meter.',
    inputSchema: {
      type: 'object',
      properties: {
        include_telemetry: {
          type: 'boolean',
          description: 'Include session cost meter and frame savings metrics (default true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'session_resume',
    description:
      'Request resuming a paused session. Read-only with respect to safety policy: never lowers execution mode and never approves pending safety reviews.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Optional human-readable reason for resuming.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'session_stop',
    description:
      'Immediately stop and interrupt any running desktop action out-of-band without waiting for an in-flight desktop_act to finish.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Optional reason for the stop request.',
        },
        terminate: {
          type: 'boolean',
          description: 'If true, terminate the active session epoch instead of pausing.',
        },
      },
      additionalProperties: false,
    },
  },
]);

const FORBIDDEN_RESUME_KEYS = [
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
];

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id, error: err };
}

function stripDataUrlPrefix(input) {
  const str = String(input || '').trim();
  const match = str.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (match) {
    return { mimeType: match[1], base64: match[2].replace(/\s+/g, '') };
  }
  return { mimeType: 'image/jpeg', base64: str.replace(/\s+/g, '') };
}

/**
 * Builds an MCP CallToolResult.
 * Enforces hygiene rule: NEVER include `structuredContent` when `content` contains an `image` block.
 */
function buildToolResult({ data = null, text = null, imageBase64 = null, mimeType = 'image/jpeg', isError = false }) {
  const content = [];
  const textBody = text != null ? String(text) : JSON.stringify(data ?? {});
  content.push({ type: 'text', text: textBody });

  const hasImage = typeof imageBase64 === 'string' && imageBase64.length > 0;
  if (hasImage) {
    content.push({
      type: 'image',
      data: imageBase64,
      mimeType: mimeType || 'image/jpeg',
    });
  }

  const result = { content };
  if (isError) {
    result.isError = true;
  }
  // Critical Codex CLI / MCP client compatibility rule:
  // Never attach structuredContent when an image content block is present.
  if (!hasImage && data && typeof data === 'object') {
    result.structuredContent = data;
  }
  return result;
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];
}

/**
 * Creates a reusable, testable JSON-RPC 2.0 MCP handler bound to a daemon bridge.
 * `session_stop` is dispatched immediately out-of-band and aborts any in-flight `desktop_act`.
 */
export function createMcpHandler(bridge, options = {}) {
  if (!bridge || typeof bridge !== 'object') {
    throw new TypeError('createMcpHandler requires a bridge object');
  }

  const serverInfo = options.serverInfo || SERVER_INFO;
  let negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];
  let initialized = false;
  let lastObservationId = null;

  // Track in-flight desktop_act controllers so session_stop interrupts out-of-band immediately
  const inFlightActs = new Set();

  async function callTool(name, args) {
    const safeArgs = args && typeof args === 'object' ? args : {};

    switch (name) {
      case 'desktop_observe': {
        const sinceId =
          typeof safeArgs.since_observation_id === 'string' && safeArgs.since_observation_id.trim()
            ? safeArgs.since_observation_id.trim()
            : null;
        const obs = await bridge.observe({
          since_observation_id: sinceId,
          include_image: safeArgs.include_image !== false,
          include_uia: safeArgs.include_uia !== false,
          max_edge: safeArgs.max_edge,
          roi: safeArgs.roi,
        });

        const obsId = obs?.observation_id ?? obs?.observationId ?? lastObservationId ?? null;
        if (obsId) lastObservationId = String(obsId);

        if (obs?.status === 'unchanged' || (sinceId && obsId && String(obsId) === sinceId && obs?.changed === false)) {
          const unchangedPayload = { status: 'unchanged', observation_id: String(obsId || sinceId) };
          return buildToolResult({ data: unchangedPayload });
        }

        const rawImage = obs?.imageDataUrl || obs?.image_data_url || obs?.imageBase64 || obs?.image_base64 || '';
        const includeImage = safeArgs.include_image !== false && Boolean(rawImage);

        const meta = {
          status: obs?.status || 'ok',
          observation_id: obsId ? String(obsId) : null,
          epoch: obs?.epoch ?? null,
          width: obs?.width ?? null,
          height: obs?.height ?? null,
          active_window: obs?.active_window ?? obs?.activeWindow ?? null,
          uia_marks: Array.isArray(obs?.uia_marks ?? obs?.uiaMarks) ? obs.uia_marks ?? obs.uiaMarks : undefined,
        };

        if (includeImage) {
          const { mimeType, base64 } = stripDataUrlPrefix(rawImage);
          return buildToolResult({
            data: meta,
            imageBase64: base64,
            mimeType: obs?.mimeType || obs?.mime_type || mimeType,
          });
        }
        return buildToolResult({ data: meta });
      }

      case 'desktop_act': {
        if (!safeArgs.kind || typeof safeArgs.kind !== 'string') {
          return buildToolResult({
            data: { status: 'failed', code: 'INVALID_ARGS', error: 'desktop_act requires a string kind' },
            isError: true,
          });
        }
        const controller = new AbortController();
        inFlightActs.add(controller);
        try {
          const actResult = await bridge.act(safeArgs, { signal: controller.signal });
          const rawImage = actResult?.imageDataUrl || actResult?.image_data_url || actResult?.imageBase64 || '';
          if (rawImage) {
            const { mimeType, base64 } = stripDataUrlPrefix(rawImage);
            const { imageDataUrl, image_data_url, imageBase64, ...rest } = actResult;
            return buildToolResult({
              data: rest,
              imageBase64: base64,
              mimeType: actResult?.mimeType || mimeType,
              isError: actResult?.ok === false || actResult?.status === 'failed',
            });
          }
          return buildToolResult({
            data: actResult ?? { status: 'ok' },
            isError: actResult?.ok === false || actResult?.status === 'failed',
          });
        } catch (err) {
          const aborted = controller.signal.aborted || err?.name === 'AbortError';
          return buildToolResult({
            data: {
              status: aborted ? 'interrupted' : 'failed',
              code: aborted ? 'STOPPED_OUT_OF_BAND' : 'ACT_ERROR',
              error: String(err?.message || err || 'desktop_act failed'),
            },
            isError: !aborted,
          });
        } finally {
          inFlightActs.delete(controller);
        }
      }

      case 'overlay_annotate': {
        const res = await bridge.annotate({
          clear: Boolean(safeArgs.clear),
          annotations: Array.isArray(safeArgs.annotations) ? safeArgs.annotations : [],
        });
        return buildToolResult({ data: res ?? { status: 'ok' } });
      }

      case 'session_status': {
        const res = await bridge.status({
          include_telemetry: safeArgs.include_telemetry !== false,
        });
        return buildToolResult({ data: res ?? { status: 'unknown' } });
      }

      case 'session_resume': {
        for (const forbidden of FORBIDDEN_RESUME_KEYS) {
          if (Object.prototype.hasOwnProperty.call(safeArgs, forbidden)) {
            return buildToolResult({
              data: {
                status: 'denied',
                code: 'POLICY_FORBIDDEN',
                error: `session_resume never lowers execution mode or approves reviews (rejected field: ${forbidden})`,
              },
              isError: true,
            });
          }
        }
        const reason = typeof safeArgs.reason === 'string' ? safeArgs.reason.slice(0, 200) : '';
        // Only pass read-only resume metadata; bridge cannot lower mode or approve reviews via MCP.
        const res = await bridge.resume({
          reason,
          allowModeDowngrade: false,
          allowReviewApproval: false,
        });
        return buildToolResult({
          data: {
            ...(res && typeof res === 'object' ? res : { status: 'resumed' }),
            policy_enforced: { mode_downgrade_blocked: true, review_approval_blocked: true },
          },
          isError: res?.ok === false || res?.status === 'denied',
        });
      }

      case 'session_stop': {
        // Out-of-band immediate preemption: abort every in-flight desktop_act without waiting for them
        const stopReason = typeof safeArgs.reason === 'string' ? safeArgs.reason.slice(0, 200) : 'mcp_session_stop';
        const terminate = Boolean(safeArgs.terminate);
        const abortedCount = inFlightActs.size;
        for (const ctrl of inFlightActs) {
          try {
            ctrl.abort(new Error('session_stop_out_of_band'));
          } catch {}
        }
        const res = await bridge.stop({ reason: stopReason, terminate, out_of_band: true });
        return buildToolResult({
          data: {
            ...(res && typeof res === 'object' ? res : { status: terminate ? 'terminated' : 'stopped' }),
            out_of_band: true,
            aborted_in_flight_acts: abortedCount,
          },
        });
      }

      default:
        return buildToolResult({
          data: { status: 'failed', code: 'UNKNOWN_TOOL', error: `Unknown tool: ${name}` },
          isError: true,
        });
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (msg.jsonrpc !== '2.0' || typeof method !== 'string') {
      if (isNotification) return null;
      return jsonRpcError(id ?? null, -32600, 'Invalid Request: expected JSON-RPC 2.0');
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      if (method === 'notifications/initialized') initialized = true;
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          negotiatedVersion = negotiateProtocolVersion(params?.protocolVersion);
          return jsonRpcResult(id, {
            protocolVersion: negotiatedVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo,
          });
        }

        case 'ping': {
          return jsonRpcResult(id, {});
        }

        case 'tools/list': {
          return jsonRpcResult(id, { tools: MCP_TOOLS });
        }

        case 'tools/call': {
          const toolName = params?.name;
          const toolArgs = params?.arguments;
          if (typeof toolName !== 'string' || !toolName) {
            return jsonRpcError(id, -32602, 'Invalid params: tool name is required');
          }
          const result = await callTool(toolName, toolArgs);
          return jsonRpcResult(id, result);
        }

        default: {
          if (isNotification) return null;
          return jsonRpcError(id, -32601, `Method not found: ${method}`);
        }
      }
    } catch (err) {
      if (isNotification) return null;
      return jsonRpcError(id, -32603, String(err?.message || err || 'Internal error'));
    }
  }

  return {
    handleMessage,
    getState() {
      return {
        initialized,
        protocolVersion: negotiatedVersion,
        inFlightActs: inFlightActs.size,
        lastObservationId,
      };
    },
  };
}

let cachedUserSid = null;

export function resolveCurrentWindowsSid() {
  if (cachedUserSid !== null) return cachedUserSid;
  if (process.platform !== 'win32') {
    cachedUserSid = '';
    return '';
  }
  try {
    const out = execFileSync('whoami', ['/user'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
    });
    const match = out.match(/S-1-\d+(?:-\d+)+/);
    cachedUserSid = match ? match[0] : '';
    return cachedUserSid;
  } catch {
    cachedUserSid = '';
    return '';
  }
}

export function resolveDefaultPipePath(env = process.env) {
  if (env.SKYDIVE_PIPE_PATH && String(env.SKYDIVE_PIPE_PATH).trim()) {
    return String(env.SKYDIVE_PIPE_PATH).trim();
  }
  const sid = resolveCurrentWindowsSid();
  if (!sid) return '';
  return `\\\\.\\pipe\\skydive-ipc-${sid}`;
}

function sendNamedPipeJson(pipePath, payload, { timeoutMs = 15000, signal = null } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!pipePath) {
      rejectPromise(new Error('pipe_unconfigured'));
      return;
    }
    const deadline = Date.now() + Math.max(500, timeoutMs);
    let settled = false;
    let activeSocket = null;
    let retryTimer = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activeSocket) {
        try {
          activeSocket.destroy();
        } catch {}
      }
      if (err) rejectPromise(err);
      else resolvePromise(value);
    };

    const onAbort = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      finish(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const attempt = () => {
      if (settled) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish(new Error('pipe_timeout'));
        return;
      }

      const socket = net.createConnection(pipePath);
      activeSocket = socket;
      socket.setEncoding('utf8');
      socket.setTimeout(remaining);

      let buf = '';

      socket.on('connect', () => {
        try {
          socket.write(`${JSON.stringify(payload)}\n`);
        } catch (writeErr) {
          finish(writeErr);
        }
      });

      socket.on('data', (chunk) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          try {
            finish(null, line ? JSON.parse(line) : {});
          } catch (parseErr) {
            finish(parseErr);
          }
        }
      });

      socket.on('timeout', () => finish(new Error('pipe_timeout')));

      socket.on('error', (err) => {
        const code = err?.code || '';
        if ((code === 'EBUSY' || code === 'EAGAIN') && Date.now() + 20 < deadline) {
          try {
            socket.destroy();
          } catch {}
          retryTimer = setTimeout(attempt, 15);
          return;
        }
        finish(err);
      });

      socket.on('end', () => {
        if (!settled) {
          const trimmed = buf.trim();
          if (trimmed) {
            try {
              finish(null, JSON.parse(trimmed));
              return;
            } catch {}
          }
          finish(new Error('pipe_eof'));
        }
      });
    };

    attempt();
  });
}

function sendLocalHttpJson(port, token, method, path, body, { timeoutMs = 15000, signal = null } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const serialized = body !== undefined && body !== null ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
      Host: `127.0.0.1:${port}`,
    };
    if (token) {
      headers['X-Skydive-Token'] = token;
    }
    if (serialized !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(serialized);
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { raw };
          }
          if ((res.statusCode || 500) >= 400) {
            const err = new Error(parsed?.error || `HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            err.payload = parsed;
            rejectPromise(err);
          } else {
            resolvePromise(parsed);
          }
        });
      }
    );

    const onAbort = () => {
      try {
        req.destroy();
      } catch {}
      const err = new Error('aborted');
      err.name = 'AbortError';
      rejectPromise(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
    }

    req.on('timeout', () => {
      req.destroy(new Error('http_timeout'));
    });
    req.on('error', rejectPromise);

    if (serialized !== null) {
      req.write(serialized);
    }
    req.end();
  });
}

function readLocalControlToken() {
  const envToken = String(process.env.SKYDIVE_TOKEN || process.env.CONTROL_TOKEN || '').trim();
  if (envToken) return envToken;
  try {
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const root = resolve(__dirname, '..');
    const dataDir = process.env.SKYDIVE_DATA_DIR ? resolve(process.env.SKYDIVE_DATA_DIR) : join(root, 'data');
    const tokenFile = join(dataDir, 'control.token');
    if (existsSync(tokenFile)) {
      return readFileSync(tokenFile, 'utf8').trim();
    }
  } catch {}
  return '';
}

/**
 * Default daemon bridge: prefers SID-locked Windows Named Pipe (\\.\pipe\skydive-ipc-<SID>)
 * and falls back cleanly to authenticated http://127.0.0.1:${PORT} with X-Skydive-Token.
 */
export function createDefaultBridge(options = {}) {
  const port = Math.max(1024, Math.min(65535, Number.parseInt(String(options.port || process.env.PORT || '17890'), 10) || 17890));
  const pipePath = options.pipePath !== undefined ? options.pipePath : resolveDefaultPipePath();
  const getToken = () => (options.token !== undefined ? options.token : readLocalControlToken());

  async function invoke(pipeMethod, httpMethod, httpPath, params, opts = {}) {
    if (pipePath) {
      try {
        const res = await sendNamedPipeJson(
          pipePath,
          { method: pipeMethod, params: params || {} },
          { timeoutMs: opts.timeoutMs || 15000, signal: opts.signal }
        );
        if (res && res.error) {
          throw new Error(typeof res.error === 'string' ? res.error : res.error.message || 'pipe_error');
        }
        return res?.result !== undefined ? res.result : res;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        // Fall through to localhost HTTP bridge
      }
    }

    return sendLocalHttpJson(
      port,
      getToken(),
      httpMethod,
      httpPath,
      httpMethod === 'GET' ? null : params || {},
      { timeoutMs: opts.timeoutMs || 15000, signal: opts.signal }
    );
  }

  return {
    pipePath,
    port,
    observe: (params, opts) => invoke('desktop_observe', 'POST', '/api/mcp/observe', params, opts),
    act: (params, opts) => invoke('desktop_act', 'POST', '/api/mcp/act', params, opts),
    annotate: (params, opts) => invoke('overlay_annotate', 'POST', '/api/mcp/annotate', params, opts),
    status: (params, opts) => invoke('session_status', 'GET', '/api/status', params, opts),
    resume: (params, opts) => invoke('session_resume', 'POST', '/api/session/resume', params, opts),
    stop: (params, opts) => invoke('session_stop', 'POST', '/api/session/interrupt', params, { timeoutMs: 4000, ...opts }),
  };
}

/**
 * Starts the stdio JSON-RPC 2.0 loop.
 * Lines are dispatched concurrently (without awaiting previous requests) so `session_stop`
 * executes immediately out-of-band even while `desktop_act` is mid-flight.
 */
export function startStdioMcpServer({
  bridge = createDefaultBridge(),
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const handler = createMcpHandler(bridge);
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  const writeResponse = (obj) => {
    if (!obj) return;
    try {
      output.write(`${JSON.stringify(obj)}\n`);
    } catch {}
  };

  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeResponse(jsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    // Fire concurrently so out-of-band session_stop never queues behind desktop_act
    handler
      .handleMessage(msg)
      .then((res) => {
        if (res) writeResponse(res);
      })
      .catch((err) => {
        if (msg && msg.id !== undefined) {
          writeResponse(jsonRpcError(msg.id, -32603, String(err?.message || err || 'Internal error')));
        }
      });
  });

  return {
    handler,
    close() {
      rl.close();
    },
  };
}

const isMainModule =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startStdioMcpServer();
}
