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
    quote: 'push example-repo abc1234d',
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
// The desktop owner caller is the EXISTING verified owner
// session — `lib/owner-policy.js` `isVerifiedOwner` — on its canonical HTTPS origin. Fetch metadata is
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
// --- proposal binding: fixtures and helpers (moved from tests/program-grants.test.js) ------
//
// MOVED HERE FROM tests/program-grants.test.js (lead review): that file had reached the
// 1500-line file-size cap, and a new test file is forbidden (the test-file count is at its ceiling), so
// these tests live beside the card tests with just the helpers they need. `world()` above now
// takes the optional `ownerEvidence` seam these tests inject.
//
// The owner's "go" on a plan the EM proposed is enough — a PENDING grant IS the proposal, so a go
// word binds the rows CTM recorded BEFORE the owner spoke, narrowed by the step numbers their words
// name, and an equal pending row is RE-ATTESTED with the new words instead of duplicated.
// The EM that requested a grant can read its state (read-only) instead of guessing `not_grantee`.

// A neutral fixture package name: npm_publish grants match any `package@version`, and this repo's own
// installer name is a layout spelling the OSS export renames (tools/layout-literal-lint.js project-literal).
const INSTALLER_PACKAGE = 'example-installer';
const STRANGER = 'sess-stranger';
const PROPOSAL_QUOTE = 'go with Steps 1 and 2';
const NO_GO_QUOTE = 'steps 1 and 2';
const PROPOSAL_PUB = Object.freeze({ package: INSTALLER_PACKAGE, version: '0.10.6' });
const PROPOSAL_DEP = Object.freeze({ description: `deprecate ${INSTALLER_PACKAGE} below 0.10.6` });
const PROPOSAL_TAKEDOWN = Object.freeze({ description: 'take down the stale 0.9.0 tarball' });
const T_GO = T0 + 60_000;
 // the owner's go, one minute after the EM filed the proposals

/** The owner-evidence seam: the rows CTM holds for this EM session. */
function evidenceDep({ transcriptRows = [], programmaticSubmissions = [], readyTargets = [] } = {}) {
  const calls = [];
  const programIds = [];
  const fn = (emSessionId, sinceIso, programId) => {
    calls.push({ emSessionId, sinceIso });
    programIds.push(programId);
    return { transcriptRows, programmaticSubmissions, readyTargets };
  };
  fn.calls = calls;
  fn.programIds = programIds;
  return fn;
}
function grantRow(db, id) {
  return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
}
/** The ProgramError code a rejected promise carries (the store is async in production). */
async function throwCodeAsync(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error && error.code, `expected a typed ProgramError, got ${error && error.message}`);
    return error.code;
  }
  throw new assert.AssertionError({ message: 'expected a throw' });
}
function approve(w, id, ownerAuth = { client: 'test' }) {
  return w.grants.attestOwnerClick({ id, ownerAuth });
}
// The proposals are filed FIRST and the owner's row appears LATER: the record-first ordering is the
// only thing that makes a by-reference go safe, so the fixture hands the test a mutable transcript.
function proposalWorld() {
  const transcriptRows = [];
  const w = world({ ownerEvidence: evidenceDep({ transcriptRows }) });
  const ask = (overrides) => w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL, ...overrides,
  });
  return { w, transcriptRows, ask };
}
function ownerSays(transcriptRows, text, atIso) {
  transcriptRows.push({ text, at: atIso, provenance: 'human', row_ref: 'row_go' });
}
// --- owner routes the hub forwards to the box that owns the session ---
//
// The owner views a BOX-owned EM from the hub page, and the pending grant lives in the BOX's DB (the
// hub has no programs), so the three owner calls carry `?session=<emId>` and the hub forwards them to
// the machine that owns that session. The hub MINTS `x-ctm-owner-assert` — but only after its own
// ownerAuthOf passed — and the box admits `machine-pool` + that header as the owner. Nothing here
// opens a port or spawns a process: the forwarder runs against a fake catalog + injected fetch, and
// the box side is the real handler over the real store.

const remoteForward = require('../lib/remote-session-forward');
const { ownerAuthOf: boxOwnerAuthOf, OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');
const { Readable } = require('node:stream');
const BOX = 'box-a-box';
const BOX_URL = 'http://127.0.0.1:3999';
const POOL_PEER = Object.freeze({ authenticated: true, isLoopback: false, source: 'machine-pool' });
function forwardRes() {
  return {
    status: 0, headers: null, writableEnded: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.writableEnded = true; this.body = String(body === undefined || body === null ? '' : body); },
    on() {}, once() {},
  };
}
// A GET/HEAD request double is all `streamForward` attaches to; a body-carrying verb must be a real
// Readable, because the forwarder hands the request stream to `Readable.toWeb`.
function forwardReq(method, { headers = {}, ctmAuth = null, url = '' } = {}) {
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const req = hasBody ? Readable.from([Buffer.from('{"nonce":"n"}')]) : { on() {}, once() {} };
  req.method = method;
  req.url = url;
  req.headers = { ...headers };
  if (ctmAuth) req.ctmAuth = ctmAuth;
  return req;
}
function captureFetch() {
  const calls = [];
  const impl = async (target, options = {}) => {
    calls.push({ target: String(target), headers: options.headers || {} });
    return { status: 200, headers: { get: () => null } };
  };
  impl.calls = calls;
  return impl;
}
function forwardDeps(fetchImpl, extra = {}) {
  const mirror = { machineInstanceId: BOX, machineName: 'Box A' };
  const machine = { instanceId: BOX, displayName: 'Box A', url: BOX_URL, enabled: true, health: 'ok' };
  const signingDeps = []; // Exactly what the hub hands the RFC 9421 signer
  return {
    catalog: { getMirrorSessionMachine: () => mirror, machineRowForMirror: () => machine },
    buildPeerControlHeaders: (env, deps) => { signingDeps.push(deps); return { Authorization: 'Bearer peer-token' }; },
    signingDeps,
    fetchImpl,
    env: {},
    ...extra,
  };
}
/** Header lookup that never depends on the caller's capitalisation. */
function headerOf(headers, name) {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}
// The box admits branch (c) only for a caller whose Ed25519 signature PROVED an owner
// machine (`isOwnerMachine`, lib/peer-identity.js). `_setProbeSelfInstanceIdForTests` is that module's
// ONE test-only seam, so this hub can name itself the coordinator without touching the roster.
// The self-id test seam lives in the LEAF core (lib/peer-sign.js), so this test adds no roster/db
// closure to its require graph (the override it sets is read by lib/peer-identity.js's `_selfInstanceId`).
const peerIdentity = require('../lib/peer-sign');
// The (e) branch's self instance id comes from lib/desktop-pairing.selfInstanceId, so the
// record test configures that seam (and restores it) to name a self hub.
const desktopPairing = require('../lib/desktop-pairing');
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
// --- renderGrantCards -----------------------------------------------------------------------------

