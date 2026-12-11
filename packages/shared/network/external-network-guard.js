'use strict';

const INSTALL_MARKER = Symbol.for('ctm.external-network-guard.installed');

function normalizeHost(value) {
  let host = String(value == null ? '' : value).trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('/') || host.startsWith('./') || host.startsWith('../')) return host;
  if (host.startsWith('[') && host.includes(']')) host = host.slice(1, host.indexOf(']'));
  if (/^[^:]+:\d+$/.test(host)) host = host.slice(0, host.lastIndexOf(':'));
  return host.replace(/\.$/, '');
}

function normalizeAllowlist(value) {
  return String(value || '')
    .split(',')
    .map((entry) => normalizeHost(entry.replace(/^\*\./, '').replace(/^\./, '')))
    .filter(Boolean);
}

function isLocalHost(value) {
  const host = normalizeHost(value);
  return host === ''
    || host === 'localhost'
    // RFC 6761 section 6.3 reserves every `<name>.localhost` for the loopback interface, and
    // that is exactly what a machine row's SSH/tailnet forward URL names (`http://box-a.localhost:3556`,
    // minted by bin/ctm-pool.js, listener on this host's 127.0.0.1). `normalizeHost` has already
    // lowercased and stripped the port, so the suffix test is the whole rule. Without it,
    // CTM_NETWORK_MODE=local-only (the tools/dev.sh default) refuses a peer's own forward.
    || host.endsWith('.localhost')
    || host === '0.0.0.0'
    || host === '::'
    || host === '::1'
    || host.startsWith('127.')
    || host.startsWith('::ffff:127.')
    || host.startsWith('/')
    || host.startsWith('./')
    || host.startsWith('../');
}

// Exact-match grants for private/loopback targets.
//
// web_fetch must not reach a private, loopback or link-local address, and
// "unrestricted" mode does NOT imply private access. Because `allows()` above
// returns true for every local host in every mode, a private destination is
// admitted only when it is named here as an exact `host:port`.
//
// Format: CTM_NETWORK_PRIVATE_GRANTS is a comma-separated list of `host:port`
// entries; an IPv6 host is bracketed (`[::1]:8080`). There are no wildcards, no
// CIDR and no suffix matching — `example.com:80` never grants
// `sub.example.com:80`. The host is compared case-insensitively with a trailing
// dot stripped, and the port is the explicit URL port or the scheme default
// (80/443). Pure: reads only the passed `env`, never mutates state, never throws.
function parsePrivateGrantEntry(entry) {
  const value = String(entry == null ? '' : entry).trim();
  if (!value) return null;
  let host;
  let portText;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close === -1) return null;
    host = value.slice(1, close);
    const rest = value.slice(close + 1);
    if (!rest.startsWith(':')) return null;
    portText = rest.slice(1);
  } else {
    const colon = value.lastIndexOf(':');
    if (colon <= 0) return null;
    host = value.slice(0, colon);
    portText = value.slice(colon + 1);
  }
  host = host.trim();
  if (!host) return null;
  // No wildcards, no CIDR, no bracketed leftovers in the host position.
  if (/[*\[\]/\s]/.test(host)) return null;
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: normalizeHost(host), port };
}

function isPrivateGrant(host, port, env = process.env) {
  const targetHost = normalizeHost(host);
  const targetPort = Number(port);
  if (!targetHost || !Number.isInteger(targetPort)) return false;
  const raw = String(env.CTM_NETWORK_PRIVATE_GRANTS || '');
  if (!raw.trim()) return false;
  return raw.split(',').some((entry) => {
    const parsed = parsePrivateGrantEntry(entry);
    return Boolean(parsed) && parsed.host === targetHost && parsed.port === targetPort;
  });
}

// Exact host:port admission for the CURRENT pool
// members' own origins, consulted ONLY on the path that would otherwise BLOCK in `allowlist` mode.
//
// WHY A GLOBAL SOURCE. A CTM box in `allowlist` mode (forced by `tools/dev.sh --live-network`, also what
// `tools/oss-instance.sh` uses) is default-deny, so it cannot dial its own pool members: `[net-guard]
// blocked host=100.x.y.z mode=allowlist via=fetch` from lib/machine-registry/parts/01-probe-agent.js
// `_getJsonBox` (peer-transport `peerFetch`) and a member's relay origin from lib/hub-bridge-peer.js
// `probeMemberOverPeerLane`. The source is the CTM registry read live (lib/pool-origin-admission.js);
// this module only knows how to ASK it for an exact `host:port` set. Install sites are VARIED —
// `installExternalNetworkGuard()` runs from a direct `require` AND, in a managed process, from a
// NODE_OPTIONS `--require` copy of this same file — so the source lives on
// `globalThis[Symbol.for(...)]` (same reason INSTALL_MARKER does): both copies must see ONE value.
const POOL_ORIGIN_SOURCE = Symbol.for('ctm.external-network-guard.pool-origin-source');

