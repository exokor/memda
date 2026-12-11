'use strict';
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const OPENCODE_FRESH_FOOTER = 'Restarts OpenCode on the new model. Nothing has been sent yet, so nothing is lost.';
const OPENCODE_RESUME_FOOTER = 'Restarts OpenCode on the new model and continues this conversation.';
const OPENCODE_SESSION_ACTION = 'Use for this session';



test('the maker badge is the row’s own provider, variants are sublabel text, and no effort control exists', async () => {
  const env = makeOpencode.makeOpencodeEnv();
  const { tab } = makeOpencode.opencodeLeadTab(env);
  const ctl = S.stubCtl();
  const loaded = await tab.loadRows(ctl);
  const rows = S.nativeRowsOf(loaded);
  assert.deepEqual(S.makerTagsOf(rows[0]), ['moonshotai'], 'the maker badge is the row provider');
  assert.deepEqual(S.makerTagsOf(rows[1]), ['zai']);
  for (const vendor of ['Anthropic', 'OpenAI']) {
    assert.equal(JSON.stringify(rows).includes(vendor), false, `${vendor} is never an OpenCode row's maker`);
  }
  // `variants` are text, never a control.
  assert.equal(rows[0].sublabel, 'variants: low, high');
  assert.equal(rows[1].sublabel, '');
  // The detail pane of that row carries no effort row at all (no label, no choices, no fixed line).
  const detail = tab.detail(rows[0], ctl);
  assert.equal(detail.byClass('memda-model-effort-choice').length, 0, 'no effort choices for OpenCode');
  assert.equal(detail.byClass('memda-model-effort-label').length, 0, 'no effort label either');
  assert.equal(detail.byClass('memda-model-effort-fixed').length, 0, 'and no effort fallback line');
  assert.equal(/effort/i.test(detail.textContent), false, 'the pane never mentions effort');
  // …and the REAL desktop popover renders the same facts: provider tag, variants as the row's
  // description, zero effort buttons.
  const desk = makeOpencode.makeOpencodeEnv();
  const control = desk.createControl('s1');
  assert.ok(control, 'an OpenCode tab carries the model chip');
  desk.dom.doc.body.appendChild(control);
  desk.dom.dispatch(control.children[0], 'click');
  await S.settleTurns(4);
  const pop = S.popoverOf(desk);
  assert.ok(pop, 'the click opened the real popover');
  const options = pop.byRole('option');
  assert.equal(options.length, 4, 'the two CLI rows AND the two routed gateway rows are rendered');
  const kimi = options.find((o) => o.textContent.includes('Kimi K2'));
  assert.deepEqual(S.textsOf(kimi.byClass('memda-model-tag')), ['moonshotai', 'Current'],
    'the rendered maker tag is the provider (the Current tag rides beside it)');
  assert.equal(kimi.byClass('memda-model-row-desc')[0].textContent, 'variants: low, high',
    'the variants ride the row description');
  assert.equal(pop.byClass('memda-model-effort-choice').length, 0, 'the popover offers no effort control');
  assert.equal(pop.byClass('memda-model-source-note')[0].textContent, OPENCODE_FRESH_FOOTER,
    'and the popover footer is the same sentence');
});

test('an unreadable OpenCode catalog names OpenCode in the footer, with zero clickable rows; Codex is unchanged', () => {
  const message = 'opencode --models failed: exit 1';
  const codex = S.sessionPickerApi.buildLeadRows(
    { ...S.CODEX_OPTIONS, rows: [], cli_default: null, list_error: 'codex app-server: model list failed' }, '', null, null, null);
  const opencode = S.sessionPickerApi.buildLeadRows(makeOpencode.opencodeOptions({ over: { rows: [], list_error: message } }), '', null, null, null);
  // Codex's no-catalog footer is exactly what it was before (its list_error is not a gateway error).
  assert.equal(codex.footer, '0 native · gateway models unavailable');
  assert.equal(opencode.footer, 'OpenCode could not list its models (' + message + ')');
  assert.deepEqual(S.nativeRowsOf(opencode), [], 'the failed catalog yields no rows');
  // Whatever the server shaped, no row of a failed listing is clickable.
  const withRows = S.sessionPickerApi.buildLeadRows(makeOpencode.opencodeOptions({ over: { list_error: message } }), '', null, null, null);
  const rows = S.nativeRowsOf(withRows);
  assert.equal(rows.length, 2);
  assert.equal(rows.every((r) => r.disabled && r.disabled.reason === message), true);
  // A failed CLI listing unselects the NATIVE rows only — a routed gateway row stays clickable.
  const routed = S.sessionPickerApi.buildLeadRows(makeOpencode.opencodeOptions({ over: { list_error: message } }), '', null, null,
    { catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn, labelFor: (v) => v });
  assert.equal(routed.footer, 'OpenCode could not list its models (' + message + ')',
    'the OpenCode listing verdict, never the gateway one');
  assert.equal(S.nativeRowsOf(routed).every((r) => r.disabled && r.disabled.reason === message), true,
    'the native rows are unselectable');
  assert.equal(S.routedRowsOf(routed).length, 2, 'the routed rows are still shown');
  assert.equal(S.routedRowsOf(routed).every((r) => !r.disabled), true,
    'and stay clickable — a CLI listing failure is not a gateway failure');
});

