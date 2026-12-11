'use strict';

// The hub ROLE / readiness / data-mode / traffic observations.
//
// Three layers, all through the REAL modules:
//   1. lib/machine-registry.js — ONE identity-verified manifest probe caches the box's `hub` block
//      (role + observed + data) under the probe clock; a failed probe keeps it, a legacy manifest
//      clears it, and nothing is fetched on the read path.
//   2. lib/instance-manifest.js + lib/machine-manifest-blocks.js — the writer/reader pair: bounded on
//      both sides, fail-closed to an honest "unknown, never ready", with no actor, operation id,
//      request id, vector or payload anywhere in the block.
//   3. lib/api/machines.js — the per-row `hub` and the one-per-list `selfHub` block, served from the
//      cached facades: no per-card fetch, RPC or DB read.
//
// No listener, no live service and no real database: a fake owner-action db double, an injected fetch
// double and a temp data dir under os.tmpdir().
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../lib/machine-registry');
const machinesApi = require('../lib/api/machines');
const {
  manifestHubBlock, normalizeHubObservation, normalizeHubDataReadiness,
} = require('../lib/machine-manifest-blocks');
const { createMachineManifestCache, MAX_ENTRIES } = require('../lib/machine-manifest-cache');
const { buildInstanceManifest, normalizeHubRoleBlock } = require('../lib/instance-manifest');
const { manifestEtagBody } = require('../lib/instance-manifest-runtime');

const T0 = 1_700_000_000_000;
const TICK = T0 - 30_000;

// --------------------------------------------------------------------------------------------
// Fixtures
// --------------------------------------------------------------------------------------------

/** An owner-action db double that records every MUTATION (reads are not writes). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const writes = [];
  return {
    rows,
    writes,
    writeCalls: () => [...writes],
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    upsertMachineRow(row) {
      writes.push({ action: 'upsertMachineRow', instanceId: row.instanceId });
      const previous = rows.get(row.instanceId) || { health: 'unknown', healthDetail: '', lastSeenAt: 0 };
      rows.set(row.instanceId, {
        instanceId: row.instanceId,
        displayName: row.displayName || '',
        url: row.url,
        memdaUrl: row.memdaUrl || '',
        enabled: Number(row.enabled ?? 1) ? 1 : 0,
        health: previous.health,
        healthDetail: previous.healthDetail,
        lastSeenAt: previous.lastSeenAt,
      });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      writes.push({ action: 'recordMachineProbe', instanceId });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: patch.health,
        healthDetail: patch.healthDetail || '',
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
        // The attempt stamp is part of the row too -- without it the row can never carry
        // the stamp of the probe that just wrote it, so `attemptMoved` is true on every sweep and the
        // "a probe that learned nothing writes nothing" rule (01-probe-agent.js) cannot hold.
        lastAttemptAt: Number(patch.attemptAt ?? row.lastAttemptAt) || 0,
        lastProbeCode: String(patch.probeCode ?? row.lastProbeCode ?? ''),
      });
      return 1;
    },
    deleteMachineRow(instanceId) {
      writes.push({ action: 'deleteMachineRow', instanceId });
      return rows.delete(instanceId) ? 1 : 0;
    },
  };
}

function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box:3556', memdaUrl: '',
    enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0, ...overrides,
  };
}

/** The box's manifest, with the executionHost/build blocks the sweep caches beside the hub one. */
function manifestBody(instanceId, hub, executionHost = { displayName: 'Box A', os: 'darwin', arch: 'arm64', hostname: 'box-a' }) {
  return {
    manifest: {
      instanceId,
      executionHost,
      build: { sha: 'SHAbox1', version: '1.2.3', release: 'rel-1' },
      ...(hub === undefined ? {} : { hub }),
    },
  };
}

function hubBlock(overrides = {}) {
  return {
    configured: true, enabled: true, revision: 7, state: 'ready', historyMode: 'on-demand',
    capabilities: ['hub-role-v1', 'catalog-interest-v1'], coordinatorIds: ['box-a'],
    ...overrides,
  };
}

// One fetch double for every leg the sweep makes. Only /api/sync/manifest is served (from `byHost`,
// keyed by URL host); every other leg answers 404, which each reader already treats as "no answer,
// keep what I hold". A host with no entry is unreachable.
function fakeBoxFetch(byHost = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    if (!Object.prototype.hasOwnProperty.call(byHost, parsed.host)) throw new Error('ECONNREFUSED');
    if (parsed.pathname !== '/api/sync/manifest') return { ok: false, status: 404, json: async () => ({}) };
    const entry = byHost[parsed.host];
    if (entry === null) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => (typeof entry === 'function' ? entry(url) : entry) };
  };
  impl.calls = calls;
  impl.manifestCalls = () => calls.filter((url) => url.endsWith('/api/sync/manifest'));
  return impl;
}

function noPool() {
  return { hasPool: () => false };
}

/** One probe over the registered rows, the way the hosted worker drives it. */
function sweep(fetchImpl, db, now) {
  return registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: noPool(), now: () => now });
}

