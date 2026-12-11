'use strict';

// @test-inputs: ../public/js/model-picker-field.js ../public/js/model-choice-rows.js ../public/js/model-search.js ../public/js/model-picker.js ../public/js/coding-session-model-presentation.js

// CtmModelPicker.field() — the settings-row button that opens the ONE picker popover.
//
//   * the popover's list is the shared matcher's (model-search.js), not a lowercase substring:
//     "deepseek flash" lists DeepSeek v4.1 Flash, and browseOnly/searchOnly keep their rules
//   * keyboard: the field is a real <button> (so Enter/Space activate it), its activation opens
//     the popover with focus in the search input, ArrowDown + Enter applies, Escape closes and
//     returns focus to the field button
//   * setValue while the popover is open leaves it open with the query intact
//   * an item whose choice.servable is false is listed disabled with its reason words
//   plus the empty row (onChoose(null)), the paid-route acknowledgement flow, and the per-purpose
//   catalog walk.
//
// The four sources are loaded the way index.html loads them — classic scripts, in order, into one
// realm — and driven through a fake DOM in a vm context (the repo has no jsdom; the `window ===
// sandbox` self-reference of tests/phone-model-search.test.js is the convention). The 60 ms search
// debounce is governed by node:test's mock timers: nothing here sleeps or measures a clock.
//
// The file's second half is the SHARED CHOICE ROWS section (public/js/model-choice-rows.js), folded
// in from the retired tests/model-choice-rows.test.js — see the banner before it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC_JS = path.join(__dirname, '..', 'public', 'js');
const SOURCE = (file) => fs.readFileSync(path.join(PUBLIC_JS, file), 'utf8');
const FILES = [
  ['public/js/model-search.js', SOURCE('model-search.js')],
  ['public/js/model-choice-rows.js', SOURCE('model-choice-rows.js')],
  ['public/js/model-picker.js', SOURCE('model-picker.js')],
  ['public/js/model-picker-field.js', SOURCE('model-picker-field.js')],
];

// ── the fake DOM (only the surface these four files touch) ──────────────────────────────────────
function classListOf(node) {
  const list = () => String(node.className || '').split(/\s+/).filter(Boolean);
  return {
    contains: (name) => list().includes(name),
    add(name) { if (!list().includes(name)) node.className = list().concat(name).join(' '); },
    remove(name) { node.className = list().filter((x) => x !== name).join(' '); },
  };
}

function makeDom() {
  const docListeners = [];
  const doc = { activeElement: null, body: null };
  class Node {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = Object.create(null);
      this.listeners = [];
      this.style = {};
      this.className = '';
      this.id = '';
      this.type = '';
      this.title = '';
      this.value = '';
      this.placeholder = '';
      this.tabIndex = 0;
      this.hidden = false;
      this.disabled = false;
      this.scrollTop = 0;
      this.offsetHeight = 160;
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
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
    removeAttribute(name) { delete this.attrs[name]; }
    addEventListener(type, fn) { this.listeners.push({ type, fn }); }
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn)); }
    focus() { doc.activeElement = this; }
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 400, right: 500, top: 20, bottom: 54, width: 100, height: 34 }; }
    all() { return this.children.flatMap((c) => [c, ...c.all()]); }
    byClass(name) { return this.all().filter((n) => n.classList.contains(name)); }
    byRole(role) { return this.all().filter((n) => n.getAttribute('role') === role); }
    querySelectorAll(selector) {
      const wanted = String(selector).replace(/^\./, '');
      return this.all().filter((n) => String(n.className || '').split(/\s+/).includes(wanted));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    click() { for (const l of this.listeners.slice()) if (l.type === 'click') l.fn({ target: this, stopPropagation() {} }); }
  }
  function run(listeners, ev) {
    for (const l of listeners.slice()) { if (ev._stop) return; l.fn(ev); }
  }
  // Capture on document, then the target and its ancestors (document bubble last) — the DOM order
  // model-picker.js relies on for its document-level Escape/mousedown handlers.
  function dispatch(target, type, props = {}) {
    const ev = Object.assign({ type, target, _stop: false, defaultPrevented: false }, props);
    ev.preventDefault = () => { ev.defaultPrevented = true; };
    ev.stopPropagation = () => { ev._stop = true; };
    run(docListeners.filter((l) => l.type === type && l.capture), ev);
    if (ev._stop) return ev;
    for (let n = target; n && !ev._stop; n = n.parentNode) {
      ev.currentTarget = n;
      run(n.listeners.filter((l) => l.type === type), ev);
    }
    if (!ev._stop) run(docListeners.filter((l) => l.type === type && !l.capture), ev);
    return ev;
  }
  doc.body = new Node('body');
  doc.createElement = (tag) => new Node(tag);
  doc.addEventListener = (type, fn, capture) => docListeners.push({ type, fn, capture: !!capture });
  doc.removeEventListener = (type, fn, capture) => {
    for (let i = docListeners.length - 1; i >= 0; i--) {
      const l = docListeners[i];
      if (l.type === type && l.fn === fn && l.capture === !!capture) docListeners.splice(i, 1);
    }
  };
  return { doc, dispatch, Node };
}

// ── fixtures: catalog items ─────────────────────────────────────────────────────────────────
// `connectionKind` is the catalogue route's own field (llm/model-catalog/parts/02-display-name.js
// publicSessionRoute): 'portkey' for a gateway connection, 'direct' otherwise. It is what the route
// chip label is built from, so the fixtures carry it the way a real walk does.
function route(registryId, providerId, providerName, modelId, connectionKind) {
  return { registry_id: registryId, provider_id: providerId, provider_name: providerName, connection_kind: connectionKind || 'direct', model_id: modelId };
}
function chosenRoute(registryId, routeId, modelId) {
  return { registry_id: registryId, route: routeId, model: modelId, reason: null };
}

const ITEMS = [
  {
    identity_id: 'deepseek-v4p1-flash',
    display_name: 'DeepSeek v4.1 Flash',
    model_id: 'deepseek-v4p1-flash',
    provider_type: 'portkey',
    provider_name: 'Portkey',
    routes: [
      route('portkey:example-route', 'portkey-example-route', 'Portkey', 'deepseek-v4p1-flash', 'portkey'),
      route('deepseek:direct', 'deepseek', 'DeepSeek', 'deepseek-v4p1-flash'),
    ],
    choice: {
      purpose: 'role:coding',
      servable: true,
      chosen: chosenRoute('portkey:example-route', 'portkey-example-route', 'deepseek-v4p1-flash'),
      excluded: [{ registry_id: 'deepseek:direct', reason: 'circuit_open', retry_after_ms: 30000 }],
      offers: [],
    },
  },
  {
    identity_id: 'deepseek-v4-pro',
    display_name: 'DeepSeek v4 Pro',
    model_id: 'deepseek-v4-pro',
    provider_type: 'deepseek',
    provider_name: 'DeepSeek',
    routes: [route('deepseek:pro', 'deepseek', 'DeepSeek', 'deepseek-v4-pro')],
    choice: { purpose: 'role:coding', servable: true, chosen: chosenRoute('deepseek:pro', 'deepseek', 'deepseek-v4-pro'), excluded: [], offers: [] },
  },
  {
    identity_id: 'claude-haiku-4-5',
    display_name: 'Claude Haiku 4.5',
    model_id: 'claude-haiku-4-5-20251001',
    provider_type: 'anthropic',
    provider_name: 'Anthropic',
    routes: [route('anthropic:haiku-4-5', 'anthropic', 'Anthropic', 'claude-haiku-4-5-20251001')],
    choice: { purpose: 'role:coding', servable: true, chosen: chosenRoute('anthropic:haiku-4-5', 'anthropic', 'claude-haiku-4-5-20251001'), excluded: [], offers: [] },
  },
  {
    identity_id: 'gemini-3-pro',
    display_name: 'Gemini 3 Pro',
    model_id: 'gemini-3-pro',
    provider_type: 'google',
    provider_name: 'Google',
    routes: [route('google:gemini-3-pro', 'google', 'Google', 'gemini-3-pro')],
    choice: {
      purpose: 'role:coding',
      servable: false,
      chosen: null,
      excluded: [{ registry_id: 'google:gemini-3-pro', reason: 'native_wire_only' }],
      offers: [],
    },
  },
];

