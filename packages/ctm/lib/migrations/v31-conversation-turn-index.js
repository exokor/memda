'use strict';

// v31 — conversation_turn_index_v2 + one set-based backfill pass per session
// (conversation-view turn-addressed history). This change was first numbered "v28";
// v28 (review_repos), v29 (usage accounting) and main's v30 were taken first, so the
// ladder slot is v31. The backfill itself (FK OFF around the transaction, scoped
// foreign_key_check, as v26/v27 do) is lib/conversation-turn-index.js backfillTurnIndex,
// injected by db.js so this file stays the DDL leaf. Idempotent.

const TURN_INDEX_DDL = `
CREATE TABLE IF NOT EXISTS conversation_turn_index_v2 (
  session_id          TEXT    NOT NULL,
  turn_id             TEXT    NOT NULL,
  kind                TEXT    NOT NULL CHECK (kind IN ('human','compaction','clear','setup')),
  first_position_key  TEXT    NOT NULL,
  last_position_key   TEXT    NOT NULL,
  prompt_stable_key   TEXT,
  row_count           INTEGER NOT NULL DEFAULT 0,
  byte_count          INTEGER NOT NULL DEFAULT 0,
  started_at_ms       INTEGER NOT NULL DEFAULT 0,
  ended_at_ms         INTEGER NOT NULL DEFAULT 0,
  updated_at_ms       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, turn_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_turn_index_v2_session_pos
  ON conversation_turn_index_v2 (session_id, first_position_key);
`;

function ensureTurnIndexSchema(db) {
  if (!db) throw new TypeError('db is required');
  db.exec(TURN_INDEX_DDL);
}

function migrateToV31({ getDb, setSchemaVersion, backfill, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  if (typeof backfill !== 'function') throw new TypeError('backfill is required');
  const stats = backfill(getDb());
  setSchemaVersion(31);
  log.log(`[db] Schema migrated to v31 (conversation turn index: sessions=${stats.sessions} turns=${stats.turns})`);
  return stats;
}

module.exports = { TURN_INDEX_DDL, ensureTurnIndexSchema, migrateToV31 };
