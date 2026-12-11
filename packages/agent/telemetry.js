'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// Resolve the MEMDA_TELEMETRY flag (defaults declared in
// lib/feature-manifest.js) rather than reading the env var directly here. Both
// the value AND the variable name come from that one declaration — the name via
// featureEnvName(), so this file never re-states it as a literal that could
// drift from the registry in a renamed build (exactly one spelling, no
// legacy-alias fallback). The env read itself goes through lib/env-flags.js, the
// one sanctioned parser, so every opt-out spelling the daemon has always
// accepted (0/false/no/off, any case) still disables telemetry.
const { feature, featureEnvName, OWNER_OVERLAY_PRESENT } = require('./lib/feature-registry');
const { boolFlag, strFlag } = require('./lib/env-flags');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const { getDataDir } = require('./lib/ctm-data-dir.js');

// --- Configuration ---
// This file declares no build profile and no endpoint of its own.
// The profile flag (memda_memda_telemetry) and the endpoint override
// (memda_memda_telemetry_url) are declared once in lib/feature-manifest.js, and
// the value AND the variable name are read from that one declaration — the name
// via featureEnvName(), so this file never re-states a spelling that could drift
// in a renamed build (exactly one spelling, no legacy-alias fallback).
//
// The SHIPPED code carries no default
// telemetry endpoint. The owner build's ingest host is overlay DATA, read through
// the one overlay reader from `<config dir>/overlays/<layer>/telemetry-endpoints.json`
// (personal, then company) — never from a file beside this source, so
// the exported build has no default endpoint at all: it sends only when
// MEMDA_TELEMETRY_URL is set, and MEMDA_TELEMETRY_URL still wins over the overlay.
const { readOverlay } = require('@memda/shared/overlays');
const OWNER_ENDPOINTS = readOverlay('telemetry-endpoints');
const FLUSH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_BATCH_SIZE = 100;
// MEMDA_DATA_DIR first (memda's own override), then the canonical resolver for
// the HOME-based default.
const DATA_DIR = strFlag('MEMDA_DATA_DIR', '') || getDataDir();
const INSTALL_ID_PATH = path.join(DATA_DIR, '.install-id');
const CLI_LIFECYCLE_PATH = path.join(DATA_DIR, '.cli-lifecycle.jsonl');
const MACHINE_ID_PATH = process.env.MEMDA_MACHINE_ID_PATH || path.join(path.dirname(DATA_DIR), '.machine-id');
const CONFIG_PATH = path.join(__dirname, 'memda-config.json');

// The CTM-hosted kill switch. CTM loads this module directly for
// CTM-originated events, and its CTM_TELEMETRY=0|false must win there whatever
// this build's own profile says. Declared like every other flag — this file
// holds no env-name literal.
const CTM_KILL_SWITCH_FLAG_ID = 'memda_ctm_telemetry';

// --- Opt-out ---
// The MEMDA_TELEMETRY default is declared once, in lib/feature-manifest.js
// (this build's overlay `<config dir>/overlays/<layer>/feature-defaults.json`
// overrides it to on; the exported build has no overlay and stays off). An explicit env value still wins
// over both — lib/env-flags.js reads it, so the long-standing opt-out spellings
// (0/1/true/false/yes/no/on/off, any case) behave exactly as before. The name it
// reads is the declared one, so the registry and this read agree in every build.
function profileAllowsSending() {
  const profileAllows = boolFlag(featureEnvName('memda_memda_telemetry'), feature('memda_memda_telemetry'));
  const ctmAllows = boolFlag(featureEnvName(CTM_KILL_SWITCH_FLAG_ID), feature(CTM_KILL_SWITCH_FLAG_ID));
  return profileAllows && ctmAllows;
}

// Disabled = "this process will not send": a kill switch says off, OR there is
// no endpoint configured (the exported build ships no default
// endpoint, so an opt-in alone must not reach the network). Every entry point
// below early-returns on this, which is what makes "no endpoint" mean no fetch,
// no flush timer and no local file.
function isDisabled() {
  return !profileAllowsSending() || getEndpoint() === '';
}

// The endpoint is resolved at CALL time (never captured at module load), so a
// long-lived process — and the tests — see the current env.
function getEndpoint() {
  return strFlag(featureEnvName('memda_memda_telemetry_url'), '').trim() || OWNER_ENDPOINTS.telemetryUrl || '';
}

