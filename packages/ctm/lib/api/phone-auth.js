'use strict';

//
// The phone-auth OWNER-CHANNEL surface and the coordinator's PULL loop.
//
//   GET  /api/phone-auth/export   -> the whole bundle (lib/phone-auth-replica.js#exportPhoneAuth)
//   POST /api/phone-auth/import   -> {inserted, updated, revoked}  (… #importPhoneAuth)
//
// BOTH ROUTES ARE THE OWNER CHANNEL'S, NOT A PHONE'S. They are ruled (`lib/auth-rules/init/02.js`)
// exactly like the population-assignment pair in lib/api/hub-role.js — `admin`, `loopbackOnly` and
// `peerOwner`, so the pool peer bearer may reach them from a non-loopback socket, a device token may
// not, and they are REACH_NEVER (`lib/auth-rules/init/03.js`): a shared reach link is refused
// structurally. The handler re-checks the owner principal the same way its hub-role sibling does, so
// a caller the wall could ever admit is still 403 `not_owner`.
//
// The PULL. The machine that IS the coordinator (`assignment.coordinatorIds[0]` — the one
// reading every consumer uses) pulls `export` from every enabled pool member over the SAME
// forward helper the coordinator switch uses (lib/api/hub-role.js#forwardOwnerRoute, whose route
// vocabulary is closed: `phoneAuthExport` / `phoneAuthImport`) and imports each bundle, every ten
// minutes and immediately when the population assignment changes (server/init/13.js wires both).
// A non-coordinator never calls anything: the union is one-way, from the members to the coordinator.
//
// NOTHING HERE WRITES A ROW ITSELF. The union rules — hash/public-key only, revoked-wins, counter-max,
// never delete — live in lib/phone-auth-replica.js and are the only thing this surface runs.

const { registerApiRoutes } = require('../api-router');
const replica = require('../phone-auth-replica');
// The
// phone-origin follow reconciler and its `connection_broken` watcher. Required at the top so boot
// fail-closes loudly if either module cannot load (the same discipline as the routes above).
const {
  createPhoneOriginFollow,
  createRelayClient,
  setActiveFollow,
  FOLLOW_INTERVAL_MS,
} = require('../phone-origin-follow');
const { createPhoneOriginAlert } = require('../connection-alerts');
// Body binding: for a PROVEN peer the imported bundle's bytes must match the
// signed content-digest before any store mutation (see lib/peer-identity.js `readJsonBodyBoundToProof`).
const { isProvenRequest, canBindPeerBody, readJsonBodyBoundToProof } = require('../peer-sign');

const fs = require('node:fs');
const path = require('node:path');

const BODY_LIMIT_BYTES = 512 * 1024;
// The cadence: ten minutes. The assignment-change kick is what makes a switch prompt; the timer
// is the drift fallback for an ordinary revocation on a member.
const PULL_INTERVAL_MS = 10 * 60 * 1000;
// The CLOSED owner-channel route names (lib/api/hub-role.js#ORCHESTRATOR_ROUTES,
// lib/owner-machine-channel.js#OWNER_CHANNEL_ROUTES). A caller names one of these, never a path.
const ROUTE_EXPORT = 'phoneAuthExport';
const ROUTE_IMPORT = 'phoneAuthImport';

const FLAG = 'CTM_RELAY_FOLLOWS_COORDINATOR';

let _deps = _defaultDeps();

function _defaultDeps() {
  return {
    // The process db module (`require('../../db')`), whose `getDb()` is the base handle the
    // base-resident mobile-auth tables live on. Injected so a test never touches the process db.
    dbModule: null,
    // The owner-context check lib/api/hub-role.js owns. Injected (and lazily required as a fallback)
    // rather than re-derived, so the two surfaces can never disagree about who the owner is.
    ownerContextFor: null,
    readJsonRequestBody: null,
    sendJsonResponse: null,
    // The owner-channel forwarder (lib/api/hub-role.js#forwardOwnerRoute) and the two readings the
    // pull loop needs — all injected by server/init/13.js.
    forwardOwnerRoute: null,
    population: null,
    memberIds: null,
    selfInstanceId: null,
    // The CTM data dir the relay policy/client files live under. Injected so a test never
    // reads the real data dir; production falls back to lib/data-dir.js.
    dataDir: null,
    now: () => Date.now(),
    log: null,
    flagEnabled: null,
  };
}

/** SPARSE merge: a caller hands only the seams it means to replace; the rest keep their defaults. */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') _deps = { ..._deps, ...deps };
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
}

