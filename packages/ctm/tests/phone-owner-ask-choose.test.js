'use strict';

// @test-inputs: ../public/m/owner-asks.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-outcome.js ../public/js/core/owner-asks-cards.js ../public/m/index.html ../public/index.html

// A `choice` card's option tap must SEND the option the owner tapped. The phone's click handler never read
// `data-owner-ask-value` / `data-owner-ask-fingerprint` off a choice button, so `decideOwnerAsk` refused the
// `choose` with `invalid_request` locally and no request ever left the phone. One shared reader
// (`ownerAskButtonRequest`) feeds both surfaces; the renderer refuses to draw a button that could not post;
// and a refused answer is remembered so the next render says so instead of redrawing the same dead button.
//
// Tier: unit. Pure renders, hand-written DOM doubles and the modules' own click dispatchers — no port, no
// process, no browser (jsdom is not a dependency of this project; the doubles below expose only what the
// modules touch). Modelled on tests/phone-owner-asks.test.js (the phone harness) and
// tests/owner-asks-inbox.02.test.js (the desktop panel harness), whose helpers are reused rather than
// reinvented.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const phone = require('../public/m/owner-asks.js');
const core = require('../public/js/core/owner-asks-inbox.js');
const cards = require('../public/js/core/owner-asks-cards.js');
const outcome = require('../public/js/core/owner-asks-outcome.js');

// A choice ask, in shape — the kind the owner taps on a coordinator box (two trust menus).
const MACHINE = 'ctm-box-a-3456-23000e';
const MACHINE_NAME = 'box-a';
const ASK_ID = 'choice:00000000-0000-4000-8000-000000000001';
const SESSION = '00000000-0000-4000-8000-000000000001';
const FINGERPRINT = '00000001';
const NOW = 1_700_000_000_000;

function liveAsk(overrides) {
  return Object.assign({
    id: ASK_ID, kind: 'choice', machine: MACHINE, machineName: MACHINE_NAME, sessionId: SESSION,
    sessionLabel: 'demo', title: 'Hook permissions need review', detail: '', createdAt: NOW, expiresAt: null,
    actions: ['choose', 'open'],
    choice: {
      fingerprint: FINGERPRINT, title: '',
      options: [
        { value: '1', label: 'Review hooks' },
        { value: '2', label: 'Trust all and continue' },
        { value: '3', label: "Continue without trusting (hooks won't run)" },
      ],
    },
    ref: {},
  }, overrides || {});
}

function mergedOf(asks) {
  return {
    at: NOW,
    machines: [{ machine: MACHINE, machineName: MACHINE_NAME, stale: false, derived: false, bootId: 'b0', seq: 1 }],
    asks: asks,
  };
}

/** A host element: the phone module writes `innerHTML` and installs its ONE listener (phone harness). */
function fakeHost() {
  const listeners = [];
  return {
    innerHTML: '', hidden: true, listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    querySelectorAll: () => [],
    fire(type, event) { for (const listener of listeners) if (listener.type === type) listener.fn(event); },
  };
}

/** A rendered node the phone dispatcher can climb: attributes plus the `disabled` it toggles. */
function nodeWith(attrs) {
  const node = {
    attrs: Object.assign({}, attrs), disabled: false, parentNode: null,
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
  };
  return node;
}

function clickOn(node) {
  return { target: node, preventDefault() {}, defaultPrevented: true };
}

/** The no-HTTP error shape app.js's api() throws: a status and the parsed body. */
function httpError(status, payload) {
  const error = new Error('HTTP ' + status);
  error.status = status;
  error.payload = payload;
  return error;
}

/** The phone's request double: records every (path, options) and answers through `handler`. */
function fakeRequest(handler) {
  const calls = [];
  const request = async (requestPath, options) => {
    calls.push({ path: requestPath, options: options });
    return handler(requestPath, options);
  };
  return { request, calls };
}

// --- the desktop panel harness (owner-asks-inbox.02.test.js style) -------------------------------

function fakeEl(tag) {
  const el = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [],
    setAttribute(name, value) { el.attrs[name] = value; },
    getAttribute(name) { return name in el.attrs ? el.attrs[name] : null; },
    appendChild(child) { el.children.push(child); return child; },
    addEventListener(type, fn) { el.handlers.push({ type, fn }); },
    closest() { return null; },
    fire(type, event) { for (const handler of el.handlers) if (handler.type === type) handler.fn(event); },
  };
  return el;
}

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url: url, options: options });
    return handler(url, options);
  };
  impl.calls = calls;
  return impl;
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status: status, json: async () => body };
}

