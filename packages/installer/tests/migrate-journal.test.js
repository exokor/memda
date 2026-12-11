'use strict';
// @test-inputs: ../lib/migrate/journal.js

// The migrate journal and its lock. Everything here is a temp directory: no real home, no pid of a
// process this file does not own, no system command.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const J = require('../lib/migrate/journal');
const { tmpDir } = require('./helpers');

const root = (t) => path.join(tmpDir(t, 'migrate-journal-'), 'target');

test('the journal round-trips through <targetRoot>/migrate/journal.json with schema 1', (t) => {
  const targetRoot = root(t);
  assert.equal(J.readJournal(targetRoot), null, 'no journal before the first write');

  const journal = J.newJournal({ from: '/src/home/.brand', home: '/dst/home', pathAliases: [{ from: '/a', to: '/b' }], at: '2026-01-01T00:00:00Z' });
  assert.equal(journal.schema, 1);
  assert.deepEqual(journal.steps, []);
  assert.deepEqual(journal.pathAliases, [{ from: '/a', to: '/b' }]);
  J.writeJournal(targetRoot, journal);
  assert.equal(J.journalPath(targetRoot), path.join(targetRoot, 'migrate', 'journal.json'));
  const back = J.readJournal(targetRoot);
  assert.deepEqual(back, journal);
  // The atomic write leaves nothing behind (tmp + fsync + rename).
  assert.deepEqual(fs.readdirSync(J.migrateDir(targetRoot)), ['journal.json']);
});

test('a journal that cannot be parsed is reported, never read as "nothing applied"', (t) => {
  const targetRoot = root(t);
  fs.mkdirSync(J.migrateDir(targetRoot), { recursive: true });
  fs.writeFileSync(J.journalPath(targetRoot), '{ not json');
  assert.throws(() => J.readJournal(targetRoot), /not valid JSON/);
  fs.writeFileSync(J.journalPath(targetRoot), '{"schema":99,"steps":[]}');
  assert.throws(() => J.readJournal(targetRoot), /was not written by this migrator/);
});

test('steps move started -> done, and the record keeps the postcondition', (t) => {
  const targetRoot = root(t);
  const journal = J.newJournal({ from: '/s', home: '/h', at: 'now' });
  J.writeJournal(targetRoot, journal);

  assert.equal(J.stepState(journal, 'census'), null);
  assert.equal(J.isStepDone(journal, 'census'), false);
  J.markStep(journal, 'census', 'started', { at: 't1' });
  assert.equal(J.stepState(journal, 'census'), 'started');
  assert.equal(J.isStepDone(journal, 'census'), false, 'started is NOT done: a killed step must be redone');
  J.markStep(journal, 'census', 'done', { at: 't2', postcondition: '2 database(s)' });
  assert.equal(J.isStepDone(journal, 'census'), true);
  assert.deepEqual(J.stepRecord(journal, 'census'), { name: 'census', state: 'done', at: 't2', postcondition: '2 database(s)' });
  assert.throws(() => J.markStep(journal, 'census', 'half'), /unknown step state/);
});

test('the step order is the one the brief fixes', () => {
  // `set-aside` sits between census and quiesce, and `verify-files`
  // after transform-files. The journal SCHEMA stays 1: a step name is data, not shape.
  assert.deepEqual([...J.STEPS], ['preflight', 'census', 'set-aside', 'quiesce', 'snapshot', 'transform-dbs', 'verify-dbs', 'transform-files', 'verify-files', 'integrations', 'service', 'done']);
  assert.equal(J.JOURNAL_SCHEMA, 1, 'the step names are additive: the journal schema does not move');
});

test('the lock refuses a live holder, and a stale lock is taken over', (t) => {
  const targetRoot = root(t);
  const first = J.acquireLock(targetRoot, { pid: 111, isAlive: (pid) => pid === 111 });
  assert.deepEqual(first, { acquired: true, pid: 111, holder: null, tookOver: false });
  assert.equal(J.readLock(targetRoot).pid, 111, 'the lock file holds the holder pid');

  const second = J.acquireLock(targetRoot, { pid: 222, isAlive: (pid) => pid === 111 });
  assert.equal(second.acquired, false);
  assert.equal(second.holder.pid, 111, 'the refusal names the holder');
  assert.equal(J.readLock(targetRoot).pid, 111, 'the holder is untouched');

  // A lock that names THIS process is a live holder too: an apply never interleaves with itself.
  const self = J.acquireLock(targetRoot, { pid: 111, isAlive: () => true });
  assert.equal(self.acquired, false);
  assert.equal(self.holder.pid, 111);

  // The holder died: the next apply replaces the lock and says so.
  const third = J.acquireLock(targetRoot, { pid: 333, isAlive: () => false });
  assert.equal(third.acquired, true);
  assert.equal(third.tookOver, true);
  assert.equal(third.holder.pid, 111);
  assert.equal(J.readLock(targetRoot).pid, 333);

  J.releaseLock(targetRoot);
  assert.equal(fs.existsSync(J.lockPath(targetRoot)), false);
  assert.equal(J.readLock(targetRoot), null);
  // The lock lives beside the journal, under the target's own migrate/ directory.
  assert.equal(J.lockPath(targetRoot), path.join(targetRoot, 'migrate', 'lock'));
});

test('a corrupt lock file has no live holder and is taken over', (t) => {
  const targetRoot = root(t);
  fs.mkdirSync(J.migrateDir(targetRoot), { recursive: true });
  fs.writeFileSync(J.lockPath(targetRoot), 'garbage');
  const lock = J.acquireLock(targetRoot, { pid: 7, isAlive: () => true });
  assert.equal(lock.acquired, true);
  assert.equal(lock.tookOver, true);
  assert.equal(J.readLock(targetRoot).pid, 7);
});

test('defaultIsAlive is false for this process\'s own pid only if it cannot be signalled', () => {
  assert.equal(J.defaultIsAlive(process.pid), true, 'our own pid is alive');
  assert.equal(J.defaultIsAlive(0), false);
  assert.equal(J.defaultIsAlive(null), false);
});
