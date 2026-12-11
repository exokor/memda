'use strict';

// @test-inputs: ../public/js/core/owner-asks-answered.js ../public/js/core/owner-asks-cards.js ../public/js/core/owner-asks-inbox.js ../public/m/owner-asks.js ../public/js/queue-remote-send.js ../public/index.html ../public/m/index.html ../public/m/sw.js ../server/init/12.js

// The CLIENT half of
// "a settled question stops taking answers" — the card shows "Answered: …" with aria-disabled option
// buttons, the handler refuses without posting, the txnId is deterministic per (question, text) so the hub
// dedupes it, a 409 question_settled renders the server's own answerText with no error toast, an answered
// question the next frame drops lingers GRANT_CARD_DISMISS_MS before it leaves, and a question card's
// Dismiss tooltip is the shared sentence.
//
// Tier: unit. Pure renders, the modules' own click dispatchers over hand-written button doubles, and one
// stubbed fetch handed to the REAL queue-remote-send leg. No port, no process, no browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const answered = require('../public/js/core/owner-asks-answered.js');
const cards = require('../public/js/core/owner-asks-cards.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const queueRemoteSend = require('../public/js/queue-remote-send.js');
const phoneAsks = require('../public/m/owner-asks.js');

const BOX = 'instance-box-0002';
const QID = 'oq_0000000000000001';
const KEY = BOX + '/' + 'question:' + QID;

const flush = () => new Promise((resolve) => setImmediate(resolve));
const countOf = (html, needle) => String(html).split(needle).length - 1;
const escHtml = (value) => String(value === undefined || value === null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const DEP_HTML = { kindLabel: () => 'Question', age: () => '1 min' };

/** One owner question with the dialog's own two options — the shape lib/owner-asks.js#questionAsks emits. */
function questionAsk(overrides) {
  return Object.assign({
    id: 'question:' + QID, kind: 'question', machine: BOX, machineName: 'box-beta', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'which branch?', detail: 'which branch?', howToAnswer: '',
    createdAt: 1_700_000_000_000, expiresAt: null, actions: ['reply', 'open'],
    options: ['main', 'dev'], ref: { questionId: QID },
  }, overrides || {});
}

function mergedOf(asks, machines) {
  return {
    at: 1_700_000_000_000,
    machines: machines || [{ machine: BOX, machineName: 'box-beta', stale: false, derived: false, bootId: 'b1', seq: 1 }],
    asks: asks,
  };
}

/** A button double the reply controller can climb: the attributes a click reads, and nothing else. */
function optionButton(label) {
  const attrs = { 'data-owner-ask-reply-send': KEY, 'data-owner-ask-reply-option': label };
  return {
    attrs: attrs, disabled: false,
    getAttribute(name) { return name in attrs ? attrs[name] : null; },
    closest(selector) { return selector === '[data-owner-ask-reply-send]' ? this : null; },
  };
}

function clickOn(button) {
  return { target: button, preventDefault() {} };
}

/** A host element: the module writes `innerHTML`, toggles `hidden` and installs its listeners. */
function fakeHost() {
  const listeners = [];
  return {
    innerHTML: '', hidden: true,
    addEventListener(type, fn) { listeners.push({ type: type, fn: fn }); },
    querySelectorAll: () => [],
    closest: () => null,
  };
}

/** A document double: only the listeners the phone binds are read from it. */
function fakeDoc() {
  const listeners = [];
  return {
    hidden: false, visibilityState: 'visible',
    addEventListener(type, fn) { listeners.push({ type: type, fn: fn }); },
    getElementById: () => null,
  };
}

/** A render into one HTML string, the way the inbox draws a card (reply state injected per row). */
function renderItemWith(stateOf) {
  const ask = questionAsk();
  return cards.ownerAskItemHtml(ask, 'live', escHtml, { replyState: stateOf }, DEP_HTML);
}

// =============================================================================================
// The option buttons read the settled state from the ROW and from this page's own send
// =============================================================================================

test('an item whose row already carries answerText renders every option button aria-disabled with the answered marker', () => {
  const html = cards.ownerAskItemHtml(questionAsk({ answerText: 'main' }), 'live', escHtml, {}, DEP_HTML);
  for (const label of ['main', 'dev']) {
    assert.match(html, new RegExp('data-owner-ask-reply-option="' + label + '"[^>]*aria-disabled="true"'),
      label + ': every option is unusable once the row is answered');
  }
  assert.equal(countOf(html, 'data-owner-ask-answered="1"'), 2, 'both option buttons carry the answered marker');
  assert.equal(countOf(html, 'aria-pressed="true"'), 1, 'exactly the matching option is pressed');
  assert.match(html, /data-owner-ask-reply-option="main"[^>]*aria-pressed="true"/, 'and it is the row’s own answer');
  assert.match(html, /data-owner-ask-answered-line="1">Answered: main</, 'the card says what was answered');
});

test('after a successful sendReply an item with no answerText renders the same answered state', async () => {
  let html = renderItemWith(() => null);
  const ask = questionAsk();
  const ctrl = cards.ownerAskReplyController({
    getAsk: () => ask, notifyOutcome: () => {},
    render: () => { html = renderItemWith((key) => ctrl.rowState(key)); },
    queueSend: async () => ({ delivered: true, outcome: 'on-box' }),
  });
  await ctrl.handleClick(clickOn(optionButton('main')));
  await flush();
  assert.equal(countOf(html, 'aria-disabled="true"'), 2, 'both option buttons went unusable');
  assert.match(html, /data-owner-ask-answered-line="1">Answered: main</);
  assert.match(html, /aria-pressed="true"/);
});

// =============================================================================================
// Four taps on one option post exactly once
// =============================================================================================

test('four sendReply calls on one option post exactly once and a later tap still posts nothing', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const ctrl = cards.ownerAskReplyController({
    getAsk: () => questionAsk(), render: () => {}, notifyOutcome: () => {},
    queueSend: async (request) => { sent.push(request); await gate; return { delivered: true, outcome: 'on-box' }; },
  });
  const button = optionButton('main');
  const clicks = [0, 1, 2, 3].map(() => ctrl.handleClick(clickOn(button)));
  await flush();
  assert.equal(sent.length, 1, 'three of the four taps were refused in flight');
  assert.equal(clicks.filter(Boolean).length, 4, 'every tap is still handled — never a silent no-op');
  release({ delivered: true });
  await Promise.all(clicks);
  await flush();
  assert.equal(ctrl.rowState(KEY).sent, true, 'the answer landed');
  await ctrl.handleClick(clickOn(button));
  await flush();
  assert.equal(sent.length, 1, 'a settled row refuses the next tap without a request');
});

// =============================================================================================
// One deterministic txnId per (question, answer), the same on desktop and phone
// =============================================================================================

test('the txnId for one question+answer is identical across two fresh items and across the desktop and phone senders', async () => {
  // The key itself: the same question + the same text is the same key, a different text is not.
  const key = answered.ownerAskAnswerTxnId(QID, 'main');
  assert.equal(key, answered.ownerAskAnswerTxnId(QID, 'main'), 'the same question+text is the same key');
  assert.match(key, /^[A-Za-z0-9:_-]{1,80}$/, 'the route’s own txnId contract (lib/api/session-queue-send.js:36)');
  assert.notEqual(key, answered.ownerAskAnswerTxnId(QID, 'dev'), 'a different answer is a different key');
  assert.notEqual(key, answered.ownerAskAnswerTxnId('oq_other', 'main'), 'a different question is a different key');
  assert.equal(answered.ownerAskAnswerTxnId(QID, '  main\n'), key, 'whitespace normalizes to the same key');

  // The desktop sender: the REAL queue-send leg, its fetch stubbed, captures the body it posts.
  const global_ = globalThis;
  const hadHelper = Object.prototype.hasOwnProperty.call(global_, 'QueueRemoteSend');
  global_.QueueRemoteSend = queueRemoteSend;
  const bodies = [];
  const fetchImpl = async (url, options) => {
    bodies.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, delivered: true, txnId: JSON.parse(options.body).txnId }) };
  };
  try {
    await cards.ownerAskQueueSend({ sessionId: 'sess-1', text: 'main', ask: questionAsk(), fetchImpl: fetchImpl });
    await cards.ownerAskQueueSend({ sessionId: 'sess-1', text: 'main', ask: questionAsk(), fetchImpl: fetchImpl });
  } finally {
    if (!hadHelper) delete global_.QueueRemoteSend;
  }
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].txnId, key, 'the desktop sender posts the deterministic key');
  assert.equal(bodies[1].txnId, key, 'a second, FRESH item posts the same key');

  // The phone sender: its own POST path, over the core reply controller.
  const host = fakeHost();
  const posts = [];
  const request = async (requestPath, options) => {
    if (String(requestPath).indexOf('/queue-send') !== -1) {
      posts.push(options.body);
      return { ok: true, txnId: options.body.txnId, delivered: true, deliveredAt: 1, duplicate: false };
    }
    return mergedOf([questionAsk()]);
  };
  const view = phoneAsks.install({ request: request, container: () => host, document: fakeDoc() });
  await view.refresh();
  await view.handleClick(clickOn(optionButton('main')));
  await flush();
  assert.equal(posts.length, 1, 'the phone posted once');
  assert.equal(posts[0].txnId, key, 'the phone posts the SAME deterministic key the desktop does');
});

