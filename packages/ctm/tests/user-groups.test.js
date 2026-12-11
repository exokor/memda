'use strict';

// @test-inputs: ../public/js/core/user-groups.js ../public/js/session-group-actions.js ../public/js/core/session-group-gesture-actions.js ../public/js/core/active-session-tree-ui.js ../public/js/core/session-group-menu.js

//
// The user-group HEAD (public/js/core/user-groups.js), the ACTIONS a click runs
// (public/js/session-group-actions.js) and the disclosure state the page persists
// (public/js/core/active-session-tree-ui.js#toggleGroupExpanded). The tree shape itself is
// tests/active-session-tree.test.js's job; this file is the module and the interaction.
//
// The actions module is a browser IIFE that reads page globals -- `state`, `fetch`, `toast`,
// `programCloseDialog`, `setupRenameInput`, `renderSessionList`, `savePref` -- so it runs here in a vm
// sandbox with a DOM stub, and the pieces it calls are the REAL shipped sources:
//   * `programCloseDialog` from public/js/core/active-session-tree-ui.js,
//   * `setupRenameInput` SLICED out of public/js/terminal/runtime-20.js,
//   * the pin-order model + adapter from public/js/session-pin-order{,-ui}.js.
// Nothing in this file boots a server, a browser or a database.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const groups = require('../public/js/core/user-groups.js');
const tree = require('../public/js/core/active-session-tree.js');
const { lineCount, indexHtmlCeiling } = require('./helpers/file-size-ceiling');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const UI_SOURCE = read('public', 'js', 'core', 'active-session-tree-ui.js');
const ACTIONS_SOURCE = read('public', 'js', 'session-group-actions.js');
// The writers, the readers and the head's × listener moved out of the actions module (its
// top-level IIFE was over the function-size budget); both are loaded, as the page does.
const GESTURE_SOURCE = read('public', 'js', 'core', 'session-group-gesture-actions.js');
const PIN_UI_SOURCE = read('public', 'js', 'session-pin-order-ui.js');
const PIN_MODEL_SOURCE = read('public', 'js', 'session-pin-order.js');
const RUNTIME_SOURCE = read('public', 'js', 'terminal', 'runtime-20.js');
const MENU_SOURCE = read('public', 'js', 'core', 'session-group-menu.js');
const INDEX_SOURCE = read('public', 'index.html');

// public/index.html's ceiling is declared ONCE, in tests/helpers/file-size-ceiling.js, which reads
// lint/file-size-freeze.json -- the ledger ../../tools/file-size-lint.js enforces. The page once carried THREE
// independent pins and they drifted apart, so whichever test you read first told a different story about the
// same file. Read the ceiling from the helper; never pin a second number here, and never re-implement the
// line count (the helper owns the lint's own rule -- a trailing newline is not a line).

// `setupRenameInput` is the page's ONE rename editor; slice the shipped function rather than a copy.
const RENAME_SOURCE = (() => {
  const start = RUNTIME_SOURCE.indexOf('function setupRenameInput(');
  assert.ok(start > -1, 'setupRenameInput is in public/js/terminal/runtime-20.js');
  const end = RUNTIME_SOURCE.indexOf('\nfunction ', start + 1);
  const source = RUNTIME_SOURCE.slice(start, end === -1 ? undefined : end);
  assert.ok(source.includes('keydown'), 'the slice is the whole function');
  return source;
})();

// --- DOM stub -------------------------------------------------------------------------------------
// One compound matcher (tag / .class / #id / [attr] / [attr="value"]); `querySelectorAll` walks the
// tree for it. Deliberately not a general selector engine -- a broader one would stop testing the
// module's own attribute scans.

function matches(node, selector) {
  const compound = String(selector).trim();
  if (compound === '*') return true;
  const attr = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(compound);
  if (attr) {
    const value = node.getAttribute(attr[1]);
    if (attr[2] === undefined) { if (value === null) return false; }
    else if (value !== attr[2]) return false;
  }
  const rest = compound.replace(/\[[^\]]*\]/g, '').replace(/:[a-z-]+(\([^)]*\))?/g, '');
  const cls = /\.([\w-]+)/.exec(rest);
  if (cls && !String(node.className).split(/\s+/).includes(cls[1])) return false;
  const id = /#([\w-]+)/.exec(rest);
  if (id && node.getAttribute('id') !== id[1]) return false;
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest);
  if (tag && node.tagName !== tag[1].toUpperCase()) return false;
  return true;
}

function makeDom() {
  const created = [];
  const docListeners = {};

  function node(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '', style: {}, type: '', value: '', maxLength: 0, disabled: false,
      childNodes: [], parentNode: null, attrs: {}, listeners: {},
      get textContent() {
        if (el.childNodes.length) return el.childNodes.map((child) => child.textContent).join('');
        return el._text || '';
      },
      set textContent(value) { el.childNodes.length = 0; el._text = String(value == null ? '' : value); },
      appendChild(child) { el.childNodes.push(child); child.parentNode = el; return child; },
      removeChild(child) {
        const at = el.childNodes.indexOf(child);
        if (at >= 0) el.childNodes.splice(at, 1);
        child.parentNode = null;
        return child;
      },
      setAttribute(name, value) { el.attrs[String(name)] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)) ? el.attrs[String(name)] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)); },
      addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
      removeEventListener(type, fn) {
        const list = el.listeners[type] || [];
        const at = list.indexOf(fn);
        if (at >= 0) list.splice(at, 1);
      },
      matches(selector) { return matches(el, selector); },
      closest(selector) {
        let cursor = el;
        while (cursor) { if (cursor.matches && cursor.matches(selector)) return cursor; cursor = cursor.parentNode; }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        const walk = (n) => {
          for (const child of n.childNodes) {
            if (child.tagName && matches(child, selector)) out.push(child);
            if (child.childNodes) walk(child);
          }
        };
        walk(el);
        return out;
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      contains(candidate) {
        let cursor = candidate;
        while (cursor) { if (cursor === el) return true; cursor = cursor.parentNode; }
        return false;
      },
      getBoundingClientRect() { return { top: 0, bottom: 10, left: 0, width: 100, height: 10 }; },
      scrollIntoView() {},
      focus() { el.focused = true; if (document.activeElement !== undefined) document.activeElement = el; },
      select() { el.selected = true; },
      click() { el.fire('click'); },
      fire(type, event) { for (const fn of (el.listeners[type] || []).slice()) fn(event || { type: type, target: el }); },
    };
    created.push(el);
    return el;
  }

  const body = node('body');
  const document = {
    body: body,
    documentElement: node('html'),
    activeElement: body,
    createElement: (tag) => node(tag),
    getElementById: (id) => (String(id) === 'session-list' ? list : null),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list_ = docListeners[type] || [];
      const at = list_.indexOf(fn);
      if (at >= 0) list_.splice(at, 1);
    },
  };
  const list = node('div');
  list.setAttribute('id', 'session-list');
  body.appendChild(list);

  return {
    document: document, body: body, list: list, created: created, docListeners: docListeners, node: node,
    clickCapture(target) {
      const event = {
        type: 'click', target: target, defaultPrevented: false, propagationStopped: false,
        preventDefault() { event.defaultPrevented = true; },
        stopPropagation() { event.propagationStopped = true; },
      };
      for (const fn of (docListeners.click || []).slice()) {
        if (event.propagationStopped) break;
        fn(event);
      }
      return event;
    },
    keydown(target, key) {
      const event = {
        type: 'keydown', key: key, target: target,
        preventDefault() { event.defaultPrevented = true; },
        stopPropagation() { event.propagationStopped = true; },
      };
      return event;
    },
  };
}

// --- the page sandbox -----------------------------------------------------------------------------

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise: promise, resolve: resolve };
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status: status, json: () => Promise.resolve(body) };
}

const GROUP = (fields) => Object.assign({ id: 'g1', name: 'Release train', pinned: false, kind: 'user', position: 0 }, fields || {});

function sessionRow(id, fields, group) {
  return { id: id, meta: Object.assign({ label: id + ' title', bucket: 'idle' }, fields || {}, group ? { group: group } : {}) };
}

/**
 * Load the shipped modules into one vm sandbox with a DOM stub and a fake page. `reply` decides what
 * each fetch answers (`{status, body}`); every request is recorded, so "one PUT" is assertable.
 */
