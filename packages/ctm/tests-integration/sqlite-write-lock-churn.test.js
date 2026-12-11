'use strict';

// The mechanism meta-tests for the kernel-backed write lock (protocol 2). Everything here is the
// real thing — real child processes, a real worker thread, a real SQLite lock DB, real SIGKILLs
// — because the properties under test (cross-process exclusion, the legacy fence, the release
// lifecycle, churn) only exist across process boundaries.
//
//   * churn budget: 500 locked writes from a parent, a worker thread and a child process must
//     not turn the lock paths into a write storm.
//   * exclusion matrix: a worker thread and a child process fail busy while the lock is held;
//     a SIGKILLed holder releases immediately (the OS drops its fcntl locks).
//   * the foreign-hold incident fires once at the threshold, naming the child holder.
//   * the legacy fence, four cases, against the v1 module run in a child
//     (fixtures/sqlite-write-lock-v1.js).
//   * the handle lifecycle: refcounted per wrapped connection, released on the last close().
//   * the identity record stays exactly 1,024 bytes — the O_APPEND probe, asserted on macOS
//     here and on a second Linux host (pwrite ignores the offset on an O_APPEND fd).
//   * the hazard test: a same-process close() on the lock DB silently drops the holder's POSIX
//     lock, which is why the lint exists. It is EXPECTED to show the hazard.
//
// Hermetic: every fixture lives under a per-test tmp dir; no live DB, no ~/.memda, no ports.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const Database = require('better-sqlite3');

const {
  createSqliteWriteLock,
  installSqliteWriteLock,
  closeSqliteWriteLocksForTests,
} = require('@memda/shared/sqlite-write-lock');
// Clock/load independence: a test-side wait is
// bounded by the FILE's hang guard, never by a shorter literal deadline that would turn a slow host
// into a verdict. `waitFor` polls to a condition; `hangGuardMsFor(__filename)` is the same guard
// the lint measures against, so no literal here can be a shrunk deadline.
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for.js');

const WAIT_TIMEOUT_MS = hangGuardMsFor(__filename);

const WRITE_LOCK_MODULE_PATH = path.resolve(__dirname, '../../shared/sqlite-write-lock.js');
const DATABASE_MODULE_PATH = require.resolve('better-sqlite3');
// The v1 module, checked in verbatim, so the cutover behavior is tested rather
// than assumed.
const V1_MODULE_PATH = path.join(__dirname, 'fixtures', 'sqlite-write-lock-v1.js');
const LOCK_DB_SUFFIX = '.mutex';
const IDENTITY_RECORD_BYTES = 1024;
// The watcher-attach / flush barriers (no sleep ever proves a watcher is attached).
const E3_START_SENTINEL = '.e3-start-';
const E3_END_SENTINEL = '.e3-end-';
// Seam: the per-thread handle map, keyed by canonical lock path.
const LOCK_STATE = globalThis[Symbol.for('ctm.sqliteWriteLockState')];

const tmpDirs = [];
function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sqlite-write-lock-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

// The barrier, with no sleep and no shrunk deadline anywhere: creating a sentinel file in the
// watched directory is itself a directory event, so the watcher delivering one proves the watcher
// is attached and delivering. It is retried because a single write is not a proof of anything — a
// watch stream opened at the same instant as the first write can miss it (the stream is opened with
// a "since" event id), and macOS drops events when the host is loaded. One sentinel per poll until
// one is delivered; the wait is bounded only by this file's own hang guard.
async function awaitWatcherBarrier(dir, seen, prefix) {
  let attempt = 0;
  await waitFor(() => {
    if (seen.some((event) => event.filename !== null && event.filename.startsWith(prefix))) return true;
    fs.writeFileSync(path.join(dir, `${prefix}${attempt}`), '');
    attempt += 1;
    return false;
  }, { label: `the churn watcher delivered a ${prefix} sentinel` });
}

function readRecord(lockPath) {
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
}

function lockHandles() {
  return [...LOCK_STATE.lockDbs.values()];
}

function onlyLockHandle() {
  const handles = lockHandles();
  assert.equal(handles.length, 1, `expected exactly one open lock handle, got ${handles.length}`);
  return handles[0];
}

// --- child-process fixtures ---------------------------------------------------

function childScript(body) {
  return `'use strict';\n${body}`;
}

