'use strict';
const S = require('../state');
const DEFAULT_PROXY_TIMEOUT_MS = 5000;
const DEFAULT_EMBEDDED_DB_MAX_AGE_MS = 120000;
const DEFAULT_EMBEDDED_DB_MAX_OPS = 5000;
const DEFAULT_EMBEDDED_DAEMON_PROBE_INTERVAL_MS = 60000;
// The reply margin left between the absolute deadline
// the daemon is told about and the transport deadline THIS proxy enforces. The daemon drops a
// tools/call whose caller already gave up instead of running it for nobody.
const DEADLINE_REPLY_MARGIN_MS = 1500;



// The one place the breaker's cooldown is resolved: the breaker itself, and the resumable
// wait loop that waits `min(cooldown, remaining)` between re-issues.
function _breakerCooldownMs() {
  return Number(process.env.MEMDA_MCP_BREAKER_COOLDOWN_MS) || 1000;
}

function _daemonBreaker() {
  if (!S.daemonBreaker) S.daemonBreaker = new S.McpDaemonBreaker({ cooldownMs: _breakerCooldownMs() });
  return S.daemonBreaker;
}

function _daemonBreakerEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env.MEMDA_MCP_DAEMON_BREAKER || '').trim());
}

function _daemonBreakerSnapshot() {
  if (_daemonBreakerEnabled()) return _daemonBreaker().snapshot();
  return {
    state: 'disabled',
    cooldown_ms: 0,
    retry_after_ms: 0,
    probe_in_flight: false,
    failures: 0,
    fast_failures: 0,
    recoveries: 0,
    last_failure_code: '',
  };
}

function _executeDaemonRequest(operation, options) {
  if (_daemonBreakerEnabled()) return _daemonBreaker().execute(operation, options);
  return Promise.resolve().then(() => operation({ admission: 'disabled', state: 'disabled' }));
}

function _http() {
  if (!S.http) S.http = require('node:http');
  return S.http;
}

function log(message) {
  process.stderr.write(`[memda-mcp-stdio] ${message}\n`);
}

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

// Order (lib/mcp-endpoint-file.js resolveMcpPorts): MEMDA_PORT env > CTM_PORT env (Memda = CTM+1)
// > endpoint file pair (written by the instance that registered this bridge) > legacy PORT env
// > 3457. The registered entry carries no env, so the file ties the bridge to its own install on
// a non-default port when the client does not pass CTM_PORT.
function _memdaPort() {
  return S.resolveMemdaPort(process.env);
}

function _ctmPort() {
  const direct = S.resolveEndpointCtmPort(process.env);
  if (direct > 0) return direct;
  const inferred = _memdaPort() - 1;
  return Number.isFinite(inferred) && inferred > 0 ? inferred : S.resolveCtmPort();
}

function _embeddedDbFallbackEnabled() {
  return /^(1|true|yes|on)$/i.test(String(
    process.env.MEMDA_MCP_EMBEDDED_DB
    || process.env.MEMDA_MCP_DIRECT_DB
    || ''
  ).trim());
}

function _boundedPositiveIntEnv(name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const value = Math.trunc(Number(process.env[name]));
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.min(value, max);
}

function _embeddedDbMaxAgeMs() {
  return _boundedPositiveIntEnv('MEMDA_MCP_EMBEDDED_DB_MAX_AGE_MS', DEFAULT_EMBEDDED_DB_MAX_AGE_MS);
}

function _embeddedDbMaxOps() {
  return _boundedPositiveIntEnv('MEMDA_MCP_EMBEDDED_DB_MAX_OPS', DEFAULT_EMBEDDED_DB_MAX_OPS);
}

function _embeddedDaemonProbeIntervalMs() {
  return _boundedPositiveIntEnv(
    'MEMDA_MCP_EMBEDDED_DAEMON_PROBE_INTERVAL_MS',
    DEFAULT_EMBEDDED_DAEMON_PROBE_INTERVAL_MS,
    25,
  );
}

