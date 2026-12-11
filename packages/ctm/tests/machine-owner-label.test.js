'use strict';

// The CTM binding of
// the ONE label policy — `lib/machine-owner-label.js`.
//
// This file proves the BINDING, not the policy (that is @memda/shared's own test): an id maps through
// `canonicalMachineId` to its successor's label; an unknown id answers `another machine`; this
// machine's own id answers its own `machine_self.display_name`; the reader never throws and never
// returns an id; and the former dead reader `lib/program/peer-handlers.js#machineDisplayName` now
// renders a label for a known peer.
//
// Hermetic: one cloned temp db per case (`withClonedDb`), a configured machine-self cache and hub-role
// identity, no child process, no server, no port, no wall clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-row-names.test.js does.
const db = require(path.join(__dirname, '..', 'db.js'));
const continuity = require('../lib/machine-identity-continuity');
const hubRole = require('../lib/hub-role');
const machineSelf = require('../lib/machine-self');
const { machineOwnerName, ownerNameOf, ownerLabelledRows, registryLabelOptions, configure, ANOTHER } = require('../lib/machine-owner-label');
const { machineDisplayName } = require('../lib/program/peer-handlers');
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');
// The binding no longer requires the registry itself (that edge closed a lib/** dependency cycle); a
// reader that wants rows injects the registry's own `listMachines`, exactly as server/init/03.js does.
const machineRegistry = require('../lib/machine-registry');

const NEW_ID = 'ctm-new-3456';
const OLD_ID = 'ctm-old-3456';
const NAME = 'Renamed Box';
const URL_NEW = 'http://renamed.example:3456';

/** The injected deps a reader passes to reach the real registry read for one db handle. */
const registryDeps = (handle) => ({ db: handle, listMachines: machineRegistry.listMachines });

test.afterEach(() => {
  hubRole._resetForTests();
  machineSelf._resetForTests();
  continuity._resetForTests();
  configure({}); // the binding keeps no process-global injection between cases
});

// The alias store `recordAlias` writes through is the hub-role owner surface (`hubRoleStoreMutate`),
// not the machine registry — the same hermetic in-memory seam tests/machine-identity-continuity.test.js
// and tests/relay-self-across-remint.test.js drive, so this file needs no owner RPC.
function aliasStore() {
  const aliases = [];
  return {
    aliases,
    db: {
      hubRoleStoreMutate: async (op) => {
        if (op === 'aliasRecord') return { alias: {}, replayed: false };
        if (op === 'aliasList') return { aliases };
        if (op === 'successorRekey') return { changed: { responsibilities: [] } };
        return {};
      },
    },
  };
}

/** Prove `priorId` became `successorId`, so the synchronous `canonicalMachineId` walk sees the edge. */
async function proveAlias(priorId, successorId, at = 1) {
  const store = aliasStore();
  store.aliases.push({ priorId, successorId, provenAt: at });
  await continuity.recordAlias({ priorId, successorId, proof: 'probe', at, db: store.db });
}

test('an id resolves through canonicalMachineId to the successor row’s label', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: NEW_ID, displayName: NAME, url: URL_NEW, urls: [URL_NEW] });
    // The rename: OLD_ID is proven to have become NEW_ID.
    await proveAlias(OLD_ID, NEW_ID);

    assert.equal(machineOwnerName(NEW_ID, { deps: registryDeps(db) }), NAME, 'the row’s own label');
    assert.equal(machineOwnerName(OLD_ID, { deps: registryDeps(db) }), NAME,
      'the prior id renders as its successor — never the stale row name');
    assert.equal(looksLikeMachineId(machineOwnerName(OLD_ID, { deps: registryDeps(db) })), false, 'never an id');
  });
});

test('an id no row names answers the fallback, never the id itself', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: NEW_ID, displayName: NAME, url: URL_NEW, urls: [URL_NEW] });
    const unknown = 'ctm-nobody-9999';
    assert.equal(machineOwnerName(unknown, { deps: registryDeps(db) }), ANOTHER, 'default fallback');
    assert.equal(machineOwnerName(unknown, { deps: registryDeps(db), fallback: '' }), '',
      'a caller may pass its own fallback (the title case)');
    assert.notEqual(machineOwnerName(unknown, { deps: registryDeps(db) }), unknown, 'never echoes the id');
    assert.equal(machineOwnerName('', { deps: registryDeps(db) }), ANOTHER, 'an empty id is a miss');
    assert.equal(machineOwnerName(null, { deps: registryDeps(db) }), ANOTHER);
  });
});

test('this machine’s own id resolves through its machine_self display name', async () => {
  await withClonedDb(async () => {
    const selfId = 'ctm-box-a-3456';
    hubRole.configure({ selfInstanceId: () => selfId });
    machineSelf.configure({ db: { getMachineSelf: async () => ({ displayName: 'My Laptop' }) } });
    await machineSelf.load();

    // No registry row for selfId: the answer comes from the machine-self store, not from the roster.
    assert.equal(machineOwnerName(selfId, { deps: registryDeps(db) }), 'My Laptop');

    // ...and an unset own name falls through the SAME ladder to the host the box itself publishes
    // (lib/instance-manifest.js:261) — never to the id, never to a blank.
    machineSelf._resetForTests();
    assert.equal(machineOwnerName(selfId, { deps: registryDeps(db) }), 'box-a');
    assert.equal(looksLikeMachineId(machineOwnerName(selfId, { deps: registryDeps(db) })), false, 'never an id');
  });
});

