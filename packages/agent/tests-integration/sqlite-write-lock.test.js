'use strict';

// Write-lock deadline correctness, pid-recycling-aware holder identity,
// and the boot stale-lock sweep. No dedicated unit test file previously existed
// for packages/agent/shared/sqlite-write-lock.js's acquire-loop internals (tier logic is
// covered separately in brain-write-lock-probes.test.js) — this file adds it.
//
// Hermetic: every fixture lives under a per-test tmp dir; nothing touches the
// real ~/.memda or any live database.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  createSqliteWriteLock,
  installSqliteWriteLock,
  lockBootSweepEnabled,
  _remainingWaitMsForTests: remainingWaitMs,
  _bootSweepLockFileForTests: bootSweepLockFile,
  _currentLockTokenForTests: currentLockToken,
  closeSqliteWriteLocksForTests,
} = require('@memda/shared/sqlite-write-lock');

// (protocol 2): the exclusion is `BEGIN EXCLUSIVE` on `<lockPath>.mutex`, so every
// createSqliteWriteLock() needs a Database constructor, and the per-thread handles are released
// in the file-level after() below. Nothing here reads the identity record for
// "held / not held" — the record outlives its hold, the kernel lock does not.
const Database = require('better-sqlite3');

// Records every blocking sleep the lock requests (Atomics.wait's timeout arg),
// passing through to the real wait. Assert on the sleeps asked for, never
// on how long the host took to run the code.
function spyOnSleeps(t) {
  const requested = [];
  const realWait = Atomics.wait;
  t.mock.method(Atomics, 'wait', (...args) => {
    requested.push(args[3]);
    return realWait.apply(Atomics, args);
  });
  return requested;
}

const tmpDirs = [];
function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wl-test-'));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  closeSqliteWriteLocksForTests();
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function writeLockRecord(lockPath, info) {
  fs.writeFileSync(lockPath, JSON.stringify(info), { mode: 0o600 });
}

function realDeadPid() {
  // spawnSync blocks until the child has exited, so the returned pid is
  // guaranteed dead by the time the caller reads it back — no polling needed.
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(result.status, 0, 'fixture child must exit cleanly');
  return result.pid;
}

// --- _remainingWaitMs: pure deadline-slicing helper -------------------------

test('_remainingWaitMs returns -1 once the deadline has passed (never waits)', () => {
  const now = 1_000_000;
  assert.equal(remainingWaitMs(now, 25, now), -1, 'deadline == now is already expired');
  assert.equal(remainingWaitMs(now - 1, 25, now), -1, 'deadline in the past is expired');
});

test('_remainingWaitMs clamps to the smaller of slice and remaining time', () => {
  const now = 1_000_000;
  assert.equal(remainingWaitMs(now + 1000, 25, now), 25, 'slice smaller than remaining wins');
  assert.equal(remainingWaitMs(now + 10, 25, now), 10, 'remaining smaller than slice wins');
});

// --- Deadline respected: a live foreign object at the path bounds the wait ---

test('0ms acquire against a live foreign object at the lock path (dir in its place) fails fast, never sleeps at all', (t) => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'db.write-lock');
  // A directory at the claim path is a live foreign object: it can never be
  // adopted, and the fence cannot unlink it. The kernel lock on the `.mutex` sibling is free,
  // so acquisition reaches the fence, is classified busy, and must give up at the caller's
  // deadline — protocol 2 has no stale-recovery window to sleep out.
  fs.mkdirSync(lockPath);
  const old = Date.now() - 5000;
  fs.utimesSync(lockPath, old / 1000, old / 1000);

  const withLock = createSqliteWriteLock(lockPath, {
    Database,
    timeoutMs: 0,
    pollMs: 10,
  });
  const sleeps = spyOnSleeps(t);
  assert.throws(
    () => withLock(() => 'unreachable', 'test'),
    (err) => err.code === 'SQLITE_WRITE_LOCK_BUSY',
  );
  assert.deepEqual(sleeps, [], 'a 0ms acquire must never sleep, stale-recovery deadline or not');
});

