'use strict';
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const BOX = 'box-1';
const BOX_SENTENCE = "/delegate on Box uses glm-5-3 through a route Box can't reach.";



test('Claude and Codex tabs get ONE chip (lead span only; delegate + effort ride the tooltip) beside the usage arrow; shell and Memda tabs get no chip', () => {
  const env = makeOpencode.makeChipEnv({ sessions: [S.claudeSession(), { id: 'c1', agentType: 'codex', meta: {} }, { id: 'sh', agentType: 'shell', meta: {} }, { id: 'w1', agentType: 'claude', type: 'memda', meta: {} }] });
  for (const id of ['s1', 'c1']) {
    const control = env.createControl(id);
    assert.deepEqual(control.children.map((c) => c.className), ['model-switch-chip', 'model-request-note', 'model-usage-arrow'], id);
    const [lead, , usage] = control.children;
    assert.equal(lead.tagName, 'BUTTON');
    assert.equal(lead.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(lead.getAttribute('role'), null, 'no longer role=status');
    assert.equal(lead.dataset.sessionId, id);
    assert.deepEqual(lead.children.map((c) => c.className), ['model-chip-lead'], 'ONE chip holding only the lead span');
      assert.equal(control.byClass('model-delegate-chip').length, 0, 'no separate delegate button');
    assert.equal(control.all().filter((n) => n.tagName === 'BUTTON' && !n.classList.contains('model-request-cancel')).length, 1, 'one chip button per session');
    assert.equal(usage.tagName, 'A');
    assert.equal(usage.getAttribute('href') || usage.href, '/usage.html?session_id=' + id);
  }
  assert.equal(env.createControl('sh'), null, 'a plain shell has no model chip');
  assert.equal(env.createControl('w1'), null, 'a native Memda tab keeps its own chip');
});

test('request-note painting leaves the lead label to the chip renderer', () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    responders: { 'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }), 'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }) },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  const [chip, note] = control.children;
  const lead = S.leadSpanOf(control);
  lead.textContent = '❈ Opus 5'; // what populateModelSwitcher renders from the CLI-reported model_id
  const before = lead.textContent;
  const req = (state, extra = {}) => ({ id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: 'claude-sonnet-5', scope: 'session', state, observed_model: null, ...extra });
  const expectNote = { queued: 'next: Sonnet 5 (when idle)', relaunching: '→ Sonnet 5 · restarting…', awaiting_turn: 'Sonnet 5 · confirms on next turn', applied: '', failed: '', cancelled: '' };
  for (const [state, text] of Object.entries(expectNote)) {
    env.Session.handleRequestFrame({ type: 'lead-model-request', request: req(state) });
    env.Session.syncChip('s1', chip);
    assert.equal(lead.textContent, before, `${state}: syncChip paints only the request note and tooltip`);
    assert.equal(note.byClass('model-request-text')[0].textContent, text, state);
    assert.equal(note.hidden, text === '', state);
  }
  env.Session.handleRequestFrame({ type: 'lead-model-request', request: req('awaiting_turn') });
  env.Session.syncChip('s1', chip);
  assert.equal(note.classList.contains('model-request-dim'), true, 'awaiting_turn is dimmed');
  env.Session.handleRequestFrame({ type: 'lead-model-request', request: req('queued') });
  env.Session.syncChip('s1', chip);
  assert.equal(note.byClass('model-request-cancel')[0].hidden, false, 'only a queued request can be cancelled');
});

test('request frames toast once per state change; a failed switch toasts the server\'s sentence and decorates nothing', () => {
  const env = makeOpencode.makeChipEnv({ sessions: [S.claudeSession()], responders: { 'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }), 'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }) } });
  const req = (state, extra = {}) => ({ id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: 'claude-sonnet-5', scope: 'session', state, ...extra });
  env.Session.handleRequestFrame({ request: req('queued') });
  env.Session.handleRequestFrame({ request: req('relaunching') });
  env.Session.handleRequestFrame({ request: req('awaiting_turn') });
  env.Session.handleRequestFrame({ request: req('awaiting_turn') }); // an identical frame (reconnect replay) is silent
  env.Session.handleRequestFrame({ request: req('failed', { reason: 'model_mismatch', detail: 'the first turn after the restart ran on Opus 5, not Sonnet 5' }) });
  assert.deepEqual(env.toasts.map((t) => t.type), ['info', 'info', 'error']);
  assert.match(env.toasts[0].message, /Starting Sonnet 5 in a new session/);
  assert.match(env.toasts[1].message, /Claude is running Sonnet 5/);
  assert.match(env.toasts[2].message, /Could not switch the lead to Sonnet 5: the first turn after the restart ran on Opus 5/);
  assert.ok(env.repopulated.length >= 5, 'every frame re-renders the chip');
});

test('delegate button: reads the effective pref (session + agent) and shows display and source in its tooltip', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    responders: { 'GET /api/models/delegate-prefs': () => ({ body: S.SESSION_GLM_PREFS }), 'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }) },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  const [lead] = control.children;
  env.Session.syncChip('s1', lead);
  assert.match(lead.title, /^Delegate model|^Reading the delegate model/, 'reading');
  await S.settle();
  await S.settle();
  const read = env.fetchLog.find((f) => f.path === '/api/models/delegate-prefs');
  assert.match(read.url, /ctm_session_id=s1&agent=claude/);
  env.Session.syncChip('s1', lead);
  assert.match(lead.title, /^Lead: Opus 5\. Delegate: GLM 5\.3 \(session pick\)\. Click to change\./, 'one tooltip on the one chip');
  assert.match(lead.getAttribute('aria-label'), /^Lead: Opus 5\. Delegate: GLM 5\.3 \(session pick\)\. Click to change\.$/);
});

