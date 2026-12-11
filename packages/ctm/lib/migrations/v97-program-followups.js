'use strict';

// The durable record of a "pending next" item — the thing that must happen after a lane ends
// or after the owner says go — and the two ensure-only owner_questions columns that let an owner
// question carry a follow-up link.
//
// WHY A NEW TABLE. Every record CTM reads today belongs to something LIVE: a lane, a lane
// question, an owner question, a grant. A lane's obligation dies when the lane ends, so a promise the
// EM made in prose ("implementation is a separate lane") had no row to resurface it.
// `program_followups` is that row: it belongs to a PROGRAM, never to a lane, and it survives the lane
// that filed it. A follow-up is a finalizer on the program's obligation, not a lane.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`) and this ships exactly the way
// v64-program-store.js, v70-owner-questions.js and v78-program-lane-outcomes.js do: the DDL lives in
// lib/migrations/** — the sanctioned home for DDL outside the runner (lint/ddl-outside-runner.config.json)
// — and it is reached on the program store's own first use through
// lib/storage/program-store.js#ensureProgramStore (right after v70's owner-question ensure), so a
// database that never runs a program never grows the table. It is ALSO registered in the boot ensures
// catalog (db/parts/05-migrate-to.js, label `program-followups`) the way v95/v96 are, so a live boot
// creates it eagerly; both callers run the same idempotent DDL.
//
// GUARDED DDL THROUGHOUT. `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` make a re-run (a
// restored snapshot, a partially upgraded file, or a database that already took this step) write
// nothing, and the two owner_questions columns arrive as PRAGMA-guarded ALTERs on the same ensure path
// — exactly v70's ENSURE_ONLY_QUESTION_COLUMNS shape — so a database that already owns owner_questions
// grows the columns in place while a fresh one gets them the moment owner_questions is created.
//
// DOMAIN. `program_followups` belongs on the CORE handle — its `program_id` is the program table's id
// — the same handle the program store and owner_questions use, so one handle serves the whole feature.
// Its lib/db-domain-tables.js entry (`program_followups: 'core'`, beside `program_lane_outcomes`) is
// required by tests/domain-tagging-gate.test.js Gate 2a-full, which reads lib/db-schema-source-files.js.

// The table and its two indexes, in one ordered literal (the CREATE INDEX statements follow the
// CREATE TABLE they name). The DDL is exactly this: the state machine, the source/kind closed
// sets, the push-sha dedupe key and the clock base. Column comments are restated
// as JS comments above, never as inline `--` inside the literal (the migrate-column-classes guards
// read this text).
//
//   id            'fu_' + 16 lowercase hex (minted by lib/storage/program-store.js#newId)
//   source_kind   lane_end | em | lane_ready_push
//   kind          implement | push | publish | restart | go | other
//   text          12..500 chars: what happens next, for a reader with no context
//   state         open | started | done | waived | dismissed
//   needs_owner   1 for the owner-blocked kinds
//   rulings_listed_json  a JSON array of ruling ids the sweep listed
//   push_count    the EM pushes done
//   clock_base_ms the age origin (created, or unblock)
const PROGRAM_FOLLOWUPS_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS program_followups (
    id                  TEXT PRIMARY KEY,
    program_id          TEXT NOT NULL,
    source_kind         TEXT NOT NULL CHECK (source_kind IN ('lane_end','em','lane_ready_push')),
    source_ticket_id    TEXT,
    source_ref          TEXT,
    kind                TEXT NOT NULL CHECK (kind IN ('implement','push','publish','restart','go','other')),
    text                TEXT NOT NULL,
    needs_owner         INTEGER NOT NULL DEFAULT 0,
    owner_question_id   TEXT,
    state               TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','started','done','waived','dismissed')),
    successor_ticket_id TEXT,
    settle_note         TEXT,
    settled_by          TEXT,
    rulings_listed_json TEXT,
    push_count          INTEGER NOT NULL DEFAULT 0,
    clock_base_ms       INTEGER NOT NULL,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    settled_at          TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_program_followups_program_state ON program_followups(program_id, state)',
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_program_followups_ready_push
    ON program_followups(source_ticket_id, source_ref) WHERE source_kind = 'lane_ready_push'`,
]);

// The two owner_questions columns a linked owner question needs — `followup_id` (the
// follow-up whose reminder it is) and `close_kind` (how a close ended: `answered` | `withdrawn` |
// `owner_dismissed`). A database that already owns owner_questions cannot be widened by
// `CREATE TABLE IF NOT EXISTS`, so both arrive as PRAGMA-guarded ALTERs on the same ensure path,
// exactly v70's ENSURE_ONLY_QUESTION_COLUMNS shape (idempotent: the guard skips a column that exists).
const ENSURE_ONLY_OWNER_QUESTION_COLUMNS = Object.freeze([
  ['owner_questions', 'followup_id', 'TEXT'],
  ['owner_questions', 'close_kind', 'TEXT'],
]);

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot) has nothing to alter
  }
}

function _tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false; // expected: no such table on an old/partial database -> nothing to alter
  }
}

/**
 * Ensure `program_followups` and its two indexes exist on the caller's handle, and widen
 * `owner_questions` with the two ensure-only link columns when that table is present. Idempotent: every
 * statement is `IF NOT EXISTS` or PRAGMA-guarded, so a second call writes nothing.
 *
 * A handle with no `owner_questions` table (a fresh database whose program store has not yet run
 * v70's ensure) is left untouched on the ALTER pass: there is nothing to widen yet, and the program
 * store calls v70's ensure immediately before this one, so the columns land on the same path.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the store/boot getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureProgramFollowupsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  for (const sql of PROGRAM_FOLLOWUPS_DDL) db.exec(sql);
  for (const [table, column, ddl] of ENSURE_ONLY_OWNER_QUESTION_COLUMNS) {
    if (_tableExists(db, table) && !_tableHasColumn(db, table, column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }
  return db;
}

// The process-wide ensure memory, keyed by the HANDLE OBJECT (not the path) — the v70/v64 pattern. The
// program store calls this once per handle, on its own first-use path; the boot catalog calls the
// schema ensure directly (it runs once per boot).
const _ensured = new WeakSet();

/** Once per handle: the program store calls this, never a hot path. Idempotent. */
function ensureProgramFollowups(db) {
  if (!db || _ensured.has(db)) return db;
  ensureProgramFollowupsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureProgramFollowupsSchema,
  ensureProgramFollowups,
  PROGRAM_FOLLOWUPS_DDL,
  ENSURE_ONLY_OWNER_QUESTION_COLUMNS,
};
