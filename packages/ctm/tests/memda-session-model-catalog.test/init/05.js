'use strict';
// @test-inputs: ../../../public/js/terminal/runtime-03.js ../../../public/m/model-sheet.js ../../../public/m/app.js ../../../public/m/private-api.js ../../../public/m/index.html
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const LONG_MODEL_ID = 'deepseek-v4p1-flash-thinking-preview-20261001';



// The Delegate pane shows the NATIVE launch status and the /delegate
// SELECTION summary as two separate lines, labelled 'Selected:' rather than 'Now:'. A native
// transport refusal keeps the routed selection visible, and the toast says which lane the SAVED
// pick belongs to — a native pick never claims immediate execution or an automatic relaunch.
test('the Delegate pane separates Native subagents from the /delegate selection, and the apply toast names the lane', async () => {
  const codexSession = { id: 'c1', agentType: 'codex', meta: { model_id: 'gpt-5.6-terra', subagent_pick: { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session', origin: 'memda' } } };
  const routedPrefs = {
    effective: { lane: 'routed', model: 'glm-5-3', route_id: 'p-portkey', identity_id: 'id-glm', display: 'GLM 5.3', source: 'session', effort: 'high' },
    ladder: [
      { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'p-portkey', display: 'GLM 5.3' } },
      { rung: 'default', value: null },
      { rung: 'vendor', value: { lane: 'native', model: 'gpt-5.6-terra' } },
    ],
  };
  // The prefs endpoint echoes each saved pick, so the pane can be read in the state the last apply
  // actually produced (a routed selection first, then a native one).
  let saved = routedPrefs;
  const puts = [];
  const env = makeOpencode.makeChipEnv({
    sessions: [codexSession],
    responders: {
      'GET /api/sessions/c1/lead-model/options': () => ({ body: S.CODEX_EFFORT_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: saved }),
      'PUT /api/models/delegate-prefs': (f) => {
        puts.push(f.body);
        saved = { effective: { ...f.body, source: 'session' }, ladder: [{ rung: 'session', value: { ...f.body } }, { rung: 'default', value: null }, { rung: 'vendor', value: null }] };
        return { body: { row: f.body } };
      },
    },
  });
  const control = env.createControl('c1');
  env.dom.doc.body.appendChild(control);
  const openDelegateTab = async () => {
    env.dom.dispatch(control.children[0], 'click');
    await S.settle();
    S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
    await S.settle();
    await S.settle();
    return S.popoverOf(env);
  };
  const nativeRowIn = (pop) => pop.byRole('option').find((o) => o.byClass('memda-model-row-main')[0].textContent === 'GPT-5.6 Terra'
    && o.byClass('memda-model-tag').some((t) => t.textContent === 'Native'));

  const pop = await openDelegateTab();
  S.clickNode(pop.byRole('option').find((o) => o.textContent.includes('GLM 5.3')));
  await S.settle();
  const detail = pop.byClass('memda-model-config')[0].textContent;
  assert.match(detail, /Selected: GLM 5\.3 · high \(session pick\)/, 'the saved choice is labelled Selected, not in use');
  assert.match(detail, /Native subagents: CLI default — this transport can’t redirect native subagents — use \/delegate for an external worker; no lead account or model change is required/,
    'the native limitation is scoped to native subagents and names the /delegate remedy without an account/login claim');
  assert.match(detail, /External workers: GLM 5\.3 · high · next \/delegate/, 'the routed selection is stated separately');
  assert.equal(detail.includes('Relaunch this session'), false, 'a live routed selection needs no relaunch action');
  assert.match(detail, /Takes effect at the next \/delegate\./, 'the note names the /delegate lane');
  S.clickNode(pop.byClass('memda-model-apply')[0]);
  await S.settle();
  await S.settle();
  assert.equal(env.toasts[env.toasts.length - 1].message,
    'Delegate for this session: GLM 5.3. Takes effect at the next /delegate; running workers keep their model.');
  // The routed GLM row advertises no effort levels for a Codex lead, so the picker saves effort '' —
  // the saved preference really is "effort not set" from here on (the initial 'high' was the fixture's).
  assert.equal(puts.length, 1);
  assert.deepEqual(
    { lane: puts[0].lane, model: puts[0].model, route_id: puts[0].route_id, effort: puts[0].effort },
    { lane: 'routed', model: 'glm-5-3', route_id: 'p-portkey', effort: '' },
  );

  // Highlighting a NATIVE row does not touch the saved pick: the pane keeps reporting the SAVED routed
  // selection (that is what /delegate still resolves — now at the effort that was actually saved) and
  // shows the native candidate only as the draft preview under After apply. Nothing is pending.
  const pop2 = await openDelegateTab();
  assert.ok(nativeRowIn(pop2), 'the Codex native Terra row exists');
  S.clickNode(nativeRowIn(pop2));
  await S.settle();
  const candidateDetail = pop2.byClass('memda-model-config')[0].textContent;
  assert.match(candidateDetail, /Selected: GLM 5\.3 \(session pick\)/,
    'the SAVED selection (and its saved effort) is unchanged by highlighting another row');
  assert.match(candidateDetail, /External workers: GLM 5\.3 · effort not set · next \/delegate/,
    'the saved routed selection still governs the next /delegate');
  assert.match(candidateDetail, /After apply: GPT-5\.6 Terra \(session pick\)/,
    'the native candidate is only a draft preview until it is saved');
  assert.equal(candidateDetail.includes('Relaunch this session'), false, 'nothing is pending before the save');
  S.clickNode(pop2.byClass('memda-model-apply')[0]);
  await S.settle();
  await S.settle();
  assert.equal(env.toasts[env.toasts.length - 1].message,
    'Delegate for this session: GPT-5.6 Terra. Saved as the native /delegate selection. Relaunch this session to update native defaults. Running workers keep their model.',
    'the launch is unservable while the pref is native, so the toast offers the relaunch action');

  // Only now — with the native pick SAVED — does the pane state the native selection and its pending
  // relaunch action instead of promising execution.
  const pop3 = await openDelegateTab();
  S.clickNode(nativeRowIn(pop3));
  await S.settle();
  const pendingDetail = pop3.byClass('memda-model-config')[0].textContent;
  const savedSelection = pop3.byClass('memda-model-effort-note').find((n) => n.textContent.startsWith('Delegate selection:'));
  assert.ok(savedSelection, 'the saved native selection is stated');
  assert.equal(savedSelection.textContent, 'Delegate selection: native GPT-5.6 Terra · effort not set');
  assert.match(pendingDetail, /Selected: GPT-5\.6 Terra \(session pick\)/, 'the saved pick is now the native row');
  assert.match(pendingDetail, /Native subagents: CLI default — .* · applies on next launch/,
    'a stored native pick makes the unservable launch pending');
  assert.match(pendingDetail, /Relaunch this session to update native defaults\./, 'the pending action is stated, never performed');
  assert.match(pendingDetail, /Saved as the native \/delegate selection\./,
    'the note names the saved native selection, not a next-/delegate effect');
  assert.equal(pendingDetail.includes('next /delegate'), false,
    'a native selection never promises the next /delegate call runs it');
  assert.equal(pendingDetail.includes('nothing relaunches them for you'), false, 'no automatic-relaunch claim');
});

// A native save that already MATCHES the session's applied launch pick needs no relaunch advice.
// The pending flag is derived by the guarded caller from the projection versus the selection being
// saved — never from the lane alone, and with no new state.
test('a native save matching the applied launch carries no relaunch advice', async () => {
  const applied = { kind: 'native', model: 'gpt-5.6-terra', effort: '', source: 'session', origin: 'memda' };
  const codexSession = { id: 'c1', agentType: 'codex', meta: { model_id: 'gpt-5.6-terra', subagent_pick: applied } };
  const prefs = {
    effective: { lane: 'native', model: 'gpt-5.6-terra', display: 'GPT-5.6 Terra', source: 'session', effort: '' },
    ladder: [
      { rung: 'session', value: { lane: 'native', model: 'gpt-5.6-terra', display: 'GPT-5.6 Terra' } },
      { rung: 'default', value: null },
      { rung: 'vendor', value: null },
    ],
  };
  const env = makeOpencode.makeChipEnv({
    sessions: [codexSession],
    responders: {
      'GET /api/sessions/c1/lead-model/options': () => ({ body: S.CODEX_EFFORT_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: prefs }),
      'PUT /api/models/delegate-prefs': () => ({ body: { row: {} } }),
    },
  });
  const control = env.createControl('c1');
  env.dom.doc.body.appendChild(control);
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  const pop = S.popoverOf(env);
  S.clickNode(pop.byRole('option').find((o) => o.byClass('memda-model-row-main')[0].textContent === 'GPT-5.6 Terra'
    && o.byClass('memda-model-tag').some((t) => t.textContent === 'Native')));
  await S.settle();
  const detail = pop.byClass('memda-model-config')[0].textContent;
  assert.match(detail, /Native subagents: GPT-5.6 Terra \(session pick\)/, 'the applied launch already matches the saved pick');
  assert.equal(detail.includes('applies on next launch'), false, 'nothing is stale, so nothing is pending');
  assert.equal(detail.includes('Relaunch this session'), false, 'no relaunch action is offered');
  assert.match(detail, /Saved as the native \/delegate selection\./, 'the note names the saved native selection');
  S.clickNode(pop.byClass('memda-model-apply')[0]);
  await S.settle();
  await S.settle();
  assert.equal(env.toasts[env.toasts.length - 1].message,
    'Delegate for this session: GPT-5.6 Terra. Saved as the native /delegate selection. Running workers keep their model.',
    'the toast advises no relaunch when the applied launch already matches');
});

// The pane is assembled with textContent, so a saved label that looks like markup stays
// literal text — no element is ever created from a model/display value.
test('a delegate pick whose label looks like markup renders as literal text', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: {
        effective: { lane: 'native', model: '<b>evil</b>', display: '<img src=x onerror=1>', source: 'session' },
        ladder: [{ rung: 'session', value: { lane: 'native', model: '<b>evil</b>', display: '<img src=x onerror=1>' } }, { rung: 'default', value: null }, { rung: 'vendor', value: null }],
      } }),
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
  S.clickNode(pop.byRole('option').find((o) => o.textContent.includes('Same as lead')));
  await S.settle();
  const pane = pop.byClass('memda-model-config')[0];
  assert.ok(pane.textContent.includes('<img src=x onerror=1>'), 'the markup-looking label is rendered as text');
  const tags = pane.all().map((n) => String(n.tagName || '').toLowerCase());
  assert.equal(tags.includes('img'), false, 'no image element is created from the label');
  assert.equal(tags.includes('b'), false, 'no bold element is created from the label');
});

