'use strict';

// The
// PARTICIPANT surface. Every machine exposes this small owner-only API so the owner's orchestrator
// can drive one switch over the owner channel without a second control plane:
//
//   PUT    /api/coordinator-switch/claim              the new coordinator CLAIMS the switch (self)
//   DELETE /api/coordinator-switch/claim/:switchId    … and releases an abandoned claim
//   PUT    /api/coordinator-switch/fence              the old primary FENCES itself (self is primary)
//   GET    /api/coordinator-switch/capacity           free/held bytes, for the copy preflight
//   POST   /api/coordinator-switch/rehome             the memory-home move, forwarded to local Memda
//   GET    /api/coordinator-switch/facts              everything the planner needs about THIS box
//
// COMPOSITION ONLY. Nothing here owns policy: the switch row is the store's (`switchStart` /
// `switchAdvance` / `switchRead` through lib/hub-role.js#switchStoreCall), the fence view is
// lib/population-runtime.js's (`setFence`), the assignment is lib/population-configuration.js's
// cache, and the Memda membership/vector facts are the LOCAL Memda's answer. Every route is
// owner-only and flag-gated (lib/coordinator-switch-flag.js) — the same posture as its hub-role
// sibling, whose `ownerPrincipal` and `readJsonSafe` are REUSED rather than re-derived, so the two
// surfaces can never disagree about who the owner is. They arrive INJECTED through `register(deps)`
// (lib/api/hub-role.js#register passes its own), NOT by requiring './hub-role' back: the edge
// hub-role → coordinator-switch is one-way on purpose, so neither module's load order can change
// the other's behaviour and the dependency lint sees no cycle between two route surfaces.
//
// THERE IS NO `progress` ROUTE. Progress/ETA is computed by the orchestrator from the per-member
// facts below (keeping the planner — not the participant — the only thing that
// knows about a switch). Producers are untouched: `facts` READS what the box already holds.
//
// `facts` is ONE object of constant shape. Each sub-read is INDEPENDENT: a failing source yields
// null/empty for its own fields plus one entry in `unavailable`, so a box with a stalled Memda
// still answers 200 with everything else (a participant that 500s takes the whole switch down with
// it). The route never throws and never 500s because one source is down.

const crypto = require('node:crypto');
const path = require('node:path');

const { registerApiRoutes } = require('../api-router');
// The pure planner. The switch PLAN is DECIDED there (revision arithmetic, the transition table,
// the cancel pivot, progress/ETA from vectors) and only READ here — this module re-derives no rule the
// planner owns, so the surface and the reconciler can never disagree about the plan.
const {
  KINDS, revisionsOf, cancelCheck, progressOf, etaOf, stallOf, stepsOf, TAKEOVER_PROBE_GAP_MS, phoneAuthFacts,
} = require('../coordinator-switch');
// The runtime's OWN coordinator allowlist. The preflight asks the same question
// lib/population-runtime.js answers when it admits an interest, so the row cannot drift from the rule
// it is warning about.
const { COORDINATOR_STATES } = require('../population-runtime');

const BODY_LIMIT_BYTES = 64 * 1024;
// The two switch phases that END a row: a release of one is idempotent, not a transition.
const TERMINAL_PHASES = Object.freeze(['done', 'cancelled']);
// The per-consumer vector maps are BOUNDED: the answer describes this machine, never the pool's
// whole roster of origins, so a box holding a long replication tail cannot answer an unbounded object.
const MAX_VECTOR_ORIGINS = 32;
// The host-stats history keeps ≤1440 rows (one per 60 s, 24 h — see server/parts/27-state-sync.js's
// record hook), so this window+limit pair always contains the newest sample.
const HOST_SAMPLE_WINDOW_MS = 24 * 60 * 60 * 1000;
const HOST_SAMPLE_LIMIT = 1440;
// The DB footprint `capacity` sums: the CTM store and the Memda brain, each with its WAL/SHM
// sidecars (the same names lib/storage-migration.js resolves for the two data dirs).
const DB_FILES = Object.freeze([
  'task-manager.db', 'task-manager.db-wal', 'task-manager.db-shm',
  'memda-brain.db', 'memda-brain.db-wal', 'memda-brain.db-shm',
]);
const REHOME_PATH = '/api/memda/sync/v2/rehome';
// The closed set of scalar fields a store refusal may publish. An internal message, a stack or an
// arbitrary property is never forwarded — only the facts a reconciler can act on.
const SAFE_ERROR_FIELDS = Object.freeze([
  'switchId', 'role', 'phase', 'field', 'from', 'to', 'reason',
  'orchestratorInstanceId', 'targetId', 'appliedPrimary', 'heldRevision',
]);

let _deps = _defaultDeps();
let _registered = false;
/**
 * The owner's in-memory PREFLIGHT records, `id -> {kind, target, oldPrimaryId, R,
 * priorIds, poolId, blocking, expiresAt}`. Deliberately NOT durable: a preflight is a preview a human
 * is reading right now, and the switch's real state is the durable row `switchStart` writes. A
 * restart therefore invalidates every token (never replays one), exactly as lib/hub-role.js's own
 * `_preflights` map does.
 */
let _preflights = new Map();

function _defaultDeps() {
  return {
    // Injected by lib/api/hub-role.js#register (its own configured deps) in production; null here
    // means "resolve the process singleton lazily", never "unavailable".
    dbModule: null,
    hubRole: null,
    population: null,
    runtime: null,
    memdaClient: null,
    dataDir: null,
    statfs: null,
    fs: null,
    now: () => Date.now(),
    randomUUID: () => crypto.randomUUID(),
    // The 30 s takeover probe gap is a REAL wait in production and an injected no-op in a
    // test: the clock is what decides, never how long the process actually slept.
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    // The owner-channel orchestration lib/api/hub-role.js already owns (identity pin + closed
    // route), handed over by `register()` rather than required back — hub-role requires THIS module at
    // load time, so requiring it back in a function body would put the two route surfaces in one
    // dependency cycle (`tools/dependency-lint.js` holds cycles at 0).
    forwardOwnerRoute: null,
    // The reconciler — injected (never required), for the same cycle reason as
    // `forwardOwnerRoute` above; see `_reconcilerSnapshot()`.
    reconciler: null,
    selfInstanceId: null,
    sendJsonResponse: null,
    readJsonRequestBody: null,
    // The owner check and the bounded body reader, both handed over by lib/api/hub-role.js#register.
    // They are NOT defaulted to a require of that file (that would be a cycle); an unwired surface
    // fails CLOSED — no owner check means no route answers, and no body reader means no write parses.
    ownerPrincipal: null,
    // The req-aware variant, which additionally admits the pool peer bearer on the
    // rows the ONE auth-rule table marks `peerOwner`. Injected for the same cycle reason as
    // `ownerPrincipal`; null falls back to the principal check alone.
    ownerContextFor: null,
    readJsonSafe: null,
    flagEnabled: null,
    latestHostSample: null,
    // The DB-owner MUTATION RUNNER, the seam the conversation-sync ops must be
    // reached through — `_deps.dbModule` is the main process's db-owner-client PROXY, whose closed
    // mutation surface returns `undefined` for `conversationSyncVector` (that action exists only in
    // db.js's DB_OWNER_MUTATION_ACTIONS map, never on its `module.exports`), so the facts route's
    // conversation read threw "conversation owner op unavailable" on every tick. `null` here means
    // "no runner was injected" and the raw-proxy read below is used, exactly as lib/population-data.js
    // falls back; it is never a second, disagreeing source of truth.
    runOwnerAction: null,
    // The phone-auth parity COUNT reader, injected by the boot wiring
    // (lib/api/phone-auth.js#bootPhoneAuth). `null` is an UNREADABLE reading, never a fabricated 0.
    phoneAuthCount: null,
  };
}

/** SPARSE merge: a caller hands only the seams it means to replace; the rest keep their defaults. */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') _deps = { ..._deps, ...deps };
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
  _preflights = new Map();
}

// --- lazy singletons (one-way edge: lib/api/hub-role.js requires THIS module, never the reverse) ---

function _hubRole() { return _deps.hubRole || require('../hub-role'); }
function _population() { return _deps.population || require('../population-configuration'); }
function _runtime() { return _deps.runtime || require('../population-runtime'); }
function _memda() { return _deps.memdaClient || require('../memda-client'); }
function _localMemdaPaths() { return require('../population-data-native').LOCAL_MEMDA_PATHS; }
function _fs() { return _deps.fs || require('node:fs'); }

function _dataDir() {
  if (_deps.dataDir) return typeof _deps.dataDir === 'function' ? String(_deps.dataDir()) : String(_deps.dataDir);
  return String(require('../data-dir').getDataDir());
}

function _statfs() {
  if (typeof _deps.statfs === 'function') return _deps.statfs;
  const fs = _fs();
  return typeof fs.statfsSync === 'function' ? fs.statfsSync.bind(fs) : null;
}

function _now() {
  try { return Number(_deps.now()) || 0; } catch { return 0; }
}

