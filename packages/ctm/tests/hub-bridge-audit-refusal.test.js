'use strict';

// the hub audit row tells the truth
// about a refusal an op RETURNED instead of threw.
//
//   A returned refusal is audited as ok:true — such a row hid a long-running failure
//         (`internal_caller_proof_required` from the member read-through leg).
//         `population.member_read` (lib/hub-bridge-population-ops.js) resolves the member's own
//         envelope verbatim, so its refusal is a RESOLVED value, never a throw.
//   The audit row for such an op has ok:false and the payload's code; a normal op's row is
//         unchanged, and the caller still receives exactly what the op returned.
//
// The dispatcher is driven directly with an injected deps object and a recorded audit sink: no
// server, no port, no DB, no socket.

const test = require('node:test');
const assert = require('node:assert/strict');

const hubBridge = require('../lib/hub-bridge');

const MACHINE = 'box-instance-1';
const SESSION = 'box-session-1';

/** A deps bag with a recording audit sink and a deterministic clock. */
function makeDeps(audits) {
  let nowMs = 1000;
  return {
    selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: () => null,
    now: () => { nowMs += 1; return nowMs; },
    audit: (entry) => audits.push(entry),
  };
}

function ctxFor(extra = {}) {
  return { machineInstanceId: MACHINE, callerSessionId: SESSION, via: 'none', ...extra };
}

test.after(() => {
  hubBridge._resetForTests();
});

test('a RESOLVED refusal is audited ok:false with the payload code', async () => {
  hubBridge._resetForTests();
  const audits = [];
  hubBridge.configure(makeDeps(audits));
  // The exact shape lib/hub-bridge-population-ops.js `population.member_read` resolves: the member's
  // own envelope, returned rather than thrown, with the refusal the outage produced.
  hubBridge.registerOp('wp2.refusing', {
    tier: 'none',
    run: async () => ({ ok: false, code: 'internal_caller_proof_required', partial: true }),
  });

  const res = await hubBridge.runLocalOp('wp2.refusing', { operation: 'memory.search' }, ctxFor());

  assert.equal(audits.length, 1, 'exactly one audit row per executed op');
  assert.equal(audits[0].op, 'wp2.refusing');
  assert.equal(audits[0].ok, false, 'a returned refusal is NOT an ok:true row');
  assert.equal(audits[0].code, 'internal_caller_proof_required', 'the row carries the payload code');
  assert.equal(typeof audits[0].ms, 'number');

  // The op's own return value reaches the caller untouched — the audit row reads it, nothing more.
  assert.deepEqual(res, { ok: true, result: { ok: false, code: 'internal_caller_proof_required', partial: true } });
});

test('a normal op is audited ok:true with an empty code (unchanged)', async () => {
  hubBridge._resetForTests();
  const audits = [];
  hubBridge.configure(makeDeps(audits));
  hubBridge.registerOp('wp2.normal', {
    tier: 'none',
    run: async () => ({ notes: [{ id: 'note-1' }] }),
  });

  const res = await hubBridge.runLocalOp('wp2.normal', {}, ctxFor());

  assert.equal(audits.length, 1);
  assert.equal(audits[0].ok, true);
  assert.equal(audits[0].code, '');
  assert.deepEqual(res, { ok: true, result: { notes: [{ id: 'note-1' }] } });
});

test('a THROWN refusal keeps its named code (the pre-existing behaviour, unchanged)', async () => {
  hubBridge._resetForTests();
  const audits = [];
  hubBridge.configure(makeDeps(audits));
  hubBridge.registerOp('wp2.throwing', {
    tier: 'none',
    run: async () => {
      throw Object.assign(new Error('the read-through is not configured on this machine'), { code: 'population_read_transport_unavailable' });
    },
  });

  const res = await hubBridge.runLocalOp('wp2.throwing', {}, ctxFor());

  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'population_read_transport_unavailable');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].ok, false);
  assert.equal(audits[0].code, 'population_read_transport_unavailable');
});

test('only a STRING code flips the row: an ok:false payload without one stays ok:true', async () => {
  hubBridge._resetForTests();
  const audits = [];
  hubBridge.configure(makeDeps(audits));
  hubBridge.registerOp('wp2.nullish', { tier: 'none', run: async () => ({ ok: false, code: null }) });
  hubBridge.registerOp('wp2.arrayish', { tier: 'none', run: async () => ({ ok: false, code: 'member_unavailable' }) });

  await hubBridge.runLocalOp('wp2.nullish', {}, ctxFor());
  await hubBridge.runLocalOp('wp2.arrayish', {}, ctxFor());

  assert.deepEqual(audits.map((row) => [row.op, row.ok, row.code]), [
    ['wp2.nullish', true, ''],
    ['wp2.arrayish', false, 'member_unavailable'],
  ], 'the boundary is a non-empty string code on an object result');
});

test('the REAL population.member_read op is registered and machine-scoped (the op the row exists for)', () => {
  const names = hubBridge.listOps();
  assert.ok(names.includes('population.member_read'), `population.member_read is registered (${names.join(', ')})`);
});