// A dev-instance proof: the Delegate tab's route pane must not survive a
// close-and-reopen of the picker — a fresh open starts with the pane closed, the effort
// row back, and no identity read from the previous open able to land on the new pane.
test('reopening the picker starts with the pane closed', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog: S.ROUTE_CATALOG,
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: {
        effective: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', source: 'session' },
        ladder: [
          { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', display: 'GLM 5.3' } },
          { rung: 'default', value: null },
          { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } },
        ],
      } }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'GET /api/models/identity': () => ({ body: { identities: [{ identity_id: 'zai/glm-5.3', routes: [
        { provider_id: 'portkey-team-modal', circuit: 'closed', servable: ['anthropic-messages'] },
        { provider_id: 'zai-default', circuit: 'closed', servable: ['anthropic-messages'] },
      ] }] } }),
    },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  // Open → Delegate → click the GLM row's route chip: the pane is open.
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  let pop = S.popoverOf(env);
  const chip = pop.byRole('option').flatMap((o) => o.byClass('memda-model-tag')).find((t) => t.getAttribute('data-badge-action') === 'routes');
  S.clickNode(chip);
  await S.settle();
  pop = S.popoverOf(env);
  assert.equal(pop.byClass('ctm-delegate-routes').length, 1, 'the pane opens on the chip click');
  // Close the popover the way a user does (Escape), then reopen and re-enter the Delegate tab.
  makeOpencode.key(env.dom, S.searchOf(pop), 'Escape');
  assert.equal(S.popoverOf(env), undefined, 'Escape closes the picker');
  env.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(env), 'Delegate'));
  await S.settle();
  await S.settle();
  // Select the GLM row: the detail must show the effort row, not the route pane.
  S.clickNode(S.popoverOf(env).byRole('option').find((o) => o.textContent.includes('GLM 5.3')));
  await S.settle();
  pop = S.popoverOf(env);
  assert.equal(pop.byClass('ctm-delegate-routes').length, 0, 'reopening the picker starts with the pane closed');
  assert.equal(pop.byClass('memda-model-effort-choices').length >= 1, true, 'the effort row is back');
  assert.equal(pop.byClass('ctm-route-back').length, 0, 'the ← back to effort button is gone');
});

