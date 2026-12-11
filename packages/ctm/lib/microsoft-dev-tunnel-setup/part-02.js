// @a4-section microsoft-dev-tunnel-setup/part-02 -- moved verbatim from ../microsoft-dev-tunnel-setup.js (V lines 1057-2073) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let DEVTUNNEL_MAX_EXPIRATION, DEVTUNNEL_MIN_VERSION, DEVTUNNEL_RENEWAL_INTERVAL_MS, HOST_EVENT_LIMIT,
  HOST_HEADER_MODE_PASSTHROUGH, HOST_READY_TIMEOUT_MS, LOG_TAIL_BYTES, MAX_TRAFFIC_ENTRIES,
  PUBLIC_PROBE_RETRIES, PUBLIC_PROBE_RETRY_DELAY_MS, PUBLIC_PROBE_TIMEOUT_MS, SENSITIVE_QUERY_KEYS,
  anonymousConnectAccessIndices, attachedGroupOptions, classifyTunnelRequest, command, defaultExecFile,
  defaultSpawn, detectLoginStatus, devTunnelAccessDeleteArgs, devTunnelAccessListArgs,
  devTunnelAnonymousConnectAccessArgs, devTunnelHostArgs, devTunnelPrivateAccessResetArgs, devTunnelUpdateArgs,
  devTunnelVersionAtLeast, fs, getMicrosoftDevTunnelKeepAwakeStatus, getMicrosoftDevTunnelProgress,
  hasAnonymousConnectAccess, inspectManagedTunnelProcess, inspectMicrosoftTunnelAccess, installStatePath,
  isoAfter, killProcessTree, loadLoginProcessState, loadManagedTunnelState, loginProviderLabel,
  loginStateProvider, logsDir, managedStatePath, managedTunnelAcceptsDefaultHostHeaders,
  managedTunnelAccessSummary, managedTunnelDesiredRunning, maybeAdoptDevTunnelHost,
  microsoftTunnelAccessRenewalDue, microsoftTunnelTunnelRenewalDue, normalizeHostHeaderMode, normalizeTunnelId,
  openProcessLogStream, ownerTunnelPolicy, parseDevTunnelUrls, parseDevtunnelLimits, parseDevtunnelShow,
  parseTunnelEdgeRateLimit, path, persistManagedTunnelAccess, persistManagedTunnelRenewal, pinnedHostTunnelId,
  platformService, readLogTail, requestOrigin, resetProcessLogFiles, resolveMicrosoftTunnelAccessMode, setupDir,
  trafficEntries, watchDevTunnelHostOutput, writeInstallProcessState, writeManagedTunnelState;
srv.$mirrors({
  DEVTUNNEL_MAX_EXPIRATION: (v) => { DEVTUNNEL_MAX_EXPIRATION = v; },
  DEVTUNNEL_MIN_VERSION: (v) => { DEVTUNNEL_MIN_VERSION = v; },
  DEVTUNNEL_RENEWAL_INTERVAL_MS: (v) => { DEVTUNNEL_RENEWAL_INTERVAL_MS = v; },
  HOST_EVENT_LIMIT: (v) => { HOST_EVENT_LIMIT = v; },
  HOST_HEADER_MODE_PASSTHROUGH: (v) => { HOST_HEADER_MODE_PASSTHROUGH = v; },
  HOST_READY_TIMEOUT_MS: (v) => { HOST_READY_TIMEOUT_MS = v; }, LOG_TAIL_BYTES: (v) => { LOG_TAIL_BYTES = v; },
  MAX_TRAFFIC_ENTRIES: (v) => { MAX_TRAFFIC_ENTRIES = v; },
  PUBLIC_PROBE_RETRIES: (v) => { PUBLIC_PROBE_RETRIES = v; },
  PUBLIC_PROBE_RETRY_DELAY_MS: (v) => { PUBLIC_PROBE_RETRY_DELAY_MS = v; },
  PUBLIC_PROBE_TIMEOUT_MS: (v) => { PUBLIC_PROBE_TIMEOUT_MS = v; },
  SENSITIVE_QUERY_KEYS: (v) => { SENSITIVE_QUERY_KEYS = v; },
  anonymousConnectAccessIndices: (v) => { anonymousConnectAccessIndices = v; },
  attachedGroupOptions: (v) => { attachedGroupOptions = v; },
  classifyTunnelRequest: (v) => { classifyTunnelRequest = v; }, command: (v) => { command = v; },
  defaultExecFile: (v) => { defaultExecFile = v; }, defaultSpawn: (v) => { defaultSpawn = v; },
  detectLoginStatus: (v) => { detectLoginStatus = v; },
  devTunnelAccessDeleteArgs: (v) => { devTunnelAccessDeleteArgs = v; },
  devTunnelAccessListArgs: (v) => { devTunnelAccessListArgs = v; },
  devTunnelAnonymousConnectAccessArgs: (v) => { devTunnelAnonymousConnectAccessArgs = v; },
  devTunnelHostArgs: (v) => { devTunnelHostArgs = v; },
  devTunnelPrivateAccessResetArgs: (v) => { devTunnelPrivateAccessResetArgs = v; },
  devTunnelUpdateArgs: (v) => { devTunnelUpdateArgs = v; },
  devTunnelVersionAtLeast: (v) => { devTunnelVersionAtLeast = v; }, fs: (v) => { fs = v; },
  getMicrosoftDevTunnelKeepAwakeStatus: (v) => { getMicrosoftDevTunnelKeepAwakeStatus = v; },
  getMicrosoftDevTunnelProgress: (v) => { getMicrosoftDevTunnelProgress = v; },
  hasAnonymousConnectAccess: (v) => { hasAnonymousConnectAccess = v; },
  inspectManagedTunnelProcess: (v) => { inspectManagedTunnelProcess = v; },
  inspectMicrosoftTunnelAccess: (v) => { inspectMicrosoftTunnelAccess = v; },
  installStatePath: (v) => { installStatePath = v; }, isoAfter: (v) => { isoAfter = v; },
  killProcessTree: (v) => { killProcessTree = v; },
  loadLoginProcessState: (v) => { loadLoginProcessState = v; },
  loadManagedTunnelState: (v) => { loadManagedTunnelState = v; },
  loginProviderLabel: (v) => { loginProviderLabel = v; },
  loginStateProvider: (v) => { loginStateProvider = v; }, logsDir: (v) => { logsDir = v; },
  managedStatePath: (v) => { managedStatePath = v; },
  managedTunnelAcceptsDefaultHostHeaders: (v) => { managedTunnelAcceptsDefaultHostHeaders = v; },
  managedTunnelAccessSummary: (v) => { managedTunnelAccessSummary = v; },
  managedTunnelDesiredRunning: (v) => { managedTunnelDesiredRunning = v; },
  maybeAdoptDevTunnelHost: (v) => { maybeAdoptDevTunnelHost = v; },
  microsoftTunnelAccessRenewalDue: (v) => { microsoftTunnelAccessRenewalDue = v; },
  microsoftTunnelTunnelRenewalDue: (v) => { microsoftTunnelTunnelRenewalDue = v; },
  normalizeHostHeaderMode: (v) => { normalizeHostHeaderMode = v; },
  normalizeTunnelId: (v) => { normalizeTunnelId = v; },
  openProcessLogStream: (v) => { openProcessLogStream = v; },
  ownerTunnelPolicy: (v) => { ownerTunnelPolicy = v; }, parseDevTunnelUrls: (v) => { parseDevTunnelUrls = v; },
  parseDevtunnelLimits: (v) => { parseDevtunnelLimits = v; },
  parseDevtunnelShow: (v) => { parseDevtunnelShow = v; },
  parseTunnelEdgeRateLimit: (v) => { parseTunnelEdgeRateLimit = v; }, path: (v) => { path = v; },
  persistManagedTunnelAccess: (v) => { persistManagedTunnelAccess = v; },
  persistManagedTunnelRenewal: (v) => { persistManagedTunnelRenewal = v; },
  pinnedHostTunnelId: (v) => { pinnedHostTunnelId = v; }, platformService: (v) => { platformService = v; },
  readLogTail: (v) => { readLogTail = v; }, requestOrigin: (v) => { requestOrigin = v; },
  resetProcessLogFiles: (v) => { resetProcessLogFiles = v; },
  resolveMicrosoftTunnelAccessMode: (v) => { resolveMicrosoftTunnelAccessMode = v; },
  setupDir: (v) => { setupDir = v; }, trafficEntries: (v) => { trafficEntries = v; },
  watchDevTunnelHostOutput: (v) => { watchDevTunnelHostOutput = v; },
  writeInstallProcessState: (v) => { writeInstallProcessState = v; },
  writeManagedTunnelState: (v) => { writeManagedTunnelState = v; },
});
// @a4-prelude-end

