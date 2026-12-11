'use strict';
// @test-inputs: ../lib/owner-asks.js ../lib/owner-asks-decide.js ../lib/api/owner-asks.js ../lib/hub-bridge-access.js ../lib/hub-bridge-browser-access.js ../lib/chrome-door/policy.js ../lib/owner-asks-decide-attested.js ../lib/program/owner-auth.js

// Owner Allow is never a no-op.
//
// THE CONTRACT TEST: for every access tier (read, exec, browser with toolTier
// observe/act/developer, and a browser ask that came from a WORKER), the ask is built through the
// REAL producer (`lib/owner-asks.js` `accessAsks`), the REAL store (`lib/hub-bridge-access.js` — a
// temp data dir, an injected clock) and the REAL decide route (`lib/owner-asks-decide.js`), and the
// test asserts
//
//   (a) `ok:true` ⇔ the post-condition holds (the grant is really live for that session),
//   (b) the pending row is cleared,
//   (c) `lib/chrome-door/policy.js` `decideCall` for the ask's OWN tool + origin now ALLOWS.
//
// THE INCIDENT IT PINS (the regression proof): before the fix the browser branch of
// `_decideAccess` called `grantGrants({machineId, callerSessionId, tier:'browser', ttlSec, always})`
// with no `origins`/`mode`; `normalizeBrowserFields` turned that into `{origins:[], mode:'observe'}`,
// nothing was cleared, the route answered `{ok:true}`, and the session's next `new_page` was refused
// `chrome_mode_observe_only` with no new ask. Every assertion below is made against the real modules,
// never a stub of the thing under test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
const ownerAsks = require('../lib/owner-asks');
const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const policy = require('../lib/chrome-door/policy');

const MACHINE = 'box-instance-1';
const MACHINE_NAME = 'Box A Box';
const SESSION = 'session-aaaa-1111';
const LEAD = 'session-bbbb-2222';
const WORKER = 'session-cccc-3333';
const GITHUB = 'https://github.com';
const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });

let tmpRoot = '';
let clock = 1_700_000_000_000;
let uuidSeq = 0;
let hints = [];

/** The store's deps: a temp data dir, an injected clock, a recorded owner-ask hint. */
function makeDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    broadcast: () => {},
    // The SAME dep the boot wiring (server/init/13.js) hands the store, recorded instead of sent.
    onPendingChange: (reason) => hints.push(reason),
    ...overrides,
  };
}

/** The item the inbox renders for a pending row — the REAL producer, never a hand-built ref. */
function asksFromStore() {
  return ownerAsks.accessAsks({ listPending: () => access.listPending(), machine: MACHINE, machineName: MACHINE_NAME });
}

/**
 * The decider the boot wiring builds (lib/api/owner-asks.js `bootOwnerAsks`), with the REAL store
 * behind every reader: `grantGrants` writes, `browserGrantFor`/`tierGrantLive` verify.
 */
function makeDecider(overrides = {}) {
  return createOwnerAskDecider({
    selfInstanceId: () => MACHINE,
    ownerAuthOf: () => ({ ok: true, client: 'browser:cors' }),
    localSnapshot: () => ({ machine: MACHINE, asks: asksFromStore() }),
    grantGrants: (input) => access.grantGrants(input),
    browserGrantFor: (machineId, sessionId) => access.browserGrantFor(machineId, sessionId),
    tierGrantLive: (machineId, sessionId, tier) => access.tierGrantLive(machineId, sessionId, tier),
    denyPending: (pendingId) => access.denyPending(pendingId),
    // The decider's own clock, read only for the audit line's `ms` — the SAME injected
    // clock this file gives the store, so a decide takes 0 ms and its line is deterministic.
    now: () => clock,
    ...overrides,
  });
}

/** The owner's click, from an item the producer just framed. */
async function clickAllow(ask, decider = makeDecider()) {
  const answer = await decider.decide({ req: REQ, body: { machine: MACHINE, id: ask.id, decision: 'allow' } });
  return answer;
}

/** One real browser ask in the real store, returning the row it recorded. */
function seedBrowserAsk({ callerSessionId = SESSION, leadSessionId = null, origin = GITHUB, tool = 'new_page', toolTier = 'act' } = {}) {
  return access.requestBrowserPending({
    machineId: MACHINE, machineName: MACHINE_NAME, callerSessionId, leadSessionId, origin, tool, toolTier,
  });
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-allow-effect-'));
});

