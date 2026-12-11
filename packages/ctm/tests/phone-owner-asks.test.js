'use strict';

// @test-inputs: ../public/m/owner-asks.js ../public/m/app.js ../public/m/index.html ../public/m/private-api.js ../public/m/phone-blocked-state.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-outcome.js ../public/js/core/owner-asks-cards.js ../public/index.html ../lint/file-size-freeze.json helpers/source-slice.js

// The PHONE's owner-ask inbox — "N need you" over every machine's asks, grouped by machine, with Allow/Deny
// for the items that can be answered here and Open for everything else.
//
// Tier: unit. Everything is a pure render, a hand-written DOM double or the module's own click
// dispatcher — no port, no process, no browser (jsdom is not a dependency of this project; the fake host
// below exposes exactly what the module touches: `innerHTML`, `hidden` and the listener the module
// installs). The core module's own renderers/decide are exercised by tests/owner-asks-inbox.test.js;
// what this file proves is the PHONE's half: the host markup, the expand/decide/open dispatch, the
// request path, the refresh schedule and the app.js/index.html wiring.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const phone = require('../public/m/owner-asks.js');
// The core module's own card-copy renderers (its buttons, its scope/recall lines) live in
// public/js/core/owner-asks-outcome.js, which BOTH pages load as a classic script immediately before
// owner-asks-inbox.js (public/index.html, public/m/index.html). The browser-path test below loads the
// same scripts in the same order, so the realm it builds is the realm the page builds.
const OUTCOME_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'owner-asks-outcome.js'), 'utf8');
// The CARD renderer + reply row, split out of the
// outcome module — public/index.html and public/m/index.html load it immediately after owner-asks-outcome.js
// and before owner-asks-inbox.js, so a realm that renders any card must load all three, in that order.
const CARDS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'owner-asks-cards.js'), 'utf8');
const CORE_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'owner-asks-inbox.js'), 'utf8');
const PHONE_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'owner-asks.js'), 'utf8');

const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
const APP_LINES = APP_SOURCE.split('\n').length - 1;
const INDEX_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
const FREEZE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'file-size-freeze.json'), 'utf8')).files;

const SELF = 'instance-self-0001';
const BOX = 'instance-box-0002';
const OTHER = 'instance-other-0003';

function ask(overrides) {
  return Object.assign({
    id: 'approval:a1', kind: 'approval', machine: BOX, machineName: 'box-beta', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'Bash: git push', detail: 'git push origin main',
    createdAt: 1_700_000_000_000, expiresAt: null, actions: ['allow', 'deny', 'open'], ref: { approvalId: 'a1' },
  }, overrides || {});
}

function mergedOf(asks, machines) {
  return {
    at: 1_700_000_000_000,
    machines: machines || [
      { machine: SELF, machineName: 'this Mac', stale: false, derived: false, bootId: 'b0', seq: 0 },
      { machine: BOX, machineName: 'box-beta', stale: false, derived: false, bootId: 'b1', seq: 1 },
    ],
    asks: asks,
  };
}

/** A host element: the module writes `innerHTML`, toggles `hidden` and installs its ONE listener. */
function fakeHost() {
  const listeners = [];
  return {
    innerHTML: '', hidden: true, listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    querySelectorAll: () => [],
    fire(type, event) { for (const listener of listeners) if (listener.type === type) listener.fn(event); },
  };
}

/** A document double: only the visibility wiring is read from it. */
function fakeDoc() {
  const listeners = [];
  return {
    hidden: false, visibilityState: 'visible', listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    getElementById: () => null,
    fire(type, event) { for (const listener of listeners) if (listener.type === type) listener.fn(event); },
  };
}

/** A rendered node the dispatcher can climb: attributes plus the `disabled` it toggles. */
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

/** A request double: records every (path, options) and answers through `handler`. */
function fakeRequest(handler) {
  const calls = [];
  const request = async (requestPath, options) => {
    calls.push({ path: requestPath, options: options });
    return handler(requestPath, options);
  };
  return { request, calls };
}

test('"N requests" counts every ask of every machine, and the machine-grouped list starts collapsed', () => {
  const payload = mergedOf([
    ask({ id: 'approval:a1', machine: BOX, kind: 'approval' }),
    ask({ id: 'grant:g1', machine: BOX, kind: 'grant', actions: ['open'] }),
    ask({ id: 'question:q1', machine: SELF, kind: 'question', actions: ['open'] }),
  ]);
  const collapsed = phone.renderOwnerAskHost(payload, {});
  assert.equal(collapsed.total, 3, 'all three asks count, whatever their kind or machine');
  assert.equal(collapsed.hidden, false);
  assert.match(collapsed.html, />3 asks</, 'the ONE unit is an ASK on every surface');
  assert.match(collapsed.html, /data-owner-ask-pill/);
  // One group per machine, named by the machine entry, with the stalled-machine label only when stale.
  assert.equal((collapsed.html.match(/data-owner-ask-machine-head=/g) || []).length, 2);
  assert.match(collapsed.html, /data-owner-ask-machine-head="instance-box-0002"/);
  assert.match(collapsed.html, />box-beta</);
  assert.match(collapsed.html, /data-owner-ask-phone-list[^>]* hidden/, 'the list is expandable, so it starts collapsed');
  const expanded = phone.renderOwnerAskHost(payload, { expanded: true });
  assert.doesNotMatch(expanded.html, /data-owner-ask-phone-list[^>]* hidden/);
  assert.equal((expanded.html.match(/data-owner-ask-item=/g) || []).length, 3, 'every ask is an item when expanded');
});

test('nothing waiting renders nothing at all, so the home view keeps its shape', () => {
  for (const empty of [mergedOf([]), { at: 0, machines: [], asks: [] }, null, undefined]) {
    const view = phone.renderOwnerAskHost(empty, {});
    assert.deepEqual(view, { html: '', hidden: true, total: 0, expanded: false });
  }
});

test('one machine is unreachable → its group names it, and every control stays live', () => {
  const payload = mergedOf(
    [ask({ id: 'approval:a9', machine: OTHER, machineName: 'box-gamma' })],
    [{ machine: OTHER, machineName: 'box-gamma', stale: true, derived: false, bootId: 'b2', seq: 2 }],
  );
  const view = phone.renderOwnerAskHost(payload, { expanded: true });
  // The head names WHAT is wrong and names the machine — never the bare word "unreachable".
  assert.doesNotMatch(view.html, />unreachable</);
  // A stale machine with no health read is `link_down`, and the line promises the answer
  // is HELD and sent when the link is back — never a bare "can't reach" with no promise.
  assert.match(view.html, /<span class="owner-ask-machine-state">can't reach box-gamma right now — answers are held and sent when the link is back<\/span>/);
  assert.match(view.html, /data-owner-ask-stale="1"/);
  // Allow/Deny stay ENABLED on the phone too (they queue), with the promise in their title…
  assert.match(view.html, /data-owner-ask-decision="allow"[^>]*title="applied when box-gamma is back \(held up to 24 h\)"/);
  assert.doesNotMatch(view.html, /data-owner-ask-decision="allow"[^>]*disabled/);
  assert.doesNotMatch(view.html, /data-owner-ask-decision="deny"[^>]*disabled/);
  // …and the trip-to-tab button is enabled too: reach never disables it — the phone passes no
  // `sessionOnPage`, so the only thing that could render it inert is absent. NOTHING on the card is `disabled`.
  assert.match(view.html, /data-owner-ask-open="sess-1"[^>]*>Go to session<\/button>/);
  assert.doesNotMatch(view.html, /data-owner-ask-open="sess-1"[^>]*disabled/, 'reach never blackens the trip-to-tab button');
  assert.equal((view.html.match(/disabled/g) || []).length, 0);
});

// --- the phone's queued row -------

/** `expiresAt` as the row prints it — the reader's own HH:MM, exactly as the core's `queuedRowHtml` does. */
function hhmmOf(ms) {
  return String(new Date(ms).getHours()).padStart(2, '0') + ':' + String(new Date(ms).getMinutes()).padStart(2, '0');
}

test('the phone renders the hub\'s own `queued` list without any click here', () => {
  const expiresAt = 1_700_000_600_000;
  const payload = mergedOf([ask({ id: 'approval:a7', machine: BOX })], [{
    machine: BOX, machineName: 'box-beta', stale: true, derived: false, bootId: 'b1', seq: 1,
    queued: [{ id: 'approval:a7', decision: 'deny', ttlSec: null, always: false, queuedAt: 1, expiresAt: expiresAt }],
  }]);
  const html = phone.renderOwnerAskHost(payload, { expanded: true }).html;
  assert.match(html, /data-owner-ask-queued="1"/);
  assert.ok(html.includes('Queued — Deny will apply when box-beta is back (until ' + hhmmOf(expiresAt) + ')'));
  assert.match(html, /data-owner-ask-decision="cancel-queued"/);
  assert.doesNotMatch(html, /data-owner-ask-decision="deny"/, 'the row replaces the card\'s own buttons');
});

test('a 202 paints the queued row on the phone, says "Queued", and its Cancel rides the decide route', async () => {
  const host = fakeHost();
  const expiresAt = 1_700_000_900_000;
  const { request, calls } = fakeRequest((requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) {
      return options.body.cancelQueued === true
        ? { ok: true, cancelled: true }
        : { ok: true, queued: true, machine: BOX, id: options.body.id, expiresAt: expiresAt };
    }
    return mergedOf([ask({ id: 'approval:a8', machine: BOX })],
      [{ machine: BOX, machineName: 'box-beta', stale: true, derived: false, bootId: 'b1', seq: 1 }]);
  });
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();

  const button = nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a8' });
  const outcome = await view.handleClick(clickOn(button));
  assert.equal(outcome.action, 'decide');
  assert.equal(outcome.result.body.queued, true);
  assert.deepEqual(calls[1].options.body, { machine: BOX, id: 'approval:a8', decision: 'allow' });
  // The card STAYS (nothing was granted) and shows the queued row + the core module's own sentence.
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a8"/);
  assert.match(host.innerHTML, /data-owner-ask-queued="1"/);
  assert.ok(host.innerHTML.includes('Queued — Allow will apply when box-beta is back (until ' + hhmmOf(expiresAt) + ')'));
  assert.match(host.innerHTML, /data-owner-ask-decision="cancel-queued" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="approval:a8">Cancel<\/button>/);
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Queued — applied when box-beta is back\.</);
  assert.equal(view.decided.size, 0, 'nothing was granted, so nothing is hidden');

  // Cancel posts {machine, id, cancelQueued:true} — no `decision` — and the card's buttons come back.
  const cancelled = await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'cancel-queued', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a8',
  })));
  assert.equal(cancelled.action, 'cancel-queued');
  assert.equal(cancelled.result.status, 200);
  assert.deepEqual(calls[2].options.body, { machine: BOX, id: 'approval:a8', cancelQueued: true });
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-queued="1"/);
  assert.match(host.innerHTML, /data-owner-ask-decision="allow" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="approval:a8"/);
});

