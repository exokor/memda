'use strict';
// @test-inputs: ../lib/api/programs.js ../lib/program/grants.js ../lib/program/owner-auth.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/auth-rules.js ../lib/remote-session-forward.js ../public/js/core/grant-card.js ../lib/api/programs/
// @test-inputs: ../lib/api/programs.js ../lib/program/grants.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/auth-rules.js ../public/js/core/grant-card.js ../lib/api/programs/ ../lib/auth-rules/

// The owner's APPROVE/DENY
// card for a pending program grant — the markup/binding module (public/js/core/grant-card.js) and the
// owner-only pending list route (GET /api/programs/grants/pending).
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3
// handle, the routes are driven through programsApi._handlers(), and the DOM is a small hand-written
// double — this file opens no port, spawns no process and requires no browser.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const Module = require('node:module');
const Database = require('better-sqlite3');
const { createProgramStore } = require('../lib/storage/program-store');
const grantsModule = require('../lib/program/grants');
const programsApi = require('../lib/api/programs');
const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
// public/js/core/grant-card.js is a browser-classic V3 served program (docs/contributing/split-files.md):
// the served URL is the only executable form, so a node consumer runs the CAPTURED program in a vm realm
// whose `module` object receives the file's own `module.exports` and whose `require` resolves its sibling
// scripts (grant-failure-text.js, grant-card-hub-asks.js). The old `require('../public/js/core/grant-card')`
// now reads the 2-line split descriptor and yields {}.
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');
let cardModule;
test.before(async () => {
  const program = await captureFrontendProgram('js/core/grant-card.js');
  const context = { module: { exports: {} }, console };
  context.require = Module.createRequire(CARD_FILE);
  runFrontendProgram(program, context);
  cardModule = context.module.exports;
});
const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});
const EM = 'sess-em';
const OTHER_EM = 'sess-em-2';
const TL = 'sess-tl';
const T0 = 1_700_000_000_000;
const SHA_A = 'a'.repeat(40);
// --- fixtures -------------------------------------------------------------------------------------

// `ownerEvidence` injects the owner-evidence reader seam (the owner's transcript rows) that the tests at
// the end of this file need; every other test calls world() and gets the production default.
function world({ ownerEvidence } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  mutate('programMemberUpsert', {
    ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const clock = { t: T0 };
  const grants = grantsModule.createGrants({ store: mutate, db, now: () => clock.t, ...(ownerEvidence ? { ownerEvidence } : {}) });
  return { db, store, mutate, grants, clock, programId, ticketId };
}
const GIT_TARGET = Object.freeze({ remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: SHA_A });
function requestGrant(w, emSessionId, overrides = {}) {
  return w.grants.requestGrant({
    programId: w.programId,
    emSessionId,
    granteeSessionId: TL,
    action: 'git_push',
    target: GIT_TARGET,
    quote: 'push memda-oss 000000000001',
    ttlMs: 60_000,
    ...overrides,
  });
}
function responseRecorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}
function jsonGet({ headers = {}, bearer = null } = {}) {
  const req = { method: 'GET', headers: { ...headers } };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  return req;
}
// The desktop owner caller is the EXISTING owner session
// — `lib/owner-policy.js` `isVerifiedOwner` — on its canonical HTTPS origin. Fetch metadata is
// no longer proof of anything, so `ownerBrowserHeaders` is now only a FORGERY these tests prove buys
// nothing.
const OWNER_ORIGIN = 'https://ctm.example.com';
function ownerSessionAuth(overrides = {}) {
  return {
    authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'os-1', ownerGeneration: 0, origin: OWNER_ORIGIN,
    stepUpFresh: false, ...overrides,
  };
}
/** A GET from the signed-in desktop owner's own page: the owner session + its own canonical origin. */
function ownerGet({ headers = {}, bearer = null } = {}) {
  const req = jsonGet({ headers: { origin: OWNER_ORIGIN, ...headers }, bearer });
  req.ctmAuth = ownerSessionAuth();
  return req;
}
function ownerBrowserHeaders() {
  return { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
}
function makeDbModule(w) {
  return {
    db: w.db,
    dbFor: () => w.db,
    getDomainDb: () => w.db,
    programStoreMutate: (op, args) => w.store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}
function pendingHandler(w) {
  programsApi.configure({ dbModule: makeDbModule(w), grants: w.grants });
  return programsApi._handlers().handleGetPendingGrants;
}
function urlOf(query) {
  return new URL('http://localhost/api/programs/grants/pending?' + query);
}
// --- bindGrantCards -------------------------------------------------------------------------------

function flush(times = 12) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  return chain;
}
function fakeResponse({ ok = true, status = 200, body = {} } = {}) {
  return { ok, status, json: async () => body };
}
function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch #${calls.length}: ${url}`);
    return next;
  };
  impl.calls = calls;
  return impl;
}
// A deliberately tiny DOM double: one root, one card, two decision buttons, one status node.
function fakeCardDom({ id = 'g_1', lane = 'lane', session = EM } = {}) {
  const status = {
    textContent: '', attrs: {},
    setAttribute(key, value) { this.attrs[key] = value; },
    removeAttribute(key) { delete this.attrs[key]; },
  };
  const card = {
    attrs: { 'data-grant-id': id, 'data-grant-lane': lane, 'data-grant-session': session },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null; },
    querySelector(selector) { return selector === '[data-grant-status]' ? status : null; },
    querySelectorAll(selector) { return selector === '[data-grant-decision]' ? buttons : []; },
  };
  const buttons = cardModule.GRANT_CARD_DECISIONS.map((decision) => ({
    decision,
    disabled: false,
    getAttribute(key) { return key === 'data-grant-decision' ? decision : null; },
    closest(selector) {
      if (selector === '[data-grant-decision]') return this;
      if (selector === '[data-grant-card]') return card;
      return null;
    },
  }));
  const listeners = [];
  const root = {
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    click(button) { for (const listener of listeners) listener.fn({ target: button, preventDefault() {} }); },
  };
  return { root, card, status, buttons, listeners };
}
// --- The poll asks ONLY for an EM session --------------------------------------------------

function fakeContainer() {
  return { innerHTML: 'stale', hidden: false };
}
function grantRow(db, id) {
  return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
}
// --- The hub forwards owner card calls to the box ---
//
// The owner views a BOX-owned EM from the hub page, and the pending grant lives in the BOX's DB (the
// hub has no programs), so the three owner calls carry `?session=<emId>` and the hub forwards them to
// the machine that owns that session. The hub MINTS `x-ctm-owner-assert` — but only after its own
// ownerAuthOf passed — and the box admits `machine-pool` + that header as the owner. Nothing here
// opens a port or spawns a process: the forwarder runs against a fake catalog + injected fetch, and
// the box side is the real handler over the real store.

