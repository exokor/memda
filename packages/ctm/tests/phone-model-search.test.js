'use strict';

// @test-inputs: ../public/js/model-search.js ../public/m/model-sheet.js ../public/m/app.js

// The phone's two model surfaces stop substring-matching and call the ONE matcher.
//
//   The sheet's list for "deepseek flash" contains the DeepSeek v4.1 Flash row (the plain
//          lowercase substring matched nothing — "DeepSeek v4.1 Flash deepseek-v4p1-flash …" has no
//          "deepseek flash" run in it)
//   A row is keyed by model identity, so a catalog re-order between paint and tap commits the
//          row the owner tapped, not whatever now sits at the old array index
//   A read-only (Gemini) tab hides search/list/count; the shared chrome() reset clears them
//          again, so the Memda picker that reuses the same DOM opens with a visible list
//
// The three sources are loaded the way the phone page loads them: model-search.js publishes
// window.CtmModelSearch first, then model-sheet.js is a classic script over the same DOM. Its
// matcher plumbing lives in model-sheet.js and is reached through window.CtmPhoneModelSheet (the
// object public/m/app.js calls one-line); app.js itself is only read as text, to prove it wires the
// module and carries no filter of its own (its file is frozen by the size ratchet).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '..', 'public');
const SEARCH_SOURCE = fs.readFileSync(path.join(PUBLIC, 'js', 'model-search.js'), 'utf8');
const SHEET_SOURCE = fs.readFileSync(path.join(PUBLIC, 'm', 'model-sheet.js'), 'utf8');
const APP_SOURCE = fs.readFileSync(path.join(PUBLIC, 'm', 'app.js'), 'utf8');

// ── the fake DOM (only what model-sheet.js touches) ─────────────────────────────────────────────
function classListOf(node) {
  const list = () => String(node.className || '').split(/\s+/).filter(Boolean);
  return {
    contains: (name) => list().includes(name),
    add(name) { if (!list().includes(name)) node.className = list().concat(name).join(' '); },
    remove(name) { node.className = list().filter((x) => x !== name).join(' '); },
    toggle(name, force) {
      const on = force === undefined ? !list().includes(name) : !!force;
      if (on) this.add(name); else this.remove(name);
      return on;
    },
  };
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = Object.create(null);
    this.dataset = Object.create(null);
    this.listeners = [];
    this.className = '';
    this.id = '';
    this.type = '';
    this.title = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.scrollTop = 0;
    this._text = '';
  }
  get classList() { return classListOf(this); }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(value) { this.children = []; this._text = String(value == null ? '' : value); }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  insertBefore(child, ref) {
    const index = this.children.indexOf(ref);
    if (index < 0) this.children.push(child); else this.children.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  addEventListener(type, fn) { this.listeners.push({ type, fn }); }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(selector) {
    const wanted = String(selector).replace(/^\./, '');
    return this.all().filter((n) => String(n.className || '').split(/\s+/).includes(wanted));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  byClass(name) { return this.all().filter((n) => n.classList.contains(name)); }
  byRole(role) { return this.all().filter((n) => n.getAttribute('role') === role); }
  click() {
    for (const listener of this.listeners.slice()) {
      if (listener.type === 'click') listener.fn({ target: this, stopPropagation() {} });
    }
  }
  scrollIntoView() {}
}

const SHEET_IDS = [
  'model-picker-title', 'model-picker-current', 'model-picker-tabs', 'model-picker-count',
  'model-picker-search', 'model-picker-list', 'model-picker-detail', 'model-picker-error',
  'model-picker-actions',
];

// The phone sheet over the REAL model-search.js + model-sheet.js, exactly as public/m/index.html
// loads them (both classic scripts into one realm).
function sheetEnv() {
  const els = Object.create(null);
  const doc = { createElement: (tag) => new FakeNode(tag), getElementById: (id) => els[id] || null };
  const wrapper = new FakeNode('div');
  wrapper.id = 'model-picker-sheet';
  els['model-picker-sheet'] = wrapper;
  const section = new FakeNode('section');
  section.className = 'model-picker-sheet';
  wrapper.appendChild(section);
  for (const id of SHEET_IDS) {
    const node = new FakeNode(id === 'model-picker-search' ? 'input' : 'div');
    node.id = id;
    els[id] = node;
    section.appendChild(node);
  }
  const sandbox = { document: doc, console };
  // The module's debounce calls setTimeout/clearTimeout; resolving them through the test's global at
  // CALL time (not sandbox-creation time) is what lets t.mock.timers govern it below.
  Object.defineProperty(sandbox, 'setTimeout', { get: () => setTimeout, configurable: true });
  Object.defineProperty(sandbox, 'clearTimeout', { get: () => clearTimeout, configurable: true });
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SEARCH_SOURCE, sandbox, { filename: 'public/js/model-search.js' });
  vm.runInContext(SHEET_SOURCE, sandbox, { filename: 'public/m/model-sheet.js' });

  const state = { query: '', built: null };
  const picker = {
    createRequestNote: () => new FakeNode('span'),
    paintRequestNote: () => {},
    chipModel: () => null,
    buildTabs: () => state.built,
    disposeTabs: () => {},
  };
  // The module global public/m/app.js calls (its own file is frozen by the size ratchet, so the
  // Memda matcher plumbing lives in model-sheet.js and app.js only calls it).
  const mod = sandbox.window.CtmPhoneModelSheet;
  const sheet = mod.create({
    $: (id) => els[id] || null,
    picker,
    findSession: () => ({ id: 's1', agent: 'claude' }),
    agentOf: () => 'claude',
    leadLabel: () => 'Opus',
    getQuery: () => state.query,
    closeSheet: () => {},
    openSheet: () => {},
    docViewerOpen: () => false,
    isActive: () => true,
  });
  return { els, sheet, state, picker, mod };
}

