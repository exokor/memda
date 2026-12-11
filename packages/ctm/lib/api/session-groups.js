'use strict';

// The session-group HTTP
// API. The routes are registered beside the session routes from lib/api/sessions/parts/02-functions.js —
// they live in the `sessions` route group because that is the group whose outer pipeline already gates
// auth exactly like /api/sessions/rename ("same token gate": there is no second gate here).
//
// EVERY WRITE IS THE STORE'S. Nothing in this file runs SQL against the group tables or mints a stamp; it
// validates, refuses, delegates to lib/storage/session-group-store.js and then broadcasts.
//
// (member `machine` is ALWAYS an absolute instance id, never ''). `_normalizeMembers()` rewrites an
// empty/missing machine to THIS CTM's own instance id BEFORE the store sees it, and the store refuses an
// empty machine of its own accord — so the '' shorthand cannot reach the table even from a
// second caller. The local id is the sessions deps bag's `instanceId` (server/init/14.js:
// `S._instanceIdentityAccess.getCachedInstanceId()`), falling back to the `instance_identity` row db.js's
// boot mint writes — the same read lib/conversation-item-clock.js uses.
//
// (who may be a member). A root session and a program EM (the program joins as ONE unit, its
// lanes rendering inside the group) are accepted. Three shapes are refused with 409 + `ctmSessionId`:
//   group_member_is_lane    a TL lane — a `program_lanes` row names this session; the lane belongs to its
//                           program, and the program's EM is the thing a client drags.
//   group_member_is_oneoff  a one-off session with a LIVE ledger row (spawning|running|ending) — read
//                           through lib/oneoff/ledger-instance.js, the ONE accessor the queue policy
//                           already uses, so a landed/dropped/reaped attempt is groupable again.
//   group_member_is_child   a worker/sub-agent row — `agent_sessions.agent_role = 'worker'` or a
//                           non-empty `parent_agent_session_id` (the fields lib/api/fleet.js's own
//                           worker census reads), or the same two fields on the live session object.
// The refusals are checked for LOCAL members only: a member naming another machine is this replica's
// replication row for a session it cannot inspect, and such a request is never forwarded.
//
// AFTER EVERY SUCCESSFUL WRITE the two session-list broadcasts fire (the same pair sibling session routes
// get): `heartbeatToken.broadcastSessionList(true, {reason:'session-group'})` and
// `broadcastDataChanged('session-groups','changed', id)` (server/parts/44-session-payload.js:446). Both
// are injected — a dependency this module reads from the sessions bag, and, where the bag has not been
// extended yet, a no-op this file REPORTS once (see `_warnOnce`) rather than throws: a list that is one
// frame stale is recoverable, a 500 on a committed write is not.
//
// CLOSE refuses with 409 `group_members_running {running:[…]}` unless
// `closeRunning:true`, then kills each LOCAL live member through the injected `closeSession` — the same
// owner close a `{type:'kill'}` frame reaches (server/parts/39-handle-kill.js#closeSessionByOwner, wired
// for lib/api/session-cleanup.js as `phandleKill.handleKillAsync`). A program EM member therefore closes
// through the program close path (the EM close cascades the lanes and ends the program) and is never
// closed lane by lane. Remote live members are returned in `leftMembers` and NOT killed (fan-out).

const { groupStore } = require('../session-group-stamp');
const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-retry');
const { classifySqliteError } = require('../sqlite-driver');
const { routeError } = require('../route-error');

const GROUP_ID_RE = /^grp_[0-9a-f]{16}$/;
const NAME_MAX = 80;
const MEMBERS_MAX = 64;
const BODY_LIMIT_BYTES = 64 * 1024;

// configure() overrides, for a caller that wires this module directly (a test, or a future wiring module).
let _configured = {};
let _store = null;
let _warned = new Set();

/** Merge in deps by name. Unknown keys are kept (the bag is shared with the session routes). */
function configure(deps = {}) {
  _configured = { ..._configured, ...deps };
  _store = null;
  _warned = new Set();
}

function _reset() {
  _configured = {};
  _store = null;
  _warned = new Set();
}

/** The sessions deps bag (lib/api/sessions/state.js), resolved lazily and never fatally. */
function _bag() {
  try {
    return require('./sessions/state')._deps || {};
  } catch {
    return {}; // expected: a caller (route-golden generation, a unit test) that never loaded the sessions API
  }
}

function _dep(name) {
  if (_configured[name] !== undefined) return _configured[name];
  return _bag()[name];
}

function _warnOnce(key, message) {
  if (_warned.has(key)) return;
  _warned.add(key);
  console.warn(`[session-groups] ${message}`);
}

// A store write is SYNCHRONOUS and the cooperative write lock is
// opened fail-fast on the main thread (`db/parts/03-write-lock.js#_openDomainHandle` passes
// `timeoutMs: _sqliteTimeoutMs('CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS', 0)`), so under load a competing
// writer (the indexer/owner thread, a sibling process) surfaces here as a bare
// `SqliteError: database is locked` (`SQLITE_BUSY`) or `SQLITE_WRITE_LOCK_BUSY`. That refusal is
// TRANSIENT and the mutation is replay-safe (the transaction rolled back, so nothing was written), but
// left alone it reaches the top-level catch, which answers `{error:'internal_error'}` 500
// (`server/parts/11-authorize-ws.js:823`) -- an opaque 500 for a write the client can simply repeat.
// So: a bounded retry first, and if the writer still refuses, the API's own retryable shape
// (`lib/route-error.js`: 503 + `Retry-After: 1`), never an opaque 500.
const STORE_REFUSED = Symbol('session-group-store-refused');

/** Is this the transient writer refusal (a code OR a message `classifySqliteError` reads)? */
function _isStoreBusy(error) {
  return classifySqliteError(error) === 'sqlite_busy';
}

