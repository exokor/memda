'use strict';

// Sanctioned DDL module (lint/ddl-outside-runner.config.json): the v2 brain-sync clock.
// Invoked only through brain/schema.js ensureBrainSyncSchemaV2 (createTables() and MIGRATIONS[104]).
// It never requires schema.js (schema.js -> this file is the only edge).

// --- the v2 clock ------
// The v2 clock. v1's brain_row_clock held only (updated_at, origin_instance_id) —
// enough to decide WHO wins, not enough to ADDRESS a change: a peer asks "everything
// from origin X after seq N". v2 adds origin_seq + deleted, so the clock row IS
// the compacted change log (one row per replicated row, latest state only) and a delete
// leaves a tombstone instead of vanishing (pruned only once every member's reported
// vector has passed it). The trigger also maintains brain_local_seq (this node's origin
// counter) and brain_vv (what this node holds, per origin).
//
// Idempotent BY INSPECTION, because createTables() runs it on EVERY boot (fresh and
// existing alike): the column adds are probed, and the triggers are dropped/recreated
// only while the installed SQL is still a v1 body (`brain_local_seq` absent). The
// statements below are shared verbatim by the fresh path (createTables) and migration
// 104, which is what tests-integration/migration-baseline-parity.test.js compares.
const BRAIN_SYNC_V2_COLUMNS = Object.freeze([
  ['origin_seq', 'ALTER TABLE brain_row_clock ADD COLUMN origin_seq INTEGER NOT NULL DEFAULT 0'],
  // No CHECK on `deleted`: a CHECK would have to be spelled identically on both paths
  // (ALTER-added here, CREATE TABLE on a future rebuild) to keep the parity test green,
  // and the only writer is this file's own trigger.
  ['deleted', 'ALTER TABLE brain_row_clock ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0'],
]);

// Host-local tables: never replicated, never taken from a join snapshot. brain_vv
// is the node's own vector; brain_member_vv is the hub's record of what each member last
// reported (empty on a member); brain_sync_conflicts is the conflict ledger.
const BRAIN_SYNC_V2_TABLES = `
    CREATE INDEX IF NOT EXISTS idx_brain_row_clock_origin ON brain_row_clock(origin_instance_id, origin_seq);
    CREATE TABLE IF NOT EXISTS brain_local_identity (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      instance_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS brain_local_seq (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      next_seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS brain_vv (
      origin_instance_id TEXT PRIMARY KEY,
      max_seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS brain_member_vv (
      member_instance_id TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL,
      max_seq INTEGER NOT NULL,
      reported_at TEXT NOT NULL,
      PRIMARY KEY (member_instance_id, origin_instance_id)
    );
    CREATE TABLE IF NOT EXISTS brain_sync_conflicts (
      id INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      -- 'apply_entry_rejected'
      -- joins the ledger when a single entry trips a SQLite constraint and is rolled back on its own,
      -- instead of failing the whole page. Migration 106 widens an existing table (SQLite cannot ALTER
      -- a CHECK); this CREATE is what a fresh brain gets.
      reason TEXT NOT NULL CHECK (reason IN ('lww_lost','memory_identity_conflict','brain_fk_dropped','brain_table_unknown','apply_entry_rejected')),
      table_name TEXT NOT NULL,
      row_id TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL,
      origin_seq INTEGER NOT NULL,
      detail TEXT NOT NULL DEFAULT ''
    );
  `;

