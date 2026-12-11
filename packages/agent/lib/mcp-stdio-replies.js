'use strict';

// The JSON-RPC reply builders for the Memda stdio MCP transport
// (`bin/memda-mcp-stdio.js`, which is frozen at a file-size ceiling). This is a PURE
// move: identical output for identical input. The builders read no process state at
// load time (only node:fs is required) and never require the stdio file (no cycle) --
// the stdio executable injects a `deps` object, and every value it supplies is
// resolved when a builder runs.
// The resumable-wait loop lands here later.
// This layer adds the errno + sandbox diagnosis below.

const fs = require('node:fs');
const { boolFlag } = require('./env-flags');
const { classifyTimeoutCause, livenessFilePath, lifecycleFilePath } = require('./mcp-daemon-liveness');

// The
// "pass timeout_ms" guidance must appear ONLY for a tool whose input schema DECLARES `timeout_ms`.
// The short-lived stdio proxy never loads the daemon's tool contract (it forwards `tools/call`
// verbatim), so the schema is not reachable at reply time; the set below is materialised from the
// one schema source the daemon builds -- packages/agent/mcp-contract/init/02.js `BASE_MCP_TOOLS` (plus the
// lib/*-tools.js modules its init/01.js folds in) -- and a unit test re-derives it from that module
// and asserts equality, so a schema change can never silently drift this list.
const TIMEOUT_MS_TOOLS = Object.freeze([
  'ask_memda',
  'hub_exec',
  'search_memories',
  'memda_checkpoint_review',
  'memda_ctm_context',
  'memda_ctm_remote_access_status',
  'memda_delegate_implementation',
  'memda_landing_conflicts',
  'memda_landing_status',
  'memda_landing_submit',
  'memda_landing_wait',
  'memda_list_worker_routes',
  'memda_owner_question_close',
  'memda_owner_question_open',
  'memda_owner_questions',
  'memda_program_adopt',
  'memda_program_batch_close',
  'memda_program_batch_status',
  'memda_program_board',
  'memda_program_end',
  'memda_program_followup',
  'memda_program_grant_check',
  'memda_program_grant_consume',
  'memda_program_grant_request',
  'memda_program_grant_revoke',
  'memda_program_handin',
  'memda_program_lane_answer',
  'memda_program_lane_approval',
  'memda_program_lane_create',
  // The EM's refusal-answer door declares
  // `timeout_ms`, so the stdio proxy must keep offering the guidance for it.
  'memda_program_lane_denial',
  'memda_program_lane_end',
  'memda_program_lane_hub_access',
  'memda_program_lane_key',
  'memda_program_lane_message',
  'memda_program_lane_model',
  'memda_program_lane_resume',
  'memda_program_lane_suggestion',
  'memda_program_publication_hold',
  'memda_program_report',
  'memda_program_ruling_add',
  'memda_program_ruling_revoke',
  'memda_program_staffing_set',
  'memda_program_start',
  'memda_program_trial',
  'memda_program_unwatch',
  'memda_program_usage_limit',
  'memda_program_watch',
  'memda_resume_worker',
  'memda_session_ask',
  'memda_session_ask_wait',
  'memda_session_asks',
  'memda_session_reply',
  'memda_stop_worker',
  'memda_user_profile',
  'memda_worker_status',
]);
const TIMEOUT_MS_TOOL_SET = new Set(TIMEOUT_MS_TOOLS);

// The default guidance gate: a tool accepts `timeout_ms` iff its schema declares it (the set above).
function defaultToolAcceptsTimeoutMs(toolName) {
  return TIMEOUT_MS_TOOL_SET.has(String(toolName || '').trim());
}


// The
// degraded tool-call reply says WHY the daemon was unreachable. A managed MCP child behind a
// sandbox can report `connect EPERM 127.0.0.1:3457`; EPERM is a loopback denial, not a stopped
// daemon, and the old wording ("is not ready") sent the reader hunting for a down service.
// The ancestry walk below reads /proc synchronously -- acceptable here because this module is only
// ever loaded by the short-lived stdio proxy, never a server main thread -- and it runs on the
// failure path only, at most once per process (a probe caches its own answer).
const SANDBOX_PROBE_MAX_LEVELS = 16;
const SANDBOX_COMM_PATTERN = /codex-linux-sandbox|bwrap|sandbox-exec/;

