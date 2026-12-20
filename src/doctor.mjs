import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

export const PROBE_TIMEOUT_MS = 3000;
const SIDECAR_MODULES = ['fastapi', 'uvicorn', 'torch', 'transformers', 'PIL'];

function parseSemver(versionStr) {
  const m = String(versionStr || '').match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return { major: 0, minor: 0, patch: 0 };
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function loadDotEnvMap(rootDir) {
  const map = {};
  const envFile = join(rootDir, '.env');
  if (!existsSync(envFile)) return map;
  try {
    const lines = readFileSync(envFile, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      map[key] = val;
    }
  } catch {}
  return map;
}

function getConfigValue(key, fallback, env, dotEnv) {
  const fromEnv = env[key];
  if (fromEnv !== undefined && String(fromEnv).trim() !== '') return String(fromEnv).trim();
  const fromFile = dotEnv[key];
  if (fromFile !== undefined && String(fromFile).trim() !== '') return String(fromFile).trim();
  return fallback;
}

function checkNodeVersion(nodeVersion = process.versions.node) {
  const parsed = parseSemver(nodeVersion);
  const ok = parsed.major >= 20;
  return {
    check: {
      id: 'node_runtime',
      status: ok ? 'ok' : 'fail',
      summary: ok
        ? `Node.js v${nodeVersion} satisfies >=20.0.0 requirement`
        : `Node.js v${nodeVersion} is below required >=20.0.0`,
      details: {
        version: nodeVersion,
        major: parsed.major,
        hasNativeWebSocket: typeof globalThis.WebSocket === 'function',
        hasNativeFetch: typeof globalThis.fetch === 'function',
      },
    },
    nextSteps: ok ? [] : ['Install Node.js >= 20.0.0 (recommended v24 LTS) and restart your shell.'],
  };
}

function checkNativeToolchain(rootDir, platform = process.platform) {
  const cscCandidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  const cscPath = platform === 'win32' ? cscCandidates.find((p) => existsSync(p)) || null : null;
  const dllPath = join(rootDir, 'native', 'SkydiveNative.dll');
  const buildScriptPath = join(rootDir, 'native', 'Build-SkydiveNative.ps1');
  const dllExists = existsSync(dllPath);
  const buildScriptExists = existsSync(buildScriptPath);

  if (platform !== 'win32') {
    return {
      check: {
        id: 'native_toolchain',
        status: 'skip',
        summary: `Skipped .NET csc.exe and SkydiveNative.dll check on non-Windows platform (${platform})`,
        details: { platform, cscPath: null, dllPath, dllExists, buildScriptExists },
      },
      nextSteps: [],
    };
  }

  const nextSteps = [];
  let status = 'ok';
  let summary = '';

  if (!cscPath && !dllExists) {
    status = 'fail';
    summary = 'Neither .NET Framework csc.exe nor precompiled native/SkydiveNative.dll was found';
    nextSteps.push('Install .NET Framework 4.8 Developer/Runtime components so csc.exe is available.');
  } else if (cscPath && !dllExists) {
    status = 'warn';
    summary = 'Found .NET csc.exe, but native/SkydiveNative.dll has not been built yet';
    if (buildScriptExists) {
      nextSteps.push('Run powershell -ExecutionPolicy Bypass -File native/Build-SkydiveNative.ps1 to compile native/SkydiveNative.dll.');
    } else {
      nextSteps.push('Build native/SkydiveNative.dll before launching the tray agent.');
    }
  } else if (!cscPath && dllExists) {
    status = 'warn';
    summary = 'native/SkydiveNative.dll exists, but .NET csc.exe was not found for recompilation';
  } else {
    status = 'ok';
    summary = 'Found .NET csc.exe and compiled native/SkydiveNative.dll';
  }

  return {
    check: {
      id: 'native_toolchain',
      status,
      summary,
      details: { cscPath, dllPath, dllExists, buildScriptExists },
    },
    nextSteps,
  };
}

function probeLocalHttpHealth(port, timeoutMs = 2000) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/health',
        headers: { Host: `127.0.0.1:${port}`, Accept: 'application/json' },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 16384) body += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = body ? JSON.parse(body) : null;
          } catch {}
          resolvePromise({
            reachable: true,
            statusCode: res.statusCode || 0,
            latencyMs: Date.now() - startedAt,
            payload: parsed,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolvePromise({ reachable: false, error: 'timeout', latencyMs: Date.now() - startedAt });
    });
    req.on('error', (err) => {
      resolvePromise({ reachable: false, error: err?.code || err?.message || 'connect_error', latencyMs: Date.now() - startedAt });
    });
    req.end();
  });
}

