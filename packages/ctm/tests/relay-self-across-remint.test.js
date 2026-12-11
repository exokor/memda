'use strict';

// @test-inputs: ../lib/hub-bridge-relay-ops.js ../lib/hub-bridge-ops.js ../lib/machine-identity-continuity.js ../lib/machine-labels.js

// A machine must never
// raise a relay/access request to its OWN prior id.
//
// `createRelayOp` step (c) refused a target only when `targetId === callerId`, string-exact. After a
// re-mint (a box re-keyed; the old id still sat in hub-bridge-trust.json and
// the laptop's roster) a caller under its OLD id could name a machine that is really ITSELF under the NEW
// id, and the request became a self-access card. Step (c) is ALIAS-AWARE: a target that names
// the caller under a PROVEN prior id (this machine's own durable alias graph) is refused with
// `relay_target_is_caller` before any pending ask is raised.
//
// No signed lineage rides the relay request — the relay envelope (lib/hub-bridge-relay-ops.js step (f))
// and `callCtx` carry only the caller's instance id and session id, and lib/api/hub-bridge.js#handleRelay
// reads `actor.machineInstanceId` off the hub-attested body with no lineage field — so the local alias
// graph is the ONLY evidence. It is used ONLY to refuse, never to admit.
//
//   Caller B with lineage [A] relaying to A -> relay_target_is_caller, no pending ask.
//
// Tier: unit. Injected transport, registry and access decision — no socket, no registry, no trust file.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const hubBridgeOps = require('../lib/hub-bridge-ops');
const continuity = require('../lib/machine-identity-continuity');

const CALLER_OLD = 'box-caller-OLD';
const CALLER_NEW = 'box-caller-NEW';
const OTHER_OLD = 'box-other-OLD';
const OTHER_NEW = 'box-other-NEW';
const HUB_ID = 'hub-self';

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

async function seedAlias(store, priorId, successorId, proof = 'self', at = store.aliases.length + 1) {
  store.aliases.push({ priorId, successorId, provenAt: at });
  await continuity.recordAlias({ priorId, successorId, proof, at, db: store.db });
}

/** The relay op's injected world: a recording forward, a recording access decision, a fixed roster. */
function relayDeps(rows, overrides = {}) {
  const forwardCalls = [];
  const decideCalls = [];
  const forward = async (request) => {
    forwardCalls.push(request);
    return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ran: 'on-target' } }) };
  };
  forward.calls = forwardCalls;
  const decideRelay = (input) => { decideCalls.push(input); return { allow: true, via: 'trust' }; };
  decideRelay.calls = decideCalls;
  return {
    machineRows: () => rows,
    selfInstanceId: () => HUB_ID,
    selfDisplayName: () => 'Hub Self',
    forward,
    runLocalOp: async () => ({ ok: true, result: { ran: 'locally' } }),
    access: { decideRelay, relayTrust: () => 'ask' },
    ...overrides,
  };
}

beforeEach(() => {
  continuity._resetForTests();
});

test('a caller under its PRIOR id relaying to its CURRENT id is relay_target_is_caller, and no ask is raised', async () => {
  const rows = [
    { instanceId: CALLER_NEW, displayName: 'Caller Box', enabled: true },
    { instanceId: HUB_ID, displayName: 'Hub Self', enabled: true },
  ];
  const store = aliasStore();
  await seedAlias(store, CALLER_OLD, CALLER_NEW);
  const deps = relayDeps(rows);
  const op = hubBridgeOps.createRelayOp('exec', 'exec', deps);

  await assert.rejects(
    () => op.run({ target: CALLER_NEW, args: { command: 'hostname' } }, { machineInstanceId: CALLER_OLD, callerSessionId: 's1' }),
    (error) => {
      assert.equal(error.code, 'relay_target_is_caller');
      return true;
    },
  );
  assert.equal(deps.forward.calls.length, 0, 'the self relay is never forwarded');
  assert.equal(deps.access.decideRelay.calls.length, 0, 'no pending ask is raised for a self relay');
});

test('the symmetric direction (caller CURRENT, target a stale PRIOR-id roster row) is refused too', async () => {
  const rows = [
    { instanceId: CALLER_OLD, displayName: 'Caller Box (retired row)', enabled: true },
    { instanceId: HUB_ID, displayName: 'Hub Self', enabled: true },
  ];
  const store = aliasStore();
  await seedAlias(store, CALLER_OLD, CALLER_NEW);
  const deps = relayDeps(rows);
  const op = hubBridgeOps.createRelayOp('exec', 'exec', deps);

  await assert.rejects(
    () => op.run({ target: CALLER_OLD, args: {} }, { machineInstanceId: CALLER_NEW, callerSessionId: 's1' }),
    (error) => error.code === 'relay_target_is_caller',
  );
  assert.equal(deps.forward.calls.length, 0);
  assert.equal(deps.access.decideRelay.calls.length, 0);
});

test('the alias is the ONLY widening — with no proof the same ids are two machines and the relay forwards', async () => {
  const rows = [
    { instanceId: CALLER_NEW, displayName: 'Caller Box', enabled: true },
    { instanceId: HUB_ID, displayName: 'Hub Self', enabled: true },
  ];
  continuity._resetForTests(); // no alias recorded
  const deps = relayDeps(rows);
  const op = hubBridgeOps.createRelayOp('exec', 'exec', deps);

  const result = await op.run({ target: CALLER_NEW, args: { command: 'hostname' } }, { machineInstanceId: CALLER_OLD, callerSessionId: 's1' });
  assert.deepEqual(result, { ran: 'on-target' });
  assert.equal(deps.forward.calls.length, 1, 'an unproven id difference is not a self relay');
});

test('a PRIOR id of ANOTHER machine is another machine — still forwarded', async () => {
  const rows = [
    { instanceId: OTHER_NEW, displayName: 'Other Box', enabled: true },
    { instanceId: HUB_ID, displayName: 'Hub Self', enabled: true },
  ];
  const store = aliasStore();
  await seedAlias(store, OTHER_OLD, OTHER_NEW, 'probe');
  await seedAlias(store, CALLER_OLD, CALLER_NEW);
  const deps = relayDeps(rows);
  const op = hubBridgeOps.createRelayOp('exec', 'exec', deps);

  const result = await op.run({ target: OTHER_NEW, args: {} }, { machineInstanceId: CALLER_OLD, callerSessionId: 's1' });
  assert.deepEqual(result, { ran: 'on-target' });
  assert.equal(deps.forward.calls.length, 1);
});

test('the EXACT-equality refusal is unchanged (target === caller)', async () => {
  const rows = [
    { instanceId: CALLER_NEW, displayName: 'Caller Box', enabled: true },
    { instanceId: HUB_ID, displayName: 'Hub Self', enabled: true },
  ];
  const deps = relayDeps(rows);
  const op = hubBridgeOps.createRelayOp('exec', 'exec', deps);
  await assert.rejects(
    () => op.run({ target: CALLER_NEW, args: {} }, { machineInstanceId: CALLER_NEW, callerSessionId: 's1' }),
    (error) => error.code === 'relay_target_is_caller',
  );
  assert.equal(deps.forward.calls.length, 0);
});
