'use strict';

// The Lead picker's
// CURRENT row must follow the SERVER's record, not the client's own presentation.
//
// Replay: a Claude session runs DeepSeek through a gateway route, so the options answer carries
// `lead_route: { route_id: 'portkey-team-modal', model: 'deepseek-v4p1-flash' }`. The
// session's model ledger still held an OLDER completed turn on `claude-opus-5-5` at effort `medium`,
// so the client presentation still headlined `claude-opus-5-5`/medium.
//
//   * This task — `rowCurrent(r)` returned true for the native `opus` row from that stale ledger
//     turn, so a NATIVE row was badged Current under a lead route. It now returns false whenever the
//     options answer carries `lead_route`: a gateway session's Current row is decided by the existing
//     routed rule (`leadRoutedBadges`) alone. The same stale turn also made the native row's
//     "Use for this session" silently dead, which is the user-visible bug the last test pins.
//   * The intent compare (`leadIntentMatches`, the disabled-Apply title, the `leadDraftFor`
//     seeding) is DEFERRED — the picker file is at its 2688-line freeze and the function-size view
//     forbids the module IIFE from growing, so no test here asserts it.
//
// The rows are driven through the REAL `buildLeadRows` (the seam tests/lead-row-route-circuit.test.js
// and tests/lead-owner-not-ready-footer.test.js use); the Apply/title assertions go through the real
// controller (`buildTabs` → `loadRows`), so nothing here is helper-only.

const test = require('node:test');
const assert = require('node:assert/strict');

// The picker is UMD: `window` is the module's `root`, so the host surface is stubbed BEFORE the
// require (only the lifetime's createView/viewCurrent/actions/reads are reached while tabs are built).
// `leadOptionsAnswer` is what the controller's own `readOptions` resolves with: null = the read is
// never accepted (the tabs still assemble, no options are loaded), an object = a real accepted answer.
let leadOptionsAnswer = null;
// …and the catalog read the tab makes beside it (`readCatalog` → `reads.read({ name: 'catalog' })`):
// null = the walk is still in flight (no routed rows assembled), an object = an accepted catalog.
let leadCatalogAnswer = null;
global.window = {
  CtmPrivateModelLifetime: {
    createPrivateModelLifetime: () => ({
      capture: () => ({ id: 'ctx' }),
      createView: (context) => ({ context, disposed: false }),
      viewCurrent: () => true,
      verify: async () => true,
      cache: () => Object.create(null),
      setViewTarget: () => 1,
      viewToken: () => 1,
      viewTarget: () => '',
      disposeView: () => {},
      configurationChanged: () => {},
      actions: { current: () => true, verify: async () => true, snapshot: () => null, invalidate: () => {}, conflict: () => false, code: 'model_action_stale', guidance: '' },
      reads: {
        fresh: () => true, bump: () => {}, generation: () => 0, settled: () => true,
        consumed: (loaded) => !!(loaded && loaded.value != null),
        consume: () => ({ value: leadOptionsAnswer }),
        read: (context, req) => (req && req.name === 'catalog' && leadCatalogAnswer
          ? { value: leadCatalogAnswer, pending: false, fresh: true }
          : { value: null, pending: true, fresh: true }),
      },
    }),
  },
};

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

const sessionPickerApi = require('../public/js/session-model-picker');

// The same Claude fixture tests/lead-owner-not-ready-footer.test.js uses.
const CLAUDE_OPTIONS = {
  ok: true, agent: 'claude', source: 'aliases+catalog', not_switchable_count: 3,
  cli_default: { value: 'opus', source: 'claude-settings' },
  lead_route: null,
  expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'thread-a', processGeneration: 0 },
  intent_revision: 0, intent: null, action_state: 'ready',
  rows: [
    { value: 'opus', label: 'Opus', kind: 'alias', sublabel: 'Always the latest Opus Claude Code offers' },
    { value: 'sonnet', label: 'Sonnet', kind: 'alias', sublabel: 'Always the latest Sonnet Claude Code offers' },
    { value: 'haiku', label: 'Haiku', kind: 'alias', sublabel: 'Always the latest Haiku Claude Code offers' },
    { value: 'claude-opus-5', label: 'Opus 5', kind: 'model', sublabel: 'claude-opus-5' },
  ],
};