/**
 * Install (or, with a non-function, clear) the read-live pool-origin source: a function returning an
 * iterable of origin strings (`'https://hub:443'`, `'100.64.0.10:3466'`) or `{host, port}` pairs.
 * Read on EVERY consult (no cache), so a membership change applies to the next dial.
 */
function setPoolOriginSource(fn) {
  if (typeof fn === 'function') globalThis[POOL_ORIGIN_SOURCE] = fn;
  else delete globalThis[POOL_ORIGIN_SOURCE];
}

// One source entry -> `{host, port}`, or null when it names no exact pair. Origin strings normalize
// through `normalizeHost`/`urlPort` (so `https://h` -> `h:443`); a bare `host:port` splits on the last
// colon; a bare host with no port names no pair (a dial whose port is unknown is never admitted).
function poolOriginPair(entry) {
  if (typeof entry === 'string') {
    const text = entry.trim();
    if (!text) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      let url;
      try {
        url = new URL(text);
      } catch {
        return null; // expected: an unparsable origin string names no pair
      }
      const host = normalizeHost(url.hostname);
      const port = urlPort(url);
      return host && port != null ? { host, port } : null;
    }
    if (text.startsWith('[')) {
      const close = text.indexOf(']');
      if (close === -1) return null;
      const host = normalizeHost(text.slice(0, close + 1));
      const rest = text.slice(close + 1);
      if (!rest.startsWith(':')) return null;
      const port = normalizePort(rest.slice(1));
      return host && port != null ? { host, port } : null;
    }
    const colon = text.lastIndexOf(':');
    if (colon <= 0) return null;
    const host = normalizeHost(text.slice(0, colon));
    const port = normalizePort(text.slice(colon + 1));
    return host && port != null ? { host, port } : null;
  }
  if (entry && typeof entry === 'object') {
    const host = normalizeHost(entry.host);
    const port = normalizePort(entry.port);
    return host && port != null ? { host, port } : null;
  }
  return null;
}

/**
 * The pure evaluator: is this dial's exact `host:port` one the pool-origin source names? Reads the
 * installed source on every call; no source, a source that throws, or a garbage return all fail CLOSED
 * (false, never a throw). Exact match only — no suffix, no CIDR, no wildcard — and an unknown port
 * (null) is never admitted. Exported so tests can assert the rule without patching a module.
 */
function isPoolOriginAdmitted(host, port) {
  const source = globalThis[POOL_ORIGIN_SOURCE];
  if (typeof source !== 'function') return false;
  const targetHost = normalizeHost(host);
  const targetPort = normalizePort(port);
  if (!targetHost || targetPort == null) return false;
  let entries;
  try {
    entries = source();
  } catch {
    return false; // expected: a throwing source admits nothing (fail closed)
  }
  if (!entries || typeof entries[Symbol.iterator] !== 'function') return false;
  try {
    for (const entry of entries) {
      const pair = poolOriginPair(entry);
      if (pair && pair.host === targetHost && pair.port === targetPort) return true;
    }
  } catch {
    return false; // expected: a source whose iteration throws admits nothing (fail closed)
  }
  return false;
}

function createExternalNetworkPolicy(env = process.env) {
  const configuredMode = String(env.CTM_NETWORK_MODE || '').trim().toLowerCase();
  const mode = configuredMode === 'local-only' || configuredMode === 'allowlist' || configuredMode === 'audit'
    ? configuredMode
    : 'unrestricted';
  const allowlist = normalizeAllowlist(env.CTM_NETWORK_ALLOWLIST);

  return {
    mode,
    allowlist: [...allowlist],
    allows(value) {
      const host = normalizeHost(value);
      if (isLocalHost(host) || mode === 'unrestricted') return true;
      if (mode !== 'allowlist') return false;
      return allowlist.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
    },
  };
}

