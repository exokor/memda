'use strict';

// The session-group store —
// the ONE writer of `session_groups` / `session_group_members`.
//
// SHAPE. `createSessionGroupStore({getCoreDb, flushWal, now, newId})` -> the method bag the HTTP
// layer calls. Every write runs inside ONE `BEGIN IMMEDIATE` transaction and `flushWal()` runs AFTER the
// commit, so a caller that has been handed a group has state that survived the WAL flush, not just the
// page cache. Reads do not open a transaction.
//
// BOTH WRITE PATHS GO THROUGH THE MERGE. A local write is not "insert the row" — it is "merge this
// register with whatever the row already holds" using lib/session-group-merge.js, which is exactly what
// `applyRemote()` (the entry point) does. That is what makes the local path and a replayed remote path
// indistinguishable, and it is why a stale local write can never overwrite a newer stamp.
//
// Member `machine` is ALWAYS an absolute instance id. The API rewrites an empty/missing machine to
// this CTM's own instance id before calling here; the store is the second gate — it normalizes an empty
// machine to its own `instanceId` and refuses (`TypeError`) when there is no id to normalize to, so an
// empty machine can never reach the table even from a non-HTTP caller.
//
// Empty groups. A group whose last member leaves is TOMBSTONED, never deleted: `deleted = 1` plus a
// fresh `deleted_hlc`. A later member write whose `hlc` sorts above that tombstone makes the group live
// again (`isGroupLive`), which is what lets a peer replay an add that happened concurrently with the
// local leave. Nothing here hard-DELETEs a group row.
//
// LAZY DB ACCESS. The factory touches no handle: `getCoreDb()` is called per operation and the ensure-only
// DDL (lib/migrations/v74-session-groups.js) runs on first use, so constructing the store at boot (route
// registration, route-golden generation) is free and never opens a database.

const crypto = require('crypto');
const {
  createHlc,
  compareHlc,
  mergeGroupRow,
  mergeMemberRow,
  memberKey,
  isGroupLive,
} = require('../session-group-merge');
const { ensureSessionGroups } = require('../migrations/v74-session-groups');
// The store's replication half (the push read + the tombstone sweep), composed below.
const { createSessionGroupStoreReplication } = require('./session-group-store-replication');

const MAX_MEMBERS = 64;

// The two upserts both writers share (a local write and a replayed remote row are the SAME statement —
// "Both write paths go through the merge"). Module-scope so the factory keeps its own-lines budget.
const SQL_GROUP_UPSERT = `
  INSERT INTO session_groups (id, name, name_hlc, pinned, pinned_hlc, deleted, deleted_hlc, created_at, created_by)
  VALUES (@id, @name, @name_hlc, @pinned, @pinned_hlc, @deleted, @deleted_hlc, @created_at, @created_by)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, name_hlc = excluded.name_hlc,
    pinned = excluded.pinned, pinned_hlc = excluded.pinned_hlc,
    deleted = excluded.deleted, deleted_hlc = excluded.deleted_hlc,
    created_at = excluded.created_at, created_by = excluded.created_by
`;
const SQL_MEMBER_UPSERT = `
  INSERT INTO session_group_members (machine, ctm_session_id, group_id, position, hlc)
  VALUES (@machine, @ctm_session_id, @group_id, @position, @hlc)
  ON CONFLICT(machine, ctm_session_id) DO UPDATE SET
    group_id = excluded.group_id, position = excluded.position, hlc = excluded.hlc
`;

function _defaultNewId() {
  return `grp_${crypto.randomBytes(8).toString('hex')}`;
}

/** A stored name is trimmed. The length rule (1..80) is the API's 400; this is the storage echo. */
function _trimName(name) {
  return String(name === undefined || name === null ? '' : name).trim();
}

/**
 * How many members the group currently holds (`MAX_MEMBERS`). Module-scope so the
 * factory keeps its own-lines budget; the caller passes the handle it already ensured.
 */
function _countMembers(handle, groupId) {
  const row = handle.prepare('SELECT COUNT(*) AS n FROM session_group_members WHERE group_id = ?').get(String(groupId));
  return row && Number.isFinite(row.n) ? Number(row.n) : 0;
}

