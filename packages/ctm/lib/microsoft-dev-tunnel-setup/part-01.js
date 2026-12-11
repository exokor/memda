// @a4-section microsoft-dev-tunnel-setup/part-01 -- moved verbatim from ../microsoft-dev-tunnel-setup.js (V lines 33-1056) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let atomicWriteFileSync, attachedGroupOptions, createManagedTunnelEvents, crypto, detectMicrosoftDevTunnelSetup,
  execDevTunnel, execFileCb, fs, getDataDir, hostIdentityAccessAllowed, killTree, missingBinaryChild,
  notInstalledError, ownerTunnelPolicy, parseDevTunnelHostUrls, path, platformService, spawnCb;
srv.$mirrors({
  atomicWriteFileSync: (v) => { atomicWriteFileSync = v; },
  attachedGroupOptions: (v) => { attachedGroupOptions = v; },
  createManagedTunnelEvents: (v) => { createManagedTunnelEvents = v; }, crypto: (v) => { crypto = v; },
  detectMicrosoftDevTunnelSetup: (v) => { detectMicrosoftDevTunnelSetup = v; },
  execDevTunnel: (v) => { execDevTunnel = v; }, execFileCb: (v) => { execFileCb = v; }, fs: (v) => { fs = v; },
  getDataDir: (v) => { getDataDir = v; }, hostIdentityAccessAllowed: (v) => { hostIdentityAccessAllowed = v; },
  killTree: (v) => { killTree = v; }, missingBinaryChild: (v) => { missingBinaryChild = v; },
  notInstalledError: (v) => { notInstalledError = v; }, ownerTunnelPolicy: (v) => { ownerTunnelPolicy = v; },
  parseDevTunnelHostUrls: (v) => { parseDevTunnelHostUrls = v; }, path: (v) => { path = v; },
  platformService: (v) => { platformService = v; }, spawnCb: (v) => { spawnCb = v; },
});
// @a4-prelude-end

const HTTP_URL_RE = /https?:\/\/[^\s<>"')]+/g;
const SENSITIVE_QUERY_KEYS = new Set(['claim', 'secret', 'token', 'ctm_token', 'code', 'state']);

const trafficEntries = [];
const MAX_TRAFFIC_ENTRIES = 80;
const LOG_TAIL_BYTES = 24000;
const LOGIN_REUSE_MS = 8 * 60 * 1000;
const HOST_READY_TIMEOUT_MS = 45000;
const WATCHDOG_CHECK_INTERVAL_MS = 30000;
const WATCHDOG_WAKE_DRIFT_MS = 90000;
const PUBLIC_PROBE_TIMEOUT_MS = 6000;
// A single failed external probe used to immediately force-restart a still-alive host. That
// restart re-hosts the tunnel and can land it on a different MS relay cluster (usw2↔usw3), which
// changes the public URL and forces every paired phone to re-pair. But the host self-reconnects
// in-process on transient wake/relay blips ("Connection to host tunnel relay restored") on the
// SAME url. So when the host process is still alive, retry the probe with backoff and only
// restart if it STILL fails — giving devtunnel's own reconnect time to recover without a URL flip.
const PUBLIC_PROBE_RETRIES = 3;
const PUBLIC_PROBE_RETRY_DELAY_MS = 3000;
const PUBLIC_PROBE_INTERVAL_MS = 5 * 60 * 1000;
const CREDENTIAL_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEVTUNNEL_MAX_EXPIRATION = '30d';
const DEVTUNNEL_RENEWAL_INTERVAL_MS = 25 * 24 * 60 * 60 * 1000;
const HOST_HEADER_MODE_PASSTHROUGH = 'passthrough';
const HOST_HEADER_MODE_DEFAULT = 'default';

function defaultExecFile(file, args, options = {}) {
  if (!hostIdentityAccessAllowed()) return Promise.reject(notInstalledError(file));
  return new Promise((resolve, reject) => {
    execFileCb(file, args, options, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve({ stdout, stderr });
    });
  });
}

function defaultSpawn(file, args, options = {}) {
  if (!hostIdentityAccessAllowed()) return missingBinaryChild(file);
  const child = spawnCb(file, args, options);
  if (typeof child.unref === 'function') child.unref();
  return child;
}

