'use strict';

// Widen
// `session_lead_model.source` so it admits `'ctm-default'` — the pin source writes when a fresh
// Claude lead create launched on the owner default. v54 created the table with
// `source TEXT NOT NULL CHECK (source IN ('native-command','ctm-switch'))`; SQLite cannot ALTER a
// CHECK, so an existing table must be REBUILT (rename, recreate with the widened CHECK, copy every
// row and every column, drop) inside ONE transaction. It is the exact v57 (`delegate_pref_mirror` +
// `session_subagent_pick_launch`) shape, one table.
//
// NUMBERING (report): this change was named v66, but the number 66 is already taken in this
// directory by v66-program-peer.js, so this module takes the next free number, 80. The CTM migration
// ladder is frozen at v64 for this release line (packages/shared/release-schema.json `domains.ctm.versions`),
// so this rebuild cannot take a ladder slot at all: `assertMigrationRegistry` refuses a registry key
// with no canonical version, the same reason v62..v79 are ensure-only (see
// lib/migrations/v79-pool-config-registers.js). This module is
// therefore ENSURE-ONLY — its one caller is the boot ensures catalog (db/parts/05-migrate-to.js
// `_bootEnsuresCatalog()`), which runs on the flip-aware core handle after the ladder. Idempotence is
// decided by the SCHEMA, never a version counter: a table whose stored DDL already admits
// `'ctm-default'` is left byte-for-byte alone, so a re-run (a restored snapshot, a partially upgraded
// file, or a database that already took this step) writes nothing.
//
// The recreate text is the table's OWN stored DDL with only the `source` CHECK widened, so no column,
// default, ordinal position or other constraint can drift from what the database already has. v54 is
// untouched: it stays the published record of the schema IT created. The table carries NO index today
// (v54 declares none, and the store adds none), so there is no index to recreate.

const TABLE = 'session_lead_model';
// The exact v54 text of the source CHECK. v54 is frozen, so this literal is stable; a table whose DDL
// does not contain it is refused rather than silently rebuilt with a guessed shape.
const SESSION_LEAD_MODEL_SOURCE_CHECK = "CHECK (source IN ('native-command','ctm-switch'))";
const SESSION_LEAD_MODEL_SOURCE_CHECK_WIDENED = "CHECK (source IN ('native-command','ctm-switch','ctm-default'))";
const STAGING_TABLE = `${TABLE}__pre_ctm_default`;

function _tableSql(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE);
  return row && typeof row.sql === 'string' ? row.sql : null;
}

// Rebuild `session_lead_model` with the widened CHECK. Returns `{ rebuilt }`: true when the table was
// rebuilt this call, false when there was nothing to do (absent table, or a table that already admits
// 'ctm-default'). Throws when the table exists but has no claude/ctm-switch source CHECK to widen —
// that is terminal drift, not something to paper over.
function ensureSessionLeadModelCtmDefaultSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const sql = _tableSql(db);
  if (!sql) return { rebuilt: false };
  if (sql.includes("'ctm-default'")) return { rebuilt: false };
  // A legacy database with no CTM identity authority has no `ctm_sessions` parent for the FK this
  // table declares, so the copy below cannot even be prepared with foreign_keys=ON ("no such table:
  // main.ctm_sessions") and every boot of that database threw. Nothing can be stored in the table in
  // that state, so the widen waits for the boot that creates the parent: the stored DDL still lacks
  // 'ctm-default', so this same ensure rebuilds then.
  const hasParent = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'ctm_sessions'").get();
  if (!hasParent) return { rebuilt: false };
  if (!sql.includes(SESSION_LEAD_MODEL_SOURCE_CHECK)) {
    throw new Error(`session-lead-model-ctm-default: ${TABLE} has no claude/ctm-switch source CHECK to widen`);
  }
  const widened = sql.split(SESSION_LEAD_MODEL_SOURCE_CHECK).join(SESSION_LEAD_MODEL_SOURCE_CHECK_WIDENED);
  const run = db.transaction(() => {
    // ALTER TABLE RENAME keeps the row data; the fresh CREATE below carries the widened CHECK. The
    // INSERT copies by position, which is exactly why the recreate text must be the stored DDL.
    db.exec(`ALTER TABLE ${TABLE} RENAME TO ${STAGING_TABLE}`);
    db.exec(widened);
    db.exec(`INSERT INTO ${TABLE} SELECT * FROM ${STAGING_TABLE}`);
    db.exec(`DROP TABLE ${STAGING_TABLE}`);
  });
  run();
  return { rebuilt: true };
}

module.exports = {
  ensureSessionLeadModelCtmDefaultSchema,
  SESSION_LEAD_MODEL_SOURCE_CHECK,
  SESSION_LEAD_MODEL_SOURCE_CHECK_WIDENED,
};
