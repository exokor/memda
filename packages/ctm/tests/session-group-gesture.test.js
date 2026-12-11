'use strict';

// @test-inputs: ../public/js/list-reorder-drag.js ../public/js/session-pin-order-ui.js ../public/js/session-pin-order.js ../public/js/core/session-group-gesture-actions.js ../public/js/core/user-groups.js ../public/js/core/active-session-tree.js ../public/js/core/program-group-render.js

// The `into` slot of the shared pointer primitive (public/js/list-reorder-drag.js) and the group-drag
// adapter that feeds it (public/js/session-pin-order-ui.js). Both run here against a purpose-built DOM
// stub and INJECTED timers, so the 450 ms dwell is driven by mock timers -- no sleeps, no browser.
//
// The reorder behaviour of the primitive (before/after, auto-scroll, the pinned grip) is
// tests/list-reorder-drag.test.js's job and is not repeated here; this file only adds the band split.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const reorder = require('../public/js/list-reorder-drag.js');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const PIN_MODEL_SOURCE = read('public', 'js', 'session-pin-order.js');
const PIN_UI_SOURCE = read('public', 'js', 'session-pin-order-ui.js');
// The gesture's own writers (public/js/core/session-group-gesture-actions.js), loaded so the
// REQUEST PATH each one builds can be asserted against the server's exact route table.
const GESTURE_SOURCE = read('public', 'js', 'core', 'session-group-gesture-actions.js');

const DWELL_MS = 450;

// --- a DOM stub just big enough for the primitive + the group-drag adapter --------------------------
// One compound matcher (tag / .class / #id / [attr] / [attr="value"]); `querySelectorAll` walks the
// tree for it. Deliberately not a general selector engine -- a broader one would stop testing the
// module's own attribute scans.

// A comma list is ORed, exactly as a real selector engine reads it -- the shipped ignore lists
// (`GROUP_DRAG_IGNORE`, `pinnedBlock`'s separators) are comma lists, and a stub that only read the first
// compound would silently never exercise them.
function matches(node, selector) {
  const text = String(selector);
  if (text.indexOf(',') >= 0) return text.split(',').some((part) => matchesOne(node, part.trim()));
  return matchesOne(node, text.trim());
}

