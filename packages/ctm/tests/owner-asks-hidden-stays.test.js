'use strict';

// @test-inputs: ../public/js/core/owner-asks-hidden.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-inbox-dismiss.js ../public/js/core/owner-asks-cards.js

// The dismissal-stays rule:
// the per-browser durable hide is REMOVE-WINS. A dismissed card stays dismissed unless there is POSITIVE
// evidence — the same identity listed with a different evidence key — or the key ages out (30 days) or is
// evicted by the 500-entry cap. One frame omitting the ask (a hub restart, a stale set, a derived→framed
// flip, a machine-instance-id change, a reload) is NOT evidence and must not bring the card back (the
// return path).
//
//   A hidden ask survives prune([]), a reload, and a frame from a NEW machine id with the same oq id+key;
//   the same id with a NEW evidenceKey draws again, and the stale key is dropped;
//   30-day expiry and the 500-entry cap work;
//   the v1 migration, and a DERIVED `question:` Dismiss that posts exactly once.
//
// Tier: unit. Hand-written DOM/storage doubles and an injected fetch — no port, no process, no real
// localStorage.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const hiddenModule = require('../public/js/core/owner-asks-hidden.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const cards = require('../public/js/core/owner-asks-cards.js');

const BOX = 'instance-box-0002';
const BOX_NEW = 'ctm-example-host-3456-9f9f9f'; // a re-registered instance id for the same machine
const SESSION = '11111111-2222-3333-4444-555555555555';
const EK_1 = 'q1:aaaa0000bbbb1111';
const EK_2 = 'q1:cccc2222dddd3333';
const FP_1 = 'deadbeef';
const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const flush = () => new Promise((resolve) => setImmediate(resolve));
const { createOwnerAskHidden, OWNER_ASK_HIDDEN_KEY, OWNER_ASK_HIDDEN_MAX } = hiddenModule;

// --- doubles ---------------------------------------------------------------------------------------

/** A `localStorage` double that survives a "reload" (a second instance reads what the first wrote). */
function memoryStorage(initial) {
  const data = new Map(Object.entries(initial || {}));
  return {
    data: data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
  };
}

function questionAsk(overrides) {
  return Object.assign({
    id: 'question:oq_1', kind: 'question', machine: BOX, machineName: 'box-beta', sessionId: SESSION,
    sessionLabel: 'lane 1', title: 'Which deploys?', detail: 'd', createdAt: NOW,
    actions: ['reply', 'open'], ref: { questionId: 'oq_1' }, evidenceKey: EK_1,
  }, overrides || {});
}

function accessAsk(overrides) {
  return Object.assign({
    id: 'access:ask-1', kind: 'access', machine: BOX, machineName: 'box-beta', sessionId: SESSION,
    sessionLabel: 'lane 1', title: 'T', detail: 'd', createdAt: NOW,
    actions: ['allow', 'deny', 'open'], ref: { pendingId: 'p1', callerSessionId: SESSION },
  }, overrides || {});
}

function mergedOf(asks) {
  return {
    at: NOW,
    machines: [{ machine: BOX, machineName: 'box-beta', reach: 'live' }],
    asks: asks,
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

function domNode(tag) {
  const node = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [], children: [],
    setAttribute(name, value) { node.attrs[name] = value; },
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
    appendChild(child) { node.children.push(child); return child; },
    addEventListener(type, fn) { node.handlers.push({ type: type, fn: fn }); },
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
    addEventListener(type, fn) { listeners.push({ type: type, fn: fn }); },
    removeEventListener(type, fn) { const i = listeners.findIndex((e) => e.type === type && e.fn === fn); if (i >= 0) listeners.splice(i, 1); },
  };
}

function domWin() {
  const listeners = [];
  return {
    innerWidth: 1280, innerHeight: 800,
    addEventListener(type, fn) { listeners.push({ type: type, fn: fn }); },
    removeEventListener(type, fn) { const i = listeners.findIndex((e) => e.type === type && e.fn === fn); if (i >= 0) listeners.splice(i, 1); },
  };
}

/** The click the panel's Dismiss button dispatches — `closest` answers only the hide selector. */
function hideClickEvent(attrs) {
  const node = { disabled: false, getAttribute: (name) => (name in attrs ? attrs[name] : null) };
  return { node: node, preventDefault() {}, target: { closest: (selector) => (selector === '[data-owner-ask-hide]' ? node : null) } };
}

/** The attributes the renderer put on that ask's Dismiss button (so the click is the REAL one). */
function dismissAttrs(panel, id) {
  const item = (panel.innerHTML.split('<div class="owner-ask-item"').slice(1).map((part) => '<div class="owner-ask-item"' + part))
    .find((part) => part.includes('data-owner-ask-item="' + BOX + '/' + id + '"'));
  assert.ok(item, 'no card rendered for ' + id);
  const tag = (item.match(/<button[^>]*data-owner-ask-hide="1"[^>]*>/) || [])[0];
  assert.ok(tag, 'no Dismiss button rendered for ' + id);
  const attrs = {};
  for (const match of tag.matchAll(/([a-z-]+)="([^"]*)"/g)) if (match[1].indexOf('data-owner-ask') === 0) attrs[match[1]] = match[2];
  return attrs;
}

function mounted(asks, fetchImpl, now) {
  const panel = domNode('div');
  const root = domNode('span');
  const merged = mergedOf(asks);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, doc: domDoc(), window: domWin(), getMerged: () => merged,
    fetchImpl: fetchImpl, notify: () => {}, notifyOutcome: () => {}, now: () => (now || NOW), isViewing: () => false,
  });
  mount.sync();
  return { mount: mount, panel: panel, root: root, merged: merged };
}

