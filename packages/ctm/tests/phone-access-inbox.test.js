'use strict';

// @test-inputs: ../public/js/app/phone-access.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-cards.js

// A pending
// phone pairing request reaches the owner's need-you inbox on EVERY dashboard, naming the box that
// holds it, and a machine the plan could not read is listed on the Access card instead of vanishing.
//
// Tier: unit. Two realms, both the SHIPPED code:
//   * the vm realm tests/phone-access-ui.test.js already runs — machines-page.js -> phone-access.js,
//     then owner-asks-inbox.js, exactly public/index.html's order — for the end-to-end path (plan poll
//     -> the generic seam -> inbox item -> Approve/Reject -> the phone-access routes);
//   * the CommonJS module for the inbox's generic external-item seam (`registerExternalAsks` /
//     `mergeOwnerAskExternal`) and the mount's own dispatch.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  loadMachinesPage, makeNode, NOW, flush,
} = require('./helpers/machines-page-harness.js');

const inbox = require('../public/js/core/owner-asks-inbox.js');

const ROOT = path.join(__dirname, '..');
const PHONE_ACCESS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app', 'phone-access.js'), 'utf8');
// The inbox's card-button renderers (`_oaoAskButtonHtml` / `_oaoChoiceButtonsHtml`) moved out of
// owner-asks-inbox.js into owner-asks-outcome.js to stay inside its 1500-line cap (8d08649bcf26);
// public/index.html loads that file immediately BEFORE the inbox, so a realm that renders any card
// button must load it too (otherwise owner-asks-inbox.js degrades to no buttons).
const OUTCOME_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'owner-asks-outcome.js'), 'utf8');
// The card renderer moved to owner-asks-cards.js, loaded after outcome.js.
const CARDS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'owner-asks-cards.js'), 'utf8');
const INBOX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'owner-asks-inbox.js'), 'utf8');

const PLAN_PATH = '/api/phone-access/plan';
const APPROVE_PATH = '/api/phone-access/approve';
const REJECT_PATH = '/api/phone-access/reject';
const OWNER_ASKS_PATH = '/api/owner-asks';

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
/** One pending entry exactly as lib/phone-access.js `_pendingFromRequests` projects it. */
function pendingRequest(extra) {
  return Object.assign({
    requestId: 'req-1',
    code: '482913',
    label: 'phone',
    createdAt: NOW,
    expiresAt: NOW + 600000,
    instanceId: 'box-a-1',
    machineName: 'Box A',
    origin: 'https://box-a.relay.example.test',
    deviceHint: 'iPhone Safari',
    isAnchor: false,
  }, extra || {});
}

/** A plan body: machines the plan read, one it could not, and one pending request. */
function planWith(extra) {
  return Object.assign({
    ok: true,
    anchor: { instanceId: 'mac-1', name: 'Example Book', publicUrls: ['https://box-b.relay.example.test'], channel: 'forward', ready: true },
    machines: [
      {
        instanceId: 'mac-1', name: 'Example Book', role: 'anchor', channel: 'forward', pairingRead: 'ok', grantToAnchor: null,
      },
      {
        instanceId: 'box-a-1', name: 'Box A', role: 'member', channel: 'peer', pairingRead: 'ok', grantToAnchor: null,
      },
      {
        instanceId: 'box-none',
        name: 'Old Box',
        role: 'member',
        channel: 'none',
        pairingRead: 'unreachable',
        pairingReadCode: 'no_admin_channel',
        reason: 'no_admin_channel',
        grantToAnchor: null,
      },
    ],
    pendingRequests: [pendingRequest()],
  }, extra || {});
}

function planIdle() {
  return planWith({ pendingRequests: [] });
}