// The gateway-route session: the route it runs.
const OWNER = { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'thread-a', processGeneration: 0 };
const DEEPSEEK_ROUTE = { route_id: 'portkey-team-modal', model: 'deepseek-v4p1-flash' };

// The catalog route that answer's `lead_route` names (the one provider serves the claude agent).
const CATALOG = {
  providers: [{ id: DEEPSEEK_ROUTE.route_id, routable: true, upstream_apis: ['anthropic-messages'], provider_name: 'team modal' }],
  items: [{
    catalog_id: 'deepseek|deepseek-v4p1-flash', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash',
    provider_type: 'deepseek', provider_name: 'DeepSeek', identity_id: 'deepseek/deepseek-v4p1-flash', route_count: 1,
    routes: [{ provider_id: DEEPSEEK_ROUTE.route_id, model_id: 'deepseek-v4p1-flash', provider_name: 'team modal', connection_kind: 'anthropic' }],
  }],
};

const fact = (value, over) => Object.assign(
  { value, source: 'transcript:identity', observedAtMs: 1, selectionKind: 'concrete' }, over || {});

// The gateway-route ledger: the selection/resolution are the gateway model (transcript identity), and an OLDER
// completed turn on claude-opus-5-5 at medium is still the newest fact in it.
const GATEWAY_STATE = {
  ctmSessionId: OWNER.ctmSessionId, agentType: OWNER.agentType,
  providerSessionId: OWNER.providerSessionId, processGeneration: OWNER.processGeneration, revision: 9,
  selection: fact('deepseek-v4p1-flash', { observedAtMs: 10 }),
  resolved: fact('deepseek-v4p1-flash', { observedAtMs: 10 }),
  lastCompletedTurn: fact('claude-opus-5-5', { observedAtMs: 30, effort: 'medium' }),
};
const GATEWAY_AUTHORITY = {
  id: 's1', model_owner: OWNER,
  model_observation_health: { status: 'restored', reason: 'restored', owner: OWNER, lastSuccessRevision: 9 },
};
// The same session once its own evidence IS the gateway model: nothing but the routed rule can badge
// a row Current here.
const GATEWAY_ROUTED_STATE = Object.assign({}, GATEWAY_STATE, {
  selection: fact('deepseek-v4p1-flash', { observedAtMs: 30 }),
  resolved: fact('deepseek-v4p1-flash', { observedAtMs: 30 }),
  lastCompletedTurn: fact('claude-opus-5-5', { observedAtMs: 10, effort: 'medium' }),
});
const GATEWAY_ROUTED_AUTHORITY = {
  id: 's1', model_owner: OWNER,
  model_observation_health: { status: 'current', reason: null, owner: OWNER, lastSuccessRevision: 9 },
};

// A native session: no lead route, and the confirmed model IS claude-opus-5-5.
const NATIVE_STATE = {
  ctmSessionId: OWNER.ctmSessionId, agentType: OWNER.agentType,
  providerSessionId: OWNER.providerSessionId, processGeneration: OWNER.processGeneration, revision: 4,
  selection: fact('opus', { observedAtMs: 10, selectionKind: 'alias' }),
  resolved: fact('claude-opus-5-5', { observedAtMs: 10 }),
  lastCompletedTurn: fact('claude-opus-5-5', { observedAtMs: 20, effort: 'medium' }),
};
const NATIVE_AUTHORITY = {
  id: 's1', model_owner: OWNER,
  model_observation_health: { status: 'current', reason: null, owner: OWNER, lastSuccessRevision: 4 },
};

function rowsOf(options, state, authority) {
  const built = sessionPickerApi.buildLeadRows(options, 'deepseek-v4p1-flash', null, state, {
    catalog: CATALOG, servableAgents: sessionPickerApi.servableAgents, labelFor: (v) => v, authority: authority,
  });
  return built.groups.flatMap((group) => group.rows);
}
const nativeRows = (rows) => rows.filter((r) => r.data.lane !== 'routed');
const routedRows = (rows) => rows.filter((r) => r.data.lane === 'routed');
const currentKeys = (rows) => rows.filter((r) => r.current).map((r) => r.key);

