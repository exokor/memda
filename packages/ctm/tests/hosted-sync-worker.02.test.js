'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
// A fake member answers with this build's storage brand, as a real member CTM does.
const { storageBrandHeaders } = require('@memda/shared/storage-brand');
// The v1 brain pair (pullBrainOnce / pushBrainOnce / syncPeerBrainOnce /
// pruneLocalBrainOutbox) is gone; the v2 memory round rides the machine sweep and is asserted in
// the cases below.
const {
  parseSyncPeers,
  pollSyncPeerOnce,
  pushSyncPeerOnce,
  startHostedSyncWorker,
} = require('../lib/hosted-sync-worker');
// The production
// population runtime is FAIL-CLOSED — an unconfigured process admits nobody, so a positive test must
// SAY who is admitted instead of configuring the global singleton permissively. `admitted` gates the
// ambient engines (probe/catalog/fleet); `bulk` gates the feed round and the legacy env peer loop
// (defaults to the admitted set). Both are read LIVE, so a test can revoke mid-flight.
function fakePopulation({ admitted = [], bulk = null } = {}) {
  const admittedNow = () => admitted.slice();
  const bulkNow = () => (bulk === null ? admitted.slice() : bulk.slice());
  return {
    admittedPeerIds: admittedNow,
    isAdmittedPeer: (id) => admittedNow().includes(String(id)),
    bulkReplicaPeerIds: bulkNow,
    isBulkReplicaPeer: (id) => bulkNow().includes(String(id)),
  };
}
// ---------------------------------------------------------------------------
// The worker starts because peers are CONFIGURED. The retired
// hybrid-sync enable flag is not consulted (this file keeps its name only to
// prove it is ignored — an explicit '1' with no peers must NOT start, and an
// explicit '0' WITH a peer must start).
// ---------------------------------------------------------------------------

function _pushDb(overrides = {}) {
  const delivered = [];
  return {
    delivered,
    getCurrentHostedInstanceId() { return 'laptop-local'; },
    getSyncOutboxDeliveredSeq() { return 0; },
    listSyncOutbox() { return []; },
    markSyncOutboxDeliveredThrough(seq, opts) { delivered.push([seq, opts]); return 1; },
    getSyncHighWaterMark() { return 0; },
    ...overrides,
  };
}
// The v2 brain
// replica round rides the SAME sweep. Membership is PAIRING — a registry row, not `CTM_SYNC_PEERS` —
// so these run with the peer list EMPTY; and the round's verdict rides the sweep result as
// `brainSync`, never folded into the probe verdict.

function _brainSweepWorker({ machineRows = [], env = null, memdaClient = null, brainUrls = [], population = null, populationData = null, populationHistory = null, allowLegacySync = null } = {}) {
  const db = _pushDb({
    listMachineRows: () => machineRows.map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  });
  const fetch = async (url) => {
    const reply = (body, status = 200) => ({ ok: status < 400, status, headers: storageBrandHeaders(), json: async () => body });
    if (url.endsWith('/api/sync/manifest')) return reply({ ok: true, manifest: { instanceId: 'box-a' } });
    if (url.includes('/api/sync/brain/v2/')) {
      brainUrls.push(url);
      if (url.endsWith('/api/sync/brain/v2/vector')) return reply({ ok: true, instanceId: 'box-a', vector: {}, clockSeedDone: true });
      if (url.endsWith('/api/sync/brain/v2/changes')) return reply({ ok: true, entries: [], more: false });
      if (url.endsWith('/api/sync/brain/v2/apply')) return reply({ ok: true, applied: 0, vector: {} });
    }
    if (url.includes('/api/providers/login-state')) return reply({ ok: true });
    if (url.includes('/api/agent-skills/inventory')) return reply({ ok: true, skills: [] });
    if (url.includes('/api/models/availability')) return reply({ ok: true, models: [] });
    if (url.includes('/api/host/stats')) return reply({ ok: true });
    return reply({ ok: true });
  };
  const started = startHostedSyncWorker({
    // Deliberately no CTM_SYNC_PEERS / CTM_SYNC_PEER_TOKEN(S): a member is a PAIRED machine, and the
    // memory domains must not depend on the CTM peer list.
    env: env || { CTM_INSTANCE_ID: 'hub-local' },
    db,
    fetch,
    // An EXPLICIT simulated population — 'box-a' is the admitted peer AND the one bulk
    // (standby) recipient, so the brain round runs for it without global state.
    population: population || fakePopulation({ admitted: ['box-a'], bulk: ['box-a'] }),
    // The native producer is injected EXPLICITLY here, so the worker's own lifecycle may
    // fence it (stop/start) without touching any process-wide singleton.
    ...(populationData ? { populationData } : {}),
    // The linear-history driver is injected the same EXPLICIT way (and only when a case wants
    // one — an omitted option must add no work and no field).
    ...(populationHistory ? { populationHistory } : {}),
    // The optional known-legacy-node exception for the explicit env loop (absent => zero allowed).
    ...(allowLegacySync ? { allowLegacySync } : {}),
    memdaClient: memdaClient || fakeMemdaClient(),
    intervalMs: 60 * 60 * 1000,
  });
  return { started, db };
}
// A stub for the hub's OWN Memda (127.0.0.1 loopback in production) — a real client here would
// dial the live primary port.
function fakeMemdaClient(log = []) {
  return {
    async requestJson(pathname, options = {}) {
      log.push(`${options.method || 'GET'} ${pathname}`);
      const reply = (json, status = 200) => ({ status, headers: {}, body: JSON.stringify(json), json });
      if (pathname === '/api/memda/sync/v2/vector') return reply({ ok: true, instanceId: 'hub-local', vector: {}, clockSeedDone: true });
      if (pathname === '/api/memda/sync/v2/changes') return reply({ ok: true, entries: [], more: false });
      if (pathname === '/api/memda/sync/v2/apply') return reply({ ok: true, applied: 0, vector: {} });
      if (pathname === '/api/memda/sync/v2/member-vector') return reply({ ok: true, recorded: true });
      if (pathname === '/api/memda/sync/v2/prune-tombstones') return reply({ ok: true, pruned: 0 });
      return reply({ ok: true });
    },
  };
}
// ---------------------------------------------------------------------------------------------
// The probe walk's PLANNED
// RESTART hold, driven directly with an injected clock, fetch and ledger store — no worker, no
// timers, no wall clock.
// ---------------------------------------------------------------------------------------------