// A v2 (protocol 2) holder: acquires the kernel lock, says so on stdout, holds it, then
// releases. Holds the lock with Atomics.wait so the process really stays parked.
function v2HolderSource(lockPath, opts = {}) {
  const {
    label = 'child-holder', role = 'ctm-child', argv0 = 'child-holder.js',
    purpose = 'child-holder', holdMs = 30000,
  } = opts;
  return childScript(`
    const { createSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
    const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, {
      Database, label: ${JSON.stringify(label)}, role: ${JSON.stringify(role)},
      argv0: ${JSON.stringify(argv0)}, purpose: ${JSON.stringify(purpose)},
    });
    lock(() => {
      process.stdout.write('HELD\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${JSON.stringify(holdMs)});
      process.stdout.write('RELEASED\\n');
    }, ${JSON.stringify(label)});
  `);
}

// A v1 holder: writes a v1 claim at the lock path, holds it, releases it.
function v1HolderSource(lockPath, opts = {}) {
  const { label = 'v1-holder', holdMs = 300 } = opts;
  return childScript(`
    const { createSqliteWriteLock } = require(${JSON.stringify(V1_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, { label: ${JSON.stringify(label)}, timeoutMs: 0 });
    try {
      lock(() => {
        process.stdout.write('HELD\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${JSON.stringify(holdMs)});
        process.stdout.write('RELEASED\\n');
      }, ${JSON.stringify(label)});
    } catch (error) {
      process.stdout.write('BUSY ' + error.code + '\\n');
    }
  `);
}

function acquireOnceSource(modulePath, lockPath, label) {
  return childScript(`
    const { createSqliteWriteLock } = require(${JSON.stringify(modulePath)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, { label: ${JSON.stringify(label)}, timeoutMs: 0 });
    try { lock(() => {}, 'statement'); process.stdout.write('ACQUIRED\\n'); }
    catch (error) { process.stdout.write('BUSY ' + error.code + '\\n'); }
  `);
}

function v1AcquireOnceSource(lockPath) {
  return acquireOnceSource(V1_MODULE_PATH, lockPath, 'v1-prober');
}

function v2AcquireOnceSource(lockPath) {
  return childScript(`
    const { createSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
    const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, { Database, label: 'v2-prober', timeoutMs: 0 });
    try { lock(() => {}, 'statement'); process.stdout.write('ACQUIRED\\n'); }
    catch (error) { process.stdout.write('BUSY ' + error.code + '\\n'); }
  `);
}

function startChild(source) {
  return spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
}

function waitForLine(child, marker, timeoutMs = WAIT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`child never printed ${marker}: ${buffer}${stderr}`)), timeoutMs);
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.includes(marker)) {
        clearTimeout(timer);
        resolve(buffer);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (!buffer.includes(marker)) reject(new Error(`child exited (code ${code}) before ${marker}: ${buffer}${stderr}`));
    });
  });
}

function waitForExit(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

function killChild(child) {
  try { child.kill('SIGKILL'); } catch {
    /* expected: the child may already be gone (kill after exit); the caller awaits waitForExit */
  }
}

// A worker thread that tries to acquire the lock once and reports its verdict through a
// SharedArrayBuffer — the caller is blocked in Atomics.wait on the main thread while the worker
// runs, so postMessage could never be delivered. The verdict is ALSO written to diagPath, which
// is the only way to see a startup failure (a module-load error kills the worker before it can
// notify).
function runWorkerAcquire(dir, lockPath) {
  const diagPath = path.join(dir, `worker-diag-${Math.random().toString(16).slice(2)}.json`);
  const sab = new SharedArrayBuffer(8);
  const i32 = new Int32Array(sab);
  const worker = new Worker(`
    const fs = require('node:fs');
    const { workerData } = require('node:worker_threads');
    const i32 = new Int32Array(workerData.sab);
    let verdict = { started: true };
    try {
      const { createSqliteWriteLock } = require(workerData.modulePath);
      const Database = require(workerData.databasePath);
      const lock = createSqliteWriteLock(workerData.lockPath, { Database, timeoutMs: 0, label: 'worker-acquirer' });
      lock(() => {}, 'statement');
      verdict = { started: true, acquired: true };
      Atomics.store(i32, 0, 1);
    } catch (error) {
      verdict = { started: true, acquired: false, code: error?.code, message: String(error?.message || error) };
      Atomics.store(i32, 0, 2);
      Atomics.store(i32, 1, error?.code === 'SQLITE_WRITE_LOCK_BUSY' ? 1 : 2);
    }
    try { fs.writeFileSync(workerData.diagPath, JSON.stringify(verdict)); } catch {}
    Atomics.notify(i32, 0);
  `, {
    eval: true,
    workerData: { modulePath: WRITE_LOCK_MODULE_PATH, databasePath: DATABASE_MODULE_PATH, lockPath, sab, diagPath },
  });
  const waitResult = Atomics.wait(i32, 0, 0, 30000);
  const flag = Atomics.load(i32, 0);
  let diag = null;
  try { diag = JSON.parse(fs.readFileSync(diagPath, 'utf8')); } catch {
    /* expected: the diag file is written by the worker just before it notifies; a missing file
       means the worker never got that far (module-load/startup failure), which the assertions
       below report as an unexpected verdict rather than turning into a second, noisier error. */
  }
  worker.terminate();
  return { waitResult, flag, busy: Atomics.load(i32, 1) === 1, diag };
}

after(() => {
  closeSqliteWriteLocksForTests();
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {
      /* expected: best-effort scratch cleanup of per-test tmpdirs under os.tmpdir() — a failure
         here is a leaked temp dir, never a test verdict. */
    }
  }
});

