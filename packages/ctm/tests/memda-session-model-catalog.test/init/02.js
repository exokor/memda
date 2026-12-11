'use strict';
// @test-inputs: ../../../public/css/memda-session.css ../../../public/m/app.css ../../../public/js/coding-session-model-presentation.js
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



test('the Lead tab lists only the rows the server says this CLI can switch to, with the not-switchable count in the footer', async () => {
  // Server half + client half on one fixture catalog that includes GLM and Kimi.
  const catalog = [
    { model_id: 'claude-opus-5', display_name: 'Opus 5', provider_type: 'anthropic', enabled: 1 },
    { model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', enabled: 1 },
    { model_id: 'kimi-k2', display_name: 'Kimi K2', provider_type: 'moonshot', enabled: 1 },
  ];
  const svc = S.createLeadModelOptions({
    getSessionInfo: () => ({ type: 'pty', agent: 'claude' }),
    loadCatalog: async () => catalog,
    listCodexModels: async () => ({ state: 'failed', models: [] }),
    // Reads the CLI's own default from its config file; the fixture keeps the test off ~/.claude.
    readClaudeSettings: () => ({ path: '/tmp/settings.json', text: '{"model":"opus"}' }),
  });
  const { body } = await svc.get('s1');
  const built = S.sessionPickerApi.buildLeadRows(body, 'claude-opus-5');
  const rows = built.groups.flatMap((g) => g.rows);
  assert.deepEqual(rows.map((r) => r.data.value), ['opus', 'sonnet', 'haiku', 'fable', 'claude-opus-5']);
  assert.equal(rows.some((r) => /glm|kimi/i.test(r.search + r.label)), false, 'GLM and Kimi are never clickable lead rows');
  // The footer now names the gateway half and the CLI default is its own first group.
  assert.equal(built.footer, '5 native · gateway models unavailable');
  assert.deepEqual(built.groups.map((g) => g.id), ['cli-default', 'aliases', 'models']);
  assert.equal(rows.find((r) => r.data.value === 'claude-opus-5').current, true, 'the CLI-reported model is marked Current');
  assert.equal(rows.find((r) => r.data.value === 'sonnet').current, false);
  const unavailable = S.sessionPickerApi.buildLeadRows({ ...body, catalog_error: 'memda down' }, '');
  assert.match(unavailable.footer, /gateway models unavailable/i);
});

// ---------- (routed lead models) ----------
// Fixture: Claude options with a CLI default plus one deepseek gateway model on an
// openai-chat-only provider (translated for Claude, so it also carries the "No images" caveat).
S.LEAD_CATALOG = {
  providers: [
    { id: 'p-ds', routable: true, upstream_apis: ['openai-chat'] },
  ],
  items: [
    { catalog_id: 'deepseek|deepseek-v4p1-flash', model_id: 'deepseek-v4p1-flash', display_name: 'DeepSeek V4.1 Flash', provider_type: 'deepseek', provider_name: 'DeepSeek', identity_id: 'deepseek/v4p1-flash', route_count: 1, context_window: 1000000, routes: [{ provider_id: 'p-ds', model_id: 'deepseek-v4p1-flash', connection_kind: 'portkey', reasoning_levels: ['low', 'medium', 'xhigh'] }] },
  ],
};

test('the Lead tab puts the CLI default first, native next, then "Via gateway" groups', () => {
  const extra = { catalog: S.LEAD_CATALOG, servableAgents: S.servableAgentsFn, labelFor: (v) => v };
  const claude = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, 'claude-opus-5', null, null, extra);
  assert.deepEqual(claude.groups.map((g) => g.id), ['cli-default', 'aliases', 'models', 'routed:deepseek']);
  assert.equal(claude.groups[0].label, 'Claude Code default');
  const defaultRow = claude.groups[0].rows[0];
  assert.equal(defaultRow.data.value, 'opus');
  assert.ok(defaultRow.badges.some((b) => b.text === 'Claude Code default' && b.tone === 'ok'), 'the default row carries the CLI-default badge');
  // The default row is not repeated in the aliases group.
  const allRows = claude.groups.flatMap((g) => g.rows);
  assert.equal(allRows.filter((r) => r.data.value === 'opus').length, 1, 'opus appears exactly once across all groups');
  assert.deepEqual(claude.groups[1].rows.map((r) => r.data.value), ['sonnet', 'haiku']);
  assert.equal(claude.footer, '4 native · 1 via gateway');
  // Codex: the default is gpt-5.6-terra and its badge reads "Codex default".
  const codex = S.sessionPickerApi.buildLeadRows({ ...S.CODEX_OPTIONS }, 'gpt-5.6-terra', null, null, { catalog: null, servableAgents: S.servableAgentsFn, labelFor: (v) => v });
  assert.deepEqual(codex.groups.map((g) => g.id), ['cli-default', 'models']);
  assert.equal(codex.groups[0].label, 'Codex default');
  assert.ok(codex.groups[0].rows[0].badges.some((b) => b.text === 'Codex default' && b.tone === 'ok'));
  assert.equal(codex.footer, '2 native · gateway models unavailable');
});

test('a routed row carries the route chip, a No-images caveat only when translated, and a ctx chip only when known', () => {
  const extra = { catalog: S.LEAD_CATALOG, servableAgents: S.servableAgentsFn, labelFor: (v) => v };
  const built = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, extra);
  const row = built.groups.find((g) => g.id === 'routed:deepseek').rows[0];
  assert.equal(row.key, 'g:p-ds|deepseek-v4p1-flash');
  assert.equal(row.badges[0].tone, 'route', 'the route chip is first');
  assert.ok(row.badges.some((b) => b.text === 'No images' && b.tone === 'caveat'), 'openai-chat-only on Claude is chat-translated');
  assert.ok(row.badges.some((b) => b.text === '1000K ctx' && b.tone === 'kind'), 'a known context_window becomes an N K ctx chip');
  assert.equal(row.data.chat_translate, true);
  assert.equal(row.data.context_window, 1000000);
  assert.equal(row.data.route_id, 'p-ds');
  assert.equal(row.data.model, 'deepseek-v4p1-flash');
  // An anthropic-messages provider is NOT translated for Claude and carries no ctx chip when unknown.
  const nativeWire = { providers: [{ id: 'p-an', routable: true, upstream_apis: ['anthropic-messages'] }], items: [
    { catalog_id: 'x|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', provider_name: 'Z.ai', routes: [{ provider_id: 'p-an', model_id: 'glm-5-3', connection_kind: 'direct' }] },
  ] };
  const b2 = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, { catalog: nativeWire, servableAgents: S.servableAgentsFn, labelFor: (v) => v });
  const row2 = b2.groups.find((g) => g.id === 'routed:zai').rows[0];
  assert.equal(row2.badges.some((b) => b.text === 'No images'), false, 'anthropic-messages is native wire for Claude');
  assert.equal(row2.badges.some((b) => /\d+K ctx/.test(b.text)), false, 'no chip for an unknown context_window');
  // A claude-* gateway model runs natively and is never a routed Lead row.
  const claudeOnGateway = { providers: [{ id: 'p-gw', routable: true, upstream_apis: ['anthropic-messages'] }], items: [
    { catalog_id: 'anthropic|claude-sonnet-5', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', provider_type: 'anthropic', provider_name: 'Claude', routes: [{ provider_id: 'p-gw', model_id: 'claude-sonnet-5', connection_kind: 'portkey' }] },
  ] };
  const b3 = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, { catalog: claudeOnGateway, servableAgents: S.servableAgentsFn, labelFor: (v) => v });
  assert.equal(b3.groups.some((g) => g.id.startsWith('routed:')), false, 'a claude-* id runs natively: no routed group');
  assert.equal(b3.footer, '4 native · 0 via gateway');
  // The caveat tone renders as a distinct CSS class in both stylesheets.
  const css = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'css', 'memda-session.css'), 'utf8');
  const phoneCss = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'app.css'), 'utf8');
  assert.ok(css.includes('.memda-model-tag.caveat'), 'the desktop caveat tag class exists');
  assert.ok(phoneCss.includes('.model-sheet-tag.caveat'), 'the phone caveat tag class exists');
  assert.ok(css.includes('html[data-theme="light"] .memda-model-tag.caveat'), 'the desktop caveat tag has light-mode parity');
});