// Caller door: resolveCallerParentAgentSessionId and callerBearerHeader
// live in llm/worker-mcp-routing.js (this file is at a frozen ceiling).
function _localControlPlaneEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env.MEMDA_MCP_LOCAL_CONTROL_PLANE || '').trim());
}

async function _localControlResponseOne(message) {
  // The caller harness's `explore` cell lives in the daemon (this process owns no
  // brain): read-only endpoint, existing breaker machinery, 1500 ms bound, fail-open 'on'.
  const options = await require('../../../memory/hub-bridge-client').controlPlaneOptions(message, { // This file is at a frozen ceiling, so the gate, the hub context and the list_changed timer live in hub-bridge-client.js
    writeMessage, leadGuidance: () => S.fetchExploreCellState({ agent: S.leadAgentFromClientInfo(message.params?.clientInfo), requestFn: (path) => _executeDaemonRequest(() => S.httpJsonGet({ host: daemonHostname(), port: _memdaPort(), path })) }).then((explore) => ({ explore })),
  });
  let control = S.handleProtocolMessage(message, options);
  if (!control.handled) {
    control = require('../../../mcp-contract').handleControlMessage(message, options);
  }
  return control.handled ? {
    handled: true,
    response: control.result.response,
    protocolVersion: control.result.protocolVersion || '',
  } : { handled: false, response: null, protocolVersion: '' };
}

async function _localControlResponse(message) {
  if (!_localControlPlaneEnabled()) return { handled: false, response: null };
  if (!Array.isArray(message)) return _localControlResponseOne(message);
  const results = await Promise.all(message.map((item) => _localControlResponseOne(item)));
  if (!results.every((result) => result.handled)) return { handled: false, response: null };
  const responses = results.map((result) => result.response).filter(Boolean);
  return { handled: true, response: responses.length ? responses : null, protocolVersion: '' };
}

function _clampTimeoutMs(value, fallback = DEFAULT_PROXY_TIMEOUT_MS) {
  const n = Number(value);
  const base = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.min(S.MAX_PROXY_TIMEOUT_MS, Math.max(50, Math.trunc(base)));
}

function _explicitProxyTimeoutMs() {
  const raw = process.env.MEMDA_MCP_PROXY_TIMEOUT_MS;
  if (raw == null || raw === '') return null;
  return _clampTimeoutMs(raw, DEFAULT_PROXY_TIMEOUT_MS);
}

function _toolNameForMessage(message) {
  if (message?.method !== 'tools/call') return '';
  return String(message?.params?.name || '').trim();
}
function _toolArgsForMessage(message) {
  if (message?.method !== 'tools/call') return {};
  const args = message?.params?.arguments;
  return args && typeof args === 'object' ? args : {};
}

function _proxyTimeoutForOne(message) {
  const explicit = _explicitProxyTimeoutMs();
  if (explicit != null) return explicit;
  const method = String(message?.method || '');
  if (method !== 'tools/call') return DEFAULT_PROXY_TIMEOUT_MS;
  const toolName = _toolNameForMessage(message);
  const args = _toolArgsForMessage(message);
  const fallback = S.TOOL_PROXY_TIMEOUTS_MS[toolName] || 30000;
  // A known wait's deadline is its SHARED normalized budget (declared field) + the 5 s grace.
  const waitMs = S.normalizeWaitToolBudget(toolName, args);
  if (waitMs != null) return _clampTimeoutMs(waitMs + 5000, fallback);
  const requested = Number(args.timeout_ms || args.timeoutMs || args.wait_ms || 0);
  if (Number.isFinite(requested) && requested > 0) {
    return _clampTimeoutMs(requested + 5000, fallback);
  }
  return _clampTimeoutMs(fallback, DEFAULT_PROXY_TIMEOUT_MS);
}
function _proxyTimeoutForMessage(message) {
  if (!Array.isArray(message)) return _proxyTimeoutForOne(message);
  return message.reduce((max, item) => Math.max(max, _proxyTimeoutForOne(item)), DEFAULT_PROXY_TIMEOUT_MS);
}