// =============================================================================================
// Failure path — a question is never answered with nothing: the module mints no key
// without a row id, and the controller posts nothing for a blank draft.
// =============================================================================================

test('no row id mints no deterministic key, and a blank draft never reaches the send leg', async () => {
  // The module's own contract (owner-asks-answered.js:68): '' when the row id is unusable, so the caller
  // falls back to its own per-send mint. A non-question ask has no row id — it must NOT get a stable key.
  assert.equal(answered.ownerAskAnswerTxnId('', 'main'), '', 'no row id -> no deterministic key');
  assert.equal(answered.ownerAskAnswerTxnId(null, 'main'), '', 'a null row id is unusable too');
  assert.equal(answered.ownerAskAnswerTxnId('   ', 'main'), '', 'a blank row id is unusable');

  const sent = [];
  const ctrl = cards.ownerAskReplyController({
    getAsk: () => questionAsk(), render: () => {}, notifyOutcome: () => {},
    queueSend: async (request) => { sent.push(request); return { delivered: true }; },
  });
  // The Send button of an untouched row: the ask's own Send marker, no option, no draft, aria-disabled off.
  const attrs = { 'data-owner-ask-reply-send': KEY, 'data-owner-ask-reply-option': null, 'aria-disabled': null };
  const blank = { getAttribute: (name) => (name in attrs ? attrs[name] : null) };
  blank.closest = (selector) => (selector === '[data-owner-ask-reply-send]' ? blank : null);
  await ctrl.handleClick(clickOn(blank));
  await flush();
  assert.equal(sent.length, 0, 'an empty draft posts nothing — never a blank answer to the box');
  assert.equal(ctrl.rowState(KEY), null, 'and no answer state is written for the row');
});

