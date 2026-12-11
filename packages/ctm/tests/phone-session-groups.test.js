'use strict';
// SESSION GROUPS on the phone.
//
// The group LAYER: public/js/core/program-group-render.js#phoneProgramRowsHtml draws one
// `<details class="phone-group">` per user group FIRST (the rule order group -> program -> service),
// with the rollup chip, the group pin and the pinned-first partition. The rule itself is
// public/js/core/user-groups.js — the desktop's own module — so this spec asserts the phone reads it
// rather than carrying a second one (the pin control's markup is compared byte for byte).
//
// The ACTIONS: a phone has no drag, so public/m/session-groups.js is the one door to a group
// write. This spec drives the shipped click listener with fake DOM nodes and asserts the exact route,
// method and body of every action, the running-members confirm (409 group_members_running -> the server's
// own list -> one retry with closeRunning), and that no write skips the app's authorized runner.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ACTIONS_PATH = path.join(ROOT, 'public', 'm', 'session-groups.js');
const ACTIONS_SOURCE = fs.readFileSync(ACTIONS_PATH, 'utf8');
const renderer = require('../public/js/core/program-group-render');
const userGroups = require('../public/js/core/user-groups');
const collapse = require('../public/m/program-collapse');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'm', 'index.html'), 'utf8');
const SW_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'sw.js'), 'utf8');
const ROW_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'session-row.js'), 'utf8');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'app.js'), 'utf8');

/** The app's own escaper's contract, reduced to what these modules must route every value through. */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A phone card carrying the group stamp the server writes (lib/session-group-stamp.js). */
function card(id, extra = {}) {
  return Object.assign({ id, title: `Session ${id}`, bucket: 'recent', meta: { machine: 'mac-1' } }, extra);
}
function grouped(id, group, extra = {}) {
  return card(id, Object.assign({ group }, extra));
}
function groupStamp(id, extra = {}) {
  return Object.assign({ id, name: `Group ${id}`, pinned: false, kind: 'user', position: 0 }, extra);
}

const unit = (card0) => `[row ${card0.id}]`;

/** Let every pending microtask land: the module's actions are plain promise chains, never timers. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The module builds its request bodies INSIDE its own vm realm, so `deepStrictEqual` would reject them
 * on `Object.prototype` identity. Compare the JSON they would put on the wire instead.
 */
const plain = (value) => JSON.parse(JSON.stringify(value));

// ── the group layer ──────────────────────────────────────────────────────────────────────────────

test('phoneProgramRowsHtml draws one layer per user group, its members rendered inside it', () => {
  const cards = [
    grouped('s1', groupStamp('grp_aa11', { name: 'release train' })),
    card('s2'),
    grouped('s3', groupStamp('grp_aa11', { name: 'release train' })),
  ];
  const rows = renderer.phoneProgramRowsHtml(cards, { itemHtml: unit, escHtml: esc });
  assert.equal(rows.length, 2, 'one group head plus the ungrouped row');
  assert.equal(rows[0], '[row s2]', 'the ungrouped row keeps its place in the program/loose block');
  // The desktop partition (recentProgramRowsHtml, program-group-render.js:477-479): pinned groups
  // first, then the program/loose block, then the UNPINNED groups -- the phone runs the same partition.
  const head = rows[1];
  assert.match(head, /^<details class="phone-group" data-group-id="grp_aa11"/, 'the group layer is drawn for the grouped cards');
  assert.match(head, /<span class="phone-group-name" title="release train">release train<\/span>/);
  assert.match(head, /<div class="phone-group-body" id="phone-group-members-grp_aa11">\[row s1\]\[row s3\]<\/div>/,
    'both members render inside the group body, through the ordinary program layer');
  // The rule is the desktop's own module: nothing here is a second membership implementation.
  const rule = userGroups.groupByUserGroup(cards, {});
  assert.deepEqual(rule.groups.map((g) => g.id), ['grp_aa11'], 'user-groups.js groups exactly these cards');
  assert.equal(rule.groups[0].members.length, 2);
});

test('the head carries the rollup chip and the group pin, both from user-groups.js', () => {
  const group = groupStamp('grp_bb22', { name: 'nightly', pinned: true });
  const cards = [
    grouped('s1', group, { bucket: 'running' }),
    grouped('s2', group, { bucket: 'needs_you' }),
  ];
  const head = renderer.phoneProgramRowsHtml(cards, { itemHtml: unit, escHtml: esc })[0];
  assert.match(head, /<span class="phone-group-count">2<\/span>/);
  assert.match(head, /<span class="phone-group-chip" title="2 sessions · 1 needs you · 1 running">2 sessions · 1 needs you · 1 running<\/span>/,
    'the rollup is counted from the phone cards\' own buckets');
  assert.match(head, /data-status-bucket="needs_you"/, 'precedence: needs-you outranks running');
  // The pin is user-groups.js#groupPinButtonHtml, byte for byte — the phone cannot drift from the Mac.
  const expected = userGroups.groupPinButtonHtml('grp_bb22', 'nightly', true, esc, (v) => String(v).replace(/'/g, "\\'"));
  assert.ok(head.includes(expected), 'the pin control is the shared one');
  assert.match(head, /data-phone-group-more="grp_bb22"/, 'the head carries its own actions door');
  assert.match(head, /onclick="toggleGroupPin\('grp_bb22', event\)"/, 'and the pin flips through the page global');
});

test('a pinned group is hoisted above the program block; unpinned groups follow it', () => {
  const cards = [
    grouped('s1', groupStamp('grp_top', { name: 'pinned one', pinned: true })),
    card('s2'),
    grouped('s3', groupStamp('grp_low', { name: 'later one' })),
  ];
  const rows = renderer.phoneProgramRowsHtml(cards, { itemHtml: unit, escHtml: esc });
  const order = rows.map((row) => {
    const head = /data-group-id="([^"]+)"/.exec(row);
    return head ? `group:${head[1]}` : row;
  });
  assert.deepEqual(order, ['group:grp_top', '[row s2]', 'group:grp_low'],
    'pinned first, then everything else, then the unpinned groups — the same partition the desktop uses');
});

test('rule order — a program member keeps its program group INSIDE its user group', () => {
  const program = { id: 'prog_1', label: 'oss', role: 'em' };
  const cards = [
    grouped('s1', groupStamp('grp_aa11'), { program }),
    grouped('s2', groupStamp('grp_aa11'), { program }),
    card('s3', { program }),
  ];
  const rows = renderer.phoneProgramRowsHtml(cards, { itemHtml: unit, escHtml: esc, expandedProgramIds: new Set(['prog_1']) });
  assert.equal(rows.length, 2, 'one user group and the ungrouped program group');
  assert.match(rows[1], /class="phone-group"/);
  assert.match(rows[1], /<details class="phone-program" data-program-id="prog_1"[^>]* open>/,
    'the program head is nested inside the user group (group -> program -> service)');
  assert.match(rows[0], /^<details class="phone-program"/, 'and the ungrouped program keeps its own layer');
});

// "Groups stay collapsed by default" -- the phone surface's half of the
// before/after proof. Before that rule this test asserted the OPPOSITE (no stored value => ` open>`,
// and the store remembering CLOSED ids); the same map now records only the OPEN groups.
test('the default is COLLAPSED; only a remembered open expands a group', () => {
  const cards = [grouped('s1', groupStamp('grp_aa11'))];
  const draw = (options) => renderer.phoneProgramRowsHtml(cards, Object.assign({ itemHtml: unit, escHtml: esc }, options))[0];
  assert.doesNotMatch(draw(), / open>/, 'no stored value: the phone group is collapsed');
  assert.doesNotMatch(draw({ groupExpandedMap: {} }), / open>/, 'an empty map is collapsed too');
  assert.match(draw({ groupExpandedMap: { grp_aa11: true } }), / open>/,
    'the stored open group is the deviation that expands it');
  assert.doesNotMatch(draw({ groupExpandedMap: { grp_aa11: false } }), / open>/, 'a stored close keeps it collapsed');
  assert.match(draw({ groupExpandedMap: {}, filtering: true }), / open>/,
    'while a filter is active every group is shown expanded and the pref is not consulted');
  // The phone's own store is what app.js leaves in the page; program-collapse.js owns the key.
  // The round trip: the OPEN group is what is remembered, and a closed/never-touched group is absent.
  const store = collapse.createStore({ storage: null });
  assert.deepEqual(store.groupExpandedMap(), {}, 'nothing stored: every group is collapsed (the default)');
  store.setGroupOpen('grp_aa11', true);
  assert.deepEqual(store.groupExpandedMap(), { grp_aa11: true }, 'the open group is the stored deviation');
  assert.deepEqual([...store.openIds()], [], 'an open GROUP is never reported as an open PROGRAM');
  store.setGroupOpen('grp_aa11', false);
  assert.deepEqual(store.groupExpandedMap(), {}, 'closing is the default, so nothing is stored');
});

test('with no group stamp the phone output is the pre-group bytes, untouched', () => {
  const cards = [card('s1'), card('s2')];
  const rows = renderer.phoneProgramRowsHtml(cards, { itemHtml: unit, escHtml: esc });
  assert.deepEqual([...rows], ['[row s1]', '[row s2]'], 'the entry list is the pre-group one');
  assert.equal(rows.cardCount, 2, 'and the bucket still counts CARDS, not group entries');
  assert.ok(!rows.join('').includes('phone-group'), 'no group markup appears without a group stamp');
});

