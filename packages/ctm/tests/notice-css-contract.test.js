'use strict';

// @test-inputs: ../public/css/app.css ../public/m/session-chrome.css ../public/js/core/grant-card.js ../public/js/core/grant-failure-text.js ../public/js/core/grant-card-hub-asks.js

// The notice-CSS contract.
//
// The bug this closes: the pending-grants failure line shipped with a bare class (`grant-card-error`)
// and NO stylesheet rule anywhere, so it drew as raw text over the terminal pane. The mechanism that
// would have caught it is a test that fails when a notice class has no CSS rule — this file. It:
//   1. walks public/css/app.css for every class selector token and asserts each NOTICE_CLASSES name
//      has one;
//   2. proves the walker itself fails when a token is missing, via a temp stylesheet;
//   3. asserts public/css/app.css exists, so a rename fails loudly rather than silently passing.
//
// This adds the PHONE half of the same contract: the phone never loads public/css/app.css, so the
// same bare-class failure line would draw as raw full-width text over the terminal pane there too.
// public/m/session-chrome.css is the
// phone's notice foundation, so the SAME walker runs over it and the phone rule for
// `.grant-card-error` is pinned with the desktop's wrapping/theme expectations.
//
// Scope: this contract covers the notice classes these producers emit. A notice class owned by a
// different surface is deliberately NOT listed here — adding it would force a duplicate rule into
// app.css and collide with that surface's block.
//
// Tier: unit. No port, no process, no browser.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The notice classes this lane's client produces. Add a name here when a producer emits a new notice
// class, and the gate below forces a matching rule in app.css. `grant-card-error` is emitted by
// public/js/core/grant-card.js:365-367 (`_errorBannerHtml`).
const NOTICE_CLASSES = Object.freeze(['grant-card-error']);
const CSS_PATH = path.join(__dirname, '..', 'public', 'css', 'app.css');
// The phone's notice foundation — the stylesheet the phone (and only the phone) loads.
const PHONE_CSS_PATH = path.join(__dirname, '..', 'public', 'm', 'session-chrome.css');

// --- the walker -----------------------------------------------------------------------------------

// Every class selector token in a stylesheet text, as a Set of bare names (no leading dot). Comments
// are stripped first so a comment that merely mentions a class can never satisfy the gate. A token
// starts with a letter / `-` / `_` after the dot, so decimals (`13px/1.45`) are not class names.
function classTokensFromCss(cssText) {
  const withoutComments = String(cssText).replace(/\/\*[\s\S]*?\*\//g, ' ');
  const names = new Set();
  const re = /\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g;
  let match;
  while ((match = re.exec(withoutComments))) names.add(match[1]);
  return names;
}

// The names from `classNames` that have NO matching class selector in `cssText`. Empty == every notice
// class is styled. This is the gate's whole job.
function missingNoticeSelectors(cssText, classNames) {
  const present = classTokensFromCss(cssText);
  return classNames.filter((name) => !present.has(name));
}

test('the walker reads class tokens out of a stylesheet', () => {
  const tokens = classTokensFromCss('#a .foo { color: red; } .bar-baz > .baz { padding: 13px/1.45; }');
  assert.ok(tokens.has('foo'));
  assert.ok(tokens.has('bar-baz'));
  assert.ok(tokens.has('baz'));
  assert.ok(!tokens.has('45'), 'a decimal fraction is not a class token');
  // a class named only in a comment does not count
  assert.ok(!classTokensFromCss('/* .ghost {} */ .real {}').has('ghost'));
});

// The stylesheet path is a fact, not an assumption — a rename fails loudly here.
test('public/css/app.css exists', () => {
  assert.ok(fs.existsSync(CSS_PATH), `expected the notice stylesheet at ${CSS_PATH}`);
});

// Every notice class in the contract has a rule. The failure message names the missing class.
test('every notice class is defined in public/css/app.css', () => {
  assert.ok(NOTICE_CLASSES.length > 0, 'the contract has a class set to check');
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const missing = missingNoticeSelectors(css, NOTICE_CLASSES);
  assert.deepEqual(missing, [], `notice class(es) with no CSS rule in app.css: ${missing.join(', ')}`);
});

// Pin the exact selector the pending-grants failure line relies on, and its two
// load-bearing declarations — wrapping long "Machine <box> is unreachable" text and a themed colour.
test('the grant-card-error rule wraps long text and is themed by a var()', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.match(css, /#program-grant-cards\s+\.grant-card-error\s*\{/,
    'the rule is scoped to the notice container, not the bare class');
  const rule = css.slice(css.indexOf('#program-grant-cards .grant-card-error'));
  const block = rule.slice(rule.indexOf('{') + 1, rule.indexOf('}'));
  assert.match(block, /overflow-wrap:\s*anywhere/, 'long machine names wrap instead of overflowing');
  assert.match(block, /var\(--/, 'the colour is themed by a custom property, not a literal');
});

// (meta): the gate behaves under abuse — pointed at a temp stylesheet missing the token, it
// names that exact token. This is what proves the gate can actually fail.
test('(meta): the walker names a notice token missing from a stylesheet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-css-contract-'));
  try {
    // A temp stylesheet that defines an UNRELATED class only — the notice class is absent.
    const tempPath = path.join(dir, 'app.css');
    fs.writeFileSync(tempPath, '.some-other-class { padding: 1px; }\n');
    assert.deepEqual(missingNoticeSelectors(fs.readFileSync(tempPath, 'utf8'), NOTICE_CLASSES),
      ['grant-card-error'], 'the walker names the exact missing token');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ...and the passing direction, in memory.
  assert.deepEqual(missingNoticeSelectors('#program-grant-cards .grant-card-error { padding: 1px; }', NOTICE_CLASSES),
    [], 'a stylesheet that defines the class reports nothing missing');
});

