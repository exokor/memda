'use strict';

// @test-inputs: ../public/m/owner-asks.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-outcome.js ../public/js/core/owner-asks-cards.js helpers/mr-dom-shim.js

// Reply wiring: the
// phone's owner-ask inbox DREW a question's reply row — its field, "Send to lane 1" (the label the
// ask-first change gave it: the destination moved into the button) and one button per
// option of a converted EM dialog — but never routed it. A tap on an option button was caught by the
// view's prose toggle (the reply row's own root carries `.owner-ask-detail`, the toggle's class), so the
// card expanded and nothing was posted; a typed answer never reached the controller, so Send stayed
// `aria-disabled` and posted nothing either. This file is the REGRESSION test for that: it drives the
// phone view's REAL dispatcher with the nodes the phone's REAL markup produced, and asserts the one
// queue-send POST each control must make.
//
// Nothing is stubbed out of the path being proven: the realm is the phone module itself
// (public/m/owner-asks.js) and the core renderers/reply controller it hands the events to
// (public/js/core/owner-asks-cards.js). The send goes out through the SAME two things app.js:1362 hands
// the module — its ONE authenticated request path (`request`, app.js's `api()`) and its authorized-
// mutation runner (`runAuthorizedAction`, the shared `privateQueueActions.runMutation`) — so the POST
// this test reads off `request` is the request a real phone makes. The DOM is `helpers/mr-dom-shim.js`
// with a real HTML→node parse, so the click target IS the node the module's own markup produced.
//
// The page holds NO `QueueRemoteSend`: the hub's client authenticates with `_ctmState.token`, which is
// absent on a phone reached through the hub or the relay, so the phone leg must not go near it (the
// module falls back to it only when a caller passes no `request`).
//
// Tier: unit. No port, no process, no browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { makeElement, parseHtmlFragment } = require('./helpers/mr-dom-shim');

const phoneAsks = require('../public/m/owner-asks.js');

const BOX = 'instance-box-0002';
const SESSION = 'sess-question-1';
const KEY = BOX + '/question:q1';
const QUEUE_SEND_PATH = '/api/sessions/' + SESSION + '/queue-send';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** The ask the server sends for a converted EM question: `reply` in its actions, and the dialog's own
 *  options, in the dialog's own order. */
function questionAsk(overrides) {
  return Object.assign({
    id: 'question:q1', kind: 'question', machine: BOX, machineName: 'box-beta', sessionId: SESSION,
    sessionLabel: 'lane 1', title: 'Which arm?', detail: 'Run which arm of the comparison?',
    options: ['Owner-only', 'Lead-only'], actions: ['reply', 'open'],
    createdAt: 1_700_000_000_000, ref: { questionId: 'q1' },
  }, overrides || {});
}

function mergedOf(asks) {
  return {
    at: 1_700_000_000_000,
    machines: [{ machine: BOX, machineName: 'box-beta', stale: false, derived: false, bootId: 'b1', seq: 1 }],
    asks: asks,
  };
}

// ── the doubles ────────────────────────────────────────────────────────────────────────────────────
// `mr-dom-shim`'s `closest`/`querySelector` answer class selectors and search in popped order, while the
// production code under test asks for attributes (`[data-owner-ask-reply-send]`) and expects the FIRST
// match in document order. These two helpers make the parsed tree behave the way a browser's does, so
// what is asserted below is the module's behaviour and never a quirk of the double.

