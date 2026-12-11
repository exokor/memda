'use strict';

// v61: the conversation-item
// change clock — the tables behind lib/conversation-item-clock.js.
//
// Three tables and one index:
//   conversation_item_clock  one row per admitted/corrected/deleted item, addressed by
//                            (origin_instance_id, origin_seq) — the compacted log the sync feed
//                            (lib/conversation-sync.js) serves as a version vector.
//   conversation_vv          the "seen through" watermark per origin.
//   conversation_local_seq   this host's monotonic local-sequence allocator.
//
// WHERE THESE LIVE. They were declared inline by lib/conversation-store-v2.js's
// ensureConversationStoreV2, but that module is a ratcheted lazy store whose DDL ceiling is frozen
// (packages/ctm/lint/ddl-outside-runner.config.json), while lib/migrations/** is sanctioned
// — so the tables move here, exactly as v31's turn index moved to lib/migrations/v31-*.js (which
// lib/conversation-turn-index.js still reaches for a fresh install). The store keeps reaching THIS
// DDL on its own boot path through ensureConversationItemClockSchema below, so a bare in-memory
// store, a fresh database and a migrated database all converge on the same schema.
//
// DOMAIN. conversation_text_items_v2 is classified 'firehose' (lib/db-domain-tables.js), and the
// clock is stamped in the same transaction as the text row it addresses, so the ladder entry hands
// this migration dbFor('conversation_text_items_v2') — the same handle, and therefore the same
// database file, as the text table.
//
// Idempotent by construction: every statement is IF NOT EXISTS, so a re-run of the ladder body (a
// restored snapshot, a partially upgraded file, or a database that already took this step) writes
// nothing.

const CONVERSATION_CLOCK_DDL = `
    CREATE TABLE IF NOT EXISTS conversation_item_clock (
      stable_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL,
      origin_seq INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_conv_item_clock_origin
      ON conversation_item_clock(origin_instance_id, origin_seq);

    CREATE TABLE IF NOT EXISTS conversation_vv (
      origin_instance_id TEXT PRIMARY KEY,
      max_seq INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_local_seq (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      next_seq INTEGER NOT NULL
    );
`;

// The idempotent schema ensure. Called by the v61 ladder step AND by
// lib/conversation-store-v2.js's ensureConversationStoreV2, so a store opened outside the ladder
// still has the clock tables its writer stamps.
function ensureConversationItemClockSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(CONVERSATION_CLOCK_DDL);
  return db;
}

function migrateToV61({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  ensureConversationItemClockSchema({ getDb });
  setSchemaVersion(61);
  log.log('[db] Schema migrated to v61 (conversation item clock: conversation_item_clock, conversation_vv, conversation_local_seq)');
}

module.exports = { migrateToV61, ensureConversationItemClockSchema, CONVERSATION_CLOCK_DDL };