/** The bounded, replay-safe retry around ONE store mutation. */
function _retryStoreWrite(fn) {
  return retryOnWriteLockBusy(async () => fn(), { retries: 4, backoffMs: 50, isRetryableError: _isStoreBusy });
}

/**
 * The same bounded replay for a store READ. A read still runs the store's one-time lazy DDL on first
 * use (a cooperative WRITE through the fail-fast main-thread lock), so the very first list() can meet a
 * writer mid-write; without this it answered an opaque 503 instead of waiting out a transient holder.
 */
function _retryStoreRead(fn) {
  return retryOnWriteLockBusy(async () => fn(), { retries: 6, backoffMs: 50, isRetryableError: _isStoreBusy });
}

/**
 * The store write of a route that answers the request: retries a transient writer refusal, and if it
 * persists answers the retryable refusal itself and returns `STORE_REFUSED` for the handler to return
 * on (`if (result === STORE_REFUSED) return;`). A non-transient throw is rethrown untouched -- this
 * must not turn a real fault into a 503.
 */
async function _storeWrite(route, res, fn) {
  try {
    return await _retryStoreWrite(fn);
  } catch (error) {
    if (!_isStoreBusy(error)) throw error;
    _warnOnce(`store-busy:${route}`, `a busy writer refused the store write for ${route}: ${(error && error.message) || error}`);
    // The refusal names itself (`error`/`retry`/`code`) and says nothing about the host's lock path: the
    // detail is in the log line above, not on the wire.
    routeError(res, route, error, {
      status: 503,
      payload: { error: 'temporarily_unavailable', retry: true, message: 'the session-group store is busy with another writer; retry' },
    });
    return STORE_REFUSED;
  }
}

/** The process's db module: the sessions bag's, else the db.js singleton (`getDomainDb`/`flushWal`). */
function _dbModule() {
  const injected = _dep('dbModule');
  if (injected && typeof injected.getDomainDb === 'function') return injected;
  try {
    return require('../../db');
  } catch {
    return null; // expected: no database module in this process (a pure unit test of the handlers)
  }
}

/** The core domain handle — the same resolution lib/oneoff/ledger-instance.js uses. */
function _coreDb() {
  const dbModule = _dbModule();
  if (!dbModule) return null;
  if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  if (typeof dbModule.getDb === 'function') return dbModule.getDb();
  return null;
}

let _cachedLocalId = '';

/**
 * THIS CTM's absolute instance id: the bag's `instanceId` first, else the `instance_identity` row.
 */
function _localInstanceId() {
  const injected = _dep('instanceId');
  if (typeof injected === 'string' && injected) return injected;
  if (_cachedLocalId) return _cachedLocalId;
  try {
    const db = _coreDb();
    const row = db ? db.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get() : null;
    _cachedLocalId = String((row && row.instance_id) || '');
  } catch {
    /* expected: a bare fixture without instance_identity has no local id to read */
  }
  return _cachedLocalId;
}

/**
 * The process's session-group store.
 *
 * This is the SAME store lib/session-group-stamp.js hands the readers, resolved
 * through that module's per-handle singleton — so the write path here and the read paths (the row
 * stamp, the lifecycle view's `groupPinnedFor`) can never hold two divergent `memberIndex()` caches,
 * and a group unpin is visible to the park blocker on its very next evaluation with no restart.
 */
function _storeFor() {
  if (_store) return _store;
  const dbModule = _dbModule();
  if (!dbModule) throw new Error('session-groups: no database module is available');
  _store = groupStore({
    dbModule,
    flushWal: typeof dbModule.flushWal === 'function' ? () => dbModule.flushWal() : () => {},
    instanceId: () => _localInstanceId(),
  });
  return _store;
}

// --- Refusals ---------------------------------------------------------

const REFUSAL_MESSAGES = Object.freeze({
  group_member_is_lane: 'That session is a program lane: it belongs to its program, so group the program instead.',
  group_member_is_oneoff: 'That session is a running one-off: it is not groupable until its attempt ends.',
  group_member_is_child: 'That session is a worker session: workers are not groupable.',
});

function _refusal(code, ctmSessionId) {
  return { error: code, ctmSessionId, message: REFUSAL_MESSAGES[code] };
}

function _tableMissing(error) {
  return !!(error && /no such table|no such column/i.test(String(error.message || '')));
}

/** A `program_lanes` row names this session -> it is a TL lane (a lane belongs to its program). */
function _isLane(coreDb, ctmSessionId) {
  if (!coreDb || typeof coreDb.prepare !== 'function') return false;
  try {
    return !!(coreDb.prepare('SELECT 1 AS ok FROM program_lanes WHERE ctm_session_id = ? LIMIT 1').get(String(ctmSessionId)));
  } catch (error) {
    if (_tableMissing(error)) return false; // expected: a database that never ran v64 has no lanes
    throw error;
  }
}

/**
 * A LIVE one-off ledger row (spawning|running|ending) -> refused; a landed/dropped attempt is not. The
 * default reader is lib/oneoff/ledger-instance.js#attemptOf — the ONE accessor the queue's own approval
 * policy already asks, so there is no second ledger and no second core handle; `oneOffAttemptOf` is
 * injectable purely so a test can supply a fixture row without a process-wide ledger.
 */
function _isLiveOneOff(ctmSessionId) {
  const injected = _dep('oneOffAttemptOf');
  if (typeof injected === 'function') return !!injected(ctmSessionId);
  try {
    const { attemptOf } = require('../oneoff/ledger-instance');
    return !!attemptOf(ctmSessionId);
  } catch {
    return false; // expected: no ledger module in this process -> no live attempt to refuse
  }
}

