'use strict';

// @test-inputs: ../public/js/core/top-layer-order.js ../public/js/core/owner-asks-inbox.js ../public/js/core/02-toast.js ../public/js/screenshot-pickup-ui.js ../public/js/index/init-01.js ../public/index.html ../public/css/app.css

// Top-layer order for the notification tier (public/js/core/top-layer-order.js).
//
// WHY: the owner-ask popover (`owner-asks-inbox.js`) is a `popover="manual"` and therefore lives
// in the browser TOP LAYER — above every z-index. The toast stack, the screenshot waiting host and the
// screenshot editor are ordinary positioned hosts, so before this module the open panel covered them.
// The panel cannot drop out of the top layer (ordinary non-notification modals sit under it), so every
// notification host joins the top layer too and the paint order is "last shown is on top":
//   * a host syncs itself the moment it appears or empties (`syncNotificationLayer`);
//   * the panel re-raises every visible host right after its own `showPopover()`
//     (`raiseNotificationLayers`), so the hosts land above it.
//
// Tier: unit. Pure logic plus hand-written DOM doubles and a fake top layer that records show order —
// no port, no process, no browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TOAST_SRC = path.join(__dirname, '..', 'public', 'js', 'core', '02-toast.js');
const PICKUP_SRC = path.join(__dirname, '..', 'public', 'js', 'screenshot-pickup-ui.js');
const INIT_SRC = path.join(__dirname, '..', 'public', 'js', 'index', 'init-01.js');
const INDEX_HTML = path.join(__dirname, '..', 'public', 'index.html');
const APP_CSS = path.join(__dirname, '..', 'public', 'css', 'app.css');

const read = (file) => fs.readFileSync(file, 'utf8');

const inbox = require('../public/js/core/owner-asks-inbox.js');

// A fresh module instance per test — the module keeps a module-scoped host registry, and one test's
// registered hosts must not leak into the next (raiseNotificationLayers walks every registered host).
function freshTopLayer() {
  delete require.cache[require.resolve('../public/js/core/top-layer-order.js')];
  return require('../public/js/core/top-layer-order.js');
}

// The DOM double the toast / screenshot / inbox dust is written against.
class FakeEl {
  constructor(tag) {
    this.tagName = tag || 'div';
    this.children = [];
    this.attrs = {};
    this.style = {};
    this.dataset = {};
    this.handlers = [];
    this.hidden = false;
    this.className = '';
    this.textContent = '';
    this._innerHTML = '';
    this._classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this._classes.add(name)),
      remove: (...names) => names.forEach((name) => this._classes.delete(name)),
      contains: (name) => this._classes.has(name),
      toggle: (name) => (this._classes.has(name) ? this._classes.delete(name) : this._classes.add(name)),
    };
  }

  set innerHTML(value) { this._innerHTML = value; }
  get innerHTML() { return this._innerHTML; }

  setAttribute(name, value) { this.attrs[name] = value; if (name === 'class') this.className = value; }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  append(...children) { children.forEach((child) => this.appendChild(child)); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  addEventListener(type, fn) { this.handlers.push({ type, fn }); }
  removeEventListener(type, fn) { this.handlers = this.handlers.filter((entry) => entry.fn !== fn); }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() { this.focused = true; }
  contains(child) { return child === this || this.children.includes(child); }
  closest() { return null; }
  fire(type, event) { for (const handler of [...this.handlers]) if (handler.type === type) handler.fn(event); }
  click() { this.fire('click', { target: this, preventDefault() {} }); }
}

/**
 * A fake top layer: hosts show/hide into one ordered stack, exactly as the browser does ("last shown
 * is on top"). `shows` is append-only, so a re-show leaves a later entry and `lastIndexOf` is the
 * host's current paint position.
 */
function topLayerRecorder() {
  const shows = [];
  const open = [];
  const makeHost = (label) => {
    const el = new FakeEl('div');
    el.__label = label;
    el.showPopover = () => { open.push(label); shows.push(label); };
    el.hidePopover = () => { const index = open.lastIndexOf(label); if (index >= 0) open.splice(index, 1); };
    el.matches = (selector) => (selector === ':popover-open' ? open.includes(label) : false);
    return el;
  };
  return {
    shows, open, makeHost,
    isOpen: (label) => open.includes(label),
    firstIndex: (label) => shows.indexOf(label),
    lastIndex: (label) => shows.lastIndexOf(label),
  };
}

