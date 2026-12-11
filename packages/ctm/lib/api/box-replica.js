'use strict';

// The
// coordinator's replica RECEIVE surface. Four POST routes, the box half of the exchange:
//
//   POST /api/pool/replica/v1/begin   -> { slot, pass_id?, group_hashes?, page_count? }
//   POST /api/pool/replica/v1/groups  -> { ok, page_hashes }
//   POST /api/pool/replica/v1/pages   -> { ok, written }
//   POST /api/pool/replica/v1/commit  -> { outcome, error_code? }
//
// AUTH. Peer-authenticated with the box's MEMBER credential, exactly like `POST /api/reach/links`
// (lib/auth-rules/init/02.js:1435 `prule.exact('POST', '/api/reach/links', 'admin', true, 'never',
// { peerControl: true })`): the four rows live beside that one, the caller must be the POOL PEER
// principal (`auth.source === 'machine-pool'` with `auth.peerInstanceId`), and there is NO browser or
// owner path — a caller that cannot present the peer credential is refused `replica_peer_required`.
// The peer's own relay ingress is exempted in lib/auth-context.js (`_isSignedReplicaRoute`),
// for the same reason the link announce is: the box dials the coordinator off-LAN through the relay,
// which strips every `x-ctm-*` header, and the SIGNATURE over the request is the proof.
//
// NO WORK HAPPENS HERE. The route validates the principal + the body cap, resolves the box identity,
// and hands off to lib/box-replica-receiver-client.js, which owns the worker thread that runs the
// receiver core. Every refusal the CORE decides (`db_uuid_mismatch`, `disk_low`, `hash_mismatch`,
// `page_count_mismatch`, `quick_check_failed`, `pass_unknown`) is answered as a 200 JSON body — the
// box's transport throws on any non-2xx, so a refusal carried in the body is what makes its outcome
// `refused` with its own `error_code` rather than a generic `http_4xx` failure.
//
// BOX IDENTITY. In `begin`, the instance id is taken ONLY from the AUTHENTICATED peer
// (`auth.peerInstanceId`) — never from the body — and resolved to a box uuid with
// lib/box-identity.js `resolveBoxUuid`. A peer whose id resolves to no box is refused `box_unknown`;
// a body `box_uuid` that disagrees with the authenticated peer's is refused `box_uuid_mismatch`. The
// receiver then files the pass under the RESOLVED box uuid, so a re-minted instance id that a proven
// `machine_id_aliases` row links to the same box keeps landing in the same slot.
//
// FLAG. `MEMDA_BOX_DB_REPLICA !== '0'` (read through lib/env-flags.js, the same parser the box
// half uses, so the two can never disagree). When off, boot() registers nothing and an absent route is
// exactly what the caller sees: a 404.
//
// PAUSE. Beside the four replica routes this module also registers the owner's LOCAL runtime pause:
//
//   GET  /api/box-replica/pause  -> { ok, paused, reason, at }
//   POST /api/box-replica/pause   { paused: boolean, reason?: string } -> { ok, paused, reason, at }
//
// The state lives in `<dataDir>/box-replica-pause.json` (lib/box-replica-pause.js) and is consulted by
// the box-side gate (lib/box-replica-source.js#replicaPassEnabled), which reads the module's in-memory
// cache (`replicaPauseState()`, refreshed async — never a sync read) so a pause takes effect on the next
// pass WITHOUT an env change or a CTM restart. AUTH is the owner/local guard the sibling owner-only
// routes use (lib/api/machine-pairing-requests.js `_requireOwner`, lib/api/machine-uplink-control.js):
// the local loopback owner OR an owner principal (lib/auth-rate-limit.js `isOwnerPrincipal`); anyone
// else gets 403 `owner_only`. The route has no explicit auth-rules row, so the auth wall leaves it
// loopback-only by the same `classifyRule(null)` fallback those siblings rely on — this gate is the
// second, reviewer-visible layer and is the ONLY thing that admits a remote owner principal.

