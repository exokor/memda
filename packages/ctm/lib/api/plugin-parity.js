'use strict';

// The OWNER's write surface for the
// pool's expected plugin set.
//
//   GET  /api/pool/plugins                 -> 200 { ok: true, ...PoolDrift }
//   PUT  /api/pool/plugins/expected        body { plugins, strictExtras?, grantId? }
//   POST /api/pool/plugins/expected/adopt  body { machineId, grantId? }
// POST /api/pool/plugins/fix body { machineId }
//     -> 200 { ok: true, machineId, summary, restart, forwardedTo? }   (self, or a peer that ran it)
//     -> 400 { ok: false, code: 'invalid_body' | 'forward_refused' }
//     -> 403 { ok: false, code: 'owner_required' | 'owner_channel_required' | 'loopback_only' | … }
//     -> 404 { ok: false, code: 'unknown_machine' }              (fix, an id no pool row names)
//     -> 409 { ok: false, code: 'pool_dev_instance' }
//     -> 502 { ok: false, code: 'machine_report_unavailable' }   (adopt only)
//     -> 502 { ok: false, code: 'forward_failed' }               (fix, a forward that threw / found no channel)
//     -> 503 { ok: false, code: 'pool_config_unavailable' | 'plugin_parity_unavailable' }
//
// FIX. The owner's repair click: reconcile the named box against the expected set
// and, when something was installed, schedule one idle restart on THAT box (the runtime owns both —
// see `lib/plugin-parity/runtime.js`). `machineId` empty or this box's own id runs it HERE; any other
// id is a peer, and the coordinator never runs install commands for another box — it FORWARDS
// the Fix over the EXISTING owner machine channel (`forwardOwnerRoute(machineId, 'pluginsFix', …)`,
// lib/api/hub-role.js), so the peer runs its OWN reconcile and answers with its own summary.
//
// Two ways in. The owner principal (`ownerPrincipal(auth)`, today's `_guard`), or the
// owner machine channel's TARGET-side peer-owner context (`peerOwnerContextFor(req)`): a request the
// pool peer bearer made on the `peerOwner`-flagged Fix row (lib/auth-rules/init/03.js) from a proven
// owner machine. A request admitted by `peerOwnerContextFor` is TERMINAL — it may only fix THIS box
// (`machineId` empty or self); any other id is `400 forward_refused`, so a forwarded owner action can
// never chain a second hop. A non-coordinator box asking to fix a peer therefore gets the TARGET's own
// 403 back: this module never works around the owner-channel rule.
//
// TRUST IS TWO CHECKS. First the owner principal — it already refuses the `machine-pool` /
// `reach-grant` / `sync` / `peer-control` sources and any `peerInstanceId`, so a peer or a shared reach
// link is answered `owner_required` here even when the auth wall admitted it over loopback. Second, the
// AGENT CALLER PROOF: an agent session runs ON the owner's machine over loopback, so it IS an owner
// principal — but it is not the owner. A request carrying the internal-caller proof
// (`hasInternalCallerProof`, packages/shared/internal-caller-proof.js; the HMAC of the Memda service
// token that only an on-box process can compute) is therefore refused `owner_required` unless it names
// a CTM owner grant of kind `pool_plugins_expected` that the CTM grant-check accepts. Both checks apply
// to the owner-local path only; the peer-owner context already proved an owner machine at the wall.
//
// THE WRITE PATH. This module owns the store write: `db.setSetting('pool_plugins_expected', …)`
// is the SAME CTM settings row the `poolPluginsExpected` adapter reads and WRITES
// (lib/pool-config-adapters.js), so the pool-config capture loop publishes it under a fresh HLC rev
// and the ordinary sweep replicates it — the register write is the pool's own path, never a second
// one. The generic `PUT /api/pool/config/pool.plugins.expected/override` is refused BEFORE the adapter
// runs (lib/pool-config.js `setOverride`, on this registry row's `override: false`), so this route is
// the register's only writer while the adapter stays free to apply a peer's replicated value.
//
// The pool instance and the db module are INJECTED by server/init/09.js, exactly as lib/api/pool-config.js
// is; nothing here reaches for a global.