test.beforeEach(async () => {
  clock = 1_700_000_000_000;
  uuidSeq = 0;
  hints = [];
  // The audit sink is FIRE-AND-FORGET (a failed write never fails the op it describes), so
  // a previous test's last lines can still be queued when its test ends. Flush them BEFORE the wipe,
  // or they would land in this test's file (and this test's rows in the next one).
  await access.flushAudit();
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  access._resetForTests();
  access.configure(makeDeps());
});

// ---------------------------------------------------------------------------------------------
// The incident: an inbox Allow on a browser ask grants the ask's origin
// ---------------------------------------------------------------------------------------------

test('Allow on a browser ask grants {origins:[github], mode:act}, clears the row, carries granted', async () => {
  const row = seedBrowserAsk();
  assert.ok(row && row.id, 'the store recorded a real browser ask');
  const [ask] = asksFromStore();
  // The ref carries the facts the Allow needs — proof the producer, not the test,
  // put them there. A browser ref holds ONLY origin/toolTier/leadSessionId (no `kind`, no `tool`);
  // `leadSessionId` is null when the ask names no lead. The ref also carries `doorAsk` (a chrome-door row).
  assert.deepEqual(ask.ref, {
    pendingId: row.id,
    tier: 'browser',
    callerMachine: MACHINE,
    callerSessionId: SESSION,
    openSessionId: SESSION,
    source: '',
    lane: '',
    doorAsk: true,
    origin: GITHUB,
    toolTier: 'act',
    leadSessionId: null,
  });

  const answer = await clickAllow(ask);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload.granted, {
    tier: 'browser', origins: [GITHUB], mode: 'act', developer: false, ttlSec: 3600, sessionId: SESSION,
  }, 'the answer names what was granted');

  const grant = access.browserGrantFor(MACHINE, SESSION);
  assert.ok(grant, 'the session holds a live browser grant');
  assert.deepEqual(grant.origins, [GITHUB]);
  assert.equal(grant.mode, 'act');
  assert.equal(grant.developer, false);
  assert.equal(access.listPending().length, 0, 'the pending row is cleared');
});

test('policy.decideCall for new_page on github.com ALLOWS after the decide (fails before the fix)', async () => {
  // Before the decide the session is refused — the same refusal the incident saw, for the reason the
  // incident saw (no grant at all, then the empty observe grant).
  const before = policy.decideCall({ grant: access.browserGrantFor(MACHINE, SESSION), tool: 'new_page', args: { url: GITHUB }, sessionId: SESSION, now: clock });
  assert.equal(before.allow, false);
  assert.equal(before.code, 'chrome_grant_required');

  const row = seedBrowserAsk();
  const [ask] = asksFromStore();
  assert.ok(row.id);
  assert.equal((await clickAllow(ask)).status, 200);

  const after = policy.decideCall({
    grant: access.browserGrantFor(MACHINE, SESSION), tool: 'new_page', args: { url: GITHUB }, sessionId: SESSION, now: clock,
  });
  assert.equal(after.allow, true, `new_page on ${GITHUB} is allowed: ${JSON.stringify(after)}`);
  assert.equal(after.tier, 'act');
  assert.equal(after.origin, GITHUB);
});

test('an observe-tier ask grants observe; a developer-tier ask needs the card', async () => {
  seedBrowserAsk({ tool: 'take_snapshot', toolTier: 'observe' });
  const observe = await clickAllow(asksFromStore()[0]);
  assert.equal(observe.status, 200);
  assert.equal(observe.payload.granted.mode, 'observe');
  assert.equal(observe.payload.granted.developer, false);

  // The inbox never grants developer mode, so a developer-tier ask is
  // refused `409 browser_ask_needs_card` and nothing at all is written — not even an act grant.
  access._resetForTests();
  access.configure(makeDeps());
  seedBrowserAsk({ origin: 'https://example.com', tool: 'evaluate_script', toolTier: 'developer' });
  const developer = await clickAllow(asksFromStore()[0]);
  assert.equal(developer.status, 409);
  assert.deepEqual(developer.payload, { ok: false, error: 'browser_ask_needs_card' });
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null, 'the developer ask wrote no grant');
  assert.equal(access.listPending().length, 1, 'and its row is left for the card to answer');
});

test('a browser ask with no recorded tool tier is granted act', async () => {
  // Only `observe` gets observe; an empty/unknown tier is the act the ask's own tool needs.
  seedBrowserAsk({ tool: 'new_page', toolTier: '' });
  const [ask] = asksFromStore();
  assert.equal(ask.ref.toolTier, '');
  const answer = await clickAllow(ask);
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.granted.mode, 'act', 'unknown tier → act');
  assert.equal(access.browserGrantFor(MACHINE, SESSION).mode, 'act');
});

