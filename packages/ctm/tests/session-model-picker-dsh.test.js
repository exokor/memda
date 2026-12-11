'use strict';

// The Lead picker and the chip for a DeepSeek Harness (`dsh`) tab.
//
//   * the Lead tab lists the OPTIONS BODY's rows: the live child's own models first, in a group
//     labelled `This route` (an in-place `session/set_config_option`), then one `Via gateway · <route>`
//     group per route;
//   * a gateway pick is an ordinary ROUTED pick — `{scope, model_id, route_id}` — and an in-route pick
//     carries NO `route_id`;
//   * the effort list is `DSH_EFFORTS`;
//   * `dsh_presession` presents with its own words, like OpenCode's "waiting for the first prompt"
//   * a dsh tab HAS a Delegate tab, and it is ROUTED-ONLY: its bottom rung is
// the inherit-lead row, described as "Same as this tab's model" — never a native row, never Sonnet;
//   * an unknown refusal code still renders the server's own `message` — `dsh_turn_in_flight` and
//     `dsh_option_unavailable` arrive that way.
//
// NOTE (reported, not patched): `public/js/private-model-lifetime.js`'s `capture()` still refuses any
// agent outside claude/codex/opencode, so `open()` never reaches `buildTabs` for a dsh session in the
// browser. This file therefore drives `buildTabs` with a stubbed lifetime — the picker's OWN assembly
// is what is under test here; the runtime gate is a separate, unowned file.

const test = require('node:test');
const assert = require('node:assert/strict');

// The picker is UMD: `window` is the module's `root`, so the host surface is stubbed BEFORE the
// require. The lifetime is stubbed for the same reason (only createView/cache/viewCurrent are reached
// while the tabs are assembled).
global.window = {
  CtmPrivateModelLifetime: {
    createPrivateModelLifetime: () => ({
      capture: () => null,
      createView: (context) => ({ context, disposed: false }),
      viewCurrent: () => true,
      cache: () => Object.create(null),
      setViewTarget: () => 1,
      viewToken: () => 1,
      viewTarget: () => '',
      disposeView: () => {},
      configurationChanged: () => {},
      actions: { current: () => true, verify: async () => true, snapshot: () => null, invalidate: () => {}, conflict: () => false, code: 'model_action_stale', guidance: '' },
      reads: { fresh: () => true, bump: () => {}, generation: () => 0, settled: () => true, consumed: () => false, consume: () => {}, read: () => Promise.resolve({}) },
    }),
  },
};

// The detail pane (where the Effort row lives) is DOM, so `document` is a stub too — just enough for
// `el()`/`textLine()` to build the tree the renderer would receive.
function fakeNode(tag) {
  return {
    tagName: String(tag).toUpperCase(), className: '', textContent: '', children: [], dataset: {}, style: {},
    appendChild(child) { this.children.push(child); return child; },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, focus() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
  };
}
global.document = { createElement: (tag) => fakeNode(tag) };

function nodesOf(root) {
  const out = [];
  const walk = (node) => { out.push(node); (node.children || []).forEach(walk); };
  walk(root);
  return out;
}

const picker = require('../public/js/session-model-picker');
const presenter = require('../public/js/coding-session-model-presentation');

// The two halves of a dsh options answer: the child's own models on its CURRENT route (no route_id),
// then the route×model gateway rows (step 4, half).
const DSH_OPTIONS = {
  ok: true,
  agent: 'dsh',
  source: 'dsh-routes',
  not_switchable_count: null,
  cli_default: null,
  lead_route: null,
  rows: [
    { kind: 'model', value: 'deepseek-v4p1-flash', label: 'deepseek-v4p1-flash' },
    { kind: 'model', value: 'deepseek-v4p1-pro', label: 'deepseek-v4p1-pro' },
    { kind: 'gateway', value: 'deepseek-v4p1-flash', route_id: 'portkey-deepseek', label: 'deepseek-v4p1-flash', sublabel: 'Portkey DeepSeek' },
    { kind: 'gateway', value: 'claude-sonnet-5-5', route_id: 'anthropic-oauth', label: 'claude-sonnet-5-5', sublabel: 'Anthropic OAuth' },
  ],
  efforts: { values: ['off', 'low', 'high'], model_default: null },
};

// A Claude catalog, so the "the catalog branch never runs for dsh" claim has something to ignore.
const CLAUDE_CATALOG = {
  providers: [{ id: 'p-ds', routable: true, upstream_apis: ['anthropic-messages'] }],
  items: [{
    catalog_id: 'deepseek|deepseek-v4p1-flash', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash',
    provider_type: 'deepseek', provider_name: 'DeepSeek', identity_id: 'deepseek/deepseek-v4p1-flash', route_count: 1,
    routes: [{ provider_id: 'p-ds', model_id: 'deepseek-v4p1-flash', provider_name: 'Portkey DeepSeek', connection_kind: 'anthropic' }],
  }],
};

