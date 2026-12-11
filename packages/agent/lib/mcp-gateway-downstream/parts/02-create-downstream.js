'use strict';
const S = require('../state');
const clampIdle = require('./01-clamp-idle');
const DEFAULT_IDLE_MS = 600000;
const DEFAULT_IDLE_MS_PER_SESSION = 300000;
const MIN_IDLE_MS = 60000;
const DEFAULT_RSS_POLL_MS = 30000;
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 30000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;



function createDownstreamManager(options = {}) {
  const servers = options.servers || {};
  const execFileImpl = typeof options.execFile === 'function' ? options.execFile : S.execFile;
  const inventoryCachePath = options.inventoryCachePath || S.DEFAULT_INVENTORY_PATH;
  const minIdleMs = Number.isFinite(options.minIdleMs) ? options.minIdleMs : MIN_IDLE_MS;
  const rssPollMs = Number.isFinite(options.rssPollMs) ? options.rssPollMs : DEFAULT_RSS_POLL_MS;
  const connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) ? options.connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS;
  const backoffBaseMs = Number.isFinite(options.backoffBaseMs) ? options.backoffBaseMs : DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = Number.isFinite(options.backoffMaxMs) ? options.backoffMaxMs : DEFAULT_BACKOFF_MAX_MS;

  let inventoryCache = clampIdle.loadInventoryCache(inventoryCachePath); // { [serverName]: { serverName, tools, cachedAt } }
  const warnedColdServers = new Set();
  let listChangedCb = null;

  const keyStates = new Map(); // key -> state

  // Config validation: unknown `class` values are a construction-time
  // config error (logged once, server skipped) rather than a silent
  // shared-class fallback. Resolved once here — not per-call — so the check
  // always matches what the one-time log line said.
  const configErrors = new Map(); // serverName -> message
  const resolvedClasses = new Map(); // serverName -> 'shared'|'per-session'|'remote'|'invalid'

  function serverConfig(serverName) {
    return servers[serverName] || {};
  }

  // Absent `class` defaults to 'shared'; a present-but-unknown
  // value resolves to 'invalid' (config error, server skipped) rather than
  // silently degrading to 'shared'.
  function serverClass(serverName) {
    if (resolvedClasses.has(serverName)) return resolvedClasses.get(serverName);
    const raw = serverConfig(serverName).class;
    const klass = raw === undefined ? 'shared' : (S.VALID_CLASSES.has(raw) ? raw : 'invalid');
    resolvedClasses.set(serverName, klass);
    return klass;
  }

  function isSpawnable(serverName) {
    const klass = serverClass(serverName);
    return klass === 'shared' || klass === 'per-session';
  }

  const warnedPlaywrightServers = new Set();

  // Runs once, at construction: unknown classes are logged as config errors
  // and a per-session server whose name looks like playwright but
  // whose args don't isolate its profile gets a one-time safety warning
  // — a warning only, never a mutation of the operator's args.
  function validateServerConfigs() {
    for (const [serverName, cfg] of Object.entries(servers)) {
      const klass = serverClass(serverName);
      if (klass === 'invalid') {
        const message = `unknown server class '${cfg.class}' for '${serverName}' — server skipped (config error)`;
        configErrors.set(serverName, message);
        console.error(`[mcp-gateway] config error: ${message}`);
        continue;
      }
      // A SUPPLIED cwd must be a literal absolute path;
      // a supplied invalid/unsupported cwd is a typed config error (server
      // skipped) rather than a silently spawned child in the wrong directory.
      // An OMITTED cwd keeps the existing legacy/PATH behavior unchanged —
      // manually curated gateway servers are never rejected for missing cwd.
      if (cfg.cwd !== undefined && (typeof cfg.cwd !== 'string' || !cfg.cwd.startsWith('/'))) {
        const message = `invalid cwd for '${serverName}' — server skipped`;
        configErrors.set(serverName, message);
        console.error(`[mcp-gateway] config error: ${message}`);
        continue;
      }
      if (klass === 'per-session' && /playwright/i.test(serverName) && !warnedPlaywrightServers.has(serverName)) {
        const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
        const isolated = args.includes('--isolated') || args.some((a) => a.startsWith('--user-data-dir'));
        if (!isolated) {
          warnedPlaywrightServers.add(serverName);
          console.warn(
            `[mcp-gateway] config warning: per-session server '${serverName}' looks like playwright but its `
            + "args lack '--isolated' or '--user-data-dir' — concurrent sessions may fight over the same "
            + 'upstream browser profile. This is a warning only; args are not mutated here.',
          );
        }
      }
    }
  }
  validateServerConfigs();

  function serverKeys(serverName) {
    const out = [];
    for (const state of keyStates.values()) {
      if (state.serverName === serverName) out.push(state);
    }
    return out;
  }

  function getKeyState(serverName, sessionId) {
    const klass = serverClass(serverName);
    const key = clampIdle.keyFor(serverName, sessionId, klass);
    let state = keyStates.get(key);
    if (!state) {
      state = {
        key,
        serverName,
        sessionId: klass === 'per-session' ? sessionId : null,
        class: klass,
        state: 'cold',
        client: null,
        transport: null,
        pid: null,
        inFlight: 0,
        idleTimer: null,
        pendingIdleReap: false,
        pendingSessionCloseReap: false,
        closing: false,
        backoff: { failures: 0, nextAt: 0 },
        rssBytes: null,
        rssPoller: null,
        crashes: 0,
        lastError: null,
        lastCallAt: null,
        toolCalls: 0,
        recyclePending: false,
        spawnPromise: null,
        rejecters: new Set(),
      };
      keyStates.set(key, state);
    }
    return state;
  }

  // ---- inventory (never spawns) -------------------------------------

  async function refreshInventory(serverName, client) {
    const result = await client.listTools();
    const tools = (result.tools || []).map((tool) => ({
      name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
    }));
    const prev = inventoryCache[serverName] && inventoryCache[serverName].tools;
    // Only a genuine change from a PREVIOUSLY cached list counts (the change fires
    // on downstream list_changed, not on first-ever population — the latter
    // is priming, and firing onToolListChanged for it would spuriously
    // re-notify every connected session the instant any lazy child warms).
    const changed = prev !== undefined && JSON.stringify(prev) !== JSON.stringify(tools);
    inventoryCache[serverName] = { serverName, tools, cachedAt: Date.now() };
    clampIdle.saveInventoryCache(inventoryCachePath, inventoryCache);
    if (changed && typeof listChangedCb === 'function') listChangedCb(serverName);
    return tools;
  }

  async function inventory(serverName) {
    // 'remote' (no child ever) and 'invalid' (config error, skipped)
    // classes never spawn and never report an inventory here — 'remote'
    // tools are discovered directly against the remote URL by the client
    // and 'invalid' servers are simply off.
    if (!isSpawnable(serverName) && serverName in servers) return [];
    const entry = inventoryCache[serverName];
    if (entry && Array.isArray(entry.tools)) return entry.tools;
    // Unconfigured server name (not in `servers` at all, e.g. the noop
    // backend's fallback) — nothing to warm; stay silent, unchanged from
    // earlier behavior.
    if (!(serverName in servers)) return [];

    // A genuinely cold 'shared' server warms itself once instead
    // of lying with []. 'per-session' has no single "the server" child to
    // warm without a sessionId (see the file-header comment above) and keeps
    // the old silent-[] behavior.
    if (serverClass(serverName) !== 'shared') return [];

    if (!warnedColdServers.has(serverName)) {
      warnedColdServers.add(serverName);
      console.warn(
        `[mcp-gateway] cold-no-inventory: '${serverName}' has no cached tool inventory — warming it now `
        + '(no silent []) instead of a first real call priming it.',
      );
    }
    const state = getKeyState(serverName, null);
    try {
      await clampIdle.withTimeout(
        ensureWarm(state),
        connectTimeoutMs,
        `mcp-gateway: warming '${serverName}' for a cold tools/list timed out after ${connectTimeoutMs}ms`,
      );
    } catch (error) {
      const err = new Error(
        `mcp-gateway: '${serverName}' has no cached tool inventory and could not be warmed to get one `
        + `(${(error && error.message) || error})`,
      );
      err.code = 'MCP_GATEWAY_COLD_NO_INVENTORY';
      throw err;
    }
    // spawnAndConnect() (inside ensureWarm) already calls refreshInventory()
    // on a successful connect, so the cache is populated by the time we get
    // here — but fall back to a loud throw rather than a silent [] on the
    // (should-never-happen) case where it somehow isn't.
    const warmed = inventoryCache[serverName];
    if (warmed && Array.isArray(warmed.tools)) return warmed.tools;
    const err = new Error(`mcp-gateway: '${serverName}' warmed successfully but still has no cached tool inventory`);
    err.code = 'MCP_GATEWAY_COLD_NO_INVENTORY';
    throw err;
  }

  // ---- ensureWarm / spawn / crash+backoff --------------------------------

  function handleDownstreamClose(state) {
    const wasPlanned = state.closing;
    state.closing = false;
    state.state = 'cold';
    state.client = null;
    state.transport = null;
    state.pid = null;
    clearRssPoller(state);
    if (!wasPlanned) {
      // An unplanned close is a crash. Mark cold, reject in-flight
      // callers, but do NOT touch backoff (that's reserved for spawn
      // failures) and do NOT eagerly respawn — the next callTool() does.
      state.crashes += 1;
      state.lastError = state.lastError || 'downstream process closed unexpectedly';
      const error = new Error(`mcp-gateway: '${state.serverName}' downstream crashed mid-call`);
      error.code = 'MCP_GATEWAY_DOWNSTREAM_CRASHED';
      for (const reject of state.rejecters) reject(error);
      state.rejecters.clear();
    }
  }

  async function spawnAndConnect(state) {
    const cfg = serverConfig(state.serverName);
    if (!cfg.command) {
      throw new Error(`mcp-gateway: no command configured for server '${state.serverName}'`);
    }
    if (configErrors.has(state.serverName)) {
      // Typed config refusal: never spawn a child for a server whose supplied
      // cwd (or class) is outside the supported subset.
      throw new Error(`mcp-gateway: '${state.serverName}' refused by config validation`);
    }
    const label = state.class === 'per-session' ? `${state.serverName}:${state.sessionId}` : state.serverName;
    const transport = new S.StdioClientTransport({
      command: cfg.command,
      args: cfg.args || [],
      env: { ...S.getDefaultEnvironment(), ...(cfg.env || {}) }, // config env OVER the SDK allowlist
      // Forward an explicitly configured cwd into the SDK stdio
      // transport, alongside the unchanged args/env and the SDK safe default
      // environment boundary.
      ...(typeof cfg.cwd === 'string' && cfg.cwd ? { cwd: cfg.cwd } : {}),
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line) console.error(`[mcp-gateway:${label}] ${line}`);
      }
    });
    transport.onclose = () => handleDownstreamClose(state);
    transport.onerror = (error) => { state.lastError = (error && error.message) || String(error); };

    const client = new S.Client({ name: `mcp-gateway-downstream:${label}`, version: '1.0.0' }, { capabilities: {} });
    await clampIdle.withTimeout(
      client.connect(transport),
      connectTimeoutMs,
      `mcp-gateway: connecting to '${state.serverName}' timed out after ${connectTimeoutMs}ms`,
    );
    state.transport = transport;
    state.pid = transport.pid;
    client.setNotificationHandler(S.ToolListChangedNotificationSchema, async () => {
      try {
        await refreshInventory(state.serverName, client);
      } catch (error) {
        console.error(`[mcp-gateway] Failed to refresh inventory for '${state.serverName}' after list_changed: ${error.message}`);
      }
    });
    await refreshInventory(state.serverName, client);
    return client;
  }

  function ensureWarm(state) {
    if (state.state === 'warm' && state.client) return Promise.resolve(state.client);
    if (state.spawnPromise) return state.spawnPromise;

    const now = Date.now();
    if (state.backoff.nextAt > now) {
      const retryAfterSec = Math.ceil((state.backoff.nextAt - now) / 1000);
      const error = new Error(
        `mcp-gateway: '${state.serverName}' is backing off after ${state.backoff.failures} consecutive `
        + `spawn failure(s); retry-after=${retryAfterSec}s`,
      );
      error.code = 'MCP_GATEWAY_BACKOFF';
      error.retryAfterSec = retryAfterSec;
      return Promise.reject(error);
    }

    state.state = 'spawning';
    state.spawnPromise = spawnAndConnect(state).then((client) => {
      state.client = client;
      state.state = 'warm';
      state.backoff.failures = 0;
      state.backoff.nextAt = 0;
      state.spawnPromise = null;
      armRssPoller(state);
      return client;
    }).catch((error) => {
      state.state = 'cold';
      state.client = null;
      state.transport = null;
      state.pid = null;
      state.spawnPromise = null;
      state.crashes += 1;
      state.lastError = (error && error.message) || String(error);
      state.backoff.failures += 1;
      const delay = Math.min(backoffMaxMs, backoffBaseMs * (2 ** (state.backoff.failures - 1)));
      state.backoff.nextAt = Date.now() + delay;
      throw error;
    });
    return state.spawnPromise;
  }

  // ---- idle reap ----------------------------------------------------------

  function resetIdleTimer(state) {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.pendingIdleReap = false;
    const defaultIdleMs = state.class === 'per-session' ? DEFAULT_IDLE_MS_PER_SESSION : DEFAULT_IDLE_MS;
    const idleMs = clampIdle.clampIdleMs(serverConfig(state.serverName).idleMs, minIdleMs, defaultIdleMs);
    state.idleTimer = setTimeout(() => {
      if (state.inFlight === 0) reap(state, 'idle');
      else state.pendingIdleReap = true; // in-flight blocks reap
    }, idleMs);
    state.idleTimer.unref?.();
  }

  async function reap(state, reason) {
    if (!state.client) { state.recyclePending = false; state.pendingSessionCloseReap = false; return; }
    if (state.inFlight > 0) {
      if (reason === 'idle') state.pendingIdleReap = true;
      // Session-end reaping is guarded exactly like idle reap — never
      // kill a per-session child mid-call, just defer until inFlight hits 0.
      if (reason === 'session-closed') state.pendingSessionCloseReap = true;
      return; // NEVER kill mid-call
    }
    state.closing = true;
    state.recyclePending = false;
    state.pendingSessionCloseReap = false;
    if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; }
    clearRssPoller(state);
    const client = state.client;
    try {
      await client.close(); // SDK: SIGTERM -> SIGKILL; fires transport.onclose -> handleDownstreamClose
    } catch (error) {
      state.lastError = (error && error.message) || String(error);
      // Best-effort: even if close() itself throws, force local state cold so
      // the next call re-warms instead of wedging on a stale 'warm' state.
      handleDownstreamClose(state);
    }
  }

  function maybeReapAfterCall(state) {
    if (state.inFlight !== 0) return;
    if (state.pendingIdleReap) { reap(state, 'idle'); return; }
    if (state.pendingSessionCloseReap) { reap(state, 'session-closed'); return; }
    if (state.recyclePending) reap(state, 'recycle');
  }

  // The hub calls this when it removes a
  // session from its own map (DELETE or transport close). Reaps every
  // per-session key bound to that sessionId, in-flight guarded exactly like
  // idle reap (reap()'s own guard defers to `pendingSessionCloseReap` above).
  // No-op for shared/remote/invalid servers (they have no per-session keys).
  function onSessionClosed(sessionId) {
    if (!sessionId) return;
    for (const state of keyStates.values()) {
      if (state.class === 'per-session' && state.sessionId === sessionId) {
        reap(state, 'session-closed');
      }
    }
  }

  // ---- RSS watchdog ---------------------------------------------------------

  function clearRssPoller(state) {
    if (state.rssPoller) { clearInterval(state.rssPoller); state.rssPoller = null; }
  }

  function armRssPoller(state) {
    const maxRssMb = serverConfig(state.serverName).maxRssMb;
    clearRssPoller(state);
    if (!maxRssMb) return;
    state.rssPoller = setInterval(() => pollRss(state, maxRssMb), rssPollMs);
    state.rssPoller.unref?.();
  }

  function pollRss(state, maxRssMb) {
    if (!state.pid) return;
    try {
      execFileImpl('ps', ['-o', 'rss=', '-p', String(state.pid)], (error, stdout) => {
        if (error) return; // process may already be gone or process inspection may be denied
        const rssKb = parseInt(String(stdout).trim(), 10);
        if (!Number.isFinite(rssKb)) return;
        state.rssBytes = rssKb * 1024;
        if (rssKb / 1024 > maxRssMb) {
          state.recyclePending = true;
          if (state.inFlight === 0) reap(state, 'recycle'); // never mid-call
        }
      });
    } catch (error) {
      // Process-list inspection is advisory. If the host denies it, stop this
      // child's sampler instead of throwing into or repeatedly warning from the
      // downstream tool-call path.
      clearRssPoller(state);
      state.rssInspectionUnavailable = true;
      console.warn(`[mcp-gateway] RSS sampling unavailable for '${state.serverName}' (${String(error?.code || 'unknown')})`);
    }
  }

  // ---- callTool -------------------------------------------------------------

  function raceWithReject(state, promise) {
    return new Promise((resolve, reject) => {
      state.rejecters.add(reject);
      promise.then(
        (value) => { state.rejecters.delete(reject); resolve(value); },
        (error) => { state.rejecters.delete(reject); reject(error); },
      );
    });
  }

  async function callTool(serverName, sessionId, { name, arguments: args }) {
    // 'remote' servers are never proxied (the gateway doesn't sit in
    // front of them at all — enable rewrites the client's config to the
    // remote URL directly); 'invalid'-class servers are skipped config
    // errors. Neither ever spawns a child.
    const klass = serverClass(serverName);
    if (klass === 'remote') {
      const error = new Error(
        `mcp-gateway: '${serverName}' is class 'remote' — the gateway does not proxy it; `
        + 'clients must connect to its remote URL directly (see mcp-gateway.json / enable step)',
      );
      error.code = 'MCP_GATEWAY_REMOTE_CLASS';
      throw error;
    }
    if (klass === 'invalid') {
      const error = new Error(
        `mcp-gateway: '${serverName}' has an unknown class and was skipped at config load `
        + `(${configErrors.get(serverName) || 'invalid class'})`,
      );
      error.code = 'MCP_GATEWAY_INVALID_CLASS';
      throw error;
    }
    const state = getKeyState(serverName, sessionId);
    resetIdleTimer(state);
    state.inFlight += 1;
    state.lastCallAt = Date.now();
    const startedAt = Date.now();
    let ok = false;
    let bytes = 0;
    let callError = null;
    try {
      const client = await ensureWarm(state);
      const result = await raceWithReject(state, client.callTool({ name, arguments: args || {} }));
      state.toolCalls += 1;
      ok = true;
      bytes = clampIdle.approxResultBytes(result);
      return result;
    } catch (error) {
      callError = error;
      throw error;
    } finally {
      state.inFlight -= 1;
      resetIdleTimer(state);
      maybeReapAfterCall(state);
      // One metadata-only log line per call. NEVER logs
      // `args` or the result's content — only shape (serverName, an 8-char
      // session-id prefix, tool name, duration, ok, and an approximate byte
      // count of the JSON-serialized result). On failure, the error CLASS and
      // its message (truncated to 120 chars) are logged in place of any
      // result content — never an echo of the call's arguments.
      clampIdle.logCallLine({ serverName, sessionId, toolName: name, ms: Date.now() - startedAt, ok, bytes, error: callError });
    }
  }

  // ---- status ----------------------------------------------------------------

  function summarizeServer(serverName) {
    const cfg = serverConfig(serverName);
    const klass = serverClass(serverName);
    // 'remote' never has a child (state 'external' — see file header);
    // 'invalid' is a skipped config error. Neither ever has key states.
    if (klass === 'remote') {
      return {
        class: 'remote', state: 'external', pid: null, rssBytes: null, sessions: 0,
        toolCalls: 0, lastCallAt: null, inventoryAgeMs: null, crashes: 0, lastError: null,
        recyclePending: false, command: null,
      };
    }
    if (klass === 'invalid') {
      return {
        class: 'invalid', state: 'skipped', pid: null, rssBytes: null, sessions: 0,
        toolCalls: 0, lastCallAt: null, inventoryAgeMs: null, crashes: 0,
        lastError: configErrors.get(serverName) || 'unknown class',
        recyclePending: false, command: cfg.command || null,
      };
    }
    const keys = serverKeys(serverName);
    const now = Date.now();
    const overallState = keys.some((s) => s.state === 'warm') ? 'warm'
      : keys.some((s) => s.state === 'spawning') ? 'spawning'
      : keys.some((s) => s.backoff.nextAt > now) ? 'backoff'
      : 'cold';
    const warmKey = keys.find((s) => s.state === 'warm');
    const cacheEntry = inventoryCache[serverName];
    return {
      class: klass,
      state: overallState,
      pid: warmKey ? warmKey.pid : null,
      rssBytes: keys.reduce((sum, s) => sum + (s.rssBytes || 0), 0) || null,
      sessions: klass === 'per-session' ? keys.length : 0,
      toolCalls: keys.reduce((sum, s) => sum + s.toolCalls, 0),
      lastCallAt: keys.reduce((max, s) => (s.lastCallAt && (!max || s.lastCallAt > max) ? s.lastCallAt : max), null),
      inventoryAgeMs: cacheEntry ? now - cacheEntry.cachedAt : null,
      crashes: keys.reduce((sum, s) => sum + s.crashes, 0),
      lastError: keys.map((s) => s.lastError).filter(Boolean).slice(-1)[0] || null,
      recyclePending: keys.some((s) => s.recyclePending),
      command: cfg.command || null,
    };
  }

  function getStatus(serverName) {
    if (serverName) return summarizeServer(serverName);
    const names = new Set([...Object.keys(servers), ...[...keyStates.values()].map((s) => s.serverName)]);
    const out = {};
    for (const name of names) out[name] = summarizeServer(name);
    return out;
  }

  // (see workers/mcp-gateway-process.js's config reload): drain
  // every warm/spawning child on the SAME recycle discipline the RSS
  // watchdog already uses — mark recyclePending, reap immediately if idle,
  // otherwise let the in-flight call's own `finally` (maybeReapAfterCall)
  // reap it the instant inFlight hits 0. NEVER kills mid-call. Used
  // when a config reload swaps this manager out for a fresh one built from
  // the new config — this manager's children are no longer routed to, so
  // nothing will ever call callTool() on them again to trigger that finally
  // hook for an idle key, hence the immediate reap() below for idle keys.
  async function drainAll() {
    for (const state of keyStates.values()) {
      if (!state.client && state.state !== 'spawning') continue;
      state.recyclePending = true;
      if (state.inFlight === 0) reap(state, 'recycle');
    }
  }

  async function shutdown() {
    for (const state of keyStates.values()) {
      if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; }
      clearRssPoller(state);
      if (state.client) {
        state.closing = true;
        try { await state.client.close(); } catch { /* expected: best-effort teardown, process may already be gone */ }
      }
    }
  }

  return {
    inventory,
    callTool,
    onToolListChanged(cb) { listChangedCb = cb; },
    onSessionClosed, // hub calls this on session removal (DELETE or transport close)
    getStatus,
    shutdown,
    drainAll,
    // test/introspection seam — not part of the backend interface contract
    _debug: { keyStates, inventoryCache: () => inventoryCache, keyFor: clampIdle.keyFor, configErrors },
  };
}
exports.createDownstreamManager = createDownstreamManager;
