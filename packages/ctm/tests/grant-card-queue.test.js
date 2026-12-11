'use strict';

// @test-inputs: ../public/js/core/grant-card.js ../public/js/core/grant-card-queue.js ../public/js/core/grant-failure-text.js ../public/js/core/grant-card-util.js ../public/js/core/grant-card-hub-asks.js

// The CLIENT half of the hub's grant-decision queue — the new leaf public/js/core/grant-card-queue.js and
// the one new branch of the decide flow in grant-card/parts/01.js.
//
// The incident: an Approve on a git_push grant during box-alpha's restart
// read the card first (parts/01.js `_decideGrantLive`), the hub refused that GET with 503
// machine_restarting (lib/remote-session-forward.js), and the click was lost — nowhere remembered.
// The leaf keeps the live path byte-identical and engages the queue ONLY on a transport refusal of either leg, on a
// card whose row carried a `fingerprint`. The queue cases are pinned below.
//
// Tier: unit. No port, no process, no browser — the served program runs in a vm realm exactly as the page
// loads it (grant-failure-text.js, then grant-card-queue.js, then the util helpers, then grant-card.js),
// the network is a scripted fetch and the DOM is the same hand-written double style as
// tests/grant-card-decided.test.js.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
// public/js/core/grant-card.js is a browser-classic V3 served program (docs/contributing/split-files.md):
// the served URL is the only executable form, so a node consumer runs the CAPTURED program in a vm realm
// whose `module` object receives the entry file's `module.exports` and whose `require` resolves its sibling
// scripts. A plain `require('../public/js/core/grant-card.js')` reads the 2-line split descriptor and
// yields {}.
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');
const QUEUE_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card-queue.js');
// The queue leaf is an ordinary classic script, so the test can require it directly too (the same instance
// the realm's `_gq()` reaches: the realm has no `window`, so it resolves the sibling by require).
const queue = require('../public/js/core/grant-card-queue.js');
const failureText = require('../public/js/core/grant-failure-text.js');

let cardModule;
test.before(async () => {
  const realm = { module: { exports: {} }, console };
  realm.require = Module.createRequire(CARD_FILE);
  // The page's load order (public/index.html, public/m/index.html): the failure copy, the queue leaf,
  // the pure util helpers, the hub-ask script, then the card module itself (whose exports win).
  for (const file of [
    'js/core/grant-failure-text.js', 'js/core/grant-card-queue.js',
    'js/core/grant-card-util.js', 'js/core/grant-card-hub-asks.js', 'js/core/grant-card.js',
  ]) {
    runFrontendProgram(await captureFrontendProgram(file), realm);
  }
  cardModule = realm.module.exports;
});

const EM = 'abcdef01-0000-4000-8000-0000000000e6';
const GID = 'g_0000000000000001';
// A 32-hex fingerprint, exactly as the box mints it.
const FP = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const EXPIRES = '2026-12-06T20:00:00.000Z';
const PENDING_UNTIL = '2026-12-07T11:00:00.000Z';
const MACHINE = 'box-alpha';
const T0 = 1_700_000_000_000;
const PENDING_TEXT = 'Approved — will send when box-alpha is back';
const RESTART_LINE = 'box-alpha is restarting — the card will refresh when it is back';

const GRANT = Object.freeze({
  id: GID, action: 'git_push', fingerprint: FP, expires_at: EXPIRES, pending_until: PENDING_UNTIL,
  lane_slug: 'lane', target: { description: 'push it' }, quote: 'push it',
});
const ROW = Object.freeze({
  id: EM, program: { id: 'p', slug: 'prog', role: 'em' }, machineName: MACHINE, pendingGrants: [GRANT],
});

function fakeResponse({ ok = true, status = 200, body = {}, retryAfter = null } = {}) {
  return {
    ok, status, json: async () => body,
    headers: retryAfter === null ? undefined
      : { get: (name) => (String(name).toLowerCase() === 'retry-after' ? retryAfter : null) },
  };
}

/** A fetch whose answer is chosen per call by `answer(n)` (1-based); an Error value is thrown. */
function scriptedFetch(answer) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    const out = answer(calls.length, url, options);
    if (out instanceof Error) throw out;
    return out;
  };
  impl.calls = calls;
  impl.urls = () => calls.map((call) => call.url);
  return impl;
}

/** A fetch that dispatches on the URL — robust against the two polling lanes interleaving. */
function routedFetch(route) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    const out = route(url, options || {}, calls.length);
    if (out instanceof Error) throw out;
    if (out === undefined) throw new Error(`unrouted fetch #${calls.length}: ${url}`);
    return out;
  };
  impl.calls = calls;
  impl.urls = () => calls.map((call) => call.url);
  return impl;
}

/** The hub's own transport refusal for a box that is restarting / unreachable (lib/remote-session-forward.js). */
const RESTARTING_503 = (retryAfter = null) => fakeResponse({
  ok: false, status: 503, retryAfter,
  body: { ok: false, code: 'machine_restarting', error: `Machine ${MACHINE} is restarting — try again in a few seconds`, machine: 'm1', machineName: MACHINE },
});
const UNREACHABLE_503 = () => fakeResponse({
  ok: false, status: 503,
  body: { ok: false, code: 'machine_unreachable', error: `Machine ${MACHINE} is unreachable`, machineName: MACHINE },
});
const QUEUED_202 = () => fakeResponse({
  status: 202,
  body: { ok: true, queued: true, machine: 'm1', machineName: MACHINE, id: 'q1', verb: 'approve', expiresAt: EXPIRES },
});
const CARD_OK = (nonce = 'n-1') => fakeResponse({ body: { ok: true, nonce } });

// --- the DOM double (mirrors tests/grant-card-decided.test.js, which copies tests/grant-card-groups.test.js) ---