// One tab whose loadRows answers with `groups`; open() reads it through picker.buildTabs.
function tabFixture({ readOnly = false, groups = [], title = 'Session model' } = {}) {
  return {
    title,
    heading: '',
    tabs: [{
      id: 'lead',
      label: 'Lead',
      readOnly,
      searchPlaceholder: 'Search models',
      loadRows: () => Promise.resolve({ groups }),
      detail: () => null,
      actions: [],
    }],
  };
}

function settle() { return new Promise((resolve) => setImmediate(resolve)); }

const DEEPSEEK_ROWS = [
  {
    key: 'deepseek-v4p1-flash',
    label: 'DeepSeek v4.1 Flash',
    sublabel: 'deepseek-v4p1-flash · Portkey',
    search: 'DeepSeek v4.1 Flash deepseek-v4p1-flash Portkey example-route',
    current: true,
  },
  {
    key: 'deepseek-v4-pro',
    label: 'DeepSeek v4 Pro',
    sublabel: 'deepseek-v4-pro · DeepSeek',
    search: 'DeepSeek v4 Pro deepseek-v4-pro DeepSeek',
  },
  {
    key: 'claude-haiku-4-5',
    label: 'Claude Haiku 4.5',
    sublabel: 'claude-haiku-4-5 · Anthropic',
    search: 'Claude Haiku 4.5 claude-haiku-4-5 Anthropic',
  },
];

function rowLabels(env) {
  return env.els['model-picker-list'].byRole('option').map((o) => o.byClass('model-picker-option-title')[0].textContent);
}

// ===================================================================
// The sheet's list is CtmModelSearch's, not a lowercase substring.
// ===================================================================
test('the phone sheet lists the DeepSeek v4.1 Flash row for "deepseek flash"', async () => {
  const env = sheetEnv();
  env.state.built = tabFixture({ groups: [{ id: 'models', label: 'Coding models', rows: DEEPSEEK_ROWS }] });
  assert.equal(env.sheet.open('s1', 'lead'), true);
  await settle();
  assert.deepEqual(rowLabels(env), ['DeepSeek v4.1 Flash', 'DeepSeek v4 Pro', 'Claude Haiku 4.5'], 'no query: every row, in group order');

  env.state.query = 'deepseek flash';
  env.sheet.render();
  assert.deepEqual(rowLabels(env), ['DeepSeek v4.1 Flash'],
    'every word has to land somewhere: "flash" rules out DeepSeek v4 Pro, "deepseek" rules out Haiku');

  // …and the substring this replaced is why the row was unreachable before: the row's own search
  // text spells the version "v4.1" / "v4p1", so "deepseek flash" is not a run in it.
  const flash = DEEPSEEK_ROWS[0];
  const oldMatch = [flash.label, flash.sublabel, flash.search].join(' ').toLowerCase().indexOf('deepseek flash');
  assert.equal(oldMatch, -1, 'the old lowercase substring found nothing for the query the owner types');

  // A word that matches nothing yields nothing — never the whole list.
  env.state.query = 'deepseek haiku';
  env.sheet.render();
  assert.deepEqual(rowLabels(env), [], 'a token with no home drops the row');
});

