'use strict';
// @test-inputs: ../lib/grant-decision-queue.js ../lib/owner-ask-decision-outbox.js ../lib/program/owner-auth.js ../lib/remote-machine-catalog.js ../lib/remote-machine-proxy.js ../lib/api/programs.js ../lib/api/programs/grant-queue-routes.js ../lib/api/programs/init/01.js

//   Queueing for a restarting/unreachable machine answers 202 and writes the entry, with BOTH
//           captured owner-asserts, NO nonce, mode 0600, to `grant-decision-outbox.json`.
//   Queueing for a machine that answers is 409 `machine_live`, and stores nothing.
//   A non-owner request is 403, and stores nothing.
//   A health transition to `reachable` delivers ONCE; a second trigger delivers nothing.
//   Every settle-mapping row (table-driven).
//   The entry never outlives the card: `expiresAt ≤ min(expires_at, pending_until, 24 h)`.
//   The outbox factory DEFAULTS are today's behaviour, byte-for-byte.
//   Ten concurrent `deliver()` calls forward exactly ONE pair; a delivery that throws part-way
//            requeues and the next trigger delivers exactly once.
//   The owner-ask instance hands a fingerprinted `choose` over across a bootId change;
//            access/approval entries still settle `moot`/`new_boot`.
//
// Tier: unit. Everything is dependency-injected — a real `createDecisionOutbox`, a scripted `forward`, a
// fake clock/health/listener/timer. No port, no child process, no DB, no wall clock.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createDecisionOutbox, defaultBootScoped, ownerAskBootScoped, GRANT_DECISION_OUTBOX_FILE,
} = require('../lib/owner-ask-decision-outbox');
const {
  createGrantDecisionQueue, TRANSPORT_CODES, GRANT_ID_PREFIX, setActiveQueue, activeQueue,
} = require('../lib/grant-decision-queue');
// ------------------------------------------------------------------------------------------------
// The INJECTED deps (test-reach-lint hubFilesOver25Pct). This unit file must NOT import
// lib/program/owner-auth.js, lib/desktop-owner-priming.js or lib/api/programs.js: a literal require at
// any depth is an import edge into the hub cluster (tools/test-impact-graph.js), and those three are the
// only paths this file had into it. The boot wires the REAL ones in server/init/03.js; here are the
// smallest doubles that keep every rule honest. The REAL binder + REAL gate + REAL off-thread primer are
// proven end-to-end in tests-integration/grant-decision-across-box-restart.test.js.
// ------------------------------------------------------------------------------------------------

/**
 * The binding-assert binder the boot injects (`lib/program/owner-auth.js:97 ownerAssertValueFor`): the
 * path's action + gid — `card:g_1` / `approve:g_1`, '' off an owner grant route. Restated as those
 * LITERALS, and every assertion below compares against them, so the contract is pinned here without
 * importing the module that implements it.
 */
function ownerAssertValueFor(_method, pathname) {
  const match = /^\/api\/programs\/grants\/([^/]+)\/([a-z]+)$/.exec(String(pathname || ''));
  return match ? `${match[2]}:${match[1]}` : '';
}

/**
 * The owner gate the boot injects (`lib/program/owner-auth.js:239 ownerAuthOf`), reduced to the two
 * branches these rows exercise: the PHONE device credential (branch (b), `ownerReq` below), and the hub
 * browser's primed `req.ctmOwnerDevice` row (branch (e), attached by the primer).
 */
function ownerAuthOf(req) {
  if (req && req.ctmOwnerDevice) return { ok: true, client: 'desktop-browser' };
  const auth = (req && req.ctmAuth) || {};
  if (auth.authenticated === true && auth.isLoopback === false && auth.source === 'device-token') return { ok: true, client: 'phone-device' };
  return { ok: false };
}


const M = 'mach-1';
const EM = 'sess-em';
const GID = 'g_1';
const T0 = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;
const FP = 'a'.repeat(32);

// ------------------------------------------------------------------------------------------------
// Harness: a real outbox over a scripted forward, a fake clock, health map, listener and timers.
// ------------------------------------------------------------------------------------------------

/** The hub-forward owner caller: the PHONE device credential of `ownerAuthOf` branch (b). */
function ownerReq(overrides = {}) {
  return {
    method: 'POST',
    url: `/api/programs/grants/${GID}/queue?session=${EM}`,
    headers: {},
    ctmAuth: { authenticated: true, isLoopback: false, source: 'device-token' },
    ...overrides,
  };
}

function harness(overrides = {}) {
  const state = { t: T0 };
  const writes = [];
  const outbox = createDecisionOutbox({
    now: () => state.t,
    fileName: GRANT_DECISION_OUTBOX_FILE,
    bootScoped: () => false,
    requireInSet: false,
    dataDir: overrides.dataDir === undefined ? '/data' : overrides.dataDir,
    writeFileAtomic: overrides.dataDir === null ? null : async (file, data, opts) => { writes.push({ file, data, opts }); },
  });
  const calls = [];
  const health = new Map([[M, overrides.status || 'restarting']]);
  const timers = [];
  let listener = null;
  let unsubscribed = 0;
  const script = overrides.script || (() => ({ status: 200, payload: { ok: true, nonce: 'nonce-1' } }));
  const queue = createGrantDecisionQueue({
    outbox,
    ownerAuthOf,
    ownerAssertValueFor,
    now: () => state.t,
    resolveSessionOwner: overrides.resolveSessionOwner
      || ((_req, _url, session) => (session === EM ? { machineInstanceId: M, machineName: 'Box One' } : null)),
    machineHealth: (machine) => (health.has(machine) ? health.get(machine) : 'unknown'),
    forward: async (args) => {
      calls.push(args);
      const out = script(calls.length - 1, args, calls);
      if (out && out.throw) throw new Error(out.throw);
      return out;
    },
    onHealthTransition: (fn) => { listener = fn; return () => { unsubscribed += 1; }; },
    setTimer: (fn, ms) => { const handle = { fn, ms, cleared: false }; timers.push(handle); return handle; },
    clearTimer: (handle) => { if (handle) handle.cleared = true; },
    log: () => {},
  });
  return {
    state, outbox, queue, calls, health, timers, writes,
    get listener() { return listener; },
    get unsubscribed() { return unsubscribed; },
  };
}

/** Queue GID through `queue.queue` with the standard owner request. */
function enqueueVia(h, input = {}) {
  return h.queue.queue(ownerReq(), { gid: GID, verb: 'approve', session: EM, fingerprint: FP, ...input });
}

