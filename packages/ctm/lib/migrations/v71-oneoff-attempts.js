'use strict';

// The
// `oneoff_attempts` ledger — one row per session the landing machinery spawned, written BEFORE the
// workspace exists so a crash between the intent and the session leaves a resolvable row.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step), exactly like v64/v66/v67/v68/v69/v70. The CTM migration
// ladder is frozen at v61 in the browser/settings migration domain and at v64 in the schema-pin list
// (packages/shared/release-schema.json `domains.ctm.versions`); this change ships its table the way
// lib/migrations/v70-owner-questions.js does: the DDL lives in lib/migrations/** — the sanctioned home
// for DDL outside the runner (lint/ddl-outside-runner.config.json) — and the ONE consumer that needs
// the table (lib/oneoff/ledger.js, on its first write) reaches it through ensureOneOffAttempts().
// Nothing calls this module at boot; a CTM that never spawns a one-off never grows the table.
//
// ONLY `CREATE TABLE`/`CREATE INDEX`, BOTH GUARDED. `IF NOT EXISTS` makes a re-run (a restored
// snapshot, a partially upgraded file, or a database that already took this step) write nothing.
//
// DOMAIN. `oneoff_attempts` is CORE: it is the ledger of sessions, beside the ctm_sessions rows it
// names. Its lib/db-domain-tables.js entry (`oneoff_attempts: 'core'`) is required by
// tests/domain-tagging-gate.test.js Gate 2a-full, which reads lib/db-schema-source-files.js — the
// file is listed there beside v64/v66/v67/v68/v69/v70 for the same reason those are: the schema
// source list is an explicit, reviewable list.
//
// ONE ROW PER ATTEMPT, keyed `oo_` + 16 lowercase hex (crypto.randomBytes(8)). `state` is the
// machine (spawning → running → ending → landed|superseded|dropped|escalated → reaped); `terminal_state`
// keeps the terminal state a reaped row came from; `work_keys` is a JSON array; `hard_cap_at` is the
// backstop, not a deadline (the first revision's `deadline_at` is withdrawn).

// Ordered so a failure leaves an obvious half-applied state rather than a silent one: the CREATE INDEX
// is listed after the CREATE TABLE it names. Column set = the first revision (minus `deadline_at`) + the
// second-revision columns (hard_cap_at, progress_at, progress_kind, branch_tip, ladder_json, spawner, work_label).
//
// THE TWO VALUE CHECK LISTS ARE BUILT FROM lib/oneoff/constants.js — ONEOFF_FAMILIES /
// ONEOFF_WORK_KINDS — so the DDL and the JS mirrors cannot drift: adding a family or work kind is a
// one-line change there (the self-restart debugger's `self_restart_debugger` / `self_restart_incident`
// came in exactly that way). v84
// (lib/migrations/v84-oneoff-attempts-families.js) reads THIS column list to widen a database that
// already holds the older, narrow table, so the table's shape has exactly one home.

const { ONEOFF_FAMILIES, ONEOFF_WORK_KINDS } = require('../oneoff/constants');

/** `'a','b','c'` — the body of a `CHECK (col IN (...))` list built from a constants array. */
function sqlValueList(values) {
  return values.map((value) => `'${value}'`).join(',');
}

/**
 * The `oneoff_attempts` column set, in declaration order — the ONE source of truth for the table's
 * shape. v84 copies `ONEOFF_ATTEMPTS_COLUMN_NAMES` to rebuild an older database's narrow table, so a
 * column added here is carried there for free (a mismatch is refused, never silently dropped).
 */
