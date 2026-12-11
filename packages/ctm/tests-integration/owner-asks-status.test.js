'use strict';
// @test-inputs: ../lib/api/owner-asks.js ../lib/api-router.js ../lib/owner-ask-ledger.js ../lib/owner-ask-ref.js

// The ASK
// STATUS half, moved out of tests/owner-asks-decide.test.js by bin/test-tier-lint.js:
//
//   `GET /api/owner-asks/status` answers "where is ask #ref?" from the OWNING machine's ledger,
//   forwards to the machine that owns a foreign ask, relays that owner's answer verbatim, and answers
//   503 + `lastKnown.stale` from the hub's cache when the owner cannot be reached — it never invents a
//   state it could not read. `GET /api/owner-asks/ledger-summary` answers the same ledger's
//   windowed summary, and the registration test asserts the router carries both beside the two
//   pre-existing owner-asks routes.
//
// TIER: integration, not unit. This file requires the route module (`../lib/api/owner-asks`) and the
// router (`../lib/api-router`) — tools/classify-test-tier.js tags a file whose own text holds
// `require('../lib/api-router')` `requires-heavy-module`, and bin/test-tier-lint.js is a ratchet over
// the unit tier only. The OTHER half — a successful local decision landing in the owning
// machine's ledger with its provenance (`decider.decide` + `ledger.decided`) — needs
// neither heavy module and stays in the unit file.
//
// DI only: the response seam, the ledger, the hub reader and the peer leg are all injected — no
// server, no port, no db, no wall clock.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerAskLedger } = require('../lib/owner-ask-ledger');
const { ownerAskShortRef } = require('../lib/owner-ask-ref');
// boot-wiring test: a hub CONTROL socket carries this scope.
const { PEER_CONTROL_SCOPE } = require('../lib/auth-rules');

const SELF = 'hub-a';
const BOX = 'box-b';

function approvalAsk(overrides = {}) {
  return {
    id: 'approval:req-1',
    kind: 'approval',
    machine: SELF,
    machineName: 'Hub A',
    sessionId: 'sess-1',
    sessionLabel: 'S',
    title: 'Bash command',
    detail: 'rm -rf build',
    createdAt: 1,
    expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ref: { approvalId: 'req-1', attentionKind: 'native' },
    ...overrides,
  };
}

function accessAsk(overrides = {}) {
  return {
    id: 'access:pend-1',
    kind: 'access',
    machine: SELF,
    machineName: 'Hub A',
    sessionId: '',
    sessionLabel: '',
    title: 'exec: npm test',
    detail: 'npm test',
    createdAt: 2,
    expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ref: { pendingId: 'pend-1', tier: 'exec', callerMachine: BOX, callerSessionId: 'sess-b' },
    ...overrides,
  };
}

/** A ledger with no file at all: every sink is injected, so a status read is driven with no disk. */
function makeLedger(overrides = {}) {
  return createOwnerAskLedger({
    dataDir: '',
    appendLine: () => {},
    readLines: () => [],
    now: () => 1000,
    selfInstanceId: () => SELF,
    log: () => {},
    ...overrides,
  });
}

function statusUrl(params = {}) {
  const url = new URL('http://localhost/api/owner-asks/status');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url;
}

/** Wire lib/api/owner-asks.js for a status read: the response seam is captured, nothing is written. */
function configureStatusApi(api, deps = {}) {
  const sent = [];
  api.configure({
    selfInstanceId: () => SELF,
    sendJsonResponse: (res, statusCode, payload) => {
      res.statusCode = statusCode;
      res.payload = payload;
      sent.push({ statusCode, payload });
    },
    ...deps,
  });
  return { res: {}, sent };
}

test('a local status read answers 200 with the entry, its machine name, hubsConnected and the phone count', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk()]);
  try {
    const { res } = configureStatusApi(api, {
      ledger,
      machineNameFor: (machineId) => (machineId === SELF ? 'Hub A' : ''),
      outbox: { controlSocketCount: () => 2 },
      pushSubscriptions: () => 3,
    });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'approval:req-1' }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.ask.id, 'approval:req-1');
    assert.equal(res.payload.ask.state, 'pending');
    assert.equal(res.payload.ask.shortRef, ownerAskShortRef('approval:req-1'));
    assert.equal(res.payload.ask.machineName, 'Hub A', 'the row names the machine the owner recognises');
    assert.equal(res.payload.hubsConnected, 2);
    assert.deepEqual(res.payload.push, { subscriptions: 3 });

    // A ref query works as well as a full id (the whole point of the ref).
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: ownerAskShortRef('approval:req-1') }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ask.id, 'approval:req-1');

    // With no push counter and no outbox wired the fields are OMITTED / zero — never a fabricated push.
    api.configure({
      ledger,
      selfInstanceId: () => SELF,
      sendJsonResponse: (r, statusCode, payload) => { r.statusCode = statusCode; r.payload = payload; },
    });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'approval:req-1' }));
    assert.equal(res.payload.push, undefined, 'no counter, no field');
    assert.equal(res.payload.hubsConnected, 0, 'no hub links');
    assert.equal(res.payload.ask.machineName, '', 'no name reader, empty name');
  } finally {
    api._resetForTests();
  }
});