function jsonSink() {
  const sent = [];
  return {
    sent,
    send: (res, status, payload) => { sent.push({ status, payload }); },
    last: () => sent[sent.length - 1],
  };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-hub-observations-'));

/** Configure the REAL machines module against the registry and the given cached-facade doubles. */
function configureApi(db, overrides = {}) {
  const sink = jsonSink();
  machinesApi.configure({
    db,
    registry,
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: sink.send,
    dataDir: tmpDir,
    hubHomeDir: tmpDir,
    hubEnv: {},
    now: () => T0,
    ...overrides,
  });
  return sink;
}

/** A hub-role facade double: the two reads the Machines list makes, and nothing else. */
function hubRoleDouble(role, responsibilities = { 'memory-home': null, 'fleet-updates': null }) {
  return {
    currentHubRole: () => ({ ...role }),
    currentMachineResponsibilities: () => ({
      'memory-home': responsibilities['memory-home'] ? { ...responsibilities['memory-home'] } : null,
      'fleet-updates': responsibilities['fleet-updates'] ? { ...responsibilities['fleet-updates'] } : null,
    }),
  };
}

const configuredRole = {
  configured: true, enabled: true, revision: 3, state: 'promoting', historyMode: 'existing',
  coordinatorIds: ['box-1'], capabilities: ['hub-role-v1'], updatedAt: T0,
};

test.beforeEach(() => registry._resetMachineRegistryStateForTests());

// --------------------------------------------------------------------------------------------
// 1. The registry: one identity-verified probe caches the role + observation
// --------------------------------------------------------------------------------------------

test('one identity-verified sweep caches the box hub role, its observation and the probe clock', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = fakeBoxFetch({
    'box:3556': manifestBody('box-1', hubBlock({
      observed: { state: 'degraded', ready: false, reason: 'catalog_pending', observedAt: T0 },
      data: { ready: false, reason: 'data_catching_up', mode: 'primary', observedAt: TICK },
    })),
  });

  const result = await sweep(fetchImpl, db, T0 + 1000);
  assert.equal(result.reachable, 1);
  assert.equal(fetchImpl.manifestCalls().length, 1, 'the hub block rides the manifest read the sweep already makes');

  const [row] = registry.listMachines({ db, now: () => T0 + 1000 }).machines;
  assert.deepEqual(row.hub, {
    configured: true, enabled: true, revision: 7, state: 'ready', historyMode: 'on-demand',
    capabilities: ['hub-role-v1', 'catalog-interest-v1'], coordinatorIds: ['box-a'],
    observed: { state: 'degraded', ready: false, reason: 'catalog_pending', observedAt: T0 },
    data: { ready: false, reason: 'data_catching_up', mode: 'primary', observedAt: TICK },
    // The cache carries the coordinator's phone-name verdict on EVERY hub row, so a
    // block that names none (this fixture) records the honest `null` — never `undefined` (see
    // tests/phone-origin-fleet-fact.test.js "caches phoneOrigin: null — never undefined, never a guess").
    phoneOrigin: null,
    // The phone-URL readiness fact rides the same hub block. A publisher that names
    // none (this fixture) caches the honest `null` — never an implied `ready`.
    phoneOriginReadiness: null,
    checkedAt: T0 + 1000,
    ageMs: 0,
  }, 'the canonical block: the published role, the observation beside it and the HUB clock of the read');
  // A desired `ready` never masks an observed `degraded` — they are separate fields.
  assert.equal(row.hub.state, 'ready');
  assert.equal(row.hub.observed.ready, false);
  // The host/build blocks keep their existing behaviour on the same read.
  assert.equal(row.os, 'darwin');
  assert.deepEqual(row.build, { sha: 'SHAbox1', version: '1.2.3', release: 'rel-1' });
});

test('an older box that publishes no hub block reads legacy (null), and losing a block clears ready', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  await sweep(fakeBoxFetch({ 'box:3556': manifestBody('box-1') }), db, T0);
  assert.equal(registry.listMachines({ db }).machines[0].hub, null, 'no hub block = legacy, never an implied role');

  await sweep(fakeBoxFetch({ 'box:3556': manifestBody('box-1', hubBlock()) }), db, T0 + 1000);
  assert.equal(registry.listMachines({ db }).machines[0].hub.state, 'ready');
  await sweep(fakeBoxFetch({ 'box:3556': manifestBody('box-1') }), db, T0 + 2000);
  assert.equal(registry.listMachines({ db }).machines[0].hub, null, 'a valid manifest with no block clears the old role');
});

test('a malformed hub block reads honest-unknown and never ready', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = fakeBoxFetch({
    'box:3556': manifestBody('box-1', hubBlock({
      state: 'supreme', coordinatorIds: ['box-a', 'box-b', 'box-c'],
    })),
  });
  await sweep(fetchImpl, db, T0);
  const { hub } = registry.listMachines({ db }).machines[0];
  assert.equal(hub.state, 'unknown');
  assert.equal(hub.enabled, false);
  assert.deepEqual(hub.coordinatorIds, [], 'three coordinators are refused outright, never narrowed to two');
  assert.equal(hub.observed, null, 'a block this build cannot read publishes no observation either');
  assert.equal(hub.data, null);
  assert.notEqual(hub.state, 'ready');
});

test('a readable block with unreadable observation fields reads unknown, never ready', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = fakeBoxFetch({
    'box:3556': manifestBody('box-1', hubBlock({ observed: 'yes', data: 42 })),
  });
  await sweep(fetchImpl, db, T0);
  const { hub } = registry.listMachines({ db }).machines[0];
  assert.equal(hub.state, 'ready', 'the role the box DID publish is still readable');
  assert.deepEqual(hub.observed, { state: 'unknown', ready: false, reason: null, observedAt: null });
  assert.deepEqual(hub.data, { ready: false, reason: null, mode: 'unknown', observedAt: null });
});