function selectorMatcher(selector) {
  const attr = /^\[([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:="([^"]*)")?\]$/.exec(String(selector || ''));
  if (attr) {
    return (node) => {
      const value = typeof node.getAttribute === 'function' ? node.getAttribute(attr[1]) : null;
      return value !== null && value !== undefined && (attr[2] === undefined || value === attr[2]);
    };
  }
  const cls = /^\.([A-Za-z0-9_-]+)$/.exec(String(selector || ''));
  if (cls) return (node) => String(node.className || '').split(/\s+/).includes(cls[1]);
  return () => false;
}

function bindDom(root) {
  const walk = (node) => {
    // `mr-dom-shim` nodes have `getAttribute`/`setAttribute` but no `removeAttribute`, and the production
    // reply row CLEARS its Send button's `aria-disabled` that way (`_oacSyncReplyDraft`). A browser has it,
    // so this overlay completes the double: a locally-touched attribute wins over the parsed one, `null`
    // meaning "removed" — exactly `setAttribute`/`removeAttribute`/`getAttribute` semantics.
    if (typeof node.getAttribute === 'function') {
      const parsedGet = node.getAttribute;
      const local = Object.create(null);
      node.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(local, name) ? local[name] : parsedGet.call(node, name));
      node.setAttribute = (name, value) => { local[name] = String(value); };
      node.removeAttribute = (name) => { local[name] = null; };
    }
    node.closest = (selector) => {
      const match = selectorMatcher(selector);
      for (let at = node; at; at = at.parentNode) if (match(at)) return at;
      return null;
    };
    node.querySelectorAll = (selector) => {
      const match = selectorMatcher(selector);
      const out = [];
      const visit = (one) => { for (const child of one.children || []) { if (match(child)) out.push(child); visit(child); } };
      visit(node);
      return out;
    };
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
    for (const child of node.children || []) walk(child);
  };
  walk(root);
}

/** A host whose `innerHTML` really parses: the module writes markup, and the click below is dispatched on
 *  the node that markup produced. */
function parsingHost() {
  const node = makeElement('div');
  node.hidden = true;
  let raw = '';
  Object.defineProperty(node, 'innerHTML', {
    configurable: true,
    get() { return raw; },
    set(value) {
      raw = String(value == null ? '' : value);
      node.children.length = 0;
      for (const child of parseHtmlFragment(raw)) { child.parentNode = node; node.children.push(child); }
      bindDom(node);
    },
  });
  return node;
}

/** A document double: the page-level listeners (the visibility re-read and the reply field's `input`). */
function fakeDoc() {
  const listeners = [];
  return {
    hidden: false, visibilityState: 'visible', listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    getElementById: () => null,
    fire(type, event) { for (const listener of listeners) if (listener.type === type) listener.fn(event); },
  };
}

/** The app's `api()`: records every call; the owner-ask read is answered with the merged set, and the
 *  queue-send route with the payload the REAL route answers a delivered send with
 *  (lib/api/session-queue-send.js:204) — the phone's `api()` resolves a 2xx body and throws otherwise.
 *  A `sendStatus` makes it answer the way `api()` does for a refusal: a throw carrying the parsed body. */
function fakeRequest(payload, sendStatus) {
  const calls = [];
  const request = async (requestPath, options) => {
    calls.push({ path: requestPath, options: options });
    if (String(requestPath).indexOf('/queue-send') === -1) return payload;
    if (sendStatus && sendStatus >= 400) {
      const body = { ok: false, code: 'target_not_ready', reason: 'session_asleep' };
      throw Object.assign(new Error('HTTP ' + sendStatus), { status: sendStatus, payload: body });
    }
    const txnId = options && options.body && options.body.txnId;
    return { ok: true, txnId: txnId, delivered: true, deliveredAt: 1, duplicate: false };
  };
  return {
    calls,
    /** Every call that was the reply SEND — the one route this file is about. */
    posts: () => calls.filter((call) => String(call.path).indexOf('/queue-send') !== -1),
    request,
  };
}

/** The phone's authorized-mutation runner (app.js:1362 → `privateQueueActions.runMutation`): it runs the
 *  action it was handed and records the WHOLE argument list. The passkey step-up was removed from owner
 *  actions (private-queue-actions.js `runMutation(action, options)` takes no step-up config),
 *  so the phone's one-tap send hands it the action ALONE — this records exactly that, to pin it. */
function fakeRunner() {
  const runs = [];
  return {
    runs,
    runAuthorizedAction: async (...args) => { runs.push({ args: args }); return await args[0](); },
  };
}

function clickOn(node) {
  return { target: node, preventDefault() {}, defaultPrevented: true };
}

/** Mount the phone view over one question and OPEN the list (the pill's own tap), so its card — and the
 *  reply row inside it — is really in the host. Installed exactly the way app.js:1362 installs it: the
 *  ONE authenticated request path plus the authorized-mutation runner, and NO `QueueRemoteSend` anywhere. */