test('a grouped card draws NO session pin, and carries the LONG-PRESS group door instead', () => {
  const deps = {
    cardBucket: (card0) => card0.bucket || 'recent',
    state: { activeSession: null },
    verdictChipForCard: () => '',
    projectLeaf: () => '',
    relativeAgeText: () => '',
    RAIL_FOR_BUCKET: { recent: 'recent' },
    cardModelChip: () => '',
    phoneMachineChip: () => '',
    sessionDiffMark: () => '',
    sessionLandingMark: () => '',
    renderHomeSearchMatch: () => '',
    esc,
    pinButton: () => '<button class="phone-session-pin"></button>',
  };
  const row = require('../public/m/session-row').createSessionRow(deps);
  const groupedRow = row(grouped('s1', groupStamp('grp_aa11')), {});
  assert.doesNotMatch(groupedRow, /phone-session-pin/, 'a grouped session has no pin of its own');
  // The phone's no-drag door, inside the row's budget (one action plus the pin): the door is the
  // ROW's own long-press attribute -- public/m/session-groups.js#_installDoor reads it -- so the row draws
  // no second chip and, for a grouped card, no `.row-actions` at all.
  assert.match(groupedRow, /<article class="session-row home-row[^>]*data-phone-session-more="s1"/,
    'the ROW carries the group-actions door (a long press opens the sheet)');
  assert.doesNotMatch(groupedRow, /<button[^>]*data-phone-session-more/,
    'and never a per-row ⋯ button — a home row carries at most ONE action plus its pin');
  assert.doesNotMatch(groupedRow, /phone-row-more/, 'the ⋯ chip is gone');
  assert.doesNotMatch(groupedRow, /row-actions/, 'a grouped card (no pin, no action) draws no action cell');
  const plainRow = row(card('s2'), {});
  assert.match(plainRow, /phone-session-pin/, 'an ungrouped session keeps its own pin');
  assert.match(plainRow, /<article class="session-row home-row[^>]*data-phone-session-more="s2"/);
  assert.match(plainRow, /<span class="row-actions"><button class="phone-session-pin"><\/button><\/span>/,
    'its one action cell holds the pin and nothing else');
  assert.doesNotMatch(row(card('s3'), { worker: true }), /data-phone-session-more/,
    'a worker row offers no group door (the server refuses a worker member)');
});

// The Status list's write-if-changed helper. A fake element counts every innerHTML SET, so a skipped write is proven by
// the setter never running -- not by the string merely looking equal.
test('writeHtmlIfChanged writes the first time, skips an identical string, writes a change, refuses null', () => {
  const { writeHtmlIfChanged } = require('../public/m/session-row');
  assert.equal(typeof writeHtmlIfChanged, 'function', 'exported on the module object (window.CTMMobileSessionRow)');
  let sets = 0;
  let html = '';
  const el = {};
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (value) => { sets += 1; html = String(value); },
  });

  assert.equal(writeHtmlIfChanged(el, '<p>a</p>'), true, 'the first write writes');
  assert.equal(sets, 1);
  assert.equal(html, '<p>a</p>');
  assert.equal(el.__ctmLastHtml, '<p>a</p>', 'it remembers the markup it wrote');

  assert.equal(writeHtmlIfChanged(el, '<p>a</p>'), false, 'an identical string is skipped');
  assert.equal(sets, 1, 'the innerHTML setter is NOT called for a skipped write');

  // The compare is against the helper's OWN last write, never the browser's re-serialized innerHTML.
  html = '<p >a</p>';
  assert.equal(writeHtmlIfChanged(el, '<p>a</p>'), false, 'a re-serialized innerHTML does not force a write');
  assert.equal(sets, 1);

  assert.equal(writeHtmlIfChanged(el, '<p>b</p>'), true, 'a different string writes');
  assert.equal(sets, 2);
  assert.equal(html, '<p>b</p>');
  assert.equal(el.__ctmLastHtml, '<p>b</p>');

  assert.equal(writeHtmlIfChanged(el, '<p>b</p>'), false, 'and the new markup is the one compared next');
  assert.equal(sets, 2);

  el.__ctmLastHtml = null; // what a DOM patch outside the helper does (app.js refreshEdgeBlockNoticeDom)
  assert.equal(writeHtmlIfChanged(el, '<p>b</p>'), true, 'a dropped memory makes the next write unconditional');
  assert.equal(sets, 3);

  assert.equal(writeHtmlIfChanged(null, '<p>c</p>'), false, 'a null element returns false');
  assert.equal(writeHtmlIfChanged(undefined, '<p>c</p>'), false, 'an absent element returns false');
});

test('the phone page loads the group rule and the action module, and the shell precaches both', () => {
  for (const src of ['/js/core/user-groups.js?v=__CTM_MOBILE_ASSET__', '/m/session-groups.js?v=__CTM_MOBILE_ASSET__']) {
    assert.ok(INDEX_HTML.includes(`<script src="${src}"></script>`), `public/m/index.html loads ${src}`);
    assert.ok(SW_SOURCE.includes(`'${src}'`), `public/m/sw.js precaches ${src}`);
  }
  const ruleAt = INDEX_HTML.indexOf('/js/core/user-groups.js?');
  const rendererAt = INDEX_HTML.indexOf('/js/core/program-group-render.js?');
  const appAt = INDEX_HTML.indexOf('/m/app.js?');
  assert.ok(ruleAt !== -1 && ruleAt < rendererAt, 'the rule loads before the renderer that resolves it');
  assert.ok(rendererAt < appAt, 'and both load before the app that renders with them');
  assert.match(INDEX_HTML, /<div id="phone-group-sheet" class="modal-backdrop" hidden>/,
    'the one group sheet exists in the page');
  assert.match(INDEX_HTML, /id="phone-group-sheet-body"/);
  assert.match(APP_SOURCE, /window\.CTMMobileSessionGroups\?\.install\?\.\(\{ request: \(path, options\) => api\(path, options\)/,
    'app.js installs it with its own authenticated request path');
  assert.match(ROW_SOURCE, /data-phone-session-more/, 'and the row carries the session door');
  assert.doesNotMatch(ROW_SOURCE, /<button[^>]*data-phone-session-more/,
    'as the row\'s own long-press attribute, never a per-row ⋯ button (the door is a long-press menu)');
});

// ── the actions ─────────────────────────────────────────────────────────────────────────────────

/**
 * A tiny element: `matches` understands the `[attr]` selectors the module walks up with, plus the plain
 * tag / `tag:not([attr])` forms its focus lookup asks its container for.
 */
function el(tag, attrs = {}) {
  return {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    attrs: Object.assign({}, attrs),
    children: [],
    parentNode: null,
    hidden: false,
    focused: 0,
    textContent: '',
    innerHTML: '',
    value: '',
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    matches(selector) {
      // A real DOM matches when ANY comma-separated part matches, and `_closest` walks up with a list
      // (`'button, a, input, select, textarea'` for the door's control guard), so the harness splits too.
      return String(selector).split(',').some((part) => this.matchesOne(part.trim()));
    },
    matchesOne(text0) {
      const text = String(text0).trim();
      const negated = /^([a-z]*):not\(\[([^\]]+)\]\)$/i.exec(text);
      if (negated) {
        return (!negated[1] || this.tagName === negated[1].toUpperCase()) && this.getAttribute(negated[2]) === null;
      }
      const attr = /^\[([^\]]+)\]$/.exec(text);
      if (attr) return this.getAttribute(attr[1]) !== null;
      return this.tagName === text.toUpperCase();
    },
    append(child) { child.parentNode = this; this.children.push(child); return child; },
    focus() { this.focused += 1; },
    /** The module's focus lookup: its first focusable control, depth first, as a real container returns. */
    querySelector(selector) {
      const parts = String(selector).split(',').map((part) => part.trim()).filter(Boolean);
      const queue = this.children.slice();
      while (queue.length) {
        const node = queue.shift();
        if (parts.some((part) => node.matches(part))) return node;
        queue.push(...node.children);
      }
      return null;
    },
  };
}

/**
 * The shipped public/m/session-groups.js as the page runs it: a classic script whose globals include
 * the desktop's own user-groups.js exports. Returns the module, the one click listener it installs and
 * a `click(node)` that dispatches through it.
 */