test('delegatePrefsChanged(): every cached delegate answer goes stale, the visible chip re-reads and repaints, a parked tab re-reads when it becomes visible', async () => {
  let prefs = S.VENDOR_PREFS;
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession(), S.claudeSession({ id: 's2' })],
    responders: { 'GET /api/models/delegate-prefs': () => ({ body: prefs }), 'GET /api/sessions/*': () => ({ body: { request: null } }) },
  });
  const [c1, c2] = ['s1', 's2'].map((id) => { const c = env.createControl(id); env.dom.doc.body.appendChild(c); return c; });
  const delegateReads = () => env.fetchLog.filter((f) => f.path === '/api/models/delegate-prefs').length;
  env.Session.syncChip('s1', c1.children[0]);
  await S.settle(); await S.settle();
  env.sandbox.state.activeTab = 's2';
  env.Session.syncChip('s2', c2.children[0]);
  await S.settle(); await S.settle();
  env.sandbox.state.activeTab = 's1';
  env.Session.syncChip('s1', c1.children[0]);
  env.Session.syncChip('s2', c2.children[0]);
  assert.equal(delegateReads(), 2, 'both cached answers are fresh: no re-read');
  assert.match(S.delegateTipOf(c1), /Delegate: Sonnet/);

  prefs = S.SESSION_GLM_PREFS; // another device wrote a session pick
  env.Session.syncChip('s1', c1.children[0]);
  assert.match(S.delegateTipOf(c1), /Delegate: Sonnet/, 'a fresh cache still shows the old answer until told');
  env.Session.delegatePrefsChanged();
  await S.settle(); await S.settle();
  assert.equal(delegateReads(), 3, 'only the on-screen session re-reads at once');
  await S.settle(); await S.settle();
  assert.ok(env.repopulated.includes('s1'), 'the visible chip is asked to repaint');
  env.Session.syncChip('s1', c1.children[0]);
  assert.match(S.delegateTipOf(c1), /Delegate: GLM 5\.3/, 'the visible chip repainted from the new answer');
  assert.equal(delegateReads(), 3, 'no further reads once fresh');

  env.sandbox.state.activeTab = 's2';
  env.repopulated.length = 0;
  env.Session.activate('s2');
  assert.deepEqual(env.repopulated, ['s2'], 'the stale parked tab is re-rendered when it becomes visible');
  env.Session.syncChip('s2', c2.children[0]);
  await S.settle(); await S.settle();
  assert.equal(delegateReads(), 4, 'and re-reads on its next ensure');
  env.Session.syncChip('s2', c2.children[0]);
  assert.match(S.delegateTipOf(c2), /Delegate: GLM 5\.3/);
});

test('hasActiveRequest(): true only while a lead-model request is queued, relaunching or awaiting its confirming turn', () => {
  const env = makeOpencode.makeChipEnv({ sessions: [S.claudeSession()], responders: {} });
  const req = (state) => ({ id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: 'claude-sonnet-5', scope: 'session', state });
  assert.equal(env.Session.hasActiveRequest('s1'), false, 'no request');
  for (const [state, expected] of Object.entries({ queued: true, relaunching: true, awaiting_turn: true, applied: false, failed: false, cancelled: false })) {
    env.Session.handleRequestFrame({ type: 'lead-model-request', request: req(state) });
    assert.equal(env.Session.hasActiveRequest('s1'), expected, state);
  }
  assert.equal(env.Session.hasActiveRequest('other'), false);
});

test('lead click opens the picker on the Lead tab with both tabs; ArrowDown+Enter POSTs the request; Esc returns focus to the chip', async () => {
  const posts = [];
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'POST /api/sessions/s1/lead-model': (f) => { posts.push(f.body); return { body: { ok: true, request: { id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: f.body.model_id, scope: f.body.scope, state: 'queued' } } }; },
    },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  const [lead] = control.children;
  env.dom.dispatch(lead, 'click');
  await S.settle();
  const pop = S.popoverOf(env);
  assert.ok(pop, 'the shared picker opened');
  const tabs = pop.byRole('tab');
  assert.equal(pop.byClass('ctm-model-picker-tabs-heading')[0].textContent, 'Which model do you want to set?', 'the role switch is the first thing in the popover');
  assert.equal(pop.children[0].className, 'ctm-model-picker-tabs-heading');
  assert.equal(pop.children[1], pop.byRole('tablist')[0], 'the two role options directly follow the heading; no second strip');
  assert.deepEqual(tabs.map((t) => t.byClass('ctm-model-picker-role-name')[0].textContent), ['Lead', 'Delegate']);
  assert.deepEqual(tabs.map((t) => t.byClass('ctm-model-picker-role-purpose')[0].textContent), ['this session’s own model', 'used by /delegate']);
  assert.equal(tabs[0].byClass('ctm-model-picker-role-value')[0].textContent, 'Opus 5');
  assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['true', 'false']);
  assert.deepEqual(tabs.map((t) => t.classList.contains('selected')), [true, false], 'selected = filled + bold');
  assert.deepEqual(tabs.map((t) => t.byClass('ctm-model-picker-role-dot')[0].textContent), ['\u25cf', '\u25cb'], 'two selection indicators');
  // The footer is "4 native · 2 via gateway · <hidden>" (WORKER_CATALOG's gateway rows).
  assert.match(pop.byClass('memda-model-source-note')[0].textContent, /4 native · 2 via gateway · 1 hidden: 1 not for Claude/);
  const optionLabels = pop.byRole('option').map((o) => o.textContent);
  assert.equal(optionLabels.length, 6, 'the 4 native rows plus the 2 servable gateway rows');
  assert.match(optionLabels.join('|'), /Opus 5.*Current/);
  const search = S.searchOf(pop);
  assert.equal(env.dom.doc.activeElement, search);
  // The make-default action is disabled for Claude with the documented reason.
  const makeDefault = pop.all().find((n) => n.getAttribute('data-action-id') === 'session+default');
  assert.equal(makeDefault.disabled, true);
  assert.equal(makeDefault.title, 'Claude Code’s default is its own setting');
  // Primary action label names the scope (never a bare "Apply").
  assert.equal(pop.byClass('memda-model-apply')[0].textContent, 'Use for this session');
  makeOpencode.key(env.dom, search, 'ArrowDown'); // the current row (Opus alias) is selected on open; Down selects the next one
  makeOpencode.key(env.dom, search, 'Enter');
  await S.settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].scope, 'session');
  assert.equal(posts[0].model_id, 'sonnet');
  assert.match(posts[0].client_request_id, /^lm-/);
  assert.equal(S.popoverOf(env), undefined, 'a successful request closes the picker');
  assert.equal(env.dom.doc.activeElement, lead, 'focus returns to the chip that opened it');
  // The chip now decorates the queued request; its label is still the CLI-reported model.
  env.Session.syncChip('s1', lead);
  assert.match(control.children[1].byClass('model-request-text')[0].textContent, /^next: .* \(when idle\)$/);
  // Esc path: reopen, switch to the Delegate role, press Escape, focus is back on the one chip.
  env.dom.dispatch(lead, 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  assert.equal(S.popoverOf(env).byRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true')[0].textContent.includes('Delegate'), true);
  makeOpencode.key(env.dom, S.searchOf(S.popoverOf(env)), 'Escape');
  assert.equal(S.popoverOf(env), undefined);
  assert.equal(env.dom.doc.activeElement, lead);
});