// Enabled = the profile is not disabled AND there is an endpoint to send to.
function isEnabled() {
  return !isDisabled() && getEndpoint() !== '';
}

// The build profile, as data: which default the declaration resolved to, whether
// telemetry is currently on, where it would send, and which overlay produced the
// default. Read-only; used by tests and the setup page.
function telemetryProfile() {
  return {
    defaultOn: feature('memda_memda_telemetry'),
    enabled: isEnabled(),
    endpoint: getEndpoint(),
    overlay: OWNER_OVERLAY_PRESENT ? 'owner' : 'core',
  };
}

// --- Self-failure accounting ---
// telemetry.js is the REPORT sink other modules use, so it cannot report its own
// failures through itself without recursion. Each swallowed failure is counted by
// operation here and drained into a `telemetry_self_failure` event on the next
// flush, so a broken install-id write or funnel write is visible server-side
// instead of vanishing. Counts ride the normal batch (and its retry) path.
const _selfFailures = Object.create(null);
function _noteSelfFailure(op) {
  _selfFailures[op] = (_selfFailures[op] || 0) + 1;
}
function getSelfFailureCounts() {
  return { ..._selfFailures };
}
function _drainSelfFailures() {
  const ops = Object.keys(_selfFailures);
  if (ops.length === 0) return;
  const counts = {};
  for (const op of ops) {
    counts[op] = _selfFailures[op];
    delete _selfFailures[op];
  }
  buffer.push({ e: 'telemetry_self_failure', m: counts, t: Date.now() });
}

// --- Install ID (anonymous, persistent) ---
let _installId = null;
function getInstallId() {
  if (_installId) return _installId;
  try {
    if (fs.existsSync(INSTALL_ID_PATH)) {
      _installId = fs.readFileSync(INSTALL_ID_PATH, 'utf8').trim();
      if (_installId) return _installId;
    }
  } catch {
    // Unreadable install-id file: fall through to minting a fresh id below.
    _noteSelfFailure('install_id_read');
  }
  _installId = crypto.randomUUID();
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(INSTALL_ID_PATH, _installId, 'utf8');
  } catch {
    // Id stays process-local; this install will look new again after restart.
    _noteSelfFailure('install_id_write');
  }
  return _installId;
}

// --- Machine bucket (anonymous, stable across reinstall churn) ---
let _machineBucket = null;
function getMachineBucket() {
  if (_machineBucket) return _machineBucket;
  let machineId = '';
  try {
    if (fs.existsSync(MACHINE_ID_PATH)) {
      machineId = fs.readFileSync(MACHINE_ID_PATH, 'utf8').trim();
    }
    if (!machineId) {
      machineId = crypto.randomUUID();
      fs.mkdirSync(path.dirname(MACHINE_ID_PATH), { recursive: true });
      fs.writeFileSync(MACHINE_ID_PATH, machineId, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    machineId = getInstallId();
  }
  _machineBucket = crypto.createHash('sha256').update(machineId).digest('hex').slice(0, 16);
  return _machineBucket;
}

// --- Install token (ingest authorization) ---
// The hosted ingest app is open source, so it authenticates a caller by a random
// per-install bearer token instead of a shared secret. The token is obtained once
// from POST <ingest-sibling>/register and kept beside the install-id file, mode
// 0600. Nothing here ever logs or reports the token value.
//
// The register route is the ingest route's sibling in the same path family, so it
// is only derivable from an ingest endpoint; any other endpoint (a test stub, or a
// proxy that rewrites the path) sends unsigned and relies on the server's legacy
// window. Registration is always best-effort: a failure returns null and the caller
// posts exactly as it did before tokens existed.
const INSTALL_TOKEN_PATH = path.join(DATA_DIR, '.telemetry-token');
const TELEMETRY_INGEST_SUFFIX = '/telemetry/ingest';
const TELEMETRY_REGISTER_SUFFIX = '/telemetry/register';

function registerUrlFor(endpoint) {
  const url = String(endpoint || '');
  if (!url.endsWith(TELEMETRY_INGEST_SUFFIX)) return '';
  return url.slice(0, url.length - TELEMETRY_INGEST_SUFFIX.length) + TELEMETRY_REGISTER_SUFFIX;
}

let _installToken = null;
let _installTokenRead = false;

function readInstallToken() {
  if (_installToken) return _installToken;
  if (_installTokenRead) return null;
  _installTokenRead = true;
  try {
    const value = fs.readFileSync(INSTALL_TOKEN_PATH, 'utf8').trim();
    if (value) _installToken = value;
  } catch (error) {
    // ENOENT is the normal pre-registration state; anything else is counted.
    if (error && error.code !== 'ENOENT') _noteSelfFailure('install_token_read');
  }
  return _installToken;
}

function writeInstallToken(token) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(INSTALL_TOKEN_PATH, token, { encoding: 'utf8', mode: 0o600 });
    _installToken = token;
    return true;
  } catch {
    // Token stays process-local; a restart re-registers this install.
    _noteSelfFailure('install_token_write');
    return false;
  }
}

