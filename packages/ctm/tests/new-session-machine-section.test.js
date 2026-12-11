// @test-inputs: ../public/index.html ../public/css/app.css ../public/js/core/session-commands.js ../public/js/new-session-machine-section.js ../public/js/new-session-worktree-gate.js ../public/js/machine-pool-shared.js ../public/js/machine-pool-hub-bridge.js ../public/js/memda-core.js ../public/js/memda/init/01.js ../public/js/index/
'use strict';

// New-session modal fit.
// The disclosure toggle and the inline filter are DETERMINISTIC here: the sandbox runs the
// SHIPPED public/js/new-session-machine-section.js plus session-commands.js's machine surfaces (the
// same two slices tests/machine-picker.test.js takes), with local /api*machines rows, so a client
// regression fails here rather than in a copy of the client.
//
// The DOM stub below is the one tests/machine-picker.test.js builds, kept in step with it by hand:
// this file is the half of that suite, split out because machine-picker.test.js is at its own
// size cap (the test-file-count ratchet prefers growth inside a file, the file-size ratchet does not).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test, describe } = require('node:test');
const vm = require('vm');

// The client fixes below run the SHIPPED memda-core.js + memda/init/01.js text and the
// composed dashboard client, through the same two helpers the other client slices use.
const { extractFunctionSource } = require('./helpers/source-slice.js');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source.js');
// The two tests load the SHIPPED worktrees-panel program (its classic descriptor +
// members) and run it in a vm, exactly as the served page does — not a hand-rebuilt copy of the thrower.
const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source.js');

const ROOT = path.join(__dirname, '..');
const COMMANDS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-commands.js'), 'utf8');
// The module under test — a classic script public/index.html loads right after
// js/core/session-commands.js, whose machine surfaces it calls at run time.
const MODULE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'new-session-machine-section.js'), 'utf8');
// The picker's DOM-free presenters (order / search text / load line) are the ONE shared copy
// public/index.html loads before session-commands.js, so the vm gets the same order as the page.
const SHARED_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-shared.js'), 'utf8');
const HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
// The New Session
// "Use Worktree" gate moved out of index.html (at its file-size freeze ceiling) into its own classic
// script, which public/index.html loads right after js/new-session-machine-section.js.
const GATE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'new-session-worktree-gate.js'), 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'css', 'app.css'), 'utf8');

// The clock every render is pinned to.
const NOW = Date.now();

// ── a DOM small enough to reason about, big enough for the grid renderer ────────────────────────
function createDom() {
  const byId = new Map();
  const focusLog = [];

  const matches = (el, selector) => {
    const wanted = String(selector || '').replace(/^\./, '').split(/\s+/).filter(Boolean);
    const classes = String(el.className || '').split(/\s+/);
    return wanted.length > 0 && wanted.every((cls) => classes.includes(cls));
  };
  const walk = (el, out = []) => {
    for (const child of el.children) { out.push(child); walk(child, out); }
    return out;
  };
  const register = (el) => {
    if (el.id) byId.set(el.id, el);
    for (const child of el.children) register(child);
  };

  function makeNode(tagName) {
    const el = {
      tagName: String(tagName || 'div').toUpperCase(),
      id: '', className: '', value: '', href: '', title: '', type: '', hidden: false,
      dataset: {}, attributes: {}, children: [], parentNode: null, onclick: null, listeners: {},
      style: { display: '', background: '', setProperty() {} },
      appendChild(child) { return this.insertBefore(child, null); },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const index = ref ? this.children.indexOf(ref) : -1;
        if (index >= 0) this.children.splice(index, 0, child);
        else this.children.push(child);
        child.parentNode = this;
        register(this);
        return child;
      },
      removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      querySelectorAll(selector) { return walk(this).filter((node) => matches(node, selector)); },
      focus() { focusLog.push(this); },
      get nextSibling() {
        const parent = this.parentNode;
        if (!parent) return null;
        const index = parent.children.indexOf(this);
        return index >= 0 && index + 1 < parent.children.length ? parent.children[index + 1] : null;
      },
      getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; },
    };
    // `textContent = ''` drops the children, exactly as the DOM does (the grid renderer clears
    // itself that way before re-appending its cards).
    Object.defineProperty(el, 'textContent', {
      get() { return this._text || ''; },
      set(value) {
        this._text = value == null ? '' : String(value);
        for (const child of this.children) child.parentNode = null;
        this.children.length = 0;
      },
    });
    el.classList = {
      add(name) { if (!this.contains(name)) el.className = (String(el.className) + ' ' + name).trim(); },
      remove(name) { el.className = String(el.className).split(/\s+/).filter((t) => t && t !== name).join(' '); },
      contains(name) { return String(el.className).split(/\s+/).includes(name); },
      toggle(name, on) {
        const want = on === undefined ? !this.contains(name) : !!on;
        if (want) this.add(name); else this.remove(name);
      },
    };
    return el;
  }

  // The modal's static markup (public/index.html's #new-session-modal block), the only part the
  // renderer reads back. The machine label is the disclosure toggle and it has NO wrapper
  // element of its own — the grid, the hint and the hidden input are its siblings, exactly as
  // index.html ships them, and nsMachineSectionSync hides or shows each one itself.
  const modal = makeNode('div');
  modal.id = 'new-session-modal';
  modal.className = 'modal new-session-modal';
  const toggle = makeNode('button');
  toggle.id = 'ns-machine-toggle';
  toggle.className = 'ns-machine-toggle';
  toggle.type = 'button';
  toggle.style.display = 'none';
  // The static attributes index.html ships; the renderer only ever rewrites aria-expanded.
  toggle.setAttribute('aria-expanded', 'true');
  toggle.setAttribute('aria-controls', 'ns-machine-grid');
  const grid = makeNode('div');
  grid.id = 'ns-machine-grid';
  grid.className = 'ns-agent-grid ns-machine-grid';
  grid.style.display = 'none';
  const hint = makeNode('div');
  hint.id = 'ns-machine-hint';
  hint.style.display = 'none';
  const hidden = makeNode('input');
  hidden.id = 'ns-machine';
  // The cwd field `_selectMachineCard` remembers as `localCwd` — without it both hint paths
  // short-circuit on a null element.
  const cwd = makeNode('input');
  cwd.id = 'ns-cwd';
  modal.appendChild(toggle);
  modal.appendChild(grid);
  modal.appendChild(hidden);
  modal.appendChild(hint);
  modal.appendChild(cwd);
  register(modal);

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: makeNode('body'),
  };
  return { document, byId, grid, hidden, toggle, hint, focusLog };
}

function loadMachineClient() {
  // Same two slices (and the same order) as tests/worktree-ui.test.js: the chip block declares the
  // card-state table the surfaces block reads.
  const chipStart = COMMANDS_SOURCE.indexOf('// ── Machine chip');
  const chipEnd = COMMANDS_SOURCE.indexOf('function createSessionsOverviewTab()');
  const surfacesStart = COMMANDS_SOURCE.indexOf('// Machine surfaces');
  const surfacesEnd = COMMANDS_SOURCE.indexOf('// ── Resume-blocked open-on-machine');
  assert.ok(chipStart > 0 && chipEnd > chipStart, 'expected the machine chip block');
  assert.ok(surfacesStart > 0 && surfacesEnd > surfacesStart, 'expected the machine surfaces block');

  const dom = createDom();
  const context = {
    console,
    location: { hash: '', hostname: 'localhost' },
    window: {},
    state: { token: 'test-token' },
    document: dom.document,
    timeAgo: () => '5m ago',
    _nsPathReset: () => {},
    _nsPathPickerState: { machine: '', projectsLoaded: false, projects: [] },
    _nsNormalizeCwdForCompare: (value) => String(value || '').replace(/\/+$/, ''),
    currentProjectFilter: '',
    allRecentSessions: [],
    getLastSessionCwd: () => '/Users/example-someone/last',
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ machines: [] }) }),
  };
  vm.createContext(context);
  vm.runInContext(HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  vm.runInContext(COMMANDS_SOURCE.slice(chipStart, chipEnd), context, { filename: 'session-commands.js#machine-chip' });
  vm.runInContext(COMMANDS_SOURCE.slice(surfacesStart, surfacesEnd), context, { filename: 'session-commands.js#machine-surfaces' });
  vm.runInContext(MODULE_SOURCE, context, { filename: 'js/new-session-machine-section.js' });
  return { context, dom };
}

const cardFor = (grid, value) => grid.children.find((card) => String(card.dataset.value || '') === value) || null;
const childWithClass = (node, cls) => node.children.find((child) => String(child.className).split(/\s+/).includes(cls)) || null;
const cardValues = (grid) => grid.children.map((card) => String(card.dataset.value || '')).join(',');

// The text of the at-rule block whose header starts at `start`, by brace matching. app.css has several
// @media (max-width: 640px) blocks, so a rule is asserted inside the block that actually carries it.
function atBlock(source, start) {
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i >= 0 && i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return '';
}

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────
const machine = (id, extra = {}) => Object.assign({
  instanceId: id,
  displayName: 'Box ' + id,
  url: 'http://192.0.2.10:3456',
  health: 'reachable',
  lastSeenAt: NOW - 60000,
}, extra);

const sample = (cpuPct, running) => ({ checkedAt: NOW, sample: { cpuPct, tasks: { running } } });