const remoteForward = require('../lib/remote-session-forward');
const { ownerAuthOf: boxOwnerAuthOf, OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');
const POOL_PEER = Object.freeze({ authenticated: true, isLoopback: false, source: 'machine-pool' });
// The box admits branch (c) only for a caller whose Ed25519 signature PROVED an owner
// machine (`isOwnerMachine`, lib/peer-identity.js). `_setProbeSelfInstanceIdForTests` is that module's
// ONE test-only seam, so this hub can name itself the coordinator without touching the roster.
// The self-id test seam lives in the LEAF core (lib/peer-sign.js), so this test adds no roster/db
// closure to its require graph (the override it sets is read by lib/peer-identity.js's `_selfInstanceId`).
const peerIdentity = require('../lib/peer-sign');
const OWNER_MACHINE = 'hub-coordinator';
// Set at LOAD, not in a `before` hook: `isOwnerMachine` is read by ownerAuthOf on the very first
// owner-gate test in this file, and a module-level call leaves nothing to ordering.
peerIdentity._setProbeSelfInstanceIdForTests(() => OWNER_MACHINE);
test.after(() => peerIdentity._setProbeSelfInstanceIdForTests(null));
/** A pool caller whose signature PROVED this instance id — vs. the bare unsigned pool bearer. */
function provenPeer(provenInstanceId) {
  return { ...POOL_PEER, proven: true, provenInstanceId, keyid: provenInstanceId };
}
/** A box-side request as the hub forwards it: the assertion header + the pool principal + the path. */
function boxReq(method, path, { assert = '', ctmAuth = POOL_PEER, headers = {} } = {}) {
  const merged = { ...headers };
  if (assert) merged[OWNER_ASSERT_HEADER] = assert;
  return { method, url: path, headers: merged, ctmAuth };
}
function ownerHandlers(w) {
  programsApi.configure({
    dbModule: makeDbModule(w),
    grants: w.grants,
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
  });
  return programsApi._handlers();
}
// --- The row itself carries the pending grants ---
// The row itself carries the box's pending grants, so the card and the sidebar chip key off the
// ROW — no program stamp needed — and a failed read shows as text, never as "nothing pending".

const ROW_EM = 'abcdef01-0000-4000-8000-000000000001';
const ROW_GRANT_ID = 'g_0000000000000001';
const ROW_GRANT = Object.freeze({
  id: ROW_GRANT_ID, action: 'git_push', target: GIT_TARGET, quote: 'push it',
  created_at: '2026-11-16T04:48:10.439Z', expires_at: '2026-11-17T04:48:10.439Z',
});
// --- An open-ended standing go says so on the card ------------------------------------------
//
// A pending row with
// `renews_on_use: true` is an open-ended standing go: it renews on every push and stops only when
// revoked, or after 7 days with no push. The owner reads that on the card BEFORE Approve. Absent — or
// anything other than `true` — is today's card, byte for byte.

const RENEW_SENTENCE = 'No end date: this go renews itself on every push and stops only when you revoke it (or after 7 days with no push).';
// A fixed pending git_push row whose quote carries the open-ended phrase.
function renewGrant(overrides = {}) {
  return {
    id: 'g_renew', action: 'git_push', target: GIT_TARGET, quote: 'synthetic: push both remotes going forward',
    expires_at: '2026-12-02T02:00:00.000Z', lane_slug: 'lane', ...overrides,
  };
}
// The pinning clock for the renewable-row tests: 2 h before RENEW's expiry, so the meta line is exact.
const RENEW_NOW = Date.parse('2026-12-02T00:00:00.000Z');
// renderGrantCards' byte-for-byte output for renewGrant() with NO `renews_on_use`
// follow-up: the meta line is now the relative window plus the absolute Pacific instant, never raw
// UTC). A non-renewing row must keep producing exactly this.
const CARD_TODAY = '<div class="grant-card" data-grant-card data-grant-id="g_renew" data-grant-session="" data-grant-action="git_push" data-grant-lane="lane" style="border:1px solid var(--border, #3a3f4b);border-radius:6px;padding:8px 10px;margin:6px 8px;background:var(--bg-elevated, #22252c);"><div class="grant-card-head" style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;"><span class="grant-card-kind" data-grant-kind style="font-weight:600;">git_push</span><span class="grant-card-target" data-grant-summary>git@github.com:owner/repo.git aaaaaaaaaaaa → refs/heads/main</span><span class="grant-card-lane" style="opacity:.75;">lane lane</span></div><blockquote class="grant-card-quote" style="margin:6px 0;padding-left:8px;border-left:2px solid var(--border, #3a3f4b);">synthetic: push both remotes going forward</blockquote><div class="grant-card-meta" style="opacity:.75;font-size:12px;" title="2026-12-02T02:00:00.000Z">expires in 2 h · Dec 1, 6:00 PM PT</div><div class="grant-card-actions" style="display:flex;gap:8px;margin-top:6px;"><button type="button" class="grant-card-btn btn primary primary-btn" data-grant-decision="approve">Approve</button><button type="button" class="grant-card-btn btn secondary-btn" data-grant-decision="deny">Deny</button></div><div class="grant-card-status" data-grant-status role="status" aria-live="polite"></div></div>';
// The two callers the box's own handler must admit — the signed-in desktop owner
// session, and a signature-proven coordinator forward carrying the matching binding. Everything else is
// `owner_session_required`, and no row moves.
test('the signed-in owner session reads the card, approves AND denies; an expired, wrong-owner, cross-site or unenrolled caller is refused and the grant is unchanged', async () => {
  const w = world();
  const toApprove = await requestGrant(w, EM);
  const toDeny = await requestGrant(w, OTHER_EM);
  const handlers = ownerHandlers(w);
  const owner = { origin: OWNER_ORIGIN };
  const readCard = (id, auth, headers = {}) => {
    const res = responseRecorder();
    return handlers.handleGetGrantCard({ method: 'GET', headers, ctmAuth: auth }, res, id).then(() => res);
  };
  const decide = (id, auth, { headers = {}, decision = 'approve', body = '{}' } = {}) => {
    const res = responseRecorder();
    return handlers.handlePostGrantDecision({ method: 'POST', headers, ctmAuth: auth, rawBody: body }, res, id, decision).then(() => res);
  };
  const nonceOf = async (id) => {
    const res = await readCard(id, ownerSessionAuth(), owner);
    assert.equal(res.status, 200, res.body);
    const nonce = JSON.parse(res.body).nonce;
    assert.ok(nonce, 'the box minted the single-use nonce for the owner session');
    return nonce;
  };

  const approved = await decide(toApprove.id, ownerSessionAuth(), { headers: owner, body: JSON.stringify({ nonce: await nonceOf(toApprove.id) }) });
  assert.equal(approved.status, 200, approved.body);
  assert.equal(JSON.parse(approved.body).state, 'active');
  assert.equal(grantRow(w.db, toApprove.id).state, 'active');
  assert.equal((await w.grants.checkGrant({ id: toApprove.id, callerSessionId: TL, action: 'git_push', target: GIT_TARGET })).attestation.kind,
    'owner_click', 'the decision is attested as the owner\'s click');
  const denied = await decide(toDeny.id, ownerSessionAuth(), { headers: owner, decision: 'deny', body: JSON.stringify({ nonce: await nonceOf(toDeny.id) }) });
  assert.equal(denied.status, 200, denied.body);
  assert.equal(grantRow(w.db, toDeny.id).state, 'denied');

  // Refused: expired session, wrong owner, a cross-site origin/metadata, and an UNENROLLED caller
  // (loopback, forged fetch metadata, the shared ctm_token cookie) — the second row never moves.
  for (const [label, auth, headers] of [
    ['an expired session', { ...ownerSessionAuth(), authenticated: false }, owner],
    ['a wrong-owner session', { ...ownerSessionAuth(), principal: { kind: 'lane' } }, owner],
    ['a cross-site origin', ownerSessionAuth(), { origin: 'https://evil.example' }],
    ['cross-site fetch metadata', ownerSessionAuth(), { 'sec-fetch-site': 'cross-site' }],
    ['an unenrolled loopback caller', null, {}],
    ['forged metadata + the ctm_token cookie', null, { ...ownerBrowserHeaders(), cookie: 'ctm_token=shared' }],
  ]) {
    const refusal = await decide(toDeny.id, auth, { headers, decision: 'deny' });
    assert.equal(refusal.status, 403, label);
    assert.equal(JSON.parse(refusal.body).code, 'owner_session_required', label);
    assert.equal((await readCard(toDeny.id, auth, headers)).status, 403, label);
  }
  assert.equal(grantRow(w.db, toDeny.id).state, 'denied', 'no refused caller moved the row');
});
test('a proven coordinator forward bound to the grant approves the box row; an unsigned pool bearer or a mismatched binding is refused', async () => {
  const w = world();
  const grant = await requestGrant(w, EM);
  const handlers = ownerHandlers(w);
  const base = `/api/programs/grants/${grant.id}`;
  // A hub-forwarded owner request: the signature PROVED the coordinator, so the box reads branch (c).
  const hub = (method, path, binding) => boxReq(method, path, { assert: binding, ctmAuth: provenPeer(OWNER_MACHINE) });

  const cardRes = responseRecorder();
  await handlers.handleGetGrantCard(hub('GET', `${base}/card`, `card:${grant.id}`), cardRes, grant.id);
  assert.equal(cardRes.status, 200, cardRes.body);
  const nonce = JSON.parse(cardRes.body).nonce;
  assert.ok(nonce, 'the box minted the single-use nonce for the asserted owner');

  const approveRes = responseRecorder();
  await handlers.handlePostGrantDecision(
    { ...hub('POST', `${base}/approve`, `approve:${grant.id}`), rawBody: JSON.stringify({ nonce }) },
    approveRes, grant.id, 'approve',
  );
  assert.equal(approveRes.status, 200, approveRes.body);
  assert.equal(JSON.parse(approveRes.body).state, 'active');
  assert.equal(grantRow(w.db, grant.id).state, 'active');

  // A signed NON-coordinator pool member now PASSES the
  // owner gate. With no card nonce behind it, it stops at the replay guard (owner_auth_required), so the
  // gate admitted it and the nonce — not the coordinator narrowing — is what refuses this request.
  for (const decision of ['approve', 'deny']) {
    const res = responseRecorder();
    await handlers.handlePostGrantDecision(boxReq('POST', `${base}/${decision}`, { assert: `${decision}:${grant.id}`, ctmAuth: provenPeer('box-plain') }), res, grant.id, decision);
    assert.equal(res.status, 403, `a signed non-coordinator — ${decision}`);
    assert.equal(JSON.parse(res.body).code, 'owner_auth_required', `a signed non-coordinator passes the gate and meets the nonce — ${decision}`);
  }

  // Refused — the grant is 'active' now, so "unchanged" means exactly that. An unsigned pool bearer gains
  // nothing; neither does a hub whose assertion names another grant or another action, nor a bare forged
  // header with no credential behind it.
  const refused = [
    ['an unsigned pool bearer', boxReq('POST', `${base}/approve`, { assert: `approve:${grant.id}` })],
    ['an assertion naming another grant', hub('POST', `${base}/approve`, 'approve:g_other')],
    ['an assertion naming another action', hub('POST', `${base}/approve`, `deny:${grant.id}`)],
    ['a bare forged header with no credential', { method: 'POST', url: `${base}/approve`, headers: { [OWNER_ASSERT_HEADER]: `approve:${grant.id}` } }],
  ];
  for (const [label, req] of refused) {
    for (const decision of ['approve', 'deny']) {
      const res = responseRecorder();
      await handlers.handlePostGrantDecision(req, res, grant.id, decision);
      assert.equal(res.status, 403, `${label} — ${decision}`);
      assert.equal(JSON.parse(res.body).code, 'owner_session_required', `${label} — ${decision}`);
    }
  }
  assert.equal(grantRow(w.db, grant.id).state, 'active', 'no refused caller moved the row');
});
// --- Part C negative-test scaffolding ----------------
//
// The nonce is a REPLAY GUARD, not the owner proof: two negative tests against today's box behaviour,
// written to stay green whatever owner-proof design lands later. (a) no proof at all on the three
// routes is already covered — `tests/grant-card.01.test.js:584` for pending, the loop above for
// card + approve/deny, and `tests/grant-card.01.test.js` for the hub leg.

/** The owner's own card read: the ONE caller the box mints a nonce for. */
async function ownerCardNonce(handlers, id) {
  const res = responseRecorder();
  await handlers.handleGetGrantCard({ method: 'GET', headers: { origin: OWNER_ORIGIN }, ctmAuth: ownerSessionAuth() }, res, id);
  assert.equal(res.status, 200, res.body);
  const nonce = JSON.parse(res.body).nonce;
  assert.ok(nonce, 'the box minted the single-use nonce for the owner session');
  return nonce;
}
function ownerDecide(handlers, id, decision, body, extra = {}) {
  const res = responseRecorder();
  return handlers.handlePostGrantDecision(
    { method: 'POST', headers: { origin: OWNER_ORIGIN }, ctmAuth: ownerSessionAuth(), rawBody: JSON.stringify(body), ...extra },
    res, id, decision,
  ).then(() => res);
}

test('the card nonce is single-use — replaying the SAME approve is refused and the row does not move twice', async () => {
  const w = world();
  const grant = await requestGrant(w, EM);
  const handlers = ownerHandlers(w);
  const nonce = await ownerCardNonce(handlers, grant.id);

  const first = await ownerDecide(handlers, grant.id, 'approve', { nonce });
  assert.equal(first.status, 200, first.body);
  assert.equal(JSON.parse(first.body).state, 'active');
  const second = await ownerDecide(handlers, grant.id, 'approve', { nonce });
  assert.equal(second.status, 403, 'the nonce was claimed by the first approve — a replay is not the owner');
  assert.equal(JSON.parse(second.body).code, 'owner_auth_required', 'today\'s replay refusal');
  assert.equal(grantRow(w.db, grant.id).state, 'active', 'the replayed call changed nothing further');
  // A second, still-pending grant is unaffected: the refusal was the REPLAY, not a burned route.
  const other = await requestGrant(w, EM, { target: { ...GIT_TARGET, sha: 'b'.repeat(40) } });
  assert.notEqual(other.id, grant.id);
  const fresh = await ownerDecide(handlers, other.id, 'approve', { nonce: await ownerCardNonce(handlers, other.id) });
  assert.equal(fresh.status, 200, fresh.body);
  assert.equal(grantRow(w.db, other.id).state, 'active');
});

test('a LOOPBACK approve holding a genuinely valid nonce is still refused — the nonce is not owner proof', async () => {
  const w = world();
  const grant = await requestGrant(w, EM);
  const handlers = ownerHandlers(w);
  // The owner session really read the card, so this nonce is genuine and unclaimed...
  const nonce = await ownerCardNonce(handlers, grant.id);
  // ...and a caller on THIS HOST (the hub's own process) presents it. No owner session, no device
  // credential, no proven pool peer: the nonce buys nothing on its own.
  const res = responseRecorder();
  await handlers.handlePostGrantDecision(
    {
      method: 'POST', headers: { origin: OWNER_ORIGIN, cookie: 'ctm_token=stolen' },
      ctmAuth: { authenticated: true, isLoopback: true, source: 'machine-pool' }, rawBody: JSON.stringify({ nonce }),
    },
    res, grant.id, 'approve',
  );
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).code, 'owner_session_required');
  assert.equal(grantRow(w.db, grant.id).state, 'pending', 'the row never moved');
  // The refusal came BEFORE the nonce was claimed: the real owner can still use the card.
  const owner = await ownerDecide(handlers, grant.id, 'approve', { nonce });
  assert.equal(owner.status, 200, 'the genuine nonce was not burned by the refused caller');
  assert.equal(grantRow(w.db, grant.id).state, 'active');
});

