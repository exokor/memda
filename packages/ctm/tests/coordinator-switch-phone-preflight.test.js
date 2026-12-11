'use strict';

// @test-inputs: ../lib/api/coordinator-switch.js ../lib/phone-url-readiness.js ../lib/coordinator-switch.js

// The switch / takeover PREFLIGHT that refuses to move the coordinator onto a machine that
// cannot hold the phone URL.
//
// WHY. a hand failover moves the coordinator and the new one's follow tick claims the phone name
// but ONLY if that machine is enrolled in the relay. A machine that is NOT leaves the phone name
// silently on the dead box: the switch reports done and nothing warned before the fence. So the API
// reads the TARGET's readiness fact (its `switchFacts` payload, `phoneOriginReadiness`) BEFORE the
// fence/assignment write and refuses with `phone_url_will_not_follow` unless the owner acknowledged.
//
// THIS IS A UNIT TEST. Every verdict comes through the REAL route handlers
// (`lib/api/coordinator-switch.js#handlePreflight` / `#handleStart`) over INJECTED seams — no SQLite,
// no port, no child process, no real timer (the only wait, the takeover probe gap, is an injected
// no-op `sleep`). The store WRITE is SPYED, because "no `switchStart` on refusal" is the fact under
// test.

const test = require('node:test');
const assert = require('node:assert/strict');

const api = require('../lib/api/coordinator-switch');

const AT = 1_700_000_000_000;
const SELF = 'box-self';
const OLD = 'box-old';
const TARGET = 'box-new';
const ISO = new Date(AT).toISOString();

const READY = { ready: true, reason: null, checkedAt: ISO };
const NOT_ENROLLED = { ready: false, reason: 'relay_not_enrolled', checkedAt: ISO };

/** A bare res capturing `{status, body}` from `_send`. */
function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(text) { this.body = JSON.parse(text); return this; },
  };
}

/**
 * One API over injected seams. `targetReadiness` is what the TARGET publishes as
 * `phoneOriginReadiness` (pass `undefined` for an older build that publishes none). `oldReachable`
 * decides whether the outgoing primary answers — `false` is what makes a TAKEOVER legal.
 */
function makeApi({ targetReadiness, oldReachable = true } = {}) {
  const calls = [];
  api._resetForTests();
  api.configure({
    flagEnabled: () => true,
    ownerPrincipal: () => ({ kind: 'owner' }),
    readJsonSafe: async (req) => ({ ok: true, body: (req && req._body) || {} }),
    now: () => AT,
    sleep: async () => {}, // the 30 s takeover probe gap is a clock, never a real wait
    selfInstanceId: () => SELF,
    population: {
      currentPopulationConfiguration: () => ({ configured: true, revision: 1, assignment: { poolId: 'pool-1', coordinatorIds: [OLD] } }),
      activePoolId: () => 'pool-1',
    },
    hubRole: {
      selfInstanceId: () => SELF,
      currentMachineResponsibilities: () => ({}),
      switchStoreCall: async (op, args) => {
        calls.push({ op, args });
        if (op === 'switchRead') return { ok: true, rows: [] };
        return { ok: true, replayed: false, row: { switchId: 'sw-1', role: 'orchestrator', phase: 'planning' } };
      },
    },
    statfs: () => ({ bavail: 1_000_000, bsize: 4096 }),
    forwardOwnerRoute: async (instanceId, routeName) => {
      if (instanceId === TARGET) {
        if (routeName === 'switchFacts') {
          const facts = { knownMachineIds: [OLD], role: { enabled: false, state: 'box' } };
          if (targetReadiness !== undefined) facts.phoneOriginReadiness = targetReadiness;
          return { ok: true, payload: facts };
        }
        return { ok: true, payload: { freeBytes: 1e12, dataBytes: 1e9 } };
      }
      if (instanceId === OLD && oldReachable) {
        if (routeName === 'switchFacts') return { ok: true, payload: { role: { enabled: true, state: 'ready' }, knownMachineIds: [] } };
        return { ok: true, payload: { freeBytes: 1e12, dataBytes: 1e9 } };
      }
      return { ok: false, code: 'machine_unreachable' };
    },
  });
  return {
    calls,
    starts: () => calls.filter((call) => call.op === 'switchStart'),
    readRows: (op) => calls.filter((call) => call.op === op),
  };
}

