'use strict';

// The
// READ-ONLY row reader the note-maintenance job groups into sets (memory/note-sets.js).
//
// Raw `FROM knowledge` SQL lives HERE because it may live only under `packages/agent/brain/` (see
// tests/knowledge-read-bounds.test.js); `packages/agent/memory/` reads these functions and owns the set rule
// and every decision. Nothing here opens, initializes or migrates a database (factory over `getDb`,
// the brain/agent-memory-audit.js pattern), and nothing here writes.
//
// THE MACHINE RULE, applied once, here, so every row the job sees is one THIS machine may both prove
// and recall (brain/knowledge-search.js:164-173/191-215):
//   * a file note (`extraction_method = 'memory-file'`) can only be PROVEN on the machine whose
//     native ingest wrote it — the runtime proof (brain/agent-memory-native.js:449-531) needs the raw
//     file on local disk and answers `binding_path_unproven` for a row replicated from another
//     machine — and RECALL excludes the same rows inside SQL (`ORIGIN_IS_FOREIGN_SQL`). So a row
//     whose clock entry names another machine's `brain_local_identity.instance_id` is not returned.
//   * the predicate excludes only what is KNOWN foreign: no clock row, or a clock row with the v1
//     empty-origin convention, is kept — the same bytes the recall legs already bind.

const FILE_METHOD = 'memory-file';
const CANONICAL_METHOD = 'agent-memory';
const WRITING_TYPE = 'writing';
const WRITING_ORIGIN_STATED = 'stated';
const NATIVE_OVERRIDE_KEY = 'native_override';
const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 20000;

// The same "known foreign" predicate the recall legs bind (brain/knowledge-search.js:164-165).
const ORIGIN_IS_FOREIGN = "c.origin_instance_id <> ''"
  + " AND c.origin_instance_id <> (SELECT instance_id FROM brain_local_identity WHERE id = 1)";

function _tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false; // HANDLE: a handle that cannot answer has no ledger, so nothing is excluded
  }
}