const { registerApiRoutes } = require('../api-router');
const { resolveBoxUuid, recordDeclaredBoxId } = require('../box-identity');
const { canBindPeerBody, readJsonBodyBoundToProof, peerBodyReadFailure } = require('../peer-sign');
const { MACHINE_POOL_SOURCE } = require('../relay-peer-sources');
const { isOwnerPrincipal } = require('../auth-rate-limit');

// The `pages` body cap, matching lib/box-replica-source.js exactly.
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const ROUTE_PREFIX = '/api/pool/replica/v1';

// The owner's runtime PAUSE switch (lib/box-replica-pause.js). A LOCAL owner control on this box,
// never a replica call — so it is a SECOND path beside ROUTE_PREFIX, not one of the four routes (the
// auth-context signed-route pin reads ROUTE_PATHS and must stay exactly the four).
const PAUSE_PATH = '/api/box-replica/pause';

// The four route paths, in ONE place: `register()` builds its table from this list, and
// tests/peer-control-auth-phone-ingress.test.js pins it against the literal set lib/auth-context.js
// `_isSignedReplicaRoute` spells (that module must not require this one, so the two are kept together
// by a test instead of by an import).
const ROUTE_PATHS = Object.freeze([
  `${ROUTE_PREFIX}/begin`,
  `${ROUTE_PREFIX}/groups`,
  `${ROUTE_PREFIX}/pages`,
  `${ROUTE_PREFIX}/commit`,
]);

let _deps = null;
let _registered = false;
let _client = null;

/**
 * @param {{sendJsonResponse?: Function, readJsonRequestBody?: Function, getClient?: Function,
 *          getDb?: Function, now?: Function, warn?: Function}} [deps]
 */
function configure(deps = {}) {
  _deps = {
    sendJsonResponse: typeof deps.sendJsonResponse === 'function' ? deps.sendJsonResponse : null,
    readJsonRequestBody: typeof deps.readJsonRequestBody === 'function' ? deps.readJsonRequestBody : null,
    getClient: typeof deps.getClient === 'function' ? deps.getClient : null,
    getDb: typeof deps.getDb === 'function' ? deps.getDb : null,
    // The pause route's data dir. A test points `dataDir` at a temp dir so the pause file is
    // hermetic; production resolves the canonical CTM data dir (lib/data-dir.js) on the fly.
    dataDir: typeof deps.dataDir === 'string' && deps.dataDir ? deps.dataDir : null,
    getDataDir: typeof deps.getDataDir === 'function' ? deps.getDataDir : null,
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
    warn: typeof deps.warn === 'function' ? deps.warn : (message) => console.warn(message),
  };
  return _deps;
}

/** Test seam: drop the client singleton (and the worker) so a test can point CTM_DATA_DIR at a temp dir. */
function _resetBoxReplicaApiForTests() {
  if (_client && typeof _client.stop === 'function') {
    try { _client.stop(); } catch { /* expected: an already-stopped client needs no stop */ }
  }
  _client = null;
  _deps = null;
  _registered = false;
}