test('a manifest that answers with ANOTHER box identity caches nothing for the pinned row', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = fakeBoxFetch({ 'box:3556': manifestBody('someone-else', hubBlock()) });
  const result = await sweep(fetchImpl, db, T0 + 1000);
  assert.equal(result.probed, 1);
  const [row] = registry.listMachines({ db }).machines;
  assert.equal(row.hub, null, 'identity is verified BEFORE anything is cached');
  assert.equal(row.health, 'reachable', 'a mismatch inside the grace window is not a liveness verdict');
});

test('a failed probe keeps the last real block and its stamp (Unknown != Dead)', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  await sweep(fakeBoxFetch({ 'box:3556': manifestBody('box-1', hubBlock()) }), db, T0);
  const first = registry.listMachines({ db, now: () => T0 }).machines[0].hub;
  assert.equal(first.checkedAt, T0);

  await sweep(fakeBoxFetch({}), db, T0 + 30_000);
  const second = registry.listMachines({ db, now: () => T0 }).machines[0].hub;
  assert.deepEqual(second, first, 'the block we measured is still the truth we hold');
  assert.equal(second.checkedAt, T0, 'and the stamp does NOT advance without an answer');
});

test('hub.ageMs is derived AT READ from the cached stamp — a failed probe ages, a read never probes', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = fakeBoxFetch({ 'box:3556': manifestBody('box-1', hubBlock()) });
  await sweep(fetchImpl, db, T0);
  const afterProbe = fetchImpl.manifestCalls().length;

  const fresh = registry.listMachines({ db, now: () => T0 }).machines[0].hub;
  assert.equal(fresh.checkedAt, T0);
  assert.equal(fresh.ageMs, 0, 'just probed: nothing is older than the read');
  assert.equal(fetchImpl.manifestCalls().length, afterProbe, 'reading a row probes nothing — there is no age timer');

  const later = registry.listMachines({ db, now: () => T0 + 60_000 }).machines[0].hub;
  assert.equal(later.checkedAt, T0, 'the read does not re-stamp the block');
  assert.equal(later.ageMs, 60_000, 'the age is computed on READ, never frozen at fetch time');

  // The probe FAILED, so there is no new answer — the old `checkedAt` stays and its age grows.
  await sweep(fakeBoxFetch({}), db, T0 + 120_000);
  const afterFailure = registry.listMachines({ db, now: () => T0 + 120_000 }).machines[0].hub;
  assert.equal(afterFailure.checkedAt, T0, 'a failed probe keeps the last real stamp');
  assert.equal(afterFailure.ageMs, 120_000, 'so what it reports is a growing age, not a fresh read');

  // Ticking age is the ONLY thing a read moves: identity, role and observation stay byte-identical.
  assert.deepEqual(
    { ...later, ageMs: null },
    { ...fresh, ageMs: null },
    'a moved read clock changes nothing but the age',
  );

  // A read clock BEHIND the probe is not a negative age — it is unknown.
  assert.equal(registry.listMachines({ db, now: () => T0 - 1 }).machines[0].hub.ageMs, null);
});

test('what a reader is handed cannot mutate the cache', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  await sweep(fakeBoxFetch({ 'box:3556': manifestBody('box-1', hubBlock()) }), db, T0);

  const mutated = registry.listMachines({ db }).machines[0].hub;
  mutated.state = 'degraded';
  mutated.observed = { state: 'degraded', ready: false, reason: null, observedAt: null };
  mutated.capabilities.push('invented');
  mutated.coordinatorIds.push('box-b');

  const fresh = registry.listMachines({ db }).machines[0].hub;
  assert.equal(fresh.state, 'ready');
  assert.deepEqual(fresh.capabilities, ['hub-role-v1', 'catalog-interest-v1']);
  assert.deepEqual(fresh.coordinatorIds, ['box-a']);
});

test('a hub role move is registry news; a moved observation clock on the same verdict is not', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const observing = (observedAt, state = 'ready') => fakeBoxFetch({
    'box:3556': manifestBody('box-1', hubBlock({ state, observed: { state, ready: state === 'ready', reason: 'ready', observedAt } })),
  });
  await sweep(observing(T0), db, T0);
  const afterFirst = registry.registryRevision();

  // The box re-observed the SAME role (a fresh observation stamp, the same hub clock): the stamp is
  // not news, or every snapshot reader would be invalidated on every lifecycle pass.
  await sweep(observing(T0 + 1), db, T0);
  assert.equal(registry.registryRevision(), afterFirst);
  assert.equal(registry.listMachines({ db }).machines[0].hub.observed.observedAt, T0 + 1, 'the fresher stamp is stored');

  await sweep(observing(T0 + 1, 'degraded'), db, T0);
  assert.ok(registry.registryRevision() > afterFirst, 'a moved role must not hide behind a snapshot TTL');
});

