'use strict';
// the hub's SESSION-plane
// scope (registry probe + catalog refresh ONLY) unions a THIRD live source — the machines this hub
// holds a live, ready CONTROL link to, i.e. its own outbound dials. On a one-way fleet the boxes
// cannot dial the hub, so their population interest never arrives (`admittedPeerIds` stays `[]`) and
// the ambient sweep would probe nobody; the hub-dialled link is the only liveness channel that exists.
//
// This file drives the REAL worker over injected fakes (a fake population runtime, a fake reach-link
// store, a recording `probeMachinesOnce`, and recording data-plane engines). Every patched module
// method is restored in `finally`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../../../tools/wait-for');
const { startHostedSyncWorker, resolveSessionScope, createFleetDemandProbeContext } = require('../lib/hosted-sync-worker');
// `_resolveSessionScope` and `_coordinatorRoster` live in the split part the entry
// re-exports from, and are not surfaced on the entry itself. Requiring the part directly reuses the
// SAME module cache entry the entry loaded, so these are the very functions production runs.
const resolvePopulation = require('../lib/hosted-sync-worker/parts/02-resolve-population');
const machineRegistryModule = require('../lib/machine-registry');
const catalogModule = require('../lib/remote-machine-catalog');
const fleetHubModule = require('../lib/fleet-hub');
const fleetFseventsModule = require('../lib/fleet-fsevents-watch');
const memorySyncModule = require('../lib/memory-sync');
const reachLinksModule = require('../lib/reach-links');

const NOW = Date.now();
const REACH_EGRESS = 'http://127.0.0.1:3921';

/** The population runtime selector shape (read LIVE, like lib/population-runtime.js). */
function fakePopulation({ admitted = [], bulk = null, coordinator } = {}) {
  const admittedNow = () => admitted.slice();
  const bulkNow = () => (bulk === null ? admitted.slice() : bulk.slice());
  const shape = {
    admittedPeerIds: admittedNow,
    isAdmittedPeer: (id) => admittedNow().includes(String(id)),
    bulkReplicaPeerIds: bulkNow,
    isBulkReplicaPeer: (id) => bulkNow().includes(String(id)),
  };
  // `snapshot()` exists ONLY when
  // the caller passes `coordinator`, so every existing test stays on the leaf (no-snapshot) path and
  // `_populationConfigured` keeps answering false.
  if (coordinator !== undefined) shape.snapshot = () => ({ coordinator });
  return shape;
}

/** A fake lib/reach-links.js store (`list()` is the public projection). */
function fakeReachStore(links = []) {
  return {
    list: () => links.map((link) => ({ ...link })),
    live: (instanceId) => {
      const wanted = String(instanceId || '');
      return links.some((link) => link.grantorInstanceId === wanted && link.live === true) ? { linkId: 'x' } : null;
    },
  };
}

function reachLink(grantorInstanceId, extra = {}) {
  return {
    linkId: `link-${grantorInstanceId}`,
    grantorInstanceId,
    grantorName: grantorInstanceId,
    egressUrl: REACH_EGRESS,
    createdAt: NOW,
    lastAttachedAt: NOW,
    live: true,
    ...extra,
  };
}

function patch(target, name, replacement) {
  const original = target[name];
  target[name] = replacement;
  return () => { target[name] = original; };
}

/** A db fake: the sweep only reads identity/rows here — the probe itself is stubbed below. */
function fakeDb(rows = []) {
  return {
    getCurrentHostedInstanceId: () => 'hub-local',
    listMachineRows: () => rows.map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  };
}

/** A registry row for the fake db (`listMachines` reads these through `db.listMachineRows`). */
function machineRow(instanceId, extra = {}) {
  return { instanceId, enabled: 1, ...extra };
}

/**
 * ONE real worker sweep over injected seams. `capture.probe` holds the deps handed to
 * `probeMachinesOnce`; `capture.catalog` / `capture.fleet` / `capture.fsevents` / `capture.brain`
 * hold the deps handed to each data-plane / session-plane engine.
 */