function _breakerProbeTimeoutMs() {
  return _boundedPositiveIntEnv('MEMDA_MCP_BREAKER_PROBE_TIMEOUT_MS', 1000, 50, 5000);
}

// ONE dial target for the stdio client. It is deliberately NOT MEMDA_HOST — that is the
// daemon's BIND address (packages/agent/server.js binds its listener on it), and a bind address such as
// 0.0.0.0/:: is never a dial target, so there is no fallback to it here.
function daemonHostname() {
  return process.env.MEMDA_DAEMON_HOST || '127.0.0.1';
}

// The one place a JSON-RPC message becomes the daemon's /mcp POST (body, headers, target).
// The proxy needs the headers BEFORE the request for the caller door, so both the proxy
// and the readiness probe build their request through here. `deadlineAt` is the absolute
// epoch-ms deadline the daemon is told about; omitted by the door check, which never sends.
function _daemonRequestParts(message, deadlineAt = null) {
  const body = JSON.stringify(message);
  const hostname = daemonHostname(); // one target; the bearer only rides it when loopback.
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'MCP-Protocol-Version': process.env.MEMDA_MCP_PROTOCOL_VERSION || '2025-06-18',
    ...S.callerBearerHeader(hostname), // loopback targets only, same as the proxy.
    // Bounded process-derived telemetry labels (the OWNER lives in lib/mcp-usage-dispatch.js
    // so this frozen-ceiling file stays small). Built FRESH here — never copied from the caller's message
    // — so a supplied override is dropped by construction; the daemon honours them only over a
    // bearer-authenticated loopback request, and they are telemetry, not authority.
    ...require('../../../lib/mcp-usage-dispatch').proxyTelemetryHeaders(),
  };
  // The absolute deadline travels with EVERY daemon POST (the proxy's tool calls and the
  // breaker's own readiness probe alike). A number that is not finite is simply not sent.
  if (Number.isFinite(deadlineAt)) headers['x-memda-deadline-at'] = String(deadlineAt);
  return { body, headers, hostname };
}

// The deadline the daemon is told about = this request's start + its resolved transport
// deadline - the reply margin. One definition, so the header and (below) the timeout error agree.
function _deadlineAtFor(startedAt, timeoutMs) {
  return startedAt + timeoutMs - DEADLINE_REPLY_MARGIN_MS;
}

