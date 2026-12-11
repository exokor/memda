'use strict';

// The `memda_owner_ask_status` tool surfaces CTM's `ownerActiveOn`: where the OWNER is right now, so an
// agent speaks on the hub the owner actually uses. Its `next` sentence names that surface when
// presence is fresh, and says "owner surface unknown" when presence names none.
//
// Pure unit: the CTM client is a stub — no brain, no port, no timer, no wall clock.

const test = require('node:test');
const assert = require('node:assert/strict');

const statusTool = require('../lib/owner-ask-status-tool');

function fakeClient(body) {
  return { ownerAskStatus: async () => body };
}

/** One `/api/owner-asks/status` 200 body, with no `ownerActiveOn` unless a case adds one. */
function statusBody(extra = {}) {
  return {
    ok: true,
    ask: {
      shortRef: 'a1b2c3d4', kind: 'access', title: 'Fix login', machine: 'inst-B', machineName: 'box-a',
      raisedAt: 1_700_000_000_000, state: 'pending', seen: [], outcome: null,
    },
    hubsConnected: 2,
    ...extra,
  };
}

test('the output schema declares ownerActiveOn (object or null) and keeps the required set', () => {
  const schema = statusTool.OUTPUT_SCHEMAS.memda_owner_ask_status;
  assert.ok(schema.properties.ownerActiveOn, 'ownerActiveOn is declared');
  assert.deepEqual(schema.properties.ownerActiveOn.type, ['object', 'null']);
  assert.deepEqual(schema.properties.ownerActiveOn.properties.lastOwnerInputAt.type, ['number', 'null']);
  assert.deepEqual(schema.required, ['state', 'shortRef', 'title', 'machineName', 'next'],
    'the required set is unchanged (the field is additive)');
});

test('a fresh active surface rides the output and the next sentence names it', async () => {
  const out = await statusTool.executeOwnerAskStatus(fakeClient(statusBody({
    ownerActiveOn: { machine: 'hub-b2', machineName: 'Hub B', kind: 'web', lastOwnerInputAt: 1_700_000_000_000 },
  })), { ref: 'a1b2c3d4' }, { now: () => 1_700_000_000_000 });
  assert.deepEqual(out.ownerActiveOn, {
    machine: 'hub-b2', machineName: 'Hub B', kind: 'web', lastOwnerInputAt: 1_700_000_000_000,
  });
  assert.match(out.next, /The owner is active on Hub B \(web\)\./);
});

test('a null presence makes the next sentence say "owner surface unknown"', async () => {
  const out = await statusTool.executeOwnerAskStatus(
    fakeClient(statusBody({ ownerActiveOn: null })), { ref: 'a1b2c3d4' }, { now: () => 0 },
  );
  assert.equal(out.ownerActiveOn, null);
  assert.match(out.next, /owner surface unknown/i);
});

test('an unreachable machine is ownerActiveOn null with "owner surface unknown"', async () => {
  const err = Object.assign(new Error('machine_unreachable'), {
    code: 'machine_unreachable',
    body: {
      ok: false, error: 'machine_unreachable',
      lastKnown: { stale: true, ask: { shortRef: 'a1b2c3d4', title: 'the ask', machine: 'inst-B', machineName: 'box-a', state: 'pending' } },
    },
  });
  const out = await statusTool.executeOwnerAskStatus(
    { ownerAskStatus: async () => { throw err; } }, { ref: 'a1b2c3d4', machine: 'inst-B' }, { now: () => 0 },
  );
  assert.equal(out.state, 'unreachable');
  assert.equal(out.ownerActiveOn, null);
  assert.match(out.next, /owner surface unknown/i);
});

test('a CTM body with no ownerActiveOn key gains no clause', async () => {
  const out = await statusTool.executeOwnerAskStatus(fakeClient(statusBody()), { ref: 'a1b2c3d4' }, { now: () => 0 });
  assert.equal(out.ownerActiveOn, null, 'the field exists, as null');
  assert.equal(out.next,
    'Open and not yet seen on any surface — tell the owner: "Fix login" (#a1b2c3d4) on box-a.');
});
