'use strict';

// The DETERMINISTIC pin of the `tests-integration/box-peer-direct.test.js` flake.
// No sleeps, no sockets and no wall clock: one registry
// sweep on an injected hub clock, then the REAL name resolver over the rows it left behind.
//
// The observed failure shape was
//   {"code":"machine_unknown","message":"no pool member matches 'Peer Box B' (members: peer-host-01)"}
// — i.e. B was never PRUNED (no path deletes the member; `pool.members` stayed `["peer-direct-box-b"]`
// for a 90 s watch) — B was RENAMED. What moved is the row's `display_name`:
//
//   lib/machine-registry/parts/01-probe-agent.js `probeMachinesOnce`, the name write
//   (`:1080-1102`, the `nameMoved` branch of the one owner write). The ~15 s sweep reads each row's
// peer manifest, and the manifest read is IDENTITY-PROVED (`_probeMachineManifest` accepts a read
// only when `probe.instanceId === machine.instanceId`), so the name it carries is the peer's own
// `observedName = probe.host.displayName || probe.host.hostname`.
// A box with no machine-self/env name publishes its HOSTNAME, so the row was rewritten from the
// fixture's invented label to the shared hostname and resolution of the label the caller typed began
// to miss. Whether the 15 s tick landed before or after the call (host load in the first case, the restart in the second)
// decided the outcome — that is the flake, and it is a fixture/peer disagreement, not a hub
// bug: the fix is in the integration fixture (each box BOOTS with `CTM_EXECUTION_HOST_DISPLAY_NAME`
// = the label the fixture pushes), asserted by the second test below.
//
// The first test shows the mechanism (and that the member is NOT dropped); the second pins the property the fixed
// fixture relies on: when the peer's own manifest publishes the label the caller resolves by, the
// sweep writes NOTHING on any number of ticks and the label keeps resolving.
//
// Fixtures: the cloned-db + real `db.js` + injected-`fetchImpl` pattern of
// tests/machine-name-persist.test.js (a name must reach a real `machines` row) and the REAL
// `canonicalTarget`/`namedRoute` pair from lib/machine-ref.js (the same call lib/hub-bridge-box.js
// makes before any lane).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const registry = require('../lib/machine-registry');
const machineRef = require('../lib/machine-ref');
// The durable old->new id
// graph the impure name adapter (lib/machine-ref.js) now consults before any match.
const continuity = require('../lib/machine-identity-continuity');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-name-persist.test.js does.
const db = require(path.join(__dirname, '..', 'db.js'));

const T0 = 1_700_000_000_000;
const MANIFEST_PATH = '/api/sync/manifest';
// The two rows of the fixture: this box (the caller) and the peer it dials.
const SELF_ID = 'peer-direct-box-a';
const PEER_ID = 'peer-direct-box-b';
// The label the fixture pushes into the roster and names in every call (`DISPLAY_B`).
const FIXTURE_LABEL = 'Peer Box B';
// A host-derived default name (neither box has a machine-self or env display name), as the peer's
// own manifest would publish it. Synthetic label; not a real host.
const HOSTNAME_NAME = 'peer-host-01';
// The fixture's one departure: a spelling does not filter. Dialability is irrelevant here — the
// fetch double answers by path.
const PEER_URL = 'http://0.0.0.0:31001';
const SELF_NAME = 'Peer Box A';

/** The box-side fetch double: `manifestFor(hostname)` serves the peer's own manifest BODY. */
function probeFetch(manifestFor) {
  return async (url) => {
    const { pathname } = new URL(url);
    await Promise.resolve();
    if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => manifestFor() };
  };
}

/** A manifest body for the peer whose executionHost block publishes `name` (the peer-owned label). */
const manifestNamed = (name) => () => ({
  manifest: { instanceId: PEER_ID, executionHost: name === '' ? {} : { displayName: name } },
});

/** One probe sweep on the injected hub clock; `at` localises every case to a number. */
function sweep(fetchImpl, { at = T0 } = {}) {
  return registry.probeMachinesOnce(
    { fetchImpl },
    {
      db,
      now: () => at,
      awayPathProxyExists: false,
      machinePool: { hasPool: () => false },
      healthTransitions: { append: () => {} },
    },
  );
}