// CTM passes the model catalog to Codex on a routed launch (`-c model_catalog_json`),
// so a routed Codex row uses the catalog's own window — there is no 272K fallback. An unreported window
// shows NO badge for either agent (never a made-up number).
test('a routed Codex row shows the catalog’s context window, and an unknown window shows no badge', () => {
  const extra = { catalog: S.LEAD_CATALOG, servableAgents: S.servableAgentsFn, labelFor: (v) => v };
  const routedRow = (options, catalog) => S.sessionPickerApi.buildLeadRows(options, '', null, null, { ...extra, catalog })
    .groups.find((g) => g.id === 'routed:deepseek').rows[0];
  // The catalog's 1,000,000 is what Codex gets too.
  const codexRow = routedRow({ ...S.CODEX_OPTIONS }, S.LEAD_CATALOG);
  assert.equal(codexRow.data.context_window, 1000000, 'Codex keeps the catalog window');
  assert.ok(codexRow.badges.some((b) => b.text === '1000K ctx' && b.tone === 'kind'), 'the badge shows the catalog window');
  assert.equal(codexRow.badges.some((b) => /272K/.test(b.text)), false, 'no fallback window badge');
  // An unknown window: no ctx badge at all, for either agent.
  const unknown = { providers: S.LEAD_CATALOG.providers, items: [{ ...S.LEAD_CATALOG.items[0], context_window: null }] };
  const codexUnknown = routedRow({ ...S.CODEX_OPTIONS }, unknown);
  assert.equal(codexUnknown.data.context_window, null);
  assert.equal(codexUnknown.badges.some((b) => /\d+K ctx/.test(b.text)), false, 'no ctx badge for Codex');
  const claudeUnknown = routedRow({ ...S.CLAUDE_OPTIONS }, unknown);
  assert.equal(claudeUnknown.badges.some((b) => /\d+K ctx/.test(b.text)), false, 'no ctx badge for Claude');
  // The Claude row keeps the catalog window, exactly as before.
  const claudeRow = routedRow({ ...S.CLAUDE_OPTIONS }, S.LEAD_CATALOG);
  assert.equal(claudeRow.data.context_window, 1000000, 'a Claude gateway row keeps the catalog window');
  assert.ok(claudeRow.badges.some((b) => b.text === '1000K ctx' && b.tone === 'kind'));
});

// (end to end): the Codex "What changes" pane states what CTM supplies — the real
// window and the route's own levels — and the Claude pane never carries the Codex note.
test('(end to end): a routed Codex row states CTM’s own settings, and a Claude row never does', async () => {
  const openRoutedDetail = async (sessionId, catalog = S.LEAD_CATALOG) => {
    const env = makeOpencode.makeChipEnv({
      sessions: [{ id: sessionId, agentType: sessionId === 'c1' ? 'codex' : 'claude', meta: { model_id: 'gpt-5.6-terra' } }],
      catalog,
      responders: {
        ['GET /api/sessions/' + sessionId + '/lead-model/options']: () => ({ body: sessionId === 'c1' ? { ...S.CODEX_OPTIONS } : { ...S.CLAUDE_OPTIONS } }),
        ['GET /api/models/delegate-prefs']: () => ({ body: S.VENDOR_PREFS }),
        ['GET /api/sessions/' + sessionId + '/lead-model/request']: () => ({ body: { request: null } }),
      },
    });
    const control = env.createControl(sessionId);
    env.dom.doc.body.appendChild(control);
    env.dom.dispatch(control.children[0], 'click');
    await S.settle();
    const pop = S.popoverOf(env);
    const search = S.searchOf(pop);
    search.value = 'deepseek';
    env.dom.dispatch(search, 'input');
    env.timers.flush();
    const routed = pop.byRole('option').find((o) => o.textContent.includes('DeepSeek V4.1 Flash'));
    assert.ok(routed, 'the gateway group is searchable');
    S.clickNode(routed);
    await S.settle();
    return pop;
  };
  const codexPop = await openRoutedDetail('c1');
  const codexDetail = codexPop.byClass('memda-model-config')[0].textContent;
  assert.match(codexDetail, /LEAD · via gateway/);
  assert.match(codexDetail,
    /CTM gives Codex this model’s settings: a 1,000,000-token context and low\/medium\/xhigh effort\./);
  assert.match(codexDetail, /Context window: 1,000,000 tokens/);
  // The routed detail renders the SHARED per-harness note -- Codex keeps the fork promise.
  assert.match(codexDetail, /A native fork uses a new provider thread/);
  assert.match(codexDetail, /History moves only after source and target compatibility is verified/);
  assert.equal(/Model metadata/.test(codexDetail), false, 'the stale metadata caveat is gone');
  assert.equal(/272K/.test(codexDetail), false, 'the stale 272K cap is gone');
  // The same route offers exactly its published levels in the pane, never a client literal.
  assert.deepEqual(S.effortValuesOf(codexPop), ['', 'low', 'medium', 'xhigh']);
  // The Claude routed pane never carries the Codex note; its window is the catalog's.
  const claudePop = await openRoutedDetail('s1');
  const claudeDetail = claudePop.byClass('memda-model-config')[0].textContent;
  assert.equal(/CTM gives Codex/.test(claudeDetail), false, 'a Claude routed row never carries the Codex note');
  assert.match(claudeDetail, /Context window: 1,000,000 tokens/);
  // A Claude row continues the SAME native session, so it must never promise a new thread.
  assert.match(claudeDetail, /Same Claude session: your history continues here, and the next completed turn confirms this model\./);
  assert.equal(/native fork|new provider thread|fork session/i.test(claudeDetail), false,
    'no fork/new-thread promise is made for a Claude source');
});

// A route that publishes no levels offers no adjustable effort — the pane says so
// with the fixed line instead of buttons, for EITHER agent.
test('a routed row with no published levels offers no effort choices', async () => {
  const noLevelsCatalog = { providers: S.LEAD_CATALOG.providers, items: [{ ...S.LEAD_CATALOG.items[0], routes: [{ provider_id: 'p-ds', model_id: 'deepseek-v4p1-flash', connection_kind: 'portkey' }] }] };
  const openRouted = async (sessionId, agentType) => {
    const env = makeOpencode.makeChipEnv({
      sessions: [{ id: sessionId, agentType, meta: { model_id: 'gpt-5.6-terra' } }],
      catalog: noLevelsCatalog,
      responders: {
        ['GET /api/sessions/' + sessionId + '/lead-model/options']: () => ({ body: agentType === 'codex' ? { ...S.CODEX_OPTIONS } : { ...S.CLAUDE_OPTIONS } }),
        ['GET /api/models/delegate-prefs']: () => ({ body: S.VENDOR_PREFS }),
        ['GET /api/sessions/' + sessionId + '/lead-model/request']: () => ({ body: { request: null } }),
      },
    });
    const control = env.createControl(sessionId);
    env.dom.doc.body.appendChild(control);
    env.dom.dispatch(control.children[0], 'click');
    await S.settle();
    const pop = S.popoverOf(env);
    const search = S.searchOf(pop);
    search.value = 'deepseek';
    env.dom.dispatch(search, 'input');
    env.timers.flush();
    S.clickNode(pop.byRole('option').find((o) => o.textContent.includes('DeepSeek V4.1 Flash')));
    await S.settle();
    return pop;
  };
  const codexPop = await openRouted('c1', 'codex');
  assert.deepEqual(S.effortValuesOf(codexPop), [], 'no level buttons for a Codex row');
  assert.match(codexPop.byClass('memda-model-effort-fixed')[0].textContent, /Uses the model’s default/);
  assert.match(codexPop.byClass('memda-model-config')[0].textContent,
    /CTM gives Codex this model’s settings: a 1,000,000-token context and no adjustable effort\./);
  const claudePop = await openRouted('s1', 'claude');
  assert.deepEqual(S.effortValuesOf(claudePop), [], 'no level buttons for a Claude row either');
});

