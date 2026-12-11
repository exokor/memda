'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-write-lock-stats-'));
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  tempDb.cloneDb(dir, { name: "wl.db", dbModule: db });
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('getWriteLockStats aggregates writes by label with hold percentiles', () => {
  // Start from a clean window (initDb itself ran schema writes).
  db.resetWriteLockStats();
  const d = db.getDb();
  d.exec('CREATE TABLE wl_items (id INTEGER PRIMARY KEY, n TEXT)'); // 1 'exec'
  for (let i = 0; i < 5; i += 1) {
    d.prepare('INSERT INTO wl_items (n) VALUES (?)').run('x' + i); // 5 'statement'
  }
  const txn = d.transaction(() => {
    // inner write is reentrant under the held transaction lock -> no extra event
    d.prepare('INSERT INTO wl_items (n) VALUES (?)').run('txn');
  });
  txn(); // 1 'transaction'

  const stats = db.getWriteLockStats();
  assert.equal(typeof stats.thread, 'number');
  assert.equal(stats.acquires, 7, 'exec + 5 statements + 1 transaction');
  assert.equal(stats.busy, 0);
  assert.ok(stats.hold.p50, 'hold p50 bucket is reported');
  assert.ok(stats.hold.p95, 'hold p95 bucket is reported');

  const byLabel = Object.fromEntries(stats.topLabelsByHold.map((l) => [l.label, l]));
  assert.equal(byLabel.statement.acquires, 5);
  assert.equal(byLabel.transaction.acquires, 1);
  assert.equal(byLabel.exec.acquires, 1);
  // topLabelsByHold is sorted by total hold time (most likely culprit first).
  const holdSums = stats.topLabelsByHold.map((l) => l.holdSumMs);
  for (let i = 1; i < holdSums.length; i += 1) {
    assert.ok(holdSums[i - 1] >= holdSums[i], 'labels sorted by descending hold time');
  }
});

test('resetWriteLockStats returns the prior snapshot and clears counters', () => {
  db.resetWriteLockStats();
  const d = db.getDb();
  d.prepare('INSERT INTO wl_items (n) VALUES (?)').run('again');
  d.prepare('INSERT INTO wl_items (n) VALUES (?)').run('more');

  const prev = db.resetWriteLockStats();
  assert.equal(prev.acquires, 2, 'reset returns the window that just ended');
  const fresh = db.getWriteLockStats();
  assert.equal(fresh.acquires, 0, 'counters cleared after reset');
  assert.equal(fresh.busy, 0);
  assert.deepEqual(fresh.topLabelsByHold, []);
});
