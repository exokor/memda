'use strict';

// One ordinary create must be enough for a hub to open its control link into an uplink-only box.
//
// The defect: with the periodic openers off, the hub's only control-link opener is the
// ONE fire-and-forget catalog refresh after a forwarded create. It reads a registry snapshot cached for
// 2 s and keyed only on `registryRevision()`, and nothing bumped that revision when a reach route went
// live — so a read taken before the box's uplink attached returned `machine_unreachable` (ordering B),
// and a read that landed before the attach was never retried (ordering A). Either way the
// hub held no control link and no permission card reached the user.
//
// These four cases drive the SHIPPED modules: the REAL `lib/reach-links.js` store (a real attached
// link is what puts the row in `listMachines()`), the REAL `lib/remote-machine-catalog.js` snapshot and
// `fetchCatalog`, and the REAL registry revision. Only the network EDGE is faked (`openLink` /
// `requestSessionList`). Nothing here writes inside the tree (H-7: the data dir is a temp dir).

// @test-inputs: ../lib/machine-registry-reach.js ../lib/machine-registry/init/01.js
//               ../lib/remote-machine-open-demand.js ../lib/remote-machine-catalog/parts/02-last-good.js
//               ../lib/remote-machine-create/parts/02-peer-credential.js

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const links = require('../lib/reach-links');
const registry = require('../lib/machine-registry');
const catalog = require('../lib/remote-machine-catalog');
const openDemand = require('../lib/remote-machine-open-demand');

// One fixed hub clock, so an untouched 2 s snapshot TTL can never be the reason a read is fresh.
const T0 = 1_700_000_000_000;
// A plain instance id (never the `ctm-unknown-host-<port>` placeholder shape, which is pruned).
const BOX = 'ctm-box-demand-a';

let dataDir = '';
let savedDataDir;
let savedInstanceTag;

/** Let every queued microtask (and one macrotask turn) settle — the reach store emits via microtask. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** An in-memory db.js stand-in: only the roster read the registry makes. */
function createFakeDb(seed = []) {
  const rows = new Map(seed.map((row) => [row.instanceId, { ...row }]));
  return {
    rows,
    setRow(row) { rows.set(row.instanceId, { ...row }); },
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
  };
}

function rosterRow(overrides = {}) {
  return {
    instanceId: BOX, displayName: 'box-demand', url: 'http://127.0.0.1:9', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/** The network edge, and nothing else: the two catalog link calls, recorded. */
function createLinkSpy() {
  const openLinkCalls = [];
  const sessionListCalls = [];
  return {
    openLinkCalls,
    sessionListCalls,
    openLink(row) {
      openLinkCalls.push(String(row && row.instanceId));
      return { machineInstanceId: String(row && row.instanceId), url: String(row && row.url) };
    },
    requestSessionList() {
      sessionListCalls.push(true);
      return Promise.resolve({ ok: true, rows: [], frame: {} });
    },
  };
}

/** The full catalog dep set for one test: a fake db, a fixed clock, the real registry, a link spy. */
function catalogDeps(db, link) {
  return { db, now: () => T0, registry, link, log: { log() {} } };
}

/** The demand dep set: the real `fetchCatalog` over `deps`, and an injectable fresh-row reader. */
function demandDeps(deps, overrides = {}) {
  const now = overrides.now || (() => T0);
  return {
    now,
    log: { log() {} },
    fetchCatalog: (id) => catalog.fetchCatalog(id, deps),
    readRegistryRow: overrides.readRegistryRow || ((id) => freshRow(db, id)),
    ...overrides,
  };
}

/** The FRESH registry read (bypasses the catalog snapshot), the way the production dep does it. */
let db = null;
function freshRow(database, id) {
  const listed = registry.listMachines({ db: database }) || {};
  const machines = Array.isArray(listed.machines) ? listed.machines : [];
  return machines.find((machine) => String(machine && machine.instanceId) === String(id)) || null;
}

/** Attach a REAL link for `id` through the process singleton's store, so the route change is real. */
async function attachRealLink(id) {
  const store = links.getLinkStore();
  const made = store.create({ grantorInstanceId: id, grantorName: id });
  const attached = await store.attach(store.get(made.linkId), new PassThrough(), null);
  assert.ok(attached && attached.egressUrl, 'fixture: the reach link is live');
  return made.linkId;
}

function detachRealLink(linkId) {
  try { links.getLinkStore().detach(linkId); } catch { /* teardown */ }
}

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-open-demand-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  savedInstanceTag = process.env.CTM_INSTANCE_TAG;
  process.env.CTM_DATA_DIR = dataDir;
  process.env.CTM_INSTANCE_TAG = 'open-demand-test';
});