// (Memda surface): app.js's own list filter is this module call — the rows there carry the
// blob `search` memdaModelSearchText builds (label + model id + catalog id + provider + every route).
test('filterMemdaModels — the call app.js makes — matches the same way', () => {
  const { mod } = sheetEnv();
  const rows = [
    { id: 'portkey:deepseek-v4p1-flash', modelId: 'deepseek-v4p1-flash', label: 'DeepSeek v4.1 Flash', search: 'deepseek v4.1 flash deepseek-v4p1-flash portkey:deepseek-v4p1-flash portkey' },
    { id: 'deepseek:deepseek-v4-pro', modelId: 'deepseek-v4-pro', label: 'DeepSeek v4 Pro', search: 'deepseek v4 pro deepseek-v4-pro deepseek:deepseek-v4-pro deepseek' },
    { id: 'anthropic:claude-opus-5', modelId: 'claude-opus-5', label: 'Claude Opus 5', search: 'claude opus 5 claude-opus-5 anthropic:claude-opus-5 anthropic' },
  ];
  // Array.from (this realm) so deepEqual compares values, not the vm realm's Array.prototype.
  const labels = (list) => Array.from(list, (r) => r.label);
  assert.deepEqual(labels(mod.filterMemdaModels(rows, '')),
    ['DeepSeek v4.1 Flash', 'DeepSeek v4 Pro', 'Claude Opus 5'], 'a blank query hands the same list back');
  assert.deepEqual(labels(mod.filterMemdaModels(rows, '  DEEPSEEK FLASH ')),
    ['DeepSeek v4.1 Flash'], 'every token must land, and the query is folded');
  assert.deepEqual(labels(mod.filterMemdaModels(rows, 'anthropic opus')),
    ['Claude Opus 5'], 'a provider name finds the row through its blob');
  assert.deepEqual(labels(mod.filterMemdaModels(rows, 'portkey opus')), [],
    'tokens never cross rows: "portkey" belongs to the DeepSeek row, "opus" to another');
  assert.deepEqual(labels(mod.filterMemdaModels(rows, 'gpt')), [], 'nothing matches nothing');
  assert.deepEqual(labels(mod.filterMemdaModels(null, 'deepseek')), []);
});

test('searchOnly rows appear only under a query and browseOnly groups hide while searching', async () => {
  const env = sheetEnv();
  env.state.built = tabFixture({
    groups: [
      { id: 'defaults', label: 'Defaults', rows: [
        { key: 'auto', label: 'Auto routing', search: 'Auto routing automatic' },
        { key: 'sonnet', label: 'Claude Sonnet 5', search: 'Claude Sonnet 5 sonnet', searchOnly: true },
      ] },
      { id: 'browse', label: 'Browse all', browseOnly: true, rows: [
        { key: 'gpt', label: 'GPT 5.6 Terra', search: 'GPT 5.6 Terra gpt-5.6-terra' },
      ] },
    ],
  });
  assert.equal(env.sheet.open('s1', 'lead'), true);
  await settle();
  assert.deepEqual(rowLabels(env), ['Auto routing', 'GPT 5.6 Terra'], 'no query: the searchOnly row is hidden, the browseOnly group is shown');

  env.state.query = 'sonnet';
  env.sheet.render();
  assert.deepEqual(rowLabels(env), ['Claude Sonnet 5'], 'a query reveals the searchOnly row and hides the browseOnly group');

  env.state.query = 'gpt';
  env.sheet.render();
  assert.deepEqual(rowLabels(env), [], 'a browseOnly group stays hidden while searching, exactly as before');
});

// ===================================================================
// Rows are keyed by model identity; a re-order cannot shift the tap.
// Correction: these helpers live in model-sheet.js (public/m/app.js holds none of them — its
// file is frozen by the size ratchet), so the test reads them off window.CtmPhoneModelSheet, the
// object app.js calls.
// ===================================================================
test('a tap resolves by model identity, so a re-render between paint and tap keeps the tapped row', () => {
  const { mod } = sheetEnv();
  assert.equal(typeof mod.memdaPhoneModelKey, 'function', 'the module global app.js calls exposes it');
  // What normalizeMemdaPhoneModels produces: `id` is the catalog id (unique per identity row).
  const models = [
    { id: 'portkey:deepseek-v4p1-flash', modelId: 'deepseek-v4p1-flash', label: 'DeepSeek v4.1 Flash' },
    { id: 'deepseek:deepseek-v4-pro', modelId: 'deepseek-v4-pro', label: 'DeepSeek v4 Pro' },
    { id: 'anthropic:claude-opus-5', modelId: 'claude-opus-5', label: 'Claude Opus 5' },
  ];
  const paintedIndex = 1;
  const tapped = mod.memdaPhoneModelKey(models[paintedIndex]);
  assert.equal(tapped, 'deepseek:deepseek-v4-pro', 'the painted row carries its own catalog id, not "1"');

  // The catalog answers again and the array is re-ordered (a new route wins the rank) before the tap.
  const reordered = [models[2], models[0], models[1]];
  assert.equal(mod.memdaPhoneModelByKey(reordered, tapped).modelId, 'deepseek-v4-pro',
    'the tapped identity survives the re-render');
  assert.equal(reordered[Number(tapped)] === undefined, true, 'the old Number(choice) index lookup has no such row');

  // The old index key would have committed whatever moved into slot 1.
  assert.equal(reordered[paintedIndex].modelId, 'deepseek-v4p1-flash', 'slot 1 now holds a different model');
  assert.equal(mod.memdaPhoneModelByKey(reordered, tapped).modelId === reordered[paintedIndex].modelId, false,
    'so the id-keyed lookup is a different model from the index-keyed one');

  // A key the catalog no longer has selects nothing (the caller then refuses the tap).
  assert.equal(mod.memdaPhoneModelByKey(reordered, 'gone:model'), null);
  assert.equal(mod.memdaPhoneModelByKey(reordered, ''), null);
  assert.equal(mod.memdaPhoneModelByKey(null, tapped), null);
  // A payload with no catalog id still keys off the model id.
  assert.equal(mod.memdaPhoneModelKey({ modelId: 'deepseek-v4-pro' }), 'deepseek-v4-pro');
});

