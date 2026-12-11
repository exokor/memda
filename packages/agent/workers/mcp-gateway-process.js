'use strict';

// The gateway skeleton.
// This process owns a real HTTP listener on 127.0.0.1 — supervision only
// happens over IPC (ready/status/shutdown); tool traffic never crosses the
// parent's event loop or the IPC channel. No MCP protocol yet — that's
// still to come. This module wires: config load, bind, /_healthz, /_status, 404s,
// Origin validation, optional bearer auth, no-port-hopping, and
// graceful shutdown (SIGTERM + IPC {type:'shutdown'}).

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { installParentDeathWatch } = require('../lib/parent-death'); const { onShutdownRequest } = require('@memda/shared/platform/process-tree.js'); // The stop request, merged onto this require because the file sits at its frozen line ceiling.
const { createGatewayHub, createNoopBackend } = require('../lib/mcp-gateway-hub');
const { createDownstreamManager } = require('../lib/mcp-gateway-downstream');
const { computeGatewayIdentity, computeConfigHash } = require('../lib/mcp-gateway-generation');
const { sendToParent, installSurvivorGuards } = require('../lib/mcp-gateway-survivor'); // The only process.send site + survivor crash guards
// The /_admin/* surface (token read, auth check, route dispatch) AND the
// orphan-grace/adoption bookkeeping those routes drive (createOrphanWatch),
// moved out of this file to keep it under its file-size freeze — see that
// module's own doc comment.
const { handleAdminRequest, createOrphanWatch } = require('../lib/mcp-gateway-admin-http-client');
const { readStamped, statStampSync, createStampPoller } = require('../lib/applied-file-stamp');

// Gateway-orphan survival. Flag ON (default) means
// the worker no longer self-kills the instant its parent's IPC channel drops
// — it keeps serving for up to `MEMDA_MCP_GATEWAY_ORPHAN_GRACE_MS` (10 min
// default) waiting to be adopted by a fresh client (see the /_admin/adopt route).
// Flag OFF reproduces today's behavior byte-for-byte: installParentDeathWatch
// self-kills on the FIRST parent-gone signal, no admin endpoints exist at
// all (see createGatewayServer's `survive` gate below).
function isSurviveEnabled(env) {
  return String(env.MEMDA_MCP_GATEWAY_SURVIVE ?? '') !== '0';
}

const DEFAULT_ORPHAN_GRACE_MS = 600000; // 10 minutes

