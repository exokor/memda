'use strict';

// @test-inputs: ../lib/phone-access.js ../lib/phone-access-peer.js ../lib/phone-access-read-budget.js

// The PLAN READ BUDGET. Before it, a plan joined its members' signed reads with `Promise.all`, so ONE
// dead member cost every poll `PEER_READ_DEADLINE_MS` (8 s) + `DEADLINE_GRACE_MS` (2 s). Now each
// pulled member is raced against `PLAN_READ_BUDGET_MS` (1.5 s); the read
// itself is NOT cancelled — it keeps running to its own 8 s deadline, and its answer becomes the next
// plan's last-good rows (RFC 5861 stale-while-revalidate / stale-if-error).
//
//   - a member whose read NEVER settles cannot hold the plan: it answers stale/read_deadline
//     (never `no_admin_channel`), the other members are intact, and the anchor is still chosen.
//   - reads are single-flight per instanceId ACROSS plans: a second plan JOINS the first plan's
//     in-flight read — one `peerCall`, not two — and a settled read releases the entry again.
//   - a read that finishes AFTER the budget is remembered as last-good, so the next plan is ok
//     again; a read that settles with a FAILURE keeps `unreachable` + its REAL code and STILL
//     shows the last-good rows with `asOf` (stale-if-error).
//   - a last-good row whose `expiresAt` has passed is not returned.
//   - the decide leg is untouched: `PEER_DECIDE_DEADLINE_MS` is still 8000, and a peer approve
//     still reaches `phone_access.decide` with that deadline.
//
// Timing: the never-settles and single-flight tests run on the REAL clock on purpose — the subject is
// the real 1.5 s budget racing a read that never settles. The verdict is CAUSAL, not a number: the plan
// resolves while its read is still pending, so it cannot have waited for the read at all
// (tools/test-timing-lint.js TM-2 bans a wall-clock bound in either direction; the budget-constant
// assertion in the never-settles test is the counted-on statement). The measured wall time is emitted as a diagnostic on every run, so a regression to the
// old 10 s join is visible in the receipt even though no assertion bounds it.
//
// Hermetic: no listen(), no port, no real network, no real hostname (example.sh). The peer lane is a
// fake `peerCall`; the loopback lane is a fake `httpRequest`. Nothing here touches a live service.

const test = require('node:test');
const assert = require('node:assert/strict');

const phoneAccess = require('../lib/phone-access');
const peer = require('../lib/phone-access-peer');
const readBudget = require('../lib/phone-access-read-budget');
const { waitFor } = require('../../../tools/wait-for');

const SELF = Object.freeze({ instanceId: 'ctm-hub-a', displayName: 'Hub' });
const PEER_ID = 'ctm-box-a';
const OTHER_PEER_ID = 'ctm-laptop-a';
const RELAY_ORIGIN = 'https://box-a.relay.example.test';
const OTHER_RELAY_ORIGIN = 'https://laptop-a.r.example.sh';
const SELF_PORT = 3456;
const NOW = 1_760_000_000_000;

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

/** A registry row that is NOT loopback-reachable: the peer lane's row (member key + relay origin). */
function peerRow(overrides = {}) {
  return {
    instanceId: PEER_ID,
    displayName: 'Box A',
    enabled: 1,
    transport: 'reach',
    url: 'http://box-a.localhost:3556',
    peer: { memberKey: 'fixture-member-key', relayOrigins: [RELAY_ORIGIN] },
    ...overrides,
  };
}

/** The op lane's REAL pending row — `pendingFromRequests`'s OUTPUT, camelCase, keyed `requestId`. */
function pendingEntry(overrides = {}) {
  return {
    requestId: 'pair_box_a_1',
    code: '123456',
    label: 'Phone',
    createdAt: NOW - 1000,
    expiresAt: NOW + 600_000,
    instanceId: PEER_ID,
    machineName: 'Box A',
    origin: 'https://phone.example.sh',
    deviceHint: 'iPhone',
    isAnchor: false,
    ...overrides,
  };
}