function domDoc() {
  return {
    hidden: false, title: '', head: new FakeEl('head'), body: new FakeEl('body'), documentElement: new FakeEl('html'),
    createElement: (tag) => new FakeEl(tag),
    addEventListener: () => {}, removeEventListener: () => {},
  };
}

function domWin() {
  return { innerWidth: 1440, innerHeight: 900, addEventListener: () => {}, removeEventListener: () => {} };
}

function mountInbox(panel) {
  const root = new FakeEl('span');
  root.querySelector = () => null;
  return inbox.mountOwnerAskInbox({ root, panel, doc: domDoc(), window: domWin(), notify: () => {}, now: () => 1 });
}

/** Run the real toast module (classic script) against `container` and the two top-layer hooks. */
function runToastModule(container, module) {
  const timers = [];
  const context = {
    Map, Date, Array, Math, Number, Object, String, Boolean,
    registerNotificationLayer: module.registerNotificationLayer,
    syncNotificationLayer: module.syncNotificationLayer,
    document: { getElementById: (id) => (id === 'toast-container' ? container : null), createElement: (tag) => new FakeEl(tag) },
    escHtml: (value) => String(value),
    requestOwnerFrame: (slots, key, fn) => { fn(); return 1; },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  };
  vm.runInNewContext(`${read(TOAST_SRC)}\nthis.toast = toast;`, context);
  return { context, timers };
}

/** Run the real screenshot-pickup client (classic IIFE) against `hostEl`; it decorates `window`. */
function runPickupModule(hostEl, module) {
  const doc = {
    readyState: 'loading', // so the IIFE binds init to DOMContentLoaded instead of running it now
    head: new FakeEl('head'), body: new FakeEl('body'),
    getElementById: (id) => (id === 'ctm-screenshot-waiting-host' ? hostEl : null),
    createElement: (tag) => new FakeEl(tag),
    addEventListener: () => {}, removeEventListener: () => {},
  };
  const win = { addEventListener: () => {}, removeEventListener: () => {} };
  const context = {
    window: win, document: doc, Date, Map, Set, Number, String, Boolean, Array, Object, Math, console,
    registerNotificationLayer: module.registerNotificationLayer,
    syncNotificationLayer: module.syncNotificationLayer,
    fetch: () => Promise.resolve({ ok: false, json: async () => ({}) }),
  };
  vm.runInNewContext(read(PICKUP_SRC), context);
  return { win, doc };
}

function wirePanelRaiser(module) {
  globalThis.registerNotificationLayer = module.registerNotificationLayer;
  globalThis.syncNotificationLayer = module.syncNotificationLayer;
  globalThis.raiseNotificationLayers = module.raiseNotificationLayers;
}
function unwirePanelRaiser() {
  delete globalThis.registerNotificationLayer;
  delete globalThis.syncNotificationLayer;
  delete globalThis.raiseNotificationLayers;
}

// -------------------------------------------------------------------------------------------
// The orderer itself — registration, sync, and raise
// -------------------------------------------------------------------------------------------

test('registerNotificationLayer asks for the top layer only where the Popover API exists', () => {
  const module = freshTopLayer();
  const withApi = new FakeEl('div');
  withApi.showPopover = () => {};
  withApi.hidePopover = () => {};
  module.registerNotificationLayer(withApi, () => true);
  assert.equal(withApi.getAttribute('popover'), 'manual');
  assert.equal(withApi.popover, 'manual');

  const noApi = new FakeEl('div');
  assert.doesNotThrow(() => module.registerNotificationLayer(noApi, () => true));
  assert.equal(noApi.getAttribute('popover'), null, 'no Popover API → the host keeps its own z-index');

  assert.equal(module.registerNotificationLayer(null), null);
  assert.equal(module.registerNotificationLayer('nope'), null, 'a non-element is ignored, never thrown on');
});