test('the manifest cache is bounded, forgettable and resettable', () => {
  const changes = [];
  const cache = createMachineManifestCache({ maxEntries: 2, onChanged: () => changes.push(1) });
  assert.equal(MAX_ENTRIES, 1024, 'the process bound is a constant, not a caller choice');
  assert.equal(cache.maxEntries, 2);

  cache.cacheHost('a', { displayName: 'one' });
  assert.equal(changes.length, 0, 'a first read is not news');
  cache.cacheHost('a', { displayName: 'one' });
  assert.equal(changes.length, 0, 'an identical re-read is not news');
  cache.cacheHost('a', { displayName: 'two' });
  assert.equal(changes.length, 1, 'a display change IS news');
  cache.cacheBuild('a', { sha: 'x' });
  cache.cacheBuild('a', { sha: 'y' });
  assert.equal(changes.length, 1, 'a build stamp change is deliberately NOT news');

  cache.cacheHub('a', hubBlock(), T0);
  cache.cacheHub('b', hubBlock(), T0);
  cache.cacheHub('c', hubBlock(), T0);
  assert.equal(cache.hubFor('a'), null, 'the oldest entry is evicted at the cap');
  assert.equal(cache.hubFor('c').checkedAt, T0);

  cache.cacheHost('c', { displayName: 'three' });
  cache.cacheBuild('c', { sha: 'z' });
  cache.forget('c');
  assert.equal(cache.hubFor('c'), null);
  assert.equal(cache.hostFor('c'), null);
  assert.equal(cache.buildFor('c'), null);

  // A moved observation CLOCK is stored but is not news; a moved VERDICT is.
  const beforeClock = changes.length;
  cache.cacheHub('e', hubBlock({ observed: { state: 'ready', ready: true, reason: 'ready', observedAt: 1 } }), T0);
  cache.cacheHub('e', hubBlock({ observed: { state: 'ready', ready: true, reason: 'ready', observedAt: 2 } }), T0 + 60_000);
  assert.equal(changes.length, beforeClock + 1, 'a re-observation of the SAME verdict is not news');
  assert.equal(cache.hubFor('e').observed.observedAt, 2, '…and the fresher stamp is what a reader gets');
  cache.cacheHub('e', hubBlock({ observed: { state: 'degraded', ready: false, reason: 'catalog_pending', observedAt: 3 } }), T0 + 60_000);
  assert.equal(changes.length, beforeClock + 2, 'a moved verdict IS news');

  cache.reset();
  assert.equal(cache.hubFor('e'), null, 'the reset seam drops every cached block');
});

test('the cache states an age against its own injected clock, and hands out independent copies', () => {
  let clock = T0;
  const cache = createMachineManifestCache({ now: () => clock });
  cache.cacheHub('a', hubBlock({ observed: { state: 'ready', ready: true, reason: 'ready', observedAt: T0 - 5000 } }), T0);

  assert.equal(cache.hubFor('a').ageMs, 0, 'read at the probe instant');
  clock = T0 + 45_000;
  assert.equal(cache.hubFor('a').ageMs, 45_000, 'read at an advanced clock: the age follows the READ, not the fetch');
  assert.equal(cache.hubFor('a', T0 + 90_000).ageMs, 90_000, 'a caller-supplied read clock wins over the cache default');
  clock = T0 - 1;
  assert.equal(cache.hubFor('a').ageMs, null, 'a read clock behind the probe is unknown, never negative');
  clock = NaN;
  assert.equal(cache.hubFor('a').ageMs, null, 'an unusable read clock claims no age');
  clock = T0 + 1000;

  // The box's OWN observation stamp is another host's clock: it can never be subtracted from this one.
  cache.cacheHub('b', hubBlock(), T0);
  assert.equal(cache.hubFor('b', T0 + 1000).ageMs, 1000, 'the age comes from checkedAt, not from observed.observedAt');

  // No entry at all (a legacy box) has no age to report.
  assert.equal(cache.hubFor('never-probed'), null);

  // Every read is its own copy: ageing one cannot age, or otherwise edit, the cache.
  const one = cache.hubFor('a', T0 + 1000);
  const two = cache.hubFor('a', T0 + 1000);
  assert.notEqual(one, two);
  one.ageMs = 999_999;
  one.state = 'degraded';
  one.observed = { state: 'degraded', ready: false, reason: null, observedAt: null };
  one.capabilities.push('invented');
  const three = cache.hubFor('a', T0 + 1000);
  assert.equal(three.ageMs, 1000);
  assert.equal(three.state, 'ready');
  assert.equal(three.observed.ready, true, 'the stored observation is the box\u2019s, not the reader\u2019s edit');
  assert.deepEqual(three.capabilities, ['hub-role-v1', 'catalog-interest-v1']);
});

// --------------------------------------------------------------------------------------------
// 2. The writer/reader pair: bounded, fail-closed, and never a claimed ready
// --------------------------------------------------------------------------------------------

