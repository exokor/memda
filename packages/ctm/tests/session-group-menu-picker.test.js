'use strict';

// @test-inputs: ../public/js/core/session-group-menu.js ../public/css/app.css ../public/index.html ../public/js/index/

//
// What the reported shape was: right-click -> "Group with >" / "Add to group >" drawn as greyed, un-clickable
// section labels over a FLAT list capped at 12 ("No groups yet" when there were none), so with many
// sessions the wanted row was usually not in the list at all. What ships: up to THREE enabled items, and
// the two group ones open the repo's own APG combobox -- `CtmModelPicker` (public/js/model-picker.js;
// "one combobox, never a fifth copy") -- over EVERY candidate, in the Active list's own order.
//
// This file owns the MENU half: the item markup, the picker CALL (`anchor`, `title`, both tabs, the
// uncapped row walk, the writer each tab applies), the anchor scan, the two CSS/positioning invariants,
// and the inside-press dismiss fix. The real popover is driven in the browser by
// tests-e2e/session-groups-flow.test.js; the drag half is tests/list-reorder-drag.test.js's and
// tests/session-group-gesture.test.js's. The candidate ORDER is pinned in tests/user-groups.test.js
// which loads the shipped actions module against a real `#session-list`.
//
// The DOM is a purpose-built stub, like the sibling session-group suites: real node/attribute/listener
// plumbing plus a small parser for the flat `<div>` markup this module emits, so the menu's own items can
// be queried the way the delegated listener queries them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MENU_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-group-menu.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'public', 'css', 'app.css'), 'utf8');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

// The walk's own shape (`groupCandidates` -> `{id, machine, label}`), 20 of them: lifts the cap.
const CANDIDATES = Array.from({ length: 20 }, (_, i) => ({
  id: 'c' + String(i).padStart(2, '0'), machine: '', label: 'Session ' + i,
}));

/** vm-realm values have vm prototypes; deepStrictEqual compares prototypes, so compare plain copies. */
function plain(value) { return JSON.parse(JSON.stringify(value)); }

// --- the DOM stub -----------------------------------------------------------------------------------

function matches(node, selector) {
  const compound = String(selector).trim();
  if (compound === '*') return true;
  const attr = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(compound);
  if (attr) {
    const value = node.getAttribute(attr[1]);
    if (attr[2] === undefined) { if (value === null) return false; }
    else if (value !== attr[2]) return false;
  }
  const rest = compound.replace(/\[[^\]]*\]/g, '');
  const cls = /\.([\w-]+)/.exec(rest);
  if (cls && !String(node.className).split(/\s+/).includes(cls[1])) return false;
  const id = /#([\w-]+)/.exec(rest);
  if (id && node.getAttribute('id') !== id[1]) return false;
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest);
  if (tag && node.tagName !== tag[1].toUpperCase()) return false;
  return true;
}