function rowsFor(options, currentModelId = '') {
  const built = picker.buildLeadRows(options, currentModelId, null, null, {});
  return built.groups.flatMap((group) => group.rows);
}

function dshHost() {
  const sessions = new Map([
    ['d1', { id: 'd1', agentType: 'dsh', meta: { model_id: 'deepseek-v4p1-flash' } }],
    ['c1', { id: 'c1', agentType: 'claude', meta: { model_id: 'opus' } }],
  ]);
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
    fetchAllModelPages: () => Promise.resolve({ items: [], first: { providers: [] } }),
    servableAgents: picker.servableAgents,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    getPrivateAccess: () => null,
    privateAccess: null,
  };
}

test('the dsh Lead tab groups the in-route rows under "This route" and each gateway route under "Via gateway"', () => {
  const built = picker.buildLeadRows(DSH_OPTIONS, 'deepseek-v4p1-flash', null, null, {});
  assert.deepEqual(built.groups.map((g) => g.id), ['models', 'g:portkey-deepseek', 'g:anthropic-oauth']);
  const inRoute = built.groups[0];
  assert.equal(inRoute.label, 'This route', 'the child’s own models are the "This route" group');
  assert.deepEqual(inRoute.rows.map((r) => r.data.value), ['deepseek-v4p1-flash', 'deepseek-v4p1-pro']);
  // An in-route row is a plain native-shaped pick: value/label/kind, never a route.
  assert.deepEqual(inRoute.rows[0].data, { value: 'deepseek-v4p1-flash', label: 'deepseek-v4p1-flash', kind: 'model', provider: '' });
  assert.equal(inRoute.rows[0].current, true, 'the live route’s current model is the current row');
  const gatewayGroups = built.groups.slice(1);
  assert.deepEqual(gatewayGroups.map((g) => g.label), ['Via gateway · Portkey DeepSeek', 'Via gateway · Anthropic OAuth']);
  const gateway = gatewayGroups[0].rows[0];
  assert.equal(gateway.data.lane, 'routed', 'a gateway row rides the ordinary Claude gateway lane');
  assert.equal(gateway.data.model, 'deepseek-v4p1-flash');
  assert.equal(gateway.data.route_id, 'portkey-deepseek');
  assert.equal(gateway.badges[0].text, 'Portkey DeepSeek', 'the badge names the route, never the maker');
  assert.equal(gateway.badges[0].tone, 'gateway');
  assert.equal(gateway.current, true, 'the row the child is already running is the current one');
});

test('a dsh tab never runs the Claude catalog branch, even when a catalog is supplied', () => {
  const built = picker.buildLeadRows(DSH_OPTIONS, '', null, null, {
    catalog: CLAUDE_CATALOG, servableAgents: picker.servableAgents, labelFor: (v) => v,
  });
  assert.deepEqual(built.groups.map((g) => g.id), ['models', 'g:portkey-deepseek', 'g:anthropic-oauth'], 'no routed: groups');
  assert.equal(built.groups.some((g) => g.id.indexOf('routed:') === 0), false, 'the catalog groups are Claude/Codex/OpenCode only');
  // The same options as a claude answer DO produce the catalog group — the guard is dsh-specific.
  const claude = picker.buildLeadRows({ ...DSH_OPTIONS, agent: 'claude', rows: [] }, '', null, null, {
    catalog: CLAUDE_CATALOG, servableAgents: picker.servableAgents, labelFor: (v) => v,
  });
  assert.ok(claude.groups.some((g) => g.id.indexOf('routed:') === 0), 'claude still walks the catalog');
});

test('a gateway pick sends {scope, model_id, route_id}; an in-route pick sends model_id only', () => {
  const rows = rowsFor(DSH_OPTIONS, 'deepseek-v4p1-flash');
  const gateway = rows.find((r) => r.data.lane === 'routed' && r.data.route_id === 'anthropic-oauth');
  assert.deepEqual(picker.leadApplyBody(gateway, 'session', 'low', true),
    { scope: 'session', model_id: 'claude-sonnet-5-5', route_id: 'anthropic-oauth', effort: 'low' });
  const inRoute = rows.find((r) => !r.data.lane && r.data.value === 'deepseek-v4p1-pro');
  assert.deepEqual(picker.leadApplyBody(inRoute, 'session', 'high', true),
    { scope: 'session', model_id: 'deepseek-v4p1-pro', effort: 'high' });
  assert.equal(Object.hasOwn(picker.leadApplyBody(inRoute, 'session', 'high', true), 'route_id'), false, 'an in-route pick never names a route');
  // An effort-only change on the row the child is already running (no model_id at all).
  const current = rows.find((r) => r.current);
  assert.ok(current, 'the row the child runs is the current one');
  assert.deepEqual(picker.leadApplyBody(current, 'session', 'low', true), { scope: 'session', effort: 'low' });
});

