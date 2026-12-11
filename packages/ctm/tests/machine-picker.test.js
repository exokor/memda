'use strict';

// The desktop machine picker.
//
// The presenters under test are the SHIPPED ones in public/js/core/session-commands.js, sliced out
// exactly the way tests/worktree-ui.test.js slices the machine surfaces block, so a client
// regression fails here rather than in a copy of the client. The APG combobox itself is
// window.CtmModelPicker (no fifth copy), so the popover contract is pinned against a fake
// component that records open() and drives onClose — the picker's own internals are its own tests'.
//
// A 1280x720 modal with 20 machines and the real-browser render spec are the lead's.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
// The file-size freeze ledger has ONE reader: tests/helpers/file-size-ceiling.js. Never re-read
// lint/file-size-freeze.json here, and never re-implement the line count.
const { lineCount, frozenCeiling } = require('./helpers/file-size-ceiling');
const COMMANDS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-commands.js'), 'utf8');
// The picker's DOM-free presenters (order / search text / load line / groups / labels) moved
// into the ONE shared copy that public/index.html loads before session-commands.js. The vm gets the
// same order as the page: shared first, then the two session-commands slices.
const SHARED_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-shared.js'), 'utf8');
// The pool module's own 1500-line split: the hub-bridge access surface, loaded by the pages first.
const HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
// The box folder sources, and the sidebar's recent-machine URL spelling they ride on. Both are
// classic scripts public/index.html loads before session-commands.js, so the vm follows the page.
const MACHINE_FOLDERS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'new-session-machine-folders.js'), 'utf8');
const RECENT_SOURCE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'recent-machine-source.js'), 'utf8');
// The disclosure toggle + inline filter module, loaded by public/index.html right after
// session-commands.js — renderNewSessionMachineCards calls into it, so the vm needs it too. Its own
// Suite lives in tests/new-session-machine-section.test.js.
const SECTION_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'new-session-machine-section.js'), 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'css', 'app.css'), 'utf8');

// The clock every render is pinned to. It is read ONCE, here: staleness assertions compare against
// this value (never against a clock read inside the code under test), and the "Recent" seeds
// stay recent for the popover path, which legitimately stamps itself with Date.now().
const NOW = Date.now();
const STALE_MS = 3 * 60000;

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
  // renderer reads back: the machine label is the disclosure toggle; toggle, grid, the
  // hidden input and the hint are siblings (no wrapper — the module hides each of them itself).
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
  // The cwd field `_selectMachineCard` remembers as `localCwd` and the same-repo prefill
  // writes into — without it both hint paths short-circuit on a null element.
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

// A stand-in for window.CtmModelPicker: it records the open() options and can drive onClose, which
// is the whole contract the picker owns (the listbox/ARIA behaviour is model-picker.test's).
function fakePicker() {
  const opened = [];
  return {
    opened,
    open(opts) {
      opened.push(opts);
      return { close(reason) { if (typeof opts.onClose === 'function') opts.onClose(reason || 'api'); } };
    },
  };
}

function loadMachineClient(machines = []) {
  // Same two slices (and the same order) as tests/worktree-ui.test.js: the chip block declares the
  // card-state table the surfaces block reads.
  const chipStart = COMMANDS_SOURCE.indexOf('// ── Machine chip');
  const chipEnd = COMMANDS_SOURCE.indexOf('function createSessionsOverviewTab()');
  const surfacesStart = COMMANDS_SOURCE.indexOf('// Machine surfaces');
  // The Settings → Machines card (and its `_initMachinesCard();` call site) is gone; the
  // surfaces block now ends where the next marker begins.
  const surfacesEnd = COMMANDS_SOURCE.indexOf('// ── Resume-blocked open-on-machine');
  assert.ok(chipStart > 0 && chipEnd > chipStart, 'expected the machine chip block');
  assert.ok(surfacesStart > 0 && surfacesEnd > surfacesStart, 'expected the machine surfaces block');

  const dom = createDom();
  const resets = { count: 0 };
  const context = {
    console,
    location: { hash: '', hostname: 'localhost' },
    window: {},
    state: { token: 'test-token' },
    document: dom.document,
    timeAgo: () => '5m ago',
    _nsPathReset: () => { resets.count += 1; },
    _nsPathPickerState: { machine: '', projectsLoaded: false, projects: [] },
    // index.html's own comparer, the picker's sidebar state and its filter — the box folder
    // module and the collector read all four.
    _nsNormalizeCwdForCompare: (value) => String(value || '').replace(/\/+$/, ''),
    currentProjectFilter: '',
    allRecentSessions: [],
    getLastSessionCwd: () => '/Users/example-someone/last',
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ machines }) }),
  };
  vm.createContext(context);
  vm.runInContext(HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  vm.runInContext(RECENT_SOURCE_SOURCE, context, { filename: 'js/core/recent-machine-source.js' });
  vm.runInContext(MACHINE_FOLDERS_SOURCE, context, { filename: 'js/core/new-session-machine-folders.js' });
  vm.runInContext(COMMANDS_SOURCE.slice(chipStart, chipEnd), context, { filename: 'session-commands.js#machine-chip' });
  vm.runInContext(COMMANDS_SOURCE.slice(surfacesStart, surfacesEnd), context, { filename: 'session-commands.js#machine-surfaces' });
  vm.runInContext(SECTION_SOURCE, context, { filename: 'js/new-session-machine-section.js' });
  return { context, dom, resets };
}

// The view/report objects are built inside the vm realm, so compare them structurally.
const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const cardFor = (grid, value) => grid.children.find((card) => String(card.dataset.value || '') === value) || null;
const childWithClass = (node, cls) => node.children.find((child) => String(child.className).split(/\s+/).includes(cls)) || null;
// The name/sub/load lines now live inside .ns-card-text, so a card's own line lookup is a
// DESCENDANT search (the DOM stub's querySelectorAll walks the subtree, like the real one).
const lineInCard = (card, cls) => (card && typeof card.querySelectorAll === 'function'
  ? card.querySelectorAll('.' + cls)[0] || null : null);
const cardValues = (grid) => grid.children.map((card) => String(card.dataset.value || '')).join(',');
// Mirrors model-picker's rowSearchText filter: a row with a `search` string searches exactly it.
const searchRows = (rows, query) => rows.filter((row) => String(row.search == null ? row.label : row.search)
  .toLowerCase().indexOf(String(query).toLowerCase()) !== -1);
const allPickerRows = (loaded) => (loaded.groups || []).flatMap((group) => group.rows);
const groupOf = (loaded, id) => (loaded.groups || []).find((group) => group.id === id) || null;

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

// ──────────────────────────────────────────────────────────────────────────────────────────────
test('two machines render the card count and order of today, plus the load line', () => {
  const client = loadMachineClient();
  const rows = [machine('box-2', { stats: sample(7, 0) }), machine('box-1', { stats: sample(12, 3) })];
  assert.strictEqual(client.context.renderNewSessionMachineCards(rows, NOW), true);

  const grid = client.dom.grid;
  // Today's shape: This Mac first, then the registry order, nothing else.
  assert.strictEqual(cardValues(grid), ',box-2,box-1');
  assert.strictEqual(grid.children.length, 3, 'no "All machines" card below the limit');
  assert.strictEqual(cardFor(grid, '').classList.contains('selected'), true, 'This Mac starts selected');

  // The third line, on the machine cards only.
  const card = cardFor(grid, 'box-1');
  assert.strictEqual(lineInCard(card, 'ns-card-load').textContent, 'CPU 12% · 3 running');
  assert.strictEqual(lineInCard(cardFor(grid, 'box-2'), 'ns-card-load').textContent, 'CPU 7% · 0 running');
  assert.strictEqual(lineInCard(cardFor(grid, ''), 'ns-card-load'), null, 'This Mac has its own card, not a sample');
});

