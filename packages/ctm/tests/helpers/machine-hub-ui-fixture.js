'use strict';
// @test-inputs: ../../public/js/machine-hub-presenter.js ../../public/js/machine-hub-controls.js ../../public/js/app/machines-page.js ../../public/m/machines.js ../../public/index.html ../../public/m/index.html ../../public/m/sw.js ../../public/css/machine-hub.css ../../public/css/machine-access.css ../../public/js/index/

// Shared harness for the two Machines Hub dialog suites (tests/machine-hub-ui.test.js and
// tests/machine-hub-dialog.test.js): the fake DOM, the vm realm that loads the two REAL modules the
// way public/index.html and public/m/index.html load them (presenter first, controller second, both
// before the parent), the scripted request adapter, the canonical-row builders, and the shipped page
// sources the seam cases read (both index.html shells, the offline shell's precache list, the shared
// stylesheet, and the two parent page scripts).
//
// Nothing here writes, listens on a port, or reads a clock: every case drives the shipped code and
// asserts what it produced or sent.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const PRESENTER_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-presenter.js'), 'utf8');
// The presenter's coordinator-switch words
// (actions, the coordinator button, the switch line, the chip/ETA/safety sentences) are their own
// classic script now, loaded by both index.html shells IMMEDIATELY after the presenter — the presenter's
// own card markup calls into them, so this realm must carry them too.
const SWITCH_WORDS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-switch-words.js'), 'utf8');
const CONTROLS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-controls.js'), 'utf8');
// The shipped page seams (the two shells, the offline precache list, the shared stylesheet and the two
// parent scripts). They live here, beside the module loading, because this file is the one that
// touches production source text; the suites that assert on them only see strings.
const INDEX_SRC = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const PHONE_INDEX_SRC = fs.readFileSync(path.join(ROOT, 'public', 'm', 'index.html'), 'utf8');
const SW_SRC = fs.readFileSync(path.join(ROOT, 'public', 'm', 'sw.js'), 'utf8');
const ACCESS_CSS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'css', 'machine-access.css'), 'utf8');
const DESKTOP_PAGE_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app', 'machines-page.js'), 'utf8');
const PHONE_PAGE_SRC = fs.readFileSync(path.join(ROOT, 'public', 'm', 'machines.js'), 'utf8');

const NOW = 1750000000000;

// ── the fake DOM (createElement/appendChild/querySelector/delegated events/focus) ───────────────
function matches(el, selector) {
  if (selector.charAt(0) === '[') {
    const body = selector.slice(1, -1);
    const eq = body.indexOf('=');
    if (eq === -1) return el.getAttribute(body) !== null;
    const name = body.slice(0, eq);
    const value = body.slice(eq + 1).replace(/^"|"$/g, '');
    return el.getAttribute(name) === value;
  }
  if (selector.charAt(0) === '.') return String(el.className || '').split(/\s+/).includes(selector.slice(1));
  return String(el.tagName || '').toUpperCase() === selector.toUpperCase();
}

function makeDom(options) {
  const opts = options || {};
  const doc = {};
  // `opts.indexIds` makes getElementById resolve ids that markup actually declared (what a browser
  // does), so a host the controller looks up by id is observable. The default stays null-resolving:
  // the older cases drive intent through the typed seam and rely on "no live inputs in this document".
  const byId = Object.create(null);
  function makeEl(tag) {
    let html = '';
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      id: '',
      value: '',
      checked: false,
      disabled: false,
      // A real browser exposes a CSSStyleDeclaration here; a plain object is enough to observe an
      // inline `display` the controller sets (the ONE declaration an author stylesheet cannot beat).
      style: {},
      textContent: '',
      focused: false,
      attributes: {},
      children: [],
      parentNode: null,
      listeners: {},
      setAttribute(name, value) {
        el.attributes[name] = String(value);
        if (name === 'id') el.id = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(el.attributes, name) ? el.attributes[name] : null;
      },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attributes, name); },
      appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
      removeChild(child) {
        const index = el.children.indexOf(child);
        if (index >= 0) el.children.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      insertBefore(child, ref) {
        const index = el.children.indexOf(ref);
        if (index < 0) el.children.push(child);
        else el.children.splice(index, 0, child);
        child.parentNode = el;
        return child;
      },
      addEventListener(type, handler) { (el.listeners[type] = el.listeners[type] || []).push(handler); },
      dispatchEvent(event) {
        let node = el;
        while (node) {
          const handlers = (node.listeners[event.type] || []).slice();
          for (const handler of handlers) handler({ type: event.type, key: event.key, shiftKey: event.shiftKey === true, target: event.target || el, preventDefault() {} });
          node = node.parentNode;
        }
        return true;
      },
      querySelectorAll(selector) {
        const found = [];
        (function walk(node) {
          for (const child of node.children) {
            if (matches(child, selector)) found.push(child);
            walk(child);
          }
        })(el);
        return found;
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      closest(selector) {
        let node = el;
        while (node) {
          if (matches(node, selector)) return node;
          node = node.parentNode;
        }
        return null;
      },
      focus() { el.focused = true; doc.activeElement = el; },
    };
    Object.defineProperty(el, 'firstChild', { get() { return el.children[0] || null; } });
    Object.defineProperty(el, 'innerHTML', {
      get() { return html; },
      set(value) {
        html = String(value == null ? '' : value);
        if (!opts.indexIds) return;
        const re = /id="([^"]+)"/g;
        let m;
        while ((m = re.exec(html)) !== null) {
          if (!byId[m[1]]) {
            const node = makeEl('div');
            node.setAttribute('id', m[1]);
            byId[m[1]] = node;
          }
        }
      },
    });
    return el;
  }
  Object.assign(doc, {
    body: null,
    activeElement: null,
    listeners: {},
    createElement: makeEl,
    addEventListener(type, handler) { (doc.listeners[type] = doc.listeners[type] || []).push(handler); },
    dispatchEvent(event) {
      for (const handler of (doc.listeners[event.type] || []).slice()) {
        handler({ type: event.type, key: event.key, shiftKey: event.shiftKey === true, target: event.target, preventDefault() {} });
      }
      if (event.target && typeof event.target.dispatchEvent === 'function') event.target.dispatchEvent(event);
      return true;
    },
    getElementById(id) { return opts.indexIds ? (byId[String(id)] || null) : null; },
    location: { origin: 'http://127.0.0.1:3456' },
  });
  doc.body = makeEl('body');
  doc.body.parentNode = doc;
  return doc;
}