// ---------------------------------------------------------------------------------------------
// A worker's ask is answered at its LEAD, and the worker's derived grant covers the origin
// ---------------------------------------------------------------------------------------------

test('a worker’s browser ask grants at the lead and re-derives the worker’s own grant', async () => {
  const row = seedBrowserAsk({ callerSessionId: WORKER, leadSessionId: LEAD });
  const [ask] = asksFromStore();
  assert.equal(ask.ref.callerSessionId, WORKER);
  assert.equal(ask.ref.leadSessionId, LEAD, 'carries the lead the answer is written to');

  const answer = await clickAllow(ask);
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.granted.sessionId, LEAD, 'the grant lands on the lead');

  const leadGrant = access.browserGrantFor(MACHINE, LEAD);
  assert.ok(leadGrant && leadGrant.origins.includes(GITHUB));
  assert.equal(leadGrant.mode, 'act');

  const workerGrant = access.browserGrantFor(MACHINE, WORKER);
  assert.ok(workerGrant, 'the worker’s grant was re-derived from the lead’s in the same call');
  assert.ok(workerGrant.origins.includes(GITHUB));
  assert.equal(workerGrant.mode, 'act');
  assert.equal(workerGrant.leadSessionId, LEAD);
  assert.equal(access.listPending().length, 0);
  assert.ok(row.id);
});

// ---------------------------------------------------------------------------------------------
// A browser ask with no origin is refused, and nothing is written
// ---------------------------------------------------------------------------------------------

test('a browser ask with no origin → 400 browser_ask_origin_missing and no grant is written', async () => {
  // An older box's row: `kind:'browser'` with no origin. It reaches the decider through the REAL
  // producer, exactly as the inbox frames it — so `ref.origin` is genuinely ''.
  const legacy = {
    id: 'legacy-row-1', machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', kind: 'browser',
    op: 'mcp.list', summary: 'mcp.list', at: clock,
  };
  const asks = ownerAsks.accessAsks({ listPending: () => [legacy], machine: MACHINE, machineName: MACHINE_NAME });
  assert.equal(asks[0].ref.origin, '');
  assert.equal(asks[0].ref.tier, 'browser');

  const answer = await clickAllow(asks[0], makeDecider({ localSnapshot: () => ({ machine: MACHINE, asks }) }));
  assert.equal(answer.status, 400);
  assert.deepEqual(answer.payload, { ok: false, error: 'browser_ask_origin_missing' });
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null, 'nothing was written');
  assert.deepEqual(access.listGrants(), [], 'no grant row exists at all');
});

// ---------------------------------------------------------------------------------------------
// The post-condition: an uneffective grant is never an ok:true
// ---------------------------------------------------------------------------------------------

test('a browser grant that is not live → 500 grant_not_effective, never ok', async () => {
  seedBrowserAsk();
  const [ask] = asksFromStore();
  const answer = await clickAllow(ask, makeDecider({ browserGrantFor: () => null }));
  assert.equal(answer.status, 500);
  assert.equal(answer.payload.ok, false);
  assert.equal(answer.payload.error, 'grant_not_effective');
  assert.match(answer.payload.detail, /no live browser grant/);
});

test('a live grant that does not cover the ask (origin, then mode) → 500 grant_not_effective', async () => {
  seedBrowserAsk();
  const live = (grant) => makeDecider({ browserGrantFor: () => grant });
  const askFor = (origin) => asksFromStore().find((item) => item.ref.origin === origin);

  const otherOrigin = await clickAllow(askFor(GITHUB), live({ origins: ['https://example.com'], mode: 'act', developer: false, expiresAt: clock + 60_000 }));
  assert.equal(otherOrigin.status, 500);
  assert.equal(otherOrigin.payload.error, 'grant_not_effective');
  assert.match(otherOrigin.payload.detail, /does not include https:\/\/github\.com/);

  seedBrowserAsk({ origin: 'https://mode.example' });
  const observeOnly = await clickAllow(askFor('https://mode.example'), live({ origins: ['https://mode.example'], mode: 'observe', developer: false, expiresAt: clock + 60_000 }));
  assert.equal(observeOnly.status, 500);
  assert.match(observeOnly.payload.detail, /observe-only/);
});

test('a read/exec grant that is not live → 500 grant_not_effective', async () => {
  access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', op: 'exec', args: { command: 'npm test' } });
  const [ask] = asksFromStore();
  const answer = await clickAllow(ask, makeDecider({ tierGrantLive: () => false }));
  assert.equal(answer.status, 500);
  assert.equal(answer.payload.ok, false);
  assert.equal(answer.payload.error, 'grant_not_effective');
  assert.match(answer.payload.detail, /no live exec grant/);
});

