'use strict';

// The ONE
// reach rule — lib/live-member-reach.js. `connectedMemberIds()` is the set of canonical instance ids a
// CONNECTED hub control link reaches (`hub-bridge-box.liveHubMembers()`), and `isReachableMember(row)` is
// the row-or-link answer every fan-out/listing gate below it reads.
//
// Unit tier by construction: the hub map is stubbed through the require cache (the idiom
// tests/approval-*.test.js uses), so the helper's lazy `require('./hub-bridge-box')` sees a controlled
// link map and no real socket ever opens. The id canonicalisation is driven through the module's own
// pure mirror, exactly as tests/machine-identity-continuity.test.js does.

const test = require('node:test');
const assert = require('node:assert/strict');

const boxPath = require.resolve('../lib/hub-bridge-box');
const continuity = require('../lib/machine-identity-continuity');
const { connectedMemberIds, isReachableMember } = require('../lib/live-member-reach');
// The board's machine-evidence column — one of the reads the fix widens.
const { machineEvidenceFor } = require('../lib/program/board');

/** Install a controlled lib/hub-bridge-box.js through the require cache; returns a restore fn. */
function installHubBridgeStub(stub = {}) {
  const saved = require.cache[boxPath];
  const live = stub.liveHubMembers;
  const call = stub.call;
  require.cache[boxPath] = {
    id: boxPath,
    filename: boxPath,
    loaded: true,
    exports: {
      liveHubMembers: typeof live === 'function' ? live : () => (Array.isArray(live) ? live : []),
      call: typeof call === 'function' ? call : () => { throw new Error('hub-bridge-box.call is not stubbed in this test'); },
    },
  };
  return function restore() {
    if (saved) require.cache[boxPath] = saved;
    else delete require.cache[boxPath];
  };
}

/** Seed the id-continuity mirror with one proven old→new edge, with no database. */
async function seedAlias(priorId, successorId) {
  continuity._resetForTests();
  const db = {
    hubRoleStoreMutate: async (op) => (op === 'aliasList'
      ? { aliases: [{ priorId, successorId, provenAt: 1 }] }
      : {}),
  };
  await continuity.refreshAliasMirror({ db });
}

test('connectedMemberIds: the ids a connected hub link reaches, blanks dropped', () => {
  const restore = installHubBridgeStub({
    liveHubMembers: () => [
      { instanceId: 'box-new', displayName: 'Box New' },
      { instanceId: 'hub-1', displayName: 'Hub One' },
      { instanceId: '   ', displayName: 'blank' },
      { displayName: 'nameless' },
    ],
  });
  try {
    assert.deepEqual([...connectedMemberIds()].sort(), ['box-new', 'hub-1']);
  } finally {
    restore();
  }
});

test('connectedMemberIds: a link naming a retired id maps through canonicalMachineId', async () => {
  await seedAlias('box-old', 'box-new');
  try {
    assert.equal(continuity.canonicalMachineId('box-old'), 'box-new');
    const restore = installHubBridgeStub({ liveHubMembers: () => [{ instanceId: 'box-old' }] });
    try {
      const ids = connectedMemberIds();
      assert.equal(ids.has('box-new'), true, 'the canonical id is the set member');
      assert.equal(ids.has('box-old'), false, 'the retired id is not a separate member');
    } finally {
      restore();
    }
  } finally {
    continuity._resetForTests();
  }
});

test('connectedMemberIds: an unavailable hub bridge is an empty set, never a throw', () => {
  const restore = installHubBridgeStub({ liveHubMembers: () => { throw new Error('no hub map'); } });
  try {
    assert.equal(connectedMemberIds().size, 0);
  } finally {
    restore();
  }
});

test('connectedMemberIds: a non-array hub answer is an empty set', () => {
  const restore = installHubBridgeStub({ liveHubMembers: () => null });
  try {
    assert.equal(connectedMemberIds().size, 0);
  } finally {
    restore();
  }
});

test('isReachableMember: health reachable wins; a connected non-reachable row is reachable; else not', () => {
  const restore = installHubBridgeStub({ liveHubMembers: () => [{ instanceId: 'box-new' }] });
  try {
    assert.equal(isReachableMember({ instanceId: 'box-new', health: 'unreachable' }), true, 'a connected link reaches it');
    assert.equal(isReachableMember({ instanceId: 'box-new', health: 'unknown' }), true, 'the link, not the row health, decides');
    assert.equal(isReachableMember({ instanceId: 'box-new', health: 'reachable' }), true, 'the row health alone still decides');
    assert.equal(isReachableMember({ instanceId: 'box-other', health: 'unreachable' }), false, 'no link, row health not reachable');
    assert.equal(isReachableMember({ instanceId: '', health: 'unreachable' }), false, 'an id-less row is not reachable');
  } finally {
    restore();
  }
});

test('isReachableMember: a malformed row is false, never a throw', () => {
  const restore = installHubBridgeStub({ liveHubMembers: () => [{ instanceId: 'box-new' }] });
  try {
    assert.equal(isReachableMember(null), false);
    assert.equal(isReachableMember(undefined), false);
    assert.equal(isReachableMember('box-new'), false);
    assert.equal(isReachableMember(42), false);
  } finally {
    restore();
  }
});

test('isReachableMember: the link answer canonicalises the row id too (a re-keyed row)', async () => {
  await seedAlias('box-old', 'box-new');
  try {
    const restore = installHubBridgeStub({ liveHubMembers: () => [{ instanceId: 'box-new' }] });
    try {
      assert.equal(isReachableMember({ instanceId: 'box-old', health: 'unreachable' }), true, 'the retired row matches the live link');
    } finally {
      restore();
    }
  } finally {
    continuity._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The board's machine-evidence
// column (`lib/program/board.js#machineEvidenceFor`). It reads the machine row through
// `lib/remote-machine-catalog#findMachine` and calls a machine "answering" on `MACHINE_ANSWERS`
// (reachable/restarting) OR on a connected hub control link. Both readers are stubbed through
// the require cache; `CTM_PROGRAM_POOL` is pinned ON for the case and restored after.
// ---------------------------------------------------------------------------------------------

function withEvidenceReaders({ findMachine, liveHubMembers }, body) {
  const catalogPath = require.resolve('../lib/remote-machine-catalog');
  const savedCatalog = require.cache[catalogPath];
  const savedFlag = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '1';
  const restoreBox = installHubBridgeStub({ liveHubMembers });
  require.cache[catalogPath] = { id: catalogPath, filename: catalogPath, loaded: true, exports: { findMachine, catalogFor: () => null } };
  try {
    body();
  } finally {
    restoreBox();
    if (savedCatalog) require.cache[catalogPath] = savedCatalog;
    else delete require.cache[catalogPath];
    if (savedFlag === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = savedFlag;
  }
}

test('an unreachable row with a connected hub link reads reachable:true', () => {
  withEvidenceReaders({
    findMachine: (id) => (id === 'box-new' ? { instanceId: 'box-new', health: 'unreachable' } : null),
    liveHubMembers: () => [{ instanceId: 'box-new' }],
  }, () => {
    assert.deepEqual(machineEvidenceFor('box-new', 'sess-1'), { known: true, reachable: true, updatedAtMs: null });
  });
});

test('an unreachable row with NO connected link still reads reachable:false', () => {
  withEvidenceReaders({
    findMachine: (id) => (id === 'box-new' ? { instanceId: 'box-new', health: 'unreachable' } : null),
    liveHubMembers: () => [],
  }, () => {
    assert.deepEqual(machineEvidenceFor('box-new', 'sess-1'), { known: true, reachable: false, updatedAtMs: null });
  });
});