function shellQuote(value) {
  const s = String(value || '');
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function command(file, args) {
  const argv = [file, ...args];
  return { argv, display: argv.map(shellQuote).join(' ') };
}

function normalizeLoginProvider(input = {}) {
  const raw = String(input.provider || '').trim().toLowerCase();
  if (raw === 'microsoft' || raw === 'entra' || raw === 'aad') return 'microsoft';
  if (raw === 'github' || input.github === true) return 'github';
  return 'github';
}

function loginProviderArgs(provider) {
  return provider === 'github' ? ['-g'] : ['-e'];
}

function loginProviderLabel(provider) {
  return provider === 'github' ? 'GitHub' : 'Microsoft';
}

function setupDir(options = {}) {
  const configDir = path.resolve(options.configDir || getDataDir());
  return path.join(configDir, 'microsoft-dev-tunnel');
}

function managedStatePath(options = {}) {
  return path.join(setupDir(options), 'managed-tunnel.json');
}

function loginStatePath(options = {}) {
  return path.join(setupDir(options), 'login-process.json');
}

function keepAwakeStatePath(options = {}) {
  return path.join(setupDir(options), 'keep-awake.json');
}

function installStatePath(options = {}) {
  return path.join(setupDir(options), 'install-process.json');
}

function logsDir(options = {}) {
  const configDir = path.resolve(options.configDir || getDataDir());
  return path.join(configDir, 'logs');
}

function readJsonFile(filePath, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath, value, options = {}) {
  const fsImpl = options.fs || fs;
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try { fsImpl.chmodSync(path.dirname(filePath), 0o700); } catch {}
  const body = JSON.stringify(value, null, 2) + '\n';
  if (options.atomicWriteFileSync || fsImpl === fs) {
    (options.atomicWriteFileSync || atomicWriteFileSync)(filePath, body, { mode: 0o600 });
  } else {
    fsImpl.writeFileSync(filePath, body, { mode: 0o600 });
  }
  try { fsImpl.chmodSync(filePath, 0o600); } catch {}
}

function loadManagedTunnelState(options = {}) {
  return readJsonFile(managedStatePath(options), options.fs || fs);
}

function writeManagedTunnelState(state, options = {}) {
  writeJsonFile(managedStatePath(options), { version: 1, ...state }, options);
}

function loadLoginProcessState(options = {}) {
  return readJsonFile(loginStatePath(options), options.fs || fs);
}

function writeLoginProcessState(state, options = {}) {
  writeJsonFile(loginStatePath(options), { version: 1, ...state }, options);
}

function loadInstallProcessState(options = {}) {
  return readJsonFile(installStatePath(options), options.fs || fs);
}

function writeInstallProcessState(state, options = {}) {
  writeJsonFile(installStatePath(options), { version: 1, ...state }, options);
}

function loadKeepAwakeState(options = {}) {
  return readJsonFile(keepAwakeStatePath(options), options.fs || fs);
}

function writeKeepAwakeState(state, options = {}) {
  writeJsonFile(keepAwakeStatePath(options), { version: 1, ...state }, options);
}

function pidIsRunning(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function managedTunnelDesiredRunning(state = {}) {
  // An outbound-only machine
  // refuses to start — and never reports as wanted — a managed INBOUND tunnel; its only reach path is
  // the links it dials. The read is lazy (no boot-order edge) and never throws.
  try {
    // NB: a section's `require` is the entry file's (`lib/microsoft-dev-tunnel-setup.js`), so this is
    // lib/outbound-only.js — the split harness maps the specifier from the ENTRY, not this part.
    if (require('./outbound-only').outboundOnlyInForce()) return false;
  } catch {
    // expected: no policy module in this tree (a bare fixture) — fall through to the state rule
  }
  if (!state || typeof state !== 'object') return false;
  if (state.desired_running === true) return true;
  if (state.desired_running === false) return false;
  if (state.stopped_at) return false;
  return !!(state.tunnel_id && state.origin);
}

// Singleton-by-census: implementation lives in
// lib/devtunnel-singleton.js holds normalizeTunnelId/commandLooksLikeDevTunnelHost; this frozen file only binds primitives.
let pinnedHostTunnelId, clusterPinFallback; srv.$step(() => { ({ pinnedHostTunnelId, clusterPinFallback } = require('./devtunnel-cluster-pin')); }, 'const');
let censusDevTunnelHosts, preflightDevTunnelHostCensus, adoptOrReapTunnelHosts, maybeAdoptDevTunnelHost, inspectManagedTunnelProcess, normalizeTunnelId, commandLooksLikeDevTunnelHost, withManagedTunnelLease; srv.$step(() => { ({ censusDevTunnelHosts, preflightDevTunnelHostCensus, adoptOrReapTunnelHosts, maybeAdoptDevTunnelHost, inspectManagedTunnelProcess, normalizeTunnelId, commandLooksLikeDevTunnelHost, withManagedTunnelLease } =
  require('./devtunnel-singleton').createDevTunnelSingleton({
    fs, path, boolFlag: require('./env-flags').boolFlag, pidIsRunning,
    setupDir, defaultExecFile, loadManagedTunnelState, writeManagedTunnelState, managedStatePath,
})); }, 'const');
let appendManagedTunnelHostEvent, watchDevTunnelHostOutput; srv.$step(() => { ({ appendManagedTunnelHostEvent, watchDevTunnelHostOutput } = createManagedTunnelEvents({
  withManagedTunnelLease, loadManagedTunnelState, writeManagedTunnelState,
})); }, 'const');
function normalizeHostHeaderMode(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === HOST_HEADER_MODE_DEFAULT || raw === 'default_headers' || raw === 'rewritten') return HOST_HEADER_MODE_DEFAULT;
  return HOST_HEADER_MODE_PASSTHROUGH;
}

function managedTunnelAcceptsDefaultHostHeaders(state = {}, options = {}) {
  return ownerTunnelPolicy.acceptsDefaultHeaders(state, options, normalizeHostHeaderMode, HOST_HEADER_MODE_DEFAULT);
}

function managedTunnelProcessUsable(processInfo = {}, state = {}, options = {}) {
  return !!(processInfo && processInfo.running)
    && (!!processInfo.header_passthrough || managedTunnelAcceptsDefaultHostHeaders(state, options));
}

function hostStartFailureText(err) {
  return String([
    err?.message || '',
    err?.host_log_tail || '',
    err?.stdout || '',
    err?.stderr || '',
  ].filter(Boolean).join('\n'));
}

function isHeaderPassthroughHostFailure(err) {
  const text = hostStartFailureText(err);
  return /same\s+key\s+has\s+already\s+been\s+added[\s\S]*key:\s*host/i.test(text)
    || /an\s+item\s+with\s+the\s+same\s+key[\s\S]*key:\s*host/i.test(text);
}

function commandLooksLikeCaffeinate(commandLine, parentPid) {
  const body = String(commandLine || '');
  const pid = String(parentPid || '');
  if (!body || !/(?:^|[\/\s])caffeinate(?:\s|$)/.test(body)) return false;
  return !pid || new RegExp(`(?:^|\\s)-w\\s+${pid}(?:\\s|$)`).test(body);
}

// Generalized over the platform-service keep-awake mechanisms: caffeinate
// (darwin, `-w <pid>`) and systemd-inhibit (linux, `tail --pid=<pid>`).
// Defaults to caffeinate for state persisted before this field existed.
function commandLooksLikeKeepAwakeProcess(commandLine, parentPid, binary) {
  const bin = String(binary || 'caffeinate');
  if (bin === 'caffeinate') return commandLooksLikeCaffeinate(commandLine, parentPid);
  const body = String(commandLine || '');
  const pid = String(parentPid || '');
  const escaped = bin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!body || !new RegExp(`(?:^|[\\/\\s])${escaped}(?:\\s|$)`).test(body)) return false;
  return !pid || new RegExp(`--pid=${pid}(?:\\s|$)`).test(body);
}

function devTunnelHostArgs(tunnelId, options = {}) {
  const args = ['host', tunnelId];
  if (normalizeHostHeaderMode(options.hostHeaderMode || options.host_header_mode) === HOST_HEADER_MODE_DEFAULT) {
    return args;
  }
  return [...args, '--host-header', 'unchanged', '--origin-header', 'unchanged'];
}

function devTunnelAccessListArgs(tunnelId, options = {}) {
  return ['access', 'list', tunnelId, '-p', String(options.port || 3456), '-j'];
}

function devTunnelUpdateArgs(tunnelId, options = {}) {
  return ['update', tunnelId, '--expiration', String(options.tunnelExpiration || options.tunnel_expiration || DEVTUNNEL_MAX_EXPIRATION)];
}

function devTunnelPrivateAccessResetArgs(tunnelId, options = {}) {
  return ['access', 'reset', tunnelId, '-p', String(options.port || 3456), '-j'];
}

function devTunnelAccessDeleteArgs(tunnelId, index, options = {}) {
  return ['access', 'delete', tunnelId, '-p', String(options.port || 3456), '-i', String(index), '-j'];
}