function matchesOne(node, compound) {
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
  const listeners = new Map(); // element -> {type: [fn]}
  const timers = new Map();
  let timerSeq = 0;

  function node(tag) {
    const el = {
      tagName: String(tag).toUpperCase(), nodeType: 1, className: '', style: {}, attrs: {}, childNodes: [], parentNode: null,
      ownerDocument: null, listeners: {},
      get children() { return el.childNodes.filter((child) => child.tagName); },
      // The two DOM walks the shipped code really uses -- `closest`/the ignore loop climb by
      // `parentElement`, and a block walk steps by `nextElementSibling`.
      get parentElement() { return el.parentNode && el.parentNode.nodeType === 1 ? el.parentNode : null; },
      get nextElementSibling() { const sibs = el.parentNode ? el.parentNode.children : []; const at = sibs.indexOf(el); return at < 0 ? null : (sibs[at + 1] || null); },
      get isConnected() { for (let n = el; n; n = n.parentNode) if (n === doc.body) return true; return false; },
      setAttribute(name, value) { el.attrs[String(name)] = String(value); if (String(name) === 'class') el.className = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)) ? el.attrs[String(name)] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)); },
      appendChild(child) { el.childNodes.push(child); child.parentNode = el; return child; },
      removeChild(child) { const at = el.childNodes.indexOf(child); if (at >= 0) el.childNodes.splice(at, 1); child.parentNode = null; return child; },
      addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
      removeEventListener(type, fn) { const list = el.listeners[type] || []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); },
      matches(selector) { return matches(el, selector); },
      closest(selector) { let cursor = el; while (cursor) { if (cursor.matches && cursor.matches(selector)) return cursor; cursor = cursor.parentNode; } return null; },
      querySelectorAll(selector) {
        const out = [];
        const walk = (n) => { for (const child of n.childNodes) { if (child.tagName && matches(child, selector)) out.push(child); if (child.childNodes) walk(child); } };
        walk(el);
        return out;
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      contains(candidate) { let cursor = candidate; while (cursor) { if (cursor === el) return true; cursor = cursor.parentNode; } return false; },
      getBoundingClientRect() { return el.rect || { top: 0, bottom: 0, left: 0, width: 100, height: 0 }; },
      focus() {}, scrollIntoView() {},
      fire(type, event) { for (const fn of (el.listeners[type] || []).slice()) fn(event || { type: type, target: el }); },
      setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture() { return true; },
      classList: {
        add(name) { if (!el.classList.contains(name)) el.className = (el.className ? el.className + ' ' : '') + name; },
        remove(name) { el.className = String(el.className).split(/\s+/).filter((c) => c && c !== name).join(' '); },
        contains(name) { return String(el.className).split(/\s+/).includes(name); },
      },
    };
    el.classList.add = el.classList.add.bind(el);
    return el;
  }

  const body = node('body');
  const doc = {
    body: body, documentElement: node('html'), activeElement: body,
    createElement: (tag) => { const el = node(tag); el.ownerDocument = doc; return el; },
    getElementById: (id) => (String(id) === 'session-list' ? list : null),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    addEventListener(type, fn) { (listeners.get(doc) || listeners.set(doc, {}).get(doc) || {})[type] = (listeners.get(doc)[type] || []).concat([fn]); },
    removeEventListener(type, fn) { const map = listeners.get(doc); if (!map) return; map[type] = (map[type] || []).filter((fn2) => fn2 !== fn); },
  };
  const win = {
    innerWidth: 1200, innerHeight: 900,
    addEventListener(type, fn) { (win.listeners[type] = win.listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { win.listeners[type] = (win.listeners[type] || []).filter((fn2) => fn2 !== fn); },
    listeners: {},
    getComputedStyle: () => ({ overflowY: 'visible' }),
    fire(type, event) { for (const fn of (win.listeners[type] || []).slice()) fn(event); },
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn: fn, ms: ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  doc.defaultView = win;
  body.ownerDocument = doc;
  doc.documentElement.ownerDocument = doc;
  const list = node('div');
  list.ownerDocument = doc;
  list.setAttribute('id', 'session-list');
  body.appendChild(list);

  return {
    document: doc, window: win, body: body, list: list, node: node,
    timers: timers,
    pending: () => Array.from(timers.entries()).map(([id, t]) => ({ id: id, ms: t.ms })),
    flush: () => { const all = Array.from(timers.entries()); timers.clear(); for (const [, t] of all) t.fn(); },
  };
}

function pointer(type, x, y, target) {
  const event = {
    type: type, pointerId: 1, clientX: x, clientY: y, button: 0, isPrimary: true, target: target,
    defaultPrevented: false, propagationStopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.propagationStopped = true; },
  };
  return event;
}

// Three stacked rows of 20px with 10px gaps: 0-20, 30-50, 60-80.
const ROWS = [
  { key: 'a', top: 0, bottom: 20 },
  { key: 'b', top: 30, bottom: 50 },
  { key: 'c', top: 60, bottom: 80 },
];
const Y = { aBefore: 2, aInto: 10, aAfter: 18, gap: 25, bBefore: 32, bInto: 40, bAfter: 48, cInto: 70, cAfter: 78 };

// ==================================================================================================
// The band split (pure)
// ==================================================================================================

test('computeSlot splits a row into before / into / after, and tiles the gaps', () => {
  assert.deepStrictEqual(reorder.computeSlot(ROWS, Y.aInto, 'x', { into: true }), { targetKey: 'a', edge: 'into' });
  assert.deepStrictEqual(reorder.computeSlot(ROWS, Y.aBefore, 'x', { into: true }), { targetKey: 'a', edge: 'before' });
  assert.deepStrictEqual(reorder.computeSlot(ROWS, Y.aAfter, 'x', { into: true }), { targetKey: 'b', edge: 'before' });
  assert.deepStrictEqual(reorder.computeSlot(ROWS, Y.bInto, 'x', { into: true }), { targetKey: 'b', edge: 'into' });
  assert.deepStrictEqual(reorder.computeSlot(ROWS, Y.cInto, 'x', { into: true }), { targetKey: 'c', edge: 'into' });
  assert.deepStrictEqual(reorder.computeSlot(ROWS, Y.cAfter, 'x', { into: true }), { targetKey: 'c', edge: 'after' });
  assert.deepStrictEqual(reorder.computeSlot(ROWS, 200, 'x', { into: true }), { targetKey: 'c', edge: 'after' });
  // the source's own row is the one row with no slot at all
  assert.strictEqual(reorder.computeSlot(ROWS, Y.aInto, 'a', { into: true }), null);
  assert.strictEqual(reorder.computeSlot([], 0, 'a', { into: true }), null);
  assert.strictEqual(reorder.computeSlot(ROWS, 0, 'a'), null, 'the legacy call shape is untouched');
});

test('without the option the mid-point rule is byte-for-byte what it always was', () => {
  const midPoint = (items, y, src) => {
    for (const it of items) if ((it.top + it.bottom) / 2 > y) return { targetKey: it.key, edge: 'before' };
    return { targetKey: items[items.length - 1].key, edge: 'after' };
  };
  for (let y = -5; y <= 85; y += 1) {
    const expected = midPoint(ROWS, y, 'x');
    assert.deepStrictEqual(reorder.computeSlot(ROWS, y, 'x'), expected, 'y=' + y);
  }
});

// ==================================================================================================
// The 450 ms dwell (mock timers)
// ==================================================================================================

function dragHarness(options) {
  const opts = options || {};
  const dom = makeDom();
  const intoCalls = [];
  const dropCalls = [];
  const releaseCalls = [];
  let nodes = new Map();

  function mount() {
    dom.list.childNodes.length = 0;
    nodes = new Map();
    for (const row of ROWS) {
      const wrapper = dom.node('div');
      wrapper.className = 'session-group';
      wrapper.setAttribute('data-session-id', row.key);
      wrapper.rect = { top: row.top, bottom: row.bottom, left: 0, width: 100, height: row.bottom - row.top };
      const handle = dom.node('div');
      handle.className = 'session-item';
      handle.setAttribute('data-session-id', row.key);
      handle.setAttribute('data-handle', row.key);
      wrapper.appendChild(handle);
      dom.list.appendChild(wrapper);
      nodes.set(row.key, handle);
    }
  }
  mount();

  const controller = reorder.attach(dom.list, {
    handleSelector: '[data-handle]',
    ignoreSelector: null,
    thresholdPx: 1, // the real 4 px activation is tests/list-reorder-drag.test.js's job; here it is noise
    keyOf: (el) => el.getAttribute('data-handle'),
    getItems: () => ROWS.map((row) => ({ key: row.key, rect: { top: row.top, bottom: row.bottom, left: 0, width: 100 } })),
    sourceNodeOf: (key) => nodes.get(String(key)) || null,
    setTimeout: dom.window.setTimeout,
    clearTimeout: dom.window.clearTimeout,
    intoSlot: Object.assign({
      dwellMs: DWELL_MS,
      acceptsInto: (src, dst) => dst !== 'c', // one row refuses, so the refusal path is real
      onInto: (src, dst) => intoCalls.push([src, dst]),
    }, opts.intoSlot || {}),
    onDrop: (src, dst, edge) => dropCalls.push([src, dst, edge]),
    onRelease: (src, info) => releaseCalls.push([src, info]),
  });

  const handle = () => nodes.get('a');
  return {
    dom: dom, controller: controller, intoCalls: intoCalls, dropCalls: dropCalls, releaseCalls: releaseCalls,
    nodes: () => nodes,
    mount: mount,
    down: (x, y, key) => dom.list.fire('pointerdown', pointer('pointerdown', x, y, key ? nodes.get(key) : handle())),
    move: (x, y) => dom.window.fire('pointermove', pointer('pointermove', x, y, null)),
    up: (x, y) => dom.window.fire('pointerup', pointer('pointerup', x, y, null)),
  };
}

// A release over the SOURCE row names no slot (computeSlot refuses a self-slot), so the
// release point is the only thing that distinguishes "never left my row" from "dropped in the void".
test('a release over its own row reports the release point and names no slot', () => {
  const h = dragHarness();
  h.down(50, Y.aBefore); // press inside row a (0-20)
  h.move(50, 5);         // 3 px down: past the activation threshold, still row a
  h.up(50, 5);

  assert.strictEqual(h.releaseCalls.length, 1, 'one release report per gesture');
  const info = h.releaseCalls[0][1];
  assert.strictEqual(h.releaseCalls[0][0], 'a', 'keyed on the source row');
  assert.strictEqual(info.slot, null, 'the source row has no slot at all (the primitive`s own refusal)');
  assert.strictEqual(info.into, null, 'and no `into` target');
  assert.strictEqual(info.y, 5, 'the release point travels with the report, so a caller can tell it stayed on its row');
  assert.deepStrictEqual(h.intoCalls, [], 'nothing was grouped');
});

test('a drop inside the band before the dwell does nothing at all', () => {
  const h = dragHarness();
  h.down(50, Y.aBefore);
  h.move(50, Y.bInto); // past the activation threshold, sitting in row b's `into` band, dwell still running
  h.up(50, Y.bInto);
  assert.deepStrictEqual(h.intoCalls, [], 'nothing was reported');
  assert.deepStrictEqual(h.dropCalls, [], 'and it is not a reorder either');
  assert.deepStrictEqual(h.dom.pending().map((t) => t.ms), [], 'the dwell was disarmed with the gesture');
});

test('the dwell is 450 ms, and the outline appears only when it expires', () => {
  const h = dragHarness();
  const b = h.nodes().get('b'); // the SOURCE row has no `into` slot at all, so the target must be another row
  h.down(50, Y.aBefore);
  h.move(50, Y.bInto); // activates the drag; the pointer rests in row `b`'s middle band
  assert.deepStrictEqual(h.dom.pending().map((t) => t.ms), [DWELL_MS], 'exactly one dwell, 450 ms');
  assert.strictEqual(b.classList.contains('group-drop-target'), false, 'not armed yet');

  h.dom.flush();
  assert.strictEqual(b.classList.contains('group-drop-target'), true, 'the target row is outlined');
  assert.deepStrictEqual(h.intoCalls, [], 'arming is not the same as dropping');
});

test('at/after the dwell onInto fires exactly once, and the gesture swallows click and dblclick', () => {
  const h = dragHarness();
  h.down(50, Y.aBefore);
  h.move(50, Y.bInto); // row b's middle band
  h.dom.flush();
  h.up(50, Y.bInto);
  assert.deepStrictEqual(h.intoCalls, [['a', 'b']], 'exactly one call, src then target');
  assert.deepStrictEqual(h.dropCalls, [], 'an `into` drop is never also a reorder');

  const click = pointer('click', 50, Y.bInto, h.dom.list);
  h.dom.list.fire('click', click);
  assert.strictEqual(click.defaultPrevented, true, 'the row click dies (never activates the tab)');
  const dbl = pointer('dblclick', 50, Y.bInto, h.dom.list);
  h.dom.list.fire('dblclick', dbl);
  assert.strictEqual(dbl.defaultPrevented, true, 'and so does the dblclick (never opens a rename)');
});

test('moving to another row before the dwell restarts it, so a pass-through never groups', () => {
  const h = dragHarness();
  h.down(50, Y.cBefore, 'c');
  h.move(50, Y.aInto); // row a's band: a dwell for `a` is running
  h.move(50, Y.bInto); // a quick pass into row b: the pending dwell must be replaced, not doubled
  assert.strictEqual(h.dom.pending().length, 1, 'one dwell at a time');
  assert.strictEqual(h.nodes().get('a').classList.contains('group-drop-target'), false, 'the passed-over row never armed');
  h.dom.flush();
  h.up(50, Y.bInto);
  assert.deepStrictEqual(h.intoCalls, [['c', 'b']], 'only the row the pointer settled on');
});

test('a row acceptsInto refuses is never armed, and a drop there does nothing', () => {
  const h = dragHarness();
  h.down(50, Y.cInto);
  h.move(50, Y.cInto + 2);
  h.dom.flush();
  assert.strictEqual(h.nodes().get('c').classList.contains('group-drop-target'), false);
  h.up(50, Y.cInto + 2);
  assert.deepStrictEqual(h.intoCalls, []);
});

// ==================================================================================================
// A regression: a re-render mid-gesture
// ==================================================================================================

test('an armed drag survives a row re-render (the new node carries the outline, the drop still fires)', () => {
  const h = dragHarness();
  h.down(50, Y.aBefore);
  h.move(50, Y.bInto);
  h.dom.flush();
  const oldNode = h.nodes().get('b');
  assert.strictEqual(oldNode.classList.contains('group-drop-target'), true);

  // The list re-renders: same KEYS, brand-new nodes and rects.
  h.mount();
  const newNode = h.nodes().get('b');
  assert.notStrictEqual(newNode, oldNode, 'the node really was replaced');
  h.controller.refresh(); // what afterRender does
  assert.strictEqual(newNode.classList.contains('group-drop-target'), true, 'the outline follows the key');
  assert.strictEqual(oldNode.classList.contains('group-drop-target'), false, 'the dead node is cleaned');

  h.up(50, Y.bInto);
  assert.deepStrictEqual(h.intoCalls, [['a', 'b']], 'the drop still reports the key, not the node');
});

// ==================================================================================================
// Who may be a source, and what may be a target (public/js/session-pin-order-ui.js)
// ==================================================================================================

const GROUP = (fields) => Object.assign({ id: 'g1', name: 'Release train', pinned: false, kind: 'user', position: 0 }, fields || {});
const session = (fields) => ({ id: fields.id, meta: Object.assign({ label: fields.id + ' title' }, fields.meta || {}) });

/**
 * The real session-pin-order-ui.js in a vm sandbox over a DOM stub: only `CTMListReorder` is stubbed
 * (its attach() is exercised above); every group-drag RULE under test is the shipped one -- including
 * the eligibility rule, which is the SHIPPED public/js/core/session-group-gesture-actions.js, loaded
 * here rather than re-typed (a hand copy once silently dropped the `group.kind === 'system'` branch, so
 * a regression in the real source/target rule could not fail anything).
 */
function loadPinUi(sessions, blocks) {
  const dom = makeDom();
  for (const block of blocks) {
    const wrapper = dom.node('div');
    wrapper.className = block.className || 'session-group';
    if (block.groupId) wrapper.setAttribute('data-group-id', block.groupId);
    if (block.sessionId) wrapper.setAttribute('data-session-id', block.sessionId);
    wrapper.rect = { top: block.top, bottom: block.bottom, left: 0, width: 100 };
    (block.rows || []).forEach((row) => {
      const inner = dom.node('div');
      inner.className = row.className || 'session-item';
      if (row.sessionId) inner.setAttribute('data-session-id', row.sessionId);
      inner.setAttribute('data-depth', String(row.depth == null ? 0 : row.depth));
      if (row.groupClose) inner.setAttribute('data-group-close', block.groupId);
      wrapper.appendChild(inner);
    });
    dom.list.appendChild(wrapper);
  }
  const sandbox = {
    document: dom.document, window: null, console: console,
    _ctmState: { sessions: new Map(sessions.map((s) => [s.id, s])) },
    CTMListReorder: { attach: () => ({ active: () => false, cancel: () => {}, refresh: () => {} }) },
    CTMActiveSessionPin: { announce: () => {}, reportError: () => {} },
    renderSessionList: () => {}, savePref: () => ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }),
    addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 900,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PIN_MODEL_SOURCE, sandbox, { filename: 'session-pin-order.js' });
  // The group-drag rules read the actions module's ONE eligibility rule (the page always has it): the
  // shipped module itself, wired to the same page object (nothing here re-implements a rule).
  vm.runInContext(GESTURE_SOURCE, sandbox, { filename: 'session-group-gesture-actions.js' });
  vm.runInContext(PIN_UI_SOURCE, sandbox, { filename: 'session-pin-order-ui.js' });
  return sandbox;
}

