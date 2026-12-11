'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const worker = require('../workers/read-pool-worker');
const { loadSqliteDriver } = require('../lib/sqlite-driver');

test('readonly connection recycles between operations after its operation limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-recycle-'));
  const dbPath = path.join(dir, 'fixture.db');
  const Database = loadSqliteDriver({ source: 'read-pool-recycle-test' });
  const db = new Database(dbPath);
  db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY); INSERT INTO fixture VALUES (1);');
  db.close();

  try {
    worker._setReadonlyRecycleLimitsForTests({ maxAgeMs: 120000, maxOps: 1 });
    const first = worker._readonlyDbForTests(dbPath);
    assert.equal(first.prepare('SELECT id FROM fixture').get().id, 1);
    worker._completeReadonlyOpForTests();
    worker._recycleReadonlyDbForTests();
    const second = worker._readonlyDbForTests(dbPath);
    assert.notEqual(second, first);
    assert.equal(second.prepare('SELECT id FROM fixture').get().id, 1);
  } finally {
    worker._resetReadonlyDbForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a WAL escalation hint closes an idle readonly connection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-wal-recycle-'));
  const dbPath = path.join(dir, 'fixture.db');
  const Database = loadSqliteDriver({ source: 'read-pool-wal-recycle-test' });
  const db = new Database(dbPath);
  db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY);');
  db.close();

  try {
    const first = worker._readonlyDbForTests(dbPath);
    assert.equal(worker._requestReadonlyRecycleForTests('wal-restart'), true);
    const second = worker._readonlyDbForTests(dbPath);
    assert.notEqual(second, first);
  } finally {
    worker._resetReadonlyDbForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readonly connection recycling has a rollback flag', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-recycle-disabled-'));
  const dbPath = path.join(dir, 'fixture.db');
  const Database = loadSqliteDriver({ source: 'read-pool-recycle-disabled-test' });
  const db = new Database(dbPath);
  db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY);');
  db.close();

  try {
    worker._setReadonlyRecycleLimitsForTests({ enabled: false, maxAgeMs: 1, maxOps: 1 });
    const first = worker._readonlyDbForTests(dbPath);
    worker._completeReadonlyOpForTests();
    assert.equal(worker._requestReadonlyRecycleForTests('disabled'), false);
    worker._recycleReadonlyDbForTests(Date.now() + 10_000);
    assert.equal(worker._readonlyDbForTests(dbPath), first);
  } finally {
    worker._resetReadonlyDbForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker readonly handle is query_only and rejects writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-qonly-'));
  const dbPath = path.join(dir, 'fixture.db');
  const Database = loadSqliteDriver({ source: 'read-pool-query-only-test' });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE t (x INTEGER)');
  try {
    const handle = worker._readonlyDbForTests(dbPath);
    assert.equal(handle.pragma('query_only', { simple: true }), 1);
    assert.throws(() => handle.prepare('INSERT INTO t VALUES (1)').run(), /readonly|read-only|SQLITE_READONLY/i);
  } finally {
    worker._resetReadonlyDbForTests();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker file no longer calls itself DB-free', () => {
  const text = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));
  assert.doesNotMatch(text, /DB-free/);
});

test('the domain handle query_only pragma sits after the nulling catch and closes the handle if it throws', () => {
  const text = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));
  const body = text.slice(text.indexOf('function _readonlyDomainDb('), text.indexOf('function _readonlyDb('));
  const nullingCatch = body.indexOf('catch { handle = null; }');
  const pragma = body.indexOf("handle.pragma('query_only = ON')");
  assert.ok(nullingCatch > 0 && pragma > nullingCatch, 'pragma after the try/catch');
  assert.match(body.slice(pragma), /handle\.close\(\)[\s\S]*throw error/);
});
