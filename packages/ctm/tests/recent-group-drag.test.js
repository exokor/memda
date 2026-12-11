'use strict';

// @test-inputs: ../public/js/core/recent-group-drag.js ../public/js/core/session-group-menu.js ../public/js/list-reorder-drag.js ../public/index.html ../public/js/index/

// The RECENT list's
// row-body group drag -- public/js/core/recent-group-drag.js.
//
// What is driven here, against a purpose-built Recent DOM:
//   * the SHIPPED primitive (public/js/list-reorder-drag.js) -- not a stub -- with its 4 px activation,
//     its `into` middle band and its 450 ms dwell on injected/mock timers;
//   * the SHIPPED Recent row-context reader (public/js/core/session-group-menu.js#recentRowContext),
//     so the machine and group the drag reads are the ones the menu reads;
//   * the module under test, loaded from its own source;
//   * the SHIPPED page half (public/index.html), SLICED not copied: the five `pinDrag*` handlers,
//     run in a vm sandbox with a DOM stub.
//
// Nothing here boots a server, a browser or a database.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const REORDER_SOURCE = read('public', 'js', 'list-reorder-drag.js');
const MENU_SOURCE = read('public', 'js', 'core', 'session-group-menu.js');
const DRAG_SOURCE = read('public', 'js', 'core', 'recent-group-drag.js');
const INDEX_SOURCE = read('public', 'index.html');

const DWELL_MS = 450;

// Values cross a vm realm boundary here (the module runs in its own context), so prototype identity
// differs from this file's. Compare structure, not identity.
const plain = (value) => JSON.parse(JSON.stringify(value));

// --- a DOM stub just big enough for the primitive + this module ------------------------------------
// One compound matcher (tag / .class / #id / [attr] / [attr="value"]), a comma list, and the child
// combinator (`details.recent-group > summary`) the module's own item walk uses. Deliberately not a
// general selector engine: the module's attribute scans are what is under test, so the engine stays
// small enough to read.

function matchesCompound(node, compound) {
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

function matchesSelector(node, selector) {
  return String(selector).split(',').some((raw) => {
    const chain = raw.trim().split('>').map((s) => s.trim()).filter(Boolean);
    if (!chain.length) return false;
    if (!matchesCompound(node, chain[chain.length - 1])) return false;
    let parent = node.parentElement;
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      if (!parent || !matchesCompound(parent, chain[i])) return false;
      parent = parent.parentElement;
    }
    return true;
  });
}