test('the picker’s leadWireAgent equals the server module’s for every agent', () => {
  const server = require('../../../lib/lead-wire-agent');
  assert.equal(typeof S.sessionPickerApi.leadWireAgent, 'function', 'the picker exposes its one wire mapping');
  assert.equal(server.leadWireAgent('opencode'), 'claude', 'an OpenCode lead speaks the claude wire');
  for (const agent of ['claude', 'codex', 'opencode', 'gemini']) {
    assert.equal(S.sessionPickerApi.leadWireAgent(agent), server.leadWireAgent(agent),
      `${agent}: the client and server mappings never drift`);
  }
});

test('a routed OpenCode Lead row applies with route_id + model_id, on a fresh OR a prompted tab', async () => {
  const env = makeOpencode.makeOpencodeEnv();
  const { tab } = makeOpencode.opencodeLeadTab(env);
  const ctl = S.stubCtl();
  const routedRow = await makeOpencode.routedRowOf(tab, ctl);
  assert.ok(routedRow, 'the OpenCode Lead renders a routed gateway row');
  assert.equal(routedRow.data.lane, 'routed');
  const result = await tab.onApply(routedRow, 'session');
  assert.equal(result.ok, true, 'a routed row applies like a Claude lead routed row');
  assert.equal(env.posts.length, 1, 'exactly one launch_model POST');
  const body = env.posts[0];
  assert.equal(body.model_id, routedRow.data.model, 'the routed row sends its wire model id');
  assert.equal(body.route_id, routedRow.data.route_id, 'and its gateway route id, exactly as leadApplyBody does');
  assert.equal(body.request_kind, 'launch_model');
  assert.equal(body.scope, 'session');
  // A PROMPTED tab now takes the same routed row in place — the ref ctm-lead/lead survives a
  // resume, so the carrier only has to point it at the new route.
  const rsEnv = makeOpencode.makeOpencodeEnv({ options: makeOpencode.opencodeOptions({ mode: 'resume_relaunch' }) });
  const rsTab = makeOpencode.opencodeLeadTab(rsEnv).tab;
  const rsRow = await makeOpencode.routedRowOf(rsTab, S.stubCtl());
  const swapped = await rsTab.onApply(rsRow, 'session');
  assert.equal(swapped.ok, true, 'a routed row on a prompted tab applies in place too');
  assert.equal(rsEnv.posts.length, 1, 'exactly one launch_model POST');
  assert.equal(rsEnv.posts[0].route_id, rsRow.data.route_id, 'and it names the new route');
});

test('the phone sheet renders the OpenCode tab identically and a resume_relaunch tap POSTs like the desktop', async () => {
  // The phone app spells no create frame of its own any more — every switching mode POSTs the shared
  // launch_model body, so phone and desktop send one shape.
  const config = S.PHONE_APP_SOURCE.slice(S.PHONE_APP_SOURCE.indexOf('phoneModelPicker.configureHost({'), S.PHONE_APP_SOURCE.indexOf('fetchAllModelPages: (path, operation)'));
  assert.equal(/type: 'create'|cmd: 'opencode'/.test(config), false,
    'the phone spells no frame of its own — the shared module composes it');
  // Behavioural parity: the REAL sheet over the REAL shared tab.
  const posts = [];
  const ph = makeOpencode.makePhoneEnv({
    actionAgent: 'opencode',
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: makeOpencode.opencodeOptions({ mode: 'resume_relaunch' }) }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'POST /api/sessions/s1/lead-model': (f) => { posts.push(f.body); return { body: { ok: true, request: {} } }; },
    },
  });
  ph.card.cwd = '/Users/example-me/proj';
  ph.card.model_id = 'moonshotai/kimi-k2';
  ph.Session.configureHost(makeOpencode.phoneOpencodeHost(ph, { card: ph.card }));
  assert.equal(ph.sheet.open('s1', 'lead'), true, 'the sheet opens the OpenCode tab');
  await S.settleTurns(4);
  assert.equal(ph.els['model-picker-tabs'].children.length, 2, 'two tabs (Lead + Delegate), as on the desktop');
  assert.equal(ph.els['model-picker-count'].textContent, OPENCODE_RESUME_FOOTER, 'the footer is the same sentence');
  const sheetRows = ph.els['model-picker-list'].byRole('option');
  assert.equal(sheetRows.length, 2, 'the same rows');
  assert.deepEqual(S.textsOf(sheetRows[0].byClass('model-sheet-tag')), ['moonshotai', 'Current'],
    'the same maker badge, drawn by the phone renderer');
  const action = ph.els['model-picker-actions'].children.find((b) => b.dataset.actionId === 'session');
  assert.ok(action, 'the action is drawn from the shared tab');
  assert.equal(action.textContent, OPENCODE_SESSION_ACTION, 'and labelled from the shared mode verdict');
  S.clickNode(action);
  await S.settleTurns(4);
  assert.equal(posts.length, 1, 'the tap sent one launch_model POST');
  assert.equal(posts[0].model_id, 'moonshotai/kimi-k2');
  assert.equal(posts[0].request_kind, 'launch_model');
  assert.equal(ph.closed.length, 1, 'a successful action closes the sheet');
});