// A pure, non-throwing per-host evaluator for callers that
// want to log an audit line at their OWN call site (e.g. mcp-client tagging
// via=discover/oauth/call) instead of going through the global fetch/net
// patches above, which carry a single process-wide `ctx` and can't
// distinguish call sites. Reuses isLocalHost/policy.allows — no policy logic
// is duplicated here, and this never mutates state or throws.
function evaluateHostForPolicy(host, policy) {
  const normalized = normalizeHost(host);
  const isLocal = isLocalHost(normalized);
  const allowed = isLocal || policy.allows(normalized);
  return { host: normalized || '(default host)', isLocal, allowed, mode: policy.mode };
}

function connectTarget(args) {
  const first = args[0];
  if (first && typeof first === 'object') {
    if (first.path) return first.path;
    return first.hostname || first.host || 'localhost';
  }
  if (typeof first === 'number' || /^\d+$/.test(String(first || ''))) {
    return typeof args[1] === 'string' ? args[1] : 'localhost';
  }
  return typeof first === 'string' ? first : 'localhost';
}

// Primary CTM/Memda/MCP gateway ports — root CLAUDE.md: "NEVER test code
// changes against the primary instance (port 3456/3457)." 3458 is the shared
// MCP gateway (docs/proposals/ctm-shared-mcp-gateway-design.md). Tests must
// never reach any of these on loopback; see isTestGuardContext() below.
const PRIMARY_PORTS = Object.freeze(new Set([3456, 3457, 3458]));

function isTestGuardContext(context) {
  return /-tests$|-e2e$/.test(String(context || ''));
}

