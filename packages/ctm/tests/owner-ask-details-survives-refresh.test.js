'use strict';

// @test-inputs: ../public/js/core/owner-asks-cards.js ../public/js/core/owner-asks-inbox.js ../public/m/owner-asks.js

// Defect under test: expanding the details panel auto-collapsed it right after the click.
//
// ROOT CAUSE under test: both mounts repaint by REPLACING the list's whole markup — `panel.innerHTML =
// rendered` (public/js/core/owner-asks-inbox.js) and `element.innerHTML = view.html`
// (public/m/owner-asks.js) — and the popover's own 3 s tick repaints whether or not the owner touched
// anything. A fresh subtree carries `<details open=false>` and an EMPTY reply field, so the disclosure the
// owner just opened and the draft (and caret) they just typed were thrown away seconds later. The fix
// reads the owner's DOM state immediately before the write and puts it back immediately after, keyed by
// the ask (`data-owner-ask-item` = `machine/id`) so a reordered frame cannot hand one card's state to
// another. These tests drive the REAL mounts over a DOM double that really parses their markup (jsdom is
// not a dependency here): open "Details", type a draft, run a refresh tick, assert both survived.
//
// Tier: unit — pure renderers plus a hand-written DOM double. No port, no process, no browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { parseHtmlFragment } = require('./helpers/mr-dom-shim.js');
const cards = require('../public/js/core/owner-asks-cards.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const phone = require('../public/m/owner-asks.js');

const BOX = 'instance-box-0002';

function questionAsk(overrides) {
  return Object.assign({
    id: 'question:q1', kind: 'question', machine: BOX, machineName: 'box-beta', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'Ship the four runs?', detail: 'The four runs differ only in feature flags.',
    howToAnswer: 'Say yes or no', createdAt: 1_700_000_000_000, expiresAt: null,
    actions: ['reply', 'open'], options: [], ref: { questionId: 'q1' },
  }, overrides || {});
}

function approvalAsk(overrides) {
  return Object.assign({
    id: 'approval:a1', kind: 'approval', machine: BOX, machineName: 'box-beta', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'Bash: git push', detail: 'git push origin main',
    createdAt: 1_700_000_000_000, expiresAt: null, actions: ['allow', 'deny', 'open'], ref: { approvalId: 'a1' },
  }, overrides || {});
}

function mergedOf(asks) {
  return {
    at: 1_700_000_000_000,
    machines: [{ machine: BOX, machineName: 'box-beta', stale: false, derived: false, bootId: 'b1', seq: 1 }],
    asks: asks,
  };
}

// --- the DOM double: `innerHTML` really parses, so the nodes the mounts query EXIST and keep identity ---

const ATTR_SEL = /^\[([a-zA-Z0-9_:.-]+)(?:\^?="([^"]*)")?\]$/;

/** A matcher for the attribute selectors the Task 0 helpers and the mounts use, or null. */
function attrMatcher(selector) {
  const match = ATTR_SEL.exec(String(selector || '').trim());
  if (!match) return null;
  const name = match[1];
  const want = match[2];
  return (node) => {
    if (!node || typeof node.getAttribute !== 'function') return false;
    const got = node.getAttribute(name);
    if (got === null || got === undefined) return false;
    return want === undefined || got === want;
  };
}

/** Give a parsed node the behaviour the real DOM gives it: `closest`, `<details>.open`, `<input>` fields. */
function decorate(node, doc) {
  node.closest = (selector) => {
    const match = attrMatcher(selector);
    if (!match) return null;
    for (let cur = node; cur; cur = cur.parentNode || null) if (cur.nodeType === 1 && match(cur)) return cur;
    return null;
  };
  node.contains = (other) => {
    for (let cur = other; cur; cur = cur.parentNode || null) if (cur === node) return true;
    return false;
  };
  if (node.tagName === 'details') node.open = node.getAttribute('open') !== null;
  if (node.tagName === 'input') {
    node.value = node.getAttribute('value') || '';
    node.selectionStart = null;
    node.selectionEnd = null;
    node.focus = () => { doc.activeElement = node; };
    node.setSelectionRange = (start, end) => { node.selectionStart = start; node.selectionEnd = end; };
  }
  for (const child of node.children || []) {
    child.parentNode = node;
    decorate(child, doc);
  }
}

/** A list container that parses what it is handed, like the browser does. */
function domRoot() {
  const doc = { activeElement: null };
  const children = [];
  let raw = '';
  const all = () => {
    const out = [];
    const visit = (list) => { for (const node of list) { if (node.nodeType === 1) out.push(node); visit(node.children || []); } };
    visit(children);
    return out;
  };
  const root = {
    tagName: 'div', ownerDocument: doc, hidden: true,
    addEventListener() {},
    get innerHTML() { return raw; },
    set innerHTML(value) {
      raw = String(value == null ? '' : value);
      children.length = 0;
      for (const node of parseHtmlFragment(raw)) {
        node.parentNode = root;
        decorate(node, doc);
        children.push(node);
      }
    },
    querySelectorAll(selector) {
      const match = attrMatcher(selector);
      return match ? all().filter(match) : [];
    },
    querySelector(selector) { return root.querySelectorAll(selector)[0] || null; },
    contains(node) { for (let cur = node; cur; cur = cur.parentNode || null) if (cur === root) return true; return false; },
  };
  return root;
}

/** The one card's nodes in `root`: its "Details" disclosure, its reply field, and the ask key. */
function nodesOf(root) {
  const details = root.querySelector('[data-owner-ask-context]');
  const input = root.querySelector('[data-owner-ask-reply-input]');
  const item = root.querySelector('[data-owner-ask-item]');
  return { details: details, input: input, item: item, key: item ? item.getAttribute('data-owner-ask-item') : null };
}

/** The owner opens "Details", types an answer, and leaves the caret in it. */
function ownerOpensAndTypes(root, text) {
  const nodes = nodesOf(root);
  assert.ok(nodes.details, 'the card draws a Details disclosure');
  assert.ok(nodes.input, 'the card draws a reply field');
  nodes.details.open = true;
  nodes.input.value = text;
  nodes.input.focus();
  nodes.input.setSelectionRange(text.length, text.length);
  return nodes;
}

function assertOwnerStateKept(root, text, what) {
  const nodes = nodesOf(root);
  assert.ok(nodes.details, what + ': the card is still on screen');
  assert.equal(nodes.details.open, true, what + ': Details is still OPEN after the repaint');
  assert.equal(nodes.input.value, text, what + ': the typed draft survived the repaint');
  assert.equal(root.ownerDocument.activeElement, nodes.input, what + ': the caret is still in the field');
  assert.equal(nodes.input.selectionStart, text.length, what + ': the caret position survived');
}

// ---------------------------------------------------------------------------------------------
// The shared helpers, on the markup the renderers really emit.
// ---------------------------------------------------------------------------------------------

test('Task 0: ownerAskUiState/ownerAskRestoreUiState carry open Details, draft and caret across a write', () => {
  const root = domRoot();
  root.innerHTML = cards.ownerAskItemHtml(questionAsk(), 'live', String);
  const before = nodesOf(root);
  before.details.open = true;
  before.input.value = 'yes — ship it';
  before.input.focus();
  before.input.setSelectionRange(3, 3);

  const state = cards.ownerAskUiState(root);
  assert.deepEqual(state.open, [BOX + '/question:q1'], 'the open disclosure is keyed by the ask');
  assert.deepEqual(state.drafts, [[BOX + '/question:q1', 'yes — ship it']]);
  assert.deepEqual(state.focus, { key: BOX + '/question:q1', start: 3, end: 3 });

  // The repaint: a brand-new subtree (a NEW node, not the same one re-used).
  root.innerHTML = cards.ownerAskItemHtml(questionAsk(), 'live', String);
  assert.equal(nodesOf(root).details.open, false, 'a fresh subtree starts collapsed — this is the bug');
  cards.ownerAskRestoreUiState(root, state);
  const after = nodesOf(root);
  assert.notEqual(after.details, before.details, 'the markup really was replaced');
  assert.equal(after.details.open, true, 'the open state is put back on the new node');
  assert.equal(after.input.value, 'yes — ship it');
  assert.equal(root.ownerDocument.activeElement, after.input);
  assert.equal(after.input.selectionStart, 3, 'the caret is restored where the owner left it');
});

test('Task 0: a state read off an empty or non-DOM root is empty, and restoring nothing is a no-op', () => {
  assert.deepEqual(cards.ownerAskUiState(null), { open: [], drafts: [], grantSlots: [], focus: null });
  assert.deepEqual(cards.ownerAskUiState({}), { open: [], drafts: [], grantSlots: [], focus: null });
  cards.ownerAskRestoreUiState(null, { open: ['x'], drafts: [['x', 'y']], grantSlots: [['x', {}]], focus: null });
  cards.ownerAskRestoreUiState(domRoot(), null);
  assert.ok(true, 'neither call throws');
});

test('Task 0: a field the renderer already filled keeps ITS text — the controller\'s own state wins', () => {
  const root = domRoot();
  root.innerHTML = cards.ownerAskItemHtml(questionAsk(), 'live', String);
  const key = BOX + '/question:q1';
  cards.ownerAskRestoreUiState(root, { open: [key], drafts: [[key, 'stale']], focus: null });
  assert.equal(nodesOf(root).input.value, 'stale', 'an empty field is filled');
  nodesOf(root).input.value = 'fresher';
  cards.ownerAskRestoreUiState(root, { open: [], drafts: [[key, 'stale']], focus: null });
  assert.equal(nodesOf(root).input.value, 'fresher', 'a non-empty field is never overwritten');
});

// ---------------------------------------------------------------------------------------------
// The desktop mount: the popover's own tick, driven through mountOwnerAskInbox.
// ---------------------------------------------------------------------------------------------

test('Task 0: the desktop popover keeps open Details and the draft across its own refresh tick', () => {
  const root = domRoot();
  const panel = domRoot();
  let merged = mergedOf([questionAsk()]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, notify: () => {}, isViewing: () => true,
  });
  mount.sync();
  const typed = 'the second run, please';
  ownerOpensAndTypes(panel, typed);

  // The tick: the same read, repainted (a new payload object and a second item, so the markup really
  // changes — exactly what the 3 s `CtmOwnerAsks.sync()` does whether or not the owner touched anything).
  merged = mergedOf([questionAsk(), approvalAsk()]);
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/, 'the tick repainted');
  assertOwnerStateKept(panel, typed, 'desktop');
});