async function detectManagedMicrosoftDevTunnel(options = {}) {
  const state = loadManagedTunnelState(options);
  if (!state) return { configured: false, running: false };
  const processInfo = await inspectManagedTunnelProcess(state, options);
  const desiredRunning = managedTunnelDesiredRunning(state);
  const acceptsDefaultHeaders = managedTunnelAcceptsDefaultHostHeaders(state, options);
  return {
    configured: true,
    desired_running: desiredRunning,
    running: !!processInfo.running,
    pid: state.pid || null,
    pid_running: !!processInfo.pid_running,
    process_verified: !!processInfo.process_verified,
    stale_pid: !!processInfo.stale_pid,
    process_state: processInfo.process_state || (processInfo.running ? 'verified' : 'absent'),
    header_passthrough: !!processInfo.header_passthrough,
    host_header_mode: state.host_header_mode || (processInfo.header_passthrough ? HOST_HEADER_MODE_PASSTHROUGH : ''),
    ...ownerTunnelPolicy.managedHostHeaderStatus(processInfo, acceptsDefaultHeaders),
    process_error: processInfo.process_error || '',
    tunnel_id: state.tunnel_id || '',
    origin: state.origin || '',
    mobile_url: state.mobile_url || '',
    inspect_url: state.inspect_url || '',
    log_path: state.log_path || '',
    error_log_path: state.error_log_path || '',
    run_command: state.run_command || '',
    started_at: state.started_at || '',
    stopped_at: state.stopped_at || '',
    last_restore_failed_at: state.last_restore_failed_at || '',
    restore_error: state.restore_error || '',
    last_watchdog_check_at: state.last_watchdog_check_at || '',
    last_watchdog_recovered_at: state.last_watchdog_recovered_at || '',
    watchdog_error: state.watchdog_error || '',
    header_passthrough_fallback: !!state.header_passthrough_fallback,
    header_passthrough_fallback_reason: state.header_passthrough_fallback_reason || '',
    access_mode: state.access_mode || (state.access && state.access.mode) || '',
    access: state.access || null,
    last_access_check_at: state.last_access_check_at || (state.access && state.access.checked_at) || '',
    last_access_renewed_at: state.last_access_renewed_at || (state.access && state.access.renewed_at) || '',
    next_access_renewal_at: state.next_access_renewal_at || (state.access && state.access.next_renewal_at) || '',
    access_expiration: state.access_expiration || (state.access && state.access.expiration) || '',
    access_error: state.access_error || (state.access && state.access.error) || '',
    last_tunnel_renewed_at: state.last_tunnel_renewed_at || '',
    next_tunnel_renewal_at: state.next_tunnel_renewal_at || '',
    tunnel_expiration: state.tunnel_expiration || '',
    tunnel_renewal_error: state.tunnel_renewal_error || '',
    // The persisted Dev Tunnels edge block (HTTP 429 account quota). Health reads this
    // instead of probing — each probe burns the same quota that is already exhausted.
    edge_block: state.edge_block || null,
    public_probe: state.public_probe || null, // Health reuses a fresh watchdog probe instead of re-probing
    // Microsoft's own account bandwidth meter, persisted by the watchdog. Health
    // reads it as a fallback block + usage line — available even while the host is down.
    account_limits: state.account_limits || null,
    // This tunnel's own byte totals from `devtunnel show -j`, persisted by the same
    // watchdog tick. Health reconciles the egress ledger against it (a silent-zero ledger becomes
    // a warning) and the ledger stores one vendor sample per read.
    vendor_meter: state.vendor_meter || null,
    management_backoff: state.management_backoff || null,
    host_events: Array.isArray(state.host_events) ? state.host_events : [],
    state_path: managedStatePath(options),
  };
}

function getTrafficInspection() {
  return {
    entries: trafficEntries.slice().reverse(),
    entries_total: trafficEntries.length,
    last_request_at: trafficEntries.length ? trafficEntries[trafficEntries.length - 1].at : '',
  };
}