test('a stats-less box keeps the two-line card of today (the field is absent, not empty)', () => {
  const client = loadMachineClient();
  client.context.renderNewSessionMachineCards([machine('box-1')], NOW);
  const card = cardFor(client.dom.grid, 'box-1');
  assert.strictEqual(lineInCard(card, 'ns-card-load'), null);
  // The icon, then ONE text wrapper holding the name and sub lines. Tall/wide, the
  // wrapper is a centered column, so the card's computed layout is today's.
  assert.deepStrictEqual(card.children.map((child) => child.className), ['ns-card-icon', 'ns-card-text']);
  assert.deepStrictEqual(childWithClass(card, 'ns-card-text').children.map((child) => child.className),
    ['ns-card-name', 'ns-card-sub']);
  const view = client.context.machineCardView(machine('box-1'), NOW);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(view, 'load'), false);
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
test('twelve seeded machines render exactly five cards — This Mac, the top three, and All machines', () => {
  const client = loadMachineClient();
  assert.strictEqual(client.context.renderNewSessionMachineCards(seedTwelve(), NOW), true);

  const grid = client.dom.grid;
  assert.strictEqual(grid.children.length, 5, 'exactly five cards');
  assert.strictEqual(cardValues(grid), ',box-1,box-2,box-3,__all_machines__');
  // The three favorites are the top three (favorite DESC, then lastUsedAt DESC — box-1 is newest).
  assert.deepStrictEqual(
    grid.children.slice(1, 4).map((card) => card.dataset.value),
    ['box-1', 'box-2', 'box-3']);
  // The fifth card names the all-machines node and is a real button for the APG keyboard contract.
  const all = cardFor(grid, '__all_machines__');
  assert.strictEqual(childWithClass(all, 'ns-card-name').textContent, 'All machines (13)…');
  assert.strictEqual(all.getAttribute('role'), 'button');
  assert.strictEqual(all.getAttribute('tabindex'), '0');
  assert.strictEqual(all.getAttribute('aria-haspopup'), 'dialog');
  // HUB: the unreachable box is absent from the card row (it renders no card at all).
  assert.strictEqual(cardFor(grid, 'box-11'), null);
});

test('the popover search for "gb10" finds the Box A row, and offline rows are disabled with their last-seen reason', async () => {
  const client = loadMachineClient();
  const picker = fakePicker();
  client.context.window.CtmModelPicker = picker;
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);

  const all = cardFor(client.dom.grid, '__all_machines__');
  assert.strictEqual(typeof all.onclick, 'function', 'the card opens the popover');
  all.onclick();
  assert.strictEqual(picker.opened.length, 1);
  assert.strictEqual(picker.opened[0].title, 'Choose machine');
  assert.strictEqual(picker.opened[0].anchor, all);
  assert.strictEqual(picker.opened[0].tabs.length, 1, 'one tab');

  const loaded = plain(await picker.opened[0].tabs[0].loadRows());
  assert.deepStrictEqual(loaded.groups.map((group) => group.id), ['favorites', 'recent', 'all', 'offline']);

  // Search: exactly the Box A row answers "gb10" (hostname box-a-gb10 / gpu NVIDIA GB10).
  const hits = searchRows(allPickerRows(loaded), 'gb10');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].label, 'Box A GB10');
  assert.strictEqual(hits[0].data.instanceId, 'box-12');
  assert.match(hits[0].search, /nvidia gb10/, 'the gpu name is part of the search text');

  // The offline rows (unknown + unreachable) are disabled with the reason a search looks for.
  const offline = groupOf(loaded, 'offline');
  assert.deepStrictEqual(offline.rows.map((row) => row.data.instanceId), ['box-11', 'box-10']);
  assert.strictEqual(offline.rows[0].disabled.reason, 'never seen');
  assert.strictEqual(offline.rows[1].disabled.reason, 'last seen 5m ago');
  // Only the offline rows are disabled — in whichever group they are listed (All and Offline).
  assert.deepStrictEqual(
    [...new Set(allPickerRows(loaded).filter((row) => row.disabled).map((row) => row.data.instanceId))],
    ['box-11', 'box-10']);

  // A card-row machine is reachable in the popover too, and carries its live numbers as sublabel.
  const box5 = allPickerRows(loaded).find((row) => row.data.instanceId === 'box-5');
  assert.strictEqual(box5.disabled, undefined);
  assert.strictEqual(box5.sublabel, 'CPU 15% · 5 running');
});