/** THIS box's own identity: the injected accessor, else the hub-role facade's minted id. */
function _selfId() {
  const raw = _deps.selfInstanceId;
  let value = raw;
  if (typeof raw === 'function') {
    try { value = raw(); } catch { value = ''; /* expected: an unminted identity reads as empty */ }
  }
  if (value) return String(value);
  try { return String(_hubRole().selfInstanceId() || ''); } catch { return ''; }
}

/** The owner principal — the SAME check lib/api/hub-role.js applies to its own routes, injected. */
function _ownerPrincipal(auth) {
  return typeof _deps.ownerPrincipal === 'function' ? _deps.ownerPrincipal(auth) : null;
}

/**
 * The req-aware
 * owner decision, `lib/api/hub-role.js#ownerContextFor` handed over by `register()`. Its extra branch
 * — a peer-control principal on a row the ONE rule table marks `peerOwner` — is what keeps the
 * participant verbs working on the owner machine channel: this surface is dialled by
 * the owner machine channel with the pool bearer from a non-loopback socket, exactly like the
 * hub-role rows. It stays owner-only for a non-peer caller, and the switch's OWN orchestrator rows
 * carry no `peerOwner` flag, so the pool bearer is still refused on them (no second hop).
 *
 * An unwired surface falls back to the principal check alone — the peer-owner widening is never
 * assumed, only ever read from the ONE rule table.
 */
function _ownerContext(req) {
  if (typeof _deps.ownerContextFor === 'function') return _deps.ownerContextFor(req) || null;
  return _ownerPrincipal(req && req.ctmAuth) || null;
}

function _flagEnabled() {
  if (typeof _deps.flagEnabled === 'function') return _deps.flagEnabled() === true;
  return require('../coordinator-switch-flag').coordinatorSwitchEnabled() === true;
}

// --- HTTP plumbing ------------------------------------------------------------------------------

