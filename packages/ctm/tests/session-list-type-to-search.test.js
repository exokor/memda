'use strict';

// Session list type-to-search. Pins the hard rules on fake events/elements: it fails if a modifier, IME
// Space or a repeat is ever captured, if a terminal/text-field target is ever taken, if the
// insertion is not an append-with-one-input-event, or if install() is not idempotent.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'public', 'index.html');
// The module is UMD (module.exports under Node), so a static literal require reaches the same code
// the browser loads as a classic script.
const mod = require('../public/js/core/session-list-type-to-search.js');

const INDEX_SOURCE = fs.readFileSync(INDEX_PATH, 'utf8');
// The page's freeze ledger has ONE reader: tests/helpers/file-size-ceiling.js. Never re-read
// lint/file-size-freeze.json here, and never re-implement the line count (a trailing newline is not a line).
const { lineCount, frozenCeiling } = require('./helpers/file-size-ceiling');

// ── fakes ────────────────────────────────────────────────────────────────────────────────────

function keyEvent(overrides = {}) {
  return {
    key: 'a',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 65,
    repeat: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    ...overrides,
  };
}

function fakeInput({ value = '', connected = true, disabled = false, rendered = true } = {}) {
  const input = {
    value,
    isConnected: connected,
    disabled,
    offsetParent: rendered ? {} : null,
    events: [],
    focusCalls: [],
    focus(opts) { input.focusCalls.push(opts); },
    setRangeText(text, start, end, mode) {
      input.value = input.value.slice(0, start) + text + input.value.slice(end);
      input.range = { text, start, end, mode };
    },
    dispatchEvent(ev) { input.events.push(ev); return true; },
  };
  return input;
}

function fakeDoc(elements) {
  const doc = {
    body: { tagName: 'BODY' },
    documentElement: { tagName: 'HTML' },
    activeElement: null,
    listeners: [],
    getElementById: (id) => elements[id] || null,
    addEventListener(type, fn, capture) { doc.listeners.push({ type, fn, capture, on: 'doc' }); },
    removeEventListener(type, fn, capture) {
      const i = doc.listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
      if (i >= 0) doc.listeners.splice(i, 1);
    },
  };
  return doc;
}

function fakeWin() {
  const win = {
    listeners: [],
    isUserEditableFocusElement: () => false,
    isTerminalFocusElement: () => false,
    addEventListener(type, fn, capture) { win.listeners.push({ type, fn, capture, on: 'win' }); },
    removeEventListener(type, fn, capture) {
      const i = win.listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
      if (i >= 0) win.listeners.splice(i, 1);
    },
  };
  return win;
}

function el(tagName, { inSidebar = false } = {}) {
  const node = {
    tagName,
    inSidebar,
    closest(sel) { return sel === '.xterm' && node.isXterm ? node : null; },
    contains(other) { return inSidebar && other && other.inSidebar !== false; },
  };
  return node;
}

// A minimal real DOM tree for: `closest` walks ancestors against a comma-joined selector of
// class (".x") and tag ("button") terms, and `contains` walks the same parent links.
function dom(tagName, { classes = [], id = undefined, parent = null } = {}) {
  const node = {
    tagName: tagName.toUpperCase(),
    id,
    className: classes.join(' '),
    classSet: new Set(classes),
    parent,
    children: [],
    matches(sel) {
      return String(sel).split(',').some((raw) => {
        const term = raw.trim();
        if (!term) return false;
        if (term.startsWith('.')) return node.classSet.has(term.slice(1));
        return node.tagName === term.toUpperCase();
      });
    },
    closest(sel) {
      let cur = node;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parent;
      }
      return false;
    },
  };
  if (parent) parent.children.push(node);
  return node;
}

// ── isTypeToSearchKey ────────────────────────────────────────────────────────────────