function seedTwelve() {
  const rows = [];
  for (let i = 1; i <= 9; i += 1) {
    rows.push(machine('box-' + i, {
      displayName: 'Box ' + i,
      hostname: 'host-' + i,
      os: 'linux',
      arch: 'arm64',
      url: 'http://192.168.1.' + (10 + i) + ':3456',
      favorite: i <= 3 ? 1 : 0,
      lastUsedAt: i <= 3 ? NOW - 1000 * i : 0,
      stats: sample(10 + i, i),
    }));
  }
  // The two offline rows: one the hub answered "unknown" for, one it cannot reach at all.
  rows.push(machine('box-10', {
    displayName: 'Offline Studio', hostname: 'studio', os: 'darwin', arch: 'arm64',
    url: 'http://192.0.2.30:3456', health: 'unknown', lastSeenAt: NOW - 3600000,
  }));
  rows.push(machine('box-11', {
    displayName: 'Attic', hostname: 'attic', os: 'linux', arch: 'x64',
    url: 'http://192.0.2.31:3456', health: 'unreachable', lastSeenAt: 0,
  }));
  rows.push(machine('box-12', {
    displayName: 'Box A GB10', hostname: 'box-a-gb10', os: 'linux', arch: 'arm64',
    url: 'http://192.0.2.32:3456',
    stats: { checkedAt: NOW, sample: { cpuPct: 42, gpu: { name: 'NVIDIA GB10' }, tasks: { running: 3 } } },
  }));
  return rows;
}

// A localStorage stub the tests can read back, plus getters that throw (a blocked storage).
function fakeStorage(overrides = {}) {
  const map = new Map();
  return Object.assign({
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    _map: map,
  }, overrides);
}

const filterOf = (client) => client.dom.document.getElementById('ns-machine-filter');
// The disclosure has no wrapper element — these are the things nsMachineSectionSync owns (the
// hint only for as long as it has text; #ns-machine itself is a type="hidden" input and is never
// displayed either way), so a test can ask about all of them at once.
const disclosedNodes = (client) => [
  ['grid', client.dom.grid],
  ['hint', client.dom.byId.get('ns-machine-hint')],
  ['filter', filterOf(client)],
  ['manage link', client.dom.byId.get('ns-machine-manage')],
];
const collapsedState = (client) => disclosedNodes(client)
  .filter(([, node]) => node && node.style.display !== 'none')
  .map(([name]) => name);
const pressKey = (node, key) => {
  const event = { key, prevented: false, preventDefault() { this.prevented = true; } };
  node.listeners.keydown.forEach((fn) => fn(event));
  return event;
};
const typeQuery = (client, value) => {
  const input = filterOf(client);
  input.value = value;
  input.listeners.input.forEach((fn) => fn());
  return input;
};

