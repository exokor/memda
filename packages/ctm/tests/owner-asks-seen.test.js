'use strict';

// The SEEN
// RECEIPT — the one place a surface says which asks it actually DISPLAYED.
//
// Tier: unit. Everything here is a pure function, a recording double or a hand-written DOM double — no
// port, no process, no browser (the real browser check is the dev-pair proof, not this file).
//
// The seen-honesty test lives here: a visible render posts ONCE, an identical re-render inside
// the 15 s window posts NOTHING, a hidden page posts nothing however many renders happen, and the mount's
// own 60 s tick re-posts the drawn set. The `#ref` on every card, per kind, is here too, because
// tests/owner-asks-inbox.test.js sits at its own file-size cap.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const seen = require('../public/js/core/owner-asks-seen.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
// The ONE owner-label ladder the inbox reads as the page global `CTMMachineLabel`; loaded
// here for the case moved in from tests/owner-asks-hub.test.js when that file crossed its cap.
const label = require('../public/js/core/machine-owner-label.js');
const phone = require('../public/m/owner-asks.js');
const ownerAsks = require('../lib/owner-asks.js');

const SELF = 'instance-self-0001';
const BOX = 'instance-box-0002';

/** A fetch double that records every POST this page makes (the receipt's whole observable effect). */
function recordingRequest() {
  const wire = [];
  const request = (url, options) => {
    let body = null;
    try { body = JSON.parse(String((options && options.body) || '')); } catch { body = null; }
    wire.push({ url: url, method: options && options.method, body: body });
    return Promise.resolve({ ok: true, status: 200 });
  };
  request.wire = wire;
  return request;
}

/**
 * The modules' `seenReporter` seam: the REAL reporter (so the rules under test are the shipped ones)
 * behind a recorder that remembers every drawn set and every tick, per surface.
 */
function spyFactory() {
  const made = [];
  const factory = (opts) => {
    const inner = seen.createSeenReporter(opts);
    const rec = {
      surface: opts && opts.surface, tickMs: inner.tickMs, stopped: false, drawn: [], ticks: 0,
      rendered(items) { rec.drawn.push(items); return inner.rendered(items); },
      tick() { rec.ticks += 1; return inner.tick(); },
      stop() { rec.stopped = true; inner.stop(); },
    };
    made.push(rec);
    return rec;
  };
  factory.made = made;
  factory.bySurface = (surface) => made.filter((rec) => rec.surface === surface);
  return factory;
}

function fakeEl(tag) {
  const el = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [], children: [],
    setAttribute(name, value) { el.attrs[name] = value; },
    getAttribute(name) { return name in el.attrs ? el.attrs[name] : null; },
    appendChild(child) { el.children.push(child); return child; },
    addEventListener(type, fn) { el.handlers.push({ type: fn }); },
    closest() { return null; },
    querySelectorAll() { return []; },
  };
  return el;
}

/** A click on the phone's pill: the shape its own `_closest(node, attribute)` walk reads. */
function pillEvent() {
  const node = {
    attrs: { 'data-owner-ask-pill': '' },
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
    parentNode: null,
  };
  return { target: node, preventDefault() {} };
}

/** One ask the frame carries: the fields the renderers read, `shortRef` included. */
function ask(overrides) {
  return Object.assign({
    id: 'approval:a1', kind: 'approval', machine: BOX, machineName: 'box-beta', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'Bash: git push', detail: 'git push origin main',
    createdAt: 1_700_000_000_000, expiresAt: null, shortRef: '000000a1', actions: ['allow', 'deny', 'open'],
  }, overrides || {});
}

function mergedOf(asks) {
  return {
    at: 1_700_000_000_000,
    machines: [{ machine: BOX, machineName: 'box-beta', stale: false, derived: false }],
    asks: asks,
  };
}

// -------------------------------------------------------------------------------------------
// The reporter's four rules, driven by a fake clock and a fake request.
// -------------------------------------------------------------------------------------------

