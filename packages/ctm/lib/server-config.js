'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeBindHost, isLoopbackHost, isTailscaleIPv4, isTailscaleIPv6 } = require('./transport-security');
const { createErrorSink } = require('./error-sink');
const { strFlag } = require('./env-flags');
// `persistEffectiveMemdaToken` writes the owner-only config file through the platform
// seam (`chmodPortable` + `OWNER_FILE_MODE`) rather than a raw chmod literal, so this file
// adds no counted platform-seam site (lint/platform-seam.baseline.json pattern 6).
const { chmodPortable, OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
let errorSink = createErrorSink({
  name: 'server-config',
  logger: { warn: (...args) => console.error(...args) },
});
function setErrorSink(sink) {
  if (sink && typeof sink.report === 'function') errorSink = sink;
}

const { getDataDir, getDefaultDataDir } = require('./data-dir');
const { agentPortFor } = require('./memda-port');
const CONFIG_DIR = getDataDir();
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const PORT = parseInt(process.env.CTM_PORT || '3456', 10);
// MEMDA_PORT is read through lib/env-flags.js (the ONE sanctioned reader for this
// flag family, tools/flag-lint.js): the OSS export renames the MEMDA_-prefixed name, so
// a raw `process.env` read here would become a second, unbaselined reader there.
// Never CTM's own port (lib/memda-port.js): an equal value would make every agent request a
// self-request loop, so it is refused and PORT + 1 used.
const MEMDA_PORT = agentPortFor(parseInt(strFlag('MEMDA_PORT') || String(PORT + 1), 10), PORT);
const HOST_DECISION = normalizeBindHost(process.env.CTM_HOST || '127.0.0.1');
if (!HOST_DECISION.ok) {
  console.warn(`[server-config] Ignoring unsafe CTM_HOST=${JSON.stringify(process.env.CTM_HOST || '')}: ${HOST_DECISION.message}`);
}
const HOST = HOST_DECISION.ok ? HOST_DECISION.host : '127.0.0.1';
const BIND_POLICY = Object.freeze({
  requested: String(process.env.CTM_HOST || '127.0.0.1').trim() || '127.0.0.1',
  effective: HOST,
  accepted: !!HOST_DECISION.ok,
  rejectedReason: HOST_DECISION.ok ? '' : HOST_DECISION.code,
  rejectedMessage: HOST_DECISION.ok ? '' : HOST_DECISION.message,
  allowedDirectBinds: ['loopback', 'tailscale'],
  recommendedExposure: HOST_DECISION.ok && HOST !== '127.0.0.1' && HOST !== 'localhost'
    ? 'direct-tailscale-bind'
    : 'loopback-plus-tailscale-serve',
});
const HOSTNAME = os.hostname();

function persistLocalCache(localCache, config) {
  try {
    fs.writeFileSync(localCache, JSON.stringify(config, null, 2));
  } catch (error) {
    errorSink.report('token-cache:write', error);
    return false;
  }
  try {
    fs.chmodSync(localCache, 0o600);
    return true;
  } catch (error) {
    errorSink.report('token-cache:chmod', error, { severity: 'error' });
    try {
      fs.unlinkSync(localCache);
    } catch (unlinkError) {
      if (unlinkError?.code !== 'ENOENT') errorSink.report('token-cache:fail-closed-delete', unlinkError);
    }
    return false;
  }
}

/**
 * The `<home>/<brand>/config-cache.json` mirror belongs to the install whose data
 * directory IS that home's default data directory (`<home>/.memda/data`). A server
 * started on ANY other data directory — an integration test, a dev instance, the
 * cutover soak — must not write its own tokens over the live install's copy, nor
 * adopt that copy when its own config.json is unreadable; so this returns the cache
 * path only when the rule holds, and `null` otherwise.
 *
 * The home-side path is derived from `getDefaultDataDir()`'s parent, so this file
 * names no `.memda` of its own: lib/data-dir.js owns the spelling and the OSS brand
 * rename (to `.memda`) reaches the mirror path through it.
 */
function homeConfigCachePath({ dataDir = CONFIG_DIR, homeDir = os.homedir(), env = process.env } = {}) {
  const home = homeDir || (env && env.HOME);
  if (!home) return null;
  const defaultDataDir = getDefaultDataDir(home);
  // A plain path comparison, on purpose: a data dir that is only the SAME directory through a
  // symlink is treated as another install (no mirror, no fallback read). That is the safe side --
  // the worst case is a missing fallback copy, never another install's tokens -- and it keeps this
  // boot path free of synchronous realpath calls. With no override, both sides are built from the
  // same home string, so a home that is itself a symlink still matches.
  if (path.resolve(dataDir) !== defaultDataDir) return null;
  return path.join(path.dirname(defaultDataDir), 'config-cache.json');
}

/**
 * The `<install root>/run/config-cache.json` mirror, for an instance the installer made. An installer
 * instance is rooted in its own directory: `<root>/source` (the checkout), `<root>/data`,
 * `<root>/run`. `MEMDA_INSTALL_ROOT` is set by the installer alone (`packages/installer/lib/service.js`
 * buildServiceEnv: "the ONE signal that this is an installer-made instance (not a primary, even one
 * with a migrated data dir)"), so an instance that has it mirrors inside its own tree -- never the
 * invoking HOME's install, however its data dir was configured; every other process (a primary, a
 * hand-run server, a dev instance, an integration test) has no value here and falls through to
 * homeConfigCachePath().
 *
 * The name is read through lib/env-flags.js, the ONE sanctioned reader for this flag family
 * (tools/flag-lint.js): the OSS export renames the name with the rest of the file, so a raw
 * `process.env` read here would leave the exported tree with a second, unrenamed spelling.
 */
function installRootConfigCachePath() {
  const installRoot = strFlag('MEMDA_INSTALL_ROOT', '');
  return installRoot ? path.join(path.resolve(installRoot), 'run', 'config-cache.json') : null;
}

let warnedMirrorSkipped = false;
function warnMirrorSkipped() {
  if (warnedMirrorSkipped) return;
  warnedMirrorSkipped = true;
  console.error('[server-config] config cache mirror skipped: data dir is not this home\'s default');
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  // Local cache avoids Dropbox EAGAIN storms during disk pressure. Two rules, in this order (see
  // installRootConfigCachePath / homeConfigCachePath): an installer-made instance mirrors into its own
  // `<root>/run/`; every other process mirrors only when its data dir IS this home's default data dir.
  // Under neither rule is there a mirror to write, read or mkdir, and the skip is logged once.
  const localCache = installRootConfigCachePath() || homeConfigCachePath({ dataDir: CONFIG_DIR });
  if (localCache) {
    try { fs.mkdirSync(path.dirname(localCache), { recursive: true }); } catch {}
  } else {
    warnMirrorSkipped();
  }

  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (localCache) persistLocalCache(localCache, config);
      return config;
    }
  } catch (e) {
    console.error(`[loadConfig] Failed to read ${CONFIG_FILE}: ${e.code || e.message}${localCache ? ', trying local cache...' : ''}`);
    if (localCache) {
      try {
        if (fs.existsSync(localCache)) return JSON.parse(fs.readFileSync(localCache, 'utf8'));
      } catch (e2) {
        console.error(`[loadConfig] Local cache also failed: ${e2.message}`);
      }
    }
    throw e;
  }

  const config = {
    token: crypto.randomBytes(32).toString('hex'),
    memdaToken: crypto.randomBytes(32).toString('hex'),
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  fs.chmodSync(CONFIG_FILE, 0o600);
  if (localCache) persistLocalCache(localCache, config);
  return config;
}

