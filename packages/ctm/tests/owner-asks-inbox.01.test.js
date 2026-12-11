'use strict';
// @test-inputs: ../public/js/core/owner-asks-inbox.js ../public/js/core/pending-grant-pill.js ../public/js/core/grant-card.js ../public/js/ws/live-dispatch.js ../public/index.html ../public/js/index/

// The owner-wide "N need you" pill, its dropdown inbox, the notification for a NEW item, the
// decide route, and the mirror-session chip's decision.
//
// Tier: unit. Everything here is a pure function or a hand-written DOM double — no port, no process, no
// browser (the browser check runs on /ctm-dev and is not this file's).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
// public/js/core/grant-card.js is a browser-classic V3 served program (contributing/split-files.md):
// the served URL is its only executable form, so a node consumer runs the CAPTURED bytes in a vm realm
// whose `module` receives the file's own `module.exports`; the old `require('../public/js/core/grant-card')`
// reads the split descriptor and yields {}. Publish the three helpers pending-grant-pill.js and
// owner-asks-external.js borrow on `globalThis`, exactly as index.html's <script> order does.
test.before(async () => {
  const realm = { module: { exports: {} }, console };
  realm.require = Module.createRequire(path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js'));
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card.js'), realm);
  for (const name of ['grantActionSummary', 'rowPendingGrantsOf', 'rowPendingGrantCountOf']) globalThis[name] = realm.module.exports[name];
});
const inbox = require('../public/js/core/owner-asks-inbox.js');
const pill = require('../public/js/core/pending-grant-pill.js');
const liveDispatch = require('../public/js/ws/live-dispatch.js');
const { lineCount, indexHtmlCeiling } = require('./helpers/file-size-ceiling');
const SELF = 'instance-self-0001';
const BOX = 'instance-box-0002';
const G_LOCAL = 'g_0000000000000001';
const G_BOX_OLD = 'g_0000000000000002';
const G_BOX_NEW = 'g_0000000000000003';
const GIT_TARGET = { remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) };
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}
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
    machines: machines || [{ machine: BOX, machineName: 'box-beta', stale: false, derived: false, bootId: 'b1', seq: 1 }],
    asks: asks,
  };
}
// --- the DOM dust the mount is written against (the grant-card.test.js / pending-grant-pill.test.js style)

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
function clickEvent(attrs) {
  const node = {
    disabled: false,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  const present = (selector, name) => selector === '[' + name + ']' && attrs[name] !== undefined && attrs[name] !== null;
  return {
    node,
    target: {
      closest: (selector) => (present(selector, 'data-owner-ask-decision') || present(selector, 'data-owner-ask-open')
        || present(selector, 'data-owner-ask-pill')) ? node : null,
    },
    preventDefault() {},
  };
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
// -------------------------------------------------------------------------------------------
// A 404 on GET falls back to the grants derived from state.sessions, with pendingGrantTotals'
// own numbers.
// -------------------------------------------------------------------------------------------

function sessionsWithGrants() {
  const grant = (id, action, target, createdAt) => ({ id, action, target, created_at: createdAt, expires_at: null });
  return new Map([
    ['em-local', {
      meta: {
        machineName: 'box-alpha', pendingGrantCount: 1,
        pendingGrants: [grant(G_LOCAL, 'npm_publish', { package: 'demo-pkg', version: '1.2.3' }, '2026-11-16T05:00:00.000Z')],
      },
    }],
    ['em-box', {
      meta: {
        machine: BOX, machineName: 'box-beta', pendingGrantCount: 2,
        pendingGrants: [
          grant(G_BOX_OLD, 'git_push', GIT_TARGET, '2026-11-16T00:00:00.000Z'),
          grant(G_BOX_NEW, 'restart_primary', { service: 'ctm', machine: 'box-beta' }, '2026-11-16T06:00:00.000Z'),
        ],
      },
    }],
  ]);
}
// ===========================================================================================
// Placement maths, the top layer, dismissal + listener hygiene, and the row
// anatomy. Still tier: unit — pure functions, hand-written DOM doubles, no port and no browser.
// ===========================================================================================

const NOW = 1_700_000_000_000;
const ANCHOR_RECT = { top: 8, bottom: 36, left: 1300, right: 1380, width: 80, height: 28 };
const VIEWPORT = { width: 1568, height: 900 };
// --- DOM doubles: only what mountOwnerAskInbox touches (style, hidden, focus, listeners, contains) ---

function domNode(tag, attrs) {
  const node = {
    tagName: tag, className: '', hidden: false, innerHTML: '', focused: false,
    attrs: Object.assign({}, attrs || {}), style: {}, handlers: [], children: [],
    setAttribute(name, value) { node.attrs[name] = value; },
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
    appendChild(child) { node.children.push(child); return child; },
    addEventListener(type, fn) { node.handlers.push({ type, fn }); },
    removeEventListener(type, fn) { node.handlers = node.handlers.filter((h) => h.fn !== fn); },
    focus() { node.focused = true; },
    contains(child) { return child === node || node.children.includes(child); },
    closest() { return null; },
    fire(type, event) { for (const handler of [...node.handlers]) if (handler.type === type) handler.fn(event); },
  };
  return node;
}
/** A DOM double that only tracks add/removeEventListener — the listener-count assertion reads it. */
function domListenerList() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const index = listeners.findIndex((entry) => entry.type === type && entry.fn === fn);
      if (index >= 0) listeners.splice(index, 1);
    },
    fire(type, event) { for (const entry of [...listeners]) if (entry.type === type) entry.fn(event); },
  };
}
function domDoc() {
  return Object.assign(domListenerList(), {
    hidden: false, title: '', head: domNode('head'), body: domNode('body'), documentElement: domNode('html'),
  });
}
function domWin() {
  return Object.assign(domListenerList(), { innerWidth: VIEWPORT.width, innerHeight: VIEWPORT.height });
}
/** The panel: the top-layer API is present only when `withPopover`, and its size is measurable. */
function domPanel(withPopover) {
  const panel = domNode('div');
  panel.hidden = true;
  panel.offsetWidth = 420;
  panel.offsetHeight = 300;
  panel.popoverShows = 0;
  panel.popoverHides = 0;
  if (withPopover) {
    panel.showPopover = function showPopover() { panel.popoverShows += 1; };
    panel.hidePopover = function hidePopover() { panel.popoverHides += 1; };
  }
  return panel;
}
/** The chip's container: the current `[data-owner-ask-pill]` button, re-queried on every placement. */
function domRoot(rect) {
  const root = domNode('span');
  const button = domNode('button');
  button.getBoundingClientRect = () => rect;
  root.querySelector = (selector) => (selector === '[data-owner-ask-pill]' ? button : null);
  root.pill = button;
  return root;
}
function mountedDom(opts) {
  const options = opts || {};
  const root = domRoot(ANCHOR_RECT);
  const panel = domPanel(options.showPopover !== false);
  const doc = domDoc();
  const win = domWin();
  const mount = inbox.mountOwnerAskInbox(Object.assign({
    root: root, panel: panel, doc: doc, window: win, notify: () => {}, now: () => NOW,
  }, options.mount || {}));
  return { root: root, panel: panel, doc: doc, win: win, mount: mount };
}
// ===========================================================================================
// The client half of
// "answer a single-select terminal choice from the inbox": one button per option, and the exact
// {machine,id,decision:'choose',value,fingerprint} body a click posts. Still tier: unit.
// ===========================================================================================

