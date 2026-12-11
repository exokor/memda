'use strict';
// unit pins for the boot-reach timeline and the readiness kick.
//
//   Each milestone string logs exactly once, even when mark() is called 3 times.
//   No line after now() > horizonMs.
//   mark() with a throwing log does not throw.
//   `_loadMachinePoolState`'s returned promise resolves/rejects exactly as before.
//   5 kicks while one run is in flight ⇒ exactly 2 refreshes (single-flight + one follow-up).
//   admissionsChanged: kicks on the 1st and the 3rd call only.
//   CTM_CATALOG_READY_KICK=0 ⇒ zero kicks, milestones still logged.
//
// No timers, no network, no ports: every seam (clock, log, refresher) is injected.
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../../../tools/wait-for');
const { createBootReach, catalogReadyKickEnabled, DEFAULT_HORIZON_MS } = require('../lib/boot-reach');
// Drives the REAL worker (the single flight lives in ITS `refreshCatalogsNow`), so the same
// fakes the session-scope suite uses are repeated here in miniature.
const { startHostedSyncWorker } = require('../lib/hosted-sync-worker');
const machineRegistryModule = require('../lib/machine-registry');
const catalogModule = require('../lib/remote-machine-catalog');
const memorySyncModule = require('../lib/memory-sync');
const reachLinksModule = require('../lib/reach-links');

function patch(target, name, replacement) {
  const original = target[name];
  target[name] = replacement;
  return () => { target[name] = original; };
}

function fakeDb(rows = []) {
  return {
    getCurrentHostedInstanceId: () => 'hub-local',
    listMachineRows: () => rows.map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  };
}

function machineRow(instanceId, extra = {}) {
  return { instanceId, enabled: 1, ...extra };
}

function fakePopulation({ admitted = [], coordinator } = {}) {
  const admittedNow = () => admitted.slice();
  const shape = {
    admittedPeerIds: admittedNow,
    isAdmittedPeer: (id) => admittedNow().includes(String(id)),
    bulkReplicaPeerIds: admittedNow,
    isBulkReplicaPeer: (id) => admittedNow().includes(String(id)),
  };
  if (coordinator !== undefined) shape.snapshot = () => ({ coordinator });
  return shape;
}

/** A recorder: `lines` is the raw log sink, `marks` the parsed `[boot-reach] <name> +<ms>ms <detail>`. */
function recorder() {
  const lines = [];
  return {
    lines,
    log: (line) => { lines.push(String(line)); },
    marks: () => lines.map((line) => {
      const match = /^\[boot-reach\] (\S+) \+(\d+)ms(?: (.*))?$/.exec(line);
      return match ? { name: match[1], at: Number(match[2]), detail: match[3] || '' } : null;
    }).filter(Boolean),
  };
}

/**
 * A manual deferred, so a test can hold one refresher call "in flight" while it kicks again.
 * It resolves with a real `refreshAll` SUCCESS SHAPE by default: the worker reads a falsy
 * resolution as "stopped mid-flight" (hosted-sync-worker.js `run`), so a bare `resolve()` would
 * exercise the wrong branch.
 */
const CATALOG_OK = { ok: true, refreshed: 1, skipped: 0, results: [] };
function deferred(value = CATALOG_OK) {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve: (v = value) => resolve(v) };
}

// ---------------------------------------------------------------------------
// One line per distinct milestone string
// ---------------------------------------------------------------------------

test('a milestone logs exactly once however often mark() is called', () => {
  const rec = recorder();
  let clock = 1234;
  const reach = createBootReach({ now: () => clock, log: rec.log });
  reach.mark('owner-armed');
  reach.mark('owner-armed');
  reach.mark('owner-armed');
  clock = 4321;
  reach.mark('caches-loaded', 'coordinator=true');
  reach.mark('caches-loaded', 'coordinator=true');
  assert.deepEqual(rec.marks(), [
    { name: 'owner-armed', at: 1234, detail: '' },
    { name: 'caches-loaded', at: 4321, detail: 'coordinator=true' },
  ]);
});

// ---------------------------------------------------------------------------
// The boot window
// ---------------------------------------------------------------------------

