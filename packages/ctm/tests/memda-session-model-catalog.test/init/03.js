'use strict';
// @test-inputs: ../../../server.js ../../../public/js/core/session-selectors.js ../../../public/js/core/01-util.js
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



// The launch effort is reported as CONFIGURATION, in three short product words — a
// level, CLI default/inherited, or not recorded. Pending describes launch-config divergence; it
// does not decide a particular native call's compatibility. The catalog rejects known nonempty pins
// that conflict, while an empty role effort permits a per-call override. Selection copy stays neutral.
test('subagent line: a Codex native configured effort diverging from the saved effort flags the next launch only', () => {
  const projected = { kind: 'native', model: 'haiku', effort: 'high', source: 'default' };
  const effective = { lane: 'native', model: 'haiku', display: '', source: 'default', effort: '' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex', labelFor);
  assert.equal(line.pendingRelaunch, true);
  assert.equal(line.effortPending, true, 'only the effort diverges here');
  assert.equal(line.text, 'Native subagents: Haiku (your default) · effort applies on next launch');
  assert.equal(line.effortNote, 'Native effort: high (configured).');
  assert.equal(line.pendingAction, 'Relaunch this session to update native defaults.');
  assert.doesNotMatch(line.selection, /blocked|cannot run|can’t run/i,
    'selection copy leaves native-call compatibility to the known-pin guard');
});

test('subagent line: a Codex native empty configured effort (CLI default or inherited) diverges from a saved effort', () => {
  const projected = { kind: 'native', model: 'haiku', effort: '', source: 'default' };
  const effective = { lane: 'native', model: 'haiku', display: '', source: 'default', effort: 'xhigh' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex', labelFor);
  assert.equal(line.pendingRelaunch, true);
  assert.equal(line.text, 'Native subagents: Haiku (your default) · effort applies on next launch');
  assert.equal(line.effortNote, 'Native effort: CLI default or inherited.');
  assert.equal(line.selection, 'Delegate selection: native Haiku · xhigh');
});

test('subagent line: a Codex null launch effort is unknown — never filled from the saved pref', () => {
  const projected = { kind: 'native', model: 'haiku', effort: null, source: 'default' };
  const effective = { lane: 'native', model: 'haiku', display: '', source: 'default', effort: 'high' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex', labelFor);
  assert.equal(line.pendingRelaunch, false, 'unknown never manufactures a divergence');
  assert.equal(line.effortPending, false);
  assert.equal(line.text, 'Native subagents: Haiku (your default)', 'no relaunch suffix is claimed from an unknown effort');
  assert.equal(line.effortNote, 'Native effort: not recorded.');
});

// A malformed launch effort (a number, an object, an out-of-grammar token) is UNKNOWN. It is
// never coerced into a configured level, and it never manufactures a divergence.
test('subagent line: a malformed launch effort stays unknown — never coerced into a level', () => {
  const effective = { lane: 'native', model: 'haiku', display: '', source: 'default', effort: 'high' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  for (const malformed of [3, { level: 'high' }, ['high'], 'HIGH', 'extra-high', 'extraordinarily-long-level']) {
    const line = S.sessionPickerApi.subagentLine({ kind: 'native', model: 'haiku', effort: malformed, source: 'default' }, effective, 'codex', labelFor);
    assert.equal(line.pendingRelaunch, false, `malformed effort ${JSON.stringify(malformed)} must not diverge`);
    assert.equal(line.effortPending, false);
    assert.equal(line.effortNote, 'Native effort: not recorded.');
    assert.doesNotMatch(line.text, /applies on next launch/);
  }
  // An empty string is the ONE non-level value that is known: the CLI default / inherited.
  assert.equal(S.sessionPickerApi.subagentLine({ kind: 'native', model: 'haiku', effort: '', source: 'default' }, effective, 'codex', labelFor).effortNote,
    'Native effort: CLI default or inherited.');
  // 'xhigh' is inside the shared grammar, so it is a configured level.
  assert.equal(S.sessionPickerApi.subagentLine({ kind: 'native', model: 'haiku', effort: 'xhigh', source: 'default' }, effective, 'codex', labelFor).effortNote,
    'Native effort: xhigh (configured).');
});

test('Claude’s effort is never a global native setting — the note scopes it to /delegate calls', () => {
  const projected = { kind: 'native', model: 'haiku', effort: null, source: 'default' };
  const effective = { lane: 'native', model: 'haiku', display: '', source: 'default', effort: 'high' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude', labelFor);
  assert.equal(line.effortNote, 'Native effort: set per /delegate call.',
    'the selected level is scoped to explicit /delegate calls — never claimed as a global native setting');
  assert.equal(line.pendingRelaunch, false, 'a global Claude effort is not enforced, so it is never pending');
  assert.equal(line.selection, 'Delegate selection: native Haiku · high');
  // Nothing selected: there is no effort claim to scope, so no line is drawn at all.
  assert.equal(S.sessionPickerApi.subagentLine(projected, { ...effective, effort: '' }, 'claude', labelFor).effortNote, null);
  // Effort divergence is CODEX-ONLY, so a malformed Claude fixture carrying a level string
  // must not turn into a relaunch claim either.
  const malformedClaude = S.sessionPickerApi.subagentLine({ kind: 'native', model: 'haiku', effort: 'high', source: 'default' }, effective, 'claude', labelFor);
  assert.equal(malformedClaude.pendingRelaunch, false, 'Claude has no role effort to diverge');
  assert.equal(malformedClaude.effortPending, false);
  assert.equal(malformedClaude.effortNote, 'Native effort: set per /delegate call.');
});

test('subagent line: a Codex routed-alias effort change needs the native relaunch, while the model/route stays live', () => {
  const projected = { kind: 'routed', model: 'glm-5-3', effort: 'high', source: 'session' };
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session', effort: 'xhigh' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex');
  assert.equal(line.pendingRelaunch, true);
  assert.equal(line.effortPending, true);
  assert.equal(line.text, 'Native subagents: configured for GLM 5.3 (session pick) · effort applies on next launch');
  assert.equal(line.selection, 'External workers: GLM 5.3 · xhigh · next /delegate', 'the /delegate lane still carries the new effort and route');
});

// The conflict — a native pin (model A at a known effort) versus the
// newly saved native choice (model B) — resolves as a REFUSAL, not a silent switch. The copy must
// therefore never promise that the next native /delegate call already runs the saved model: it may
// only describe what is selected, what this session was configured with, and the pending action.
test('a known native model+effort conflict never promises execution at the next /delegate', () => {
  const projected = { kind: 'native', model: 'gpt-5.6-sol', effort: 'high', source: 'session', origin: 'memda' };
  const effective = { lane: 'native', model: 'gpt-5.6-terra', display: '', source: 'session', effort: 'low' };
  const labelFor = (v) => ({ 'gpt-5.6-terra': 'GPT-5.6 Terra', 'gpt-5.6-sol': 'GPT-5.6 Sol' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'codex', labelFor);
  assert.equal(line.pendingRelaunch, true, 'the live pin differs from the saved pick in model AND effort');
  assert.equal(line.effortPending, false, 'the model diverges too, so this is not an effort-only change');
  assert.equal(line.text, 'Native subagents: GPT-5.6 Sol (session pick) · applies on next launch',
    'the native line describes what this session was CONFIGURED with, plus the pending action');
  assert.equal(line.effortNote, 'Native effort: high (configured).');
  assert.equal(line.selection, 'Delegate selection: native GPT-5.6 Terra · low',
    'the saved selection is stated neutrally — no execution promise');
  assert.doesNotMatch(line.selection, /next \/delegate/, 'no /delegate execution claim for a native selection');
  assert.doesNotMatch(line.selection, /external worker/i, 'a native selection never claims an external worker');
  assert.equal(line.pendingAction, 'Relaunch this session to update native defaults.');
});

test('subagent line: a Claude routed pick claims no launch effort and never diverges on one', () => {
  const projected = { kind: 'routed', model: 'glm-5-3', effort: null, source: 'session' };
  const effective = { lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session', effort: 'high' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude');
  assert.equal(line.pendingRelaunch, false);
  assert.equal(line.effortNote, null);
  assert.equal(line.selection, 'External workers: GLM 5.3 · high · next /delegate');
});

// The line says WHY a pick is absent (a failed Memda read with no
// mirrored row is not "no pick") and WHERE a pick came from (`origin:'mirror'`). The intended
// source words are "stored Claude default"; the picker's own source words for
// `source:'default'` are `SOURCE_LABEL.default` = 'your default' (public/js/session-model-picker.js:30),
// so the expected strings below use the real wording.
test('subagent line: a read-failed launch with no mirrored row says Memda did not answer', () => {
  const projected = { kind: 'none', reason: 'read_failed' };
  const vendorEff = { lane: 'native', model: 'sonnet', display: '', source: 'vendor' };
  const line = S.sessionPickerApi.subagentLine(projected, vendorEff, 'claude');
  assert.equal(line.text, 'Native subagents: CLI default — Memda didn’t answer at launch');
  assert.equal(line.pendingRelaunch, false, 'a vendor default is not a pick to change');
});

test('subagent line: a read-failed launch with a stored pick still appends the relaunch suffix', () => {
  const projected = { kind: 'none', reason: 'read_failed' };
  const stored = { lane: 'native', model: 'haiku', display: '', source: 'default' };
  const line = S.sessionPickerApi.subagentLine(projected, stored, 'claude');
  assert.equal(line.text, 'Native subagents: CLI default — Memda didn’t answer at launch · applies on next launch');
  assert.equal(line.pendingRelaunch, true, 'the stored native pick is not what this launch used');
});

test('subagent line: a mirror-sourced native pick says it is CTM’s last-known pick', () => {
  const projected = { kind: 'native', model: 'haiku', source: 'default', origin: 'mirror' };
  const stored = { lane: 'native', model: 'haiku', display: '', source: 'default' };
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const line = S.sessionPickerApi.subagentLine(projected, stored, 'claude', labelFor);
  assert.equal(line.text, 'Native subagents: Haiku (your default) (from CTM’s last-known pick)');
  assert.equal(line.pendingRelaunch, false, 'the mirrored row matches the stored pick');
});

test('subagent line: a mirror-sourced routed pick keeps the live routed text plus the suffix', () => {
  const projected = { kind: 'routed', model: 'm', source: 'session', origin: 'mirror' };
  const effective = { lane: 'routed', model: 'glm-5-1-fp8', display: 'GLM 5.1 FP8', source: 'session' };
  const line = S.sessionPickerApi.subagentLine(projected, effective, 'claude');
  assert.equal(line.text, 'Native subagents: configured for GLM 5.1 FP8 (session pick) (from CTM’s last-known pick)');
  assert.equal(line.pendingRelaunch, false);
});

test('subagent line: the mirror suffix lands before the relaunch suffix', () => {
  const projected = { kind: 'inherit', source: 'session', origin: 'mirror' };
  const stored = { lane: 'native', model: 'haiku', display: '', source: 'default' };
  const line = S.sessionPickerApi.subagentLine(projected, stored, 'claude');
  assert.equal(line.text, 'Native subagents: Same as lead (session pick) (from CTM’s last-known pick) · applies on next launch');
  assert.equal(line.pendingRelaunch, true);
});

test('subagent line: origin memda produces exactly the pre-existing text for every kind', () => {
  const labelFor = (v) => ({ haiku: 'Haiku' }[v] || v);
  const nativeEff = { lane: 'native', model: 'haiku', display: '', source: 'default' };
  assert.equal(S.sessionPickerApi.subagentLine({ kind: 'native', model: 'haiku', source: 'default', origin: 'memda' }, nativeEff, 'claude', labelFor).text,
    'Native subagents: Haiku (your default)');
  assert.equal(S.sessionPickerApi.subagentLine({ kind: 'inherit', source: 'default', origin: 'memda' }, { lane: 'inherit', model: '', display: '', source: 'default' }, 'claude').text,
    'Native subagents: Same as lead (your default)');
  assert.equal(S.sessionPickerApi.subagentLine({ kind: 'routed', model: 'glm-5-3', source: 'session', origin: 'memda' }, { lane: 'routed', model: 'glm-5-1-fp8', display: 'GLM 5.1 FP8', source: 'session' }, 'claude').text,
    'Native subagents: configured for GLM 5.1 FP8 (session pick)');
  assert.equal(S.sessionPickerApi.subagentLine({ kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session', origin: 'memda' }, S.SESSION_GLM_PREFS.effective, 'codex').text,
    'Native subagents: CLI default — ' + S.CODEX_PROXY_REFUSAL);
  // An absent projection (null) is unchanged too.
  assert.equal(S.sessionPickerApi.subagentLine(null, { lane: 'native', model: 'sonnet', display: '', source: 'vendor' }, 'claude').text,
    'Native subagents: CLI default');
});

test('subagent line: the Delegate detail model carries the line from view.subagentPick', () => {
  const projected = { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session' };
  const model = S.sessionPickerApi.delegateDetailModel(null, S.SESSION_GLM_PREFS, 'codex', undefined, { subagentPick: projected });
  assert.equal(model.subagents.text, 'Native subagents: CLI default — ' + S.CODEX_PROXY_REFUSAL);
  assert.equal(model.subagents.pendingRelaunch, false);
  assert.equal(model.subagents.selection, 'External workers: GLM 5.3 · effort not set · next /delegate',
    'the detail carries the /delegate selection even when the native lane refuses');
  assert.equal(model.note, 'Takes effect at the next /delegate. Running workers keep their model.',
    'the SAVED pick is routed, so the note speaks for the /delegate lane; any pending action is its own line');
  // No view at all degrades to the CLI default, never throws.
  const bare = S.sessionPickerApi.delegateDetailModel(null, S.VENDOR_PREFS, 'claude');
  assert.equal(bare.subagents.text, 'Native subagents: CLI default');
  assert.equal(bare.subagents.selection, 'Delegate selection: this session’s default native subagent');
});

test('source contract: the session payload serializer emits subagent_pick', () => {
  // Split entry: this part sits one directory below the entry, so the shared reader it calls is
  // '../../helpers/source-slice' — the entry-relative './helpers/source-slice' only resolves from
  // tests/. The argument stays repo-root-relative, exactly as readLogicalSource documents.
  const serverSource = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(serverSource, /subagent_pick: s\.subagent_pick \|\| null,/,
    'the broadcast serializer must project the launch-time subagent pick onto session.meta');
});

// Phone parity: the pick rides the session projection top-level on a phone card
// (public/m/model-sheet.js reads card.lead_route || card.meta.lead_route) but under `meta`
// on the desktop session. One reader must cover both shapes.
test('sessionSubagentPick: reads the desktop meta shape, the phone top-level shape, and nothing else', () => {
  const pick = { kind: 'routed', model: 'glm-5-3', source: 'session' };
  assert.deepEqual(S.sessionPickerApi.sessionSubagentPick({ meta: { subagent_pick: pick } }), pick,
    'desktop: the payload is spread into session.meta');
  assert.deepEqual(S.sessionPickerApi.sessionSubagentPick({ subagent_pick: pick }), pick,
    'phone: the /m card keeps the serializer fields top-level');
  assert.equal(S.sessionPickerApi.sessionSubagentPick(null), null);
  assert.equal(S.sessionPickerApi.sessionSubagentPick(undefined), null);
  assert.equal(S.sessionPickerApi.sessionSubagentPick({}), null, 'a session with no pick reads as null');
});

test('Delegate rows: Same as lead + native aliases first, then routed workers grouped by maker, servable by this agent only', () => {
  const nativeRows = S.CLAUDE_OPTIONS.rows.filter((r) => r.kind === 'alias');
  const built = S.sessionPickerApi.buildDelegateRows({
    agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows, catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn, leadLabel: 'Opus 5.5',
  });
  assert.equal(built.groups[0].id, 'native');
  assert.equal(built.groups[0].label, 'Native subagent (inside this Claude session)');
  assert.deepEqual(built.groups[0].rows.map((r) => r.data.model), ['', 'opus', 'sonnet', 'haiku']);
  assert.equal(built.groups[0].rows[0].data.lane, 'inherit');
  const sonnet = built.groups[0].rows.find((r) => r.data.model === 'sonnet');
  assert.ok(sonnet.badges.some((b) => b.text === 'Vendor default'), 'the vendor-default rung is badged');
  assert.equal(sonnet.current, true, 'the effective pref is the current row');
  const routed = built.groups.slice(1);
  assert.deepEqual(routed.map((g) => g.label), ['Routed worker \u00b7 Kimi', 'Routed worker \u00b7 Z.ai'], 'makers follow the Memda picker order (Kimi/Moonshot ranks before Z.ai)');
  const labels = routed.flatMap((g) => g.rows.map((r) => r.label));
  assert.deepEqual(labels.sort(), ['GLM 5.3', 'Kimi K2']);
  const glm = routed.flatMap((g) => g.rows).find((r) => r.label === 'GLM 5.3');
  assert.deepEqual({ lane: glm.data.lane, model: glm.data.model, route_id: glm.data.route_id, identity_id: glm.data.identity_id, display: glm.data.display }, S.GLM_ROUTED, 'a routed pick carries lane, the route-specific model id, the route and the identity');
  assert.equal(glm.data.routes.length, 1, 'the row data carries the catalog routes list for the pane');
  assert.equal(glm.data.route_count, 10);
  assert.deepEqual(glm.badges.map((b) => b.text), ['Portkey · p-portkey'], 'the label carries no count');
  assert.deepEqual(glm.badges.map((b) => b.suffix), ['▾ 10'], 'the count rides in its own non-shrinking suffix box');
  assert.equal(glm.badges[0].ariaLabel, 'Portkey · p-portkey — 10 routes', 'the accessible name keeps the whole chip');
  assert.deepEqual(glm.badges.map((b) => b.tone), ['route']);
  assert.equal(glm.badges[0].title, 'p-portkey');
  assert.equal(glm.badges[0].action, 'routes', 'more than one route: the chip opens the pane');
  assert.match(built.footer, /2 routed worker models · 2 hidden: 1 native API only · 1 not for Claude/);
  // Codex: the OpenAI-responses route serves Codex, the anthropic-only route does not.
  const codex = S.sessionPickerApi.buildDelegateRows({ agent: 'codex', prefs: { effective: { lane: 'native', model: 'gpt-5.6-terra', source: 'vendor' }, ladder: [{ rung: 'vendor', value: { lane: 'native', model: 'gpt-5.6-terra' } }] }, nativeRows: S.CODEX_OPTIONS.rows, catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn });
  assert.deepEqual(codex.groups.slice(1).flatMap((g) => g.rows.map((r) => r.label)).sort(), ['GLM 5.3', 'GPT-5.6 Terra', 'Kimi K2']);
  assert.equal(codex.footer, '3 routed worker models · 1 hidden: 1 native API only', 'the Codex footer names the reason too');
  const none = S.sessionPickerApi.buildDelegateRows({ agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows: [], catalog: null, catalogError: 'down', servableAgents: S.servableAgentsFn });
  assert.equal(none.groups.length, 1, 'no catalog: only the native group');
  assert.match(none.footer, /Routed worker models unavailable \(down\)/);
});

test('delegate route presentation factory preserves the picker public helpers', () => {
  const presentation = S.codingSessionModelPresentation.createDelegateRoutePresentation(S.sessionPickerApi.agentLabel);
  assert.deepEqual(presentation.HIDDEN_REASON_LABELS, S.sessionPickerApi.HIDDEN_REASON_LABELS);
  for (const providerId of ['', 'portkey-team-modal', 'zai-default', 'zai-auto', 'portkey-a-provider-name-longer-than-24-characters']) {
    assert.equal(presentation.shortProvider(providerId), S.sessionPickerApi.shortProvider(providerId));
  }
  for (const route of [null, ...S.ROUTE_CATALOG.items[0].routes]) {
    assert.equal(presentation.routeChipLabel(route), S.sessionPickerApi.routeChipLabel(route));
  }
  const providerById = Object.fromEntries(S.WORKER_CATALOG.providers.map((provider) => [provider.id, provider]));
  providerById['p-no-url'] = { routable: false, unroutable_reason: 'no_base_url' };
  providerById['p-plain-dead'] = { routable: false };
  const reasons = [
    [{ routes: [{ provider_id: 'nope' }] }, 'provider_missing'],
    [{ route_provider_id: 'nope' }, 'provider_missing'],
    [S.WORKER_CATALOG.items[3], 'native_wire_only'],
    [{ routes: [{ provider_id: 'p-no-url' }] }, 'no_base_url'],
    [{ routes: [{ provider_id: 'p-plain-dead' }] }, 'projection_error'],
    [S.WORKER_CATALOG.items[2], 'not_for_agent'],
  ];
  for (const [item, expected] of reasons) {
    assert.equal(presentation.hiddenReasonFor(item, 'claude', providerById, S.servableAgentsFn), expected);
    assert.equal(presentation.hiddenReasonFor(item, 'claude', providerById, S.servableAgentsFn),
      S.sessionPickerApi.hiddenReasonFor(item, 'claude', providerById, S.servableAgentsFn));
  }
  const summaries = [
    [{ no_base_url: 41, native_wire_only: 31 }, 'claude', '72 hidden: 41 no base URL · 31 native API only'],
    [{ native_wire_only: 2, no_base_url: 2, not_for_agent: 1 }, 'claude', '5 hidden: 2 native API only · 2 no base URL · 1 not for Claude'],
    [{ not_for_agent: 1 }, 'codex', '1 hidden: 1 not for Codex'],
  ];
  for (const [counts, agent, expected] of summaries) {
    assert.equal(presentation.hiddenSummary(counts, agent), expected);
    assert.equal(presentation.hiddenSummary(counts, agent), S.sessionPickerApi.hiddenSummary(counts, agent));
  }
  const labelled = S.codingSessionModelPresentation.createDelegateRoutePresentation(() => 'Supplied label');
  assert.equal(labelled.hiddenSummary({ not_for_agent: 1 }, 'claude'), '1 hidden: 1 not for Supplied label');
});

// The hidden count is grouped by the server's reason, never re-derived
// on the client. provider missing, zero hidden, ordering, and the
// per-item reason lookup itself.
test('the Delegate footer counts hidden models by the reason the server shipped', () => {
  const providerById = {};
  S.WORKER_CATALOG.providers.forEach((p) => { providerById[String(p.id)] = p; });

  // hiddenReasonFor: the first route's reason — the route the chip would have shown.
  const reasonFor = (item) => S.sessionPickerApi.hiddenReasonFor(item, 'claude', providerById, S.servableAgentsFn);
  assert.equal(reasonFor(S.WORKER_CATALOG.items[0]), 'not_for_agent', 'a present, routable provider is labelled not_for_agent — the reason is looked up from provider facts, never re-derived from upstream_apis');
  assert.equal(reasonFor(S.WORKER_CATALOG.items[3]), 'native_wire_only', 'Claude X sits on the unroutable p-dead: the server reason, not a re-derivation');
  assert.equal(reasonFor(S.WORKER_CATALOG.items[2]), 'not_for_agent', 'GPT-5.6 Terra is on a routable provider that serves Codex only');
  assert.equal(
    S.sessionPickerApi.hiddenReasonFor({ routes: [{ provider_id: 'nope' }] }, 'claude', providerById, S.servableAgentsFn),
    'provider_missing',
    'a route whose provider_id is absent from catalog.providers counts as provider missing',
  );
  assert.equal(
    S.sessionPickerApi.hiddenReasonFor({ route_provider_id: 'nope' }, 'claude', providerById, S.servableAgentsFn),
    'provider_missing',
    'an item with no routes list falls back to route_provider_id, still provider missing when absent',
  );
  const unroutableUnlabelled = { routes: [{ provider_id: 'p-plain-dead' }] };
  assert.equal(
    S.sessionPickerApi.hiddenReasonFor(unroutableUnlabelled, 'claude', { 'p-plain-dead': { routable: false } }, S.servableAgentsFn),
    'projection_error',
    'an unroutable provider that shipped no reason falls back to projection error',
  );

  // Descending count, ties by label ('native API only' before 'no base URL' at a tie).
  assert.equal(
    S.sessionPickerApi.hiddenSummary({ no_base_url: 41, native_wire_only: 31 }, 'claude'),
    '72 hidden: 41 no base URL · 31 native API only',
    'descending count order',
  );
  assert.equal(
    S.sessionPickerApi.hiddenSummary({ native_wire_only: 2, no_base_url: 2, not_for_agent: 1 }, 'claude'),
    '5 hidden: 2 native API only · 2 no base URL · 1 not for Claude',
    'ties break by label (native API only < no base URL); not_for_agent uses the agent name',
  );
  assert.equal(
    S.sessionPickerApi.hiddenSummary({ not_for_agent: 1 }, 'codex'),
    '1 hidden: 1 not for Codex',
  );

  // End-to-end: an item whose only route names an absent provider.
  const ghost = {
    providers: S.WORKER_CATALOG.providers,
    items: S.WORKER_CATALOG.items.concat([
      { catalog_id: 'zai|ghost', model_id: 'ghost', display_name: 'Ghost', provider_type: 'zai', provider_name: 'Z.ai', route_count: 1, routes: [{ provider_id: 'p-gone', model_id: 'ghost' }] },
    ]),
  };
  const withGhost = S.sessionPickerApi.buildDelegateRows({ agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows: [], catalog: ghost, servableAgents: S.servableAgentsFn });
  assert.equal(withGhost.footer, '2 routed worker models · 3 hidden: 1 native API only · 1 not for Claude · 1 provider missing', 'the ghost row counts under provider missing');

  // Zero hidden → exactly the shown count, no suffix.
  const healthy = {
    providers: [{ id: 'p-portkey', routable: true, upstream_apis: ['anthropic-messages', 'openai-chat'] }],
    items: [
      { catalog_id: 'zai|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', provider_name: 'Z.ai', route_count: 1, route_provider_id: 'p-portkey', routes: [{ provider_id: 'p-portkey', model_id: 'glm-5-3', connection_kind: 'portkey' }] },
    ],
  };
  const clean = S.sessionPickerApi.buildDelegateRows({ agent: 'claude', prefs: S.VENDOR_PREFS, nativeRows: [], catalog: healthy, servableAgents: S.servableAgentsFn });
  assert.equal(clean.footer, '1 routed worker model', 'one shown, zero hidden — no hidden suffix');
});

test('route chips label the connection kind and provider, and open the pane only when there is a choice', () => {
  assert.equal(S.sessionPickerApi.shortProvider('portkey-team-modal'), 'team-modal');
  assert.equal(S.sessionPickerApi.shortProvider('zai-default'), 'zai');
  assert.equal(S.sessionPickerApi.shortProvider('p-auto'), 'p');
  assert.equal(S.sessionPickerApi.shortProvider('provider-over-24-characters-long'), 'provider-over-24-charac…');
  assert.equal(S.sessionPickerApi.routeChipLabel({ provider_id: 'zai-default', connection_kind: 'direct' }), 'Direct · zai');
  assert.equal(S.sessionPickerApi.routeChipLabel({ provider_id: 'portkey-team-modal', connection_kind: 'portkey' }), 'Portkey · team-modal');
  const one = S.sessionPickerApi.routeChip({ route_count: 1 }, { provider_id: 'zai-default', connection_kind: 'direct' });
  assert.deepEqual(one, { text: 'Direct · zai', tone: 'route', title: 'zai-default' }, 'one route is a plain chip — no action, no count, no suffix, no aria-label');
  const many = S.sessionPickerApi.routeChip({ route_count: 2 }, { provider_id: 'portkey-team-modal', connection_kind: 'portkey' });
  assert.deepEqual(many, { text: 'Portkey · team-modal', suffix: '▾ 2', ariaLabel: 'Portkey · team-modal — 2 routes', tone: 'route', title: 'portkey-team-modal', action: 'routes' }, 'more than one route — the count is its own suffix box, never part of the ellipsized label');
  const sole = S.sessionPickerApi.routeChip({ route_count: 1 }, { provider_id: 'zai-default' });
  assert.equal(sole.action, undefined, 'a single route is the truth; there is nothing to open');
});

test('rows carry Selected / Your default badges and aria-current, and the pick-equality rule is lane-scoped', () => {
  const eq = S.sessionPickerApi.sameDelegatePick;
  assert.equal(eq({ lane: 'routed', model: 'glm-5-3', route_id: 'zai-default' }, { lane: 'routed', model: 'glm-5-3', route_id: 'zai-default' }), true);
  assert.equal(eq({ lane: 'routed', model: 'glm-5-3', route_id: 'a' }, { lane: 'routed', model: 'glm-5-3', route_id: 'b' }), false, 'a routed pick names its route');
  assert.equal(eq({ lane: 'routed', model: 'glm-5-3', route_id: 'a' }, { lane: 'routed', model: 'glm-5-3' }), false, 'a picked route is not the unpinned default');
  assert.equal(eq({ lane: 'native', model: 'sonnet' }, { lane: 'native', model: 'sonnet' }), true, 'native picks have no route');
  assert.equal(eq({ lane: 'inherit', model: '' }, { lane: 'inherit', model: '' }), true);
  assert.equal(eq(null, { lane: 'native', model: 'sonnet' }), false);
  const prefs = {
    effective: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', source: 'session' },
    ladder: [
      { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal' } },
      { rung: 'default', value: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default' } },
      { rung: 'vendor', value: null },
    ],
  };
  assert.deepEqual(S.sessionPickerApi.statusBadges({ lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal' }, prefs).map((b) => b.text), ['Selected'],
    'a row equal to the SAVED effective pick reads Selected — never “In use”, which would claim a child ran on it');
  assert.deepEqual(S.sessionPickerApi.statusBadges({ lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default' }, prefs).map((b) => b.text), ['Your default']);
  assert.deepEqual(S.sessionPickerApi.statusBadges({ lane: 'routed', model: 'kimi-k2' }, prefs), [], 'a stranger row gets no status badges');
  assert.deepEqual(S.sessionPickerApi.statusBadges({ lane: 'native', model: 'sonnet' }, {
    effective: { lane: 'native', model: 'sonnet', source: 'vendor' },
    ladder: [{ rung: 'vendor', value: { lane: 'native', model: 'sonnet' } }],
  }).map((b) => b.text), ['Selected', 'Vendor default'], 'the vendor rung is badged only on native rows');
  const built = S.sessionPickerApi.buildDelegateRows({
    agent: 'claude', prefs, nativeRows: [], catalog: S.ROUTE_CATALOG, servableAgents: S.servableAgentsFn, leadLabel: 'Opus 5.5',
  });
  const glm = built.groups.flatMap((g) => g.rows).find((r) => r.label === 'GLM 5.3');
  // The GLM 5.3 row sits on its preferred (first servable) route, which is what a stored
  // pick of that exact route marks Selected; the default rung names GLM 5.1 FP8.
  assert.deepEqual(glm.badges.map((b) => b.text), ['Portkey · team-modal', 'Selected']);
  assert.deepEqual(glm.badges.map((b) => b.suffix), ['▾ 2', undefined], 'only the route chip has a suffix');
  assert.equal(glm.ariaCurrent, true, 'the effective pick is the current row');
  const fp8 = built.groups.flatMap((g) => g.rows).find((r) => r.label === 'GLM 5.1 FP8');
  assert.deepEqual(fp8.badges.map((b) => b.text), ['Direct · zai', 'Your default']);
  assert.equal(fp8.ariaCurrent, false);
});
S.PINNED_SESSION_PREFS = {
  effective: { lane: 'routed', model: 'glm-5-3', route_id: 'zai-default', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', source: 'session' },
  ladder: [
    { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'zai-default', display: 'GLM 5.3' } },
    { rung: 'default', value: null },
    { rung: 'vendor', value: null },
  ],
};

test('a stored pick naming the item’s SECOND route builds the row on it — chip Direct · zai, Selected, aria-current, and a pinned detail line', () => {
  const prefs = S.PINNED_SESSION_PREFS;
  const glm = makeOpencode.glmRowFrom(prefs);
  assert.equal(glm.data.route_id, 'zai-default', 'the row is built on the route the pick names, not the preferred one');
  assert.equal(glm.data.model, 'glm-5-3');
  assert.deepEqual(glm.badges.map((b) => b.text), ['Direct · zai', 'Selected']);
  assert.deepEqual(glm.badges.map((b) => b.suffix), ['▾ 2', undefined]);
  assert.equal(glm.ariaCurrent, true);
  assert.equal(glm.current, true);
  const model = S.sessionPickerApi.delegateDetailModel(glm, prefs, 'claude', undefined, { routePane: { key: null }, catalogItems: S.ROUTE_CATALOG.items });
  assert.equal(model.route, 'zai-default');
  assert.equal(model.afterApply, null, 'the row equals the effective pick, so there is no After apply line');
});

test('(end to end): the row built on the pinned route renders a Route line that says pinned, not preferred', async () => {
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    catalog: S.ROUTE_CATALOG,
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: S.CLAUDE_OPTIONS }),
      'GET /api/models/delegate-prefs': () => ({ body: S.PINNED_SESSION_PREFS }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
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
  // The strip says the pick is Selected; the row must agree (aria-current on the GLM row).
  assert.match(pop.byClass('ctm-delegate-strip')[0].textContent, /Selected: GLM 5\.3 \(session pick\)/);
  const glmOption = pop.byRole('option').find((o) => o.textContent.includes('GLM 5.3'));
  assert.equal(glmOption.getAttribute('aria-current'), 'true', 'the row built on the pinned route is the in-use row');
  // In situ: the count is a separate, non-shrinking node — the label text never carries it.
  const pinnedChip = glmOption.byClass('memda-model-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.equal(pinnedChip.className, 'memda-model-tag route has-suffix');
  assert.equal(pinnedChip.children.length, 2, 'exactly a label box and a suffix box');
  assert.equal(pinnedChip.children[0].className, 'memda-model-tag-label');
  assert.equal(pinnedChip.children[0].textContent, 'Direct · zai', 'the label names the pinned route');
  assert.equal(pinnedChip.children[1].className, 'memda-model-tag-suffix');
  assert.equal(pinnedChip.children[1].textContent, '▾ 2', 'the count is its own box, outside the ellipsis');
  assert.equal(pinnedChip.getAttribute('aria-label'), 'Direct · zai — 2 routes');
  assert.match(pop.byClass('memda-model-config')[0].textContent, /Route: Direct · zai · pinned of 2 · change/, 'the chosen route over the preferred one is pinned, and the line says so');
});

test('the preferred route keeps today’s row; a foreign route_id or a default-rung pin falls back as documented', () => {
  // effective names the preferred route: the row is unchanged from today.
  const preferred = makeOpencode.glmRowFrom({
    effective: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', display: 'GLM 5.3', source: 'session' },
    ladder: [{ rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', display: 'GLM 5.3' } }, { rung: 'default', value: null }, { rung: 'vendor', value: null }],
  });
  assert.equal(preferred.data.route_id, 'portkey-team-modal');
  assert.deepEqual(preferred.badges.map((b) => b.text), ['Portkey · team-modal', 'Selected']);
  assert.deepEqual(preferred.badges.map((b) => b.suffix), ['▾ 2', undefined]);
  // effective names a route that is not one of the item's routes: fall back to the preferred
  // route (the strip, not the row, says route gone — covered by end to end).
  const foreign = makeOpencode.glmRowFrom({
    effective: { lane: 'routed', model: 'glm-5-3', route_id: 'pool-gone', display: 'GLM 5.3', source: 'session' },
    ladder: [{ rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'pool-gone', display: 'GLM 5.3' } }, { rung: 'default', value: null }, { rung: 'vendor', value: null }],
  });
  assert.equal(foreign.data.route_id, 'portkey-team-modal', 'a pick that names no route of this item falls back to the preferred route');
  assert.equal(foreign.badges.some((b) => b.text === 'Selected'), false, 'and carries no Selected badge');
  // Only the default rung names zai-default (effective is a native pick): the row is built on
  // the default rung's route and carries Your default but not Selected.
  const defaultRungOnly = makeOpencode.glmRowFrom({
    effective: { lane: 'native', model: 'sonnet', source: 'vendor' },
    ladder: [
      { rung: 'session', value: null },
      { rung: 'default', value: { lane: 'routed', model: 'glm-5-3', route_id: 'zai-default', display: 'GLM 5.3' } },
      { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } },
    ],
  });
  assert.equal(defaultRungOnly.data.route_id, 'zai-default', 'the default rung names the route this row will PUT');
  assert.deepEqual(defaultRungOnly.badges.map((b) => b.text), ['Direct · zai', 'Your default']);
  assert.deepEqual(defaultRungOnly.badges.map((b) => b.suffix), ['▾ 2', undefined]);
  assert.equal(defaultRungOnly.ariaCurrent, false);
});

test('a pinned candidate whose route exists but is not servable for this agent is ignored', () => {
  const codexOnlyZai = {
    providers: [
      { id: 'portkey-team-modal', routable: true, upstream_apis: ['anthropic-messages'] },
      { id: 'zai-default', routable: true, upstream_apis: ['openai-responses'] },
    ],
    items: S.ROUTE_CATALOG.items,
  };
  const prefs = {
    effective: { lane: 'routed', model: 'glm-5-3', route_id: 'zai-default', display: 'GLM 5.3', source: 'session' },
    ladder: [{ rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'zai-default', display: 'GLM 5.3' } }, { rung: 'default', value: null }, { rung: 'vendor', value: null }],
  };
  const glm = makeOpencode.glmRowFrom(prefs, codexOnlyZai);
  assert.equal(glm.data.route_id, 'portkey-team-modal', 'zai-default serves Codex only, so a Claude lead ignores the pinned candidate');
  assert.equal(glm.badges.some((b) => b.text === 'Selected'), false, 'the row on the preferred route is not the pick: no Selected badge');
});

test('route facts say preferred, no key, circuit health and servability in words', () => {
  const facts = S.sessionPickerApi.routeFacts;
  assert.deepEqual(facts({ has_key: true }, 0, { circuit: 'closed', servable: ['openai-chat'] }, 'claude'), ['preferred'], 'a healthy preferred route with a key says only: preferred');
  assert.deepEqual(facts({ has_key: true }, 1, { circuit: 'closed', servable: ['anthropic-messages'] }, 'claude'), [], 'a healthy non-preferred route with a key: no facts');
  assert.deepEqual(facts({ has_key: false }, 1, { circuit: 'closed', servable: ['anthropic-messages'] }, 'claude'), ['no key'], 'the facts stop at what the catalog row itself says when health is fine');
  assert.deepEqual(facts({ has_key: true }, 0, null, 'claude'), ['preferred'], 'health not loaded yet: only the catalog facts');
  assert.deepEqual(facts({ has_key: false }, 0, null, 'claude'), ['preferred', 'no key']);
  assert.deepEqual(facts({ has_key: true }, 0, { circuit: 'open' }, 'claude'), ['preferred', 'circuit open']);
  assert.deepEqual(facts({ has_key: true }, 1, { circuit: 'half-open' }, 'claude'), ['half-open']);
  assert.deepEqual(facts({ has_key: true }, 1, { circuit: 'closed', servable: ['openai-responses'] }, 'claude'), ['not for Claude'], 'a route that does not serve this lead agent is a fact, not a hidden row');
  assert.deepEqual(facts({ has_key: true }, 1, { circuit: 'closed', servable: ['claude'] }, 'claude'), ['not for Claude'], 'servable lists upstream APIs, never agent names');
});

test('a stored routed pick whose route names no catalog route is route-gone, client-side', () => {
  const items = S.ROUTE_CATALOG.items;
  assert.equal(S.sessionPickerApi.routeGone({ lane: 'routed', model: 'glm-5-3', route_id: 'zai-default' }, items), false, 'a live route_id');
  assert.equal(S.sessionPickerApi.routeGone({ lane: 'routed', model: 'glm-5-3', route_id: 'pool-gone' }, items), true, 'the pinned pool is gone from the catalog');
  assert.equal(S.sessionPickerApi.routeGone({ lane: 'routed', model: 'glm-5-3' }, items), false, 'no pinned route: Memda re-routes, never gone');
  assert.equal(S.sessionPickerApi.routeGone({ lane: 'native', model: 'sonnet', route_id: 'pool-gone' }, items), false, 'native picks have no route');
  assert.equal(S.sessionPickerApi.routeGone(null, items), false);
  assert.equal(S.sessionPickerApi.routeGone({ lane: 'routed', model: 'glm-5-3', route_id: 'pool-gone' }, null), false, 'catalog unavailable: unknown is not gone');
  assert.equal(S.sessionPickerApi.routeGone({ lane: 'routed', model: 'glm-5-3', route_id: 'pool-gone' }, []), true, 'an empty but loaded catalog has no such route');
});

test('the detail says Now, After apply, and route gone in the picker’s own words', () => {
  const labelFor = (id) => ({ 'glm-5-3': 'GLM 5.3', 'glm-5-1-fp8': 'GLM 5.1 FP8', sonnet: 'Sonnet' })[id] || id;
  const glmRow = { key: 'r:zai|glm-5-3-inc', data: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', route_count: 2, routes: S.ROUTE_CATALOG.items[0].routes } };
  const prefs = {
    effective: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', display: 'GLM 5.1 FP8', source: 'default' },
    ladder: [
      { rung: 'session', value: null },
      { rung: 'default', value: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', display: 'GLM 5.1 FP8' } },
      { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } },
    ],
  };
  const model = S.sessionPickerApi.delegateDetailModel(glmRow, prefs, 'claude', labelFor, { draftEffort: 'high', routePane: { key: 'other' }, catalogItems: S.ROUTE_CATALOG.items });
  assert.equal(model.now, 'GLM 5.1 FP8 (your default)');
  assert.equal(model.nowGone, false);
  assert.equal(model.afterApply, 'GLM 5.3 · high (session pick)', 'the selected row with the draft effort is what applying will change to');
  assert.equal(model.routes, null, 'the pane is closed: no route pane in the model');
  assert.equal(model.route, 'portkey-team-modal');
  // The effective pick is route-gone: the Now line says so, and so does the model.
  const gone = S.sessionPickerApi.delegateDetailModel(glmRow, { ...prefs, effective: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'pool-gone', display: 'GLM 5.1 FP8', source: 'default' } }, 'claude', labelFor, { draftEffort: '', routePane: { key: 'other' }, catalogItems: S.ROUTE_CATALOG.items });
  assert.equal(gone.now, 'GLM 5.1 FP8 (your default) · route gone');
  assert.equal(gone.nowGone, true);
  // Catalog unavailable (Memda down): the same pick is NOT gone — unknown ≠ gone.
  const unknown = S.sessionPickerApi.delegateDetailModel(glmRow, { ...prefs, effective: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'pool-gone', display: 'GLM 5.1 FP8', source: 'default' } }, 'claude', labelFor, { draftEffort: '', routePane: { key: 'other' }, catalogItems: null });
  assert.equal(unknown.now, 'GLM 5.1 FP8 (your default)');
  assert.equal(unknown.nowGone, false, 'no catalog: the pane cannot tell, so it does not say gone');
  // The row IS the saved pick, but the DRAFT effort differs from the saved effort
  // so the preview still appears — an effort-only change is a real change. Row SELECTION keeps
  // identity equality (sameDelegatePick); only the preview compares the draft independently.
  const same = S.sessionPickerApi.delegateDetailModel(fp8RowFor(), prefs, 'claude', labelFor, { draftEffort: 'high', routePane: { key: 'other' }, catalogItems: S.ROUTE_CATALOG.items });
  assert.equal(same.afterApply, 'GLM 5.1 FP8 · high (session pick)', 'an effort-only draft previews on the row that is already the pick');
  assert.equal(same.now, 'GLM 5.1 FP8 (your default)', 'the Selected line still describes the SAVED pick, not the draft');
  const sameEffort = S.sessionPickerApi.delegateDetailModel(fp8RowFor(), prefs, 'claude', labelFor, { draftEffort: '', routePane: { key: 'other' }, catalogItems: S.ROUTE_CATALOG.items });
  assert.equal(sameEffort.afterApply, null, 'the saved pick at its saved (unset) effort previews nothing');
  const savedEffortPrefs = {
    effective: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', display: 'GLM 5.1 FP8', source: 'default', effort: 'low' },
    ladder: prefs.ladder,
  };
  assert.equal(S.sessionPickerApi.delegateDetailModel(fp8RowFor(), savedEffortPrefs, 'claude', labelFor, { draftEffort: 'low', routePane: { key: 'other' }, catalogItems: S.ROUTE_CATALOG.items }).afterApply, null,
    'the draft effort equal to the saved effort previews nothing');
  assert.equal(S.sessionPickerApi.delegateDetailModel(fp8RowFor(), savedEffortPrefs, 'claude', labelFor, { draftEffort: 'xhigh', routePane: { key: 'other' }, catalogItems: S.ROUTE_CATALOG.items }).afterApply, 'GLM 5.1 FP8 · xhigh (session pick)',
    'a draft effort above the saved one previews it');
  function fp8RowFor() { return { key: 'r:zai|glm-5-1-fp8', data: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', identity_id: 'zai/glm-5.1-fp8', display: 'GLM 5.1 FP8', route_count: 1, routes: S.ROUTE_CATALOG.items[1].routes } }; }
});

// An ABSENT draft is not an empty draft. A caller that passes no draft means "untouched", so the
// row that already IS the saved pick previews nothing — even when that pick carries a saved effort. An
// explicit '' is a deliberate clear and does preview. Neither ever fills launch metadata.
test('an absent draft previews nothing on the saved row, while an explicit empty effort previews a clear', () => {
  const labelFor = (id) => ({ 'glm-5-1-fp8': 'GLM 5.1 FP8' }[id] || id);
  const row = { key: 'r:zai|glm-5-1-fp8', data: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', identity_id: 'zai/glm-5.1-fp8', display: 'GLM 5.1 FP8', route_count: 1, routes: [{ provider_id: 'zai-default', model_id: 'glm-5-1-fp8', connection_kind: 'direct' }] } };
  const prefs = {
    effective: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', display: 'GLM 5.1 FP8', source: 'session', effort: 'high' },
    ladder: [
      { rung: 'session', value: { lane: 'routed', model: 'glm-5-1-fp8', route_id: 'zai-default', display: 'GLM 5.1 FP8' } },
      { rung: 'default', value: null },
      { rung: 'vendor', value: null },
    ],
  };
  assert.equal(S.sessionPickerApi.delegateDetailModel(row, prefs, 'claude', labelFor).afterApply, null,
    'no view at all: the saved row previews nothing');
  assert.equal(S.sessionPickerApi.delegateDetailModel(row, prefs, 'claude', labelFor, { catalogItems: null }).afterApply, null,
    'a view without a draft effort is still untouched');
  assert.equal(S.sessionPickerApi.delegateDetailModel(row, prefs, 'claude', labelFor, { draftEffort: 'high' }).afterApply, null,
    'a draft equal to the saved effort previews nothing');
  assert.equal(S.sessionPickerApi.delegateDetailModel(row, prefs, 'claude', labelFor, { draftEffort: '' }).afterApply, 'GLM 5.1 FP8 (session pick)',
    'an explicit empty draft previews clearing the effort');
  // The draft never becomes launch metadata: the /delegate selection reports the SAVED effort.
  const line = S.sessionPickerApi.subagentLine(null, prefs.effective, 'claude', labelFor);
  assert.equal(line.selection, 'External workers: GLM 5.1 FP8 · high · next /delegate');
  assert.equal(line.effortNote, null, 'no applied pick, so no launch-effort claim is made');
});

test('the open pane model carries one radio per route with health facts, and its loading/error states', () => {
  const glmRow = { key: 'r:zai|glm-5-3-inc', data: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', route_count: 2, routes: S.ROUTE_CATALOG.items[0].routes } };
  const prefs = { effective: null, ladder: [] };
  // Health still loading: only the catalog facts; the pane says so.
  const loading = S.sessionPickerApi.delegateDetailModel(glmRow, prefs, 'claude', undefined, { draftEffort: '', routePane: { key: 'r:zai|glm-5-3-inc', loading: true }, catalogItems: [] });
  assert.equal(loading.routes.loading, true);
  assert.deepEqual(loading.routes.items.map((i) => [i.label, i.facts, i.selected]), [
    ['Portkey · team-modal', ['preferred'], true],
    ['Direct · zai', ['no key'], false],
  ], 'health not fetched yet: preferred and key facts only, the pinned route selected');
  assert.deepEqual(loading.routes.items.map((i) => i.disabled), [false, false]);
  // A rejected identity read: the pane keeps the rows and states why there is no health.
  const failed = S.sessionPickerApi.delegateDetailModel(glmRow, prefs, 'claude', undefined, { draftEffort: '', routePane: { key: 'r:zai|glm-5-3-inc', error: 'HTTP 503' }, catalogItems: [] });
  assert.equal(failed.routes.error, 'HTTP 503');
  assert.equal(failed.routes.loading, false);
  // A route that does not serve this agent is disabled, not hidden.
  const identity = { routes: [
    { provider_id: 'portkey-team-modal', circuit: 'closed', servable: ['openai-chat'] },
    { provider_id: 'zai-default', circuit: 'closed', servable: ['openai-responses'] },
  ] };
  const withHealth = S.sessionPickerApi.delegateDetailModel(glmRow, prefs, 'claude', undefined, { draftEffort: '', routePane: { key: 'r:zai|glm-5-3-inc', identity }, catalogItems: [] });
  assert.deepEqual(withHealth.routes.items.map((i) => [i.facts, i.disabled]), [
    [['preferred'], false],
    [['no key', 'not for Claude'], true],
  ]);
  // The pane belongs to one row: a pane opened for another row never leaks into this one.
  const other = S.sessionPickerApi.delegateDetailModel(glmRow, prefs, 'claude', undefined, { draftEffort: '', routePane: { key: 'r:other', identity }, catalogItems: [] });
  assert.equal(other.routes, null);
});

test('request decoration and toasts use the documented texts; settled requests decorate nothing', () => {
  const label = (id) => ({ 'claude-sonnet-5': 'Sonnet 5' })[id] || id;
  const req = (state, extra = {}) => ({ id: 'r1', agent: 'claude', model_id: 'claude-sonnet-5', state, ...extra });
  assert.deepEqual(S.sessionPickerApi.requestDecoration(req('queued'), label).text, 'next: Sonnet 5 (when idle)');
  assert.equal(S.sessionPickerApi.requestDecoration(req('queued'), label).cancellable, true);
  assert.equal(S.sessionPickerApi.requestDecoration(req('relaunching'), label).text, '→ Sonnet 5 · restarting…');
  const awaiting = S.sessionPickerApi.requestDecoration(req('awaiting_turn'), label);
  assert.equal(awaiting.text, 'Sonnet 5 · confirms on next turn');
  assert.equal(awaiting.dim, true);
  for (const settled of ['applied', 'failed', 'cancelled']) assert.equal(S.sessionPickerApi.requestDecoration(req(settled), label), null, settled);
  assert.equal(S.sessionPickerApi.requestDecoration(null, label), null);
  assert.equal(S.sessionPickerApi.requestToast(req('awaiting_turn'), label).message, 'Claude is running Sonnet 5. The next completed root turn will confirm the model.');
  const failed = S.sessionPickerApi.requestToast(req('failed', { detail: 'the first turn after the restart ran on Opus, not Sonnet' }), label);
  assert.equal(failed.type, 'error');
  assert.match(failed.message, /Could not switch the lead to Sonnet 5: the first turn after the restart ran on Opus/);
  assert.equal(S.sessionPickerApi.requestToast(req('applied'), label).type, 'success');
  assert.equal(S.sessionPickerApi.requestToast(req('applied', { reason: 'default_write_failed', detail: 'default not saved' }), label).type, 'warning');
  assert.equal(S.sessionPickerApi.requestToast(req('queued'), label), null);
  assert.equal(S.sessionPickerApi.delegateTooltip({ lane: 'native', model: 'sonnet', source: 'vendor' }),
    'Delegate: Sonnet · source: vendor default. /delegate without a model name uses this.');
  assert.equal(S.sessionPickerApi.delegateTooltip({ lane: 'routed', model: 'glm-5-3', display: 'GLM 5.3', source: 'session' }),
    'Delegate: GLM 5.3 · source: session pick. /delegate without a model name uses this.');
  assert.match(S.sessionPickerApi.delegateTooltip({ lane: 'native', model: 'x', source: 'default' }), /source: your default\./);
});

test('shared transition phases preserve source truth until launch and distinguish target from confirmation', () => {
  const phase = S.codingSessionModelPresentation.requestTransitionPresentation;
  assert.equal(typeof phase, 'function');
  const label = (id) => 'model<' + id + '>';
  const base = { model_id: 'arbitrary-target', agent: 'custom-harness', state: 'awaiting_turn' };
  for (const name of ['preparing', 'compacting', 'verified']) {
    const request = { ...base, phase: name };
    const transition = phase(request, label);
    assert.equal(transition.phase, name);
    assert.equal(transition.headline, 'source', name + ' does not make the target look applied');
    assert.equal(transition.targetLabel, 'model<arbitrary-target>');
    assert.equal(S.sessionPickerApi.leadPresentation('source-model', request).modelId, 'source-model');
  }
  const handingOff = phase({ ...base, phase: 'handing_off' }, label);
  assert.equal(handingOff.headline, 'source', 'hand-off is not proof that target launch succeeded');
  const awaiting = phase({ ...base, phase: 'awaiting_turn' }, label);
  assert.equal(awaiting.headline, 'target-pending');
  assert.equal(awaiting.cancellable, false);
  assert.equal(S.sessionPickerApi.leadPresentation('source-model', { ...base, phase: 'awaiting_turn' }).modelId, 'arbitrary-target');
  const committed = phase({ ...base, phase: 'committed', state: 'applied' }, label);
  assert.equal(committed.headline, 'target-confirmed');
  assert.equal(S.sessionPickerApi.leadPresentation('source-model', { ...base, phase: 'committed', state: 'applied' }).modelId, 'source-model', 'the committed request does not outlive model-ledger truth');
  for (const name of ['failed', 'cancelled', 'recovering']) {
    const request = { ...base, phase: name };
    assert.equal(phase(request, label).headline, 'source', name + ' never confirms the requested target');
    assert.equal(S.sessionPickerApi.leadPresentation('source-model', request).modelId, 'source-model');
  }
  assert.equal(phase({ ...base, state: 'queued' }, label).phase, 'queued', 'legacy state remains supported');
  assert.equal(phase({ ...base, state: 'relaunching' }, label).phase, 'relaunching', 'legacy relaunch state remains supported');
  assert.equal(phase({ ...base, state: 'awaiting_turn', phase: undefined }, label).headline, 'target-pending');
  assert.equal(phase({ ...base, state: 'applied' }, label).headline, 'target-confirmed', 'legacy applied remains a successful request outcome');
  assert.equal(phase({ ...base, phase: 'recovering', state: 'applied' }, label).headline, 'source', 'an explicit recovery phase overrides stale applied state');
  assert.equal(S.sessionPickerApi.leadPresentation('new-cli-model', { ...base, state: 'applied' }).modelId, 'new-cli-model', 'a terminal request cannot override a newer observed CLI model');
  assert.equal(phase({ ...base, phase: 'queued', can_cancel: true }, label).cancellable, true);
  assert.equal(phase({ ...base, phase: 'preparing', can_cancel: false }, label).cancellable, false);
  assert.equal(phase({ ...base, phase: 'queued', cancellable: false }, label).cancellable, false, 'server cancellation permission overrides the legacy state default');
  assert.equal(phase({ ...base, phase: 'queued', cancellable: true }, label).cancellable, true);
  assert.equal(phase({ ...base, phase: 'awaiting_turn', cancellable: true }, label).cancellable, true, 'the server can permit cancellation after launch');
  assert.equal(S.sessionPickerApi.requestToast({ ...base, phase: 'recovering', state: 'applied' }, label).type, 'warning', 'an explicit recovery phase overrides a stale applied state');
  const refused = S.sessionPickerApi.requestToast({ ...base, phase: 'failed', reason: 'lead_source_changed' }, label);
  assert.equal(refused.type, 'error');
  assert.match(refused.message, /source session changed/i);
  const sanitized = S.sessionPickerApi.requestToast({ ...base, phase: 'failed', detail: 'Stopped; token=abc123' }, label);
  assert.equal(sanitized.message.includes('abc123'), false, 'server detail cannot expose credential-shaped values');
});

test('a relaunched lead shows the selected model while the previous turn remains separately identified', () => {
  const request = { state: 'awaiting_turn', model_id: 'sonnet', agent: 'claude', effort_only: false };
  const presentation = S.sessionPickerApi.leadPresentation('claude-fable-5-1', request);
  assert.deepEqual(presentation, {
    modelId: 'sonnet', observedModelId: 'claude-fable-5-1', state: 'awaiting_turn',
  });
  const options = { ...S.CLAUDE_OPTIONS, rows: S.CLAUDE_OPTIONS.rows.concat({ value: 'fable', label: 'Fable', kind: 'alias' }) };
  const rows = S.sessionPickerApi.buildLeadRows(options, 'claude-fable-5-1', request).groups.flatMap((group) => group.rows);
  const sonnet = rows.find((row) => row.data.value === 'sonnet');
  const fable = rows.find((row) => row.data.value === 'fable');
  assert.equal(sonnet.current, true);
  assert.ok(sonnet.badges.some((badge) => badge.text === 'Selected'));
  assert.equal(fable.current, false);
  assert.ok(fable.badges.some((badge) => badge.text === 'Previous'));
  assert.deepEqual(S.sessionPickerApi.leadPresentation('claude-fable-5-1', { ...request, state: 'failed' }), {
    modelId: 'claude-fable-5-1', observedModelId: 'claude-fable-5-1', state: 'observed',
  });
  assert.deepEqual(S.sessionPickerApi.leadPresentation('claude-fable-5-1', { ...request, state: 'queued' }), {
    modelId: 'claude-fable-5-1', observedModelId: 'claude-fable-5-1', state: 'observed',
  });
  assert.deepEqual(S.sessionPickerApi.leadPresentation('claude-fable-5-1', { ...request, effort_only: true }), {
    modelId: 'claude-fable-5-1', observedModelId: 'claude-fable-5-1', state: 'observed',
  });
  assert.deepEqual(S.sessionPickerApi.leadPresentation('claude-fable-5-1', {
    ...request, state: 'applied', observed_model: 'claude-sonnet-5-5', observed_source: 'transcript:turn',
  }), {
    modelId: 'claude-fable-5-1', observedModelId: 'claude-fable-5-1', state: 'observed',
  });
  assert.deepEqual(S.sessionPickerApi.leadPresentation('new-cli-model', {
    ...request, state: 'applied', model_id: 'old-request-target',
  }), { modelId: 'new-cli-model', observedModelId: 'new-cli-model', state: 'observed' }, 'a durable old applied request cannot replace a newer CLI selection');
});

test('CtmModelPicker: a disabled action renders disabled with its reason and never runs, not even on Ctrl+Enter', async () => {
  const env = makeOpencode.makeEnv();
  const { applied } = makeOpencode.openSample(env, { tab: { actions: [
    { id: 'session', label: 'Apply', primary: true },
    { id: 'session+default', label: 'Make default', disabled: true, title: 'Claude Code’s default is its own setting' },
  ] } });
  await S.settle();
  const pop = S.popoverOf(env);
  const locked = pop.all().find((n) => n.getAttribute('data-action-id') === 'session+default');
  assert.equal(locked.disabled, true);
  assert.equal(locked.title, 'Claude Code’s default is its own setting');
  assert.equal(locked.getAttribute('aria-disabled'), 'true');
  locked.listeners.find((l) => l.type === 'click').fn();
  makeOpencode.key(env.dom, S.searchOf(pop), 'Enter', { ctrlKey: true });
  await S.settle();
  assert.deepEqual(applied, [], 'neither the button nor Ctrl+Enter ran the disabled action');
  assert.ok(S.popoverOf(env), 'the picker stays open');
  // A busy spell (Apply in flight) must not re-enable it afterwards.
  makeOpencode.key(env.dom, S.searchOf(pop), 'Enter');
  await S.settle();
  assert.deepEqual(applied.map((a) => a[1]), ['session']);
});

// The page's OWN
// chip painters, sliced out of public/index.html and public/js/core/session-selectors.js and executed
// against the fixture DOM. A repaint in these tests is therefore the shipped renderer (syncSessionModelControl
// → populateModelSwitcher → CtmSessionModelPicker.sessionModelChipView → .model-chip-lead) plus the shipped
// activity-heartbeat badge painter (_applySessionTokens) — never a test-local re-implementation of them.
S.SESSION_SELECTORS_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'core', 'session-selectors.js'), 'utf8');
S.CORE_UTIL_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'core', '01-util.js'), 'utf8');
S.CHIP_PAINT_SOURCE_GROUPS = [
  [S.INDEX_HTML_SOURCE, [
    'syncSessionModelControl', 'insertSessionModelControl', 'populateModelSwitcher', '_requestModelRegistryNames',
    '_effectiveModelMeta', '_modelChipTitle', '_modelProviderGlyph', '_renderModelTokenBadge',
    '_renderModelTokenBadgeInto', '_tokenChipTitleSuffix', '_compactNum', '_tokenBreakdownLines',
    '_applySessionTokens',
  ]],
  [S.SESSION_SELECTORS_SOURCE, ['_chipLeadHost', '_findSessionModelChip']],
  [S.CORE_UTIL_SOURCE, ['_fmtCostUSD']],
];
S.CHIP_PAINT_EXPORTS = ['populateModelSwitcher', '_applySessionTokens', '_chipLeadHost', '_findSessionModelChip'];

S.readCountOf = (env, path) => env.fetchLog.filter((f) => f.path === path).length;

S.before(async () => {
  const fixture = await makeOpencode.createActualModelRootRuntime('model-catalog-shared-fixture', 1);
  S.sharedModelRootRuntime = fixture.runtime;
  S.sharedModelRootAccess = fixture.access;
});

S.after(() => {
  S.sharedModelRootRuntime?.invalidate();
  S.sharedModelRootRuntime = null;
  S.sharedModelRootAccess = null;
});

test('Root private model access is one stable facade with actual verifyCurrent', async () => {
  const root = await makeOpencode.createActualModelRootRuntime('model-facade-owner', 31);
  try {
    assert.equal(root.access, root.runtime.createAccessFacade(), 'host capture receives the same facade object');
    assert.equal(typeof root.access.verifyCurrent, 'function');
    assert.equal(await root.access.verifyCurrent(root.lease), true);
    root.runtime.invalidate();
    assert.equal(await root.access.verifyCurrent(root.lease), false, 'the actual Root scope rejects a retired lease');
  } finally {
    root.runtime.invalidate();
  }
});

test('a held delegate read from Root owner A cannot publish into same-id Root owner B', async () => {
  const rootA = await makeOpencode.createActualModelRootRuntime('model-owner-A', 11);
  const rootB = await makeOpencode.createActualModelRootRuntime('model-owner-B', 12);
  let releaseA;
  let delegateReads = 0;
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()],
    responders: {
      'GET /api/models/delegate-prefs': () => {
        delegateReads += 1;
        if (delegateReads === 1) return new Promise(resolve => { releaseA = () => resolve({ status: 200, body: {
          effective: { lane: 'native', model: 'private-A-choice', source: 'session' }, ladder: [],
        } }); });
        return { status: 200, body: {
          effective: { lane: 'native', model: 'private-B-choice', source: 'session' }, ladder: [],
        } };
      },
    },
  });
  try {
    env.Session.configureHost({ privateAccess: rootA.access });
    const pendingA = env.Session.refreshDelegate('s1');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(delegateReads, 1, 'A read reached the model endpoint before replacement');

    env.Session.configureHost({ privateAccess: rootB.access });
    const resultB = await env.Session.refreshDelegate('s1');
    assert.equal(resultB.effective.model, 'private-B-choice');
    assert.equal(delegateReads, 2, 'B performs its own read rather than sharing A inflight state');

    releaseA();
    await pendingA;
    const chip = env.Session.chipModel('s1');
    assert.equal(chip.delegate.label, 'private-B-choice');
    assert.doesNotMatch(chip.delegate.title, /private-A-choice/);
  } finally {
    rootA.runtime.invalidate();
    rootB.runtime.invalidate();
  }
});

test('a captured model session tuple remains current through a temporary missing host session row', async () => {
  const root = await makeOpencode.createActualModelRootRuntime('model-session-omission-owner', 13);
  let releaseRead;
  const env = makeOpencode.makeChipEnv({
    sessions: [S.claudeSession()], privateAccess: root.access,
    responders: { 'GET /api/models/delegate-prefs': () => new Promise(resolve => {
      releaseRead = () => resolve({ body: { effective: { lane: 'native', model: 'captured-choice', source: 'session' }, ladder: [] } });
    }) },
  });
  try {
    const pending = env.Session.refreshDelegate('s1');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof releaseRead, 'function', 'the owner-bound delegate read started before the session snapshot gap');
    env.sandbox.state.sessions.delete('s1');
    releaseRead();
    const result = await pending;
    assert.equal(result.effective?.model, 'captured-choice', 'a temporarily absent row does not revoke the captured CTM session/agent tuple');
  } finally { root.runtime.invalidate(); }
});

test('a held session-plus-default delegate write from A cannot issue B default write or refresh', async () => {
  const rootA = await makeOpencode.createActualModelRootRuntime('model-action-owner-A', 21);
  const rootB = await makeOpencode.createActualModelRootRuntime('model-action-owner-B', 22);
  let releaseSessionWrite;
  let defaultWrites = 0;
  let delegateReads = 0;
  const env = makeOpencode.makeChipEnv({
    sessions: [{ id: 's1', agentType: 'codex', meta: { model_id: 'gpt-5.6-terra' } }],
    responders: {
      'PUT /api/models/delegate-prefs': record => {
        if (record.body.scope_key === 'session:s1') return new Promise(resolve => {
          releaseSessionWrite = () => resolve({ status: 200, body: { ok: true } });
        });
        if (record.body.scope_key === 'default:codex') defaultWrites += 1;
        return { status: 200, body: { ok: true } };
      },
      'GET /api/models/delegate-prefs': () => {
        delegateReads += 1;
        return { status: 200, body: { effective: { lane: 'native', model: 'gpt-5.6-terra', source: 'session' }, ladder: [] } };
      },
    },
  });
  try {
    env.Session.configureHost({ privateAccess: rootA.access });
    const delegateTab = env.Session.buildTabs('s1', 'codex').tabs.find(tab => tab.id === 'delegate');
    const row = { key: 'native:sonnet', label: 'Sonnet', data: { lane: 'native', model: 'sonnet', display: 'Sonnet' } };
    delegateTab.detail(row);
    const pending = delegateTab.onApply(row, 'session+default');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof releaseSessionWrite, 'function', 'A session write is in flight');

    env.Session.configureHost({ privateAccess: rootB.access });
    releaseSessionWrite();
    await pending;
    assert.equal(defaultWrites, 0, 'the follow-up default write is not dispatched using B transport');
    assert.equal(delegateReads, 0, 'A completion cannot refresh B delegate state');
  } finally {
    rootA.runtime.invalidate();
    rootB.runtime.invalidate();
  }
});

// The one chip's parts: control = [ chip(.model-chip-lead only), request note, usage arrow ].
S.leadSpanOf = (control) => control.children[0].byClass('model-chip-lead')[0];
// The delegate model is no longer a chip span: it rides the chip's tooltip (the hover / screen-reader text).
S.delegateTipOf = (control) => control.children[0].title;
S.roleTabs = (pop) => pop.byRole('tab');
S.roleTab = (pop, name) => S.roleTabs(pop).find((t) => t.textContent.includes(name));
S.clickNode = (n) => n.listeners.find((l) => l.type === 'click').fn();
S.effortButtons = (pop) => pop.byClass('memda-model-effort-choice');
S.selectedEffort = (pop) => S.effortButtons(pop).filter((b) => b.classList.contains('selected')).map((b) => b.dataset.effort);
S.claudeSession = (over = {}) => ({ id: 's1', agentType: 'claude', meta: { model_id: 'claude-opus-5' }, ...over });