function devTunnelAnonymousConnectAccessArgs(tunnelId, options = {}) {
  const expiration = String(options.anonymousAccessExpiration || options.anonymous_access_expiration || DEVTUNNEL_MAX_EXPIRATION);
  return [
    'access',
    'create',
    tunnelId,
    '-p', String(options.port || 3456),
    '--anonymous',
    '--scopes', 'connect',
    '-e', expiration,
    '-j',
  ];
}

function caffeinateArgs(options = {}) {
  const parentPid = Number(options.parentPid || process.pid);
  const args = ['-i', '-m'];
  if ((options.platform || process.platform) === 'darwin') args.push('-s');
  if (Number.isFinite(parentPid) && parentPid > 0) args.push('-w', String(parentPid));
  return args;
}

function isoAfter(timestamp, ms) {
  const base = Date.parse(timestamp || '');
  const at = Number.isFinite(base) ? base : Date.now();
  return new Date(at + ms).toISOString();
}

function ageMs(timestamp) {
  const at = Date.parse(timestamp || '');
  if (!Number.isFinite(at)) return Infinity;
  return Date.now() - at;
}

function renewalDueFrom(timestamp, options = {}) {
  const intervalMs = Number(options.renewalIntervalMs || options.renewal_interval_ms || DEVTUNNEL_RENEWAL_INTERVAL_MS);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return false;
  return ageMs(timestamp) >= intervalMs;
}

function microsoftTunnelTunnelRenewalDue(state = {}, options = {}) {
  if (!state || typeof state !== 'object') return true;
  return renewalDueFrom(state.last_tunnel_renewed_at || state.tunnel_renewed_at || state.started_at, options);
}

function microsoftTunnelAccessRenewalDue(state = {}, options = {}) {
  const mode = normalizeMicrosoftTunnelAccessMode(state.access_mode || state.access?.mode || options.accessMode || options.access_mode);
  if (mode !== 'ctm_authenticated') return false;
  return renewalDueFrom(state.last_access_renewed_at || state.access?.renewed_at || state.access?.created_at, options);
}

function microsoftTunnelRenewalDue(state = {}, options = {}) {
  return {
    tunnel: microsoftTunnelTunnelRenewalDue(state, options),
    access: microsoftTunnelAccessRenewalDue(state, options),
  };
}

async function inspectKeepAwakeProcess(state = {}, options = {}) {
  const pid = Number(state && state.pid);
  const parentPid = Number(state && state.parent_pid || options.parentPid || process.pid);
  const pidRunning = pidIsRunning(pid);
  const base = {
    enabled: !!(state && state.enabled),
    configured: !!state,
    pid: Number.isFinite(pid) && pid > 0 ? pid : null,
    parent_pid: Number.isFinite(parentPid) && parentPid > 0 ? parentPid : null,
    pid_running: pidRunning,
    running: false,
    process_verified: false,
    stale_pid: false,
  };
  if (!pidRunning) return base;

  const execFile = options.execFile || defaultExecFile;
  try {
    const result = await require('@memda/shared/platform/proc-info').launchPs(execFile, ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: options.processInspectTimeoutMs || 1500,
      maxBuffer: 64 * 1024,
    });
    const commandLine = String(result?.stdout || '').trim();
    const matches = commandLooksLikeKeepAwakeProcess(commandLine, parentPid, state && state.binary);
    return {
      ...base,
      running: matches,
      process_verified: matches,
      stale_pid: !matches,
      process_command: commandLine.slice(0, 500),
    };
  } catch (err) {
    return {
      ...base,
      stale_pid: true,
      process_error: String(err?.message || err || 'Could not inspect keep-awake process').slice(0, 500),
    };
  }
}

function killProcessTree(pid, options = {}) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  // Production is the platform seam's tree kill (POSIX group `-pid` then pid; win32
  // `taskkill /T /F`). A caller-supplied `kill` (this module's dependency injection, used by the
  // tests) still wins, with exactly the old two-step body.
  if (!options.kill) { killTree(n, { signal: 'SIGTERM', platform: options.platform || process.platform }); return true; }
  try { options.kill(-n, 'SIGTERM'); return true; } catch { try { options.kill(n, 'SIGTERM'); return true; } catch { return false; } }
}

async function getMicrosoftDevTunnelKeepAwakeStatus(options = {}) {
  const state = loadKeepAwakeState(options);
  const plan = await platformService.planKeepAwake(options);
  if (!state) {
    return {
      configured: false,
      enabled: false,
      running: false,
      supported: plan.supported,
      reason: plan.supported ? '' : (plan.reason || ''),
      state_path: keepAwakeStatePath(options),
    };
  }
  const inspected = await inspectKeepAwakeProcess(state, options);
  const fallbackBinary = state.binary || (plan.supported ? plan.binary : 'caffeinate');
  const fallbackArgs = fallbackBinary === 'caffeinate'
    ? caffeinateArgs({ ...options, parentPid: state.parent_pid })
    : (plan.args || systemdInhibitArgsFor({ ...options, parentPid: state.parent_pid }));
  return {
    ...state,
    ...inspected,
    supported: plan.supported,
    reason: plan.supported ? '' : (plan.reason || ''),
    command: state.command || command(fallbackBinary, fallbackArgs).display,
    started_at: state.started_at || '',
    stopped_at: state.stopped_at || '',
    error: state.error || '',
    state_path: keepAwakeStatePath(options),
  };
}

function systemdInhibitArgsFor(options = {}) {
  return platformService.systemdInhibitArgs(options);
}

async function enableMicrosoftDevTunnelKeepAwake(options = {}) {
  const previous = loadKeepAwakeState(options);
  const plan = await platformService.planKeepAwake(options);

  if (!plan.supported) {
    // Explicit, clean no-op — NOT an error. Plenty of platforms CTM runs on
    // (headless Linux servers with no systemd-inhibit, etc.) genuinely have
    // nothing to keep awake. Treating this as a failure (the pre-adapter
    // behavior for "any non-darwin platform") produced repeated error state
    // in the field.
    const nextState = {
      ...(previous || {}),
      enabled: false,
      running: false,
      pid: null,
      binary: '',
      error: '',
      declined_reason: plan.reason || 'unsupported',
      updated_at: new Date().toISOString(),
    };
    writeKeepAwakeState(nextState, options);
    return {
      ok: true,
      declined: true,
      reason: plan.reason || 'unsupported',
      keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
    };
  }

  if (previous && previous.enabled) {
    const inspected = await inspectKeepAwakeProcess(previous, options);
    if (inspected.running) {
      return { ok: true, reused: true, keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options) };
    }
  }

  const binary = plan.binary;
  const args = plan.method === 'caffeinate' ? caffeinateArgs(options) : (plan.args || systemdInhibitArgsFor(options));
  const spawn = options.spawn || defaultSpawn;
  let child = null;
  try {
    child = spawn(binary, args, {
      ...attachedGroupOptions({ platform: options.platform }),
      stdio: 'ignore',
    });
  } catch (err) {
    const nextState = {
      ...(previous || {}),
      enabled: true,
      running: false,
      pid: null,
      binary,
      parent_pid: Number(options.parentPid || process.pid) || null,
      command: command(binary, args).display,
      error: String(err?.message || err || `Could not start ${binary}`).slice(0, 800),
      updated_at: new Date().toISOString(),
    };
    writeKeepAwakeState(nextState, options);
    return { ok: false, error_code: 'keep_awake_start_failed', error: nextState.error, keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options) };
  }

  const state = {
    enabled: true,
    running: !!(child && child.pid),
    pid: child && child.pid ? child.pid : null,
    binary,
    parent_pid: Number(options.parentPid || process.pid) || null,
    command: command(binary, args).display,
    started_at: new Date().toISOString(),
    stopped_at: '',
    error: '',
  };
  writeKeepAwakeState(state, options);
  return { ok: true, reused: false, keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options) };
}