/**
 * Returns the shared Memda API token, generating + persisting one if absent
 * from an existing config (handles configs created before memdaToken existed).
 */
function ensureMemdaToken() {
  const config = loadConfig();
  if (config.memdaToken) return config.memdaToken;
  config.memdaToken = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch (e) {
    console.error(`[server-config] Failed to persist memdaToken to ${CONFIG_FILE}: ${e.message}`);
  }
  return config.memdaToken;
}

/**
 * Keep config.json's `memdaToken` equal to the
 * runtime bearer a Memda client is actually handed. Boot lets an explicit env
 * MEMDA_API_TOKEN win over a different persisted config.memdaToken (see
 * server/init/04.js); without this the file kept the stale value, so a consumer CTM did
 * not start — the Memda stdio proxy for an out-of-CTM session — would read a token the
 * live instance does not accept.
 *
 * Rewrites the file only when `token` is a non-empty string that differs from
 * config.memdaToken. A read/write failure is logged once (the path and the error
 * message, never the token itself) and boot continues. Returns { written: boolean }.
 */
function persistEffectiveMemdaToken(token) {
  if (typeof token !== 'string' || token === '') return { written: false };
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    console.error(`[server-config] Failed to read ${CONFIG_FILE} to persist memdaToken: ${e.message}`);
    return { written: false };
  }
  if (config.memdaToken === token) return { written: false };
  config.memdaToken = token;
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
    chmodPortable(CONFIG_FILE, OWNER_FILE_MODE);
  } catch (e) {
    console.error(`[server-config] Failed to persist memdaToken to ${CONFIG_FILE}: ${e.message}`);
    return { written: false };
  }
  return { written: true };
}