test('boot populates every chip but only the on-screen session reads the server; activate() re-renders a tab that just became visible', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession(), S.claudeSession({ id: 's2' })],
    responders: { 'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }), 'GET /api/sessions/*': () => ({ body: { request: null } }) },
  });
  const parked = env.createControl('s2');
  env.dom.doc.body.appendChild(parked);
  env.Session.syncChip('s2', parked.children[0]);
  await S.settle();
  assert.equal(env.fetchLog.length, 0, 'a parked tab’s chip costs no request');
  assert.match(S.delegateTipOf(parked), /^Reading the delegate model/);
  env.sandbox.state.activeTab = 's2';
  env.Session.activate('s2');
  assert.deepEqual(env.repopulated, ['s2'], 'the tab that became visible is re-rendered once');
  env.Session.syncChip('s2', parked.children[0]); // what that re-render does
  await S.settle();
  assert.deepEqual(env.fetchLog.map((f) => f.path).sort(), ['/api/models/delegate-prefs', '/api/sessions/s2/lead-model/request']);
  env.repopulated.length = 0;
  const readsAfterFirstActivation = env.fetchLog.length;
  await S.settle();
  env.Session.activate('s2');
  // Every tab change repaints the chip from the warm cache; the cache still governs the READS.
  assert.deepEqual(env.repopulated.filter((id) => id === 's2'), ['s2'], 'a warm cache is repainted, never skipped');
  assert.equal(env.fetchLog.length, readsAfterFirstActivation, 'a fresh read is not repeated on every activation');
});

// The exact
// reproduction. A session holds valid typed metadata (model_state revision 3 = gpt-6.1-sol at high effort)
// and WARM request/delegate caches; its surface is then disposed and lazily recreated under the same
// id/agent (activateTab → createTerminal → syncSessionModelControl), so the mounted chip starts on the
// '(detecting…)' placeholder, and _syncTabbarSessionControls calls picker.activate(). Before this fix that
// activation repainted nothing while the caches were warm, so the placeholder survived the activity
// heartbeat (which only ever added the token badge). The repaint is the page's own renderer (see
// installPageChipPaint); nothing here calls populateModelSwitcher directly.
test('activation repaints a recreated warm-cache chip — gpt-6.1-sol, never "(detecting…)" — and the heartbeat keeps the label', async () => {
  const TOKENS = { ctx: 420000, total: 420000, cumulativeTotal: 420000, window: 840000, ctxPct: 50, exact: true, costUsd: 3.5 };
  const fact = (value, effort, observedAtMs) => ({
    value, selectionKind: 'concrete', source: 'codex:thread-settings', observedAtMs, providerId: null, effort,
  });
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession({
      agentType: 'codex',
      meta: {
        // The typed fields a `created` frame supplies (model_state, model_source, model_selected,
        // model_observed_at, model_last_turn, model_effort alongside model_id/provider).
        model_id: 'gpt-6.1-sol',
        model_provider: 'openai',
        model_source: 'codex:thread-settings',
        model_selected: 'gpt-6.1-sol',
        model_observed_at: 2000,
        model_last_turn: 'gpt-6.1-sol',
        model_effort: 'high',
        model_state: {
          ctmSessionId: 's1', agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1, revision: 3,
          selection: fact('gpt-6.1-sol', 'high', 1000),
          resolved: fact('gpt-6.1-sol', 'high', 1000),
          lastCompletedTurn: fact('gpt-6.1-sol', 'high', 2000),
        },
      },
    })],
    responders: {
      'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
    },
  });
  makeOpencode.installPageChipPaint(env);
  const first = makeOpencode.mountSessionChip(env, 's1');
  // The on-screen chip warms both caches through the page's own read path.
  env.Session.syncChip('s1', first.chip);
  await S.settle();
  await S.settle();
  assert.equal(S.readCountOf(env, '/api/models/delegate-prefs'), 1, 'precondition: the delegate cache is warm');
  assert.equal(S.readCountOf(env, '/api/sessions/s1/lead-model/request'), 1, 'precondition: the request cache is warm');

  // Surface disposal + lazy recreation with the same id/agent: a fresh chip mounts on the placeholder.
  env.dom.doc.body.removeChild(first.container);
  const recreated = makeOpencode.mountSessionChip(env, 's1');
  assert.equal(recreated.lead.textContent, '(detecting…)', 'precondition: a recreated chip starts on the placeholder');
  env.repopulated.length = 0;

  env.Session.activate('s1');
  assert.deepEqual(env.repopulated.filter((id) => id === 's1'), ['s1'], 'activation asks its current host for a repaint');
  assert.equal(recreated.lead.textContent, '◆ GPT-6.1 Sol', 'the label is the formatted model, not the placeholder');
  assert.doesNotMatch(recreated.lead.textContent, /detecting/, 'the placeholder never survives activation');
  // Freshness still governs the FETCHES (no re-read, no mutation), only the paint is unconditional.
  assert.equal(S.readCountOf(env, '/api/models/delegate-prefs'), 1, 'a warm delegate cache is not re-read by a repaint');
  assert.equal(S.readCountOf(env, '/api/sessions/s1/lead-model/request'), 1, 'a warm request cache is not re-read by a repaint');
  assert.deepEqual([...new Set(env.fetchLog.map((f) => f.method))], ['GET'], 'a repaint performs no mutation');

  // The activity heartbeat paints the token badge beside the model label, never instead of it.
  env.sandbox._applySessionTokens(env.sandbox.state.sessions.get('s1'), TOKENS);
  assert.equal(recreated.lead.textContent, '◆ GPT-6.1 Sol · 420k · 50%', 'the badge rides the lead label');
  assert.equal(recreated.lead.byClass('model-token-badge').length, 1, 'tokens preserved');
});

// The lead
// row is [ label ][ tag* ][ token badge ]. A long model name and the `via gateway` tag used to share ONE
// clipping span with the token count and percentage, so the figures vanished first. The label is now its
// own node and the tag/badge are its fixed-width siblings — on the first paint AND after a live token
// repaint (which must not duplicate a tag or a badge, and must never touch the label).

// costUsd keeps the tooltip's cost line on the explicit path (the extraction fixture beside this test
// slices the badge painters by name, not the pricing estimator).
S.LONG_MODEL_TOKENS = { ctx: 3200000, total: 3200000, cumulativeTotal: 3200000, window: 6808510, ctxPct: 47, exact: true, label: '3.2M', costUsd: 3.5 };
S.chipFact = (value) => ({ value, selectionKind: 'concrete', source: 'codex:thread-settings', observedAtMs: 1000, providerId: null, effort: null });
S.chipOwner = (id) => ({ ctmSessionId: id, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 });
S.chipResponders = {
  'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
  'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
  'GET /api/sessions/s2/lead-model/request': () => ({ body: { request: null } }),
};
// The row's children by ROLE, not by class-name string: a utility class the painter may add later
// (ctx-warn / ctx-full / ctx-estimate on the badge) says nothing about which box holds the name, so it
// must not be able to break this assertion. The double-paint cases still pin exactly one of each.
S.leadRowRoles = (lead) => lead.children.map((c) => c.classList.contains('model-chip-label') ? 'label'
  : c.classList.contains('model-chip-tag') ? 'tag'
    : c.classList.contains('model-token-badge') ? 'badge' : 'other:' + c.className);
S.CHIP_ROW = ['label', 'tag', 'badge'];

test('the lead row is a shrinkable label plus non-shrinking tag and badge siblings, before and after a live token repaint', async () => {
  const owner = S.chipOwner('s1');
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession({
      agentType: 'codex',
      meta: {
        model_id: LONG_MODEL_ID, model_provider: 'deepseek', model_source: 'codex:thread-settings',
        lead_route: { route_id: 'p-ds', model: LONG_MODEL_ID },
        tokens: S.LONG_MODEL_TOKENS,
        model_owner: owner,
        model_observation_health: { status: 'current', reason: null, owner, lastSuccessRevision: 1 },
        model_state: { ...owner, revision: 1, selection: S.chipFact(LONG_MODEL_ID), resolved: S.chipFact(LONG_MODEL_ID), lastCompletedTurn: S.chipFact(LONG_MODEL_ID) },
      },
    })],
    responders: S.chipResponders,
  });
  makeOpencode.installPageChipPaint(env);
  const mounted = makeOpencode.mountSessionChip(env, 's1');
  env.sandbox.populateModelSwitcher('s1');
  await S.settle();

  const { chip, lead } = mounted;
  // Still ONE focusable button, still holding only the lead row (the picker/caret/arrow regions).
  assert.equal(chip.tagName, 'BUTTON');
  assert.equal(chip.getAttribute('aria-haspopup'), 'dialog');
  assert.deepEqual(chip.children.map((c) => c.className), ['model-chip-lead'], 'ONE chip holding only the lead row');
  // The model text owns its own node; the tag and badge are separate siblings (never concatenated).
  assert.deepEqual(S.leadRowRoles(lead), S.CHIP_ROW, 'label, tag and badge are three separate boxes');
  const [label, tag, badge] = lead.children;
  assert.ok(label.textContent.includes(LONG_MODEL_ID), 'the label node carries the full model text');
  assert.doesNotMatch(label.textContent, /via gateway/, 'the tag is not part of the truncated label');
  assert.doesNotMatch(label.textContent, /3\.2M/, 'the context count is not part of the truncated label');
  assert.equal(tag.textContent, 'via gateway');
  assert.equal(badge.textContent, ' · 3.2M · 47%', 'the context count and percentage keep their own formatting');

  // The live heartbeat repaints tokens into the SAME row — exactly one badge, one tag, label reused.
  env.sandbox._applySessionTokens(env.sandbox.state.sessions.get('s1'), {
    ctx: 4100000, total: 4100000, cumulativeTotal: 4100000, window: 6808510, ctxPct: 60, exact: true, label: '4.1M', costUsd: 4.2,
  });
  assert.deepEqual(S.leadRowRoles(lead), S.CHIP_ROW, 'a token repaint leaves exactly one label, tag and badge');
  assert.equal(lead.children[0], label, 'the label node is reused, never rebuilt or re-appended');
  assert.equal(lead.byClass('model-token-badge').length, 1);
  assert.equal(lead.byClass('model-chip-tag').length, 1, 'the tag is never duplicated by a repaint');
  assert.equal(lead.children[2].textContent, ' · 4.1M · 60%');
  assert.equal(lead.children[1].textContent, 'via gateway');
});

test('a short name with no route tag and no token data paints one label node and nothing else', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [
      S.claudeSession({ id: 's1', agentType: 'codex', meta: { model_id: 'gpt-6.1-sol' } }),
      S.claudeSession({ id: 's2', agentType: 'claude', meta: { model_id: 'claude-opus-5' } }),
    ],
    responders: S.chipResponders,
  });
  makeOpencode.installPageChipPaint(env);
  const mounted = makeOpencode.mountSessionChip(env, 's2');
  env.sandbox.populateModelSwitcher('s2');
  await S.settle();
  const { chip, lead } = mounted;
  assert.deepEqual(S.leadRowRoles(lead), ['label'], 'the short name is the row’s only box');
  assert.match(lead.children[0].textContent, /Opus 5/);
  assert.equal(lead.textContent, lead.children[0].textContent, 'nothing is appended beside a short name');
  assert.equal(chip.byClass('model-chip-tag').length, 0);
  assert.equal(chip.byClass('model-token-badge').length, 0);
});

// Correction: the shared module owns `created`-frame hydration, so a session row a sessions-list frame
// already built still takes the frame's newer typed facts (and a frame that omits or clears a fact keeps the
// server's own meaning of omitted vs explicit null).
test('applyCreatedModelFields copies only the typed frame fields — newer state wins, omitted keys keep the row, explicit null clears', () => {
  const fact = (value, effort, observedAtMs) => ({
    value, selectionKind: 'concrete', source: 'codex:thread-settings', observedAtMs, providerId: null, effort,
  });
  const session = { meta: {
    model_id: 'gpt-5.6-terra', model_provider: 'openai', model_source: 'codex:turn-context',
    model_selected: 'gpt-5.6-terra', model_observed_at: 10, model_last_turn: 'gpt-5.6-terra', model_effort: 'medium',
    model_state: { revision: 1 }, label: 'keep me', tokens: { ctx: 5 },
  } };
  // (a) an already-built row still takes the frame's newer typed state
  S.sessionPickerApi.applyCreatedModelFields(session, {
    model_id: 'gpt-6.1-sol', model_observed_at: 2000, model_effort: 'high',
    model_state: { revision: 3, selection: fact('gpt-6.1-sol', 'high', 1000) },
  });
  assert.equal(session.meta.model_id, 'gpt-6.1-sol');
  assert.equal(session.meta.model_state.revision, 3);
  assert.equal(session.meta.model_state.selection.value, 'gpt-6.1-sol');
  assert.equal(session.meta.model_observed_at, 2000);
  assert.equal(session.meta.model_effort, 'high');
  // (b) keys the frame omits keep what the row already held, and unrelated keys are never touched
  assert.equal(session.meta.model_provider, 'openai');
  assert.equal(session.meta.model_source, 'codex:turn-context');
  assert.equal(session.meta.model_selected, 'gpt-5.6-terra');
  assert.equal(session.meta.model_last_turn, 'gpt-5.6-terra');
  assert.equal(session.meta.label, 'keep me');
  assert.deepEqual(session.meta.tokens, { ctx: 5 });
  // (c) an explicit null is the server clearing a fact — not "absent"
  S.sessionPickerApi.applyCreatedModelFields(session, { model_source: null, model_last_turn: null });
  assert.equal(session.meta.model_source, null);
  assert.equal(session.meta.model_last_turn, null);
  assert.equal(session.meta.model_id, 'gpt-6.1-sol', 'a later frame leaves what it omits alone');
  // (d) only the whitelist reaches the session
  S.sessionPickerApi.applyCreatedModelFields(session, { label: 'hijacked', pid: 999, cwd: '/nope', model_provider: 'anthropic' });
  assert.equal(session.meta.label, 'keep me');
  assert.equal(session.meta.pid, undefined);
  assert.equal(session.meta.cwd, undefined);
  assert.equal(session.meta.model_provider, 'anthropic');
  // (e) inert without a session or a frame; a session with no meta gets one
  assert.equal(S.sessionPickerApi.applyCreatedModelFields(null, {}), null);
  assert.equal(S.sessionPickerApi.applyCreatedModelFields({ meta: {} }, null), null);
  assert.deepEqual(S.sessionPickerApi.applyCreatedModelFields({}, { model_id: 'x' }), { model_id: 'x' });
  // (f) The three authority fields join the whitelist with OWN/null semantics — an own null
  // is an authoritative "the server cleared this", an inherited property is never read at all, and
  // an unrelated key still never reaches the session.
  const authoritySession = { meta: { model_owner: 'untouched', model_observation_health: 'untouched' } };
  const authorityFrame = {
    model_owner: null,
    model_observation_health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null },
    model_switch_event: null,
    pid: 7,
  };
  S.sessionPickerApi.applyCreatedModelFields(authoritySession, authorityFrame);
  assert.equal(authoritySession.meta.model_owner, null, 'an own null on the frame is an authoritative clear');
  assert.deepEqual(authoritySession.meta.model_observation_health, authorityFrame.model_observation_health);
  assert.equal(authoritySession.meta.model_switch_event, null);
  assert.equal(authoritySession.meta.pid, undefined, 'only the whitelist reaches the session');
  S.sessionPickerApi.applyCreatedModelFields(authoritySession, Object.create({ model_owner: { ctmSessionId: 'proto' } }));
  assert.equal(authoritySession.meta.model_owner, null, 'an inherited property is not a frame field');
});

test('a toolbar click on a dialog-opening button (the model chip) never refocuses the terminal 50 ms later; plain toolbar buttons still do', () => {
  const src = fs.readFileSync(path.join(S.PUBLIC_JS, 'terminal', 'runtime-03.js'), 'utf8');
  const sb = {};
  vm.createContext(sb);
  vm.runInContext(S.extractFunctionSource(src, 'shouldRefocusTerminalAfterToolbarClick').text, sb);
  // A target whose closest() answers per selector, like the DOM, for a button / dialog button / native control.
  const target = (kind) => ({ nodeType: 1, closest: (sel) => {
    if (sel.startsWith('select')) return kind === 'native' ? {} : null;
    if (sel === 'button[aria-haspopup="dialog"]') return kind === 'dialog' ? {} : null;
    if (sel === 'button') return kind === 'plain' || kind === 'dialog' ? {} : null;
    return null;
  } });
  const refocus = (t) => sb.shouldRefocusTerminalAfterToolbarClick({ target: t });
  assert.equal(refocus(target('plain')), true, 'a plain toolbar button returns keystrokes to xterm');
  assert.equal(refocus(target('dialog')), false, 'the model chip keeps the picker\u2019s focus');
  assert.equal(refocus(target('native')), false, 'native controls keep focus (unchanged)');
  assert.equal(refocus(target('none')), false);
});


// ===================================================================
// PHONE = DESKTOP.
// The phone draws the same Lead / Delegate tabs from the same module (public/js/session-model-picker.js)
// through public/m/model-sheet.js. The desktop popover and the phone sheet run over the same fixtures and
// are compared row for row; the phone host (cards, cookie-auth transport, toast) is the only difference.
// ===================================================================
S.PHONE_SHEET_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'model-sheet.js'), 'utf8');
S.PHONE_APP_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
S.PHONE_API_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'private-api.js'), 'utf8');
S.PHONE_INDEX_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'index.html'), 'utf8');

S.PHONE_RESPONDERS = (posts = []) => ({
  'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
  'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
  'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
  'POST /api/sessions/s1/lead-model': (f) => {
    posts.push(f.body);
    if (f.body.model_id === 'haiku') return { status: 409, body: { ok: false, code: 'lead_switch_in_flight' } };
    return { body: { ok: true, request: { id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: f.body.model_id, scope: f.body.scope, state: 'queued' } } };
  },
});

S.textsOf = (nodes) => nodes.map((n) => n.textContent);

test('the phone sheet shows the desktop popover\u2019s tabs, groups, rows, badges, detail and actions for the same fixtures', async () => {
  // Desktop: the shared CtmModelPicker popover, Lead tab then Delegate tab.
  const desk = makeOpencode.makeChipEnv({ sessions: [S.claudeSession()], responders: S.PHONE_RESPONDERS() });
  const control = desk.createControl('s1');
  desk.dom.doc.body.appendChild(control);
  desk.dom.dispatch(control.children[0], 'click');
  await S.settle();
  const deskLead = makeOpencode.desktopSnapshot(S.popoverOf(desk));
  desk.dom.dispatch(S.popoverOf(desk).byRole('tab')[1], 'click');
  await S.settle();
  await S.settle();
  const deskDelegate = makeOpencode.desktopSnapshot(S.popoverOf(desk));

  // Phone: the real model-sheet.js over the same module and fixtures.
  const ph = makeOpencode.makePhoneEnv();
  assert.equal(ph.sheet.open('s1', 'lead'), true);
  await S.settle();
  const phoneLead = makeOpencode.phoneSnapshot(ph);
  ph.sheet.render();
  ph.els['model-picker-tabs'].children[1].listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  await S.settle();
  const phoneDelegate = makeOpencode.phoneSnapshot(ph);

  assert.deepEqual(phoneLead, deskLead, 'Lead tab');
  assert.deepEqual(phoneDelegate, deskDelegate, 'Delegate tab');
  // Spot-check the documented contents so an empty-equals-empty pass cannot happen.
  assert.deepEqual(phoneLead.tabs, ['Lead', 'Delegate']);
  assert.equal(phoneLead.roleHeading, 'Which model do you want to set?', 'the phone sheet opens with the same role question');
  assert.deepEqual(phoneLead.roleValues, ['this session\u2019s own model', 'used by /delegate']);
  assert.deepEqual(phoneLead.groups.map((g) => g.label), ['Claude Code default', 'Claude Code aliases', 'Anthropic models', 'Via gateway · Kimi', 'Via gateway · Z.ai']);
  assert.match(phoneLead.footer, /4 native · 2 via gateway · 1 hidden: 1 not for Claude/);
  assert.deepEqual(phoneLead.actions.map((a) => a.label), ['Use for this session', 'Use and make default']);
  assert.equal(phoneLead.actions[1].disabled, true);
  assert.equal(phoneLead.actions[1].title, 'Claude Code\u2019s default is its own setting');
  assert.equal(phoneDelegate.groups[0].label, 'Native subagent (inside this Claude session)');
  assert.deepEqual(phoneDelegate.actions.map((a) => a.id), ['session', 'session+default', 'reset']);
  assert.match(phoneDelegate.detail, /vendor default \u2014 Sonnet {2}\u2190 selected/);
  assert.equal(ph.els['model-picker-sheet'].children[0].classList.contains('is-session'), true);
});

test('phone sheet refresh completion cannot reload a tab after its view was replaced', async () => {
  const env = makeOpencode.makePhoneEnv();
  const originalBuildTabs = env.Session.buildTabs;
  let build = 0;
  const loads = [];
  let releaseOldRefresh;
  env.Session.buildTabs = () => {
    const view = ++build;
    return { title: 'Models', heading: '', tabs: [{ id: 'lead', label: 'Lead', actions: [],
      loadRows: async () => { loads.push(view); return { groups: [], footer: 'view ' + view }; },
      refresh: () => view === 1 ? new Promise((resolve) => { releaseOldRefresh = resolve; }) : Promise.resolve(),
      detail: () => null,
    }] };
  };
  env.sheet.open('s1', 'lead');
  await S.settle();
  env.els['model-picker-actions'].children.find((button) => button.textContent === 'Refresh').onclick();
  assert.equal(typeof releaseOldRefresh, 'function');
  env.sheet.open('s1', 'lead');
  await S.settle();
  releaseOldRefresh();
  await S.settle();
  await S.settle();
  env.Session.buildTabs = originalBuildTabs;
  assert.deepEqual(loads, [1, 2]);
});

test('the phone sheet shows the same route chip, status strip and open route pane as the desktop popover', async () => {
  const prefs = {
    effective: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', source: 'session' },
    ladder: [
      { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', display: 'GLM 5.3' } },
      { rung: 'default', value: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', display: 'GLM 5.1 FP8' } },
      { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } },
    ],
  };
  const identityBody = { identities: [{ identity_id: 'zai/glm-5.3', routes: [
    { provider_id: 'portkey-team-modal', circuit: 'closed', servable: ['openai-chat'] },
    { provider_id: 'zai-default', circuit: 'open', servable: ['anthropic-messages'] },
  ] }] };
  const responders = (posts) => ({
    ...S.PHONE_RESPONDERS(posts),
    'GET /api/models/delegate-prefs': () => ({ body: prefs }),
    'GET /api/models/identity': () => ({ body: identityBody }),
  });
  // Desktop: open the Delegate tab, then the route pane on the GLM row.
  const deskPosts = [];
  const desk = makeOpencode.makeChipEnv({ sessions: [S.claudeSession()], catalog: S.ROUTE_CATALOG, responders: responders(deskPosts) });
  const control = desk.createControl('s1');
  desk.dom.doc.body.appendChild(control);
  desk.dom.dispatch(control.children[0], 'click');
  await S.settle();
  S.clickNode(S.roleTab(S.popoverOf(desk), 'Delegate'));
  await S.settle();
  await S.settle();
  const chip = S.popoverOf(desk).byRole('option').flatMap((o) => o.byClass('memda-model-tag')).find((t) => t.getAttribute('data-badge-action') === 'routes');
  S.clickNode(chip);
  await S.settle();
  const deskDelegate = makeOpencode.desktopSnapshot(S.popoverOf(desk));
  assert.match(deskDelegate.banner, /^Selected: GLM 5\.3 \(session pick\)/);
  assert.equal(deskDelegate.routeRadios.length, 2);

  // Phone: the same objects through the real model-sheet.js; open the pane the same way.
  const ph = makeOpencode.makePhoneEnv({ responders: responders([]), catalog: S.ROUTE_CATALOG });
  assert.equal(ph.sheet.open('s1', 'delegate'), true);
  await S.settle();
  await S.settle();
  const phoneChip = ph.els['model-picker-list'].byClass('model-sheet-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(phoneChip, 'the phone chip is a pane-opening button too');
  S.clickNode(phoneChip);
  await S.settle();
  const phoneDelegate = makeOpencode.phoneSnapshot(ph);
  assert.deepEqual(phoneDelegate, deskDelegate, 'the Delegate tab with the pane open is the same on the phone');
  assert.deepEqual(phoneDelegate.routeRadios, ['Portkey · team-modal · preferred', 'Direct · zai · no key · circuit open'], 'the pane radios are not an empty-equals-empty pass');
});

// ===================================================================
// The display seam: a cached
// (restored, not-live) phone card still renders its READ-ONLY model control — the phone's last-known
// health evidence — while opening the picker stays the host's live action eligibility.
// ===================================================================
test('a cached phone card renders its read-only model control and cannot open the picker', () => {
  const ph = makeOpencode.makePhoneEnv({ displayAgentOf: () => 'claude' });
  const control = () => ph.els['detail-model-control'];
  // The session is not live: no model action is eligible (phoneLeadAgent would return '').
  ph.action.agent = '';
  ph.sheet.renderControl(ph.card);
  assert.equal(control().hidden, false, 'a cached card still renders its model control');
  const chip = control().children[0];
  assert.equal(chip.classList.contains('model-switch-chip'), true);
  assert.equal(chip.disabled, true, 'a cached card cannot open the picker');
  assert.equal(chip.getAttribute('aria-disabled'), 'true');
  assert.ok(chip.byClass('model-chip-lead')[0].textContent.length > 0, 'the read-only label is still painted');
  // … and the same control becomes actionable once the session is live again.
  ph.action.agent = 'claude';
  ph.sheet.renderControl(ph.card);
  assert.equal(control().hidden, false);
  assert.equal(control().children[0], chip, 'the repaint reuses the same chip node');
  assert.equal(chip.disabled, false, 'a live card can open the picker again');
  assert.equal(chip.getAttribute('aria-disabled'), 'false');
});

test('the same Lead pick sends the same POST, a refusal shows the same inline sentence, and a success closes the sheet', async () => {
  const deskPosts = [];
  const desk = makeOpencode.makeChipEnv({ sessions: [S.claudeSession()], responders: S.PHONE_RESPONDERS(deskPosts) });
  const control = desk.createControl('s1');
  desk.dom.doc.body.appendChild(control);
  desk.dom.dispatch(control.children[0], 'click');
  await S.settle();
  const pop = S.popoverOf(desk);
  makeOpencode.key(desk.dom, S.searchOf(pop), 'ArrowDown');
  makeOpencode.key(desk.dom, S.searchOf(pop), 'Enter');
  await S.settle();

  const ph = makeOpencode.makePhoneEnv();
  ph.state.open = true;
  ph.sheet.open('s1', 'lead');
  await S.settle();
  const rows = () => ph.els['model-picker-list'].byRole('option');
  const rowFor = (label) => rows().find((o) => o.byClass('model-picker-option-title')[0].textContent === label);
  const tap = (n) => n.listeners.find((l) => l.type === 'click').fn();
  const primary = () => ph.els['model-picker-actions'].children.find((b) => b.dataset.actionId === 'session');
  // Haiku is refused by the fixture server (409 lead_switch_in_flight): the sentence stays in the sheet.
  // (Opus, the current model, leaves Apply disabled: nothing to change.)
  tap(rowFor('Opus'));
  assert.equal(primary().disabled, true, 'the current model at its current effort has nothing to apply');
  tap(rowFor('Haiku'));
  tap(primary());
  await S.settle();
  assert.equal(ph.closed.length, 0, 'a refusal keeps the sheet open');
  assert.equal(ph.els['model-picker-error'].textContent, 'This session is already restarting for a model switch. Wait for it to finish.');
  assert.equal(ph.els['model-picker-error'].hidden, false);
  ph.sheet.renderControl(ph.card);
  assert.equal(ph.els['detail-model-control'].children[1].hidden, true, 'nothing is decorated by a refused request');
  // Sonnet (the row after the current one) succeeds.
  tap(rowFor('Sonnet'));
  tap(primary());
  await S.settle();
  assert.equal(ph.closed.length, 1, 'a successful request closes the sheet');
  const last = ph.posts[ph.posts.length - 1];
  assert.deepEqual({ model_id: last.model_id, scope: last.scope }, { model_id: deskPosts[0].model_id, scope: deskPosts[0].scope });
  assert.match(last.client_request_id, /^lm-/);
});

// ---------- Route-truth primitives on the phone sheet ----------
// The sheet's rows come from the shared module's tabs (picker.buildTabs); these tests
// drive the REAL model-sheet.js with tabs whose rows carry the fields, the same
// way the desktop cases above drive the REAL model-picker.js with openRouteSample().
test('phone: badge.action renders a button.model-sheet-tag[data-badge-action]; a badge without action stays a span', async () => {
  const ph = makeOpencode.makePhoneEnv();
  const rows = makeOpencode.routeRows();
  const badgeCalls = [];
  const selected = [];
  // Drive the real sheet with a tab built from the route fixtures, as buildTabs would.
  const built = {
    title: 'Session model', heading: '',
    tabs: [{
      id: 'lead', label: 'One',
      loadRows: () => Promise.resolve(rows),
      detail: (row) => { const d = ph.dom.doc.createElement('div'); d.textContent = row ? 'detail:' + row.label : 'detail:none'; return d; },
      actions: [{ id: 'session', label: 'Apply', primary: true }],
      onApply: () => Promise.resolve({ ok: true }),
      onSelect: (row) => { selected.push(row.key); },
      onBadgeAction: (row, action, ctl) => { badgeCalls.push({ rowKey: row.key, action, ctl }); },
    }],
  };
  // The sheet's open() reads tabs from picker.buildTabs; patch this instance's picker for one open.
  const realBuild = ph.Session.buildTabs;
  ph.Session.buildTabs = () => built;
  assert.equal(ph.sheet.open('s1', 'lead'), true);
  ph.Session.buildTabs = realBuild;
  await S.settle();
  const listEl = ph.els['model-picker-list'];
  const options = () => listEl.byRole('option');
  const rowA = () => options().find((o) => o.textContent.includes('Alpha one'));
  const badgeBtn = () => rowA().byClass('model-sheet-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(badgeBtn(), 'the actionable badge is a [data-badge-action="routes"] node');
  assert.equal(badgeBtn().tagName, 'BUTTON');
  assert.ok(badgeBtn().classList.contains('model-sheet-tag'));
  const rowB = options().find((o) => o.textContent.includes('Alpha two'));
  const quiet = rowB.byClass('model-sheet-tag').find((t) => t.textContent === 'quiet');
  assert.equal(quiet.tagName, 'SPAN');
  assert.equal(quiet.getAttribute('data-badge-action'), null);

  // phone: the tap selects the row once and calls onBadgeAction once with the ctl.
  const ev = { stopPropagation() { this._stopped = true; } };
  const before = options().find((o) => o.getAttribute('aria-selected') === 'true');
  assert.equal(before && before.textContent.includes('Alpha one'), true, 'row a is the current selection');
  badgeBtn().listeners.find((l) => l.type === 'click').fn(ev);
  assert.ok(ev._stopped, 'the badge tap stops the row handler');
  assert.deepEqual(selected, ['a'], 'onSelect ran exactly once');
  assert.equal(badgeCalls.length, 1, 'onBadgeAction ran exactly once');
  assert.equal(badgeCalls[0].rowKey, 'a');
  assert.equal(badgeCalls[0].action, 'routes');
  for (const fn of ['redetail', 'rerender', 'selectKey']) assert.equal(typeof badgeCalls[0].ctl[fn], 'function', `ctl.${fn}`);
  assert.equal(options().find((o) => o.textContent.includes('Alpha one')).getAttribute('aria-selected'), 'true');

  // phone: aria-current marks only the in-use row; aria-selected is untouched.
  const currents = options().filter((o) => o.getAttribute('aria-current') === 'true');
  assert.equal(currents.length, 1);
  assert.ok(currents[0].textContent.includes('Alpha one'));
  assert.deepEqual(options().map((o) => o.getAttribute('aria-selected')), ['true', 'false', 'false', 'false']);

  // phone: the route tone class.
  const rowD = options().find((o) => o.textContent.includes('Beta four'));
  assert.ok(rowD.byClass('model-sheet-tag').find((t) => t.textContent === 'x').classList.contains('route'));

  // phone: selectKey selects that row and scrolls its element.
  const scrolls = [];
  ph.dom.Node.prototype.scrollIntoView = function(...args) { scrolls.push({ el: this, arg: args[0] }); };
  badgeCalls[0].ctl.selectKey('c');
  const nowC = options().find((o) => o.textContent.includes('Beta three'));
  assert.equal(nowC.getAttribute('aria-selected'), 'true', 'selectKey made row 3 the selection');
  assert.ok(scrolls.some((c) => c.el.textContent.includes('Beta three')), 'scrollIntoView ran on the row element');
  assert.ok(scrolls.length >= 1 && scrolls.every((c) => c.arg && c.arg.block === 'nearest'), 'every scroll is nearest-block');
  // A disabled row's badge is a no-op on the phone too.
  rows.groups[1].rows[0].badges.push({ text: '1 route', tone: 'route', action: 'routes' });
  rows.groups[1].rows[0].disabled = { reason: 'not coding capable' };
  badgeCalls[badgeCalls.length - 1].ctl.rerender();
  const rowC2 = options().find((o) => o.textContent.includes('Beta three'));
  const disabledBadge = rowC2.byClass('model-sheet-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(disabledBadge, 'the disabled phone row renders its actionable badge as a button too');
  const beforeSelected = selected.length;
  disabledBadge.listeners.find((l) => l.type === 'click').fn({ stopPropagation() {} });
  assert.equal(selected.length, beforeSelected, 'a disabled row\'s badge selects nothing on the phone');
  assert.equal(badgeCalls.length, 1, 'and calls no further onBadgeAction');
});

// The phone renderer draws the same two boxes with model-sheet-tag* names, so the
// route count survives the 180px cap on the phone exactly as it does on the desktop.
test('phone: a badge with a suffix renders model-sheet-tag-label + -suffix children and aria-label', async () => {
  const ph = makeOpencode.makePhoneEnv();
  const rows = {
    footer: '1 model',
    groups: [{ id: 'g1', label: 'Alpha', rows: [{
      key: 'a', label: 'Alpha one', data: { n: 1 }, badges: [
        { text: 'Portkey · team-modal', suffix: '▾ 2', ariaLabel: 'Portkey · team-modal — 2 routes', tone: 'route', action: 'routes', title: 'portkey-team-modal' },
        { text: 'plain', suffix: '', ariaLabel: '', tone: 'maker' },
      ],
    }] }],
  };
  const built = {
    title: 'Session model', heading: '',
    tabs: [{
      id: 'lead', label: 'One',
      loadRows: () => Promise.resolve(rows),
      detail: () => ph.dom.doc.createElement('div'),
      actions: [{ id: 'session', label: 'Apply', primary: true }],
      onApply: () => Promise.resolve({ ok: true }),
      onBadgeAction: () => {},
    }],
  };
  const realBuild = ph.Session.buildTabs;
  ph.Session.buildTabs = () => built;
  assert.equal(ph.sheet.open('s1', 'lead'), true);
  ph.Session.buildTabs = realBuild;
  await S.settle();
  const rowA = ph.els['model-picker-list'].byRole('option').find((o) => o.textContent.includes('Alpha one'));
  const chip = rowA.byClass('model-sheet-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(chip, 'the suffix badge is still the actionable button');
  assert.equal(chip.tagName, 'BUTTON');
  assert.equal(chip.className, 'model-sheet-tag route has-suffix');
  assert.equal(chip.children.length, 2, 'exactly two children: the label box and the suffix box');
  assert.equal(chip.children[0].className, 'model-sheet-tag-label');
  assert.equal(chip.children[0].textContent, 'Portkey · team-modal', 'the label box holds badge.text');
  assert.equal(chip.children[1].className, 'model-sheet-tag-suffix');
  assert.equal(chip.children[1].textContent, '▾ 2', 'the suffix box holds badge.suffix');
  assert.equal(chip.getAttribute('aria-label'), 'Portkey · team-modal — 2 routes');
  assert.equal(chip.title, 'portkey-team-modal', 'title handling is unchanged');
  // An empty suffix keeps today's single-text node on the phone too.
  const plain = rowA.byClass('model-sheet-tag').find((t) => t.textContent === 'plain');
  assert.equal(plain.tagName, 'SPAN');
  assert.equal(plain.className, 'model-sheet-tag');
  assert.equal(plain.children.length, 0, 'one text, no child boxes');
  assert.equal(plain.getAttribute('aria-label'), null);
});

test('phone: tab.banner(ctl) mounts .model-sheet-banner as the first child of the list; null adds none', async () => {
  const ph = makeOpencode.makePhoneEnv();
  const rows = makeOpencode.routeRows();
  const bannerCalls = [];
  const built = {
    title: 'Session model', heading: '',
    tabs: [{
      id: 'lead', label: 'One',
      loadRows: () => Promise.resolve(rows),
      detail: () => ph.dom.doc.createElement('div'),
      actions: [{ id: 'session', label: 'Apply', primary: true }],
      onApply: () => Promise.resolve({ ok: true }),
      banner: (ctl) => { bannerCalls.push(ctl); const b = ph.dom.doc.createElement('div'); b.textContent = 'banner:pick a route'; return b; },
    }],
  };
  const realBuild = ph.Session.buildTabs;
  ph.Session.buildTabs = () => built;
  assert.equal(ph.sheet.open('s1', 'lead'), true);
  ph.Session.buildTabs = realBuild;
  await S.settle();
  const listEl = ph.els['model-picker-list'];
  const banner = listEl.byClass('model-sheet-banner')[0];
  assert.ok(banner, 'a returned node is wrapped in .model-sheet-banner');
  assert.equal(listEl.children[0], banner, 'the banner is the FIRST child of the list element');
  assert.equal(banner.textContent, 'banner:pick a route');
  assert.ok(bannerCalls.length >= 1, 'banner(ctl) was called');
  assert.equal(typeof bannerCalls[0].selectKey, 'function', 'banner ctl has selectKey');
  // ctl.rerender() re-renders the banner.
  const before = bannerCalls.length;
  bannerCalls[bannerCalls.length - 1].rerender();
  assert.ok(bannerCalls.length > before, 'ctl.rerender() re-invokes tab.banner');
  assert.equal(listEl.byClass('model-sheet-banner')[0].textContent, 'banner:pick a route');

  // Returning null adds no banner node at all.
  const ph2 = makeOpencode.makePhoneEnv();
  const built2 = {
    title: 'Session model', heading: '',
    tabs: [{
      id: 'lead', label: 'One',
      loadRows: () => Promise.resolve(makeOpencode.routeRows()),
      detail: () => ph2.dom.doc.createElement('div'),
      actions: [{ id: 'session', label: 'Apply', primary: true }],
      onApply: () => Promise.resolve({ ok: true }),
      banner: () => null,
    }],
  };
  const realBuild2 = ph2.Session.buildTabs;
  ph2.Session.buildTabs = () => built2;
  assert.equal(ph2.sheet.open('s1', 'lead'), true);
  ph2.Session.buildTabs = realBuild2;
  await S.settle();
  assert.equal(ph2.els['model-picker-list'].byClass('model-sheet-banner').length, 0, 'no phone banner for a null return');
  assert.equal(ph2.els['model-picker-list'].byRole('group').length, 2, 'the groups are unaffected');
});

test('the phone header shows the selected model during verification and the shared request note', async () => {
  const ph = makeOpencode.makePhoneEnv();
  const host = ph.els['detail-model-control'];
  ph.sheet.renderControl(ph.card);
  const [chip, note] = host.children;
  const lead = chip.byClass('model-chip-lead')[0];
  assert.deepEqual(host.children.map((c) => c.className), ['model-switch-chip', 'model-request-note'], 'ONE chip on the phone too');
  assert.deepEqual(chip.children.map((c) => c.className), ['model-chip-lead'], 'no delegate span, no effort word in the label');
  assert.equal(host.hidden, false);
  assert.equal(lead.textContent, 'Opus 5', 'lead label = the CLI-reported model only');
  assert.equal(chip.getAttribute('aria-haspopup'), 'dialog');
  await S.settle();
  await S.settle();
  ph.sheet.renderControl(ph.card);
  assert.equal(chip.title, 'Lead: Opus 5. Delegate: Sonnet (vendor default). Click to change.');
  assert.equal(chip.getAttribute('aria-label'), chip.title);
  const req = (state, extra = {}) => ({ id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: 'claude-sonnet-5', scope: 'session', state, ...extra });
  const expectNote = { queued: 'next: Sonnet 5 (when idle)', relaunching: '\u2192 Sonnet 5 \u00b7 restarting\u2026', awaiting_turn: 'Sonnet 5 \u00b7 confirms on next turn', applied: '', failed: '', cancelled: '' };
  for (const [state, text] of Object.entries(expectNote)) {
    ph.Session.handleRequestFrame({ type: 'lead-model-request', request: req(state, state === 'failed' ? { reason: 'model_mismatch' } : {}) });
    assert.equal(lead.textContent, state === 'awaiting_turn' ? 'Sonnet 5 · verifying' : 'Opus 5', `${state}: only a launched, unconfirmed target may replace the observed headline`);
    assert.equal(note.byClass('model-request-text')[0].textContent, text, state);
    assert.equal(note.hidden, text === '', state);
  }
  assert.deepEqual(ph.toasts.map((t) => t.message), [
    'Starting Sonnet 5 in a new session.',
    'Claude is running Sonnet 5. The next completed root turn will confirm the model.',
    'Lead is now Sonnet 5 (confirmed by Claude\u2019s next turn).',
    'Could not switch the lead to Sonnet 5: The first completed turn did not use the requested model.',
    'The model transition was cancelled; the requested model was not applied.',
  ], 'the toasts are requestToast\u2019s sentences, once per state change');
  ph.Session.handleRequestFrame({ type: 'lead-model-request', request: req('queued') });
  assert.equal(note.byClass('model-request-cancel')[0].hidden, false, 'only a queued request can be cancelled');
  assert.equal(note.classList.contains('model-request-dim'), false);
  ph.Session.handleRequestFrame({ type: 'lead-model-request', request: req('awaiting_turn') });
  assert.equal(note.classList.contains('model-request-dim'), true, 'awaiting_turn is dimmed');
  // Tapping the one chip opens the sheet on the Lead role; Delegate is one tap away.
  ph.state.open = false;
  ph.els['detail-model-control'].listeners.find((l) => l.type === 'click').fn({ target: chip });
  await S.settle();
  assert.equal(ph.els['model-picker-tabs'].children.filter((t) => t.getAttribute('aria-selected') === 'true')[0].dataset.sheetTab, 'lead');
});