/** `agent_sessions.agent_role = 'worker'` or a non-empty `parent_agent_session_id` -> a child row. */
function _isChild(coreDb, ctmSessionId, getSession) {
  if (coreDb && typeof coreDb.prepare === 'function') {
    try {
      const rows = coreDb
        .prepare('SELECT agent_role, parent_agent_session_id FROM agent_sessions WHERE ctm_session_id = ?')
        .all(String(ctmSessionId));
      for (const row of rows) {
        if (String((row && row.agent_role) || '').toLowerCase() === 'worker') return true;
        if (String((row && row.parent_agent_session_id) || '')) return true;
      }
    } catch (error) {
      if (!_tableMissing(error)) throw error;
      // expected: a database without agent_sessions falls through to the live session object
    }
  }
  if (typeof getSession === 'function') {
    try {
      const session = getSession(ctmSessionId);
      if (!session) return false;
      if (String(session.agentRole || '').toLowerCase() === 'worker') return true;
      return !!String(session.parentAgentSessionId || session._parentAgentSessionId || '');
    } catch {
      return false; // expected: an unreadable session map answers "not a child"
    }
  }
  return false;
}

/**
 * The FIRST refusal among the LOCAL members, or null. A member naming another machine is this
 * replica's replication row for a session it cannot inspect (never forwarded), so it is skipped.
 * @returns {null|{error: string, ctmSessionId: string, message: string}}
 */
function locateRefusal(members, { localInstanceId, coreDb, getSession } = {}) {
  for (const member of members || []) {
    if (!member || !member.machine || member.machine !== localInstanceId) continue;
    const id = member.ctmSessionId;
    if (_isLane(coreDb, id)) return _refusal('group_member_is_lane', id);
    if (_isLiveOneOff(id)) return _refusal('group_member_is_oneoff', id);
    if (_isChild(coreDb, id, getSession)) return _refusal('group_member_is_child', id);
  }
  return null;
}

// --- request plumbing ------------------------------------------------------

function _send(res, status, payload) {
  const send = _dep('sendJsonResponse');
  if (typeof send === 'function') return send(res, status, payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
  return undefined;
}

async function _readJson(req, res) {
  const read = _dep('readJsonRequestBody');
  if (typeof read !== 'function') return { ok: false, status: 503, body: { error: 'unavailable' } };
  try {
    const body = await read(req, { limitBytes: BODY_LIMIT_BYTES });
    return { ok: true, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return { ok: false, status: 400, body: { error: 'bad_request', reason: 'invalid_json' } };
  }
}

function _decodeSegment(raw) {
  try {
    return decodeURIComponent(String(raw || ''));
  } catch {
    return '';
  }
}

function _isGroupId(id) {
  return GROUP_ID_RE.test(String(id || ''));
}

/** The name rule: trimmed, 1..80 characters. `null` when it is not a valid name. */
function _validName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!name || name.length > NAME_MAX) return null;
  return name;
}

/**
 * The member list rule: 1..64 entries, each `{machine?, ctmSessionId}`, deduped by
 * (machine, ctmSessionId). An empty/missing machine becomes THIS CTM's own instance id HERE.
 * @returns {Array<{machine: string, ctmSessionId: string, position?: number}>|null}
 */