const CHOICE_FINGERPRINT = 'f74c45ac';
/** A choice ask as lib/owner-asks.js `choiceAsks` emits it once a menu was captured. */
function choiceAsk(overrides) {
  return ask(Object.assign({
    id: 'choice:sess-1', kind: 'choice', sessionId: 'sess-1', title: 'Which agent should handle this?',
    detail: '', actions: ['choose', 'open'], ref: {},
    choice: {
      fingerprint: CHOICE_FINGERPRINT,
      title: 'Which agent should handle this?',
      options: [{ value: '1', label: 'Claude Code' }, { value: '2', label: 'Codex' }, { value: '3', label: 'Both' }],
    },
  }, overrides || {}));
}
// ===========================================================================================
// The access row that opens its CALLER, and the display-only grouping of
// identical access asks — one row, " · N sessions", one decide per member id.
// ===========================================================================================

/** The row lib/owner-asks.js frames for a pending hub-bridge ask (caller-named, session-less). */
function accessAsk(overrides) {
  return ask(Object.assign({
    id: 'access:p1', kind: 'access', machine: BOX, machineName: 'box-beta', sessionId: '', sessionLabel: '',
    title: 'Fix login wants to read files on box-beta',
    detail: 'mcp.list',
    actions: ['allow', 'deny', 'open'],
    ref: {
      pendingId: 'p1', tier: 'read', callerMachine: 'inst-C', callerSessionId: 'caller-s-1',
      openSessionId: 'caller-s-1', source: 'chrome-door', lane: 'peer',
    },
  }, overrides || {}));
}
// -------------------------------------------------------------------------------------------
// ownerAskTotals counts ALL kinds; the pill reads "N need you"; nothing waiting is hidden.
// -------------------------------------------------------------------------------------------

test('ownerAskTotals counts every kind and names the oldest item', () => {
  const merged = mergedOf([
    ask({ id: 'grant:g1', kind: 'grant', actions: ['open'], createdAt: 1_700_000_003_000 }),
    ask({ id: 'question:q1', kind: 'question', actions: ['open'], createdAt: 1_700_000_001_000 }),
    ask({ id: 'approval:a1', kind: 'approval', actions: ['allow', 'deny', 'open'], createdAt: 1_700_000_002_000 }),
    ask({ id: 'access:acc1', kind: 'access', machine: SELF, actions: ['allow', 'deny', 'open'], createdAt: 1_700_000_004_000 }),
  ]);
  const totals = inbox.ownerAskTotals(merged);
  assert.equal(totals.total, 4, 'grants are counted with every other kind');
  assert.equal(totals.decidable, 2, 'only the items carrying allow/deny can be answered here');
  assert.equal(totals.oldest.id, 'question:q1');
  assert.deepEqual(inbox.ownerAskTotals(null), { total: 0, decidable: 0, oldest: null });
  assert.deepEqual(inbox.ownerAskTotals({ asks: 'nonsense' }), { total: 0, decidable: 0, oldest: null });
});
test('the pill reads "N need you" and renders nothing at zero', () => {
  assert.equal(inbox.renderOwnerAskPill({ total: 0, oldest: null }, {}), '');
  const html = inbox.renderOwnerAskPill(inbox.ownerAskTotals(mergedOf([ask({})])), {});
  assert.match(html, /^<button type="button"/);
  assert.match(html, />1 ask<\/button>$/);
  assert.match(html, /class="pending-grant-pill owner-ask-pill"/);
  assert.match(html, /data-owner-ask-pill/);
  assert.match(html, /color:var\(--yellow, #e0af68\)/, 'the program-lanes-waiting colour, inline');
  assert.match(html, /title="Bash: git push — box-beta"/, 'the oldest item, with the machine it is on');
});
test('the mounted pill hides itself at zero and shows the count otherwise', () => {
  const root = fakeEl('span');
  const panel = fakeEl('div');
  let merged = mergedOf([]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, notify: () => {}, isViewing: () => true,
  });
  mount.sync();
  assert.equal(root.innerHTML, '');
  assert.equal(root.hidden, true);
  merged = mergedOf([ask({}), ask({ id: 'grant:g1', kind: 'grant', actions: ['open'] })]);
  mount.sync();
  assert.equal(root.hidden, false);
  assert.match(root.innerHTML, />2 asks</);
});
// -------------------------------------------------------------------------------------------
// decideOwnerAsk posts the exact body; a 409 comes back as {ok:false, status:409, body}; the
// mounted inbox drops the item and toasts "Already decided".
// -------------------------------------------------------------------------------------------

test('decideOwnerAsk POSTs exactly {machine, id, decision} to /api/owner-asks/decide', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'resolved' }));
  const result = await inbox.decideOwnerAsk(fetches, { machine: BOX, id: 'approval:a1', decision: 'allow' });
  assert.deepEqual(result, { ok: true, status: 200, body: { ok: true, state: 'resolved' } });
  assert.equal(fetches.calls.length, 1);
  assert.equal(fetches.calls[0].url, '/api/owner-asks/decide');
  assert.equal(fetches.calls[0].options.method, 'POST');
  assert.equal(fetches.calls[0].options.body, '{"machine":"instance-box-0002","id":"approval:a1","decision":"allow"}');
  // The access-ask extras ride only when the caller supplied them.
  const withTtl = fakeFetch(async () => jsonResponse(200, {}));
  await inbox.decideOwnerAsk(withTtl, { machine: BOX, id: 'access:acc1', decision: 'deny', ttlSec: 60, always: true });
  assert.equal(withTtl.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"access:acc1","decision":"deny","ttlSec":60,"always":true}');
});
test('a 409 is surfaced as {ok:false, status:409, body} and the inbox drops the item', async () => {
  const decisionBody = { error: 'already_decided', decidedBy: BOX, decidedAt: 1_700_000_009_000 };
  const fetches = fakeFetch(async () => jsonResponse(409, decisionBody));
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const notes = [];
  const merged = mergedOf([ask({})]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, fetchImpl: fetches, now: () => 1_700_000_000_000,
    notify: () => {},
    notifyOutcome: (item, outcome, options) => notes.push({ id: item && item.id, message: outcome.text, type: outcome.type, kind: options && options.kind }),
    isViewing: () => false,
  });
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/);

  panel.fire('click', clickEvent({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  }));
  await flush();
  await flush();

  assert.equal(fetches.calls.length, 1, 'one decide POST');
  assert.equal(fetches.calls[0].options.body, '{"machine":"instance-box-0002","id":"approval:a1","decision":"allow"}');
  assert.equal(panel.innerHTML.includes('data-owner-ask-item="instance-box-0002/approval:a1"'), false,
    'the item is removed locally');
  // One sentence for every answer that lost the race, whatever was clicked.
  assert.deepEqual(notes.filter((note) => note.kind === 'decision'),
    [{ id: 'approval:a1', message: 'Already answered', type: 'info', kind: 'decision' }]);
  assert.equal(root.hidden, true, 'nothing is left waiting');

  // The module's own 409 shape, for callers that do not go through the mount.
  assert.deepEqual(await inbox.decideOwnerAsk(fetches, { machine: BOX, id: 'approval:a1', decision: 'allow' }),
    { ok: false, status: 409, body: decisionBody });
});
// The incident's own shape. The owner answers an ask the serving box has already
// pruned; the route says `ask_expired`. It is NOT an answer — nothing was granted — so the row STAYS,
// the buttons come back, and the sentence is the server's own (never "Already answered", which read as
// success and dropped the row).
test('an ask the server no longer holds keeps its row, spells out the refusal, and hides nothing', async () => {
  const gone = "This ask is no longer open on box-beta; the agent's next call will raise a new one";
  const fetches = fakeFetch(async () => jsonResponse(409, { error: 'ask_expired', message: gone }));
  const panel = fakeEl('div');
  const notes = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, fetchImpl: fetches, getMerged: () => mergedOf([ask({})]),
    notify: () => {},
    notifyOutcome: (item, outcome, options) => notes.push({ message: outcome.text, type: outcome.type, kind: options && options.kind }),
    now: () => 1_700_000_000_000,
  });
  mount.sync();
  const event = clickEvent({ 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1' });
  panel.fire('click', event);
  await flush();
  await flush();

  assert.equal(panel.innerHTML.includes('data-owner-ask-item="instance-box-0002/approval:a1"'), true,
    'the row stays — this 409 answered nothing');
  assert.equal(event.node.disabled, false, 'and its buttons come back for a retry');
  assert.equal(mount.decided.size, 0, 'nothing was hidden as answered');
  assert.deepEqual(notes.filter((note) => note.kind === 'decision'),
    [{ message: gone, type: 'error', kind: 'decision' }], 'the server\'s sentence, surfaced as an error');

  // The bare module shape is unchanged: the route's body is what it said.
  assert.deepEqual(await inbox.decideOwnerAsk(fetches, { machine: BOX, id: 'approval:a1', decision: 'allow' }),
    { ok: false, status: 409, body: { error: 'ask_expired', message: gone } });
});
test('a failure that is neither 200 nor 409 keeps the item and re-enables its buttons', async () => {
  const fetches = fakeFetch(async () => jsonResponse(503, { error: 'machine_unreachable' }));
  const panel = fakeEl('div');
  const notes = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, fetchImpl: fetches, getMerged: () => mergedOf([ask({})]),
    notify: () => {},
    notifyOutcome: (item, outcome, options) => notes.push({ message: outcome.text, type: outcome.type, kind: options && options.kind }),
    now: () => 1_700_000_000_000,
  });
  mount.sync();
  const event = clickEvent({ 'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1' });
  panel.fire('click', event);
  await flush();
  await flush();
  assert.equal(panel.innerHTML.includes('data-owner-ask-item='), true, 'the item stays');
  assert.equal(event.node.disabled, false, 'the button is usable again');
  // The sentence names the machine and the next step, never the raw code.
  assert.equal(notes.at(-1).message, "box-beta is unreachable — try again when it's back");
  assert.equal(notes.at(-1).type, 'error');
});
// -------------------------------------------------------------------------------------------
// Render groups by machine, oldest first; a link-down machine is dimmed and NAMED ("can't
// reach … right now — answers are held and sent when the link is back"); its choose buttons are inert.
// -------------------------------------------------------------------------------------------

