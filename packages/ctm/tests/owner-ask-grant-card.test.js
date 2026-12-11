'use strict';

// @test-inputs: ../public/js/core/owner-ask-grant-card.js ../public/js/core/grant-card.js ../public/js/core/grant-failure-text.js ../public/js/core/grant-card-hub-asks.js ../public/js/core/owner-asks-cards.js

// The owner-ask grant slot mount.
// The one dismissible refused line.
//
// Tier: unit. No port, no process, no browser — the DOM is a small hand-written double (the same style
// as tests/grant-card-groups.test.js) and the network is a stub fetch that records every call.
//
// What this proves, one acceptance criterion at a time:
//   The mounted slot draws the REAL card — Approve/Deny and the git_push target's sha + ref.
//   An Approve click issues exactly the card GET then the decision send, both naming session=<EM>.
//   The module never names the owner-ask decide route and issues no send of its own (source scan).
//   Five mounts of the same EM inside the window share ONE pending read.
//   A grant decided elsewhere (200, not listed) empties its slot.
//   A refused desktop read draws the ONE line (no pairing link) after claiming the local proof
//         once; a proven browser draws the real card instead.
//   Dismiss persists; a reload stays hidden; a new grant id brings the line back; a throwing store
//         falls back to memory; the store is capped at 50.
//   The line is never role="alert", never a toast, never a page bar — exactly one listener.
//   A refused phone read draws the phone text, with no pairing link.
//   A mounted slot survives the popover/phone repaint as the SAME node (and an in-flight Approve
//          still lands its decision line in the live DOM).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
const outcome = require('../public/js/core/owner-asks-outcome.js');

const SOURCE_PATH = path.join(__dirname, '..', 'public', 'js', 'core', 'owner-ask-grant-card.js');
const SOURCE = fs.readFileSync(SOURCE_PATH, 'utf8');

// public/js/core/grant-card.js is a browser-classic served program (docs/contributing/split-files.md):
// the served URL is its only executable form, so a node consumer runs the CAPTURED bytes in a vm realm
// whose `module` receives the file's own `module.exports` and whose `require` resolves its siblings.
// owner-ask-grant-card.js is a dual browser/node file that resolves the three names it borrows from
// grant-card.js GLOBAL-FIRST (the page's <script> order) and only then falls back to `require`, so the
// loader publishes them on `globalThis` the way the page does before requiring the mount module.
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');

let mount;
test.before(async () => {
  const realm = { module: { exports: {} }, console };
  realm.require = Module.createRequire(CARD_FILE);
  runFrontendProgram(await captureFrontendProgram('js/core/grant-failure-text.js'), realm);
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card-hub-asks.js'), realm);
  runFrontendProgram(await captureFrontendProgram('js/core/grant-card.js'), realm);
  const cardModule = realm.module.exports;
  globalThis.renderGrantCards = cardModule.renderGrantCards;
  globalThis.bindGrantCards = cardModule.bindGrantCards;
  globalThis.grantCardsUrlFor = cardModule.grantCardsUrlFor;
  mount = require('../public/js/core/owner-ask-grant-card.js');
});
test.after(() => {
  delete globalThis.renderGrantCards;
  delete globalThis.bindGrantCards;
  delete globalThis.grantCardsUrlFor;
});

const EM = 'sess-em-0001';
const GID = 'g_abc123';
const REMOTE = 'git@github.com:owner/repo.git';
const SHA = 'a'.repeat(40);
const REF = 'refs/heads/main';

// A decided card schedules its removal through `setTimeoutImpl`; this no-op seam keeps a real ref'd
// timer from outliving the test (the whole reason grant-card-groups.test.js passes one too).
const noDismissTimer = () => {};

/** The pending row the fetch answers with — a git_push grant whose target carries the sha and ref. */
function pendingRow(overrides = {}) {
  return Object.assign({
    id: GID,
    action: 'git_push',
    grantee_session_id: 'sess-tl',
    lane_slug: 'lane-7',
    quote: 'push the fix to main',
    target: { remote_url: REMOTE, ref: REF, sha: SHA },
    created_at: '2026-12-05T01:00:00.000Z',
    expires_at: '2026-12-05T02:00:00.000Z',
  }, overrides);
}

// --- a minimal DOM double (attributes, children, listeners, closest/matches/querySelectorAll) -----

function matches(node, selector) {
  for (const part of String(selector).split(',').map((s) => s.trim()).filter(Boolean)) {
    const attrs = part.match(/\[([^\]]+)\]/g) || [];
    let ok = true;
    for (const raw of attrs) {
      const body = raw.slice(1, -1);
      const eq = body.indexOf('=');
      if (eq < 0) {
        if (node.getAttribute(body) === null) { ok = false; break; }
        continue;
      }
      const name = body.slice(0, eq);
      const want = body.slice(eq + 1).replace(/^["']|["']$/g, '');
      if (String(node.getAttribute(name)) !== want) { ok = false; break; }
    }
    if (!ok) continue;
    const tag = part.replace(/\[[^\]]*\]/g, '').trim();
    if (!tag || tag === '*' || node.tagName === tag.toUpperCase()) return true;
  }
  return false;
}

function descendants(node, out = []) {
  for (const child of node.children) { out.push(child); descendants(child, out); }
  return out;
}