async function checkDaemonHealth(port, probeImpl) {
  const probe = typeof probeImpl === 'function' ? await probeImpl(port) : await probeLocalHttpHealth(port, 2000);
  if (probe.reachable && probe.statusCode >= 200 && probe.statusCode < 300) {
    return {
      check: {
        id: 'daemon_health',
        status: 'ok',
        summary: `Skydive daemon is live at http://127.0.0.1:${port}/health (${probe.latencyMs}ms)`,
        details: {
          url: `http://127.0.0.1:${port}/health`,
          statusCode: probe.statusCode,
          latencyMs: probe.latencyMs,
          version: probe.payload?.version ?? null,
          provider: probe.payload?.provider ?? null,
        },
      },
      nextSteps: [],
    };
  }

  return {
    check: {
      id: 'daemon_health',
      status: 'warn',
      summary: `Skydive daemon is not currently reachable at http://127.0.0.1:${port}/health (${probe.error || `HTTP ${probe.statusCode}`})`,
      details: {
        url: `http://127.0.0.1:${port}/health`,
        reachable: Boolean(probe.reachable),
        statusCode: probe.statusCode ?? null,
        error: probe.error ?? null,
        latencyMs: probe.latencyMs ?? 0,
      },
    },
    nextSteps: [`Start the Skydive daemon with "npm start" to expose http://127.0.0.1:${port}/health.`],
  };
}

/**
 * Credential-free, no-redirect DNS -> TCP -> TLS -> HTTP reachability probe bounded by timeoutMs (default 3000ms).
 * Sends ZERO Authorization headers, cookies, or API keys.
 */