test('isTypeToSearchKey takes printable unmodified keys only', () => {
  for (const key of ['a', 'Z', '7', '-', 'é', '?']) {
    assert.strictEqual(mod.isTypeToSearchKey(keyEvent({ key })), true, `expected ${JSON.stringify(key)} to be captured`);
  }
  // Shift alone is still one character (names 'Z').
  assert.strictEqual(mod.isTypeToSearchKey(keyEvent({ key: 'Z', shiftKey: true })), true);

  for (const key of [' ', 'Enter', 'Escape', 'ArrowDown', 'ArrowUp', 'Backspace', 'Tab', 'Shift', 'F1']) {
    assert.strictEqual(mod.isTypeToSearchKey(keyEvent({ key })), false, `expected ${JSON.stringify(key)} to be left alone`);
  }
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    assert.strictEqual(mod.isTypeToSearchKey(keyEvent({ key: 'k', [modifier]: true })), false, `expected ${modifier} chord to be left alone`);
  }
  assert.strictEqual(mod.isTypeToSearchKey(keyEvent({ key: 'a', isComposing: true })), false);
  assert.strictEqual(mod.isTypeToSearchKey(keyEvent({ key: 'a', keyCode: 229 })), false);
  assert.strictEqual(mod.isTypeToSearchKey(keyEvent({ key: 'a', repeat: true })), false);
  assert.strictEqual(mod.isTypeToSearchKey(null), false);
  assert.strictEqual(mod.isTypeToSearchKey({}), false);
});

// ── pointerArmsSidebar ──────────────────────────────────────────────

test('pointerArmsSidebar arms list space but never a session-row press', () => {
  const sidebar = dom('div', { id: 'sidebar' });
  const sessionList = dom('div', { id: 'session-list', parent: sidebar });
  const row = dom('div', { classes: ['session-item'], parent: sessionList });
  const rowLabel = dom('span', { classes: ['label'], parent: row });
  const rowClose = dom('button', { classes: ['close-btn'], parent: row });
  const recentRow = dom('div', { classes: ['recent-item'], parent: sidebar });
  const header = dom('h3', { parent: sidebar });
  const chip = dom('span', { classes: ['active-header-counts'], parent: header });
  const cleanup = dom('button', { classes: ['session-cleanup-open'], parent: sidebar });
  const sort = dom('select', { id: 'active-sort', parent: sidebar });
  const outside = dom('div', { classes: ['session-item'] });

  // Arms: list space, a header, a chip inside a header, the sidebar itself, a sidebar control, and a
  // control that lives inside a row (the row's own action — it is not the row press).
  for (const [name, node] of [
    ['sidebar itself', sidebar],
    ['#session-list list space', sessionList],
    ['a header', header],
    ['a chip span not in a row', chip],
    ['a sidebar button', cleanup],
    ['a sidebar <select>', sort],
    ['a button inside a row', rowClose],
  ]) {
    assert.strictEqual(mod.pointerArmsSidebar(node, sidebar), true, `expected ${name} to arm capture`);
  }

  // Never arms: the row itself, any part of it that is not a control, a recent row, anything outside
  // the sidebar, and a missing target / sidebar.
  for (const [name, node] of [
    ['a session row div', row],
    ['a label span inside a row', rowLabel],
    ['a .recent-item', recentRow],
    ['an element outside the sidebar', outside],
    ['null target', null],
    ['undefined target', undefined],
  ]) {
    assert.strictEqual(mod.pointerArmsSidebar(node, sidebar), false, `expected ${name} NOT to arm capture`);
  }
  assert.strictEqual(mod.pointerArmsSidebar(row, null), false, 'no sidebar node → nothing arms');
  assert.strictEqual(mod.pointerArmsSidebar(row, {}), false, 'a sidebar without contains() → nothing arms');
  // A sidebar-contained target with no closest() at all: the row test cannot run, so the press is
  // treated as list space (the `!(t.closest && …)` branch).
  const bare = dom('span', { parent: sidebar });
  bare.closest = undefined;
  assert.strictEqual(mod.pointerArmsSidebar(bare, sidebar), true);
});

// ── sidebarOwnsTyping ────────────────────────────────────────────────────────────────