function el(tag, attributes = {}, children = []) {
  const node = {
    tagName: String(tag).toUpperCase(),
    attributes: { ...attributes },
    children: [],
    parentNode: null,
    disabled: false,
    hidden: false,
    textContent: '',
    innerHTML: '',
    listeners: [],
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const at = this.children.indexOf(child); if (at >= 0) this.children.splice(at, 1); child.parentNode = null; return child; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    // The real DOM's `replaceWith`: the next node is MOVED (detached from its old parent first) — the
    // exact behaviour the restore relies on to carry a mounted card across a repaint.
    replaceWith(next) {
      if (!next) return;
      if (next.parentNode && typeof next.parentNode.removeChild === 'function') next.parentNode.removeChild(next);
      const parent = this.parentNode;
      if (!parent) return;
      const at = parent.children.indexOf(this);
      if (at < 0) return;
      parent.children[at] = next;
      next.parentNode = parent;
      this.parentNode = null;
    },
    matches(selector) { return matches(this, selector); },
    querySelectorAll(selector) { return descendants(this).filter((n) => matches(n, selector)); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    closest(selector) { let at = this; while (at) { if (matches(at, selector)) return at; at = at.parentNode; } return null; },
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    dispatch(type, event) { for (const listener of this.listeners) if (listener.type === type) listener.fn(event); },
    click(target) { this.dispatch('click', { target, preventDefault() {} }); },
  };
  for (const child of children) node.appendChild(child);
  return node;
}

/** The slot `ownerAskItemHtml` emits for a grant item, as a real node the mount can write into. */
function slotNode(session = EM, grantId = GID) {
  return el('div', { 'data-owner-ask-grant-slot': '', 'data-session': session, 'data-grant-id': grantId });
}

function flush(times = 16) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  return chain;
}

/** A fetch stub: records every (url, options) and answers from `routes`. */
function scriptedFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: url, options: options || {} });
    const route = routes.find((r) => url.indexOf(r.match) >= 0);
    if (!route) throw new Error('no route for ' + url);
    if (route.throw) throw route.throw;
    return { ok: route.status >= 200 && route.status < 300, status: route.status, json: async () => route.body };
  };
  fetchImpl.calls = calls;
  fetchImpl.pending = () => calls.filter((c) => c.url.indexOf('/pending?') >= 0);
  return fetchImpl;
}

/** The routes a happy mount+decide needs: the pending list, the card nonce, and the decision. */
function happyRoutes(rows = [pendingRow()]) {
  return [
    { match: '/pending?', status: 200, body: { ok: true, grants: rows } },
    { match: '/card?', status: 200, body: { nonce: 'n-1' } },
    { match: '/approve?', status: 200, body: { ok: true } },
    { match: '/deny?', status: 200, body: { ok: true } },
  ];
}

/** A Map-backed storage double — the localStorage surface `renderRefusedLine` uses. */
function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { data.set(key, String(value)); },
  };
}

/** The Dismiss button node a click in the double needs: `closest` only has to reach itself. */
function dismissButton(key) {
  return el('button', { 'data-owner-ask-refused-dismiss': key });
}

test.beforeEach(() => {
  mount._oagcResetReads();
  outcome._resetOwnerAskDecideDismissed(); // the shared Dismiss memory is module state — start each test cold
});

// --- : the real card, and the card GET → decision send ---------------------------------

test('a 200 with the grant listed draws the real card into the slot (Approve, Deny, sha, ref)', async () => {
  const fetchImpl = scriptedFetch(happyRoutes());
  const slot = slotNode();
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { surface: 'popover', fetchImpl: fetchImpl });

  assert.equal(result.state, 'card');
  assert.equal(result.surface, 'popover');
  assert.match(slot.innerHTML, /data-grant-card/, 'the real card markup is in the slot');
  assert.match(slot.innerHTML, /data-grant-id="g_abc123"/);
  assert.match(slot.innerHTML, /data-grant-decision="approve">Approve</);
  assert.match(slot.innerHTML, /data-grant-decision="deny">Deny</);
  assert.match(slot.innerHTML, new RegExp('a{12}'), 'the target sha (first 12) is shown');
  assert.match(slot.innerHTML, new RegExp(REF.replace(/[/]/g, '\\/')), 'the target ref is shown');
  assert.equal(fetchImpl.pending().length, 1, 'exactly one pending read');
  assert.match(fetchImpl.calls[0].url, /\/api\/programs\/grants\/pending\?session=sess-em-0001$/, 'the read names the EM session');
  assert.equal(slot.listeners.length, 1, 'the shared click handler was bound');
  assert.equal(slot.getAttribute('data-owner-ask-grant-mounted'), null, 'a direct mount does not stamp the in-root marker');
});

test('an Approve click issues the card GET then the decision send, both naming session=<EM>', async () => {
  const fetchImpl = scriptedFetch(happyRoutes());
  const slot = slotNode();
  const decided = [];
  await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, {
    surface: 'phone', fetchImpl: fetchImpl, setTimeoutImpl: noDismissTimer, onDecided: (id) => decided.push(id),
  });

  // The click path bindGrantCards installed reads the card node off the event target's ancestry.
  const card = el('div', { 'data-grant-card': '', 'data-grant-id': GID, 'data-grant-session': EM, 'data-grant-lane': 'lane-7' });
  const approve = el('button', { 'data-grant-decision': 'approve' });
  card.appendChild(approve);
  card.appendChild(el('div', { 'data-grant-status': '' }));
  slot.click(approve);
  await flush();

  const urls = fetchImpl.calls.map((c) => c.url);
  const cardIdx = urls.findIndex((u) => u.indexOf('/card?') >= 0);
  const approveIdx = urls.findIndex((u) => u.indexOf('/approve?') >= 0);
  assert.ok(cardIdx >= 0 && approveIdx >= 0, 'both the card read and the decision send happened');
  assert.ok(cardIdx < approveIdx, 'the nonce read comes first');
  assert.match(urls[cardIdx], /^\/api\/programs\/grants\/g_abc123\/card\?session=sess-em-0001$/);
  assert.match(urls[approveIdx], /^\/api\/programs\/grants\/g_abc123\/approve\?session=sess-em-0001$/);
  assert.equal(fetchImpl.calls[approveIdx].options.method, 'POST');
  assert.deepEqual(JSON.parse(fetchImpl.calls[approveIdx].options.body), { nonce: 'n-1' }, 'the minted nonce rides the decision');
  assert.deepEqual(decided, [GID], 'the caller is told which grant was decided');
});