test('a refused lead request keeps the picker open with the sentence inline; nothing is decorated', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [{ id: 'c1', agentType: 'codex', meta: { model_id: 'gpt-5.6-terra' } }],
    responders: {
      'GET /api/sessions/c1/lead-model/options': () => ({ body: S.CODEX_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: { ...S.VENDOR_PREFS, effective: { ...S.VENDOR_PREFS.effective, model: 'gpt-5.6-terra' } } }),
      'GET /api/sessions/c1/lead-model/request': () => ({ body: { request: null } }),
      'POST /api/sessions/c1/lead-model': () => ({ status: 409, body: { ok: false, code: 'lead_switch_in_flight' } }),
    },
  });
  const control = env.createControl('c1');
  env.dom.doc.body.appendChild(control);
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  const pop = S.popoverOf(env);
  // The CLI default (gpt-5.6-terra) is its own first row; the other Codex model plus the
  // two servable gateway rows (WORKER_CATALOG's glm-5-3 and kimi-k2) follow — 4 rows. The
  // catalog's gpt-5.6-terra item is dropped (it runs natively as the Codex default).
  assert.equal(pop.byRole('option').length, 4);
  const makeDefault = pop.all().find((n) => n.getAttribute('data-action-id') === 'session+default');
  assert.equal(makeDefault.disabled, true, 'nothing to apply while the current model at its current effort is selected');
  makeOpencode.key(env.dom, S.searchOf(pop), 'ArrowDown');
  assert.equal(makeDefault.disabled, false, 'Codex can make a pick its default');
  makeOpencode.key(env.dom, S.searchOf(pop), 'Enter');
  await S.settle();
  assert.ok(S.popoverOf(env), 'still open');
  assert.equal(pop.byRole('alert')[0].textContent, 'This session is already restarting for a model switch. Wait for it to finish.');
  assert.equal(control.children[1].hidden, true);
});

test('Delegate tab: rows, ladder detail, session+default writes both rows, Reset deletes only the session row', async () => {
  const puts = [];
  const putUrls = [];
  const deletes = [];
  const deleteUrls = [];
  let prefs = S.VENDOR_PREFS;
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: prefs }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'PUT /api/models/delegate-prefs': (f) => { puts.push(f.body); putUrls.push(f.url); return { body: { row: f.body } }; },
      'DELETE /api/models/delegate-prefs/*': (f) => { deletes.push(f.path); deleteUrls.push(f.url); return { body: { ok: true, deleted: true } }; },
    },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  const pop = S.popoverOf(env);
  assert.equal(pop.byRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true')[0].textContent.includes('Delegate'), true);
  assert.equal(S.roleTab(pop, 'Delegate').byClass('ctm-model-picker-role-value')[0].textContent, 'Sonnet (vendor default)', 'the Delegate option shows the winning rung');
  const groups = pop.byRole('group').map((g) => pop.all().find((n) => n.id === g.getAttribute('aria-labelledby')).textContent);
  assert.equal(groups[0], 'Native subagent (inside this Claude session)');
  assert.ok(groups.some((g) => g === 'Routed worker · Z.ai'));
  assert.ok(pop.all().some((n) => n.getAttribute('data-action-id') === 'reset'), 'Reset is on the Delegate tab');
  assert.match(pop.byClass('memda-model-config')[0].textContent, /vendor default — Sonnet {2}← selected/);
  // Search GLM, pick it, "Use and make default" (Ctrl+Enter) writes the session row AND the per-agent default.
  const search = S.searchOf(pop);
  search.value = 'glm';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  makeOpencode.key(env.dom, search, 'Enter', { ctrlKey: true });
  await S.settle();
  await S.settle();
  assert.deepEqual(puts.map((p) => p.scope_key), ['session:s1', 'default:claude']);
  // Every PUT the picker makes for this session carries the session's own id, so the hub can
  // forward the write to the box that owns the session.
  assert.deepEqual(putUrls.map((u) => u.split('?')[1].split('&')[0]), ['ctm_session_id=s1', 'ctm_session_id=s1']);
  for (const p of puts) assert.deepEqual({ lane: p.lane, model: p.model, route_id: p.route_id, identity_id: p.identity_id, display: p.display }, S.GLM_ROUTED);
  assert.equal(S.popoverOf(env), undefined);
  assert.match(env.toasts[env.toasts.length - 1].message, /Delegate: GLM 5\.3 for this session and as your Claude default/);
  // Reset: DELETE of the session scope key only.
  prefs = S.SESSION_GLM_PREFS;
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  const resetBtn = S.popoverOf(env).all().find((n) => n.getAttribute('data-action-id') === 'reset');
  resetBtn.listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  await S.settle();
  assert.deepEqual(deletes, ['/api/models/delegate-prefs/session%3As1']);
  // The Reset DELETE carries the same session query (its path ends with ?ctm_session_id=s1).
  assert.equal(deleteUrls.length, 1);
  assert.match(deleteUrls[0], /^\/api\/models\/delegate-prefs\/session%3As1\?ctm_session_id=s1(&|$)/);
  assert.equal(S.popoverOf(env), undefined);
  // The Lead tab has no Reset.
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  assert.equal(S.popoverOf(env).all().some((n) => n.getAttribute('data-action-id') === 'reset'), false);
});

// A session that lives on a box names that box in the delegate toasts — both the
// session-only write and the session+default write — and says the pick was saved THERE.
test('a box-owned session names its box in both delegate toasts', async () => {
  const puts = [];
  let prefs = S.VENDOR_PREFS;
  const env = makeOpencode.makeChipEnv({
    // The client session object's own shape: the box facts live in `meta` (core/session-commands.js
    // sessionMachineFacts), exactly as the hub's sessions frame lands them on a browser.
    sessions: [S.claudeSession({ meta: { model_id: 'claude-opus-5', machine: 'm1', machineName: 'Box One' } })],
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: prefs }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'PUT /api/models/delegate-prefs': (f) => { puts.push(f.body); return { body: { row: f.body } }; },
    },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  // Session-only write: plain Enter runs the primary action ("Use for this session").
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  let pop = S.popoverOf(env);
  let search = S.searchOf(pop);
  search.value = 'glm';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  makeOpencode.key(env.dom, search, 'ArrowDown');
  makeOpencode.key(env.dom, search, 'Enter');
  await S.settle();
  await S.settle();
  assert.match(env.toasts[env.toasts.length - 1].message, /\(saved on Box One\)/);
  // Session + default write (Ctrl+Enter) names the box as the default's owner too.
  prefs = S.SESSION_GLM_PREFS;
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  pop = S.popoverOf(env);
  search = S.searchOf(pop);
  search.value = 'glm';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  makeOpencode.key(env.dom, search, 'Enter', { ctrlKey: true });
  await S.settle();
  await S.settle();
  assert.match(env.toasts[env.toasts.length - 1].message, /for this session and as Box One’s Claude default/);
});

