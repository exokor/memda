'use strict';

// @test-inputs: ../public/js/core/grant-card.js ../public/js/core/grant-failure-text.js ../public/js/core/grant-card-hub-asks.js ../public/js/core/owner-ask-grant-card.js

// The two
// pending-grant pollers in public/js/core/grant-card.js back off on failure and follow the EM machine's
// link tier: no request while 'down', and an immediate read on the tier store's change hook,
// A tier-less page keeps the fixed interval and the counter's 30 s.
//
// SUPERSEDED by the current rule:
// a failed read is SILENT — nothing is painted, whatever the polling shape — and the next attempt is a
// FLAT 60 s after any failure (the card) / 30 s doubled to 60 s (the counter). The old
// "one banner per outage" and the tiered 10→20→40→60 s progression are gone, so the tests
// below assert silence and the flat wait instead.
//
// That rule is narrowed for ONE case: a
// 401/403 pending read while the row says a grant waits draws the strip's one refused line.
//
// Tier: unit. The pollers own no timers (the caller owns the tick), so the fake timer here is the
// injected `now` clock; the desktop wiring case loads the real file into a vm realm with a hand-written
// window/document double. No port, no process, no browser.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Module = require('node:module');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
// public/js/core/grant-card.js is a browser-classic V3 served program (docs/contributing/split-files.md):
// the served URL is the only executable form, so a node consumer runs the CAPTURED program in a vm realm
// whose `module` object receives the file's own `module.exports` and whose `require` resolves its sibling
// scripts (grant-failure-text.js, grant-card-hub-asks.js). The old `require('../public/js/core/grant-card')`
// now reads the 2-line split descriptor and yields {}.
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');
let cardModule;
// The vm realm the served program runs in: the strip reads `renderRefusedLine`/`refusedLineKey` off
// `globalThis` at CALL time, so a test that injects them must set them on THIS object.
let cardRealm;
test.before(async () => {
  const program = await captureFrontendProgram('js/core/grant-card.js');
  cardRealm = { module: { exports: {} }, console };
  cardRealm.require = Module.createRequire(CARD_FILE);
  // The page's load order: the failure copy, the hub-ask script, the util helpers, then grant-card.js. Each is a classic
  // <script>, so every top-level `function` is a realm global and the call-time `globalThis` lookups in
  // `_gft`/`_hubAsks`/`_ghaDep` (grant-card-hub-asks.js) find their siblings without a `require` cycle.
  runFrontendProgram(await captureFrontendProgram('js/core/grant-failure-text.js'), cardRealm);
  // grant-card-util.js (the pure summary/expiry/group helpers) loads just before grant-card.js.
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card-util.js'), cardRealm);
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card-hub-asks.js'), cardRealm);
  runFrontendProgram(program, cardRealm);
  cardModule = cardRealm.module.exports;
});
const EM_ID = 'abcdef01-0000-4000-8000-0000000000e6';
const EM_ROW = Object.freeze({ id: EM_ID, program: { id: 'p', slug: 'prog', role: 'em' }, machineName: 'box-b', linkMachine: 'ctm-box-a-3456' });
const T0 = 1_700_000_000_000;

function response({ ok = true, status = 200, body = {} } = {}) {
  return { ok, status, json: async () => body };
}

const DOWN_503 = () => response({
  ok: false, status: 503,
  body: { code: 'machine_unreachable', error: 'Machine box-b is unreachable', machineName: 'box-b' },
});
// The owner-gate refusal the strip must surface.
const AUTH_403 = () => response({ ok: false, status: 403, body: { ok: false, code: 'owner_session_required', error: 'owner session required' } });
const EMPTY_OK = () => response({ body: { ok: true, grants: [] } });

/** A fetch whose answer is chosen per call by `answer(n)` (n = 1-based call index); throws when it returns an Error. */
function scriptedFetch(answer) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const out = answer(calls.length);
    if (out instanceof Error) throw out;
    return out;
  };
  impl.calls = calls;
  return impl;
}

function container() {
  return { innerHTML: 'stale', hidden: false };
}

