'use strict';
// @test-inputs: ../lib/owner-asks-decide.js ../lib/api/owner-asks.js ../lib/remote-machine-proxy.js ../lib/remote-session-forward.js ../lib/program/owner-auth.js ../server/parts/15-runtime-dev.js ../lib/auth-rules/init/02.js

// Owner asks reach every hub.
//
// ONE decide route, answered by the OWNING machine: local decisions go to that kind's existing
// resolver with the hub's provenance in `source`; every other machine's ask is forwarded over the
// peer leg with the hub-minted `x-ctm-owner-assert` and its status + body come back relayed
// (a credential refusal — 401, or a 403 whose error is a credential code — is the gateway 502
// `owner_refused_relay`, every other status keeps its own + gains answeredBy/relayedBy); a
// derived item is refused rather than silently decided. The bridges for a MIRROR
// session's two legacy chip routes return null for a LOCAL session, so nothing about a local
// approval changes.
//
// DI only: no server, no port, no db, no clock. Every reader/writer the decider uses is injected.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createOwnerAskDecider, hubInstanceIdOf, validateDecideBody } = require('../lib/owner-asks-decide');
const {
  statusForApprovalResolveResult,
  publicApprovalResolveBody,
  approvalResolveResultIsTerminal,
} = require('../lib/runtime-approval-resolve-contract');
const { OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');
const { forwardMachineHttp, _ownerHeadersOnly } = require('../lib/remote-machine-proxy');
const { mintOwnerAssertValue } = require('../lib/remote-session-forward');
// The ask ledger and the ref rule.
const { createOwnerAskLedger } = require('../lib/owner-ask-ledger');

const SELF = 'hub-a';
const BOX = 'box-b';
const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });

// The owner a same-origin hub browser is: this is what lib/program/owner-auth.js returns for one.
const BROWSER = () => ({ ok: true, client: 'browser:cors' });
// A pool peer's request: the hub assertion arrives as the header and the auth context named the peer.
const POOL_PEER = (req) => (String((req && req.headers && req.headers[OWNER_ASSERT_HEADER]) || '')
  ? { ok: true, client: `hub:${String(req.headers[OWNER_ASSERT_HEADER])}` }
  : { ok: false });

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

// The access ask a BROWSER
// pending row frames — lib/owner-asks.js `accessAsks` puts the origin, the TOOL's own tier and the lead
// on the ref, which is the whole of what this route needs to mint the card's own grant.
function browserAccessAsk(overrides = {}) {
  const ref = {
    pendingId: 'ask-browser-1',
    tier: 'browser',
    callerMachine: BOX,
    callerSessionId: 'worker-sess-b',
    // The ask's PROVENANCE — a
    // chrome-door row, the one producer that also records an `origin`. The decide route keys its
    // origin requirement and its mode on this flag, never on `tier`.
    doorAsk: true,
    origin: 'https://shop.example',
    toolTier: 'act',
    leadSessionId: 'lead-sess-a',
  };
  return {
    id: 'access:ask-browser-1',
    kind: 'access',
    machine: SELF,
    machineName: 'Hub A',
    sessionId: '',
    sessionLabel: 'Cart checkout',
    title: 'Cart checkout wants to click and type on shop.example',
    detail: 'https://shop.example',
    createdAt: 3,
    expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ...overrides,
    ref: { ...ref, ...(overrides.ref || {}) },
  };
}

function makeDecider(overrides = {}) {
  const calls = { execute: [], grants: [], denied: [], forwarded: [], cleared: [], mined: [] };
  const asks = [approvalAsk(), accessAsk()];
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    localSnapshot: () => ({ machine: SELF, asks }),
    merged: () => ({ at: 0, machines: [], asks: [] }),
    execute: async (input) => { calls.execute.push(input); return { ok: true, state: 'resolved', decision: input.decision }; },
    approvalRow: () => null,
    attentionFrame: () => ({ seq: 3, state: null }),
    clearAttention: (sessionId, approvalId, reason) => { calls.cleared.push({ sessionId, approvalId, reason }); return { seq: 4, state: null }; },
    isTerminal: approvalResolveResultIsTerminal,
    grantGrants: async (input) => { calls.grants.push(input); return { machineId: input.machineId }; },
    denyPending: (pendingId) => { calls.denied.push(pendingId); return true; },
    // The tombstone reader, `null` (nothing was ever recorded) by default.
    pendingTombstoneOf: () => null,
    catalog: { resolveForwardTarget: () => ({ ok: false, status: 503, body: { code: 'machine_unreachable' } }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) };
    },
    statusFor: statusForApprovalResolveResult,
    publicResolveBody: publicApprovalResolveBody,
    ...overrides,
  });
  return { decider, calls, asks };
}

// A LOCAL approval is decided by this machine's own executor, with provenance

test('local approval allow → execute(source=owner-asks:<hub>) → 200 {ok,state}', async () => {
  const { decider, calls } = makeDecider();
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, { ok: true, state: 'resolved' });
  assert.equal(calls.execute.length, 1);
  assert.deepEqual(calls.execute[0], {
    sessionId: 'sess-1', approvalId: 'req-1', decision: 'allow', source: `owner-asks:${SELF}`,
  });
  assert.equal(calls.forwarded.length, 0, 'a local ask is never forwarded');
});

test('a request that arrived over the POOL records the PEER hub as the deciding hub', async () => {
  const { decider, calls } = makeDecider({ ownerAuthOf: POOL_PEER });
  const req = { method: 'POST', url: '/api/owner-asks/decide', headers: { [OWNER_ASSERT_HEADER]: 'hub-z' } };
  const answer = await decider.decide({ req, body: { machine: SELF, id: 'approval:req-1', decision: 'deny' } });
  assert.equal(answer.status, 200);
  assert.equal(calls.execute[0].source, 'owner-asks:hub-z');
  // hubInstanceIdOf is the shared reader of that rule
  assert.equal(hubInstanceIdOf(req, () => SELF, POOL_PEER), 'hub-z');
  assert.equal(hubInstanceIdOf(REQ, () => SELF, BROWSER), SELF);
});

// First answer wins

test('a second allow → 409 already_decided with the durable row’s decider and time', async () => {
  const { decider, calls } = makeDecider({
    // The executor's OWN already-resolved outcome (lib/runtime-approval-executor.js:41-49): the same
    // decision again is `ok:true` + state already_resolved.
    execute: async (input) => { calls.execute.push(input); return { ok: true, state: 'already_resolved', decision: 'allow' }; },
    approvalRow: () => ({ approvalId: 'req-1', decidedBy: 'owner-asks:hub-z', resolvedAtMs: 1700000000123 }),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.payload, { error: 'already_decided', decidedBy: 'owner-asks:hub-z', decidedAt: 1700000000123 });
  assert.equal(calls.cleared.length, 1, 'a terminal outcome clears the attention for the request');
  assert.equal(calls.cleared[0].reason, 'owner-asks:already_resolved');
});

test('the OPPOSITE decision after a decision → 409 already_decided (conflict)', async () => {
  const { decider, calls } = makeDecider({
    execute: async (input) => { calls.execute.push(input); return { ok: false, state: 'already_resolved', decision: 'allow', error: 'approval_decision_conflict' }; },
    approvalRow: () => ({ approvalId: 'req-1', decidedBy: 'browser:cors', resolvedAtMs: 42 }),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'deny' } });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.error, 'already_decided');
  assert.equal(answer.payload.decidedBy, 'browser:cors');
  assert.equal(answer.payload.decidedAt, 42);
});

test('a NON-terminal failure keeps the card (no attention clear) and relays the executor’s state', async () => {
  const { decider, calls } = makeDecider({
    execute: async () => ({ ok: false, state: 'unverified', error: 'approval_prompt_unverified' }),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.state, 'unverified');
  assert.equal(answer.payload.error, 'approval_prompt_unverified');
  assert.equal(calls.cleared.length, 0);
});

// Access asks go to the hub-bridge store

test('access allow → grantGrants with ttlSec 3600 by default, the caller’s value when given', async () => {
  const { decider, calls } = makeDecider();
  const allowed = await decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-1', decision: 'allow' } });
  assert.equal(allowed.status, 200);
  assert.deepEqual(calls.grants, [{
    machineId: BOX, callerSessionId: 'sess-b', tier: 'exec', ttlSec: 3600, always: false,
  }]);
  await decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-1', decision: 'allow', ttlSec: 120, always: true } });
  assert.equal(calls.grants[1].ttlSec, 120);
  assert.equal(calls.grants[1].always, true);
});

test('access deny → denyPending(pendingId), and a row that is already gone is 409', async () => {
  const { decider, calls } = makeDecider();
  const denied = await decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-1', decision: 'deny' } });
  assert.equal(denied.status, 200);
  assert.deepEqual(calls.denied, ['pend-1']);
  assert.equal(calls.grants.length, 0);

  const gone = makeDecider({ denyPending: () => false });
  const answer = await gone.decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-1', decision: 'deny' } });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.error, 'already_decided');
});

// An access Allow grants what the ask NAMED: the browser branch, its post-condition and its `granted` payload. The ref carries ONLY origin/toolTier/leadSessionId (the top-level `browserAccessAsk` above); an origin-less ask is 400 browser_ask_origin_missing and a developer-tier ask is 409 browser_ask_needs_card.

test('a browser allow grants the ask’s origin at the tool tier’s mode, and reports granted', async () => {
  const ask = browserAccessAsk();
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [ask] }),
    browserGrantFor: () => ({ origins: ['https://shop.example'], mode: 'act', developer: false, expiresAt: 1 }),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(calls.grants, [{
    machineId: BOX, callerSessionId: 'lead-sess-a', tier: 'browser', origins: ['https://shop.example'], mode: 'act',
    developer: false, ttlSec: 3600, always: false, leadSessionId: 'lead-sess-a',
  }], 'origin + the tool tier’s mode + never durable — and no empty observe grant');
  assert.deepEqual(answer.payload.granted, {
    tier: 'browser', origins: ['https://shop.example'], mode: 'act', developer: false, ttlSec: 3600, sessionId: 'lead-sess-a',
  });
});