function normalizePort(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function urlPort(url) {
  if (url.port) return normalizePort(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

// Mirrors connectTarget's arg-shape handling, but extracts the PORT instead of
// the host. Returns null when there is no port (e.g. a Unix socket path).
function connectPort(args) {
  const first = args[0];
  if (first && typeof first === 'object') {
    if (first.path) return null;
    return first.port != null ? normalizePort(first.port) : null;
  }
  if (typeof first === 'number' || /^\d+$/.test(String(first || ''))) {
    return normalizePort(first);
  }
  return null;
}

// Mirrors requestTarget's arg-shape handling, but extracts the PORT instead of
// the host — explicit port wins, else the URL scheme's default (80/443).
// Returns null for Unix domain sockets (socketPath).
function requestPort(args) {
  const first = args[0];
  const overrides = args[1] && typeof args[1] === 'object' ? args[1] : null;
  if (overrides) {
    if (overrides.socketPath) return null;
    if (overrides.port != null) return normalizePort(overrides.port);
  }
  if (first instanceof URL) return urlPort(first);
  if (typeof first === 'string') {
    if (!/^https?:\/\//i.test(first)) return null;
    try { return urlPort(new URL(first)); } catch { return null; }
  }
  if (first && typeof first === 'object') {
    if (first.socketPath) return null;
    if (first.port != null) return normalizePort(first.port);
    if (first.url) {
      try { return urlPort(new URL(String(first.url))); } catch { return null; }
    }
  }
  return null;
}

function requestTarget(args) {
  const first = args[0];
  const overrides = args[1] && typeof args[1] === 'object' ? args[1] : null;
  if (overrides?.socketPath) return overrides.socketPath;
  if (overrides?.hostname || overrides?.host) return overrides.hostname || overrides.host;
  if (first instanceof URL) return first.hostname;
  if (typeof first === 'string') {
    if (!/^https?:\/\//i.test(first)) return 'localhost';
    try { return new URL(first).hostname; } catch { return first; }
  }
  if (first && typeof first === 'object') {
    if (first.socketPath) return first.socketPath;
    if (first.hostname || first.host) return first.hostname || first.host;
    if (first.url) {
      try { return new URL(String(first.url)).hostname; } catch { return first.url; }
    }
  }
  return 'localhost';
}

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_ENTRIES = 512;
const RATE_LIMIT_PRUNE_AGE_MS = 5 * 60 * 1000;

function captureStackFrames() {
  const raw = new Error().stack || '';
  return raw
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at ')
      && !line.includes('node_modules')
      && !line.includes('node:internal')
      && !line.includes('external-network-guard.js'))
    .slice(0, 6)
    .join(' | ');
}

// audit-mode "observed" logging gets its own per-(host, ctx) dedupe,
// separate from the blocked-lines rate limiter above (which stays byte-identical
// for local-only/allowlist). No live timer: the summary line for a
// window is emitted lazily, either when a later hit arrives after the window has
// expired, or via the shared process-exit flush registered below. The map is
// capped so a hostile host-cardinality workload can't grow memory unbounded.
//
// The window/
// count/summary/cap/flush mechanics now live in ../log-dedupe.js (a second caller,
// packages/ctm/lib/reconnect-diag-log.js, needs the identical shape). What
// follows is a thin wrapper reproducing the exact prior observable behavior — see
// tests/external-network-guard.test.js, which must pass unchanged.
const { makeDedupeLogger } = require('../log-dedupe');

const AUDIT_DEDUPE_MAX_KEYS = 1000;

function makeAuditDedupeLogger(env, auditDedupeMs) {
  // Built lazily on first use with the per-install `logFn` (`logger || console.error`) —
  // matches the original code's logFn, which was always the same value across an
  // install's lifetime even though it arrived per-call.
  let dedupe = null;

  function logObserved({ host, context, policy, via, logger }) {
    if (String(env.CTM_NETWORK_GUARD_LOG || '') === '0') return;
    const logFn = logger || console.error;
    if (!dedupe) {
      dedupe = makeDedupeLogger({
        logFn,
        windowMs: auditDedupeMs,
        maxKeys: AUDIT_DEDUPE_MAX_KEYS,
        // key is `${hostKey}\u0000${context}` (escaped NUL separator, never a raw
        // control byte in source) — split it back apart to rebuild the byte-identical
        // `[net-guard] audit-summary host=... ctx=... count=... windowMs=...` line.
        formatSummary: (key, count) => {
          const [hostKey, ctx] = key.split('\u0000');
          return `[net-guard] audit-summary host=${hostKey} ctx=${ctx} count=${count} windowMs=${auditDedupeMs}`;
        },
      });
    }
    const hostKey = normalizeHost(host) || '(default host)';
    const key = `${hostKey}\u0000${context}`;
    // Lazily built: only paid for on a non-deduped hit, same as before extraction.
    const buildLine = () => {
      const stack = captureStackFrames();
      return `[net-guard] observed host=${hostKey} mode=${policy.mode} ctx=${context} via=${via} stack=${stack}`;
    };
    dedupe.log(key, buildLine);
  }

  function flush() {
    if (dedupe) dedupe.flush();
  }

  return { logObserved, flush };
}

// Single process-wide 'exit' hook that flushes every audit-dedupe logger ever
// created, regardless of how many installExternalNetworkGuard() calls happened
// (tests call it many times) — avoids piling up one 'exit' listener per install.
const pendingAuditFlushes = [];
let auditExitFlushRegistered = false;
function registerAuditFlush(flushFn) {
  pendingAuditFlushes.push(flushFn);
  if (!auditExitFlushRegistered) {
    auditExitFlushRegistered = true;
    process.on('exit', () => {
      for (const flush of pendingAuditFlushes) {
        try {
          flush();
        } catch {
          /* expected: best-effort flush during process exit, nothing to recover into */
        }
      }
    });
  }
}

function makeRateLimitedLogger(env) {
  const lastLoggedAtByHost = new Map();
  return function logNetworkEvent({ outcome, host, policy, context, via, logger }) {
    if (String(env.CTM_NETWORK_GUARD_LOG || '') === '0') return;
    const key = normalizeHost(host) || '(default host)';
    const now = Date.now();
    const lastAt = lastLoggedAtByHost.get(key);
    if (lastAt !== undefined && now - lastAt < RATE_LIMIT_WINDOW_MS) return;
    lastLoggedAtByHost.set(key, now);
    if (lastLoggedAtByHost.size > RATE_LIMIT_MAX_ENTRIES) {
      for (const [prunedKey, prunedAt] of lastLoggedAtByHost) {
        if (now - prunedAt > RATE_LIMIT_PRUNE_AGE_MS) lastLoggedAtByHost.delete(prunedKey);
      }
    }
    const stack = captureStackFrames();
    const line = `[net-guard] ${outcome} host=${key} mode=${policy.mode} ctx=${context} via=${via} stack=${stack}`;
    (logger || console.error)(line);
  };
}

// A pool-admitted dial logs at most ONE line per distinct `host:port` per process lifetime —
// `[net-guard] pool-admitted host=<h> port=<p> ctx=<ctx>` (respect CTM_NETWORK_GUARD_LOG=0, bound the
// seen-set at 512 entries, FIFO-evicting so a hostile host-cardinality workload cannot grow it
// unbounded). Built per install; the block log line above stays byte-identical.
const POOL_ADMITTED_MAX_SEEN = 512;
function makePoolAdmittedLogger(env) {
  const seen = new Set();
  return function logPoolAdmitted({ host, port, context, logger }) {
    if (String(env.CTM_NETWORK_GUARD_LOG || '') === '0') return;
    const hostKey = normalizeHost(host) || '(default host)';
    const key = `${hostKey}:${port}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > POOL_ADMITTED_MAX_SEEN) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
    (logger || console.error)(`[net-guard] pool-admitted host=${hostKey} port=${port} ctx=${context}`);
  };
}

function blockedConnectionError(host, policy, context) {
  const target = normalizeHost(host) || '(default host)';
  const error = new Error(
    `External network access to ${target} is disabled (${policy.mode}; ${context}). `
      + 'Use loopback services or explicitly enable bounded live-network mode.'
  );
  error.code = 'CTM_EXTERNAL_NETWORK_DISABLED';
  error.host = target;
  return error;
}

// A unit test once missed a stub and POSTed to the LIVE primary
// Memda on every run because the guard only ever decided by HOST, and
// isLocalHost() allows every loopback host. This is a SEPARATE, unconditional
// rule (fires in every mode, including audit) that applies only when the
// guard is installed for a TEST context: tests must never reach the primary
// CTM/Memda/MCP gateway ports, full stop.
function blockedPrimaryPortError(host, port, context) {
  const target = normalizeHost(host) || '(default host)';
  const error = new Error(
    `Refused connection to ${target}:${port} from test context "${context}": `
      + 'tests must never reach the primary CTM/Memda/MCP gateway; use a /ctm-dev port or a stub.'
  );
  error.code = 'CTM_PRIMARY_PORT_FROM_TEST';
  error.host = target;
  error.port = port;
  return error;
}

function installExternalNetworkGuard({
  env = process.env,
  netModule = require('node:net'),
  tlsModule = require('node:tls'),
  httpModule = require('node:http'),
  httpsModule = require('node:https'),
  globalObject = globalThis,
  logger,
  auditDedupeMs = 600_000,
} = {}) {
  const policy = createExternalNetworkPolicy(env);
  if (policy.mode === 'unrestricted') return { installed: false, policy };
  const context = String(env.CTM_NETWORK_GUARD_CONTEXT || 'ctm-process').trim() || 'ctm-process';
  const isTestContext = isTestGuardContext(context);
  const isAudit = policy.mode === 'audit';
  const logNetworkEvent = makeRateLimitedLogger(env);
  const logPoolAdmitted = makePoolAdmittedLogger(env);
  // Audit "observed" lines get their own per-(host, ctx) dedupe window;
  // blocked lines (local-only/allowlist) keep the existing per-host rate
  // limiter above, untouched — they are the enforcement signal tests assert on.
  const auditLogger = isAudit ? makeAuditDedupeLogger(env, auditDedupeMs) : null;
  if (auditLogger) registerAuditFlush(auditLogger.flush);

  function patch(module, method, via, targetFromArgs = connectTarget, portFromArgs = connectPort) {
    const original = module && module[method];
    if (typeof original !== 'function' || original[INSTALL_MARKER]) return;
    function guardedConnect(...args) {
      const host = targetFromArgs(args);
      if (isTestContext) {
        const port = portFromArgs(args);
        if (port != null && PRIMARY_PORTS.has(port) && isLocalHost(host)) {
          logNetworkEvent({ outcome: 'blocked-primary-port', host, policy, context, via, logger });
          throw blockedPrimaryPortError(host, port, context);
        }
      }
      if (isAudit) {
        if (!isLocalHost(host)) {
          auditLogger.logObserved({ host, context, policy, via, logger });
        }
        return original.apply(this, args);
      }
      if (!policy.allows(host)) {
        // Only in allowlist mode, and only here on the would-otherwise-BLOCK path (zero added
        // cost on the normal path), admit an EXACT pool-member origin.
        const port = portFromArgs(args);
        if (policy.mode === 'allowlist' && isPoolOriginAdmitted(host, port)) {
          logPoolAdmitted({ host, port, context, logger });
          return original.apply(this, args);
        }
        logNetworkEvent({ outcome: 'blocked', host, policy, context, via, logger });
        throw blockedConnectionError(host, policy, context);
      }
      return original.apply(this, args);
    }
    Object.defineProperty(guardedConnect, INSTALL_MARKER, { value: true });
    module[method] = guardedConnect;
  }

  patch(netModule, 'connect', 'net.connect');
  patch(netModule, 'createConnection', 'net.createConnection');
  patch(tlsModule, 'connect', 'tls.connect');
  patch(httpModule, 'request', 'http.request', requestTarget, requestPort);
  patch(httpModule, 'get', 'http.get', requestTarget, requestPort);
  patch(httpsModule, 'request', 'https.request', requestTarget, requestPort);
  patch(httpsModule, 'get', 'https.get', requestTarget, requestPort);
  const originalFetch = globalObject && globalObject.fetch;
  if (typeof originalFetch === 'function' && !originalFetch[INSTALL_MARKER]) {
    async function guardedFetch(...args) {
      const host = requestTarget(args);
      if (isTestContext) {
        const port = requestPort(args);
        if (port != null && PRIMARY_PORTS.has(port) && isLocalHost(host)) {
          logNetworkEvent({ outcome: 'blocked-primary-port', host, policy, context, via: 'fetch', logger });
          throw blockedPrimaryPortError(host, port, context);
        }
      }
      if (isAudit) {
        if (!isLocalHost(host)) {
          auditLogger.logObserved({ host, context, policy, via: 'fetch', logger });
        }
        return originalFetch.apply(this, args);
      }
      if (!policy.allows(host)) {
        // The fetch side of the same exact pool-origin admission (see guardedConnect).
        const port = requestPort(args);
        if (policy.mode === 'allowlist' && isPoolOriginAdmitted(host, port)) {
          logPoolAdmitted({ host, port, context, logger });
          return originalFetch.apply(this, args);
        }
        logNetworkEvent({ outcome: 'blocked', host, policy, context, via: 'fetch', logger });
        throw blockedConnectionError(host, policy, context);
      }
      return originalFetch.apply(this, args);
    }
    Object.defineProperty(guardedFetch, INSTALL_MARKER, { value: true });
    globalObject.fetch = guardedFetch;
  }
  return { installed: true, policy };
}

// Thin idempotent wrapper the entrypoints call as their first require.
// It arms the guard purely from env. CTM_NETWORK_MODE unset/'' now
// defaults to 'audit' (log-only, never blocks/rewrites) instead of returning
// {installed:false} — the sensor runs where the traffic is. Explicit opt-out
// values 'unrestricted'/'0'/'off' (case-insensitive, trimmed) still short-circuit
// to installed:false with zero logging/rate-limit allocation, as does any other
// unrecognized value (unchanged prior behavior). installExternalNetworkGuard
// itself is already idempotent via the INSTALL_MARKER Symbol, so calling this
// twice (e.g. both a direct require and the bottom-of-module self-install
// below) never double-patches.
function armExternalNetworkGuardFromEnv(options = {}) {
  const env = options.env || process.env;
  const rawMode = String(env.CTM_NETWORK_MODE || '').trim().toLowerCase();

  // Explicit opt-out: unrestricted/0/off always win, never armed.
  if (rawMode === 'unrestricted' || rawMode === '0' || rawMode === 'off') {
    return { installed: false, policy: null, mode: 'unrestricted' };
  }

  // New default: unset/empty arms audit mode (was: unrestricted/uninstalled).
  // Any other unrecognized value keeps today's behavior — installed:false,
  // unrestricted — unchanged by this change.
  const configuredMode = rawMode === '' ? 'audit' : rawMode;
  if (configuredMode !== 'local-only' && configuredMode !== 'allowlist' && configuredMode !== 'audit') {
    return { installed: false, policy: null, mode: 'unrestricted' };
  }

  const effectiveEnv = configuredMode === rawMode ? env : { ...env, CTM_NETWORK_MODE: configuredMode };
  const result = installExternalNetworkGuard({ ...options, env: effectiveEnv });
  return { installed: result.installed, policy: result.policy, mode: result.policy.mode };
}

module.exports = {
  createExternalNetworkPolicy,
  installExternalNetworkGuard,
  armExternalNetworkGuardFromEnv,
  evaluateHostForPolicy,
  isPrivateGrant,
  makeRateLimitedLogger,
  setPoolOriginSource,
  isPoolOriginAdmitted,
};

installExternalNetworkGuard();