// =============================================================================================
// A 409 question_settled renders the server's answerText, with no error
// =============================================================================================
test('a 409 question_settled renders "Answered: <answerText>" with disabled buttons and no error toast', async () => {
  const notices = [];
  let html = renderItemWith(() => null);
  const ask = questionAsk();
  const fetchImpl = async () => ({
    ok: false, status: 409,
    json: async () => ({ ok: false, code: 'question_settled', state: 'closed', closeKind: 'answered', answerText: 'Owner-only' }),
  });
  const ctrl = cards.ownerAskReplyController({
    getAsk: () => ask, notifyOutcome: (a, outcome) => notices.push(outcome),
    render: () => { html = renderItemWith((k) => ctrl.rowState(k)); },
    queueSend: (request) => cards.ownerAskQueueSend(Object.assign({}, request, { fetchImpl: fetchImpl })),
  });
  // The REAL queue-send leg answers the 409 through its own `onState('unknown', json)`, so the global the
  // leg reads is installed here the same way.
  const global_ = globalThis;
  const hadHelper = Object.prototype.hasOwnProperty.call(global_, 'QueueRemoteSend');
  global_.QueueRemoteSend = queueRemoteSend;
  try {
    await ctrl.handleClick(clickOn(optionButton('Owner-only')));
    await flush();
    await flush();
  } finally {
    if (!hadHelper) delete global_.QueueRemoteSend;
  }
  const state = ctrl.rowState(KEY);
  assert.equal(state.sent, true, 'a settled row reads as answered');
  assert.equal(state.settled, true, 'and is marked settled');
  assert.equal(state.answer, 'Owner-only', 'the server’s own answerText is the answer');
  assert.match(html, /data-owner-ask-answered-line="1">Answered: Owner-only</, 'the card names the settled answer');
  assert.equal(countOf(html, 'aria-disabled="true"'), 2, 'both option buttons are unusable');
  assert.doesNotMatch(html, /owner-ask-reply-input=/, 'the field is gone — the row takes no more answers');
  assert.equal(notices.filter((n) => n && n.type === 'error').length, 0, 'no error toast for a settled row');
});