test('a worker’s browser ask is granted at its LEAD, and the lead names the grant', async () => {
  const ask = browserAccessAsk({ ref: { callerSessionId: 'worker-sess-b', leadSessionId: 'sess-lead' } });
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [ask] }),
    browserGrantFor: (machineId, sessionId) => (sessionId === 'sess-lead'
      ? { origins: ['https://shop.example'], mode: 'act', developer: false, expiresAt: 1 }
      : null),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.equal(calls.grants[0].callerSessionId, 'sess-lead', 'the ask is answered at the lead');
  assert.equal(calls.grants[0].leadSessionId, 'sess-lead');
  assert.equal(answer.payload.granted.sessionId, 'sess-lead');
});

test('an observe-tier tool grants observe; a developer-tier ask needs the card', async () => {
  const observe = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [browserAccessAsk({ ref: { toolTier: 'observe' } })] }),
    browserGrantFor: () => ({ origins: ['https://shop.example'], mode: 'observe', developer: false, expiresAt: 1 }),
  });
  const observed = await observe.decider.decide({ req: REQ, body: { machine: SELF, id: 'access:ask-browser-1', decision: 'allow' } });
  assert.equal(observed.status, 200);
  assert.equal(observe.calls.grants[0].mode, 'observe');
  assert.equal(observe.calls.grants[0].developer, false);

  // The inbox never grants developer mode, so a developer-tier ask is sent to the card instead of
  // being answered with a success that would still leave the tool refused.
  const developer = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [browserAccessAsk({ ref: { toolTier: 'developer' } })] }),
  });
  const developed = await developer.decider.decide({ req: REQ, body: { machine: SELF, id: 'access:ask-browser-1', decision: 'allow' } });
  assert.equal(developed.status, 409);
  assert.deepEqual(developed.payload, { ok: false, error: 'browser_ask_needs_card' });
  assert.equal(developer.calls.grants.length, 0, 'nothing is written for an ask that needs the card');
});

test('a browser ask with no origin is 400 browser_ask_origin_missing, and no grant is written', async () => {
  for (const ref of [{ origin: '' }, { origin: undefined }]) {
    const ask = browserAccessAsk({ ref });
    const { decider, calls } = makeDecider({ localSnapshot: () => ({ machine: SELF, asks: [ask] }) });
    const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'allow' } });
    assert.equal(answer.status, 400);
    assert.deepEqual(answer.payload, { ok: false, error: 'browser_ask_origin_missing' });
    assert.equal(calls.grants.length, 0, 'nothing is written for an ask that names no site');
  }
});

test('an allow whose grant is not effective is 500 grant_not_effective, never ok', async () => {
  const ask = browserAccessAsk();
  const browser = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [ask] }),
    browserGrantFor: () => null,
  });
  const failed = await browser.decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'allow' } });
  assert.equal(failed.status, 500);
  assert.equal(failed.payload.ok, false);
  assert.equal(failed.payload.error, 'grant_not_effective');

  const { decider } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [accessAsk()] }),
    tierGrantLive: () => false,
  });
  const tierFailed = await decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-1', decision: 'allow' } });
  assert.equal(tierFailed.status, 500);
  assert.equal(tierFailed.payload.error, 'grant_not_effective');
});

// A BROWSER ask's Allow grants exactly the asked origin, at the card's defaults

function deciderForBrowserAsk(ask, overrides = {}) {
  return makeDecider({ localSnapshot: () => ({ machine: SELF, asks: [ask] }), ...overrides });
}

test('browser allow → ONE browser grant at the ask\'s origin, keyed on the LEAD, with the defaults', async () => {
  const ask = browserAccessAsk();
  const { decider, calls } = deciderForBrowserAsk(ask);
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'allow' } });

  assert.equal(answer.status, 200);
  // It merged the `granted` payload onto the answer, so the body is asserted field
  // by field rather than byte-equal to main's `{ok, state, decision}`.
  assert.deepEqual(answer.payload, {
    ok: true,
    state: 'resolved',
    decision: 'allow',
    granted: { tier: 'browser', origins: ['https://shop.example'], mode: 'act', developer: false, ttlSec: 3600, sessionId: 'lead-sess-a' },
  });
  assert.deepEqual(calls.grants, [{
    machineId: BOX,
    // The card grants the LEAD (`leadSessionId || callerSessionId`) and passes the lead as the
    // derivation link, exactly as hubBridgeBrowserGrantBody builds it.
    callerSessionId: 'lead-sess-a',
    tier: 'browser',
    origins: ['https://shop.example'],
    mode: 'act',
    developer: false,
    ttlSec: 3600,
    always: false,
    leadSessionId: 'lead-sess-a',
  }]);
  assert.equal(calls.denied.length, 0);
});

test('the mode follows the TOOL\'s own tier, and without a lead the grant is keyed on the caller', async () => {
  const observe = browserAccessAsk({ ref: { toolTier: 'observe', leadSessionId: null } });
  const first = deciderForBrowserAsk(observe);
  await first.decider.decide({ req: REQ, body: { machine: SELF, id: observe.id, decision: 'allow' } });
  assert.deepEqual(first.calls.grants, [{
    machineId: BOX,
    callerSessionId: 'worker-sess-b',
    tier: 'browser',
    origins: ['https://shop.example'],
    mode: 'observe',
    developer: false,
    ttlSec: 3600,
    always: false,
    // The merged lib always passes the derivation link, `undefined` when the ask names no lead.
  }]);

  // An explicit ttlSec is honoured (the store clamps it); a body that says `always` cannot make a
  // browser grant durable — lib/hub-bridge-access.js refuses one — so it stays false.
  const act = browserAccessAsk({ ref: { toolTier: 'act' } });
  const second = deciderForBrowserAsk(act);
  const allowed = await second.decider.decide({ req: REQ, body: { machine: SELF, id: act.id, decision: 'allow', ttlSec: 120, always: true } });
  assert.equal(allowed.status, 200);
  assert.equal(second.calls.grants[0].ttlSec, 120);
  assert.equal(second.calls.grants[0].always, false);
  assert.equal(second.calls.grants[0].mode, 'act');
});

test('a browser ask whose ref names NO origin → 400 browser_ask_origin_missing, and no grant is stored', async () => {
  for (const ref of [{ origin: '' }, { origin: undefined }]) {
    const ask = browserAccessAsk({ ref });
    const { decider, calls } = deciderForBrowserAsk(ask);
    const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'allow' } });
    assert.equal(answer.status, 400);
    assert.deepEqual(answer.payload, { ok: false, error: 'browser_ask_origin_missing' });
    assert.equal(calls.grants.length, 0, 'nothing is minted for an origin-less ask');
  }
});

test('the grant store\'s own refusal is relayed as 400 access_grant_invalid', async () => {
  const ask = browserAccessAsk();
  const { decider } = deciderForBrowserAsk(ask, {
    grantGrants: async () => { throw new Error('origins may only contain exact http(s) origins, got "javascript:1"'); },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'allow' } });
  assert.equal(answer.status, 400);
  assert.equal(answer.payload.error, 'access_grant_invalid');
  assert.match(answer.payload.detail, /exact http\(s\) origins/);
});

test('a browser ask\'s Deny is unchanged — denyPending(pendingId), never a grant', async () => {
  const ask = browserAccessAsk();
  const { decider, calls } = deciderForBrowserAsk(ask);
  const denied = await decider.decide({ req: REQ, body: { machine: SELF, id: ask.id, decision: 'deny' } });
  assert.equal(denied.status, 200);
  assert.deepEqual(calls.denied, ['ask-browser-1']);
  assert.equal(calls.grants.length, 0);
});

// The kinds this route deliberately refuses

test('grant → 400 use_grant_card; question/choice → 400 not_decidable; unknown id → 409', async () => {
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({
      machine: SELF,
      asks: [
        { ...approvalAsk(), id: 'grant:g-1', kind: 'grant', ref: { grantId: 'g-1' } },
        { ...approvalAsk(), id: 'question:q-1', kind: 'question', ref: { questionId: 'q-1' } },
        { ...approvalAsk(), id: 'choice:sess-1', kind: 'choice', ref: {} },
      ],
    }),
  });
  const grant = await decider.decide({ req: REQ, body: { machine: SELF, id: 'grant:g-1', decision: 'allow' } });
  assert.equal(grant.status, 400);
  assert.equal(grant.payload.error, 'use_grant_card');
  const question = await decider.decide({ req: REQ, body: { machine: SELF, id: 'question:q-1', decision: 'allow' } });
  assert.equal(question.status, 400);
  assert.equal(question.payload.error, 'not_decidable');
  // The producer now puts `reply` on a
  // question item, but Reply NEVER rides this route — it posts to the session's queue-send. The route
  // still refuses the question, and `reply` itself is not a decision it accepts.
  const reply = await decider.decide({ req: REQ, body: { machine: SELF, id: 'question:q-1', decision: 'reply' } });
  assert.equal(reply.status, 400);
  assert.equal(reply.payload.error, 'invalid_decision', 'Reply is not a decide decision');
  const choice = await decider.decide({ req: REQ, body: { machine: SELF, id: 'choice:sess-1', decision: 'allow' } });
  assert.equal(choice.status, 400);
  assert.equal(choice.payload.error, 'not_decidable');
  const unknown = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:never-existed', decision: 'allow' } });
  assert.equal(unknown.status, 409);
  assert.deepEqual(unknown.payload, { error: 'already_decided', decidedBy: null });
  assert.equal(calls.execute.length, 0, 'nothing is executed for a refused kind or a missing id');
});