test('ref_required (400), ask_not_found (404) and ref_ambiguous (409 with candidates) are the refusals', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([
    { id: 'access:deadbeef-1111', kind: 'access', machine: SELF, title: 'one', createdAt: 1 },
    { id: 'access:deadbeef-2222', kind: 'access', machine: SELF, title: 'two', createdAt: 2 },
  ]);
  try {
    const { res } = configureStatusApi(api, { ledger });
    const req = { method: 'GET', headers: {} };

    await api.handleOwnerAskStatus(req, res, statusUrl({}));
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.error, 'ref_required');

    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'ffffffff' }));
    assert.equal(res.statusCode, 404);
    assert.equal(res.payload.error, 'ask_not_found');
    assert.equal(res.payload.ref, 'ffffffff');

    // Both ids read their own 8 hex chars, so the ref is genuinely ambiguous — 409, never a guess.
    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'deadbeef' }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.payload.error, 'ref_ambiguous');
    assert.deepEqual(res.payload.candidates, [
      { id: 'access:deadbeef-1111', kind: 'access', title: 'one' },
      { id: 'access:deadbeef-2222', kind: 'access', title: 'two' },
    ]);
    // ...and each FULL id still resolves to exactly one entry.
    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'access:deadbeef-2222' }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ask.title, 'two');
  } finally {
    api._resetForTests();
  }
});

test('an unwired ledger is 503 owner_asks_unavailable (the lane is off — never an empty 200)', async () => {
  const api = require('../lib/api/owner-asks');
  try {
    const { res } = configureStatusApi(api, { ledger: null });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'approval:req-1' }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'owner_asks_unavailable');
  } finally {
    api._resetForTests();
  }
});

test('a foreign ask is read over the peer leg and its answer is relayed verbatim', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  const calls = [];
  const answers = [];
  const decider = { forwardGet: async (input) => { calls.push(input); return answers.shift(); } };
  const foreign = accessAsk({ id: 'access:ask-b', machine: BOX, title: 'on box b' });
  try {
    const { res } = configureStatusApi(api, {
      ledger,
      decider,
      hub: { merged: () => ({ at: 1, machines: [], asks: [foreign] }) },
    });
    const req = { method: 'GET', headers: {} };

    answers.push({ status: 200, payload: { ok: true, ask: { id: 'access:ask-b', state: 'decided' }, hubsConnected: 0 } });
    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'access:ask-b' }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ask.state, 'decided', 'the owner’s own answer comes back as-is');
    assert.equal(calls[0].machine, BOX);
    assert.equal(calls[0].pathname, '/api/owner-asks/status');
    assert.equal(calls[0].search, `?ref=${encodeURIComponent('access:ask-b')}`);

    // The owner's own "not found" is the truth: relayed, never turned into a hub-side 503.
    answers.push({ status: 404, payload: { ok: false, error: 'ask_not_found', ref: 'access:ask-b' } });
    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'access:ask-b' }));
    assert.equal(res.statusCode, 404);
    assert.equal(res.payload.error, 'ask_not_found');

    // An explicit machine= goes straight to the forward leg, with no cached copy to offer.
    answers.push({ status: 503, payload: { ok: false, error: 'machine_unreachable' } });
    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'access:never-seen', machine: BOX }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'machine_unreachable');
    assert.equal(res.payload.machine, BOX);
    assert.equal(res.payload.lastKnown, undefined, 'nothing to name as last-known, so nothing is invented');
    assert.equal(calls[2].machine, BOX);
    assert.equal(calls[2].search, `?ref=${encodeURIComponent('access:never-seen')}`);
  } finally {
    api._resetForTests();
  }
});