// The catalog now publishes the Claude CLI's five levels on an anthropic-messages
// route (the adopted matrix ∩ the CLI set) and [] for a model the matrix calls fixed. The picker is
// data-driven (leadEffortsFor reads route.reasoning_levels), so this pins the five-level SHAPE end to
// end and the fixed sibling beside it — five `memda-model-effort-choice` buttons plus Default for the
// five-level row, the fixed line for the []. The route ids are the Bedrock/Vertex spelling of the same
// Anthropic model on purpose: the picker refuses a `claude-*` route id for a Claude lead (it runs natively),
// so the bare Anthropic-key spelling renders no row at all — pinned below — which is exactly the
// shape the picker's own :462-464 comment describes for one identity holding both route spellings.
S.fiveLevelCatalog = ([fiveRouteId, fixedRouteId]) => ({
  providers: [
    { id: 'p-anthropic', routable: true, upstream_apis: ['anthropic-messages'] },
  ],
  items: [
    { catalog_id: 'anthropic|claude-opus-5-5', model_id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5',
      provider_type: 'anthropic', provider_name: 'Claude', identity_id: 'anthropic/claude-opus-5-5',
      route_count: 1, context_window: 1000000,
      routes: [{ provider_id: 'p-anthropic', model_id: fiveRouteId, connection_kind: 'portkey',
        reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'] }] },
    { catalog_id: 'anthropic|claude-opus-4-5', model_id: 'claude-opus-4-5', display_name: 'Claude Opus 4.5',
      provider_type: 'anthropic', provider_name: 'Claude', identity_id: 'anthropic/claude-opus-4-5',
      route_count: 1, context_window: 1000000,
      routes: [{ provider_id: 'p-anthropic', model_id: fixedRouteId, connection_kind: 'portkey',
        reasoning_levels: [] }] },
  ],
});

test('a routed Claude row with five published levels renders five effort buttons; a fixed sibling renders the fixed line', async () => {
  const openRouted = async (catalog, query, label) => {
    const env = makeOpencode.makeChipEnv({
      sessions: [{ id: 's1', agentType: 'claude', meta: { model_id: 'claude-opus-5' } }],
      catalog,
      responders: {
        'GET /api/sessions/s1/lead-model/options': () => ({ body: { ...S.CLAUDE_OPTIONS } }),
        'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
        'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      },
    });
    const control = env.createControl('s1');
    env.dom.doc.body.appendChild(control);
    env.dom.dispatch(control.children[0], 'click');
    await S.settle();
    const pop = S.popoverOf(env);
    const search = S.searchOf(pop);
    search.value = query;
    env.dom.dispatch(search, 'input');
    env.timers.flush();
    const option = pop.byRole('option').find((o) => o.textContent.includes(label));
    assert.ok(option, `the gateway row “${label}” is searchable for a Claude lead`);
    S.clickNode(option);
    await S.settle();
    return pop;
  };
  // The Anthropic-key spelling is refused for a Claude lead — the item renders no routed group,
  // so no choice can ever hang off it. This is why the rows above use the Bedrock/Vertex spelling.
  const bare = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, 'claude-opus-5', null, null,
    { catalog: S.fiveLevelCatalog(['claude-opus-5-5', 'claude-opus-4-5']), servableAgents: S.servableAgentsFn, labelFor: (v) => v });
  assert.deepEqual(S.rootArray(bare.groups).map((g) => g.id).filter((id) => id.startsWith('routed:')), [],
    'a `claude-*` route id runs natively for a Claude lead: never a routed row');
  // The five-level row: Default + exactly the published levels, and no fixed line.
  const five = await openRouted(S.fiveLevelCatalog(['anthropic.claude-opus-5-5', 'anthropic.claude-opus-4-5']), 'opus 5.5', 'Claude Opus 5.5');
  assert.deepEqual(S.effortValuesOf(five), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(five.byClass('memda-model-effort-fixed').length, 0, 'a row with published levels has no fixed line');
  // The fixed sibling on the same route: [] publishes no adjustable effort, so the pane says so.
  const fixed = await openRouted(S.fiveLevelCatalog(['anthropic.claude-opus-5-5', 'anthropic.claude-opus-4-5']), 'opus 4.5', 'Claude Opus 4.5');
  assert.deepEqual(S.effortValuesOf(fixed), [], 'no level buttons for a fixed Claude model');
  assert.match(fixed.byClass('memda-model-effort-fixed')[0].textContent, /Uses the model’s default/);
});

// The no_resume_id copy now says the session is not restored yet (narrowing
// this reason to parked sessions, so "send a message first" is wrong).
test('the no_resume_id refusal names the not-yet-restored session', () => {
  assert.equal(S.sessionPickerApi.leadErrorMessage(409, { code: 'lead_switch_unsupported', reason: 'no_resume_id' }),
    'This session has not been restored yet, so its model cannot change. Open it first.');
});

// A session whose launch environment could not be carried refuses every later
// Lead action with reason `source_launch_environment_unavailable` and a `cause` naming WHY (a
// LAUNCH_ENV_REASONS value, or 'no_capture'). The client maps each cause to its own sentence; an unknown
// or absent cause still prefers the server's own message and then the generic line. The old sentence
// blamed a restart — a restart is never the cause — so it is retired from the bundle entirely.
test('the unavailable-launch-environment refusal explains itself, and an unknown reason prefers the server message', () => {
  const refusal = (extra) => S.sessionPickerApi.leadErrorMessage(409,
    { code: 'lead_switch_unsupported', reason: 'source_launch_environment_unavailable', message: 'server text', ...extra });
  assert.equal(refusal({ cause: 'legacy_worker_private_env' }),
    'Worker sessions keep their launch environment private; a worker’s model can’t be switched here.');
  assert.equal(refusal({ cause: 'legacy_no_receipt' }),
    'This session was launched by an older CTM without a launch receipt. Close and reopen it to switch.');
  assert.equal(refusal({ cause: 'credential_keys' }),
    'This session’s launch environment holds a credential CTM won’t carry across a host handoff. Close and reopen it to switch.');
  // The five "CTM can't carry this environment" reasons share one sentence.
  const uncarryable = 'This session was launched with an environment CTM can’t carry. Close and reopen it to switch.';
  for (const cause of ['too_many_entries', 'too_many_bytes', 'bad_key', 'bad_value', 'not_object']) {
    assert.equal(refusal({ cause }), uncarryable, cause);
  }
  assert.equal(refusal({ cause: 'no_capture' }),
    'This session was attached outside CTM’s launcher, so its launch environment was never captured.');
  // An unknown cause, a missing cause, or no server message all fall through to b.message then the
  // generic line — never a synthesized cause.
  assert.equal(refusal({ cause: 'brand_new' }), 'server text');
  assert.equal(refusal({}), 'server text');
  assert.equal(S.sessionPickerApi.leadErrorMessage(409, { code: 'lead_switch_unsupported', reason: 'source_launch_environment_unavailable' }),
    'This session cannot switch its lead model.');
  assert.equal(S.sessionPickerApi.leadErrorMessage(409, { code: 'lead_switch_unsupported', reason: 'something_new', message: 'server text' }),
    'server text');
  assert.equal(S.sessionPickerApi.leadErrorMessage(409, { code: 'lead_switch_unsupported', reason: 'something_new' }),
    'This session cannot switch its lead model.');
  // The two settled-phase refusals carried over from the Codex lead-switch work no longer render as a
  // bare "HTTP 409".
  assert.equal(S.sessionPickerApi.leadErrorMessage(409, { code: 'lead_switch_recovery_in_flight' }),
    'An earlier switch on this session is still being recovered. Wait for it to settle, then pick again.');
  assert.equal(S.sessionPickerApi.leadErrorMessage(409, { code: 'lead_transition_committing' }),
    'A switch on this session is committing right now. Wait for it to settle, then pick again.');
  // The retired restart sentence must not exist anywhere in the presentation bundle.
  const source = fs.readFileSync(path.join(S.PUBLIC_JS, 'coding-session-model-presentation.js'), 'utf8');
  assert.ok(!source.includes('restored after a restart'));
});

test('leadApplyBody builds the routed POST body and the session+default action refuses a routed pick', async () => {
  const routedRow = { key: 'g:p-ds|deepseek-v4p1-flash', current: false, data: { lane: 'routed', value: 'deepseek-v4p1-flash', model: 'deepseek-v4p1-flash', route_id: 'p-ds' } };
  assert.deepEqual(S.sessionPickerApi.leadApplyBody(routedRow, 'session', 'low', true), { scope: 'session', model_id: 'deepseek-v4p1-flash', route_id: 'p-ds', effort: 'low' });
  const currentRouted = { key: 'g:p-ds|deepseek-v4p1-flash', current: true, data: routedRow.data };
  assert.deepEqual(S.sessionPickerApi.leadApplyBody(currentRouted, 'session', 'medium', true), { scope: 'session', effort: 'medium' }, 'a current routed row is an effort-only change');
  const nativeRow = { key: 'l:sonnet', current: false, data: { lane: undefined, value: 'sonnet', kind: 'alias' } };
  assert.deepEqual(S.sessionPickerApi.leadApplyBody(nativeRow, 'session', 'high', true), { scope: 'session', model_id: 'sonnet', effort: 'high' });
  // Through buildTabs: the routed session+default action is disabled and its title says why.
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog: S.LEAD_CATALOG,
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: { ...S.CLAUDE_OPTIONS } }),
      'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'POST /api/sessions/s1/lead-model': () => ({ body: { ok: true, request: { id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: 'deepseek-v4p1-flash', route_id: 'p-ds', scope: 'session', state: 'queued' } } }),
    },
  });
  const tabs = env.Session.buildTabs('s1', 'claude');
  const leadTab = tabs.tabs.find((t) => t.id === 'lead');
  // The first loadRows resolves on the options answer alone (native rows, pending
  // gateway); the shared catalog walk lands one microtask later and the component's
  // ctl.reload re-renders. Drive that second loadRows the same way.
  const first = await leadTab.loadRows();
  assert.match(first.footer, /loading gateway models/, 'the first answer says the walk is in flight');
  await S.settle();
  const second = await leadTab.loadRows();
  const routedRowBuilt = second.groups.find((g) => g.id === 'routed:deepseek').rows[0];
  const makeDefault = leadTab.actions.find((a) => a.id === 'session+default');
  assert.equal(typeof makeDefault.disabled, 'function');
  assert.equal(makeDefault.disabled(routedRowBuilt), true, 'a gateway lead cannot be the CLI default');
  assert.equal(makeDefault.title(routedRowBuilt), 'A gateway model can’t be your Claude Code default');
  assert.equal(makeDefault.disabled({ data: { value: 'sonnet' } }), true, 'Claude native is still disabled');
  assert.equal(makeDefault.title({ data: { value: 'sonnet' } }), 'Claude Code’s default is its own setting');
});