const ownerReq = (body) => ({ _body: body, ctmAuth: { kind: 'owner' } });

async function preflight(body) {
  const res = fakeRes();
  await api.handlePreflight(ownerReq(body), res);
  return res;
}
async function start(body) {
  const res = fakeRes();
  await api.handleStart(ownerReq(body), res);
  return res;
}

/* ------------------------------------------------------------------------------------------------
 * A switch to a NOT-READY target is refused BEFORE the fence/assignment write
 * ---------------------------------------------------------------------------------------------- */

test('a switch to a not-enrolled target is refused with phone_url_will_not_follow, and writes NOTHING', async () => {
  const world = makeApi({ targetReadiness: NOT_ENROLLED, oldReachable: true });
  const pf = await preflight({ targetInstanceId: TARGET });
  assert.equal(pf.status, 200, JSON.stringify(pf.body));
  assert.equal(pf.body.blocking, false, 'the readiness warning is NOT a blocking fact row — it is the ack gate');
  assert.deepEqual(pf.body.phoneUrl, { ok: false, reason: 'relay_not_enrolled', needsAck: true },
    'the preflight carries the decision so the dialog can warn');

  const res = await start({ preflightId: pf.body.preflightId, requestId: 'req-1', kind: 'switch' });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'phone_url_will_not_follow');
  assert.equal(res.body.reason, 'relay_not_enrolled', 'the reason the dialog renders');
  // The fence / assignment write never happened: no `switchStart` reached the store.
  assert.deepEqual(world.starts(), [], 'NO fence row is written on a refused switch');
});

test('each not-ready reason is carried through verbatim', async () => {
  for (const reason of ['relay_disabled', 'tunnel_not_connected']) {
    const world = makeApi({ targetReadiness: { ready: false, reason, checkedAt: ISO } });
    const pf = await preflight({ targetInstanceId: TARGET });
    const res = await start({ preflightId: pf.body.preflightId, requestId: 'req-' + reason });
    assert.equal(res.body.code, 'phone_url_will_not_follow', reason);
    assert.equal(res.body.reason, reason);
    assert.deepEqual(world.starts(), [], 'still nothing written: ' + reason);
  }
});

test('a target that publishes NO readiness (an older build) is unknown — refused, never assumed ready', async () => {
  const world = makeApi({ targetReadiness: undefined });
  const pf = await preflight({ targetInstanceId: TARGET });
  assert.deepEqual(pf.body.phoneUrl, { ok: false, reason: 'unknown', needsAck: true });
  const res = await start({ preflightId: pf.body.preflightId, requestId: 'req-2' });
  assert.equal(res.body.code, 'phone_url_will_not_follow');
  assert.equal(res.body.reason, 'unknown');
  assert.deepEqual(world.starts(), []);
});

test('acknowledgePhoneUrl:true lets the refused switch proceed (the fence row IS written)', async () => {
  const world = makeApi({ targetReadiness: NOT_ENROLLED });
  const pf = await preflight({ targetInstanceId: TARGET });
  const res = await start({ preflightId: pf.body.preflightId, requestId: 'req-3', acknowledgePhoneUrl: true });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(world.starts().length, 1, 'the owner acknowledged ⇒ the switch starts');
  assert.equal(world.starts()[0].args.targetId, TARGET);
});

