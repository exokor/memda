'use strict';
// The phone's super-agent program groups are COLLAPSED by default, and the user's own open/close choice survives a re-render.
//
// The state lives in public/m/program-collapse.js; the markup rule it feeds lives in
// public/js/core/program-group-render.js (`phoneProgramRowsHtml`). This spec pins both halves:
//   * the pure store (parse/serialize, in-memory fallback, a storage that throws);
//   * the ONE capturing `toggle` listener (`toggle` does not bubble, so a bubbling listener would
//     never fire);
//   * the renderer's three rules: an `expandedProgramIds` set is the phone's opt-in rule, the legacy
//     `collapsedProgramIds` rule still works, and the bare call keeps its pre-change default (the
//     desktop Recent list's `recentProgramRowsHtml` reads through the same module).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'm', 'program-collapse.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');
const collapse = require('../public/m/program-collapse');
const renderer = require('../public/js/core/program-group-render');
const APP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');

/** The app's own escaper's contract, reduced to what these modules must route every value through. */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A recording storage (the browser shape), plus the two shapes that must not break the page. */
function memoryStorage(initial) {
  const map = new Map(initial ? Object.entries(initial) : []);
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(String(key), String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

const throwingStorage = {
  getItem() { throw new Error('denied'); },
  setItem() { throw new Error('quota'); },
  removeItem() { throw new Error('denied'); },
};

// node's own globalThis.localStorage: an object with no getItem at all. A capability test, not a
// try/catch, is what keeps this shape from being mistaken for a working store.
const methodlessStorage = { length: 0 };

/** The module as a page sees it: one classic script into a realm that only has `window`. */
function loadAsClassicScript(options = {}) {
  const listeners = [];
  const sandbox = { console };
  sandbox.window = sandbox;
  if (options.localStorage !== undefined) sandbox.localStorage = options.localStorage;
  sandbox.document = {
    addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
  };
  vm.runInContext(SOURCE, vm.createContext(sandbox), { filename: 'program-collapse.js' });
  return { api: sandbox.CTMProgramCollapse, listeners };
}

function fakeDetail(id, open) {
  return {
    tagName: 'DETAILS',
    classList: { contains: (name) => name === 'phone-program' },
    dataset: { programId: id },
    open,
  };
}

function phoneCard(id, label) {
  return { id: `card-${id}`, program: { id, label, role: 'em' } };
}

const phoneUnit = (card) => `<div data-row="${card.id}"></div>`;

test('public/m/program-collapse.js attaches window.CTMProgramCollapse as a classic script', () => {
  assert.ok(fs.existsSync(MODULE_PATH), 'public/m/program-collapse.js exists');
  const { api } = loadAsClassicScript();
  assert.equal(typeof api, 'object', 'the script defines the page global');
  for (const name of ['parseOpenIds', 'serializeOpenIds', 'createStore', 'install', 'openIds']) {
    assert.equal(typeof api[name], 'function', `${name} is exported`);
  }
  assert.equal(api.STORAGE_KEY, 'ctm.mobile.openPrograms', 'ONE key carries the open ids');
});

test('parseOpenIds accepts only a JSON array of non-empty strings; serializeOpenIds is its exact inverse', () => {
  assert.deepEqual(collapse.parseOpenIds(null), []);
  assert.deepEqual(collapse.parseOpenIds(''), []);
  assert.deepEqual(collapse.parseOpenIds('not json'), []);
  assert.deepEqual(collapse.parseOpenIds('{"a":1}'), []);
  assert.deepEqual(collapse.parseOpenIds('[1,"",null,"p1"]'), ['p1']);
  assert.deepEqual(collapse.parseOpenIds('["p1","p1","p2"]'), ['p1', 'p2'], 'de-duplicated, in order');
  assert.equal(collapse.serializeOpenIds(new Set(['p1', 'p2'])), '["p1","p2"]');
  assert.equal(collapse.serializeOpenIds([]), '[]');
  assert.equal(collapse.serializeOpenIds(undefined), '[]');
  assert.deepEqual(collapse.parseOpenIds(collapse.serializeOpenIds(['a&b', ''])), ['a&b']);
});

test('the store reads what it wrote, and remembers in memory when storage refuses', () => {
  const storage = memoryStorage();
  const store = collapse.createStore({ storage });
  assert.deepEqual([...store.openIds()], [], 'no stored state starts with nothing open');
  assert.equal(store.isOpen('p1'), false);

  assert.deepEqual([...store.setOpen('p1', true)], ['p1'], 'opening returns the new state');
  assert.equal(storage.getItem(collapse.STORAGE_KEY), '["p1"]', 'and writes it through');
  assert.equal(store.isOpen('p1'), true);
  // A re-render reads a SECOND store over the same storage: the choice survives.
  assert.deepEqual([...collapse.createStore({ storage }).openIds()], ['p1']);

  assert.deepEqual([...store.setOpen('p1', false)], [], 'closing drops it again');
  assert.equal(storage.getItem(collapse.STORAGE_KEY), '[]');
  assert.equal(store.setOpen('', true).size, 0, 'a group with no id is never remembered');

  // A throwing storage is never fatal, and the ids live in memory for the rest of the session.
  const denied = collapse.createStore({ storage: throwingStorage });
  assert.deepEqual([...denied.openIds()], [], 'an unreadable storage is simply no remembered state');
  assert.deepEqual([...denied.setOpen('p1', true)], ['p1'], 'the open group is still honoured');
  assert.equal(denied.isOpen('p1'), true);
  // An explicitly unusable storage is null, never a silent fallback to the ambient one.
  assert.equal(collapse.createStore({ storage: methodlessStorage }).storage, null);
  assert.equal(collapse.createStore({ storage: null }).storage, null);
});

test('the capturing toggle listener records what the DOM did, and installs once per host', () => {
  const storage = memoryStorage();
  const { api, listeners } = loadAsClassicScript({ localStorage: storage });
  const host = { addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }) };
  assert.equal(listeners.length, 1, 'the script installs itself on document at load (see the next test)');

  assert.equal(api.install(host), true);
  assert.equal(api.install(host), false, 'a second install on the same host is a no-op');
  assert.equal(listeners.length, 2, 'exactly ONE listener per host');
  const entry = listeners[1];
  assert.equal(entry.type, 'toggle');
  assert.equal(entry.capture, true, 'capturing: `toggle` does not bubble');

  entry.fn({ target: fakeDetail('p1', true) });
  assert.deepEqual(JSON.parse(storage.getItem(api.STORAGE_KEY)), ['p1'], 'opening is remembered');
  entry.fn({ target: { tagName: 'DIV', classList: { contains: () => false } } });
  assert.deepEqual(JSON.parse(storage.getItem(api.STORAGE_KEY)), ['p1'], 'a non-group target writes nothing');
  entry.fn({ target: fakeDetail('p1', false) });
  assert.deepEqual(JSON.parse(storage.getItem(api.STORAGE_KEY)), [], 'closing is remembered too');
  // The document listener the page relies on writes the same store (one implementation).
  listeners[0].fn({ target: fakeDetail('p2', true) });
  assert.deepEqual(JSON.parse(storage.getItem(api.STORAGE_KEY)), ['p2']);
  assert.equal(api.install(), false, 'document already carries its listener');
});