// ── the realm ───────────────────────────────────────────────────────────────────────────────────
// The one reason table the page has (coding-session-model-presentation.js, re-exported by
// session-model-picker.js as CtmSessionModelPicker.HIDDEN_REASON_LABELS).
const REASON_LABELS = {
  native_wire_only: 'native API only',
  no_base_url: 'no base URL',
  gateway_credential_row: 'gateway credential',
  projection_error: 'projection error',
  provider_missing: 'provider missing',
};

function makeEnv(options = {}) {
  const dom = makeDom();
  const fetchCalls = [];
  const sandbox = {
    console,
    Promise,
    document: dom.doc,
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    // The words for a reason code live in the catalogue presentation module, which the page loads as
    // a classic script and session-model-picker.js re-exports. The realm gets the same object —
    // including its route chip label, the wording the shared row builder must use.
    CtmSessionModelPicker: { HIDDEN_REASON_LABELS: REASON_LABELS, routeChipLabel: ROWS_ROUTE_CHIP_LABEL },
    fetchAllModelPages: (url, opts) => {
      fetchCalls.push([url, opts]);
      return Promise.resolve({ items: (options.items || ITEMS).slice() });
    },
  };
  // The module's debounce calls setTimeout/clearTimeout; resolving them through the test's global at
  // CALL time (not at sandbox-creation time) is what lets t.mock.timers govern it below.
  Object.defineProperty(sandbox, 'setTimeout', { get: () => setTimeout, configurable: true });
  Object.defineProperty(sandbox, 'clearTimeout', { get: () => clearTimeout, configurable: true });
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const [filename, source] of FILES) vm.runInContext(source, sandbox, { filename });

  const host = dom.doc.createElement('div');
  dom.doc.body.appendChild(host);
  return { dom, sandbox, fetchCalls, host };
}

// ── reading the popover ──────────────────────────────────────────────────────────────────────────
const popoverOf = (env) => env.dom.doc.body.byClass('memda-model-popover')[0] || null;
const searchOf = (pop) => pop.byClass('memda-model-search')[0];
const optionsOf = (pop) => pop.byRole('option');
const labelsOf = (pop) => optionsOf(pop).map((o) => o.byClass('memda-model-row-main')[0].textContent);
const rowOf = (pop, label) => optionsOf(pop).filter((o) => o.byClass('memda-model-row-main')[0].textContent === label)[0] || null;
const buttonOf = (env) => env.host.byClass('ctm-model-field')[0];
const fieldTextOf = (env) => env.host.byClass('ctm-model-field-label')[0].textContent;
const buttonWithText = (root, text) => root.all().filter((n) => n.tagName === 'BUTTON' && n.textContent === text)[0] || null;
const paneOf = (pop) => pop.byClass('memda-model-config')[0];

// A native <button> turns Enter/Space into a click; that is the browser's job, so the fake DOM
// dispatches the click the browser would have sent (what tests/phone-model-search.test.js's `.click()`
// stands in for too).
const activate = (node) => node.click();
function type(env, pop, value) {
  searchOf(pop).value = value;
  env.dom.dispatch(searchOf(pop), 'input');
}
function clickRow(pop, label) {
  const row = rowOf(pop, label);
  assert.ok(row, `the list has a "${label}" row`);
  row.click();
  return row;
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
// The choices and fetch options the realm hands back are vm-realm objects, so compare values, not
// prototypes (assert.deepEqual is strict about the prototype chain).
const plain = (value) => (value === undefined || value === null ? value : JSON.parse(JSON.stringify(value, (k, v) => (v === undefined ? null : v))));

function mountField(env, spec) {
  return env.sandbox.CtmModelPicker.field(env.host, spec);
}

// ===================================================================
// The popover's rows are filtered by the ONE matcher.
// ===================================================================
test('the field popover lists DeepSeek v4.1 Flash for "deepseek flash"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = makeEnv();
  const field = mountField(env, { purpose: 'role:coding', label: 'Coding model', value: null, onChoose: () => Promise.resolve({ ok: true }) });

  activate(buttonOf(env));
  await settle();
  const pop = popoverOf(env);
  assert.deepEqual(labelsOf(pop), ['DeepSeek v4.1 Flash', 'DeepSeek v4 Pro', 'Claude Haiku 4.5', 'Gemini 3 Pro'],
    'no query: every identity, maker group by maker group');

  type(env, pop, 'deepseek flash');
  assert.deepEqual(labelsOf(pop), ['DeepSeek v4.1 Flash', 'DeepSeek v4 Pro', 'Claude Haiku 4.5', 'Gemini 3 Pro'],
    'not filtered before the 60 ms debounce fires');
  t.mock.timers.tick(59);
  assert.deepEqual(labelsOf(pop).length, 4, 'a keystroke inside the window only restarts it');
  t.mock.timers.tick(1);
  assert.deepEqual(labelsOf(pop), ['DeepSeek v4.1 Flash'],
    'every word has to land: "flash" rules out DeepSeek v4 Pro, "deepseek" rules out Haiku');

  // …and this is why the substring it replaced could not find the row: the row spells its version
  // "v4.1" / "v4p1-flash", so the query is not a run in the row's own search text.
  const flashSearch = 'DeepSeek v4.1 Flash DeepSeek v4.1 Flash deepseek-v4p1-flash Portkey example-route'.toLowerCase();
  assert.equal(flashSearch.indexOf('deepseek flash'), -1, 'the old lowercase substring found nothing');

  // A token with no home yields nothing — never the whole list.
  type(env, pop, 'deepseek haiku');
  t.mock.timers.tick(60);
  assert.deepEqual(labelsOf(pop), []);
  assert.match(pop.byClass('memda-model-list')[0].textContent, /No matching models/);
  field.destroy();
});

