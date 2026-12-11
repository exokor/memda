'use strict';

// The COORDINATOR side of a reverse join — the four routes an outbound-only box M talks to when M
// cannot be dialled.
//
//   POST /api/machine-pairing/requests            (PRE-AUTH — phase 'api-cloudflare')
//        { name, memberKey, instanceId, compare }
//        -> 201 { ok, requestId, secret, expiresAt, card }
//        -> 400 { ok:false, error:'invalid_json'|'invalid_name'|'invalid_member_key'|
//                              'invalid_instance_id'|'invalid_compare' }
//        -> 429 { ok:false, error:'machine_pairing_request_rate_limited' }   (6th in 10 min / source)
//
//   POST /api/machine-pairing/requests/:id/poll   (PRE-AUTH — phase 'api-cloudflare')
//        { secret }
//        -> 200 { ok, state:'pending'|'denied'|'expired' }
//        -> 200 { ok, state:'approved', grant:{ token, roster, poolId, version, members } }  once
//        -> 200 { ok, state:'consumed' }                                     every poll after that
//        -> 404 { ok:false, error:'machine_pairing_request_not_found' }      wrong/unknown id or secret
//
//   POST /api/machine-pairing/requests/:id/approve (POST-AUTH — phase 'api'; OWNER principal only)
//   POST /api/machine-pairing/requests/:id/deny    (POST-AUTH — phase 'api'; OWNER principal only)
//        -> 200 { ok, request, card }
//        -> 403 { ok:false, error:'owner_only' }   a non-owner principal (a relayed peer, a device)
//        -> 400 { ok:false, error:'machine_pairing_request_expired'|'..._denied' }
//
// M'S OWN SIDE (POST-AUTH — phase 'api'; OWNER principal only, loopback):
//   POST /api/machine-pairing/join-outbound { coordinatorUrl, coordinatorId }
//        -> 202 { ok, state:'pending', requestId, compare, card }   proved + created; POLL CONTINUES
//        -> 409 { ok:false, error:'join_outbound_in_progress' }     a second POST while one is pending
//        -> 502 { ok:false, error:'origin_identity_failed' }        the coordinator's origin did not prove
//   GET  /api/machine-pairing/join-outbound
//        -> 200 { ok, state:'idle'|'pending'|'approved'|'denied'|'expired'|'refused'|'apply_failed',
//                 requestId, compare, error?, since }
// The attempt is in MEMORY, one per box (a restart ends it; the coordinator row expires on its own).
//
// WHY THE REQUEST AND POLL ARE PRE-AUTH. M holds no credential of this box yet — the request IS
// the act that establishes one, exactly like the phone lane's POST /api/auth/pairing-requests. Both
// routes are dispatched in phase 'api-cloudflare' BEFORE the /api auth wall
// (server/parts/11-authorize-ws.js:1095), so they deliberately have NO row in HTTP_AUTH_RULES: a rule
// the dispatcher never consults is a lie in the table. Their defence is (a) possession of the
// single-use poll secret and (b) the store's own 5-per-10-minute source bucket.
//
// WHY APPROVE/DENY ARE POST-AUTH AND OWNER-ONLY. The owner decision is a real privilege — it writes a
// machine into the roster and hands out the pool secret — so it rides the normal wall AND the handler
// re-checks `isOwnerPrincipal(req.ctmAuth)`, refusing a relayed peer / device principal with 403
// owner_only. This is the half that must NOT be reachable through a relay origin without the
// owner principal.
//
// WHAT IT NEVER DOES. No handler logs or echoes the secret or the token. The create response is the ONE
// wire form the secret exists in; the poll response is the ONE wire form the token exists in, and only
// for the single poll that consumes the request.

const { registerApiRoutes } = require('../api-router');
const { poolIdOf } = require('../machine-pool');
const { isOwnerPrincipal } = require('../auth-rate-limit');
const store = require('../machine-pairing-requests-store');

let _deps = null;

