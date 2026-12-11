'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const Database = require('better-sqlite3');
const {
  closeSqliteWriteLocksForTests,
  containsLikelyWriteSql,
  createSqliteWriteLock,
  getMainThreadWritePolicyStateForTests,
  installSqliteWriteLock,
  isLikelyWritePragma,
  isLikelyWriteSql,
  resetMainThreadWritePolicyForTests,
  retryOnWriteLockBusy,
  setMainThreadWriteEnforcement,
  withMainThreadWriteAllowance,
} = require('@memda/shared/sqlite-write-lock');

// The identity record lives at the lock path and is written in place, so
// `fs.existsSync(lockPath)` is no longer a "held / not held" probe — the record stays
// after release. These tests read the record instead.
function readRecord(lockPath) {
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
}

const WRITE_LOCK_MODULE_PATH = path.resolve(__dirname, '../../shared/sqlite-write-lock.js');
const DATABASE_MODULE_PATH = require.resolve('better-sqlite3');

// Files here build locks directly (no wrapped db.close to release the handle
// through), so the handle map is drained once per file.
after(() => {
  closeSqliteWriteLocksForTests();
});

// A real child process that takes the KERNEL lock (BEGIN EXCLUSIVE on the lock DB) and
// holds it — the holder at <db>.write-lock is now an open transaction, not a file.
function startChildHolder(lockPath, { label = 'child-holder', role = 'ctm-child', purpose = 'child-holder' } = {}) {
  const script = `
    const { createSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
    const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, {
      Database, label: ${JSON.stringify(label)}, role: ${JSON.stringify(role)}, purpose: ${JSON.stringify(purpose)},
    });
    lock(() => {
      process.stdout.write('HELD\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    }, ${JSON.stringify(label)});
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const held = new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`child holder never reported HELD: ${buffer}`)), 15000);
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.includes('HELD')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`child holder exited early (code ${code}): ${buffer}`));
    });
  });
  return { child, held, stop: () => { try { child.kill('SIGKILL'); } catch { /* expected: the child may already be gone (kill after exit) and that is the intent */ } } };
}

test('SQLite write lock classifies write statements and pragmas', () => {
  assert.equal(isLikelyWriteSql('INSERT INTO t VALUES (1)'), true);
  assert.equal(isLikelyWriteSql(' select * from t'), false);
  assert.equal(isLikelyWritePragma('wal_checkpoint(PASSIVE)'), true);
  assert.equal(isLikelyWritePragma('table_info(memories)'), false);
  assert.equal(containsLikelyWriteSql('SELECT 1; SELECT 2'), false);
  assert.equal(containsLikelyWriteSql('-- setup\nCREATE TABLE t (id INTEGER)'), true);
  assert.equal(containsLikelyWriteSql('SELECT 1; PRAGMA table_info(t)'), false);
  assert.equal(containsLikelyWriteSql('SELECT 1; PRAGMA wal_checkpoint(PASSIVE)'), true);
});

test('SQLite write lock wraps statement, transaction, exec, and pragma writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-'));
  const dbPath = path.join(dir, 'test.db');
  const db = new Database(dbPath);
  try {
    installSqliteWriteLock(db, dbPath);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO items (name) VALUES (?)').run('one');
    const txn = db.transaction((name) => {
      db.prepare('INSERT INTO items (name) VALUES (?)').run(name);
    });
    txn('two');
    db.pragma('wal_checkpoint(PASSIVE)');

    assert.deepEqual(
      db.prepare('SELECT name FROM items ORDER BY id').all(),
      [{ name: 'one' }, { name: 'two' }]
    );
    // The record is created once at the lock path and never removed, and it
    // names the last writer. `fs.existsSync` is no longer a held/not-held probe.
    const record = readRecord(`${dbPath}.write-lock`);
    assert.equal(record.protocol, 2);
    assert.equal(record.pid, process.pid);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM items').get().c, 2);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write lock exposes the latest measured event on instrumented handles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-event-snapshot-'));
  const dbPath = path.join(dir, 'test.db');
  const db = new Database(dbPath);
  try {
    installSqliteWriteLock(db, dbPath, { onEvent() {} });
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    const before = db.__sqliteWriteLockEventSnapshot();
    db.transaction(() => {
      db.prepare('INSERT INTO items (name) VALUES (?)').run('measured');
    }).immediate();
    const after = db.__sqliteWriteLockEventSnapshot();

    assert.ok(after.sequence > before.sequence);
    assert.equal(after.label, 'transaction:immediate');
    assert.equal(after.acquired, true);
    assert.ok(after.heldMs >= 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write lock does not block read-only exec calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-read-exec-'));
  const dbPath = path.join(dir, 'test.db');
  const db = new Database(dbPath);
  const lockPath = `${dbPath}.write-lock`;
  // Writing a record at the lock path is no longer how a test fakes a foreign
  // holder — the record is this process's own identity fd target. A real holder is a
  // process holding the kernel lock.
  const holder = startChildHolder(lockPath, { label: 'other-owner' });
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    installSqliteWriteLock(db, dbPath);
    await holder.held;

    assert.doesNotThrow(() => db.exec('SELECT 1; PRAGMA table_info(items);'));
    assert.throws(
      () => db.exec('SELECT 1; CREATE TABLE other_items (id INTEGER);'),
      (err) => err && err.code === 'SQLITE_WRITE_LOCK_BUSY'
    );
  } finally {
    holder.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write lock is reentrant across wrappers in one process thread', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-reentrant-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lockA = createSqliteWriteLock(lockPath, { Database });
  const lockB = createSqliteWriteLock(lockPath, { Database });
  try {
    const result = lockA(() => lockB(() => 'ok', 'inner'), 'outer');
    assert.equal(result, 'ok');
    // The record is created once and never removed, so it is still there.
    assert.equal(readRecord(lockPath).protocol, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write lock fails fast on another live owner by default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-busy-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  // The holder is now a CHILD PROCESS holding the kernel lock (BEGIN EXCLUSIVE on
  // the `.mutex` lock DB beside the lock path), not a claim file this process wrote itself.
  const holder = startChildHolder(lockPath, { label: 'other-owner' });
  const lock = createSqliteWriteLock(lockPath, { Database });
  try {
    await holder.held;
    assert.throws(
      () => lock(() => 'unexpected', 'outer'),
      (err) => err && err.code === 'SQLITE_WRITE_LOCK_BUSY' && /other-owner/.test(err.message)
    );
  } finally {
    holder.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write lock recreates a removed lock directory before adopting the record (v1 parity)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-missing-dir-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, label: 'missing-dir' });
  try {
    assert.equal(lock(() => 'first', 'statement'), 'first');
    assert.equal(readRecord(lockPath).protocol, 2);

    // A cached handle can outlive the directory it was created in (packages/ctm/db.js
    // caches per-domain opens by name across initDb() calls), so the next write finds its lock
    // path — and the lock path's directory — gone. v1 created that directory on every acquire
    // for exactly this reason; without it the identity open fails ENOENT and the acquire reports
    // a busy lock naming nobody.
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dir), false, 'the fixture must have removed the lock directory itself');

    assert.equal(
      lock(() => 'second', 'statement'), 'second',
      'a removed lock directory must be recreated, not surfaced as a busy lock',
    );
    const record = readRecord(lockPath);
    assert.equal(record.protocol, 2);
    assert.equal(record.pid, process.pid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write lock onEvent reports an acquired hold with timings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-onevent-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const events = [];
  const lock = createSqliteWriteLock(lockPath, { Database, onEvent: (ev) => events.push(ev) });
  try {
    const out = lock(() => 'done', 'transaction');
    assert.equal(out, 'done');
    assert.equal(events.length, 1);
    assert.equal(events[0].label, 'transaction');
    assert.equal(events[0].acquired, true);
    assert.equal(events[0].contended, false);
    assert.ok(events[0].heldMs >= 0 && events[0].waitedMs >= 0);
    assert.ok(events[0].cpuHeldMs >= 0,
      'instrumented holds distinguish active lock work from host suspension');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write lock onEvent reports a fast-fail busy without running the body', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-onevent-busy-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const events = [];
  const lock = createSqliteWriteLock(lockPath, { Database, onEvent: (ev) => events.push(ev) });
  const holder = startChildHolder(lockPath, { label: 'other-owner' });
  let ran = false;
  try {
    await holder.held;
    assert.throws(
      () => lock(() => { ran = true; return 'x'; }, 'statement'),
      (err) => err && err.code === 'SQLITE_WRITE_LOCK_BUSY'
    );
    assert.equal(ran, false, 'body must not run when the lock is busy');
    assert.equal(events.length, 1);
    assert.equal(events[0].acquired, false);
    assert.equal(events[0].contended, true);
    assert.equal(events[0].label, 'statement');
  } finally {
    holder.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retryOnWriteLockBusy retries a transient busy then succeeds', async () => {
  let calls = 0;
  const result = await retryOnWriteLockBusy(async () => {
    calls += 1;
    if (calls < 3) {
      const err = new Error('busy');
      err.code = 'SQLITE_WRITE_LOCK_BUSY';
      throw err;
    }
    return 'ok';
  }, { retries: 3, backoffMs: 1 });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
});

test('retryOnWriteLockBusy also retries native SQLite busy and locked errors', async () => {
  for (const code of ['SQLITE_BUSY', 'SQLITE_LOCKED']) {
    let calls = 0;
    const result = await retryOnWriteLockBusy(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('database is locked'), { code });
      return code;
    }, { retries: 1, backoffMs: 1 });
    assert.equal(result, code);
    assert.equal(calls, 2);
  }
});

test('retryOnWriteLockBusy rethrows after exhausting the retry budget', async () => {
  let calls = 0;
  await assert.rejects(
    retryOnWriteLockBusy(async () => {
      calls += 1;
      const err = new Error('busy');
      err.code = 'SQLITE_WRITE_LOCK_BUSY';
      throw err;
    }, { retries: 2, backoffMs: 1 }),
    (err) => err && err.code === 'SQLITE_WRITE_LOCK_BUSY'
  );
  assert.equal(calls, 3); // initial attempt + 2 retries
});

test('retryOnWriteLockBusy does not retry non-busy errors', async () => {
  let calls = 0;
  await assert.rejects(
    retryOnWriteLockBusy(async () => {
      calls += 1;
      throw new Error('some other failure');
    }, { retries: 5, backoffMs: 1 }),
    (err) => /some other failure/.test(err.message)
  );
  assert.equal(calls, 1);
});

test('SQLite write lock honors a sub-5ms poll for tight background acquisition', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-tight-poll-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  // pollMs below the old floor of 5 must be accepted (worker polls ~3ms) and a free
  // lock acquires immediately without error.
  const lock = createSqliteWriteLock(lockPath, { Database, pollMs: 1 });
  try {
    assert.equal(lock(() => 'ok', 'transaction'), 'ok');
    assert.equal(readRecord(lockPath).protocol, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main-thread write inventory logs once per label and caller before enforcement', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-main-inventory-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lines = [];
  const lock = createSqliteWriteLock(lockPath, {
    Database,
    mainWriteLogger: (line) => lines.push(String(line)),
  });
  function inventoryCaller() {
    return lock(() => 'ok', 'statement');
  }
  try {
    assert.equal(inventoryCaller(), 'ok');
    assert.equal(inventoryCaller(), 'ok');
    assert.equal(lines.length, 1, 'same label+caller is reported once per boot');
    assert.match(lines[0], /^\[main-write\] label=statement /);
    assert.match(lines[0], /caller=.*sqlite-write-lock\.test\.js:/);
    assert.match(lines[0], /heldMs=\d+(?:\.\d+)? contended=false$/);
  } finally {
    resetMainThreadWritePolicyForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main-thread write policy reset clears inventory and enforcement deterministically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-main-reset-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lines = [];
  const lock = createSqliteWriteLock(lockPath, { Database, mainWriteLogger: (line) => lines.push(line) });
  function resettableCaller() {
    return lock(() => 'ok', 'statement');
  }
  try {
    resetMainThreadWritePolicyForTests();
    assert.equal(resettableCaller(), 'ok');
    setMainThreadWriteEnforcement(true);
    assert.deepEqual(getMainThreadWritePolicyStateForTests(), {
      enforcementArmed: true,
      allowanceDepth: 0,
      inventorySize: 1,
    });

    resetMainThreadWritePolicyForTests();
    assert.deepEqual(getMainThreadWritePolicyStateForTests(), {
      enforcementArmed: false,
      allowanceDepth: 0,
      inventorySize: 0,
    });
    assert.equal(resettableCaller(), 'ok');
    assert.equal(lines.length, 2, 'reset starts a fresh once-per-boot inventory');
  } finally {
    resetMainThreadWritePolicyForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main-thread write enforcement requires both environment opt-in and explicit arming', () => {
  const previous = process.env.CTM_ASSERT_NO_MAIN_WRITES;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-main-assert-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, mainWriteLogger: () => {} });
  try {
    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    resetMainThreadWritePolicyForTests();
    assert.equal(lock(() => 'unarmed', 'statement'), 'unarmed');
    // The record from the acquisition above is not removed on release, so clear it
    // — the assertion below then proves the forbidden write never acquired at all.
    fs.rmSync(lockPath, { force: true });

    setMainThreadWriteEnforcement(true);
    assert.throws(
      () => lock(() => 'unexpected', 'statement'),
      (error) => error?.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN' && /statement/.test(error.message),
    );
    assert.equal(fs.existsSync(lockPath), false, 'assertion runs before filesystem lock acquisition');
    assert.equal(withMainThreadWriteAllowance('shutdown:checkpoint', () => lock(() => 'allowed', 'pragma')), 'allowed');
    assert.throws(
      () => withMainThreadWriteAllowance('shutdown:checkpoint', () => lock(() => 'blocked', 'statement')),
      (error) => error?.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
    );
    assert.throws(
      () => withMainThreadWriteAllowance('not-allowed', () => 'blocked'),
      /purpose is not allowed/,
    );
  } finally {
    resetMainThreadWritePolicyForTests();
    if (previous === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES;
    else process.env.CTM_ASSERT_NO_MAIN_WRITES = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async main-thread write allowances are isolated and reentrant', async () => {
  const previous = process.env.CTM_ASSERT_NO_MAIN_WRITES;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-main-async-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, mainWriteLogger: () => {} });
  let enterAllowance;
  let releaseAllowance;
  const allowanceEntered = new Promise((resolve) => { enterAllowance = resolve; });
  const allowanceRelease = new Promise((resolve) => { releaseAllowance = resolve; });
  try {
    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    resetMainThreadWritePolicyForTests();
    setMainThreadWriteEnforcement(true);

    const allowedTask = withMainThreadWriteAllowance('shutdown:checkpoint', async () => {
      assert.equal(getMainThreadWritePolicyStateForTests().allowanceDepth, 1);
      assert.equal(
        await withMainThreadWriteAllowance('shutdown:checkpoint', async () => {
          await Promise.resolve();
          assert.equal(getMainThreadWritePolicyStateForTests().allowanceDepth, 2);
          return lock(() => 'nested-allowed', 'pragma');
        }),
        'nested-allowed',
      );
      enterAllowance();
      await allowanceRelease;
      return lock(() => 'async-allowed', 'pragma');
    });

    await allowanceEntered;
    assert.equal(getMainThreadWritePolicyStateForTests().allowanceDepth, 0);
    assert.throws(
      () => lock(() => 'outside-unexpected', 'statement'),
      (error) => error?.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
      'an unrelated async chain must not inherit another task\'s allowance',
    );
    releaseAllowance();
    assert.equal(await allowedTask, 'async-allowed');
    assert.throws(
      () => lock(() => 'after-unexpected', 'statement'),
      (error) => error?.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
    );
  } finally {
    releaseAllowance?.();
    resetMainThreadWritePolicyForTests();
    if (previous === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES;
    else process.env.CTM_ASSERT_NO_MAIN_WRITES = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('completed allowances do not leak into detached async work', async () => {
  const previous = process.env.CTM_ASSERT_NO_MAIN_WRITES;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-main-detached-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, mainWriteLogger: () => {} });
  let releaseDetached;
  const detachedGate = new Promise((resolve) => { releaseDetached = resolve; });
  let detachedWrite;
  try {
    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    resetMainThreadWritePolicyForTests();
    setMainThreadWriteEnforcement(true);

    await withMainThreadWriteAllowance('shutdown:checkpoint', async () => {
      detachedWrite = detachedGate.then(() => {
        try {
          return lock(() => 'unexpected', 'statement');
        } catch (error) {
          return error?.code;
        }
      });
      await Promise.resolve();
      assert.equal(lock(() => 'in-scope', 'pragma'), 'in-scope');
    });

    releaseDetached();
    assert.equal(await detachedWrite, 'CTM_MAIN_THREAD_WRITE_FORBIDDEN');
  } finally {
    releaseDetached?.();
    resetMainThreadWritePolicyForTests();
    if (previous === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES;
    else process.env.CTM_ASSERT_NO_MAIN_WRITES = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker-thread writes are exempt from main-thread enforcement', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-worker-policy-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const modulePath = path.resolve(__dirname, '../../shared/sqlite-write-lock.js');
  const workerSource = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { createSqliteWriteLock, setMainThreadWriteEnforcement } = require(workerData.modulePath);
    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    setMainThreadWriteEnforcement(true);
    try {
      const lock = createSqliteWriteLock(workerData.lockPath, { Database: require(workerData.databasePath), mainWriteInventory: true });
      parentPort.postMessage({ result: lock(() => 'worker-allowed', 'statement') });
    } catch (error) {
      parentPort.postMessage({ error: { code: error.code, message: error.message } });
    }
  `;
  try {
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerSource, {
        eval: true,
        workerData: { modulePath, lockPath, databasePath: DATABASE_MODULE_PATH },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => {
        if (code !== 0) reject(new Error(`worker exited with code ${code}`));
      });
    });
    assert.deepEqual(result, { result: 'worker-allowed' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test and CI soak commands opt in without arming unit-test databases', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const soakSource = fs.readFileSync(path.join(__dirname, '..', 'tests-slow', 'event-loop-soak-ci.test.js'), 'utf8');
  assert.match(packageJson.scripts.test, /(?:^|\s)CTM_ASSERT_NO_MAIN_WRITES=1\s/);
  assert.match(soakSource, /CTM_ASSERT_NO_MAIN_WRITES:\s*'1'/);
});