test('an unreachable owner answers 503 + lastKnown.stale from the hub cache', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  const foreign = accessAsk({ id: 'access:ask-b', machine: BOX, title: 'on box b' });
  try {
    const { res } = configureStatusApi(api, {
      ledger,
      decider: { forwardGet: async () => ({ status: 503, payload: { ok: false, error: 'machine_unreachable' } }) },
      hub: { merged: () => ({ at: 1, machines: [], asks: [foreign] }) },
    });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'access:ask-b' }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'machine_unreachable', 'the catalog’s own code, relayed');
    assert.equal(res.payload.machine, BOX);
    assert.equal(res.payload.lastKnown.stale, true);
    assert.equal(res.payload.lastKnown.from, 'hub_cache');
    assert.equal(res.payload.lastKnown.ask.id, 'access:ask-b');
    assert.equal(res.payload.lastKnown.ask.title, 'on box b', 'the cached row is what the surface shows, marked stale');

    // A THROWING transport is the machine being gone — the same 503, never a 500.
    api.configure({
      ledger,
      selfInstanceId: () => SELF,
      decider: { forwardGet: async () => { throw new Error('ECONNREFUSED'); } },
      hub: { merged: () => ({ at: 1, machines: [], asks: [foreign] }) },
      sendJsonResponse: (r, statusCode, payload) => { r.statusCode = statusCode; r.payload = payload; },
    });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'access:ask-b' }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'machine_unreachable');
    assert.equal(res.payload.lastKnown.stale, true);

    // No decider at all (the lane is half-wired): still the honest 503, never a fabricated state.
    api.configure({
      ledger,
      selfInstanceId: () => SELF,
      decider: null,
      hub: { merged: () => ({ at: 1, machines: [], asks: [foreign] }) },
      sendJsonResponse: (r, statusCode, payload) => { r.statusCode = statusCode; r.payload = payload; },
    });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'access:ask-b' }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'machine_unreachable');
  } finally {
    api._resetForTests();
  }
});

// The dev-pair finding. An
// explicit `?machine=<other>` went straight to the forward leg with NO cached copy to offer, so a
// failed forward answered a bare `machine_unreachable` even when the hub was holding the ask's row in
// its merged view. The no-`machine=` path already attaches that copy; the machine= path must too.

test('`?machine=<other>` whose forward fails still answers with the hub cache', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  const BOX_A1 = 'box-a1';
  const foreign = accessAsk({ id: 'access:ask-a1', machine: BOX_A1, title: 'on box a1' });
  try {
    const { res } = configureStatusApi(api, {
      ledger,
      decider: { forwardGet: async () => ({ status: 503, payload: { ok: false, error: 'machine_unreachable' } }) },
      hub: { merged: () => ({ at: 1, machines: [], asks: [foreign] }) },
    });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'access:ask-a1', machine: BOX_A1 }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'machine_unreachable');
    assert.equal(res.payload.machine, BOX_A1);
    assert.equal(res.payload.lastKnown.stale, true, 'the hub cache is offered for an explicit machine= too');
    assert.equal(res.payload.lastKnown.from, 'hub_cache');
    assert.equal(res.payload.lastKnown.ask.id, 'access:ask-a1');
    assert.equal(res.payload.lastKnown.ask.title, 'on box a1');

    // No merged copy for this ref -> today's bare 503 body, nothing invented.
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'access:nope-a1', machine: BOX_A1 }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'machine_unreachable');
    assert.equal(res.payload.lastKnown, undefined, 'no hub copy -> no lastKnown');
  } finally {
    api._resetForTests();
  }
});

test('a status read with waitMs resolves on the decision and disarms its bounded wait', async () => {
  const api = require('../lib/api/owner-asks');
  // No real timer anywhere: the bounded wait is the only schedule the read can arm, and it is captured
  // here by the injected timer pair, so the read's verdict is taken from the disarm and never off a wall clock.
  let armed = null;
  let armedFor = 0;
  const disarmed = [];
  const ledger = makeLedger({
    setTimeoutFn: (fn, ms) => { armed = fn; armedFor = ms; return 31; },
    clearTimeoutFn: (id) => { disarmed.push(id); },
  });
  await ledger.ready;
  ledger.observe([approvalAsk()]);
  try {
    const { res } = configureStatusApi(api, { ledger });
    const pending = api.handleOwnerAskStatus(
      { method: 'GET', headers: {} },
      res,
      statusUrl({ ref: 'approval:req-1', waitMs: 2000 }),
    );
    assert.equal(typeof armed, 'function', 'the read armed one bounded wait');
    assert.equal(armedFor, 2000, 'for exactly the waitMs it was handed');
    ledger.decided('approval:req-1', { decision: 'allow', by: 'inbox', hub: SELF, at: 4000 });
    await pending;
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ask.state, 'decided');
    assert.equal(res.payload.ask.outcome.decision, 'allow');
    assert.equal(res.payload.ask.outcome.at, 4000);
    // The decision — not the bound — is what the read resolved on: the bound came back disarmed, unfired.
    assert.deepEqual(disarmed, [31], 'the decision disarmed the wait, so the read never sat out its 2 s bound');
  } finally {
    api._resetForTests();
  }
});

