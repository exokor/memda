'use strict';

// v26 — conversation turn ownership repair (a post-landing defect).
//
// Between v25 and this migration the ingest lane filed every non-human row
// under the session's NEWEST human prompt at ingest time
// (lib/transcript-store.js, the former `_latestHumanTurnId` carry). A subagent
// transcript that ran under the first prompt but was ingested after a later
// prompt landed -- or any main-transcript slice whose prompt row lagged behind
// its subagent files -- therefore claimed the wrong turn. The renderer groups
// by turn_id, so a turn's final answer showed up detached from its prompt, and
// rows from earlier turns interleaved with the latest one.
//
// The ingest lane now resolves ownership by placement position (the newest
// stored human prompt that precedes the row). This migration applies the SAME
// rule -- v25's set-based walk -- once over the live table, so stored rows and
// newly ingested rows agree. Idempotent: a second run changes nothing.

const { rederiveTurnOwnership } = require('./v25-conversation-provenance');

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function _hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row && row.name === column);
}

function migrateToV26({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  const stats = { turnsRederived: 0 };
  const canWalk = _tableExists(db, 'conversation_text_items_v2')
    && _tableExists(db, 'conversation_item_placement_v2')
    && _hasColumn(db, 'conversation_text_items_v2', 'provenance');
  if (canWalk) {
    const run = db.transaction(() => {
      stats.turnsRederived = rederiveTurnOwnership(db, 'conversation_text_items_v2');
    });
    run.immediate ? run.immediate() : run();
  }
  setSchemaVersion(26);
  log.log(`[db] Schema migrated to v26 (conversation turn ownership by position: turnsRederived=${stats.turnsRederived}`
    + `${canWalk ? '' : '; item store absent or pre-v25, nothing to walk'})`);
  return stats;
}

module.exports = { migrateToV26 };