test('a visible render posts ONE receipt, and an identical re-render inside 15 s posts nothing', () => {
  const request = recordingRequest();
  let at = 1_700_000_000_000;
  const reporter = seen.createSeenReporter({
    request: request, surface: 'pill', isVisible: () => true, now: () => at,
  });
  const drawn = [{ machine: BOX, id: 'approval:a1' }];

  assert.equal(reporter.rendered(drawn), true, 'the first visible render posts');
  assert.equal(request.wire.length, 1);
  assert.equal(request.wire[0].url, '/api/owner-asks/seen');
  assert.equal(request.wire[0].method, 'POST');
  assert.deepEqual(request.wire[0].body, { surface: 'pill', items: [{ machine: BOX, id: 'approval:a1' }] });

  // The same rows, however the renderer walked them: SAME set, so inside the window nothing is posted.
  assert.equal(reporter.rendered([{ machine: BOX, id: 'approval:a1' }]), false);
  at += seen.SEEN_MIN_INTERVAL_MS - 1;
  assert.equal(reporter.rendered([{ machine: BOX, id: 'approval:a1' }]), false);
  assert.equal(request.wire.length, 1, 'still one receipt: the set did not change and the window has not passed');

  // A CHANGED set is a new fact, and the window has passed: one more receipt.
  at += 1;
  assert.equal(reporter.rendered([{ machine: BOX, id: 'approval:a1' }, { machine: BOX, id: 'grant:g1' }]), true);
  assert.equal(request.wire.length, 2);
  assert.deepEqual(request.wire[1].body.items, [{ machine: BOX, id: 'approval:a1' }, { machine: BOX, id: 'grant:g1' }]);
  assert.equal(seen.SEEN_MIN_INTERVAL_MS, 15000);
  assert.equal(seen.SEEN_TICK_MS, 60000);
});

test('seen-honesty: with isVisible() false NOTHING is posted, however many renders happen', () => {
  const request = recordingRequest();
  const reporter = seen.createSeenReporter({
    request: request, surface: 'panel', isVisible: () => false, now: () => 1_700_000_000_000,
  });
  for (let i = 0; i < 25; i += 1) reporter.rendered([{ machine: BOX, id: 'approval:' + i }]);
  reporter.tick();
  assert.equal(request.wire.length, 0, 'a hidden page has displayed nothing');
  // A probe that THROWS counts as hidden too (never evidence of display).
  const throwing = seen.createSeenReporter({
    request: request, surface: 'panel', isVisible: () => { throw new Error('no visibility'); },
    now: () => 1_700_000_000_000,
  });
  assert.equal(throwing.rendered([{ machine: BOX, id: 'approval:a1' }]), false);
  assert.equal(request.wire.length, 0);
});

test('the tick re-posts the drawn set after 60 s while visible, and never an empty set', () => {
  const request = recordingRequest();
  let at = 1_700_000_000_000;
  const reporter = seen.createSeenReporter({
    request: request, surface: 'phone', isVisible: () => true, now: () => at,
  });
  reporter.rendered([{ machine: BOX, id: 'approval:a1' }]);
  assert.equal(request.wire.length, 1);
  at += seen.SEEN_TICK_MS;
  assert.equal(reporter.tick(), true, 'the tick re-posts what is still drawn');
  assert.equal(request.wire.length, 2);
  assert.deepEqual(request.wire[1].body, { surface: 'phone', items: [{ machine: BOX, id: 'approval:a1' }] });

  // A surface that drew NOTHING has nothing to re-post, and a thottled tick is not a post either.
  const empty = seen.createSeenReporter({ request: request, surface: 'pill', isVisible: () => true, now: () => at });
  assert.equal(empty.tick(), false);
  const justPosted = seen.createSeenReporter({ request: request, surface: 'pill', isVisible: () => true, now: () => at });
  justPosted.rendered([{ machine: BOX, id: 'approval:a2' }]);
  assert.equal(justPosted.tick(), false, 'inside the 15 s window');
  assert.equal(request.wire.length, 3);
});

