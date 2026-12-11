'use strict';

//
// THE ROUTE SURFACE FOR THE ONE EGRESS-PROXY SETTING, and the in-memory home of the info-only egress
// check. Four thin routes over already-committed machinery — the setting is the transport `.env` key
// `CTM_EGRESS_PROXY` (lib/setup-network-config.js TRANSPORT_ENV_KEYS), the block is
// packages/shared/network/egress-proxy.js, detection is packages/shared/network/egress-detect.js:
//
//   GET  /api/egress/status  -> { resolution: { source, url /* credentials redacted */ }, check, applied }
//   POST /api/egress/check   -> the verifyEgress result (on demand)
//   POST /api/egress/detect  -> { candidates: [ …each with its loc ] } (proposes, never applies)
//   PUT  /api/egress/proxy   body { value: '<url>' | 'direct' | '' } -> { ok, applied, check }
//
// THE EGRESS CHECK IS INFORMATION ONLY. It never blocks, refuses or delays anything: the boot
// check is scheduled with `setImmediate` AFTER the listener is already up, and its promise is never
// awaited by a request path or by boot. It is ONE `GET` of `TRACE_URL` per check — no retries, no
// timers, no persistence (the IP and country are personal data; they live in memory only).
//
// THE HARD RULE. A user with no proxy sees no behaviour change except the passive UI row:
// every response here is a plain read of the same setting the transport writer already persists, and
// a process with no `CTM_EGRESS_PROXY` produces the pre-change env byte-for-byte (the gate is
// `egressProxyActive()` in the primitive, not a second predicate here).
//
// WHY `applied` SAYS 'restart_required'. A PUT updates the transport `.env` and the RUNNING
// process's env block, so every session spawned from now on inherits the new proxy with no restart —
// but this process's OWN Node egress is decided at process START (`NODE_USE_ENV_PROXY` set at
// runtime leaves undici and the default agent direct). `applied` therefore describes THIS process's
// egress, read from a snapshot of the process-start env; it turns 'live' only when the start env
// already carried a matching block, or when the runtime exposes `http.setGlobalProxyFromEnv`,
// which the PUT calls and hot-applies.
//
// WIRING: `register()` alone is a complete wiring (the lib/api/brand-window-routes.js idiom): the boot
// site is server/init/03.js (`S.egressApi = require(...); S.egressApi.register();` plus the deferred
// `scheduleBootCheck()` subscription — init/03 is required BEFORE init/06 builds `S._listenerServers`,
// so it waits for `listening` the way server/init/05.js:288 does). The module therefore carries its own
// bounded body reader and JSON writer, and needs nothing injected to work — which is also what
// tools/generate-route-golden.js exercises when it requires every lib/api/*.js and calls `register()`.

const http = require('node:http');

const { registerApiRoutes } = require('../api-router');
const flags = require('../env-flags');
const {
  parseProxyUrl,
  resolveEgressProxy,
  egressEnv,
  verifyEgress,
} = require('@memda/shared/network/egress-proxy');

const SETTING_KEY = 'CTM_EGRESS_PROXY';
// The 7 keys `egressEnv()` emits — the block a PUT merges into `process.env` so future spawns carry it.
const PROXY_ENV_KEYS = Object.freeze([
  'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
]);
// The four spellings Node's env-proxy switch reads, in its own order.
const URL_ENV_KEYS = Object.freeze(['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY']);

const MAX_BODY_BYTES = 16 * 1024;
const INVALID_JSON_BODY = 'invalid_json_body';
const REQUEST_BODY_TOO_LARGE = 'request_body_too_large';
const DEFAULT_CHECK_TIMEOUT_MS = 5000;

// The process-START env proxy block, captured ONCE at module load — before any PUT can mutate
// `process.env` — because `applied` must describe the egress THIS process actually started with.
// `strFlag` is the registered reader (tools/flag-lint.js forbids a raw `process.env.CTM_*` read);
// the four URL spellings and the switch are read directly because they are not CTM_*/MEMDA_* keys.
const START_ENV = Object.freeze(_snapshotStartEnv());

function _snapshotStartEnv(env = process.env) {
  const out = {};
  for (const key of PROXY_ENV_KEYS) out[key] = typeof env[key] === 'string' ? env[key] : '';
  out[SETTING_KEY] = flags.strFlag(SETTING_KEY, '');
  return out;
}

