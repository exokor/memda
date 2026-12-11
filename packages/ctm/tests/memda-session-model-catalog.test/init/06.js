'use strict';
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const SESSION_ID = 's1';



test('phone: the header chip gains the same "via gateway" tag from a stored card route', () => {
  const ph = makeOpencode.makePhoneEnv();
  ph.sheet.renderControl(ph.card);
  const chip = ph.els['detail-model-control'].children[0];
  assert.deepEqual(chip.children.map((c) => c.className), ['model-chip-lead'], 'a card with no route shows no tag');
  // A stored gateway route (card.lead_route, or card.meta.lead_route) adds the tag.
  ph.card.lead_route = { route_id: 'p-ds', model: 'deepseek-v4p1-flash' };
  ph.sheet.renderControl(ph.card);
  const tag = chip.children.find((c) => c.classList.contains('model-sheet-tag'));
  assert.ok(tag, 'the tag is added');
  assert.equal(tag.textContent, 'via gateway');
  assert.ok(tag.classList.contains('gateway'), 'the phone reuses the tag tone class');
  // Removing the route removes the node again (no permanently hidden tag).
  delete ph.card.lead_route;
  ph.sheet.renderControl(ph.card);
  assert.deepEqual(chip.children.map((c) => c.className), ['model-chip-lead']);
  // meta.lead_route works too.
  ph.card.meta = { ...(ph.card.meta || {}), lead_route: { route_id: 'p-ds', model: 'x' } };
  ph.sheet.renderControl(ph.card);
  assert.ok(chip.children.some((c) => c.textContent === 'via gateway'), 'card.meta.lead_route is also read');
});