test('browseOnly groups hide while a query is present and searchOnly rows need one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = makeEnv();
  const groups = [
    { id: 'defaults', label: 'Defaults', rows: [
      { key: 'auto', label: 'Auto routing', search: 'Auto routing automatic', data: {} },
      { key: 'sonnet', label: 'Claude Sonnet 5', search: 'Claude Sonnet 5 sonnet', searchOnly: true, data: {} },
    ] },
    { id: 'browse', label: 'Browse all', browseOnly: true, rows: [
      { key: 'gpt', label: 'GPT 5.6 Terra', search: 'GPT 5.6 Terra gpt-5.6-terra', data: {} },
    ] },
  ];
  const anchor = env.dom.doc.createElement('button');
  env.dom.doc.body.appendChild(anchor);
  env.sandbox.CtmModelPicker.open({
    anchor,
    title: 'Session model',
    tabs: [{ id: 'one', label: 'One', loadRows: () => Promise.resolve({ groups }), detail: () => null, actions: [] }],
  });
  await settle();
  const pop = popoverOf(env);
  assert.deepEqual(labelsOf(pop), ['Auto routing', 'GPT 5.6 Terra'],
    'no query: the searchOnly row is hidden, the browseOnly group is shown');

  type(env, pop, 'sonnet');
  t.mock.timers.tick(60);
  assert.deepEqual(labelsOf(pop), ['Claude Sonnet 5'], 'a query reveals the searchOnly row and hides the browseOnly group');

  type(env, pop, 'gpt');
  t.mock.timers.tick(60);
  assert.deepEqual(labelsOf(pop), [], 'a browseOnly group stays hidden while searching, exactly as before');
});

// ===================================================================
// The button, its activation, and the keyboard round trip.
// ===================================================================
test('the field is a real button; activation focuses the search box, ArrowDown + Enter applies, Escape returns focus', async () => {
  const env = makeEnv();
  const calls = [];
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    empty: { label: 'Same as Chat' },
    onChoose: (choice, opts) => { calls.push([choice, opts]); return Promise.resolve({ ok: true }); },
  });

  const button = buttonOf(env);
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.type, 'button', 'type=button: a native <button> is what turns Enter/Space into a click');
  assert.equal(button.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(button.getAttribute('aria-label'), 'Coding model', 'the label is the field accessible name');
  assert.equal(fieldTextOf(env), 'Same as Chat', 'nothing stored: the empty label is the whole text');

  activate(button);
  const pop = popoverOf(env);
  assert.ok(pop, 'activating the field opens the picker');
  assert.equal(env.dom.doc.activeElement, searchOf(pop), 'focus lands in the search input');
  assert.equal(pop.getAttribute('aria-label'), 'Coding model');
  await settle();

  // The empty row is the current one, so it is the active option; ArrowDown moves to the first row.
  env.dom.dispatch(searchOf(pop), 'keydown', { key: 'ArrowDown' });
  const active = optionsOf(pop).filter((o) => o.classList.contains('kb-active'));
  assert.deepEqual(active.map((o) => o.byClass('memda-model-row-main')[0].textContent), ['DeepSeek v4.1 Flash']);
  env.dom.dispatch(searchOf(pop), 'keydown', { key: 'Enter' });
  await settle();

  assert.deepEqual(plain(calls), [[{
    identity_id: 'deepseek-v4p1-flash', route: 'auto',
    // The resolved route's own facts ride along with the choice, plus the row's own
    // display name (the label a delegate-pref row stores).
    display: 'DeepSeek v4.1 Flash',
    registry_id: 'portkey:example-route', provider_id: 'portkey-example-route', model_id: 'deepseek-v4p1-flash',
  }, null]],
    'Enter applies the active row, as an auto choice on that identity, with its resolved route facts');
  assert.equal(popoverOf(env), null, 'a successful save closes the picker');
  assert.equal(fieldTextOf(env), 'DeepSeek v4.1 Flash · Auto (Portkey · example-route)', 'and the button shows the new choice, in the route chip wording');
  assert.equal(env.dom.doc.activeElement, button, 'focus came back to the field button');

  // Escape closes with focus on the field button too.
  activate(button);
  await settle();
  const second = popoverOf(env);
  env.dom.dispatch(searchOf(second), 'keydown', { key: 'Escape' });
  assert.equal(popoverOf(env), null, 'Escape closes the popover');
  assert.equal(env.dom.doc.activeElement, button, 'and returns focus to the field button');
  field.destroy();
});

// ===================================================================
// A host re-render never rebuilds the open picker.
// ===================================================================
test('setValue while the picker is open keeps it open and keeps the typed query', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = makeEnv();
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    empty: { label: 'Same as Chat' },
    onChoose: () => Promise.resolve({ ok: true }),
  });

  activate(buttonOf(env));
  await settle();
  const pop = popoverOf(env);
  type(env, pop, 'deepseek');
  t.mock.timers.tick(60);
  assert.deepEqual(labelsOf(pop), ['DeepSeek v4.1 Flash', 'DeepSeek v4 Pro'], 'the query is applied');
  const searchInput = searchOf(pop);

  // The host repaints its own row (a save landed elsewhere, a poll arrived) and hands the field the
  // stored value. The open popover is the user's, not the host's.
  field.setValue({ identity_id: 'claude-haiku-4-5', route: 'auto' });

  assert.equal(popoverOf(env), pop, 'the same popover is still in the document — never rebuilt or closed');
  assert.equal(searchOf(pop), searchInput, 'the same search input node survives, so its DOM focus does');
  assert.equal(searchInput.value, 'deepseek', 'the typed query is intact');
  assert.deepEqual(labelsOf(pop), ['DeepSeek v4.1 Flash', 'DeepSeek v4 Pro'], 'and the filtered list is untouched');
  assert.equal(fieldTextOf(env), 'Claude Haiku 4.5 · Auto (Direct · anthropic)', 'only the button text changed');

  // A pinned value reads its own route; clearing it falls back to the empty label.
  field.setValue({ identity_id: 'deepseek-v4p1-flash', route: 'deepseek:direct' });
  assert.equal(fieldTextOf(env), 'DeepSeek v4.1 Flash · Direct · deepseek (pinned)');
  field.setValue(null);
  assert.equal(fieldTextOf(env), 'Same as Chat');
  field.destroy();
});

// ===================================================================
// A row nothing can serve is listed disabled, with its reason.
// ===================================================================
test('a choice.servable === false identity renders disabled with its reason words', async () => {
  const env = makeEnv();
  const calls = [];
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    onChoose: (choice) => { calls.push(choice); return Promise.resolve({ ok: true }); },
  });
  activate(buttonOf(env));
  await settle();
  const pop = popoverOf(env);

  const gemini = rowOf(pop, 'Gemini 3 Pro');
  assert.ok(gemini, 'the identity is still LISTED — never silently dropped');
  assert.equal(gemini.classList.contains('blocked'), true);
  assert.equal(gemini.getAttribute('aria-disabled'), 'true');
  assert.equal(gemini.title, 'native API only', 'the reason code is worded by the catalogue table');

  gemini.click();
  assert.equal(gemini.getAttribute('aria-selected'), 'false', 'a blocked row cannot become the draft');
  assert.deepEqual(calls, [], 'and it cannot be applied');
  assert.ok(popoverOf(env), 'the picker stays open');
  field.destroy();
});