function _send(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/**
 * The one gate every route passes: the flag FIRST (a disabled feature is a 404, never a 403 — the
 * route does not exist), then the owner principal (403 not_owner for any machine/pool/reach caller,
 * EXCEPT the peer-owner case described on `_ownerContext`).
 */
function _guard(req, res) {
  if (!_flagEnabled()) {
    _send(res, 404, { ok: false, error: 'not_found' });
    return false;
  }
  if (!_ownerContext(req)) {
    _send(res, 403, { ok: false, code: 'not_owner' });
    return false;
  }
  return true;
}

async function _readBody(req, res) {
  if (typeof _deps.readJsonSafe !== 'function') {
    // REPORTed, never swallowed: a write route on an unwired surface must not look like a client error.
    console.error('[coordinator-switch] no readJsonSafe is configured; refusing to parse a write body');
    _send(res, 500, { ok: false, code: 'switch_failed' });
    return null;
  }
  const parsed = await _deps.readJsonSafe(req);
  if (!parsed.ok) {
    _send(res, parsed.status, { ok: false, code: parsed.code });
    return null;
  }
  return parsed.body;
}

/** A store refusal keeps its code, its status and its safe closed fields; anything else is REPORTed. */
function _fail(res, error, what) {
  const code = String((error && error.code) || '');
  const status = Number(error && error.status);
  if (code && Number.isInteger(status) && status >= 400 && status <= 599) {
    const body = { ok: false, code };
    for (const field of SAFE_ERROR_FIELDS) {
      const value = error[field];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') body[field] = value;
    }
    _send(res, status, body);
    return;
  }
  console.error(`[coordinator-switch] ${what} failed:`, (error && error.message) || String(error));
  _send(res, 500, { ok: false, code: 'switch_failed' });
}

function _storeCall(op, args) {
  return _hubRole().switchStoreCall(op, args);
}

function _rowOf(result) {
  return result && result.row && typeof result.row === 'object' ? result.row : null;
}

// --- 1/2. the target's claim ---------------------------------------------------------------------

/**
 * `PUT /api/coordinator-switch/claim` — the new coordinator records its OWN participation. The body
 * carries the switch identity the orchestrator planned; `role`/`phase` are OURS (a caller cannot
 * claim in another role or land in another phase), and the store owns every other rule —
 * `switch_in_progress` when a second switch id is already active in this role, `switch_identity_conflict`
 * when the same id arrives with a different identity, and `replayed: true` when nothing was written.
 */
async function handleClaim(req, res) {
  if (!_guard(req, res)) return;
  const body = await _readBody(req, res);
  if (!body) return;
  const self = _selfId();
  if (String(body.targetId || '') !== self) {
    _send(res, 409, { ok: false, code: 'switch_target_mismatch', targetId: self });
    return;
  }
  try {
    const result = await _storeCall('switchStart', { ...body, role: 'target', phase: 'preparing', at: _now() });
    _send(res, 200, { ok: true, row: _rowOf(result), replayed: !!(result && result.replayed) });
  } catch (error) { _fail(res, error, 'claim'); }
}

/**
 * `DELETE /api/coordinator-switch/claim/:switchId` — abandon a claim this box is still holding. The
 * row is READ first: a terminal row is answered `{ok:true, row, already:true}` (a release is
 * idempotent, never a transition), an active one is advanced to `cancelled`.
 */
async function handleClaimRelease(req, res, _url, params) {
  if (!_guard(req, res)) return;
  const switchId = String((params && params[1]) || '');
  if (!switchId) { _send(res, 404, { ok: false, code: 'switch_not_found' }); return; }
  try {
    const read = await _storeCall('switchRead', { switchId, role: 'target' });
    const row = read && Array.isArray(read.rows) ? read.rows[0] : null;
    if (!row) { _send(res, 404, { ok: false, code: 'switch_not_found', switchId }); return; }
    if (TERMINAL_PHASES.includes(String(row.phase))) {
      _send(res, 200, { ok: true, row, already: true });
      return;
    }
    const advanced = await _storeCall('switchAdvance', {
      switchId, role: 'target', fromPhase: String(row.phase), toPhase: 'cancelled', at: _now(),
    });
    _send(res, 200, { ok: true, row: _rowOf(advanced) || row });
  } catch (error) { _fail(res, error, 'claim release'); }
}

// --- 3. the old primary's fence ------------------------------------------------------------------

/**
 * `PUT /api/coordinator-switch/fence` — the outgoing primary records the fence and installs it in
 * lib/population-runtime.js. BOTH halves matter: the row is the durable fact a restart trusts, and
 * the runtime view is what makes THIS process answer a stale own-origin sender with `population_moved`
 * naming the target. A caller that is not the APPLIED primary is refused before either write.
 */
async function handleFence(req, res) {
  if (!_guard(req, res)) return;
  const body = await _readBody(req, res);
  if (!body) return;
  const self = _selfId();
  const applied = _appliedAssignment();
  const appliedPrimary = applied && applied.coordinatorIds.length ? applied.coordinatorIds[0] : null;
  if (!appliedPrimary || appliedPrimary !== self) {
    _send(res, 409, {
      ok: false, code: 'switch_not_primary', appliedPrimary, heldRevision: applied ? applied.revision : 0,
    });
    return;
  }
  try {
    const result = await _storeCall('switchStart', {
      switchId: body.switchId,
      role: 'source',
      kind: 'switch',
      poolId: body.poolId,
      orchestratorId: body.orchestratorId,
      oldPrimaryId: self,
      targetId: body.targetId,
      priorIds: body.priorIds,
      baseRevision: body.baseRevision,
      finalRevision: body.finalRevision,
      phase: 'fenced',
      reason: 'switch',
      at: _now(),
    });
    _runtime().setFence({
      switchId: body.switchId, targetId: body.targetId, finalRevision: body.finalRevision, reason: 'switch',
    });
    _send(res, 200, { ok: true, row: _rowOf(result), replayed: !!(result && result.replayed) });
  } catch (error) { _fail(res, error, 'fence'); }
}

// --- 4. capacity ---------------------------------------------------------------------------------

/** `GET /api/coordinator-switch/capacity` — the copy preflight's two numbers. */
async function handleCapacity(req, res) {
  if (!_guard(req, res)) return;
  _send(res, 200, { ok: true, ...await _capacityPayload() });
}

/**
 * THIS box's two capacity numbers. Extracted from the route so the owner's preflight can read its OWN
 * machine in process (no HTTP, no listener) while a remote machine answers over the owner channel —
 * one implementation, so "the disk on the target" can never mean two things.
 */
async function _capacityPayload() {
  const dir = _dataDir();
  return { freeBytes: _freeBytes(dir), dataBytes: await _dataBytes(dir) };
}

/** The SAME arithmetic as lib/api/memory-sync-routes.js#_freeBytes: `bavail * bsize`, null on error. */
function _freeBytes(dir) {
  try {
    const statfs = _statfs();
    if (typeof statfs !== 'function') return null;
    const stats = statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null; // expected: an unsupported platform/filesystem — "unknown", never a fabricated number
  }
}

/**
 * The summed on-disk size of this box's two stores. An ABSENT file is normal (a sidecar appears with
 * the first write) and contributes 0; any other stat failure is genuinely unknown and makes the WHOLE
 * field null — a partial sum would under-report the copy the orchestrator is about to plan.
 */
async function _dataBytes(dir) {
  const fs = _fs();
  if (!fs || !fs.promises || typeof fs.promises.stat !== 'function') return null;
  let total = 0;
  for (const name of DB_FILES) {
    try {
      // Sequential on purpose: a handful of stats on one local data dir, never a parallel burst.
      // eslint-disable-next-line no-await-in-loop
      const stats = await fs.promises.stat(path.join(dir, name));
      total += Number(stats.size) || 0;
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; // expected: an absent store/sidecar contributes nothing
      return null; // an unreadable path is "unknown", never a partial sum
    }
  }
  return total;
}

// --- 5. rehome -----------------------------------------------------------------------------------

/**
 * `POST /api/coordinator-switch/rehome` — the owner's memory-home move, forwarded to THIS box's own
 * Memda through the same loopback client lib/api/memory-sync-routes.js uses. Memda's status and
 * body travel through VERBATIM: a stale step stays the 409 `brain_rehome_stale` its caller must
 * re-derive from, never a flattened 502.
 */
async function handleRehome(req, res) {
  if (!_guard(req, res)) return;
  const body = await _readBody(req, res);
  if (!body) return;
  const payload = { homeInstanceId: body.homeInstanceId, revision: body.revision, role: body.role };
  let result;
  try {
    result = await _memda().requestJson(REHOME_PATH, { method: 'POST', body: payload });
  } catch {
    // expected: the local Memda daemon is unreachable (down / mid-restart) — a truthful 503
    _send(res, 503, { ok: false, error: 'memda_unreachable' });
    return;
  }
  const status = Number(result && result.status) || 502;
  const json = result && result.json != null ? result.json : { ok: false, error: 'memda_bad_response' };
  _send(res, status, json);
}

// --- 6. facts ------------------------------------------------------------------------------------

/** The applied assignment (this box's OWN cache read), or null when nothing is configured. */
function _appliedAssignment() {
  let view = null;
  try { view = _population().currentPopulationConfiguration(); } catch { return null; /* expected: an unreadable cache is "not configured" */ }
  if (!view || view.configured !== true) return null;
  const assignment = view.assignment && typeof view.assignment === 'object' ? view.assignment : null;
  if (!assignment) return null;
  // The configuration view's AUTHORITY digest, else today's hash; null when neither.
  const digest = require('../population-contract').storedAssignmentDigest(view);
  return {
    revision: Number.isSafeInteger(Number(view.revision)) ? Number(view.revision) : 0,
    coordinatorIds: Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds.map((id) => String(id)) : [],
    poolId: String(assignment.poolId || ''),
    digest,
  };
}

/** A bounded `{origin: seq}` map: unreadable entries are DROPPED, never coerced to 0. */
function _vectorMap(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const keys = Object.keys(value).filter((key) => typeof key === 'string' && key).sort();
  for (const key of keys.slice(0, MAX_VECTOR_ORIGINS)) {
    const seq = value[key];
    if (Number.isSafeInteger(seq) && seq >= 0) out[key] = seq;
  }
  return out;
}

function _idOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

/** The Memda membership marker, or null when this node has recorded no home at all. */
function _rehomeMarker(membership) {
  if (!membership || typeof membership !== 'object' || Array.isArray(membership)) return null;
  const role = _idOrNull(membership.role);
  const homeInstanceId = _idOrNull(membership.homeInstanceId);
  if (!role && !homeInstanceId) return null;
  const revision = membership.homeRevision;
  return {
    role,
    homeInstanceId,
    homeRevision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
  };
}

function _assigneeId(row) {
  return row && typeof row === 'object' ? _idOrNull(row.assigneeInstanceId) : null;
}

/**
 * The ONE local Memda call facts makes: vector + membership + the active embedding model + the
 * shippable high-water. `includeHeldVector` is an opt-in observation on Memda's
 * vector read — `readVector` sits on the feed's hot path every tick, so the GROUP BY over
 * brain_row_clock is only paid by callers that actually need it, and this is the only one that does.
 */
async function _readBrainFacts() {
  const url = `${_localMemdaPaths().vector}?includeMembership=1&includeEmbeddingModel=1&includeHeldVector=1`;
  const result = await _memda().requestJson(url, { method: 'GET' });
  const status = Number(result && result.status) || 0;
  const json = result ? result.json : null;
  if (status < 200 || status >= 300 || !json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error(`local Memda vector read failed (status ${status})`);
  }
  return json;
}

/**
 * The conversation store's OWN vector read — the same owner op `GET /api/sync/conversation/v2/vector`
 * runs (`conversationSyncVector` -> lib/conversation-sync.js#ownerVector), called directly instead of
 * over HTTP. The op returns `{instanceId, vector, seedDone}` with no envelope, exactly as
 * lib/population-data.js#_localVector reads it.
 *
 * Reached through the DB-owner mutation runner when one is injected, because
 * `_deps.dbModule` is the db-owner-client PROXY and `conversationSyncVector` is not on it — only in
 * db.js's DB_OWNER_MUTATION_ACTIONS map — so `db.conversationSyncVector` was always `undefined` and
 * this read always threw (every tick, on every box, with `vectors.conversation` in `unavailable`).
 * The raw-proxy read below stays for a caller that really holds the db.
 *
 * The WHOLE conversation clock vector — every origin this box holds — not only
 * this box's own origin. The args used to be `[{ scope: 'local-origin' }]`, and
 * lib/conversation-sync.js#parseOriginSelector then returned the local selector, so
 * `readConversationVector` answered `_sparseConversationVector(db, localOrigin)` — ONE key. In
 * the target's own `conversation_vv` held the old primary's row but the facts route showed only
 * its own origin, so the planner's coverage check for
 * conversation could never be satisfied and the copy never drained. `{}` carries no selector key, so
 * `parseOriginSelector` returns null and `readConversationVector` returns
 * `readConversationClockVector(db)` — the whole vector. `instanceId`/`seedDone` are unaffected by the
 * selector, so they stay exactly what this read already answered.
 *
 * `includeHeldVector: true` rides in the SAME `{}` (still no selector key), so
 * this box answers both readings of every origin at once — `vector` (received) plus `heldVector`
 * (shippable), exactly as `_readBrainFacts` gets them from Memda. The conversation store has the
 * same hole mechanism as the brain: one clock row per `stable_key`, re-stamped in place, so a
 * re-stamped row leaves the seq it first carried carried by no row — and at a TOP hole the
 * seen-through `conversation_vv` sits above anything a peer walk can be served, which is what left
 * the switch waiting `draining` forever.
 */
async function _readConversationFacts() {
  const args = [{ includeHeldVector: true }];
  const run = _deps.runOwnerAction;
  const db = _deps.dbModule;
  if (typeof run !== 'function' && (!db || typeof db.conversationSyncVector !== 'function')) {
    throw new Error('conversation owner op unavailable');
  }
  const json = typeof run === 'function' ? await run('conversationSyncVector', args) : await db.conversationSyncVector(...args);
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('conversation vector read failed');
  return json;
}

/** One sequence read defensively: a non-negative safe integer, else 0. */
function _seqOrZero(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Per-source HELD history sequence, from the history store's `status` op. The vector is
 * what THIS BOX HOLDS per source, INDEPENDENT of which assignment is current — `ownThrough` is this
 * box's own origin, and every `status.replicas` row is a source this box replicated, INCLUDING the
 * OLD primary after a switch moved the post to this box. The switch's drain check reads
 * `history[oldPrimary]`, so dropping that key the moment the target becomes primary leaves it at 0 and
 * forever. The current-primary mapping
 * (`replicaThrough`) is kept as a FALLBACK for an older store shape that publishes no `replicas`.
 * A box with no pool declared holds nothing to report and answers `{}`.
 */
async function _readHistoryStates() {
  const db = _deps.dbModule;
  if (!db || typeof db.populationHistoryMutate !== 'function') throw new Error('history owner op unavailable');
  const poolId = String(_population().activePoolId() || '');
  if (!poolId) return {};
  const status = await db.populationHistoryMutate('status', { poolId });
  if (!status || typeof status !== 'object' || status.ok !== true) throw new Error('history status read failed');
  const out = {};
  const self = _idOrNull(status.selfInstanceId);
  if (self) out[self] = _seqOrZero(status.ownThrough);
  const replicas = Array.isArray(status.replicas) ? status.replicas : null;
  if (replicas) {
    for (const entry of replicas) {
      const id = entry && typeof entry === 'object' ? _idOrNull(entry.primaryInstanceId) : null;
      if (!id || id === self) continue;
      out[id] = Math.max(_seqOrZero(out[id]), _seqOrZero(entry.lastSeq));
    }
  }
  const primary = _idOrNull(status.primaryInstanceId);
  if (!replicas && primary && primary !== self) out[primary] = _seqOrZero(status.replicaThrough);
  return out;
}

/** The newest host-stats sample, bounded: one per 60 s over the 24 h retention window. */
async function _defaultLatestHostSample() {
  const db = _deps.dbModule;
  if (!db || typeof db.listHostSamples !== 'function') return null;
  const rows = await db.listHostSamples({ sinceMs: _now() - HOST_SAMPLE_WINDOW_MS, limit: HOST_SAMPLE_LIMIT });
  const last = Array.isArray(rows) && rows.length ? rows[rows.length - 1] : null;
  if (!last || typeof last.sample_json !== 'string') return null;
  try { return JSON.parse(last.sample_json); } catch { return null; /* expected: a row from another shape carries no power facts */ }
}

/** The two power facts the always-on warning reads, or null when no sample could be read. */
async function _readPower() {
  const reader = typeof _deps.latestHostSample === 'function' ? _deps.latestHostSample : _defaultLatestHostSample;
  const sample = await reader();
  const power = sample && typeof sample === 'object' ? sample.power : null;
  if (!power || typeof power !== 'object' || Array.isArray(power)) return null;
  return {
    onAC: typeof power.onAC === 'boolean' ? power.onAC : null,
    lastSleepAt: Number.isFinite(power.lastSleepAt) ? Number(power.lastSleepAt) : null,
  };
}

/**
 * `GET /api/coordinator-switch/facts` — one constant-shape object describing THIS machine, for the
 * planner. Every field is filled independently; a failed source leaves its field null/empty and
 * adds ONE entry to `unavailable` (so the orchestrator can tell "this box holds nothing" from "this
 * box could not be read" — the two lead to different next steps).
 *
 * `vectors.<domain>` is what this box has RECEIVED (for brain, Memda's monotone
 * `brain_vv`) — the reading a TARGET is measured by. `shippable.<domain>` (present only when the
 * local store publishes one) is what this box
 * can still SHIP, which at a top hole is below `vectors.<domain>` — the reading the source
 * (source) side is measured by. A source unreadable for `vectors.<domain>` is unreadable for
 * `shippable.<domain>` too: one `unavailable` entry covers both, because they come from the same
 * single read.
 */
async function handleFacts(req, res) {
  if (!_guard(req, res)) return;
  _send(res, 200, await _factsPayload());
}

/**
 * The facts OBJECT itself, extracted from the route so the owner's preflight can ask THIS machine
 * (or answer about it) in process. Same shape, same independent sub-reads, same `unavailable` list —
 * the route is a thin wrapper over this and nothing else.
 */
async function _factsPayload() {
  const unavailable = [];
  const at = _now();
  const facts = {
    ok: true,
    instanceId: _selfId(),
    heldRevision: 0,
    appliedPrimary: null,
    assignmentDigest: null,
    responsibilities: { 'memory-home': null, 'fleet-updates': null },
    role: { enabled: false, state: 'unconfigured' },
    rehome: null,
    targetClaim: null,
    sourceFence: null,
    admittedPeerIds: [],
    // The machines THIS box can dial — its own ENABLED registry rows that carry a URL. The
    // owner's preflight reads it off the TARGET to answer "can the target reach the old primary?".
    knownMachineIds: [],
    nativeIds: { brain: null, conversation: null },
    vectors: { brain: {}, conversation: {}, history: {} },
    embeddingModel: null,
    power: null,
    phoneAuth: { count: null, unavailable: true },
    at, phoneOriginReadiness: require('../phone-url-readiness').localPhoneUrlReadiness(at), // (no I/O: cached flag + last-read relay policy)
    unavailable,
  };
  const mark = (field, error) => {
    unavailable.push(field);
    console.error(`[coordinator-switch] facts ${field}:`, (error && error.message) || String(error));
  };

  try {
    const applied = _appliedAssignment();
    if (applied) {
      facts.heldRevision = applied.revision;
      facts.appliedPrimary = applied.coordinatorIds[0] || null;
      facts.assignmentDigest = applied.digest;
    }
  } catch (error) { mark('assignment', error); }

  try {
    const role = _hubRole().currentHubRole() || {};
    // The orchestrator's `enableTargetHub` needs this box's ROLE REVISION as the CAS
    // `expectedRevision` of its preflight/commit pair. A revision that is not a non-negative safe
    // integer (an absent field, a malformed row) reads as 0 — never NaN, never a string.
    facts.role = {
      enabled: role.enabled === true,
      state: String(role.state || 'unconfigured'),
      revision: Number.isSafeInteger(role.revision) && role.revision >= 0 ? role.revision : 0,
    };
  } catch (error) { mark('role', error); }

  try {
    const rows = _hubRole().currentMachineResponsibilities() || {};
    facts.responsibilities = {
      'memory-home': _assigneeId(rows['memory-home']),
      'fleet-updates': _assigneeId(rows['fleet-updates']),
    };
  } catch (error) { mark('responsibilities', error); }

  try {
    const result = await _storeCall('switchRead', { role: 'target', active: true });
    const row = result && Array.isArray(result.rows) ? result.rows[0] : null;
    facts.targetClaim = row ? { switchId: String(row.switchId || '') } : null;
  } catch (error) { mark('targetClaim', error); }

  try {
    const result = await _storeCall('switchRead', { role: 'source', active: true });
    const row = result && Array.isArray(result.rows) ? result.rows[0] : null;
    facts.sourceFence = row ? {
      switchId: String(row.switchId || ''),
      targetId: String(row.targetId || ''),
      finalRevision: Number.isSafeInteger(row.finalRevision) ? row.finalRevision : null,
      reason: String(row.reason || '') || 'switch',
    } : null;
  } catch (error) { mark('sourceFence', error); }

  try {
    const peers = _runtime().admittedPeerIds();
    facts.admittedPeerIds = Array.isArray(peers) ? peers.filter((id) => typeof id === 'string' && id).slice(0, 32) : [];
  } catch (error) { mark('admittedPeerIds', error); }

  try { facts.knownMachineIds = _knownMachineIds(); } catch (error) { mark('knownMachineIds', error); }

  // The phone-auth parity count, self-describing (never a `mark(...)`: `unavailable` stays
  // the vector/rehome/embedding source list). phoneAuthFacts is the planner's, so no replica import.
  facts.phoneAuth = phoneAuthFacts(_deps.phoneAuthCount);

  try {
    const json = await _readBrainFacts();
    facts.nativeIds.brain = _idOrNull(json.instanceId);
    // The two readings of one origin, published SIDE BY SIDE because the two machine
    // roles need DIFFERENT ones.
    //   vectors.brain   Memda's `vector` = brain_vv: what this box has RECEIVED per origin. It is
    //                   monotone (only entries this box APPLIED raise it), which is exactly what the
    //                   TARGET side must be measured by: a target that keeps writing after the fence
    //                   would otherwise be able to LOSE coverage it already had.
    //   shippable.brain Memda's `heldVector`: the per-origin max over brain_row_clock — what this box
    //                   can still SHIP. A re-stamped row (a newer local write, or an applied peer
    //                   change) leaves a hole in the seq stream its first origin counts, so at a top
    //                   hole `shippable ≤ vectors` and only the source side may be
    //                   measured by it. Coverage compares the target's monotone `vectors` against the
    //                   source's `shippable` snapshot.
    // Additive both ways: a Memda that publishes no `heldVector` simply has no `shippable.brain`, and
    // `vectors.brain` is the same map it always was.
    facts.vectors.brain = _vectorMap(json.vector);
    if (json.heldVector && typeof json.heldVector === 'object' && !Array.isArray(json.heldVector)) {
      facts.shippable = { ...(facts.shippable || {}), brain: _vectorMap(json.heldVector) };
    }
    facts.embeddingModel = json.embeddingModel && typeof json.embeddingModel.model === 'string'
      ? json.embeddingModel.model
      : null;
    facts.rehome = _rehomeMarker(json.membership);
  } catch (error) {
    mark('vectors.brain', error);
    mark('rehome', error);
    mark('embeddingModel', error);
  }

  try {
    const json = await _readConversationFacts();
    facts.nativeIds.conversation = _idOrNull(json.instanceId);
    // The two readings of one conversation origin, published SIDE BY SIDE for
    // the same reason as `brain` above — the two machine ROLES need different ones.
    //   vectors.conversation    conversation_vv: what this box has RECEIVED per origin. It is
    //                           monotone (only entries this box APPLIED raise it), which is what the
    //                           TARGET side must be measured by: a target that keeps writing after
    //                           the fence must not be able to LOSE coverage it already had. A held
    //                           vector is NOT monotone — a post-fence re-stamp on the target could
    //                           lower it below a snapshot it already met — so only the source
    //                           (source) side may be measured by it.
    //   shippable.conversation  the store's `heldVector`: the per-origin max over
    //                           conversation_item_clock — what this box can still SHIP. A re-stamped
    //                           row leaves a hole in the seq stream its first origin counts, so at a
    //                           top hole `shippable ≤ vectors`, and coverage compares the target's
    //                           monotone `vectors` against the source's `shippable` snapshot.
    // Additive both ways: a conversation store that publishes no `heldVector` simply has no
    // `shippable.conversation`, and `vectors.conversation` is the same map it always was. Merged into
    // `facts.shippable` rather than assigned, so `shippable.brain` survives untouched.
    facts.vectors.conversation = _vectorMap(json.vector);
    if (json.heldVector && typeof json.heldVector === 'object' && !Array.isArray(json.heldVector)) {
      facts.shippable = { ...(facts.shippable || {}), conversation: _vectorMap(json.heldVector) };
    }
  } catch (error) { mark('vectors.conversation', error); }

  try { facts.vectors.history = await _readHistoryStates(); } catch (error) { mark('vectors.history', error); }

  try { facts.power = await _readPower(); } catch (error) { mark('power', error); }

  return facts;
}

// --- 7. the owner's switch surface -----------------------
//
// The participant verbs above are the OTHER END of a switch: a machine claiming, fencing, rehoming or
// answering facts about itself. These four are the OWNER's own surface, served by the CTM the owner
// clicked in (the owner's CTM is the orchestrator):
//
//   POST   /api/coordinator-switch/preflight   the fact table the confirm dialog renders
//   POST   /api/coordinator-switch             start the switch the preflight previewed
//   GET    /api/coordinator-switch             the newest switch (active, or terminal within 24 h)
//   DELETE /api/coordinator-switch/:switchId   cancel before the pivot
//
// WHAT THIS FILE DOES NOT DO: it does not reconcile. Nothing here writes an assignment, rehomes a
// Memda, moves a responsibility or advances a phase except the ONE cancel the owner asked for. The
// reconciler (lib/coordinator-switch-reconciler.js) reads the row this surface starts on its
// own tick; `_reconcilerSnapshot()` below is a read-only peek at that tick's last observation, used
// only to publish a fresher progress line than the row's own samples.

// The preflight TTL is lib/hub-role.js#PREFLIGHT_TTL_MS (600 s — chosen for a human reading
// a dialog, and the same human reads this one).
const PREFLIGHT_TTL_MS = 600_000;
// A bounded map: the owner can open a handful of previews, never an unbounded number.
const PREFLIGHT_LIMIT = 16;
// A terminal row is still "the last switch" for a day (the progress line and the outcome stay
// readable after the reconciler finishes); after that the surface reports no switch at all.
const SWITCH_HISTORY_MS = 24 * 60 * 60 * 1000;
// The always-on warning window — "slept in the last 24 h".
const SLEEP_WINDOW_MS = 24 * 60 * 60 * 1000;
// The join's existing 2x free-space rule, applied per machine ("disk").
const DISK_FACTOR = 2;

/** The injected owner-channel forwarder, or null when this box was never wired for one. */
function _forwardOwnerRoute() {
  return typeof _deps.forwardOwnerRoute === 'function' ? _deps.forwardOwnerRoute : null;
}

function _newId() {
  try {
    const value = typeof _deps.randomUUID === 'function' ? _deps.randomUUID() : crypto.randomUUID();
    return String(value || crypto.randomUUID());
  } catch (error) {
    console.error('[coordinator-switch] uuid mint failed:', (error && error.message) || String(error));
    return crypto.randomUUID();
  }
}

function _sleep(ms) {
  if (typeof _deps.sleep === 'function') return _deps.sleep(ms);
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** The owner-facing LABEL — self via machine-self, every other id via `ownerNameOf`, never the id. */
function _machineName(instanceId) {
  const id = String(instanceId || '');
  if (!id) return '';
  const label = require('../machine-owner-label');
  if (id === _selfId()) {
    try {
      const name = String((require('../machine-self').current() || {}).displayName || '');
      if (name) return name;
    } catch { /* expected: machine-self is not configured yet (boot) — the labels below still name it */ }
  }
  try {
    const db = _deps.dbModule;
    if (db && typeof db.listMachineRows === 'function') {
      const row = (db.listMachineRows() || []).find((candidate) => String(candidate && candidate.instanceId) === id);
      if (row) return label.ownerNameOf(row);
    }
  } catch { /* expected: an unreadable registry names nobody — the policy's generic word is honest */ }
  return label.machineOwnerName(id);
}

/**
 * The instances of this box's own ENABLED registry rows that carry a URL — the machines it can
 * actually dial. The SAME control-safe registry view (`dbModule.listMachineRows()`) `_machineName`
 * above and lib/machine-registry.js read, and the same "enabled + a URL" predicate the population
 * transport re-checks at the dial (lib/population-data.js#_dialableRow). Throws — and so is recorded in
 * `unavailable` — when the registry cannot be read at all, rather than publishing an empty list that
 * would read as "this box knows nobody".
 */
function _knownMachineIds() {
  const db = _deps.dbModule;
  if (!db || typeof db.listMachineRows !== 'function') throw new Error('machine registry unavailable');
  const rows = db.listMachineRows();
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && typeof row === 'object'
      && Number(row.enabled) !== 0
      && String(row.url || '').trim() !== '')
    .map((row) => String(row.instanceId || ''))
    .filter(Boolean)
    .slice(0, 64);
}

/** This box's assignment for the memory-home responsibility, or null. */
function _selfResponsibility(name) {
  try {
    const rows = _hubRole().currentMachineResponsibilities() || {};
    return _assigneeId(rows[name]);
  } catch { return null; /* expected: an unreadable responsibility cache means "nothing recorded" */ }
}

/** A byte count in the words the dialog uses ("about 1.4 GB"). */
function _humanBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return 'unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) { scaled /= 1024; unit += 1; }
  const rounded = unit === 0 ? String(Math.round(scaled)) : scaled.toFixed(scaled < 10 ? 1 : 0);
  return `${rounded} ${units[unit]}`;
}

/**
 * Every machine's owner-channel reads, in one call: `{ok, instanceId, facts, capacity}` or
 * `{ok:false, instanceId, code}`. SELF is answered IN PROCESS (no listener, no channel — the local
 * half of lib/api/hub-role.js#routeOwnerRequest's `channel.kind === 'self'` rule); a remote machine
 * goes over the one verified owner channel. Never throws: an unreachable machine is `ok:false`.
 */
async function _readMemberFacts(instanceId) {
  const id = String(instanceId || '');
  if (!id) return { ok: false, instanceId: '', code: 'machine_unknown' };
  if (id === _selfId()) {
    return { ok: true, instanceId: id, facts: await _factsPayload(), capacity: await _capacityPayload() };
  }
  const forward = _forwardOwnerRoute();
  if (!forward) return { ok: false, instanceId: id, code: 'owner_channel_unavailable' };
  const [factsResult, capacityResult] = await Promise.all([
    _ownerCall(forward, id, 'switchFacts'),
    _ownerCall(forward, id, 'switchCapacity'),
  ]);
  if (!factsResult.ok) return { ok: false, instanceId: id, code: factsResult.code };
  return {
    ok: true,
    instanceId: id,
    facts: factsResult.payload || null,
    capacity: capacityResult.ok ? capacityResult.payload : null,
  };
}

/** ONE forwarded owner read, normalized to `{ok, payload}` / `{ok:false, code}` — never a throw. */
async function _ownerCall(forward, instanceId, routeName) {
  try {
    const result = await forward(instanceId, routeName, undefined);
    if (result && result.ok === true) return { ok: true, payload: result.payload };
    const payload = result && result.payload && typeof result.payload === 'object' ? result.payload : null;
    return { ok: false, code: String((payload && payload.code) || (result && result.code) || 'machine_unreachable') };
  } catch (error) {
    console.error(`[coordinator-switch] ${routeName} to ${instanceId} failed:`, (error && error.message) || String(error));
    return { ok: false, code: 'machine_unreachable' };
  }
}

/** A `{status, text}` row builder, so every row in the table is spelled the same way. */
function _fact(id, status, text) {
  return { id, status, text };
}

/** The kind a preflight runs for: an explicit valid one, or the derived default (no assignment → initial). */
function _preflightKind(value, applied) {
  if (value === undefined || value === null || value === '') return applied ? 'switch' : 'initial';
  const kind = String(value);
  return KINDS.includes(kind) ? kind : null;
}

/** True for the two terminal phases. */
function _isTerminal(phase) {
  return phase === 'done' || phase === 'cancelled';
}

// --- the fact table ------------------------------------------------------------------

function _targetReachableRow(target, name) {
  return target.ok
    ? _fact('target_reachable', 'ok', `${name} is reachable`)
    : _fact('target_reachable', 'block', `Can't reach ${name} to set it up — open its CTM page`);
}

function _targetNotPrimaryRow(kind, targetId, oldPrimaryId, name) {
  if (kind === 'switch' && oldPrimaryId && targetId === oldPrimaryId) {
    return _fact('target_not_primary', 'block', `${name} is already the coordinator`);
  }
  return _fact('target_not_primary', 'ok', `${name} is not the coordinator yet`);
}

function _switchInProgressRow(activeRow, targetClaim, name) {
  if (activeRow) {
    return _fact('switch_in_progress', 'block', `Switch ${String(activeRow.switchId || '')} is already running here`);
  }
  if (targetClaim) {
    return _fact('switch_in_progress', 'block', `${name} is already being made the coordinator`);
  }
  return _fact('switch_in_progress', 'ok', 'No switch is running');
}

function _homeElsewhereRow(kind, targetId, homeId) {
  if (kind === 'initial' && homeId && homeId !== targetId) {
    const homeName = _machineName(homeId);
    return _fact('home_elsewhere', 'block', `Shared memory lives on ${homeName} — make ${homeName} the coordinator first`);
  }
  return _fact('home_elsewhere', 'ok', 'Shared memory is where it belongs');
}

/**
 * `old_reachable` — the one rule that differs per kind. A SWITCH needs the old primary answering
 * (it must fence and drain); a TAKEOVER exists precisely because it does not, so it is allowed only
 * after the owner channel to it fails TWICE, TAKEOVER_PROBE_GAP_MS apart (a single
 * failed liveness probe is never enough to declare a machine gone).
 */
async function _oldReachableRow(kind, oldPrimaryId, oldFacts) {
  const name = _machineName(oldPrimaryId);
  if (!oldPrimaryId) return _fact('old_reachable', 'ok', 'No coordinator yet');
  if (kind === 'takeover') {
    if (oldFacts.ok) return _fact('old_reachable', 'block', `${name} is still reachable — use Make coordinator`);
    await _sleep(TAKEOVER_PROBE_GAP_MS);
    let second;
    try {
      second = await _readMemberFacts(oldPrimaryId);
    } catch (error) {
      console.error('[coordinator-switch] takeover probe failed:', (error && error.message) || String(error));
      second = { ok: false };
    }
    if (second.ok) return _fact('old_reachable', 'block', `${name} is still reachable — use Make coordinator`);
    return _fact('old_reachable', 'ok', `${name} is not responding — a takeover keeps its rows until it is back`);
  }
  if (oldFacts.ok) return _fact('old_reachable', 'ok', `${name} is reachable`);
  return _fact('old_reachable', 'block', `${name} isn't reachable — use Take over instead`);
}

/**
 * `target_can_reach_old` — a SWITCH copies the old primary's rows ONTO the target, and the copy
 * is dialled FROM the target, so the target's OWN registry must hold an ENABLED row with a URL for the
 * old primary (the same predicate lib/population-data.js#_dialableRow re-checks at the dial). The
 * target publishes exactly that list as `knownMachineIds`; an entry missing from it cannot be dialled
 * and the owner adds it on the target's Machines page.
 *
 * Only a `switch` lays a copy down — a takeover, an initial assignment and a backup do not — so every
 * other kind OMITS the row entirely rather than answering a question it does not ask.
 */
function _targetCanReachOldRow(kind, target, oldPrimaryId, name) {
  if (kind !== 'switch' || !oldPrimaryId) return null;
  if (!target.ok || !target.facts || typeof target.facts !== 'object') {
    return _fact('target_can_reach_old', 'unknown', `Can't check until ${name} answers`);
  }
  const oldName = _machineName(oldPrimaryId);
  const known = Array.isArray(target.facts.knownMachineIds) ? target.facts.knownMachineIds : [];
  if (known.includes(oldPrimaryId)) {
    return _fact('target_can_reach_old', 'ok', `${name} knows how to reach ${oldName}`);
  }
  return _fact('target_can_reach_old', 'block',
    `${name} has no address for ${oldName} — add ${oldName} on ${name}'s Machines page`);
}

/**
 * `old_is_hub` — the OUTGOING coordinator of a switch must really be an access hub
 * while the copy runs: it has to admit the fleet's interests and fence its own writes. A coordinator
 * created at pool formation can end up with no ENABLED hub role, and then lib/population-runtime.js
 * refuses every interest with `population_role_unavailable` — the switch reports progress and copies
 * nothing. The predicate is that module's own allowlist (its `COORDINATOR_STATES`), imported rather
 * than respelled, so this row can never drift from the runtime that actually admits the fleet.
 *
 * Only a `switch` asks it — a takeover, an initial assignment and a backup have no outgoing coordinator
 * to consult — so every other kind OMITS the row rather than answering a question it does not ask.
 */
function _oldIsHubRow(kind, oldPrimaryId, old) {
  if (kind !== 'switch' || !oldPrimaryId) return null;
  const name = _machineName(oldPrimaryId);
  if (!old.ok || !old.facts || typeof old.facts !== 'object') {
    return _fact('old_is_hub', 'unknown', `Can't check until ${name} answers`);
  }
  const role = old.facts.role && typeof old.facts.role === 'object' ? old.facts.role : null;
  if (role && role.enabled === true && COORDINATOR_STATES.includes(String(role.state || ''))) {
    return _fact('old_is_hub', 'ok', `${name} is an access hub`);
  }
  return _fact('old_is_hub', 'block', `${name} isn't an access hub — make it an access hub first, then switch`);
}

function _alwaysOnRow(target, name) {
  const power = target.ok && target.facts && typeof target.facts === 'object' ? target.facts.power : null;
  if (!power || typeof power !== 'object') return _fact('always_on', 'unknown', `No power reading from ${name} yet`);
  if (power.onAC === false) return _fact('always_on', 'warn', 'On battery — it may sleep');
  if (typeof power.lastSleepAt === 'number' && _now() - power.lastSleepAt < SLEEP_WINDOW_MS) {
    return _fact('always_on', 'warn', 'Slept in the last 24 h');
  }
  return _fact('always_on', 'ok', 'Powered and awake');
}

function _capacityOf(member) {
  return member && member.ok && member.capacity && typeof member.capacity === 'object' ? member.capacity : null;
}

/** A byte field that is KNOWN, or null — a missing/unreadable number is never coerced to 0. */
function _knownBytes(source, field) {
  const value = source ? source[field] : null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function _diskRow(kind, target, baseline, name) {
  const free = _knownBytes(_capacityOf(target), 'freeBytes');
  const dataBytes = _knownBytes(_capacityOf(baseline), 'dataBytes');
  if (free === null || dataBytes === null) return _fact('disk', 'unknown', `Could not read the disk on ${name} or the coordinator`);
  const needed = dataBytes * DISK_FACTOR;
  if (free < needed) {
    return _fact('disk', 'block', `Not enough free disk on ${name} (needs about ${_humanBytes(needed)})`);
  }
  return _fact('disk', 'ok', `${_humanBytes(free)} free on ${name}`);
}

/**
 * `size` — how much is left to copy, counted in CHANGES from the two vectors the machines already
 * publish (never bytes). Only a `switch` lays a copy down, and only a `switch` and
 * a `backup` have an old primary's vector to compare against, so the other kinds say so plainly
 * instead of inventing a number.
 */
function _sizeRow(kind, oldPrimaryId, oldFacts, targetFacts) {
  if (kind === 'takeover') return _fact('size', 'unknown', 'A takeover copies nothing — the old coordinator keeps its own rows');
  if (kind === 'initial') return _fact('size', 'unknown', 'Nothing to copy — this is the first assignment');
  if (kind !== 'switch') return _fact('size', 'unknown', 'Not measured for this change');
  if (!oldFacts.ok || !targetFacts.ok || !oldFacts.facts || !targetFacts.facts) {
    return _fact('size', 'unknown', 'Unknown until both machines answer');
  }
  const oldVectors = oldFacts.facts.vectors || {};
  const targetVectors = targetFacts.facts.vectors || {};
  const history = {
    journalLast: (oldVectors.history || {})[oldPrimaryId] ?? null,
    replicaThrough: (targetVectors.history || {})[oldPrimaryId] ?? null,
  };
  const progress = progressOf(oldVectors, targetVectors, history);
  const total = Number(progress && progress.total);
  if (!Number.isFinite(total)) return _fact('size', 'unknown', 'Unknown until both machines answer');
  return _fact('size', 'ok', `About ${total} changes to copy`);
}

function _embeddingModelRow(oldFacts, targetFacts, name) {
  const coordinator = oldFacts.ok && oldFacts.facts ? _idOrNull(oldFacts.facts.embeddingModel) : null;
  const target = targetFacts.ok && targetFacts.facts ? _idOrNull(targetFacts.facts.embeddingModel) : null;
  if (coordinator === null || target === null) return _fact('embedding_model', 'unknown', 'No embedding model reading from one of the two machines');
  if (coordinator !== target) {
    return _fact('embedding_model', 'warn', `${name} uses ${target}, the coordinator uses ${coordinator} — searches on ${name} will compute new vectors`);
  }
  return _fact('embedding_model', 'ok', `Both use ${coordinator}`);
}

/**
 * `members_reach` — the copy is dialled BY the target, so every machine has to reach
 * the target before its rows can be fed (the runtime's own admission map, read the other way round as
 * the planner's `anyMemberNotAdmitted`). The target publishes that map as `admittedPeerIds`, so the row
 * resolves ok/warn FROM THE FACTS once the map says something. An EMPTY map is not evidence either
 * way — a machine that has never coordinated has admitted nobody — so until then the row keeps the
 * copy-time wording rather than inventing a verdict from nothing.
 */
function _membersReachRow(target, name) {
  const facts = target && target.ok === true && target.facts && typeof target.facts === 'object' ? target.facts : null;
  const admitted = facts && Array.isArray(facts.admittedPeerIds) ? facts.admittedPeerIds : null;
  if (!admitted || !admitted.length) {
    return _fact('members_reach', 'unknown', `Checked during the copy — each machine must reach ${name}`);
  }
  let fleet = null;
  try {
    fleet = _knownMachineIds().filter((id) => id !== target.instanceId && id !== _selfId());
  } catch { fleet = null; /* expected: no registry read means no member list — the row stays unknown */ }
  if (fleet === null) {
    return _fact('members_reach', 'unknown', `Checked during the copy — each machine must reach ${name}`);
  }
  const missing = fleet.filter((id) => !admitted.includes(id));
  if (!missing.length) return _fact('members_reach', 'ok', `Every machine has reached ${name}`);
  const names = missing.slice(0, 3).map((id) => _machineName(id)).join(', ');
  return _fact('members_reach', 'warn', `Waiting for ${names} to reach ${name}`);
}

/** The preflight's local orchestrator read: any ACTIVE row here means a switch is already running. */
async function _activeOrchestratorRow() {
  try {
    const result = await _storeCall('switchRead', { role: 'orchestrator', active: true });
    return result && Array.isArray(result.rows) && result.rows.length ? result.rows[0] : null;
  } catch (error) {
    console.error('[coordinator-switch] active orchestrator read failed:', (error && error.message) || String(error));
    return null;
  }
}

/**
 * `POST /api/coordinator-switch/preflight` — everything the confirm dialog shows, computed NOW and
 * stored under a token. A blocking row does NOT refuse the call: the owner sees the whole
 * table and the reason, and only `start` refuses.
 */
async function handlePreflight(req, res) {
  if (!_guard(req, res)) return;
  const body = await _readBody(req, res);
  if (!body) return;
  const applied = _appliedAssignment();
  const R = applied ? applied.revision : 0;
  const priorIds = applied ? applied.coordinatorIds.slice() : [];
  const oldPrimaryId = priorIds.length ? priorIds[0] : null;
  const kind = _preflightKind(body.kind, applied);
  if (!kind) { _send(res, 400, { ok: false, code: 'switch_invalid', field: 'kind' }); return; }
  const targetInstanceId = String(body.targetInstanceId || '');
  if (!targetInstanceId) { _send(res, 400, { ok: false, code: 'switch_invalid', field: 'targetInstanceId' }); return; }

  const name = _machineName(targetInstanceId);
  // The target and the outgoing primary, both owner-channel reads, in parallel. SELF is answered in
  // process, so a self-target needs no channel at all.
  const [target, old] = await Promise.all([
    _readMemberFacts(targetInstanceId),
    oldPrimaryId ? _readMemberFacts(oldPrimaryId) : Promise.resolve({ ok: true, instanceId: '', facts: null, capacity: null }),
  ]);
  // The disk baseline is the machine whose data is being copied ONTO the target: the outgoing primary
  // for a switch/takeover/backup, and THIS box for the very first assignment (there is no other).
  const baseline = kind === 'initial'
    ? { ok: true, instanceId: _selfId(), capacity: await _capacityPayload() }
    : old;

  const activeRow = await _activeOrchestratorRow();
  const targetClaim = target.ok && target.facts ? target.facts.targetClaim : null;
  const rows = [
    _targetReachableRow(target, name),
    _targetNotPrimaryRow(kind, targetInstanceId, oldPrimaryId, name),
    _switchInProgressRow(activeRow, targetClaim, name),
    _homeElsewhereRow(kind, targetInstanceId, _selfResponsibility('memory-home')),
    await _oldReachableRow(kind, oldPrimaryId, old),
  ];
  // Right after `old_reachable`, and only for a switch — the outgoing coordinator must be an
  // access hub for the copy to mean anything.
  const oldIsHub = _oldIsHubRow(kind, oldPrimaryId, old);
  if (oldIsHub) rows.push(oldIsHub);
  // Right after `old_reachable`, and only for a switch (a takeover/initial/backup copies nothing).
  const reachOld = _targetCanReachOldRow(kind, target, oldPrimaryId, name);
  if (reachOld) rows.push(reachOld);
  rows.push(
    _alwaysOnRow(target, name),
    _diskRow(kind, target, baseline, name),
    _sizeRow(kind, oldPrimaryId, old, target),
    _embeddingModelRow(old, target, name),
    _membersReachRow(target, name),
  );
  // An INITIAL op on a fleet that is already configured is a contradiction: kind `initial` is
  // spelled only by the caller (the derived kind is `switch` the moment an assignment exists), and
  // starting from it would re-stamp a configured fleet as a first assignment. A block fact is the
  // right answer, not a refusal: the owner sees the whole table and takes "Make coordinator" instead.
  if (kind === 'initial' && applied) {
    rows.push(_fact('already_configured', 'block',
      `${_machineName(oldPrimaryId)} is already the coordinator — use Make coordinator to switch`));
  }
  const blocking = rows.some((row) => row.status === 'block'); const phoneUrl = require('../phone-url-readiness').phoneUrlPreflight(target.ok && target.facts ? target.facts.phoneOriginReadiness : null); // The target's readiness decision (missing = unknown, needs ack)
  const at = _now();
  const preflightId = _newId();
  const expiresAt = at + PREFLIGHT_TTL_MS;
  _rememberPreflight(preflightId, {
    kind, target: targetInstanceId, oldPrimaryId, R, priorIds,
    poolId: String((applied && applied.poolId) || _activePoolId() || ''),
    blocking, expiresAt, phoneUrl, // The readiness decision, carried to `start`
  }, at);
  _send(res, 200, {
    ok: true, preflightId, expiresAt, kind, targetInstanceId, oldPrimaryId,
    baseRevision: R, blocking, facts: rows, phoneUrl,
  });
}

/** THIS box's pool label, as a fallback when no assignment names one. Never a fabricated pool. */
function _activePoolId() {
  try { return String(_population().activePoolId() || ''); } catch { return ''; /* expected: no pool file yet — this box holds no pool */ }
}

/** Store one preflight, evicting expired entries and then the OLDEST one past the cap. */
function _rememberPreflight(id, record, at) {
  for (const [key, value] of _preflights) {
    if (value.expiresAt <= at) _preflights.delete(key);
  }
  while (_preflights.size >= PREFLIGHT_LIMIT) {
    const oldest = _preflights.keys().next();
    if (oldest.done) break;
    _preflights.delete(oldest.value);
  }
  _preflights.set(id, record);
}

/** The preflight record behind a token, or null when it is unknown or expired. */
function _preflightFor(id, at) {
  const record = _preflights.get(String(id || ''));
  if (!record) return null;
  if (record.expiresAt <= at) { _preflights.delete(String(id)); return null; }
  return record;
}

/** The newest orchestrator row: active, or terminal within the last 24 h. Rows arrive newest first. */
function _newestSwitchRow(rows, at) {
  const list = Array.isArray(rows) ? rows : [];
  return list.find((row) => row && (!_isTerminal(row.phase) || at - Number(row.updatedAt) < SWITCH_HISTORY_MS)) || null;
}

/** The reconciler's last observation, when it was handed in and names the switch we are describing. Sync, in-memory. */
function _reconcilerSnapshot() {
  // INJECTED, never required. lib/coordinator-switch-reconciler.js requires `./api/hub-role` back
  // (its local owner dispatch), and lib/api/hub-role.js requires THIS module at load time — so a
  // static `require('../coordinator-switch-reconciler')` here closes a three-file cycle
  // (`tools/dependency-lint.js` holds cycles at 0). The composition root (server/init/13.js) hands the
  // snapshot in beside `forwardOwnerRoute`; unwired simply means "no live observation", and the
  // stored row is still the truth.
  try {
    const source = _deps.reconciler;
    const module = typeof source === 'function' ? { snapshot: source } : source;
    if (!module || typeof module.snapshot !== 'function') return null;
    const value = module.snapshot();
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; /* expected: an unreadable observation is no observation — the row still answers */ }
}

/** One field, preferring the reconciler's live observation over the row's own copy, else the fallback. */
function _observedIn(snapshot, field, fallback) {
  if (snapshot && snapshot[field] !== undefined && snapshot[field] !== null) return snapshot[field];
  return fallback === undefined ? null : fallback;
}

/**
 * The status view of one orchestrator row. `progress`/`eta`/`pendingMembers` come from the
 * reconciler's last observation when it describes THIS switch (fresher than the row), otherwise from
 * the row's own `details` — `progress` as the reconciler stored it, `eta` re-derived from its
 * samples by the planner's own `etaOf`. `pendingMembers` is null when nothing said.
 *
 * This view ADDS, without changing any field above: the four `steps`, the two windowed ETAs
 * (`gatingEta` — the pivot's own countdown — and `historyEta`, the backfill's), `stalledSinceMs`,
 * the sticky `lastProblem`, the plain `waitReason`, and `safeToCancel` (cancel is clean
 * until the pivot). `eta` stays the two-point reading the current UI is pinned to; callers read
 * `gatingEta` instead.
 */
function _switchView(row) {
  if (!row) return null;
  const snapshot = _reconcilerSnapshot();
  const matches = Boolean(snapshot && String(snapshot.switchId || '') === String(row.switchId || ''));
  const details = row.details && typeof row.details === 'object' ? row.details : {};
  const samples = Array.isArray(details.samples) ? details.samples : null;
  const live = matches ? snapshot : null;
  const progress = _observedIn(live, 'progress', details.progress === undefined ? null : details.progress);
  const lastWait = details.lastWait === undefined ? null : details.lastWait;
  const cancellable = cancelCheck(row).allowed === true;
  const stall = stallOf(samples, _now());
  return {
    switchId: String(row.switchId || ''),
    kind: String(row.kind || ''),
    phase: String(row.phase || ''),
    targetId: String(row.targetId || ''),
    oldPrimaryId: row.oldPrimaryId === null || row.oldPrimaryId === undefined ? null : String(row.oldPrimaryId),
    baseRevision: Number(row.baseRevision) || 0,
    finalRevision: row.finalRevision === null || row.finalRevision === undefined ? null : Number(row.finalRevision) || 0,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
    progress,
    eta: _observedIn(live, 'eta', etaOf(samples, { minSpanMs: 0 })),
    pendingMembers: _observedIn(live, 'pendingMembers', Array.isArray(details.pendingMembers) ? details.pendingMembers : null),
    lastWait,
    lastError: details.lastError === undefined ? null : details.lastError,
    cancellable,
    steps: stepsOf(row, progress),
    gatingEta: _observedIn(live, 'gatingEta', etaOf(samples)),
    historyEta: _observedIn(live, 'historyEta', etaOf(samples, { field: 'history' })),
    stalledSinceMs: _observedIn(live, 'stalledSinceMs', stall ? stall.stalledSinceMs : null),
    lastProblem: _observedIn(live, 'lastProblem', details.lastProblem === undefined ? null : details.lastProblem),
    waitReason: lastWait && lastWait.reason ? String(lastWait.reason) : null,
    safeToCancel: cancellable,
  };
}

/**
 * The CURRENT switch, or null: the same view `GET /api/coordinator-switch` serves, for
 * lib/api/machines.js's `selfHub`. ONE store read (the durable row), NO network and no listener; a
 * flag-off feature or an unreadable store is `null`, reportED, never a throw — a Machines list must
 * never fail because the switch is unreadable.
 */
async function currentSwitchView() {
  if (!_flagEnabled()) return null;
  if (!_deps.hubRole && !_deps.dbModule) return null; // nothing is wired: no switch to report, no error
  try {
    const result = await _storeCall('switchRead', { role: 'orchestrator' });
    const row = _newestSwitchRow(result && Array.isArray(result.rows) ? result.rows : [], _now());
    return _switchView(row);
  } catch (error) {
    console.error('[coordinator-switch] switch view read failed:', (error && error.message) || String(error));
    return null;
  }
}

/** The orchestrator row a `requestId` already started, or null (replay, never a second row). */
async function _orchestratorByRequestId(requestId) {
  const result = await _storeCall('switchRead', { role: 'orchestrator' });
  const rows = result && Array.isArray(result.rows) ? result.rows : [];
  return rows.find((row) => row && row.details && String(row.details.requestId || '') === requestId) || null;
}

/**
 * `POST /api/coordinator-switch` — start the switch the preflight previewed. Every refusal is the
 * reason the owner must act on: a stale token (the fleet moved, or the preview expired), a blocking
 * row, or a takeover nobody acknowledged. A `requestId` already on a row replays it unchanged, so a
 * double-submit — or a retry after a lost reply — can never start a second switch.
 */
async function handleStart(req, res) {
  if (!_guard(req, res)) return;
  const body = await _readBody(req, res);
  if (!body) return;
  const at = _now();
  const preflight = _preflightFor(body.preflightId, at);
  if (!preflight) { _send(res, 409, { ok: false, code: 'preflight_stale' }); return; }
  if (preflight.blocking) { _send(res, 409, { ok: false, code: 'preflight_blocked' }); return; }
  if (preflight.kind === 'takeover' && body.acknowledgeLoss !== true) {
    _send(res, 400, { ok: false, code: 'takeover_ack_required' });
    return;
  }
  const requestId = String(body.requestId || '');
  if (!requestId) { _send(res, 400, { ok: false, code: 'switch_invalid', field: 'requestId' }); return; }
  try {
    const replay = await _orchestratorByRequestId(requestId);
    if (replay) { _send(res, 202, { ok: true, switch: _switchView(replay), replayed: true }); return; }
    // The owner read the preview against a revision; if the fleet moved under them, the preview
    // describes a different world and only a fresh one may be committed.
    const applied = _appliedAssignment();
    const R = applied ? applied.revision : 0;
    if (R !== preflight.R) { _send(res, 409, { ok: false, code: 'preflight_stale' }); return; }
    if (preflight.phoneUrl && preflight.phoneUrl.needsAck && body.acknowledgePhoneUrl !== true) { _send(res, 409, { ok: false, code: 'phone_url_will_not_follow', reason: preflight.phoneUrl.reason }); return; } const switchId = _newId(); // The LAST check before the fence — a not-ready/unproven target cannot hold the phone URL
    const result = await _storeCall('switchStart', {
      switchId,
      role: 'orchestrator',
      kind: preflight.kind,
      poolId: preflight.poolId,
      orchestratorId: _selfId(),
      oldPrimaryId: preflight.oldPrimaryId,
      targetId: preflight.target,
      priorIds: preflight.priorIds,
      baseRevision: preflight.R,
      finalRevision: revisionsOf({ kind: preflight.kind, baseRevision: preflight.R, priorIds: preflight.priorIds }).final,
      details: { requestId, createdBy: 'owner' },
      at,
    });
    _send(res, 202, { ok: true, switch: _switchView(_rowOf(result)), replayed: false });
  } catch (error) { _fail(res, error, 'switch start'); }
}

/** `GET /api/coordinator-switch` — the current switch, or null. */
async function handleSwitchStatus(req, res) {
  if (!_guard(req, res)) return;
  _send(res, 200, { ok: true, switch: await currentSwitchView() });
}

/**
 * `DELETE /api/coordinator-switch/:switchId` — cancel BEFORE the pivot. Past `fenced`
 * the switch only rolls forward, so the refusal is the planner's own `switch_past_pivot`; the
 * roll-back itself is the reconciler's, not this route's.
 */
async function handleSwitchCancel(req, res, _url, params) {
  if (!_guard(req, res)) return;
  const switchId = String((params && params[1]) || '');
  try {
    const read = await _storeCall('switchRead', { switchId, role: 'orchestrator' });
    const row = read && Array.isArray(read.rows) ? read.rows[0] : null;
    if (!row) { _send(res, 404, { ok: false, code: 'switch_not_found', switchId }); return; }
    const check = cancelCheck(row);
    if (!check.allowed) { _send(res, 409, { ok: false, code: check.code, switchId }); return; }
    const advanced = await _storeCall('switchAdvance', {
      switchId, role: 'orchestrator', fromPhase: String(row.phase), toPhase: 'cancelled',
      details: { cancelledAt: _now() }, at: _now(),
    });
    _send(res, 200, { ok: true, switch: _switchView(_rowOf(advanced) || row) });
  } catch (error) { _fail(res, error, 'switch cancel'); }
}

// --- registration -------------------------------------------------------------------------------

/**
 * Register the participant surface. Idempotent (the route table throws on a duplicate pair, and
 * tools/generate-route-golden.js requires every lib/api/*.js module and calls its `register()`), and
 * CALLED FROM lib/api/hub-role.js#register with the deps that module already holds — so the two
 * surfaces share one owner principal, one reader and one process singleton, and this module needs no
 * boot wiring of its own (server/init/13.js is untouched).
 */
function register(deps) {
  if (deps && typeof deps === 'object') configure(deps);
  if (_registered) return;
  _registered = true;
  registerApiRoutes('coordinator-switch', [
    { method: 'PUT', path: '/api/coordinator-switch/claim', handler: handleClaim },
    { method: 'DELETE', regex: /^\/api\/coordinator-switch\/claim\/([^/]+)$/, handler: handleClaimRelease },
    { method: 'PUT', path: '/api/coordinator-switch/fence', handler: handleFence },
    { method: 'GET', path: '/api/coordinator-switch/capacity', handler: handleCapacity },
    { method: 'POST', path: '/api/coordinator-switch/rehome', handler: handleRehome },
    { method: 'GET', path: '/api/coordinator-switch/facts', handler: handleFacts },
    // The OWNER's surface — the exact literal paths come FIRST in this list
    // so the dynamic cancel below can never shadow one of them. `/api/coordinator-switch/claim/:id`
    // (DELETE, above) is a one-segment id too, and is registered earlier, so it keeps winning its own
    // path; this regex only ever sees `/api/coordinator-switch/<switchId>`.
    { method: 'POST', path: '/api/coordinator-switch/preflight', handler: handlePreflight },
    { method: 'POST', path: '/api/coordinator-switch', handler: handleStart },
    { method: 'GET', path: '/api/coordinator-switch', handler: handleSwitchStatus },
    { method: 'DELETE', regex: /^\/api\/coordinator-switch\/([^/]+)$/, handler: handleSwitchCancel },
  ]);
}

module.exports = {
  configure, register, _resetForTests,
  handleClaim, handleClaimRelease, handleFence, handleCapacity, handleRehome, handleFacts,
  handlePreflight, handleStart, handleSwitchStatus, handleSwitchCancel,
  currentSwitchView,
  BODY_LIMIT_BYTES, MAX_VECTOR_ORIGINS, REHOME_PATH, DB_FILES, TERMINAL_PHASES,
  PREFLIGHT_TTL_MS, PREFLIGHT_LIMIT, SWITCH_HISTORY_MS,
};
