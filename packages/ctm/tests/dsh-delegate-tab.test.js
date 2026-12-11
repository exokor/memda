'use strict';

// A DeepSeek Harness (`dsh`) lead's model picker gets its Delegate tab, and the
// New Session card's Auto option stops claiming "DeepSeek on Portkey" when the server will resolve
// the user's own delegate pick instead.
//
//   * A dsh tab picker shows Lead + Delegate; the Delegate tab lists ROUTED rows only (dsh
//     can never delegate natively), served by any provider that can run either worker harness
//     (the Models tab's own dsh row source); its one non-routed row DESCRIBES the inherit-lead
//     bottom rung ("Same as this tab's model") and is never a write target (the pref store's lanes
//     are native/routed/inherit).
//   * Picking a routed row writes `session:<ctmSessionId>` through the SAME write path the
//     claude/codex/opencode Delegate tabs use (`PUT /api/models/delegate-prefs?ctm_session_id=<id>`).
//   * Every other agent's picker is unchanged.
//   * The card's Auto option resolves (default:dsh → default:claude → default:codex, first
//     ROUTED pick), else keeps today's DeepSeek wording.
//
// NOTE (reported, not patched): tests/session-model-picker-dsh.test.js:199-206 pins the OLD assembly
// (`['lead']`, "no dsh Delegate lane yet") — the exact gap this file closes. This
// file is that test's successor; the stale assertion is named in the worker report, never edited
// here (the file is not in this task's ownership).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ── the picker: module-level host surface (UMD `window` root) ────────────────────────────────────
// The write path runs through the private-model lifetime, so it is stubbed here with a real request
// RECORDER: every `request()` the client makes is captured verbatim, which is how the write path is asserted.

const calls = [];
let currentView = null;
const caches = new Map();
const viewTargets = new Map();

// The catalog the Delegate tab is built from: a Claude-only route, a Codex-only route, a route that
// can run both, and a non-routable provider (never a row for anyone).
const CATALOG = {
  providers: [
    { id: 'portkey-deepseek', name: 'Portkey DeepSeek', routable: true, upstream_apis: ['anthropic-messages'] },
    { id: 'openai-only', name: 'OpenAI Only', routable: true, upstream_apis: ['openai-responses'] },
    { id: 'both-faces', name: 'Both Faces', routable: true, upstream_apis: ['anthropic-messages', 'openai-responses'] },
    { id: 'dead-route', name: 'Dead Route', routable: false, upstream_apis: ['anthropic-messages'] },
  ],
  items: [
    {
      catalog_id: 'deepseek|deepseek-v4p1-flash', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash',
      identity_id: 'deepseek/deepseek-v4p1-flash', provider_name: 'DeepSeek', provider_type: 'deepseek', route_count: 1,
      routes: [{ provider_id: 'portkey-deepseek', model_id: 'deepseek-v4p1-flash', provider_name: 'Portkey DeepSeek', connection_kind: 'anthropic' }],
    },
    {
      catalog_id: 'openai|gpt-5.6-sol', model_id: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol',
      identity_id: 'openai/gpt-5.6-sol', provider_name: 'OpenAI', provider_type: 'openai', route_count: 1,
      routes: [{ provider_id: 'openai-only', model_id: 'gpt-5.6-sol', provider_name: 'OpenAI Only', connection_kind: 'responses' }],
    },
    {
      catalog_id: 'both|dual-face', model_id: 'dual-face', display_name: 'Dual Face',
      identity_id: 'both/dual-face', provider_name: 'Both', route_count: 1,
      routes: [{ provider_id: 'both-faces', model_id: 'dual-face', provider_name: 'Both Faces', connection_kind: 'anthropic' }],
    },
    {
      catalog_id: 'dead|gone', model_id: 'gone-1', display_name: 'Gone 1', identity_id: 'dead/gone-1',
      provider_name: 'Dead', route_count: 1,
      routes: [{ provider_id: 'dead-route', model_id: 'gone-1', provider_name: 'Dead Route' }],
    },
  ],
};