test('the phone adds no status element, badge or text of its own for a lead-model request', () => {
  // Every request-state sentence comes from the shared module; no phone file spells one.
  const sentences = ['when idle', 'confirms on next turn', 'restarting\u2026', 'Use for this session', 'Use and make default', 'Same as lead', 'not switchable on this CLI', 'Lead is now', 'Could not switch the lead'];
  const mobile = S.PHONE_APP_SOURCE + S.PHONE_SHEET_SOURCE + S.PHONE_INDEX_SOURCE;
  for (const sentence of sentences) assert.equal(mobile.includes(sentence), false, `"${sentence}" is the shared module\u2019s text, not the phone\u2019s`);
  // The header control is the desktop control's own three parts, built from the shared note.
  assert.match(S.PHONE_SHEET_SOURCE, /picker\.createRequestNote\(sessionId\)/);
  assert.match(S.PHONE_SHEET_SOURCE, /picker\.paintRequestNote\(control\.note, model\.request\)/);
  assert.equal(S.PHONE_SHEET_SOURCE.includes('model-delegate-chip'), false, 'no separate delegate button on the phone');
  assert.match(S.PHONE_SHEET_SOURCE, /picker\.buildTabs\(sessionId, agent\)/);
  // The only new page elements are the control host and the sheet's tabs / detail / error / actions regions.
  const ids = [...S.PHONE_INDEX_SOURCE.matchAll(/id="((?:detail-model-control|model-picker-[a-z-]+))"/g)].map((m) => m[1]);
  assert.deepEqual(ids.sort(), ['detail-model-control', 'model-picker-actions', 'model-picker-close', 'model-picker-count', 'model-picker-current', 'model-picker-detail', 'model-picker-error', 'model-picker-list', 'model-picker-search', 'model-picker-sheet', 'model-picker-tabs', 'model-picker-title']);
  // Wiring: the shared module is loaded before the sheet and the app; the frame, the transport and the step-up are the app\u2019s.
  const order = ['/js/session-model-picker.js', '/m/model-sheet.js', '/m/app.js'].map((src) => S.PHONE_INDEX_SOURCE.indexOf(`src="${src}?v=`));
  assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], 'session-model-picker.js, model-sheet.js, app.js in that order');
  assert.match(S.PHONE_APP_SOURCE, /msg\.type === 'lead-model-request'[\s\S]{0,120}handleRequestFrame\(msg\)/);
  // The phone's conditional model request is the SHIPPED adapter in public/m/private-api.js; the
  // app keeps only a thin NAMED wrapper (its configured `api`, the shared mutation runner and the scope
  // error) so `host.request` stays bound to real code and every other app flow is untouched.
  const request = S.extractFunctionSource(S.PHONE_APP_SOURCE, 'phoneModelRequest').text;
  assert.match(request, /CTMMobilePrivateApi\.runPhoneModelRequest\(/, 'the wrapper delegates to the real exported adapter');
  assert.match(request, /\{ api, runQueueBuilderMutation, privateScopeChangedError \}/, 'with the app\u2019s own real dependencies');
  const adapter = S.extractFunctionSource(S.PHONE_API_SOURCE, 'runPhoneModelRequest').text;
  // One-tap design (passkey step-up removed): the runner takes no step-up config, only its
  // lease-fenced `{ origin, isOperationCurrent }` options, so the write is still one authorized send.
  assert.match(adapter, /method === 'GET' \? await action\(\) : await runQueueBuilderMutation\(action, \{[\s\S]*?origin, isOperationCurrent: isCurrent/, 'every model write is lease- and operation-guarded through the shared queue action, with no step-up config');
  assert.doesNotMatch(adapter, /isStepUpRequiredError/, 'no try-then-retry: step-up is up front');
  assert.match(S.PHONE_APP_SOURCE, /request: phoneModelRequest/);
  assert.doesNotMatch(adapter, /token=/, 'the phone transport is cookie auth (api()), never a token query');
});

test('the shared servable-agent rule equals the Models tab\u2019s (the phone has no models-tab.js)', () => {
  const cases = [undefined, {}, { upstream_apis: [] }, { upstream_apis: ['anthropic-messages'] }, { upstream_apis: ['openai-responses'] }, { upstream_apis: ['openai-chat'] }, { upstream_apis: ['anthropic-messages', 'openai-responses'] }, { upstream_apis: ['gemini'] }];
  for (const provider of cases) assert.deepEqual(Array.from(S.sessionPickerApi.servableAgents(provider)), Array.from(S.servableAgentsFn(provider)), JSON.stringify(provider));
});

test('phone control shows only for live CTM sessions: the phone\u2019s own live check (isActiveCtmRuntimeSession) plus lifecycle / status', () => {
  const sessions = [];
  const sb = {
    state: { sessionsLoaded: true },
    findSession: (id) => sessions.find((c) => c.id === id) || null,
    isNativeMemdaSession: () => false,
    isMemdaOwnedSession: () => false,
    cardCapabilities: (c) => c.capabilities || {},
    window: { SessionSearchUtils: { getRecentSessionAgentTypes: (c) => [c.agent] } },
    SessionSearchUtils: { getRecentSessionAgentTypes: (c) => [c.agent] },
  };
  vm.createContext(sb);
  vm.runInContext(['isActiveCtmRuntimeSession', 'isDeferredRestoreSession', 'phoneSessionIsLive', 'phoneModelAgent', 'phoneLeadAgent']
    .map((name) => S.extractFunctionSource(S.PHONE_APP_SOURCE, name).text).join('\n'), sb);
  const live = (extra = {}) => { const card = { id: 'c' + sessions.length, agent: 'claude', status: 'running', ...extra }; sessions.push(card); return card; };
  assert.equal(sb.phoneLeadAgent(live()), 'claude', 'a card in the live snapshot');
  assert.equal(sb.phoneLeadAgent(live({ agent: 'codex', lifecycleState: 'running' })), 'codex');
  assert.equal(sb.phoneLeadAgent({ id: 'x', agent: 'claude', status: 'running' }), '', 'not in the snapshot (search result / stale object)');
  assert.equal(sb.phoneLeadAgent(live({ _fromSearchResult: true })), '', 'a search result');
  assert.equal(sb.phoneLeadAgent(live({ _fromCachedSnapshot: true })), '', 'a cached snapshot card');
  assert.equal(sb.phoneLeadAgent(live({ lifecycleState: 'exited' })), '');
  assert.equal(sb.phoneLeadAgent(live({ lifecycle_state: 'parked' })), '');
  assert.equal(sb.phoneLeadAgent(live({ restoreDeferred: true })), '', 'a deferred restore has no live process');
  assert.equal(sb.phoneLeadAgent(live({ status: 'exited' })), '');
  assert.equal(sb.phoneModelAgent(live({ status: 'exited' })), 'claude', 'host agent identity is independent of live-control visibility');
  assert.equal(sb.phoneLeadAgent(live({ capabilities: { terminalInput: false } })), '');
  sb.state.sessionsLoaded = false;
  assert.equal(sb.phoneLeadAgent(sessions[0]), '', 'before the first snapshot nothing is known live');
});

test('phone control stays for a parked session while the picker holds an in-flight lead request, and hides it again once none is left', () => {
  const sessions = [];
  const inflight = new Set();
  const picker = { hasActiveRequest: (id) => inflight.has(id) };
  const sb = {
    state: { sessionsLoaded: true },
    findSession: (id) => sessions.find((c) => c.id === id) || null,
    isNativeMemdaSession: () => false,
    isMemdaOwnedSession: () => false,
    cardCapabilities: (c) => c.capabilities || {},
    window: { SessionSearchUtils: { getRecentSessionAgentTypes: (c) => [c.agent] }, CtmSessionModelPicker: picker },
    SessionSearchUtils: { getRecentSessionAgentTypes: (c) => [c.agent] },
  };
  vm.createContext(sb);
  vm.runInContext(['isActiveCtmRuntimeSession', 'isDeferredRestoreSession', 'phoneSessionIsLive', 'phoneModelAgent', 'phoneLeadAgent']
    .map((name) => S.extractFunctionSource(S.PHONE_APP_SOURCE, name).text).join('\n'), sb);
  const add = (extra) => { const card = { id: 'p' + sessions.length, agent: 'claude', status: 'running', ...extra }; sessions.push(card); return card; };
  const parked = add({ lifecycle_state: 'parked' });
  assert.equal(sb.phoneLeadAgent(parked), '', 'a parked session with no in-flight request has no control');
  inflight.add(parked.id); // the module's own request state: queued / relaunching / awaiting_turn
  assert.equal(sb.phoneLeadAgent(parked), 'claude', 'the relaunch parks the session; the control and its note stay');
  assert.equal(sb.phoneLeadAgent(add({ lifecycleState: 'exited', status: 'exited' })), '', 'a session with no request stays hidden');
  const other = add({ agent: 'codex', restoreDeferred: true });
  inflight.add(other.id);
  assert.equal(sb.phoneLeadAgent(other), 'codex');
  assert.equal(sb.phoneLeadAgent(add({ capabilities: { terminalInput: false }, lifecycle_state: 'parked' })), '');
  inflight.delete(parked.id);
  assert.equal(sb.phoneLeadAgent(parked), '', 'once the request settles the parked session hides the control again');
  // Not a Claude/Codex session, or no picker module: unchanged.
  sb.window.CtmSessionModelPicker = null;
  inflight.add(parked.id);
  assert.equal(sb.phoneLeadAgent(parked), '');
});

// ---------- One chip, role first, effort row ----------
S.ALL5 = ['low', 'medium', 'high', 'xhigh', 'max'];
S.CLAUDE_EFFORT_OPTIONS = {
  ...S.CLAUDE_OPTIONS,
  stored_effort: 'high',
  rows: [
    { value: 'opus', label: 'Opus', kind: 'alias', efforts: { values: S.ALL5, model_default: null } },
    { value: 'sonnet', label: 'Sonnet', kind: 'alias', efforts: { values: S.ALL5, model_default: null } },
    { value: 'haiku', label: 'Haiku', kind: 'alias', efforts: { values: [], model_default: null } },
    { value: 'claude-opus-5', label: 'Opus 5', kind: 'model', sublabel: 'claude-opus-5', efforts: { values: ['low', 'medium', 'high'], model_default: null } },
  ],
};
S.CODEX_EFFORT_OPTIONS = {
  ...S.CODEX_OPTIONS,
  stored_effort: null,
  rows: [
    { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', kind: 'model', is_default: true, efforts: { values: ['low', 'medium', 'high'], model_default: 'medium' } },
    { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', kind: 'model', efforts: { values: ['medium', 'high', 'xhigh'], model_default: 'high' } },
  ],
};
S.applyBtn = (pop, id = 'session') => pop.all().find((n) => n.getAttribute('data-action-id') === id);

test('chip: the label is the lead model only; the one tooltip names both efforts and the delegate', async () => {
  const env = makeOpencode.effortEnv({ prefs: { effective: { lane: 'native', model: 'sonnet', effort: 'medium', source: 'vendor' }, ladder: [] } });
  env.Session.syncChip('s1', env.control.children[0]);
  await S.settle(); await S.settle();
  env.Session.syncChip('s1', env.control.children[0]);
  assert.match(S.delegateTipOf(env.control), /Delegate: Sonnet, medium effort/);
  assert.equal(S.leadSpanOf(env.control).textContent.includes('medium'), false, 'no effort word in the chip label');
  // Lead effort is read from session meta only and shown in the tooltip; absent when unknown.
  env.sandbox.state.sessions.get('s1').meta.model_effort = 'high';
  env.Session.syncChip('s1', env.control.children[0]);
  assert.equal(env.control.children[0].getAttribute('aria-label'), 'Lead: Opus 5, high effort. Delegate: Sonnet, medium effort (vendor default). Click to change.');
  env.sandbox.state.sessions.get('s1').meta.model_effort = '';
  env.Session.syncChip('s1', env.control.children[0]);
  assert.equal(env.control.children[0].getAttribute('aria-label'), 'Lead: Opus 5. Delegate: Sonnet, medium effort (vendor default). Click to change.');
  // The lead label painter writes into .model-chip-lead and never wipes sibling nodes.
  const painter = S.extractFunctionSource(S.INDEX_HTML_SOURCE, 'populateModelSwitcher').text;
  assert.match(painter, /_chipLeadHost\(chip\)/);
  assert.equal(/chip\.textContent\s*=/.test(painter), false, 'populateModelSwitcher no longer sets textContent on the whole chip');
});

test('request note and toasts: effort-bearing and effort-only requests, effort_mismatch uses the server detail', () => {
  const sp = S.sessionPickerApi;
  const req = (state, extra = {}) => ({ id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: 'claude-sonnet-5', scope: 'session', state, ...extra });
  const label = (id) => ({ 'claude-sonnet-5': 'Sonnet' })[id] || id;
  assert.equal(sp.requestDecoration(req('relaunching', { effort: 'high' }), label).text, '→ Sonnet · high · restarting…');
  assert.equal(sp.requestDecoration(req('relaunching', { effort: 'high', effort_only: true }), label).text, '→ high effort · restarting…');
  assert.equal(sp.requestDecoration(req('queued', { effort: 'low' }), label).text, 'next: Sonnet · low (when idle)');
  assert.equal(sp.requestDecoration(req('relaunching'), label).text, '→ Sonnet · restarting…', 'no effort set: unchanged copy');
  const mismatch = sp.requestToast(req('failed', { effort: 'high', reason: 'effort_mismatch', detail: 'Claude ran the first turn at medium effort, not high.' }), label);
  assert.deepEqual(mismatch, { type: 'error', message: 'Claude ran the first turn at medium effort, not high.' });
  assert.equal(sp.requestToast(req('applied', { effort: 'high', reason: 'effort_not_saved', detail: 'The effort was not saved.' }), label).type, 'warning');
});

test('Lead effort row: Default + exactly the server levels, stored effort selected, effort-only change enables Apply and POSTs without model_id', async () => {
  const env = makeOpencode.effortEnv();
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  const pop = S.popoverOf(env);
  assert.deepEqual(S.effortButtons(pop).map((b) => b.dataset.effort), ['', ...S.ALL5].filter((v) => v !== undefined), 'Default + the opus alias row levels');
  assert.deepEqual(S.effortButtons(pop).map((b) => b.textContent), ['Default', 'Low', 'Medium', 'High', 'Extra high', 'Maximum']);
  assert.deepEqual(S.selectedEffort(pop), ['high'], 'the stored lead effort is the initial draft on the current model');
  assert.match(pop.byClass('memda-model-config')[0].textContent, /Default: Claude Code’s own setting for this model\./);
  assert.equal(S.applyBtn(pop).disabled, true, 'current model at its current effort: nothing to apply');
  S.clickNode(S.effortButtons(pop).find((b) => b.dataset.effort === 'xhigh'));
  assert.deepEqual(S.selectedEffort(pop), ['xhigh']);
  assert.equal(S.applyBtn(pop).disabled, false, 'an effort-only change enables Apply');
  S.clickNode(S.applyBtn(pop));
  await S.settle();
  assert.equal(env.posts.length, 1);
  assert.equal('model_id' in env.posts[0], false, 'effort-only: no model_id');
  assert.deepEqual({ effort: env.posts[0].effort, scope: env.posts[0].scope }, { effort: 'xhigh', scope: 'session' });
  // Back to Default clears: effort '' (model default) is a real change from the stored 'high'.
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  const pop2 = S.popoverOf(env);
  S.clickNode(S.effortButtons(pop2).find((b) => b.dataset.effort === ''));
  S.clickNode(S.applyBtn(pop2));
  await S.settle();
  assert.equal(env.posts[1].effort, '');
  assert.equal('model_id' in env.posts[1], false);
});

test('Lead effort row: changing the highlighted row re-validates the draft; a model switch carries a supported draft', async () => {
  const env = makeOpencode.effortEnv();
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  S.clickNode(S.effortButtons(pop).find((b) => b.dataset.effort === 'xhigh'));
  makeOpencode.key(env.dom, search, 'ArrowDown'); // sonnet: all five levels -> xhigh carried
  assert.deepEqual(S.selectedEffort(pop), ['xhigh']);
  makeOpencode.key(env.dom, search, 'ArrowDown'); // haiku: no adjustable effort
  assert.equal(S.effortButtons(pop).length, 0);
  assert.match(pop.byClass('memda-model-effort-fixed')[0].textContent, /Uses the model’s default/);
  makeOpencode.key(env.dom, search, 'ArrowDown'); // Opus 5 (also the current model): low..high; the stored effort, not the reset draft
  assert.deepEqual(S.effortButtons(pop).map((b) => b.dataset.effort), ['', 'low', 'medium', 'high']);
  assert.deepEqual(S.selectedEffort(pop), ['high']);
  S.clickNode(S.effortButtons(pop).find((b) => b.dataset.effort === 'high'));
  makeOpencode.key(env.dom, search, 'ArrowUp'); makeOpencode.key(env.dom, search, 'ArrowUp'); makeOpencode.key(env.dom, search, 'ArrowUp'); // back to opus alias (the current model)
  assert.deepEqual(S.selectedEffort(pop), ['high'], 'the current model shows its stored effort');
  makeOpencode.key(env.dom, search, 'ArrowDown'); // sonnet
  assert.deepEqual(S.selectedEffort(pop), ['high'], 'carried (sonnet supports it)');
  S.clickNode(S.applyBtn(pop));
  await S.settle();
  assert.deepEqual({ model_id: env.posts[0].model_id, effort: env.posts[0].effort }, { model_id: 'sonnet', effort: 'high' });
});

test('Lead effort row, Codex: model default marked, Codex note, per-model levels', async () => {
  const env = makeOpencode.effortEnv({ options: S.CODEX_EFFORT_OPTIONS, session: { id: 'c1', agentType: 'codex', meta: { model_id: 'gpt-5.6-terra', model_effort: 'medium' } } });
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  const pop = S.popoverOf(env);
  assert.deepEqual(S.effortButtons(pop).map((b) => b.textContent), ['Default', 'Low', 'Medium · model default', 'High']);
  assert.deepEqual(S.selectedEffort(pop), [''], 'no stored effort: Default');
  assert.match(pop.byClass('memda-model-config')[0].textContent, /Default: your Codex config, else the model’s default \(medium\)\./);
  makeOpencode.key(env.dom, S.searchOf(pop), 'ArrowDown'); // sol
  assert.deepEqual(S.effortButtons(pop).map((b) => b.dataset.effort), ['', 'medium', 'high', 'xhigh']);
  assert.match(pop.byClass('memda-model-config')[0].textContent, /\(high\)\./);
});

test('Delegate effort row: effective effort selected, PUT carries effort for both writes, lanes offer the right levels', async () => {
  const prefs = { effective: { lane: 'native', model: 'sonnet', effort: 'low', source: 'session' }, ladder: [{ rung: 'session', value: { lane: 'native', model: 'sonnet', effort: 'low' } }, { rung: 'default', value: null }, { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } }] };
  const env = makeOpencode.effortEnv({ prefs });
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle(); await S.settle();
  const pop = S.popoverOf(env);
  assert.equal(S.roleTab(pop, 'Delegate').byClass('ctm-model-picker-role-value')[0].textContent, 'Sonnet · low (session pick)');
  assert.deepEqual(S.selectedEffort(pop), ['low'], 'the effective pick shows its effort');
  assert.deepEqual(S.effortButtons(pop).map((b) => b.dataset.effort), ['', ...S.ALL5], 'Claude native: all five');
  // A Claude native pick is model-only at launch, so its effort is scoped to
  // explicit /delegate calls in one short line — no role-file/FORCE internals, no global claim.
  assert.match(pop.byClass('memda-model-config')[0].textContent, /Applies to explicit \/delegate native calls\./);
  assert.equal(pop.byClass('memda-model-config')[0].textContent.includes('role file'), false, 'no implementation internals in the dialog');
  S.clickNode(S.effortButtons(pop).find((b) => b.dataset.effort === 'max'));
  S.clickNode(S.applyBtn(pop));
  await S.settle(); await S.settle();
  assert.deepEqual(env.puts.map((p) => [p.scope_key, p.effort]), [['session:s1', 'max']]);
  // Routed row: low..xhigh only; "Same as lead": fixed line; effort re-validated on the row change.
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle(); await S.settle();
  const pop2 = S.popoverOf(env);
  const search = S.searchOf(pop2);
  search.value = 'glm';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  makeOpencode.key(env.dom, search, 'ArrowDown');
  assert.deepEqual(S.effortButtons(pop2).map((b) => b.dataset.effort), ['', 'low', 'medium', 'high', 'xhigh'], 'routed worker: no max');
  S.clickNode(S.effortButtons(pop2).find((b) => b.dataset.effort === 'xhigh'));
  makeOpencode.key(env.dom, search, 'Enter', { ctrlKey: true });
  await S.settle(); await S.settle();
  assert.deepEqual(env.puts.slice(1).map((p) => [p.scope_key, p.effort]), [['session:s1', 'xhigh'], ['default:claude', 'xhigh']]);
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle(); await S.settle();
  const pop3 = S.popoverOf(env);
  const inherit = pop3.byRole('option').find((o) => o.textContent.startsWith('Same as lead'));
  S.clickNode(inherit);
  assert.equal(S.effortButtons(pop3).length, 0);
  assert.equal(pop3.byClass('memda-model-effort-fixed')[0].textContent, 'Same as lead');
});

test('Delegate effort row: a routed worker under a Codex lead has no effort', async () => {
  const env = makeOpencode.effortEnv({ options: S.CODEX_EFFORT_OPTIONS, session: { id: 'c1', agentType: 'codex', meta: { model_id: 'gpt-5.6-terra' } }, prefs: { ...S.VENDOR_PREFS, effective: { ...S.VENDOR_PREFS.effective, model: 'gpt-5.6-terra' } } });
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle(); await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  search.value = 'terra';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  const routed = pop.byRole('option').find((o) => o.byClass('memda-model-tag').some((t) => t.textContent.includes('p-oai')));
  assert.ok(routed, 'a routed Codex worker row exists');
  S.clickNode(routed);
  assert.equal(S.effortButtons(pop).length, 0);
  assert.match(pop.byClass('memda-model-effort-fixed')[0].textContent, /Uses the model’s default/);
  const native = pop.byRole('option').find((o) => o.byClass('memda-model-row-main')[0].textContent === 'GPT-5.6 Terra' && o.byClass('memda-model-tag').some((t) => t.textContent === 'Native'));
  assert.ok(native, 'the native Codex row exists');
  S.clickNode(native);
  assert.deepEqual(S.effortButtons(pop).map((b) => b.dataset.effort), ['', 'low', 'medium', 'high'], 'a Codex native row offers the model/list levels');
});

test('role switch is generic: a single-tab picker (Memda) draws no heading and no tablist; tabsHeading only applies with two tabs', async () => {
  const env = makeOpencode.makeEnv();
  makeOpencode.openSample(env, { opts: { tabsHeading: 'Which model do you want to set?' } });
  await S.settle();
  const pop = S.popoverOf(env);
  assert.equal(pop.byRole('tablist').length, 0);
  assert.equal(pop.byClass('ctm-model-picker-tabs-heading').length, 0);
  assert.equal(pop.byRole('tab').length, 0);
  // Without tabsHeading two tabs keep the plain tab strip (no role options).
  const env2 = makeOpencode.makeEnv();
  const anchor = env2.dom.doc.createElement('button');
  env2.dom.doc.body.appendChild(anchor);
  const mk = (id) => ({ id, label: id, loadRows: () => Promise.resolve(makeOpencode.sampleRows()), detail: () => env2.dom.doc.createElement('div'), actions: [{ id: 'session', label: 'Apply', primary: true }], onApply: () => Promise.resolve({ ok: true }) });
  env2.Picker.open({ anchor, title: 't', tabs: [mk('a'), mk('b')], initialTab: 'a' });
  await S.settle();
  const pop2 = S.popoverOf(env2);
  assert.equal(pop2.byClass('ctm-model-picker-tabs-heading').length, 0);
  assert.equal(pop2.byRole('tab')[0].textContent, 'a');
});

test('phone: the sheet opens with the role question, the same effort row, and a Lead effort-only change POSTs without model_id', async () => {
  const posts = [];
  const ph = makeOpencode.makePhoneEnv({ posts, responders: { ...S.PHONE_RESPONDERS(posts), 'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_EFFORT_OPTIONS }) } });
  ph.card.model_effort = 'high';
  ph.sheet.renderControl(ph.card);
  assert.equal(ph.els['detail-model-control'].children[0].byClass('model-chip-lead')[0].textContent, 'Opus 5');
  ph.state.open = true;
  ph.sheet.open('s1', 'lead');
  await S.settle(); await S.settle();
  assert.equal(ph.els['model-picker-sheet'].children[0].byClass('model-sheet-roles-heading')[0].textContent, 'Which model do you want to set?');
  const detail = ph.els['model-picker-detail'];
  const buttons = () => detail.byClass('memda-model-effort-choice');
  assert.deepEqual(buttons().map((b) => b.dataset.effort), ['', ...S.ALL5]);
  const primary = () => ph.els['model-picker-actions'].children.find((b) => b.dataset.actionId === 'session');
  assert.equal(primary().disabled, true);
  S.clickNode(buttons().find((b) => b.dataset.effort === 'low'));
  assert.equal(primary().disabled, false, 'the sheet redraws and enables Apply on an effort-only change');
  S.clickNode(primary());
  await S.settle();
  assert.equal('model_id' in posts[0], false);
  assert.equal(posts[0].effort, 'low');
});

// ===================================================================
// The client half of
// canonical owner / observation health / switch evidence, exercised through the REAL page chip
// painter, the REAL picker detail pane and the REAL phone sheet. The envelope contract and the
// display-string vocabulary are documented in tests/token-chip-tooltip-cost.test.js.
// ===================================================================
S.CODEX_OWNER = Object.freeze({ ctmSessionId: 's1', agentType: 'codex', providerSessionId: 'fixture-current', processGeneration: 9 });
S.codexOwner = (over) => Object.assign({}, S.CODEX_OWNER, over || {});
S.ownerHealth = (status, reason, owner, lastSuccessRevision) => ({
  status, reason, owner: owner === undefined ? null : owner, lastSuccessRevision: lastSuccessRevision === undefined ? null : lastSuccessRevision,
});
S.modelFact = (value, observedAtMs, extra) => Object.assign({
  value, selectionKind: 'concrete', source: 'codex:thread-settings', observedAtMs, providerId: 'deepseek', effort: 'high',
}, extra || {});
// The durable ledger owns its OWN four-field tuple at the top level of model_state.
S.modelStateLedger = (owner, facts) => Object.assign({
  ctmSessionId: owner.ctmSessionId, agentType: owner.agentType, providerSessionId: owner.providerSessionId,
  processGeneration: owner.processGeneration, revision: 5,
}, facts || {});

test('the desktop chip paints a typed current owner with a foreign ledger as unavailable, with historical detail and no mutation', async () => {
  const owner = S.codexOwner();
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession({
      agentType: 'codex',
      model_owner: owner,
      model_observation_health: S.ownerHealth('current', null, owner, 5),
      model_switch_event: null,
      meta: {
        model_id: 'deepseek-v3',
        model_provider: 'deepseek',
        model_source: 'codex:thread-settings',
        model_state: S.modelStateLedger(S.codexOwner({ providerSessionId: 'fixture-old' }), {
          selection: S.modelFact('deepseek-v3', 1000),
          resolved: S.modelFact('deepseek-v3', 1000),
          lastCompletedTurn: S.modelFact('deepseek-v3', 2000),
        }),
      },
    })],
    responders: {
      'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
    },
  });
  makeOpencode.installPageChipPaint(env);
  const mounted = makeOpencode.mountSessionChip(env, 's1');
  env.Session.syncChip('s1', mounted.chip);
  await S.settle();
  await S.settle();
  assert.equal(mounted.lead.textContent, 'Model unavailable', 'the stale raw DeepSeek id never becomes the headline');
  const tip = S.delegateTipOf(mounted.control);
  assert.match(tip, /Historical: deepseek-v3/, 'the rejected ledger is retained as QUALIFIED historical detail');
  assert.match(tip, /Historical source: codex:thread-settings/, 'the historical source stays available, explicitly qualified');
  assert.doesNotMatch(tip, /Source: codex:thread-settings/, 'nothing attributes that source to the CURRENT model');
  // The structured projection keeps the same meaning: unknown headline, historical model preserved,
  // no current source/provider, and no rejected model handed to token pricing.
  const structured = S.codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3', null, env.sandbox.state.sessions.get('s1').meta.model_state,
    env.sandbox.state.sessions.get('s1'));
  assert.equal(structured.modelId, null);
  assert.equal(structured.authorityKnown, false);
  assert.equal(structured.source, null);
  assert.equal(structured.providerId, null);
  assert.equal(structured.historical.modelId, 'deepseek-v3');
  assert.equal(structured.historical.source, 'codex:thread-settings');
  assert.equal(structured.switchEvent, null);
  assert.deepEqual([...new Set(env.fetchLog.map((f) => f.method))], ['GET'], 'painting a chip mutates nothing');
});

test('the real Lead tab shows the typed unknown in its detail and never badges the stale row Current', async () => {
  const owner = S.codexOwner({ agentType: 'claude' });
  const env = makeOpencode.effortEnv({
    session: S.claudeSession({
      model_owner: owner,
      model_observation_health: S.ownerHealth('current', null, owner, 5),
      model_switch_event: null,
      meta: {
        model_id: 'claude-opus-5',
        model_effort: 'high',
        model_state: S.modelStateLedger(S.codexOwner({ agentType: 'claude', providerSessionId: 'fixture-old' }), {
          selection: S.modelFact('claude-opus-5', 1000, { providerId: null }),
          resolved: S.modelFact('claude-opus-5', 1000, { providerId: null }),
          lastCompletedTurn: S.modelFact('claude-opus-5', 2000, { providerId: null }),
        }),
      },
    }),
  });
  env.dom.dispatch(env.control.children[0], 'click');
  await S.settle();
  const pop = S.popoverOf(env);
  const detail = pop.byClass('memda-model-config')[0].textContent;
  assert.match(detail, /Model unavailable/, 'the detail pane names the authoritative unknown');
  assert.doesNotMatch(detail, /Current: \(detecting…\)/, 'no placeholder survives the typed authority');
  const options = pop.byRole('option');
  assert.equal(options.filter((o) => o.getAttribute('aria-current') === 'true').length, 0, 'no rejected row is the current one');
  assert.equal(options.filter((o) => o.byClass('memda-model-tag').some((t) => t.textContent === 'Current')).length, 0,
    'no rejected row is badged Current');
  assert.deepEqual(env.posts, [], 'viewing the Lead tab sends no model mutation');
});

test('the phone header, sheet and card agree for unknown/foreign/current/partial/restored owners', async () => {
  const owner = S.codexOwner({ agentType: 'claude' });
  const ph = makeOpencode.makePhoneEnv();
  const chip = () => ph.els['detail-model-control'].children[0];
  const leadText = () => chip().byClass('model-chip-lead')[0].textContent;
  const ledgerFor = (ledgerOwner) => S.modelStateLedger(ledgerOwner, {
    selection: S.modelFact('claude-opus-5', 1000, { providerId: null }),
    resolved: S.modelFact('claude-opus-5', 1000, { providerId: null }),
    // A completed root turn on the SAME model: this owner's model is genuinely current, so the
    // header may label it plainly (a pending selection would read ' · verifying').
    lastCompletedTurn: S.modelFact('claude-opus-5', 2000, { providerId: null }),
  });

  // (a) explicit authoritative unknown: the raw card model must not become the phone's label.
  Object.assign(ph.card, {
    model_id: 'deepseek-v3',
    model_owner: null,
    model_observation_health: S.ownerHealth('unavailable', 'owner_unavailable', null, null),
    model_switch_event: null,
  });
  ph.sheet.renderControl(ph.card);
  assert.equal(leadText(), 'Model unavailable', 'the sheet’s raw leadLabel(card) fallback cannot override an explicit unknown');
  assert.doesNotMatch(chip().title, /deepseek/i);

  // (b) a foreign ledger owner with a typed current owner: historical only.
  ph.card.model_owner = owner;
  ph.card.model_observation_health = S.ownerHealth('current', null, owner, 5);
  ph.card.meta = { model_state: ledgerFor(S.codexOwner({ agentType: 'claude', providerSessionId: 'fixture-old' })) };
  ph.sheet.renderControl(ph.card);
  assert.equal(leadText(), 'Model unavailable');

  // (c) matching owner + current health, then a health-only partial update, then a restore.
  ph.card.meta = { model_state: ledgerFor(owner) };
  ph.sheet.renderControl(ph.card);
  assert.equal(leadText(), 'Opus 5');
  ph.card.model_observation_health = S.ownerHealth('partial', 'scan_partial', owner, 5);
  ph.sheet.renderControl(ph.card);
  assert.equal(leadText(), 'Opus 5 · last observed', 'a partial health keeps a clearly labelled last-known selection');
  assert.match(chip().title, /Health: partial/);
  ph.card.model_observation_health = S.ownerHealth('restored', 'restored', owner, 5);
  ph.sheet.renderControl(ph.card);
  assert.equal(leadText(), 'Opus 5 · last observed');

  // (d) the sheet's own detail agrees with the header for the authoritative unknown.
  ph.card.model_owner = null;
  ph.card.model_observation_health = S.ownerHealth('unavailable', 'owner_unavailable', null, null);
  ph.sheet.renderControl(ph.card);
  ph.state.open = true;
  ph.sheet.open('s1', 'lead');
  await S.settle();
  await S.settle();
  const detail = ph.els['model-picker-detail'].textContent;
  assert.match(detail, /Model unavailable/, 'the phone detail agrees with the header');
  assert.doesNotMatch(detail, /deepseek/i, 'the rejected historical model is not the phone’s current detail');
  assert.deepEqual(ph.posts, [], 'phone viewing sends no model mutation');
});

// ===================================================================
// The settled client-cache/owner decisions: the
// picker's TWO per-owner reads are generation-scoped — the small native options GET and the routed
// catalog walk — and the private lifetime keys the owner on the settled shared presenter's own
// four-tuple, never on `model_state`, a generic terminal generation, or a bare agent name.
//
// These are CLIENT tests: they drive the REAL buildTabs/loadRows/Refresh/invalidateCatalog path, the
// REAL CtmModelPicker popover and the REAL private-model-lifetime module. Every hold is an explicit
// deferred promise (never a sleep or an elapsed budget) and every assertion is a transport request
// count or a returned/visible row, never a private cache field.
// ===================================================================


S.OWNER_TUPLE = Object.freeze({
  ctmSessionId: SESSION_ID, agentType: 'claude', providerSessionId: 'thread-a', processGeneration: 0,
});
S.ownerTuple = (over) => Object.assign({}, S.OWNER_TUPLE, over || {});
S.observationHealthOf = (owner, status = 'current', reason = null) => ({ status, reason, owner, lastSuccessRevision: 1 });
S.plainSession = (over = {}) => Object.assign({ id: SESSION_ID, agentType: 'claude', meta: { model_id: 'claude-opus-5' } }, over || {});
// A session row whose typed authority NAMES an owner (the settled envelope), or explicitly names none.
S.knownOwnerSession = (owner, over) => S.plainSession(Object.assign({
  model_owner: owner, model_observation_health: S.observationHealthOf(owner),
}, over || {}));
S.unknownOwnerSession = (over) => S.plainSession(Object.assign({
  model_owner: null,
  model_observation_health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null },
}, over || {}));