function makeDom() {
  const VOID_TAGS = { input: 1, br: 1, img: 1, hr: 1, meta: 1 };
  const docListeners = {};
  function node(tag) {
    const el = {
      tagName: String(tag).toUpperCase(), nodeType: 1, className: '', style: {}, value: '',
      focused: 0, childNodes: [], parentNode: null, attrs: {}, listeners: {}, offsetWidth: 200, offsetHeight: 300,
      get classList() {
        const has = (name) => String(el.className).split(/\s+/).includes(name);
        return {
          contains: has,
          add: (name) => { if (!has(name)) el.className = (el.className + ' ' + name).trim(); },
          remove: (name) => { el.className = String(el.className).split(/\s+/).filter((c) => c && c !== name).join(' '); },
        };
      },
      get innerHeight() { return 720; },
      get innerWidth() { return 1280; },
      appendChild(child) { el.childNodes.push(child); child.parentNode = el; return child; },
      removeChild(child) { const at = el.childNodes.indexOf(child); if (at >= 0) el.childNodes.splice(at, 1); child.parentNode = null; return child; },
      get id() { return Object.prototype.hasOwnProperty.call(el.attrs, 'id') ? el.attrs.id : ''; },
      set id(value) { el.attrs.id = String(value); },
      setAttribute(name, value) { el.attrs[String(name)] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)) ? el.attrs[String(name)] : null; },
      removeAttribute(name) { delete el.attrs[String(name)]; },
      addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
      removeEventListener(type, fn) { const list = el.listeners[type] || []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); },
      focus() { el.focused += 1; },
      matches(selector) { return matches(el, selector); },
      closest(selector) { let cursor = el; while (cursor) { if (cursor.matches && cursor.matches(selector)) return cursor; cursor = cursor.parentNode; } return null; },
      querySelectorAll(selector) {
        const out = [];
        const walk = (n) => { for (const child of n.childNodes) { if (child.tagName && matches(child, selector)) out.push(child); if (child.childNodes) walk(child); } };
        walk(el);
        return out;
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      contains(other) { for (let n = other; n; n = n.parentNode) if (n === el) return true; return false; },
      get textContent() { if (el.childNodes.length) return el.childNodes.map((child) => child.textContent).join(''); return el._text || ''; },
      set textContent(value) { el.childNodes.length = 0; el._text = String(value == null ? '' : value); },
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html || ''; },
      set(html) {
        // A minimal stack parser for the flat markup this module emits (divs and spans).
        el._html = String(html);
        el.childNodes = [];
        const stack = [el];
        const re = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>])*)>/g;
        let m;
        while ((m = re.exec(el._html))) {
          const [full, close, tagName, attrText] = m;
          if (close) { if (stack.length > 1) stack.pop(); continue; }
          const child = node(tagName);
          const attrRe = /([\w-]+)="([^"]*)"/g;
          let a;
          while ((a = attrRe.exec(attrText))) {
            const name = a[1]; const value = a[2];
            if (name === 'class') child.className = value;
            else if (name === 'style') {
              for (const decl of value.split(';')) {
                const at = decl.indexOf(':');
                if (at > 0) child.style[decl.slice(0, at).trim()] = decl.slice(at + 1).trim();
              }
            } else child.setAttribute(name, value);
          }
          stack[stack.length - 1].appendChild(child);
          if (!VOID_TAGS[tagName.toLowerCase()]) stack.push(child);
          void full;
        }
      },
    });
    return el;
  }
  const body = node('body');
  const document = {
    body: body, defaultView: null, documentElement: node('html'),
    createElement: (tag) => node(tag),
    getElementById: (id) => body.querySelectorAll('[id="' + id + '"]')[0] || null,
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { const list = docListeners[type] || []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); },
  };
  return { document: document, body: body, node: node, docListeners: docListeners };
}

/**
 * The module plus the lazily-read globals it calls; `calls` records every one of them, in order. The
 * combobox is the STUB the tests inject (`globalThis.CtmModelPicker = { open(opts) { captured = opts } }`)
 * -- the real popover is driven in the browser instead.
 */
