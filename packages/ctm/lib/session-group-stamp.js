'use strict';

// the WIRE
// STAMP — `row.group` on every session-list row, from the ONE store replica this CTM holds.
//
// ONE CALL, FOUR WIRE SITES. `annotateGroupRows()` runs inside `annotateProgramRows()`
// (lib/program/payload-program.js), after the program and one-off stamps, so the heartbeat broadcast
// (server/parts/46-heartbeat-token.js), the solicited list reply (42-active-session.js), the Recent
// catalog (17-schedule-recent.js) and the phone standup (lib/session-standup.js) all carry `row.group`
// with no new call site — exactly like `row.program` before it. The field is ALWAYS set or absent, never
// stale: a row that is not a member has no `group` key at all.
//
// (the membership key is ABSOLUTE). A member is `(machine, ctm_session_id)` where `machine` is
// ALWAYS the owning CTM's instance id, also for this CTM's own sessions. The merged wire rows carry
// `machine: ''` on every LOCAL row (lib/remote-machine-catalog.js#mergeSessionRows) and the peer's real
// instance id on each fanned-in row, so the lookup is `row.machine || <this CTM's instance id>`. The id
// half is the CTM session id in each site's own spelling (`ctmSessionId`/`id` on payload rows, the
// catalog's `sessionId` — see `rowId`); it is never a tab id, and a row with no id at all
// draws no `group` .
//
// (a LANE is never a member) falls out of the key: a program's TL lane is not in
// `session_group_members` (the EM is the unit a client groups), so its row draws no `group` — and this
// module deliberately does NOT inherit through a row's parent the way `programFieldForRow` does for
// `program`.
//
// (effects stay local, one replica). The stamp reads THIS CTM's own store — the same
// singleton instance lib/api/session-groups.js writes through — so every row (local or remote) is
// stamped from one replica and no read waits on another machine. `memberIndex()` is the store's cached
// O(1) map, invalidated by every write, which is also what makes the park protection see a group
// unpin 0 ms later with no restart.
//
// WHICH HANDLE. A caller that named a world gets THAT world and nothing else: `deps.getCoreDb`, then
// `deps.db` (a raw handle), then `deps.dbModule`. Only an EMPTY deps bag — what all four wire sites and
// lib/session-standup.js pass — resolves the production db module, so a test double can never be
// silently side-stepped into opening the real database (the lib/program/membership.js#resolveProgramDb
// posture).
//
// DEGRADATION. Every reader here answers "no group" rather than throwing: a process with no core handle
// yet (a route-golden generation, an early boot frame) stamps nothing, which is the inert behaviour the
// design asks for ("the feature is inert until a user makes a group").

const { createSessionGroupStore } = require('./storage/session-group-store');
const { memberKey } = require('./session-group-merge');

/** The only kind v1 writes; a system group is derived client-side and never stored. */
const GROUP_KIND = 'user';

/** The process's one store instance, keyed by the core handle it was built over (one replica). */
let _singleton = null;

/** The production db module, resolved lazily so requiring this file never boots the database. */
let _defaultDbModule = null;
function _productionDbModule() {
  if (!_defaultDbModule) _defaultDbModule = require('../db');
  return _defaultDbModule;
}

/** `dbModule`'s core handle: `getDomainDb('core')` when it has one, else `getDb()`. Never throws. */
function coreDbOf(dbModule) {
  if (!dbModule) return null;
  try {
    if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
    if (typeof dbModule.getDb === 'function') return dbModule.getDb();
  } catch {
    return null; // expected: a module mid-boot, or a test double without a handle
  }
  return null;
}

/**
 * The core handle a caller's deps name, or `null` when they name a world with no handle. An EMPTY deps
 * bag (`{}`, what the wire sites pass) means "the production world".
 * @returns {{getCoreDb: => object|null, cacheKey: object}|null}
 */
