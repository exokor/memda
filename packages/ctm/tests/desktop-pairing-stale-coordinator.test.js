'use strict';

// A desktop-browser pairing on a
// pool machine whose population assignment still names the COORDINATOR by an id it carried BEFORE a
// re-mint. `_coordinatorId()`/`isSelfCoordinator()`/`_coordinatorUrl()` must resolve that id through the
// durable alias graph (`machine-identity-continuity.canonicalMachineId`) — and must FAIL CLOSED (still
// `coordinator_unknown`) when no alias proves the old id is the new machine.
//
// The regression: POST /api/auth/desktop-pairing/start on pool-machine-b answered HTTP 502
// `{error:"coordinator_unknown"}` because the assignment pinned `ctm-coordinator-0000` (the OLD id)
// while the machine rows held only `ctm-coordinator-0000-abcd` (the NEW id) and no alias existed.
//
// Unit tier: an in-memory sqlite handle for the alias store, a patched `listMachineRows`, and injected
// transport seams. No port, no data dir, no server boot.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createHubRoleStore } = require('../lib/storage/hub-role-store');
const continuity = require('../lib/machine-identity-continuity');
const peerRowFetch = require('../lib/peer-row-fetch');
const desktopPairing = require('../lib/desktop-pairing');

const OLD_ID = 'ctm-coordinator-0000';
const NEW_ID = 'ctm-coordinator-0000-abcd';
// TEST-NET-1 (RFC 5737), not RFC 1918: the coordinator url is an opaque fetch target here, never a
// LAN classifier's input, so a documentation address keeps the fixture private-data clean.
const NEW_URL = 'https://192.0.2.74:3466';

function makeOwner() {
  const db = new Database(':memory:');
  const store = createHubRoleStore({ getCoreDb: () => db, flushWal: () => {} });
  return { store, owner: { hubRoleStoreMutate: (op, args) => store.mutate(op, args) } };
}

/** Run `fn` with `listMachineRows` answering `rows`, always restoring the real reader. */
async function withMachineRows(rows, fn) {
  const original = peerRowFetch.listMachineRows;
  peerRowFetch.listMachineRows = () => rows;
  try {
    return await fn();
  } finally {
    peerRowFetch.listMachineRows = original;
  }
}

function resetSeams() {
  continuity._resetForTests();
  desktopPairing._resetForTests();
}

test('a stale coordinator id resolves through a proven alias (coordinatorId, isSelfCoordinator, coordinatorUrl)', async () => {
  resetSeams();
  const { owner } = makeOwner();
  await continuity.recordAlias({ priorId: OLD_ID, successorId: NEW_ID, proof: 'receive', at: 1, db: owner });

  desktopPairing.configure({ selfInstanceId: () => 'me', coordinatorId: () => OLD_ID });
  assert.equal(desktopPairing.coordinatorId(), NEW_ID, 'the stale pin resolves to the id the machine carries now');

  // The coordinator IS this machine, whose assignment still names its OWN prior id: the self alias
  // graph (proof 'self') must make the comparison succeed.
  desktopPairing.configure({ selfInstanceId: () => NEW_ID, coordinatorId: () => OLD_ID });
  assert.equal(desktopPairing.isSelfCoordinator(), true, 'a self prior id compares equal through the alias graph');

  // The coordinator url is looked up by the CANONICAL id, so a row keyed on NEW_ID is found.
  await withMachineRows([{ instanceId: NEW_ID, url: NEW_URL }], async () => {
    desktopPairing.configure({
      selfInstanceId: () => 'me',
      coordinatorId: () => OLD_ID,
      buildPeerControlHeaders: () => () => ({ 'x-ctm-peer': '1' }),
      fetchImpl: () => async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, request: { id: 'r' } }) }),
    });
    const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', { machine_label: 'x' });
    assert.equal(answer.ok, true, `the coordinator is reachable through the alias: ${JSON.stringify(answer)}`);
  });
});

test('a stale coordinator id with NO alias still answers coordinator_unknown (fail closed)', async () => {
  resetSeams();
  // No alias recorded: the machine rows hold only the NEW id, so a lookup of the OLD id finds nothing.
  desktopPairing.configure({
    selfInstanceId: () => 'me',
    coordinatorId: () => OLD_ID,
    buildPeerControlHeaders: () => () => ({ 'x-ctm-peer': '1' }),
    fetchImpl: () => async () => ({ ok: true, status: 200, text: async () => '{}' }),
  });
  await withMachineRows([{ instanceId: NEW_ID, url: NEW_URL }], async () => {
    assert.equal(desktopPairing.coordinatorId(), OLD_ID, 'with no alias the id is returned as pinned');
    assert.equal(desktopPairing.isSelfCoordinator(), false, 'an unproven id never looks like self');
    const answer = await desktopPairing.coordinatorPost('/api/auth/desktop-pairing', { machine_label: 'x' });
    assert.deepEqual(answer, { ok: false, code: 'coordinator_unknown' }, 'an unproven id fails closed');
  });
});

test('startPairingForRequestPath answers coordinator_unknown when the stale id has no alias (fail closed)', async () => {
  resetSeams();
  const sqlite = new Database(':memory:');
  const store = createHubRoleStore({ getCoreDb: () => sqlite, flushWal: () => {} });
  desktopPairing.configure({
    selfInstanceId: () => 'me',
    coordinatorId: () => OLD_ID,
    buildPeerControlHeaders: () => () => ({ 'x-ctm-peer': '1' }),
    fetchImpl: () => async () => ({ ok: true, status: 200, text: async () => '{}' }),
  });
  await withMachineRows([{ instanceId: NEW_ID, url: NEW_URL }], async () => {
    const answer = await desktopPairing.startPairingForRequestPath(store, { machineLabel: 'pool-machine-b' });
    assert.equal(answer.ok, false);
    assert.equal(answer.code, 'coordinator_unknown', 'the page must not be told a code exists');
  });
});