test('an unminted identity never throws and never matches a peer', async () => {
  await withClonedDb(async () => {
    hubRole._resetForTests(); // selfInstanceId === ''
    assert.equal(machineOwnerName('ctm-someone-3456', { deps: registryDeps(db) }), ANOTHER);
  });
});

test('ownerNameOf reads a name off a row/meta and skips an id-shaped candidate', () => {
  assert.equal(ownerNameOf({ displayName: 'box-a' }), 'box-a');
  assert.equal(ownerNameOf({ machineName: 'Box' }), 'Box');
  assert.equal(ownerNameOf({ machine_name: 'Box II' }), 'Box II');
  assert.equal(ownerNameOf({ ownerLabel: 'Labelled' }), 'Labelled');
  assert.equal(ownerNameOf({ displayName: '  ' }), ANOTHER, 'a blank name is a miss');
  assert.equal(ownerNameOf(null), ANOTHER);
  assert.equal(ownerNameOf({}), ANOTHER);
  // A display name that IS an id is skipped: the id field resolves through the (empty) registry.
  assert.equal(ownerNameOf({ displayName: 'ctm-leaky-3456' }), ANOTHER, 'an id-shaped name is never rendered');
});

test('ownerLabelledRows never throws with no registry and returns an array', () => {
  const rows = ownerLabelledRows({ db: null });
  assert.ok(Array.isArray(rows));
});

test('configure({ listMachines }): an injected read names a row; an unwired binding answers the fallback', () => {
  // (a) the injected read (server/init/03.js): `machineOwnerName` resolves the id through it.
  const row = { instanceId: 'ctm-x-3456', displayName: 'Box X' };
  try {
    configure({ listMachines: () => ({ machines: [row] }) });
    assert.equal(machineOwnerName('ctm-x-3456'), 'Box X', 'the injected read names the row');
  } finally {
    configure({}); // clear the process-global injection for the next case
  }

  // (b) a binding `configure` was never called on: no registry read, no throw, the fallback word. Load a
  // fresh module instance so the assertion cannot be masked by an earlier case's injection.
  const spec = require.resolve('../lib/machine-owner-label');
  const saved = require.cache[spec];
  delete require.cache[spec];
  try {
    const fresh = require('../lib/machine-owner-label');
    assert.deepEqual(fresh.ownerLabelledRows(), [], 'an unwired binding reads no rows');
    assert.equal(fresh.machineOwnerName('ctm-x-3456'), fresh.ANOTHER, 'an unwired binding answers the fallback');
    assert.equal(fresh.machineOwnerName('ctm-x-3456', { fallback: '' }), '', 'a caller fallback is honoured');
  } finally {
    if (saved) require.cache[spec] = saved; else delete require.cache[spec];
  }
});

test('the former dead reader machineDisplayName renders a label for a known peer', async () => {
  await withClonedDb(async () => {
    // The server injects its db handle and the registry read at start (server/init/03.js); the test
    // injects the cloned db and the same registry read.
    configure({ db, listMachines: machineRegistry.listMachines });
    db.upsertMachineRow({ instanceId: NEW_ID, displayName: NAME, url: URL_NEW, urls: [URL_NEW] });
    assert.equal(machineDisplayName(NEW_ID), NAME, 'a known peer renders its label (this reader used to be dead)');
    assert.equal(machineDisplayName('ctm-nobody-9999'), '', 'an unknown peer renders the title alone');
    assert.equal(machineDisplayName(''), '');
    assert.equal(machineDisplayName(null), '');
    assert.equal(looksLikeMachineId(machineDisplayName(NEW_ID)), false);
  });
});

test('registryLabelOptions: isProvenOld proves a member key, a malformed id and a proven successor', async () => {
  // Follow-up: the options `uniqueMachineLabels` receives, moved here out of the registry part
  // so `lib/machine-labels.js` never reads the alias store. `isProvenOld` is the disjunction of the
  // member-key shape, the malformed-id shape and a proven successor.
  const opts = registryLabelOptions();
  assert.equal(typeof opts.canonicalId, 'function');
  assert.equal(typeof opts.isProvenOld, 'function');
  // 1. A member key never names a machine.
  assert.equal(opts.isProvenOld({ instanceId: 'MCowBQYDK2VwAyEAdeadbeef' }), true, 'a member key is proven old');
  // 2. A malformed id (a space and '!' fail the shape regex), and an absent id, are proven old.
  assert.equal(opts.isProvenOld({ instanceId: 'bad id!' }), true, 'a malformed id is proven old');
  assert.equal(opts.isProvenOld(null), true, 'no row has no well-formed id, so it is proven old');
  // 3. A plain, unaliased, well-formed id is a current machine — never proven old.
  assert.equal(opts.isProvenOld({ instanceId: 'ctm-box-a-3456' }), false, 'a plain well-formed id is not old');
  // 4. The alias branch: once a successor is proven, the prior id is old and canonicalId walks to it.
  await proveAlias('ctm-old-3456', 'ctm-new-3456');
  assert.equal(opts.isProvenOld({ instanceId: 'ctm-old-3456' }), true, 'an id with a proven successor is old');
  assert.equal(opts.canonicalId('ctm-old-3456'), 'ctm-new-3456', 'canonicalId walks to the proven successor');
});