// blocks: a plain root, a second plain root, a user group head + one member row, a system head, a row
// stamped into a SYSTEM group, and the four shapes the gesture refuses (a TL lane, a worker row, a live
// one-off, a service child). m1's block carries a real rect (100-120) so the self-release case has a
// row to land inside.
const BLOCKS = [
  { sessionId: 'root1', top: 0, bottom: 20, rows: [{ sessionId: 'root1', depth: 0 }] },
  { sessionId: 'root2', top: 30, bottom: 50, rows: [{ sessionId: 'root2', depth: 0 }] },
  { groupId: 'g1', className: 'session-group program-head group-head', top: 60, bottom: 80, rows: [{ className: 'session-item program-head group-head', groupClose: true }] },
  { sessionId: 'm1', top: 100, bottom: 120, rows: [{ sessionId: 'm1', depth: 1 }] },
  { groupId: 'sys', className: 'session-group program-head group-head', top: 130, bottom: 150, rows: [{ className: 'session-item program-head group-head' }] },
  { sessionId: 'sysrow', top: 160, bottom: 180, rows: [{ sessionId: 'sysrow', depth: 1 }] },
  { sessionId: 'lane1', top: 190, bottom: 210, rows: [{ sessionId: 'lane1', depth: 1 }] },
  { sessionId: 'worker1', top: 220, bottom: 240, rows: [{ sessionId: 'worker1', depth: 1 }] },
  { sessionId: 'oneoff1', top: 250, bottom: 270, rows: [{ sessionId: 'oneoff1', depth: 0 }] },
  { sessionId: 'svc1', top: 280, bottom: 300, rows: [{ sessionId: 'svc1', depth: 1 }] },
  { sessionId: 'em1', top: 310, bottom: 330, rows: [{ sessionId: 'em1', depth: 0 }] },
];

function pinUiHarness() {
  const sessions = [
    session({ id: 'root1' }),
    session({ id: 'root2' }),
    session({ id: 'm1', meta: { group: GROUP({ position: 1 }) } }),
    session({ id: 'sysrow', meta: { group: GROUP({ id: 'sys', kind: 'system' }) } }),
    session({ id: 'lane1', meta: { program: { id: 'p1', role: 'tl' } } }),
    session({ id: 'worker1', meta: { agentRole: 'worker' } }),
    session({ id: 'oneoff1', meta: { oneoff: { state: 'working' } } }),
    session({ id: 'svc1', meta: { parentService: { kind: 'merge_queue', key: 'k' }, group: GROUP({ id: 'sys', kind: 'system' }) } }),
    session({ id: 'em1', meta: { program: { id: 'p1', role: 'em' } } }),
  ];
  const sandbox = loadPinUi(sessions, BLOCKS);
  // The gesture adapter calls `CTMSessionGroupActions.removeFromGroup` (the shipped writer); record the
  // calls instead of letting it POST, so "was this release a decision?" is observable.
  const removed = [];
  sandbox.CTMSessionGroupActions.removeFromGroup = (row) => { removed.push(row); return Promise.resolve(true); };
  return { drag: sandbox.CTMActivePinOrder.groupDrag, sandbox: sandbox, removed: removed };
}

test('only a groupable ROOT (or a member leaving its group) may start a group drag', () => {
  const { drag } = pinUiHarness();
  assert.strictEqual(drag.canStart('root1'), true, 'a plain root is a source');
  assert.strictEqual(drag.canStart('m1'), true, 'a member can be dragged out of its group');
  assert.strictEqual(drag.canStart('lane1'), false, 'a TL lane is never a source');
  assert.strictEqual(drag.canStart('worker1'), false, 'a worker/sub-agent row is never a source');
  assert.strictEqual(drag.canStart('oneoff1'), false, 'a live one-off is never a source');
  assert.strictEqual(drag.canStart('svc1'), false, 'a service child is never a source');
  assert.strictEqual(drag.canStart('group:g1'), false, 'a group head is a target, not a source');
  assert.strictEqual(drag.canStart('nope'), false, 'an unknown key is never a source');
});

// The rule exercised here is the SHIPPED one (session-group-gesture-actions.js). The
// copy this file used to inject dropped the `group.kind === 'system'` branch, so this test is the one
// that fails when that branch regresses -- there is no other reader of the real rule in tests/.
test('a row stamped into a SYSTEM group is refused as a source and as a target (shipped rule)', () => {
  const { drag, sandbox } = pinUiHarness();
  assert.strictEqual(typeof sandbox.CTMSessionGroupActions.isGroupableRow, 'function',
    'the sandbox holds the shipped actions module, not a copy of one rule');
  assert.strictEqual(sandbox.CTMSessionGroupActions.isGroupableRow({ session: session({ id: 'root1' }) }), true,
    'a plain row is groupable');
  assert.strictEqual(drag.canStart('sysrow'), false, 'a system-group member is never a drag source');
  assert.strictEqual(drag.acceptsInto('root1', 'sysrow'), false, 'and never an `into` target');
});

test('a lane, a one-off, a worker row and a system head are never `into` targets', () => {
  const { drag } = pinUiHarness();
  assert.strictEqual(drag.acceptsInto('root1', 'root2'), true, 'root onto root creates a group');
  assert.strictEqual(drag.acceptsInto('root1', 'group:g1'), true, 'onto a group head joins it');
  assert.strictEqual(drag.acceptsInto('root1', 'm1'), true, 'onto any row of a group joins it');
  assert.strictEqual(drag.acceptsInto('m1', 'group:g1'), false, 'a member is already in that group: no-op');
  assert.strictEqual(drag.acceptsInto('m1', 'm1'), false, 'and never its own row');
  for (const key of ['lane1', 'worker1', 'oneoff1', 'svc1']) {
    assert.strictEqual(drag.acceptsInto('root1', key), false, key + ' is not a target');
    assert.strictEqual(drag.acceptsInto(key, 'root1'), false, key + ' is not a source');
  }
  assert.strictEqual(drag.acceptsInto('root1', 'sys'), false, 'a system head is not a target');
  assert.strictEqual(drag.info('group:sys'), null, 'a system head is not even an item in the list');
});

// A member pressed and released over its OWN row never made a decision. The
// primitive reports no slot for the source row (`computeSlot`'s own refusal), so without the release
// point the adapter could not tell that apart from a drop in the empty space below the list -- and
// removed the member from its group with a toast and no Undo.
test('a member released over its OWN row is a no-op; a release off the group still removes it', () => {
  const { drag, removed } = pinUiHarness();
  // m1's block is 100-120 in the fixture: y=110 never left the row (the pointer moved ~10 px).
  drag.onRelease('m1', { into: null, dropped: false, slot: null, y: 110 });
  assert.deepStrictEqual(removed.map((row) => row.id), [], 'a release still over the dragged member`s own row is not a decision');
  drag.onRelease('m1', { into: null, dropped: false, slot: null, y: 112 });
  assert.deepStrictEqual(removed.map((row) => row.id), [], 'and the boundary is the row`s own rect, not a pixel of slack');
  // Below the last row: genuinely outside the group, so the removal stands.
  drag.onRelease('m1', { into: null, dropped: false, slot: null, y: 400 });
  assert.deepStrictEqual(removed.map((row) => row.id), ['m1'], 'a release off the group still removes the member');
});