function _send(res, status, payload) {
  if (_deps && _deps.sendJsonResponse) return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** The server's own body reader shape (lib/api/reach.js `_defaultReadJson`), with the 2 MiB cap. */
function _defaultReadJson(req, { limitBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        return; // keep draining: a 413 sent with unread body bytes closes with RST and the client sees EPIPE
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('request_too_large'), { code: 'request_too_large' }));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function _readJson(req) {
  if (_deps && _deps.readJsonRequestBody) return _deps.readJsonRequestBody(req);
  return _defaultReadJson(req);
}

/**
 * The body read, BOUND to the peer proof when the caller is a proven wire peer (the same binding
 * lib/api/reach.js gets from `readPeerControlBody`), but with the 2 MiB cap instead of peer-sign's
 * 1 MiB default — a legal `pages` batch is up to 2 MiB (lib/box-replica-source.js `_pageBatches`), so
 * the default would 413 an ordinary delta. An in-process dispatch (a test's plain-object request, or
 * a proven caller with no readable stream) falls back to the injected/own reader, exactly as
 * `readPeerControlBody` does.
 */
async function _readPeerBody(req) {
  if (canBindPeerBody(req)) {
    const read = await readJsonBodyBoundToProof(req, { limitBytes: MAX_BODY_BYTES });
    if (read && read.ok) return read.body;
    const error = new Error((read && read.code) || 'invalid_json');
    error.code = (read && read.code) || 'invalid_json';
    error.status = (read && read.status) || 400;
    throw error;
  }
  return _readJson(req);
}

/** The flag, through the ONE parser (lib/env-flags.js), polarity matching the box half. */
function _enabled() {
  try {
    return require('../env-flags').boolFlag('MEMDA_BOX_DB_REPLICA', true);
  } catch {
    return true; // expected: no flag module in this tree ⇒ the default-ON polarity
  }
}

/** The receiver client singleton (owns the worker). Built on first use so boot spawns nothing idle. */
function _clientInstance() {
  if (_deps && _deps.getClient) return _deps.getClient();
  if (!_client) {
    const { createReplicaReceiverClient } = require('../box-replica-receiver-client');
    _client = createReplicaReceiverClient({
      dataDir: require('../data-dir').getDataDir(),
      getDb: _deps && _deps.getDb ? _deps.getDb : undefined,
    });
  }
  return _client;
}

/** The core.db handle the box→uuid ledger reads (`lib/box-identity.js`). Null in a dependency-free load. */
function _coreDb() {
  try {
    if (_deps && typeof _deps.getDb === 'function') return _deps.getDb();
    const db = require('../../db');
    return db && typeof db.getDomainDb === 'function' ? db.getDomainDb('core') : null;
  } catch {
    return null; // expected: the route-golden generator loads with no db module — nothing to resolve
  }
}

/** The authenticated POOL PEER principal, or null. No session/owner/loopback caller qualifies. */
function _peerAuth(req) {
  const auth = (req && (req.ctmAuth || req.auth)) || null;
  // Narrow: a replica pass is sent only by a pool box holding the pool secret, never a relay peer.
  if (!auth || auth.source !== MACHINE_POOL_SOURCE || !String(auth.peerInstanceId || '')) return null;
  return auth;
}

/**
 * Read the (bounded, peer-bound) body, or answer the caller and return `{ done: true }`. `bound` is
 * true only when the body was read off the wire and its bytes matched the `content-digest` a PROVEN
 * peer signed (`canBindPeerBody` -> `readJsonBodyBoundToProof`); an in-process/unproven caller is read
 * by the injected/own reader and its body is UNBOUND — see `handleBegin`, which files a declaration
 * only from a bound body.
 */
async function _body(req, res) {
  const bound = canBindPeerBody(req);
  try {
    const parsed = await _readPeerBody(req);
    return { done: false, body: parsed && typeof parsed === 'object' ? parsed : {}, bound };
  } catch (error) {
    const failure = peerBodyReadFailure(error);
    _send(res, failure.status, { ok: false, error: failure.error });
    return { done: true };
  }
}

/**
 * The owner-only gate — the SAME shape lib/api/machine-pairing-requests.js `_requireOwner` and
 * lib/api/machine-uplink-control.js use: a request on this box's own loopback is the local owner, and an
 * owner principal (the owner session, a paired owner device, an owner-enrolled machine) is admitted too.
 * Answers 403 `owner_only` and returns false for anyone else. NEVER an unauthenticated write.
 *
 * @returns {boolean} true when the caller may act
 */
function _requireOwner(req, res) {
  const auth = (req && (req.ctmAuth || req.auth)) || null;
  const localOwner = !!(auth && auth.authenticated === true && auth.isLoopback === true && auth.source === 'loopback');
  if (!localOwner && !isOwnerPrincipal(auth)) {
    _send(res, 403, { ok: false, error: 'owner_only' });
    return false;
  }
  return true;
}

/** The pause module (lib/box-replica-pause.js). Its own require, so a harness that never pauses loads it never. */
function _pauseModule() {
  return require('../box-replica-pause');
}

/** The data dir the pause file lives in: the injected seam, else the canonical CTM data dir. */
function _pauseDataDir() {
  if (_deps && _deps.dataDir) return _deps.dataDir;
  if (_deps && typeof _deps.getDataDir === 'function') return _deps.getDataDir();
  return require('../data-dir').getDataDir();
}

/** The response body a pause read/write answers with, from one state object. */
function _pausePayload(state) {
  return { ok: true, paused: state.paused === true, reason: String(state.reason || ''), at: Number(state.at) || 0 };
}

/**
 * `GET /api/box-replica/pause` — the persisted pause state, read FRESH (async) so an external write is
 * reflected at once. Owner-only. Never throws: the reader is tolerant (an absent/garbled file is "not
 * paused"), so this route has no failure path beyond the auth refusal.
 */
async function handlePauseGet(req, res) {
  if (!_requireOwner(req, res)) return undefined;
  const state = await _pauseModule().refreshReplicaPause({ dataDir: _pauseDataDir() });
  return _send(res, 200, _pausePayload(state));
}

/**
 * `POST /api/box-replica/pause` — body `{ paused: boolean, reason?: string }`. Owner-only. Writes the
 * pause file and answers the resulting state; a change of state is logged
 * `[box-replica] paused=<bool> reason=<text> by=api`. A non-boolean `paused` is refused 400 — the body
 * shape is part of the contract, and a silent coercion would let `{paused:"true"}` read as a pause.
 */
async function handlePausePost(req, res) {
  if (!_requireOwner(req, res)) return undefined;
  const read = await _body(req, res);
  if (read.done) return undefined;
  const body = read.body || {};
  if (typeof body.paused !== 'boolean') return _send(res, 400, { ok: false, error: 'invalid_body' });
  const pause = _pauseModule();
  const dataDir = _pauseDataDir();
  const before = await pause.refreshReplicaPause({ dataDir });
  const state = await pause.writeReplicaPause({ dataDir, paused: body.paused, reason: body.reason == null ? '' : String(body.reason) });
  if (before.paused !== state.paused || before.reason !== state.reason) {
    try { console.log(`[box-replica] paused=${state.paused} reason=${state.reason} by=api`); }
    catch { /* expected: a log sink fault costs only the console line -- the state is already persisted */ }
  }
  return _send(res, 200, _pausePayload(state));
}

/**
 * `begin`. The identity is resolved from the AUTHENTICATED peer id — never the body — so the slot
 * is where the credential says the box belongs.
 *
 * A LAN-direct box never runs the reach announce that files a `declared` row, so its ledger row can
 * be missing even though it holds a minted `machine_self.box_uuid`. When the authenticated peer
 * resolves to NO box and the peer-BOUND body carries a `box_uuid`, file it with the same writer the
 * announce uses (`recordDeclaredBoxId`, source 'declared', alias propagation included) under the
 * AUTHENTICATED id — never a body id — then resolve again. The filing is skipped whenever a row
 * already exists, so a disagreeing body keeps today's `box_uuid_mismatch` and no proven/owner row is
 * ever overwritten. Best-effort: a write failure leaves today's `box_unknown` refusal and never
 * throws out of the route.
 */
async function handleBegin(req, res) {
  const auth = _peerAuth(req);
  if (!auth) return _send(res, 403, { ok: false, error: 'replica_peer_required' });
  const read = await _body(req, res);
  if (read.done) return undefined;
  const source = read.body;
  const peerInstanceId = String(auth.peerInstanceId);
  const core = _coreDb();
  let resolved = null;
  try {
    resolved = resolveBoxUuid(core, peerInstanceId);
  } catch {
    resolved = null; // expected: an unreadable identity ledger resolves no box (a clean refusal)
  }
  let boxUuid = String((resolved && resolved.boxUuid) || '');
  if (!boxUuid && read.bound) {
    const declared = String(source.box_uuid || '').trim();
    if (declared) {
      try {
        recordDeclaredBoxId(core, { instanceId: peerInstanceId, boxUuid: declared, nowMs: _deps && typeof _deps.now === 'function' ? _deps.now() : Date.now() });
        resolved = resolveBoxUuid(core, peerInstanceId);
        boxUuid = String((resolved && resolved.boxUuid) || '');
      } catch {
        // expected: a write failure is best-effort — the route keeps its box_unknown refusal
      }
    }
  }
  if (!boxUuid) return _send(res, 200, { slot: 'refused', error_code: 'box_unknown' });
  const bodyBoxUuid = String(source.box_uuid || '');
  if (bodyBoxUuid && bodyBoxUuid !== boxUuid) {
    return _send(res, 200, { slot: 'refused', error_code: 'box_uuid_mismatch' });
  }
  const result = await _clientInstance().begin({
    ...source,
    box_uuid: boxUuid,
    instance_id: peerInstanceId,
    db_name: String(source.db_name || ''),
  });
  return _send(res, 200, result || { slot: 'refused', error_code: 'receiver_error' });
}

/** `groups`/`pages`/`commit` — one principal check, then hand the body straight to the receiver. */
async function _forward(op, req, res) {
  const auth = _peerAuth(req);
  if (!auth) return _send(res, 403, { ok: false, error: 'replica_peer_required' });
  const read = await _body(req, res);
  if (read.done) return undefined;
  const result = await _clientInstance()[op](read.body);
  return _send(res, 200, result || (op === 'commit' ? { outcome: 'refused', error_code: 'receiver_error' } : { ok: false, error_code: 'receiver_error' }));
}

const handleGroups = (req, res) => _forward('groups', req, res);
const handlePages = (req, res) => _forward('pages', req, res);
const handleCommit = (req, res) => _forward('commit', req, res);

/**
 * Boot: register the four routes ONCE when the flag is on. A flag-off boot registers nothing — the
 * path is then unknown to the dispatcher, which is a 404, "like an absent route".
 */
function boot(options = {}) {
  if (options.deps) configure(options.deps);
  if (!_enabled()) return null;
  if (!_registered) {
    register();
    _registered = true;
  }
  return _clientInstance();
}

/** Register the four routes and the owner pause routes. Unconditional (the route-golden generator calls this directly). */
function register() {
  const handlers = { begin: handleBegin, groups: handleGroups, pages: handlePages, commit: handleCommit };
  registerApiRoutes('box-replica', ROUTE_PATHS.map((path) => ({
    method: 'POST',
    path,
    handler: (req, res) => handlers[path.slice(ROUTE_PREFIX.length + 1)](req, res),
  })));
  // The owner's LOCAL pause switch. A second registration (same group) beside the replica-route table, so
  // ROUTE_PATHS stays exactly the four signed replica routes lib/auth-context.js pins.
  registerApiRoutes('box-replica', [
    { method: 'GET', path: PAUSE_PATH, handler: handlePauseGet },
    { method: 'POST', path: PAUSE_PATH, handler: handlePausePost },
  ]);
}

module.exports = {
  configure,
  register,
  boot,
  handleBegin,
  handleGroups,
  handlePages,
  handleCommit,
  handlePauseGet,
  handlePausePost,
  _peerAuth,
  _requireOwner,
  _readPeerBody,
  _enabled,
  _resetBoxReplicaApiForTests,
  MAX_BODY_BYTES,
  ROUTE_PREFIX,
  ROUTE_PATHS,
  PAUSE_PATH,
};