test('under the gateway lead route no native row is Current, whatever the ledger turn held', () => {
  const options = { ...CLAUDE_OPTIONS, lead_route: DEEPSEEK_ROUTE };
  const rows = rowsOf(options, GATEWAY_STATE, GATEWAY_AUTHORITY);
  const native = nativeRows(rows);
  assert.ok(native.length >= 4, 'the native rows are still drawn: ' + native.length);
  assert.deepEqual(currentKeys(native), [], 'no native row is Current under a lead route');
  assert.equal(native.some((r) => r.badges.some((b) => b.text === 'Current' || b.text === 'Selected')), false,
    'and no native row carries the Current/Selected badge');
  const opus = rows.find((r) => r.key === 'l:opus');
  assert.ok(opus, 'the CLI-default Opus row is still drawn');
  assert.equal(opus.current, false);
  assert.deepEqual(opus.badges.map((b) => b.text), ['Alias', 'Claude Code default']);
  // The stale turn is NOT hidden: the badge rule is per row, and the presentation still reports it.
  const presentation = sessionPickerApi.leadPresentation('deepseek-v4p1-flash', null, GATEWAY_STATE, GATEWAY_AUTHORITY);
  assert.equal(presentation.modelId, 'claude-opus-5-5');
  assert.equal(presentation.effort, 'medium');
  assert.equal(presentation.healthStatus, 'restored');
  // The badge rule is about the ROUTE, not about the ledger disagreeing: the same confirmed-Opus ledger under a
  // lead route still badges no native row.
  const agreed = rowsOf({ ...CLAUDE_OPTIONS, lead_route: DEEPSEEK_ROUTE }, NATIVE_STATE, NATIVE_AUTHORITY);
  assert.deepEqual(currentKeys(nativeRows(agreed)), [], 'a lead route alone stops the native Current badge');
});

test('the routed rule alone decides Current — the session’s own gateway route is the one badged', () => {
  const options = { ...CLAUDE_OPTIONS, lead_route: DEEPSEEK_ROUTE };
  const rows = rowsOf(options, GATEWAY_ROUTED_STATE, GATEWAY_ROUTED_AUTHORITY);
  assert.deepEqual(routedRows(rows).filter((r) => r.current).map((r) => r.data.route_id),
    [DEEPSEEK_ROUTE.route_id], 'leadRoutedBadges still badges the route the session runs');
  assert.deepEqual(currentKeys(nativeRows(rows)), [], 'and no native row is Current beside it');
});

test('a native session (no lead route) still badges its confirmed Opus row Current', () => {
  const options = { ...CLAUDE_OPTIONS, lead_route: null };
  const rows = rowsOf(options, NATIVE_STATE, NATIVE_AUTHORITY);
  const opus = rows.filter((r) => r.key === 'l:opus');
  assert.equal(opus.length, 1, 'the CLI-default row is the Opus row, drawn once');
  assert.equal(opus[0].current, true);
  assert.ok(opus[0].badges.some((b) => b.text === 'Current'), 'with its Current badge');
});