test('a LOCAL session takes the local handler — the hub consults no machine', async () => {
  const w = world();
  await requestGrant(w, EM);
  const handler = pendingHandler(w);
  let localCalls = 0;
  const res = responseRecorder();
  await remoteForward.serveMirrorOrLocal(
    ownerGet(), res, urlOf(`session=${EM}`), EM,
    (rq, rs, u) => { localCalls += 1; return handler(rq, rs, u); },
    { catalog: { getMirrorSessionMachine: () => null } }, // the hub's own map: this id is not a mirror
  );
  assert.equal(localCalls, 1, 'the local handler ran, in the same tick');
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).grants.length, 1, 'the local (hub-owned EM) answer is unchanged');
});
test('every grant-card URL builder carries the EM session id', () => {
  assert.equal(cardModule.grantCardsUrlFor('sess em'), '/api/programs/grants/pending?session=sess%20em');
  assert.equal(cardModule.grantCardUrlFor('g_1', 'sess-em'), '/api/programs/grants/g_1/card?session=sess-em');
  assert.equal(cardModule.grantDecisionUrlFor('g_1', 'approve', 'sess-em'), '/api/programs/grants/g_1/approve?session=sess-em');
  assert.equal(cardModule.grantDecisionUrlFor('g_1', 'deny', 'sess-em'), '/api/programs/grants/g_1/deny?session=sess-em');
  assert.equal(cardModule.grantCardUrlFor('g_1'), '/api/programs/grants/g_1/card?session=', 'a missing id is still a well-formed URL');
});
test('renderGrantCards stamps the EM session on every card, so a click can name it', () => {
  const html = cardModule.renderGrantCards(
    [{ id: 'g_1', action: 'other', target: { description: 'x' }, quote: 'q' }], { sessionId: 'sess-em' },
  );
  assert.match(html, /data-grant-session="sess-em"/);
});
// --- Failure text names the cause ---
//
// The incident: the owner opened a BOX-owned EM on the hub and saw only "Could not read pending
// grants". The box had answered `403 {"error":"insufficient_scope"}` — the shared auth body carries
// `error`, not `code`, so the reader that looked only at `code` showed no cause at all. Every failure
// line now names the machine, the HTTP status and the server's `code` or `error`, and a pending
// grant is counted into the sidebar row even while the EM's own tab is closed.