// A second catalog with a different maker, so "which generation's rows are shown" is a visible fact.
S.SECOND_CATALOG = {
  providers: [{ id: 'p-an', routable: true, upstream_apis: ['anthropic-messages'] }],
  items: [{
    catalog_id: 'zai|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', provider_name: 'Z.ai',
    identity_id: 'zai/glm-5.3', routes: [{ provider_id: 'p-an', model_id: 'glm-5-3', connection_kind: 'direct' }],
  }],
};
// The same options answer with a DIFFERENT configured CLI default AND a different effort control for
// the session's current model, so a re-read that really happened is visible both as the row the server
// calls the CLI default and in the real row detail's effort choices (values the first answer has none of).
S.CHANGED_DEFAULT_OPTIONS = {
  ...S.CLAUDE_OPTIONS,
  cli_default: { value: 'sonnet', source: 'claude-settings' },
  rows: S.CLAUDE_OPTIONS.rows.map((row) => (row.value === 'claude-opus-5'
    ? { ...row, efforts: { values: ['low', 'xhigh'], model_default: 'xhigh' } }
    : row)),
};

S.settleTurns = async (n = 3) => { for (let i = 0; i < n; i += 1) await S.settle(); };
S.leadTabOf = (env) => env.Session.buildTabs(SESSION_ID, 'claude').tabs.find((t) => t.id === 'lead');
// The CLI-default row's value, read defensively: a wrong generation shows up as a wrong value rather
// than as a TypeError on an empty/failed build.
S.defaultRowValue = (built) => {
  const group = built && Array.isArray(built.groups) ? built.groups[0] : null;
  const row = group && Array.isArray(group.rows) ? group.rows[0] : null;
  return row && row.data ? row.data.value : null;
};
S.popoverRowLabels = (pop) => pop.byRole('option').map((o) => o.byClass('memda-model-row-main')[0].textContent);
S.popoverGroupLabels = (pop) => pop.byRole('group').map((g) => pop.all().find((n) => n.id === g.getAttribute('aria-labelledby')).textContent);
S.popoverRefreshOf = (pop) => pop.byClass('memda-model-footer-actions')[0].children.find((b) => b.textContent === 'Refresh');
// Anything the picker module builds inside its VM sandbox is a VM-realm array, and `assert.deepEqual`
// (strict) compares prototypes: a VM `[]` never equals a test-realm `[]` even when the values are
// identical. Copy VM values into the test realm before any deep comparison — never coerce production to
// fit a test. `Array.isArray` is realm-independent, so the length form works on either realm.
S.rootArray = (value) => Array.from(value || []);
// The real detail pane's effort choices, by the value each button carries ('' is the Default choice).
S.effortValuesOf = (pop) => S.rootArray(pop ? pop.byClass('memda-model-effort-choice') : []).map((b) => b.dataset.effort);
S.routedGroupIds = (built) => S.rootArray(built && Array.isArray(built.groups) ? built.groups : [])
  .map((g) => g.id).filter((id) => id.startsWith('routed:'));
