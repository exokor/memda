'use strict';

// The SET RULE — which notes one recall can return together — and the same-set guard maintenance writes
// through. The SQL and the row shaping live in brain/note-set-rows.js (raw reads of the knowledge
// table may live only under `packages/agent/brain/`, `packages/agent/bin/` or `packages/agent/utils/`, per
// tests/knowledge-read-bounds.test.js); this module owns the decision.
//
// THE RULE, derived from the recall predicate itself:
//   * FILE notes (`extraction_method = 'memory-file'`) — one set per (origin machine, source,
//     source_project). Recall hands a file note to a caller bound to the same (source, source_project)
//     binding and refuses a row KNOWN to be foreign: brain/knowledge-search.js:239-262
//     (`_rowNativeEligible`, the JS twin) and :291-305 (`_nativeFilterSql`, the SQL branch — the
//     caller's source namespace / exact project path, pre-LIMIT), with the foreign-origin predicate
//     at :164-173. brain/note-set-rows.js applies that predicate on the read side.
//   * CANONICAL notes (`extraction_method = 'agent-memory'`) — one set per exact scope (kind + id),
//     the equality brain/agent-memory.js:857-868 (`_successorOf`) requires of a successor.
//   * `writing` notes are excluded (the daily writing-rules job maintains them).
//
// TWO NOTES IN DIFFERENT SETS ARE NEVER MERGED, EVEN WITH IDENTICAL TEXT: each caller needs its own
// copy, and a supersede across sets is refused. The two texts may be byte-identical and still
// belong to two callers — see the assertion in tests/note-dedupe.test.js.

const brain = require('../brain');
const { brainWrite } = require('../loops/brain-write');
const {
  listActiveNoteRows, getNoteRow, setKeyOf, maintenanceGuard, FILE_METHOD, CANONICAL_METHOD, WRITING_TYPE,
} = require('../brain/note-set-rows');

/**
 * The sets of notes ONE recall can return together.
 *
 * @param {object} [db] a brain handle; defaults to the brain's own (never opened here)
 * @param {{limit?:number, rows?:Array<object>}} [options] `rows` is the test seam
 * @returns {Array<{kind:'file'|'canonical', key:string, notes:Array<{id:string, text:string,
 *   created:string|null, protected:boolean}>}>}
 */
function noteSets(db = null, { limit, rows = null } = {}) {
  const handle = db || brain.getDb();
  const source = Array.isArray(rows) ? rows : listActiveNoteRows(handle, { limit });
  const byKey = new Map();
  for (const row of source) {
    const key = setKeyOf(row);
    if (!key) continue; // no binding / no scope / a writing rule: no caller can be given this row
    if (!byKey.has(key)) {
      byKey.set(key, { kind: key.startsWith('canonical:') ? 'canonical' : 'file', key, rows: [] });
    }
    byKey.get(key).rows.push(row);
  }
  const sets = [];
  for (const set of byKey.values()) {
    set.rows.sort(_oldestFirst);
    sets.push({
      kind: set.kind,
      key: set.key,
      notes: set.rows.map((row) => ({
        id: String(row.id), text: String(row.text ?? ''), created: row.created ?? null, protected: row.protected === true,
      })),
    });
  }
  sets.sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
  return sets;
}

// Oldest first, ties broken by rowid so two notes written in the same millisecond keep a stable order
// ("the OLDEST note survives" must be deterministic).
function _oldestFirst(a, b) {
  const left = a.created || '';
  const right = b.created || '';
  if (left !== right) return left < right ? -1 : 1;
  return Number(a.rowid || 0) - Number(b.rowid || 0);
}

/** The set key of one stored row, for the same-set guard (null when no caller can be given it). */
function setKeyOfId(db, id) {
  const row = getNoteRow(db, id);
  return row ? setKeyOf(row) : null;
}

/**
 * The guarded status write. The operation the maintenance job reaches the write owner
 * through; it REFUSES when the two rows are not in the same set, and it is the only write
 * this package performs. `supersedeKnowledge(oldId, newId)` (brain.js:3616) marks `oldId`
 * `superseded` and points it at `newId`; it never touches either note's text.
 *
 * The check here is the caller-side pre-check (one read of the read-only handle, so an obviously
 * cross-set call never costs an IPC round trip). It is NOT the authority: the write goes through the
 * NARROW owner operation `noteMaintenanceSupersede`, which runs `maintenanceGuard` AGAIN on the
 * owner's own connection, on the rows as they are AT WRITE TIME (loops/brain-custom-writes.js). The
 * generic `supersedeKnowledge` is deliberately NOT whitelisted for callers — a supersede that skips
 * the set rule has to go through this one op.
 *
 * ASYNC, and awaited by its caller, because the seam is: `brainWrite` (loops/brain-write.js) is an
 * async function that routes to the brain owner (`workers/brain-owner-worker.js:291-306`) when this
 * process does not hold the brain read-write. A dropped promise here would report `ok: true` for a
 * write the owner refused.
 *
 * @param {{db?:object, brainWriteFn?:Function}} deps
 * @param {string} oldId the note that is superseded
 * @param {string} newId the survivor (an existing note)
 * @returns {Promise<{ok:boolean, reason:string|null, key?:string}>}
 */
async function maintenanceSupersede(oldId, newId, { db = null, brainWriteFn = null } = {}) {
  const handle = db || brain.getDb();
  const guard = maintenanceGuard(handle, oldId, newId);
  if (!guard.ok) return guard;
  const write = typeof brainWriteFn === 'function' ? brainWriteFn : brainWrite;
  await write('noteMaintenanceSupersede', { oldId, newId });
  return { ok: true, reason: null, key: guard.key };
}

module.exports = {
  noteSets,
  maintenanceSupersede,
  setKeyOf,
  setKeyOfId,
  FILE_METHOD,
  CANONICAL_METHOD,
  WRITING_TYPE,
};