function loadPage(options) {
  const opts = options || {};
  const dom = makeDom();
  const requests = [];
  const toasts = [];
  const prefs = [];
  const sessions = new Map();
  for (const row of opts.sessions || []) sessions.set(row.id, row);

  const sandbox = {
    document: dom.document,
    window: null,
    console: console,
    state: Object.assign({
      sessions: sessions, token: 'tok', programExpanded: {}, groupExpanded: {},
      activeTab: null, pendingCloseIds: new Map(),
    }, opts.state || {}),
    getSessionStatus: (s) => ({ cls: (s && s.meta && s.meta.bucket) || 'idle', text: 'x' }),
    activeStatusBucket: (cls) => (cls === 'stale' ? 'idle' : cls),
    activeSessionDisplayLabel: (s, id) => String((s && s.meta && s.meta.label) || id),
    savePref: (key, value) => { prefs.push([key, value]); return { ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }; },
    renderSessionList: () => {
      sandbox.calls.render += 1;
      // The real render re-draws every head from the tree, so a chip's aria-expanded always reflects
      // `state.groupExpanded` (an absent id reads COLLAPSED -- owner ruling,
      // public/js/core/user-groups.js#userGroupExpanded).
      for (const chip of dom.document.querySelectorAll('.group-chip')) {
        chip.setAttribute('aria-expanded', sandbox.state.groupExpanded[String(chip.getAttribute('data-group-id'))] === true ? 'true' : 'false');
      }
    },
    toast: (message, toastOpts) => { toasts.push([message, toastOpts]); },
    fetch: (url, init) => {
      requests.push({ url: url, method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : null });
      const reply = typeof opts.reply === 'function' ? opts.reply(url, init, requests.length) : opts.reply;
      const answer = reply || { status: 200, body: {} };
      return Promise.resolve(response(answer.status, answer.body === undefined ? {} : answer.body));
    },
    setTimeout: (fn) => { void fn; return 0; },
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    calls: { render: 0 },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(UI_SOURCE, sandbox, { filename: 'active-session-tree-ui.js' });
  vm.runInContext(RENAME_SOURCE, sandbox, { filename: 'runtime-20.js#setupRenameInput' });
  vm.runInContext(PIN_MODEL_SOURCE, sandbox, { filename: 'session-pin-order.js' });
  vm.runInContext(PIN_UI_SOURCE, sandbox, { filename: 'session-pin-order-ui.js' });
  vm.runInContext(ACTIONS_SOURCE, sandbox, { filename: 'session-group-actions.js' });
  vm.runInContext(GESTURE_SOURCE, sandbox, { filename: 'session-group-gesture-actions.js' });
  return {
    sandbox: sandbox, dom: dom, requests: requests, toasts: toasts, prefs: prefs,
    sessions: sessions, state: sandbox.state, renders: () => sandbox.calls.render,
  };
}

// The group head the tree emits, mounted as the same nodes the page builds: a `.session-group.group-head`
// wrapper inside #session-list holding the inner row, its `.group-label` and the chip.
function mountGroupHead(page, group) {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const wrapper = page.dom.node('div');
  wrapper.className = 'session-group program-head group-head';
  wrapper.setAttribute('data-group-id', group.id);
  const row = page.dom.node('div');
  row.className = 'session-item program-head group-head';
  row.setAttribute('data-group-id', group.id);
  row.setAttribute('data-depth', '0');
  const label = page.dom.node('span');
  label.className = 'label group-label';
  label.textContent = group.name;
  const chip = page.dom.node('button');
  chip.className = 'program-lanes-chip group-chip';
  chip.setAttribute('data-group-id', group.id);
  // owner ruling: a group with nothing stored is drawn COLLAPSED, so the mounted chip starts
  // `aria-expanded="false"` (the state a real first render paints) and the first click OPENS it.
  chip.setAttribute('aria-expanded', 'false');
  const close = page.dom.node('button');
  close.className = 'close-btn group-close-btn';
  close.setAttribute('data-group-close', group.id);
  row.appendChild(label);
  row.appendChild(chip);
  row.appendChild(close);
  wrapper.appendChild(row);
  page.dom.list.appendChild(wrapper);
  return { wrapper: wrapper, row: row, label: label, chip: chip, close: close, esc: esc };
}

const labelInput = (label) => label.querySelectorAll('input')[0] || null;
const jsonable = (value) => JSON.parse(JSON.stringify(value));

// ==================================================================================================
// The module itself (public/js/core/user-groups.js)
// ==================================================================================================

test('groupByUserGroup keeps first-appearance order, the caller order inside a group, and returns the rest untouched', () => {
  const rows = [
    { id: 'a', group: GROUP({ id: 'g1' }) },
    { id: 'b', group: GROUP({ id: 'g2', name: 'Second' }) },
    { id: 'c', group: GROUP({ id: 'g1' }) },
    { id: 'd' },
  ];
  const out = groups.groupByUserGroup(rows);
  assert.deepStrictEqual(out.groups.map((g) => [g.id, g.name, g.members.map((r) => r.id)]),
    [['g1', 'Release train', ['a', 'c']], ['g2', 'Second', ['b']]]);
  assert.deepStrictEqual(out.rest.map((r) => r.id), ['d'], 'a row with no group keeps its own order');
  // The rule never reorders work -- the caller sorts by `position`
  assert.deepStrictEqual(rows.map((r) => r.id), ['a', 'b', 'c', 'd'], 'the input is never mutated');
});

test('groupByUserGroup reads the caller`s readers and ignores a group with no id', () => {
  const rows = [{ key: 'x', stamp: { id: 'g9', name: 'Nine' } }, { key: 'y', stamp: {} }];
  const out = groups.groupByUserGroup(rows, { idOf: (r) => r.key, groupOf: (r) => r.stamp });
  assert.deepStrictEqual(out.groups.map((g) => g.id), ['g9']);
  assert.deepStrictEqual(out.rest.map((r) => r.key), ['y']);
  assert.deepStrictEqual(groups.groupByUserGroup(null).groups, []);
});

test('userGroupExpanded defaults COLLAPSED, honours an explicit boolean and force-expands while filtering', () => {
  // Groups stay collapsed by default -- the same default SA programs have.
  assert.strictEqual(groups.userGroupExpanded({}, 'g1'), false, 'a group with no stored value is collapsed');
  assert.strictEqual(groups.userGroupExpanded({ g1: true }, 'g1'), true, 'the open group is the stored deviation');
  assert.strictEqual(groups.userGroupExpanded({ g1: false }, 'g1'), false);
  assert.strictEqual(groups.userGroupExpanded(undefined, 'g1'), false, 'never throws on a missing pref');
  assert.strictEqual(groups.userGroupExpanded({ g1: false }, 'g1', { filtering: true }), true, 'filtering force-expands');
  assert.strictEqual(groups.userGroupExpanded({ g1: true }, 'g1', { filtering: true }), true, 'filtering force-expands an open group too');
  assert.strictEqual(groups.userGroupExpanded({ g1: 'no' }, 'g1'), false, 'only a real boolean is honoured');
});

test('userGroupNameMatches is a trimmed, case-insensitive substring -- never an empty-query match', () => {
  assert.strictEqual(groups.userGroupNameMatches('Release train', 'rele'), true);
  assert.strictEqual(groups.userGroupNameMatches('Release train', '  TRAIN '), true);
  assert.strictEqual(groups.userGroupNameMatches('Release train', 'nope'), false);
  assert.strictEqual(groups.userGroupNameMatches('Release train', ''), false);
  assert.strictEqual(groups.userGroupNameMatches(undefined, 'rel'), false);
});

test('userGroupHeadHtml is the treeitem, escapes every value and drops the system group`s controls', () => {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const root = { groupId: 'g<1"', name: 'A & B', pinned: true, counts: { sessions: 1 }, rollup: 'idle' };
  const html = groups.userGroupHeadHtml(root, { escHtml: esc, jsArg: esc, expanded: false, chipHtml: '<CHIP>' });
  assert.match(html, /^<div class="session-group program-head group-head" data-group-id="g&lt;1&quot;">/);
  assert.match(html, /role="treeitem" aria-level="1" aria-expanded="false" aria-controls="group-members-g&lt;1&quot;"/);
  assert.match(html, /data-status-bucket="idle" title="1 session"/);
  assert.match(html, /<span class="label group-label" ondblclick="startGroupNameEdit\('g&lt;1&quot;', event\)"/);
  assert.match(html, /A &amp; B<\/span>/);
  assert.match(html, /class="session-pin group-pin pinned" data-group-pin="g&lt;1&quot;" aria-pressed="true"/);
  assert.match(html, /<CHIP><button type="button" class="close-btn group-close-btn"/);
  assert.ok(!html.includes('g<1"'), 'the raw id never reaches the markup');

  // A system group is the reaper's -- no pin, no rename, no ×
  const system = groups.userGroupHeadHtml({ groupId: 'g2', name: 'merge-queue', kind: 'system', counts: {} }, { escHtml: esc });
  assert.doesNotMatch(system, /session-pin|ondblclick|data-group-close/);
  assert.match(system, /role="treeitem"/, 'it still renders as the same head');
});

// Groups must be draggable into a new position: the head takes the
// pinned row`s reorder grip from the CALLER (`h.gripHtml`), keyed `group:<id>` so the reorder controller
// and `active_pin_order` can key it like any other pinned root. The module stays DOM-free: with no
// builder there is no grip, which is exactly what the Recent head (its pins are stars) passes.
test('the caller`s grip is drawn between the dot and the icon slot, for a pinned user head only', () => {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const gripHtml = (key, label, pinnedRoot) => `<GRIP key="${key}" label="${label}" pinned="${pinnedRoot}">`;
  const html = groups.userGroupHeadHtml({ groupId: 'g1', name: 'Train', pinned: true, counts: {} },
    { escHtml: esc, jsArg: esc, gripHtml: gripHtml });

  assert.strictEqual((html.match(/<GRIP /g) || []).length, 1, 'exactly one grip');
  assert.ok(html.includes('key="group:g1"'), 'keyed `group:<id>`, the active_pin_order entry a group holds');
  assert.ok(html.includes('pinned="true"'), 'and announced as a pinned root');
  const at = ['<span class="dot"></span>', '<GRIP ', '<span class="group-icon session-icon-slot"'].map((n) => html.indexOf(n));
  assert.ok(at.every((i) => i > -1) && at[0] < at[1] && at[1] < at[2], 'in the pinned row`s own column: dot, grip, icon');

  const unpinned = groups.userGroupHeadHtml({ groupId: 'g1', name: 'Train', pinned: false, counts: {} },
    { escHtml: esc, jsArg: esc, gripHtml: gripHtml });
  assert.strictEqual(unpinned.includes('<GRIP'), false, 'an unpinned group is not in the pinned order, so it draws none');
  assert.strictEqual(groups.userGroupHeadHtml({ groupId: 'g1', name: 'Train', pinned: true, counts: {} }, { escHtml: esc, gripHtml: gripHtml })
    .includes('<GRIP'), true, 'the builder is only consulted for a pinned head');
  assert.strictEqual(groups.userGroupHeadHtml({ groupId: 'g1', name: 'Train', pinned: true, counts: {} }, { escHtml: esc })
    .includes('<GRIP'), false, 'no builder (the Recent head, a test page) means no grip');
});

// ==================================================================================================
// The group head icon looked bad: the folder icon + the styled pin.
// ==================================================================================================
//
// The head used to draw `groupPinButtonHtml` in the row's agent-icon column with NO CSS rule anywhere,
// so Chrome painted its default button chrome (grey square, black glyph). The pin now moves after the
// label, styles it, and puts a folder icon in the icon column, so the group name lines up with every
// ungrouped row's title.

/** The first declaration block for `selector` in a stylesheet (selectors here are distinctive). */
function cssBlock(cssSource, selector) {
  const at = cssSource.indexOf(selector);
  assert.ok(at > -1, 'the stylesheet declares `' + selector + '`');
  const open = cssSource.indexOf('{', at);
  const close = cssSource.indexOf('}', open);
  return cssSource.slice(open + 1, close);
}

test('the head draws dot, folder icon, label, pin, chip and × -- in that order', () => {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const html = groups.userGroupHeadHtml(
    { groupId: 'g1', name: 'shells', pinned: false, counts: { sessions: 2 }, rollup: 'idle' },
    { escHtml: esc, jsArg: esc, expanded: true, chipHtml: '<CHIP>' });

  const order = ['<span class="dot"></span>', '<span class="group-icon session-icon-slot" aria-hidden="true">',
    '<span class="label group-label"', '<button type="button" class="session-pin group-pin"', '<CHIP>',
    '<button type="button" class="close-btn group-close-btn"'];
  const at = order.map((needle) => html.indexOf(needle));
  assert.ok(at.every((i) => i > -1), 'every part is drawn: ' + JSON.stringify(order.filter((_, i) => at[i] === -1)));
  for (let i = 1; i < at.length; i += 1) assert.ok(at[i] > at[i - 1], order[i] + ' comes after ' + order[i - 1]);

  // the icon is an inline outline SVG that takes its colour from `currentColor` (never a baked hex)
  const icon = /<span class="group-icon[\s\S]*?<\/span>/.exec(html)[0];
  assert.match(icon, /<svg viewBox="0 0 24 24"/);
  assert.match(icon, /stroke="currentColor"/);
  assert.match(icon, /aria-hidden="true"/);
  assert.ok(/class="group-icon session-icon-slot"/.test(icon), 'Reuses the row agent-icon column');
  assert.ok(icon.indexOf('<svg') < icon.indexOf('</span>'), 'the svg is inside the icon slot');

  // every attribute the pin button had survives the move
  assert.match(html, /class="session-pin group-pin" data-group-pin="g1" aria-pressed="false" aria-label="Pin group shells" title="Pin group" onclick="toggleGroupPin\('g1', event\)"/);

  // a system group keeps the folder icon but, being the reaper's, draws no pin / rename / ×
  const system = groups.userGroupHeadHtml({ groupId: 'g2', name: 'merge-queue', kind: 'system', counts: {} }, { escHtml: esc });
  assert.match(system, /<span class="group-icon session-icon-slot" aria-hidden="true">/, 'the same folder icon');
  assert.doesNotMatch(system, /session-pin|ondblclick|data-group-close/);
});

test('the folder glyph is OPEN when expanded and CLOSED when collapsed', () => {
  const esc = String;
  const open = groups.userGroupHeadHtml({ groupId: 'g1', name: 'g', counts: {} }, { escHtml: esc, expanded: true });
  const shut = groups.userGroupHeadHtml({ groupId: 'g1', name: 'g', counts: {} }, { escHtml: esc, expanded: false });
  const pathOf = (html) => /<path d="([^"]+)"/.exec(html)[1];
  assert.notStrictEqual(pathOf(open), pathOf(shut), 'the two states draw different folder paths');
  for (const html of [open, shut]) {
    assert.match(html, /class="group-icon session-icon-slot" aria-hidden="true"/);
  }
  // the disclosure the svg states is the one the row already announces
  assert.match(open, /aria-expanded="true"/);
  assert.match(shut, /aria-expanded="false"/);
});