test('the mount refuses an ask with no session or no grant id, and draws nothing', async () => {
  const fetchImpl = scriptedFetch(happyRoutes());
  const empty = slotNode();
  assert.equal((await mount.mountOwnerAskGrantCard(empty, { ref: { grantId: GID } }, { fetchImpl: fetchImpl })).state, 'error');
  assert.equal(empty.innerHTML, '');
  assert.equal((await mount.mountOwnerAskGrantCard(empty, { sessionId: EM, ref: {} }, { fetchImpl: fetchImpl })).state, 'error');
  assert.equal(fetchImpl.calls.length, 0, 'nothing was read for an unusable ask');
});

// --- the shared, throttled read --------------------------------------------------------------

test('five mounts of the same EM within the window share ONE pending read', async () => {
  let clock = 1_000_000;
  const fetchImpl = scriptedFetch(happyRoutes());
  const opts = { surface: 'popover', fetchImpl: fetchImpl, now: () => clock };
  const slots = Array.from({ length: 5 }, () => slotNode());
  const results = await Promise.all(slots.map((slot) => mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, opts)));
  assert.equal(fetchImpl.pending().length, 1, 'five mounts, one read');
  assert.deepEqual(results.map((r) => r.state), ['card', 'card', 'card', 'card', 'card']);
  for (const slot of slots) assert.match(slot.innerHTML, /data-grant-card/, 'every mount still draws the cached row');

  // Past the window, the next mount reads again.
  clock += 10_000;
  await mount.mountOwnerAskGrantCard(slotNode(), { sessionId: EM, ref: { grantId: GID } }, opts);
  assert.equal(fetchImpl.pending().length, 2, 'a mount past the window reads again');
});

// --- the grant is gone ----------------------------------------------------------------------

test('a 200 that no longer lists the grant empties its slot and reports gone', async () => {
  const fetchImpl = scriptedFetch(happyRoutes([]));
  const slot = slotNode();
  slot.innerHTML = '<div class="stale">stale</div>';
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { fetchImpl: fetchImpl });
  assert.equal(result.state, 'gone');
  assert.equal(slot.innerHTML, '', 'the slot is emptied');
  assert.equal(slot.listeners.length, 0, 'nothing was bound');
});

// --- refused (401/403): empty slot, single hook -------------------------------------------------

for (const status of [401, 403]) {
  test(`refused ${status}the state carries status+code, onRefused fires, and the phone line is drawn`, async () => {
    const fetchImpl = scriptedFetch([
      { match: '/pending?', status: status, body: { ok: false, code: 'owner_session_required' } },
    ]);
    const slot = slotNode();
    slot.innerHTML = '<div class="stale">stale</div>';
    const refused = [];
    const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, {
      surface: 'phone', fetchImpl: fetchImpl, onRefused: (info) => refused.push(info),
    });
    assert.equal(result.state, 'refused');
    assert.equal(result.status, status);
    assert.equal(result.code, 'owner_session_required');
    assert.equal(result.surface, 'phone');
    assert.match(slot.innerHTML, /data-owner-ask-refused-line/, 'the stale content is replaced by the one line');
    assert.equal(slot.innerHTML.includes("This phone can't approve grants. Sign in again from Settings."), true);
    assert.equal(slot.innerHTML.includes('pair-browser'), false, 'the phone copy has no pairing link');
    assert.equal(slot.listeners.length, 1, 'the one delegated Dismiss listener — no card handler');
    assert.deepEqual(refused, [{ status: status, code: 'owner_session_required' }]);
  });
}

test('refused: a throwing onRefused hook must not break the mount', async () => {
  const fetchImpl = scriptedFetch([{ match: '/pending?', status: 403, body: { ok: false } }]);
  const slot = slotNode();
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, {
    fetchImpl: fetchImpl, onRefused: () => { throw new Error('boom'); },
  });
  assert.equal(result.state, 'refused');
  assert.match(slot.innerHTML, /data-owner-ask-refused-line/);
});

// --- error: thrown fetch and any other non-200 -------------------------------------------------------

test('error: a thrown fetch is a state, not an exception, and draws the generic line', async () => {
  const fetchImpl = scriptedFetch([{ match: '/pending?', throw: new Error('offline') }]);
  const slot = slotNode();
  slot.innerHTML = '<div class="stale">stale</div>';
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { fetchImpl: fetchImpl });
  assert.equal(result.state, 'error');
  assert.equal(slot.innerHTML.includes("Couldn't load this approval (HTTP 0 network_error). Go to session to retry."), true);
});

test('error: any other non-200 (503 grants disabled / 500) reports the status and draws the generic line', async () => {
  const fetchImpl = scriptedFetch([{ match: '/pending?', status: 503, body: { ok: false, code: 'store_unavailable' } }]);
  const slot = slotNode();
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { fetchImpl: fetchImpl });
  assert.equal(result.state, 'error');
  assert.equal(result.status, 503);
  assert.equal(slot.innerHTML.includes("Couldn't load this approval (HTTP 503 store_unavailable). Go to session to retry."), true);
  assert.equal(slot.innerHTML.includes('pair-browser'), false);
});

