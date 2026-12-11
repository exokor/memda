'use strict';

// @test-inputs: ../public/m/app.js ../public/m/machines.js ../public/m/index.html ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js ../public/js/machine-pool-hub-bridge.js ../public/js/machine-pool-shared.js ../public/js/machine-access-shared.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js

// The PHONE's
// own pending-ask wiring, end to end.
//
// The bug this pins: the phone card's Access section never showed "N waiting" and never opened for a
// pending ask, because the phone page never handed the ONE pending count (public/js/machines-view-model.js)
// the rows it already fetches — the count was built by the DESKTOP page out of `_machinesPageState.pending`
// (since deleted), and the phone's own state had no `pending` key at all.
//
// The surface under test is the SHIPPED one: public/m/index.html's script order into one vm realm
// (machine-pool-shared.js → machines-view-model.js → machine-access-shared.js → machine-hub-presenter.js
// → /m/machines.js), plus the phone access slice of public/m/app.js — the same slice
// tests/phone-machines.test.js runs — driven with the page's own injected seams (`api`, `$`, `document`,
// `phoneMachines`). Nothing here copies client code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const NOW = 1761000000000;

// public/m/index.html's order for the modules the Machines page renders from (fleet-settings-view.js is
// left out on purpose: it only adds the Fleet settings section, which this spec never asserts on).
const PHONE_FILES = ['js/machine-pool-hub-bridge.js', 'js/machine-pool-shared.js', 'js/machines-view-model.js', 'js/machines-card-html.js', 'js/machine-access-shared.js', 'js/machine-hub-presenter.js', 'm/machines.js'];

const SOURCE = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const APP_SOURCE = SOURCE('public/m/app.js');

const MEMBER = { instanceId: 'box-1', displayName: 'Box One', health: 'reachable', peerCredential: 'pool' };

/** One raw row of `GET /api/hub-bridge/grants` `.pending` (lib/hub-bridge-access.js:637-646). */
function pendingRow(machineId, extra) {
  return Object.assign({
    id: 'ask-1', machineId, machineName: 'Box One', callerSessionId: 'beef5678aa',
    tier: 'exec', op: 'exec', summary: 'npm test', at: NOW - 5000,
  }, extra || {});
}

// public/m/app.js is one big IIFE whose boot needs a whole page; the phone access block is sliced out
// and run against injected deps, exactly as tests/phone-machines.test.js does (same markers).
function accessSlice() {
  const from = APP_SOURCE.indexOf('  function renderPhoneMachinesCard() {');
  const to = APP_SOURCE.indexOf('  // ── The picker — <select>', from);
  assert.ok(from >= 0 && to > from, 'the phone access slice markers must exist in public/m/app.js');
  return APP_SOURCE.slice(from, to);
}

/** The least a node needs to be for the shared card shell, render() and the trust-all mount. */
function makeNode(tag, attrs) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    className: '',
    dataset: {},
    attributes: {},
    style: {},
    children: [],
    parentNode: null,
    listeners: {},
    _html: '',
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; return child; },
    insertBefore(child, ref) { const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, child); else this.children.push(child); child.parentNode = this; return child; },
    addEventListener(type, fn) { (this.listeners[String(type)] = this.listeners[String(type)] || []).push(fn); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
  };
  Object.keys(attrs || {}).forEach((name) => { node.attributes[name] = String(attrs[name]); });
  Object.defineProperty(node, 'innerHTML', {
    configurable: true,
    get() { return this._html; },
    set(html) { this._html = String(html); this.children = []; },
  });
  return node;
}

/**
 * The phone page: the shipped phone realm + the shipped app.js access slice, wired to ONE surface the
 * test owns. `/api/hub-bridge/grants` answers `pendingRows`, which the test flips between loads.
 */