test('a read that is never answered times out with the ask still pending, and waitMs=0 never waits', async () => {
  const api = require('../lib/api/owner-asks');
  let armed = null;
  const ledger = makeLedger({
    setTimeoutFn: (fn) => { armed = fn; return 1; },
    clearTimeoutFn: () => {},
  });
  await ledger.ready;
  ledger.observe([approvalAsk()]);
  try {
    const { res } = configureStatusApi(api, { ledger });
    const req = { method: 'GET', headers: {} };

    const pending = api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'approval:req-1', waitMs: 600000 }));
    assert.equal(typeof armed, 'function', 'the read armed a bounded wait');
    armed(); // the timeout fires: the answer is the CURRENT state, never a guess
    await pending;
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ask.state, 'pending');
    assert.equal(res.payload.ask.outcome, null);

    // waitMs=0 is the plain read: it arms nothing at all, so it can only have answered from the record.
    armed = null;
    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'approval:req-1', waitMs: 0 }));
    assert.equal(armed, null, 'waitMs=0 arms no timer');
    assert.equal(res.payload.ask.state, 'pending');

    // A ref nobody ever raised is not waited on at all: it is the 404, not a 10-minute hold.
    armed = null;
    await api.handleOwnerAskStatus(req, res, statusUrl({ ref: 'ffffffff', waitMs: 600000 }));
    assert.equal(res.statusCode, 404);
    assert.equal(armed, null, 'an unknown ref never burns the timeout');
  } finally {
    api._resetForTests();
  }
});

test('GET /api/owner-asks/ledger-summary answers the local summary and clamps days to 1..30', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  // A real "raised" stamp: the summary is windowed from NOW, so an epoch-1 fixture would fall outside it.
  ledger.observe([approvalAsk({ createdAt: Date.now() })]);
  ledger.decided('approval:req-1', { decision: 'allow', by: 'inbox', hub: SELF, at: 1000 });
  try {
    const { res } = configureStatusApi(api, { ledger });
    const url = new URL('http://localhost/api/owner-asks/ledger-summary');
    await api.handleOwnerAskLedgerSummary({ method: 'GET', headers: {} }, res, url);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.machine, SELF);
    assert.equal(res.payload.summary.byKind.approval.raised, 1);
    assert.equal(res.payload.summary.byKind.approval.decided, 1);
    assert.ok(res.payload.summary.sinceMs > 0, 'the default window is one day, not the whole ledger');

    url.searchParams.set('days', '999');
    await api.handleOwnerAskLedgerSummary({ method: 'GET', headers: {} }, res, url);
    assert.equal(res.statusCode, 200);
    assert.ok(res.payload.summary.sinceMs > Date.now() - 31 * 24 * 60 * 60 * 1000, 'clamped to at most 30 days');
    url.searchParams.set('days', '0');
    await api.handleOwnerAskLedgerSummary({ method: 'GET', headers: {} }, res, url);
    assert.ok(res.payload.summary.sinceMs > Date.now() - 2 * 24 * 60 * 60 * 1000, 'clamped to at least 1 day');

    // No ledger → the same honest 503 as the status read.
    api.configure({ selfInstanceId: () => SELF, ledger: null, sendJsonResponse: (r, s, p) => { r.statusCode = s; r.payload = p; } });
    await api.handleOwnerAskLedgerSummary({ method: 'GET', headers: {} }, res, new URL('http://localhost/api/owner-asks/ledger-summary'));
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.error, 'owner_asks_unavailable');
  } finally {
    api._resetForTests();
  }
});

test('(registration): the lane registers status + ledger-summary + the seen receipt', () => {
  const api = require('../lib/api/owner-asks');
  const { listRegisteredRoutes } = require('../lib/api-router');
  try {
    api.register();
    const paths = listRegisteredRoutes()
      .filter((route) => route.group === 'owner-asks')
      .map((route) => `${route.method} ${route.spec}`)
      .sort();
    assert.deepEqual(paths, [
      'GET /api/owner-asks',
      'GET /api/owner-asks/ledger-summary',
      'GET /api/owner-asks/status',
      'POST /api/owner-asks/decide',
      'POST /api/owner-asks/seen',
    ]);
    api.register(); // idempotent — the router throws on a duplicate registration
    assert.equal(listRegisteredRoutes().filter((route) => route.group === 'owner-asks').length, 5);
  } finally {
    api._resetForTests();
  }
});

// -------------------------------------------------------------------------------------------
// The SEEN RECEIPT.
// The body reader and the peer leg are injected (`readJsonRequestBody` / `decider.forwardPost`), so
// nothing here opens a port or waits on a wall clock.
// -------------------------------------------------------------------------------------------