// ONE raw send to the daemon's /mcp, shared by the caller proxy and the breaker's own
// readiness probe. The probe is deliberately NOT executed through the breaker (that would
// recurse); this helper only speaks HTTP. It resolves with the parsed JSON-RPC body (or null
// for an empty 202 reply) and rejects on HTTP/JSON/transport failure. `kind` names the request
// in those errors ('MCP' for the tool proxy, 'probe' for readiness), `label` is the parenthetical
// in the timeout message, and the optional hooks let the proxy record its diagnostics without a
// second copy of the plumbing.
function _sendDaemonMessage(message, options) {
  const {
    timeoutMs, kind, label, noun = '', maxBytes = 0, startedAt = Date.now(),
    onResponse, onEnd, onTimeout, onSocket, onSettled,
  } = options;
  // Every POST carries the absolute deadline (proxy start + transport deadline - reply margin);
  // the daemon keys its expired-request drop and the writing check's phase budget on it.
  const { body, headers, hostname } = _daemonRequestParts(message, _deadlineAtFor(startedAt, timeoutMs));
  return new Promise((resolve, reject) => {
    let settled = false;
    let response = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      onSettled?.(error, value);
      if (error) reject(error);
      else resolve(value);
    };
    const req = _http().request({
      hostname,
      port: _memdaPort(),
      path: '/mcp',
      method: 'POST',
      headers,
      timeout: timeoutMs,
    }, (res) => {
      response = res;
      onResponse?.(res);
      let raw = '';
      let receivedBytes = 0;
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (settled) return;
        receivedBytes += Buffer.byteLength(chunk);
        if (maxBytes && receivedBytes > maxBytes) {
          const error = new Error(`Memda daemon ${kind} response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB`);
          error.code = 'MEMDA_MCP_RESPONSE_TOO_LARGE';
          error.resultBytes = receivedBytes;
          error.maxResultBytes = maxBytes;
          finish(error);
          return;
        }
        raw += chunk;
      });
      res.once('aborted', () => {
        const error = new Error(`Memda daemon ${kind} response was aborted`);
        error.code = 'ECONNRESET';
        finish(error);
      });
      res.once('error', (err) => finish(err));
      res.on('end', () => {
        if (settled) return;
        onEnd?.(res, raw, timeoutMs);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const error = new Error(`Memda daemon ${kind} returned HTTP ${res.statusCode}`);
          error.code = 'MEMDA_MCP_HTTP_ERROR';
          error.statusCode = res.statusCode;
          finish(error);
          return;
        }
        try {
          finish(null, raw.trim() ? JSON.parse(raw) : null); // a 202 with an empty body is an accepted no-content reply
        } catch (err) {
          const error = new Error(`Memda daemon ${kind} returned invalid JSON: ${err.message}`);
          error.code = 'MEMDA_MCP_INVALID_JSON';
          finish(error);
        }
      });
    });
    req.on('timeout', () => {
      const err = new Error(`Memda daemon ${kind}${noun ? ` ${noun}` : ''} timed out after ${timeoutMs}ms (${label})`);
      err.code = 'MEMDA_MCP_PROXY_TIMEOUT';
      err.timeoutMs = timeoutMs;
      err.startedAt = startedAt; // The caller's request start rides the timeout too.
      err.label = label;
      response?.destroy();
      req.destroy();
      onTimeout?.(err);
      finish(err);
    });
    req.on('socket', (socket) => onSocket?.(socket));
    req.on('error', finish);
    req.end(body);
  });
}

// The breaker's readiness probe is its OWN request -- the same tools/list shape
// `_probeEmbeddedDaemon` uses, sent straight to the daemon through the shared send above and NOT
// routed through the breaker (that would recurse). It resolves on a 2xx JSON-RPC reply and rejects
// on anything else; the breaker maps the rejection to the typed refusal and re-opens.
function _daemonProbe() {
  return _sendDaemonMessage({
    jsonrpc: '2.0',
    id: `memda-breaker-probe-${Date.now()}`,
    method: 'tools/list',
    params: {},
  }, { timeoutMs: _breakerProbeTimeoutMs(), kind: 'probe', label: 'tools/list' });
}

function _messageLabel(message) {
  if (Array.isArray(message)) {
    const labels = message.slice(0, 3).map(_messageLabel).filter(Boolean);
    return labels.length ? `batch:${labels.join(',')}${message.length > 3 ? ',...' : ''}` : 'batch';
  }
  const toolName = _toolNameForMessage(message);
  return toolName ? `tools/call:${toolName}` : String(message?.method || 'unknown');
}