// GET /api/models/delegate-prefs?agent=dsh for an install that has stored NOTHING for dsh: Memda's
// own bottom rung, `{lane:'inherit-lead'}` — not a resolution, the question "the lead's own
// pair" (delegate-vendor-default.js).
const DSH_PREFS_UNSET = {
  effective: { lane: 'inherit-lead', model: '', route_id: '', identity_id: '', display: '', effort: '', source: 'vendor' },
  ladder: [
    { rung: 'session', value: null },
    { rung: 'default', value: null },
    { rung: 'vendor', value: { lane: 'inherit-lead', model: '', route_id: '', identity_id: '', display: '', effort: '', updated_at: null } },
  ],
};

// The same read with a SESSION pick stored (a routed worker on the Portkey DeepSeek route).
const DSH_PREFS_ROUTED = {
  effective: {
    lane: 'routed', model: 'deepseek-v4p1-flash', route_id: 'portkey-deepseek', identity_id: 'deepseek/deepseek-v4p1-flash',
    display: 'DeepSeek V4.1 Flash', effort: '', source: 'session',
  },
  ladder: [
    { rung: 'session', value: { lane: 'routed', model: 'deepseek-v4p1-flash', route_id: 'portkey-deepseek', identity_id: 'deepseek/deepseek-v4p1-flash', display: 'DeepSeek V4.1 Flash', effort: '', updated_at: null } },
    { rung: 'default', value: null },
    { rung: 'vendor', value: { lane: 'inherit-lead', model: '', route_id: '', identity_id: '', display: '', effort: '', updated_at: null } },
  ],
};

let prefsAnswer = DSH_PREFS_UNSET;
let optionsAnswer = { ok: true, agent: 'dsh', rows: [], cli_default: null };

function fakeLifetime() {
  return {
    capture: function(sessionId, agent, host) { return { sessionId: sessionId, agent: agent, host: host, readRevision: 0 }; },
    current: function() { return true; },
    cache: function(context, name) {
      var key = name + '|' + (context && context.agent);
      if (!caches.has(key)) caches.set(key, Object.create(null));
      return caches.get(key);
    },
    request: function(context, method, url, body) {
      calls.push({ method: method, url: url, body: body });
      if (method === 'GET' && String(url).indexOf('/lead-model/options') >= 0) {
        return Promise.resolve({ ok: true, status: 200, body: optionsAnswer });
      }
      if (method === 'GET' && String(url).indexOf('/delegate-prefs') >= 0) {
        return Promise.resolve({ ok: true, status: 200, body: prefsAnswer });
      }
      return Promise.resolve({ ok: true, status: 200, body: {} });
    },
    verify: function() { return Promise.resolve(true); },
    createView: function(context) { currentView = { context: context, disposed: false }; return currentView; },
    viewCurrent: function() { return true; },
    viewToken: function() { return 1; },
    viewTarget: function(view) { return viewTargets.get(view) || ''; },
    setViewTarget: function(view, value) { viewTargets.set(view, value); },
    disposeView: function() {},
    configurationChanged: function() {},
    bindHandle: function() { return true; },
    actions: {
      current: function() { return true; }, verify: async function() { return true; }, snapshot: function() { return null; },
      invalidate: function() {}, conflict: function() { return false; }, code: 'model_action_stale', guidance: '',
    },
    reads: {
      generation: function() { return 0; },
      bump: function() {},
      fresh: function() { return true; },
      consumed: function() { return true; },
      settled: function(envelope) { return envelope; },
      consume: function(context, operation) { return operation.start(); },
      read: function() { return { value: CATALOG, error: '', code: '', isCurrent: true }; },
    },
  };
}

global.window = { CtmPrivateModelLifetime: { createPrivateModelLifetime: fakeLifetime } };

// The detail pane (and the card's rows) are DOM, so `document` is a stub too — just enough for
// `el()`/`textLine()` to build the tree the renderer would receive (the shape the dsh picker test
// already uses).
function fakeNode(tag) {
  return {
    tagName: String(tag).toUpperCase(), className: '', textContent: '', children: [], dataset: {}, style: {},
    appendChild(child) { this.children.push(child); return child; },
    insertBefore(child) { this.children.push(child); return child; },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, focus() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
  };
}
global.document = { createElement: (tag) => fakeNode(tag), getElementById: () => null };

const picker = require('../public/js/session-model-picker');