test('nothing is logged once now() is past horizonMs', () => {
  const rec = recorder();
  let clock = DEFAULT_HORIZON_MS;
  const reach = createBootReach({ now: () => clock, log: rec.log });
  reach.mark('at-the-horizon'); // now() === horizonMs is still inside the window
  clock = DEFAULT_HORIZON_MS + 1;
  reach.mark('past-the-horizon');
  assert.deepEqual(rec.marks().map((m) => m.name), ['at-the-horizon']);

  const tight = recorder();
  const small = createBootReach({ now: () => 250, horizonMs: 200, log: tight.log });
  small.mark('too-late');
  assert.deepEqual(tight.lines, []);
});

// ---------------------------------------------------------------------------
// A faulty observer
// ---------------------------------------------------------------------------

test('a throwing log/clock never escapes mark()', () => {
  const reach = createBootReach({ now: () => 10, log: () => { throw new Error('log_sink_down'); } });
  assert.doesNotThrow(() => reach.mark('owner-armed'));
  const badClock = createBootReach({ now: () => { throw new Error('clock_down'); }, log: () => {} });
  assert.doesNotThrow(() => badClock.mark('owner-armed'));
  assert.doesNotThrow(() => badClock.kick('caches-loaded'));
  assert.doesNotThrow(() => badClock.admissionsChanged(['a']));
});

// ---------------------------------------------------------------------------
// `_loadMachinePoolState` keeps its exact resolution semantics
// ---------------------------------------------------------------------------

test('_loadMachinePoolState resolves and rejects exactly as before, marks attached', async () => {
  const S = require('../server/state');
  const runCtm = require('../server/parts/06-run-ctm');
  const diagnostics = require('../server/parts/59-api-diagnostics-2');
  const machinePool = require('../lib/machine-pool');

  const saved = {
    prepare: runCtm._prepareDbOwnerAndArm,
    poolGet: machinePool.getMachinePool,
    machineSelfStore: S.machineSelfStore,
    hubRoleStore: S.hubRoleStore,
    populationConfiguration: S.populationConfiguration,
    populationRuntime: S.populationRuntime,
    bootReach: S.bootReach,
  };
  const marks = [];
  try {
    S.bootReach = { mark: (name, detail) => marks.push([name, detail]), kick: (reason) => marks.push(['kick', reason]) };
    S.machineSelfStore = { load: () => Promise.resolve() };
    S.hubRoleStore = { load: () => Promise.resolve() };
    S.populationConfiguration = { load: () => Promise.resolve() };
    S.populationRuntime = { snapshot: () => ({ coordinator: true }) };
    machinePool.getMachinePool = () => ({ load: () => Promise.resolve() });

    // (1) A healthy boot: resolves with the same four-element array it always returned.
    runCtm._prepareDbOwnerAndArm = () => Promise.resolve();
    const ok = await diagnostics._loadMachinePoolState();
    assert.strictEqual(Array.isArray(ok), true, 'the returned promise still resolves to the same array');
    assert.strictEqual(ok.length, 4, 'pool / machine-self / hub-role / population');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(marks.map((m) => m[0]), ['owner-armed', 'hub-role-loaded', 'population-loaded', 'caches-loaded', 'kick']);
    assert.deepEqual(marks[3], ['caches-loaded', 'coordinator=true']);
    assert.deepEqual(marks[4], ['kick', 'caches-loaded']);

    // (2) A rejecting owner arm: the returned promise still REJECTS with that error (the observers
    // are attached to the same promises and swallow only their own faults — never the caller's).
    // A load that FAILED never reports its own success milestone (the name would be a lie), but the
    // two-settled milestone and its kick still fire: Tready is a settle, not a success.
    marks.length = 0;
    const boom = new Error('owner_arm_failed');
    runCtm._prepareDbOwnerAndArm = () => Promise.reject(boom);
    await assert.rejects(() => diagnostics._loadMachinePoolState(), (error) => error === boom);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(marks.map((m) => m[0]), ['caches-loaded', 'kick']);

    // (3) No boot-reach wired at all: the function must not even look at it.
    S.bootReach = undefined;
    runCtm._prepareDbOwnerAndArm = () => Promise.resolve();
    assert.strictEqual((await diagnostics._loadMachinePoolState()).length, 4);
  } finally {
    runCtm._prepareDbOwnerAndArm = saved.prepare;
    machinePool.getMachinePool = saved.poolGet;
    S.machineSelfStore = saved.machineSelfStore;
    S.hubRoleStore = saved.hubRoleStore;
    S.populationConfiguration = saved.populationConfiguration;
    S.populationRuntime = saved.populationRuntime;
    S.bootReach = saved.bootReach;
  }
});