// The probe never renders the mobile page; it only classifies the response. Probe /m/manifest.json
// instead of the /m/ HTML page: same route and tunnel auth as /m/, 1 KB instead of 28 KB of HTML;
// devtunnel quota design.
function microsoftDevTunnelProbeUrl(input = {}) {
  const managed = input.managed_tunnel && typeof input.managed_tunnel === 'object' ? input.managed_tunnel : {};
  const raw = managed.mobile_url || input.mobile_url || managed.origin || input.origin || '';
  if (!raw) return '';
  try {
    const url = new URL(raw);
    const hostname = url.hostname.toLowerCase();
    if (!hostname.endsWith('.devtunnels.ms')) return '';
    url.pathname = '/m/manifest.json';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

function microsoftDevTunnelProbeDiagnosis(status, wwwAuthenticate, location, headers, nowMs) {
  const auth = String(wwwAuthenticate || '');
  const redirect = String(location || '');
  if (status === 429) {
    const edgeBlock = parseTunnelEdgeRateLimit(headers, nowMs);
    return {
      diagnosis: 'tunnel_quota_blocked',
      blocked_by_tunnel_auth: false,
      ctm_reachable: false,
      edge_block: edgeBlock,
      message: `Microsoft Dev Tunnels is refusing requests to this tunnel (HTTP 429) until ${edgeBlock.blocked_until}.`,
    };
  }
  if (status === 401 && /(?:^|[\s,])tunnel(?:[\s,]|$)/i.test(auth)) {
    return {
      diagnosis: 'tunnel_auth_required',
      blocked_by_tunnel_auth: true,
      ctm_reachable: false,
      message: 'Microsoft Dev Tunnels is reachable and the private access gate is asking the browser to sign in before CTM receives the request.',
    };
  }
  if (status >= 300 && status < 400 && /(?:tunnels\.api\.visualstudio\.com\/auth|\/auth\/(?:github|microsoft|entra))/i.test(redirect)) {
    return {
      diagnosis: 'tunnel_auth_required',
      blocked_by_tunnel_auth: true,
      ctm_reachable: false,
      message: 'Microsoft Dev Tunnels redirected the browser to tunnel authorization before CTM received the request.',
    };
  }
  if (status >= 200 && status < 300) {
    return {
      diagnosis: 'ctm_reachable',
      blocked_by_tunnel_auth: false,
      ctm_reachable: true,
      message: 'The tunnel URL reached CTM from this Mac.',
    };
  }
  return {
    diagnosis: status ? 'unexpected_http_status' : 'no_http_status',
    blocked_by_tunnel_auth: false,
    ctm_reachable: false,
    message: status
      ? `The tunnel URL responded with HTTP ${status}; CTM did not confirm a normal mobile page response.`
      : 'The tunnel URL did not return an HTTP status.',
  };
}

async function probeMicrosoftDevTunnelPublicAccess(input = {}, options = {}) {
  const url = microsoftDevTunnelProbeUrl(input);
  const checkedAt = new Date().toISOString();
  if (!url) {
    return {
      ok: false,
      checked: false,
      checked_at: checkedAt,
      diagnosis: 'not_configured',
      reachable: false,
      ctm_reachable: false,
      blocked_by_tunnel_auth: false,
      message: 'No Microsoft tunnel URL is configured yet.',
    };
  }

  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      checked: false,
      checked_at: checkedAt,
      url,
      diagnosis: 'probe_unsupported',
      reachable: false,
      ctm_reachable: false,
      blocked_by_tunnel_auth: false,
      message: 'This Node runtime cannot run the Microsoft tunnel URL check because fetch is unavailable.',
    };
  }

  const timeoutMs = Number(options.timeoutMs || PUBLIC_PROBE_TIMEOUT_MS);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller ? controller.signal : undefined,
      headers: {
        Accept: 'text/html',
        'Cache-Control': 'no-cache',
        'X-Tunnel-Skip-AntiPhishing-Page': '1', 'X-CTM-Self-Probe': '1', // Ledger class self-probe
      },
    });
    try {
      if (response && response.body && typeof response.body.cancel === 'function') {
        const cancelled = response.body.cancel();
        if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});
      }
    } catch {}
    const status = Number(response && response.status || 0);
    const responseHeaders = response && response.headers ? response.headers : null;
    const wwwAuthenticate = responseHeaders && typeof responseHeaders.get === 'function'
      ? String(responseHeaders.get('www-authenticate') || '')
      : '';
    const location = responseHeaders && typeof responseHeaders.get === 'function'
      ? String(responseHeaders.get('location') || '')
      : '';
    const diagnosis = microsoftDevTunnelProbeDiagnosis(status, wwwAuthenticate, location, responseHeaders,
      typeof options.now === 'function' ? options.now() : undefined);
    return {
      ok: true,
      checked: true,
      checked_at: checkedAt,
      url,
      status,
      status_text: String(response && response.statusText || ''),
      reachable: true,
      www_authenticate: wwwAuthenticate.slice(0, 160),
      location: location ? location.split('?')[0].slice(0, 240) : '',
      anti_phishing_skipped: true,
      ...diagnosis,
    };
  } catch (err) {
    const aborted = err && err.name === 'AbortError';
    return {
      ok: false,
      checked: true,
      checked_at: checkedAt,
      url,
      diagnosis: aborted ? 'timeout' : 'network_error',
      reachable: false,
      ctm_reachable: false,
      blocked_by_tunnel_auth: false,
      error: String(err?.message || err || 'Microsoft tunnel URL check failed.').slice(0, 500),
      message: aborted
        ? 'The Microsoft tunnel URL check timed out before CTM could be reached.'
        : 'The Microsoft tunnel URL could not be reached from this Mac.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function _probeRetryDelay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, Number(ms) || 0));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

// Probe the public URL, but tolerate transient failures: a still-alive host that briefly can't be
// reached (laptop just woke, relay mid-reconnect) self-heals on the SAME url within a few seconds.
// Retry with backoff before the caller force-restarts (which would roll the relay cluster and change
// the URL). Returns early the moment a probe is conclusive — reachable, or genuinely auth-gated.
// `retries` is the TOTAL number of attempts (>=1). Only used on the host-is-alive path.
async function probeMicrosoftDevTunnelPublicAccessWithRetries(input = {}, options = {}) {
  const retries = Math.max(1, Math.floor(Number(options.probeRetries) || PUBLIC_PROBE_RETRIES));
  const delayMs = Math.max(0, Number(options.probeRetryDelayMs ?? PUBLIC_PROBE_RETRY_DELAY_MS));
  let probe = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    probe = await probeMicrosoftDevTunnelPublicAccess(input, options);
    // Conclusive outcomes — no point retrying. An edge 429 (tunnel_quota_blocked) is the
    // MOST conclusive of all: every further probe just burns the same rate limit budget.
    if (probe.ctm_reachable || probe.blocked_by_tunnel_auth || probe.diagnosis === 'tunnel_quota_blocked') {
      return { ...probe, probe_attempts: attempt };
    }
    if (attempt < retries) await _probeRetryDelay(delayMs);
  }
  return { ...(probe || {}), probe_attempts: retries };
}

function clearMicrosoftDevTunnelTraffic() {
  trafficEntries.splice(0, trafficEntries.length);
  return getTrafficInspection();
}

function sanitizeRequestPath(reqUrl) {
  try {
    const u = new URL(reqUrl, 'http://base.invalid');
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) u.searchParams.set(key, '[redacted]');
    }
    return u.pathname + u.search;
  } catch {
    return String(reqUrl || '').replace(/([?&](?:claim|secret|token|ctm_token|code|state)=)[^&\s]+/gi, '$1[redacted]').slice(0, 500);
  }
}