function dshHost(sessions) {
  return {
    state: { sessions: sessions },
    session: (id) => sessions.get(id) || null,
    agentOf: (session) => (session && session.agentType) || '',
    currentModelOf: (session) => (session && session.meta && session.meta.model_id) || '',
    modelStateOf: () => null,
    modelSourceOf: () => '',
    leadEffortOf: () => '',
    labelFor: (id) => id,
    createSession: () => {},
    toast: () => {},
    repopulate: () => {},
    isOnScreen: () => true,
    fetchAllModelPages: () => Promise.resolve({ items: [], first: { providers: [] } }),
    servableAgents: picker.servableAgents,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    getPrivateAccess: () => null,
    privateAccess: null,
  };
}

function sessionsMap() {
  return new Map([
    ['d1', { id: 'd1', agentType: 'dsh', meta: { model_id: 'deepseek-v4p1-flash' } }],
    ['c1', { id: 'c1', agentType: 'claude', meta: { model_id: 'opus' } }],
  ]);
}

function dshTabs() {
  const h = dshHost(sessionsMap());
  const context = { host: h, agent: 'dsh', sessionId: 'd1', readRevision: 0 };
  return picker.buildTabs('d1', 'dsh', context);
}

async function loadedRows(agent) {
  const h = dshHost(sessionsMap());
  const context = { host: h, agent: agent, sessionId: 'd1', readRevision: 0 };
  const built = picker.buildTabs('d1', agent, context);
  const tab = built.tabs.filter((t) => t.id === 'delegate')[0];
  const loaded = await tab.loadRows(undefined);
  return { tab: tab, loaded: loaded, rows: loaded.groups.flatMap((group) => group.rows), groups: loaded.groups };
}

// ── ───────────────────────────────────────────────────────────────────────────────────────
test('a dsh tab is assembled with a Lead and a Delegate tab', () => {
  const built = dshTabs();
  assert.deepEqual(built.tabs.map((t) => t.id), ['lead', 'delegate'], 'the dsh Delegate lane exists now');
  assert.equal(built.tabs[1].label, 'Delegate');
  assert.equal(built.tabs[1].sublabel, 'used by /delegate');
  // Every switchable agent keeps both tabs (unchanged).
  const claude = picker.buildTabs('c1', 'claude', { host: dshHost(sessionsMap()), agent: 'claude', sessionId: 'c1', readRevision: 0 });
  assert.deepEqual(claude.tabs.map((t) => t.id), ['lead', 'delegate']);
});

test('the dsh Delegate tab lists ROUTED rows only — no native group, no native row', async () => {
  prefsAnswer = DSH_PREFS_UNSET;
  const { groups, rows } = await loadedRows('dsh');
  assert.deepEqual(groups.map((g) => g.id), ['default', 'routed:openai', 'routed:deepseek', 'routed:both'], 'no `native` group for a routed-only lead');
  const selectable = rows.filter((row) => !row.disabled);
  assert.ok(selectable.length >= 3, 'the routed rows are selectable');
  for (const row of selectable) {
    assert.equal(row.data.lane, 'routed', 'nothing a dsh lead can pick takes a native lane');
  }
  assert.equal(rows.some((row) => row.data.lane === 'native' || row.data.lane === 'inherit'), false, 'no native/inherit row is offered');
});

test('a routed-only lead is served by any provider that can run EITHER worker harness', async () => {
  prefsAnswer = DSH_PREFS_UNSET;
  const { rows } = await loadedRows('dsh');
  const routes = rows.filter((row) => !row.disabled).map((row) => row.data.route_id).sort();
  assert.deepEqual(routes, ['both-faces', 'openai-only', 'portkey-deepseek'], 'claude-only + codex-only + both; the non-routable provider is no row');
  // The SAME catalog under a claude lead hides the codex-only route: the union really is dsh-specific.
  const claudeRows = picker.buildDelegateRows({
    agent: 'claude', prefs: { effective: null, ladder: [] }, nativeRows: [], catalog: CATALOG,
    catalogError: '', cliDefault: null, servableAgents: picker.servableAgents, labelFor: (id) => id, leadLabel: '',
  }).groups.flatMap((group) => group.rows);
  assert.deepEqual(claudeRows.filter((row) => row.data.lane === 'routed').map((row) => row.data.route_id).sort(),
    ['both-faces', 'portkey-deepseek'], 'a claude lead keeps its own servability');
});