function _resolveSource(deps) {
  if (!deps || typeof deps !== 'object') deps = {};
  if (typeof deps.getCoreDb === 'function') return { getCoreDb: deps.getCoreDb, cacheKey: deps.dbModule || deps.getCoreDb };
  if (deps.db && typeof deps.db.prepare === 'function') return { getCoreDb: () => deps.db, cacheKey: deps.db };
  if (deps.dbModule && typeof deps.dbModule === 'object') {
    return { getCoreDb: () => coreDbOf(deps.dbModule), cacheKey: deps.dbModule };
  }
  if (Object.keys(deps).length > 0) return null; // the caller named a world; it holds no handle
  const dbModule = _productionDbModule();
  return { getCoreDb: () => coreDbOf(dbModule), cacheKey: dbModule };
}

// THIS CTM's absolute instance id, cached per source (a point read on `instance_identity`, the same row
// lib/api/session-groups.js#_localInstanceId reads). An EMPTY answer is never cached: the identity is
// minted during boot, so the next call must see it.
const _localIdCache = new Map();

function _readLocalId(source) {
  const key = source && source.cacheKey;
  if (key && _localIdCache.has(key)) return _localIdCache.get(key);
  let id = '';
  try {
    const db = source ? source.getCoreDb() : null;
    const row = db ? db.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get() : null;
    id = String((row && row.instance_id) || '');
  } catch {
    id = ''; // expected: no core handle / no identity table yet -> no local id to key with
  }
  if (key && id) _localIdCache.set(key, id);
  return id;
}

/** THIS CTM's absolute instance id for a `dbModule` ('' when it cannot be read — never a throw). */
function localInstanceIdOf(dbModule) {
  return _readLocalId({ getCoreDb: () => coreDbOf(dbModule), cacheKey: dbModule || null });
}

/**
 * The process's session-group store — ONE per core handle, so a write (the HTTP API) and a read (this
 * stamp, the lifecycle view) can never hold two divergent `memberIndex()` caches.
 *
 * @param {object} [deps] `db` (a raw core handle), `dbModule`, `getCoreDb`, `flushWal`, `instanceId`,
 *   plus the store factory's own `now`/`newId`/`nowMs` (tests inject a clock). An empty bag is the
 *   production world.
 */
function groupStore(deps = {}) {
  const source = _resolveSource(deps);
  const getCoreDb = source ? source.getCoreDb : () => null;
  let handle = null;
  try {
    handle = getCoreDb();
  } catch {
    handle = null; // expected: no handle yet — the store is still built and resolves lazily on use
  }
  if (handle && _singleton && _singleton.handle === handle) return _singleton.store;
  const store = createSessionGroupStore({
    getCoreDb,
    flushWal: typeof deps.flushWal === 'function' ? deps.flushWal : () => {},
    instanceId: deps.instanceId === undefined ? () => _readLocalId(source) : deps.instanceId,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.newId === undefined ? {} : { newId: deps.newId }),
    ...(deps.nowMs === undefined ? {} : { nowMs: deps.nowMs }),
  });
  if (handle) _singleton = { handle, store };
  return store;
}

/** Drop the cached store + local-id reads. For a test that swaps the handle under the module. */
function resetGroupStore() {
  _singleton = null;
  _localIdCache.clear();
}

/**
 * The row's CTM session id. `deps.ctmSessionId`/`id` are the payload sites' spelling
 * (`server/parts/44-session-payload.js` stamps `id: s.id`); the Recent catalog's WIRE rows are
 * `mapRecentSessionRow()` output, which DROPS the catalog row's `id` and spells the same
 * `ctm_sessions.id` as `sessionId` (`lib/recent-catalog-query.js`: `sessionId: row.id`,
 * `provisionalId: row.id`) — so the `sessionId` fallback is what makes the Recent site carry
 * `row.group` too. Order matters: a row with an `id` never reads `sessionId`.
 */
function rowId(row) {
  if (!row || typeof row !== 'object') return '';
  const raw = row.ctmSessionId != null ? row.ctmSessionId
    : row.ctm_session_id != null ? row.ctm_session_id
      : row.id != null ? row.id
        : row.sessionId;
  return String(raw == null ? '' : raw).trim();
}

/** The discriminator: a non-empty `machine` is another machine's row, ''/absent is a local one. */
function rowMachine(row) {
  if (!row || typeof row !== 'object' || row.machine == null) return '';
  return String(row.machine).trim();
}

/** A session OBJECT's id (`session.id`) or a bare id string. */
function sessionIdOf(session) {
  if (typeof session === 'string') return session.trim();
  if (!session || typeof session !== 'object') return '';
  return rowId(session);
}