S.rowsOf = (built) => S.rootArray(built && Array.isArray(built.groups) ? built.groups : [])
  .flatMap((g) => S.rootArray(g.rows));
S.nativeRowsOf = (built) => S.rootArray(built && Array.isArray(built.groups) ? built.groups : [])
  .filter((g) => !String(g.id).startsWith('routed:')).flatMap((g) => S.rootArray(g.rows));
S.routedRowsOf = (built) => S.rootArray(built && Array.isArray(built.groups) ? built.groups : [])
  .filter((g) => String(g.id).startsWith('routed:')).flatMap((g) => S.rootArray(g.rows));
// The settled stale qualifier: the generic badge, on the retained rows of the read that is stale.
S.CACHED_BADGE = Object.freeze({ text: 'Cached', tone: 'muted', title: 'Refresh to verify these model options' });
S.hasCachedBadge = (row) => S.rootArray(row && row.badges)
  .some((b) => b && b.text === S.CACHED_BADGE.text && b.tone === S.CACHED_BADGE.tone && b.title === S.CACHED_BADGE.title);
S.popoverOptionNode = (pop, label) => pop.byRole('option').find((o) => o.byClass('memda-model-row-main')[0].textContent === label);
// The tag texts inside ONE real option row, by that row's visible label.
S.optionTagTexts = (pop, label) => {
  const option = S.popoverOptionNode(pop, label);
  return option ? S.rootArray(option.byClass('memda-model-tag')).map((tag) => tag.textContent) : [];
};
S.selectedOptionLabel = (pop) => {
  const option = pop.byRole('option').find((o) => o.getAttribute('aria-selected') === 'true');
  return option ? option.byClass('memda-model-row-main')[0].textContent : null;
};
S.detailTitleOf = (pop) => pop.byClass('memda-model-config-title')[0].textContent;
S.popoverTagTexts = (pop) => S.rootArray(pop.byClass('memda-model-tag')).map((tag) => tag.textContent);
// The tag texts of the row carrying a given badge text (e.g. the Current row), so a test can prove the
// stale qualifier never lands on an independent current/pref observation.
S.tagTextsOfRowWithTag = (pop, tagText) => {
  const option = pop.byRole('option').find((o) => S.rootArray(o.byClass('memda-model-tag')).some((t) => t.textContent === tagText));
  return option ? S.rootArray(option.byClass('memda-model-tag')).map((t) => t.textContent) : null;
};
S.openSessionPicker = async (env, control) => { S.clickNode(control.children[0]); await S.settleTurns(); return S.popoverOf(env); };
S.writesIn = (env) => env.fetchLog.filter((f) => f.method !== 'GET').map((f) => f.method + ' ' + f.path);

