'use strict';

// The agent-document-write register.
//
// The rule says a paragraph of the owner's own Google Doc is voice evidence only when it does not
// overlap text an agent produced — "CTM assistant finals plus agent tool-call payloads that wrote
// Docs". The payloads live in the provider transcript files, which only CTM may read, so CTM extracts
// them (lib/agent-doc-writes.js, fed by the archiver's compress pass and the idle-file digest run) and
// stores the document text it saw an agent write:
//
//   agent_doc_write_payloads — one row per agent doc-write call, keyed (source_path, call_key). It
//     carries the text the call would have put INTO the document (never a diff, never a command), so
//     Memda's shingle index (packages/agent/lib/ai-shingle-index.js#buildAgentDocPayloadIndex) can answer
//     "does this paragraph come from something an agent wrote?" without ever reading a transcript.
//   agent_doc_write_scans — the per-source watermark of the pass: the source_size that was scanned and
//     the pass_version that scanned it. A source whose size differs, or whose pass_version is older
//     than the running pass's, is scanned again; this is what makes a rules change (a version bump)
//     re-scan the whole history exactly once.
//   agent_doc_snapshots: one row per call that
//     named a doc id, carrying the text its tool_result showed back, keyed (source_path, call_key) like the
//     payload rows and indexed by (doc_id, at_ms). The write snapshot and the later read-back of the same
//     doc are what Memda turns into an edit pair; nothing here compares them.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this change ships its tables exactly the way
// v63-machine-self-outbound-only.js, v64-program-store.js, v66-program-peer.js, v67-session-ask-machines.js
// and v68-program-watch-machine.js do: the DDL lives in lib/migrations/** — the sanctioned home for DDL
// outside the runner (lint/ddl-outside-runner.config.json) — and lib/transcript-manifest-store.js reaches
// it on its first use through ensureAgentDocWritesSchema. Nothing calls this module at boot; a database
// that never records a doc write never grows these tables.
//
// DOMAIN. Both tables are classified 'firehose' in lib/db-domain-tables.js: they hold dense
// transcript-derived rows beside the conversation_text_items_v2 rows Memda's index already opens, in
// the same physical database file — the one lib/transcript-manifest-store.js is reached through
// (`manifestDb()` is dbFor('source_archive_manifest')). Nothing here creates a table outside the one
// ensure below; the file is listed in lib/db-schema-source-files.js beside v68 for the same reason
// that one is — the schema source list is an explicit, reviewable list.
//
// Idempotent by construction: every statement is `IF NOT EXISTS`, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this step) writes nothing.

const AGENT_DOC_WRITES_DDL = `
CREATE TABLE IF NOT EXISTS agent_doc_write_payloads (
  source_path TEXT NOT NULL, call_key TEXT NOT NULL, session_id TEXT NOT NULL,
  provider TEXT NOT NULL, tool_kind TEXT NOT NULL CHECK (tool_kind IN ('shell','mcp')),
  doc_id TEXT, text TEXT NOT NULL CHECK (length(text) <= 200000),
  source_size INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (source_path, call_key)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_agent_doc_write_payloads_time ON agent_doc_write_payloads (created_at_ms);
CREATE TABLE IF NOT EXISTS agent_doc_write_scans (
  source_path TEXT PRIMARY KEY, source_size INTEGER NOT NULL, pass_version INTEGER NOT NULL, scanned_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS agent_doc_snapshots (
  source_path TEXT NOT NULL, call_key TEXT NOT NULL, session_id TEXT NOT NULL,
  doc_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('write','read')),
  text TEXT NOT NULL CHECK (length(text) <= 200000), at_ms INTEGER NOT NULL,
  PRIMARY KEY (source_path, call_key)) STRICT;
CREATE INDEX IF NOT EXISTS idx_agent_doc_snapshots_doc ON agent_doc_snapshots (doc_id, at_ms);
`;

const AGENT_DOC_WRITE_TABLES = Object.freeze(['agent_doc_write_payloads', 'agent_doc_write_scans', 'agent_doc_snapshots']);

/**
 * The idempotent schema ensure. The only caller is lib/transcript-manifest-store.js#replaceDocWrites,
 * strictly before it deletes/inserts the source's rows.
 * @param {object} db an already-open better-sqlite3 handle
 * @returns {object} the handle it ensured
 */
function ensureAgentDocWritesSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('ensureAgentDocWritesSchema: db handle is required');
  db.exec(AGENT_DOC_WRITES_DDL);
  return db;
}

module.exports = {
  AGENT_DOC_WRITES_DDL,
  AGENT_DOC_WRITE_TABLES,
  ensureAgentDocWritesSchema,
};