const machineRegistry = require('../lib/machine-registry');
// ---------------------------------------------------------------------------------------------
// The
// production timer passes an EXPLICIT admitted-target scope into every ambient engine, and the
// legacy env peer loop is gated by the same bulk (standby) admission. `[]` is ZERO work, never
// "all"; an env URL with no pinned id is skipped rather than identity-discovered.
//
// The harness records every remote fetch and every LOCAL Memda call, so "zero remote fetches" and
// "zero local Memda calls" are asserted separately.
// ---------------------------------------------------------------------------------------------

function _scopedWorker({ machineRows = [], population, env = null, intervalMs = 60 * 60 * 1000, onRequest = null, allowLegacySync = null } = {}) {
  const remoteUrls = [];
  // The ACTUAL requests the worker makes, in order — method, url and the body already encoded
  // for the wire (`null` when the leg has none). Tests assert THIS record: a set of hosts cannot tell
  // "stopped dispatching" from "dispatched to the same hosts again".
  const requests = [];
  const memdaLog = [];
  const db = _pushDb({
    listMachineRows: () => machineRows.map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  });
  const fetch = async (url, options = {}) => {
    const request = {
      method: String(options.method || 'GET'),
      url: String(url),
      body: options.body === undefined ? null : String(options.body),
    };
    requests.push(request);
    remoteUrls.push(request.url);
    // Test DI seam: a test may HOLD a known leg open (return an unawaited deferred promise) so a
    // revocation lands at a known point inside an awaited window instead of racing a timer.
    if (onRequest) await onRequest(request);
    const reply = (body) => ({ ok: true, status: 200, headers: storageBrandHeaders(), json: async () => body });
    // A machine row's manifest must name ITS OWN pinned row id: answering a fixed id would read as
    // `machine_identity_mismatch`, which skips every post-probe leg and silently under-counts a scope
    // proof. The legacy env peer lane (no matching row) keeps the fixed pinned id its test names.
    const row = machineRows.find((machine) => request.url.startsWith(String(machine.url)));
    if (request.url.endsWith('/api/sync/manifest')) {
      return reply({ ok: true, manifest: { instanceId: row ? row.instanceId : 'box-x' } });
    }
    if (request.url.includes('/api/sync/brain/v2/')) {
      if (request.url.endsWith('/api/sync/brain/v2/vector')) return reply({ ok: true, instanceId: 'box-x', vector: {}, clockSeedDone: true });
      return reply({ ok: true, entries: [], more: false });
    }
    if (request.url.includes('/api/fleet/status')) return reply({ ok: true, head: '', state: 'idle' });
    return reply({ ok: true });
  };
  const started = startHostedSyncWorker({
    env: env || { CTM_INSTANCE_ID: 'hub-local' },
    db,
    fetch,
    population,
    // The OPTIONAL known-legacy allowance — an OMITTED key must stay absent (the fail-closed
    // twin), so it is spread, never set to `undefined`.
    ...(allowLegacySync ? { allowLegacySync } : {}),
    memdaClient: fakeMemdaClient(memdaLog),
    intervalMs,
  });
  return { started, remoteUrls, requests, memdaLog };
}
function scopedRow(instanceId, host) {
  return {
    instanceId, displayName: instanceId, url: `http://${host}`, memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
  };
}
// ---------------------------------------------------------------------------------------------
// The
// native population data producer rides the EXISTING sweep — exactly ONCE per tick, in BOTH hosted
// loop variants — and a CONFIGURED population is served by it ALONE: the legacy bidirectional round
// is not called, and the legacy env poll/push loop reports the NAMED superseded skip instead of
// duplicating the same data or pulling a standby's native feed back through the old path.
// ---------------------------------------------------------------------------------------------

