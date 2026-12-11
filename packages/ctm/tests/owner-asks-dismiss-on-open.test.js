'use strict';

// @test-inputs: ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-inbox-dismiss.js ../public/index.html ../public/m/owner-asks.js ../public/m/index.html

// Opening a session by ANY route dismisses its need-you items.
//
// Today only the pill's "Go to session" button posts `decision:'dismiss'`. The owner rule is
// that making a session the active session — sidebar row, tab, `#session=` deep link, or that button —
// dismisses every need-you item currently shown for it.
//
// Tier: unit. A hand-written DOM double and an injected fetch — no port, no process, no browser. The
// "any route" half is the ONE convergence point: index.html's `activateTab`, which the sidebar
// row, the tab, the `#session=` hash route and the pill all reach; it calls
// `globalThis.CtmOwnerAsks.noteSessionOpened(id)`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const inbox = require('../public/js/core/owner-asks-inbox.js');
const phone = require('../public/m/owner-asks.js');

const BOX = 'instance-box-0002';
const BOX_2 = 'instance-box-0003';
const SESSION = '11111111-2222-3333-4444-555555555555';
const OTHER_SESSION = '99999999-8888-7777-6666-555555555555';
const FINGERPRINT = 'f74c45ac';
const NOW = 1_700_000_000_000;

const flush = () => new Promise((resolve) => setImmediate(resolve));

// --- fixtures -----------------------------------------------------------------------------------

function ask(overrides) {
  return Object.assign({
    id: 'question:q1', kind: 'question', machine: BOX, machineName: 'box-beta', sessionId: SESSION,
    sessionLabel: 'lane 1', title: 'Which option?', detail: '', createdAt: NOW, actions: ['open'], ref: {},
  }, overrides || {});
}

function mergedOf(asks) {
  return {
    at: NOW,
    machines: [
      { machine: BOX, machineName: 'box-beta', stale: false, derived: false },
      { machine: BOX_2, machineName: 'box-gamma', stale: false, derived: false },
    ],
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

/** The body of the `n`-th dismiss POST, as an object ('' when there is none). */
function postedBody(call) {
  return call && call.options ? JSON.parse(call.options.body) : null;
}

/** The phone's `request` double (app.js's `api()`): records every (path, options) and answers. */
function phoneRequest(handler) {
  const calls = [];
  const request = async (requestPath, options) => {
    calls.push({ path: requestPath, options: options });
    return handler(requestPath, options);
  };
  return { request: request, calls: calls };
}

// --- DOM doubles: only what mountOwnerAskInbox touches -------------------------------------------

function domNode(tag) {
  const node = {
    tagName: tag, className: '', hidden: false, innerHTML: '', focused: false, attrs: {}, style: {},
    handlers: [], children: [], offsetWidth: 420, offsetHeight: 300,
    setAttribute(name, value) { node.attrs[name] = value; },
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
    appendChild(child) { node.children.push(child); return child; },
    addEventListener(type, fn) { node.handlers.push({ type, fn }); },
    removeEventListener(type, fn) { node.handlers = node.handlers.filter((h) => h.fn !== fn); },
    focus() { node.focused = true; },
    contains(child) { return child === node || node.children.includes(child); },
    closest() { return null; },
    querySelector() { return null; },
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 100 }; },
    fire(type, event) { for (const handler of [...node.handlers]) if (handler.type === type) handler.fn(event); },
  };
  return node;
}

function domListenerList() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const index = listeners.findIndex((entry) => entry.type === type && entry.fn === fn);
      if (index >= 0) listeners.splice(index, 1);
    },
  };
}

function domDoc() {
  return Object.assign(domListenerList(), {
    hidden: false, title: '', head: domNode('head'), body: domNode('body'),
    documentElement: domNode('html'), createElement: domNode,
  });
}

function domWin() {
  return Object.assign(domListenerList(), { innerWidth: 1280, innerHeight: 800 });
}

/** The chip's container: the current `[data-owner-ask-pill]` button, re-queried on every placement. */
function domRoot() {
  const root = domNode('span');
  const button = domNode('button');
  root.querySelector = (selector) => (selector === '[data-owner-ask-pill]' ? button : null);
  root.pill = button;
  return root;
}

/** A mount with an injected fetch, its own DOM doubles and the shown set it is handed. */
function mounted(asks, fetchImpl) {
  const root = domRoot();
  const panel = domNode('div');
  const doc = domDoc();
  const win = domWin();
  const merged = mergedOf(asks);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, doc: doc, window: win,
    getMerged: () => merged, fetchImpl: fetchImpl, notify: () => {},
    notifyOutcome: () => {}, now: () => NOW, isViewing: () => false,
  });
  mount.sync();
  return { mount: mount, root: root, panel: panel, merged: merged };
}

