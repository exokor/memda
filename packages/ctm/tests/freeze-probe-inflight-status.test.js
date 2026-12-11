'use strict';

// The server-memory row's new `inFlight` block is fed by two cheap,
// additive status reads -- "what is this read-pool worker running RIGHT NOW" (currentOp /
// currentOpAgeMs / occupiedCount) and "which db-owner client requests are still outstanding"
// (pendingOps). Both are instrumentation only: every pre-existing field keeps its meaning, and
// buildRefusalSnapshot's perWorker output (which now shares the `oldestOccupied` helper) must be
// byte-identical to the loop it replaced.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createReadPoolClient } = require('../lib/read-pool-client');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { buildRefusalSnapshot, oldestOccupied } = require('../lib/read-pool-telemetry');

// The real wiring lives inline in server.js's _serverMemorySampler block; lift the arrow function
// out of the source and run it against fakes, the way the existing server.js source-pin tests do.
function extractInFlightSource() {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('  inFlightSource: () => {');
  assert.notEqual(start, -1, 'server.js must still wire inFlightSource into the server-memory sampler');
  const end = source.indexOf('\n  },\n  regionSampler: _sessionResourceSampler,', start);
  assert.notEqual(end, -1, 'the inFlightSource block must still be followed by regionSampler: _sessionResourceSampler');
  return source.slice(start, end + '\n  },'.length);
}

test('server.js\'s wired inFlightSource reports occupied read-pool workers, both db-owner clients, and recent main-loop spans', () => {
  const sandbox = {
    _ctmReadPool: {
      getStatus: () => ({
        workers: [
          { currentOp: 'loadMessages', currentOpAgeMs: 1_200, occupiedCount: 2 },
          { currentOp: null, currentOpAgeMs: 0, occupiedCount: 0 },
          { currentOp: 'serializeSession', currentOpAgeMs: 40, occupiedCount: 1 },
        ],
      }),
    },
    _ctmDbWorker: { getStatus: () => ({ pendingOps: [{ op: 'writeMessage', ageMs: 30, started: true }] }) },
    _ctmDbMaintenanceWorker: { getStatus: () => ({ pendingOps: [] }) },
    _perfTracker: {
      getRecentSpans: () => ({
        // The real shape (lib/perf-tracker.js): { recent: [{name, dur, start, end}], top: [{name, ms}] }.
        recent: [{ name: 'db.query', dur: 220.4 }, { name: 'fs.read', dur: 12 }, { name: 'gc.minor', dur: 80 }],
        top: [{ name: 'db.query', ms: 220.4 }],
      }),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`const __block = { ${extractInFlightSource()} }; this.inFlightSource = __block.inFlightSource;`, sandbox);
  // JSON round trip: the vm realm's objects have a foreign prototype, which strict deepEqual rejects.
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.inFlightSource())), {
    readPool: [
      { w: 0, op: 'loadMessages', ageMs: 1_200, n: 2 },
      { w: 2, op: 'serializeSession', ageMs: 40, n: 1 },
    ],
    dbOwner: { base: [{ op: 'writeMessage', ageMs: 30, started: true }], maintenance: [] },
    // Sub-50 ms spans are dropped (they name nothing), order preserved, capped at 8.
    mainSpans: [{ name: 'db.query', ms: 220 }, { name: 'gc.minor', ms: 80 }],
  });
});

test('the wired inFlightSource degrades to empty/null shapes when the pool, workers or tracker are absent', () => {
  const sandbox = { _ctmReadPool: null, _ctmDbWorker: null, _ctmDbMaintenanceWorker: null, _perfTracker: null };
  vm.createContext(sandbox);
  vm.runInContext(`const __block = { ${extractInFlightSource()} }; this.inFlightSource = __block.inFlightSource;`, sandbox);
  // JSON round trip: the vm realm's objects have a foreign prototype, which strict deepEqual rejects.
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.inFlightSource())), { readPool: [], dbOwner: { base: [], maintenance: [] }, mainSpans: [] });
});

test('read-pool getStatus().workers[] names the oldest occupied op, its age, and the occupied count', async () => {
  const pool = createReadPoolClient({ size: 2, idleRetireCheckMs: 3_600_000 });
  try {
    const started = Date.now();
    pool._workers[0].occupied.set('req-a', { op: 'loadMessages', startedAt: started - 1_500, enqueuedAt: started - 1_600 });
    pool._workers[0].occupied.set('req-b', { op: 'serializeSession', startedAt: started - 100, enqueuedAt: started - 120 });

    const status = pool.getStatus();
    const busy = status.workers[0];
    assert.equal(busy.currentOp, 'loadMessages', 'the OLDEST occupied entry names the op in flight');
    assert.ok(busy.currentOpAgeMs >= 1_500 && busy.currentOpAgeMs < 60_000, `ageMs=${busy.currentOpAgeMs}`);
    assert.equal(busy.occupiedCount, 2, 'both entries are counted, not just the oldest');

    const idle = status.workers[1];
    assert.equal(idle.currentOp, null, 'an idle worker reports null, never undefined');
    assert.equal(idle.currentOpAgeMs, 0);
    assert.equal(idle.occupiedCount, 0);
    // Purely additive: the pre-existing per-worker fields are all still there and unchanged in kind.
    assert.equal(typeof idle.ready, 'boolean');
    assert.equal(typeof idle.inFlight, 'number');
    assert.ok(idle.memory && typeof idle.memory === 'object');
  } finally {
    await pool.close();
  }
});