/** The one entry the outbox holds for M (the harness only ever queues one at a time). */
function soleEntry(h) {
  const rows = h.outbox.pendingFor(M);
  assert.equal(rows.length, 1, 'exactly one entry is queued');
  return rows[0];
}

/** Deliver and await, returning the run result. */
async function deliver(h) {
  return h.queue.deliver(M);
}

/**
 * The deps the boot publishes on the route LEAF (`setGrantQueueRouteDeps`), as the same doubles the
 * queue harness uses. `activeQueue` reads the real module holder, so `setActiveQueue` still drives it.
 */
function routeDeps(overrides = {}) {
  return {
    ownerAuthOf,
    ownerSessionRequired: 'owner_session_required',
    primeOwnerDeviceRow: async () => {},
    coreHandle: () => ({}),
    activeQueue: () => activeQueue(),
    ...overrides,
  };
}

// =================================================================================================
// 202 + the stored entry
// =================================================================================================

test('a RESTARTING machine queues the decision as 202 and stores both asserts, no nonce, mode 0600', async () => {
  const h = harness();
  const res = enqueueVia(h, { expires_at: new Date(T0 + HOUR).toISOString(), pending_until: new Date(T0 + HOUR).toISOString() });

  assert.equal(res.status, 202);
  assert.deepEqual(Object.keys(res.payload).sort(), ['expiresAt', 'id', 'machine', 'machineName', 'ok', 'queued', 'verb']);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.queued, true);
  assert.equal(res.payload.machine, M);
  assert.equal(res.payload.machineName, 'Box One');
  assert.equal(res.payload.id, `${GRANT_ID_PREFIX}${GID}`);
  assert.equal(res.payload.verb, 'approve');

  await h.outbox.flush();
  assert.ok(h.writes.length >= 1, 'the entry was persisted');
  const write = h.writes[h.writes.length - 1];
  assert.ok(write.file.endsWith(GRANT_DECISION_OUTBOX_FILE), `the grant queue uses its own file (${write.file})`);
  assert.equal(write.opts.mode, 0o600, 'the file is owner-only');

  const stored = JSON.parse(write.data);
  assert.equal(stored.entries.length, 1);
  const entry = stored.entries[0];
  assert.equal(entry.id, `${GRANT_ID_PREFIX}${GID}`);
  assert.equal(entry.body.decision, 'approve');
  assert.equal(entry.body.fingerprint, FP);
  // The TWO captured asserts, each re-derived from the path the delivery will dial. Compared against the
  // LITERAL contract (`card:<gid>` / `<verb>:<gid>`) rather than a call to the injected binder.
  assert.deepEqual(entry.ownerAssert, { card: `card:${GID}`, decide: `approve:${GID}` });
  assert.equal(entry.ownerAssert.card, `card:${GID}`);
  assert.equal(entry.ownerAssert.decide, `approve:${GID}`);
  // NO nonce is ever stored: the nonce is minted by the box at delivery time.
  assert.equal('nonce' in entry, false);
  assert.equal(write.data.includes('nonce'), false, 'nothing in the file mentions a nonce');
});

test('`unreachable` and a dead relay LINK both queue (any transport state)', () => {
  for (const status of ['unreachable', { status: 'reachable', linkDown: true }]) {
    const h = harness();
    h.health.set(M, status);
    const res = enqueueVia(h);
    assert.equal(res.status, 202, `${JSON.stringify(status)} is a transport state`);
    assert.equal(h.outbox._size(), 1);
  }
});

// =================================================================================================
// Refuse without storing
// =================================================================================================

test('a machine that ANSWERS is 409 machine_live and nothing is stored', () => {
  for (const status of ['reachable', 'unknown', { status: 'reachable', linkDown: false }]) {
    const h = harness();
    h.health.set(M, status);
    const res = enqueueVia(h);
    assert.equal(res.status, 409, `${JSON.stringify(status)} is not queued`);
    assert.deepEqual(res.payload, { ok: false, code: 'machine_live' });
    assert.equal(h.outbox._size(), 0, 'a live machine stores nothing');
  }
});

test('a session that resolves to no machine is 409 machine_live (never queued for a stranger)', () => {
  const h = harness();
  const res = enqueueVia(h, { session: 'sess-unknown' });
  assert.equal(res.status, 409);
  assert.equal(res.payload.code, 'machine_live');
  assert.equal(h.outbox._size(), 0);
});

test('a non-owner request is 403 owner_session_required and nothing is stored', () => {
  const h = harness();
  h.health.set(M, 'restarting');
  const req = ownerReq({ ctmAuth: { authenticated: false } });
  const res = h.queue.queue(req, { gid: GID, verb: 'approve', session: EM, fingerprint: FP });
  assert.equal(res.status, 403);
  assert.deepEqual(res.payload, { ok: false, code: 'owner_session_required' });
  assert.equal(h.outbox._size(), 0);
});

test('the 400s (verb/session/fingerprint/gid) refuse before anything is stored', () => {
  const h = harness();
  const base = { gid: GID, verb: 'approve', session: EM, fingerprint: FP };
  assert.equal(h.queue.queue(ownerReq(), { ...base, verb: 'maybe' }).payload.code, 'invalid_verb');
  assert.equal(h.queue.queue(ownerReq(), { ...base, fingerprint: '' }).payload.code, 'fingerprint_required');
  assert.equal(h.queue.queue(ownerReq(), { ...base, session: '' }).payload.code, 'session_required');
  assert.equal(h.queue.queue(ownerReq(), { ...base, gid: '' }).payload.code, 'gid_required');
  assert.equal(h.outbox._size(), 0);
});

// =================================================================================================
// One delivery per hand-over
// =================================================================================================

