'use strict';

// v37 — conversation_turn_index_v2 gains kind 'clear' (usage task grouping: a /clear
// command echo is a hard divider beside /compact). The kind CHECK constraint cannot be altered
// in place, and the table is purely derived (written only by lib/conversation-turn-index.js
// from the visible items x placement join), so: drop it, recreate it from the v31 DDL (which
// now lists 'clear'), and re-derive every session via the injected backfill. Idempotent.

function migrateToV37({ getDb, setSchemaVersion, backfill, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  if (typeof backfill !== 'function') throw new TypeError('backfill is required');
  const db = getDb();
  db.exec('DROP TABLE IF EXISTS conversation_turn_index_v2');
  const stats = backfill(db);
  setSchemaVersion(37);
  log.log(`[db] Schema migrated to v37 (turn index gains the clear kind: sessions=${stats.sessions} turns=${stats.turns})`);
  return stats;
}

module.exports = { migrateToV37 };