// ---------------------------------------------------------------------------------------------
// read/exec are unchanged (the payload gains `granted`)
// ---------------------------------------------------------------------------------------------

test('a read/exec allow is unchanged — session-scoped, 3600 s, tier grant live — and reports granted', async () => {
  const raised = access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', op: 'exec', args: { command: 'npm test' } });
  assert.equal(raised.allow, false);
  const [ask] = asksFromStore();
  assert.equal(ask.ref.tier, 'exec');
  // + the four original keys, the open target and the other markers,
  // plus the provenance flag (false for every non-door row).
  assert.deepEqual(Object.keys(ask.ref).sort(), ['callerMachine', 'callerSessionId', 'doorAsk', 'lane', 'openSessionId', 'pendingId', 'source', 'tier']);
  assert.equal(ask.ref.doorAsk, false);

  const answer = await clickAllow(ask);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, {
    ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'exec', ttlSec: 3600, sessionId: SESSION },
  });
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'exec'), true);
  assert.equal(access.listPending().length, 0);
});

test('a read ask keeps its own tier, and its granted row names it', async () => {
  access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', op: 'session.read', args: { ref: 'sess-1' } });
  const [ask] = asksFromStore();
  const answer = await clickAllow(ask);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload.granted, { tier: 'read', ttlSec: 3600, sessionId: SESSION });
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'read'), true);
});

test('the deny path is untouched — denyPending(pendingId), no grant written', async () => {
  const row = seedBrowserAsk();
  const [ask] = asksFromStore();
  const answer = await makeDecider().decide({ req: REQ, body: { machine: MACHINE, id: ask.id, decision: 'deny' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, { ok: true, state: 'resolved', decision: 'deny' });
  assert.equal(access.listPending().length, 0);
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null);
  assert.ok(row.id);
});

// ---------------------------------------------------------------------------------------------
// The owner clicks "Always for this session" on a read/exec ask. `grantGrants` writes a
// DURABLE trust-file row and NO TTL row, so the post-condition — which read only the two TTL rows —
// answered `500 grant_not_effective` for a grant that was in fact in force (the incident: the inbox
// renders it "Allowed, but it didn't take effect — open the session and retry").
// `tierGrantLive` is the GATE'S OWN predicate (two TTL rows + two durable rows), so decide() and the
// post-condition cannot drift again; the meta-test below pins that agreement over the matrix.
// ---------------------------------------------------------------------------------------------

/** The owner's "Always for this session" click on a read/exec ask — the inbox's own body shape. */
function clickAlwaysAllow(ask, decider = makeDecider()) {
  return decider.decide({ req: REQ, body: { machine: MACHINE, id: ask.id, decision: 'allow', always: true } });
}

test('an "Always" Allow on an exec ask is effective — 200, the durable row is live, and the gate passes (fails before the fix)', async () => {
  access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', op: 'exec', args: { command: 'npm test' } });
  const [ask] = asksFromStore();
  assert.equal(ask.ref.tier, 'exec');

  const answer = await clickAlwaysAllow(ask);
  assert.equal(answer.status, 200, `an "Always" Allow must be honoured, got ${JSON.stringify(answer)}`);
  assert.equal(answer.payload.ok, true);
  assert.equal(answer.payload.granted.tier, 'exec');
  assert.equal(access.listPending().length, 0, 'the pending row the Allow answered is consumed');
  // The write really is DURABLE — a trust-file row, NOT a TTL row. That is exactly what the
  // post-condition (reading only the TTL rows) missed.
  assert.deepEqual(
    access.readTrust().grants,
    [{ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', at: clock }],
    'the durable row landed in the trust file, the source of truth for durable rows',
  );
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'exec'), true, 'the post-condition reads the gate\'s own predicate');
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', op: 'exec', args: { command: 'npm test' } }),
    { allow: true, via: 'grant' },
    'and the gate itself now allows through the durable row',
  );
});