function loadMenu(options) {
  const opts = options || {};
  const dom = opts.dom || makeDom();
  const calls = [];
  const groups = opts.groups || [];
  const actions = {
    groupOfId: () => opts.own || null,
    groupCandidates: (id, limit) => {
      calls.push(['candidates', id, limit]);
      return typeof opts.candidates === 'function' ? opts.candidates(id, limit) : (opts.candidates || CANDIDATES);
    },
    groupList: () => { calls.push(['groups']); return groups; },
    isGroupableRow: (row) => calls.push(['groupable', row && row.id]) && !(opts.unGroupable || []).includes(row && row.id),
    createGroupFrom: (src, dst) => { calls.push(['create', src, dst]); return Promise.resolve(opts.createResult === undefined ? 'g9' : opts.createResult); },
    addToGroup: (src, id) => { calls.push(['add', src, id]); return Promise.resolve(opts.addResult === undefined ? true : opts.addResult); },
    removeFromGroup: (src) => { calls.push(['remove', src]); return Promise.resolve(true); },
    _plumbing: { sessionOf: (id) => (opts.sessions || new Map()).get(id) || null },
  };
  const sandbox = {
    document: dom.document, console: console, CTMSessionGroupActions: actions, calls: calls,
    innerWidth: 1280, innerHeight: 720,
    escHtml: (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    addEventListener() {}, removeEventListener() {},
  };
  // The page's own menu teardown, as public/index.html declares it (the picker must reach it).
  sandbox.pageHidden = 0;
  sandbox._hideTabContextMenu = () => {
    sandbox.pageHidden += 1;
    const page = dom.document.getElementById('tab-context-menu');
    if (page && page.parentNode) page.parentNode.removeChild(page);
  };
  // The shared combobox: the stub the tests inject. `open` records its one argument.
  const opened = [];
  const picker = { open: (pickerOpts) => { opened.push(pickerOpts); return { close() {} }; } };
  sandbox.CtmModelPicker = picker;
  sandbox.window = sandbox;
  dom.document.defaultView = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(MENU_SOURCE, sandbox, { filename: 'session-group-menu.js' });
  return { api: sandbox.CTMSessionGroupMenu, dom: dom, sandbox: sandbox, calls: calls, opened: opened, picker: picker };
}

/** A `#session-list` row, mounted the way the page renders one (the anchor scan reads this attribute). */
function mountRow(dom, listId, id) {
  const list = dom.node('div');
  list.setAttribute('id', listId);
  dom.body.appendChild(list);
  const row = dom.node('div');
  row.className = 'session-item';
  row.setAttribute('data-session-id', id);
  list.appendChild(row);
  return row;
}

// --- The items are enabled items -------------------------------------------------------------

test('"Group with…" is ONE enabled item, never a greyed label, and it names its own row', () => {
  const h = loadMenu({});
  const html = h.api.activeItemsHtml('a');
  assert.ok(html.includes('data-sg-open="group"'), 'the item opens the picker');
  assert.ok(html.includes('Group with…'), 'and says so');
  assert.ok(html.includes('data-sg-src="a"'), 'the item names its own row');
  assert.ok(html.includes('data-sg-machine=""'), 'an Active row is local');
  assert.strictEqual(/aria-disabled/.test(html), false, 'never a disabled label');
  assert.strictEqual(/pointer-events\s*:\s*none/.test(html), false, 'and never un-clickable');
  assert.strictEqual(html.includes('Group with ▸'), false, 'the old inert section label is gone');
  assert.strictEqual(html.includes('No groups yet'), false, 'and so is the greyed note');
  // The item is a menuitem with NO inline handler: the ONE delegated click listener runs it.
  assert.match(html, /<div class="ctx-item" role="menuitem" data-sg-open="group"/);
  assert.strictEqual(/data-sg-open="group"[^>]*onclick=/.test(html), false, 'no inline handler on the opener');
});

test('"Add to group…" appears only while a group exists', () => {
  const none = loadMenu({ groups: [] });
  const bare = none.api.activeItemsHtml('a');
  assert.strictEqual(bare.includes('Add to group'), false, 'no groups, no item');
  assert.strictEqual(bare.includes('No groups yet'), false, 'and no greyed note');

  const some = loadMenu({ groups: [{ id: 'g1', name: 'Release train' }] });
  const html = some.api.activeItemsHtml('a');
  assert.ok(html.includes('data-sg-open="join"') && html.includes('Add to group…'), 'the item is drawn');
  assert.strictEqual(html.includes('Release train'), false, 'the group is NOT pre-rendered as a flat item');
});

test('a member row still gets "Remove from group", through the existing writer', () => {
  const h = loadMenu({ own: { id: 'g1', name: 'Release train' } });
  const html = h.api.activeItemsHtml('c');
  assert.ok(/Remove from group/.test(html), 'a member can leave');
  assert.ok(/CTMSessionGroupMenu\.leaveGroup\('c'\)/.test(html), 'through the existing writer');
});

test('a refused row is offered no group items at all', () => {
  const h = loadMenu({ unGroupable: ['lane'] });
  assert.strictEqual(h.api.activeItemsHtml('lane'), '', 'a lane is not a source');
  assert.notStrictEqual(h.api.activeItemsHtml('a'), '', 'and a plain root still is');
});

test('a row with no candidate is not offered "Group with…"', () => {
  const h = loadMenu({ candidates: () => [] });
  assert.strictEqual(h.api.activeItemsHtml('a'), '', 'nothing to group with means no item (and no empty separator)');
});

// --- The item opens CtmModelPicker -----------------------------------------------------------

test('the item opens CtmModelPicker with the group tab active and every candidate', async () => {
  const h = loadMenu({});
  const anchor = mountRow(h.dom, 'session-list', 'a');
  const handle = h.api.openGroupPicker({ kind: 'group', src: 'a', machine: '', anchor: anchor });

  assert.strictEqual(h.opened.length, 1, 'exactly one picker');
  const opts = h.opened[0];
  assert.strictEqual(opts.anchor, anchor, 'anchored on the source row');
  assert.strictEqual(opts.title, 'Group session');
  assert.strictEqual(opts.initialTab, 'group');
  assert.strictEqual(opts.tabs.length, 1, 'no groups, so no join tab');
  assert.strictEqual(opts.tabs[0].id, 'group');
  assert.strictEqual(opts.tabs[0].label, 'Group with');
  assert.deepStrictEqual(plain(opts.tabs[0].actions), [{ id: 'apply', label: 'Group', primary: true }]);

  const loaded = await opts.tabs[0].loadRows();
  assert.strictEqual(loaded.groups.length, 1, 'one section');
  assert.strictEqual(loaded.groups[0].rows.length, 20, '20 candidates -> 20 rows (the 12 cap is lifted)');
  assert.deepStrictEqual(plain(loaded.groups[0].rows[0]), {
    key: 'c00', label: 'Session 0', sublabel: '', badges: [], data: { id: 'c00', machine: '' },
  });
  const walked = h.calls.filter((c) => c[0] === 'candidates');
  assert.strictEqual(walked.length, 1, 'the uncapped walk is the one candidate rule, asked once');
  assert.strictEqual(walked[0][1], 'a');
  assert.strictEqual(walked[0][2], Infinity, 'and asked for Infinity, so nothing is dropped');
  assert.deepStrictEqual(Object.keys(handle), ['close'], 'a real handle comes back');
});

test('"Add to group…" opens on the join tab, whose rows are the page`s groups', async () => {
  const h = loadMenu({ groups: [{ id: 'g1', name: 'Release train' }, { id: 'g2', name: '' }] });
  h.api.openGroupPicker({ kind: 'join', src: 'b', machine: '' });
  const opts = h.opened[0];
  assert.deepStrictEqual(plain(opts.tabs.map((t) => t.id)), ['group', 'join'], 'both tabs, group first');
  assert.strictEqual(opts.initialTab, 'join');
  assert.strictEqual(opts.tabs[1].label, 'Add to group');
  assert.deepStrictEqual(plain(opts.tabs[1].actions), [{ id: 'apply', label: 'Add', primary: true }]);

  const loaded = await opts.tabs[1].loadRows();
  assert.deepStrictEqual(plain(loaded.groups[0].rows.map((r) => [r.key, r.label])), [['g1', 'Release train'], ['g2', 'g2']],
    'a nameless group falls back to its id');
  assert.strictEqual(h.calls.some((c) => c[0] === 'candidates'), false, 'the join rows never consult the session walk');
});

test('the picker anchor is the source ROW (attribute scan), falling back to document.body', () => {
  const h = loadMenu({});
  const active = mountRow(h.dom, 'session-list', 'a');
  mountRow(h.dom, 'recent-session-list', 'r1');

  h.api.openGroupPicker({ kind: 'group', src: 'a' });
  assert.strictEqual(h.opened[0].anchor, active, 'the Active row was found by its data-session-id');
  h.api.openGroupPicker({ kind: 'group', src: 'r1' });
  assert.strictEqual(h.opened[1].anchor, h.dom.document.getElementById('recent-session-list').childNodes[0],
    'the Recent row is found in the second list');
  h.api.openGroupPicker({ kind: 'group', src: 'gone' });
  assert.strictEqual(h.opened[2].anchor, h.dom.body, 'an unrendered row falls back to the body');
  assert.strictEqual(h.api.openGroupPicker({ kind: 'group', src: '   ' }), null, 'no source, no picker');
});

test('a Recent row`s machine travels into the picker', async () => {
  const h = loadMenu({});
  const html = h.api.recentItemsHtml('b', { starred: false, machine: 'box-2', group: null });
  assert.ok(html.includes('data-sg-open="group"') && html.includes('data-sg-machine="box-2"'), 'the item carries it');
  const opener = h.dom.node('div');
  opener.setAttribute('data-sg-open', 'group');
  opener.setAttribute('data-sg-src', 'b');
  opener.setAttribute('data-sg-machine', 'box-2');
  const listener = h.dom.docListeners.click[0];
  listener({ target: opener, preventDefault() {}, stopPropagation() {} });
  const row = (await h.opened[0].tabs[0].loadRows()).groups[0].rows[0];
  await h.opened[0].tabs[0].onApply(row);
  assert.deepStrictEqual(plain(h.calls.filter((c) => c[0] === 'create').pop()),
    ['create', { id: 'b', machine: 'box-2' }, { id: 'c00', machine: '' }]);
});

// --- Applying a row runs the one writer, and everything closes --------------------------------

test('applying a group row calls createGroupFrom exactly once and answers {ok}', async () => {
  const h = loadMenu({});
  const pageMenu = h.dom.node('div');
  pageMenu.setAttribute('id', 'tab-context-menu');
  h.dom.body.appendChild(pageMenu);
  const ownMenu = h.dom.node('div');
  ownMenu.setAttribute('id', 'session-group-context-menu');
  h.dom.body.appendChild(ownMenu);

  h.api.openGroupPicker({ kind: 'group', src: 'a', machine: '' });
  assert.strictEqual(h.sandbox.pageHidden, 1, 'the page menu is closed when the picker opens');
  assert.strictEqual(h.dom.document.getElementById('session-group-context-menu'), null, 'and the module`s own menu too');

  const rows = (await h.opened[0].tabs[0].loadRows()).groups[0].rows;
  const result = await h.opened[0].tabs[0].onApply(rows[2]);
  assert.deepStrictEqual(plain(result), { ok: true }, 'the picker closes on ok');
  assert.deepStrictEqual(plain(h.calls.filter((c) => c[0] === 'create')), [['create', { id: 'a', machine: '' }, { id: 'c02', machine: '' }]],
    'one call, the member ref the gesture sends');
});

test('applying a join row calls addToGroup once, and a refusal answers {ok:false}', async () => {
  const h = loadMenu({ groups: [{ id: 'g1', name: 'Release train' }], addResult: false });
  h.api.openGroupPicker({ kind: 'join', src: 'b', machine: '' });
  const rows = (await h.opened[0].tabs[1].loadRows()).groups[0].rows;
  const result = await h.opened[0].tabs[1].onApply(rows[0]);
  assert.deepStrictEqual(plain(result), { ok: false }, 'a writer that refused keeps the picker open');
  assert.deepStrictEqual(plain(h.calls.filter((c) => c[0] === 'add')), [['add', { id: 'b', machine: '' }, 'g1']]);
  assert.strictEqual(h.calls.some((c) => c[0] === 'create'), false, 'the join path never creates');
});

test('the delegated capture listener opens the picker from the ONE item (no inline handler)', () => {
  const h = loadMenu({});
  const pageMenu = h.dom.node('div');
  pageMenu.className = 'tab-context-menu';
  pageMenu.setAttribute('id', 'tab-context-menu');
  h.dom.body.appendChild(pageMenu);
  pageMenu.innerHTML = h.api.activeItemsHtml('a');
  const opener = pageMenu.querySelector('[data-sg-open="group"]');
  assert.ok(opener, 'the page menu holds the item');
  const handler = h.dom.docListeners.click && h.dom.docListeners.click[0];
  assert.strictEqual(typeof handler, 'function', 'the module listens for the click in the capture phase');
  handler({ target: opener, preventDefault() {}, stopPropagation() {} });
  assert.strictEqual(h.opened.length, 1, 'the item opened the picker');
  assert.strictEqual(h.opened[0].tabs[0].id, 'group');
  handler({ target: h.dom.node('span'), preventDefault() {}, stopPropagation() {} });
  assert.strictEqual(h.opened.length, 1, 'a click on anything else opens nothing');
});

test('the module needs the shared component -- no CtmModelPicker, no bespoke fallback', () => {
  const h = loadMenu({});
  delete h.sandbox.CtmModelPicker;
  assert.strictEqual(h.api.openGroupPicker({ kind: 'group', src: 'a' }), null, 'it reports, never forks a second listbox');
});

// --- the detail pane the component requires ---------------------------------------------------------

test('the detail pane names the row and never throws on a row with no session', () => {
  const h = loadMenu({});
  h.api.openGroupPicker({ kind: 'group', src: 'a' });
  const detail = h.opened[0].tabs[0].detail;
  assert.strictEqual(typeof detail, 'function', 'the component requires it');
  const node = detail({ key: 'c00', label: 'Session 0', data: { id: 'c00', machine: '' } });
  assert.strictEqual(node.className, 'ctm-session-group-detail');
  assert.ok(String(node.textContent).includes('Session 0'), 'the title is in the pane');
  assert.ok(String(node.textContent).includes('local'), 'an empty machine reads as local');
  assert.strictEqual(detail(null).className, 'ctm-session-group-detail', 'a null row is safe');
});

// --- The two CSS invariants and the frozen page ----------------------------------------

test('the context menu is bounded by the viewport and scrolls (the two CSS invariants)', () => {
  const menuBlock = /\.tab-context-menu \{[\s\S]*?\n  \}/.exec(CSS);
  assert.ok(menuBlock, 'the menu block is in app.css');
  assert.ok(/max-height:\s*calc\(100vh - 8px\)/.test(menuBlock[0]), 'never taller than the viewport');
  assert.ok(/overflow-y:\s*auto/.test(menuBlock[0]), 'and scrollable');
  const declarations = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.strictEqual(/\.ctx-picker/.test(declarations), false, 'the first attempt`s bespoke listbox CSS is gone');
});

test('neither opener can push the menu off the top of the viewport', () => {
  const start = INDEX.indexOf('function _showTabContextMenu(');
  const end = INDEX.indexOf('function _tabCtxDismiss(');
  assert.ok(start > 0 && end > start, 'the page opener is where index.html declares it');
  const opener = INDEX.slice(start, end);
  assert.ok(/window\.innerHeight - mh - 4\)/.test(opener), 'the page still clamps to the bottom edge');
  assert.ok(/Math\.max\(4,/.test(opener), 'and never above 4 px');
  assert.ok(/y = Math\.max\(4, Math\.min\(y, vh - height - 4\)\)/.test(MENU_SOURCE), 'the module opener clamps the same way');
});

test('a press INSIDE the module`s own menu never dismisses it (the click must reach the item)', () => {
  const h = loadMenu({ groups: [{ id: 'g1', name: 'Release train' }] });
  assert.strictEqual(h.api.openHeadMenu({ target: null, clientX: 5, clientY: 5, preventDefault() {}, stopPropagation() {} }), null,
    'no head, no menu');
  const menu = h.api.openRecentRowMenu({ clientX: 5, clientY: 5, preventDefault() {}, stopPropagation() {} }, 'b');
  assert.ok(menu, 'the Recent row`s menu is up');
  assert.strictEqual(h.dom.document.getElementById('session-group-context-menu'), menu, 'and is reachable by its id');

  const dismiss = h.dom.docListeners.mousedown[0];
  assert.strictEqual(typeof dismiss, 'function', 'the module listens for mousedown in the capture phase');
  const inside = h.dom.node('div');
  menu.appendChild(inside);
  dismiss({ target: inside });
  assert.strictEqual(h.dom.document.getElementById('session-group-context-menu'), menu, 'a press inside keeps the menu');
  dismiss({ target: h.dom.body });
  assert.strictEqual(h.dom.document.getElementById('session-group-context-menu'), null, 'a press outside removes it');
});