test('renderGrantCards shows each action\'s summary and escapes the owner\'s quote', () => {
  const html = cardModule.renderGrantCards([
    { id: 'g_1', action: 'git_push', target: GIT_TARGET, quote: 'push "example-repo" <b>now</b>', expires_at: '2026-11-05T02:00:00.000Z', lane_slug: 'lane' },
    { id: 'g_2', action: 'npm_publish', target: { package: 'create-memda', version: '1.2.3' }, quote: 'ship it', expires_at: '2026-11-05T02:00:00.000Z' },
    { id: 'g_3', action: 'restart_primary', target: { machine: 'box-a', service: 'ctm' }, quote: 'restart', expires_at: '2026-11-05T02:00:00.000Z' },
    { id: 'g_4', action: 'other', target: { description: 'delete the old bucket' }, quote: 'ok', expires_at: '2026-11-05T02:00:00.000Z' },
  ], { nowMs: Date.parse('2026-11-05T01:30:00.000Z') });

  assert.match(html, /git@github\.com:owner\/repo\.git aaaaaaaaaaaa → refs\/heads\/main/, 'git_push is <remote> <sha12> → <ref>');
  assert.match(html, /create-memda@1\.2\.3/, 'npm_publish is pkg@ver');
  assert.match(html, /ctm on box-a/, 'restart_primary is <service> on <machine>');
  assert.match(html, /delete the old bucket/, 'other is the description');
  assert.match(html, /push &quot;example-repo&quot; &lt;b&gt;now&lt;\/b&gt;/, 'the quote is escaped');
  assert.doesNotMatch(html, /<b>now<\/b>/, 'and never rendered raw');
  assert.match(html, /expires in 30 min · Nov 4, 6:00 PM PT/, 'the expiry is relative plus Pacific, never raw UTC');
  assert.match(html, /title="2026-11-05T02:00:00\.000Z"/, 'the raw ISO is kept in the title');
  assert.equal((html.match(/data-grant-decision="approve"/g) || []).length, 4, 'every card carries Approve');
  assert.equal((html.match(/data-grant-decision="deny"/g) || []).length, 4, 'and Deny');
  assert.match(html, /data-grant-lane="lane"/, 'the lane slug rides on the card');
  assert.equal(cardModule.renderGrantCards([], {}), '', 'no pending grants is no markup');
});
test('a caller-supplied escHtml is used verbatim', () => {
  const html = cardModule.renderGrantCards([{ id: 'g', action: 'other', target: { description: 'x' }, quote: 'q' }], { escHtml: (v) => `[${v}]` });
  assert.match(html, /\[q\]/);
});
test('bindGrantCards GETs the card, then POSTs approve with the minted nonce', async () => {
  const dom = fakeCardDom();
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grant: { id: 'g_1', state: 'pending' }, nonce: 'n1' } }),
    fakeResponse({ body: { ok: true, id: 'g_1', state: 'active' } }),
  ]);
  cardModule.bindGrantCards(dom.root, { fetchImpl });

  dom.root.click(dom.buttons[0]); // Approve
  assert.equal(dom.status.textContent, 'Working…', 'the click is acknowledged immediately');
  await flush();

  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].url, `/api/programs/grants/g_1/card?session=${EM}`);
  assert.equal(fetchImpl.calls[1].url, `/api/programs/grants/g_1/approve?session=${EM}`);
  assert.equal(fetchImpl.calls[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(fetchImpl.calls[1].options.body), { nonce: 'n1' });
  assert.equal(dom.status.textContent, 'Approved — sent to lane');
  assert.equal(dom.status.attrs['data-error'], undefined);
  assert.equal(dom.buttons[0].disabled, true, 'both buttons stay disabled once decided');
});
test('a decided card says so, then leaves after GRANT_CARD_DISMISS_MS and hides an emptied container', async () => {
  const dom = fakeCardDom();
  const container = { innerHTML: 'x', hidden: false, querySelector: () => null };
  let removed = 0;
  dom.card.parentNode = container;
  dom.card.remove = () => { removed += 1; };
  const timers = [];
  const decided = [];
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grant: { id: 'g_1', state: 'pending' }, nonce: 'n1' } }),
    fakeResponse({ body: { ok: true, id: 'g_1', state: 'active' } }),
  ]);
  cardModule.bindGrantCards(dom.root, {
    fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }),
  });
  dom.root.click(dom.buttons[0]);
  await flush();
  assert.equal(dom.status.textContent, 'Approved — sent to lane', 'the outcome is shown first');
  assert.deepEqual(decided, ['g_1']);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, cardModule.GRANT_CARD_DISMISS_MS);
  assert.ok(cardModule.GRANT_CARD_DISMISS_MS <= 2000, 'the decided card leaves within 2 s, not at the next 10 s poll');
  assert.equal(removed, 0);
  timers[0].fn();
  assert.equal(removed, 1);
  assert.equal(container.hidden, true, 'no card left → the container is hidden');
});
test('a failed decision never schedules a dismissal', async () => {
  const dom = fakeCardDom();
  const timers = [];
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 403, body: { ok: false, code: 'owner_auth_required' } })]);
  cardModule.bindGrantCards(dom.root, { fetchImpl, setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }) });
  dom.root.click(dom.buttons[0]);
  await flush();
  assert.equal(timers.length, 0);
});
test('the controller never paints a decided grant back, re-polls at once, and forgets it once the list drops it', async () => {
  let clock = 1000;
  const pending = { id: 'g_1', action: 'git_push', target: GIT_TARGET, quote: 'q', expires_at: 'x', lane_slug: 'lane' };
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grants: [pending] } }),
    fakeResponse({ body: { ok: true, grants: [pending] } }), // a stale list: the decision has not reached it
    fakeResponse({ body: { ok: true, grants: [] } }),
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => clock });
  const em = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' } };
  const container = { innerHTML: '', hidden: true, addEventListener() {} };

  await controller.sync(em, container);
  assert.match(container.innerHTML, /data-grant-card/);
  clock += 500;
  container._grantCardHooks.onDecided('g_1');
  clock += 500;
  const stale = await controller.sync(em, container);
  assert.equal(stale.polled, true, 'a decision ends the throttle window');
  assert.equal(stale.count, 0, 'the decided grant is filtered from a list that still names it');
  assert.equal(container.hidden, true);
  assert.equal(container.innerHTML, '');
  clock += 10_000;
  await controller.sync(em, container);
  assert.equal(fetchImpl.calls.length, 3);
});
test('a 403 from the card route is shown as an error, and nothing is approved', async () => {
  const dom = fakeCardDom();
  const fetchImpl = fakeFetch([
    fakeResponse({ ok: false, status: 403, body: { ok: false, code: 'owner_auth_required' } }),
  ]);
  cardModule.bindGrantCards(dom.root, { fetchImpl });

  dom.root.click(dom.buttons[0]);
  await flush();

  assert.equal(fetchImpl.calls.length, 1, 'a refused card never reaches approve');
  assert.equal(dom.status.attrs['data-error'], '1');
  // This is the owner's OWN click, so
  // its failure still shows inline — but the owner-gate code is mapped to the hint and never printed.
  assert.doesNotMatch(dom.status.textContent, /owner_auth_required/);
  assert.equal(dom.status.textContent, cardModule.GRANT_OWNER_SESSION_HINT);
  assert.equal(dom.buttons[0].disabled, false, 'the owner may try again');
});
test('Deny POSTs deny with the nonce and reads "Denied"', async () => {
  const dom = fakeCardDom();
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, nonce: 'n2' } }),
    fakeResponse({ body: { ok: true, id: 'g_1', state: 'denied' } }),
  ]);
  cardModule.bindGrantCards(dom.root, { fetchImpl });
  dom.root.click(dom.buttons[1]); // Deny
  await flush();
  assert.equal(fetchImpl.calls[1].url, `/api/programs/grants/g_1/deny?session=${EM}`);
  assert.deepEqual(JSON.parse(fetchImpl.calls[1].options.body), { nonce: 'n2' });
  assert.equal(dom.status.textContent, 'Denied');
});
test('binding twice never stacks a second listener', async () => {
  const dom = fakeCardDom();
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, nonce: 'n' } }), fakeResponse({ body: { ok: true } })]);
  cardModule.bindGrantCards(dom.root, { fetchImpl });
  cardModule.bindGrantCards(dom.root, { fetchImpl });
  assert.equal(dom.listeners.length, 1);
  dom.root.click(dom.buttons[0]);
  await flush();
  assert.equal(fetchImpl.calls.length, 2, 'one click, one card read, one decision');
});

test('one tap is exactly one decision request and never opens a passkey ceremony', async () => {
  const dom = fakeCardDom(); const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grant: { id: 'g_1', state: 'pending' }, nonce: 'n1' } }), fakeResponse({ body: { ok: true, id: 'g_1', state: 'active' } })]); cardModule.bindGrantCards(dom.root, { fetchImpl }); dom.root.click(dom.buttons[0]); await flush(); assert.deepEqual(fetchImpl.calls.map((c) => c.url), [`/api/programs/grants/g_1/card?session=${EM}`, `/api/programs/grants/g_1/approve?session=${EM}`], 'exactly one card read and one decision POST, in that order'); assert.equal(fetchImpl.calls.some((c) => /step-?up|webauthn|passkey/i.test(c.url)), false, 'no passkey ceremony leg is ever requested');
});

test('a 403 refusal is final — one tap never becomes a ceremony retry', async () => {
  const dom = fakeCardDom(); const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 403, body: { ok: false, error: 'step_up_required' } })]); cardModule.bindGrantCards(dom.root, { fetchImpl }); dom.root.click(dom.buttons[0]); await flush(); assert.equal(fetchImpl.calls.length, 1, 'a refused tap issues NO second request'); assert.match(dom.status.textContent, /step_up_required/); assert.doesNotMatch(dom.status.textContent, /passkey/i, 'and never mentions a passkey');
});

test('the controller polls an EM session and never a lane session', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [{ id: 'g_1', action: 'git_push', target: GIT_TARGET, quote: 'q', expires_at: 'x', lane_slug: 'lane' }] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => 1000 });

  // A lane (TL) session: cleared, no request, ever.
  const laneContainer = fakeContainer();
  const laneResult = await controller.sync({ id: TL, program: { id: 'p', slug: 'prog', role: 'tl' } }, laneContainer);
  // Copied out of the vm realm: the controller is the served program running in a vm context, so its
  // object carries that realm's prototype; a direct deepStrictEqual would compare prototypes, not values.
  assert.deepEqual({ ...laneResult }, { polled: false, reason: 'not_em' });
  assert.equal(laneContainer.hidden, true);
  assert.equal(laneContainer.innerHTML, '');
  assert.equal(fetchImpl.calls.length, 0, 'a TL session never requests a card');

  // A row with no program at all: same answer.
  await controller.sync({ id: 'sess-plain', program: null }, fakeContainer());
  assert.equal(fetchImpl.calls.length, 0);

  // The EM session: one request, and the card is rendered.
  const emContainer = fakeContainer();
  const emResult = await controller.sync({ id: EM, program: { id: 'p', slug: 'prog', role: 'em' } }, emContainer);
  assert.equal(emResult.polled, true);
  assert.equal(emResult.count, 1);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, `/api/programs/grants/pending?session=${EM}`);
  assert.equal(emContainer.hidden, false);
  assert.match(emContainer.innerHTML, /data-grant-card/);
});
test('the poll is throttled to one request per interval, and a new session polls at once', async () => {
  let clock = 1000;
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grants: [] } }),
    fakeResponse({ body: { ok: true, grants: [] } }),
    fakeResponse({ body: { ok: true, grants: [] } }),
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => clock });
  const em = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' } };

  await controller.sync(em, fakeContainer());
  clock += 3000;
  assert.equal((await controller.sync(em, fakeContainer())).reason, 'throttled');
  clock += 8000;
  await controller.sync(em, fakeContainer());
  assert.equal(fetchImpl.calls.length, 2, 'the third tick is inside the 10 s window of the second');
  // A DIFFERENT EM session is not throttled by the previous one.
  await controller.sync({ id: OTHER_EM, program: { id: 'p', slug: 'prog', role: 'em' } }, fakeContainer());
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(fetchImpl.calls[2].url, `/api/programs/grants/pending?session=${OTHER_EM}`);
});
test('a 403 owner_session_required on the BACKGROUND poll paints nothing, and no button', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 403, body: { ok: false, code: 'owner_session_required' } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl });
  const container = { innerHTML: '', hidden: true };
  const result = await controller.sync({ id: EM, program: { id: 'p', slug: 'prog', role: 'em' } }, container);
  assert.equal(result.ok, false);
  // A failed background pending poll is SILENT — no bar, no
  // notice, no Dismiss, no visible text and no Approve/Deny button. The container is exactly as it was.
  assert.equal(container.innerHTML, '');
  assert.equal(container.hidden, true);
  assert.doesNotMatch(container.innerHTML, /data-grant-decision/, 'no button that would be refused is offered');
  // Were this refusal ever shown (an owner's own CLICK, or an older caller), it maps to the hint,
  // never the raw code.
  assert.equal(cardModule.grantFailureText('card', { status: 403, body: { code: cardModule.GRANT_OWNER_SESSION_CODE } }),
    cardModule.GRANT_OWNER_SESSION_HINT);
});
// --- the owner-only pending route ------------------------------------------------------------------