test('sidebarOwnsTyping is true only for the sidebar surface with free focus', () => {
  const doc = { body: { tagName: 'BODY' }, documentElement: { tagName: 'HTML' } };
  const sidebar = el('DIV', { inSidebar: true });
  const sidebarButton = { tagName: 'BUTTON', inSidebar: true };
  const terminalHost = { tagName: 'DIV', inSidebar: false };
  const base = { sidebar, doc, isEditable: () => false, isTerminal: () => false };

  // active = <body>/<html>/null with the sidebar as the surface.
  assert.strictEqual(mod.sidebarOwnsTyping({ ...base, surfaceIsSidebar: true, active: doc.body }), true);
  assert.strictEqual(mod.sidebarOwnsTyping({ ...base, surfaceIsSidebar: true, active: doc.documentElement }), true);
  assert.strictEqual(mod.sidebarOwnsTyping({ ...base, surfaceIsSidebar: true, active: null }), true);
  // a non-text control INSIDE the sidebar (e.g. the resize handle / a grade button)
  assert.strictEqual(mod.sidebarOwnsTyping({ ...base, surfaceIsSidebar: true, active: sidebarButton }), true);

  // surface ≠ sidebar (the last interaction was the terminal or the page body)
  assert.strictEqual(mod.sidebarOwnsTyping({ ...base, surfaceIsSidebar: false, active: doc.body }), false);
  // focus outside the sidebar (e.g. the terminal container).
  assert.strictEqual(mod.sidebarOwnsTyping({ ...base, surfaceIsSidebar: true, active: terminalHost }), false);
  // terminal / editable focus is never taken
  assert.strictEqual(mod.sidebarOwnsTyping({
    ...base, surfaceIsSidebar: true, active: sidebarButton, isTerminal: (n) => n === sidebarButton,
  }), false);
  assert.strictEqual(mod.sidebarOwnsTyping({
    ...base, surfaceIsSidebar: true, active: sidebarButton, isEditable: (n) => n === sidebarButton,
  }), false);
  // a <select> inside the sidebar keeps its native type-ahead
  const sidebarSelect = { tagName: 'SELECT', inSidebar: true };
  assert.strictEqual(mod.sidebarOwnsTyping({
    ...base, surfaceIsSidebar: true, active: sidebarSelect,
    isEditable: (n) => n.tagName === 'SELECT',
  }), false);
});

// ── redirectKeyToSearch ──────────────────────────────────────────────────────────────

test('redirectKeyToSearch appends, focuses preventScroll, dispatches one input event', () => {
  const input = fakeInput({ value: 'ab' });
  assert.strictEqual(mod.redirectKeyToSearch(input, 'c'), true);
  assert.strictEqual(input.value, 'abc');
  assert.deepStrictEqual(input.range, { text: 'c', start: 2, end: 2, mode: 'end' });
  assert.deepStrictEqual(input.focusCalls, [{ preventScroll: true }]);
  assert.strictEqual(input.events.length, 1);
  assert.strictEqual(input.events[0].type, 'input');
  assert.strictEqual(input.events[0].bubbles, true);
});

test('redirectKeyToSearch refuses and touches nothing when the guard refuses', () => {
  for (const opts of [{ connected: false }, { disabled: true }, { rendered: false }, { missing: true }]) {
    const input = opts.missing ? null : fakeInput(opts);
    assert.strictEqual(mod.redirectKeyToSearch(input, 'c'), false, `expected refusal for ${JSON.stringify(opts)}`);
    if (input) {
      assert.strictEqual(input.value, '');
      assert.strictEqual(input.focusCalls.length, 0);
      assert.strictEqual(input.events.length, 0);
    }
  }
});

// ── Install / uninstall ──────────────────────────────────────────────────────────────

test('install registers three listeners once and uninstall removes them', () => {
  const input = fakeInput();
  const sidebar = el('DIV', { inSidebar: true });
  const doc = fakeDoc({ sidebar, 'recent-search': input });
  const win = fakeWin();

  const uninstall = mod.install({ win, doc });
  assert.deepStrictEqual(doc.listeners.map((l) => `${l.type}:${l.capture}`), ['pointerdown:true', 'focusin:true']);
  assert.deepStrictEqual(win.listeners.map((l) => `${l.type}:${l.capture}`), ['keydown:true']);

  // A second install is a no-op (same listeners, no duplicate registration).
  const uninstall2 = mod.install({ win, doc });
  assert.strictEqual(doc.listeners.length, 2);
  assert.strictEqual(win.listeners.length, 1);

  uninstall2();
  assert.strictEqual(doc.listeners.length, 0);
  assert.strictEqual(win.listeners.length, 0);
  // idempotent in the other direction too: the first uninstall removed everything, and calling it
  // again (or the second one) must not throw
  uninstall();
  assert.strictEqual(doc.listeners.length, 0);
  assert.strictEqual(win.listeners.length, 0);
});