test('session-pin.css gives the pin no default chrome, hides it until hover/focus, accents it when pinned', () => {
  const css = read('public', 'css', 'session-pin.css');

  // the button's own defaults are reset -- this is what Chrome was painting instead
  const pin = cssBlock(css, '.group-pin {');
  assert.match(pin, /background:\s*none;/);
  assert.match(pin, /border:\s*0;/);
  assert.match(pin, /display:\s*inline-flex;/);
  assert.match(pin, /cursor:\s*pointer;/);
  assert.match(pin, /margin-left:\s*6px;/);
  assert.match(pin, /color:\s*var\(--fg-muted/);
  assert.match(cssBlock(css, '.group-pin svg'), /fill:\s*currentColor/);

  // unpinned: invisible until the head is hovered / focus reaches inside; the Recent summary too, or an
  // unpinned Recent pin would never appear (that head is a <summary>, not a .group-head)
  assert.match(pin, /opacity:\s*0;/);
  const revealAt = css.indexOf('.group-head:hover .group-pin');
  assert.ok(revealAt > -1, 'the head reveals its pin on hover');
  const reveal = css.slice(css.lastIndexOf('}', revealAt) + 1, css.indexOf('}', revealAt) + 1);
  assert.match(reveal, /\.group-head:hover \.group-pin/);
  assert.match(reveal, /\.group-head:focus-within \.group-pin/);
  assert.match(reveal, /\.recent-group-summary:hover \.group-pin/);
  assert.match(reveal, /\.recent-group-summary:focus-within \.group-pin/);
  assert.match(reveal, /opacity:\s*0\.7/);

  // pinned: always visible, in the accent colour, and keyboard focus is an outline (never hidden)
  const pinned = cssBlock(css, '.group-pin.pinned,');
  assert.match(pinned, /opacity:\s*1;/);
  assert.match(pinned, /color:\s*var\(--accent/);
  assert.match(css, /\[aria-pressed="true"\]/);
  const focus = cssBlock(css, '.group-pin:focus-visible');
  assert.match(focus, /opacity:\s*1;/);
  assert.match(focus, /outline:\s*2px solid var\(--accent/);

  // the folder icon is muted and the same 14px glyph the rows draw
  assert.match(cssBlock(css, '.group-icon {'), /color:\s*var\(--fg-muted/);
  assert.match(cssBlock(css, '.group-icon svg'), /width:\s*14px/);
});

test('the head`s chip is the group`s own -- "N sessions", no program or grant chrome', () => {
  const out = tree.buildActiveSessionTree([
    ['a', { meta: { group: GROUP({ position: 0 }), bucket: 'running', order: 0 } }],
    ['b', { meta: { group: GROUP({ position: 1 }), bucket: 'waiting', order: 1 } }],
  ], { bucketOf: (id, s) => s.meta.bucket, compareRows: (x, y) => x[1].meta.order - y[1].meta.order });
  // the fixture only needs the members drawn, so it names the group open (an absent id is collapsed now).
  const units = tree.flattenActiveSessionTree(out, { rowHtml: (id) => `<r id="${id}">`, escHtml: String, groupExpandedMap: { g1: true } });
  const head = units.find((u) => u.key === 'group-head:g1').html;
  assert.match(head, /data-group-id="g1" aria-expanded="true"/);
  assert.match(head, /▾<\/span>2 sessions · <span class="program-lanes-waiting">1 needs you<\/span> · 1 running/);
  assert.ok(!head.includes('data-program-close'), 'the group head offers no program close control');
  assert.ok(!head.includes('to approve'), 'a group has no EM grants to approve');
});

// ==================================================================================================
// Rename (public/js/session-group-actions.js#startGroupNameEdit / renameGroup)
// ==================================================================================================

test('double-click opens the ONE editor on the head label, with the whole name selected', () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
  const head = mountGroupHead(page, GROUP());
  const event = page.dom.keydown(head.label, 'dblclick');
  const input = page.sandbox.startGroupNameEdit('g1', event);

  assert.ok(input, 'the editor is returned');
  assert.strictEqual(event.propagationStopped, true, 'the dblclick never reaches the row');
  assert.strictEqual(input.value, 'Release train');
  assert.strictEqual(input.maxLength, 80, 'the server`s own 1..80 rule');
  assert.strictEqual(input.selected, true, 'the whole name is selected');
  assert.strictEqual(labelInput(head.label), input, 'the editor lives INSIDE the label');
  assert.strictEqual(page.sandbox.startGroupNameEdit('g1'), null, 'a second dblclick is a no-op while editing');
});

test('Enter sends exactly ONE PUT, to the group endpoint, with the trimmed name', async () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
  const head = mountGroupHead(page, GROUP());
  const input = page.sandbox.startGroupNameEdit('g1');
  input.value = '  Renamed train  ';
  for (const fn of input.listeners.keydown || []) fn({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(page.requests.length, 1, 'exactly one request');
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/g1?token=tok', method: 'PUT', body: { name: 'Renamed train' },
  });
  assert.strictEqual(head.label.textContent, 'Renamed train', 'the optimistic name is shown immediately');
  // a later re-render already carries it, because the local stamp was written too
  assert.strictEqual(page.sessions.get('a').meta.group.name, 'Renamed train');
});

test('Escape sends nothing and restores the old text', async () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
  const head = mountGroupHead(page, GROUP());
  const input = page.sandbox.startGroupNameEdit('g1');
  input.value = 'discard me';
  for (const fn of input.listeners.keydown || []) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(page.requests, [], 'Escape sends nothing at all');
  assert.strictEqual(head.label.textContent, 'Release train', 'the old name is restored');
  assert.strictEqual(page.sessions.get('a').meta.group.name, 'Release train');
});

test('an unchanged name, or an empty one, sends nothing (an empty name reverts)', async () => {
  for (const value of ['Release train', '   ', '']) {
    const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
    const head = mountGroupHead(page, GROUP());
    const input = page.sandbox.startGroupNameEdit('g1');
    input.value = value;
    input.fire('blur');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(page.requests, [], JSON.stringify(value) + ' sends nothing');
    assert.strictEqual(head.label.textContent, 'Release train');
  }
});

test('an over-long name reverts rather than letting the server refuse it', async () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
  const head = mountGroupHead(page, GROUP());
  const input = page.sandbox.startGroupNameEdit('g1');
  input.value = 'x'.repeat(81);
  input.fire('blur');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(page.requests, []);
  assert.strictEqual(head.label.textContent, 'Release train');
});