// ===============================================================================================
// Absence is not evidence
// ===============================================================================================

test('a hidden card stays hidden when one frame omits it (prune([]) keeps the key)', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide(BOX, 'question:oq_1', EK_1);
  assert.equal(hidden.isHidden(questionAsk()), true, 'hidden to start');
  assert.equal(hidden.prune([]), 0, 'a frame that omits the ask drops nothing');
  assert.equal(hidden.isHidden(questionAsk()), true, 'and the card stays hidden');
  assert.equal(hidden.prune(null), 0, 'a non-list drops nothing either');
  assert.equal(hidden.prune([{ machine: '', id: '' }]), 0, 'a live entry with no key cannot prune anything');
  assert.equal(hidden.isHidden(questionAsk()), true, 'still hidden');
});

test('the hide survives a reload (a new store over the same storage)', () => {
  const store = memoryStorage();
  createOwnerAskHidden({ storage: store, now: () => NOW }).hide(BOX, 'question:oq_1', EK_1);
  const reloaded = createOwnerAskHidden({ storage: store, now: () => NOW + 1000 });
  assert.equal(reloaded.isHidden(questionAsk()), true, 'the hide outlived the page');
  // A frame with the same list, then a frame that omits the ask: neither resurrects it.
  reloaded.prune([questionAsk()]);
  reloaded.prune([]);
  assert.equal(reloaded.isHidden(questionAsk()), true, 'still hidden after reload + omission');
});

test('a frame from a NEW machine id, same oq id and key, keeps it hidden (machine-free key)', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide(BOX, 'question:oq_1', EK_1); // derived under the OLD instance id
  const framed = questionAsk({ machine: BOX_NEW }); // the row framed under the NEW instance id
  hidden.prune([framed]);
  assert.equal(hidden.isHidden(framed), true, 'the machine id is not part of a question key');
  assert.equal(hidden.isHidden(questionAsk({ machine: BOX_NEW })), true);
});

test('derived → framed does not resurrect a dismissed question', () => {
  const store = memoryStorage();
  const page = createOwnerAskHidden({ storage: store, now: () => NOW });
  page.hide(BOX, 'question:oq_1', EK_1);
  // The hub now frames the same row (derived → framed) under the same machine, same key.
  page.prune([questionAsk({ machine: BOX, derived: false })]);
  assert.equal(page.isHidden(questionAsk({ machine: BOX, derived: false })), true, 'framed: still hidden');
  // A later frame omits it entirely (a stale set / a hub restart): still hidden.
  page.prune([]);
  assert.equal(page.isHidden(questionAsk({ machine: BOX, derived: false })), true, 'omitted: still hidden');
});

test('a non-question hide likewise survives an omission', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide(BOX, 'access:ask-1', FP_1);
  assert.equal(hidden.prune([]), 0, 'no delete on absence');
  assert.equal(hidden.isHidden(accessAsk({ fingerprint: FP_1 })), true, 'still hidden');
});

// ===============================================================================================
// Positive evidence shows the card and drops the stale key
// ===============================================================================================

