'use strict';
// @test-inputs: ../lib/owner-asks-decide.js ../lib/program/owner-auth.js ../public/js/core/owner-asks-outcome.js

// The PRODUCTION owner gate, on the
// production request shape. Every other decide test injects a passing `ownerAuthOf`
// (tests/owner-asks-allow-effect.test.js:72), so the real predicate only ran for unauthenticated and
// smuggled-header requests (tests/owner-asks-auth-pairing.test.js). This file is the missing case: the
// owner's OWN page on the hub — an authenticated, loopback request with NO desktop-browser cookie and
// NO owner-assert header — the exact request shape a real click on that page produces.
//
// The desktop UI offers NO
// pairing prompt — an owner-gate refusal shows the one neutral line with no action, and a gate-refused
// click claims the local proof once and retries. The "Pair now" toast
// and its pair-browser link were removed from this surface; the
// server-side presence machinery is untouched.
//
// Two facts, both against real modules, never a re-spelling:
//   1. the route (lib/owner-asks-decide.js, built with the REAL lib/program/owner-auth.js `ownerAuthOf`)
//      refuses that request with 403 and a body carrying the gate's own `code`;
//   2. the card (public/js/core/owner-asks-outcome.js `ownerAskOutcomeText`) turns that body into ONE
//      neutral line, "Approve this on your phone or type your go in the session." with `action: null`
//      and marks the outcome `ownerGate`.
//
// Stale mode: (1) asserts `isOwnerGateRefusal(body)` and the known code, not a client regex, and (2)
// asserts the neutral line — so a NEW gate refusal code still passes while a re-render to the raw-code
// sentence (or to a pairing link) fails. No server, no port, no db.
//
// The same file also pins what the inbox DOES with that refusal: after one gate
// refusal every decision control stays ENABLED and carries the neutral line as its tooltip, clicking one
// claims the local proof once (window.DesktopOwnerAccess.claimLocalBrowser) and re-posts the same
// decision when claimed — otherwise it shows the neutral line with no action — Dismiss/Go to session are
// untouched, and a claimed re-post that lands clears the state. That needs a mounted panel, which is a
// hand-written DOM double here — still no server, no port and no db.

const test = require('node:test');
const assert = require('node:assert/strict');

const { ownerAuthOf } = require('../lib/program/owner-auth');
const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const { ownerAskOutcomeText } = require('../public/js/core/owner-asks-outcome.js');
const { isOwnerGateRefusal } = require('../public/js/core/grant-failure-text.js');

const NOW = 1_700_000_000_000;
const flush = () => new Promise((resolve) => setImmediate(resolve));

// The spec constant, verbatim.
const OWNER_GATE_TEXT = 'Approve this on your phone or type your go in the session.';

const DECIDE = '/api/owner-asks/decide';
const SELF = 'hub-a';

/**
 * The owner's own page on the hub: an authenticated LOOPBACK request from the auth context, with no
 * desktop-browser credential cookie and no owner-assert header. `source: 'loopback'` is the local
 * browser leg the auth wall stamps; it is not itself owner proof (owner-auth.js:268-276).
 */
function productionRequest() {
  return { method: 'POST', url: DECIDE, headers: {}, ctmAuth: { authenticated: true, isLoopback: true, source: 'loopback' } };
}

/** The real decider with the REAL gate; every other seam is a fake the gate never reaches. */
function productionDecider() {
  return createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf,
    catalog: { resolveForwardTarget: () => ({ ok: false, code: 'unknown_machine' }) },
    forwardMachineHttp: async () => { throw new Error('a gated request is never forwarded'); },
  });
}

test('the production gate refuses the owner\'s loopback, cookie-less decide and carries its code', async () => {
  const answer = await productionDecider().decide({
    req: productionRequest(),
    body: { machine: SELF, id: 'access:req-1', decision: 'allow' },
  });
  assert.equal(answer.status, 403);
  assert.equal(isOwnerGateRefusal(answer.payload), true, 'the body is recognised as the owner gate by the client predicate');
  assert.deepEqual(answer.payload, {
    ok: false,
    error: 'owner_required',
    code: 'owner_session_required',
    answeredBy: SELF,
  });
});

