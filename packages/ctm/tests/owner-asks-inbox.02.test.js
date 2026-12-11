'use strict';
// @test-inputs: ../public/js/core/owner-asks-inbox.js ../public/js/core/pending-grant-pill.js ../public/js/core/grant-card.js ../public/js/ws/live-dispatch.js ../public/index.html ../public/js/index/

// The owner-wide "N need you" pill, its dropdown inbox, the notification for a NEW item, the
// decide route, and the mirror-session chip's decision.
//
// Tier: unit. Everything here is a pure function or a hand-written DOM double — no port, no process, no
// browser (the browser check runs on /ctm-dev and is not this file's).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
// public/js/core/grant-card.js is a browser-classic V3 served program (docs/contributing/split-files.md):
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
const BOX = 'instance-box-0002';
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
// ===========================================================================================
// The client half of
// "answer a single-select terminal choice from the inbox" — one button per option, and the exact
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
/** A click on a button the renderer produced: `attrs` are its data-* attributes, `text` its label. */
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
// -------------------------------------------------------------------------------------------
// "Go to session" DISMISSES the item (and still navigates)
// -------------------------------------------------------------------------------------------

/** A click on a "Go to session" button: `attrs` are the data-* attributes that button carries. */
function openClickEvent(attrs) {
  const node = {
    disabled: false,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  return {
    node,
    preventDefault() {},
    target: { closest: (selector) => (selector === '[data-owner-ask-open]' ? node : null) },
  };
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
// ---------------------------------------------------------------------------------------------
// The scope on
// the buttons. An access card's Allow is a CHOICE — Allow 1 h (ttlSec 3600), Allow 8 h (ttlSec 28800),
// Always for this session (always:true) — a browser/door card offers the two timed ones only, and the
// card's own words state the scope while the op text moves to "first request:".
// ---------------------------------------------------------------------------------------------

/** The opening tag of every button in `html`, in render order. */
function buttonTagsOf(html) {
  return html.split('<button').slice(1).map((chunk) => chunk.slice(0, chunk.indexOf('>') + 1));
}
test('clicking an option answers it and toasts the option the owner clicked', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'resolved' }));
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const notes = [];
  const merged = mergedOf([choiceAsk({})]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, fetchImpl: fetches, now: () => 1_700_000_000_000,
    notify: () => {},
    notifyOutcome: (item, outcome, options) => notes.push({ id: item && item.id, message: outcome.text, type: outcome.type, kind: options && options.kind }),
    isViewing: () => false,
  });
  mount.sync();
  panel.fire('click', attrClickEvent({
    'data-owner-ask-decision': 'choose', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'choice:sess-1',
    'data-owner-ask-value': '2', 'data-owner-ask-fingerprint': CHOICE_FINGERPRINT,
  }, '2. Codex'));
  await flush();
  await flush();

  assert.equal(fetches.calls.length, 1, 'one decide POST');
  assert.equal(fetches.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"choice:sess-1","decision":"choose","value":"2","fingerprint":"f74c45ac"}');
  assert.deepEqual(notes.filter((note) => note.kind === 'decision'),
    [{ id: 'choice:sess-1', message: 'Answered: Codex', type: 'success', kind: 'decision' }]);
  assert.equal(panel.innerHTML.includes('data-owner-ask-item="instance-box-0002/choice:sess-1"'), false,
    'the item is removed locally');
  assert.equal(root.hidden, true, 'nothing is left waiting');
});
test('a 409 says "Already answered"; a stale/moved menu says so and re-enables the button', async () => {
  // Only the decision toasts are read here: the mount also raises the "Need you" notice for a new
  // item, which is its own acceptance criterion.
  const decisionsOf = (notes) => notes.filter((note) => note.kind === 'decision').map((note) => note.message);
  const conflict = fakeFetch(async () => jsonResponse(409, { ok: false, error: 'already_decided' }));
  const conflictPanel = fakeEl('div');
  const conflictNotes = [];
  inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: conflictPanel, getMerged: () => mergedOf([choiceAsk({})]), fetchImpl: conflict,
    now: () => 1_700_000_000_000, isViewing: () => false,
    notify: () => {},
    notifyOutcome: (item, outcome, options) => conflictNotes.push({ message: outcome.text, kind: options && options.kind }),
  }).sync();
  conflictPanel.fire('click', attrClickEvent({
    'data-owner-ask-decision': 'choose', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'choice:sess-1',
    'data-owner-ask-value': '1', 'data-owner-ask-fingerprint': CHOICE_FINGERPRINT,
  }, '1. Claude Code'));
  await flush();
  await flush();
  assert.deepEqual(decisionsOf(conflictNotes), ['Already answered'],
    'the menu answer lost the race, not the approval wording');

  // The owning machine answers a moved menu with 409 choice_stale (lib/owner-asks-decide.js); an older
  // peer may answer 400. Both are "the menu changed", never "already answered".
  for (const [status, error] of [[409, 'choice_stale'], [400, 'choice_stale'], [400, 'choice_option_not_found'], [400, 'invalid_decision']]) {
    const fetches = fakeFetch(async () => jsonResponse(status, { ok: false, error: error }));
    const panel = fakeEl('div');
    const notes = [];
    inbox.mountOwnerAskInbox({
      root: fakeEl('span'), panel: panel, getMerged: () => mergedOf([choiceAsk({})]), fetchImpl: fetches,
      now: () => 1_700_000_000_000, isViewing: () => false,
      notify: () => {},
      notifyOutcome: (item, outcome, options) => notes.push({ message: outcome.text, kind: options && options.kind }),
    }).sync();
    const event = attrClickEvent({
      'data-owner-ask-decision': 'choose', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'choice:sess-1',
      'data-owner-ask-value': '1', 'data-owner-ask-fingerprint': CHOICE_FINGERPRINT,
    }, '1. Claude Code');
    panel.fire('click', event);
    await flush();
    await flush();
    assert.deepEqual(decisionsOf(notes), ['Menu changed — open the session to answer'], status + ' ' + error);
    assert.equal(event.node.disabled, false, 'the owner can try again after the menu re-renders');
    assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/choice:sess-1"/,
      'the item is still there: the ask was not answered');
  }

  // Any other 400 names the sentence for a code it knows, or the code it does not (and re-enables).
  const other = fakeFetch(async () => jsonResponse(400, { ok: false, error: 'session_not_live' }));
  const otherPanel = fakeEl('div');
  const otherNotes = [];
  inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: otherPanel, getMerged: () => mergedOf([choiceAsk({})]), fetchImpl: other,
    now: () => 1_700_000_000_000, isViewing: () => false,
    notify: () => {},
    notifyOutcome: (item, outcome, options) => otherNotes.push({ message: outcome.text, kind: options && options.kind }),
  }).sync();
  otherPanel.fire('click', attrClickEvent({
    'data-owner-ask-decision': 'choose', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'choice:sess-1',
    'data-owner-ask-value': '1', 'data-owner-ask-fingerprint': CHOICE_FINGERPRINT,
  }, '1. Claude Code'));
  await flush();
  await flush();
  assert.deepEqual(decisionsOf(otherNotes),
    ["Couldn't apply your answer (session_not_live) — open the session"]);
});
test('decideOwnerAsk posts exactly {machine, id, decision, fingerprint} for dismiss', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const result = await inbox.decideOwnerAsk(fetches, {
    machine: BOX, id: 'choice:sess-1', decision: 'dismiss', fingerprint: CHOICE_FINGERPRINT,
  });
  assert.deepEqual(result, { ok: true, status: 200, body: { ok: true, state: 'dismissed' } });
  assert.equal(fetches.calls[0].url, '/api/owner-asks/decide');
  assert.equal(fetches.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"choice:sess-1","decision":"dismiss","fingerprint":"f74c45ac"}',
    'the four fields and nothing else — no value, no ttlSec, no always');
  // An empty fingerprint rides too (a non-choice ask is keyed by its id alone on the owner).
  const noFp = fakeFetch(async () => jsonResponse(200, {}));
  await inbox.decideOwnerAsk(noFp, { machine: BOX, id: 'question:q1', decision: 'dismiss' });
  assert.equal(noFp.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"question:q1","decision":"dismiss","fingerprint":""}');
});
test('a server ask\'s Go-to-session button carries machine/id/menu fingerprint; a derived one carries none', () => {
  const approval = inbox.renderOwnerAskInbox(mergedOf([ask({})]), {});
  assert.match(approval,
    /data-owner-ask-open="sess-1" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="approval:a1" data-owner-ask-fingerprint=""[^>]*>Go to session<\/button>/);
  const choice = inbox.renderOwnerAskInbox(mergedOf([choiceAsk({})]), {});
  assert.match(choice,
    /data-owner-ask-open="sess-1" data-owner-ask-machine="instance-box-0002" data-owner-ask-id="choice:sess-1" data-owner-ask-fingerprint="f74c45ac"[^>]*>Go to session<\/button>/);
  // A derived item has no decide route behind it, so its button carries the session alone.
  const derived = inbox.renderOwnerAskInbox({ machines: [{ machine: 'old-box', machineName: 'old', stale: false, derived: true }], asks: [ask({ machine: 'old-box', derived: true })] }, {});
  assert.match(derived, /data-owner-ask-open="sess-1"[^>]*>Go to session<\/button>/);
  assert.doesNotMatch(derived, /data-owner-ask-open="sess-1"[^>]*data-owner-ask-machine/);
});
test('Go to session posts the dismiss, navigates, drops the count immediately, and closes the panel', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const opened = [];
  const merged = mergedOf([ask({}), ask({ id: 'grant:g1', kind: 'grant', actions: ['open'], createdAt: 1_700_000_001_000 })]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, fetchImpl: fetches, notify: () => {},
    onOpenSession: (sessionId) => opened.push(sessionId), now: () => 1_700_000_000_000, isViewing: () => false,
  });
  mount.sync();
  mount.toggle(true);
  assert.match(root.innerHTML, />2 asks</);
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/);

  panel.fire('click', openClickEvent({
    'data-owner-ask-open': 'sess-1', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
    'data-owner-ask-fingerprint': '',
  }));

  assert.deepEqual(opened, ['sess-1'], 'navigation still happens');
  assert.match(root.innerHTML, />1 ask</, 'the pill count drops at once, without waiting for a frame');
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/);
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/grant:g1"/, 'the other item stays');
  assert.equal(mount.isOpen(), false, 'the popover closed on Go to session');
  assert.equal(fetches.calls.length, 1);
  assert.equal(fetches.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"approval:a1","decision":"dismiss","fingerprint":""}');

  await flush();
  assert.match(root.innerHTML, />1 ask</, 'the server confirms it on the next frame');
});
test('a FAILED dismiss quietly puts the item back (no toast, navigation already happened)', async () => {
  const fetches = fakeFetch(async () => jsonResponse(500, { ok: false, error: 'boom' }));
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const opened = [];
  const notes = [];
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => mergedOf([ask({})]), fetchImpl: fetches, notify: () => {},
    notifyOutcome: (item, outcome, options) => notes.push({ message: outcome.text, kind: options && options.kind }),
    onOpenSession: (sessionId) => opened.push(sessionId), now: () => 1_700_000_000_000, isViewing: () => false,
  });
  mount.sync();
  panel.fire('click', openClickEvent({
    'data-owner-ask-open': 'sess-1', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1',
    'data-owner-ask-fingerprint': '',
  }));
  assert.deepEqual(opened, ['sess-1']);
  assert.equal(root.hidden, true, 'nothing is waiting for that instant');

  await flush();
  assert.match(root.innerHTML, />1 ask</, 'the item is shown again');
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/);
  assert.deepEqual(notes, [], 'a dismiss failure is quiet — the owner is already where they asked to be');
});
test('Go to session on a DERIVED ask navigates and posts nothing', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const panel = fakeEl('div');
  const opened = [];
  const merged = {
    at: 1_700_000_000_000,
    machines: [{ machine: 'old-box', machineName: 'old', stale: false, derived: true }],
    asks: [ask({ machine: 'old-box', derived: true })],
  };
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => merged, fetchImpl: fetches, notify: () => {},
    onOpenSession: (sessionId) => opened.push(sessionId), now: () => 1_700_000_000_000, isViewing: () => false,
  });
  mount.sync();
  panel.fire('click', openClickEvent({ 'data-owner-ask-open': 'sess-1' }));
  assert.deepEqual(opened, ['sess-1'], 'navigation still happens');
  await flush();
  assert.equal(fetches.calls.length, 0, 'a derived item has no server ask to dismiss');
});
test('a desktop click on an access row opens ref.openSessionId and still posts the dismiss', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const opened = [];
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => mergedOf([accessAsk({})]), fetchImpl: fetches, notify: () => {},
    onOpenSession: (sessionId) => opened.push(sessionId), now: () => 1_700_000_000_000, isViewing: () => false,
  });
  mount.sync();
  mount.toggle(true);
  assert.match(panel.innerHTML, /data-owner-ask-open="caller-s-1"/, 'the caller session is the open target');
  panel.fire('click', openClickEvent({
    'data-owner-ask-open': 'caller-s-1', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'access:p1',
    'data-owner-ask-fingerprint': '',
  }));
  assert.deepEqual(opened, ['caller-s-1'], 'onOpenSession gets the CALLER session, not the (empty) sessionId');
  await flush();
  await flush();
  assert.equal(fetches.calls.length, 1, 'the dismiss still rides');
  assert.equal(fetches.calls[0].options.body,
    '{"machine":"instance-box-0002","id":"access:p1","decision":"dismiss","fingerprint":""}');
});
test('a row with no open target renders no Go-to-session button (desktop)', () => {
  const html = inbox.renderOwnerAskInbox(mergedOf([ask({ sessionId: '', ref: { approvalId: 'a1' } })]), {});
  assert.doesNotMatch(html, /data-owner-ask-open=/);
  assert.doesNotMatch(html, />Go to session<\/button>/);
  assert.match(html, /data-owner-ask-decision="allow"/, 'the decidable part of the row is untouched');

  // …and an ask whose ref names no caller has no target either, even with an empty sessionId and 'open'.
  const empty = inbox.renderOwnerAskInbox(mergedOf([accessAsk({ ref: { pendingId: 'p1', tier: 'read' } })]), {});
  assert.doesNotMatch(empty, />Go to session<\/button>/);
});
test('identical access asks collapse to one " · 4 sessions" row; the pill counts items', () => {
  const ids = ['access:p1', 'access:p2', 'access:p3', 'access:p4'];
  const four = ids.map((id, index) => accessAsk({
    id: id, createdAt: 1_700_000_000_000 + index,
    ref: { pendingId: 'p' + (index + 1), tier: 'read', callerMachine: 'inst-C', callerSessionId: 's-' + index, openSessionId: 's-' + index, source: '', lane: '' },
  }));
  // A different TIER and a different CALLER MACHINE are never grouped with them.
  const otherTier = accessAsk({ id: 'access:p9', ref: { pendingId: 'p9', tier: 'exec', callerMachine: 'inst-C', callerSessionId: 's-9', openSessionId: 's-9' } });
  const otherMachine = accessAsk({ id: 'access:p8', ref: { pendingId: 'p8', tier: 'read', callerMachine: 'inst-D', callerSessionId: 's-8', openSessionId: 's-8' } });
  const merged = mergedOf([...four, otherTier, otherMachine]);
  const html = inbox.renderOwnerAskInbox(merged, {});
  assert.equal((html.match(/data-owner-ask-item=/g) || []).length, 3, 'four collapse to one; the two others stay apart');
  assert.match(html, / · 4 sessions</, 'the count rides the grouped title');
  assert.doesNotMatch(html, / · [23] sessions/, 'the count is stated once, not appended per member');
  assert.doesNotMatch(html, / · 1 sessions/, 'a single ask is never labelled');
  // The pill counts DISPLAYED items (3), not asks (6).
  assert.equal(inbox.ownerAskTotals(merged).total, 3);
  assert.equal(inbox.renderOwnerAskPill(inbox.ownerAskTotals(merged), {}).includes('3 asks'), true);
});
test('Deny on a grouped row posts four decides (one per member id) and the group disappears', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'denied' }));
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const ids = ['access:p1', 'access:p2', 'access:p3', 'access:p4'];
  const merged = mergedOf(ids.map((id, index) => accessAsk({
    id: id, createdAt: 1_700_000_000_000 + index,
    ref: { pendingId: 'p' + (index + 1), tier: 'read', callerMachine: 'inst-C', callerSessionId: 's-' + index, openSessionId: 's-' + index, source: '', lane: '' },
  })));
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, fetchImpl: fetches, notify: () => {},
    now: () => 1_700_000_000_000, isViewing: () => false,
  });
  mount.sync();
  mount.toggle(true);
  assert.match(root.innerHTML, />1 ask</, 'one displayed item');
  panel.fire('click', attrClickEvent({
    'data-owner-ask-decision': 'deny', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': ids.join(','),
  }));
  await flush();
  await flush();
  assert.deepEqual(fetches.calls.map((call) => JSON.parse(call.options.body).id), ids, 'one POST per member id');
  assert.ok(fetches.calls.every((call) => JSON.parse(call.options.body).decision === 'deny'));
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'the whole group is gone');
  assert.equal(root.innerHTML, '', 'nothing needs the owner any more');
});
test('an exec access card offers Allow 1 h / Allow 8 h / Always for this session, then Deny and Go', () => {
  const html = inbox.renderOwnerAskInbox(mergedOf([accessAsk({
    id: 'access:p-exec', sessionLabel: 'Fix login test',
    title: 'Fix login test wants to run commands and read files on box-beta', detail: 'git status',
    ref: {
      pendingId: 'p-exec', tier: 'exec', callerMachine: 'inst-C', callerSessionId: 'caller-s-1',
      openSessionId: 'caller-s-1', mergedTiers: ['exec', 'read'], readPendingId: 'p-read',
    },
  })]), { now: 1_700_000_000_000 });

  const buttons = buttonTagsOf(html);
  assert.equal(buttons.length, 6, 'an access card answers with five decisions plus a Dismiss');
  assert.match(buttons[0], /class="owner-ask-action owner-ask-action-primary"/, 'the first Allow is the primary');
  assert.match(buttons[0], /data-owner-ask-ttl="3600"/);
  assert.match(buttons[1], /data-owner-ask-ttl="28800"/);
  assert.match(buttons[2], /data-owner-ask-always="1"/);
  assert.doesNotMatch(buttons[2], /data-owner-ask-ttl="\d/, 'the durable choice carries no TTL');
  assert.doesNotMatch(buttons[0], /data-owner-ask-always/, 'a timed choice carries no always');
  assert.match(buttons[3], /data-owner-ask-decision="deny"/);
  assert.match(buttons[4], /data-owner-ask-open="caller-s-1"/);
  assert.match(buttons[5], /data-owner-ask-hide="1"[^>]*data-owner-ask-machine="instance-box-0002"[^>]*data-owner-ask-id="access:p-exec"/, 'the sixth button is every card per-browser Dismiss'); assert.match(html, /data-owner-ask-hide="1"[^>]*data-owner-ask-id="access:p-exec"[^>]*>Dismiss<\/button>/, 'and it is labelled Dismiss');
  assert.match(html, />Allow 1 h<\/button>/);
  assert.match(html, />Allow 8 h<\/button>/);
  assert.match(html, />Always for this session<\/button>/);
});
test('clicking Allow 1 h / Allow 8 h / Always posts ttlSec 3600 / 28800 / always:true — and Deny neither', async () => {
  const posted = [];
  const fetches = fakeFetch(async (url, options) => {
    posted.push(JSON.parse(options.body));
    return jsonResponse(200, { ok: true, state: 'allowed' });
  });
  const panel = fakeEl('div');
  const merged = mergedOf([accessAsk({
    id: 'access:p-exec',
    ref: { pendingId: 'p-exec', tier: 'exec', callerMachine: 'inst-C', callerSessionId: 'caller-s-1', openSessionId: 'caller-s-1' },
  })]);
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => merged, fetchImpl: fetches, notify: () => {},
    now: () => 1_700_000_000_000, isViewing: () => false,
  });
  mount.sync();

  const base = { 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'access:p-exec' };
  panel.fire('click', attrClickEvent({ ...base, 'data-owner-ask-ttl': '3600' }));
  await flush();
  panel.fire('click', attrClickEvent({ ...base, 'data-owner-ask-ttl': '28800' }));
  await flush();
  panel.fire('click', attrClickEvent({ ...base, 'data-owner-ask-always': '1' }));
  await flush();
  panel.fire('click', attrClickEvent({ ...base, 'data-owner-ask-decision': 'deny' }));
  await flush();

  assert.deepEqual(posted, [
    { machine: BOX, id: 'access:p-exec', decision: 'allow', ttlSec: 3600 },
    { machine: BOX, id: 'access:p-exec', decision: 'allow', ttlSec: 28800 },
    { machine: BOX, id: 'access:p-exec', decision: 'allow', always: true },
    { machine: BOX, id: 'access:p-exec', decision: 'deny' },
  ], 'each Allow button posts its own choice; a plain Deny posts neither field');
});
test('a recalled lapse adds "you allowed this session" and puts Allow 8 h FIRST', () => {
  const html = inbox.renderOwnerAskInbox(mergedOf([accessAsk({
    id: 'access:p-read', sessionLabel: 'Fix login test', title: 'Fix login test wants to read files on box-beta', detail: 'mcp.list',
    ref: {
      pendingId: 'p-read', tier: 'read', callerMachine: 'inst-C', callerSessionId: 'caller-s-1', openSessionId: 'caller-s-1',
      lastAllowedAt: 1_700_000_000_000 - 12 * 60_000, lastAllowedTtlSec: 3600, lastAllowedAlways: false,
    },
  })]), { now: 1_700_000_000_000 });
  assert.match(html, /<div class="owner-ask-detail" data-owner-ask-recall="1">You allowed this session 12 min ago for 1 h — it ran out\.<\/div>/);

  const buttons = buttonTagsOf(html);
  assert.match(buttons[0], /data-owner-ask-ttl="28800"/, 'after a lapse the 8 h choice leads');
  assert.match(buttons[0], /owner-ask-action-primary/);
  assert.match(buttons[1], /data-owner-ask-ttl="3600"/);
  assert.match(buttons[2], /data-owner-ask-always="1"/);

  // A durable recall has no span to name, so the line drops it rather than inventing one.
  const durable = inbox.renderOwnerAskInbox(mergedOf([accessAsk({
    id: 'access:p-exec', sessionLabel: 'Fix login test', title: 'Fix login test wants to run commands on box-beta',
    ref: {
      pendingId: 'p-exec', tier: 'exec', callerMachine: 'inst-C', callerSessionId: 'caller-s-1', openSessionId: 'caller-s-1',
      lastAllowedAt: 1_700_000_000_000 - 90 * 60_000, lastAllowedTtlSec: null, lastAllowedAlways: true,
    },
  })]), { now: 1_700_000_000_000 });
  assert.match(durable, /You allowed this session 90 min ago — it ran out\./);

  // No recall on the ask: no line at all, and the 1 h choice leads again.
  const first = inbox.renderOwnerAskInbox(mergedOf([accessAsk({})]), { now: 1_700_000_000_000 });
  assert.doesNotMatch(first, /You allowed this session/);
  assert.match(buttonTagsOf(first)[0], /data-owner-ask-ttl="3600"/);
});
test('the card states the scope and demotes the op text to "first request:"; a browser card keeps its own line', () => {
  // exec (merged): the scope says what the Allow covers, and the op text is the second line.
  const exec = inbox.renderOwnerAskInbox(mergedOf([accessAsk({
    id: 'access:p-exec', sessionLabel: 'Fix login test',
    title: 'Fix login test wants to run commands and read files on box-beta', detail: 'git status',
    ref: {
      pendingId: 'p-exec', tier: 'exec', callerMachine: 'inst-C', callerSessionId: 'caller-s-1',
      openSessionId: 'caller-s-1', mergedTiers: ['exec', 'read'], readPendingId: 'p-read',
    },
  })]), { now: 1_700_000_000_000 });
  assert.match(exec, /<div class="owner-ask-detail" data-owner-ask-scope="1">Allow lets Fix login test run commands on box-beta — this session only \(includes reading files\) · Full host access — reads any file and runs any command as the CTM user on this computer<\/div>/);
  assert.match(exec, /<div class="owner-ask-detail" data-owner-ask-first-request="1">first request: git status<\/div>/,
    'the op text is never presented as the scope');
  assert.ok(exec.indexOf('data-owner-ask-scope') < exec.indexOf('first request:'), 'the scope comes first');

  // read: the same scope line, with no "includes reading files" and no merge.
  const read = inbox.renderOwnerAskInbox(mergedOf([accessAsk({})]), { now: 1_700_000_000_000 });
  assert.match(read, /<div class="owner-ask-detail" data-owner-ask-scope="1">Allow lets Fix login read files on box-beta — this session only · Full host access — reads any file as the CTM user on this computer<\/div>/);
  assert.doesNotMatch(read, /includes reading files/);
  assert.match(read, /<div class="owner-ask-detail" data-owner-ask-first-request="1">first request: mcp\.list<\/div>/);
  // No op text at all: no second line (never a bare "first request:").
  const noDetail = inbox.renderOwnerAskInbox(mergedOf([accessAsk({ detail: '' })]), { now: 1_700_000_000_000 });
  assert.doesNotMatch(noDetail, /first request:/);

  // A browser/door card: two timed choices, no Always, and no scope or first-request line of its own.
  const browser = inbox.renderOwnerAskInbox(mergedOf([accessAsk({
    id: 'access:p-browser', sessionLabel: 'Cart', title: 'Cart wants to click and type on shop.example', detail: 'click',
    ref: {
      pendingId: 'p-browser', tier: 'browser', callerMachine: 'inst-C', callerSessionId: 'caller-s-7', openSessionId: 'caller-s-7',
      doorAsk: true, origin: 'https://shop.example', toolTier: 'act', leadSessionId: null,
    },
  })]), { now: 1_700_000_000_000 });
  assert.doesNotMatch(browser, /owner-ask-scope/);
  assert.doesNotMatch(browser, /first request:/);
  assert.doesNotMatch(browser, /Always for this session/);
  assert.doesNotMatch(browser, /data-owner-ask-always/);
  assert.match(browser, /<div class="owner-ask-detail">click<\/div>/);
  assert.match(browser, /data-owner-ask-ttl="3600"[^>]*>Allow 1 h<\/button>/);
  assert.match(browser, /data-owner-ask-ttl="28800"[^>]*>Allow 8 h<\/button>/);

  // An APPROVAL is not an access card: its single unconditional Allow is what it always was.
  const approval = inbox.renderOwnerAskInbox(mergedOf([ask({})]), { now: 1_700_000_000_000 });
  assert.match(approval, /data-owner-ask-decision="allow"[^>]*>Allow<\/button>/);
  assert.doesNotMatch(approval, /data-owner-ask-ttl/);
  assert.doesNotMatch(approval, /owner-ask-scope/);
});
test('the code line of a ask (join compare code, command) is styled large, monospace and full opacity', () => {
  const style = require('../public/js/core/owner-asks-inbox-style.js').ownerAskStyleText();
  const rule = style.match(/\.owner-ask-detail\.owner-ask-detail-code\{([^}]*)\}/);
  assert.ok(rule, 'a rule for the code line exists');
  assert.match(rule[1], /font-family:ui-monospace/);
  assert.match(rule[1], /opacity:1/);
  assert.match(rule[1], /font-size:22px/);
});