// --- the refused line ---------------------------------------------------------------------------

test('a refused DESKTOP read draws the ONE line (no link) and one Dismiss', async () => {
  const fetchImpl = scriptedFetch([{ match: '/pending?', status: 403, body: { ok: false, code: 'owner_session_required' } }]);
  const slot = slotNode();
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { surface: 'popover', fetchImpl: fetchImpl });
  assert.equal(result.state, 'refused');
  assert.equal((slot.innerHTML.match(/data-owner-ask-refused-line/g) || []).length, 1, 'exactly one line');
  assert.equal(slot.innerHTML.includes('Approve this on your phone or type your go in the session.'), true, 'the one neutral line');
  assert.doesNotMatch(slot.innerHTML, /pair-browser\.html/, 'no pairing link');
  assert.doesNotMatch(slot.innerHTML, /owner-ask-refused-link/, 'no link element at all');
  assert.match(slot.innerHTML, />Dismiss<\/button>/);
  assert.equal(slot.getAttribute('data-owner-ask-grant-state'), 'refused');
});

test('a refused DESKTOP read claims the local proof ONCE and re-reads — a proven browser draws the card', async () => {
  let pending = 0;
  const fetchImpl = async (url) => {
    if (url.indexOf('/pending?') >= 0) {
      pending += 1;
      return pending === 1
        ? { ok: false, status: 403, json: async () => ({ ok: false, code: 'owner_session_required' }) }
        : { ok: true, status: 200, json: async () => ({ ok: true, grants: [pendingRow()] }) };
    }
    if (url.indexOf('/card?') >= 0) return { ok: true, status: 200, json: async () => ({ nonce: 'n-1' }) };
    throw new Error('no route for ' + url);
  };
  let claims = 0;
  const slot = slotNode();
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, {
    surface: 'popover', fetchImpl: fetchImpl,
    claimLocalBrowser: () => { claims += 1; return Promise.resolve({ ok: true, status: 200, claimed: true }); },
  });
  assert.equal(claims, 1, 'the local proof was claimed exactly once');
  assert.equal(pending, 2, 'the pending list was re-read after the claim');
  assert.equal(result.state, 'card');
  assert.match(slot.innerHTML, /data-grant-card/, 'the real card is drawn, not the refusal line');
});

test('a refused PHONE read draws the phone text, with no pairing link', async () => {
  for (const status of [401, 403]) {
    const fetchImpl = scriptedFetch([{ match: '/pending?', status: status, body: { ok: false, code: 'owner_session_required' } }]);
    const slot = slotNode();
    await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { surface: 'phone', fetchImpl: fetchImpl });
    assert.equal(slot.innerHTML.includes("This phone can't approve grants. Sign in again from Settings."), true);
    assert.equal(slot.innerHTML.includes('pair-browser'), false);
  }
});

test('Dismiss hides the line; a reload keeps it hidden; a new grant id brings it back', () => {
  const storage = memoryStorage();
  const key = mount.refusedLineKey('popover', EM, [GID]);
  assert.equal(key, 'popover|' + EM + '|' + GID, 'the key names surface, EM and ids');

  const slot = slotNode();
  assert.equal(mount.renderRefusedLine(slot, { surface: 'popover', status: 403, code: 'owner_session_required', dismissKey: key, storage: storage }), true);
  assert.match(slot.innerHTML, /data-owner-ask-refused-line/);
  slot.click(dismissButton(key));
  assert.equal(slot.innerHTML, '', 'Dismiss removes the line');
  assert.equal(JSON.parse(storage.getItem('ctm.grantRefusedLine.dismissed')).includes(key), true, 'the key is persisted');

  const reload = slotNode();
  assert.equal(mount.renderRefusedLine(reload, { surface: 'popover', status: 403, code: 'owner_session_required', dismissKey: key, storage: storage }), false);
  assert.equal(reload.innerHTML, '', 'a reload with the same key draws nothing');

  const newerKey = mount.refusedLineKey('popover', EM, ['g_new']);
  assert.notEqual(newerKey, key, 'a new pending grant id changes the key');
  assert.equal(mount.renderRefusedLine(slotNode(), { surface: 'popover', status: 403, dismissKey: newerKey, storage: storage }), true);
});

test('the ids are sorted, so the key never depends on the payload order', () => {
  assert.equal(mount.refusedLineKey('strip', 's1', ['b', 'a']), 'strip|s1|a,b');
  assert.equal(mount.refusedLineKey('strip', 's1', ['a', 'b']), 'strip|s1|a,b');
});

test('a throwing storage falls back to the in-memory list, and never throws the mount', () => {
  const boom = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  const key = 'phone|' + EM + '|' + GID;
  const slot = slotNode();
  assert.equal(mount.renderRefusedLine(slot, { surface: 'phone', status: 401, dismissKey: key, storage: boom }), true);
  slot.click(dismissButton(key));
  assert.equal(slot.innerHTML, '');
  const again = slotNode();
  assert.equal(mount.renderRefusedLine(again, { surface: 'phone', status: 401, dismissKey: key, storage: boom }), false, 'memory hid it');
  assert.equal(again.innerHTML, '');
});