const { registerApiRoutes } = require('../api-router');
const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-retry');
const { hasInternalCallerProof } = require('@memda/shared/internal-caller-proof');
const { strFlag } = require('../env-flags');
const { validateExpected, buildExpectedFromReport, notifyApplied } = require('../plugin-parity/expected');
const { ownerPrincipal, peerOwnerContextFor } = require('./hub-role');

// The register this surface writes, and the CTM settings row behind it. Two spellings, one key: the
// registry entry (lib/pool-config-registry.js) carries the first as `key` and the second as `arg`.
const EXPECTED_KEY = 'pool.plugins.expected';
const EXPECTED_SETTING = 'pool_plugins_expected';

// The grant `kind` an agent caller must name. It is the CTM grant-check's ACTION spelling; see
// `_defaultCheckOwnerGrant` for what wiring it still needs.
const GRANT_KIND = 'pool_plugins_expected';

// A register value is small (an entry per installed plugin), so the generic 64 KiB body cap is ample.
const MAX_BODY_BYTES = 64 * 1024;

// (tests/reach-rule-coverage.test.js): the REACH_NEVER keys the plugin-parity routes own.
// Exported so the two-sided invariant ("every REACH_NEVER key names a real route") has a declared
// source for them, rather than the test restating the spellings. `POST /api/pool/plugins/fix` is
// repair route: its handler and its lib/auth-rules/init/03.js row both exist now, so the key
// names a real route.
const PLUGIN_PARITY_NEVER_ROWS = Object.freeze([
  { key: 'PUT /api/pool/plugins/expected', method: 'PUT', path: '/api/pool/plugins/expected' },
  { key: 'POST /api/pool/plugins/expected/adopt', method: 'POST', path: '/api/pool/plugins/expected/adopt' },
  { key: 'POST /api/pool/plugins/fix', method: 'POST', path: '/api/pool/plugins/fix' },
]);

// The same transient-write-lock replay lib/api/pool-config.js uses for its main-thread store writes.
const WRITE_RETRY = Object.freeze({ retries: 4, backoffMs: 50 });

let _deps = null;

function _defaultDeps() {
  return {
    pool: null,
    db: null,
    readJsonRequestBody: null,
    sendJsonResponse: null,
    now: () => Date.now(),
    // The Memda service token THIS process holds: the one secret an on-box agent session can also
    // compute the proof from. Read through lib/env-flags.js (tools/flag-lint.js).
    internalCallerToken: () => strFlag('MEMDA_API_TOKEN', ''),
    // The grant-check seam. Injected deps win; see _defaultCheckOwnerGrant for the default.
    checkOwnerGrant: null,
    // The `machine.state` reader the adopt action uses. See _defaultFetchMachineReport.
    fetchMachineReport: null,
    // The hub-side collector (`lib/plugin-parity/collector.js`). Its `fetchMachineReport`
    // dials a peer, so an injected collector lets adopt seed the set from ANY box; without one the
    // self-only default below still answers this machine. Read by the GET report too.
    collector: null,
    selfInstanceId: null,
    // The reconcile runtime (`lib/plugin-parity/runtime.js`). When not injected the Fix handler
    // falls back to the process singleton (sharedRuntime()), so a bare harness can still configure one.
    runtime: null,
    // The pool's machine rows, so the Fix handler can tell a known peer (forward it) from an
    // unknown id (404). Defaults to the same catalog the pool and plugin-ops read.
    listMachines: null,
    // part C: the owner machine channel's forwarder (lib/api/hub-role.js `forwardOwnerRoute`).
    // Injected by server/init/09.js; without it a Fix for a PEER is a named 502, never a silent local
    // run for another box.
    forwardOwnerRoute: null,
  };
}

_deps = _defaultDeps();

function configure(deps = {}) {
  _deps = { ..._defaultDeps(), ...deps };
  return _deps.pool;
}

function _resetForTests() {
  _deps = _defaultDeps();
}

function pool() {
  return _deps ? _deps.pool : null;
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return undefined;
}