test('a bare `acknowledgePhoneUrl` that is not exactly true does not count', async () => {
  for (const value of [false, 1, 'true', null]) {
    const world = makeApi({ targetReadiness: NOT_ENROLLED });
    const pf = await preflight({ targetInstanceId: TARGET });
    const res = await start({ preflightId: pf.body.preflightId, requestId: 'req-x', acknowledgePhoneUrl: value });
    assert.equal(res.body.code, 'phone_url_will_not_follow', 'value ' + JSON.stringify(value));
    assert.deepEqual(world.starts(), []);
  }
});

/* ------------------------------------------------------------------------------------------------
 * A READY target passes with no acknowledgement
 * ---------------------------------------------------------------------------------------------- */

test('a switch to a READY target passes with no phone-URL acknowledgement', async () => {
  const world = makeApi({ targetReadiness: READY });
  const pf = await preflight({ targetInstanceId: TARGET });
  assert.deepEqual(pf.body.phoneUrl, { ok: true, reason: null, needsAck: false });
  const res = await start({ preflightId: pf.body.preflightId, requestId: 'req-4' });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(world.starts().length, 1, 'a ready target needs no ack');
});

/* ------------------------------------------------------------------------------------------------
 * The takeover keeps requiring acknowledgeLoss exactly as before
 * ---------------------------------------------------------------------------------------------- */

test('a takeover to a READY target still needs acknowledgeLoss first, and no phone-URL ack', async () => {
  const world = makeApi({ targetReadiness: READY, oldReachable: false });
  const pf = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.equal(pf.status, 200, JSON.stringify(pf.body));
  assert.equal(pf.body.kind, 'takeover');
  assert.equal(pf.body.blocking, false, 'the old primary is unreachable — a takeover is legal');
  assert.deepEqual(pf.body.phoneUrl, { ok: true, reason: null, needsAck: false });

  const refused = await start({ preflightId: pf.body.preflightId, requestId: 'req-5', kind: 'takeover' });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'takeover_ack_required', 'unchanged: the loss ack gate is still there');
  assert.deepEqual(world.starts(), [], 'no write without the loss ack');

  const ok = await start({ preflightId: pf.body.preflightId, requestId: 'req-5', kind: 'takeover', acknowledgeLoss: true });
  assert.equal(ok.status, 202, JSON.stringify(ok.body));
  assert.equal(world.starts().length, 1, 'with the loss ack, a ready target starts with no phone-URL ack');
});

test('a takeover to a NOT-READY target needs BOTH acks (loss first, then the phone-URL gate)', async () => {
  const world = makeApi({ targetReadiness: NOT_ENROLLED, oldReachable: false });
  const pf = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.deepEqual(pf.body.phoneUrl, { ok: false, reason: 'relay_not_enrolled', needsAck: true });

  // Loss acknowledged but the phone-URL gate not ⇒ refused, nothing written.
  const refused = await start({ preflightId: pf.body.preflightId, requestId: 'req-6', kind: 'takeover', acknowledgeLoss: true });
  assert.equal(refused.body.code, 'phone_url_will_not_follow');
  assert.equal(refused.body.reason, 'relay_not_enrolled');
  assert.deepEqual(world.starts(), []);

  // Both acknowledged ⇒ it proceeds.
  const ok = await start({ preflightId: pf.body.preflightId, requestId: 'req-6b', kind: 'takeover', acknowledgeLoss: true, acknowledgePhoneUrl: true });
  assert.equal(ok.status, 202, JSON.stringify(ok.body));
  assert.equal(world.starts().length, 1);
});

/* ------------------------------------------------------------------------------------------------
 * the guard order: a stale / blocked preflight still wins over the phone-URL gate
 * ---------------------------------------------------------------------------------------------- */

test('a stale preflight token is refused before the phone-URL gate (the order is unchanged)', async () => {
  const world = makeApi({ targetReadiness: NOT_ENROLLED });
  const res = await start({ preflightId: 'never-issued', requestId: 'req-7' });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'preflight_stale');
  assert.deepEqual(world.starts(), []);
});