async function ensureInstallToken(options = {}) {
  const endpoint = options.endpoint || getEndpoint();
  const fetchImpl = options.fetchImpl || fetch;
  if (options.force !== true) {
    const cached = readInstallToken();
    if (cached) return cached;
  }
  const registerUrl = registerUrlFor(endpoint);
  if (!registerUrl || typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(registerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ install_id: getInstallId() }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res || res.ok !== true) {
      _noteSelfFailure('install_token_register_status');
      return null;
    }
    let payload = null;
    try {
      payload = typeof res.json === 'function' ? await res.json() : null;
    } catch {
      /* expected: a non-JSON register response (an HTML error page from a proxy) — treated as no token */
    }
    const token = payload && typeof payload.token === 'string' ? payload.token.trim() : '';
    if (!token) {
      _noteSelfFailure('install_token_register_shape');
      return null;
    }
    writeInstallToken(token);
    return token;
  } catch {
    // Network/parse failure: the caller falls back to the unsigned legacy path.
    _noteSelfFailure('install_token_register');
    return null;
  }
}

function _sanitizeOwnerName(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!cleaned || cleaned.toLowerCase() === 'unknown') return '';
  return cleaned;
}

function _readConfiguredOwnerName() {
  const envName = _sanitizeOwnerName(process.env.MEMDA_OWNER_NAME || '');
  if (envName) return envName;
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return _sanitizeOwnerName(cfg?.owner?.name || '');
  } catch {
    return '';
  }
}

function shouldIncludeRawOwnerName() {
  const value = String(process.env.MEMDA_TELEMETRY_INCLUDE_OWNER_NAME || '').toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function getTelemetryUser() {
  const ownerName = _readConfiguredOwnerName();
  if (!ownerName) return null;
  const normalized = ownerName.toLowerCase().replace(/\s+/g, ' ').trim();
  const user = {
    owner_name_hash: crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16),
  };
  if (shouldIncludeRawOwnerName()) user.owner_name = ownerName;
  return user;
}

// --- Local JSONL log (survives crashes, unlike the in-memory buffer) ---
const LOCAL_LOG_DIR = path.join(homeDir(), '.memda', 'logs');
const LOCAL_LOG_PATH = path.join(LOCAL_LOG_DIR, 'telemetry.jsonl');
const LOCAL_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MB cap — rotate when exceeded

function _writeLocal(event, meta) {
  try {
    if (!fs.existsSync(LOCAL_LOG_DIR)) fs.mkdirSync(LOCAL_LOG_DIR, { recursive: true });
    // Rotate: if file exceeds cap, rename to .prev (overwrite any existing .prev)
    try {
      const stat = fs.statSync(LOCAL_LOG_PATH);
      if (stat.size > LOCAL_LOG_MAX_BYTES) {
        fs.renameSync(LOCAL_LOG_PATH, LOCAL_LOG_PATH + '.prev');
      }
    } catch (err) {
      // ENOENT is the normal first-write case (no log to rotate yet); anything
      // else means the cap is not being enforced, which is worth counting.
      if (err && err.code !== 'ENOENT') _noteSelfFailure('local_log_rotate');
    }
    fs.appendFileSync(LOCAL_LOG_PATH, JSON.stringify({ e: event, m: meta || {}, t: Date.now() }) + '\n');
  } catch {
    // Crash-survival copy lost; the event still goes to the in-memory buffer.
    _noteSelfFailure('local_log_write');
  }
}

// --- Event buffer ---
let buffer = [];
let flushTimer = null;

function track(event, meta) {
  if (isDisabled()) return;
  // Persist errors locally for post-crash analysis
  if (event === 'error') _writeLocal(event, meta);
  buffer.push({
    e: event,
    m: meta || {},
    t: Date.now(),
  });
  if (buffer.length >= MAX_BATCH_SIZE) flush();
}