test('install() + refresh() paints the host from GET /api/owner-asks through the injected request', async () => {
  const payload = mergedOf([
    ask({ id: 'approval:a1', machine: BOX }),
    ask({ id: 'grant:g1', machine: SELF, kind: 'grant', actions: ['open'] }),
  ]);
  const host = fakeHost();
  const { request, calls } = fakeRequest(() => payload);
  const view = phone.install({ request, container: () => host, document: fakeDoc() });
  await view.refresh();
  assert.equal(calls[0].path, '/api/owner-asks', 'the read is the merged owner-ask route');
  assert.equal(calls[0].options.method, 'GET');
  assert.match(host.innerHTML, />2 asks</, 'the count rides the pill (the unit is asks)');
  assert.equal(host.hidden, false);
  assert.match(host.innerHTML, /data-owner-ask-machine-head="instance-self-0001"/);
  assert.match(host.innerHTML, /data-owner-ask-machine-head="instance-box-0002"/);
});

test('zero asks leaves the host empty AND hidden (and an unreadable answer keeps the last set)', async () => {
  const host = fakeHost();
  let payload = mergedOf([ask({})]);
  const { request } = fakeRequest(() => payload);
  const view = phone.install({ request, container: () => host, document: fakeDoc() });
  await view.refresh();
  assert.equal(host.hidden, false);
  payload = mergedOf([]);
  await view.refresh();
  assert.equal(host.innerHTML, '', 'no markup at all');
  assert.equal(host.hidden, true);
  // A refused read is not an empty set: the last known items stay on screen.
  payload = mergedOf([ask({})]);
  await view.refresh();
  const broken = phone.install({ request: async () => { throw httpError(500, { error: 'boom' }); }, container: () => host, document: fakeDoc() });
  await broken.refresh();
  assert.match(host.innerHTML, /data-owner-ask-item=/, 'the previous set survives a failed read');
});

test('Allow posts exactly {machine, id, decision} to /api/owner-asks/decide and drops the item', async () => {
  const host = fakeHost();
  const { request, calls } = fakeRequest(() => mergedOf([ask({ id: 'approval:a1', machine: BOX })]));
  const view = phone.createOwnerAskView({ request, container: () => host, openSession: () => {} });
  await view.refresh();
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/);
  const button = nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1' });
  const pending = view.handleClick(clickOn(button));
  assert.equal(button.disabled, true, 'the clicked button is disabled while the answer is in flight');
  const outcome = await pending;
  assert.equal(outcome.action, 'decide');
  assert.equal(calls.length, 2, 'the read, then the one POST');
  assert.equal(calls[1].path, '/api/owner-asks/decide');
  assert.equal(calls[1].options.method, 'POST');
  assert.deepEqual(calls[1].options.body, { machine: BOX, id: 'approval:a1', decision: 'allow' });
  assert.deepEqual(Object.keys(calls[1].options.body).sort(), ['decision', 'id', 'machine'], 'exactly these three fields');
  assert.doesNotMatch(host.innerHTML, /approval:a1/, 'a 200 removes the item');
  // The phone says what the answer did, in the core module's own sentence.
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Allowed</, 'the outcome is named, not just implied');
});

test('a 409 removes the item and says "Already answered"', async () => {
  const host = fakeHost();
  const request = async (requestPath) => {
    if (requestPath === phone.DECIDE_PATH) throw httpError(409, { error: 'already_decided' });
    return mergedOf([ask({ id: 'approval:a2', machine: BOX })]);
  };
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  const button = nodeWith({ 'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a2' });
  const outcome = await view.handleClick(clickOn(button));
  assert.equal(outcome.result.status, 409);
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-item=/, 'a 409 removes the item from this page too');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-pill/, 'and with it the last item, so no count is left');
  assert.match(host.innerHTML, /Already answered/, 'and says so briefly');
  // The read does NOT wipe the line any more — "Already answered" (an ok/info sentence, whose
  // card has now left the set) moves to the machine-section host line and lives out its own TTL there.
  await view.refresh();
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Already answered</, 'the line survives the read');
  assert.equal(host.hidden, false, 'the host stays open while the notice is showing');
});

test('a 503 keeps the item, names the machine and the next step, and re-enables the button', async () => {
  const host = fakeHost();
  const request = async (requestPath) => {
    if (requestPath === phone.DECIDE_PATH) throw httpError(503, { error: 'machine_unreachable' });
    return mergedOf([ask({ id: 'approval:a3', machine: BOX })]);
  };
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  const button = nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a3' });
  const outcome = await view.handleClick(clickOn(button));
  assert.equal(outcome.action, 'decide');
  assert.equal(outcome.result.status, 503, 'the status reaches the caller');
  assert.equal(button.disabled, false, 'the buttons come back so the owner can try again');
  // A sentence, never the raw code.
  assert.match(host.innerHTML, /box-beta is unreachable — try again when it's back/);
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a3"/, 'the item is still there');
  assert.doesNotMatch(host.innerHTML, /Already answered/);
});

// --- the answer's outcome, in words ---------

test('a phone answer names what it granted, through the core module\'s own sentence', async () => {
  const host = fakeHost();
  const request = async (requestPath) => {
    if (requestPath === phone.DECIDE_PATH) {
      return {
        ok: true, state: 'resolved', decision: 'allow',
        granted: { tier: 'browser', origins: ['https://github.com'], mode: 'act', ttlSec: 3600, sessionId: 'sess-1' },
      };
    }
    return mergedOf([ask({ id: 'approval:a6', machine: BOX, sessionLabel: 'example-program' })]);
  };
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a6',
  })));
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Allowed example-program to use github\.com for 1 h</,
    'the same sentence the desktop toasts');
});

test('an origin-less browser ask (400 browser_ask_origin_missing) keeps the phone row and says where the sites are chosen', async () => {
  const host = fakeHost();
  const request = async (requestPath) => {
    if (requestPath === phone.DECIDE_PATH) throw httpError(400, { error: 'browser_ask_origin_missing' });
    return mergedOf([ask({ id: 'approval:a5', machine: BOX })]);
  };
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  const button = nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a5' });
  const outcome = await view.handleClick(clickOn(button));
  assert.equal(outcome.result.status, 400);
  assert.equal(button.disabled, false, 'the row is still answerable');
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a5"/, 'the row stays');
  assert.match(host.innerHTML, /Choose which sites to allow on the Machines page/);
  assert.equal(view.decided.size, 0, 'nothing was hidden for an answer that never landed');
});

test('a developer-tier browser ask (409 browser_ask_needs_card) keeps the phone row and points at the Machines page', async () => {
  const host = fakeHost();
  const request = async (requestPath) => {
    if (requestPath === phone.DECIDE_PATH) throw httpError(409, { error: 'browser_ask_needs_card' });
    return mergedOf([ask({ id: 'approval:a5', machine: BOX })]);
  };
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  const button = nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a5' });
  const outcome = await view.handleClick(clickOn(button));
  assert.equal(outcome.result.status, 409);
  assert.equal(button.disabled, false, 'the row is still answerable');
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a5"/, 'the row stays');
  assert.match(host.innerHTML, /This needs developer mode — allow it on the Machines page/);
  assert.equal(view.decided.size, 0, 'nothing was hidden for an answer that never landed');
});

// NOTE: an older line reference to this file pointed HERE, but this case pins the phone's optimistic
// ANSWERED mark (`view.decided`) — an answered item, hidden only until the frame confirms it — NOT the
// durable Dismiss hide. The remove-wins rule belongs to the hidden store (owner-asks-hidden.js), which the
// phone reaches through the same Dismiss click; the next test exercises it. This case is retitled so it no
// longer reads as the durable-hide rule.
test('the phone\'s local ANSWERED mark (not the durable Dismiss hide) is temporary — a frame drops it, and a still-listed ask comes back', async () => {
  const host = fakeHost();
  let clock = 1_700_000_000_000;
  let payload = mergedOf([ask({ id: 'approval:a4', machine: BOX })]);
  const request = async (requestPath) => (requestPath === phone.DECIDE_PATH ? {} : payload);
  const view = phone.createOwnerAskView({ request, container: () => host, now: () => clock });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a4',
  })));
  assert.equal(view.decided.size, 1, 'answered: hidden locally');
  await view.refresh();
  assert.equal(view.decided.size, 1, 'the frame still lists it: still hidden inside the minute');
  clock += 60001;
  await view.refresh();
  assert.equal(view.decided.size, 0, 'a still-listed ask comes back after a minute');
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a4"/);
  // A frame that stops listing the answered item drops the mark for good.
  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a4',
  })));
  assert.equal(view.decided.size, 1, 'answered again');
  payload = mergedOf([]);
  await view.refresh();
  assert.equal(view.decided.size, 0, 'the server confirmed it: nothing left to hide');
});

// The phone's DURABLE Dismiss hide is remove-wins. One frame
// that omits the card — a hub restart, a stale set, a derived→framed flip — is NOT evidence, so a later
// frame that lists the same card (same evidence key) draws nothing. Under the OLD prune-on-absence rule the
// empty frame dropped the hide key and the card came back right here.
test('the phone\'s DURABLE Dismiss hide survives a frame that omits the card', async () => {
  const host = fakeHost();
  const clock = 1_700_000_000_000;
  const card = {
    id: 'question:oq_1', kind: 'question', machine: BOX, machineName: 'box-beta', sessionId: 'sess-q',
    sessionLabel: 'lane 1', title: 'Which deploys?', detail: 'd', createdAt: clock, actions: ['reply', 'open'],
    ref: { questionId: 'oq_1' }, evidenceKey: 'q1:aaaa0000bbbb1111',
  };
  let payload = mergedOf([card]);
  const request = async (requestPath) => (requestPath === phone.DECIDE_PATH ? {} : payload);
  const view = phone.createOwnerAskView({ request, container: () => host, now: () => clock });
  await view.refresh();
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/question:oq_1"/, 'the card is drawn');

  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-hide': '1', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'question:oq_1',
    'data-owner-ask-fingerprint': 'q1:aaaa0000bbbb1111',
  })));
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-item="instance-box-0002\/question:oq_1"/, 'Dismiss hides it at once');

  // A frame that omits the card (prune([])) must not drop the hide ...
  payload = mergedOf([]);
  await view.refresh();
  // ... so a later frame that lists the SAME card (same evidence key) draws nothing.
  payload = mergedOf([card]);
  await view.refresh();
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-item="instance-box-0002\/question:oq_1"/, 'still hidden');
});