test('a failed PUT puts the old name back and says so', async () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())], reply: { status: 404, body: { error: 'group_not_found' } } });
  const head = mountGroupHead(page, GROUP());
  const input = page.sandbox.startGroupNameEdit('g1');
  input.value = 'Renamed train';
  input.fire('blur');
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(page.requests.length, 1);
  assert.strictEqual(head.label.textContent, 'Release train', 'the optimistic copy is reverted');
  assert.strictEqual(page.sessions.get('a').meta.group.name, 'Release train');
});

test('renameGroup is the plain entry point and refuses a no-op or a nameless call', async () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
  assert.strictEqual(await page.sandbox.renameGroup('g1', 'Release train'), false);
  assert.strictEqual(await page.sandbox.renameGroup('g1', '  '), false);
  assert.strictEqual(await page.sandbox.renameGroup('', 'x'), false);
  assert.deepStrictEqual(page.requests, []);
  assert.strictEqual(await page.sandbox.renameGroup('g1', 'Other'), true);
  assert.strictEqual(page.requests.length, 1);
  assert.deepStrictEqual(jsonable(page.requests[0].body), { name: 'Other' });
});

test('the editor cannot be destroyed by a list re-render', () => {
  // The page skips a re-render while an input is open (public/index.html#renderSessionList), and the
  // group head is a KEYED patch unit, so its DOM node is reused rather than replaced.
  const start = INDEX_SOURCE.indexOf('function renderSessionList(');
  const end = INDEX_SOURCE.indexOf('\nfunction ', start + 1);
  assert.match(INDEX_SOURCE.slice(start, end), /if \(list\.querySelector\('input'\)\) return;/,
    'an open rename editor blocks the re-render');
  const build = () => tree.buildActiveSessionTree([
    ['a', { meta: { group: GROUP(), bucket: 'idle', order: 0 } }],
  ], { bucketOf: (id, s) => s.meta.bucket });
  const flatten = (out) => tree.flattenActiveSessionTree(out, { rowHtml: (id) => `<r id="${id}">`, escHtml: String, groupExpandedMap: {} });
  const first = flatten(build());
  const second = flatten(build());
  assert.deepStrictEqual(first.map((u) => u.key), second.map((u) => u.key), 'the patch key is stable');
  assert.strictEqual(first[0].html, second[0].html, 'an unchanged head re-uses its node (`__rsig` matches)');
  assert.match(first[0].key, /^group-head:/, 'the head is keyed by the group, not by a member row');
});

// ==================================================================================================
// Close (public/js/session-group-actions.js#closeGroup, through the REAL programCloseDialog)
// ==================================================================================================

function dialogTitle(page) {
  const host = page.dom.body.childNodes.find((el) => el.className === 'program-close-backdrop');
  if (!host) return null;
  const card = host.childNodes.find((el) => el.className === 'program-close-dialog');
  const heading = card && card.childNodes.find((el) => el.className === 'program-close-title');
  return heading ? heading.textContent : null;
}
function dialogButtons(page) {
  const host = page.dom.body.childNodes.find((el) => el.className === 'program-close-backdrop');
  const card = host && host.childNodes.find((el) => el.className === 'program-close-dialog');
  const actions = card && card.childNodes.find((el) => el.className === 'program-close-actions');
  return {
    confirm: actions.childNodes.find((el) => el.className === 'program-close-primary'),
    cancel: actions.childNodes.find((el) => el.className === 'program-close-secondary'),
  };
}

test('the × with a running member asks first, in the group`s own words', async () => {
  const page = loadPage({ sessions: [
    sessionRow('run1', { bucket: 'running' }, GROUP()),
    sessionRow('idle1', { bucket: 'idle' }, GROUP({ position: 1 })),
  ] });
  const head = mountGroupHead(page, GROUP());

  const event = page.dom.clickCapture(head.close);
  assert.strictEqual(event.propagationStopped, true, 'the head owns the click');
  assert.strictEqual(event.defaultPrevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(dialogTitle(page), 'Close 1 running session and Release train?');
  const buttons = dialogButtons(page);
  assert.strictEqual(buttons.confirm.textContent, 'Close all');
  assert.strictEqual(buttons.cancel.textContent, 'Wait');
  assert.deepStrictEqual(page.requests, [], 'nothing is sent before the owner answers');
});

test('"Wait" sends nothing at all', async () => {
  const page = loadPage({ sessions: [sessionRow('run1', { bucket: 'running' }, GROUP())] });
  mountGroupHead(page, GROUP());
  page.dom.clickCapture(page.dom.list.querySelectorAll('.close-btn')[0]);
  await new Promise((resolve) => setImmediate(resolve));
  dialogButtons(page).cancel.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(page.requests, []);
  assert.deepStrictEqual(page.toasts, []);
});

test('"Close all" sends exactly one POST with closeRunning:true', async () => {
  const page = loadPage({ sessions: [
    sessionRow('run1', { bucket: 'running' }, GROUP()),
    sessionRow('run2', { bucket: 'running' }, GROUP({ position: 1 })),
  ], reply: { status: 200, body: { closed: ['run1', 'run2'], leftMembers: [], leftLanes: [] } } });
  mountGroupHead(page, GROUP());
  page.dom.clickCapture(page.dom.list.querySelectorAll('.close-btn')[0]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(dialogTitle(page), 'Close 2 running sessions and Release train?');
  dialogButtons(page).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(page.requests.length, 1);
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/g1/close?token=tok', method: 'POST', body: { closeRunning: true },
  });
  assert.deepStrictEqual(page.toasts, [], 'a clean close says nothing');
});

test('with no running member the close is sent directly -- no dialog, no closeRunning flag', async () => {
  const page = loadPage({ sessions: [sessionRow('idle1', { bucket: 'idle' }, GROUP())], reply: { status: 200, body: { closed: [] } } });
  mountGroupHead(page, GROUP());
  page.dom.clickCapture(page.dom.list.querySelectorAll('.close-btn')[0]);
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(dialogTitle(page), null, 'no ask was raised');
  assert.strictEqual(page.requests.length, 1);
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/g1/close?token=tok', method: 'POST', body: {},
  });
});