async function mountQuestion(ask, sendStatus) {
  const host = parsingHost();
  const doc = fakeDoc();
  const api = fakeRequest(mergedOf([ask || questionAsk()]), sendStatus);
  const runner = fakeRunner();
  const view = phoneAsks.install({
    request: api.request, runAuthorizedAction: runner.runAuthorizedAction, container: () => host, document: doc,
  });
  await view.refresh();
  const pill = host.querySelector('[data-owner-ask-pill]');
  assert.ok(pill, 'the phone drew the pill');
  await view.handleClick(clickOn(pill));
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/question:q1"/, 'the list is open and holds the question');
  return { host, doc, api, runner, view };
}

/** The one reply-send call, and its parsed JSON body. */
function sentBody(api) {
  const posts = api.posts();
  assert.equal(posts.length, 1, 'exactly one queue-send call');
  assert.equal(posts[0].path, QUEUE_SEND_PATH, 'the send went to the session queue-send route: ' + posts[0].path);
  assert.equal(posts[0].options.method, 'POST');
  return posts[0].options.body;
}

// ── the reply row is drawn (the premise both cases rest on) ────────────────────────────────────────

test('an open question card draws the reply field, its Send and one button per dialog option', async () => {
  const { host } = await mountQuestion();
  assert.match(host.innerHTML, /data-owner-ask-reply="instance-box-0002\/question:q1"/);
  assert.match(host.innerHTML, /data-owner-ask-reply-input="instance-box-0002\/question:q1"/);
  assert.match(host.innerHTML, /<button type="button" class="owner-ask-action" data-owner-ask-reply-send="instance-box-0002\/question:q1"[^>]*>Send to lane 1</);
  for (const label of ['Owner-only', 'Lead-only']) {
    assert.match(host.innerHTML, new RegExp('<button type="button" class="owner-ask-action" data-owner-ask-reply-option="' + label
      + '" data-owner-ask-reply-send="instance-box-0002\\/question:q1"'), label + ': the dialog option is a button');
  }
});

// ── one tap on an option answers the question ───────────────────────────────────────────────

test('a tap on the second dialog OPTION posts THAT label into the session — and never expands the card', async () => {
  const { host, api, runner, view } = await mountQuestion();
  const option = host.querySelector('[data-owner-ask-reply-option="Lead-only"]');
  assert.ok(option, 'the Lead-only option button is on the card');

  const outcome = await view.handleClick(clickOn(option));
  await flush();
  await flush();

  assert.equal(outcome.action, 'reply', 'the phone routed the tap to the core reply controller, not its prose toggle');
  const body = sentBody(api);
  assert.equal(body.text, 'Lead-only', 'the option’s own label is the answer');
  assert.deepEqual(body.images, [], 'a reply carries no images');
  assert.equal(body.includeEnter, true, 'the answer is submitted, exactly as the desktop sends it');
  assert.match(body.txnId, /^[A-Za-z0-9:_-]{1,80}$/, 'the route’s own txnId contract (lib/api/session-queue-send.js:36): ' + body.txnId);
  assert.equal(runner.runs.length, 1, 'the send went through the phone’s authorized-mutation runner');
  // One tap, no ceremony: the passkey step-up was removed from owner actions, so the runner is
  // handed the action ALONE (private-queue-actions.js `runMutation(action, options)`), never a step-up config.
  assert.equal(runner.runs[0].args.length, 1, 'the one-tap send hands the runner the action alone — no passkey step-up config');
  assert.equal(typeof runner.runs[0].args[0], 'function', 'and that one argument is the action itself');
  // Nothing anywhere in the phone leg reaches for the hub's bearer-token client.
  assert.equal(typeof globalThis.QueueRemoteSend, 'undefined', 'the phone page holds no QueueRemoteSend');
  assert.equal(api.posts()[0].path.indexOf('token='), -1, 'and no token rides the URL');
  // The prose toggle the tap used to hit: the item must NOT have become an expanded card.
  const item = host.querySelector('[data-owner-ask-item="instance-box-0002/question:q1"]');
  assert.equal(String(item.className).includes('owner-ask-expanded'), false, 'the card did not toggle expanded');
  assert.match(host.innerHTML, /data-owner-ask-reply-sent="1"/, 'the row now says it was sent');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-reply-input=/, 'and the field is gone');
});