// ===================================================================
// The empty row means "no choice": onChoose(null).
// ===================================================================
test('choosing the empty row saves null rather than a model', async () => {
  const env = makeEnv();
  const calls = [];
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Worker model',
    value: { identity_id: 'claude-haiku-4-5', route: 'auto', display: 'Claude Haiku 4.5' },
    empty: { label: 'Same as lead' },
    onChoose: (choice) => { calls.push(choice); return Promise.resolve({ ok: true }); },
  });
  assert.equal(fieldTextOf(env), 'Claude Haiku 4.5 · Auto',
    'before the first walk the button has only the host’s display hint — the route summary waits for the catalog');

  activate(buttonOf(env));
  await settle();
  await settle();
  assert.equal(fieldTextOf(env), 'Claude Haiku 4.5 · Auto (Direct · anthropic)', 'the walk names the route in the chip wording');
  const pop = popoverOf(env);
  assert.deepEqual(labelsOf(pop).slice(0, 2), ['Same as lead', 'Claude Haiku 4.5'],
    'the Current group leads the list: the empty row, then the row in use');

  optionsOf(pop)[0].click();
  buttonWithText(pop, 'Use').click();
  await settle();

  assert.deepEqual(plain(calls), [null], 'the surface is told "no choice", not a model id');
  assert.equal(popoverOf(env), null);
  assert.equal(fieldTextOf(env), 'Same as lead', 'and the button falls back to the empty label');
  field.destroy();
});

// ===================================================================
// The paid-route acknowledgement.
// ===================================================================
test('a needsAck refusal keeps the picker open, and "Use paid route" re-asks with acknowledgePaid', async () => {
  const env = makeEnv();
  const calls = [];
  let verdict = { ok: false, needsAck: true, message: 'This route is paid — use it anyway?' };
  const field = mountField(env, {
    purpose: 'identity_check',
    label: 'Name-check model',
    value: null,
    onChoose: (choice, opts) => { calls.push([choice, opts]); return Promise.resolve(verdict); },
  });

  activate(buttonOf(env));
  await settle();
  const pop = popoverOf(env);
  clickRow(pop, 'Claude Haiku 4.5');
  buttonWithText(pop, 'Use').click();
  await settle();

  assert.deepEqual(plain(calls), [[{
    identity_id: 'claude-haiku-4-5', route: 'auto', display: 'Claude Haiku 4.5',
    registry_id: 'anthropic:haiku-4-5', provider_id: 'anthropic', model_id: 'claude-haiku-4-5-20251001',
  }, null]]);
  assert.equal(popoverOf(env), pop, 'the picker stays open while the acknowledgement is undecided');
  assert.match(paneOf(pop).textContent, /paid — use it anyway\?/, 'the surface’s own message is shown in the detail pane');
  assert.equal(pop.byRole('alert')[0].textContent, 'This route is paid — use it anyway?', 'and announced');

  // Cancel drops the acknowledgement without touching the model.
  paneOf(pop).byClass('ctm-model-choice-cancel')[0].click();
  assert.doesNotMatch(paneOf(pop).textContent, /use it anyway\?/);
  assert.equal(calls.length, 1);

  // The plain action asks the same draft again, and the surface refuses again.
  buttonWithText(pop, 'Use').click();
  await settle();
  assert.equal(calls.length, 2, 'Use asks again — the row is still the draft');
  assert.match(paneOf(pop).textContent, /use it anyway\?/, 'the refusal is back in the pane');

  // Now the person accepts the paid route: the surface is re-asked with the flag, and this time saves.
  verdict = { ok: true };
  buttonWithText(paneOf(pop), 'Use paid route').click();
  await settle();

  assert.deepEqual(plain(calls[2]), [{
    identity_id: 'claude-haiku-4-5', route: 'auto', display: 'Claude Haiku 4.5',
    registry_id: 'anthropic:haiku-4-5', provider_id: 'anthropic', model_id: 'claude-haiku-4-5-20251001',
  }, { acknowledgePaid: true }],
    'the same choice, re-asked with { acknowledgePaid: true }');
  assert.equal(popoverOf(env), null, 'a successful re-ask closes the picker');
  assert.equal(fieldTextOf(env), 'Claude Haiku 4.5 · Auto (Direct · anthropic)');
  field.destroy();
});

test('a plain { ok:false, message } keeps the picker open and shows the message in the alert line', async () => {
  const env = makeEnv();
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    onChoose: () => Promise.resolve({ ok: false, message: 'Saved by another tab' }),
  });
  activate(buttonOf(env));
  await settle();
  const pop = popoverOf(env);
  clickRow(pop, 'DeepSeek v4 Pro');
  buttonWithText(pop, 'Use').click();
  await settle();

  assert.equal(popoverOf(env), pop, 'still open');
  assert.equal(pop.byRole('alert')[0].hidden, false);
  assert.equal(pop.byRole('alert')[0].textContent, 'Saved by another tab');
  field.destroy();
});

// ===================================================================
// The detail pane's route list and the pin rule.
// ===================================================================
test('the detail pane lists Auto plus every route, and a pinned value is checked on its own route', async () => {
  const env = makeEnv();
  const calls = [];
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: { identity_id: 'deepseek-v4p1-flash', route: 'deepseek:direct' },
    onChoose: (choice) => { calls.push(choice); return Promise.resolve({ ok: true }); },
  });
  activate(buttonOf(env));
  await settle();
  const pop = popoverOf(env);
  const radios = paneOf(pop).byClass('ctm-delegate-route');

  assert.deepEqual(radios.map((r) => r.textContent),
    ['Auto (engine picks)', 'Portkey · example-route · deepseek-v4p1-flash · chosen', 'Direct · deepseek · deepseek-v4p1-flash · circuit_open'],
    'Auto first, then one entry per route carrying the engine’s own verdict');
  assert.deepEqual(radios.map((r) => r.title),
    ['Auto · Portkey · example-route', 'Portkey · example-route · deepseek-v4p1-flash', 'Direct · deepseek · deepseek-v4p1-flash — circuit_open'],
    'a route radio is titled by its chip label plus the model id — the Auto row by the chosen route’s chip label — never a raw registry/provider id');
  assert.deepEqual(radios.map((r) => r.getAttribute('aria-checked')), ['false', 'false', 'true'],
    'the pinned value checks its own route');
  assert.equal(radios[2].disabled, true, 'a route the ranker excluded cannot be pinned');

  // Use saves the pinned choice unchanged.
  buttonWithText(pop, 'Use').click();
  await settle();
  assert.deepEqual(plain(calls), [{
    identity_id: 'deepseek-v4p1-flash', route: 'deepseek:direct',
    display: 'DeepSeek v4.1 Flash',
    registry_id: 'deepseek:direct', provider_id: 'deepseek', model_id: 'deepseek-v4p1-flash',
  }], 'a pinned choice carries the pinned route\'s own facts and its display name');
  field.destroy();
});

test('allowRoutePin:false offers Auto only', async () => {
  const env = makeEnv();
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: { identity_id: 'deepseek-v4p1-flash', route: 'auto' },
    allowRoutePin: false,
    onChoose: () => Promise.resolve({ ok: true }),
  });
  activate(buttonOf(env));
  await settle();
  assert.deepEqual(paneOf(popoverOf(env)).byClass('ctm-delegate-route').map((r) => r.textContent), ['Auto (engine picks)']);
  field.destroy();
});

test('nothing picked yet: the detail pane asks for a model instead of guessing one', async () => {
  const env = makeEnv();
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    onChoose: () => Promise.resolve({ ok: true }),
  });
  activate(buttonOf(env));
  await settle();
  const pane = paneOf(popoverOf(env));
  assert.deepEqual(pane.byClass('ctm-delegate-route'), []);
  assert.match(pane.textContent, /Pick a model/);
  field.destroy();
});