// --- The phone half of the contract (public/m/session-chrome.css) ----------------------------------

// (phone): the phone foundation stylesheet is a fact — a rename fails loudly here.
test('(phone): public/m/session-chrome.css exists', () => {
  assert.ok(fs.existsSync(PHONE_CSS_PATH), `expected the phone notice foundation at ${PHONE_CSS_PATH}`);
});

// (phone): the phone never loads app.css, so its own foundation must define the notice class.
test('(phone): every notice class is defined in public/m/session-chrome.css', () => {
  const css = fs.readFileSync(PHONE_CSS_PATH, 'utf8');
  const missing = missingNoticeSelectors(css, NOTICE_CLASSES);
  assert.deepEqual(missing, [], `notice class(es) with no CSS rule in session-chrome.css: ${missing.join(', ')}`);
});

// (phone): pin the phone rule for the pending-grants failure line — scoped to the notice
// container, wrapping long text and themed by a var() — the same two declarations the desktop rule
// carries. The tone/padding/grid come from `.phone-notice--banner`/`--<tone>`, so this rule does not
// re-declare a box.
test('(phone): the grant-card-error rule wraps long text and is themed by a var()', () => {
  const css = fs.readFileSync(PHONE_CSS_PATH, 'utf8');
  const match = css.match(/#detail-view\s+#program-grant-cards\s+\.grant-card-error\s*\{([^}]*)\}/);
  assert.ok(match, 'the phone rule is scoped to the notice container under #detail-view');
  const block = match[1];
  assert.match(block, /overflow-wrap:\s*anywhere/, 'long machine names wrap instead of overflowing');
  assert.match(block, /var\(--/, 'the colour is themed by a custom property, not a literal');
});

// --- The pending poll is silent ---
// grant-card.js is a browser-classic split entry: run the captured (assembled) program in a vm realm.
const Module = require('node:module');
const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');
const cardRealm = { module: { exports: {} }, console };
cardRealm.require = Module.createRequire(CARD_FILE);
let cardModule = cardRealm.module.exports;
test.before(async () => {
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card.js'), cardRealm);
  cardModule = cardRealm.module.exports;
});

function fakeResponse({ ok = true, status = 200, body = {} } = {}) {
  return { ok, status, json: async () => body };
}

function fakeContainer() {
  return { innerHTML: 'stale', hidden: false };
}

// The same fixtures tests/grant-card.test.js uses for a box row's grant (kept identical on purpose).
const GIT_TARGET = Object.freeze({ remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) });
const ROW_EM = 'abcdef01-0000-4000-8000-000000000001';
const ROW_GRANT = Object.freeze({
  id: 'g_0000000000000001', action: 'git_push', target: GIT_TARGET, quote: 'push it',
  created_at: '2026-11-16T04:48:10.439Z', expires_at: '2026-11-17T04:48:10.439Z',
});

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

// The PHONE failure line. The phone never
// loads public/css/app.css, so the desktop rule above never reached it — it drew as raw
// full-width text over the terminal pane. The phone paints it on the phone-notice foundation with a Dismiss action and
// a severity tone — 'warn' for a status-0 (unreachable, transient) read, 'danger' for an HTTP refusal.
//
// SUPERSEDED for the PENDING POLL: that poll is a background read the owner did not ask for, so a
// failure paints
// NOTHING — no notice, no Dismiss, no text — on the phone and on the desktop alike. The class and its
// two rules above stay: they still dress the failure line of the owner's own click (the card/decision
// path), which the noise filter maps out but keeps. The four behaviour tests below now assert
// the silence, and that a good read is unaffected.

// A DOM double for the phone container: it records the delegated listeners, exactly how
// mountPhoneGrantCards' container behaves in the page. _listeners stays at 0 while the poll is silent.
function fakeNoticeContainer() {
  const listeners = [];
  return {
    innerHTML: '', hidden: true,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    _listeners: listeners,
  };
}

function phoneController(fetchImpl) {
  return cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => 1000, errorNotice: true });
}