function _proxyDebugEnabled() {
  return /^(1|true|yes|on)$/i.test(String(
    process.env.MEMDA_MCP_PROXY_DEBUG
    || process.env.MEMDA_PERF_LOGS
    || ''
  ).trim());
}
function proxyMcpMessage(message) {
  const { headers, hostname } = _daemonRequestParts(message);
  const toolTimeoutMs = _proxyTimeoutForMessage(message);
  const label = _messageLabel(message);
  const startedAt = Date.now();
  const method = Array.isArray(message) ? 'batch' : message?.method;
  let completionRecorded = false;
  const door = S.proxyCallerDoorResponse(message, headers, hostname); // Refuse locally, never forward a doomed call.
  if (door) return Promise.resolve(door.response);

  return _executeDaemonRequest(({ admission, state }) => {
    // The breaker probes with its own tools/list (`_daemonProbe`) before this message is
    // sent, so no tool is capped to the probe window -- each keeps the deadline `timeoutMs`
    // resolved for it (a batch is served under ONE window, so the widest item decides).
    const names = Array.isArray(message) ? message.map(_toolNameForMessage) : [_toolNameForMessage(message)];
    const timeoutMs = Math.max(...names.map((name) => S.admittedToolTimeoutMs(name, toolTimeoutMs, admission, _breakerProbeTimeoutMs())));
    const breakerState = state || _daemonBreakerSnapshot().state;
    return _sendDaemonMessage(message, {
      timeoutMs,
      kind: 'MCP',
      noun: 'request',
      label,
      startedAt, // The header/deadline and the timeout error both measure from the proxy's request start.
      maxBytes: 4 * 1024 * 1024,
      onResponse: () => S.mcpDiagnostics.recordPhase('first_byte', {
        durationMs: Date.now() - startedAt,
        method,
        outcome: 'success',
        breakerState,
      }),
      onEnd: (res) => {
        if (_proxyDebugEnabled()) {
          log(`proxy ${label} completed in ${Date.now() - startedAt}ms status=${res.statusCode} timeout=${timeoutMs}ms`);
        }
      },
      onTimeout: (err) => {
        err.admission = admission; // The timeout payload reports which admission produced it.
        S.mcpDiagnostics.recordPhase('timeout', {
          durationMs: Date.now() - startedAt,
          method,
          outcome: 'timeout',
          breakerState,
        });
      },
      onSocket: (socket) => {
        const recordConnect = () => S.mcpDiagnostics.recordPhase('proxy_connect', {
          durationMs: Date.now() - startedAt,
          method,
          outcome: 'success',
          breakerState,
        });
        if (socket.connecting) socket.once('connect', recordConnect);
        else recordConnect();
      },
      onSettled: (error) => {
        completionRecorded = true;
        S.mcpDiagnostics.recordPhase('completion', {
          durationMs: Date.now() - startedAt,
          method,
          outcome: error ? 'error' : 'success',
          breakerState,
        });
      },
    });
  }, { probe: _daemonProbe }).catch((error) => {
    if (!completionRecorded) {
      S.mcpDiagnostics.recordPhase('completion', {
        durationMs: Date.now() - startedAt,
        method,
        outcome: 'error',
        breakerState: _daemonBreakerSnapshot().state,
      });
    }
    throw error;
  });
}

// The resumable-wait request spec for a single `tools/call`, or null for every other
// message (a batch keeps one attempt -- the two wait tools are never batched). The budget is
// resolved FIRST from the SHARED normalized policy, so an inherited name (`constructor`) is null too.
function _resumableWaitFor(message) {
  if (Array.isArray(message) || message?.method !== 'tools/call') return null;
  const toolName = _toolNameForMessage(message);
  const totalMs = S.normalizeWaitToolBudget(toolName, _toolArgsForMessage(message));
  if (totalMs == null) return null;
  return { toolName, budgetArg: S.RESUMABLE_WAIT_TOOLS[toolName], totalMs };
}

// The two read-only wait tools are re-issued across a daemon restart -- the stdio proxy is
// the process that survives one (the daemon is CTM's child) -- with the same JSON-RPC id and args
// and the caller's remaining budget. Every other message keeps exactly one attempt. The
// per-attempt proxy deadline is recomputed from the re-issued args, so a re-issue also carries a
// smaller transport deadline; each attempt goes through the breaker, probe admission included.
function proxyMcpMessageWithResume(message) {
  const spec = _resumableWaitFor(message);
  if (!spec) return proxyMcpMessage(message);
  return S.runResumableWait({
    message,
    toolName: spec.toolName,
    budgetArg: spec.budgetArg,
    totalMs: spec.totalMs,
    send: (attempt) => proxyMcpMessage(attempt),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    cooldownMs: _breakerCooldownMs(),
    isResumable: (err) => S.isReachabilityError(err) || ['MEMDA_MCP_DAEMON_RECOVERING', 'MEMDA_MCP_DAEMON_BREAKER_OPEN', 'MEMDA_MCP_DAEMON_PROBE_IN_FLIGHT'].includes(err?.code),
  });
}

function _stopEmbeddedDaemonProbe() {
  if (!S.embeddedState.probeTimer) return;
  clearInterval(S.embeddedState.probeTimer);
  S.embeddedState.probeTimer = null;
}