async function disableMicrosoftDevTunnelKeepAwake(options = {}) {
  const state = loadKeepAwakeState(options);
  if (!state) {
    return { ok: true, stopped: false, keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options) };
  }
  const inspected = await inspectKeepAwakeProcess(state, options);
  const stopped = inspected.running ? killProcessTree(state.pid, options) : false;
  const nextState = {
    ...state,
    enabled: false,
    running: false,
    pid: null,
    stopped_at: new Date().toISOString(),
    stale_pid: inspected.stale_pid || undefined,
    error: '',
  };
  writeKeepAwakeState(nextState, options);
  return { ok: true, stopped, keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options) };
}

async function setMicrosoftDevTunnelKeepAwake(enabled, options = {}) {
  return enabled ? enableMicrosoftDevTunnelKeepAwake(options) : disableMicrosoftDevTunnelKeepAwake(options);
}

async function reconcileMicrosoftDevTunnelKeepAwake(options = {}) {
  const keepState = loadKeepAwakeState(options);
  const tunnelState = loadManagedTunnelState(options);
  if (!keepState || !keepState.enabled) {
    return getMicrosoftDevTunnelKeepAwakeStatus(options);
  }
  if (!managedTunnelDesiredRunning(tunnelState)) {
    const disabled = await disableMicrosoftDevTunnelKeepAwake(options);
    return disabled.keep_awake;
  }
  const status = await getMicrosoftDevTunnelKeepAwakeStatus(options);
  if (status.enabled && !status.running && status.supported) {
    const enabled = await enableMicrosoftDevTunnelKeepAwake(options);
    return enabled.keep_awake;
  }
  return status;
}

async function annotateWatchdogState(partial, options = {}) {
  const state = loadManagedTunnelState(options);
  if (!state) return null;
  const nextState = { ...state, ...partial };
  writeManagedTunnelState(nextState, options);
  return nextState;
}

function managedTunnelAccessSummary(partial = {}, options = {}) {
  const port = Number(options.port || 3456);
  const mode = normalizeMicrosoftTunnelAccessMode(partial.mode || options.accessMode || options.access_mode);
  const anonymousConnect = Object.prototype.hasOwnProperty.call(partial, 'anonymous_connect')
    ? !!partial.anonymous_connect
    : mode === 'ctm_authenticated';
  const staleAnonymous = !!partial.stale_anonymous_access
    || !!partial.has_stale_anonymous_access
    || (mode === 'private_microsoft' && anonymousConnect && !partial.reset);
  const error = partial.error || '';
  return {
    mode,
    status: error ? 'error' : (staleAnonymous ? 'stale_anonymous' : mode),
    anonymous_connect: anonymousConnect,
    stale_anonymous_access: staleAnonymous,
    needs_private_reset: staleAnonymous,
    port,
    checked_at: partial.checked_at || new Date().toISOString(),
    already_configured: !!partial.already_configured,
    created: !!partial.created,
    renewed: !!partial.renewed,
    renewed_at: partial.renewed_at || '',
    expiration: partial.expiration || '',
    next_renewal_at: partial.next_renewal_at || '',
    renewal_due: !!partial.renewal_due,
    reset: !!partial.reset,
    anonymous_removed: !!partial.anonymous_removed,
    list_error: partial.list_error || '',
    error,
  };
}

function normalizeMicrosoftTunnelAccessMode(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (raw === 'private' || raw === 'microsoft' || raw === 'private_microsoft') return 'private_microsoft';
  if (raw === 'anonymous' || raw === 'public' || raw === 'ctm_auth' || raw === 'ctm_authenticated') return 'ctm_authenticated';
  // Default is app-gated (ctm_authenticated): reachable URL + CTM passkey/device
  // auth. It is the only PWA/WebSocket-compatible mode; private is an opt-in.
  return 'ctm_authenticated';
}

// SECURITY / REACHABILITY: the Dev Tunnel default is "ctm_authenticated" — the
// tunnel transport is reachable by URL, and CTM's own app-layer auth (per-origin
// passkey + revocable device token + step-up, behind an unguessable random tunnel
// URL) is the gate. This is the ONLY mode compatible with the phone client, which
// is a PWA that talks to CTM via fetch() + a WebSocket: Dev Tunnels "private" mode
// enforces auth by redirecting the *initial request* to an interactive
// Microsoft/GitHub login page, and programmatic XHR/fetch/WebSocket cannot follow
// that cross-origin redirect — so private silently bricks remote access.
//
// "private_microsoft" therefore is an explicit, deliberate opt-in only. It is
// honored when it comes from a fresh user selection (input.access_mode), the env
// (CTM_MS_TUNNEL_ACCESS_MODE), or options.allowPrivateAccess — but NOT when a
// private value arrives only from restored/persisted state. A persisted private
// value is treated as stale (it predates this policy) and migrated back to the
// app-gated default, so the phone keeps working across headless restarts.
function microsoftTunnelPrivateAccessForced(options = {}) {
  if (options.allowPrivateAccess === true) return true;
  const envMode = String(process.env.CTM_MS_TUNNEL_ACCESS_MODE || '').trim();
  return envMode !== '' && normalizeMicrosoftTunnelAccessMode(envMode) === 'private_microsoft';
}

function resolveMicrosoftTunnelAccessMode(input = {}, options = {}) {
  const fromInput = normalizeMicrosoftTunnelAccessMode(input.access_mode || input.accessMode);
  const inputIsExplicit = !!(input.access_mode || input.accessMode);
  const requested = inputIsExplicit ? fromInput : normalizeMicrosoftTunnelAccessMode(
    options.accessMode
    || options.access_mode
    || process.env.CTM_MS_TUNNEL_ACCESS_MODE
  );
  if (requested === 'private_microsoft') {
    const deliberate = (inputIsExplicit && fromInput === 'private_microsoft')
      || microsoftTunnelPrivateAccessForced(options);
    if (!deliberate) return 'ctm_authenticated';
  }
  return requested;
}