function recordMicrosoftDevTunnelTraffic(req, res, options = {}) {
  let host = String(req.headers.host || '').toLowerCase();
  const origin = requestOrigin(req);
  if (origin) {
    host = new URL(origin).host.toLowerCase() || host;
  }
  if (!host.includes('.devtunnels.ms')) return;

  const started = Date.now();
  res.once('finish', () => {
    const entry = {
      at: new Date().toISOString(),
      method: req.method || '',
      path: sanitizeRequestPath(req.url || ''),
      status: res.statusCode || 0,
      duration_ms: Math.max(0, Date.now() - started),
      host: host.slice(0, 160),
      // The CLASS of the arriving Host
      // (public/loopback/other), so the Access page can show which mode the tunnel runs in.
      host_seen: classifyTunnelRequest(req).hostSeen,
      user_agent: String(req.headers['user-agent'] || '').slice(0, 220),
      remote_address: String(req.socket?.remoteAddress || '').slice(0, 100),
    };
    trafficEntries.push(entry);
    if (trafficEntries.length > MAX_TRAFFIC_ENTRIES) {
      trafficEntries.splice(0, trafficEntries.length - MAX_TRAFFIC_ENTRIES);
    }
  });
}

async function detectMicrosoftDevTunnelSetup(options = {}) {
  const execFile = options.execFile || defaultExecFile;
  let version = '';
  try {
    const versionResult = await execFile('devtunnel', ['--version'], {
      encoding: 'utf8',
      timeout: options.timeoutMs || 2500,
      maxBuffer: 256 * 1024,
      env: options.env || process.env,
    });
    version = String(versionResult?.stdout || versionResult?.stderr || '').trim().split(/\r?\n/)[0];
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        installed: false,
        available: false,
        signed_in: false,
        error_code: 'devtunnel_cli_missing',
        error: 'Microsoft devtunnel CLI is not installed or not on PATH.',
        commands: microsoftDevTunnelCommands(options),
        managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
        keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
        traffic: getTrafficInspection(),
      };
    }
  }

  const login = await detectLoginStatus(options);
  let managed = await detectManagedMicrosoftDevTunnel(options);
  if (login.signed_in && managed.tunnel_id) {
    const access = await inspectMicrosoftTunnelAccess(managed.tunnel_id, {
      ...options,
      accessMode: managed.access_mode || managed.access?.mode || options.accessMode || options.access_mode,
    });
    managed = {
      ...managed,
      access,
      access_mode: access.mode,
      last_access_check_at: access.checked_at,
      access_error: access.error || '',
    };
  }
  return {
    installed: login.installed !== false,
    available: login.installed !== false && !!login.signed_in,
    signed_in: !!login.signed_in,
    account: login.account || null,
    login_provider: login.provider || loginStateProvider(loadLoginProcessState(options) || {}),
    login_provider_label: login.provider_label || loginProviderLabel(login.provider || loginStateProvider(loadLoginProcessState(options) || {})),
    version,
    min_version: DEVTUNNEL_MIN_VERSION,
    version_ok: version ? devTunnelVersionAtLeast(version) !== false : null,
    origin: managed.origin || '',
    mobile_url: managed.mobile_url || '',
    inspect_url: managed.inspect_url || '',
    tunnel_id: managed.tunnel_id || '',
    port: Number(options.port || 3456),
    protocol: 'http',
    managed_tunnel: managed,
    keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
    traffic: getTrafficInspection(),
    commands: microsoftDevTunnelCommands(options),
  };
}

async function installMicrosoftDevTunnelCli(options = {}) {
  const before = await detectMicrosoftDevTunnelSetup(options);
  const needsUpgrade = before.installed && before.version_ok === false;
  if (before.installed && !needsUpgrade) {
    return {
      ok: true,
      already_installed: true,
      installed: true,
      setup: before,
    };
  }

  const plan = platformService.planCliInstall('devtunnel', options);
  if (!plan.supported) {
    return {
      ok: false,
      error_code: 'devtunnel_install_unsupported',
      error: plan.reason || 'Automatic Microsoft Dev Tunnels install is not supported on this platform.',
      setup: before,
    };
  }

  const cmd = needsUpgrade ? plan.upgrade_command : plan.command;
  const execFile = options.execFile || defaultExecFile;
  try {
    await execFile(cmd.file, cmd.args, {
      encoding: 'utf8',
      timeout: options.installTimeoutMs || options.commandTimeoutMs || 300000,
      maxBuffer: 5 * 1024 * 1024,
    });
  } catch (err) {
    return {
      ok: false,
      error_code: err?.code === 'ENOENT' ? (plan.method === 'homebrew' ? 'homebrew_missing' : 'devtunnel_install_failed') : 'devtunnel_install_failed',
      error: String(err?.stderr || err?.message || err || 'Microsoft Dev Tunnels install failed.').slice(0, 1000),
      setup: before,
    };
  }

  const after = await detectMicrosoftDevTunnelSetup(options);
  return {
    ok: !!after.installed,
    already_installed: false,
    installed: !!after.installed,
    error_code: after.installed ? '' : 'devtunnel_install_not_detected',
    error: after.installed ? '' : `The devtunnel installer (${plan.method}) finished, but CTM still cannot find the devtunnel CLI on PATH.`,
    setup: after,
  };
}