test('groups are per machine, oldest machine first, oldest item first inside', () => {
  const merged = mergedOf([
    ask({ id: 'approval:new', machine: 'm-b', machineName: 'beta', createdAt: 1_700_000_050_000 }),
    ask({ id: 'approval:old', machine: 'm-a', machineName: 'alpha', createdAt: 1_700_000_010_000 }),
    ask({ id: 'approval:mid', machine: 'm-b', machineName: 'beta', createdAt: 1_700_000_020_000 }),
  ], [{ machine: 'm-a', machineName: 'alpha' }, { machine: 'm-b', machineName: 'beta' }]);
  const html = inbox.renderOwnerAskInbox(merged, {});
  const alpha = html.indexOf('data-owner-ask-machine-head="m-a"');
  const beta = html.indexOf('data-owner-ask-machine-head="m-b"');
  assert.ok(alpha >= 0 && beta > alpha, 'the machine holding the OLDEST item comes first');
  assert.match(html, /<span class="owner-ask-machine-name">alpha<\/span>/);
  assert.ok(html.indexOf('approval:mid') < html.indexOf('approval:new'), 'oldest item first inside its group');
  assert.match(inbox.renderOwnerAskInbox(mergedOf([]), {}), /data-owner-ask-empty/);
});
test('a link-down machine is dimmed, says the answer is held, and Go to session stays live', () => {
  const merged = mergedOf([ask({ machine: 'm-gone', machineName: 'gone-box' })],
    [{ machine: 'm-gone', machineName: 'gone-box', stale: true }]);
  const html = inbox.renderOwnerAskInbox(merged, {});
  assert.match(html, /class="owner-ask-machine owner-ask-stale"/);
  assert.match(html, /data-owner-ask-stale="1"/);
  assert.match(html, /<span class="owner-ask-machine-state">can't reach gone-box right now — answers are held and sent when the link is back<\/span>/);
  assert.doesNotMatch(html, /<span class="owner-ask-machine-state">unreachable<\/span>/);
  // Allow and Deny stay ENABLED (they queue) and say so in their `title`…
  assert.match(html, /data-owner-ask-decision="allow" data-owner-ask-machine="m-gone" data-owner-ask-id="approval:a1" title="applied when gone-box is back \(held up to 24 h\)">Allow<\/button>/);
  assert.match(html, /data-owner-ask-decision="deny" data-owner-ask-machine="m-gone" data-owner-ask-id="approval:a1" title="applied when gone-box is back \(held up to 24 h\)">Deny<\/button>/);
  // …and the promise is a line of its own, so a stale card never shows a bare, unexplained Allow.
  assert.match(html, /<div class="owner-ask-detail" data-owner-ask-delivery="1">applied when gone-box is back \(held up to 24 h\)<\/div>/);
  // Reach is never consulted — no `sessionOnPage` ⇒ enabled.
  assert.match(html, /data-owner-ask-open="sess-1"[^>]*>Go to session<\/button>/);
  assert.doesNotMatch(html, /data-owner-ask-open="sess-1"[^>]*title=/);
  assert.equal((html.match(/disabled/g) || []).length, 0, 'no bare `disabled` attribute anywhere');
});
test('a stale machine keeps Allow/Deny live and the queue promise on every Allow choice', () => {
  const merged = mergedOf([accessAsk({ machine: 'm-gone', machineName: 'gone-box' })],
    [{ machine: 'm-gone', machineName: 'gone-box', stale: true }]);
  const html = inbox.renderOwnerAskInbox(merged, {});
  // The three Allow choices are the access ask's own buttons — all three stay live and carry the title.
  for (const ttl of ['3600', '28800']) {
    assert.match(html, new RegExp('data-owner-ask-decision="allow"[^>]*data-owner-ask-ttl="' + ttl + '"[^>]*title="applied when gone-box is back \\(held up to 24 h\\)"'));
  }
  assert.match(html, /data-owner-ask-always="1" title="applied when gone-box is back \(held up to 24 h\)"/);
  assert.doesNotMatch(html, /data-owner-ask-decision="allow"[^>]*disabled/, 'no Allow choice is disabled on a stale machine');
  assert.doesNotMatch(html, /data-owner-ask-decision="deny"[^>]*disabled/);
});
// The queued row is covered in tests/owner-asks-outcome-text.test.js: this file
// sits on the 1500-line file-size cap (file-size-lint), and the queued-row tests are self-contained
// client tests that file already mounts, so the block moved there whole rather than being compacted.

test('grant/question/choice items offer Go to session only; approval/access offer Allow, Deny, Go', () => {
  for (const kind of ['grant', 'question', 'choice']) {
    const html = inbox.renderOwnerAskInbox(mergedOf([ask({ id: kind + ':x', kind: kind, actions: ['open'] })]), {});
    assert.equal(/data-owner-ask-decision=/.test(html), false, kind + ' has no decide button');
    assert.match(html, /data-owner-ask-open="sess-1"/);
    // The Open button now says what it does.
    assert.match(html, />Go to session<\/button>/);
  }
  const approval = inbox.renderOwnerAskInbox(mergedOf([ask({})]), {});
  assert.match(approval, /data-owner-ask-decision="allow"[^>]*>Allow<\/button>/);
  assert.match(approval, /data-owner-ask-decision="deny"[^>]*>Deny<\/button>/);
  assert.match(approval, /data-owner-ask-open="sess-1"[^>]*>Go to session<\/button>/);
});
test('a click on Open activates that session through the caller\'s activator, and closes the panel', () => {
  const panel = fakeEl('div');
  const opened = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => mergedOf([ask({})]), notify: () => {},
    onOpenSession: (sessionId) => opened.push(sessionId), now: () => 1_700_000_000_000,
  });
  mount.sync();
  panel.fire('click', clickEvent({ 'data-owner-ask-open': 'sess-1' }));
  assert.deepEqual(opened, ['sess-1']);
});
// -------------------------------------------------------------------------------------------
// A BROWSER access ask is framed by the server as a sentence, and the inbox shows
// that sentence and the session label verbatim (it never re-derives wording of its own).
// -------------------------------------------------------------------------------------------

