'use strict';

// v33 — session durability.
// Three firehose tables, no existing table altered:
//   source_archive_manifest  one row per provider transcript file: pin, archive and trash state
//   session_resume_lineage   a resumed vendor session -> the CTM session it was seeded from
//   session_action_digest    per-turn tool-action digest, read only by buildResumeContext
// The names deliberately avoid the conversation_/session_message/transcript_ prefixes that the
// conversation-storage contract reserves. Idempotent (IF NOT EXISTS).

const SESSION_DURABILITY_DDL = `
CREATE TABLE IF NOT EXISTS source_archive_manifest (
  source_path         TEXT NOT NULL PRIMARY KEY,
  provider            TEXT NOT NULL CHECK (provider IN ('claude','codex','memda')),
  member_kind         TEXT NOT NULL CHECK (member_kind IN ('main','bak','subagent','tool_result','sidecar')),
  unit_id             TEXT NOT NULL,
  ctm_session_id      TEXT NOT NULL DEFAULT '',
  state               TEXT NOT NULL CHECK (state IN
    ('pinned','survivor','planned','archived','original_trashed','cold','hot','lost','corrupt')),
  size_bytes          INTEGER NOT NULL DEFAULT 0,
  sha256              TEXT NOT NULL DEFAULT '',
  source_mtime_ms     INTEGER NOT NULL DEFAULT 0,
  source_dev          TEXT NOT NULL DEFAULT '',
  source_ino          TEXT NOT NULL DEFAULT '',
  pin_path            TEXT NOT NULL DEFAULT '',
  archive_path        TEXT NOT NULL DEFAULT '',
  archive_bytes       INTEGER NOT NULL DEFAULT 0,
  archive_sha256      TEXT NOT NULL DEFAULT '',
  frames_json         TEXT NOT NULL DEFAULT '[]',
  trash_path          TEXT NOT NULL DEFAULT '',
  last_verified_at_ms INTEGER NOT NULL DEFAULT 0,
  state_changed_at_ms INTEGER NOT NULL,
  last_error          TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE INDEX IF NOT EXISTS idx_source_archive_manifest_state ON source_archive_manifest (state, state_changed_at_ms);
CREATE INDEX IF NOT EXISTS idx_source_archive_manifest_unit  ON source_archive_manifest (unit_id);
CREATE INDEX IF NOT EXISTS idx_source_archive_manifest_sha   ON source_archive_manifest (sha256);

CREATE TABLE IF NOT EXISTS session_resume_lineage (
  agent_session_id        TEXT NOT NULL PRIMARY KEY,
  provider                TEXT NOT NULL CHECK (provider IN ('claude','codex')),
  source_ctm_session_id   TEXT NOT NULL,
  source_agent_session_id TEXT NOT NULL DEFAULT '',
  seed_path               TEXT NOT NULL,
  seed_bytes              INTEGER NOT NULL,
  seed_sha256             TEXT NOT NULL,
  coverage_json           TEXT NOT NULL,
  created_at_ms           INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_resume_lineage_source ON session_resume_lineage (source_ctm_session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_session_resume_lineage_path   ON session_resume_lineage (seed_path);

CREATE TABLE IF NOT EXISTS session_action_digest (
  session_id    TEXT NOT NULL,
  turn_id       TEXT NOT NULL,
  source_path   TEXT NOT NULL,
  source_size   INTEGER NOT NULL,
  started_at_ms INTEGER NOT NULL DEFAULT 0,
  ended_at_ms   INTEGER NOT NULL DEFAULT 0,
  calls_total   INTEGER NOT NULL DEFAULT 0,
  errors_total  INTEGER NOT NULL DEFAULT 0,
  output_bytes  INTEGER NOT NULL DEFAULT 0,
  digest_json   TEXT NOT NULL CHECK (length(digest_json) <= 4096),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_session_action_digest_source ON session_action_digest (source_path);
`;

function ensureSessionDurabilitySchema(db) {
  if (!db) throw new TypeError('db is required');
  db.exec(SESSION_DURABILITY_DDL);
}

function migrateToV33({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  ensureSessionDurabilitySchema(getDb());
  setSchemaVersion(33);
  log.log('[db] Schema migrated to v33 (session durability: source_archive_manifest, session_resume_lineage, session_action_digest)');
}

module.exports = { SESSION_DURABILITY_DDL, ensureSessionDurabilitySchema, migrateToV33 };