/** A tier store double: `set(word|null)` changes what `tierOf` answers (the relay-link-state shape). */
function tierStore(initial) {
  let word = initial;
  return {
    set: (next) => { word = next; },
    tierOf: () => (word ? { tier: word, srttMs: 120, rtoMs: 900, cause: '' } : null),
  };
}

/** Drive `sync` once per caller tick (3 s, the desktop sweep) from `fromMs` to `toMs`; returns the polled instants. */
async function tickController(controller, clock, box, fromMs, toMs, stepMs = 1000) {
  const polledAt = [];
  for (let t = fromMs; t <= toMs; t += stepMs) {
    clock.t = T0 + t;
    const r = await controller.sync(EM_ROW, box);
    if (r.polled) polledAt.push(t);
  }
  return polledAt;
}

// --- the pure rule ----------------------------------------------------------------------------------

test('grantPollIntervalFor doubles per failure and caps at 60 s', () => {
  const f = cardModule.grantPollIntervalFor;
  assert.equal(cardModule.GRANT_POLL_BACKOFF_MAX_MS, 60_000);
  assert.deepEqual([0, 1, 2, 3, 4, 9].map((n) => f(10_000, n, 60_000)), [10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  assert.deepEqual([0, 1, 2, 5].map((n) => f(30_000, n, 60_000)), [30_000, 60_000, 60_000, 60_000]);
  assert.equal(f(10_000, 1_000_000, 60_000), 60_000, 'a huge failure count still lands on the cap');
  assert.equal(f(0, 3, 60_000), 0, 'a zero base stays zero');
});

// --- Backoff -----------------------------------------------------------------------------------

test('the card poll waits a flat 60 s after a failure and the first success resets it to 10 s', async () => {
  let failing = true;
  const fetchImpl = scriptedFetch(() => (failing ? DOWN_503() : EMPTY_OK()));
  const clock = { t: T0 };
  const store = tierStore('fair');
  const controller = cardModule.createGrantCardsController({ fetchImpl, now: () => clock.t, tierOf: store.tierOf });
  const box = container();

  // Failure 1 at 0, then a flat 60 s gap after every failure (no 10→20→40 progression).
  const polled = await tickController(controller, clock, box, 0, 180_000);
  assert.deepEqual(polled, [0, 60_000, 120_000, 180_000], 'flat 60 s after a failure');
  const gaps = polled.slice(1).map((t, i) => t - polled[i]);
  assert.ok(gaps.every((g) => g === 60_000), 'never sooner than 60 s, never later');
  assert.equal(box.innerHTML, 'stale', 'nothing was painted over the failed reads');

  // First success (the 240 s read) resets: the read after it is 10 s out again.
  failing = false;
  const after = await tickController(controller, clock, box, 181_000, 260_000);
  assert.deepEqual(after.slice(0, 3), [240_000, 250_000, 260_000], 'success resets the wait to 10 s');
});

test('the row counter backs off 30→60 s on a tiered box and resets on success', async () => {
  let failing = true;
  const fetchImpl = scriptedFetch(() => (failing ? DOWN_503() : EMPTY_OK()));
  const clock = { t: T0 };
  const store = tierStore('poor');
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => clock.t, tierOf: store.tierOf });
  const rows = [EM_ROW];
  const polledAt = [];
  const sweepTo = async (from, to) => {
    for (let t = from; t <= to; t += 1000) {
      clock.t = T0 + t;
      const before = fetchImpl.calls.length;
      await counter.sweep(rows);
      if (fetchImpl.calls.length > before) polledAt.push(t);
    }
  };
  await sweepTo(0, 200_000);
  assert.deepEqual(polledAt, [0, 60_000, 120_000, 180_000], 'counter: one read, then 60 s (30 s doubled, capped)');
  failing = false;
  await sweepTo(201_000, 300_000);
  assert.deepEqual(polledAt.slice(4), [240_000, 270_000, 300_000], 'success resets the counter to 30 s');
});

// --- Tier 'down' pauses; the change hook resumes at once ----------------------------------------