test('the pending route lists ONLY that EM\'s pending grants, for the signed-in owner', async () => {
  const w = world();
  const mine = await requestGrant(w, EM);
  await requestGrant(w, OTHER_EM); // another EM's grant — never in this list
  // A DIFFERENT target: an equal pending request re-attests the first row.
  const decided = await requestGrant(w, EM, { target: { ...GIT_TARGET, sha: 'b'.repeat(40) } });
  await w.grants.attestOwnerClick({ id: decided.id, ownerAuth: { client: 'test' } }); // no longer pending
  const handler = pendingHandler(w);

  const res = responseRecorder();
  await handler(ownerGet(), res, urlOf(`session=${EM}`));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.grants.length, 1, 'only the EM\'s own pending row');
  const row = body.grants[0];
  assert.equal(row.id, mine.id);
  assert.equal(row.action, 'git_push');
  assert.deepEqual(row.target, GIT_TARGET);
  assert.equal(row.quote, 'push example-repo abc1234d');
  assert.equal(row.grantee_session_id, TL);
  assert.equal(row.lane_slug, 'lane');
  assert.equal(row.created_at, new Date(T0).toISOString());
  assert.equal(row.expires_at, new Date(T0 + 24 * 60 * 60 * 1000).toISOString()); // pending row = its 24 h window

  // The OTHER EM sees only its own row — the list is keyed by requested_by, not by the program.
  const otherRes = responseRecorder();
  await handler(ownerGet(), otherRes, urlOf(`session=${OTHER_EM}`));
  assert.equal(JSON.parse(otherRes.body).grants.length, 1);

  // An unknown/garbage session is an empty list, never another EM's rows.
  const emptyRes = responseRecorder();
  await handler(ownerGet(), emptyRes, urlOf('session='));
  assert.deepEqual(JSON.parse(emptyRes.body).grants, []);
});
test('an unenrolled caller on the pending route is 403 owner_session_required — a loopback curl, a runtime bearer, forged fetch metadata, a cross-site page, a shared ctm_token cookie', async () => {
  const w = world();
  await requestGrant(w, EM);
  const handler = pendingHandler(w);

  const callers = [
    ['a loopback curl', jsonGet()],
    ['a runtime bearer', jsonGet({ bearer: 'the-token' })],
    ['forged fetch metadata', jsonGet({ headers: ownerBrowserHeaders() })],
    ['a cross-site page', jsonGet({ headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' } })],
    ['the shared ctm_token cookie', jsonGet({ headers: { cookie: 'ctm_token=shared' } })],
  ];
  for (const [label, req] of callers) {
    const res = responseRecorder();
    await handler(req, res, urlOf(`session=${EM}`));
    assert.equal(res.status, 403, label);
    assert.equal(JSON.parse(res.body).code, 'owner_session_required', label);
  }
});
test('the phone\'s device credential is the second accepted caller', async () => {
  const w = world();
  await requestGrant(w, EM);
  const handler = pendingHandler(w);
  const req = jsonGet({ bearer: 'device' });
  req.ctmAuth = { authenticated: true, isLoopback: false, source: 'device-token' };
  const res = responseRecorder();
  await handler(req, res, urlOf(`session=${EM}`));
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).grants.length, 1);
});
test('the pending route is its own registered row, leaving the pinned GRANT_ROUTES alone', () => {
  assert.deepEqual(
    programsApi.GRANT_PENDING_ROUTES.map((route) => `${route.method} ${route.path}`),
    ['GET /api/programs/grants/pending'],
  );
  assert.equal(programsApi.GRANT_ROUTES.length, 6, 'the pinned surface is unchanged');
});
test('quoteBindsProposal is the pure table — every reason, and the switch defaults ON', () => {
  const proposedAt = new Date(T0).toISOString();
  const ownerAt = new Date(T_GO).toISOString();
  const base = {
    action: 'other',
    quoteNorm: 'go',
    ownerAt,
    grant: { createdAt: proposedAt, label: null },
    siblings: [{ createdAt: proposedAt, label: null }],
    previousOwnerAt: null,
  };
  assert.deepEqual(grantsModule.quoteBindsProposal(base), { ok: true, bound: 'proposal', label: null });

  // The words must carry a go word or the action's own verb.
  assert.deepEqual(grantsModule.quoteBindsProposal({ ...base, quoteNorm: NO_GO_QUOTE }),
    { ok: false, reason: 'go_word_missing' });
  assert.equal(grantsModule.quoteBindsProposal({ ...base, action: 'npm_publish', quoteNorm: 'publish it' }).ok, true,
    'the action verb is a go word');
  assert.equal(grantsModule.quoteBindsProposal({ ...base, quoteNorm: 'lgtm' }).ok, true, 'lgtm is a GO_WORD');
  assert.equal(grantsModule.quoteBindsProposal({ ...base, quoteNorm: 'going forward' }).reason, 'go_word_missing',
    '"go" does not fire inside "going"');

  // The proposal must PREDATE the owner's words, and a missing/unparsable timestamp fails closed.
  assert.equal(grantsModule.quoteBindsProposal({ ...base, grant: { createdAt: ownerAt, label: null } }).reason, 'not_proposed_before');
  assert.equal(grantsModule.quoteBindsProposal({ ...base, ownerAt: null }).reason, 'not_proposed_before');
  assert.equal(grantsModule.quoteBindsProposal({ ...base, ownerAt: 'not-a-date' }).reason, 'not_proposed_before');
  assert.equal(grantsModule.quoteBindsProposal({ ...base, grant: { createdAt: null, label: null } }).reason, 'not_proposed_before');

  // Words that name steps bind ONLY the proposals whose label names one of them.
  const numbered = { ...base, quoteNorm: PROPOSAL_QUOTE, grant: { createdAt: proposedAt, label: '1' }, siblings: [] };
  assert.deepEqual(grantsModule.quoteBindsProposal(numbered), { ok: true, bound: 'proposal', label: '1' });
  assert.equal(grantsModule.quoteBindsProposal({ ...numbered, grant: { createdAt: proposedAt, label: 'Step 2' } }).ok, true,
    'the NUMBER in the label is what counts');
  assert.equal(grantsModule.quoteBindsProposal({ ...numbered, grant: { createdAt: proposedAt, label: '3' } }).reason, 'label_not_named');
  assert.equal(grantsModule.quoteBindsProposal({ ...numbered, grant: { createdAt: proposedAt, label: null } }).reason, 'label_not_named',
    'an unlabelled proposal is never bound by words that name steps');
  assert.equal(grantsModule.quoteBindsProposal({ ...numbered, grant: { createdAt: proposedAt, label: '01' } }).ok, true,
    'a zero-padded label names the same step');

  // EVERY number in a comma/and list is a step. A repeated capture group keeps only its LAST
  // repetition, so this list used to lose 2 and 3.
  const listed = { ...base, quoteNorm: 'go with steps 1, 2 and 3' };
  for (const label of ['1', '2', '3']) {
    assert.equal(grantsModule.quoteBindsProposal({ ...listed, grant: { createdAt: proposedAt, label }, siblings: [] }).ok, true,
      `"steps 1, 2 and 3" names step ${label}`);
  }
  assert.equal(grantsModule.quoteBindsProposal({ ...listed, grant: { createdAt: proposedAt, label: '4' }, siblings: [] }).reason,
    'label_not_named');
  const hash = { ...base, quoteNorm: 'approve #2' };
  assert.equal(grantsModule.quoteBindsProposal({ ...hash, grant: { createdAt: proposedAt, label: '2' }, siblings: [] }).ok, true);
  assert.equal(grantsModule.quoteBindsProposal({ ...hash, grant: { createdAt: proposedAt, label: '1' }, siblings: [] }).reason, 'label_not_named');

  // A version is NOT a step: "…@0.10.6" names none, so the UNNUMBERED path runs and a labelled proposal
  // binds on the cap alone. (Reading 0.10.6's digits as steps would answer label_not_named for 7.)
  assert.deepEqual(grantsModule.quoteBindsProposal({
    ...base,
    quoteNorm: `go, publish ${INSTALLER_PACKAGE}@0.10.6`,
    grant: { createdAt: proposedAt, label: '7' },
    siblings: [],
  }), { ok: true, bound: 'proposal', label: '7' });

  // The cap counts the turn's own proposals (since the owner's previous human row).
  const five = Array.from({ length: 5 }, (_, i) => ({ createdAt: new Date(T0 + i).toISOString(), label: null }));
  assert.equal(grantsModule.quoteBindsProposal({ ...base, grant: five[0], siblings: five }).reason, 'ambiguous_proposals');
  assert.equal(grantsModule.quoteBindsProposal({ ...base, grant: five[1], siblings: five.slice(1) }).ok, true, 'four is allowed');
  assert.equal(grantsModule.quoteBindsProposal({
    ...base,
    grant: { createdAt: new Date(T0 - 1000).toISOString(), label: null },
    siblings: [],
    previousOwnerAt: proposedAt,
  }).reason, 'not_proposed_before', 'a proposal from before the owner\'s previous row is not this turn\'s');

  assert.equal(grantsModule.proposalBindingEnabled(), true, 'default ON in source');
  assert.equal(process.env.CTM_PROGRAM_PROPOSAL_BINDING, undefined, 'the test file never sets the switch at module scope');
  assert.equal(grantsModule.MAX_UNNUMBERED_PROPOSALS, 4);
  assert.equal(grantsModule.MAX_LABEL_CHARS, 40);
});
test('a go that names the steps binds the labelled proposals — no retyping, no new rows', async () => {
  const { w, transcriptRows, ask } = proposalWorld();
  // The EM files the proposals when it presents the decision; each carries the number it showed.
  const one = await ask({ action: 'npm_publish', target: PROPOSAL_PUB, label: '1' });
  const two = await ask({ action: 'other', target: PROPOSAL_DEP, label: '2' });
  assert.equal(one.state, 'pending', 'a filed proposal is pending until the owner answers');
  assert.equal(one.reason, 'quote_missing');
  assert.equal(two.state, 'pending');
  assert.equal(grantRow(w.db, one.id).label, '1', 'the label is stored on the proposal row');
  assert.equal(grantRow(w.db, two.id).label, '2');

  // The owner answers the plan a minute later.
  ownerSays(transcriptRows, PROPOSAL_QUOTE, new Date(T_GO).toISOString());
  w.clock.t = T_GO;

  // The EM re-requests with the owner's verbatim words — one call per proposal it filed.
  const againOne = await ask({ action: 'npm_publish', target: PROPOSAL_PUB, quote: PROPOSAL_QUOTE });
  const againTwo = await ask({ action: 'other', target: PROPOSAL_DEP, quote: PROPOSAL_QUOTE });
  assert.equal(againOne.state, 'active');
  assert.equal(againOne.id, one.id, 're-attested, never a second row');
  assert.equal(againTwo.state, 'active');
  assert.equal(againTwo.id, two.id);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_grants').get().n, 2, 'the row count does not grow');
  assert.deepEqual(JSON.parse(grantRow(w.db, one.id).attestation_json), {
    kind: 'owner_words', at: new Date(T_GO).toISOString(), session_id: EM, row_ref: 'row_go',
    bound: 'proposal', label: '1',
  });
  assert.equal(JSON.parse(grantRow(w.db, two.id).attestation_json).label, '2');

  // The words buy exactly what a click buys: the grantee lane can spend the grant.
  assert.equal((await w.grants.checkGrant({
    id: one.id, callerSessionId: TL, action: 'npm_publish', target: PROPOSAL_PUB,
  })).valid, true);
});
test('a third proposal the words do not name stays pending (label_not_named)', async () => {
  const { w, transcriptRows, ask } = proposalWorld();
  await ask({ action: 'npm_publish', target: PROPOSAL_PUB, label: '1' });
  await ask({ action: 'other', target: PROPOSAL_DEP, label: '2' });
  const three = await ask({ action: 'other', target: PROPOSAL_TAKEDOWN, label: '3' });
  ownerSays(transcriptRows, PROPOSAL_QUOTE, new Date(T_GO).toISOString());
  w.clock.t = T_GO;

  assert.equal((await ask({ action: 'npm_publish', target: PROPOSAL_PUB, quote: PROPOSAL_QUOTE })).state, 'active');
  assert.equal((await ask({ action: 'other', target: PROPOSAL_DEP, quote: PROPOSAL_QUOTE })).state, 'active');
  const notNamed = await ask({ action: 'other', target: PROPOSAL_TAKEDOWN, quote: PROPOSAL_QUOTE });
  assert.equal(notNamed.state, 'pending', 'a subset approval never approves the step the owner did not name');
  assert.equal(notNamed.reason, 'label_not_named');
  assert.equal(notNamed.id, three.id, 'the same row, still pending');
  assert.equal(grantRow(w.db, three.id).state, 'pending');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_grants').get().n, 3);
});
test('no go word, an owner row older than the proposal, and too many candidates', async () => {
  // (a) "steps 1 and 2" alone is not a go.
  let { w, transcriptRows, ask } = proposalWorld();
  await ask({ action: 'npm_publish', target: PROPOSAL_PUB, label: '1' });
  ownerSays(transcriptRows, NO_GO_QUOTE, new Date(T_GO).toISOString());
  w.clock.t = T_GO;
  const noGo = await ask({ action: 'npm_publish', target: PROPOSAL_PUB, quote: NO_GO_QUOTE });
  assert.equal(noGo.state, 'pending');
  assert.equal(noGo.reason, 'go_word_missing');

  // (b) The ordering replay: the EM filed its request and the owner's go was recorded EARLIER. A go can
  // never approve what CTM recorded AFTERWARDS, so both rows stay pending and the finer reason is the
  // pure helper's `not_proposed_before` (the request keeps the earlier answer, `target_not_named`).
  ({ w, transcriptRows, ask } = proposalWorld());
  w.clock.t = Date.parse('2026-11-11T17:12:02.000Z');
  const late = await ask({ action: 'npm_publish', target: PROPOSAL_PUB, label: '1' });
  ownerSays(transcriptRows, PROPOSAL_QUOTE, '2026-11-11T17:11:48.000Z');
  const replay = await ask({ action: 'npm_publish', target: PROPOSAL_PUB, quote: PROPOSAL_QUOTE });
  assert.equal(replay.state, 'pending');
  assert.equal(replay.id, late.id);
  assert.equal(grantRow(w.db, late.id).state, 'pending', 'nothing was activated');
  assert.equal(grantsModule.quoteBindsProposal({
    action: 'npm_publish', quoteNorm: PROPOSAL_QUOTE, ownerAt: '2026-11-11T17:11:48.000Z',
    grant: { createdAt: '2026-11-11T17:12:02.000Z', label: '1' }, siblings: [], previousOwnerAt: null,
  }).reason, 'not_proposed_before');

  // (c) The cap: a bare "go" over five unlabelled proposals is ambiguous — fail closed to the card.
  ({ w, transcriptRows, ask } = proposalWorld());
  for (let i = 0; i < 5; i += 1) await ask({ action: 'other', target: { description: `cleanup step ${i}` } });
  ownerSays(transcriptRows, 'go', new Date(T_GO).toISOString());
  w.clock.t = T_GO;
  const ambiguous = await ask({ action: 'other', target: { description: 'cleanup step 0' }, quote: 'go' });
  assert.equal(ambiguous.state, 'pending');
  assert.equal(ambiguous.reason, 'ambiguous_proposals');
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM program_grants WHERE state = 'pending'").get().n, 5);
});
test('the words in an assistant row or a programmatic submission never bind', async () => {
  const askWith = (dep) => {
    const w = world({ ownerEvidence: dep });
    return {
      w,
      ask: (overrides) => w.grants.requestGrant({
        programId: w.programId, emSessionId: EM, granteeSessionId: TL, ...overrides,
      }),
    };
  };

  // (1) The same words, but the row is the ASSISTANT's — a program's sentence is never the owner speaking.
  let holder = askWith(evidenceDep({ transcriptRows: [{ text: PROPOSAL_QUOTE, at: new Date(T_GO).toISOString(), provenance: 'assistant' }] }));
  await holder.ask({ action: 'npm_publish', target: PROPOSAL_PUB, label: '1' });
  holder.w.clock.t = T_GO;
  let bind = await holder.ask({ action: 'npm_publish', target: PROPOSAL_PUB, quote: PROPOSAL_QUOTE });
  assert.equal(bind.state, 'pending');
  assert.equal(bind.reason, 'not_human');

  // (2) The same words in CTM's PROGRAMMATIC ledger — the EM typing its own sentence.
  holder = askWith(evidenceDep({
    transcriptRows: [{ text: PROPOSAL_QUOTE, at: new Date(T_GO).toISOString(), provenance: 'human', row_ref: 'r' }],
    programmaticSubmissions: [{ text: PROPOSAL_QUOTE }],
  }));
  const row = await holder.ask({ action: 'npm_publish', target: PROPOSAL_PUB, label: '1' });
  holder.w.clock.t = T_GO;
  bind = await holder.ask({ action: 'npm_publish', target: PROPOSAL_PUB, quote: PROPOSAL_QUOTE });
  assert.equal(bind.state, 'pending');
  assert.equal(bind.reason, 'programmatic_match');
  assert.equal(grantRow(holder.w.db, row.id).state, 'pending');
});
test('with CTM_PROGRAM_PROPOSAL_BINDING=0 the earlier answers come back', async () => {
  const previous = process.env.CTM_PROGRAM_PROPOSAL_BINDING;
  process.env.CTM_PROGRAM_PROPOSAL_BINDING = '0';
  try {
    const { w, transcriptRows, ask } = proposalWorld();
    await ask({ action: 'npm_publish', target: PROPOSAL_PUB, label: '1' });
    ownerSays(transcriptRows, PROPOSAL_QUOTE, new Date(T_GO).toISOString());
    w.clock.t = T_GO;
    const off = await ask({ action: 'npm_publish', target: PROPOSAL_PUB, quote: PROPOSAL_QUOTE });
    assert.equal(off.state, 'pending', 'the switch is off: words that name no target cannot bind');
    assert.equal(off.reason, 'target_not_named');
    // The pure helper is where the finer reason still lives with the switch off.
    assert.deepEqual(grantsModule.quoteBindsProposal({
      action: 'npm_publish', quoteNorm: PROPOSAL_QUOTE, ownerAt: new Date(T_GO).toISOString(),
      grant: { createdAt: new Date(T0).toISOString(), label: '1' }, siblings: [], previousOwnerAt: null,
    }), { ok: true, bound: 'proposal', label: '1' });
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_PROPOSAL_BINDING;
    else process.env.CTM_PROGRAM_PROPOSAL_BINDING = previous;
  }
});
test('requestGrant validates and trims the label, and stores null for an empty one', async () => {
  const w = world();
  // A distinct sha per case: an EQUAL pending row is re-attested instead of inserted, so one
  // shared target would exercise the re-attest path rather than the label this test is about.
  const sha = (c) => c.repeat(40);
  const target = (c) => ({ ...GIT_TARGET, sha: sha(c) });
  const ok = await requestGrant(w, EM, { target: target('a'), label: '  1  ' });
  assert.equal(grantRow(w.db, ok.id).label, '1', 'the label is trimmed');
  const blank = await requestGrant(w, EM, { target: target('b'), label: '   ' });
  assert.equal(grantRow(w.db, blank.id).label, null);
  const none = await requestGrant(w, EM, { target: target('c') });
  assert.equal(grantRow(w.db, none.id).label, null);
  const atCap = await requestGrant(w, EM, { target: target('d'), label: 'y'.repeat(grantsModule.MAX_LABEL_CHARS) });
  assert.equal(grantRow(w.db, atCap.id).label, 'y'.repeat(grantsModule.MAX_LABEL_CHARS),
    'exactly at the cap is stored as written');
  assert.equal(await throwCodeAsync(() => requestGrant(w, EM, { target: target('e'), label: 1 })), 'label_invalid');
  assert.equal(await throwCodeAsync(() => requestGrant(w, EM, {
    target: target('f'), label: 'x'.repeat(grantsModule.MAX_LABEL_CHARS + 1),
  })), 'label_invalid', 'the cap refuses past 40, never truncates');
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM program_grants WHERE state = 'pending'").get().n, 4,
    'nothing was inserted for the two refusals');
});
test('the EM reads its own request read-only — never valid, never a spend', async () => {
  const w = world();
  const added = await requestGrant(w, EM);
  const asCaller = (callerSessionId) => w.grants.checkGrant({
    id: added.id, callerSessionId, action: 'git_push', target: GIT_TARGET,
  });

  const pending = await asCaller(EM);
  assert.equal(pending.valid, false, 'read-only — the requester never gets valid:true');
  assert.equal(pending.reason, 'pending');
  assert.equal(grantRow(w.db, added.id).consumed_uses, 0, 'a read consumes nothing');

  await approve(w, added.id);
  const active = await asCaller(EM);
  assert.equal(active.valid, false, 'not even an ACTIVE grant is valid for its requester');
  assert.equal(active.reason, 'requester_view_active');
  assert.equal(active.attestation.kind, 'owner_click', 'the EM can report what the state is');
  assert.equal(grantRow(w.db, added.id).consumed_uses, 0);

  // The requester can never spend it, and a stranger still learns nothing about the owner's words.
  assert.deepEqual(await w.grants.consumeGrant({ id: added.id, callerSessionId: EM }),
    { ok: false, consumed_uses: 0, reason: 'not_grantee' });
  const stranger = await asCaller(STRANGER);
  assert.equal(stranger.reason, 'not_grantee');
  assert.equal(stranger.quote, null);
  assert.equal((await asCaller(TL)).valid, true, 'the grantee\'s own answer is unchanged');
});
test('the three owner routes resolve their machine from ?session=; a signed-in owner forward is SIGNED and bound to that grant + action', async () => {
  const routes = [
    ['GET', `/api/programs/grants/pending?session=${EM}`, 'pending'],
    ['GET', `/api/programs/grants/g_1/card?session=${EM}`, 'card:g_1'],
    ['POST', `/api/programs/grants/g_1/approve?session=${EM}`, 'approve:g_1'],
    ['POST', `/api/programs/grants/g_1/deny?session=${EM}`, 'deny:g_1'],
  ];
  for (const [method, path, binding] of routes) {
    const target = new URL(`http://hub.test${path}`);
    // (a) the signed-in owner's own page: the assertion is minted with the HUB's own binding — never the
    //     inbound value, which is stripped first — and the forward carries a signature over it.
    const ownerFetch = captureFetch();
    const deps = forwardDeps(ownerFetch);
    const ownerReq = forwardReq(method, {
      url: path, ctmAuth: ownerSessionAuth(), headers: { [OWNER_ASSERT_HEADER]: 'forged' },
    });
    assert.equal(await remoteForward.maybeForwardSessionRequest(ownerReq, forwardRes(), target, EM, deps), true, `${method} ${path} is forwarded`);
    assert.equal(ownerFetch.calls[0].target, BOX_URL + path, 'the session query picked the owning machine');
    assert.equal(headerOf(ownerFetch.calls[0].headers, OWNER_ASSERT_HEADER), binding, 'the hub minted its OWN binding');
    assert.equal(ownerReq.headers[OWNER_ASSERT_HEADER], undefined, 'the inbound copy was stripped');
    // The signer was told the method, the path (which carries the grant + action) and the
    // body whose digest it covers — so the signature cannot be replayed onto another grant.
    const signed = deps.signingDeps[0];
    assert.equal(signed.method, method);
    assert.equal(signed.path, target.pathname);
    assert.equal(method === 'GET' ? signed.body : String(signed.body), method === 'GET' ? '' : '{"nonce":"n"}');

    // (b) a caller this hub does not read as the owner (a lane bearer): the HUB refuses it
    //     itself (403 owner_session_required, answeredBy 'hub') and NEVER forwards. The box would refuse
    //     the same request at branch (c), so this is not a widening; it only stops depending on the
    //     answering box's version. The injected fetch is never called.
    const strangerFetch = captureFetch();
    const strangerReq = forwardReq(method, { url: path, headers: { authorization: 'Bearer lane-bearer', [OWNER_ASSERT_HEADER]: 'forged' } });
    const strangerRes = forwardRes();
    assert.equal(await remoteForward.maybeForwardSessionRequest(strangerReq, strangerRes, target, EM, forwardDeps(strangerFetch)), true, 'the hub answers the refusal itself');
    assert.equal(strangerFetch.calls.length, 0, 'an unprovable owner route is never forwarded');
    assert.equal(strangerRes.status, 403, 'an authorization answer, not a 5xx');
    assert.equal(JSON.parse(strangerRes.body).code, 'owner_session_required');
    assert.equal(JSON.parse(strangerRes.body).answeredBy, 'hub');
    assert.equal(headerOf(strangerFetch.calls.length ? strangerFetch.calls[0].headers : {}, OWNER_ASSERT_HEADER), undefined, 'a non-owner caller asserts nothing');
    assert.equal(strangerReq.headers[OWNER_ASSERT_HEADER], undefined, 'an inbound copy never rides along');
  }

  // The assertion is minted on the three owner rows ONLY: an unrelated forwarded route of the same
  // signed-in owner never carries it.
  const otherFetch = captureFetch();
  const otherReq = forwardReq('GET', { url: '/api/sessions/s-mirror/image-drafts', ctmAuth: ownerSessionAuth(), headers: { [OWNER_ASSERT_HEADER]: 'forged' } });
  assert.equal(await remoteForward.maybeForwardSessionRequest(
    otherReq, forwardRes(), new URL('http://hub.test/api/sessions/s-mirror/image-drafts'), 's-mirror', forwardDeps(otherFetch),
  ), true, 'the route is a forwarded one');
  assert.equal(headerOf(otherFetch.calls[0].headers, OWNER_ASSERT_HEADER), undefined, 'an unrelated forwarded route never carries it');

  // Failure path: an owner row whose body exceeds the signing cap is refused by the HUB —
  // never forwarded under a signature that would misdescribe its payload.
  const big = Readable.from([Buffer.alloc(70 * 1024, 0x61)]);
  big.method = 'POST'; big.url = '/api/programs/grants/g_1/approve'; big.headers = {}; big.ctmAuth = ownerSessionAuth();
  const bigFetch = captureFetch();
  assert.equal(await remoteForward.maybeForwardSessionRequest(
    big, forwardRes(), new URL('http://hub.test/api/programs/grants/g_1/approve'), EM, forwardDeps(bigFetch),
  ), true, 'the hub answers the refusal itself');
  assert.equal(bigFetch.calls.length, 0, 'an over-cap owner body is never forwarded');
});
test('the box admits branch (c) for any PROVEN pool member bound to this request\'s own grant + action', () => {
  const box = (method, path, assert, ctmAuth = provenPeer(OWNER_MACHINE)) => boxOwnerAuthOf(boxReq(method, path, { assert, ctmAuth }));
  // The accepted forwarded shapes: a signature-proven coordinator (this box / the pool coordinator)
  // with the matching binding, and the SAME for a proven NON-coordinator member hub: its
  // browser is the owner's.
  assert.deepEqual(box('GET', '/api/programs/grants/pending', 'pending'), { ok: true, client: `hub:${OWNER_MACHINE}`, approverHub: OWNER_MACHINE });
  assert.deepEqual(box('GET', '/api/programs/grants/g_1/card', 'card:g_1'), { ok: true, client: `hub:${OWNER_MACHINE}`, approverHub: OWNER_MACHINE });
  assert.deepEqual(box('POST', '/api/programs/grants/g_1/approve', 'approve:g_1'), { ok: true, client: `hub:${OWNER_MACHINE}`, approverHub: OWNER_MACHINE });
  // A signed non-coordinator member hub is now ADMITTED (the ruling — its browser is the owner).
  assert.deepEqual(box('POST', '/api/programs/grants/g_1/approve', 'approve:g_1', provenPeer('box-plain')),
    { ok: true, client: 'hub:box-plain', approverHub: 'box-plain' });
  // Refused: the UNSIGNED pool bearer, and a proven hub whose assertion names another grant or action.
  assert.equal(box('POST', '/api/programs/grants/g_1/approve', 'approve:g_1', POOL_PEER).code, 'owner_session_required', 'unsigned pool bearer');
  assert.equal(box('POST', '/api/programs/grants/g_1/approve', 'approve:g_2').code, 'owner_session_required', 'another grant');
  assert.equal(box('POST', '/api/programs/grants/g_1/approve', 'deny:g_1').code, 'owner_session_required', 'another action');
  // The header is worthless without the pool credential behind it.
  assert.equal(boxOwnerAuthOf({ method: 'GET', url: '/api/programs/grants/pending', headers: { [OWNER_ASSERT_HEADER]: 'pending' } }).ok, false, 'no credential');
  assert.equal(box('GET', '/api/programs/grants/pending', 'pending', { ...POOL_PEER, authenticated: false }).ok, false, 'unauthenticated');
  assert.equal(box('GET', '/api/programs/grants/pending', 'pending', { ...POOL_PEER, isLoopback: true }).ok, false, 'loopback');
  assert.equal(boxOwnerAuthOf({ headers: {}, ctmAuth: POOL_PEER }).ok, false, 'the pool peer WITHOUT the assertion');
  // (a) is GONE: fetch metadata — the old branch — admits nobody at all now.
  assert.equal(boxOwnerAuthOf({ method: 'GET', url: '/api/programs/grants/pending', headers: ownerBrowserHeaders() }).code, 'owner_session_required');
  // (b) the phone's device credential is its own caller, untouched; a non-pool peer is not.
  assert.equal(boxOwnerAuthOf({ headers: {}, ctmAuth: { authenticated: true, isLoopback: false, source: 'device-token' } }).client, 'device');
  assert.equal(boxOwnerAuthOf({ headers: {}, ctmAuth: { authenticated: true, isLoopback: false, source: 'sync-peer-token' } }).ok, false, 'a non-pool peer');
});