function openClickEvent(attrs) {
  const node = { disabled: false, getAttribute: (name) => (name in attrs ? attrs[name] : null) };
  return {
    node,
    preventDefault() {},
    target: { closest: (selector) => (selector === '[data-owner-ask-open]' ? node : null) },
  };
}

// ===============================================================================================
// Activating a session dismisses exactly its shown item
// ===============================================================================================

test('opening a session posts exactly one dismiss, with the item id, fingerprint and sessionId', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const { mount } = mounted([ask({})], fetches);

  const posted = await mount.dismissAsksForSession(BOX, SESSION);

  assert.equal(posted, 1, 'one item was shown for that machine+session');
  assert.equal(fetches.calls.length, 1, 'exactly one dismiss POST');
  assert.equal(fetches.calls[0].url, '/api/owner-asks/decide');
  assert.deepEqual(postedBody(fetches.calls[0]),
    { machine: BOX, id: 'question:q1', decision: 'dismiss', fingerprint: '', sessionId: SESSION });
});

test('noteSessionOpened reads each item\'s own machine (the pill/sidebar/tab/hash route)', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const { mount } = mounted([
    ask({ id: 'question:q1', machine: BOX }),
    ask({ id: 'choice:q2', machine: BOX_2, kind: 'choice', sessionId: SESSION, actions: ['choose', 'open'], choice: { fingerprint: FINGERPRINT, options: [] } }),
  ], fetches);

  await flush();
  const posted = await mount.noteSessionOpened(SESSION);

  assert.equal(posted, 2, 'both items of that session, on two different machines');
  const bodies = fetches.calls.map(postedBody);
  assert.deepEqual(bodies, [
    { machine: BOX, id: 'question:q1', decision: 'dismiss', fingerprint: '', sessionId: SESSION },
    { machine: BOX_2, id: 'choice:q2', decision: 'dismiss', fingerprint: FINGERPRINT, sessionId: SESSION },
  ], 'each item\'s own machine and menu fingerprint; a choice ask carries its menu fingerprint');
});

// ===============================================================================================
// The ONE convergence point is index.html's activateTab
// ===============================================================================================

test('index.html\'s activateTab calls the inbox hook, and the sidebar/tab/hash routes reach it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const dismissTag = html.indexOf('<script src="js/core/owner-asks-inbox-dismiss.js?');
  const inboxTag = html.indexOf('<script src="js/core/owner-asks-inbox.js?');
  assert.ok(dismissTag > 0 && inboxTag > 0 && dismissTag < inboxTag,
    'index.html loads the dismiss module before the inbox module (the line it rides is frozen)');
  const start = html.indexOf('function activateTab(id) {');
  assert.ok(start > 0, 'activateTab is defined in index.html');
  const body = html.slice(start, html.indexOf('\n}', start));

  // The one guarded line: use whatever global the inbox module exposes (CtmOwnerAsks), never a bare call.
  assert.match(body,
    /if \(globalThis\.CtmOwnerAsks && typeof globalThis\.CtmOwnerAsks\.noteSessionOpened === 'function'\) globalThis\.CtmOwnerAsks\.noteSessionOpened\(id\);/,
    'activateTab dismisses the opened session\'s items');

  // Every route converges on activateTab (the file:line report follows):
  // the sidebar row and the tab strip both go through sessionItemClick (index.html:27638), which calls
  // activateTab(id) at index.html:27644; the `#session=` hash route calls activateTab at index.html:5089;
  // the pill's onOpenSession (owner-asks-inbox.js:1379) likewise.
  assert.match(html, /onclick="sessionItemClick\('/, 'a sidebar/tab row click is sessionItemClick');
  assert.match(html, /function sessionItemClick\(id, event\) \{[\s\S]*?activateTab\(id\);/, 'sessionItemClick activates the tab');
  assert.match(html, /activateTab\(resolvedHashTarget\)/, 'the #session= hash route activates the tab');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'owner-asks-inbox.js'), 'utf8'),
    /onOpenSession: \(sessionId\) => \{[\s\S]*?activateTab\(sessionId\);/, 'the pill\'s onOpenSession activates the tab');
});

// ===============================================================================================
// Other sessions and machines are untouched
// ===============================================================================================