test('a 403 whose body carries only `error` names the cause in plain words (no raw status)', () => {
  const text = cardModule.grantFailureText('pending', { status: 403, body: { error: 'insufficient_scope' } });
  assert.match(text, /^Could not read pending grants — /);
  assert.doesNotMatch(text, /HTTP \d/, 'a raw status never reaches the owner');
  assert.match(text, /insufficient_scope/);
  assert.equal(text, 'Could not read pending grants — this phone is not allowed (insufficient_scope)',
    'no machineName on the body => the refusal was minted here, so no box is blamed');
});
test('a body that NAMES its machine keeps the machine, the cause and the fix', () => {
  const text = cardModule.grantFailureText('pending', {
    status: 403, body: { error: 'insufficient_scope', machineName: 'box-alpha' }, sessionMachine: 'box-beta',
  });
  assert.match(text, /^Could not read pending grants — box-alpha did not allow it: insufficient_scope/,
    'the body\'s own machine wins over the session\'s');
  assert.match(text, /CTM restart on a build with the grant peer rows/, 'the one action that fixes it');
});
test('the forwarder body names its machine and repeats the machine\'s own sentence', () => {
  const text = cardModule.grantFailureText('card', {
    status: 503,
    body: { code: 'machine_unreachable', error: 'Machine box-alpha is unreachable', machineName: 'box-alpha' },
  });
  // A transport refusal on the card read is the
  // neutral refresh sentence naming the machine, never "Could not read … try again".
  assert.equal(text, 'box-alpha is not answering — the card will refresh when it is back');
  assert.ok(!text.includes('try again'));
  assert.ok(!text.includes('no detail'));
});
test('the WHOLE owner-gate family renders the one hint, never the raw code', () => {
  // The page no longer depends
  // on which build the answering box runs, so the legacy `owner_auth_required` maps to the SAME hint as
  // the new code, and no code is ever printed. Read kinds show the hint alone; write kinds keep "what".
  for (const code of ['owner_session_required', 'owner_auth_required', 'owner_scope_required', 'owner_action_denied']) {
    assert.equal(cardModule.grantFailureText('pending', { status: 403, body: { code } }),
      cardModule.GRANT_OWNER_SESSION_HINT, `pending/${code}`);
    assert.equal(cardModule.grantFailureText('card', { status: 403, body: { code } }),
      cardModule.GRANT_OWNER_SESSION_HINT, `card/${code}`);
    assert.equal(cardModule.grantFailureText('approve', { status: 403, body: { code } }),
      'Approve failed — ' + cardModule.GRANT_OWNER_SESSION_HINT, `approve/${code}`);
    assert.equal(cardModule.grantFailureText('deny', { status: 403, body: { code } }),
      'Deny failed — ' + cardModule.GRANT_OWNER_SESSION_HINT, `deny/${code}`);
  }
});
test('machine fallback, a bodyless failure and unreachable-CTM all name their machine', () => {
  assert.match(cardModule.grantFailureText('pending', { status: 500, body: {}, sessionMachine: 'box-alpha' }),
    /^Could not read pending grants — box-alpha could not answer: no detail$/);
  // A 403 with no machineName is a LOCAL auth refusal now, so the session's box is not blamed for it
  // a non-auth failure like the 500 above keeps the session-machine fallback.
  assert.equal(cardModule.grantFailureText('pending', { status: 403, body: {}, sessionMachine: 'box-alpha' }),
    'Could not read pending grants — this phone is not allowed (no detail)');
  assert.equal(cardModule.grantFailureText('approve', { status: 0 }), 'Approve failed — could not reach the CTM server');
  assert.match(cardModule.grantFailureText('deny', {
    status: 502, body: { code: 'machine_restarting', error: 'Machine box-a is restarting' },
  }), /Machine box-a is restarting/);
  // A non-JSON body is read as {} — the status is still named.
  assert.equal(cardModule.grantFailureText('pending', { status: 502, body: 'not json' }),
    'Could not read pending grants — the CTM server could not answer: no detail');
});
// A throttled owner action is
// ACTIONABLE — the tap was rate-limited, not refused — so a 429 / `rate_limited` answer renders the
// wait, read from `body.retryAfterMs` (the JSON body CTM now sends) or the raw `Retry-After` header
// (delay-seconds, RFC 9110), and never a raw `HTTP 429`.
test('a 429 / rate_limited line is actionable, and never wears a raw status', () => {
  assert.equal(cardModule.grantFailureText('approve', { status: 429, body: { code: 'rate_limited', retryAfterMs: 4000 } }),
    'Approve failed — too many requests from this device; try again in 4 s');
  assert.equal(cardModule.grantFailureText('deny', { status: 429, body: { retryAfterMs: 1500 } }),
    'Deny failed — too many requests from this device; try again in 2 s');
  // The raw `Retry-After` header is honoured when no body hint is sent.
  assert.equal(cardModule.grantFailureText('card', { status: 429, retryAfter: '7' }),
    'Could not read the card — too many requests from this device; try again in 7 s');
  // A bare 429 with NO hint still reads as actionable, never as a plain refusal...
  assert.equal(cardModule.grantFailureText('approve', { status: 429, body: {} }),
    'Approve failed — too many requests from this device; try again in a moment');
  // ...and a `rate_limited` code on a non-429 status is the same class.
  assert.equal(cardModule.grantFailureText('deny', { status: 403, body: { error: 'rate_limited' } }),
    'Deny failed — too many requests from this device; try again in a moment');
  for (const kind of ['pending', 'card', 'approve', 'deny']) {
    assert.doesNotMatch(cardModule.grantFailureText(kind, { status: 429, body: {} }), /HTTP \d/,
      'a raw status never reaches the owner');
  }
});
// `http_auth GET /api/programs/grants/pending deny
// step_up_required` on every 10 s poll, rendered on the phone as "ctm-box-beta-3456 answered
// HTTP 403: step_up_required" — the session's box blamed for a refusal THIS machine minted.
test('an auth refusal with no machineName never names the session box; the code is kept as data', () => {
  const box = { sessionMachine: 'ctm-box-beta-3456' };
  // The passkey step-up ceremony is gone: `step_up_required` is no longer special-cased.
  assert.equal(cardModule.grantFailureText('pending', { status: 403, body: { error: 'step_up_required' }, ...box }), 'Could not read pending grants — this phone is not allowed (step_up_required)');
  assert.equal(cardModule.grantFailureText('card', { status: 403, body: { code: 'step_up_required' }, ...box }), 'Could not read the card — this phone is not allowed (step_up_required)');
  assert.equal(cardModule.grantFailureText('approve', { status: 403, body: { code: 'step_up_required' }, ...box }), 'Approve failed — this phone is not allowed (step_up_required)');
  assert.equal(cardModule.grantFailureText('deny', { status: 403, body: { code: 'step_up_required' }, ...box }), 'Deny failed — this phone is not allowed (step_up_required)');
  for (const kind of ['pending', 'card', 'approve', 'deny']) assert.doesNotMatch(cardModule.grantFailureText(kind, { status: 403, body: { code: 'step_up_required' }, ...box }), /passkey/i, 'no passkey wording is ever produced now');
  // Any other local refusal — a scope/unauthorized code, the same word in `error`, or a bare 403 —
  // is reported plainly instead.
  for (const body of [{ code: 'insufficient_scope' }, { error: 'insufficient_scope' }, { code: 'unauthorized' }, {}]) {
    const text = cardModule.grantFailureText('pending', { status: 403, body, ...box });
    assert.match(text, /^Could not read pending grants — this phone is not allowed \(/);
    assert.ok(!text.includes('ctm-box-beta-3456'), 'the session box is never blamed for a local refusal');
  }
  assert.equal(cardModule.grantFailureText('pending', { status: 401, body: { code: 'unauthorized' }, ...box }),
    'Could not read pending grants — this phone is not allowed (unauthorized)');
  // A FORWARDED answer is the one shape that names a machine, and it keeps the fix hint.
  const forwarded = cardModule.grantFailureText('pending', {
    status: 403, body: { code: 'insufficient_scope', machineName: 'box-beta' }, ...box,
  });
  assert.match(forwarded, /^Could not read pending grants — box-beta did not allow it: insufficient_scope/);
  assert.match(forwarded, /CTM restart on a build with the grant peer rows/);
  // A non-auth failure keeps the session-machine fallback it always had.
  assert.match(cardModule.grantFailureText('pending', { status: 500, body: {}, ...box }),
    /^Could not read pending grants — ctm-box-beta-3456 could not answer: no detail$/);
});
// In the served page the session machine
// id is read through CTMMachineLabel (loaded before this module by index.html), so the failure line
// names the box, never the id. The realm above carries no label helper, so this test sets the one the
// page loads — grant-failure-text.js is a real CommonJS sibling, so its free name resolves here.
test('the failure line names the machine, never the session id', () => {
  const lib = require('../public/js/core/machine-owner-label.js');
  globalThis.CTMMachineLabel = lib;
  try {
    const nameless = cardModule.grantFailureText('pending', { status: 500, body: {}, sessionMachine: 'ctm-work-mac-3456' });
    assert.match(nameless, /^Could not read pending grants — work-mac could not answer: no detail$/);
    assert.equal(lib.looksLikeMachineId('work-mac'), false, 'a name, not the id');
    assert.ok(!nameless.includes('ctm-work-mac-3456'), 'the raw id is never spoken');
    // A peer the browser holds no row for and cannot parse into a host keeps the site's own terminator.
    assert.equal(cardModule.grantFailureText('approve', { status: 0, sessionMachine: 'MCowBQYDK2VwAyEAabc' }),
      'Approve failed — could not reach the CTM server');
  } finally {
    delete globalThis.CTMMachineLabel;
  }
});
test('the controller paints NOTHING for the incident 403 — no bar, no session box blamed', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 403, body: { error: 'step_up_required' } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl });
  const container = { innerHTML: '', hidden: true };
  const result = await controller.sync(
    { id: EM, program: { id: 'p', slug: 'prog', role: 'em' }, machineName: 'ctm-box-beta-3456' }, container,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'http_error', 'no `code` in the body, so the reason is the plain http_error');
  // A failed background poll is silent — no bar, no notice, nothing at all is painted.
  assert.equal(container.innerHTML, '');
  assert.equal(container.hidden, true);
  assert.ok(!container.innerHTML.includes('ctm-box-beta-3456'),
    'the session\'s box is not blamed for a refusal this machine minted');
});
test('a forwarded 403 the body names still paints nothing on the background poll', async () => {
  const fetchImpl = fakeFetch([fakeResponse({
    ok: false, status: 403, body: { code: 'insufficient_scope', machineName: 'box-alpha' },
  })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl });
  const container = { innerHTML: '', hidden: true };
  const result = await controller.sync(
    { id: EM, program: { id: 'p', slug: 'prog', role: 'em' }, machineName: 'box-beta' }, container,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'insufficient_scope', 'the body\'s own code is still the reason');
  assert.equal(container.innerHTML, '', 'the background poll paints no bar even for a forwarded refusal');
  assert.equal(container.hidden, true);
});
test('a refused card read and a refused decision use the same function', async () => {
  const dom = fakeCardDom();
  cardModule.bindGrantCards(dom.root, {
    fetchImpl: fakeFetch([fakeResponse({ ok: false, status: 403, body: { error: 'insufficient_scope' } })]),
  });
  dom.root.click(dom.buttons[0]); // Approve
  await flush();
  assert.equal(dom.status.textContent,
    'Could not read the card — this phone is not allowed (insufficient_scope)');
  assert.equal(dom.status.attrs['data-error'], '1');

  const decideDom = fakeCardDom();
  cardModule.bindGrantCards(decideDom.root, {
    fetchImpl: fakeFetch([
      fakeResponse({ body: { ok: true, nonce: 'n1' } }),
      fakeResponse({ ok: false, status: 409, body: { error: 'grant_not_pending' } }),
    ]),
  });
  decideDom.root.click(decideDom.buttons[1]); // Deny
  await flush();
  assert.equal(decideDom.status.textContent, 'Deny failed — the CTM server refused it: grant_not_pending');
  assert.equal(decideDom.status.attrs['data-error'], '1');
  assert.equal(decideDom.buttons[1].disabled, false, 'the owner may try again');
});
// --- The count sweep behind the sidebar's "N approvals waiting" ---------------------------------