test('a browser access ask renders the sentence and its sessionLabel', () => {
  // The ask exactly as lib/owner-asks.js `accessAsks` frames a browser pending row — the mounted path,
  // not a hand-built fixture, so a wording change on either side is caught here.
  const ownerAsks = require('../lib/owner-asks.js');
  const framed = ownerAsks.accessAsks({
    machine: BOX,
    machineName: 'box-beta',
    listPending: () => [{
      id: 'ask-browser-1', kind: 'browser', machineId: BOX, callerSessionId: 'owner-session-1',
      sessionTitle: 'Cart checkout', op: 'click', toolTier: 'act', origin: 'https://cms.example',
      at: 1_700_000_000_000,
    }],
  });
  assert.equal(framed.length, 1, 'one ask for the one pending row');
  assert.equal(framed[0].title, 'Cart checkout wants to click and type on cms.example');
  assert.equal(framed[0].sessionLabel, 'Cart checkout');

  const html = inbox.renderOwnerAskInbox(mergedOf(framed), { now: 1_700_000_000_000 });
  // The title is the SENTENCE, never an op name.
  assert.match(html, /<div class="owner-ask-title">Cart checkout wants to click and type on cms\.example<\/div>/);
  assert.doesNotMatch(html, /browser: click/);
  // …and the session label rides the meta line.
  assert.match(html, /<span class="owner-ask-session">Cart checkout<\/span>/);
  // The three answers an access row carries are all there, scoped to the ask the server named.
  assert.match(html, /data-owner-ask-decision="allow" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="access:ask-browser-1"/);
  assert.match(html, /data-owner-ask-decision="deny" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="access:ask-browser-1"/);
  assert.match(html, />Go to session<\/button>/);
  // A browser ask the hub could not name a title for still says WHO is asking, never a bare verb.
  const unnamed = ownerAsks.accessAsks({
    machine: BOX, machineName: 'box-beta',
    listPending: () => [{ id: 'ask-browser-2', kind: 'browser', machineId: BOX, callerSessionId: 'owner-session-2', op: 'new_page', toolTier: 'act', origin: 'https://shop.example', at: 1_700_000_000_000 }],
  });
  assert.equal(unnamed[0].title, 'session owner-se wants to open shop.example');
  assert.match(inbox.renderOwnerAskInbox(mergedOf(unnamed), { now: 1_700_000_000_000 }),
    /<div class="owner-ask-title">session owner-se wants to open shop\.example<\/div>/);
});
// -------------------------------------------------------------------------------------------
// newOwnerAskIds, one notification per new machine/id, never while viewing that session, and
// nothing for an item that was already older than 60 s at the first load.
// -------------------------------------------------------------------------------------------

test('newOwnerAskIds returns only unseen machine/id keys', () => {
  const first = mergedOf([ask({ id: 'approval:a1' }), ask({ id: 'grant:g1', kind: 'grant' })]);
  assert.deepEqual(inbox.newOwnerAskIds(new Set(), first), ['instance-box-0002/approval:a1', 'instance-box-0002/grant:g1']);
  assert.deepEqual(inbox.newOwnerAskIds(new Set(['instance-box-0002/approval:a1']), first), ['instance-box-0002/grant:g1']);
  const second = mergedOf([ask({ id: 'approval:a1' }), ask({ id: 'access:acc1', kind: 'access', machine: SELF })]);
  assert.deepEqual(inbox.newOwnerAskIds(['instance-box-0002/approval:a1'], second), [SELF + '/access:acc1']);
  assert.deepEqual(inbox.newOwnerAskIds(new Set(), mergedOf([])), []);
});
test('the mounted inbox notifies once per new key, and never for the session being viewed', () => {
  const notes = [];
  let merged = mergedOf([]);
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: fakeEl('div'), getMerged: () => merged, now: () => 1_700_000_000_000,
    notify: (item, message, options) => notes.push({ key: item.id, message: message, kind: options.kind }),
    isViewing: (sessionId) => sessionId === 'sess-viewed',
  });
  mount.sync();
  assert.deepEqual(notes, [], 'nothing waiting, nothing said');

  merged = mergedOf([ask({ id: 'approval:a1', sessionId: 'sess-1' })]);
  mount.sync();
  mount.sync(); // a second tick over the same set must not repeat itself
  assert.deepEqual(notes.map((note) => note.key), ['approval:a1']);
  assert.match(notes[0].message, /^Needs you: Bash: git push/);

  merged = mergedOf([ask({ id: 'approval:a1', sessionId: 'sess-1' }), ask({ id: 'approval:a2', sessionId: 'sess-viewed' })]);
  mount.sync();
  assert.deepEqual(notes.map((note) => note.key), ['approval:a1'],
    'the item the owner is already looking at raises nothing');
});
test('an item older than a minute at the FIRST sync is history, not news', () => {
  const notes = [];
  const merged = mergedOf([
    ask({ id: 'approval:old', createdAt: 1_700_000_000_000 - 61_000 }),
    ask({ id: 'approval:new', createdAt: 1_700_000_000_000 - 1_000 }),
  ]);
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: fakeEl('div'), getMerged: () => merged, now: () => 1_700_000_000_000,
    notify: (item) => notes.push(item.id), isViewing: () => false,
  });
  mount.sync();
  assert.deepEqual(notes, ['approval:new'], 'silent for the existing backlog, loud for the new item');
  mount.sync();
  assert.deepEqual(notes, ['approval:new']);
});
test('404 on GET keeps the pill on the grants derived from sessions, counted as pendingGrantTotals', async () => {
  const sessions = sessionsWithGrants();
  const source = inbox.createOwnerAskSource({
    fetchImpl: async (url) => {
      assert.equal(url, '/api/owner-asks');
      return jsonResponse(404, { error: 'not_found' });
    },
    getState: () => ({ sessions: sessions }),
  });
  assert.equal(await source.refresh(), null);
  const totals = inbox.ownerAskTotals(source.current());
  assert.equal(totals.total, pill.pendingGrantTotals(sessions).total);
  assert.equal(totals.total, 3, 'the row count, not the capped list length');
  assert.equal(totals.decidable, 0, 'a grant is decided by its own card, not here');
  assert.equal(totals.oldest.kind, 'grant');
  assert.deepEqual(totals.oldest.ref, { grantId: G_BOX_OLD }, 'the oldest grant is the box one');
  assert.equal(totals.oldest.machine, BOX, 'the row\'s own machine travels with the item');
  assert.match(inbox.renderOwnerAskPill(totals, {}), />3 asks<\/button>/);
});
test('a served payload wins over the derived grants, and a bad payload leaves it alone', async () => {
  const sessions = sessionsWithGrants();
  let response = jsonResponse(200, { at: 5, machines: [], asks: [ask({ id: 'approval:a1' })] });
  const source = inbox.createOwnerAskSource({ fetchImpl: async () => response, getState: () => ({ sessions: sessions }) });
  await source.refresh();
  assert.equal(inbox.ownerAskTotals(source.current()).total, 1);
  response = jsonResponse(500, { error: 'boom' });
  await source.refresh();
  assert.equal(inbox.ownerAskTotals(source.current()).total, 1, 'a failed re-read keeps the held set');
  const frame = { type: 'owner-asks-merged', at: 6, machines: [], asks: [ask({ id: 'approval:a1' }), ask({ id: 'grant:g9', kind: 'grant' })] };
  source.note(frame);
  assert.equal(inbox.ownerAskTotals(source.current()).total, 2, 'a frame replaces the held set');
});
// -------------------------------------------------------------------------------------------
// The mirror-session chip decides through /api/owner-asks/decide; a local session does not.
// -------------------------------------------------------------------------------------------