// Test/DI seams. Nothing on the boot path populates these, so production runs the real fetch, the real
// detection probe and the real transport writer.
let _seams = {
  fetchImpl: null,        // a fetch-compatible impl handed to verifyEgress (never the real network in tests)
  candidateFetchImpl: null, // per-candidate verify fetch; null falls back to fetchImpl
  traceUrl: null,         // rewrite TRACE_URL to a local stub trace server
  timeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
  envPath: null,          // transport.env path override
  detect: null,           // detectProxyCandidates override
  writeEnvTransportConfig: null,
};

// The last verifyEgress result, in memory only (never persisted). `null` until a check has run.
let _lastCheck = null;
// Set true only when the runtime hot-applied the block — the ONE case a PUT is 'live' for THIS
// process even though the start env did not carry it.
let _hotApplied = false;
let _bootStarted = false;

/** The optional DI seam (nothing on the boot path calls it; the defaults are the production paths). */
function configure(deps = {}) {
  _seams = {
    ..._seams,
    // An explicit `null` clears a seam (so a test can drop an earlier stub); `undefined` keeps it.
    fetchImpl: deps.fetchImpl === undefined ? _seams.fetchImpl : deps.fetchImpl,
    candidateFetchImpl: deps.candidateFetchImpl === undefined ? _seams.candidateFetchImpl : deps.candidateFetchImpl,
    traceUrl: deps.traceUrl === undefined ? _seams.traceUrl : deps.traceUrl,
    timeoutMs: Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : _seams.timeoutMs,
    envPath: deps.envPath === undefined ? _seams.envPath : deps.envPath,
    detect: deps.detect === undefined ? _seams.detect : deps.detect,
    writeEnvTransportConfig: typeof deps.writeEnvTransportConfig === 'function' ? deps.writeEnvTransportConfig : _seams.writeEnvTransportConfig,
  };
}

/** The raw setting, read through the registered flag seam (never a raw `process.env.CTM_*` read). */
function currentSetting() {
  return String(flags.strFlag(SETTING_KEY, '') || '').trim();
}

/**
 * The resolution, or a degraded `{proxy:null, source:'invalid'}` for a stored value `parseProxyUrl`
 * refuses (a hand-edited `.env`). A GET must answer in every state, so this never throws.
 */
function currentResolution() {
  const raw = currentSetting();
  try {
    return resolveEgressProxy({ settingValue: raw, env: process.env });
  } catch (error) {
    return { proxy: null, source: 'invalid', raw, error: (error && error.code) || 'egress_proxy_invalid' };
  }
}

/** The username stays and the password is masked as •••; the secret never leaves the server. */
function redactedUrl(resolution) {
  if (!resolution || !resolution.proxy) return null;
  const { proxy } = resolution;
  const base = `${proxy.protocol}//${proxy.host}:${proxy.port}`;
  if (!proxy.hasAuth) return base;
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^@/]*)@/.exec(String(resolution.raw || ''));
  const user = match ? match[1].split(':')[0] : '';
  return `${proxy.protocol}//${user}:•••@${proxy.host}:${proxy.port}`;
}