test('the counter polls only program EM sessions, at most once per interval', async () => {
  let clock = 0;
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, json: async () => ({ ok: true, grants: [{ id: 'g1' }] }) };
  };
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => clock, intervalMs: 30000 });
  assert.equal(cardModule.GRANT_COUNT_POLL_MS, 30000);
  const sessions = [
    { id: 'em-1', program: { id: 'p', slug: 'prog', role: 'em' } },
    { id: 'tl-1', program: { id: 'p', slug: 'prog', role: 'tl' } },
    { id: 'plain', program: null },
  ];

  await counter.sweep(sessions);
  assert.deepEqual(calls, ['/api/programs/grants/pending?session=em-1'], 'only the EM is ever asked');
  await counter.sweep(sessions);
  assert.equal(calls.length, 1, 'inside the window: throttled');
  clock += 29999;
  await counter.sweep(sessions);
  assert.equal(calls.length, 1, 'still inside the 30 s window');
  clock += 1;
  await counter.sweep(sessions);
  assert.equal(calls.length, 2, 'the window has passed');

  assert.equal(counter.countFor('em-1'), 1);
  assert.equal(counter.countFor('tl-1'), 0, 'a lane is never counted');
  assert.equal(counter.countFor('unknown'), 0);
  assert.equal(counter.errorFor('em-1'), '');
});
test('one request is in flight overall, and a session Map is accepted', async () => {
  const calls = [];
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  let held = true;
  const fetchImpl = async (url) => {
    calls.push(url);
    if (held) await gate;
    return { ok: true, status: 200, json: async () => ({ grants: [] }) };
  };
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => 0, intervalMs: 0 });
  const sessions = new Map([
    ['em-1', { id: 'em-1', program: { id: 'p', role: 'em' } }],
    ['em-2', { id: 'em-2', program: { id: 'p', role: 'em' } }],
  ]);

  const first = counter.sweep(sessions);
  await counter.sweep(sessions); // while the first is in flight: no second request, and no second loop
  assert.equal(calls.length, 1, 'at most one request in flight overall');
  held = false;
  release();
  await first;
  assert.deepEqual(calls, [
    '/api/programs/grants/pending?session=em-1',
    '/api/programs/grants/pending?session=em-2', // the second EM is polled only after the first returned
  ]);
  assert.equal(counter.countFor('em-2'), 0);
});
test('onChange fires once per sweep in which a count changed', async () => {
  let clock = 0;
  let grants = [];
  let renders = 0;
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ grants }) });
  const counter = cardModule.createPendingGrantCounter({
    fetchImpl, now: () => clock, intervalMs: 30000, onChange: () => { renders += 1; },
  });
  const sessions = [{ id: 'em-1', program: { role: 'em' } }];

  await counter.sweep(sessions); // first observation of 0: nothing visibly changed
  assert.equal(renders, 0);
  clock += 30000;
  grants = [{ id: 'g1' }];
  await counter.sweep(sessions);
  assert.equal(renders, 1, '0 → 1 re-renders once');
  clock += 30000;
  await counter.sweep(sessions);
  assert.equal(renders, 1, 'an unchanged count never re-renders');
  clock += 30000;
  grants = [];
  await counter.sweep(sessions);
  assert.equal(renders, 2, '1 → 0 re-renders');
});
test('a refused read keeps the last count and records NO chip text', async () => {
  let clock = 0;
  let next = { ok: true, status: 200, body: { grants: [{ id: 'g1' }] } };
  const fetchImpl = async () => ({ ok: next.ok, status: next.status, json: async () => next.body });
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => clock, intervalMs: 30000 });
  const sessions = [{ id: 'em-1', program: { role: 'em' }, machineName: 'box-alpha' }];

  await counter.sweep(sessions);
  assert.equal(counter.countFor('em-1'), 1);
  assert.equal(counter.errorFor('em-1'), '');

  clock += 30000;
  next = { ok: false, status: 403, body: { error: 'insufficient_scope' } };
  await counter.sweep(sessions);
  assert.equal(counter.countFor('em-1'), 1, 'a refused read keeps the last good count');
  // The refusal is never turned into prose — neither the local-refusal wording nor the
  // forwarded one; the chip gets nothing (the console.debug in grant-card.js is the only trace).
  assert.equal(counter.errorFor('em-1'), '', 'a refused read records no chip text at all');

  clock += 30000;
  next = { ok: true, status: 200, body: { grants: [] } };
  await counter.sweep(sessions);
  assert.equal(counter.countFor('em-1'), 0);
  assert.equal(counter.errorFor('em-1'), '', 'and a good read is no different');
});
test('with no sweep yet the exported globals read 0 and \'\'', () => {
  assert.equal(cardModule.pendingGrantCountFor('em-1'), 0);
  assert.equal(cardModule.pendingGrantErrorFor('em-1'), '');
});
test('sync on a row with pendingGrants and NO program stamp issues the fetch and renders the card', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [ROW_GRANT] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => 1000 });
  const container = fakeContainer();

  const result = await controller.sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);

  assert.equal(result.polled, true);
  assert.equal(result.count, 1);
  assert.equal(fetchImpl.calls.length, 1, 'the row field alone is enough to poll');
  assert.equal(fetchImpl.calls[0].url, `/api/programs/grants/pending?session=${ROW_EM}`);
  assert.equal(container.hidden, false);
  assert.match(container.innerHTML, /data-grant-card/);
  assert.match(container.innerHTML, new RegExp('data-grant-session="' + ROW_EM + '"'), 'the card names the EM the click must name');
});
test('the same row read under meta.pendingGrants (the payload spread) is eligible too', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [ROW_GRANT] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0 });
  const container = fakeContainer();
  const result = await controller.sync({ id: ROW_EM, meta: { pendingGrants: [ROW_GRANT] } }, container);
  assert.equal(result.polled, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.match(container.innerHTML, /data-grant-card/);
});
// The pending-grants
// failure line is the one notice that shipped with a bare class and NO CSS rule, so it drew as raw
// text (the incident). It must (a) carry the styled class the app.css notice contract dresses, and
// (b) clear on the next successful read — never latch.
test('a refused poll paints NO banner at all, and the next good poll still renders', async () => {
  const fetchImpl = fakeFetch([
    fakeResponse({
      ok: false, status: 503,
      body: { code: 'machine_unreachable', error: 'Machine box-bravo is unreachable', machineName: 'box-bravo' },
    }),
    fakeResponse({ body: { ok: true, grants: [ROW_GRANT] } }),
  ]);
  let t = 1_000_000;
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => t });
  const container = { innerHTML: '', hidden: true };
  const row = { id: ROW_EM, pendingGrants: [ROW_GRANT], machineName: 'box-bravo' };

  // 1. The refused read is SILENT — no styled notice, no
  //    role=alert, no dismiss, no text. The old "never fail quietly" rule is reversed for this poll.
  //    The fix adds its one neutral line only when a card
  //    is already on screen — the additive case tests/grant-card-queue.test.js pins; a row
  //    that merely DECLARES a pending grant is not such a card (this container has none).
  const failed = await controller.sync(row, container);
  assert.equal(failed.polled, true);
  assert.equal(failed.ok, false);
  assert.equal(container.innerHTML, '', 'no bar of any kind');
  assert.equal(container.hidden, true, 'nothing is shown');

  // 2. the next read waits out the 60 s backoff, then renders the cards (a good poll is unaffected).
  t += 60_000;
  const recovered = await controller.sync(row, container);
  assert.equal(recovered.polled, true);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.count, 1);
  assert.match(container.innerHTML, /data-grant-card/, 'the good read paints the card');
  assert.equal(container.hidden, false);
});
test('a row with neither the role nor pendingGrants clears and makes 0 fetches', async () => {
  const fetchImpl = fakeFetch([]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0 });
  const container = fakeContainer();

  // 1. no program at all (the pre-existing lane/no-stamp row). Copied out of the vm realm (the controller is
  // the served program in a vm context) so deepStrictEqual compares values, not realm prototypes.
  assert.deepEqual({ ...await controller.sync({ id: ROW_EM }, container) }, { polled: false, reason: 'not_em' });
  // 2. an explicit empty list: still nothing to show
  assert.deepEqual({ ...await controller.sync({ id: ROW_EM, pendingGrants: [] }, container) }, { polled: false, reason: 'not_em' });
  // 3. a lane row carrying an empty meta list
  assert.deepEqual({ ...await controller.sync({ id: ROW_EM, meta: { pendingGrants: [] } }, container) }, { polled: false, reason: 'not_em' });
  assert.equal(fetchImpl.calls.length, 0, 'never a request');
  assert.equal(container.hidden, true);
  assert.equal(container.innerHTML, '');
});
test('rowPendingGrantsOf / rowPendingGrantCountOf / grantCardEligible read both shapes', () => {
  // Array.from copies the vm-realm arrays into this realm so deepStrictEqual compares values, not prototypes.
  assert.deepEqual(Array.from(cardModule.rowPendingGrantsOf(null)), []);
  assert.deepEqual(Array.from(cardModule.rowPendingGrantsOf({})), []);
  assert.deepEqual(Array.from(cardModule.rowPendingGrantsOf({ pendingGrants: [ROW_GRANT] })), [ROW_GRANT]);
  assert.deepEqual(Array.from(cardModule.rowPendingGrantsOf({ meta: { pendingGrants: [ROW_GRANT] } })), [ROW_GRANT]);
  // an explicit count wins over the (capped) list length
  assert.equal(cardModule.rowPendingGrantCountOf({ pendingGrants: [ROW_GRANT], pendingGrantCount: 7 }), 7);
  assert.equal(cardModule.rowPendingGrantCountOf({ meta: { pendingGrants: [ROW_GRANT], pendingGrantCount: 7 } }), 7);
  assert.equal(cardModule.rowPendingGrantCountOf({ meta: { pendingGrants: [ROW_GRANT] } }), 1);
  assert.equal(cardModule.rowPendingGrantCountOf({}), 0);
  assert.equal(cardModule.rowPendingGrantCountOf({ pendingGrantCount: -3 }), 0, 'a nonsense count floors at 0');
  // eligibility: the stamp OR the row's own grants
  assert.equal(cardModule.grantCardEligible({ program: { role: 'em' } }), true);
  assert.equal(cardModule.grantCardEligible({ pendingGrants: [ROW_GRANT] }), true);
  assert.equal(cardModule.grantCardEligible({ meta: { pendingGrants: [ROW_GRANT] } }), true);
  assert.equal(cardModule.grantCardEligible({ program: { role: 'tl' } }), false);
  assert.equal(cardModule.grantCardEligible({}), false);
});
test('the count comes from the row field alone while the sweep\'s own read fails', async () => {
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => 0, intervalMs: 30000 });

  await counter.sweep([{ id: ROW_EM, meta: { pendingGrants: [ROW_GRANT] } }]);

  assert.equal(counter.countFor(ROW_EM), 1, 'the row published it; the refused read must not hide it');
  assert.equal(counter.errorFor(ROW_EM), '', 'and the failure goes nowhere near the chip');
  // the chip renders that count
  const tree = require('../public/js/core/active-session-tree.js');
  const root = { programId: 'p1', em: [ROW_EM], counts: { lanes: 1, grants: counter.countFor(ROW_EM) }, lanes: [], workers: [] };
  assert.match(tree.programLanesChipHtml(root, false, {}), /<span class="program-lanes-waiting">1 approval waiting<\/span>/);
});
test('a failed read with NO count paints NOTHING — no " · grants ?", no failure title', () => {
  const tree = require('../public/js/core/active-session-tree.js');
  const failure = cardModule.grantFailureText('pending', { status: 403, body: { machineName: 'box-beta', code: 'insufficient_scope' } });
  // Both seams are offered and both are ignored: the chip paints the lanes count alone.
  const helpers = { pendingGrantErrorOf: (id) => (id === ROW_EM ? failure : '') };
  const root = { programId: 'p1', em: [ROW_EM], counts: { lanes: 1 }, lanes: [], workers: [] };

  const html = tree.programLanesChipHtml(root, false, helpers);
  assert.doesNotMatch(html, /grants \?/, 'the chip never says "grants ?" again');
  assert.doesNotMatch(html, /<span class="program-lanes-waiting">/, 'nothing waiting is painted for an unknown count');
  assert.doesNotMatch(html, /title=/, 'no failure tooltip either — "a warning in another form is still a warning"');
  assert.equal(html, tree.programLanesChipHtml(root, false, {}),
    'the chip is byte-for-byte the no-failure render: the failure cannot change a single pixel');

  // a count to show still renders (the one remaining grants path), and an EM-less head stays clean
  const withCount = { programId: 'p1', em: [ROW_EM], counts: { lanes: 1, grants: 2 }, lanes: [], workers: [] };
  assert.match(tree.programLanesChipHtml(withCount, false, helpers), /2 approvals waiting/);
  assert.doesNotMatch(tree.programLanesChipHtml({ programId: 'p1', em: null, counts: {}, lanes: [], workers: [] }, false, helpers), /grants \?/);
});
test('a renewable standing go renders data-grant-renews with the exact sentence and "first window ends"', () => {
  const html = cardModule.renderGrantCards([renewGrant({ renews_on_use: true })], { nowMs: RENEW_NOW });
  assert.match(html, /<div class="grant-card-renews" data-grant-renews/);
  assert.ok(html.includes(RENEW_SENTENCE), 'the exact sentence, verbatim');
  assert.match(html, />first window ends in 2 h · Dec 1, 6:00 PM PT</, 'the meta line is the first window, in Pacific');
  assert.doesNotMatch(html, />expires in 2 h/, 'a renewable row never says plain "expires"');
});
test('without the field (or false) the card is byte-identical to today\'s output', () => {
  assert.equal(cardModule.renderGrantCards([renewGrant()], { nowMs: RENEW_NOW }), CARD_TODAY, 'absent field');
  assert.equal(cardModule.renderGrantCards([renewGrant({ renews_on_use: false })], { nowMs: RENEW_NOW }), CARD_TODAY, 'false is not open-ended');
});
test('a group of two with one renewable item shows the line exactly once', () => {
  const html = cardModule.renderGrantCards(
    [renewGrant({ id: 'g_1' }), renewGrant({ id: 'g_2', renews_on_use: true })],
    { nowMs: Date.parse('2026-12-01T00:00:00.000Z') });
  assert.match(html, /data-grant-group="git_push/, 'the two rows form one group');
  assert.equal((html.match(/data-grant-renews/g) || []).length, 1, 'once, in the head');
});
test('the sentence reaches the markup through the caller\'s esc', () => {
  const seen = [];
  const html = cardModule.renderGrantCards([renewGrant({ renews_on_use: true })], {
    escHtml: (v) => { seen.push(String(v)); return '[' + v + ']'; },
  });
  assert.ok(seen.includes(RENEW_SENTENCE), 'the sentence is handed to esc');
  assert.ok(html.includes('[' + RENEW_SENTENCE + ']'), 'and the escaped value is what renders');
});

// --- No "Recently decided" strip ------
// The button-less list was removed on owner request (it took space and offered no action). The
// payload's `recent` field is ignored: a poll that carries it and no pending grant leaves the
// container hidden and EMPTY, and a poll with pending grants never emits the old markers.
const RECENT_PHONE = Object.freeze({
  id: 'g_00000000000000aa', action: 'restart_primary', target: { service: 'ctm', machine: 'box-a' },
  label: null, state: 'active', decided_at: '2026-12-03T00:22:18.000Z', decided_via: 'phone',
});

test('a `recent` payload with no pending grants leaves the container hidden and empty', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [], recent: [RECENT_PHONE] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => 1000 });
  const container = fakeContainer();
  const result = await controller.sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);
  assert.equal(result.polled, true);
  assert.equal(result.count, 0, 'recent is not a pending card');
  assert.equal(container.hidden, true, 'recent alone never shows the container');
  assert.equal(container.innerHTML, '', 'and never draws a strip');
});