// The [sqlite-write-lock]
// caller hint must name the REAL lock holder, not the main-db-census.js timing Proxy that sits
// between the caller and the statement (the "diagnostic that blinds a diagnostic"). This test runs
// the REAL db.js on a WORKER thread with its census tripwire armed (default-ON). On a worker,
// isMainThread is false, so the shared lock captures no callerHint and db.js's own
// _writeLockCallerHint() fallback is what produces `caller=` — the exact path this change fixes.
test('a write issued through the census Proxy names the real caller, not main-db-census.js', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-census-caller-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const workerPath = path.join(dir, 'census-caller-worker.js');
  // A real file (not eval) so the caller frame has a resolvable filename:line.
  fs.writeFileSync(workerPath, `
    const { parentPort, workerData } = require('node:worker_threads');
    const lines = [];
    const origWarn = console.warn;
    console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
    try {
      const db = require(workerData.dbModulePath);
      db.connectDb(workerData.dbPath);
      const handle = db.getDb();
      handle.exec('CREATE TABLE census_caller (id INTEGER PRIMARY KEY, n TEXT)');
      // The INSERT evaluates hold_ms(), which busy-waits 5 ms inside the statement, so its hold
      // always clears the 1 ms slow threshold -- a bare INSERT under the kernel lock can finish
      // in under 1 ms and log nothing, leaving only the open-time pragma line.
      handle.function('hold_ms', (ms) => {
        const until = performance.now() + ms;
        while (performance.now() < until) { /* spin: a deterministic lower bound on the hold */ }
        return 'x';
      });
      // A statement write issued from THIS worker file, through db.js's census-wrapped handle.
      function writeThroughCensus() {
        return handle.prepare('INSERT INTO census_caller (n) VALUES (hold_ms(5))').run();
      }
      writeThroughCensus();
      db.closeDb({ checkpointMode: 'NONE' });
      parentPort.postMessage({ ok: true, lines });
    } catch (error) {
      parentPort.postMessage({ ok: false, error: String(error && error.message || error), lines });
    } finally {
      console.warn = origWarn;
    }
  `);
  try {
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerPath, {
        workerData: {
          dbModulePath: path.resolve(__dirname, '..', 'db'),
          dbPath,
        },
        env: {
          ...process.env,
          // Arm the census tripwire (default-ON in source) and drop the slow-hold threshold so an
          // ordinary statement write emits a [sqlite-write-lock] slow line.
          CTM_MAIN_DB_TRIPWIRE: '1',
          CTM_SQLITE_WRITE_LOCK_SLOW_HOLD_MS: '1',
          CTM_SQLITE_WRITE_LOCK_SLOW_WAIT_MS: '1',
          CTM_DATA_DIR: dir,
        },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => {
        if (code !== 0) reject(new Error(`census caller worker exited with code ${code}`));
      });
    });
    assert.equal(result.ok, true, result.error || 'worker must complete');
    const slowLines = result.lines.filter((line) => line.startsWith('[sqlite-write-lock] slow'));
    assert.ok(slowLines.length >= 1, `expected a slow lock line; got:\n${result.lines.join('\n')}`);
    // The INSERT's own line: the open-time pragma also clears a 1 ms threshold and logs its own
    // db.js caller, so the last line is not necessarily the write under test.
    const statementLines = slowLines.filter((l) => l.includes(' label=statement '));
    assert.equal(statementLines.length, 1, `expected one statement slow line; got:\n${slowLines.join('\n')}`);
    const line = statementLines[0];
    assert.doesNotMatch(
      line, /main-db-census\.js/,
      'the census timing Proxy is not a caller — naming it hides whoever really held the lock',
    );
    assert.match(
      line, /caller=[^ ]*census-caller-worker\.js:\d+/,
      `the hint must resolve PAST the census Proxy to the real call site; got: ${line}`,
    );
    // The writer label is present and names the base worker.
    assert.match(line, / writer=base /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('retryOnWriteLockBusy admits an explicit replay-safe classifier without changing its defaults', async () => {
  assert.equal(retryOnWriteLockBusy, require('@memda/shared/sqlite-write-retry').retryOnWriteLockBusy,
    'the existing lock-module facade exports the extracted function');
  const aggregate = Object.assign(new Error('aggregate'), { code: 'REPLAY_SAFE_AGGREGATE' });
  let calls = 0;
  const notifications = [];
  const value = await retryOnWriteLockBusy(() => {
    calls += 1;
    if (calls < 3) throw aggregate;
    return 'committed';
  }, { retries: 2, backoffMs: 1, isRetryableError: (error) => error === aggregate,
    onRetry: ({ attempt, error }) => notifications.push([attempt, error]) });
  assert.equal(value, 'committed');
  assert.equal(calls, 3);
  assert.deepEqual(notifications, [[1, aggregate], [2, aggregate]]);
  calls = 0;
  await assert.rejects(retryOnWriteLockBusy(() => { calls += 1; throw aggregate; }, {
    retries: 2, backoffMs: 1, isRetryableError: (error) => error === aggregate,
  }), (error) => error === aggregate);
  assert.equal(calls, 3, 'the retry budget also bounds caller-classified errors');
  for (const classifier of [undefined, () => false, () => 'yes', () => { throw new Error('classifier failure'); }]) {
    calls = 0;
    await assert.rejects(retryOnWriteLockBusy(() => { calls += 1; throw aggregate; }, {
      retries: 2, backoffMs: 1, isRetryableError: classifier,
    }), (error) => error === aggregate);
    assert.equal(calls, 1, 'unknown, false, non-boolean and throwing classifiers preserve the original failure');
  }
});