test('the incident Delegate tab — strip, route pane, a pick that changes the route_id, and the reset states its scope', async () => {
  const puts = [];
  let prefs = {
    effective: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', source: 'session' },
    ladder: [
      { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', display: 'GLM 5.3' } },
      { rung: 'default', value: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', display: 'GLM 5.1 FP8' } },
      { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } },
    ],
  };
  const identityRequests = [];
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog: S.ROUTE_CATALOG,
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: prefs }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'PUT /api/models/delegate-prefs': (f) => { puts.push(f.body); return { body: { row: f.body } }; },
      'GET /api/models/identity': (f) => { identityRequests.push(f.url); return { body: { identities: [{ identity_id: 'zai/glm-5.3', routes: [
        { provider_id: 'portkey-team-modal', circuit: 'closed', servable: ['openai-chat'] },
        { provider_id: 'zai-default', circuit: 'open', servable: ['anthropic-messages'] },
      ] }] } }; },
    },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  const pop = S.popoverOf(env);
  // The status strip under the search box.
  const strip = pop.byClass('ctm-delegate-strip')[0];
  assert.ok(strip, 'the banner mounts under the search box');
  assert.match(strip.textContent, /^Selected: /);
  assert.match(strip.textContent, /GLM 5\.3 \(session pick\)/);
  assert.match(strip.textContent, / · Your default: /);
  assert.match(strip.textContent, /GLM 5\.1 FP8$/);
  // The Selected button selects the row it names.
  const rows = () => pop.byRole('option');
  assert.equal(rows().filter((o) => o.getAttribute('aria-current') === 'true').length, 1, 'exactly the in-use row is aria-current');
  const chip = rows().flatMap((o) => o.byClass('memda-model-tag')).find((t) => t.textContent.includes('Portkey'));
  assert.equal(chip.byClass('memda-model-tag-label')[0].textContent, 'Portkey · team-modal', 'the route chip names the pinned route');
  assert.equal(chip.byClass('memda-model-tag-suffix')[0].textContent, '▾ 2', 'the count is its own box — never cut with the label');
  assert.equal(chip.getAttribute('aria-label'), 'Portkey · team-modal — 2 routes', 'the accessible name keeps the whole chip (label first)');
  assert.equal(chip.getAttribute('data-badge-action'), 'routes');
  S.clickNode(rows().find((o) => o.textContent.includes('GLM 5.1 FP8')));
  await S.settle();
  assert.equal(pop.byRole('option').filter((o) => o.getAttribute('aria-current') === 'true').length, 1);
  S.clickNode(strip.byClass('ctm-delegate-strip-link')[0]);
  await S.settle();
  assert.ok(pop.byRole('option').find((o) => o.textContent.includes('GLM 5.3') && o.getAttribute('aria-current') === 'true'), 'the strip’s Selected button selects that row');
  // Open the pane — it fetches the identity projection, shows the facts, and never shows the effort row.
  assert.equal(pop.byClass('ctm-delegate-routes').length, 0, 'the pane is closed before the click');
  S.clickNode(chip);
  await S.settle();
  const paneRadios = pop.byRole('radio');
  assert.ok(paneRadios.length >= 2, 'the route pane is open with one radio per route');
  assert.deepEqual(paneRadios.map((r) => r.textContent), ['Portkey · team-modal · preferred', 'Direct · zai · no key · circuit open']);
  assert.deepEqual(paneRadios.map((r) => r.getAttribute('aria-checked')), ['true', 'false']);
  assert.deepEqual(paneRadios.map((r) => r.disabled), [false, false], 'an open circuit is a fact on the button, not a hidden row');
  assert.match(paneRadios[0].title, /^portkey-/);
  assert.match(paneRadios[1].byClass('ctm-delegate-route-facts')[0].textContent, /circuit open/);
  assert.equal(pop.byClass('memda-model-effort-choices').length, 0, 'the open pane replaces the effort row');
  assert.match(pop.byClass('ctm-delegate-routes')[0].textContent, /preferred/);
  assert.deepEqual(identityRequests, ['/api/models/identity?projection=grouped&identity_id=zai%2Fglm-5.3&token=tok'], 'health comes from the identity projection, one request');
  assert.equal(pop.byClass('memda-model-effort-note').some((n) => n.textContent.includes('Checking route health')), false, 'health resolved within the settle');
  // Selecting another row resets the pane.
  S.clickNode(pop.byRole('option').find((o) => o.textContent.includes('GLM 5.1 FP8')));
  await S.settle();
  assert.equal(pop.byClass('ctm-delegate-routes').length, 0, 'selecting another row closes the pane');
  const chip2 = pop.byRole('option').flatMap((o) => o.byClass('memda-model-tag')).find((t) => t.getAttribute('data-badge-action') === 'routes');
  S.clickNode(chip2);
  await S.settle();
  assert.ok(pop.byRole('radio').length >= 2, 'the pane reopens on the GLM row');
  // Pick the direct route; the pane closes, the chip and the PUT change.
  assert.match(pop.byClass('memda-model-config')[0].textContent, /Route: Portkey · team-modal · preferred of 2 · change/, 'before the pick, the chosen route is the preferred one');
  S.clickNode(paneRadios[1]);
  await S.settle();
  await S.settle();
  assert.equal(pop.byClass('ctm-delegate-routes').length, 0, 'a pick closes the pane and returns to the effort view');
  const glmOption = pop.byRole('option').find((o) => o.textContent.includes('GLM 5.3'));
  const pickedChip = glmOption.byClass('memda-model-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.equal(pickedChip.byClass('memda-model-tag-label')[0].textContent, 'Direct · zai', 'the chip now names the picked route');
  assert.equal(pickedChip.byClass('memda-model-tag-suffix')[0].textContent, '▾ 2', 'and the count survives the cap in its own box');
  assert.match(pop.byClass('memda-model-config')[0].textContent, /Route: Direct · zai · pinned of 2 · change/, 'after the pick, the chosen route over the preferred one is pinned, and the line says so');
  // (single-route row): a one-route row states its truth as plain text — no opener.
  S.clickNode(pop.byRole('option').find((o) => o.textContent.includes('GLM 5.1 FP8')));
  await S.settle();
  const fp8Detail = pop.byClass('memda-model-config')[0].textContent;
  assert.match(fp8Detail, /Route: Direct · zai/, 'the single route is named');
  assert.equal(fp8Detail.includes('change'), false, 'a single route has nothing to change');
  assert.equal(pop.byClass('ctm-route-line').length, 0, 'a single-route row renders no Route opener button');
  S.clickNode(pop.byRole('option').find((o) => o.textContent.includes('GLM 5.3')));
  const primary = pop.byClass('memda-model-apply')[0];
  assert.equal(primary.disabled, false);
  S.clickNode(primary);
  await S.settle();
  await S.settle();
  assert.equal(puts.length, 1);
  assert.deepEqual({ lane: puts[0].lane, model: puts[0].model, route_id: puts[0].route_id, identity_id: puts[0].identity_id }, { lane: 'routed', model: 'glm-5-3', route_id: 'zai-default', identity_id: 'zai/glm-5.3' }, 'the PUT carries the picked route');
  // The reset action states its scope and disables while there is no session pick.
  assert.equal(pop.all().find((n) => n.getAttribute('data-action-id') === 'reset').textContent, 'Clear session pick');
  // end-to-end: a gone pinned route is a warn badge in the strip, and the Now line says so.
  prefs = { effective: { lane: 'routed', model: 'glm-5-3', route_id: 'pool-gone', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', source: 'session' },
    ladder: [
      { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'pool-gone', display: 'GLM 5.3' } },
      { rung: 'default', value: null },
      { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } },
    ] };
  env.dom.dispatch(control.children[0], 'click'); // reopen (it closed after the PUT)
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  const strip2 = S.popoverOf(env).byClass('ctm-delegate-strip')[0];
  const goneTag = strip2.byClass('memda-model-tag')[0];
  assert.ok(goneTag, 'the gone pick shows a tag in the strip');
  assert.match(goneTag.textContent, /^route gone$/);
  // Design says tone 'warn'; TONE_CLASS (model-picker.js / model-sheet.js) maps
  // warn -> 'muted', the amber tag — that class IS the warn tone on both renderers.
  assert.ok(goneTag.classList.contains('muted'), 'the route gone tag carries the warn tone (the muted/amber class)');
  S.clickNode(S.popoverOf(env).byRole('option').find((o) => o.textContent.includes('GLM 5.3')));
  await S.settle();
  const goneDetail = S.popoverOf(env).byClass('memda-model-config')[0].textContent;
  assert.match(goneDetail, /Selected: GLM 5\.3 \(session pick\) · route gone/);
  assert.match(goneDetail, /route gone: \/delegate will refuse until you pick another route/);
  // (continued): no session rung → the reset is disabled.
  prefs = { effective: { lane: 'native', model: 'sonnet', source: 'vendor' }, ladder: [{ rung: 'session', value: null }, { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } }] };
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  const resetBtn2 = S.popoverOf(env).all().find((n) => n.getAttribute('data-action-id') === 'reset');
  assert.equal(resetBtn2.textContent, 'Clear session pick');
  assert.equal(resetBtn2.disabled, true, 'no session rung: nothing to clear');
});