// ONE reverse-join attempt at a time, held in MEMORY ONLY. M is the caller's own box: a restart of
// M simply ends the attempt — there is nothing durable to lose, because the coordinator's request row
// expires on its own after its ten minutes and the grant is re-requestable. So no DB row backs
// this; `promise` is the in-flight poll → apply for the current attempt.
let _joinAttempt = null;

function configure({
  db,
  pool,
  registry,
  machineSelf,
  sendJsonResponse,
  readJsonRequestBody,
  remoteIp,
  logError = null,
  ready = null,
  // Test seams for M's dial-out driver: the two steps and their dependency bundle. Production
  // passes none of them, so the module requires the real driver.
  startJoinOutbound = null,
  pollJoinOutbound = null,
  joinOutboundDeps = null,
  pinCoordinator = null,
} = {}) {
  _deps = {
    db, pool, registry, machineSelf, sendJsonResponse, readJsonRequestBody, remoteIp, logError, ready,
    startJoinOutbound, pollJoinOutbound, joinOutboundDeps, pinCoordinator,
  };
}

function _logError(...args) {
  if (_deps && typeof _deps.logError === 'function') return _deps.logError(...args);
  console.error(...args);
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function _readJson(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

/**
 * The `prepare()`-capable handle for `machine_pairing_requests`.
 *
 * `deps.db` is the CTM db MODULE — server/init/13.js hands it `S.dbModule`, exactly what
 * lib/api/machine-pool.js and lib/api/machine-directory-pairing.js receive — and that module exposes
 * the flip-aware PER-TABLE resolver `dbFor(table)` (db/parts/03-write-lock.js) but NO top-level
 * `prepare()` (the module's own exports are the `getDb()`/`dbFor()`/`listMachineRows()` family, not a
 * raw sqlite handle). A bare test harness may instead hand a raw handle that already has `prepare()`.
 * Both shapes resolve here; anything else is a wiring fault and is refused rather than coerced onto a
 * handle the table's DDL never reached.
 */
function _db() {
  const db = _deps && _deps.db;
  if (!db) throw new Error('machine_pairing_store_unavailable');
  if (typeof db.prepare === 'function') return db;
  if (typeof db.dbFor === 'function') return db.dbFor('machine_pairing_requests');
  throw new Error('machine_pairing_store_unavailable');
}

/** `_db()` for a handler: an unconfigured store answers 500 rather than rejecting the request. */
function _dbOr500(res) {
  try {
    return _db();
  } catch (error) {
    _logError('[machine-pairing-requests] store unavailable:', (error && error.message) || error);
    _send(res, 500, { ok: false, error: 'machine_pairing_request_failed' });
    return null;
  }
}

function _pool() {
  return (_deps && _deps.pool) || require('../machine-pool').getMachinePool();
}

async function _ready() {
  return (_deps && typeof _deps.ready === 'function') ? _deps.ready() : undefined;
}

/** This machine's own instance id — '' rather than a throw before boot has primed identity. */
function _instanceId() {
  try {
    const identity = require('../instance-identity-access').getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    return ''; // expected: instance identity is not ready yet (early boot / pre-initDb)
  }
}

/**
 * The caller's source address (the rate-limit key — there is no principal pre-auth). Injectable so a
 * bare harness can key its own bucket without an HTTP request.
 *
 * (KNOWN LIMIT): a request that arrives through a RELAY ORIGIN reaches this box from the relay
 * terminator's address, so every relayed caller shares ONE 5-per-10-minutes bucket — the window is
 * per-ADDRESS, not per-caller, and for a relayed request the address is the relay's (the exact
 * behaviour of the phone lane's own pairing request, which the relay-ingress exemptions admit the
 * same way). A busy relay can therefore exhaust the bucket on behalf of the boxes behind it. Accepted
 * here: the request is cheap and single-use, and the credential is the poll SECRET, not the bucket.
 */
function _source(req) {
  try {
    if (_deps && typeof _deps.remoteIp === 'function') return String(_deps.remoteIp(req) || '');
  } catch {
    return ''; // expected: an unreadable address keys the 'anonymous' bucket, never a throw
  }
  return '';
}

const NOT_FOUND = 'machine_pairing_request_not_found';

/** Map a store refusal message to an HTTP status, the same shape lib/mobile-auth-api.js uses. */
function _statusFor(code) {
  if (code === NOT_FOUND) return 404;
  if (code === 'machine_pairing_request_rate_limited') return 429;
  if (/expired|denied|consumed/.test(code)) return 400;
  if (/invalid_/.test(code)) return 400;
  return 500;
}

/**
 * The bounded membership set the grant carries — this machine (self) plus every registered pool member.
 * Mirrors lib/api/machine-pool.js `rosterMembers` for the fields a receiver stores (instanceId, name,
 * urls, peer), reading the registry rows directly so this module adds no lib/api/machine-pool require
 * edge (a dependency-lint ceiling of 0).
 */
function _rosterEntries(selfId) {
  const db = _deps && _deps.db;
  const pool = _pool();
  const rows = db && typeof db.listMachineRows === 'function' ? (db.listMachineRows() || []) : [];
  const entries = [];
  for (const row of rows) {
    const instanceId = String((row && (row.instanceId || row.instance_id)) || '').trim();
    if (!instanceId || instanceId === selfId) continue;
    if (typeof pool.isMember === 'function' && !pool.isMember(instanceId)) continue;
    const displayName = String((row && (row.displayName || row.display_name)) || '').trim().slice(0, 200);
    const urls = Array.isArray(row && row.urls) && row.urls.length
      ? row.urls.map((u) => String(u || '').replace(/\/+$/, '')).filter(Boolean)
      : [String((row && row.url) || '').replace(/\/+$/, '')].filter(Boolean);
    entries.push({
      instanceId,
      ...(displayName ? { displayName } : {}),
      ...(row && row.peer && typeof row.peer === 'object' ? { peer: row.peer } : {}),
      urls,
    });
  }
  if (selfId && !entries.some((entry) => entry.instanceId === selfId)) {
    // Self first (the receiver's own roster entry), name/urls omitted when unknown — never fabricated.
    entries.unshift({ instanceId: selfId, ...(_selfDisplayName() ? { displayName: _selfDisplayName() } : {}), ...(_selfPeerBlock() ? { peer: _selfPeerBlock() } : {}), urls: [] });
  }
  return entries;
}

function _selfDisplayName() {
  try {
    const self = _deps && _deps.machineSelf;
    const current = self && typeof self.current === 'function' ? self.current() : null;
    return String((current && current.displayName) || '').trim();
  } catch {
    return ''; // expected: no machine-self cache in a bare harness — the grant omits our name
  }
}

function _selfPeerBlock() {
  try {
    const peer = require('./machine-pool').selfRecordNow().peer;
    return peer && peer.memberKey ? peer : null;
  } catch {
    return null; // expected: an unready self record is no peer block, never a fabricated one
  }
}

/**
 * What the reverse-join driver needs from THIS box and cannot invent: its own member key (the SPKI the
 * coordinator registers), its instance id and display name, and the dependencies `applyPoolJoin` uses to
 * install the grant (the same trio the hub-dials-box join passes it). Found on the first real-box run:
 * without these the driver refused `member_identity_required`, because only the tests injected them.
 * `_deps.joinOutboundDeps` still wins key by key, so a harness keeps every seam.
 */
function _productionJoinDeps() {
  return {
    memberKey: () => String((_selfPeerBlock() || {}).memberKey || ''),
    selfInstanceId: () => _instanceId(),
    displayName: () => _selfDisplayName(),
    applyDeps: {
      get pool() { return _pool(); },
      get db() { return _deps && _deps.db; },
      get registry() { return _deps && _deps.registry; },
      get selfInstanceId() { return _instanceId(); },
    },
  };
}

/**
 * Grant: the pool secret, the roster version and the bounded membership set — the SAME triple the
 * hub-dials-box join hands over (lib/api/machine-directory-pairing.js:1024-1042), so M applies it with
 * the SAME `applyPoolJoin`. `roster` is the name for the roster version; `version` carries the same
 * object under the key `applyPoolJoin` reads, so no caller has to translate.
 */
async function _buildGrant() {
  const pool = _pool();
  const token = await pool.ensurePool();
  const version = typeof pool.rosterVersion === 'function' ? pool.rosterVersion() : null;
  const selfId = _instanceId();
  return {
    token,
    roster: version,
    version,
    poolId: poolIdOf(token),
    members: _rosterEntries(selfId),
  };
}

/** Approving registers M's `memberKey` + `instanceId` in the roster through the join code path. */
const LINK_ONLY_PLACEHOLDER_URL = 'http://0.0.0.0:1';

async function _registerMember(request) {
  const db = _deps && _deps.db;
  const pool = _pool();
  const instanceId = String(request.instanceId || '').trim();
  if (!instanceId) return;
  if (db && typeof db.upsertMachineRow === 'function') {
    // The join path's own write (lib/api/machine-directory-pairing.js:1075): the box's identity and its
    // `peer` block, fill-empty-only on the peer key. An outbound-only M advertises no url, so the
    // row carries identity + key and nothing dialable.
    await db.upsertMachineRow({
      instanceId,
      displayName: String(request.name || '').slice(0, 200),
      // The machines table refuses a row with no url (db/parts/14-record-sync.js upsertMachineRow), and
      // an outbound-only M has none to give. The row carries an unroutable placeholder and the
      // `link-only` mark: lib/member-dial-candidates.js then offers NO dial candidate for it, so the
      // placeholder is never dialled and the member is reachable only over the link it opens.
      url: LINK_ONLY_PLACEHOLDER_URL,
      urls: [LINK_ONLY_PLACEHOLDER_URL],
      reach: 'link-only',
      ...(request.memberKey ? { peer: { memberKey: String(request.memberKey), relayOrigins: [], reach: 'link-only' } } : {}),
    });
  }
  if (typeof pool.addMember === 'function') await pool.addMember(instanceId);
  const selfId = _instanceId();
  if (typeof pool.bumpRoster === 'function' && selfId) await pool.bumpRoster(selfId);
  if (_deps && _deps.registry && typeof _deps.registry.noteRegistryChanged === 'function') _deps.registry.noteRegistryChanged();
}

async function handleCreate(req, res) {
  let body = null;
  try {
    body = await _readJson(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const input = store.normalizeCreateInput(body);
  if (input.error) return _send(res, 400, { ok: false, error: input.error });
  let created = null;
  try {
    created = store.createMachinePairingRequest(_db(), { body, remoteIp: _source(req) });
  } catch (error) {
    const code = (error && error.message) || 'machine_pairing_request_failed';
    return _send(res, _statusFor(code), { ok: false, error: code });
  }
  // A fresh reverse-join request must reach the owner's inbox promptly, not at the next poll.
  _markOwnerAsksDirty();
  // The secret IS the response body here — the caller must hold it to poll. Never logged.
  return _send(res, 201, {
    ok: true,
    requestId: created.request.id,
    secret: created.secret,
    expiresAt: created.request.expiresAt,
    card: created.card,
  });
}

async function handlePoll(req, res, requestId) {
  let body = null;
  try {
    body = await _readJson(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const db = _dbOr500(res);
  if (!db) return;
  const secret = body && typeof body.secret === 'string' ? body.secret : '';
  let request = null;
  try {
    request = store.verifyMachinePairingRequestSecret(db, requestId, secret);
  } catch (error) {
    const code = (error && error.message) || NOT_FOUND;
    return _send(res, _statusFor(code), { ok: false, error: code });
  }
  const state = store.machinePairingRequestState(request, Date.now());
  if (state === 'pending' || state === 'denied' || state === 'expired') return _send(res, 200, { ok: true, state });
  if (state === 'approved') {
    // EXACTLY ONCE: the conditional UPDATE decides the race, so a concurrent second poll sees
    // `changes === 0` and must answer `consumed`. The grant is only built for the winner.
    let consumed = false;
    let consumeError = null;
    // A busy write lock is transient: retry with a short awaited backoff. An approved request must stay
    // collectable until it expires, so a persistent failure answers a retryable 503, never a final refusal.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        consumed = store.consumeMachinePairingRequest(db, request.id);
        consumeError = null;
        break;
      } catch (error) {
        consumeError = error;
        await new Promise((resolve) => setTimeout(resolve, 50 * (2 ** attempt)));
      }
    }
    if (consumeError) {
      _logError('[machine-pairing-requests] consume failed:', (consumeError && consumeError.message) || consumeError);
      return _send(res, 503, { ok: false, error: 'machine_pairing_busy', retryable: true });
    }
    if (!consumed) return _send(res, 200, { ok: true, state: 'consumed' });
    await _ready();
    let grant = null;
    try {
      grant = await _buildGrant();
    } catch (error) {
      _logError('[machine-pairing-requests] grant build failed:', (error && error.message) || error);
      try { store.releaseMachinePairingRequest(db, request.id); } catch (releaseError) { _logError('[machine-pairing-requests] release failed:', (releaseError && releaseError.message) || releaseError); }
      return _send(res, 503, { ok: false, error: 'machine_pairing_busy', retryable: true });
    }
    return _send(res, 200, { ok: true, state: 'approved', grant });
  }
  return _send(res, 200, { ok: true, state: 'consumed' });
}

/** The owner-only gate shared by approve and deny. */
function _requireOwner(req, res) {
  const auth = req && req.ctmAuth;
  // A request on this box's own loopback (no relay or reach ingress: auth-context resolves a reach link
  // BEFORE the loopback shortcut) is the local owner, exactly as for `POST /api/machine-self`. Without
  // this the box's own owner could never start `join-outbound` from the box itself.
  const localOwner = !!(auth && auth.authenticated === true && auth.isLoopback === true && auth.source === 'loopback');
  if (!localOwner && !isOwnerPrincipal(auth)) {
    _send(res, 403, { ok: false, error: 'owner_only' });
    return false;
  }
  return true;
}

function _decisionBy(req) {
  const auth = req && req.ctmAuth;
  return String((auth && (auth.deviceId || auth.source || auth.principal?.kind)) || 'owner');
}

/**
 * The approve CORE: the store write, then the roster registration — no `req`/`res`. The HTTP
 * handler AND the `machine_join` owner-ask branch (lib/owner-asks-machine-join.js, via
 * `machineJoinDeciderDeps()`) call THIS, so there is exactly one approval path. The store's own codes
 * throw through; a registration fault is REPORTed and the request stays approved (partial success,
 * exactly as before).
 */
async function approveMachinePairingRequestCore(requestId, { decisionBy = 'owner' } = {}) {
  const db = _db();
  const request = store.approveMachinePairingRequest(db, requestId, { decisionBy });
  try {
    await _registerMember(request);
  } catch (error) {
    // REPORT: the approval is already committed; a registration fault is logged and surfaced as a
    // partial success so the owner's single tap is not silently swallowed (the request stays approved).
    _logError('[machine-pairing-requests] roster registration failed:', (error && error.message) || error);
  }
  _markOwnerAsksDirty();
  return request;
}

/** The deny CORE: the store write alone (no roster change), shared by the HTTP handler and the ask branch. */
async function denyMachinePairingRequestCore(requestId, { decisionBy = 'owner' } = {}) {
  const db = _db();
  const request = store.denyMachinePairingRequest(db, requestId, { decisionBy });
  _markOwnerAsksDirty();
  return request;
}

/**
 * Republish this box's owner-ask set so a new / settled reverse-join card reaches every hub (and
 * the phone) promptly instead of at the next poll. Best-effort: with the lane off or not booted there is
 * no outbox, and a throwing republish is REPORTed, never surfaced into the request path.
 */
function _markOwnerAsksDirty() {
  try {
    const outbox = require('../owner-asks').activeOutbox();
    if (outbox && typeof outbox.markDirty === 'function') outbox.markDirty();
  } catch (error) {
    _logError('[machine-pairing-requests] owner-ask republish failed:', (error && error.message) || error);
  }
}

/**
 * The deps the `machine_join` owner-ask decider binds to (lib/owner-asks-machine-join.js). The
 * approve/deny functions ARE the cores above, so an in-inbox Approve and `POST …/approve` do the same
 * thing. `markDirty` is left out on purpose: each core already republishes.
 */
function machineJoinDeciderDeps() {
  return {
    approve: (requestId) => approveMachinePairingRequestCore(requestId),
    deny: (requestId) => denyMachinePairingRequestCore(requestId),
    publicRequest: _publicRequest,
  };
}

async function handleApprove(req, res, requestId) {
  if (!_requireOwner(req, res)) return;
  if (!_dbOr500(res)) return;
  let request = null;
  try {
    request = await approveMachinePairingRequestCore(requestId, { decisionBy: _decisionBy(req) });
  } catch (error) {
    const code = (error && error.message) || NOT_FOUND;
    return _send(res, _statusFor(code), { ok: false, error: code });
  }
  return _send(res, 200, { ok: true, request: _publicRequest(request), card: store.cardForRequest(request) });
}

async function handleDeny(req, res, requestId) {
  if (!_requireOwner(req, res)) return;
  if (!_dbOr500(res)) return;
  let request = null;
  try {
    request = await denyMachinePairingRequestCore(requestId, { decisionBy: _decisionBy(req) });
  } catch (error) {
    const code = (error && error.message) || NOT_FOUND;
    return _send(res, _statusFor(code), { ok: false, error: code });
  }
  return _send(res, 200, { ok: true, request: _publicRequest(request), card: store.cardForRequest(request) });
}

/** Dismiss the CARD — never a decision. Kept off the request state machine. */
async function handleDismiss(req, res, requestId) {
  if (!_requireOwner(req, res)) return;
  const db = _dbOr500(res);
  if (!db) return;
  let request = null;
  try {
    request = store.dismissMachinePairingRequest(db, requestId);
  } catch (error) {
    const code = (error && error.message) || NOT_FOUND;
    return _send(res, _statusFor(code), { ok: false, error: code });
  }
  _markOwnerAsksDirty();
  return _send(res, 200, { ok: true, request: _publicRequest(request) });
}

/** The owner-facing read: pending requests with their cards. Requires the owner principal. */
async function handleList(req, res) {
  if (!_requireOwner(req, res)) return;
  const db = _dbOr500(res);
  if (!db) return;
  const requests = store.listPendingMachinePairingRequests(db);
  return _send(res, 200, {
    ok: true,
    requests: requests.map((request) => ({ ..._publicRequest(request), card: store.cardForRequest(request) })),
  });
}

/**
 * M's own driver route — `POST /api/machine-pairing/join-outbound { coordinatorUrl,
 * coordinatorId }` (loopback owner only). It runs `startJoinOutbound`
 * (lib/machine-pairing-join-outbound.js), which proves the coordinator origin BEFORE sending anything
 * and CREATEs the request, then answers `202 { ok, state:'pending', requestId, compare, card }`
 * IMMEDIATELY — `compare` is the code M's UI shows so the owner can match it against C's card while the
 * request is still pending — and continues the poll → `applyPoolJoin` in the BACKGROUND. The poll's
 * outcome is reported by `GET /api/machine-pairing/join-outbound`.
 *
 * The poll secret never leaves this function. `startJoinOutbound` hands it to the `onCreated`
 * callback, which captures it in a closure for the background poll; it is NOT a field of any response
 * body. `_deps.startJoinOutbound`/`_deps.pollJoinOutbound` are the test seams; production uses the real
 * driver. `_joinAttempt` (module state, one per box) holds the running attempt.
 */
/**
 * The owner started this join on this box (`_requireOwner` admitted the POST) and approved it on the
 * coordinator, so the join also pins that coordinator as this box's population assignment — the one
 * thing the pool uplink dials (lib/pool-uplink.js `assignment()`). Without it the box is a pool member
 * with nobody to dial (uplink `no_coordinator`). An assignment the owner already pinned is never
 * overwritten.
 */
async function _pinCoordinator(coordinatorId) {
  const pin = _deps && typeof _deps.pinCoordinator === 'function' ? _deps.pinCoordinator : null;
  if (pin) return pin(coordinatorId);
  const population = require('../population-configuration');
  const current = population.currentPopulationConfiguration();
  if (current.configured === true && current.assignment) return null;
  const poolId = population.activePoolId();
  if (!poolId) { const e = new Error('no active pool after join'); e.code = 'population_pool_required'; throw e; }
  const revision = Number(current.revision) || 0;
  return population.setPopulationConfiguration(
    { expectedRevision: revision, assignment: { poolId, authorityId: 'join-outbound', revision: revision + 1, coordinatorIds: [String(coordinatorId)] } },
    { isOwner: true, principalId: 'join-outbound-owner' },
  );
}

async function handleJoinOutbound(req, res) {
  if (!_requireOwner(req, res)) return;
  // ONE attempt at a time. A second POST while one is pending is refused; only a terminal state
  // (approved/denied/expired/refused/apply_failed) lets a new attempt start.
  if (_joinAttempt && _joinAttempt.state === 'pending') {
    return _send(res, 409, { ok: false, error: 'join_outbound_in_progress' });
  }
  let body = null;
  try {
    body = await _readJson(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const start = (_deps && typeof _deps.startJoinOutbound === 'function')
    ? _deps.startJoinOutbound
    : require('../machine-pairing-join-outbound').startJoinOutbound;
  const poll = (_deps && typeof _deps.pollJoinOutbound === 'function')
    ? _deps.pollJoinOutbound
    : require('../machine-pairing-join-outbound').pollJoinOutbound;
  const outboundDeps = { ..._productionJoinDeps(), ...((_deps && _deps.joinOutboundDeps) || {}) };
  let secret = null; // captured from onCreated, held only in this closure — never on the wire
  let started = null;
  try {
    started = await start(
      { coordinatorUrl: body && body.coordinatorUrl, coordinatorId: body && body.coordinatorId },
      { ...outboundDeps, onCreated: (created) => { secret = created.secret; } },
    );
  } catch (error) {
    _logError('[machine-pairing-requests] join-outbound start failed:', (error && error.message) || error);
    _joinAttempt = { state: 'refused', requestId: null, compare: null, error: 'join_outbound_failed', since: Date.now() };
    return _send(res, 500, _attemptBody(false));
  }
  if (!started || started.ok !== true) {
    const verdict = started || { state: 'refused', error: 'join_outbound_failed' };
    _joinAttempt = {
      state: verdict.state || 'refused',
      requestId: verdict.requestId || null,
      compare: verdict.compare || null,
      error: verdict.error || 'join_outbound_failed',
      since: Date.now(),
    };
    const status = verdict.state === 'refused' && verdict.phase === 'verify' ? 502 : 400;
    return _send(res, status, _attemptBody(false));
  }
  _joinAttempt = { state: 'pending', requestId: started.requestId, compare: started.compare, card: started.card || null, error: null, since: Date.now() };
  const attempt = _joinAttempt;
  // The poll → apply runs in the BACKGROUND; the POST has already returned. `promise` is the
  // in-flight work (a test seam — it is never serialized).
  attempt.promise = (async () => {
    let final = null;
    try {
      final = await poll(started, { ...outboundDeps, secret });
    } catch (error) {
      _logError('[machine-pairing-requests] join-outbound poll failed:', (error && error.message) || error);
      final = { state: 'refused', error: 'join_outbound_failed' };
    }
    if (final && final.ok === true && final.state === 'approved') {
      try {
        await _pinCoordinator(started.coordinatorId);
      } catch (error) {
        // REPORT: the grant is installed but the uplink has no coordinator to dial — named, not swallowed.
        _logError('[machine-pairing-requests] join-outbound coordinator pin failed:', (error && error.message) || error);
        final = { ...final, ok: false, state: 'pin_failed', error: (error && error.code) || 'coordinator_pin_failed' };
      }
    }
    if (attempt === _joinAttempt) {
      attempt.state = (final && final.state) || 'refused';
      attempt.error = (final && final.error) || null;
    }
    return final;
  })();
  return _send(res, 202, { ok: true, state: 'pending', requestId: started.requestId, compare: started.compare, card: started.card || null });
}

/** The owner-facing status of M's single in-flight reverse-join attempt ('idle' when none). */
async function handleJoinOutboundStatus(req, res) {
  if (!_requireOwner(req, res)) return;
  return _send(res, 200, _attemptBody(true));
}

/**
 * The wire shape of `_joinAttempt`. `ok` is the HTTP outcome's success flag, not the attempt's;
 * the attempt's own state is always `state`. NEVER includes the poll secret or the token.
 */
function _attemptBody(ok) {
  const attempt = _joinAttempt;
  if (!attempt) return { ok, state: 'idle', requestId: null, compare: null, since: null };
  return {
    ok,
    state: attempt.state,
    requestId: attempt.requestId || null,
    compare: attempt.compare || null,
    ...(attempt.error ? { error: attempt.error } : {}),
    since: attempt.since || null,
  };
}

/** The wire shape of a request: NEVER the secret hash and never the member key's full value. */
function _publicRequest(request) {
  return {
    requestId: request.id,
    name: request.name,
    instanceId: request.instanceId,
    keyFingerprint: store.memberKeyFingerprint(request.memberKey),
    compare: request.compare,
    state: store.machinePairingRequestState(request, Date.now()),
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
    dismissedAt: request.dismissedAt,
  };
}

function register() {
  registerApiRoutes('machine-pairing-requests', [
    // PRE-AUTH: dispatched before the auth wall, so it carries no auth-rules row.
    { phase: 'api-cloudflare', method: 'POST', path: '/api/machine-pairing/requests', handler: (req, res) => handleCreate(req, res) },
    { phase: 'api-cloudflare', method: 'POST', regex: /^\/api\/machine-pairing\/requests\/([^/]+)\/poll$/, handler: (req, res, url, params) => handlePoll(req, res, decodeURIComponent(params[1])) },
    // POST-AUTH: the owner decision — normal wall, owner principal re-checked in the handler.
    { method: 'GET', path: '/api/machine-pairing/requests', handler: (req, res) => handleList(req, res) },
    { method: 'POST', regex: /^\/api\/machine-pairing\/requests\/([^/]+)\/approve$/, handler: (req, res, url, params) => handleApprove(req, res, decodeURIComponent(params[1])) },
    { method: 'POST', regex: /^\/api\/machine-pairing\/requests\/([^/]+)\/deny$/, handler: (req, res, url, params) => handleDeny(req, res, decodeURIComponent(params[1])) },
    { method: 'POST', regex: /^\/api\/machine-pairing\/requests\/([^/]+)\/dismiss$/, handler: (req, res, url, params) => handleDismiss(req, res, decodeURIComponent(params[1])) },
    // M's own dial-out driver (loopback owner only). Registered on every box; only a box with an owner
    // session and a coordinator URL ever calls it. POST starts the attempt and returns `pending`
    // at once; GET reports the running attempt's status.
    { method: 'POST', path: '/api/machine-pairing/join-outbound', handler: (req, res) => handleJoinOutbound(req, res) },
    { method: 'GET', path: '/api/machine-pairing/join-outbound', handler: (req, res) => handleJoinOutboundStatus(req, res) },
  ]);
}

module.exports = {
  configure,
  register,
  handleCreate,
  handlePoll,
  handleApprove,
  handleDeny,
  handleDismiss,
  approveMachinePairingRequestCore,
  denyMachinePairingRequestCore,
  machineJoinDeciderDeps,
  handleList,
  handleJoinOutbound,
  handleJoinOutboundStatus,
  _buildGrant,
  _productionJoinDeps,
  _rosterEntries,
  _joinOutboundAttempt: () => _joinAttempt,
  _resetJoinOutbound: () => { _joinAttempt = null; },
};