test('the published hub block carries the observation only when the seam supplies one', () => {
  const legacy = buildInstanceManifest({ env: {}, hubRole: normalizeHubRoleBlock(configuredRole) });
  assert.equal(Object.prototype.hasOwnProperty.call(legacy.hub, 'observed'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(legacy.hub, 'data'), false);

  const bare = buildInstanceManifest({ env: {} });
  assert.equal(Object.prototype.hasOwnProperty.call(bare.hub, 'observed'), false);
  assert.equal(bare.hub.state, 'unconfigured');

  const observed = buildInstanceManifest({
    env: {},
    hubRole: {
      ...configuredRole,
      observed: { state: 'degraded', ready: false, reason: 'coordinator_unreachable', observedAt: T0 },
      data: { ready: true, readyReason: 'per_node_verified', mode: 'primary', observedAt: TICK },
    },
  });
  assert.deepEqual(observed.hub.observed, { state: 'degraded', ready: false, reason: 'coordinator_unreachable', observedAt: T0 });
  assert.deepEqual(observed.hub.data, { ready: true, reason: 'per_node_verified', mode: 'primary', observedAt: TICK });

  // Loop closes: the box's own reader reads back exactly what this build published.
  assert.deepEqual(manifestHubBlock({ manifest: observed }), observed.hub);
});

test('a full runtime snapshot cannot smuggle an actor, an operation id, a request id or a payload into the block', () => {
  const published = buildInstanceManifest({
    env: {},
    hubRole: {
      ...configuredRole,
      observed: {
        state: 'ready', ready: true, reason: 'ready', observedAt: T0,
        actorPrincipalId: 'owner-1', requestId: 'req-1', operation: { requestId: 'req-1' }, generation: 9,
      },
      data: {
        ready: true, readyReason: 'per_node_verified', mode: 'primary', observedAt: T0,
        lastResult: { ok: true, role: 'primary', observedAt: TICK },
        ownUpload: { brain: { caughtUp: true } }, reasons: [{ detail: 'secret-text' }],
        defaultReplicaTargets: ['box-2'], configEpoch: 4,
      },
    },
  });

  assert.deepEqual(Object.keys(published.hub.observed).sort(), ['observedAt', 'ready', 'reason', 'state']);
  assert.deepEqual(Object.keys(published.hub.data).sort(), ['mode', 'observedAt', 'ready', 'reason']);
  const serialized = JSON.stringify(published.hub);
  for (const leak of ['owner-1', 'req-1', 'secret-text', 'box-2', 'generation']) {
    assert.equal(serialized.includes(leak), false, `${leak} must never reach the manifest`);
  }
});

test('the manifest ETag is stable across reads — data.observedAt is the last REAL tick, not the getter wall clock', () => {
  const read = (wall) => buildInstanceManifest({
    env: {},
    hubRole: {
      ...configuredRole,
      observed: { state: 'ready', ready: true, reason: 'ready', observedAt: T0 },
      data: { ready: true, readyReason: 'per_node_verified', mode: 'primary', observedAt: wall, lastResult: { ok: true, role: 'primary', observedAt: TICK } },
    },
  });
  const first = read(T0);
  const second = read(T0 + 5000);

  assert.equal(second.hub.data.observedAt, TICK, 'the last real tick, never the getter wall time');
  assert.equal(second.hub.observed.observedAt, T0);
  assert.equal(
    JSON.stringify(manifestEtagBody(second)),
    JSON.stringify(manifestEtagBody(first)),
    'a read that observed nothing new must not churn the ETag',
  );

  // The getter wall time alone (no tick) publishes NO stamp at all.
  assert.equal(normalizeHubDataReadiness({ ready: true, readyReason: 'per_node_verified', mode: 'primary', observedAt: T0, lastResult: null }).observedAt, null);
  assert.equal(normalizeHubDataReadiness({ ready: true, reason: 'per_node_verified', mode: 'primary', observedAt: T0 }).observedAt, T0);
});

test('the observation normalizers are total, bounded and idempotent', () => {
  for (const bad of [null, undefined, 'ready', 7, [], true]) {
    assert.deepEqual(normalizeHubObservation(bad), { state: 'unknown', ready: false, reason: null, observedAt: null });
    assert.deepEqual(normalizeHubDataReadiness(bad), { ready: false, reason: null, mode: 'unknown', observedAt: null });
  }
  const strict = normalizeHubObservation({ state: 'ready', ready: 'yes', reason: 'x'.repeat(400), observedAt: -1 });
  assert.deepEqual(strict, { state: 'ready', ready: false, reason: null, observedAt: null }, 'a non-boolean ready is never truthy, and a bad stamp is null');
  const once = normalizeHubObservation({ state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: T0 });
  assert.deepEqual(normalizeHubObservation(once), once, 'idempotent: the writer and the reader share one shape');
});

test('coordinator ids are validated on their ORIGINAL values — never trimmed, sliced or prefix-matched', () => {
  for (const coordinatorIds of [[' box-a '], ['x'.repeat(161)], ['a', 'b', 'c'], ['a', 'a'], [7], ['']]) {
    const read = manifestHubBlock({ manifest: { hub: hubBlock({ coordinatorIds }) } });
    assert.equal(read.state, 'unknown', JSON.stringify(coordinatorIds));
    assert.deepEqual(read.coordinatorIds, []);
  }
  assert.deepEqual(manifestHubBlock({ manifest: { hub: hubBlock({ coordinatorIds: ['box-a', 'box-b'] }) } }).coordinatorIds, ['box-a', 'box-b']);
  assert.deepEqual(
    normalizeHubRoleBlock({ ...configuredRole, coordinatorIds: [' box-a '] }).coordinatorIds,
    [],
    'the published block refuses a padded id rather than trimming it into another identity',
  );
});

test('the two live seams the manifest section reads really carry the fields it binds to', () => {
  const observed = require('../lib/hub-role-lifecycle').snapshot().observed;
  assert.deepEqual(Object.keys(observed).sort(), ['observedAt', 'ready', 'reason', 'state']);

  const producer = require('../lib/population-data').snapshot();
  assert.equal(Object.prototype.hasOwnProperty.call(producer, 'lastResult'), true, 'the producer names its last real tick');
  assert.equal(typeof producer.readyReason, 'string');
  assert.deepEqual(
    normalizeHubDataReadiness({ ...producer, observedAt: T0 + 1 }).observedAt,
    null,
    'a producer that has never ticked publishes no observation stamp (its getter time is not one)',
  );
});

// --------------------------------------------------------------------------------------------
// 3. The API: the per-row hub and the one-per-list selfHub block
// --------------------------------------------------------------------------------------------

test('GET /api/machines serves the cached hub per row and adds no fetch and no DB write', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = fakeBoxFetch({
    'box:3556': manifestBody('box-1', hubBlock({
      observed: { state: 'degraded', ready: false, reason: 'catalog_pending', observedAt: T0 },
    })),
  });
  await sweep(fetchImpl, db, T0 + 1000);
  const fetches = fetchImpl.calls.length;
  const writes = db.writeCalls().length;

  const sink = configureApi(db, { hubRole: hubRoleDouble(configuredRole) });
  await machinesApi.handleMachinesList({}, {});
  await machinesApi.handleMachinesList({}, {});

  const [first, second] = sink.sent;
  assert.equal(first.status, 200);
  assert.equal(fetchImpl.calls.length, fetches, 'the list reads the cache: no per-card fetch, ever');
  assert.equal(db.writeCalls().length, writes, 'and no mutation');
  assert.deepEqual(first.payload.machines[0].hub, second.payload.machines[0].hub);
  assert.equal(first.payload.machines[0].hub.observed.ready, false, 'the observed degraded verdict reaches the row');
  assert.equal(first.payload.machines[0].hub.checkedAt, T0 + 1000);
});