test('a member released over ANOTHER row of its own group is still a no-op', () => {
  const { drag, removed } = pinUiHarness();
  // A member dropped on a sibling member / the head names that row's key: the group id matches, no-op.
  drag.onRelease('m1', { into: null, dropped: false, slot: { targetKey: 'group:g1', edge: 'before' }, y: 60 });
  assert.deepStrictEqual(removed.map((row) => row.id), [], 'inside the group, whatever row it names');
  drag.onRelease('m1', { into: null, dropped: false, slot: { targetKey: 'root1', edge: 'before' }, y: 0 });
  assert.deepStrictEqual(removed.map((row) => row.id), ['m1'], 'and another root is outside it');
});


test('a program EM row drags the whole program, keyed on the EM session', () => {
  const { drag } = pinUiHarness();
  assert.strictEqual(drag.canStart('em1'), true, 'the EM row is the program`s one handle');
  assert.strictEqual(drag.acceptsInto('em1', 'root2'), true, 'an EM onto a root creates the group');
  assert.strictEqual(drag.acceptsInto('root2', 'em1'), true, 'and a root onto an EM does too');
  assert.strictEqual(drag.acceptsInto('em1', 'lane1'), false, 'the lane underneath is never the target');
  // The payload is the EM session -- the SERVER expands it to the program`s membership, so the
  // client never enumerates lanes (and never sends a program id the API does not take).
  const info = drag.info('em1');
  assert.strictEqual(info.kind, 'session');
  assert.strictEqual(info.id, 'em1', 'the request names the EM session, never a program id');
  assert.strictEqual(info.groupId, '', 'a loose program is in no group');
  assert.strictEqual(info.depth, 0, 'a root, so a drag may start on it');
});

test('the hit-test items are the keyed rows and the USER group heads -- a system head is not one', () => {
  const { drag } = pinUiHarness();
  // Every keyed block is an item (the rect tiling stays continuous), but refusals are the acceptance
  // rule's job -- see the two tests above. What must never appear is the system head: it has no key.
  assert.strictEqual(drag.items().map((item) => item.key).join(','),
    'root1,root2,group:g1,m1,sysrow,lane1,worker1,oneoff1,svc1,em1');
  assert.strictEqual(drag.items().some((item) => String(item.key).indexOf('group:sys') === 0), false);
  assert.strictEqual(drag.keyOfBlock(null), null);
});

// ==================================================================================================
// Regression: the group writers' REQUEST PATHS
// ==================================================================================================
// public/js/core/session-group-gesture-actions.js is the ONE writer of every group gesture (the drag
// adapter and the desktop menu both call it). lib/api/session-groups.js#routes() matches the pathname
// EXACTLY, and the COLLECTION route carries no trailing slash, so a `POST /api/session-groups/` is a
// 404: drag-to-create (the gesture's opening move) and the "Group with ..." menu both die silently. This is
// the regression that let that ship -- the paths are asserted against the route table, not re-derived.

/**
 * The gesture module in a vm sandbox over the smallest page that satisfies its borrowed plumbing
 * (`_plumbing` + the `_on` entries), recording every request it makes. Only the WIRE PATH and the
 * `active_pin_order` write are under test here; the drag rules themselves are the tests above.
 *
 * `pinOrder` seeds the order the pin controller would hold, `reply` overrides the server answer (the pin
 * transfer's own `pinTransferredFrom` lives there), and `pref()` reports what the module persisted.
 */
function loadGestureActions(options) {
  const opts = options || {};
  const requests = [];
  const toasts = [];
  const prefs = [];
  let order = (opts.pinOrder || []).slice();
  const sessions = new Map((opts.sessions || []).map((s) => [s.id, s]));
  const sandbox = {
    console: console,
    document: { addEventListener: () => {}, removeEventListener: () => {} },
    CTMActivePinOrder: {
      order: () => order.slice(),
      hydrate: (next) => { order = (Array.isArray(next) ? next : []).slice(); },
    },
    renderSessionList: () => {},
    setTimeout: (fn) => { void fn; return 0; },
    clearTimeout: () => {},
    toast: (message, toastOpts) => { toasts.push([message, toastOpts]); },
    savePref: (key, value) => { prefs.push([key, value]); return Promise.resolve({ ok: true, status: 200 }); },
  };
  // The page's own two pin sources, injected exactly as the page has them. `sessionLifecycleView`
  // is a page global (`_pageFn` finds it, public/index.html:27134), and `pinnedSessionIds` is the global
  // LEXICAL `ui_pinned_sessions` binding (public/index.html:31436) — a bare identifier, so a test
  // provides it as a sandbox property. Neither present is the honest "nothing is pinned" page.
  if (typeof opts.sessionLifecycleView === 'function') sandbox.sessionLifecycleView = opts.sessionLifecycleView;
  if (Array.isArray(opts.starred)) sandbox.pinnedSessionIds = opts.starred;
  sandbox.CTMSessionGroupActions = {
    _plumbing: {
      str: (value) => (value == null ? '' : String(value)),
      pageFn: (name) => (typeof sandbox[name] === 'function' ? sandbox[name] : null),
      pageState: () => ({ sessions: sessions }),
      sessionOf: (id) => sessions.get(id) || null,
      titleOf: (id) => id + ' title',
      render: () => {},
      toast: (message, toastOpts) => { toasts.push([message, toastOpts]); },
      warn: () => {},
      request: (method, path, body) => {
        requests.push({ method: method, path: path, body: body });
        if (typeof opts.reply === 'function') return Promise.resolve(opts.reply(method, path, body));
        return Promise.resolve({ ok: true, status: 201, body: { group: { id: 'grp_new', name: body && body.name } } });
      },
    },
    startGroupNameEdit: () => true,
    groupModel: () => null,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // The pin-order arithmetic is the model's own (public/js/session-pin-order.js#transferToGroup /
  // #restoreFromGroup), so the page object the gesture module resolves LAZILY has to be here -- exactly
  // as public/index.html loads it (:2557) before the gesture module (:2742).
  vm.runInContext(PIN_MODEL_SOURCE, sandbox, { filename: 'session-pin-order.js' });
  vm.runInContext(GESTURE_SOURCE, sandbox, { filename: 'session-group-gesture-actions.js' });
  return { window: sandbox, requests: requests, toasts: toasts, prefs: prefs, pinOrder: () => jsonableOrder(sandbox.CTMActivePinOrder.order()) };
}

const gestureFlush = () => new Promise((resolve) => setImmediate(resolve));
// The order crosses a vm realm, so every comparison is on primitives.
const jsonableOrder = (value) => JSON.parse(JSON.stringify(value));

test('regression: createGroupFrom POSTs the collection route with NO trailing slash', async () => {
  const page = loadGestureActions();
  const groupId = await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.equal(groupId, 'grp_new', 'the created group id comes back from the server');
  assert.equal(page.requests.length, 1, 'exactly one create write');
  assert.equal(page.requests[0].method, 'POST');
  assert.equal(page.requests[0].path, '/api/session-groups',
    'the collection route is the exact pathname lib/api/session-groups.js#routes() matches -- a trailing slash is a 404');
});

test('regression: the suffixed group routes keep their leading-slash form', async () => {
  const page = loadGestureActions();
  await page.window.addToGroup({ id: 'C' }, 'grp_1');
  await page.window.removeFromGroup({ id: 'C' });
  assert.deepStrictEqual(page.requests.map((r) => r.path),
    ['/api/session-groups/grp_1/members', '/api/session-groups/leave'],
    'add-to-group names the member route; remove-from-group posts the leave route');
});

// ==================================================================================================
// The pin a transfer moves onto a GROUP, and the slot it keeps
// ==================================================================================================

// The arithmetic itself lives in the model (public/js/session-pin-order.js) as two PURE functions, so it
// is tested directly here rather than only through a gesture: the desktop gesture module
// (public/js/core/session-group-gesture-actions.js) is now read/save plumbing only.
const PIN_MODEL = (() => {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(PIN_MODEL_SOURCE, sandbox, { filename: 'session-pin-order.js' });
  return sandbox.CTMActivePinOrderModel;
})();

test('transferToGroup writes `group:<id>` at the transferred member`s own index', () => {
  // The result is built inside the model's vm realm, so it is compared through jsonableOrder (the same
  // primitive-only comparison the gesture tests above use), never by array identity.
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.transferToGroup(['x', 'A', 'z'], 'group:g1', ['A'])),
    ['x', 'group:g1', 'z'], 'the head takes the slot the member held, not the end of the order');
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.transferToGroup(['A', 'm2', 'x'], 'group:g1', ['m2', 'A'])),
    ['group:g1', 'x'], 'the FIRST member in the order names the index, and both members lose their slots');
});

test('transferToGroup keeps ONE entry per group and de-duplicates its member list', () => {
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.transferToGroup(['x', 'group:g1', 'B'], 'group:g1', ['B'])),
    ['x', 'group:g1'], 'a group already in the order keeps ITS place instead of gaining a second key');
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.transferToGroup(['x', 'A', 'z'], 'group:g1', ['A', 'A', 5, '  '])),
    ['x', 'group:g1', 'z'], 'a repeated id is one entry and a non-id is not an entry at all');
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.transferToGroup(['x', 'A', 'z'], 'group:g1', [' A '])),
    ['x', 'group:g1', 'z'], 'a member id is trimmed before it is matched against the order');
});

