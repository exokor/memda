'use strict';

// Meta-test: block
// the worker's event loop SYNCHRONOUSLY and prove the PARENT still detects and
// names the wedge. Today's detector (setTimeout deadline, setInterval watchdog,
// {type:'status'} reply) fails this by construction, because all three run on the
// same loop the synchronous better-sqlite3 call blocks — this is the exact gap
// Closes with a SharedArrayBuffer heartbeat the parent polls independently.
//
// Uses the `testSyncBusyWait` op (workers/db-owner-worker.js), NOT the existing
// `testHoldWriteLock`: that op `await`s a setTimeout, which YIELDS the event loop,
// so it cannot reproduce the failure mode this test exists to catch.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { opIdForName } = require('../lib/db-owner-heartbeat');
const { waitFor } = require('../../../tools/wait-for');
const tempDb = require('../tests/helpers/temp-db');

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

test('parent detects + names + dumps a synchronous worker wedge that the worker itself cannot report', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-parent-watchdog-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-parent-watchdog-home-'));
  const previous = new Map([
    ['CTM_DATA_DIR', process.env.CTM_DATA_DIR],
    ['DEV_CTM_PORT', process.env.DEV_CTM_PORT],
    ['CTM_TEST_DB_OWNER_SYNC_WEDGE', process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE],
    ['HOME', process.env.HOME],
    ['CTM_DB_OWNER_PARENT_WATCHDOG', process.env.CTM_DB_OWNER_PARENT_WATCHDOG],
  ]);
  let db = null;
  let worker = null;
  try {
    process.env.DEV_CTM_PORT = '45998';
    process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE = '1';
    process.env.HOME = homeDir; // isolate the wedge-dump directory from the real ~/.memda/logs
    delete process.env.CTM_DB_OWNER_PARENT_WATCHDOG; // exercise the real source default

    db = freshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });

    const WEDGE_DURATION_MS = 2000; // the op's own synchronous block
    const WEDGE_MS = 300;           // shortened per ("use a shorter wedgeMs")
    const HOG_MS = 100;
    const POLL_MS = 25;

    let hogEvent = null;
    let wedgeEvent = null;

    worker = createDbOwnerWorkerClient({
      dbPath: db.getDbPath(),
      requestTimeoutMs: WEDGE_DURATION_MS + 10_000,
      autoRecycle: false,
      parentWatchdogPollMs: POLL_MS,
      parentWatchdogHogMs: HOG_MS,
      parentWatchdogWedgeMs: WEDGE_MS,
      onParentWatchdogHog: (info) => { hogEvent = info; },
      onParentWatchdogWedge: (info) => { wedgeEvent = info; },
    });
    await worker.start();

    // Default-ON in source: the client must have started its own parent
    // watchdog without any option override, purely from the env default.
    assert.equal(worker._parentWatchdogEnabled, true);

    // Fire the synchronous wedge. Do NOT await it directly — it must not settle
    // until the op's own busy-wait completes, which is well after the wedge fires.
    const wedgeRequest = worker.request('testSyncBusyWait', { durationMs: WEDGE_DURATION_MS }, {
      priority: 'low', requestClass: 'bulk', timeoutMs: WEDGE_DURATION_MS + 10_000,
    });
    wedgeRequest.catch(() => {}); // observed via the awaits below; avoid an unhandled-rejection warning on failure paths

    await waitFor(() => wedgeEvent, { intervalMs: 20, label: 'parent watchdog never fired onWedge' });
    const info = wedgeEvent;

    // Names the correct op...
    assert.equal(info.opName, 'testSyncBusyWait');
    // ...with a positive diagnostic age read parent-side (SharedArrayBuffer), never
    // from the worker side whose loop is the thing that is blocked.
    //
    // Deliberately NOT compared to an elapsed time measured HERE: `info` is a snapshot
    // taken at detection time on the parent's event loop, while this assertion may resume
    // arbitrarily later under host load, so `Date.now()` at assertion time is
    // scheduler-dependent and not a property of the code under test. The ageMs contract is
    // pinned exactly, against its actual source, by the dump comparison below.
    assert.ok(info.ageMs > 0, `ageMs ${info.ageMs} must be positive`);
    assert.ok(info.ageMs >= WEDGE_MS - POLL_MS, `ageMs ${info.ageMs} should be at least ~wedgeMs (${WEDGE_MS})`);

    // A dump file was written for this SYNCHRONOUS wedge — the exact case
    // that produces zero dumps from the worker's own watchdog today, because that
    // watchdog's setInterval is on the same blocked loop.
    assert.ok(info.dump && info.dump.file, 'onWedge must receive the written dump path');
    assert.ok(fs.existsSync(info.dump.file), `dump file ${info.dump?.file} must exist on disk`);
    const dumped = JSON.parse(fs.readFileSync(info.dump.file, 'utf8'));
    assert.equal(dumped.detectedBy, 'parent');
    assert.equal(dumped.op, 'testSyncBusyWait');
    assert.ok(Number.isFinite(dumped.activeMs) && dumped.activeMs > 0);
    // The dump's activeMs is written as `activeMs: info.ageMs` (lib/db-owner-worker-client.js
    // _writeParentWedgeDump), so an exact match proves the dumped value came from the SAME
    // parent heartbeat snapshot as the callback event — a protocol/state identity, not an
    // elapsed-work performance measurement.
    assert.equal(dumped.activeMs, info.ageMs);

    const logsDir = path.join(homeDir, '.memda', 'logs');
    const dumpFiles = fs.readdirSync(logsDir).filter((name) => name.startsWith('ctm-dbowner-wedge-'));
    assert.ok(dumpFiles.length >= 1, 'the dump must land in the standard ctm-dbowner-wedge-*.json location');

    // The hog threshold (100ms) is well below the wedge threshold (300ms) inside
    // a 2000ms block, so it must also have fired, on the SAME synchronous wedge.
    assert.ok(hogEvent, 'the hog callback should also have fired before the wedge callback');
    assert.equal(hogEvent.opName, 'testSyncBusyWait');

    // Let the op actually finish so worker.close() below doesn't have to fight
    // an in-flight synchronous block.
    const result = await wedgeRequest;
    assert.equal(result.heldMs, WEDGE_DURATION_MS);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('CTM_DB_OWNER_PARENT_WATCHDOG=0 disables the parent watchdog in source', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-parent-watchdog-off-'));
  const previous = new Map([
    ['CTM_DATA_DIR', process.env.CTM_DATA_DIR],
    ['CTM_DB_OWNER_PARENT_WATCHDOG', process.env.CTM_DB_OWNER_PARENT_WATCHDOG],
  ]);
  let db = null;
  let worker = null;
  try {
    process.env.CTM_DB_OWNER_PARENT_WATCHDOG = '0';
    db = freshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    worker = createDbOwnerWorkerClient({ dbPath: db.getDbPath() });
    await worker.start();
    assert.equal(worker._parentWatchdogEnabled, false);
    assert.equal(worker._stopParentWedgeWatchdog, null);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// With the
// worker synchronously wedged on testSyncBusyWait, a request that times out logs
// [db-owner-timeout] naming the OCCUPANT read from the SharedArrayBuffer heartbeat, and —
// once the busy wait ends — its own late completion logs [db-owner-late] with the true
// service time. Runs against a real worker thread; DEV_CTM_PORT + CTM_TEST_DB_OWNER_SYNC_WEDGE
// are required (workers/db-owner-worker.js refuses the op otherwise).
test('attribution: a timeout names the wedge occupant and its late completion is logged', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-parent-watchdog-attribution-'));
  const previous = new Map([
    ['CTM_DATA_DIR', process.env.CTM_DATA_DIR],
    ['DEV_CTM_PORT', process.env.DEV_CTM_PORT],
    ['CTM_TEST_DB_OWNER_SYNC_WEDGE', process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE],
  ]);
  let db = null;
  let worker = null;
  const lines = [];
  const gate = new Int32Array(new SharedArrayBuffer(4));
  try {
    process.env.DEV_CTM_PORT = '45997';
    process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE = '1';
    db = freshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    worker = createDbOwnerWorkerClient({
      dbPath: db.getDbPath(),
      autoRecycle: false,
      // Report-only log capture — the client routes every line through this.logger.
      logger: { warn: (m) => lines.push(String(m)), log() {}, error() {} },
    });
    await worker.start();

    // 1) Occupy the worker with a synchronous busy wait held by a test-owned SAB gate
    // the op cannot return until this test releases the gate, so both
    //    client timeouts below are one-sided. durationMs is only the worker's safety cap.
    //    The two deadlines ARE the subject of this test ("the caller sees the deadline, and the
    //    later line names the occupant"), which is why they stay below the client's production
    //    default requestTimeoutMs = 30_000 (DEFAULT_REQUEST_TIMEOUT_MS, lib/db-owner-worker-client.js:128,
    //    applied at :802/:810). The client's own disabling value is timeoutMs: 0 (the `timeoutMs > 0`
    //    timer guards at :803/:810); it cannot be used here, since removing the deadline removes the
    //    behaviour under test. Both races are one-sided: the gate-held op cannot answer before release.
    const isLateBusyLine = (l) => l.startsWith('[db-owner-late]') && /op=testSyncBusyWait/.test(l);
    const busy = worker.request('testSyncBusyWait', { durationMs: 170_000, gate }, {
      priority: 'low', requestClass: 'bulk', timeoutMs: 1000, /* timing-keep: the deadline under test; the test-held gate keeps the op busy until release */
    });
    busy.catch(() => {});
    await assert.rejects(busy, /timed out/, 'the busy op must time out at its 1000ms deadline');
    await waitFor(() => worker._heartbeat.read().opId === opIdForName('testSyncBusyWait'), {
      intervalMs: 10, label: 'busy op never reached the heartbeat',
    });

    // 2) A second, shorter request also times out while the worker is busy; the occupant it
    //    names is the op the heartbeat says is running.
    await assert.rejects(worker.request('drain', {}, { timeoutMs: 400, priority: 'high' }), /timed out/); /* timing-keep: the deadline under test; the test-held gate keeps the op busy until release */
    const timeoutLines = lines.filter((l) => l.startsWith('[db-owner-timeout]'));
    assert.ok(timeoutLines.length >= 1, `a [db-owner-timeout] line must be emitted; got:\n${lines.join('\n')}`);
    assert.ok(
      timeoutLines.some((l) => /occupant=testSyncBusyWait/.test(l)),
      `a timeout line must name the occupying op from the heartbeat; got:\n${timeoutLines.join('\n')}`,
    );

    // Causal barrier: both timeouts have been observed and the gate is still held, so the
    // busy op cannot have completed — no late line may exist yet.
    assert.equal(lines.some(isLateBusyLine), false,
      `the busy op must not complete before the gate is released; got:\n${lines.join('\n')}`);

    // 3) Release the gate; the busy op ends and its (timed-out) request is logged late with
    //    the service time it actually occupied the writer for.
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    await busy.catch(() => {});
    await waitFor(() => lines.some(isLateBusyLine), {
      intervalMs: 20, label: 'the busy op late completion was never logged',
    });
    const lateLine = lines.find(isLateBusyLine);
    assert.match(lateLine, /writer=base op=testSyncBusyWait /);
    const serviceMs = Number(lateLine.match(/serviceMs=(\d+)/)[1]);
    assert.ok(Number.isFinite(serviceMs), `late line must carry a numeric serviceMs; got: ${lateLine}`);
  } finally {
    // Never leave the worker blocked on the gate (up to its 170 s cap) on a failure path.
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    try { if (worker) await worker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
