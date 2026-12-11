'use strict';

// Compatibility facade kept for older API/worker call sites. Pre-upgrade rows are handled by the
// automatic versioned row-store upgrade, which verifies canonical coverage before finalization.

function findUnbackfilledSessions() {
  return [];
}

function backfillSessionContentRows() {
  return 0;
}

function backfillSessionContentRowsChunked() {
  return { written: 0, complete: true };
}

function runContentRowsBackfillSweep() {
  return { swept: 0, migrated: 0, rows: 0, reclaimed: 0, droppedLegacy: null, partial: false, remaining: 0, retired: true };
}

function findReclaimableSessions() {
  return [];
}

function reclaimRetiredBlobs() {
  return { swept: 0, reclaimed: 0, remaining: 0, retired: true };
}

function retireLegacyStores(db) {
  const dropped = [];
  for (const table of ['session_messages_fts', 'session_messages']) {
    try {
      if (db?.prepare && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        db.exec(`DROP TABLE IF EXISTS ${table}`);
        dropped.push(table);
      }
    } catch (err) {
      console.error('[retire-legacy] drop', table, 'failed:', err.message);
    }
  }
  return { dropped };
}

function getSessionRowsStatus() {
  return { total: 0, migrated: 0, remaining: 0, complete: true, reclaimable: 0, retired: true };
}

module.exports = {
  findUnbackfilledSessions,
  backfillSessionContentRows,
  backfillSessionContentRowsChunked,
  runContentRowsBackfillSweep,
  findReclaimableSessions,
  reclaimRetiredBlobs,
  retireLegacyStores,
  getSessionRowsStatus,
};