test('an offline machine can never be committed from the popover', async () => {
  const client = loadMachineClient();
  const picker = fakePicker();
  client.context.window.CtmModelPicker = picker;
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);
  cardFor(client.dom.grid, '__all_machines__').onclick();

  const tab = picker.opened[0].tabs[0];
  const offlineRow = plain(await tab.loadRows()).groups.find((group) => group.id === 'offline').rows[0];
  assert.strictEqual(tab.actions[0].disabled(offlineRow), true, 'the primary action is locked on an offline row');
  assert.deepStrictEqual(plain(await tab.onApply(offlineRow)), { ok: false, message: 'That machine cannot be selected.' });
  assert.strictEqual(client.dom.hidden.value, '', 'the selection never moves to an unreachable box');
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
function keydownEvent(keyName) {
  return { key: keyName, prevented: false, preventDefault() { this.prevented = true; } };
}

test('Enter (and Space) on the All machines card opens the picker, and closing returns focus to the card', () => {
  const client = loadMachineClient();
  const picker = fakePicker();
  client.context.window.CtmModelPicker = picker;
  client.context.renderNewSessionMachineCards(seedTwelve(), NOW);

  const all = cardFor(client.dom.grid, '__all_machines__');
  const keydown = all.listeners.keydown;
  assert.strictEqual(Array.isArray(keydown) && keydown.length, 1, 'the card is keyboard-operable');

  const enter = keydownEvent('Enter');
  keydown[0](enter);
  assert.strictEqual(enter.prevented, true, 'Enter is consumed, never a page scroll');
  assert.strictEqual(picker.opened.length, 1);
  assert.strictEqual(picker.opened[0].anchor, all, 'the card is the popover anchor (focus returns there)');
  assert.strictEqual(picker.opened[0].title, 'Choose machine');

  // Closing drives onClose, which puts focus back on the live card.
  client.dom.focusLog.length = 0;
  picker.opened[0].onClose('escape');
  assert.deepStrictEqual(client.dom.focusLog, [all]);

  // Space opens it too; an unrelated key does not.
  keydown[0](keydownEvent(' '));
  assert.strictEqual(picker.opened.length, 2);
  keydown[0](keydownEvent('Tab'));
  assert.strictEqual(picker.opened.length, 2, 'Tab is not swallowed');
});

test('choosing a row makes it the selected card and replaces the third top card for this modal only', async () => {
  const rows = seedTwelve();
  // The modal open path (loadNewSessionMachines) is what forgets the pick, so the fetch stub must
  // answer with the same roster.
  const client = loadMachineClient(rows);
  const picker = fakePicker();
  client.context.window.CtmModelPicker = picker;
  client.context.renderNewSessionMachineCards(rows, NOW);

  cardFor(client.dom.grid, '__all_machines__').onclick();
  const tab = picker.opened[0].tabs[0];
  const loaded = plain(await tab.loadRows());
  const box8 = allPickerRows(loaded).find((row) => row.data.instanceId === 'box-8');
  assert.strictEqual(tab.actions[0].disabled(box8), false, 'a reachable row is committable');

  assert.deepStrictEqual(plain(await tab.onApply(box8)), { ok: true });
  // It replaces the THIRD top card, and it is the selected machine.
  assert.strictEqual(cardValues(client.dom.grid), ',box-1,box-2,box-8,__all_machines__');
  assert.strictEqual(client.dom.hidden.value, 'box-8');
  assert.strictEqual(client.context.machineQueryParam(), '&machine=box-8');
  assert.strictEqual(cardFor(client.dom.grid, 'box-8').classList.contains('selected'), true);

  // A fresh modal starts from the plain top three again (the pick belonged to that modal).
  client.context.loadNewSessionMachines();
  await flush();
  await flush();
  assert.strictEqual(cardValues(client.dom.grid), ',box-1,box-2,box-3,__all_machines__');
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
test('a 40-character name keeps its full text and title, and CSS ellipsizes it onto one line', () => {
  const client = loadMachineClient();
  const longName = 'Box-A-Classroom-128GB-Machine-001234';
  assert.strictEqual(longName.length, 40);
  client.context.renderNewSessionMachineCards([machine('box-1', { displayName: longName })], NOW);

  const card = cardFor(client.dom.grid, 'box-1');
  const name = childWithClass(childWithClass(card, 'ns-card-text'), 'ns-card-name');
  assert.strictEqual(name.textContent, longName, 'the DOM keeps the whole name — the clip is CSS');
  assert.match(card.title, new RegExp(longName), 'the full name is in the card tooltip');
  assert.strictEqual(name.getAttribute('title'), null, 'no second, shorter truth to drift');
});

test('the card name ellipsizes and the grid caps at three columns (two rows for five cards)', () => {
  const nameRule = CSS_SOURCE.match(/\.ns-machine-card\s+\.ns-card-name\s*\{[^}]*\}/);
  assert.ok(nameRule, 'expected the .ns-machine-card .ns-card-name rule');
  assert.match(nameRule[0], /text-overflow:\s*ellipsis/);
  assert.match(nameRule[0], /white-space:\s*nowrap/);
  assert.match(nameRule[0], /overflow:\s*hidden/);

  const gridRule = CSS_SOURCE.match(/\.ns-machine-grid\s*\{[^}]*\}/);
  assert.ok(gridRule, 'expected the .ns-machine-grid rule');
  // The track is at least a third of the row, so auto-fit can never place a fourth column — the
  // guarantee asks for, with no max-height hack anywhere in the block.
  assert.match(gridRule[0], /repeat\(auto-fit,\s*minmax\(max\(132px,\s*calc\(\(100% - 16px\) \/ 3\)\),\s*1fr\)\)/);

  // The Machines page replaced the Settings → Machines section, so the block now ends at
  // that page's own banner comment.
  const block = CSS_SOURCE.slice(CSS_SOURCE.indexOf('/* New-session machine cards'), CSS_SOURCE.indexOf('/* Machines page'));
  assert.ok(block.length > 0 && block.indexOf('ns-machine-hint') !== -1, 'the block still ends where the next begins');
  assert.doesNotMatch(block, /max-height\s*:/, 'no max-height hack');
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
test('the load line labels a stale sample and stays empty without one', () => {
  const client = loadMachineClient();
  const loadLine = client.context.machineLoadLine;

  assert.strictEqual(loadLine(machine('box-1'), NOW), '', 'no sample at all');
  assert.strictEqual(loadLine(machine('box-1', { stats: { checkedAt: NOW, sample: null } }), NOW), '');
  assert.strictEqual(loadLine(machine('box-1', { stats: sample(0, 0) }), NOW), 'CPU 0% · 0 running');
  // Exactly at the 3 x 60 s boundary the number is still current; one millisecond later it is not.
  const stats = { checkedAt: NOW - STALE_MS, sample: { cpuPct: 12.4, tasks: { running: 3 } } };
  assert.strictEqual(loadLine(machine('box-1', { stats }), NOW), 'CPU 12% · 3 running');
  assert.strictEqual(loadLine(machine('box-1', { stats }), NOW + 1), 'stats stale');
  // A tick with no CPU delta yet still reports the task count, and never a fabricated 0%.
  assert.strictEqual(loadLine(machine('box-1', { stats: { checkedAt: NOW, sample: { cpuPct: null, tasks: { running: 2 } } } }), NOW),
    '2 running');
});

test('a stale sample renders "stats stale" on the card, never the old number', () => {
  const client = loadMachineClient();
  const stale = machine('box-1', { stats: { checkedAt: NOW - STALE_MS - 1, sample: { cpuPct: 99, tasks: { running: 9 } } } });
  client.context.renderNewSessionMachineCards([stale], NOW);
  assert.strictEqual(lineInCard(cardFor(client.dom.grid, 'box-1'), 'ns-card-load').textContent, 'stats stale');
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
test('machinePickerOrder drops hidden rows and sorts reachable first, favorite, lastUsedAt, displayName', () => {
  const client = loadMachineClient();
  const order = client.context.machinePickerOrder;
  const rows = [
    machine('b', { displayName: 'Beta', favorite: 0, lastUsedAt: 0, health: 'reachable' }),
    machine('a', { displayName: 'Alpha', favorite: 1, lastUsedAt: 5, health: 'reachable' }),
    machine('c', { displayName: 'Gamma', favorite: 1, lastUsedAt: 9, health: 'reachable' }),
    machine('d', { displayName: 'Delta', favorite: 0, lastUsedAt: 0, health: 'unknown' }),
    machine('e', { displayName: 'Hidden', favorite: 1, hidden: 1, health: 'reachable' }),
    machine('f', { displayName: 'Zero', favorite: 0, lastUsedAt: 4, health: 'reachable' }),
  ];
  assert.deepStrictEqual(plain(order(rows)).map((row) => row.instanceId), ['c', 'a', 'f', 'b', 'd']);
  assert.deepStrictEqual(plain(order([{ instanceId: 'x', displayName: 'X' }])).map((row) => row.instanceId), ['x'], 'a bare row is still a row');
  assert.deepStrictEqual(plain(order(null)), []);
});

test('machineSearchText joins displayName, hostname, os, arch, url and the gpu name, lowercased', () => {
  const client = loadMachineClient();
  const text = client.context.machineSearchText(machine('box-1', {
    displayName: 'Box A GB10', hostname: 'box-a-gb10', os: 'Linux', arch: 'ARM64',
    url: 'http://192.0.2.32:3456',
    stats: { checkedAt: NOW, sample: { gpu: { name: 'NVIDIA GB10' } } },
  }));
  assert.strictEqual(text, 'box-a gb10 box-a-gb10 linux arm64 http://192.0.2.32:3456 nvidia gb10');
  assert.strictEqual(client.context.machineSearchText(null), '');
  assert.strictEqual(client.context.machineSearchText(machine('box-1', { displayName: '', hostname: '', url: '' })),
    ' '.repeat(5), 'the six slots stay in place, so a missing field never shifts the next one');
});

// ── the Manage machines link ─────────────────────────────────────────────────────────────────────────────────────
test('the Manage machines link is mounted under the grid and points at the Machines page', () => {
  const client = loadMachineClient();
  client.context.renderNewSessionMachineCards([machine('box-1')], NOW);
  const link = client.dom.byId.get('ns-machine-manage');
  assert.ok(link, 'the link exists once machines render');
  // The link is mounted directly under the grid as its next sibling (the disclosure
  // has no wrapper element of its own), so nsMachineSectionSync hides it along with the grid, the
  // filter and the hint.
  assert.strictEqual(link.parentNode, client.dom.byId.get('new-session-modal'));
  assert.strictEqual(link.parentNode.children[link.parentNode.children.indexOf(client.dom.grid) + 1], link,
    'directly under the grid');
  assert.strictEqual(link.href, '#machines', 'the pool now has its own page');
  assert.strictEqual(link.textContent, 'Manage machines');
  assert.strictEqual(link.style.display, '');

  // Re-rendering reuses the same node (no second link per modal).
  client.context.renderNewSessionMachineCards([machine('box-1')], NOW);
  assert.strictEqual(client.dom.byId.get('ns-machine-manage'), link);
  assert.strictEqual(link.parentNode.children.filter((child) => child.id === 'ns-machine-manage').length, 1);

  // With nothing renderable the whole block (grid, toggle, hint AND link) is gone.
  client.context.renderNewSessionMachineCards([machine('box-1', { health: 'unreachable' })], NOW);
  assert.strictEqual(client.dom.grid.style.display, 'none');
  assert.strictEqual(client.dom.toggle.style.display, 'none');
  assert.strictEqual(link.style.display, 'none');
});

// ── The three-state same-repo hint ───────────────────────────────────────────
// The original failure: one timed-out local /api/projects left the key map null for the page's
// lifetime, and the picker then told the user "No checkout on <box> carries this project's git
// remote" about a box that had the checkout. The read is now three-state and the hint has a third
// state — UNKNOWN — that never claims a checkout is missing.

// The box the fixtures select; machineSelectionName() renders its displayName.
const UNKNOWN_COPY = "Couldn't read the project lists right now — pick the folder on Box box-1.";
const LOCAL_ROWS = [{ path: '/Users/example-someone/repo', gitRemoteKey: 'github.com/Org/Alpha' }];

/** A machine card selected on box-1, with this Mac's cwd the local-keys read is keyed off. */
function clientOnBox() {
  const client = loadMachineClient();
  client.context.renderNewSessionMachineCards([machine('box-1')], NOW);
  client.dom.byId.get('ns-cwd').value = '/Users/example-someone/repo';
  // _nsPathReset is stubbed in this harness, so the picker's own prefill marker is set
  // here — the field holds a value the picker put there, not one the user typed (see for the
  // typed case, which must never be overwritten).
  client.context._nsPathPickerState.prefillCwd = '/Users/example-someone/repo';
  client.context._selectMachineCard('box-1');
  return client;
}

async function loadLocalKeys(client, fetchImpl) {
  client.context.fetch = fetchImpl;
  client.context.loadLocalRepoKeys();
  await flush();
  await flush();
}

test('a FAILED local project read shows "couldn\'t read", never "No checkout…"', async () => {
  const client = clientOnBox();
  // The hub's own /api/projects answers 503 — a failed read, not "this Mac has no projects".
  await loadLocalKeys(client, () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }));

  const state = client.context._nsPathPickerState;
  state.projects = [{ path: '/boxes/alpha', gitRemoteKey: 'github.com/Org/Alpha' }];
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(state), false);
  assert.strictEqual(client.dom.hint.textContent, UNKNOWN_COPY);
  assert.strictEqual(client.dom.hint.classList.contains('warn'), true, 'the unknown state is a warn');
  assert.doesNotMatch(client.dom.hint.textContent, /No checkout/);
  assert.strictEqual(client.dom.byId.get('ns-cwd').value, '/Users/example-someone/repo',
    'an unread list must not re-point the cwd at a box path');
});

test('a failed BOX projects read is UNKNOWN too — the field is what proves either list was read', () => {
  const client = clientOnBox();
  const state = client.context._nsPathPickerState;
  state.projects = [{ path: '/boxes/alpha', gitRemoteKey: 'github.com/Org/Alpha' }];
  state.projectsError = true;
  // Even with a perfect local key map, an unread box list means "no match" is not knowable.
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(state), false);
  assert.strictEqual(client.dom.hint.textContent, UNKNOWN_COPY);
});

test('a failed local read is NOT latched — the next load re-fetches, a success is latched', async () => {
  const client = clientOnBox();
  let calls = 0;
  await loadLocalKeys(client, () => { calls += 1; return Promise.reject(new Error('ECONNREFUSED')); });
  assert.strictEqual(calls, 1);
  assert.doesNotMatch(client.dom.hint.textContent, /No checkout/,
    'a failed read alone never claims a checkout is missing');

  // Reopening the modal (loadNewSessionMachines -> loadLocalRepoKeys) retries.
  client.context.loadLocalRepoKeys();
  await flush();
  await flush();
  assert.strictEqual(calls, 2, 'a failed read must not latch for the page lifetime');

  // …and a read that succeeded IS latched, so the happy path still fetches once.
  client.context.fetch = () => { calls += 1; return Promise.resolve({ ok: true, json: () => Promise.resolve(LOCAL_ROWS) }); };
  client.context.loadLocalRepoKeys();
  await flush();
  await flush();
  assert.strictEqual(calls, 3, 'the third attempt is the one that succeeds');

  client.context.loadLocalRepoKeys();
  await flush();
  await flush();
  assert.strictEqual(calls, 3, 'ok is terminal for the page');
});

test('both reads OK keep today\'s behaviour — no equal key is the old copy, a match is the old prefill', async () => {
  const client = clientOnBox();
  await loadLocalKeys(client, () => Promise.resolve({ ok: true, json: () => Promise.resolve(LOCAL_ROWS) }));

  const state = client.context._nsPathPickerState;
  // No equal key on the box -> today's copy, unchanged.
  state.projects = [{ path: '/boxes/beta', gitRemoteKey: 'github.com/Org/Beta' }];
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(state), false);
  assert.strictEqual(client.dom.hint.textContent,
    "No checkout on Box box-1 carries this project's git remote — browse to a folder on that box.");

  // A match -> today's prefill, in the BOX's path spelling.
  state.projects = [{ path: '/boxes/alpha', gitRemoteKey: 'github.com/Org/Alpha' }];
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(state), true);
  assert.strictEqual(client.dom.hint.textContent, 'Same repository found on Box box-1.');
  assert.strictEqual(client.dom.byId.get('ns-cwd').value, '/boxes/alpha');
  assert.strictEqual(state.prefillCwd, '/boxes/alpha');
  assert.strictEqual(state.autoActivePath, '/boxes/alpha');
});