test('the same id with a NEW evidenceKey is drawn and the stale key is dropped', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide(BOX, 'question:oq_1', EK_1);
  assert.equal(hidden.isHidden(questionAsk({ evidenceKey: EK_2 })), false, 'a changed key is a changed ask');
  const dropped = hidden.prune([questionAsk({ evidenceKey: EK_2 })]);
  assert.equal(dropped, 1, 'the stale key is dropped on positive evidence');
  assert.equal(hidden.size(), 0);
  assert.equal(hidden.isHidden(questionAsk({ evidenceKey: EK_1 })), false, 'the old key is gone');
});

test('a non-question ask with a new fingerprint is drawn and the stale key dropped', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide(BOX, 'access:ask-1', FP_1);
  assert.equal(hidden.isHidden(accessAsk({ fingerprint: 'a1b2c3d4' })), false, 'a new fingerprint is a new ask');
  assert.equal(hidden.prune([accessAsk({ fingerprint: 'a1b2c3d4' })]), 1, 'the stale key is dropped');
  assert.equal(hidden.size(), 0);
});

test('a listed ask with the SAME key keeps the hide (no positive evidence)', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide(BOX, 'question:oq_1', EK_1);
  assert.equal(hidden.prune([questionAsk({ evidenceKey: EK_1 })]), 0, 'same key: nothing dropped');
  assert.equal(hidden.isHidden(questionAsk({ evidenceKey: EK_1 })), true, 'still hidden');
});

// ===============================================================================================
// Age and cap
// ===============================================================================================

test('a key older than 30 days is dropped on prune; a younger one is kept', () => {
  const store = memoryStorage();
  let clock = NOW;
  const page = createOwnerAskHidden({ storage: store, now: () => clock });
  page.hide(BOX, 'question:oq_old', EK_1);
  clock = NOW + 5 * DAY_MS; // the young key is hidden 5 days later
  page.hide(BOX, 'question:oq_young', EK_1);
  clock = NOW + 30 * DAY_MS + 1; // the old key is now 30 days + 1 ms old; the young one only 25 days
  const later = createOwnerAskHidden({ storage: store, now: () => clock });
  assert.equal(later.prune([]), 1, 'exactly the expired key is dropped');
  assert.equal(later.isHidden(questionAsk({ id: 'question:oq_old' })), false, 'the 30-day-old key is gone');
  assert.equal(later.isHidden(questionAsk({ id: 'question:oq_young' })), true, 'the younger key stays');
});

test('the 30-day boundary is exclusive (exactly 30 days is kept)', () => {
  const store = memoryStorage();
  createOwnerAskHidden({ storage: store, now: () => NOW }).hide(BOX, 'question:oq_1', EK_1);
  const boundary = createOwnerAskHidden({ storage: store, now: () => NOW + 30 * DAY_MS });
  assert.equal(boundary.prune([]), 0, 'exactly 30 days is not yet expired');
  assert.equal(boundary.isHidden(questionAsk()), true);
});

test('the 500-entry cap evicts the OLDEST hiddenAt first', () => {
  let clock = NOW;
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => clock });
  for (let i = 0; i < OWNER_ASK_HIDDEN_MAX; i += 1) {
    hidden.hide(BOX, 'access:ask:' + i, FP_1);
    clock += 1000; // a strictly increasing hiddenAt, so LRU order == insertion order
  }
  assert.equal(hidden.size(), OWNER_ASK_HIDDEN_MAX, 'at the cap');
  // One more evicts the oldest.
  hidden.hide(BOX, 'access:ask:' + OWNER_ASK_HIDDEN_MAX, FP_1);
  assert.equal(hidden.size(), OWNER_ASK_HIDDEN_MAX, 'the cap holds');
  assert.equal(hidden.isHidden(accessAsk({ id: 'access:ask:0', fingerprint: FP_1 })), false, 'the oldest was evicted');
  assert.equal(hidden.isHidden(accessAsk({ id: 'access:ask:' + OWNER_ASK_HIDDEN_MAX, fingerprint: FP_1 })), true, 'the newest survives');
});

// ===============================================================================================
// migration — a v1 numeric entry is kept
// ===============================================================================================

test('migration: a v1 numeric entry is KEPT and its hiddenAt becomes the hydration time', () => {
  const startKey = BOX + '/access:ask-1/' + FP_1;
  const store = memoryStorage({ [OWNER_ASK_HIDDEN_KEY]: JSON.stringify({ [startKey]: NOW }) });
  const migratedAt = NOW + 5000;
  const hidden = createOwnerAskHidden({ storage: store, now: () => migratedAt });
  assert.equal(hidden.isHidden(accessAsk({ fingerprint: FP_1 })), true, 'the v1 key is kept');
  assert.equal(hidden.size(), 1);
  const persisted = JSON.parse(store.data.get(OWNER_ASK_HIDDEN_KEY));
  assert.deepEqual(persisted[startKey], { hiddenAt: migratedAt }, 'rewritten to the v2 object form');
});