test('the gate is FIRST — an unauthenticated local request is 403, never executed', async () => {
  const { decider, calls } = makeDecider({ ownerAuthOf: () => ({ ok: false }) });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  assert.equal(answer.status, 403);
  // The LOCAL gate refusal names THIS hub as the answering machine.
  assert.deepEqual(answer.payload, { ok: false, error: 'owner_required', code: 'owner_session_required', answeredBy: SELF });
  assert.equal(calls.execute.length, 0);
  assert.equal(calls.forwarded.length, 0);
});

test('validation: a missing machine/id or an unknown decision is a 400 before any read', () => {
  assert.equal(validateDecideBody(null).payload.error, 'object_body_required');
  assert.equal(validateDecideBody({ id: 'x', decision: 'allow' }).payload.error, 'machine_required');
  assert.equal(validateDecideBody({ machine: SELF, decision: 'allow' }).payload.error, 'id_required');
  assert.equal(validateDecideBody({ machine: SELF, id: 'x', decision: 'maybe' }).payload.error, 'invalid_decision');
  assert.equal(validateDecideBody({ machine: SELF, id: 'x', decision: 'ALLOW' }), null);
});

// The remote branch: gate, forward with the assertion, verbatim answer

test('a request that fails ownerAuthOf is 403 and is NEVER forwarded', async () => {
  const { decider, calls } = makeDecider({ ownerAuthOf: () => ({ ok: false }) });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.payload, { ok: false, error: 'owner_required', code: 'owner_session_required', answeredBy: SELF });
  assert.equal(calls.forwarded.length, 0);
});

test('an authenticated remote ask is forwarded to the owner and its status+body come back verbatim', async () => {
  const ownerAnswer = { ok: false, state: 'unknown', error: 'approval_unknown', detail: { hint: 'box said no' } };
  const { decider, calls } = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 404, contentType: 'application/json', text: JSON.stringify(ownerAnswer) };
    },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'deny', ttlSec: 60 } });
  assert.equal(answer.status, 404);
  // A non-credential status is relayed verbatim and only gains the relay stamp.
  assert.deepEqual(answer.payload, { ...ownerAnswer, answeredBy: BOX, relayedBy: SELF }, 'the owner’s body is relayed verbatim');
  assert.equal(calls.forwarded.length, 1);
  const sent = calls.forwarded[0];
  assert.equal(sent.pathname, '/api/owner-asks/decide');
  assert.equal(sent.method, 'POST');
  assert.equal(sent.machine.instanceId, BOX);
  assert.equal(sent.extraHeaders[OWNER_ASSERT_HEADER], 'browser:cors');
  assert.deepEqual(JSON.parse(sent.body), { machine: BOX, id: 'approval:req-9', decision: 'deny', ttlSec: 60 });
});

test('one tap is exactly one forward — the decide never retries and never opens a passkey ceremony', async () => {
  const { decider, calls } = makeDecider({ catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) }, forwardMachineHttp: async (input) => { calls.forwarded.push(input); return { ok: true, status: 403, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'step_up_required' }) }; } });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.equal(calls.forwarded.length, 1, 'one tap forwards exactly once — no internal retry'); assert.equal(calls.forwarded[0].pathname, '/api/owner-asks/decide');
  assert.equal(answer.status, 403); assert.deepEqual(answer.payload, { ok: false, error: 'step_up_required', answeredBy: BOX, relayedBy: SELF }); assert.equal(calls.forwarded.some((c) => /step-?up|webauthn/i.test(c.pathname)), false, 'no ceremony leg is ever dialled');
});

test('an inbound x-ctm-owner-assert is STRIPPED; the hub mints its own', async () => {
  const { decider, calls } = makeDecider({
    ownerAuthOf: BROWSER,
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
  });
  const req = { method: 'POST', url: '/api/owner-asks/decide', headers: { [OWNER_ASSERT_HEADER]: 'spoofed-by-client' } };
  await decider.decide({ req, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.equal(req.headers[OWNER_ASSERT_HEADER], undefined, 'the client copy is deleted from the request');
  assert.equal(calls.forwarded[0].extraHeaders[OWNER_ASSERT_HEADER], 'browser:cors');
});

test('forwardMachineHttp honours ONLY x-ctm-owner-assert in extraHeaders', async () => {
  let seenHeaders = null;
  const result = await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:12345', displayName: 'Box B' },
    pathname: '/api/owner-asks/decide',
    method: 'POST',
    body: '{}',
    extraHeaders: {
      [OWNER_ASSERT_HEADER]: 'browser:cors',
      authorization: 'Bearer smuggled',
      'x-ctm-forwarded-by': 'spoofed',
    },
    deps: {
      env: {},
      buildPeerControlHeaders: () => ({ 'x-ctm-peer': 'peer-token' }),
      fetchImpl: async (url, init) => {
        seenHeaders = init.headers;
        return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' };
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(seenHeaders[OWNER_ASSERT_HEADER], 'browser:cors');
  assert.equal(seenHeaders['x-ctm-peer'], 'peer-token');
  assert.equal(seenHeaders.authorization, undefined);
  assert.equal(seenHeaders['x-ctm-forwarded-by'], undefined);
  // ...and the closed rule itself, directly
  assert.deepEqual(_ownerHeadersOnly({ [OWNER_ASSERT_HEADER]: 'x', authorization: 'y' }), { [OWNER_ASSERT_HEADER]: 'x' });
  assert.deepEqual(_ownerHeadersOnly({ authorization: 'y' }), {});
  assert.deepEqual(_ownerHeadersOnly(null), {});
});

// The machine cannot be dialled

test('an unreachable machine → 503 machine_unreachable naming the machine', async () => {
  const { decider, calls } = makeDecider(); // catalog refuses
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.equal(answer.status, 503);
  assert.equal(answer.payload.error, 'machine_unreachable');
  assert.equal(answer.payload.machine, BOX);
  assert.equal(calls.forwarded.length, 0);
});

test('a forward that never produced an owner answer is the same 503', async () => {
  const { decider } = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async () => ({ ok: false, code: 'machine_unreachable', error: 'timeout' }),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.equal(answer.status, 503);
  assert.equal(answer.payload.error, 'machine_unreachable');
  assert.equal(answer.payload.machine, BOX);
});

test('a restarting box keeps its own code (never reported as gone)', async () => {
  const { decider } = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: false, status: 503, body: { code: 'machine_restarting', machineName: 'Box B' } }) },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.equal(answer.status, 503);
  assert.equal(answer.payload.error, 'machine_restarting');
  assert.equal(answer.payload.machineName, 'Box B');
});

// The skew bridge

test('a DERIVED item (that machine never framed) is refused, not forwarded', async () => {
  const { decider, calls } = makeDecider({
    merged: () => ({
      at: 0,
      machines: [{ machine: BOX, machineName: 'Box B', stale: false, derived: true, bootId: '', seq: 0 }],
      asks: [{ ...approvalAsk(), id: 'approval:derived-1', machine: BOX, derived: true, ref: { approvalId: 'derived-1' } }],
    }),
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:derived-1', decision: 'allow' } });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.error, 'derived_not_decidable');
  assert.equal(answer.payload.hint, 'open the session');
  assert.equal(calls.forwarded.length, 0, 'no HTTP decide is sent to a machine with no decide route');
});

test('a FRAMED item of the same machine still forwards (derived is per item, not per machine)', async () => {
  const { decider, calls } = makeDecider({
    merged: () => ({
      at: 0,
      machines: [{ machine: BOX, machineName: 'Box B', stale: false, derived: false, bootId: 'b', seq: 4 }],
      asks: [{ ...approvalAsk(), id: 'approval:framed-1', machine: BOX, ref: { approvalId: 'framed-1' } }],
    }),
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:framed-1', decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.equal(calls.forwarded.length, 1);
});

// The legacy chip routes, bridged for a MIRROR session only

function mirrorCatalog(machine = BOX) {
  return {
    getMirrorSessionMachine: (sessionId) => (sessionId === 'mirror-sess'
      ? { machineInstanceId: machine, machineName: 'Box B' }
      : null),
    resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: machine, url: 'http://box-b.test' }, proxy: {} }),
  };
}

test('a MIRROR session’s resolve is forwarded as id=approval:<id> and answered 200/409', async () => {
  const decided = makeDecider({ catalog: mirrorCatalog() });
  const res = await decided.decider.mirrorApproval({ req: REQ, sessionId: 'mirror-sess', approvalId: 'req-7', decision: 'allow' });
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.state, 'resolved');
  assert.equal(res.payload.decision, 'allow');
  assert.equal(res.payload.approval_id, 'req-7');
  assert.deepEqual(JSON.parse(decided.calls.forwarded[0].body), { machine: BOX, id: 'approval:req-7', decision: 'allow' });

  const late = makeDecider({
    catalog: mirrorCatalog(),
    forwardMachineHttp: async () => ({ ok: true, status: 409, contentType: 'application/json', text: JSON.stringify({ error: 'already_decided', decidedBy: 'hub-z', decidedAt: 5 }) }),
  });
  const lateRes = await late.decider.mirrorApproval({ req: REQ, sessionId: 'mirror-sess', approvalId: 'req-7', decision: 'allow' });
  assert.equal(lateRes.status, 409);
  assert.equal(lateRes.payload.ok, false);
  assert.equal(lateRes.payload.state, 'already_resolved');
  assert.equal(lateRes.payload.error, 'approval_decision_conflict');
});

test('an unreachable owner maps onto the resolve contract as unverified 409, naming the reason', async () => {
  // The mirror exists but its machine row does not resolve — the hub cannot dial the owner.
  const unreachable = { ...mirrorCatalog(), resolveForwardTarget: () => ({ ok: false, status: 503, body: { code: 'machine_unreachable', machineName: 'Box B' } }) };
  const { decider } = makeDecider({ catalog: unreachable });
  const res = await decider.mirrorApproval({ req: REQ, sessionId: 'mirror-sess', approvalId: 'req-7', decision: 'allow' });
  assert.equal(res.status, 409);
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.state, 'unverified');
  assert.equal(res.payload.error, 'machine_unreachable');
});