test('a 409 names members this client did not see and asks ONCE more with the server`s own list', async () => {
  const page = loadPage({
    sessions: [sessionRow('idle1', { bucket: 'idle' }, GROUP())],
    reply: (url, init, n) => (n === 1
      ? { status: 409, body: { error: 'group_members_running', running: ['run1'] } }
      : { status: 200, body: { closed: ['run1'], leftMembers: [], leftLanes: [] } }),
  });
  mountGroupHead(page, GROUP());
  page.dom.clickCapture(page.dom.list.querySelectorAll('.close-btn')[0]);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(dialogTitle(page), 'Close 1 running session and Release train?');
  dialogButtons(page).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(page.requests.length, 2);
  assert.deepStrictEqual(jsonable(page.requests.map((r) => r.body)), [{}, { closeRunning: true }]);
});

test('a member the close could not take out is NAMED, never claimed closed', async () => {
  const page = loadPage({
    sessions: [sessionRow('run1', { bucket: 'running' }, GROUP())],
    reply: { status: 200, body: { closed: ['run1'], leftMembers: [{ machine: 'box-b', ctmSessionId: 'x' }], leftLanes: [] } },
  });
  mountGroupHead(page, GROUP());
  page.dom.clickCapture(page.dom.list.querySelectorAll('.close-btn')[0]);
  await new Promise((resolve) => setImmediate(resolve));
  dialogButtons(page).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(page.toasts.map((t) => t[0]), ['1 member on another machine stayed open.']);
});

test('closeGroup is the plain entry point and reports a refused close', async () => {
  const page = loadPage({ sessions: [sessionRow('idle1', {}, GROUP())], reply: { status: 404, body: { error: 'group_not_found' } } });
  assert.strictEqual(await page.sandbox.closeGroup('g1'), false);
  assert.deepStrictEqual(page.toasts.map((t) => t[0]), ['Could not close this group.']);
  assert.strictEqual(page.toasts[0][1].type, 'error');
  assert.strictEqual(await page.sandbox.closeGroup(''), false);
});

// ==================================================================================================
// Pin + ungroup (public/js/session-group-actions.js)
// ==================================================================================================

test('the head`s pin button flips the group`s own pin with PUT {pinned}', async () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())], reply: { status: 200, body: { group: { id: 'g1' } } } });
  const event = page.dom.keydown(null, 'click');
  await page.sandbox.toggleGroupPin('g1', event);

  assert.strictEqual(event.propagationStopped, true);
  assert.strictEqual(page.requests.length, 1);
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/g1?token=tok', method: 'PUT', body: { pinned: true },
  });
  assert.strictEqual(page.sessions.get('a').meta.group.pinned, true, 'the optimistic copy moves the row now');
});

test('setGroupPinned writes the value it is given, and a refused write is reverted', async () => {
  const ok = loadPage({ sessions: [sessionRow('a', {}, GROUP({ pinned: true }))] });
  await ok.sandbox.setGroupPinned('g1', false);
  assert.deepStrictEqual(jsonable(ok.requests[0].body), { pinned: false });
  assert.strictEqual(ok.sessions.get('a').meta.group.pinned, false);

  const refused = loadPage({ sessions: [sessionRow('a', {}, GROUP())], reply: { status: 404, body: {} } });
  assert.strictEqual(await refused.sandbox.setGroupPinned('g1', true), false);
  assert.strictEqual(refused.sessions.get('a').meta.group.pinned, false, 'the pin is put back');
});

test('ungroup DELETEs the group and names the members that kept their pin', async () => {
  const page = loadPage({
    sessions: [sessionRow('a', {}, GROUP({ pinned: true }))],
    reply: { status: 200, body: { repinned: ['a'] } },
  });
  assert.strictEqual(await page.sandbox.ungroup('g1'), true);
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/g1?token=tok', method: 'DELETE', body: null,
  });
  assert.deepStrictEqual(page.toasts.map((t) => t[0]), ['Ungrouped — 1 session kept pinned.']);
});

test('an ungrouped member has no pin control from the page`s row template either', () => {
  // The row template suppresses the pin for a group member (the head holds the one pin), and the
  // reorder grip is only drawn for a pinned ROOT -- a member is handed neither.
  assert.match(INDEX_SOURCE, /const pinUi = globalThis\.CTMActiveSessionPin, showPin = !!pinUi && c\.lane !== true && c\.groupMember !== true && !_isWorkerSession\(s\);/);
});

test('a pinned group is a root in active_pin_order, so the controller can order it', async () => {
  const dom = makeDom();
  const saved = [];
  const sandbox = {
    document: dom.document, window: null, console: console,
    _ctmState: {
      sessions: new Map([['s1', { id: 's1', meta: { lifecyclePinned: true } }], ['m1', { id: 'm1', meta: { group: GROUP({ pinned: true }) } }]]),
    },
    savePref: (key, value) => { saved.push([key, value]); return { ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }; },
    renderSessionList: () => {},
    CTMActiveSessionPin: { announce: () => {} },
    innerWidth: 1200, innerHeight: 900,
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PIN_MODEL_SOURCE, sandbox, { filename: 'session-pin-order.js' });
  vm.runInContext(PIN_UI_SOURCE, sandbox, { filename: 'session-pin-order-ui.js' });

  const api = sandbox.CTMActivePinOrder;
  api.hydrate(['group:g1', 's1']);
  // Both are roots, so the group can be moved relative to the session: `moveActivePinOrder` refuses any
  // pair that is not in `getRoots()`, and the group is only there because it is a pinned-group entry.
  assert.strictEqual(await api.move('s1', 'group:g1', 'before'), true);
  assert.deepStrictEqual(jsonable(saved), [['active_pin_order', ['s1', 'group:g1']]]);
  // and the member row itself is NOT a pinned root (its pin is the group`s)
  assert.strictEqual(api.compare(['m1', { meta: { lifecyclePinned: true } }], ['s1', {}], () => 0) > 0, true,
    'a grouped row is not in the order, so it sorts after every real root');
});

// ==================================================================================================
// The disclosure pref (public/js/core/active-session-tree-ui.js#toggleGroupExpanded)
// ==================================================================================================

test('the chip toggles the pref, stores the OPEN state, and prunes to the live + visible groups', () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
  const head = mountGroupHead(page, GROUP());
  mountGroupHead(page, GROUP({ id: 'g2', name: 'Other' }));

  // owner ruling: a group with nothing stored is COLLAPSED, so the first click OPENS it --
  // the open state is now the deviation the pref stores.
  page.sandbox.toggleGroupExpanded('g1', page.dom.keydown(head.chip, 'click'));
  assert.deepStrictEqual(jsonable(page.state.groupExpanded), { g1: true }, 'the open group is the stored deviation');
  assert.deepStrictEqual(jsonable(page.prefs[0]), ['group_expanded', { g1: true }]);
  assert.strictEqual(head.chip.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(page.renders() > 0, true, 'the list is re-rendered');

  page.sandbox.toggleGroupExpanded('g1', page.dom.keydown(head.chip, 'click'));
  assert.deepStrictEqual(jsonable(page.state.groupExpanded), { g1: false });

  // the stored `true` is the deviation that matters now, so it survives the prune for a live group ...
  page.sandbox._setGroupExpanded({ g1: true, g9: true });
  assert.deepStrictEqual(jsonable(page.state.groupExpanded), { g1: true }, 'g9 belongs to no live group');
});

test('Alt+click sets every visible group at once (Slack), and the keyboard contract is the program`s', () => {
  const page = loadPage({ sessions: [sessionRow('a', {}, GROUP())] });
  const head = mountGroupHead(page, GROUP());
  mountGroupHead(page, GROUP({ id: 'g2', name: 'Other' }));

  // every visible group starts collapsed, so Alt+click opens them all at once.
  page.sandbox.toggleGroupExpanded('g1', { altKey: true, preventDefault() {}, stopPropagation() {} });
  assert.deepStrictEqual(jsonable(page.state.groupExpanded), { g1: true, g2: true });

  page.sandbox._groupChipKeydown({ key: ' ', preventDefault() {}, stopPropagation() {} }, 'g1');
  assert.strictEqual(page.state.groupExpanded.g1, false);
  page.sandbox._groupChipKeydown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} }, 'g1');
  assert.strictEqual(page.state.groupExpanded.g1, true);
  page.sandbox._groupChipKeydown({ key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} }, 'g1');
  assert.strictEqual(page.state.groupExpanded.g1, false);
});

test('the close dialog took a `noun`, and the program`s own wording is byte-identical', () => {
  const start = UI_SOURCE.indexOf('function programCloseDialog(');
  const end = UI_SOURCE.indexOf('\n  function ', start + 1);
  const source = UI_SOURCE.slice(start, end);
  assert.match(source, /const noun = _str\(opts\.noun\)\.trim\(\) \|\| 'lane';/, 'the default is the program`s own');
  assert.match(source, /'Close ' \+ plural\(running\.length, 'running ' \+ noun\) \+ ' and ' \+ label \+ '\?'/);
  assert.strictEqual(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(source), false,
    'the group variant adds no markup string');
});

// ==================================================================================================
// The wiring (public/index.html -- WIRING ONLY, and it may not grow)
// ==================================================================================================