/** Seed exactly what the fixture's `POST /api/pool/roster` push leaves behind: ONE row for the peer,
 *  carrying the pushed label at the fixture's dial url. (A hub never writes a row for ITSELF —
 *  lib/api/machine-pool.js `replaceRosterMachines` skips self and `_peerRegistryRows` is pool members
 *  only — so this box appears solely as the resolver's `self` candidate, exactly as in production.) */
function seedPushedRows() {
  db.upsertMachineRow({ instanceId: PEER_ID, displayName: FIXTURE_LABEL, url: PEER_URL, urls: [PEER_URL] });
}

/** The RAW stored name — the read lib/hub-bridge-box.js#_peerRegistryRows is built on. */
function storedName() {
  const row = db.listMachineRows().find((entry) => entry.instanceId === PEER_ID);
  return row ? String(row.displayName || '') : null;
}

/** The resolution lib/hub-bridge-box.js performs before any lane, over the CURRENT raw rows. */
function resolve(wanted) {
  return machineRef.canonicalTarget(wanted, {
    rows: () => db.listMachineRows().map((row) => ({ instanceId: row.instanceId, displayName: row.displayName, url: row.url })),
    hubs: () => [],
    self: () => ({ instanceId: SELF_ID, displayName: SELF_NAME }),
    excludeLabels: () => [],
  });
}

/** Count the owner writes while letting them really persist (a name must reach a real row). */
async function withUpsertSpy(run) {
  const writes = [];
  const original = db.upsertMachineRow;
  db.upsertMachineRow = (row, opts) => {
    writes.push({ row: { ...row }, opts });
    return original.call(db, row, opts);
  };
  try {
    await run(writes);
  } finally {
    db.upsertMachineRow = original;
  }
  return writes;
}

test.afterEach(() => registry._resetMachineRegistryStateForTests());

/* ================================================================================================
 * The flake, forced: the sweep follows the peer's own manifest name, and the label the caller
 * typed stops resolving. The member is RENAMED, never dropped.
 * ============================================================================================== */

test('a peer whose own manifest publishes another name repoints the row and the pushed label then refuses machine_unknown', async () => {
  await withClonedDb(async () => {
    seedPushedRows();
    assert.equal(resolve(FIXTURE_LABEL).ok, true, 'the pushed label resolves before any sweep');

    // ONE sweep — the ~15 s tick the flake raced — with the peer publishing its host-derived default.
    const writes = await withUpsertSpy(async () => {
      await sweep(probeFetch(manifestNamed(HOSTNAME_NAME)));
    });

    assert.equal(writes.length, 1, 'the identity-proved manifest name is persisted');
    assert.equal(writes[0].row.displayName, HOSTNAME_NAME, 'the row now carries the PEER-OWNED name');
    assert.equal(writes[0].row.url, PEER_URL, 'the url did not move, so the persisted url is restated');

    // The exact refusal the flake logged, from the real resolver over the real rows.
    const miss = resolve(FIXTURE_LABEL);
    assert.equal(miss.code, 'machine_unknown');
    assert.equal(miss.message, `no pool member matches '${FIXTURE_LABEL}' (members: ${HOSTNAME_NAME})`);

    // lib/hub-bridge-box.js `namedRoute`: with no hub connected, that miss IS the answer the caller
    // sees — the call never reaches a lane.
    const route = machineRef.namedRoute(miss, 0, FIXTURE_LABEL);
    assert.deepEqual(route, { resolve: { ok: false, error: { code: 'machine_unknown', message: miss.message } } });

    // NOT a prune: the member is still there, still reachable by its own name — only the LABEL moved.
    assert.equal(storedName(), HOSTNAME_NAME, 'the row for B was rewritten, not deleted');
    assert.deepEqual(resolve(HOSTNAME_NAME), { ok: true, instanceId: PEER_ID, via: 'display' });

    // And the peer's manifest name is not a caller-typed alias: the id always works.
    assert.deepEqual(resolve(PEER_ID), { ok: true, instanceId: PEER_ID, via: 'id' });
  });
});