test('the store is capped at 50 keys, newest kept', () => {
  const storage = memoryStorage();
  for (let i = 0; i < 60; i += 1) {
    const slot = slotNode();
    mount.renderRefusedLine(slot, { surface: 'strip', status: 403, dismissKey: 'k' + i, storage: storage });
    slot.click(dismissButton('k' + i));
  }
  const kept = JSON.parse(storage.getItem('ctm.grantRefusedLine.dismissed'));
  assert.equal(kept.length, 50);
  assert.equal(kept.includes('k59'), true, 'the newest key is kept');
  assert.equal(kept.includes('k0'), false, 'the oldest keys are dropped');
});

test('the line is never role="alert", a toast or a page bar — and binds exactly one listener', () => {
  const slot = slotNode();
  mount.renderRefusedLine(slot, { surface: 'popover', status: 403, dismissKey: 'k', storage: memoryStorage() });
  const html = slot.innerHTML;
  assert.equal(html.includes('role="alert"'), false);
  assert.equal(/alert/i.test(html), false);
  assert.equal(/toast/i.test(html), false);
  assert.equal(html.includes('grant-card-error'), false, 'no page bar / error banner');
  assert.equal(slot.listeners.length, 1, 'exactly one delegated listener');
  // A second render on the same node never stacks a second listener.
  mount.renderRefusedLine(slot, { surface: 'popover', status: 403, dismissKey: 'k2', storage: memoryStorage() });
  assert.equal(slot.listeners.length, 1);
});

// --- A mounted slot survives the 3 s repaint ---------------------------------------------------

test('a mounted card keeps the SAME slot node across a repaint, with no extra read and no empty frame', async () => {
  const cards = require('../public/js/core/owner-asks-cards.js');
  const fetchImpl = scriptedFetch(happyRoutes());
  const opts = { surface: 'popover', fetchImpl: fetchImpl };
  const paint = () => el('div', {}, [el('div', { 'data-owner-ask-item': 'm/grant:g1' }, [slotNode(EM, GID)])]);

  const first = paint();
  await mount.mountOwnerAskGrantCardsIn(first, opts);
  const mountedSlot = first.querySelector('[data-owner-ask-grant-slot]');
  assert.equal(mountedSlot.getAttribute('data-owner-ask-grant-mounted'), '1');
  assert.match(mountedSlot.innerHTML, /data-grant-card/);
  assert.equal(fetchImpl.pending().length, 1);

  const kept = cards.ownerAskUiState(first);
  assert.equal(kept.grantSlots.length, 1, 'the mounted slot NODE was collected');
  assert.equal(kept.grantSlots[0][0], EM + '|' + GID);

  const second = paint();
  const freshSlot = second.querySelector('[data-owner-ask-grant-slot]');
  cards.ownerAskRestoreUiState(second, kept);
  assert.equal(second.querySelector('[data-owner-ask-grant-slot]'), mountedSlot, 'the SAME node is back in the live tree');
  assert.equal(freshSlot.parentNode, null, 'the fresh empty slot was replaced, never left in the tree');
  assert.match(second.querySelector('[data-owner-ask-grant-slot]').innerHTML, /data-grant-card/, 'the card markup survived');

  // The mount AFTER the restore skips the restored (stamped) slot: no second read, no empty frame.
  await mount.mountOwnerAskGrantCardsIn(second, opts);
  assert.equal(fetchImpl.pending().length, 1, 'no extra read after the restore');
  assert.equal(
    second.querySelector('[data-owner-ask-grant-slot]').innerHTML, mountedSlot.innerHTML,
    'the card is never blanked by the repaint',
  );
});

test('an Approve in flight across a repaint still ends with its decision line in the live DOM', async () => {
  const cards = require('../public/js/core/owner-asks-cards.js');
  const routes = happyRoutes();
  const calls = [];
  let releaseCard;
  const gate = new Promise((resolve) => { releaseCard = resolve; });
  const fetchImpl = async (url, options) => {
    calls.push({ url: url, options: options || {} });
    if (url.indexOf('/card?') >= 0) await gate; // the nonce read hangs until the test releases it
    const route = routes.find((r) => url.indexOf(r.match) >= 0);
    if (!route) throw new Error('no route for ' + url);
    return { ok: true, status: route.status, json: async () => route.body };
  };
  const opts = { surface: 'popover', fetchImpl: fetchImpl, setTimeoutImpl: noDismissTimer };
  const paint = () => el('div', {}, [el('div', { 'data-owner-ask-item': 'm/grant:g1' }, [slotNode(EM, GID)])]);

  const first = paint();
  await mount.mountOwnerAskGrantCardsIn(first, opts);
  const slot = first.querySelector('[data-owner-ask-grant-slot]');
  // A REAL card node with a live Approve: the double keeps innerHTML as a string, so a clickable row is
  // built by hand — exactly the shape `bindGrantCards`' delegated handler walks up to.
  const card = el('div', { 'data-grant-card': '', 'data-grant-id': GID, 'data-grant-session': EM, 'data-grant-lane': 'lane-7' });
  const approve = el('button', { 'data-grant-decision': 'approve' });
  card.appendChild(approve);
  card.appendChild(el('div', { 'data-grant-status': '' }));
  slot.appendChild(card);

  slot.click(approve);
  await flush(4);
  assert.equal(card.querySelector('[data-grant-status]').textContent, 'Working…', 'the card shows work in flight');

  // The 3 s tick lands mid-flight: capture, rewrite, restore.
  const kept = cards.ownerAskUiState(first);
  const second = paint();
  cards.ownerAskRestoreUiState(second, kept);
  const liveSlot = second.querySelector('[data-owner-ask-grant-slot]');
  assert.equal(liveSlot, slot, 'the SAME slot node (with its listener) carries the in-flight click');

  releaseCard();
  await flush();
  assert.equal(liveSlot.querySelector('[data-grant-status]').textContent, 'Approved — sent to lane-7', 'the line landed in the live DOM');
  assert.equal(calls.some((c) => c.url.indexOf('/approve?') >= 0), true, 'the decision send went out');
});