// ── the realm (the same harness tests/phone-access-ui.test.js runs) ──────────────────────────────
function installFetch(client, options) {
  const opts = options || {};
  const posts = [];
  const json = (payload, status) => Promise.resolve({
    ok: (status || 200) < 400,
    status: status || 200,
    json: () => Promise.resolve(payload),
  });
  client.context.fetch = (url, init) => {
    const p = String(url).split('?')[0];
    const method = (init && init.method) || 'GET';
    client.calls.push({
      path: p, url: String(url), method, body: init && init.body,
    });
    if (p === PLAN_PATH) {
      if (opts.planFails) return Promise.reject(new Error('fetch failed'));
      if (opts.planStatus) return json({ ok: false, code: 'phone_access_forbidden' }, opts.planStatus);
      return json(typeof opts.plan === 'function' ? opts.plan() : (opts.plan || planIdle()));
    }
    if (p === APPROVE_PATH) {
      posts.push({ path: p, method, body: init && init.body });
      if (opts.approveFails) return json({ ok: false, code: opts.approveFails }, opts.approveStatus || 404);
      return json({ ok: true, results: [] });
    }
    if (p === REJECT_PATH) {
      posts.push({ path: p, method, body: init && init.body });
      if (opts.rejectFails) return json({ ok: false, code: opts.rejectFails }, opts.rejectStatus || 404);
      return json({ ok: true });
    }
    // An older hub: the merged owner-ask route has not shipped, so the inbox derives its own set.
    if (p === OWNER_ASKS_PATH) return json({ ok: false, code: 'not_found' }, 404);
    return json({ ok: true });
  };
  return { posts };
}

/** A realm whose two modules really loaded, in public/index.html's own order. */
function boot(options) {
  const opts = options || {};
  const client = loadMachinesPage({ machines: [] });

  const topbarRight = makeNode('div');
  topbarRight.className = 'topbar-right';
  client.dom.document.querySelector = (selector) => (selector === '.topbar-right' ? topbarRight : null);
  client.context.URL = URL;

  const section = makeNode('div');
  section.id = 'setup-section-access';
  section.style.display = 'none';
  section.firstChild = null;
  section.insertBefore = function insertBefore(child) {
    section.children.push(child);
    child.parentNode = section;
    section.firstChild = section.children[0] || null;
    return child;
  };
  client.dom.byId.set('setup-section-access', section);

  const timers = new Map();
  let nextTimer = 1;

  vm.runInContext(PHONE_ACCESS_SOURCE, client.context, { filename: 'js/app/phone-access.js' });
  client.context.phoneAccessSetTimers({
    set(fn, ms) { const id = nextTimer; nextTimer += 1; timers.set(id, { fn, ms }); return id; },
    clear(id) { timers.delete(id); },
  });
  // Capture the toast (message + options) so a test can count how many were raised — the same
  // seam tests/phone-access-ui.test.js uses. The return shape is what the page reads back, unchanged.
  const toastCalls = [];
  client.context.toast = (message, toastOpts) => {
    toastCalls.push({ message: String(message), opts: toastOpts || {} });
    return { message: String(message) };
  };
  // Exactly public/index.html: js/app/phone-access.js (2727) precedes js/core/owner-asks-outcome.js
  // (2744, the card-button renderers the inbox reads back as globals) and then js/core/owner-asks-inbox.js (2746).
  vm.runInContext(OUTCOME_SOURCE, client.context, { filename: 'js/core/owner-asks-outcome.js' });
  vm.runInContext(CARDS_SOURCE, client.context, { filename: 'js/core/owner-asks-cards.js' });
  vm.runInContext(INBOX_SOURCE, client.context, { filename: 'js/core/owner-asks-inbox.js' });

  const stub = installFetch(client, opts);
  return {
    client,
    section,
    timers,
    toastCalls,
    posts: stub.posts,
    opts,
    ownerAsks: client.context.CtmOwnerAsks,
    el: (id) => client.dom.document.getElementById(id),
  };
}

/** The mounted need-you panel (owner-asks-inbox.js creates it and appends it to body). */
function inboxPanel(client) {
  return client.dom.document.body.children.filter((node) => node && node.id === 'owner-ask-inbox')[0] || null;
}