after(async () => {
  // Settle the singleton's queued writes HERE, while CTM_DATA_DIR still names this
  // temp dir. Flushing after the env is restored below would re-resolve the lazily-read dir onto the
  // fallback data home (the leak class tests/reach-links-known-peer.test.js pins).
  await links.getLinkStore().flush();
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
  if (savedInstanceTag === undefined) delete process.env.CTM_INSTANCE_TAG; else process.env.CTM_INSTANCE_TAG = savedInstanceTag;
  links._resetLinkStoreForTests();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* teardown */ }
});

beforeEach(() => {
  // Module state is process-cumulative: clear it so one case never reads another's rows.
  for (const link of links.getLinkStore().list()) detachRealLink(link.linkId);
  links._resetLinkStoreForTests();
  catalog._resetForTests();
  registry._resetMachineRegistryStateForTests();
  openDemand._resetOpenDemandsForTests();
  db = createFakeDb([]);
});

// ---------------------------------------------------------------------------------------------
// Ordering B: the snapshot is taken before the route is live; the route change is registry news
// ---------------------------------------------------------------------------------------------

test('ordering B: a snapshot taken before the route is live is invalidated by the route change, so the refresh sees the row reachable and openLink runs once', async () => {
  const link = createLinkSpy();
  const deps = catalogDeps(db, link);
  // A real link RECORD exists but is not live yet: `create()` files it, no route event is emitted.
  const store = links.getLinkStore();
  const made = store.create({ grantorInstanceId: BOX, grantorName: 'box-demand' });
  await flush();
  const revisionBefore = registry.registryRevision();
  // The snapshot the post-create refresh would read, taken while the route is still down.
  const stale = catalog.machineRows(deps);
  const staleRow = stale.find((machine) => machine.instanceId === BOX);
  assert.ok(staleRow, 'the link-only row is present even while the route is down');
  assert.equal(staleRow.health, 'unreachable', 'the snapshot taken before the route went live is unreachable');
  assert.equal(staleRow.visible, false, 'and it is not visible');

  // The route goes live — that is registry news.
  const attached = await store.attach(store.get(made.linkId), new PassThrough(), null);
  assert.ok(attached && attached.egressUrl, 'fixture: the reach link is live');
  await flush();
  assert.ok(registry.registryRevision() > revisionBefore,
    'the reach route change bumped the registry revision: the snapshot must be invalidated');

  // The refresh now reads: without the revision bump the stale snapshot answers machine_unreachable and
  // openLink is never reached; with it the read is fresh and the one open goes through.
  const res = await catalog.fetchCatalog(BOX, deps);
  assert.equal(res.ok, true, `the refresh succeeded over the live route: ${JSON.stringify(res)}`);
  assert.equal(link.openLinkCalls.length, 1, 'openLink was called exactly once for the one refresh');
  assert.equal(link.sessionListCalls.length, 1, 'and the session list was asked for exactly once');
  detachRealLink(made.linkId);
});

// ---------------------------------------------------------------------------------------------
// Ordering A: the refresh reads before the route is live, and the route going live opens the link
// ---------------------------------------------------------------------------------------------

test('ordering A: the refresh fails machine_unreachable with no route, then the route goes live and openLink runs exactly once — no second create', async () => {
  const link = createLinkSpy();
  const deps = catalogDeps(db, link);
  openDemand.refreshAfterCreate(BOX, demandDeps(deps));
  await flush();
  assert.deepEqual(openDemand._pendingIdsForTests(), [BOX], 'the failed refresh recorded one open demand');
  assert.equal(link.openLinkCalls.length, 0, 'nothing opened while the route was down');

  // The box's uplink attaches: the store publishes `{live:true}` for this machine.
  const linkId = await attachRealLink(BOX);
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 1, 'openLink ran exactly once after the route went live');
  assert.deepEqual(openDemand._pendingIdsForTests(), [], 'the demand was consumed');
  detachRealLink(linkId);
});

