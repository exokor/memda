'use strict';

// The lock file's holder record carries
// identity (role/argv0/purpose), a foreign hold at/beyond the incident
// threshold emits exactly ONE incident record (never one per poll), and a
// contended waiter logs one episode start/end pair — never a line per
// fail-fast. Hermetic: every fixture lives under a per-test tmp dir; nothing
// touches the real ~/.memda or any live database. The threshold/clock are
// injected via function parameters (opts.foreignHoldIncidentMs / opts.now),
// never an env flag.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSqliteWriteLock,
  closeSqliteWriteLocksForTests,
  _resetWriteLockForeignHoldForTests: resetForeignHold,
} = require('@memda/shared/sqlite-write-lock');
const Database = require('better-sqlite3');
const { createWriteLockEpisodeTracker } = require('../lib/write-lock-episode');

const tmpDirs = [];
function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wl-identity-'));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  closeSqliteWriteLocksForTests();
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function writeForeignLock(lockPath, info) {
  fs.writeFileSync(lockPath, JSON.stringify(info), { mode: 0o600 });
}

test('acquire() writes a holder record carrying pid/role/argv0/purpose', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'test.write-lock');
  const withLock = createSqliteWriteLock(lockPath, {
    Database,
    role: 'memda-daemon', argv0: 'server.js', purpose: 'unit-test-writer',
  });
  let capturedRaw = null;
  withLock(() => {
    capturedRaw = fs.readFileSync(lockPath, 'utf8');
  }, 'statement');
  const record = JSON.parse(capturedRaw);
  assert.equal(record.pid, process.pid);
  assert.equal(record.role, 'memda-daemon');
  assert.equal(record.argv0, 'server.js');
  assert.equal(record.purpose, 'unit-test-writer');
  assert.equal(typeof record.acquiredAt, 'number');
});

test('purpose is truncated to 80 chars', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'test.write-lock');
  const longPurpose = 'p'.repeat(200);
  const withLock = createSqliteWriteLock(lockPath, { Database, purpose: longPurpose });
  let record = null;
  withLock(() => { record = JSON.parse(fs.readFileSync(lockPath, 'utf8')); }, 'statement');
  assert.equal(record.purpose.length, 80);
});

// NOTE: protocol 2 deleted the 10-minute stale ceiling, so the fixture records below are
// no longer read as "expired claims". They are read as what a record is — the last
// writer's identity — and the fixture works because a record WITHOUT a `protocol: 2` field whose
// pid is alive is classified as a live legacy claim: the acquire loop commits the
// kernel lock and reports busy, which is the contention branch these tests need. The timestamps
// are relative to the REAL Date.now(), never a fabricated epoch — only the foreign-hold
// THRESHOLD and heldMs computation are clock-injected.