/** The position after the group's last member row (module-scope, same reason as `_countMembers`). */
function _maxPosition(handle, groupId) {
  const row = handle.prepare('SELECT MAX(position) AS p FROM session_group_members WHERE group_id = ?').get(String(groupId));
  return row && Number.isFinite(row.p) ? Number(row.p) + 1 : 0;
}

/** Does this (readonly) handle hold the group tables? Never throws. */
function _hasGroupTables(handle) {
  try {
    handle.prepare('SELECT 1 FROM session_groups LIMIT 0').get();
    handle.prepare('SELECT 1 FROM session_group_members LIMIT 0').get();
    return true;
  } catch (err) {
    if (/no such table/i.test(String(err && err.message))) return false;
    throw err;
  }
}

/**
 * @param {object} deps
 * @param {() => object} deps.getCoreDb the core (domain 'core') handle
 * @param {() => void} [deps.flushWal] WAL flush, run after each commit
 * @param {() => string} [deps.now] wall clock for the informational `created_at` column
 * @param {() => string} [deps.newId] id mint
 * @param {string|(() => string)} [deps.instanceId] THIS replica's absolute instance id; '' is only
 *   acceptable for a caller that always passes an explicit machine
 * @param {() => number} [deps.nowMs] millisecond clock for the HLC (tests inject a fake)
 */
