'use strict';

// v76 (packages/agent): the injection LEDGER —
// ONE row per memory injection, keyed by the broker's own receipt id. CTM already delivers a
// `<memda-memory>` notice per prompt but kept only a COUNT of the notes it injected
// (lib/api/agent-memory.js#reportDeliveryDiagnostic); this table makes each delivery traceable to its
// prompt and to the notes shown, without ever copying the prompt, the query, a note's text or the
// rendered notice (that stays in conversation_text_items_v2 / the knowledge store).
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). db.js is a frozen file and the migration ladder is
// closed at v64 (packages/shared/release-schema.json `domains.ctm.versions`), so a new table cannot add a step
// to it: the recent vNN modules (v62-session-edit-paths, v70-owner-questions, v71-oneoff-attempts,
// v72-turn-routes, v75-lead-model-pin-scans) are all ensure-only and created by their own store on
// first write. lib/migrations/** is the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json), so the text lives here and the store reaches it.
//
// DOMAIN. `memory_injections` is classified 'firehose' in lib/db-domain-tables.js, exactly like
// `turn_routes`: the base task-manager.db file, which is deliberately the file Memda opens
// READ-ONLY (packages/agent/memory/ctm-session-context.js) — the ledger is this process's own observation, so
// it must never sit behind a core/telemetry extraction that would move it to a sibling file. The
// writes are two small statements per prompt (one select-time insert, one terminal update), so they
// add no import-scale work to the base writer.
//
// Idempotent by construction: every statement is IF NOT EXISTS, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this step) writes nothing.
//
// PRIMARY KEY receipt_id: the receipt is minted once per accepted (ok) prepare and settles at most
// once (busy/unknown/no-op otherwise), so it is the natural key — a replayed delivery observation
// updates its own row rather than stacking a second one. Two indexes: `at_ms` for the newest-first
// time-window reader, and `(session_id, at_ms)` for a session's own rows (the read route).

const MEMORY_INJECTIONS_DDL = `
    CREATE TABLE IF NOT EXISTS memory_injections (
      receipt_id     TEXT PRIMARY KEY,
      session_id     TEXT NOT NULL,
      prompt_id      TEXT NOT NULL DEFAULT '',
      client         TEXT NOT NULL,
      arm            TEXT NOT NULL CHECK (arm IN ('inject','shadow')),
      outcome        TEXT NOT NULL CHECK (outcome IN ('selected','delivered','failed','withheld')),
      carrier_stage  TEXT NOT NULL DEFAULT 'selected',
      job_kind       TEXT,
      note_ids_json  TEXT NOT NULL,
      ranks_json     TEXT NOT NULL,
      scores_json    TEXT NOT NULL,
      notice_chars   INTEGER NOT NULL,
      elapsed_ms     INTEGER,
      holdout_u      REAL,
      at_ms          INTEGER NOT NULL,
      updated_at_ms  INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memory_injections_at ON memory_injections(at_ms);

    CREATE INDEX IF NOT EXISTS idx_memory_injections_session ON memory_injections(session_id, at_ms);
`;

// The idempotent schema ensure. The ONLY caller is lib/storage/memory-injections-store.js, once per
// db handle. A getDb that is missing is a programming error and throws (never a silent no-op that
// would leave the ledger's table uncreated and every later write failing).
function ensureMemoryInjectionsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(MEMORY_INJECTIONS_DDL);
  return db;
}

module.exports = {
  ensureMemoryInjectionsSchema,
  MEMORY_INJECTIONS_DDL,
};