/** Wire lib/api/owner-asks.js for a receipt: the body comes from `body`, the answer is captured. */
function configureSeenApi(api, { body, ...deps } = {}) {
  api.configure({
    selfInstanceId: () => SELF,
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, statusCode, payload) => {
      res.statusCode = statusCode;
      res.payload = payload;
    },
    ...deps,
  });
}

// The forwarding decision: a hub's forward is admitted only as a PROVEN pool caller whose Ed25519
// signature named an OWNER machine (`isOwnerMachine`, lib/peer-sign.js) — `ownerAuthOf` branch (c). The
// self-id test seam lives in the LEAF (lib/peer-sign.js), so this fixture names the reporting hub the
// owner machine without touching the roster or pulling in the roster/db closure (the same seam
// tests/grant-card.01/02 use). Set at LOAD, not in a `before` hook: `isOwnerMachine` is read by the
// very first forwarded-shape test, and a module-level call leaves nothing to ordering.
const peerSign = require('../lib/peer-sign');
const OWNER_HUB = 'hub-z';
peerSign._setProbeSelfInstanceIdForTests(() => OWNER_HUB);
test.after(() => peerSign._setProbeSelfInstanceIdForTests(null));

/** The peer-control principal a hub's forward arrives as: the PROVEN hub principal the auth wall
 *  records after it verifies the Ed25519 signature (`lib/program/owner-auth.js` branch (c)). */
function peerRequest(hub) {
  return {
    method: 'POST',
    url: '/api/owner-asks/seen',
    headers: { 'x-ctm-owner-assert': hub },
    ctmAuth: {
      authenticated: true, isLoopback: false, source: 'machine-pool',
      proven: true, provenInstanceId: hub, keyid: hub,
    },
  };
}

test('a hub page posts once — its own items to the ledger, other machines one forward each', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk({ id: 'approval:self-1' })]);
  const forwards = [];
  const decider = {
    forwardPost: async (input) => { forwards.push(input); return { status: 200, payload: { ok: true, accepted: 2 } }; },
  };
  try {
    configureSeenApi(api, {
      ledger, decider, machineNameFor: (machine) => (machine === SELF ? 'Hub A' : ''),
      body: {
        surface: 'pill',
        items: [
          { machine: SELF, id: 'approval:self-1' },
          { machine: BOX, id: 'approval:box-1' },
          { machine: BOX, id: 'approval:box-2' },
        ],
      },
    });
    const res = {};
    await api.handleOwnerAskSeen({ method: 'POST', headers: {} }, res, null);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, { ok: true, accepted: 1, forwarded: { [BOX]: 'ok' } });
    assert.equal(forwards.length, 1, 'ONE forward per machine, never one per item');
    assert.equal(forwards[0].machine, BOX);
    assert.equal(forwards[0].pathname, '/api/owner-asks/seen');
    assert.equal(forwards[0].timeoutMs, 5000, 'the forward is bounded at 5 s');
    assert.deepEqual(forwards[0].body,
      { surface: 'pill', ids: ['approval:box-1', 'approval:box-2'], hub: SELF, hubName: 'Hub A' });
    const entry = ledger.get('approval:self-1');
    assert.deepEqual(entry.seen.map((row) => [row.hub, row.hubName, row.surface]),
      [[SELF, 'Hub A', 'pill']], 'the local surface is recorded against this machine');
  } finally {
    api._resetForTests();
  }
});

test('the OWNING machine accepts a forwarded receipt from a peer and records hub + surface', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk({ id: 'approval:self-1' })]);
  try {
    configureSeenApi(api, {
      ledger,
      body: { surface: 'panel', ids: ['approval:self-1', 'approval:never-raised'], hub: 'hub-z', hubName: 'Hub Z' },
    });
    const res = {};
    await api.handleOwnerAskSeen(peerRequest('hub-z'), res, null);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, { ok: true, accepted: 1, forwarded: {} });
    const entry = ledger.get('approval:self-1');
    assert.deepEqual(entry.seen.map((row) => [row.hub, row.hubName, row.surface]),
      [['hub-z', 'Hub Z', 'panel']], 'the hub that DISPLAYED it is the one recorded');
    assert.equal(entry.state, 'pending', 'a receipt is bookkeeping: it never changes the ask');
  } finally {
    api._resetForTests();
  }
});

