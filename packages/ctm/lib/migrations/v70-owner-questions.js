'use strict';

// The durable
// record of a question an EM asked its owner, and the index the open-question readers sweep.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this change ships its table exactly the way
// v64-program-store.js, v66-program-peer.js, v67-session-ask-machines.js and v68-program-watch-machine.js
// do: the DDL lives in lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and the program store reaches it on its first use through
// lib/storage/program-store.js#ensureProgramStore, right after v68's call. Nothing calls this module at
// boot; a database that never opens an owner question never grows this table.
//
// GUARDED DDL THROUGHOUT. `IF NOT EXISTS` makes a re-run (a restored snapshot, a partially upgraded
// file, or a database that already took this step) write nothing, and — since this change widens the table
// this module already owns — the new `options_json` column arrives as a PRAGMA-guarded ALTER on the
// same ensure path exactly the way v68 adds `program_reports.decision_json` (ENSURE_ONLY_QUESTION_COLUMNS
// below), so a database that took the earlier step grows the column and a fresh one gets it from the CREATE.
//
// DOMAIN. `owner_questions` belongs on the CORE handle — the EM's question sits beside the program
// tables and the ctm_sessions rows it names — which is the handle lib/storage/program-store.js
// #ensureProgramStore is given, so one handle serves the whole feature. Its lib/db-domain-tables.js
// entry (`owner_questions: 'core'`) is required by tests/domain-tagging-gate.test.js Gate 2a-full,
// which reads lib/db-schema-source-files.js; that file is maintained elsewhere. The file is
// listed in lib/db-schema-source-files.js beside v64/v66/v67/v68 for the same reason those are: the
// schema source list is an explicit, reviewable list.
//
// ONE ROW PER QUESTION, keyed `oq_` + 16 lowercase hex. `state` is the machine
// (open -> answered | withdrawn); `question_norm` is the dedupe key (lower-cased, whitespace
// collapsed); `schedule_base_ms` is the reminder clock, seeded at `asked_at_ms`.

// Ordered so a failure leaves an obvious half-applied state rather than a silent one. The CREATE INDEX
// is listed after the CREATE TABLE it names.
const OWNER_QUESTIONS_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS owner_questions (
    id                  TEXT PRIMARY KEY,
    asker_session_id    TEXT NOT NULL,
    program_id          TEXT,
    question_text       TEXT NOT NULL,
    question_norm       TEXT NOT NULL,
    ask_text            TEXT NOT NULL DEFAULT '',
    how_to_answer       TEXT NOT NULL DEFAULT '',
    options_json        TEXT,
    state               TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','withdrawn')),
    asked_at_ms         INTEGER NOT NULL,
    closed_at_ms        INTEGER,
    close_note          TEXT,
    remind_count        INTEGER NOT NULL DEFAULT 0,
    last_reminded_at_ms INTEGER,
    schedule_base_ms    INTEGER NOT NULL,
    answer_text         TEXT NOT NULL DEFAULT '',
    answered_at_ms      INTEGER,
    answered_via        TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS owner_questions_open ON owner_questions(asker_session_id, state)',
]);

// The dialog's own option labels, as
// a JSON array, or NULL for a free-text question. A database that already ran that step owns the table, so
// `CREATE TABLE IF NOT EXISTS` cannot widen it — the column arrives as a guarded ALTER on the same
// ensure path, exactly the way v68 adds `program_reports.decision_json` (ENSURE_ONLY_QUESTION_COLUMNS,
// PRAGMA-guarded, idempotent).
//
// `ask_text` is the ONE question the owner
// answers, as a single line ending in "?" (a legacy row reads as '' and falls back to how_to_answer).
// It rides the same guarded ALTER list so a database that already ran it grows it in place.
const ENSURE_ONLY_QUESTION_COLUMNS = Object.freeze([
  ['owner_questions', 'options_json', 'TEXT'],
  ['owner_questions', 'ask_text', "TEXT NOT NULL DEFAULT ''"],
  // The answer the owner
  // DELIVERED into the asker session, recorded on the row while it stays `open` — the card renders it
  // after a reload instead of the empty reply row, until the asker closes the question.
  ['owner_questions', 'answer_text', "TEXT NOT NULL DEFAULT ''"],
  ['owner_questions', 'answered_at_ms', 'INTEGER'],
  ['owner_questions', 'answered_via', "TEXT NOT NULL DEFAULT ''"],
  // The evidence key a dismissal is keyed by
  // ('' on a legacy row → computed on read), the facts string and the deadline a producer
  // may now pass, and the id of the dismissed row a deadline re-raise succeeded (`reraised_from`).
  ['owner_questions', 'evidence_key', "TEXT NOT NULL DEFAULT ''"],
  ['owner_questions', 'facts_text', "TEXT NOT NULL DEFAULT ''"],
  ['owner_questions', 'deadline_ms', 'INTEGER'],
  ['owner_questions', 'reraised_from', 'TEXT'],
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

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure. The only caller is lib/storage/program-store.js#ensureProgramStore,
 * once per db handle and strictly AFTER v68's ensure call.
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureOwnerQuestionsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  for (const sql of OWNER_QUESTIONS_DDL) db.exec(sql);
  // CREATE TABLE IF NOT EXISTS is a no-op on a database that already ran it, so the column is
  // widened onto it here (the CREATE above already carries it for a fresh database).
  for (const [table, column, ddl] of ENSURE_ONLY_QUESTION_COLUMNS) {
    if (_tableExists(db, table) && !_tableHasColumn(db, table, column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }
  // The dismissed-row sweep index. `close_kind` is added by v97, which ensureProgramStore
  // calls STRICTLY AFTER this module, so on a first ensure of a legacy/fresh file it does not exist yet
  // and the index is skipped; the next ensure (the following boot) creates it. A database that already
  // has `close_kind` gets it immediately.
  if (_tableExists(db, 'owner_questions') && _tableHasColumn(db, 'owner_questions', 'close_kind')) {
    db.exec('CREATE INDEX IF NOT EXISTS owner_questions_dismissed ON owner_questions(asker_session_id, question_norm, close_kind)');
  }
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureOwnerQuestions(db) {
  if (!db || _ensured.has(db)) return db;
  ensureOwnerQuestionsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureOwnerQuestionsSchema,
  ensureOwnerQuestions,
  ENSURE_ONLY_QUESTION_COLUMNS,
  OWNER_QUESTIONS_DDL,
};
