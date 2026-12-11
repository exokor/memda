'use strict';

// v84: widen the `oneoff_attempts`
// table's two value CHECKs to admit the self-restart debugger family.
//
// WHY. The self-restart watchdog's debugger (lib/self-restart-agent.js: FAMILY 'self_restart_debugger',
// WORK_KIND 'self_restart_incident') launches through the one-off door, whose first write is the
// `oneoff_attempts` intent row (lib/oneoff/ledger.js). lib/oneoff/families.js already classifies the
// debugger's `fix/self-restart-<hash16>-a<n>` branch as that family — but the table's CHECKs (and the
// JS mirrors in lib/oneoff/constants.js) predated it, so the insert threw
// `SQLITE_CONSTRAINT_CHECK: CHECK constraint failed: family IN ('red_fixer','fleet_resolver','adopted')`.
//
// WHY A REBUILD AND NOT A LADDER STEP. `oneoff_attempts` is ENSURE-ONLY (v71's header): it is created
// on the first ledger write, so a box that has already spawned a one-off holds the NARROW table with
// live red_fixer / fleet_resolver rows the landing machinery reads. SQLite cannot ALTER a CHECK, so the
// only way to widen it in place is to rebuild the table — copying every row — while keeping the
// existing rows byte-for-byte. The CTM numbered ladder is frozen at v64 (packages/shared/release-schema.json),
// so this ships the v65..v83 ensure-only way: its caller is v71's ensureOneOffAttempts, on the same
// handle the ledger already writes through.
//
// WHY IT RUNS ON THE SAME HANDLE. The rebuild is not a second write connection: it
// runs on the exact handle v71 just created the table on — the DB-owner writer path the ledger uses —
// so there is no cross-connection locking window to lose the table in.
//
// RACE SAFETY. Two processes may reach a narrow table at once (a fresh checkout, a
// restored snapshot). The fast path reads sqlite_master and returns without writing when the table
// already names the debugger family. Otherwise the rebuild takes BEGIN IMMEDIATE and RE-READS
// sqlite_master INSIDE the transaction: if another process widened it first, the loser COMMITs and
// returns `{changed:false}` — a no-op, not a second rebuild. Any error ROLLBACKs and rethrows.
//
// FOREIGN KEYS. The rebuild queries every object whose sql references `oneoff_attempts`
// (a table/trigger/view on top of it). With NO such object — the real CTM schema: `oneoff_attempts` has
// no children — the whole rebuild is the simple single-transaction form. If one ever appears, the
// documented 12-step procedure (sqlite.org/lang_altertable.html) is used instead: read foreign_keys,
// set it OFF OUTSIDE the transaction, rebuild, require `PRAGMA foreign_key_check` to return no rows,
// then restore the pragma. The simple path is the one the real schema takes (asserted in
// tests/oneoff-ledger.test.js).
//
// DATA SAFETY. The copied column list must equal `PRAGMA table_info(oneoff_attempts)` exactly, or the
// rebuild ROLLBACKs and throws `oneoff_widen_columns_mismatch` — a mismatch never silently drops a
// column. The row count is checked before COMMIT: `before === after` or the rebuild ROLLBACKs and throws
// `oneoff_widen_rowcount`. Exactly one line is logged per successful rebuild:
// `oneoff-attempts.widened {before:<n>, after:<n>}`.

const {
  ONEOFF_ATTEMPTS_COLUMNS,
  ONEOFF_ATTEMPTS_COLUMN_NAMES,
  ONEOFF_ATTEMPTS_INDEX_DDL,
} = require('./v71-oneoff-attempts');

const TABLE = 'oneoff_attempts';
/** The transient scratch name. It is RENAMEd to `oneoff_attempts` in the same transaction, never left. */
const SCRATCH_TABLE = 'oneoff_attempts__widen';
/** The widened family whose presence marks a table as already migrated (the fast path reads it). */
const WIDENED_MARKER = "'self_restart_debugger'";

// Built from v71's own column list, so the rebuild copies v71's shape (one source of truth). The
// scratch name is interpolated so no literal `CREATE TABLE oneoff_attempts__widen` line exists: the
// scratch table never persists and must never be registered as a domain table.
const SCRATCH_CREATE_SQL = `CREATE TABLE ${SCRATCH_TABLE} (
    ${ONEOFF_ATTEMPTS_COLUMNS.join(',\n    ')}
  )`;
const COLUMN_LIST = ONEOFF_ATTEMPTS_COLUMN_NAMES.join(', ');
const COPY_SQL = `INSERT INTO ${SCRATCH_TABLE} (${COLUMN_LIST}) SELECT ${COLUMN_LIST} FROM ${TABLE}`;

function typedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

/** The stored `CREATE TABLE` text for `name`, or `''` when there is no such table. */
function tableSqlOf(db, name) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row && row.sql ? String(row.sql) : '';
}

/** The row count of `table` (the row-count guard is `before === after`). */
function countRows(db, table) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
  return row ? Number(row.n) : 0;
}

/**
 * Every object whose sql names `oneoff_attempts` but is not the table or its own
 * index (a foreign key, a trigger, a view). Empty on the real schema.
 * @returns {{type: string, name: string}[]}
 */
function objectsReferencingOneOffAttempts(db) {
  return db
    .prepare(`SELECT type, name FROM sqlite_master
      WHERE sql LIKE '%oneoff_attempts%' AND name NOT LIKE 'oneoff_attempts%'
      ORDER BY type, name`)
    .all();
}