// ---------------------------------------------------------------------------
// single-flight + one coalesced follow-up
// ---------------------------------------------------------------------------

test('five kicks while one run is in flight cause exactly two refreshes', async () => {
  // Puts the single flight + one coalesced follow-up in the WORKER's `refreshCatalogsNow`, so
  // this pin drives the real worker through the real kick path: `createBootReach` → `kick` →
  // `worker.refreshCatalogsNow` → `catalog.refreshAll`. A test-local coalescer would prove nothing.
  const rec = recorder();
  const calls = [];
  let gate = null;
  const restores = [
    patch(catalogModule, 'refreshAll', (deps) => {
      calls.push({ phase: gate ? 'kick' : 'sweep', trigger: deps.trigger });
      return gate ? gate.promise : Promise.resolve({ ok: true, refreshed: 1, skipped: 0, results: [] });
    }),
    patch(machineRegistryModule, 'probeMachinesOnce', async () => ({ ok: true, probed: 0, reachable: 0, results: [] })),
    patch(memorySyncModule, 'runBrainMemberRound', async () => ({ ok: true, members: [], pruned: 0 })),
    patch(reachLinksModule, 'getLinkStore', () => ({ list: () => [], live: () => null })),
  ];
  const worker = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' },
    db: fakeDb([machineRow('ctm-M1', { health: 'reachable' })]),
    fetch: async () => ({ ok: true, status: 200, headers: {}, json: async () => ({}) }),
    population: fakePopulation({ admitted: ['ctm-M1'], coordinator: false }),
    intervalMs: 60 * 60 * 1000,
  });
  try {
    await waitFor(() => worker.status().machines !== null, { label: 'the startup sweep' });
    const sweepCalls = calls.length;
    gate = deferred();
    const reach = createBootReach({ now: () => 100, log: rec.log, refreshCatalogsNow: (reason) => worker.refreshCatalogsNow(reason) });
    reach.kick('caches-loaded'); // run 1 — held open by the gate
    reach.kick('admission');
    reach.kick('admission');
    reach.kick('role-changed');
    reach.kick('population-changed');
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(calls.length - sweepCalls, 1, 'the four later kicks coalesced into one pending follow-up');
    gate.resolve();
    // The causal barrier is the kick's own milestone, which the refresher logs only once the run it
    // started has RESOLVED — never a sleep (tests/boot-reach.test.js is a TM-free file).
    await waitFor(() => rec.marks().length === 1, { label: "the starting kick's milestone" });
    // Now assert the count that matters: exactly two refreshes for five kicks — the single flight plus
    // ONE follow-up, never five.
    assert.strictEqual(calls.length - sweepCalls, 2, 'exactly two refreshAll calls for five kicks');
    assert.deepEqual(calls.slice(sweepCalls).map((c) => c.trigger), ['ready', 'ready'], "the kick's trigger is always 'ready'");
    // Only the kick that STARTED the run reports (ran:true); the four coalesced ones were answered
    // ran:false, and a milestone is logged once per process.
    assert.deepEqual(rec.marks().map((m) => m.name), ['kick:caches-loaded']);
  } finally {
    worker.stop();
    for (const restore of restores) restore();
  }
});