function _ownerContextFor() {
  if (typeof _deps.ownerContextFor === 'function') return _deps.ownerContextFor;
  return require('./hub-role').ownerContextFor;
}

function _db() {
  const module = _deps.dbModule || require('../../db');
  return module.getDb();
}

function _send(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/**
 * The one gate every phone-auth route passes: the owner principal, resolved through the SAME
 * req-aware check lib/api/hub-role.js uses for its own rows. The auth wall (admin + loopbackOnly +
 * peerOwner) has already run; this is the module's own check, and it refuses a caller the wall could
 * ever admit with 403 `not_owner` — exactly like its hub-role sibling's `routeOwnerRequestInner`.
 */
function _guard(req, res) {
  let ctx = null;
  try {
    ctx = _ownerContextFor()(req) || null;
  } catch {
    ctx = null; // expected: an unwired/errored owner check refuses, never admits
  }
  if (!ctx) {
    _send(res, 403, { ok: false, code: 'not_owner' });
    return false;
  }
  return true;
}

async function _readBody(req, res) {
  // The wall only compared the DECLARED digest to the signature (the body was not
  // read yet). A PROVEN caller's bytes must hash to that digest; a mismatch is a 401 before the union
  // is ever applied. The guard also requires a READABLE request: an in-process dispatch hands this route
  // a plain object whose body the caller already parsed. Non-proven callers keep the injected reader
  // below, byte for byte.
  if (canBindPeerBody(req)) {
    const read = await readJsonBodyBoundToProof(req, { limitBytes: BODY_LIMIT_BYTES });
    if (!read.ok) {
      _send(res, read.status || 401, { ok: false, code: read.code });
      return null;
    }
    return read.body;
  }
  if (typeof _deps.readJsonRequestBody !== 'function') {
    // REPORTed, never swallowed: a write route on an unwired surface must not look like a client error.
    console.error('[phone-auth] no readJsonRequestBody is configured; refusing to parse a write body');
    _send(res, 500, { ok: false, code: 'phone_auth_unavailable' });
    return null;
  }
  let body = null;
  try {
    body = await _deps.readJsonRequestBody(req, res, BODY_LIMIT_BYTES);
  } catch {
    body = null; // expected: an unparsable/oversized body is answered by the reader itself
  }
  if (body === null || body === undefined) return null;
  return body;
}

/** `GET /api/phone-auth/export` — this machine's whole phone-auth domain, hashes and public keys. */
async function handleExport(req, res) {
  if (!_guard(req, res)) return;
  try {
    _send(res, 200, { ok: true, bundle: replica.exportPhoneAuth(_db()) });
  } catch (error) {
    // A refusal or an unreadable store is answered, never thrown out of the handler.
    _send(res, 500, { ok: false, code: String((error && error.code) || 'phone_auth_export_failed') });
  }
}

/** `POST /api/phone-auth/import` — the union of an incoming bundle into this machine's store. */
async function handleImport(req, res) {
  if (!_guard(req, res)) return;
  const body = await _readBody(req, res);
  if (!body) return;
  try {
    const result = replica.importPhoneAuth(_db(), body.bundle || body);
    _send(res, 200, { ok: true, ...result });
  } catch (error) {
    const code = String((error && error.code) || 'phone_auth_import_failed');
    // A malformed or over-reaching bundle is a 400 (the caller's fault), a store failure a 500.
    _send(res, error instanceof replica.PhoneAuthBundleError ? 400 : 500, { ok: false, code });
  }
}

function register() {
  registerApiRoutes('phone-auth', [
    { method: 'GET', path: '/api/phone-auth/export', handler: handleExport },
    { method: 'POST', path: '/api/phone-auth/import', handler: handleImport },
  ]);
}

// --- the coordinator's pull loop ---------------------------------------------

function _flagEnabled() {
  if (typeof _deps.flagEnabled === 'function') return _deps.flagEnabled() === true;
  return require('../env-flags').boolFlag(FLAG, true) === true;
}

function _log(...parts) {
  if (typeof _deps.log === 'function') { _deps.log(...parts); return; }
  console.error('[phone-auth-follow]', ...parts);
}

function _coordinatorId() {
  try {
    const view = (_deps.population || require('../population-configuration')).currentPopulationConfiguration();
    const assignment = view && view.assignment;
    const ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
    return ids.length && typeof ids[0] === 'string' ? ids[0] : '';
  } catch {
    return ''; // expected: an unreadable assignment is "no coordinator", so nothing is pulled
  }
}

function _selfId() {
  try {
    if (typeof _deps.selfInstanceId === 'function') return String(_deps.selfInstanceId() || '');
    return String(require('../instance-identity-access').getCachedInstanceId() || '');
  } catch {
    return '';
  }
}

/**
 * The pool STANDBY (`assignment.coordinatorIds[1]`), or '' — the second root of the fixed protocol
 * bound. Empty when the assignment names no distinct standby.
 */
function _standbyId() {
  const assignment = _assignment();
  const ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  return ids.length > 1 && typeof ids[1] === 'string' ? ids[1] : '';
}

/**
 * The
 * `CTM_RELAY_STANDBY_TAKEOVER` flag, read ONLY through its registered accessor (lib/env-flags.js).
 * OFF (the default) keeps today's behaviour exactly — the standby never pulls.
 */
function _standbyTakeoverEnabled() {
  try {
    return require('../env-flags').relayStandbyTakeoverEnabled() === true;
  } catch {
    return false; // expected: no env-flags module (a bare fixture) means the feature is off
  }
}

/** The population assignment (`coordinatorIds` + `revision`), or null — the follow's only input. */
function _assignment() {
  try {
    const view = (_deps.population || require('../population-configuration')).currentPopulationConfiguration();
    return view && view.assignment && typeof view.assignment === 'object' ? view.assignment : null;
  } catch {
    return null; // expected: an unreadable assignment is "no coordinator", so nothing is claimed
  }
}

/** The CTM data dir — where the relay plugin keeps its policy (`relay/settings.json`) and client. */
function _dataDir() {
  try {
    return String((_deps.dataDir || require('../data-dir').getDataDir()) || '');
  } catch {
    return '';
  }
}

/**
 * The relay policy row: the enrolment record this follow reads. Absent/unreadable = not enrolled.
 * ASYNC on purpose: this rides a 60 s timer on the server main thread, so the read is off the
 * main-thread sync-api ledger (bin/main-thread-lint.js) and never blocks the event loop.
 */
async function _readRelayPolicy() {
  const dataDir = _dataDir();
  if (!dataDir) return null;
  try {
    return JSON.parse(await fs.promises.readFile(path.join(dataDir, 'relay', 'settings.json'), 'utf8'));
  } catch {
    return null; // expected: no relay policy file means this box holds no relay identity
  }
}

function _memberIds() {
  try {
    const ids = typeof _deps.memberIds === 'function' ? _deps.memberIds() : [];
    return (Array.isArray(ids) ? ids : [])
      .map((id) => (typeof id === 'string' ? id : String((id && id.instanceId) || '')))
      .filter(Boolean);
  } catch {
    return []; // expected: an unreadable roster pulls from nobody
  }
}

/**
 * ONE pull pass. Returns a small report — never throws, because it rides a timed loop and a lifecycle
 * hook. `{ran:false, reason}` covers the two cases with nothing to do (flag off, not the
 * coordinator); otherwise `{ran:true, coordinator, pulled, imported, failed}` counts what happened.
 *
 * The coordinator is the ONLY machine that pulls: every other machine reports
 * `not_coordinator` and calls nothing at all.
 */
async function pullOnce() {
  if (!_flagEnabled()) return { ran: false, reason: 'flag_off' };
  const self = _selfId();
  const coordinator = _coordinatorId();
  if (!coordinator || !self) return { ran: false, reason: 'not_coordinator' };
  // The pool STANDBY (`coordinatorIds[1]`) also pulls — with the takeover flag ON — so
  // the phone sign-in it needs to serve is already in its local replica when the relay edge moves the
  // alias to it. The loop, the route vocabulary and the replica import are UNCHANGED; the OWNER-CHANNEL
  // write the standby's pull performs is the in-process `importPhoneAuth` below, never the HTTP
  // `POST /api/phone-auth/import` route (which stays read-only on the standby).
  //
  // Flag OFF -> `_standbyTakeoverEnabled()` is false and the gate is EXACTLY today's:
  // `coordinator === self`, else `not_coordinator` and nothing is called.
  let role = coordinator === self ? 'coordinator' : '';
  if (!role && _standbyTakeoverEnabled() && self === _standbyId()) role = 'standby';
  if (!role) return { ran: false, reason: 'not_coordinator' };
  const forward = _deps.forwardOwnerRoute;
  if (typeof forward !== 'function') return { ran: false, reason: 'no_owner_channel' };
  const members = _memberIds().filter((id) => id !== self);
  const report = { ran: true, role, coordinator, pulled: 0, imported: 0, failed: 0, members: members.length };
  for (const instanceId of members) {
    let exported = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      exported = await forward(instanceId, ROUTE_EXPORT, undefined);
    } catch (error) {
      report.failed += 1;
      _log(`export failed on ${instanceId}:`, String((error && error.message) || error));
      continue;
    }
    const bundle = exported && exported.ok === true && exported.payload
      ? (exported.payload.bundle || null)
      : null;
    if (!bundle) {
      report.failed += 1;
      _log(`export refused on ${instanceId}:`, String((exported && exported.payload && exported.payload.code) || 'unknown'));
      continue;
    }
    report.pulled += 1;
    try {
      const result = importedOn(instanceId, bundle);
      report.imported += 1;
      if (result && (result.inserted || result.updated)) report.applied = (report.applied || 0) + 1;
    } catch (error) {
      report.failed += 1;
      _log(`import failed for ${instanceId}:`, String((error && error.message) || error));
    }
  }
  return report;
}

