'use strict';

// A probe
// sweep that writes nothing is invisible today. A past failure froze every machine row across
// several restarts and no log line named the fault: the walk has FOUR reachable branches
// (empty scope, spot-note discarded, a throw out of the sweep, and a real probe), and only the last
// one leaves evidence. Every `probeMachinesOnce` return now carries a `sweep` verdict — `verdict`,
// `at`, `elapsedMs`, `enabled`, `scoped`, `probed`, `discardedProbes`, `error` — serves it at
// `sync.machines.sweep`, and logs exactly one line per non-`probed` verdict per 10 min so a 15 s
// cadence cannot flood the log. Behaviour is otherwise unchanged ("no behaviour change").
//
// Pure by construction: no listener, no port, no CTM db, no timer, no wall clock. The hub clock is
// injected (`deps.now`), the resume stamp is injected (`deps.lastResumeAt`), the box side is a fetch
// double, and the log's own rate limit runs on an injected clock too. Ids are invented (`box-1`).
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-health-grace.js ../lib/hosted-sync-worker.js ../lib/instance-sync-status.js ../lib/hosted-sync-worker/

const test = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../lib/machine-registry');
const grace = require('../lib/machine-health-grace');
const { startHostedSyncWorker } = require('../lib/hosted-sync-worker');
const { buildInstanceSyncStatus } = require('../lib/instance-sync-status');

const T0 = 1_700_000_000_000; // a fixed hub clock; never Date.now()
const MANIFEST_PATH = '/api/sync/manifest';

// --- fakes ------------------------------------------------------------------------------------

/** One machines row, as db.listMachineRows() returns it. */
function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/**
 * The machines owner plus the persisted peer history in one in-memory double. `readPeerHostHistory`
 * mirrors lib/storage/peer-host-history-store.js's contract (the newest `limit` rows at or before
 * `untilMs`, with the machine's own `checkedAt`), which is what makes a SEEDED stats entry reachable
 * without a database.
 */
function createFakeDb({ rows = [], samples = [], checkedAt = 0, throwOnRows = null } = {}) {
  const store = new Map();
  for (const row of rows) store.set(row.instanceId, { ...row });
  const calls = [];
  return {
    store,
    calls,
    listMachineRows() {
      if (throwOnRows) throw throwOnRows;
      return [...store.values()].map((row) => ({ ...row }));
    },
    readPeerHostHistory(args = {}) {
      calls.push({ action: 'readPeerHostHistory', ...args });
      const limit = Number(args.limit) || samples.length;
      const until = Number(args.untilMs) || 0;
      return { samples: samples.filter((s) => s.at <= until).slice(-limit).map((s) => ({ ...s })), checkedAt };
    },
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', instanceId: row.instanceId });
      store.set(row.instanceId, { ...(store.get(row.instanceId) || {}), ...row });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId });
      const row = store.get(instanceId);
      if (!row) return 0;
      store.set(instanceId, { ...row, health: String(patch.health || row.health), lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0 });
      return 1;
    },
  };
}

/**
 * The box-side fetch double: the manifest probe answers for the dialled host, `/api/host/stats`
 * answers a sample, and every other post-probe leg is a 404 (a box older than those routes), which
 * every reader already treats as "no news".
 */