test('the Delegate tab’s non-routed row DESCRIBES the inherit-lead rung, and is no write target', async () => {
  prefsAnswer = DSH_PREFS_UNSET;
  const { rows } = await loadedRows('dsh');
  const dflt = rows.filter((row) => row.data.lane === 'inherit-lead')[0];
  assert.ok(dflt, 'the bottom rung is described on the tab');
  assert.equal(dflt.label, "Same as this tab's model", 'the lead’s own pair — never a vendor literal (the old claude rung, ‘Sonnet’)');
  assert.equal(dflt.current, true, 'nothing stored ⇒ this IS the effective pick');
  assert.equal(dflt.badges.some((b) => b.text === 'Selected'), true);
  assert.equal(dflt.badges.some((b) => b.text === 'Vendor default'), true);
  assert.equal(String((dflt.disabled || {}).reason || '').indexOf('Clear this session') >= 0, true, 'the store has no inherit-lead lane — the row states the fallback, it never writes it');
  assert.equal(rows.some((row) => row.label === 'Sonnet' || row.data.model === 'sonnet'), false, 'no claude vendor literal is ever offered for dsh');
});

test('with a routed session pick stored, that row is the current one and the rung is not', async () => {
  prefsAnswer = DSH_PREFS_ROUTED;
  const { rows } = await loadedRows('dsh');
  const current = rows.filter((row) => row.current);
  assert.deepEqual(current.map((row) => row.key), ['r:deepseek|deepseek-v4p1-flash']);
  assert.equal(rows.filter((row) => row.data.lane === 'inherit-lead')[0].current, false);
});

// ── ───────────────────────────────────────────────────────────────────────────────────────
test('picking a routed row writes session:<id> through the existing delegate write path', async () => {
  prefsAnswer = DSH_PREFS_UNSET;
  calls.length = 0;
  const { tab, rows } = await loadedRows('dsh');
  const row = rows.filter((r) => r.data.route_id === 'portkey-deepseek' && !r.disabled)[0];
  assert.ok(row, 'the routed row is there');
  tab.detail(row);                       // the renderer draws the detail pane before an action is clicked
  const result = await tab.onApply(row, 'session');
  assert.deepEqual(result, { ok: true }, 'the write succeeded');
  const writes = calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(writes, [{
    method: 'PUT',
    url: '/api/models/delegate-prefs?ctm_session_id=d1',
    body: {
      scope_key: 'session:d1', lane: 'routed', model: 'deepseek-v4p1-flash',
      identity_id: 'deepseek/deepseek-v4p1-flash', route_id: 'portkey-deepseek',
      display: 'DeepSeek V4.1 Flash', effort: '',
    },
  }], 'exactly one routed PUT, under this session’s scope');
});

test('"Use and make default" adds the dsh default rung on top of the session write', async () => {
  prefsAnswer = DSH_PREFS_UNSET;
  calls.length = 0;
  const { tab, rows } = await loadedRows('dsh');
  const row = rows.filter((r) => r.data.route_id === 'openai-only' && !r.disabled)[0];
  tab.detail(row);
  const result = await tab.onApply(row, 'session+default');
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls.filter((c) => c.method === 'PUT').map((c) => c.body.scope_key), ['session:d1', 'default:dsh'], 'default:dsh is a real scope for a dsh lead');
});

// ── ───────────────────────────────────────────────────────────────────────────────────────
test('claude/codex/opencode Delegate tabs are unchanged — native rows first, same rows', async () => {
  const claude = picker.buildDelegateRows({
    agent: 'claude', prefs: { effective: { lane: 'native', model: 'sonnet', source: 'default' }, ladder: [] },
    nativeRows: [{ value: 'sonnet', label: 'Sonnet', kind: 'alias' }], catalog: CATALOG, catalogError: '',
    cliDefault: null, servableAgents: picker.servableAgents, labelFor: (id) => id, leadLabel: 'Opus',
  });
  assert.deepEqual(claude.groups.map((g) => g.id), ['native', 'routed:deepseek', 'routed:both'], 'the native group is still first for everyone else');
  assert.deepEqual(claude.groups[0].rows.map((r) => r.key), ['n:inherit', 'n:sonnet']);
  assert.equal(claude.groups[0].rows[0].label, 'Same as lead', 'no dsh wording leaks into another agent’s rows');
  assert.equal(claude.groups[0].rows[0].disabled, undefined, 'the native rows stay writable');
});