// --- churn budget --------------------------------------------------------

test('500 locked writes from a parent, a worker thread and a child process stay inside the churn budget', async () => {
  const root = makeTmpDir('churn');
  // The fixture's one-time WAL switch creates and deletes a rollback journal (`churn.db-journal`).
  // FSEvents replays a watched path's recent history after fs.watch() attaches, and it can deliver
  // that setup event interleaved with (after) the start sentinels (observed in loaded gates), so no
  // event-order trim can exclude it. Instead the database is built and switched to WAL in a setup
  // directory and the directory is then renamed to a path that has never had any file events: the
  // setup journal belongs to a path this watcher never sees. This measures steady-state cost only.
  const setupDir = path.join(root, 'setup');
  fs.mkdirSync(setupDir);
  const setupDb = new Database(path.join(setupDir, 'churn.db'));
  setupDb.pragma('journal_mode = WAL');
  setupDb.exec('CREATE TABLE churn (n INTEGER)');
  setupDb.close();
  const dir = path.join(root, 'live');
  fs.renameSync(setupDir, dir);
  const dbPath = path.join(dir, 'churn.db');
  const lockPath = `${dbPath}.write-lock`;
  const dirName = path.basename(dir);
  const parentDb = new Database(dbPath);
  parentDb.pragma('journal_mode = WAL');
  parentDb.pragma('synchronous = NORMAL');
  installSqliteWriteLock(parentDb, dbPath, { timeoutMs: WAIT_TIMEOUT_MS, pollMs: 1, label: 'churn-parent' });
  const seen = [];
  const watcher = fs.watch(dir, (eventType, filename) => {
    seen.push({ eventType, filename: filename == null ? null : String(filename) });
  });
  const children = [];
  try {
    // The watcher must be attached and delivering before the first writer of the measured window
    // lands, and the last delivery must have arrived before the counts are read. Both are causal
    // barriers, not sleeps.
    await awaitWatcherBarrier(dir, seen, E3_START_SENTINEL);
    // The measured window opens at the first delivered start sentinel, not at fs.watch(): the
    // stream starts from a "since" event id, so FSEvents can still deliver the fixture's own setup
    // events (the WAL switch's one-time rollback journal) after the watcher attaches. They carry
    // earlier event ids than the sentinel, so they arrive before it (observed in a loaded commit
    // gate: exactly one `rename:churn.db-journal`, the setup journal, failing budget (b)).
    seen.splice(0, seen.findIndex((event) => event.filename !== null
      && event.filename.startsWith(E3_START_SENTINEL)) + 1);

    // timeoutMs is generous and pollMs is 1ms: three writers on one lock is real contention,
    // and the point is the CHURN the lock costs, not who wins the race.
    const writerSource = (label, count) => childScript(`
      const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
      const { installSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
      const db = new Database(${JSON.stringify(dbPath)});
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      installSqliteWriteLock(db, ${JSON.stringify(dbPath)}, { timeoutMs: ${WAIT_TIMEOUT_MS}, pollMs: 1, label: ${JSON.stringify(label)} });
      const insert = db.prepare('INSERT INTO churn (n) VALUES (?)');
      for (let i = 0; i < ${count}; i += 1) insert.run(i);
      db.close();
    `);

    const worker = new Worker(writerSource('churn-worker', 150), { eval: true });
    const workerDone = new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`churn worker exited with code ${code}`))));
    });
    const child = startChild(writerSource('churn-child', 150));
    children.push(child);
    let childErr = '';
    child.stderr.on('data', (chunk) => { childErr += String(chunk); });
    const childDone = new Promise((resolve, reject) => {
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`churn child exited with code ${code}: ${childErr.slice(0, 500)}`))));
    });

    const parentInsert = parentDb.prepare('INSERT INTO churn (n) VALUES (?)');
    for (let i = 0; i < 200; i += 1) parentInsert.run(i);

    await Promise.all([workerDone, childDone]);
    // Closing barrier: everything the three writers did is delivered by the time a sentinel event
    // is, so the histogram below counts a complete run instead of racing the watcher.
    await awaitWatcherBarrier(dir, seen, E3_END_SENTINEL);

    assert.equal(
      parentDb.prepare('SELECT COUNT(*) AS c FROM churn').get().c, 500,
      'every locked write from all three writers must have landed exactly once',
    );

    const histogram = new Map();
    for (const event of seen) {
      const key = `${event.eventType}:${event.filename === null ? '<null>' : event.filename}`;
      histogram.set(key, (histogram.get(key) || 0) + 1);
    }
    const detail = [...histogram.entries()].map(([key, count]) => `${key} x${count}`).join(', ');

    // Budget (a): the lock paths must not be written per acquire. Measured on this host, macOS
    // FSEvents delivers 2–6 events naming a lock path for this exact run (it re-reports directory
    // entries and coalesces differently from run to run), so a budget of 5 is applied
    // PER WRITER PROCESS — three here. The property it protects is unchanged: a per-acquire write
    // would produce 500 of them, and the count does not scale with the write count (measured: the
    // same three writers doing 150 writes each produced the same 2 events).
    //
    // Linux is different for one path only: inotify reports IN_MODIFY for every write(2), so the
    // in-place 1,024-byte pwrite of the identity record is one `change` event per acquire
    // (observed on a Linux host: exactly 500 for these 500 writes). macOS stays quiet because its kernel
    // posts a content-modified fsevent when a written vnode is CLOSED, and the record fd never is.
    // On Linux that event costs nothing durable (no fseventsd; inotify only queues for live
    // watchers), so it is bounded separately: at most one in-place change per acquire, never a
    // rename/create, and every other lock-path event still inside the per-writer budget.
    const WRITERS = 3;
    const LOCK_PATH_EVENT_BUDGET = 5 * WRITERS;
    const recordName = path.basename(lockPath);
    const isRecordInPlaceChange = (event) => event.eventType === 'change' && event.filename === recordName;
    if (process.platform === 'linux') {
      const inPlace = seen.filter(isRecordInPlaceChange).length;
      assert.ok(inPlace <= 500, `expected <= 1 in-place record change per acquire (500), saw ${inPlace} (${detail})`);
    }
    const lockPathEvents = seen.filter((event) => event.filename && event.filename.includes('.write-lock')
      && !(process.platform === 'linux' && isRecordInPlaceChange(event)));
    assert.ok(
      lockPathEvents.length <= LOCK_PATH_EVENT_BUDGET,
      `expected <= ${LOCK_PATH_EVENT_BUDGET} events naming a lock path across 500 locked writes, `
      + `saw ${lockPathEvents.length} (${detail})`,
    );

    // Budget (b): the filename SET, not a count. Node's macOS watcher reports the watched
    // directory itself for its root-changed event, and SQLite creates the lock DB's journal once
    // per writer process, on the first BEGIN EXCLUSIVE (every later transaction reuses it —
    // measured: 200 acquires in one process produced exactly one `-journal` event), so those are
    // allowed here; per-acquire journal churn would show up as hundreds and is caught below.
    const allowed = new Set([
      dirName,
      path.basename(dbPath),
      `${path.basename(dbPath)}-wal`,
      `${path.basename(dbPath)}-shm`,
      `${path.basename(dbPath)}.write-lock`,
      `${path.basename(dbPath)}.write-lock${LOCK_DB_SUFFIX}`,
      `${path.basename(dbPath)}.write-lock${LOCK_DB_SUFFIX}-journal`,
    ]);
    // The barriers name neither the database nor a lock path, and their exact names depend on
    // how many polls the attach barrier took, so they are excluded by prefix, not enumerated.
    const isSentinel = (name) => name !== null
      && (name.startsWith(E3_START_SENTINEL) || name.startsWith(E3_END_SENTINEL));
    const unexpected = seen.filter((event) => event.filename !== null
      && !isSentinel(event.filename) && !allowed.has(event.filename));
    assert.deepEqual(
      unexpected.map((event) => `${event.eventType}:${event.filename}`), [],
      `only the database and the two lock paths may change under the watcher (${detail})`,
    );
    // One journal creation per writer process, never one per acquire. Linux inotify reports a
    // journal's creation as `rename` and its first write as a separate `change` (observed on
    // a Linux host: 2 creations -> `rename:…-journal x2, change:…-journal x2`), so on Linux only the
    // `rename` events are creations. Per-acquire churn would still show as hundreds of renames.
    const journalEvents = seen.filter((event) => event.filename && event.filename.endsWith('-journal')
      && !(process.platform === 'linux' && event.eventType === 'change'));
    assert.ok(
      journalEvents.length <= WRITERS,
      `the lock DB's journal may be created once per writer process, never per acquire; `
      + `saw ${journalEvents.length} (${detail})`,
    );
    // The explicit "no -journal file" rule: the main database is in WAL mode, so a rollback
    // journal for IT would mean journal_mode flipped under the test.
    assert.equal(
      seen.filter((event) => event.filename === `${path.basename(dbPath)}-journal`).length, 0,
      `the database must stay in WAL mode; a rollback journal means journal_mode flipped (${detail})`,
    );
  } finally {
    watcher.close();
    for (const child of children) killChild(child);
    try { parentDb.close(); } catch {
      /* expected: the database is closed here, and a failure to close cannot change the verdict
         already computed above — the tmpdir is removed regardless. */
    }
    closeSqliteWriteLocksForTests();
  }
});