// /proc/<pid>/stat is `pid (comm) state ppid ...`; comm itself may contain spaces and parentheses,
// so the last ')' delimits it (the customary parse). Returns null when the field is unreadable.
function _ppidFromProcStat(stat) {
  const text = String(stat || '');
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const ppid = Number(text.slice(close + 1).trim().split(/\s+/)[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

// The process-ancestry probe: 'true' when this process (or an ancestor up to
// SANDBOX_PROBE_MAX_LEVELS) is a sandbox wrapper, 'false' when the whole chain was walked without
// one, 'unknown' when the platform is not linux or a read failed. `platform`, `pid` and `read` are
// injectable so a test never touches the real /proc; the default reads /proc directly.
function createSandboxProbe(options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid;
  const read = typeof options.read === 'function' ? options.read : (file) => fs.readFileSync(file, 'utf8');
  let cached;
  function walk() {
    if (platform !== 'linux') return 'unknown'; // darwin/win32 have no /proc; never shell out to `ps`
    let current = pid;
    for (let level = 0; level < SANDBOX_PROBE_MAX_LEVELS; level += 1) {
      let comm;
      let ppid;
      try {
        comm = read(`/proc/${current}/comm`);
        ppid = _ppidFromProcStat(read(`/proc/${current}/stat`));
      } catch {
        // HANDLE: a pid that vanished mid-walk (or a /proc this process may not read) is reported
        // as 'unknown' -- claiming 'false' here would be a guess, and that is the whole point.
        return 'unknown';
      }
      if (SANDBOX_COMM_PATTERN.test(String(comm))) return true;
      if (ppid === null || ppid <= 0) return false; // pid 0 has no /proc entry: the chain is over
      current = ppid;
    }
    return false; // a deeper chain than the bound is not "not sandboxed" -- but no wrapper was seen
  }
  return {
    probe() {
      if (cached === undefined) cached = walk();
      return cached;
    },
  };
}

// The one process-wide probe (its result is cached for the life of the proxy).
let processSandboxProbe = null;
function _processSandboxProbe() {
  if (!processSandboxProbe) processSandboxProbe = createSandboxProbe();
  return processSandboxProbe;
}

// The transport error's own `code` (EPERM, ECONNREFUSED, ...), or 'unknown' when it carries none.
function _errorCode(err) {
  const code = typeof err?.code === 'string' ? err.code.trim() : '';
  return code || 'unknown';
}

function createMcpStdioReplies(deps) {
  const {
    env,
    handleProtocolMessage,
    handleControlMessage,
    toolNameForMessage: _toolNameForMessage,
    memdaPort: _memdaPort,
    ctmPort: _ctmPort,
    breakerSnapshot: _daemonBreakerSnapshot,
    callerBearerStatus,
    diagnostics: mcpDiagnostics,
    unavailableMessage,
    sandboxProbe,
    // The timeout-cause classifier and the paths/flags it needs, all injected so the builder
    // stays pure (init/01.js resolves them once; a unit test passes its own). Every one has a
    // production default, so an existing caller that supplies none keeps working.
    classifyTimeoutCause: _classifyTimeoutCause,
    livenessPath: _livenessPath,
    lifecyclePath: _lifecyclePath,
    livenessFileEnabled: _livenessFileEnabled,
    toolAcceptsTimeoutMs: _toolAcceptsTimeoutMs,
  } = deps;

  // An injected probe (tests pass a fake reader) or the process-wide one.
  function _sandboxState() {
    if (sandboxProbe && typeof sandboxProbe.probe === 'function') return sandboxProbe.probe();
    return _processSandboxProbe().probe();
  }

  // The degraded tool-call text. Everything after `cannot run <tool>` is unchanged, so the
  // existing matchers on that phrase keep holding; only the leading clause (EPERM) and the
  // `(errno=...; sandboxed=...)` suffix are new.
  function _degradedToolText(toolName, payload, err) {
    const code = _errorCode(err);
    const sandboxed = _sandboxState();
    const lead = code === 'EPERM'
      ? 'Memda daemon is unreachable from this sandbox;' // EPERM on loopback is a sandbox denial, not a stopped daemon
      : 'Memda daemon is not ready;';
    return `${lead} cannot run ${toolName || 'requested tool'}: ${payload.error} (errno=${code}; sandboxed=${sandboxed})`;
  }

  function _jsonRpcError(id, code, message) {
    return {
      jsonrpc: '2.0',
      id: id === undefined ? null : id,
      error: { code, message },
    };
  }

  function _jsonRpcResult(id, result) {
    return {
      jsonrpc: '2.0',
      id: id === undefined ? null : id,
      result,
    };
  }

  function _extractId(message) {
    if (Array.isArray(message)) return null;
    return Object.prototype.hasOwnProperty.call(message || {}, 'id') ? message.id : null;
  }

  function _hasRequestId(message) {
    return !Array.isArray(message) && Object.prototype.hasOwnProperty.call(message || {}, 'id');
  }

  function _proxyUnavailableResponse(message, err) {
    const messageText = unavailableMessage(err);
    if (Array.isArray(message)) {
      const responses = message
        .filter(_hasRequestId)
        .map(item => _jsonRpcError(item.id, -32098, messageText));
      return responses.length ? responses : null;
    }
    if (!_hasRequestId(message)) return null;
    return _jsonRpcError(_extractId(message), -32098, messageText);
  }

  function _degradedStatusPayload(err) {
    return {
      ok: false,
      mode: 'stdio-degraded',
      daemon_ready: false,
      code: 'memda_daemon_unavailable',
      error: String(err && err.message || err || 'Memda daemon is unavailable'),
      transport: {
        stdio: true,
        daemon_host: env.MEMDA_DAEMON_HOST || '127.0.0.1', // the DIAL target (bin/memda-mcp-stdio.js daemonHostname), never the MEMDA_HOST bind address
        daemon_port: _memdaPort(),
        ctm_host: env.MEMDA_MCP_CTM_HOST || '127.0.0.1',
        ctm_port: _ctmPort(),
        embedded_db_fallback: false,
        breaker: _daemonBreakerSnapshot(),
        ...callerBearerStatus(env.MEMDA_DAEMON_HOST), // Truthful bearer/identity presence, never values.
        diagnostics: mcpDiagnostics.snapshot(),
      },
      guidance: 'The Memda MCP stdio transport initialized in degraded mode so the coding client keeps the MCP server mounted. Start or repair the Memda daemon, then retry the tool call.',
    };
  }

  function _degradedResponseOne(message, err) {
    let control = handleProtocolMessage(message);
    if (!control.handled) {
      control = handleControlMessage(message);
    }
    if (control.handled) return control.result.response;
    if (!_hasRequestId(message)) return null;
    const id = _extractId(message);
    const method = message && message.method;
    if (method === 'tools/call') {
      const toolName = message?.params?.name;
      const payload = _degradedStatusPayload(err);
      if (toolName === 'memda_memory_status') {
        return _jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        });
      }
      return _jsonRpcResult(id, {
        content: [{ type: 'text', text: _degradedToolText(toolName, payload, err) }],
        structuredContent: payload,
        isError: true,
      });
    }
    return null;
  }

  function _degradedResponse(message, err) {
    if (Array.isArray(message)) {
      const responses = message
        .map(item => _degradedResponseOne(item, err))
        .filter(Boolean);
      return responses.length ? responses : null;
    }
    return _degradedResponseOne(message, err);
  }

  // The
  // refusal must name the OBSERVED cause, not always "restarting". When the daemon's main thread
  // is wedged but alive, a transport deadline opens the breaker
  // (lastFailureCode 'MEMDA_MCP_PROXY_TIMEOUT') and a refusal that claimed "Memda daemon is
  // restarting" would stay false until recovery. The cause is read from the breaker
  // snapshot's `last_failure_code` -- the code that OPENED the breaker -- never from the error,
  // because the error is the caller's own operation, not the one the breaker reacted to.
  const NOT_RESPONDING_CODES = new Set(['MEMDA_MCP_PROXY_TIMEOUT', 'ETIMEDOUT']);
  const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH']);

  // Pure: a breaker `last_failure_code` -> one of 'not_responding' | 'unreachable' | 'unknown'.
  // An empty or unrecognised code (including the breaker's own fallback string) is 'unknown'.
  function _recoveringCause(code) {
    const normalized = String(code || '').trim().toUpperCase();
    if (NOT_RESPONDING_CODES.has(normalized)) return 'not_responding';
    if (UNREACHABLE_CODES.has(normalized)) return 'unreachable';
    return 'unknown';
  }

  // The refusal text for a cause; `unknown` keeps today's exact wording.
  function _recoveringText(cause, toolName, retryAfterMs) {
    const tool = toolName || 'the request';
    if (cause === 'not_responding') {
      return `Memda is not responding (its last request timed out); ${tool} was not run (retry after ${retryAfterMs} ms)`;
    }
    if (cause === 'unreachable') {
      return `Memda is not running or is restarting; ${tool} was not run (retry after ${retryAfterMs} ms)`;
    }
    return `Memda daemon is restarting; ${tool} was not run (retry after ${retryAfterMs} ms)`;
  }

  // The breaker's OWN probe failed, so the caller's tool never ran -- this is a structured
  // refusal, not a "transport deadline". Same MCP tool-result shape and the same JSON-RPC id rule
  // as the degraded reply above (a batch filters to items carrying an id); the breaker snapshot is
  // the existing one, never a second format.
  function _daemonRecoveringResponseOne(message, err) {
    if (!_hasRequestId(message)) return null;
    const toolName = _toolNameForMessage(message);
    const breaker = _daemonBreakerSnapshot();
    const retryAfterMs = Number.isFinite(err?.retryAfterMs) ? err.retryAfterMs : breaker.retry_after_ms;
    // A resumable wait that ran out of budget reports how many times the proxy re-issued it
    // (0 for every caller that never enters the loop); the refusal itself is never fabricated.
    const resumed = Number.isInteger(err?.resumed) ? err.resumed : 0;
    const cause = _recoveringCause(breaker.last_failure_code);
    const text = _recoveringText(cause, toolName, retryAfterMs);
    return _jsonRpcResult(_extractId(message), {
      content: [{ type: 'text', text }],
      structuredContent: {
        error: { code: 'MEMDA_MCP_DAEMON_RECOVERING', cause, retry_after_ms: retryAfterMs, resumed, breaker },
      },
      isError: true,
    });
  }

  function _daemonRecoveringResponse(message, err) {
    if (err?.code !== 'MEMDA_MCP_DAEMON_RECOVERING') return null;
    if (Array.isArray(message)) {
      const responses = message
        .map(item => _daemonRecoveringResponseOne(item, err))
        .filter(Boolean);
      return responses.length ? responses : null;
    }
    return _daemonRecoveringResponseOne(message, err);
  }

  // Resolve the injected classifier/paths/flag, falling back to the production defaults so a
  // caller that supplies none (or the reply module used directly in a test) still classifies.
  function _timeoutClassifier() {
    return typeof _classifyTimeoutCause === 'function' ? _classifyTimeoutCause : classifyTimeoutCause;
  }
  function _resolveLivenessPath() {
    return typeof _livenessPath === 'string' && _livenessPath ? _livenessPath : livenessFilePath(env);
  }
  function _resolveLifecyclePath() {
    return typeof _lifecyclePath === 'string' ? _lifecyclePath : lifecycleFilePath(env);
  }
  // With the liveness writer flag off no FRESH file can exist, so the reply must not turn a
  // stale leftover into a confident cause -- it falls back to `unknown` (today's text). An injected
  // value wins (a unit test passes its own); otherwise the flag is read through the env-flags seam,
  // never a raw process.env read (lint:flag-read).
  function _livenessEnabled() {
    if (_livenessFileEnabled !== undefined) return !!_livenessFileEnabled;
    return boolFlag('MEMDA_LIVENESS_FILE', true);
  }
  function _acceptsTimeoutMs(toolName) {
    return typeof _toolAcceptsTimeoutMs === 'function'
      ? !!_toolAcceptsTimeoutMs(toolName)
      : defaultToolAcceptsTimeoutMs(toolName);
  }

  // The timeout's cause. With the liveness writer flag off no fresh file can
  // exist, so the cause is `unknown` (today's text) rather than a stale-file guess. Any classifier
  // failure also degrades to `unknown`.
  function _classifyToolTimeout() {
    if (!_livenessEnabled()) {
      return { cause: 'unknown', stall_ms: null, pid: null, linux_state: null, retry_after_ms: 0 };
    }
    try {
      return _timeoutClassifier()({
        livenessPath: _resolveLivenessPath(),
        lifecyclePath: _resolveLifecyclePath(),
      });
    } catch {
      // HANDLE: a classifier failure must never break the timeout reply; `unknown` keeps today's text.
      return { cause: 'unknown', stall_ms: null, pid: null, linux_state: null, retry_after_ms: 0 };
    }
  }

  // The exact per-cause text. `unknown` keeps today's wording verbatim.
  function _toolTimeoutText(cause, toolName, classification, err) {
    const tool = toolName || 'tools/call';
    const deadline = Number.isFinite(Number(err.timeoutMs)) ? Number(err.timeoutMs) : null;
    const retryS = Number.isFinite(Number(classification.retry_after_ms))
      ? Math.round(Number(classification.retry_after_ms) / 1000)
      : null;
    if (cause === 'main_thread_stalled') {
      const stalledS = Number.isFinite(Number(classification.stall_ms))
        ? Math.round(Number(classification.stall_ms) / 1000)
        : null;
      const kernel = classification.linux_state === 'D' ? ' (kernel I/O wait)' : '';
      return `Memda did not run ${tool}: its main thread has been stalled for ${stalledS} s${kernel}. Retry in ${retryS} s. (transport deadline ${deadline} ms)`;
    }
    if (cause === 'daemon_down') {
      return `Memda did not run ${tool}: the daemon is not running. Retry in ${retryS} s. (transport deadline ${deadline} ms)`;
    }
    if (cause === 'daemon_restarting') {
      return `Memda did not run ${tool}: the daemon is restarting. Retry in ${retryS} s. (transport deadline ${deadline} ms)`;
    }
    if (cause === 'tool_slow') {
      return `${tool} did not finish within ${deadline} ms while Memda was responsive; it may still be running.`;
    }
    return `Memda MCP tool ${tool} exceeded its transport deadline: ${err.message}`;
  }

  function _toolTimeoutResponseOne(message, err) {
    if (!_hasRequestId(message) || message?.method !== 'tools/call') return null;
    const toolName = _toolNameForMessage(message);
    const classification = _classifyToolTimeout();
    const cause = classification.cause;
    const text = _toolTimeoutText(cause, toolName, classification, err);
    const payload = {
      ok: false,
      code: 'memda_mcp_tool_timeout',
      tool: toolName,
      timeout_ms: err.timeoutMs || null,
      // Report which admission produced the timeout and the breaker state at reply time.
      admission: err.admission || null,
      breaker: _daemonBreakerSnapshot(),
      // The cause, the stall length and the reachable phase, in the structured payload too.
      cause,
      stall_ms: classification.stall_ms == null ? null : classification.stall_ms,
      linux_state: classification.linux_state == null ? null : classification.linux_state,
      error: text,
    };
    // The timeout_ms advice only fits a tool whose schema declares it.
    if (_acceptsTimeoutMs(toolName)) {
      payload.guidance = 'Retry with a narrower query, pass timeout_ms for an expensive Memda call, or use memda_lookup_context/search_memories before ask_memda.';
    }
    return _jsonRpcResult(_extractId(message), {
      content: [{ type: 'text', text }],
      structuredContent: payload,
      isError: true,
    });
  }

  function _toolTimeoutResponse(message, err) {
    if (err?.code !== 'MEMDA_MCP_PROXY_TIMEOUT') return null;
    if (Array.isArray(message)) {
      const responses = message
        .map(item => _toolTimeoutResponseOne(item, err))
        .filter(Boolean);
      return responses.length ? responses : null;
    }
    return _toolTimeoutResponseOne(message, err);
  }

  function _responseTooLargeOne(message, err) {
    if (!_hasRequestId(message)) return null;
    return {
      jsonrpc: '2.0',
      id: _extractId(message),
      error: {
        code: -32001,
        message: err.message,
        data: {
          code: 'MEMDA_MCP_RESPONSE_TOO_LARGE',
          resultBytes: Number.isFinite(err.resultBytes) ? err.resultBytes : null,
          maxResultBytes: Number.isFinite(err.maxResultBytes) ? err.maxResultBytes : null,
        },
      },
    };
  }

  function _responseTooLarge(message, err) {
    if (err?.code !== 'MEMDA_MCP_RESPONSE_TOO_LARGE') return null;
    if (Array.isArray(message)) {
      const responses = message.map(item => _responseTooLargeOne(item, err)).filter(Boolean);
      return responses.length ? responses : null;
    }
    return _responseTooLargeOne(message, err);
  }

  return {
    _jsonRpcError,
    _jsonRpcResult,
    _extractId,
    _hasRequestId,
    _proxyUnavailableResponse,
    _degradedStatusPayload,
    _degradedResponseOne,
    _degradedResponse,
    _daemonRecoveringResponseOne,
    _daemonRecoveringResponse,
    _toolTimeoutResponseOne,
    _toolTimeoutResponse,
    _responseTooLargeOne,
    _responseTooLarge,
  };
}

module.exports = { createMcpStdioReplies, createSandboxProbe, TIMEOUT_MS_TOOLS };