test('a phone status-0 pending failure paints NOTHING — no notice, no Dismiss, hidden stays true', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 0, body: {} })]);
  const container = fakeNoticeContainer();
  const row = { id: ROW_EM, pendingGrants: [ROW_GRANT], machineName: 'box-alpha' };

  const result = await phoneController(fetchImpl).sync(row, container);

  assert.equal(result.polled, true);
  assert.equal(result.ok, false);
  assert.equal(container.innerHTML, '', 'nothing is painted at all — not even the phone-notice banner');
  assert.equal(container.hidden, true, 'the container stays hidden');
  assert.equal(container._listeners.length, 0, 'no Dismiss listener is even bound');
});

test('a phone HTTP refusal paints nothing on the pending poll either', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 403, body: { code: 'owner_auth_required' } })]);
  const container = fakeNoticeContainer();

  const result = await phoneController(fetchImpl).sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'owner_auth_required', 'the reason is still reported to the caller');
  assert.equal(container.innerHTML, '', 'no phone-notice--danger, no text');
  assert.equal(container.hidden, true);
});

test('repeated phone failures never paint, and a good read still renders the list', async () => {
  let clock = 1000;
  const fetchImpl = fakeFetch([
    fakeResponse({ ok: false, status: 0, body: {} }),                                  // #1 box-alpha, unreachable
    fakeResponse({ ok: false, status: 503, body: { code: 'machine_unreachable', error: 'Machine ctm-box-beta is unreachable', machineName: 'ctm-box-beta' } }), // #2 a DIFFERENT text
    fakeResponse({ body: { ok: true, grants: [ROW_GRANT] } }),                         // #3 a good read
    fakeResponse({ body: { ok: true, grants: [] } }),                                  // #4 an empty list
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => clock, errorNotice: true });
  const container = fakeNoticeContainer();
  const row = { id: ROW_EM, pendingGrants: [ROW_GRANT], machineName: 'box-alpha' };

  await controller.sync(row, container);
  assert.equal(container.innerHTML, '', 'failure #1: silent');
  assert.equal(container._listeners.length, 0);

  clock += 60_000;
  await controller.sync(row, container);
  assert.equal(container.innerHTML, '', 'failure #2 (a different text): still silent — there is nothing to dismiss');
  assert.equal(container._listeners.length, 0, 'the old dismissal machinery is never engaged');

  clock += 60_000;
  const recovered = await controller.sync(row, container);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.count, 1);
  assert.match(container.innerHTML, /data-grant-card/, 'a good read paints the real list');
  assert.equal(container.hidden, false);

  clock += 10_000;
  await controller.sync(row, container);
  assert.equal(container.innerHTML, '', 'an empty list clears the container — never a failure line');
  assert.equal(container.hidden, true);
});

test('the desktop pending poll paints nothing — not even its own bare-class line', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 503, body: { code: 'machine_unreachable', error: 'Machine box-bravo is unreachable', machineName: 'box-bravo' } })]);
  const container = fakeContainer();

  const result = await cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0 }).sync({ id: ROW_EM, pendingGrants: [ROW_GRANT] }, container);

  assert.equal(result.ok, false);
  assert.equal(container.innerHTML, 'stale', 'the sentinel the double started with is untouched — no bare-class line');
  assert.equal(container.hidden, false, 'and the container is not hidden either');
  assert.ok(!container.innerHTML.includes('grant-card-error'), 'no .grant-card-error line');
  assert.ok(!container.innerHTML.includes('phone-notice'), 'no phone-notice line on the desktop either');
});