test('an old box answers 404 — `unsupported`, logged once per machine per boot', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk({ id: 'approval:self-1' })]);
  const decider = { forwardPost: async () => ({ status: 404, payload: { ok: false, error: 'not_found' } }) };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    configureSeenApi(api, {
      ledger, decider, machineNameFor: () => '',
      body: { surface: 'phone', items: [{ machine: BOX, id: 'approval:box-1' }] },
    });
    const first = {};
    await api.handleOwnerAskSeen({ method: 'POST', headers: {} }, first, null);
    assert.deepEqual(first.payload, { ok: true, accepted: 0, forwarded: { [BOX]: 'unsupported' } });
    const second = {};
    await api.handleOwnerAskSeen({ method: 'POST', headers: {} }, second, null);
    assert.deepEqual(second.payload, { ok: true, accepted: 0, forwarded: { [BOX]: 'unsupported' } });
    assert.equal(warnings.filter((line) => line.includes('seen receipts unsupported')).length, 1,
      'one line per machine per boot, not one per receipt');
  } finally {
    console.warn = original;
    api._resetForTests();
  }
});

test('an unknown id is `accepted: 0` with no ledger row, and an unknown surface takes nothing', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk({ id: 'approval:self-1' })]);
  try {
    configureSeenApi(api, {
      ledger, decider: { forwardPost: async () => ({ status: 200, payload: { ok: true } }) },
      body: { surface: 'pill', items: [{ machine: SELF, id: 'approval:never-raised' }, { machine: SELF, id: '' }] },
    });
    const res = {};
    await api.handleOwnerAskSeen({ method: 'POST', headers: {} }, res, null);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, { ok: true, accepted: 0, forwarded: {} });
    assert.equal(ledger.get('approval:never-raised'), null, 'no row for an id this machine never raised');
    assert.deepEqual(ledger.get('approval:self-1').seen, [], 'and nothing was recorded against the known one');

    // The ledger's own SEEN_SURFACES gate: an unknown surface is accepted 0, never stored under a name
    // the status read cannot interpret.
    configureSeenApi(api, {
      ledger, decider: { forwardPost: async () => ({ status: 200, payload: { ok: true } }) },
      body: { surface: 'hologram', items: [{ machine: SELF, id: 'approval:self-1' }] },
    });
    const bad = {};
    await api.handleOwnerAskSeen({ method: 'POST', headers: {} }, bad, null);
    assert.deepEqual(bad.payload, { ok: true, accepted: 0, forwarded: {} });
    assert.deepEqual(ledger.get('approval:self-1').seen, []);
  } finally {
    api._resetForTests();
  }
});

test('a non-peer-control caller cannot submit the forwarded shape, and an unwired lane is 503', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk({ id: 'approval:self-1' })]);
  try {
    configureSeenApi(api, {
      ledger,
      body: { surface: 'panel', ids: ['approval:self-1'], hub: 'hub-z', hubName: 'Hub Z' },
    });
    const res = {};
    await api.handleOwnerAskSeen({ method: 'POST', headers: {} }, res, null);
    assert.equal(res.statusCode, 403, 'a browser may not write a receipt in another hub’s name');
    assert.equal(res.payload.error, 'owner_required');
    assert.deepEqual(ledger.get('approval:self-1').seen, []);

    configureSeenApi(api, { body: { surface: 'pill', items: [] } });
    const off = {};
    await api.handleOwnerAskSeen({ method: 'POST', headers: {} }, off, null);
    assert.equal(off.statusCode, 503);
    assert.equal(off.payload.error, 'owner_asks_unavailable');
  } finally {
    api._resetForTests();
  }
});