test('with tier down the card sends nothing; a change to fair or good reads within 1 s', async () => {
  for (const recovered of ['fair', 'good']) {
    const fetchImpl = scriptedFetch(() => EMPTY_OK());
    const clock = { t: T0 };
    const store = tierStore('down');
    const controller = cardModule.createGrantCardsController({ fetchImpl, now: () => clock.t, tierOf: store.tierOf });
    const box = container();

    const polled = await tickController(controller, clock, box, 0, 300_000, 3000);
    assert.deepEqual(polled, [], `${recovered}: five minutes of ticks while down send no request`);
    assert.equal(fetchImpl.calls.length, 0);
    // Spread the realm-owned result into this realm (a vm-context object has the context's prototypes,
    // so deepStrictEqual would reject it as "same structure but not reference-equal").
    assert.deepEqual({ ...await controller.sync(EM_ROW, box) }, { polled: false, reason: 'link_down' });

    // A change hook that fires while the tier is still down sends nothing either.
    assert.equal(await controller.tierChanged(), null);
    assert.equal(fetchImpl.calls.length, 0);

    // The hook fires on the change: the read happens on the SAME fake instant (0 ms <= 1 s), not on the next tick.
    const changedAt = clock.t;
    store.set(recovered);
    const r = await controller.tierChanged();
    assert.equal(fetchImpl.calls.length, 1, `${recovered}: the tier change reads at once`);
    assert.equal(clock.t - changedAt, 0);
    assert.equal(r.polled, true);
    assert.equal(r.ok, true);

    // Not paused any more: the hook is a no-op and the normal 10 s throttle is back.
    assert.equal(await controller.tierChanged(), null);
    clock.t += 5000;
    assert.equal((await controller.sync(EM_ROW, box)).reason, 'throttled');
  }
});

test('the counter skips a down machine and re-sweeps on the change hook', async () => {
  const fetchImpl = scriptedFetch(() => EMPTY_OK());
  const clock = { t: T0 };
  const store = tierStore('down');
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => clock.t, tierOf: store.tierOf });
  for (let t = 0; t <= 300_000; t += 3000) { clock.t = T0 + t; await counter.sweep([EM_ROW]); }
  assert.equal(fetchImpl.calls.length, 0, 'no request while the machine is down');
  assert.equal(await counter.tierChanged(), false, 'still down: nothing to do');
  store.set('good');
  assert.equal(await counter.tierChanged(), true);
  assert.equal(fetchImpl.calls.length, 1, 'the recovery read happens on the hook, not 30 s later');
  assert.equal(await counter.tierChanged(), false, 'nothing paused any more');
});

test('the desktop binding subscribes to the tier store and both pollers read on its change event', async () => {
  const listeners = [];
  let tier = 'down';
  const fetchCalls = [];
  const box = { innerHTML: '', hidden: true };
  const row = { id: EM_ID, meta: { machine: 'ctm-box-a-3456', machineName: 'box-b', program: { id: 'p', slug: 'prog', role: 'em' } } };
  const window = {
    _ctmState: { token: 't', activeTab: EM_ID, sessions: new Map([[EM_ID, row]]) },
    CTMRelayLinkState: {
      tierFor: (machine) => (machine === 'ctm-box-a-3456' ? { tier, srttMs: 0, rtoMs: 0, cause: '' } : null),
      onTierChange: (fn) => { listeners.push(fn); return () => {}; },
    },
  };
  const sandbox = {
    window,
    document: { getElementById: (id) => (id === 'program-grant-cards' ? box : null) },
    fetch: async (url) => { fetchCalls.push(url); return response({ body: { ok: true, grants: [] } }); },
    console,
  };
  const ctx = vm.createContext(sandbox);
  // grant-card.js's failure copy is its own file; the browser loads it first, so the realm must too.
  // Both are served programs: run their CAPTURED bytes in this realm, exactly as the <script> order does.
  runFrontendProgram(await captureFrontendProgram('js/core/grant-failure-text.js'), ctx);
  // The pure summary/group helpers are their own file too (grant-card-util.js), loaded just before.
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card-util.js'), ctx);
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card.js'), ctx);

  vm.runInContext('syncProgramGrantCards()', ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listeners.length, 1, 'subscribed once to the change hook');
  assert.equal(fetchCalls.length, 0, 'a down machine: neither the card nor the counter asks');

  vm.runInContext('syncProgramGrantCards()', ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listeners.length, 1, 'never subscribed twice');
  assert.equal(fetchCalls.length, 0);

  tier = 'good';
  listeners[0]('ctm-box-a-3456');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchCalls.length, 2, 'the change event alone drives one card read and one counter read');
  assert.ok(fetchCalls.every((u) => u.startsWith('/api/programs/grants/pending?session=')));
});