function phone(overrides = {}) {
  const listeners = [];
  const calls = [];
  const toasts = [];
  const confirms = [];
  const authorizations = [];
  const renders = [];
  const registry = new Map();
  for (const [id, node] of Object.entries(overrides.nodes || {})) registry.set(id, node);
  // The nodes every case needs; a case that supplies its own keeps it.
  if (!registry.has('phone-group-sheet')) {
    // `<div id="phone-group-sheet" hidden>`, as public/m/index.html ships it.
    const backdrop = el('div', { id: 'phone-group-sheet' });
    backdrop.hidden = true;
    registry.set('phone-group-sheet', backdrop);
  }
  const sheet = registry.get('phone-group-sheet');
  if (!registry.has('phone-group-sheet-body')) registry.set('phone-group-sheet-body', el('div', { id: 'phone-group-sheet-body' }));
  const sheetBody = registry.get('phone-group-sheet-body');
  if (!registry.has('phone-group-name-input')) registry.set('phone-group-name-input', el('input', { id: 'phone-group-name-input' }));
  const nameInput = registry.get('phone-group-name-input');
  // paintSheet() reads the title and the body; a page that is missing either paints nothing.
  if (!registry.has('phone-group-sheet-title')) registry.set('phone-group-sheet-title', el('h2', { id: 'phone-group-sheet-title' }));
  if (!registry.has('phone-group-sheet-kicker')) registry.set('phone-group-sheet-kicker', el('p', { id: 'phone-group-sheet-kicker' }));
  // The dialog as index.html nests it -- backdrop > section[role=dialog] > head (× close, title,
  // kicker) + body -- so the module's "first control" lookup finds the × control the page draws first.
  const closeControl = el('button', { 'data-group-sheet-close': '1' });
  if (!sheet.children.length) {
    const section = el('section', { role: 'dialog' });
    const head = el('div');
    head.append(closeControl);
    head.append(registry.get('phone-group-sheet-title'));
    head.append(registry.get('phone-group-sheet-kicker'));
    section.append(head);
    section.append(sheetBody);
    sheet.append(section);
  }
  const sandbox = { console };
  sandbox.window = sandbox;
  // The long-press door arms a HOLD, so the page global it reads (`root.setTimeout`) is a
  // fake clock here -- `elapseHolds()` runs what a press armed, so a case never sleeps to synchronise.
  const clock = [];
  sandbox.setTimeout = (fn, ms) => { clock.push({ fn, ms, cancelled: false }); return clock.length; };
  sandbox.clearTimeout = (id) => { const entry = clock[id - 1]; if (entry) entry.cancelled = true; };
  const doc = {
    addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
    getElementById: (id) => registry.get(id) || null,
    body: el('body'),
    activeElement: null,
  };
  sandbox.document = doc;
  // A case can hand the page the phone's own disclosure store (public/m/program-collapse.js exposes
  // itself as window.CTMProgramCollapse) before the action module runs, so the create path's write is
  // observable. Absent, the module simply finds no store and leaves the group collapsed.
  for (const [key, value] of Object.entries(overrides.globals || {})) sandbox[key] = value;
  // Exactly how public/m/index.html exposes public/js/core/user-groups.js to a classic script.
  sandbox.groupByUserGroup = userGroups.groupByUserGroup;
  sandbox.groupRollupCounts = userGroups.groupRollupCounts;
  sandbox.groupChipText = userGroups.groupChipText;
  sandbox.groupPinButtonHtml = userGroups.groupPinButtonHtml;
  sandbox.rowGroupStamp = userGroups.rowGroupStamp; // the rule's ONE group-stamp reader
  vm.runInContext(ACTIONS_SOURCE, vm.createContext(sandbox), { filename: 'session-groups.js' });
  const overlays = overrides.overlays || [];
  const reply = overrides.reply || (() => ({ ok: true }));
  const cards = overrides.cards || [];
  // The app injects sessionPins.toggleGroup (public/m/session-pins.js), the phone's ONE group-pin
  // writer; this records what the module hands it, so a case can assert the module sends no PUT itself.
  const flips = [];
  const instance = sandbox.CTMMobileSessionGroups.createSessionGroups({
    request: async (requestPath, options) => {
      calls.push({ path: requestPath, method: (options && options.method) || 'GET', body: options && options.body });
      const answer = reply(requestPath, options, calls.length);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    toggleGroup: (id, event) => {
      flips.push({ id, event: event || null });
      return Promise.resolve(overrides.flipResult === undefined ? true : overrides.flipResult);
    },
    getState: () => ({ sessions: cards }),
    esc,
    render: () => { renders.push(1); },
    toast: (message) => toasts.push(message),
    captureLease: () => 'lease-1',
    isCurrent: overrides.isCurrent || (() => true),
    // With no step-up, the runner takes ONE authorized send,
    // `runAuthorizedAction(action, { origin, isOperationCurrent })` — the passkey copy is gone. The
    // harness records the context and any TRAILING argument, so a case can pin that no copy is passed.
    runAuthorizedAction: async (action, context, ...trailing) => {
      authorizations.push({ context, trailing });
      return action();
    },
    confirm: (message) => {
      confirms.push(message);
      return overrides.confirm === undefined ? true : overrides.confirm;
    },
    responseErrorCode: (payload, fallback = '') => String((payload && (payload.error || payload.code)) || fallback || ''),
    bucketOf: (card0) => card0.bucket,
    overlays,
  });
  /** One DOM event, dispatched through every listener of its type, as the page dispatches it. */
  const fire = (type, node, extra = {}) => {
    const event = Object.assign({
      target: node,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    }, extra);
    for (const entry of listeners) if (entry.type === type) entry.fn(event);
    return event;
  };
  /** A session row node carrying the door attribute public/m/session-row.js writes on the ROW. */
  const doorRow = (id) => {
    const row = el('article', { 'data-open-session': id, 'data-phone-session-more': id });
    row.append(el('span', { class: 'session-title' }));
    return row;
  };
  return {
    instance, listeners, calls, toasts, confirms, authorizations, overlays, nameInput, flips, renders, sheet, sheetBody, closeControl, document: doc,
    module: sandbox.CTMMobileSessionGroups,
    click(node) { return fire('click', node); },
    /** Dispatches a keydown through the listener install() added (Escape dismisses the sheet). */
    key(event) {
      for (const entry of listeners) if (entry.type === 'keydown') entry.fn(event);
      return event;
    },
    /**
     * The row's door is a LONG PRESS. `longPress(id)` is the `contextmenu` every mobile
     * browser fires on a long press; `hold(id)` is the ~500 ms pointer hold for the ones that do not
     * (`pointerDown`/`pointerMove`/`pointerUp` are the raw steps, so a case can drive a scroll away).
     */
    row: doorRow,
    contextMenu(node) { return fire('contextmenu', node); },
    longPress(id) { return this.contextMenu(doorRow(id).children[0]); },
    /** The holds a press armed, in order (`{ fn, ms, cancelled }`), so a case can assert the threshold. */
    holds: () => clock,
    /** The fake clock: run every hold a press armed and that no move/up/cancel released. */
    elapseHolds() {
      let ran = 0;
      for (const entry of clock) {
        if (entry.cancelled) continue;
        entry.cancelled = true;
        entry.fn();
        ran += 1;
      }
      return ran;
    },
    pointerDown(node, x = 10, y = 10) { return fire('pointerdown', node, { clientX: x, clientY: y, button: 0 }); },
    pointerMove(node, x = 10, y = 10) { return fire('pointermove', node, { clientX: x, clientY: y }); },
    pointerUp(node) { return fire('pointerup', node, { clientX: 10, clientY: 10, button: 0 }); },
    /** Installs and returns the sheet's own delegated click listener (capture phase), as app.js's boot does. */
    install() {
      assert.equal(instance.install(), true);
      const clicks = listeners.filter((entry) => entry.type === 'click');
      // ONE for the sheet's controls, ONE for the long-press door's claimed tap.
      assert.equal(clicks.length, 2, 'exactly two delegated click listeners: the sheet\'s, and the door\'s');
      assert.ok(clicks.every((entry) => entry.capture === true),
        'capture: the row/summary default action must be pre-empted');
      assert.equal(listeners.filter((entry) => entry.type === 'keydown').length, 1, 'ONE keydown listener for Escape');
      return clicks[0];
    },
  };
}

function httpError(status, payload) {
  const err = new Error((payload && payload.message) || `HTTP ${status}`);
  err.status = status;
  err.code = (payload && payload.error) || '';
  err.payload = payload;
  return err;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('install() wires one capturing listener, the back-gesture overlay and the pin global', () => {
  const p = phone();
  const listener = p.install();
  assert.equal(listener.capture, true);
  assert.deepEqual(p.overlays.map((entry) => entry.id), ['phone-group-sheet'], 'the sheet joins the app OVERLAYS');
  const descriptor = p.overlays[0];
  assert.equal(descriptor.attr, 'hidden', 'the app observer watches the `hidden` attribute');
  assert.equal(descriptor.isOpen(), false, 'a hidden sheet holds no history entry');
  descriptor.close();
  assert.equal(p.module.SHEET_ID, 'phone-group-sheet');
  assert.equal(p.module.NAME_MAX, 80, 'the server\'s own 1..80 rule, mirrored');
  assert.equal(p.module.GROUPS_API, '/api/session-groups',
    'the server registers the collection EXACTLY (lib/api/session-groups.js) — a trailing slash would 404');
  for (const name of ['install', 'createSessionGroups', 'cardGroup', 'memberOf', 'defaultGroupName']) {
    assert.equal(typeof p.module[name], 'function', `${name} is exported`);
  }
  // A second install is a no-op, and there is exactly one listener no matter how the page boots.
  const again = phone({ overlays: p.overlays });
  again.install();
  assert.equal(p.overlays.length, 1, 'a descriptor is never registered twice');
});

test('the session door paints the session actions, and the group door the group actions', () => {
  const backdrop = el('div', { id: 'phone-group-sheet' });
  backdrop.hidden = true;
  const sheetBody = el('div', { id: 'phone-group-sheet-body' });
  const p = phone({
    cards: [
      grouped('s1', groupStamp('grp_aa11', { name: 'release train' })),
      grouped('s2', groupStamp('grp_bb22', { name: 'nightly' })),
    ],
    nodes: { 'phone-group-sheet': backdrop, 'phone-group-sheet-body': sheetBody },
  });
  p.install();
  const event = p.longPress('s1');
  assert.equal(event.defaultPrevented, true, 'the browser\'s own long-press menu is pre-empted');
  assert.equal(event.stopped, true);
  assert.equal(backdrop.hidden, false);
  assert.match(sheetBody.innerHTML, /In group <strong>release train<\/strong>/, 'the current group is named');
  assert.match(sheetBody.innerHTML, /data-group-leave="s1">Remove from group</, 'the leave action is offered');
  assert.match(sheetBody.innerHTML, /data-group-new="s1">New group — Session s1</, 'the target-name rule is the label');
  assert.match(sheetBody.innerHTML, /data-group-pick="grp_bb22">nightly · 1</, 'every OTHER group is a one-tap pick');
  assert.doesNotMatch(sheetBody.innerHTML, /data-group-pick="grp_aa11"/, 'and the session\'s own group is not');

  // The group door paints the head's own actions.
  p.click(el('button', { 'data-phone-group-more': 'grp_aa11' }));
  assert.match(sheetBody.innerHTML, /id="phone-group-name-input"[^>]*value="release train"/);
  assert.match(sheetBody.innerHTML, /data-group-rename="grp_aa11">Save name</);
  assert.match(sheetBody.innerHTML, /data-group-pin-toggle="grp_aa11"[^>]*aria-pressed="false">Pin group</);
  assert.match(sheetBody.innerHTML, /data-group-close="grp_aa11">Close group</);
  assert.match(sheetBody.innerHTML, /data-group-ungroup="grp_aa11">Ungroup</);
  assert.match(sheetBody.innerHTML, /1 session/);
  assert.equal(p.calls.length, 0, 'opening a sheet is never a write');

  // The module's own model reads the cards and nothing else.
  assert.deepEqual(p.instance.groupList().map((group) => group.id), ['grp_aa11', 'grp_bb22']);
  assert.equal(p.instance.groupModel('grp_aa11').name, 'release train');
  assert.deepEqual(p.instance.runningMembers('grp_aa11'), []);
});

test('a ~500 ms HOLD on a row opens the same sheet, and claims the tap that ends it', () => {
  const p = phone({ cards: [grouped('s1', groupStamp('grp_aa11', { name: 'release train' }))] });
  p.install();
  const row = p.row('s1');
  const title = row.children[0]; // the press lands on the row's own content, never on the row element itself
  // A press that moves is a scroll, not a hold (the phone's own gesture for scrolling a list).
  p.pointerDown(title);
  p.pointerMove(title, 80, 10);
  p.pointerUp(title);
  assert.equal(p.elapseHolds(), 0, 'a move released the hold, so nothing was left to fire');
  assert.equal(p.sheet.hidden, true, 'a scroll away from the row opens nothing');
  // A press that stays put for the hold opens the row's session actions -- the same door the contextmenu path is.
  p.pointerDown(title);
  const armed = p.holds().filter((hold) => !hold.cancelled);
  assert.equal(armed.length, 1, 'the press armed ONE hold');
  assert.equal(armed[0].ms, 500, 'the ~500 ms long press (app.js\'s own send-button hold)');
  assert.equal(p.elapseHolds(), 1, 'and it fired once');
  assert.equal(p.sheet.hidden, false, 'the hold opens the sheet');
  assert.match(p.sheetBody.innerHTML, /data-group-new="s1">New group — Session s1</, 'the pressed session\'s own actions');
  assert.match(p.sheetBody.innerHTML, /data-group-leave="s1">Remove from group</, 'a group can be joined and left with no drag');
  // The tap a hold ends with is the PRESS's own: it must not also open the session under the finger.
  const tap = p.click(title);
  assert.equal(tap.defaultPrevented, true, 'the tap that ends the hold is claimed');
  assert.equal(tap.stopped, true, 'so the row\'s own open-session action never sees it');
  const later = p.click(title);
  assert.notEqual(later.defaultPrevented, true, 'a later, separate tap on the row is the row\'s own tap again');
});

test('the row\'s own controls keep their gesture — a press on the pin is never the group door', () => {
  const p = phone({ cards: [card('s1')] });
  p.install();
  const row = p.row('s1');
  const pin = el('button', { class: 'phone-session-pin' });
  row.append(pin);
  p.pointerDown(pin);
  assert.equal(p.elapseHolds(), 0, 'a press on the pin arms no hold at all');
  assert.equal(p.sheet.hidden, true, 'a hold on the pin is the pin\'s own gesture, not the door');
  p.contextMenu(pin);
  assert.equal(p.sheet.hidden, true, 'and so is a context menu on it');
  // The door itself is still one press away, on the row around the control.
  p.contextMenu(row.children[0]);
  assert.equal(p.sheet.hidden, false);
  assert.equal(p.calls.length, 0, 'a door is never a write');
});

test('"New group — <session>" creates a group named after the session with the session as its first member', async () => {
  const p = phone({ cards: [card('s1', { title: 'Fix the nested quotes', meta: { machine: 'mac-2' } })] });
  p.install();
  p.click(el('button', { 'data-group-new': 's1' }));
  await flush();
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].path, '/api/session-groups');
  assert.equal(p.calls[0].method, 'POST');
  assert.deepEqual(plain(p.calls[0].body), { name: 'Fix the nested quotes', members: [{ machine: 'mac-2', ctmSessionId: 's1' }] },
    'the name is the target\'s own label, the member is the target');
  assert.equal(p.authorizations.length, 1, 'the write goes through the app\'s authorized runner');
  assert.deepEqual(plain(p.authorizations[0].context.origin), { lease: 'lease-1', pane: null, sessionId: '', queue: false });
  assert.deepEqual(p.authorizations[0].trailing, [], 'one tap, no passkey: the runner takes only (action, context)');
  assert.deepEqual(p.toasts, ['Grouped Fix the nested quotes.']);
});