// ===================================================================
// The catalog is walked on open, once per purpose, for the field's lifetime.
// ===================================================================
test('the catalog walk happens once per purpose, and Refresh re-walks it', async () => {
  const env = makeEnv();
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    onChoose: () => Promise.resolve({ ok: true }),
  });
  assert.deepEqual(plain(env.fetchCalls), [], 'nothing is fetched until the field opens');

  activate(buttonOf(env));
  await settle();
  assert.deepEqual(plain(env.fetchCalls), [['/api/models/coding-catalog', { params: { purpose: 'role:coding' }, restartOnInvalidToken: true }]],
    'one walk, opened for the field’s purpose — the purpose is a query parameter, never glued onto the path');

  buttonWithText(popoverOf(env), 'Cancel').click();
  assert.equal(popoverOf(env), null);
  activate(buttonOf(env));
  await settle();
  assert.equal(env.fetchCalls.length, 1, 'a second open reuses the walked catalog');

  buttonWithText(popoverOf(env), 'Refresh').click();
  await settle();
  assert.equal(env.fetchCalls.length, 2, 'Refresh re-walks the purpose');

  field.destroy();
  assert.equal(buttonOf(env), undefined, 'destroy() takes the button away with it');
});

test('a catalog failure surfaces as the picker error state rather than an empty list', async () => {
  const env = makeEnv();
  env.sandbox.fetchAllModelPages = () => Promise.reject(new Error('catalog is down'));
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    onChoose: () => Promise.resolve({ ok: true }),
  });
  activate(buttonOf(env));
  await settle();
  await settle();
  const pop = popoverOf(env);
  assert.match(pop.byClass('memda-model-list')[0].textContent, /Could not load/, 'the failure is shown, not swallowed');
  assert.ok(buttonWithText(pop, 'Retry'), 'and the picker offers its Retry');
  field.destroy();
});

test('setDisabled disables the button; destroy() closes the popover without stealing focus back', async () => {
  const env = makeEnv();
  const field = mountField(env, {
    purpose: 'role:coding',
    label: 'Coding model',
    value: null,
    onChoose: () => Promise.resolve({ ok: true }),
  });
  field.setDisabled(true);
  assert.equal(buttonOf(env).disabled, true);
  field.setDisabled(false);
  assert.equal(buttonOf(env).disabled, false);

  activate(buttonOf(env));
  await settle();
  const button = buttonOf(env);
  assert.equal(env.dom.doc.activeElement, searchOf(popoverOf(env)));

  field.destroy();
  assert.equal(popoverOf(env), null, 'destroy() closes the popover the field opened');
  assert.equal(env.dom.doc.activeElement === button, false, 'a host that is going away is not refocused');
  assert.equal(buttonOf(env), undefined);
});

// ==================================================================================================
// SHARED CHOICE ROWS — public/js/model-choice-rows.js
// ==================================================================================================
// Folded in from the retired tests/model-choice-rows.test.js. It was
// its own file only because the row builder is a separate module; tests/ is capped by file count
// (../../tools/test-file-count-lint.js --config lint/test-file-count-baseline.json), so its 13 tests live
// here, next to the field that consumes them — same fixtures, same two loading paths. The per-section
// headings below are that file's own.
//
// The failure these guard: every surface that used to list `provider · model_id` <option>s built its
// own rows, so the session picker, the phone sheet and the settings fields drifted apart — no shared
// identity key, no shared badge vocabulary, no shared servability verdict. Here the builder is
// exercised on the catalog payload: the catalog item (identity-grouped, routes[]) plus the
// engine's own `choice` block.
//
// The browser file is loaded BOTH ways: require() (`rows` below, the Node path every consumer test
// uses) and vm.runInNewContext over the raw source (the <script src> path, which must publish
// window.CtmModelChoiceRows and nothing else).

const rows = require('../public/js/model-choice-rows.js');
// The words for a reason code are the catalogue's own table, and the page reaches it exactly the way
// session-model-picker.js publishes it (`HIDDEN_REASON_LABELS: delegateRoutePresentation.HIDDEN_REASON_LABELS`).
// Install the same object here so the builder is exercised against the real table, not a stub — and
// put the realm back the way it was when this file is done with it.
const presentation = require('../public/js/coding-session-model-presentation.js');
const ROWS_PRESENTATION = presentation.createDelegateRoutePresentation((agent) => agent);
const ROWS_REASON_LABELS = ROWS_PRESENTATION.HIDDEN_REASON_LABELS;
// The row builder words a route with this very function (session-model-picker.js:57, :2650
// re-exports it from the presentation module), so the realm carries it the way index.html does.
const ROWS_ROUTE_CHIP_LABEL = ROWS_PRESENTATION.routeChipLabel;
const savedReasonCarrier = globalThis.CtmSessionModelPicker;
globalThis.CtmSessionModelPicker = { HIDDEN_REASON_LABELS: ROWS_REASON_LABELS, routeChipLabel: ROWS_ROUTE_CHIP_LABEL };
test.after(() => {
  if (savedReasonCarrier === undefined) delete globalThis.CtmSessionModelPicker;
  else globalThis.CtmSessionModelPicker = savedReasonCarrier;
});

// ---------- fixtures (catalog payload shape; `route()` is the one defined above) ----------
// Two routes: Portkey wins the rank, DeepSeek Direct is ranked out with a reason code.
function deepseekFlash() {
  return {
    identity_id: 'deepseek-v4p1-flash',
    display_name: 'DeepSeek v4.1 Flash',
    model_id: 'deepseek-v4p1-flash',
    provider_type: 'portkey',
    provider_name: 'Portkey',
    routes: [
      route('portkey:example-route', 'portkey-example-route', 'Portkey', 'deepseek-v4p1-flash', 'portkey'),
      route('deepseek:direct', 'deepseek', 'DeepSeek', 'deepseek-v4p1-flash'),
    ],
    choice: {
      purpose: 'role:coding',
      servable: true,
      chosen: { registry_id: 'portkey:example-route', route: 'portkey-example-route', model: 'deepseek-v4p1-flash', reason: null },
      excluded: [{ registry_id: 'deepseek:direct', reason: 'circuit_open', retry_after_ms: 30000 }],
      offers: [],
    },
  };
}

function haiku() {
  return {
    identity_id: 'claude-haiku-4-5',
    display_name: 'Claude Haiku 4.5',
    model_id: 'claude-haiku-4-5-20251001',
    provider_type: 'anthropic',
    provider_name: 'Anthropic',
    routes: [route('anthropic:haiku', 'anthropic', 'anthropic', 'claude-haiku-4-5-20251001')],
    choice: {
      purpose: 'role:coding',
      servable: true,
      chosen: { registry_id: 'anthropic:haiku', route: 'anthropic', model: 'claude-haiku-4-5-20251001', reason: null },
      excluded: [],
      offers: [],
    },
  };
}

// One route, and that route is not servable for this purpose: listed, disabled, with its reason.
function geminiUnservable() {
  return {
    identity_id: 'gemini-3-pro',
    display_name: 'Gemini 3 Pro',
    model_id: 'gemini-3-pro',
    provider_type: 'google',
    provider_name: 'Google',
    routes: [route('google:gemini-3-pro', 'google', 'Google', 'gemini-3-pro')],
    choice: {
      purpose: 'role:coding',
      servable: false,
      chosen: null,
      excluded: [{ registry_id: 'google:gemini-3-pro', reason: 'native_wire_only' }],
      offers: [],
    },
  };
}