// ── at or below the limit the DOM is today's ──────
test('at or below the card limit there is no filter, and today\'s grid is untouched', () => {
  const client = loadMachineClient();
  client.context.renderNewSessionMachineCards([machine('box-2'), machine('box-1')], NOW);

  assert.strictEqual(cardValues(client.dom.grid), ',box-2,box-1', 'the grid of today');
  assert.strictEqual(filterOf(client), null, 'no #ns-machine-filter below the limit');
  assert.strictEqual(client.dom.grid.classList.contains('ns-machine-filtered'), false);
  // The toggle is the real thing, names the grid it discloses and starts expanded.
  assert.strictEqual(client.dom.toggle.tagName, 'BUTTON');
  assert.strictEqual(client.dom.toggle.style.display, '');
  assert.strictEqual(client.dom.toggle.textContent, 'Choose Machine');
  assert.strictEqual(client.dom.toggle.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(client.dom.toggle.getAttribute('aria-controls'), 'ns-machine-grid');
  assert.strictEqual(client.dom.grid.parentNode, client.dom.byId.get('new-session-modal'),
    'no wrapper element of its own — the grid is a direct child of the modal');
});

// ── the filter over many machines ──────
test('twelve machines — the filter matches every name and host, and clearing restores the grid', () => {
  const client = loadMachineClient();
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  const grid = client.dom.grid;
  assert.strictEqual(cardValues(grid), ',box-1,box-2,box-3,__all_machines__', 'the empty query is ');

  const filter = filterOf(client);
  assert.ok(filter, 'above MACHINE_PICKER_CARD_LIMIT the inline filter renders');
  assert.strictEqual(filter.placeholder, 'Filter machines');
  assert.strictEqual(filter.getAttribute('aria-controls'), 'ns-machine-grid');
  assert.strictEqual(filter.parentNode, client.dom.byId.get('new-session-modal'),
    'the grid\'s own parent — the filter is mounted as its previous sibling');
  assert.strictEqual(filter.parentNode.children[filter.parentNode.children.indexOf(grid) - 1], filter,
    'above the grid');

  // Search text: "box-a" is the box's display name, hostname ("box-a-gb10") and its gpu name.
  typeQuery(client, 'box-a');
  assert.strictEqual(cardValues(grid), 'box-12,__all_machines__', 'only the Box A row, then All machines');
  assert.strictEqual(cardFor(grid, 'box-12').classList.contains('disabled'), false);
  assert.strictEqual(grid.classList.contains('ns-machine-filtered'), true, 'the capped 3-row container');
  assert.strictEqual(cardFor(grid, ''), null, 'This Mac is not part of a filtered list');
  assert.strictEqual(client.dom.hidden.value, '', 'a query never moves the selection');

  // An offline row that RENDERS a card (unknown/unhealthy) is listed and disabled; an unreachable
  // box renders no card at all, so it cannot be searched into existence.
  typeQuery(client, 'studio');
  assert.strictEqual(cardValues(grid), 'box-10,__all_machines__');
  assert.strictEqual(cardFor(grid, 'box-10').classList.contains('disabled'), true);
  typeQuery(client, 'attic');
  assert.strictEqual(cardValues(grid), ',__all_machines__',
    'the unreachable box renders no card — only the no-match line and All machines');

  // No match: the message plus the All-machines card.
  typeQuery(client, 'no-such-box');
  assert.strictEqual(cardValues(grid), ',__all_machines__');
  const none = childWithClass(grid, 'ns-machine-none');
  assert.ok(none, 'the no-match line');
  assert.strictEqual(none.textContent, 'No machine matches — open All machines to see offline boxes');

  // Clearing restores today's five-card grid byte for byte.
  typeQuery(client, '');
  assert.strictEqual(cardValues(grid), ',box-1,box-2,box-3,__all_machines__');
  assert.strictEqual(grid.classList.contains('ns-machine-filtered'), false);
  assert.strictEqual(childWithClass(grid, 'ns-machine-none'), null);
});

test('a non-empty query survives a re-render (a machine switch never drops the search)', () => {
  const client = loadMachineClient();
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  typeQuery(client, 'box-a');

  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  assert.strictEqual(filterOf(client).value, 'box-a', 'the query is re-applied');
  assert.strictEqual(cardValues(client.dom.grid), 'box-12,__all_machines__');
});

// ── Enter selects, but only a single usable match ──────
test('Enter with exactly one match selects it through _selectMachineCard; two matches do not', () => {
  const client = loadMachineClient();
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  const filter = filterOf(client);

  typeQuery(client, 'box-a');
  const enter = pressKey(filter, 'Enter');
  assert.strictEqual(enter.prevented, true, 'Enter is consumed');
  assert.strictEqual(client.dom.hidden.value, 'box-12', 'the machine is selected');
  assert.strictEqual(cardFor(client.dom.grid, 'box-12').classList.contains('selected'), true);

  // Two matches: nothing is selected (the filter is a search, not a chooser).
  client.dom.hidden.value = '';
  typeQuery(client, 'box');
  const multi = pressKey(filter, 'Enter');
  assert.strictEqual(client.dom.hidden.value, '', 'a multi-match query never selects');
  assert.strictEqual(multi.prevented, false, 'a non-committing Enter is left to the form');

  // A single DISABLED match is never committed — the same rule the card and the popover follow.
  typeQuery(client, 'studio');
  pressKey(filter, 'Enter');
  assert.strictEqual(client.dom.hidden.value, '', 'an unusable box is never selected');

  // Escape clears the query back to the grid.
  typeQuery(client, 'box-a');
  pressKey(filter, 'Escape');
  assert.strictEqual(filter.value, '');
  assert.strictEqual(cardValues(client.dom.grid), ',box-1,box-2,box-3,__all_machines__');
});

// ── the disclosure, and the storage it is remembered in ──────
test('the toggle collapses the section, names the chosen machine, and is remembered', () => {
  const store = fakeStorage();
  const client = loadMachineClient();
  client.context.localStorage = store;
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  assert.strictEqual(typeof client.dom.toggle.onclick, 'function', 'the toggle is wired');

  client.dom.toggle.onclick();
  assert.strictEqual(store.getItem('ctm.ns.machineCollapsed'), '1');
  assert.deepStrictEqual(collapsedState(client), [], 'grid, hint, filter and link are all hidden');
  assert.strictEqual(client.dom.toggle.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(client.dom.toggle.textContent, 'Machine: This Mac ▸ Change');

  // It survives closing and reopening the dialog (localStorage, not component state) — and a
  // re-render while collapsed puts none of the four back, not even the Manage machines link that
  // session-commands.js mounts under the grid.
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  assert.deepStrictEqual(collapsedState(client), [], 'a re-render never resurrects a disclosed part');
  assert.strictEqual(client.dom.toggle.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(client.dom.toggle.textContent, 'Machine: This Mac ▸ Change');

  // Expanding clears the remembered flag.
  client.dom.toggle.onclick();
  assert.strictEqual(store.getItem('ctm.ns.machineCollapsed'), '0');
  assert.deepStrictEqual(collapsedState(client), ['grid', 'filter', 'manage link'],
    'expanding shows the grid, the filter above the limit and the link again');
  assert.strictEqual(client.dom.toggle.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(client.dom.toggle.textContent, 'Choose Machine');
});

test('a collapsed toggle names the SELECTED machine, not "This Mac"', () => {
  const client = loadMachineClient();
  client.context.localStorage = fakeStorage({ getItem: () => '1' });
  client.context.renderNewSessionMachineCards([machine('box-3', { displayName: 'Box A' })], NOW);
  assert.strictEqual(client.dom.toggle.textContent, 'Machine: This Mac ▸ Change');
  client.context._selectMachineCard('box-3');
  assert.strictEqual(client.dom.toggle.textContent, 'Machine: Box A ▸ Change');
});

test('a throwing localStorage falls back to expanded and never throws', () => {
  const throwing = () => { throw new Error('storage blocked'); };
  const client = loadMachineClient();
  client.context.localStorage = { getItem: throwing, setItem: throwing };
  assert.strictEqual(client.context.renderNewSessionMachineCards(seedTwelve(), NOW), true);
  assert.deepStrictEqual(collapsedState(client), ['grid', 'filter', 'manage link'],
    'the disclosure is expanded');
  assert.strictEqual(client.dom.toggle.getAttribute('aria-expanded'), 'true');
  client.dom.toggle.onclick();
  assert.deepStrictEqual(collapsedState(client), [], 'the toggle still works for this open');
  client.dom.toggle.onclick();
  assert.deepStrictEqual(collapsedState(client), ['grid', 'filter', 'manage link'], 'and expands again');
});

// ── collapsing is a display change, never a selection ──────
test('collapsing never changes #ns-machine, and creating while collapsed stays on that machine', () => {
  const client = loadMachineClient();
  client.context.localStorage = fakeStorage();
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  client.context._selectMachineCard('box-2');
  assert.strictEqual(client.dom.hidden.value, 'box-2');
  const query = client.context.machineQueryParam();

  client.dom.toggle.onclick();
  assert.strictEqual(client.dom.hidden.value, 'box-2', 'collapsing is a display change, not a selection');
  assert.strictEqual(client.context.machineQueryParam(), query, 'every request keeps its machine');
  client.dom.toggle.onclick();
  assert.strictEqual(client.dom.hidden.value, 'box-2', 'and expanding does not change it either');
});

// ── the shipped markup and stylesheet ───────────────────────────────────────────────────────────
test('index.html and app.css carry the shell, the toggle and the density rules', () => {
  // index.html — the shell, the toggle, the footer, and no inline min-width.
  assert.match(INDEX_SOURCE, /<div class="modal new-session-modal">/);
  assert.doesNotMatch(INDEX_SOURCE, /class="modal new-session-modal" style="min-width:480px;"/);
  assert.match(INDEX_SOURCE, /<div class="ns-body">/);
  assert.match(INDEX_SOURCE, /<div class="btn-row ns-footer">/);
  assert.match(INDEX_SOURCE,
    /<button type="button" id="ns-machine-toggle" class="ns-machine-toggle" aria-expanded="true" aria-controls="ns-machine-grid" style="display:none">Choose Machine<\/button>/);
  assert.doesNotMatch(INDEX_SOURCE, /id="ns-machine-section"/, 'no wrapper element of its own');
  assert.doesNotMatch(INDEX_SOURCE, /id="ns-machine-label"/, 'the label became the toggle');

  // app.css — the cap and the scrolling body, the top-bar clearance.
  const modalRule = CSS_SOURCE.match(/\.new-session-modal\s*\{[^}]*\}/);
  assert.ok(modalRule, 'the .new-session-modal rule');
  assert.match(modalRule[0], /display:\s*flex/);
  assert.match(modalRule[0], /flex-direction:\s*column/);
  assert.match(modalRule[0], /max-height:\s*100%/);
  assert.match(modalRule[0], /overflow:\s*hidden/);
  assert.match(modalRule[0], /min-width:\s*480px/, 'the inline min-width moved into CSS');

  const bodyRule = CSS_SOURCE.match(/\.new-session-modal\s+\.ns-body\s*\{[^}]*\}/);
  assert.ok(bodyRule, 'the .ns-body rule');
  assert.match(bodyRule[0], /flex:\s*1 1 auto/);
  assert.match(bodyRule[0], /min-height:\s*0/);
  assert.match(bodyRule[0], /overflow-y:\s*auto/);
  assert.match(bodyRule[0], /overscroll-behavior:\s*contain/);

  const footerRule = CSS_SOURCE.match(/\.new-session-modal\s+\.ns-footer\s*\{[^}]*\}/);
  assert.ok(footerRule, 'the .ns-footer rule');
  assert.match(footerRule[0], /flex:\s*none/);
  assert.match(footerRule[0], /border-top/);

  const overlayRule = CSS_SOURCE.match(/#new-session-modal\.modal-overlay\s*\{[^}]*\}/);
  assert.ok(overlayRule, 'the overlay clearance rule');
  assert.match(overlayRule[0], /padding:\s*calc\(44px \+ 12px\) 16px 16px/);
  assert.match(overlayRule[0], /height:\s*100vh/);
  assert.match(overlayRule[0], /height:\s*100dvh/);
  assert.doesNotMatch(overlayRule[0], /z-index/, 'the overlay z-index is unchanged');

  // The one-line card, and the tall/wide stack it replaces.
  const stackRule = CSS_SOURCE.match(/\.new-session-modal\s+\.ns-card-text\s*\{[^}]*\}/);
  assert.ok(stackRule, 'the tall/wide .ns-card-text rule');
  assert.match(stackRule[0], /flex-direction:\s*column/);
  assert.match(stackRule[0], /align-items:\s*center/);
  assert.match(stackRule[0], /gap:\s*4px/);

  const compactStart = CSS_SOURCE.indexOf('@media (max-height: 900px), (max-width: 640px) {');
  assert.ok(compactStart > 0, 'the media query');
  const compact = atBlock(CSS_SOURCE, compactStart);
  assert.match(compact, /\.new-session-modal \.ns-agent-card\s*\{[^}]*flex-direction:\s*row/);
  assert.match(compact, /\.new-session-modal \.ns-agent-card\s*\{[^}]*align-items:\s*center/);
  assert.match(compact, /\.new-session-modal \.ns-agent-card\s*\{[^}]*gap:\s*8px/);
  assert.match(compact, /\.new-session-modal \.ns-agent-card\s*\{[^}]*padding:\s*8px 10px/);
  assert.match(compact, /\.new-session-modal \.ns-agent-card\s*\{[^}]*text-align:\s*left/);
  assert.match(compact, /\.ns-card-icon\s*\{[^}]*width:\s*24px[^}]*height:\s*24px/);

  const narrow = [...CSS_SOURCE.matchAll(/@media \(max-width: 640px\) \{/g)]
    .map((match) => atBlock(CSS_SOURCE, match.index))
    .find((block) => block.includes('.new-session-modal'));
  assert.ok(narrow, 'the existing 640px block that carries the modal');
  assert.match(narrow, /\.new-session-modal #ns-agent-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2, 1fr\)/,
    'two agent columns at phone width');

  // The result container is capped at three card rows, derived from the row height.
  const capRule = CSS_SOURCE.match(/\.new-session-modal\s+\.ns-machine-grid\.ns-machine-filtered\s*\{[^}]*\}/);
  assert.ok(capRule, 'the filtered grid cap rule');
  assert.match(capRule[0], /max-height:\s*calc\(3 \* var\(--ns-card-row-h\) \+ 2 \* var\(--ns-card-gap\)\)/);
  assert.match(capRule[0], /overflow-y:\s*auto/);
});

// The page loads the module right after the file whose surfaces it calls, and never before
// the shared presenters it reads.
test('index.html loads new-session-machine-section.js immediately after session-commands.js', () => {
  const order = [
    INDEX_SOURCE.indexOf('<script src="js/machine-pool-shared.js'),
    INDEX_SOURCE.indexOf('<script src="js/core/session-commands.js'),
    INDEX_SOURCE.indexOf('<script src="js/new-session-machine-section.js'),
  ];
  assert.ok(order.every((at) => at > 0), 'all three scripts are page scripts');
  assert.ok(order[0] < order[1] && order[1] < order[2], 'shared, then session-commands, then the section');
});

// ── Client-path rules pinned below ──────
//   The repair banner calls must not double MEMDA's daemon prefix on top of a CTM route
//          (`S.api` builds `memdaBase + '/api/memda' + path`, so a doubled prefix would 404 silently).
//   The New Session worktree gate must not read the 400 `cwd_not_a_git_work_tree` body as git-tracked
//          (that would leave "Use Worktree" ENABLED — fail-open).
//   The Project Folder focus seed prepends `~/`, so a `~/`-spelled folder must not read back doubled.
//
// Everything runs the SHIPPED source text against stubs (helpers/source-slice.js + a minimal DOM), so a
// regression in the client fails here rather than in a hand-rebuilt copy. No browser.
//
// These live here rather than in a suite of their own: the test-file-count ratchet
// (lint/test-file-count-baseline.json) is at its ceiling, so a new suite folds into an existing file.

// The composed dashboard client: index.html with its `<script src="js/index/*">` split parts inlined by
// the dashboard-client-source splitter (the same source the shipped page runs).
const INDEX = readDashboardClientSource(ROOT);
const MEMDA_CORE_SOURCE = fs.readFileSync(path.join(ROOT, 'public/js/memda-core.js'), 'utf8');
const MEMDA_INIT_01_SOURCE = fs.readFileSync(path.join(ROOT, 'public/js/memda/init/01.js'), 'utf8');