function persistManagedTunnelAccess(tunnelId, access, options = {}) {
  const state = loadManagedTunnelState(options);
  if (!state || normalizeTunnelId(state.tunnel_id || '') !== normalizeTunnelId(tunnelId || '')) return;
  const renewedAt = access.renewed_at || (access.created ? access.checked_at : '') || '';
  writeManagedTunnelState({
    ...state,
    access_mode: access.mode || 'private_microsoft',
    access,
    last_access_check_at: access.checked_at || new Date().toISOString(),
    last_access_renewed_at: renewedAt || state.last_access_renewed_at || '',
    next_access_renewal_at: access.next_renewal_at || (renewedAt ? isoAfter(renewedAt, DEVTUNNEL_RENEWAL_INTERVAL_MS) : state.next_access_renewal_at || ''),
    access_expiration: access.expiration || state.access_expiration || '',
    access_error: access.error || '',
  }, options);
}

function persistManagedTunnelRenewal(tunnelId, renewal, options = {}) {
  const state = loadManagedTunnelState(options);
  if (!state || normalizeTunnelId(state.tunnel_id || '') !== normalizeTunnelId(tunnelId || '')) return;
  writeManagedTunnelState({
    ...state,
    last_tunnel_renewed_at: renewal.renewed_at || state.last_tunnel_renewed_at || '',
    next_tunnel_renewal_at: renewal.next_renewal_at || state.next_tunnel_renewal_at || '',
    tunnel_expiration: renewal.expiration || state.tunnel_expiration || DEVTUNNEL_MAX_EXPIRATION,
    tunnel_renewal_error: renewal.error || '',
  }, options);
}

function parseDevTunnelAccessEntries(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {
    return [];
  }
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.accessControlEntries)) return parsed.accessControlEntries;
  if (Array.isArray(parsed.entries)) return parsed.entries;
  if (Array.isArray(parsed.items)) return parsed.items;
  return [];
}

function accessEntryIsDeny(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.deny === true || entry.isDeny === true || entry.isDenyRule === true) return true;
  const type = String(entry.type || entry.accessType || entry.action || entry.effect || '').toLowerCase();
  if (type === 'deny' || type === 'denied') return true;
  const text = JSON.stringify(entry).toLowerCase();
  return /"deny"\s*:\s*true/.test(text) || /"isdeny"\s*:\s*true/.test(text) || /"effect"\s*:\s*"deny"/.test(text);
}

function accessEntryAllowsAnonymousConnect(entry) {
  if (!entry || typeof entry !== 'object' || accessEntryIsDeny(entry)) return false;
  const text = JSON.stringify(entry).toLowerCase();
  if (!text.includes('anonymous')) return false;
  const rawScopes = entry.scopes || entry.scope || entry.accessScopes || entry.allowedScopes;
  if (Array.isArray(rawScopes)) return rawScopes.map((scope) => String(scope || '').toLowerCase()).includes('connect');
  if (typeof rawScopes === 'string') return rawScopes.toLowerCase().split(/[\s,]+/).includes('connect');
  return text.includes('connect') || !text.includes('scope');
}

function hasAnonymousConnectAccess(stdout) {
  return parseDevTunnelAccessEntries(stdout).some(accessEntryAllowsAnonymousConnect);
}

function anonymousConnectAccessIndices(stdout) {
  return parseDevTunnelAccessEntries(stdout)
    .map((entry, index) => (accessEntryAllowsAnonymousConnect(entry) ? index : -1))
    .filter((index) => index >= 0);
}

async function inspectMicrosoftTunnelAccessUnderLease(tunnelId, options = {}) {
  const id = normalizeTunnelId(tunnelId);
  const checkedAt = new Date().toISOString();
  if (!id) {
    return managedTunnelAccessSummary({
      checked_at: checkedAt,
      error: 'Microsoft tunnel id is missing.',
    }, options);
  }

  try {
    const list = await execDevTunnel(devTunnelAccessListArgs(id, options), options);
    const body = list?.stdout || list?.stderr || '';
    const hasAnonymous = hasAnonymousConnectAccess(body);
    const mode = resolveMicrosoftTunnelAccessMode({}, options);
    const access = managedTunnelAccessSummary({
      mode,
      anonymous_connect: hasAnonymous,
      already_configured: mode === 'ctm_authenticated' ? hasAnonymous : !hasAnonymous,
      checked_at: checkedAt,
    }, options);
    persistManagedTunnelAccess(id, access, options);
    return access;
  } catch (err) {
    const message = String(err?.stderr || err?.message || err || 'Could not list Microsoft tunnel access.').slice(0, 800);
    const access = managedTunnelAccessSummary({
      checked_at: checkedAt,
      list_error: message,
      error: message,
    }, options);
    persistManagedTunnelAccess(id, access, options);
    return access;
  }
}

function createTunnelId() {
  return `ctm-${crypto.randomBytes(6).toString('hex')}`;
}

function parseDevTunnelUserShow(stdout, stderr) {
  const text = String(`${stdout || ''}\n${stderr || ''}`).trim();
  // No output at all is not evidence of a session. Treat it as signed-out AND
  // indeterminate so a probe that produced nothing (timeout, killed child) can't
  // be mistaken for either a confirmed sign-in or a confirmed sign-out.
  if (!text) return { signed_in: false, account: null, indeterminate: true };
  if (/not\s+(logged|signed)\s+in|no\s+user|login\s+required/i.test(text)) {
    return { signed_in: false, account: null, raw: text.slice(0, 800) };
  }
  if (/(?:github|microsoft|entra|oauth|auth(?:entication)?|token|credential)[^\n]*(?:refresh|expired|invalid|failed|unauthori[sz]ed)|(?:refresh|expired|invalid|failed|unauthori[sz]ed)[^\n]*(?:github|microsoft|entra|oauth|auth(?:entication)?|token|credential)|invalid_grant|interaction_required|AADSTS/i.test(text)) {
    return {
      signed_in: false,
      account: null,
      raw: text.slice(0, 800),
      error: text.slice(0, 800),
    };
  }
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  if (parsed && typeof parsed === 'object') {
    const display = parsed.displayName || parsed.userName || parsed.username || parsed.email || parsed.name || parsed.id || '';
    const providerText = String(parsed.provider || parsed.authenticationProvider || '');
    const provider = /github/i.test(providerText) ? 'github' : (/microsoft|entra/i.test(providerText) ? 'microsoft' : undefined);
    return { signed_in: !!display || parsed.isLoggedIn === true || parsed.loggedIn === true, ...(provider ? { provider } : {}), account: { display, raw: parsed } };
  }
  // Fail closed: only POSITIVE evidence of an account (an email or an explicit
  // "logged/signed in as …" line) counts as signed in. Any other output — a
  // generic "Command failed: devtunnel user show" from a timed-out probe, a tunnel
  // service error, or unfamiliar text — is NOT proof of a session and is reported
  // signed-out + indeterminate. The old heuristic ("anything that doesn't say 'not
  // logged in' is signed in") let a mid-login probe failure fake a credential, so
  // CTM marked the device login verified before the user finished it and then
  // created the tunnel anonymously ("Anonymous does not have 'create' access").
  const emailMatch = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const loggedInAs = /(?:logged|signed)\s+in\s+as\s+\S/i.test(text);
  if (emailMatch || loggedInAs) {
    const provider = /\busing\s+github\b/i.test(text)
      ? 'github'
      : (/\busing\s+(?:microsoft|entra)\b/i.test(text) ? 'microsoft' : undefined);
    return {
      signed_in: true,
      ...(provider ? { provider } : {}),
      account: { display: emailMatch ? emailMatch[0] : text.split(/\r?\n/)[0].slice(0, 120), raw: text.slice(0, 800) },
    };
  }
  return { signed_in: false, account: null, indeterminate: true, raw: text.slice(0, 800), error: text.slice(0, 800) };
}