test('a LOCAL session returns null — the route runs its own path, byte-identically', async () => {
  const { decider, calls } = makeDecider({ catalog: mirrorCatalog() });
  assert.equal(await decider.mirrorApproval({ req: REQ, sessionId: 'local-sess', approvalId: 'req-7', decision: 'allow' }), null);
  assert.equal(await decider.mirrorApprovalAction({ req: REQ, sessionId: 'local-sess', approvalId: 'req-7', action: 'approve_now' }), null);
  assert.equal(calls.forwarded.length, 0, 'a local session never leaves this machine');
});

test('a MIRROR session’s action route takes approve_now and refuses every other action', async () => {
  const { decider, calls } = makeDecider({ catalog: mirrorCatalog() });
  const approve = await decider.mirrorApprovalAction({ req: REQ, sessionId: 'mirror-sess', approvalId: 'req-7', action: 'approve_now' });
  assert.equal(approve.status, 200);
  assert.equal(approve.payload.action, 'approve_now');
  assert.equal(approve.payload.state, 'resolved');
  assert.deepEqual(JSON.parse(calls.forwarded[0].body), { machine: BOX, id: 'approval:req-7', decision: 'allow' });

  const other = await decider.mirrorApprovalAction({ req: REQ, sessionId: 'mirror-sess', approvalId: 'req-7', action: 'resume_auto' });
  assert.equal(other.status, 409);
  assert.deepEqual(other.payload, { ok: false, action: 'resume_auto', error: 'remote_session_action_unsupported' });
  assert.equal(calls.forwarded.length, 1, 'no unsupported action is forwarded');
});

// The wiring — the two legacy handlers really call the bridge, guarded, and nothing else moved

test('both legacy chip routes call the bridge and fall through only on null', () => {
  const source = require('./helpers/source-slice').readLogicalSource(path.resolve(__dirname, '..', 'server', 'parts', '15-runtime-dev.js'));
  assert.match(source, /S\.ownerAskDecider\s*\n?\s*\?\s*await S\.ownerAskDecider\.mirrorApproval\(/, 'the resolve route bridges through the decider');
  assert.match(source, /S\.ownerAskDecider\.mirrorApprovalAction\(/, 'the action route bridges through the decider');
  assert.equal((source.match(/if \(bridged/g) || []).length >= 1, true);
  // The local paths are untouched: the executor call and the attention clear are both still there.
  assert.match(source, /await S\._runtimeApprovalExecutor\.execute\(\{/);
  assert.match(source, /S\._clearApprovalAttentionForRequest\(\s*\n?\s*sessionId, approvalId, `http-resolve:\$\{result\.state\}`/);
  assert.match(source, /S\._deliveryBlockedApprover\.approveDeliveryBlockedNow\(sessionId, approvalId\)/);
});

test('the strip+mint rule is the ONE the hub forwarder uses', () => {
  const req = { method: 'POST', url: '/x', headers: { [OWNER_ASSERT_HEADER]: 'inbound' } };
  assert.equal(mintOwnerAssertValue(req, { ownerAuthOf: BROWSER }), 'browser:cors');
  assert.equal(req.headers[OWNER_ASSERT_HEADER], undefined);
  const denied = { method: 'POST', url: '/x', headers: {} };
  assert.equal(mintOwnerAssertValue(denied, { ownerAuthOf: () => ({ ok: false }) }), '');
});

// The `dismiss` branch: "Go to session" hides the item and resolves NOTHING

test('validateDecideBody accepts dismiss for every kind, and still refuses an unknown decision', () => {
  assert.equal(validateDecideBody({ machine: SELF, id: 'question:q1', decision: 'dismiss' }), null);
  assert.equal(validateDecideBody({ machine: SELF, id: 'choice:s1', decision: 'dismiss', fingerprint: 'F' }), null);
  assert.equal(validateDecideBody({ machine: SELF, id: 'x', decision: 'dismiss ' }), null, 'trimmed + lowercased like the others');
  assert.equal(validateDecideBody({ machine: SELF, id: 'x', decision: 'maybe' }).payload.error, 'invalid_decision');
  assert.equal(validateDecideBody({ machine: SELF, id: 'x', decision: 'dismissed' }).payload.error, 'invalid_decision');
  // An optional string sessionId rides a dismiss; a non-string is refused, not coerced.
  assert.equal(validateDecideBody({ machine: SELF, id: 'question:q1', decision: 'dismiss', sessionId: 's1' }), null);
  assert.equal(validateDecideBody({ machine: SELF, id: 'question:q1', decision: 'dismiss', sessionId: 7 }).payload.error, 'session_id_invalid');
});

test('a LOCAL dismiss answers 200 {state:dismissed} and calls NO kind resolver', async () => {
  const dismissed = [];
  const { decider, calls } = makeDecider({
    dismissAsk: (id, fingerprint) => { dismissed.push({ id, fingerprint }); return true; },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'dismiss' } });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'dismissed' } });
  assert.deepEqual(dismissed, [{ id: 'approval:req-1', fingerprint: '' }]);
  assert.deepEqual(calls.execute, [], 'the approval executor never runs');
  assert.deepEqual(calls.grants, [], 'the access store never runs');
  assert.deepEqual(calls.denied, []);
  assert.deepEqual(calls.cleared, [], 'no attention is cleared — the approval is still pending in its session');
  assert.equal(calls.forwarded.length, 0);
});

test('dismiss is valid for EVERY kind — including grant, which allow/deny refuse', async () => {
  const asks = [
    { ...approvalAsk(), id: 'grant:g-1', kind: 'grant', actions: ['open'], ref: { grantId: 'g-1' } },
    { ...approvalAsk(), id: 'question:q-1', kind: 'question', actions: ['open'], ref: { questionId: 'q-1' } },
    { ...approvalAsk(), id: 'choice:sess-1', kind: 'choice', actions: ['open'], ref: {} },
    approvalAsk(),
    accessAsk(),
  ];
  const dismissed = [];
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks }),
    dismissAsk: (id, fingerprint) => { dismissed.push({ id, fingerprint }); return true; },
  });
  for (const id of ['grant:g-1', 'question:q-1', 'choice:sess-1', 'approval:req-1', 'access:pend-1']) {
    const answer = await decider.decide({ req: REQ, body: { machine: SELF, id, decision: 'dismiss' } });
    assert.equal(answer.status, 200, `${id} is dismissable`);
    assert.equal(answer.payload.state, 'dismissed');
  }
  assert.deepEqual(dismissed.map((entry) => entry.id),
    ['grant:g-1', 'question:q-1', 'choice:sess-1', 'approval:req-1', 'access:pend-1']);
  assert.deepEqual(dismissed.map((entry) => entry.fingerprint), ['', '', '', '', ''],
    'a non-choice id is keyed by the id ALONE, whatever a caller sent as its fingerprint');
  assert.deepEqual(calls.execute, [], 'nothing was resolved');
  assert.deepEqual(calls.denied, []);
});

test('a choice dismiss carries the MENU fingerprint (body first, the row’s own capture as fallback)', async () => {
  const choice = { ...approvalAsk(), id: 'choice:sess-1', kind: 'choice', actions: ['open'], ref: {}, choice: { fingerprint: 'row-F', options: [{ value: '1', label: 'One' }] } };
  const dismissed = [];
  const { decider } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [choice] }),
    dismissAsk: (id, fingerprint) => { dismissed.push({ id, fingerprint }); return true; },
  });
  await decider.decide({ req: REQ, body: { machine: SELF, id: 'choice:sess-1', decision: 'dismiss', fingerprint: 'body-F' } });
  await decider.decide({ req: REQ, body: { machine: SELF, id: 'choice:sess-1', decision: 'dismiss' } });
  assert.deepEqual(dismissed, [
    { id: 'choice:sess-1', fingerprint: 'body-F' },
    { id: 'choice:sess-1', fingerprint: 'row-F' },
  ]);
});