/** The import half, separated so a caller can import a bundle it already holds (self, or a test). */
function importedOn(_instanceId, bundle) {
  return replica.importPhoneAuth(_db(), bundle);
}

/**
 * The timer + kick the wiring owns: `tick()` is the assignment-change kick (server/init/13.js's
 * population `onChanged`), and `start()`/`stop()` own the ten-minute fallback. A `tick()` in flight
 * is never doubled (single-flight), and the interval is `unref`'d so it can never keep a process
 * alive on its own.
 */
function createPullLoop(options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : PULL_INTERVAL_MS;
  let inFlight = null;
  let timer = null;
  function tick() {
    if (inFlight) return inFlight;
    inFlight = pullOnce()
      .catch((error) => {
        _log('pull failed:', String((error && error.message) || error));
        return { ran: false, reason: 'error' };
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => { tick(); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }
  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }
  return { tick, start, stop, pullOnce };
}

// --- the boot wiring ----------------------------------------------------------
//
// Moved WHOLE out of server/init/13.js, which is at its 1500-line ceiling: the route surface and its
// handler deps, the pull loop, and the two readers the rest of the process asks for. `S` is the
// server init state (read only for the seams it already exposes: the db module, the hub-role surface,
// the population cache and this machine's identity); `json` carries `readJsonRequestBody` /
// `sendJsonResponse` (server/parts/04-handle-memda, threaded rather than required from lib/ — no lib
// module reaches into server/parts).
//
// WHY THE READERS ARE PUSHED, NOT PULLED. lib/api/coordinator-switch.js must not `require('../../db')`
// and lib/coordinator-switch-reconciler.js must not `require('../db')`: either edge closes the module
// cycle db/parts/02-quick-check -> lib/api/hub-role -> lib/api/coordinator-switch ->
// lib/coordinator-switch-reconciler -> lib/hosted-sync-worker -> db/parts/01-sync-outbox -> db.js, and
// lint/dependency-rules.json holds cycles at 0. Both modules therefore expose a seam (a
// `phoneAuthCount` dep and a `phoneAuthPort`) and THIS function — which runs at boot, where the handle
// exists — fills them. Unwired degrades visibly, never silently: the facts route publishes
// `{count:null, unavailable:true}` and the port refuses `phone_auth_not_wired`.
function bootPhoneAuth(S, json = {}) {
  const replica = require('../phone-auth-replica');
  const db = () => S.dbModule.getDb();

  // (1) the switch's phone-auth PARITY COUNT — consumed by lib/api/coordinator-switch.js#_factsPayload.
  // Injected into the surface that reads it; lib/api/hub-role.js's own deps never carry this key, so
  // its `register()` (which spreads them over that surface) cannot clobber the reader either way round.
  require('./coordinator-switch').configure({
    phoneAuthCount: () => replica.phoneAuthParityCount(db()),
  });

  // (2) the reconciler's SELF half of the copy (it must not require db.js: see its `configure`).
  require('../coordinator-switch-reconciler').configure({
    phoneAuthPort: {
      exportPhoneAuth: () => replica.exportPhoneAuth(db()),
      importPhoneAuth: (bundle) => replica.importPhoneAuth(db(), bundle),
    },
  });

  // (3) the owner-channel routes.
  configure({
    dbModule: S.dbModule,
    ownerContextFor: (...args) => S.hubRoleApi.ownerContextFor(...args),
    readJsonRequestBody: json.readJsonRequestBody,
    sendJsonResponse: json.sendJsonResponse,
    forwardOwnerRoute: (...args) => S.hubRoleApi.forwardOwnerRoute(...args),
    population: S.populationConfiguration,
    // The pull target list: the enabled rows of this box's own registry, the same control-safe view
    // lib/population-configuration.js's `knownMachineIds` closure reads — never the pool's whole
    // roster, and never an unregistered host.
    memberIds: () => {
      try {
        const rows = typeof S.dbModule.listMachineRows === 'function' ? (S.dbModule.listMachineRows() || []) : [];
        return rows
          .filter((row) => row && row.enabled !== false && Number(row.enabled) !== 0)
          .map((row) => String(row.instanceId || ''))
          .filter(Boolean);
      } catch {
        return []; // expected: a pre-boot registry pulls from nobody
      }
    },
    selfInstanceId: () => {
      try { return String(require('../instance-identity-access').getCachedInstanceId() || ''); } catch { return ''; }
    },
  });
  register();

  // (4) the pull loop, kicked by the population `onChanged` hook (server/init/13.js) and re-run on a
  // ten-minute fallback. `pullOnce` itself refuses on every machine that is not the coordinator.
  const loop = createPullLoop({});
  const flagOn = require('../env-flags').boolFlag(FLAG, true);
  if (flagOn) loop.start();

  // (5) the PHONE-ORIGIN FOLLOW. Its own unref'd one-minute interval, plus
  // the SAME kick the population hook already makes — `tick()` below wraps the pull loop's tick, so
  // `S.phoneAuthPull.tick()` (server/init/13.js) advances both and no init file changes.
  //
  // The follow is shared through lib/phone-origin-follow.js's holder, so GET /api/machines reads
  // `selfHub.phoneOrigin` without pulling the db or this surface into its require path.
  const follow = createPhoneOriginFollow({
    readAssignment: () => _assignment(),
    selfInstanceId: () => _selfId(),
    readPolicy: () => _readRelayPolicy(),
    relayClient: createRelayClient({ dataDir: _dataDir(), instanceId: _selfId() }),
    now: () => Date.now(),
    log: (...parts) => _log(...parts),
  });
  setActiveFollow(follow);

  // One `connection_broken` per (reason, since) once the coordinator has been blocked > 5 min.
  // The two effects are the SAME ones the health watcher uses: the dispatcher's own connection_broken
  // notification (high severity, never suppressed) and the best-effort desktop notice.
  const notifications = S.mobileNotifications || null;
  const phoneOriginAlert = createPhoneOriginAlert({
    dispatchMobile: (notification) => {
      if (!notifications || typeof notifications.notifyConnectionBroken !== 'function') return;
      Promise.resolve(notifications.notifyConnectionBroken(notification))
        .catch((error) => _log('[phone-origin] push failed:', String((error && error.message) || error)));
    },
    notifyDesktop: (title, body) => {
      try {
        require('../desktop-notify').notifyDesktop(title, body);
      } catch (error) {
        _log('[phone-origin] desktop notice failed:', String((error && error.message) || error));
      }
    },
  });

  function followTick() {
    return Promise.resolve(follow.tick())
      .then(() => { phoneOriginAlert.check(follow.status()); })
      .catch((error) => _log('[phone-origin] tick failed:', String((error && error.message) || error)));
  }

  let followTimer = null;
  if (flagOn) {
    followTimer = setInterval(() => { followTick(); }, FOLLOW_INTERVAL_MS);
    // A watcher must never keep the process alive on its own (the same rule as the pull timer).
    if (followTimer && typeof followTimer.unref === 'function') followTimer.unref();
  }

  return {
    ...loop,
    tick: () => {
      const pulled = loop.tick();
      if (flagOn) followTick();
      return pulled;
    },
    stop: () => {
      loop.stop();
      if (followTimer) { clearInterval(followTimer); followTimer = null; }
    },
    follow,
    phoneOriginAlert,
    followTick,
  };
}

module.exports = {
  configure,
  register,
  bootPhoneAuth,
  _resetForTests,
  handleExport,
  handleImport,
  pullOnce,
  createPullLoop,
  // Exported so a test (and the switch's copy step) can name the SAME closed route vocabulary.
  ROUTE_EXPORT,
  ROUTE_IMPORT,
  PULL_INTERVAL_MS,
  FLAG,
  BODY_LIMIT_BYTES,
};