function parseDevTunnelUrls(text, port, options = {}) {
  return parseDevTunnelHostUrls(text, port, options);
}

function parseDevTunnelLoginHints(text) {
  const body = String(text || '');
  const urls = body.match(HTTP_URL_RE) || [];
  const loginUrl = urls.find((url) => /microsoft|github|aka\.ms|devtunnels/i.test(url)) || urls[0] || '';
  const codeMatch = body.match(/(?:code|enter)\s+(?:the\s+code\s*[:：]?\s*)?([A-Z0-9]{4,}(?:[- ][A-Z0-9]{3,})*)/i)
    || body.match(/\b([A-Z0-9]{4,}-[A-Z0-9-]{4,})\b/);
  return {
    login_url: loginUrl.replace(/[.,;:]+$/, ''),
    device_code: codeMatch ? codeMatch[1].trim() : '',
  };
}

function devTunnelLoginError(text) {
  const body = String(text || '');
  if (/verification\s+code\s+expired/i.test(body)) {
    return {
      error_code: 'device_code_expired',
      error: 'Dev Tunnels sign-in code expired. Start sign-in again and use the newest code shown by CTM.',
    };
  }
  if (/invalid_request/i.test(body) && /response_type/i.test(body)) {
    return {
      error_code: 'microsoft_auth_invalid_request',
      error: 'Microsoft rejected this sign-in page. Start sign-in again from CTM and use the newest Microsoft code page.',
    };
  }
  return {};
}

// The Dev Tunnels service rejects host/access operations on a tunnel the
// signed-in account does not own (e.g. after switching the tunnel auth account
// from GitHub to Microsoft, or between two Microsoft identities) with an
// "Unauthorized tunnel access" / "scopes [create]" error. Recognizing it lets
// CTM recreate the tunnel under the current identity instead of looping forever.
function isTunnelOwnershipError(errOrText) {
  const text = String(
    (errOrText && (errOrText.stderr || errOrText.host_log_tail || errOrText.message)) || errOrText || '',
  );
  if (!text) return false;
  if (/Unauthorized tunnel access/i.test(text)) return true;
  if (/Request not permitted/i.test(text) && /\b(scopes?|manage|host)\b/i.test(text)) return true;
  // "Authenticated user has scopes [create]; expected one or more of [manage, manage:ports, host]"
  return /scopes?\s*\[?[^\]]*create/i.test(text) && /expected[^\]]*\b(manage|manage:ports|host)\b/i.test(text);
}

// Browser-auth (MSAL interactive) prints the authorization URL in verbose output.
// CTM surfaces it as a clickable "Open sign-in page" link as a fallback to
// devtunnel's own automatic browser launch.
function parseDevTunnelBrowserAuthUrl(text) {
  return require('./devtunnel-browser-auth-url')(text);
}

// Lowest devtunnel CLI version whose bundled MSAL supports macOS 26 browser-auth.
// Older builds (e.g. 1.0.1824 / MSAL 4.79.2) throw PlatformNotSupportedException
// on macOS 26, which forces the device-code fallback that derails for some
// Microsoft accounts. 1.0.1886 (MSAL 4.84.1) fixes it.
const DEVTUNNEL_MIN_VERSION = '1.0.1886';

function parseDevTunnelVersion(text) {
  const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function devTunnelVersionAtLeast(version, min = DEVTUNNEL_MIN_VERSION) {
  const a = Array.isArray(version) ? version : parseDevTunnelVersion(version);
  const b = parseDevTunnelVersion(min);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}

// A process log that cannot be opened or written (directory removed, disk full,
// EACCES) must not become an uncaught 'error' that kills the server. Node
// destroys the stream on error and the writers skip destroyed streams, so the
// listener only REPORTs once.
function openProcessLogStream(fsImpl, filePath) {
  if (!fsImpl.createWriteStream) return null;
  const stream = fsImpl.createWriteStream(filePath, { flags: 'a', mode: 0o600 });
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (error) => {
      console.warn('[devtunnel] process log unavailable:', filePath, (error && (error.code || error.message)) || String(error));
    });
  }
  return stream;
}

function resetProcessLogFiles(paths, options = {}) {
  const fsImpl = options.fs || fs;
  for (const filePath of paths) {
    try {
      fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fsImpl.writeFileSync(filePath, '', { mode: 0o600 });
      try { fsImpl.chmodSync(filePath, 0o600); } catch {}
    } catch {}
  }
}

function readLogTail(filePath, options = {}) {
  if (!filePath) return '';
  const fsImpl = options.fs || fs;
  try {
    const body = fsImpl.readFileSync(filePath, 'utf8');
    return body.length > LOG_TAIL_BYTES ? body.slice(-LOG_TAIL_BYTES) : body;
  } catch {
    return '';
  }
}

function processProgressFromState(state, options = {}) {
  if (!state) return { running: false, configured: false, tail: '' };
  const running = !!state.running && pidIsRunning(state.pid);
  const outTail = readLogTail(state.log_path, options);
  const errTail = readLogTail(state.error_log_path, options);
  return {
    ...state,
    configured: true,
    running,
    tail: [outTail, errTail].filter(Boolean).join('\n').slice(-LOG_TAIL_BYTES),
  };
}

function getMicrosoftDevTunnelProgress(options = {}) {
  return {
    install: processProgressFromState(loadInstallProcessState(options), options),
    login: processProgressFromState(loadLoginProcessState(options), options),
  };
}