test('chipDecisionRequest names the decide route for a foreign session and null for a local one', () => {
  assert.deepEqual(inbox.chipDecisionRequest({ meta: { machine: BOX } }, 'req-1', 'allow', SELF),
    { url: '/api/owner-asks/decide', body: { machine: BOX, id: 'approval:req-1', decision: 'allow' } });
  assert.deepEqual(inbox.chipDecisionRequest({ meta: { machine: BOX } }, 'req-1', 'deny', SELF).body,
    { machine: BOX, id: 'approval:req-1', decision: 'deny' });
  // This instance — and a session with no machine at all — keep today's local route.
  assert.equal(inbox.chipDecisionRequest({ meta: { machine: SELF } }, 'req-1', 'allow', SELF), null);
  assert.equal(inbox.chipDecisionRequest({ meta: { machine: SELF } }, 'req-1', 'allow', [SELF, 'lineage-1']), null);
  assert.equal(inbox.chipDecisionRequest({ meta: {} }, 'req-1', 'allow', SELF), null);
  assert.equal(inbox.chipDecisionRequest({ meta: { machine: BOX } }, '', 'allow', SELF), null, 'no request id, no decision');
  assert.equal(inbox.chipDecisionRequest({ meta: { machine: BOX } }, 'req-1', 'allow', ''), null,
    'an unknown self id must not turn every session into a mirror');
  // A lineage alias of this instance is still this instance.
  assert.deepEqual(inbox.chipDecisionRequest({ meta: { machine: BOX } }, 'req-1', 'allow', [SELF, BOX]), null);
});
test('decideChipRequest maps the route\'s answer onto the chip\'s {ok, state} contract', async () => {
  const mirror = { meta: { machine: BOX } };
  const local = { meta: { machine: SELF } };
  assert.equal(await inbox.decideChipRequest(async () => jsonResponse(200, {}), local, 'req-1', 'allow', SELF), null,
    'a local session never reaches the owner-ask route');
  assert.deepEqual(await inbox.decideChipRequest(async () => jsonResponse(200, { ok: true }), mirror, 'req-1', 'allow', SELF),
    { ok: true, state: 'resolved' });
  assert.deepEqual(await inbox.decideChipRequest(async () => jsonResponse(409, { error: 'already_decided' }), mirror, 'req-1', 'deny', SELF),
    { ok: false, state: 'already_resolved', error: 'already_decided' });
  assert.deepEqual(await inbox.decideChipRequest(async () => jsonResponse(503, { error: 'machine_unreachable' }), mirror, 'req-1', 'allow', SELF),
    { ok: false, state: 'network', error: 'machine_unreachable' });
  const calls = [];
  await inbox.decideChipRequest(async (url, options) => { calls.push({ url: url, options: options }); return jsonResponse(200, {}); },
    mirror, 'req-1', 'allow', SELF);
  assert.equal(calls[0].url, '/api/owner-asks/decide');
});
// -------------------------------------------------------------------------------------------
// index.html stays inside its freeze.
// -------------------------------------------------------------------------------------------

test('index.html is within its freeze-ledger ceiling', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  // The ceiling is declared ONCE (tests/helpers/file-size-ceiling.js, from lint/file-size-freeze.json). It
  // used to be a literal 40,167 here -- 716 lines looser than the ledger the fast chain enforces, so this
  // test passed a page the lint failed (two homes drift, and the weaker one hides the failure).
  const lines = lineCount(source);
  assert.ok(lines <= indexHtmlCeiling(), `index.html is ${lines} lines (ceiling ${indexHtmlCeiling()})`);
  assert.match(source, /js\/core\/owner-asks-inbox\.js\?v=__CTM_ASSET_EPOCH__/);
  assert.match(source, /globalThis\.CtmOwnerAsks\.sync\(\)/);
});
// -------------------------------------------------------------------------------------------
// The WS frame reaches the module through live-dispatch, and stays out of the WS golden.
// -------------------------------------------------------------------------------------------

test('the owner-asks-merged frame is routed to globalThis.CtmOwnerAsks and is not in LIVE_MEMDA_TYPES', () => {
  const ctx = {
    callMemda: () => { throw new Error('an owner-asks frame must not reach a Memda handler'); },
    callMemdaOptional: () => { throw new Error('an owner-asks frame must not reach a Memda handler'); },
    handlePromptSubmission: () => { throw new Error('unexpected'); },
  };
  const seen = [];
  const previous = globalThis.CtmOwnerAsks;
  try {
    delete globalThis.CtmOwnerAsks;
    assert.equal(liveDispatch.dispatchLiveMemda(ctx, { type: 'owner-asks-merged', asks: [] }), true,
      'consumed even with no page loaded, so the legacy switch stays net zero');
    globalThis.CtmOwnerAsks = { onFrame: (message) => seen.push(message.type) };
    assert.equal(liveDispatch.dispatchLiveMemda(ctx, { type: 'owner-asks-merged', at: 1, machines: [], asks: [] }), true);
    assert.deepEqual(seen, ['owner-asks-merged']);
  } finally {
    if (previous === undefined) delete globalThis.CtmOwnerAsks;
    else globalThis.CtmOwnerAsks = previous;
  }
  assert.equal(liveDispatch.LIVE_MEMDA_TYPES.includes('owner-asks-merged'), false,
    'registering it would change lint/ws-client-live-golden.json');
});
// -------------------------------------------------------------------------------------------
// The pending-grant-pill.js exports the fallback reads must keep working.
// -------------------------------------------------------------------------------------------