function boxFetch() {
  const calls = [];
  const impl = async (url) => {
    const { hostname, pathname } = new URL(url);
    calls.push({ boxId: hostname, pathname });
    await Promise.resolve(); // a real suspension: a network read, not a synchronous collapse
    if (pathname === MANIFEST_PATH) return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    if (pathname === '/api/host/stats') return { ok: true, status: 200, json: async () => ({ latest: { at: T0, cpuPct: 42 } }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  return impl;
}

/** One sweep at the injected hub clock. `awayPathProxyExists` keeps the sweep off the real home dir. */
function sweepOnce(db, fetchImpl, deps = {}) {
  return registry.probeMachinesOnce({ fetchImpl }, {
    db,
    now: () => T0,
    awayPathProxyExists: false,
    machinePool: { hasPool: () => false }, // not a pool member: no rotation/roster dial
    ...deps,
  });
}

/** Capture console.warn for the duration of `run` (sync or async). */
async function warningLines(run) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    await run();
  } finally {
    console.warn = original;
  }
  return lines;
}

/** Wait for a condition without measuring a duration: only `setImmediate` turns are spent. */
async function until(predicate, what, rounds = 2000) {
  for (let i = 0; i < rounds; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** An empty, fail-closed population: no admitted peer, so the sweep has rows but no targets. */
function emptyPopulation() {
  return {
    admittedPeerIds: () => [],
    isAdmittedPeer: () => false,
    bulkReplicaPeerIds: () => [],
    isBulkReplicaPeer: () => false,
  };
}

test.beforeEach(() => registry._resetMachineRegistryStateForTests());

// --- Every verdict, with its counts ------------------------------------------------------

test('probed: a sweep that dialled a box carries verdict probed and its counts', async () => {
  const db = createFakeDb({ rows: [machineRow()] });

  const result = await sweepOnce(db, boxFetch());

  assert.deepEqual(result.sweep, {
    verdict: 'probed',
    at: T0,
    elapsedMs: 0,
    enabled: 1,
    scoped: 1,
    probed: 1,
    discardedProbes: 0,
    error: '',
  });
});

test('empty_scope: enabled rows the scope admits none of still leave a verdict', async () => {
  const db = createFakeDb({ rows: [machineRow(), machineRow({ instanceId: 'box-2', url: 'http://box-2:3556' })] });

  const result = await sweepOnce(db, boxFetch(), { ambientTargetIds: () => [] });

  assert.deepEqual(result.sweep, {
    verdict: 'empty_scope',
    at: T0,
    elapsedMs: 0,
    enabled: 2,
    scoped: 0,
    probed: 0,
    discardedProbes: 0,
    error: '',
  });
});

test('discarded: a sweep that started before the resume names itself', async () => {
  const db = createFakeDb({ rows: [machineRow()] });

  const result = await sweepOnce(db, boxFetch(), { lastResumeAt: () => T0 + 5_000 });

  assert.deepEqual(result.sweep, {
    verdict: 'discarded',
    at: T0,
    elapsedMs: 0,
    enabled: 1,
    scoped: 1,
    probed: 0,
    discardedProbes: 0,
    error: '',
  });
});

test('error: a dependency that throws inside the sweep carries verdict error and the message', async () => {
  const long = 'x'.repeat(300);
  const db = createFakeDb({ rows: [machineRow()], throwOnRows: new Error(long) });
  const worker = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' }, // no CTM_SYNC_PEERS: the machines-only loop
    db,
    fetch: boxFetch(),
    population: emptyPopulation,
    intervalMs: 60 * 60 * 1000, // the cadence is out of the way; the start-up tick is the one that runs
  });
  try {
    await until(() => worker.status().machines !== null, 'the start-up sweep');
    const sweep = worker.status().machines.sweep;
    assert.equal(worker.status().machines.ok, false, 'the sweep reports the failure it hit');
    assert.equal(sweep.verdict, 'error');
    assert.equal(sweep.error.length, 200, 'the message is bounded');
    assert.equal(sweep.error, long.slice(0, 200));
    assert.equal(sweep.probed, 0);
    assert.equal(sweep.enabled, 0, 'a sweep that threw before its scope read claims no counts');
    assert.equal(typeof sweep.at, 'number');
    assert.ok(sweep.elapsedMs >= 0);
  } finally {
    worker.stop();
  }
});

// --- One log line per non-probed verdict per 10 min ---------------------------------------

test('two non-probed verdicts inside 600 s log once, and again after 600 s', () => {
  const sweepOf = (verdict) => ({ verdict, elapsedMs: 4, enabled: 2, scoped: 0, probed: 0, error: '' });
  let clock = T0;

  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    grace.noteSweepVerdict(sweepOf('empty_scope'), { now: () => clock });
    clock = T0 + 15_000; // the production cadence
    grace.noteSweepVerdict(sweepOf('empty_scope'), { now: () => clock });
    clock = T0 + 599_999; // one ms inside the window
    grace.noteSweepVerdict(sweepOf('empty_scope'), { now: () => clock });
    assert.equal(lines.length, 1, 'a 15 s cadence costs one line per verdict per 10 min');
    assert.equal(lines[0], '[machine-sweep] verdict=empty_scope elapsedMs=4 enabled=2 scoped=0 probed=0 error=');

    clock = T0 + 600_000; // the boundary: the window has closed
    grace.noteSweepVerdict(sweepOf('empty_scope'), { now: () => clock });
    assert.equal(lines.length, 2, 'at exactly 600 s the verdict is reported again');

    // The rate limit is PER VERDICT: a different non-probed verdict is not suppressed by the first.
    grace.noteSweepVerdict(sweepOf('discarded'), { now: () => clock });
    assert.equal(lines.length, 3);
    assert.equal(lines[2], '[machine-sweep] verdict=discarded elapsedMs=4 enabled=2 scoped=0 probed=0 error=');

    // `probed` is never logged — it is the normal case, not news.
    clock = T0 + 2_000_000;
    grace.noteSweepVerdict(sweepOf('probed'), { now: () => clock });
    assert.equal(lines.length, 3, 'a healthy sweep stays silent');
  } finally {
    console.warn = original;
  }
});