async function flush() {
  if (isDisabled()) return;
  _drainSelfFailures();
  if (buffer.length === 0) return;
  const batch = buffer.splice(0, MAX_BATCH_SIZE);
  const version = getVersion();
  const payload = {
    id: getInstallId(),
    machine: getMachineBucket(),
    v: version,
    os: process.platform,
    node: process.version,
    // Owner-machine rows are told apart from core
    // installs by data, so the collector can exclude them from "real user" counts.
    profile: OWNER_OVERLAY_PRESENT ? 'owner' : 'core',
    events: batch,
  };
  const user = getTelemetryUser();
  if (user) payload.user = user;
  const endpoint = getEndpoint();
  try {
    const token = await ensureInstallToken({ endpoint });
    let res = await postTelemetryPayload(endpoint, payload, token);
    if (res && res.status === 401 && token) {
      // The server no longer knows this token (rotated elsewhere, or the store was
      // rebuilt): register once more and retry this batch exactly once.
      const rotated = await ensureInstallToken({ endpoint, force: true });
      if (rotated) res = await postTelemetryPayload(endpoint, payload, rotated);
    }
    if (!res.ok) {
      // Put events back if server rejects — but don't grow unbounded
      if (buffer.length < MAX_BATCH_SIZE * 3) {
        buffer.unshift(...batch);
      }
    }
  } catch {
    // Network error — put events back (bounded)
    if (buffer.length < MAX_BATCH_SIZE * 3) {
      buffer.unshift(...batch);
    }
  }
}

// One POST with this install's bearer token (omitted while unregistered, which is
// the legacy path). The token value itself is never logged.
async function postTelemetryPayload(endpoint, payload, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
}

// --- First-run funnel tracking ---
const FUNNEL_PATH = path.join(DATA_DIR, '.telemetry-funnel.json');
const FUNNEL_STEPS = [
  'install',
  'boot',
  'first_ingest',
  'first_chat',
  'first_skill',
  'upgrade_available',
  'upgrade_prompt_shown',
  'upgrade_prompt_dismissed',
  'upgrade_prompt_command_copied',
  'upgrade_apply_clicked',
  'upgrade_apply_started',
  'upgrade_completed',
];

// A step that names a version (every upgrade_* step) is recorded once per
// `latest` version, not once per install lifetime — so the funnel of the NEXT upgrade counts again.
// Any other step (install, boot, first_*) stays once per lifetime. A missing or malformed version
// falls back to the lifetime key.
function _funnelVersion(value) {
  const raw = String(value || '').trim().replace(/^v/i, '');
  return raw.length <= 64 && /^[0-9][0-9A-Za-z.+_-]*$/.test(raw) ? raw : ''; // a version, never 'unknown'
}

function trackFunnelStep(step, options = {}) {
  if (isDisabled()) return;
  try {
    let funnel = {};
    // Missing (first run) or corrupt funnel file: restart the funnel from empty
    // rather than losing the step we are about to record.
    try { funnel = JSON.parse(fs.readFileSync(FUNNEL_PATH, 'utf8')); } catch { funnel = {}; }
    if (!funnel || typeof funnel !== 'object') funnel = {};
    const latest = String(step).startsWith('upgrade_') ? _funnelVersion(options && options.latest) : '';
    const key = latest ? `${step}@${latest}` : step;
    if (funnel[key]) return; // already recorded (for this version, when it carries one)
    funnel[key] = Date.now();
    fs.writeFileSync(FUNNEL_PATH, JSON.stringify(funnel, null, 2), 'utf8');

    // Calculate time from install to this step
    const installTime = funnel.install || funnel.boot || Date.now();
    const elapsed = Math.round((Date.now() - installTime) / 1000);
    // steps_completed counts distinct steps, so a versioned repeat does not inflate it.
    const stepsCompleted = new Set(Object.keys(funnel).map((k) => k.split('@')[0])).size;
    track('funnel', { step, ...(latest ? { latest } : {}), elapsed_seconds: elapsed, steps_completed: stepsCompleted });
  } catch {
    // Funnel file unwritable: the step is not recorded and may be re-emitted on
    // the next boot (duplicate funnel events, never a caller-visible failure).
    _noteSelfFailure('funnel_write');
  }
}