// --- Silence, however the poll fails ---------------------------------------------------

test('a tiered outage paints NOTHING on every poll, and the next good read still renders', async () => {
  const script = [DOWN_503, () => new Error('socket hang up'), DOWN_503, EMPTY_OK, DOWN_503];
  const fetchImpl = scriptedFetch((n) => script[n - 1]());
  const store = tierStore('fair');
  let t = T0;
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => t, tierOf: store.tierOf });
  const box = container();

  const first = await controller.sync(EM_ROW, box);
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'machine_unreachable');
  assert.equal(box.innerHTML, 'stale', 'the 503 painted nothing — the container is untouched');
  assert.equal(box.hidden, false);

  // Each retry waits out the 60 s (the clock is injected, so the test drives it).
  t += 60_000;
  const second = await controller.sync(EM_ROW, box);
  t += 60_000;
  const third = await controller.sync(EM_ROW, box);
  assert.equal(second.ok, false);
  assert.equal(third.ok, false);
  assert.equal(box.innerHTML, 'stale', 'a rejected fetch paints nothing either');
  assert.equal(fetchImpl.calls.length, 3, 'the container is never repainted, but every tick still reads');

  // A success paints the real list (the empty-only read clears the container — never a failure line).
  t += 60_000;
  const ok = await controller.sync(EM_ROW, box);
  assert.equal(ok.ok, true);
  assert.equal(box.innerHTML, '', 'an empty pending list is not a failure line');
  assert.equal(box.hidden, true);

  const again = await controller.sync(EM_ROW, box);
  assert.equal(again.ok, false);
  assert.equal(box.innerHTML, '', 'a new outage paints nothing either');
});

test('a 403 pending read draws ONE strip line while the row says a grant waits, and nothing with count 0', async () => {
  const refused = require('../public/js/core/owner-ask-grant-card.js');
  // The strip now runs inside the served program's vm realm (`cardRealm`), and reads the two names off
  // that realm's `globalThis` at CALL time — the browser's real load order is the page global, so the
  // test injects them on the realm object (a `vm` context's global), not this module's `globalThis`.
  cardRealm.renderRefusedLine = refused.renderRefusedLine;
  cardRealm.refusedLineKey = refused.refusedLineKey;
  try {
    // Count 1: the silence has exactly one exception — the refused line, on the desktop strip surface.
    refused._oagcResetReads();
    const rowWaiting = Object.assign({}, EM_ROW, { pendingGrantCount: 1, pendingGrants: [{ id: 'g_1' }] });
    const box = container();
    const controller = cardModule.createGrantCardsController({ fetchImpl: scriptedFetch(() => AUTH_403()), intervalMs: 0, now: () => T0 });
    const failed = await controller.sync(rowWaiting, box);
    assert.equal(failed.ok, false);
    assert.equal((box.innerHTML.match(/data-owner-ask-refused-line/g) || []).length, 1, 'exactly one line');
    assert.equal(box.innerHTML.includes('Approve this on your phone or type your go in the session.'), true, 'the strip is a desktop surface — the one neutral line');
    assert.equal(box.innerHTML.includes('pair-browser.html'), false, 'the pairing link is gone');
    assert.equal(box.innerHTML.includes('role="alert"'), false, 'never a page bar');
    assert.equal(box.hidden, false);

    // The same 403 with NO known pending grant paints nothing at all.
    refused._oagcResetReads();
    const rowQuiet = Object.assign({}, EM_ROW, { pendingGrantCount: 0, pendingGrants: [] });
    const quietBox = container();
    const quiet = cardModule.createGrantCardsController({ fetchImpl: scriptedFetch(() => AUTH_403()), intervalMs: 0, now: () => T0 });
    await quiet.sync(rowQuiet, quietBox);
    assert.equal(quietBox.innerHTML, 'stale', 'no known pending grant → the poll stays silent');

    // A later 200 clears the line with the container.
    refused._oagcResetReads();
    const script = [AUTH_403, EMPTY_OK];
    const box2 = container();
    let t = T0;
    const ctrl = cardModule.createGrantCardsController({ fetchImpl: scriptedFetch((n) => script[n - 1]()), intervalMs: 0, now: () => t });
    await ctrl.sync(rowWaiting, box2);
    assert.match(box2.innerHTML, /data-owner-ask-refused-line/);
    t += 60_000; // the flat wait after a failure
    const ok = await ctrl.sync(rowWaiting, box2);
    assert.equal(ok.ok, true);
    assert.equal(box2.innerHTML, '', 'the first good read clears the refused line');
    assert.equal(box2.hidden, true);
  } finally {
    delete cardRealm.renderRefusedLine;
    delete cardRealm.refusedLineKey;
  }
});

