'use strict';

const TABLE_NAME = 'session_runtime_shadow_observations';

function ensureSessionRuntimeShadowEvidenceSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('database handle is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_runtime_shadow_observations (
      observation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      authority TEXT NOT NULL,
      scenario_class TEXT NOT NULL,
      event_type TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK(sequence > 0),
      legacy_digest TEXT NOT NULL,
      runtime_digest TEXT NOT NULL,
      matched INTEGER NOT NULL CHECK(matched IN (0, 1)),
      mismatch_code TEXT,
      observed_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      UNIQUE(session_id, authority, sequence)
    );
    CREATE INDEX IF NOT EXISTS idx_session_runtime_shadow_authority_observed
      ON session_runtime_shadow_observations(authority, observed_at, observation_id);
    CREATE INDEX IF NOT EXISTS idx_session_runtime_shadow_expiry
      ON session_runtime_shadow_observations(expires_at);
  `);
}

function migrateToV19({ getEvidenceDb, setSchemaVersion, log = console } = {}) {
  if (typeof getEvidenceDb !== 'function') throw new TypeError('getEvidenceDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  ensureSessionRuntimeShadowEvidenceSchema(getEvidenceDb());
  setSchemaVersion(19);
  log.log('[db] Schema migrated to v19 (SessionRuntime durable shadow evidence)');
}

module.exports = {
  TABLE_NAME,
  ensureSessionRuntimeShadowEvidenceSchema,
  migrateToV19,
};