// The ONE boot-time read of every env name
// server.js reads >= 2x (mechanical: process.env.X -> config.X). Seeded once
// at require-time from process.env — server.js's require('./lib/server-config')
// is hoisted to the top of the file (before any of these names are read or
// mutated) specifically so this seed observes the same values the raw reads
// used to. `override(name, value, reason)` is how server.js's own write
// sites now mutate a name — it updates the seam's store AND process.env
// (other files/processes/tests still read process.env directly for names
// not yet migrated to the seam) so nothing downstream regresses.
const RAW_ENV_NAMES = [
  'HOME', 'DEV_CTM_PORT', 'MEMDA_AUTH_METHOD',
  'CTM_INSTANCE_ID', 'CTM_DEBUG_SECPUSH', 'CTM_TLS_CERT', 'CTM_ALLOWED_ORIGINS',
  'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CTM_TLS_KEY', 'CTM_TEST_DIAGNOSTICS',
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'MEMDA_DATA_DIR', 'SHELL',
  'GOOGLE_AUTH_MODE', 'GOOGLE_API_KEY', 'CTM_CODEX_MCP_TRANSPORT_GUARD',
  'ANTHROPIC_CUSTOM_HEADERS_B64', 'ZAI_API_KEY', 'MEMDA_CODING_USE_CLI',
  'MEMDA_API_TOKEN', 'MOONSHOT_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY',
  'CTM_SESSION_ANALYSIS_SHUTDOWN_MS', 'CTM_RESUME_LIFECYCLE_V2', 'CTM_REPAIR_AGING',
  'CTM_INSTANCE_TAG', 'CTM_DATA_DIR', 'MEMDA_OWNER_NAME', 'MEMDA_DISABLED',
  'MEMDA_DEV_DIR', 'NODE_ENV', 'GOOGLE_REFRESH_TOKEN', 'CTM_MEMDA_PARK_LIVENESS',
  'CTM_WAKE_EXPERIMENT_ARM', 'CTM_TRANSCRIPT_CATCHUP_BUDGET_MS',
  'CTM_TARGETED_CONVERSATION_IMPORT_WORKER_TIMEOUT_MS',
  'CTM_SESSION_INTEGRITY_WORKER_TIMEOUT_MS', 'CTM_SESSION_INTEGRITY_DETECT_TIMEOUT_MS',
  'CTM_SESSION_HOST_PROCESS', 'CTM_SESSION_FILE_RESOLVE_TIMEOUT_MS',
  'CTM_RESUME_TERMINAL_CLEAR_MS', 'CTM_RESUME_SPAN_TELEMETRY', 'CTM_RESUME_PRIORITY_LANE',
  'CTM_RESUME_LOADING_TRACE', 'CTM_RESUME_LOADING_MAX_MS', 'CTM_RESUME_FIRSTBYTE_MS',
  'CTM_RELINK_AUDIT_READPOOL_TIMEOUT_MS', 'CTM_PROCESS_ROLE', 'CTM_PERSIST_EXACT_SESSION_TOKENS',
  'CTM_PENDING_CONVERSATION_UPDATES_LIMIT', 'CTM_MODEL_SYNC_READPOOL_TIMEOUT_MS',
  'CTM_MIGRATION_IMPORT_MAX_BYTES', 'CTM_JSONL_RECON_READPOOL_TIMEOUT_MS',
  'CTM_IMAGE_CANARY_INTERVAL_MS', 'CTM_IMAGE_CANARY_ENABLED', 'CTM_HOST',
  'CTM_HARVEST_MAX_FILES_PER_RUN', 'CTM_GOLIVE_PROBE_TTL_MS', 'CTM_GOLIVE_CLIENT_LEASE_MS',
  'CTM_FRESH_PROCESS_ADOPT_MS', 'CTM_DURABLE_SNAPSHOT_MAX_AGE_MS', 'CTM_DEV_INSTANCE',
  'CTM_DB_SHADOW_REPLAY', 'CTM_CODEX_RESUME_LOADING_TRACE', 'CTM_CODEX_RESUME_FIRSTBYTE_MS',
  'CTM_AGENT_SESSION_COST', 'CLAUDE_CONFIG_DIR',
];