test('a derived item and a grant item offer Open only, and Open calls openSession(sessionId)', async () => {
  const payload = mergedOf([
    ask({ id: 'approval:derived-1', kind: 'approval', machine: BOX, sessionId: 'sess-derived', derived: true, actions: ['allow', 'deny', 'open'] }),
    ask({ id: 'grant:g1', kind: 'grant', machine: SELF, sessionId: 'sess-grant', actions: ['open'] }),
    ask({ id: 'approval:a1', kind: 'approval', machine: BOX, sessionId: 'sess-approval', actions: ['allow', 'deny', 'open'] }),
  ]);
  const host = fakeHost();
  const { request } = fakeRequest(() => payload);
  const opened = [];
  const view = phone.createOwnerAskView({ request, container: () => host, openSession: (sessionId) => opened.push(sessionId) });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-pill': '' })));
  const html = host.innerHTML;
  // The grant and the derived item offer Open alone; the live approval offers all three.
  assert.equal((html.match(/data-owner-ask-decision="allow"/g) || []).length, 1, 'only the live approval offers Allow');
  assert.equal((html.match(/data-owner-ask-decision="deny"/g) || []).length, 1);
  assert.equal((html.match(/data-owner-ask-open=/g) || []).length, 3, 'every item can be opened');
  assert.match(html, /data-owner-ask-open="sess-derived"/);
  assert.match(html, /data-owner-ask-open="sess-grant"/);
  // Open goes through the app's own open-session path, and the list folds away behind it.
  const outcome = await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-open': 'sess-derived' })));
  assert.equal(outcome.action, 'open');
  assert.deepEqual(opened, ['sess-derived']);
  assert.equal(view.isExpanded(), false);
  assert.match(host.innerHTML, /data-owner-ask-phone-list[^>]* hidden/);
});

test('loaded as the classic <script> tags the page loads, the module renders through the core globals', () => {
  // The BROWSER path, not node's require: public/m/index.html loads the core module's scripts first
  // (owner-asks-outcome.js, then owner-asks-inbox.js) and this file last, as classic scripts, so the
  // core renderers are page globals (`ownerAskTotals` & co — its `CtmOwnerAsks` object carries only the
  // mounted-page half) and this module attaches `window.CtmPhoneOwnerAsks`. One realm, all three
  // scripts, exactly as the page runs them (the card's own button renderers moved into the
  // outcome module, so a realm that skipped it would render cards with no buttons at all).
  const sandbox = { console };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(OUTCOME_SOURCE, context, { filename: 'owner-asks-outcome.js' });
  assert.equal(typeof sandbox.staleHeadLabel, 'function', 'the outcome script leaves its renderers as page globals too');
  vm.runInContext(CARDS_SOURCE, context, { filename: 'owner-asks-cards.js' });
  assert.equal(typeof sandbox.ownerAskItemHtml, 'function', 'the cards script leaves the card renderer as a page global too');
  vm.runInContext(CORE_SOURCE, context, { filename: 'owner-asks-inbox.js' });
  assert.equal(typeof sandbox.ownerAskTotals, 'function', 'the core script leaves its renderers as page globals');
  assert.equal(typeof sandbox.CtmPhoneOwnerAsks, 'undefined', 'and this module has not run yet');
  vm.runInContext(PHONE_SOURCE, context, { filename: 'owner-asks.js' });
  assert.equal(typeof sandbox.CtmPhoneOwnerAsks, 'object', 'the script defines the page global app.js installs');
  for (const name of ['install', 'refresh', 'renderOwnerAskHost', 'createOwnerAskView']) {
    assert.equal(typeof sandbox.CtmPhoneOwnerAsks[name], 'function', `${name} is exported`);
  }
  const view = sandbox.CtmPhoneOwnerAsks.renderOwnerAskHost(mergedOf([ask({ machine: BOX })]), { expanded: true });
  assert.match(view.html, />1 ask</, 'the unit is an ASK: a single ask reads "1 ask"');
  assert.match(view.html, /data-owner-ask-item="instance-box-0002\/approval:a1"/);
  assert.match(view.html, /data-owner-ask-decision="allow"/);
  // A realm with no core script at all degrades to nothing rather than throwing.
  const bare = {};
  vm.createContext(bare);
  vm.runInContext(PHONE_SOURCE, bare, { filename: 'owner-asks.js' });
  assert.deepEqual(JSON.parse(JSON.stringify(bare.CtmPhoneOwnerAsks.renderOwnerAskHost(mergedOf([ask({})]), {}))),
    { html: '', hidden: true, total: 0, expanded: false });
});

test('the pill expands and collapses the list, one delegated listener per host', async () => {
  const host = fakeHost();
  const { request } = fakeRequest(() => mergedOf([ask({})]));
  const view = phone.install({ request, container: () => host, document: fakeDoc() });
  await view.refresh();
  assert.equal(host.listeners.length, 1, 'ONE click listener for the whole host');
  assert.equal(view.isExpanded(), false);
  host.fire('click', clickOn(nodeWith({ 'data-owner-ask-pill': '' })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(view.isExpanded(), true, 'the pill opened the list');
  // install() twice must not stack a second listener (the socket handler and load both call in).
  phone.install({ request, container: () => host, document: fakeDoc() });
  assert.equal(host.listeners.length, 1, 'install is idempotent per host');
});

test('the visibility listener re-reads only when the page is actually visible', async () => {
  const host = fakeHost();
  const doc = fakeDoc();
  let reads = 0;
  const { request } = fakeRequest(() => { reads += 1; return mergedOf([ask({})]); });
  phone.install({ request, container: () => host, document: doc });
  await phone.refresh();
  const afterInstall = reads;
  assert.ok(afterInstall >= 1, 'install reads once as the page loads');
  doc.hidden = true;
  doc.fire('visibilitychange');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, afterInstall, 'a hidden page does not read');
  doc.hidden = false;
  doc.fire('visibilitychange');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, afterInstall + 1, 'becoming visible reads again');
});

test('another machine\'s text is escaped through the core module\'s escaper', () => {
  const payload = mergedOf([ask({
    id: 'approval:xss', machine: BOX, machineName: '"><script>alert(1)</script>',
    title: '<img src=x onerror=alert(1)>', detail: '</div><script>steal()</script>',
  })], [{ machine: BOX, machineName: '"><script>alert(1)</script>', stale: false, derived: false, bootId: 'b1', seq: 1 }]);
  const html = phone.renderOwnerAskHost(payload, { expanded: true }).html;
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;/);
  // A caller may inject its own escaper, and this module's own notice text goes through it too.
  const auditEscaped = phone.renderOwnerAskHost(payload, {
    escHtml: (value) => '[' + String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + ']',
    notice: '<b>Already decided</b>',
  }).html;
  assert.match(auditEscaped, /\[&lt;b&gt;Already decided&lt;\/b&gt;\]/);
});

test('index.html holds the host and loads the core module then this one, before /m/app.js', () => {
  assert.match(INDEX_SOURCE, /<div id="owner-asks-host"[^>]* hidden><\/div>/, 'the host is on the home view');
  assert.ok(INDEX_SOURCE.indexOf('<div id="owner-asks-host"') > INDEX_SOURCE.indexOf('id="update-notice-host"'),
    'next to the update-notice host, the other home-view notice host');
  const coreTag = INDEX_SOURCE.indexOf('<script src="/js/core/owner-asks-inbox.js?');
  const phoneTag = INDEX_SOURCE.indexOf('<script src="/m/owner-asks.js?');
  const appTag = INDEX_SOURCE.lastIndexOf('<script src="/m/app.js?');
  assert.ok(coreTag > 0 && phoneTag > 0 && appTag > 0, 'all three scripts are loaded by the page');
  assert.ok(coreTag < phoneTag, 'the core module first: this module renders through it');
  assert.ok(phoneTag < appTag, 'and this module before /m/app.js, whose install line hands it the app api()');
});

test('app.js is line-neutral — both calls ride lines that already existed', () => {
  const ceiling = FREEZE['public/m/app.js'];
  assert.ok(APP_LINES <= ceiling, `app.js is ${APP_LINES} lines, within its ${ceiling}-line freeze`);
  const lines = APP_SOURCE.split('\n');
  const installLine = lines.find((line) => line.includes('CTMMobileUpdateNotice?.install?'));
  assert.ok(installLine.includes('CtmPhoneOwnerAsks?.install?.({ request: (path, options) => api(path, options), container: () => $(\'owner-asks-host\'), repaint: () => renderStatus(), openSession: (sessionId) => openDetail(sessionId), runAuthorizedAction: (...args) => privateQueueActions.runMutation(...args) })'),
    'the owner-ask install is APPENDED to the existing update-notice install line, hands the module its home repaint (renderStatus) so a late read re-renders the tile, and keeps the authorized-action runner');
  const sessionsLine = lines.find((line) => line.includes('CtmPhoneOwnerAsks?.refresh?.()') && line.includes('scheduleRefresh(350);'));
  assert.ok(sessionsLine, 'the push poke rides the existing sessions-branch line');
  assert.equal((APP_SOURCE.match(/CtmPhoneOwnerAsks\?\./g) || []).length, 5, 'app.js names the module exactly five times (a later change appended needsYouAskTotal + noteNeedsYouSessions to the EXISTING buildHomeFilteredView line — app.js is as many lines as before)');
});

// The PHONE's half of
// the access-row work. The phone renders through the core module, so what these prove is that the phone
// dispatches the core's markup correctly — an access row opens the CALLER's session (ref.openSessionId
// when the row itself names none), a row with no open target offers no button, and a grouped row
// answers every member through the phone's own decide path.