/** The store + local instance id a caller's deps resolve to (the caller's own wins when it named one). */
function resolveStampDeps(deps = {}) {
  return {
    store: deps.store || groupStore(deps),
    localInstanceId: deps.localInstanceId === undefined || deps.localInstanceId === null
      ? _readLocalId(_resolveSource(deps))
      : String(deps.localInstanceId || ''),
  };
}

// One line per process, not one per payload build: a boot frame with no handle yet must not spam.
const _warned = new Set();
function _warnOnce(key, message) {
  if (_warned.has(key)) return;
  _warned.add(key);
  console.warn(`[session-group-stamp] ${message}`);
}

/**
 * Stamp `row.group = {id, name, pinned, position, kind:'user'}` on every row that is a member, and
 * remove the key from every row that is not. Mutates and returns `rows` (the `annotateProgramRows`
 * convention), so a wire site carries it with no extra call.
 *
 * @param {object[]} rows the merged wire rows (local and remote alike)
 * @param {{store?: object, localInstanceId?: string, db?: object, dbModule?: object}} [deps]
 * @returns {object[]} the same array
 */
function annotateGroupRows(rows, deps = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  let index = null;
  let source = null;
  let localId = null;
  // The local instance id is a point read, so it is resolved on FIRST NEED, not per build — and
  // never for a row that carries its own `machine` (a fanned-in row already names its machine).
  const localInstanceId = () => {
    if (localId === null) {
      localId = deps.localInstanceId === undefined || deps.localInstanceId === null
        ? _readLocalId(source)
        : String(deps.localInstanceId || '');
    }
    return localId;
  };
  try {
    source = _resolveSource(deps);
    index = (deps.store || groupStore(deps)).memberIndex();
  } catch (error) {
    // REPORT: a payload build must never fail on the group stamp — a list without `group` is recoverable.
    _warnOnce('stamp-skipped', `group stamp skipped: ${(error && error.message) || error}`);
    return rows;
  }
  if (!index || typeof index.get !== 'function') return rows;
  // An index with no live membership matches NO row — local or remote — so the loop still clears stale
  // keys but never reads this CTM's identity (the feature is inert until a user makes a group).
  const anyMember = index.size > 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = rowId(row);
    const machine = anyMember && id ? (rowMachine(row) || localInstanceId()) : '';
    const hit = machine ? index.get(memberKey(machine, id)) : null;
    if (hit) {
      row.group = {
        id: hit.groupId,
        name: hit.name,
        pinned: !!hit.pinned,
        position: hit.position,
        kind: GROUP_KIND,
      };
    } else {
      delete row.group;
    }
  }
  return rows;
}

/** The memberIndex entry for one session (a row, a live session or a bare id), or null. */
function groupMembershipOf(session, deps = {}) {
  const id = sessionIdOf(session);
  if (!id) return null;
  try {
    const resolved = resolveStampDeps(deps);
    const machine = (typeof session === 'object' && session ? rowMachine(session) : '') || resolved.localInstanceId;
    if (!machine) return null;
    const hit = resolved.store.memberIndex().get(memberKey(machine, id));
    return hit || null;
  } catch {
    return null; // expected: an unanswerable store is never a membership
  }
}

/**
 * The pin refusal's question: is this session a member of a live user group? A member is not
 * pinnable — `session_groups.pinned` is the only pin it has — and UNPIN is never refused, so the caller
 * asks this for a PIN only.
 */
function isGroupMember(session, deps = {}) {
  return !!groupMembershipOf(session, deps);
}

/**
 * Park protection: is the group this session belongs to PINNED? One cached-map lookup with this
 * CTM's instance id — no DB read per call, no call to another machine. False for a non-member and
 * for a member of an unpinned group alike.
 */
function groupPinnedFor(session, deps = {}) {
  const membership = groupMembershipOf(session, deps);
  return !!(membership && membership.pinned);
}

module.exports = {
  GROUP_KIND,
  groupStore,
  resetGroupStore,
  annotateGroupRows,
  groupMembershipOf,
  isGroupMember,
  groupPinnedFor,
  rowId,
  rowMachine,
  coreDbOf,
  localInstanceIdOf,
};
