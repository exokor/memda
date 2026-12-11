'use strict';

// The durable PROGRESS ledger for the automatic session-artifact backfill.
//
// SHAPE — ENSURE-ONLY, no ladder step (exactly the choice v101/v102/v103/v105/v106/v107 made). The CTM
// migration ladder is FROZEN (packages/shared/release-schema.json `domains.ctm.versions` stops at 64),
// so this schema is not a ladder step: nothing calls this module at boot, and a database whose backfill
// never ran never grows a row. lib/session-artifacts/auto-backfill.js calls this module on first use,
// and a handle whose tables are already present is remembered (WeakSet) so the guard runs once per
// connection, not per call.
//
// DDL HOME. Both tables live in the same physical DB as `session_artifacts` and `transcript_files`:
// those are classified 'firehose' (lib/db-domain-tables.js), and `firehose` resolves to the BASE file
// (lib/domain-db-paths.js `if (domain === 'firehose') return base`), which is the very file the
// migration runner opens. The backfill reads `transcript_files` and writes `session_artifacts`, so its
// bookkeeping must sit beside them — one writer, one file, no cross-domain transaction. This file is
// also a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js) and both tables are classified in
// TABLE_DOMAINS, so Gate 2a-full stays clean.
//
// TWO tables, because the job has two different questions to answer on a restart:
//   * `session_artifacts_backfill` — "where did THIS session's read stop?" One row per session: a
//     RESUMABLE CURSOR (`file_index` + `next_offset` + `partial_line`, the parser's own
//     `read.nextOffset`/`read.partialLine`), the ordinal base the next chunk's row positions continue
//     from, the carried turn owner a chunk that opens mid-turn inherits, and the session's total
//     `bytes_read`. `status` is 'in_progress' until the last stored file reaches EOF ('done'), or
//     'too_large' once the session passed the hard total ceiling (never retried). A long session
//     therefore finishes over several steps instead of being cut off at its first byte cap — the
//     documents these sessions name are routinely days of transcript away from byte 0.
//   * `session_artifacts_backfill_state` — the TERMINAL marker. One row (`state_key='complete'`) once
//     no candidate is left that is neither 'done' nor 'too_large'. Without it a finished database would
//     re-scan the same (now empty) candidate set on every boot forever; with it the job is a single row
//     read.
//
// Idempotent by construction: every statement is IF NOT EXISTS, so a database that already took this
// ensure writes nothing.

/** The per-session resumable cursor + the terminal complete marker. */
const SESSION_ARTIFACTS_BACKFILL_DDL = `
    CREATE TABLE IF NOT EXISTS session_artifacts_backfill (
      session_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('in_progress','done','too_large')),
      file_index INTEGER NOT NULL DEFAULT 0,
      next_offset INTEGER NOT NULL DEFAULT 0,
      partial_line TEXT NOT NULL DEFAULT '',
      ordinal_base INTEGER NOT NULL DEFAULT 0,
      carry_json TEXT NOT NULL DEFAULT '',
      refs_written INTEGER NOT NULL DEFAULT 0,
      bytes_read INTEGER NOT NULL DEFAULT 0,
      files_read INTEGER NOT NULL DEFAULT 0,
      updated_ms INTEGER NOT NULL DEFAULT 0,
      completed_ms INTEGER NOT NULL DEFAULT 0);

    CREATE TABLE IF NOT EXISTS session_artifacts_backfill_state (
      state_key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_ms INTEGER NOT NULL);
`;

/** The handle a caller handed in: a `{getDb}` deps object, a getter function, or the handle itself. */
function _resolveDb(input) {
  if (input && typeof input.getDb === 'function') return input.getDb();
  if (typeof input === 'function') return input();
  return input;
}

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure for the backfill progress tables.
 * @param {object|{getDb: Function}} dbOrDeps the firehose handle, or a `{getDb}` deps object
 * @returns {object} the handle it ensured
 */
function ensureSessionArtifactsBackfillSchema(dbOrDeps) {
  const db = _resolveDb(dbOrDeps);
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureSessionArtifactsBackfillSchema: a database handle is required');
  if (_ensured.has(db)) return db;
  db.exec(SESSION_ARTIFACTS_BACKFILL_DDL);
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureSessionArtifactsBackfillSchema,
  SESSION_ARTIFACTS_BACKFILL_DDL,
};