test('error: a 200 with a non-JSON body has no rows, so the grant reads as gone, not a crash', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } });
  const slot = slotNode();
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { fetchImpl: fetchImpl });
  assert.equal(result.state, 'gone');
  assert.equal(slot.innerHTML, '');
});

// --- the in-root mount: finds slots, skips already-mounted ones --------------------------------------

test('mountOwnerAskGrantCardsIn: mounts each un-mounted slot once and reads per EM', async () => {
  const fetchImpl = scriptedFetch(happyRoutes());
  const root = el('div', {}, [
    slotNode(EM, GID),
    slotNode(EM, GID),
    slotNode('sess-other', 'g_other'),
  ]);
  // The second EM has no row of its own in this payload, so it reads once and reports gone.
  const results = await mount.mountOwnerAskGrantCardsIn(root, { surface: 'popover', fetchImpl: fetchImpl });
  assert.equal(results.length, 3);
  assert.equal(fetchImpl.pending().length, 2, "one read per EM session, shared across that EM's slots");
  const slots = root.querySelectorAll('[data-owner-ask-grant-slot]');
  assert.deepEqual(slots.map((s) => s.getAttribute('data-owner-ask-grant-mounted')), ['1', '1', '1']);
  assert.match(slots[0].innerHTML, /data-grant-card/);
  assert.equal(slots[2].getAttribute('data-owner-ask-grant-state'), null, 'the gone slot keeps no state marker');

  // A second call mounts nothing new.
  const again = await mount.mountOwnerAskGrantCardsIn(root, { surface: 'popover', fetchImpl: fetchImpl });
  assert.deepEqual(again, []);
  assert.equal(fetchImpl.pending().length, 2, 'no extra read on a re-mount');
});

test('mountOwnerAskGrantCardsIn: a non-element root is a no-op, never a throw', async () => {
  assert.deepEqual(await mount.mountOwnerAskGrantCardsIn(null, {}), []);
  assert.deepEqual(await mount.mountOwnerAskGrantCardsIn({}, {}), []);
  const throwing = { querySelectorAll() { throw new Error('detached'); } };
  assert.deepEqual(await mount.mountOwnerAskGrantCardsIn(throwing, {}), []);
});

// --- unlisted shapes the payload can actually take --------------------------------------------------

test('a row past its own pending window still mounts, but offers no Approve (the card decides that)', async () => {
  const row = pendingRow({ pending_until: '2000-01-01T00:00:00.000Z' });
  const fetchImpl = scriptedFetch(happyRoutes([row]));
  const slot = slotNode();
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, { fetchImpl: fetchImpl });
  assert.equal(result.state, 'card');
  assert.equal(slot.innerHTML.includes('data-grant-decision="approve"'), false, 'no Approve for an expired window');
  assert.match(slot.innerHTML, /data-grant-decision="deny"/, 'Deny stays');
});

test('the grant is matched by string, in whatever position it sits, and a numeric id matches too', async () => {
  const rows = [pendingRow({ id: 'other-1' }), pendingRow({ id: 4242 }), pendingRow({ id: GID })];
  const fetchImpl = scriptedFetch(happyRoutes(rows));
  const slot = slotNode(EM, '4242');
  const result = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: 4242 } }, { fetchImpl: fetchImpl });
  assert.equal(result.state, 'card');
  assert.match(slot.innerHTML, /data-grant-id="4242"/);
});

test('a non-grant ask emits no slot — only kind:grant gets one', () => {
  const cards = require('../public/js/core/owner-asks-cards.js');
  const esc = (value) => String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const question = cards.ownerAskItemHtml({ id: 'question:q1', kind: 'question', machine: 'm', sessionId: EM, ref: {}, actions: ['open'], title: 'q' }, 'live', esc, {}, {});
  assert.equal(question.includes('data-owner-ask-grant-slot'), false, 'a question item has no grant slot');
});

