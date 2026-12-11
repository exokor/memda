'use strict';

// v32 — re-derive conversation_turn_index_v2 under the corrected compaction rule: a turn is
// 'compaction' only when its prompt IS the compact command; a human turn that merely CONTAINS an
// automatic-compaction summary stays 'human'. Same shape as v31: the set-based rebuild (lib/conversation-turn-index.js
// backfillTurnIndex) is injected by db.js so this file stays a leaf. Idempotent.

function migrateToV32({ getDb, setSchemaVersion, backfill, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  if (typeof backfill !== 'function') throw new TypeError('backfill is required');
  const stats = backfill(getDb());
  setSchemaVersion(32);
  log.log(`[db] Schema migrated to v32 (turn index re-derived under the compaction rule: sessions=${stats.sessions} turns=${stats.turns})`);
  return stats;
}

module.exports = { migrateToV32 };
