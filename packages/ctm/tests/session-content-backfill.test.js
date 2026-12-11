'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const bf = require('../lib/session-content-backfill');

test('retired content-backfill facade is a no-op', () => {
  const db = new Database(':memory:');
  try {
    assert.deepEqual(bf.findUnbackfilledSessions(db, 100), []);
    assert.equal(bf.backfillSessionContentRows(db, 'x', () => 1), 0);
    assert.deepEqual(bf.backfillSessionContentRowsChunked(db, 'x', {}), { written: 0, complete: true });
    assert.deepEqual(bf.findReclaimableSessions(db, 100), []);
    assert.deepEqual(bf.reclaimRetiredBlobs(db), { swept: 0, reclaimed: 0, remaining: 0, retired: true });
    assert.deepEqual(bf.getSessionRowsStatus(db), { total: 0, migrated: 0, remaining: 0, complete: true, reclaimable: 0, retired: true });
    assert.deepEqual(bf.runContentRowsBackfillSweep(db, () => 1), {
      swept: 0,
      migrated: 0,
      rows: 0,
      reclaimed: 0,
      droppedLegacy: null,
      partial: false,
      remaining: 0,
      retired: true,
    });
  } finally {
    db.close();
  }
});

test('retireLegacyStores still drops redundant legacy message indexes', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE session_messages (id INTEGER PRIMARY KEY, ctm_session_id TEXT);
      CREATE TABLE session_messages_fts (content TEXT);
    `);
    const result = bf.retireLegacyStores(db);
    assert.deepEqual(result.dropped.sort(), ['session_messages', 'session_messages_fts'].sort());
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_messages'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_messages_fts'").get(), undefined);
  } finally {
    db.close();
  }
});