function makeDom() {
  const timers = new Map();
  let timerSeq = 0;
  const mutations = []; // one entry per MutationObserver.observe()

  class MutationObserverStub {
    constructor(cb) { this.cb = cb; this.disconnected = false; }
    observe(node, opts) { mutations.push({ node: node, opts: opts, observer: this }); }
    disconnect() { this.disconnected = true; }
  }

  function node(tag) {
    const el = {
      tagName: String(tag).toUpperCase(), nodeType: 1, className: '', style: {}, attrs: {}, childNodes: [],
      parentNode: null, ownerDocument: null, listeners: [],
      get parentElement() { return el.parentNode; },
      get children() { return el.childNodes.filter((child) => child.tagName); },
      setAttribute(name, value) { el.attrs[String(name)] = String(value); if (String(name) === 'class') el.className = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)) ? el.attrs[String(name)] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)); },
      appendChild(child) { el.childNodes.push(child); child.parentNode = el; return child; },
      insertBefore(child, ref) { const at = ref ? el.childNodes.indexOf(ref) : -1; el.childNodes.splice(at < 0 ? el.childNodes.length : at, 0, child); child.parentNode = el; return child; },
      removeChild(child) { const at = el.childNodes.indexOf(child); if (at >= 0) el.childNodes.splice(at, 1); child.parentNode = null; return child; },
      addEventListener(type, fn, capture) { el.listeners.push({ type: type, fn: fn, capture: !!capture }); },
      removeEventListener(type, fn, capture) {
        const at = el.listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === !!capture);
        if (at >= 0) el.listeners.splice(at, 1);
      },
      matches(selector) { return matchesSelector(el, selector); },
      closest(selector) { for (let cursor = el; cursor; cursor = cursor.parentElement) if (cursor.matches && cursor.matches(selector)) return cursor; return null; },
      querySelectorAll(selector) {
        const out = [];
        const walk = (n) => { for (const child of n.childNodes) { if (child.tagName && matchesSelector(child, selector)) out.push(child); if (child.childNodes) walk(child); } };
        walk(el);
        return out;
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      contains(candidate) { for (let cursor = candidate; cursor; cursor = cursor.parentElement) if (cursor === el) return true; return false; },
      getBoundingClientRect() { return el.rect || { top: 0, bottom: 0, left: 0, width: 100 }; },
      setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture() { return true; },
      focus() {}, scrollIntoView() {},
      fire(type, event) { for (const l of el.listeners.filter((l) => l.type === type).slice()) l.fn(event); },
    };
    el.classList = {
      add(name) { if (!el.classList.contains(name)) el.className = (el.className ? el.className + ' ' : '') + name; },
      remove(name) { el.className = String(el.className).split(/\s+/).filter((c) => c && c !== name).join(' '); },
      contains(name) { return String(el.className).split(/\s+/).includes(name); },
      toggle(name, on) { if (on) el.classList.add(name); else el.classList.remove(name); },
    };
    return el;
  }

  const body = node('body');
  const doc = {
    body: body, documentElement: node('html'), activeElement: body, defaultView: null,
    createElement: (tag) => { const el = node(tag); el.ownerDocument = doc; return el; },
    getElementById: (id) => (String(id) === 'recent-session-list' ? list : null),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    addEventListener: () => {}, removeEventListener: () => {},
  };
  const win = {
    innerWidth: 1200, innerHeight: 900, listeners: [],
    addEventListener(type, fn) { win.listeners.push({ type: type, fn: fn }); },
    removeEventListener(type, fn) { const at = win.listeners.findIndex((l) => l.type === type && l.fn === fn); if (at >= 0) win.listeners.splice(at, 1); },
    getComputedStyle: () => ({ overflowY: 'visible' }),
    fire(type, event) { for (const l of win.listeners.filter((l) => l.type === type).slice()) l.fn(event); },
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn: fn, ms: ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  doc.defaultView = win;
  const list = node('div');
  list.ownerDocument = doc;
  list.setAttribute('id', 'recent-session-list');
  body.appendChild(list);

  // Capture -> target -> bubble over the real ancestor chain, and on up through `document` and `window`
  // (the primitive listens on the container, and on the window for move/up -- and for the swallow
  // release). One event object per dispatch, exactly like a browser pointer event.
  function dispatch(target, type, event) {
    const ev = event || {};
    ev.type = type;
    ev.target = target;
    ev.defaultPrevented = false;
    ev.propagationStopped = false;
    ev.preventDefault = () => { ev.defaultPrevented = true; };
    ev.stopPropagation = () => { ev.propagationStopped = true; };
    const chain = [];
    for (let n = target; n; n = n.parentElement) chain.push(n);
    chain.push(doc, win);
    chain.reverse(); // root -> target
    for (const n of chain) {
      if (ev.propagationStopped) return ev;
      for (const l of (n.listeners || []).filter((l) => l.type === type && l.capture).slice()) l.fn(ev);
    }
    for (const l of target.listeners.filter((l) => l.type === type && !l.capture).slice()) l.fn(ev);
    for (const n of chain.slice().reverse().slice(1)) {
      if (ev.propagationStopped) break;
      for (const l of (n.listeners || []).filter((l) => l.type === type && !l.capture).slice()) l.fn(ev);
    }
    return ev;
  }

  return {
    document: doc, window: win, body: body, list: list, node: node, dispatch: dispatch,
    MutationObserver: MutationObserverStub, mutations: mutations,
    pending: () => Array.from(timers.values()).map((t) => t.ms),
    flush: () => { const all = Array.from(timers.values()); timers.clear(); for (const t of all) t.fn(); },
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

// --- the fixture -----------------------------------------------------------------------------------
// A DOM in the shape public/index.html#sessionItemHtml / program-group-render.js#_recentGroupHtml
// really produce: two plain ROOT rows (one on another machine), then a `details.recent-group` whose
// summary and two member rows are the join targets. Every row draws its ★ and an inner body div, so a
// press can land on the body (a group handle) or on the ★ (the pin handle).
//
//   a      0-38     root row, machine chip 'box2'
//   b      38-76    root row, local ('')
//   g1 sum 76-114   details.recent-group[data-group-id=g1] > summary
//   g1m1   114-152  member row (data-group-id=g1)
//   g1m2   152-190  member row (data-group-id=g1)
const ROW = {
  a: { top: 0, bottom: 38, left: 0, width: 100 },
  b: { top: 38, bottom: 76, left: 0, width: 100 },
  'group:g1': { top: 76, bottom: 114, left: 0, width: 100 },
  m1: { top: 114, bottom: 152, left: 0, width: 100 },
  m2: { top: 152, bottom: 190, left: 0, width: 100 },
};
// The middle-50% band of each item, in the coordinate space of the fixture above.
const Y = { a: 19, b: 57, g1: 95, m1: 133, m2: 171 };

function buildRecentDom(dom) {
  const nodes = new Map();
  const bodyOf = new Map();

  function decorate(el, rect, id) {
    el.rect = rect;
    const bodyEl = dom.node('div');
    bodyEl.className = 'recent-msg';
    bodyEl.appendChild(dom.node('span')); // the title text, as the real template has
    el.appendChild(bodyEl);
    const pin = dom.node('span');
    pin.className = 'pin-icon';
    pin.appendChild(dom.node('span')); // the ★ glyph
    el.appendChild(pin);
    bodyOf.set(id, bodyEl);
    return el;
  }

  function row(id, rect, groupId, machine) {
    const el = dom.node('div');
    el.className = groupId ? 'recent-item pinned' : 'recent-item';
    el.setAttribute('data-session-id', id);
    if (groupId) el.setAttribute('data-group-id', groupId);
    decorate(el, rect, id);
    if (machine !== undefined) {
      const chip = dom.node('span');
      chip.className = 'machine-chip';
      chip.setAttribute('data-machine-id', machine);
      el.appendChild(chip);
    }
    dom.list.appendChild(el);
    nodes.set(id, el);
    return el;
  }

  row('a', ROW.a, null, 'box2');
  row('b', ROW.b, null, '');

  const det = dom.node('details');
  det.className = 'recent-group';
  det.setAttribute('data-group-id', 'g1');
  const summary = dom.node('summary');
  summary.className = 'recent-group-summary';
  summary.rect = ROW['group:g1'];
  det.appendChild(summary);
  dom.list.appendChild(det);
  nodes.set('group:g1', summary);

  for (const id of ['m1', 'm2']) {
    const el = dom.node('div');
    el.className = 'recent-item';
    el.setAttribute('data-session-id', id);
    el.setAttribute('data-group-id', 'g1');
    decorate(el, ROW[id], id);
    det.appendChild(el);
    nodes.set(id, el);
  }

  return { nodes: nodes, bodyOf: bodyOf };
}

/**
 * The shipped module under test, in a vm sandbox over the DOM stub: the REAL primitive
 * (list-reorder-drag.js), the REAL Recent row-context reader (session-group-menu.js), and a recording
 * stand-in for the ONE pair of writers (`CTMSessionGroupActions`).
 */
function harness() {
  const dom = makeDom();
  const built = buildRecentDom(dom);
  const calls = [];
  const sandbox = {
    document: dom.document, console: console, MutationObserver: dom.MutationObserver,
    setTimeout: dom.window.setTimeout, clearTimeout: dom.window.clearTimeout,
    CTMSessionGroupActions: {
      createGroupFrom: (src, dst) => { calls.push(['create', src, dst]); return Promise.resolve('g9'); },
      addToGroup: (src, gid) => { calls.push(['join', src, gid]); return Promise.resolve(true); },
      removeFromGroup: (row) => { calls.push(['remove', row]); return Promise.resolve(true); },
      groupOfId: () => null,
      groupList: () => [],
      groupCandidates: () => [{ id: 'x' }],
      isGroupableRow: () => true,
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(REORDER_SOURCE, sandbox, { filename: 'list-reorder-drag.js' });
  vm.runInContext(MENU_SOURCE, sandbox, { filename: 'session-group-menu.js' });
  vm.runInContext(DRAG_SOURCE, sandbox, { filename: 'recent-group-drag.js' });
  const api = sandbox.CTMRecentGroupDrag;

  // A press lands on the row's BODY div (the group handle), never on the row element itself.
  function down(id, y) { dom.dispatch(built.bodyOf.get(id), 'pointerdown', pointer('pointerdown', 20, y, null)); }
  function move(y) { dom.window.fire('pointermove', pointer('pointermove', 20, y, null)); }
  function up(y) { dom.window.fire('pointerup', pointer('pointerup', 20, y, null)); }

  return {
    dom: dom, nodes: built.nodes, bodyOf: built.bodyOf, api: api, calls: calls, sandbox: sandbox,
    down: down, move: move, up: up,
    /** Press `id`'s body, cross the 4 px threshold, and settle inside the band at `y`. */
    beginDrag(id, y) {
      down(id, y - 12);
      move(y);
      assert.strictEqual(api.active(), true, `the drag from ${id} activated`);
    },
  };
}

// ==================================================================================================
// Two ROOT rows -- the dwell CREATES, with both rows' machines
// ==================================================================================================

test('pressing an unstarred root row, moving >4 px and dwelling 450 ms on another root calls createGroupFrom with both machines', () => {
  const h = harness();
  h.beginDrag('a', Y.b);
  assert.deepStrictEqual(h.dom.pending(), [DWELL_MS], 'exactly one 450 ms dwell is pending (not armed yet)');
  assert.deepStrictEqual(h.calls, [], 'the band alone writes nothing');
  h.dom.flush();
  assert.strictEqual(h.nodes.get('b').classList.contains('group-drop-target'), true, 'the target row is outlined once the dwell expires');
  h.up(Y.b);
  assert.deepStrictEqual(plain(h.calls), [['create', { id: 'a', machine: 'box2' }, { id: 'b', machine: '' }]],
    'createGroupFrom(src, dst) with the machines read off the rows ("" = local)');
});

test('a release inside the band BEFORE the dwell does nothing', () => {
  const h = harness();
  h.beginDrag('a', Y.b);
  h.up(Y.b); // dwell still pending
  assert.deepStrictEqual(h.calls, [], 'nothing was written');
  assert.deepStrictEqual(h.dom.pending(), [], 'the dwell was disarmed with the gesture');
});

test('the source row is never its own target (a 4 px shuffle inside row a writes nothing)', () => {
  const h = harness();
  h.beginDrag('a', Y.a);
  assert.deepStrictEqual(h.dom.pending(), [], 'no dwell was even started for the source row');
  h.up(Y.a);
  assert.deepStrictEqual(h.calls, []);
});

// ==================================================================================================
// A `details.recent-group` summary or ANY of its rows JOINS it; the source's own group does not
// ==================================================================================================

test('dwelling on a details.recent-group summary calls addToGroup(src, gid)', () => {
  const h = harness();
  h.beginDrag('a', Y.g1);
  h.dom.flush();
  h.up(Y.g1);
  assert.deepStrictEqual(plain(h.calls), [['join', { id: 'a', machine: 'box2' }, 'g1']], 'the summary joins its group');
});

test('dwelling on ANY row of the group joins the same group', () => {
  for (const [row, y] of [['m1', Y.m1], ['m2', Y.m2]]) {
    const h = harness();
    h.beginDrag('b', y);
    h.dom.flush();
    h.up(y);
    assert.deepStrictEqual(plain(h.calls), [['join', { id: 'b', machine: '' }, 'g1']], `${row} joins g1`);
  }
});

test('a row of the SOURCE`s own group is not accepted (no join, no create)', () => {
  // The source m1 is already a member of g1: its own summary and its sibling row are both refused.
  for (const [target, y] of [['group:g1', Y.g1], ['m2', Y.m2]]) {
    const h = harness();
    h.beginDrag('m1', y);
    assert.deepStrictEqual(h.dom.pending(), [], `no dwell for ${target} (the source is already in that group)`);
    h.up(y);
    assert.deepStrictEqual(h.calls, [], `${target} refused`);
  }
});

test('a grouped member dragged onto a plain root row is refused (create needs two roots)', () => {
  const h = harness();
  h.beginDrag('m1', Y.b);
  assert.deepStrictEqual(h.dom.pending(), [], 'no dwell: a member cannot create a group with a root');
  h.up(Y.b);
  assert.deepStrictEqual(h.calls, []);
});

test('acceptsInto is the rule verbatim, and a group head is never a source', () => {
  const h = harness();
  assert.strictEqual(h.api.acceptsInto('a', 'b'), true, 'root onto root: create');
  assert.strictEqual(h.api.acceptsInto('a', 'group:g1'), true, 'root into a group head: join');
  assert.strictEqual(h.api.acceptsInto('a', 'm1'), true, 'root onto a member row: join that row`s group');
  assert.strictEqual(h.api.acceptsInto('a', 'a'), false, 'itself');
  assert.strictEqual(h.api.acceptsInto('m1', 'group:g1'), false, 'its own group');
  assert.strictEqual(h.api.acceptsInto('m1', 'm2'), false, 'its own group, through a sibling row');
  assert.strictEqual(h.api.acceptsInto('m1', 'b'), false, 'a member cannot create with a root');
  assert.strictEqual(h.api.acceptsInto('group:g1', 'b'), false, 'a group head is never a source');
  assert.strictEqual(h.api.canStart('a'), true, 'a row id may start');
  assert.strictEqual(h.api.canStart('group:g1'), false, 'a group head may not');
});

// ==================================================================================================
// items / sourceNodeOf: what the hit test sees
// ==================================================================================================

test('items: one entry per VISIBLE row plus every group summary (key group:<id>), in document order', () => {
  const h = harness();
  const items = plain(h.api.items());
  assert.deepStrictEqual(items.map((it) => it.key), ['a', 'b', 'group:g1', 'm1', 'm2']);
  assert.deepStrictEqual(items[2].rect, { top: 76, bottom: 114, left: 0, width: 100 }, 'the summary carries its own rect');
});

test('items: a COLLAPSED group contributes its summary only -- the member rows have no layout', () => {
  const h = harness();
  for (const id of ['m1', 'm2']) h.nodes.get(id).rect = { top: 0, bottom: 0, left: 0, width: 0 };
  assert.deepStrictEqual(plain(h.api.items()).map((it) => it.key), ['a', 'b', 'group:g1'],
    'a target with no on-screen box cannot be aimed at');
});

test('itemNodeFor: resolves by attribute scan (never a selector built from the id)', () => {
  const h = harness();
  assert.strictEqual(h.api.itemNodeFor('m2'), h.nodes.get('m2'));
  assert.strictEqual(h.api.itemNodeFor('group:g1'), h.nodes.get('group:g1'));
  assert.strictEqual(h.api.itemNodeFor('nope'), null);
});

// ==================================================================================================
// The ★ is the pin handle, the row body is the group handle
// ==================================================================================================

test('a press on the ★ of a starred row never arms the group controller (.pin-icon is ignored)', () => {
  const h = harness();
  const row = h.nodes.get('m1');
  const star = row.querySelectorAll('.pin-icon')[0];
  assert.ok(star, 'the row really draws its ★');
  h.dom.dispatch(star, 'pointerdown', pointer('pointerdown', 20, Y.m1 - 12, null));
  h.move(Y.m1);
  assert.strictEqual(h.api.active(), false, 'the pointerdown never armed the drag (ignoreSelector)');
  assert.deepStrictEqual(h.dom.pending(), [], 'and no dwell was started');
  h.up(Y.m1);
  assert.deepStrictEqual(h.calls, []);
});

test('a press on the same starred row BODY arms the group drag', () => {
  const h = harness();
  h.beginDrag('m1', Y.a); // m1 is starred ('pinned' class); its BODY still arms the gesture
  assert.strictEqual(h.api.active(), true, 'the starred row body arms the group gesture');
  h.up(Y.a);
});

test('an interactive control inside the row body never arms it either', () => {
  const h = harness();
  const row = h.nodes.get('m1');
  const button = h.dom.node('button');
  button.className = 'row-action';
  row.appendChild(button);
  h.dom.dispatch(button, 'pointerdown', pointer('pointerdown', 20, Y.m1 - 12, null));
  h.move(Y.m1);
  assert.strictEqual(h.api.active(), false, 'a button press is a click, not a drag');
});

test('index.html keeps the native pin drag on the ★ ALONE, and the row body is the group handle', () => {
  const template = INDEX_SOURCE.split('\n').find((line) => line.includes('class="recent-item${reviewing}'));
  assert.ok(template, 'the Recent row template is there');
  assert.ok(!template.includes('${dragAttrs}'), 'the row <div> no longer carries the native drag attributes');
  const starLine = INDEX_SOURCE.split('\n').find((line) => line.includes('class="pin-icon"'));
  assert.ok(starLine.includes('${dragAttrs}'), 'the ★ span carries them instead');
  assert.ok(starLine.indexOf('pin-icon') < starLine.indexOf('${dragAttrs}'), 'the attributes sit on the pin-icon span itself');
});

test('the shipped pinDragStart/pinDrop resolve the row from the ★ via closest(".recent-item")', () => {
  const start = INDEX_SOURCE.indexOf('// --- Pinned session drag-and-drop reorder ---');
  const end = INDEX_SOURCE.indexOf('// Re-poll /api/recent-sessions');
  assert.ok(start > 0 && end > start, 'the pin-drag handler block sits between its two markers');
  const slice = INDEX_SOURCE.slice(start, end);
  const sandbox = { pinnedSessionIds: ['r1', 'r2'], saved: [], rendered: 0 };
  sandbox.savePinnedSessions = () => { sandbox.saved.push(sandbox.pinnedSessionIds.slice()); };
  sandbox.renderFilteredSessions = () => { sandbox.rendered += 1; };
  sandbox.requestAnimationFrame = (fn) => fn();
  vm.createContext(sandbox);
  vm.runInContext(slice, sandbox, { filename: 'index.html#pinDrag' });

  // A real DOM's own `closest`: the ★ climbs to the row it lives in; a row answers for itself too.
  const makeRow = (id) => {
    const row = { style: {}, dataset: { sessionId: id } };
    row.closest = (selector) => (selector === '.recent-item.pinned' || selector === '.recent-item' ? row : null);
    return row;
  };
  const row1 = makeRow('r1');
  const row2 = makeRow('r2');
  const starOf = (row) => ({ closest: (selector) => (selector === '.recent-item.pinned' || selector === '.recent-item' ? row : null) });

  const data = {};
  vm.runInContext('pinDragStart', sandbox)({ target: starOf(row2), dataTransfer: { setData: (k, v) => { data[k] = v; } } });
  assert.strictEqual(vm.runInContext('pinDragId', sandbox), 'r2', 'pinDragStart resolved the row from the ★');
  assert.strictEqual(data['text/plain'], 'r2', 'and handed the id to the data transfer');

  vm.runInContext('pinDrop', sandbox)({ target: starOf(row1), preventDefault() {}, stopPropagation() {} });
  assert.deepStrictEqual(plain(sandbox.saved), [['r2', 'r1']], 'dragging r2 onto r1 moved it to the front of the pin order');
  assert.strictEqual(sandbox.rendered, 1, 'and re-rendered the Recent list');
  assert.strictEqual(vm.runInContext('pinDragId', sandbox), null, 'the gesture state was cleared');
});

// ==================================================================================================
// A completed group drag swallows the click (no recentItemClick resume)
// ==================================================================================================

test('a completed group drag swallows the click and the dblclick (the row`s own handlers never run)', () => {
  const h = harness();
  const row = h.nodes.get('b');
  let resumed = 0;
  row.addEventListener('click', () => { resumed += 1; });
  row.addEventListener('dblclick', () => { resumed += 1; });

  h.beginDrag('a', Y.b);
  h.dom.flush();
  h.up(Y.b);
  assert.deepStrictEqual(plain(h.calls), [['create', { id: 'a', machine: 'box2' }, { id: 'b', machine: '' }]]);

  const click = h.dom.dispatch(row, 'click', {});
  assert.strictEqual(click.defaultPrevented, true, 'the synthetic click dies');
  assert.strictEqual(resumed, 0, 'recentItemClick never ran: no resume on a drag');
  const dbl = h.dom.dispatch(row, 'dblclick', {});
  assert.strictEqual(dbl.defaultPrevented, true, 'and so does the dblclick (no rename opened)');
  assert.strictEqual(resumed, 0);
});

test('the swallow is disarmed by the next pointerdown, so a later real click works', () => {
  const h = harness();
  const row = h.nodes.get('b');
  let clicks = 0;
  row.addEventListener('click', () => { clicks += 1; });
  h.beginDrag('a', Y.b);
  h.up(Y.b);
  h.down('b', Y.b); // the next gesture starts with a pointerdown and disarms the swallow
  const click = h.dom.dispatch(row, 'click', {});
  assert.strictEqual(click.defaultPrevented, false, 'a fresh click is a real click');
  assert.strictEqual(clicks, 1);
});

// ==================================================================================================
// the refresh-after-render wiring (the MutationObserver choice)
// ==================================================================================================

test('the module watches its own container: ONE MutationObserver on #recent-session-list (childList), calling refresh()', () => {
  const h = harness();
  assert.strictEqual(h.dom.mutations.length, 1, 'exactly one observer was registered');
  const obs = h.dom.mutations[0];
  assert.strictEqual(obs.node, h.dom.list, 'on the Recent list container');
  assert.deepStrictEqual(plain(obs.opts), { childList: true }, 'and for childList only');

  // A render mid-gesture: the armed row is replaced; refresh() re-reads the rects and re-marks it.
  h.beginDrag('a', Y.b);
  h.dom.flush();
  const armed = h.nodes.get('b');
  assert.strictEqual(armed.classList.contains('group-drop-target'), true);

  // Re-render: a brand-new node for key 'b' (same key, new node) at the same rect -- the old node is
  // gone, exactly as `list.innerHTML = ...` leaves the DOM.
  armed.className = 'recent-item group-drop-target';
  const fresh = h.dom.node('div');
  fresh.className = 'recent-item';
  fresh.setAttribute('data-session-id', 'b');
  fresh.rect = ROW.b;
  h.dom.list.insertBefore(fresh, h.nodes.get('group:g1').parentElement); // where row b sits
  h.dom.list.removeChild(armed);
  h.nodes.set('b', fresh);
  obs.observer.cb([{ type: 'childList' }]); // what the browser delivers
  assert.strictEqual(fresh.classList.contains('group-drop-target'), true, 'refresh() moved the outline onto the new node');
  assert.strictEqual(armed.classList.contains('group-drop-target'), false, 'and cleaned the dead one');
  h.up(Y.b);
  assert.deepStrictEqual(plain(h.calls), [['create', { id: 'a', machine: 'box2' }, { id: 'b', machine: '' }]],
    'the drop still reports the KEY, not a stale node');
});

test('the page loads the module as a classic script right after the menu module', () => {
  assert.match(INDEX_SOURCE, /<script src="js\/core\/recent-group-drag\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/,
    'public/index.html loads public/js/core/recent-group-drag.js');
  const menuAt = INDEX_SOURCE.indexOf('<script src="js/core/session-group-menu.js');
  const dragAt = INDEX_SOURCE.indexOf('<script src="js/core/recent-group-drag.js');
  assert.ok(menuAt > 0 && dragAt > menuAt, 'after session-group-menu.js (the row-context reader it calls)');
});

test('a page with no DOM degrades to a no-op (module.exports still answers)', () => {
  const api = require('../public/js/core/recent-group-drag.js');
  assert.strictEqual(typeof api.ensure, 'function');
  assert.strictEqual(api.refresh(), undefined, 'refresh() on a DOM-less host is a no-op');
  assert.strictEqual(api.ensure(), null, 'and nothing was attached');
  assert.deepStrictEqual(api.items(), []);
});
