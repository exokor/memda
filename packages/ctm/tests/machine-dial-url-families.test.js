'use strict';

// The machine row's DIAL URL field is brand-spelled (`memdaUrl` / `memda_url` here; the
// open-source export renames every literal, so its own build writes `memdaUrl` / `memda_url`). A pool
// may carry machines of both build families at once, so a row or a peer manifest written by the other
// family must still yield its URL — and this build must keep EMITTING only its own key, because the
// directory projection drives the peer's ETag (a second key would move it for every reader).
//
// The other family's field name is READ FROM THE BRAND TABLE (`packages/shared/brand-family.js`), never spelt
// here, so the same source stays true after the export renames this build's literals: the "other"
// side then is the tools spelling.
//
// Unit tier: clock-free and network-free (an injected fetch for the one probe), no real data dir.
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-registry/ ../../shared/brand-family.js ../../shared/session-id.js

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');

const machines = require('../lib/machine-registry');
const { familySpellings } = require('@memda/shared/brand-family');

const T0 = 1_750_000_000_000; // a fixed hub clock; never Date.now()
const BOX_URL = 'https://192.0.2.10:3556';
const CARRIED_URL = 'https://198.51.100.9:3556';

// THIS build's own field names (the literals the export renames) and the OTHER family's, read from
// the brand table.
const OWN_KEY = 'memdaUrl';
const OWN_SNAKE = 'memda_url';
const OTHER_KEY = familySpellings(OWN_KEY).find((key) => key !== OWN_KEY);
const OTHER_SNAKE = familySpellings(OWN_SNAKE).find((key) => key !== OWN_SNAKE);

/** In-memory stand-in for db.js's machine owner functions (writes land through dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map(seed.map((row) => [row.instanceId, { ...row }]));
  const wrote = [];
  return {
    rows,
    wrote,
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    upsertMachineRow(row) {
      wrote.push({ ...row });
      rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row, enabled: Number(row.enabled ?? 1) ? 1 : 0 });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, { ...row, health: String(patch.health || row.health), lastSeenAt: Number(patch.lastSeenAt) || 0 });
      return 1;
    },
  };
}

/** A manifest fetch that always answers `box-1`, with the display name the probe reads off it. */
function manifestFetch() {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({ manifest: { instanceId: 'box-1' }, executionHost: { displayName: 'Box One' } }),
  });
}

test.before(() => {
  machines._resetMachineRegistryStateForTests();
});

test('the brand table publishes the other family\'s spelling of the dial-URL field', () => {
  assert.equal(typeof OTHER_KEY, 'string');
  assert.equal(typeof OTHER_SNAKE, 'string');
  assert.notEqual(OTHER_KEY, OWN_KEY);
  assert.notEqual(OTHER_SNAKE, OWN_SNAKE);
});

test('a row carrying only the OTHER family\'s field yields the URL, and the view keeps this build\'s key', () => {
  for (const key of [OTHER_KEY, OTHER_SNAKE]) {
    machines._resetMachineRegistryStateForTests();
    const db = createFakeDb([{ instanceId: 'box-other', url: BOX_URL, [key]: CARRIED_URL, health: 'reachable', enabled: 1, lastSeenAt: T0 }]);
    const view = machines.listMachines({ db }).machines[0];
    assert.equal(view.memdaUrl, CARRIED_URL, `${key}: the carried field is read`);
    // The emitted object carries THIS build's key only — the other family's name never appears.
    const keys = Object.keys(view);
    assert.ok(keys.includes(OWN_KEY), `${key}: the view publishes this build's own key`);
    assert.ok(!keys.includes(OTHER_KEY), `${key}: and never the other family's`);
  }
});

test('a row carrying this build\'s own field is unchanged (no regression)', () => {
  for (const key of [OWN_KEY, OWN_SNAKE]) {
    machines._resetMachineRegistryStateForTests();
    const db = createFakeDb([{ instanceId: 'box-own', url: BOX_URL, [key]: CARRIED_URL, health: 'reachable', enabled: 1, lastSeenAt: T0 }]);
    const view = machines.listMachines({ db }).machines[0];
    assert.equal(view.memdaUrl, CARRIED_URL, `${key}: still read`);
  }
});

test('seedMachinesFromSyncPeers ingests the OTHER family\'s field and writes this build\'s key only', () => {
  for (const key of [OTHER_KEY, OTHER_SNAKE]) {
    machines._resetMachineRegistryStateForTests();
    const db = createFakeDb();
    const seeded = machines.seedMachinesFromSyncPeers({
      db,
      env: {},
      peers: [{ instanceId: 'box-peer', url: BOX_URL, [key]: CARRIED_URL }],
    });
    assert.equal(seeded.seeded, 1, `${key}: one row is seeded`);
    assert.equal(db.wrote.length, 1);
    const row = db.wrote[0];
    assert.equal(row.memdaUrl, CARRIED_URL, `${key}: the carried field is ingested`);
    const keys = Object.keys(row);
    assert.ok(keys.includes(OWN_KEY), `${key}: the written row carries this build's own key`);
    assert.ok(!keys.includes(OTHER_KEY), `${key}: and NOT the other family's`);
    assert.ok(!keys.includes(OTHER_SNAKE), `${key}: nor its snake_case twin`);
  }
});

test('registerMachine ingests the OTHER family\'s field and writes this build\'s key only', async () => {
  for (const key of [OTHER_KEY, OTHER_SNAKE]) {
    machines._resetMachineRegistryStateForTests();
    const db = createFakeDb();
    const result = await machines.registerMachine(
      { url: BOX_URL, displayName: 'Box One', [key]: CARRIED_URL },
      { db, fetchImpl: manifestFetch(), now: () => T0 },
    );
    assert.equal(result.ok, true, `${key}: the box registers`);
    const row = db.wrote.find((written) => written.instanceId === 'box-1');
    assert.ok(row, `${key}: the row was written`);
    assert.equal(row.memdaUrl, CARRIED_URL, `${key}: the carried field is ingested`);
    const keys = Object.keys(row);
    assert.ok(keys.includes(OWN_KEY), `${key}: the written row carries this build's own key`);
    assert.ok(!keys.includes(OTHER_KEY), `${key}: and NOT the other family's`);
    assert.ok(!keys.includes(OTHER_SNAKE), `${key}: nor its snake_case twin`);
    // The view returned to the caller publishes this build's key too.
    assert.equal(result.machine.memdaUrl, CARRIED_URL);
    assert.ok(!Object.keys(result.machine).includes(OTHER_KEY));
  }
});