// A controller host whose session runs claude-opus-5-5 (the host reads whatever ledger state the case
// hands it, exactly as the real host's `modelStateOf` does).
function makeHost(modelState) {
  const sessions = new Map([['c1', { id: 'c1', agentType: 'claude', meta: { model_id: 'claude-opus-5-5' } }]]);
  return {
    state: { sessions: sessions },
    session: (id) => sessions.get(id) || null,
    agentOf: (session) => (session && session.agentType) || '',
    currentModelOf: (session) => (session && session.meta && session.meta.model_id) || '',
    modelStateOf: () => modelState || null, modelSourceOf: () => '', leadEffortOf: () => '',
    labelFor: (id) => id, createSession: () => {}, toast: () => {}, repopulate: () => {},
    fetchAllModelPages: () => Promise.resolve({ items: [], first: { providers: [] } }),
    servableAgents: sessionPickerApi.servableAgents,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    getPrivateAccess: () => null, privateAccess: null,
  };
}
// The controller's own row set and Apply/dispatch surface, driven through a real `loadRows` (the stubbed
// reads above accept `leadOptionsAnswer` / `leadCatalogAnswer` as this view's own answers).
async function loadedLeadTab(options, modelState, catalog) {
  leadOptionsAnswer = options;
  leadCatalogAnswer = catalog || null;
  try {
    const tab = sessionPickerApi.buildTabs('c1', 'claude', { host: makeHost(modelState) }).tabs.find((t) => t.id === 'lead');
    const loaded = await tab.loadRows();
    const rows = loaded.groups.flatMap((g) => g.rows);
    return { action: tab.actions.find((a) => a.id === 'session'), rows: rows };
  } finally { leadOptionsAnswer = null; leadCatalogAnswer = null; }
}
// The server's own effort ladder on every row (what the picker's Effort row reads to seed a draft).
const effortRows = () => CLAUDE_OPTIONS.rows.map((r) => ({ ...r, efforts: { values: ['low', 'medium', 'high', 'xhigh', 'max'], model_default: null } }));
// The same ledger facts the gateway session had, on the controller's own session id.
const GATEWAY_HOST_STATE = Object.assign({}, GATEWAY_STATE, { ctmSessionId: 'c1', providerSessionId: 't' });
// A native session whose confirmed model is opus at effort `medium` — the row that is genuinely Current.
const OBSERVED_AT_MEDIUM = {
  ctmSessionId: 'c1', agentType: 'claude', providerSessionId: 't', processGeneration: 0, revision: 3,
  selection: fact('opus', { observedAtMs: 10, selectionKind: 'alias', effort: 'medium' }),
  resolved: fact('claude-opus-5-5', { observedAtMs: 10, effort: 'medium' }),
  lastCompletedTurn: fact('claude-opus-5-5', { observedAtMs: 20, effort: 'medium' }),
};

test('the user’s bug: in the gateway state the native Opus row can still be applied', async () => {
  const options = { ...CLAUDE_OPTIONS, lead_route: DEEPSEEK_ROUTE, rows: effortRows() };
  const { action, rows } = await loadedLeadTab(options, GATEWAY_HOST_STATE, CATALOG);
  const opus = rows.find((r) => r.key === 'l:opus');
  assert.ok(opus, 'the CLI-default Opus row is drawn');
  assert.equal(opus.current, false, 'the stale Opus turn never makes it Current under the lead route');
  assert.equal(action.disabled(opus), false,
    'and "Use for this session" is offered: before the fix the stale medium draft matched the observed ' +
    'effort on a row wrongly marked Current, so the Apply was silently dead');
  // The gateway rows the session can switch to are assembled beside the native ones, and none of them
  // is silently dead either.
  const routed = rows.filter((r) => r.data.lane === 'routed');
  assert.ok(routed.length >= 1, 'the accepted catalog draws the gateway rows: ' + routed.length);
  routed.forEach((r) => assert.equal(action.disabled(r), false, 'gateway row ' + r.key + ' is applicable'));
  assert.equal(action.disabled(rows.find((r) => r.key === 'l:sonnet')), false, 'and so is another native row');
});

test('safeguard: with no lead route, the Current row at its observed effort is not applied', async () => {
  const options = { ...CLAUDE_OPTIONS, lead_route: null, intent: null, intent_revision: 0, stored_effort: null, rows: effortRows() };
  const { action, rows } = await loadedLeadTab(options, OBSERVED_AT_MEDIUM);
  const opus = rows.find((r) => r.key === 'l:opus');
  assert.equal(opus.current, true, 'the CLI-default Opus row is Current on this native session');
  assert.equal(action.disabled(opus), true, 'current model at its observed effort: nothing to apply');
  // Any other row still applies.
  const sonnet = rows.find((r) => r.key === 'l:sonnet');
  assert.equal(action.disabled(sonnet), false);
});