// "Groups stay collapsed by default" -- the phone's create path is the one
// exception, exactly like the desktop drag: the group the user just made is remembered OPEN in the phone's
// own disclosure store, whose `groupExpandedMap()` is what the renderer reads.
test('"New group" remembers the new group OPEN through the phone\'s own store', async () => {
  const openCalls = [];
  const p = phone({
    cards: [card('s1', { title: 'Fix the nested quotes', meta: { machine: 'mac-2' } })],
    reply: () => ({ group: { id: 'grp_new', name: 'Fix the nested quotes' } }),
    globals: {
      CTMProgramCollapse: { store: { setGroupOpen: (id, open) => { openCalls.push([id, open]); return {}; } } },
    },
  });
  p.install();
  p.click(el('button', { 'data-group-new': 's1' }));
  await flush();
  assert.deepEqual(openCalls, [['grp_new', true]],
    'the just-made group opens expanded once -- the single deviation from the collapsed default');
});

test('a join leaves the phone\'s disclosure state alone (a collapsed group stays collapsed)', async () => {
  const openCalls = [];
  const p = phone({
    cards: [card('s1')],
    reply: () => ({ group: groupStamp('grp_bb22', { name: 'nightly' }) }),
    globals: {
      CTMProgramCollapse: { store: { setGroupOpen: (id, open) => { openCalls.push([id, open]); return {}; } } },
    },
  });
  p.install();
  p.longPress('s1');
  p.click(el('button', { 'data-group-pick': 'grp_bb22' }));
  await flush();
  assert.equal(p.calls.length, 1, 'the join was sent');
  assert.deepEqual(openCalls, [], 'a join never opens the group, so the collapsed default still holds');
});

test('a pick joins the session to an existing group, and "Remove from group" leaves it', async () => {
  const p = phone({
    cards: [grouped('s1', groupStamp('grp_aa11', { name: 'release train' })), grouped('s9', groupStamp('grp_bb22', { name: 'nightly' }))],
    reply: (requestPath) => (requestPath.endsWith('/members') ? { group: groupStamp('grp_bb22', { name: 'nightly' }) } : { groupId: 'grp_bb22' }),
  });
  p.install();
  p.longPress('s1');
  p.click(el('button', { 'data-group-pick': 'grp_bb22' }));
  await flush();
  assert.equal(p.calls[0].path, '/api/session-groups/grp_bb22/members');
  assert.equal(p.calls[0].method, 'POST');
  assert.deepEqual(plain(p.calls[0].body), { machine: 'mac-1', ctmSessionId: 's1' });
  assert.deepEqual(p.toasts, ['Grouped Session s1 with nightly.']);

  p.calls.length = 0;
  p.click(el('button', { 'data-group-leave': 's1' }));
  await flush();
  assert.equal(p.calls[0].path, '/api/session-groups/leave');
  assert.equal(p.calls[0].method, 'POST');
  assert.deepEqual(plain(p.calls[0].body), { machine: 'mac-1', ctmSessionId: 's1' });
  assert.deepEqual(p.toasts.slice(1), ['Session s1 was removed from its group.']);
});

test('Rename PUTs only a real change, inside the server\'s 1..80 rule', async () => {
  const p = phone({ cards: [grouped('s1', groupStamp('grp_aa11', { name: 'release train' }))] });
  p.install();
  p.click(el('button', { 'data-phone-group-more': 'grp_aa11' }));

  p.nameInput.value = 'release train';
  p.click(el('button', { 'data-group-rename': 'grp_aa11' }));
  await flush();
  assert.equal(p.calls.length, 0, 'an unchanged name sends nothing');

  p.nameInput.value = '  release   train ★  ';
  p.click(el('button', { 'data-group-rename': 'grp_aa11' }));
  await flush();
  assert.equal(p.calls[0].path, '/api/session-groups/grp_aa11');
  assert.equal(p.calls[0].method, 'PUT');
  assert.deepEqual(plain(p.calls[0].body), { name: 'release train ★' }, 'trimmed and collapsed, as the server stores it');

  p.calls.length = 0;
  p.nameInput.value = 'x'.repeat(81);
  p.click(el('button', { 'data-group-rename': 'grp_aa11' }));
  await flush();
  assert.equal(p.calls.length, 0, 'an over-long name is a revert here, never a 400 the owner has to read');
});

test('the sheet\'s Pin/Unpin routes into the app-injected writer, and sends no PUT of its own', async () => {
  const p = phone({ cards: [grouped('s1', groupStamp('grp_aa11', { pinned: false }))] });
  p.install();
  p.click(el('button', { 'data-phone-group-more': 'grp_aa11' }));
  p.click(el('button', { 'data-group-pin-toggle': 'grp_aa11' }));
  await flush();
  assert.deepEqual(p.flips, [{ id: 'grp_aa11', event: null }],
    'the flip is sessionPins.toggleGroup (public/m/session-pins.js pins a group)');
  assert.equal(p.calls.length, 0, 'the phone has ONE writer of PUT /api/session-groups/:id: this module never sends it');
  assert.equal(p.authorizations.length, 0, 'and that one writer owns the authorized write (this module never enters the runner)');

  // The head's inline handler is the same flip (user-groups.js#groupPinButtonHtml's onclick).
  p.flips.length = 0;
  p.instance.toggleGroupPin('grp_aa11', { preventDefault() {}, stopPropagation() {} });
  await flush();
  assert.deepEqual(p.flips, [{ id: 'grp_aa11', event: null }], 'the page global flips the same group');

  // Asking for the state that already holds is not a request.
  p.flips.length = 0;
  assert.equal(await p.instance.setGroupPinned('grp_aa11', false), true);
  assert.deepEqual(p.flips, [], 'an already-unpinned group is a no-op');

  // A grouped card's own pin control never reaches the refused member route.
  const pins = require('../public/m/session-pins').createSessionPins({ getState: () => ({ sessions: [] }) });
  assert.equal(pins.isGrouped(grouped('s1', groupStamp('grp_aa11'))), true);
  assert.equal(pins.isPinned(grouped('s1', groupStamp('grp_aa11', { pinned: true }))), false,
    'the group pin is drawn on the head, never on the member row');
});