test('invalidateCatalog drops a pending native options read, and the next view reads its own snapshot', async () => {
  const heldA = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => heldA.promise, S.CHANGED_DEFAULT_OPTIONS],
  });
  const firstLoad = S.leadTabOf(env).loadRows();
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 1, 'the first view read the native options once');

  // Facade coverage, labelled honestly: the exported invalidateCatalog is the explicit invalidation
  // stimulus here, not a live model-registry/provider WebSocket event.
  assert.equal(typeof env.Session.invalidateCatalog, 'function');
  env.Session.invalidateCatalog();
  const secondLead = S.leadTabOf(env);
  // An explicit consumed signal: the claim below is "B accepted its own rows BEFORE A settled", so it is
  // read from B's own settlement rather than inferred from a number of scheduler turns.
  let bSettled = false;
  const secondLoad = secondLead.loadRows().then((rows) => { bSettled = true; return rows; });
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'the new generation starts its own native read instead of adopting the held one');
  assert.equal(bSettled, true, 'and its own accepted rows settle while the older read is still held');

  heldA.ok(S.CLAUDE_OPTIONS);                    // A settles LAST, after the invalidation replaced its operation
  const stale = await firstLoad;
  const second = await secondLoad;
  assert.equal(env.nativeOptionsReads(), 2, 'a late older answer never issues another read');
  // The finalized contract suppresses a stale settlement: the invalidated operation's answer is never
  // painted, and it never becomes the new generation's rows either.
  assert.equal(S.defaultRowValue(stale), null, 'the invalidated view never paints its late answer');
  assert.deepEqual(S.rootArray(stale.groups), [], 'and paints no rows of its own generation');
  assert.equal(S.defaultRowValue(second), 'sonnet', 'the new view keeps the changed configured default');
  const reload = await secondLead.loadRows();
  assert.equal(env.nativeOptionsReads(), 2, 'a same-view reload reuses the accepted snapshot');
  assert.equal(S.defaultRowValue(reload), 'sonnet');
  assert.deepEqual(S.writesIn(env), [], 'reading and invalidating write nothing');
});