test('end to end: choosing a routed Lead row POSTs {scope, model_id, route_id} and the detail pane states the gateway facts', async () => {
  const posts = [];
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog: S.LEAD_CATALOG,
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: { ...S.CLAUDE_OPTIONS } }),
      'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'POST /api/sessions/s1/lead-model': (f) => { posts.push(f.body); return { body: { ok: true, request: { id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: f.body.model_id, route_id: f.body.route_id, scope: f.body.scope, state: 'queued' } } }; },
    },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  search.value = 'deepseek';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  const routed = pop.byRole('option').find((o) => o.textContent.includes('DeepSeek V4.1 Flash'));
  assert.ok(routed, 'the gateway group is searchable');
  S.clickNode(routed);
  await S.settle();
  // The detail pane names the gateway and the facts.
  const detail = pop.byClass('memda-model-config')[0].textContent;
  assert.match(detail, /LEAD · via gateway/);
  assert.match(detail, /What changes/);
  assert.match(detail, /billed there — not your Claude subscription/);
  assert.match(detail, /No image input — pasted images are replaced by a note/);
  assert.match(detail, /Claude web search, Remote Control and claude\.ai connectors are off/);
  assert.match(detail, /Context window: 1,000,000 tokens/);
  // The shared leadNote() is per harness. A Claude routed pick continues the SAME session.
  assert.match(detail, /Same Claude session: your history continues here, and the next completed turn confirms this model\./);
  assert.equal(/native fork|new provider thread/i.test(detail), false, 'a Claude lead is never promised a new thread');
  assert.doesNotMatch(detail, /choose “Use existing model”|thread kept|conversation kept/i);
  // The routed session+default button is disabled with its explanatory title.
  const makeDefault = pop.all().find((n) => n.getAttribute('data-action-id') === 'session+default');
  assert.equal(makeDefault.disabled, true);
  assert.equal(makeDefault.title, 'A gateway model can’t be your Claude Code default');
  makeOpencode.key(env.dom, S.searchOf(pop), 'Enter');
  await S.settle();
  assert.equal(posts.length, 1);
  assert.deepEqual({ scope: posts[0].scope, model_id: posts[0].model_id, route_id: posts[0].route_id },
    { scope: 'session', model_id: 'deepseek-v4p1-flash', route_id: 'p-ds' });
});

// ONE leadNote()
// serves both render sites, and it is PER HARNESS -- Claude continues the same native session (no
// new-thread promise at all) while Codex keeps the fork copy. Driven through the real tab API the
// Lead pane uses: a native row is the footer/lead-detail site, a routed row the shared detail site.
test('the Lead note is per harness on the native footer row and on the routed detail row', async () => {
  const codexSession = { id: 'c1', agentType: 'codex', meta: { model_id: 'gpt-5.6-terra' } };
  const claudeNote = 'Same Claude session: your history continues here, and the next completed turn confirms this model.';
  const codexNote = 'History moves only after source and target compatibility is verified. A native fork uses a new provider thread; the next completed root turn confirms the target.';
  const occurrences = (text, sentence) => text.split(sentence).length - 1;
  const cases = [
    ['claude', 's1', S.claudeSession(), S.CLAUDE_OPTIONS, claudeNote, /native fork|new provider thread|fork session|History moves only/i],
    ['codex', 'c1', codexSession, S.CODEX_OPTIONS, codexNote, /Same Claude session/i],
  ];
  for (const [agent, sessionId, session, options, sentence, forbidden] of cases) {
    const env = makeOpencode.makeChipEnv({
      sessions: [session], catalog: S.LEAD_CATALOG,
      responders: {
        ['GET /api/sessions/' + sessionId + '/lead-model/options']: () => ({ body: { ...options } }),
        'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
        ['GET /api/sessions/' + sessionId + '/lead-model/request']: () => ({ body: { request: null } }),
      },
    });
    const tab = env.Session.buildTabs(sessionId, agent).tabs.find((t) => t.id === 'lead');
    const ctl = S.stubCtl();
    const nativeRow = S.nativeRowsOf(await tab.loadRows(ctl))[0];
    assert.ok(nativeRow, `${agent}: the native Lead row is built`);
    const nativeNotes = tab.detail(nativeRow, ctl).byClass('memda-model-effort-note').map((n) => n.textContent).join('\n');
    assert.equal(occurrences(nativeNotes, sentence), 1, `${agent}: the native Lead row carries exactly one note`);
    assert.equal(forbidden.test(nativeNotes), false, `${agent}: the native note makes no other harness's promise`);
    await S.settle();
    await S.settle();
    let routedRows = S.routedRowsOf(await tab.loadRows(ctl));
    if (!routedRows.length) {
      await S.settle();
      await S.settle();
      routedRows = S.routedRowsOf(await tab.loadRows(ctl));
    }
    assert.ok(routedRows.length, `${agent}: the routed Lead row is built`);
    const routedNotes = tab.detail(routedRows[0], ctl).byClass('memda-model-effort-note').map((n) => n.textContent).join('\n');
    assert.equal(occurrences(routedNotes, sentence), 1,
      `${agent}: a routed row renders the SAME shared note exactly once (the footer site is the only one)`);
    assert.equal(forbidden.test(routedNotes), false, `${agent}: the routed note makes no other harness's promise`);
  }
});

test('the Lead footer counts native vs gateway and names the hidden reasons', () => {
  const extra = { catalog: S.LEAD_CATALOG, servableAgents: S.servableAgentsFn, labelFor: (v) => v };
  assert.equal(S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, extra).footer, '4 native · 1 via gateway');
  // One hidden route (a keyless/unroutable provider) is summarized by reason.
  const withHidden = { providers: [...S.LEAD_CATALOG.providers, { id: 'p-dead', routable: false, unroutable_reason: 'native_wire_only' }], items: [...S.LEAD_CATALOG.items,
    { catalog_id: 'zai|glm-5-1', model_id: 'glm-5-1', display_name: 'GLM 5.1', provider_type: 'zai', provider_name: 'Z.ai', routes: [{ provider_id: 'p-dead', model_id: 'glm-5-1' }] },
  ] };
  assert.equal(S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, { catalog: withHidden, servableAgents: S.servableAgentsFn, labelFor: (v) => v }).footer,
    '4 native · 1 via gateway · 1 hidden: 1 native API only');
  // A null catalog says so (naming the error when the loader knew it).
  assert.equal(S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, { catalog: null, catalogError: 'memda down', servableAgents: S.servableAgentsFn }).footer,
    '4 native · gateway models unavailable (memda down)');
  // A MEMDA_QUERY_SERVICE_UNAVAILABLE code names the brain-read outage instead of
  // the misleading "gateway models unavailable"; every other case keeps today's text exactly.
  const missing = { shown: 0, hidden: 0, hiddenByReason: {} };
  assert.equal(S.sessionPickerApi.leadFooter(3, missing, 'Brain query service unavailable', { errorCode: 'MEMDA_QUERY_SERVICE_UNAVAILABLE' }),
    '3 native · Memda brain reads unavailable — recovering');
  assert.equal(S.sessionPickerApi.leadFooter(3, missing, 'did not become ready', { errorCode: 'MEMDA_QUERY_SERVICE_START_TIMEOUT' }),
    '3 native · Memda brain reads unavailable — recovering', 'a failed trial start is the same outage');
  assert.equal(S.sessionPickerApi.leadFooter(3, missing, 'Brain query service unavailable', { errorCode: 'OTHER' }),
    '3 native · gateway models unavailable (Brain query service unavailable)');
  assert.equal(S.sessionPickerApi.leadFooter(3, missing, 'Brain query service unavailable'),
    '3 native · gateway models unavailable (Brain query service unavailable)');
  assert.equal(S.sessionPickerApi.leadFooter(3, missing, 'Brain query service unavailable', { pending: true, errorCode: 'MEMDA_QUERY_SERVICE_UNAVAILABLE' }),
    '3 native · loading gateway models…', 'pending still wins over the brain-read code');
  // The same code arriving through buildLeadRows' `extra` produces the same footer.
  assert.equal(S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null,
    { catalog: null, catalogError: 'Brain query service unavailable', catalogErrorCode: 'MEMDA_QUERY_SERVICE_UNAVAILABLE', servableAgents: S.servableAgentsFn }).footer,
    '4 native · Memda brain reads unavailable — recovering');
});