/** An access ask: `sessionId` is always '' (the caller is not this page's session). */
function accessAsk(overrides) {
  return ask(Object.assign({
    id: 'access:p1', kind: 'access', machine: BOX, machineName: 'box-beta', sessionId: '',
    sessionLabel: '', title: 'lane 7 wants to run commands on box-beta', detail: 'exec: git status',
    actions: ['allow', 'deny', 'open'],
    ref: { pendingId: 'p1', tier: 'exec', callerMachine: SELF, callerSessionId: 'cs-1', openSessionId: 'cs-1', source: '', lane: '' },
  }, overrides || {}));
}

test('a phone click on an access row opens ref.openSessionId and the row offers Go to session', async () => {
  const payload = mergedOf([accessAsk({ id: 'access:p1', ref: { pendingId: 'p1', tier: 'exec', callerMachine: SELF, callerSessionId: 'cs-1', openSessionId: 'cs-1', source: '', lane: '' } })]);
  const host = fakeHost();
  const { request } = fakeRequest(() => payload);
  const opened = [];
  const view = phone.createOwnerAskView({ request, container: () => host, openSession: (sessionId) => opened.push(sessionId) });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-pill': '' })));
  assert.match(host.innerHTML, /data-owner-ask-open="cs-1"/, 'the row opens the caller, not the page session');
  const outcome = await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-open': 'cs-1' })));
  assert.equal(outcome.action, 'open');
  assert.deepEqual(opened, ['cs-1'], 'openSession reaches the app with the caller session id');
});

test('a phone access row with no open target renders no Go-to-session button', async () => {
  const payload = mergedOf([accessAsk({ id: 'access:p2', ref: { pendingId: 'p2', tier: 'read', callerMachine: SELF, callerSessionId: '', openSessionId: '', source: '', lane: '' }, actions: ['allow', 'deny'] })]);
  const host = fakeHost();
  const { request } = fakeRequest(() => payload);
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-pill': '' })));
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-open=/, 'nothing to open, so no button — and no dead target');
  assert.match(host.innerHTML, /data-owner-ask-decision="deny"/, 'the answerable half is still there');
});

test('identical access asks are one phone row with " · 3 sessions", and Deny answers every member', async () => {
  const three = ['access:p1', 'access:p2', 'access:p3'].map((id) => accessAsk({ id: id }));
  const host = fakeHost();
  const { request, calls } = fakeRequest((requestPath, options) => (options && options.method === 'POST' ? {} : mergedOf(three)));
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-pill': '' })));
  assert.equal((host.innerHTML.match(/data-owner-ask-item=/g) || []).length, 1, 'one displayed row for three identical asks');
  assert.match(host.innerHTML, / · 3 sessions/);
  assert.match(host.innerHTML, /1 ask/, 'the pill counts displayed rows, not members (the unit is an ASK)');
  // The one grouped row carries every member id, and Deny posts one decide per id.
  const button = nodeWith({ 'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'access:p1,access:p2,access:p3' });
  const outcome = await view.handleClick(clickOn(button));
  assert.equal(outcome.action, 'decide');
  const posts = calls.filter((call) => call.path === phone.DECIDE_PATH);
  assert.deepEqual(posts.map((call) => call.options.body.id), ['access:p1', 'access:p2', 'access:p3'], 'one POST per member id');
  assert.deepEqual(posts.map((call) => call.options.body.decision), ['deny', 'deny', 'deny']);
  assert.equal(posts.length, 3, 'the existing decide route, once per id');
});

// --- the phone inbox's FIRST display on a cold /m/ load ---
//
// The module's install-time read runs at app.js evaluation, BEFORE the phone's private lease exists, so
// app.js's api() refuses it (`private_scope_changed`, lib/api/... private-api performRequest) and NO
// /api/owner-asks request is ever made; the row then appears only if an unrelated `sessions-changed` push
// happens to arrive later. Two wiring halves are therefore pinned here, both APPENDED to
// lines public/m/app.js already had (the file is line-frozen):
//   * the app pokes the inbox the moment its real precondition — the authenticated private lease —
//     becomes true (initializePrivateConsumers, right beside the app's own first private read), and
//   * the hub's `owner-asks-merged` push is treated as the poke it is (the desktop already routes it:
//     public/js/ws/live-dispatch.js), so a LIVE arrival has a push path instead of waiting for an
//     incidental sessions frame.

const { extractFunctionSource } = require('./helpers/source-slice');

/** A vm realm running the SHIPPED dispatchMobileWsMessage, with the globals its session branch touches. */
function loadMobileDispatcher() {
  const calls = [];
  const context = {
    console,
    scheduleRefresh: (ms) => calls.push({ kind: 'scheduleRefresh', ms: ms }),
    CtmPhoneOwnerAsks: { refresh: () => calls.push({ kind: 'ownerAsks' }) },
  };
  vm.createContext(context);
  vm.runInContext(extractFunctionSource(APP_SOURCE, 'dispatchMobileWsMessage', { sourcePath: APP_PATH }).text, context); // The shipped bytes are executed
  assert.equal(typeof context.dispatchMobileWsMessage, 'function', 'public/m/app.js still ships dispatchMobileWsMessage');
  return { dispatch: context.dispatchMobileWsMessage, calls };
}

test('the hub\'s own `owner-asks-merged` push pokes the phone inbox, not just a sessions frame', () => {
  for (const frame of [{ type: 'owner-asks-merged', at: 1, machines: [], asks: [ask({})] }, { type: 'sessions-changed' }]) {
    const h = loadMobileDispatcher();
    h.dispatch(frame);
    assert.equal(h.calls.filter((call) => call.kind === 'ownerAsks').length, 1,
      `${frame.type} re-reads the owner-ask set exactly once`);
    assert.deepEqual(h.calls.filter((call) => call.kind === 'scheduleRefresh').map((call) => call.ms), [350],
      `${frame.type} still coalesces the one sessions refresh`);
  }
});

/** A vm realm running the SHIPPED initializePrivateConsumers with the private-consumer stubs it calls. */
function loadPrivateConsumers() {
  const calls = [];
  const context = {
    console,
    privateLeaseCurrent: () => true,
    preparationRetry: { clear: () => {} },
    loadDismissedStatusCards: () => {}, loadRemoteOutbox: () => {},
    consumeFullStandupRefreshRequest: () => '',
    clearSessionSnapshotCache: () => {}, restoreSessionSnapshot: () => {},
    handleDeepLink: () => {}, render: () => {},
    hydrateRemoteOutboxFromIndexedDb: () => Promise.resolve(),
    initAppReloadChannel: () => {},
    refresh: () => { calls.push('app-first-refresh'); return Promise.resolve(); },
    loadProjects: () => Promise.resolve(),
    loadPushState: () => Promise.resolve(),
    renderMore: () => {},
    scheduleRemoteOutboxDrain: () => {}, startFallbackRefreshLoop: () => {}, startApprovalExpiryTicker: () => {},
    state: { activeTab: 'home' },
    mobileStartupPushContinuations: 0,
    // The scope-ready notify now also
    // runs the ONE pending detail re-run — public/m/index.html loads transcript-retry.js before app.js,
    // which reads its factory off window.CTMMobileTranscriptRetry at LOAD, so the harness installs the
    // real module under the bare binding app.js calls.
    detailTranscriptRetry: require('../public/m/transcript-retry').createDetailRetry({}),
    CtmPhoneOwnerAsks: { refresh: () => calls.push('owner-asks') },
  };
  vm.createContext(context);
  vm.runInContext(extractFunctionSource(APP_SOURCE, 'initializePrivateConsumers', { sourcePath: APP_PATH }).text, context); // The shipped bytes are executed
  assert.equal(typeof context.initializePrivateConsumers, 'function', 'public/m/app.js still ships initializePrivateConsumers');
  return { init: context.initializePrivateConsumers, calls };
}

test('the app re-reads the inbox when the private lease becomes ready (the install-time read raced it)', async () => {
  const h = loadPrivateConsumers();
  assert.equal(h.init('lease-1'), true, 'the consumers start');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.calls.includes('owner-asks'),
    'the inbox re-reads once its real precondition (the authenticated private lease) is true');
});

test('the lease-ready poke is APPENDED to the existing first-refresh line (app.js stays line-frozen)', () => {
  const ceiling = FREEZE['public/m/app.js'];
  assert.ok(APP_LINES <= ceiling, `app.js is ${APP_LINES} lines, within its ${ceiling}-line freeze`);
  const line = APP_SOURCE.split('\n').find((source) => source.includes("const firstRefresh = refresh({ forceFull: !!fullRefreshReason })"));
  assert.ok(line, 'the app still owns exactly one first private read');
  assert.ok(line.includes('CtmPhoneOwnerAsks?.refresh?.()'), 'the inbox is poked beside it, on the line itself');
  const branch = APP_SOURCE.split('\n').find((source) => source.includes("msg.type === 'sessions-changed'"));
  assert.ok(branch.includes("msg.type === 'owner-asks-merged'"), 'the hub\'s merged push rides the same session-branch line');
});

// --- the phone-pairing push's browser POKE -----------------
//
// Moved here from tests/phone-pairing-hub.test.js: the store's own test file stays a light reader
// (tools/test-reach-lint.js hubFilesOver25Pct), and this is the phone page's test — the page that
// publishes globalThis.CtmPhoneAccess, the exact global the frame is routed to.

test('the phone-access-changed frame is routed to globalThis.CtmPhoneAccess (and stays out of the golden)', () => {
  // public/js/ws/live-dispatch.js consumes the frame and hands it to whatever page publishes itself
  // as CtmPhoneAccess — the exact contract `owner-asks-merged` / `hub-bridge-pending` have.
  const LINK_ID = 'ctm-box-a';
  const OTHER_ID = 'ctm-laptop-a';
  const liveDispatch = require('../public/js/ws/live-dispatch');
  const ctx = {
    callMemda: () => { throw new Error('a phone-access frame must not reach a Memda handler'); },
    callMemdaOptional: () => { throw new Error('a phone-access frame must not reach a Memda handler'); },
    handlePromptSubmission: () => { throw new Error('unexpected'); },
  };
  const seen = [];
  const previous = globalThis.CtmPhoneAccess;
  try {
    delete globalThis.CtmPhoneAccess;
    assert.equal(liveDispatch.dispatchLiveMemda(ctx, { type: 'phone-access-changed', machine: LINK_ID }), true,
      'consumed even with no page loaded, so the legacy switch stays net zero');
    globalThis.CtmPhoneAccess = { onChanged: (message) => seen.push(message.machine) };
    assert.equal(liveDispatch.dispatchLiveMemda(ctx, { type: 'phone-access-changed', machine: OTHER_ID }), true);
    assert.deepEqual(seen, [OTHER_ID], 'the frame reaches the page as-is');
  } finally {
    if (previous === undefined) delete globalThis.CtmPhoneAccess;
    else globalThis.CtmPhoneAccess = previous;
  }
  assert.equal(liveDispatch.LIVE_MEMDA_TYPES.includes('phone-access-changed'), false,
    'registering it would change lint/ws-client-live-golden.json');
});

// ── an approval CLICK's failure stays on its card.
//
// The decide is marked `authScope: 'action'`, so the private transport skips the page-level recovery —
// no `invalidateVerifyReuse`, no `handleMobileAuthError` — and hands a 401/403 to the
// caller's `noteActionAuthRefusal` instead, while a deadline/abort becomes `action_timeout` /
// `action_aborted`. These tests wire the REAL createMobilePrivateApi into the REAL phone view, so every
// assertion is over shipped bytes, never a stand-in: an empty `handleMobileAuthError` spy IS "the page
// did not react", and an un-bumped `invalidate` spy IS "the lease was kept".

const privateApi = require('../public/m/private-api.js');
const blockedState = require('../public/m/phone-blocked-state.js');

const okJson = (payload) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => payload });
const errJson = (status, payload) => ({ ok: false, status, headers: { get: () => null }, json: async () => payload });
const isGet = (init) => String(init && init.method).toUpperCase() === 'GET';