/** One `phone_access.pending` reply — facts AND queue, in one round trip. */
function pendingReply({
  instanceId = PEER_ID, name = 'Box A', publicUrls = [RELAY_ORIGIN], pending = [pendingEntry()],
} = {}) {
  return { ok: true, result: { ok: true, instanceId, name, publicUrls, pairable: true, pending } };
}

/** A read that never settles and never rejects — the "dead member" the budget exists for. */
function neverSettles() {
  return new Promise(() => {});
}

/** A read this test settles by hand, so a "background" read can finish after the plan already answered. */
function controllable() {
  let settle = null;
  const promise = new Promise((resolve) => { settle = resolve; });
  return { promise, settle };
}

/**
 * A CAUSAL barrier with no delay: drain every pending microtask — the store write and the single-flight
 * release a just-settled read queues — before the next assertion. `setImmediate` runs in the check
 * phase, after the microtask queue is empty; it is not a `setTimeout`, so it is not a TM-1 sleep site.
 */
function drainMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * The orchestrator's configured deps: exactly the seams `lib/api/phone-access.js` `_resolve()` supplies,
 * with the peer lane faked. Mirrors tests/phone-access-peer-read.test.js's `fleetDeps`.
 */
function fleetDeps({ machines = [], peerCall = null, logs = [] } = {}) {
  const deps = {
    listMachines: () => ({ machines, hubNetworkSuspect: false }),
    selfIdentity: () => SELF,
    selfPort: () => SELF_PORT,
    publicUrls: () => [],
    coordinatorId: () => '',
    now: () => NOW,
    logger: { warn: (line) => logs.push(String(line)) },
    httpRequest: async (options) => {
      if (options.path === '/api/phone-access/anchor-facts') {
        // This machine is reachable but advertises no public url, so it cannot be the anchor.
        return { status: 200, json: { instanceId: SELF.instanceId, name: SELF.displayName, publicUrls: [], pairable: false } };
      }
      if (options.path === '/api/reach/grants') return { status: 200, json: { ok: true, grants: [], dialer: [] } };
      if (options.path === '/api/auth/pairing-requests') return { status: 200, json: { ok: true, requests: [] } };
      return { status: 404, json: null };
    },
  };
  if (typeof peerCall === 'function') deps.peerCall = peerCall;
  return deps;
}

test.afterEach(() => {
  phoneAccess._resetForTests();
});

// =============================================================================================
// A member that never settles cannot hold the plan
// =============================================================================================