// The 12 capture triggers (ai / au / ad per replicated table), replacing v1's 8: same
// names, same WHEN sentinel, same watch columns for _au (a column a migration added is
// never named — ALTER TABLE DROP COLUMN dies while a trigger names it), plus the body
// that stamps the clock, bumps the sequence and maintains the vector. (migration
// 105) removed the v1 outbox INSERT the ai/au bodies used to append.
//
// A trigger must never make a user write fail. The self-initialising `INSERT ... VALUES
// (1, 1) ON CONFLICT DO UPDATE SET next_seq = next_seq + 1` and the COALESCE to '' make
// every body legal even on a brain whose brain_local_identity row does not exist yet
// ('' keeps meaning "this host" — the v1 convention — until migration 104's boot write
// lands).
// The columns whose change is a replication event (the _au WATCH list). Also the columns the
// Digest compares: unwatched columns (read stamps, local classifier output) legitimately
// differ between machines and never replicate after the insert.
const BRAIN_SYNC_WATCH_COLUMNS = Object.freeze({
  memories: Object.freeze(['content', 'content_raw', 'subject', 'metadata', 'importance', 'archived_at']),
  knowledge: Object.freeze(['category', 'subject', 'predicate', 'object', 'confidence', 'source_memory_ids', 'status', 'superseded_by', 'valid_from', 'valid_to', 'last_confirmed', 'times_confirmed']),
  entities: Object.freeze(['canonical_name', 'entity_type', 'aliases', 'properties', 'updated_at']),
  people: Object.freeze(['name', 'aliases', 'identities', 'relationship', 'trust_level', 'trust_reason', 'interaction_freq', 'last_interaction', 'notes']),
});

// The host-local memory sources and the WHEN-clause fragment the `memories`
// capture triggers append. The literal list is built from the constant (single-quoted, an embedded
// quote doubled) so the source is spelled in exactly one place. `HOST_LOCAL_EXCLUSION` also serves
// as the probe text in applyBrainSyncSchemaV3: a trigger body that lacks it predates the exclusion.
const { HOST_LOCAL_MEMORY_SOURCES } = require('./brain-sync-store');
const HOST_LOCAL_EXCLUSION = `source NOT IN (${HOST_LOCAL_MEMORY_SOURCES
  .map((source) => `'${String(source).replace(/'/g, "''")}'`).join(', ')})`;

function buildBrainSyncV2Triggers() {
  const skipWhen = "NOT EXISTS (SELECT 1 FROM pragma_table_list WHERE name = 'brain_sync_applying')";
  const watchColumns = BRAIN_SYNC_WATCH_COLUMNS;
  let sql = '';
  for (const table of Object.keys(watchColumns)) {
    const watch = watchColumns[table].map((column) => `"${column}"`).join(', ');
    // Host-local rows are never captured. For `memories` only, the WHEN clause additionally
    // excludes rows whose source is host-local — `ai`/`au` test NEW, `ad` tests OLD (a delete has
    // no NEW row). The literal list is single-quoted from the constant; `''` doubles an embedded
    // quote. The other three tables are byte-identical to before.
    const hostLocal = (expr) => table === 'memories' ? ` AND ${expr}.${HOST_LOCAL_EXCLUSION}` : '';
    const body = (row, deleted) => `
      INSERT INTO brain_local_seq (id, next_seq) VALUES (1, 1)
      ON CONFLICT(id) DO UPDATE SET next_seq = next_seq + 1;
      INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
      VALUES ('${table}', ${row}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
              COALESCE((SELECT instance_id FROM brain_local_identity WHERE id = 1), ''),
              (SELECT next_seq FROM brain_local_seq WHERE id = 1), ${deleted})
      ON CONFLICT(table_name, row_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        origin_instance_id = excluded.origin_instance_id,
        origin_seq = excluded.origin_seq,
        deleted = excluded.deleted;
      INSERT INTO brain_vv (origin_instance_id, max_seq)
      VALUES (COALESCE((SELECT instance_id FROM brain_local_identity WHERE id = 1), ''),
              (SELECT next_seq FROM brain_local_seq WHERE id = 1))
      ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq);`;
    // (migration 105): the ai/au bodies stamp only the clock/seq/vv — the v1 outbox
    // INSERT they used to append is gone, and so is the table it wrote to.
    const live = body('new.id', '0');
    sql += `
      DROP TRIGGER IF EXISTS brain_outbox_${table}_ai;
      CREATE TRIGGER IF NOT EXISTS brain_outbox_${table}_ai AFTER INSERT ON ${table}
      WHEN ${skipWhen}${hostLocal('NEW')}
      BEGIN${live}
      END;
      DROP TRIGGER IF EXISTS brain_outbox_${table}_au;
      CREATE TRIGGER IF NOT EXISTS brain_outbox_${table}_au AFTER UPDATE OF ${watch} ON ${table}
      WHEN ${skipWhen}${hostLocal('NEW')}
      BEGIN${live}
      END;
      DROP TRIGGER IF EXISTS brain_outbox_${table}_ad;
      CREATE TRIGGER IF NOT EXISTS brain_outbox_${table}_ad AFTER DELETE ON ${table}
      WHEN ${skipWhen}${hostLocal('OLD')}
      BEGIN${body('old.id', '1')}
      END;
    `;
  }
  return sql;
}