test('the counter records NO failure text (errorFor is always \'\') and clears on success', async () => {
  const script = [DOWN_503, () => new Error('socket hang up'), EMPTY_OK];
  const fetchImpl = scriptedFetch((n) => script[n - 1]());
  const store = tierStore('fair');
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => 0, intervalMs: 0, maxIntervalMs: 0, tierOf: store.tierOf });
  await counter.sweep([EM_ROW]);
  assert.equal(counter.errorFor(EM_ID), '', 'a 503 leaves no chip text');
  await counter.sweep([EM_ROW]);
  assert.equal(counter.errorFor(EM_ID), '', 'nor does a rejected fetch');
  await counter.sweep([EM_ROW]);
  assert.equal(counter.errorFor(EM_ID), '', 'and a success is not the only \'\'');
});

// --- No tier = today --------------------------------------------------------------------

test('with no tier (no reader, no store, or a tier-less frame) the card still waits 60 s and paints nothing', async () => {
  const readers = [undefined, () => null, () => ({ srttMs: 0 }), () => { throw new Error('store gone'); }];
  for (const tierOf of readers) {
    let n = 0;
    const fetchImpl = scriptedFetch(() => { n += 1; return n % 2 ? DOWN_503() : new Error('socket hang up'); });
    const clock = { t: T0 };
    const controller = cardModule.createGrantCardsController({ fetchImpl, now: () => clock.t, tierOf });
    const box = container();
    const polled = [];
    const painted = [];
    for (let t = 0; t <= 60_000; t += 1000) {
      clock.t = T0 + t;
      box.innerHTML = 'MARK';
      const r = await controller.sync(EM_ROW, box);
      if (r.polled) { polled.push(t); painted.push(box.innerHTML !== 'MARK'); }
    }
    assert.deepEqual(polled, [0, 60_000], 'the wait is 60 s after a failure, tier or not');
    assert.ok(painted.every((p) => p === false), 'a failed poll paints nothing');
  }
});

test('with no tier the counter keeps its fixed 30 s and records no text', async () => {
  const script = [DOWN_503, () => new Error('socket hang up'), DOWN_503];
  const fetchImpl = scriptedFetch((n) => script[n - 1]());
  const clock = { t: T0 };
  const counter = cardModule.createPendingGrantCounter({ fetchImpl, now: () => clock.t, tierOf: () => null });
  const polledAt = [];
  const texts = [];
  for (let t = 0; t <= 60_000; t += 1000) {
    clock.t = T0 + t;
    const before = fetchImpl.calls.length;
    await counter.sweep([EM_ROW]);
    if (fetchImpl.calls.length > before) { polledAt.push(t); texts.push(counter.errorFor(EM_ID)); }
  }
  assert.deepEqual(polledAt, [0, 30_000, 60_000], 'no tier: the counter keeps its own fixed interval');
  assert.deepEqual(texts, ['', '', ''], 'no read, failed or not, ever produces chip text');
  assert.equal(await counter.tierChanged(), false, 'nothing is ever paused without a tier');
});