test('an older options read that rejects cannot clear the newer view\u2019s accepted snapshot', async () => {
  const heldA = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => heldA.promise, S.CHANGED_DEFAULT_OPTIONS],
  });
  const firstLoad = S.leadTabOf(env).loadRows();
  await S.settleTurns();
  env.Session.invalidateCatalog();
  const secondLead = S.leadTabOf(env);
  let bSettled = false;
  const secondLoad = secondLead.loadRows().then((rows) => { bSettled = true; return rows; });
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'the next generation reads its own snapshot');
  assert.equal(bSettled, true, 'B accepted its own snapshot before A settled');
  heldA.reject(new Error('old transport down'));   // A fails AFTER B was accepted
  const second = await secondLoad;
  const first = await firstLoad;
  assert.ok(first, 'the replaced view still resolves its own (failed) read');
  assert.deepEqual(S.rootArray(first.groups), [], 'and its failure paints no rows of its own generation');
  assert.equal(S.defaultRowValue(second), 'sonnet', 'B holds its own snapshot');
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'the failed older read never re-issues');
  const after = await secondLead.loadRows();
  assert.equal(S.defaultRowValue(after), 'sonnet', 'B keeps its accepted snapshot after A fails');
  // Native rows only: the completed same-owner walk adds its own routed group beside them.
  assert.equal(after.groups.filter((g) => !g.id.startsWith('routed:')).flatMap((g) => g.rows).length, 4,
    'B keeps its four native rows');
  assert.deepEqual(S.routedGroupIds(after), ['routed:deepseek'], 'and its own completed gateway group');
  assert.doesNotMatch(String(after.footer), /old transport down/, 'A\u2019s failure never becomes B\u2019s footer');
  assert.deepEqual(S.writesIn(env), []);
});

