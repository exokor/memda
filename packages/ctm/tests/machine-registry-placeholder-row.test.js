'use strict';

// Two facts about lib/machine-registry/parts/01-probe-agent.js.
//
//   - `_dialUrls(machine)` is the shared ordering — a tailnet url plus the row's own relay
//     origin yields [tailnet, relay] (every member dials every member the same way).
//   - `listMachines()` drops a row whose instance id is the env-derived placeholder
//     (`ctm-unknown-host-<port>`), persists the delete through the owner proxy, and logs once.
//
// @test-inputs: ../lib/machine-registry/parts/01-probe-agent.js ../lib/machine-registry.js
//               ../lib/member-dial-candidates.js ../lib/reach-links.js

const test = require('node:test');
const assert = require('node:assert/strict');

const probe = require('../lib/machine-registry/parts/01-probe-agent');
const machines = require('../lib/machine-registry');

const RELAY = 'https://member-b.r.example.test';
const TAILNET = 'http://100.101.102.103:3456';

// The alias anchor's base domain is DERIVED from a relay origin this box already knows
// (CTM lib code may not require the relay plugin). The reader lives in the CALLER, not in
// lib/member-dial-candidates.js or 01-probe-agent.js — this module takes it as `deps.ownRelayOrigins`
// (require of lib/peer-identity.js from either would be a lib/** dependency cycle). A bare test process
// has no machine-access-status snapshot, so production passes `[]` here and the coordinator row's own
// `peer.relayOrigins` is the fallback; these tests inject an own origin to prove the derivation.
const OWN_RELAY_ORIGIN = 'https://box.r.example.test';

test('a tailnet url plus the row’s relay origin yields [tailnet, relay]', () => {
  const row = { instanceId: 'ctm-member-b-3456', url: TAILNET, urls: [TAILNET], peer: { memberKey: 'k', relayOrigins: [RELAY] } };
  assert.deepEqual(probe._dialUrls(row), [TAILNET, RELAY]);
});

test('a loopback forward is dialled LAST, never first', () => {
  const row = { instanceId: 'ctm-member-b-3456', urls: ['http://b.localhost:3556', RELAY], peer: { relayOrigins: [RELAY] } };
  assert.deepEqual(probe._dialUrls(row), [RELAY, 'http://b.localhost:3556']);
});

test('the alias anchor is only added for the coordinator’s own row', () => {
  const coordinator = { instanceId: 'ctm-coord-3456', urls: ['http://coord.localhost:3556'], peer: {} };
  const member = { instanceId: 'ctm-member-b-3456', urls: ['http://b.localhost:3556'], peer: {} };
  const coordinatorId = () => 'ctm-coord-3456';
  const coordUrls = probe._dialUrls(coordinator, { coordinatorId, ownRelayOrigins: [OWN_RELAY_ORIGIN] });
  const memberUrls = probe._dialUrls(member, { coordinatorId, ownRelayOrigins: [OWN_RELAY_ORIGIN] });
  assert.equal(coordUrls.length, 2, 'the coordinator row gets the alias anchor plus its loopback');
  assert.equal(coordUrls[0], 'https://mac.r.example.test', 'the alias anchor is derived from the caller’s own relay origin');
  assert.deepEqual(memberUrls, ['http://b.localhost:3556'], 'a non-coordinator row gets no alias');
});

test('with no own relay origin, the coordinator row’s own relay origin is the fallback', () => {
  const coordinator = {
    instanceId: 'ctm-coord-3456',
    urls: ['http://coord.localhost:3556'],
    peer: { relayOrigins: ['https://coord.r.example.test'] },
  };
  assert.deepEqual(probe._dialUrls(coordinator, { coordinatorId: () => 'ctm-coord-3456' }), [
    'https://coord.r.example.test',
    'https://mac.r.example.test',
    'http://coord.localhost:3556',
  ], 'order: the row’s relay origin, then the alias derived from it, then the loopback forward');
  // The same row without an anchor source has no alias — the loopback forward is all that is left.
  assert.deepEqual(probe._dialUrls(
    { instanceId: 'ctm-coord-3456', urls: ['http://coord.localhost:3556'], peer: {} },
    { coordinatorId: () => 'ctm-coord-3456' },
  ), ['http://coord.localhost:3556'], 'no known relay origin ⇒ no alias anchor');
});

test('listMachines drops a placeholder row, persists the delete once and logs one line', () => {
  machines._resetMachineRegistryStateForTests();
  const deleted = [];
  const rows = [
    { instanceId: 'ctm-unknown-host-3456', displayName: 'ghost', url: '', urls: [], enabled: 1, health: 'unknown' },
    { instanceId: 'ctm-member-b-3456', displayName: 'Member B', url: TAILNET, urls: [TAILNET], enabled: 1, health: 'unknown' },
  ];
  const db = {
    listMachineRows: () => rows.map((row) => ({ ...row })),
    deleteMachineRow: (id) => { deleted.push(id); return 1; },
  };
  const warnings = [];
  const savedWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const first = machines.listMachines({ db });
    assert.deepEqual(first.machines.map((m) => m.instanceId), ['ctm-member-b-3456'], 'the phantom row never renders');
    assert.deepEqual(deleted, ['ctm-unknown-host-3456'], 'the delete is persisted through the owner proxy');
    // A second read does not delete or log again for the same id.
    machines.listMachines({ db });
    assert.deepEqual(deleted, ['ctm-unknown-host-3456'], 'the delete fires once per id');
    assert.equal(warnings.filter((line) => line.includes('ctm-unknown-host-3456')).length, 1, 'one log line');
  } finally {
    console.warn = savedWarn;
  }
});

test('a real-row id is never dropped by the placeholder predicate', () => {
  machines._resetMachineRegistryStateForTests();
  const db = {
    listMachineRows: () => [{ instanceId: 'ctm-member-a-3456', displayName: 'Member A', url: TAILNET, urls: [TAILNET], enabled: 1, health: 'unknown' }],
    deleteMachineRow: () => 1,
  };
  assert.deepEqual(machines.listMachines({ db }).machines.map((m) => m.instanceId), ['ctm-member-a-3456']);
});