test('the card turns the gate refusal into one neutral line, not the raw-code sentence', () => {
  const ask = { id: 'access:req-1', kind: 'access', machine: SELF, machineName: 'hub-a' };
  const result = { ok: false, status: 403, body: { ok: false, error: 'owner_required', code: 'owner_session_required', answeredBy: SELF } };
  const outcome = ownerAskOutcomeText(ask, result, {});
  assert.equal(outcome.ownerGate, true);
  assert.equal(outcome.type, 'error');
  assert.equal(outcome.text, OWNER_GATE_TEXT);
  assert.equal(outcome.action, null);
});

test('a dismiss gate refusal gets the same neutral line, with no action', () => {
  const ask = { id: 'access:req-2', kind: 'access', machine: SELF, machineName: 'hub-a' };
  const result = { ok: false, status: 403, body: { ok: false, error: 'owner_required', code: 'owner_session_required', answeredBy: SELF } };
  const outcome = ownerAskOutcomeText(ask, result, { decision: 'dismiss' });
  assert.equal(outcome.ownerGate, true);
  assert.equal(outcome.text, OWNER_GATE_TEXT);
  assert.equal(outcome.action, null);
});

// --- What the mounted inbox does with that refusal -------------------------------------------

function domNode(tag) {
  const node = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [], children: [],
    setAttribute(name, value) { node.attrs[name] = value; },
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
    appendChild(child) { node.children.push(child); return child; },
    addEventListener(type, fn) { node.handlers.push({ type, fn }); },
    removeEventListener(type, fn) { node.handlers = node.handlers.filter((h) => h.fn !== fn); },
    closest() { return null; },
    querySelector() { return null; },
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 100 }; },
    focus() {},
    fire(type, event) { for (const handler of [...node.handlers]) if (handler.type === type) handler.fn(event); },
  };
  return node;
}

function domDoc() {
  const listeners = [];
  return {
    hidden: false, visibilityState: 'visible', title: '', head: domNode('head'), body: domNode('body'),
    documentElement: domNode('html'), createElement: domNode,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    removeEventListener(type, fn) { const i = listeners.findIndex((e) => e.type === type && e.fn === fn); if (i >= 0) listeners.splice(i, 1); },
  };
}

/** A click on a decision control, carrying exactly the attributes that control had. */
function decisionClickEvent(attrs) {
  const node = { disabled: false, getAttribute: (name) => (name in attrs ? attrs[name] : null) };
  return { node: node, preventDefault() {}, target: { closest: (selector) => (selector === '[data-owner-ask-decision]' ? node : null) } };
}

const ACCESS_ASK = {
  id: 'access:req-1', kind: 'access', machine: SELF, machineName: 'hub-a', sessionId: '', sessionLabel: 'lane 1',
  title: 'lane 1 wants exec on hub-a', detail: 'ls', createdAt: NOW,
  actions: ['allow', 'deny', 'open'], ref: { pendingId: 'p1', callerSessionId: 'sess-1', openSessionId: 'sess-1' },
};

function mountedWith(fetches, notes, win) {
  const panel = domNode('div');
  const merged = { at: NOW, machines: [{ machine: SELF, machineName: 'hub-a', reach: 'live' }], asks: [ACCESS_ASK] };
  const mount = inbox.mountOwnerAskInbox({
    root: domNode('span'), panel: panel, doc: domDoc(), window: win || null, getMerged: () => merged,
    fetchImpl: fetches, notify: () => {}, now: () => NOW, isViewing: () => false,
    sessionOnPage: () => true,
    notifyOutcome: (item, outcome, options) => notes.push({ outcome: outcome, action: options && options.action }),
  });
  mount.sync();
  return { mount: mount, panel: panel, merged: merged };
}

/** A window double whose only job is the local-proof claim (`claimLocalBrowser`). */
function claimingWindow(claim) {
  let calls = 0;
  const win = { DesktopOwnerAccess: { claimLocalBrowser: () => { calls += 1; return Promise.resolve(claim); } } };
  win.claimCalls = () => calls;
  return win;
}

/** The rendered tag of one control, so the assertions read the REAL attributes. */
function buttonTag(html, needle) {
  const tag = (html.match(new RegExp('<button[^>]*' + needle + '[^>]*>')) || [])[0];
  assert.ok(tag, 'no rendered control matching ' + needle);
  return tag;
}