test('a hostile session/grant id is escaped in the emitted slot attributes', () => {
  const cards = require('../public/js/core/owner-asks-cards.js');
  const esc = (value) => String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const html = cards.ownerAskItemHtml({
    id: 'grant:g1', kind: 'grant', machine: 'm', sessionId: '"><img src=x onerror=alert(1)>',
    ref: { grantId: 'g"1' }, actions: ['open'], title: 'push',
  }, 'live', esc, {}, {});
  assert.match(html, /data-owner-ask-grant-slot/);
  assert.equal(html.includes('<img'), false, 'the session id can never break out of the attribute');
  assert.match(html, /data-session="&quot;&gt;&lt;img/, 'the value is HTML-escaped');
  assert.match(html, /data-grant-id="g&quot;1"/);
});

// --- a refused decision POST is never silent — the line replaces the clicked card ----------------

/** A card node with a live Approve and a status node, the shape `bindGrantCards`' handler walks up to. */
function clickableCard() {
  const card = el('div', { 'data-grant-card': '', 'data-grant-id': GID, 'data-grant-session': EM, 'data-grant-lane': 'lane-7' });
  const approve = el('button', { 'data-grant-decision': 'approve' });
  card.appendChild(approve);
  card.appendChild(el('div', { 'data-grant-status': '' }));
  return { card: card, approve: approve };
}

/** The refusal line the renderer emits (the double keeps innerHTML as a string, so the node is rebuilt). */
function decideRefusalLine(key) {
  const line = el('div', { 'data-owner-ask-refused-line': 'decide' });
  const dismiss = el('button', { 'data-grant-decide-dismiss': key, 'class': 'owner-ask-refused-dismiss' });
  line.appendChild(dismiss);
  return { line: line, dismiss: dismiss };
}

test('a refused decide POST draws the refusal line into the clicked card slot, and a repaint keeps it', async () => {
  const fetchImpl = scriptedFetch([
    { match: '/pending?', status: 200, body: { ok: true, grants: [pendingRow()] } },
    { match: '/card?', status: 200, body: { nonce: 'n-1' } },
    { match: '/approve?', status: 403, body: { ok: false, code: 'owner_session_required' } },
    { match: '/deny?', status: 403, body: { ok: false, code: 'owner_session_required' } },
  ]);
  const opts = { surface: 'popover', fetchImpl: fetchImpl, setTimeoutImpl: noDismissTimer };
  const slot = slotNode();
  await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, opts);
  assert.match(slot.innerHTML, /data-grant-card/, 'the card was drawn first');

  const built = clickableCard();
  slot.appendChild(built.card);
  slot.click(built.approve);
  await flush();

  const approveCall = fetchImpl.calls.find((c) => c.url.indexOf('/approve?') >= 0);
  assert.ok(approveCall, 'the decide POST was really sent');
  assert.equal(approveCall.options.method, 'POST');
  assert.match(slot.innerHTML, /data-owner-ask-refused-line/, 'the refused click is never a silent no-op');
  // The refused-decide line
  // is a SENTENCE — no pairing prompt, no link. It names the one neutral gate line, lower-cased.
  assert.equal(slot.innerHTML.includes('Not done: approve this on your phone or type your go in the session.'), true);
  assert.doesNotMatch(slot.innerHTML, /pair-browser/, 'the line names no pairing and carries no link');
  assert.match(slot.innerHTML, />Dismiss<\/button>/, 'the warning is dismissable');
  assert.equal(slot.getAttribute('data-owner-ask-grant-state'), 'decide_refused');

  // The popover's own 3 s repaint must not turn the refusal back into a card.
  const again = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, opts);
  assert.equal(again.state, 'decide_refused');
  assert.match(slot.innerHTML, /data-owner-ask-refused-line/, 'the refusal survives a repaint');
  assert.equal(fetchImpl.pending().length, 1, 'a painted refusal needs no second read');
});

test('Dismiss hides exactly this line, and a later refused click brings it back', async () => {
  const fetchImpl = scriptedFetch([
    { match: '/pending?', status: 200, body: { ok: true, grants: [pendingRow()] } },
    { match: '/card?', status: 200, body: { nonce: 'n-1' } },
    { match: '/approve?', status: 403, body: { ok: false, code: 'owner_session_required' } },
  ]);
  const opts = { surface: 'popover', fetchImpl: fetchImpl, setTimeoutImpl: noDismissTimer };
  const slot = slotNode();
  await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, opts);

  const key = EM + '|' + GID;
  const first = decideRefusalLine(key);
  slot.appendChild(first.line);
  slot.click(first.dismiss);
  assert.equal(first.line.parentNode, null, 'Dismiss removes THAT line');
  assert.equal(outcome.ownerAskDecideDismissed(key), true, 'the dismissal is remembered for this grant');

  // The next repaint draws the card again (the warning is dismissed, the grant is still pending)…
  const repaint = await mount.mountOwnerAskGrantCard(slot, { sessionId: EM, ref: { grantId: GID } }, opts);
  assert.equal(repaint.state, 'card');

  // …and a SECOND refused click is never silent: it re-shows the line.
  const built = clickableCard();
  slot.appendChild(built.card);
  slot.click(built.approve);
  await flush();
  assert.match(slot.innerHTML, /data-owner-ask-refused-line/, 'a fresh refused click re-shows the line');
  assert.equal(outcome.ownerAskDecideDismissed(key), false, 'the fresh refusal forgets the old dismissal');
});

// --- the module issues no send of its own -----------------------------------------------------