function matches(node, selector) {
  // `:not(...)` first — the double's own convenience; the module itself never uses it.
  for (const raw of selector.match(/:not\([^)]*\)/g) || []) {
    if (matches(node, raw.slice(5, -1))) return false;
  }
  selector = selector.replace(/:not\([^)]*\)/g, '');
  for (const raw of selector.match(/\[[^\]]*\]/g) || []) {
    const inner = raw.slice(1, -1);
    const eq = inner.indexOf('=');
    if (eq === -1) {
      if (!Object.prototype.hasOwnProperty.call(node.attributes, inner)) return false;
      continue;
    }
    const name = inner.slice(0, eq);
    let want = inner.slice(eq + 1);
    if ((want.startsWith('"') && want.endsWith('"')) || (want.startsWith("'") && want.endsWith("'"))) want = want.slice(1, -1);
    if (node.getAttribute(name) !== want) return false;
  }
  const rest = selector.replace(/\[[^\]]*\]/g, '');
  const owned = String(node.attributes.class || '').split(/\s+/);
  for (const raw of rest.match(/\.([A-Za-z0-9_-]+)/g) || []) if (!owned.includes(raw.slice(1))) return false;
  const tag = rest.replace(/\.[A-Za-z0-9_-]+/g, '').trim();
  return !tag || tag === '*' || node.tagName === tag.toUpperCase();
}

function descendants(node, out = []) {
  for (const child of node.children) { out.push(child); descendants(child, out); }
  return out;
}

function el(tag, attributes, children = []) {
  const node = {
    tagName: String(tag).toUpperCase(),
    attributes: { ...attributes },
    children: [],
    parentNode: null,
    disabled: false,
    hidden: false,
    open: false,
    textContent: '',
    innerHTML: '',
    listeners: [],
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const at = this.children.indexOf(child); if (at >= 0) this.children.splice(at, 1); child.parentNode = null; return child; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    matches(selector) { return matches(this, selector); },
    querySelectorAll(selector) { return descendants(this).filter((n) => matches(n, selector)); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    closest(selector) { let at = this; while (at) { if (matches(at, selector)) return at; at = at.parentNode; } return null; },
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    dispatch(type, event) { for (const listener of this.listeners) if (listener.type === type) listener.fn(event); },
    click(target) { this.dispatch('click', { target, preventDefault() {} }); },
  };
  for (const child of children) node.appendChild(child);
  return node;
}

/**
 * A single card's DOM exactly as `_singleCardHtml` writes it, including the three pins
 * (`data-grant-fingerprint` / `-expires` / `-pending-until`) that `_cardQueueOpts` reads off the clicked
 * card. `opts.fingerprint: null` reproduces an OLDER box (no pins at all).
 */
function singleDom(id, opts = {}) {
  const session = opts.session || EM;
  const lane = opts.lane === undefined ? 'lane' : opts.lane;
  const attrs = {
    class: 'grant-card', 'data-grant-card': '', 'data-grant-id': id, 'data-grant-session': session,
    'data-grant-action': 'git_push', 'data-grant-lane': lane,
  };
  if (opts.fingerprint !== null) {
    attrs['data-grant-fingerprint'] = opts.fingerprint || FP;
    attrs['data-grant-expires'] = EXPIRES;
    attrs['data-grant-pending-until'] = PENDING_UNTIL;
  }
  const actions = el('div', { class: 'grant-card-actions' }, [
    el('button', { type: 'button', class: 'grant-card-btn btn primary primary-btn', 'data-grant-decision': 'approve' }),
    el('button', { type: 'button', class: 'grant-card-btn btn secondary-btn', 'data-grant-decision': 'deny' }),
  ]);
  const status = el('div', { class: 'grant-card-status', 'data-grant-status': '', role: 'status', 'aria-live': 'polite' });
  const card = el('div', attrs, [actions, status]);
  return {
    card, actions, status,
    approve: actions.children[0], deny: actions.children[1],
    // What the browser would have parsed out of the Undo button's own HTML after `_markQueued` ran.
    undo: () => el('button', { type: 'button', class: 'grant-card-btn btn secondary-btn', 'data-grant-undo': '1' }),
  };
}

function step() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function flush(times = 16) {
  for (let i = 0; i < times; i += 1) await step();
}

// --- The sentences, the pins and the retry rule the card renders --------------------------

test('every queue sentence, pin and retry rule is exactly the contract', () => {
  // The pending line, verb-first.
  assert.equal(queue.grantQueuePendingText('approve', MACHINE), PENDING_TEXT);
  assert.equal(queue.grantQueuePendingText('deny', MACHINE), 'Denied — will send when box-alpha is back');
  assert.equal(queue.grantQueuePendingText('approve', ''), 'Approved — will send when the machine is back');

  // ONE neutral sentence, restarting vs not answering, and NEVER "try again".
  assert.equal(queue.grantQueueRestartLine(MACHINE, 'machine_restarting'), RESTART_LINE);
  assert.equal(queue.grantQueueRestartLine(MACHINE, 'machine_unreachable'), 'box-alpha is not answering — the card will refresh when it is back');
  assert.equal(queue.grantQueueRestartLine(MACHINE, 'machine_link_down'), 'box-alpha is not answering — the card will refresh when it is back');
  assert.doesNotMatch(RESTART_LINE, /try again/);

  // The read-side copy lives in TWO modules (the leaf above and grant-failure-text.js, which is loaded
  // first and cannot reach forward). Pin them to the SAME string so they can never drift silently.
  assert.deepEqual([...failureText.GRANT_TRANSPORT_CODES], [...queue.GRANT_QUEUE_TRANSPORT_CODES], 'the code set is one set');
  for (const code of [...queue.GRANT_QUEUE_TRANSPORT_CODES]) {
    assert.equal(failureText.grantTransportRefusalText(MACHINE, code), queue.grantQueueRestartLine(MACHINE, code), code);
    assert.equal(failureText.grantTransportCodeOf({ code }), queue.grantQueueTransportCode({ code }), code);
    assert.equal(failureText.grantFailureText('card', { status: 503, body: { code, machineName: MACHINE } }),
      queue.grantQueueRestartLine(MACHINE, code), `${code}: the card step reads the same sentence`);
  }

  // The outcome sentences. `delivered` and `cancelled` are the caller's own paths.
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'settled_elsewhere', detail: 'active' }, MACHINE),
    'Not sent — this card was already approved elsewhere');
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'settled_elsewhere', detail: 'denied' }, MACHINE),
    'Not sent — this card was already denied elsewhere');
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'refused', detail: 'card_changed' }, MACHINE),
    'Not sent — the card changed while box-alpha was away. Review it again.');
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'refused', detail: 'something_else' }, MACHINE), 'Not sent — the card was refused');
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'expired_undelivered' }, MACHINE), 'Not sent — the card expired before box-alpha came back');
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'moot' }, MACHINE), 'Not sent — the card is gone from box-alpha');
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'delivered' }, MACHINE), '', 'delivered is today\'s decided line');
  assert.equal(queue.grantQueueOutcomeText({ outcome: 'cancelled' }, MACHINE), '', 'a cancelled entry is the owner\'s own Undo');

  // The hub's own "last try" detail, and the refusal routes.
  assert.equal(queue.grantQueueLastAttemptText({ lastAttempt: '2026-12-06T19:04:00.000Z' }, MACHINE), 'last try 19:04: box-alpha is restarting');
  assert.equal(queue.grantQueueLastAttemptText({}, MACHINE), '');
  assert.equal(queue.grantQueueUrlFor(GID, EM), `/api/programs/grants/${GID}/queue?session=${EM}`);
  assert.equal(queue.grantQueuedUrlFor(EM), `/api/programs/grants/queued?session=${EM}`);
  assert.equal(queue.grantQueueUrlFor('g/1', 's s'), '/api/programs/grants/g%2F1/queue?session=s%20s');

  // Only the three transport codes trigger the queue, wherever the body carries the word.
  assert.equal(queue.grantQueueTransportCode({ code: 'machine_restarting' }), 'machine_restarting');
  assert.equal(queue.grantQueueTransportCode({ error: 'machine_link_down' }), 'machine_link_down');
  assert.equal(queue.grantQueueTransportCode({ code: 'owner_session_required' }), '');
  assert.equal(queue.grantQueueTransportCode({}), '');
  assert.equal(queue.grantQueueTransportCode(null), '');

  // max(Retry-After, 3 s) doubling to 15 s.
  assert.equal(queue.grantQueueRetryDelayMs(0, 0), 3_000);
  assert.equal(queue.grantQueueRetryDelayMs(0, 1), 6_000);
  assert.equal(queue.grantQueueRetryDelayMs(0, 2), 12_000);
  assert.equal(queue.grantQueueRetryDelayMs(0, 3), 15_000, 'capped');
  assert.equal(queue.grantQueueRetryDelayMs(8_000, 0), 8_000, 'a longer Retry-After wins over the 3 s base');
  assert.equal(queue.grantQueueRetryDelayMs(60_000, 5), 15_000, 'the cap is the cap');
  assert.equal(queue.GRANT_QUEUE_POLL_MS, 3_000, 'the queued read polls every 3 s');

  // (the phone contract): the leaf never touches a GLOBAL fetch — every call is the caller's own
  // injected fetchImpl, which on the phone is the authenticated `api` adapter and never a bare global.
  const source = fs.readFileSync(QUEUE_FILE, 'utf8');
  assert.doesNotMatch(source, /[^A-Za-z]fetch\(/, 'the leaf calls fetchImpl(...) only, never a global fetch()');
  assert.match(source, /window\.CtmGrantCardQueue/, 'it is a browser global as well as a node module');
  assert.match(source, /module\.exports/, 'and a node module for the tests');
});