test('items of other sessions and other machines are untouched', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const otherSession = ask({ id: 'question:other-session', sessionId: OTHER_SESSION });
  const otherMachine = ask({ id: 'question:other-machine', machine: BOX_2 });
  const { mount, root, panel } = mounted([ask({}), otherSession, otherMachine], fetches);

  const posted = await mount.dismissAsksForSession(BOX, SESSION);
  await flush();

  assert.equal(posted, 1);
  assert.equal(fetches.calls.length, 1, 'only the one matching item was dismissed');
  assert.equal(postedBody(fetches.calls[0]).id, 'question:q1');
  // The other two are still shown on both surfaces.
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/question:other-session"/);
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0003\/question:other-machine"/);
  assert.match(root.innerHTML, /2 asks/, 'the pill still counts the two untouched items');
});

// ===============================================================================================
// A non-dismissible ask (a hook park) is never posted, and never marked decided
// ===============================================================================================

test('a dismissible:false ask of the session is never posted and not marked decided', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const park = ask({
    id: 'approval:hook-1', kind: 'approval', dismissible: false,
    actions: ['allow', 'deny', 'open'], ref: { approvalId: 'hook-1', attentionKind: 'hook_park' },
  });
  const other = ask({
    id: 'approval:ap-2', kind: 'approval', dismissible: true,
    actions: ['allow', 'deny', 'open'], ref: { approvalId: 'ap-2', attentionKind: 'native' },
  });
  const { mount, panel } = mounted([park, other], fetches);

  const posted = await mount.noteSessionOpened(SESSION);

  assert.equal(posted, 1, 'only the dismissible ask of the session was posted');
  assert.equal(fetches.calls.length, 1);
  assert.equal(postedBody(fetches.calls[0]).id, 'approval:ap-2');
  // Not posted, not marked decided, still rendered: a hook park is the only place with Allow/Deny.
  assert.equal(mount.decided.has(BOX + '/approval:hook-1'), false, 'no optimistic mark for the hook park');
  assert.match(panel.innerHTML, /data-owner-ask-item="instance-box-0002\/approval:hook-1"/,
    'the hook park is still rendered on this surface');
  // The renderer marks the non-dismissible row (the field the "Go to session" click reads).
  assert.match(panel.innerHTML, /data-owner-ask-session="[^"]*"[^>]*data-owner-ask-dismissible="0"/,
    'the non-dismissible row carries data-owner-ask-dismissible="0" next to data-owner-ask-session');
});

// ===============================================================================================
// Nothing shown posts nothing; an id in flight is not re-posted
// ===============================================================================================

test('activating with no shown item for that session posts nothing', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const { mount } = mounted([ask({ sessionId: OTHER_SESSION })], fetches);

  assert.equal(await mount.dismissAsksForSession(BOX, SESSION), 0);
  assert.equal(await mount.noteSessionOpened(''), 0, 'a blank session id matches nothing');
  assert.equal(fetches.calls.length, 0);
});

test('two activations in a row do not double-post an id already in flight', async () => {
  // A fetch that never settles keeps the dismiss in flight for the whole test.
  const fetches = fakeFetch(() => new Promise(() => {}));
  const { mount } = mounted([ask({})], fetches);

  const first = mount.noteSessionOpened(SESSION);
  const second = mount.noteSessionOpened(SESSION);

  assert.equal(await first, 1, 'the first activation posts');
  assert.equal(await second, 0, 'the second finds nothing left to post');
  assert.equal(fetches.calls.length, 1, 'one POST for one id');
});

test('an item the owner already answered is not re-posted when the session opens', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const { mount } = mounted([ask({})], fetches);

  await mount.dismissAsksForSession(BOX, SESSION);
  assert.equal(fetches.calls.length, 1);
  await flush();
  // The frame still lists it (the server has not confirmed yet): the local mark keeps it from re-posting.
  assert.equal(await mount.noteSessionOpened(SESSION), 0);
  assert.equal(fetches.calls.length, 1);
});

// ===============================================================================================
// The pill's "Go to session" still dismisses once (no double post)
// ===============================================================================================

test('"Go to session" posts one dismiss (carrying sessionId), and the activation it triggers adds none', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const opened = [];
  const panel = domNode('div');
  const mount = inbox.mountOwnerAskInbox({
    root: domRoot(), panel: panel, doc: domDoc(), window: domWin(),
    getMerged: () => mergedOf([ask({})]), fetchImpl: fetches, notify: () => {}, now: () => NOW,
    isViewing: () => false,
    onOpenSession: (sessionId) => { opened.push(sessionId); mount.noteSessionOpened(sessionId); },
  });
  mount.sync();

  panel.fire('click', openClickEvent({
    'data-owner-ask-open': SESSION, 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'question:q1',
    'data-owner-ask-fingerprint': '', 'data-owner-ask-session': SESSION,
  }));
  await flush();
  await flush();

  assert.deepEqual(opened, [SESSION], 'navigation still happens');
  assert.equal(fetches.calls.length, 1, 'exactly one dismiss — the activation it triggers adds none');
  assert.deepEqual(postedBody(fetches.calls[0]),
    { machine: BOX, id: 'question:q1', decision: 'dismiss', fingerprint: '', sessionId: SESSION });
});