test('the module never names the owner-ask decide route and sends nothing itself', () => {
  assert.equal(SOURCE.includes('/api/owner-asks'), false, 'the owner-ask decide route is never named');
  assert.equal(/['"]POST['"]/.test(SOURCE), false, 'no send of its own — every decision goes through decideGrant');
  assert.equal(/\bmethod\s*:/.test(SOURCE), false, 'no request options of its own');
  assert.equal(SOURCE.includes('/api/programs/grants/'), false, 'every grant URL comes from grant-card.js');
  assert.equal(SOURCE.includes('bindGrantCards'), true, 'the shared click handler is the only decision path');
});

// --- the hub-ask queued line is read from the body flag, not a literal 202 ------------------------
//
// `POST /api/owner-asks/decide` answers a queued decision `202 {ok:true, queued:true, machine, id,
// expiresAt}` (lib/owner-asks-decide.js#queueAnswer), but the phone's adapter (grant-card/parts/03.js)
// reports a generic 200 for EVERY 2xx. The BODY FLAG is the test, never the status — the same rule
// grant-card-queue.js and public/m/owner-asks.js:1088-1091 already use — so a status-less 2xx whose body
// says queued must read "queued — delivered when … is reachable", and a 2xx whose body does not say
// queued must read "Allowed — sent to …". The module is loaded beside grant-card.js (its helpers resolve
// through `_ghaDep`), so require it directly and drive its exported decider.

const hubModule = require('../public/js/core/grant-card-hub-asks.js');

/** A hub-ask row as `_hubAskCardHtml` writes it, but with the double's real `remove()`. */
function hubAskRowDom() {
  const status = el('div', { class: 'grant-card-status', 'data-grant-status': '', role: 'status', 'aria-live': 'polite' });
  const allow = el('button', { type: 'button', class: 'grant-card-btn', 'data-hub-ask-decision': 'allow' });
  const deny = el('button', { type: 'button', class: 'grant-card-btn', 'data-hub-ask-decision': 'deny' });
  const row = el('div', {
    class: 'grant-card grant-hub-ask', 'data-grant-card': '', 'data-hub-ask': '', 'data-hub-ask-id': 'access:pend_1',
    'data-hub-ask-machine': 'box-a', 'data-hub-ask-name': 'box-a', 'data-hub-ask-session': EM,
  }, [allow, deny, status]);
  return { row, allow, deny, status };
}

const ASK = { servingMachine: 'box-a', askId: 'access:pend_1' };
const QUEUED_LINE = 'queued — delivered when box-a is reachable';
const ALLOWED_LINE = 'Allowed — sent to box-a';

test('decideHubAsk reads the queued flag off a status-less 2xx body (the phone adapter)', async () => {
  // The phone's adapter: `{ok:true, json}` and NO `status` at all — the shape `grant-card/parts/03.js`
  // builds for every 2xx. A literal `status === 202` test reads this as not-queued, which is the bug.
  const adapter = async () => ({ ok: true, json: async () => ({ ok: true, queued: true, machine: 'box-a', id: 'access:pend_1', expiresAt: 0 }) });
  const result = await hubModule.decideHubAsk(ASK, 'allow', adapter);
  assert.equal(result.ok, true);
  assert.equal(result.status, 0, 'a status-less adapter reports status 0');
  assert.equal(result.queued, true, 'the body flag is the test, not the status');

  const dom = hubAskRowDom();
  await hubModule._decideHubAsk(dom.row, 'allow', adapter, { setTimeoutImpl: noDismissTimer });
  assert.equal(dom.status.textContent, QUEUED_LINE, 'the phone shows the queued line, never "Allowed — sent to"');
  assert.equal(dom.row.querySelectorAll('[data-hub-ask-decision]').length, 0, 'a decided row keeps no control');
});

test('a real 202 with a queued body still reads queued (unchanged)', async () => {
  const fetchImpl = async () => ({ ok: true, status: 202, json: async () => ({ ok: true, queued: true, machine: 'box-a', id: 'access:pend_1', expiresAt: 1_700_000_000_000 }) });
  const result = await hubModule.decideHubAsk(ASK, 'allow', fetchImpl);
  assert.equal(result.status, 202);
  assert.equal(result.queued, true);

  const dom = hubAskRowDom();
  await hubModule._decideHubAsk(dom.row, 'allow', fetchImpl, { setTimeoutImpl: noDismissTimer });
  assert.equal(dom.status.textContent, QUEUED_LINE);
});

test('a 2xx whose body does not say queued reads "Allowed — sent to"', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const result = await hubModule.decideHubAsk(ASK, 'allow', fetchImpl);
  assert.equal(result.ok, true);
  assert.equal(result.queued, false, 'a body without the flag is not a queue answer');

  const dom = hubAskRowDom();
  await hubModule._decideHubAsk(dom.row, 'allow', fetchImpl, { setTimeoutImpl: noDismissTimer });
  assert.equal(dom.status.textContent, ALLOWED_LINE);

  const denied = hubAskRowDom();
  await hubModule._decideHubAsk(denied.row, 'deny', fetchImpl, { setTimeoutImpl: noDismissTimer });
  assert.equal(denied.status.textContent, 'Denied', 'a delivered deny reads "Denied"');
});

// The failure path of the body read this change added: a 2xx whose `json()` throws (or that carries no
// `json`) must be a plain success, never a throw and never a false "queued".
test('a 2xx whose json() throws is a plain success, not queued', async () => {
  const throwing = async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } });
  const result = await hubModule.decideHubAsk(ASK, 'allow', throwing);
  assert.equal(result.ok, true);
  assert.equal(result.queued, false, 'an unreadable body names no queue');

  const dom = hubAskRowDom();
  await hubModule._decideHubAsk(dom.row, 'allow', throwing, { setTimeoutImpl: noDismissTimer });
  assert.equal(dom.status.textContent, ALLOWED_LINE);

  const noJson = async () => ({ ok: true, status: 200 });
  const bare = await hubModule.decideHubAsk(ASK, 'allow', noJson);
  assert.equal(bare.ok, true);
  assert.equal(bare.queued, false, 'a 2xx with no json() at all is not queued either');
});

// A non-2xx can never be queued, whatever its body says — the hub's queue answer is a 2xx.
test('a non-2xx never reports queued, even if its body says so', async () => {
  const fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({ ok: false, queued: true, error: 'machine_unreachable' }) });
  const result = await hubModule.decideHubAsk(ASK, 'allow', fetchImpl);
  assert.equal(result.ok, false);
  assert.equal(result.queued, false, 'a refused decision is not queued');
  assert.equal(result.code, 'machine_unreachable', 'the server code is still surfaced');

  const dom = hubAskRowDom();
  await hubModule._decideHubAsk(dom.row, 'allow', fetchImpl, { setTimeoutImpl: noDismissTimer });
  assert.equal(dom.status.textContent, 'machine_unreachable');
  assert.equal(dom.row.querySelectorAll('[data-hub-ask-decision]').length, 2, 'a failed decide keeps both buttons live');
});