// ===================================================================
// the Lead tab gets the same route pane as the Delegate tab, and a route is (provider_id, model_id).
// One provider can carry two model ids (live: `portkey-int-…-aws-bedrock` serves
// `global.zai.glm-5.3` and `us.zai.glm-5.3`), so the second must be pickable on its own.
// ===================================================================
S.tabById = (env, id) => env.Session.buildTabs('s1', 'claude').tabs.find((t) => t.id === id);
// The renderer ctl the picker passes to a tab: the pane only ever calls these three.
S.stubCtl = () => ({ redetail() {}, rerender() {}, reload() {}, selectKey() {} });
// Two model ids on ONE provider (p-bedrock) plus a second provider — the fixture.
S.DUPLICATE_CATALOG = {
  providers: [
    { id: 'p-modal', routable: true, upstream_apis: ['anthropic-messages'] },
    { id: 'p-bedrock', routable: true, upstream_apis: ['anthropic-messages'] },
  ],
  items: [
    { catalog_id: 'zai|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', provider_name: 'Z.ai',
      identity_id: 'zai/glm-5.3', route_count: 3, routes: [
        { provider_id: 'p-modal', model_id: 'x', connection_kind: 'portkey', reasoning_levels: ['low', 'high'] },
        { provider_id: 'p-bedrock', model_id: 'global.x', connection_kind: 'portkey', reasoning_levels: ['low', 'high'] },
        { provider_id: 'p-bedrock', model_id: 'us.x', connection_kind: 'portkey', reasoning_levels: ['low', 'high'] },
      ] },
  ],
};
// Health per (provider_id, model_id): the two Bedrock siblings differ, so a
// provider-only join would paint both with the same circuit fact.
S.IDENTITY_ROUTES = [
  { provider_id: 'p-modal', model_id: 'x', circuit: 'closed', servable: ['anthropic-messages'] },
  { provider_id: 'p-bedrock', model_id: 'global.x', circuit: 'open', servable: ['anthropic-messages'] },
  { provider_id: 'p-bedrock', model_id: 'us.x', circuit: 'closed', servable: ['anthropic-messages'] },
];
S.IDENTITY_RESPONDER = () => ({ body: { identities: [{ identity_id: 'zai/glm-5.3', routes: S.IDENTITY_ROUTES }] } });
S.leadResponders = (extra = {}) => ({
  'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
  'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
  'GET /api/models/identity': S.IDENTITY_RESPONDER,
  ...extra,
});

test('routed rows carry route_meta aligned with routes — a claude-* route is unusable, its gateway sibling is usable', () => {
  const catalog = {
    providers: [
      { id: 'p-anthropic', routable: true, upstream_apis: ['anthropic-messages'] },
      { id: 'p-bedrock', routable: true, upstream_apis: ['anthropic-messages'] },
      { id: 'p-chat', routable: true, upstream_apis: ['openai-chat'] },
    ],
    items: [
      { catalog_id: 'anthropic|claude-opus-5', model_id: 'claude-opus-5', display_name: 'Opus 5', provider_type: 'anthropic',
        provider_name: 'Claude', identity_id: 'anthropic/claude-opus-5', route_count: 3, routes: [
          { provider_id: 'p-anthropic', model_id: 'claude-opus-5', connection_kind: 'direct' },
          { provider_id: 'p-bedrock', model_id: 'us.anthropic.claude-opus-5-v1', connection_kind: 'portkey' },
          { provider_id: 'p-chat', model_id: 'us.anthropic.claude-opus-5-v1', connection_kind: 'portkey' },
        ] },
    ],
  };
  const extra = { catalog, servableAgents: S.servableAgentsFn, labelFor: (v) => v };
  const row = S.routedRowsOf(S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null, extra))[0];
  assert.ok(row, 'the item still becomes a routed Lead row through its second route');
  assert.equal(row.data.route_id, 'p-bedrock', 'the refused first route never wins the preferred scan');
  const meta = S.rootArray(row.data.route_meta);
  assert.equal(meta.length, S.rootArray(row.data.routes).length, 'route_meta is aligned index-for-index with routes');
  assert.deepEqual(meta.map((m) => m.usable), [false, true, true],
    'the native claude-* route is refused while its Bedrock / gateway siblings are usable');
  assert.deepEqual(meta.map((m) => m.chat_translate), [false, false, true],
    'chat_translate is per route: the openai-chat-only provider is translated for a Claude lead');
  // The Delegate tab's routed rows carry the same aligned meta (one builder, both tabs). The
  // Delegate lane has no route filter, so its first route is servable and usable there.
  const delegateRow = S.routedRowsOf(S.sessionPickerApi.buildDelegateRows({
    agent: 'claude', prefs: { effective: null, ladder: [] }, catalog, servableAgents: S.servableAgentsFn, labelFor: (v) => v,
  }))[0];
  assert.equal(S.rootArray(delegateRow.data.route_meta).length, S.rootArray(delegateRow.data.routes).length);
  assert.deepEqual(S.rootArray(delegateRow.data.route_meta).map((m) => m.usable), [true, true, true]);
});

