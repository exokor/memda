'use strict';

// The `connections` record's FIFTH kind — `github`.
//
// The record was introduced by migration 93 with four kinds. SQLite cannot ALTER a CHECK
// constraint, so an EXISTING four-kind `connections` table has to be REBUILT; this module owns
// that rebuild as migration 109. The FRESH-install text lives in the two places that already
// carry it — brain/schema.js's ensureConnectionTables (the runner baseline, which is what a
// brand-new database executes) and migrations.js's ensureConnectionSchema (migration 93, which
// a database still walking the ladder executes) — and both already name github there.
//
// The rebuild is the verified shape: rename the OLD table AWAY, create the new
// table under its FINAL name, copy every row, drop the old table. Creating a replacement under
// a temporary name and renaming it INTO place is not equivalent: SQLite quotes the name of a
// renamed table in sqlite_master (`CREATE TABLE "connections"`), and
// tests-integration/migration-baseline-parity.test.js compares whitespace-normalized
// sqlite_master text — the two forms differ.
//
// Idempotent by INSPECTION of the live CHECK vocabulary, never by the version counter: the
// ladder may re-run a step (ensureSchema's invariant repair), and a database created by the
// widened create-schema already carries `'github'`, so the probe finds nothing to do. The
// rebuild runs inside ONE transaction, so a crash cannot leave the record absent.

const TABLE = 'connections';
// The staging name the rebuild renames the OLD table to before dropping it. Never present at
// rest: a failed rebuild rolls back to the original table.
const LEGACY_TABLE = 'connections_github_old';
// The seven columns, in the order the CREATE and the copy statement name them.
const COLUMNS = Object.freeze([
  'kind', 'state', 'last_ok_at_ms', 'last_error', 'last_error_at_ms', 'detail_json', 'updated_at_ms',
]);
const LEGACY_KINDS = Object.freeze(['slack', 'gmail', 'calendar', 'mcp_gateway']);
const KINDS = Object.freeze([...LEGACY_KINDS, 'github']);

// The `kind` CHECK the widened table carries. `unknown` stays a READ state (a kind with no row
// reads as 'unknown'); the store never writes it.
const GITHUB_CONNECTIONS_DDL = `
    CREATE TABLE IF NOT EXISTS connections (
      kind TEXT PRIMARY KEY CHECK (kind IN ('slack','gmail','calendar','mcp_gateway','github')),
      state TEXT NOT NULL CHECK (state IN ('ok','degraded','reconnect_required','disabled','unknown')),
      last_ok_at_ms INTEGER,
      last_error TEXT,
      last_error_at_ms INTEGER,
      detail_json TEXT NOT NULL DEFAULT '{}',
      updated_at_ms INTEGER NOT NULL
    )
  `;

/** The live `kind IN (...)` vocabulary of a stored CREATE TABLE statement, or null. */
function kindVocabulary(sql) {
  const match = /kind\s+TEXT\s+PRIMARY\s+KEY\s+CHECK\s*\(\s*kind\s+IN\s*\(([^)]*)\)/i.exec(String(sql));
  if (!match) return null;
  return match[1].split(',').map((part) => part.trim().replace(/^'|'$/g, '')).filter((part) => part !== '');
}

/**
 * Objects hanging off `connections` that the rebuild must not silently lose. Captured BEFORE
 * the rename: ALTER TABLE RENAME rewrites their stored text to name the staging table, so the
 * pre-rename SQL is the one that is valid for the new table. None exists at this base (the
 * table is one CREATE TABLE plus its implicit PK autoindex, which sqlite_master stores with a
 * NULL `sql`); if a later build adds one, it survives rather than disappearing.
 */
function dependentObjects(db) {
  return db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type, name"
  ).all(TABLE);
}

/**
 * Migration 109: widen `connections.kind` to admit github.
 *
 * @returns {0|1} 1 when the table was (re)built, 0 when it already carried the five-kind
 *                vocabulary and nothing was written.
 */
function ensureGithubConnectionSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('github connection schema requires a SQLite database handle');
  }
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE);
  if (!row || typeof row.sql !== 'string') {
    // No `connections` at all: create it under its final name and stop.
    db.exec(GITHUB_CONNECTIONS_DDL);
    return 1;
  }
  const vocabulary = kindVocabulary(row.sql);
  if (vocabulary && vocabulary.includes('github')) return 0;
  const isLegacyFour = vocabulary && vocabulary.length === LEGACY_KINDS.length
    && LEGACY_KINDS.every((kind) => vocabulary.includes(kind));
  if (!isLegacyFour) {
    // An unrecognized vocabulary is a blocker, not something to guess at: rebuilding would
    // silently drop whatever kinds that database actually uses.
    throw new Error('migration 109: connections.kind has an unrecognized CHECK vocabulary');
  }
  const dependents = dependentObjects(db);
  db.transaction(() => {
    db.exec(`ALTER TABLE ${TABLE} RENAME TO ${LEGACY_TABLE}`);
    db.exec(GITHUB_CONNECTIONS_DDL);
    db.exec(`INSERT INTO ${TABLE} (${COLUMNS.join(', ')}) SELECT ${COLUMNS.join(', ')} FROM ${LEGACY_TABLE}`);
    db.exec(`DROP TABLE ${LEGACY_TABLE}`);
    for (const dependent of dependents) db.exec(dependent.sql);
  })();
  return 1;
}

// The ladder registration this module owns: migration 109 only. brain/migrations.js composes
// this object into its own `const MIGRATIONS = {` literal on the SAME line as the existing
// mcp-usage-schema spread, because brain/migrations.js is line-frozen
// (lint/file-size-baseline.json) and must not grow.
const MIGRATIONS = {
  109: ensureGithubConnectionSchema,
};

// The verify-the-actual-state belt rows this module owns. They mirror migration 93's pair (the
// PK head `kind` plus the CHECK-constrained `state` every reader branches on). An invariant
// cannot see a CHECK VOCABULARY — PRAGMA table_info reports columns — so the four→five widening
// is proven by the rebuild's own inspection above and by the parity test, not by this belt.
const SCHEMA_INVARIANTS = [
  { migration: 109, table: 'connections', column: 'kind' },
  { migration: 109, table: 'connections', column: 'state' },
];

module.exports = {
  ensureGithubConnectionSchema,
  MIGRATIONS,
  SCHEMA_INVARIANTS,
  GITHUB_CONNECTIONS_DDL,
  LEGACY_KINDS,
  KINDS,
};