// ===================================================================
// The OpenCode lead's Delegate TAB and the chip's delegate segment, built by the
// SAME generic code Claude and Codex use. Only four facts are OpenCode-specific: its native
// rows are the CLI's own `provider/model` rows; its vendor rung is `{lane:'inherit'}`, so
// "Same as lead" IS the vendor default and a native row offers no effort; its routed rows are
// the ones the WORKER harness (`claude`) can serve; and the launch refusal for a routed pick is
// `opencode_routed_requires_mcp`. Every case drives the shipped buildTabs / loadRows / detail
// / onApply / chipModel and the REAL renderers.
// ===================================================================
S.OPENCODE_LABELS = { 'moonshotai/kimi-k2': 'Kimi K2', 'zai/glm-5.3': 'GLM 5.3' };
// The prefs body Memda serves for an OpenCode lead with nothing saved: the vendor rung is the INHERIT
// pick, and neither the session nor the default rung is set.
S.OPENCODE_VENDOR_PREFS = {
  effective: { lane: 'inherit', model: '', route_id: '', identity_id: '', display: 'Same as lead', source: 'vendor' },
  ladder: [
    { rung: 'session', value: null },
    { rung: 'default', value: null },
    { rung: 'vendor', value: { lane: 'inherit', model: '', route_id: '', identity_id: '', display: '' } },
  ],
};

test('an OpenCode lead opens the shared Delegate tab whose native group is its own CLI rows', async () => {
  const env = makeOpencode.makeOpencodeDelegateEnv();
  const { built, tab } = makeOpencode.opencodeDelegateTab(env);
  assert.ok(tab, 'the OpenCode picker really carries a Delegate tab (no single-tab early return)');
  assert.equal(built.heading, 'Which model do you want to set?', 'the shared role heading, exactly');
  assert.deepEqual(S.rootArray(built.tabs).map((t) => t.id), ['lead', 'delegate']);
  assert.equal(tab.label, 'Delegate');
  const loaded = await tab.loadRows(S.stubCtl());
  const groups = S.rootArray(loaded.groups);
  assert.equal(groups[0].id, 'native');
  assert.equal(groups[0].label, 'Native subagent (inside this OpenCode session)', 'the group names OpenCode');
  const rows = S.nativeRowsOf(loaded);
  assert.deepEqual(rows.map((r) => r.label), ['Same as lead', 'Kimi K2', 'GLM 5.3'],
    '"Same as lead" plus one row per CLI option row, labelled by that row');
  assert.deepEqual(rows.map((r) => r.data.model), ['', 'moonshotai/kimi-k2', 'zai/glm-5.3'],
    'the value is the CLI’s own `provider/model`');
  assert.deepEqual(rows.map((r) => r.data.lane), ['inherit', 'native', 'native']);
  assert.equal(rows[0].current, true, 'the inherit pick is what this session runs');
  assert.equal(rows[1].current, false, 'nothing else is claimed as current');
  assert.deepEqual(S.routedRowsOf(loaded).map((r) => r.data.model), ['kimi-k2', 'glm-5-3'],
    'the routed half is built too (pins WHICH rows)');
  assert.deepEqual(S.rootArray(tab.actions).map((a) => a.id), ['session', 'session+default', 'reset'],
    'the generic Delegate actions, unchanged for an OpenCode lead');
});

test('open(id, chip, "delegate") lands an OpenCode picker on the Delegate tab in the real popover', async () => {
  const env = makeOpencode.makeOpencodeDelegateEnv();
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  assert.ok(env.Session.open('s1', control.children[0], 'delegate'), 'open() returns a handle');
  await S.settleTurns(6);
  const pop = S.popoverOf(env);
  assert.ok(pop, 'the real popover is mounted');
  assert.deepEqual(S.roleTabs(pop).map((t) => t.byClass('ctm-model-picker-role-name')[0].textContent), ['Lead', 'Delegate']);
  const active = S.roleTabs(pop).find((t) => t.getAttribute('aria-selected') === 'true');
  assert.equal(active.byClass('ctm-model-picker-role-name')[0].textContent, 'Delegate',
    'the requested role is the one on screen (no `agent !== "opencode"` guard left)');
  assert.equal(S.roleTab(pop, 'Delegate').byClass('ctm-model-picker-role-value')[0].textContent, 'Same as lead (vendor default)',
    'the role tab states the OpenCode vendor rung');
  const snap = makeOpencode.desktopSnapshot(pop);
  assert.equal(snap.groups[0].label, 'Native subagent (inside this OpenCode session)');
  assert.deepEqual(snap.groups[0].rows.map((r) => r.label), ['Same as lead', 'Kimi K2', 'GLM 5.3']);
  assert.equal(snap.footer, '2 routed worker models · 2 hidden: 1 native API only · 1 not for Claude');
});

test('the "Vendor default" badge follows an OpenCode inherit vendor rung; Claude’s native rung is unchanged', async () => {
  const env = makeOpencode.makeOpencodeDelegateEnv();
  const { tab } = makeOpencode.opencodeDelegateTab(env);
  const rows = S.nativeRowsOf(await tab.loadRows(S.stubCtl()));
  assert.deepEqual(S.badgeTextsOf(rows[0]), ['Native', 'Selected', 'Vendor default'],
    'for an OpenCode lead the vendor rung IS the inherit pick, so "Same as lead" is the vendor default');
  assert.deepEqual(S.badgeTextsOf(rows[1]), ['Native'], 'an OpenCode native row carries no vendor badge');
  // Claude: the vendor rung is a NATIVE model, so the inherit row keeps exactly today's badges.
  const claude = S.sessionPickerApi.buildDelegateRows({
    agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows: [{ value: 'sonnet', label: 'Sonnet' }], catalog: null,
  });
  assert.deepEqual(S.badgeTextsOf(claude.groups[0].rows[0]), ['Native'], 'Claude’s inherit row is not the vendor default');
  assert.deepEqual(S.badgeTextsOf(claude.groups[0].rows[1]), ['Native', 'Selected', 'Vendor default'], 'its native vendor rung still is');
});