test('a member whose read never settles is stale/read_deadline, and the plan still answers', async (t) => {
  const dialled = [];
  const logs = [];
  phoneAccess.configure(fleetDeps({
    logs,
    machines: [
      peerRow(),
      peerRow({
        instanceId: OTHER_PEER_ID,
        displayName: 'Example Book',
        peer: { memberKey: 'other-member-key', relayOrigins: [OTHER_RELAY_ORIGIN] },
      }),
    ],
    peerCall: async (request) => {
      dialled.push(request);
      if (request.targetRow.instanceId === PEER_ID) return neverSettles();
      return pendingReply({
        instanceId: OTHER_PEER_ID,
        name: 'Example Book',
        publicUrls: [OTHER_RELAY_ORIGIN],
        pending: [pendingEntry({ requestId: 'pair_example_1', instanceId: OTHER_PEER_ID, machineName: 'Example Book' })],
      });
    },
  }));

  // The budget is the number this test is about; assert it without asserting a wall-clock bound.
  assert.equal(phoneAccess.PLAN_READ_BUDGET_MS, 1500, 'the plan budget is 1.5 s');
  assert.equal(readBudget.PLAN_READ_BUDGET_MS, phoneAccess.PLAN_READ_BUDGET_MS, 'one constant, one home');

  const started = Date.now();
  const plan = await phoneAccess.buildPlan();
  const planMs = Date.now() - started;
  // Reported, never asserted: TM-2 bans a wall-clock bound, and the never-settling read below is a
  // STRONGER verdict than any bound — a plan that waited for this read could never resolve at all.
  t.diagnostic(`buildPlan answered in ${planMs} ms with a never-settling peer read (budget ${phoneAccess.PLAN_READ_BUDGET_MS} ms)`);

  const hung = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.ok(hung, 'the dead member is LISTED, never dropped');
  assert.equal(hung.channel, 'peer');
  assert.equal(hung.pairingRead, 'stale');
  assert.equal(hung.pairingReadCode, 'read_deadline');
  assert.notEqual(hung.pairingReadCode, 'no_admin_channel', 'a timed-out read is never "no admin channel"');
  assert.equal(hung.pairingReadSource, undefined, 'nothing was read yet, so there is no last-good to point at');
  assert.equal(hung.asOf, undefined);

  // Nothing is offered for a member we have never read: its row is silent, not fabricated.
  assert.equal(plan.pendingRequests.filter((row) => row.instanceId === PEER_ID).length, 0);

  // "the others intact": the healthy member is read, listed and becomes the anchor.
  const other = plan.machines.find((machine) => machine.instanceId === OTHER_PEER_ID);
  assert.equal(other.pairingRead, 'ok');
  assert.equal(other.pairingReadSource, 'pull', 'a successful read stamps its source');
  assert.equal(plan.anchor.instanceId, OTHER_PEER_ID, 'the dead member is not allowed to become the anchor');
  assert.equal(plan.anchor.channel, 'peer');
  const held = plan.pendingRequests.find((row) => row.instanceId === OTHER_PEER_ID);
  assert.ok(held, "the healthy member's queue is in the plan");
  assert.equal(held.requestId, 'pair_example_1');
  assert.equal(held.isAnchor, true);

  // One read per member; the dead member's read is STILL RUNNING (the budget never cancels it).
  assert.equal(dialled.filter((request) => request.op === 'phone_access.pending').length, 2,
    'one phone_access.pending per member, and the dead one is not re-dialled');
  for (const request of dialled) assert.equal(request.deadlineMs, 8000, 'the read keeps its own 8 s deadline');
  // The stale member was never "read and failed": a budget expiry is not a transport failure to log.
  assert.equal(logs.filter((line) => line.includes(PEER_ID)).length, 0, 'a budget expiry is not a read failure');
});

// =============================================================================================
// Single-flight per instanceId ACROSS plans
// =============================================================================================

test("a second plan joins the first plan's in-flight read — exactly one peerCall", async () => {
  let mode = 'hang';
  const dialled = [];
  const held = [];
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => {
      dialled.push(request);
      if (mode === 'ok') return pendingReply();
      const control = controllable();
      held.push(control);
      return control.promise;
    },
  }));

  const first = phoneAccess.buildPlan();
  // Causal barrier, not a sleep: wait until the first plan has really dialled the member. From here its
  // read is in flight, and the "100 ms apart" second plan is a plan that JOINS it.
  await waitFor(() => dialled.length === 1);
  const second = phoneAccess.buildPlan();
  const [firstPlan, secondPlan] = await Promise.all([first, second]);

  assert.equal(dialled.length, 1, 'single-flight: the second plan JOINED the in-flight read');
  assert.equal(held.length, 1);
  for (const plan of [firstPlan, secondPlan]) {
    const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
    assert.equal(entry.pairingRead, 'stale');
    assert.equal(entry.pairingReadCode, 'read_deadline');
  }

  // The read finally settles ok: the single-flight entry is RELEASED, so a recovered member is not stuck
  // stale — the next plan dials a second, fresh read.
  mode = 'ok';
  held[0].settle(pendingReply());
  await drainMicrotasks();
  const third = await phoneAccess.buildPlan();
  assert.equal(third.machines.find((machine) => machine.instanceId === PEER_ID).pairingRead, 'ok');
  assert.equal(dialled.length, 2, 'a settled read releases the single-flight entry');
});

// =============================================================================================
// Stale-while-revalidate (success) and stale-if-error (failure)
// =============================================================================================