test('the derived fallback still resolves pending-grant-pill.js\'s own helpers', () => {
  const derived = inbox.derivedMergedFromSessions(sessionsWithGrants());
  assert.equal(derived.derived, true);
  assert.equal(derived.asks.length, 3);
  assert.equal(derived.asks.filter((item) => item.kind === 'grant').length, 3);
  assert.deepEqual(derived.asks.find((item) => item.ref.grantId === G_BOX_OLD).title,
    'git@github.com:owner/repo.git aaaaaaaaaaaa → refs/heads/main');
  assert.deepEqual(inbox.derivedMergedFromSessions(undefined).asks, []);
});
test('a derived approval renders Go to session only (it is not decidable from a hub)', () => {
  // A derived item carries the session row's own id (derivedMergedFromSessions) — without one
  // there is no open target, and then no button is rendered at all.
  const html = inbox.renderOwnerAskInbox({ machines: [{ machine: 'old-box', machineName: 'old', stale: false, derived: true }],
    asks: [{ id: 'approval:a1', kind: 'approval', machine: 'old-box', sessionId: 'sess-old', title: 'T', actions: ['allow', 'deny', 'open'], derived: true, createdAt: 1 }] }, {});
  assert.doesNotMatch(html, /data-owner-ask-decision="allow"/);
  assert.doesNotMatch(html, /data-owner-ask-decision="deny"/);
  assert.match(html, />Go to session<\/button>/);
});
// --- The placement maths ---------------------------------------------------

test('ownerAskPanelPlacement right-aligns under the chip and caps the height to the fold', () => {
  assert.deepEqual(
    inbox.ownerAskPanelPlacement(ANCHOR_RECT, { width: 420, height: 300 }, VIEWPORT),
    { top: 42, left: 960, maxHeight: 850 },
    'top = chip bottom + gap; left = chip right - width; maxHeight = viewport - top - margin',
  );
});
test('the same anchor clamps into a narrow viewport and never grows past the fold', () => {
  const narrow = inbox.ownerAskPanelPlacement(ANCHOR_RECT, { width: 420, height: 2000 }, { width: 360, height: 900 });
  assert.equal(narrow.left, 8, 'the panel is wider than the viewport: it clamps to the left margin');
  assert.equal(narrow.maxHeight, 900 - 42 - 8, 'the panel is taller than the space left: the fold caps it');
});
test('a null anchor (no chip rendered) and an exact fit both land inside the viewport margin', () => {
  const noChip = inbox.ownerAskPanelPlacement(null, { width: 420, height: 300 }, VIEWPORT);
  assert.equal(noChip.top, 8, 'the chip is missing: the panel takes the top margin');
  assert.equal(noChip.left, VIEWPORT.width - 8 - 420, 'and stays right-aligned');
  const exact = { top: 8, bottom: 36, left: 1140, right: 1140 + 420, width: 420, height: 28 };
  assert.equal(inbox.ownerAskPanelPlacement(exact, { width: 420, height: 300 }, VIEWPORT).left, 1140,
    'an exact fit is left alone, not clamped');
  assert.equal(inbox.ownerAskPanelPlacement(ANCHOR_RECT, { width: 420, height: 300 }, { width: 0, height: 0 }).left, 8,
    'an empty viewport still yields whole, in-margin px');
});
// --- The top layer and the disclosure ARIA --------------------------------------

test('OWNER_ASK_STYLE puts the panel in the top layer and neutralizes the UA popover style', () => {
  assert.match(inbox.OWNER_ASK_STYLE, /inset:auto/);
  assert.match(inbox.OWNER_ASK_STYLE, /margin:0/);
  assert.ok(inbox.OWNER_ASK_STYLE.includes('z-index:4100'), 'above #topbar (4000)');
  assert.equal(inbox.OWNER_ASK_STYLE.includes('z-index:60'), false, 'the old, covered z-index is gone');
  assert.equal(/max-height:70vh/.test(inbox.OWNER_ASK_STYLE), false, 'the JS caps the height in px instead');
  assert.match(inbox.OWNER_ASK_STYLE, /width:min\(420px,calc\(100vw - 16px\)\)/);
});
test('the panel is a non-modal dialog with the frozen id, and never role=menu', () => {
  const doc = Object.assign(domDoc(), { createElement: (tag) => domNode(tag) });
  const panel = inbox.createOwnerAskPanel(doc);
  assert.equal(panel.getAttribute('id'), 'owner-ask-inbox');
  assert.equal(panel.getAttribute('role'), 'dialog');
  assert.equal(panel.getAttribute('aria-modal'), 'false');
  assert.equal(panel.getAttribute('aria-label'), 'Needs you');
  assert.equal(panel.getAttribute('popover'), null, 'no showPopover on this double → the hidden fallback');
  assert.equal(panel.hidden, true);
  assert.equal(doc.body.children.includes(panel), true, 'the panel is appended to the body');

  // The same call on a browser WITH the Popover API asks for the top layer.
  const popoverDoc = Object.assign(domDoc(), {
    createElement: (tag) => {
      const node = domNode(tag);
      node.showPopover = function showPopover() {};
      node.hidePopover = function hidePopover() {};
      return node;
    },
  });
  assert.equal(inbox.createOwnerAskPanel(popoverDoc).getAttribute('popover'), 'manual');

  const totals = inbox.ownerAskTotals(mergedOf([ask({})]));
  const closed = inbox.renderOwnerAskPill(totals, {});
  assert.match(closed, /aria-haspopup="dialog" aria-controls="owner-ask-inbox" aria-expanded="false"/);
  assert.match(inbox.renderOwnerAskPill(totals, { expanded: true }), /aria-expanded="true"/);
  assert.match(closed, />1 ask<\/button>/, 'the label is unchanged');
  assert.doesNotMatch(closed, /role="menu"/);
  assert.doesNotMatch(inbox.renderOwnerAskInbox(mergedOf([ask({})]), {}), /role="menu"/);
});
// --- Open, place, dismiss, focus, and listener hygiene -------------------------