function _now() {
  try {
    return typeof _deps.now === 'function' ? _deps.now() : _deps.now;
  } catch {
    return Date.now(); // expected: a clock seam that throws falls back to the process clock
  }
}

// A NON-PARTICIPANT instance (a CTM dev instance built from a primary snapshot) never
// joins the pool, so it neither writes nor publishes a register — the same 409 lib/api/pool-config.js
// answers with.
function _isNonParticipant(instance) {
  return Boolean(instance) && instance.participant === false;
}

function _writable(instance) {
  return Boolean(instance)
    && typeof instance.tickLocal === 'function'
    && typeof instance.snapshot === 'function';
}

// ---- trust ---------------------------------------------------------------------------------------

/** The owner principal of this request, or null. `req.ctmAuth` is the ONLY source (never a header). */
function _ownerOf(req) {
  return ownerPrincipal(req && req.ctmAuth ? req.ctmAuth : null);
}

/** True when `req` carries the internal-caller proof — i.e. an on-box agent session, not the owner. */
function hasCallerProof(req) {
  let token = '';
  try {
    token = String((typeof _deps.internalCallerToken === 'function' ? _deps.internalCallerToken() : '') || '');
  } catch {
    token = ''; // expected: an unreadable token can prove nothing, so no caller is refused for it
  }
  if (!token) return false;
  try {
    return hasInternalCallerProof(req, token) === true;
  } catch {
    return false; // expected: a malformed request is "no proof", never a thrown handler
  }
}

/**
 * The CTM owner grant check, as `grants.checkGrant` shapes it: `{ id, callerSessionId, action
 * target }` -> `{ ok, reason }`.
 *
 * WIRING NOTE: the CTM grants module (lib/program/grants.js) has a CLOSED action allow-list
 * (`ACTIONS`, :88) that `requestGrant` validates, mirrored by the program store's CHECK constraint
 * (lib/migrations/v64-program-store.js:122). `pool_plugins_expected` is not in it, so no such grant
 * can be created yet and this default can only ever answer `false` — a caller that needs the agent
 * path must inject `checkOwnerGrant`, or the allow-list (and its migration) must be extended first.
 */
async function _defaultCheckOwnerGrant({ grantId, kind, req }) {
  const grants = require('../program/grants');
  const auth = (req && req.ctmAuth) || {};
  const callerSessionId = String(auth.sessionId || auth.callerSessionId || auth.principalId || '');
  const verdict = await grants.checkGrant({
    id: grantId,
    callerSessionId,
    action: kind,
    target: { description: kind },
  });
  return { ok: !!(verdict && verdict.ok === true), reason: (verdict && verdict.reason) || '' };
}

async function _grantAccepted(req, grantId) {
  const id = typeof grantId === 'string' ? grantId.trim() : '';
  if (!id) return false;
  const check = typeof _deps.checkOwnerGrant === 'function' ? _deps.checkOwnerGrant : _defaultCheckOwnerGrant;
  try {
    const verdict = await check({ grantId: id, kind: GRANT_KIND, req });
    return !!(verdict && verdict.ok === true);
  } catch {
    return false; // expected: a failing grant check refuses, never admits
  }
}

/**
 * Resolve the caller principal and apply. Returns the principal, or null after answering the
 * refusal — so every handler starts with `const principal = await _guard(req, res, body); if (!principal) return;`.
 */
async function _guard(req, res, body) {
  const principal = _ownerOf(req);
  if (!principal) {
    _send(res, 403, { ok: false, code: 'owner_required' });
    return null;
  }
  if (hasCallerProof(req)) {
    const accepted = await _grantAccepted(req, body && body.grantId);
    if (!accepted) {
      _send(res, 403, { ok: false, code: 'owner_required' });
      return null;
    }
  }
  return principal;
}

// ---- request plumbing ----------------------------------------------------------------------------

/** `{ ok: true, body }`, or `{ ok: false, status, code }` — the caller sends it. */
async function _readObjectBody(req) {
  let body = null;
  try {
    body = await _deps.readJsonRequestBody(req, { limitBytes: MAX_BODY_BYTES });
  } catch (error) {
    if (String(error && error.message) === 'request_body_too_large') {
      return { ok: false, status: 413, code: 'body_too_large' };
    }
    return { ok: false, status: 400, code: 'invalid_body' }; // expected: unparseable JSON is a client error
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, status: 400, code: 'invalid_body' };
  return { ok: true, body };
}