test('a background success becomes last-good; a background failure keeps unreachable + real code + last-good rows', async (t) => {
  let mode = 'ok';
  const dialled = [];
  const held = [];
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => {
      dialled.push(request);
      if (mode === 'ok') return pendingReply();
      if (mode === 'hang') {
        const control = controllable();
        held.push(control);
        return control.promise;
      }
      // mode === 'fail': a settled transport refusal carrying a REAL code.
      return { ok: false, error: { code: 'peer_dial_failed', message: 'the relay refused the dial' } };
    },
  }));

  // (1) a successful read is remembered as last-good and stamped `pull`.
  const good = await phoneAccess.buildPlan();
  const goodEntry = good.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(goodEntry.pairingRead, 'ok');
  assert.equal(goodEntry.pairingReadSource, 'pull');
  assert.deepEqual(good.pendingRequests.map((row) => row.requestId), ['pair_box_a_1']);

  // (2) the next read does not settle inside the budget: the plan answers STALE, from last-good, and the
  //     read keeps running (it is not cancelled).
  mode = 'hang';
  const whileRunning = await phoneAccess.buildPlan();
  const staleEntry = whileRunning.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(staleEntry.pairingRead, 'stale');
  assert.equal(staleEntry.pairingReadCode, 'read_deadline');
  assert.equal(staleEntry.pairingReadSource, 'last_good', 'the source names where the rows came from');
  assert.equal(staleEntry.asOf, NOW, 'the plan says WHEN those rows were read');
  assert.deepEqual(whileRunning.pendingRequests.map((row) => row.requestId), ['pair_box_a_1'],
    'stale-while-revalidate: the last-good request is still offered while the read runs');
  assert.equal(held.length, 1, 'the slow read is still in flight, un-cancelled');
  // A read still RUNNING is slow, not failed — its last-good facts keep it the anchor, so approve()
  // (which resolves the anchor through this same budget) never re-anchors off a slow holder.
  assert.equal(whileRunning.anchor.instanceId, PEER_ID, 'a slow member keeps the anchor from its last-good facts');
  assert.equal(whileRunning.anchor.ready, true);

  // (3) that read finishes SUCCESSFULLY after the budget: last-good is REPLACED, so the next plan reads
  //     the newer answer.
  held[0].settle(pendingReply({ pending: [pendingEntry({ requestId: 'pair_box_a_2' })] }));
  await drainMicrotasks();
  mode = 'hang';
  const afterSuccess = await phoneAccess.buildPlan();
  const refreshed = afterSuccess.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(refreshed.pairingRead, 'stale');
  assert.equal(refreshed.pairingReadSource, 'last_good');
  assert.equal(refreshed.asOf, NOW);
  assert.deepEqual(afterSuccess.pendingRequests.map((row) => row.requestId), ['pair_box_a_2'],
    'the background success REPLACED last-good');
  assert.equal(held.length, 2);

  // That second slow read settles with a FAILURE — it must not erase last-good (stale-if-error).
  held[1].settle({ ok: false, error: { code: 'peer_dial_failed', message: 'the relay refused the dial' } });
  await drainMicrotasks();

  // (4) a plan whose read settles as a FAILURE: `unreachable` + the REAL code, and the last-good rows
  //     still ride along with their `asOf`.
  mode = 'fail';
  const failed = await phoneAccess.buildPlan();
  const failedEntry = failed.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(failedEntry.pairingRead, 'unreachable', "a settled failure keeps today's word");
  assert.equal(failedEntry.pairingReadCode, 'peer_dial_failed', 'and its REAL code, never collapsed');
  assert.equal(failedEntry.pairingReadSource, 'last_good');
  assert.equal(failedEntry.asOf, NOW);
  assert.deepEqual(failed.pendingRequests.map((row) => row.requestId), ['pair_box_a_2'],
    'stale-if-error: the last-good row is still offered after a failure');
  // The failed member is the only membership, so there is no anchor to pick — the plan says so rather
  // than inventing one, and the stale rows are offered anyway (the phone dials the HOLDER directly).
  assert.equal(failed.anchor.ready, false);
  assert.equal(failed.anchor.reason, 'no_anchor');
  t.diagnostic(`${dialled.length} peer reads across 4 plans; last-good survived the failure`);
});

// =============================================================================================
// Expired last-good rows are not returned
// =============================================================================================

