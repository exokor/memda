'use strict';

// The per-database identity row, unit tier.
//
// Everything here drives packages/shared/db-identity.js over a real `node:sqlite` file (a temp dir),
// because the recreate rule is defined in terms of the box-local ledger beside the DB file.
// Nothing touches a live home, a network or a port.
//
// Every acceptance criterion names its own test:
//   'first open inserts exactly one row ...'
//   'bumpDbGeneration raises the generation ...' and 'a hand-copied older file ...'
//   'a second ensure on the same file leaves the row byte-identical'
//   recreate → 'recreate: a deleted DB file reopens with the SAME db_uuid and generation + 1'
//   box_uuid → 'box_uuid is filled once from "" and never changed once non-empty'

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dbIdentity = require('../db-identity');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'db-identity-'));
}

function open(dbPath) {
  return new DatabaseSync(dbPath);
}

function rowOf(db) {
  return db.prepare('SELECT * FROM memda_db_identity').all();
}

test('first open inserts exactly one row with the right db_name, a non-empty db_uuid and generation 1', () => {
  const dir = tmpDir();
  const db = open(path.join(dir, 'core.db'));
  try {
    const out = dbIdentity.ensureDbIdentity(db, { dbName: 'core.db', boxUuid: 'box-uuid-1', nowMs: 1700000000000 });
    assert.equal(out.created, true);
    assert.equal(out.generation, 1);
    assert.equal(out.boxUuid, 'box-uuid-1');
    assert.match(out.dbUuid, UUID_RE);
    const rows = rowOf(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].db_name, 'core.db');
    assert.equal(rows[0].box_uuid, 'box-uuid-1');
    assert.equal(rows[0].generation, 1);
    assert.equal(rows[0].created_at_ms, 1700000000000);
    assert.ok(String(rows[0].db_uuid).length > 0);
  } finally {
    db.close();
  }
});

test('a second ensure on the same file leaves the row byte-identical', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'task-manager.db');
  const first = open(file);
  dbIdentity.ensureDbIdentity(first, { dbName: 'task-manager.db', boxUuid: 'box-uuid-1', nowMs: 1700000000001 });
  const before = rowOf(first);
  first.close();

  const second = open(file);
  try {
    const out = dbIdentity.ensureDbIdentity(second, { dbName: 'task-manager.db', boxUuid: 'box-uuid-1', nowMs: 1700000009999 });
    assert.equal(out.created, false);
    const after = rowOf(second);
    assert.deepEqual(after, before);
  } finally {
    second.close();
  }
});

test('box_uuid is filled once from "" and never changed once non-empty', () => {
  const dir = tmpDir();
  const db = open(path.join(dir, 'telemetry.db'));
  try {
    const empty = dbIdentity.ensureDbIdentity(db, { dbName: 'telemetry.db', boxUuid: '', nowMs: 1 });
    assert.equal(empty.boxUuid, '');
    assert.equal(rowOf(db)[0].box_uuid, '');
    const filled = dbIdentity.ensureDbIdentity(db, { dbName: 'telemetry.db', boxUuid: 'box-uuid-A', nowMs: 2 });
    assert.equal(filled.boxUuid, 'box-uuid-A');
    assert.equal(rowOf(db)[0].box_uuid, 'box-uuid-A');
    const again = dbIdentity.ensureDbIdentity(db, { dbName: 'telemetry.db', boxUuid: 'box-uuid-B', nowMs: 3 });
    assert.equal(again.boxUuid, 'box-uuid-A', 'a non-empty box_uuid is never changed');
    assert.equal(rowOf(db)[0].box_uuid, 'box-uuid-A');
  } finally {
    db.close();
  }
});