test('session-pins.js is that ONE writer — PUT /api/session-groups/:id {pinned}', async () => {
  const calls = [];
  const prompts = [];
  const cards = [grouped('s1', groupStamp('grp_aa11', { pinned: false }))];
  const pins = require('../public/m/session-pins').createSessionPins({
    api: async (requestPath, options) => {
      calls.push({ path: requestPath, method: options && options.method, body: options && options.body });
      return { group: groupStamp('grp_aa11', { pinned: true }) };
    },
    getState: () => ({ sessions: cards }),
    captureLease: () => 'lease-1',
    isCurrent: () => true,
    runAuthorizedAction: async (action, context, ...trailing) => {
      prompts.push({ origin: context && context.origin, trailing });
      return action();
    },
  });
  assert.equal(await pins.toggleGroup('grp_aa11', null), true);
  assert.equal(calls[0].path, '/api/session-groups/grp_aa11');
  assert.equal(calls[0].method, 'PUT');
  assert.deepEqual(plain(calls[0].body), { pinned: true }, 'the group pin is the group\'s own PUT');
  assert.equal(prompts.length, 1, 'the pin goes through the pin plumbing\'s authorized runner');
  assert.deepEqual(prompts[0].trailing, [], 'one tap, no passkey: the runner takes only (action, context)');
  assert.equal(prompts[0].origin.sessionId, '', 'a group write names no session');
  assert.equal(cards[0].group.pinned, true, 'the optimistic local write lands on the cards the phone shows');

  assert.equal(await pins.toggleGroup('grp_aa11', null), true);
  assert.deepEqual(plain(calls[1].body), { pinned: false }, 'and the next click flips what the phone shows');

  // The session row's own pin control, on a card that turned out to be grouped, is the same write —
  // never POST /api/sessions/:id/pin, which the server refuses with 409 group_member_pin_not_supported.
  calls.length = 0;
  cards[0].group = { ...groupStamp('grp_aa11', { pinned: false }) };
  await pins.toggle('s1', null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/session-groups/grp_aa11', 'the grouped row pin is the group write');
  assert.deepEqual(plain(calls[0].body), { pinned: true });
});

test('a pinned group\'s members are pinned ROOTS, so the head lands in the Pinned section', () => {
  const pins = require('../public/m/session-pins').createSessionPins({ getState: () => ({ sessions: [] }) });
  const cards = [
    grouped('s1', groupStamp('grp_top', { pinned: true })),
    grouped('s2', groupStamp('grp_top', { pinned: true })),
    card('s3'),
    grouped('s4', groupStamp('grp_low')),
  ];
  const { pinned, regular } = pins.partition(cards);
  assert.deepEqual(pinned.map((card0) => card0.id), ['s1', 's2'], 'the pinned group hoists whole');
  assert.deepEqual(regular.map((card0) => card0.id), ['s3', 's4']);
  const unpinned = pins.partition(cards.filter((card0) => card0.id !== 's1' && card0.id !== 's2'));
  assert.deepEqual(unpinned.pinned.map((card0) => card0.id), [], 'an unpinned group hoists nothing');
});

test('a close with no running member sends nothing to confirm — but a running one asks first', async () => {
  const quiet = phone({ cards: [grouped('s1', groupStamp('grp_aa11'), { bucket: 'recent' })] });
  quiet.install();
  quiet.click(el('button', { 'data-group-close': 'grp_aa11' }));
  await flush();
  assert.equal(quiet.confirms.length, 0, 'nothing is running, so there is nothing to warn about');
  assert.deepEqual(plain(quiet.calls[0].body), {}, 'no closeRunning flag');
  assert.equal(quiet.calls[0].path, '/api/session-groups/grp_aa11/close');

  // "Wait" (a dismissed confirm) sends NOTHING.
  const busy = phone({ cards: [grouped('s1', groupStamp('grp_aa11', { name: 'release train' }), { bucket: 'running', title: 'CI sweep' })], confirm: false });
  busy.install();
  busy.click(el('button', { 'data-group-close': 'grp_aa11' }));
  await flush();
  assert.equal(busy.confirms.length, 1, 'the owner is asked before a running session is stopped');
  assert.match(busy.confirms[0], /Close the group "release train"\? 1 session is still running \(CI sweep\)\. Closing stops them\./);
  assert.equal(busy.calls.length, 0, 'a dismissed confirm must send nothing');

  const go = phone({ cards: [grouped('s1', groupStamp('grp_aa11'), { bucket: 'running' })], confirm: true, reply: () => ({ closed: true, leftMembers: [] }) });
  go.install();
  go.click(el('button', { 'data-group-close': 'grp_aa11' }));
  await flush();
  assert.deepEqual(plain(go.calls[0].body), { closeRunning: true }, 'the owner said yes, so the close carries closeRunning');
});

test('a 409 group_members_running re-asks with the server\'s own list, then retries once', async () => {
  const calls = [];
  const p = phone({
    cards: [grouped('s1', groupStamp('grp_aa11', { name: 'release train' }))],
    confirm: true,
    reply: (requestPath, options, index) => {
      calls.push(index);
      if (index === 1) return httpError(409, { error: 'group_members_running', running: ['s2'], message: '1 session is still running' });
      return { closed: true, leftMembers: [{ machine: 'mac-9', ctmSessionId: 's2' }] };
    },
  });
  p.install();
  p.click(el('button', { 'data-group-close': 'grp_aa11' }));
  await flush();
  assert.equal(p.calls.length, 2, 'exactly one retry, never a blind loop');
  assert.deepEqual(plain(p.calls[0].body), {}, 'the phone did not know it was running');
  assert.deepEqual(plain(p.calls[1].body), { closeRunning: true }, 'the retry carries the flag');
  assert.equal(p.confirms.length, 1, 'the server\'s own running list raises the ONE ask');
  assert.match(p.confirms[0], /s2|Session s2/, 'and it names what the server said was running');
  assert.equal(p.toasts.length, 1, 'leftMembers is reported, never silently dropped');
});

test('Ungroup DELETEs the group and reports the pin the server handed back', async () => {
  const p = phone({
    cards: [grouped('s1', groupStamp('grp_aa11', { pinned: true })), grouped('s2', groupStamp('grp_aa11', { pinned: true }))],
    reply: () => ({ repinned: ['s1', 's2'] }),
  });
  p.install();
  p.click(el('button', { 'data-group-ungroup': 'grp_aa11' }));
  await flush();
  assert.equal(p.calls[0].path, '/api/session-groups/grp_aa11');
  assert.equal(p.calls[0].method, 'DELETE');
  assert.deepEqual(p.toasts, ['Ungrouped — 2 sessions kept pinned.']);
  assert.equal(p.authorizations.length, 1, 'the ungroup goes through the app\'s authorized runner');
  assert.deepEqual(p.authorizations[0].trailing, [], 'one tap, no passkey: the runner takes only (action, context)');
});

test('every write is fenced by the lease — a retired scope sends nothing and says nothing', async () => {
  const p = phone({ cards: [card('s1')], isCurrent: () => false });
  p.install();
  p.click(el('button', { 'data-group-new': 's1' }));
  await flush();
  assert.equal(p.calls.length, 0, 'no request leaves under a retired lease');
  assert.equal(p.toasts.length, 0, 'and nothing is reported: to the owner nothing happened');
  assert.equal(p.authorizations.length, 0, 'the runner is never entered');
});

test('a server refusal is reported in the server\'s own words, and the sheet stays open', async () => {
  const p = phone({
    cards: [card('s1')],
    nodes: { 'phone-group-sheet-body': el('div', { id: 'phone-group-sheet-body' }) },
    reply: () => httpError(409, { error: 'group_lane_not_supported', message: 'A lane cannot be a group member.' }),
  });
  p.install();
  p.click(el('button', { 'data-group-new': 's1' }));
  await flush();
  assert.deepEqual(p.toasts, ['A lane cannot be a group member.'], 'the server\'s message, not a guess');
});

test('dismissing a sheet is quiet, and the sheet is the only thing a backdrop tap closes', () => {
  const backdrop = el('div', { id: 'phone-group-sheet' });
  backdrop.hidden = true;
  const p = phone({ cards: [card('s1')], nodes: { 'phone-group-sheet': backdrop } });
  p.install();
  p.longPress('s1');
  assert.equal(backdrop.hidden, false, 'the session door opens the sheet');
  p.click(backdrop);
  assert.equal(backdrop.hidden, true, 'a backdrop tap closes it');
  p.click(el('button', { 'data-group-sheet-close': '1' }));
  assert.equal(backdrop.hidden, true, 'and so does the ×');
  assert.equal(p.calls.length, 0);
  assert.equal(p.toasts.length, 0);
});

// ── ONE head per group, in the section its rollup names ─────────────────────────────────────────
//
// The bug: Home/Agents call this renderer ONCE PER SECTION, each with only that section's cards, so a
// group whose members span buckets drew a head in every one of them — a partial rollup each time, and
// the same `phone-group-members-<id>` DOM id emitted twice. The fix is one section-scoped call shape:
// `allCards` (the WHOLE session list) + `bucket` (this section's own name). These cases drive the real
// app call shape, so a regression in app.js's options is a red test here.

/**
 * The sections a Home/Agents caller renders, as `{ key, cards, rows }`. Each call is app.js's own call
 * shape: the section's cards, the WHOLE list as `allCards`, and the section's name as `bucket`. The
 * pinned section's cards are its pinned ROOTS (`sessionPins.partition`), which for a pinned group
 * is every member.
 */
function sections(cards, keys, options = {}) {
  const cardsFor = (key) => (key === 'pinned'
    ? cards.filter((c) => c.group && c.group.pinned === true)
    : cards.filter((c) => c.bucket === key));
  return keys.map((key) => {
    const section = cardsFor(key);
    return {
      key,
      cards: section,
      rows: renderer.phoneProgramRowsHtml(section, Object.assign({ itemHtml: unit, escHtml: esc, allCards: cards, bucket: key }, options)),
    };
  });
}

test('a group spanning two buckets draws ONE head, in its rollup bucket, with every member', () => {
  const group = groupStamp('grp_span', { name: 'release train' });
  const cards = [
    grouped('s1', group, { bucket: 'running' }),
    grouped('s2', group, { bucket: 'needs_you' }),
    card('s3', { bucket: 'running' }),
  ];
  // The PRE-FIX call shape (no allCards/bucket): each section groups only its own cards, so the group is
  // drawn twice and its DOM id is emitted twice — the duplicate-head bug.
  const preFix = ['running', 'needs_you']
    .map((key) => renderer.phoneProgramRowsHtml(cards.filter((c) => c.bucket === key), { itemHtml: unit, escHtml: esc }).join(''))
    .join('');
  assert.equal(countOccurrences(preFix, 'class="phone-group"'), 2, 'pre-fix: a head per section');
  assert.equal(countOccurrences(preFix, 'id="phone-group-members-grp_span"'), 2, 'pre-fix: the DOM id is duplicated');

  const rendered = sections(cards, ['running', 'needs_you', 'recent']);
  const all = rendered.map((entry) => entry.rows.join('')).join('');
  assert.equal(countOccurrences(all, 'class="phone-group"'), 1, 'exactly ONE head for the group');
  assert.equal(countOccurrences(all, 'id="phone-group-members-grp_span"'), 1, 'and ONE DOM id: the head is unique');
  const needsYou = rendered.find((entry) => entry.key === 'needs_you');
  const running = rendered.find((entry) => entry.key === 'running');
  assert.match(needsYou.rows.join(''), /data-group-id="grp_span"/, 'the head lands in the section its rollup names');
  assert.doesNotMatch(running.rows.join(''), /data-group-id="grp_span"/, 'and nowhere else');
  const head = needsYou.rows[0];
  assert.match(head, /<span class="phone-group-chip" title="2 sessions · 1 needs you · 1 running">2 sessions · 1 needs you · 1 running<\/span>/,
    'the chip is the WHOLE group rollup, not one section\'s share of it');
  assert.match(head, /<span class="phone-group-count">2<\/span>/);
  assert.match(head, /<div class="phone-group-body" id="phone-group-members-grp_span">\[row s1\]\[row s2\]<\/div>/,
    'and the head holds EVERY member, in group order');
  assert.deepEqual([...running.rows], ['[row s3]'], 'the other sections keep their own loose rows');
  assert.equal(running.rows.cardCount, 1, 'a card hoisted into another section is not counted here');
  assert.equal(needsYou.rows.cardCount, 1, 'and this one counts the member it shows');
  assert.deepEqual([...rendered.find((entry) => entry.key === 'recent').rows], [], 'an empty section stays empty');
  // The pinned section draws pinned groups only, from the same whole-list rule.
  const pinned = sections(cards, ['pinned'])[0];
  assert.doesNotMatch(pinned.rows.join(''), /data-group-id="grp_span"/, 'an unpinned group is never drawn by the pinned section');
});

test('a pinned group draws in the Pinned section with all its members, and an all-inactive group still gets a head', () => {
  const pinnedGroup = groupStamp('grp_pin', { name: 'pinned one', pinned: true });
  const quietGroup = groupStamp('grp_quiet', { name: 'quiet one' });
  const cards = [
    grouped('s1', pinnedGroup, { bucket: 'running' }),
    grouped('s2', pinnedGroup, { bucket: 'needs_you' }),
    grouped('s3', quietGroup, { bucket: 'inactive' }),
    grouped('s4', quietGroup, { bucket: 'inactive' }),
  ];
  const rendered = sections(cards, ['pinned', 'running', 'needs_you', 'recent']);
  const byKey = (key) => rendered.find((entry) => entry.key === key).rows.join('');
  assert.match(byKey('pinned'), /data-group-id="grp_pin"/, 'every pinned group is in the pinned section');
  assert.match(byKey('pinned'), /<div class="phone-group-body" id="phone-group-members-grp_pin">\[row s1\]\[row s2\]<\/div>/);
  assert.doesNotMatch(byKey('running'), /data-group-id="grp_pin"/);
  assert.doesNotMatch(byKey('needs_you'), /data-group-id="grp_pin"/, 'a pinned group is drawn exactly once');
  // `groupRollupBucket` knows only needs-you/running/quiet, so an all-inactive group is placed by the
  // bucket its members really carry — the Inactive section — instead of vanishing from the Recent one.
  const inactiveRows = renderer.phoneProgramRowsHtml(cards.filter((c) => c.bucket === 'inactive'),
    { itemHtml: unit, escHtml: esc, allCards: cards, bucket: 'inactive' });
  assert.equal(inactiveRows.length, 1, 'an all-inactive group still gets its head');
  assert.match(inactiveRows[0], /data-group-id="grp_quiet"/);
  assert.match(inactiveRows[0], /<span class="phone-group-chip" title="2 sessions">2 sessions<\/span>/);
  assert.match(inactiveRows[0], /id="phone-group-members-grp_quiet">\[row s3\]\[row s4\]<\/div>/);
  assert.doesNotMatch(byKey('recent'), /data-group-id="grp_quiet"/, 'and it is not ALSO drawn by the quiet section');
  // The Agents tab is one flat list: bucket 'all' draws every unpinned group once.
  const flat = renderer.phoneProgramRowsHtml(cards.filter((c) => c.pinned !== true), { itemHtml: unit, escHtml: esc, allCards: cards, bucket: 'all' });
  assert.equal(countOccurrences(flat.join(''), 'data-group-id="grp_quiet"'), 1);
  assert.doesNotMatch(flat.join(''), /data-group-id="grp_pin"/, 'Agents draws no pinned group (its own section does)');
});

/** How many times a literal appears in a rendered chunk. */
function countOccurrences(text, needle) {
  return String(text).split(needle).length - 1;
}

test('wiring: both Home and Agents hand the renderer the WHOLE list and the section name', () => {
  // The fix lives in app.js's call shape, so pin the shape itself: a future edit that drops `allCards`
  // or `bucket` silently restores the duplicate-head bug.
  assert.match(APP_SOURCE, /phoneProgramRowsHtml\(pinnedCards, \{[^}]*allCards: view\.sessions, bucket: 'pinned' \}\)/,
    'Home\'s pinned section passes the whole list + its own name');
  assert.match(APP_SOURCE, /const rowsFor = \(key\) => [^\n]*allCards: view\.sessions, bucket: key \}/,
    'Home\'s bucket sections pass the whole list + the key they were asked for');
  assert.match(APP_SOURCE, /phoneProgramRowsHtml\(cards, \{[^}]*allCards: view\.sessions, bucket: 'inactive' \}\)/,
    'the Inactive section does too, so an all-inactive group still gets a head');
  assert.match(APP_SOURCE, /phoneProgramRowsHtml\(pinned, \{[^}]*allCards: boxSessions, bucket: 'pinned' \}\)/);
  assert.match(APP_SOURCE, /phoneProgramRowsHtml\(leadCards, \{[^}]*allCards: boxSessions, bucket: 'all' \}\)/,
    'Agents draws one flat list (every unpinned group once)');
});