test('the last-good store drops a row whose expiresAt has passed', async () => {
  // The store itself, with a pinned clock — the crisp statement of the expiry rule.
  const clock = { now: 1_000 };
  const budget = readBudget.createMemberReadBudget({ now: () => clock.now });
  await budget.read('m1', async () => ({
    ok: true,
    facts: { name: 'M1', publicUrls: ['https://m.example.sh'] },
    pending: [
      { requestId: 'live', expiresAt: 5_000 },
      { requestId: 'dead', expiresAt: 500 },
      { requestId: 'no-expiry', expiresAt: 0 },
    ],
  }));
  assert.deepEqual(budget.lastGood('m1').pending.map((row) => row.requestId), ['live', 'no-expiry'],
    'a row whose expiry is in the past is dropped; no expiry at all is kept');
  assert.equal(budget.lastGood('m1').asOf, 1_000, 'asOf is the clock the read was taken at');
  assert.equal(budget.lastGood('m1').facts.name, 'M1');

  // Moving the clock past the live row drops it too — the filter is the CALLER's clock, not the read's.
  clock.now = 6_000;
  assert.deepEqual(budget.lastGood('m1').pending.map((row) => row.requestId), ['no-expiry']);
});

test('the plan drops an EXPIRED last-good row while the member is stale', async () => {
  let mode = 'ok';
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    peerCall: async () => {
      if (mode !== 'ok') return neverSettles();
      return pendingReply({
        pending: [
          pendingEntry({ requestId: 'pair_live', expiresAt: NOW + 600_000 }),
          pendingEntry({ requestId: 'pair_expired', expiresAt: NOW - 1 }),
          pendingEntry({ requestId: 'pair_no_expiry', expiresAt: 0 }),
        ],
      });
    },
  }));

  const good = await phoneAccess.buildPlan();
  assert.deepEqual(good.pendingRequests.map((row) => row.requestId).sort(), ['pair_live', 'pair_no_expiry'],
    'a row that has already expired is never offered, even on the plan that read it');

  mode = 'stale';
  const stale = await phoneAccess.buildPlan();
  const entry = stale.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'stale');
  assert.equal(entry.pairingReadSource, 'last_good');
  assert.deepEqual(stale.pendingRequests.map((row) => row.requestId).sort(), ['pair_live', 'pair_no_expiry'],
    'last-good is filtered to rows whose expiresAt is still in the future');
});

// =============================================================================================
// The decide leg is untouched
// =============================================================================================

test('a peer approve still reaches phone_access.decide with the 8 s decide deadline', async () => {
  const dialled = [];
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => {
      dialled.push(request);
      if (request.op === 'phone_access.pending') return pendingReply();
      return { ok: true, result: { ok: true, decision: request.args.decision, requestId: request.args.requestId } };
    },
  }));

  const approved = await phoneAccess.approve({ requestId: 'pair_box_a_1', instanceId: PEER_ID, include: [], scope: 'drive' });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, 200);

  const decides = dialled.filter((request) => request.op === 'phone_access.decide');
  assert.equal(decides.length, 1, 'exactly one decision call');
  assert.equal(decides[0].deadlineMs, 8000, 'the decide leg keeps its 8 s deadline');
  assert.equal(decides[0].deadlineMs, peer.PEER_DECIDE_DEADLINE_MS);
  // Both constants are still the values the read budget promised not to touch.
  assert.equal(peer.PEER_DECIDE_DEADLINE_MS, 8000);
  assert.equal(peer.PEER_READ_DEADLINE_MS, 8000, 'the read leg is unchanged too — only the PLAN races it');
});

// =============================================================================================
// The push seam: an injected fresh push wins over the dial
// =============================================================================================

test('push seam: an injected freshAnswer wins over the dial and stamps source "push"', async () => {
  const dialled = [];
  const deps = fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => {
      dialled.push(request);
      return pendingReply();
    },
  });
  // The hub wires its push store here (lib/phone-pairing-hub.js); the seam is honoured either way.
  deps.freshAnswer = (instanceId) => (instanceId === PEER_ID
    ? { facts: { instanceId: PEER_ID, name: 'Box A', publicUrls: [RELAY_ORIGIN], pairable: true }, pending: [pendingEntry()] }
    : null);
  phoneAccess.configure(deps);

  const plan = await phoneAccess.buildPlan();
  const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'ok');
  assert.equal(entry.pairingReadSource, 'push', 'a pushed answer is stamped push, not pull');
  assert.equal(dialled.length, 0, 'a fresh pushed answer is used INSTEAD of dialling');
  assert.deepEqual(plan.pendingRequests.map((row) => row.requestId), ['pair_box_a_1']);
});