function createSessionGroupStore({
  getCoreDb,
  flushWal = () => {},
  now = () => new Date().toISOString(),
  newId = _defaultNewId,
  instanceId = '',
  nowMs = Date.now,
} = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');

  let _memberIndex = null;
  let _hlc = null;
  let _ensuredHandle = null;

  function localInstanceId() {
    return typeof instanceId === 'function' ? String(instanceId() || '') : String(instanceId || '');
  }

  /**
   * Durability: an HLC that starts at counter 0 with only the wall clock cannot
   * beat a stamp this machine already stored when the clock is behind it (NTP step back, VM restore,
   * a vN migration replaying rows). Observe every stamp already in the two tables before the first
   * local write, so `now()` is always strictly above what this replica has persisted.
   */
  function observeStoredStamps() {
    let handle;
    try {
      handle = db();
    } catch {
      /* expected: the handle is not wired yet; the caller's own db() call fails the write anyway */
      return;
    }
    const readMax = (sql) => {
      try {
        const row = handle.prepare(sql).get();
        return row && row.m ? String(row.m) : '';
      } catch {
        /* expected: a replica mid-migration may not have the column yet; the ensure step owns schema */
        return '';
      }
    };
    const stamps = [
      readMax("SELECT MAX(COALESCE(name_hlc, ''), COALESCE(pinned_hlc, ''), COALESCE(deleted_hlc, '')) AS m FROM session_groups"),
      readMax("SELECT MAX(COALESCE(hlc, '')) AS m FROM session_group_members"),
    ].filter(Boolean);
    for (const stamp of stamps.sort(compareHlc)) _hlc.observe(stamp);
  }

  function hlc() {
    if (!_hlc) {
      _hlc = createHlc({ instanceId: localInstanceId(), nowMs });
      observeStoredStamps();
    }
    return _hlc;
  }

  function db() {
    const handle = getCoreDb();
    if (!handle) throw new Error('session-group-store: core database handle is not available yet');
    // DDL never runs on a readonly handle (read-pool worker); the writable owner creates the table.
    if (_ensuredHandle !== handle && !handle.readonly) {
      ensureSessionGroups(handle);
      _ensuredHandle = handle;
    }
    return handle;
  }

  function _invalidate() {
    _memberIndex = null;
  }

  function _write(fn) {
    const handle = db();
    let out;
    handle.transaction(() => { out = fn(); }).immediate();
    _invalidate();
    try {
      flushWal();
    } catch {
      /* expected: the transaction is already committed; a WAL flush failure is the caller's to log */
    }
    return out;
  }

  // --- reads ---------------------------------------------------------------

  const _allGroups = () => db().prepare('SELECT * FROM session_groups').all();

  const _allMembers = () => db().prepare('SELECT * FROM session_group_members').all();

  const _groupRow = (id) => db().prepare('SELECT * FROM session_groups WHERE id = ?').get(String(id)) || null;

  function _memberRow(machine, ctmSessionId) {
    return db().prepare('SELECT * FROM session_group_members WHERE machine = ? AND ctm_session_id = ?')
      .get(String(machine), String(ctmSessionId)) || null;
  }

  function _membersOf(groupId) {
    return db()
      .prepare('SELECT * FROM session_group_members WHERE group_id = ? ORDER BY position, ctm_session_id')
      .all(String(groupId));
  }

  function _updatedAt(group, memberRows) {
    let max = 0;
    for (const stamp of [group.name_hlc, group.pinned_hlc, group.deleted_hlc, ...memberRows.map((m) => m.hlc)]) {
      const ms = Number(String(stamp || '').split('.')[0]);
      if (Number.isFinite(ms) && ms > max) max = ms;
    }
    return max > 0 ? new Date(max).toISOString() : (group.created_at || '');
  }

  function _toWireGroup(group, memberRows) {
    return {
      id: group.id,
      name: group.name,
      pinned: !!group.pinned,
      createdAt: group.created_at,
      updatedAt: _updatedAt(group, memberRows),
      members: memberRows.map((m) => ({
        machine: m.machine,
        ctmSessionId: m.ctm_session_id,
        position: m.position,
      })),
    };
  }

  function _wireGroup(id) {
    const group = _groupRow(id);
    if (!group) return null;
    return _toWireGroup(group, _membersOf(group.id));
  }

  function _machinesOfGroup(rows) {
    return rows.map((m) => ({ machine: m.machine, ctmSessionId: m.ctm_session_id }));
  }

  /** Every live group, each with its live members, name-sorted then id-sorted for a stable wire. */
  function list() {
    const groups = _allGroups();
    const byGroup = new Map();
    for (const m of _allMembers()) {
      if (!m.group_id) continue;
      const bucket = byGroup.get(m.group_id);
      if (bucket) bucket.push(m);
      else byGroup.set(m.group_id, [m]);
    }
    const out = [];
    for (const g of groups) {
      const rows = (byGroup.get(g.id) || []).slice().sort(
        (a, b) => (a.position - b.position) || (a.ctm_session_id < b.ctm_session_id ? -1 : 1),
      );
      if (!isGroupLive(g, rows)) continue;
      out.push(_toWireGroup(g, rows));
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : (a.id < b.id ? -1 : 1)));
  }

  /**
   * `memberIndex()`: `machine + '\0' + ctmSessionId` -> `{groupId, name, pinned, position}` for
   * every LIVE membership. Cached; invalidated by every write.
   */
  function memberIndex() {
    if (_memberIndex) return _memberIndex;
    if (db().readonly && !_hasGroupTables(db())) return new Map(); // Not cached; the table may appear later
    const rows = _allMembers();
    const byGroup = new Map();
    for (const m of rows) {
      if (!m.group_id) continue;
      const bucket = byGroup.get(m.group_id);
      if (bucket) bucket.push(m);
      else byGroup.set(m.group_id, [m]);
    }
    const groups = new Map(_allGroups().map((g) => [g.id, g]));
    const index = new Map();
    for (const m of rows) {
      if (!m.group_id) continue;
      const group = groups.get(m.group_id);
      if (!group) continue;
      if (!isGroupLive(group, byGroup.get(group.id) || [])) continue;
      index.set(memberKey(m.machine, m.ctm_session_id), {
        groupId: group.id,
        name: group.name,
        pinned: !!group.pinned,
        position: m.position,
      });
    }
    _memberIndex = index;
    return index;
  }

  /** The raw storage rows of this replica — the replication read and the merge tests' input. */
  function rows() {
    return { groups: _allGroups(), members: _allMembers() };
  }

  // The replication half — the push payload read (`rowsFor`) and the
  // anti-entropy tombstone sweep (`purgeTombstones`) — is a sibling module
  // (lib/storage/session-group-store-replication.js), composed here over this factory's own closures.
  const { rowsFor, purgeTombstones } = createSessionGroupStoreReplication(
    { groupRow: _groupRow, membersOf: _membersOf, memberRow: _memberRow, write: _write, db },
  );

  // --- write helpers -------------------------------------------------------

  function _requireMachine(machine) {
    const text = machine === undefined || machine === null ? '' : String(machine);
    const resolved = text || localInstanceId();
    if (!resolved) {
      throw new TypeError('session-group-store: member machine is required (an absolute instance id)');
    }
    return resolved;
  }

  /** Tombstone `groupId` when no member points at it any more. No-op otherwise. */
  function _tombstoneIfEmpty(groupId) {
    if (_countMembers(db(), groupId) > 0) return false;
    const group = _groupRow(groupId);
    if (!group || group.deleted) return false;
    db().prepare('UPDATE session_groups SET deleted = 1, deleted_hlc = ? WHERE id = ?')
      .run(hlc().now(), group.id);
    return true;
  }

  /** The 1..64 bound is a GROUP total, not per request — counted by the shared module helper. */
  const _memberCount = (groupId) => _countMembers(db(), groupId);

  const _nextPosition = (groupId) => _maxPosition(db(), groupId);

  function _upsertMember({ machine, ctmSessionId, groupId, position }) {
    const machineId = _requireMachine(machine);
    const sessionId = String(ctmSessionId);
    const existing = _memberRow(machineId, sessionId);
    const merged = mergeMemberRow(existing, {
      machine: machineId,
      ctm_session_id: sessionId,
      group_id: groupId,
      position,
      hlc: hlc().now(),
    });
    db().prepare(SQL_MEMBER_UPSERT).run(merged);
    return { machine: machineId, ctmSessionId: sessionId, previousGroupId: existing ? existing.group_id : null };
  }

  function _upsertGroupRow(row) {
    db().prepare(SQL_GROUP_UPSERT).run(row);
  }

  // --- writes --------------------------------------------------------------

  /**
   * `create({name, members, pinned})`. Members already in another group are MOVED: the move
   * writes their fresh stamp here, and the group they left is tombstoned when it is left with no members.
   * `pinned` (literal true only) is written in the same row and stamp.
   * @returns {{group: object, movedFrom: string[]}}
   */
  function create({ name, members = [], pinned = false } = {}) {
    return _write(() => {
      const id = newId();
      const stamp = hlc().now();
      _upsertGroupRow({
        id,
        name: _trimName(name),
        name_hlc: stamp,
        pinned: pinned === true ? 1 : 0,
        pinned_hlc: stamp,
        deleted: 0,
        deleted_hlc: stamp,
        created_at: String(now()),
        created_by: localInstanceId(),
      });
      const movedFrom = [];
      let position = 0;
      for (const member of members || []) {
        const wanted = member.position === undefined || member.position === null
          ? position
          : Number(member.position);
        const written = _upsertMember({
          machine: member.machine,
          ctmSessionId: member.ctmSessionId === undefined ? member.ctm_session_id : member.ctmSessionId,
          groupId: id,
          position: Number.isFinite(wanted) ? wanted : position,
        });
        position += 1;
        if (written.previousGroupId && written.previousGroupId !== id) {
          if (!movedFrom.includes(written.previousGroupId)) movedFrom.push(written.previousGroupId);
          _tombstoneIfEmpty(written.previousGroupId);
        }
      }
      // A scratch group created with no members is already empty -> tombstone it in the same write
      // (Keeps the "no live group with zero members" invariant true after EVERY write).
      if (!members || members.length === 0) _tombstoneIfEmpty(id);
      return { group: _wireGroup(id), movedFrom };
    });
  }

  /**
   * `addMember(id, {machine, ctmSessionId, position?})`. `null` only when no such group row exists
   * (the API answers 404); `{error:'group_members_full'}` when the group already holds `MAX_MEMBERS`
   * members and this is a new one (the API answers 400 `group_members_invalid`).
   *
   * A TOMBSTONED group accepts the add, and that is "add wins": the writer's fresh stamp sorts
   * above `deleted_hlc`, so `isGroupLive` reports the group live again — the same outcome a peer's add
   * arriving through `applyRemote()` produces. Refusing here would make the local path weaker than the
   * replicated one for exactly the race this settles (a dissolve that crossed an add).
   */
  function addMember(id, { machine, ctmSessionId, position } = {}) {
    return _write(() => {
      const group = _groupRow(id);
      if (!group) return null;
      // The 1..64 bound (`MAX_MEMBERS`) is the GROUP's, and it is enforced HERE — the API's
      // own bound is per request and the add route always sends one member, so this is the only place the
      // total can be counted. A re-add of a member the group already holds (an idempotent retry, or a
      // replay whose row the merge made local) is not a new member and is always allowed.
      const machineId = _requireMachine(machine);
      const sessionId = String(ctmSessionId);
      const current = _memberRow(machineId, sessionId);
      const alreadyHere = !!(current && current.group_id === group.id);
      if (!alreadyHere && _memberCount(group.id) >= MAX_MEMBERS) return { error: 'group_members_full' };
      const wanted = position === undefined || position === null ? _nextPosition(group.id) : Number(position);
      const written = _upsertMember({
        machine,
        ctmSessionId,
        groupId: group.id,
        position: Number.isFinite(wanted) ? wanted : _nextPosition(group.id),
      });
      const movedFrom = [];
      if (written.previousGroupId && written.previousGroupId !== group.id) {
        movedFrom.push(written.previousGroupId);
        _tombstoneIfEmpty(written.previousGroupId);
      }
      return { group: _wireGroup(group.id), movedFrom };
    });
  }

  /**
   * `removeMember({machine, ctmSessionId})` — the row is KEPT with `group_id = NULL` and a
   * fresh stamp (it is this replica's tombstone against a replayed add); the group is tombstoned when it
   * was the last member. `null` when this replica has no live membership for that pair.
   */
  function removeMember({ machine, ctmSessionId } = {}) {
    return _write(() => {
      const machineId = _requireMachine(machine);
      const sessionId = String(ctmSessionId);
      const existing = _memberRow(machineId, sessionId);
      if (!existing || !existing.group_id) return null;
      const groupId = existing.group_id;
      db().prepare(`
        UPDATE session_group_members SET group_id = NULL, position = 0, hlc = ? WHERE machine = ? AND ctm_session_id = ?
      `).run(hlc().now(), machineId, sessionId);
      return { groupId, deletedGroup: _tombstoneIfEmpty(groupId) };
    });
  }

  /**
   * `dissolve(id)` — the Ungroup path: tombstone the group and clear every membership it holds in
   * the same transaction. `null` when the group does not exist or is already tombstoned.
   */
  function dissolve(id) {
    return _write(() => {
      const group = _groupRow(id);
      if (!group) return null;
      const members = _membersOf(group.id);
      if (!isGroupLive(group, members)) return null;
      const stamp = hlc().now();
      db().prepare('UPDATE session_group_members SET group_id = NULL, position = 0, hlc = ? WHERE group_id = ?')
        .run(stamp, group.id);
      db().prepare('UPDATE session_groups SET deleted = 1, deleted_hlc = ? WHERE id = ?').run(stamp, group.id);
      return { members: _machinesOfGroup(members) };
    });
  }

  /** `rename(id, name)`. `null` when the group is missing or tombstoned. */
  function rename(id, name) {
    return _write(() => {
      const group = _groupRow(id);
      if (!group) return null;
      if (!isGroupLive(group, _membersOf(group.id))) return null;
      db().prepare('UPDATE session_groups SET name = ?, name_hlc = ? WHERE id = ?')
        .run(_trimName(name), hlc().now(), group.id);
      return _wireGroup(group.id);
    });
  }

  /**
   * `setPinned(id, pinned)`. This module stores the bit and its stamp only — moving/refusing a pin
   * another session holds is a later concern, which reads `pinned_hlc` through the same merge.
   */
  function setPinned(id, pinned) {
    return _write(() => {
      const group = _groupRow(id);
      if (!group) return null;
      if (!isGroupLive(group, _membersOf(group.id))) return null;
      db().prepare('UPDATE session_groups SET pinned = ?, pinned_hlc = ? WHERE id = ?')
        .run(pinned ? 1 : 0, hlc().now(), group.id);
      return _wireGroup(group.id);
    });
  }

  /**
   * The `{name?, pinned?}` update: the two writable group registers written by ONE caller in ONE
   * `BEGIN IMMEDIATE` transaction — so a PUT that carries both writes both or neither, and a crash can
   * never leave the rename committed and the pin lost. `null` when the group is missing or tombstoned
   * (the API answers 404); a register the caller did not name is left exactly as it was.
   */
  function update(id, { name, pinned } = {}) {
    return _write(() => {
      const group = _groupRow(id);
      if (!group) return null;
      if (!isGroupLive(group, _membersOf(group.id))) return null;
      if (name !== undefined && name !== null) {
        db().prepare('UPDATE session_groups SET name = ?, name_hlc = ? WHERE id = ?')
          .run(_trimName(name), hlc().now(), group.id);
      }
      if (pinned !== undefined && pinned !== null) {
        db().prepare('UPDATE session_groups SET pinned = ?, pinned_hlc = ? WHERE id = ?')
          .run(pinned ? 1 : 0, hlc().now(), group.id);
      }
      return _wireGroup(group.id);
    });
  }

  /**
   * The entry point (and the merge tests'): fold a peer's rows into this replica through the SAME
   * merge the local writers use, in one transaction. Every incoming stamp is observed into the local
   * clock, so the next local write sorts above everything this replica has seen.
   *
   * ONE BAD ROW IS SKIPPED, NOT FATAL. The frame is one transaction, so an unmergeable row — a
   * version-skewed peer, a hand-made frame, a row whose NOT NULL columns are absent — would otherwise
   * roll back EVERY good row beside it, on every push and every 60 s digest, forever. A row that throws
   * on its own upsert is reported once (console.error) and left out of the changed set; the rows that
   * did merge stay.
   *
   * @returns {{groups: object[], members: object[]}} the rows that actually changed
   */
  function applyRemote({ groups = [], members = [] } = {}) {
    return _write(() => {
      const changedGroups = [];
      const changedMembers = [];
      const skip = (kind, row, error) => {
        // REPORT: one unusable incoming row is skipped; the good rows in the same frame still land, and
        // the sender's next digest re-derives the row this replica is missing.
        console.error(`[session-group-store] skipped an unmergeable ${kind} row:`, (error && error.message) || error, JSON.stringify(row));
      };
      for (const incoming of groups || []) {
        if (!incoming || !incoming.id) continue;
        try {
          hlc().observe(incoming.name_hlc);
          hlc().observe(incoming.pinned_hlc);
          hlc().observe(incoming.deleted_hlc);
          const local = _groupRow(incoming.id);
          const merged = mergeGroupRow(local, incoming);
          if (!local || JSON.stringify(local) !== JSON.stringify(merged)) {
            _upsertGroupRow(merged);
            changedGroups.push(merged);
          }
        } catch (error) {
          skip('group', incoming, error);
        }
      }
      for (const incoming of members || []) {
        if (!incoming || incoming.machine === undefined || incoming.ctm_session_id === undefined) continue;
        try {
          hlc().observe(incoming.hlc);
          const local = _memberRow(incoming.machine, incoming.ctm_session_id);
          const merged = mergeMemberRow(local, incoming);
          if (!local || JSON.stringify(local) !== JSON.stringify(merged)) {
            db().prepare(SQL_MEMBER_UPSERT).run(merged);
            changedMembers.push(merged);
          }
        } catch (error) {
          skip('member', incoming, error);
        }
      }
      return { groups: changedGroups, members: changedMembers };
    });
  }

  return {
    list,
    memberIndex,
    rows,
    rowsFor,
    purgeTombstones,
    create,
    rename,
    setPinned,
    update,
    addMember,
    removeMember,
    dissolve,
    applyRemote,
    MAX_MEMBERS,
  };
}

module.exports = { createSessionGroupStore, MAX_MEMBERS };