test('a dismiss carries its sessionId — locally to dismissAsk, and on the forwarded body', async () => {
  // LOCAL: _decideDismiss hands the session to the outbox's dismiss(id, fingerprint, sessionId), so the
  // persisted row names the session a later round can prune on positive evidence.
  const dismissed = [];
  const local = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [approvalAsk()] }),
    dismissAsk: (id, fingerprint, sessionId) => { dismissed.push({ id, fingerprint, sessionId }); return true; },
  });
  const answer = await local.decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'dismiss', sessionId: 'sess-9' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(dismissed, [{ id: 'approval:req-1', fingerprint: '', sessionId: 'sess-9' }]);

  // FORWARDED: the session rides the forwarded body, right next to the fingerprint.
  const remote = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
  });
  await remote.decider.decide({ req: REQ, body: { machine: BOX, id: 'question:q-9', decision: 'dismiss', fingerprint: 'menu-F', sessionId: 'sess-9' } });
  assert.deepEqual(JSON.parse(remote.calls.forwarded[0].body),
    { machine: BOX, id: 'question:q-9', decision: 'dismiss', fingerprint: 'menu-F', sessionId: 'sess-9' });
  // A dismiss WITHOUT a sessionId keeps today's exact body (the key is not present at all).
  await remote.decider.decide({ req: REQ, body: { machine: BOX, id: 'question:q-9', decision: 'dismiss' } });
  assert.deepEqual(JSON.parse(remote.calls.forwarded[1].body),
    { machine: BOX, id: 'question:q-9', decision: 'dismiss', fingerprint: '' });
});

test('an id that is not in the local snapshot gets the SAME "gone" answer as allow/deny', async () => {
  const { decider, calls } = makeDecider({ dismissAsk: () => { throw new Error('must not be called'); } });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'question:vanished', decision: 'dismiss' } });
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.payload, { error: 'already_decided', decidedBy: null });
  assert.equal(calls.execute.length, 0);
});

test('a foreign machine is forwarded with decision=dismiss + fingerprint, and its answer returns verbatim', async () => {
  const ownerAnswer = { ok: true, state: 'dismissed' };
  const { decider, calls } = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(ownerAnswer) };
    },
    dismissAsk: () => { throw new Error('a remote item is never dismissed locally'); },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'question:q-9', decision: 'dismiss', fingerprint: 'menu-F' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, { ...ownerAnswer, answeredBy: BOX, relayedBy: SELF }, 'the owner’s body is relayed verbatim');
  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.forwarded[0].pathname, '/api/owner-asks/decide');
  assert.deepEqual(JSON.parse(calls.forwarded[0].body),
    { machine: BOX, id: 'question:q-9', decision: 'dismiss', fingerprint: 'menu-F' });
  // The fingerprint rides an empty one too, so the owner keys the dismissal the same way this hub would.
  const again = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
  });
  await again.decider.decide({ req: REQ, body: { machine: BOX, id: 'question:q-9', decision: 'dismiss' } });
  assert.deepEqual(JSON.parse(again.calls.forwarded[0].body),
    { machine: BOX, id: 'question:q-9', decision: 'dismiss', fingerprint: '' });
  // A DERIVED question dismiss is durable-recorded and 202-queued, not forwarded.
  const derived = makeDecider({
    merged: () => ({ at: 0, machines: [], asks: [{ ...approvalAsk(), id: 'question:q-9', machine: BOX, derived: true }] }),
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
  });
  const refused = await derived.decider.decide({ req: REQ, body: { machine: BOX, id: 'question:q-9', decision: 'dismiss' } });
  assert.equal(refused.status, 202);
  assert.deepEqual(refused.payload, { ok: true, queued: true, derived: true });
  assert.equal(derived.calls.forwarded.length, 0, 'a derived machine runs no decide route — nothing is forwarded');
});

test('allow/deny/choose bodies are byte-identical to before (dismiss changed no existing branch)', async () => {
  const { decider, calls } = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
  });
  await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'deny', ttlSec: 60 } });
  await decider.decide({ req: REQ, body: { machine: BOX, id: 'choice:sess-1', decision: 'choose', value: '2', fingerprint: 'F' } });
  await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.deepEqual(calls.forwarded.map((input) => JSON.parse(input.body)), [
    { machine: BOX, id: 'approval:req-9', decision: 'deny', ttlSec: 60 },
    { machine: BOX, id: 'choice:sess-1', decision: 'choose', value: '2', fingerprint: 'F' },
    { machine: BOX, id: 'approval:req-9', decision: 'allow' },
  ]);
  const unknown = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'nonsense' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.payload.error, 'invalid_decision');
});

test('no outbox wired → a local dismiss answers 503 instead of a success nothing acted on', async () => {
  const { decider } = makeDecider(); // dismissAsk defaults to null
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'dismiss' } });
  assert.equal(answer.status, 503);
  assert.equal(answer.payload.error, 'owner_asks_unavailable');
});

// The box REFUSES a dismiss of a non-dismissible ask (a hook park)

test('a dismiss of a dismissible:false item → 409 not_dismissible, the writer never runs', async () => {
  const park = approvalAsk({ id: 'approval:hook-1', dismissible: false, ref: { approvalId: 'hook-1', attentionKind: 'hook_park' } });
  const written = [];
  // The snapshot models the outbox's own rule: an id the writer recorded is gone from the next frame.
  const hidden = new Set();
  const { decider } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: hidden.has('approval:hook-1') ? [] : [park] }),
    dismissAsk: (id) => { written.push(id); hidden.add(id); return true; },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:hook-1', decision: 'dismiss', sessionId: 'sess-1' } });
  assert.equal(answer.status, 409, `dismiss refused: ${JSON.stringify(answer.payload)}`);
  assert.deepEqual(answer.payload, { ok: false, error: 'not_dismissible' });
  assert.deepEqual(written, [], 'dismissAsk is never called for a non-dismissible ask');
  // The ask STAYS in the next snapshot: a fresh decide still finds it, so Allow still resolves it.
  const still = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:hook-1', decision: 'allow' } });
  assert.equal(still.status, 200, 'the refused ask is still offered — Allow still resolves it');
});

test('a dismiss of a dismissible item of the SAME session still returns 200 dismissed', async () => {
  const park = approvalAsk({ id: 'approval:hook-1', dismissible: false, ref: { approvalId: 'hook-1', attentionKind: 'hook_park' } });
  const other = approvalAsk({ id: 'approval:ap-2', dismissible: true, ref: { approvalId: 'ap-2', attentionKind: 'native' } });
  const written = [];
  const { decider } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [park, other] }),
    dismissAsk: (id) => { written.push(id); return true; },
  });
  const refused = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:hook-1', decision: 'dismiss', sessionId: 'sess-1' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.payload.error, 'not_dismissible');
  const ok = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:ap-2', decision: 'dismiss', sessionId: 'sess-1' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.payload, { ok: true, state: 'dismissed' });
  assert.deepEqual(written, ['approval:ap-2'], 'only the dismissible item of the same session was written');
});

test('the refusal logs ONE line per id, naming the id and no command text', async () => {
  const logs = [];
  const park = approvalAsk({
    id: 'approval:hook-1', dismissible: false, detail: 'rm -rf /very/secret/path',
    ref: { approvalId: 'hook-1', attentionKind: 'hook_park' },
  });
  const { decider } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [park] }),
    dismissAsk: () => true,
    log: (line) => logs.push(line),
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:hook-1', decision: 'dismiss' } });
    assert.equal(answer.status, 409);
  }
  const refused = logs.filter((line) => line.includes('not_dismissible'));
  assert.equal(refused.length, 1, 'one line per id per process');
  assert.ok(refused[0].includes('approval:hook-1'), 'the line names the id');
  assert.ok(!refused[0].includes('rm -rf') && !refused[0].includes('secret') && !refused[0].includes('/very'),
    'never the command text or a path');
});

test('a hub forwards the dismiss and relays the box\'s 409 not_dismissible verbatim', async () => {
  const { decider, calls } = makeDecider({
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      // The owning box refuses: the hub must relay the status AND the body untouched.
      return { ok: true, status: 409, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'not_dismissible' }) };
    },
    dismissAsk: () => { throw new Error('a remote item is never dismissed locally'); },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:hook-1', decision: 'dismiss', sessionId: 'sess-1' } });
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.payload, { ok: false, error: 'not_dismissible', answeredBy: BOX, relayedBy: SELF });
  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.forwarded[0].pathname, '/api/owner-asks/decide');
  assert.deepEqual(JSON.parse(calls.forwarded[0].body),
    { machine: BOX, id: 'approval:hook-1', decision: 'dismiss', fingerprint: '', sessionId: 'sess-1' });
});