test('a foreign hold at/beyond the injected threshold emits exactly ONE incident record', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'test.write-lock');
  const foreignAcquiredAt = Date.now() - 40_000; // 40s ago (well under the 10-min stale ceiling)
  writeForeignLock(lockPath, {
    pid: process.ppid, // guaranteed != our pid, and guaranteed alive
    role: 'other-daemon',
    argv0: 'other.js',
    purpose: 'backup-job',
    acquiredAt: foreignAcquiredAt,
    created_at_ms: foreignAcquiredAt,
    token: 'foreign-token',
  });
  const foreignHoldStore = { foreignHoldIncidentKey: null, lastForeignHold: null };
  const incidentRecords = [];
  const fakeIncidentLog = { record: (event) => { incidentRecords.push(event); } };
  // Threshold injected at 30s (the default) so a 40s-old hold is comfortably over.
  // timeoutMs=0 makes acquire() fail fast (no real sleeping) — we just need
  // _acquire's contention branch to run.
  const withLock = createSqliteWriteLock(lockPath, {
    Database,
    timeoutMs: 0,
    foreignHoldIncidentMs: 30_000,
    incidentLog: fakeIncidentLog,
    foreignHoldStore,
  });
  // Two separate contended acquire attempts against the SAME still-live foreign
  // hold — must still produce exactly one incident record (deduped by holder).
  assert.throws(() => withLock(() => {}, 'statement'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
  assert.throws(() => withLock(() => {}, 'statement'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
  assert.equal(incidentRecords.length, 1, 'exactly one incident record for one continuous foreign hold');
  assert.equal(incidentRecords[0].kind, 'write-lock-foreign-hold');
  assert.equal(incidentRecords[0].pid, process.ppid);
  assert.equal(incidentRecords[0].role, 'other-daemon');
  assert.equal(incidentRecords[0].argv0, 'other.js');
  assert.equal(incidentRecords[0].purpose, 'backup-job');
  assert.ok(incidentRecords[0].heldMs >= 40_000, `heldMs=${incidentRecords[0].heldMs} should be >= 40000`);
  assert.deepEqual(foreignHoldStore.lastForeignHold.foreignHolder, {
    pid: process.ppid, role: 'other-daemon', argv0: 'other.js', purpose: 'backup-job',
  });
  assert.ok(foreignHoldStore.lastForeignHold.heldMs >= 40_000);
});

test('a foreign hold BELOW the injected threshold never emits an incident', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'test.write-lock');
  const foreignAcquiredAt = Date.now() - 5_000; // 5s ago
  writeForeignLock(lockPath, {
    pid: process.ppid, role: 'other-daemon', argv0: 'other.js', purpose: 'backup-job',
    acquiredAt: foreignAcquiredAt, created_at_ms: foreignAcquiredAt, token: 'foreign-token-2',
  });
  const foreignHoldStore = { foreignHoldIncidentKey: null, lastForeignHold: null };
  const incidentRecords = [];
  const withLock = createSqliteWriteLock(lockPath, {
    Database,
    timeoutMs: 0,
    foreignHoldIncidentMs: 30_000, // well over the actual 5s hold
    incidentLog: { record: (event) => { incidentRecords.push(event); } },
    foreignHoldStore,
  });
  assert.throws(() => withLock(() => {}, 'statement'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
  assert.equal(incidentRecords.length, 0);
  assert.equal(foreignHoldStore.lastForeignHold, null);
});

test('no incidentLog option: a foreign hold >= threshold updates getWriteLockStatus() without throwing and without requiring anything (packages/shared/ must never require a memda-only module)', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'test.write-lock');
  const foreignAcquiredAt = Date.now() - 40_000; // 40s ago, over the 30s default threshold
  writeForeignLock(lockPath, {
    pid: process.ppid, role: 'other-daemon', argv0: 'other.js', purpose: 'no-sink-test',
    acquiredAt: foreignAcquiredAt, created_at_ms: foreignAcquiredAt, token: 'foreign-token-no-sink',
  });
  const foreignHoldStore = { foreignHoldIncidentKey: null, lastForeignHold: null };
  const Module = require('node:module');
  const originalRequire = Module.prototype.require;
  const requestedModules = [];
  Module.prototype.require = function spyRequire(request) {
    requestedModules.push(request);
    return originalRequire.apply(this, arguments);
  };
  let withLock;
  try {
    withLock = createSqliteWriteLock(lockPath, {
      Database,
      timeoutMs: 0,
      foreignHoldIncidentMs: 30_000,
      foreignHoldStore,
      // incidentLog deliberately omitted
    });
    assert.doesNotThrow(() => {
      assert.throws(() => withLock(() => {}, 'statement'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
    }, 'a missing incidentLog sink must never turn a lock wait into a crash');
  } finally {
    Module.prototype.require = originalRequire;
  }
  assert.ok(
    !requestedModules.some((request) => request.includes('incident-log')),
    `foreign-hold path must never require incident-log when no sink is injected; requested: ${JSON.stringify(requestedModules)}`,
  );
  assert.deepEqual(foreignHoldStore.lastForeignHold.foreignHolder, {
    pid: process.ppid, role: 'other-daemon', argv0: 'other.js', purpose: 'no-sink-test',
  });
  assert.ok(foreignHoldStore.lastForeignHold.heldMs >= 40_000);
});

test('_resetWriteLockForeignHoldForTests clears the default (module-level) tracker', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'test.write-lock');
  resetForeignHold();
  const foreignAcquiredAt = Date.now() - 2_000;
  writeForeignLock(lockPath, {
    pid: process.ppid, role: 'other-daemon', argv0: 'other.js', purpose: 'p',
    acquiredAt: foreignAcquiredAt, created_at_ms: foreignAcquiredAt, token: 'tok',
  });
  const incidentRecords = [];
  const withLock = createSqliteWriteLock(lockPath, {
    Database,
    timeoutMs: 0,
    foreignHoldIncidentMs: 1_000,
    incidentLog: { record: (event) => { incidentRecords.push(event); } },
  });
  assert.throws(() => withLock(() => {}, 'statement'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
  assert.equal(incidentRecords.length, 1);
  resetForeignHold();
});

// --- episode logging: one start/end pair per holder, never per fail-fast ---

test('episode tracker: one start line per NEW holder, one end line on acquire', () => {
  const lines = [];
  const logger = { warn: (line) => lines.push(line) };
  const tracker = createWriteLockEpisodeTracker(logger);
  const holderA = { pid: 111, role: 'other-daemon', argv0: 'other.js', purpose: 'backup' };

  tracker.recordFailFast(holderA, 5);
  tracker.recordFailFast(holderA, 7);
  tracker.recordFailFast(holderA, 3);
  assert.equal(lines.filter((l) => l.includes('start')).length, 1, 'one start line for repeated fail-fasts against the SAME holder');
  assert.equal(lines.filter((l) => l.includes('end')).length, 0, 'no end line yet — episode still open');

  tracker.recordAcquired();
  assert.equal(lines.filter((l) => l.includes('end')).length, 1);
  assert.match(lines[lines.length - 1], /waitedTotalMs=15 failFasts=3/);
  assert.match(lines[0], /pid=111 role=other-daemon argv0=other\.js purpose=backup/);
});

test('episode tracker: a holder change ends the old episode and starts a new one', () => {
  const lines = [];
  const tracker = createWriteLockEpisodeTracker({ warn: (line) => lines.push(line) });
  const holderA = { pid: 111, role: 'r', argv0: 'a.js', purpose: 'p1' };
  const holderB = { pid: 222, role: 'r', argv0: 'b.js', purpose: 'p2' };

  tracker.recordFailFast(holderA, 10);
  tracker.recordFailFast(holderB, 20);
  const starts = lines.filter((l) => l.includes('start'));
  const ends = lines.filter((l) => l.includes('end'));
  assert.equal(starts.length, 2, 'holder change starts a new episode');
  assert.equal(ends.length, 1, 'holder change ends the previous episode');
  assert.match(ends[0], /waitedTotalMs=10 failFasts=1/);
});

test('episode tracker: recordAcquired() with no open episode is a no-op', () => {
  const lines = [];
  const tracker = createWriteLockEpisodeTracker({ warn: (line) => lines.push(line) });
  tracker.recordAcquired();
  assert.equal(lines.length, 0);
});

// ===========================================================================
// retryOnWriteLockBusy reports a contended write ONCE through onSettled — outcome
// ok_after_retry | gave_up with the retry count — and writeLockHolderMeta names the holder
// from err.lockInfo. onRetry still fires per attempt (logs/counters).
// ===========================================================================

const { retryOnWriteLockBusy, writeLockHolderMeta } = require('@memda/shared/sqlite-write-retry');

function busyError() {
  return Object.assign(new Error('SQLite write lock busy pid=4242 label=x: /tmp/x.write-lock'), {
    code: 'SQLITE_WRITE_LOCK_BUSY',
    lockInfo: { pid: 4242, role: 'brain-owner-worker', purpose: 'backfill-batch' },
  });
}

test('3 retries then success -> exactly one settle, outcome ok_after_retry, retries 3', async () => {
  const settled = [];
  const retried = [];
  let calls = 0;
  const value = await retryOnWriteLockBusy(() => {
    calls += 1;
    if (calls <= 3) throw busyError();
    return 'written';
  }, { retries: 3, backoffMs: 1, onRetry: (r) => retried.push(r.attempt), onSettled: (s) => settled.push(s) });
  assert.equal(value, 'written');
  assert.deepEqual(retried, [1, 2, 3], 'onRetry still fires per attempt');
  assert.equal(settled.length, 1);
  assert.equal(settled[0].outcome, 'ok_after_retry');
  assert.equal(settled[0].retries, 3);
  assert.equal(settled[0].error.code, 'SQLITE_WRITE_LOCK_BUSY', 'the last busy failure carries the holder');
});

test('a write that gives up -> exactly one settle, outcome gave_up', async () => {
  const settled = [];
  await assert.rejects(
    retryOnWriteLockBusy(() => { throw busyError(); }, { retries: 2, backoffMs: 1, onSettled: (s) => settled.push(s) }),
    { code: 'SQLITE_WRITE_LOCK_BUSY' },
  );
  assert.deepEqual(settled.map((s) => [s.outcome, s.retries]), [['gave_up', 2]]);
});

test('no settle on a first-try success or a first-try non-retryable failure', async () => {
  const settled = [];
  const onSettled = (s) => settled.push(s);
  assert.equal(await retryOnWriteLockBusy(() => 'ok', { retries: 3, backoffMs: 1, onSettled }), 'ok');
  await assert.rejects(retryOnWriteLockBusy(() => { throw new Error('constraint'); }, { retries: 3, backoffMs: 1, onSettled }), /constraint/);
  assert.equal(settled.length, 0);
  // A non-retryable failure AFTER a busy retry is still that write's one give-up.
  let calls = 0;
  await assert.rejects(retryOnWriteLockBusy(() => {
    calls += 1;
    if (calls === 1) throw busyError();
    throw new Error('constraint');
  }, { retries: 3, backoffMs: 1, onSettled }), /constraint/);
  assert.deepEqual(settled.map((s) => [s.outcome, s.retries]), [['gave_up', 1]]);
});

test('holder_role and holder_purpose come from a real busy error\'s err.lockInfo', async () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'test.write-lock');
  const foreignAcquiredAt = Date.now() - 1_000;
  writeForeignLock(lockPath, {
    pid: process.ppid,
    role: 'other-daemon',
    argv0: 'other.js',
    purpose: 'backup-job',
    acquiredAt: foreignAcquiredAt,
    created_at_ms: foreignAcquiredAt,
    token: 'foreign-token',
  });
  const withLock = createSqliteWriteLock(lockPath, {
    Database,
    timeoutMs: 0,
    foreignHoldIncidentMs: 3_600_000,
    incidentLog: { record() {} },
    foreignHoldStore: { foreignHoldIncidentKey: null, lastForeignHold: null },
  });
  const settled = [];
  await assert.rejects(
    retryOnWriteLockBusy(() => withLock(() => {}, 'statement'), { retries: 1, backoffMs: 1, onSettled: (s) => settled.push(s) }),
    { code: 'SQLITE_WRITE_LOCK_BUSY' },
  );
  assert.equal(settled.length, 1);
  assert.equal(settled[0].outcome, 'gave_up');
  assert.deepEqual(writeLockHolderMeta(settled[0].error), {
    holder_pid: String(process.ppid),
    holder_role: 'other-daemon',
    holder_purpose: 'backup-job',
  });
  assert.deepEqual(writeLockHolderMeta(new Error('no lock info')), { holder_pid: '?', holder_role: null, holder_purpose: null });
});