function rowsOf(groups) { return groups.flatMap((g) => g.rows); }
function rowByKey(groups, key) { return rowsOf(groups).filter((r) => r.key === key)[0] || null; }

// Claude Haiku 4.5 with TWO routes on ONE gateway
// integration, so the provider id alone cannot tell them apart (only the wire model id can). Shaped
// like the real payload: the route carries NO registry_id of its own (memda's publicSessionRoute,
// llm/model-catalog/parts/02-display-name.js:285-300) while the engine's chosen block names one —
// `anthropic:haiku-4-5`, the `${provider_id}:${model_id}` pair. The route's provider_name is the raw
// integration name the catalogue carries ("ANTHROPIC_API_KEY"), which is exactly what a route row must not show.
function haikuTwoRoutes() {
  const integration = 'ANTHROPIC_API_KEY';
  return {
    identity_id: 'claude-haiku-4-5',
    display_name: 'Claude Haiku 4.5',
    model_id: 'claude-haiku-4-5-20251001',
    provider_type: 'anthropic',
    provider_name: 'Anthropic',
    route_count: 2,
    preferred_registry_id: 'portkey-int-anthropic:claude-haiku-4-5',
    routes: [
      route(undefined, 'portkey-int-anthropic', integration, 'claude-haiku-4-5', 'portkey'),
      route(undefined, 'portkey-int-anthropic', integration, 'claude-haiku-4-5-20251001', 'portkey'),
    ],
    choice: {
      purpose: 'role:coding',
      servable: true,
      chosen: { registry_id: 'portkey-int-anthropic:claude-haiku-4-5', route: 'portkey-int-anthropic', model: 'claude-haiku-4-5', reason: null },
      excluded: [],
      offers: [],
    },
  };
}

// The <script src> path with neither page global present: the row builder's own mirrored route-chip
// rule answers (the module cannot require the presentation module).
function bareRealmRows() {
  const sandbox = {};
  vm.runInNewContext(SOURCE('model-choice-rows.js'), sandbox, { filename: 'public/js/model-choice-rows.js' });
  return sandbox.CtmModelChoiceRows;
}

// ===================================================================
// The file's two loading paths.
// ===================================================================
test('the file is a classic script: window.CtmModelChoiceRows in a browser realm, module.exports in Node', () => {
  assert.equal(typeof rows.buildChoiceGroups, 'function');
  assert.equal(typeof rows.routeRowsFor, 'function');
  assert.equal(typeof rows.reasonWords, 'function');
  assert.equal(rows.EMPTY_KEY, '__empty__');
  assert.equal(rows.CURRENT_GROUP_ID, 'current');

  // The <script src> path: no `module` in the sandbox, so only the global is published.
  const sandbox = {};
  vm.runInNewContext(SOURCE('model-choice-rows.js'), sandbox, { filename: 'public/js/model-choice-rows.js' });
  assert.ok(sandbox.CtmModelChoiceRows, 'the script publishes window.CtmModelChoiceRows');
  assert.equal(typeof sandbox.CtmModelChoiceRows.buildChoiceGroups, 'function');
});

// ===================================================================
// The Current group: the empty row first, then the row in use.
// ===================================================================
test('the Current group is first, and holds the empty row plus the row in use', () => {
  const value = { identity_id: 'deepseek-v4p1-flash', route: 'auto' };
  const { groups } = rows.buildChoiceGroups([deepseekFlash(), haiku()], { purpose: 'role:coding', value, empty: { label: 'Same as Chat' } });

  assert.equal(groups[0].id, 'current');
  assert.equal(groups[0].label, 'Current');
  assert.deepEqual(groups[0].rows.map((r) => r.key), ['__empty__', 'deepseek-v4p1-flash']);
  assert.equal(groups[0].rows[0].label, 'Same as Chat');
  assert.equal(groups[0].rows[0].data.item, null, 'the empty row carries no catalog item — choosing it saves null');
  assert.equal(groups[0].rows[0].current, false, 'a real value is in use, so the empty row is not the current one');
  assert.equal(groups[0].rows[1].current, true, 'the identity row the value names is the current one');
  assert.equal(groups[0].rows[1].label, 'DeepSeek v4.1 Flash', 'the row is the identity, not a provider · model string');
});

test('with no value the empty row is the current one; with no empty and no value there is no Current group', () => {
  const withEmpty = rows.buildChoiceGroups([haiku()], { value: null, empty: { label: 'Same as Chat' } }).groups;
  assert.deepEqual(withEmpty[0].rows.map((r) => r.key), ['__empty__']);
  assert.equal(withEmpty[0].rows[0].current, true);

  // A surface with no "none of these" row and nothing stored starts straight at the makers.
  const bare = rows.buildChoiceGroups([haiku()], { value: null }).groups;
  assert.deepEqual(bare.map((g) => g.id), ['maker:anthropic']);
  assert.equal(rowsOf(bare).some((r) => r.key === '__empty__'), false);
});

// ===================================================================
// Maker groups: first-appearance order, one row per model identity.
// ===================================================================
test('maker groups keep first-appearance order and carry one row per model identity', () => {
  const items = [deepseekFlash(), haiku(), { ...geminiUnservable(), provider_type: 'portkey', provider_name: 'Portkey' }];
  const { groups } = rows.buildChoiceGroups(items, { purpose: 'role:coding', value: null });

  assert.deepEqual(groups.map((g) => g.id), ['maker:portkey', 'maker:anthropic'], 'Portkey appears first, so Portkey is the first maker group');
  assert.deepEqual(groups.map((g) => g.label), ['Portkey', 'Anthropic'], 'the group label is the maker display name');
  assert.deepEqual(groups[0].rows.map((r) => r.key), ['deepseek-v4p1-flash', 'gemini-3-pro']);
  assert.deepEqual(groups[0].rows.map((r) => r.label), ['DeepSeek v4.1 Flash', 'Gemini 3 Pro']);

  // A repeated identity (the same model listed twice by the walk) is one row, not two.
  const dupe = rows.buildChoiceGroups([haiku(), haiku()], { value: null }).groups;
  assert.deepEqual(dupe[0].rows.map((r) => r.key), ['claude-haiku-4-5']);
});

test('a maker group falls back to provider_type then to a literal when the payload names no maker', () => {
  const noName = { identity_id: 'x', display_name: 'X', provider_type: 'weird', routes: [], choice: { servable: true, chosen: null, excluded: [] } };
  const { groups } = rows.buildChoiceGroups([noName], { value: null });
  assert.equal(groups[0].id, 'maker:weird');
  assert.equal(groups[0].label, 'weird');

  const naked = { identity_id: 'y', display_name: 'Y', routes: [] };
  assert.equal(rows.buildChoiceGroups([naked], { value: null }).groups[0].label, 'Other');
});

// ===================================================================
// Badges: Selected, and the route count.
// ===================================================================
test('the Selected badge is tone accent and marks only the value identity', () => {
  const value = { identity_id: 'claude-haiku-4-5', route: 'auto' };
  const { groups } = rows.buildChoiceGroups([deepseekFlash(), haiku()], { value });
  const haikuRow = rowByKey(groups, 'claude-haiku-4-5');
  const flashRow = rowByKey(groups, 'deepseek-v4p1-flash');
  const selected = (row) => (row.badges || []).filter((b) => b.text === 'Selected');

  assert.deepEqual(selected(haikuRow), [{ text: 'Selected', tone: 'accent' }]);
  assert.deepEqual(selected(flashRow), [], 'the model that is not in use carries no Selected badge');
});

