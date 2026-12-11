'use strict';

// The coordinator's replica freshness read surface, unit tier.
//
// Every claim below names its own test:
// → ' an offline box still lists its five DBs, age_ms grows with nowMs, and each row
// carries the last pass's outcome'
// → ' a box with only three state rows lists the other two as missing'
// → ' every freshness value is integer ms — no TEXT datetime is read or written'
// → 'openReplica opens read-only: a write through the handle throws'
// → 'openReplica refuses a non-uuid box and a db name outside REPLICA_DBS (no traversal)'
//
// All fixtures are synthetic: fake uuids (aaaaaaaa-…), ids like ctm-test-laptop-v1 and names like
// test-box-a. Nothing here touches a live home, a network or a port; the ledger is an in-memory
// better-sqlite3 handle and replica files live under os.tmpdir() only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const read = require('../lib/box-replica-read');
const { listReplicas, openReplica, REPLICA_DBS } = read;

const BOX_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const BOX_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const NOW = 1763769600000; // 2025-11-22T00:00:00Z in integer ms (= Fri Nov 21, 4:00 PM PT)

/** A fresh temp dir under os.tmpdir(); removed on process exit. */
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-replica-read-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  return dir;
}

/** The `box_db_replica_state` DDL the test fixture uses in place of the earlier migration. */
const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS box_db_replica_state (
  box_uuid TEXT NOT NULL,
  db_name TEXT NOT NULL,
  db_uuid TEXT NOT NULL,
  generation INTEGER NOT NULL,
  snapshot_sha TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  page_size INTEGER NOT NULL,
  snapshot_at_ms INTEGER NOT NULL,
  applied_at_ms INTEGER NOT NULL,
  pages_sent INTEGER NOT NULL,
  bytes_sent INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied','unchanged','refused','failed')),
  error_code TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (box_uuid, db_name)
)`;

/**
 * An in-memory coordinator core handle carrying the ledger plus the name source
 * (`pool_box_ids` → `machines.display_name`). No file, no migration ladder.
 */
function coreHandle({ ledgerRows = [], names = [] } = {}) {
  const db = new Database(':memory:');
  db.exec(LEDGER_DDL);
  db.exec('CREATE TABLE machines (instance_id TEXT PRIMARY KEY, display_name TEXT)');
  db.exec('CREATE TABLE pool_box_ids (instance_id TEXT PRIMARY KEY, box_uuid TEXT NOT NULL, source TEXT NOT NULL, proven_at_ms INTEGER NOT NULL)');
  const insName = db.prepare('INSERT INTO machines (instance_id, display_name) VALUES (?, ?)');
  const insPool = db.prepare('INSERT INTO pool_box_ids (instance_id, box_uuid, source, proven_at_ms) VALUES (?, ?, ?, ?)');
  for (const n of names) { insName.run(n.instanceId, n.displayName); insPool.run(n.instanceId, n.boxUuid, 'declared', NOW); }
  const insRow = db.prepare(`INSERT INTO box_db_replica_state
    (box_uuid, db_name, db_uuid, generation, snapshot_sha, page_count, page_size, snapshot_at_ms, applied_at_ms, pages_sent, bytes_sent, outcome, error_code)
    VALUES (@box_uuid, @db_name, @db_uuid, @generation, @snapshot_sha, @page_count, @page_size, @snapshot_at_ms, @applied_at_ms, @pages_sent, @bytes_sent, @outcome, @error_code)`);
  for (const row of ledgerRows) {
    insRow.run({
      box_uuid: row.box_uuid, db_name: row.db_name, db_uuid: row.db_uuid, generation: row.generation ?? 1,
      snapshot_sha: row.snapshot_sha ?? 'sha-test', page_count: row.page_count ?? 10, page_size: row.page_size ?? 4096,
      snapshot_at_ms: row.snapshot_at_ms, applied_at_ms: row.applied_at_ms ?? row.snapshot_at_ms + 5,
      pages_sent: row.pages_sent ?? 0, bytes_sent: row.bytes_sent ?? 0, outcome: row.outcome ?? 'applied',
      error_code: row.error_code ?? '',
    });
  }
  return db;
}

test('an offline box still lists its five DBs, age_ms grows with nowMs, and each row carries the last pass\'s outcome', async () => {
  const oldSnapshot = NOW - 6 * 60 * 1000; // 6 min ago: no new pass, the box is "offline"
  const db = coreHandle({
    names: [{ instanceId: 'ctm-test-laptop-v1', displayName: 'test-box-a', boxUuid: BOX_A }],
    ledgerRows: [
      { box_uuid: BOX_A, db_name: 'core.db', db_uuid: 'dddddddd-0000-4000-8000-000000000001', snapshot_at_ms: oldSnapshot, pages_sent: 3, bytes_sent: 4096, outcome: 'applied' },
      { box_uuid: BOX_A, db_name: 'task-manager.db', db_uuid: 'dddddddd-0000-4000-8000-000000000002', snapshot_at_ms: oldSnapshot, outcome: 'unchanged' },
      { box_uuid: BOX_A, db_name: 'memda-brain.db', db_uuid: 'dddddddd-0000-4000-8000-000000000003', snapshot_at_ms: oldSnapshot, outcome: 'refused', error_code: 'hash_mismatch' },
      { box_uuid: BOX_A, db_name: 'usage.db', db_uuid: 'dddddddd-0000-4000-8000-000000000004', snapshot_at_ms: oldSnapshot, outcome: 'failed', error_code: 'disk_floor' },
      { box_uuid: BOX_A, db_name: 'telemetry.db', db_uuid: 'dddddddd-0000-4000-8000-000000000005', snapshot_at_ms: oldSnapshot, outcome: 'applied' },
    ],
  });
  const rows = await listReplicas({ db, dataDir: tmpDir(), nowMs: NOW });
  assert.equal(rows.length, REPLICA_DBS.length, 'all five DBs are listed');
  assert.deepEqual(rows.map((r) => r.db_name), [...REPLICA_DBS], 'in REPLICA_DBS order');
  const byName = new Map(rows.map((r) => [r.db_name, r]));
  assert.equal(byName.get('core.db').box_name, 'test-box-a');
  assert.equal(byName.get('core.db').outcome, 'applied');
  assert.equal(byName.get('memda-brain.db').outcome, 'refused');
  assert.equal(byName.get('memda-brain.db').error_code, 'hash_mismatch');
  assert.equal(byName.get('usage.db').outcome, 'failed');
  // Age_ms is exactly nowMs − snapshot_at_ms and grows as the read clock moves on.
  assert.equal(byName.get('core.db').age_ms, 6 * 60 * 1000);
  const later = await listReplicas({ db, dataDir: tmpDir(), nowMs: NOW + 60 * 1000 });
  assert.equal(later.find((r) => r.db_name === 'core.db').age_ms, 7 * 60 * 1000, 'age grows with nowMs');
  db.close();
});

test('a box with only three state rows lists the other two as missing (the red line)', async () => {
  const db = coreHandle({
    names: [{ instanceId: 'ctm-test-laptop-v1', displayName: 'test-box-a', boxUuid: BOX_A }],
    ledgerRows: [
      { box_uuid: BOX_A, db_name: 'core.db', db_uuid: 'dddddddd-0000-4000-8000-000000000001', snapshot_at_ms: NOW - 1000 },
      { box_uuid: BOX_A, db_name: 'task-manager.db', db_uuid: 'dddddddd-0000-4000-8000-000000000002', snapshot_at_ms: NOW - 1000 },
      { box_uuid: BOX_A, db_name: 'usage.db', db_uuid: 'dddddddd-0000-4000-8000-000000000004', snapshot_at_ms: NOW - 1000 },
    ],
  });
  const rows = await listReplicas({ db, dataDir: tmpDir(), nowMs: NOW });
  assert.equal(rows.length, 5);
  const missing = rows.filter((r) => r.outcome === 'missing').map((r) => r.db_name).sort();
  assert.deepEqual(missing, ['memda-brain.db', 'telemetry.db'], 'the two absent rows are NAMED missing, never dropped');
  for (const row of rows.filter((r) => r.outcome === 'missing')) {
    assert.equal(row.as_of_ms, null);
    assert.equal(row.age_ms, null);
    assert.equal(row.db_uuid, '');
  }
  db.close();
});

test('a second box with its own name is listed independently', async () => {
  const db = coreHandle({
    names: [
      { instanceId: 'ctm-test-laptop-v1', displayName: 'test-box-a', boxUuid: BOX_A },
      { instanceId: 'ctm-test-laptop-v2', displayName: 'test-box-b', boxUuid: BOX_B },
    ],
    ledgerRows: [
      { box_uuid: BOX_A, db_name: 'core.db', db_uuid: 'd1', snapshot_at_ms: NOW - 500 },
      { box_uuid: BOX_B, db_name: 'core.db', db_uuid: 'd2', snapshot_at_ms: NOW - 900 },
    ],
  });
  const rows = await listReplicas({ db, dataDir: tmpDir(), nowMs: NOW });
  assert.equal(rows.length, 10, 'two boxes × five DBs');
  assert.equal(rows.find((r) => r.box_uuid === BOX_A).box_name, 'test-box-a');
  assert.equal(rows.find((r) => r.box_uuid === BOX_B).box_name, 'test-box-b');
  db.close();
});

test('every freshness value is integer ms — no TEXT datetime is read or written', async () => {
  const snapshot = NOW - 1234;
  const db = coreHandle({
    names: [{ instanceId: 'ctm-test-laptop-v1', displayName: 'test-box-a', boxUuid: BOX_A }],
    ledgerRows: [
      { box_uuid: BOX_A, db_name: 'core.db', db_uuid: 'dddddddd-0000-4000-8000-000000000001', snapshot_at_ms: snapshot, applied_at_ms: NOW - 1200, page_count: 12, page_size: 4096 },
    ],
  });
  const rows = await listReplicas({ db, dataDir: tmpDir(), nowMs: NOW });
  const core = rows.find((r) => r.db_name === 'core.db');
  for (const key of ['as_of_ms', 'applied_at_ms', 'age_ms', 'page_count', 'page_size', 'pages_sent', 'bytes_sent', 'generation']) {
    assert.equal(typeof core[key], 'number', `${key} is a number, not a TEXT datetime`);
    assert.ok(Number.isInteger(core[key]), `${key} is an integer`);
  }
  assert.equal(core.as_of_ms, snapshot);
  assert.equal(core.applied_at_ms, NOW - 1200);
  assert.equal(core.age_ms, 1234);
  // The ledger's raw column IS the integer: a row written with a TEXT datetime is rejected by the
  // fixture's own CHECK-free schema only if the reader coerced it, so prove an integer round-trips.
  const stored = db.prepare('SELECT snapshot_at_ms AS v FROM box_db_replica_state WHERE db_name = ?').get('core.db');
  assert.equal(typeof stored.v, 'number');
  assert.equal(stored.v, snapshot);
  db.close();
});

test('replica file presence and byte length are reported per (box, db)', async () => {
  const dir = tmpDir();
  const replicaDir = path.join(dir, 'box-replicas', BOX_A);
  fs.mkdirSync(replicaDir, { recursive: true });
  fs.writeFileSync(path.join(replicaDir, 'core.db'), Buffer.alloc(2048, 7));
  const db = coreHandle({
    names: [{ instanceId: 'ctm-test-laptop-v1', displayName: 'test-box-a', boxUuid: BOX_A }],
    ledgerRows: [{ box_uuid: BOX_A, db_name: 'core.db', db_uuid: 'd1', snapshot_at_ms: NOW - 1000 }],
  });
  const rows = await listReplicas({ db, dataDir: dir, nowMs: NOW });
  const present = rows.find((r) => r.db_name === 'core.db');
  const absent = rows.find((r) => r.db_name === 'task-manager.db');
  assert.equal(present.file_present, true);
  assert.equal(present.file_bytes, 2048);
  assert.equal(absent.file_present, false);
  assert.equal(absent.file_bytes, 0);
  db.close();
});

test('openReplica opens read-only: a write through the handle throws', () => {
  const dir = tmpDir();
  const replicaDir = path.join(dir, 'box-replicas', BOX_A);
  fs.mkdirSync(replicaDir, { recursive: true });
  const file = path.join(replicaDir, 'core.db');
  const seed = new Database(file);
  seed.exec('CREATE TABLE t (a INTEGER)');
  seed.prepare('INSERT INTO t (a) VALUES (1)').run();
  seed.close();

  const handle = openReplica(BOX_A, 'core.db', { dataDir: dir });
  try {
    assert.equal(handle.prepare('SELECT count(*) AS n FROM t').get().n, 1, 'the replica is readable');
    assert.throws(() => handle.prepare('INSERT INTO t (a) VALUES (2)').run(), 'a write through the read-only handle throws');
  } finally {
    handle.close();
  }
  // The file is untouched by the refused write.
  const check = new Database(file, { readonly: true });
  try { assert.equal(check.prepare('SELECT count(*) AS n FROM t').get().n, 1); } finally { check.close(); }
});

test('openReplica refuses a non-uuid box and a db name outside REPLICA_DBS (no traversal)', () => {
  const dir = tmpDir();
  const replicaDir = path.join(dir, 'box-replicas', BOX_A);
  fs.mkdirSync(replicaDir, { recursive: true });
  const seed = new Database(path.join(replicaDir, 'core.db'));
  seed.exec('CREATE TABLE t (a INTEGER)');
  seed.close();

  for (const bad of ['../', '../../etc', 'not-a-uuid', '', BOX_A + '/../..']) {
    assert.throws(() => openReplica(bad, 'core.db', { dataDir: dir }), (e) => e.code === 'invalid_box_uuid', `refuses box "${bad}"`);
  }
  for (const bad of ['../core.db', 'secrets.db', 'core.db/../../x', '']) {
    assert.throws(() => openReplica(BOX_A, bad, { dataDir: dir }), (e) => e.code === 'unknown_db', `refuses db "${bad}"`);
  }
});

test('listReplicas on a coordinator with no ledger yet reads as an empty list (never throws)', async () => {
  const db = new Database(':memory:');
  const rows = await listReplicas({ db, dataDir: tmpDir(), nowMs: NOW });
  assert.deepEqual(rows, []);
  db.close();
  const noHandle = await listReplicas({ db: null, dataDir: tmpDir(), nowMs: NOW });
  assert.deepEqual(noHandle, []);
});