function _normalizeMembers(raw, localInstanceId) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MEMBERS_MAX) return null;
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    const sessionId = entry.ctmSessionId === undefined ? entry.ctm_session_id : entry.ctmSessionId;
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const machineRaw = entry.machine === undefined || entry.machine === null ? '' : entry.machine;
    if (typeof machineRaw !== 'string') return null;
    const machine = machineRaw || localInstanceId;
    if (!machine) return null; // no local id yet: the caller's 400/503, never a row keyed on ''
    const key = `${machine}\0${sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const member = { machine, ctmSessionId: sessionId };
    if (entry.position !== undefined && entry.position !== null) {
      const position = Number(entry.position);
      if (Number.isFinite(position)) member.position = Math.trunc(position);
    }
    out.push(member);
  }
  return out.length ? out : null;
}

// --- broadcasts ------------------------------------------------------------

/**
 * The two broadcasts every successful write owes the session list. Never throws: both are
 * injected, and an unwired one is reported once (this change ships the call sites; the wiring is a 2-line
 * change in lib/api/sessions/parts/01-functions.js + server/init/14.js — see the module header).
 */
function _broadcast(groupId) {
  const broadcastSessionList = _dep('broadcastSessionList');
  if (typeof broadcastSessionList === 'function') {
    try {
      broadcastSessionList(true, { reason: 'session-group' });
    } catch (error) {
      _warnOnce('broadcast-list', `session-list broadcast failed: ${(error && error.message) || error}`);
    }
  } else {
    _warnOnce('broadcast-list-missing', 'broadcastSessionList is not wired; the session list may show a stale group frame');
  }
  const broadcastDataChanged = _dep('broadcastDataChanged');
  if (typeof broadcastDataChanged === 'function') {
    try {
      broadcastDataChanged('session-groups', 'changed', String(groupId || ''));
    } catch (error) {
      _warnOnce('broadcast-data', `data-changed broadcast failed: ${(error && error.message) || error}`);
    }
  }
}

// --- Replication ---------------------------------------

/**
 * This process's replicator (lib/session-group-sync.js), or `null`.
 *
 * The `sessionGroupSync` deps key is the test seam; in production the
 * module's own process singleton — configured ONCE by server/init/13.js beside the program peer
 * handlers — is what the write path and the 60 s tick share. An unconfigured process answers `null`,
 * which is "this CTM has no pool": the write still commits, it is simply not replicated (the inert
 * default), and nothing is dialled.
 */
function _sync() {
  const injected = _dep('sessionGroupSync');
  if (injected !== undefined) return injected;
  try {
    return require('../session-group-sync').sessionGroupSync();
  } catch (error) {
    _warnOnce('sync-missing', `the session-group replicator is unavailable: ${(error && error.message) || error}`);
    return null;
  }
}

/** Pushes in flight, so a test (or a shutdown path) can wait for the one write it just made. */
const _pendingPushes = new Set();

/**
 * The write half: hand ONE just-committed write's changed rows to every reachable pool member.
 *
 * FIRED, NOT AWAITED. The local write is already committed and broadcast; a member that is asleep must
 * never hold the owner's request open (the peer lane's own 30 s deadline is the only bound), and its
 * convergence guarantee is the digest tick, not this push. The returned promise is tracked only so a
 * test can wait for it — nothing in production waits.
 *
 * Never throws: an unwired replicator, an unreadable replica or a throwing transport is reported once
 * and leaves the write exactly as committed.
 *
 * @param {{groupIds?: string[], memberKeys?: Array<{machine:string, ctmSessionId:string}>}} spec the rows
 *   the write touched (lib/storage/session-group-store.js#rowsFor)
 * @returns {Promise|null}
 */
function _pushChanged(spec) {
  const sync = _sync();
  if (!sync || typeof sync.pushRows !== 'function') return null;
  let rows = null;
  try {
    rows = _storeFor().rowsFor(spec);
  } catch (error) {
    _warnOnce('push-rows', `reading the changed rows for a push failed: ${(error && error.message) || error}`);
    return null;
  }
  if (!rows.groups.length && !rows.members.length) return null;
  let push = null;
  try {
    push = Promise.resolve(sync.pushRows(rows));
  } catch (error) {
    _warnOnce('push-send', `the session-group push failed: ${(error && error.message) || error}`);
    return null;
  }
  const tracked = push
    .catch((error) => {
      _warnOnce('push-failed', `the session-group push failed: ${(error && error.message) || error}`);
    })
    .finally(() => { _pendingPushes.delete(tracked); });
  _pendingPushes.add(tracked);
  return tracked;
}

/** The member keys (machine + ctmSessionId) of a wire group — the `rowsFor` spelling. */
function _memberKeysOf(group) {
  return ((group && group.members) || [])
    .filter((member) => member && member.machine && member.ctmSessionId)
    .map((member) => ({ machine: String(member.machine), ctmSessionId: String(member.ctmSessionId) }));
}

/** Wait for every push this process has fired so far (tests and shutdown; never the request path). */
async function _settlePushes() {
  while (_pendingPushes.size) await Promise.allSettled([..._pendingPushes]);
}

// --- The pin moves with the membership --------------------------

/**
 * The one owner mutation a pin change is, called by whatever name the sessions deps bag's db module
 * offers (in production server/init/14.js binds `S.dbModule`, the db-owner client, whose
 * `updateStartupTaskLifecycle`/`setSessionStar`/`setSetting` are the SAME mutations
 * server/parts/48-api-instance.js#apiSessionPin and server/parts/23-load-messages.js#apiSessionStar
 * route to the owner worker). A module that does not offer the name is reported ONCE and skipped: the
 * group write it accompanies is already committed, and a frame that is one pin stale is recoverable
 * while a 500 on a committed write is not.
 */
async function _ownerMutation(name, args) {
  const dbModule = _dbModule();
  if (!dbModule || typeof dbModule[name] !== 'function') {
    _warnOnce(`mutation-missing-${name}`, `${name} is not available on the db module; a pin it should have moved may be stale`);
    return undefined;
  }
  try {
    return await dbModule[name](...args);
  } catch (error) {
    _warnOnce(`mutation-failed-${name}`, `${name} failed: ${(error && error.message) || error}`);
    return undefined;
  }
}

/** The live session object for `ctmSessionId`, or null (a session map that throws answers null). */
function _sessionOf(ctmSessionId, getSession) {
  if (typeof getSession !== 'function') return null;
  try {
    return getSession(String(ctmSessionId)) || null;
  } catch {
    return null; // expected: an unreadable session map is not a session
  }
}

/**
 * The first half of the question: does this LOCAL session carry the owner's own lifecycle pin?
 * `_lifecyclePinned` is the field the pin endpoint sets on the live object; the durable copy is
 * `startup_tasks.lifecycle_pinned` (the column `updateStartupTaskLifecycle` writes), which is what a
 * session that is not currently in the map still answers through.
 */
function _lifecyclePinnedOf(ctmSessionId, { coreDb, getSession } = {}) {
  const session = _sessionOf(ctmSessionId, getSession);
  if (session && session._lifecyclePinned) return true;
  try {
    const row = coreDb && typeof coreDb.prepare === 'function'
      ? coreDb.prepare('SELECT lifecycle_pinned FROM startup_tasks WHERE ctm_session_id = ?').get(String(ctmSessionId))
      : null;
    return !!(row && row.lifecycle_pinned);
  } catch {
    return false; // expected: no startup_tasks table / no handle -> no durable pin to move
  }
}

/**
 * The second half: the Recent star list. `ui_pinned_sessions` is the pref the star route keeps in
 * sync with the durable star (server/parts/23-load-messages.js#apiSessionStar), read here through the
 * db module (a synchronous point read) and, failing that, through the control snapshot the same route
 * reads. A process with neither answers "nothing is starred".
 */
function _pinnedPrefIds() {
  const dbModule = _dbModule();
  const readers = [];
  if (dbModule && typeof dbModule.getSetting === 'function') readers.push(() => dbModule.getSetting('ui_pinned_sessions', []));
  const snapshot = _dep('_controlSnapshot');
  if (snapshot && typeof snapshot.getSetting === 'function') readers.push(() => snapshot.getSetting('ui_pinned_sessions', []));
  for (const read of readers) {
    try {
      const value = read();
      if (Array.isArray(value)) return value.map((id) => String(id));
    } catch {
      /* expected: this reader is unavailable; the next one answers, else "nothing is starred" */
    }
  }
  return [];
}

/** The same broadcast the pin endpoint fires, once per pin change (the frame carries the whole list). */
function _pinBroadcast() {
  const broadcastSessionList = _dep('broadcastSessionList');
  if (typeof broadcastSessionList !== 'function') return;
  try {
    broadcastSessionList(true, { reason: 'session-pin' });
  } catch (error) {
    _warnOnce('pin-broadcast', `session-pin broadcast failed: ${(error && error.message) || error}`);
  }
}

/**
 * Clear one member's OWN pin the way the pin endpoint clears it (server/parts/48-api-instance.js
 * #apiSessionPin): the in-memory `_lifecyclePinned` first, then the same owner mutation, then the same
 * broadcast — plus the Recent star, cleared through the pair the star route writes (the durable star and
 * the legacy pref). The group's pin is the one pin the session has left.
 */
/**
 * The star route's own Recent-starred cache bust (server/parts/23-load-messages.js#apiSessionStar calls
 * `scheduleRecent._invalidateStarredIdsCache()` right after it writes a star). A group join that clears a
 * member's Recent star writes the very same durable star (`setSessionStar`), so it must bust the same
 * cache (`server/parts/17-schedule-recent.js#apiRecentSessions` reads it) or the Recent list keeps showing
 * the just-joined member as starred until the TTL. Optional and never fatal: a cache that is one list
 * stale is recoverable, a 500 on a committed group write is not.
 */