test('an installed keydown redirects into the box and stops the event', () => {
  const input = fakeInput();
  const sidebar = el('DIV', { inSidebar: true });
  const doc = fakeDoc({ sidebar, 'recent-search': input });
  const win = fakeWin();
  // install() captures win.isTerminalFocusElement once, so the seam is a mutable holder (the real
  // module resolves the runtime-03.js global the same way, once, at install time).
  let terminalFocus = () => false;
  win.isTerminalFocusElement = (n) => terminalFocus(n);
  const uninstall = mod.install({ win, doc });

  // The last pointer interaction was inside the sidebar, and focus fell back to <body>.
  doc.listeners.find((l) => l.type === 'pointerdown').fn({ target: sidebar });
  doc.activeElement = doc.body;

  const taken = keyEvent({ key: 'a' });
  win.listeners.find((l) => l.type === 'keydown').fn(taken);
  assert.strictEqual(taken.defaultPrevented, true);
  assert.strictEqual(taken.propagationStopped, true);
  assert.strictEqual(input.value, 'a');
  assert.deepStrictEqual(input.focusCalls, [{ preventScroll: true }]);
  assert.strictEqual(input.events.length, 1);

  // A key the terminal owns: focus moved out of the sidebar, so nothing is taken.
  const terminal = el('DIV');
  terminal.isXterm = true;
  terminalFocus = (n) => n === terminal;
  doc.activeElement = terminal;
  const untaken = keyEvent({ key: 'b' });
  win.listeners.find((l) => l.type === 'keydown').fn(untaken);
  assert.strictEqual(untaken.defaultPrevented, false);
  assert.strictEqual(input.value, 'a');

  // An already-handled key is never taken either.
  doc.activeElement = doc.body;
  const claimed = keyEvent({ key: 'c', defaultPrevented: true });
  win.listeners.find((l) => l.type === 'keydown').fn(claimed);
  assert.strictEqual(input.value, 'a');

  uninstall();
});

// ── index.html stays at the freeze ceiling, and the tag is chained ───────────────────

test('the module script tag is chained onto the mobile-home-screen-root.js line', () => {
  const lines = INDEX_SOURCE.split('\n');
  const anchor = lines.findIndex((l) => l.includes('js/core/mobile-home-screen-root.js'));
  assert.ok(anchor > 0, 'expected the js/core/mobile-home-screen-root.js line');
  assert.ok(
    lines[anchor].includes('<script src="/js/core/session-list-type-to-search.js?v=__CTM_ASSET_EPOCH__"></script>'),
    'expected the type-to-search script tag on the SAME line as mobile-home-screen-root.js (zero net lines)',
  );
  // Exactly one such tag, and no other line carries it.
  assert.strictEqual(INDEX_SOURCE.match(/js\/core\/session-list-type-to-search\.js/g).length, 1);

  const ceiling = frozenCeiling('public/index.html');
  assert.strictEqual(typeof ceiling, 'number', 'expected a public/index.html entry in lint/file-size-freeze.json');
  const indexLines = lineCount(INDEX_SOURCE);
  assert.ok(indexLines <= ceiling, `public/index.html is ${indexLines} lines, above the frozen ceiling ${ceiling}`);
});

test('the UMD surface is exactly the five documented functions', () => {
  assert.deepStrictEqual(
    Object.keys(mod).sort(),
    ['install', 'isTypeToSearchKey', 'pointerArmsSidebar', 'redirectKeyToSearch', 'sidebarOwnsTyping'],
  );
  for (const name of Object.keys(mod)) assert.strictEqual(typeof mod[name], 'function', `${name} must be a function`);
});