function openLoginUrl(url, state, options = {}) {
  if (!url || options.openLoginUrl === false || state.opened_url === url) return state;
  const platform = options.platform || process.platform;
  let file = '';
  let args = [];
  if (platform === 'darwin') {
    file = 'open';
    args = [url];
  } else if (platform === 'linux') {
    file = 'xdg-open';
    args = [url];
  } else {
    return state;
  }
  try {
    const spawn = options.spawn || defaultSpawn;
    spawn(file, args, { detached: true, stdio: 'ignore' });
    return { ...state, opened_url: url, opened_at: new Date().toISOString() };
  } catch (err) {
    return { ...state, open_error: String(err?.message || err || 'Could not open sign-in URL').slice(0, 500) };
  }
}

async function detectLoginStatus(options = {}) {
  const execFile = options.execFile || defaultExecFile;
  try {
    const result = await execFile('devtunnel', ['user', 'show'], {
      encoding: 'utf8',
      timeout: options.timeoutMs || 3000,
      maxBuffer: 512 * 1024,
      // Go-Live wizard PATH pass-through: on a fresh Linux box devtunnel
      // may live at ~/bin/devtunnel and not be on the service's PATH. Callers
      // that know this (see server.js's golive-plan wiring) pass an env whose
      // PATH is pre-pended with that directory.
      env: options.env || process.env,
    });
    return parseDevTunnelUserShow(result?.stdout, result?.stderr);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { installed: false, signed_in: false, account: null, error: 'devtunnel CLI is not installed or not on PATH.' };
    }
    const parsed = parseDevTunnelUserShow(err?.stdout, err?.stderr || err?.message);
    return { installed: true, ...parsed };
  }
}