test('push seam: a broken freshAnswer is "no push", never a thrown plan', async () => {
  const dialled = [];
  const deps = fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => {
      dialled.push(request);
      return pendingReply();
    },
  });
  deps.freshAnswer = () => { throw new Error('push store exploded'); };
  phoneAccess.configure(deps);

  const plan = await phoneAccess.buildPlan();
  const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'ok');
  assert.equal(entry.pairingReadSource, 'pull', 'the guarded seam degrades to the pull path');
  assert.equal(dialled.length, 1, 'a broken push store falls back to the dial');
});

// =============================================================================================
// A fresh pushed answer beats the dial, and beats a pull the budget would JOIN
// =============================================================================================

test('a fresh push answers a plan with ZERO peerCalls and stamps source "push"', async () => {
  const dialled = [];
  const deps = fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => { dialled.push(request); return pendingReply(); },
  });
  deps.freshAnswer = (id) => (id === PEER_ID
    ? { facts: { instanceId: PEER_ID, name: 'Box A', publicUrls: [RELAY_ORIGIN], pairable: true },
        pending: [pendingEntry({ requestId: 'pair_pushed' })], at: NOW, seq: 7 }
    : null);
  phoneAccess.configure(deps);

  const plan = await phoneAccess.buildPlan();
  const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'ok');
  assert.equal(entry.pairingReadSource, 'push', 'a fresh push is stamped push');
  assert.equal(dialled.length, 0, 'a fresh push costs zero peerCalls');
  assert.deepEqual(plan.pendingRequests.map((row) => row.requestId), ['pair_pushed']);
});

test('a push beats a pull already HUNG from an earlier plan (the plan never joins it)', async () => {
  let pushed = null;
  const dialled = [];
  const held = [];
  const deps = fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => {
      dialled.push(request);
      const control = controllable();
      held.push(control);
      return control.promise; // never settles — a pull hung on a dead relay
    },
  });
  deps.freshAnswer = (id) => (id === PEER_ID ? pushed : null);
  phoneAccess.configure(deps);

  // Plan 1 dials the member; its read hangs (the budget times out at 1.5 s, the read is NOT cancelled).
  const first = phoneAccess.buildPlan();
  await waitFor(() => dialled.length === 1);
  const firstPlan = await first;
  assert.equal(firstPlan.machines.find((machine) => machine.instanceId === PEER_ID).pairingRead, 'stale');
  assert.equal(held.length, 1, 'the pull is still in flight');

  // A push arrives while that pull is still hung.
  pushed = {
    facts: { instanceId: PEER_ID, name: 'Box A', publicUrls: [RELAY_ORIGIN], pairable: true },
    pending: [pendingEntry({ requestId: 'pair_pushed' })], at: NOW, seq: 3,
  };

  // Plan 2 must NOT join the hung pull — it answers from the push, with no NEW dial.
  const second = await phoneAccess.buildPlan();
  const entry = second.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'ok');
  assert.equal(entry.pairingReadSource, 'push', 'the push is used instead of joining the hung pull');
  assert.equal(dialled.length, 1, 'exactly the one dial plan 1 made — the push added none');
  assert.deepEqual(second.pendingRequests.map((row) => row.requestId), ['pair_pushed']);
});