test('with the catalog walk pending, Lead loadRows resolves with the native rows and the loading footer', async () => {
  const env = makeOpencode.makeCatalogStubEnv({ walks: [] }); // the walk never resolves
  const tabs = env.Session.buildTabs('s1', 'claude');
  const leadTab = tabs.tabs.find((t) => t.id === 'lead');
  const built = await leadTab.loadRows();
  assert.deepEqual(Array.from(built.groups, (g) => g.id), ['cli-default', 'aliases', 'models'], 'the native rows are there immediately');
  assert.equal(built.groups.flatMap((g) => g.rows).length, 4, 'every native row of the fixture (the same 4 the other footers count)');
  assert.equal(built.footer, '4 native · loading gateway models…');
  assert.equal(built.groups.some((g) => g.id.startsWith('routed:')), false, 'no gateway group while the walk is pending');
  await S.settle();
  await S.settle();
  assert.equal(env.catalogWalks(), 1, 'exactly one walk started');
});

test('Lead, then Delegate, then Lead again in one context issue exactly ONE catalog walk', async () => {
  const env = makeOpencode.makeCatalogStubEnv({ walks: [{ items: S.LEAD_CATALOG.items, first: { providers: S.LEAD_CATALOG.providers } }] });
  const tabs = env.Session.buildTabs('s1', 'claude');
  const leadTab = tabs.tabs.find((t) => t.id === 'lead');
  const delegateTab = tabs.tabs.find((t) => t.id === 'delegate');
  // Lead: native rows first, the walk starts behind them.
  const first = await leadTab.loadRows();
  assert.match(first.footer, /loading gateway models/);
  await S.settle();
  // Delegate: awaits the same in-flight / completed entry, never a second walk.
  const delegate = await delegateTab.loadRows();
  assert.equal(env.catalogWalks(), 1, 'the Delegate tab reuses the Lead tab\'s walk');
  assert.ok(delegate.groups.some((g) => g.id === 'routed:deepseek'), 'the Delegate tab has the routed group');
  // Reopen (Lead again): the entry holds the catalog, no new walk.
  const second = await leadTab.loadRows();
  assert.equal(second.groups.some((g) => g.id === 'routed:deepseek'), true, 'the reopened Lead tab has the gateway group');
  assert.equal(second.footer, '4 native · 1 via gateway');
  assert.equal(env.catalogWalks(), 1, 'a reopen issues no new walk');
});

test('invalidateCatalog() makes the next loadRows walk again', async () => {
  const env = makeOpencode.makeCatalogStubEnv({ walks: [{ items: S.LEAD_CATALOG.items, first: { providers: S.LEAD_CATALOG.providers } }] });
  const tabs = env.Session.buildTabs('s1', 'claude');
  const leadTab = tabs.tabs.find((t) => t.id === 'lead');
  await leadTab.loadRows();
  await S.settle();
  assert.equal(env.catalogWalks(), 1);
  env.Session.invalidateCatalog();
  const after = await leadTab.loadRows();
  await S.settle();
  assert.equal(env.catalogWalks(), 2, 'the invalidated entry walks again');
  assert.ok(after, 'loadRows still resolves');
});

test('a failed refresh after a good catalog keeps the previous gateway rows', async () => {
  const good = { items: S.LEAD_CATALOG.items, first: { providers: S.LEAD_CATALOG.providers } };
  const env = makeOpencode.makeCatalogStubEnv({ walks: [good, () => Promise.reject(new Error('memda down'))] });
  const tabs = env.Session.buildTabs('s1', 'claude');
  const leadTab = tabs.tabs.find((t) => t.id === 'lead');
  await leadTab.loadRows();
  await S.settle();
  assert.equal((await leadTab.loadRows()).footer, '4 native · 1 via gateway');
  // A registry change invalidates the good entry; the next open walks and the walk fails.
  env.Session.invalidateCatalog();
  const afterRefresh = await leadTab.loadRows();
  await S.settle();
  await S.settle();
  assert.equal(env.catalogWalks(), 2, 'the refresh walk started');
  const rows = afterRefresh.groups.flatMap((g) => g.rows);
  assert.equal(afterRefresh.groups.some((g) => g.id === 'routed:deepseek'), true, 'the previous gateway group survives the failed refresh');
  assert.equal(afterRefresh.footer, '4 native · 1 via gateway', 'the footer still counts the previous catalog');
  assert.ok(rows.length > 0);
});

test('a failed first walk is not retried in a loop inside one open, but the NEXT open walks again', async () => {
  const good = { items: S.LEAD_CATALOG.items, first: { providers: S.LEAD_CATALOG.providers } };
  const env = makeOpencode.makeCatalogStubEnv({ walks: [() => Promise.reject(new Error('memda down')), good] });
  const firstOpen = env.Session.buildTabs('s1', 'claude').tabs.find((t) => t.id === 'lead');
  assert.match((await firstOpen.loadRows()).footer, /loading gateway models/);
  await S.settle();
  await S.settle();
  // The ctl.reload re-render of the SAME open: the failure is shown, no second walk.
  const reloaded = await firstOpen.loadRows();
  assert.equal(reloaded.footer, '4 native · gateway models unavailable (memda down)');
  assert.equal(env.catalogWalks(), 1, 'one open burns one attempt; its reload never re-walks');
  // A new open (a new view) retries, and the recovered walk fills the gateway rows.
  const secondOpen = env.Session.buildTabs('s1', 'claude').tabs.find((t) => t.id === 'lead');
  assert.match((await secondOpen.loadRows()).footer, /loading gateway models/);
  await S.settle();
  assert.equal(env.catalogWalks(), 2, 'the next open walks again after a failure');
  assert.equal((await secondOpen.loadRows()).footer, '4 native · 1 via gateway');
});

// The live-shaped Opus 5.5 item — one identity whose preferred route is a Claude alias
// and whose other routes are Bedrock / Vertex ids. The per-route rule keeps it offered via
// the Bedrock route, never via a `claude-*` id.
S.OPUS_IDENTITY_CATALOG = {
  providers: [
    { id: 'pk-anthropic', routable: true, upstream_apis: ['anthropic-messages'] },
    { id: 'pk-bedrock', routable: true, upstream_apis: ['anthropic-messages'] },
  ],
  items: [
    {
      catalog_id: 'anthropic|claude-opus-5-5', model_id: 'claude-opus-5-5', identity_display_name: 'Claude Opus 5.5',
      display_name: 'Claude Opus 5.5', provider_type: 'anthropic', provider_name: 'Anthropic',
      identity_id: 'anthropic/claude-opus-5-5', route_count: 3, routes: [
        { provider_id: 'pk-anthropic', model_id: 'claude-opus-5-5', connection_kind: 'portkey' },
        { provider_id: 'pk-bedrock', model_id: 'anthropic.claude-opus-5-5', connection_kind: 'portkey' },
        { provider_id: 'pk-bedrock', model_id: 'global.anthropic.claude-opus-5-5', connection_kind: 'portkey' },
      ],
    },
  ],
};