async function runOneSweep({ liveControlLinkIds, isAccessHub, population, capture = {}, peerHeadersFor = null, allowLegacySync = null, rows = [], selfInstanceId } = {}) {
  const restores = [
    patch(machineRegistryModule, 'probeMachinesOnce', async (fetchImpl, deps) => {
      if (capture.probe) capture.probe.push(deps);
      return { ok: true, probed: 0, reachable: 0, results: [] };
    }),
    patch(catalogModule, 'refreshAll', (deps) => {
      if (capture.catalog) capture.catalog.push(deps);
      return Promise.resolve({ ok: true });
    }),
    patch(fleetHubModule, 'reconcileFleetOnce', (deps) => {
      if (capture.fleet) capture.fleet.push(deps);
      return Promise.resolve({ ok: true, send: null });
    }),
    patch(fleetFseventsModule, 'sweepAll', (deps) => {
      if (capture.fsevents) capture.fsevents.push(deps);
      return Promise.resolve({ ok: true });
    }),
    // The brain round would otherwise dial this host's own loopback Memda; it is always spied.
    patch(memorySyncModule, 'runBrainMemberRound', async (deps) => {
      if (capture.brain) capture.brain.push(deps);
      return { ok: true, members: [], pruned: 0 };
    }),
    patch(reachLinksModule, 'getLinkStore', () => fakeReachStore([])),
  ];
  const started = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' },
    db: fakeDb(rows),
    fetch: async () => ({ ok: true, status: 200, headers: {}, json: async () => ({}) }),
    population,
    ...(selfInstanceId ? { selfInstanceId } : {}),
    ...(peerHeadersFor ? { peerHeadersFor } : {}),
    ...(liveControlLinkIds === undefined ? {} : { liveControlLinkIds }),
    // the owner-set access-hub bit. Only spread when the caller named it, so an
    // omitted `isAccessHub` reaches the worker exactly as a production caller that never wired it.
    ...(isAccessHub === undefined ? {} : { isAccessHub }),
    ...(allowLegacySync ? { allowLegacySync } : {}),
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

// ---------------------------------------------------------------------------
// a live, ready CONTROL link is a session target even with an empty population.
// ---------------------------------------------------------------------------

test('population admits [] and only the injected control-link provider has ids — the probe receives that scope', async () => {
  const capture = { probe: [] };
  const { cleanup } = await runOneSweep({
    population: fakePopulation({ admitted: [] }),
    liveControlLinkIds: () => ['ctm-S'],
    capture,
  });
  try {
    assert.strictEqual(capture.probe.length, 1, 'the probe rode the sweep');
    const deps = capture.probe[0];
    assert.deepEqual(deps.ambientTargetIds(), ['ctm-S'], 'the link-dialled machine is the ambient scope');
    assert.strictEqual(deps.isAdmittedTarget('ctm-S'), true, 'and the per-target predicate admits it');
    assert.strictEqual(deps.isAdmittedTarget('ctm-other'), false, 'nobody else is admitted');
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// the provider is optional and fail-closed — absent, throwing, or malformed adds nothing.
// ---------------------------------------------------------------------------

test('an absent / throwing / non-array provider adds nothing and the sweep never throws', async () => {
  const cases = [
    { label: 'absent', provider: undefined },
    { label: 'throws', provider: () => { throw new Error('link_store_unavailable'); } },
    { label: 'non-array', provider: () => 'ctm-S' },
    { label: 'array of non-strings', provider: () => ['ctm-S', 42, '', null, undefined] },
  ];
  for (const { label, provider } of cases) {
    const capture = { probe: [] };
    const { started, cleanup } = await runOneSweep({
      population: fakePopulation({ admitted: [] }),
      liveControlLinkIds: provider,
      capture,
    });
    try {
      assert.strictEqual(capture.probe.length, 1, `${label}: the sweep still completed`);
      const deps = capture.probe[0];
      const expected = label === 'array of non-strings' ? ['ctm-S'] : [];
      assert.deepEqual(deps.ambientTargetIds(), expected, `${label}: only non-empty strings are targets`);
      assert.strictEqual(started.status().machines.ok, true, `${label}: the sweep reported, not threw`);
    } finally {
      cleanup();
    }
  }
});

test('resolveSessionScope fails closed on the link provider, keeping the other halves', async () => {
  const population = fakePopulation({ admitted: ['box-p'] });
  // Absent and non-array contribute nothing; a throw never escapes.
  assert.deepEqual(resolveSessionScope(population, undefined).targetIds(), ['box-p']);
  assert.deepEqual(resolveSessionScope(population, () => null).targetIds(), ['box-p']);
  assert.deepEqual(resolveSessionScope(population, () => ['ctm-S']).targetIds(), ['box-p', 'ctm-S']);
  const throwing = resolveSessionScope(population, () => { throw new Error('nope'); });
  assert.deepEqual(throwing.targetIds(), ['box-p']);
  assert.strictEqual(throwing.isTarget('ctm-S'), false);
  // Null entries / non-strings are dropped, and the reach half survives a dead provider.
  const mixed = resolveSessionScope(population, () => ['ctm-S', '', null, 7]);
  assert.deepEqual(mixed.targetIds(), ['box-p', 'ctm-S']);
  assert.strictEqual(mixed.isTarget('ctm-S'), true);
});

test('the link half dedupes against the population and reach halves', async () => {
  const original = reachLinksModule.getLinkStore;
  try {
    reachLinksModule.getLinkStore = () => fakeReachStore([reachLink('box-r')]);
    const scope = resolveSessionScope(fakePopulation({ admitted: ['box-p', 'ctm-S'] }), () => ['ctm-S', 'ctm-T']);
    assert.deepEqual(scope.targetIds(), ['box-p', 'ctm-S', 'box-r', 'ctm-T'], 'a deduped union of all three');
    for (const id of ['box-p', 'ctm-S', 'box-r', 'ctm-T']) {
      assert.strictEqual(scope.isTarget(id), true, `${id} is a session target`);
    }
    assert.strictEqual(scope.isTarget('ctm-none'), false);
  } finally {
    reachLinksModule.getLinkStore = original;
  }
});

// ---------------------------------------------------------------------------
// the data-plane engines keep the POPULATION scope, byte for byte.
// ---------------------------------------------------------------------------

test('fleet reconcile + fsevents keep the population scope when only the link provider has ids', async () => {
  const capture = { probe: [], catalog: [], fleet: [], fsevents: [] };
  const { cleanup } = await runOneSweep({
    population: fakePopulation({ admitted: [], bulk: [] }),
    liveControlLinkIds: () => ['ctm-S'],
    // The fleet/fsevents legs only run when the server injected a real per-target credential.
    peerHeadersFor: () => ({}),
    capture,
  });
  try {
    assert.deepEqual(capture.probe[0].ambientTargetIds(), ['ctm-S'], 'the session probe sees the link');
    assert.deepEqual(capture.catalog[0].ambientTargetIds(), ['ctm-S'], 'the catalog refresh is the other session-plane leg');
    assert.strictEqual(capture.fleet.length, 1, 'the fleet reconciler rode this sweep');
    assert.deepEqual(capture.fleet[0].ambientTargetIds(), [], 'fleet scope = the population, unchanged');
    assert.strictEqual(capture.fleet[0].isAdmittedTarget('ctm-S'), false, 'a link never widens the fleet leg');
    assert.strictEqual(capture.fsevents.length, 1, 'the fsevents watch rode this sweep');
    assert.deepEqual(capture.fsevents[0].ambientTargetIds(), [], 'fsevents scope = the population, unchanged');
    assert.strictEqual(capture.fsevents[0].isAdmittedTarget('ctm-S'), false, 'a link never widens the watch');
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// a KNOWN-legacy node still OMITS the selectors (the pre-population contract).
// ---------------------------------------------------------------------------

test('a legacy node omits both selectors even when the link provider has ids', async () => {
  const capture = { probe: [], catalog: [], fleet: [], fsevents: [] };
  const { cleanup } = await runOneSweep({
    population: fakePopulation({ admitted: [] }),
    liveControlLinkIds: () => ['ctm-S'],
    allowLegacySync: () => true,
    peerHeadersFor: () => ({}),
    capture,
  });
  try {
    assert.ok(!('ambientTargetIds' in capture.probe[0]), 'the probe scope key is OMITTED (absent, not empty)');
    assert.ok(!('isAdmittedTarget' in capture.probe[0]));
    assert.ok(!('ambientTargetIds' in capture.catalog[0]), 'the catalog is handed `{ db }` alone');
    assert.ok(!('ambientTargetIds' in capture.fleet[0]));
    // The fsevents watch reads omission as NOBODY, so a legacy sweep hands it the explicit registry
    // scope instead (unchanged by this WP) — never the link set.
    assert.deepEqual(capture.fsevents[0].ambientTargetIds(), []);
    assert.strictEqual(capture.fsevents[0].isAdmittedTarget('ctm-S'), false);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// a coordinator's session scope includes its enabled roster, so a box with no
// admitted interest and no open link is still probed after a hub restart.
// ---------------------------------------------------------------------------

test('the coordinator-roster source unions into targetIds and dispatches in isTarget', () => {
  const pop = fakePopulation({ admitted: [] });
  const scope = resolveSessionScope(pop, () => [], () => ['b1', 'b2']);
  const ids = scope.targetIds();
  assert.ok(ids.includes('b1'), 'b1 is a session target');
  assert.ok(ids.includes('b2'), 'b2 is a session target');
  assert.strictEqual(scope.isTarget('b2'), true, 'the per-target predicate admits a roster id');
  assert.strictEqual(scope.isTarget('b3'), false, 'and nothing outside the roster');
});

test('the roster source is read LIVE and fails closed like the other three', () => {
  const pop = fakePopulation({ admitted: ['box-p'] });
  // Absent, non-array and non-function providers add nothing; a throw never escapes.
  assert.deepEqual(resolveSessionScope(pop, () => [], undefined).targetIds(), ['box-p']);
  assert.deepEqual(resolveSessionScope(pop, () => [], () => null).targetIds(), ['box-p']);
  assert.deepEqual(resolveSessionScope(pop, () => [], () => ['b1', '', 7, null]).targetIds(), ['box-p', 'b1']);
  const throwing = resolveSessionScope(pop, () => [], () => { throw new Error('registry down'); });
  assert.deepEqual(throwing.targetIds(), ['box-p']);
  assert.strictEqual(throwing.isTarget('b1'), false);
  // Read live: a row that appears after the scope resolved is a target on the next dispatch.
  let rows = [];
  const live = resolveSessionScope(pop, () => [], () => rows);
  assert.deepEqual(live.targetIds(), ['box-p']);
  rows = ['b9'];
  assert.deepEqual(live.targetIds(), ['box-p', 'b9']);
  assert.strictEqual(live.isTarget('b9'), true);
});

test('a coordinator with no admitted interest and no links still probes its enabled roster', async () => {
  const capture = { probe: [], catalog: [], fleet: [], fsevents: [], brain: [] };
  const { cleanup } = await runOneSweep({
    // Setup: coordinator: true, admitted [], no reach links (fake store is empty), no control links.
    population: fakePopulation({ admitted: [], coordinator: true }),
    selfInstanceId: 'hub-local',
    rows: [machineRow('hub-local'), machineRow('ctm-box1'), machineRow('ctm-box2')],
    peerHeadersFor: () => ({}),
    capture,
  });
  try {
    assert.strictEqual(capture.probe.length, 1, 'the probe rode the sweep');
    const scope = capture.probe[0].ambientTargetIds().slice().sort();
    assert.deepEqual(scope, ['ctm-box1', 'ctm-box2'], 'both enabled box rows are probed');
    assert.ok(!capture.probe[0].ambientTargetIds().includes('hub-local'), 'never self');
    assert.strictEqual(capture.probe[0].isAdmittedTarget('ctm-box1'), true, 'the per-target predicate admits each row');
    assert.strictEqual(capture.probe[0].isAdmittedTarget('hub-local'), false, 'and never self');
  } finally {
    cleanup();
  }
});

test('a leaf (coordinator false) probes nobody, exactly as today', async () => {
  const capture = { probe: [] };
  const { cleanup } = await runOneSweep({
    population: fakePopulation({ admitted: [], coordinator: false }),
    selfInstanceId: 'hub-local',
    rows: [machineRow('hub-local'), machineRow('ctm-box1'), machineRow('ctm-box2')],
    capture,
  });
  try {
    assert.deepEqual(capture.probe[0].ambientTargetIds(), [], 'a leaf gets the empty scope');
    assert.strictEqual(capture.probe[0].isAdmittedTarget('ctm-box1'), false);
  } finally {
    cleanup();
  }
});

test('an unreadable population (throwing or absent snapshot) adds no roster', async () => {
  const rows = [machineRow('hub-local'), machineRow('ctm-box1')];
  // A population whose snapshot throws.
  const throwing = fakePopulation({ admitted: [] });
  throwing.snapshot = () => { throw new Error('snapshot unavailable'); };
  // A population with no snapshot at all.
  const noSnapshot = fakePopulation({ admitted: [] });
  for (const { label, population } of [{ label: 'throwing', population: throwing }, { label: 'no snapshot', population: noSnapshot }]) {
    const capture = { probe: [] };
    const { cleanup } = await runOneSweep({ population, rows, capture });
    try {
      assert.deepEqual(capture.probe[0].ambientTargetIds(), [], `${label}: the roster source is []`);
      assert.strictEqual(capture.probe[0].isAdmittedTarget('ctm-box1'), false, `${label}: nobody is admitted`);
    } finally {
      cleanup();
    }
  }
});

test('the data-plane engines keep the POPULATION scope in the setup', async () => {
  const capture = { probe: [], catalog: [], fleet: [], fsevents: [] };
  const { cleanup } = await runOneSweep({
    population: fakePopulation({ admitted: [], bulk: [], coordinator: true }),
    selfInstanceId: 'hub-local',
    rows: [machineRow('hub-local'), machineRow('ctm-box1'), machineRow('ctm-box2')],
    peerHeadersFor: () => ({}),
    capture,
  });
  try {
    // The session plane sees the roster …
    assert.deepEqual(capture.probe[0].ambientTargetIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'the probe is widened');
    assert.deepEqual(capture.catalog[0].ambientTargetIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'so is the catalog refresh');
    // … while the data roles stay at the population scope (empty here), unchanged.
    assert.deepEqual(capture.fleet[0].ambientTargetIds(), [], 'fleet scope = the population, unchanged');
    assert.strictEqual(capture.fleet[0].isAdmittedTarget('ctm-box1'), false, 'the roster never widens the fleet leg');
    assert.deepEqual(capture.fsevents[0].ambientTargetIds(), [], 'fsevents scope = the population, unchanged');
    assert.strictEqual(capture.fsevents[0].isAdmittedTarget('ctm-box1'), false, 'the roster never widens the watch');
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// the roster source ALSO applies on an owner-set ACCESS HUB — a machine with
// `hub_role.enabled === true` (lib/hub-role.js `currentHubRole().enabled`) that
// is NOT the coordinator. A member machine is exactly this case: hub enabled,
// coordinator moved away, so its Active Sessions would otherwise see only itself.
// ---------------------------------------------------------------------------

test('a non-coordinator access hub still probes AND catalogues its enabled roster', async () => {
  const capture = { probe: [], catalog: [], fleet: [], fsevents: [] };
  const { cleanup } = await runOneSweep({
    // Setup: coordinator false, admitted [], no reach links (fake store is empty), no control links.
    population: fakePopulation({ admitted: [], coordinator: false }),
    isAccessHub: () => true,
    selfInstanceId: 'hub-local',
    rows: [machineRow('hub-local'), machineRow('ctm-box1'), machineRow('ctm-box2')],
    peerHeadersFor: () => ({}),
    capture,
  });
  try {
    assert.strictEqual(capture.probe.length, 1, 'the probe rode the sweep');
    assert.deepEqual(capture.probe[0].ambientTargetIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'both enabled box rows are probed');
    assert.ok(!capture.probe[0].ambientTargetIds().includes('hub-local'), 'never self');
    assert.strictEqual(capture.probe[0].isAdmittedTarget('ctm-box1'), true, 'the per-target predicate admits each row');
    assert.strictEqual(capture.probe[0].isAdmittedTarget('hub-local'), false, 'and never self');
    // The catalog refresh is the other session-plane leg and receives the SAME scope (the shape).
    assert.deepEqual(capture.catalog[0].ambientTargetIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'so is the catalog refresh');
  } finally {
    cleanup();
  }
});

test('isAccessHub fails closed — absent, false, throwing, or anything but true adds no roster', async () => {
  const rows = [machineRow('hub-local'), machineRow('ctm-box1'), machineRow('ctm-box2')];
  const cases = [
    { label: 'absent', value: undefined },
    { label: 'returns false', value: () => false },
    { label: 'throws', value: () => { throw new Error('hub role unavailable'); } },
    { label: 'returns the string "true"', value: () => 'true' },
    { label: 'returns 1', value: () => 1 },
    { label: 'not a function', value: true },
  ];
  for (const { label, value } of cases) {
    const capture = { probe: [] };
    const { started, cleanup } = await runOneSweep({
      population: fakePopulation({ admitted: [], coordinator: false }),
      isAccessHub: value,
      selfInstanceId: 'hub-local',
      rows,
      capture,
    });
    try {
      assert.strictEqual(capture.probe.length, 1, `${label}: the sweep still completed`);
      assert.deepEqual(capture.probe[0].ambientTargetIds(), [], `${label}: the roster source is []`);
      assert.strictEqual(capture.probe[0].isAdmittedTarget('ctm-box1'), false, `${label}: nobody is admitted`);
      assert.strictEqual(started.status().machines.ok, true, `${label}: the sweep reported, not threw`);
    } finally {
      cleanup();
    }
  }
});

test('the data-plane engines keep the POPULATION scope in the first setup', async () => {
  const capture = { probe: [], catalog: [], fleet: [], fsevents: [] };
  const { cleanup } = await runOneSweep({
    population: fakePopulation({ admitted: [], bulk: [], coordinator: false }),
    isAccessHub: () => true,
    selfInstanceId: 'hub-local',
    rows: [machineRow('hub-local'), machineRow('ctm-box1'), machineRow('ctm-box2')],
    peerHeadersFor: () => ({}),
    capture,
  });
  try {
    // The session plane sees the access hub's roster …
    assert.deepEqual(capture.probe[0].ambientTargetIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'the probe is widened');
    assert.deepEqual(capture.catalog[0].ambientTargetIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'so is the catalog refresh');
    // … while the data roles stay at the population scope (empty here), unchanged.
    assert.deepEqual(capture.fleet[0].ambientTargetIds(), [], 'fleet scope = the population, unchanged');
    assert.strictEqual(capture.fleet[0].isAdmittedTarget('ctm-box1'), false, 'the roster never widens the fleet leg');
    assert.deepEqual(capture.fsevents[0].ambientTargetIds(), [], 'fsevents scope = the population, unchanged');
    assert.strictEqual(capture.fsevents[0].isAdmittedTarget('ctm-box1'), false, 'the roster never widens the watch');
  } finally {
    cleanup();
  }
});

test('_resolveSessionScope and the demand-probe context include the roster iff isAccessHub is true', () => {
  const db = fakeDb([machineRow('hub-local'), machineRow('ctm-box1'), machineRow('ctm-box2')]);
  const pop = fakePopulation({ admitted: [], coordinator: false });
  const base = { db, population: pop, selfInstanceId: 'hub-local', liveControlLinkIds: () => [] };

  // The sweep's own scope resolver: an access hub keeps a non-empty session scope …
  const hubScope = resolvePopulation._resolveSessionScope({ ...base, isAccessHub: () => true });
  assert.deepEqual(hubScope.sessionTargetIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'an access hub scopes the roster');
  assert.strictEqual(hubScope.isSessionTarget('ctm-box1'), true, 'and the live predicate admits each row');
  assert.strictEqual(hubScope.isSessionTarget('hub-local'), false, 'never self');
  // … while a leaf (no coordinator, not an access hub) keeps the empty population scope.
  assert.deepEqual(resolvePopulation._resolveSessionScope({ ...base, isAccessHub: () => false }).sessionTargetIds(), [], 'a leaf stays empty');

  // The fleet session list's demand-probe context reuses the SAME gate.
  const hubCtx = createFleetDemandProbeContext({ db, selfInstanceId: 'hub-local', population: pop, isAccessHub: () => true });
  assert.deepEqual(hubCtx.sessionScopeIds().slice().sort(), ['ctm-box1', 'ctm-box2'], 'the demand probe also scopes the roster');
  const leafCtx = createFleetDemandProbeContext({ db, selfInstanceId: 'hub-local', population: pop, isAccessHub: () => false });
  assert.deepEqual(leafCtx.sessionScopeIds(), [], 'and a leaf demand probe stays empty');
  // Fail-closed on the same predicate, through the direct gate too.
  assert.deepEqual(resolvePopulation._coordinatorRoster(pop, () => ['b1'], () => { throw new Error('nope'); })(), [], 'a throwing isAccessHub reads as not-a-hub');
  assert.deepEqual(resolvePopulation._coordinatorRoster(pop, () => ['b1'], () => 1)(), [], 'only a literal true is a hub');
  assert.deepEqual(resolvePopulation._coordinatorRoster(pop, () => ['b1'], undefined)(), [], 'an absent predicate is not a hub');
  assert.deepEqual(resolvePopulation._coordinatorRoster(pop, () => ['b1'], () => true)(), ['b1'], 'a true predicate yields the roster');
});