test('transferToGroup answers null when there is nothing to transfer', () => {
  assert.strictEqual(PIN_MODEL.transferToGroup(['x', 'y'], 'group:g1', ['A']), null,
    'no member of the group is in the order: the caller falls back to the undo direction');
  assert.strictEqual(PIN_MODEL.transferToGroup(['x', 'A'], '', ['A']), null, 'no group key');
  assert.strictEqual(PIN_MODEL.transferToGroup(['x', 'A'], 'group:g1', []), null, 'no members');
  assert.strictEqual(PIN_MODEL.transferToGroup(null, 'group:g1', ['A']), null, 'no order at all');
});

test('restoreFromGroup puts the members back where the group entry stood', () => {
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.restoreFromGroup(['x', 'group:g1', 'z'], 'group:g1', ['A'])),
    ['x', 'A', 'z'], 'the member takes back the index the group took, not the end');
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.restoreFromGroup(['x', 'group:g1', 'z'], 'group:g1', ['A', 'B'])),
    ['x', 'A', 'B', 'z'], 'every transferred member lands at that index, in the given order');
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.restoreFromGroup(['group:g1', 'A'], 'group:g1', ['A'])), ['A'],
    'a copy of the member already in the order is not kept twice');
});

test('restoreFromGroup answers null when there is nothing to write', () => {
  assert.strictEqual(PIN_MODEL.restoreFromGroup(['x', 'A', 'z'], 'group:g1', ['A']), null,
    'no group entry and the member already holds its own slot: the idempotent no-op');
  assert.deepStrictEqual(jsonableOrder(PIN_MODEL.restoreFromGroup(['x', 'z'], 'group:g1', ['A'])), ['x', 'z', 'A'],
    'no group entry but the member is missing: it is appended');
  assert.strictEqual(PIN_MODEL.restoreFromGroup(['x', 'group:g1'], '', ['A']), null, 'no group key');
  assert.strictEqual(PIN_MODEL.restoreFromGroup(['x', 'group:g1'], 'group:g1', []), null, 'no members');
});

// `active_pin_order` has NO server writer: grep lib/ server/ finds none, and the transfer
// (lib/api/session-groups.js#transferMemberPins) writes `ui_pinned_sessions` only. So the group's
// `group:<id>` entry has to come from the client, and it has to land at the index the transferred member
// held -- public/js/session-pin-order.js#compare ranks a key it does not know `-1`, so a group with no
// entry at all renders LAST in Pinned until the owner drags it into place by hand.

const TRANSFER_REPLY = (groupId, ids) => () => ({
  ok: true, status: 201,
  body: { group: { id: groupId, name: 'Deploy pipeline' }, pinTransferredFrom: ids.map((ctmSessionId) => ({ machine: '', ctmSessionId })), movedFrom: [] },
});

test('a transferred pin moves to `group:<id>` at the member`s own index (create)', async () => {
  const page = loadGestureActions({ pinOrder: ['x', 'A', 'z'], reply: TRANSFER_REPLY('grp_new', ['A']) });

  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });

  assert.deepStrictEqual(page.pinOrder(), ['x', 'group:grp_new', 'z'],
    'the head takes the slot the member held -- not the end of the Pinned section');
  // The create ALSO stores the new group OPEN -- `group_expanded` is the
  // one deliberate exception to the collapsed default, written through the same savePref path the chip's
  // toggle uses, and it lands BEFORE the pin order (createGroupFrom's own statement order).
  assert.deepStrictEqual(page.prefs.map(jsonableOrder),
    [['group_expanded', { grp_new: true }], ['active_pin_order', ['x', 'group:grp_new', 'z']]],
    'the create opens the new group and the pin order is persisted');
});

// "groups stay collapsed by default" -- the ONE exception is the group the
// user just made on this client, which opens so its two members are visible under the head being renamed.
// This is the create half of the before/after proof; `addToGroup` (the join below) must NOT write it, so a
// group that arrived collapsed from another client stays collapsed when a session is dropped onto it.
test('the create gesture stores the new group OPEN; joining an existing group does not', async () => {
  const create = loadGestureActions({ pinOrder: ['x', 'A'], reply: TRANSFER_REPLY('grp_made', ['A']) });
  await create.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  const openPrefs = create.prefs.filter(([key]) => key === 'group_expanded').map(jsonableOrder);
  assert.deepStrictEqual(openPrefs, [['group_expanded', { grp_made: true }]],
    'the just-created group is remembered OPEN, the only deviation from the collapsed default');

  const join = loadGestureActions({ pinOrder: ['x', 'B', 'y'], reply: TRANSFER_REPLY('grp_1', ['B']) });
  await join.window.addToGroup({ id: 'B' }, 'grp_1');
  assert.deepStrictEqual(join.prefs.filter(([key]) => key === 'group_expanded'), [],
    'a join leaves the disclosure state alone: an existing collapsed group stays collapsed');
});

test('a transferred pin moves to `group:<id>` at the member`s own index (join)', async () => {
  const page = loadGestureActions({ pinOrder: ['x', 'B', 'y'], reply: TRANSFER_REPLY('grp_1', ['B']) });

  await page.window.addToGroup({ id: 'B' }, 'grp_1');

  assert.deepStrictEqual(page.pinOrder(), ['x', 'group:grp_1', 'y'],
    'joining a group does not move the group to the end of Pinned');
});

test('a group whose own entry is already in the order never gets a second one', async () => {
  // The pinned group already sits at index 1 and the member joins it: the group keeps ITS place and the
  // member's duplicate entry goes, so one group is still one root.
  const page = loadGestureActions({ pinOrder: ['x', 'group:grp_1', 'B'], reply: TRANSFER_REPLY('grp_1', ['B']) });

  await page.window.addToGroup({ id: 'B' }, 'grp_1');

  assert.deepStrictEqual(page.pinOrder(), ['x', 'group:grp_1'],
    'no duplicate `group:<id>` key, and no leftover member entry');
});

test('Undo puts the member back in the slot the group took', async () => {
  const page = loadGestureActions({ pinOrder: ['x', 'A', 'z'], reply: TRANSFER_REPLY('grp_new', ['A']) });

  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(page.pinOrder(), ['x', 'group:grp_new', 'z'], 'the create moved the pin');

  const undo = page.toasts.map(([, opts]) => opts).find((opts) => opts && opts.key === 'session-group-undo');
  assert.ok(undo, 'the keyed Undo toast is the inverse write');
  undo.onClick();
  await gestureFlush();

  assert.deepStrictEqual(page.pinOrder(), ['x', 'A', 'z'],
    'the member is back at the index the group took, not appended');
});

// ==================================================================================================
// The spring-loaded "Show N more" disclosure.
//
// The ADAPTER (public/js/session-pin-order-ui.js) is driven through the REAL pointer primitive
// (public/js/list-reorder-drag.js) over a DOM stub, with the page's own `setActiveListExpanded`
// stubbed and the group WRITERS recorded -- so "an arm expanded the list exactly once" and "a release
// wrote nothing" are both observed on the shipped path, not on a re-typed rule.
// ==================================================================================================

// The collapsed disclosure's rect: a non-empty box, drawn LAST (after the visible rows, as the page
// renders it). Its middle band is y = 90 + 20/2 = 100.
const MORE_RECT = { top: 90, bottom: 110, left: 0, width: 200 };
const MORE_MID = MORE_RECT.top + (MORE_RECT.bottom - MORE_RECT.top) / 2;
const MORE_TOP_BAND = MORE_RECT.top + 2; // inside the top 25% -> computeSlot answers `before`
// The options object crosses a vm realm, so every comparison is on primitives (the same rule the
// gesture tests above use with `jsonableOrder`).
const jsonable = (value) => JSON.parse(JSON.stringify(value));

// Three blocks -- two plain roots and one group MEMBER (its session carries the group stamp) -- plus the
// collapsed disclosure and a pinned grip (so the PIN controller has a real item to answer with). The
// member sits BETWEEN the two roots (m1 at 30-50), never immediately above the disclosure: the block
// directly above it is the one row `computeSlot` answers `null` for (`before` the item right after the
// source is a no-op slot), so an adjacent member could not exercise the release guard below.
const SPRING_BLOCKS = [
  { sessionId: 'root1', top: 0, bottom: 20, rows: [{ sessionId: 'root1', depth: 0 }] },
  { sessionId: 'm1', top: 30, bottom: 50, rows: [{ sessionId: 'm1', depth: 1 }] },
  { sessionId: 'root2', top: 60, bottom: 80, rows: [{ sessionId: 'root2', depth: 0 }] },
];