async function startMicrosoftDevTunnelInstall(options = {}) {
  const before = await detectMicrosoftDevTunnelSetup(options);
  // Installed AND new enough → nothing to do. Installed but OUTDATED falls
  // through to a `brew upgrade` so macOS-26 browser-auth works (see
  // DEVTUNNEL_MIN_VERSION). Only the upgrade path treats an already-installed CLI
  // as actionable.
  const needsUpgrade = before.installed && before.version_ok === false;
  if (before.installed && !needsUpgrade) {
    return {
      ok: true,
      already_installed: true,
      install: { running: false, already_installed: true, command: microsoftDevTunnelCommands(options).install.display },
      progress: getMicrosoftDevTunnelProgress(options),
      setup: before,
    };
  }

  const plan = platformService.planCliInstall('devtunnel', options);
  if (!plan.supported) {
    return {
      ok: false,
      error_code: 'devtunnel_install_unsupported',
      error: plan.reason || 'Automatic Microsoft Dev Tunnels install is not supported on this platform.',
      progress: getMicrosoftDevTunnelProgress(options),
      setup: before,
    };
  }

  const cmd = needsUpgrade ? plan.upgrade_command : plan.command;
  const fsImpl = options.fs || fs;
  fsImpl.mkdirSync(setupDir(options), { recursive: true, mode: 0o700 });
  fsImpl.mkdirSync(logsDir(options), { recursive: true, mode: 0o700 });
  const logPath = path.join(logsDir(options), 'devtunnel-install.log');
  const errorLogPath = path.join(logsDir(options), 'devtunnel-install.err');
  resetProcessLogFiles([logPath, errorLogPath], options);
  const spawn = options.spawn || defaultSpawn;
  const child = spawn(cmd.file, cmd.args, {
    cwd: setupDir(options),
    ...attachedGroupOptions({ platform: options.platform }),
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = openProcessLogStream(fsImpl, logPath);
  const err = openProcessLogStream(fsImpl, errorLogPath);
  let state = {
    pid: child && child.pid ? child.pid : null,
    running: !!(child && child.pid),
    command: cmd.display,
    log_path: logPath,
    error_log_path: errorLogPath,
    started_at: new Date().toISOString(),
  };
  writeInstallProcessState(state, options);
  function update(partial) {
    state = { ...state, ...partial };
    writeInstallProcessState(state, options);
  }
  if (child.stdout) child.stdout.on('data', (chunk) => { if (out && !out.destroyed) out.write(String(chunk || '')); });
  if (child.stderr) child.stderr.on('data', (chunk) => { if (err && !err.destroyed) err.write(String(chunk || '')); });
  child.once('error', (spawnErr) => {
    update({ running: false, error: String(spawnErr?.message || spawnErr || 'Install failed').slice(0, 800), finished_at: new Date().toISOString() });
    try { if (out) out.end(); } catch {}
    try { if (err) err.end(); } catch {}
  });
  child.once('exit', (code, signal) => {
    update({ running: false, exit_code: code, signal: signal || '', finished_at: new Date().toISOString() });
    try { if (out) out.end(); } catch {}
    try { if (err) err.end(); } catch {}
  });

  return {
    ok: true,
    already_installed: false,
    install: { ...state, state_path: installStatePath(options) },
    progress: getMicrosoftDevTunnelProgress(options),
    setup: before,
  };
}

function microsoftDevTunnelCommands(options = {}) {
  const port = Number(options.port || 3456);
  const installPlan = platformService.planCliInstall('devtunnel', options);
  return {
    install: installPlan.supported
      ? command(installPlan.command.file, installPlan.command.args)
      : command('devtunnel', ['--help']),
    login: command('devtunnel', ['user', 'login', '-g']),
    device_login: command('devtunnel', ['user', 'login', '-g', '-d']),
    microsoft_device_login: command('devtunnel', ['user', 'login', '-e', '-d']),
    logout: command('devtunnel', ['user', 'logout']),
    access_private_reset: command('devtunnel', devTunnelPrivateAccessResetArgs('TUNNELID', { port })),
    access_ctm_authenticated: command('devtunnel', devTunnelAnonymousConnectAccessArgs('TUNNELID', { port })),
    renew_tunnel: command('devtunnel', devTunnelUpdateArgs('TUNNELID', { port })),
    host_temporary: command('devtunnel', [
      'host',
      '-p', String(port),
      '--protocol', 'http',
      '--expiration', DEVTUNNEL_MAX_EXPIRATION,
      '--host-header', 'unchanged',
      '--origin-header', 'unchanged',
    ]),
    host_temporary_fallback: command('devtunnel', [
      'host',
      '-p', String(port),
      '--protocol', 'http',
      '--expiration', DEVTUNNEL_MAX_EXPIRATION,
    ]),
  };
}

async function execDevTunnel(args, options = {}) {
  const execFile = options.execFile || defaultExecFile;
  return execFile('devtunnel', args, {
    encoding: 'utf8',
    timeout: options.commandTimeoutMs || 15000,
    maxBuffer: 2 * 1024 * 1024,
    // PATH pass-through — see detectLoginStatus above. This is the single
    // choke point almost every tunnel-management command (create/access/port)
    // goes through, so fixing it here covers applyMicrosoftDevTunnelSetup's
    // whole pipeline.
    env: options.env || process.env,
  });
}

// Devtunnel quota design: read Microsoft's OWN account bandwidth meter. Unlike the
// edge block (only visible while a probe can run), this works while the host is down — it is the
// one truth that explains "Rate limit exceeded" restores. Any failure returns null so a missing
// or older CLI never breaks the watchdog.
async function readMicrosoftAccountLimits(options = {}) {
  try {
    const result = await execDevTunnel(['limits', '-j'], options);
    return parseDevtunnelLimits(result?.stdout || result?.stderr || '', typeof options.now === 'function' ? options.now() : Date.now());
  } catch {
    // REPORT/HANDLE: a limits read is best-effort telemetry; absence must not fail the tick.
    return null;
  }
}

// Microsoft's own per-tunnel byte meter (`devtunnel show <id> -j`) — the one number
// that cannot be silently zero; health reconciles CTM's ledger against it. Failure or unparseable
// output returns null (caller keeps its previous value) and is REPORTED once per distinct failure.
let lastVendorMeterError = '';

async function readMicrosoftTunnelMeter(tunnelId, options = {}) {
  const id = String(tunnelId || '').trim();
  if (!id) return null;
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const report = (text) => {
    const message = String(text || 'devtunnel show failed').slice(0, 300);
    if (message === lastVendorMeterError) return;
    lastVendorMeterError = message;
    const warn = typeof options.warn === 'function' ? options.warn : console.warn;
    warn('[devtunnel] vendor meter read failed:', message);
  };
  try {
    const result = await execDevTunnel(['show', id, '-j'], options);
    const meter = parseDevtunnelShow(result?.stdout || result?.stderr || '', nowMs);
    if (!meter) {
      report(`unparseable devtunnel show output for ${id}`);
      return null;
    }
    lastVendorMeterError = '';
    return meter;
  } catch (err) {
    report(err?.stderr || err?.message || err);
    return null;
  }
}

function ignoreAlreadyExists(err) {
  const text = String(`${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`);
  return /already\s+exists|conflict/i.test(text);
}

async function ensurePrivateConnectAccess(tunnelId, options = {}) {
  const checkedAt = new Date().toISOString();
  const listArgs = devTunnelAccessListArgs(tunnelId, options);
  let listError = '';
  try {
    const list = await execDevTunnel(listArgs, options);
    const hasAnonymous = hasAnonymousConnectAccess(list?.stdout || list?.stderr || '');
    if (!hasAnonymous) {
      const access = managedTunnelAccessSummary({
        already_configured: true,
        checked_at: checkedAt,
      }, options);
      persistManagedTunnelAccess(tunnelId, access, options);
      return access;
    }
  } catch (err) {
    listError = String(err?.stderr || err?.message || err || 'Could not list Microsoft tunnel access.').slice(0, 500);
    // Older CLI builds and transient service errors can make listing fail. The
    // reset below is still safe: it returns the port to Dev Tunnels defaults.
  }

  try {
    await execDevTunnel(devTunnelPrivateAccessResetArgs(tunnelId, options), options);
    const access = managedTunnelAccessSummary({
      reset: true,
      anonymous_removed: !listError,
      list_error: listError,
      checked_at: checkedAt,
    }, options);
    persistManagedTunnelAccess(tunnelId, access, options);
    return access;
  } catch (err) {
    const message = String(err?.stderr || err?.message || err || 'Could not reset Microsoft tunnel access to private.').slice(0, 800);
    const access = managedTunnelAccessSummary({
      checked_at: checkedAt,
      list_error: listError,
      error: message,
    }, options);
    persistManagedTunnelAccess(tunnelId, access, options);
    throw err;
  }
}

async function renewCtmAuthenticatedConnectAccess(tunnelId, accessListBody, options = {}) {
  const checkedAt = new Date().toISOString();
  const indices = anonymousConnectAccessIndices(accessListBody);
  // Delete descending so the CLI's zero-based indices do not shift underneath us.
  for (const index of indices.slice().sort((a, b) => b - a)) {
    await execDevTunnel(devTunnelAccessDeleteArgs(tunnelId, index, options), options);
  }
  await execDevTunnel(devTunnelAnonymousConnectAccessArgs(tunnelId, options), options);
  const access = managedTunnelAccessSummary({
    mode: 'ctm_authenticated',
    renewed: true,
    renewed_at: checkedAt,
    expiration: String(options.anonymousAccessExpiration || options.anonymous_access_expiration || DEVTUNNEL_MAX_EXPIRATION),
    next_renewal_at: isoAfter(checkedAt, DEVTUNNEL_RENEWAL_INTERVAL_MS),
    checked_at: checkedAt,
  }, options);
  persistManagedTunnelAccess(tunnelId, access, options);
  return access;
}

async function ensureCtmAuthenticatedConnectAccess(tunnelId, options = {}) {
  const checkedAt = new Date().toISOString();
  const listArgs = devTunnelAccessListArgs(tunnelId, options);
  let listError = '';
  let body = '';
  try {
    const list = await execDevTunnel(listArgs, options);
    body = list?.stdout || list?.stderr || '';
  } catch (err) {
    listError = String(err?.stderr || err?.message || err || 'Could not list Microsoft tunnel access.').slice(0, 500);
    // Listing can fail on older CLI builds or transient service errors. Try to
    // establish the narrow connect-only rule; CTM still owns application auth.
  }
  const hasAnonymous = hasAnonymousConnectAccess(body);
  if (hasAnonymous) {
    const state = loadManagedTunnelState(options) || {};
    const renewalDue = options.renewAccess === true || options.renew_access === true || microsoftTunnelAccessRenewalDue(state, options);
    if (renewalDue) {
      return await renewCtmAuthenticatedConnectAccess(tunnelId, body, options);
    }
    const access = managedTunnelAccessSummary({
      mode: 'ctm_authenticated',
      already_configured: true,
      renewal_due: false,
      checked_at: checkedAt,
    }, options);
    persistManagedTunnelAccess(tunnelId, access, options);
    return access;
  }

  try {
    await execDevTunnel(devTunnelAnonymousConnectAccessArgs(tunnelId, options), options);
    const access = managedTunnelAccessSummary({
      mode: 'ctm_authenticated',
      created: true,
      renewed_at: checkedAt,
      expiration: String(options.anonymousAccessExpiration || options.anonymous_access_expiration || DEVTUNNEL_MAX_EXPIRATION),
      next_renewal_at: isoAfter(checkedAt, DEVTUNNEL_RENEWAL_INTERVAL_MS),
      list_error: listError,
      checked_at: checkedAt,
    }, options);
    persistManagedTunnelAccess(tunnelId, access, options);
    return access;
  } catch (err) {
    if (ignoreAlreadyExists(err)) {
      const access = managedTunnelAccessSummary({
        mode: 'ctm_authenticated',
        already_configured: true,
        renewal_due: false,
        list_error: listError,
        checked_at: checkedAt,
      }, options);
      persistManagedTunnelAccess(tunnelId, access, options);
      return access;
    }
    const message = String(err?.stderr || err?.message || err || 'Could not enable CTM-authenticated Microsoft tunnel access.').slice(0, 800);
    const access = managedTunnelAccessSummary({
      mode: 'ctm_authenticated',
      checked_at: checkedAt,
      list_error: listError,
      error: message,
    }, options);
    persistManagedTunnelAccess(tunnelId, access, options);
    throw err;
  }
}

async function ensureMicrosoftTunnelConnectAccess(tunnelId, options = {}) {
  const accessMode = resolveMicrosoftTunnelAccessMode(options.input || {}, options);
  // Default is the app-gated (ctm_authenticated) anonymous-connect ACE so the
  // phone PWA + WebSocket can reach CTM; CTM's own passkey/device-token auth is
  // the gate. Only take the private path when private was a deliberate opt-in
  // (resolveMicrosoftTunnelAccessMode already migrated stale persisted private
  // back to ctm_authenticated).
  if (accessMode === 'private_microsoft') {
    return ensurePrivateConnectAccess(tunnelId, { ...options, accessMode: 'private_microsoft' });
  }
  return ensureCtmAuthenticatedConnectAccess(tunnelId, { ...options, accessMode: 'ctm_authenticated' });
}

async function resetMicrosoftDevTunnelPrivateAccessUnderLease(input = {}, options = {}) {
  // This is the explicit, deliberate "switch to private" action, so it carries the
  // private opt-in flag — otherwise the follow-up detect/inspect would resolve the
  // mode without it and migrate the just-set private back to the app-gated default.
  const mergedOptions = {
    ...options,
    accessMode: 'private_microsoft',
    allowPrivateAccess: true,
    input: { ...(options.input || {}), ...(input || {}), access_mode: 'private_microsoft' },
  };
  const state = loadManagedTunnelState(mergedOptions) || {};
  const tunnelId = normalizeTunnelId(input.tunnel_id || input.tunnelId || state.tunnel_id || '');
  if (!tunnelId) {
    return {
      ok: false,
      error_code: 'microsoft_tunnel_missing',
      error: 'No managed Microsoft Dev Tunnel exists yet.',
      setup: await detectMicrosoftDevTunnelSetup(mergedOptions).catch(() => null),
    };
  }
  const login = await detectLoginStatus(mergedOptions);
  if (login.installed === false || !login.signed_in) {
    return {
      ok: false,
      error_code: login.installed === false ? 'devtunnel_cli_missing' : 'microsoft_tunnel_sign_in_required',
      error: login.installed === false
        ? 'Microsoft devtunnel CLI is not installed or not on PATH.'
        : 'Sign in to Microsoft Dev Tunnels on this Mac before resetting tunnel access.',
      setup: await detectMicrosoftDevTunnelSetup(mergedOptions).catch(() => null),
    };
  }
  try {
    const access = await ensurePrivateConnectAccess(tunnelId, mergedOptions);
    const managed = await detectManagedMicrosoftDevTunnel(mergedOptions);
    return {
      ok: true,
      tunnel_id: tunnelId,
      access,
      managed_tunnel: { ...managed, access },
      setup: await detectMicrosoftDevTunnelSetup(mergedOptions),
    };
  } catch (err) {
    return {
      ok: false,
      error_code: 'microsoft_tunnel_private_reset_failed',
      error: String(err?.stderr || err?.message || err || 'Could not reset Microsoft tunnel access to private.').slice(0, 800),
      setup: await detectMicrosoftDevTunnelSetup(mergedOptions).catch(() => null),
    };
  }
}

async function renewPersistentTunnelExpiration(tunnelId, options = {}) {
  const checkedAt = new Date().toISOString();
  try {
    await execDevTunnel(devTunnelUpdateArgs(tunnelId, options), options);
    const renewal = {
      ok: true,
      renewed: true,
      renewed_at: checkedAt,
      expiration: String(options.tunnelExpiration || options.tunnel_expiration || DEVTUNNEL_MAX_EXPIRATION),
      next_renewal_at: isoAfter(checkedAt, DEVTUNNEL_RENEWAL_INTERVAL_MS),
      error: '',
    };
    persistManagedTunnelRenewal(tunnelId, renewal, options);
    return renewal;
  } catch (err) {
    const renewal = {
      ok: false,
      renewed: false,
      checked_at: checkedAt,
      expiration: String(options.tunnelExpiration || options.tunnel_expiration || DEVTUNNEL_MAX_EXPIRATION),
      error: String(err?.stderr || err?.message || err || 'Could not renew Microsoft tunnel expiration.').slice(0, 800),
    };
    persistManagedTunnelRenewal(tunnelId, renewal, options);
    return renewal;
  }
}

function createdTunnelRenewal(options = {}) {
  const checkedAt = new Date().toISOString();
  return {
    ok: true,
    created: true,
    renewed: true,
    renewed_at: checkedAt,
    expiration: String(options.tunnelExpiration || options.tunnel_expiration || DEVTUNNEL_MAX_EXPIRATION),
    next_renewal_at: isoAfter(checkedAt, DEVTUNNEL_RENEWAL_INTERVAL_MS),
    error: '',
  };
}

async function ensurePersistentTunnel(tunnelId, options = {}) {
  const previousState = loadManagedTunnelState(options) || {};
  let created = false;
  try {
    await execDevTunnel(['create', tunnelId, '--expiration', String(options.tunnelExpiration || options.tunnel_expiration || DEVTUNNEL_MAX_EXPIRATION)], options);
    created = true;
  } catch (err) {
    if (!ignoreAlreadyExists(err)) throw err;
  }
  const renewalDue = options.renewTunnel === true || options.renew_tunnel === true || microsoftTunnelTunnelRenewalDue(previousState, options);
  const tunnelRenewal = created ? createdTunnelRenewal(options) : (renewalDue ? await renewPersistentTunnelExpiration(tunnelId, options) : {
    ok: true,
    renewed: false,
    expiration: previousState.tunnel_expiration || String(options.tunnelExpiration || options.tunnel_expiration || DEVTUNNEL_MAX_EXPIRATION),
    renewed_at: previousState.last_tunnel_renewed_at || '',
    next_renewal_at: previousState.next_tunnel_renewal_at || '',
    error: previousState.tunnel_renewal_error || '',
  });
  try {
    await execDevTunnel(['port', 'create', tunnelId, '-p', String(options.port || 3456), '--protocol', 'http'], options);
  } catch (err) {
    if (!ignoreAlreadyExists(err)) {
      try {
        await execDevTunnel(['port', 'update', tunnelId, '-p', String(options.port || 3456), '--protocol', 'http'], options);
      } catch (updateErr) {
        if (!ignoreAlreadyExists(updateErr)) throw err;
      }
    }
  }
  // Fault-isolate access configuration from tunnel exposure. A transient
  // `devtunnel access` failure must NOT abort hosting the tunnel — CTM's app-layer
  // auth still gates every request, and a missing ACE at worst costs a one-time
  // sign-in, never a full outage. Surface the error in the access summary instead.
  let access;
  try {
    const accessRenewalDue = options.renewAccess === true || options.renew_access === true || microsoftTunnelAccessRenewalDue(previousState, options);
    access = await ensureMicrosoftTunnelConnectAccess(tunnelId, { ...options, renewAccess: accessRenewalDue });
  } catch (err) {
    access = managedTunnelAccessSummary({
      mode: resolveMicrosoftTunnelAccessMode(options.input || {}, options),
      checked_at: new Date().toISOString(),
      error: String(err?.stderr || err?.message || err || 'tunnel access configuration failed').slice(0, 800),
    }, options);
  }
  return { access, tunnel_renewal: tunnelRenewal };
}

function waitForHostReady(child, logStreams, options = {}) {
  const port = Number(options.port || 3456);
  const timeoutMs = Number(options.hostReadyTimeoutMs || HOST_READY_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    let combined = '';
    let settled = false;
    function readyError(message) {
      const tail = combined.trim().slice(-1200);
      const err = new Error(message);
      err.host_log_tail = tail;
      return err;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const urls = parseDevTunnelUrls(combined, port, { requireDelimiter: true });
      if (urls.origin || urls.origin_url) resolve(urls);
      else reject(readyError('devtunnel host started but did not print a tunnel URL yet. Check the devtunnel log.'));
    }, timeoutMs);
    function onData(chunk, stream) {
      const text = chunk ? String(chunk) : '';
      combined += text;
      if (stream && !stream.destroyed) stream.write(text);
      const urls = parseDevTunnelUrls(combined, port, { requireDelimiter: true });
      if ((urls.origin || urls.origin_url) && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(urls);
      }
    }
    if (child.stdout) child.stdout.on('data', (chunk) => onData(chunk, logStreams.out));
    if (child.stderr) child.stderr.on('data', (chunk) => onData(chunk, logStreams.err));
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(readyError(`devtunnel host exited before becoming ready (${code}).`));
    });
  });
}