test('the page loads the two new scripts on the shared core line and wires the group rule through', () => {
  assert.match(INDEX_SOURCE, /<script src="js\/core\/user-groups\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
  assert.match(INDEX_SOURCE, /<script src="js\/session-group-actions\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
  assert.ok(INDEX_SOURCE.indexOf('js/core/user-groups.js') < INDEX_SOURCE.indexOf('js/core/active-session-tree.js'),
    'the group rule is loaded before the tree that resolves it');
  assert.match(INDEX_SOURCE, /programOf: s => s\.meta && s\.meta\.program, groupOf: s => s\.meta && s\.meta\.group,/);
  assert.match(INDEX_SOURCE, /expandedMap: state\.programExpanded, groupExpandedMap: state\.groupExpanded,/);
});

test('a group-name match keeps every member row (the search filter ORs the group name in)', () => {
  assert.match(INDEX_SOURCE, /CTMActiveSessionSearch\.matches\(id, s, activeFilterQuery\) \|\| \(s\.meta\.group && userGroupNameMatches\(s\.meta\.group\.name, activeFilterQuery\)\)/);
  // and the semantic: every member row carries the same stamped name, so all of them pass
  const rows = [sessionRow('a', {}, GROUP()), sessionRow('b', {}, GROUP({ position: 1 }))];
  assert.deepStrictEqual(rows.filter((s) => groups.userGroupNameMatches(s.meta.group.name, 'release')).map((s) => s.id), ['a', 'b']);
});

test('the pref is hydrated on boot beside program_expanded, and only a real boolean is kept', () => {
  assert.match(INDEX_SOURCE, /state\.programExpanded = \{\}; state\.groupExpanded = \{\};/);
  assert.match(INDEX_SOURCE, /prefGroups = \(prefs\.group_expanded && typeof prefs\.group_expanded === 'object'\) \? prefs\.group_expanded : \{\}/);
  assert.match(INDEX_SOURCE, /for \(const \[gid, val\] of Object\.entries\(prefGroups\)\) if \(typeof val === 'boolean'\) state\.groupExpanded\[String\(gid\)\] = val;/);
});

// ==================================================================================================
// Drop-create (lands in the rename editor), Undo and the menu path
// ==================================================================================================
//
// The gesture's own rules (who may be a source, the 450 ms dwell, the re-render) are
// tests/session-group-gesture.test.js's job; this file covers what the WRITES do and what the NON-DRAG
// path reaches. Both paths meet here on purpose: a menu-path test runs a menu item's own onclick and
// compares the request it produces with the one the gesture entry point produces.

const CREATE_201 = {
  status: 201,
  body: { group: GROUP({ id: 'g9', name: 'Deploy pipeline' }), pinTransferredFrom: [], movedFrom: [] },
};

/**
 * The page's render, reduced to what these tests need: it mounts the newly stamped head, unless the
 * rename editor is open -- which is the real `renderSessionList`'s own guard (asserted below, and by
 * "the editor cannot be destroyed by a list re-render").
 */
function renderHeadOn(page, group) {
  let mounted = null;
  page.sandbox.renderSessionList = () => {
    page.sandbox.calls.render += 1;
    if (page.dom.list.querySelector('input')) { page.sandbox.calls.renderSkipped += 1; return; }
    if (!mounted) mounted = mountGroupHead(page, group);
  };
  page.sandbox.calls.renderSkipped = 0;
  return () => mounted;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// --- the menu module (public/js/core/session-group-menu.js) in the same sandbox ---------------------

function loadMenu(page) {
  vm.runInContext(MENU_SOURCE, page.sandbox, { filename: 'session-group-menu.js' });
  return page.sandbox.CTMSessionGroupMenu;
}

/**
 * The items of a builder's HTML, in document order: `{label, onclick, open, src, machine}` per `.ctx-item`.
 * `open`/`src`/`machine` are the picker opener's data attributes (the item itself carries no inline
 * handler); `onclick` is what the head's own items still use.
 */
function itemsOf(html) {
  return String(html).split('<div class="ctx-item"').slice(1).map((chunk) => {
    const tag = chunk.slice(0, chunk.indexOf('>'));
    const attr = (name) => {
      const found = new RegExp(name + '="([^"]*)"').exec(tag);
      return found ? found[1] : '';
    };
    const label = /^[^>]*>([^<]*)</.exec(chunk);
    return { label: label ? label[1].trim() : '', onclick: attr('onclick'), open: attr('data-sg-open'), src: attr('data-sg-src'), machine: attr('data-sg-machine') };
  });
}

/** Run a menu item's onclick exactly as the browser would (the handler is a real global lookup). */
function runItem(page, handler) {
  return vm.runInContext(handler, page.sandbox, { filename: 'menu-item.js' });
}

/**
 * The shared combobox, stubbed exactly as the brief says: `globalThis.CtmModelPicker = { open(opts) }`.
 * Every call is recorded; `opts` is the last one. The real popover is driven in the browser instead
 * (tests-e2e/session-groups-flow.test.js).
 */
function capturePicker(page) {
  const seen = [];
  page.sandbox.CtmModelPicker = { open(opts) { seen.push(opts); return { close() { seen.closed = (seen.closed || 0) + 1; } }; } };
  return { all: seen, get count() { return seen.length; }, get opts() { return seen[seen.length - 1] || null; } };
}

/** The opener node the delegated listener sees: the item's own data attributes, on a real node. */
function openerFor(page, item) {
  const node = page.dom.node('div');
  node.setAttribute('data-sg-open', item.open);
  node.setAttribute('data-sg-src', item.src);
  node.setAttribute('data-sg-machine', item.machine);
  return node;
}

/** Mount rendered rows in `#session-list`, in this order -- the order the owner reads. */
function mountListRows(page, ids) {
  for (const id of ids) {
    const row = page.dom.node('div');
    row.className = 'session-item';
    row.setAttribute('data-session-id', id);
    page.dom.list.appendChild(row);
  }
}

// ---------------------------------------------------------------------------------------

test('a drop-create names the group after the target, then opens the editor on the whole name', async () => {
  const page = loadPage({
    sessions: [sessionRow('a', { label: 'Rotate the keys' }), sessionRow('b', { label: 'Deploy pipeline' })],
    reply: (url) => (url.indexOf('/api/session-groups') === 0 ? CREATE_201 : {}),
  });
  const headOf = renderHeadOn(page, GROUP({ id: 'g9', name: 'Deploy pipeline' }));

  assert.strictEqual(await page.sandbox.createGroupFrom({ id: 'a' }, { id: 'b' }), 'g9');
  await flush();

  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups?token=tok', method: 'POST',
    body: { name: 'Deploy pipeline', members: [{ machine: '', ctmSessionId: 'b' }, { machine: '', ctmSessionId: 'a' }] },
  }, 'named after the TARGET, members [dst, src], machine left to the server');

  const head = headOf();
  assert.ok(head, 'the render put the new head in the list');
  const input = labelInput(head.label);
  assert.ok(input, 'the head is in rename mode, with no second click');
  assert.strictEqual(input.value, 'Deploy pipeline', 'the default name is the target`s label');
  assert.strictEqual(input.selected, true, 'and the whole name is selected');
  assert.strictEqual(input.maxLength, 80, 'the server`s own rule');
});

test('a re-render during the rename keeps the editor, and Enter confirms the default name', async () => {
  const page = loadPage({
    sessions: [sessionRow('a', { label: 'Rotate the keys' }), sessionRow('b', { label: 'Deploy pipeline' })],
    reply: (url) => (url.indexOf('/api/session-groups') === 0 ? CREATE_201 : {}),
  });
  // the guard the stub mirrors, straight from the page
  const start = INDEX_SOURCE.indexOf('function renderSessionList(');
  assert.match(INDEX_SOURCE.slice(start, start + 400), /if \(list\.querySelector\('input'\)\) return;/);

  const headOf = renderHeadOn(page, GROUP({ id: 'g9', name: 'Deploy pipeline' }));
  await page.sandbox.createGroupFrom({ id: 'a' }, { id: 'b' });
  await flush();

  const input = labelInput(headOf().label);
  page.sandbox.renderSessionList(true); // a frame lands mid-edit
  assert.strictEqual(page.sandbox.calls.renderSkipped, 1, 'the render stood down');
  assert.strictEqual(labelInput(headOf().label), input, 'the very same editor is still in the label');

  for (const fn of input.listeners.keydown || []) fn({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  await flush();
  assert.strictEqual(page.requests.length, 1, 'Enter on the untouched default sends nothing');
  assert.strictEqual(headOf().label.textContent, 'Deploy pipeline');
});

test('Escape keeps the default name (nothing is renamed, nothing is sent)', async () => {
  const page = loadPage({
    sessions: [sessionRow('a', { label: 'Rotate the keys' }), sessionRow('b', { label: 'Deploy pipeline' })],
    reply: (url) => (url.indexOf('/api/session-groups') === 0 ? CREATE_201 : {}),
  });
  const headOf = renderHeadOn(page, GROUP({ id: 'g9', name: 'Deploy pipeline' }));
  await page.sandbox.createGroupFrom({ id: 'a' }, { id: 'b' });
  await flush();

  const input = labelInput(headOf().label);
  input.value = 'discard me';
  for (const fn of input.listeners.keydown || []) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  await flush();
  assert.strictEqual(page.requests.length, 1, 'no PUT: the default name stands');
  assert.strictEqual(headOf().label.textContent, 'Deploy pipeline');
});

// ---------------------------------------------------------------------------------------

test('Undo on a drop-create ungroups, re-pins the transferred member and takes its slot back', async () => {
  const page = loadPage({
    sessions: [
      sessionRow('a', { label: 'Rotate the keys' }),
      sessionRow('b', { label: 'Deploy pipeline' }),
      sessionRow('z', { label: 'Zeta' }),
    ],
    reply: (url, init) => {
      if (url.indexOf('/api/session-groups') === 0 && (!init || init.method === 'POST')) {
        return { status: 201, body: { group: GROUP({ id: 'g9', name: 'Deploy pipeline' }), pinTransferredFrom: [{ machine: '', ctmSessionId: 'a' }], movedFrom: [] } };
      }
      if (url.indexOf('/api/session-groups/g9') === 0) return { status: 200, body: { ok: true, repinned: ['a'] } };
      return { status: 200, body: { ok: true } };
    },
  });
  renderHeadOn(page, GROUP({ id: 'g9', name: 'Deploy pipeline' }));
  page.sandbox.CTMActivePinOrder.hydrate(['group:g9', 'z']); // the new group held a pinned slot

  await page.sandbox.createGroupFrom({ id: 'a' }, { id: 'b' });
  await flush();

  assert.deepStrictEqual(jsonable(page.sandbox.CTMActivePinOrder.order()), ['a', 'z'],
    'the members take the `group:<id>` entry`s own index');
  // The head is drawn from the local group stamps, so this is what a render after the Undo sees.
  assert.strictEqual(page.sessions.get('b').meta.group.id, 'g9', 'the drop-create stamped both rows');
  assert.deepStrictEqual(jsonable(page.prefs[page.prefs.length - 1]), ['active_pin_order', ['a', 'z']]);

  const undo = page.toasts.find(([, opts]) => opts && opts.key === 'session-group-undo');
  assert.ok(undo, 'ONE keyed Undo toast');
  assert.strictEqual(undo[0], 'Grouped Rotate the keys with Deploy pipeline · Undo');
  assert.strictEqual(undo[1].duration, 6000);
  assert.strictEqual(undo[1].type, 'success');

  undo[1].onClick();
  await flush();
  assert.deepStrictEqual(jsonable(page.requests.slice(1)), [
    { url: '/api/session-groups/g9?token=tok', method: 'DELETE', body: null },
    { url: '/api/sessions/a/pin?token=tok', method: 'POST', body: { pinned: true } },
  ], 'the inverse write, then the pin the create transferred');
  assert.deepStrictEqual(jsonable(page.sandbox.CTMActivePinOrder.order()), ['a', 'z'],
    'the member keeps its slot and is never added twice');
  // The create branch drops the local stamp on THIS frame, exactly as the join branch
  // does, so the head disappears at once -- nothing here re-sends session metadata, so a stamp that
  // survived would mean the head stayed until the server`s next frame.
  assert.strictEqual(page.sessions.get('b').meta.group, undefined, 'the target row loses the stamp at once');
  assert.strictEqual(page.sessions.get('a').meta.group, undefined, 'and so does the source row');
});

test('Undo on a join leaves the group, re-pins the member, and drops the local membership', async () => {
  const page = loadPage({
    sessions: [sessionRow('b', { label: 'Deploy pipeline' }), sessionRow('c', { label: 'Chores' }, GROUP({ id: 'g1' }))],
    reply: (url) => (url.indexOf('/members') >= 0
      ? { status: 201, body: { group: GROUP({ id: 'g1', name: 'Release train' }), pinTransferredFrom: [{ machine: 'box-2', ctmSessionId: 'b' }], movedFrom: [] } }
      : { status: 200, body: { ok: true } }),
  });
  page.sandbox.CTMActivePinOrder.hydrate(['group:g1', 'c']);

  assert.strictEqual(await page.sandbox.addToGroup({ id: 'b' }, 'g1'), true);
  await flush();
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/g1/members?token=tok', method: 'POST', body: { machine: '', ctmSessionId: 'b' },
  });
  assert.strictEqual(page.sessions.get('b').meta.group.id, 'g1', 'the row is stamped optimistically');
  assert.deepStrictEqual(jsonable(page.sandbox.CTMActivePinOrder.order()), ['b', 'c']);

  const undo = page.toasts.find(([, opts]) => opts && opts.key === 'session-group-undo');
  assert.strictEqual(undo[0], 'Grouped Deploy pipeline with Release train · Undo');
  undo[1].onClick();
  await flush();
  assert.deepStrictEqual(jsonable(page.requests.slice(1)), [
    { url: '/api/session-groups/leave?token=tok', method: 'POST', body: { machine: '', ctmSessionId: 'b' } },
    { url: '/api/sessions/b/pin?token=tok', method: 'POST', body: { pinned: true } },
  ], 'the inverse write, then the pin the join transferred');
  assert.strictEqual(page.sessions.get('b').meta.group, undefined, 'the row is no longer in the group');
  assert.deepStrictEqual(jsonable(page.sandbox.CTMActivePinOrder.order()), ['b', 'c'], 'in place, once');
});

test('a failed undo says so instead of pretending the grouping is gone', async () => {
  const page = loadPage({
    sessions: [sessionRow('a', { label: 'Rotate the keys' }), sessionRow('b', { label: 'Deploy pipeline' })],
    reply: (url, init) => {
      if (url.indexOf('/api/session-groups') === 0 && (!init || init.method === 'POST')) return CREATE_201;
      return { status: 404, body: { error: 'group_not_found' } };
    },
  });
  await page.sandbox.createGroupFrom({ id: 'a' }, { id: 'b' });
  await flush();
  page.toasts.find(([, opts]) => opts && opts.key === 'session-group-undo')[1].onClick();
  await flush();
  assert.deepStrictEqual(jsonable(page.toasts.map((t) => t[0])).slice(1), ['Could not undo that grouping.']);
});

test('"Remove from group" leaves the group, sends the member ref, and says so', async () => {
  const page = loadPage({
    sessions: [sessionRow('c', { label: 'Chores' }, GROUP({ id: 'g1' }))],
    reply: { status: 200, body: { ok: true } },
  });
  assert.strictEqual(await page.sandbox.removeFromGroup({ id: 'c', machine: 'box-2' }), true);
  await flush();
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/leave?token=tok', method: 'POST', body: { machine: 'box-2', ctmSessionId: 'c' },
  }, 'a row from another machine names it');
  assert.strictEqual(page.sessions.get('c').meta.group, undefined);
  assert.deepStrictEqual(jsonable(page.toasts.map((t) => t[0])), ['Chores was removed from its group.']);
});

