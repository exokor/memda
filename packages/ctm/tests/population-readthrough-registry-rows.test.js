'use strict';

// @test-inputs: ../lib/population-readthrough.js ../lib/machine-registry.js ../db.js ../lib/machine-registry/

// The CTM
// read-through's `machineRows()` read the machine registry as if `listMachines()` returned a bare
// ARRAY, but `lib/machine-registry.js:768-772` answers `{ machines, hubNetworkSuspect }`. The guard
// therefore collapsed every listing to `[]`, `dialCandidates()` returned nothing, and every box read
// died at `population_read_primary_missing`. The fix corrects the shape, not
// the transport: `registryMachines()` is the ONE pure unwrap, used by all three `machineRows()`
// branches (injected object, injected function, lazy `require`).
//
// Tier: UNIT. `registryMachines` is pure; the shape contract is pinned against the REAL
// `machine-registry.listMachines()` over a REAL cloned temp DB (tests/helpers/temp-db.js) with a
// machine row inserted through the real `db.js` owner function — never a hand-built array, which is
// exactly the shortcut that let the bug through. No port is bound, no process is spawned, no clock.
//
// The pre-fix failure witness: with `machineRows()` returning `[]` for the `{ machines }` listing,
// the `dialCandidates` assertion below fails (got `[]`, wanted the row's URL).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const readthrough = require('../lib/population-readthrough');
const machineRegistry = require('../lib/machine-registry');
const tempDb = require('./helpers/temp-db');
// A planner-followable specifier for the heavy real db.js (tests/notify-prefs-pool.test.js's shape),
// so this unit file drives the real owner functions without a bare `require('../db')`.
const dbModule = require(path.join(__dirname, '..', 'db.js'));

const HUB_ID = 'ctm-hub-fixture-3456-abc123'; // a pool primary's instance id (fixture)
const HUB_URL = 'https://192.0.2.10:3456'; // TEST-NET-1 (RFC 5737) dial URL for the hub row
const { registryMachines, createPopulationReadthrough } = readthrough;

test('registryMachines — array / {machines:[...]} / null / {machines:null}', () => {
  const rows = [{ instanceId: 'ctm-a' }, { instanceId: 'ctm-b' }];
  assert.equal(registryMachines(rows), rows, 'a bare array (a legacy/test double) is returned as-is');
  assert.equal(registryMachines({ machines: rows }), rows, 'the real { machines } listing unwraps');
  assert.equal(registryMachines({ machines: rows, hubNetworkSuspect: true }), rows, 'the sibling field is ignored');
  assert.deepEqual(registryMachines(null), []);
  assert.deepEqual(registryMachines(undefined), []);
  assert.deepEqual(registryMachines({ machines: null }), []);
  assert.deepEqual(registryMachines({ machines: 'nope' }), []);
  assert.deepEqual(registryMachines({ hubNetworkSuspect: true }), []);
  assert.deepEqual(registryMachines('nope'), []);
});

test('dialCandidates reads the REAL listMachines() { machines } shape over a temp DB', async () => {
  await tempDb.withClonedDb(async () => {
    // The real owner write: the box's own registry row for the hub, with its dial URL.
    assert.equal(dbModule.upsertMachineRow({
      instanceId: HUB_ID, displayName: 'box-c', url: HUB_URL, memdaUrl: '', enabled: 1, urls: [HUB_URL],
    }), 1);

    // The REAL registry view this bug misread: an object, never a bare array.
    const listed = machineRegistry.listMachines({ db: dbModule });
    assert.equal(Array.isArray(listed), false, 'listMachines() answers { machines, hubNetworkSuspect }');
    assert.deepEqual(listed.machines.map((row) => row.instanceId), [HUB_ID]);
    assert.deepEqual(listed.machines[0].urls, [HUB_URL]);

    // The injected OBJECT branch (deps.machineRegistry.listMachines) — the same shape problem as the
    // lazy `require` branch, exercised against the real return value rather than a fixture array.
    const injectedObject = createPopulationReadthrough({
      machineRegistry: { listMachines: () => machineRegistry.listMachines({ db: dbModule }) },
    });
    assert.deepEqual(injectedObject.dialCandidates(HUB_ID), [HUB_URL], 'the row\'s registered URL is a dial candidate');
    assert.deepEqual(injectedObject.dialCandidates('ctm-not-in-this-registry'), [], 'an unknown machine has no candidates');

    // The injected FUNCTION branch (deps.machineRegistry()) — same contract, same unwrap.
    const injectedFunction = createPopulationReadthrough({
      machineRegistry: () => machineRegistry.listMachines({ db: dbModule }),
    });
    assert.deepEqual(injectedFunction.dialCandidates(HUB_ID), [HUB_URL]);

    // The LAZY `require('./machine-registry')` branch (no dep injected at all): the module's own
    // `listMachines()` still answers the object shape, so the same unwrap is what makes it work.
    // The one seam patched here only routes the registry at THIS temp DB (a bare `listMachines()`
    // would read the developer's real handle); the return value under test is the real one.
    const realListMachines = machineRegistry.listMachines;
    machineRegistry.listMachines = () => realListMachines({ db: dbModule });
    try {
      const lazyRequire = createPopulationReadthrough({});
      assert.deepEqual(lazyRequire.dialCandidates(HUB_ID), [HUB_URL]);
    } finally {
      machineRegistry.listMachines = realListMachines;
    }
  }, { dbModule });
});