/** A machine panel with one card per id, exactly like the parents render before the paint hook. */
function makePanel(doc, ids) {
  const panel = doc.createElement('section');
  for (const id of ids) {
    const card = doc.createElement('article');
    card.className = 'machine-page-card';
    card.setAttribute('data-machine-id', id);
    panel.appendChild(card);
  }
  doc.body.appendChild(panel);
  return panel;
}

// ── the vm realm: presenter then controller, as a classic script page loads them ────────────────
function loadPage() {
  const context = vm.createContext({ console, URL, TextEncoder });
  vm.runInContext(PRESENTER_SRC, context, { filename: 'machine-hub-presenter.js' });
  vm.runInContext(SWITCH_WORDS_SRC, context, { filename: 'machine-hub-switch-words.js' });
  vm.runInContext(CONTROLS_SRC, context, { filename: 'machine-hub-controls.js' });
  return context;
}

const PAGE = loadPage();
const P = PAGE.MACHINE_HUB_PRESENTER;

function hubBlock(overrides) {
  return Object.assign({
    configured: true,
    enabled: true,
    revision: 3,
    state: 'ready',
    historyMode: 'on-demand',
    coordinatorIds: ['box-a'],
    capabilities: ['hub-role-v1'],
    checkedAt: NOW,
    observed: { state: 'ready', ready: true, reason: '', observedAt: NOW },
  }, overrides || {});
}

function machineRow(id, hub, extra) {
  return Object.assign({ instanceId: id, displayName: id, health: 'reachable', hub }, extra || {});
}

function selfHub(overrides) {
  return Object.assign({
    instanceId: 'hub-1',
    hub: hubBlock({ coordinatorIds: ['hub-1'] }),
    population: {
      configured: true,
      revision: 4,
      poolId: 'abcdefghijkl',
      assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority-1', revision: 2, coordinatorIds: ['hub-1', 'box-a'] },
    },
    responsibilities: [
      { name: 'memory-home', assigneeInstanceId: 'hub-1', revision: 2, updatedAt: 1 },
      { name: 'fleet-updates', assigneeInstanceId: 'hub-1', revision: 1, updatedAt: 1 },
    ],
    traffic: { applicationBytes: 4096, partial: true },
    bulk: { queueLength: null, diskBytes: null },
  }, overrides || {});
}

function listData(machines, self) {
  return { machines, hubNetworkSuspect: false, selfHub: self === undefined ? selfHub() : self };
}

function adapterFor(doc, handler, refresh) {
  const calls = [];
  return {
    calls,
    adapter: {
      document: doc,
      request: function (requestPath, options) {
        calls.push({ path: requestPath, options: options || {} });
        return Promise.resolve(handler(requestPath, options || {}, calls.length));
      },
      refresh: refresh || function () { return Promise.resolve(true); },
    },
  };
}

function controllerFor(kind, adapter) {
  PAGE.machineHubControlsReset();
  return PAGE.machineHubControlsCreate({ kind, document: adapter.adapter.document, now: function () { return NOW; }, request: adapter.adapter.request, refresh: adapter.adapter.refresh });
}

// A bounded microtask flush: deterministic (a fixed number of queue turns, no timer, no host-load
// dependence), used only to let an internal promise chain reach its next step before an assertion.
async function flushMicrotasks(turns) {
  for (let i = 0; i < (turns || 6); i += 1) await Promise.resolve();
}

/** vm-realm objects carry the vm's own Object.prototype, so structural comparisons go via JSON. */
function plain(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value));
}

module.exports = {
  NOW, makeDom, makePanel, PAGE, P,
  hubBlock, machineRow, selfHub, listData, adapterFor, controllerFor, flushMicrotasks, plain,
  INDEX_SRC, PHONE_INDEX_SRC, SW_SRC, ACCESS_CSS_SRC, DESKTOP_PAGE_SRC, PHONE_PAGE_SRC,
};