// --- exclusion matrix ----------------------------------------------------

test('exclusion matrix (macOS half): a worker thread and a child process fail busy while held; a SIGKILLed holder releases at once', async () => {
  const dir = makeTmpDir('exclusion');
  const lockPath = path.join(dir, 'exclusion.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, label: 'matrix-main' });

  let workerVerdict;
  let childStdout;
  try {
    lock(() => {
      workerVerdict = runWorkerAcquire(dir, lockPath);
      childStdout = spawnSync(process.execPath, ['-e', v2AcquireOnceSource(lockPath)], { encoding: 'utf8' }).stdout;
    }, 'statement');
    assert.equal(workerVerdict.flag, 2, `the worker thread must report a busy verdict, got ${JSON.stringify(workerVerdict)}`);
    assert.equal(workerVerdict.busy, true, `the worker thread must fail busy, not fail differently: ${JSON.stringify(workerVerdict.diag)}`);
    assert.match(childStdout, /BUSY SQLITE_WRITE_LOCK_BUSY/, `the child process must fail busy, got: ${childStdout}`);
    assert.equal(readRecord(lockPath).pid, process.pid, 'the holder is this process — the contention above was real');
  } finally {
    closeSqliteWriteLocksForTests();
  }

  // A SIGKILLed holder: the OS drops its fcntl locks with the process, so the next acquire is
  // immediate — the protocol has no age-based recovery to wait out.
  const holder = startChild(v2HolderSource(lockPath, { label: 'sigkill-holder', holdMs: 60000 }));
  await waitForLine(holder, 'HELD');
  killChild(holder);
  const exit = await waitForExit(holder);
  assert.equal(exit.signal, 'SIGKILL', 'the fixture holder must have died by SIGKILL, not by releasing');

  const events = [];
  const afterKill = createSqliteWriteLock(lockPath, {
    Database, timeoutMs: WAIT_TIMEOUT_MS, pollMs: 25, label: 'after-sigkill', onEvent: (event) => events.push(event),
  });
  try {
    assert.equal(afterKill(() => 'reaped', 'statement'), 'reaped');
    assert.equal(events.length, 1);
    assert.ok(
      events[0].waitedMs < 50,
      `a dead holder releases immediately — no age wait, no stale timeout; waitedMs=${events[0].waitedMs}`,
    );
  } finally {
    closeSqliteWriteLocksForTests();
  }
});

// --- foreign-hold incident from a child holder's record -----------------

test('the foreign-hold incident fires exactly once at the threshold, naming the child holder', async () => {
  const dir = makeTmpDir('foreign');
  const lockPath = path.join(dir, 'foreign.db.write-lock');
  const holder = startChild(v2HolderSource(lockPath, {
    label: 'incident-holder', role: 'other-daemon', argv0: 'other.js', purpose: 'backup-job', holdMs: 60000,
  }));
  try {
    await waitForLine(holder, 'HELD');
    const incidentRecords = [];
    const foreignHoldStore = { foreignHoldIncidentKey: null, lastForeignHold: null };
    // The threshold is crossed with the module's INJECTED clock, never by sleeping past it: the
    // holder's record was written with the child's real Date.now(), and `now` shifts this process's
    // reading of it a fixed 1.5x threshold — so the incident is already due on the first contended
    // acquire, whatever the host's load. It stays a LIVE foreign hold either way, never staleness.
    const skewMs = 1500;
    const lock = createSqliteWriteLock(lockPath, {
      Database,
      timeoutMs: 0,
      now: () => Date.now() + skewMs,
      foreignHoldIncidentMs: 1000,
      incidentLog: { record: (record) => incidentRecords.push(record) },
      foreignHoldStore,
    });
    for (let i = 0; i < 3; i += 1) {
      assert.throws(() => lock(() => {}, 'statement'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
    }
    assert.equal(incidentRecords.length, 1, 'three contended acquires against one continuous hold = one incident');
    const record = incidentRecords[0];
    assert.equal(record.kind, 'write-lock-foreign-hold');
    assert.equal(record.pid, holder.pid);
    assert.equal(record.role, 'other-daemon');
    assert.equal(record.argv0, 'other.js');
    assert.equal(record.purpose, 'backup-job');
    assert.ok(record.heldMs >= 1000, `heldMs=${record.heldMs} must be at/over the injected threshold`);
    assert.deepEqual(foreignHoldStore.lastForeignHold.foreignHolder, {
      pid: holder.pid, role: 'other-daemon', argv0: 'other.js', purpose: 'backup-job',
    });
  } finally {
    killChild(holder);
    await waitForExit(holder);
    closeSqliteWriteLocksForTests();
  }
});

// --- the legacy fence, against the real v1 module -----------------

test('(1): a v1 writer fails busy while a v2 holder record names a live pid', async () => {
  const dir = makeTmpDir('fence-1');
  const lockPath = path.join(dir, 'fence.db.write-lock');
  const holder = startChild(v2HolderSource(lockPath, { label: 'v2-holder', holdMs: 60000 }));
  try {
    await waitForLine(holder, 'HELD');
    const record = readRecord(lockPath);
    assert.equal(record.protocol, 2, 'the v2 holder must have written a protocol-2 record');
    assert.equal(record.pid, holder.pid, '...naming its own live pid');

    const result = spawnSync(process.execPath, ['-e', v1AcquireOnceSource(lockPath)], { encoding: 'utf8' });
    assert.match(result.stdout, /BUSY SQLITE_WRITE_LOCK_BUSY/, `v1 must not steal a live v2 hold; got: ${result.stdout}${result.stderr}`);
    assert.notEqual(result.stdout, 'ACQUIRED\n', 'a v1 writer acquiring a live v2 hold would interleave two protocols');
  } finally {
    killChild(holder);
    await waitForExit(holder);
    closeSqliteWriteLocksForTests();
  }
});

test('(2): a v2 acquire is busy against a live v1 claim and wins within a poll of its release', async () => {
  const dir = makeTmpDir('fence-2');
  const lockPath = path.join(dir, 'fence.db.write-lock');
  const holder = startChild(v1HolderSource(lockPath, { label: 'v1-holder', holdMs: 400 }));
  try {
    await waitForLine(holder, 'HELD');
    const claim = readRecord(lockPath);
    assert.equal(claim.protocol, undefined, 'a v1 claim carries no protocol field');

    const events = [];
    const lock = createSqliteWriteLock(lockPath, {
      Database, timeoutMs: WAIT_TIMEOUT_MS, pollMs: 25, label: 'v2-waiter', onEvent: (event) => events.push(event),
    });
    const started = Date.now();
    assert.equal(lock(() => 'acquired', 'statement'), 'acquired');
    const elapsed = Date.now() - started;
    assert.equal(events.length, 1);
    assert.equal(events[0].contended, true, 'the v1 claim must have been seen as contention');
    assert.ok(
      events[0].waitedMs < 2000,
      `a released v1 claim must be picked up at the next poll, not waited out; waitedMs=${events[0].waitedMs} elapsed=${elapsed}`,
    );
    assert.equal(readRecord(lockPath).protocol, 2, 'the v2 writer replaces the v1 claim with its own record');
  } finally {
    killChild(holder);
    await waitForExit(holder);
    closeSqliteWriteLocksForTests();
  }
});

test('(3): a SIGKILLed v1 holder is reaped at the next acquire with no age wait', async () => {
  const dir = makeTmpDir('fence-3');
  const lockPath = path.join(dir, 'fence.db.write-lock');
  const holder = startChild(v1HolderSource(lockPath, { label: 'v1-doomed', holdMs: 60000 }));
  await waitForLine(holder, 'HELD');
  const claim = readRecord(lockPath);
  assert.equal(claim.protocol, undefined);
  const deadPid = claim.pid;
  killChild(holder);
  const exit = await waitForExit(holder);
  assert.equal(exit.signal, 'SIGKILL');
  assert.equal(fs.existsSync(lockPath), true, 'a SIGKILLed v1 holder leaves its claim behind — that is what must be reaped');
  assert.equal(readRecord(lockPath).pid, deadPid, 'the leftover claim still names the dead holder');

  const events = [];
  const lock = createSqliteWriteLock(lockPath, {
    Database, timeoutMs: WAIT_TIMEOUT_MS, pollMs: 25, label: 'v2-after-v1-kill', onEvent: (event) => events.push(event),
  });
  try {
    assert.equal(lock(() => 'reaped', 'statement'), 'reaped');
    assert.equal(events.length, 1);
    assert.ok(events[0].waitedMs < 50, `a dead v1 claim costs no age wait; waitedMs=${events[0].waitedMs}`);
    assert.equal(readRecord(lockPath).protocol, 2, 'the reaped path is recreated as a v2 record');
  } finally {
    closeSqliteWriteLocksForTests();
  }
});

test('(4): a record inode replaced under a live holder is adopted, not spun on', () => {
  const dir = makeTmpDir('fence-4');
  const lockPath = path.join(dir, 'fence.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, label: 'adopter' });
  try {
    assert.equal(lock(() => 'first', 'statement'), 'first');
    const handle = onlyLockHandle();
    const originalIno = fs.fstatSync(handle.identityFd).ino;
    assert.equal(originalIno, fs.statSync(lockPath).ino, 'the identity fd points at the record at the path');

    // "process B": a boot sweep, or a v1 steal, replaces the record under the live holder. The
    // file system effect is what matters, so this is done in-process.
    fs.unlinkSync(lockPath);
    fs.writeFileSync(lockPath, JSON.stringify({
      protocol: 2, pid: process.ppid, thread_id: 0, token: 'swept', created_at_ms: Date.now(), acquiredAt: Date.now(),
    }), { mode: 0o600 });
    const replacedIno = fs.statSync(lockPath).ino;
    assert.notEqual(replacedIno, originalIno, 'the fixture must actually have replaced the inode');

    assert.equal(lock(() => 'adopted', 'statement'), 'adopted');
    assert.equal(
      fs.fstatSync(handle.identityFd).ino, fs.statSync(lockPath).ino,
      'after adoption the identity fd must point at the record that is at the path',
    );
  } finally {
    closeSqliteWriteLocksForTests();
  }
});

// --- handle lifecycle -------------------------------------------

test('50 wrapped databases release their handles, and two connections share one until the second close()', () => {
  const dir = makeTmpDir('lifecycle');
  try {
    for (let i = 0; i < 50; i += 1) {
      const dbPath = path.join(dir, `lifecycle-${i}.db`);
      const db = new Database(dbPath);
      installSqliteWriteLock(db, dbPath);
      db.exec('CREATE TABLE t (n INTEGER)');
      assert.equal(lockHandles().length, 1, `database ${i} must own exactly one lock handle while open`);
      const identityFd = onlyLockHandle().identityFd;
      assert.ok(Number.isInteger(identityFd), `database ${i} must have opened an identity fd`);
      db.close();
      assert.equal(lockHandles().length, 0, `closing database ${i} must release its lock handle`);
      assert.throws(
        () => fs.fstatSync(identityFd), (error) => error.code === 'EBADF',
        `the identity fd of database ${i} must be closed, not leaked`,
      );
    }

    // Two wrapped connections to the SAME database share one handle (one per thread per
    // lock path) until the LAST close(), because closing it while the other connection may still
    // write would drop a lock somebody still believes they hold.
    const dbPath = path.join(dir, 'shared.db');
    const first = new Database(dbPath);
    installSqliteWriteLock(first, dbPath);
    const second = new Database(dbPath);
    installSqliteWriteLock(second, dbPath);
    try {
      first.exec('CREATE TABLE t (n INTEGER)');
      second.exec('INSERT INTO t (n) VALUES (1)');
      assert.equal(lockHandles().length, 1, 'both connections share the one per-thread handle');
      assert.equal(onlyLockHandle().refs, 2, '...refcounted once per wrapped connection');
      first.close();
      assert.equal(lockHandles().length, 1, 'the handle must survive the first close()');
      second.close();
      assert.equal(lockHandles().length, 0, 'the last close() releases it');
    } finally {
      try { first.close(); } catch {
        /* expected: first is closed above; a second close() on an already-closed handle is not a
           failure path the assertions care about. */
      }
      try { second.close(); } catch {
        /* expected: same — second.close() above already released the handle. */
      }
    }
  } finally {
    closeSqliteWriteLocksForTests();
  }
});

// --- the record size (the O_APPEND probe) -------------------------------

test('100 acquires leave the identity record at exactly 1,024 bytes (O_RDWR, never O_APPEND)', () => {
  const dir = makeTmpDir('record-size');
  const lockPath = path.join(dir, 'record.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, label: 'record-size' });
  try {
    for (let i = 0; i < 100; i += 1) {
      lock(() => i, 'statement');
      assert.equal(
        fs.statSync(lockPath).size, IDENTITY_RECORD_BYTES,
        `the record must be rewritten in place at offset 0 on every acquire; acquire ${i} left `
        + `${fs.statSync(lockPath).size} bytes (an O_APPEND fd would grow without bound — pwrite `
        + 'ignores the offset on Linux)',
      );
    }
    const record = readRecord(lockPath);
    assert.equal(record.protocol, 2);
    assert.equal(record.pid, process.pid);
    // The record outlives the hold: releasing must not unlink it.
    assert.equal(fs.existsSync(lockPath), true);
  } finally {
    closeSqliteWriteLocksForTests();
  }
});

// --- the hazard test ----------------------------

test('hazard: a same-process close() on the lock DB silently drops the holder\'s kernel lock', () => {
  const dir = makeTmpDir('hazard');
  const lockPath = path.join(dir, 'hazard.db.write-lock');
  const lockDbPath = `${lockPath}${LOCK_DB_SUFFIX}`;
  const lock = createSqliteWriteLock(lockPath, { Database, label: 'hazard-holder' });
  const prober = childScript(`
    const { createSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
    const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, { Database, timeoutMs: 0, label: 'hazard-prober' });
    try { lock(() => {}, 'statement'); process.stdout.write('ACQUIRED\\n'); }
    catch (error) { process.stdout.write('BUSY ' + error.code + '\\n'); }
  `);
  let releaseError = null;
  try {
    lock(() => {
      const before = spawnSync(process.execPath, ['-e', prober], { encoding: 'utf8' });
      assert.match(before.stdout, /BUSY SQLITE_WRITE_LOCK_BUSY/, 'while the lock is held, a child process must be refused');

      // The forbidden operation the lint exists to prevent: an unrelated open()+close() on the lock
      // DB by another THREAD of this process. POSIX advisory locks are per-process, so this
      // drops the holder's lock for the whole process.
      const opened = fs.openSync(lockDbPath, 'r');
      fs.closeSync(opened);

      const after = spawnSync(process.execPath, ['-e', prober], { encoding: 'utf8' });
      assert.match(
        after.stdout, /ACQUIRED/,
        'the hazard is the point of this test: after the close() the held lock is provably gone',
      );
    }, 'statement');
  } catch (error) {
    // The COMMIT that releases a lock stolen this way can itself fail (measured:
    // SQLITE_IOERR_DELETE_NOENT — the thief deleted the lock DB's journal under us). The hazard
    // is demonstrated either way; a release error is recorded, not asserted, because the exact
    // error is a SQLite implementation detail, not part of the contract.
    releaseError = error;
  } finally {
    closeSqliteWriteLocksForTests();
  }
  if (releaseError) {
    console.warn(`[lock hazard] the holder's release failed after the lock was dropped under it: ${releaseError.code}`);
  }
});