// --- The non-drag path (WCAG 2.2 SC 2.5.7) ------------------------------------------------

test('an Active row`s "Group with…" is ONE enabled item that opens CtmModelPicker, and the row it applies runs the very same create the gesture runs', async () => {
  const reply = (url) => (url.indexOf('/api/session-groups') === 0 ? CREATE_201 : {});
  const sessions = [sessionRow('a', { label: 'Rotate the keys' }), sessionRow('b', { label: 'Deploy pipeline' })];

  const page = loadPage({ sessions: sessions, reply: reply });
  const menu = loadMenu(page);
  const picker = capturePicker(page);

  const items = itemsOf(menu.activeItemsHtml('a'));
  assert.deepStrictEqual(jsonable(items.map((i) => i.label)), ['Group with…'],
    'one enabled item -- no inert "Group with ▸" section label and no flat candidate list');
  assert.strictEqual(items[0].open, 'group', 'the item names its own action');
  assert.strictEqual(items[0].src, 'a', 'and its own row');
  assert.strictEqual(items[0].machine, '', 'an Active row is local');
  assert.strictEqual(items[0].onclick, '', 'no inline handler: the module`s ONE delegated listener runs it');
  assert.strictEqual(/aria-disabled|pointer-events/.test(menu.activeItemsHtml('a')), false, 'never a disabled label');

  page.dom.clickCapture(openerFor(page, items[0])); // exactly what a real click on the item does
  assert.strictEqual(picker.count, 1, 'the item opened the shared combobox');
  assert.strictEqual(picker.opts.initialTab, 'group', 'on the tab the item named');
  assert.strictEqual(picker.opts.title, 'Group session');
  assert.strictEqual(picker.opts.tabs[0].id, 'group');
  assert.strictEqual(picker.opts.tabs.length, 1, 'no groups yet, so no join tab');

  const rows = (await picker.opts.tabs[0].loadRows()).groups[0].rows;
  const withB = rows.find((r) => r.data.id === 'b');
  assert.ok(withB, '"Deploy pipeline" is a candidate of "a"');
  assert.deepStrictEqual(jsonable(withB), { key: 'b', label: 'Deploy pipeline', sublabel: '', badges: [], data: { id: 'b', machine: '' } });
  const applied = await picker.opts.tabs[0].onApply(withB);
  assert.deepStrictEqual(jsonable(applied), { ok: true }, 'the picker closes on ok');
  await flush();

  const gesture = loadPage({ sessions: sessions, reply: reply });
  await gesture.sandbox.createGroupFrom({ id: 'a' }, { id: 'b' }); // the drag path`s own entry point
  await flush();

  assert.strictEqual(page.requests.length, 1, 'one request, no drag');
  assert.deepStrictEqual(jsonable(page.requests[0]), jsonable(gesture.requests[0]),
    'the menu is a second PATH to one implementation, never a second implementation');
  assert.ok(page.toasts.some(([, opts]) => opts && opts.key === 'session-group-undo'), 'and the same Undo');
});