async function startMicrosoftDevTunnelHostAttempt(tunnelId, options = {}) {
  // Singleton-by-census gate: every spawn path funnels through here.
  const adopted = await maybeAdoptDevTunnelHost(tunnelId, options);
  if (adopted) return ownerTunnelPolicy.validateAdoptedHost(adopted, options);
  const hostHeaderMode = normalizeHostHeaderMode(options.hostHeaderMode || options.host_header_mode);
  const fsImpl = options.fs || fs;
  fsImpl.mkdirSync(setupDir(options), { recursive: true, mode: 0o700 });
  try { fsImpl.chmodSync(setupDir(options), 0o700); } catch {}
  const logDir = logsDir(options);
  fsImpl.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  try { fsImpl.chmodSync(logDir, 0o700); } catch {}
  const logPath = path.join(logDir, `${tunnelId}.devtunnel.log`);
  const errorLogPath = path.join(logDir, `${tunnelId}.devtunnel.err`);
  resetProcessLogFiles([logPath, errorLogPath], options);
  const args = devTunnelHostArgs(pinnedHostTunnelId(tunnelId, loadManagedTunnelState(options) || {}, options), { hostHeaderMode });
  const spawn = options.spawn || defaultSpawn;
  const child = spawn('devtunnel', args, {
    cwd: setupDir(options),
    ...attachedGroupOptions({ platform: options.platform }),
    // PATH pass-through — see detectLoginStatus/execDevTunnel above.
    env: { ...process.env, ...(options.env || {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = openProcessLogStream(fsImpl, logPath);
  const err = openProcessLogStream(fsImpl, errorLogPath);
  let urls;
  try {
    urls = await waitForHostReady(child, { out, err }, options);
    ownerTunnelPolicy.assertPublishedOrigin({ savedState: loadManagedTunnelState(options) || {}, selectedTunnelId: tunnelId, observedURLs: urls, options });
  } catch (hostErr) {
    killProcessTree(child && child.pid, options);
    const tail = [
      readLogTail(logPath, options),
      readLogTail(errorLogPath, options),
    ].filter(Boolean).join('\n').slice(-LOG_TAIL_BYTES);
    if (tail && !hostErr.host_log_tail) hostErr.host_log_tail = tail;
    hostErr.host_header_mode = hostHeaderMode;
    try { if (out) out.end(); } catch {}
    try { if (err) err.end(); } catch {}
    throw hostErr;
  }
  const runCommand = command('devtunnel', args).display;
  const tunnelRenewal = options.tunnelRenewal || options.tunnel_renewal || {};
  const lastTunnelRenewedAt = tunnelRenewal.renewed_at || '';
  const accessRenewedAt = options.access && (options.access.renewed_at || (options.access.created ? options.access.checked_at : '')) || '';
  const previousEvents = (() => {
    try {
      const prev = loadManagedTunnelState(options);
      return prev && Array.isArray(prev.host_events) ? prev.host_events : [];
    } catch { return []; }
  })();
  const startedAtIso = new Date().toISOString();
  const state = {
    pid: child && child.pid ? child.pid : null,
    tunnel_id: tunnelId,
    desired_running: true,
    origin: urls.origin,
    mobile_url: urls.mobile_url,
    inspect_url: urls.inspect_url,
    log_path: logPath,
    error_log_path: errorLogPath,
    run_command: runCommand,
    host_header_mode: hostHeaderMode,
    header_passthrough: hostHeaderMode === HOST_HEADER_MODE_PASSTHROUGH,
    header_passthrough_fallback: !!options.headerPassthroughFallback,
    header_passthrough_fallback_reason: options.headerPassthroughFallbackReason || '',
    started_at: startedAtIso,
    stopped_at: '',
    last_restore_failed_at: '',
    restore_error: '',
    host_events: [...previousEvents, { at: startedAtIso, type: 'host_started', detail: urls.origin || '' }].slice(-HOST_EVENT_LIMIT),
    access_mode: options.access && options.access.mode || '',
    access: options.access || null,
    last_access_check_at: options.access && options.access.checked_at || '',
    last_access_renewed_at: accessRenewedAt,
    next_access_renewal_at: options.access && options.access.next_renewal_at || '',
    access_expiration: options.access && options.access.expiration || '',
    access_error: options.access && options.access.error || '',
    last_tunnel_renewed_at: lastTunnelRenewedAt,
    next_tunnel_renewal_at: tunnelRenewal.next_renewal_at || '',
    tunnel_expiration: tunnelRenewal.expiration || '',
    tunnel_renewal_error: tunnelRenewal.error || '',
  };
  writeManagedTunnelState(state, options);
  watchDevTunnelHostOutput(child, options);
  return { configured: true, running: !!state.pid, started: true, ...state, state_path: managedStatePath(options) };
}
// @a4-epilogue-begin
srv.$provide({
  get detectManagedMicrosoftDevTunnel() { return detectManagedMicrosoftDevTunnel; },
  get getTrafficInspection() { return getTrafficInspection; },
  get microsoftDevTunnelProbeUrl() { return microsoftDevTunnelProbeUrl; },
  get microsoftDevTunnelProbeDiagnosis() { return microsoftDevTunnelProbeDiagnosis; },
  get probeMicrosoftDevTunnelPublicAccess() { return probeMicrosoftDevTunnelPublicAccess; },
  get probeMicrosoftDevTunnelPublicAccessWithRetries() { return probeMicrosoftDevTunnelPublicAccessWithRetries; },
  get clearMicrosoftDevTunnelTraffic() { return clearMicrosoftDevTunnelTraffic; },
  get sanitizeRequestPath() { return sanitizeRequestPath; },
  get recordMicrosoftDevTunnelTraffic() { return recordMicrosoftDevTunnelTraffic; },
  get detectMicrosoftDevTunnelSetup() { return detectMicrosoftDevTunnelSetup; },
  get installMicrosoftDevTunnelCli() { return installMicrosoftDevTunnelCli; },
  get startMicrosoftDevTunnelInstall() { return startMicrosoftDevTunnelInstall; },
  get microsoftDevTunnelCommands() { return microsoftDevTunnelCommands; },
  get execDevTunnel() { return execDevTunnel; },
  get readMicrosoftAccountLimits() { return readMicrosoftAccountLimits; },
  get readMicrosoftTunnelMeter() { return readMicrosoftTunnelMeter; },
  get resetMicrosoftDevTunnelPrivateAccessUnderLease() { return resetMicrosoftDevTunnelPrivateAccessUnderLease; },
  get ensurePersistentTunnel() { return ensurePersistentTunnel; },
  get startMicrosoftDevTunnelHostAttempt() { return startMicrosoftDevTunnelHostAttempt; },
}, 'fffffffffffffffffff');
}; // @a4-epilogue-end