const _store = new Map();
for (const name of RAW_ENV_NAMES) _store.set(name, process.env[name]);
const _overrides = []; // audit trail: { name, value, reason, ts }

/**
 * The seam's write path ("0 process.env writes
 * outside lib/server-config.js"). Updates the boot-time-seeded store AND
 * process.env itself (files not yet migrated to the seam, other processes'
 * inherited env, and tests all still read process.env directly for these
 * names) — `reason` is required so every override is self-documenting in
 * the audit trail.
 */
function override(name, value, reason) {
  if (!name || typeof name !== 'string') throw new Error('server-config.override: name must be a non-empty string');
  if (!reason || typeof reason !== 'string') throw new Error(`server-config.override(${name}): reason is required`);
  _store.set(name, value);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  _overrides.push({ name, value, reason, ts: Date.now() });
  if (_overrides.length > 500) _overrides.shift();
}

function get(name) {
  return _store.has(name) ? _store.get(name) : process.env[name];
}

function getOverrides() {
  return _overrides.slice();
}

/**
 * ("Log the address CLASS only, e.g. tailnet, never the address"): classify a bind host without ever emitting the address itself.
 *
 * @param {string} host
 * @returns {'loopback'|'tailnet'|'other'} the address CLASS
 */
function bindHostClass(host) {
  const value = String(host || '').trim();
  if (isLoopbackHost(value)) return 'loopback';
  if (isTailscaleIPv4(value) || isTailscaleIPv6(value)) return 'tailnet';
  return 'other';
}

/**
 * Resolve the effective primary bind host under the outbound-only policy. PURE — the
 * caller reads the fact (at boot, through the read-only accessor lib/machine-self.js uses) and
 * passes it in; nothing here reads the DB or the environment.
 *
 * @param {object} input
 * @param {string} input.host the configured (normalized) bind host
 * @param {boolean} [input.outboundOnly] is the outbound-only policy in force?
 * @returns {{host: string, downgraded: boolean, hostClass: 'loopback'|'tailnet'|'other'}}
 *          `hostClass` describes the REQUESTED host (what was downgraded from); the effective host is
 *          `host` (loopback whenever `downgraded`).
 */
