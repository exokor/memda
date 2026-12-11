'use strict';

// The question LEDGER — `program_reports.decision_json` plus the `program_questions` table and its
// open-question index.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this change ships its schema exactly the way
// v63-machine-self-outbound-only.js, v64-program-store.js, v66-program-peer.js and
// v67-session-ask-machines.js do: the DDL lives in lib/migrations/** — the sanctioned home for DDL
// outside the runner (lint/ddl-outside-runner.config.json) — and the program store reaches it on its
// first use through lib/storage/program-store.js#ensureProgramStore, strictly AFTER v64's DDL.
// Nothing calls this module at boot; a database that never runs a program never grows this table.
//
// WHY A TABLE AND NOT COLUMNS ON program_reports. `program_reports` is append-only and
// per-report; a question needs a MUTABLE state (open → answered | defaulted | escalated | withdrawn)
// and a due time, and exactly one of those transitions may deliver a message. A row of its own is what
// makes `programQuestionSettle` a single guarded UPDATE whose `changes` bit is the "this row settled
// once" gate every sender reads.
//
// DOMAIN. `program_questions` is classified 'core' in lib/db-domain-tables.js beside its sibling
// program tables (the hub's program state sits beside the ctm_sessions rows it names), so one core
// handle serves the whole feature. This file is listed in lib/db-schema-source-files.js for the same
// reason v64/v66/v67 are — the schema source list is an explicit, reviewable list, and
// domain-tagging-gate's Gate 2a-full requires the two lists to agree in both directions.
//
// Idempotent by construction: the ALTER is guarded by its own PRAGMA read and every CREATE is
// IF NOT EXISTS, so a re-run (a restored snapshot, a partially upgraded file, or a database that
// already took this step) writes nothing.
//
// SCHEMA IS UNCONDITIONAL; ONLY BEHAVIOUR IS FLAG-GATED. The `program_questions` table (and the
// `program_reports.decision_json` column above it) are created on the ensure path regardless of
// CTM_PROGRAM_TL_DECISIONS, exactly as v64/v66/v67 create their tables. A flag-ON process that later
// flips the flag OFF in the same process, or a restored snapshot taken under either value, must never
// see a table that exists on one path and not the other: the flag gates the WRITES and the routing
// (lib/program/report.js, lib/program/stage.js, lib/program/watchdog.js), never the DDL. Nothing calls
// this module at boot, so the ensure stays lazy and no flag read happens here.

// v64 owns `program_reports`; `CREATE TABLE IF NOT EXISTS` cannot add a column to a table that already
// exists, so the decision column arrives as a guarded ALTER on the same ensure path.
const ENSURE_ONLY_QUESTION_COLUMNS = Object.freeze([
  ['program_reports', 'decision_json', 'TEXT'],
]);

// verbatim: the id is `q_` + 16 hex (lib/program/report.js mints it with crypto.randomBytes(8));
// `default_choice` is NOT NULL because the default is mandatory with every question; the state
// CHECK list is five terminal-or-open states; `decided_by` records who settled it, so
// "how often was the default wrong" is one GROUP BY.
const PROGRAM_QUESTIONS_DDL = `
    CREATE TABLE IF NOT EXISTS program_questions (
      id              TEXT PRIMARY KEY,
      ticket_id       TEXT NOT NULL REFERENCES program_lanes(ticket_id),
      report_id       INTEGER REFERENCES program_reports(id),
      question        TEXT NOT NULL,
      default_choice  TEXT NOT NULL,
      blocking        INTEGER NOT NULL DEFAULT 0 CHECK (blocking IN (0,1)),
      blocking_reason TEXT CHECK (blocking_reason IS NULL OR blocking_reason IN
                        ('irreversible','cross_lane_conflict','outside_envelope','owner_tier')),
      state           TEXT NOT NULL DEFAULT 'open' CHECK (state IN
                        ('open','answered','defaulted','escalated','withdrawn')),
      answer          TEXT,
      decided_by      TEXT CHECK (decided_by IS NULL OR decided_by IN ('em','owner','default')),
      overrides_default INTEGER CHECK (overrides_default IS NULL OR overrides_default IN (0,1)),
      asked_at TEXT NOT NULL, due_at TEXT NOT NULL, settled_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_program_questions_open ON program_questions(state, due_at);
    CREATE INDEX IF NOT EXISTS idx_program_questions_lane ON program_questions(ticket_id, state);
`;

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

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure. The only caller is lib/storage/program-store.js#ensureProgramStore,
 * once per db handle and strictly AFTER v64's DDL (`program_lanes` / `program_reports` must exist
 * first — both are referenced here).
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureProgramQuestionsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v64 owns both parents; a database that has never run a program has nothing to alter and nothing to
  // create against a missing FK target, and the next ensure after v64's DDL does the work.
  if (!_tableExists(db, 'program_lanes') || !_tableExists(db, 'program_reports')) return db;
  // The report's decision column ships UNCONDITIONALLY: it is NULL on every row a flag-off process
  // writes, changes no behaviour, and keeps lib/storage/program-store.js#programReportAppend a single
  // INSERT statement. The table below ships UNCONDITIONALLY too — the flag gates the WRITES and the
  // routing, never the DDL (see the header): a flag-off process simply never inserts a question row.
  for (const [table, column, ddl] of ENSURE_ONLY_QUESTION_COLUMNS) {
    if (!_tableHasColumn(db, table, column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }
  db.exec(PROGRAM_QUESTIONS_DDL);
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureProgramQuestions(db) {
  if (!db || _ensured.has(db)) return db;
  ensureProgramQuestionsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureProgramQuestionsSchema,
  ensureProgramQuestions,
  ENSURE_ONLY_QUESTION_COLUMNS,
  PROGRAM_QUESTIONS_DDL,
};
