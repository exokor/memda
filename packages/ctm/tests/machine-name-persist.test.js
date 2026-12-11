'use strict';

// The hub PERSISTS the last display name an identity-proved manifest published.
//
// The defect this pins (observed live): the hub rendered the peer's name from the manifest it
// caches in MEMORY (`lib/machine-registry/parts/01-probe-agent.js:678`), but the core.db
// `machines.display_name` row was written only by the probe write-back that fires when the dial url or
// LAN pin moved (`.../01-probe-agent.js:1079`). A name set on the peer after that write therefore never
// reached the row: after a hub restart with the peer offline, the view fell back to the stale row
// (`EXAMPLEHOST`, the host-derived default) while the manifest had said `Spare Box`.
//
//   One `upsertMachineRow` write carries the manifest name AND the persisted url (url unchanged).
//   After a restart (manifest cache cleared) with the peer unreachable, `listMachines()` shows
//          the persisted name (the unreachable case).
//   An unchanged name, an empty manifest name and a failed probe each write NOTHING.
//   The hub-bridge reach view (the RAW rows, lib/hub-bridge-box.js:405-430) shows the same name
//          as the view after the write.
//
// Fixtures: the cloned-db + real `db.js` pattern of tests/machine-row-names.test.js (a name must reach a
// real `machines` row), driven through the SWEEP-level `fetchImpl` double of
// tests/machine-probe-attempts.test.js (the registry's own probe seam). Hermetic: a temp cloned DB, an
// injected hub clock, no wall clock and no socket.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const registry = require('../lib/machine-registry');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-row-names.test.js does.
const db = require(path.join(__dirname, '..', 'db.js'));

const T0 = 1_700_000_000_000;
const MANIFEST_PATH = '/api/sync/manifest';
const PEER_ID = 'ctm-box-a-3456';
const PEER_URL = 'http://box-a:3556';
// The host-derived default the row was FIRST written with: the name the peer later replaced.
const STALE_NAME = 'EXAMPLEHOST';
// The name the peer's own manifest publishes now (its `/api/machine-self`).
const MANIFEST_NAME = 'Spare Box';

/** The box-side fetch double: `down` names hosts whose manifest read throws; `manifestFor` serves a
 *  scripted manifest BODY (its executionHost block is the peer's own name). */
function probeFetch({ down = [], manifestFor = null } = {}) {
  const downSet = new Set(down);
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    await Promise.resolve();
    if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
    if (downSet.has(hostname)) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => manifestFor(hostname) };
  };
}

/** A manifest body for `box-a` whose executionHost block publishes `name` (the peer-owned label). */
const manifestNamed = (name) => () => ({
  manifest: { instanceId: PEER_ID, executionHost: name === '' ? {} : { displayName: name } },
});

/** One probe sweep on the injected hub clock; `now` localises every case to a number. */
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

/** Seed the row the bug was observed on: a STORED host-derived default, at the peer's dial url. */
function seedStaleRow() {
  db.upsertMachineRow({ instanceId: PEER_ID, displayName: STALE_NAME, url: PEER_URL, urls: [PEER_URL] });
}

/** The RAW stored name — the read lib/hub-bridge-box.js#_peerRegistryRows is built on. */
function storedName() {
  const row = db.listMachineRows().find((entry) => entry.instanceId === PEER_ID);
  return row ? String(row.displayName || '') : null;
}

/** The machines VIEW for this peer (`/api/machines`'s own source). */
function viewFor() {
  return registry.listMachines({ db }).machines.find((machine) => machine.instanceId === PEER_ID) || null;
}

/** Count/inspect the owner write while letting it really persist (a name must reach a real row). */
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
 * One write carries the manifest name and the persisted url
 * ============================================================================================== */