/* ================================================================================================
 * The fixed fixture's contract: manifest name == pushed label ⇒ NO write, ever, and the label
 * keeps resolving. This is the property that makes box-peer-direct deterministic.
 * ============================================================================================== */

test('a peer whose own manifest publishes the pushed label writes nothing across ticks and keeps resolving', async () => {
  await withClonedDb(async () => {
    seedPushedRows();

    const writes = await withUpsertSpy(async () => {
      // Three sweeps, 15 s apart — the whole window and ran inside.
      await sweep(probeFetch(manifestNamed(FIXTURE_LABEL)), { at: T0 });
      await sweep(probeFetch(manifestNamed(FIXTURE_LABEL)), { at: T0 + 15_000 });
      await sweep(probeFetch(manifestNamed(FIXTURE_LABEL)), { at: T0 + 30_000 });
    });

    assert.deepEqual(writes, [], 'the stored name IS the manifest name — the name write has nothing to do');
    assert.equal(storedName(), FIXTURE_LABEL, 'the pushed label survives every tick');
    assert.deepEqual(resolve(FIXTURE_LABEL), { ok: true, instanceId: PEER_ID, via: 'display' },
      'and the label every call names still resolves to B');
  });
});

/* ================================================================================================
 * The durable old->new id graph:
 * an id that names an ALIASED PRIOR resolves to the machine now at its successor id,
 * not `machine_unknown`. Seeded through the module's own boot load over a fake owner surface
 * exactly as lib/machine-identity-continuity.js reads it. Pure injected deps: no db, no port.
 * ============================================================================================== */

const PRIOR_ID = 'box-old';
const SUCCESSOR_ID = 'box-new';

/** Seed the durable `priorId -> successorId` proof into the module's synchronous mirror. */
async function seedAliasProof(priorId, successorId) {
  continuity._resetForTests();
  await continuity.refreshAliasMirror({
    db: { hubRoleStoreMutate: async (op) => (op === 'aliasList' ? { aliases: [{ priorId, successorId, provenAt: 1 }] } : {}) },
  });
}

/** The resolver deps lib/hub-bridge-box.js reads; every source is injected and synchronous. */
function resolverDeps(rows, extra = {}) {
  return {
    rows: () => rows,
    hubs: () => [],
    self: () => ({ instanceId: 'self-box', displayName: 'Self Box' }),
    excludeLabels: () => [],
    ...extra,
  };
}

test('canonicalTarget(old) resolves to the machine now at new, not machine_unknown', async () => {
  await seedAliasProof(PRIOR_ID, SUCCESSOR_ID);
  try {
    const rows = [{ instanceId: SUCCESSOR_ID, displayName: 'Box New', url: 'http://127.0.0.1:9' }];
    assert.deepEqual(machineRef.canonicalTarget(PRIOR_ID, resolverDeps(rows)), { ok: true, instanceId: SUCCESSOR_ID, via: 'id' },
      'a retired id resolves to the successor row by id');
  } finally {
    continuity._resetForTests();
  }
});

test('an aliased id also resolves through the pool-id fallback (known() sees the successor)', async () => {
  await seedAliasProof(PRIOR_ID, SUCCESSOR_ID);
  try {
    const res = machineRef.canonicalTarget(PRIOR_ID, resolverDeps([], { known: (id) => id === SUCCESSOR_ID }));
    assert.deepEqual(res, { ok: true, instanceId: SUCCESSOR_ID, via: 'pool_id' },
      'the strict-id membership step tests the canonical id');
  } finally {
    continuity._resetForTests();
  }
});

test('(no alias): id, display name and a miss behave exactly as before', () => {
  continuity._resetForTests();
  const rows = [{ instanceId: 'box-x', displayName: 'Box X', url: 'http://127.0.0.1:9' }];
  assert.deepEqual(machineRef.canonicalTarget('box-x', resolverDeps(rows)), { ok: true, instanceId: 'box-x', via: 'id' });
  assert.deepEqual(machineRef.canonicalTarget('Box X', resolverDeps(rows)), { ok: true, instanceId: 'box-x', via: 'display' });
  const miss = machineRef.canonicalTarget('no-such-name', resolverDeps(rows));
  assert.equal(miss.ok, false);
  assert.equal(miss.code, 'machine_unknown');
});
