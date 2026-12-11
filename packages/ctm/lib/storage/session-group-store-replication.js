'use strict';

// The REPLICATION half of the
// session-group store, split out of lib/storage/session-group-store.js so that factory stays inside its
// own-lines budget (tools/function-size-measure, tools/file-size-lint). Behaviour is unchanged — the two
// methods are the same code, and `createSessionGroupStore` still returns them on the same method bag.
//
// WHY THEY COME OUT TOGETHER. `rowsFor` is the PUSH read (the raw storage rows one just-committed local
// write touched) and `purgeTombstones` is the anti-entropy sweep the 60 s tick drives; both are
// the store's only two callers on the replication side, both are pure functions of the same four
// closures, and neither shares state with the write helpers. Nothing here touches the store's caches:
// `_invalidate()` is the writer's job and `write()` (the injected `_write`) already runs it.
//
// LAZY, LIKE THE STORE IT BELONGS TO. Every dep is a closure over the parent factory's own `db()`
// accessor, so this module opens no database of its own and constructing it at boot stays free.

// The one pure helper this half needs: the (machine, ctm_session_id) key the store already uses to
// de-duplicate a member row (`lib/session-group-merge.js` — the same module the parent factory reads it
// from), so the two spellings of a member key can never drift apart.
const { memberKey } = require('../session-group-merge');

/**
 * Build the store's two replication reads over the parent factory's closures.
 *
 * @param {object} deps
 * @param {(id:string) => object|null} deps.groupRow one `session_groups` row by id, or null (`_groupRow`)
 * @param {(groupId:string) => object[]} deps.membersOf every `session_group_members` row pointing at a
 *   group, position-ordered (`_membersOf`)
 * @param {(machine:string, ctmSessionId:string) => object|null} deps.memberRow one member row by its key,
 *   or null (`_memberRow`)
 * @param {(fn:Function) => any} deps.write run `fn` in ONE `BEGIN IMMEDIATE` transaction and flush the
 *   WAL after the commit (`_write`)
 * @param {() => object} deps.db the ensured core handle (`db`)
 * @returns {{rowsFor:Function, purgeTombstones:Function}}
 */
function createSessionGroupStoreReplication({ groupRow, membersOf, memberRow, write, db } = {}) {
  if (typeof groupRow !== 'function' || typeof membersOf !== 'function' || typeof memberRow !== 'function'
    || typeof write !== 'function' || typeof db !== 'function') {
    throw new TypeError('session-group-store-replication: groupRow, membersOf, memberRow, write and db are required');
  }

  /**
   * The raw storage rows ONE just-committed local write touched — the push
   * payload. `groupIds` contributes each group's own row plus every member row that points at it (so a
   * move and a position change travel with their group); `memberKeys` contributes the named member rows
   * directly, which is what carries a `group_id NULL` tombstone to a peer after a leave.
   *
   * A key that resolves to no row is simply absent: a push is a best-effort hint, and the receiver's
   * merge is idempotent, so a missing row costs one digest round, never correctness.
   *
   * @param {{groupIds?: string[], memberKeys?: Array<{machine:string, ctmSessionId:string}>}} [spec]
   * @returns {{groups: object[], members: object[]}}
   */
  function rowsFor({ groupIds = [], memberKeys = [] } = {}) {
    const groups = [];
    const members = [];
    const seenGroups = new Set();
    const seenMembers = new Set();
    const pushMember = (row) => {
      const key = memberKey(row.machine, row.ctm_session_id);
      if (seenMembers.has(key)) return;
      seenMembers.add(key);
      members.push(row);
    };
    for (const id of groupIds || []) {
      if (!id) continue;
      const group = groupRow(id);
      if (group && !seenGroups.has(group.id)) {
        seenGroups.add(group.id);
        groups.push(group);
      }
      for (const row of membersOf(id)) pushMember(row);
    }
    for (const key of memberKeys || []) {
      if (!key || !key.machine || !key.ctmSessionId) continue;
      const row = memberRow(key.machine, key.ctmSessionId);
      if (row) pushMember(row);
    }
    return { groups, members };
  }

  /**
   * The tombstone purge. A group tombstoned before `beforeMs` and holding NO member row is
   * deleted, and so is every member row that says "not in a group" (`group_id NULL`) that was written
   * before it. The stamp is stored as TEXT, and its first 13 characters ARE the millisecond field
   * (lib/session-group-merge.js#formatHlc), so the cutoff is an integer comparison in SQL and a row
   * whose clock is unreadable (`substr` not numeric -> 0) is never purged.
   *
   * WHY "NO MEMBER ROW" IS PART OF THE GROUP RULE: a group tombstoned long ago but RESURRECTED
   * by a later add ("add wins") is live, and deleting its row would strand the member that revived it.
   * A live resurrection always has a member row pointing at it, so the guard is exactly the rule.
   *
   * @param {{beforeMs: number}} spec
   * @returns {{groups: number, members: number}} rows deleted
   */
  function purgeTombstones({ beforeMs } = {}) {
    const cutoff = Number(beforeMs);
    if (!Number.isFinite(cutoff)) return { groups: 0, members: 0 };
    return write(() => {
      const groups = db().prepare(`
        DELETE FROM session_groups
        WHERE deleted = 1
          AND CAST(substr(COALESCE(deleted_hlc, ''), 1, 13) AS INTEGER) > 0
          AND CAST(substr(COALESCE(deleted_hlc, ''), 1, 13) AS INTEGER) < ?
          AND NOT EXISTS (SELECT 1 FROM session_group_members m WHERE m.group_id = session_groups.id)
      `).run(Math.trunc(cutoff));
      const members = db().prepare(`
        DELETE FROM session_group_members
        WHERE group_id IS NULL
          AND CAST(substr(COALESCE(hlc, ''), 1, 13) AS INTEGER) > 0
          AND CAST(substr(COALESCE(hlc, ''), 1, 13) AS INTEGER) < ?
      `).run(Math.trunc(cutoff));
      return { groups: Number(groups.changes || 0), members: Number(members.changes || 0) };
    });
  }

  return { rowsFor, purgeTombstones };
}

module.exports = { createSessionGroupStoreReplication };