/** A click event whose target resolves the row's decision attribute, as a real button does. */
function decisionClickEvent(machine, id, decision) {
  const attrs = {
    'data-owner-ask-machine': machine, 'data-owner-ask-id': id, 'data-owner-ask-decision': decision,
  };
  const node = {
    disabled: false,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  return {
    node,
    target: { closest: (selector) => (selector === '[data-owner-ask-decision]' ? node : null) },
    preventDefault() {},
  };
}

const PAIRING_KEY = 'box-a-1/phone-pairing:box-a-1:req-1';
const APPROVE_ATTRS = 'data-owner-ask-decision="approve" data-owner-ask-machine="box-a-1"'
  + ' data-owner-ask-id="phone-pairing:box-a-1:req-1"';
const REJECT_ATTRS = 'data-owner-ask-decision="reject" data-owner-ask-machine="box-a-1"'
  + ' data-owner-ask-id="phone-pairing:box-a-1:req-1"';
const itemHtml = (panel, key) => panel.innerHTML.includes('data-owner-ask-item="' + key + '"');

// ── The plan poll feeds one need-you inbox item per pending request ────────────────────────
test('a pending request becomes ONE inbox item naming the box and the code', async () => {
  const b = boot({ plan: planWith() });
  await b.client.context.phoneAccessPoll();
  await flush();
  b.ownerAsks.sync();

  const panel = inboxPanel(b.client);
  assert.ok(panel, 'the inbox panel is mounted by the page tick');
  assert.match(panel.innerHTML, /data-owner-ask-kind="phone_pairing"/, 'the kind');
  assert.match(
    panel.innerHTML,
    /<div class="owner-ask-title">Phone asks to pair on Box A — code 482 913<\/div>/,
    'the one sentence the brief specs, naming the HOLDER machine',
  );
  assert.match(
    panel.innerHTML,
    /<span class="owner-ask-kind owner-ask-kind-phone_pairing">Phone pairing<\/span>/,
    'the badge, in the words the item itself carries',
  );
  assert.match(panel.innerHTML, /<span class="owner-ask-machine-name">Box A<\/span>/, 'the group names the box');
  assert.match(panel.innerHTML, new RegExp(APPROVE_ATTRS), 'Approve carries the holder instanceId and the id');
  assert.match(panel.innerHTML, /class="owner-ask-action owner-ask-action-primary"[^>]*>Approve<\/button>/);
  assert.match(panel.innerHTML, new RegExp(REJECT_ATTRS));
  assert.match(panel.innerHTML, />Reject<\/button>/);
  assert.doesNotMatch(panel.innerHTML, /data-owner-ask-open=/, 'nothing here travels to a session');
  // It is a real need-you item: the pill counts it.
  assert.match(b.el('pending-grant-pill').innerHTML, />1 ask<\/button>$/);

  // …and one poll, one item (no duplicate from the second sync).
  b.ownerAsks.sync();
  assert.strictEqual((panel.innerHTML.match(/data-owner-ask-item=/g) || []).length, 1);
});

test("Approve posts the dialog's own approve body for the holder and the item leaves", async () => {
  let call = 0;
  const b = boot({ plan: () => (call === 0 ? planWith() : planIdle()) });
  call = 0;
  await b.client.context.phoneAccessPoll();
  await flush();
  b.ownerAsks.sync();
  const panel = inboxPanel(b.client);
  assert.ok(itemHtml(panel, PAIRING_KEY), 'the item is there before the click');

  panel.listeners.click[0](decisionClickEvent('box-a-1', 'phone-pairing:box-a-1:req-1', 'approve'));
  await flush();
  await flush();

  const posted = b.posts.filter((post) => post.path === APPROVE_PATH);
  assert.strictEqual(posted.length, 1, 'exactly one approve call');
  assert.strictEqual(posted[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(posted[0].body), {
    requestId: 'req-1', instanceId: 'box-a-1', include: [], scope: 'read',
  }, "the non-anchor body: the holder is named and no reach grant is minted");
  assert.strictEqual(itemHtml(panel, PAIRING_KEY), false, 'the item is gone once decided');
  assert.strictEqual(b.el('pending-grant-pill').innerHTML, '', 'and the pill is empty');
});

test('Reject posts {requestId, instanceId} to the phone-access reject route', async () => {
  const b = boot({ plan: planWith() });
  await b.client.context.phoneAccessPoll();
  await flush();
  b.ownerAsks.sync();
  const panel = inboxPanel(b.client);

  panel.listeners.click[0](decisionClickEvent('box-a-1', 'phone-pairing:box-a-1:req-1', 'reject'));
  await flush();
  await flush();

  const posted = b.posts.filter((post) => post.path === REJECT_PATH);
  assert.strictEqual(posted.length, 1, 'exactly one reject call');
  assert.strictEqual(posted[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(posted[0].body), { requestId: 'req-1', instanceId: 'box-a-1' });
  assert.strictEqual(itemHtml(panel, PAIRING_KEY), false, 'the item is gone once refused');
});

test('the item disappears on the next plan, and a failed decision keeps it usable', async () => {
  // (1) The request is decided elsewhere: the next plan no longer lists it.
  const plan = planWith();
  const b = boot({ plan: () => plan });
  await b.client.context.phoneAccessPoll();
  await flush();
  b.ownerAsks.sync();
  const panel = inboxPanel(b.client);
  assert.ok(itemHtml(panel, PAIRING_KEY));

  b.opts.plan = () => planIdle();
  await b.client.context.phoneAccessPoll();
  await flush();
  b.ownerAsks.sync();
  assert.strictEqual(itemHtml(panel, PAIRING_KEY), false, 'a request that is no longer pending is gone');
  assert.strictEqual(b.el('pending-grant-pill').innerHTML, '', 'nothing is waiting any more');

  // (2) A decision that could not be delivered (the box is away) is an error, and the item stays.
  const fail = boot({ plan: planWith(), approveFails: 'machine_unreachable', approveStatus: 502 });
  await fail.client.context.phoneAccessPoll();
  await flush();
  fail.ownerAsks.sync();
  const failPanel = inboxPanel(fail.client);
  const event = decisionClickEvent('box-a-1', 'phone-pairing:box-a-1:req-1', 'approve');
  failPanel.listeners.click[0](event);
  await flush();
  await flush();
  assert.strictEqual(itemHtml(failPanel, PAIRING_KEY), true, 'the item stays');
  assert.strictEqual(event.node.disabled, false, 'and its button is usable again');

  // (3) A request that lost the race (404 request_not_found) is settled: "Already answered", item gone.
  const lost = boot({ plan: planWith(), approveFails: 'request_not_found', approveStatus: 404 });
  await lost.client.context.phoneAccessPoll();
  await flush();
  lost.ownerAsks.sync();
  const lostPanel = inboxPanel(lost.client);
  lostPanel.listeners.click[0](decisionClickEvent('box-a-1', 'phone-pairing:box-a-1:req-1', 'approve'));
  await flush();
  await flush();
  assert.strictEqual(itemHtml(lostPanel, PAIRING_KEY), false, 'an already-decided request leaves too');
});

test('a hostile server string is inert in the item', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const plan = planWith({ pendingRequests: [pendingRequest({ machineName: hostile, code: hostile })] });
  const b = boot({ plan });
  await b.client.context.phoneAccessPoll();
  await flush();
  b.ownerAsks.sync();
  const panel = inboxPanel(b.client);
  assert.doesNotMatch(panel.innerHTML, /<img/, 'no tag survives');
  assert.match(panel.innerHTML, /Phone asks to pair on &lt;img src=x onerror=alert\(1\)&gt;/);
});

// ── The Access card lists every machine the plan could not read ───────────────────────────
test('the card lists an unreadable machine, dim, with the code in its title', async () => {
  const b = boot({ plan: planWith() });
  await b.client.context.phoneAccessPoll();
  await flush();
  const card = b.section.children[0];
  assert.ok(card, 'the card is mounted');
  assert.match(
    card.innerHTML,
    /<div class="machines-page-note" data-phone-access-unreachable="box-none" title="no_admin_channel">Couldn't check Old Box for pairing requests<\/div>/,
    'one dim line, naming the box, with the refusal code in the title',
  );
  // Only the unreadable machine gets a line; the machines the plan read do not.
  assert.strictEqual((card.innerHTML.match(/data-phone-access-unreachable=/g) || []).length, 1);
  assert.doesNotMatch(card.innerHTML, /Couldn't check Example Book/);
  assert.doesNotMatch(card.innerHTML, /Couldn't check Box A/);

  // No unreadable machine at all: the card is exactly what it was before this change.
  const clean = boot({ plan: planWith({ machines: planWith().machines.filter((m) => m.pairingRead === 'ok') }) });
  await clean.client.context.phoneAccessPoll();
  await flush();
  assert.doesNotMatch(clean.section.children[0].innerHTML, /Couldn't check/);

  // A hostile code never becomes markup.
  const hostileMachines = planWith().machines.map((m) => (m.instanceId === 'box-none'
    ? Object.assign({}, m, { pairingReadCode: '"><script>x</script>' }) : m));
  const hostile = boot({ plan: planWith({ machines: hostileMachines }) });
  await hostile.client.context.phoneAccessPoll();
  await flush();
  const hostileCard = hostile.section.children[0].innerHTML;
  assert.doesNotMatch(hostileCard, /<script>/);
  assert.match(hostileCard, /title="&quot;&gt;&lt;script&gt;x&lt;\/script&gt;"/);
});

// ── the inbox's generic external-item seam (the same rules, without a realm) ─────────────────────
const BOX = 'instance-box-0002';

/** An external item in the seam's own shape, as a non-phone source would hand one over. */
function externalItem(overrides) {
  const runs = [];
  const item = Object.assign({
    id: 'ask-9',
    kind: 'demo',
    label: 'Demo ask',
    machine: BOX,
    machineName: 'box-beta',
    text: 'Something wants you on box-beta',
    detail: '',
    createdAt: 1_700_000_000_000,
    actions: [{ key: 'yes', label: 'Yes', primary: true }, { key: 'no', label: 'No' }],
    run: (ask, key) => {
      runs.push({ id: ask && ask.id, key: key });
      return Promise.resolve({ ok: true, settled: true, text: 'Done', type: 'success' });
    },
  }, overrides || {});
  item._runs = runs;
  return item;
}

function mergedOf(asks, machines) {
  return {
    at: 1_700_000_000_000,
    machines: machines || [],
    asks: asks || [],
  };
}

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

test('registerExternalAsks replaces one source at a time and mergeOwnerAskExternal never mutates', () => {
  assert.strictEqual(inbox.registerExternalAsks('', [externalItem()]), false, 'a nameless source is refused');
  assert.strictEqual(inbox.registerExternalAsks('demo', [externalItem()]), true);
  assert.strictEqual(inbox.registerExternalAsks('other', [externalItem({ id: 'ask-2', machine: 'box-gamma' })]), true);

  const base = mergedOf();
  const merged = inbox.mergeOwnerAskExternal(base, [externalItem(), externalItem({ id: '' })]);
  assert.strictEqual(base.asks.length, 0, 'the held payload is untouched');
  assert.strictEqual(merged.asks.length, 1, 'an item that names no id is dropped');
  assert.strictEqual(merged.asks[0].external, true, 'the seam marks what it appended');
  assert.strictEqual(merged.asks[0].title, 'Something wants you on box-beta', "the item's text is the row's title");

  // No extras: the payload itself, unchanged, so the pill renders exactly as it did.
  assert.strictEqual(inbox.mergeOwnerAskExternal(base, []), base);
  assert.strictEqual(inbox.mergeOwnerAskExternal(base, null), base);
});

test('an external ask renders its own buttons, is named by its own machine, and counts in the pill', () => {
  const merged = inbox.mergeOwnerAskExternal(mergedOf(), [externalItem()]);
  const html = inbox.renderOwnerAskInbox(merged, { now: 1_700_000_000_000 });
  assert.match(html, /data-owner-ask-item="instance-box-0002\/ask-9"/);
  assert.match(html, /<span class="owner-ask-kind owner-ask-kind-demo">Demo ask<\/span>/, 'the item labels itself');
  assert.match(html, /<span class="owner-ask-machine-name">box-beta<\/span>/, 'named by its own machineName');
  assert.match(html, /data-owner-ask-decision="yes"[^>]*>Yes<\/button>/);
  assert.match(html, /data-owner-ask-decision="no"[^>]*>No<\/button>/);
  assert.doesNotMatch(html, /data-owner-ask-open=/, 'nothing here travels to a session');
  assert.match(inbox.renderOwnerAskPill(inbox.ownerAskTotals(merged), {}), />1 ask<\/button>$/);
});

test('the mounted inbox runs an external item\'s own action, hides it when settled, and stays quiet about news', async () => {
  const panel = fakeEl('div');
  const root = fakeEl('span');
  const notified = [];
  const notes = [];
  const item = externalItem();

  inbox.registerExternalAsks('demo', [item]);
  try {
    const mount = inbox.mountOwnerAskInbox({
      root: root,
      panel: panel,
      getMerged: () => inbox.mergeOwnerAskExternal(mergedOf(), [item]),
      fetchImpl: () => Promise.resolve({ ok: true, status: 200, json: async () => ({ asks: [] }) }),
      notify: (ask, message, options) => notified.push({ id: ask && ask.id, message, kind: options && options.kind }),
      notifyOutcome: (ask, outcome, options) => notes.push({ id: ask && ask.id, message: outcome.text, type: outcome.type, kind: options && options.kind }),
      now: () => 1_700_000_000_000,
    });
    mount.sync();
    assert.match(panel.innerHTML, /data-owner-ask-decision="yes"[^>]*>Yes<\/button>/);
    // The source announces its own item (the phone-access surface toasts it), so no extra notice fires.
    assert.deepStrictEqual(notified, [], 'no extra notification for an external item');

    panel.fire('click', {
      target: {
        closest: (selector) => (selector === '[data-owner-ask-decision]' ? {
          disabled: false,
          getAttribute: (name) => ({
            'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'ask-9', 'data-owner-ask-decision': 'yes',
          }[name] === undefined ? null : {
            'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'ask-9', 'data-owner-ask-decision': 'yes',
          }[name]),
        } : null),
      },
      preventDefault() {},
    });
    await flush();
    assert.deepStrictEqual(item._runs, [{ id: 'ask-9', key: 'yes' }], 'the item decides itself');
    assert.deepStrictEqual(notes, [{ id: 'ask-9', message: 'Done', type: 'success', kind: 'decision' }]);
    assert.strictEqual(panel.innerHTML.includes('data-owner-ask-item='), false, 'the item is hidden locally');
  } finally {
    inbox.registerExternalAsks('demo', []);
  }
});

// ── ───────────────────
// The toast is gated on the plan's `attention.raise`; the passive card and inbox item are NOT. Presence
// reorders and gates only the ALERT — it never hides the request (owner rule of 2026-11-18).
test('attention.raise:false gives no toast, but the card and the inbox item still render', async () => {
  const b = boot({ plan: planWith({ attention: { raise: false, reason: 'active_elsewhere' } }) });
  await b.client.context.phoneAccessPoll();
  await flush();
  b.ownerAsks.sync();

  assert.strictEqual(b.toastCalls.length, 0, 'the hub the owner is NOT on raises no toast');
  const card = b.section.children[0];
  assert.ok(card, 'the Access card is still mounted');
  assert.match(card.innerHTML, /data-phone-access-request="req-1"/, 'the card still lists the pending request');
  const panel = inboxPanel(b.client);
  assert.ok(panel, 'the need-you inbox is mounted');
  assert.ok(itemHtml(panel, PAIRING_KEY), 'the inbox item still renders — presence never hides the request');
});

test('a request suppressed at raise:false toasts ONCE when a later plan says raise:true', async () => {
  const plans = [
    planWith({ attention: { raise: false, reason: 'active_elsewhere' } }),
    planWith({ attention: { raise: true, reason: 'active_here' } }),
    planWith({ attention: { raise: true, reason: 'active_here' } }),
  ];
  const b = boot({ plan: () => plans.shift() });

  await b.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(b.toastCalls.length, 0, 'quiet while the owner is elsewhere');

  // The owner becomes active on THIS hub while the request is still pending: it toasts now, once.
  await b.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(b.toastCalls.length, 1, 'the later raise:true raises it');
  assert.match(b.toastCalls[0].message, /code 482 913/, 'the same request');

  await b.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(b.toastCalls.length, 1, 'and never twice');
});

test('a plan with no attention field (an older hub) toasts exactly as before', async () => {
  const b = boot({ plan: planWith() }); // planWith() carries no `attention`
  await b.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(b.toastCalls.length, 1, 'an absent attention field keeps today’s toast');
});