// ---------------------------------------------------------------------------------------------
// The race: the route goes live between the stale read and the recording of the demand
// ---------------------------------------------------------------------------------------------

test('the route going live mid-re-check consumes the demand once, with no double open', async () => {
  const link = createLinkSpy();
  const deps = catalogDeps(db, link);
  // A fresh read that is held open, so the route-change event lands WHILE the re-check is in flight.
  let releaseRead = null;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  openDemand.record(BOX, demandDeps(deps, {
    readRegistryRow: async () => { await gate; return rosterRow(); },
  }));
  await flush();
  assert.equal(link.openLinkCalls.length, 0, 'the fresh read has not answered yet');

  const linkId = await attachRealLink(BOX); // the route-change event arrives mid-read
  await flush();
  assert.equal(link.openLinkCalls.length, 0, 'the route change is skipped while the re-check owns the demand');

  releaseRead();
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 1, 'exactly one open — from the fresh read, never a second');
  assert.deepEqual(openDemand._pendingIdsForTests(), [], 'the demand was consumed exactly once');
  detachRealLink(linkId);
});

// ---------------------------------------------------------------------------------------------
// BOTH consuming legs must dial the FRESH row, never the stale snapshot.
// ---------------------------------------------------------------------------------------------

test('route-change leg: with the registry revision frozen — the demand listener runs before any invalidation — the route change still dials the FRESH row, exactly one openLink', async () => {
  const link = createLinkSpy();
  // A registry whose REVISION never moves, so the catalog's 2 s snapshot can never be invalidated by a
  // route change: the open-demand route listener runs BEFORE any registry invalidation. Its LIST is the
  // real registry's, so the demand's OWN fresh read still sees the live link.
  const frozenRegistry = {
    listMachines: (args) => registry.listMachines(args),
    registryRevision: () => 0,
  };
  const deps = { db, now: () => T0, registry: frozenRegistry, link, log: { log() {} } };
  // A link RECORD exists but is not live: the box is a link-only row, `unreachable`.
  const store = links.getLinkStore();
  const made = store.create({ grantorInstanceId: BOX, grantorName: 'box-demand' });
  await flush();
  // The stale snapshot IS cached while the route is down (fixed clock ⇒ it never expires in-process).
  const stale = catalog.machineRows(deps);
  assert.equal((stale.find((m) => m.instanceId === BOX) || {}).health, 'unreachable',
    'fixture: the cached snapshot is stale');

  // The post-create refresh reads the stale snapshot, resolves machine_unreachable, records one demand.
  openDemand.refreshAfterCreate(BOX, demandDeps(deps));
  await flush();
  assert.deepEqual(openDemand._pendingIdsForTests(), [BOX], 'the failed refresh recorded one demand');
  assert.equal(link.openLinkCalls.length, 0, 'nothing opened while the route was down');

  // The route goes live. The demand leg reads the FRESH row (reachable) and must dial THAT row; an
  // id-only fetch would re-read the still-stale snapshot above and open nothing (the demand is already
  // deleted, so the open would be silently lost).
  const attached = await store.attach(store.get(made.linkId), new PassThrough(), null);
  assert.ok(attached && attached.egressUrl, 'fixture: the reach link is live');
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 1, 'openLink ran exactly once after the route went live');
  assert.deepEqual(openDemand._pendingIdsForTests(), [], 'the demand was consumed');
  detachRealLink(made.linkId);
});

test('fresh-read leg: the fresh registry read is reachable while the catalog snapshot is stale — exactly one openLink', async () => {
  const link = createLinkSpy();
  const deps = catalogDeps(db, link);
  // The stale snapshot IS cached while the machine is unreachable (no link, no roster row).
  const stale = catalog.machineRows(deps);
  assert.ok(!stale.some((m) => m.instanceId === BOX), 'fixture: the cached snapshot has no row for the box');
  // The fresh read answers a REACHABLE row (the route just came up) — but an id-only fetch would
  // re-read the stale snapshot above. The demand must dial the FRESH row object.
  const reachable = {
    instanceId: BOX, displayName: 'box-demand', url: 'http://127.0.0.1:9', urls: ['http://127.0.0.1:9'],
    enabled: true, health: 'reachable',
  };
  openDemand.record(BOX, demandDeps(deps, { readRegistryRow: () => reachable }));
  await flush();
  assert.equal(link.openLinkCalls.length, 1, 'openLink ran exactly once — on the fresh row, never the stale snapshot');
  assert.deepEqual(openDemand._pendingIdsForTests(), [], 'the demand was consumed');
});