function lifted(source, name, sourcePath) {
  return extractFunctionSource(source, name, { kind: 'function', sourcePath }).text;
}

// The block that owns the three repair calls (S._repairIncident … S.MD.dismissRepair) — sliced from the
// shipped file so the assertion follows the call site, not a copy of it.
function repairBannerBlock() {
  const start = MEMDA_INIT_01_SOURCE.indexOf('// --- Memda self-healing repair banner ---');
  const end = MEMDA_INIT_01_SOURCE.indexOf('S.MD._openRepairSession = function');
  assert.ok(start > 0, 'expected the repair banner block in public/js/memda/init/01.js');
  assert.ok(end > start, 'expected S.MD._openRepairSession after the repair banner block');
  return MEMDA_INIT_01_SOURCE.slice(start, end);
}

// `S.api`/`S.apiPost` are bound to the REAL memda-core implementations, so the doubled
// `memdaBase + '/api/memda'` prefix is about is exercised rather than re-implemented here.
function loadRepairClient({ reply = { incident: null }, fail = false } = {}) {
  const requests = [];
  const warnings = [];
  const sandbox = {
    console: { warn: (...a) => warnings.push(a.map(String).join(' ')), error() {}, log() {} },
    location: { port: '5711', pathname: '/index.html' },
    document: { getElementById: () => null },
    URLSearchParams,
    AbortSignal: { timeout: () => undefined },
    fetch: (url, options) => {
      requests.push({ url: String(url), options: options || {} });
      if (fail) return Promise.reject(new Error('network down'));
      return Promise.resolve({
        ok: true, status: 200, statusText: 'OK',
        json: () => Promise.resolve(reply),
      });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext('var window = globalThis; var _ctmState = { token: "ctm-token" };', sandbox, { filename: 'memda-prelude' });
  vm.runInContext(MEMDA_CORE_SOURCE, sandbox, { filename: 'public/js/memda-core.js' });
  vm.runInContext(
    'var S = { MD: {}, _repairIncident: null, esc: (v) => String(v == null ? "" : v) };'
    + ' S.api = MemdaCore.api; S.apiPost = MemdaCore.apiPost;',
    sandbox, { filename: 'memda-core-bindings' });
  vm.runInContext(repairBannerBlock(), sandbox, { filename: 'public/js/memda/init/01.js#repair-banner' });
  return { sandbox, requests, warnings };
}

const repairUrls = (requests) => requests.map((r) => r.url).filter((u) => u.indexOf('/repair/') !== -1);

// memda-core.js probes its own daemon base once at load (`<host>/api/memda/health`), and refuses it on
// localhost only under /m/. That probe is not a CTM route, so the assertions are scoped to the
// repair calls: each one must be page-relative on CTM (a prefix on top of that would carry a host).
const expectCtmRelative = (requests) => {
  for (const r of requests) {
    if (r.url.indexOf('/repair/') === -1) continue;
    assert.ok(r.url.startsWith('/api/memda/repair/'), 'a repair call must be page-relative on CTM: ' + r.url);
  }
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

// The gate slice: _nsSetWorktreeAvailable (the toggle) + _nsApplyWorktreeRecommendation +
// _nsHasActiveSessionInCwd + _maybeRecommendWorktreeForNewSession (the fetch), all run from their
// SHIPPED file (public/js/new-session-worktree-gate.js). Its collaborators, toggleWorktreeFields and
// _nsSetWorktreeHint, are stubbed exactly as tests/worktree-ui.test/parts/01-load-phone.js stubs them;
// machineSelection is the shipped reader of #ns-machine, so the probe's URL is the page's own.
function loadWorktreeGate(result, options) {
  const opts = options || {};
  const checkbox = { id: 'ns-worktree', checked: opts.checked !== false, disabled: false };
  const label = { style: {} };
  const row = { id: 'ns-worktree-row', style: {}, querySelector: (sel) => (sel === 'label' ? label : null) };
  const hint = { id: 'ns-worktree-hint', style: { color: '' } };
  const cwd = { id: 'ns-cwd', value: opts.cwd || '/tmp/not-a-repo' };
  const machine = { id: 'ns-machine', value: opts.machine || '' };
  const elements = {
    'ns-worktree': checkbox,
    'ns-worktree-row': row,
    'ns-worktree-hint': hint,
    'ns-cwd': cwd,
    'ns-machine': machine,
    'new-session-modal': { classList: { contains: (name) => name !== 'hidden' } },
  };
  const hints = [];
  const requests = [];
  const warnings = [];
  let releaseFetch = null;
  const sandbox = {
    console: { warn: (...a) => warnings.push(a.map(String).join(' ')), error() {}, log() {} },
    URLSearchParams,
    Promise,
    state: { token: 'ctm-token', sessions: opts.sessions || new Map() },
    document: { getElementById: (id) => elements[id] || null },
    fetch: (url) => {
      requests.push(String(url));
      // `deferred` hands the caller the resolve/reject hooks, so a test can supersede the probe
      // (bump the seq, move the folder) before the answer lands.
      if (opts.deferred) return new Promise((resolve, reject) => { releaseFetch = { resolve, reject }; });
      if (opts.fail) return Promise.reject(new Error('network down'));
      return Promise.resolve({
        ok: result.ok, status: result.status, statusText: result.statusText || '',
        json: () => (result.nonJson ? Promise.reject(new Error('Unexpected token < in JSON')) : Promise.resolve(result.body)),
      });
    },
    _nsWorktreeUnavailable: false,
    _nsWorktreeTouched: !!opts.touched,
    _nsWorktreeRecommendSeq: 0,
    toggleWorktreeFields() {},
    _nsSetWorktreeHint(text) { hints.push(text); },
    _nsNormalizeCwdForCompare: (value) => String(value || '').replace(/\/+$/, ''),
    _nsIsAgentWorktreePath: () => false,
    _nsAgentUsesCodeWorkspace: () => true,
    _wtTrackedDirty: () => 0,
  };
  vm.createContext(sandbox);
  vm.runInContext(lifted(COMMANDS_SOURCE, 'machineSelection', 'public/js/core/session-commands.js'),
    sandbox, { filename: 'public/js/core/session-commands.js#machineSelection' });
  vm.runInContext(GATE_SOURCE, sandbox, { filename: 'public/js/new-session-worktree-gate.js' });
  return {
    sandbox, checkbox, hints, requests, warnings, machine,
    // Resolve / reject the in-flight `deferred` probe.
    release: () => releaseFetch.resolve({
      ok: result.ok, status: result.status, statusText: result.statusText || '',
      json: () => (result.nonJson ? Promise.reject(new Error('Unexpected token < in JSON')) : Promise.resolve(result.body)),
    }),
    reject: () => releaseFetch.reject(new Error('network down')),
    cwdEl: () => elements['ns-cwd'],
  };
}

const runGate = async (result, options) => {
  const client = loadWorktreeGate(result, options);
  await vm.runInContext('_maybeRecommendWorktreeForNewSession(false)', client.sandbox);
  return client;
};

// The machine-card pick. Runs the SHIPPED _selectMachineCard (session-commands.js) and the
// SHIPPED gate, so the re-probe is the page's own call site rather than a copy of it.
function loadMachineChangeGate() {
  const elements = {
    'ns-machine': { id: 'ns-machine', value: '' },
    'ns-machine-grid': { querySelectorAll: () => [] },
    'ns-machine-hint': { id: 'ns-machine-hint', textContent: '', style: {}, classList: { toggle() {} } },
    'ns-cwd': { id: 'ns-cwd', value: '/box/app' },
    'ns-worktree': { id: 'ns-worktree', checked: false, disabled: false },
    'ns-worktree-row': { id: 'ns-worktree-row', style: {}, querySelector: () => null },
    'ns-worktree-hint': { id: 'ns-worktree-hint', style: {} },
    'new-session-modal': { classList: { contains: (name) => name !== 'hidden' } },
  };
  const requests = [];
  const warnings = [];
  const sandbox = {
    console: { warn: (...a) => warnings.push(a.map(String).join(' ')), error() {}, log() {} },
    URLSearchParams,
    Promise,
    window: {},
    state: { token: 'ctm-token', sessions: new Map() },
    document: { getElementById: (id) => elements[id] || null },
    fetch: (url) => {
      requests.push(String(url));
      return Promise.resolve({
        ok: true, status: 200, statusText: 'OK',
        json: () => Promise.resolve({ gitTracked: true, cwd: '/box/app', worktrees: [] }),
      });
    },
    _nsMachineState: {
      machines: [{ instanceId: 'box-1', displayName: 'Box One' }],
      localRepoKeyPath: null, localKeysState: 'idle', localCwd: '', renderedAt: 0, pickerMachine: '',
    },
    _nsPathPickerState: {},
    nsMachineSectionSync() {},
    nsMachineFoldersReset() {},
    _nsPathReset() {},
    getLastSessionCwd: () => '/local/app',
    _nsWorktreeUnavailable: false,
    _nsWorktreeTouched: false,
    _nsWorktreeRecommendSeq: 0,
    toggleWorktreeFields() {},
    _nsSetWorktreeHint() {},
    _nsNormalizeCwdForCompare: (value) => String(value || '').replace(/\/+$/, ''),
    _nsIsAgentWorktreePath: () => false,
    _nsAgentUsesCodeWorkspace: () => true,
    _wtTrackedDirty: () => 0,
  };
  vm.createContext(sandbox);
  vm.runInContext([
    lifted(COMMANDS_SOURCE, 'machineSelection', 'public/js/core/session-commands.js'),
    lifted(COMMANDS_SOURCE, 'machineSelectionName', 'public/js/core/session-commands.js'),
    lifted(COMMANDS_SOURCE, '_nsMachineSetHint', 'public/js/core/session-commands.js'),
    lifted(COMMANDS_SOURCE, '_nsMachinePrefillField', 'public/js/core/session-commands.js'),
    lifted(COMMANDS_SOURCE, '_selectMachineCard', 'public/js/core/session-commands.js'),
  ].join('\n'), sandbox, { filename: 'public/js/core/session-commands.js#machine-card' });
  vm.runInContext(GATE_SOURCE, sandbox, { filename: 'public/js/new-session-worktree-gate.js' });
  return { sandbox, requests, warnings, elements };
}

// The shipped wiring block for #ns-cwd, run against a stub input. The stub models the two browser
// behaviours the bug depends on: assigning `.value` puts the caret at the END, and an insert (typing or
// a CDP `Input.insertText`, which is what a paste/Playwright fill does) REPLACES the current selection.
function loadCwdWiring() {
  const start = INDEX.indexOf('// Default cwd hint');
  const end = INDEX.indexOf('\n}', start) + 2;
  assert.ok(start > 0 && end > start, 'expected the #ns-cwd wiring block in the dashboard client');

  let value = '';
  const listeners = {};
  const input = {
    id: 'ns-cwd',
    selectionStart: 0,
    selectionEnd: 0,
    get value() { return value; },
    set value(next) {
      value = String(next == null ? '' : next);
      this.selectionStart = value.length;
      this.selectionEnd = value.length;
    },
    select() { this.selectionStart = 0; this.selectionEnd = value.length; },
    insert(text) {
      const next = String(text);
      this.value = value.slice(0, this.selectionStart) + next + value.slice(this.selectionEnd);
      const caret = this.selectionStart + next.length;
      this.selectionStart = caret;
      this.selectionEnd = caret;
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatch(type) { (listeners[type] || []).forEach((fn) => fn()); },
  };
  const sandbox = {
    console,
    document: { getElementById: (id) => (id === 'ns-cwd' ? input : null) },
    _nsPathPickerState: { browseElsewhere: false },
    _nsPathOpen() {}, _nsPathHandleInput() {}, _nsScheduleMcpProfileHint() {},
    _nsPathHandleKeydown() {}, _nsPathHandleBlur() {}, _nsFetchFsSuggestions() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(INDEX.slice(start, end), sandbox, { filename: 'public/index.html#ns-cwd-wiring' });
  return input;
}

const CWD_SPELLINGS = ['~/ws/x', '~', '/home/u/x', 'C:\\x'];

describe('Windows/WSL client fixes', () => {
  test('the repair status read is CTM-relative — no /api/memda prefix', async () => {
    const { sandbox, requests } = loadRepairClient();
    await vm.runInContext('S.MD._fetchRepairStatus()', sandbox);
    assert.deepStrictEqual(repairUrls(requests), ['/api/memda/repair/status?token=ctm-token']);
    expectCtmRelative(requests);
  });

  test('start/dismiss POST to the CTM routes, host-relative and authenticated', async () => {
    const { sandbox, requests } = loadRepairClient({ reply: { ok: true } });
    await vm.runInContext('S.MD.startRepair()', sandbox);
    await vm.runInContext('S.MD.dismissRepair()', sandbox);
    const posts = requests.filter((r) => r.options.method === 'POST');
    assert.deepStrictEqual(posts.map((r) => r.url), [
      '/api/memda/repair/start?token=ctm-token',
      '/api/memda/repair/dismiss?token=ctm-token',
    ]);
    expectCtmRelative(requests);
  });

  test('a failed status read is reported, not swallowed', async () => {
    const { sandbox, warnings, requests } = loadRepairClient({ fail: true });
    await vm.runInContext('S.MD._fetchRepairStatus()', sandbox);
    await flush(); // _fetchRepairStatus fires-and-forgets, so let the rejection reach its catch
    assert.deepStrictEqual(repairUrls(requests), ['/api/memda/repair/status?token=ctm-token']);
    assert.strictEqual(warnings.length, 1, 'expected exactly one console.warn, got ' + JSON.stringify(warnings));
    assert.match(warnings[0], /repair/i);
  });

  test('a 400 cwd_not_a_git_work_tree body leaves the worktree option OFF and disabled', async () => {
    const { checkbox, hints } = await runGate({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      body: {
        error: 'cwd must be inside a Git work tree',
        code: 'cwd_not_a_git_work_tree',
        cwd: '/tmp/not-a-repo',
        hint: 'That folder is not inside a Git work tree',
      },
    });
    assert.strictEqual(checkbox.disabled, true, 'the worktree option must be disabled for a non-repo folder');
    assert.strictEqual(checkbox.checked, false, 'the worktree option must not stay checked for a non-repo folder');
    assert.strictEqual(hints[hints.length - 1], 'That folder is not inside a Git work tree');
  });

  // A non-OK answer other
  // than the definitive 400 is UNKNOWN, not a "no git" verdict. The option stays ENABLED and the
  // failure is logged; the "isn't a Git repository" copy is reserved for the two definitive "no repo"
  // answers (typed 400 cwd_not_a_git_work_tree / 200 gitTracked:false) — the gate never claims it here.
  test('any other non-OK refusal leaves worktree mode ENABLED and logs the failure', async () => {
    const { checkbox, warnings, hints } = await runGate({ ok: false, status: 500, body: { error: 'internal error', code: 'worktrees_unavailable' } });
    assert.strictEqual(checkbox.disabled, false, 'an untyped failure is UNKNOWN — worktree mode stays available');
    assert.strictEqual(warnings.length, 1, 'the failed probe is logged exactly once');
    assert.match(warnings[0], /\[ns-worktree-gate\] probe failed/);
    assert.ok(!/isn['’]t a Git repository/.test(hints[hints.length - 1] || ''), 'an unknown probe never claims "not a Git repository"');
  });

  test('a 200 with gitTracked:false still disables it', async () => {
    const { checkbox } = await runGate({ ok: true, status: 200, body: { gitTracked: false, code: 'cwd_not_a_git_work_tree', cwd: '/tmp/not-a-repo', worktrees: [] } });
    assert.strictEqual(checkbox.disabled, true);
    assert.strictEqual(checkbox.checked, false);
  });

  test('a 200 with gitTracked:true enables it', async () => {
    const { checkbox } = await runGate({ ok: true, status: 200, body: { gitTracked: true, cwd: '/tmp/other-repo', worktrees: [] } });
    assert.strictEqual(checkbox.disabled, false, 'a git-tracked folder keeps the option available');
  });

  // ──────
  // With a box machine card selected and a box-only repo path typed, the probe must carry
  // machine=<id> (not ask the HUB's filesystem, whose own "not a repo" answer would disable the box).
  // These tests pin the probe's routing, its verdicts and the copy.

  test('the probe carries machine=<id> for a box, and no machine param for This Mac', async () => {
    const box = await runGate({ ok: true, status: 200, body: { gitTracked: true, cwd: '/box/app', worktrees: [] } },
      { machine: 'box-1', cwd: '/box/app' });
    assert.strictEqual(box.requests.length, 1, 'exactly one probe');
    assert.match(box.requests[0], /[?&]machine=box-1(&|$)/, 'a box selection must route the probe: ' + box.requests[0]);

    const local = await runGate({ ok: true, status: 200, body: { gitTracked: true, cwd: '/local/app', worktrees: [] } },
      { machine: '', cwd: '/local/app' });
    assert.ok(!/[?&]machine=/.test(local.requests[0]), 'This Mac adds no machine param: ' + local.requests[0]);
    // The gate asks for the VERDICT alone, which is what lets the server answer a non-git
    // folder from the filesystem fact it already resolved instead of the rich listing of the
    // fallback project root (server/parts/51-compute-worktree.js, the `verdict=1` lane). Both
    // probes carry it — the flag is about the question, not about which machine answers it.
    assert.match(box.requests[0], /[?&]verdict=1(&|$)/, 'the box probe asks for the verdict: ' + box.requests[0]);
    assert.match(local.requests[0], /[?&]verdict=1(&|$)/, 'the This Mac probe asks for the verdict: ' + local.requests[0]);
  });

  test('a 200 gitTracked:false disables the option and shows the server hint', async () => {
    const { checkbox, hints } = await runGate({ ok: true, status: 200, body: { gitTracked: false, hint: 'H' } },
      { machine: 'box-1', cwd: '/box/plain' });
    assert.strictEqual(checkbox.disabled, true, 'a box-local non-git folder disables the option');
    assert.strictEqual(hints[hints.length - 1], 'H', 'the server hint is the copy the user reads');
  });

  test('the same verdict with no hint falls back to the default copy', async () => {
    const { checkbox, hints } = await runGate({ ok: true, status: 200, body: { gitTracked: false } },
      { machine: 'box-1', cwd: '/box/plain' });
    assert.strictEqual(checkbox.disabled, true);
    assert.match(hints[hints.length - 1], /isn’t a Git repository/, 'the default copy is the fallback only');
  });

  test('picking a machine card re-runs the probe with the NEW machine', async () => {
    const client = loadMachineChangeGate();
    await vm.runInContext('_maybeRecommendWorktreeForNewSession(true)', client.sandbox);
    const before = client.requests.length;
    vm.runInContext('_selectMachineCard("box-1")', client.sandbox);
    await flush();
    await flush();
    assert.ok(client.requests.length > before, 'a machine pick must re-run the gate');
    assert.match(client.requests[client.requests.length - 1], /[?&]machine=box-1(&|$)/,
      'the re-run probes the newly picked machine: ' + client.requests[client.requests.length - 1]);
  });

  test('the machine prefill re-runs the gate after it writes .value (no input event)', async () => {
    const client = loadMachineChangeGate();
    vm.runInContext('_selectMachineCard("box-1")', client.sandbox);   // probe #1 for box-1
    await flush();
    const before = client.requests.length;
    // The prefill writes #ns-cwd directly. Only the explicit call in _nsMachinePrefillField can
    // turn that into a fresh verdict.
    vm.runInContext('_nsMachinePrefillField(document.getElementById("ns-cwd"), { prefillCwd: "/box/app" }, "/box/other/app")', client.sandbox);
    await flush();
    await flush();
    assert.ok(client.requests.length > before, 'the prefill must re-run the gate');
    assert.match(client.requests[client.requests.length - 1], /cwd=%2Fbox%2Fother%2Fapp/);
  });

  // A probe that produced no verdict is UNKNOWN, not a "no git" verdict —
  // the option stays ENABLED and the failure is LOGGED. If the folder really isn't a repo, the create
  // still fails with the server's typed error, so leaving the option available loses nothing. The
  // "isn't a Git repository" copy is reserved for the two definitive answers.
  test('a rejected fetch leaves the option ENABLED and warns once', async () => {
    const { checkbox, warnings, hints } = await runGate({ ok: false, status: 0, body: {} }, { fail: true, machine: 'box-1', cwd: '/box/app' });
    assert.strictEqual(checkbox.disabled, false, 'a probe that never answered leaves worktree mode available');
    assert.strictEqual(warnings.length, 1, 'the failed probe is logged exactly once');
    assert.match(warnings[0], /\[ns-worktree-gate\] probe failed/);
    assert.ok(!/isn['’]t a Git repository/.test(hints[hints.length - 1] || ''), 'an unknown probe never claims "not a Git repository"');
  });

  test('a non-JSON body leaves the option ENABLED and warns once too', async () => {
    const { checkbox, warnings, hints } = await runGate({ ok: true, status: 200, nonJson: true, body: null }, { machine: 'box-1', cwd: '/box/app' });
    assert.strictEqual(checkbox.disabled, false, 'an unreadable answer is UNKNOWN — worktree mode stays available');
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /\[ns-worktree-gate\] probe failed/);
    assert.ok(!/isn['’]t a Git repository/.test(hints[hints.length - 1] || ''), 'an unknown probe never claims "not a Git repository"');
  });

  // Guard: the UNKNOWN path must not report a probe that a NEWER call owns.
  // A superseded call — the seq moved on, or the folder changed under it — returns untouched. The
  // `warnings.length === 0` assertion is what gives this teeth: without the guard the untyped path
  // would log for a call the page has already abandoned.
  test('a superseded probe (stale seq) never touches the checkbox', async () => {
    const client = loadWorktreeGate({ ok: false, status: 500, body: { error: 'x' } },
      { machine: 'box-1', cwd: '/box/app', deferred: true });
    const pending = vm.runInContext('_maybeRecommendWorktreeForNewSession(false)', client.sandbox);
    client.sandbox._nsWorktreeRecommendSeq += 1;                 // a newer call supersedes this probe
    client.reject();
    await pending;
    assert.strictEqual(client.checkbox.disabled, false, 'a superseded probe must not disable the option');
    assert.strictEqual(client.warnings.length, 0, 'a superseded probe must not warn about its own death');
  });

  test('a probe whose folder changed under it never touches the checkbox', async () => {
    const client = loadWorktreeGate({ ok: false, status: 500, body: { error: 'x' } },
      { machine: 'box-1', cwd: '/box/app', deferred: true });
    const pending = vm.runInContext('_maybeRecommendWorktreeForNewSession(false)', client.sandbox);
    client.cwdEl().value = '/box/other';                          // the user typed a new folder
    client.reject();
    await pending;
    await flush();                                                // let the re-probe for /box/other start
    assert.strictEqual(client.checkbox.disabled, false, 'the stale probe must not render a verdict');
  });

  test('the active-session match is scoped to the SELECTED machine', () => {
    const cwd = '/srv/app';
    const localOnly = new Map([['local-1', { meta: { cwd } }]]);
    const boxOnly = new Map([['box-1-s', { meta: { cwd, machine: 'box-1' } }]]);
    const call = (client) => vm.runInContext('_nsHasActiveSessionInCwd("/srv/app")', client.sandbox);

    const boxWithBoxSession = loadWorktreeGate({ ok: true, status: 200, body: {} }, { machine: 'box-1', sessions: boxOnly });
    assert.strictEqual(call(boxWithBoxSession), true, 'a box-1 session in the folder matches when box-1 is selected');

    const boxWithLocalSession = loadWorktreeGate({ ok: true, status: 200, body: {} }, { machine: 'box-1', sessions: localOnly });
    assert.strictEqual(call(boxWithLocalSession), false, 'a local session must not match while a box is selected');

    const thisMacWithLocalSession = loadWorktreeGate({ ok: true, status: 200, body: {} }, { machine: '', sessions: localOnly });
    assert.strictEqual(call(thisMacWithLocalSession), true, 'a local session matches This Mac');

    const thisMacWithBoxSession = loadWorktreeGate({ ok: true, status: 200, body: {} }, { machine: '', sessions: boxOnly });
    assert.strictEqual(call(thisMacWithBoxSession), false, 'a box session must not match This Mac');
  });

  test('the folder warning is scoped to the machine too (#ns-cwd-status copy never fires cross-machine)', async () => {
    // cwd is a subfolder of the repo root, so the ONLY reason this run can produce is the
    // active-session one — the primary-checkout recommendation is not in play.
    const probe = { ok: true, status: 200, body: { gitTracked: true, cwd: '/srv', worktrees: [] } };
    const local = await runGate(probe,
      { machine: 'box-1', cwd: '/srv/app', sessions: new Map([['local-1', { meta: { cwd: '/srv/app' } }]]) });
    assert.strictEqual(local.hints[local.hints.length - 1], 'Isolated branch & files for parallel work',
      'a session on another machine must not recommend isolation here');

    const same = await runGate(probe,
      { machine: 'box-1', cwd: '/srv/app', sessions: new Map([['box-1-s', { meta: { cwd: '/srv/app', machine: 'box-1' } }]]) });
    assert.strictEqual(same.hints[same.hints.length - 1], 'Recommended: another active session uses this directory');
  });

  // The gate must compare the server's own view of the requested folder
  // (`requestedCwdResolved`) against its `cwd`, never the TYPED field, so a `~`-spelled folder is
  // treated exactly like its absolute spelling.
  test('a `~/<repo>` folder is Recommended + checked exactly like its absolute spelling', async () => {
    const body = {
      gitTracked: true,
      cwd: '/home/u/ws/x',
      requestedCwdResolved: '/home/u/ws/x',
      worktrees: [{ isMain: true }],
    };
    const tilde = await runGate({ ok: true, status: 200, body }, { cwd: '~/ws/x' });
    assert.strictEqual(tilde.checkbox.checked, true, 'the `~/…` spelling names the same folder as its expansion');
    assert.strictEqual(tilde.checkbox.disabled, false, 'the option stays available');
    assert.strictEqual(tilde.hints[tilde.hints.length - 1], 'Recommended: code agent in the primary checkout');

    const absolute = await runGate({ ok: true, status: 200, body }, { cwd: '/home/u/ws/x' });
    assert.strictEqual(absolute.checkbox.checked, true, 'the absolute spelling behaves identically');
    assert.strictEqual(absolute.hints[absolute.hints.length - 1], 'Recommended: code agent in the primary checkout');
  });

  test('a folder the server resolves BELOW the repo root stays neutral, tilde or not', async () => {
    // The server resolved the requested folder to a SUBDIRECTORY of the repository, so it is not the
    // primary checkout itself: the option stays available and nothing is recommended.
    const body = {
      gitTracked: true,
      cwd: '/home/u/ws/x',
      requestedCwdResolved: '/home/u/ws/x/sub',
      worktrees: [{ isMain: true }],
    };
    const tilde = await runGate({ ok: true, status: 200, body }, { cwd: '~/ws/x/sub' });
    assert.strictEqual(tilde.checkbox.disabled, false);
    assert.strictEqual(tilde.checkbox.checked, false);
    assert.strictEqual(tilde.hints[tilde.hints.length - 1], 'Isolated branch & files for parallel work');
  });

  test('a probe that predates `requestedCwdResolved` keeps the previous comparison', async () => {
    const { checkbox, hints } = await runGate({
      ok: true,
      status: 200,
      body: { gitTracked: true, cwd: '/home/u/ws/x', worktrees: [{ isMain: true }] },
    }, { cwd: '/home/u/ws/x' });
    assert.strictEqual(checkbox.checked, true);
    assert.strictEqual(hints[hints.length - 1], 'Recommended: code agent in the primary checkout');
  });

  test('the gate never disables Create', () => {
    assert.doesNotMatch(GATE_SOURCE, /btn[.\s]*primary|createBtn|ns-create/, 'the gate touches the worktree option only');
    assert.doesNotMatch(GATE_SOURCE, /\.disabled\s*=\s*true/, 'nothing in the gate writes a literal disabled=true');
  });

  test('the gate lives in its own file, which the page loads by tag', () => {
    const at = INDEX_SOURCE.indexOf('<script src="js/new-session-worktree-gate.js');
    assert.ok(at > 0, 'public/index.html must load the gate module by tag');
    assert.ok(INDEX_SOURCE.indexOf('<script src="js/core/session-commands.js') < at, 'loaded after session-commands.js');
    assert.ok(INDEX_SOURCE.indexOf('<script src="js/new-session-machine-section.js') < at, 'loaded after the machine section');
    assert.doesNotMatch(INDEX_SOURCE, /^function _maybeRecommendWorktreeForNewSession\(/m, 'the moved gate is not duplicated in the page');
  });

  test('the four spellings round-trip through the focus seed and the input path', () => {
    for (const typed of CWD_SPELLINGS) {
      const input = loadCwdWiring();
      input.dispatch('focus');                       // the shipped default hint writes its seed
      assert.strictEqual(input.value, '~/', 'the focus seed should still offer the ~/ default');
      input.insert(typed);                           // type or paste into the focused field
      input.dispatch('input');                       // the shipped input listener
      assert.strictEqual(input.value, typed, `typed ${JSON.stringify(typed)} read back as ${JSON.stringify(input.value)}`);
    }
  });

  test('a value that arrives already doubled collapses to a single ~/', () => {
    const input = loadCwdWiring();
    input.value = '~/~/ws/project';
    input.dispatch('input');
    assert.strictEqual(input.value, '~/ws/project');
  });

  test('_nsPathReset keeps the four spellings verbatim and canonicalises a doubled one', () => {
    const reset = (value) => {
      const input = { id: 'ns-cwd', value: '' };
      const sandbox = {
        console,
        document: { getElementById: (id) => (id === 'ns-cwd' ? input : null) },
        _nsPathPickerState: {},
        _nsPathRenderSuggestions() {}, _nsPathUpdateValidation() {},
        _nsPathLoadProjects() {}, _nsPathRefreshHostStatus() {},
      };
      vm.createContext(sandbox);
      vm.runInContext(lifted(INDEX, '_nsPathReset', 'public/index.html'), sandbox, { filename: 'public/index.html#_nsPathReset' });
      vm.runInContext(`_nsPathReset(${JSON.stringify(value)})`, sandbox);
      return input.value;
    };
    for (const spelling of CWD_SPELLINGS) assert.strictEqual(reset(spelling), spelling);
    assert.strictEqual(reset('~/~/ws/x'), '~/ws/x');
  });

  test('the create-folder suggestion does not prefix a rooted path with ~/', () => {
    const suggest = (query) => {
      const sandbox = {
        console,
        _nsPathPickerState: {
          prefillCwd: '', tree: null, showAllWt: {}, createCwd: '',
          fsSuggest: { q: query, entries: [], segment: '', typedExists: false },
        },
        _nsPathCollectProjects: () => ({ byKey: new Map(), projects: [] }),
        _nsNormalizeCwdForCompare: (value) => String(value || '').replace(/\/+$/, ''),
        _nsPathShorten: (value) => String(value || ''),
        _nsPathMatchesQuery: () => false,
        _nsProjectHiddenByDefault: () => true,
        _nsProjectIsExpanded: () => false,
        NS_WORKTREE_CAP: 5,
      };
      vm.createContext(sandbox);
      vm.runInContext(lifted(INDEX, '_nsPathBuildSuggestions', 'public/index.html'), sandbox, { filename: 'public/index.html#_nsPathBuildSuggestions' });
      const items = vm.runInContext('_nsPathBuildSuggestions(' + JSON.stringify(query) + ', { prefillCwd: "" })', sandbox);
      const created = items.filter((item) => item.kind === 'create');
      return created.length ? created[0].path : null;
    };
    assert.strictEqual(suggest('C:\\x'), 'C:\\x', 'a Windows drive path must not be prefixed with ~/');
    assert.strictEqual(suggest('/home/u/x'), '/home/u/x', 'an absolute POSIX path must not be prefixed with ~/');
    assert.strictEqual(suggest('ws/x'), '~/ws/x', 'a bare relative name is still offered home-relative');
  });
});

// ──────
// The create-path failure BACKSTOP. The harness runs the SHIPPED createSession (session-commands.js),
// whose `.catch` owns the fallback (the toast and the Create re-enable for every non-typed failure and
// the guard that renders the choice for a cwd_not_a_git_work_tree refusal), together with the
// SHIPPED _nsRenderCreateBlocked / _nsDismissCreateBlocked (public/index.html, beside
// _nsPathUpdateValidation — the two choice actions only, no toast of their own), with
// _wtCreateWithProgress / `send` / `closeModal` / `toast` stubbed. It proves the dialog state, the
// rendered choice and the _doCreate argument — NOT a real HTTP round trip (that is a real browser
// on /ctm-dev).
// This flow is NOT covered here — see the note below the block.

const WRONG_TREE = Object.assign(new Error('cwd must be inside a Git work tree'), {
  code: 'cwd_not_a_git_work_tree',
  hint: 'Not a Git repository: create here without a worktree.',
});

// A DOM rich enough for createSession + the notice: getElementById, querySelector('#id .a.b'), and
// createElement whose nodes register their id the moment they are inserted.
function createCreateFailureDom() {
  const byId = new Map();
  const focusLog = [];
  const classesOf = (el) => String(el.className || '').split(/\s+/).filter(Boolean);
  const hasClass = (el, cls) => classesOf(el).includes(cls);
  const walk = (el, out = []) => { for (const child of el.children) { out.push(child); walk(child, out); } return out; };
  const register = (root) => { if (root.id) byId.set(root.id, root); for (const child of root.children) register(child); };
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: '', className: '', value: '', type: '', textContent: '',
      checked: false, disabled: false,
      style: {}, attributes: {}, children: [], parentNode: null, onclick: null,
      appendChild(child) { return this.insertBefore(child, null); },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const index = ref ? this.children.indexOf(ref) : -1;
        if (index >= 0) this.children.splice(index, 0, child); else this.children.push(child);
        child.parentNode = this;
        register(this);
        return child;
      },
      removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
      focus() { focusLog.push(this); },
    };
    el.classList = {
      add(name) { if (!hasClass(el, name)) el.className = (String(el.className) + ' ' + name).trim(); },
      remove(name) { el.className = classesOf(el).filter((c) => c !== name).join(' '); },
      contains(name) { return hasClass(el, name); },
    };
    return el;
  };

  const modal = makeEl('div');
  modal.id = 'new-session-modal';
  modal.className = 'modal new-session-modal';
  const footer = makeEl('div');
  footer.className = 'btn-row ns-footer';
  const footerCancel = makeEl('button');
  footerCancel.className = 'btn';
  footerCancel.textContent = 'Cancel';
  const create = makeEl('button');
  create.className = 'btn primary';
  create.textContent = 'Create';
  footer.appendChild(footerCancel);
  footer.appendChild(create);
  modal.appendChild(footer);
  const status = makeEl('div');
  status.id = 'ns-cwd-status';
  status.className = 'ns-path-validation';
  status.setAttribute('aria-live', 'polite');
  modal.appendChild(status);
  const cwd = makeEl('input');
  cwd.id = 'ns-cwd';
  modal.appendChild(cwd);
  const label = makeEl('input');
  label.id = 'ns-label';
  modal.appendChild(label);
  const agent = makeEl('input');
  agent.id = 'ns-agent';
  agent.value = 'claude:';
  modal.appendChild(agent);
  const worktree = makeEl('input');
  worktree.id = 'ns-worktree';
  worktree.checked = true;
  modal.appendChild(worktree);
  const machine = makeEl('input');
  machine.id = 'ns-machine';
  machine.value = '';
  modal.appendChild(machine);
  const profile = makeEl('select');
  profile.id = 'ns-mcp-profile';
  profile.value = 'core';
  modal.appendChild(profile);
  const wtName = makeEl('input');
  wtName.id = 'ns-worktree-name';
  modal.appendChild(wtName);
  register(modal);

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag),
    querySelector: (selector) => {
      const match = /^#([\w-]+)\s+(.+)$/.exec(String(selector || ''));
      if (!match) return null;
      const root = byId.get(match[1]);
      if (!root) return null;
      const wanted = match[2].split('.').filter(Boolean);
      return walk(root).find((el) => wanted.every((cls) => hasClass(el, cls))) || null;
    },
    querySelectorAll: () => [],
    addEventListener() {},
  };
  return { document, byId, modal, footer, status, cwd, label, worktree, create, agent, focusLog };
}

// The two notice actions carry this class, so "exactly one notice" is countable.
const BLOCKED_ACTION_CLASS = 'ns-create-blocked-action';
const blockedActions = (client) => client.dom.footer.children
  .filter((child) => String(child.className).split(/\s+/).includes(BLOCKED_ACTION_CLASS));

function loadCreateFailure(options = {}) {
  const dom = createCreateFailureDom();
  const opts = Object.assign({ cwd: '/home/example/not-a-repo', label: 'session', fail: null }, options);
  dom.cwd.value = opts.cwd;
  dom.label.value = opts.label;
  dom.worktree.checked = opts.worktree !== false;
  const sent = [];
  const toasts = [];
  const closed = [];
  const worktreeCalls = [];
  const sandbox = {
    console,
    document: dom.document,
    window: {},
    state: { token: 'test-token', sessions: new Map(), activeTab: null },
    PendingCreate: null,
    _nsPathPickerState: { createCwd: '', fsSuggest: null, machine: '' },
    _nsPathUpdateValidation() {
      dom.status.className = 'ns-path-validation';
      dom.status.textContent = 'Typed path. Press Down to choose a known folder, or Create to use it.';
    },
    _nsPathEffectiveQuery: (value) => String(value || ''),
    _nsNormalizeCwdForCompare: (value) => String(value || '').replace(/\/+$/, ''),
    _nsRememberMcpProfileForCwd() {},
    _nsWorktreeNamespaceForAgent: () => 'claude',
    _estimateNewSessionTermDims: () => null,
    machineUpdatingToastText: () => '',
    toast: (message, toastOpts) => { toasts.push({ message, opts: toastOpts || {} }); },
    send: (msg) => { sent.push(msg); return true; },
    closeModal: (id) => { closed.push(id); },
    toggleWorktreeFields() {},
    _wtCreateWithProgress: (body, progress) => {
      worktreeCalls.push({ body, progress });
      if (opts.fail) return Promise.reject(opts.fail);
      return Promise.resolve({ path: '/home/example/.worktrees/wt-x' });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext([
    lifted(COMMANDS_SOURCE, 'machineSelection', 'public/js/core/session-commands.js'),
    lifted(COMMANDS_SOURCE, 'createSession', 'public/js/core/session-commands.js'),
    lifted(INDEX, '_nsRenderCreateBlocked', 'public/index.html'),
    lifted(INDEX, '_nsDismissCreateBlocked', 'public/index.html'),
  ].join('\n'), sandbox, { filename: 'wp3-create-failure.js' });
  return { sandbox, dom, sent, toasts, closed, worktreeCalls, run: () => vm.runInContext('createSession()', sandbox) };
}

// The promise chain settles over a couple of microtasks; one setImmediate usually does, two always.
const settle = async () => { await flush(); await flush(); };

test('on cwd_not_a_git_work_tree the dialog stays open with the hint and the two-action choice', async () => {
  const client = loadCreateFailure({ fail: WRONG_TREE });
  client.run();
  await settle();
  assert.deepStrictEqual(client.closed, [], 'the dialog is never closed by a failed create');
  assert.strictEqual(client.dom.status.textContent, WRONG_TREE.hint, 'the hint is written into #ns-cwd-status');
  assert.strictEqual(client.dom.status.classList.contains('warning'), true, 'tone warning');
  assert.strictEqual(blockedActions(client).length, 2, 'two actions are rendered');
  const cont = client.dom.byId.get('ns-create-blocked-continue');
  const cancel = client.dom.byId.get('ns-create-blocked-cancel');
  assert.strictEqual(cont.textContent, 'Create without a worktree');
  assert.strictEqual(cancel.textContent, 'Cancel');
  assert.strictEqual(cont.parentNode, client.dom.footer, 'the actions live inside the dialog footer');
  assert.strictEqual(cancel.parentNode, client.dom.footer);
  assert.deepStrictEqual(client.toasts, [], 'the typed refusal is never toasted');
});

test('"Create without a worktree" unchecks #ns-worktree and creates in the typed cwd', async () => {
  const cwd = '/home/example/not-a-repo';
  const client = loadCreateFailure({ fail: WRONG_TREE, cwd });
  client.run();
  await settle();
  assert.strictEqual(client.dom.worktree.checked, true, 'the option is still checked before the choice');
  client.dom.byId.get('ns-create-blocked-continue').onclick();
  assert.strictEqual(client.dom.worktree.checked, false, 'the worktree option is cleared');
  assert.strictEqual(client.sent.length, 1, 'exactly one create frame');
  assert.strictEqual(client.sent[0].type, 'create');
  assert.strictEqual(client.sent[0].cwd, cwd, '_doCreate received the typed cwd');
  assert.deepStrictEqual(client.closed, ['new-session-modal'], 'only the success path closes the dialog');
});

test('"Cancel" dismisses the notice and keeps the dialog open with every input intact', async () => {
  const client = loadCreateFailure({ fail: WRONG_TREE, cwd: '/home/example/keep-me', label: 'Keep this' });
  client.run();
  await settle();
  client.dom.byId.get('ns-create-blocked-cancel').onclick();
  assert.strictEqual(blockedActions(client).length, 0, 'the notice is gone');
  assert.deepStrictEqual(client.closed, [], 'the dialog stays open');
  assert.strictEqual(client.dom.cwd.value, '/home/example/keep-me', 'the folder is not cleared');
  assert.strictEqual(client.dom.label.value, 'Keep this', 'the title is not cleared');
  assert.strictEqual(client.dom.worktree.checked, true, 'the worktree option is not cleared');
  assert.match(client.dom.status.textContent, /Typed path/, 'the live region returns to its ordinary copy');
});

test('any other failure code keeps today\'s toast and renders no choice', async () => {
  const nameConflict = Object.assign(new Error('Invalid worktree name. Use alphanumeric, hyphens, underscores only.'), {
    code: 'WORKTREE_CREATE_HTTP_ERROR',
  });
  const client = loadCreateFailure({ fail: nameConflict });
  client.run();
  await settle();
  assert.strictEqual(blockedActions(client).length, 0, 'no choice is rendered for an untyped failure');
  assert.strictEqual(client.toasts.length, 1, 'exactly one toast');
  assert.strictEqual(client.toasts[0].opts.type, 'error');
  assert.match(client.toasts[0].message, /^Worktree error: Invalid worktree name\./);
  assert.deepStrictEqual(client.closed, [], 'the dialog stays open');
  assert.strictEqual(client.dom.create.disabled, false, 'Create is re-enabled');
  assert.strictEqual(client.dom.create.textContent, 'Create');
});

test('two failures in a row leave exactly one notice', async () => {
  const client = loadCreateFailure({ fail: WRONG_TREE });
  client.run();
  await settle();
  assert.strictEqual(blockedActions(client).length, 2, 'the first failure renders one notice');
  client.run();                       // the user clicks Create again against the same non-repo folder
  await settle();
  assert.strictEqual(blockedActions(client).length, 2, 'the second failure replaces it, never stacks');
  assert.strictEqual(client.dom.footer.children.filter((c) => c.id === 'ns-create-blocked-continue').length, 1);
  assert.strictEqual(client.dom.footer.children.filter((c) => c.id === 'ns-create-blocked-cancel').length, 1);
  assert.deepStrictEqual(client.toasts, []);
});

test('#ns-cwd-status is an aria-live region and focus moves to it', async () => {
  assert.match(INDEX_SOURCE, /id="ns-cwd-status"[^>]*aria-live="polite"/,
    'the notice slot is a live region in the shipped markup');
  const client = loadCreateFailure({ fail: WRONG_TREE });
  client.run();
  await settle();
  assert.strictEqual(client.dom.status.getAttribute('tabindex'), '-1', 'a div needs tabindex=-1 to take focus');
  assert.strictEqual(client.dom.focusLog[client.dom.focusLog.length - 1], client.dom.status, 'focus lands on the notice');
});

// _wtCreateWithProgress must reject a 2xx that carries neither
// `jobId` nor `error`, never report it as success. The real panel program is loaded (js/app/worktrees-panel.js)
// with a recorder `fetch`, so this is the shipped code path, not a copy.
function loadPanelWithFetch(fetchImpl) {
  const shim = require('./helpers/mr-dom-shim.js');
  const savedDocument = globalThis.document;
  const savedWindow = globalThis.window;
  shim.installDocument();
  const context = {
    console,
    document: globalThis.document,
    window: globalThis.window,
    setTimeout,
    clearTimeout,
    AbortController,
    URL,
    fetch: fetchImpl,
    state: { token: 'tok-wp3' },
    closeModal() {},
    toast() {},
    PendingCreate: { noteWorktree() {} },
    _wtCreateRequestId: () => 'req-wp3-test',
    _wtDelay: () => Promise.resolve(),
  };
  return { context, restore: () => {
    if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument;
    if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
  } };
}

test('a 2xx with neither jobId nor error REJECTS instead of returning a phantom success', async () => {
  const panelProgram = await captureFrontendProgram('js/app/worktrees-panel.js');
  const calls = [];
  const { context, restore } = loadPanelWithFetch(async (url, options) => {
    calls.push({ url: String(url), method: (options && options.method) || 'GET' });
    return { ok: true, status: 200, json: async () => ({}) };
  });
  try {
    runFrontendProgram(panelProgram, context);
    await assert.rejects(
      () => context._wtCreateWithProgress({ name: 'feat' }, {}),
      (error) => {
        assert.strictEqual(typeof error.code, 'string', 'the phantom success is a typed failure');
        assert.notStrictEqual(error.code, 'WORKTREE_CREATE_HTTP_ERROR');
        return true;
      },
    );
    assert.strictEqual(calls.length, 1, 'the create is attempted once');
  } finally { restore(); }
});

test('the box\'s own refusal code and hint survive onto the thrown error, un-retried', async () => {
  const panelProgram = await captureFrontendProgram('js/app/worktrees-panel.js');
  const calls = [];
  const { context, restore } = loadPanelWithFetch(async (url, options) => {
    calls.push({ url: String(url), method: (options && options.method) || 'GET' });
    return {
      ok: false, status: 400,
      json: async () => ({ error: 'cwd must be inside a Git work tree', code: 'cwd_not_a_git_work_tree', hint: 'H' }),
    };
  });
  try {
    runFrontendProgram(panelProgram, context);
    await assert.rejects(
      () => context._wtCreateWithProgress({ name: 'feat' }, {}),
      (error) => {
        assert.strictEqual(error.code, 'cwd_not_a_git_work_tree', 'the box names the class, not the client');
        assert.strictEqual(error.hint, 'H', 'the server hint travels with it');
        assert.strictEqual(error.status, 400, 'the status is preserved');
        return true;
      },
    );
    assert.strictEqual(calls.length, 1, 'a definite HTTP refusal is never retried');
  } finally { restore(); }
});