// ── the empty section ─────────────────────────────────────────────────────────────────────────────

test('a bucket whose every card rides in a group drawn elsewhere renders NO section', () => {
  // The renderer draws each head in exactly ONE section, so a bucket can be non-empty while it has nothing to
  // draw: all of its cards sit inside a group another section owns (here a pinned group, which only the
  // Pinned section draws). The section must then vanish -- keying it on the CARD list drew a header
  // ("Recent", "Nothing here right now.", count 0) over an empty body.
  const pinnedGroup = groupStamp('grp_pin', { name: 'pinned one', pinned: true });
  const cards = [
    grouped('s1', pinnedGroup, { bucket: 'running' }),
    grouped('s2', pinnedGroup, { bucket: 'inactive' }),
  ];
  const rendered = sections(cards, ['pinned', 'running']);
  const byKey = (key) => rendered.find((entry) => entry.key === key).rows;
  assert.deepEqual([...byKey('running')], [], 'the running section draws nothing');
  assert.equal(byKey('running').cardCount, 0, 'and counts nothing');
  assert.equal(cards.filter((c) => c.bucket === 'running').length, 1, 'although its bucket is NOT empty');
  assert.match(byKey('pinned').join(''), /data-group-id="grp_pin"/, 'the group is drawn by the section it belongs to');
  // The decision app.js makes per section, pinned to ONE line each: a section renders only when it has
  // rows to draw. This line also stamps `rows.cardCount` from the tile's own
  // number, so the decision is still `rows.length || (text && !cards.length)` and never the card
  // list (`cards`) — a bucket whose every card rides in a group drawn elsewhere has `cards.length > 0`
  // and `rows.length === 0`, and must not paint a header over an empty body. `text` (not `emptyText`),
  // because a machine's box-empty line is folded in ahead of the bucket's own empty text.
  assert.match(APP_SOURCE, /const bucketSection = \(key, emptyText\) => \{[^\n]*const rows = [^\n]*return rows\.length \|\| \(text && !cards\.length\) \? section\(key, rows, text\) : ''; \}/,
    'a bucket section is keyed on its ROWS, never on its card list');
  assert.match(APP_SOURCE, /pinnedRows\.length \? section\('Pinned', pinnedRows\) : ''/,
    'so is the Pinned section');
  assert.match(APP_SOURCE, /bucketSection\('running', 'Nothing running'\)/,
    'while an empty running bucket keeps its own empty state (tests/rendering/scenarios/mobile-home-layout.spec.js:1036)');
  assert.match(APP_SOURCE, /rows\.length \|\| pinnedRows\.length \|\| leadless/,
    'and the Agents tab keeps its own empty state for a list that draws nothing');
  // The Inactive section: no header over an empty body, and a count that matches what it draws.
  assert.match(APP_SOURCE, /const count = rows\.cardCount != null \? rows\.cardCount : cards\.length; return count \? `/,
    'the Inactive section renders nothing when it has nothing to draw — open or closed');
  assert.match(APP_SOURCE, /Inactive · \$\{count\}/,
    'and its label counts the cards it draws');
});

// ── the COLLAPSED Inactive count matches what the OPEN section would draw ─────────────────────────

test('the collapsed Inactive count equals what the open section would draw', () => {
  // The OPEN section vanishes when every card rides in a group drawn elsewhere (above); this pins
  // the same answer while the section is COLLAPSED (its shipped default). app.js used to build its rows
  // only when open and label the section from its CARD list (`cards.length`), so a bucket whose every
  // card is hoisted into a group another section draws showed a count that then vanished — and the whole
  // header disappeared — the instant the section opened. The fix builds the renderer's rows regardless of
  // open, so `rows.cardCount` (what the open section draws) labels the header and decides "render nothing".
  const pinnedGroup = groupStamp('grp_pin', { name: 'pinned one', pinned: true });
  const inactiveCards = [
    grouped('s1', pinnedGroup, { bucket: 'inactive' }),
    grouped('s2', pinnedGroup, { bucket: 'inactive' }),
  ];
  // What the OPEN Inactive section draws is the renderer's own answer: nothing — both cards ride inside
  // the pinned group, which only the Pinned section draws — and its `cardCount` is 0, while the bucket's
  // card list holds two entries.
  const openRows = renderer.phoneProgramRowsHtml(inactiveCards,
    { itemHtml: unit, escHtml: esc, allCards: inactiveCards, bucket: 'inactive' });
  assert.equal(inactiveCards.length, 2, 'the bucket is NOT empty');
  assert.equal(openRows.length, 0, 'but every card rides inside a group drawn elsewhere');
  assert.equal(openRows.cardCount, 0, 'so the open section draws and counts nothing');
  // app.js must therefore compute the count regardless of `open`, key the "render nothing" decision on
  // it (not on `open`), and label the header from that same count.
  assert.match(APP_SOURCE, /const rows = \(typeof phoneProgramRowsHtml === 'function'\)[\s\S]*?: cards\.map\(\(card\) => homeCardUnitHtml\(card, view\)\);/,
    'the rows (and their cardCount) are built whether or not the section is open');
  assert.match(APP_SOURCE, /const count = rows\.cardCount != null \? rows\.cardCount : cards\.length; return count \? `/,
    'the collapsed count and the "render nothing" decision are the renderer\'s cardCount, not the card list');
  assert.match(APP_SOURCE, /<span>Inactive · \$\{count\}<\/span>/,
    'and the header label is that same count');
  // A normal bucket (no group) still counts its cards and renders its header, collapsed or open.
  const plain = [card('p1', { bucket: 'inactive' }), card('p2', { bucket: 'inactive' })];
  const plainRows = renderer.phoneProgramRowsHtml(plain, { itemHtml: unit, escHtml: esc, allCards: plain, bucket: 'inactive' });
  assert.equal(plainRows.cardCount, 2, 'an ungrouped bucket counts every card');
  assert.equal(plainRows.length, 2, 'and draws them');
});

// ── the sheet's own edge cases ────────────────────────────────────────────────────────────────────