test('the dismissal file round-trips across a restart, and a corrupt one is a READ FAULT', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const api = require('../lib/api/owner-asks');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-ask-dismiss-'));
  const previous = process.env.CTM_DATA_DIR;
  try {
    process.env.CTM_DATA_DIR = dir;
    // The boot store is ASYNC (node:fs/promises): bin/main-thread-lint.js refuses a new synchronous
    // filesystem call on the server's main thread, so load()/save() answer promises (the outbox observes
    // both — lib/owner-asks.js `_loadStoredDismissals`/`_persistDismissals`).
    assert.equal(await api._dismissStore().load(), null, 'no file yet: nothing has been dismissed on this machine');

    await api._dismissStore().save([{ id: 'question:q1', fingerprint: '' }, { id: 'choice:s1', fingerprint: 'F' }]);
    // A "restart" reads it back byte-for-byte, and tmp-then-rename left no half-file behind.
    assert.deepEqual(await api._dismissStore().load(),
      [{ id: 'question:q1', fingerprint: '' }, { id: 'choice:s1', fingerprint: 'F' }]);
    assert.deepEqual(fs.readdirSync(dir), ['owner-asks-dismissed.json']);

    // A corrupt file is NOT silently "nothing dismissed": it rejects, so the outbox reports it once and
    // starts from an empty set (an ask is shown again rather than hidden forever).
    fs.writeFileSync(path.join(dir, 'owner-asks-dismissed.json'), '{not json');
    await assert.rejects(() => api._dismissStore().load());
  } finally {
    if (previous === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================================
// A decision on a VANISHED access ask must NAME what happened — a tombstone, or an honest
// `ask_expired` — never a bare `already_decided` the surface could read as success while
// nothing was granted. Every decide outcome leaves one audit row on the machine
// that answered it.
// ===========================================================================================

test('a local access ask with no row AND no tombstone → 409 ask_expired with the message', async () => {
  const { decider, calls } = makeDecider({ pendingTombstoneOf: () => null });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-gone', decision: 'allow' } });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.error, 'ask_expired');
  assert.equal(answer.payload.outcome, undefined, 'no tombstone invents no outcome');
  assert.match(answer.payload.message, /no longer open on hub-a/);
  assert.match(answer.payload.message, /next call will raise a new one/);
  assert.equal(calls.grants.length, 0, 'nothing was granted for a vanished ask');
});

test('a tombstone names what happened — expired, allow or deny — with the time it was recorded', async () => {
  const cases = [
    ['expired', /expired before it was answered/],
    ['allow', /already allowed/],
    ['deny', /already denied/],
  ];
  for (const [outcome, pattern] of cases) {
    const { decider } = makeDecider({ pendingTombstoneOf: (id) => (id === 'pend-42' ? { outcome, at: 1700000000123 } : null) });
    const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-42', decision: 'allow' } });
    assert.equal(answer.status, 409, outcome);
    assert.equal(answer.payload.error, 'already_decided', outcome);
    assert.equal(answer.payload.outcome, outcome, outcome);
    assert.equal(answer.payload.decidedAt, 1700000000123, outcome);
    assert.match(answer.payload.message, pattern, outcome);
  }
});

test('the tombstone is read by the PENDING id (the `access:` prefix is stripped), and only for access ids', async () => {
  const seen = [];
  const { decider } = makeDecider({
    pendingTombstoneOf: (id) => { seen.push(id); return null; },
  });
  await decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-77', decision: 'allow' } });
  assert.deepEqual(seen, ['pend-77'], 'the reader is handed the pending id, exactly as records it');
  // A NON-access id never consults the tombstone store — it keeps today's bare answer.
  const other = makeDecider({ pendingTombstoneOf: () => { throw new Error('not consulted for a non-access id'); } });
  const answer = await other.decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:never-existed', decision: 'allow' } });
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.payload, { error: 'already_decided', decidedBy: null });
});

test('EVERY local decide outcome (200/400/409/500 and the 403 gate) writes exactly one decide row', async () => {
  const rows = [];
  const auditOwnerAsk = (entry) => { rows.push(entry); return entry; };
  const decided = (answer) => rows.filter((row) => row.kind === 'decide' && row.itemId === answer.itemId);

  // 200 — a local approval allow.
  const ok = makeDecider({ auditOwnerAsk });
  assert.equal((await ok.decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } })).status, 200);
  // 409 — the access ask is gone, with no tombstone.
  assert.equal((await ok.decider.decide({ req: REQ, body: { machine: SELF, id: 'access:gone-1', decision: 'allow' } })).status, 409);
  // 400 — the grant card owns this item, so this route refuses it (a grant row IS in the snapshot).
  const withGrant = makeDecider({
    auditOwnerAsk,
    localSnapshot: () => ({ machine: SELF, asks: [{ ...approvalAsk(), id: 'grant:g-1', kind: 'grant', ref: { grantId: 'g-1' } }] }),
  });
  assert.equal((await withGrant.decider.decide({ req: REQ, body: { machine: SELF, id: 'grant:g-1', decision: 'allow' } })).status, 400);
  // 500 — the allow wrote a grant the post-condition reader cannot see.
  const unindexed = makeDecider({ auditOwnerAsk, tierGrantLive: () => false });
  assert.equal((await unindexed.decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-1', decision: 'allow' } })).status, 500);
  // 403 — the gate refused the click before any read.
  const gated = makeDecider({ auditOwnerAsk, ownerAuthOf: () => ({ ok: false }) });
  assert.equal((await gated.decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } })).status, 403);

  const decideRows = rows.filter((row) => row.kind === 'decide');
  assert.equal(decideRows.length, 5, 'one decide row per outcome, and no more');
  assert.deepEqual(decideRows.map((row) => row.status), [200, 409, 400, 500, 403], 'each row carries the HTTP status the owner saw');
  assert.deepEqual(decideRows.map((row) => row.code), ['', 'ask_expired', 'use_grant_card', 'grant_not_effective', 'owner_required'], 'and, on a refusal, the code');
  // The 409 names the vanished id even though no item was found, so a census can join it to the ask.
  assert.equal(decideRows[1].itemId, 'access:gone-1');
  assert.equal(decideRows[1].machineId, SELF);
  assert.equal(decideRows[1].decision, 'allow');
  assert.equal(decided({ itemId: 'access:gone-1' }).length, 1, 'exactly one row for the gone ask');
  // 's tombstone answer writes its own row too (still exactly one per decide).
  const tomb = makeDecider({ auditOwnerAsk, pendingTombstoneOf: () => ({ outcome: 'expired', at: 5 }) });
  assert.equal((await tomb.decider.decide({ req: REQ, body: { machine: SELF, id: 'access:pend-vanished', decision: 'deny' } })).status, 409);
  const tombRows = rows.filter((row) => row.itemId === 'access:pend-vanished' && row.status === 409);
  assert.equal(tombRows.length, 1, 'the tombstone 409 is one row too');
  assert.equal(tombRows[0].code, 'already_decided');
});

test('the FORWARDING hub records the forwarded status it returned', async () => {
  const rows = [];
  const { decider, calls } = makeDecider({
    auditOwnerAsk: (entry) => { rows.push(entry); return entry; },
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 403, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'step_up_required' }) };
    },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'access:pend-9', decision: 'allow' } });
  assert.equal(answer.status, 403, 'the owner’s status is relayed verbatim');
  const decideRows = rows.filter((row) => row.kind === 'decide');
  assert.equal(decideRows.length, 1, 'the forwarding surface records the forwarded outcome once');
  assert.equal(decideRows[0].status, 403);
  assert.equal(decideRows[0].code, 'step_up_required');
  assert.equal(decideRows[0].machineId, BOX, 'the row names the machine that owns the ask');
  assert.equal(decideRows[0].itemId, 'access:pend-9');
  // The row names who answered and, when a relay was refused, the member's status.
  assert.equal(decideRows[0].answeredBy, BOX, 'the relaying hub records the member as the answerer');
  assert.equal(decideRows[0].upstreamStatus, 0, 'a verbatim relay has no upstream status of its own');
});

// ===========================================================================================
// The approval-reliability rule.
//
// The DECIDER half of the record: a SUCCESSFUL local decision is written into the OWNING machine's
// ledger with its provenance (`by`/`hub`) — a row the requester and EM can read.
// It needs no route module, so it stays in the unit tier. The STATUS half (`GET /api/owner-asks/status`
// and `/ledger-summary`, plus their registration) requires `../lib/api/owner-asks` and
// `../lib/api-router`, which tools/classify-test-tier.js calls `requires-heavy-module`, and now lives in
// tests-integration/owner-asks-status.test.js (bin/test-tier-lint.js is the ratchet).
// ===========================================================================================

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

test('a successful LOCAL decision lands in the owning ledger with its provenance', async () => {
  const ledger = makeLedger();
  await ledger.ready;
  ledger.observe([approvalAsk(), accessAsk()]);

  const { decider } = makeDecider({ ledger, now: () => 1000 });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.equal(ledger.get('approval:req-1').state, 'decided', 'the owning machine now knows what happened');
  assert.deepEqual(ledger.get('approval:req-1').outcome, { decision: 'allow', by: 'inbox', hub: SELF, at: 1000 });

  // A request that arrived over the POOL names the PEER hub — the same provenance the `source`
  // string carries, so the ledger and the resolver agree on who decided.
  const pool = makeDecider({
    ledger,
    now: () => 1000,
    ownerAuthOf: POOL_PEER,
    localSnapshot: () => ({ machine: SELF, asks: [approvalAsk(), accessAsk()] }),
  });
  const poolReq = { method: 'POST', url: '/api/owner-asks/decide', headers: { [OWNER_ASSERT_HEADER]: 'hub-z' } };
  const denied = await pool.decider.decide({ req: poolReq, body: { machine: SELF, id: 'access:pend-1', decision: 'deny' } });
  assert.equal(denied.status, 200);
  assert.equal(ledger.get('access:pend-1').outcome.hub, 'hub-z', 'the peer hub is named, not this machine');

  // A refusal is not a decision, and a dismiss resolves nothing — neither records.
  const gated = makeDecider({ ledger, now: () => 1000, ownerAuthOf: () => ({ ok: false }) });
  assert.equal((await gated.decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'deny' } })).status, 403);
  assert.equal(ledger.get('approval:req-1').outcome.decision, 'allow', 'the 403 wrote nothing');
  const dismisser = makeDecider({ ledger, now: () => 1000, dismissAsk: () => true });
  assert.equal((await dismisser.decider.decide({ req: { method: 'POST', url: '/api/owner-asks/decide', headers: {} }, body: { machine: SELF, id: 'approval:req-1', decision: 'dismiss' } })).status, 200);
  assert.equal(ledger.get('approval:req-1').outcome.decision, 'allow', 'a dismiss is not a decision');
});