test('the API row carries the age computed on READ, and the LOCAL manifest wire never carries it', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = fakeBoxFetch({ 'box:3556': manifestBody('box-1', hubBlock()) });
  await sweep(fetchImpl, db, T0 + 1000);
  const fetches = fetchImpl.calls.length;
  const writes = db.writeCalls().length;

  const youngSink = configureApi(db, { hubRole: hubRoleDouble(configuredRole), now: () => T0 + 1000 });
  await machinesApi.handleMachinesList({}, {});
  const fresh = youngSink.last().payload.machines[0].hub;
  assert.equal(fresh.checkedAt, T0 + 1000);
  assert.equal(fresh.ageMs, 0, 'just probed: the row states a zero age, not an invented one');

  const agedSink = configureApi(db, { hubRole: hubRoleDouble(configuredRole), now: () => T0 + 61_000 });
  await machinesApi.handleMachinesList({}, {});
  const aged = agedSink.last().payload.machines[0].hub;
  assert.equal(aged.checkedAt, T0 + 1000, 'the list read never re-stamps the cached block');
  assert.equal(aged.ageMs, 60_000, 'the age is derived from the cached stamp and THIS read\u2019s clock');
  assert.deepEqual({ ...aged, ageMs: null }, { ...fresh, ageMs: null }, 'only the age moves between reads');
  assert.equal(fetchImpl.calls.length, fetches, 'the age costs no fetch and no probe');
  assert.equal(db.writeCalls().length, writes, 'and no DB write');

  // The LOCAL manifest wire is a different document and never carries this hub's read clock, so the
  // manifest ETag (minted over that document) cannot tick with an age — the age lives on the API row.
  const manifest = buildInstanceManifest({
    env: {},
    hubRole: normalizeHubRoleBlock({
      ...configuredRole, observed: { state: 'ready', ready: true, reason: 'ready', observedAt: T0 },
    }),
  });
  assert.equal(Object.prototype.hasOwnProperty.call(manifest.hub, 'ageMs'), false);
  assert.equal(JSON.stringify(manifest.hub).includes('"ageMs"'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(manifestEtagBody(manifest).hub, 'ageMs'), false);
});