function springHarness(options) {
  const opts = options || {};
  const dom = makeDom();
  for (const block of SPRING_BLOCKS) {
    const wrapper = dom.node('div');
    wrapper.className = 'session-group';
    wrapper.setAttribute('data-session-id', block.sessionId);
    wrapper.rect = { top: block.top, bottom: block.bottom, left: 0, width: 100 };
    const inner = dom.node('div');
    inner.className = 'session-item';
    inner.setAttribute('data-session-id', block.sessionId);
    inner.setAttribute('data-depth', String(block.rows[0].depth));
    wrapper.appendChild(inner);
    dom.list.appendChild(wrapper);
  }
  const more = dom.node('button');
  more.className = 'active-list-more';
  more.setAttribute('aria-expanded', opts.expanded === 'true' ? 'true' : 'false');
  more.rect = Object.assign({}, MORE_RECT);
  dom.list.appendChild(more);
  const grip = dom.node('button');
  grip.className = 'pin-order-grip';
  grip.setAttribute('data-pin-order', 'root1');
  dom.list.querySelector('.session-group[data-session-id="root1"]').appendChild(grip);

  const expanded = [];
  const writes = { createGroupFrom: [], addToGroup: [], removeFromGroup: [] };
  const sessions = [
    session({ id: 'root1' }),
    session({ id: 'root2' }),
    session({ id: 'm1', meta: { group: GROUP({ position: 1 }) } }),
  ];
  const attached = [];
  const realAttach = reorder.attach;
  const reorderApi = {
    computeSlot: reorder.computeSlot, applyMove: reorder.applyMove,
    attach: (list, o) => { attached.push(o); return realAttach(list, o); }, // record, then really attach
  };
  const sandbox = {
    document: dom.document, window: null, console: console,
    _ctmState: { sessions: new Map(sessions.map((s) => [s.id, s])) },
    CTMListReorder: reorderApi,
    CTMActiveSessionPin: { announce: () => {}, reportError: () => {} },
    renderSessionList: () => {}, savePref: () => ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }),
    setActiveListExpanded: (...args) => { expanded.push(args); return true; },
    addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 900,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PIN_MODEL_SOURCE, sandbox, { filename: 'session-pin-order.js' });
  vm.runInContext(GESTURE_SOURCE, sandbox, { filename: 'session-group-gesture-actions.js' });
  vm.runInContext(PIN_UI_SOURCE, sandbox, { filename: 'session-pin-order-ui.js' });
  // Record the writers instead of letting them POST -- both the module's own entry points and the
  // `CTMSessionGroupActions` object the adapter reaches through `groupActions()`.
  for (const name of ['createGroupFrom', 'addToGroup', 'removeFromGroup']) {
    const record = (row, arg) => { writes[name].push([row, arg]); return Promise.resolve(true); };
    sandbox[name] = record;
    sandbox.CTMSessionGroupActions[name] = record;
  }
  return {
    dom: dom, sandbox: sandbox, attached: attached, expanded: expanded, writes: writes, more: more,
    drag: sandbox.CTMActivePinOrder.groupDrag,
    down: (y, id) => dom.list.fire('pointerdown', pointer('pointerdown', 50, y, dom.list.querySelector(`.session-item[data-session-id="${id}"]`))),
    move: (y) => dom.window.fire('pointermove', pointer('pointermove', 50, y, null)),
    up: (y) => dom.window.fire('pointerup', pointer('pointerup', 50, y, null)),
  };
}

test('the pin-reorder controller never holds `more`; groupItems drops it when expanded or absent', () => {
  const h = springHarness();
  // ensureReorder() runs before ensureGroupDrag() at module load, so attached[0] is the PIN controller
  // and attached[1] the GROUP one.
  const pinItems = h.attached[0].getItems();
  const groupItems = h.attached[1].getItems();
  assert.strictEqual(pinItems.map((it) => it.key).join(','), 'root1',
    'the pin reorder is keyed on the visible grips alone');
  assert.strictEqual(pinItems.some((it) => it.key === 'more'), false, '`more` is never a pin-reorder item');
  assert.strictEqual(groupItems.map((it) => it.key).join(','), 'root1,m1,root2,more',
    'the group drag`s items end with the collapsed disclosure, in DOM order');
  assert.strictEqual(h.drag.info('more').kind, 'more', 'dragKeyInfo("more") is the disclosure while it is collapsed');

  // aria-expanded="true" (the list is open: the button reads "Show fewer") is NOT a target.
  h.more.setAttribute('aria-expanded', 'true');
  assert.strictEqual(h.attached[1].getItems().some((it) => it.key === 'more'), false, 'an expanded disclosure is not an item');
  assert.strictEqual(h.drag.info('more'), null, 'and dragKeyInfo("more") answers null');
  assert.strictEqual(h.drag.acceptsInto('root1', 'more'), false, 'an expanded list is not an `into` target');

  // The button absent: no item, no key, no target.
  h.more.setAttribute('aria-expanded', 'false');
  h.dom.list.removeChild(h.more);
  assert.strictEqual(h.attached[1].getItems().some((it) => it.key === 'more'), false, 'no button, no item');
  assert.strictEqual(h.drag.info('more'), null, 'and no key info either');
  assert.strictEqual(h.drag.acceptsInto('root1', 'more'), false, 'and nothing to accept into');
});

test('dwelling on the collapsed "Show N more" expands the list once; releasing on it writes nothing', () => {
  const h = springHarness();
  h.down(10, 'root1'); // press a plain root row
  h.move(MORE_MID);    // cross the activation threshold into the disclosure`s middle band
  assert.deepStrictEqual(h.dom.pending().map((t) => t.ms), [DWELL_MS], 'exactly one 450 ms dwell');
  assert.deepStrictEqual(h.expanded, [], 'nothing happens before the dwell expires');

  h.dom.flush();
  assert.deepStrictEqual(jsonable(h.expanded), [[true, { persist: false }]],
    'setActiveListExpanded(true, {persist:false}) exactly once');
  assert.deepStrictEqual(h.dom.pending(), [], 'and the dwell is spent -- arming does not restart it');

  h.up(MORE_MID); // release on the disclosure
  assert.deepStrictEqual(h.writes.createGroupFrom, [], 'a release on "Show N more" creates no group');
  assert.deepStrictEqual(h.writes.addToGroup, [], 'no join either');
  assert.deepStrictEqual(h.writes.removeFromGroup, [], 'and no removal');
  assert.deepStrictEqual(jsonable(h.expanded), [[true, { persist: false }]], 'and still exactly one expansion');
});

test('a GROUP MEMBER as the source expands on the disclosure and is never removed from its group', () => {
  const h = springHarness();
  h.down(40, 'm1'); // press the member`s own row (its block is 30-50)
  h.move(MORE_MID);
  h.dom.flush();
  assert.deepStrictEqual(jsonable(h.expanded), [[true, { persist: false }]], 'the member arms the disclosure too');
  h.up(MORE_MID);
  assert.deepStrictEqual(h.writes.createGroupFrom, [], 'no create');
  assert.deepStrictEqual(h.writes.addToGroup, [], 'no join');
  assert.deepStrictEqual(h.writes.removeFromGroup, [],
    'a member released on "Show N more" is NOT removed from its group (a release on the disclosure is never a decision)');
});

test('a member released on the disclosure before the dwell expires is not removed either', () => {
  const h = springHarness();
  h.down(40, 'm1'); // the member`s row (30-50); the block right below it is root2, not the disclosure
  // The WHOLE row is the `into` band now (this controller carries no onDrop), so the disclosure`s
  // top edge is a candidate too -- what matters is that a release BEFORE the dwell writes nothing.
  h.move(MORE_TOP_BAND); // y=92
  assert.deepStrictEqual(h.dom.pending().map((t) => t.ms), [DWELL_MS], 'the row under the pointer is the candidate');
  h.up(MORE_TOP_BAND); // released while the dwell is still running
  assert.deepStrictEqual(h.writes.removeFromGroup, [],
    'a release that names the "Show N more" disclosure is a no-op, armed or not');
  assert.deepStrictEqual(h.writes.createGroupFrom, [], 'and it wrote nothing else');
  assert.deepStrictEqual(h.writes.addToGroup, []);
});

// ==================================================================================================
// Dragging a session onto another session: the group
// adapter (public/js/session-pin-order-ui.js#ensureGroupDrag) passes no onDrop, so the primitive makes
// the WHOLE row the `into` band. Before this, only the middle 50% of a 36 px row armed -- an 18 px
// target -- and a natural drop into the top/bottom quarter named `before`/`after`, which this adapter
// never reads (it has no onDrop), so the release did nothing at all.
// ==================================================================================================

test('the real group adapter arms on the TOP and BOTTOM quarter of a row, not just the middle', () => {
  // root2`s block is 60..80, so 62 is its top 10% and 78 its bottom 10% (the middle is 65..75).
  for (const y of [Y.aBefore + 60, Y.aAfter + 60]) {
    const h = springHarness();
    h.down(10, 'root1'); // press root1`s row (0..20)
    h.move(y);
    assert.deepStrictEqual(h.dom.pending().map((t) => t.ms), [DWELL_MS],
      `y=${y}: the whole row starts the dwell (the middle-band-only rule started none)`);
    h.dom.flush();
    h.up(y);
    assert.deepStrictEqual(jsonable(h.writes.createGroupFrom), [[{ id: 'root1' }, { id: 'root2' }]],
      `y=${y}: the release creates the group, whichever quarter of root2 it landed in`);
  }
});

// ==================================================================================================
// The join CARRIES the pin the owner expressed — in the request bodies and in the page's pin order.
//
// The incident: the group was made from two sessions on OTHER machines, so the server-side
// `transferMemberPins` had no local member to move and the group stayed unpinned. The client is the one
// that already renders those rows as pinned, so the client is the one that has to say so.
// ==================================================================================================