/** The register row for the expected key, or null. Never throws. */
function _expectedRegister(instance) {
  try {
    const snap = instance.snapshot();
    const rows = snap && Array.isArray(snap.registers) ? snap.registers : [];
    return rows.find((row) => row && row.key === EXPECTED_KEY) || null;
  } catch {
    return null; // expected: an unreadable store answers "no register yet", never a thrown handler
  }
}

/**
 * Write the store row and publish it through the pool's own capture loop, then answer
 * `{ ok:true, expected, rev }`. The HLC rev is the capture loop's (pool-config.js), never this
 * module's — the register write IS the pool write path.
 */
async function _writeExpected(res, instance, value) {
  const db = _deps.db;
  if (!db || typeof db.setSetting !== 'function') {
    return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  }
  try {
    await retryOnWriteLockBusy(() => db.setSetting(EXPECTED_SETTING, value), WRITE_RETRY);
  } catch {
    // A store write that still fails after the replays is a real refusal, never a silent success.
    return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  }
  notifyApplied(value); // the reconcile hook: the register is about to change
  await instance.tickLocal();
  const row = _expectedRegister(instance);
  return _send(res, 200, { ok: true, expected: value, rev: row ? row.rev : 0 });
}

// ---- handlers ------------------------------------------------------------------------------------

/**
 * GET /api/pool/plugins -> 200 { ok:true,...PoolDrift }.
 *
 * READ-ONLY and owner-readable through the ordinary `read` auth row; the handler only asks the
 * injected collector. The collector caches its fan-out, so a burst of dashboard reads costs one
 * sweep, not one per request. With no collector wired (a bare harness) the route answers
 * `503 pool_config_unavailable` rather than inventing a drift picture.
 */
async function handlePlugins(req, res) {
  const collector = _deps.collector;
  if (!collector || typeof collector.collect !== 'function') {
    return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  }
  let drift = null;
  try {
    drift = await collector.collect({});
  } catch {
    drift = null; // expected: a collector that throws is reported as unavailable, never a thrown handler
  }
  if (!drift || typeof drift !== 'object') {
    return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  }
  return _send(res, 200, { ok: true, ...drift });
}

// PUT /api/pool/plugins/expected  body { plugins, strictExtras?, grantId? }  -> 200 { ok, expected, rev }
async function handleExpectedPut(req, res) {
  const instance = pool();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  const read = await _readObjectBody(req);
  if (!read.ok) return _send(res, read.status, { ok: false, code: read.code });
  const principal = await _guard(req, res, read.body);
  if (!principal) return undefined;
  if (!Array.isArray(read.body.plugins)) return _send(res, 400, { ok: false, code: 'invalid_body' });
  if (!_writable(instance)) return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  const check = validateExpected({
    v: 1,
    plugins: read.body.plugins,
    setBy: principal.principalId,
    setAt: _now(),
    strictExtras: read.body.strictExtras === true,
  });
  if (!check.ok) return _send(res, 400, { ok: false, code: check.code, field: check.field });
  return _writeExpected(res, instance, check.value);
}

// POST /api/pool/plugins/expected/adopt  body { machineId, grantId? }  -> 200 { ok, expected, rev }
async function handleAdopt(req, res) {
  const instance = pool();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  const read = await _readObjectBody(req);
  if (!read.ok) return _send(res, read.status, { ok: false, code: read.code });
  const principal = await _guard(req, res, read.body);
  if (!principal) return undefined;
  const machineId = typeof read.body.machineId === 'string' ? read.body.machineId.trim() : '';
  if (!machineId) return _send(res, 400, { ok: false, code: 'invalid_body' });
  if (!_writable(instance)) return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  let report = null;
  try {
    report = await _fetchMachineReport(machineId);
  } catch {
    report = null; // expected: an unreachable/dial-failed box is a named refusal, never a thrown handler
  }
  if (!report || typeof report !== 'object') {
    return _send(res, 502, { ok: false, code: 'machine_report_unavailable' });
  }
  const check = validateExpected(buildExpectedFromReport(report, { setBy: principal.principalId, now: _deps.now }));
  if (!check.ok) return _send(res, 400, { ok: false, code: check.code, field: check.field });
  return _writeExpected(res, instance, check.value);
}