test('an OpenCode native delegate row offers no effort and Apply PUTs effort ""', async () => {
  const env = makeOpencode.makeOpencodeDelegateEnv();
  const { tab } = makeOpencode.opencodeDelegateTab(env);
  const ctl = S.stubCtl();
  const rows = S.nativeRowsOf(await tab.loadRows(ctl));
  const glm = rows.find((r) => r.data.model === 'zai/glm-5.3');
  const detail = tab.detail(glm, ctl);
  assert.equal(detail.byClass('memda-model-effort-choice').length, 0, 'no effort choices on an OpenCode native row');
  assert.equal(detail.byClass('memda-model-effort-fixed')[0].textContent, 'Uses the model’s default',
    'the row states the model default instead of inventing a level');
  const res = await tab.onApply(glm, 'session');
  assert.equal(res.ok, true, 'the save succeeded');
  assert.equal(env.puts.length, 1, 'exactly one delegate-pref write');
  assert.deepEqual(
    { lane: env.puts[0].lane, model: env.puts[0].model, effort: env.puts[0].effort },
    { lane: 'native', model: 'zai/glm-5.3', effort: '' },
    'a native OpenCode row saves the empty effort, never a level its CLI cannot take',
  );
});

test('an OpenCode lead’s routed rows are the ones the WORKER harness can serve', async () => {
  const env = makeOpencode.makeOpencodeDelegateEnv();
  const { tab } = makeOpencode.opencodeDelegateTab(env);
  const loaded = await tab.loadRows(S.stubCtl());
  const opencodeModels = S.routedRowsOf(loaded).map((r) => r.data.model);
  // The SAME catalog through the Claude lead — what a Claude tab shows today. The OpenCode answer must
  // be identical, because a routed worker for an OpenCode lead runs on the claude-code harness.
  const claudeBuilt = S.sessionPickerApi.buildDelegateRows({
    agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows: [], catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn,
  });
  assert.deepEqual(opencodeModels, S.routedRowsOf(claudeBuilt).map((r) => r.data.model),
    'the OpenCode lead sees exactly the claude-servable routed rows');
  assert.deepEqual(opencodeModels, ['kimi-k2', 'glm-5-3'], 'the maker order the shared builder uses');
  assert.deepEqual(S.routedGroupIds(loaded), ['routed:moonshot', 'routed:zai']);
  // The mapping is load-bearing: no catalog provider serves `opencode`, so the literal filter hides BOTH.
  assert.equal(S.WORKER_CATALOG.providers.every((p) => S.rootArray(S.servableAgentsFn(p)).indexOf('opencode') < 0), true,
    'no catalog provider can serve an opencode worker');
  assert.equal(S.rootArray(S.sessionPickerApi.servableAgents({ upstream_apis: ['anthropic-messages'] })).indexOf('opencode') < 0, true,
    'and the picker’s own clone never yields opencode either');
  // The hidden-route summary speaks for the WORKER harness too: "not for Claude", never "not for OpenCode".
  assert.equal(loaded.footer, '2 routed worker models · 2 hidden: 1 native API only · 1 not for Claude');
  assert.equal(String(loaded.footer).indexOf('OpenCode'), -1);
  // Codex is untouched: its own harness still filters by codex.
  const codex = S.sessionPickerApi.buildDelegateRows({
    agent: 'codex', prefs: S.OPENCODE_VENDOR_PREFS, nativeRows: [], catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn,
  });
  assert.equal(codex.footer, '3 routed worker models · 1 hidden: 1 native API only');
});

test('Apply writes session:<id>, and the OpenCode-wide default writes default:opencode too', async () => {
  const session = makeOpencode.makeOpencodeDelegateEnv();
  const built = makeOpencode.opencodeDelegateTab(session);
  assert.deepEqual(S.rootArray(built.tab.actions).map((a) => a.label),
    ['Use for this session', 'Use and make default for OpenCode leads', 'Clear session pick'],
    'the two scopes the shared Apply offers, worded for OpenCode');
  const ctl = S.stubCtl();
  const rows = S.nativeRowsOf(await built.tab.loadRows(ctl));
  const glm = rows.find((r) => r.data.model === 'zai/glm-5.3');
  built.tab.detail(glm, ctl);
  assert.equal((await built.tab.onApply(glm, 'session')).ok, true);
  assert.deepEqual(session.puts.map((p) => p.scope_key), ['session:s1'], 'only this session’s scope');

  // "Use and make default" writes BOTH scopes, in order, with the same pick.
  const wide = makeOpencode.makeOpencodeDelegateEnv();
  const wideTab = makeOpencode.opencodeDelegateTab(wide).tab;
  const wideRows = S.nativeRowsOf(await wideTab.loadRows(ctl));
  const wideGlm = wideRows.find((r) => r.data.model === 'zai/glm-5.3');
  wideTab.detail(wideGlm, ctl);
  const res = await wideTab.onApply(wideGlm, 'session+default');
  assert.equal(res.ok, true);
  assert.deepEqual(wide.puts.map((p) => p.scope_key), ['session:s1', 'default:opencode'],
    'the session scope first, then the OpenCode-wide default');
  assert.deepEqual(wide.puts.map((p) => [p.lane, p.model, p.effort]), [['native', 'zai/glm-5.3', ''], ['native', 'zai/glm-5.3', '']],
    'the same pick and the same empty effort in both scopes');
  assert.match(wide.toasts[wide.toasts.length - 1].message, /^Delegate: GLM 5\.3 for this session and as your OpenCode default\./);
});