/** The page's `sessionLifecycleView` predicate, as public/index.html:26615 defines it. */
const lifecycleView = (session) => ({ pinned: !!(session && session.meta && (session.meta.lifecyclePinned ?? session.meta.lifecycle_pinned)) });
const pinnedSession = (id) => ({ id: id, meta: { lifecyclePinned: true } });
const calmSession = (id) => ({ id: id, meta: {} });

test('createGroupFrom sends pinned:true when EITHER joining row is shown pinned', async () => {
  // The SOURCE (dragged) row pinned.
  const source = loadGestureActions({ sessions: [pinnedSession('A'), calmSession('B')], sessionLifecycleView: lifecycleView });
  await source.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.equal(source.requests.length, 1);
  assert.equal(source.requests[0].body.pinned, true, 'the dragged row`s own pin rides the create');

  // The DROP TARGET pinned, the source not: the same rule, the other row ("either joining row").
  const target = loadGestureActions({ sessions: [calmSession('A'), pinnedSession('B')], sessionLifecycleView: lifecycleView });
  await target.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.equal(target.requests[0].body.pinned, true, 'the target row`s pin counts as well');
});

test('the Recent star (`ui_pinned_sessions`) is the other half of "shown pinned"', async () => {
  const page = loadGestureActions({ starred: ['B'], sessionLifecycleView: () => ({ pinned: false }) });
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.equal(page.requests[0].body.pinned, true,
    'a starred row the page holds in `pinnedSessionIds` is pinned even when the lifecycle view says no');
});

test('nothing pinned anywhere -> the key is ABSENT, never `pinned:false`', async () => {
  const page = loadGestureActions({ sessionLifecycleView: () => ({ pinned: false }) });
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  await page.window.addToGroup({ id: 'C' }, 'grp_1');
  assert.equal('pinned' in page.requests[0].body, false, 'a create with no pinned row sends no pin key at all');
  assert.equal('pinned' in page.requests[1].body, false, 'and neither does the join');
});

test('a session the page does not hold is never pinned (no page function, no session)', async () => {
  // Neither source: no `sessionLifecycleView` on the page and no session in the map.
  const page = loadGestureActions();
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.equal('pinned' in page.requests[0].body, false, 'a missing page function is never a pin');
  // …and a session with no lifecycle meta is not pinned either.
  const known = loadGestureActions({ sessions: [calmSession('A')], sessionLifecycleView: lifecycleView });
  await known.window.addToGroup({ id: 'A' }, 'grp_1');
  assert.equal('pinned' in known.requests[0].body, false);
});

test('addToGroup sends pinned:true iff ITS OWN row is pinned', async () => {
  const pinned = loadGestureActions({ sessions: [pinnedSession('A')], sessionLifecycleView: lifecycleView });
  await pinned.window.addToGroup({ id: 'A' }, 'grp_1');
  assert.equal(pinned.requests[0].method, 'POST');
  assert.equal(pinned.requests[0].path, '/api/session-groups/grp_1/members');
  assert.deepStrictEqual(jsonable(pinned.requests[0].body), { machine: '', ctmSessionId: 'A', pinned: true },
    'the member object itself, plus the pin intent');

  const starred = loadGestureActions({ starred: ['A'], sessionLifecycleView: () => ({ pinned: false }) });
  await starred.window.addToGroup({ id: 'A' }, 'grp_1');
  assert.equal(starred.requests[0].body.pinned, true, 'the star is enough on the join route too');
});

test('a pinned group with an EMPTY pinTransferredFrom gains `group:<id>` at the source row`s index', async () => {
  // The live-store case: both rows are on another machine, so the server pinned the group but moved no
  // pin locally (`pinTransferredFrom: []`). Without the client write the head would rank LAST in Pinned.
  const page = loadGestureActions({
    pinOrder: ['x', 'A', 'z'],
    reply: () => ({ ok: true, status: 201, body: { group: { id: 'grp_remote', name: 'Remote', pinned: true }, pinTransferredFrom: [], movedFrom: [] } }),
  });
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(page.pinOrder(), ['x', 'group:grp_remote', 'z'],
    'the head takes the dragged row`s slot rather than being appended');
});

test('with neither joining row in the order, `group:<id>` is APPENDED (one entry, never two)', async () => {
  const page = loadGestureActions({
    pinOrder: ['x', 'y'],
    reply: () => ({ ok: true, status: 201, body: { group: { id: 'grp_remote', name: 'Remote', pinned: true }, pinTransferredFrom: [], movedFrom: [] } }),
  });
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(page.pinOrder(), ['x', 'y', 'group:grp_remote']);
  await page.window.addToGroup({ id: 'C' }, 'grp_remote');
  assert.deepStrictEqual(page.pinOrder(), ['x', 'y', 'group:grp_remote'],
    'a second join of the same pinned group does not add a duplicate key');
});

test('an UNPINNED answer writes no pin-order entry at all', async () => {
  const page = loadGestureActions({
    pinOrder: ['x', 'A', 'z'],
    reply: () => ({ ok: true, status: 201, body: { group: { id: 'grp_plain', name: 'Plain', pinned: false }, pinTransferredFrom: [], movedFrom: [] } }),
  });
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(page.pinOrder(), ['x', 'A', 'z'], 'an unpinned group is not pinned by the gesture');
  assert.deepStrictEqual(page.prefs.filter(([key]) => key === 'active_pin_order'), [], 'and nothing was saved');
});

test('a real pin TRANSFER still owns the write — one entry, at the transferred member`s index', async () => {
  const page = loadGestureActions({
    pinOrder: ['x', 'A', 'z'],
    reply: TRANSFER_REPLY('grp_new', ['A']), // group.pinned is absent, pinTransferredFrom names A
  });
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(page.pinOrder(), ['x', 'group:grp_new', 'z']);
  assert.deepStrictEqual(page.prefs.filter(([key]) => key === 'active_pin_order').length, 1,
    'the server-side transfer and the pin intent are ONE write, not two');
});

// ==================================================================================================
// A pinned group inherits the position of the session it was dragged into: the group a
// create makes takes the TARGET row's pinned slot, not the dragged
// row's. `src` is the row the user dragged, `dst` the row it was dropped on; both writers -- the client
// `_joinPin.place` (no transfer) and the server's own `pinTransferredFrom` (a real transfer) -- are named
// in member order `[dst, src]`, so the two agree on which row names the slot.
// ==================================================================================================

test('with no transferred pin, the group inherits the TARGET`s slot, the source`s when it is absent', async () => {
  // Both rows pinned and held by the order, with a non-member `x` between them: the old [src, dst] order
  // put the head at the SOURCE`s slot (`['group:grp_g', 'x']`); the target names it now.
  const target = loadGestureActions({
    pinOrder: ['A', 'x', 'B'],
    reply: () => ({ ok: true, status: 201, body: { group: { id: 'grp_g', name: 'T', pinned: true }, pinTransferredFrom: [] } }),
  });
  await target.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(target.pinOrder(), ['x', 'group:grp_g'],
    'the head lands where the DROP TARGET sat (index j), not where the dragged row sat');

  // The target is not in the order at all: the source`s own slot is the fallback.
  const source = loadGestureActions({
    pinOrder: ['p', 'A', 'q'],
    reply: () => ({ ok: true, status: 201, body: { group: { id: 'grp_g', name: 'T', pinned: true }, pinTransferredFrom: [] } }),
  });
  await source.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(source.pinOrder(), ['p', 'group:grp_g', 'q'],
    'a target the order does not hold falls back to the dragged row`s index');
});

test('a real pin transfer names the same slot (the server builds `pinTransferredFrom` as [dst, src])', async () => {
  // lib/api/session-groups.js#transferMemberPins maps the request`s own `members` (create sends
  // [dst, src]), so the transferred list already prefers the target -- the two writers cannot disagree.
  const page = loadGestureActions({
    pinOrder: ['A', 'x', 'B'],
    reply: TRANSFER_REPLY('grp_g', ['B', 'A']),
  });
  await page.window.createGroupFrom({ id: 'A' }, { id: 'B' });
  assert.deepStrictEqual(page.pinOrder(), ['x', 'group:grp_g'],
    'the transfer moves the pin to the group at the TRANSFERRED (target) member`s index');
});

// ==================================================================================================
// A pinned group must reorder: a PINNED GROUP
// reorders among the pinned roots. public/js/core/user-groups.js draws the head`s grip through its caller,
// public/js/core/active-session-tree.js passes the page`s own builder (`CTMActivePinOrder.handleHtml`),
// and public/js/session-pin-order-ui.js keys it `group:<id>` and covers the head plus its member rows.
// ==================================================================================================

const USER_GROUPS_SOURCE = read('public', 'js', 'core', 'user-groups.js');

// The Active list`s own shape: a group head `.session-group[data-group-id]` > `.session-item[data-group-id]`
// carrying the grip user-groups.js draws, then its two member rows, then a pinned session row with the
// page`s own grip. Rect tiling: head 0-20, m1 20-40, m2 40-60, root2 60-80.
const GRIP_BLOCKS = [
  { id: 'g1', groupHead: true, top: 0, bottom: 20 },
  { id: 'm1', top: 20, bottom: 40, depth: 1 },
  { id: 'm2', top: 40, bottom: 60, depth: 1 },
  { id: 'root2', top: 60, bottom: 80, depth: 0 },
];