// --- The queue engages on a transport refusal of EITHER leg, and only then -----------------

test('a transport 503 on EITHER leg queues the click on the hub; no fingerprint keeps today\'s line', async () => {
  // (1) The CARD READ leg refuses (the incident): the click is queued, not lost.
  const readLeg = scriptedFetch((n) => (n === 1 ? RESTARTING_503() : QUEUED_202()));
  const queued = await cardModule.decideGrant(GID, 'approve', EM, readLeg, {
    fingerprint: FP, expiresAt: EXPIRES, pendingUntil: PENDING_UNTIL,
  });
  assert.deepEqual(
    { ok: queued.ok, queued: queued.queued, network: queued.network, text: queued.text, machineName: queued.machineName, queueId: queued.queueId },
    { ok: true, queued: true, network: false, text: PENDING_TEXT, machineName: MACHINE, queueId: 'q1' },
  );
  assert.deepEqual(readLeg.urls(), [
    `/api/programs/grants/${GID}/card?session=${EM}`,
    `/api/programs/grants/${GID}/queue?session=${EM}`,
  ], 'the read leg, then the hub queue — never the box decide route');
  assert.deepEqual(JSON.parse(readLeg.calls[1].options.body),
    { verb: 'approve', fingerprint: FP, expires_at: EXPIRES, pending_until: PENDING_UNTIL },
    'the exact queue body, pinned to the card the box served');

  // (2) The DECIDE (POST) leg refuses: same queue, same result — the queue covers EITHER leg.
  const postLeg = scriptedFetch((n) => (n === 1 ? CARD_OK() : n === 2 ? UNREACHABLE_503() : QUEUED_202()));
  const queuedPost = await cardModule.decideGrant(GID, 'deny', EM, postLeg, { fingerprint: FP, expiresAt: EXPIRES, pendingUntil: PENDING_UNTIL });
  assert.equal(queuedPost.ok, true);
  assert.equal(queuedPost.queued, true);
  assert.equal(postLeg.calls[2].url, `/api/programs/grants/${GID}/queue?session=${EM}`);
  assert.equal(JSON.parse(postLeg.calls[2].options.body).verb, 'deny');

  // (3) 409 `machine_live` — the box answers after all, so the LIVE path runs once and reports it.
  const live = scriptedFetch((n) => {
    if (n === 1) return RESTARTING_503();
    if (n === 2) return fakeResponse({ ok: false, status: 409, body: { ok: false, code: 'machine_live' } });
    if (n === 3) return CARD_OK('n-retry');
    return fakeResponse({ body: { ok: true, id: GID, already: 'active' } });
  });
  const recovered = await cardModule.decideGrant(GID, 'approve', EM, live, { fingerprint: FP, expiresAt: EXPIRES });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.queued, undefined, 'the machine answered — nothing stays queued');
  assert.equal(recovered.text, 'Approved');
  assert.equal(live.calls.length, 4, 'read → queue(409) → read → decide: the live path ran exactly once more');
  assert.equal(live.calls[3].url, `/api/programs/grants/${GID}/approve?session=${EM}`);

  // (4) An OLDER box — no fingerprint on the row — is byte-for-byte today's behaviour.
  for (const opts of [null, {}]) {
    const noFp = scriptedFetch(() => RESTARTING_503());
    const old = await cardModule.decideGrant(GID, 'approve', EM, noFp, opts);
    assert.equal(old.ok, false);
    assert.equal(old.queued, undefined, 'nothing was queued');
    assert.equal(old.text, RESTART_LINE, 'the card step reads the neutral sentence');
    assert.equal(old.network, false);
    assert.equal(noFp.calls.length, 1, 'no queue request at all');
  }

  // (5) A 403 is an ANSWER, not an outage — the live path stays the live path, no queue call.
  //     On the CARD READ leg the result keeps its own `{ok,text,network}` shape…
  const readRefusal = scriptedFetch(() => fakeResponse({ ok: false, status: 403, body: { ok: false, code: 'owner_session_required' } }));
  const refusedRead = await cardModule.decideGrant(GID, 'approve', EM, readRefusal, { fingerprint: FP });
  assert.equal(refusedRead.ok, false);
  assert.equal(refusedRead.queued, undefined);
  assert.equal(refusedRead.text, failureText.GRANT_OWNER_SESSION_HINT);
  assert.equal(readRefusal.calls.length, 1, 'a refusal never reaches the queue');
  //     …and the DECIDE leg's own 403 is the owner gate, reported on the clicked card.
  const decideRefusal = scriptedFetch((n) => (n === 1 ? CARD_OK() : fakeResponse({ ok: false, status: 403, body: { ok: false, code: 'owner_session_required' } })));
  const refusedDecide = await cardModule.decideGrant(GID, 'approve', EM, decideRefusal, { fingerprint: FP });
  assert.equal(refusedDecide.ownerGate, true);
  assert.equal(refusedDecide.queued, undefined);
  assert.match(refusedDecide.text, /Approve this on your phone/);
  assert.equal(decideRefusal.calls.length, 2, 'the decide leg ran, the queue never did');

  // (6) A THROWN fetch (the hub itself unreachable) queues nothing — the owner retries.
  const thrown = scriptedFetch(() => new Error('socket hang up'));
  const dead = await cardModule.decideGrant(GID, 'approve', EM, thrown, { fingerprint: FP });
  assert.equal(dead.ok, false);
  assert.equal(dead.network, true);
  assert.equal(thrown.calls.length, 1);

  // (7) The queue's own failure is reported as "not queued", and the caller keeps today's failure line.
  const queueDown = scriptedFetch((n) => (n === 1 ? RESTARTING_503() : new Error('queue unreachable')));
  const lost = await cardModule.decideGrant(GID, 'approve', EM, queueDown, { fingerprint: FP });
  assert.equal(lost.ok, false, 'the queue could not be reached, so nothing is queued');
  assert.equal(lost.queued, undefined);
  assert.equal(lost.text, RESTART_LINE);
  assert.equal(queueDown.calls.length, 2, 'the queue was attempted, then reported as failed');
});

