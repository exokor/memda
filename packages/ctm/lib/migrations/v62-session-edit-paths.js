'use strict';

// v62:
// the lead's edit paths — one row per (ctm_session_id, ts, repo-relative path) of a PostToolUse
// edit the LEAD made, which is the one signal that separates `redone` from `accepted`.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The brief for this change freezes the migration ladder:
// db.js is a frozen file and this change is explicitly not a schema version bump. The table is
// therefore created by lib/session-edit-paths.js#ensureOnce the first time a path is recorded, and
// by nothing else. lib/migrations/** is the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json), so the text lives here and the store reaches it, exactly
// as v31's turn index and v61's conversation clock do.
//
// DOMAIN. The row is session-scoped control state read by the outcome-facts route, so it is
// classified 'core' in lib/db-domain-tables.js and swept by CORE_CLEANUP_TABLES in
// lib/delete-ctm-session-saga.js — the same file as ctm_sessions / worker_sessions.
//
// Idempotent by construction: every statement is IF NOT EXISTS, so a re-run (a restored snapshot,
// a partially upgraded file, or a database that already took this step) writes nothing.
//
// PRIMARY KEY (ctm_session_id, ts, rel_path) WITHOUT ROWID: the natural key IS the row, and the
// store's INSERT OR IGNORE makes a duplicate PostToolUse (the same tool_use_id replayed) a no-op.
// A second index on (ctm_session_id, ts) serves listEditPathsAfter's range scan.

const SESSION_EDIT_PATHS_DDL = `
    CREATE TABLE IF NOT EXISTS session_edit_paths (
      ctm_session_id TEXT NOT NULL,
      prompt_id TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL,
      rel_path TEXT NOT NULL,
      PRIMARY KEY (ctm_session_id, ts, rel_path)
    ) WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS idx_session_edit_paths_session_ts
      ON session_edit_paths(ctm_session_id, ts);
`;

// The idempotent schema ensure. The ONLY caller is lib/session-edit-paths.js, once per db handle.
function ensureSessionEditPathsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(SESSION_EDIT_PATHS_DDL);
  return db;
}

module.exports = { ensureSessionEditPathsSchema, SESSION_EDIT_PATHS_DDL };