test('a rename that did not go through reverts the optimistic name and re-renders', async () => {
  const group = groupStamp('grp_aa11', { name: 'alpha' });
  const cards = [grouped('s1', group), grouped('s2', groupStamp('grp_aa11', { name: 'alpha' }))];
  // With no step-up, a rename is ONE authorized PUT, no passkey prompt. The one
  // QUIET non-success left is a retired private scope (the code the runner itself raises) — the write
  // did not happen, so nothing is reported and the optimistic name comes back.
  const p = phone({ cards, reply: () => httpError(409, { error: 'private_scope_changed' }) });
  p.install();
  p.instance.openGroupSheet('grp_aa11');
  p.nameInput.value = 'beta';
  const rendersBefore = p.renders.length;
  p.click(el('button', { 'data-group-rename': 'grp_aa11' }));
  assert.equal(cards[0].group.name, 'beta', 'the optimistic write is on screen while the PUT is in flight');
  await flush();
  assert.equal(cards[0].group.name, 'alpha', 'a write that did not happen reverts the name');
  assert.equal(cards[1].group.name, 'alpha', 'for every member card');
  assert.ok(p.renders.length >= rendersBefore + 2, 'and the phone re-renders (optimistic paint + revert)');
  assert.deepEqual(p.toasts, [], 'quiet: a retired scope says nothing at all');
  assert.equal(p.sheet.hidden, false, 'and the sheet stays open for a second try');
  assert.equal(p.calls.length, 1, 'exactly one PUT was attempted');
  assert.equal(p.calls[0].method, 'PUT');

  // A real refusal keeps its own reporter (a 409 is not quiet: it names the server's reason), reverts
  // the optimistic name too, and the write is NOT re-sent.
  const refusedCards = [grouped('s1', groupStamp('grp_aa11', { name: 'alpha' }))];
  const refused = phone({ cards: refusedCards, reply: () => httpError(409, { error: 'name_taken', message: 'Another group is already called that.' }) });
  refused.install();
  refused.instance.openGroupSheet('grp_aa11');
  refused.nameInput.value = 'beta';
  refused.click(el('button', { 'data-group-rename': 'grp_aa11' }));
  await flush();
  assert.equal(refused.calls.length, 1);
  assert.deepEqual(refused.toasts, ['Another group is already called that.'], 'the server\'s own words');
  assert.equal(refusedCards[0].group.name, 'alpha', 'a refused rename reverts the optimistic name too');
  assert.equal(refused.nameInput.value, 'beta', 'the sheet input keeps what the owner typed');
});

test('a name the server never saw (empty / unchanged / over-long) sends no request and no revert', async () => {
  const cards = [grouped('s1', groupStamp('grp_aa11', { name: 'alpha' }))];
  const p = phone({ cards, reply: () => ({ ok: true }) });
  p.install();
  p.instance.openGroupSheet('grp_aa11');
  for (const value of ['alpha', '   ', 'x'.repeat(81)]) {
    p.nameInput.value = value;
    p.click(el('button', { 'data-group-rename': 'grp_aa11' }));
    await flush();
  }
  assert.equal(p.calls.length, 0, 'nothing left the phone');
  assert.equal(cards[0].group.name, 'alpha', 'and the name the phone shows never moved');
});

test('a second tap while a write is in flight does nothing — one tap, one request', async () => {
  const gate = deferred();
  let seen = 0;
  const cards = [grouped('s1', groupStamp('grp_aa11'))];
  const p = phone({
    cards,
    reply: () => { seen += 1; return seen === 1 ? gate.promise : { ok: true, body: { repinned: [] } }; },
  });
  p.install();
  const ungroupButton = el('button', { 'data-group-ungroup': 'grp_aa11' });
  p.click(ungroupButton);
  p.click(ungroupButton); // the second tap of a double tap, while the first write is still in flight
  p.click(ungroupButton);
  assert.equal(p.calls.length, 1, 'ONE request for a triple tap');
  assert.equal(p.calls[0].method, 'DELETE');
  gate.resolve({ repinned: ['s1'] });
  await flush();
  assert.equal(p.toasts.length, 1, 'the ONE write reported its outcome');
  assert.equal(cards[0].group, undefined, 'and the group was dissolved');
  // The guard RELEASES when the write settles: the next tap is served again (a stuck guard would make
  // the sheet unusable after one action).
  p.click(el('button', { 'data-group-ungroup': 'grp_bb22' }));
  await flush();
  assert.equal(p.calls.length, 2, 'the guard released; the next action writes');
  assert.equal(p.calls[1].path, '/api/session-groups/grp_bb22');
});

test('an action whose session (or group) has gone reports it and closes the sheet', async () => {
  const cards = [grouped('s1', groupStamp('grp_aa11', { name: 'alpha' }))];
  const p = phone({ cards, reply: () => ({ ok: true }) });
  p.install();
  assert.equal(p.instance.openSessionSheet('s1'), true, 'the sheet opens on the session that was there');
  const rendersBefore = p.renders.length;
  cards.length = 0; // the live frame dropped the session while the sheet was open
  p.click(el('button', { 'data-group-new': 's1' }));
  await flush();
  assert.equal(p.calls.length, 0, 'a tap the phone cannot serve sends NOTHING');
  assert.equal(p.toasts.length, 1, 'and is REPORTED, never a silent no-op');
  assert.match(p.toasts[0], /no longer on this phone/);
  assert.equal(p.sheet.hidden, true, 'the dead sheet closes with it');
  assert.ok(p.renders.length > rendersBefore, 'and the phone re-renders');

  // The group side of the same case: the group row went, so Rename reports instead of PUTting.
  const groupCards = [grouped('s1', groupStamp('grp_aa11', { name: 'alpha' }))];
  const q = phone({ cards: groupCards, reply: () => ({ ok: true }) });
  q.install();
  q.instance.openGroupSheet('grp_aa11');
  q.nameInput.value = 'beta';
  groupCards.length = 0;
  q.click(el('button', { 'data-group-rename': 'grp_aa11' }));
  await flush();
  assert.equal(q.calls.length, 0, 'no PUT for a group the frame no longer carries');
  assert.deepEqual(q.toasts, ['This group is no longer on this phone.']);
  assert.equal(q.sheet.hidden, true);
});

test('the app repaints the open sheet on every re-render, and the sheet repaints from live state', () => {
  const cards = [grouped('s1', groupStamp('grp_aa11', { name: 'alpha' })), grouped('s2', groupStamp('grp_aa11', { name: 'alpha' }))];
  const p = phone({ cards });
  p.install();
  // The module publishes its painter on the page global, and app.js's own render() calls it: the sheet's
  // node sits OUTSIDE `#status-body`, so no tab render touches it.
  assert.equal(typeof p.module.paint, 'function', 'the page global carries the painter');
  assert.equal(p.module.paint, p.instance.paintSheet);
  assert.match(APP_SOURCE, /globalThis\.CTMMobileSessionGroups\?\.paint\?\.\(\)/,
    'app.js calls it on every render');
  p.module.paint();
  assert.equal(p.sheet.hidden, true, 'a closed sheet is never woken by a repaint');
  assert.equal(p.sheetBody.innerHTML, '', 'and paints nothing');
  p.instance.openGroupSheet('grp_aa11');
  assert.match(p.sheetBody.innerHTML, /data-group-rename="grp_aa11"/);
  // A frame that arrives while the sheet is open: the painter redraws from the CURRENT cards.
  cards[0].group = groupStamp('grp_aa11', { name: 'renamed on the Mac' });
  cards[1].group = cards[0].group;
  p.module.paint();
  assert.match(p.sheetBody.innerHTML, /value="renamed on the Mac"/, 'the open sheet follows the live state');
});