// --- The queued card state, clicked through the real binding -------------------------

test('a queued click swaps the buttons for the pending line + Undo, and Undo restores them', async () => {
  const dom = singleDom(GID);
  const root = el('div', {});
  root.appendChild(dom.card);
  const queuedIds = [];
  const unqueuedIds = [];
  const fetchImpl = scriptedFetch((n) => (n === 1 ? RESTARTING_503() : n === 2 ? QUEUED_202() : fakeResponse({ body: { ok: true, cancelled: true } })));
  cardModule.bindGrantCards(root, {
    fetchImpl, setTimeoutImpl: () => {},
    onQueued: (id) => queuedIds.push(id), onUnqueued: (id) => unqueuedIds.push(id),
  });

  root.click(dom.approve);
  assert.equal(dom.status.textContent, 'Working…', 'the click is acknowledged at once');
  await flush();

  // The pending line, an Undo instead of Approve/Deny, and NOTHING red — no `data-error`.
  assert.equal(dom.status.textContent, PENDING_TEXT);
  assert.equal(dom.status.getAttribute('data-error'), null, 'no red line');
  assert.equal(dom.card.getAttribute('data-grant-queued'), 'approve');
  assert.equal(dom.card.querySelectorAll('[data-grant-decision]').length, 0, 'the live buttons are gone');
  assert.match(dom.actions.innerHTML, /data-grant-undo="1">Undo<\/button>/, 'and an Undo is in their place');
  assert.deepEqual(queuedIds, [GID], 'the controller is told, so a repaint keeps the pending card');

  // Undo cancels on the hub and the buttons come straight back, with no line. (In the browser the
  // Undo is the node `_markQueued` wrote into the actions row; the double appends that same node.)
  dom.actions.appendChild(dom.undo());
  root.click(dom.card.querySelector('[data-grant-undo]'));
  await flush();
  assert.equal(fetchImpl.calls[2].url, `/api/programs/grants/${GID}/queue?session=${EM}`);
  assert.deepEqual(JSON.parse(fetchImpl.calls[2].options.body), { cancel: true }, 'Undo is a cancel of the queued entry');
  assert.equal(dom.card.getAttribute('data-grant-queued'), null);
  assert.equal(dom.status.textContent, '');
  assert.equal(dom.actions.innerHTML, cardModule._decisionButtonsHtml(), 'the live buttons are back');
  assert.deepEqual(unqueuedIds, [GID]);

  // After hand-over the hub answers 404 not_queued and the card says so instead of pretending.
  const late = singleDom(GID);
  const lateRoot = el('div', {});
  lateRoot.appendChild(late.card);
  const lateFetch = scriptedFetch((n) => (n === 1 ? RESTARTING_503() : n === 2 ? QUEUED_202() : fakeResponse({ ok: false, status: 404, body: { ok: false, code: 'not_queued' } })));
  cardModule.bindGrantCards(lateRoot, { fetchImpl: lateFetch, setTimeoutImpl: () => {} });
  lateRoot.click(late.approve);
  await flush();
  late.actions.appendChild(late.undo());
  lateRoot.click(late.card.querySelector('[data-grant-undo]'));
  await flush();
  assert.equal(late.status.textContent, 'Already sent — the outcome will show here');
  assert.equal(late.card.getAttribute('data-grant-queued'), 'approve', 'the card stays queued — it really was sent');

  // (no-fingerprint card): today's neutral line, the buttons stay live, nothing is queued.
  const older = singleDom(GID, { fingerprint: null });
  const olderRoot = el('div', {});
  olderRoot.appendChild(older.card);
  const olderFetch = scriptedFetch(() => RESTARTING_503());
  cardModule.bindGrantCards(olderRoot, { fetchImpl: olderFetch, setTimeoutImpl: () => {} });
  olderRoot.click(older.approve);
  await flush();
  assert.equal(older.status.textContent, RESTART_LINE);
  assert.equal(older.card.getAttribute('data-grant-queued'), null);
  assert.equal(older.card.querySelectorAll('[data-grant-decision]').length, 2, 'an older box keeps both buttons');
  assert.equal(olderFetch.calls.length, 1);

  // A failed Undo (the hub could not be reached) keeps the Undo and says so — never a silent no-op.
  const stuck = singleDom(GID);
  const stuckRoot = el('div', {});
  stuckRoot.appendChild(stuck.card);
  const stuckFetch = scriptedFetch((n) => (n === 1 ? RESTARTING_503() : n === 2 ? QUEUED_202() : new Error('hub down')));
  cardModule.bindGrantCards(stuckRoot, { fetchImpl: stuckFetch, setTimeoutImpl: () => {} });
  stuckRoot.click(stuck.approve);
  await flush();
  stuck.actions.appendChild(stuck.undo());
  stuckRoot.click(stuck.card.querySelector('[data-grant-undo]'));
  await flush();
  assert.equal(stuck.status.textContent, 'Could not undo — the decision is still waiting to send');
  assert.equal(stuck.status.getAttribute('data-error'), '1', 'the failed Undo is an error line');
  assert.equal(stuck.card.getAttribute('data-grant-queued'), 'approve');
});