test('selfHub reports the desired role, the observation, the data mode and the two responsibilities', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const sink = configureApi(db, {
    hubRole: hubRoleDouble(configuredRole, {
      'memory-home': { name: 'memory-home', assigneeInstanceId: 'box-1', revision: 2, updatedAt: T0 },
      'fleet-updates': null,
    }),
    hubRoleLifecycle: { snapshot: () => ({ observed: { state: 'degraded', ready: false, reason: 'coordinator_unreachable', observedAt: T0 } }) },
    populationConfiguration: {
      currentPopulationConfiguration: () => ({
        configured: true, revision: 4, updatedAt: T0,
        assignment: { poolId: 'pool-7', authorityId: 'dev-hub', revision: 4, coordinatorIds: ['box-1', 'box-2'] },
      }),
      activePoolId: () => 'pool-7',
    },
    populationData: { snapshot: () => ({ ready: false, readyReason: 'data_catching_up', mode: 'primary', observedAt: T0 + 999, lastResult: null }) },
    // The process peer-wire counter, injected so the block is deterministic. One peer
    // plus ONE overflow row: `applicationBytes` must be the sum of BOTH (the counter evicts, it never
    // drops) and `measuredDomains` may only name domains the counter still holds.
    trafficAccounting: {
      snapshot: () => ({
        startedAt: T0, observedAt: T0 + 7, scope: 'this-process', coverage: 'partial', transportBytes: null,
        peers: [{
          peerId: 'box-7',
          jsonBytes: 2048,
          frames: 3,
          kinds: { data: 3, full: 0, delta: 0, checkpoint: 0, elided: 0, resync: 0 },
          byDomain: {
            'brain-replica': {
              sent: { jsonBytes: 2048, frames: 3, kinds: { data: 3 } },
              received: { jsonBytes: 1024, frames: 1, kinds: { checkpoint: 1 } },
            },
          },
        }],
        overflow: { peers: 1, jsonBytes: 1024, frames: 1, kinds: { data: 1 } },
      }),
    },
    bulkBudget: {
      snapshot: () => ({
        maxBytes: 1_048_576, maxQueued: 64,
        active: { operations: 1, bytes: 2048, oversized: 0 },
        queued: { operations: 2, bytes: 4096 },
        recipients: [{ peerId: 'box-9', operations: 1, bytes: 2048 }],
        counters: { admitted: 3, completed: 2, failed: 0, aborted: 0, oversizedAdmitted: 0, oversizedCompleted: 0 },
      }),
    },
  });
  await machinesApi.handleMachinesList({}, {});
  const { selfHub } = sink.last().payload;

  assert.equal(selfHub.hub.state, 'promoting', 'the persisted desired state is reported as itself');
  assert.deepEqual(selfHub.hub.observed, { state: 'degraded', ready: false, reason: 'coordinator_unreachable', observedAt: T0 });
  assert.deepEqual(selfHub.hub.data, { ready: false, reason: 'data_catching_up', mode: 'primary', observedAt: null },
    'a producer that has not ticked publishes no stamp — never the getter wall time');
  assert.equal(
    selfHub.hub.effectiveHistoryMode, 'on-demand',
    'a configured fleet defaults to on-demand; the persisted legacy value stays visible beside it',
  );
  assert.equal(selfHub.hub.historyMode, 'existing');
  assert.deepEqual(selfHub.population, {
    configured: true,
    revision: 4,
    poolId: 'pool-7',
    assignment: { poolId: 'pool-7', authorityId: 'dev-hub', revision: 4, coordinatorIds: ['box-1', 'box-2'] },
  });
  assert.deepEqual(selfHub.responsibilities, {
    'memory-home': { name: 'memory-home', assigneeInstanceId: 'box-1', revision: 2, updatedAt: T0 },
    'fleet-updates': null,
  });
  assert.deepEqual(selfHub.traffic, {
    scope: 'this-process',
    coverage: 'partial',
    partial: true,
    basis: 'application-bytes-submitted-and-read',
    // The counter's OWN observation clock — the selfHub read is a measurement, not a role proof.
    observedAt: T0 + 7,
    // 2048 (the one peer still in the map) + 1024 (the evicted peer's overflow row).
    applicationBytes: 3072,
    peerCount: 1,
    maxPeers: 64,
    peers: [{ peerId: 'box-7', jsonBytes: 2048, frames: 3 }],
    overflow: { peers: 1, jsonBytes: 1024 },
    measuredDomains: ['brain-replica'],
    transportBytes: null,
    wireBytes: null,
    // A DIFFERENT fact from applicationBytes: the bulk scheduler's OUTSTANDING reservations.
    appBytes: { active: 2048, queued: 4096 },
  });
  assert.deepEqual(selfHub.bulk.active, { operations: 1, bytes: 2048, oversized: 0 });
  assert.deepEqual(selfHub.bulk.queued, { operations: 2, bytes: 4096 });
  assert.equal(selfHub.bulk.queueLength, 2, 'the queue length is the scheduler\'s own depth');
  assert.equal(selfHub.bulk.diskBytes, null, 'the encoded journal is not OS disk usage: it is unknown, never 0');
  assert.equal(JSON.stringify(selfHub).includes('box-9'), false, 'no recipient roster in the self block');
  assert.equal(JSON.stringify(selfHub).includes('token'), false);
});

test('unreadable metrics stay UNKNOWN — never a fabricated zero', async () => {
  const db = createFakeDb([]);
  const sink = configureApi(db, {
    hubRole: hubRoleDouble({ configured: false, enabled: false, revision: 0, state: 'unconfigured', historyMode: 'existing', coordinatorIds: [] }),
    hubRoleLifecycle: { snapshot: () => { throw new Error('no controller'); } },
    populationConfiguration: {
      currentPopulationConfiguration: () => { throw new Error('no configuration'); },
      activePoolId: () => { throw new Error('no pool'); },
    },
    populationData: { snapshot: () => { throw new Error('no producer'); } },
    bulkBudget: { snapshot: () => { throw new Error('no scheduler'); } },
    trafficAccounting: { snapshot: () => { throw new Error('no counter'); } },
  });
  await machinesApi.handleMachinesList({}, {});
  const { selfHub } = sink.last().payload;

  assert.equal(selfHub.hub.state, 'unconfigured');
  assert.equal(Object.prototype.hasOwnProperty.call(selfHub.hub, 'observed'), false, 'an unreadable controller claims nothing');
  assert.equal(Object.prototype.hasOwnProperty.call(selfHub.hub, 'data'), false);
  assert.equal(selfHub.hub.effectiveHistoryMode, 'existing', 'nothing configured: the legacy mode is the truth');
  assert.deepEqual(selfHub.population, { configured: false, revision: 0, poolId: '', assignment: null });
  assert.equal(selfHub.bulk, null);
  assert.deepEqual(selfHub.traffic, {
    scope: 'this-process',
    coverage: 'unknown',
    partial: true,
    basis: 'application-bytes-submitted-and-read',
    observedAt: null,
    applicationBytes: null,
    peerCount: null,
    maxPeers: 64,
    peers: [],
    overflow: null,
    measuredDomains: [],
    transportBytes: null,
    wireBytes: null,
    appBytes: null,
  });
});