/** A normalized proxy URL from any of the four env spellings, or null. */
function _envProxyUrl(env) {
  for (const key of URL_ENV_KEYS) {
    const value = env && env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** True only while the START env's switch is on AND its block is exactly the resolved proxy. */
function _startEnvIsLive(resolution) {
  if (String(START_ENV.NODE_USE_ENV_PROXY || '') !== '1') return false;
  const startUrl = _envProxyUrl(START_ENV);
  if (!startUrl) return false;
  if (!resolution || !resolution.proxy) return false;
  try {
    return parseProxyUrl(startUrl).url === resolution.proxy.url;
  } catch {
    return false; // expected: a hand-edited start env that parses to nothing is never 'live'
  }
}

/** 'live' when THIS process's egress already matches the setting, else 'restart_required'. */
function appliedState() {
  if (_hotApplied) return 'live';
  const resolution = currentResolution();
  const startActive = String(START_ENV.NODE_USE_ENV_PROXY || '') === '1' && !!_envProxyUrl(START_ENV);
  if (!resolution.proxy) return startActive ? 'restart_required' : 'live';
  return _startEnvIsLive(resolution) ? 'live' : 'restart_required';
}

/** The status payload. Pure read — a GET never triggers a check and never writes. */
function statusPayload() {
  const resolution = currentResolution();
  return {
    resolution: { source: resolution.source, url: redactedUrl(resolution) },
    check: _lastCheck,
    applied: appliedState(),
  };
}

/** The fetch verifyEgress uses: the injected impl, the stub rewrite (tests), or the real global. */
function _checkFetch() {
  if (typeof _seams.fetchImpl === 'function') return _seams.fetchImpl;
  if (_seams.traceUrl) return (url, init) => fetch(_seams.traceUrl, init);
  return fetch;
}

/** ONE verifyEgress, never throws, result cached in memory. Used by boot, PUT, check and detect. */
async function runCheck() {
  const result = await verifyEgress({
    resolution: currentResolution(),
    fetchImpl: _checkFetch(),
    timeoutMs: _seams.timeoutMs,
  });
  _lastCheck = result;
  return result;
}

/**
 * Hot-apply when the runtime offers it. `http.setGlobalProxyFromEnv` exists on some Node
 * builds (24.22) and not others (25.2.1); when it does, the running process picks the block up with no
 * restart. Returns true when the call was made and did not throw.
 */
function _tryHotApply(resolution) {
  if (typeof http.setGlobalProxyFromEnv !== 'function') return false;
  try {
    if (resolution && resolution.proxy) http.setGlobalProxyFromEnv(egressEnv(resolution));
    else http.setGlobalProxyFromEnv({});
    return true;
  } catch (error) {
    // REPORT: a runtime that advertises the call but refuses it is a failed hot-apply, never a failed
    // save — the `.env` is already written and the next restart applies it.
    console.warn('[egress] hot-apply failed:', (error && error.message) || error);
    return false;
  }
}

/**
 * The 7-key block a PUT merges into `process.env` so every session spawned from now on inherits it
 * (No restart for children). `{}` for '' / 'direct', which also clears a previously-set block.
 */
function runtimeEnvBlock(resolution) {
  const block = resolution && resolution.proxy ? egressEnv(resolution) : {};
  const out = {};
  for (const key of PROXY_ENV_KEYS) out[key] = Object.prototype.hasOwnProperty.call(block, key) ? block[key] : '';
  return out;
}

/**
 * Write the setting through the existing transport `.env` writer (atomic, mode 0600, and — because
 * TRANSPORT_ENV_KEYS drives the rewrite — an empty value REMOVES the key). Every other transport key
 * is read from the process env and passed through, or the writer's rewrite would drop them.
 */
function writeSetting(value) {
  const config = require('../setup-network-config');
  const writer = _seams.writeEnvTransportConfig || config.writeEnvTransportConfig;
  const values = {};
  for (const key of config.TRANSPORT_ENV_KEYS) values[key] = process.env[key] || '';
  values[SETTING_KEY] = value;
  writer(values, _seams.envPath ? { envPath: _seams.envPath } : {});
}

/**
 * The PUT core, exported so a test can drive it without a listener: validate, persist, update the
 * running env block, hot-apply if the runtime allows, then run ONE check.
 *
 * @returns {Promise<{ok:true, value:string, resolution:object, applied:string, check:object} |
 *                   {ok:false, status:number, error:string, message:string}>}
 */
async function applyProxy(value) {
  const raw = value === undefined || value === null ? '' : String(value).trim();
  const isDirect = raw === '' || raw === 'direct';
  let resolution = { proxy: null, source: raw === 'direct' ? 'setting-direct' : 'none', raw };
  if (!isDirect) {
    try {
      resolution = { proxy: parseProxyUrl(raw), source: 'setting', raw };
    } catch (error) {
      const code = error && error.code === 'egress_proxy_socks_unsupported'
        ? 'egress_proxy_socks_unsupported'
        : 'egress_proxy_invalid';
      return { ok: false, status: 400, error: code, message: (error && error.message) || 'invalid proxy URL' };
    }
  }
  try {
    writeSetting(raw);
  } catch (error) {
    return { ok: false, status: 500, error: 'egress_env_write_failed', message: (error && error.message) || 'could not write the transport .env' };
  }
  process.env[SETTING_KEY] = raw;
  const block = runtimeEnvBlock(resolution);
  for (const [key, val] of Object.entries(block)) {
    if (val) process.env[key] = val; else delete process.env[key];
  }
  _hotApplied = _tryHotApply(resolution);
  const check = await runCheck();
  return { ok: true, value: raw, resolution, applied: appliedState(), check };
}

/** Propose, never apply. Each candidate is verified so the UI can show the country it reaches. */
async function detectCandidates() {
  const detect = _seams.detect || require('@memda/shared/network/egress-detect').detectProxyCandidates;
  const found = await detect();
  const fetchImpl = _seams.candidateFetchImpl || _checkFetch();
  const results = [];
  for (const candidate of found) {
    let resolution = { proxy: null, source: 'none', raw: candidate.url };
    try {
      resolution = { proxy: parseProxyUrl(candidate.url), source: 'setting', raw: candidate.url };
    } catch {
      /* expected: a candidate the resolver refuses is reported without a verified loc */
    }
    // eslint-disable-next-line no-await-in-loop -- one bounded probe per candidate, in order
    const check = await verifyEgress({ resolution, fetchImpl, timeoutMs: _seams.timeoutMs });
    results.push({ ...candidate, url: candidate.url, loc: check.loc, ok: check.ok, error: check.error, via: check.via, checkedAt: check.checkedAt });
  }
  return results;
}

// --- the routes ------------------------------------------------------------------------------

function _send(res, status, payload) {
  const text = JSON.stringify(payload === undefined ? {} : payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

/** The lib/api/owner-asks.js:83 idiom: this module's own bounded reader (nothing is injected at boot). */
function _readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return; // keep draining: a 413 sent with the body unread closes with RST (client sees EPIPE)
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limitBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error(REQUEST_BODY_TOO_LARGE));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error(INVALID_JSON_BODY));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

async function _readObjectBody(req) {
  let raw;
  try {
    raw = await _readJsonBody(req, MAX_BODY_BYTES);
  } catch (error) {
    const tooLarge = !!(error && error.message === REQUEST_BODY_TOO_LARGE);
    return { ok: false, code: tooLarge ? REQUEST_BODY_TOO_LARGE : INVALID_JSON_BODY };
  }
  if (raw === undefined || raw === null) return { ok: true, body: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, code: INVALID_JSON_BODY };
  return { ok: true, body: raw };
}

function _handleStatus(_req, res) {
  return _send(res, 200, statusPayload());
}

async function _handleCheck(_req, res) {
  const check = await runCheck();
  return _send(res, 200, check);
}

async function _handleDetect(_req, res) {
  const candidates = await detectCandidates();
  return _send(res, 200, { candidates });
}

async function _handlePut(req, res) {
  const read = await _readObjectBody(req);
  if (!read.ok) return _send(res, read.code === REQUEST_BODY_TOO_LARGE ? 413 : 400, { ok: false, error: read.code });
  const result = await applyProxy(read.body.value);
  if (!result.ok) return _send(res, result.status, { ok: false, error: result.error, message: result.message });
  return _send(res, 200, { ok: true, applied: result.applied, check: result.check });
}

const ROUTES = [
  { method: 'GET', path: '/api/egress/status', handler: (req, res) => _handleStatus(req, res) },
  { method: 'POST', path: '/api/egress/check', handler: (req, res) => _handleCheck(req, res) },
  { method: 'POST', path: '/api/egress/detect', handler: (req, res) => _handleDetect(req, res) },
  { method: 'PUT', path: '/api/egress/proxy', handler: (req, res) => _handlePut(req, res) },
];

function register() {
  registerApiRoutes('egress', ROUTES);
}

/**
 * The ONE boot check. Called once from server/init/03.js, which subscribes it to the listener's
 * own 'listening' event — i.e. strictly AFTER the listener is up — and this function then schedules the
 * check with `setImmediate` so it can never delay readiness. The promise is not awaited
 * anywhere. Never throws, and does nothing when CTM_EGRESS_CHECK is off.
 *
 * @returns {boolean} true when a check was scheduled, false when it was skipped
 */
function scheduleBootCheck() {
  if (_bootStarted) return false;
  if (typeof flags.egressCheckEnabled === 'function' ? !flags.egressCheckEnabled() : !flags.boolFlag('CTM_EGRESS_CHECK', true)) return false;
  _bootStarted = true;
  setImmediate(() => {
    runCheck().catch((error) => {
      console.warn('[egress] boot check failed:', (error && error.message) || error);
    });
  });
  return true;
}

module.exports = {
  configure,
  register,
  // seams + pure helpers (tests, and the boot wiring in server/init/03.js)
  scheduleBootCheck,
  statusPayload,
  runCheck,
  detectCandidates,
  applyProxy,
  runtimeEnvBlock,
  currentResolution,
  currentSetting,
  redactedUrl,
  appliedState,
  PROXY_ENV_KEYS,
};