test('the health transition to reachable delivers once; a second trigger delivers nothing', async () => {
  const h = harness();
  h.health.set(M, 'restarting');
  assert.equal(enqueueVia(h).status, 202);
  assert.equal(h.calls.length, 0, 'queueing alone dials nobody');

  // The registry announces the machine is back.
  assert.equal(typeof h.listener, 'function', 'the queue subscribed to health transitions');
  h.listener({ instanceId: M, to: 'reachable' });
  await h.queue.deliver(M); // the transition's own run (same in-flight promise)
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.calls.length, 2, 'card then decide — exactly one pair');
  assert.equal(h.calls[0].method, 'GET');
  assert.ok(h.calls[0].pathname.endsWith(`/grants/${GID}/card`));
  assert.equal(h.calls[0].assert, `card:${GID}`, 'the card leg carries the captured card assert');
  assert.equal(h.calls[1].method, 'POST');
  assert.ok(h.calls[1].pathname.endsWith(`/grants/${GID}/approve`));
  assert.equal(h.calls[1].assert, `approve:${GID}`, 'the decide leg carries the captured decide assert');
  assert.deepEqual(h.calls[1].body, { nonce: 'nonce-1', expect_fingerprint: FP });

  assert.equal(h.outbox._size(), 0, 'the entry left the queue');
  const settled = h.outbox.settledFor(M);
  assert.equal(settled.length, 1);
  assert.equal(settled[0].outcome, 'delivered');
  assert.equal(settled[0].id, `${GRANT_ID_PREFIX}${GID}`);

  // A second trigger (the timer, a link note, another health edge) finds nothing to send.
  const again = await deliver(h);
  assert.equal(again.delivered, 0);
  assert.equal(h.calls.length, 2, 'no second forward pair');
  assert.equal(h.outbox.settledFor(M).length, 1, 'still exactly one settle');
});

test('a transition for a machine with nothing queued dials nobody', async () => {
  const h = harness();
  h.listener({ instanceId: M, to: 'reachable' });
  assert.equal(h.listener({ instanceId: M, to: 'restarting' }), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.length, 0);
});

// =================================================================================================
// Every settle-mapping row
// =================================================================================================

const OK_CARD = { status: 200, payload: { ok: true, nonce: 'nonce-1' } };
const OK_DECIDE = { status: 200, payload: { ok: true } };

/** Each row: what the card leg and the decide leg answer, and what the entry settles as. */
const MAPPING = [
  {
    name: '2xx → delivered',
    card: OK_CARD,
    decide: OK_DECIDE,
    expect: { outcome: 'delivered', detail: null },
  },
  {
    name: '2xx + body.already → delivered with the already_<x> detail',
    card: OK_CARD,
    decide: { status: 200, payload: { ok: true, already: 'active' } },
    expect: { outcome: 'delivered', detail: 'already_active' },
  },
  {
    name: 'card 503 machine_restarting → requeue(machine_restarting)',
    card: { status: 503, payload: { ok: false, code: 'machine_restarting' } },
    decide: null,
    expect: { requeue: 'machine_restarting' },
  },
  {
    name: 'decide 503 machine_unreachable → requeue(machine_unreachable)',
    card: OK_CARD,
    decide: { status: 503, payload: { ok: false, code: 'machine_unreachable' } },
    expect: { requeue: 'machine_unreachable' },
  },
  {
    name: 'decide 503 machine_link_down → requeue(machine_link_down)',
    card: OK_CARD,
    decide: { status: 503, payload: { ok: false, code: 'machine_link_down' } },
    expect: { requeue: 'machine_link_down' },
  },
  {
    name: 'a 503 with a NON-transport code is an ANSWER → refused',
    card: OK_CARD,
    decide: { status: 503, payload: { ok: false, code: 'owner_session_required' } },
    expect: { outcome: 'refused', detail: '503:owner_session_required' },
  },
  {
    name: 'decide 409 card_changed → refused(card_changed)',
    card: OK_CARD,
    decide: { status: 409, payload: { ok: false, code: 'card_changed', settled: true } },
    expect: { outcome: 'refused', detail: 'card_changed' },
  },
  {
    name: 'decide 409 settled pending_expired → expired_undelivered(card_expired)',
    card: OK_CARD,
    decide: { status: 409, payload: { ok: false, code: 'pending_expired', settled: true } },
    expect: { outcome: 'expired_undelivered', detail: 'card_expired' },
  },
  {
    name: 'decide 409 settled expired → expired_undelivered(card_expired)',
    card: OK_CARD,
    decide: { status: 409, payload: { ok: false, code: 'expired', settled: true } },
    expect: { outcome: 'expired_undelivered', detail: 'card_expired' },
  },
  {
    name: 'decide 409 settled denied → settled_elsewhere(denied)',
    card: OK_CARD,
    decide: { status: 409, payload: { ok: false, code: 'denied', settled: true } },
    expect: { outcome: 'settled_elsewhere', detail: 'denied' },
  },
  {
    name: 'decide 409 settled active (the verb disagrees) → settled_elsewhere(active)',
    card: OK_CARD,
    decide: { status: 409, payload: { ok: false, code: 'active', settled: true } },
    expect: { outcome: 'settled_elsewhere', detail: 'active' },
  },
  {
    name: 'card 404 grant_not_found → moot(grant_gone)',
    card: { status: 404, payload: { ok: false, code: 'grant_not_found' } },
    decide: null,
    expect: { outcome: 'moot', detail: 'grant_gone' },
  },
  {
    name: 'decide 404 grant_not_found → moot(grant_gone)',
    card: OK_CARD,
    decide: { status: 404, payload: { ok: false, code: 'grant_not_found' } },
    expect: { outcome: 'moot', detail: 'grant_gone' },
  },
  {
    name: 'anything else → refused <status>:<code>',
    card: OK_CARD,
    decide: { status: 500, payload: { ok: false, code: 'boom' } },
    expect: { outcome: 'refused', detail: '500:boom' },
  },
];

test('every settle-mapping row maps to its outbox outcome', async () => {
  for (const row of MAPPING) {
    const h = harness({
      script: (call) => (call === 0 ? row.card : row.decide),
    });
    assert.equal(enqueueVia(h).status, 202, row.name);
    await deliver(h);

    if (row.expect.requeue) {
      assert.equal(h.outbox.pendingFor(M).length, 1, `${row.name}: still queued`);
      assert.equal(soleEntry(h).lastAttempt.code, row.expect.requeue, `${row.name}: the last attempt is named`);
      assert.equal(h.outbox.settledFor(M).length, 0, `${row.name}: no settle row`);
      continue;
    }
    assert.equal(h.outbox.pendingFor(M).length, 0, `${row.name}: left the queue`);
    const settled = h.outbox.settledFor(M);
    assert.equal(settled.length, 1, `${row.name}: exactly one settle row`);
    assert.equal(settled[0].outcome, row.expect.outcome, row.name);
    assert.equal(settled[0].detail, row.expect.detail, row.name);
  }
});

