'use strict';

// v62: the CTM prompt-origin journal and its generation coverage ledger.
//
// WHY THIS EXISTS. A generated fleet-resolver launch brief is a `role: user` record, so nothing about
// the conversation record itself proves owner authorship. This pair of tables is the CTM-controlled
// journal that records, BEFORE the bytes leave the process, which actor/source produced each prompt
// and the exact canonical body hash — plus, per provider lifetime, whether that journaling was
// complete. Authority is decided from these rows only; no request JSON, provider label or model
// output can set it.
//
// NO PROMPT TEXT IS STORED HERE. `text_sha256` is a content hash, and `source_cursor` is an opaque
// position, so the journal cannot leak prompt content ("No source prompt text in origin
// journal/logs").
//
// DOMAIN. Both tables are classified 'core' (lib/db-domain-tables.js): they are small, ultra-hot
// control rows written beside the session identity they name, in one file, so one handle serves both
// — exactly the v36/v45 pattern for a table pair.
//
// IDEMPOTENT BY CONSTRUCTION: every statement is IF NOT EXISTS, so a re-run of the ladder body (a
// restored snapshot, a partially upgraded file, or a database that already took this step) writes
// nothing. The module also exports the same ensure function for callers that need the schema outside
// the ladder (the migration-column-classes generator's fresh build), so a fresh install, a migrated
// install and an ensure-only caller all converge on the SAME DDL text.

const PROMPT_ORIGIN_DDL = `
    CREATE TABLE IF NOT EXISTS ctm_prompt_origins (
      origin_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      provider_session_id TEXT,
      process_generation INTEGER NOT NULL,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'application', 'peer', 'unknown')),
      source TEXT NOT NULL,
      submission_id TEXT,
      text_sha256 TEXT NOT NULL,
      source_cursor TEXT,
      coverage_epoch TEXT NOT NULL,
      authority_revision TEXT NOT NULL,
      source_repository_id TEXT,
      source_memory_repository_id TEXT,
      created_at_ms INTEGER NOT NULL,
      matched_stable_key TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS ctm_prompt_origins_match ON ctm_prompt_origins
      (ctm_session_id, process_generation, text_sha256);

    -- The SOURCE-BOUND scope lookup (lib/agent-memory-source-scope.js) keys on the durable binding and the
    -- caller's CTM root, NOT on a known hash: it loads every row bound to this stable key under that root
    -- (no text_sha256 predicate — a hash filter would hide a conflicting revision) and refuses when two
    -- bindings collide. The generation-ordered index above cannot serve that lookup, and LIMIT bounds the
    -- returned rows, not the scan. NON-UNIQUE on purpose: duplicate bindings must stay visible as the
    -- conflict they are, never be merged or rejected by a uniqueness constraint.
    CREATE INDEX IF NOT EXISTS ctm_prompt_origins_source ON ctm_prompt_origins
      (ctm_session_id, matched_stable_key, text_sha256);

    -- ORDINARY ROWID TABLE ON PURPOSE (core-domain contract): lib/domain-split-migration.js copies the
    -- extractable core-domain tables by selecting rowid AS __rowid alongside every column, then finalizes
    -- them with an INSERT OR IGNORE that names an explicit rowid. That is only legal on an ordinary rowid
    -- table; declaring this table WITHOUT ROWID makes the whole core flip path impossible ("table ... has
    -- no column named rowid"). The composite primary key below already gives every row its identity, so no
    -- separate id column is required.
    CREATE TABLE IF NOT EXISTS ctm_prompt_origin_coverage (
      ctm_session_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      process_generation INTEGER NOT NULL,
      coverage_epoch TEXT NOT NULL,
      source_cursor TEXT,
      state TEXT NOT NULL CHECK (state IN ('covered', 'unknown')),
      PRIMARY KEY (ctm_session_id, provider_session_id, process_generation)
    ) STRICT;
`;

// The idempotent schema ensure. Called by the v62 ladder step AND by the column-classes fresh build
// (tools/migrate-column-classes.js), so an install that never replayed the ladder body still has the
// journal its writers stamp.
function ensurePromptOriginSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(PROMPT_ORIGIN_DDL);
  return db;
}

// The ladder version this body stamps is the caller's, not a constant: main already registered v62
// for queue-session-origin, so the integrated ladder runs this journal at 63 (CTM v62 is preserved).
// The module keeps its original name/path for the many existing importers.
function migrateToV62({ getDb, setSchemaVersion, log = console, nextVersion = 63 } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') {
    throw new TypeError('migration dependencies are required');
  }
  ensurePromptOriginSchema({ getDb });
  setSchemaVersion(nextVersion);
  log.log(`[db] Schema migrated to v${nextVersion} (prompt origin journal: ctm_prompt_origins, ctm_prompt_origin_coverage)`);
}

module.exports = { migrateToV62, ensurePromptOriginSchema, PROMPT_ORIGIN_DDL };