// The traffic block is the
// bounded counter PROJECTED, and nothing more.
//
// A reachable counter that has measured nothing is a KNOWN zero; an unreadable one is unknown (the
// test above). Reading the list never resets or advances the counter, never claims framed transport
// bytes, and never carries a payload, a URL or a credential out of it.
test('selfHub.traffic projects the process counter — known zero vs unknown, byte-vs-reservation, and no reset on read', async () => {
  const db = createFakeDb([]);
  const snapshots = [];
  let resets = 0;
  const counter = {
    // The REAL counter's snapshot is a fresh COPY; a caller cannot mutate it. This double spends one
    // snapshot per read, which is what makes "the read does not advance the counter" observable.
    snapshot: () => {
      snapshots.push(true);
      return {
        startedAt: T0, observedAt: T0 + 11, scope: 'this-process', coverage: 'partial', transportBytes: null,
        peers: [], overflow: { peers: 0, jsonBytes: 0, frames: 0, kinds: {} },
      };
    },
    reset: () => { resets += 1; },
  };
  const sink = configureApi(db, {
    trafficAccounting: counter,
    bulkBudget: { snapshot: () => { throw new Error('no scheduler'); } },
  });

  await machinesApi.handleMachinesList({}, {});
  const first = sink.last().payload.selfHub.traffic;
  await machinesApi.handleMachinesList({}, {});
  const second = sink.last().payload.selfHub.traffic;

  assert.deepEqual(first, {
    scope: 'this-process',
    coverage: 'partial',
    partial: true,
    basis: 'application-bytes-submitted-and-read',
    observedAt: T0 + 11,
    applicationBytes: 0, // a reachable counter that measured nothing is a KNOWN zero, not unknown
    peerCount: 0,
    maxPeers: 64,
    peers: [],
    overflow: { peers: 0, jsonBytes: 0 },
    measuredDomains: [],
    transportBytes: null,
    wireBytes: null,
    appBytes: null, // no scheduler injected: null, never a fabricated reservation
  });
  assert.deepEqual(second, first, 'two reads of an unchanged counter agree');
  assert.equal(snapshots.length, 2, 'each list read takes exactly ONE counter snapshot');
  assert.equal(resets, 0, 'reading the list never resets the counter');
  assert.equal(JSON.stringify(first).includes('http'), false, 'no URL crosses this boundary');
  assert.equal(JSON.stringify(first).includes('token'), false, 'and no credential');

  // An unknown counter is a DIFFERENT state from a known zero.
  const unknownSink = configureApi(db, {
    trafficAccounting: { snapshot: () => null },
    bulkBudget: { snapshot: () => { throw new Error('no scheduler'); } },
  });
  await machinesApi.handleMachinesList({}, {});
  const unknown = unknownSink.last().payload.selfHub.traffic;
  assert.equal(unknown.applicationBytes, null);
  assert.equal(unknown.peerCount, null);
  assert.equal(unknown.coverage, 'unknown');
  assert.notDeepEqual(unknown, first, 'unknown is never reported as a reassuring zero');
});

test('the two fixed responsibility names are always present, and a missing row is null rather than absent', async () => {
  const db = createFakeDb([]);
  const sink = configureApi(db, {
    hubRole: { currentHubRole: () => ({ ...configuredRole }), currentMachineResponsibilities: () => ({}) },
  });
  await machinesApi.handleMachinesList({}, {});
  const { selfHub } = sink.last().payload;
  assert.deepEqual(Object.keys(selfHub.responsibilities).sort(), ['fleet-updates', 'memory-home']);
  assert.equal(selfHub.responsibilities['memory-home'], null);
  assert.equal(selfHub.responsibilities['fleet-updates'], null);
});

test('a legacy peer row reads hub null through the API while a publishing peer reads the block', async () => {
  const db = createFakeDb([
    machineRow({ instanceId: 'box-legacy', url: 'http://legacy:3556', health: 'reachable', lastSeenAt: T0 }),
    machineRow({ instanceId: 'box-new', url: 'http://new:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  const fetchImpl = fakeBoxFetch({
    'legacy:3556': manifestBody('box-legacy'),
    'new:3556': manifestBody('box-new', hubBlock({ revision: 2, historyMode: 'offline' })),
  });
  await sweep(fetchImpl, db, T0);

  const sink = configureApi(db, { hubRole: hubRoleDouble(configuredRole) });
  await machinesApi.handleMachinesList({}, {});
  const rows = sink.last().payload.machines;
  const legacy = rows.find((row) => row.instanceId === 'box-legacy');
  const fresh = rows.find((row) => row.instanceId === 'box-new');
  assert.equal(legacy.hub, null);
  assert.equal(fresh.hub.configured, true);
  assert.equal(fresh.hub.revision, 2);
  assert.equal(fresh.hub.historyMode, 'offline', 'the root producer reads row.hub.configured/historyMode off this view');
});