test('a card 200 with no nonce is refused, never delivered blind', async () => {
  const h = harness({ script: (call) => (call === 0 ? { status: 200, payload: { ok: true } } : OK_DECIDE) });
  enqueueVia(h);
  await deliver(h);
  assert.equal(h.calls.length, 1, 'the decide leg is never dialled without a nonce');
  assert.equal(h.outbox.settledFor(M)[0].outcome, 'refused');
  assert.equal(h.outbox.settledFor(M)[0].detail, '200:no_nonce');
});

test('TRANSPORT_CODES is exactly the three transport 503s it names', () => {
  assert.deepEqual([...TRANSPORT_CODES].sort(), ['machine_link_down', 'machine_restarting', 'machine_unreachable']);
});

// =================================================================================================
// The entry never outlives the card
// =================================================================================================

test('expiresAt is min(24 h TTL, expires_at, pending_until)', () => {
  const cases = [
    { pending_until: new Date(T0 + HOUR).toISOString(), expires_at: new Date(T0 + 2 * HOUR).toISOString(), expected: T0 + HOUR },
    { pending_until: null, expires_at: new Date(T0 + 2 * HOUR).toISOString(), expected: T0 + 2 * HOUR },
    { expires_at: null, pending_until: new Date(T0 + 3 * HOUR).toISOString(), expected: T0 + 3 * HOUR },
    { expires_at: null, pending_until: null, expected: T0 + 24 * HOUR },
  ];
  for (const row of cases) {
    const h = harness();
    const res = enqueueVia(h, { expires_at: row.expires_at, pending_until: row.pending_until });
    assert.equal(res.status, 202);
    assert.equal(res.payload.expiresAt, row.expected, JSON.stringify(row));
    assert.equal(soleEntry(h).expiresAt, row.expected, 'the stored entry agrees with the 202');
  }
});

// =================================================================================================
// Only a `question:` DISMISS outlives its own TTL (the hub never dials a decision past the card)
// =================================================================================================

test('an EXPIRED queued grant is settled expired_undelivered and never forwarded', async () => {
  const h = harness();
  // The card's own expiry is already behind the queue's clock (expiresAt = min(24 h, card clock)).
  const res = enqueueVia(h, { expires_at: new Date(T0 - 60_000).toISOString(), pending_until: null });
  assert.equal(res.status, 202);
  assert.equal(soleEntry(h).expiresAt, T0 - 60_000, 'the entry never outlives the card');

  const run = await deliver(h);
  assert.equal(run.delivered, 0);
  assert.equal(h.calls.length, 0, 'an expired entry is never dialled');
  assert.deepEqual(
    h.outbox.settledFor(M).map((row) => [row.id, row.outcome, row.detail]),
    [[GRANT_ID_PREFIX + GID, 'expired_undelivered', 'expired_before_delivery']],
  );
  assert.equal(h.outbox.pendingFor(M).length, 0, 'the expired entry has left the queue');
});

test('a grant whose cap is still ahead IS delivered (the TTL bounds an entry, it does not forbid it)', async () => {
  const h = harness();
  assert.equal(enqueueVia(h, { expires_at: new Date(T0 + HOUR).toISOString(), pending_until: null }).status, 202);
  assert.equal((await deliver(h)).delivered, 1);
  assert.equal(h.calls.length, 2, 'one card leg + one decide leg');
});

test('an expired fingerprinted CHOOSE on the owner-ask instance is expired_undelivered, not handed over', () => {
  let t = T0;
  const box = createDecisionOutbox({ now: () => t, bootScoped: ownerAskBootScoped, dataDir: null });
  box.enqueue({ machine: M, id: 'choose:c1', bootId: 'bootA', body: { decision: 'choose', fingerprint: FP }, expiresAtCap: T0 + 1000 });
  assert.equal(box.pendingFor(M).length, 1, 'the choose is queued');
  t = T0 + 2000; // past the cap
  const taken = box.takeDeliverable(M, { bootId: 'bootB', askIds: new Set(['choose:c1']) });
  assert.deepEqual(taken, [], 'an expired choose is not handed over, even across a bootId change');
  assert.deepEqual(
    box.settledFor(M).map((row) => [row.outcome, row.detail]),
    [['expired_undelivered', 'expired_before_delivery']],
  );
});

test('a `question:` dismissal is the ONE kind that still outlives its TTL', () => {
  let t = T0;
  const box = createDecisionOutbox({ now: () => t, bootScoped: ownerAskBootScoped, dataDir: null });
  box.enqueue({ machine: M, id: 'question:q1', bootId: 'bootA', body: { decision: 'dismiss' }, expiresAtCap: T0 + 1000 });
  t = T0 + 5 * HOUR; // far past the cap and a new boot
  const taken = box.takeDeliverable(M, { bootId: 'bootB', askIds: new Set(['question:q1']) });
  assert.equal(taken.length, 1, 'a dismissal is never TTL-expired');
  assert.deepEqual(box.settledFor(M), [], 'nothing settled for a durable dismissal');
});

// =================================================================================================
// The meta-test (load / abuse)
// =================================================================================================

test('ten concurrent deliver() triggers forward exactly ONE pair', async () => {
  const h = harness();
  assert.equal(enqueueVia(h).status, 202);

  const runs = Array.from({ length: 10 }, () => h.queue.deliver(M));
  assert.equal(new Set(runs).size, 1, 'every concurrent trigger shares the one in-flight run');
  const results = await Promise.all(runs);

  assert.equal(results[0].delivered, 1);
  assert.equal(h.calls.length, 2, 'one card leg + one decide leg, no matter how many triggers');
  assert.equal(h.outbox._size(), 0);
  assert.equal(h.outbox.settledFor(M).length, 1, 'delivered exactly once');
});

test('a delivery that THROWS mid-way requeues, and the next trigger delivers exactly once', async () => {
  let dials = 0;
  const h = harness({ script: () => { dials += 1; return dials === 1 ? { throw: 'the box vanished' } : OK_CARD; } });
  enqueueVia(h);

  const first = await deliver(h);
  assert.equal(first.delivered, 0);
  assert.equal(h.outbox.pendingFor(M).length, 1, 'the entry is back in the queue');
  assert.equal(soleEntry(h).lastAttempt.code, 'machine_unreachable', 'a thrown dial is an honest transport state');
  assert.equal(h.outbox.settledFor(M).length, 0);

  // The machine is back: the next trigger delivers once, and only once.
  const second = await deliver(h);
  assert.equal(second.delivered, 1);
  assert.equal(h.calls.length, 3, 'one thrown card leg, then one clean pair');
  assert.equal(h.outbox.pendingFor(M).length, 0);
  assert.equal(h.outbox.settledFor(M).length, 1);
  assert.equal(h.outbox.settledFor(M)[0].outcome, 'delivered');
});