test("an approved grant's owner_click attestation carries owner_principal='owner' and approver_hub", async () => {
  // (c) HUB FORWARD — a PROVEN member hub. The gate names the proven signer as the approver hub, and
  //     that value lands in the record unchanged.
  const wc = world();
  const gc = await requestGrant(wc, EM);
  const hubAuth = boxOwnerAuthOf(boxReq('POST', `/api/programs/grants/${gc.id}/approve`, {
    assert: `approve:${gc.id}`, ctmAuth: provenPeer(OWNER_MACHINE),
  }));
  assert.deepEqual(hubAuth, { ok: true, client: `hub:${OWNER_MACHINE}`, approverHub: OWNER_MACHINE });
  await wc.grants.attestOwnerClick({ id: gc.id, ownerAuth: hubAuth });
  const hubAtt = JSON.parse(grantRow(wc.db, gc.id).attestation_json);
  assert.equal(hubAtt.kind, 'owner_click');
  assert.equal(hubAtt.client, `hub:${OWNER_MACHINE}`, 'the client label is kept');
  assert.equal(hubAtt.owner_principal, 'owner');
  assert.equal(hubAtt.approver_hub, OWNER_MACHINE);

  // (e) DESKTOP LOCAL — loopback + the cookie whose row was paired via THIS machine. The gate names the
  //     SELF instance id (lib/desktop-pairing.selfInstanceId), which this world sets to SELF_HUB.
  const SELF_HUB = 'box-self';
  desktopPairing.configure({ selfInstanceId: () => SELF_HUB });
  try {
    const we = world();
    const ge = await requestGrant(we, EM);
    const loopAuth = boxOwnerAuthOf({
      method: 'POST',
      url: `/api/programs/grants/${ge.id}/approve`,
      headers: { cookie: `ctm_owner_device=self-tok` },
      ctmAuth: { authenticated: true, isLoopback: true },
      ctmOwnerDevice: {
        credential: 'self-tok',
        row: { id: 'row_e', kind: 'desktop-browser', paired_via_instance_id: SELF_HUB, revoked_at: null, expires_at: Date.now() + 60_000 },
      },
    });
    assert.deepEqual(loopAuth, { ok: true, client: 'desktop:row_e', source: 'desktop-local', approverHub: SELF_HUB });
    await we.grants.attestOwnerClick({ id: ge.id, ownerAuth: loopAuth });
    const selfAtt = JSON.parse(grantRow(we.db, ge.id).attestation_json);
    assert.equal(selfAtt.owner_principal, 'owner');
    assert.equal(selfAtt.approver_hub, SELF_HUB);
  } finally {
    desktopPairing._resetForTests();
  }

  // A caller that names no approver (the legacy unit `{client:'test'}`) still records the principal, and
  // approver_hub is present and null — never a missing key.
  const wb = world();
  const gb = await requestGrant(wb, EM);
  await wb.grants.attestOwnerClick({ id: gb.id, ownerAuth: { client: 'test' } });
  const bareAtt = JSON.parse(grantRow(wb.db, gb.id).attestation_json);
  assert.equal(bareAtt.owner_principal, 'owner');
  assert.equal(bareAtt.approver_hub, null);
});