test('after a gate refusal every decision button stays enabled with the one neutral line, Dismiss/Go to session unchanged', async () => {
  const fetches = [];
  const notes = [];
  const impl = async (url, options) => { fetches.push({ url: url, options: options }); return { ok: false, status: 403, json: async () => ({ ok: false, error: 'owner_required', code: 'owner_session_required' }) }; };
  const { panel } = mountedWith(impl, notes);

  panel.fire('click', decisionClickEvent({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': SELF, 'data-owner-ask-id': 'access:req-1' }));
  await flush();
  await flush();
  assert.equal(fetches.length, 1, 'the first click posted');

  const html = panel.innerHTML;
  // A gate refusal no longer aria-disables the decisions — the browser may still be proven by a
  // later claim — but each control now carries the one neutral line as its tooltip.
  assert.doesNotMatch(buttonTag(html, 'data-owner-ask-decision="allow"'), /aria-disabled/, 'Allow stays enabled');
  assert.doesNotMatch(buttonTag(html, 'data-owner-ask-decision="deny"'), /aria-disabled/, 'Deny stays enabled');
  assert.match(buttonTag(html, 'data-owner-ask-decision="allow"'), /title="Approve this on your phone or type your go in the session\."/, 'Allow tooltip = the neutral line');
  assert.doesNotMatch(buttonTag(html, 'data-owner-ask-hide="1"'), /aria-disabled/, 'Dismiss is NOT dimmed');
  assert.doesNotMatch(buttonTag(html, 'data-owner-ask-open='), /aria-disabled/, 'Go to session is NOT dimmed');
  assert.doesNotMatch(html, /(?:^|[\s"'])disabled(?:[\s=>]|$)/, 'never the bare `disabled` attribute');
  assert.doesNotMatch(html, /pair-browser\.html/, 'no pairing link anywhere on the card');

  // With NO claimer in this realm (window is null), a gate-refused click posts nothing and shows the one
  // neutral line with no action — never the old pairing link.
  panel.fire('click', decisionClickEvent({
    'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': SELF, 'data-owner-ask-id': 'access:req-1',
  }));
  await flush();
  await flush();
  assert.equal(fetches.length, 1, 'with no claimer a gate-refused click issues 0 fetches');
  assert.equal(notes.at(-1).outcome.text, OWNER_GATE_TEXT, 'the neutral line is shown');
  assert.equal(notes.at(-1).outcome.action, null, 'the outcome offers no action');
  assert.equal(notes.at(-1).action, null, 'the toast carries no action');
});

test('a gate-refused click claims the local proof once and re-posts the same decision, which lands and clears the state', async () => {
  let call = 0;
  const notes = [];
  const impl = async () => {
    call += 1;
    return call === 1
      ? { ok: false, status: 403, json: async () => ({ ok: false, error: 'owner_required', code: 'owner_session_required' }) }
      : { ok: true, status: 200, json: async () => ({ ok: true, state: 'granted' }) };
  };
  const win = claimingWindow({ ok: true, status: 200, claimed: true });
  const { mount, panel } = mountedWith(impl, notes, win);

  panel.fire('click', decisionClickEvent({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': SELF, 'data-owner-ask-id': 'access:req-1' }));
  await flush();
  await flush();
  assert.match(buttonTag(panel.innerHTML, 'data-owner-ask-decision="deny"'), /title="Approve this on your phone or type your go in the session\."/, 'the refusal tags the controls with the neutral line');

  // A gate-refused click claims the local proof ONCE; claimed:true, so the same decision is re-posted and lands.
  panel.fire('click', decisionClickEvent({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': SELF, 'data-owner-ask-id': 'access:req-1' }));
  await flush();
  await flush();
  assert.equal(win.claimCalls(), 1, 'the local proof was claimed exactly once');
  assert.equal(call, 2, 'the same decision was re-posted once and landed');
  assert.equal(mount.decided.has(SELF + '/access:req-1'), true, 'the answered ask is hidden locally');
  assert.doesNotMatch(panel.innerHTML, /title="Approve this on your phone/, 'the gate state is cleared');
});