test('a settle that throws mid-way requeues the entry for the next trigger', async () => {
  const state = { t: T0 };
  const real = createDecisionOutbox({ now: () => state.t, bootScoped: () => false, requireInSet: false });
  let settleCalls = 0;
  const flaky = {
    enqueue: (...args) => real.enqueue(...args),
    cancel: (...args) => real.cancel(...args),
    takeDeliverable: (...args) => real.takeDeliverable(...args),
    requeue: (...args) => real.requeue(...args),
    pendingFor: (...args) => real.pendingFor(...args),
    settledFor: (...args) => real.settledFor(...args),
    settle: (entry, outcome, detail) => {
      settleCalls += 1;
      if (settleCalls === 1) throw new Error('the settle sink blew up');
      return real.settle(entry, outcome, detail);
    },
  };
  const q = createGrantDecisionQueue({
    outbox: flaky,
    ownerAuthOf,
    ownerAssertValueFor,
    now: () => state.t,
    resolveSessionOwner: () => ({ machineInstanceId: M, machineName: 'Box One' }),
    machineHealth: () => 'restarting',
    forward: async () => ({ status: 200, payload: { ok: true, nonce: 'nonce-1' } }),
    setTimer: () => ({}),
    clearTimer: () => {},
    log: () => {},
  });
  assert.equal(q.queue(ownerReq(), { gid: GID, verb: 'approve', session: EM, fingerprint: FP }).status, 202);

  const first = await q.deliver(M);
  assert.equal(first.delivered, 0);
  assert.equal(real.pendingFor(M).length, 1, 'the entry was put back');
  assert.equal(real.settledFor(M).length, 0);

  const second = await q.deliver(M);
  assert.equal(second.delivered, 1);
  assert.equal(real.pendingFor(M).length, 0);
  assert.equal(real.settledFor(M).length, 1, 'delivered exactly once after the fault');
  q.stop();
});

// =================================================================================================
// Undo (cancel) and the queued read
// =================================================================================================

test('Undo cancels a queued decision (200), and a second Undo is 404 not_queued', () => {
  const h = harness();
  enqueueVia(h);
  const first = h.queue.cancel(ownerReq(), { gid: GID, session: EM });
  assert.equal(first.status, 200);
  assert.deepEqual(first.payload, { ok: true, cancelled: true });
  assert.equal(h.outbox._size(), 0);
  assert.equal(h.outbox.settledFor(M)[0].outcome, 'cancelled');

  const second = h.queue.cancel(ownerReq(), { gid: GID, session: EM });
  assert.equal(second.status, 404);
  assert.deepEqual(second.payload, { ok: false, code: 'not_queued' });
});

test('Undo after hand-over is 404 (the decision already went)', async () => {
  const h = harness();
  enqueueVia(h);
  await deliver(h);
  const undo = h.queue.cancel(ownerReq(), { gid: GID, session: EM });
  assert.equal(undo.status, 404);
  assert.equal(h.outbox.settledFor(M)[0].outcome, 'delivered');
});

test('a non-owner Undo is 403', () => {
  const h = harness();
  enqueueVia(h);
  const res = h.queue.cancel(ownerReq({ ctmAuth: { authenticated: false } }), { gid: GID, session: EM });
  assert.equal(res.status, 403);
  assert.equal(h.outbox._size(), 1, 'nothing was cancelled');
});

test('view() reports the queued rows, the settled rows and the machine health', async () => {
  const h = harness();
  enqueueVia(h, { verb: 'deny' });
  const before = h.queue.view(EM, { req: ownerReq() });
  assert.equal(before.machineName, 'Box One');
  assert.equal(before.health, 'restarting');
  assert.deepEqual(before.queued.map((row) => [row.gid, row.verb]), [[GID, 'deny']]);
  assert.deepEqual(before.settled, []);

  h.health.set(M, 'reachable');
  await deliver(h);
  const after = h.queue.view(EM, { req: ownerReq() });
  assert.equal(after.health, 'reachable');
  assert.deepEqual(after.queued, []);
  assert.equal(after.settled.length, 1);
  assert.equal(after.settled[0].gid, GID);
  assert.equal(after.settled[0].outcome, 'delivered');
});

test('view() for a session that resolves to nothing is the empty view', () => {
  const h = harness();
  const view = h.queue.view('sess-nobody', { req: ownerReq() });
  assert.deepEqual(view, { machineName: '', health: 'live', queued: [], settled: [] });
});

// =================================================================================================
// The backoff timer: 5 s, ×2, cap 60 s, only while the machine has entries
// =================================================================================================

test('the retry timer is 5 s, doubles to a 60 s cap, and clears when the machine is empty', async () => {
  const h = harness({ script: () => ({ status: 503, payload: { ok: false, code: 'machine_restarting' } }) });
  enqueueVia(h);
  assert.equal(h.timers.length, 1, 'one timer, armed at queue time');
  assert.equal(h.timers[0].ms, 5000);
  assert.equal(h.timers[0].cleared, false);

  const delays = [5000];
  for (let i = 1; i < 7; i += 1) {
    await deliver(h);
    delays.push(h.timers[h.timers.length - 1].ms);
  }
  assert.deepEqual(delays, [5000, 10000, 20000, 40000, 60000, 60000, 60000], 'the backoff doubles and caps');

  // A successful delivery empties the machine: the timer is cleared, not re-armed.
  const ok = harness();
  enqueueVia(ok);
  const settled = await ok.queue.deliver(M);
  assert.equal(settled.delivered, 1);
  assert.equal(ok.timers.length, 1, 'the queue-time timer');
  assert.equal(ok.timers[0].cleared, true, 'no entries → the timer is cleared');
});

