'use strict';

// v97: INDEX the assistant-finals window Memda's AI-paste shingle index reads
// newest-first. The rebuild's worker issues
//
//   SELECT text, created_at_ms FROM conversation_text_items_v2
//    WHERE kind='assistant_final' AND created_at_ms > ? ORDER BY created_at_ms DESC LIMIT ?
//
// and the pack/check's getAgentTextIndex asks the same shape over a 30-day window. With only the two
// session_id-led keys a CREATE TABLE copy of this table carries (conversation_text_items_v2_session_turn,
// conversation_text_items_v2_session_digest), that statement is a `SCAN conversation_text_items_v2`
// plus `USE TEMP B-TREE FOR ORDER BY` over every row of EVERY kind — a full scan of the store that
// costs seconds on Memda's only event-loop thread. The partial
// `(created_at_ms) WHERE kind='assistant_final'` index turns it into a range seek over assistant
// finals alone, and the index order also serves the `ORDER BY created_at_ms DESC LIMIT ?`, so no temp
// sort remains (`SEARCH ... USING INDEX conversation_text_items_v2_assistant_final_time`).
//
// Moved here from lib/conversation-store-v2.js's CONVERSATION_ITEM_INDEXES_DDL: that file is a
// ratcheted lazy store sitting at its ddl-outside-runner-lint ceiling, so adding this statement
// there pushed its DDL count over the ceiling. The index now runs on every boot through the
// ensures catalog below (the same fix pattern used by schema-indexes.js).
//
// ENSURE-ONLY, LIKE v91/v92/v93/v94/v95/v96 (the CTM numbered ladder is frozen at v61,
// packages/shared/release-schema.json `domains.ctm.versions`): this module's caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog, label `assistant-final-time-index`), on the same
// flip-aware handle `conversation_text_items_v2` lives on (lib/db-domain-tables.js classifies it
// 'firehose'). One `CREATE INDEX IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// NO-OP WHEN `conversation_text_items_v2` IS ABSENT (the v94/v96 pattern). This table IS created at
// boot — db/parts/07-apply-sync.js#_createTablesInner calls ensureConversationStoreV2 before the
// runner reaches migrateSchemaIfNeeded() — so this ensure normally meets it present; the presence
// guard is defensive (a handle on a different domain file, or a caller that runs the ensure alone)
// and keeps an unguarded `CREATE INDEX ... ON conversation_text_items_v2` from throwing
// `no such table` and halting the boot ensures catalog.
//
// NOT AN EXPRESSION INDEX: `created_at_ms` is a plain column and the `WHERE kind='assistant_final'`
// literal cannot raise on row content, so no swallow-and-report guard is needed (the v96 reasoning).

// ONE literal (never concatenated): the boot catalog and the migrate-column-classes guards read the
// DDL text out of this file, and this is the whole contract — copied exactly.
const ASSISTANT_FINAL_TIME_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS conversation_text_items_v2_assistant_final_time
  ON conversation_text_items_v2(created_at_ms) WHERE kind='assistant_final';`;

/**
 * Ensure the `conversation_text_items_v2(created_at_ms) WHERE kind='assistant_final'` partial index
 * exists on the caller's handle. Idempotent: the `CREATE INDEX IF NOT EXISTS` statement is a no-op on
 * a second call.
 *
 * A handle that has no `conversation_text_items_v2` table is left untouched: there is nothing to
 * index, and an unguarded `CREATE INDEX ... ON conversation_text_items_v2` would throw `no such
 * table` and halt the boot ensures catalog.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureAssistantFinalTimeIndex({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const present = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_text_items_v2'",
  ).get();
  if (!present) return db;
  db.exec(ASSISTANT_FINAL_TIME_INDEX_DDL);
  return db;
}

module.exports = {
  ensureAssistantFinalTimeIndex,
  ASSISTANT_FINAL_TIME_INDEX_DDL,
};