test('an empty drawn set is never posted, and an unreadable item is dropped rather than sent', () => {
  const request = recordingRequest();
  const reporter = seen.createSeenReporter({
    request: request, surface: 'pill', isVisible: () => true, now: () => 1_700_000_000_000,
  });
  assert.equal(reporter.rendered([]), false);
  assert.equal(reporter.rendered([{ machine: '', id: 'approval:a1' }, { machine: BOX, id: '' }, null, 'nonsense']), false);
  assert.equal(request.wire.length, 0);
});

test('at most 64 items per post, deduped, and `stop()` ends the surface', () => {
  const request = recordingRequest();
  const reporter = seen.createSeenReporter({
    request: request, surface: 'panel', isVisible: () => true, now: () => 1_700_000_000_000,
  });
  const many = [];
  for (let i = 0; i < 80; i += 1) many.push({ machine: BOX, id: 'approval:' + String(i).padStart(2, '0') });
  many.push({ machine: BOX, id: 'approval:00' }); // a duplicate
  assert.equal(reporter.rendered(many), true);
  assert.equal(request.wire[0].body.items.length, 64);
  assert.equal(seen.SEEN_MAX_ITEMS, 64);
  reporter.stop();
  assert.equal(reporter.rendered([{ machine: BOX, id: 'approval:zz' }]), false, 'stopped: nothing more posts');
  assert.equal(reporter.tick(), false);
  assert.equal(request.wire.length, 1);
});

test('an absent transport computes the drawn set but posts nothing, and never throws', () => {
  const reporter = seen.createSeenReporter({ surface: 'pill', isVisible: () => true, now: () => 1_700_000_000_000 });
  assert.equal(reporter.rendered([{ machine: BOX, id: 'approval:a1' }]), true, 'reported, just not sent');
  const thrower = seen.createSeenReporter({
    request: () => { throw new Error('transport down'); }, surface: 'pill', isVisible: () => true,
    now: () => 1_700_000_000_000,
  });
  assert.equal(thrower.rendered([{ machine: BOX, id: 'approval:a1' }]), true, 'a receipt never fails a render');
});

// -------------------------------------------------------------------------------------------
// (mount) — the desktop mount reports the rows it DREW, on the surface that is showing them.
// -------------------------------------------------------------------------------------------

test('the mounted inbox reports the drawn rows — surface "pill" closed, "panel" open', () => {
  const request = recordingRequest();
  const spy = spyFactory();
  const root = fakeEl('span');
  const panel = fakeEl('div');
  const merged = mergedOf([ask({}), ask({ id: 'question:q1', kind: 'question', actions: ['deny'] })]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: panel, doc: { visibilityState: 'visible' }, getMerged: () => merged,
    fetchImpl: request, notify: () => {}, isViewing: () => true, now: () => 1_700_000_000_000,
    seenReporter: spy,
  });
  mount.sync();
  const pillReporter = spy.bySurface('pill')[0];
  assert.ok(pillReporter, 'a reporter per surface');
  assert.deepEqual(pillReporter.drawn[0],
    [{ machine: BOX, id: 'approval:a1' }, { machine: BOX, id: 'question:q1' }]);
  assert.equal(request.wire.length, 1);
  assert.equal(request.wire[0].body.surface, 'pill');

  // Opening the panel moves the receipt to the panel surface — the rows the popover drew (the mount
  // reports on its RENDER, which is the page's own 3 s sync tick, not on the click that opened it).
  mount.toggle(true);
  mount.render();
  assert.equal(request.wire.length, 2);
  assert.equal(request.wire[1].body.surface, 'panel');
  assert.equal(spy.bySurface('panel')[0].stopped, false);

  // The unmount stops every surface: nothing may post after it.
  mount.stop();
  assert.equal(spy.bySurface('panel')[0].stopped, true);
  assert.equal(spy.bySurface('pill')[0].stopped, true);
});

test('(mount): a hidden document posts nothing, because the mount never reports to the reporter', () => {
  const request = recordingRequest();
  const spy = spyFactory();
  const root = fakeEl('span');
  const merged = mergedOf([ask({})]);
  const mount = inbox.mountOwnerAskInbox({
    root: root, panel: fakeEl('div'), doc: { visibilityState: 'hidden' }, getMerged: () => merged,
    fetchImpl: request, notify: () => {}, isViewing: () => true, now: () => 1_700_000_000_000,
    seenReporter: spy,
  });
  mount.sync();
  mount.sync();
  assert.equal(spy.bySurface('pill')[0].drawn.length, 2, 'the mount still says what it drew');
  assert.equal(request.wire.length, 0, 'the reporter refuses to send it while hidden');
  mount.stop();
});