test('an older options read that resolves before the next view starts cannot adopt the new generation', async () => {
  const heldA = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => heldA.promise, S.CHANGED_DEFAULT_OPTIONS],
  });
  const firstLoad = S.leadTabOf(env).loadRows();
  await S.settleTurns();
  env.Session.invalidateCatalog();
  heldA.ok(S.CLAUDE_OPTIONS);                    // A lands AFTER the invalidation, BEFORE any new view exists
  await S.settleTurns();
  const stale = await firstLoad;
  assert.equal(S.defaultRowValue(stale), null, 'a stale settlement is suppressed, never painted');
  assert.deepEqual(S.rootArray(stale.groups), [], 'and the invalidated view paints no rows');

  const secondLead = S.leadTabOf(env);
  const second = await secondLead.loadRows();
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'a fulfilled older promise is never reused for the new generation');
  assert.equal(S.defaultRowValue(second), 'sonnet', 'the new generation reads the changed configured default');
});

test('a held older options read cannot block the new generation', async () => {
  const heldA = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => heldA.promise, S.CHANGED_DEFAULT_OPTIONS],
  });
  const firstLoad = S.leadTabOf(env).loadRows();
  await S.settleTurns();
  env.Session.invalidateCatalog();
  const secondLead = S.leadTabOf(env);
  let bSettled = false;
  const secondLoad = secondLead.loadRows().then((rows) => { bSettled = true; return rows; });
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'the new generation is not gated on the still-pending older read');
  assert.equal(bSettled, true, 'and B\u2019s own usable rows settle while A is still held');
  heldA.ok(S.CLAUDE_OPTIONS);                    // released only now: B never waited for it
  const second = await secondLoad;
  assert.equal(S.defaultRowValue(second), 'sonnet', 'B never adopts A\u2019s late answer');
  await S.settleTurns();
  const after = await secondLead.loadRows();
  assert.equal(S.defaultRowValue(after), 'sonnet', 'A\u2019s late answer cannot repaint B');
  assert.equal(env.nativeOptionsReads(), 2);
});

test('readers sharing a screen coalesce one native read and one walk, and reloading that screen reuses both', async () => {
  const env = makeOpencode.makeCatalogStubEnv({ walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)], options: [S.CLAUDE_OPTIONS] });
  const tabs = env.Session.buildTabs(SESSION_ID, 'claude');
  const lead = tabs.tabs.find((t) => t.id === 'lead');
  const delegate = tabs.tabs.find((t) => t.id === 'delegate');
  const [leadRows, delegateRows] = await Promise.all([lead.loadRows(), delegate.loadRows()]);
  await S.settleTurns();
  assert.ok(leadRows.groups.length, 'the Lead tab renders');
  assert.ok(delegateRows.groups.length, 'the Delegate tab renders');
  assert.equal(env.nativeOptionsReads(), 1, 'Lead + Delegate share one native options read');
  assert.equal(env.catalogWalks(), 1, 'Lead + Delegate share one catalog walk');
  await lead.loadRows();
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 1, 'a same-view reload reuses the accepted snapshot');
  assert.equal(env.catalogWalks(), 1, 'and the completed same-owner catalog');
});

test('a host configuration replacement retires the pending native read, and the next view reads its own', async () => {
  const heldA = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => heldA.promise, S.CLAUDE_OPTIONS],
  });
  const control = env.createControl(SESSION_ID);
  env.dom.doc.body.appendChild(control);
  await S.openSessionPicker(env, control);
  assert.equal(env.nativeOptionsReads(), 1, 'the first view read under the old host configuration');

  // The page re-configures the picker host (a new configuration version): every captured owner
  // context is retired, so the pending read cannot serve the new configuration.
  env.Session.configureHost(env.walkHost);
  heldA.ok(S.CLAUDE_OPTIONS);                    // the replaced configuration's read settles late
  await S.settleTurns();
  const pop = await S.openSessionPicker(env, control);
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'the new configuration reads its own snapshot');
  assert.ok(pop, 'and the picker still renders under the new configuration');
  assert.deepEqual(S.writesIn(env), []);
});