test('"Go to session" on a dismissible:false row navigates and posts nothing', async () => {
  const fetches = fakeFetch(async () => jsonResponse(200, { ok: true, state: 'dismissed' }));
  const opened = [];
  const panel = domNode('div');
  const mount = inbox.mountOwnerAskInbox({
    root: domRoot(), panel: panel, doc: domDoc(), window: domWin(),
    getMerged: () => mergedOf([ask({
      id: 'approval:hook-1', kind: 'approval', dismissible: false,
      actions: ['allow', 'deny', 'open'], ref: { approvalId: 'hook-1', attentionKind: 'hook_park' },
    })]),
    fetchImpl: fetches, notify: () => {}, now: () => NOW, isViewing: () => false,
    onOpenSession: (sessionId) => { opened.push(sessionId); mount.noteSessionOpened(sessionId); },
  });
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-dismissible="0"/, 'the renderer marked the row');

  panel.fire('click', openClickEvent({
    'data-owner-ask-open': SESSION, 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:hook-1',
    'data-owner-ask-fingerprint': '', 'data-owner-ask-session': SESSION, 'data-owner-ask-dismissible': '0',
  }));
  await flush();
  await flush();

  assert.deepEqual(opened, [SESSION], 'navigation still happens');
  assert.equal(fetches.calls.length, 0, 'no dismiss POST for a non-dismissible ask');
  assert.equal(mount.decided.size, 0, 'no optimistic mark either');
});

// ===============================================================================================
// The PHONE's open path dismisses too, through the same shared machinery
// ===============================================================================================

test('opening a session from the phone list posts one dismiss per shown item of that session', async () => {
  const { request, calls } = phoneRequest((requestPath, options) =>
    (options && options.method === 'POST' ? { ok: true, state: 'dismissed' } : mergedOf([
      ask({ id: 'question:q1', machine: BOX, sessionId: SESSION, actions: ['open'] }),
      ask({
        id: 'choice:q2', machine: BOX_2, kind: 'choice', sessionId: SESSION, actions: ['choose', 'open'],
        choice: { fingerprint: FINGERPRINT, options: [] },
      }),
      ask({ id: 'question:other', machine: BOX, sessionId: OTHER_SESSION, actions: ['open'] }),
      ask({ id: 'approval:derived-1', machine: BOX, sessionId: SESSION, derived: true, actions: ['open'] }),
    ])));
  const host = domNode('div');
  const opened = [];
  const view = phone.createOwnerAskView({
    request: request, container: () => host, openSession: (sessionId) => opened.push(sessionId),
  });
  await view.refresh();
  await view.handleClick({ target: { getAttribute: (n) => (n === 'data-owner-ask-pill' ? '' : null) }, preventDefault() {} });
  assert.match(host.innerHTML, /data-owner-ask-open="11111111-2222-3333-4444-555555555555"/,
    'the phone renders the open target the desktop renderer gives it');

  const mobileIndex = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  const dismissTag = mobileIndex.indexOf('<script src="/js/core/owner-asks-inbox-dismiss.js?');
  const inboxTag = mobileIndex.indexOf('<script src="/js/core/owner-asks-inbox.js?');
  assert.ok(dismissTag > 0 && inboxTag > 0 && dismissTag < inboxTag,
    'the phone page loads the dismiss module before the inbox module');

  const outcome = await view.handleClick({
    target: { getAttribute: (n) => (n === 'data-owner-ask-open' ? SESSION : null) }, preventDefault() {},
  });
  await flush();
  await flush();

  assert.equal(outcome.action, 'open');
  assert.deepEqual(opened, [SESSION], 'opening still happens');
  const posts = calls.filter((call) => call.path === '/api/owner-asks/decide');
  assert.deepEqual(posts.map((call) => call.options.body), [
    { machine: BOX, id: 'question:q1', decision: 'dismiss', fingerprint: '', sessionId: SESSION },
    { machine: BOX_2, id: 'choice:q2', decision: 'dismiss', fingerprint: FINGERPRINT, sessionId: SESSION },
  ], 'one dismiss per shown item of that session — its own machine and menu fingerprint, never the other session\'s or the derived row');
});