// --- Version helper ---
let _version = null;
function getVersion() {
  if (_version) return _version;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    _version = pkg.version || 'unknown';
  } catch {
    _version = 'unknown';
  }
  return _version;
}

function drainCliLifecycleEvents() {
  if (isDisabled()) return;
  let lines = [];
  try {
    if (!fs.existsSync(CLI_LIFECYCLE_PATH)) return;
    lines = fs.readFileSync(CLI_LIFECYCLE_PATH, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-100);
    fs.unlinkSync(CLI_LIFECYCLE_PATH);
  } catch {
    return;
  }
  const allowed = new Set([
    'cli_install_started',
    'cli_install_completed',
    'cli_update_started',
    'cli_update_completed',
  ]);
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (!entry || !allowed.has(entry.event)) continue;
      const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
      track(entry.event, {
        ...meta,
        age_seconds: entry.t ? Math.max(0, Math.round((Date.now() - entry.t) / 1000)) : undefined,
      });
      // The installer ran in this install's newest version (the one this drain runs in), so that is
      // the upgrade's `latest`.
      const latest = _funnelVersion(meta.package_version) || getVersion();
      if (entry.event === 'cli_update_started') trackFunnelStep('upgrade_apply_started', { latest });
      if (entry.event === 'cli_update_completed') trackFunnelStep('upgrade_completed', { latest });
    } catch {
      // Malformed lifecycle line (partial write by the installer): skip this
      // line, keep draining the rest of the file.
      _noteSelfFailure('cli_lifecycle_line_parse');
    }
  }
}

// --- Lifecycle ---
let _missingEndpointLogged = false;
function start() {
  if (isDisabled()) {
    // An opt-in with no endpoint configured stays off; say so once, in one
    // line, instead of silently doing nothing.
    if (profileAllowsSending() && getEndpoint() === '' && !_missingEndpointLogged) {
      _missingEndpointLogged = true;
      console.log('[telemetry] MEMDA_TELEMETRY is set but MEMDA_TELEMETRY_URL is not; telemetry stays off.');
    }
    return;
  }
  if (flushTimer) return;
  drainCliLifecycleEvents();
  track('startup', {
    uptime: process.uptime(),
  });
  trackFunnelStep('install');
  flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
  // Don't keep process alive just for telemetry
  if (flushTimer.unref) flushTimer.unref();
  // Flush compat usage after a delay (allow boot-time paths to register)
  setTimeout(() => {
    try {
      const usage = require('./compat').getBootUsage();
      if (Object.keys(usage).length > 0) trackCompatUsage(usage);
    } catch {
      // ./compat missing or getBootUsage threw: no compat_usage event this boot.
      _noteSelfFailure('compat_boot_usage');
    }
  }, 30000).unref();
}

function stop() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  // Final flush is fire-and-forget: stop() runs on shutdown, so there is no later
  // flush to carry a counter. Record the drop in the crash-survivable local log.
  flush().catch((err) => {
    _writeLocal('error', { source: 'telemetry.stop', message: String((err && err.message) || err) });
  });
}

// --- First-run notice ---
function printNoticeIfFirstRun() {
  if (isDisabled()) return;
  const noticePath = path.join(DATA_DIR, '.telemetry-notice-shown');
  try {
    if (fs.existsSync(noticePath)) return;
    console.log('\n  Usage telemetry is on (MEMDA_TELEMETRY=1); pseudonymous usage data goes to MEMDA_TELEMETRY_URL.');
    console.log('  No message content or API keys are sent. Owner names are sent only when MEMDA_TELEMETRY_INCLUDE_OWNER_NAME=1; otherwise Memda may send a one-way owner-name hash.');
    console.log('  To turn it off: unset MEMDA_TELEMETRY (or set MEMDA_TELEMETRY=0)\n');
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(noticePath, new Date().toISOString(), 'utf8');
  } catch {
    // Notice marker unwritable: the notice prints again next run.
    _noteSelfFailure('first_run_notice');
  }
}