test('a row set with no gitRemoteKey at all is still the old "No checkout…" copy, not UNKNOWN', async () => {
  const client = clientOnBox();
  await loadLocalKeys(client, () => Promise.resolve({ ok: true, json: () => Promise.resolve(LOCAL_ROWS) }));
  const state = client.context._nsPathPickerState;
  // The box answered 200 with rows that carry no keys: both lists WERE read, so this is a real
  // no-match (the box's repos have no remotes) and never the unknown state.
  state.projects = [{ path: '/boxes/plain' }];
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(state), false);
  assert.match(client.dom.hint.textContent, /^No checkout on Box box-1 /);
});

// ── (client half): the box-updating toast copy ──────────────────────────────────
test('(client half): a body carrying box_updating names the box and the sha12, and stays silent otherwise', () => {
  const client = clientOnBox();
  const sha = 'f7fcc47dff44a1b2c3d4e5f60718293a4b5c6d7e';
  assert.strictEqual(sha.length, 40);

  const text = client.context.machineUpdatingToastText({ to: sha });
  assert.strictEqual(text, `Box box-1 is restarting to apply update ${sha.slice(0, 12)} — try again in a minute.`);
  assert.strictEqual(text.includes(sha), false, 'only the 12-char prefix is named');

  // No update in the body -> '' so the caller keeps its own error copy.
  assert.strictEqual(client.context.machineUpdatingToastText(null), '');
  assert.strictEqual(client.context.machineUpdatingToastText(undefined), '');
  assert.strictEqual(client.context.machineUpdatingToastText({}), '');
  assert.strictEqual(client.context.machineUpdatingToastText({ to: '' }), '');
});

test('box rows that arrive while this Mac\'s list is still loading wait for it, then prefill', async () => {
  const client = clientOnBox();
  let resolveLocal;
  client.context.fetch = () => new Promise((resolve) => { resolveLocal = resolve; });
  client.context.loadLocalRepoKeys();
  const state = client.context._nsPathPickerState;
  state.projects = [{ path: '/boxes/alpha', gitRemoteKey: 'github.com/Org/Alpha' }];
  state.projectsLoaded = true;
  // The box answered first: nothing final may be said yet (neither "No checkout…" nor UNKNOWN).
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(state), false);
  assert.strictEqual(client.dom.hint.textContent, 'Checking project lists…');
  resolveLocal({ ok: true, json: () => Promise.resolve(LOCAL_ROWS) });
  await flush(); await flush(); await flush();
  assert.strictEqual(client.dom.byId.get('ns-cwd').value, '/boxes/alpha');
  assert.match(client.dom.hint.textContent, /^Same repository found on /);
});