test('toggle(true) shows the top-layer panel, places it, and binds the dismissal listeners', () => {
  const dom = mountedDom({ mount: { getMerged: () => mergedOf([ask({})]) } });
  dom.mount.sync();
  assert.equal(dom.mount.isOpen(), false);
  assert.equal(dom.panel.hidden, true);
  assert.equal(dom.doc.listeners.length, 0, 'nothing is bound while the panel is closed');

  dom.mount.toggle(true);
  assert.equal(dom.panel.popoverShows, 1, 'the panel goes into the top layer');
  assert.equal(dom.panel.hidden, false);
  assert.deepEqual({ top: dom.panel.style.top, left: dom.panel.style.left, maxHeight: dom.panel.style.maxHeight },
    { top: '42px', left: '960px', maxHeight: '850px' }, 'placed under the chip, in px');
  assert.equal(dom.doc.listeners.length, 2, 'mousedown + keydown, while open');
  assert.equal(dom.win.listeners.length, 1, 'the resize re-place');

  // A mousedown inside the panel keeps it open; one outside closes it.
  const inside = {};
  dom.panel.children.push(inside);
  dom.doc.fire('mousedown', { target: inside });
  assert.equal(dom.mount.isOpen(), true, 'a click inside the panel is not a dismissal');
  dom.doc.fire('mousedown', { target: {} });
  assert.equal(dom.mount.isOpen(), false, 'an outside mousedown closes it');
  assert.equal(dom.panel.popoverHides, 1, 'the close went through the top layer');

  // Escape closes it too, and hands focus back to the chip.
  dom.mount.toggle(true);
  assert.equal(dom.panel.popoverShows, 2, 're-opened into the top layer');
  dom.doc.fire('keydown', { key: 'Escape' });
  assert.equal(dom.mount.isOpen(), false);
  assert.equal(dom.root.pill.focused, true, 'focus returns to the chip');
  assert.equal(dom.panel.popoverHides, 2);
  assert.equal(dom.doc.listeners.length, 0, 'the document keeps no listener once closed');
  assert.equal(dom.win.listeners.length, 0);

  // A closing click on the pill (the toggle path) says nothing about focus, and still unbinds.
  dom.mount.toggle(true);
  dom.mount.toggle();
  assert.equal(dom.mount.isOpen(), false);
  assert.equal(dom.doc.listeners.length, 0);
});
test('fallback: without showPopover the panel opens and closes through `hidden`', () => {
  const dom = mountedDom({ showPopover: false, mount: { getMerged: () => mergedOf([ask({})]) } });
  dom.mount.sync();
  dom.mount.toggle(true);
  assert.equal(dom.panel.hidden, false, 'the panel is shown with no top layer at all');
  assert.equal(dom.panel.popoverShows, 0, 'and never asked for one');
  dom.mount.toggle();
  assert.equal(dom.panel.hidden, true);
  dom.mount.toggle();
  assert.equal(dom.panel.hidden, false);
  dom.mount.toggle(false);
  assert.equal(dom.panel.hidden, true);
  assert.equal(dom.doc.listeners.length, 0);
});
test('meta: 20 renders while open re-place without ever adding a second listener', () => {
  const dom = mountedDom({ mount: { getMerged: () => mergedOf([ask({})]) } });
  dom.mount.sync();
  dom.mount.toggle(true);
  const bound = dom.doc.listeners.length;
  assert.equal(bound, 2);
  for (let index = 0; index < 20; index += 1) dom.mount.render();
  assert.equal(dom.doc.listeners.length, bound, 'the listener count is constant across renders');
  assert.equal(dom.win.listeners.length, 1);
  assert.equal(dom.panel.popoverShows, 1, 'and the panel is not re-shown 20 times');
  assert.equal(dom.panel.style.top, '42px', 'every render re-places it');
});
test('answering the last item closes the open panel', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'resolved' }));
  const dom = mountedDom({ mount: { getMerged: () => mergedOf([ask({})]), fetchImpl: fetches } });
  dom.mount.sync();
  dom.mount.toggle(true);
  assert.equal(dom.mount.isOpen(), true);

  dom.panel.fire('click', clickEvent({
    'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
  }));
  await flush();
  await flush();

  assert.equal(fetches.calls.length, 1, 'the one decide POST');
  assert.equal(dom.mount.isOpen(), false, 'an empty panel is not a state to leave open');
  assert.equal(dom.panel.hidden, true);
  assert.match(dom.panel.innerHTML, /data-owner-ask-empty/);
  assert.equal(dom.doc.listeners.length, 0);
});
// --- The row anatomy -----------------------------------------------------------

