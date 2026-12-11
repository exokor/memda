'use strict';

// v27 — purge the retired `activity_summary` kind: tool calls are of no use in
// the conversation store and must not come back.
//
// Conversation-view stored one "N tool calls: Read ×2" line per assistant
// entry, and they were the whole "page density" problem. This
// migration deletes them with their placement / outbox / import-stage shadows;
// the FTS AFTER DELETE trigger drops the text from the index. The kind stays
// in the table's CHECK so no live table is rebuilt; packages/shared/conversation-admission.js
// RETIRED_KINDS refuses it at admission and the adapter never emits it, which is
// what keeps it gone. Idempotent: a second run purges nothing.

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function _hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row && row.name === column);
}

function migrateToV27({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  const stats = { itemsPurged: 0, placementsPurged: 0, outboxPurged: 0, stagePurged: 0 };
  if (_tableExists(db, 'conversation_text_items_v2')) {
    // Foreign keys OFF for the transaction, exactly as v25 does. With them ON,
    // every deleted parent row makes SQLite verify that no child still points at
    // it, and conversation_projection_outbox_v2 (FK on stable_key) has no index
    // on stable_key, so each parent delete paid a full child scan — slow enough
    // on a live-sized store to be unusable. The children are deleted
    // FIRST below, and the scoped foreign_key_check afterwards proves the
    // result is sound instead of paying for the per-row scan.
    const foreignKeysWereOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
    if (foreignKeysWereOn) db.pragma('foreign_keys = OFF');
    try {
      const run = db.transaction(() => {
        const doomed = "SELECT stable_key FROM conversation_text_items_v2 WHERE kind='activity_summary'";
        if (_tableExists(db, 'conversation_projection_outbox_v2')) {
          stats.outboxPurged = db.prepare(`DELETE FROM conversation_projection_outbox_v2 WHERE stable_key IN (${doomed})`).run().changes;
        }
        if (_tableExists(db, 'conversation_item_placement_v2')) {
          stats.placementsPurged = db.prepare(`DELETE FROM conversation_item_placement_v2 WHERE stable_key IN (${doomed})`).run().changes;
        }
        stats.itemsPurged = db.prepare("DELETE FROM conversation_text_items_v2 WHERE kind='activity_summary'").run().changes;
        if (_tableExists(db, 'conversation_import_stage_v2') && _hasColumn(db, 'conversation_import_stage_v2', 'kind')) {
          stats.stagePurged = db.prepare("DELETE FROM conversation_import_stage_v2 WHERE kind='activity_summary'").run().changes;
        }
        for (const child of ['conversation_item_placement_v2', 'conversation_projection_outbox_v2']) {
          if (!_tableExists(db, child)) continue;
          const violations = db.prepare(`PRAGMA foreign_key_check(${child})`).all();
          if (violations.length) throw new Error(`v27 purge left ${violations.length} foreign-key violation(s) in ${child}`);
        }
      });
      run.immediate ? run.immediate() : run();
    } finally {
      if (foreignKeysWereOn) db.pragma('foreign_keys = ON');
    }
  }
  setSchemaVersion(27);
  log.log(`[db] Schema migrated to v27 (activity_summary purged: items=${stats.itemsPurged} `
    + `placements=${stats.placementsPurged} outbox=${stats.outboxPurged} stage=${stats.stagePurged})`);
  return stats;
}

module.exports = { migrateToV27 };