/** A `createMobilePrivateApi` whose page recovery is replaced by spies (empty spies == "the page did
 *  not react"). `fetchFor(path, init)` answers the physical fetch — the view's GET answers the list and
 *  every non-GET answers the decide. */
function actionApi(fetchFor, overrides) {
  const lease = Object.freeze({ id: 'lease-action' });
  const spies = { invalidateVerifyReuse: [], handleMobileAuthError: [], noteActionAuthRefusal: [], invalidate: 0 };
  const api = privateApi.createMobilePrivateApi(Object.assign({
    window: { location: { origin: 'https://phone.example.test' } },
    getLease: () => lease,
    isReady: () => true,
    privateLeaseCurrent: () => true,
    getRuntime: () => ({ verifyCurrent: async () => true }),
    invalidate: () => { spies.invalidate += 1; },
    invalidateVerifyReuse: (reason) => spies.invalidateVerifyReuse.push(reason),
    privateRequestControllers: new Set(),
    getRawPrincipalFetch: () => null,
    getFetch: () => fetchFor,
    origin: 'https://phone.example.test',
    responseErrorMessage: (json, fallback) => fallback,
    parseRetryAfterMs: () => 0,
    handleMobileAuthError: (err) => spies.handleMobileAuthError.push(err.status),
    noteActionAuthRefusal: (err, l) => spies.noteActionAuthRefusal.push({ status: err.status, payload: err.payload, lease: l }),
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  }, overrides || {}));
  return { api, spies, lease };
}

/** Mount an api-backed view over a one-item list and click its Allow button once. */
async function mountAndClick(fetchFor, overrides) {
  const host = fakeHost();
  const { api, spies } = actionApi(fetchFor, overrides);
  const view = phone.createOwnerAskView({ request: api.request, container: () => host });
  await view.refresh();
  const button = nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1' });
  const outcome = await view.handleClick(clickOn(button));
  return { host, view, spies, outcome, button };
}

// The pin: a decide's 401 is judged by its own card, never by the PAGE's recovery
// (`handleMobileAuthError`) — a card-level refusal stays on the card and leaves the page untouched.
test('a decide answering 401 no longer reaches handleMobileAuthError — its own card owns it', async () => {
  const relayed = { error: 'unauthorized', auth_error: 'peer_via_phone_ingress', answeredBy: OTHER };
  const { host, spies } = await mountAndClick((path, init) => (isGet(init)
    ? Promise.resolve(okJson(mergedOf([ask({ id: 'approval:a1', machine: BOX })])))
    : Promise.resolve(errJson(401, relayed))));
  assert.deepEqual(spies.handleMobileAuthError, [], 'the page-level recovery never ran for an action');
  assert.deepEqual(spies.invalidateVerifyReuse, [], 'and the verify-reuse window was not cleared');
  assert.equal(spies.invalidate, 0, 'the lease was kept — an action never retires the page');
  assert.equal(spies.noteActionAuthRefusal.length, 1, 'the action refusal is handed to its own judge');
  assert.equal(spies.noteActionAuthRefusal[0].status, 401);
  assert.equal(spies.noteActionAuthRefusal[0].lease.id, 'lease-action', 'the judge gets the live lease');
  assert.match(host.innerHTML, /didn't accept this phone's sign-in for that action\. Checking…/);
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/, 'the card stays');
});

// The eight action outcomes. Six ride the wire here; the deadline and the abort get their own
// tests below (a timer and a signal, not a status). Every row asserts the same three things — the lease
// survives, the page-level recovery is silent, and the tapped card carries its own sentence.
const ACTION_MATRIX = [
  {
    name: '401 relayed (another machine refused the relay)',
    answer: errJson(401, { error: 'unauthorized', auth_error: 'peer_via_phone_ingress', answeredBy: OTHER }),
    notice: /didn't accept this phone's sign-in for that action\. Checking…/,
    refused: 1,
  },
  {
    name: '401 own (this coordinator refused)',
    answer: errJson(401, { error: 'unauthorized', auth_error: 'peer_via_phone_ingress', answeredBy: SELF }),
    notice: /didn't accept this phone's sign-in for that action\. Checking…/,
    refused: 1,
  },
  {
    name: '403 owner_required (owner_* from self)',
    answer: errJson(403, { error: 'owner_required' }),
    notice: /needs the owner to confirm this action \(owner_required\)\./,
    refused: 1,
  },
  {
    name: '403 forbidden (no owner_ prefix — existing error row)',
    answer: errJson(403, { error: 'forbidden' }),
    notice: /Couldn't apply your answer \(forbidden\)/,
    refused: 1,
  },
  {
    name: '502 owner_refused_relay (the coordinator\'s relayed refusal)',
    answer: errJson(502, {
      error: 'owner_refused_relay', machine: BOX, answeredBy: BOX,
      upstream: { status: 401, error: 'unauthorized', auth_error: 'peer_via_phone_ingress' },
    }),
    notice: /refused the relay of your answer \(peer_via_phone_ingress\)\. Your phone is still paired\. Answer it on box-beta\./,
    refused: 0,
  },
  {
    name: '503 (the machine is unreachable — existing row)',
    answer: errJson(503, { error: 'machine_unreachable' }),
    notice: /box-beta is unreachable — try again when it's back/,
    refused: 0,
  },
];

for (const row of ACTION_MATRIX) {
  test(`${row.name} — the lease is kept, the page is silent, the card shows its sentence`, async () => {
    const { host, spies } = await mountAndClick((path, init) => (isGet(init)
      ? Promise.resolve(okJson(mergedOf([ask({ id: 'approval:a1', machine: BOX })])))
      : Promise.resolve(row.answer)));
    assert.equal(spies.invalidate, 0, 'the lease was kept (mobilePrivateReady stays true)');
    assert.deepEqual(spies.handleMobileAuthError, [], 'the chip/page recovery is untouched');
    assert.deepEqual(spies.invalidateVerifyReuse, [], 'no verify-reuse invalidation for an action');
    assert.equal(spies.noteActionAuthRefusal.length, row.refused, 'only a 401/403 is handed to the card judge');
    assert.match(host.innerHTML, row.notice);
    assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/, 'the card stays for a retry');
  });
}

test('an own-origin 401 verifies once; a relayed 401 and a relayed 502 verify zero', async () => {
  const cases = [
    { name: 'own 401', status: 401, payload: { error: 'unauthorized', answeredBy: SELF }, verifies: 1 },
    { name: 'relayed 401', status: 401, payload: { error: 'unauthorized', answeredBy: OTHER }, verifies: 0 },
    { name: 'relayed 502', status: 502, payload: { error: 'owner_refused_relay', answeredBy: BOX }, verifies: 0 },
  ];
  for (const row of cases) {
    const verifies = [];
    const { spies } = await mountAndClick((path, init) => (isGet(init)
      ? Promise.resolve(okJson(mergedOf([ask({ id: 'approval:a1', machine: BOX })])))
      : Promise.resolve(errJson(row.status, row.payload))), {
      noteActionAuthRefusal: (err, lease) => blockedState.noteActionAuthRefusal(err, {
        selfInstanceId: SELF, verifyOnce: () => verifies.push('verify'),
      }),
    });
    assert.equal(verifies.length, row.verifies, `${row.name}: ${row.verifies} verifyOnce`);
    assert.equal(spies.invalidate, 0, `${row.name}: never retires the lease`);
  }
});

test('the phone decide forwards `authScope:"action"` and the 15 s deadline; the list read does not', async () => {
  const host = fakeHost();
  const { request, calls } = fakeRequest((path) => (path === phone.DECIDE_PATH
    ? { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'read', ttlSec: 60 } }
    : mergedOf([ask({ id: 'approval:a1', machine: BOX })])));
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));
  const decideCall = calls.find((call) => call.path === phone.DECIDE_PATH);
  assert.equal(decideCall.options.authScope, 'action', 'the decide is an ACTION');
  assert.equal(decideCall.options.timeoutMs, phone.OWNER_ASK_ACTION_TIMEOUT_MS, 'with the client deadline');
  assert.equal(phone.OWNER_ASK_ACTION_TIMEOUT_MS, 15000, '= the coordinator forward budget 10 s + 5 s');
  assert.equal(calls.find((call) => call.path === phone.OWNER_ASKS_PATH).options.authScope, undefined,
    'the list read keeps the page scope — only an ACTION is re-scoped');
});