test('"Add to group…" joins the group, and "Remove from group" is offered only to a member', async () => {
  const reply = (url) => (url.indexOf('/members') >= 0
    ? { status: 201, body: { group: GROUP({ id: 'g1', name: 'Release train' }), pinTransferredFrom: [], movedFrom: [] } }
    : { status: 200, body: { ok: true } });
  const page = loadPage({
    sessions: [
      sessionRow('b', { label: 'Deploy pipeline' }),
      sessionRow('c', { label: 'Chores' }, GROUP({ id: 'g1' })),
      sessionRow('d', { label: 'Zeta' }),
    ],
    reply: reply,
  });
  const menu = loadMenu(page);
  const picker = capturePicker(page);

  const loose = itemsOf(menu.activeItemsHtml('b'));
  assert.deepStrictEqual(jsonable(loose.map((i) => i.label)), ['Group with…', 'Add to group…'],
    'both items are drawn while a group exists');
  assert.strictEqual(loose.some((i) => i.label === 'Remove from group'), false, 'a loose row cannot be removed from anything');

  const joinItem = loose.find((i) => i.label === 'Add to group…');
  page.dom.clickCapture(openerFor(page, joinItem));
  assert.strictEqual(picker.opts.initialTab, 'join', 'the join item opens on the join tab');
  assert.deepStrictEqual(jsonable(picker.opts.tabs.map((t) => t.id)), ['group', 'join'], 'both tabs, group first');
  const groupRows = (await picker.opts.tabs[1].loadRows()).groups[0].rows;
  assert.deepStrictEqual(jsonable(groupRows.map((r) => [r.data.id, r.label])), [['g1', 'Release train']], 'the page`s own group list');
  await picker.opts.tabs[1].onApply(groupRows[0]);
  await flush();
  assert.deepStrictEqual(jsonable(page.requests[0]), {
    url: '/api/session-groups/g1/members?token=tok', method: 'POST', body: { machine: '', ctmSessionId: 'b' },
  }, 'the join writer, called once');

  const member = itemsOf(menu.activeItemsHtml('c'));
  const leave = member.find((i) => i.label === 'Remove from group');
  assert.ok(leave, 'a member row offers it');
  assert.match(leave.onclick, /CTMSessionGroupMenu\.leaveGroup\('c'\)/, 'and it is the one writer the gesture uses');
  await runItem(page, leave.onclick);
  await flush();
  assert.deepStrictEqual(jsonable(page.requests[1]), {
    url: '/api/session-groups/leave?token=tok', method: 'POST', body: { machine: '', ctmSessionId: 'c' },
  });
});

test('EVERY candidate is offered (no 12 cap), in read order, and never a lane, a worker, a one-off or a system head', async () => {
  const sessions = [sessionRow('src', { label: 'Source' })];
  for (let i = 0; i < 20; i += 1) sessions.push(sessionRow('r' + String(i).padStart(2, '0'), { label: 'Row ' + String(i).padStart(2, '0') }));
  sessions.push(sessionRow('lane', { label: 'Lane', program: { role: 'tl' } }));
  sessions.push(sessionRow('wk', { label: 'Worker', agentRole: 'worker' }));
  sessions.push(sessionRow('oo', { label: 'One-off', oneoff: { id: 'x' } }));
  sessions.push(sessionRow('sys', { label: 'System', group: GROUP({ id: 'gsys', kind: 'system' }) }));

  const page = loadPage({ sessions: sessions });
  const menu = loadMenu(page);
  const picker = capturePicker(page);
  mountListRows(page, ['r05', 'r00', 'r12']); // three rendered rows, in the list`s own order

  const items = itemsOf(menu.activeItemsHtml('src'));
  assert.deepStrictEqual(jsonable(items.map((i) => i.label)), ['Group with…', 'Add to group…'],
    'the whole candidate list moved into the picker -- no flat list, no cap, and the system head`s group is still a group');
  assert.strictEqual(items.some((i) => i.label === 'Remove from group'), false, 'the source is in no group');
  page.dom.clickCapture(openerFor(page, items[0]));

  const rows = (await picker.opts.tabs[0].loadRows()).groups[0].rows;
  const ids = rows.map((r) => r.data.id);
  assert.strictEqual(ids.length, 20, '20 candidates -> 20 rows; the first attempt`s 12 cap is gone');
  assert.deepStrictEqual(jsonable(ids.slice(0, 3)), ['r05', 'r00', 'r12'],
    'the rendered Active rows first, in the DOM`s own order -- not the session Map`s, and not by label');
  assert.deepStrictEqual(jsonable(ids.slice(3)), ['r01', 'r02', 'r03', 'r04', 'r06', 'r07', 'r08', 'r09',
    'r10', 'r11', 'r13', 'r14', 'r15', 'r16', 'r17', 'r18', 'r19'],
  'and the rest -- the rows the list does not render -- by label');
  for (const bad of ['lane', 'wk', 'oo', 'sys']) {
    assert.strictEqual(ids.includes(bad), false, bad + ' is never a candidate');
  }
  assert.strictEqual(ids.includes('src'), false, 'nor is the source itself');
});

test('the head`s menu offers Rename / Pin / Close group / Ungroup, and Rename opens the one editor', async () => {
  const page = loadPage({ sessions: [sessionRow('c', { label: 'Chores' }, GROUP({ id: 'g1' }))] });
  const head = mountGroupHead(page, GROUP({ id: 'g1' }));
  const menu = loadMenu(page);

  const items = itemsOf(menu.headItemsHtml('g1'));
  assert.deepStrictEqual(jsonable(items.map((i) => i.label)), ['Rename', 'Pin', 'Close group', 'Ungroup']);
  assert.match(items[0].onclick, /renameGroupHead\('g1'\)/);
  assert.match(items[1].onclick, /toggleGroupHeadPin\('g1'\)/);
  assert.match(items[2].onclick, /closeGroupHead\('g1'\)/);
  assert.match(items[3].onclick, /ungroupHead\('g1'\)/);
  assert.deepStrictEqual(jsonable(itemsOf(menu.headItemsHtml('g1')).length), 4, 'nothing else');

  await runItem(page, items[0].onclick); // the same editor a double-click opens
  const input = labelInput(head.label);
  assert.ok(input, 'Rename used the page`s one editor');
  assert.strictEqual(input.selected, true);

  const opened = menu.openHeadMenu({ target: head.label, clientX: 10, clientY: 10, preventDefault() {}, stopPropagation() {} });
  assert.ok(opened, 'the head opens its own menu');
  assert.strictEqual(opened.className, 'tab-context-menu');
  assert.match(String(opened.innerHTML), /Ungroup/);
  assert.strictEqual(menu.openHeadMenu({ target: page.dom.body, clientX: 1, clientY: 1 }), null, 'a click outside no head opens nothing');
});

test('a pinned group`s head offers Unpin', () => {
  const page = loadPage({ sessions: [sessionRow('c', { label: 'Chores' }, GROUP({ id: 'g1', pinned: true }))] });
  const menu = loadMenu(page);
  assert.deepStrictEqual(jsonable(itemsOf(menu.headItemsHtml('g1')).map((i) => i.label)), ['Rename', 'Unpin', 'Close group', 'Ungroup']);
});

// --- the wiring (public/index.html) ---------------------------------------------------------------

test('wiring: the page loads the menu module and calls it once, from the Active row menu', () => {
  assert.match(INDEX_SOURCE, /<script src="js\/core\/session-group-menu\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
  const start = INDEX_SOURCE.indexOf('function _showTabContextMenu(');
  const end = INDEX_SOURCE.indexOf('\nfunction _tabCtxDismiss(', start);
  assert.ok(start > 0 && end > start, 'the Active row menu is still the page`s own function');
  assert.match(INDEX_SOURCE.slice(start, end),
    /\$\{globalThis\.CTMSessionGroupMenu \? CTMSessionGroupMenu\.activeItemsHtml\(tabId\) : ''\}/,
    'ONE call, inside the existing markup');
  assert.match(INDEX_SOURCE, /oncontextmenu="_showTabContextMenu\(event, '\$\{id\}'\)"/, 'and every Active row carries it');
});

test('wiring: public/index.html is inside its frozen line ceiling', () => {
  const lines = lineCount(INDEX_SOURCE);
  assert.ok(lines <= indexHtmlCeiling(), 'index.html is ' + lines + ' lines, ceiling ' + indexHtmlCeiling());
});