test('an "Always" Allow on a read ask is effective too — 200, the durable row is live, and the gate passes', async () => {
  access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', op: 'session.read', args: { ref: 'sess-1' } });
  const [ask] = asksFromStore();
  assert.equal(ask.ref.tier, 'read');

  const answer = await clickAlwaysAllow(ask);
  assert.equal(answer.status, 200, `an "Always" Allow must be honoured, got ${JSON.stringify(answer)}`);
  assert.equal(answer.payload.ok, true);
  assert.equal(answer.payload.granted.tier, 'read');
  assert.equal(access.listPending().length, 0, 'the pending row the Allow answered is consumed');
  assert.deepEqual(
    access.readTrust().grants,
    [{ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', at: clock }],
    'the durable row landed in the trust file',
  );
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'read'), true, 'the post-condition reads the gate\'s own predicate');
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', op: 'session.read', args: { ref: 'sess-1' } }),
    { allow: true, via: 'grant' },
    'and the gate itself now allows through the durable row',
  );
});

// THE META-TEST: the gate predicate and the Allow post-condition are ONE function. Over the
// full matrix {TTL, durable} × {session, '*'} × {read, exec} (plus a no-grant case), each case runs on
// a clean store (`beforeEach` resets it), and asserts
//   access.tierGrantLive(M, SESSION, t) === (access.decide({... tier: t ...}).via === 'grant').
// A future lookup added to one side and not the other fails this test.
const MATRIX_MECHANISMS = [
  { name: 'TTL', grant: (tier, scope) => access.grantGrants({ machineId: MACHINE, callerSessionId: scope, tier, ttlSec: 3600 }) },
  { name: 'durable', grant: (tier, scope) => access.grantGrants({ machineId: MACHINE, callerSessionId: scope, tier, always: true }) },
];
for (const mechanism of MATRIX_MECHANISMS) {
  for (const scope of [SESSION, '*']) {
    for (const tier of ['read', 'exec']) {
      test(`a ${mechanism.name} ${scope === '*' ? "'*'" : 'session'}-scoped ${tier} grant — tierGrantLive agrees with decide()`, async () => {
        // Query with S = SESSION. A '*' grant is machine-wide, so it covers SESSION through the second
        // lookup on BOTH sides — the point of the meta-test.
        const query = (wanted) => access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: wanted, op: 'exec', args: { command: 'x' } });
        await mechanism.grant(tier, scope);
        const gate = query(tier);
        assert.equal(gate.via, 'grant', `the ${mechanism.name} ${tier} grant is live for the gate`);
        assert.equal(access.tierGrantLive(MACHINE, SESSION, tier), true, `and the post-condition agrees for ${tier}`);
        assert.equal(access.tierGrantLive(MACHINE, SESSION, tier), gate.via === 'grant', 'one predicate, two callers');
        // Only exec implies read. A read query against an exec grant must be true on BOTH sides.
        if (tier === 'exec') {
          const readGate = query('read');
          assert.equal(readGate.via, 'grant', 'exec covers read at the gate');
          assert.equal(access.tierGrantLive(MACHINE, SESSION, 'read'), true, 'exec covers read in the post-condition too');
          assert.equal(access.tierGrantLive(MACHINE, SESSION, 'read'), readGate.via === 'grant', 'and they still agree');
        }
      });
    }
  }
}

test('with no grant at all, neither the gate nor the post-condition reports a grant', () => {
  const gate = access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', op: 'exec', args: { command: 'x' } });
  assert.notEqual(gate.via, 'grant', 'an unbacked call raises an ask, never `via:grant`');
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'exec'), false);
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'exec'), gate.via === 'grant', 'both say "no grant"');
});

// ---------------------------------------------------------------------------------------------
// A NEW browser ask marks the owner-ask outbox dirty immediately
// ---------------------------------------------------------------------------------------------

test('a new browser ask dirties the owner-ask outbox at once; a dedupe hit does not', () => {
  seedBrowserAsk();
  assert.deepEqual(hints, ['access'], 'the new row fired the outbox hint (the plain pending row’s own reason)');

  seedBrowserAsk(); // the SAME (machine, session, origin): a dedupe hit
  assert.deepEqual(hints, ['access'], 'a re-ask for an open row adds nothing');

  seedBrowserAsk({ origin: 'https://example.com' });
  assert.deepEqual(hints, ['access', 'access'], 'a genuinely new ask fires once more');
});

test('the browser hint is the SAME hint rule the plain pending row uses', () => {
  access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', op: 'exec', args: { command: 'npm test' } });
  assert.deepEqual(hints, ['access'], 'lib/hub-bridge-access.js _requestPending → _noteOwnerAskChange');
  hints = [];
  seedBrowserAsk();
  assert.deepEqual(hints, ['access'], 'lib/hub-bridge-browser-access.js requestPending → the same call');
});