test('oldestOccupied returns the earliest-started entry, and null for an empty/absent-free map', () => {
  assert.equal(oldestOccupied(new Map()), null);
  assert.equal(oldestOccupied(new Map([
    ['a', { op: 'a', startedAt: 20 }],
    ['b', { op: 'b', startedAt: 10 }],
    ['c', { op: 'c', startedAt: 30 }],
  ])).op, 'b', 'the smallest startedAt wins, not the newest-inserted');
  // Insertion order breaks ties, exactly like the inline loop it replaced.
  assert.equal(oldestOccupied(new Map([
    ['first', { op: 'first', startedAt: 5 }],
    ['second', { op: 'second', startedAt: 5 }],
  ])).op, 'first');
});

test('buildRefusalSnapshot perWorker output is unchanged -- same fields, same oldest-op rule, same ghost count', () => {
  const now = 10_000;
  const workers = [
    {
      index: 0,
      ready: true,
      retired: false,
      inFlight: 2,
      occupied: new Map([
        ['r1', { op: 'listSessions', startedAt: 9_000, enqueuedAt: 8_000 }],
        ['r2', { op: 'loadMessages', startedAt: 9_500, enqueuedAt: 9_000, orphanedAt: 9_600 }],
      ]),
    },
    { index: 1, ready: false, retired: true, inFlight: 0, occupied: new Map() },
  ];
  const snapshot = buildRefusalSnapshot({
    now,
    op: 'loadMessages',
    requestClass: 'interactive',
    reason: 'queue-full',
    workers,
    liveSize: 2,
    waitersByClass: { interactive: [{ enqueuedAt: 9_000 }], service: [], batch: [] },
    running: { interactive: 2, service: 0, batch: 0 },
    lastEmptyAtInteractive: 1_000,
  });
  assert.deepEqual(snapshot.perWorker, [
    { index: 0, ready: true, retired: false, inFlight: 2, currentOp: 'listSessions', currentOpAgeMs: 1_000 },
    { index: 1, ready: false, retired: true, inFlight: 0, currentOp: null, currentOpAgeMs: 0 },
  ]);
  assert.equal(snapshot.ghosts, 1, 'a caller that gave up while the worker still ran it is still a ghost');
  assert.equal(snapshot.oldestWaiterAgeMs, 1_000);
  assert.deepEqual(snapshot.waiting, { interactive: 1, service: 0, batch: 0 });
});

test('db-owner getStatus().pendingOps lists at most the 5 oldest requests with op/ageMs/started', async () => {
  const client = createDbOwnerWorkerClient({ dbPath: '/tmp/ctm-freeze-probe-unit.db', logger: { warn() {}, log() {} } });
  try {
    const now = 1_000_000;
    client._pending = new Map();
    for (let i = 0; i < 8; i += 1) {
      client._pending.set(`req-${i}`, {
        op: `op-${i}`,
        enqueuedAt: now - (i * 1_000),
        startedAt: i % 2 === 0 ? now - 400 : 0,
        // close() rejects everything still pending, so the fakes need a resolvable reject.
        reject: () => {},
      });
    }
    const status = client.getStatus();
    assert.equal(status.pendingOps.length, 5, 'bounded to the 5 oldest, never the whole pending set');
    assert.deepEqual(status.pendingOps.map((entry) => entry.op), ['op-7', 'op-6', 'op-5', 'op-4', 'op-3']);
    assert.deepEqual(status.pendingOps.map((entry) => entry.started), [false, true, false, true, false],
      'started === (startedAt > 0): a request the worker has begun, not merely accepted');
    assert.ok(status.pendingOps[0].ageMs >= 7_000, `ageMs=${status.pendingOps[0].ageMs}`);
    assert.deepEqual(status.pendingOps[0], { op: 'op-7', ageMs: status.pendingOps[0].ageMs, started: false });
    // Additive: the pre-existing pending count is still the FULL set, not the 5-entry sample.
    assert.equal(status.pendingClientRequests, 8);
  } finally {
    await client.close();
  }
});

test('db-owner pendingOps is empty (not absent) on an idle client', async () => {
  const client = createDbOwnerWorkerClient({ dbPath: '/tmp/ctm-freeze-probe-unit.db', logger: { warn() {}, log() {} } });
  try {
    client._pending = new Map();
    assert.deepEqual(client.getStatus().pendingOps, []);
  } finally {
    await client.close();
  }
});