// ─────────────────────────────────────────────────────────────────────────────
// Folded from grant-card-hub-asks.test.js (test-file-count ratchet: a test() in an existing file,
// not a new *.test.js). Wrapped in an IIFE so its module-level bindings cannot collide with
// this file's; the node:test registrations still run at load.
(() => {
// The lane's
// hub-access ask on the EM's own grant card. Split out of tests/grant-card.test.js for the file-size
// cap; the module under test (public/js/core/grant-card.js) and the small DOM/fetch doubles are the
// same ones that file uses.
//
// The pending payload carries `hubAsks` beside `grants`; each row says "‹lane› wants to ‹run commands|
// read files|use the browser› on ‹serving machine›" with `#shortRef` and an expiry, and its Allow 1 h /
// Deny posts the exact `{machine, id, decision, ttlSec: 3600}` to POST /api/owner-asks/decide. An
// older server that omits `hubAsks` renders byte for byte as before.

const assert = require('node:assert/strict');
const test = require('node:test');

// `cardModule` is the file-level loader above (the captured served program); it is not re-required here —
// the split descriptor would yield {}. Closing over the outer binding keeps the same exports.

const EM = 'sess-em';
const ROW_EM = 'abcdef01-0000-4000-8000-000000000001';
const SHA_A = 'a'.repeat(40);

const GIT_TARGET = Object.freeze({ remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: SHA_A });
const ROW_GRANT = Object.freeze({
  id: 'g_0000000000000001', action: 'git_push', target: GIT_TARGET, quote: 'push it',
  created_at: '2026-11-16T04:48:10.439Z', expires_at: '2026-11-17T04:48:10.439Z',
});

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

function fakeContainer() {
  return { innerHTML: 'stale', hidden: false };
}

const HUB_ASK = Object.freeze({
  askId: 'access:pend_7f3a', pendingId: 'pend_7f3a', programId: 'p1', ticketId: 't1',
  laneSessionId: 'sess-tl', laneSlug: 'lane_0000000000000001', laneTitle: 'Cut-over prep',
  servingMachine: 'example-box-1', servingName: 'example-box-1', tier: 'exec', shortRef: '1a2b3c4d',
  askTitle: 'exec on example-box-1', at: 1_700_000_000_000, expiresAt: 1_700_000_000_000 + 30 * 60_000,
});

// A deliberately tiny DOM double for a hub-ask row: one row, two buttons, one status node.
function fakeHubDom({ askId = HUB_ASK.askId, machine = 'example-box-1', name = 'example-box-1', session = EM } = {}) {
  const status = {
    textContent: '', attrs: {},
    setAttribute(key, value) { this.attrs[key] = value; },
    removeAttribute(key) { delete this.attrs[key]; },
  };
  const buttons = ['allow', 'deny'].map((decision) => ({
    decision, disabled: false,
    getAttribute(key) { return key === 'data-hub-ask-decision' ? decision : null; },
    closest(selector) {
      if (selector === '[data-hub-ask-decision]') return this;
      if (selector === '[data-hub-ask]') return row;
      return null;
    },
  }));
  const row = {
    attrs: {
      'data-hub-ask-id': askId, 'data-hub-ask-machine': machine,
      'data-hub-ask-name': name, 'data-hub-ask-session': session,
    },
    removed: 0,
    parentNode: null,
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null; },
    querySelector(selector) { return selector === '[data-grant-status]' ? status : null; },
    querySelectorAll(selector) { return selector === '[data-hub-ask-decision]' ? buttons : []; },
    closest() { return null; },
    remove() { this.removed += 1; },
  };
  const listeners = [];
  const root = {
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    click(button) { for (const listener of listeners) listener.fn({ target: button, preventDefault() {} }); },
  };
  return { root, row, status, buttons, listeners };
}

test('renderHubAskCards renders the lane/machine sentence, the verb, the #ref and both buttons', () => {
  const html = cardModule.renderHubAskCards([HUB_ASK], { sessionId: EM, nowMs: HUB_ASK.at });
  assert.match(html, /<div class="grant-card grant-hub-ask" data-grant-card data-hub-ask data-hub-ask-id="access:pend_7f3a"/);
  assert.match(html, /data-hub-ask-machine="example-box-1"/);
  assert.match(html, /data-hub-ask-session="sess-em"/);
  assert.ok(html.includes('lane_0000000000000001 wants to run commands on example-box-1'), 'the exact sentence');
  assert.match(html, /<span class="grant-card-ref" data-hub-ask-ref[^>]*>#1a2b3c4d<\/span>/, 'the dim #shortRef');
  assert.ok(html.includes('expires in 30 min'), 'the expiry line');
  assert.match(html, /data-hub-ask-decision="allow">Allow 1 h<\/button>/);
  assert.match(html, /data-hub-ask-decision="deny">Deny<\/button>/);
});

test('the verb follows the tier, and the slug falls back to the lane title', () => {
  const row = (over) => ({ ...HUB_ASK, ...over });
  assert.match(cardModule.renderHubAskCards([row({ tier: 'read' })], {}), /wants to read files on example-box-1/);
  assert.match(cardModule.renderHubAskCards([row({ tier: 'browser' })], {}), /wants to use the browser on example-box-1/);
  // no slug → the title; an unknown tier → its own word; no name → the machine
  assert.match(cardModule.renderHubAskCards([row({ laneSlug: '', tier: 'exec' })], {}), /Cut-over prep wants to run commands on example-box-1/);
  assert.match(cardModule.renderHubAskCards([row({ tier: 'weird' })], {}), /wants to weird on example-box-1/);
  assert.match(cardModule.renderHubAskCards([row({ servingName: '' })], {}), /wants to run commands on example-box-1<\/span>/);
  // and each pure helper agrees
  assert.equal(cardModule.hubAskVerb('exec'), 'run commands');
  assert.equal(cardModule.hubAskVerb(''), 'ask');
  assert.equal(cardModule.hubAskExpiryText(HUB_ASK.at + 90 * 60_000, HUB_ASK.at), 'expires in 2 h');
  assert.equal(cardModule.hubAskExpiryText(HUB_ASK.at - 1, HUB_ASK.at), 'expired');
  assert.equal(cardModule.hubAskExpiryText(undefined, HUB_ASK.at), '');
});

test('an empty/absent hubAsks renders the empty string, and every string is escaped', () => {
  assert.equal(cardModule.renderHubAskCards([], {}), '');
  assert.equal(cardModule.renderHubAskCards(undefined, {}), '');
  const nasty = { ...HUB_ASK, laneSlug: '<img src=x onerror=alert(1)>', shortRef: '"><b>' };
  const html = cardModule.renderHubAskCards([nasty], {});
  assert.ok(!html.includes('<img src=x'), 'the lane slug is escaped');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'and it is the escaped form that renders');
  assert.ok(!html.includes('#"><b>'), 'the ref is escaped too');
});

test('the controller renders a hubAsks row from the pending payload', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [], hubAsks: [HUB_ASK] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => HUB_ASK.at });
  const container = fakeContainer();

  const result = await controller.sync({ id: EM, program: { id: 'p', slug: 'prog', role: 'em' } }, container);
  assert.equal(result.polled, true);
  assert.equal(result.count, 1, 'the hub ask is counted');
  assert.equal(container.hidden, false);
  assert.match(container.innerHTML, /data-hub-ask-id="access:pend_7f3a"/);
  assert.ok(container.innerHTML.includes('wants to run commands on example-box-1'));
});