test('buildLeadRows pins the session’s own lead_route on its row — chip, data and Current badge', () => {
  const catalog = {
    providers: [
      { id: 'portkey-preferred', routable: true, upstream_apis: ['openai-responses', 'openai-chat'] },
      { id: 'portkey-bedrock', routable: true, upstream_apis: ['openai-responses', 'openai-chat'] },
    ],
    items: [
      { catalog_id: 'zai|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', provider_name: 'Z.ai',
        identity_id: 'zai/glm-5.3', route_count: 2, routes: [
          { provider_id: 'portkey-preferred', model_id: 'global.zai.glm-5.3', connection_kind: 'portkey' },
          { provider_id: 'portkey-bedrock', model_id: 'us.zai.glm-5.3', connection_kind: 'portkey' },
        ] },
    ],
  };
  const extra = { catalog, servableAgents: S.servableAgentsFn, labelFor: (v) => v };
  const running = 'us.zai.glm-5.3';
  // The session runs on the item's SECOND route — the row must describe that one.
  const row = S.routedRowsOf(S.sessionPickerApi.buildLeadRows(
    { ...S.CODEX_OPTIONS, lead_route: { route_id: 'portkey-bedrock', model: running } }, running, null, null, extra))[0];
  assert.ok(row, 'the routed row is built');
  assert.equal(row.data.route_id, 'portkey-bedrock');
  assert.equal(row.data.model, running);
  assert.equal(row.key, 'g:portkey-bedrock|us.zai.glm-5.3');
  assert.equal(row.badges[0].text, S.sessionPickerApi.routeChipLabel({ provider_id: 'portkey-bedrock', connection_kind: 'portkey' }),
    'the chip names the running route’s provider');
  assert.match(row.badges[0].text, /bedrock/);
  assert.ok(row.badges.some((b) => b.text === 'Current' && b.tone === 'ok'), 'the running route carries the Current badge');
  assert.equal(row.current, true);
  // Without lead_route the row names the catalog’s preferred route, exactly as before.
  const preferred = S.routedRowsOf(S.sessionPickerApi.buildLeadRows({ ...S.CODEX_OPTIONS }, running, null, null, extra))[0];
  assert.equal(preferred.data.route_id, 'portkey-preferred');
  assert.equal(preferred.data.model, 'global.zai.glm-5.3');
  assert.equal(preferred.badges.some((b) => b.text === 'Current'), false);
});

test('the Lead tab’s route chip opens the shared pane — one identity read, a radiogroup, no effort row', async () => {
  const identityRequests = [];
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog: S.DUPLICATE_CATALOG,
    responders: S.leadResponders({
      'GET /api/models/identity': (f) => { identityRequests.push(f.url); return S.IDENTITY_RESPONDER(); },
    }),
  });
  const leadTab = S.tabById(env, 'lead');
  const ctl = S.stubCtl();
  const row = await makeOpencode.routedRowOf(leadTab, ctl);
  assert.ok(row && row.data.lane === 'routed', 'the routed Lead row is built');
  assert.equal(row.badges[0].action, 'routes', 'the Lead row reuses the actionable route chip');
  assert.equal(identityRequests.length, 0, 'nothing is read before the chip is used');
  assert.ok(leadTab.detail(row, ctl).byClass('memda-model-effort-choices').length > 0,
    'the effort row is what the closed pane shows');
  leadTab.onBadgeAction(row, 'routes', ctl);
  await S.settle();
  await S.settle();
  assert.equal(identityRequests.length, 1, 'opening the pane issues exactly ONE identity GET');
  assert.match(identityRequests[0], /^\/api\/models\/identity\?projection=grouped&identity_id=zai%2Fglm-5\.3/);
  const node = leadTab.detail(row, ctl);
  assert.equal(node.byRole('radiogroup').length, 1, 'the Lead detail renders the route radiogroup');
  assert.equal(node.byRole('radio').length, 3, 'one radio per route');
  assert.equal(node.byClass('memda-model-effort-choices').length, 0, 'the open pane replaces the effort row');
  assert.equal(node.byClass('ctm-route-line').length, 1, 'the Route line stays (only the effort row is replaced)');
  assert.match(node.byClass('memda-model-effort-note').map((n) => n.textContent).join('\n'),
    /Picking a route applies when you use this model for the session/,
    'the Lead pane’s closing note never claims a Delegate-style pin');
});

test('a Lead pick is (provider_id, model_id) — us.x is pickable, the chip rebuilds, the apply body carries it', async () => {
  const env = makeOpencode.makeChipEnv({ sessions: [S.claudeSession()], catalog: S.DUPLICATE_CATALOG, responders: S.leadResponders() });
  const leadTab = S.tabById(env, 'lead');
  const ctl = S.stubCtl();
  const row = await makeOpencode.routedRowOf(leadTab, ctl);
  assert.equal(row.data.route_id, 'p-modal');
  assert.equal(row.data.model, 'x');
  leadTab.onBadgeAction(row, 'routes', ctl);
  await S.settle();
  await S.settle();
  let radios = leadTab.detail(row, ctl).byRole('radio');
  assert.equal(radios.length, 3);
  assert.deepEqual(radios.map((r) => r.getAttribute('aria-checked')), ['true', 'false', 'false']);
  // The two routes on ONE provider are told apart by the model id and by their own health.
  assert.match(radios[1].textContent, /p-bedrock · global\.x/);
  assert.match(radios[2].textContent, /p-bedrock · us\.x/);
  assert.equal(radios[2].title, 'p-bedrock / us.x', 'the radio title is provider_id / model_id');
  assert.match(radios[1].textContent, /circuit open/, 'health joins by (provider_id, model_id) — global.x is open');
  assert.equal(/circuit open/.test(radios[2].textContent), false, 'us.x is closed');
  S.clickNode(radios[2]);
  await S.settle();
  assert.equal(row.data.route_id, 'p-bedrock', 'the second model id on the same provider is pickable');
  assert.equal(row.data.model, 'us.x');
  assert.equal(row.data.value, 'us.x');
  assert.equal(row.badges[0].text, S.sessionPickerApi.routeChipLabel({ provider_id: 'p-bedrock', connection_kind: 'portkey' }),
    'the chip is rebuilt for the picked route');
  assert.match(row.badges[0].text, /p-bedrock/);
  assert.equal(row.data.chat_translate, false, 'route_meta[i].chat_translate lands on the row');
  assert.equal(leadTab.detail(row, ctl).byRole('radiogroup').length, 0, 'a pick closes the pane and returns to the effort view');
  assert.ok(leadTab.detail(row, ctl).byClass('memda-model-effort-choices').length > 0, 'the effort row is back');
  leadTab.onBadgeAction(row, 'routes', ctl);
  await S.settle();
  await S.settle();
  radios = leadTab.detail(row, ctl).byRole('radio');
  assert.deepEqual(radios.map((r) => r.getAttribute('aria-checked')), ['false', 'false', 'true'],
    'on reopen exactly ONE radio is checked — the us.x route');
  // The pick is a draft the Lead apply body names.
  const body = S.sessionPickerApi.leadApplyBody(row, 'session', '', true);
  assert.equal(body.scope, 'session');
  assert.equal(body.model_id, 'us.x');
  assert.equal(body.route_id, 'p-bedrock');
});