// ---------------------------------------------------------------------------------------------
// Admission and disconnect
// ---------------------------------------------------------------------------------------------

test('a live event for a machine with NO demand opens nothing', async () => {
  const link = createLinkSpy();
  catalogDeps(db, link); // the deps a demand WOULD use — proving the no-demand leg touches nothing
  const linkId = await attachRealLink(BOX);
  await flush();
  assert.equal(link.openLinkCalls.length, 0, 'no demand ⇒ the route change opens nothing');
  detachRealLink(linkId);
});

test('an EXPIRED demand opens nothing', async () => {
  const link = createLinkSpy();
  const deps = catalogDeps(db, link);
  let nowMs = T0;
  openDemand.record(BOX, demandDeps(deps, {
    now: () => nowMs,
    readRegistryRow: () => null, // not reachable yet at record time
  }));
  await flush();
  assert.deepEqual(openDemand._pendingIdsForTests(), [BOX], 'the demand is pending');
  nowMs = T0 + openDemand.OPEN_DEMAND_TTL_MS + 1; // past expiry, lazily observed
  const linkId = await attachRealLink(BOX);
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 0, 'an expired demand is dropped, never fulfilled');
  assert.deepEqual(openDemand._pendingIdsForTests(), [], 'the expired demand is gone');
  detachRealLink(linkId);
});

test('a DISABLED row opens nothing (an admission refusal is not a demand)', async () => {
  const link = createLinkSpy();
  db.setRow(rosterRow({ enabled: 0 })); // a roster row that is disabled
  const deps = catalogDeps(db, link);
  // The refresh itself records no demand for a disabled row.
  openDemand.refreshAfterCreate(BOX, demandDeps(deps));
  await flush();
  assert.deepEqual(openDemand._pendingIdsForTests(), [], 'a disabled row records no demand');
  // Even a directly recorded demand cannot open a disabled row: the gate is unchanged.
  openDemand.record(BOX, demandDeps(deps));
  await flush();
  const linkId = await attachRealLink(BOX);
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 0, 'a disabled row never reaches openLink');
  detachRealLink(linkId);
});

test('after a dead event, a later live event does not reopen without a fresh demand inside the TTL', async () => {
  const link = createLinkSpy();
  const deps = catalogDeps(db, link);
  // The FRESH reader is the real registry read (default) — a `() => null` stub would now keep
  // the demand pending forever, which is the CORRECT behaviour of the fix but not this case's premise.
  openDemand.record(BOX, demandDeps(deps));
  await flush();
  const linkId = await attachRealLink(BOX); // live → consume → one open
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 1, 'the demand opened once');
  detachRealLink(linkId); // dead — never renews
  await flush();
  const again = await attachRealLink(BOX); // live again, but no demand remains
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 1, 'a later live event does not reopen without a fresh demand');
  detachRealLink(again);
});

test('a demand is consumed once', async () => {
  const link = createLinkSpy();
  const deps = catalogDeps(db, link);
  openDemand.record(BOX, demandDeps(deps));
  await flush();
  const store = links.getLinkStore();
  const made = store.create({ grantorInstanceId: BOX, grantorName: BOX });
  await store.attach(store.get(made.linkId), new PassThrough(), null);
  await flush();
  await flush();
  // A second live event for the same machine (a re-attach publishes dead then live again).
  await store.attach(store.get(made.linkId), new PassThrough(), null);
  await flush();
  await flush();
  assert.equal(link.openLinkCalls.length, 1, 'the single-use demand opened exactly once');
  assert.deepEqual(openDemand._pendingIdsForTests(), [], 'and it is gone');
  detachRealLink(made.linkId);
});