// (wiring): app.js must call the module, not carry a matcher of its own — that is what keeps
// the frozen file inside its line ceiling.
test('app.js wires the Memda picker to model-sheet.js and holds no filter of its own', () => {
  assert.match(APP_SOURCE, /window\.CtmPhoneModelSheet \? window\.CtmPhoneModelSheet\.filterMemdaModels\(/, 'the list filter is the module call');
  assert.match(APP_SOURCE, /window\.CtmPhoneModelSheet\?\.createModelPickerSearchDebounce\(/, 'the debounce is the module factory');
  assert.match(APP_SOURCE, /window\.CtmPhoneModelSheet\.memdaPhoneModelByKey\(/, 'the tap lookup is the module call');
  assert.doesNotMatch(APP_SOURCE, /indexOf\(query|includes\(query/, 'no substring model filter survives in app.js');
  for (const name of ['memdaPhoneModelFields', 'memdaPhoneModelKey', 'memdaPhoneModelByKey', 'createModelPickerSearchDebounce']) {
    assert.doesNotMatch(APP_SOURCE, new RegExp(`function ${name}\\b`), `${name} is not re-declared in the frozen file`);
  }
});

// ===================================================================
// A read-only tab's hidden flags cannot leak onto the next sheet.
// ===================================================================
test('chrome(false) clears the search/list/count hidden flags a read-only tab set', async () => {
  const env = sheetEnv();
  const hiddenFlags = () => SHEET_IDS
    .filter((id) => id.endsWith('search') || id.endsWith('list') || id.endsWith('count'))
    .map((id) => env.els[id].hidden);

  env.state.built = tabFixture({ readOnly: true });
  assert.equal(env.sheet.open('s1', 'lead'), true);
  await settle();
  assert.deepEqual(hiddenFlags(), [true, true, true], 'a read-only tab hides search/list/count');

  // What app.js's renderModelPickerSheet does before drawing its own Memda list into the same DOM.
  env.sheet.chrome(false);
  assert.deepEqual(hiddenFlags(), [false, false, false], 'the chrome reset clears all three');

  // …and a normal session tab renders them visible again.
  env.state.built = tabFixture({ groups: [{ id: 'models', label: 'Coding models', rows: DEEPSEEK_ROWS }] });
  assert.equal(env.sheet.open('s1', 'lead'), true);
  await settle();
  assert.deepEqual(hiddenFlags(), [false, false, false]);
  assert.ok(rowLabels(env).length > 0, 'the list is really painted');
});

// ===================================================================
// The search input's 60 ms debounce (matching public/js/model-picker.js:58) — the factory
// app.js calls, read off the module global (its own file is frozen).
// ===================================================================
test('the phone search input debounces at 60 ms and cancel() drops a pending repaint', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mod } = sheetEnv();
  const calls = [];
  const debounce = mod.createModelPickerSearchDebounce((query) => calls.push(query));

  debounce.schedule('DEEP');
  debounce.schedule('  DeepSeek Flash ');
  t.mock.timers.tick(59);
  assert.deepEqual(calls, [], 'a keystroke inside the window only restarts it');

  t.mock.timers.tick(1);
  assert.deepEqual(calls, ['deepseek flash'], 'one repaint, with the query trimmed and lowercased');

  debounce.schedule('late');
  debounce.cancel();
  t.mock.timers.tick(60000);
  assert.deepEqual(calls, ['deepseek flash'], 'cancel() (the open path) drops the pending repaint');

  debounce.schedule(null);
  t.mock.timers.tick(60);
  assert.deepEqual(calls, ['deepseek flash', ''], 'a cleared input repaints with an empty query');
  t.mock.timers.reset();
});