function _invalidateStarredIdsCache() {
  const invalidate = _dep('invalidateStarredIdsCache');
  if (typeof invalidate !== 'function') return;
  try {
    invalidate();
  } catch (error) {
    _warnOnce('starred-id-cache', `starred-id cache invalidation failed: ${(error && error.message) || error}`);
  }
}

/**
 * Clear one member's OWN pin the way the pin endpoint clears it (server/parts/48-api-instance.js
 * #apiSessionPin): the in-memory `_lifecyclePinned` first, then the same owner mutation, then the same
 * broadcast — plus the Recent star, cleared through the pair the star route writes (the durable star and
 * the legacy pref, the durable write followed by the same cache bust apiSessionStar fires). The group's
 * pin is the one pin the session has left.
 */
async function _clearMemberPin(ctmSessionId, { getSession, dbModule } = {}) {
  const session = _sessionOf(ctmSessionId, getSession);
  if (session) session._lifecyclePinned = false;
  await _ownerMutation('updateStartupTaskLifecycle', [ctmSessionId, { lifecyclePinned: false }]);
  if (dbModule && typeof dbModule.setSessionStar === 'function') {
    await _ownerMutation('setSessionStar', [ctmSessionId, false]);
    // The star route busts this cache right after the same write.
    _invalidateStarredIdsCache();
  }
}

/**
 * A session that joins a group BRINGS ITS PIN: a joining LOCAL member that is
 * lifecycle-pinned (`startup_tasks.lifecycle_pinned` / `_lifecyclePinned`) or carries a Recent star
 * (`ui_pinned_sessions`) makes the GROUP pinned, and its own pin is cleared — so one session never holds
 * two pins, and the pin the owner expressed survives the join as the group's.
 *
 * Remote members are never inspected (this replica cannot read another machine's rows, and the
 * member's own machine owns its pin).
 *
 * @returns {Promise<{group: object, pinTransferredFrom: string[]}>} the (possibly now pinned) group and
 *   the ctmSessionIds whose pin moved, in member order
 */
async function transferMemberPins(group, members, ctx = {}) {
  const { localInstanceId, store } = ctx;
  if (!group || !group.id || !store) return { group, pinTransferredFrom: [] };
  const local = (members || []).filter((member) => member && member.machine === localInstanceId && member.ctmSessionId);
  if (!local.length) return { group, pinTransferredFrom: [] };
  const starred = _pinnedPrefIds();
  const joining = local.filter((member) => _lifecyclePinnedOf(member.ctmSessionId, ctx) || starred.includes(member.ctmSessionId));
  if (!joining.length) return { group, pinTransferredFrom: [] };

  const pinnedGroup = (await _retryStoreWrite(() => store.setPinned(group.id, true))) || group;
  const pinTransferredFrom = joining.map((member) => member.ctmSessionId);
  for (const ctmSessionId of pinTransferredFrom) await _clearMemberPin(ctmSessionId, ctx);
  // The pref loses every transferred id in ONE write (the star route's own legacy mirror).
  const remaining = starred.filter((id) => !pinTransferredFrom.includes(id));
  await _ownerMutation('setSetting', ['ui_pinned_sessions', remaining]);
  _pinBroadcast();
  return { group: pinnedGroup, pinTransferredFrom };
}

/**
 * Ungrouping a PINNED group gives its pin back: every LOCAL live member is
 * lifecycle-pinned through the pin endpoint's own path (memory + the same owner mutation + the same
 * broadcast), so the owner's pin is never silently dropped by a dissolve. A remote member is not pinned
 * here — that is its own machine's write. The group's pin dies with the group, so
 * this must run while the pre-dissolve wire group is still in hand.
 */
async function repinLocalLiveMembers(group, ctx = {}) {
  const { localInstanceId, getSession } = ctx;
  const repinned = [];
  for (const member of (group && group.members) || []) {
    if (!member || member.machine !== localInstanceId || !member.ctmSessionId) continue;
    if (!_isLive(member.ctmSessionId)) continue;
    const session = _sessionOf(member.ctmSessionId, getSession);
    if (session) session._lifecyclePinned = true;
    await _ownerMutation('updateStartupTaskLifecycle', [member.ctmSessionId, { lifecyclePinned: true }]);
    repinned.push(member.ctmSessionId);
  }
  if (repinned.length) _pinBroadcast();
  return repinned;
}

/** The deps the two pin rules above need — read once per request, never per member. */
function _pinContext() {
  return {
    localInstanceId: _localInstanceId(),
    coreDb: _coreDb(),
    getSession: _dep('getSession'),
    dbModule: _dbModule(),
    store: _storeFor(),
  };
}

// --- handlers --------------------------------------------------------------

async function handleList(req, res) {
  try {
    return _send(res, 200, { groups: await _retryStoreRead(() => _storeFor().list()) });
  } catch (error) {
    _warnOnce('list-failed', `list failed: ${(error && error.message) || error}`);
    return _send(res, 503, { error: 'unavailable' });
  }
}