test('an Opus 5.5 identity with a claude-* preferred route stays offered via its Bedrock route', () => {
  const extra = { catalog: S.OPUS_IDENTITY_CATALOG, servableAgents: S.servableAgentsFn, labelFor: (v) => v };
  const built = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, extra);
  const group = built.groups.find((g) => g.id === 'routed:anthropic');
  assert.ok(group, 'the Anthropic gateway group exists');
  const row = group.rows.find((r) => r.label === 'Claude Opus 5.5');
  assert.ok(row, 'the row is labelled by the identity display name');
  assert.notEqual(row.data.model, undefined);
  assert.equal(/^claude-/.test(String(row.data.model)), false, 'the chosen route is never a claude-* id');
  assert.equal(row.data.model, 'anthropic.claude-opus-5-5', 'the preferred route after filtering is the region-free Bedrock id');
  assert.equal(row.data.route_id, 'pk-bedrock');
  assert.equal(row.data.display, 'Claude Opus 5.5');
  assert.equal(built.footer, '4 native · 1 via gateway', 'the row is shown, not hidden');
});

test('an item whose ONLY routes are claude-* stays absent and never hidden-counted', () => {
  const claudeOnly = {
    providers: [{ id: 'p-gw', routable: true, upstream_apis: ['anthropic-messages'] }],
    items: [
      { catalog_id: 'anthropic|claude-sonnet-5', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', provider_type: 'anthropic', provider_name: 'Claude', route_count: 1, routes: [{ provider_id: 'p-gw', model_id: 'claude-sonnet-5', connection_kind: 'portkey' }] },
    ],
  };
  const built = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, { catalog: claudeOnly, servableAgents: S.servableAgentsFn, labelFor: (v) => v });
  assert.equal(built.groups.some((g) => g.id.startsWith('routed:')), false, 'a claude-*-only item never becomes a routed row');
  assert.equal(built.footer, '4 native · 0 via gateway', 'it is not counted hidden either');
});

test('the Delegate tab puts the CLI default row right after "Same as lead" with its badge', () => {
  const nativeRows = S.CLAUDE_OPTIONS.rows.filter((r) => r.kind === 'alias');
  const built = S.sessionPickerApi.buildDelegateRows({ agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows, catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn, cliDefault: { value: 'sonnet' } });
  assert.deepEqual(built.groups[0].rows.map((r) => r.data.model), ['', 'sonnet', 'opus', 'haiku'], 'the CLI default moves to second');
  assert.ok(built.groups[0].rows[1].badges.some((b) => b.text === 'Claude Code default' && b.tone === 'ok'), 'and gains the default badge');
  // No cliDefault: order is unchanged.
  const plain = S.sessionPickerApi.buildDelegateRows({ agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows, catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn });
  assert.deepEqual(plain.groups[0].rows.map((r) => r.data.model), ['', 'opus', 'sonnet', 'haiku']);
});

test('the error map builds the routed-refusal sentences with the server facts', () => {
  assert.match(S.sessionPickerApi.leadErrorMessage(400, { code: 'lead_route_invalid', reason: 'route_not_servable' }), /route not servable/);
  assert.equal(S.sessionPickerApi.leadErrorMessage(400, { code: 'lead_default_routed_unsupported', message: 'A gateway model can’t be your CLI default.' }), 'A gateway model can’t be your CLI default.');
  assert.equal(S.sessionPickerApi.leadErrorMessage(400, { code: 'lead_route_unavailable' }), 'The gateway route is unavailable, so the session stays on its current model.');
});

// The launch-time
// native-provider gate refuses a Codex thread whose stored provider no native config load resolves.
// The picker must surface that refusal as a SENTENCE naming the provider, not as a bare code.
test('the error map renders the codex_provider_missing sentence', () => {
  const message = 'This Codex thread was created on gateway provider `ctm-lead`; pick a model for this session to relaunch it.';
  assert.equal(S.sessionPickerApi.leadErrorMessage(400, { code: 'codex_provider_missing', message }), message);
  const fallback = S.sessionPickerApi.leadErrorMessage(400, { code: 'codex_provider_missing' });
  assert.match(fallback, /gateway provider/);
  assert.match(fallback, /pick a model for this session/);
  // The provider id in the server-built sentence is the load-bearing fact — never dropped.
  assert.match(S.sessionPickerApi.leadErrorMessage(400, { code: 'codex_provider_missing', message }), /`ctm-lead`/);
});

test('requestToast names the gateway for a routed request, and native text is unchanged', () => {
  // `route_display` is the MODEL's display name, so `via` must come from the route id via the
  // same short label the chips use — never from route_display.
  const routeId = 'portkey-int-example-modal';
  // Without a catalog the label is the bare short route id (never a guessed 'Direct ·'); with a
  // catalog that has the route, it is that route's chip label ('Portkey · …').
  const via = S.sessionPickerApi.shortProvider(routeId);
  const catalog = { items: [{ routes: [{ provider_id: routeId, connection_kind: 'portkey' }] }] };
  assert.equal(S.sessionPickerApi.leadRouteLabel(routeId, catalog), 'Portkey · ' + S.sessionPickerApi.shortProvider(routeId));
  assert.equal(S.sessionPickerApi.requestToast({ id: 'r0', agent: 'claude', model_id: 'm', route_id: routeId, state: 'awaiting_turn' }, (v) => v, catalog).message,
    'The target session is running m via Portkey · ' + S.sessionPickerApi.shortProvider(routeId) + '; its next completed root turn will confirm the model.');
  const routed = { id: 'r1', agent: 'claude', model_id: 'deepseek-v4p1-flash', route_id: routeId, route_display: 'DeepSeek V4.1 Flash', state: 'awaiting_turn' };
  const awaiting = S.sessionPickerApi.requestToast(routed, (v) => v);
  assert.equal(awaiting.type, 'info');
  assert.ok(awaiting.message.indexOf(via) !== -1, 'the toast names the route label, not the model');
  assert.equal(awaiting.message.indexOf('DeepSeek V4.1 Flash'), -1, 'route_display is not used as the via label');
  assert.deepEqual(awaiting, { type: 'info', message: 'The target session is running deepseek-v4p1-flash via ' + via + '; its next completed root turn will confirm the model.' });
  assert.deepEqual(S.sessionPickerApi.requestToast({ ...routed, state: 'applied' }, (v) => v), { type: 'success', message: 'deepseek-v4p1-flash via ' + via + ' is now this session’s lead.' });
  assert.deepEqual(S.sessionPickerApi.requestToast({ ...routed, state: 'applied', reason: 'route_not_saved', detail: 'The route was not saved.' }, (v) => v), { type: 'warning', message: 'The route was not saved.' });
  // A native request keeps today's text exactly.
  assert.deepEqual(S.sessionPickerApi.requestToast({ id: 'r2', agent: 'claude', model_id: 'claude-sonnet-5', state: 'awaiting_turn' }, (v) => v),
    { type: 'info', message: 'Claude is running claude-sonnet-5. The next completed root turn will confirm the model.' });
});

test('the chip gains a "via gateway" tag only when the session meta has a stored route', () => {
  const context = { labelFor: (v) => v, chipHeadline: { tags: ['1M'] }, tokenTitle: () => '' };
  const base = { meta: { model_id: 'deepseek-v4p1-flash' } };
  const without = S.codingSessionModelPresentation.sessionModelChipView({ modelId: 'deepseek-v4p1-flash' }, null, 'deepseek-v4p1-flash', false, context, base);
  assert.deepEqual(without.tags, ['1M'], 'no route: the tags are unchanged');
  const withRoute = S.codingSessionModelPresentation.sessionModelChipView({ modelId: 'deepseek-v4p1-flash' }, null, 'deepseek-v4p1-flash', false, context, { meta: { model_id: 'deepseek-v4p1-flash', lead_route: { route_id: 'p-ds', model: 'deepseek-v4p1-flash' } } });
  assert.deepEqual(withRoute.tags, ['1M', 'via gateway']);
  // The shared tags array is never mutated.
  assert.deepEqual(context.chipHeadline.tags, ['1M'], 'the source tags array is left intact');
});