test('a dsh row offers DSH_EFFORTS — [\'\', \'off\', \'low\', \'high\', \'max\'] — on both row shapes', () => {
  assert.deepEqual(picker.DSH_EFFORTS, ['', 'off', 'low', 'high', 'max']);
  const rows = rowsFor(DSH_OPTIONS);
  const gateway = rows.find((r) => r.data.lane === 'routed');
  assert.equal(gateway.data.route_id, 'portkey-deepseek');
  // The child's OWN published levels ride the body as `efforts`; the tab's ladder is the ACP
  // vocabulary, so an in-route row and a gateway row offer the same five choices.
  assert.deepEqual(DSH_OPTIONS.efforts.values, ['off', 'low', 'high']);
  const tab = picker.buildTabs('d1', 'dsh', { host: dshHost() }).tabs.find((t) => t.id === 'lead');
  for (const row of [rows.find((r) => !r.data.lane), gateway]) {
    const pane = tab.detail(row);
    const buttons = nodesOf(pane).filter((n) => n.className === 'memda-model-effort-choice');
    assert.deepEqual(buttons.map((b) => b.dataset.effort), ['', 'off', 'low', 'high', 'max'], row.key);
    assert.equal(nodesOf(pane).some((n) => String(n.textContent).indexOf('Claude Code’s own setting') >= 0), false,
      'the Effort note never claims Claude Code’s setting on a DeepSeek Harness tab');
  }
  // Another agent's ladder is untouched.
  const claudeTab = picker.buildTabs('c1', 'claude', { host: dshHost() }).tabs.find((t) => t.id === 'lead');
  const claudeButtons = nodesOf(claudeTab.detail({ key: 'l:sonnet', label: 'Sonnet', data: { value: 'sonnet', label: 'Sonnet', kind: 'alias' } }))
    .filter((n) => n.className === 'memda-model-effort-choice');
  assert.equal(claudeButtons.some((b) => b.dataset.effort === 'off'), false, 'off is a dsh level, not a Claude one');
});

test('a dsh tab is assembled with its Lead tab AND the routed-only Delegate tab', () => {
  const dsh = picker.buildTabs('d1', 'dsh', { host: dshHost() });
  assert.deepEqual(dsh.tabs.map((t) => t.id), ['lead', 'delegate'], 'a dsh tab gets the Delegate tab (routed rows only)');
  assert.equal(dsh.tabs[0].label, 'Lead');
  assert.equal(dsh.tabs[0].actions.some((a) => a.id === 'session+default'), true, 'the action exists…');
  const claude = picker.buildTabs('c1', 'claude', { host: dshHost() });
  assert.deepEqual(claude.tabs.map((t) => t.id), ['lead', 'delegate'], 'every other switchable agent keeps both');
});

test('"Use and make default" is disabled for dsh — the controller refuses any other scope', () => {
  const leadTab = picker.buildTabs('d1', 'dsh', { host: dshHost() }).tabs.find((t) => t.id === 'lead');
  const makeDefault = leadTab.actions.find((a) => a.id === 'session+default');
  assert.equal(makeDefault.disabled({ data: { value: 'deepseek-v4p1-pro' } }), true);
  assert.equal(makeDefault.title({ data: { value: 'deepseek-v4p1-pro' } }), 'DeepSeek Harness has no CTM-held default');
  assert.equal(leadTab.actions.find((a) => a.id === 'session').disabled({ data: { value: 'deepseek-v4p1-pro' } }), false, 'the plain session pick stays enabled');
});

test('dsh_presession presents the launch model as selected, worded like OpenCode’s presession', () => {
  const subject = {
    id: 'd1',
    model_owner: null,
    model_observation_health: { status: 'unavailable', reason: 'dsh_presession', owner: null, lastSuccessRevision: null },
  };
  const presentation = presenter.presentLeadModel({}, null, 'deepseek-v4p1-flash', subject);
  assert.equal(presentation.state, 'selected-awaiting-turn');
  assert.equal(presentation.modelId, 'deepseek-v4p1-flash');
  assert.equal(presentation.source, 'ctm:launch');
  assert.equal(presentation.healthReason, 'dsh_presession', 'the reason survives the closed vocabulary');
  assert.equal(presenter.authorityDetailNotes(presentation)[0], 'Health: unavailable · DeepSeek Harness is starting');
  // No launch model, and no owner: the honest unknown (still with its own reason).
  assert.equal(presenter.presentLeadModel({}, null, null, subject).state, 'unknown');
});

test('the dsh refusal codes render the server’s own message', () => {
  assert.equal(picker.leadErrorMessage(409, { code: 'dsh_turn_in_flight', message: 'A turn is in flight; the model switches after it.' }),
    'A turn is in flight; the model switches after it.');
  assert.equal(picker.leadErrorMessage(400, { code: 'dsh_option_unavailable', message: 'The harness no longer offers this option.' }),
    'The harness no longer offers this option.');
  // An unknown code with no message is still the status fallback, never a silent success.
  assert.equal(picker.leadErrorMessage(400, { code: 'dsh_option_unavailable' }), 'HTTP 400');
});