function boot(options) {
  const opts = options || {};
  const calls = [];
  let pendingRows = (opts.pending || []).slice();

  const container = makeNode('section', { id: 'more-content' });
  const card = makeNode('section', { id: 'phone-machines-card' });
  container.appendChild(card);
  container.querySelector = (selector) => (String(selector) === '#phone-machines-card' ? card : null);

  const byId = { 'more-content': container, 'phone-machines-card': card };
  const $ = (id) => byId[String(id)] || null;
  const esc = (value) => String(value == null ? '' : value);

  const api = (url, init) => {
    const pathname = String(url).split('?')[0];
    calls.push({ path: pathname, method: (init && init.method) || 'GET' });
    if (pathname === '/api/hub-bridge/trust') return Promise.resolve({ v: 1, default: 'ask', machines: {} });
    if (pathname === '/api/hub-bridge/grants') return Promise.resolve({ grants: [], pending: pendingRows.slice() });
    if (pathname === '/api/hub-bridge/audit') return Promise.resolve({ ok: true, entries: [] });
    return Promise.resolve({ ok: true });
  };

  const doc = {
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => byId[String(id)] || null,
    querySelector: () => null,
    addEventListener: () => {},
  };

  const realm = {
    console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite, URL,
  };
  vm.createContext(realm);
  for (const rel of PHONE_FILES) vm.runInContext(SOURCE('public/' + rel), realm, { filename: rel });
  assert.ok(realm.CtmPhoneMachines && typeof realm.CtmPhoneMachines.create === 'function',
    'public/m/machines.js must publish CtmPhoneMachines');

  const surface = realm.CtmPhoneMachines.create({
    esc, now: () => NOW, api, toast: () => {}, document: doc, $, confirm: () => true,
  });
  surface.state.machines = [{ ...MEMBER }];
  surface.state.loaded = true;

  // The paint's own decision is what is under test: count the surface's repaints.
  let renders = 0;
  const realRender = surface.render;
  surface.render = (target) => { renders += 1; return realRender.call(surface, target || container); };

  Object.assign(realm, {
    state: { machines: [{ ...MEMBER }], activeSession: null },
    document: doc, $, api, esc,
    toast: () => {},
    phoneMachines: () => surface,
    phoneMachinesNow: () => NOW,
    confirm: () => true,
  });
  vm.runInContext(accessSlice(), realm, { filename: 'm/app.js#phone-access' });

  return {
    realm,
    surface,
    card,
    container,
    calls,
    renders: () => renders,
    html: () => String(card.innerHTML),
    setPending: (rows) => { pendingRows = (rows || []).slice(); },
    refresh: () => realm.phoneAccessRefresh(),
  };
}

// ── The ask badges and opens the section ───────────────────────────────────────────────────
test('one pending ask badges the member card "1 waiting", opens Access and routes the status line there', async () => {
  const h = boot({ pending: [pendingRow('box-1')] });
  assert.equal(h.renders(), 0, 'the surface has not painted yet');

  await h.refresh();

  assert.equal(h.renders(), 1, 'the pending count went from none to one → the cards repaint');
  assert.equal(h.surface.state.accessPending.length, 1, 'the surface holds the rows the count is made of');
  assert.match(h.html(), /<details class="mp-section" data-section="access" open>/,
    'the pending ask opens the Access section');
  assert.match(h.html(), /<span class="mp-badge">1 waiting<\/span>/, 'and badges it with the one count');
  assert.match(h.html(), /Wants to use this computer — review in Access/, 'and the status line routes there');
});

test('a second load with the same rows repaints nothing (the count did not change)', async () => {
  const h = boot({ pending: [pendingRow('box-1')] });
  await h.refresh();
  const painted = h.html();

  await h.refresh();

  assert.equal(h.renders(), 1, 'an unchanged count must not repaint the cards');
  assert.equal(h.html(), painted, 'the markup is still the one the first load painted');
  assert.match(painted, /<span class="mp-badge">1 waiting<\/span>/);
});

test('clearing the ask removes the badge and the forced-open section', async () => {
  const h = boot({ pending: [pendingRow('box-1')] });
  await h.refresh();
  assert.match(h.html(), /<span class="mp-badge">1 waiting<\/span>/);

  h.setPending([]);
  await h.refresh();

  assert.equal(h.renders(), 2, 'the count went back to zero → one more repaint');
  assert.doesNotMatch(h.html(), /1 waiting/, 'the badge is gone');
  assert.doesNotMatch(h.html(), /<details class="mp-section" data-section="access" open>/, 'and Access is closed again');
  assert.doesNotMatch(h.html(), /Wants to use this computer/, 'the status line no longer routes to Access');
});

test('two asks on one member read "2 waiting" — the count is per machine, from the raw rows', async () => {
  const h = boot({ pending: [pendingRow('box-1'), pendingRow('box-1', { id: 'ask-2', callerSessionId: 'cafe9999bb' })] });

  await h.refresh();

  assert.equal(h.renders(), 1);
  assert.match(h.html(), /<span class="mp-badge">2 waiting<\/span>/);
});
