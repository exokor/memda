'use strict';

// @test-inputs: ../public/js/core/owner-asks-hidden.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-inbox-dismiss.js

// The per-browser durable hide behind every
// card's Dismiss. A dismiss that went through the owner gate was
// broken the same way: `postDismiss` took its optimistic mark back on a
// 403 and the card returned. A hide that lives ONLY in this browser needs no owner proof, so it can never
// be refused — the emergency exit this file pins:
//
//   Dismiss hides at once and stays hidden across re-render and reload, even when the POST 403s;
//   A NEW fingerprint for the same id shows again; a key
//          whose ask is ABSENT from a frame is KEPT (absence is not evidence), dropped only on age, cap, or
//          a changed fingerprint — the remove-wins rule that replaced today's prune-on-absence;
//   A throwing/absent localStorage still hides for the page's lifetime;
//   A server-dismissible ask still posts `decision:'dismiss'` exactly once (the in-flight guard).
//
// Tier: unit. Hand-written DOM/storage doubles and an injected fetch — no port, no process, no real
// localStorage (the one case that needs a page global installs and removes its own).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const hiddenModule = require('../public/js/core/owner-asks-hidden.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');

const BOX = 'instance-box-0002';
const SESSION = '11111111-2222-3333-4444-555555555555';
const FP_1 = 'f74c45ac';
const FP_2 = 'a1b2c3d4';
const NOW = 1_700_000_000_000;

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

/** A store whose every call throws — private mode, a full quota, a hostile getter.*/
function throwingStorage() {
  return {
    getItem() { throw new Error('storage disabled'); },
    setItem() { throw new Error('storage disabled'); },
  };
}

function ask(overrides) {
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

function domWin() {
  const listeners = [];
  return {
    innerWidth: 1280, innerHeight: 800,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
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

function mounted(asks, fetchImpl) {
  const panel = domNode('div');
  const root = domNode('span');
  const merged = mergedOf(asks);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, doc: domDoc(), window: domWin(), getMerged: () => merged,
    fetchImpl: fetchImpl, notify: () => {}, notifyOutcome: () => {}, now: () => NOW, isViewing: () => false,
  });
  mount.sync();
  return { mount: mount, panel: panel, root: root };
}

/** With a page localStorage installed for the lifetime of `body` (removed afterwards). */
async function withPageStorage(storage, body) {
  globalThis.localStorage = storage;
  try {
    return await body();
  } finally {
    delete globalThis.localStorage;
  }
}

// ===============================================================================================
// the unit — the key, the fingerprint rule, the cap
// ===============================================================================================

test('hide() then isHidden() on the same ask; the key is machine/id/fingerprint', () => {
  const store = memoryStorage();
  const hidden = createOwnerAskHidden({ storage: store, now: () => NOW });
  assert.equal(hidden.isHidden(ask()), false, 'nothing is hidden to start');
  hidden.hide(BOX, 'access:ask-1', FP_1);
  assert.equal(hidden.isHidden(ask({ fingerprint: FP_1 })), true);
  assert.equal(hidden.isHidden(ask({ fingerprint: FP_2 })), false, 'a different fingerprint is a different ask');
  assert.equal(hidden.isHidden(ask({ id: 'access:ask-2', fingerprint: FP_1 })), false);
  assert.equal(hidden.isHidden(ask({ machine: 'other-box', fingerprint: FP_1 })), false);
  assert.deepEqual([...store.data.keys()], [OWNER_ASK_HIDDEN_KEY], 'one storage key, the expected name');
  assert.deepEqual(JSON.parse(store.data.get(OWNER_ASK_HIDDEN_KEY)), { [BOX + '/access:ask-1/' + FP_1]: { hiddenAt: NOW } });
});

test('a choice ask keys on its menu fingerprint, like the Dismiss button spells it', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  const choice = { kind: 'choice', machine: BOX, id: 'choice:c1', choice: { fingerprint: FP_2, options: [] } };
  assert.equal(hidden.isHidden(choice), false);
  hidden.hide(BOX, 'choice:c1', FP_2);
  assert.equal(hidden.isHidden(choice), true, 'the menu fingerprint is read off the ask');
  assert.equal(hidden.isHidden({ kind: 'choice', machine: BOX, id: 'choice:c1', choice: { fingerprint: FP_1 } }), false, 'a new menu shows again');
  assert.equal(hidden.isHidden(null), false, 'a null ask is never hidden (and never throws)');
});

test('an empty machine or id is a no-op; the map is capped at 500 keys, oldest first', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide('', 'id', FP_1);
  hidden.hide(BOX, '', FP_1);
  assert.equal(hidden.size(), 0, 'a key without a machine or an id is not recorded');
  for (let i = 0; i < OWNER_ASK_HIDDEN_MAX + 25; i += 1) hidden.hide(BOX, 'ask:' + i, FP_1);
  assert.equal(hidden.size(), OWNER_ASK_HIDDEN_MAX, 'the cap holds');
  assert.equal(hidden.isHidden({ machine: BOX, id: 'ask:0', fingerprint: FP_1 }), false, 'the OLDEST keys were dropped');
  assert.equal(hidden.isHidden({ machine: BOX, id: 'ask:' + (OWNER_ASK_HIDDEN_MAX + 24), fingerprint: FP_1 }), true, 'the newest survive');
});