const BRAIN_SYNC_V2_TRIGGERS = buildBrainSyncV2Triggers();
// The one string a v1 trigger body does NOT contain — the installed-SQL probe below.
const BRAIN_SYNC_V2_MARKER = 'brain_local_seq';

// What the installed schema already has: the brain_row_clock columns and the capture
// trigger bodies. Asked through better-sqlite3's own APIs (pragma(), sqlite_master) —
// the same probe brain.js's `_columnExists` makes.
//
// The fallback matters: tests/brain-schema-module.test.js drives createTables() with a
// recording stub that implements only exec()/prepare(), so the probe throws there instead
// of answering, and "the v1 shape is installed" (columns missing, no triggers) is the
// right answer — the module then executes the fresh-install statements, each of which is
// IF NOT EXISTS / DROP IF EXISTS, and the DDL it records is the DDL a fresh install gets.
function _readBrainSyncInstalledSchema(d) {
  try {
    const columns = new Set((d.pragma('table_info(brain_row_clock)') || []).map((row) => row.name));
    const triggers = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'brain_outbox_%'")
      .all().map((row) => String(row.sql || '')).join('\n');
    const conflicts = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'brain_sync_conflicts'").get();
    return { columns, triggers, conflictsSql: conflicts ? String(conflicts.sql || '') : null };
  } catch {
    return { columns: null, triggers: '', conflictsSql: null }; // HANDLE: a handle that cannot answer queries — treat as an un-upgraded schema
  }
}

// The v2 half of migration 104's body (schema.js ensureBrainSyncSchemaV2 runs the v1 DDL
// first, then this). createTables() runs it on every boot, so it must be a no-op on a
// database that already has the columns and the v2 triggers.
function applyBrainSyncSchemaV2(d) {
  const installed = _readBrainSyncInstalledSchema(d);
  for (const [column, sql] of BRAIN_SYNC_V2_COLUMNS) {
    if (!installed.columns || !installed.columns.has(column)) d.exec(sql);
  }
  d.exec(BRAIN_SYNC_V2_TABLES);
  if (!installed.triggers.includes(BRAIN_SYNC_V2_MARKER)) d.exec(BRAIN_SYNC_V2_TRIGGERS);
}

// --- (migration 105): retire the v1 outbox transport -------------------------
// v1's outbox was the delivery mechanism until version-vector feed replaced it;
// nothing drained it any more, and it was the only reason every brain write carried a
// second INSERT. Migration 105 deletes it
// completely: the three tables and the outbox INSERT the ai/au capture bodies used to
// append. v2 behaviour (clock/seq/vv) is untouched — the ai/au bodies are otherwise
// byte-identical.
//
// The one statement a v1/pre-105 trigger body has and the v2 body does not — the probe below.
const BRAIN_SYNC_OUTBOX_INSERT = 'INSERT INTO brain_outbox';
// DROP order matters only for readability; IF EXISTS makes a re-run (and a fresh install,
// where none of the three ever existed) a no-op.
const BRAIN_SYNC_V1_DROP_SQL = `
    DROP TABLE IF EXISTS brain_outbox;
    DROP TABLE IF EXISTS brain_sync_hwm;
    DROP TABLE IF EXISTS brain_sync_applied;
  `;