test('the phone document installs itself on load — the page calls nothing to make this work', () => {
  const storage = memoryStorage();
  const { listeners } = loadAsClassicScript({ localStorage: storage });
  assert.deepEqual(listeners.map((entry) => `${entry.type}:${entry.capture}`), ['toggle:true']);
});

test('with an empty expanded set (no stored state) every phone group renders WITHOUT open', () => {
  const cards = [phoneCard('p1', 'oss'), phoneCard('p2', 'queue')];
  const rows = renderer.phoneProgramRowsHtml(cards, { itemHtml: phoneUnit, expandedProgramIds: new Set() });
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.doesNotMatch(row, / open>/, 'a group is collapsed unless the set names it');
    assert.doesNotMatch(row, /open="false"/, 'open="false" would still be open (MDN)');
  }
  // app.js's four call sites must pass it, or the phone would keep the all-open default.
  const wired = APP_SOURCE.match(/expandedProgramIds:/g) || [];
  assert.equal(wired.length, 4, 'the phone passes expandedProgramIds at all four program-row call sites');
});

test('opening persists across a re-render, closing persists too, and collapsedProgramIds still works', () => {
  const cards = [phoneCard('p1', 'oss')];
  const store = collapse.createStore({ storage: memoryStorage() });
  const draw = () => renderer.phoneProgramRowsHtml(cards, { itemHtml: phoneUnit, expandedProgramIds: store.openIds() })[0];

  assert.doesNotMatch(draw(), / open>/, 'starts collapsed');
  store.setOpen('p1', true);
  assert.match(draw(), / open>/, 'a re-render keeps the group the user opened open');
  store.setOpen('p1', false);
  assert.doesNotMatch(draw(), / open>/, 'and keeps a group the user closed closed');

  // The legacy option keeps its own rule for the callers that already pass it.
  const collapsed = renderer.phoneProgramRowsHtml(cards, { itemHtml: phoneUnit, collapsedProgramIds: new Set(['p1']) })[0];
  assert.doesNotMatch(collapsed, / open>/);
  const notCollapsed = renderer.phoneProgramRowsHtml(cards, { itemHtml: phoneUnit, collapsedProgramIds: new Set(['other']) })[0];
  assert.match(notCollapsed, / open>/, 'an unlisted id stays open under the legacy rule');
});

test('the bare call keeps the pre-change default, and the desktop Recent list is untouched', () => {
  const cards = [phoneCard('p1', 'oss')];
  assert.match(renderer.phoneProgramRowsHtml(cards, { itemHtml: phoneUnit })[0], / open>/,
    'the bare phone call is unchanged (the existing program-group spec pins this)');
  const recent = renderer.recentProgramRowsHtml(cards, { itemHtml: phoneUnit, escHtml: esc });
  assert.match(recent, /class="recent-program"/);
  assert.match(recent, / open>/, 'the desktop Recent list default is unchanged');
  const recentCollapsed = renderer.recentProgramRowsHtml(cards, {
    itemHtml: phoneUnit, escHtml: esc, collapsedProgramIds: new Set(['p1']),
  });
  assert.doesNotMatch(recentCollapsed, / open>/, 'and its collapsedProgramIds rule is unchanged');
});