export async function probeProviderReachability(targetUrl, timeoutMs = PROBE_TIMEOUT_MS) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(300, Number(timeoutMs) || PROBE_TIMEOUT_MS);

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    return {
      ok: false,
      stage: 'url',
      error: 'invalid_url',
      latencyMs: 0,
      credentialsSent: false,
      redirectsFollowed: 0,
    };
  }

  const host = parsedUrl.hostname;
  const isHttps = parsedUrl.protocol === 'https:';
  const port = parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80;
  const path = `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;

  const remaining = () => Math.max(1, deadline - Date.now());
  const withDeadline = (promise, stageName) =>
    new Promise((resolvePromise, rejectPromise) => {
      const rem = deadline - Date.now();
      if (rem <= 0) {
        rejectPromise(Object.assign(new Error(`${stageName}_timeout`), { stage: stageName }));
        return;
      }
      const timer = setTimeout(() => {
        rejectPromise(Object.assign(new Error(`${stageName}_timeout`), { stage: stageName }));
      }, rem);
      promise.then(
        (val) => {
          clearTimeout(timer);
          resolvePromise(val);
        },
        (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        }
      );
    });

  // 1. DNS lookup
  let address;
  let family;
  try {
    const res = await withDeadline(dns.lookup(host), 'dns');
    address = res.address;
    family = res.family;
  } catch (err) {
    return {
      ok: false,
      stage: 'dns',
      host,
      port,
      error: err?.code || err?.message || 'dns_failed',
      latencyMs: Date.now() - startedAt,
      credentialsSent: false,
      redirectsFollowed: 0,
    };
  }

  // 2. TCP (+ optional TLS) + raw HTTP HEAD (zero credentials, zero redirects)
  return new Promise((resolvePromise) => {
    let settled = false;
    let socket = null;
    let currentStage = 'tcp';
    let tlsProtocol = null;
    let tlsAuthorized = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (socket) {
        try {
          socket.destroy();
        } catch {}
      }
      resolvePromise({
        ...result,
        host,
        port,
        address,
        family,
        latencyMs: Date.now() - startedAt,
        credentialsSent: false,
        redirectsFollowed: 0,
      });
    };

    const overallTimer = setTimeout(() => {
      finish({ ok: false, stage: currentStage, error: `${currentStage}_timeout` });
    }, remaining());

    const sendRawHead = (conn) => {
      currentStage = 'http';
      let responseBuf = '';
      conn.setEncoding('utf8');
      conn.on('data', (chunk) => {
        responseBuf += chunk;
        const headerEnd = responseBuf.indexOf('\r\n');
        if (headerEnd !== -1) {
          const statusLine = responseBuf.slice(0, headerEnd);
          const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
          const statusCode = m ? Number(m[1]) : 0;
          finish({
            ok: statusCode > 0,
            stage: 'http',
            statusCode,
            tlsProtocol,
            tlsAuthorized,
          });
        }
      });
      conn.on('end', () => {
        if (!settled) {
          finish({ ok: false, stage: 'http', error: 'empty_http_response', tlsProtocol, tlsAuthorized });
        }
      });

      // Credential-free HEAD probe: no Authorization, no Cookie, no proxy/redirect following
      const reqLines = [
        `HEAD ${path} HTTP/1.1`,
        `Host: ${host}`,
        'User-Agent: skydive-doctor/2.0.0',
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      conn.write(reqLines);
    };

    const tcpSocket = net.createConnection({ host: address, port });
    socket = tcpSocket;
    tcpSocket.on('error', (err) => {
      finish({ ok: false, stage: currentStage, error: err?.code || err?.message || 'tcp_error' });
    });

    tcpSocket.on('connect', () => {
      if (!isHttps) {
        sendRawHead(tcpSocket);
        return;
      }
      currentStage = 'tls';
      const tlsSocket = tls.connect({
        socket: tcpSocket,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: true,
      });
      socket = tlsSocket;
      tlsSocket.on('error', (err) => {
        finish({ ok: false, stage: 'tls', error: err?.code || err?.message || 'tls_error' });
      });
      tlsSocket.on('secureConnect', () => {
        tlsProtocol = tlsSocket.getProtocol ? tlsSocket.getProtocol() : null;
        tlsAuthorized = Boolean(tlsSocket.authorized);
        sendRawHead(tlsSocket);
      });
    });
  });
}

async function checkProviderConnectivity({ provider, openaiBaseUrl, hasApiKey, hasCodexAuth, skipNetwork, probeImpl }) {
  const targetUrl =
    provider === 'codex-cli' || (!hasApiKey && hasCodexAuth && provider === 'auto')
      ? 'https://chatgpt.com/backend-api/codex/responses'
      : openaiBaseUrl || 'https://api.openai.com/v1';

  if (skipNetwork) {
    return {
      check: {
        id: 'provider_reachability',
        status: 'skip',
        summary: `Skipped network probe for ${targetUrl} (offline mode)`,
        details: { provider, targetUrl, hasApiKey, hasCodexAuth, credentialsSent: false },
      },
      nextSteps: [],
    };
  }

  const probe =
    typeof probeImpl === 'function'
      ? await probeImpl(targetUrl, PROBE_TIMEOUT_MS)
      : await probeProviderReachability(targetUrl, PROBE_TIMEOUT_MS);

  const nextSteps = [];
  if (!hasApiKey && !hasCodexAuth) {
    nextSteps.push('Configure OPENAI_API_KEY in .env or sign in with "codex login" so a model provider is ready.');
  }

  if (probe.ok) {
    return {
      check: {
        id: 'provider_reachability',
        status: !hasApiKey && !hasCodexAuth ? 'warn' : 'ok',
        summary: `Reached ${probe.host}:${probe.port} over ${probe.tlsProtocol || 'http'} (HTTP ${probe.statusCode}, ${probe.latencyMs}ms, 0 credentials sent)`,
        details: {
          provider,
          targetUrl,
          hasApiKey,
          hasCodexAuth,
          ...probe,
        },
      },
      nextSteps,
    };
  }

  nextSteps.push(`Verify network/DNS/TLS connectivity to ${targetUrl} (failed at ${probe.stage}: ${probe.error}).`);
  return {
    check: {
      id: 'provider_reachability',
      status: 'warn',
      summary: `Provider endpoint ${targetUrl} probe failed at ${probe.stage}: ${probe.error} (${probe.latencyMs}ms)`,
      details: {
        provider,
        targetUrl,
        hasApiKey,
        hasCodexAuth,
        ...probe,
      },
    },
    nextSteps,
  };
}

async function probePythonSidecars(env, rootDir, customExec) {
  const candidates = [];
  if (env.SKYDIVE_PYTHON && String(env.SKYDIVE_PYTHON).trim()) {
    candidates.push({ cmd: String(env.SKYDIVE_PYTHON).trim(), prefixArgs: [] });
  }
  if (process.platform === 'win32') {
    candidates.push({ cmd: 'py', prefixArgs: [] });
    candidates.push({ cmd: 'python3', prefixArgs: [] });
    candidates.push({ cmd: 'python', prefixArgs: [] });
  } else {
    candidates.push({ cmd: 'python3', prefixArgs: [] });
    candidates.push({ cmd: 'python', prefixArgs: [] });
  }

  const pySnippet =
    'import importlib.util, json, sys; ' +
    `mods = ${JSON.stringify(SIDECAR_MODULES)}; ` +
    'print(json.dumps({"version": sys.version.split()[0], "executable": sys.executable, "specs": {m: importlib.util.find_spec(m) is not None for m in mods}}))';

  const runExec = typeof customExec === 'function' ? customExec : execFileAsync;
  let found = null;

  for (const cand of candidates) {
    try {
      const { stdout } = await runExec(cand.cmd, [...cand.prefixArgs, '-I', '-c', pySnippet], {
        timeout: 3000,
        windowsHide: true,
        encoding: 'utf8',
      });
      const parsed = JSON.parse(String(stdout || '').trim());
      if (parsed && parsed.specs) {
        found = { command: cand.cmd, ...parsed };
        break;
      }
    } catch {
      // Try next Python candidate (skips Windows Store python.exe alias stub)
    }
  }

  const grounderScript = existsSync(join(rootDir, 'sidecars', 'grounder_server.py'));
  const deciderScript = existsSync(join(rootDir, 'sidecars', 'decider_server.py'));
  const localGrounderUrl = String(env.LOCAL_GROUNDER_URL || '').trim();
  const localDeciderUrl = String(env.LOCAL_DECIDER_URL || '').trim();

  if (!found) {
    return {
      check: {
        id: 'python_sidecars',
        status: 'skip',
        summary: 'Optional local Python GPU sidecars unavailable (no isolated Python interpreter detected)',
        details: {
          optional: true,
          pythonFound: false,
          scriptsPresent: { grounder: grounderScript, decider: deciderScript },
          localGrounderUrl: localGrounderUrl || null,
          localDeciderUrl: localDeciderUrl || null,
        },
      },
      nextSteps:
        localGrounderUrl || localDeciderUrl
          ? ['Install Python 3.10+ with fastapi, uvicorn, torch, transformers, and pillow to run configured local GPU sidecars.']
          : [],
    };
  }

  const missing = SIDECAR_MODULES.filter((m) => !found.specs[m]);
  const allReady = missing.length === 0;
  const sidecarsConfigured = Boolean(localGrounderUrl || localDeciderUrl);

  return {
    check: {
      id: 'python_sidecars',
      status: allReady ? 'ok' : sidecarsConfigured ? 'warn' : 'skip',
      summary: allReady
        ? `Optional Python ${found.version} (-I) has all sidecar dependencies installed`
        : `Optional Python ${found.version} (-I) found; missing optional GPU sidecar packages: ${missing.join(', ')}`,
      details: {
        optional: true,
        pythonFound: true,
        command: found.command,
        version: found.version,
        executable: found.executable,
        specs: found.specs,
        missing,
        scriptsPresent: { grounder: grounderScript, decider: deciderScript },
        localGrounderUrl: localGrounderUrl || null,
        localDeciderUrl: localDeciderUrl || null,
      },
    },
    nextSteps:
      !allReady && sidecarsConfigured
        ? [`Install missing Python sidecar packages (${missing.join(', ')}) to use LOCAL_GROUNDER_URL / LOCAL_DECIDER_URL.`]
        : [],
  };
}

function deduplicateSteps(steps) {
  const seen = new Set();
  const out = [];
  for (const step of steps) {
    const clean = String(step || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Runs Skydive diagnostics and returns a machine-readable English JSON report.
 * Exported for both CLI (`node src/doctor.mjs --json`) and `GET /api/doctor`.
 */
export async function runDoctor(opts = {}) {
  const rootDir = opts.rootDir ? resolve(opts.rootDir) : ROOT_DIR;
  const env = opts.env || process.env;
  const dotEnv = loadDotEnvMap(rootDir);

  const port = Math.max(
    1024,
    Math.min(65535, Number.parseInt(String(opts.port || getConfigValue('PORT', '17890', env, dotEnv)), 10) || 17890)
  );
  const provider = getConfigValue('SKYDIVE_PROVIDER', 'auto', env, dotEnv);
  const openaiBaseUrl = getConfigValue('OPENAI_BASE_URL', 'https://api.openai.com/v1', env, dotEnv);
  const openaiApiKey = getConfigValue('OPENAI_API_KEY', '', env, dotEnv);
  const codexHome = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(homedir(), '.codex');
  const hasCodexAuth = existsSync(join(codexHome, 'auth.json'));
  const hasApiKey = openaiApiKey.length > 4;

  const nodeRes = checkNodeVersion(opts.nodeVersion || process.versions.node);
  const nativeRes = checkNativeToolchain(rootDir, opts.platform || process.platform);

  const [daemonRes, providerRes, pythonRes] = await Promise.all([
    checkDaemonHealth(port, opts.daemonProbeImpl),
    checkProviderConnectivity({
      provider,
      openaiBaseUrl,
      hasApiKey,
      hasCodexAuth,
      skipNetwork: Boolean(opts.skipNetwork),
      probeImpl: opts.providerProbeImpl,
    }),
    probePythonSidecars(env, rootDir, opts.pythonExecImpl),
  ]);

  const checks = [nodeRes.check, nativeRes.check, daemonRes.check, providerRes.check, pythonRes.check];
  const nextSteps = deduplicateSteps([
    ...nodeRes.nextSteps,
    ...nativeRes.nextSteps,
    ...daemonRes.nextSteps,
    ...providerRes.nextSteps,
    ...pythonRes.nextSteps,
  ]);

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  const overallStatus = hasFail ? 'fail' : hasWarn ? 'warn' : 'ok';

  return {
    schema_version: 1,
    ok: !hasFail,
    status: overallStatus,
    timestamp: new Date().toISOString(),
    platform: opts.platform || process.platform,
    node_version: opts.nodeVersion || process.versions.node,
    checks,
    next_steps: nextSteps,
  };
}

function formatHumanReport(report) {
  const lines = [
    `Skydive Doctor Report (${report.status.toUpperCase()}) - ${report.timestamp}`,
    `Platform: ${report.platform} | Node.js: v${report.node_version}`,
    '',
  ];
  for (const check of report.checks) {
    lines.push(`[${check.status.toUpperCase().padEnd(4)}] ${check.id}: ${check.summary}`);
  }
  if (report.next_steps.length > 0) {
    lines.push('', 'Next steps:');
    for (const step of report.next_steps) {
      lines.push(`- ${step}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

const isMainModule =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has('--json');
  const skipNetwork = args.has('--offline') || args.has('--skip-network');

  runDoctor({ skipNetwork })
    .then((report) => {
      if (asJson) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(formatHumanReport(report));
      }
      process.exitCode = report.ok ? 0 : 1;
    })
    .catch((err) => {
      process.stderr.write(`doctor failed: ${err?.message || err}\n`);
      process.exitCode = 1;
    });
}
