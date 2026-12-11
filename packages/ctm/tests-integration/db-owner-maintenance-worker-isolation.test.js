'use strict';

// runVacuum is a
// single synchronous db.exec('VACUUM') with no yield points — a long, blocking operation.
// Before this change it ran on the SAME db-owner worker thread as every
// interactive write.
//
// ⚠️ MEASURED CORRECTION — read before trusting the bulkhead assumption.
//
// The bulkhead pattern (Azure "separate queues, separate capacity") was borrowed with the
// assumption that a second worker thread would let interactive writes proceed during a VACUUM.
// IT DOES NOT. SQLite's VACUUM takes an EXCLUSIVE lock on the DATABASE FILE, which is not
// per-thread, so a write issued from any other thread or process blocks until VACUUM
// releases it. Measured on a 923MB fixture with two real worker threads:
//
//   VACUUM total        = 5,437ms
//   write dispatched at = 1,500ms into the VACUUM
//   write elapsed       = 3,947ms       (1500 + 3947 ~= 5437: it waited out the VACUUM)
//   [sqlite-write-lock] waitedMs=3941 contended=true  setSetting@db.js
//
// So a claim that the interactive write completes promptly while runVacuum is in
// flight is NOT ACHIEVABLE by thread isolation, and this file does not claim it. The
// original version of this test asserted it and passed only because its overlap window was
// timing-dependent — its own guard ("runVacuum settled before the mutation did") caught
// that on a re-run.
//
// What this change genuinely buys, and what the tests below assert instead:
//   1. The interactive worker's EVENT LOOP stays live during a VACUUM, so heartbeat,
//      the deadline timers and the status channel keep working — a VACUUM can no longer
//      blind the very diagnostics that are supposed to report it.
//   2. `blocking` ops are structurally prevented from being dispatched to the shared
//      interactive worker at all.
//   3. `_dbMaintenanceInProgress` is a real flag again, so the seven background jobs that
//      guard on it actually skip during maintenance instead of piling up behind the lock.
//
// The real remedy for write-lock contention is NOT a second thread: it is to stop running
// full VACUUM on this database. A VACUUM reclaims little while holding an exclusive
// lock for minutes, so it is rarely worth running here. That is a deliberate choice, not
// fixed here.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDbOwnerWorkerClient, requestOnActiveDbOwner } = require('../lib/db-owner-worker-client');
const { probeBudgetMs } = require('../lib/db-integrity-probe');
const tempDb = require('../tests/helpers/temp-db');
const { waitFor } = require('../../../tools/wait-for');