// ---------------------------------------------------------------------------------------------
// The phone mount, driven through createOwnerAskView + refresh().
// ---------------------------------------------------------------------------------------------

test('Task 0: the phone list keeps open Details and the draft across a refresh', async () => {
  const host = domRoot();
  let payload = mergedOf([questionAsk()]);
  const view = phone.createOwnerAskView({ request: async () => payload, container: () => host });
  await view.refresh();
  const typed = 'yes, on the box';
  ownerOpensAndTypes(host, typed);

  payload = mergedOf([questionAsk(), approvalAsk()]);
  await view.refresh();
  assert.match(host.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:a1"/, 'the refresh repainted');
  assertOwnerStateKept(host, typed, 'phone');
});

test('Task 0: a card the frame drops takes its state with it — nothing bleeds onto its neighbour', () => {
  const root = domRoot();
  const panel = domRoot();
  let merged = mergedOf([questionAsk()]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, getMerged: () => merged, notify: () => {}, isViewing: () => true,
  });
  mount.sync();
  ownerOpensAndTypes(panel, 'gone soon');

  // The question leaves the frame; a DIFFERENT question arrives (a new ask id, same session).
  merged = mergedOf([questionAsk({ id: 'question:q2', ref: { questionId: 'q2' }, title: 'Another ask?' })]);
  mount.sync();
  const after = nodesOf(panel);
  assert.equal(after.key, BOX + '/question:q2');
  assert.equal(after.details.open, false, 'the open state is keyed by the ask, never inherited by a neighbour');
  assert.equal(after.input.value, '', 'and neither is the draft');
});