test('every machine is dialled CONCURRENTLY — N unreachable boxes do not cost N x 5 s', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk({ id: 'approval:self-1' })]);
  const BOX_ONE = 'box-b1';
  const BOX_TWO = 'box-b2';
  // A transport whose dials hang until the test releases them, so "have both started before either
  // resolved?" is answered without a wall clock: the handler is invoked, one macrotask tick is drained,
  // and only then are the dials released.
  const dials = [];
  const release = [];
  const decider = {
    forwardPost: (input) => {
      dials.push(input.machine);
      return new Promise((resolve) => release.push(() => resolve({ status: 200, payload: { ok: true } })));
    },
  };
  try {
    configureSeenApi(api, {
      ledger, decider, machineNameFor: (machine) => (machine === SELF ? 'Hub A' : ''),
      body: {
        surface: 'panel',
        items: [
          { machine: SELF, id: 'approval:self-1' },
          { machine: BOX_ONE, id: 'approval:box-1' },
          { machine: BOX_ONE, id: 'approval:box-2' },
          { machine: BOX_TWO, id: 'approval:box-3' },
        ],
      },
    });
    const res = {};
    const handler = api.handleOwnerAskSeen({ method: 'POST', headers: {} }, res, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(dials, [BOX_ONE, BOX_TWO], 'both machines are in flight before either dial resolves');
    assert.equal(release.length, 2, 'exactly ONE dial per machine, even with two items for one of them');
    for (const free of release) free();
    await handler;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload,
      { ok: true, accepted: 1, forwarded: { [BOX_ONE]: 'ok', [BOX_TWO]: 'ok' } });
  } finally {
    api._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The status read NAMES where the
// owner is. `ownerActiveOn` is derived from the SAME rule the delivery router uses, so the read can
// never disagree with the fan-out order; a stale / absent / disabled presence answers null.
// ---------------------------------------------------------------------------------------------

/** A presence view as lib/owner-presence.js#view() shapes one (only the fields the read consults). */
function presenceViewFor({ instanceId, kind = 'web', state = 'active', confidence = 'local', inputAgeMs = 1000, at = 5_000_000 } = {}) {
  return {
    at,
    self: { instanceId: 'box-c3', displayName: null },
    active: {
      machine: { instanceId, displayName: 'Hub B' },
      surface: { surfaceId: 'surface-1', kind, door: 'loopback' },
      state,
      inputAgeMs,
      confidence,
    },
    surfaces: [],
  };
}

test('a local status read names where the owner is (ownerActiveOn) when presence is fresh', async () => {
  const api = require('../lib/api/owner-asks');
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk()]);
  try {
    const { res } = configureStatusApi(api, {
      ledger,
      machineNameFor: (machineId) => (machineId === 'hub-b2' ? 'Hub B' : machineId === SELF ? 'Hub A' : ''),
      presenceView: () => presenceViewFor({ instanceId: 'hub-b2', inputAgeMs: 1000, at: 5_000_000 }),
    });
    await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'approval:req-1' }));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload.ownerActiveOn, {
      machine: 'hub-b2',
      machineName: 'Hub B',
      kind: 'web',
      lastOwnerInputAt: 4_999_000,
    });
  } finally {
    api._resetForTests();
  }
});