test('the PHONE skips a dismissible:false ask through the same shared factory', async () => {
  const { request, calls } = phoneRequest((requestPath, options) =>
    (options && options.method === 'POST' ? { ok: true, state: 'dismissed' } : mergedOf([
      ask({
        id: 'approval:hook-1', kind: 'approval', machine: BOX, sessionId: SESSION, dismissible: false,
        actions: ['allow', 'deny', 'open'], ref: { approvalId: 'hook-1', attentionKind: 'hook_park' },
      }),
      ask({ id: 'question:q2', machine: BOX_2, sessionId: SESSION, dismissible: true, actions: ['open'] }),
    ])));
  const host = domNode('div');
  const opened = [];
  const view = phone.createOwnerAskView({
    request: request, container: () => host, openSession: (sessionId) => opened.push(sessionId),
  });
  await view.refresh();
  // The phone renders the SAME markup, so the row carries the attribute it would skip on.
  assert.match(host.innerHTML, /data-owner-ask-dismissible="0"/, 'the phone row carries the attribute');

  const outcome = await view.handleClick({
    target: { getAttribute: (n) => (n === 'data-owner-ask-open' ? SESSION : null) }, preventDefault() {},
  });
  await flush();
  await flush();

  assert.equal(outcome.action, 'open');
  assert.deepEqual(opened, [SESSION], 'opening still happens on the phone');
  const posts = calls.filter((call) => call.path === '/api/owner-asks/decide');
  assert.deepEqual(posts.map((call) => call.options.body), [
    { machine: BOX_2, id: 'question:q2', decision: 'dismiss', fingerprint: '', sessionId: SESSION },
  ], 'the hook park is skipped; only the dismissible item of the session is posted');
});

// ===============================================================================================
// A failed dismiss says so once, in the log
// ===============================================================================================

test('a failed dismiss calls console.warn(\'[owner-asks] dismiss failed\', status) once', async () => {
  const fetches = fakeFetch(async () => jsonResponse(500, { ok: false, error: 'boom' }));
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  try {
    const { mount } = mounted([ask({})], fetches);
    await mount.dismissAsksForSession(BOX, SESSION);
    await flush();
    await flush();
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1, 'one warning for one failed dismiss');
  assert.deepEqual(warnings[0], ['[owner-asks] dismiss failed', 500]);
});

// ===============================================================================================
// the API surface
// ===============================================================================================

test('the module exports dismissAsksForSession and exposes noteSessionOpened on CtmOwnerAsks', () => {
  assert.equal(typeof inbox.dismissAsksForSession, 'function');
  assert.equal(typeof inbox.noteSessionOpened, 'function');
  assert.equal(typeof inbox.CtmOwnerAsks.dismissAsksForSession, 'function');
  assert.equal(typeof inbox.CtmOwnerAsks.noteSessionOpened, 'function',
    'index.html calls CtmOwnerAsks.noteSessionOpened');
});

// ===============================================================================================
// The browser realm: two classic scripts, the same globals as before the split
// ===============================================================================================

test('in the browser realm the inbox registers the page dismiss surface and keeps its globals', async () => {
  const sandbox = { console };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  const dir = path.join(__dirname, '..', 'public', 'js', 'core');
  // index.html loads the dismiss module immediately BEFORE the inbox, both as classic scripts.
  vm.runInContext(fs.readFileSync(path.join(dir, 'owner-asks-inbox-dismiss.js'), 'utf8'), context,
    { filename: 'owner-asks-inbox-dismiss.js' });
  assert.equal(typeof sandbox.createOwnerAskDismiss, 'function', 'the phone resolves this page global');
  assert.equal(typeof sandbox.dismissAsksForSession, 'function');
  assert.equal(typeof sandbox.noteSessionOpened, 'function');
  // Spy on the seam, then evaluate the inbox exactly as the page does.
  let registered = null;
  const realSet = sandbox.setOwnerAskDismissProvider;
  sandbox.setOwnerAskDismissProvider = (provider) => { registered = provider; return realSet(provider); };
  vm.runInContext(fs.readFileSync(path.join(dir, 'owner-asks-inbox.js'), 'utf8'), context,
    { filename: 'owner-asks-inbox.js' });

  assert.equal(typeof registered, 'function', 'the inbox hands the page wrapper its surface (the lazy mount)');
  assert.equal(typeof sandbox.CtmOwnerAsks.dismissAsksForSession, 'function', 'CtmOwnerAsks keeps its shape');
  assert.equal(typeof sandbox.CtmOwnerAsks.noteSessionOpened, 'function',
    'index.html\'s activateTab still finds this global');
  assert.equal(await sandbox.CtmOwnerAsks.noteSessionOpened(''), 0,
    'a blank session posts nothing and the page wrapper never throws');
});
