'use strict';

// session_conversations is retired in fresh databases. Historical blob reclaim
// is covered by session-conversations-retirement.test.js; this file now pins the
// compatibility facade that older scheduler/API call sites still invoke.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

let tmp, db, bf;

test.before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reclaim-')));
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  bf = require('../lib/session-content-backfill');
});

test.after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('fresh databases keep session_conversations retired', () => {
  const row = db.getDb()
    .prepare("SELECT value FROM settings WHERE key = 'session_conversations.retired'")
    .get();
  const legacy = db.getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_conversations'")
    .get();
  assert.equal(row?.value, '1');
  assert.equal(legacy, undefined);
});

test('session-content-backfill facade is a no-op after blob retirement', () => {
  assert.deepEqual(bf.findUnbackfilledSessions(db.getDb(), 100), []);
  assert.deepEqual(bf.findReclaimableSessions(db.getDb(), 100), []);
  assert.deepEqual(bf.backfillSessionContentRows(db.getDb(), 'missing'), 0);
  assert.deepEqual(bf.backfillSessionContentRowsChunked(db.getDb(), 'missing'), { written: 0, complete: true });
  assert.deepEqual(bf.reclaimRetiredBlobs(db.getDb(), { limit: 100 }), {
    swept: 0,
    reclaimed: 0,
    remaining: 0,
    retired: true,
  });
  assert.deepEqual(bf.runContentRowsBackfillSweep(db.getDb(), null, { limit: 100 }), {
    swept: 0,
    migrated: 0,
    rows: 0,
    reclaimed: 0,
    droppedLegacy: null,
    partial: false,
    remaining: 0,
    retired: true,
  });
});