// --- owner routes the hub cannot assert: refused by the hub, never forwarded ---
//
// This is the SERVER half: when the hub's forwarder handles an owner-asserted route and cannot mint the
// assertion (its own ownerAuthOf refused the request), the HUB answers 403 owner_session_required,
// answeredBy 'hub', and never forwards. The unit proof is the injected fetchImpl call count (0) plus a
// response the hub wrote itself; the real-server proof lives in tests-integration.

test('an owner route the hub cannot assert is refused by the HUB (403 owner_session_required, answeredBy hub) — never forwarded, no fetch, no body read', async () => {
  const routes = [
    ['GET', `/api/programs/grants/pending?session=${EM}`],
    ['GET', `/api/programs/grants/g_1/card?session=${EM}`],
    ['POST', `/api/programs/grants/g_1/approve?session=${EM}`],
    ['POST', `/api/programs/grants/g_1/deny?session=${EM}`],
  ];
  // Every caller shape `ownerAuthOf` refuses: no credential at all, a loopback pool caller, an UNSIGNED
  // pool bearer, a loopback device token — and each of them ALSO carrying a forged inbound assertion
  // (The header is the hub's alone; an inbound copy is stripped and buys nothing).
  const callers = {
    'no credential': () => null,
    'loopback pool': () => ({ authenticated: true, isLoopback: true, source: 'machine-pool' }),
    'unsigned pool': () => ({ authenticated: true, isLoopback: false, source: 'machine-pool' }),
    'loopback device token': () => ({ authenticated: true, isLoopback: true, source: 'device-token' }),
  };
  for (const [method, path] of routes) {
    const target = new URL(`http://hub.test${path}`);
    for (const [name, auth] of Object.entries(callers)) {
      for (const forged of [false, true]) {
        const label = `${method} ${path} [${name}${forged ? ', forged assert' : ''}]`;
        const fetchImpl = captureFetch();
        const req = forwardReq(method, { url: path, headers: forged ? { [OWNER_ASSERT_HEADER]: 'pending' } : {}, ctmAuth: auth() });
        const res = forwardRes();
        assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, target, EM, forwardDeps(fetchImpl)), true, `${label}: the hub answers it locally`);
        assert.equal(fetchImpl.calls.length, 0, `${label}: an unprovable owner route is NEVER forwarded`);
        assert.equal(res.status, 403, `${label}: an authorization answer, not the old 503`);
        const body = JSON.parse(res.body);
        assert.equal(body.ok, false, label);
        assert.equal(body.code, 'owner_session_required', label);
        assert.equal(body.answeredBy, 'hub', label);
        assert.equal(body.machineName, 'Box A', `${label}: the refusal names the box`);
        assert.equal(req.headers[OWNER_ASSERT_HEADER], undefined, `${label}: the inbound forged assertion never rides along`);
        if (method !== 'GET' && method !== 'HEAD') {
          assert.equal(req.readableEnded, false, `${label}: the POST body was not read`);
        }
      }
    }
  }
});