// --- The controller's queued read paints the settled outcome ------------------------------

/**
 * One pending-read / click / queued-read cycle, driven through the real binding and the real controller.
 * `readView` is what the hub's queued route answers on the SECOND pass (the first pass paints the card).
 */
async function clickThenQueue(readView, opts = {}) {
  const dom = singleDom(GID);
  const container = el('div', {});
  const timers = [];
  let pendingReads = 0;
  const fetchImpl = routedFetch((url) => {
    if (url.includes('/card?')) return RESTARTING_503();
    if (url.includes('/queue?')) return QUEUED_202();
    if (url.includes('/queued?')) return fakeResponse({ body: readView });
    if (url.includes('/pending?')) {
      pendingReads += 1;
      return fakeResponse({ body: { ok: true, grants: pendingReads === 1 ? [GRANT] : [] } });
    }
    return undefined;
  });
  const controller = cardModule.createGrantCardsController({
    fetchImpl, intervalMs: 10_000, now: () => T0,
    setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }), dismissMs: opts.dismissMs === undefined ? 5 : opts.dismissMs,
  });
  // 1) the controller renders + binds; the card node the page would have parsed is then put in place (the
  //    double has no HTML parser, so it is built by `singleDom`, pins and all).
  await controller.sync(ROW, container);
  container.appendChild(dom.card);
  // 2) the owner clicks Approve through the container's own delegated listener.
  container.click(dom.approve);
  await flush();
  return { controller, container, dom, fetchImpl, timers };
}

test('the queued read turns a delivered decision into today\'s decided line and its dismiss', async () => {
  const view = { ok: true, machineName: MACHINE, health: 'up', queued: [], settled: [{ gid: GID, verb: 'approve', outcome: 'delivered', detail: 'active', at: T0 }] };
  const { controller, container, dom, fetchImpl, timers } = await clickThenQueue(view);

  // The click queued it on the hub and the card says so.
  assert.equal(dom.card.getAttribute('data-grant-queued'), 'approve');
  assert.equal(dom.status.textContent, PENDING_TEXT);
  assert.ok(fetchImpl.urls().some((url) => url === `/api/programs/grants/${GID}/queue?session=${EM}`), 'the click reached the hub queue');

  await controller.sync(ROW, container);
  // `delivered` is the line the owner would have seen live, plus today's own dismiss.
  assert.equal(dom.status.textContent, 'Approved — sent to lane');
  assert.equal(dom.card.getAttribute('data-grant-decided'), 'approve');
  assert.equal(dom.card.querySelectorAll('[data-grant-decision]').length, 0, 'a delivered decision leaves no live button');
  assert.equal(dom.card.getAttribute('data-grant-queued'), 'approve', 'the queued pin is left as it was — the card was sent');
  assert.equal(timers.length, 1, 'and schedules its own removal through the injected timer seam');
  assert.equal(timers[0].ms, 5, 'at the configured dismiss delay');
  assert.equal(container.hidden, false, 'the card it just decided is not blanked by the same repaint');
});