test('the DEFAULT timer is unref-ed, so a queued decision never holds the process open', () => {
  const realSetTimeout = global.setTimeout;
  const captured = [];
  global.setTimeout = (fn, ms) => {
    const handle = { fn, ms, unrefCalled: false, unref() { this.unrefCalled = true; return this; } };
    captured.push(handle);
    return handle;
  };
  try {
    const state = { t: T0 };
    const outbox = createDecisionOutbox({ now: () => state.t, bootScoped: () => false, requireInSet: false });
    const queue = createGrantDecisionQueue({
      outbox,
      ownerAuthOf,
      ownerAssertValueFor,
      now: () => state.t,
      resolveSessionOwner: () => ({ machineInstanceId: M, machineName: 'Box One' }),
      machineHealth: () => 'restarting',
      forward: async () => ({ status: 503, payload: { ok: false, code: 'machine_restarting' } }),
      log: () => {},
    });
    assert.equal(queue.queue(ownerReq(), { gid: GID, verb: 'approve', session: EM, fingerprint: FP }).status, 202);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].unrefCalled, true, 'the default setTimer unrefs its handle');
    queue.stop();
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('stop() unsubscribes the health listener and clears the machine timers', () => {
  const h = harness();
  enqueueVia(h);
  assert.equal(h.timers.length, 1);
  h.queue.stop();
  assert.equal(h.unsubscribed, 1);
  assert.equal(h.timers[0].cleared, true);
});

test('noteLinkReady only dials when the machine has entries', async () => {
  const h = harness();
  const empty = await h.queue.noteLinkReady(M);
  assert.equal(empty.delivered, 0);
  assert.equal(h.calls.length, 0);

  enqueueVia(h);
  await h.queue.noteLinkReady(M);
  assert.equal(h.calls.length, 2);
  assert.equal(h.outbox._size(), 0);
});

// =================================================================================================
// The boot-published holder + the hub-LOCAL route leaf
// =================================================================================================

test('setActiveQueue publishes the process queue, and grant-queue-routes serves it', async () => {
  const h = harness();
  const S = require('../lib/api/programs/state');
  const routes = require('../lib/api/programs/grant-queue-routes');
  const saved = S._deps;
  S._deps = {
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
    sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
  };
  setActiveQueue(h.queue);
  routes.setGrantQueueRouteDeps(routeDeps());
  try {
    assert.equal(activeQueue(), h.queue);

    const post = { status: 0, payload: null };
    await routes.handlePostGrantQueue(
      { rawBody: JSON.stringify({ verb: 'approve', fingerprint: FP }), ctmAuth: { authenticated: true, isLoopback: false, source: 'device-token' } },
      post,
      new URL(`http://hub/api/programs/grants/${GID}/queue?session=${EM}`),
      GID,
    );
    assert.equal(post.status, 202);
    assert.equal(post.payload.queued, true);

    const get = { status: 0, payload: null };
    await routes.handleGetGrantQueue(
      { rawBody: '', ctmAuth: { authenticated: true, isLoopback: false, source: 'device-token' } },
      get,
      new URL(`http://hub/api/programs/grants/queued?session=${EM}`),
    );
    assert.equal(get.status, 200);
    assert.equal(get.payload.ok, true);
    assert.deepEqual(get.payload.queued.map((row) => row.gid), [GID]);
  } finally {
    setActiveQueue(null);
    routes.setGrantQueueRouteDeps(null);
    S._deps = saved;
  }
});

test('the queued READ is owner-gated (403 without an owner credential, nothing served)', async () => {
  const h = harness();
  const S = require('../lib/api/programs/state');
  const routes = require('../lib/api/programs/grant-queue-routes');
  const saved = S._deps;
  S._deps = {
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
    sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
  };
  setActiveQueue(h.queue);
  routes.setGrantQueueRouteDeps(routeDeps());
  try {
    enqueueVia(h);
    const get = { status: 0, payload: null };
    // No `ctmAuth` at all — the primer is a no-op and the SYNC gate refuses (never a silent serve).
    await routes.handleGetGrantQueue({ rawBody: '', headers: {} }, get, new URL(`http://hub/api/programs/grants/queued?session=${EM}`));
    assert.equal(get.status, 403);
    assert.deepEqual(get.payload, { ok: false, code: 'owner_session_required' });
    // A plain loopback request with no cookie gains nothing either (loopback is not a credential).
    const loop = { status: 0, payload: null };
    await routes.handleGetGrantQueue(
      { rawBody: '', headers: {}, ctmAuth: { authenticated: true, isLoopback: true, source: 'session' } },
      loop,
      new URL(`http://hub/api/programs/grants/queued?session=${EM}`),
    );
    assert.equal(loop.status, 403);
  } finally {
    setActiveQueue(null);
    routes.setGrantQueueRouteDeps(null);
    S._deps = saved;
  }
});

test('the hub-LOCAL rows run the off-thread primer the boot injects, before the sync gate', async () => {
  // The bug this pins: pending/card/decide prime through `remote-session-forward.js#_serveLocal`, but the
  // TWO hub-local rows are dispatched directly, so without their own pre-step `ownerAuthOf` branch (e)
  // has no `req.ctmOwnerDevice` and refuses the hub browser's POST with 403 owner_session_required.
  //
  // DI (test-reach-lint): the primer, the gate and the binder arrive through `setGrantQueueRouteDeps`, so
  // this file imports no owner-auth / priming / programs graph. The REAL primer and the REAL gate are
  // proven end-to-end in tests-integration/grant-decision-across-box-restart.test.js.
  const S = require('../lib/api/programs/state');
  const routes = require('../lib/api/programs/grant-queue-routes');
  const h = harness();
  const saved = S._deps;
  const resolved = [];
  S._deps = {
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
    sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
  };
  // The primer ATTACHES the row branch (e) reads; the harness's gate (`ownerAuthOf`) then admits it.
  const primer = async (req) => {
    resolved.push(req.headers.cookie);
    req.ctmOwnerDevice = { id: 'd1', kind: 'desktop-browser', revoked_at: null, expires_at: null, created_at: Date.now() };
  };
  setActiveQueue(h.queue);
  routes.setGrantQueueRouteDeps(routeDeps({ primeOwnerDeviceRow: primer }));
  try {
    const cookieReq = () => ({
      method: 'POST',
      url: `/api/programs/grants/${GID}/queue?session=${EM}`,
      rawBody: JSON.stringify({ verb: 'approve', fingerprint: FP }),
      headers: { cookie: 'ctm_owner_device=dev-token-1' },
      ctmAuth: { authenticated: true, isLoopback: true, source: 'session' },
    });
    const post = { status: 0, payload: null };
    await routes.handlePostGrantQueue(cookieReq(), post, new URL(`http://hub/api/programs/grants/${GID}/queue?session=${EM}`), GID);
    assert.equal(post.status, 202, `the primed hub cookie queues: ${JSON.stringify(post.payload)}`);
    assert.deepEqual(resolved, ['ctm_owner_device=dev-token-1'], 'the primer ran on the raw cookie before the sync gate');
    // The FAILURE path of the added call: a primer that throws must not 500 — the gate then refuses.
    const post2 = { status: 0, payload: null };
    routes.setGrantQueueRouteDeps(routeDeps({ primeOwnerDeviceRow: async () => { throw new Error('store exploded'); } }));
    await routes.handlePostGrantQueue(cookieReq(), post2, new URL(`http://hub/api/programs/grants/${GID}/queue?session=${EM}`), GID);
    assert.equal(post2.status, 403, 'a throwing primer is reported, never a 5xx');
    assert.deepEqual(post2.payload, { ok: false, code: 'owner_session_required' });
  } finally {
    setActiveQueue(null);
    routes.setGrantQueueRouteDeps(null);
    S._deps = saved;
  }
});

test('with no queue published the two routes answer 503 store_unavailable', async () => {
  const S = require('../lib/api/programs/state');
  const routes = require('../lib/api/programs/grant-queue-routes');
  const saved = S._deps;
  S._deps = { sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; } };
  setActiveQueue(null);
  try {
    const post = { status: 0, payload: null };
    await routes.handlePostGrantQueue({ rawBody: '{}' }, post, new URL(`http://hub/x?session=${EM}`), GID);
    assert.equal(post.status, 503);
    assert.deepEqual(post.payload, { ok: false, code: 'store_unavailable' });
  } finally {
    S._deps = saved;
  }
});