// ── Machine folders helpers (folded from its own file: the test-file-count ratchet prefers growth inside existing files) ──
{
  // @test-inputs: ../public/js/machine-pool-shared.js

  // The pure "machine folders" helpers shared by the desktop picker and the phone,
  // including the mirror-session meta input. The file is DOM-free and CommonJS-compatible via its
  // module.exports tail, so this test requires it directly (no vm, no DOM).

  const test = require('node:test');
  const assert = require('node:assert/strict');

  const shared = require('../public/js/machine-pool-shared.js');
  const {
    machineFolderActivityMs,
    machineRecentFolders,
    machineLastUsedFolder,
    localProjectKeyFor,
    machineSameRepoPath,
    machineDefaultFolder,
    machineDefaultFolderHint,
  } = shared;

  // The recency instant the machine-folder helpers are pinned against.
  const STAMP_TS = '2026-11-02T17:13:00Z';
  const STAMP_MS = Date.parse(STAMP_TS);

  test('all seven helpers are exported', () => {
    ['machineFolderActivityMs', 'machineRecentFolders', 'machineLastUsedFolder', 'localProjectKeyFor',
      'machineSameRepoPath', 'machineDefaultFolder', 'machineDefaultFolderHint'].forEach((name) => {
      assert.equal(typeof shared[name], 'function', name + ' is exported');
    });
  });

  test('machineFolderActivityMs: field order, numbers, date strings, misses', () => {
    assert.equal(machineFolderActivityMs(null), 0);
    assert.equal(machineFolderActivityMs('nope'), 0);
    assert.equal(machineFolderActivityMs({}), 0);
    // First usable wins in _recentSessionActivityMs order.
    assert.equal(machineFolderActivityMs({ lastMessageAt: 5000, lastActivityAt: 9000 }), 5000);
    assert.equal(machineFolderActivityMs({ lastActivityAt: '2020-01-01T00:00:00Z', activityAt: 7 }), Date.parse('2020-01-01T00:00:00Z'));
    assert.equal(machineFolderActivityMs({ modifiedAt: 42 }), 42);
    assert.equal(machineFolderActivityMs({ fileModifiedAt: 43 }), 43);
    assert.equal(machineFolderActivityMs({ timestamp: 44 }), 44);
    assert.equal(machineFolderActivityMs({ lastActivity: 45 }), 45);
    // Zero, negative, non-finite numbers and unparseable/empty strings are skipped.
    assert.equal(machineFolderActivityMs({ lastMessageAt: 0, lastActivityAt: -1, activityAt: NaN, modifiedAt: 'not-a-date', fileModifiedAt: '', timestamp: 12 }), 12);
    assert.equal(machineFolderActivityMs({ lastMessageAt: 0 }), 0);
  });

  test('machineRecentFolders dedupes, sorts, marks worktrees', () => {
    const rows = [
      { cwd: '/a/', lastActivityAt: STAMP_TS },
      { cwd: '/a', modifiedAt: 1 },
      { project: '/r/.claude/worktrees/x', lastMessageAt: 9e12 },
    ];
    const folders = machineRecentFolders(rows, []);
    assert.equal(folders.length, 2);
    assert.equal(folders[0].path, '/r/.claude/worktrees/x');
    assert.equal(folders[0].worktree, true);
    assert.equal(folders[0].latest, 9e12);
    assert.equal(folders[1].path, '/a');
    assert.equal(folders[1].worktree, false);
    assert.equal(folders[1].latest, STAMP_MS);
    // '/a/' and '/a' collapsed to one entry holding the max of the two activities.
    assert.equal(folders.filter((f) => f.path === '/a').length, 1);
  });

  test('machineRecentFolders: non-array input, bad rows, lone slash, tie-break by path', () => {
    assert.deepEqual(machineRecentFolders(null, null), []);
    assert.deepEqual(machineRecentFolders(undefined, undefined), []);
    assert.deepEqual(machineRecentFolders('x', 3), []);
    // Rows without a non-empty string path are skipped.
    assert.deepEqual(machineRecentFolders([{ cwd: '' }, { cwd: 5 }, { project: '' }, null, 'str'], []), []);
    // A lone '/' survives normalization.
    const slash = machineRecentFolders([{ cwd: '/', modifiedAt: 5 }], []);
    assert.equal(slash.length, 1);
    assert.equal(slash[0].path, '/');
    // Equal latest -> path ascending.
    const tie = machineRecentFolders([{ cwd: '/b', modifiedAt: 9 }, { cwd: '/a', modifiedAt: 9 }], []);
    assert.deepEqual(tie.map((f) => f.path), ['/a', '/b']);
  });

  test('mirror-session meta input ({cwd, lastActivity}) is merged and deduped', () => {
    const rows = [{ cwd: '/a', lastActivityAt: 1000 }];
    const metas = [{ cwd: '/a/', lastActivity: 4000 }, { cwd: '/b', lastActivity: 2000 }];
    const folders = machineRecentFolders(rows, metas);
    assert.deepEqual(folders.map((f) => [f.path, f.latest]), [['/a', 4000], ['/b', 2000]]);
  });

  test('machineLastUsedFolder skips worktrees, falls back, empty -> ""', () => {
    assert.equal(machineLastUsedFolder([]), '');
    assert.equal(machineLastUsedFolder(null), '');
    assert.equal(machineLastUsedFolder([
      { path: '/wt', worktree: true },
      { path: '/plain', worktree: false },
    ]), '/plain');
    // All worktrees -> the first entry's path.
    assert.equal(machineLastUsedFolder([
      { path: '/wt1', worktree: true },
      { path: '/wt2', worktree: true },
    ]), '/wt1');
  });

  test('localProjectKeyFor: longest-prefix ancestor, "" when none', () => {
    const keyPath = { p1: '/Users/example-x/ws', p2: '/Users/example-x/ws/project', p3: '/Users/example-x/other' };
    assert.equal(localProjectKeyFor('/Users/example-x/ws/project/packages/ctm', keyPath), 'p2');
    assert.equal(localProjectKeyFor('/Users/example-x/ws/project/', keyPath), 'p2');
    assert.equal(localProjectKeyFor('/Users/example-x/ws', keyPath), 'p1');
    assert.equal(localProjectKeyFor('/nope', keyPath), '');
    assert.equal(localProjectKeyFor('', keyPath), '');
    assert.equal(localProjectKeyFor('/Users/example-x/ws', null), '');
  });

  test('machineSameRepoPath + machineDefaultFolder priority and hint text', () => {
    const boxRows = [
      { path: '/box/other', gitRemoteKey: 'remote-a' },
      { path: '/box/mine', gitRemoteKey: 'remote-b' },
      { cwd: '/box/cwd-mine', gitRemoteKey: 'remote-c' },
      { path: '/box/empty', gitRemoteKey: '' },
    ];
    // '' localKey never matches, even against a row whose gitRemoteKey is ''.
    assert.equal(machineSameRepoPath('', boxRows), '');
    assert.equal(machineSameRepoPath('remote-b', boxRows), '/box/mine');
    // path falls back to cwd.
    assert.equal(machineSameRepoPath('remote-c', boxRows), '/box/cwd-mine');
    assert.equal(machineSameRepoPath('remote-z', boxRows), '');

    const folders = [{ path: '/a', latest: 9, worktree: false }];
    // same-repo beats last-used.
    assert.deepEqual(machineDefaultFolder({ localKey: 'remote-b', boxRows, folders }), { path: '/box/mine', reason: 'same-repo' });
    // No same-repo match -> last-used.
    assert.deepEqual(machineDefaultFolder({ localKey: 'remote-z', boxRows, folders }), { path: '/a', reason: 'last-used' });
    // Empty everything -> no default.
    assert.deepEqual(machineDefaultFolder({ localKey: '', boxRows: [], folders: [] }), { path: '', reason: '' });
    assert.deepEqual(machineDefaultFolder(), { path: '', reason: '' });

    // Hint strings, verbatim (em dash U+2014 in the last-used + localKey case).
    assert.equal(machineDefaultFolderHint({ reason: 'same-repo' }, 'box', 'remote-b'), 'Same repository found on box.');
    assert.equal(machineDefaultFolderHint({ reason: 'last-used' }, 'box', 'remote-b'),
      "No checkout on box carries this project's git remote — showing the folder you last used there.");
    assert.equal(machineDefaultFolderHint({ reason: 'last-used' }, 'box', ''), 'Last folder used on box.');
    assert.equal(machineDefaultFolderHint({ reason: '' }, 'box', 'remote-b'), null);
    assert.equal(machineDefaultFolderHint(null, 'box', 'remote-b'), null);
  });
}