test('a route-count badge appears only when more than one route serves the identity', () => {
  const { groups } = rows.buildChoiceGroups([deepseekFlash(), haiku()], { value: null });
  const count = (row) => (row.badges || []).filter((b) => /routes$/.test(b.text));

  assert.deepEqual(count(rowByKey(groups, 'deepseek-v4p1-flash')), [{ text: '2 routes', tone: 'count' }]);
  assert.deepEqual(count(rowByKey(groups, 'claude-haiku-4-5')), [], 'one route is not worth a badge');

  // The catalog's own route_count wins when it is present (the walk may have trimmed routes[]).
  const item = { ...deepseekFlash(), route_count: 3, routes: [deepseekFlash().routes[0]] };
  assert.deepEqual(count(rows.buildChoiceGroups([item], { value: null }).groups[0].rows[0]), [{ text: '3 routes', tone: 'count' }]);
});

// ===================================================================
// The sublabel: what the engine picks on its own, vs what is pinned.
// ===================================================================
test('the sublabel reads "Auto · <route chip>" for an auto value and "<route chip> (pinned)" for a pin', () => {
  const auto = rows.buildChoiceGroups([deepseekFlash()], { value: { identity_id: 'deepseek-v4p1-flash', route: 'auto' } }).groups;
  assert.equal(rowByKey(auto, 'deepseek-v4p1-flash').sublabel, 'Auto · Portkey · example-route');

  const pinned = rows.buildChoiceGroups([deepseekFlash()], { value: { identity_id: 'deepseek-v4p1-flash', route: 'deepseek:direct' } }).groups;
  assert.equal(rowByKey(pinned, 'deepseek-v4p1-flash').sublabel, 'Direct · deepseek (pinned)', 'the pinned route names its own route');

  // A pinned value whose route the walk did not carry keeps the stored registry id (the session
  // picker's own fallback, session-model-picker.js:1686) rather than inventing a chip for it.
  const gone = rows.buildChoiceGroups([deepseekFlash()], { value: { identity_id: 'deepseek-v4p1-flash', route: 'portkey:gone' } }).groups;
  assert.equal(rowByKey(gone, 'deepseek-v4p1-flash').sublabel, 'portkey:gone (pinned)');

  // No chosen route (nothing servable) and no value: no summary to show.
  const none = rows.buildChoiceGroups([geminiUnservable()], { value: null }).groups;
  assert.equal(rowByKey(none, 'gemini-3-pro').sublabel, '');
});

// ===================================================================
// The sublabel words the route the way the LEAD/DELEGATE dialog's route chip does —
// never by the raw provider/registry id the catalogue happens to carry.
// ===================================================================
test('the sublabel is the route chip label, and a page without the presentation module mirrors it exactly', () => {
  const item = haikuTwoRoutes();
  const value = { identity_id: 'claude-haiku-4-5', route: 'auto' };
  const sublabelOf = (api) => rowByKey(api.buildChoiceGroups([item], { value: value }).groups, 'claude-haiku-4-5').sublabel;

  // The page's own function (the realm installed it above, as index.html loads it).
  assert.equal(sublabelOf(rows), 'Auto · Portkey · int-anthropic');
  assert.equal(sublabelOf(rows), 'Auto · ' + ROWS_ROUTE_CHIP_LABEL(item.routes[0]),
    'the sublabel is the dialog function’s own wording, not a second spelling of it');

  // The rule the module mirrors for a page that carries neither global, pinned against the module
  // itself — the two must never drift.
  const bare = bareRealmRows();
  assert.equal(sublabelOf(bare), sublabelOf(rows), 'the mirrored rule and the page function agree');
  for (const route_ of [item.routes[0], item.routes[1], deepseekFlash().routes[0], deepseekFlash().routes[1],
    { provider_id: 'portkey-int-example-modal', connection_kind: 'portkey' },
    { provider_id: 'a-very-long-provider-id-that-runs-past-the-cap', connection_kind: 'direct' },
    { provider_id: 'claude_cli', connection_kind: 'claude_cli' }]) {
    const chip = ROWS_ROUTE_CHIP_LABEL(route_);
    const mirroredItem = { identity_id: 'x', display_name: 'X', routes: [{ ...route_, registry_id: 'r:x' }], choice: { servable: true, chosen: { registry_id: 'r:x', route: route_.provider_id, model: 'm' }, excluded: [] } };
    assert.equal(bareRealmRows().buildChoiceGroups([mirroredItem], { value: { identity_id: 'x', route: 'auto' } }).groups[0].rows[0].sublabel,
      'Auto · ' + chip, `${JSON.stringify(route_)} mirrors to ${chip}`);
  }

  // …and the raw ids never reach the row: not the provider/registry id, not the integration name.
  const shown = sublabelOf(rows);
  assert.doesNotMatch(shown, /portkey-int-anthropic/, 'no raw provider id');
  assert.doesNotMatch(shown, /anthropic:haiku-4-5/, 'no registry id');
  assert.doesNotMatch(shown, /ANTHROPIC_API_KEY/, 'no raw integration name');
});

// ===================================================================
// Exactly ONE route is chosen. Claude Haiku 4.5 has two routes on one provider
// (the same model id and its dated sibling), so the
// provider-id fallback marked both of them "chosen".
// ===================================================================
test('exactly one route row is chosen — the engine’s own route, never both of one provider', () => {
  const item = haikuTwoRoutes();
  // The trap: two routes of ONE identity on ONE provider, and
  // the catalogue route carries no registry_id of its own, so a provider-id join answers for both.
  assert.equal(item.routes.length, 2);
  assert.equal(item.routes[0].provider_id, item.routes[1].provider_id);
  assert.equal(item.routes[0].provider_id, item.choice.chosen.route, 'both routes match the chosen block by provider id');
  assert.equal(item.routes[0].registry_id, undefined, 'a public catalogue route carries no registry_id');
  assert.notEqual(item.routes[0].model_id, item.routes[1].model_id, 'only the wire model id tells them apart');

  const entries = rows.routeRowsFor(item).slice(1);
  assert.deepEqual(entries.map((r) => r.state), ['chosen', 'available'], 'claude-haiku-4-5 is chosen and only it');
  assert.equal(entries[0].label, 'Portkey · int-anthropic · claude-haiku-4-5', 'the chosen row is the one the engine picked');

  // The brief's own spelling: on a payload that does carry registry ids, the chosen block's
  // registry_id picks the row — the dated route is not marked chosen as well.
  const withIds = { ...item, routes: item.routes.map((r) => ({ ...r, registry_id: r.provider_id + ':' + r.model_id })) };
  assert.deepEqual(rows.routeRowsFor(withIds).slice(1).map((r) => r.state), ['chosen', 'available']);

  // The same rule in the mirrored realm (no page globals): the two never disagree. (Its arrays are
  // vm-realm arrays, so they are read as plain values before comparing.)
  assert.deepEqual(plain(bareRealmRows().routeRowsFor(item).slice(1).map((r) => r.state)), ['chosen', 'available']);

  // A payload whose chosen block names no registry_id at all joins on the same provider/model pair —
  // never on the provider alone, which is what marked both routes of this identity.
  const legacy = { identity_id: 'q', display_name: 'Q', model_id: 'q', routes: [{ provider_id: 'acme', provider_name: 'Acme', model_id: 'q' }], choice: { servable: true, chosen: { route: 'acme', model: 'q' }, excluded: [] } };
  assert.equal(rows.routeRowsFor(legacy)[1].state, 'chosen');
});