test('ownerActiveOn is null for every presence failure shape (stale / disabled / absent / unknown kind)', async () => {
  const api = require('../lib/api/owner-asks');
  const cases = {
    'no view': () => null,
    'disabled': () => ({ disabled: true }),
    'stale confidence': () => presenceViewFor({ instanceId: 'hub-b2', confidence: 'stale' }),
    'unknown surface kind': () => presenceViewFor({ instanceId: 'hub-b2', kind: 'watch' }),
    'a throwing seam': () => { throw new Error('presence runtime down'); },
  };
  for (const [name, presenceView] of Object.entries(cases)) {
    const ledger = makeLedger();
    await ledger.ready;
    ledger.observe([approvalAsk()]);
    try {
      const { res } = configureStatusApi(api, { ledger, machineNameFor: () => 'Hub B', presenceView });
      await api.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, statusUrl({ ref: 'approval:req-1' }));
      assert.equal(res.statusCode, 200, name);
      assert.equal(res.payload.ownerActiveOn, null, `${name}: the owner is nowhere known`);
    } finally {
      api._resetForTests();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The BOOT WIRING. lib/owner-asks.js no longer requires lib/owner-route.js
// (DI: the ask module is one of the most widely-reached files in the tree, so requiring the router
// there dragged its forward closure over the 25 % test-reach line, tools/test-reach-lint.js). The boot
// (`bootOwnerAsks`) is now the ONE place the real router is joined to the outbox — so it must be
// pinned here. This boots the REAL `bootOwnerAsks` with a stub `S` and injects ONLY a presence VIEW
// (never a router): the owner-active hub is served first, which can only happen if boot handed the
// outbox the REAL `ownerRouteTargets`.
// ---------------------------------------------------------------------------------------------

/** A hub CONTROL socket as the fan-out sees one (`peerLink==='control'`, authenticated peer id). */
function bootHubSocket(instanceId, label) {
  return {
    peerLink: 'control',
    readyState: 1,
    auth: { authenticated: true, scopes: [PEER_CONTROL_SCOPE], peerInstanceId: instanceId },
    sent: [],
    label,
  };
}

/**
 * `bootOwnerAsks` ends by registering the lane's routes. An earlier test in THIS file has already
 * registered them in the process-wide router, so the boot's `register()` would hit the router's
 * duplicate check while this module's `_registered` guard is false (an earlier `_resetForTests`). Flip
 * the guard the way `register()` itself does (it sets `_registered` before the router call throws), so
 * the boot's own registration is the idempotent no-op it is in production.
 */
function preRegisterLane(api) {
  try {
    api.register();
  } catch (err) {
    assert.match(String((err && err.message) || err), /duplicate exact route registration/,
      'only the shared router already holding this lane is tolerated');
  }
}

test('boot wiring: bootOwnerAsks hands the outbox the REAL ownerRouteTargets (owner-active hub first)', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const api = require('../lib/api/owner-asks');
  const { ownerRouteTargets } = require('../lib/owner-route');
  const { waitFor } = require('../../../tools/wait-for.js');

  // The seam boot spreads into the outbox is the real router itself — not a copy, not a stub.
  assert.equal(api.ownerAskOutboxRoutingDeps().routeTargets, ownerRouteTargets,
    'the boot seam carries lib/owner-route.js#ownerRouteTargets itself');

  const prevDataDir = process.env.CTM_DATA_DIR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-asks-boot-wiring-'));
  const order = [];
  const hubA = bootHubSocket('hub-a1', 'hub-a1');
  const hubSelf = bootHubSocket('box-c3', 'box-c3'); // this machine — where the owner is active
  const S = {
    hubBridge: { selfIdentity: () => ({ instanceId: 'box-c3', displayName: 'Box C' }) },
    wss: { clients: new Set([hubA, hubSelf]) },
    mobileNotifications: null,
    hubBridgeAccess: {},
    dbModule: {},
    _approvalAttentionRuntime: { frame: () => null },
    _runtimeApprovalExecutor: { execute: () => null },
  };
  process.env.CTM_DATA_DIR = dataDir;
  try {
    preRegisterLane(api);
    const booted = api.bootOwnerAsks(S, {
      waitState: null,
      wsOutbound: { _wsSend: (ws, json) => { order.push(ws.label); ws.sent.push(JSON.parse(json)); } },
      handleMemda: { sendJsonResponse: () => {}, readJsonRequestBody: () => {} },
      // The ONLY override: the presence VIEW seam. `routeTargets` always comes from the boot seam.
      presenceView: () => presenceViewFor({ instanceId: 'box-c3' }),
    });
    assert.equal(booted, true, 'the lane booted');
    S.ownerAskOutbox.markDirty('attention');
    // The debounce is 250 ms; the helper's own hang guard bounds a genuine hang, so no literal
    // timeoutMs here (a short literal would hide a genuine hang).
    await waitFor(() => order.length >= 2, { label: 'boot-wired fan-out' });
  } finally {
    api.stopOwnerAsks(S);
    api._resetForTests();
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.deepEqual(order, ['box-c3', 'hub-a1'], 'the boot-wired router serves the owner-active hub first');
  assert.equal(hubA.sent.length, 1, 'hub A still received the frame (never only)');
  assert.equal(hubSelf.sent.length, 1, 'the owner-active hub received the frame');
  assert.equal(hubA.sent[0].seq, hubSelf.sent[0].seq, 'both hubs got the SAME frame — nothing was split');
});

/** The same real boot with presence UNAVAILABLE (a null view) keeps today's order exactly. */
test('boot wiring: a null presence view leaves the boot-wired fan-out in today\'s order', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const api = require('../lib/api/owner-asks');
  const { waitFor } = require('../../../tools/wait-for.js');

  const prevDataDir = process.env.CTM_DATA_DIR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-asks-boot-null-'));
  const order = [];
  const hubA = bootHubSocket('hub-a1', 'hub-a1');
  const hubB = bootHubSocket('hub-b2', 'hub-b2');
  const S = {
    hubBridge: { selfIdentity: () => ({ instanceId: 'box-c3', displayName: 'Box C' }) },
    wss: { clients: new Set([hubA, hubB]) },
    mobileNotifications: null,
    hubBridgeAccess: {},
    dbModule: {},
    _approvalAttentionRuntime: { frame: () => null },
    _runtimeApprovalExecutor: { execute: () => null },
  };
  process.env.CTM_DATA_DIR = dataDir;
  try {
    preRegisterLane(api);
    api.bootOwnerAsks(S, {
      waitState: null,
      wsOutbound: { _wsSend: (ws, json) => { order.push(ws.label); ws.sent.push(JSON.parse(json)); } },
      handleMemda: { sendJsonResponse: () => {}, readJsonRequestBody: () => {} },
      presenceView: () => null,
    });
    S.ownerAskOutbox.markDirty('attention');
    await waitFor(() => order.length >= 2, { label: 'boot-wired fan-out (no view)' });
  } finally {
    api.stopOwnerAsks(S);
    api._resetForTests();
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.deepEqual(order, ['hub-a1', 'hub-b2'], 'no presence: today\'s order, exactly');
  assert.equal(hubA.sent.length, 1, 'hub A still received the frame');
  assert.equal(hubB.sent.length, 1, 'hub B still received the frame');
});