/** A click on a decision button: `attrs` are the `data-owner-ask-*` attributes the button carries. */
function attrClickEvent(attrs, text) {
  const node = {
    disabled: false,
    textContent: text === undefined ? '' : text,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  return {
    node,
    preventDefault() {},
    target: { closest: (selector) => (selector === '[data-owner-ask-decision]' ? node : null) },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const countOf = (html, needle) => String(html).split(needle).length - 1;

/**
 * The attributes of the `<button>` whose `data-owner-ask-value` is `value` — read off REAL rendered
 * markup, so the test proves the renderer wrote them rather than trusting a hand-made node.
 */
function attrsOfButton(html, value) {
  const tag = (String(html).match(new RegExp('<button[^>]*data-owner-ask-value="' + value + '"[^>]*>')) || [])[0];
  assert.ok(tag, 'the renderer drew an option button for value ' + value);
  const attrs = {};
  for (const match of tag.matchAll(/(data-owner-ask-[a-z-]+)="([^"]*)"/g)) attrs[match[1]] = match[2];
  return attrs;
}

// Every surface read in a test starts from a clean unanswerable mark (the mark is per-page module state). Guarded so
// that at BASE (before the mark exists) each test still reaches its own assertion instead of a hook failure.
beforeEach(() => {
  if (typeof cards._resetOwnerAskChoiceUnanswerable === 'function') cards._resetOwnerAskChoiceUnanswerable();
});

// =============================================================================================
// The phone tap posts the option it carries
// =============================================================================================

test('a phone tap on option 2 posts exactly the five-field choose body', async () => {
  const host = fakeHost();
  const { request, calls } = fakeRequest((p) => (p === phone.DECIDE_PATH
    ? { ok: true, state: 'resolved' }
    : mergedOf([liveAsk()])));
  const view = phone.createOwnerAskView({ request, container: () => host, openSession: () => {} });
  await view.refresh();
  // The renderer wrote the option onto the phone DOM (the phone renders through the core module).
  const attrs = attrsOfButton(host.innerHTML, '2');
  const tapped = await view.handleClick(clickOn(nodeWith(attrs)));
  assert.equal(tapped.action, 'decide');
  const posts = calls.filter((call) => call.path === phone.DECIDE_PATH);
  assert.equal(posts.length, 1, 'exactly one POST leaves the phone');
  assert.equal(JSON.stringify(posts[0].options.body),
    '{"machine":"' + MACHINE + '","id":"' + ASK_ID + '","decision":"choose","value":"2","fingerprint":"' + FINGERPRINT + '"}',
    'the five fields and nothing else — no ttlSec, no always');
});

// =============================================================================================
// The answer lands and the card goes; a moved menu keeps it
// =============================================================================================

test('a 200 hides the card; a 409 choice_stale keeps it with the menu-changed sentence', async () => {
  // The answer LANDED: the card leaves this page until a frame confirms it (decided, never re-rendered).
  const landedHost = fakeHost();
  const landed = fakeRequest((p) => (p === phone.DECIDE_PATH
    ? { ok: true, state: 'resolved' }
    : mergedOf([liveAsk()])));
  const landedView = phone.createOwnerAskView({ request: landed.request, container: () => landedHost, openSession: () => {} });
  await landedView.refresh();
  await landedView.handleClick(clickOn(nodeWith(attrsOfButton(landedHost.innerHTML, '2'))));
  assert.doesNotMatch(landedHost.innerHTML, /data-owner-ask-item=/, 'a 200 removes the item');

  // The menu MOVED under the button: the ask is still open, so the card stays and says why.
  const staleHost = fakeHost();
  const stale = fakeRequest((p) => {
    if (p === phone.DECIDE_PATH) throw httpError(409, { ok: false, error: 'choice_stale' });
    return mergedOf([liveAsk()]);
  });
  const staleView = phone.createOwnerAskView({ request: stale.request, container: () => staleHost, openSession: () => {} });
  await staleView.refresh();
  await staleView.handleClick(clickOn(nodeWith(attrsOfButton(staleHost.innerHTML, '2'))));
  assert.match(staleHost.innerHTML, /data-owner-ask-item="/, 'a 409 choice_stale keeps the item');
  assert.match(staleHost.innerHTML, /Menu changed — open the session to answer/);
});

// =============================================================================================
// One shared reader: the same button, byte-equal bodies on both surfaces
// =============================================================================================

test('the same rendered choice button posts the byte-equal body through both handlers', async () => {
  const merged = mergedOf([liveAsk()]);
  const attrs = attrsOfButton(core.renderOwnerAskInbox(merged, {}), '2');

  // Phone: the view's own click dispatcher over the shared node.
  const phoneHost = fakeHost();
  const phoneReq = fakeRequest(() => ({ ok: true, state: 'resolved' }));
  const phoneView = phone.createOwnerAskView({ request: phoneReq.request, container: () => phoneHost, openSession: () => {} });
  await phoneView.refresh();
  await phoneView.handleClick(clickOn(nodeWith(attrs)));
  const phonePosts = phoneReq.calls.filter((call) => call.path === phone.DECIDE_PATH);
  assert.equal(phonePosts.length, 1);
  const phoneBody = JSON.stringify(phonePosts[0].options.body);

  // Desktop: the popover panel's own click handler over the SAME attributes.
  const panel = fakeEl('div');
  const desktopFetch = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'resolved' }));
  core.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => merged, fetchImpl: desktopFetch,
    now: () => NOW, notify: () => {}, isOutcomeView: () => false, isViewing: () => false,
  }).sync();
  panel.fire('click', attrClickEvent(attrs, '2. Trust all and continue'));
  await flush();
  await flush();
  const desktopPosts = desktopFetch.calls.filter((call) => call.url === phone.DECIDE_PATH);
  assert.equal(desktopPosts.length, 1);
  const desktopBody = desktopPosts[0].options.body;

  assert.equal(phoneBody, desktopBody, 'one shared reader means one body, byte for byte');
  assert.equal(phoneBody, '{"machine":"' + MACHINE + '","id":"' + ASK_ID
    + '","decision":"choose","value":"2","fingerprint":"' + FINGERPRINT + '"}');
});