test('migration: a corrupt or non-object v1 value degrades to an empty store, never a throw', () => {
  for (const storage of [null, undefined, {}, memoryStorage({ [OWNER_ASK_HIDDEN_KEY]: 'not json{{' }), memoryStorage({ [OWNER_ASK_HIDDEN_KEY]: '[1,2,3]' })]) {
    const hidden = createOwnerAskHidden({ storage: storage, now: () => NOW });
    hidden.hide(BOX, 'question:oq_1', EK_1);
    assert.equal(hidden.isHidden(questionAsk()), true, 'the hide works with ' + JSON.stringify(storage));
  }
});

// ===============================================================================================
// A derived QUESTION Dismiss posts once; a derived non-question still does not
// ===============================================================================================

test('a DERIVED question card dismiss posts decision:dismiss exactly once (202)', async () => {
  const fetches = fakeFetch(async () => jsonResponse(202, { ok: true, queued: true, derived: true }));
  const { mount, panel } = mounted([questionAsk({ derived: true, actions: ['reply', 'open'] })], fetches);
  assert.match(panel.innerHTML, /data-owner-ask-derived="1"/, 'the derived flag is on the card');
  const attrs = dismissAttrs(panel, 'question:oq_1');
  assert.equal(attrs['data-owner-ask-fingerprint'], EK_1, 'the Dismiss carries the evidence key');

  panel.fire('click', hideClickEvent(attrs));
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'the card is gone at once');
  assert.equal(mount.hidden.size(), 1, 'and the hide is recorded');
  await flush();
  await flush();
  assert.equal(fetches.calls.length, 1, 'exactly one POST for the derived question');
  assert.deepEqual(JSON.parse(fetches.calls[0].options.body),
    { machine: BOX, id: 'question:oq_1', decision: 'dismiss', fingerprint: EK_1, sessionId: SESSION });
});

test('a DERIVED non-question card is still hidden locally and never posted (unchanged)', async () => {
  const fetches = fakeFetch(async () => jsonResponse(202, { ok: true, queued: true, derived: true }));
  const { mount, panel } = mounted([accessAsk({ derived: true, actions: ['open'] })], fetches);
  panel.fire('click', hideClickEvent(dismissAttrs(panel, 'access:ask-1')));
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'hidden locally');
  assert.equal(mount.hidden.size(), 1);
  await flush();
  await flush();
  assert.equal(fetches.calls.length, 0, 'a derived non-question posts nothing');
});

test('a live question card still posts, and the hide is machine-free', async () => {
  const fetches = fakeFetch(async () => jsonResponse(202, { ok: true, queued: true }));
  const { mount, panel } = mounted([questionAsk()], fetches);
  panel.fire('click', hideClickEvent(dismissAttrs(panel, 'question:oq_1')));
  await flush();
  await flush();
  assert.equal(fetches.calls.length, 1, 'one dismiss POST');
  assert.equal(mount.hidden.isHidden(questionAsk({ machine: BOX_NEW })), true, 'the hide is not bound to the machine id');
});

// ===============================================================================================
// the renderer — the button's key matches the store's key
// ===============================================================================================

test('the Dismiss button of a question carries its evidenceKey (so the click key matches isHidden)', () => {
  const html = cards.ownerAskItemHtml(questionAsk(), 'live', (value) => String(value), { now: NOW, machineName: 'box-beta' });
  assert.match(html, /data-owner-ask-fingerprint="q1:aaaa0000bbbb1111"/, 'the evidence key is the fingerprint half');
  // An ask from a build that omits evidenceKey renders an empty fingerprint (never undefined).
  const legacy = cards.ownerAskItemHtml(questionAsk({ evidenceKey: undefined }), 'live', (value) => String(value), { now: NOW });
  assert.match(legacy, /data-owner-ask-fingerprint=""/, 'a missing evidenceKey is the empty string');
  // A non-question kind is unchanged: it still keys on its own fingerprint / menu fingerprint.
  const access = cards.ownerAskItemHtml(accessAsk({ fingerprint: FP_1 }), 'live', (value) => String(value), { now: NOW });
  assert.match(access, new RegExp('data-owner-ask-fingerprint="' + FP_1 + '"'), 'a non-question keeps its fingerprint');
});
