'use strict';

// `session_artifacts` — the durable ledger of external artifacts (cloud documents, tickets,
// PRs, files) a coding session created, edited or merely referenced through its tool calls.
//
// SHAPE — ENSURE-ONLY, no ladder step (exactly the choice v101/v102/v103/v105/v106 made). The CTM
// migration ladder is FROZEN (packages/shared/release-schema.json `domains.ctm.versions` stops at
// 64), so this schema is not a ladder step: nothing calls this module at boot, and a machine that
// never records an artifact never grows the table. The thin store lib/storage/session-artifacts-store.js
// calls this module on first use, and a handle whose table is already present is remembered (WeakSet)
// so the guard runs once per connection, not per call.
//
// DDL HOME. The table lives in the same physical DB as `conversation_text_items_v2`: that table is
// classified 'firehose' (lib/db-domain-tables.js), and `firehose` resolves to the BASE file
// (lib/domain-db-paths.js `if (domain === 'firehose') return base`), which is the very file the
// migration runner opens. So the firehose DB *is* the migrations DB and the DDL belongs here, not in
// conversation-store-v2.js. This file is also a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js) and
// its two tables are classified in TABLE_DOMAINS + FTS_CONTENT_TABLE, so Gate 2a-full/2b stay clean.
//
// Idempotent by construction: every statement is IF NOT EXISTS, so a database that already took this
// ensure writes nothing.

/** The artifact ledger + its recency index + the external-content FTS index and sync triggers. */
const SESSION_ARTIFACTS_DDL = `
    CREATE TABLE IF NOT EXISTS session_artifacts (
      session_id TEXT NOT NULL, artifact_key TEXT NOT NULL, kind TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL CHECK (action IN ('created','edited','referenced')),
      labels_json TEXT NOT NULL DEFAULT '[]', context TEXT NOT NULL DEFAULT '',
      first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL,
      touch_count INTEGER NOT NULL DEFAULT 1, last_turn_id TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (session_id, artifact_key));

    CREATE INDEX IF NOT EXISTS idx_session_artifacts_recent
      ON session_artifacts(session_id, last_seen_ms);

    CREATE VIRTUAL TABLE IF NOT EXISTS session_artifacts_fts USING fts5(
      artifact_key, url, labels, context, content='session_artifacts', tokenize='unicode61');

    -- The FTS labels column is the row's labels_json array joined by spaces. The JSON array text is
    -- ["a","b"]; the space-joined spelling is produced by the same replace chain for insert/update
    -- and for the external-content 'delete' command, so the index never drifts from the content table.
    CREATE TRIGGER IF NOT EXISTS session_artifacts_ai AFTER INSERT ON session_artifacts BEGIN
      INSERT INTO session_artifacts_fts(rowid, artifact_key, url, labels, context)
      VALUES (new.rowid, new.artifact_key, new.url,
        trim(replace(replace(replace(new.labels_json, '","', ' '), '["', ''), '"]', '')), new.context);
    END;

    CREATE TRIGGER IF NOT EXISTS session_artifacts_ad AFTER DELETE ON session_artifacts BEGIN
      INSERT INTO session_artifacts_fts(session_artifacts_fts, rowid, artifact_key, url, labels, context)
      VALUES ('delete', old.rowid, old.artifact_key, old.url,
        trim(replace(replace(replace(old.labels_json, '","', ' '), '["', ''), '"]', '')), old.context);
    END;

    CREATE TRIGGER IF NOT EXISTS session_artifacts_au AFTER UPDATE ON session_artifacts BEGIN
      INSERT INTO session_artifacts_fts(session_artifacts_fts, rowid, artifact_key, url, labels, context)
      VALUES ('delete', old.rowid, old.artifact_key, old.url,
        trim(replace(replace(replace(old.labels_json, '","', ' '), '["', ''), '"]', '')), old.context);
      INSERT INTO session_artifacts_fts(rowid, artifact_key, url, labels, context)
      VALUES (new.rowid, new.artifact_key, new.url,
        trim(replace(replace(replace(new.labels_json, '","', ' '), '["', ''), '"]', '')), new.context);
    END;
`;

/** The handle a caller handed in: a `{getDb}` deps object, a getter function, or the handle itself. */
function _resolveDb(input) {
  if (input && typeof input.getDb === 'function') return input.getDb();
  if (typeof input === 'function') return input();
  return input;
}

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure for `session_artifacts`.
 * @param {object|{getDb: Function}} dbOrDeps the core handle, or a `{getDb}` deps object
 * @returns {object} the handle it ensured
 */
function ensureSessionArtifactsSchema(dbOrDeps) {
  const db = _resolveDb(dbOrDeps);
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureSessionArtifactsSchema: a database handle is required');
  if (_ensured.has(db)) return db;
  db.exec(SESSION_ARTIFACTS_DDL);
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureSessionArtifactsSchema,
  SESSION_ARTIFACTS_DDL,
};