// the synchronous busy-wait op is
// gated behind DEV_CTM_PORT + CTM_TEST_DB_OWNER_SYNC_WEDGE (workers/db-owner-worker/parts/02-run-op.js).
// Both are file-scope env shape, set here and restored in after() — hygiene (never at module top).
const SYNC_WEDGE_ENV = { DEV_CTM_PORT: '1', CTM_TEST_DB_OWNER_SYNC_WEDGE: '1' };
let _previousSyncWedgeEnv = null;
before(() => {
  _previousSyncWedgeEnv = new Map(Object.keys(SYNC_WEDGE_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, SYNC_WEDGE_ENV);
});
after(() => {
  for (const [key, value] of _previousSyncWedgeEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

// Bracket a promise with a wall-clock reject so a hang reads as its own assertion failure
// instead of burning the tier hang guard. The underlying promise keeps its own handlers.
function withDeadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Spy on a client's request() so a test can PROVE which client served a requestOnActiveDbOwner
// dispatch — identity, never timing (test-hygiene).
function tapRequests(client, served, role) {
  const original = client.request.bind(client);
  client.request = (op, payload, options) => { served[role] += 1; return original(op, payload, options); };
}

function releaseGate(gate) {
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
}

// (RESTATED to the measured truth): a VACUUM on the maintenance worker DOES still
// block an interactive write on the database lock — but it no longer blocks the interactive
// worker's EVENT LOOP, so that worker keeps answering out-of-band status while it waits.
// Before both were blocked at once: the write queued behind VACUUM on the same serial
// thread AND the thread could not answer a status ping, which is exactly how a wedge used to
// hide itself.
test('a VACUUM on the maintenance worker leaves the interactive worker RESPONSIVE (its loop is free), even though the write itself still waits on the db lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-worker-vacuum-isolation-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let interactiveWorker = null;
  let maintenanceWorker = null;
  try {
    db = freshDb(dir);
    const dbPath = path.join(dir, "task-manager.db");
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });

    // Inflate the file enough that db.exec('VACUUM') takes on the order of a second
    // (calibrated on dev hardware: 40k 4KB-blob rows, half deleted, produced a ~90MB
    // file and a ~1s exec('VACUUM')) — a real overlap window, not a VACUUM that
    // finishes before the mutation is even dispatched.
    const conn = db.getDb();
    conn.exec('CREATE TABLE IF NOT EXISTS scratch_blob (id INTEGER PRIMARY KEY, data BLOB)');
    const insert = conn.prepare('INSERT INTO scratch_blob (data) VALUES (?)');
    const blob = Buffer.alloc(4096, 'x');
    const tx = conn.transaction((n) => { for (let i = 0; i < n; i++) insert.run(blob); });
    tx(45000);
    conn.exec('DELETE FROM scratch_blob WHERE id % 2 = 0');
    db.closeDb({ checkpointMode: 'TRUNCATE' });

    // Two independent worker threads against the SAME dbPath. Each opens its own
    // SQLite connection (connectDb, since the schema/data already exist on disk) —
    // exactly the shape server.js's real dispatch takes post-. The interactive
    // worker is started and given a warm-up request FIRST, matching production: the
    // long-lived _ctmDbWorker's connection is already open long before an operator
    // triggers a VACUUM on the on-demand maintenance worker. (Opening a FRESH
    // connection while VACUUM already holds its exclusive lock is a separate,
    // already-known hazard — SQLite blocks the open itself — and is not what
    // is testing.)
    interactiveWorker = createDbOwnerWorkerClient({ dbPath });
    await interactiveWorker.request('runDbMutation', {
      action: 'setSetting', args: ['warmup-interactive', 'ok'],
    }, { priority: 'high', requestClass: 'interactive' });

    // FORCED OVERLAP: a timing-based overlap window ("a ~1s VACUUM, hopefully longer
    // than five status round trips") can settle mid-probe on a loaded host and fail on timing,
    // not on isolation. The test now HOLDS the VACUUM open:
    // a test connection takes the database write lock (BEGIN IMMEDIATE + one write) BEFORE the VACUUM
    // starts, so the maintenance worker sits inside its synchronous runVacuum (SQLite's busy handler,
    // the same blocked-thread state as a long VACUUM) for as long as the latch is held. The probe then
    // runs while the VACUUM provably cannot finish, and only after the probe does the test release
    // the latch. With a writer holding the lock VACUUM waits out busy_timeout; once
    // released it completes in milliseconds. busy_timeout is raised for the maintenance worker so it
    // waits for the release instead of failing with SQLITE_BUSY.
    const previousBusyTimeout = process.env.CTM_SQLITE_BUSY_TIMEOUT_MS;
    process.env.CTM_SQLITE_BUSY_TIMEOUT_MS = '120000';
    const Database = require('better-sqlite3');
    const latch = new Database(dbPath, { timeout: 5000 });
    let latchHeld = false;
    try {
      latch.exec('BEGIN IMMEDIATE');
      latch.prepare('INSERT INTO scratch_blob (data) VALUES (?)').run(Buffer.alloc(16, 'l'));
      latchHeld = true;

      // requestTimeoutMs: 0 disables the client deadline (lib/db-owner-worker-client.js:230,803):
      // a VACUUM is a happy path here, and production gives it 15 min (server.js runVacuum call).
      maintenanceWorker = createDbOwnerWorkerClient({ dbPath, requestTimeoutMs: 0 });
      const vacuumPromise = maintenanceWorker.request('runVacuum', {}, { priority: 'low' });
      let vacuumSettled = false;
      // Terminal event for every wait below: once the VACUUM settles, the overlap window is gone.
      const vacuumDone = new AbortController();
      vacuumPromise.then(() => { vacuumSettled = true; vacuumDone.abort(); }, () => { vacuumSettled = true; vacuumDone.abort(); });

      // The maintenance worker enters runVacuum and blocks on the latch -- an observable state
      // (workerActive==='runVacuum' on a fresh status reply), never a fixed sleep.
      await waitFor(() => {
        maintenanceWorker.pingStatus();
        return maintenanceWorker._status?.workerActive === 'runVacuum';
      }, { intervalMs: 10, signal: vacuumDone.signal, label: 'maintenance worker to enter runVacuum' });
      assert.equal(vacuumSettled, false, 'runVacuum is held open by the latch, so it cannot have settled');

      // The interactive worker's loop must still be FREE while the maintenance worker is blocked
      // inside its synchronous runVacuum. pingStatus()/{type:'status'} is answered directly from
      // the worker's message handler and is never enqueued, so a reply proves the loop is servicing
      // events -- precisely what a same-thread VACUUM used to prevent, and what heartbeat
      // depends on. Every reply here is, by construction, during the VACUUM.
      //
      // Count the worker's status REPLIES; never compare _lastStatusAt. That field is a
      // millisecond wall-clock STAMP, not an identity: two replies processed inside the same
      // millisecond are indistinguishable to a `>` test, and because this probe pings once per
      // reply, such a reply is invisible and the wait then burns its whole hang guard for
      // a reply that already arrived. A monotonic count cannot collide.
      let statusReplies = 0;
      let rawStatusReplies = 0;
      interactiveWorker._worker.on('message', (msg) => { if (msg && msg.type === 'status') rawStatusReplies += 1; });
      let repliesBefore = rawStatusReplies;
      for (let i = 0; i < 5; i += 1) {
        interactiveWorker.pingStatus();
        // eslint-disable-next-line no-await-in-loop
        await waitFor(() => rawStatusReplies > repliesBefore, { intervalMs: 10, signal: vacuumDone.signal, label: `status reply #${i}` });
        statusReplies += 1;
        repliesBefore = rawStatusReplies;
      }
      assert.equal(statusReplies, 5, 'the interactive worker answered every status ping while the maintenance worker was blocked in runVacuum');
      assert.equal(vacuumSettled, false, 'the VACUUM was still held open for the whole probe');

      // Release the latch; the held VACUUM now runs to completion.
      latch.exec('COMMIT');
      latchHeld = false;
      await vacuumPromise;
    } finally {
      if (latchHeld) { try { latch.exec('ROLLBACK'); } catch { /* expected: best-effort release on a failed assertion */ } }
      latch.close();
      if (previousBusyTimeout === undefined) delete process.env.CTM_SQLITE_BUSY_TIMEOUT_MS;
      else process.env.CTM_SQLITE_BUSY_TIMEOUT_MS = previousBusyTimeout;
    }

    // Now the honest half: the write itself DOES wait on the database lock. Assert that
    // it succeeds rather than erroring once the VACUUM is done. We do NOT
    // assert a <1s bound here — see the measured correction in this file's header.
    await interactiveWorker.request('runDbMutation', {
      action: 'setSetting', args: ['lock-probe-write', 'passed'],
    }, { priority: 'high', requestClass: 'interactive' });
  } finally {
    try { if (interactiveWorker) await interactiveWorker.close(); } catch { /* expected: best-effort teardown, must not mask the test's own assertion result */ }
    try { if (maintenanceWorker) await maintenanceWorker.close(); } catch { /* expected: same as above */ }
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assertDbOwnerOpDispatch throws for a blocking op that does not declare worker:"maintenance"', () => {
  const { assertDbOwnerOpDispatch, getDbOwnerOpDeclaration } = require('../lib/db-owner-op-registry');

  assert.throws(
    () => assertDbOwnerOpDispatch(
      { expectedMs: 5000, resumable: false, opClass: 'bulk', blocking: true, worker: 'interactive' },
      { priority: 'low', op: 'fakeBlockingOp' },
    ),
    /blocking op fakeBlockingOp must declare worker:'maintenance'/,
  );
  assert.throws(
    () => assertDbOwnerOpDispatch(
      { expectedMs: 5000, resumable: false, opClass: 'bulk', blocking: true },
      { priority: 'low' },
    ),
    /must declare worker:'maintenance'/,
  );

  // The real declaration must pass this same assertion.
  const runVacuum = getDbOwnerOpDeclaration('runVacuum');
  assert.equal(runVacuum.blocking, true);
  assert.equal(runVacuum.worker, 'maintenance');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(runVacuum, { priority: 'low', op: 'runVacuum' }));
});

// the boot integrity probe is the
// SECOND blocking op to exist, and the whole reason it declares worker:'maintenance' is that a
// full PRAGMA quick_check is a synchronous, O(pages) stretch with no yield points — exactly the
// shape that used to wedge the shared interactive worker. Same mechanism-based (not wall-clock;
// test-hygiene) proof as above: at least one interactive status reply must be
// observed STRICTLY BEFORE the probe settles, which can only happen if the two are on
// different threads.
test('quickCheckDomainFile runs on the maintenance worker while the interactive worker keeps answering status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-integrity-probe-isolation-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let interactiveWorker = null;
  let maintenanceWorker = null;
  try {
    db = freshDb(dir);
    const dbPath = path.join(dir, 'task-manager.db');
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });

    // Inflate TELEMETRY.DB (the probe's target file, not the base file) so quick_check has real
    // pages to walk: ~30k 4KB-blob rows ≈ 125MB, which is the largest fixture that still keeps
    // this file inside the integration tier's 300s timeout on a contended host. A ~600MB fixture
    // would be a ~5x longer walk for no additional signal — the overlap window
    // only has to be wide enough for one interactive status round-trip.
    const telemetry = db.getDomainDb('telemetry');
    telemetry.exec('CREATE TABLE IF NOT EXISTS integrity_probe_scratch (id INTEGER PRIMARY KEY, data BLOB)');
    const insert = telemetry.prepare('INSERT INTO integrity_probe_scratch (data) VALUES (?)');
    const blob = Buffer.alloc(4096, 'q');
    telemetry.transaction((n) => { for (let i = 0; i < n; i += 1) insert.run(blob); })(30000);
    telemetry.pragma('wal_checkpoint(TRUNCATE)');
    db.closeDb({ checkpointMode: 'TRUNCATE' });

    const served = { interactive: 0, maintenance: 0 };
    interactiveWorker = createDbOwnerWorkerClient({ dbPath });
    tapRequests(interactiveWorker, served, 'interactive');
    await interactiveWorker.request('runDbMutation', {
      action: 'setSetting', args: ['warmup-interactive-priority', 'ok'],
    }, { priority: 'high', requestClass: 'interactive' });

    // the probe's budget is size-derived now (lib/db-integrity-probe.js probeBudgetMs), so
    // this test sends the SAME option production sends — a long per-request `timeoutMs` — instead
    // of disabling the client deadline with requestTimeoutMs: 0. The maintenance ROLE is what
    // keeps this client off the base path's routing slot; a long budget must not be able
    // to buy that slot back.
    const telemetryPath = path.join(dir, 'telemetry.db');
    maintenanceWorker = createDbOwnerWorkerClient({ dbPath, role: 'maintenance' });
    tapRequests(maintenanceWorker, served, 'maintenance');
    const maintenanceBefore = served.maintenance;
    const probePromise = maintenanceWorker.request('quickCheckDomainFile', { domain: 'telemetry' }, {
      priority: 'low',
      timeoutMs: probeBudgetMs(fs.statSync(telemetryPath).size),
    });
    let probeSettled = false;
    // Terminal event for the status waits below: once the probe settles, the overlap window is gone.
    const probeDone = new AbortController();
    probePromise.then(() => { probeSettled = true; probeDone.abort(); }, () => { probeSettled = true; probeDone.abort(); });

    // (EM's condition): with the check in flight on its long, size-derived budget, an
    // interactive op dispatched through requestOnActiveDbOwner must be served by the INTERACTIVE
    // client. Identity from the request spies, never timing.
    const interactiveBefore = served.interactive;
    const presence = await withDeadline(
      requestOnActiveDbOwner(interactiveWorker.dbPath, 'loadOwnerPresence', {}, { priority: 'high', requestClass: 'interactive' }),
      5000,
      'requestOnActiveDbOwner(loadOwnerPresence) while the integrity check is in flight',
    );
    assert.ok(presence && typeof presence === 'object', 'requestOnActiveDbOwner resolved the owner-presence envelope');
    assert.equal(served.interactive - interactiveBefore, 1, 'the INTERACTIVE client served the dispatch');
    assert.equal(served.maintenance - maintenanceBefore, 1, 'the maintenance client served only the probe check');

    // Ordering, not duration: each entry is appended the moment that side is observed to have
    // produced a reply, so settleOrder[0] names which thread answered first.
    //
    // Same reply COUNT as above, for the same reason (see the collision note there): a
    // monotonic count cannot read two same-millisecond replies as one.
    const settleOrder = [];
    let replies = 0;
    let rawStatusReplies = 0;
    interactiveWorker._worker.on('message', (msg) => { if (msg && msg.type === 'status') rawStatusReplies += 1; });
    let repliesBefore = rawStatusReplies;
    while (!probeSettled && replies < 5) {
      interactiveWorker.pingStatus();
      try {
        // eslint-disable-next-line no-await-in-loop
        await waitFor(() => rawStatusReplies > repliesBefore, { intervalMs: 10, signal: probeDone.signal, label: `interactive status reply #${replies}` });
        replies += 1;
        if (!probeSettled) settleOrder.push('interactive-status');
      } catch (err) {
        // Only the probe settling ends a wait early (the loop condition then exits); the assertions below judge the run.
        if (!probeDone.signal.aborted) throw err;
      }
      repliesBefore = rawStatusReplies;
    }
    const result = await probePromise;
    settleOrder.push('probe');

    assert.ok(replies > 0, 'the interactive worker answered NO status ping while the probe ran — its loop was blocked, so the probe is not isolated');
    assert.equal(
      settleOrder[0], 'interactive-status',
      'the probe settled before the interactive worker answered anything — widen the telemetry.db fixture rather than trusting this result',
    );
    assert.equal(result.ok, true);
    assert.equal(result.domain, 'telemetry');
    assert.equal(path.basename(result.path), 'telemetry.db', 'the probe must read the SPLIT file, not the base file');
    assert.deepEqual(result.lines, []);
  } finally {
    try { if (interactiveWorker) await interactiveWorker.close(); } catch { /* expected: best-effort teardown, must not mask the test's own assertion result */ }
    try { if (maintenanceWorker) await maintenanceWorker.close(); } catch { /* expected: same as above */ }
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The maintenance DB-owner
// worker drives the SAME base dbPath as the interactive worker. Before this change both clients called
// _registerActiveClient(this) on `ready` (lib/db-owner-worker-client.js), so the maintenance client
// REPLACED the interactive one in activeClientsByDbPath — and every requestOnActiveDbOwner() caller
// (owner presence, settings writes, turn-route ledgers, model selections) queued behind the minutes
// -long native quick_check/prune the maintenance thread runs at boot. Role-gating registration fixes
// dispatch; these tests assert WHICH client serves a dispatch (identity, never timing).
// ─────────────────────────────────────────────────────────────────────────────────────────────

// Build a cloned base DB at <dir>/task-manager.db and return its dbPath. Mirrors the fixtures above.
function clonedDbPath(dir) {
  const db = freshDb(dir);
  const dbPath = path.join(dir, 'task-manager.db');
  tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });
  const resolved = db.getDbPath();
  db.closeDb({ checkpointMode: 'NONE' });
  return resolved;
}