async function handleCreate(req, res) {
  const read = await _readJson(req, res);
  if (!read.ok) return _send(res, read.status, read.body);
  const localInstanceId = _localInstanceId();
  const name = _validName(read.body.name);
  if (!name) return _send(res, 400, { error: 'group_name_invalid' });
  const members = _normalizeMembers(read.body.members, localInstanceId);
  if (!members) return _send(res, 400, { error: 'group_members_invalid' });
  const refusal = locateRefusal(members, { localInstanceId, coreDb: _coreDb(), getSession: _dep('getSession') });
  if (refusal) return _send(res, 409, refusal);
  // The joining client's pin intent rides the create. Only a literal `true` pins —
  // anything else (absent, false, "yes", 1) is simply absent, never a 400: a pin is an optimisation the
  // owner expressed, and refusing the whole grouping over it would lose the group instead.
  const result = await _storeWrite('POST /api/session-groups', res, () => _storeFor().create({ name, members, pinned: read.body.pinned === true }));
  if (result === STORE_REFUSED) return undefined; // The busy refusal has already been answered (503, retryable)
  // A member that joins pinned by hand or starred brings its pin to the group.
  const transfer = await transferMemberPins(result.group, members, _pinContext());
  _broadcast(result.group && result.group.id);
  // The rows this write touched — the new group, every member it took, and the groups a
  // move tombstoned. Fired, never awaited (see `_pushChanged`).
  _pushChanged({ groupIds: [result.group && result.group.id, ...(result.movedFrom || [])], memberKeys: members });
  return _send(res, 201, { group: transfer.group, pinTransferredFrom: transfer.pinTransferredFrom, movedFrom: result.movedFrom });
}

async function handleUpdate(req, res, url, params) {
  const id = _decodeSegment(params && params['1']);
  if (!_isGroupId(id)) return _send(res, 404, { error: 'group_not_found' });
  const read = await _readJson(req, res);
  if (!read.ok) return _send(res, read.status, read.body);
  const hasName = read.body.name !== undefined;
  const hasPinned = read.body.pinned !== undefined;
  if (!hasName && !hasPinned) return _send(res, 400, { error: 'bad_request', reason: 'nothing_to_update' });
  let name = null;
  if (hasName) {
    name = _validName(read.body.name);
    if (!name) return _send(res, 400, { error: 'group_name_invalid' });
  }
  const store = _storeFor();
  // ONE store call, ONE transaction. `name` and `pinned` are two of the three group registers
  // and a `{name?, pinned?}` PUT writes both or neither — two independent transactions would
  // commit the rename and lose the pin on a crash or a throw between them, and nothing heals it later
  // (the push below carries the group row as it stands at that moment).
  const group = await _storeWrite('PUT /api/session-groups/:id', res, () => store.update(id, {
    ...(hasName ? { name } : {}),
    ...(hasPinned ? { pinned: read.body.pinned === true } : {}),
  }));
  if (group === STORE_REFUSED) return undefined; // Answered 503 (retryable) already
  if (!group) return _send(res, 404, { error: 'group_not_found' });
  _broadcast(id);
  // A rename and a pin are two of the three group registers — the group row
  // carries both stamps, so one row is the whole push.
  _pushChanged({ groupIds: [id] });
  return _send(res, 200, { group });
}

async function handleAddMember(req, res, url, params) {
  const id = _decodeSegment(params && params['1']);
  if (!_isGroupId(id)) return _send(res, 404, { error: 'group_not_found' });
  const read = await _readJson(req, res);
  if (!read.ok) return _send(res, read.status, read.body);
  const localInstanceId = _localInstanceId();
  // `pinned` is the JOIN's own intent, not a member field — it is stripped before the
  // member is normalised, so it can never reach the store row or the `memberKeys` push. Only a
  // literal `true` counts; anything else is absent, never a 400.
  const wantsPin = read.body.pinned === true;
  const memberBody = Object.assign({}, read.body);
  delete memberBody.pinned;
  const members = _normalizeMembers([memberBody], localInstanceId);
  if (!members) return _send(res, 400, { error: 'group_members_invalid' });
  const refusal = locateRefusal(members, { localInstanceId, coreDb: _coreDb(), getSession: _dep('getSession') });
  if (refusal) return _send(res, 409, refusal);
  const result = await _storeWrite('POST /api/session-groups/:id/members', res, () => _storeFor().addMember(id, members[0]));
  if (result === STORE_REFUSED) return undefined; // Answered 503 (retryable) already
  if (!result) return _send(res, 404, { error: 'group_not_found' });
  // The store refuses an add that would take a group past `MAX_MEMBERS`. The
  // route's own `_normalizeMembers` bound is per REQUEST and the add route always sends one member, so
  // the store is the only place the group's total can be counted.
  if (result.error === 'group_members_full') return _send(res, 400, { error: 'group_members_invalid' });
  // The joining client said the row it adds is pinned, so the group takes the pin here —
  // BEFORE the transfer reads the group — and the answer carries the pinned group. A group that is
  // already pinned is left exactly as it is (one write, not two) and a join never unpins.
  let joined = result.group;
  if (wantsPin && !(joined && joined.pinned)) {
    // The join itself already committed above, so a refusal here is retried (setPinned is
    // idempotent) but never re-answered as a failed join -- a busy writer must not undo a landed add.
    const pinned = await _retryStoreWrite(() => _storeFor().setPinned(id, true));
    if (pinned) joined = pinned;
  }
  // The same pin transfer on the join route.
  const transfer = await transferMemberPins(joined, members, _pinContext());
  _broadcast(result.group && result.group.id);
  // The joined member's own row, this group's row (the "add wins" tombstone), and
  // any group the move left behind.
  _pushChanged({ groupIds: [result.group && result.group.id, ...(result.movedFrom || [])], memberKeys: members });
  return _send(res, 200, { group: transfer.group, pinTransferredFrom: transfer.pinTransferredFrom, movedFrom: result.movedFrom });
}