test('the FIRST dialog option posts its own label — the option’s label travels, not the field', async () => {
  const { host, api, view } = await mountQuestion();
  const option = host.querySelector('[data-owner-ask-reply-option="Owner-only"]');
  await view.handleClick(clickOn(option));
  await flush();
  await flush();
  assert.equal(sentBody(api).text, 'Owner-only');
});

// ── a typed answer reaches the Send button ────────────────────────────────────────────

test('a typed answer is captured by the page and its Send posts exactly that text', async () => {
  const { host, doc, api, view } = await mountQuestion();
  const input = host.querySelector('[data-owner-ask-reply-input="instance-box-0002/question:q1"]');
  assert.ok(input, 'the reply field is on the card');

  input.value = 'Run the paired arm';
  doc.fire('input', { target: input });

  const send = host.querySelectorAll('[data-owner-ask-reply-send="instance-box-0002/question:q1"]')
    .filter((node) => node.getAttribute('data-owner-ask-reply-option') === null)[0];
  assert.ok(send, 'the Send button is the reply-send control with no dialog option');
  assert.equal(send.getAttribute('aria-disabled'), null, 'typing clears the empty-field aria-disabled in place');

  const outcome = await view.handleClick(clickOn(send));
  await flush();
  await flush();

  assert.equal(outcome.action, 'reply');
  assert.equal(sentBody(api).text, 'Run the paired arm');
  assert.match(host.innerHTML, /data-owner-ask-reply-sent="1"/);
});

test('two sends mint two different txnIds — the route dedupes on it, so a repeat must be a new one', async () => {
  // The row survives a REFUSED send (a delivered one is replaced by "Sent to …"), so this drives the two
  // taps the way a retrying owner does — and each must carry its own txnId or the route would answer the
  // second one `duplicate` and write nothing (lib/api/session-queue-send.js:21-22).
  const { host, api, view } = await mountQuestion(undefined, 409);
  await view.handleClick(clickOn(host.querySelector('[data-owner-ask-reply-option="Owner-only"]')));
  await flush();
  await flush();
  const first = sentBody(api).txnId;
  await view.handleClick(clickOn(host.querySelector('[data-owner-ask-reply-option="Lead-only"]')));
  await flush();
  await flush();
  const posts = api.posts();
  assert.equal(posts.length, 2, 'one POST per tap');
  assert.notEqual(posts[1].options.body.txnId, first, 'a second send is not the first one’s txnId');
});

test('an empty field posts nothing — the tap is refused, never silently ignored', async () => {
  const { host, api, view } = await mountQuestion();
  const send = host.querySelectorAll('[data-owner-ask-reply-send="instance-box-0002/question:q1"]')
    .filter((node) => node.getAttribute('data-owner-ask-reply-option') === null)[0];
  assert.equal(send.getAttribute('aria-disabled'), 'true', 'an empty field’s Send is inert from the first paint');

  const outcome = await view.handleClick(clickOn(send));
  await flush();

  assert.equal(outcome.action, 'reply', 'still the reply controller’s event');
  assert.equal(api.posts().length, 0, 'nothing was posted');
  // The ask-first change removed the card’s persistent "type an answer first" line — Send
  // is already `aria-disabled` on an empty draft, so the label no longer carries a reason sentence.
  assert.doesNotMatch(host.innerHTML, /type an answer first/, 'no persistent empty-draft line on the card');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-reason="1"/, 'and no reason line on the row');
  // The ask-first change also keeps that text out of the
  // inbox markup for every ask, ON TAP too: the Send button is already `aria-disabled`, so nothing is
  // drawn — the same contract tests/phone-owner-ask-cards.test.js pins.
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-notice/, 'no notice box is drawn on the tap');
});

// ── the draft survives a repaint (the controller owns the row's state) ─────────────────────────────