function resolveOrphanGraceMs(env) {
  const raw = Number(env.MEMDA_MCP_GATEWAY_ORPHAN_GRACE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ORPHAN_GRACE_MS;
}

// /mcp/<serverName> — a single non-empty path segment, no sub-paths — exactly
// `POST/GET/DELETE /mcp/<serverName>`, nothing else.
const MCP_ROUTE_PATTERN = /^\/mcp\/([^/]+)\/?$/;

const DEFAULT_PORT = 3458;
const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.memda', 'mcp-gateway.json');

function resolveConfigPath() {
  return process.argv[2] || process.env.MEMDA_MCP_GATEWAY_CONFIG || DEFAULT_CONFIG_PATH;
}

// Loud-but-safe: a missing/unreadable/malformed config file must never crash
// the gateway — it just means "no port override from config", same as an
// absent config on a first-ever run before `memda mcp-gateway enable`.
function loadConfig(configPath) {
  return loadConfigWithMeta(configPath).config;
}

// Same loud-but-safe read as loadConfig(), but ALSO reports
// WHETHER the file was missing vs. unreadable/malformed — reloadConfig()
// below needs to distinguish those (configMissing vs configError in
// /_status) instead of collapsing both into an empty {}.
// Every outcome also carries `stamp` — the stamp of the bytes this
// read took off the fd, so the watcher compares against the APPLIED bytes.
function loadConfigWithMeta(configPath) {
  let read;
  try {
    read = readStamped(configPath);
    if (read.missing) return { config: {}, error: null, missing: true, stamp: read.stamp };
    const parsed = JSON.parse(read.raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config file does not contain a JSON object');
    return { config: parsed, error: null, missing: false, stamp: read.stamp };
  } catch (error) {
    console.warn(`[mcp-gateway] Failed to read config at ${configPath}: ${error.message}`);
    return { config: {}, error: error.message, missing: false, stamp: read ? read.stamp : statStampSync(configPath) };
  }
}

// "validation = loadBackend would accept it" — structurally,
// `servers` (if present) must be a plain object, and every entry needs a
// string `command` UNLESS it's class:'remote' (never spawned, see
// loadBackend()'s doc comment below). This is deliberately narrower than
// full schema validation: it only rejects shapes that would make
// createDownstreamManager's spawnAndConnect() throw at call time anyway,
// surfacing that as a rejected reload up front instead of a working process
// with tool calls that fail loudly later.
function validateConfigForReload(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return 'config is not a JSON object';
  }
  if (config.servers !== undefined) {
    if (!config.servers || typeof config.servers !== 'object' || Array.isArray(config.servers)) {
      return "'servers' must be an object";
    }
    for (const [name, entry] of Object.entries(config.servers)) {
      if (!entry || typeof entry !== 'object') return `server '${name}' config must be an object`;
      if (entry.class !== 'remote' && typeof entry.command !== 'string') {
        return `server '${name}' is missing a string 'command'`;
      }
    }
  }
  return null;
}

function resolvePort(config) {
  // An EXPLICIT 0 (env or config) means "OS picks an ephemeral port" — the
  // listen path already supports it (see createGatewayServer's runtime.port
  // note) and tests rely on it to avoid colliding with a live gateway on
  // DEFAULT_PORT. Only an ABSENT/invalid value falls back to DEFAULT_PORT.
  const envRaw = process.env.MEMDA_MCP_GATEWAY_PORT;
  if (envRaw !== undefined && String(envRaw).trim() !== '') {
    const envPort = Number(envRaw);
    if (Number.isFinite(envPort) && envPort >= 0) return envPort;
  }
  if (config.port !== undefined && config.port !== null) {
    const configPort = Number(config.port);
    if (Number.isFinite(configPort) && configPort >= 0) return configPort;
  }
  return DEFAULT_PORT;
}

// Only absent Origin or http(s)://localhost[:port] / 127.0.0.1[:port] is
// trusted — any other Origin (including other loopback names) is rejected.
// Hostname match is deliberately port-agnostic: the requesting page's own
// port has no bearing on whether it's a same-machine caller.
function isAllowedOrigin(originHeader) {
  if (!originHeader) return true;
  let parsed;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

// Merges the hub's per-server session/adoption counters with the
// downstream backend's own per-server status (class/state/pid/rss/etc
// Status behavior), nested under a `downstream` sibling field so neither set
// of counters can be confused for or overwrite the other.
function mergeServerStatus(hubStatus, downstreamStatus) {
  const names = new Set([...Object.keys(hubStatus || {}), ...Object.keys(downstreamStatus || {})]);
  const out = {};
  for (const name of names) {
    out[name] = { ...(hubStatus && hubStatus[name]), downstream: (downstreamStatus && downstreamStatus[name]) || null };
  }
  return out;
}

// Admin auth is a SEPARATE bearer token from the general
// `MEMDA_MCP_GATEWAY_TOKEN` (readAdminToken/checkAdminAuth live in
// lib/mcp-gateway-admin-http-client.js — moved out of this file to
// stay under its file-size freeze).

function createGatewayServer({
  port, token, startedAtMs, servers, hub, backend,
  survive, adminTokenPath, adminHandlers,
}) {
  // `port` is the REQUESTED port (may be 0 for "OS picks an ephemeral
  // port", used by tests). runtime.port is updated to the actual bound port
  // once listen() succeeds, so /_status and the ready IPC message always
  // report the real port, not the request. `runtime.hub`/
  // `runtime.backend` are MUTABLE — a config reload (see main()'s
  // reloadConfig()) swaps them in place after a validate-then-swap, and every
  // request handler below reads the CURRENT value off `runtime` rather than
  // closing over the constructor's `hub`/`backend` params, so an in-flight
  // request always resolves against whichever backend was live when it
  // arrived (no reload-in-progress race).
  const runtime = {
    port,
    hub,
    backend,
    configPath: null,
    configLoadedAt: null,
    configError: null,
    configMissing: false,
    reloadCount: 0,
    // Orphan-survival + adoption bookkeeping. `generation`
    // is no longer a construction argument — main() assigns generation/
    // closureHash/closureFiles from computeGatewayIdentity() in the listen
    // callback, once every module this process will load is loaded; all three
    // stay null until then. `orphanedAtMs`/`adoptedAtMs`/`adoptedCount` are
    // mutated by main()'s orphan watch and /_admin/adopt handler below.
    generation: null,
    closureHash: null,
    closureFiles: null,
    orphanedAtMs: null,
    adoptedAtMs: null,
    adoptedCount: 0,
    // The pid of the last client that adopted this worker (the /_admin/adopt
    // caller's own process.pid), so a re-adopt HEARTBEAT from the SAME daemon is
    // not miscounted as a new parent — see createOrphanWatch() in
    // lib/mcp-gateway-admin-http-client.js.
    lastAdopterPid: null,
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${runtime.port || port}`);
    const currentHub = runtime.hub;
    const currentBackend = runtime.backend;

    if (!isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: 'Origin not allowed' });
      return;
    }

    // /_admin/* exists ONLY when `survive` is true (flag ON) —
    // flag OFF must be byte-identical to the old behavior, including "no
    // admin endpoint at all" (falls through to the 404 branch below).
    // The block itself moved to lib/mcp-gateway-admin-http-client.js to offset
    // this file's growth; it always answers, so the caller just returns.
    if (survive && url.pathname.startsWith('/_admin/')) {
      handleAdminRequest({ req, res, pathname: url.pathname, runtime, adminTokenPath, adminHandlers, sendJson });
      return;
    }

    if (token && url.pathname !== '/_healthz') {
      const authHeader = req.headers.authorization || '';
      if (authHeader !== `Bearer ${token}`) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
    }

    if (url.pathname === '/_healthz' && req.method === 'GET') {
      const body = 'ok';
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (url.pathname === '/_status' && req.method === 'GET') {
      const hubStatus = currentHub ? currentHub.getStatus() : {};
      // backend.getStatus() (DownstreamManager) reports {class, state,
      // pid, rssBytes, sessions, toolCalls, lastCallAt, inventoryAgeMs,
      // crashes, lastError, recyclePending} per configured server, nested
      // under `downstream` — see mergeServerStatus() above. The noop backend
      // (no `servers` configured) has no getStatus(), so this is a
      // no-op for those tests.
      const downstreamStatus = currentBackend && typeof currentBackend.getStatus === 'function' ? currentBackend.getStatus() : {};
      sendJson(res, 200, {
        pid: process.pid,
        uptimeMs: Date.now() - startedAtMs,
        port: runtime.port,
        servers: currentHub ? mergeServerStatus(hubStatus, downstreamStatus) : (servers || {}),
        // Config reload observability.
        configPath: runtime.configPath,
        configLoadedAt: runtime.configLoadedAt,
        configError: runtime.configError || null,
        configMissing: !!runtime.configMissing,
        reloadCount: runtime.reloadCount || 0,
        // Generation is fixed at boot; configHash is recomputed
        // live per request (config can be reloaded without a restart)
        // so a client comparing generation-then-configHash never sees a
        // stale hash. orphaned/adoptedCount reflect the orphan-grace state.
        // The closure hash + its file list are published beside
        // generation so the client can rehash the SAME list from disk.
        generation: runtime.generation || null,
        closureHash: runtime.closureHash || null,
        closureFiles: runtime.closureFiles || [],
        configHash: computeConfigHash(runtime.configPath),
        orphaned: !!runtime.orphanedAtMs,
        adoptedCount: runtime.adoptedCount || 0,
        lastAdopterPid: runtime.lastAdopterPid || null,
      });
      return;
    }

    const mcpMatch = url.pathname.match(MCP_ROUTE_PATTERN);
    if (mcpMatch && currentHub) {
      const serverName = decodeURIComponent(mcpMatch[1]);
      Promise.resolve(currentHub.handleRequest(serverName, req, res)).catch((error) => {
        console.error(`[mcp-gateway] Error handling /mcp/${serverName}: ${error && error.stack || error}`);
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Internal server error' });
        } else {
          try { res.end(); } catch { /* expected: response stream may already be closed/aborted */ }
        }
      });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });
  server._mcpGatewayRuntime = runtime;
  return server;
}

// The real DownstreamManager backend is wired in whenever the
// gateway config declares a `servers` map. `backendModule` (a test-only
// seam) still takes priority so the existing hub/process protocol
// tests keep using their lightweight stub backend unchanged. With neither
// present, the gateway falls back to the noop backend (every server reports
// zero tools; tools/call errors loudly rather than crashing the gateway).
//
// Each entry in `config.servers` MAY declare a `class`:
//   'shared' (default, absent === shared) | 'per-session' | 'remote'.
// 'shared' and 'per-session' are ordinary gateway-managed stdio children
// (DownstreamManager spawns/reaps/isolates them). 'remote' is NOT
// something this process proxies at all — the gateway never spawns a child
// or forwards traffic for a remote-class server; it exists in config purely
// so `memda mcp-gateway enable` knows to rewrite that server's entry
// in client configs to point straight at its remote URL instead of at this
// gateway. A `class` value outside {shared, per-session, remote} is a config
// error: DownstreamManager logs it once, skips the server (inventory always
// [], calls always fail loudly), and never crashes the gateway process over
// it — same "loud-but-safe" contract as loadConfig() above.
function loadBackend(config, configPath) {
  if (config.backendModule) {
    const resolved = path.isAbsolute(config.backendModule)
      ? config.backendModule
      : path.resolve(path.dirname(configPath), config.backendModule);
    // eslint-disable-next-line import/no-dynamic-require, global-require
    const factory = require(resolved);
    return typeof factory === 'function' ? factory() : factory;
  }
  if (config.servers && Object.keys(config.servers).length) {
    // `downstreamTuning` is a test-only escape hatch (short idle/backoff/RSS-
    // poll windows) — absent in real ~/.memda/mcp-gateway.json, where the
    // documented defaults always apply.
    const tuning = config.downstreamTuning || {};
    return createDownstreamManager({
      servers: config.servers,
      inventoryCachePath: config.inventoryCachePath,
      ...tuning,
    });
  }
  return createNoopBackend();
}

// Re-establishing fs.watch after the config file is
// replaced. `fs.watch` on a single file path is not guaranteed to keep
// firing after the file is unlinked/renamed-over (atomicWriteFileSync's
// write-tmp-then-rename does exactly this on every write) — some platforms'
// watch handle stays bound to the old inode. Mirrors
// packages/agent/lib/config-watcher.js's debounce+reattach shape, narrowed to what
// this single-file watch needs: debounce bursts of 'change'/'rename' events
// into one `onChange()` call, and proactively re-attach a fresh watcher a
// beat after any 'rename' event (not just on an 'error') since a rename is
// the normal signature of an atomic write, not a failure.
function installConfigWatcher(configPath, onChange, pollMs = 5000, appliedStamp = () => 'missing') {
  let watcher = null;
  let debounceTimer = null;
  let reattachTimer = null;
  let stopped = false;

  function scheduleChange() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { debounceTimer = null; onChange(); }, 400);
    debounceTimer.unref?.();
  }

  function scheduleReattach() {
    if (watcher) { try { watcher.close(); } catch { /* expected: already closed/invalid after the rename that triggered this */ } watcher = null; }
    if (stopped || reattachTimer) return;
    reattachTimer = setTimeout(() => {
      reattachTimer = null;
      attach();
    }, 600);
    reattachTimer.unref?.();
  }

  function attach() {
    if (stopped) return;
    try {
      watcher = fs.watch(configPath, (eventType) => {
        scheduleChange();
        // An atomic write (write tmp -> rename over target) surfaces as a
        // 'rename' event on the path being watched — re-attach onto whatever
        // now occupies that path so future writes keep being observed.
        if (eventType === 'rename') scheduleReattach();
      });
      watcher.on('error', () => scheduleReattach());
    } catch {
      // Config file may not exist yet (or momentarily during a rename) —
      // retry shortly rather than giving up on hot-reload entirely.
      scheduleReattach();
    }
  }

  // fs.watch can silently go deaf — stat-poll backstop, registered ONCE (never on reattach).
  // It compares against the caller's APPLIED stamp, not its own first stat.
  const poller = createStampPoller({ filePath: configPath, intervalMs: pollMs, appliedStamp, onDrift: () => scheduleChange() });
  attach();
  return {
    stop() {
      stopped = true;
      poller.stop();
      if (watcher) { try { watcher.close(); } catch { /* expected: watcher may already be torn down */ } watcher = null; }
      if (debounceTimer) clearTimeout(debounceTimer);
      if (reattachTimer) clearTimeout(reattachTimer);
    },
  };
}

// The local orphan-grace + adoption bookkeeping (createOrphanWatch)
// lives in lib/mcp-gateway-admin-http-client.js, alongside the /_admin/* surface
// whose adopt route drives it — see that module's own doc comment.

function main() {
  console.log(`[mcp-gateway] worker starting pid=${process.pid} survive=${isSurviveEnabled(process.env)}`); // Logging only
  const configPath = resolveConfigPath();
  const initialLoad = loadConfigWithMeta(configPath);
  if (initialLoad.error) {
    console.warn(`[mcp-gateway] Failed to read config at ${configPath}: ${initialLoad.error}`);
  }
  const config = initialLoad.config;
  // What this process applied — the watcher armed below compares the path
  // against THIS, not its own first stat, which is what closes the read -> arm window.
  const appliedConfigStamp = { value: initialLoad.stamp };
  const port = resolvePort(config);
  const token = process.env.MEMDA_MCP_GATEWAY_TOKEN || '';
  const startedAtMs = Date.now();

  // Flag read locally by the worker — the client passes the SAME
  // effective env through the fork (see mcp-gateway-client.js's childEnv),
  // so both sides agree without any extra IPC handshake.
  const surviveEnabled = isSurviveEnabled(process.env);
  const orphanGraceMs = resolveOrphanGraceMs(process.env);
  // The identity is NOT computed here any more — at this
  // point this process has not loaded every module it will run, and the whole
  // point of the closure hash is that it covers all of them. It is computed
  // in the listen callback below, where require.cache is complete.

  // Admin token is per-spawn, written ONLY when flag ON (flag OFF
  // must have no admin endpoint at all — see createGatewayServer's `survive`
  // gate). `MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE` overrides the path for tests.
  let adminTokenPath = null;
  if (surviveEnabled) {
    // Port-scoped default: the token file must be
    // PER GATEWAY, not global — a dev-instance gateway (e.g. :3477) and the
    // primary's (:3458) sharing one path clobber each other's tokens, which
    // 403s the owner's adopt heartbeat and makes it kill a healthy adoptee.
    adminTokenPath = process.env.MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE
      || path.join(os.homedir(), '.memda', 'live-data', `mcp-gateway-admin-${port}.token`);
    try {
      fs.mkdirSync(path.dirname(adminTokenPath), { recursive: true });
      fs.writeFileSync(adminTokenPath, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
      fs.chmodSync(adminTokenPath, 0o600); // belt-and-suspenders: umask can widen the mode passed to writeFileSync above
    } catch (error) {
      console.error(`[mcp-gateway] failed to write admin token file at ${adminTokenPath}: ${error && error.message}`);
      adminTokenPath = null;
    }
  }

  const backend = loadBackend(config, configPath);
  const hub = createGatewayHub({ backend });
  // `orphanWatch` is assigned below, once `runtime` exists — both
  // these closures and shutdown() only READ it when they actually RUN (an HTTP
  // request, a signal, the orphan-grace timer), long after main()'s synchronous
  // body has finished, so the late assignment is safe.
  let orphanWatch = null;
  const adminHandlers = {
    onAdopt: (adopterPid) => orphanWatch.markAdopted(adopterPid),
    onShutdown: () => shutdown(0),
  };
  const server = createGatewayServer({
    port, token, startedAtMs, hub, backend,
    survive: surviveEnabled, adminTokenPath, adminHandlers,
  });
  const runtime = server._mcpGatewayRuntime;
  runtime.configPath = configPath;
  runtime.configLoadedAt = Date.now();
  runtime.configError = initialLoad.error || null;
  runtime.configMissing = initialLoad.missing;
  runtime.reloadCount = 0;

  let shuttingDown = false;
  function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    // Best-effort: give downstream children a chance to close cleanly
    // (SIGTERM->SIGKILL via the SDK) before the gateway itself exits. Never
    // block shutdown on it — the force timer below still fires regardless.
    // Uses runtime.backend (the CURRENT backend, possibly swapped in by a
    // reload) rather than the constructor-time `backend` var.
    configWatcher?.stop();
    orphanWatch?.clearOrphanTimers();
    Promise.resolve(runtime.backend && runtime.backend.shutdown?.()).catch((error) => {
      console.error(`[mcp-gateway] backend.shutdown() failed during teardown: ${error && error.message}`);
    });
    server.close(() => process.exit(exitCode));
    // Belt-and-suspenders: don't hang forever if a socket refuses to drain.
    const forceTimer = setTimeout(() => process.exit(exitCode), 3000);
    forceTimer.unref?.();
  }

  // The local orphan-grace watch lives in createOrphanWatch()
  // (lib/mcp-gateway-admin-http-client.js, extracted so a test can drive it
  // in-process); main() wires it with the real process/timers. It is INSTALLED
  // only when flag ON — flag OFF keeps installParentDeathWatch() unchanged (see
  // the bottom of main()).
  orphanWatch = createOrphanWatch({ runtime, orphanGraceMs, onGraceExpired: () => shutdown(0) });

  // Pushes the same config-health snapshot /_status serves so
  // the parent client's cached readiness reflects post-boot reloads without
  // polling.
  function sendStatus() {
    sendToParent({
      type: 'status',
      configMissing: !!runtime.configMissing,
      configError: runtime.configError || null,
      reloadCount: runtime.reloadCount || 0,
    });
  }

  // Validate-then-swap config reload — nginx-style. A bad
  // or missing config NEVER tears down a working backend; it just flags
  // configError/configMissing in /_status and keeps serving on the old one.
  function reloadConfig() {
    const load = loadConfigWithMeta(configPath);
    // EVERY outcome re-stamps the applied bytes — missing, error, invalid or
    // success — so a config that stays bad is not re-read in a loop.
    appliedConfigStamp.value = load.stamp;
    if (load.missing) {
      runtime.configMissing = true;
      console.warn(`[mcp-gateway] reload: config missing at ${configPath} — keeping the current backend`);
      sendStatus();
      return;
    }
    runtime.configMissing = false;
    if (load.error) {
      runtime.configError = load.error;
      console.warn(`[mcp-gateway] reload: failed to read config at ${configPath}: ${load.error} — keeping the current backend`);
      sendStatus();
      return;
    }
    const validationError = validateConfigForReload(load.config);
    if (validationError) {
      runtime.configError = validationError;
      console.warn(`[mcp-gateway] reload: invalid config at ${configPath}: ${validationError} — keeping the current backend`);
      sendStatus();
      return;
    }

    let newBackend;
    try {
      newBackend = loadBackend(load.config, configPath);
    } catch (error) {
      runtime.configError = (error && error.message) || String(error);
      console.warn(`[mcp-gateway] reload: failed to build backend from ${configPath}: ${runtime.configError} — keeping the current backend`);
      sendStatus();
      return;
    }
    const newHub = createGatewayHub({ backend: newBackend });
    const oldBackend = runtime.backend;

    runtime.hub = newHub;
    runtime.backend = newBackend;
    runtime.configError = null;
    runtime.configMissing = false;
    runtime.configLoadedAt = Date.now();
    runtime.reloadCount = (runtime.reloadCount || 0) + 1;
    console.log(`[mcp-gateway] reload: config swapped from ${configPath} (reload #${runtime.reloadCount})`);
    sendStatus();

    // Never kill an in-flight call. Requests already routed to
    // `oldBackend` keep running against it (nothing here touches their
    // promises); new requests go to the new hub/backend from this point on
    // (createGatewayServer's handlers read runtime.hub/backend fresh per
    // request). oldBackend's own children are drained on its recycle
    // discipline (idle ones now, in-flight ones the instant their call's own
    // `finally` sees inFlight hit 0 — see mcp-gateway-downstream.js's
    // drainAll()).
    if (oldBackend && oldBackend !== newBackend && typeof oldBackend.drainAll === 'function') {
      Promise.resolve(oldBackend.drainAll()).catch((error) => {
        console.error(`[mcp-gateway] reload: draining the previous backend failed: ${error && error.message}`);
      });
    }
  }

  const reloadGateEnabled = String(process.env.MEMDA_GATEWAY_CONFIG_RELOAD || '') !== '0';
  let configWatcher = null;
  if (reloadGateEnabled) {
    process.on('message', (message) => {
      if (message && message.type === 'reload') reloadConfig();
    });
    configWatcher = installConfigWatcher(configPath, reloadConfig, undefined, () => appliedConfigStamp.value);
  }

  server.on('error', (error) => {
    if (error && error.code === 'EADDRINUSE') {
      // No silent port hop. The gateway's URL is written into every
      // client's config, so a different port on retry would silently break
      // every one of them.
      console.error(
        `[mcp-gateway] Port ${port} is already in use. Another process is bound to it — `
        + 'is a second gateway instance already running? Set MEMDA_MCP_GATEWAY_PORT to use '
        + 'a different port, or stop whatever is holding it.',
      );
      process.exit(1);
      return;
    }
    console.error(`[mcp-gateway] Server error: ${error && error.message}`);
    process.exit(1);
  });

  server.listen(port, '127.0.0.1', () => {
    const boundPort = server.address().port;
    server._mcpGatewayRuntime.port = boundPort;
    // Every module this process will run is loaded by now,
    // so the closure hash taken here is the honest identity. Stored on
    // `runtime` BEFORE the ready IPC message below is sent, so a client that
    // reads /_status or the adopt reply immediately after 'ready' can never
    // observe a null generation.
    const identity = computeGatewayIdentity(configPath);
    runtime.generation = identity.generation;
    runtime.closureHash = identity.closureHash;
    runtime.closureFiles = identity.closureFiles;
    console.log(`[mcp-gateway] identity closureFiles=${identity.closureFiles.length} computedMs=${identity.computedMs.toFixed(1)}`);
    console.log(`[mcp-gateway] ready port=${boundPort} pid=${process.pid}`); // Logging only
    // The ready IPC message carries the same config-health
    // signal as /_status so the parent client can surface it in /healthz's
    // gatewayConfig field without an extra HTTP round trip.
    sendToParent({
      type: 'ready',
      port: boundPort,
      configMissing: !!runtime.configMissing,
      configError: runtime.configError || null,
      // Lets a probing client compare generation without an
      // extra /_status round trip right after its own spawn becomes ready.
      // closureHash/closureFiles ride along for the same reason.
      generation: runtime.generation || null,
      closureHash: runtime.closureHash || null,
      closureFiles: runtime.closureFiles || [],
      configHash: computeConfigHash(runtime.configPath),
      orphaned: !!runtime.orphanedAtMs,
      adoptedCount: runtime.adoptedCount || 0,
      lastAdopterPid: runtime.lastAdopterPid || null,
    });
  });

  process.on('message', (message) => {
    if (message && message.type === 'shutdown') shutdown(0);
  });
  // POSIX: exactly SIGTERM + SIGINT, as before; win32: the seam's `platform-shutdown` message.
  onShutdownRequest(() => shutdown(0));

  // Flag ON replaces the self-kill-on-first-signal watch with the
  // local orphan-grace watch above; flag OFF is byte-identical to the old
  // behavior (self-kill on the first parent-gone signal via lib/parent-death).
  if (surviveEnabled) {
    // stdio EPIPE swallow and the crash-log
    // uncaughtException handler live in lib/mcp-gateway-survivor.js (history there).
    installSurvivorGuards();
    orphanWatch.install();
  } else {
    // macOS has no PDEATHSIG; if the Memda daemon is hard-killed (SIGKILL,
    // crash) without disconnecting, this catches the orphaned gateway via the
    // ppid backstop instead of leaving it bound to the port forever.
    installParentDeathWatch({ label: 'mcp-gateway', onShutdown: () => shutdown(0) });
  }
}

if (require.main === module) main();

module.exports = {
  isAllowedOrigin, resolvePort, loadConfig, loadConfigWithMeta, validateConfigForReload,
  createGatewayServer, loadBackend, mergeServerStatus, MCP_ROUTE_PATTERN, installConfigWatcher,
};