test('a kick before a refresher is bound is held and runs once when one binds', async () => {
  const rec = recorder();
  const reach = createBootReach({ now: () => 100, log: rec.log });
  reach.kick('caches-loaded'); // no refresher yet: no throw, held
  const calls = [];
  reach.setRefresher((reason) => { calls.push(reason); return Promise.resolve({ ran: true, scope: 0, refreshed: 0 }); });
  assert.deepEqual(calls, ['caches-loaded'], 'the held kick runs the moment a refresher binds');
  reach.setRefresher(null); // un-binding is legal too
  reach.kick('role-changed'); // held again
  reach.setRefresher((reason) => { calls.push(reason); return Promise.resolve({ ran: false, error: 'stopped', reason }); });
  reach.setRefresher((reason) => { calls.push('again:' + reason); return Promise.resolve({ ran: false }); }); // nothing left held
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['caches-loaded', 'role-changed']);
  await new Promise((resolve) => setImmediate(resolve));
  // Only the run that ran marks; ran:false (stopped) is not a milestone.
  assert.deepEqual(rec.marks().map((m) => m.name), ['kick:caches-loaded']);
});

test('the boot kick held before binding still marks only when it ran', async () => {
  const rec = recorder();
  const reach = createBootReach({ now: () => 100, log: rec.log });
  reach.kick('caches-loaded');
  reach.setRefresher(() => Promise.resolve({ ran: false, error: 'stopped' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rec.marks(), [], 'ran:false (stopped) is not a milestone');
});

// ---------------------------------------------------------------------------
// Only a genuinely new admitted id kicks
// ---------------------------------------------------------------------------

test('admissionsChanged kicks on the 1st and 3rd call only', async () => {
  const rec = recorder();
  const kicks = [];
  const reach = createBootReach({ now: () => 5, log: rec.log, refreshCatalogsNow: (reason) => { kicks.push(reason); return Promise.resolve({ ran: true, scope: 1, refreshed: 1 }); } });
  reach.admissionsChanged(['a']);
  await new Promise((resolve) => setImmediate(resolve));
  reach.admissionsChanged(['a']); // a lease renewal: no new id, no kick
  reach.admissionsChanged(['a', 'b']); // one new id: kick
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(kicks, ['admission', 'admission'], 'the renewal did not kick; the new id did');
  // Milestones are once per process, so the second kick re-logs nothing.
  assert.deepEqual(rec.marks().map((m) => m.name), ['admission:a', 'kick:admission', 'admission:b']);
  // A shrink then a re-grow kicks again (the previous set is replaced, not merged).
  reach.admissionsChanged([]);
  await new Promise((resolve) => setImmediate(resolve));
  reach.admissionsChanged(['a']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(kicks.length, 3, 'the re-grown id kicks again');
  assert.deepEqual(rec.marks().map((m) => m.name), ['admission:a', 'kick:admission', 'admission:b'], 'and logs nothing new');
});

// ---------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------

test('CTM_CATALOG_READY_KICK=0 disables the kicks but keeps the milestones', async () => {
  const previous = process.env.CTM_CATALOG_READY_KICK;
  try {
    process.env.CTM_CATALOG_READY_KICK = '0';
    assert.strictEqual(catalogReadyKickEnabled(), false, "the polarity: only '0' turns it off");
    const rec = recorder();
    const calls = [];
    const reach = createBootReach({ now: () => 7, log: rec.log, refreshCatalogsNow: (reason) => { calls.push(reason); return Promise.resolve({ ran: true }); } });
    reach.mark('caches-loaded', 'coordinator=false');
    reach.kick('caches-loaded');
    reach.admissionsChanged(['box-a']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [], 'off means zero refreshes');
    assert.deepEqual(rec.marks().map((m) => m.name), ['caches-loaded', 'admission:box-a'], 'milestones still log');
    assert.strictEqual(rec.marks()[0].detail, 'coordinator=false');

    process.env.CTM_CATALOG_READY_KICK = '1';
    assert.strictEqual(catalogReadyKickEnabled(), true);
    delete process.env.CTM_CATALOG_READY_KICK;
    assert.strictEqual(catalogReadyKickEnabled(), true, 'default ON in source');
  } finally {
    if (previous === undefined) delete process.env.CTM_CATALOG_READY_KICK;
    else process.env.CTM_CATALOG_READY_KICK = previous;
  }
});