test('a routed OpenCode lead’s chip names the route’s model, never the fixed ref ctm-lead/lead', () => {
  const labelFor = (v) => ({ 'glm-5-3': 'GLM 5.3', 'ctm-lead/lead': 'ctm-lead/lead', 'moonshotai/kimi-k2': 'Kimi K2' }[v] || v);
  const context = { labelFor: labelFor, glyphFor: () => '', tokenTitle: () => '' };
  // An OpenCode lead observes the FIXED ref ctm-lead/lead (the route rides env + configPatch), so
  // the chip must join through session.meta.lead_route.model — the same source a routed Claude lead’s
  // observed id already is.
  const session = { meta: { model_id: 'ctm-lead/lead', model_provider: 'ctm-lead', lead_route: { route_id: 'p-portkey', model: 'glm-5-3' } } };
  const view = S.codingSessionModelPresentation.sessionModelChipView({ modelId: 'ctm-lead/lead', providerId: 'ctm-lead' }, null, 'ctm-lead/lead', false, context, session);
  assert.equal(view.text, 'GLM 5.3', 'the chip names the route’s model, never ctm-lead/lead');
  assert.ok(view.tags.indexOf('via gateway') !== -1, 'and still says it is a gateway route');
  // A BARE ref + provider (the other spelling OpenCode reports) resolves the same way.
  const bare = S.codingSessionModelPresentation.sessionModelChipView({ modelId: 'lead', providerId: 'ctm-lead' }, null, 'lead', false, context, { meta: { model_id: 'lead', model_provider: 'ctm-lead', lead_route: { route_id: 'p-portkey', model: 'glm-5-3' } } });
  assert.equal(bare.text, 'GLM 5.3');
  // A routed CLAUDE lead is unchanged: its observed id IS the route model, so the label is the same either way.
  const claude = S.codingSessionModelPresentation.sessionModelChipView({ modelId: 'glm-5-3' }, null, 'glm-5-3', false, context, { meta: { model_id: 'glm-5-3', lead_route: { route_id: 'p-portkey', model: 'glm-5-3' } } });
  assert.equal(claude.text, 'GLM 5.3', 'Claude’s chip is byte-identical');
  // A NATIVE OpenCode model with no route is untouched.
  const native = S.codingSessionModelPresentation.sessionModelChipView({ modelId: 'moonshotai/kimi-k2' }, null, 'moonshotai/kimi-k2', false, context, { meta: { model_id: 'moonshotai/kimi-k2' } });
  assert.equal(native.text, 'Kimi K2');
});

test('the Delegate detail shows the precedence ladder with the winning rung marked', () => {
  const fall = S.sessionPickerApi.delegateDetailModel(null, S.VENDOR_PREFS, 'claude');
  assert.deepEqual(fall.ladder.map((r) => [r.rung, r.value, r.winning]), [
    ['session', '(none)', false], ['default', '(none)', false], ['vendor', 'Sonnet', true],
  ]);
  const session = S.sessionPickerApi.delegateDetailModel({ data: S.GLM_ROUTED }, S.SESSION_GLM_PREFS, 'claude', undefined, { routePane: { key: null }, catalogItems: S.WORKER_CATALOG.items });
  assert.deepEqual(session.ladder.map((r) => [r.rung, r.value, r.winning]), [
    ['session', 'GLM 5.3', true], ['default', 'Haiku', false], ['vendor', 'Sonnet', false],
  ]);
  assert.equal(session.now, 'GLM 5.3 (session pick)');
  assert.equal(session.afterApply, null, 'the selected row is the effective pick: no After apply line');
  assert.equal(session.nowGone, false);
  assert.equal(session.routes, null, 'no route pane unless the tab opens it for this row');
  assert.match(session.lane, /Routed worker/);
  assert.equal(session.route, 'p-portkey');
  assert.equal(session.title, 'GLM 5.3');
  const dflt = S.sessionPickerApi.delegateDetailModel(null, {
    effective: { lane: 'inherit', model: '', display: '', source: 'default' },
    ladder: [{ rung: 'session', value: null }, { rung: 'default', value: { lane: 'inherit', model: '' } }, { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } }],
  }, 'claude');
  assert.deepEqual(dflt.ladder.map((r) => r.winning), [false, true, false]);
  assert.equal(dflt.now, 'Same as lead (your default)');
});

// The NATIVE launch status ("Native subagents: …") and the
// /delegate SELECTION summary are two separate statements about two separate lanes, keyed off the
// server projection's launch pick (`session.meta.subagent_pick`) versus the stored pref the picker
// edits. A native transport refusal never implies external workers are unavailable, and a native
// selection never promises that the next /delegate call already runs the saved model (the
// selection resolves and refuses a native choice that conflicts with a live pin).
S.CODEX_PROXY_REFUSAL = 'this transport can’t redirect native subagents — use /delegate for an external worker; '
  + 'no lead account or model change is required';
S.CODEX_INHERIT_REFUSAL = 'Codex can’t enforce follow-lead routing for its native subagents — '
  + 'use /delegate for an external worker';

// The delegation copy is owned by the shared pure presenter (public/js/
// coding-session-model-presentation.js), which the desktop and the phone both load. It is host-free:
// it renders with exactly the callbacks its caller hands it, and the picker's exports are facades.
test('the shared presenter renders the delegation copy from the caller’s own helpers', () => {
  const presenter = S.codingSessionModelPresentation.createDelegationPresentation({
    sourceWords: (source) => ({ session: 'session pick', 'default': 'your default' }[source] || ''),
    displayFor: (pick, labelFor) => pick.display || labelFor(pick.model),
    effortOf: (pick) => (pick && pick.effort ? String(pick.effort) : ''),
    withEffort: (label, effort) => (effort ? label + ' · ' + effort : label),
    samePick: (a, b) => !!a && !!b && a.lane === b.lane && a.model === b.model,
    routeGone: () => false,
  });
  const identity = (value) => value;
  const line = presenter.subagentLine(
    { kind: 'native', model: 'haiku', source: 'default' },
    { lane: 'native', model: 'haiku', display: 'Haiku', source: 'default' },
    'claude', identity,
  );
  assert.equal(line.text, 'Native subagents: haiku (your default)', 'the module renders with the words it was given');
  assert.equal(line.selection, 'Delegate selection: native Haiku · effort not set');
  const summary = presenter.delegateDetailSummary({
    row: null,
    prefs: { effective: { lane: 'native', model: 'haiku', display: 'Haiku', source: 'session' } },
    agent: 'claude', labelFor: identity, view: { draftEffort: 'high', catalogItems: null },
  });
  assert.equal(summary.now, 'Haiku (session pick)', 'the saved selection is the source-worded display');
  assert.equal(summary.afterApply, null, 'no row is being previewed');
  // A saved NATIVE selection is not a next-/delegate effect: the note says it is saved, and the
  // pending relaunch action is its own line (no duplication in the note).
  assert.equal(summary.note, 'Saved as the native /delegate selection. Running workers keep their model.');
  assert.equal(summary.subagents.lane, 'native');
  assert.equal(summary.subagents.pendingAction, 'Relaunch this session to update native defaults.',
    'the view carries no applied pick and the saved pref is native, so the launch defaults are stale');
  assert.equal(presenter.delegateSelectionNote('routed'), 'Takes effect at the next /delegate. Running workers keep their model.');
  assert.equal(presenter.delegateSelectionNote('inherit'), 'Saved as /delegate’s same-as-lead selection. Running workers keep their model.');
  assert.equal(presenter.delegateApplyNote('routed', 'claude', ''), 'Takes effect at the next /delegate; running workers keep their model.');
  assert.equal(presenter.delegateApplyNote('native', 'codex', '', true),
    'Saved as the native /delegate selection. Relaunch this session to update native defaults. Running workers keep their model.',
    'the relaunch advice appears only when the caller says the applied launch is stale');
  assert.equal(presenter.delegateApplyNote('native', 'codex', '', false),
    'Saved as the native /delegate selection. Running workers keep their model.',
    'a native save that already matches the applied launch advises no relaunch');
  assert.equal(presenter.delegateEffortNote('claude', 'native'), 'Applies to explicit /delegate native calls.');
  assert.equal(presenter.delegateEffortNote('codex', 'inherit'), 'Inherited — nothing to set here.',
    'inheritance is a CLI-level fact: no claim that Codex enforces follow-lead routing');
  assert.equal(presenter.subagentReasonSentence('route_not_servable'), 'the picked route can’t serve this agent (route_not_servable)');
});

test('subagent line: a vendor/none stored pref with no launch pick reads as the CLI default', () => {
  const vendorEff = { lane: 'native', model: 'sonnet', display: '', source: 'vendor' };
  const line = S.sessionPickerApi.subagentLine(null, vendorEff, 'claude');
  assert.equal(line.text, 'Native subagents: CLI default');
  assert.equal(line.pendingRelaunch, false, 'a vendor default needs no relaunch');
  assert.equal(line.selection, 'Delegate selection: this session’s default native subagent',
    'no worker model is picked, so no external worker is claimed either');
  assert.equal(line.effortNote, null, 'no launch pick records no effort claim');
  assert.equal(line.pendingAction, null, 'nothing is pending, so no relaunch action is offered');
});