test('(Delegate): the same (provider_id, model_id) pick works on the Delegate tab', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog: S.DUPLICATE_CATALOG,
    responders: S.leadResponders({ 'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }) }),
  });
  const delegateTab = S.tabById(env, 'delegate');
  const ctl = S.stubCtl();
  const row = S.routedRowsOf(await delegateTab.loadRows(ctl))[0];
  await S.settle();
  assert.equal(S.rootArray(row.data.route_meta).length, S.rootArray(row.data.routes).length, 'the Delegate row carries the aligned meta');
  delegateTab.onBadgeAction(row, 'routes', ctl);
  await S.settle();
  await S.settle();
  const radios = delegateTab.detail(row, ctl).byRole('radio');
  assert.equal(radios.length, 3);
  S.clickNode(radios[2]);
  await S.settle();
  assert.equal(row.data.route_id, 'p-bedrock');
  assert.equal(row.data.model, 'us.x');
  assert.equal(row.data.value, 'us.x');
  assert.match(row.badges[0].text, /p-bedrock/, 'the Delegate chip is rebuilt for the picked route');
  assert.equal(delegateTab.detail(row, ctl).byRole('radiogroup').length, 0, 'the pane closes');
  delegateTab.onBadgeAction(row, 'routes', ctl);
  await S.settle();
  await S.settle();
  assert.deepEqual(delegateTab.detail(row, ctl).byRole('radio').map((r) => r.getAttribute('aria-checked')),
    ['false', 'false', 'true'], 'exactly one radio is checked on reopen');
});

// ===================================================================
// For a session that lives on a registered BOX, the Delegate pane states whether the
// box's own /delegate pick can run there — in the Machines page's words, gated on the pane's agent.
// The verdict comes from the hub's /api/machines payload; a session with no `machine` tag reads
// nothing and adds nothing, and a box the hub cannot describe simply says nothing.
// ===================================================================


S.machineRowOf = (reach) => ({
  instanceId: BOX, displayName: 'Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  models: { delegate: [{ agent: 'claude', routeId: 'p-portkey', model: 'glm-5-3', reach }] },
});

S.effortNotesOf = (tab, row, ctl) => tab.detail(row, ctl).byClass('memda-model-effort-note')
  .map((n) => n.textContent).join('\n');
S.machinesReads = (env) => env.fetchLog.filter((f) => f.path === '/api/machines');

test('the Delegate pane states the box reach verdict iff the box marks the selected route unreachable', async () => {
  const env = makeOpencode.machinesEnv({ reach: 'unreachable' });
  const tab = S.tabById(env, 'delegate');
  const ctl = S.stubCtl();
  const row = S.routedRowsOf(await tab.loadRows(ctl))[0];
  await S.settle();
  // Cold registry: the pane adds no sentence and issues exactly ONE registry read.
  assert.equal(S.effortNotesOf(tab, row, ctl).includes(BOX_SENTENCE), false, 'a cold pane claims no verdict');
  await S.settleTurns(3);
  assert.equal(S.machinesReads(env).length, 1, 'exactly one /api/machines read per cold open');
  // Warm: the sentence is now present (and only once).
  const warm = S.effortNotesOf(tab, row, ctl);
  assert.equal(warm.split(BOX_SENTENCE).length - 1, 1, 'the box\'s own sentence appears exactly once');
  // A second render inside the 60 s window reads nothing more.
  tab.detail(row, ctl);
  await S.settleTurns(3);
  assert.equal(S.machinesReads(env).length, 1, 'the registry cache holds for the TTL');
});

test('a reachable route, or a machine row the hub does not describe, adds no sentence', async () => {
  const reachable = makeOpencode.machinesEnv({ reach: 'reachable' });
  const reachableTab = S.tabById(reachable, 'delegate');
  const reachableRow = S.routedRowsOf(await reachableTab.loadRows(S.stubCtl()))[0];
  await S.settleTurns(3);
  assert.ok(reachableRow, 'the Delegate routed row is built');
  assert.equal(S.effortNotesOf(reachableTab, reachableRow, S.stubCtl()).includes(BOX_SENTENCE), false, 'a reachable route says nothing');

  const missing = makeOpencode.machinesEnv({ machinesRows: [] });
  const missingTab = S.tabById(missing, 'delegate');
  const missingRow = S.routedRowsOf(await missingTab.loadRows(S.stubCtl()))[0];
  await S.settleTurns(3);
  assert.ok(missingRow, 'the Delegate routed row is built');
  assert.equal(S.effortNotesOf(missingTab, missingRow, S.stubCtl()).includes(BOX_SENTENCE), false,
    'a machine the hub does not describe says nothing');
});

test('no Machines-page copy on this surface ⇒ the pane keeps its existing state, with no spinner', async () => {
  // A surface that never loads public/js/app/machines-page.js: the module renders nothing rather than
  // its own copy of the sentence (never a spinner, never a pending line).
  const env = makeOpencode.machinesEnv({ reach: 'unreachable' });
  delete env.window.machinesPageModelsDelegateWarnings;
  const tab = S.tabById(env, 'delegate');
  const ctl = S.stubCtl();
  const row = S.routedRowsOf(await tab.loadRows(ctl))[0];
  await S.settleTurns(3);
  const notes = S.effortNotesOf(tab, row, ctl);
  assert.equal(notes.includes(BOX_SENTENCE), false, 'no Machines-page copy, no sentence');
  assert.equal(/Checking|Loading/.test(notes), false, 'never a spinner or a pending line');
});

test('(phone twin): with no desktop copy, the pane words the verdict with CtmPhoneMachines.modelsDelegateWarnings', async () => {
  // PHONE = DESKTOP PARITY: public/m/index.html loads the same picker module but never
  // js/app/machines-page.js; the phone's own presenter (public/m/machines.js) must be the fallback.
  const env = makeOpencode.machinesEnv({ reach: 'unreachable' });
  delete env.window.machinesPageModelsDelegateWarnings;
  const seen = [];
  env.window.CtmPhoneMachines = { modelsDelegateWarnings: (machine) => {
    seen.push(machine);
    const delegate = machine && machine.models && Array.isArray(machine.models.delegate) ? machine.models.delegate : [];
    return delegate.some((e) => e.reach === 'unreachable' || e.reach === 'no_server') ? [BOX_SENTENCE] : [];
  } };
  const tab = S.tabById(env, 'delegate');
  const ctl = S.stubCtl();
  const row = S.routedRowsOf(await tab.loadRows(ctl))[0];
  await S.settle();
  tab.detail(row, ctl);
  await S.settleTurns(3);
  const warm = S.effortNotesOf(tab, row, ctl);
  assert.equal(warm.split(BOX_SENTENCE).length - 1, 1, 'the phone page\'s own sentence appears exactly once');
  assert.equal(seen.length > 0, true, 'the phone presenter was the one asked');
  // A phone global that does not carry the presenter is "no copy": nothing is rendered, never a crash.
  const bare = makeOpencode.machinesEnv({ reach: 'unreachable' });
  delete bare.window.machinesPageModelsDelegateWarnings;
  bare.window.CtmPhoneMachines = { create() {} };
  const bareTab = S.tabById(bare, 'delegate');
  const bareCtl = S.stubCtl();
  const bareRow = S.routedRowsOf(await bareTab.loadRows(bareCtl))[0];
  await S.settle();
  bareTab.detail(bareRow, bareCtl);
  await S.settleTurns(3);
  assert.equal(S.effortNotesOf(bareTab, bareRow, bareCtl).includes(BOX_SENTENCE), false, 'no presenter, no sentence');
});

