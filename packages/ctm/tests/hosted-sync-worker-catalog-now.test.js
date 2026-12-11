'use strict';
// The readiness
// kick's OWN acceptance — the event path must fetch exactly the boxes the tick would fetch, and it must
// fetch nothing else (no probe, no population data/history tick, no fleet reconcile, no brain round).
//
//   With a fake population whose snapshot().coordinator flips true and two reachable rows,
//          refreshCatalogsNow('caches-loaded') calls fetchCatalog for BOTH rows with trigger ready and
//          runs no probe/population/fleet code (the spies stay at their pre-kick call counts).
//   An empty session scope ⇒ { ok: true, ran: true, scope: 0 } and zero dials.
//   _sweepMachines and refreshCatalogsNow, given the SAME fakes, hand the catalog the SAME
//          session scope — the meta-pin that the tick and the event path cannot diverge.
//
// Drive the REAL catalog leg (only the transport — the machine link — is a fake), so the
// trigger, the per-machine dial and the `[remote-catalog] seed … trigger=ready` line are all evidence
// from production code. Every patched module method is restored in `finally`; no timers, no network,
// no ports, no environment writes (the worker takes its env as an option).
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../../../tools/wait-for');
const { startHostedSyncWorker } = require('../lib/hosted-sync-worker');
const machineRegistryModule = require('../lib/machine-registry');
const catalogModule = require('../lib/remote-machine-catalog');
const catalogWatchModule = require('../lib/remote-machine-catalog-watch');
const fleetHubModule = require('../lib/fleet-hub');
const fleetFseventsModule = require('../lib/fleet-fsevents-watch');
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
  return { instanceId, enabled: 1, health: 'reachable', ...extra };
}

/**
 * The population runtime selector shape, read LIVE (like lib/population-runtime.js). `state` is exposed
 * so a test can flip `coordinator` mid-test — the readiness fact the kick exists to act on.
 */
function fakePopulation({ admitted = [], coordinator = false } = {}) {
  const state = { admitted: admitted.slice(), coordinator };
  return {
    state,
    admittedPeerIds: () => state.admitted.slice(),
    isAdmittedPeer: (id) => state.admitted.includes(String(id)),
    bulkReplicaPeerIds: () => state.admitted.slice(),
    isBulkReplicaPeer: (id) => state.admitted.includes(String(id)),
    // `configured:false` keeps the sweep on the population-scope path (never the legacy contract) and
    // off the native population-data/history producers, exactly as the fake population does.
    snapshot: () => ({ coordinator: state.coordinator, configured: false }),
  };
}

/** The machine LINK (the catalog's one transport peer): records every full list it is asked for. */
function fakeCatalogLink() {
  const lists = [];
  return {
    lists,
    // The watch reconcile reads these; with no held watch and no owned link nothing is dialled there.
    linkFor: () => null,
    listLinks: () => [],
    openLink: (row) => ({ machineInstanceId: String((row && row.instanceId) || '') }),
    requestSessionList: async (open) => {
      lists.push(open.machineInstanceId);
      return { ok: true, rows: [], frame: { restoring: false } };
    },
    isSessionStreamCurrent: () => false,
  };
}

/** A log sink: the catalog's own `log` dep (the seed lines) plus `warn` for its report path. */
function logSink() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) };
}

/**
 * ONE real worker over injected fakes. The probe, the fleet reconciler, the fsevents watch and the
 * brain round are all spied, so a test can assert the kick adds no call to any of them.
 */