test('a refused send keeps the typed answer on the row, with the phone’s plain reason', async () => {
  const { host, doc, api, view } = await mountQuestion(undefined, 409);

  const input = host.querySelector('[data-owner-ask-reply-input="instance-box-0002/question:q1"]');
  input.value = 'Run the paired arm';
  doc.fire('input', { target: input });
  await view.handleClick(clickOn(host.querySelectorAll('[data-owner-ask-reply-send="instance-box-0002/question:q1"]')
    .filter((node) => node.getAttribute('data-owner-ask-reply-option') === null)[0]));
  await flush();
  await flush();

  assert.equal(sentBody(api).text, 'Run the paired arm', 'the refusal is a real POST, not a missing leg');
  // The row was re-rendered from the controller's own state: the draft is back IN the field, never lost,
  // and the sentence is the phone's own — the raw code never reaches the owner.
  assert.match(host.innerHTML, /data-owner-ask-reply-input="instance-box-0002\/question:q1"[^>]*value="Run the paired arm"/);
  assert.match(host.innerHTML, /the session is not ready to take it/, 'the row says why, in words');
  assert.doesNotMatch(host.innerHTML, /target_not_ready/, 'never the bare code');
  assert.match(host.innerHTML, /data-owner-ask-reply="instance-box-0002\/question:q1"/, 'the row is still there');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-reply-sent="1"/, 'a refused send is not a sent row');
});

// ── the delivered answer is PERSISTED ───────────────────────────────────────────

test('a reply POST names the question row and the phone surface, so the box records the answer', async () => {
  const { host, api, view } = await mountQuestion();
  await view.handleClick(clickOn(host.querySelector('[data-owner-ask-reply-option="Owner-only"]')));
  await flush();
  await flush();
  const body = sentBody(api);
  assert.equal(body.ownerAskId, 'q1', 'the send names the owner-question row it answers (ref.questionId)');
  assert.equal(body.ownerAskVia, 'phone', 'and the surface it came from');
});

test('an ask that is NOT a question carries no owner-ask fields — the body is unchanged', async () => {
  const approval = { id: 'approval:a1', kind: 'approval', machine: BOX, machineName: 'box-beta', sessionId: SESSION, actions: ['reply'], title: 'Allow?', createdAt: 1_700_000_000_000 };
  // Its OWN mount: mountQuestion() asserts a `question:q1` item, and this ask is deliberately not one.
  const host = parsingHost();
  const doc = fakeDoc();
  const api = fakeRequest(mergedOf([approval]));
  const view = phoneAsks.install({
    request: api.request, runAuthorizedAction: fakeRunner().runAuthorizedAction, container: () => host, document: doc,
  });
  await view.refresh();
  await view.handleClick(clickOn(host.querySelector('[data-owner-ask-pill]')));
  const send = host.querySelectorAll('[data-owner-ask-reply-send="' + BOX + '/approval:a1"]')
    .filter((node) => node.getAttribute('data-owner-ask-reply-option') === null)[0];
  assert.ok(send, 'the non-question reply row still draws');
  const input = host.querySelector('[data-owner-ask-reply-input="' + BOX + '/approval:a1"]');
  input.value = 'yes';
  doc.fire('input', { target: input });
  await view.handleClick(clickOn(send));
  await flush();
  await flush();
  const body = sentBody(api);
  assert.equal(body.ownerAskId, undefined, 'no owner-question row id rides a non-question send');
  assert.equal(body.ownerAskVia, undefined, 'and no surface field either');
});

test('a FRESH render from the READ alone shows "Sent to <session>: <answer>" (no client memory)', async () => {
  // The delivered answer is on the ask's own row (`answerText`), so a reload — a brand-new mount with no
  // controller state — draws the sent row instead of the empty reply field. The row stays `open`.
  const answered = questionAsk({ answerText: 'Owner-only', answeredAt: 1_700_000_500_000, answeredVia: 'phone' });
  const { host } = await mountQuestion(answered);
  assert.match(host.innerHTML, /data-owner-ask-reply-sent="1"/, 'the card says the answer was sent');
  assert.match(host.innerHTML, /Sent to lane 1: Owner-only/, 'and shows what was sent, from the read');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-reply-input=/, 'the empty reply field is gone');
});

test('an unanswered question draws the field exactly as before (no answerText)', async () => {
  const { host } = await mountQuestion();
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-reply-sent="1"/, 'nothing is marked sent');
  assert.match(host.innerHTML, /data-owner-ask-reply-input="instance-box-0002\/question:q1"/, 'the field is drawn');
});