test('an owner route the hub CAN assert (injected ownerAuthOf passing) is forwarded signed and asserted, exactly as before', async () => {
  const fetchImpl = captureFetch();
  const deps = forwardDeps(fetchImpl, { ownerAuthOf: () => ({ ok: true, client: 'owner-session' }) });
  const path = `/api/programs/grants/pending?session=${EM}`;
  const req = forwardReq('GET', { url: path, headers: { [OWNER_ASSERT_HEADER]: 'forged' } });
  const res = forwardRes();
  assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${path}`), EM, deps), true);
  assert.equal(fetchImpl.calls.length, 1, 'a proven owner request IS forwarded');
  assert.equal(fetchImpl.calls[0].target, BOX_URL + path, 'the session query picked the owning machine');
  assert.equal(headerOf(fetchImpl.calls[0].headers, OWNER_ASSERT_HEADER), 'pending', 'the hub minted its OWN binding');
  assert.equal(req.headers[OWNER_ASSERT_HEADER], undefined, 'the inbound copy was stripped first');
  assert.equal(res.status, 200, 'the upstream status is relayed — no local refusal was written');
  assert.equal(deps.signingDeps.length, 1, 'the forward is signed exactly as today');
});

// --- Hub-side priming ------------------------
//
// The HUB-SIDE PRIMING half of the owner-browser-on-a-member-hub story. The page's own hub (A) holds
// the desktop-browser row; its owner route is a MIRROR, so the request goes through
// `maybeForwardSessionRequest` rather than `_serveLocal`. Branch (e) of the box-side gate reads only the
// ATTACHED row (`req.ctmOwnerDevice`), so A must prime its own request BEFORE minting the assertion:
// `maybeForwardSessionRequest` awaits `deps.primeOwnerDeviceRow` (the lead's fix) for an owner route
// that carries a `ctm_owner_device` cookie. The real primer and the real cookie->row resolution are
// driven end to end in tests-integration/hub-browser-approve-two-instance.test.js; HERE the primer is a
// controlled double, which is the only way to pin the CALL (route predicate, cookie presence, order)
// and the two no-op paths without a store.
//
// Everything else about these forwards is unchanged: `x-ctm-owner-device` rides the signed dial anyway
// (the box's branch (d) path), and an EMPTY mint is still refused by the hub (tested above).

/** The cookie value the browser sends; also the covered `x-ctm-owner-device` the dial must carry. */
const HUB_COOKIE = 'hub-local-device-token-abc123';
/** A loopback request as the page's own hub sees it: the HttpOnly cookie, no other credential. */
function hubLoopbackReq(method, path, { cookie = HUB_COOKIE } = {}) {
  const req = forwardReq(method, {
    url: path,
    headers: cookie ? { cookie: `ctm_token=forged; ctm_owner_device=${encodeURIComponent(cookie)}` } : {},
  });
  req.ctmAuth = { authenticated: true, isLoopback: true, source: 'loopback' };
  return req;
}

test('a loopback cookie on a MIRROR owner route is primed through deps.primeOwnerDeviceRow, and the minted assertion rides the forward beside the device header', async () => {
  const fetchImpl = captureFetch();
  const primed = [];
  const path = `/api/programs/grants/pending?session=${EM}`;
  const deps = forwardDeps(fetchImpl, {
    // The injected primer stands in for lib/desktop-owner-priming.js: it ATTACHES a self row exactly as
    // the real one does (loopback + cookie -> row paired via this machine -> `req.ctmOwnerDevice`).
    primeOwnerDeviceRow: async (req, opts) => {
      primed.push({ url: req.url, method: req.method, ownerRoute: opts && opts.isOwnerAssertedRoute(req.method, '/api/programs/grants/pending') });
      req.ctmOwnerDevice = {
        row: { id: 'row_self', kind: 'desktop-browser', paired_via_instance_id: 'hub-self', revoked_at: null, expires_at: Date.now() + 60_000 },
        credential: HUB_COOKIE, source: 'desktop-local',
      };
      return true;
    },
    // The gate the mint asks: with the row attached, branch (e) passes — the real predicate's contract.
    ownerAuthOf: (req) => (req.ctmOwnerDevice && req.ctmOwnerDevice.row ? { ok: true, client: `desktop:${req.ctmOwnerDevice.row.id}` } : { ok: false }),
  });
  const req = hubLoopbackReq('GET', path);
  const res = forwardRes();
  assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${path}`), EM, deps), true, 'the mirror owner route is forwarded');

  // The primer ran exactly once, for an owner-asserted route, BEFORE the mint.
  assert.equal(primed.length, 1, 'primed once');
  assert.equal(primed[0].ownerRoute, true, 'the primer was told this is an owner-asserted route');
  assert.equal(primed[0].url, path);
  // The mint produced the hub's OWN binding (the route's own value), and the dial carries it.
  assert.equal(fetchImpl.calls.length, 1, 'forwarded once');
  assert.equal(headerOf(fetchImpl.calls[0].headers, OWNER_ASSERT_HEADER), 'pending', 'the hub minted its own assertion');
  assert.equal(headerOf(fetchImpl.calls[0].headers, 'x-ctm-owner-device'), HUB_COOKIE, 'the cookie rode as the covered device header');
  // The signer was told about the covered header, so the box proof implies coverage.
  assert.equal(deps.signingDeps.length, 1);
  assert.equal(deps.signingDeps[0].ownerDevice, HUB_COOKIE);
  assert.equal(req.headers[OWNER_ASSERT_HEADER], undefined, 'no inbound copy rides along');
});