test('opening moves focus into the dialog, closing hands it back, Escape dismisses', () => {
  const cards = [card('s1')];
  const p = phone({ cards });
  p.install();
  p.key({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(p.sheet.hidden, true, 'Escape with no sheet up is inert');
  const trigger = p.row('s1');
  p.document.activeElement = trigger;
  p.longPress('s1');
  assert.equal(p.sheet.hidden, false);
  assert.equal(p.closeControl.focused, 1, 'the dialog takes focus (its first control)');
  p.key({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(p.sheet.hidden, true, 'Escape closes the sheet');
  assert.equal(trigger.focused, 1, 'focus returns to the row the long press came from');
  // The × control does the same, so a pointer close never strands focus on a hidden dialog.
  p.document.activeElement = trigger;
  p.longPress('s1');
  p.click(p.closeControl);
  assert.equal(p.sheet.hidden, true);
  assert.equal(trigger.focused, 2, 'the × hands focus back too');
  p.key({ key: 'Enter' });
  assert.equal(p.sheet.hidden, true, 'and only Escape dismisses: another key is inert');
});

// ── one membership reader ─────────────────────────────────────────────────────────────────────────

test('the sheet reads membership through the shared rule\'s own stamp reader', () => {
  const sessionGroups = require('../public/m/session-groups');
  // A card carrying BOTH shapes: the rule prefers `meta.group`, so this is the one the phone lists by.
  const both = { id: 's1', bucket: 'recent', group: { id: 'grp_card', name: 'from the row' }, meta: { group: { id: 'grp_meta', name: 'from meta' } } };
  assert.equal(userGroups.rowGroupStamp(both).id, 'grp_meta', 'the rule prefers meta.group');
  assert.equal(sessionGroups.cardGroup(both).id, 'grp_meta', 'and so does the sheet\'s reader');
  // Both readers must name the same group for every card, or a group's members and its sheet disagree.
  const rows = [both, { id: 's2', meta: { group: { id: 'grp_meta' } } }, { id: 's3' }];
  const grouped = userGroups.groupByUserGroup(rows, {});
  assert.deepEqual(grouped.groups.map((group) => group.id), ['grp_meta']);
  assert.deepEqual(grouped.groups[0].members.map((row) => sessionGroups.cardGroup(row) ? sessionGroups.cardGroup(row).id : ''), ['grp_meta', 'grp_meta'],
    'every member the rule groups is a member the sheet\'s reader agrees with');
  assert.equal(sessionGroups.cardGroup({ id: 's3' }), null);
  assert.equal(sessionGroups.cardGroup(null), null);
  // The delegation is the fix: the reader is the rule\'s, not a second copy of the precedence.
  assert.match(ACTIONS_SOURCE, /rowGroupStamp: typeof g\.rowGroupStamp === 'function' \? g\.rowGroupStamp : null/);
  assert.match(ACTIONS_SOURCE, /const read = rule && typeof rule\.rowGroupStamp === 'function' \? rule\.rowGroupStamp : null;/);
});

test('the module never reaches past its caller — no api()/fetch() path literal, no second route table', () => {
  // tests/phone-session-verb-coverage.test.js reads `/api/session…` handed to a callee named api/fetch
  // as a phone VERB on a session id. A group write names a GROUP, so this module names its
  // transport `request` — and must keep doing so.
  assert.match(ACTIONS_SOURCE, /const request = typeof d\.request === 'function' \? d\.request : null;/);
  assert.doesNotMatch(ACTIONS_SOURCE, /\bapi\(\s*['"]\/api\//, 'no path literal is handed to api()');
  assert.doesNotMatch(ACTIONS_SOURCE, /\bfetch\(\s*['"]\/api\//, 'nor to fetch()');
  // One route table: the seven routes the desktop's public/js/session-group-actions.js calls, one each.
  assert.ok(ACTIONS_SOURCE.includes("const GROUPS_API = '/api/session-groups';"), 'the exact collection route');
  for (const fragment of ["'/members'", "'/close'", "'/leave'"]) {
    assert.ok(ACTIONS_SOURCE.includes(fragment), `the module calls ${fragment}`);
  }
  for (const method of ["method: 'POST'", "method: 'PUT'", "method: 'DELETE'"]) {
    assert.ok(ACTIONS_SOURCE.includes(method), `the module writes with ${method}`);
  }
});

test('a phone row whose payload has no titleView renders its stored title, never its id', () => {
  // The phone's home list comes from /api/sessions/standup, whose cards carry no `titleView` and no
  // first human message. legacyTitleView is then the only reader — and it must fall back to the card's
  // own stored title rather than '' (which made every row render `card.id`).
  const { titleView } = require('../public/m/session-row');
  const standupCard = { id: '9e9e0003-0000-4000-8000-000000000003', title: 'Claude Code: ~/src/project', bucket: 'recent' };
  const view = titleView.legacyTitleView(standupCard);
  assert.strictEqual(view.source, 'default');
  assert.strictEqual(view.rank, 10);
  assert.strictEqual(titleView.titleViewText(view), 'Claude Code: ~/src/project');
  // A card that DOES carry a first human message is unchanged: the message still wins over the title.
  const withFirst = titleView.legacyTitleView({ id: 'x', title: 'label', firstMessage: 'Explain a spinlock' });
  assert.strictEqual(titleView.titleViewText(withFirst), 'Explain a spinlock');
  // A payload `titleView` still wins outright, so the desktop-derived view is never overridden.
  const payloadView = { text: 'AI name', base: 'AI name', prefix: '', source: 'ai_title', rank: 20, fallback: '' };
  assert.strictEqual(titleView.titleViewText(payloadView), 'AI name');
  // And the row markup itself carries the title, not the id.
  const deps = {
    cardBucket: (c) => c.bucket || 'recent',
    state: { activeSession: null }, verdictChipForCard: () => '', projectLeaf: () => '',
    relativeAgeText: () => '', RAIL_FOR_BUCKET: { recent: 'recent' }, cardModelChip: () => '',
    phoneMachineChip: () => '', sessionDiffMark: () => '', sessionLandingMark: () => '',
    renderHomeSearchMatch: () => '', esc, pinButton: () => '',
  };
  const html = require('../public/m/session-row').createSessionRow(deps)(standupCard, {});
  assert.match(html, /<span class="session-title"><span class="session-title-text">Claude Code: ~\/src\/project<\/span><\/span>/, 'the row names the session');
  assert.ok(!phoneRowTitle(html).startsWith('9e9e0003'), 'and never the raw session id');
  const titledRow = require('../public/m/session-row').createSessionRow(deps)({ id: 'x', bucket: 'recent', title: 'label', titleView: payloadView }, {});
  assert.match(titledRow, /<span class="session-title-text">AI name<\/span>/, 'a payload titleView wins in the row markup');
});

// ── the phone shows the desktop's title ────────────────────────────────────────────────────
//
// The Mac's Recent row named the lane session ("lane-proof: Fix the widget regression") and the
// phone's row read shorter. The phone's list
// runs its rows through the program-group layer (public/js/core/program-group-render.js#
// relabelProgramRowHtml -> programRowLabel), which strips a leading `<lane>: ` — the prefix
// the server writes into `titleView.text` — so a phone row carrying a program stamp rendered
// `titleView.base` where the desktop renders `titleView.text`. These two tests pin the ONE string.

/** The row's rendered title text, read off the row markup whatever element carries it. */
function phoneRowTitle(html) {
  const source = String(html);
  const start = source.indexOf('<span class="session-title"');
  if (start === -1) return null;
  const end = source.indexOf('</span>', start);
  if (end === -1) return null;
  return source.slice(start, end).replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

/** A test realm carrying the REAL desktop title module — and the desktop row reader sliced out of
 * public/index.html — so the phone is compared with the Mac's own code, not a second copy of it. */
function desktopTitleReader() {
  const indexSource = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const start = indexSource.indexOf('function sessionDisplayText(');
  assert.ok(start > 0, 'sessionDisplayText is in public/index.html');
  const end = indexSource.indexOf('\nfunction ', start + 1);
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-selectors.js'), 'utf8'), sandbox, { filename: 'session-selectors.js' });
  vm.runInContext(indexSource.slice(start, end === -1 ? undefined : end), sandbox, { filename: 'index.html#sessionDisplayText' });
  return sandbox;
}

const ROW_DEPS = {
  cardBucket: (card0) => card0.bucket || 'recent',
  state: { activeSession: null },
  verdictChipForCard: () => '',
  projectLeaf: () => '',
  relativeAgeText: () => '',
  RAIL_FOR_BUCKET: { recent: 'recent' },
  cardModelChip: () => '',
  phoneMachineChip: () => '',
  sessionDiffMark: () => '',
  sessionLandingMark: () => '',
  renderHomeSearchMatch: () => '',
  esc,
  pinButton: () => '',
};

test('a lane member renders the desktop\'s own titleViewText in the row AND the detail header', () => {
  const desktop = desktopTitleReader();
  // A lane worker: the server resolved rank-40 `text` with the lane prefix,
  // and `base` — what the phone used to print — is that prefix stripped once.
  const laneCard = {
    id: 'lane-1', bucket: 'recent', title: 'lane-proof: Fix the widget regression', titleSource: 'program',
    program: { id: 'prg_1', label: 'spinlock explanation', role: 'worker', lane: 'lane-proof' },
    titleView: {
      text: 'lane-proof: Fix the widget regression', base: 'Fix the widget regression',
      prefix: 'lane-proof: ', source: 'program', rank: 40, fallback: '',
    },
  };
  const want = desktop.titleViewText(laneCard.titleView, { showTitles: true });
  assert.equal(want, 'lane-proof: Fix the widget regression', 'the desktop reads the payload titleView');
  assert.equal(desktop.sessionDisplayText(laneCard, true, '(empty session)'), want, 'and its row fallback is not reached');

  const rowApi = require('../public/m/session-row');
  const rowHtml = rowApi.createSessionRow(ROW_DEPS)(laneCard, {});
  assert.equal(phoneRowTitle(rowHtml), want, 'the phone row renders the desktop string');
  assert.equal(rowApi.titleView.detailHeaderTitle(laneCard), want, 'so does the phone detail header');

  // …and the program-group layer must not re-derive it: the same row, laid under its program's head,
  // still carries the desktop's string (the strip that produced `base` never matches this span).
  const groupedHtml = renderer.phoneProgramRowsHtml([laneCard], {
    itemHtml: (card0) => rowApi.createSessionRow(ROW_DEPS)(card0, {}), escHtml: esc, allCards: [laneCard], bucket: 'recent',
  }).join('');
  assert.equal(phoneRowTitle(groupedHtml), want, 'the group layer keeps the desktop string, prefix and all');
  assert.ok(!/class="session-title"[^>]*title="/.test(groupedHtml),
    'the row is never relabelled (a relabelled span would carry the stripped text as its title attribute)');
});

test('a card with no title yet renders the desktop\'s empty-session text, never its id', () => {
  const desktop = desktopTitleReader();
  const rowApi = require('../public/m/session-row');
  assert.equal(rowApi.titleView.EMPTY_SESSION_TEXT, '(empty session)',
    'the ONE empty-session string, the desktop row renderer\'s own fallback');
  const bare = {
    id: '9e9e0003-0000-4000-8000-000000000003', bucket: 'recent', title: '', titleSource: '',
    titleView: { text: '', base: '', prefix: '', source: '', rank: 0, fallback: '' },
  };
  const want = desktop.sessionDisplayText(bare, true, rowApi.titleView.EMPTY_SESSION_TEXT);
  assert.equal(want, '(empty session)', 'the Mac names the unnamed session "(empty session)"');
  const html = rowApi.createSessionRow(ROW_DEPS)(bare, {});
  assert.equal(phoneRowTitle(html), want, 'the phone row renders the same text');
  assert.ok(!phoneRowTitle(html).startsWith('9e9e0003'), 'and never the raw session id');
  assert.equal(rowApi.titleView.detailHeaderTitle(bare), want, 'the detail header too');
  // A card with no titleView AND no legacy title/AI/first-message fields is the same case.
  assert.equal(rowApi.titleView.detailHeaderTitle({ id: '9e9e0004-0000-4000-8000-000000000004' }), want);
  assert.equal(phoneRowTitle(rowApi.createSessionRow(ROW_DEPS)({ id: '9e9e0004-0000-4000-8000-000000000004', bucket: 'recent' }, {})), want);
  // Unchanged: with titles off, an AI/default name still falls back to the first human message.
  const aiCard = { id: 'ai-1', bucket: 'recent', titleView: { text: 'AI name', base: 'AI name', prefix: '', source: 'ai_title', rank: 20, fallback: 'Explain a spinlock.' } };
  assert.equal(desktop.titleViewText(aiCard.titleView, { showTitles: false }), 'Explain a spinlock.');
  assert.equal(rowApi.titleView.titleViewText(aiCard.titleView, { showTitles: false }), 'Explain a spinlock.');
});

// ── A needs-you row is one per session, but its
// line names how many ASKS that session holds ("· 2 asks") — read off the phone's own already-fetched
// set, so the row can never disagree with the NEEDS YOU header above it or the pill.
test('a needs-you row says "· 2 asks" when the session holds two, and stays bare at one', () => {
  const deps = {
    cardBucket: (c) => c.bucket || 'recent',
    state: { activeSession: null },
    verdictChipForCard: () => '',
    projectLeaf: () => '',
    relativeAgeText: () => '',
    RAIL_FOR_BUCKET: { needs_you: 'needs_user' },
    cardModelChip: () => '',
    phoneMachineChip: () => '',
    sessionDiffMark: () => '',
    sessionLandingMark: () => '',
    renderHomeSearchMatch: () => '',
    esc,
    pinButton: () => '',
  };
  const row = require('../public/m/session-row').createSessionRow(deps);
  const card = { id: 's_ask', bucket: 'needs_you', status: 'waiting_input', title: 'Ask session' };
  const prev = globalThis.CtmPhoneOwnerAsks;
  try {
    globalThis.CtmPhoneOwnerAsks = {
      askCountForSession: (id) => (id === 's_ask' ? 2 : 1),
      oldestAskForSession: () => ({ kind: 'question', title: 'Which arm?' }),
    };
    assert.match(row(card, {}), /Question: Which arm\? · 2 asks<\/span>/, 'two asks are named on the row');
    globalThis.CtmPhoneOwnerAsks = {
      askCountForSession: () => 1,
      oldestAskForSession: () => ({ kind: 'question', title: 'Which arm?' }),
    };
    assert.doesNotMatch(row(card, {}), /1 ask/, 'a single ask leaves the line bare — never "1 ask"');
    assert.match(row(card, {}), /Question: Which arm\?<\/span>/, 'and keeps the plain why-line');
  } finally {
    if (prev === undefined) delete globalThis.CtmPhoneOwnerAsks; else globalThis.CtmPhoneOwnerAsks = prev;
  }
});