function _json(raw) {
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  try {
    const parsed = JSON.parse(String(raw ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: an unparsable metadata blob carries no facts, so the row is skipped
  }
}

function _str(value) {
  return typeof value === 'string' && value ? value : null;
}

function _clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

// The marks the store itself treats as "do not rewrite": a canonical note with origin `stated` (the
// store refuses with `stated_rule_immutable`, brain/agent-memory-writing.js:434) and a native row the
// owner explicitly overrode (brain/agent-memory-native.js:58). A note carrying either is never
// superseded by maintenance; it may still be a survivor.
function isProtectedRow(meta, method) {
  if (!meta || typeof meta !== 'object') return false;
  if (method === CANONICAL_METHOD) {
    const am = meta.agent_memory && typeof meta.agent_memory === 'object' && !Array.isArray(meta.agent_memory)
      ? meta.agent_memory : null;
    return Boolean(am && am.origin === WRITING_ORIGIN_STATED);
  }
  if (method === FILE_METHOD) {
    const override = meta[NATIVE_OVERRIDE_KEY];
    return Boolean(override && typeof override === 'object' && !Array.isArray(override));
  }
  return false;
}

function rowView(row) {
  const meta = _json(row.metadata_json);
  if (!meta) return null; // an unreadable row is not a note, so it is never grouped
  const method = meta.agent_memory && typeof meta.agent_memory === 'object' && !Array.isArray(meta.agent_memory)
    ? CANONICAL_METHOD
    : (row.extraction_method === CANONICAL_METHOD ? CANONICAL_METHOD : FILE_METHOD);
  const am = method === CANONICAL_METHOD ? meta.agent_memory : null;
  const scope = am && am.scope && typeof am.scope === 'object' && !Array.isArray(am.scope) ? am.scope : null;
  return {
    id: String(row.id),
    rowid: Number(row.rowid),
    status: _str(row.status),
    method,
    writing: Boolean(am && am.type === WRITING_TYPE),
    created: _str(row.first_seen) || _str(row.last_confirmed) || null,
    revision: method === CANONICAL_METHOD ? _str(am && am.revision) : _str(meta.source_revision),
    text: method === CANONICAL_METHOD
      ? (_str(am && am.summary) || _str(row.object) || '')
      : (_str(meta.body) || _str(row.object) || ''),
    source: _str(meta.source),
    source_project: _str(meta.source_project) || _str(meta.project),
    origin: _str(row.origin_instance_id),
    scope_kind: _str(scope && scope.kind),
    scope_id: _str(scope && scope.id),
    protected: isProtectedRow(meta, method),
  };
}

/**
 * Every ACTIVE note row (file or canonical) this machine may maintain, oldest first.
 *
 * @param {object} db a brain handle
 * @param {{limit?:number}} [options]
 * @returns {Array<object>} views from `rowView`
 */
function listActiveNoteRows(db, { limit = DEFAULT_LIMIT } = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const hasLedger = _tableExists(db, 'brain_row_clock') && _tableExists(db, 'brain_local_identity');
  const originSql = hasLedger
    ? " AND NOT EXISTS (SELECT 1 FROM brain_row_clock c WHERE c.table_name = 'knowledge'"
      + ' AND c.row_id = k.id AND ' + ORIGIN_IS_FOREIGN + ')'
    : '';
  let rows;
  try {
    rows = db.prepare(
      `SELECT k.id AS id, k.rowid AS rowid, k.object AS object, k.first_seen AS first_seen,
              k.last_confirmed AS last_confirmed, k.extraction_method AS extraction_method,
              k.metadata_json AS metadata_json, k.status AS status,
              (SELECT c2.origin_instance_id FROM brain_row_clock c2
                WHERE c2.table_name = 'knowledge' AND c2.row_id = k.id) AS origin_instance_id
         FROM knowledge k
        WHERE k.status = 'active'
          AND k.extraction_method IN ('${FILE_METHOD}', '${CANONICAL_METHOD}')
          AND json_valid(k.metadata_json)${originSql}
        ORDER BY k.rowid ASC LIMIT ?`,
    ).all(_clampLimit(limit));
  } catch {
    return []; // expected: a pre-migration fixture without the knowledge table has nothing to maintain
  }
  const out = [];
  for (const row of rows) {
    const view = rowView(row);
    if (view) out.push(view);
  }
  return out;
}

/**
 * One row by id, shaped exactly like `listActiveNoteRows` (any status: the supersede guard must see a
 * row maintenance already marked `superseded`).
 *
 * @returns {object|null} null when the row is absent or unreadable
 */
function getNoteRow(db, id) {
  if (!db || typeof db.prepare !== 'function' || typeof id !== 'string' || !id) return null;
  let row;
  try {
    row = db.prepare(
      `SELECT k.id AS id, k.rowid AS rowid, k.object AS object, k.first_seen AS first_seen,
              k.last_confirmed AS last_confirmed, k.extraction_method AS extraction_method,
              k.metadata_json AS metadata_json, k.status AS status,
              (SELECT c2.origin_instance_id FROM brain_row_clock c2
                WHERE c2.table_name = 'knowledge' AND c2.row_id = k.id) AS origin_instance_id
         FROM knowledge k WHERE k.id = ?`,
    ).get(id);
  } catch {
    return null; // expected: a fixture without the knowledge table has no such row
  }
  return row ? rowView(row) : null;
}

/**
 * The set key of the rows one recall can return TOGETHER — the grouping the maintenance job merges
 * inside, and the guard a supersede is refused across (memory/note-sets.js owns the rule; this is its
 * one SQL-adjacent half: which identity fields the grouping reads).
 *
 * file notes      -> the caller's (source, source_project) binding, per origin machine
 *                    (brain/knowledge-search.js:239-262 `_rowNativeEligible`, :291-305 `_nativeFilterSql`).
 * canonical notes -> the exact scope (kind + id) `_successorOf` requires
 *                    (brain/agent-memory.js:857-868).
 *
 * @returns {string|null} null for a row no caller can be given (no binding / no scope)
 */
function setKeyOf(view) {
  if (!view) return null;
  if (view.writing) return null; // `writing` notes belong to the writing-rules job
  if (view.method === CANONICAL_METHOD) {
    return view.scope_kind && view.scope_id ? `canonical:${view.scope_kind}:${view.scope_id}` : null;
  }
  const source = view.source || 'claude-memory'; // a legacy Claude row carries no namespace
  if (!view.source_project) return null; // no binding: no caller can be given this row
  return `file:${view.origin || ''}:${source}:${view.source_project}`;
}

/**
 * The SAME-SET GUARD one supersede is refused across. ONE definition, run on BOTH sides of the
 * owner seam: the caller (memory/note-sets.js) pre-checks with it to refuse before an IPC round trip,
 * and the owner operation (loops/brain-custom-writes.js `noteMaintenanceSupersede`) runs it again on
 * the rows AS THEY ARE AT WRITE TIME, on the process that actually owns the write.
 *
 * @param {object} db a brain handle (the caller's read handle, or the owner's own write handle)
 * @param {string} oldId the note that would be superseded
 * @param {string} newId the survivor (an existing note)
 * @returns {{ok:boolean, reason:string|null, key?:string}}
 */
function maintenanceGuard(db, oldId, newId) {
  if (typeof oldId !== 'string' || typeof newId !== 'string' || !oldId || !newId) {
    return { ok: false, reason: 'invalid_ids' };
  }
  if (oldId === newId) return { ok: false, reason: 'same_row' };
  const oldRow = getNoteRow(db, oldId);
  const newRow = getNoteRow(db, newId);
  const oldKey = oldRow ? setKeyOf(oldRow) : null;
  const newKey = newRow ? setKeyOf(newRow) : null;
  if (!oldKey || !newKey) return { ok: false, reason: 'not_maintainable' };
  if (oldKey !== newKey) return { ok: false, reason: 'cross_set' };
  // The rows as they are AT WRITE TIME: a note the owner protected is never superseded, a note that
  // is no longer active is not superseded a second time, and the survivor must still be served
  // (pointing a note at a row recall no longer returns would hide both).
  if (oldRow.protected) return { ok: false, reason: 'protected' };
  if (oldRow.status !== 'active') return { ok: false, reason: 'not_active' };
  if (newRow.status !== 'active') return { ok: false, reason: 'survivor_not_active' };
  return { ok: true, reason: null, key: oldKey };
}

module.exports = {
  FILE_METHOD,
  CANONICAL_METHOD,
  WRITING_TYPE,
  DEFAULT_LIMIT,
  ORIGIN_IS_FOREIGN,
  listActiveNoteRows,
  getNoteRow,
  rowView,
  setKeyOf,
  isProtectedRow,
  maintenanceGuard,
};