test('source check: neither click handler reads a decision attribute by hand any more', () => {
  const files = ['../public/m/owner-asks.js', '../public/js/core/owner-asks-inbox.js'];
  const banned = [
    "getAttribute('data-owner-ask-value')",
    "getAttribute('data-owner-ask-ttl')",
    "getAttribute('data-owner-ask-always')",
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    for (const needle of banned) {
      assert.equal(source.includes(needle), false, file + ' still reads ' + needle + ' by hand');
    }
  }
  // The one allowed exception: the Dismiss/hide path reads the fingerprint to name what it hides.
  const phoneSource = fs.readFileSync(path.join(__dirname, '../public/m/owner-asks.js'), 'utf8');
  for (const line of phoneSource.split('\n')) {
    if (!line.includes("getAttribute('data-owner-ask-fingerprint')")) continue;
    assert.match(line, /hide/, 'only the Dismiss/hide path reads the fingerprint directly: ' + line.trim());
  }
  assert.equal(typeof cards.ownerAskButtonRequest, 'function', 'the shared reader is exported');
  assert.match(cards.ownerAskButtonRequest.toString(), /data-owner-ask-value/,
    'the attribute names live in the one reader');
});

// =============================================================================================
// A card that cannot be answered draws no answer buttons, with a reason
// =============================================================================================

test('a choice ask with no option values renders no choose button, one reason line and Go to session', () => {
  const noValues = liveAsk({
    id: 'choice:no-values',
    choice: { fingerprint: FINGERPRINT, title: '', options: [{ value: '', label: 'One' }, { value: '  ', label: 'Two' }] },
  });
  const payload = mergedOf([noValues]);
  for (const [label, html] of [
    ['phone', phone.renderOwnerAskHost(payload, { expanded: true }).html],
    ['desktop', core.renderOwnerAskInbox(payload, {})],
  ]) {
    assert.equal(countOf(html, 'data-owner-ask-decision="choose"'), 0, label + ': no answer button');
    assert.equal(countOf(html, "This menu can't be answered from here."), 1, label + ': exactly one reason line');
    assert.match(html, /data-owner-ask-reason="1"/, label + ': the reason line is the shared one');
    assert.match(html, /data-owner-ask-open=/, label + ': Go to session is kept');
  }
});

test('a choice ask with no machine id renders no choose button and the reason line', () => {
  // The shared item renderer, which both surfaces call.
  const esc = (value) => String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const html = cards.ownerAskItemHtml(liveAsk({ machine: '' }), 'live', esc, {}, {});
  assert.equal(countOf(html, 'data-owner-ask-decision="choose"'), 0, 'no answer button without a machine');
  assert.equal(countOf(html, "This menu can't be answered from here."), 1);
  assert.match(html, /data-owner-ask-open=/, 'Go to session is kept');
});