test('every other settled outcome gets its own sentence, and the card is not decided', async () => {
  for (const [entry, expected] of [
    [{ outcome: 'settled_elsewhere', detail: 'active', verb: 'approve' }, 'Not sent — this card was already approved elsewhere'],
    [{ outcome: 'refused', detail: 'card_changed', verb: 'approve' }, 'Not sent — the card changed while box-alpha was away. Review it again.'],
    [{ outcome: 'expired_undelivered', verb: 'approve' }, 'Not sent — the card expired before box-alpha came back'],
    [{ outcome: 'moot', verb: 'deny' }, 'Not sent — the card is gone from box-alpha'],
  ]) {
    const view = { ok: true, machineName: MACHINE, health: 'up', queued: [], settled: [{ gid: GID, at: T0, ...entry }] };
    const { controller, container, dom, timers } = await clickThenQueue(view);
    await controller.sync(ROW, container);
    assert.equal(dom.status.textContent, expected, `${entry.outcome} sentence`);
    assert.equal(dom.card.getAttribute('data-grant-queue-settled'), entry.outcome, 'the outcome is stamped');
    assert.equal(dom.card.getAttribute('data-grant-decided'), null, 'the card is NOT decided — nothing was sent');
    assert.equal(timers.length, 0, 'so it is never dismissed as decided');
    assert.equal(container.hidden, false);
  }

  // A `cancelled` report is the owner's own Undo — no line at all.
  const view = { ok: true, machineName: MACHINE, health: 'up', queued: [], settled: [{ gid: GID, verb: 'approve', outcome: 'cancelled', at: T0 }] };
  const { controller, container, dom } = await clickThenQueue(view);
  await controller.sync(ROW, container);
  assert.equal(dom.card.getAttribute('data-grant-queue-settled'), null, 'a cancel draws no outcome line');
  assert.equal(dom.status.textContent, PENDING_TEXT, 'the pending line is left alone');
});

test('Retry-After is read as delay-seconds and as an HTTP-date, never as a raw header', () => {
  assert.equal(cardModule._retryAfterMsOf({ headers: { get: (n) => (n === 'Retry-After' ? '8' : null) } }), 8_000);
  assert.equal(cardModule._retryAfterMsOf({ headers: { get: () => '' } }), 0, 'no hint → the caller uses its own 3 s floor');
  assert.equal(cardModule._retryAfterMsOf({}), 0);
  const ms = cardModule._retryAfterMsOf({ headers: { get: () => new Date(Date.now() + 5_000).toUTCString() } });
  assert.ok(ms > 0 && ms <= 5_000, `an HTTP-date is read as a delay (got ${ms})`);
});

// --- The read side is quiet and self-healing -----------------------------------------------

test('a pending read refused with a transport code paints ONE neutral line over the card on screen and re-reads sooner until it clears', async () => {
  // The line is ADDITIVE: it annotates a card the owner can still act on, so the strip
  // starts with the card a good read already drew — the same `stripDom` shape used below. A bare
  // container (no card in it) is the silent case pinned further down.
  const box = stripDom([singleDom(GID).card]);
  const clock = { t: T0 };
  const fetchImpl = scriptedFetch((n) => (n <= 2 ? RESTARTING_503() : fakeResponse({ body: { ok: true, grants: [] } })));
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => clock.t });

  const first = await controller.sync(ROW, box);
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'machine_restarting');
  // ONE line, neutral: no `.grant-card-error`, no role=alert, no Dismiss — and the exact sentence.
  assert.equal(box.inserted.length, 1, 'exactly one neutral line');
  assert.equal(box.inserted[0].where, 'afterbegin');
  assert.match(box.inserted[0].html, new RegExp(RESTART_LINE));
  assert.doesNotMatch(box.inserted[0].html, /grant-card-error|role="alert"|data-grant-error/, 'never red, never dismissable');
  assert.equal(box.hidden, false, 'the line is shown');
  assert.equal(box.querySelectorAll('[data-grant-card]').length, 1, 'the line is additive — the card stays to act on');

  // The re-read is max(Retry-After, 3 s), NOT the 60 s cap — so a 3 s tick polls at a 10 s interval.
  clock.t += 3_000;
  const second = await controller.sync(ROW, box);
  assert.equal(second.polled, true, 'the read came back at 3 s, far sooner than the 60 s fallback');
  assert.equal(second.ok, false);
  assert.equal(box.inserted.length, 1, 'the same state is never painted twice');
  // …and it DOUBLES: 3 s → 6 s, so a further 3 s tick is still inside the wait.
  clock.t += 3_000;
  assert.equal((await controller.sync(ROW, box)).reason, 'throttled', 'the third attempt waits 6 s');
  clock.t += 12_000;
  const third = await controller.sync(ROW, box);
  assert.equal(third.polled, true, 'the next attempt fires once its own doubled wait has passed');
  assert.equal(third.ok, true);
  // A good read clears the line and returns the poll to the normal rate.
  assert.equal(box.querySelectorAll('[data-grant-restarting]').length, 0, 'the first good read clears the line');
  assert.equal(fetchImpl.calls.length, 3, 'one request per attempt — the fast re-read is not a retry storm');

  // Others stay unchanged (silent): a NON-transport refusal paints nothing…
  const plainBox = { innerHTML: 'MARK', hidden: false };
  const plain = cardModule.createGrantCardsController({ fetchImpl: scriptedFetch(() => fakeResponse({ ok: false, status: 500, body: {} })), intervalMs: 0, now: () => T0 });
  await plain.sync(ROW, plainBox);
  assert.equal(plainBox.innerHTML, 'MARK', 'a 500 is not a transport code — silent');

  // …and neither does a transport refusal with no card to refresh (the same gate the refused line uses).
  const emptyBox = { innerHTML: 'MARK', hidden: false };
  const noGrant = cardModule.createGrantCardsController({ fetchImpl: scriptedFetch(() => RESTARTING_503()), intervalMs: 0, now: () => T0 });
  await noGrant.sync({ id: EM, program: { id: 'p', slug: 'prog', role: 'em' }, machineName: MACHINE }, emptyBox);
  assert.equal(emptyBox.innerHTML, 'MARK', 'nothing waits on the row, so there is no card to refresh');

  // …and a row that merely DECLARES a pending grant is still not a card on screen: the rule keeps the
  // background pending poll silent (the desktop case tests/notice-css-contract.test.js pins), because
  // the line annotates a card — it never announces a poll the owner did not ask for.
  const bareBox = { innerHTML: 'MARK', hidden: false };
  const bare = cardModule.createGrantCardsController({ fetchImpl: scriptedFetch(() => RESTARTING_503()), intervalMs: 0, now: () => T0 });
  await bare.sync(ROW, bareBox);
  assert.equal(bareBox.innerHTML, 'MARK', 'a declared pending grant is not a card on screen');

  // A Retry-After the hub did send WINS over the 3 s floor — the next read waits it out.
  const raBox = stripDom([singleDom(GID).card]);
  const raClock = { t: T0 };
  const raFetch = scriptedFetch((n) => (n === 1 ? RESTARTING_503('8') : fakeResponse({ body: { ok: true, grants: [] } })));
  const ra = cardModule.createGrantCardsController({ fetchImpl: raFetch, intervalMs: 10_000, now: () => raClock.t });
  await ra.sync(ROW, raBox);
  raClock.t += 3_000;
  assert.equal((await ra.sync(ROW, raBox)).reason, 'throttled', 'a 3 s tick is inside the 8 s Retry-After');
  raClock.t += 5_000;
  assert.equal((await ra.sync(ROW, raBox)).polled, true, 'and the read comes back at 8 s');
});