test('pending grants render without any data-grant-recent / "Recently decided" markup', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [ROW_GRANT], recent: [RECENT_PHONE] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => 1000 });
  const container = fakeContainer();
  const result = await controller.sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);
  assert.equal(result.count, 1, 'the count is the pending cards alone');
  assert.equal(container.hidden, false, 'a pending card still shows');
  assert.match(container.innerHTML, /data-grant-card/, 'the pending card still renders');
  assert.doesNotMatch(container.innerHTML, /data-grant-recent/, 'no strip marker');
  assert.doesNotMatch(container.innerHTML, /Recently decided/, 'no strip heading');
  assert.doesNotMatch(container.innerHTML, /grant-card-recent/, 'not even the strip classes');
});

// Unlisted shapes: a malformed `recent` (not an array; entries that are not objects) is ignored like
// any other absent field, and a hub ask beside `recent` still shows (it is an actionable card, not a
// decided strip). Neither may throw or emit the removed markup.
test('a malformed `recent` is ignored, not rendered or thrown on', async () => {
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grants: [], recent: 'nonsense' } }),
    fakeResponse({ body: { ok: true, grants: [], recent: [null, 7, RECENT_PHONE] } }),
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => 1000 });
  const container = fakeContainer();
  const first = await controller.sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);
  assert.equal(first.polled, true);
  assert.equal(container.hidden, true);
  assert.equal(container.innerHTML, '');
  const second = await controller.sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);
  assert.equal(second.polled, true);
  assert.equal(container.hidden, true, 'non-object rows never count');
  assert.equal(container.innerHTML, '');
});

test('a hub ask beside `recent` still shows, and never draws the strip', async () => {
  const hubAsk = {
    askId: 'access:pend_7f3a', programId: 'p1', ticketId: 't1', laneSessionId: 'sess-tl',
    laneSlug: 'lane_x', laneTitle: 'Cut-over prep', servingMachine: 'example-box-1', servingName: 'Example Book',
    tier: 'exec', shortRef: '1a2b3c4d', at: 1_700_000_000_000, expiresAt: 1_700_000_000_000 + 30 * 60_000,
  };
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [], hubAsks: [hubAsk], recent: [RECENT_PHONE] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => 1_700_000_000_000 });
  const container = fakeContainer();
  const result = await controller.sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);
  assert.equal(result.count, 1, 'the hub ask is the actionable card');
  assert.equal(container.hidden, false, 'an actionable hub ask still shows');
  assert.match(container.innerHTML, /data-hub-ask-id="access:pend_7f3a"/);
  assert.doesNotMatch(container.innerHTML, /data-grant-recent|Recently decided|grant-card-recent/);
});