async function checkMicrosoftDevTunnelLoginStatus(options = {}) {
  const previous = loadLoginProcessState(options) || {};
  const checkedAt = new Date().toISOString();
  const login = await detectLoginStatus(options);
  const provider = login.signed_in && login.provider
    ? login.provider
    : (previous.provider || normalizeLoginProvider(options));
  // An indeterminate probe (timeout / generic exec failure) is not proof of sign-in
  // state. Preserve what we last knew rather than faking a session mid-login or
  // tearing down a healthy one on a transient blip: only a positive `user show`
  // moves the needle to signed-in, and only a definitive signed-out result clears it.
  const indeterminate = !!login.indeterminate && login.installed !== false;
  const positivelySignedIn = !indeterminate && !!login.signed_in;
  const signedIn = positivelySignedIn || (indeterminate && previous.signed_in === true);
  const account = positivelySignedIn
    ? (login.account || null)
    : (indeterminate ? (previous.account || null) : null);
  const nextState = {
    ...previous,
    provider,
    provider_label: loginProviderLabel(provider),
    installed: login.installed !== false,
    signed_in: signedIn,
    account,
    account_display: account && account.display ? String(account.display) : '',
    login_checked_at: checkedAt,
    login_check_error: positivelySignedIn
      ? ''
      : (indeterminate ? (previous.login_check_error || '') : String(login.error || '').slice(0, 800)),
  };
  if (positivelySignedIn) {
    nextState.running = false;
    nextState.finished_at = nextState.finished_at || checkedAt;
    nextState.error = '';
    nextState.error_code = '';
    nextState.verified_at = checkedAt;
  } else if (login.installed === false) {
    nextState.running = false;
    nextState.error_code = 'devtunnel_cli_missing';
    nextState.error = login.error || 'devtunnel CLI is not installed or not on PATH.';
  }
  let transition = '';
  if (previous.signed_in === true && !signedIn && login.installed !== false) {
    transition = 'credential_expired';
    await appendManagedTunnelHostEvent({
      type: 'credential_expired',
      detail: nextState.login_check_error || `${loginProviderLabel(provider)} sign-in is no longer valid.`,
    }, options);
  } else if (previous.signed_in === false && signedIn) {
    transition = 'signed_in';
    await appendManagedTunnelHostEvent({ type: 'signed_in', detail: nextState.account_display || '' }, options);
  }
  writeLoginProcessState(nextState, options);
  const progress = getMicrosoftDevTunnelProgress(options);
  const setup = options.includeSetup === false
    ? null
    : await detectMicrosoftDevTunnelSetup(options).catch(() => null);
  return {
    ok: signedIn,
    signed_in: signedIn,
    provider,
    provider_label: loginProviderLabel(provider),
    account,
    transition,
    login_restored: transition === 'signed_in',
    management_state: signedIn ? 'healthy' : (indeterminate ? 'unknown' : 'login_required'),
    login: progress.login,
    setup,
    microsoft_dev_tunnel: setup,
    progress,
    error: signedIn ? '' : (login.error || 'Dev Tunnels is not signed in yet. Finish the browser sign-in, then check again.'),
  };
}
// @a4-epilogue-begin
srv.$provide({
  get SENSITIVE_QUERY_KEYS() { return SENSITIVE_QUERY_KEYS; }, get trafficEntries() { return trafficEntries; },
  get MAX_TRAFFIC_ENTRIES() { return MAX_TRAFFIC_ENTRIES; }, get LOG_TAIL_BYTES() { return LOG_TAIL_BYTES; },
  get LOGIN_REUSE_MS() { return LOGIN_REUSE_MS; },
  get HOST_READY_TIMEOUT_MS() { return HOST_READY_TIMEOUT_MS; },
  get WATCHDOG_CHECK_INTERVAL_MS() { return WATCHDOG_CHECK_INTERVAL_MS; },
  get WATCHDOG_WAKE_DRIFT_MS() { return WATCHDOG_WAKE_DRIFT_MS; },
  get PUBLIC_PROBE_TIMEOUT_MS() { return PUBLIC_PROBE_TIMEOUT_MS; },
  get PUBLIC_PROBE_RETRIES() { return PUBLIC_PROBE_RETRIES; },
  get PUBLIC_PROBE_RETRY_DELAY_MS() { return PUBLIC_PROBE_RETRY_DELAY_MS; },
  get PUBLIC_PROBE_INTERVAL_MS() { return PUBLIC_PROBE_INTERVAL_MS; },
  get CREDENTIAL_CHECK_INTERVAL_MS() { return CREDENTIAL_CHECK_INTERVAL_MS; },
  get DEVTUNNEL_MAX_EXPIRATION() { return DEVTUNNEL_MAX_EXPIRATION; },
  get DEVTUNNEL_RENEWAL_INTERVAL_MS() { return DEVTUNNEL_RENEWAL_INTERVAL_MS; },
  get HOST_HEADER_MODE_PASSTHROUGH() { return HOST_HEADER_MODE_PASSTHROUGH; },
  get HOST_HEADER_MODE_DEFAULT() { return HOST_HEADER_MODE_DEFAULT; },
  get defaultExecFile() { return defaultExecFile; }, get defaultSpawn() { return defaultSpawn; },
  get command() { return command; }, get normalizeLoginProvider() { return normalizeLoginProvider; },
  get loginProviderArgs() { return loginProviderArgs; },
  get loginProviderLabel() { return loginProviderLabel; }, get setupDir() { return setupDir; },
  get managedStatePath() { return managedStatePath; }, get loginStatePath() { return loginStatePath; },
  get installStatePath() { return installStatePath; }, get logsDir() { return logsDir; },
  get loadManagedTunnelState() { return loadManagedTunnelState; },
  get writeManagedTunnelState() { return writeManagedTunnelState; },
  get loadLoginProcessState() { return loadLoginProcessState; },
  get writeLoginProcessState() { return writeLoginProcessState; },
  get writeInstallProcessState() { return writeInstallProcessState; },
  get loadKeepAwakeState() { return loadKeepAwakeState; }, get pidIsRunning() { return pidIsRunning; },
  get managedTunnelDesiredRunning() { return managedTunnelDesiredRunning; },
  get pinnedHostTunnelId() { return pinnedHostTunnelId; },
  get clusterPinFallback() { return clusterPinFallback; },
  get censusDevTunnelHosts() { return censusDevTunnelHosts; },
  get preflightDevTunnelHostCensus() { return preflightDevTunnelHostCensus; },
  get adoptOrReapTunnelHosts() { return adoptOrReapTunnelHosts; },
  get maybeAdoptDevTunnelHost() { return maybeAdoptDevTunnelHost; },
  get inspectManagedTunnelProcess() { return inspectManagedTunnelProcess; },
  get normalizeTunnelId() { return normalizeTunnelId; },
  get withManagedTunnelLease() { return withManagedTunnelLease; },
  get appendManagedTunnelHostEvent() { return appendManagedTunnelHostEvent; },
  get watchDevTunnelHostOutput() { return watchDevTunnelHostOutput; },
  get normalizeHostHeaderMode() { return normalizeHostHeaderMode; },
  get managedTunnelAcceptsDefaultHostHeaders() { return managedTunnelAcceptsDefaultHostHeaders; },
  get managedTunnelProcessUsable() { return managedTunnelProcessUsable; },
  get hostStartFailureText() { return hostStartFailureText; },
  get isHeaderPassthroughHostFailure() { return isHeaderPassthroughHostFailure; },
  get devTunnelHostArgs() { return devTunnelHostArgs; },
  get devTunnelAccessListArgs() { return devTunnelAccessListArgs; },
  get devTunnelUpdateArgs() { return devTunnelUpdateArgs; },
  get devTunnelPrivateAccessResetArgs() { return devTunnelPrivateAccessResetArgs; },
  get devTunnelAccessDeleteArgs() { return devTunnelAccessDeleteArgs; },
  get devTunnelAnonymousConnectAccessArgs() { return devTunnelAnonymousConnectAccessArgs; },
  get isoAfter() { return isoAfter; },
  get microsoftTunnelTunnelRenewalDue() { return microsoftTunnelTunnelRenewalDue; },
  get microsoftTunnelAccessRenewalDue() { return microsoftTunnelAccessRenewalDue; },
  get microsoftTunnelRenewalDue() { return microsoftTunnelRenewalDue; },
  get inspectKeepAwakeProcess() { return inspectKeepAwakeProcess; },
  get killProcessTree() { return killProcessTree; },
  get getMicrosoftDevTunnelKeepAwakeStatus() { return getMicrosoftDevTunnelKeepAwakeStatus; },
  get enableMicrosoftDevTunnelKeepAwake() { return enableMicrosoftDevTunnelKeepAwake; },
  get disableMicrosoftDevTunnelKeepAwake() { return disableMicrosoftDevTunnelKeepAwake; },
  get setMicrosoftDevTunnelKeepAwake() { return setMicrosoftDevTunnelKeepAwake; },
  get reconcileMicrosoftDevTunnelKeepAwake() { return reconcileMicrosoftDevTunnelKeepAwake; },
  get annotateWatchdogState() { return annotateWatchdogState; },
  get managedTunnelAccessSummary() { return managedTunnelAccessSummary; },
  get normalizeMicrosoftTunnelAccessMode() { return normalizeMicrosoftTunnelAccessMode; },
  get microsoftTunnelPrivateAccessForced() { return microsoftTunnelPrivateAccessForced; },
  get resolveMicrosoftTunnelAccessMode() { return resolveMicrosoftTunnelAccessMode; },
  get persistManagedTunnelAccess() { return persistManagedTunnelAccess; },
  get persistManagedTunnelRenewal() { return persistManagedTunnelRenewal; },
  get parseDevTunnelAccessEntries() { return parseDevTunnelAccessEntries; },
  get hasAnonymousConnectAccess() { return hasAnonymousConnectAccess; },
  get anonymousConnectAccessIndices() { return anonymousConnectAccessIndices; },
  get inspectMicrosoftTunnelAccessUnderLease() { return inspectMicrosoftTunnelAccessUnderLease; },
  get createTunnelId() { return createTunnelId; },
  get parseDevTunnelUserShow() { return parseDevTunnelUserShow; },
  get parseDevTunnelUrls() { return parseDevTunnelUrls; },
  get parseDevTunnelLoginHints() { return parseDevTunnelLoginHints; },
  get devTunnelLoginError() { return devTunnelLoginError; },
  get isTunnelOwnershipError() { return isTunnelOwnershipError; },
  get parseDevTunnelBrowserAuthUrl() { return parseDevTunnelBrowserAuthUrl; },
  get DEVTUNNEL_MIN_VERSION() { return DEVTUNNEL_MIN_VERSION; },
  get parseDevTunnelVersion() { return parseDevTunnelVersion; },
  get devTunnelVersionAtLeast() { return devTunnelVersionAtLeast; },
  get openProcessLogStream() { return openProcessLogStream; },
  get resetProcessLogFiles() { return resetProcessLogFiles; }, get readLogTail() { return readLogTail; },
  get processProgressFromState() { return processProgressFromState; },
  get getMicrosoftDevTunnelProgress() { return getMicrosoftDevTunnelProgress; },
  get openLoginUrl() { return openLoginUrl; }, get detectLoginStatus() { return detectLoginStatus; },
  get checkMicrosoftDevTunnelLoginStatus() { return checkMicrosoftDevTunnelLoginStatus; },
}, 'cccccccccccccccccfffffffffffffffffffcccccccccccffffffffffffffffffffffffffffffffffffffffcffffffffff');
}; // @a4-epilogue-end