// ---------------------------------------------------------------------------------------------
// THE INCIDENT: the owner's Allow on a GENERIC browser ask — the
// hub-bridge GATE's own row (`tier:'browser'` with NO `kind` and NO `origin`, minted at
// lib/hub-bridge-access.js:913-940) — was refused `400 browser_ask_origin_missing` 100% of the time,
// because the route keyed the origin requirement on `tier` instead of on the row's PROVENANCE.
// ---------------------------------------------------------------------------------------------

/** The GENERIC browser ask the hub-bridge gate mints — the incident's own row, built through the gate. */
function seedGenericBrowserAsk({ callerSessionId = SESSION } = {}) {
  const outcome = access.decide({
    machineId: MACHINE,
    callerSessionId,
    tier: 'browser',
    op: 'mcp.call',
    args: { server: 'playwright', tool: 'browser_navigate' },
  });
  assert.equal(outcome.allow, false, 'the gate refuses the call and raises the ask');
  assert.equal(outcome.code, 'hub_grant_required');
  return outcome.pendingId;
}

test('Allow on a GENERIC browser ask (no kind, no origin) writes the session grant and answers 200', async () => {
  const pendingId = seedGenericBrowserAsk();
  const row = access.listPending().find((item) => item.id === pendingId);
  assert.ok(row, 'the gate recorded a real pending row');
  assert.equal(row.tier, 'browser');
  // The incident's exact row shape: `lib/hub-bridge-access.js` `_requestPending` mints `tier:'browser'`
  // with NO `kind` and NO `origin` — the row the inbox could never answer.
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'kind'), false, 'the gate row carries no `kind`');
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'origin'), false, 'and no `origin`');

  const [ask] = asksFromStore();
  assert.equal(ask.kind, 'access');
  assert.equal(ask.ref.tier, 'browser');
  assert.equal(String(ask.ref.origin || ''), '', 'a gate row names no origin at all');
  assert.equal(ask.ref.callerMachine, MACHINE);
  assert.equal(ask.ref.callerSessionId, SESSION);
  assert.ok(ask.actions.includes('allow'), 'the card offers the Allow the owner clicked');

  // On the unmodified tree this is 400 {ok:false,error:'browser_ask_origin_missing'}: the
  // incident itself. After the fix the same click is 200 and the grant is really live.
  const answer = await clickAllow(ask);
  assert.equal(answer.status, 200, `the inbox Allow must be honoured, got ${JSON.stringify(answer)}`);
  assert.equal(ask.ref.doorAsk, false, 'a gate row is NOT a door ask — `kind` names the door');
  assert.equal(answer.payload.ok, true);
  assert.equal(answer.payload.state, 'resolved');
  assert.equal(answer.payload.decision, 'allow');
  assert.equal(answer.payload.granted.tier, 'browser');
  assert.equal(answer.payload.granted.sessionId, SESSION);
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'browser'), true, 'the session now holds a live browser grant');
  assert.equal(access.listPending().length, 0, 'the row the Allow answered is consumed');
});

test('the generic Allow is session-scoped, 3600 s, never `*`, never always — and touches no door row', async () => {
  seedGenericBrowserAsk();
  const [ask] = asksFromStore();
  assert.equal((await clickAllow(ask)).status, 200);

  // The GENERIC gate is what the inbox Allow buys, and it is the store's own pair key: the session is
  // covered, for the default hour, in memory only.
  assert.equal(access.tierGrantLive(MACHINE, SESSION, 'browser'), true, 'the caller session holds a live browser grant');
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser' }),
    { allow: true, via: 'grant' },
    'and decide() allows through it',
  );
  // …and the DOOR is untouched: a generic mint carries no door fields, so it is not the door's consent
  // The door never reads a generic grant.
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null, 'the door holds no row for a generic mint');

  // Never machine-scoped: `'*'` is a different pair, and no row was written for it.
  assert.equal(access.browserGrantFor(MACHINE, access.ALL_SESSIONS), null, 'no `*` grant exists');
  const rows = access.listGrants();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].scope, 'session');
  assert.equal(rows[0].callerSessionId, SESSION);
  assert.equal(rows[0].always, false, 'not durable — the trust file is untouched (it lives in hub-bridge-ttl-grants.json instead, so a CTM restart keeps it; a host reboot does not)');
  assert.equal(rows[0].ttlSec, 3600);
  assert.deepEqual(access.readTrust().grants, [], 'nothing durable was written');
});

// ---------------------------------------------------------------------------------------------
// The decide path is INSTRUMENTED: every LOCAL decide appends one `{kind:'decide'}` line (its HTTP status, and
// on a refusal its code) and every grant that decide wrote appends one `{kind:'grant'}` line naming its
// writer (`by:'inbox'`), both into the EXISTING audit file — the incident was undiagnosable because
// neither a refused click nor the write it performed left any record at all.
// ---------------------------------------------------------------------------------------------