test('a native/inherit pick is still badged as before — the dsh lane changes nothing', () => {
  const prefs = {
    effective: { lane: 'native', model: 'sonnet', source: 'vendor' },
    ladder: [{ rung: 'vendor', value: { lane: 'native', model: 'sonnet' } }],
  };
  assert.deepEqual(picker.statusBadges({ lane: 'native', model: 'sonnet' }, prefs).map((b) => b.text), ['Selected', 'Vendor default']);
  assert.deepEqual(picker.statusBadges({ lane: 'inherit', model: '' }, { effective: null, ladder: [] }), []);
});

// ── The New Session card's Auto option ─────────────────────────────────────────────
// The shipped module, run in a vm context against a DOM stub (the convention of
// tests/new-session-agent-grid-remote-dsh.test.js) — with one addition: `#ns-agent` must have a
// parentNode, because that is where the dsh Model row is inserted.

const GRID_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'new-session-agent-grid.js'), 'utf8');

function makeNode(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(), id: '', className: '', value: '', innerHTML: '',
    title: '', disabled: false, dataset: {}, attributes: {}, children: [], parentNode: null, onclick: null,
    style: { display: '', setProperty() {} },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    insertBefore(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; return child; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    addEventListener() {}, focus() {}, classList: { add() {}, remove() {} },
  };
  return el;
}

function loadGrid(prefsByAgent, opts) {
  const options = opts || {};
  const byId = new Map();
  const grid = makeNode('div');
  grid.id = 'ns-agent-grid';
  byId.set('ns-agent-grid', grid);
  const hidden = makeNode('input');
  hidden.id = 'ns-agent';
  const container = makeNode('div');
  container.appendChild(hidden);          // `_ensureDshModelRow` inserts after it — it needs a parent
  byId.set('ns-agent', hidden);
  const fields = [];
  const document = {
    getElementById(id) {
      // The dsh Model control is the shared picker FIELD (`#ns-dsh-model-field`); the old
      // own-key `<select id="ns-dsh-model">` was removed. Reading that id is a stale-DOM read, so it
      // fails LOUDLY instead of auto-vivifying an empty div that silently answers ''.
      if (id === 'ns-dsh-model') {
        throw new Error('stale DOM read: #ns-dsh-model is gone — the dsh model control is CtmModelPicker.field (#ns-dsh-model-field)');
      }
      if (!byId.has(id)) byId.set(id, makeNode('div'));
      return byId.get(id);
    },
    createElement: (tag) => makeNode(tag),
    querySelector: () => null, querySelectorAll: () => [], body: makeNode('body'),
  };
  const fetched = [];
  const context = {
    console: console,
    document: document,
    state: { token: 'test-token' },
    providerIconSvg: (agent) => '<svg data-agent="' + agent + '"></svg>',
    _selectAgentCard: () => {},
    // The shared picker the grid mounts for the dsh Model row, stubbed with the real field's own
    // button rule (public/js/model-picker-field.js `buttonText()`): an empty value paints
    // `spec.empty.label`, a pinned value paints its display. The test reads THIS text — the widget the
    // grid actually mounts — never a removed `<select>`.
    CtmModelPicker: {
      field: (host, spec) => {
        const button = makeNode('span');
        button.className = 'ctm-model-field-label';
        const painted = { value: spec.value === undefined ? null : spec.value };
        const paint = () => {
          button.textContent = painted.value
            ? String(painted.value.display || painted.value.identity_id || '')
            : String((spec.empty && spec.empty.label) || 'Choose a model');
        };
        paint();
        if (host && typeof host.appendChild === 'function') host.appendChild(button);
        const handle = {
          spec: spec,
          button: button,
          setValue(next) { painted.value = next || null; paint(); },
          setDisabled() {},
          destroy() { if (button.parentNode) button.parentNode.removeChild(button); },
        };
        fields.push(handle);
        return handle;
      },
    },
    fetch: (url) => {
      fetched.push(String(url));
      if (String(url).indexOf('/api/models/available-agents') >= 0) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, agents: {}, claude: true, dsh: true }) });
      }
      const agent = /agent=([a-z]+)/.exec(String(url));
      const body = (prefsByAgent || {})[agent && agent[1]];
      if (options.delegateReadFails) return Promise.reject(new Error('memda down'));
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body || {}) });
    },
  };
  if (options.routes) context.fetchAllModelPages = () => Promise.resolve(options.routes);
  context.window = context;
  vm.createContext(context);
  vm.runInContext(GRID_SOURCE, context, { filename: 'new-session-agent-grid.js' });
  return { context, document, grid, fetched, fields };
}