test('a decide that never settles shows the timeout sentence within 15 s (mock timers)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const host = fakeHost();
  const { api, spies } = actionApi((path, init) => {
    if (isGet(init)) return Promise.resolve(okJson(mergedOf([ask({ id: 'approval:a1', machine: BOX })])));
    // The physical fetch never settles on its own: it rejects only when the 15 s deadline aborts it.
    return new Promise((_resolve, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason)); });
  });
  const view = phone.createOwnerAskView({ request: api.request, container: () => host });
  await view.refresh();
  const pending = view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));
  await new Promise((resolve) => setImmediate(resolve)); // let the fetch reach the timer
  t.mock.timers.tick(15000);
  const outcome = await pending;
  assert.equal(outcome.result.status, 0, 'no HTTP status — the deadline fired, not the server');
  assert.match(host.innerHTML, /didn't answer within 15 s — nothing was applied\. Try again\./);
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/, 'the card stays for a retry');
  assert.deepEqual(spies.handleMobileAuthError, [], 'a timeout is not a page-level auth failure');
  assert.equal(spies.invalidate, 0, 'and it never retires the lease');
});

test('an aborted action maps to `action_aborted` — the page is never the reason', async () => {
  const controller = new AbortController();
  const { api, spies } = actionApi((path, init) => new Promise((_resolve, reject) => {
    // the caller's abort reaches the fetch as its signal's reason (exactly what fetch() does)
    if (init.signal.aborted) reject(init.signal.reason);
    else init.signal.addEventListener('abort', () => reject(init.signal.reason));
  }));
  const pending = api.request('/api/owner-asks/decide', {
    method: 'POST', authScope: 'action', body: { machine: BOX, id: 'approval:a1', decision: 'allow' }, signal: controller.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new DOMException('the owner left the page', 'AbortError'));
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'action_aborted', 'an abort (not a deadline) is `action_aborted`');
    assert.equal(error.authScope, 'action');
    return true;
  });
  assert.deepEqual(spies.handleMobileAuthError, [], 'an aborted action never reaches the page recovery');
  assert.equal(spies.invalidate, 0, 'and never retires the lease');
});

// No click path in public/m/owner-asks.js resolves without either removing the card or writing a
// notice — the silent no-ops, enumerated.
test('a page with no decide path writes a card notice instead of a dead button', async () => {
  const host = fakeHost();
  // no `request` and no `fetchImpl`: nothing can be sent, so the ONE refusal must be visible
  const view = phone.createOwnerAskView({ request: null, fetchImpl: null, container: () => host });
  const result = await view.decide(null, BOX, 'approval:a1', 'allow');
  assert.equal(result.body.error, 'not_installed');
  assert.match(host.innerHTML, /Couldn't send your answer: the page isn't ready\. Refresh\./);
});

test('a decision button with no machine id writes a notice, never a silent no-op', async () => {
  const host = fakeHost();
  const { request, calls } = fakeRequest(() => mergedOf([ask({ id: 'approval:a1', machine: BOX })]));
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  const outcome = await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-decision': 'allow' })));
  assert.equal(outcome.action, 'none');
  assert.equal(calls.filter((call) => call.path === phone.DECIDE_PATH).length, 0, 'nothing was posted');
  // A card the markup cannot answer never promises a refresh (a refresh cannot fix it).
  assert.match(host.innerHTML, /Couldn't send your answer: this card can't be answered from here — open the session\./);
  assert.doesNotMatch(host.innerHTML, /Refresh/);
});

test('the core decide\'s own local refusals read as a reason, never "the machine is down"', () => {
  const outcome = require('../public/js/core/owner-asks-outcome.js');
  const textOf = (code) => outcome.ownerAskOutcomeText(ask({}), { status: 0, body: { error: code }, ok: false }, {}).text;
  assert.match(textOf('invalid_request'), /Couldn't send your answer: this card can't be answered from here — open the session\./);
  assert.doesNotMatch(textOf('invalid_request'), /Refresh/, 'a refresh cannot fix a card that cannot be answered here');
  assert.match(textOf('no_fetch'), /Couldn't send your answer: this page can't send it right now\. Refresh the page\./);
  assert.match(textOf('not_installed'), /Couldn't send your answer: the page isn't ready\. Refresh the page\./);
  assert.doesNotMatch(textOf('invalid_request'), /unreachable/, 'a local refusal is not a machine verdict');
});

test('a throw out of the click path is REPORTed on the card, never swallowed', async () => {
  const host = fakeHost();
  const { request } = fakeRequest(() => mergedOf([ask({ id: 'approval:a1', machine: BOX })]));
  const view = phone.createOwnerAskView({
    request, container: () => host,
    decideOwnerAsk: () => { throw Object.assign(new Error('boom'), { code: 'kaboom' }); },
  });
  await view.refresh();
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    // exactly what the installed listener's own disposition does: REPORT, then the visible notice
    await view.handleClick(clickOn(nodeWith({
      'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
    }))).catch((error) => view.reportClickFailure(error));
  } finally { console.warn = realWarn; }
  assert.match(host.innerHTML, /Couldn't send your answer \(kaboom\)\./);
  assert.ok(warns.some((line) => line.includes('[owner-asks] click failed:')), 'REPORT: one console line, never silent');
});

test('a departed card\'s notice keeps the host visible, then expires after its 8 s TTL', async () => {
  const host = fakeHost();
  let now = 1_700_000_000_000;
  const { request } = fakeRequest((path) => (path === phone.DECIDE_PATH
    ? { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'read', ttlSec: 60 } }
    : mergedOf([ask({ id: 'approval:a1', machine: BOX })])));
  const view = phone.createOwnerAskView({ request, container: () => host, now: () => now });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-item=/, 'the answered card is gone');
  assert.match(host.innerHTML, /data-owner-ask-notice/, 'but its sentence stays for a moment');
  assert.equal(host.hidden, false, 'the host stays visible while the notice is pending');
  // A departed ok/info card's line moves to the machine-section HOST line, so it survives
  // both this render and the next READ — for its own 8 s TTL, not the old 5 s.
  await view.refresh();
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Allowed/, 'the sentence survives the read on the host line');
  now += 8001;
  view.render();
  assert.equal(host.innerHTML, '', 'after 8 s the departed card\'s notice expires and the host folds away');
  assert.equal(host.hidden, true);
});

// Under load: 20 concurrent decides while the identity read answers 503 and then recovers — no
// lease retirement, no duplicate verify (the single-flight read runs once for all 20), and every card
// gets exactly one result.
test('20 concurrent decides — the lease survives, the identity read runs once, each card answers once', async () => {
  const N = 20;
  const asks = Array.from({ length: N }, (_, i) => ask({ id: 'approval:a' + i, machine: BOX }));
  let identityReads = 0;
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  let inFlight = null;
  // the page's own single-flight identity read: the first caller starts the read, the rest ride it
  const verifyOnce = () => {
    if (!inFlight) {
      inFlight = (async () => { identityReads += 1; await gate; return true; })().finally(() => { inFlight = null; });
    }
    return inFlight;
  };
  const host = fakeHost();
  const judged = [];
  const { api, spies } = actionApi((path, init) => (isGet(init)
    ? Promise.resolve(okJson(mergedOf(asks)))
    : Promise.resolve(errJson(401, { error: 'unauthorized', auth_error: 'peer_via_phone_ingress', answeredBy: SELF }))), {
    noteActionAuthRefusal: (err, lease) => {
      judged.push(err.status);
      return blockedState.noteActionAuthRefusal(err, { selfInstanceId: SELF, verifyOnce });
    },
  });
  const view = phone.createOwnerAskView({ request: api.request, container: () => host });
  await view.refresh();
  const results = await Promise.all(asks.map((card) => view.decide(null, BOX, card.id, 'allow')));
  assert.equal(results.length, N, 'every card got exactly one result');
  assert.ok(results.every((r) => r.ok === false && r.status === 401), 'each result is the one refusal');
  assert.deepEqual(judged, Array.from({ length: N }, () => 401), 'each 401 was judged by its own card');
  assert.equal(identityReads, 1, 'the single-flight identity read ran ONCE for all 20 (no duplicate verify)');
  assert.deepEqual(spies.handleMobileAuthError, [], 'the page recovery never ran');
  assert.equal(spies.invalidate, 0, 'the lease was never retired');
  releaseRead(true);
  await gate;
});

// The ONE unit for every "needs you" number is an ASK. The
// core pill now defaults to "N ask"/"N asks" (was "N need you"); a caller can still override the noun.
test('the core pill defaults to "N ask"/"N asks"; a caller may override the noun', () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  assert.match(inbox.renderOwnerAskPill({ total: 1, oldest: null }, {}), />1 ask<\/button>$/);
  assert.match(inbox.renderOwnerAskPill({ total: 4, oldest: null }, {}), />4 asks<\/button>$/);
  assert.match(inbox.renderOwnerAskPill({ total: 1, oldest: null }, { countNoun: 'request' }), />1 request<\/button>$/);
  assert.match(inbox.renderOwnerAskPill({ total: 4, oldest: null }, { countNoun: 'request' }), />4 requests<\/button>$/);
  assert.equal(phone.OWNER_ASK_PILL_NOUN, 'ask', 'the phone names the same unit as the core default');
});