async function startRoleClients(dbPath, order) {
  const clients = { interactive: null, maintenance: null };
  const served = { interactive: 0, maintenance: 0 };
  const build = (role) => {
    const client = createDbOwnerWorkerClient({ dbPath, requestTimeoutMs: 0, role });
    tapRequests(client, served, role);
    return client;
  };
  const roles = order === 'maintenance-first' ? ['maintenance', 'interactive'] : ['interactive', 'maintenance'];
  for (const role of roles) {
    clients[role] = build(role);
    // eslint-disable-next-line no-await-in-loop
    await clients[role].start();
  }
  return { clients, served };
}

async function closeQuietly(client) {
  try { if (client) await client.close(); } catch { /* expected: best-effort teardown */ }
}

// a maintenance-role client never becomes THE active client for the base dbPath, in BOTH
// start orders (maintenance-ready-last is the order that fails on the base code, because the
// maintenance client's ready then overwrites the interactive one in activeClientsByDbPath).
test('requestOnActiveDbOwner is served by the interactive client even with a maintenance-role client on the same dbPath', async (t) => {
  for (const order of ['interactive-first', 'maintenance-first']) {
    await t.test(order, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-db-owner-role-${order}-`));
      const previousDataDir = process.env.CTM_DATA_DIR;
      let clients = null;
      let served = null;
      try {
        clients = await startRoleClients(clonedDbPath(dir), order).then((r) => { served = r.served; return r.clients; });
        const result = await withDeadline(
          requestOnActiveDbOwner(clients.interactive.dbPath, 'loadOwnerPresence', {}),
          2000,
          'requestOnActiveDbOwner(loadOwnerPresence)',
        );
        assert.ok(result && typeof result === 'object', 'the op resolved with the owner-presence envelope');
        assert.equal(served.interactive, 1, 'the INTERACTIVE client served the dispatch');
        assert.equal(served.maintenance, 0, 'the maintenance client must never serve requestOnActiveDbOwner');
      } finally {
        await closeQuietly(clients?.interactive);
        await closeQuietly(clients?.maintenance);
        if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
        else process.env.CTM_DATA_DIR = previousDataDir;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

// closing the maintenance client must not leave requestOnActiveDbOwner without a target.
// On the base code the maintenance client's close() deletes the slot the interactive client never
// re-claims, so callers then get CTM_DB_OWNER_WORKER_DISABLED until the interactive client restarts.
test('closing the maintenance client leaves requestOnActiveDbOwner served by the interactive client', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-owner-role-close-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let clients = null;
  let served = null;
  try {
    clients = await startRoleClients(clonedDbPath(dir), 'interactive-first').then((r) => { served = r.served; return r.clients; });
    await clients.maintenance.close();
    clients.maintenance = null;
    const before = served.interactive;
    const result = await withDeadline(
      requestOnActiveDbOwner(clients.interactive.dbPath, 'loadOwnerPresence', {}),
      2000,
      'requestOnActiveDbOwner(loadOwnerPresence) after maintenance close',
    );
    assert.ok(result && typeof result === 'object');
    assert.equal(served.interactive - before, 1, 'the interactive client served the post-close dispatch');
  } finally {
    await closeQuietly(clients?.maintenance);
    await closeQuietly(clients?.interactive);
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (regression meta-test; FAILS on the base code, PASSES after role-gating): with the
// maintenance client provably WEDGED inside a synchronous event-loop block (testSyncBusyWait,
// gated by a test-held SharedArrayBuffer), 20 requestOnActiveDbOwner dispatches must each resolve
// in under 2s, and the spy must show the interactive client served all 20. On the base code the
// maintenance client has replaced the interactive one as the active client, so all 20 queue behind
// the blocked thread and time out.
test('interactive dispatches are served while a maintenance-role client is wedged in a synchronous busy-wait', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-owner-role-wedge-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let clients = null;
  let served = null;
  let busyWaitPromise = null;
  try {
    const dbPath = clonedDbPath(dir);
    const interactive = createDbOwnerWorkerClient({ dbPath, requestTimeoutMs: 0, role: 'interactive' });
    const servedCounts = { interactive: 0, maintenance: 0 };
    tapRequests(interactive, servedCounts, 'interactive');
    await interactive.start();

    let markWedged;
    const wedged = new Promise((resolve) => { markWedged = resolve; });
    const maintenance = createDbOwnerWorkerClient({
      dbPath,
      requestTimeoutMs: 0,
      role: 'maintenance',
      onRequestStarted: ({ op }) => { if (op === 'testSyncBusyWait') markWedged(); },
    });
    tapRequests(maintenance, servedCounts, 'maintenance');
    await maintenance.start();
    clients = { interactive, maintenance };
    served = servedCounts;

    // Wedge the maintenance thread (durationMs is only the safety cap; the gate is the release).
    busyWaitPromise = maintenance.request('testSyncBusyWait', { gate, durationMs: 60_000 }, { priority: 'low' });
    busyWaitPromise.catch(() => {}); // a later close() may reject it; never an unhandled rejection
    await withDeadline(wedged, 5000, 'maintenance worker to enter testSyncBusyWait');

    const interactiveBefore = served.interactive;
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const result = await withDeadline(
        requestOnActiveDbOwner(dbPath, 'loadOwnerPresence', {}),
        2000,
        `requestOnActiveDbOwner dispatch #${i} while the maintenance thread is wedged`,
      );
      assert.ok(result && typeof result === 'object', `dispatch #${i} resolved with the owner-presence envelope`);
    }
    assert.equal(served.interactive - interactiveBefore, 20, 'the interactive client served all 20 dispatches');
    assert.equal(served.maintenance, 1, 'the maintenance client served only its own busy-wait request, never a dispatch');

    releaseGate(gate);
    const busy = await withDeadline(busyWaitPromise, 5000, 'busy-wait result after gate release');
    assert.equal(typeof busy?.heldMs, 'number', 'the wedged op returned its heldMs');
  } finally {
    // The maintenance thread is genuinely blocked: release the gate BEFORE closing, so close()
    // can drain. releaseGate is idempotent, so a failed assertion still unwedges the thread.
    releaseGate(gate);
    await closeQuietly(clients?.maintenance);
    await closeQuietly(clients?.interactive);
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
