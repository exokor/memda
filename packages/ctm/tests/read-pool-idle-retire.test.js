// Standing read-pool idle retirement (lib/read-pool-client.js).
// Distinct from the pressure-time retireIdleWorkers({keep:2}) call
// (_trimMemoryPressureCaches, server.js) -- this covers the idleMs filtering
// in retireIdleWorkers() and the standing 60s timer that drives it.
//
// retireIdleWorkers now enforces retirement floors -- a
// worker is never retired within 60 s of work or 5 min of its own spawn,
// except by reason 'ghost-timeout'. The floor tests stamp lastActiveAt and
// startedAt directly on the worker objects (real timestamps, no clock faking),
// aging startedAt where a test needs a worker to be lifetime-eligible.
//
// Forks real worker_threads (a small pool), so this is registered in the
// isolated/RESOURCE_SENSITIVE phase of bin/run-test-suite.js.

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { waitFor } = require('../../../tools/wait-for');

let originalIdleKeep;

before(() => {
  // Rule: never set process.env at module top level -- set here, restore in after().
  originalIdleKeep = process.env.CTM_READPOOL_IDLE_KEEP;
  process.env.CTM_READPOOL_IDLE_KEEP = '2';
});

after(() => {
  if (originalIdleKeep === undefined) delete process.env.CTM_READPOOL_IDLE_KEEP;
  else process.env.CTM_READPOOL_IDLE_KEEP = originalIdleKeep;
});

test('retireIdleWorkers with idleMs only retires workers idle past the threshold', async () => {
  // size=6: reservedInteractiveWorkers=min(2,5)=2, serviceWorkers=slice(0,4)=4,
  // minimumKeep=min(6,2+1)=3. keep=2 (env) maxes with minimumKeep -> effective 3.
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    // All workers just spawned -- lastActiveAt is fresh (construction time).
    // Age three of the four service workers past a 10-minute idle threshold;
    // leave one service worker (and both reserved interactive workers) fresh.
    const idleMs = 10 * 60_000;
    const staleAt = Date.now() - (idleMs + 60_000);
    const serviceWorkers = pool._serviceWorkers;
    assert.equal(serviceWorkers.length, 4, 'test assumption: 4 service workers at size=6');
    // Age startedAt past the 5-min lifetime floor on every worker so this
    // test stays about the IDLE filter, not the lifetime floor.
    for (const w of pool._workers) w.startedAt = Date.now() - (5 * 60_000 + 60_000);
    // retireLimit computes to 3, and retireIdleWorkers walks readyService in
    // INDEX order -- put the fresh worker FIRST so it would be the first
    // candidate picked if idleMs filtering were not applied. This makes the
    // assertion below a real discriminator, not a coincidence of ordering.
    serviceWorkers[0].lastActiveAt = Date.now();
    serviceWorkers[1].lastActiveAt = staleAt;
    serviceWorkers[2].lastActiveAt = staleAt;
    serviceWorkers[3].lastActiveAt = staleAt;

    const result = await pool.retireIdleWorkers({ keep: Number(process.env.CTM_READPOOL_IDLE_KEEP), idleMs, reason: 'test' });

    // Guard: idleMs filtering means the FRESH worker (serviceWorkers[0]) must
    // survive even though it is first in iteration order and there was room
    // under `keep` to retire it -- this assertion fails against the pre-change
    // retireIdleWorkers, which retired the first N candidates down to `keep`
    // regardless of recency (it would pick serviceWorkers[0] here).
    assert.equal(serviceWorkers[0].ready, true, 'a recently-active worker must not be retired');
    assert.ok(result.retired >= 1, `expected at least one stale worker retired, got ${JSON.stringify(result)}`);
    assert.ok(
      serviceWorkers.slice(1, 4).some((w) => !w.ready),
      'at least one of the three stale workers should have retired',
    );

    const readyCount = pool._workers.filter((w) => w.ready).length;
    assert.equal(readyCount, 6 - result.retired);

    // A subsequent request re-grows the pool (lazy respawn on submit)
    // and succeeds -- retirement without regrow would be a functional
    // regression, not a memory win.
    const res = await pool.request('ping', { ts: 7 });
    assert.deepEqual(res, { pong: true, ts: 7 });
  } finally {
    await pool.close();
  }
});