test('a later manifest name rides ONE upsertMachineRow write with the persisted url', async () => {
  await withClonedDb(async () => {
    seedStaleRow();
    await withUpsertSpy(async (writes) => {
      await sweep(probeFetch({ manifestFor: manifestNamed(MANIFEST_NAME) }));
      assert.equal(writes.length, 1, 'exactly one owner write for the name change');
      assert.equal(writes[0].row.displayName, MANIFEST_NAME, 'the manifest name is what is persisted');
      assert.notEqual(writes[0].row.displayName, STALE_NAME, 'never the stale host-derived default');
      assert.equal(writes[0].row.url, PEER_URL, 'the url did not move, so the persisted url is restated');
      assert.equal(writes[0].row.instanceId, PEER_ID);
    });
    assert.equal(storedName(), MANIFEST_NAME, 'the real machines row now holds the peer name');
  });
});

/* ================================================================================================
 * The persisted name survives a restart with the peer offline (the unreachable case)
 * ============================================================================================== */

test('after a restart (manifest cache cleared) with the peer unreachable, the view shows the persisted name', async () => {
  await withClonedDb(async () => {
    seedStaleRow();
    // The peer answers once and its name is persisted...
    await sweep(probeFetch({ manifestFor: manifestNamed(MANIFEST_NAME) }));
    assert.equal(storedName(), MANIFEST_NAME);

    // ...then the hub RESTARTS (every in-memory block drops — the manifest cache included) and the
    // peer goes silent: two failed probes take the row to a standing `unreachable` verdict, and no
    // probe can supply the name any more.
    registry._resetMachineRegistryStateForTests();
    await sweep(probeFetch({ down: ['box-a'] }), { at: T0 + 70_000 });
    await sweep(probeFetch({ down: ['box-a'] }), { at: T0 + 85_000 });

    const view = viewFor();
    assert.ok(view, 'the row is still listed while the peer is unreachable');
    assert.equal(view.displayName, MANIFEST_NAME, 'the view falls back to the PERSISTED name, not the host default');
    assert.equal(view.health, 'unreachable', 'and the unreachable verdict is what makes the fallback the only label left');
  });
});

/* ================================================================================================
 * Nothing to write is written
 * ============================================================================================== */

test('an unchanged manifest name writes nothing', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: PEER_ID, displayName: MANIFEST_NAME, url: PEER_URL, urls: [PEER_URL] });
    const writes = await withUpsertSpy(async () => {
      await sweep(probeFetch({ manifestFor: manifestNamed(MANIFEST_NAME) }));
    });
    assert.deepEqual(writes, [], 'the stored name IS the manifest name — no write');
  });
});

test('an empty manifest name writes nothing (the hub never invents a name)', async () => {
  await withClonedDb(async () => {
    seedStaleRow();
    const writes = await withUpsertSpy(async () => {
      await sweep(probeFetch({ manifestFor: manifestNamed('') }));
    });
    assert.deepEqual(writes, [], 'a nameless manifest offers no name to persist');
    assert.equal(storedName(), STALE_NAME, 'and the stored name is left exactly as it was');
  });
});

test('a failed probe writes nothing', async () => {
  await withClonedDb(async () => {
    seedStaleRow();
    const writes = await withUpsertSpy(async () => {
      await sweep(probeFetch({ down: ['box-a'] }));
    });
    assert.deepEqual(writes, [], 'a probe that never verified an identity offers nothing');
    assert.equal(storedName(), STALE_NAME);
  });
});

/* ================================================================================================
 * The RAW-row read agrees with the view
 * ============================================================================================== */

test('the hub-bridge reach view (the raw rows) carries the same name as the view', async () => {
  await withClonedDb(async () => {
    seedStaleRow();
    await sweep(probeFetch({ manifestFor: manifestNamed(MANIFEST_NAME) }));

    // The reach view's own source (lib/hub-bridge-box.js#_peerRegistryRows -> listMachineRows()) must
    // carry the persisted name, so a hub-bridge reader sees the same label the Machines view renders.
    assert.equal(storedName(), MANIFEST_NAME, 'the raw row read shows the persisted name');
    assert.equal(viewFor().displayName, MANIFEST_NAME, 'and the view shows it too');
    assert.equal(storedName(), viewFor().displayName, 'the raw-row read and the view agree');
  });
});