test('rows a push stored survive as last-good when the push ages out and the next pull hangs', async () => {
  let pushed = {
    facts: { instanceId: PEER_ID, name: 'Box A', publicUrls: [RELAY_ORIGIN], pairable: true },
    pending: [pendingEntry({ requestId: 'pair_pushed' })], at: NOW, seq: 1,
  };
  let hang = false;
  const deps = fleetDeps({
    machines: [peerRow()],
    peerCall: async () => (hang ? neverSettles() : pendingReply()),
  });
  deps.freshAnswer = (id) => (id === PEER_ID ? pushed : null);
  phoneAccess.configure(deps);

  const fresh = await phoneAccess.buildPlan();
  assert.equal(fresh.machines.find((machine) => machine.instanceId === PEER_ID).pairingReadSource, 'push');
  assert.deepEqual(fresh.pendingRequests.map((row) => row.requestId), ['pair_pushed']);

  pushed = null;  // the push aged out
  hang = true;    // and the pull hangs
  const stale = await phoneAccess.buildPlan();
  const entry = stale.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'stale');
  assert.equal(entry.pairingReadSource, 'last_good', 'the pushed rows are now the last-good store');
  assert.deepEqual(stale.pendingRequests.map((row) => row.requestId), ['pair_pushed']);
});

test('noteGood stores a pushed answer as last-good, filtered by the caller clock', () => {
  const clock = { now: 1_000 };
  const budget = readBudget.createMemberReadBudget({ now: () => clock.now });
  assert.equal(budget.noteGood('m1', {
    facts: { name: 'M1', publicUrls: ['https://m.example.sh'] },
    pending: [{ requestId: 'live', expiresAt: 5_000 }, { requestId: 'dead', expiresAt: 500 }],
  }), true);
  assert.equal(budget.lastGood('m1').asOf, 1_000, 'asOf is the clock the push landed at');
  assert.deepEqual(budget.lastGood('m1').pending.map((row) => row.requestId), ['live'],
    'an already-expired pushed row is filtered');
  clock.now = 6_000;
  assert.deepEqual(budget.lastGood('m1').pending.map((row) => row.requestId), []);
  // A malformed call is a no-op, never a throw.
  assert.equal(budget.noteGood('', { facts: {} }), null);
  assert.equal(budget.noteGood('m2', null), null);
  assert.equal(budget.noteGood('m3', { facts: null }), null);
  assert.equal(budget.lastGood('m2'), null);
});

// =============================================================================================
// The helpers moved for the 1500-line cap behave exactly as they did in lib/phone-access.js
// =============================================================================================

test('extraction: the moved helpers are the same functions, only relocated', () => {
  const machine = { instanceId: 'm1', name: 'M1' };
  const projected = readBudget.pendingFromRequests([
    { id: 'r1', code: '111', expires_at: NOW + 1000, origin: 'https://phone.example.sh', device_hint: 'iPhone' },
    { id: '', code: '222' },
    { id: 'r2', code: '333', approved_at: NOW },
    { id: 'r3', code: '444', expires_at: NOW - 1 },
  ], machine, 'm1', 'Holder', NOW);
  assert.deepEqual(projected.map((row) => row.requestId), ['r1'], 'undecided, unexpired, id-bearing rows only');
  assert.equal(projected[0].isAnchor, true);
  assert.equal(projected[0].machineName, 'Holder');
  assert.equal(projected[0].deviceHint, 'iPhone');

  const merged = readBudget.mergePendingRequests([
    [{ instanceId: 'm1', requestId: 'b', createdAt: 2 }],
    [{ instanceId: 'm1', requestId: 'a', createdAt: 1 }],
    [{ instanceId: 'm1', requestId: 'a', createdAt: 1 }],
  ]);
  assert.deepEqual(merged.map((row) => row.requestId), ['a', 'b'],
    'oldest first, de-duplicated by (instanceId, requestId)');

  assert.equal(readBudget.grantToAnchor({ status: 500 }, 'm1', NOW), null);
  assert.equal(readBudget.grantToAnchor({ status: 200, json: { grants: [] } }, 'm1', NOW), null);
  assert.deepEqual(readBudget.grantToAnchor({
    status: 200,
    json: {
      grants: [{ grantId: 'g1', peerInstanceId: 'm1', createdAt: 5, scopes: ['read', 'respond'] }],
      dialer: [{ grantId: 'g1', state: 'connected' }],
    },
  }, 'm1', NOW), { grantId: 'g1', scope: 'read', state: 'connected' });
});