// ---- the owner's Fix action ---------------------------------------------------------------

/** The reconcile runtime: the injected one, else the process singleton. Null when neither is set. */
function _runtime() {
  if (_deps && _deps.runtime) return _deps.runtime;
  try {
    return require('../plugin-parity/runtime').sharedRuntime();
  } catch {
    return null; // expected: no runtime module in a bare harness is "parity unavailable", never a throw
  }
}

/** True when `machineId` names a row in the pool's machine catalog (so 502, not 404). */
function _isKnownMachine(machineId) {
  const id = String(machineId == null ? '' : machineId).trim();
  if (!id) return false;
  let rows = null;
  try {
    rows = typeof _deps.listMachines === 'function' ? _deps.listMachines() : null;
  } catch {
    rows = null; // expected: an unreadable catalog is "no such row", never a thrown handler
  }
  return (Array.isArray(rows) ? rows : []).some((row) => row
    && String(row.instanceId || row.instance_id || row.machineId || '') === id);
}

// ---- the owner's Fix action, forwarded over the owner machine channel ---------------

/**
 * Forward a Fix for a KNOWN peer over the EXISTING owner machine channel, then answer with the peer's
 * own status and payload plus `forwardedTo`. A refusal from `forwardOwnerRoute` (its payload already
 * carries `code` + the row) keeps its own status and code; a forward that THREW is a named 502.
 * An unwired forwarder (a bare harness) is a named 502, never a silent local run for another box.
 */
async function _forwardFix(res, machineId) {
  const forward = _deps && typeof _deps.forwardOwnerRoute === 'function' ? _deps.forwardOwnerRoute : null;
  if (!forward) return _send(res, 502, { ok: false, code: 'forward_failed', detail: 'forward_unavailable' });
  let result = null;
  try {
    result = await forward(machineId, 'pluginsFix', { machineId });
  } catch {
    // REPORT: a thrown forward proved nothing about the target — a named 502, never a bodyless 500.
    return _send(res, 502, { ok: false, code: 'forward_failed' });
  }
  if (!result || result.ok !== true) {
    const payload = result && result.payload && typeof result.payload === 'object' ? result.payload : {};
    const status = Number(result && result.status) || 502;
    const code = String(payload.code || (result && result.code) || 'forward_failed');
    return _send(res, status, { ...payload, ok: false, code });
  }
  const payload = result.payload && typeof result.payload === 'object' ? result.payload : {};
  return _send(res, Number(result.status) || 200, { ...payload, ok: true, forwardedTo: machineId });
}

// POST /api/pool/plugins/fix  body { machineId }  -> 200 { ok, machineId, summary, restart, forwardedTo? }
async function handleFix(req, res) {
  const read = await _readObjectBody(req);
  if (!read.ok) return _send(res, read.status, { ok: false, code: read.code });
  // TRUST: the owner principal (_guard, which also applies the internal-caller
  // proof/grant rule for the on-box agent caller), OR the owner machine channel's TARGET-side
  // peer-owner context. Everything else stays 403 owner_required.
  const owner = _ownerOf(req);
  if (owner) {
    const principal = await _guard(req, res, read.body);
    if (!principal) return undefined;
  } else if (!peerOwnerContextFor(req)) {
    return _send(res, 403, { ok: false, code: 'owner_required' });
  }
  const viaPeerOwner = !owner;

  const machineId = typeof read.body.machineId === 'string' ? read.body.machineId.trim() : '';
  const self = _selfInstanceId();
  const isPeer = Boolean(machineId) && (!self || machineId !== self);

  // (no recursion): a request admitted by the peer-owner context is TERMINAL — it may only fix
  // THIS box. Any other id is refused, so a forwarded owner action never forwards again.
  if (viaPeerOwner && isPeer) return _send(res, 400, { ok: false, code: 'forward_refused' });

  if (isPeer) {
    // an owner-local Fix for a PEER box. Unknown id → 404; otherwise forward over the
    // owner machine channel, so the PEER runs its OWN reconcile and answers with its own summary.
    if (!_isKnownMachine(machineId)) return _send(res, 404, { ok: false, code: 'unknown_machine' });
    return _forwardFix(res, machineId);
  }

  // Self (empty or this box's own id): reconcile HERE, exactly as before.
  const runtime = _runtime();
  if (!runtime || typeof runtime.fix !== 'function') {
    return _send(res, 503, { ok: false, code: 'plugin_parity_unavailable' });
  }
  let outcome = null;
  try {
    outcome = await runtime.fix();
  } catch {
    // REPORT: a reconcile/fix that threw is a named failure, never a bodyless 500.
    return _send(res, 502, { ok: false, code: 'fix_failed' });
  }
  return _send(res, 200, {
    ok: true,
    machineId: self || machineId || '',
    summary: (outcome && outcome.summary) || null,
    restart: (outcome && outcome.restart) || null,
  });
}