const { POPULATION_PROTOCOL_SUPERSEDED, POPULATION_NOT_ADMITTED, resolvePopulationData, resolvePopulationHistory, resolveLegacySyncAllowance } = require('../lib/hosted-sync-worker');
function fakeConfiguredPopulation({ self = 'hub-local', roots = ['hub-local', 'box-a'], admitted = ['box-a'] } = {}) {
  return {
    ...fakePopulation({ admitted, bulk: [] }),
    snapshot: () => ({
      configured: true,
      self,
      roots: roots.slice(),
      assignmentDigest: 'a'.repeat(64),
      admittedPeerIds: admitted.slice(),
      acknowledgedTargets: [],
    }),
  };
}
function fakeNativeProducer(log = []) {
  return {
    tick(options) {
      log.push({ kind: 'tick', options });
      return Promise.resolve({ ok: true, role: 'nonprimary', results: { brain: { ok: true } } });
    },
    snapshot: () => ({ configured: true, ready: false, ownUpload: {}, counts: {} }),
    start: () => { log.push({ kind: 'start' }); },
    stop: () => { log.push({ kind: 'stop' }); },
  };
}
// The second producer of the SAME sweep. Its log kinds are distinct so the native producer's
// own "exactly once" assertions stay exactly as strict as they were.
function fakeHistoryProducer(log = []) {
  return {
    tick(options) {
      log.push({ kind: 'history-tick', options });
      return Promise.resolve({ ok: true, role: 'leaf', seed: null });
    },
    snapshot: () => ({ configured: true, ready: false, role: 'leaf' }),
    start: () => { log.push({ kind: 'history-start' }); },
    stop: () => { log.push({ kind: 'history-stop' }); },
  };
}
function _configuredSweepWorker({ log, population, populationData, populationHistory, env = null, allowLegacySync = null }) {
  return _brainSweepWorker({
    machineRows: [{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://machine.example', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
    }],
    env,
    population,
    populationData: populationData || fakeNativeProducer(log),
    populationHistory: populationHistory || fakeHistoryProducer(log),
    allowLegacySync,
  });
}
// ---------------------------------------------------------------------------------------------
// a KNOWN-legacy node (allowLegacySync() === true) hands every sweep engine the OMITTED selector
// again — the pre-population contract — so an install that
// never configured a population keeps showing its owner-paired boxes' sessions. A configured or
// UNKNOWN node keeps today's population scope, where a PRESENT `[]` is zero work and never "all".
// ---------------------------------------------------------------------------------------------

