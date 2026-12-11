'use strict';

function ensureAgentRunShadowEvidenceSchema(db) {
  if (!db?.exec) throw new TypeError('agent run shadow evidence requires a SQLite database handle');
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_run_shadow_observations (
      observation_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      authority TEXT NOT NULL,
      scenario_class TEXT NOT NULL,
      legacy_digest TEXT NOT NULL,
      candidate_digest TEXT NOT NULL,
      matched INTEGER NOT NULL CHECK (matched IN (0,1)),
      mismatch_code TEXT,
      observed_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_run_shadow_authority
      ON agent_run_shadow_observations(authority, observed_at);
    CREATE INDEX IF NOT EXISTS idx_agent_run_shadow_mismatch
      ON agent_run_shadow_observations(matched, observed_at);
  `);
}

module.exports = { ensureAgentRunShadowEvidenceSchema };