test('the standing timer retires stale service workers on its own tick', async () => {
  const pool = createReadPoolClient({
    size: 6,
    requestTimeoutMs: 10000,
    idleRetireCheckMs: 20, // test-only: real production cadence is 60s
  });
  try {
    await pool.start();
    assert.equal(pool._idleRetireEnabled, true, 'idle retirement is default-ON');
    assert.ok(pool._idleRetireTimer, 'standing timer must be armed when enabled');

    const idleFloorMs = 10 * 60_000; // matches the Math.max(10_000, ...) -- but
    // production's real minimum window is 10 MINUTES (10*60_000), not 10s;
    // age workers well past it so the tick's real (uninjectable) idleMs always
    // trips regardless of any env override in this process.
    const staleAt = Date.now() - (idleFloorMs + 5 * 60_000);
    // The standing timer's retire also enforces the 5-min lifetime floor --
    // age startedAt so the timer's tick can actually retire these workers.
    for (const w of pool._workers) w.startedAt = staleAt;
    for (const w of pool._serviceWorkers.slice(0, 3)) w.lastActiveAt = staleAt;

    // Wait on the state the standing timer produces (the hang guard bounds it), never on a sleep.
    await waitFor(() => pool._workers.filter((w) => w.ready).length < 6, {
      label: 'the standing idle-retire timer retires a stale service worker',
    });
    const readyCount = pool._workers.filter((w) => w.ready).length;
    assert.ok(readyCount < 6, 'standing timer should have retired at least one stale worker by now');

    // Ensure-started: the pool still answers after the timer shrank it.
    const res = await pool.request('ping', { ts: 9 });
    assert.deepEqual(res, { pong: true, ts: 9 });
  } finally {
    await pool.close();
  }
});

test('close() clears the standing timer', async () => {
  const pool = createReadPoolClient({ size: 2, requestTimeoutMs: 10000, idleRetireCheckMs: 20 });
  await pool.start();
  assert.ok(pool._idleRetireTimer);
  await pool.close();
  assert.equal(pool._idleRetireTimer, null);
});

test('retireIdleWorkers logs each retirement with the live size', async () => {
  const lines = [];
  const logger = { warn() {}, error() {}, log() {}, info: (m) => lines.push(String(m)) };
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000, logger });
  try {
    await pool.start();
    // Age both clocks past the floors so this logging test retires at all.
    const agedAt = Date.now() - (10 * 60_000 + 60_000);
    for (const w of pool._workers) { w.lastActiveAt = agedAt; w.startedAt = agedAt; }
    const result = await pool.retireIdleWorkers({ keep: 3, idleMs: 0, reason: 'idle-test' });
    assert.ok(result.retired >= 1);
    const retired = lines.filter((l) => /\[read-pool\] retired worker#\d+ reason=idle-test live=\d+/.test(l));
    assert.equal(retired.length, result.retired);
    assert.equal(pool.getStatus().liveSize, 6 - result.retired);
  } finally {
    await pool.close();
  }
});

// Floors: a service worker is never a
// reclamation candidate within 60 s of its last op (minIdle) or 5 min of its
// own spawn (minLifetime) -- except by reason 'ghost-timeout'. These pin the
// regression the respawn churn came from: the pressure-time caller
// passed NO idleMs, so a worker that answered 1 s ago was retireable.
// startedAt/lastActiveAt are stamped directly on the workers (real timestamps).

test('Floor: a recently-active worker is NOT retired by capacity-pressure even with idleMs 0', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const serviceWorkers = pool._serviceWorkers;
    assert.equal(serviceWorkers.length, 4);
    // Lifetime-eligible (spawned > 5 min ago) but answered 5 s ago: the minIdle
    // floor must protect it even though the caller passed idleMs: 0.
    for (const w of pool._workers) w.startedAt = Date.now() - 600_000;
    for (const w of serviceWorkers) w.lastActiveAt = Date.now() - 5_000;
    const result = await pool.retireIdleWorkers({ keep: 2, reason: 'capacity-pressure', idleMs: 0 });
    assert.equal(result.retired, 0, 'no worker may be retired within 60 s of work');
    assert.equal(result.skippedBusy, 4, 'every recently-active service worker is counted skippedBusy');
    assert.equal(result.skippedYoung, 0);
    assert.ok(serviceWorkers.every((w) => w.ready), 'all service workers stay live');
    const status = pool.getStatus();
    assert.equal(status.retireSkippedBusy, 4, 'lifetime total accumulates');
    assert.equal(status.retireSkippedYoung, 0);
  } finally {
    await pool.close();
  }
});