test('subagent line: a matching native launch pick shows the model and its default source', () => {
  const projected = { kind: 'native', model: 'haiku', source: 'default' };
  const effective = { lane: 'native', model: 'haiku', display: '', source: 'default' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude', labelFor);
  assert.equal(line.text, 'Native subagents: Haiku (your default)');
  assert.equal(line.pendingRelaunch, false, 'same model and kind: nothing pending');
  assert.equal(line.selection, 'Delegate selection: native Haiku · effort not set',
    'a native pick is a native helper selection — no new external worker is claimed');
  assert.doesNotMatch(line.selection, /next \/delegate/, 'a native selection never promises the next /delegate call runs it');
});

test('subagent line: a native model change (an env var at spawn) is pending a relaunch', () => {
  const projected = { kind: 'native', model: 'haiku', source: 'default' };
  const effective = { lane: 'native', model: 'sonnet', display: '', source: 'default' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude');
  assert.equal(line.pendingRelaunch, true);
  assert.equal(line.text, 'Native subagents: haiku (your default) · applies on next launch');
});

test('subagent line: a routed swap is live — it shows the configured display, never pending', () => {
  const projected = { kind: 'routed', model: 'glm-5-3', source: 'session' };
  const effective = { lane: 'routed', model: 'glm-5-1-fp8', display: 'GLM 5.1 FP8', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude');
  assert.equal(line.text, 'Native subagents: configured for GLM 5.1 FP8 (session pick)',
    'a routed alias is configured/requested — never proof of what a child consumed');
  assert.equal(line.pendingRelaunch, false, 'the next subagent uses the stored routed pick with no relaunch');
  assert.equal(line.selection, 'External workers: GLM 5.1 FP8 · effort not set · next /delegate');
  assert.equal(line.pendingAction, null);
});

test('subagent line: a session routed pick with no launch pick is pending the next launch', () => {
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(null, effective, 'claude');
  assert.equal(line.text, 'Native subagents: CLI default · applies on next launch');
  assert.equal(line.pendingRelaunch, true);
  assert.equal(line.selection, 'External workers: GLM 5.3 · effort not set · next /delegate');
  assert.equal(line.pendingAction, 'Relaunch this session to update native defaults.');
});

test('subagent line: an unservable Codex pick states the reason, keeps the external lane, and is never pending', () => {
  const projected = { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session' };
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex');
  assert.equal(line.text, 'Native subagents: CLI default — ' + S.CODEX_PROXY_REFUSAL,
    'the refusal scopes to native subagents and this transport, claims no account/login fact, and needs no lead change');
  assert.equal(line.pendingRelaunch, false, 'a relaunch does not fix an unservable pick');
  assert.equal(line.selection, 'External workers: GLM 5.3 · effort not set · next /delegate',
    'the selected external model is explicitly still available despite the native refusal');
  assert.equal(line.pendingAction, null, 'the refusal is not pending: a relaunch reproduces it');
});

test('subagent line: a route_* unservable reason names the route refusal', () => {
  const projected = { kind: 'unservable', reason: 'route_not_servable', source: 'session' };
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude');
  assert.equal(line.text, 'Native subagents: CLI default — the picked route can’t serve this agent (route_not_servable)');
  assert.equal(line.pendingRelaunch, false);
});

test('subagent line: an origin_unreachable unservable reason names the unreachable route server', () => {
  const projected = { kind: 'unservable', reason: 'origin_unreachable', source: 'session' };
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude');
  assert.equal(line.text, 'Native subagents: CLI default — the picked route’s server can’t be reached from this machine — use /delegate with a route this machine can reach');
  assert.equal(line.pendingRelaunch, false, 'a relaunch does not fix a route this machine cannot dial');
});

test('subagent line: an unknown unservable reason is passed through verbatim, never guessed', () => {
  const projected = { kind: 'unservable', reason: 'launch_owner_unavailable', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' }, 'codex');
  assert.equal(line.text, 'Native subagents: CLI default — launch_owner_unavailable');
});

test('subagent line: a stored codex inherit pick resolves unservable at launch, and is not pending', () => {
  const projected = { kind: 'unservable', reason: 'codex_inherit_unenforceable', source: 'session' };
  const effective = { lane: 'inherit', model: '', display: '', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex');
  assert.equal(line.text, 'Native subagents: CLI default — ' + S.CODEX_INHERIT_REFUSAL,
    'the limit is ENFORCEMENT of follow-lead routing, never a claim that Codex cannot run the same model');
  assert.equal(line.pendingRelaunch, false, 'the stored inherit pick is exactly what the launch produced');
  assert.equal(line.selection, 'Delegate selection: the lead’s model, which Codex can’t enforce for native subagents',
    'no phantom “chosen external model” for a native/inherit lane');
});

// An unservable launch stops being terminal once the saved pref is one the next spawn WOULD
// honour. A native pick is exactly that (the role file / FORCE env path), so it is pending.
test('subagent line: an unservable launch with a now-native stored pick is pending the next launch', () => {
  const projected = { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session' };
  const effective = { lane: 'native', model: 'haiku', display: '', source: 'default' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex', labelFor);
  assert.equal(line.pendingRelaunch, true, 'a native pick is what the refusal left room for');
  assert.equal(line.text, 'Native subagents: CLI default — ' + S.CODEX_PROXY_REFUSAL + ' · applies on next launch');
  assert.equal(line.selection, 'Delegate selection: native Haiku · effort not set');
});

// The launch-time fact (`subagent_pick.native_subagents`, v58 projection) is what the UI
// states: `'disabled'` means THIS launch refused `spawn_agent` because the saved pick is a routed
// worker, `''` is a KNOWN "not denied" and an absent fact is unknown (a pre-v58 row). The contextual
// explanation reads that fact, never today's preference, so a session
// launched before the restart is never described as denied.
S.NATIVE_SUBAGENTS_DISABLED_SENTENCE = 'native sub-agents are off for this launch (spawn_agent is refused) '
  + 'because the saved pick is a routed worker — /delegate runs it. To use native sub-agents, pick a native '
  + 'model here and relaunch.';
test('a launch that recorded native_subagents:disabled states the refusal and the remedy', () => {
  const projected = { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session', native_subagents: 'disabled' };
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex');
  assert.equal(line.text, 'Native subagents: CLI default — ' + S.NATIVE_SUBAGENTS_DISABLED_SENTENCE);
  assert.equal(line.pendingRelaunch, false, 'the recorded refusal is what this launch did; a relaunch reproduces it');
  assert.equal(line.selection, 'External workers: GLM 5.3 · effort not set · next /delegate',
    'the external lane is still the remedy and still available');
});

test('a KNOWN-not-denied (\'\') and an absent fact keep today’s sentences unchanged', () => {
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' };
  const known = S.sessionPickerApi.subagentLine(
    { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session', native_subagents: '' }, effective, 'codex');
  assert.equal(known.text, 'Native subagents: CLI default — ' + S.CODEX_PROXY_REFUSAL, '\'\' is a recorded "not denied"');
  const unknown = S.sessionPickerApi.subagentLine(
    { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session' }, effective, 'codex');
  assert.equal(unknown.text, 'Native subagents: CLI default — ' + S.CODEX_PROXY_REFUSAL,
    'a pre-v58 row carries no fact and must never be described as denied');
});

test('only the exact recorded fact selects the new sentence; malformed values never claim a deny', () => {
  const presenter = S.codingSessionModelPresentation.createDelegationPresentation({});
  for (const launch of [null, undefined, {}, { native_subagents: null }, { native_subagents: undefined },
    { native_subagents: '' }, { native_subagents: 'off' }, { native_subagents: 'DISABLED' },
    { native_subagents: true }, { native_subagents: 1 }]) {
    assert.equal(presenter.subagentReasonSentence('codex_lead_not_on_proxy', launch), S.CODEX_PROXY_REFUSAL,
      `launch fact ${JSON.stringify(launch)} must keep today's sentence`);
  }
  assert.equal(presenter.subagentReasonSentence('codex_lead_not_on_proxy', { native_subagents: 'disabled' }),
    S.NATIVE_SUBAGENTS_DISABLED_SENTENCE);
  assert.equal(presenter.subagentReasonSentence('codex_lead_not_on_proxy'), S.CODEX_PROXY_REFUSAL,
    'the one-argument form keeps working for callers that have no launch fact');
});