async function startWorker({ rows = [], population, capture = {}, onScope, selfInstanceId = 'hub-local' } = {}) {
  const restores = [
    patch(machineRegistryModule, 'probeMachinesOnce', async (fetchImpl, deps) => {
      if (capture.probe) capture.probe.push(deps);
      return { ok: true, probed: 0, reachable: 0, results: [] };
    }),
    patch(fleetHubModule, 'reconcileFleetOnce', (deps) => {
      if (capture.fleet) capture.fleet.push(deps);
      return Promise.resolve({ ok: true, send: null });
    }),
    patch(fleetFseventsModule, 'sweepAll', (deps) => {
      if (capture.fsevents) capture.fsevents.push(deps);
      return Promise.resolve({ ok: true });
    }),
    patch(memorySyncModule, 'runBrainMemberRound', async (deps) => {
      if (capture.brain) capture.brain.push(deps);
      return { ok: true, members: [], pruned: 0 };
    }),
    patch(reachLinksModule, 'getLinkStore', () => ({ list: () => [], live: () => null })),
  ];
  const started = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' },
    db: fakeDb(rows),
    fetch: async () => ({ ok: true, status: 200, headers: {}, json: async () => ({}) }),
    population,
    selfInstanceId,
    // The fleet/fsevents legs only run when the server injected a real per-target credential; the probe
    // is stubbed, so this value is never used on the wire.
    peerHeadersFor: () => ({}),
    ...(onScope ? { onScope } : {}),
    intervalMs: 60 * 60 * 1000,
  });
  const cleanup = () => {
    started.stop();
    for (const restore of restores) restore();
  };
  try {
    await waitFor(() => started.status().machines !== null, { label: 'one machine sweep' });
  } catch (error) {
    cleanup();
    throw error;
  }
  return { started, cleanup };
}

/** The catalog module's production injection slot + its module state are process-global: always restore. */
function withCatalogInjected(deps, body) {
  catalogModule.configure(deps);
  return Promise.resolve()
    .then(body)
    .finally(() => {
      catalogModule._resetForTests();
      catalogWatchModule._resetForTests();
    });
}

// ---------------------------------------------------------------------------
// The readiness fact lands ⇒ both in-scope rows are fetched, with trigger `ready`
// ---------------------------------------------------------------------------