test('Floor: a worker idle 2 min but spawned 60 s ago is NOT retired (skippedYoung)', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const serviceWorkers = pool._serviceWorkers;
    assert.equal(serviceWorkers.length, 4);
    // Idle past the 60 s floor but younger than the 5 min lifetime floor.
    for (const w of pool._workers) w.startedAt = Date.now() - 60_000;
    for (const w of serviceWorkers) w.lastActiveAt = Date.now() - 120_000;
    const result = await pool.retireIdleWorkers({ keep: 2, reason: 'capacity-pressure', idleMs: 0 });
    assert.equal(result.retired, 0, 'no worker may be retired within 5 min of its own spawn');
    assert.equal(result.skippedYoung, 4, 'every young service worker is counted skippedYoung');
    assert.equal(result.skippedBusy, 0);
    assert.ok(serviceWorkers.every((w) => w.ready), 'all service workers stay live');
    assert.equal(pool.getStatus().retireSkippedYoung, 4, 'lifetime total accumulates');
  } finally {
    await pool.close();
  }
});

test('Floor: ghost-timeout is exempt -- the same young/idle worker IS retired', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const serviceWorkers = pool._serviceWorkers;
    assert.equal(serviceWorkers.length, 4);
    // Same shape as the skippedBusy test (answered 5 s ago, spawned 60 s ago):
    // ghost-timeout must ignore BOTH floors -- it is about a stuck op, not
    // reclamation, and delay would keep a wedged worker alive past its cure.
    for (const w of pool._workers) w.startedAt = Date.now() - 60_000;
    for (const w of serviceWorkers) w.lastActiveAt = Date.now() - 5_000;
    const result = await pool.retireIdleWorkers({ keep: 2, reason: 'ghost-timeout', idleMs: 0 });
    assert.equal(result.retired, 3, 'keep:2 -> minimumKeep 3 at size 6, so 3 of 4 service workers retire');
    assert.equal(result.skippedBusy, 0);
    assert.equal(result.skippedYoung, 0);
  } finally {
    await pool.close();
  }
});

// A retired slot keeps
// its handle in pool._workers but has no isolate, so it holds no SQLite read connection
// and is ALREADY in a reader gap. recycleReadonlyConnections must count only live handles
// (isLive === ready || startPromise), else `recycled < requested` forever after the first
// retirement and server.js denies every TRUNCATE with reader_gap_missing.
//
// The spies below replace requestReadonlyRecycle on the real handles (an instance property
// shadows the prototype method), so no worker message round-trip is needed; that is what
// lets a case force a single `false` deterministically.

// Installs a counting spy on each handle's requestReadonlyRecycle. Returns the call log.
function spyRecycle(workers, answer) {
  const calls = [];
  for (const worker of workers) {
    worker.requestReadonlyRecycle = (reason) => {
      calls.push({ index: worker.index, reason });
      return Promise.resolve(typeof answer === 'function' ? answer(worker) : answer);
    };
  }
  return calls;
}

// Retires `count` service workers through the real retirement path (keep=live count).
async function retireSome(pool, count) {
  const agedAt = Date.now() - (10 * 60_000 + 60_000);
  for (const w of pool._workers) { w.lastActiveAt = agedAt; w.startedAt = agedAt; }
  const result = await pool.retireIdleWorkers({ keep: pool._workers.length - count, idleMs: 0, reason: 'retire-test' });
  assert.equal(result.retired, count, `test setup: expected ${count} retirements`);
  return result;
}

test('recycleReadonlyConnections skips retired slots and reports skippedNoIsolate', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    await retireSome(pool, 3);
    const live = pool._workers.filter((w) => w.isLive);
    const retired = pool._workers.filter((w) => !w.isLive);
    assert.equal(live.length, 3, 'test assumption: 3 of 6 slots remain live after retiring 3');
    assert.equal(retired.length, 3);
    assert.ok(retired.every((w) => w.retired === true && w.worker === null), 'retired slots hold no isolate');

    const liveCalls = spyRecycle(live, true);
    // The retired handles must never be asked to recycle.
    const retiredCalls = spyRecycle(retired, true);

    const result = await pool.recycleReadonlyConnections('test');

    assert.equal(result.requested, live.length, 'requested counts live handles only');
    assert.equal(result.recycled, live.length, 'every live handle recycled -> gate may open');
    assert.equal(result.skippedNoIsolate, retired.length, 'retired slots are already in a reader gap');
    assert.equal(liveCalls.length, live.length);
    assert.ok(liveCalls.every((c) => c.reason === 'test'));
    assert.equal(retiredCalls.length, 0, 'a retired handle is never asked to recycle');
  } finally {
    await pool.close();
  }
});