// Migration 105's body. createTables() runs it on every boot, so it must be a no-op on a
// database that already has outbox-free triggers and no v1 tables.
function applyBrainSyncSchemaV3(d) {
  // Recreate all 12 triggers while the installed SQL still carries the outbox INSERT (pre-105),
  // OR while the memories INSERT trigger lacks the host-local exclusion (the v2
  // body is installed, only the WHEN clause is stale). DROP TRIGGER IF EXISTS + CREATE makes the
  // exec an idempotent full rebuild, and the probe is by inspection, so a second call is a no-op
  // (schema-diff-equal). Dropping the v1 tables first would leave a body that references a missing
  // table (legal in SQLite until it fires, but a landmine), so the recreate comes first.
  // One probe answers all three checks (the installed trigger SQL includes brain_outbox_memories_ai);
  // a handle that cannot answer (columns === null) gets only the unconditional, idempotent steps.
  const installed = _readBrainSyncInstalledSchema(d);
  const hostLocalExclusionMissing = installed.columns !== null && !installed.triggers.includes(HOST_LOCAL_EXCLUSION);
  if (installed.triggers.includes(BRAIN_SYNC_OUTBOX_INSERT) || hostLocalExclusionMissing) d.exec(BRAIN_SYNC_V2_TRIGGERS);
  d.exec(BRAIN_SYNC_V1_DROP_SQL);
  if (installed.conflictsSql) widenBrainSyncConflictsReason(d, installed.conflictsSql);
}

// The apply's per-entry
// savepoint records `apply_entry_rejected`, so an EXISTING brain_sync_conflicts table (created
// before the CHECK in BRAIN_SYNC_V2_TABLES admitted it) is rebuilt from its own stored DDL with
// only that CHECK widened. Runs every boot from applyBrainSyncSchemaV3 (createTables()), so it is
// idempotent by inspection: absent table or already-widened DDL -> 0 and no DDL; a DDL with no
// reason CHECK list throws. SQLite cannot ALTER a CHECK — rename, recreate, copy, drop, re-index.
const CONFLICT_REASON_ADDED = "'apply_entry_rejected'";
function widenBrainSyncConflictsReason(d, installedSql = _readBrainSyncInstalledSchema(d).conflictsSql) {
  const row = { sql: installedSql };
  if (typeof row.sql !== 'string' || !row.sql || row.sql.includes(CONFLICT_REASON_ADDED)) return 0;
  const check = row.sql.match(/reason\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*reason\s+IN\s*\(([^)]*)\)\s*\)/i);
  if (!check) throw new Error('brain_sync_conflicts.reason has no CHECK list to widen');
  const reasons = check[1].split(',').map((value) => value.trim()).filter(Boolean);
  const widened = row.sql.replace(check[0], `reason TEXT NOT NULL CHECK (reason IN (${[...reasons, CONFLICT_REASON_ADDED].join(',')}))`);
  // A rename moves the table's indexes with it, so they are captured first and recreated only
  // after the staging table (which still holds them under their own names) is dropped.
  const indexes = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'brain_sync_conflicts' AND sql IS NOT NULL")
    .all().map((index) => index.sql);
  d.transaction(() => {
    d.exec('ALTER TABLE brain_sync_conflicts RENAME TO brain_sync_conflicts__narrow');
    d.exec(widened);
    d.exec('INSERT INTO brain_sync_conflicts SELECT * FROM brain_sync_conflicts__narrow');
    d.exec('DROP TABLE brain_sync_conflicts__narrow');
    for (const sql of indexes) d.exec(sql);
  })();
  return 1;
}

module.exports = {
  applyBrainSyncSchemaV2,
  applyBrainSyncSchemaV3,
  widenBrainSyncConflictsReason,
  BRAIN_SYNC_V2_TRIGGERS,
  BRAIN_SYNC_V2_MARKER,
  BRAIN_SYNC_WATCH_COLUMNS,
};