// ===================================================================
// A route row reads "<route chip> · <model id>" — not the raw integration name the
// catalogue carries ("ANTHROPIC_API_KEY · claude-haiku-4-5").
// ===================================================================
test('route rows are the route chip label plus the model id', () => {
  const entries = rows.routeRowsFor(haikuTwoRoutes());
  assert.deepEqual(entries.slice(1).map((r) => r.label), [
    'Portkey · int-anthropic · claude-haiku-4-5',
    'Portkey · int-anthropic · claude-haiku-4-5-20251001',
  ], 'the route chip label plus the model id, never provider_name');
  for (const entry of entries.slice(1)) assert.doesNotMatch(entry.label, /ANTHROPIC_API_KEY/);

  // The gateway/direct wording comes from the route's own connection_kind.
  assert.deepEqual(rows.routeRowsFor(deepseekFlash()).slice(1).map((r) => r.label), [
    'Portkey · example-route · deepseek-v4p1-flash',
    'Direct · deepseek · deepseek-v4p1-flash',
  ]);
  // …and the same in the mirrored realm.
  assert.deepEqual(plain(bareRealmRows().routeRowsFor(deepseekFlash()).slice(1).map((r) => r.label)),
    rows.routeRowsFor(deepseekFlash()).slice(1).map((r) => r.label));
});

// ===================================================================
// An identity nothing can serve is LISTED, disabled, with its reason.
// ===================================================================
test('choice.servable === false renders the row disabled with its reason words', () => {
  const { groups } = rows.buildChoiceGroups([geminiUnservable()], { value: null });
  const row = rowByKey(groups, 'gemini-3-pro');
  assert.deepEqual(row.disabled, { reason: 'native API only' }, 'the reason code is worded by the shared table');
  assert.equal(row.label, 'Gemini 3 Pro', 'the row is still listed — never silently dropped');

  // The words are the page's own table, read at call time; a code it does not know passes through raw.
  const g = globalThis;
  const saved = g.CtmSessionModelPicker;
  try {
    g.CtmSessionModelPicker = { HIDDEN_REASON_LABELS: { circuit_open: 'circuit is open' } };
    assert.equal(rows.reasonWords('circuit_open'), 'circuit is open', 'the carrier the session picker publishes is read');
    assert.equal(rows.reasonWords('who_knows'), 'who_knows', 'an unknown code passes through unchanged');
  } finally {
    g.CtmSessionModelPicker = saved;
  }
  assert.equal(rows.reasonWords('native_wire_only'), 'native API only', 'the catalogue table is back');
  assert.equal(rows.reasonWords('circuit_open'), 'circuit_open',
    'the checked-in table has no words for the ranker codes, so the raw code is what shows');

  // An item with no identity at all: choice.reason says so.
  const noIdentity = { display_name: 'Ghost', routes: [], choice: { servable: false, chosen: null, excluded: [], reason: 'no_identity' } };
  assert.equal(rows.buildChoiceGroups([noIdentity], { value: null }).groups[0].rows[0].disabled.reason, 'no_identity',
    'an unmapped reason code is shown raw rather than invented');
});

// ===================================================================
// The search string the shared matcher scores.
// ===================================================================
test('search carries the display name, the model id and every route provider/model', () => {
  const { groups } = rows.buildChoiceGroups([deepseekFlash()], { value: null });
  const search = rowByKey(groups, 'deepseek-v4p1-flash').search;
  for (const part of ['DeepSeek v4.1 Flash', 'deepseek-v4p1-flash', 'Portkey', 'DeepSeek']) {
    assert.match(search, new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${part} is searchable`);
  }
});

// ===================================================================
// routeRowsFor — what the field's detail pane draws.
// ===================================================================
test('routeRowsFor leads with Auto and gives every route the engine own verdict', () => {
  const entries = rows.routeRowsFor(deepseekFlash());

  assert.deepEqual(entries[0], { key: 'auto', label: 'Auto (engine picks)', chosen: 'Portkey · example-route' },
    'Auto names the route the engine would run — in the route chip wording — so the person can see the verdict before choosing');
  assert.deepEqual(entries.slice(1), [
    { registry_id: 'portkey:example-route', label: 'Portkey · example-route · deepseek-v4p1-flash', state: 'chosen' },
    { registry_id: 'deepseek:direct', label: 'Direct · deepseek · deepseek-v4p1-flash', state: 'excluded:circuit_open' },
  ]);

  // Nothing chosen and nothing excluded: the routes are simply available.
  const available = rows.routeRowsFor({
    identity_id: 'p', display_name: 'P', model_id: 'p', routes: [route('r1', 'acme', 'Acme', 'p')],
    choice: { servable: true, chosen: null, excluded: [], offers: [{ registry_id: 'r1' }] },
  });
  assert.equal(available[0].chosen, null);
  assert.deepEqual(available[1], { registry_id: 'r1', label: 'Direct · acme · p', state: 'available' },
    'an offered route is available, not chosen');

  // A chosen block that names no registry_id still joins the route: on the provider/model pair the
  // registry id is composed from, never on the provider id alone.
  const legacy = rows.routeRowsFor({
    identity_id: 'q', display_name: 'Q', model_id: 'q', routes: [{ provider_id: 'acme', provider_name: 'Acme', model_id: 'q' }],
    choice: { servable: true, chosen: { route: 'acme', model: 'q' }, excluded: [] },
  });
  assert.equal(legacy[1].state, 'chosen');
});

// ===================================================================
// The read-through helpers a field's button text needs between walks.
// ===================================================================
test('displayNameFor / routeFor / chosenRouteFor / identityOf read the item the row wraps', () => {
  const item = deepseekFlash();
  assert.equal(rows.identityOf(item), 'deepseek-v4p1-flash');
  assert.equal(rows.displayNameFor(item), 'DeepSeek v4.1 Flash');
  assert.equal(rows.routeFor(item, 'deepseek:direct').provider_name, 'DeepSeek');
  assert.equal(rows.routeFor(item, 'nope'), null);
  assert.equal(rows.chosenRouteFor(item).registry_id, 'portkey:example-route');
  assert.equal(rows.chosenRouteFor(haiku()).registry_id, 'anthropic:haiku');
});

// ===================================================================
// The documented signature is positional; both spellings are one call.
// ===================================================================
test('buildChoiceGroups accepts the positional spelling buildChoiceGroups(items, purpose, value)', () => {
  const value = { identity_id: 'claude-haiku-4-5', route: 'auto' };
  const positional = rows.buildChoiceGroups([deepseekFlash(), haiku()], 'role:coding', value);
  const options = rows.buildChoiceGroups([deepseekFlash(), haiku()], { purpose: 'role:coding', value });
  assert.deepEqual(positional.groups.map((g) => g.id), options.groups.map((g) => g.id));
  assert.deepEqual(positional.groups[0].rows.map((r) => r.key), options.groups[0].rows.map((r) => r.key));
  assert.equal(rowByKey(positional.groups, 'claude-haiku-4-5').badges[0].text, 'Selected');
});