function _closeEmbeddedBrain(reason) {
  if (!S.localBrain) return false;
  const ageMs = S.embeddedState.openedAt ? Date.now() - S.embeddedState.openedAt : 0;
  const opsServed = S.embeddedState.opsServed;
  try { S.localBrain.closeDb(true); } catch (err) { log(`failed to close embedded readonly brain: ${err.message}`); }
  S.localBrain = null;
  S.localHandleMcpMessage = null;
  S.embeddedState.openedAt = 0;
  S.embeddedState.opsServed = 0;
  if (reason === 'handoff') {
    log('daemon re-probe recovered; handing off from embedded DB');
  } else {
    log(`recycled embedded readonly brain after ${opsServed} request${opsServed === 1 ? '' : 's'} (${reason}; age=${ageMs}ms)`);
  }
  return true;
}

function _embeddedRecycleReason() {
  if (!S.localBrain) return null;
  const ageMs = Date.now() - S.embeddedState.openedAt;
  if (ageMs >= _embeddedDbMaxAgeMs()) return 'max age';
  if (S.embeddedState.opsServed >= _embeddedDbMaxOps()) return 'request budget';
  return null;
}

function _flushEmbeddedLifecycle() {
  if (S.embeddedState.activeRequests > 0) return;
  if (S.embeddedState.daemonHandoffPending) {
    _closeEmbeddedBrain('handoff');
    S.embeddedState.daemonHandoffPending = false;
    S.embeddedState.fallbackActive = false;
    _stopEmbeddedDaemonProbe();
    return;
  }
  const recycleReason = _embeddedRecycleReason();
  if (recycleReason) _closeEmbeddedBrain(recycleReason);
}

async function _probeEmbeddedDaemon() {
  if (!S.embeddedState.fallbackActive || S.embeddedState.probeInFlight) return;
  S.embeddedState.probeInFlight = true;
  try {
    await proxyMcpMessage({
      jsonrpc: '2.0',
      id: `memda-embedded-probe-${Date.now()}`,
      method: 'tools/list',
      params: {},
    });
    S.embeddedState.daemonHandoffPending = true;
    _flushEmbeddedLifecycle();
  } catch {
    // The next interval retries. Embedded mode remains available for client requests.
  } finally {
    S.embeddedState.probeInFlight = false;
  }
}

function _ensureEmbeddedDaemonProbe() {
  if (S.embeddedState.probeTimer) return;
  S.embeddedState.probeTimer = setInterval(() => {
    _flushEmbeddedLifecycle();
    _probeEmbeddedDaemon();
  }, _embeddedDaemonProbeIntervalMs());
  S.embeddedState.probeTimer.unref?.();
}

function initializeLocalBrain() {
  if (S.localHandleMcpMessage) return;
  try {
    // Resolve the SERVED brain, never brain.js's own DEFAULT_DB_PATH default.
    const { resolveServedBrainDbPath } = require('../../../lib/live-data-role-guard');
    const resolved = resolveServedBrainDbPath({ env: process.env });
    if (!resolved.dbPath) {
      const error = new Error('no served Memda brain found; refusing the embedded fallback rather than opening ~/.memda/data');
      error.code = 'MEMDA_NO_SERVED_BRAIN';
      throw error;
    }
    S.localBrain = require('../../../brain');
    S.localBrain.initReadonlyDb(resolved.dbPath);
    S.localBrain.setDaemonOwned();
    S.localHandleMcpMessage = require('../../../mcp-server').handleMcpMessage;
    S.embeddedState.fallbackActive = true;
    S.embeddedState.openedAt = Date.now();
    S.embeddedState.opsServed = 0;
    _ensureEmbeddedDaemonProbe();
    log(`using embedded read-only DB fallback at ${resolved.dbPath} (${resolved.source}); this should only be used for standalone repair or tests`);
  } catch (err) {
    log(`failed to initialize embedded brain: ${err.message}`);
    throw err;
  }
}