test('one live handle refusing to recycle keeps recycled at requested - 1', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    await retireSome(pool, 3);
    const live = pool._workers.filter((w) => w.isLive);
    const retired = pool._workers.filter((w) => !w.isLive);
    assert.equal(live.length, 3);
    const refused = live[0].index;
    const liveCalls = spyRecycle(live, (w) => w.index !== refused);
    const retiredCalls = spyRecycle(retired, true);

    const result = await pool.recycleReadonlyConnections('test');

    assert.equal(result.requested, live.length);
    assert.equal(result.recycled, result.requested - 1, 'a refusing live handle keeps the gate closed');
    assert.equal(result.skippedNoIsolate, retired.length);
    assert.equal(liveCalls.length, live.length, 'every live handle is still asked');
    assert.equal(retiredCalls.length, 0);
  } finally {
    await pool.close();
  }
});

test('with every slot closed there is nothing to recycle', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    for (const worker of pool._workers) await worker.close(0);
    assert.equal(pool._workers.filter((w) => w.isLive).length, 0, 'test assumption: no live slot left');

    const calls = spyRecycle(pool._workers, true);
    const result = await pool.recycleReadonlyConnections('test');

    assert.equal(result.requested, 0);
    assert.equal(result.recycled, 0, 'recycled === requested keeps the caller gate semantics honest');
    assert.equal(result.skippedNoIsolate, pool._workers.length);
    assert.equal(calls.length, 0, 'no closed handle is asked to recycle');
  } finally {
    await pool.close();
  }
});

// Real worker_threads, no spies. A live worker holding NO readonly handle must still
// answer `recycled: true` -- it is in a reader gap by definition -- otherwise a plain idle
// pool never certifies a reader gap and server.js's TRUNCATE gate stays shut.
// `readRemoteSecuritySummary` is the op used because it is a plain `_readonlyDb(payload.dbPath)`
// read: it opens (and, on recycle, drops) the worker's readonly handle with no domain flip.
function makeReadonlyFixtureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readonly-pool-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const seed = new Database(dbPath);
  try {
    seed.pragma('journal_mode = WAL');
    seed.exec('CREATE TABLE ctm_device_tokens (id TEXT PRIMARY KEY, revoked_at TEXT, expires_at TEXT);');
    seed.prepare('INSERT INTO ctm_device_tokens (id) VALUES (?)').run('d1');
  } finally {
    seed.close();
  }
  return { dir, dbPath };
}

test('a real idle pool (no readonly op served) certifies every live slot', async () => {
  const pool = createReadPoolClient({ size: 3, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const live = pool._workers.filter((w) => w.isLive);
    assert.equal(live.length, 3, 'test assumption: 3 live slots');

    const result = await pool.recycleReadonlyConnections('real-idle-pool');

    assert.equal(result.requested, live.length);
    assert.equal(result.recycled, result.requested, 'a live worker with no readonly handle is already in a reader gap');
    assert.equal(result.skippedNoIsolate, 0);
  } finally {
    await pool.close();
  }
});

test('a real pool whose workers served readonly ops certifies every live slot', async () => {
  const { dir, dbPath } = makeReadonlyFixtureDir();
  const pool = createReadPoolClient({ size: 3, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    for (let i = 0; i < 6; i++) {
      await pool.request('readRemoteSecuritySummary', { dbPath, connectedDeviceIds: [], nowMs: Date.now() });
    }
    const live = pool._workers.filter((w) => w.isLive);
    assert.equal(live.length, 3, 'test assumption: the reads retired no slot');

    const result = await pool.recycleReadonlyConnections('real-served-pool');

    assert.equal(result.requested, live.length);
    assert.equal(result.recycled, result.requested, 'every live worker answers true once its readonly handle is dropped');
    assert.equal(result.skippedNoIsolate, 0);

    // The recycle drops the handle, not the worker: the pool still serves reads afterwards.
    const again = await pool.request('readRemoteSecuritySummary', { dbPath, connectedDeviceIds: [], nowMs: Date.now() });
    assert.equal(again.authorizedDeviceCount, 1, 'the pool still serves readonly reads after a recycle');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Floor: a worker idle >= 60 s and alive >= 5 min IS retired by capacity-pressure', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const serviceWorkers = pool._serviceWorkers;
    assert.equal(serviceWorkers.length, 4);
    // Past both floors: eligible with no idleMs passed at all (the pressure shape).
    for (const w of pool._workers) w.startedAt = Date.now() - 600_000;
    for (const w of serviceWorkers) w.lastActiveAt = Date.now() - 60_000;
    const result = await pool.retireIdleWorkers({ keep: 2, reason: 'capacity-pressure' });
    assert.equal(result.retired, 3, 'all floor-passing service workers down to minimumKeep retire');
    assert.equal(result.skippedBusy, 0);
    assert.equal(result.skippedYoung, 0);
    // The pool still answers (lazy respawn on the next request).
    const res = await pool.request('ping', { ts: 11 });
    assert.deepEqual(res, { pong: true, ts: 11 });
  } finally {
    await pool.close();
  }
});