test('refreshCatalogsNow fetches every in-scope row with trigger ready and runs no probe/population/fleet code', async () => {
  const capture = { probe: [], fleet: [], fsevents: [], brain: [] };
  const link = fakeCatalogLink();
  const log = logSink();
  const population = fakePopulation({ admitted: [], coordinator: false });
  const counts = () => ({
    probe: capture.probe.length,
    fleet: capture.fleet.length,
    fsevents: capture.fsevents.length,
    brain: capture.brain.length,
  });
  await withCatalogInjected({ link, log }, async () => {
    const { started, cleanup } = await startWorker({
      rows: [machineRow('ctm-A'), machineRow('ctm-B')],
      population,
      capture,
    });
    try {
      // The startup TICK is the only thing that has run so far; everything below is the event path.
      const afterSweep = counts();
      assert.ok(afterSweep.probe >= 1, 'the startup sweep probed');
      link.lists.length = 0;
      log.lines.length = 0;
      catalogWatchModule._resetForTests();

      // (1) The coordinator flag has NOT flipped yet: the roster source is empty, so the kick must dial
      // nobody — the same zero-dial answer the sweep gives for an empty scope (asserted here as
      // the precondition of the flip below).
      const cold = await started.refreshCatalogsNow('caches-loaded');
      assert.deepEqual(
        { ok: cold.ok, ran: cold.ran, scope: cold.scope },
        { ok: true, ran: true, scope: 0 },
        'an empty session scope resolves ok/ran with scope 0',
      );
      assert.deepEqual(link.lists, [], 'nothing in scope: nobody is dialled');

      // (2) The readiness fact lands: this runtime is the coordinator, so the roster names both rows.
      population.state.coordinator = true;
      const warm = await started.refreshCatalogsNow('caches-loaded');
      assert.strictEqual(warm.ok, true);
      assert.strictEqual(warm.ran, true);
      assert.strictEqual(warm.scope, 2, 'the resolved session scope is the coordinator roster');
      assert.strictEqual(warm.refreshed, 2, 'both reachable rows were fetched');
      assert.deepEqual(link.lists, ['ctm-A', 'ctm-B'], 'exactly one list request per in-scope row');
      // The trigger is the deliverable: the fetched list is countable apart from the periodic ticks.
      assert.deepEqual(
        log.lines.filter((line) => line.startsWith('[remote-catalog] seed ')).map((line) => /id=(\S+) trigger=(\S+)/.exec(line).slice(1)),
        [['ctm-A', 'ready'], ['ctm-B', 'ready']],
        'each fetch reports trigger=ready',
      );
      assert.strictEqual(catalogWatchModule.counters().fetches.ready, 2, "the 'ready' fetch counter moved twice");
      assert.strictEqual(catalogWatchModule.counters().fetches.sweep, 0, 'and nothing was counted as a periodic tick');

      // The kick ran the CATALOG LEG ONLY. Not one probe, fleet reconcile, fsevents watch or brain
      // round happened because of it — the spies are exactly where the startup sweep left them.
      assert.deepEqual(counts(), afterSweep, 'the kick ran no probe / fleet / fsevents / brain code');
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// An empty scope is zero dials, and still a truthful {ok, ran, scope}
// ---------------------------------------------------------------------------

test('an empty session scope resolves {ok:true, ran:true, scope:0} and dials nobody', async () => {
  const capture = { probe: [] };
  const link = fakeCatalogLink();
  const log = logSink();
  // Nobody admitted and no coordinator: both halves of the session scope are empty, while the registry
  // still holds two reachable rows — the machine-only install.
  const population = fakePopulation({ admitted: [], coordinator: false });
  await withCatalogInjected({ link, log }, async () => {
    const { started, cleanup } = await startWorker({
      rows: [machineRow('ctm-A'), machineRow('ctm-B')],
      population,
      capture,
    });
    try {
      link.lists.length = 0;
      log.lines.length = 0;
      catalogWatchModule._resetForTests();
      const result = await started.refreshCatalogsNow('admission');
      assert.deepEqual(result, { ok: true, ran: true, refreshed: 0, skipped: 0, scope: 0, reason: 'admission' });
      assert.deepEqual(link.lists, [], 'zero dials');
      assert.deepEqual(log.lines, [], 'and nothing to report');
      assert.strictEqual(catalogWatchModule.counters().fetches.ready, 0, 'not even counted as a fetch');
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// The tick and the event path resolve the SAME scope (the anti-divergence pin)
// ---------------------------------------------------------------------------

test('_sweepMachines and refreshCatalogsNow hand the catalog the same session scope', async () => {
  const capture = { catalog: [] };
  const scopes = [];
  // A coordinator whose admitted set is EMPTY: the scope therefore comes from the roster half alone —
  // the very union the two paths must agree about.
  const population = fakePopulation({ admitted: [], coordinator: true });
  const restores = [
    patch(catalogModule, 'refreshAll', (deps) => {
      capture.catalog.push(deps);
      return Promise.resolve({ ok: true, refreshed: 0, skipped: 0, results: [] });
    }),
  ];
  let startedW = null;
  try {
    const { started, cleanup } = await startWorker({
      rows: [machineRow('ctm-A'), machineRow('ctm-B')],
      population,
      capture,
      onScope: (n) => scopes.push(n),
    });
    startedW = { cleanup };
    assert.strictEqual(capture.catalog.length, 1, 'the startup sweep rode the catalog leg once');
    const sweepDeps = capture.catalog[0];
    assert.strictEqual(sweepDeps.trigger, undefined, "the periodic caller passes no trigger (refreshScoped defaults it to 'sweep')");

    const result = await started.refreshCatalogsNow('caches-loaded');
    assert.strictEqual(capture.catalog.length, 2, 'the kick rode the same leg exactly once');
    const kickDeps = capture.catalog[1];
    assert.strictEqual(kickDeps.trigger, 'ready', "the kick's trigger is 'ready'");

    assert.deepEqual(sweepDeps.ambientTargetIds(), ['ctm-A', 'ctm-B'], 'the sweep resolved the roster');
    assert.deepEqual(
      kickDeps.ambientTargetIds(),
      sweepDeps.ambientTargetIds(),
      'the event path resolved the SAME session scope as the tick',
    );
    // The scope is passed as a LIVE getter plus a per-target predicate on both paths, and the predicates
    // agree for in-scope and out-of-scope ids alike.
    for (const id of ['ctm-A', 'ctm-B', 'ctm-nowhere']) {
      assert.strictEqual(kickDeps.isAdmittedTarget(id), sweepDeps.isAdmittedTarget(id), `${id}: the same admission answer`);
      assert.strictEqual(typeof sweepDeps.ambientTargetIds, 'function', 'a live getter, not a snapshot');
    }
    assert.strictEqual(result.scope, 2, 'and the kick reports the scope size it resolved');
    // The sweep's own `onScope(count)` witness (the `sweep-scope-nonempty` milestone).
    assert.deepEqual(scopes.slice(0, 1), [2], 'the sweep reported its session-scope size');
  } finally {
    if (startedW) startedW.cleanup();
    for (const restore of restores) restore();
  }
});
