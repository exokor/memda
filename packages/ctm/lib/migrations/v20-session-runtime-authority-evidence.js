'use strict';

const TABLE_NAME = 'session_runtime_authority_observations';

function ensureSessionRuntimeAuthorityEvidenceSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('database handle is required');
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_runtime_authority_observations (' +
      'observation_id TEXT PRIMARY KEY,' +
      'episode_id TEXT NOT NULL,' +
      'session_id TEXT NOT NULL,' +
      'viewer_key_digest TEXT NOT NULL,' +
      'authority TEXT NOT NULL,' +
      'scenario_class TEXT NOT NULL,' +
      'event_type TEXT NOT NULL,' +
      'sequence INTEGER NOT NULL CHECK(sequence > 0),' +
      'control_contract TEXT NOT NULL,' +
      'candidate_contract TEXT NOT NULL,' +
      'candidate_build_sha TEXT NOT NULL,' +
      'control_digest TEXT,' +
      'candidate_digest TEXT,' +
      "comparison_disposition TEXT NOT NULL CHECK(comparison_disposition IN ('comparable','not_applicable','incomplete'))," +
      "outcome TEXT NOT NULL CHECK(outcome IN ('match','mismatch','candidate_error','control_error','not_applicable'))," +
      'mismatch_code TEXT,' +
      'critical_failure_count INTEGER NOT NULL DEFAULT 0 CHECK(critical_failure_count >= 0),' +
      "stage TEXT NOT NULL CHECK(stage IN ('candidate','rollback','post-deletion'))," +
      'observed_at TEXT NOT NULL,' +
      'expires_at TEXT NOT NULL,' +
      'UNIQUE(session_id, authority, candidate_build_sha, sequence)' +
    ');' +
    'CREATE INDEX IF NOT EXISTS idx_session_runtime_authority_build_observed ' +
      'ON session_runtime_authority_observations(authority, candidate_contract, candidate_build_sha, observed_at, observation_id);' +
    'CREATE INDEX IF NOT EXISTS idx_session_runtime_authority_expiry ' +
      'ON session_runtime_authority_observations(expires_at);',
  );
}

function migrateToV20({ getEvidenceDb, setSchemaVersion, log = console } = {}) {
  if (typeof getEvidenceDb !== 'function') throw new TypeError('getEvidenceDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  ensureSessionRuntimeAuthorityEvidenceSchema(getEvidenceDb());
  setSchemaVersion(20);
  log.log('[db] Schema migrated to v20 (build-bound SessionRuntime authority evidence)');
}

module.exports = {
  TABLE_NAME,
  ensureSessionRuntimeAuthorityEvidenceSchema,
  migrateToV20,
};