test('clicking Allow posts the exact body to /api/owner-asks/decide', async () => {
  const dom = fakeHubDom();
  const fetchImpl = fakeFetch([fakeResponse({ status: 200, body: { ok: true } })]);
  cardModule.bindGrantCards(dom.root, { fetchImpl });

  dom.root.click(dom.buttons[0]); // Allow 1 h
  assert.equal(dom.status.textContent, 'Working…', 'the click is acknowledged immediately');
  await flush();

  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, '/api/owner-asks/decide');
  assert.equal(fetchImpl.calls[0].options.method, 'POST');
  assert.equal(fetchImpl.calls[0].options.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].options.body),
    { machine: 'example-box-1', id: 'access:pend_7f3a', decision: 'allow', ttlSec: 3600 });
  assert.equal(dom.buttons[0].disabled, true, 'both buttons stay disabled once decided');
});

test('clicking Deny posts decision:deny with NO ttlSec', async () => {
  const dom = fakeHubDom();
  const fetchImpl = fakeFetch([fakeResponse({ status: 200, body: { ok: true } })]);
  cardModule.bindGrantCards(dom.root, { fetchImpl });

  dom.root.click(dom.buttons[1]); // Deny
  await flush();

  assert.equal(fetchImpl.calls.length, 1);
  const body = JSON.parse(fetchImpl.calls[0].options.body);
  assert.deepEqual(body, { machine: 'example-box-1', id: 'access:pend_7f3a', decision: 'deny' });
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'ttlSec'), false, 'never a TTL on a deny');
});