// A decide that reached the OWNER over the peer-control leg
// must record the AUTHENTICATED hub (req.ctmAuth.peerInstanceId), not the `browser:cors` label the hub's
// own page minted into the assertion. The owner assertion is only a fallback for a request with no peer id.
test('a peer-control decide records the VERIFIED hub id, not the owner-assert label', async () => {
  const recorded = [];
  const spyLedger = { decided: (id, opts) => { recorded.push({ id, ...opts }); return true; } };
  const { decider } = makeDecider({ ledger: spyLedger, now: () => 1000, machineNameFor: (m) => (m === 'hub-z9' ? 'Hub Z nine' : '') });
  // H forwarded the owner's click: its assertion says browser:cors, but the transport proved H's id.
  const peerReq = { method: 'POST', url: '/api/owner-asks/decide', headers: { [OWNER_ASSERT_HEADER]: 'browser:cors' }, ctmAuth: { authenticated: true, isLoopback: false, source: 'machine-pool', peerInstanceId: 'hub-z9' } };
  const answer = await decider.decide({ req: peerReq, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.equal(recorded[0].hub, 'hub-z9', 'the authenticated peer hub, never the browser:cors transport label');
  assert.equal(recorded[0].hubName, 'Hub Z nine', 'the row names the hub when a name reader is wired');
  assert.equal(hubInstanceIdOf(peerReq, () => SELF, BROWSER), 'hub-z9', 'the same rule drives the resolver source');

  // A LOCAL click carries no verified peer id -> today's owner-assert/self rule is unchanged.
  const local = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  assert.equal(local.status, 200);
  assert.equal(recorded[1].hub, SELF, 'a local decide keeps this machine as the hub');
  assert.equal(recorded[1].hubName, undefined, 'no name reader answer for self -> no hubName field');
  assert.equal(hubInstanceIdOf(REQ, () => SELF, BROWSER), SELF);
});

// THE DECISION OUTBOX. A hub holds an admitted decision while the target is stale or the forward
// answers a transport 503, and delivers it on the next live frame. The owner-assert is
// CAPTURED at click time; one outcome, row and push per exit. All DI — no server, no port.

const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { createDecisionOutbox, DECISION_OUTBOX_TTL_MS } = require('../lib/owner-ask-decision-outbox');
const ownerAsksApi = require('../lib/api/owner-asks');

/** One macrotask flush — enough to drain the fire-and-forget delivery the sink kicks off. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function outboxFrame(machine, { bootId = 'boot-1', seq = 1, asks = [] } = {}) {
  return { type: 'owner-asks', machine, machineName: 'Box B', bootId, seq, at: 0, asks, truncated: false };
}

function outboxAsk(machine, id) {
  return { id, kind: 'access', machine, machineName: 'Box B', sessionId: '', sessionLabel: '', title: id, detail: '', createdAt: 1, expiresAt: null, actions: ['allow', 'deny', 'open'], ref: { pendingId: id, tier: 'exec', callerMachine: machine, callerSessionId: 'sess-b' } };
}

/** The whole lane with plain fakes: the REAL outbox, hub store, decider and boot sink wrapper.*/
function makeOutboxWorld() {
  let clock = 1_700_000_000_000;
  let mintCalls = 0;
  let respond = () => ({ ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) });
  const audited = [];
  const changes = [];
  const broadcasts = [];
  const forwarded = [];
  const outbox = createDecisionOutbox({
    now: () => clock,
    log: () => {},
    audit: (row) => { audited.push(row); },
    onChange: (machine) => { changes.push(machine); if (hub) hub.onLocalChange(); },
  });
  let hub = null;
  hub = createOwnerAskHub({
    selfInstanceId: () => SELF,
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: (frame) => broadcasts.push(frame),
    queuedFor: (machine) => outbox.pendingFor(machine),
    now: () => clock,
    log: () => {},
  });
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    localSnapshot: () => ({ machine: SELF, asks: [] }),
    merged: () => hub.merged(),
    outbox,
    isStale: (machine) => hub.isStale(machine),
    setOf: (machine) => hub.setOf(machine),
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    // The proof: a per-click counter. Delivery must NEVER call this again.
    mintOwnerAssert: () => { mintCalls += 1; return `assert-${mintCalls}`; },
    forwardMachineHttp: async (input) => { forwarded.push(input); return respond(input); },
    statusFor: statusForApprovalResolveResult,
    publicResolveBody: publicApprovalResolveBody,
    log: () => {},
  });
  const sink = ownerAsksApi.ownerAskSink(hub, decider);
  return {
    outbox, hub, decider, sink, audited, changes, broadcasts, forwarded,
    advance: (ms) => { clock += ms; return clock; },
    setForward: (fn) => { respond = fn; },
    mintCalls: () => mintCalls,
  };
}

// A decide on a STALE machine answers 202 queued, and nothing is forwarded

test('a decide on a stale machine answers 202 {ok,queued,expiresAt} and forwards nothing', async () => {
  const w = makeOutboxWorld();
  const ask = outboxAsk(BOX, 'access:p1');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  w.hub.noteLinkDown(BOX); // the link dropped -> the set is stale
  assert.equal(w.hub.isStale(BOX), true);

  const answer = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow', ttlSec: 3600 } });
  assert.equal(answer.status, 202);
  assert.deepEqual(answer.payload, { ok: true, queued: true, machine: BOX, id: 'access:p1', expiresAt: 1_700_000_000_000 + DECISION_OUTBOX_TTL_MS });
  assert.equal(w.forwarded.length, 0, 'nothing is forwarded into a dead link');

  const pending = w.outbox.pendingFor(BOX);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, 'access:p1');
  assert.equal(pending[0].decision, 'allow');
  assert.equal(pending[0].ttlSec, 3600);
  assert.equal(pending[0].ownerAssert, undefined, 'the public view NEVER carries the captured owner-assert');
  assert.equal(w.mintCalls(), 1, 'the owner-assert is minted once, at click time');
});

// The next equal-seq frame forwards it exactly once with the CAPTURED assert

test('the next live frame forwards the queued decision exactly once with its captured owner-assert', async () => {
  const w = makeOutboxWorld();
  const ask = outboxAsk(BOX, 'access:p1');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  w.hub.noteLinkDown(BOX);
  const queued = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  assert.equal(queued.status, 202);

  // The link reopens and the box re-sends its UNCHANGED set through the real sink.
  const accepted = w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  assert.equal(accepted, true, 'the equal-seq re-send clears stale');
  await flush();
  await flush();

  assert.equal(w.forwarded.length, 1, 'the queued decision is forwarded exactly once');
  const sent = w.forwarded[0];
  assert.equal(sent.pathname, '/api/owner-asks/decide');
  assert.equal(sent.machine.instanceId, BOX);
  assert.equal(sent.extraHeaders[OWNER_ASSERT_HEADER], 'assert-1', 'the string captured at click, not a fresh mint');
  assert.deepEqual(JSON.parse(sent.body), { machine: BOX, id: 'access:p1', decision: 'allow' });
  assert.equal(w.mintCalls(), 1, 'delivery never re-mints the owner-assert');
  assert.equal(w.outbox.pendingFor(BOX).length, 0, 'a delivered entry has left the outbox');
  assert.deepEqual(w.audited.map((row) => row.outcome), ['delivered']);

  // The owner recorded the allow and the box's next frame (seq 2) no longer carries the ask.
  w.hub.noteFrame(BOX, outboxFrame(BOX, { seq: 2, asks: [] }));
  assert.deepEqual(w.hub.merged().asks, [], 'the card is gone once the box re-frames without it');
  assert.equal(w.forwarded.length, 1, 'nothing is forwarded a second time');
});

test('an equal-seq re-send while ALREADY live does NOT re-forward (the outbox is empty)', async () => {
  const w = makeOutboxWorld();
  const ask = outboxAsk(BOX, 'access:p1');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  assert.equal(w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] })), false, 'a duplicate changes nothing');
  await flush();
  assert.equal(w.forwarded.length, 0);
});

// The click is queued while the SET IS LIVE (only the HTTP forward failed), so the keepalive —
// not a stale→live edge — is what delivers it. Fails while the sink only acts on `noteFrame === true`.
test('an equal-seq keepalive on a LIVE set delivers the queued decision, exactly once', async () => {
  const w = makeOutboxWorld();
  const ask = outboxAsk(BOX, 'access:p1');
  assert.equal(w.sink.noteFrame(BOX, outboxFrame(BOX, { seq: 1, asks: [ask] })), true);
  assert.equal(w.hub.isStale(BOX), false, 'the control link is up');
  w.setForward(() => ({ ok: true, status: 503, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'machine_tls_handshake_timeout' }) }));
  const queued = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  assert.equal(queued.status, 202, 'a transport 503 queues even though the set is live');
  assert.equal(w.hub.isStale(BOX), false, 'the set never went stale');

  // The failed click attempt is already one forward, so count the DELTA from here.
  const before = w.forwarded.length;
  w.setForward(() => ({ ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) }));
  // An ordinary 30 s KEEPALIVE: the same boot and seq, so `noteFrame` returns false…
  assert.equal(w.sink.noteFrame(BOX, outboxFrame(BOX, { seq: 1, asks: [ask] })), false, 'a keepalive changes nothing');
  await flush();
  await flush();
  // …but the set is live, so the queued decision still goes out — once, with its captured assert.
  assert.equal(w.forwarded.length - before, 1, 'the keepalive delivers the queued decision exactly once');
  assert.equal(w.forwarded[w.forwarded.length - 1].extraHeaders[OWNER_ASSERT_HEADER], 'assert-1', 'the assert captured at click');
  assert.equal(w.mintCalls(), 1, 'delivery re-mints nothing');
  assert.deepEqual(w.audited.map((row) => row.outcome), ['delivered']);
  assert.equal(w.outbox.pendingFor(BOX).length, 0);

  // A frame while the set IS stale forwards nothing.
  const w2 = makeOutboxWorld();
  assert.equal(w2.sink.noteFrame(BOX, outboxFrame(BOX, { seq: 1, asks: [ask] })), true);
  w2.setForward(() => ({ ok: true, status: 503, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'machine_restarting' }) }));
  assert.equal((await w2.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } })).status, 202);
  w2.hub.noteLinkDown(BOX);
  const staleBefore = w2.forwarded.length;
  assert.equal(w2.sink.noteFrame(BOX, outboxFrame(BOX, { seq: 0, asks: [ask] })), false, 'an out-of-order frame leaves the set stale');
  await flush();
  assert.equal(w2.forwarded.length - staleBefore, 0, 'nothing is delivered while the set is stale');
  assert.deepEqual(w2.audited, [], 'and nothing settles');
  assert.equal(w2.outbox.pendingFor(BOX).length, 1, 'the entry stays queued for the next live frame');
});