test('a choice row names its kind in words, its session and its age', () => {
  const html = inbox.renderOwnerAskInbox(mergedOf([ask({
    id: 'choice:1', kind: 'choice', sessionLabel: 'calibration', createdAt: NOW - 180000, actions: ['open'],
    title: "Once it lands I'll let you know. Then:",
  })]), { now: NOW });
  assert.match(html, /<span class="owner-ask-kind owner-ask-kind-choice">Choose an option<\/span>/);
  assert.match(html, /<span class="owner-ask-session">calibration<\/span>/);
  assert.match(html, /<time class="owner-ask-age" datetime="[0-9-]+T[0-9:.]+Z" title="[0-9-]+T[0-9:.]+Z">3m<\/time>/);
  assert.match(html, /<div class="owner-ask-title">Once it lands I'll let you know\. Then:<\/div>/,
    'the full text, in its own block');
});
test('opts.sessionName wins over sessionLabel, and a session-less ask shows no session', () => {
  const renamed = inbox.renderOwnerAskInbox(mergedOf([ask({ sessionLabel: 'lane 1' })]), {
    sessionName: (item) => (item.sessionId === 'sess-1' ? 'renamed lane' : ''),
  });
  assert.match(renamed, /<span class="owner-ask-session">renamed lane<\/span>/);
  assert.doesNotMatch(renamed, /lane 1/, 'the raw label is not rendered next to the tab title');

  const fallback = inbox.renderOwnerAskInbox(mergedOf([ask({ sessionLabel: 'lane 1' })]), { sessionName: () => '' });
  assert.match(fallback, /<span class="owner-ask-session">lane 1<\/span>/, 'an empty answer falls back to the label');

  const access = inbox.renderOwnerAskInbox(mergedOf([ask({
    id: 'access:1', kind: 'access', sessionId: '', sessionLabel: '', actions: ['allow', 'deny', 'open'],
  })]), {});
  assert.doesNotMatch(access, /owner-ask-session/, 'an access ask has no session to name');
});
test('a 600-char approval title is rendered in full, and its detail is monospace and escaped', () => {
  const longTitle = 'x'.repeat(600);
  const html = inbox.renderOwnerAskInbox(mergedOf([ask({ title: longTitle })]), {});
  assert.ok(html.includes(longTitle), 'the whole title is in the markup');
  assert.match(html, /<div class="owner-ask-title">x{600}<\/div>/);
  assert.doesNotMatch(html, /…/);
  assert.match(html, /<div class="owner-ask-detail owner-ask-detail-code">git push origin main<\/div>/,
    'an approval command is code');
  const question = inbox.renderOwnerAskInbox(mergedOf([ask({ kind: 'question', actions: ['open'] })]), {});
  assert.match(question, /<details class="owner-ask-context" data-owner-ask-context="1"><summary>Details<\/summary>/);
  assert.match(question, /<div class="owner-ask-detail" data-owner-ask-detail="1">git push origin main<\/div>/, 'no code class for a question');
  const evil = inbox.renderOwnerAskInbox(mergedOf([ask({ detail: '</div><script>steal()</script>' })]), {});
  assert.doesNotMatch(evil, /<script>/);
});
test('the open button says "Go to session" and Allow is the row\'s primary action', () => {
  const html = inbox.renderOwnerAskInbox(mergedOf([ask({})]), {});
  assert.match(html, /class="owner-ask-action owner-ask-action-primary"[^>]*data-owner-ask-decision="allow"[^>]*>Allow<\/button>/);
  assert.match(html, /class="owner-ask-action"[^>]*data-owner-ask-decision="deny"[^>]*>Deny<\/button>/);
  assert.match(html, /class="owner-ask-action"[^>]*data-owner-ask-open="sess-1"[^>]*>Go to session<\/button>/);
  assert.doesNotMatch(html, />Open<\/button>/);
});
test('ownerAskAge reads now / m / h / d, and nothing at all for an unreadable time', () => {
  assert.equal(inbox.ownerAskAge(NOW - 30000, NOW), 'now');
  assert.equal(inbox.ownerAskAge(NOW - 180000, NOW), '3m');
  assert.equal(inbox.ownerAskAge(NOW - 2 * 3600000, NOW), '2h');
  assert.equal(inbox.ownerAskAge(NOW - 26 * 3600000, NOW), '1d');
  // 0 / negative / missing / NaN are not a real created time — the old code read 0 as the epoch.
  for (const bad of [NaN, undefined, null, 0, -5]) assert.equal(inbox.ownerAskAge(bad, NOW), '', String(bad));
  assert.equal(inbox.ownerAskAge(NOW - 1000, NaN), '');
  assert.equal(inbox.ownerAskAge(NOW, NOW - 1000), 'now', 'a clock that ran backwards is "now", not "-1m"');
  assert.equal(inbox.ownerAskAge('2023-11-14T22:13:20.000Z', NOW), 'now', 'an ISO string is a readable time');
  assert.equal(inbox.ownerAskAge(NOW - 60000, NOW), '1m');
});
test('the page mount resolves a row\'s session name through the page\'s own tab-title helper', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'owner-asks-inbox.js'), 'utf8');
  assert.match(source, /sessionName: pageSessionName/, 'the page mount hands the resolver to mountOwnerAskInbox');

  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousLabel = Object.getOwnPropertyDescriptor(globalThis, 'activeSessionDisplayLabel');
  try {
    globalThis.window = { _ctmState: { sessions: new Map([['sess-1', { id: 'sess-1' }]]) } };
    assert.equal(inbox.pageSessionName({ sessionId: 'sess-1' }), '', 'no helper on the page → no name');
    globalThis.activeSessionDisplayLabel = (session, id) => (session ? 'tab-' + id : '');
    assert.equal(inbox.pageSessionName({ sessionId: 'sess-1' }), 'tab-sess-1');
    assert.equal(inbox.pageSessionName({ sessionId: 'sess-gone' }), '', 'a session this page does not hold');
    assert.equal(inbox.pageSessionName({}), '', 'an ask with no session');
    globalThis.activeSessionDisplayLabel = () => { throw new Error('helper blew up'); };
    assert.equal(inbox.pageSessionName({ sessionId: 'sess-1' }), '', 'a throwing helper never reaches the render');
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
    if (previousLabel === undefined) delete globalThis.activeSessionDisplayLabel;
    else Object.defineProperty(globalThis, 'activeSessionDisplayLabel', previousLabel);
  }
});
test('a choice row renders one button per option, before Go to session, with value + fingerprint', () => {
  const html = inbox.renderOwnerAskInbox(mergedOf([choiceAsk({})]), {});
  assert.match(html, /data-owner-ask-decision="choose" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="choice:sess-1" data-owner-ask-value="1" data-owner-ask-fingerprint="f74c45ac"[^>]*>1\. Claude Code<\/button>/);
  assert.match(html, /data-owner-ask-value="2"[^>]*>2\. Codex<\/button>/);
  assert.match(html, /data-owner-ask-value="3"[^>]*>3\. Both<\/button>/);
  assert.ok(html.indexOf('>3. Both</button>') < html.indexOf('data-owner-ask-open="sess-1"'),
    'the menu’s own answers come before the trip-to-tab button');
  assert.doesNotMatch(html, /data-owner-ask-decision="allow"/, 'a choice is not an approval');
  assert.equal((html.match(/data-owner-ask-decision="choose"/g) || []).length, 3);
  // A menu is terminal output: its value, fingerprint and label are escaped like every other field.
  const evil = inbox.renderOwnerAskInbox(mergedOf([choiceAsk({
    choice: {
      fingerprint: '"><img src=x>', title: 'T', options: [{ value: '<b>1</b>', label: '</button><script>x</script>' }],
    },
  })]), {});
  assert.match(evil, /data-owner-ask-value="&lt;b&gt;1&lt;\/b&gt;" data-owner-ask-fingerprint="&quot;&gt;&lt;img src=x&gt;"/);
  assert.doesNotMatch(evil, /<script>/);
});
test('a link-down machine makes the option buttons inert (aria-disabled + reason), never `disabled`', () => {
  const stale = inbox.renderOwnerAskInbox(mergedOf([choiceAsk({ machine: 'm-gone' })],
    [{ machine: 'm-gone', machineName: 'gone', stale: true }]), {});
  assert.match(stale, /data-owner-ask-value="1" data-owner-ask-fingerprint="f74c45ac" aria-disabled="true">1\. Claude Code<\/button>/);
  // The inert option explains itself, in the same item; never a bare `disabled`.
  assert.match(stale, /<div class="owner-ask-detail" data-owner-ask-reason="1">the menu may have moved — open the session to answer<\/div>/);
  assert.equal((stale.match(/ disabled/g) || []).length, 0, 'no bare `disabled` attribute');

  // A derived item cannot be decided from a hub, whatever its actions claim.
  const derived = inbox.renderOwnerAskInbox({
    machines: [{ machine: 'old-box', machineName: 'old', stale: false, derived: true }],
    asks: [choiceAsk({ machine: 'old-box', derived: true })],
  }, {});
  assert.doesNotMatch(derived, /data-owner-ask-decision=/);
  assert.match(derived, />Go to session<\/button>/);

  // A choice ask with no captured menu (the older shape) renders exactly as it did before.
  const menuLess = inbox.renderOwnerAskInbox(mergedOf([choiceAsk({ actions: ['open'], choice: undefined })]), {});
  assert.doesNotMatch(menuLess, /data-owner-ask-decision=/);
  assert.match(menuLess, />Go to session<\/button>/);
});
test('decideOwnerAsk posts exactly {machine, id, decision, value, fingerprint} for choose', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'resolved' }));
  const result = await inbox.decideOwnerAsk(fetches, {
    machine: BOX, id: 'choice:sess-1', decision: 'choose', value: '2', fingerprint: CHOICE_FINGERPRINT,
  });
  assert.deepEqual(result, { ok: true, status: 200, body: { ok: true, state: 'resolved' } });
  assert.equal(fetches.calls[0].url, '/api/owner-asks/decide');
  assert.equal(fetches.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"choice:sess-1","decision":"choose","value":"2","fingerprint":"f74c45ac"}',
    'the five fields and nothing else — no ttlSec, no always');
  // An empty fingerprint still rides (the route validates it as optional) …
  const noFp = fakeFetch(async () => jsonResponse(200, {}));
  await inbox.decideOwnerAsk(noFp, { machine: BOX, id: 'choice:sess-1', decision: 'choose', value: '1' });
  assert.equal(noFp.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"choice:sess-1","decision":"choose","value":"1","fingerprint":""}');
  // … and an empty value never leaves the browser: there is no option to post.
  const noValue = fakeFetch(async () => jsonResponse(200, {}));
  assert.deepEqual(await inbox.decideOwnerAsk(noValue, { machine: BOX, id: 'choice:sess-1', decision: 'choose', value: '  ' }),
    { ok: false, status: 0, body: { error: 'invalid_request' } });
  assert.equal(noValue.calls.length, 0);
});