test('the phone home tile names the unit — "N Asks"', () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  // The count filter renders the tile through a `btn(...)` helper, so the label ends the template, not `</button>`.
  assert.match(APP_SOURCE, /<strong>\$\{view\.askNeedsYou != null \? view\.askNeedsYou : c\.needs_you\}<\/strong> Asks(<\/button>|`)/, 'the tile counts asks and names them');
  // The older tile wording stays gone (it truncated at 390px).
  assert.doesNotMatch(APP_SOURCE, /c\.needs_you === 1 \? 'session needs' : 'sessions need'/, 'the older tile wording is gone');
  // The tile reads the ONE shared unit — app.js derives view.askNeedsYou from the phone owner-ask module.
  // It is fed `askRows` (the whole needs-you list, count-filter aware) rather than `view.byBucket.needs_you`.
  assert.match(APP_SOURCE, /view\.askNeedsYou = globalThis\.CtmPhoneOwnerAsks\?\.needsYouAskTotal\?\.\(askRows\)/, 'the tile count comes from the shared unit helper');
  assert.match(APP_SOURCE, /key === 'needs_you' && view\.askNeedsYou != null \? view\.askNeedsYou : view\.counts\[key\]/, 'the NEEDS YOU section header reads the same unit');
  assert.match(inbox.renderOwnerAskPill({ total: 1, oldest: null }, { countNoun: phone.OWNER_ASK_PILL_NOUN }), />1 ask<\/button>$/);
});

// The relayed-refusal sentence names the coordinator only when a name is KNOWN — an ask frame
// carries no `hubName`, and "…refused This computer's relay…" was a mid-sentence capital naming nothing.
test('a relayed refusal says "the relay of your answer" unnamed, and "<hub>\'s relay" when named', () => {
  const outcome = require('../public/js/core/owner-asks-outcome.js');
  const relayed = {
    ok: false, status: 502,
    body: {
      error: 'owner_refused_relay', machine: BOX, answeredBy: BOX, relayedBy: SELF,
      upstream: { status: 403, error: 'owner_required', auth_error: '' },
    },
  };
  const frame = ask({ kind: 'access' });
  assert.equal(outcome.ownerAskOutcomeText(frame, relayed, {}).text,
    'box-beta refused the relay of your answer (owner_required). Your phone is still paired. Answer it on box-beta.');
  assert.equal(outcome.ownerAskOutcomeText({ ...frame, hubName: 'hub-a' }, relayed, {}).text,
    "box-beta refused hub-a's relay of your answer (owner_required). Your phone is still paired. Answer it on box-beta.");
  assert.equal(outcome.ownerAskOutcomeText(frame, relayed, { hubName: 'hub-b' }).text,
    "box-beta refused hub-b's relay of your answer (owner_required). Your phone is still paired. Answer it on box-beta.");
});

// ===========================================================================================
// One-tap decides.
//
// The passkey step-up ceremony was removed: a phone decide is ONE
// plain POST per id — no authorized-action runner, no passkey sheet, and no retry. (The earlier worry that
// a result line was wiped by the next read still holds: a result line outlives the read.)
// ===========================================================================================

test('one tap posts exactly one decide request and never runs a ceremony runner', async () => {
  const host = fakeHost();
  const posts = [];
  let runnerCalls = 0;
  const { request } = fakeRequest((requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) {
      posts.push(options.body);
      return { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'browser', origins: ['https://github.com'], ttlSec: 3600 } };
    }
    return mergedOf([ask({ id: 'approval:a1', machine: BOX, sessionLabel: 'lane 1' })]);
  });
  // A runner is handed in exactly as app.js does; a decide must not use it — the passkey step-up ceremony
  // was removed, so the tap is one plain send.
  const view = phone.createOwnerAskView({
    request, runAuthorizedAction: async (action) => { runnerCalls += 1; return action(); }, hasWebAuthn: () => true, container: () => host,
  });
  await view.refresh();
  const outcome = await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));

  assert.equal(posts.length, 1, 'exactly one POST — no retry');
  assert.deepEqual(posts[0], { machine: BOX, id: 'approval:a1', decision: 'allow' });
  assert.equal(runnerCalls, 0, 'a decide never runs the authorized-action runner');
  assert.equal(outcome.result.ok, true, 'the caller gets the applied result');
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Allowed lane 1 to use github\.com for 1 h/, 'and the applied sentence');
  assert.doesNotMatch(host.innerHTML, /passkey/i, 'never a passkey prompt');
});

test('a grouped card posts once per id in one tap — no runner, no retry', async () => {
  const host = fakeHost();
  const posts = [];
  let runnerCalls = 0;
  const { request } = fakeRequest((requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) {
      posts.push(options.body.id);
      return { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'read', ttlSec: 600 } };
    }
    return mergedOf([accessAsk({ id: 'access:p1' }), accessAsk({ id: 'access:p2' })]);
  });
  const view = phone.createOwnerAskView({
    request, runAuthorizedAction: async (action) => { runnerCalls += 1; return action(); }, hasWebAuthn: () => true, container: () => host,
  });
  await view.refresh();
  const outcome = await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'access:p1,access:p2',
  })));

  assert.equal(runnerCalls, 0, 'a grouped decide never runs the runner');
  assert.deepEqual(posts, ['access:p1', 'access:p2'], 'exactly one POST per member — never a second pass');
  assert.equal(outcome.outcome.cls, 'applied');
  assert.match(outcome.outcome.text, /for 2 sessions$/, 'the aggregated applied sentence counts the members');
});

test('a refused decide is one plain refusal — one POST, and nothing after it', async () => {
  const host = fakeHost();
  const posts = [];
  const { request } = fakeRequest((requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) { posts.push(options.body); return Promise.reject(httpError(403, { error: 'step_up_required' })); }
    return mergedOf([ask({ id: 'approval:a1', machine: BOX })]);
  });
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  const outcome = await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));

  assert.equal(outcome.action, 'decide');
  assert.equal(posts.length, 1, 'the one refused POST, and NOTHING after it (no retry, no ceremony)');
  assert.equal(outcome.outcome.cls, 'refused');
  assert.equal(outcome.outcome.type, 'error');
  assert.doesNotMatch(host.innerHTML, /passkey/i, 'never a passkey prompt');
});

test('a tap posts exactly once whatever the realm — no WebAuthn gate remains', async () => {
  const host = fakeHost();
  const posts = [];
  const { request } = fakeRequest((requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) {
      posts.push(options.body);
      return { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'read', ttlSec: 600 } };
    }
    return mergedOf([ask({ id: 'approval:a1', machine: BOX }), ask({ id: 'approval:a2', machine: BOX })]);
  });
  // A realm that reports no WebAuthn changes nothing: the ceremony is gone, so the tap is still one send.
  const view = phone.createOwnerAskView({ request, hasWebAuthn: () => false, container: () => host });
  await view.refresh();
  const outcome = await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));

  assert.equal(posts.length, 1, 'exactly one POST — the removed WebAuthn gate changes nothing');
  assert.equal(outcome.outcome.cls, 'applied');
  assert.doesNotMatch(host.innerHTML, /passkey/i, 'never a passkey prompt');
});

test('a refused notice survives 3 refreshes and is gone after its 20 s TTL (fake clock)', async () => {
  const host = fakeHost();
  let now = 1_700_000_000_000;
  const { request } = fakeRequest((requestPath) => (requestPath === phone.DECIDE_PATH
    ? Promise.reject(httpError(503, { error: 'machine_unreachable', machineName: 'box-beta' }))
    : mergedOf([ask({ id: 'approval:a1', machine: BOX })])));
  const view = phone.createOwnerAskView({ request, container: () => host, now: () => now });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));
  assert.match(host.innerHTML, /box-beta is unreachable/, 'the refusal is on the card');

  for (let i = 0; i < 3; i += 1) {
    await view.refresh();
    assert.match(host.innerHTML, /box-beta is unreachable/, `the refusal survives read ${i + 1}`);
  }
  now += 20_000; // exactly at the TTL: not yet expired (`> ttl`)
  view.render();
  assert.match(host.innerHTML, /box-beta is unreachable/, 'still showing at exactly its TTL');
  now += 1;
  view.render();
  assert.doesNotMatch(host.innerHTML, /box-beta is unreachable/, 'gone once its own 20 s TTL elapses');
});

test('an applied card that leaves the set leaves its sentence on the machine host line for its TTL', async () => {
  const host = fakeHost();
  let now = 1_700_000_000_000;
  const { request } = fakeRequest((requestPath) => (requestPath === phone.DECIDE_PATH
    ? { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'browser', origins: ['https://github.com'], ttlSec: 3600 } }
    : mergedOf([ask({ id: 'approval:a1', machine: BOX, sessionLabel: 'lane 1' })])));
  const view = phone.createOwnerAskView({ request, container: () => host, now: () => now });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  })));

  assert.doesNotMatch(host.innerHTML, /data-owner-ask-item=/, 'the applied card is gone');
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Allowed lane 1 to use github\.com for 1 h/, 'the sentence is on the HOST line');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-notice-for=/, 'a departed card falls back to the machine host line, not a card key');
  // It survives a read (the line moved to the host and lives out its remaining TTL there)...
  await view.refresh();
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Allowed lane 1 to use github\.com for 1 h/);
  // ... but only for its remaining 8 s (an ok sentence).
  now += 8001;
  view.render();
  assert.equal(host.innerHTML, '', 'after 8 s the host line expires and the host folds away');
  assert.equal(host.hidden, true);
});

test('a grouped card with one failure reports "1 of 2 not applied: <the first refusal>"', async () => {
  const host = fakeHost();
  const { request } = fakeRequest((requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) {
      return options.body.id === 'access:p1'
        ? Promise.reject(httpError(400, { error: 'browser_ask_origin_missing' }))
        : { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'read', ttlSec: 600 } };
    }
    return mergedOf([accessAsk({ id: 'access:p1' }), accessAsk({ id: 'access:p2' })]);
  });
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  const outcome = await view.handleClick(clickOn(nodeWith({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'access:p1,access:p2',
  })));

  assert.equal(outcome.outcome.cls, 'refused');
  assert.ok(host.innerHTML.includes('1 of 2 not applied: Choose which sites to allow on the Machines page'),
    'the aggregated refusal names the count and the first reason');
  assert.equal(outcome.results.length, 2, 'per-id results are kept, not just the last');
});

test('two taps are two independent single sends — no ceremony, no shared window', async () => {
  const host = fakeHost();
  const decidePosts = [];
  const { request } = fakeRequest((requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) {
      decidePosts.push(options.body.id);
      return { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'read', ttlSec: 600 } };
    }
    return mergedOf([ask({ id: 'approval:a1', machine: BOX }), ask({ id: 'approval:a2', machine: BOX })]);
  });
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1' })));
  await view.handleClick(clickOn(nodeWith({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a2' })));

  assert.deepEqual(decidePosts, ['approval:a1', 'approval:a2'], 'exactly one POST per tap — never a retry');
});

// --- settled host lines -------------

test('the phone shows each settled host line ONCE (a host notice with its own TTL)', async () => {
  const host = fakeHost();
  let clock = 1_700_000_000_000;
  const settled = { machine: BOX, id: 'access:p1', decision: 'allow', outcome: 'delivered', detail: null, at: clock };
  const { request } = fakeRequest(() => mergedOf(
    [ask({ id: 'approval:a1', machine: BOX })],
    [{ machine: BOX, machineName: 'box-beta', stale: false, derived: false, bootId: 'b1', seq: 1, health: 'reachable', queuedSettled: [settled] }],
  ));
  const view = phone.createOwnerAskView({ request, container: () => host, now: () => clock });
  await view.refresh();
  assert.match(host.innerHTML, /data-owner-ask-notice[^>]*>Applied — your Allow for box-beta was applied\./,
    'the settled sentence rides a host notice');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-settled="1"/, 'the phone never draws the settled row inline');

  // 5 s later the line is still within its TTL and is NOT re-added (a re-add would reset its clock).
  clock += 5000;
  view.render();
  assert.match(host.innerHTML, /Applied — your Allow for box-beta was applied\./);

  // 10 s later the notice has expired AND is not re-added on the read — the once-each memory holds.
  clock += 5000;
  view.render();
  assert.doesNotMatch(host.innerHTML, /Applied — your Allow for box-beta was applied\./,
    'the line is shown once and then expires; a refresh does not repeat it');
});

// ── ONE unit, ONE source. The counter fixture
// is ONE session holding TWO open asks; every count helper and every rendered label, on BOTH surfaces,
// must read 2 and must name the same word — "ask(s)". A needs-you session the popover lists no ask item
// for (the terminal's own CLI approval) is still ONE ask, so the header can never undercount the pill.
test('one session with two open asks reads 2 in every counter and every label', async () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  const SESSION = 'sess-two';
  const payload = mergedOf([
    ask({ id: 'question:q1', kind: 'question', sessionId: SESSION, actions: ['reply', 'open'], options: [], title: 'Which arm?' }),
    ask({ id: 'approval:a1', kind: 'approval', sessionId: SESSION }),
  ]);

  // 1. THE one shared function, read directly (public/js/core/owner-asks-inbox.js#ownerAskUnit).
  assert.equal(inbox.ownerAskUnit(payload, []).total, 2, 'the ONE unit counts both asks of the one session');
  assert.equal(inbox.ownerAskCountForSession(payload, SESSION), 2, 'the per-session count agrees — same source');

  // 2. The core pill: the desktop top-bar pill and the phone chip both render through it.
  assert.match(inbox.renderOwnerAskPill(inbox.ownerAskUnit(payload, []), {}), />2 asks<\/button>$/, 'the pill names the unit');

  // 3. Desktop: the mounted pill and the two page globals public/index.html's sidebar reads.
  const chunk = () => ({ innerHTML: '', hidden: true, addEventListener() {}, querySelectorAll: () => [] });
  const root = chunk(); const panel = chunk();
  const mount = inbox.mountOwnerAskInbox({ root, panel, getMerged: () => payload, notify: () => {}, isViewing: () => true });
  mount.sync();
  assert.match(root.innerHTML, />2 asks</, 'the mounted desktop pill reads 2 asks');
  assert.equal(globalThis.CtmOwnerAsks.needsYouAskTotal([SESSION]), 2, 'the sidebar NEEDS YOU header counts the same 2');
  assert.equal(globalThis.CtmOwnerAsks.askCountForSession(SESSION), 2, 'and the sidebar row label reads the same 2');
  assert.equal(globalThis.CtmOwnerAsks.needsYouAskTotal([SESSION, 'sess-cli']), 3,
    'a needs-you session the popover lists no ask for still counts as ONE ask');

  // 4. Phone: the same union, the same word — the chip, the tile/header helper and the per-row count.
  const host = fakeHost();
  const view = phone.install({ request: async () => payload, container: () => host, document: fakeDoc() });
  await view.refresh();
  phone.noteNeedsYouSessions([SESSION]);
  assert.equal(phone.needsYouAskTotal([SESSION]), 2, 'the phone tile/section header count the same 2');
  assert.equal(phone.askCountForSession(SESSION), 2, 'the phone row label reads the same 2');
  assert.match(host.innerHTML, />2 asks</, 'the phone chip names the unit');
  assert.equal(phone.renderOwnerAskHost(payload, {}).total, 2, 'the rendered phone host agrees');
  assert.equal(phone.OWNER_ASK_PILL_NOUN, 'ask', 'and the phone names the same word');
});

// The sidebar header itself: public/index.html paints the NEEDS YOU header BEFORE the
// first /api/owner-asks payload lands, so a header that counted rows read "Needs You (1)" while the pill
// read "2 asks" — and the separators never re-drew. The header must read the SAME unit as the pill, and
// the no-arg form the desktop tick uses must resolve the ids index.html pushed (noteNeedsYouSessions).
test('the desktop sidebar header reads the same open-ask unit as the pill, not the row count', async () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  const SESSION = 'sess-side-two';
  const payload = mergedOf([
    ask({ id: 'question:q2', kind: 'question', sessionId: SESSION, actions: ['reply', 'open'], options: [], title: 'Which arm?' }),
    ask({ id: 'approval:a2', kind: 'approval', sessionId: SESSION }),
  ]);
  const chunk = () => ({ innerHTML: '', hidden: true, addEventListener() {}, querySelectorAll: () => [] });
  const root = chunk(); const panel = chunk();
  const mount = inbox.mountOwnerAskInbox({ root, panel, getMerged: () => payload, notify: () => {}, isViewing: () => true });
  mount.sync();
  // index.html's renderSessionList pushes the ids it drew and asks for the count in the same pass; the
  // desktop tick then polls the NO-ARG form. Over the pushed ids it must count open ASKS (this one session
  // holds two), never the single row it drew — so the header can never disagree with the pill beside it.
  globalThis.CtmOwnerAsks.noteNeedsYouSessions([SESSION]);
  assert.equal(globalThis.CtmOwnerAsks.needsYouAskTotal(), 2, 'the no-arg header count resolves the pushed ids and counts ASKS, not rows');
  assert.equal(globalThis.CtmOwnerAsks.needsYouAskTotal([SESSION]), 2, 'the explicit form agrees');
  assert.equal(globalThis.CtmOwnerAsks.needsYouAskTotal([SESSION, 'sess-cli']), 3, 'and a second needs-you session with no ask row adds exactly ONE ask');
  // The count is no longer the only half: the list draws one card per
  // counted ask. SESSION holds two asks (two ask cards); 'sess-cli' holds none (one session card). 3 === 3.
  const drawn = inbox.renderOwnerAskInbox(payload, { needsYouSessions: [SESSION, 'sess-cli'] });
  assert.equal(cardCount(drawn), 3, 'the list draws one card per counted ask: 2 ask items + the sess-cli session card');
  assert.match(drawn, /data-owner-ask-session="sess-cli"/, 'the uncovered session is the card the count already named');
  assert.equal(cardCount(drawn), inbox.ownerAskUnit(payload, [SESSION, 'sess-cli']).total, 'the invariant: count === cards');
  assert.match(root.innerHTML, />2 asks</, 'the pill the header must match reads 2 asks');
  // The fix for the paint-order bug is the tick's change-detection: read the unit with no args and
  // re-render the list only when it moved (the header is otherwise drawn once, before the payload lands).
  // That wiring moved out of the line-frozen public/index.html: the page calls the module
  // in one line, and public/js/core/owner-asks-inbox.js holds the comparison (CORE_SOURCE above).
  assert.match(CORE_SOURCE, /needsYouAskTotal\(\)/, 'the desktop tick reads the shared unit through the no-arg form');
  assert.match(CORE_SOURCE, /_askUnitPainted[\s\S]{0,400}render\(true\)/,
    'and re-renders the list when that unit changes, so the header self-corrects instead of staying at the row count');
  const DESKTOP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(DESKTOP_SOURCE, /globalThis\.CtmOwnerAsks\?\.ownerAskCatchUpUnit\?\.\(renderSessionList\)/,
    'the page wires the module comparison in one line');
});

// The `[data-owner-ask-card]` count the count === cards invariant reads (hoisted: the one-unit case above
// already asserts it, and this file sits near its 1500-line cap, so the helper is a declaration, not a const).
function cardCount(html) { return (html.match(/data-owner-ask-card="1"/g) || []).length; }

// The counts row is app.js's own (`renderHomeCounts`, data-home-jump=
// "needs_you") and app.js flips aria-pressed in its BUBBLE-phase handler — so this module reads the
// PRE-click state in the CAPTURE phase and remembers the fold to restore when the tab is un-pressed.
test('pressing the N Asks count tab opens the list; un-pressing restores the prior fold', async () => {
  const host = fakeHost(); const doc = fakeDoc();
  const { request } = fakeRequest(() => mergedOf([ask({})]));
  const view = phone.install({ request, container: () => host, document: doc });
  await view.refresh();
  assert.equal(view.isExpanded(), false, 'the list starts folded');
  const countTab = (pressed) => ({ attrs: { 'data-home-jump': 'needs_you', 'aria-pressed': pressed }, getAttribute(n) { return this.attrs[n] ?? null; }, closest(sel) { return sel === '[data-home-jump="needs_you"]' ? this : null; } });
  const tab = countTab('false');
  doc.fire('click', { target: tab, preventDefault() {} });
  assert.equal(view.isExpanded(), true, 'pressing the Asks tab shows what it counts, without tapping the pill');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-phone-list[^>]* hidden/);
  tab.attrs['aria-pressed'] = 'true';
  doc.fire('click', { target: tab, preventDefault() {} });
  assert.equal(view.isExpanded(), false, 'un-pressing restores the prior fold');
  assert.match(host.innerHTML, /data-owner-ask-phone-list[^>]* hidden/);
  host.fire('click', clickOn(nodeWith({ 'data-owner-ask-pill': '' }))); await new Promise((r) => setImmediate(r)); // the owner opens it by hand
  const restores = countTab('false'); doc.fire('click', { target: restores, preventDefault() {} }); restores.attrs['aria-pressed'] = 'true'; doc.fire('click', { target: restores, preventDefault() {} });
  assert.equal(view.isExpanded(), true, 'un-pressing restores the state the owner had before the press');
  assert.match(PHONE_SOURCE, /_ctmPhoneOwnerAsksCountTabBound/, 'the count-tab listener has its own install guard');
  const at = PHONE_SOURCE.indexOf("doc.addEventListener('click'"); assert.ok(at > 0 && PHONE_SOURCE.slice(at, at + 900).includes('}, true)'), 'and it is capture-phase, so it reads aria-pressed before app.js flips it');
});