// --- the two gaps a real browser on the hub+box pair found --------------------

/**
 * A container that behaves like the real strip for the ONE element this module inserts into it: the
 * Line, whose markup the module itself writes (never parsed page HTML). `insertAdjacentHTML` is
 * recorded AND turned into a child node, so `querySelector('[data-grant-restarting]')` — what the
 * module itself uses to keep exactly one line — answers the same way it does in a browser.
 */
function stripDom(children = []) {
  const node = el('div', {}, children);
  node.inserted = [];
  node.insertAdjacentHTML = (where, html) => {
    node.inserted.push({ where, html });
    const code = /data-grant-restarting="([^"]*)"/.exec(html);
    const line = el('div', { class: 'grant-card-restarting', 'data-grant-restarting': code ? code[1] : '' });
    if (where === 'afterbegin') { node.children.unshift(line); line.parentNode = node; } else node.appendChild(line);
  };
  // A browser replaces a container's children when markup is assigned to it — which is exactly how a
  // good read clears the line (`sync` re-renders the strip). The double's plain `innerHTML` string kept
  // the old child list alive, so this one property is what lets the "line clears" assertion mean anything.
  let html = '';
  Object.defineProperty(node, 'innerHTML', {
    get: () => html,
    set: (value) => { html = String(value); node.children.length = 0; },
  });
  return node;
}

/** The PHONE's own adapter, character for character as public/js/core/grant-card/parts/03.js writes it:
 *  `api()` resolves the PARSED body for a 2xx (it exposes no status at all) and rejects with
 *  `{status, payload}` for anything else. */
function phoneAdapter(api) {
  return async (url, requestOptions) => {
    try {
      const body = await api(url, requestOptions);
      return { ok: true, status: 200, json: async () => body };
    } catch (error) {
      const status = Number(error && error.status) || 0;
      const payload = (error && error.payload) || { code: (error && error.code) || '' };
      return { ok: false, status, json: async () => payload };
    }
  };
}

/**
 * The fake DOM does not parse markup, but the queue UI swaps its buttons by assigning `innerHTML`
 * (`_markQueued` → the Undo control, `_restoreDecisionButtons` → Approve/Deny). This gives an actions
 * container the one browser behaviour those two need: an `innerHTML` assignment replaces its children
 * with the `<button>` nodes the markup names, attributes and all.
 */
function parsedActions(node) {
  let html = String(node.innerHTML || '');
  Object.defineProperty(node, 'innerHTML', {
    get: () => html,
    set: (value) => {
      html = String(value);
      node.children.length = 0;
      for (const tag of html.match(/<button[^>]*>/g) || []) {
        const attrs = {};
        for (const pair of tag.matchAll(/([A-Za-z0-9-]+)="([^"]*)"/g)) attrs[pair[1]] = pair[2];
        node.appendChild(el('button', attrs));
      }
    },
  });
  return node;
}

test('a machine whose tier is down paints the neutral line over the card it already shows, and asks nothing', async () => {
  const fetchImpl = scriptedFetch(() => { throw new Error('a down machine is never asked'); });
  const controller = cardModule.createGrantCardsController({
    fetchImpl, intervalMs: 10_000, now: () => T0,
    tierOf: () => ({ tier: 'down', srttMs: 120, rtoMs: 900, cause: '' }),
  });
  // The row carries the role only (no pendingGrants): the signal is the STRIP's own card, exactly as the
  // phone's row shape forces (public/m/app.js never writes `pendingGrants` onto a session).
  const row = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' }, machineName: MACHINE };
  const container = stripDom([singleDom(GID).card]);

  const first = await controller.sync(row, container);
  assert.equal(first.polled, false, 'the controller keeps its pause: no request while the machine is down');
  assert.equal(first.reason, 'link_down');
  assert.equal(fetchImpl.calls.length, 0);

  // The read side is quiet — ONE neutral line, painted from the machine's own tier.
  assert.equal(container.inserted.length, 1, 'the line is painted with no read at all');
  assert.equal(container.inserted[0].where, 'afterbegin');
  assert.match(container.inserted[0].html, /data-grant-restarting="machine_unreachable"/);
  assert.match(container.inserted[0].html, new RegExp('box-alpha is not answering — the card will refresh when it is back'));
  assert.match(container.inserted[0].html, /role="status"/);
  assert.doesNotMatch(container.inserted[0].html, /grant-card-error|role="alert"|try again/, 'never red, never "try again"');
  assert.equal(container.hidden, false);
  // The card is still there — the owner's click is what queues the decision while the box is down.
  assert.equal(container.querySelectorAll('[data-grant-card]').length, 1, 'the card is not taken away by the line');
  assert.equal(container.querySelectorAll('[data-grant-decision]').length, 2);

  // A second sweep at the same tier does not stack a second line.
  const again = await controller.sync(row, container);
  assert.equal(again.reason, 'link_down');
  assert.equal(container.inserted.length, 1, 'one line, however many sweeps see the same tier');
  assert.equal(container.querySelectorAll('[data-grant-restarting]').length, 1);

  // …and the first read that succeeds clears it (the render replaces the strip).
  const recovering = cardModule.createGrantCardsController({
    fetchImpl: scriptedFetch(() => fakeResponse({ body: { ok: true, grants: [GRANT] } })),
    intervalMs: 10_000, now: () => T0, tierOf: () => null,
  });
  await recovering.sync(row, container);
  assert.equal(container.querySelectorAll('[data-grant-restarting]').length, 0, 'a good read ends the line');
});