test('prune NEVER drops a key on absence — only a changed fingerprint, age or cap', () => {
  const hidden = createOwnerAskHidden({ storage: memoryStorage(), now: () => NOW });
  hidden.hide(BOX, 'access:ask-1', FP_1);
  hidden.hide(BOX, 'access:ask-2', FP_1);
  // A frame that omits BOTH asks is NOT evidence — nothing is dropped.
  assert.equal(hidden.prune([]), 0, 'an empty frame drops nothing');
  assert.equal(hidden.isHidden(ask({ id: 'access:ask-1', fingerprint: FP_1 })), true, 'both hides stay');
  assert.equal(hidden.size(), 2);
  // A listed ask with the SAME identity but a NEW fingerprint IS positive evidence — the stale key goes.
  assert.equal(hidden.prune([ask({ id: 'access:ask-1', fingerprint: FP_2 })]), 1, 'the changed ask drops its stale key');
  assert.equal(hidden.isHidden(ask({ id: 'access:ask-1', fingerprint: FP_1 })), false, 'the old key is gone');
  assert.equal(hidden.isHidden(ask({ id: 'access:ask-2', fingerprint: FP_1 })), true, 'the untouched key stays');
  assert.equal(hidden.size(), 1);
  assert.equal(hidden.prune(null), 0, 'a non-list drops nothing (and never throws)');
});

// ===============================================================================================
// A store that throws (or an absent one) loses durability, never the hide
// ===============================================================================================

test('with localStorage throwing, hide/isHidden/prune still work for the page lifetime', () => {
  const hidden = createOwnerAskHidden({ storage: throwingStorage(), now: () => NOW });
  assert.equal(hidden.isHidden(ask({ fingerprint: FP_1 })), false, 'an unreadable store starts empty');
  hidden.hide(BOX, 'access:ask-1', FP_1);
  assert.equal(hidden.isHidden(ask({ fingerprint: FP_1 })), true, 'the hide still works');
  assert.equal(hidden.prune([]), 0, 'an empty frame drops nothing');
  assert.equal(hidden.isHidden(ask({ fingerprint: FP_1 })), true, 'the hide survives the omission in memory');
  assert.equal(hidden.size(), 1);
});

test('an absent storage, a junk value and a null store all degrade to memory', () => {
  for (const storage of [null, undefined, {}, memoryStorage({ [OWNER_ASK_HIDDEN_KEY]: 'not json{{' }), memoryStorage({ [OWNER_ASK_HIDDEN_KEY]: '[1,2,3]' }), memoryStorage({ [OWNER_ASK_HIDDEN_KEY]: '"a string"' })]) {
    const hidden = createOwnerAskHidden({ storage: storage, now: () => NOW });
    hidden.hide(BOX, 'access:ask-1', FP_1);
    assert.equal(hidden.isHidden(ask({ fingerprint: FP_1 })), true, 'the hide works with ' + JSON.stringify(storage));
  }
  // No `storage` key at all: the module reads this page's localStorage, which node does not have.
  const bare = createOwnerAskHidden({});
  bare.hide(BOX, 'access:ask-1', FP_1);
  assert.equal(bare.isHidden(ask({ fingerprint: FP_1 })), true, 'a node realm (no localStorage) still hides');
});

test('a reload keeps hiding, over the same store', () => {
  const store = memoryStorage();
  createOwnerAskHidden({ storage: store, now: () => NOW }).hide(BOX, 'access:ask-1', FP_1);
  const reloaded = createOwnerAskHidden({ storage: store, now: () => NOW + 1000 });
  assert.equal(reloaded.isHidden(ask({ fingerprint: FP_1 })), true, 'the hide outlived the page');
  assert.equal(reloaded.isHidden(ask({ fingerprint: FP_2 })), false, 'but a new ask is not hidden by it');
});

// ===============================================================================================
// The mount: the click, the 403, the reload, the one POST
// ===============================================================================================

test('the Dismiss click hides at once, survives a re-render and a 403 from the POST', async () => {
  const fetches = fakeFetch(async () => jsonResponse(403, { ok: false, error: 'owner_required', code: 'owner_session_required' }));
  const { mount, panel } = mounted([ask()], fetches);
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/access:ask-1"/, 'the card is drawn');

  panel.fire('click', hideClickEvent(dismissAttrs(panel, 'access:ask-1')));
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'the card is gone at once, before any reply');
  assert.equal(mount.hidden.size(), 1, 'and the browser remembers the hide');

  await flush();
  await flush();
  assert.equal(fetches.calls.length, 1, 'the dismiss POST went out');
  assert.match(fetches.calls[0].options.body, /"decision":"dismiss"/);
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'the 403 did NOT bring the card back');
  mount.render();
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'nor does a re-render');
});