/** Every line of the REAL audit file, parsed. A torn or unparseable line throws. */
async function auditRows() {
  await access.flushAudit();
  const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8');
  return raw.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line));
}

test('a generic browser Allow writes ONE decide line and ONE grant line (`by:"inbox"`)', async () => {
  seedGenericBrowserAsk();
  const [ask] = asksFromStore();
  assert.equal((await clickAllow(ask)).status, 200);

  const rows = await auditRows();
  // The write's line lands first: the grant is written INSIDE the decide, and the decide's own line is
  // appended once its outcome (its status and, on a refusal, its code) is final.
  assert.deepEqual(rows.map((row) => row.kind), ['grant', 'decide'], 'one line each, in write-then-outcome order');

  const [grant, decide] = rows;
  assert.deepEqual(decide, {
    at: clock,
    kind: 'decide',
    machineId: MACHINE,
    callerSessionId: SESSION,
    itemId: ask.id,
    tier: 'browser',
    decision: 'allow',
    status: 200,
    code: '',
    ms: 0,
    by: 'inbox',
    // A decide row now names WHICH machine answered
    // (`answeredBy`) and, on a relay, the member's own status (`upstreamStatus`). A local item-bound
    // decide answers on this hub and carries no upstream, so both are empty/zero here.
    answeredBy: '',
    upstreamStatus: 0,
  }, 'exactly one decide line, carrying the status and the (empty) failure code');

  assert.deepEqual(grant, {
    at: clock,
    kind: 'grant',
    machineId: MACHINE,
    callerSessionId: SESSION,
    tier: 'browser',
    ttlSec: 3600,
    always: false,
    origins: [],
    by: 'inbox',
  }, 'exactly one grant line, naming what was written and WHO wrote it');

  // No new file, no new writer — the rows ride the ONE audit store, so the Machines page's own
  // readers (and the store's single rotation) see them.
  const recent = await access.recentAudit({ machineId: MACHINE, limit: 200 });
  assert.equal(recent.length, 2);
  assert.deepEqual(recent.map((row) => row.kind).sort(), ['decide', 'grant']);
});

test('a REFUSED decide records its status + code and writes NO grant line', async () => {
  // The origin-less door ask the case above refuses — the shape the incident's own
  // decidability check turns away, which until now left no trace anywhere.
  const legacy = {
    id: 'legacy-row-1', machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', kind: 'browser',
    op: 'mcp.list', summary: 'mcp.list', at: clock,
  };
  const asks = ownerAsks.accessAsks({ listPending: () => [legacy], machine: MACHINE, machineName: MACHINE_NAME });
  const answer = await clickAllow(asks[0], makeDecider({ localSnapshot: () => ({ machine: MACHINE, asks }) }));
  assert.equal(answer.status, 400);

  const rows = await auditRows();
  assert.deepEqual(rows.map((row) => row.kind), ['decide'], 'a refused decide writes no grant line');
  assert.equal(rows[0].status, 400, 'the HTTP status the owner was answered with');
  assert.equal(rows[0].code, 'browser_ask_origin_missing', 'and the code, which is what makes this diagnosable');
  assert.equal(rows[0].decision, 'allow');
  assert.equal(rows[0].itemId, 'access:legacy-row-1');
  assert.equal(rows[0].tier, 'browser');
  assert.equal(rows[0].machineId, MACHINE);
  assert.equal(rows[0].callerSessionId, SESSION);
});

test('a DENY is a decide too — one line, and nothing granted', async () => {
  seedBrowserAsk();
  const [ask] = asksFromStore();
  const answer = await makeDecider().decide({ req: REQ, body: { machine: MACHINE, id: ask.id, decision: 'deny' } });
  assert.equal(answer.status, 200);

  const rows = await auditRows();
  assert.deepEqual(rows.map((row) => row.kind), ['decide']);
  assert.equal(rows[0].decision, 'deny');
  assert.equal(rows[0].status, 200);
  assert.equal(rows[0].code, '');
});