function gripHarness() {
  const dom = makeDom();
  const rows = new Map();
  let groupGrip = null;
  for (const block of GRIP_BLOCKS) {
    const wrapper = dom.node('div');
    wrapper.className = block.groupHead ? 'session-group program-head group-head' : 'session-group';
    wrapper.setAttribute(block.groupHead ? 'data-group-id' : 'data-session-id', block.id);
    wrapper.rect = { top: block.top, bottom: block.bottom, left: 0, width: 100 };
    const inner = dom.node('div');
    inner.className = block.groupHead ? 'session-item program-head group-head' : 'session-item';
    inner.setAttribute(block.groupHead ? 'data-group-id' : 'data-session-id', block.id);
    inner.setAttribute('data-depth', String(block.depth == null ? 0 : block.depth));
    if (block.groupHead) inner.setAttribute('data-group-close', block.id);
    wrapper.appendChild(inner);
    dom.list.appendChild(wrapper);
    rows.set(block.id, inner);
  }
  const addGrip = (key, into) => {
    const b = dom.node('button');
    b.className = 'pin-order-grip';
    b.setAttribute('data-pin-order', key);
    b.setAttribute('data-reorder-handle', '');
    b.rect = { top: 0, bottom: 0, left: 0, width: 0 };
    into.appendChild(b);
    return b;
  };
  groupGrip = addGrip('group:g1', rows.get('g1'));
  const rootGrip = addGrip('root2', rows.get('root2'));

  const sessions = [
    session({ id: 'm1', meta: { group: GROUP({ pinned: true, position: 1 }) } }),
    session({ id: 'm2', meta: { group: GROUP({ pinned: true, position: 2 }) } }),
    session({ id: 'root2', meta: { lifecyclePinned: true } }),
  ];
  const attached = [];
  const controllers = [];
  const prefs = [];
  const realAttach = reorder.attach;
  const sandbox = {
    document: dom.document, window: null, console: console,
    _ctmState: { sessions: new Map(sessions.map((s) => [s.id, s])) },
    CTMListReorder: {
      computeSlot: reorder.computeSlot, applyMove: reorder.applyMove,
      attach: (list, o) => { attached.push(o); const c = realAttach(list, o); controllers.push(c); return c; },
    },
    CTMActiveSessionPin: { announce: () => {}, reportError: () => {} },
    renderSessionList: () => {},
    savePref: (key, value) => { prefs.push([key, value]); return { ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }; },
    addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 900,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PIN_MODEL_SOURCE, sandbox, { filename: 'session-pin-order.js' });
  vm.runInContext(GESTURE_SOURCE, sandbox, { filename: 'session-group-gesture-actions.js' });
  vm.runInContext(USER_GROUPS_SOURCE, sandbox, { filename: 'user-groups.js' });
  vm.runInContext(PIN_UI_SOURCE, sandbox, { filename: 'session-pin-order-ui.js' });
  return {
    dom: dom, sandbox: sandbox, attached: attached, controllers: controllers, groupGrip: groupGrip, rootGrip: rootGrip,
    hydrate: (order) => sandbox.CTMActivePinOrder.hydrate(order),
    pinOrder: () => jsonable(sandbox.CTMActivePinOrder.order()),
    pinPrefs: () => jsonable(prefs.filter(([key]) => key === 'active_pin_order').map(([, value]) => value)),
    groupDragActive: () => sandbox.CTMActivePinOrder.groupDrag.active(),
    downOn: (node, y) => dom.list.fire('pointerdown', pointer('pointerdown', 50, y, node)),
    move: (y) => dom.window.fire('pointermove', pointer('pointermove', 50, y, null)),
  };
}

test('a pinned user group head draws ONE grip between the dot and the icon slot; the others draw none', () => {
  const h = gripHarness();
  const esc = (value) => (value == null ? '' : String(value));
  const head = (root) => h.sandbox.userGroupHeadHtml(root, { escHtml: esc, gripHtml: h.sandbox.CTMActivePinOrder.handleHtml });

  const pinned = head({ groupId: 'g1', name: 'Train', pinned: true, counts: {} });
  assert.strictEqual((pinned.match(/data-pin-order="group:g1"/g) || []).length, 1, 'exactly one grip, keyed group:<id>');
  const dot = pinned.indexOf('<span class="dot"></span>');
  const grip = pinned.indexOf('data-pin-order=');
  assert.ok(dot >= 0 && grip > dot, 'the grip sits after the dot, where a pinned session row`s does');
  assert.ok(grip < pinned.indexOf('group-icon session-icon-slot'), 'and before the head`s icon slot');

  assert.strictEqual(/data-pin-order=/.test(head({ groupId: 'g1', name: 'Train', pinned: false, counts: {} })),
    false, 'an unpinned group head draws no grip');
  assert.strictEqual(/data-pin-order=/.test(head({ groupId: 'sys', name: 'merge-queue', kind: 'system', pinned: true, counts: {} })),
    false, 'a system head (the reaper`s) draws none, pinned or not');
  assert.strictEqual(/data-pin-order=/.test(h.sandbox.userGroupHeadHtml({ groupId: 'g1', name: 'g', pinned: true, counts: {} }, { escHtml: esc })),
    false, 'a caller that passes no builder -- the Recent head -- gets none');
});

test('a `group:<id>` grip`s block runs from the head`s top to the last member row`s bottom', () => {
  const h = gripHarness();
  h.hydrate(['root2', 'group:g1']);
  assert.deepStrictEqual(jsonable(h.attached[0].getItems()), [
    { key: 'group:g1', rect: { top: 0, bottom: 60, left: 0, width: 100 } },
    { key: 'root2', rect: { top: 60, bottom: 80, left: 0, width: 100 } },
  ], 'the group`s block covers the head and both member rows; the next root starts after it');
});

test('dropping the group grip before/after a pinned session puts `group:<id>` at the new index', async () => {
  const first = gripHarness();
  first.hydrate(['root2', 'group:g1']);
  first.attached[0].onDrop('group:g1', 'root2', 'before');
  await gestureFlush();
  await gestureFlush();
  assert.deepStrictEqual(first.pinOrder(), ['group:g1', 'root2'], 'the group takes the slot its drop named');
  assert.deepStrictEqual(first.pinPrefs(), [['group:g1', 'root2']], 'and the new order is the one persisted');

  const second = gripHarness();
  second.hydrate(['group:g1', 'root2']);
  second.attached[0].onDrop('group:g1', 'root2', 'after');
  await gestureFlush();
  await gestureFlush();
  assert.deepStrictEqual(second.pinOrder(), ['root2', 'group:g1'], 'and the other edge too');
});

test('the Active tree passes the page`s own builder; the Recent head carries no reorder grip', () => {
  // The tree is the Active head`s ONE caller, and it hands the page`s `CTMActivePinOrder.handleHtml` over
  // (public/index.html draws a pinned session row with the very same builder).
  const tree = require('../public/js/core/active-session-tree.js');
  const render = require('../public/js/core/program-group-render.js');
  const previous = globalThis.CTMActivePinOrder;
  try {
    globalThis.CTMActivePinOrder = { handleHtml: (id, label, pinnedRoot) => `GRIP[${id}][${pinnedRoot}]` };
    const units = tree.flattenActiveSessionTree({
      sections: [{ kind: 'pinned', key: 'pinned', roots: [{ kind: 'user-group', groupId: 'g1', name: 'Train', pinned: true, counts: { sessions: 0 }, rollup: 'idle', members: [] }] }],
    }, { rowHtml: () => '<row>', escHtml: (v) => String(v == null ? '' : v), jsArg: (v) => String(v), groupExpandedMap: {} });
    assert.strictEqual(units.length, 1, 'the head is the section`s only unit');
    assert.ok(units[0].html.indexOf('GRIP[group:g1][true]') >= 0, 'the pinned group head carries the page`s grip');
  } finally {
    if (previous === undefined) delete globalThis.CTMActivePinOrder; else globalThis.CTMActivePinOrder = previous;
  }

  // The Recent list`s group head is a `<details>` of its own: its pin is the star order, never this one.
  const recent = render.recentProgramRowsHtml([{ id: 'r1', group: { id: 'g1', name: 'Train', pinned: true } }], { itemHtml: () => '<row>' });
  assert.ok(recent.indexOf('data-group-id="g1"') >= 0, 'the Recent group head really drew');
  assert.strictEqual(recent.includes('data-pin-order'), false, 'and it carries no reorder grip');
});

test('pointerdown on a grip starts the REORDER drag, never the group (join) drag', () => {
  for (const [label, node] of [['the group head`s', 'groupGrip'], ['a pinned row`s', 'rootGrip']]) {
    const h = gripHarness();
    h.hydrate(['root2', 'group:g1']);
    h.downOn(h[node], 5);
    h.move(30);
    assert.strictEqual(h.attached.length, 2, `${label}: both controllers were attached (reorder, group)`);
    assert.strictEqual(h.controllers[0].active(), true, `${label}: the reorder drag arms on it`);
    assert.strictEqual(h.groupDragActive(), false, `${label}: the group drag never starts on a grip`);
  }
});