test('a small positive deadline is still bounded (does not run past it) against the same foreign-object fixture', (t) => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'db.write-lock');
  fs.mkdirSync(lockPath);
  const old = Date.now() - 5000;
  fs.utimesSync(lockPath, old / 1000, old / 1000);

  const withLock = createSqliteWriteLock(lockPath, {
    Database,
    /* timing-keep: one-sided: the fixture is a directory, so it can never be adopted and the acquire loop can only end at this caller deadline; the verdict reads the requested sleeps, never elapsed time */
    timeoutMs: 30,
    pollMs: 10,
  });
  const sleeps = spyOnSleeps(t);
  assert.throws(
    () => withLock(() => 'unreachable', 'test'),
    (err) => err.code === 'SQLITE_WRITE_LOCK_BUSY',
  );
  // Each sleep is clamped to the time left before the caller's 30ms deadline, so the requested
  // sleeps sum to at most 30ms.
  const requestedMs = sleeps.reduce((sum, ms) => sum + ms, 0);
  assert.ok(requestedMs <= 30, `requested ${requestedMs}ms of sleep against a 30ms deadline`);
});

// --- Boot stale-lock sweep ---------------------------------------------------

test('lockBootSweepEnabled defaults ON and honors MEMDA_LOCK_BOOT_SWEEP=0', () => {
  assert.equal(lockBootSweepEnabled({}), true, 'no env set => default ON');
  assert.equal(lockBootSweepEnabled({ MEMDA_LOCK_BOOT_SWEEP: '0' }), false);
  assert.equal(lockBootSweepEnabled({ MEMDA_LOCK_BOOT_SWEEP: '1' }), true);
});

test('boot sweep removes a dead-pid lock and logs one line', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'db.write-lock');
  const deadPid = realDeadPid();
  writeLockRecord(lockPath, { pid: deadPid, thread_id: 0, token: 'x', created_at_ms: Date.now(), label: 'test' });

  const lines = [];
  const removed = bootSweepLockFile(lockPath, { warn: (line) => lines.push(line) });
  assert.equal(removed, true);
  assert.equal(fs.existsSync(lockPath), false, 'dead-pid lock file removed');
  assert.equal(lines.length, 1, 'exactly one log line');
  assert.match(lines[0], /boot sweep removed stale lock/);
});

test('boot sweep never removes a live-pid lock', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'db.write-lock');
  writeLockRecord(lockPath, { pid: process.pid, thread_id: 0, token: currentLockToken(), created_at_ms: Date.now(), label: 'test' });

  const removed = bootSweepLockFile(lockPath, { warn: () => {} });
  assert.equal(removed, false);
  assert.equal(fs.existsSync(lockPath), true, 'live-pid lock file must survive the boot sweep');
});

test('boot sweep is a no-op when no lock file is present', () => {
  const dir = makeTmpDir();
  const lockPath = path.join(dir, 'missing.write-lock');
  const removed = bootSweepLockFile(lockPath, { warn: () => {} });
  assert.equal(removed, false);
});

// --- installSqliteWriteLock boot-sweep wiring (integration) ------------------

function stubDb() {
  return {
    prepare: () => ({ run: () => {} }),
    exec: () => {},
    pragma: () => {},
    transaction: (fn) => fn,
  };
}

test('installSqliteWriteLock sweeps a dead-pid lock at install time (the shipped wiring, not just the helper)', () => {
  const dir = makeTmpDir();
  const dbPath = path.join(dir, 'db.sqlite');
  const lockPath = `${dbPath}.write-lock`;
  const deadPid = realDeadPid();
  writeLockRecord(lockPath, { pid: deadPid, thread_id: 0, token: `${deadPid}:0:gone`, created_at_ms: Date.now(), label: 'test' });

  const logs = [];
  installSqliteWriteLock(stubDb(), dbPath, { logger: { warn: (msg) => logs.push(msg) } });

  assert.equal(fs.existsSync(lockPath), false, 'install must have swept the dead-pid lock');
  assert.equal(logs.length, 1);
});

test('installSqliteWriteLock skips the sweep when MEMDA_LOCK_BOOT_SWEEP=0', () => {
  const dir = makeTmpDir();
  const dbPath = path.join(dir, 'db.sqlite');
  const lockPath = `${dbPath}.write-lock`;
  const deadPid = realDeadPid();
  writeLockRecord(lockPath, { pid: deadPid, thread_id: 0, token: `${deadPid}:0:gone`, created_at_ms: Date.now(), label: 'test' });

  const prev = process.env.MEMDA_LOCK_BOOT_SWEEP;
  process.env.MEMDA_LOCK_BOOT_SWEEP = '0';
  try {
    installSqliteWriteLock(stubDb(), dbPath, { logger: { warn: () => { throw new Error('must not log'); } } });
    assert.equal(fs.existsSync(lockPath), true, 'sweep disabled - lock file must remain');
  } finally {
    if (prev === undefined) delete process.env.MEMDA_LOCK_BOOT_SWEEP;
    else process.env.MEMDA_LOCK_BOOT_SWEEP = prev;
  }
});