/** The column guard: the live table's columns must equal v71's column set, in order. */
function assertColumnsMatch(db) {
  const actual = db.prepare(`PRAGMA table_info(${TABLE})`).all().map((row) => row.name);
  const expected = ONEOFF_ATTEMPTS_COLUMN_NAMES.slice();
  const mismatch =
    actual.length !== expected.length || actual.some((name, index) => name !== expected[index]);
  if (mismatch) {
    throw typedError(
      'oneoff_widen_columns_mismatch',
      `${TABLE} columns [${actual.join(', ')}] do not match the v71 column set ` +
        `[${expected.join(', ')}]; refusing to rebuild`,
    );
  }
}

/** ROLLBACK, tolerating "no transaction is active" after a statement already failed a transaction. */
function rollbackQuietly(db) {
  try {
    db.exec('ROLLBACK');
  } catch {
    // expected: the failed exec may already have ended the transaction, so ROLLBACK can itself fail
  }
}

/** Exactly one line per successful rebuild, through the injected log. */
function logWidened(log, before, after) {
  if (log && typeof log.log === 'function') {
    log.log(`oneoff-attempts.widened {before:${before}, after:${after}}`);
  }
}

/**
 * The rebuild body, already inside a transaction: guard columns, CREATE the wide scratch table, copy
 * every row, DROP the narrow table, RENAME the scratch into place, recreate v71's indexes, and check
 * the row count. Throws (so the caller ROLLBACKs) on any guard failure.
 */
function rebuildInsideTransaction(db) {
  const before = countRows(db, TABLE);
  assertColumnsMatch(db);
  db.exec(SCRATCH_CREATE_SQL);
  db.exec(COPY_SQL);
  db.exec(`DROP TABLE ${TABLE}`);
  db.exec(`ALTER TABLE ${SCRATCH_TABLE} RENAME TO ${TABLE}`);
  for (const ddl of ONEOFF_ATTEMPTS_INDEX_DDL) db.exec(ddl);
  const after = countRows(db, TABLE);
  if (before !== after) {
    throw typedError(
      'oneoff_widen_rowcount',
      `oneoff-attempts rebuild would lose rows: before=${before} after=${after}`,
    );
  }
  return { before, after };
}

/**
 * The no-references rebuild: one BEGIN IMMEDIATE transaction, with the RE-READ inside it that makes the
 * loser of a two-process race a no-op.
 *
 * Exported because it is the branch the real schema takes AND because a test can call it directly to
 * exercise the in-transaction re-read (the fast path in `widenOneOffAttemptsChecks` would otherwise
 * short-circuit it).
 *
 * @param {import('better-sqlite3').Database} db
 * @param {{log?: {log?: Function}}} [opts]
 * @returns {{changed: boolean, before?: number, after?: number}}
 */
function widenOneOffAttemptsWithinTransaction(db, { log = console } = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const sql = tableSqlOf(db, TABLE);
    if (!sql || sql.includes(WIDENED_MARKER)) {
      db.exec('COMMIT');
      return { changed: false };
    }
    const { before, after } = rebuildInsideTransaction(db);
    db.exec('COMMIT');
    logWidened(log, before, after);
    return { changed: true, before, after };
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

/**
 * The 12-step rebuild for a table something else references. `foreign_keys` is turned
 * OFF OUTSIDE the transaction (it is a no-op inside one), the rebuild runs inside it, and
 * `PRAGMA foreign_key_check` must report no violation before COMMIT. The pragma is restored afterwards.
 */
function widenOneOffAttemptsWithForeignKeysOff(db, { log = console, references = [] } = {}) {
  const foreignKeysWereOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  db.pragma('foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const sql = tableSqlOf(db, TABLE);
      if (!sql || sql.includes(WIDENED_MARKER)) {
        db.exec('COMMIT');
        return { changed: false };
      }
      const { before, after } = rebuildInsideTransaction(db);
      const violations = db.pragma(`foreign_key_check(${TABLE})`);
      if (Array.isArray(violations) && violations.length) {
        throw typedError(
          'oneoff_widen_fk_violation',
          `foreign_key_check reported ${violations.length} violation(s) after the ${TABLE} rebuild`,
        );
      }
      db.exec('COMMIT');
      logWidened(log, before, after);
      return { changed: true, before, after, referencedBy: references.map((row) => `${row.type}:${row.name}`) };
    } catch (error) {
      rollbackQuietly(db);
      throw error;
    }
  } finally {
    db.pragma(`foreign_keys = ${foreignKeysWereOn ? 'ON' : 'OFF'}`);
  }
}

/**
 * Widen `oneoff_attempts`' family/work_kind CHECKs in place, keeping every existing row. Idempotent.
 *
 * @param {import('better-sqlite3').Database} db the handle v71 just created the table on
 * @param {{log?: {log?: Function}}} [opts] where the one rebuild line goes (defaults to console)
 * @returns {{changed: boolean, before?: number, after?: number, referencedBy?: string[]}}
 */
function widenOneOffAttemptsChecks(db, { log = console } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('a database handle is required');
  const sql = tableSqlOf(db, TABLE);
  if (!sql) return { changed: false }; // no table yet — v71 owns creation, nothing to widen
  if (sql.includes(WIDENED_MARKER)) return { changed: false }; // fast path: already widened, write nothing
  const references = objectsReferencingOneOffAttempts(db);
  if (references.length === 0) return widenOneOffAttemptsWithinTransaction(db, { log });
  return widenOneOffAttemptsWithForeignKeysOff(db, { log, references });
}

module.exports = {
  widenOneOffAttemptsChecks,
  widenOneOffAttemptsWithinTransaction,
  widenOneOffAttemptsWithForeignKeysOff,
  objectsReferencingOneOffAttempts,
  ONEOFF_ATTEMPTS_WIDEN_TABLE: SCRATCH_TABLE,
};