test('every line parses as JSON, each row is ONE bounded line, and the rows stay in the store', async () => {
  // Three decides of three shapes through the REAL route: a generic browser allow, a read/exec allow
  // and a door deny.
  seedGenericBrowserAsk();
  assert.equal((await clickAllow(asksFromStore()[0])).status, 200);
  access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', op: 'exec', args: { command: 'npm test' } });
  assert.equal((await clickAllow(asksFromStore().find((item) => item.ref.tier === 'exec'))).status, 200);
  seedBrowserAsk({ origin: 'https://example.com' });
  const doorAsk = asksFromStore().find((item) => item.ref.origin === 'https://example.com');
  assert.equal((await makeDecider().decide({ req: REQ, body: { machine: MACHINE, id: doorAsk.id, decision: 'deny' } })).status, 200);

  await access.flushAudit();
  const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8');
  const lines = raw.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 5, '2 allows (decide + grant) + 1 deny (decide) = 5 lines');
  for (const line of lines) {
    assert.equal(line.includes('\r'), false, 'no CR: one row per line');
    assert.ok(line.length < 512, `a row stays a small, bounded line: ${line.length} bytes`);
    JSON.parse(line); // throws on a torn line — the parse check
  }
  const kinds = lines.map((line) => JSON.parse(line).kind);
  assert.deepEqual(kinds, ['grant', 'decide', 'grant', 'decide', 'decide'], 'each write first, then its decide — and a deny is a decide with no write');


  // The bound is the EXISTING one: the rows are appended through the store that owns the file, so the
  // one-generation rotation (AUDIT_ROTATE_BYTES — covered by tests/hub-bridge-audit-store.test.js)
  // is the same code path, and the store's own readers count them.
  const summary = await access.auditSummary({ machineId: MACHINE });
  assert.equal(summary.retainedRows, 5, 'the store indexes every row it was handed');
});

// ─────────────────────────────────────────────────────────────────────────────
// Folded from owner-asks-decide-attested.test.js (test-file-count ratchet: a test() in an existing file,
// not a new *.test.js). Wrapped in an IIFE so its module-level bindings cannot collide with
// this file's; the node:test registrations still run at load.
(() => {
// The ATTESTED door.
//
// `decideAttested({body, assert})` is the THIRD entry onto `_decideAdmitted` — no `req`, the caller's
// certified owner-assert string instead. The EM-only lane-hub-access door is its ONE caller (pinned by
// the grep test in tests/lane-approvals.test.js). Here we prove the two contract points the door
// relies on: a missing/oversized assert is refused `400 assert_required` before anything is forwarded,
// and a LOCAL access ask reaches the same `_decideAccess` branch a click does.
//
// DI only: no server, no port, no db, no clock. Every reader/writer the decider uses is injected.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerAskDecider } = require('../lib/owner-asks-decide');

const SELF = 'hub-a';
const BOX = 'box-b';

// The one local ask the decider reads: an `access` ask on THIS machine, tier `exec`, raised by BOX.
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

function makeDecider() {
  const calls = { grants: [], forwarded: [] };
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    localSnapshot: () => ({ machine: SELF, asks: [accessAsk()] }),
    grantGrants: async (input) => { calls.grants.push(input); return { machineId: input.machineId }; },
    forwardMachineHttp: async (input) => { calls.forwarded.push(input); return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true }) }; },
  });
  return { decider, calls };
}

test('decideAttested without an assert is 400 assert_required, and nothing is granted or forwarded', async () => {
  const { decider, calls } = makeDecider();
  const missing = await decider.decideAttested({ body: { machine: SELF, id: 'access:pend-1', decision: 'allow', ttlSec: 3600 } });
  assert.equal(missing.status, 400);
  assert.equal(missing.payload.error, 'assert_required');
  const blank = await decider.decideAttested({ body: { machine: SELF, id: 'access:pend-1', decision: 'allow' }, assert: '   ' });
  assert.equal(blank.status, 400);
  assert.equal(blank.payload.error, 'assert_required');
  const tooLong = await decider.decideAttested({ body: { machine: SELF, id: 'access:pend-1', decision: 'allow' }, assert: 'x'.repeat(121) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.payload.error, 'assert_required');
  assert.equal(calls.grants.length, 0, 'a refused assert writes no grant');
  assert.equal(calls.forwarded.length, 0, 'a refused assert forwards nothing');
});

test('decideAttested on a LOCAL access ask reaches the access branch (the same tail a click runs)', async () => {
  const { decider, calls } = makeDecider();
  const answer = await decider.decideAttested({
    body: { machine: SELF, id: 'access:pend-1', decision: 'allow', ttlSec: 3600 },
    assert: 'em-words:em-session-1',
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.ok, true);
  assert.equal(calls.grants.length, 1, 'the certified assert runs the SAME _decideAccess the click path runs');
  assert.equal(calls.grants[0].tier, 'exec');
  assert.equal(calls.forwarded.length, 0);
});

})();
