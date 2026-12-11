'use strict';

// The derived
// `row_box_provenance` table — the coordinator's resolved (table_name, row_key) → box_uuid map.
//
// SHAPE — ENSURE-ONLY, no ladder step (the same choice v102-box-identity.js made). It is a one-time,
// re-runnable resolver run BY HAND on the coordinator (`packages/ctm/bin/row-box-provenance.js`
// `--data-dir …`), never at boot; a fresh `db.initDb()` therefore never carries this table. The DDL
// lives HERE, under `lib/migrations/**` (a DDL-ratchet-sanctioned directory — tools/ddl-outside-runner-lint.js),
// and lib/row-box-provenance.js requires this module and re-runs its ensure before writing, the v63/v102
// pattern: a caller can never touch a column the table does not have.
//
// WHAT IT RECORDS. One derived row per source row (or per origin, for the two per-origin clock tables):
//   table_name          'ctm_sessions' | 'conversation_item_clock' | 'brain_row_clock'
//   row_key             the session id, or the origin instance id for the per-origin tables
//   origin_instance_id  the value the source table's own origin column held (audit trail, never rewritten)
//   box_uuid            the resolved box, '' when rule 3 (unknown) applied
//   rule                'replica_local' | 'pool_box_ids' | 'unknown'
//   resolved_at_ms      the run's coordinator clock
// The PRIMARY KEY (table_name, row_key) makes the resolver re-runnable: a second run with nothing
// changed rewrites the same row except resolved_at_ms.
//
// NEVER an origin column and never any other table: the resolver writes ONLY this table.

// Verbatim (the rule CHECK admits exactly the three named rules).
const ROW_BOX_PROVENANCE_DDL = `CREATE TABLE IF NOT EXISTS row_box_provenance (
  table_name          TEXT NOT NULL,
  row_key             TEXT NOT NULL,
  origin_instance_id  TEXT NOT NULL,
  box_uuid            TEXT NOT NULL,
  rule                TEXT NOT NULL CHECK (rule IN ('replica_local','pool_box_ids','unknown')),
  resolved_at_ms      INTEGER NOT NULL,
  PRIMARY KEY (table_name, row_key)
)`;

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-open) has nothing to add
  }
}

const _ensured = new WeakSet();

/** Create `row_box_provenance` if absent. Idempotent; returns 1 when this call created the table. */
function ensureRowBoxProvenanceTable(db) {
  if (!db || _ensured.has(db)) return 0;
  let created = 0;
  if (!_tableExists(db, 'row_box_provenance')) created = 1;
  try {
    db.exec(ROW_BOX_PROVENANCE_DDL);
  } catch {
    return 0; // expected: a read-only/pre-open handle cannot run DDL — the caller writes nothing
  }
  _ensured.add(db);
  return created;
}

/** The guard as one call, for a boot ensures catalog or a caller's own ensure. Idempotent; never throws. */
function ensureRowBoxProvenanceSchema({ getDb } = {}) {
  const db = typeof getDb === 'function' ? getDb() : null;
  if (!db) return 0;
  return ensureRowBoxProvenanceTable(db);
}

module.exports = {
  ensureRowBoxProvenanceTable,
  ensureRowBoxProvenanceSchema,
  ROW_BOX_PROVENANCE_DDL,
};