// =============================================================================================
// The phone's OWN send leg turns the 409 into the settled verdict, on both of
// the ways it can arrive: the page's `api()` THROWS an error carrying the parsed payload, while a
// caller that hands over a plain payload gets it resolved. public/m/owner-asks.js:173/191.
// =============================================================================================

const SETTLED_PAYLOAD = {
  ok: false, code: 'question_settled', state: 'closed', closeKind: 'answered', answerText: 'Owner-only',
};

/** One phone view whose queue-send answer is `outcome`: a payload to resolve, or an Error to throw. */
async function phoneAfterOptionReply(outcome) {
  const host = fakeHost();
  const request = async (requestPath) => {
    if (String(requestPath).indexOf('/queue-send') === -1) return mergedOf([questionAsk()]);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const view = phoneAsks.install({ request: request, container: () => host, document: fakeDoc() });
  await view.refresh();
  await view.handleClick(clickOn(optionButton('main')));
  await flush();
  await flush();
  return host.innerHTML;
}

test('a queue-send that RESOLVES 409 question_settled draws the phone card answered, with no reason line', async () => {
  const html = await phoneAfterOptionReply(SETTLED_PAYLOAD);
  assert.match(html, /data-owner-ask-answered-line="1">Answered: Owner-only/, 'the phone names the server’s own answer');
  assert.equal(countOf(html, 'aria-disabled="true"'), 2, 'both phone option buttons are unusable');
  assert.equal(countOf(html, 'data-owner-ask-reason="1"'), 0, 'a settled row is not a failure — never a reason line');
});

test('a queue-send whose api() THROWS the 409 payload draws the same settled card', async () => {
  const thrown = Object.assign(new Error('question_settled'), {
    status: 409, code: 'question_settled', payload: SETTLED_PAYLOAD,
  });
  const html = await phoneAfterOptionReply(thrown);
  assert.match(html, /data-owner-ask-answered-line="1">Answered: Owner-only/, 'the thrown payload is read too');
  assert.equal(countOf(html, 'aria-disabled="true"'), 2, 'both phone option buttons are unusable');
  assert.equal(countOf(html, 'data-owner-ask-reason="1"'), 0, 'no failure sentence for a settled row');
});

// =============================================================================================
// An answered question the frame drops lingers 1500 ms, then leaves
// =============================================================================================

test('a question this client answered stays visible 1500 ms after the frame drops it, then is gone', (t) => {
  let clock = 1_000_000;
  let merged = mergedOf([questionAsk()]);
  const root = fakeHost();
  const panel = fakeHost();
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, notify: () => {}, isViewing: () => true,
    now: () => clock, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
  });
  // linger.mark() arms the real 1500 ms repaint timer (the injected clock does not drive it); stop the mount
  // so no ref'd Timeout outlives the test -- in a test bundle the leak check would fail every member.
  t.after(() => mount.stop());
  mount.render();
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/question:oq_0000000000000001"/);

  // The owner answers; the next frame no longer lists the question.
  mount.linger.mark(KEY, questionAsk(), 'main');
  merged = mergedOf([]);
  clock += 100;
  mount.render();
  assert.match(panel.innerHTML, /data-owner-ask-answered-line="1">Answered: main</, 'the answered card stays');
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/question:oq_0000000000000001"/);
  assert.equal(countOf(panel.innerHTML, 'aria-disabled="true"'), 2, 'with no live controls');

  clock += answered.OWNER_ASK_ANSWERED_LINGER_MS;
  mount.render();
  assert.doesNotMatch(panel.innerHTML, /question:oq_0000000000000001/, 'gone once the linger window is over');
});