test('a known-legacy node probes EVERY enabled row and reaches refreshAll unscoped', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const originalRefreshAll = catalog.refreshAll;
  const refreshDeps = [];
  catalog.refreshAll = (deps = {}) => {
    refreshDeps.push(deps);
    return Promise.resolve({ ok: true, refreshed: 0, skipped: 0, results: [] });
  };
  const rows = [scopedRow('box-1', 'box1.example'), scopedRow('box-2', 'box2.example')];
  const { started, remoteUrls } = _scopedWorker({
    machineRows: rows,
    population: undefined, // an unconfigured runtime — the known-legacy allowance overrides its []
    allowLegacySync: () => true,
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first legacy sweep' });
    const hosts = new Set(remoteUrls.map((url) => new URL(url).host));
    assert.deepEqual([...hosts].sort(), ['box1.example', 'box2.example'], 'a legacy node probes EVERY enabled row');
    assert.equal(started.status().machines.probed, 2);
    assert.equal(started.status().machines.scope, 'legacy', 'the sweep reports the legacy scope');
    assert.equal(refreshDeps.length, 1, 'refreshAll is reached once per sweep');
    // The selector keys must be ABSENT, never own properties set to `undefined` — a present
    // `undefined`/`[]` would read as a present (empty) scope in the engine and dial nobody.
    assert.equal(Object.prototype.hasOwnProperty.call(refreshDeps[0], 'ambientTargetIds'), false,
      'a legacy sweep OMITS ambientTargetIds from refreshAll');
    assert.equal(Object.prototype.hasOwnProperty.call(refreshDeps[0], 'isAdmittedTarget'), false,
      'a legacy sweep OMITS isAdmittedTarget from refreshAll');
    assert.equal(typeof refreshDeps[0].db.listMachineRows, 'function', 'the hosted db seam is passed through');
  } finally {
    catalog.refreshAll = originalRefreshAll;
    started.stop();
  }
});
test('an absent, false or throwing allowance keeps the population scope — ZERO remote URLs', async () => {
  const rows = [scopedRow('box-1', 'box1.example'), scopedRow('box-2', 'box2.example')];
  const cases = [
    { label: 'absent allowance', allowLegacySync: null },
    { label: 'explicit false', allowLegacySync: () => false },
    { label: 'throwing allowance', allowLegacySync: () => { throw new Error('unreadable configuration cache'); } },
  ];
  for (const { label, allowLegacySync } of cases) {
    const { started, remoteUrls } = _scopedWorker({ machineRows: rows, population: undefined, allowLegacySync });
    try {
      await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: `first sweep (${label})` });
      assert.deepEqual(remoteUrls, [], `${label}: an unknown/configured node admits nobody`);
      assert.equal(started.status().machines.probed, 0, `${label}: zero rows probed`);
      assert.equal(started.status().machines.scope, 'population', `${label}: reports the population scope`);
    } finally {
      started.stop();
    }
  }
});
test('a legacy sweep does NOT tick the population data or history producers', async () => {
  const log = [];
  const { started } = _brainSweepWorker({
    machineRows: [scopedRow('box-a', 'machine.example')],
    // A runtime WITHOUT snapshot() => unconfigured: the native producer and history driver stay dark.
    population: fakePopulation({ admitted: [], bulk: [] }),
    populationData: fakeNativeProducer(log),
    populationHistory: fakeHistoryProducer(log),
    allowLegacySync: () => true,
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first legacy sweep' });
    assert.equal(started.status().machines.scope, 'legacy');
    assert.equal(log.filter((entry) => entry.kind === 'tick').length, 0, 'an unconfigured population never ticks the native producer');
    assert.equal(log.filter((entry) => entry.kind === 'history-tick').length, 0, 'nor the linear-history driver');
  } finally {
    started.stop();
  }
});
test('a 50-row legacy roster probes every row, and flipping the allowance silences the NEXT sweep', async () => {
  const N = 50;
  const rows = Array.from({ length: N }, (_, i) => scopedRow(`leg-box-${i}`, `leg-box-${i}.example`));
  let allowance = () => true;
  const { started, requests } = _scopedWorker({
    machineRows: rows,
    // Unconfigured: only the live legacy allowance admits anyone, so the flip below is observable.
    population: fakePopulation({ admitted: [], bulk: [] }),
    allowLegacySync: () => allowance(),
    intervalMs: 1000,
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first legacy sweep' });
    const hosts = new Set(requests.map((r) => new URL(r.url).host));
    assert.equal(hosts.size, N, 'a 50-row roster is probed in full — the pre-population contract');
    // The probe URL set IS the omitted-selector shape: every enabled row's own host, no more, no less.
    assert.deepEqual([...hosts].sort(), rows.map((row) => new URL(row.url).host).sort(),
      'the legacy URL set equals the omitted-option (all-enabled-rows) set');
    assert.equal(started.status().machines.scope, 'legacy');
    const before = requests.length;
    // The allowance is re-read LIVE on the next sweep: a configuration arriving supersedes the old feed.
    allowance = () => false;
    await waitFor(() => started.status().machines && started.status().machines.scope === 'population',
      { timeoutMs: hangGuardMsFor(), label: 'the post-flip sweep' });
    assert.equal(requests.length, before, 'the post-flip sweep issues ZERO urls');
    assert.equal(started.status().machines.probed, 0);
  } finally {
    started.stop();
  }
});
test('a configured scope contacts ONLY the admitted ids (N=4 roster, 1 admitted)', async () => {
  const rows = ['box-1', 'box-2', 'box-3', 'box-4'].map((id) => scopedRow(id, `${id}.example`));
  const { started, remoteUrls } = _scopedWorker({
    machineRows: rows,
    population: fakePopulation({ admitted: ['box-2'], bulk: [] }),
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first sweep' });
    const hosts = new Set(remoteUrls.map((url) => new URL(url).host));
    assert.deepEqual([...hosts], ['box-2.example'], 'only the admitted machine is dialled');
    assert.equal(started.status().machines.probed, 1);
  } finally {
    started.stop();
  }
});
test('a legacy env peer cannot escape — unpinned id or unadmitted pinned id is skipped by name', async () => {
  const { started, remoteUrls } = _scopedWorker({
    machineRows: [],
    population: fakePopulation({ admitted: [], bulk: [] }),
    env: {
      // One peer with NO pinned id (a bare URL) and one pinned but not admitted.
      CTM_SYNC_PEERS: 'http://127.0.0.1:3881,ctm-other=http://127.0.0.1:3882',
      CTM_SYNC_PEER_TOKEN: 'tok',
      CTM_INSTANCE_ID: 'hub-local',
    },
  });
  try {
    await waitFor(() => started.status().lastResult !== null, { timeoutMs: hangGuardMsFor(), label: 'first sync tick' });
    const results = started.status().lastResult.results;
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.skipped === true && r.reason === 'population_not_admitted'), JSON.stringify(results));
    assert.deepEqual(remoteUrls, [], 'a skipped peer is never dialled, and never identity-discovered');
  } finally {
    started.stop();
  }
});
test('a revocation inside the awaited poll stops the NEXT dispatch — exact recorded calls, no apply POST, named push skip', async () => {
  const admitted = ['box-1'];
  // The legacy env peer's PINNED id must be the id its own manifest reports (the harness answers a
  // row's own id, and `box-x` for the env lane): a mismatch is refused by `_resolvePeerInstanceId` —
  // a different rule from the admission gate here — and would fail every tick before the gate.
  const bulk = ['box-x'];
  const rows = [scopedRow('box-1', 'box1.example')];
  // Causal barrier, not a timer race: the poll leg is held OPEN by the mock, so the revocation below
  // happens at a known point inside a real awaited window (the pull→push boundary).
  let heldInPoll = false;
  let releasePoll = null;
  const held = new Promise((resolve) => { releasePoll = resolve; });
  const { started, requests } = _scopedWorker({
    machineRows: rows,
    population: fakePopulation({ admitted, bulk }),
    env: { CTM_SYNC_PEERS: 'box-x=http://127.0.0.1:3777', CTM_SYNC_PEER_TOKEN: 'tok', CTM_INSTANCE_ID: 'hub-local' },
    intervalMs: 1000,
    onRequest: (request) => {
      if (!request.url.includes('/api/sync/outbox?')) return undefined; // every other leg answers at once
      heldInPoll = true;
      return held; // park the tick INSIDE the awaited pull
    },
  });
  const wire = () => requests.map((r) => `${r.method} ${r.url}`);
  try {
    await waitFor(() => heldInPoll, { timeoutMs: hangGuardMsFor(), label: 'the poll leg is held open' });
    const parked = wire();
    assert.deepEqual(parked, [
      'GET http://127.0.0.1:3777/api/sync/manifest',
      'GET http://127.0.0.1:3777/api/sync/outbox?after_seq=0&include_delivered=1&limit=100',
    ], 'the tick dialled exactly the identity read and then parked inside the poll');

    // Revoke the ACTUAL live admissions mid-await, then let the pull finish.
    admitted.length = 0;
    bulk.length = 0;
    releasePoll();
    await waitFor(() => started.status().lastResult !== null, { timeoutMs: hangGuardMsFor(), label: 'the parked tick completes' });

    const first = started.status().lastResult.results[0];
    assert.equal(first.ok, true, 'the pull itself succeeded');
    // The push the successful pull would have started is REFUSED BY NAME (and nothing was marked
    // delivered for it), and the wire record proves no request was even attempted.
    assert.deepEqual(first.push, { ok: false, peer: 'box-x', skipped: true, reason: 'population_not_admitted' });
    assert.equal(first.pushSkipped, 'population_not_admitted');
    assert.deepEqual(wire(), parked, 'a revocation inside the awaited pull started no push');
    assert.equal(requests.filter((r) => r.url.endsWith('/api/sync/apply')).length, 0, 'no apply POST was made');
    assert.equal(requests.length, 2, 'exactly the two pre-barrier requests exist');

    // ONE subsequent tick (the worker's own interval, not a sleep) dispatches NOTHING: it reports the
    // skip by name and adds zero requests to the record.
    await waitFor(() => (started.status().lastResult?.results || []).some((r) => r.reason === 'population_not_admitted'),
      { timeoutMs: hangGuardMsFor(), label: 'the next tick after the revocation' });
    assert.deepEqual(started.status().lastResult.results.map((r) => [r.skipped, r.reason]), [[true, 'population_not_admitted']]);
    assert.equal(started.status().lastResult.ok, false, 'the skipped tick is not reported as a success');
    assert.equal(requests.length, 2, 'the post-revocation tick made no request at all');
  } finally {
    releasePoll(); // a failure before the release must never leave the tick parked
    started.stop();
  }
});
test('dispatch is the ADMITTED local scope, not the local roster — exact recorded calls at fixed row ids (a scope proof, NOT the global byte bound)', async () => {
  // WHAT THIS PROVES: for a fixed admitted CARDINALITY (2 of N), the worker's recorded requests are
  // exactly the known legs of those two rows — the same list for N=2, 3, 10 and 100 — and no request
  // ever names one of the other local rows.
  // WHAT IT DOES NOT PROVE: any bound on encoded fleet/interest BYTES. A root may legitimately admit
  // N targets, and the global frame/byte budget is proven separately (owner-catalog and
  // interest proofs). A call count is NOT a byte measure, so the legs below are asserted to be
  // body-less GETs instead of being read as payload bytes.
  const LEGS = [
    '/api/sync/manifest', '/api/access/status', '/api/providers/login-state',
    '/api/models/available-agents', '/api/agent-skills/inventory', '/api/models/availability',
    '/api/host/stats?latest=1',
  ];
  for (const n of [1, 2, 3, 10, 100]) {
    // FRESH row ids per N: the registry's per-instance TTL caches are file-global, so reusing an id
    // would make the leg count depend on whichever earlier test warmed it. These ids are cold by
    // construction — that is what makes the exact record, and the cross-N comparison, deterministic.
    const rows = Array.from({ length: n }, (_, i) => scopedRow(`n${n}-box-${i}`, `n${n}-box-${i}.example`));
    const admitted = rows.slice(0, Math.min(2, n)).map((row) => row.instanceId); // the fixed coordinator bound
    const { started, requests } = _scopedWorker({
      machineRows: rows,
      population: fakePopulation({ admitted, bulk: [] }),
    });
    try {
      await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: `sweep n=${n}` });
      const expected = admitted.flatMap((id) => LEGS.map((path) => `GET http://${id}.example${path}`)).sort();
      assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`).sort(), expected,
        `n=${n}: exactly the admitted rows' own legs were dialled — no other row was touched`);
      assert.equal(started.status().machines.probed, admitted.length, `n=${n}: probe fanout is the admitted set`);
      assert.ok(requests.every((r) => r.method === 'GET' && r.body === null),
        `n=${n}: these legs are body-less GETs — the record is a call/contents capture, never a byte measure`);
      assert.equal(rows.length, n, `n=${n}: the whole local roster is registered; only the admitted rows are dialled`);
    } finally {
      started.stop();
    }
  }
});
test('resolveAmbientTargetIds is presence-based and STRICT — omission keeps explicit demand, [] / malformed / throwing answers are NONE, and no id is canonicalized', () => {
  const { resolveAmbientTargetIds } = require('../lib/population-runtime');
  // Presence decides: an OMITTED selector keeps the caller's explicit-demand/diagnostic contract...
  assert.equal(resolveAmbientTargetIds(undefined), null);
  assert.equal(resolveAmbientTargetIds(null), null);
  // ...while ANY present selector IS the scope, and [] never means "all".
  assert.deepEqual(resolveAmbientTargetIds([]), []);
  // A malformed selector (not an array, not a getter) is NONE, never unrestricted.
  for (const malformed of ['box-1', 42, true, {}, new Set(['box-1'])]) {
    assert.deepEqual(resolveAmbientTargetIds(malformed), [], `malformed selector ${String(malformed)} is NONE`);
  }
  // A getter that throws, or answers with a non-array, is NONE too.
  assert.deepEqual(resolveAmbientTargetIds(() => { throw new Error('boom'); }), []);
  assert.deepEqual(resolveAmbientTargetIds(() => 'box-1'), []);
  // STRICT ids: every entry must ALREADY be a valid target id (ID_RE: non-empty, <=160, no whitespace).
  // A padded/sliced entry is DROPPED — canonicalizing it would dial a DIFFERENT target than the caller named.
  assert.deepEqual(
    resolveAmbientTargetIds(['box-1', ' box-2 ', 'box-3 ', 'box 6', '\u00a0box-5', `${'a'.repeat(161)}`, '', 42, null, ['box-1'], 'box-1']),
    ['box-1'],
    'invalid raw ids are dropped, never trimmed/sliced into a valid different target; duplicates keep the first',
  );
  assert.deepEqual(resolveAmbientTargetIds(['b', 'a', 'b']), ['b', 'a'], 'order is preserved, deduped');
  // The predicate is applied LAST, per id, and is fail-CLOSED: only an explicit true admits.
  assert.deepEqual(resolveAmbientTargetIds(['box-1', 'box-2'], (id) => id === 'box-2'), ['box-2']);
  assert.deepEqual(resolveAmbientTargetIds(['box-1'], () => { throw new Error('boom'); }), []);
  assert.deepEqual(resolveAmbientTargetIds(['box-1'], () => 'box-1'), [], 'a truthy non-true verdict does not admit');
  const seen = [];
  resolveAmbientTargetIds([' box-1 ', 'box-2'], (id) => { seen.push(id); return true; });
  assert.deepEqual(seen, ['box-2'], 'an invalid id never even reaches the predicate');
});
test('a CONFIGURED population ticks the native producer exactly ONCE per sweep and skips the legacy round', async () => {
  const memorySync = require('../lib/memory-sync');
  memorySync._resetMemorySyncStateForTests();
  const original = memorySync.runBrainMemberRound;
  let legacyCalls = 0;
  memorySync.runBrainMemberRound = async () => { legacyCalls += 1; return { ok: true, members: [] }; };
  const log = [];
  const { started } = _configuredSweepWorker({ log, population: fakeConfiguredPopulation() });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first configured sweep' });
    const ticks = log.filter((entry) => entry.kind === 'tick');
    assert.equal(ticks.length, 1, 'exactly one data tick per sweep — never one per machine');
    assert.equal(legacyCalls, 0, 'the legacy bidirectional round is NOT run for a configured population');
    assert.deepEqual(started.status().machines.brainSync, { ok: true, role: 'nonprimary', results: { brain: { ok: true } } });
    // The producer receives the hosted worker's OWN production context — never a fresh one.
    assert.equal(typeof ticks[0].options.db.listMachineRows, 'function', 'the hosted db seam is passed through');
    assert.equal(typeof ticks[0].options.fetchImpl, 'function');
    assert.equal(ticks[0].options.population && ticks[0].options.population.snapshot().configured, true);
    // The linear-history driver rides the SAME sweep, exactly once, on the SAME context — and
    // its own result is reported independently under `machines.historySync`.
    const historyTicks = log.filter((entry) => entry.kind === 'history-tick');
    assert.equal(historyTicks.length, 1, 'exactly one history tick per sweep — never one per machine');
    assert.equal(typeof historyTicks[0].options.db.listMachineRows, 'function', 'the same hosted db seam reaches the history driver');
    assert.equal(typeof historyTicks[0].options.fetchImpl, 'function');
    assert.equal(historyTicks[0].options.runtime.snapshot().configured, true, 'the configured runtime is passed through, not a copy');
    assert.deepEqual(started.status().machines.historySync, { ok: true, role: 'leaf', seed: null });
  } finally {
    started.stop();
    memorySync.runBrainMemberRound = original;
  }
});
test('the machines-only loop (no env peers at all) still ticks the producer once, and worker stop fences it', async () => {
  const log = [];
  const producer = fakeNativeProducer(log);
  const { started } = _configuredSweepWorker({ log, population: fakeConfiguredPopulation(), populationData: producer });
  try {
    assert.equal(started.started, false, 'the CTM peer sync itself is off');
    assert.equal(started.reason, 'no_peers');
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first machines-only configured sweep' });
    assert.equal(log.filter((entry) => entry.kind === 'tick').length, 1);
    assert.equal(log.filter((entry) => entry.kind === 'start').length, 1, 'the explicitly injected producer is enabled by the worker');
    assert.equal(log.filter((entry) => entry.kind === 'history-tick').length, 1, 'the machines-only loop ticks the history driver too');
    assert.equal(log.filter((entry) => entry.kind === 'history-start').length, 1, 'and enables it on the same lifecycle');
  } finally {
    started.stop();
  }
  assert.equal(log.filter((entry) => entry.kind === 'stop').length, 1, 'stopping the worker fences the injected producer');
  assert.equal(log.filter((entry) => entry.kind === 'history-stop').length, 1, 'stopping the worker fences the injected history driver too');
  // ...and start() re-enables it explicitly on the next worker.
  const again = _configuredSweepWorker({ log, population: fakeConfiguredPopulation(), populationData: producer });
  try {
    assert.equal(log.filter((entry) => entry.kind === 'start').length, 2);
    assert.equal(log.filter((entry) => entry.kind === 'history-start').length, 2);
  } finally {
    again.started.stop();
  }
});
// The OLD env loop runs for an EXPLICIT CTM_SYNC_PEERS entry ONLY on a
// genuinely known legacy node — the injected `allowLegacySync()` callback says so. A configured
// population still supersedes it FIRST (live, per peer and again after the pull); an absent / false /
// throwing callback admits nobody (today's semantics); no roster/trust-all fallback exists.
test('allowLegacySync admits an explicit env peer ONLY while the node is genuinely unconfigured', async () => {
  const memorySync = require('../lib/memory-sync');
  const original = memorySync.runBrainMemberRound;
  memorySync.runBrainMemberRound = async () => ({ ok: true, members: [] });
  const ONE = { CTM_SYNC_PEERS: 'box-a=http://127.0.0.1:3556', CTM_SYNC_PEER_TOKEN: 'worker-peer-token', CTM_INSTANCE_ID: 'hub-local' };
  const TWO = { ...ONE, CTM_SYNC_PEERS: 'box-a=http://127.0.0.1:3556,box-a2=http://127.0.0.1:3557' };
  const legacy = () => fakePopulation({ admitted: [], bulk: [] });
  let calls = 0;
  const flipping = { ...legacy(), snapshot: () => ({ configured: ++calls > 1 }) }; // unknown at the gate, configured once the pull landed
  const rows = [
    ['a configured population supersedes the exception', fakeConfiguredPopulation({ admitted: ['box-a'] }), () => true, ONE, POPULATION_PROTOCOL_SUPERSEDED],
    ['a known legacy node dials the explicit peer (pull, then push)', legacy(), () => true, ONE, undefined],
    ['no callback admits nobody', legacy(), null, ONE, POPULATION_NOT_ADMITTED],
    ['a false callback admits nobody', legacy(), () => false, ONE, POPULATION_NOT_ADMITTED],
    ['a throwing callback proves nothing', legacy(), () => { throw new Error('boom'); }, ONE, POPULATION_NOT_ADMITTED],
    ['a configuration arriving DURING the pull supersedes the push', flipping, () => true, TWO, undefined],
  ];
  try {
    for (const [label, population, allowLegacySync, env, reason] of rows) {
      const { started } = _configuredSweepWorker({ log: [], population, env, allowLegacySync });
      try {
        await waitFor(() => started.status().lastResult !== null, { timeoutMs: hangGuardMsFor(), label });
        const results = started.status().lastResult.results;
        assert.equal(results[0].reason, reason, label);
        if (reason !== undefined) {
          assert.equal(results[0].skipped, true, label);
          assert.equal(results[0].fetched, undefined, `${label}: nothing was dialled`);
          continue;
        }
        assert.equal(typeof results[0].fetched, 'number', `${label}: the pull ran`);
        if (population === flipping) {
          assert.equal(results[0].push.reason, POPULATION_PROTOCOL_SUPERSEDED, `${label}: the push is superseded`);
          assert.equal(results.length, 1, `${label}: no further peer is dialled`);
        } else assert.equal(!!results[0].push, true, `${label}: the push followed the pull`);
      } finally {
        started.stop();
      }
    }
  } finally {
    memorySync.runBrainMemberRound = original;
  }
});
test('a LEGACY runtime without snapshot() keeps the old scoped diagnostic round (no data tick)', async () => {
  const memorySync = require('../lib/memory-sync');
  memorySync._resetMemorySyncStateForTests();
  const original = memorySync.runBrainMemberRound;
  let legacyCalls = 0;
  memorySync.runBrainMemberRound = async () => { legacyCalls += 1; return { ok: true, members: [] }; };
  const log = [];
  const { started } = _configuredSweepWorker({ log, population: fakePopulation({ admitted: ['box-a'], bulk: ['box-a'] }) });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first legacy sweep' });
    assert.equal(legacyCalls, 1, 'an explicit-DI fake without snapshot() keeps the old diagnostic behavior');
    assert.equal(log.filter((entry) => entry.kind === 'tick').length, 0, 'no native data tick for a legacy runtime');
    assert.equal(log.filter((entry) => entry.kind === 'history-tick').length, 0, 'and no history tick either');
  } finally {
    started.stop();
    memorySync.runBrainMemberRound = original;
  }
});
test('resolvePopulationData never falls back to a permissive producer for a malformed injection', () => {
  assert.deepEqual(resolvePopulationData({ tick: 'not-a-function' }), { producer: null, explicit: false });
  assert.deepEqual(resolvePopulationData(() => { throw new Error('boom'); }), { producer: null, explicit: false });
  assert.deepEqual(resolvePopulationData(() => ({})), { producer: null, explicit: false });
  const producer = { tick: () => {}, snapshot: () => ({}) };
  assert.equal(resolvePopulationData(() => producer).producer, producer);
  assert.equal(resolvePopulationData(() => producer).explicit, true);
});
// The SECOND producer of the same sweep. A history fault is REPORTED as
// `historySync` — it never swallows the probe verdict, the role pass or the native result — and a
// caller that never injected one gets no extra work and no extra field.
test('a throwing history tick is REPORTED as historySync and never swallows probe, role or the native result', async () => {
  const memorySync = require('../lib/memory-sync');
  memorySync._resetMemorySyncStateForTests();
  const log = [];
  const history = {
    tick: () => { log.push({ kind: 'history-tick' }); return Promise.reject(new Error('history exploded')); },
    snapshot: () => ({ configured: true, ready: false }),
    start: () => {},
    stop: () => {},
  };
  const { started } = _configuredSweepWorker({ log, population: fakeConfiguredPopulation(), populationHistory: history });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first history-fault sweep' });
    const machines = started.status().machines;
    assert.deepEqual(machines.historySync, { ok: false, error: 'history exploded' });
    // The probe verdict and the native result are untouched by the driver's fault.
    assert.equal(machines.probed, 1);
    assert.equal(machines.reachable, 1);
    assert.deepEqual(machines.brainSync, { ok: true, role: 'nonprimary', results: { brain: { ok: true } } });
    assert.equal(log.filter((entry) => entry.kind === 'history-tick').length, 1);
  } finally {
    started.stop();
  }
});
test('a PROBE failure still reports the role pass and the history result, and an unconfigured runtime does zero history work', async () => {
  const machineRegistry = require('../lib/machine-registry');
  const originalProbe = machineRegistry.probeMachinesOnce;
  machineRegistry.probeMachinesOnce = async () => { throw new Error('probe exploded'); };
  const log = [];
  try {
    const { started } = _configuredSweepWorker({ log, population: fakeConfiguredPopulation() });
    try {
      await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first failed-probe sweep' });
      const machines = started.status().machines;
      assert.equal(machines.ok, false);
      assert.equal(machines.error, 'probe exploded');
      assert.ok(machines.hubRole, 'the role pass is still reported on a failed probe');
      assert.deepEqual(machines.historySync, { ok: true, role: 'leaf', seed: null }, 'the history result survives a probe failure');
    } finally {
      started.stop();
    }
  } finally {
    machineRegistry.probeMachinesOnce = originalProbe;
  }
  // Unconfigured: an injected history driver is NEVER ticked, in any loop variant.
  const unconfiguredLog = [];
  const { started: unconfigured } = _configuredSweepWorker({
    log: unconfiguredLog,
    population: fakePopulation({ admitted: ['box-a'], bulk: ['box-a'] }),
  });
  try {
    await waitFor(() => unconfigured.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first unconfigured sweep' });
    assert.equal(unconfiguredLog.filter((entry) => entry.kind === 'history-tick').length, 0, 'an unconfigured runtime runs zero history work');
    assert.equal(unconfiguredLog.filter((entry) => entry.kind === 'tick').length, 0);
  } finally {
    unconfigured.stop();
  }
});
test('an OMITTED history option adds no work and no field, and resolvePopulationHistory never invents a producer', async () => {
  const log = [];
  const { started } = _brainSweepWorker({
    machineRows: [{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://machine.example', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
    }],
    population: fakeConfiguredPopulation(),
    populationData: fakeNativeProducer(log),
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first diagnostic sweep' });
    const machines = started.status().machines;
    assert.equal(Object.prototype.hasOwnProperty.call(machines, 'historySync'), false, 'a diagnostic caller keeps its exact status shape');
    assert.equal(log.filter((entry) => entry.kind === 'history-tick').length, 0);
  } finally {
    started.stop();
  }
  const history = { tick: () => {}, snapshot: () => ({}) };
  assert.deepEqual(resolvePopulationHistory(undefined), { producer: null, explicit: false });
  assert.deepEqual(resolvePopulationHistory({ tick: 'not-a-function' }), { producer: null, explicit: false });
  assert.deepEqual(resolvePopulationHistory(() => { throw new Error('boom'); }), { producer: null, explicit: false });
  assert.deepEqual(resolvePopulationHistory(() => ({})), { producer: null, explicit: false });
  assert.equal(resolvePopulationHistory(() => history).producer, history);
  assert.equal(resolvePopulationHistory(history).explicit, true);
  // DELIBERATELY no require() fallback (unlike the native producer): omitting the option can never
  // pick up a process-wide singleton this worker did not name.
  assert.equal(resolvePopulationHistory(null).producer, null);
});