test('a native save that diverges from the launch projection advises a relaunch', async () => {
  const projected = { kind: 'native', model: 'zai/glm-5.3', effort: '', source: 'default' };
  const kimi = { lane: 'native', model: 'moonshotai/kimi-k2', display: 'Kimi K2', source: 'session', effort: '' };
  const prefs = {
    effective: kimi,
    ladder: [
      { rung: 'session', value: { lane: 'native', model: 'moonshotai/kimi-k2', display: 'Kimi K2' } },
      { rung: 'default', value: null },
      { rung: 'vendor', value: { lane: 'inherit', model: '', display: '' } },
    ],
  };
  const env = makeOpencode.makeOpencodeDelegateEnv({
    session: S.opencodeSession({ meta: { model_id: 'moonshotai/kimi-k2', subagent_pick: projected } }),
    prefs,
  });
  const { tab } = makeOpencode.opencodeDelegateTab(env);
  const ctl = S.stubCtl();
  const rows = S.nativeRowsOf(await tab.loadRows(ctl));
  const kimiRow = rows.find((r) => r.data.model === 'moonshotai/kimi-k2');
  const detail = tab.detail(kimiRow, ctl);
  assert.match(detail.textContent, /Native subagents: GLM 5\.3 \(your default\) · applies on next launch/,
    'the launch (GLM) and the saved pick (Kimi) diverge, and the detail says so');
  assert.match(detail.textContent, /Relaunch this session to update native defaults\./, 'with the pending action stated, never performed');
  assert.equal((await tab.onApply(kimiRow, 'session')).ok, true);
  assert.equal(env.toasts[env.toasts.length - 1].message,
    'Delegate for this session: Kimi K2. Saved as the native /delegate selection. Relaunch this session to update native defaults. Running workers keep their model.',
    'the toast carries the relaunch sentence for the divergent native pick');
});