test('syncNotificationLayer shows a visible host and hides an empty one', () => {
  const module = freshTopLayer();
  const rec = topLayerRecorder();
  const host = rec.makeHost('host');
  let visible = true;
  module.registerNotificationLayer(host, () => visible);

  assert.equal(module.syncNotificationLayer(host), true);
  assert.equal(rec.isOpen('host'), true);

  visible = false;
  assert.equal(module.syncNotificationLayer(host), false);
  assert.equal(rec.isOpen('host'), false, 'a hidden host is never left as an open popover');

  assert.equal(module.syncNotificationLayer(new FakeEl('div')), false, 'an unregistered element is a no-op');
});

test('syncNotificationLayer re-shows an already-open host so it moves back to the top', () => {
  const module = freshTopLayer();
  const rec = topLayerRecorder();
  const panel = rec.makeHost('panel');
  const host = rec.makeHost('host');
  module.registerNotificationLayer(host, () => true);

  panel.showPopover();
  module.syncNotificationLayer(host);
  assert.deepEqual(rec.shows, ['panel', 'host']);

  panel.hidePopover(); panel.showPopover(); // the panel came back on top
  module.syncNotificationLayer(host);       // hide-then-show moves the host above it
  assert.equal(rec.lastIndex('host'), rec.shows.length - 1);
  assert.ok(rec.lastIndex('host') > rec.lastIndex('panel'));
});

test('raiseNotificationLayers re-shows every visible host, skips the empty, and never throws', () => {
  const module = freshTopLayer();
  const rec = topLayerRecorder();
  const panel = rec.makeHost('panel');
  const a = rec.makeHost('a');
  const b = rec.makeHost('b');
  const hostile = rec.makeHost('hostile');
  module.registerNotificationLayer(a, () => true);
  module.registerNotificationLayer(b, () => false);
  module.registerNotificationLayer(hostile, () => true);
  hostile.showPopover = () => { throw new Error('no top layer for you'); };

  panel.showPopover();
  assert.doesNotThrow(() => module.raiseNotificationLayers());
  assert.equal(rec.isOpen('a'), true);
  assert.equal(rec.isOpen('b'), false);
  assert.ok(rec.lastIndex('a') > rec.lastIndex('panel'), 'the visible host lands after the panel');
});

test('a throwing visibility rule hides the host instead of pinning it open', () => {
  const module = freshTopLayer();
  const rec = topLayerRecorder();
  const host = rec.makeHost('host');
  let boom = false;
  module.registerNotificationLayer(host, () => { if (boom) throw new Error('nope'); return true; });

  module.syncNotificationLayer(host);
  assert.equal(rec.isOpen('host'), true);

  boom = true;
  assert.equal(module.syncNotificationLayer(host), false);
  assert.equal(rec.isOpen('host'), false);
});

// -------------------------------------------------------------------------------------------
// The panel and the notification hosts share one top layer, ordered by show time
// -------------------------------------------------------------------------------------------

test('opening the panel and then a toast / the waiting host leaves each host after the panel', () => {
  const module = freshTopLayer();
  wirePanelRaiser(module);
  try {
    const rec = topLayerRecorder();
    const panel = rec.makeHost('panel');
    mountInbox(panel).toggle(true); // the panel joins the top layer first
    assert.equal(rec.isOpen('panel'), true);

    const toastHost = rec.makeHost('toast');
    runToastModule(toastHost, module).context.toast('a notification');

    const waitingHost = rec.makeHost('waiting');
    runPickupModule(waitingHost, module).win.showScreenshotWaitingCard({ filename: 'shot.png', ts: 1 });

    assert.equal(rec.isOpen('toast'), true);
    assert.equal(rec.isOpen('waiting'), true);
    assert.ok(rec.firstIndex('toast') > rec.firstIndex('panel'), 'the toast is drawn after the panel');
    assert.ok(rec.firstIndex('waiting') > rec.firstIndex('panel'), 'the waiting host is drawn after the panel');
  } finally {
    unwirePanelRaiser();
  }
});

