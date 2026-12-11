'use strict';

// v61..v64 (conversation memory) — the registry entries db.js's `_defaultMigrationSteps` used to
// declare inline. db.js is at its file-size freeze, so the adjacent group moved here verbatim: the
// three step bodies and their rationale, with the relative module paths adjusted for this directory.
//
// The factory is called with db.js's OWN `dbFor` and `setSchemaVersion`, so every step still runs on
// the same handle/file and stamps through the same writer, and every entry is still a LAZY arrow:
// nothing is required or executed until the version actually runs.

/**
 * The v61..v64 conversation-memory registry entries, as db.js declares them.
 *
 * @param {{ dbFor: (tableName: string) => object, setSchemaVersion: (version: number) => void }} deps
 *   db.js's own domain-resolving handle accessor and schema-version writer.
 * @returns {Record<string, () => unknown>} the `61`, `63`, `64` step object (main's v62 is the
 *   queue-session-origin migration and stays in db.js — see the entries below).
 */
function createConversationMemorySteps({ dbFor, setSchemaVersion }) {
  return {
    // v61: the conversation-item
    // change clock — three additive tables + one index, declared by the migration instead of the
    // store's own DDL (the store is a ratcheted lazy store; lib/migrations/** is sanctioned). The
    // clock is stamped in the same transaction as conversation_text_items_v2, a 'firehose' table, so
    // this migration hands the same handle/file as the text table.
    61: () => require('./v61-conversation-item-clock').migrateToV61({ getDb: () => dbFor('conversation_text_items_v2'), setSchemaVersion }),
    // v63:
    // the CTM prompt-origin journal + its per-generation coverage ledger -- two additive 'core'
    // tables and one index, no prompt text. Declared by the migration rather than by a store's own
    // lazy DDL so a fresh install, a migrated install and the column-classes fresh build converge on
    // the same schema. Idempotent (every statement is IF NOT EXISTS). Renumbered from the source
    // branch's 62: main already registered v62 for queue-session-origin, and main's 62 is preserved.
    63: () => require('./v62-prompt-origin').migrateToV62({ getDb: () => dbFor('ctm_prompt_origins'), setSchemaVersion, nextVersion: 63 }),
    // v64 (persistence substep, packages/agent):
    // canonical source custody — one additive column (authority_json, '' = unknown) plus the guarded
    // non-unique expression index the bounded window read scans. conversation_text_items_v2 is a
    // 'firehose' table, so this migration hands the same handle/file as the text table (the v61
    // precedent); the store's own ensure reaches the SAME DDL function, so fresh and migrated
    // databases cannot drift. Idempotent (PRAGMA-guarded ADD COLUMN + CREATE INDEX IF NOT EXISTS).
    // Renumbered from the source branch's 63 for the same reason as v63 above.
    64: () => require('./v63-conversation-origin-custody').migrateToV63({ getDb: () => dbFor('conversation_text_items_v2'), setSchemaVersion, nextVersion: 64 }),
  };
}

module.exports = { createConversationMemorySteps };