// The phone-approve coordinator alias rule.
// The rule lives here (its outbox lane is this file's); and the audit row moved to
// tests/owner-asks-relay-stamp.test.js with the stamp itself (both files stay under 1500
// lines). The shared delivery rule is narrowed: a member's
// credential refusal is a gateway failure (502 owner_refused_relay); transport 503 still queues.

test('a 503 transport answer still queues the decision and answers 202 (unchanged)', async () => {
  for (const code of ['machine_unreachable', 'machine_restarting', 'machine_tls_handshake_timeout']) {
    const w = makeOutboxWorld();
    w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
    w.setForward(() => ({ ok: true, status: 503, contentType: 'application/json', text: JSON.stringify({ ok: false, error: code }) }));
    const answer = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'deny' } });
    assert.equal(answer.status, 202, `${code} is a transport failure`);
    assert.equal(answer.payload.queued, true);
    assert.equal(w.outbox.pendingFor(BOX).length, 1);
  }
});

// A new bootId, an ask that left the set, a 409 already_decided and expiry each settle

test('a NEW bootId settles the entry moot, and it is never forwarded again', async () => {
  const w = makeOutboxWorld();
  w.hub.noteFrame(BOX, outboxFrame(BOX, { bootId: 'boot-1', asks: [outboxAsk(BOX, 'access:p1')] }));
  w.hub.noteLinkDown(BOX);
  assert.equal((await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } })).status, 202);
  // The box REBOOTED: a new boot replaces the set, so the captured bootId no longer matches.
  assert.equal(w.sink.noteFrame(BOX, outboxFrame(BOX, { bootId: 'boot-2', seq: 0, asks: [outboxAsk(BOX, 'access:p1')] })), true);
  await flush();
  assert.equal(w.forwarded.length, 0, 'a moot entry is never forwarded');
  assert.deepEqual(w.audited.map((row) => [row.outcome, row.detail]), [['moot', 'new_boot']]);
  assert.equal(w.outbox.pendingFor(BOX).length, 0);
});

test('an ask that LEFT the set settles moot (same boot, id gone)', async () => {
  const w = makeOutboxWorld();
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
  w.hub.noteLinkDown(BOX);
  await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  // The box's next frame no longer carries the ask (it was settled elsewhere / pruned).
  assert.equal(w.sink.noteFrame(BOX, outboxFrame(BOX, { seq: 2, asks: [] })), true);
  await flush();
  assert.equal(w.forwarded.length, 0);
  assert.deepEqual(w.audited.map((row) => [row.outcome, row.detail]), [['moot', 'ask_left_set']]);
});

test('a 409 already_decided / ask_expired at delivery settles settled_elsewhere', async () => {
  for (const code of ['already_decided', 'ask_expired']) {
    const w = makeOutboxWorld();
    const ask = outboxAsk(BOX, 'access:p1');
    w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
    w.hub.noteLinkDown(BOX);
    await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
    w.setForward(() => ({ ok: true, status: 409, contentType: 'application/json', text: JSON.stringify({ ok: false, error: code }) }));
    w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
    await flush();
    assert.equal(w.forwarded.length, 1);
    assert.deepEqual(w.audited.map((row) => [row.outcome, row.detail]), [['settled_elsewhere', { status: 409, error: code }]]);
  }
});

test('a refused delivery settles refused with {status, error}', async () => {
  const w = makeOutboxWorld();
  const ask = outboxAsk(BOX, 'access:p1');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  w.hub.noteLinkDown(BOX);
  await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  w.setForward(() => ({ ok: true, status: 500, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'grant_not_effective' }) }));
  w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  await flush();
  assert.deepEqual(w.audited.map((row) => [row.outcome, row.detail]), [['refused', { status: 500, error: 'grant_not_effective' }]]);
  assert.equal(w.outbox.pendingFor(BOX).length, 0, 'a refused entry leaves the outbox');
});

test('expiry settles expired_undelivered and the entry is never forwarded', async () => {
  const w = makeOutboxWorld();
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
  w.hub.noteLinkDown(BOX);
  await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  w.advance(DECISION_OUTBOX_TTL_MS + 1); // the outage outlasted the 15-minute TTL
  w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
  await flush();
  assert.equal(w.forwarded.length, 0);
  assert.deepEqual(w.audited.map((row) => [row.outcome, row.detail]), [['expired_undelivered', 'expired_before_delivery']]);
});

// Cancel removes it

test('{cancelQueued:true} removes the entry (200), and a second cancel is 404 not_queued', async () => {
  const w = makeOutboxWorld();
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
  w.hub.noteLinkDown(BOX);
  await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  assert.equal(w.outbox.pendingFor(BOX).length, 1);

  const cancelled = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', cancelQueued: true } });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.payload, { ok: true, cancelled: true });
  assert.equal(w.outbox.pendingFor(BOX).length, 0);
  assert.deepEqual(w.audited.map((row) => row.outcome), ['cancelled']);

  const again = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', cancelQueued: true } });
  assert.equal(again.status, 404);
  assert.deepEqual(again.payload, { ok: false, error: 'not_queued' });

  // A cancelled entry is never delivered.
  w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
  await flush();
  assert.equal(w.forwarded.length, 0);
});

test('Cancel is behind the owner gate — an unauthenticated cancel is 403 and removes nothing', async () => {
  const w = makeOutboxWorld();
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
  w.hub.noteLinkDown(BOX);
  await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  // A decider whose gate refuses: it is the SAME gate decide() runs for every body.
  const gateShut = createOwnerAskDecider({ selfInstanceId: () => SELF, ownerAuthOf: () => ({ ok: false }), outbox: w.outbox, isStale: () => true, setOf: () => ({ bootId: 'boot-1', askIds: new Set() }) });
  const refused = await gateShut.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', cancelQueued: true } });
  assert.equal(refused.status, 403);
  assert.equal(w.outbox.pendingFor(BOX).length, 1, 'the gate refused, so the entry is untouched');
});

// The META-TEST: N failed decides, then one live frame — exactly-once, never while stale, never after expiry. This stops a future retry-loop regression.

test('meta: N decisions held while the link is down are each forwarded exactly once on the next live frame', async () => {
  const N = 5;
  const w = makeOutboxWorld();
  const live = Array.from({ length: N }, (_, i) => outboxAsk(BOX, `access:l${i + 1}`));
  const stale = outboxAsk(BOX, 'access:old');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [stale, ...live] }));
  w.hub.noteLinkDown(BOX);

  // One decision for an entry that will EXPIRE during the outage…
  assert.equal((await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:old', decision: 'allow' } })).status, 202);
  w.advance(DECISION_OUTBOX_TTL_MS + 1);
  // …then N live ones, all queued while the link is still down.
  for (const ask of live) {
    const answer = await w.decider.decide({ req: REQ, body: { machine: BOX, id: ask.id, decision: 'allow' } });
    assert.equal(answer.status, 202);
  }
  assert.equal(w.forwarded.length, 0, 'NOTHING is forwarded while the set is stale');
  assert.equal(w.mintCalls(), N + 1, 'one owner-assert minted per click, and no more');

  // The link is live again: one equal-seq frame re-sends the unchanged set.
  assert.equal(w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [stale, ...live] })), true);
  await flush();
  await flush();

  assert.equal(w.forwarded.length, N, 'every LIVE queued decision is forwarded exactly once');
  assert.deepEqual(
    w.forwarded.map((sent) => JSON.parse(sent.body).id).sort(),
    live.map((ask) => ask.id).sort(),
    'exactly the live ids — the expired one is never forwarded',
  );
  assert.equal(new Set(w.forwarded.map((sent) => sent.extraHeaders[OWNER_ASSERT_HEADER])).size, N, 'each carries its own captured assert');
  assert.equal(w.mintCalls(), N + 1, 'delivery re-mints nothing');
  assert.equal(w.outbox.pendingFor(BOX).length, 0);
  const outcomes = w.audited.map((row) => row.outcome).sort();
  assert.deepEqual(outcomes, ['delivered', 'delivered', 'delivered', 'delivered', 'delivered', 'expired_undelivered'].sort());
  assert.equal(w.audited.filter((row) => row.outcome === 'delivered').length, N, 'exactly-once: N delivered rows, no duplicates');
});

// And the outbox module's own unit contract live in tests/owner-asks-hub.test.js, where the
// bare store tests belong — the two run against the same lib/owner-ask-decision-outbox.js.
// 's `decideAttested` contract tests live in tests/owner-asks-allow-effect.test.js.