// -------------------------------------------------------------------------------------------
// (phone) — the phone reports the rows its INBOX drew ("row drawn in the phone inbox").
// -------------------------------------------------------------------------------------------

test('(phone): a collapsed list draws no row and posts nothing; expanding it posts the rows', async () => {
  const calls = [];
  const spy = spyFactory();
  const host = fakeEl('div');
  const payload = mergedOf([ask({})]);
  const view = phone.createOwnerAskView({
    // The phone's own `api()` seam: the reporter reaches it through the view's own fetch wrapper, so
    // everything the surface posts is recorded here.
    request: async (url, options) => { calls.push({ url: url, options: options }); return payload; },
    container: () => host, now: () => 1_700_000_000_000, isVisible: () => true, seenReporter: spy,
  });
  await view.refresh();
  const receipts = () => calls.filter((call) => call.url === '/api/owner-asks/seen');
  assert.equal(receipts().length, 0, 'the pill alone is not a drawn row on this surface');

  await view.handleClick(pillEvent());
  assert.equal(view.isExpanded(), true);
  assert.equal(receipts().length, 1);
  const sent = receipts()[0].options.body;
  assert.deepEqual(typeof sent === 'string' ? JSON.parse(sent) : sent,
    { surface: 'phone', items: [{ machine: BOX, id: 'approval:a1' }] });
  assert.equal(spy.bySurface('phone')[0].tickMs, seen.SEEN_TICK_MS);
  view.stop();
  assert.equal(spy.bySurface('phone')[0].stopped, true);
});

// -------------------------------------------------------------------------------------------
// The meta-test: every KIND the frame can carry prints its own `#<shortRef>` on both card
// renderers. Adding a kind without a fixture (or a renderer that drops the ref) fails HERE.
// -------------------------------------------------------------------------------------------

/** One fixture per producer kind (lib/owner-asks.js OWNER_ASK_KINDS), each with a distinct ref. */
const KIND_FIXTURES = {
  approval: ask({ id: 'approval:a1', kind: 'approval', shortRef: 'aaaa1111', actions: ['allow', 'deny', 'open'] }),
  grant: ask({ id: 'grant:g_0000000000000001', kind: 'grant', shortRef: 'bbbb2222', actions: ['open'] }),
  question: ask({ id: 'question:oq_0000000000000001', kind: 'question', shortRef: 'cccc3333', actions: ['deny'] }),
  access: ask({ id: 'access:acc1', kind: 'access', shortRef: 'dddd4444', actions: ['allow', 'deny', 'open'] }),
  choice: ask({ id: 'choice:ch1', kind: 'choice', shortRef: 'eeee5555', actions: ['choose', 'open'] }),
  // A permission ask
  // carries no session (sessionId/sessionLabel '') and its own actions.
  permission: ask({
    id: 'permission:fda:fp1', kind: 'permission', sessionId: '', sessionLabel: '', shortRef: 'ffff6666',
    actions: ['open', 'check', 'dismiss'],
  }),
  // The reverse-join card — no session, its
  // own actions, and a ref the renderer reads for the name/fingerprint/compare block.
  machine_join: ask({
    id: 'machine_join:mpair_1', kind: 'machine_join', sessionId: '', sessionLabel: '', shortRef: 'aaaa7777',
    actions: ['allow', 'deny'],
    ref: { requestId: 'mpair_1', name: 'box-alpha', keyFingerprint: 'f74c45ac', compare: '123456' },
  }),
  // The relay-traffic card — no session, its own ref, and the shared shortRef/ref hooks.
  traffic: ask({
    id: 'traffic:rise|box-replica|ctm-peer-a|2026-12-08T06', kind: 'traffic', sessionId: '', sessionLabel: '', shortRef: 'ffff8888',
    actions: ['open', 'dismiss'],
    ref: { rule: 'absolute', bytesPerHour: 6.5 * 2 ** 30, threshold: 2 ** 30, top: [{ feature: 'box-replica', peerId: 'ctm-peer-a', bytes: 6.5 * 2 ** 30 }], usedPct: null, resetAt: null },
  }),
};