test('the routed-worker refusal for an OpenCode lead is a real sentence', () => {
  const sentence = S.sessionPickerApi.subagentReasonSentence('opencode_routed_requires_mcp');
  assert.equal(sentence, 'OpenCode’s built-in subagents can’t run a routed worker model — routed workers need the Memda MCP server in this session');
  assert.notEqual(sentence, 'opencode_routed_requires_mcp', 'never the bare code');
  // …and it reaches the pane through the shared subagent line (an OpenCode launch refused for a routed worker model).
  const line = S.sessionPickerApi.subagentLine(
    { kind: 'unservable', reason: 'opencode_routed_requires_mcp', source: 'session' },
    { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session', effort: '' }, 'opencode');
  assert.equal(line.text, 'Native subagents: CLI default — ' + sentence);
  assert.equal(line.pendingRelaunch, false, 'a still-unsupported routed pick is never fixed by a relaunch');
});

test('the OpenCode chip gains the delegate segment and summary tooltip; its lead half is unchanged', async () => {
  const env = makeOpencode.makeOpencodeDelegateEnv();
  const first = env.Session.chipModel('s1');
  assert.ok(first, 'an OpenCode tab now builds a chip model (it is a control, not a read-only row)');
  assert.equal(first.delegate.label, '…', 'before the read lands the delegate segment says it is reading');
  await S.settleTurns(6);
  const model = env.Session.chipModel('s1');
  // The LEAD half: exactly the values the read-only presentation produced for an OpenCode tab before
  // (Gemini keeps that read-only path — pinned in token-chip-tooltip-cost.test.js).
  assert.deepEqual({
    label: model.lead.label, state: model.lead.state, modelId: model.lead.modelId, effort: model.lead.effort,
    providerId: model.lead.providerId, source: model.lead.source, title: model.lead.title,
  }, { label: 'Kimi K2', state: 'observed', modelId: 'moonshotai/kimi-k2', effort: '', providerId: null, source: null, title: '' });
  // The DELEGATE half: the vendor rung of an OpenCode lead is `{lane:'inherit'}`, so the segment reads
  // "Same as lead" and the tooltip is the shared chipSummary, source word and all.
  assert.equal(model.delegate.label, 'Same as lead');
  assert.equal(model.delegate.effort, '');
  assert.equal(model.delegate.title, 'Lead: Kimi K2. Delegate: Same as lead (vendor default). Click to change.');
  assert.equal(model.delegate.ariaLabel, model.delegate.title);
  assert.equal(model.request, null, 'no pending request on this tab');
  // The same facts through the SHIPPED painter: the chip button's own tooltip / aria-label.
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  const chip = control.children[0];
  env.Session.syncChip('s1', chip);
  await S.settleTurns(6);
  env.Session.syncChip('s1', chip);
  // The delegate summary LEADS the tooltip; the page's own lead detail line ('Detecting model…' on a
  // freshly mounted control) stays below it, exactly as paintChipLabels composes them.
  assert.equal(chip.title.split('\n')[0], model.delegate.title, 'the delegate segment leads the chip tooltip');
  assert.equal(chip.getAttribute('aria-label'), model.delegate.title, 'and is the chip’s accessible name');
  // Only the session ON SCREEN reads (the existing isOnScreen guard): a parked OpenCode tab stays silent.
  const parked = makeOpencode.makeOpencodeDelegateEnv();
  parked.Session.configureHost({ isOnScreen: () => false });
  parked.Session.chipModel('s1');
  await S.settleTurns(6);
  assert.equal(S.readCountOf(parked, '/api/models/delegate-prefs'), 0, 'a parked chip reads no delegate prefs');
  assert.equal(S.readCountOf(parked, '/api/sessions/s1/lead-model/request'), 0, 'and no request state');
  assert.equal(parked.Session.chipModel('s1').delegate.label, '…', 'it says it is still reading rather than inventing a pick');
});

test('the presession "selected" launch model still renders beside the new delegate segment', async () => {
  const session = S.opencodeSession({ meta: {
    model_id: 'moonshotai/kimi-k2',
    model_owner: null,
    model_observation_health: { status: 'unavailable', reason: 'opencode_presession', owner: null, lastSuccessRevision: null },
  } });
  const env = makeOpencode.makeOpencodeDelegateEnv({ session });
  env.Session.chipModel('s1');
  await S.settleTurns(6);
  const model = env.Session.chipModel('s1');
  assert.equal(model.lead.state, 'selected-awaiting-turn', 'the launch model is SELECTED, not confirmed');
  assert.equal(model.lead.modelId, 'moonshotai/kimi-k2');
  assert.match(model.lead.title, /waiting for the first prompt/, 'the health note still says why it is unconfirmed');
  assert.equal(model.delegate.label, 'Same as lead', 'the delegate segment is added beside it');
  assert.match(model.delegate.title,
    /^Lead: Kimi K2 \(selected; verifying on next turn\)\. Delegate: Same as lead \(vendor default\)\. Click to change\.$/);
});

test('chipModel for a routed OpenCode lead names the route’s model, never the fixed ref', async () => {
  // The tab runs on the gateway (its stored lead_route proves it) and observes the FIXED ref ctm-lead/lead.
  const session = S.opencodeSession({ meta: {
    model_id: 'ctm-lead/lead', model_provider: 'ctm-lead', model_source: 'opencode:message', model_observed_at: 5,
    lead_route: { route_id: 'p-portkey', model: 'glm-5-3' },
  } });
  const env = makeOpencode.makeOpencodeDelegateEnv({ session });
  env.Session.configureHost({ labelFor: (value) => ({ 'glm-5-3': 'GLM 5.3' }[value] || value) });
  env.Session.chipModel('s1');
  await S.settleTurns(6);
  const model = env.Session.chipModel('s1');
  assert.equal(model.lead.label, 'GLM 5.3', 'the chip’s lead segment names the route’s model');
  assert.notEqual(model.lead.label, 'ctm-lead/lead', 'never the fixed gateway ref');
});

// The shipped painter must retain model/usage controls without advertising launch internals.
test('a disabled native-helper launch paints no passive toolbar badge and keeps the picker explanation', () => {
  const launch = { kind: 'unservable', reason: 'codex_lead_not_on_proxy', native_subagents: 'disabled' };
  const env = makeOpencode.makeChipEnv({ sessions: [S.claudeSession({ agentType: 'codex', meta: { subagent_pick: launch } })] });
  makeOpencode.installPageChipPaint(env);
  const mounted = makeOpencode.mountSessionChip(env, 's1');
  mounted.control.insertBefore = function(node) { return this.appendChild(node); };
  const previous = global.document;
  global.document = env.dom.doc;
  try {
    env.sandbox.populateModelSwitcher('s1');
    assert.equal(mounted.control.byClass('model-chip-native-off').length, 0);
    assert.equal(mounted.chip.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(mounted.control.byClass('model-usage-arrow').length, 1);
    const line = S.sessionPickerApi.subagentLine(launch, { lane: 'routed', model: 'deepseek-v4p1-flash', source: 'session' }, 'codex');
    assert.match(line.text, /native sub-agents are off for this launch/);
    assert.match(line.selection, /next \/delegate/);
  } finally {
    if (previous === undefined) delete global.document; else global.document = previous;
  }
});
// ---- followup: bounded physical reader declaration qualification
require('node:test').test('input ownership: physical product reads retain their declarations', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const { frontendReadSites } = require('../../helpers/frontend-read-sites');
  const FRAGMENT = 'memda-session-model-catalog.test';
  const READER_RELS = ["memda-session-model-catalog.test.js", "memda-session-model-catalog.test/init/01.js", "memda-session-model-catalog.test/init/02.js", "memda-session-model-catalog.test/init/03.js", "memda-session-model-catalog.test/init/04.js", "memda-session-model-catalog.test/init/05.js", "memda-session-model-catalog.test/init/06.js", "memda-session-model-catalog.test/init/07.js", "memda-session-model-catalog.test/init/08.js", "memda-session-model-catalog.test/init/09.js", "memda-session-model-catalog.test/parts/01-make-opencode.js", "memda-session-model-catalog.test/state.js"];
  const BINDING_OWNERS = {"PUBLIC_JS": "memda-session-model-catalog.test/init/01.js"};
  // INHERITED: the `@test-inputs:` tokens each reader's header already carried before this follow-up
  // added the derived reads. The index.html split (tools/split-file.js --block, ledger) appends
  // its layout directory to every header naming the split entry, so the two readers that name
  // ../public/index.html also carry `../public/js/index/**` — a split pin, not a product read.
  const INHERITED = {"memda-session-model-catalog.test.js": ["../public/index.html", "../public/js/app/models-tab.js", "../public/js/core/01-util.js", "../public/js/core/session-commands.js", "../public/js/core/session-selectors.js", "../public/js/model-picker.js", "../public/js/private-model-lifetime.js", "../public/js/private-state-scope.js", "../public/js/root-private-state-runtime.js", "../public/js/session-model-picker.js", "../public/js/terminal/runtime-03.js", "../public/js/memda-session.js", "../public/m/app.js", "../public/m/index.html", "../public/m/model-sheet.js", "../public/js/index/**"], "memda-session-model-catalog.test/init/01.js": ["../public/index.html", "../public/js/app/models-tab.js", "../public/js/core/01-util.js", "../public/js/core/session-commands.js", "../public/js/core/session-selectors.js", "../public/js/model-picker.js", "../public/js/private-model-lifetime.js", "../public/js/private-state-scope.js", "../public/js/root-private-state-runtime.js", "../public/js/session-model-picker.js", "../public/js/terminal/runtime-03.js", "../public/js/memda-session.js", "../public/m/app.js", "../public/m/index.html", "../public/m/model-sheet.js", "../public/js/index/**"], "memda-session-model-catalog.test/init/02.js": [], "memda-session-model-catalog.test/init/03.js": [], "memda-session-model-catalog.test/init/04.js": [], "memda-session-model-catalog.test/init/05.js": [], "memda-session-model-catalog.test/init/06.js": [], "memda-session-model-catalog.test/init/07.js": [], "memda-session-model-catalog.test/init/08.js": [], "memda-session-model-catalog.test/init/09.js": [], "memda-session-model-catalog.test/parts/01-make-opencode.js": [], "memda-session-model-catalog.test/state.js": []};
  // 23: this merge keeps BOTH new anchored reads — model-search.js (the shared matcher the
  // picker filters with, anchored at S.PUBLIC_JS in init/01.js) and main's
  // session-model-picker-delegate-rows.js (anchored at S.PUBLIC_JS beside session-model-picker.js).
  const EXPECTED_READ_SITES = 23;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit, parent = null) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, parent);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit, node);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  const parents = new WeakMap();
  const nodeOwners = new WeakMap();
  for (const relPath of READER_RELS) {
    const ast = acorn.parse(readSource(relPath).split('// ---- followup')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    walk(ast, (node, parent) => { parents.set(node, parent); nodeOwners.set(node, ast); });
    asts.set(relPath, ast);
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  const forwardedRequireWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      const chain = [];
      let base = target;
      while (base && base.type === 'MemberExpression') {
        chain.unshift(base.computed ? base.property.value : base.property.name);
        base = base.object;
      }
      if (base && base.type === 'Identifier' && base.name === 'S' && chain[0] === '__require') {
        assert.ok(chain.length === 1 && node.type === 'AssignmentExpression' && node.operator === '='
          && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
        'the forwarded require and its resolve method cannot be overwritten');
        forwardedRequireWrites.push({ relPath, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
      if (node.type === 'CallExpression') assert.ok(!node.arguments.some((argument) => argument.type === 'Identifier' && argument.name === 'S'),
        'the state object does not escape to an opaque mutator');
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(forwardedRequireWrites, [{ relPath: `${FRAGMENT}.js`, rhs: 'require' }],
    'only the entry captures its own lexical require');
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's unique immutable Program/suite aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.ok(name !== 'require' && name !== '__dirname', `${relPath} cannot shadow a lexical CJS anchor`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require' && target.name !== '__dirname', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && ['join', 'resolve'].includes(property)),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    const aliasScopes = new Map();
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.ok(declarations.length > 0, `${relPath} binds ${name}`);
      if (name === 'S') assert.equal(declarations.length, 1, `${relPath} has one unshadowed state import`);
      const owners = [];
      for (const binding of declarations) {
        const declaration = parents.get(binding);
        let scope = declaration && parents.get(declaration);
        const imported = binding.type === 'VariableDeclarator' && declaration
          && declaration.type === 'VariableDeclaration' && declaration.kind === 'const'
          && (moduleAlias(binding, fsAliases.has(name) ? 'node:fs' : 'node:path')
            || moduleAlias(binding, fsAliases.has(name) ? 'fs' : 'path'));
        if (binding.type !== 'VariableDeclarator') scope = binding;
        else if (declaration.kind === 'var') {
          while (scope && scope.type !== 'Program' && !/Function/.test(scope.type)) scope = parents.get(scope);
        }
        if (name === 'S') assert.ok(binding.type === 'VariableDeclarator' && declaration.kind === 'const'
          && scope.type === 'Program', `${relPath} has one immutable Program state import`);
        owners.push({ declaration, scope, imported: name === 'S' || Boolean(imported) });
      }
      aliasScopes.set(name, owners);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases, aliasScopes };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  const assertAliasUse = (name, node) => {
    const owners = nodeOwners.get(node).info.aliasScopes.get(name) || [];
    let scope = node;
    while (scope) {
      const bindings = owners.filter((owner) => owner.scope === scope);
      if (bindings.length) {
        assert.equal(bindings.length, 1, `${name} has one nearest lexical binding`);
        assert.ok(bindings[0].imported, `${name} resolves to its whole builtin import at this actual reader`);
        assert.ok(bindings[0].declaration.end <= node.start, `${name} is initialized before this read site`);
        return;
      }
      scope = parents.get(scope);
    }
    assert.fail(`${name} is not visible at this actual reader`);
  };

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (!['join', 'resolve'].includes(node.callee.property.name) || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    assertAliasUse(node.callee.object.name, node);
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property.name === 'resolve' && node.callee.object.type === 'MemberExpression'
      && !node.callee.object.computed && node.callee.object.property.name === '__require'
      && node.callee.object.object.type === 'Identifier' && node.callee.object.object.name === 'S') {
      assert.ok(node.arguments.length === 1 && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string');
      const resolved = require('node:module').createRequire(entryAbs).resolve(node.arguments[0].value);
      return { segments: [path.relative(testsDir, resolved)], dynamicArgs: [] };
    }

    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  // These executable product imports are inputs, but do not add source-read sites.
  const requireOwners = new Map([
    ['../public/js/private-state-scope.js', 'PrivateStateScope'],
    ['../public/js/root-private-state-runtime.js', 'RootPrivateStateRuntime'],
  ]);
  const perFileRequireInputs = new Map();
  const requireSites = [];
  const requireInputTarget = (node, relPath, ast) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'require'
      || node.arguments.length !== 1 || node.arguments[0].type !== 'Literal'
      || typeof node.arguments[0].value !== 'string') return null;
    const absolute = graphLib.resolveSpecifier(path.join(testsDir, relPath), node.arguments[0].value,
      repoRoot, graphLib.DEFAULT_ROOTS);
    if (!absolute) return null;
    const target = path.relative(testsDir, absolute).split(path.sep).join('/');
    if (!requireOwners.has(target)) return null;
    const assignment = parents.get(node);
    assert.ok(assignment.type === 'AssignmentExpression' && assignment.operator === '='
      && assignment.left.type === 'MemberExpression' && !assignment.left.computed
      && assignment.left.object.name === 'S' && assignment.left.property.name === requireOwners.get(target)
      && ast.body.some(statement => statement.type === 'ExpressionStatement' && statement.expression === assignment),
    `${relPath} imports ${target} into its actual Program state binding`);
    requireSites.push(target);
    return target;
  };

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  let concreteReadSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    const requireInputs = new Set();
    const sourceRead = frontendReadSites(ast, { filename: path.join(testsDir, relPath), repoRoot });
    walk(ast, (node) => {
      const requireInput = requireInputTarget(node, relPath, ast);
      if (requireInput !== null) requireInputs.add(requireInput);
      const reader = sourceRead(node);
      if (reader) {
        const entry = reader.argument;
        let join;
        if (entry.type === 'Literal' && typeof entry.value === 'string') {
          assert.ok(!path.isAbsolute(entry.value), `${relPath} uses a literal root-relative reader path`);
          const root = reader.method === 'readLogicalSource' ? repoRoot : path.join(testsDir, '..', 'public');
          join = { segments: [path.relative(testsDir, path.resolve(root, entry.value)).split(path.sep).join('/')], dynamicArgs: [] };
        } else join = anchoredFrom(entry, pathAliases);
        assert.ok(join && join.dynamicArgs.length === 0, `${relPath} reads one concrete anchored product path`);
        readSites += 1;
        concreteReadSites += 1;
        inputs.add(path.posix.join(...join.segments));
        return;
      }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      const object = node.callee.object;
      const inlineFs = object.type === 'CallExpression' && object.callee.type === 'Identifier'
        && object.callee.name === 'require' && object.arguments.length === 1
        && object.arguments[0].type === 'Literal' && ['fs', 'node:fs'].includes(object.arguments[0].value);
      if (!inlineFs && (object.type !== 'Identifier' || !fsAliases.has(object.name))) return;
      if (!inlineFs) assertAliasUse(object.name, node);
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); concreteReadSites += 1; return; }
      assert.fail('an anchored product read must use only literal path segments');
    });
    perFileDerived.set(relPath, [...inputs].sort());
    perFileRequireInputs.set(relPath, [...requireInputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.deepEqual(requireSites.sort(), [...requireOwners.keys()].sort(), 'both product imports are authenticated exactly once');
  const allInputs = [...new Set([...derived, ...[...perFileRequireInputs.values()].flat()])].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  assert.equal(concreteReadSites, 23, 'every recorded product read is a concrete literal');
  assert.equal(derived.length, 20);
  for (const input of allInputs) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const declaredOf = (relPath) => digestLib.parseDeclaredInputs(path.join(testsDir, relPath))
    .map((abs) => path.relative(testsDir, abs)).sort();
  const entryDeclared = declaredOf(`${FRAGMENT}.js`);
  const expectedEntry = [...new Set([...allInputs, ...INHERITED[`${FRAGMENT}.js`]])].sort();
  assert.deepEqual(entryDeclared, expectedEntry,
    `the logical entry must declare exactly the product files its readers read (missing: ${allInputs.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !expectedEntry.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath);
    const ownDerived = [...new Set([...(perFileDerived.get(relPath) || []), ...(perFileRequireInputs.get(relPath) || [])])].sort();
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(expectedEntry.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    assert.deepEqual(own, relPath === `${FRAGMENT}.js` ? expectedEntry
      : [...new Set([...ownDerived, ...INHERITED[relPath]])].sort(),
      `${relPath} preserves inherited pins and adds exactly its actual product reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = expectedEntry.map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic.
  for (const relPath of [...assetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// declaration ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});