async function handleLeave(req, res) {
  const read = await _readJson(req, res);
  if (!read.ok) return _send(res, read.status, read.body);
  const localInstanceId = _localInstanceId();
  const members = _normalizeMembers([read.body], localInstanceId);
  if (!members) return _send(res, 400, { error: 'group_members_invalid' });
  const store = _storeFor();
  // The group's own pin has to be read BEFORE the removal: leaving as the LAST member tombstones the
  // group — it IS an ungroup — and the wire row is gone by the time `removeMember` answers.
  const leaving = (await _retryStoreRead(() => store.list())).find((candidate) => (candidate.members || [])
    .some((m) => m.machine === members[0].machine && m.ctmSessionId === members[0].ctmSessionId)) || null;
  const result = await _storeWrite('POST /api/session-groups/leave', res, () => store.removeMember(members[0]));
  if (result === STORE_REFUSED) return undefined; // Answered 503 (retryable) already
  if (!result) return _send(res, 404, { error: 'group_member_not_found' });
  _broadcast(result.groupId);
  // The member's own row — which is now its `group_id NULL` TOMBSTONE, the row a
  // peer needs to stop rendering a membership this machine just ended — plus the group it left, which
  // this write may have tombstoned.
  _pushChanged({ groupIds: [result.groupId], memberKeys: members });
  // A leave that took the last member out of a PINNED group is the SAME ungroup
  // as DELETE — the pin the group carried must be handed back to the local live members it still names,
  // exactly as it is on the Ungroup path, rather than dying with the tombstone. An unpinned group, or a
  // leave that left the group standing, repins nothing.
  const repinned = result.deletedGroup === true && leaving && leaving.pinned
    ? await repinLocalLiveMembers(leaving, _pinContext())
    : [];
  return _send(res, 200, { groupId: result.groupId, deletedGroup: result.deletedGroup === true, repinned });
}

async function handleDelete(req, res, url, params) {
  const id = _decodeSegment(params && params['1']);
  if (!_isGroupId(id)) return _send(res, 404, { error: 'group_not_found' });
  const store = _storeFor();
  // The group's own pin has to be read BEFORE the dissolve: the wire row is tombstoned by it.
  const group = (await _retryStoreRead(() => store.list())).find((candidate) => candidate.id === id) || null;
  const result = await _storeWrite('DELETE /api/session-groups/:id', res, () => store.dissolve(id));
  if (result === STORE_REFUSED) return undefined; // Answered 503 (retryable) already
  if (!result) return _send(res, 404, { error: 'group_not_found' });
  _broadcast(id);
  // The group's tombstone plus every member row the dissolve just cleared — the members
  // are read from the pre-dissolve wire group, because the store's own answer names them as bare
  // machines and the push needs the (machine, ctmSessionId) rows the merge keys on.
  _pushChanged({ groupIds: [id], memberKeys: _memberKeysOf(group) });
  // Ungrouping a PINNED group hands the pin back to its members rather than
  // dropping it with the group — every local live member is lifecycle-pinned through the pin endpoint's
  // own path, and the ids are named in `repinned`. An unpinned group repins nothing.
  const repinned = group && group.pinned ? await repinLocalLiveMembers(group, _pinContext()) : [];
  return _send(res, 200, { repinned });
}

/**
 * A local session is LIVE when THIS process's runtime still knows it — `server-state.js#getSession`
 * (`sessions.get(id)`), or the injected `isLiveSession` verdict when a caller wires one.
 *
 * WHY NOT THE `ctm_sessions` ROW. A close takes the session out of the map but KEEPS its transcript and
 * its `ctm_sessions` row (server/parts/39-handle-kill.js: "the session leaves the map; … the
 * `ctm_sessions` row stay[s], so Recent Sessions lists it"). A bare `SELECT 1 FROM ctm_sessions`
 * therefore answers "running" for every already-closed session — which is exactly the spurious 409
 * `group_members_running` and the contradictory `{closed:[M], leftLanes:[M]}` this file used to
 * produce. The peer leg (lib/session-group-peer.js#isLive) is the SAME definition, so both machines
 * agree on what "running" means. A PARKED session is still IN the map (it keeps its `_lifecycleState`
 * and loses only its PTY), so it answers live here — the owner can still close it as a unit.
 */
function _isLive(ctmSessionId) {
  if (_sessionOf(ctmSessionId, _dep('getSession'))) return true;
  const verdict = _dep('isLiveSession');
  if (typeof verdict !== 'function') return false;
  try {
    return !!verdict(String(ctmSessionId));
  } catch {
    return false; // expected: an unreadable liveness reader is "not live", never a throw
  }
}