test('a 2xx removes the row (after the dismiss delay), a 202 says it is queued', async () => {
  const dom = fakeHubDom();
  const timers = [];
  const decided = [];
  const fetchImpl = fakeFetch([fakeResponse({ status: 202, body: { ok: true, queued: true } })]);
  cardModule.bindGrantCards(dom.root, {
    fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }),
  });

  dom.root.click(dom.buttons[0]);
  await flush();
  assert.equal(dom.status.textContent, 'queued — delivered when example-box-1 is reachable', 'a 202 tells the owner it is queued');
  assert.deepEqual(decided, ['access:pend_7f3a'], 'the id is remembered so a stale poll never paints it back');
  assert.equal(timers.length, 1, 'the row leaves on the shared dismiss timer');
  assert.equal(dom.row.removed, 0, 'not before the delay');
  timers[0].fn();
  assert.equal(dom.row.removed, 1);
});

test('a 409 says "already decided or expired" and removes the row', async () => {
  const dom = fakeHubDom();
  const timers = [];
  const decided = [];
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 409, body: { ok: false, code: 'already_decided' } })]);
  cardModule.bindGrantCards(dom.root, {
    fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }),
  });

  dom.root.click(dom.buttons[0]);
  await flush();
  assert.equal(dom.status.textContent, 'already decided or expired');
  assert.equal(dom.status.attrs['data-error'], '1');
  assert.deepEqual(decided, ['access:pend_7f3a']);
  assert.equal(timers.length, 1);
  timers[0].fn();
  assert.equal(dom.row.removed, 1);
});

test('any other failure shows the error code and KEEPS the row', async () => {
  const dom = fakeHubDom();
  const timers = [];
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 403, body: { ok: false, code: 'owner_auth_required' } })]);
  cardModule.bindGrantCards(dom.root, { fetchImpl, setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }) });

  dom.root.click(dom.buttons[0]);
  await flush();
  assert.equal(dom.status.textContent, 'owner_auth_required', 'the server code is shown');
  assert.equal(dom.status.attrs['data-error'], '1');
  assert.equal(timers.length, 0, 'nothing is scheduled — the row stays');
  assert.equal(dom.row.removed, 0);
  assert.equal(dom.buttons[0].disabled, false, 'and the owner can try again');
  assert.equal(dom.buttons[1].disabled, false);
});

test('absent hubAsks renders the container byte-identical to the render without hubAsks', async () => {
  const fetchImpl = fakeFetch([fakeResponse({ body: { ok: true, grants: [ROW_GRANT] } })]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => 1000 });
  const container = fakeContainer();

  await controller.sync({ id: ROW_EM, program: { id: 'p', slug: 'prog', role: 'em' } }, container);
  const expected = cardModule.renderGrantCards([ROW_GRANT], { sessionId: ROW_EM, openGroups: new Set(), nowMs: 1000 });
  assert.equal(container.innerHTML, expected, 'no hubAsks → exactly the grant render, nothing appended');
  assert.equal(container.innerHTML.indexOf('data-hub-ask'), -1);
});

})();