// =================================================================================================
// The outbox factory DEFAULTS are today's behaviour
// =================================================================================================

test('with no options a plain entry still settles moot/new_boot (the pre-handover rule)', () => {
  const box = createDecisionOutbox({ now: () => T0 });
  box.enqueue({ machine: M, id: 'access:1', bootId: 'bootA', body: { decision: 'allow' } });
  const taken = box.takeDeliverable(M, { bootId: 'bootB', askIds: new Set(['access:1']) });
  assert.deepEqual(taken, [], 'a new boot keeps nothing');
  assert.equal(box.settledFor(M)[0].outcome, 'moot');
  assert.equal(box.settledFor(M)[0].detail, 'new_boot');
});

test('the question-dismiss exemption still survives a boot change (default predicate)', () => {
  const box = createDecisionOutbox({ now: () => T0 });
  box.enqueue({ machine: M, id: 'question:q1', bootId: 'bootA', body: { decision: 'dismiss' } });
  const taken = box.takeDeliverable(M, { bootId: 'bootB', askIds: new Set(['question:q1']) });
  assert.equal(taken.length, 1, 'a dismissal is durable');
  box.settle(taken[0], 'delivered');
  assert.equal(box.settledFor(M)[0].outcome, 'delivered');
});

test('defaultBootScoped and ownerAskBootScoped are the two exported predicates', () => {
  assert.equal(defaultBootScoped({ id: 'question:q', body: { decision: 'dismiss' } }), false);
  assert.equal(defaultBootScoped({ id: 'access:1', body: { decision: 'allow' } }), true);
  assert.equal(ownerAskBootScoped({ id: 'choice:1', body: { decision: 'choose', fingerprint: 'fp' } }), false);
  assert.equal(ownerAskBootScoped({ id: 'choice:1', body: { decision: 'choose' } }), true);
  assert.equal(ownerAskBootScoped({ id: 'approval:1', body: { decision: 'allow' } }), true);
  assert.equal(ownerAskBootScoped({ id: 'question:q', body: { decision: 'dismiss' } }), false);
});

// =================================================================================================
// The owner-ask instance
// =================================================================================================

test('a fingerprinted choose is handed over after a bootId change, id still in the set', () => {
  const box = createDecisionOutbox({ now: () => T0, bootScoped: ownerAskBootScoped });
  box.enqueue({ machine: M, id: 'choice:1', bootId: 'bootA', body: { decision: 'choose', value: 'b', fingerprint: 'fp-1' } });
  const taken = box.takeDeliverable(M, { bootId: 'bootB', askIds: new Set(['choice:1']) });
  assert.equal(taken.length, 1, 'the fingerprinted choice survives the reboot');
  assert.equal(taken[0].id, 'choice:1');
  assert.equal(box.settledFor(M).length, 0, 'nothing was mooted');
});

test('access/approval entries on the owner-ask instance still settle moot/new_boot', () => {
  const cases = [
    { id: 'access:1', body: { decision: 'allow' } },
    { id: 'approval:1', body: { decision: 'allow' } },
    { id: 'choice:2', body: { decision: 'choose' } }, // no fingerprint → still boot-scoped
  ];
  for (const row of cases) {
    const box = createDecisionOutbox({ now: () => T0, bootScoped: ownerAskBootScoped });
    box.enqueue({ machine: M, id: row.id, bootId: 'bootA', body: row.body });
    const taken = box.takeDeliverable(M, { bootId: 'bootB', askIds: new Set([row.id]) });
    assert.deepEqual(taken, [], `${row.id} does not survive a reboot`);
    assert.equal(box.settledFor(M)[0].detail, 'new_boot', row.id);
  }
});

test('an id that LEFT the ask set is still moot/ask_left_set on the durable entry', () => {
  const box = createDecisionOutbox({ now: () => T0, bootScoped: ownerAskBootScoped });
  box.enqueue({ machine: M, id: 'choice:1', bootId: 'bootA', body: { decision: 'choose', fingerprint: 'fp-1' } });
  const taken = box.takeDeliverable(M, { bootId: 'bootB', askIds: new Set(['choice:other']) });
  assert.deepEqual(taken, []);
  assert.equal(box.settledFor(M)[0].detail, 'ask_left_set');
});

test('the grant outbox is charged with the capture the delivery dials (holder round-trip)', () => {
  const h = harness();
  assert.equal(activeQueue(), null, 'the holder starts empty in this process');
  setActiveQueue(h.queue);
  assert.equal(activeQueue(), h.queue);
  setActiveQueue(null);
  assert.equal(activeQueue(), null);
  assert.equal(typeof require('../lib/api/programs/grant-queue-routes').setGrantQueueRouteDeps, 'function',
    'the hub-local route leaf exposes the boot DI seam the deck above wires');
});

// =================================================================================================
// The DI seams' FAIL-CLOSED paths (the deps the boot wires in server/init/03.js)
// =================================================================================================

