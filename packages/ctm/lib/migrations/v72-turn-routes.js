'use strict';

// v72 (packages/agent):
// the turn-route ledger — ONE row per (ctm session, prompt) holding the route DECISION this process
// took for that turn (which classifier ran, what it said, what v1 said beside it) and what the agent
// then did (tool NAMES with counts, check runs, repo-edit count). It is the single source for the
// design's evaluation and labels; no prompt text is ever copied into it (that stays in
// conversation_text_items_v2).
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). db.js is a frozen file and the migration ladder is
// closed, so a new table cannot add a step to it: the recent vNN modules (v62-session-edit-paths,
// v70-owner-questions, v71-oneoff-attempts) are all ensure-only and created by their own store on
// first write. lib/migrations/** is the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json), so the text lives here and the store reaches it.
//
// DOMAIN. `turn_routes` is classified 'firehose' in lib/db-domain-tables.js: the base
// task-manager.db file, which is deliberately the file Memda opens READ-ONLY
// (packages/agent/memory/ctm-session-context.js) — the ledger is this process's own observation, so it must
// never sit behind a core/telemetry extraction that would move it to a sibling file. The writes are
// one small upsert per turn, so they add no import-scale work to the base writer.
//
// Idempotent by construction: every statement is IF NOT EXISTS, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this step) writes nothing.
//
// PRIMARY KEY (session_id, prompt_id): the natural key IS the turn, so the store's upsert keeps ONE
// row per turn however many times a client replays a hook, and the tool/edit/check counters a turn
// accumulates can only ever land on its own row. `at_ms` carries its own index because every reader
// asks for a time window, newest first.

const TURN_ROUTES_DDL = `
    CREATE TABLE IF NOT EXISTS turn_routes (
      session_id TEXT NOT NULL,
      prompt_id TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      session_role TEXT NOT NULL,
      router_version TEXT NOT NULL,
      label TEXT,
      source TEXT NOT NULL,
      probability REAL,
      v1_family TEXT,
      v1_author TEXT,
      tools_json TEXT NOT NULL DEFAULT '{}',
      sink_calls INTEGER NOT NULL DEFAULT 0,
      sink_denied INTEGER NOT NULL DEFAULT 0,
      check_calls INTEGER NOT NULL DEFAULT 0,
      edit_paths INTEGER NOT NULL DEFAULT 0,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      sink_surface TEXT NOT NULL DEFAULT '',
      deny_reasons_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (session_id, prompt_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_turn_routes_at ON turn_routes(at_ms);
`;

// The
// source-fidelity evidence counts the publish gate's check outcome adds to the SAME row. A database
// created before this change lacks the column, so the ensure adds it in place — idempotent, guarded
// by PRAGMA table_info so a re-run writes nothing and a fresh table (already carrying the column via
// TURN_ROUTES_DDL above) is left untouched. No new migration file: this module stays ensure-only.
const EVIDENCE_COLUMN_DDL = "ALTER TABLE turn_routes ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '{}'";

// Two more
// additive columns on the SAME row, added exactly the way evidence_json was above.
//
//   * sink_surface      the RULE surface (`chat` / `email` / `document`) of the turn's most recent
//                       sink call or writing check — the destination, never the text.
//   * deny_reasons_json a closed-vocabulary map from a denial reason code to a COUNT.
//
// Counts and a surface only: no draft text, and never the denial sentence. A database created before
// this change has neither column, so the ensure adds each one in place, guarded by its own PRAGMA so
// a re-run writes nothing; a fresh table carries both from TURN_ROUTES_DDL above and is untouched.
const SINK_SURFACE_COLUMN_DDL = "ALTER TABLE turn_routes ADD COLUMN sink_surface TEXT NOT NULL DEFAULT ''";
const DENY_REASONS_COLUMN_DDL = "ALTER TABLE turn_routes ADD COLUMN deny_reasons_json TEXT NOT NULL DEFAULT '{}'";

/** True when `turn_routes` already carries `name` — one PRAGMA, one column name, no DDL. */
function hasTurnRoutesColumn(db, name) {
  try {
    const columns = db.prepare('PRAGMA table_info(turn_routes)').all();
    return columns.some((column) => column && column.name === name);
  } catch {
    return true; // REPORT: an unreadable table_info is "assume present" — never a second ALTER attempt
  }
}

// The idempotent schema ensure. The ONLY caller is lib/storage/turn-routes-store.js, once per db
// handle.
function ensureTurnRoutesSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(TURN_ROUTES_DDL);
  if (!hasTurnRoutesColumn(db, 'evidence_json')) db.exec(EVIDENCE_COLUMN_DDL);
  if (!hasTurnRoutesColumn(db, 'sink_surface')) db.exec(SINK_SURFACE_COLUMN_DDL);
  if (!hasTurnRoutesColumn(db, 'deny_reasons_json')) db.exec(DENY_REASONS_COLUMN_DDL);
  return db;
}

module.exports = {
  ensureTurnRoutesSchema,
  TURN_ROUTES_DDL,
  EVIDENCE_COLUMN_DDL,
  SINK_SURFACE_COLUMN_DDL,
  DENY_REASONS_COLUMN_DDL,
};