// =============================================================================================
// The question card's Dismiss tooltip is the shared sentence
// =============================================================================================

test('a question card’s Dismiss tooltip is the shared sentence; every other card keeps the per-browser one', () => {
  const question = cards._oaoDismissHtml(questionAsk(), escHtml);
  assert.match(question, /title="Dismisses this question everywhere — the asking session is told it was dismissed\."/);
  const approval = cards._oaoDismissHtml({
    id: 'approval:a1', kind: 'approval', machine: BOX, machineName: 'box-beta', title: 't', fingerprint: 'f',
  }, escHtml);
  assert.match(approval, /title="Hides the card on this browser\."/);
});

// =============================================================================================
// Both pages load the module, both shell epochs watch it
// =============================================================================================

test('wiring: both pages load owner-asks-answered.js before owner-asks-cards.js', () => {
  const desktop = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const mobile = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  assert.ok(desktop.includes('js/core/owner-asks-answered.js'), 'public/index.html loads it');
  assert.ok(mobile.includes('/js/core/owner-asks-answered.js'), 'public/m/index.html loads it');
  assert.ok(desktop.indexOf('js/core/owner-asks-answered.js') < desktop.indexOf('js/core/owner-asks-cards.js'), 'desktop load order');
  assert.ok(mobile.indexOf('/js/core/owner-asks-answered.js') < mobile.indexOf('/js/core/owner-asks-cards.js'), 'phone load order');
});

// The two MANIFEST lists that must also name the new module, plus the
// phone's offline precache. All three are net-zero-line insertions into an existing packed line/comment
// block, because both server/init/12.js and public/m/sw.js sit on their own line caps.
test('manifest wiring: both shell epochs watch the new module and the phone precache carries it', () => {
  const init = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '12.js'), 'utf8');
  // The list's own assets, in file order, as basenames — the layout is never spelled by hand here
  // (tools/layout-literal-lint.js refuses a test that writes `packages/ctm/` into a literal).
  const listOf = (declaration) => {
    const from = init.indexOf(declaration);
    assert.notEqual(from, -1, 'the epoch declaration exists: ' + declaration);
    const open = init.indexOf('[', from);
    const close = init.indexOf('\n]);', open);
    assert.ok(close > open, 'the epoch list closes');
    return (init.slice(open, close).match(/'((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+)'/g) || [])
      .map((quoted) => quoted.slice(1, -1).split('/').pop());
  };
  for (const declaration of ['S.DESKTOP_SHELL_FILES = Object.freeze([', 'S.MOBILE_SHELL_FILES = Object.freeze([']) {
    const names = listOf(declaration);
    const iOut = names.indexOf('owner-asks-outcome.js');
    const iNew = names.indexOf('owner-asks-answered.js');
    const iCards = names.indexOf('owner-asks-cards.js');
    assert.ok(iOut !== -1 && iNew !== -1 && iCards !== -1, declaration + ' names all three modules');
    assert.ok(iOut < iNew && iNew < iCards,
      declaration + ' lists owner-asks-answered.js between owner-asks-outcome.js and owner-asks-cards.js');
  }

  // The phone's service worker precache: the offline boot that draws a settled card needs the module its
  // renderer reads. No CACHE_NAME bump is written by hand — lib/api/static.js:368 rewrites
  // __CTM_MOBILE_ASSET__ from this file's own bytes, so editing the list rolls the cache key itself.
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
  const precache = '/js/core/owner-asks-answered.js?v=__CTM_MOBILE_ASSET__';
  assert.equal(countOf(sw, precache), 1, 'the phone precache carries it exactly once');
  assert.ok(sw.indexOf('/js/core/owner-asks-outcome.js?v=__CTM_MOBILE_ASSET__') < sw.indexOf(precache),
    'precached after owner-asks-outcome.js');
  assert.ok(sw.indexOf(precache) < sw.indexOf('/js/core/owner-asks-cards.js?v=__CTM_MOBILE_ASSET__'),
    'precached before owner-asks-cards.js');
});
