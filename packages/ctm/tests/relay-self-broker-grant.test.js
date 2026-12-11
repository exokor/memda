'use strict';

// =============================================================================================
// The relay access-card wording defect: a relay THIS machine brokers for
// ITSELF must not raise its own pair-keyed ask.
//
// The LOCAL-ORIGIN lane (lib/hub-bridge-box.js ~:1290) runs `relay.<op>` with
// `machineInstanceId = self`, so the broker and the caller are the SAME machine there. The pair
// gate keyed `relayKey(self, target)` then raises a SECOND ask for a grant the owner already holds
// under the ACTOR key — even though the refusal copy promises "one Allow covers this session on
// every route for 1 h". The target already re-runs its OWN gate under the ACTOR key
// (lib/api/hub-bridge.js handleRelay), so the broker's pair gate is the machine gating itself.
//
//   1  self-broker, pair trust `ask`, no pair grant -> forwards ONCE, ZERO pending rows on the broker.
//   2  self-broker, the TARGET answers hub_grant_required with its card fields -> the caller's error
//      carries that code and those fields (`shortRef` / `askTitle` / `pendingId` / `tier`).
//   3  self-broker with pair trust `never` -> hub_bridge_denied, no forward, no pending row.
//   4  NON-self broker (caller !== self) with trust `ask` -> today's pair ask, unchanged.
//
// Hermetic: the access module runs against a temp data dir (no server, no port) and every transport
// is injected. Nothing below opens a socket, a registry, or the live trust file. Machine names are
// made up (box-alpha / hub-one) — never a real pool machine.
// =============================================================================================

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
const { createRelayOp } = require('../lib/hub-bridge-ops');

const SELF_ID = 'ctm-box-alpha';
const TARGET_ID = 'ctm-hub-one-3456';
const TARGET_NAME = 'hub-one';
const OTHER_ID = 'ctm-box-beta';
const CALLER_SESSION = 'caller-session-1';
// The local-origin lane calls with THIS machine's own id as the caller.
const SELF_CALL = { machineInstanceId: SELF_ID, callerSessionId: CALLER_SESSION };
// The roster is the PEER list, so it excludes this machine — exactly as the hub publishes it.
const PEER_ROWS = [
  { instanceId: TARGET_ID, displayName: TARGET_NAME, enabled: true },
  { instanceId: OTHER_ID, displayName: 'box-beta', enabled: true },
];

let root = '';

/** The relay op's injected deps: a recording forward, a self-naming identity, a fixed peer roster. */
function relayDeps(overrides = {}) {
  const forwardCalls = [];
  const forward = async (request) => {
    forwardCalls.push(request);
    return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ran: 'on-target' } }) };
  };
  forward.calls = forwardCalls;
  return {
    machineRows: () => PEER_ROWS,
    selfInstanceId: () => SELF_ID,
    selfDisplayName: () => 'box-alpha',
    forward,
    // The self-broker lane must NEVER run the op locally — this seam is the sentinel for that.
    runLocalOp: async () => { throw new Error('the self-broker lane must not run the op locally'); },
    access,
    ...overrides,
  };
}

/** Write the trust file the relay decision reads (mode 0600, temp dir). */
function setTrust(machines, def = 'ask') {
  return access.writeTrust({ default: def, machines });
}

test.before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relay-self-broker-'));
});

test.after(() => {
  access._resetForTests();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  fs.rmSync(path.join(root, access.TRUST_FILE), { force: true });
  access._resetForTests();
  access.configure({ dataDir: root, now: () => 1_700_000_000_000, randomUUID: () => `pending-${Math.random()}` });
});

test('self-broker (1): caller === self with pair trust `ask` forwards once and raises NO pair ask', async () => {
  // A mixed pool: the pair derives `ask` (the file default) and NO grant exists for relayKey(self,target).
  await setTrust({ [SELF_ID]: 'ask', [TARGET_ID]: 'ask' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  const result = await op.run({ target: TARGET_NAME, args: { command: 'hostname' } }, SELF_CALL);
  assert.deepEqual(result, { ran: 'on-target' }, 'the forwarded result is returned unchanged');
  assert.equal(deps.forward.calls.length, 1, 'exactly one forward');
  assert.equal(deps.forward.calls[0].machine.instanceId, TARGET_ID, 'forwarded to the resolved target');
  // The forward carries the ACTOR (this machine) so the target gates under the actor key.
  assert.deepEqual(JSON.parse(deps.forward.calls[0].body).actor, {
    machineInstanceId: SELF_ID,
    machineName: 'box-alpha',
    callerSessionId: CALLER_SESSION,
  });
  assert.deepEqual(access.listPending(), [], 'the self-broker lane raises no pair-keyed ask on the broker');
});

test('self-broker (2): the TARGET’s hub_grant_required reaches the caller with its card fields', async () => {
  await setTrust({ [SELF_ID]: 'ask', [TARGET_ID]: 'ask' });
  const targetRefusal = {
    code: 'hub_grant_required',
    message: 'exec is not granted for box-alpha on hub-one',
    tier: 'exec',
    pendingId: 'pending-abc',
    shortRef: 'deadbeef',
    askTitle: 'box-alpha → hub-one exec',
    askExpiresAt: 1_700_086_400_000,
  };
  const deps = relayDeps({
    forward: async () => ({ ok: true, status: 200, text: JSON.stringify({ ok: false, error: targetRefusal }) }),
  });
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: TARGET_NAME, args: { command: 'hostname' } }, SELF_CALL), (error) => {
    assert.equal(error.code, 'hub_grant_required', 'the target’s own code rides out');
    assert.equal(error.shortRef, 'deadbeef', 'the target’s card ref reaches the caller');
    assert.equal(error.askTitle, 'box-alpha → hub-one exec', 'the target’s card title reaches the caller');
    assert.equal(error.pendingId, 'pending-abc');
    assert.equal(error.tier, 'exec');
    assert.equal(error.askExpiresAt, 1_700_086_400_000);
    assert.deepEqual(error.targetRefusal, targetRefusal, 'and the whole refusal object is still attached');
    return true;
  });
  assert.deepEqual(access.listPending(), [], 'the target holds the ask, not the broker');
});

test('self-broker (3): a `never` on the pair is still refused hub_bridge_denied, with no forward', async () => {
  await setTrust({ [TARGET_ID]: 'never' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: TARGET_NAME, args: { command: 'hostname' } }, SELF_CALL), (error) => {
    assert.equal(error.code, 'hub_bridge_denied');
    assert.equal(error.tier, 'exec');
    return true;
  });
  assert.equal(deps.forward.calls.length, 0, 'a denied pair never reaches the wire');
  assert.deepEqual(access.listPending(), [], 'a `never` raises no ask');
});

test('non-self broker (4): caller !== self with trust `ask` keeps today’s pair ask', async () => {
  await setTrust({ [OTHER_ID]: 'ask', [TARGET_ID]: 'ask' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(
    () => op.run({ target: TARGET_NAME, args: { command: 'hostname' } }, { machineInstanceId: OTHER_ID, callerSessionId: CALLER_SESSION }),
    (error) => {
      assert.equal(error.code, 'hub_grant_required', 'a hub brokering box A -> box B still asks');
      assert.ok(error.pendingId, 'the pair ask was raised on the broker');
      return true;
    },
  );
  assert.equal(deps.forward.calls.length, 0, 'the pair gate runs before any forward');
  const pending = access.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].machineId, `${OTHER_ID}->${TARGET_ID}`, 'the ask is keyed by the PAIR');
});