test('a session that is not box-owned (no `machine` tag) issues no registry read', async () => {
  const env = makeOpencode.machinesEnv({ withMachine: false });
  const tab = S.tabById(env, 'delegate');
  const ctl = S.stubCtl();
  const row = S.routedRowsOf(await tab.loadRows(ctl))[0];
  tab.detail(row, ctl);
  await S.settleTurns(3);
  tab.detail(row, ctl);
  await S.settleTurns(3);
  assert.deepEqual(S.machinesReads(env), [], 'a local session reads no machines registry');
});

test('the pane speaks for ONE agent — another agent\'s unreachable pick is never its news', async () => {
  // The page's own copy, as shipped: one sentence per entry the row marks unreachable.
  const pageCopy = (machine) => {
    const delegate = machine && machine.models && Array.isArray(machine.models.delegate) ? machine.models.delegate : [];
    return delegate.some((e) => e.reach === 'unreachable' || e.reach === 'no_server') ? [BOX_SENTENCE] : [];
  };
  const rowWith = (delegate) => [{ ...S.machineRowOf('reachable'), models: { delegate } }];

  // codex is the one that can't reach its route: the claude pane says nothing.
  const codexOnly = makeOpencode.machinesEnv({ machinesRows: rowWith([
    { agent: 'codex', routeId: 'p-portkey', model: 'glm-5-3', reach: 'unreachable' },
    { agent: 'claude', routeId: 'p-portkey', model: 'glm-5-3', reach: 'reachable' },
  ]) });
  codexOnly.window.machinesPageModelsDelegateWarnings = pageCopy;
  const codexTab = S.tabById(codexOnly, 'delegate');
  const codexCtl = S.stubCtl();
  const codexRow = S.routedRowsOf(await codexTab.loadRows(codexCtl))[0];
  // The first render is what issues the registry read; settle before judging the warm pane.
  S.effortNotesOf(codexTab, codexRow, codexCtl);
  await S.settleTurns(3);
  assert.equal(S.machinesReads(codexOnly).length, 1, 'the pane did read the registry');
  assert.equal(S.effortNotesOf(codexTab, codexRow, codexCtl).includes(BOX_SENTENCE), false,
    "another agent's unreachable route is not this pane's news");

  // Both are unreachable: the claude pane states its own, and the page's copy is handed ONLY claude's
  // entry — the sentence text is never re-worded here.
  const seen = [];
  const both = makeOpencode.machinesEnv({ machinesRows: rowWith([
    { agent: 'codex', routeId: 'p-portkey', model: 'other-model', reach: 'unreachable' },
    { agent: 'claude', routeId: 'p-portkey', model: 'glm-5-3', reach: 'unreachable' },
  ]) });
  both.window.machinesPageModelsDelegateWarnings = (machine) => { seen.push(machine); return pageCopy(machine); };
  const tab = S.tabById(both, 'delegate');
  const ctl = S.stubCtl();
  const row = S.routedRowsOf(await tab.loadRows(ctl))[0];
  S.effortNotesOf(tab, row, ctl);
  await S.settleTurns(3);
  assert.equal(S.effortNotesOf(tab, row, ctl).includes(BOX_SENTENCE), true, 'this pane\'s own unreachable pick is stated');
  assert.deepEqual(seen[seen.length - 1].models.delegate.map((e) => e.agent), ['claude'],
    'the page copy sees only this pane\'s agent');
});

test('a FAILED registry read is attempted once per TTL, never once per render, and stays silent', async () => {
  const env = makeOpencode.machinesEnv({ machinesStatus: 503 });
  const tab = S.tabById(env, 'delegate');
  const ctl = S.stubCtl();
  const row = S.routedRowsOf(await tab.loadRows(ctl))[0];
  await S.settleTurns(3);
  // Four more renders inside the TTL: still the ONE attempt (the failed read is stamped, not retried).
  for (let i = 0; i < 4; i += 1) { tab.detail(row, ctl); await S.settleTurns(2); }
  assert.equal(S.machinesReads(env).length, 1, 'one attempt per TTL, not one per render');
  assert.equal(S.effortNotesOf(tab, row, ctl).includes(BOX_SENTENCE), false, 'a read that failed claims no verdict');
});

test('a route whose route_meta says unusable renders a disabled radio and is never picked', async () => {
  const catalog = {
    providers: [
      { id: 'p-anthropic', routable: true, upstream_apis: ['anthropic-messages'] },
      { id: 'p-bedrock', routable: true, upstream_apis: ['anthropic-messages'] },
    ],
    items: [
      { catalog_id: 'anthropic|claude-opus-5', model_id: 'claude-opus-5', display_name: 'Opus 5', provider_type: 'anthropic',
        provider_name: 'Claude', identity_id: 'anthropic/claude-opus-5', route_count: 2, routes: [
          { provider_id: 'p-anthropic', model_id: 'claude-opus-5', connection_kind: 'direct', reasoning_levels: ['low'] },
          { provider_id: 'p-bedrock', model_id: 'us.anthropic.claude-opus-5-v1', connection_kind: 'portkey', reasoning_levels: ['low'] },
        ] },
    ],
  };
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog,
    responders: S.leadResponders({ 'GET /api/models/identity': () => ({ body: { identities: [{ identity_id: 'anthropic/claude-opus-5', routes: [
      { provider_id: 'p-anthropic', model_id: 'claude-opus-5', circuit: 'closed', servable: ['anthropic-messages'] },
      { provider_id: 'p-bedrock', model_id: 'us.anthropic.claude-opus-5-v1', circuit: 'closed', servable: ['anthropic-messages'] },
    ] }] } }) }),
  });
  const leadTab = S.tabById(env, 'lead');
  const ctl = S.stubCtl();
  const row = await makeOpencode.routedRowOf(leadTab, ctl);
  assert.equal(row.data.route_id, 'p-bedrock');
  assert.deepEqual(S.rootArray(row.data.route_meta).map((m) => m.usable), [false, true]);
  leadTab.onBadgeAction(row, 'routes', ctl);
  await S.settle();
  await S.settle();
  const radios = leadTab.detail(row, ctl).byRole('radio');
  assert.equal(radios.length, 2, 'an unusable route is shown, not hidden');
  assert.equal(radios[0].disabled, true, 'the refused native route is a disabled radio');
  assert.equal(radios[1].disabled, false);
  S.clickNode(radios[0]);
  await S.settle();
  assert.equal(row.data.route_id, 'p-bedrock', 'picking a disabled route changes nothing');
  assert.equal(row.data.model, 'us.anthropic.claude-opus-5-v1');
});