test('opening the panel while a toast is visible re-raises the toast above the panel', () => {
  const module = freshTopLayer();
  wirePanelRaiser(module);
  try {
    const rec = topLayerRecorder();
    const toastHost = rec.makeHost('toast');
    runToastModule(toastHost, module).context.toast('already visible');
    assert.equal(rec.isOpen('toast'), true);

    const panel = rec.makeHost('panel');
    mountInbox(panel).toggle(true);
    assert.equal(rec.isOpen('panel'), true);
    assert.equal(rec.isOpen('toast'), true, 'the toast was re-shown, not closed, by the later panel');
    assert.ok(rec.lastIndex('toast') > rec.lastIndex('panel'), 'the toast ends on top of the panel');
  } finally {
    unwirePanelRaiser();
  }
});

test('an emptied toast stack leaves the top layer when its last toast is removed', () => {
  const module = freshTopLayer();
  const rec = topLayerRecorder();
  const toastHost = rec.makeHost('toast');
  const toast = runToastModule(toastHost, module);
  toast.context.toast('bye');
  assert.equal(rec.isOpen('toast'), true);

  toast.timers.find((entry) => entry.ms === 3500).fn(); // dismiss(): schedule the 400 ms detach
  toast.timers.find((entry) => entry.ms === 400).fn();  // detach the node + re-sync the stack
  assert.equal(toastHost.children.length, 0);
  assert.equal(rec.isOpen('toast'), false, 'an empty stack is not left as an open popover');
});

test('a dismissed waiting card empties its host out of the top layer', () => {
  const module = freshTopLayer();
  const rec = topLayerRecorder();
  const waitingHost = rec.makeHost('waiting');
  const card = runPickupModule(waitingHost, module).win.showScreenshotWaitingCard({ filename: 'shot.png', ts: 1 });
  assert.equal(rec.isOpen('waiting'), true);

  const actions = card.children[1];
  const dismiss = actions.children[actions.children.length - 1];
  dismiss.click();
  assert.equal(waitingHost.children.length, 0);
  assert.equal(rec.isOpen('waiting'), false);
});

// -------------------------------------------------------------------------------------------
// Load order and the per-host UA-stylesheet neutralization (source pins)
// -------------------------------------------------------------------------------------------

test('index.html loads the orderer after the toast module and before the inbox', () => {
  const html = read(INDEX_HTML);
  const toast = html.indexOf('js/core/02-toast.js');
  const order = html.indexOf('js/core/top-layer-order.js');
  const inboxTag = html.indexOf('js/core/owner-asks-inbox.js');
  assert.notEqual(order, -1, 'the orderer is loaded');
  assert.ok(toast < order, 'the orderer loads after 02-toast.js');
  assert.ok(order < inboxTag, 'the inbox loads after the orderer');
});

test('init-01.js registers the screenshot editor and syncs it with its .active class', () => {
  const src = read(INIT_SRC);
  assert.match(src, /registerNotificationLayer\(editor,\s*\(\)\s*=>\s*editor\.classList\.contains\('active'\)\)/);
  assert.match(src, /function syncEditorTopLayer\(\)[\s\S]*?syncNotificationLayer\(editor\)/);

  const addAt = src.indexOf("editor.classList.add('active');");
  const removeAt = src.indexOf("editor.classList.remove('active');");
  assert.notEqual(addAt, -1);
  assert.notEqual(removeAt, -1);
  assert.match(src.slice(addAt, addAt + 160), /syncEditorTopLayer\(\)/, 'the overlay syncs when it turns active');
  assert.match(src.slice(removeAt, removeAt + 160), /syncEditorTopLayer\(\)/, 'and syncs again when it leaves');
});

test('app.css neutralizes the UA popover box and hides the backdrop for every notification host', () => {
  const css = read(APP_CSS);
  for (const selector of ['#toast-container[popover]', '#ctm-screenshot-waiting-host[popover]', '#screenshot-editor[popover]']) {
    assert.ok(css.includes(selector + ' {'), `${selector} rule present`);
    assert.ok(css.includes(selector + '::backdrop'), `${selector} backdrop hidden`);
  }
});