test('more than one row is corruption: the oldest by created_at_ms is kept and the others deleted', () => {
  const dir = tmpDir();
  const db = open(path.join(dir, 'core.db'));
  try {
    dbIdentity.ensureDbIdentity(db, { dbName: 'core.db', boxUuid: 'box', nowMs: 100 });
    // A corrupt second/third row written behind the module's back.
    db.prepare('INSERT INTO memda_db_identity (db_uuid, box_uuid, db_name, generation, created_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'box', 'core.db', 9, 500);
    db.prepare('INSERT INTO memda_db_identity (db_uuid, box_uuid, db_name, generation, created_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'box', 'core.db', 9, 900);
    const out = dbIdentity.ensureDbIdentity(db, { dbName: 'core.db', boxUuid: 'box', nowMs: 1000 });
    assert.ok(out.corruption, 'corruption is reported');
    assert.equal(out.corruption.removed, 2);
    assert.equal(out.generation, 1, 'the oldest row (generation 1) is the one kept');
    const rows = rowOf(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].created_at_ms, 100);
  } finally {
    db.close();
  }
});

test('bumpDbGeneration raises the generation by one and keeps db_uuid', () => {
  const dir = tmpDir();
  const db = open(path.join(dir, 'task-manager.db'));
  try {
    const first = dbIdentity.ensureDbIdentity(db, { dbName: 'task-manager.db', boxUuid: 'box', nowMs: 10 });
    const next = dbIdentity.bumpDbGeneration(db, { dbName: 'task-manager.db' });
    assert.equal(next, 2);
    const row = rowOf(db)[0];
    assert.equal(row.generation, 2);
    assert.equal(row.db_uuid, first.dbUuid, 'db_uuid is kept across a bump');
  } finally {
    db.close();
  }
});

test('a hand-copied older file (row generation below the ledger) is raised to ledger.generation + 1', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'core.db');
  const db = open(file);
  try {
    dbIdentity.ensureDbIdentity(db, { dbName: 'core.db', boxUuid: 'box', nowMs: 10 });
    // Simulate the box having already published generation 7 (ledger), then a stale backup with
    // generation 2 being copied back in by hand.
    fs.writeFileSync(
      path.join(dir, dbIdentity.LEDGER_DIR, 'core.db.json'),
      JSON.stringify({ db_uuid: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', generation: 7 }),
    );
    db.prepare('UPDATE memda_db_identity SET generation = 2').run();
    const next = dbIdentity.bumpDbGeneration(db, { dbName: 'core.db' });
    assert.equal(next, 8);
    assert.equal(rowOf(db)[0].generation, 8);
  } finally {
    db.close();
  }
});

test('recreate: a deleted DB file reopens with the SAME db_uuid and generation + 1', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'usage.db');
  const first = open(file);
  const created = dbIdentity.ensureDbIdentity(first, { dbName: 'usage.db', boxUuid: 'box', nowMs: 10 });
  first.close();

  fs.rmSync(file);
  const second = open(file);
  try {
    const recreated = dbIdentity.ensureDbIdentity(second, { dbName: 'usage.db', boxUuid: 'box', nowMs: 20 });
    assert.equal(recreated.dbUuid, created.dbUuid, 'the box keeps the db_uuid across a recreate');
    assert.equal(recreated.generation, created.generation + 1);
    const rows = rowOf(second);
    assert.equal(rows.length, 1);
  } finally {
    second.close();
  }
});

test('an unreadable ledger falls back to the DB row and never throws', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'memda-brain.db');
  const first = open(file);
  const created = dbIdentity.ensureDbIdentity(first, { dbName: 'memda-brain.db', boxUuid: 'box', nowMs: 10 });
  first.close();
  fs.writeFileSync(path.join(dir, dbIdentity.LEDGER_DIR, 'memda-brain.db.json'), '{ this is not json');

  const second = open(file);
  try {
    const out = dbIdentity.ensureDbIdentity(second, { dbName: 'memda-brain.db', boxUuid: 'box', nowMs: 11 });
    assert.equal(out.dbUuid, created.dbUuid);
    assert.equal(out.generation, 1);
  } finally {
    second.close();
  }
});