// ── Phone box recency + default folder (folded from its own file: the test-file-count ratchet prefers growth inside existing files) ──
{
  // The phone New Session box recency order + default folder. Its own file because
  // tests/worktree-ui.test.js is frozen at its file-size ceiling.
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const test = require('node:test');
  const vm = require('vm');

  const MACHINE_POOL_SHARED_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-pool-shared.js'), 'utf8');
  // The pool module's own 1500-line split, loaded by the pages first.
  const MACHINE_POOL_HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
  const MOBILE_APP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');

  // The app IIFE is
  // sliced from the project-options presenter up to createSession, so phoneProjectOptionsHtml /
  // phoneMachineSetHint / onPhoneMachineChange run against the REAL machine-pool-shared.js globals
  // (machineRecentFolders / machineDefaultFolder / machineDefaultFolderHint) — the same classic script
  // public/m/index.html loads before /m/app.js.
  function loadPhoneMachineChangeClient({ machine = 'box-1', machines = [], localCwd = '', localProjects = [], projectsError = false, projects = [], recent = [] } = {}) {
    const start = MOBILE_APP_SOURCE.indexOf('  function phoneProjectOptionsHtml(');
    const end = MOBILE_APP_SOURCE.indexOf('  async function createSession(', start);
    assert.ok(start > 0 && end > start, 'expected the phone machine-change block');

    const elements = new Map();
    function optionElement(id) {
      const el = { id, textContent: '', hidden: false, classes: new Set() };
      el.classList = {
        toggle(name, on) { if (on) el.classes.add(name); else el.classes.delete(name); },
        contains(name) { return el.classes.has(name); },
      };
      elements.set(id, el);
      return el;
    }
    // A real <select>: replacing the options resets the value to the first option, and assigning a
    // value no option carries leaves it '' — so the "prepend def.path" step is only allowed to pass
    // when the folder really is in the rendered list.
    function selectElement(id) {
      const el = { id, hidden: false, classes: new Set(), values: [], _value: '' };
      el.classList = { toggle() {}, contains(name) { return el.classes.has(name); } };
      Object.defineProperty(el, 'innerHTML', {
        get() { return el._html || ''; },
        set(html) {
          el._html = String(html);
          el.values = [...el._html.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
          el._value = el.values[0] || '';
        },
      });
      Object.defineProperty(el, 'value', {
        get() { return el._value; },
        set(next) { el._value = el.values.includes(String(next)) ? String(next) : ''; },
      });
      elements.set(id, el);
      return el;
    }

    const machineSelect = selectElement('new-session-machine');
    machineSelect.innerHTML = `<option value="">This Mac</option><option value="${String(machine).replace(/"/g, '&quot;')}">◈ Box A</option>`;
    machineSelect.value = machine;
    const projectSelect = selectElement('new-session-project');
    const hint = optionElement('new-session-machine-hint');

    const state = { machines, projects: localProjects, projectsError, newSessionLocalCwd: localCwd };
    const requests = [];
    let loadProjectsCalls = 0;
    const api = async (requestPath) => {
      requests.push(requestPath);
      if (requestPath.startsWith('/api/projects')) {
        if (projects === 'reject') throw new Error('502 machine_unreachable');
        return projects;
      }
      if (requestPath.startsWith('/api/recent-sessions')) {
        if (recent === 'reject') throw new Error('502 machine_unreachable');
        return recent;
      }
      throw new Error(`unexpected api path ${requestPath}`);
    };

    const context = {
      console,
      state,
      api,
      window: {},
      $: (id) => (id === 'new-session-machine' ? machineSelect : id === 'new-session-project' ? projectSelect : (elements.get(id) || optionElement(id))),
      phoneMachineDisplayName(id) {
        const row = (Array.isArray(state.machines) ? state.machines : []).find((entry) => entry && String(entry.instanceId || '') === String(id || '').trim());
        return String((row && (row.displayName || row.url)) || String(id || '').trim());
      },
      loadProjects: async () => { loadProjectsCalls++; },
      esc: (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      }[ch])),
      compactPath: (value) => String(value || ''),
    };
    vm.createContext(context);
    vm.runInContext(MACHINE_POOL_HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
    vm.runInContext(MACHINE_POOL_SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
    vm.runInContext(MOBILE_APP_SOURCE.slice(start, end), context, { filename: 'm/app.js#machine-change' });
    return { context, state, requests, machineSelect, select: projectSelect, hint, loadProjectsCalls: () => loadProjectsCalls };
  }

  test('a box with no same-repo match lists the folder last used there first and prefills it', async () => {
    const client = loadPhoneMachineChangeClient({
      machines: [{ instanceId: 'box-1', displayName: 'Box A' }],
      projects: [{ path: '/p' }],
      recent: [{ cwd: '/f', lastActivityAt: '2026-11-02T00:00:00Z' }],
    });
    await client.context.onPhoneMachineChange();
    assert.deepStrictEqual(client.requests, [
      '/api/projects?machine=box-1',
      '/api/recent-sessions?limit=200&machine=box-1&owner=self',
    ], 'both box reads are issued, in parallel');
    assert.match(client.select.innerHTML, /^<option value="\/f">/, 'the recency folder leads, ahead of the box project /p');
    assert.strictEqual(client.select.value, '/f', 'the box last-used folder is prefilled');
    assert.strictEqual(client.hint.textContent, 'Last folder used on Box A.');
    assert.strictEqual(client.hint.classes.has('warn'), false, 'a real default is not a warning');
  });

  test('a picked local project with no box checkout still prefills the box last-used folder', async () => {
    const client = loadPhoneMachineChangeClient({
      machines: [{ instanceId: 'box-1', displayName: 'Box A' }],
      localProjects: [{ path: '/Users/example-x/widgets', gitRemoteKey: 'github.com/acme/widgets' }],
      localCwd: '/Users/example-x/widgets',
      projects: [{ path: '/p' }],
      recent: [{ cwd: '/f', lastActivityAt: '2026-11-02T00:00:00Z' }],
    });
    await client.context.onPhoneMachineChange();
    assert.strictEqual(client.select.value, '/f');
    assert.strictEqual(client.hint.textContent,
      "No checkout on Box A carries this project's git remote — showing the folder you last used there.");
    assert.strictEqual(client.hint.classes.has('warn'), false);
  });

  test('box rows already known from recency are re-ordered by recency, the rest keep server order', async () => {
    const client = loadPhoneMachineChangeClient({
      machines: [{ instanceId: 'box-1', displayName: 'Box A' }],
      projects: [{ path: '/c' }, { path: '/a' }, { path: '/b' }],
      recent: [
        { cwd: '/b', lastActivityAt: '2026-11-02T01:00:00Z' },
        { cwd: '/a', lastActivityAt: '2026-11-02T00:00:00Z' },
      ],
    });
    await client.context.onPhoneMachineChange();
    assert.deepStrictEqual([...client.select.innerHTML.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]),
      ['/b', '/a', '/c'], 'recency folders first in recency order, then the untouched server order');
    assert.strictEqual(client.select.value, '/b');
  });

  test('a failed box recency read still prefills the same-repo checkout', async () => {
    const client = loadPhoneMachineChangeClient({
      machines: [{ instanceId: 'box-1', displayName: 'Box A' }],
      localProjects: [{ path: '/Users/example-x/widgets', gitRemoteKey: 'github.com/acme/widgets' }],
      localCwd: '/Users/example-x/widgets',
      projects: [
        { path: '/home/example/other', gitRemoteKey: 'github.com/acme/other' },
        { path: '/home/example/widgets', gitRemoteKey: 'github.com/acme/widgets' },
      ],
      recent: 'reject',
    });
    await client.context.onPhoneMachineChange();
    assert.strictEqual(client.select.value, '/home/example/widgets', 'the same-repo checkout still wins when recency is UNKNOWN');
    assert.strictEqual(client.hint.textContent, 'Same repository found on Box A.');
    assert.strictEqual(client.hint.classes.has('warn'), false);
  });

  test('a failed box recency read with no same-repo match keeps today\'s "No checkout" hint', async () => {
    const client = loadPhoneMachineChangeClient({
      machines: [{ instanceId: 'box-1', displayName: 'Box A' }],
      localProjects: [{ path: '/Users/example-x/widgets', gitRemoteKey: 'github.com/acme/widgets' }],
      localCwd: '/Users/example-x/widgets',
      projects: [{ path: '/p' }],
      recent: 'reject',
    });
    await client.context.onPhoneMachineChange();
    assert.strictEqual(client.select.value, '/p', 'no recency answer -> the server order is untouched');
    assert.strictEqual(client.hint.textContent,
      "No checkout on Box A carries this project's git remote — pick a folder on that box.");
    assert.strictEqual(client.hint.classes.has('warn'), true, 'an empty box is still a warning');
  });

  test('phoneSameRepoProject is gone; the same-repo rule rides the shared machineSameRepoPath', () => {
    assert.doesNotMatch(MOBILE_APP_SOURCE, /phoneSameRepoProject/, 'the phone no longer duplicates the same-repo lookup');
    assert.match(MOBILE_APP_SOURCE, /machineSameRepoPath\(/, 'the one shared lookup is the same-repo rule');
  });

  test('public/m/app.js stays within its frozen line ceiling (the freeze ledger)', (t) => {
    const lines = lineCount(MOBILE_APP_SOURCE);
    const ceiling = frozenCeiling('public/m/app.js');
    // A tree that keeps public/m/app.js as an A4 split ENTRY (memda-oss) freezes its sections, not the
    // entry, so the entry has no ceiling of its own there. A Buffer read sees the PHYSICAL file (the
    // A4 test-fs preload only virtualises utf8 reads), which is where the split markers are.
    const physical = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js')).toString('utf8');
    if (ceiling === undefined && /\/\/ @a4-(link-begin|moved)/.test(physical)) {
      t.skip('public/m/app.js is an A4 split entry in this tree; its sections carry the file-size freeze');
      return;
    }
    assert.ok(Number.isInteger(ceiling), 'the freeze ledger names a ceiling for public/m/app.js');
    assert.ok(lines <= ceiling, `public/m/app.js is ${lines} lines, over the frozen ${ceiling}-line ceiling`);
  });
}

// ── Desktop New Session box folders ──────────────────────────────────────────────────────────────
{
  // With a box selected, EVERY folder the picker offers comes from that box (its own recent
  // sessions, the hub's mirrors of it, and the active tab only when it runs there) and the default is
  // the same-repo checkout first, else the folder last used on the box. The sandbox runs the SHIPPED
  // code: js/machine-pool-shared.js, js/core/recent-machine-source.js, js/core/new-session-machine-folders.js,
  // session-commands.js's machine surfaces, and index.html's own picker block + collector + _nsPathReset.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const ROOT = path.join(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  // The pool module's own 1500-line split: the hub-bridge access surface, loaded by the pages first.
  const HUB_BRIDGE_SRC = read('public/js/machine-pool-hub-bridge.js');
  const SHARED_SRC = read('public/js/machine-pool-shared.js');
  const RECENT_SRC = read('public/js/core/recent-machine-source.js');
  const MODULE_SRC = read('public/js/core/new-session-machine-folders.js');
  const COMMANDS_SRC = read('public/js/core/session-commands.js');
  const INDEX_SRC = read('public/index.html');
  const PHONE_INDEX_SRC = read('public/m/index.html');
  const SURFACES_SRC = COMMANDS_SRC.slice(
    COMMANDS_SRC.indexOf('// Machine surfaces'),
    COMMANDS_SRC.indexOf('// ── Resume-blocked open-on-machine'));
  // The chip block declares the card-state table the surfaces block reads (same order as the file).
  const CHIP_SRC = COMMANDS_SRC.slice(
    COMMANDS_SRC.indexOf('// ── Machine chip'),
    COMMANDS_SRC.indexOf('function createSessionsOverviewTab()'));

  // index.html's picker block (the comparer, the candidate usability test, the project rows), the
  // collector, and _nsPathReset — in page order, taken verbatim so a client regression fails here.
  function pickerBlock() {
    const helpers = INDEX_SRC.indexOf('function _nsNormalizeCwdForCompare(p) {');
    const collect = INDEX_SRC.indexOf('function _nsPathCollectProjects() {');
    const collectEnd = INDEX_SRC.indexOf('function _nsProjectIsExpanded(');
    const reset = INDEX_SRC.indexOf('function _nsPathReset(value) {');
    const resetEnd = INDEX_SRC.indexOf('var _storagePathPickerStates');
    assert.ok(helpers > 0 && collect > helpers, 'expected the picker helpers in index.html');
    assert.ok(collectEnd > collect && reset > collectEnd && resetEnd > reset, 'expected the collector and _nsPathReset in index.html');
    return INDEX_SRC.slice(helpers, collect) + INDEX_SRC.slice(collect, collectEnd) + INDEX_SRC.slice(reset, resetEnd);
  }

  const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
  const failJson = (status, body) => ({ ok: false, status, json: async () => body });
  const pathsOf = (rows) => plain(rows.map((c) => [c.path, c.source]));
  const BOX_ROW = { instanceId: 'box-1', displayName: 'Box A', url: 'http://192.0.2.5:3456', health: 'reachable', lastSeenAt: 0 };

  /**
   * The page's own order, with a controllable fetch. `respond(url)` returns the response promise for
   * every request the picker makes (hub and box /api/projects, the box recency read, /api/path-status).
   */
  function loadPickerClient({ respond, sessions = [], activeTab = '', filter = '', recent = [], lastCwd = '', machines = [] } = {}) {
    const dom = createDom();
    const requests = [];
    const context = {
      console,
      window: {},
      document: dom.document,
      state: { token: 'tok', sessions: new Map(sessions), activeTab },
      currentProjectFilter: filter,
      allRecentSessions: recent,
      getLastSessionCwd: () => lastCwd,
      // Never called by these paths, but _nsPathRefreshHostStatus/_nsPathReset call them unguarded.
      _nsPathRenderSuggestions: () => {},
      _nsPathUpdateValidation: () => {},
      _storagePathRepaintOpen: () => {},
      setTimeout, clearTimeout, setImmediate,
      activeSessionDisplayLabel: (session, id) => String(id),
      fetch: (url) => {
        const u = String(url);
        requests.push(u);
        return respond ? respond(u) : Promise.resolve(okJson([]));
      },
    };
    vm.createContext(context);
    vm.runInContext(HUB_BRIDGE_SRC, context, { filename: 'js/machine-pool-hub-bridge.js' });
    vm.runInContext(SHARED_SRC, context, { filename: 'js/machine-pool-shared.js' });
    vm.runInContext(RECENT_SRC, context, { filename: 'js/core/recent-machine-source.js' });
    vm.runInContext(MODULE_SRC, context, { filename: 'js/core/new-session-machine-folders.js' });
    vm.runInContext(CHIP_SRC, context, { filename: 'session-commands.js#machine-chip' });
    vm.runInContext(SURFACES_SRC, context, { filename: 'session-commands.js#machine-surfaces' });
    // renderNewSessionMachineCards/_selectMachineCard call into the section module, which the
    // page loads right after session-commands.js.
    vm.runInContext(SECTION_SOURCE, context, { filename: 'js/new-session-machine-section.js' });
    vm.runInContext(pickerBlock(), context, { filename: 'index.html#path-picker' });
    if (machines.length) context.renderNewSessionMachineCards(machines, NOW);
    /** This Mac's project list was read and is the truth — what the prefill judge waits for. */
    const localKeys = (keyPath = {}) => vm.runInContext(
      `_nsMachineState.localKeysState = 'ok'; _nsMachineState.localRepoKeyPath = ${JSON.stringify(keyPath)};`,
      context);
    return { context, dom, requests, localKeys };
  }

  const cwdValue = (client) => client.dom.byId.get('ns-cwd').value;
  const hintText = (client) => client.dom.hint.textContent;
  const boxRequest = (client) => client.requests.find((u) => u.indexOf('/api/projects') === 0 && u.indexOf('machine=box-1') !== -1);

  test('with a box selected only that box\'s folders are candidates — no hub leak', async () => {
    const client = loadPickerClient({
      machines: [BOX_ROW],
      sessions: [
        ['s-hub', { meta: { cwd: '/hub/only', machine: '' } }],
        ['s-n', { meta: { cwd: '/n/path', machine: 'box-n' } }],
        ['s-m', { meta: { cwd: '/box/mirror', machine: 'box-1' } }],
      ],
      activeTab: 's-m',
      filter: '/hub/filter',
      recent: [{ cwd: '/hub/recent' }],
      respond: (url) => (url.indexOf('/api/recent-sessions') === 0
        ? Promise.resolve(okJson([{ cwd: '/box/recent', lastActivityAt: '2026-11-02T17:13:00Z' }]))
        : Promise.resolve(okJson([]))),
    });
    client.context._selectMachineCard('box-1');
    await flush();
    // (b): the box's own list, spelled by the sidebar's one URL builder (recentRequestUrl).
    assert.ok(client.requests.includes('/api/recent-sessions?token=tok&limit=200&machine=box-1&owner=self'),
      'the box recency read is the proxied route with owner=self');
    const src = client.context.nsPickerSources();
    assert.deepEqual(pathsOf(src.candidates), [
      ['/box/mirror', 'active-tab'],
      ['/box/mirror', 'session'],
      ['/box/recent', 'recent'],
    ], 'the active tab (on M), M mirrors, and M recency — nothing else');
    for (const leaked of ['/hub/only', '/n/path', '/hub/filter', '/hub/recent']) {
      assert.ok(!src.candidates.some((c) => c.path === leaked), leaked + ' is not a candidate on a box');
    }
    // The paths that may be probed on the box are the same box-only set.
    assert.deepEqual(plain(client.context.nsPickerCandidatePaths()), ['/box/mirror', '/box/recent']);
    for (const leaked of ['/hub/only', '/n/path', '/hub/filter', '/hub/recent']) {
      assert.ok(!client.context.nsPickerCandidatePaths().includes(leaked), leaked + ' is never probed on the box');
    }
    // …and the tree the modal paints follows (the collector consumes nsPickerSources()): the box's
    // own mirror is there, and not one hub path is.
    const tree = Array.from(client.context._nsPathCollectProjects().byKey.keys());
    assert.ok(tree.includes('/box/mirror'), "the box's own mirror is in the tree");
    for (const leaked of ['/hub/only', '/n/path', '/hub/filter', '/hub/recent']) {
      assert.ok(!tree.includes(leaked), leaked + ' is absent from the box tree');
    }
  });

  test('This Mac still offers its own sources, byte for byte', () => {
    const client = loadPickerClient({
      sessions: [['s1', { meta: { cwd: '/hub/session' } }]],
      activeTab: 's1',
      filter: '/hub/filter',
      lastCwd: '/hub/last',
      recent: [{ cwd: '/hub/recent', lastActivity: 5 }, { cwd: '/hub/no-time' }],
    });
    const src = client.context.nsPickerSources();
    assert.deepEqual(pathsOf(src.candidates), [
      ['/hub/filter', 'filter'],
      ['/hub/session', 'active-tab'],
      ['/hub/last', 'last-used'],
      ['/hub/session', 'session'],
      ['/hub/recent', 'recent'],
      ['/hub/no-time', 'recent'],
    ], "'' reproduces today's sources in today's order");
    assert.equal(src.lastCwd, '/hub/last');
    assert.equal(src.filterPath, '/hub/filter');
    assert.equal(src.candidates[4].meta.latest, 5, 'a recent row keeps its activity');
    assert.equal(src.candidates[5].meta.latest, 1e11 - 1, 'a row with no activity keeps the index fallback');
    // Unchanged for This Mac: today's probe set is filter + sessions + recent (the last-used
    // folder is only a picker source, never a probe target — adding it would change today's set).
    assert.deepEqual(plain(client.context.nsPickerCandidatePaths()), ['/hub/filter', '/hub/session', '/hub/recent', '/hub/no-time']);
  });

  test('no same-repo match -> the folder last used on the box is prefilled', async () => {
    const client = loadPickerClient({
      machines: [BOX_ROW],
      sessions: [],
      lastCwd: '/Users/example-x/local',
      respond: (url) => (url.indexOf('/api/recent-sessions') === 0
        ? Promise.resolve(okJson([{ cwd: '/Users/example-x/ws/project', lastActivityAt: '2026-11-02T17:13:00Z' }]))
        : Promise.resolve(okJson([{ path: '/box/other', gitRemoteKey: 'remote-other' }]))),
    });
    client.localKeys({ 'github.com/x/local': '/Users/example-x/local' });
    client.dom.byId.get('ns-cwd').value = '/Users/example-x/local';
    client.context._selectMachineCard('box-1');
    await flush(); await flush(); await flush();
    assert.equal(cwdValue(client), '/Users/example-x/ws/project', 'the box last-used folder is the default');
    assert.equal(client.context._nsPathPickerState.prefillCwd, '/Users/example-x/ws/project');
    assert.equal(client.context._nsPathPickerState.autoActivePath, '/Users/example-x/ws/project');
    assert.equal(hintText(client), "No checkout on Box A carries this project's git remote — showing the folder you last used there.");
  });

  test('with no local project key the hint is the short last-used copy', async () => {
    const client = loadPickerClient({
      machines: [BOX_ROW],
      lastCwd: '/Users/example-x/local',
      respond: (url) => (url.indexOf('/api/recent-sessions') === 0
        ? Promise.resolve(okJson({ sessions: [{ cwd: '/box/last', modifiedAt: 7 }] }))
        : Promise.resolve(okJson([{ path: '/box/other' }]))),
    });
    client.localKeys({});
    client.dom.byId.get('ns-cwd').value = '/Users/example-x/local';
    client.context._selectMachineCard('box-1');
    await flush(); await flush(); await flush();
    assert.equal(cwdValue(client), '/box/last', "the box's last folder — 'sessions' bodies are accepted too");
    assert.equal(hintText(client), 'Last folder used on Box A.');
  });

  test('a path the user typed is never overwritten by a late answer', async () => {
    const client = loadPickerClient({
      machines: [BOX_ROW],
      lastCwd: '/Users/example-x/local',
      respond: (url) => (url.indexOf('/api/recent-sessions') === 0
        ? Promise.resolve(okJson([{ cwd: '/box/last', modifiedAt: 7 }]))
        : Promise.resolve(okJson([{ path: '/box/other' }]))),
    });
    client.localKeys({ 'github.com/x/local': '/Users/example-x/local' });
    client.dom.byId.get('ns-cwd').value = '/Users/example-x/local';
    client.context._selectMachineCard('box-1');
    client.dom.byId.get('ns-cwd').value = '/typed';   // the user types while the box reads are in flight
    await flush(); await flush(); await flush();
    assert.equal(cwdValue(client), '/typed', 'a late prefill never clobbers typed input');
    assert.equal(client.context._nsPathPickerState.prefillCwd, '', 'the field is not adopted as our prefill');
    assert.equal(hintText(client), "No checkout on Box A carries this project's git remote — showing the folder you last used there.");
  });

  test('a box picked while the hub read is in flight still issues its own read', async () => {
    let resolveHub;
    const client = loadPickerClient({
      respond: (url) => {
        if (url.indexOf('/api/recent-sessions') === 0) return Promise.resolve(okJson([]));
        if (url.indexOf('machine=box-1') !== -1) return Promise.resolve(okJson([{ path: '/box/one', gitRemoteKey: '' }]));
        return new Promise((resolve) => { resolveHub = resolve; });
      },
    });
    client.localKeys({});
    client.context._nsPathReset('');   // the modal opens on This Mac: its read is now in flight
    assert.ok(client.requests.some((u) => u.indexOf('/api/projects') === 0 && u.indexOf('machine=') === -1),
      'the hub read was issued');
    client.context._selectMachineCard('box-1');
    assert.ok(boxRequest(client), 'the box read is NOT skipped behind the pending hub read');
    resolveHub(okJson([{ path: '/hub/only' }]));
    await flush(); await flush(); await flush();
    assert.deepEqual(plain(client.context._nsPathPickerState.projects.map((p) => p.path)), ['/box/one'],
      'the stale hub answer changes nothing');
    assert.equal(client.context._nsPathPickerState.projectsLoaded, true);
  });

  test('A→B→A applies only the last request\'s answer', async () => {
    const calls = [];
    const client = loadPickerClient({ respond: (url) => new Promise((resolve) => calls.push({ url, resolve })) });
    client.localKeys({});
    client.context._selectMachineCard('box-a');
    client.context._selectMachineCard('box-b');
    client.context._selectMachineCard('box-a');
    const projects = calls.filter((c) => c.url.indexOf('/api/projects') === 0);
    assert.equal(projects.length, 3, 'each selection issues its own /api/projects read');
    assert.equal(projects[0].url, '/api/projects?token=tok&machine=box-a');
    assert.equal(projects[1].url, '/api/projects?token=tok&machine=box-b');
    projects[0].resolve(okJson([{ path: '/stale/a-first' }]));   // A's first answer arrives late
    await flush();
    projects[2].resolve(okJson([{ path: '/fresh/a-last' }]));    // the current A answer
    await flush();
    assert.deepEqual(plain(client.context._nsPathPickerState.projects.map((p) => p.path)), ['/fresh/a-last']);
  });

  test('a 502 box recency read is UNKNOWN — no prefill, today\'s project hint', async () => {
    const client = loadPickerClient({
      machines: [BOX_ROW],
      lastCwd: '/Users/example-x/local',
      respond: (url) => (url.indexOf('/api/recent-sessions') === 0
        ? Promise.resolve(failJson(502, { code: 'machine_unreachable' }))
        : Promise.resolve(okJson([{ path: '/box/other', gitRemoteKey: 'remote-other' }]))),
    });
    client.localKeys({ 'github.com/x/local': '/Users/example-x/local' });
    client.dom.byId.get('ns-cwd').value = '/Users/example-x/local';
    client.context._selectMachineCard('box-1');
    await flush(); await flush(); await flush();
    assert.equal(cwdValue(client), '', 'nothing is prefilled from a failed recency read');
    assert.equal(hintText(client), "No checkout on Box A carries this project's git remote — browse to a folder on that box.");
    assert.equal(client.dom.hint.classList.contains('warn'), true);
  });

  test('a THROWN recency fetch is UNKNOWN too, and the sidebar is untouched', async () => {
    const client = loadPickerClient({
      machines: [BOX_ROW],
      lastCwd: '/Users/example-x/local',
      respond: (url) => (url.indexOf('/api/recent-sessions') === 0
        ? Promise.reject(new Error('ECONNREFUSED'))
        : Promise.resolve(okJson([{ path: '/box/other' }]))),
    });
    client.localKeys({ 'github.com/x/local': '/Users/example-x/local' });
    client.dom.byId.get('ns-cwd').value = '/Users/example-x/local';
    client.context._selectMachineCard('box-1');
    await flush(); await flush(); await flush();
    assert.equal(cwdValue(client), '', 'a thrown read is UNKNOWN, never a hub fallback');
    assert.equal(vm.runInContext('recentMachineLoad.unavailable', client.context), '',
      'the picker never writes the sidebar Recent empty state (fetchMachineRecentRows is not used)');
    assert.equal(vm.runInContext('nsMachineFolders.state', client.context), 'failed');
  });

  test('index.html loads the module, and the collector + candidate paths read it', () => {
    assert.match(INDEX_SRC, /<script src="js\/core\/new-session-machine-folders\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/,
      'the box folder module is a page script');
    assert.match(PHONE_INDEX_SRC, /js\/machine-pool-shared\.js/, 'both pages load the shared machine helpers');
    assert.match(INDEX_SRC, /js\/machine-pool-shared\.js/, 'both pages load the shared machine helpers');
    const collector = INDEX_SRC.slice(INDEX_SRC.indexOf('function _nsPathCollectProjects() {'), INDEX_SRC.indexOf('function _nsProjectIsExpanded('));
    assert.match(collector, /var src = nsPickerSources\(\);/);
    assert.match(collector, /src\.candidates\.forEach\(function\(c\) \{ addPath\(c\.path, c\.source, c\.meta\); \}\);/);
    assert.doesNotMatch(collector, /allRecentSessions/, 'the collector no longer reads the sidebar recent list itself');
    assert.match(INDEX_SRC, /projectsSeq: 0,/);
    const candidatePaths = INDEX_SRC.slice(INDEX_SRC.indexOf('function _nsPathCandidatePaths() {'), INDEX_SRC.indexOf('function _nsPathRefreshHostStatus() {'));
    assert.match(candidatePaths, /return nsPickerCandidatePaths\(\);/);
    assert.match(COMMANDS_SRC, /if \(typeof nsMachineFoldersReset === 'function'\) nsMachineFoldersReset\(next\);/);
    assert.doesNotMatch(COMMANDS_SRC, /function localProjectKeyFor\(/, 'the one copy lives in machine-pool-shared.js');
  });

  test('the frozen files stay inside their ceilings', () => {
    const lines = lineCount;
    // The ceilings ARE the file-size freeze ledger (one source of truth; it only ever shrinks), read
    // through tests/helpers/file-size-ceiling.js — not a copy of one day's line count, which went stale
    // the moment another change used the ledger's own headroom.
    const ceiling = frozenCeiling;
    assert.ok(Number.isInteger(ceiling('public/index.html')), 'public/index.html is in the freeze ledger');
    assert.ok(lines(INDEX_SRC) <= ceiling('public/index.html'), `public/index.html is ${lines(INDEX_SRC)} lines, over ${ceiling('public/index.html')}`);
    assert.ok(lines(COMMANDS_SRC) <= ceiling('public/js/core/session-commands.js'), `public/js/core/session-commands.js is ${lines(COMMANDS_SRC)} lines, over ${ceiling('public/js/core/session-commands.js')}`);
    assert.ok(lines(MODULE_SRC) <= 1500, 'the new module is inside the 1500-line file ceiling');
  });
}