test('a reload (a new mount over the same page storage) does not redraw the hidden card', async () => {
  await withPageStorage(memoryStorage(), async () => {
    const first = mounted([ask()], fakeFetch(async () => jsonResponse(200, { ok: true })));
    first.panel.fire('click', hideClickEvent(dismissAttrs(first.panel, 'access:ask-1')));
    await flush();
    await flush();
    assert.doesNotMatch(first.panel.innerHTML, /data-owner-ask-item=/, 'hidden in the first page');

    const second = mounted([ask()], fakeFetch(async () => jsonResponse(200, { ok: true })));
    assert.doesNotMatch(second.panel.innerHTML, /data-owner-ask-item=/, 'still hidden after the reload');
    assert.match(second.panel.innerHTML, /data-owner-ask-empty|Nothing needs you/, 'the panel says so honestly');
  });
});

test('with the page storage throwing, the mount still hides for the page lifetime', async () => {
  await withPageStorage(throwingStorage(), async () => {
    const { mount, panel } = mounted([ask()], fakeFetch(async () => jsonResponse(200, { ok: true })));
    panel.fire('click', hideClickEvent(dismissAttrs(panel, 'access:ask-1')));
    assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'the card is gone');
    await flush();
    await flush();
    mount.render();
    assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'and stays gone although nothing was persisted');
  });
});

test('a new fingerprint for the same id draws again, and a frame that omits it KEEPS the hide', async () => {
  await withPageStorage(memoryStorage(), async () => {
    let clock = NOW;
    const merged = mergedOf([ask()]);
    const panel = domNode('div');
    const mount = inbox.mountOwnerAskInbox({
      root: domNode('span'), panel: panel, doc: domDoc(), window: domWin(), getMerged: () => merged,
      fetchImpl: fakeFetch(async () => jsonResponse(200, { ok: true })), notify: () => {}, notifyOutcome: () => {},
      now: () => clock,
    });
    mount.sync();
    panel.fire('click', hideClickEvent(dismissAttrs(panel, 'access:ask-1')));
    await flush();
    await flush();
    assert.doesNotMatch(panel.innerHTML, /data-owner-ask-item=/, 'hidden');

    // The same id comes back as a NEW ask (a new fingerprint): it must draw again, and the stale key is
    // dropped as POSITIVE evidence. The click ALSO left the mount's own 60 s `decided` mark (a
    // separate pre-existing rule keyed by machine/id only), so the clock is moved past it — the hide's
    // fingerprint rule is what this case is about.
    merged.asks = [ask({ fingerprint: FP_2 })];
    clock = NOW + 61000;
    mount.render();
    assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/access:ask-1"/, 'a new fingerprint shows again');
    assert.equal(mount.hidden.size(), 0, 'the stale key was dropped as positive evidence');

    // Hide again, then a frame that omits the ask — the hide STAYS (absence is not evidence; the old
    // rule dropped the key here and the card came back on the next frame that listed it).
    panel.fire('click', hideClickEvent(dismissAttrs(panel, 'access:ask-1')));
    await flush();
    await flush();
    assert.equal(mount.hidden.size(), 1, 'hidden again under the new fingerprint');
    merged.asks = [];
    mount.render();
    assert.equal(mount.hidden.size(), 1, 'an empty frame keeps the hide');
  });
});

test('the Dismiss posts decision:"dismiss" exactly ONCE, even for two clicks in flight', async () => {
  let release = null;
  const pending = new Promise((resolve) => { release = resolve; });
  const fetches = fakeFetch(async () => { await pending; return jsonResponse(200, { ok: true, state: 'dismissed' }); });
  const { panel } = mounted([ask()], fetches);
  const attrs = dismissAttrs(panel, 'access:ask-1');

  panel.fire('click', hideClickEvent(attrs));
  panel.fire('click', hideClickEvent(attrs)); // the in-flight guard: the same id is never posted twice
  assert.equal(fetches.calls.length, 1, 'one POST while the first is in flight');
  release();
  await flush();
  await flush();
  assert.equal(fetches.calls.length, 1, 'and no second POST after it lands');
  assert.deepEqual(JSON.parse(fetches.calls[0].options.body),
    { machine: BOX, id: 'access:ask-1', decision: 'dismiss', fingerprint: '', sessionId: SESSION });
});

test('a non-dismissible ask is hidden locally but never posted; a derived one too', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true }));
  const { mount, panel } = mounted([ask({ dismissible: false })], fetches);
  panel.fire('click', hideClickEvent(dismissAttrs(panel, 'access:ask-1')));
  await flush();
  await flush();
  assert.equal(fetches.calls.length, 0, 'a non-dismissible ask posts nothing');
  assert.equal(mount.hidden.size(), 1, 'but it is hidden here');

  const fetches2 = fakeFetch(async () => jsonResponse(200, { ok: true }));
  const derived = mounted([ask({ derived: true, actions: ['open'] })], fetches2);
  derived.panel.fire('click', hideClickEvent(dismissAttrs(derived.panel, 'access:ask-1')));
  await flush();
  await flush();
  assert.equal(fetches2.calls.length, 0, 'a derived item posts nothing');
  assert.equal(derived.mount.hidden.size(), 1, 'and is hidden here');
});