test('every new picker open re-reads the native options and paints the changed configured default', async () => {
  const heldB = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldB.promise],
  });
  const control = env.createControl(SESSION_ID);
  env.dom.doc.body.appendChild(control);

  const first = await S.openSessionPicker(env, control);
  assert.equal(env.nativeOptionsReads(), 1, 'the first open reads its own snapshot');
  // The native rows only: the completed routed walk adds its own gateway row after this list.
  assert.deepEqual(S.popoverRowLabels(first).slice(0, 4), ['Opus', 'Sonnet', 'Haiku', 'Opus 5'], 'the first open painted the accepted snapshot');
  // Select the session's own model row for real, so the detail pane (and its effort row) is provably
  // that row's: the cached snapshot carries no effort control for Opus 5.
  const firstOpus5 = S.popoverOptionNode(first, 'Opus 5');
  assert.ok(firstOpus5, 'the first open rendered the real Opus 5 row');
  env.dom.dispatch(firstOpus5, 'click');
  await S.settleTurns();
  assert.equal(S.selectedOptionLabel(first), 'Opus 5', 'the Opus 5 row is the selected row');
  assert.equal(S.detailTitleOf(first), 'Opus 5', 'and the detail pane belongs to it');
  assert.deepEqual(S.effortValuesOf(first), [], 'the cached snapshot offers no effort control for Opus 5');
  makeOpencode.key(env.dom, S.searchOf(first), 'Escape');
  await S.settleTurns();
  assert.equal(S.popoverOf(env), undefined, 'Escape closed the first popover');

  const second = await S.openSessionPicker(env, control);
  assert.equal(env.nativeOptionsReads(), 2, 'a genuinely new open re-reads the small native snapshot');
  assert.ok(second, 'the second open rendered');
  assert.deepEqual(S.popoverRowLabels(second).slice(0, 4), ['Opus', 'Sonnet', 'Haiku', 'Opus 5'],
    'the last accepted snapshot paints immediately, before the new read lands');
  // The same row key is still selectable while the re-read is held, and still shows the cached control.
  const secondOpus5 = S.popoverOptionNode(second, 'Opus 5');
  assert.ok(secondOpus5, 'the held re-read still renders the same row');
  env.dom.dispatch(secondOpus5, 'click');
  await S.settleTurns();
  assert.equal(S.selectedOptionLabel(second), 'Opus 5', 'the retained row is the selected row');
  assert.equal(S.detailTitleOf(second), 'Opus 5');
  assert.deepEqual(S.effortValuesOf(second), [], 'and still the cached snapshot before acceptance');
  heldB.ok(S.CHANGED_DEFAULT_OPTIONS);
  await S.settleTurns();
  const settled = S.popoverOf(env);
  assert.equal(S.popoverGroupLabels(settled)[0], 'Claude Code default', 'the CLI-default group still leads the list');
  assert.deepEqual(S.popoverRowLabels(settled).slice(0, 4), ['Sonnet', 'Opus', 'Haiku', 'Opus 5'],
    'the changed configured default is visible once the re-read is accepted');
  // Freshness is not only the default: the accepted re-read's own effort control is live for the SAME
  // real row (the earlier snapshot carried none, so this cannot be the cached paint).
  assert.equal(S.selectedOptionLabel(settled), 'Opus 5', 'acceptance keeps the same row selected');
  assert.equal(S.detailTitleOf(settled), 'Opus 5', 'and its detail pane');
  assert.deepEqual(S.effortValuesOf(settled), ['', 'low', 'xhigh'],
    'the accepted re-read\u2019s effort levels replace the cached snapshot\u2019s');
  assert.equal(S.effortValuesOf(first).includes('xhigh'), false, 'the first open\u2019s snapshot carried no such level');
  assert.equal(S.popoverTagTexts(settled).includes('Cached'), false, 'an accepted native snapshot is not marked stale');
  assert.equal(env.nativeOptionsReads(), 2, 'the re-read happened exactly once');
  assert.deepEqual(S.writesIn(env), []);
});

test('the picker Refresh re-reads both reads exactly once and writes nothing', async () => {
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG), makeOpencode.catalogWalk(S.SECOND_CATALOG)],
    options: [S.CLAUDE_OPTIONS, S.CHANGED_DEFAULT_OPTIONS],
  });
  const control = env.createControl(SESSION_ID);
  env.dom.doc.body.appendChild(control);
  const pop = await S.openSessionPicker(env, control);
  assert.equal(env.nativeOptionsReads(), 1);
  assert.equal(env.catalogWalks(), 1);
  assert.ok(S.popoverGroupLabels(pop).includes('Via gateway · DeepSeek'), 'the completed walk painted its gateway group');

  S.clickNode(S.popoverRefreshOf(pop));
  await S.settleTurns(5);
  assert.equal(env.nativeOptionsReads(), 2, 'Refresh re-reads the native options once');
  assert.equal(env.catalogWalks(), 2, 'Refresh re-walks the routed catalog once');
  const refreshed = S.popoverOf(env);
  assert.equal(S.popoverRowLabels(refreshed)[0], 'Sonnet', 'the refreshed native snapshot is painted');
  assert.ok(S.popoverGroupLabels(refreshed).includes('Via gateway · Z.ai'), 'and the refreshed catalog replaces the old gateway group');
  assert.deepEqual(S.writesIn(env), [], 'Refresh never posts a model change or a delegate preference');
});

test('a routed walk held across an invalidation cannot be adopted by the next view', async () => {
  const heldA = makeOpencode.deferredReply();
  const heldB = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [() => heldA.promise, () => heldB.promise],
    options: [S.CLAUDE_OPTIONS],
  });
  const firstLoad = S.leadTabOf(env).loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 1, 'the first view started one walk');
  assert.equal(S.routedGroupIds(await firstLoad).length, 0, 'no gateway group while the walk is pending');

  env.Session.invalidateCatalog();
  const secondLead = S.leadTabOf(env);
  const secondLoad = secondLead.loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 2, 'the new generation walks instead of adopting the held walk');

  heldB.resolve(makeOpencode.catalogWalk(S.LEAD_CATALOG));     // B lands first
  await S.settleTurns();
  const bRows = await secondLead.loadRows();
  assert.deepEqual(S.routedGroupIds(bRows), ['routed:deepseek'], 'B shows its own catalog');
  heldA.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG)); // A lands LAST
  await S.settleTurns();
  const bAfter = await secondLead.loadRows();
  assert.deepEqual(S.routedGroupIds(bAfter), ['routed:deepseek'], 'A\u2019s late catalog never replaces B\u2019s');
  assert.equal(env.catalogWalks(), 2);
  await secondLoad;
});

test('an old walk that completes before the next view starts cannot stamp the new generation', async () => {
  const heldA = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [() => heldA.promise, makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS],
  });
  const firstLoad = S.leadTabOf(env).loadRows();
  await S.settleTurns();
  env.Session.invalidateCatalog();
  heldA.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG)); // A completes with the OLD generation still the caller\u2019s
  await S.settleTurns();
  await firstLoad;

  const secondLead = S.leadTabOf(env);
  const second = await secondLead.loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 2, 'an older walk never adopts the newest generation at completion time');
  assert.deepEqual(S.routedGroupIds(await secondLead.loadRows()), ['routed:deepseek'], 'the new view uses its own walk');
  assert.deepEqual(S.routedGroupIds(second), []);
});

test('a late failure of the older walk cannot clear or mark the current generation', async () => {
  const heldA = makeOpencode.deferredReply();
  const heldB = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [() => heldA.promise, () => heldB.promise],
    options: [S.CLAUDE_OPTIONS],
  });
  const firstLoad = S.leadTabOf(env).loadRows();
  await S.settleTurns();
  env.Session.invalidateCatalog();
  const secondLead = S.leadTabOf(env);
  const secondLoad = secondLead.loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 2);

  heldB.resolve(makeOpencode.catalogWalk(S.LEAD_CATALOG));
  await S.settleTurns();
  assert.deepEqual(S.routedGroupIds(await secondLead.loadRows()), ['routed:deepseek'], 'B\u2019s catalog is accepted');
  heldA.reject(new Error('old gateway walk failed'));
  await S.settleTurns();
  const after = await secondLead.loadRows();
  assert.deepEqual(S.routedGroupIds(after), ['routed:deepseek'], 'A\u2019s failure cannot clear B\u2019s gateway rows');
  assert.doesNotMatch(String(after.footer), /old gateway walk failed/, 'A\u2019s failure is never B\u2019s footer');
  assert.equal(env.catalogWalks(), 2, 'a late failure never starts another walk');
  await firstLoad;
  await secondLoad;
});