// ---- the machine.state reader the adopt action uses ----------------------------------------------

/**
 * A box's `machine.state` result, or null.
 *
 * THE SELF CASE IS WIRED: this process's own `machine.state` op runs in-process through
 * `lib/hub-bridge.runLocalOp`. A PEER is deliberately NOT dialed here — the hub-side fan-out (with a
 * per-box deadline and a cached report) is the collector's job, and dialing a peer from this
 * route would be a second, unreviewed reach path. `runLocalOp` answers THIS machine's report whatever
 * id it is given, so a peer id must never fall through to it: an unknown box answers null (the route
 * turns that into 502 `machine_report_unavailable`) rather than silently adopting the wrong box.
 *
 * server/init/09.js may inject `fetchMachineReport` to override this; the collector will do so.
 */
async function _fetchMachineReport(machineId) {
  if (typeof _deps.fetchMachineReport === 'function') return _deps.fetchMachineReport(machineId);
  // A configured collector IS the hub-side machine.state reader — its fetchMachineReport
  // dials a peer, so adopt can seed the expected set from any box in the pool.
  if (_deps.collector && typeof _deps.collector.fetchMachineReport === 'function') {
    return _deps.collector.fetchMachineReport(machineId);
  }
  const self = _selfInstanceId();
  if (!self || String(machineId) !== self) return null;
  const hubBridge = require('../hub-bridge');
  const verdict = await hubBridge.runLocalOp('machine.state', {}, {});
  return verdict && verdict.ok === true ? verdict.result : null;
}

function _selfInstanceId() {
  if (typeof _deps.selfInstanceId === 'string') return _deps.selfInstanceId;
  if (typeof _deps.selfInstanceId === 'function') {
    try {
      return String(_deps.selfInstanceId() || '');
    } catch {
      return ''; // expected: an unreadable identity means "cannot tell if this is the local box"
    }
  }
  try {
    const identity = require('../instance-identity-access').getInstanceIdentity({ required: false });
    return String((identity && identity.instanceId) || '');
  } catch {
    return ''; // expected: no identity store yet (pre-boot) — the self case is simply unavailable
  }
}

function register() {
  registerApiRoutes('plugin-parity', [
    { method: 'GET', path: '/api/pool/plugins', handler: (req, res) => handlePlugins(req, res) },
    { method: 'PUT', path: '/api/pool/plugins/expected', handler: (req, res) => handleExpectedPut(req, res) },
    { method: 'POST', path: '/api/pool/plugins/expected/adopt', handler: (req, res) => handleAdopt(req, res) },
    { method: 'POST', path: '/api/pool/plugins/fix', handler: (req, res) => handleFix(req, res) },
  ]);
}

module.exports = {
  EXPECTED_KEY,
  EXPECTED_SETTING,
  GRANT_KIND,
  PLUGIN_PARITY_NEVER_ROWS,
  configure,
  register,
  pool,
  hasCallerProof,
  handlePlugins,
  handleExpectedPut,
  handleAdopt,
  handleFix,
  _resetForTests,
};