// =============================================================================================
// A `not_decidable` refusal is remembered (same fingerprint), cleared by a new menu
// =============================================================================================

test('after a 400 not_decidable the next render shows the reason; a new fingerprint returns the options', async () => {
  const host = fakeHost();
  let payload = mergedOf([liveAsk()]);
  const { request } = fakeRequest((p) => {
    if (p === phone.DECIDE_PATH) throw httpError(400, { ok: false, error: 'not_decidable' });
    return payload;
  });
  const view = phone.createOwnerAskView({ request, container: () => host, openSession: () => {} });
  await view.refresh();
  assert.equal(countOf(host.innerHTML, 'data-owner-ask-decision="choose"'), 3, 'the options draw first');
  await view.handleClick(clickOn(nodeWith(attrsOfButton(host.innerHTML, '2'))));
  assert.equal(countOf(host.innerHTML, 'data-owner-ask-decision="choose"'), 0, 'the refusal is remembered');
  assert.equal(countOf(host.innerHTML, "This menu can't be answered from here."), 1);
  assert.match(host.innerHTML, /data-owner-ask-open=/, 'Go to session is kept');

  // A NEW menu (new fingerprint) under the same ask key shows its options again.
  payload = mergedOf([liveAsk({ choice: { fingerprint: 'aaaaaaaa', title: '', options: [{ value: '1', label: 'Only' }] } })]);
  await view.refresh();
  assert.equal(countOf(host.innerHTML, 'data-owner-ask-decision="choose"'), 1, 'a new fingerprint un-marks the ask');
});

test('the desktop remembers a not_decidable refusal the same way', async () => {
  const panel = fakeEl('div');
  let payload = mergedOf([liveAsk()]);
  const fetches = fakeFetch(async () => jsonResponse(400, { ok: false, error: 'not_decidable' }));
  const mount = core.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => payload, fetchImpl: fetches,
    now: () => NOW, notify: () => {}, isViewing: () => false,
  });
  mount.sync();
  panel.fire('click', attrClickEvent({
    'data-owner-ask-decision': 'choose', 'data-owner-ask-machine': MACHINE, 'data-owner-ask-id': ASK_ID,
    'data-owner-ask-value': '2', 'data-owner-ask-fingerprint': FINGERPRINT,
  }, '2. Trust all and continue'));
  await flush();
  await flush();
  assert.equal(countOf(panel.innerHTML, 'data-owner-ask-decision="choose"'), 0, 'the desktop marks it too');
  assert.equal(countOf(panel.innerHTML, "This menu can't be answered from here."), 1);
  assert.match(panel.innerHTML, /data-owner-ask-open=/, 'Go to session is kept');
});

// =============================================================================================
// "Refresh" only when a refresh fixes it
// =============================================================================================

test('invalid_request never says Refresh; no_fetch / not_installed still do', () => {
  const textOf = (code) => outcome.ownerAskOutcomeText(liveAsk(), { status: 0, ok: false, body: { error: code } }, {}).text;
  assert.equal(textOf('invalid_request'), "Couldn't send your answer: this card can't be answered from here — open the session.");
  assert.doesNotMatch(textOf('invalid_request'), /Refresh/, 'a refresh cannot fix a card that cannot be answered here');
  assert.equal(textOf('no_fetch'), "Couldn't send your answer: this page can't send it right now. Refresh the page.");
  assert.equal(textOf('not_installed'), "Couldn't send your answer: the page isn't ready. Refresh the page.");
});

test('the phone literal for a card with no machine id drops "Refresh" too', async () => {
  const host = fakeHost();
  const { request, calls } = fakeRequest(() => mergedOf([liveAsk()]));
  const view = phone.createOwnerAskView({ request, container: () => host, openSession: () => {} });
  await view.refresh();
  const tapped = await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-decision': 'allow' })));
  assert.equal(tapped.action, 'none');
  assert.equal(calls.filter((call) => call.path === phone.DECIDE_PATH).length, 0, 'nothing was posted');
  assert.doesNotMatch(host.innerHTML, /Refresh/, 'the phone literal no longer promises a refresh');
  assert.match(host.innerHTML, /couldn't send your answer: this card can't be answered from here — open the session\./i);
});