async function handleClose(req, res, url, params) {
  const id = _decodeSegment(params && params['1']);
  if (!_isGroupId(id)) return _send(res, 404, { error: 'group_not_found' });
  const read = await _readJson(req, res);
  // An unreadable body is not a refusal to close a group with nothing running: read `closeRunning`
  // from what we could parse (the dialog path always sends a body).
  const body = read.ok ? read.body : {};
  const group = (await _retryStoreRead(() => _storeFor().list())).find((candidate) => candidate.id === id) || null;
  if (!group) return _send(res, 404, { error: 'group_not_found' });
  const localInstanceId = _localInstanceId();
  const localMembers = group.members.filter((m) => m.machine === localInstanceId);
  const remoteMembers = group.members.filter((m) => m.machine !== localInstanceId);
  const running = localMembers.filter((m) => _isLive(m.ctmSessionId)).map((m) => m.ctmSessionId);
  if (running.length && body.closeRunning !== true) {
    return _send(res, 409, { error: 'group_members_running', running });
  }
  const closeSession = _dep('closeSession');
  if (running.length && typeof closeSession !== 'function') {
    // STOP-AND-REPORT: the kill teardown is server/parts/39-handle-kill.js#handleKillAsync
    // (`(ws, msg)`, the `{type:'kill'}` frame's own entry — closeSessionByOwner is its body), NOT
    // yet in the sessions deps bag; until the same key is added this route answers 503 instead of
    // pretending it closed anything.
    _warnOnce('close-missing', 'closeSession is not wired; POST /api/session-groups/:id/close cannot kill a member');
    return _send(res, 503, { error: 'close_unavailable', reason: 'close_session_not_wired', running });
  }
  // Through the frame: the group's `closeRunning` is the owner's ONE order for the whole group, so
  // each member is closed through the very frame the × sends — with `closeRunningLanes: true`, which is what
  // lets a program EM close AS A UNIT (its running lanes first, the EM last, the program ended once:
  // server/parts/39-handle-kill.js#_applyProgramCloseRule). Without it that EM's close would answer
  // `program_lanes_running` and the group would be left half-closed. `ws` is null — the cascade lanes
  // and every non-socket caller have nobody to answer, and a refusal would be the wrong answer here.
  const closed = [];
  for (const sessionId of running) {
    try {
      // The third argument is this route's STATIC source label for the accepted-close record.
      await closeSession(null, { type: 'kill', id: sessionId, reason: 'session-group-close', closeRunningLanes: true },
        { source: 'api-session-group-close' });
      closed.push(sessionId);
    } catch (error) {
      return _send(res, 500, {
        error: 'close_failed',
        ctmSessionId: sessionId,
        closed,
        message: (error && error.message) || 'close failed',
      });
    }
  }
  _broadcast(id);
  // THE TWO LISTS ARE DISJOINT. Liveness is re-read AFTER the closes, so the members the teardown
  // took out are the ones reported `closed`, and a lane that is still up — a program lane on another
  // machine, one whose teardown refused, one the cascade did not reach — is named in `leftLanes`, never
  // claimed closed. The same id must never appear in both (the shape this route used to answer).
  const stillLive = running.filter((sessionId) => _isLive(sessionId));
  const leftLanes = stillLive.map((sessionId) => ({ machine: localInstanceId, ctmSessionId: sessionId }));
  const closedNow = closed.filter((sessionId) => !stillLive.includes(sessionId));

  // The members on OTHER machines. This replica cannot kill them
  // and must not pretend it did — it asks the machine that owns them, through `group.close_members`, and
  // that machine closes them through its own close path. A machine this CTM cannot reach (or that
  // refuses) keeps its members in `leftMembers`: nothing is queued for later, and the tick is what
  // makes the other side converge.
  const remoteClosed = [];
  const leftMembers = [];
  if (remoteMembers.length) {
    const sync = _sync();
    const byMachine = new Map();
    for (const member of remoteMembers) {
      const machine = String(member.machine);
      const bucket = byMachine.get(machine);
      if (bucket) bucket.push(member);
      else byMachine.set(machine, [member]);
    }
    for (const [machine, members] of byMachine) {
      const answer = sync && typeof sync.closeMembers === 'function'
        // Fired only for a machine this CTM shares a pool with (lib/session-group-sync.js#closeMembers
        // checks the roster first), and bounded by the peer lane's own deadline. The GROUP ID rides the
        // frame: the peer may only close sessions that are live members of THIS group in its own
        // replica, so a frame can never name an unrelated local session.
        ? await sync.closeMembers(machine, members, { closeRunning: body.closeRunning === true, groupId: id })
        : { ok: false, code: 'bridge_not_wired' };
      if (answer && answer.ok === true) {
        for (const sessionId of answer.closed || []) remoteClosed.push(String(sessionId));
        for (const left of answer.leftLanes || []) {
          if (left && left.ctmSessionId) leftMembers.push({ machine: String(left.machine || machine), ctmSessionId: String(left.ctmSessionId) });
        }
        continue;
      }
      // Unreachable, refused or unwired: every member of that machine stays left, named.
      for (const member of members) leftMembers.push({ machine, ctmSessionId: String(member.ctmSessionId) });
    }
  }
  return _send(res, 200, {
    closed: [...closedNow, ...remoteClosed],
    leftMembers,
    leftLanes,
  });
}

// --- registration ----------------------------------------------------------

/**
 * The seven routes, in the order lib/api/sessions/parts/02-functions.js splices them into the
 * `sessions` group (the exact `POST /api/session-groups/leave` path is matched before the `:id` regexes
 * by the router's exact-first dispatch, so no ordering constraint rides on this array).
 */
function routes() {
  return [
    { method: 'GET', path: '/api/session-groups', handler: handleList },
    { method: 'POST', path: '/api/session-groups', handler: handleCreate },
    { method: 'POST', path: '/api/session-groups/leave', handler: handleLeave },
    { method: 'PUT', regex: /^\/api\/session-groups\/([^/]+)$/, handler: handleUpdate },
    { method: 'DELETE', regex: /^\/api\/session-groups\/([^/]+)$/, handler: handleDelete },
    { method: 'POST', regex: /^\/api\/session-groups\/([^/]+)\/members$/, handler: handleAddMember },
    { method: 'POST', regex: /^\/api\/session-groups\/([^/]+)\/close$/, handler: handleClose },
  ];
}

module.exports = {
  configure,
  _reset,
  routes,
  // NOT `register`: tools/generate-route-golden.js requires every lib/api/*.js and calls `register()` when
  // it exists, and these routes are registered from lib/api/sessions/parts/02-functions.js into the
  // `sessions` group — a second registration would be the router's `duplicate route registration` throw.
  _handlers: {
    handleList, handleCreate, handleUpdate, handleAddMember, handleLeave, handleDelete, handleClose,
  },
  _locateRefusal: locateRefusal,
  // The write path's replication seam. `_settlePushes()` lets a test (or a shutdown path) wait
  // for the pushes a write fired; nothing in production waits on them.
  _pushChanged,
  _settlePushes,
};