const ONEOFF_ATTEMPTS_COLUMNS = Object.freeze([
  'id                TEXT PRIMARY KEY',
  `family            TEXT NOT NULL CHECK (family IN (${sqlValueList(ONEOFF_FAMILIES)}))`,
  `work_kind         TEXT NOT NULL CHECK (work_kind IN (${sqlValueList(ONEOFF_WORK_KINDS)}))`,
  "work_keys         TEXT NOT NULL DEFAULT '[]'",
  "landing_root      TEXT NOT NULL DEFAULT ''",
  'repo_root         TEXT NOT NULL',
  "owner_instance_id TEXT NOT NULL DEFAULT ''",
  'ctm_session_id    TEXT UNIQUE',
  "worktree_path     TEXT NOT NULL DEFAULT ''",
  "branch            TEXT NOT NULL DEFAULT ''",
  "base_ref          TEXT NOT NULL DEFAULT 'main'",
  "state             TEXT NOT NULL CHECK (state IN ('spawning','running','ending','landed','superseded','dropped','escalated','reaped'))",
  "terminal_state    TEXT NOT NULL DEFAULT ''",
  "reason            TEXT NOT NULL DEFAULT ''",
  "land_job_id       TEXT NOT NULL DEFAULT ''",
  "archive_ref       TEXT NOT NULL DEFAULT ''",
  'created_at        INTEGER NOT NULL',
  'hard_cap_at       INTEGER NOT NULL',
  'progress_at       INTEGER NOT NULL',
  "progress_kind     TEXT NOT NULL DEFAULT ''",
  "branch_tip        TEXT NOT NULL DEFAULT ''",
  "ladder_json       TEXT NOT NULL DEFAULT '{}'",
  "spawner           TEXT NOT NULL DEFAULT '' CHECK (spawner IN ('','merge_queue','fleet_sync'))",
  "work_label        TEXT NOT NULL DEFAULT ''",
  'ended_at          INTEGER',
  'reaped_at         INTEGER',
  "released_json     TEXT NOT NULL DEFAULT '{}'",
]);

/** The column NAMES, in declaration order — what `SELECT *` / `PRAGMA table_info` yields. */
const ONEOFF_ATTEMPTS_COLUMN_NAMES = Object.freeze(
  ONEOFF_ATTEMPTS_COLUMNS.map((column) => column.trim().split(/\s+/)[0]),
);

/** The state index. v84 recreates it after its rebuild, so it lives here beside the table it names. */
const ONEOFF_ATTEMPTS_INDEX_DDL = Object.freeze([
  'CREATE INDEX IF NOT EXISTS oneoff_attempts_state ON oneoff_attempts(state)',
]);

const ONEOFF_ATTEMPTS_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS oneoff_attempts (
    ${ONEOFF_ATTEMPTS_COLUMNS.join(',\n    ')}
  )`,
  ...ONEOFF_ATTEMPTS_INDEX_DDL,
]);

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure. The only caller is lib/oneoff/ledger.js, once per db handle, on the
 * first ledger write.
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureOneOffAttemptsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  for (const sql of ONEOFF_ATTEMPTS_DDL) db.exec(sql);
  return db;
}

/**
 * Once per handle: the ledger calls this, never a hot path. Idempotent.
 *
 * After the CREATEs, the in-place widening (v84) runs on the SAME handle — the rebuild
 * is never a second write connection, it is this DB-owner writer path. v84 is required lazily (rather
 * than at the top of this module) because it reads this module's own column list: a top-level require
 * would close a cycle in which v84 sees a half-built `module.exports`.
 *
 * @param {object} db an open handle
 * @param {{log?: {log?: Function}}} [opts] the log v84's one rebuild line goes to (defaults to console)
 */
function ensureOneOffAttempts(db, opts = {}) {
  if (!db || _ensured.has(db)) return db;
  ensureOneOffAttemptsSchema({ getDb: () => db });
  require('./v84-oneoff-attempts-families').widenOneOffAttemptsChecks(db, opts);
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureOneOffAttemptsSchema,
  ensureOneOffAttempts,
  ONEOFF_ATTEMPTS_DDL,
  ONEOFF_ATTEMPTS_COLUMNS,
  ONEOFF_ATTEMPTS_COLUMN_NAMES,
  ONEOFF_ATTEMPTS_INDEX_DDL,
};