// --- the EM row of a collapsed program ---------
//
// A COLLAPSED phone program group must still show its EM (main) session: `phoneProgramRowsHtml` draws
// the EM card's row as a sibling of the `<details>` and leaves it OUT of the body (never repeated).
// An earlier version put it IMMEDIATELY BEFORE the `<details>`; it now sits AFTER the head, in
// `.phone-program-em-outside` — with several adjacent collapsed programs the "before" order made each EM
// land under the PREVIOUS program's head — the misplacement the after-head order removes. While OPEN the
// EM stays the first body row — the earlier bytes, byte for byte. The door to an EM that lives elsewhere moves into the same after-head wrapper, so a folded
// program still offers the way in. The DESKTOP Recent rendering is untouched.

const countIn = (text, needle) => String(text).split(needle).length - 1;

/** A program-stamped card whose row id and program role this spec picks: `progCard('tl-1', 'tl')`. */
const progCard = (rowId, role, programId = 'prg', label = 'oss manager (box-a)', extra = {}) => (
  { id: rowId, agentRole: '', parentId: '', program: { id: programId, label, role, ...extra } });

test('a collapsed program draws its EM row OUTSIDE and AFTER the <details>, dropped from the body', () => {
  const out = renderer.phoneProgramRowsHtml([progCard('em-box-a', 'em'), progCard('tl-sync', 'tl')],
    { itemHtml: phoneUnit, expandedProgramIds: new Set() });
  assert.strictEqual(out.length, 1, 'one array entry per program head (the EM row rides with its head)');
  const html = out[0];
  assert.ok(html.indexOf('<details') < html.indexOf('data-row="em-box-a"'), 'the EM row is OUTSIDE, after the <details>');
  assert.ok(html.indexOf('data-row="tl-sync"') < html.indexOf('</details>'), 'the TL stays inside the fold');
  assert.ok(html.includes(`</details><div class="phone-program-em-outside" data-program-em-of="prg">`),
    'the EM rides in the after-head wrapper');
  assert.strictEqual(countIn(html, 'data-row="em-box-a"'), 1, 'the EM is never repeated inside');
  assert.doesNotMatch(html, / open>/, 'the group is still collapsed');
});

test('an open program keeps the EM as its first body row, exactly once', () => {
  const out = renderer.phoneProgramRowsHtml([progCard('em-box-a', 'em'), progCard('tl-sync', 'tl')],
    { itemHtml: phoneUnit, expandedProgramIds: new Set(['prg']) });
  const html = out[0];
  assert.match(html, /^<details class="phone-program" data-program-id="prg"[^>]* open>/);
  assert.strictEqual(countIn(html, 'data-row="em-box-a"'), 1, 'the EM appears exactly once');
  assert.ok(html.indexOf('<details') < html.indexOf('data-row="em-box-a"'), 'and it is inside the open <details>');
  assert.ok(html.indexOf('data-row="em-box-a"') < html.indexOf('data-row="tl-sync"'), 'EM first, then the TL');
});

test('a collapsed program whose EM is elsewhere puts the door in the after-head wrapper', () => {
  const tl = progCard('tl', 'tl', 'prg', 'oss', { emSessionId: 'em-x' });
  const collapsed = renderer.phoneProgramRowsHtml([tl], { itemHtml: phoneUnit, expandedProgramIds: new Set() })[0];
  assert.strictEqual(countIn(collapsed, 'phone-program-em-door'), 1, 'exactly one door');
  assert.ok(collapsed.indexOf('<details') < collapsed.indexOf('phone-program-em-door'), 'reachable while folded, after the head');
  assert.ok(collapsed.includes(`</details><div class="phone-program-em-outside" data-program-em-of="prg">`),
    'the door rides in the after-head wrapper');
  // OPEN: the door stays the first thing in the body, after </summary> — the earlier bytes.
  const open = renderer.phoneProgramRowsHtml([tl], { itemHtml: phoneUnit, expandedProgramIds: new Set(['prg']) })[0];
  assert.ok(open.includes('</summary><button type="button" class="phone-program-em-door"'), 'open: door inside');
});

test('the desktop Recent rendering is untouched by the outside EM row (EM stays inside a collapsed head)', () => {
  const html = renderer.recentProgramRowsHtml([progCard('em-box-a', 'em'), progCard('tl-sync', 'tl')],
    { itemHtml: phoneUnit, escHtml: esc, collapsedProgramIds: new Set(['prg']) });
  assert.match(html, /^<details class="recent-program" data-program-id="prg"/);
  assert.doesNotMatch(html, / open>/, 'the desktop collapsed rule is unchanged');
  assert.ok(html.indexOf('<details') < html.indexOf('data-row="em-box-a"'), 'the EM stays INSIDE the desktop head');
  assert.strictEqual(countIn(html, 'data-row="em-box-a"'), 1);
});