function resolveOutboundOnlyBind({ host, outboundOnly = false } = {}) {
  const requested = String(host || '127.0.0.1').trim() || '127.0.0.1';
  const hostClass = bindHostClass(requested);
  if (outboundOnly !== true || hostClass === 'loopback') {
    return { host: requested, downgraded: false, hostClass };
  }
  // An outbound-only machine binds TCP on loopback only. The address class (never the address) is
  // the only thing the log line carries.
  return { host: '127.0.0.1', downgraded: true, hostClass };
}

/**
 * Resolve the bind host AND emit the one `bind_downgraded_outbound_only` line when the
 * configured host was a non-loopback address. The boot calls this once, before the bind; a
 * machine whose fact is off, or whose host is already loopback, logs nothing.
 *
 * @param {object} input
 * @param {string} input.host
 * @param {boolean} [input.outboundOnly]
 * @param {{log?: Function}} [input.logger] a `{log}` sink; defaults to `console`
 * @returns {{host: string, downgraded: boolean, hostClass: 'loopback'|'tailnet'|'other'}}
 */
function applyOutboundOnlyBindPolicy({ host, outboundOnly = false, logger } = {}) {
  const decision = resolveOutboundOnlyBind({ host, outboundOnly });
  if (decision.downgraded) {
    const sink = logger && typeof logger.log === 'function' ? logger.log.bind(logger) : null;
    if (sink) sink(`[server-config] bind_downgraded_outbound_only host=${decision.hostClass}`);
  }
  return decision;
}

// What the BOOT bound, recorded by server/init/06.js through `noteOutboundOnlyBind`.
// It lives here — in the module that owns the bind resolution — rather than in a boot file, because
// `HOST` above is resolved once at require time and the boot's `override('CTM_HOST', ...)` must not
// (and does not) rewrite it. A null decision means "no boot has recorded one yet".
let _outboundOnlyBind = null;

/**
 * Record the bind the boot actually made. `null` forgets it (the test seam).
 *
 * @param {{host?: string, downgraded?: boolean}|null} decision
 */
function noteOutboundOnlyBind(decision) {
  _outboundOnlyBind = decision && typeof decision === 'object'
    ? { host: String(decision.host || ''), downgraded: decision.downgraded === true }
    : null;
}

/**
 * Is one restart pending for the PRIMARY bind? True when the outbound-only
 * policy is in force NOW but this process is bound to a non-loopback address: turning the fact on
 * cannot move an already-bound socket, so the status says a restart is needed — and only a restart.
 * With no boot-recorded decision the resolved `HOST` is the honest answer (a boot that never
 * recorded one is a boot that never overrode it).
 *
 * @param {boolean} outboundOnly is the policy in force at request time?
 * @returns {boolean}
 */
function outboundOnlyPendingRestart(outboundOnly) {
  if (outboundOnly !== true) return false;
  const bound = _outboundOnlyBind ? _outboundOnlyBind.host : HOST;
  return !!bound && !isLoopbackHost(bound);
}

const exportsObj = {
  setErrorSink,
  CONFIG_DIR,
  CONFIG_FILE,
  HOST,
  HOST_DECISION,
  HOSTNAME,
  BIND_POLICY,
  PORT,
  MEMDA_PORT,
  loadConfig,
  homeConfigCachePath,
  ensureMemdaToken,
  persistEffectiveMemdaToken,
  override,
  get,
  getOverrides,
  // The outbound-only bind policy — the pure resolver, the class helper, the
  // boot-time apply-and-log seam, and the boot-recorded "is a restart pending?" status.
  bindHostClass,
  resolveOutboundOnlyBind,
  applyOutboundOnlyBindPolicy,
  noteOutboundOnlyBind,
  outboundOnlyPendingRestart,
  RAW_ENV_NAMES,
  _persistLocalCache: persistLocalCache,
};
// Live getters (NOT spread — spreading would freeze each name's value at
// module-init time and break override()'s "subsequent reads see the new
// value" contract) for every name in RAW_ENV_NAMES.
for (const name of RAW_ENV_NAMES) {
  Object.defineProperty(exportsObj, name, { enumerable: true, get: () => _store.get(name) });
}
module.exports = exportsObj;