test('a queue with NO injected binder refuses (503 store_unavailable) and stores nothing', () => {
  const h = harness();
  const bare = createGrantDecisionQueue({
    outbox: h.outbox,
    ownerAuthOf,
    resolveSessionOwner: () => ({ machineInstanceId: M, machineName: 'Box One' }),
    machineHealth: () => 'restarting',
    now: () => T0,
  });
  try {
    const res = bare.queue(ownerReq(), { gid: GID, verb: 'approve', session: EM, fingerprint: FP });
    assert.equal(res.status, 503);
    assert.deepEqual(res.payload, { ok: false, code: 'store_unavailable' });
    assert.equal(h.outbox.pendingFor(M).length, 0, 'an unasserted entry is never stored');
  } finally {
    bare.stop();
  }
});

test('a queue with NO injected gate refuses (403 owner_session_required), never queues for a stranger', () => {
  const h = harness();
  const bare = createGrantDecisionQueue({
    outbox: h.outbox,
    ownerAssertValueFor,
    resolveSessionOwner: () => ({ machineInstanceId: M, machineName: 'Box One' }),
    machineHealth: () => 'restarting',
    now: () => T0,
  });
  try {
    const res = bare.queue(ownerReq(), { gid: GID, verb: 'approve', session: EM, fingerprint: FP });
    assert.equal(res.status, 403);
    assert.deepEqual(res.payload, { ok: false, code: 'owner_session_required' });
    const undo = bare.cancel(ownerReq(), { gid: GID, session: EM });
    assert.equal(undo.status, 403, 'cancel is gated by the same injected gate');
    assert.equal(h.outbox.pendingFor(M).length, 0);
  } finally {
    bare.stop();
  }
});

test('the production dial attaches the INJECTED owner-assert header, and refuses an unwired dial', async () => {
  // No `forward` is injected, so the queue's own `_defaultForward` runs: the catalog + the header are the
  // two things the boot injects. `card:<gid>` / `<verb>:<gid>` are asserted as LITERALS.
  const h = harness();
  const dialed = [];
  const queue = createGrantDecisionQueue({
    outbox: h.outbox,
    ownerAuthOf,
    ownerAssertValueFor,
    resolveSessionOwner: () => ({ machineInstanceId: M, machineName: 'Box One' }),
    machineHealth: () => 'restarting',
    now: () => T0,
    ownerAssertHeader: 'x-ctm-owner-assert',
    catalog: () => ({
      resolveForwardTarget: () => ({
        ok: true,
        machine: { instanceId: M },
        proxy: {
          forwardMachineHttp: async (args) => {
            dialed.push(args);
            return { ok: true, status: 200, text: JSON.stringify({ ok: true, nonce: 'nonce-1' }) };
          },
        },
      }),
    }),
  });
  const res = queue.queue(ownerReq(), { gid: GID, verb: 'approve', session: EM, fingerprint: FP });
  assert.equal(res.status, 202);
  await queue.deliver(M);
  assert.equal(dialed.length, 2, 'one card leg + one decide leg');
  assert.equal(dialed[0].method, 'GET');
  assert.equal(dialed[0].extraHeaders['x-ctm-owner-assert'], `card:${GID}`);
  assert.equal(dialed[1].method, 'POST');
  assert.equal(dialed[1].extraHeaders['x-ctm-owner-assert'], `approve:${GID}`);
  queue.stop();

  // The FAILURE path of the guard added to `_defaultForward`: an UNWIRED dial (no catalog / no header)
  // answers the same honest 503 an unreachable machine does, and never sends an unasserted forward.
  const h2 = harness();
  const bare = createGrantDecisionQueue({
    outbox: h2.outbox,
    ownerAuthOf,
    ownerAssertValueFor,
    resolveSessionOwner: () => ({ machineInstanceId: M, machineName: 'Box One' }),
    machineHealth: () => 'restarting',
    now: () => T0,
  });
  try {
    assert.equal(bare.queue(ownerReq(), { gid: GID, verb: 'approve', session: EM, fingerprint: FP }).status, 202);
    await bare.deliver(M);
    // `machine_unreachable` is a TRANSPORT code, so the honest 503 REQUEEUES: the decision stays
    // held for the next trigger and is never settled as an owner answer.
    assert.equal(h2.outbox.settledFor(M).length, 0, 'an unwired dial settles nothing');
    assert.equal(h2.outbox.pendingFor(M).length, 1, 'the decision stays held, never lost or forged');
    assert.equal(soleEntry(h2).lastAttempt.code, 'machine_unreachable');
    assert.equal(dialed.length, 2, 'the unwired queue dialed nothing');
  } finally {
    bare.stop();
  }
});

test('an UNWIRED route leaf fails closed — no gate is 403, no queue at all is 503 store_unavailable', async () => {
  const S = require('../lib/api/programs/state');
  const routes = require('../lib/api/programs/grant-queue-routes');
  const saved = S._deps;
  const h = harness();
  S._deps = { sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; } };
  try {
    // The queue is published but the boot never injected the owner gate: the read refuses, never serves.
    routes.setGrantQueueRouteDeps({ activeQueue: () => h.queue });
    const get = { status: 0, payload: null };
    await routes.handleGetGrantQueue({ rawBody: '', headers: {} }, get, new URL(`http://hub/api/programs/grants/queued?session=${EM}`));
    assert.equal(get.status, 403, 'an unwired gate refuses rather than serving');
    assert.deepEqual(get.payload, { ok: false, code: 'owner_session_required' });

    // Nothing at all is wired (neither the leaf nor the module holder): both doors answer the honest 503.
    routes.setGrantQueueRouteDeps(null);
    setActiveQueue(null);
    const get2 = { status: 0, payload: null };
    await routes.handleGetGrantQueue({ rawBody: '', headers: {} }, get2, new URL(`http://hub/api/programs/grants/queued?session=${EM}`));
    assert.equal(get2.status, 503, 'an unwired queue answers 503 store_unavailable');
    assert.deepEqual(get2.payload, { ok: false, code: 'store_unavailable' });
    const post = { status: 0, payload: null };
    await routes.handlePostGrantQueue({ rawBody: '{}' }, post, new URL(`http://hub/api/programs/grants/${GID}/queue?session=${EM}`), GID);
    assert.equal(post.status, 503, 'an unwired queue answers 503 store_unavailable');
    assert.deepEqual(post.payload, { ok: false, code: 'store_unavailable' });
  } finally {
    setActiveQueue(null);
    routes.setGrantQueueRouteDeps(null);
    S._deps = saved;
  }
});
