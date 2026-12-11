'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  assertSqliteOwnerToken,
  claimSqliteOwnerToken,
  createSqliteReadLease,
  ownerTopologySnapshot,
  resetSqliteOwnerAuthoritiesForTests,
} = require('../sqlite-owner-token');
const { createSqliteDiagnostics } = require('../sqlite-diagnostics');
const { createSqliteOwnerWriteQueue } = require('../sqlite-owner-write-queue');

test.beforeEach(resetSqliteOwnerAuthoritiesForTests);

test('one database has one unforgeable write owner and plain objects cannot impersonate it', () => {
  const token = claimSqliteOwnerToken({ databaseId: 'ctm', ownerId: 'ctm-db-owner' });
  assert.equal(assertSqliteOwnerToken(token, 'ctm').ownerId, 'ctm-db-owner');
  assert.equal(claimSqliteOwnerToken({ databaseId: 'ctm', ownerId: 'ctm-db-owner' }), token);
  assert.throws(() => claimSqliteOwnerToken({ databaseId: 'ctm', ownerId: 'another-writer' }), /already owned by ctm-db-owner/);
  assert.throws(() => assertSqliteOwnerToken({ databaseId: 'ctm', ownerId: 'ctm-db-owner' }, 'ctm'), /invalid SQLite owner token/);
});

test('read-only leases are aged, close exactly once, and never validate as writer tokens', () => {
  let now = 100;
  const lease = createSqliteReadLease({ databaseId: 'memda', readerId: 'read-pool-1', now: () => now });
  now = 145;
  assert.equal(lease.snapshot().ageMs, 45);
  assert.equal(lease.snapshot().closed, false);
  assert.equal(lease.close().closed, true);
  assert.equal(lease.close().alreadyClosed, true);
  assert.throws(() => assertSqliteOwnerToken(lease, 'memda'), /invalid SQLite owner token/);
});

test('one diagnostic snapshot reports queue, transaction, readers, WAL, and checkpoint progress', () => {
  let now = 1000;
  const ownerToken = claimSqliteOwnerToken({ databaseId: 'ctm', ownerId: 'ctm-db-owner' });
  const reader = createSqliteReadLease({ databaseId: 'ctm', readerId: 'read-1', now: () => now });
  const diagnostics = createSqliteDiagnostics({
    databaseId: 'ctm',
    ownerToken,
    queue: { getStatus: () => ({ pending: 3, oldestPendingAt: 900, activeStartedAt: 950 }) },
    readers: () => [reader.snapshot()],
    walBytes: () => 4096,
    checkpoint: () => ({ completed: 7, blocked: 1, lastAt: 980 }),
    now: () => now,
  });
  const finish = diagnostics.beginTransaction('write-session');
  now = 1060;
  const active = diagnostics.snapshot();
  assert.equal(active.queueDepth, 3);
  assert.equal(active.oldestWriteAgeMs, 160);
  assert.equal(active.activeTransactionAgeMs, 60);
  assert.equal(active.oldestReaderLeaseAgeMs, 60);
  assert.equal(active.walBytes, 4096);
  assert.deepEqual(active.checkpoint, { completed: 7, blocked: 1, lastAt: 980 });
  finish();
  now = 1070;
  assert.equal(diagnostics.snapshot().lastTransactionDurationMs, 60);
  assert.equal(ownerTopologySnapshot().writers.ctm.ownerId, 'ctm-db-owner');
});

test('owner queue exposes deterministic pending and active timing for diagnostics', async () => {
  let now = 10;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const queue = createSqliteOwnerWriteQueue({ now: () => now });
  const first = queue.enqueue(() => blocked, { label: 'first' });
  await new Promise((resolve) => setImmediate(resolve));
  now = 20;
  const second = queue.enqueue(() => 'done', { label: 'second' });
  const status = queue.getStatus();
  assert.equal(status.active, 'first');
  assert.equal(status.activeStartedAt, 10);
  assert.equal(status.oldestPendingAt, 20);
  release();
  await Promise.all([first, second]);
});