test('the running worker logs a non-probed verdict once — through both loops\' publish point', async () => {
  const db = createFakeDb({ rows: [machineRow()] });
  const worker = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' },
    db,
    fetch: boxFetch(),
    population: emptyPopulation, // an empty session scope: rows but no admitted targets
    intervalMs: 60 * 60 * 1000,
  });
  let lines = [];
  try {
    lines = await warningLines(async () => {
      await until(() => worker.status().machines !== null, 'the start-up sweep');
    });
  } finally {
    worker.stop();
  }
  assert.equal(worker.status().machines.sweep.verdict, 'empty_scope');
  // The REAL worker runs on the real clock, so elapsedMs is whatever the sweep took (0 or 1 ms under
  // load) — the contract is one line with these fields, not a zero duration.
  const sweepLines = lines.filter((line) => line.startsWith('[machine-sweep]'));
  assert.equal(sweepLines.length, 1, 'the served verdict reaches the log exactly once');
  assert.match(sweepLines[0], /^\[machine-sweep\] verdict=empty_scope elapsedMs=\d+ enabled=1 scoped=0 probed=0 error=$/);
});

// --- The served status carries the verdict ------------------------------------------------

test('sync.machines.sweep is served straight off the worker machines block', () => {
  const sweep = { verdict: 'discarded', at: T0, elapsedMs: 12, enabled: 4, scoped: 4, probed: 0, discardedProbes: 0, error: '' };
  const base = { env: {}, manifest: { instanceId: 'hub-local', sync: { peerInstanceId: 'ctm-peer' } }, schema: { ownership: { implemented: true }, outbox: { implemented: true } } };

  const served = buildInstanceSyncStatus({ ...base, schema: { ...base.schema, worker: { started: false, reason: 'no_peers', intervalMs: 15_000, machines: { probed: 0, sweep } } } });
  assert.deepEqual(served.machines.sweep, sweep);

  const absent = buildInstanceSyncStatus({ ...base, schema: { ...base.schema, worker: { started: false, reason: 'no_peers', intervalMs: 15_000 } } });
  assert.equal(absent.machines.sweep, null, 'no sweep yet reads as null, never undefined');

  const noWorker = buildInstanceSyncStatus({ ...base, schema: base.schema });
  assert.equal(noWorker.machines.sweep, null);
});

// --- The row says whether its stats were really read --------------------------------------

test('stats carry `seeded` — true for a persisted seed, false once a live read replaced it', async () => {
  const persisted = { at: T0 - 60_000, cpuPct: 2 };
  const db = createFakeDb({ rows: [machineRow()], samples: [persisted], checkedAt: T0 - 55_000 });

  const seeded = registry.listMachines({ db, now: () => T0 }).machines[0].stats;
  assert.deepEqual(seeded, { sample: persisted, checkedAt: T0 - 55_000, seeded: true }, 'a persisted seed is not a read');

  await sweepOnce(db, boxFetch(), { ambientTargetIds: () => ['box-1'] });
  const live = registry.listMachines({ db, now: () => T0 }).machines[0].stats;
  assert.deepEqual(live, { sample: { at: T0, cpuPct: 42 }, checkedAt: T0, seeded: false }, 'a real read drops the seed');
});