test('a primer that attaches NOTHING forwards the device header alone, with no assertion — and a THROWING primer is caught and changes nothing', async () => {
  const path = `/api/programs/grants/pending?session=${EM}`;

  // (1) The primer is a no-op (a cookie whose row this hub does not hold): the request is still
  //     forwarded with the covered device header, minting nothing — the box's branch (d) then decides.
  for (const [name, primeOwnerDeviceRow] of [
    ['attaches nothing', async () => false],
    ['throws', async () => { throw new Error('primer boom'); }],
  ]) {
    const fetchImpl = captureFetch();
    const deps = forwardDeps(fetchImpl, { primeOwnerDeviceRow });
    const req = hubLoopbackReq('GET', path);
    const res = forwardRes();
    assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${path}`), EM, deps), true, `${name}: still forwarded`);
    assert.equal(fetchImpl.calls.length, 1, `${name}: one dial`);
    assert.equal(headerOf(fetchImpl.calls[0].headers, OWNER_ASSERT_HEADER), undefined, `${name}: no assertion was minted`);
    assert.equal(headerOf(fetchImpl.calls[0].headers, 'x-ctm-owner-device'), HUB_COOKIE, `${name}: the device header still rides`);
    assert.equal(deps.signingDeps[0].ownerDevice, HUB_COOKIE, `${name}: the signer covers it`);
  }

  // (2) The primer is NOT consulted on a NON-owner forwarded route, even with a cookie present — the
  //     mint/prime path is the three owner rows' alone.
  const otherFetch = captureFetch();
  let otherPrimed = 0;
  const otherDeps = forwardDeps(otherFetch, { primeOwnerDeviceRow: async () => { otherPrimed += 1; return true; } });
  const otherPath = '/api/sessions/s-mirror/image-drafts';
  const otherReq = hubLoopbackReq('GET', otherPath);
  const otherRes = forwardRes();
  assert.equal(await remoteForward.maybeForwardSessionRequest(otherReq, otherRes, new URL(`http://hub.test${otherPath}`), EM, otherDeps), true, 'the unrelated forwarded route is still forwarded');
  assert.equal(otherPrimed, 0, 'a route outside OWNER_ASSERTED_ROUTES never primes');
  assert.equal(headerOf(otherFetch.calls[0].headers, OWNER_ASSERT_HEADER), undefined, 'and never asserts');

  // (3) An owner route with NO cookie never primes either (there is no credential to resolve).
  const noCookieFetch = captureFetch();
  let noCookiePrimed = 0;
  const noCookieDeps = forwardDeps(noCookieFetch, { primeOwnerDeviceRow: async () => { noCookiePrimed += 1; return true; } });
  const noCookieReq = hubLoopbackReq('GET', path, { cookie: '' });
  const noCookieRes = forwardRes();
  assert.equal(await remoteForward.maybeForwardSessionRequest(noCookieReq, noCookieRes, new URL(`http://hub.test${path}`), EM, noCookieDeps), true, 'the hub answers it locally (no owner proof)');
  assert.equal(noCookiePrimed, 0, 'nothing to prime without a cookie');
  assert.equal(noCookieFetch.calls.length, 0, 'an owner route with no credential is never forwarded');
  assert.equal(noCookieRes.status, 403);
  assert.equal(JSON.parse(noCookieRes.body).code, 'owner_session_required');
});

// --- Part C negative-test scaffolding ----------------
//
// Negative tests against TODAY's refusals, written so they stay green whatever owner-proof design is
// chosen later: each drives the REAL forwarder or the REAL box predicate with a credential an attacker
// can actually produce locally, and asserts only the refusal (403 + the owner code) and the absence of
// a forward. They pin BEHAVIOUR, not wording.
//
// The shapes already covered elsewhere (cited, not duplicated):
//   * no proof at all on pending — above (`tests/grant-card.01.test.js:584`, loopback curl /
//     runtime bearer / forged fetch metadata / cross-site / the shared ctm_token cookie);
//   * no proof at all on card + approve/deny — `tests/grant-card.02.test.js` (six refusal
//     shapes, each asserted against BOTH the card read and the decision);
//   * an UNSIGNED pool caller carrying `x-ctm-owner-assert` — above (`:956`) and the bare
//     no-credential header case (`:961`);
//   * injected text: an assistant row or a programmatic submission never attests — above.

test('loopback with a forged ctm_token cookie, a forged device bearer AND a forged x-ctm-owner-device header is refused by the HUB on every owner route — answeredBy hub, nothing forwarded', async () => {
  const forged = {
    cookie: `ctm_token=${'f'.repeat(32)}`,
    authorization: `Bearer ctm_device_token_${'a'.repeat(32)}`,
    'x-ctm-owner-device': 'b'.repeat(32),
  };
  for (const [method, path] of [
    ['GET', `/api/programs/grants/pending?session=${EM}`],
    ['GET', `/api/programs/grants/g_1/card?session=${EM}`],
    ['POST', `/api/programs/grants/g_1/approve?session=${EM}`],
  ]) {
    const label = `${method} ${path}`;
    const fetchImpl = captureFetch();
    // The caller runs ON THIS HOST (loopback) — the strongest position a local attacker has — and
    // presents every credential-shaped forgery at once.
    const req = forwardReq(method, {
      url: path, headers: { ...forged, ...ownerBrowserHeaders() },
      ctmAuth: { authenticated: true, isLoopback: true, source: 'machine-pool' },
    });
    const res = forwardRes();
    assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${path}`), EM, forwardDeps(fetchImpl)), true, label);
    assert.equal(fetchImpl.calls.length, 0, `${label}: an unprovable owner route is never forwarded`);
    assert.equal(res.status, 403, label);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, false, label);
    assert.equal(body.code, 'owner_session_required', label);
    assert.equal(body.answeredBy, 'hub', `${label}: the HUB answered, not the box`);
    assert.equal(req.headers[OWNER_ASSERT_HEADER], undefined, `${label}: no forged inbound copy rides along`);
  }
});

test('the box ignores x-ctm-owner-device entirely — a machine-pool caller that adds it is still refused', () => {
  const device = 'c'.repeat(32);
  // The header alone, with no assertion and no proof behind it.
  assert.equal(boxOwnerAuthOf(boxReq('GET', '/api/programs/grants/pending', { headers: { 'x-ctm-owner-device': device } })).ok, false, 'an unknown device header is not a credential');
  // ...and it buys nothing beside a correct-looking assertion on an unproven pool caller.
  const withAssert = boxReq('POST', '/api/programs/grants/g_1/approve', { assert: 'approve:g_1', headers: { 'x-ctm-owner-device': device } });
  assert.equal(boxOwnerAuthOf(withAssert).code, 'owner_session_required', 'an unsigned pool caller stays refused');
  // The SAME header neither helps nor hurts the one accepted forwarded shape: the assertion binds it.
  assert.equal(boxOwnerAuthOf(boxReq('GET', '/api/programs/grants/pending', {
    assert: 'pending', ctmAuth: provenPeer(OWNER_MACHINE), headers: { 'x-ctm-owner-device': device },
  })).ok, true, 'the proven coordinator is admitted on its assertion alone');
});

// --- owner-gate refusal text and the quiet background poll ---

const gft = require('../public/js/core/grant-failure-text');
const EM_SESSION = Object.freeze({ id: EM, program: { id: 'p', slug: 'prog', role: 'em' } });
/** A pending-grant payload the card poll renders (the shape the pending route returns). */
function pendingGrant(id) {
  return { id, action: 'git_push', target: GIT_TARGET, quote: 'push it', expires_at: '2027-01-01T00:00:00.000Z', lane_slug: 'lane' };
}

test('no owner-gate code ever appears in the text, and every code maps to the one hint', () => {
  for (const code of gft.GRANT_OWNER_GATE_CODES) {
    for (const kind of ['pending', 'card', 'approve', 'deny']) {
      const text = gft.grantFailureText(kind, { status: 403, body: { code } });
      assert.doesNotMatch(text, /owner_/, `${kind}/${code} prints no owner_ code`);
      assert.ok(text.indexOf(code) < 0, `${kind}/${code} prints no raw code`);
      const expected = (kind === 'approve' || kind === 'deny')
        ? gft.GRANT_FAILURE_WHAT[kind] + ' — ' + gft.GRANT_OWNER_SESSION_HINT
        : gft.GRANT_OWNER_SESSION_HINT;
      assert.equal(text, expected, `${kind}/${code}`);
    }
  }
  // The set is exactly the four owner-gate codes, and the predicate keys on it (so a code added to the
  // set without a mapping is caught here; the reverse — a code left OUT — still renders raw).
  assert.deepEqual([...gft.GRANT_OWNER_GATE_CODES],
    ['owner_session_required', 'owner_auth_required', 'owner_scope_required', 'owner_action_denied']);
  assert.equal(gft.isOwnerGateRefusal({ code: 'owner_auth_required' }), true);
  assert.equal(gft.isOwnerGateRefusal({ code: 'machine_link_down' }), false);
  assert.equal(gft.isOwnerGateRefusal(null), false);
  assert.equal(gft.isOwnerGateRefusal({}), false);
});

test('every failure class of the BACKGROUND poll paints NOTHING, on the desktop and the phone notice alike', async () => {
  const cases = [
    ['403 owner_auth_required', () => fakeResponse({ ok: false, status: 403, body: { code: 'owner_auth_required' } })],
    ['403 owner_session_required', () => fakeResponse({ ok: false, status: 403, body: { code: 'owner_session_required' } })],
    ['503 machine_link_down', () => fakeResponse({ ok: false, status: 503, body: { code: 'machine_link_down', machineName: 'Box A' } })],
    ['502 machine_unreachable', () => fakeResponse({ ok: false, status: 502, body: { code: 'machine_unreachable', machineName: 'Box A' } })],
    ['500 with no code', () => fakeResponse({ ok: false, status: 500, body: {} })],
    ['a rejected fetch', () => { throw new Error('network down'); }],
  ];
  for (const [name, make] of cases) {
    for (const errorNotice of [false, true]) {
      const which = errorNotice ? 'phone notice' : 'desktop';
      let t = 1_000_000;
      const controller = cardModule.createGrantCardsController({ fetchImpl: async () => make(), now: () => t, errorNotice });
      const container = { innerHTML: '', hidden: true };
      const result = await controller.sync(EM_SESSION, container);
      assert.equal(result.ok, false, `${name} (${which})`);
      assert.equal(container.innerHTML, '', `${name} (${which}): no bar, no notice, no Dismiss, no text`);
      assert.equal(container.hidden, true, `${name} (${which}): nothing is shown`);
      t += 1; // keep the closure honest; the assertion above is what matters
      void t;
    }
  }
});

test('cards painted by an earlier 200 survive a later failed poll untouched', async () => {
  let t = 1_000_000;
  const responses = [
    fakeResponse({ ok: true, status: 200, body: { grants: [pendingGrant('g_9')] } }),
    fakeResponse({ ok: false, status: 503, body: { code: 'machine_link_down', machineName: 'Box A' } }),
  ];
  const controller = cardModule.createGrantCardsController({ fetchImpl: async () => responses.shift(), now: () => t });
  const container = { innerHTML: '', hidden: true };
  const first = await controller.sync(EM_SESSION, container);
  assert.equal(first.ok, true);
  assert.match(container.innerHTML, /data-grant-decision/, 'a 200 paints the card and its buttons');
  assert.equal(container.hidden, false);
  const painted = container.innerHTML;
  t += 60_000;
  const failed = await controller.sync(EM_SESSION, container);
  assert.equal(failed.ok, false);
  assert.equal(container.innerHTML, painted, 'the failed poll leaves the painted cards exactly as they were');
  assert.equal(container.hidden, false, 'the painted card is still visible');
});

test('after a failed poll the next attempt waits 60 s; a 200 returns the rate to 10 s', async () => {
  let t = 1_000_000;
  const seen = [];
  const responses = [
    fakeResponse({ ok: false, status: 503, body: { code: 'machine_link_down' } }),
    fakeResponse({ ok: true, status: 200, body: { grants: [] } }),
  ];
  const controller = cardModule.createGrantCardsController({ fetchImpl: async (url) => { seen.push(url); return responses.shift(); }, now: () => t });
  const container = { innerHTML: '', hidden: true };

  await controller.sync(EM_SESSION, container);
  assert.equal(seen.length, 1, 'the first read goes out at once');
  t += 10_000;
  assert.equal((await controller.sync(EM_SESSION, container)).reason, 'throttled', 'a failed poll does not re-poll at 10 s');
  t += 49_000;
  assert.equal((await controller.sync(EM_SESSION, container)).reason, 'throttled', 'still inside the 60 s backoff');
  assert.equal(seen.length, 1);
  t += 1_000;
  assert.equal((await controller.sync(EM_SESSION, container)).ok, true, 'the 60 s backoff elapsed — the read goes out again');
  assert.equal(seen.length, 2);

  t += 9_000;
  assert.equal((await controller.sync(EM_SESSION, container)).reason, 'throttled', '9 s is inside the normal 10 s window');
  responses.push(fakeResponse({ ok: true, status: 200, body: { grants: [] } }));
  t += 1_000;
  assert.equal((await controller.sync(EM_SESSION, container)).ok, true, 'a 200 resumed the normal 10 s rate');
  assert.equal(seen.length, 3);
});