test('every OWNER_ASK_KIND has a fixture here (this test fails when a kind is added)', () => {
  for (const kind of ownerAsks.OWNER_ASK_KINDS) {
    assert.ok(KIND_FIXTURES[kind], `no fixture for kind '${kind}' — add one beside KIND_FIXTURES`);
    assert.ok(KIND_FIXTURES[kind].shortRef, `the '${kind}' fixture has no shortRef`);
  }
  assert.equal(Object.keys(KIND_FIXTURES).length, ownerAsks.OWNER_ASK_KINDS.length, 'no fixture without a kind');
});

test('the desktop card and the phone card both print #<shortRef> for every kind', () => {
  for (const kind of ownerAsks.OWNER_ASK_KINDS) {
    const fixture = KIND_FIXTURES[kind];
    const desktop = inbox.renderOwnerAskInbox(mergedOf([fixture]), { escHtml: undefined });
    assert.ok(desktop.includes('#' + fixture.shortRef), `desktop card for '${kind}' prints #${fixture.shortRef}`);
    assert.ok(desktop.includes('data-owner-ask-ref="' + fixture.shortRef + '"'), `desktop ref hook for '${kind}'`);

    const host = phone.renderOwnerAskHost(mergedOf([fixture]), { expanded: true });
    assert.ok(host.html.includes('#' + fixture.shortRef), `phone card for '${kind}' prints #${fixture.shortRef}`);
    assert.equal(host.hidden, false);
  }
});

test('a card whose ask predates the ref shows none — the ref is never invented', () => {
  const legacy = ask({ shortRef: '' });
  assert.equal(inbox.renderOwnerAskInbox(mergedOf([legacy]), {}).includes('data-owner-ask-ref'), false);
  assert.equal(phone.renderOwnerAskHost(mergedOf([legacy]), { expanded: true }).html.includes('data-owner-ask-ref'), false);
  // And a hostile ref is escaped, never injected.
  const hostile = ask({ shortRef: '"><img src=x onerror=alert(1)>' });
  const html = inbox.renderOwnerAskInbox(mergedOf([hostile]), {});
  assert.equal(html.includes('<img src=x'), false);
  assert.ok(html.includes('&quot;&gt;&lt;img'));
});

// -------------------------------------------------------------------------------------------
// The group head is a NAME. Moved here from tests/owner-asks-hub.test.js when that
// file crossed its 1500-line cap; this file already renders the desktop inbox (above) through the same
// module, so the loader is the file-level `inbox` + the page-global ladder `label`.
// -------------------------------------------------------------------------------------------

// index.html loads machine-owner-label.js
// first, so the inbox reads `CTMMachineLabel`; a peer the browser holds no row for (and whose id is a
// hostname-style id, not a key) is the fallback word, never the raw id.
test('a nameless peer group head names a machine, never the raw id', () => {
  globalThis.CTMMachineLabel = label;
  try {
    const peer = 'ctm-work-mac-3456';
    const merged = {
      at: 0,
      machines: [{ machine: peer, stale: false }],
      asks: [{ id: 'approval:peer', kind: 'approval', machine: peer, machineName: '', sessionId: '', sessionLabel: '', title: 't', detail: '', createdAt: 1, expiresAt: null, actions: ['open'], ref: {} }],
    };
    const html = inbox.renderOwnerAskInbox(merged, {});
    assert.match(html, /<span class="owner-ask-machine-name">another machine<\/span>/);
    assert.doesNotMatch(html, /owner-ask-machine-name">ctm-work-mac-3456</, 'the id is never spoken');
    assert.equal(label.looksLikeMachineId('another machine'), false);
  } finally {
    delete globalThis.CTMMachineLabel;
  }
});