test('(phone): a transport-refused read paints the line for a row that carries only the EM role', async () => {
  // The phone's row (public/m/app.js): `program.role` is the ONLY eligibility field it ever has, so
  // `rowPendingGrantCountOf` is 0 there — the gate that hid the line on the phone must also accept
  // "a card is already on screen".
  const row = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' }, machineName: MACHINE };
  const fetchImpl = scriptedFetch(() => UNREACHABLE_503());
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => T0, errorNotice: true });
  const container = stripDom([singleDom(GID).card]);

  const refused = await controller.sync(row, container);
  assert.equal(refused.polled, true);
  assert.equal(refused.ok, false);
  assert.equal(container.inserted.length, 1, 'the refusal paints the line for a card that is on screen');
  assert.match(container.inserted[0].html, /data-grant-restarting="machine_unreachable"/);
  assert.equal(container.querySelectorAll('[data-grant-card]').length, 1, 'the phone keeps its card to tap');
});

test('(phone): the hub\'s queue answer is recognised through the phone adapter, which has no status of its own', async () => {
  // The leaf's own call, through the phone's adapter: a 2xx is the parsed body (`{ok:true,queued:true}`)
  // and carries no status — the queue must be read from the BODY, never from a literal 202.
  const phoneApi = async (url) => {
    if (String(url).includes('/card?')) {
      const error = new Error(`Machine ${MACHINE} is unreachable`);
      error.status = 503;
      error.payload = { ok: false, code: 'machine_unreachable', error: `Machine ${MACHINE} is unreachable`, machineName: MACHINE };
      throw error;
    }
    if (String(url).includes('/queue?')) return { ok: true, queued: true, machine: 'm1', machineName: MACHINE, id: 'q1', verb: 'approve', expiresAt: EXPIRES };
    throw new Error(`unrouted api call: ${url}`);
  };
  const queuedThroughPhone = await cardModule.decideGrant(GID, 'approve', EM, phoneAdapter(phoneApi),
    { fingerprint: FP, expiresAt: EXPIRES, pendingUntil: PENDING_UNTIL });
  assert.equal(queuedThroughPhone.ok, true, 'the hub queued it: the phone must not report a failure');
  assert.equal(queuedThroughPhone.queued, true);
  assert.equal(queuedThroughPhone.text, PENDING_TEXT);

  // …and the same click through the real binding + controller, as the phone page drives it
  // (`mountPhoneGrantCards` → `bindGrantCards`): the CARD read is refused by the hub (503 transport),
  // the queue POST answers 202, and the card must end up QUEUED — pending line + Undo, no error.
  const dom = singleDom(GID);
  parsedActions(dom.actions);
  const root = el('div', {}, [dom.card]);
  cardModule.bindGrantCards(root, { fetchImpl: phoneAdapter(phoneApi), setTimeoutImpl: () => {} });
  root.click(dom.approve);
  await flush();

  assert.equal(dom.card.getAttribute('data-grant-queued'), 'approve', 'the card shows the queued state, not a failure');
  assert.equal(dom.status.textContent, PENDING_TEXT, 'the pending line');
  assert.equal(dom.card.getAttribute('data-error'), null);
  assert.equal(dom.status.getAttribute('data-error'), null, 'the queued line is not an error line');
  assert.equal(dom.actions.querySelectorAll('[data-grant-decision]').length, 0, 'Approve/Deny give way');
  assert.ok(dom.actions.querySelectorAll('[data-grant-undo]').length === 1, 'and exactly one Undo takes their place');
});

test('Undo through the same status-less adapter cancels the entry', async () => {
  const dom = singleDom(GID);
  parsedActions(dom.actions);
  const root = el('div', {}, [dom.card]);
  const api = async (url) => {
    if (String(url).includes('/card?')) {
      const error = new Error('unreachable');
      error.status = 503;
      error.payload = { code: 'machine_unreachable', machineName: MACHINE };
      throw error;
    }
    if (String(url).includes('/queue?')) return { ok: true, queued: true, machineName: MACHINE, id: 'q1', verb: 'approve' };
    throw new Error(`unrouted api call: ${url}`);
  };
  cardModule.bindGrantCards(root, { fetchImpl: phoneAdapter(api), setTimeoutImpl: () => {} });
  root.click(dom.approve);
  await flush();
  assert.equal(dom.card.getAttribute('data-grant-queued'), 'approve');

  // The hub's cancel answers 200 `{ok:true,cancelled:true}` and the phone's adapter reports it as 200.
  const cancelFetch = phoneAdapter(async (url) => {
    if (String(url).includes('/queue?')) return { ok: true, cancelled: true };
    throw new Error(`unrouted api call: ${url}`);
  });
  cardModule.bindGrantCards(root, { fetchImpl: cancelFetch, setTimeoutImpl: () => {} });
  const undo = dom.card.querySelector('[data-grant-undo]');
  assert.ok(undo, 'the queued card carries the Undo control the markup named');
  root.click(undo);
  await flush();
  assert.equal(dom.card.getAttribute('data-grant-queued'), null, 'Undo returns the card to its live state');
  assert.equal(dom.actions.querySelectorAll('[data-grant-decision]').length, 2, 'Approve and Deny are back');
});