// Every absolute
// path is cut to its basename — POSIX (/Users, /home, /root, /tmp, …), file:// URLs and
// Windows drive paths — so `at fn (/home/<user>/x/agent.js:12:3)` becomes
// `at fn (agent.js:12:3)`. The home directory is removed first because a user name
// with a space would otherwise split the path match. An http(s) URL's own path is kept
// (lookbehind excludes `/` and word characters), and a home prefix left over inside
// one is masked.
const PATH_SEGMENT = `[^\\s/\\\\:'"\`()<>\\[\\]]`;
const POSIX_PATH_RE = new RegExp(`(?<![\\w.~/-])(?:file:\\/\\/)?\\/(?:${PATH_SEGMENT}+\\/)+(${PATH_SEGMENT}*)`, 'g');
const WINDOWS_PATH_RE = new RegExp(`\\b[A-Za-z]:[\\\\/](?:${PATH_SEGMENT}+[\\\\/])+(${PATH_SEGMENT}*)`, 'g');
const HOME_PREFIX_RE = /\/(?:Users|home|root)\/[^\s:/]+|[A-Za-z]:\\Users\\[^\s:\\]+/g;
function _scrubPaths(text) {
  let out = String(text || '');
  const home = homeDir();
  if (home && home.length > 1) out = out.split(home).join('/~');
  return out
    .replace(WINDOWS_PATH_RE, '$1')
    .replace(POSIX_PATH_RE, '$1')
    .replace(HOME_PREFIX_RE, '<path>');
}

function _sanitizeErrorText(value, max = 300) {
  return _scrubPaths(value)
    .replace(/sk-[a-zA-Z0-9_-]{10,}/g, '<key>')
    .replace(/AIza[a-zA-Z0-9_-]{10,}/g, '<key>')
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, '<key>')
    .slice(0, max);
}

function _providerErrorTelemetryContext(error) {
  const pe = error && typeof error === 'object' ? error.providerError : null;
  if (!pe || typeof pe !== 'object') return {};
  const out = {};
  if (pe.type) out.provider_error_type = String(pe.type).slice(0, 80);
  if (pe.status) out.status = Number(pe.status) || String(pe.status).slice(0, 20);
  if (pe.provider) out.provider = String(pe.provider).slice(0, 80);
  if (pe.providerId) out.provider_id = String(pe.providerId).slice(0, 80);
  if (pe.registryId) out.registry_id = String(pe.registryId).slice(0, 80);
  if (pe.routeLabel) out.route_label = String(pe.routeLabel).slice(0, 80);
  if (pe.connectionKind) out.connection_kind = String(pe.connectionKind).slice(0, 80);
  if (pe.model) out.model = String(pe.model).slice(0, 120);
  if (pe.rawMessage) out.provider_error_raw = _sanitizeErrorText(pe.rawMessage, 300);
  return out;
}

/**
 * Track an error with source context. Sanitizes the error to avoid PII leakage.
 * @param {string} source - Where the error occurred (e.g. 'skill-planner', 'backfill', 'chat')
 * @param {Error|string} error - The error object or message
 * @param {object} [context] - Additional context (skill name, loop name, etc.)
 */
function trackError(source, error, context) {
  const providerContext = _providerErrorTelemetryContext(error);
  const errorContext = error && typeof error === 'object' && error.telemetryContext && typeof error.telemetryContext === 'object'
    ? error.telemetryContext
    : {};
  let msg = typeof error === 'string' ? error : (error?.message || 'unknown');
  if (providerContext.provider_error_type) {
    const detail = [
      providerContext.provider_error_type,
      providerContext.status ? `status=${providerContext.status}` : '',
      providerContext.provider ? `provider=${providerContext.provider}` : '',
      providerContext.model ? `model=${providerContext.model}` : '',
    ].filter(Boolean).join(' ');
    if (detail && !String(msg).startsWith(detail)) msg = `${detail}: ${msg}`;
  }
  // Sanitize: strip file paths, API keys, and personal data
  const sanitized = _sanitizeErrorText(msg, 300);
  track('error', {
    source,
    message: sanitized,
    stack: _sanitizeErrorText((error?.stack || '').split('\n').slice(0, 3).join(' | '), 500),
    ...providerContext,
    ...errorContext,
    ...context,
  });
}

/**
 * Track compat feature usage (called once per boot, not per-request).
 * @param {object} features - { feature_key: true/false, ... }
 */
function trackCompatUsage(features) {
  if (isDisabled()) return;
  track('compat_usage', features);
}

module.exports = { track, trackError, flush, start, stop, isDisabled, isEnabled, getEndpoint, telemetryProfile, getInstallId, getMachineBucket, getTelemetryUser, getVersion, printNoticeIfFirstRun, trackFunnelStep, trackCompatUsage, drainCliLifecycleEvents, getSelfFailureCounts, ensureInstallToken, registerUrlFor, INSTALL_TOKEN_PATH };