async function handleLocal(message) {
  initializeLocalBrain();
  S.embeddedState.activeRequests += 1;
  try {
    if (Array.isArray(message)) {
      const responses = [];
      for (const item of message) {
        const result = await S.localHandleMcpMessage(item, { transport: 'stdio-embedded' });
        if (result.response) responses.push(result.response);
      }
      return responses.length ? responses : null;
    }
    const result = await S.localHandleMcpMessage(message, { transport: 'stdio-embedded' });
    return result.response || null;
  } finally {
    S.embeddedState.activeRequests -= 1;
    S.embeddedState.opsServed += Array.isArray(message) ? message.length : 1;
    _flushEmbeddedLifecycle();
  }
}

async function handleOne(message) {
  const startedAt = Date.now();
  const method = Array.isArray(message) ? 'batch' : message?.method;
  const protocol = Array.isArray(message) ? '' : message?.params?.protocolVersion;
  if (method === 'initialize') {
    S.mcpDiagnostics.recordPhase('initialize_received', {
      durationMs: S.mcpDiagnostics.elapsedMs(),
      method,
      outcome: 'success',
      protocol,
    });
  }
  const control = await _localControlResponse(message);
  if (control.handled) {
    const selectedProtocol = control.protocolVersion || protocol;
    S.mcpDiagnostics.recordPhase('local_response_built', {
      durationMs: Date.now() - startedAt,
      method,
      outcome: 'success',
      protocol: selectedProtocol,
    });
    if (control.response) writeMessage(control.response);
    S.mcpDiagnostics.recordPhase('completion', {
      durationMs: Date.now() - startedAt,
      method,
      outcome: 'success',
      protocol: selectedProtocol,
    });
    return;
  }

  message = S.attachDelegateCallerContext(message, S.resolveCallerParentAgentSessionId());

  try {
    const proxied = await proxyMcpMessageWithResume(message); // The two wait tools survive a daemon restart
    if (S.embeddedState.fallbackActive) {
      S.embeddedState.daemonHandoffPending = true;
      _flushEmbeddedLifecycle();
    }
    if (proxied) writeMessage(S.withCallerBearerStatus(message, proxied, daemonHostname()));
    return;
  } catch (err) {
    const responseTooLarge = S._responseTooLarge(message, err);
    if (responseTooLarge) {
      writeMessage(responseTooLarge);
      return;
    }
    const toolTimeout = S._toolTimeoutResponse(message, err);
    if (toolTimeout) {
      writeMessage(toolTimeout);
      return;
    }
    const recovering = S._daemonRecoveringResponse(message, err); // The caller's call was never sent.
    if (recovering) {
      writeMessage(recovering);
      return;
    }
    if (!_embeddedDbFallbackEnabled()) {
      const degraded = S._degradedResponse(message, err);
      if (degraded) {
        if (Array.isArray(degraded)) log(`serving degraded MCP response after daemon startup failure: ${err.message}`);
        else log(`serving degraded MCP ${message?.method || 'request'} response after daemon startup failure: ${err.message}`);
        writeMessage(degraded);
        return;
      }
      const response = S._proxyUnavailableResponse(message, err);
      if (response) writeMessage(response);
      return;
    }
    log(`daemon proxy failed; falling back to embedded DB: ${err.message}`);
  }

  const local = await handleLocal(message);
  if (local) writeMessage(local);
}

