'use strict';

// @test-inputs: ../lib/owner-asks.js ../lib/relay-ask-names.js ../lib/machine-identity-continuity.js

// A machine must never be
// shown an access card asking it to allow ITSELF.
//
// A relay ask is keyed by the PAIR (`lib/hub-bridge-access.js` `relayKey(actor, target)` =
// `<actorId>-><targetId>`). The raise-time refusal (lib/hub-bridge-relay-ops.js step (c)) stops most
// self pairs, but a row already pending — or one raised by a hub that had not yet learned the alias —
// would still render. `accessAsks` therefore DROPS a relay row whose pair key names the SAME machine at
// both ends (the exact id, or a PROVEN prior id from the local alias graph). A genuine A -> B pair, and
// every non-relay row, is untouched.
//
//   accessAsks given a pending relay row A->B with alias A->B renders no card.
//
// Tier: unit. `accessAsks` is a PURE view builder over an injected `listPending` — no store, no server.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { accessAsks } = require('../lib/owner-asks');
const continuity = require('../lib/machine-identity-continuity');
const { relayPairIsSameMachine } = require('../lib/relay-ask-names');

const A = 'box-a';
const B = 'box-b';
const C = 'box-c';

/** The hermetic alias-graph fixture — see tests/machine-identity-continuity.test.js's seam. */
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

async function seedAlias(store, priorId, successorId, proof = 'probe', at = store.aliases.length + 1) {
  store.aliases.push({ priorId, successorId, provenAt: at });
  await continuity.recordAlias({ priorId, successorId, proof, at, db: store.db });
}

/** A pending relay row exactly as `decideRelay` writes it: `machineId` is the pair key. */
function relayRow(actorId, targetId) {
  return {
    id: `pending-${actorId}-${targetId}`,
    machineId: `${actorId}->${targetId}`,
    machineName: `${actorId} → ${targetId}`,
    tier: 'exec',
    callerSessionId: 'caller-session-1',
    callerSessionTitle: 'A session',
    op: 'relay.exec',
    summary: 'run a command',
    at: 1700000000000,
  };
}

beforeEach(() => {
  continuity._resetForTests();
});

test('a relay row A->B with alias A->B renders NO card (the machine asked itself across the re-mint)', async () => {
  const store = aliasStore();
  await seedAlias(store, A, B);
  const out = accessAsks({ listPending: () => [relayRow(A, B)], machine: 'hub', machineName: 'Hub' });
  assert.deepEqual(out, [], 'a self-access card is never rendered');
});

test('an exact self pair (A->A) renders no card, with no alias needed', () => {
  const out = accessAsks({ listPending: () => [relayRow(A, A)], machine: 'hub', machineName: 'Hub' });
  assert.deepEqual(out, []);
});

test('the alias is the ONLY drop — with no proof a genuine A->B pair still renders one card', () => {
  continuity._resetForTests();
  const out = accessAsks({ listPending: () => [relayRow(A, B)], machine: 'hub', machineName: 'Hub' });
  assert.equal(out.length, 1, 'different machines is a real ask');
  assert.equal(out[0].id, `access:${relayRow(A, B).id}`);
  assert.equal(out[0].kind, 'access');
});

test('a prior id of ANOTHER machine (A->C with alias A->B) is a real pair and renders a card', async () => {
  const store = aliasStore();
  await seedAlias(store, A, B);
  const out = accessAsks({ listPending: () => [relayRow(A, C)], machine: 'hub', machineName: 'Hub' });
  assert.equal(out.length, 1, 'C canonicalizes to itself, not to A/B');
});

test('a NON-relay row is never affected by the pair check', async () => {
  const store = aliasStore();
  await seedAlias(store, A, B);
  const plain = {
    id: 'p-plain', machineId: B, machineName: 'Box B', tier: 'exec',
    callerSessionId: 'cs', op: 'exec', summary: 'run', at: 1700000000000,
  };
  const out = accessAsks({ listPending: () => [plain], machine: 'hub', machineName: 'Hub' });
  assert.equal(out.length, 1, 'a plain machine id is not a pair key');
});

test('relayPairIsSameMachine is exact-or-alias and false for a non-pair value', async () => {
  assert.equal(relayPairIsSameMachine(A), false, 'a plain machine id is not a pair key');
  assert.equal(relayPairIsSameMachine(`${A}->${A}`), true, 'exact self pair');
  assert.equal(relayPairIsSameMachine(`${A}->${B}`), false, 'distinct ids, no proof');
  assert.equal(relayPairIsSameMachine(B), false, 'a plain machine id is not a pair key');
  assert.equal(relayPairIsSameMachine('->' + B), false, 'a half-formed pair is not a pair');
  const store = aliasStore();
  await seedAlias(store, A, B);
  assert.equal(relayPairIsSameMachine(`${A}->${B}`), true, 'A canonicalizes to B');
});