test('ledger: two db_names sharing one data dir get SEPARATE files and never clobber each other', () => {
  // The race this pins: CTM and the Memda agent both write the ledger at boot, and they can share a
  // data dir. A single shared JSON read-modify-written by both boots drops the other DB's entry.
  // One file per db_name makes that impossible — writing core.db must not touch memda-brain.db.
  const dir = tmpDir();
  const core = open(path.join(dir, 'core.db'));
  const brain = open(path.join(dir, 'memda-brain.db'));
  const coreFile = path.join(dir, dbIdentity.LEDGER_DIR, 'core.db.json');
  const brainFile = path.join(dir, dbIdentity.LEDGER_DIR, 'memda-brain.db.json');
  try {
    const c = dbIdentity.ensureDbIdentity(core, { dbName: 'core.db', boxUuid: 'box', dataDir: dir, nowMs: 10 });
    const b = dbIdentity.ensureDbIdentity(brain, { dbName: 'memda-brain.db', boxUuid: 'box', dataDir: dir, nowMs: 11 });
    assert.ok(fs.existsSync(coreFile), 'core.db writes its own ledger file');
    assert.ok(fs.existsSync(brainFile), 'memda-brain.db writes its own ledger file');
    assert.equal(JSON.parse(fs.readFileSync(coreFile, 'utf8')).db_uuid, c.dbUuid);
    assert.equal(JSON.parse(fs.readFileSync(brainFile, 'utf8')).db_uuid, b.dbUuid);
    // A later boot that only re-records core.db leaves the brain entry byte-identical.
    const brainBefore = fs.readFileSync(brainFile, 'utf8');
    dbIdentity.ensureDbIdentity(core, { dbName: 'core.db', boxUuid: 'box', dataDir: dir, nowMs: 12 });
    assert.equal(fs.readFileSync(brainFile, 'utf8'), brainBefore, 'the sibling entry is untouched');
  } finally {
    core.close();
    brain.close();
  }
});

test('ledger: a db_name carrying a path separator is sanitized inside the ledger dir, never escaping it', () => {
  const dir = tmpDir();
  const db = open(path.join(dir, 'x.db'));
  try {
    const out = dbIdentity.ensureDbIdentity(db, { dbName: '../evil', boxUuid: 'box', dataDir: dir, nowMs: 10 });
    assert.ok(out, 'the row is still written for an odd db_name');
    const ledgerDir = path.join(dir, dbIdentity.LEDGER_DIR);
    const entries = fs.readdirSync(ledgerDir);
    assert.deepEqual(entries, ['.._evil.json'], 'the separator is replaced, so nothing lands outside the ledger dir');
    // The one file it wrote really resolves inside the ledger dir (no traversal to the parent).
    assert.equal(path.dirname(path.resolve(ledgerDir, entries[0])), path.resolve(ledgerDir));
  } finally {
    db.close();
  }
});

test('readDbIdentity returns the row, or null when the table/row is absent', () => {
  const dir = tmpDir();
  const db = open(path.join(dir, 'core.db'));
  try {
    assert.equal(dbIdentity.readDbIdentity(db), null);
    const created = dbIdentity.ensureDbIdentity(db, { dbName: 'core.db', boxUuid: 'box', nowMs: 5 });
    const row = dbIdentity.readDbIdentity(db);
    assert.equal(row.db_uuid, created.dbUuid);
    assert.equal(row.db_name, 'core.db');
  } finally {
    db.close();
  }
});

test('a closed handle returns null rather than throwing', () => {
  const dir = tmpDir();
  const db = open(path.join(dir, 'core.db'));
  db.close();
  assert.equal(dbIdentity.ensureDbIdentity(db, { dbName: 'core.db', boxUuid: 'box' }), null);
  assert.equal(dbIdentity.bumpDbGeneration(db, { dbName: 'core.db' }), null);
  assert.equal(dbIdentity.readDbIdentity(db), null);
});

test('the module publishes the expected constants', () => {
  assert.deepEqual([...dbIdentity.REPLICA_DB_NAMES], ['core.db', 'task-manager.db', 'memda-brain.db', 'usage.db', 'telemetry.db']);
  assert.match(dbIdentity.DB_IDENTITY_DDL, /CREATE TABLE IF NOT EXISTS memda_db_identity \(/);
  assert.equal(dbIdentity.LEDGER_DIR, 'db-identity-ledger');
});