async function handleLine(line) {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    writeMessage({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    return;
  }

  require('../../../lib/mcp-usage-dispatch').rememberClientInfo(message); // Learn the client family from initialize, once.
  if (Array.isArray(message)) {
    await handleOne(message);
    return;
  }

  await handleOne(message);
}

function shutdown() {
  _stopEmbeddedDaemonProbe();
  try { if (S.localBrain) S.localBrain.closeDb(true); } catch {}
  S.localBrain = null;
  S.localHandleMcpMessage = null;
}

async function main() {
  let inputBuffer = '';
  const inFlight = new Set();
  const submitLine = (line) => {
    let pending;
    pending = handleLine(line.replace(/\r$/, ''))
      .catch((err) => {
        log(err.stack || err.message);
        writeMessage({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'Internal error' },
        });
      })
      .finally(() => inFlight.delete(pending));
    inFlight.add(pending);
  };
  process.stdin.setEncoding('utf8');
  S.mcpDiagnostics.recordPhase('stdin_ready', {
    durationMs: S.mcpDiagnostics.elapsedMs(),
    outcome: 'success',
  });

  process.stdin.on('data', (chunk) => {
    inputBuffer += chunk;
    const lines = inputBuffer.split('\n');
    inputBuffer = lines.pop() || '';
    for (const line of lines) {
      submitLine(line);
    }
  });

  process.stdin.on('end', async () => {
    if (inputBuffer.trim()) submitLine(inputBuffer);
    await Promise.allSettled([...inFlight]);
    shutdown();
  });
}

// Keep the control bridge named and deferred; the contract is loaded at each invocation.
function handleControlMessage(message, options) {
  return require('../../../mcp-contract').handleControlMessage(message, options);
}
exports._breakerCooldownMs = _breakerCooldownMs;
exports._daemonBreaker = _daemonBreaker;
exports._daemonBreakerEnabled = _daemonBreakerEnabled;
exports._daemonBreakerSnapshot = _daemonBreakerSnapshot;
exports._executeDaemonRequest = _executeDaemonRequest;
exports._http = _http;
exports.log = log;
exports.writeMessage = writeMessage;
exports._memdaPort = _memdaPort;
exports._ctmPort = _ctmPort;
exports._embeddedDbFallbackEnabled = _embeddedDbFallbackEnabled;
exports._boundedPositiveIntEnv = _boundedPositiveIntEnv;
exports._embeddedDbMaxAgeMs = _embeddedDbMaxAgeMs;
exports._embeddedDbMaxOps = _embeddedDbMaxOps;
exports._embeddedDaemonProbeIntervalMs = _embeddedDaemonProbeIntervalMs;
exports._localControlPlaneEnabled = _localControlPlaneEnabled;
exports._localControlResponseOne = _localControlResponseOne;
exports._localControlResponse = _localControlResponse;
exports._clampTimeoutMs = _clampTimeoutMs;
exports._explicitProxyTimeoutMs = _explicitProxyTimeoutMs;
exports._toolNameForMessage = _toolNameForMessage;
exports._toolArgsForMessage = _toolArgsForMessage;
exports._proxyTimeoutForOne = _proxyTimeoutForOne;
exports._proxyTimeoutForMessage = _proxyTimeoutForMessage;
exports._breakerProbeTimeoutMs = _breakerProbeTimeoutMs;
exports.daemonHostname = daemonHostname;
exports._daemonRequestParts = _daemonRequestParts;
exports._deadlineAtFor = _deadlineAtFor;
exports._sendDaemonMessage = _sendDaemonMessage;
exports._daemonProbe = _daemonProbe;
exports._messageLabel = _messageLabel;
exports._proxyDebugEnabled = _proxyDebugEnabled;
exports.proxyMcpMessage = proxyMcpMessage;
exports._resumableWaitFor = _resumableWaitFor;
exports.proxyMcpMessageWithResume = proxyMcpMessageWithResume;
exports._stopEmbeddedDaemonProbe = _stopEmbeddedDaemonProbe;
exports._closeEmbeddedBrain = _closeEmbeddedBrain;
exports._embeddedRecycleReason = _embeddedRecycleReason;
exports._flushEmbeddedLifecycle = _flushEmbeddedLifecycle;
exports._probeEmbeddedDaemon = _probeEmbeddedDaemon;
exports._ensureEmbeddedDaemonProbe = _ensureEmbeddedDaemonProbe;
exports.initializeLocalBrain = initializeLocalBrain;
exports.handleLocal = handleLocal;
exports.handleOne = handleOne;
exports.handleLine = handleLine;
exports.shutdown = shutdown;
exports.main = main;
exports.handleControlMessage = handleControlMessage;