// The Auto text, read off the picker FIELD the grid mounts (the removed own-key `<select>` is
// gone — `#ns-dsh-model` now throws, see loadGrid). The real widget's rule for an empty value is
// `spec.empty.label` (public/js/model-picker-field.js `buttonText()`), which is what the stub paints.
function autoOption(client) {
  assert.ok(client.fields.length, 'the grid mounted CtmModelPicker.field for the dsh Model row');
  return client.fields[client.fields.length - 1].button.textContent;
}

const ROUTED_DSH = { effective: { lane: 'routed', model: 'deepseek-v4p1-flash', route_id: 'portkey-deepseek', display: 'DeepSeek V4.1 Flash', source: 'default' } };
const ROUTED_CLAUDE = { effective: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', display: 'GLM 5.2', source: 'default' } };
const NATIVE_CLAUDE = { effective: { lane: 'native', model: 'sonnet', display: 'Sonnet', source: 'default' } };

test('a usable default:dsh pick names the model in the Auto option', async () => {
  const client = loadGrid({ dsh: ROUTED_DSH, claude: NATIVE_CLAUDE });
  await client.context.NewSessionAgentGrid.open();
  client.context.NewSessionAgentGrid.render({ ok: true });
  client.grid.children.filter((card) => card.dataset && card.dataset.value === 'dsh:')[0].onclick();
  assert.equal(autoOption(client), 'Auto (your delegate pick: DeepSeek V4.1 Flash)');
  // The read is the EXISTING endpoint, once per agent, in the server's own order.
  const reads = client.fetched.filter((u) => u.indexOf('delegate-prefs') >= 0);
  assert.deepEqual(reads.map((u) => /agent=([a-z]+)/.exec(u)[1]), ['dsh', 'claude', 'codex']);
});

test('a native pick is no answer — the next rung names it (default:claude, then default:codex)', async () => {
  const client = loadGrid({ dsh: { effective: { lane: 'inherit-lead', display: '', source: 'vendor' } }, claude: NATIVE_CLAUDE, codex: ROUTED_CLAUDE });
  await client.context.NewSessionAgentGrid.open();
  client.context.NewSessionAgentGrid.render({ ok: true });
  client.grid.children.filter((card) => card.dataset && card.dataset.value === 'dsh:')[0].onclick();
  assert.equal(autoOption(client), 'Auto (your delegate pick: GLM 5.2)', 'a native claude pick is skipped, never coerced');
});

test('with no usable pick the Auto option keeps the DeepSeek wording — and a failed read is not a guess', async () => {
  const none = loadGrid({ dsh: { effective: { lane: 'inherit-lead', display: '' } }, claude: NATIVE_CLAUDE, codex: NATIVE_CLAUDE });
  await none.context.NewSessionAgentGrid.open();
  none.context.NewSessionAgentGrid.render({ ok: true });
  none.grid.children.filter((card) => card.dataset && card.dataset.value === 'dsh:')[0].onclick();
  assert.equal(autoOption(none), 'Auto (DeepSeek on Portkey)');

  const failed = loadGrid({ dsh: ROUTED_DSH }, { delegateReadFails: true });
  await failed.context.NewSessionAgentGrid.open();
  failed.context.NewSessionAgentGrid.render({ ok: true });
  failed.grid.children.filter((card) => card.dataset && card.dataset.value === 'dsh:')[0].onclick();
  assert.equal(autoOption(failed), 'Auto (DeepSeek on Portkey)', 'an unreadable pref is unknown, never a claim');
});

test('the Auto option still sends no routeAlias/model — the server resolves', async () => {
  const client = loadGrid({ dsh: ROUTED_DSH });
  await client.context.NewSessionAgentGrid.open();
  client.context.NewSessionAgentGrid.render({ ok: true });
  client.grid.children.filter((card) => card.dataset && card.dataset.value === 'dsh:')[0].onclick();
  assert.equal(autoOption(client), 'Auto (your delegate pick: DeepSeek V4.1 Flash)', 'nothing is pinned, so the field still shows the Auto wording');
  assert.equal(client.context.NewSessionAgentGrid.dshRoutePick(), null);
});
