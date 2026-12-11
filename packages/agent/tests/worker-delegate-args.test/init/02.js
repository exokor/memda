'use strict';
const S = require('../state');
const pidentityRow = require('../parts/01-identity-row');
const test = require('node:test');
const assert = require('node:assert/strict');



// An OpenCode
// lead is a live lead, so its harness and its applied pick are described through this same
// sanitizer. `opencode` is NOT a requestable worker harness, so the harness comparison cannot be
// made -- the refusal that survives is the PIN conflict (the existing native_selection_requires_relaunch),
// never an unfixable-by-relaunch harness error.
test('nativeLaunchConstraints/checkNativeDelegateSelection: an OpenCode lead is represented, and its pin conflicts are model_pinned', () => {
  const opencodeLaunch = { state: 'known', agent: 'opencode', kind: 'native', model: 'model-a', effort: null };
  assert.deepEqual(S.nativeLaunchConstraints(opencodeLaunch), opencodeLaunch);
  assert.deepEqual(S.nativeLaunchConstraints({ state: 'unknown', agent: 'opencode' }), { state: 'unknown', agent: 'opencode' });
  assert.deepEqual(S.nativeLaunchConstraints({ state: 'known', agent: 'opencode', kind: 'none', model: 'm' }),
    { state: 'unknown', agent: 'opencode' });

  // A DIFFERENT saved pick under a pinned native opencode launch is the existing pin refusal --
  // exactly the Claude shape, with no harness mismatch (the tool cannot request `opencode`).
  const conflict = S.checkNativeDelegateSelection({
    launch: opencodeLaunch, resolved: { model: 'model-b', source: 'session' }, agent: 'claude', effort: '',
  });
  assert.equal(conflict.ok, false);
  assert.deepEqual(conflict.refusal, {
    error: 'native_selection_requires_relaunch',
    requested_model: 'model-b',
    configured_model: 'model-a',
    reason: 'model_pinned',
    next_step: S.RELAUNCH_NEXT_STEP,
  });
  // The matching pick resolves, still describing the opencode harness and the pin.
  const matched = S.checkNativeDelegateSelection({
    launch: opencodeLaunch, resolved: { model: 'model-a', source: 'session' }, agent: 'claude', effort: '',
  });
  assert.equal(matched.ok, true);
  assert.deepEqual(matched.constraints, opencodeLaunch);
  // An UNKNOWN opencode pin refuses nothing on harness either (harness claims are only made when
  // the request could name the lead's own harness -- opencode is not one).
  const unknownPin = S.checkNativeDelegateSelection({
    launch: { state: 'unknown', agent: 'opencode' }, resolved: { model: 'model-b', source: 'session' }, agent: 'claude', effort: '',
  });
  assert.equal(unknownPin.ok, true);
  assert.deepEqual(unknownPin.constraints, { state: 'unknown', agent: 'opencode' });
});

// A DeepSeek Harness lead delegates through ROUTED workers only. CTM cannot
// pin the model of dsh's own sub-agent tool, so EVERY native answer for it is the typed mismatch
// refusal -- never a Claude sub-agent model, never a silent fallback, and never a pin conflict that
// a relaunch could fix.
test('checkNativeDelegateSelection: a DeepSeek Harness lead refuses any native answer with native_delegate_harness_mismatch', () => {
  const dshLaunch = { state: 'known', agent: 'dsh', kind: 'native', model: 'sonnet', effort: null };
  assert.deepEqual(S.nativeLaunchConstraints(dshLaunch), dshLaunch, 'the dsh harness is a recognized lead harness');
  assert.deepEqual(S.nativeLaunchConstraints({ state: 'unknown', agent: 'dsh' }), { state: 'unknown', agent: 'dsh' });

  // A native answer for a dsh lead is refused whatever the call asked for (its own default Claude
  // model included) -- the refusal is the LEAD's harness, not a conflict with the request.
  const refused = S.checkNativeDelegateSelection({
    launch: dshLaunch, resolved: { model: 'sonnet', source: 'default' }, agent: 'claude', effort: '',
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.refusal.error, 'native_delegate_harness_mismatch');
  assert.equal(refused.refusal.reason, 'lead_routed_only');
  assert.equal(refused.refusal.configured_agent, 'dsh');
  assert.equal(refused.refusal.requested_agent, 'claude');
  assert.match(refused.refusal.next_step, /routed workers only/);
  assert.deepEqual(refused.constraints, dshLaunch, 'the refusal claims nothing about the pin');
  const error = S.nativeSelectionRefusalError(refused.refusal);
  assert.equal(error.code, 'native_delegate_harness_mismatch');
  assert.deepEqual(JSON.parse(error.message), refused.refusal);

  // An UNKNOWN pin does not make the answer acceptable: the harness alone decides (and a bare call
  // names no requested harness at all, so the refusal reports none).
  for (const launch of [{ state: 'unknown', agent: 'dsh' }, { state: 'known', agent: 'dsh', kind: 'none', model: 'm' }]) {
    const bare = S.checkNativeDelegateSelection({ launch, resolved: { model: 'sonnet', source: 'vendor' }, agent: undefined, effort: '' });
    assert.equal(bare.ok, false, JSON.stringify(launch));
    assert.equal(bare.refusal.reason, 'lead_routed_only');
    assert.equal('requested_agent' in bare.refusal, false, 'no worker harness was named');
    assert.deepEqual(S.nativeLaunchConstraints(launch), { state: 'unknown', agent: 'dsh' });
  }
  // Only a call that names NO agent could ever have meant the lead's own harness -- still refused.
  assert.equal(S.checkNativeDelegateSelection({ launch: dshLaunch, resolved: { model: 'sonnet' }, agent: '', effort: 'high' }).refusal.reason, 'lead_routed_only');

  // Claude / Codex / OpenCode leads are byte-for-byte unchanged by the dsh branch: a same-agent
  // Claude request still passes, and the OpenCode pin conflict is still model_pinned.
  assert.deepEqual(
    S.checkNativeDelegateSelection({ launch: { state: 'unknown', agent: 'codex' }, resolved: { model: 'gpt-5.6-terra', source: 'default' }, agent: 'codex', effort: '' }),
    { ok: true, constraints: { state: 'unknown', agent: 'codex' } });
  assert.equal(
    S.checkNativeDelegateSelection({ launch: { state: 'known', agent: 'opencode', kind: 'native', model: 'model-a', effort: null }, resolved: { model: 'model-b', source: 'session' }, agent: 'claude', effort: '' }).refusal.reason,
    'model_pinned');
});

test('checkNativeDelegateSelection: unknown/absent launch metadata refuses nothing and infers nothing', () => {
  for (const launch of [undefined, null, { state: 'unknown' }, { state: 'known' }]) {
    const result = S.checkNativeDelegateSelection({ launch, resolved: { model: 'model-b', source: 'session' }, agent: 'codex', effort: '' });
    assert.deepEqual(result, { ok: true, constraints: { state: 'unknown' } }, JSON.stringify(launch));
  }
  // A null native model is "omit the override", NOT proof the lead already runs the requested one:
  // the reported descriptor stays known while nothing is refused.
  const nullModel = S.checkNativeDelegateSelection({
    launch: { state: 'known', agent: 'codex', kind: 'native', model: '', effort: null },
    resolved: { model: 'model-b', source: 'session' }, agent: 'codex', effort: '',
  });
  assert.equal(nullModel.ok, true);
  assert.deepEqual(nullModel.constraints, { state: 'known', agent: 'codex', kind: 'native', model: '', effort: null });
});

test('checkNativeDelegateSelection: a known lead harness refuses a cross-harness native request on its own -- even with an UNKNOWN pin', () => {
  // The actual lead harness survives an unknown pin, so a Codex lead asked for the Claude helper is
  // refused before any pin question is asked (and the remedy names the routed worker, not a
  // relaunch). Same-agent requests pass, still reporting the unknown pin honestly.
  const unknownPin = { state: 'unknown', agent: 'codex' };
  const cross = S.checkNativeDelegateSelection({ launch: unknownPin, resolved: { model: 'opus', source: 'session' }, agent: 'claude', effort: 'high' });
  assert.equal(cross.ok, false);
  assert.equal(cross.refusal.error, 'native_delegate_harness_mismatch');
  assert.equal(cross.refusal.reason, 'harness_pinned');
  assert.equal(cross.refusal.requested_agent, 'claude');
  assert.equal(cross.refusal.configured_agent, 'codex');
  assert.match(cross.refusal.next_step, /explicitly routed worker/);
  assert.deepEqual(cross.constraints, unknownPin, 'the refusal claims nothing about the pin');
  // A genuinely missing harness (an older CTM that sent no agent) cannot refuse on harness: it
  // passes as unknown, which promises nothing about the model either.
  const noAgent = S.checkNativeDelegateSelection({ launch: { state: 'unknown' }, resolved: { model: 'opus', source: 'session' }, agent: 'claude', effort: 'high' });
  assert.deepEqual(noAgent, { ok: true, constraints: { state: 'unknown' } });
  const sameAgent = S.checkNativeDelegateSelection({ launch: unknownPin, resolved: { model: 'model-b', source: 'session' }, agent: 'codex', effort: 'high' });
  assert.deepEqual(sameAgent, { ok: true, constraints: unknownPin });
});

test('checkNativeDelegateSelection: a known native pin that differs from the resolved model is a typed relaunch refusal', () => {
  const launch = { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: null };
  const mismatch = S.checkNativeDelegateSelection({ launch, resolved: { model: 'model-b', source: 'session' }, agent: 'codex', effort: '' });
  assert.equal(mismatch.ok, false);
  assert.deepEqual(mismatch.refusal, {
    error: 'native_selection_requires_relaunch',
    requested_model: 'model-b',
    configured_model: 'model-a',
    reason: 'model_pinned',
    next_step: S.RELAUNCH_NEXT_STEP,
  });
  assert.equal(S.RELAUNCH_NEXT_STEP, 'Relaunch the lead to apply its native pick, or explicitly choose a routed worker.');
  assert.deepEqual(mismatch.constraints, launch);
  const error = S.nativeSelectionRefusalError(mismatch.refusal);
  assert.equal(error.code, 'native_selection_requires_relaunch');
  assert.deepEqual(JSON.parse(error.message), mismatch.refusal);

  // Matching model, and the Claude "same as lead" pick against a matching pin, resolve normally.
  assert.equal(S.checkNativeDelegateSelection({ launch, resolved: { model: 'model-a', source: 'session' }, agent: 'codex', effort: '' }).ok, true);
  assert.equal(S.nativeLaunchConstraints(launch).state, 'known');
});

test('checkNativeDelegateSelection: a known routed/inherit pin overrides any specific native model (relaunch required); inherit matches inherit', () => {
  const routed = { state: 'known', agent: 'claude', kind: 'routed', model: 'glm-5.2', effort: null };
  const routedRefusal = S.checkNativeDelegateSelection({ launch: routed, resolved: { model: 'opus', source: 'session' }, agent: 'claude', effort: '' });
  assert.equal(routedRefusal.ok, false);
  assert.equal(routedRefusal.refusal.error, 'native_selection_requires_relaunch');
  assert.equal(routedRefusal.refusal.reason, 'model_pinned');
  assert.equal(routedRefusal.refusal.requested_model, 'opus');
  assert.equal(routedRefusal.refusal.configured_model, 'glm-5.2');
  // Even the alias's own routed model cannot be re-requested as a NATIVE model: the pick's class
  // changed, so only a relaunch applies it.
  assert.equal(S.checkNativeDelegateSelection({ launch: routed, resolved: { model: 'glm-5.2', source: 'session' }, agent: 'claude', effort: '' }).ok, false);

  const inherit = { state: 'known', agent: 'claude', kind: 'inherit', model: '', effort: null };
  // An already-inheriting lead asked to inherit, and to inherit on a Codex-resolved null model,
  // is the same configuration -- not a conflict.
  assert.equal(S.checkNativeDelegateSelection({ launch: inherit, resolved: { model: 'inherit', source: 'session' }, agent: 'claude', effort: '' }).ok, true);
  assert.equal(S.checkNativeDelegateSelection({ launch: inherit, resolved: { model: null, source: 'session' }, agent: 'claude', effort: '' }).ok, true);
  const inheritRefusal = S.checkNativeDelegateSelection({ launch: inherit, resolved: { model: 'opus', source: 'session' }, agent: 'claude', effort: '' });
  assert.equal(inheritRefusal.ok, false);
  assert.equal(inheritRefusal.refusal.reason, 'model_pinned');
});

test('checkNativeDelegateSelection: Codex role effort refuses only a KNOWN NON-EMPTY conflict; empty/null never claim equality', () => {
  const codex = (effort) => ({ state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort });
  const resolved = { model: 'model-a', source: 'session' };
  // Known non-empty role effort vs an explicit effort, and vs a call that named none ('' = the
  // lead CLI's own inheritance/default decides) -- both refuse.
  const againstExplicit = S.checkNativeDelegateSelection({ launch: codex('high'), resolved, agent: 'codex', effort: 'low' });
  assert.equal(againstExplicit.ok, false);
  assert.deepEqual(againstExplicit.refusal, {
    error: 'native_selection_requires_relaunch',
    requested_effort: 'low',
    configured_effort: 'high',
    reason: 'effort_pinned',
    next_step: S.RELAUNCH_NEXT_STEP,
  });
  assert.equal(S.checkNativeDelegateSelection({ launch: codex('high'), resolved, agent: 'codex', effort: '' }).refusal.reason, 'effort_pinned');
  // The resolving rung's own stored effort is the requested one when the call named none.
  assert.equal(S.checkNativeDelegateSelection({ launch: codex('high'), resolved: { ...resolved, effort: 'high' }, agent: 'codex', effort: undefined }).ok, true);
  assert.equal(S.checkNativeDelegateSelection({ launch: codex('high'), resolved: { ...resolved, effort: 'medium' }, agent: 'codex', effort: undefined }).refusal.reason, 'effort_pinned');
  assert.equal(S.checkNativeDelegateSelection({ launch: codex('high'), resolved, agent: 'codex', effort: 'high' }).ok, true);
  // Empty configured role effort does NOT override an explicit spawn effort; null is unknown.
  assert.equal(S.checkNativeDelegateSelection({ launch: codex(''), resolved, agent: 'codex', effort: 'high' }).ok, true);
  assert.equal(S.checkNativeDelegateSelection({ launch: codex(null), resolved, agent: 'codex', effort: 'high' }).ok, true);
  // A routed Codex launch installs the alias role file (effort too), so its effort pin refuses as
  // well. An EXPLICIT inherit answer under a routed pin is refused on the MODEL first, so
  // the routed effort pin is exercised on an answer that makes no model claim at all (an absent
  // model is not an inheritance request).
  const routedCodex = S.checkNativeDelegateSelection({
    launch: { state: 'known', agent: 'codex', kind: 'routed', model: '', effort: 'high' },
    resolved: { source: 'session' }, agent: 'codex', effort: '',
  });
  assert.equal(routedCodex.ok, false);
  assert.equal(routedCodex.refusal.reason, 'effort_pinned');
  assert.equal(routedCodex.refusal.configured_effort, 'high');
});

// "same as the lead" is an
// explicit model CHOICE, so it conflicts with every launch class that installs a model override.
// The Codex inherit rung resolves model:null (worker-delegate-args.js's resolveFromEffectivePref),
// so a running lead launched with native model A -- or a routed role alias -- would otherwise be
// silently forced onto a spawn that asked to inherit. The ACTUAL resolver answer feeds the guard
// here, never only a handwritten null.
test('checkNativeDelegateSelection: an explicit inherit (Codex native model:null) refuses a routed alias / nonempty native pin; empty, unknown and already-inherit evidence adds none', () => {
  const codexInherit = S.resolveDelegateArgs({ agent: 'codex' }, S.tableListing, undefined, undefined, { session: { lane: 'inherit', model: '' } });
  assert.deepEqual(codexInherit, S.withDecision({ ok: true, lane: 'native', model: null, source: 'session' }, { champion: { route: '', model: '' } }));

  // A Codex role file that names a model forces it AFTER the spawn model: both a known empty and
  // a known null role effort refuse on the MODEL, before any effort question is asked.
  for (const effort of ['', null]) {
    const result = S.checkNativeDelegateSelection({
      launch: { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort },
      resolved: codexInherit, agent: 'codex',
    });
    assert.equal(result.ok, false, `native pin, effort=${JSON.stringify(effort)}`);
    assert.deepEqual(result.refusal, {
      error: 'native_selection_requires_relaunch',
      requested_model: 'inherit',
      configured_model: 'model-a',
      reason: 'model_pinned',
      next_step: S.RELAUNCH_NEXT_STEP,
    }, `native pin, effort=${JSON.stringify(effort)}`);
  }

  // A routed launch installs the reserved alias / FORCE: even a snapshot that records NO model is
  // a class conflict, because the alias -- not the omitted call model -- is what would run.
  for (const model of ['', 'model-a']) {
    const result = S.checkNativeDelegateSelection({
      launch: { state: 'known', agent: 'codex', kind: 'routed', model, effort: null },
      resolved: codexInherit, agent: 'codex',
    });
    assert.equal(result.ok, false, `routed pin, model=${JSON.stringify(model)}`);
    assert.equal(result.refusal.reason, 'model_pinned', `routed pin, model=${JSON.stringify(model)}`);
    assert.equal(result.refusal.requested_model, 'inherit');
    assert.equal(result.refusal.configured_model, model);
    assert.equal(S.nativeSelectionRefusalError(result.refusal).code, 'native_selection_requires_relaunch');
  }

  // The model conflict is decided BEFORE the effort one: a launch pinning both refuses as
  // model_pinned, with no effort fields claimed.
  const bothPinned = S.checkNativeDelegateSelection({
    launch: { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: 'high' },
    resolved: codexInherit, agent: 'codex', effort: 'low',
  });
  assert.equal(bothPinned.ok, false);
  assert.equal(bothPinned.refusal.reason, 'model_pinned');
  assert.equal('requested_effort' in bothPinned.refusal, false);
  assert.equal('configured_effort' in bothPinned.refusal, false);

  // Nothing here infers equality with the lead's OWN current model (there is no such evidence),
  // so the already-inheriting class, a native pin that records no model, and unknown metadata add
  // no model refusal at all.
  for (const launch of [
    { state: 'known', agent: 'codex', kind: 'inherit', model: '', effort: null },
    { state: 'known', agent: 'codex', kind: 'native', model: '', effort: null },
    { state: 'known', agent: 'codex', kind: 'native', model: '', effort: '' },
    undefined, null, { state: 'unknown' }, { state: 'unknown', agent: 'codex' },
  ]) {
    assert.equal(S.checkNativeDelegateSelection({ launch, resolved: codexInherit, agent: 'codex' }).ok, true, JSON.stringify(launch));
  }
  // ...but an independently conflicting effort still refuses on a pin that records no model.
  const pinnedEffortOnly = S.checkNativeDelegateSelection({
    launch: { state: 'known', agent: 'codex', kind: 'native', model: '', effort: 'high' },
    resolved: codexInherit, agent: 'codex',
  });
  assert.equal(pinnedEffortOnly.ok, false);
  assert.equal(pinnedEffortOnly.refusal.reason, 'effort_pinned');
  assert.equal(pinnedEffortOnly.refusal.requested_effort, '');
  assert.equal(pinnedEffortOnly.refusal.configured_effort, 'high');

  // A MISSING model is not an inheritance request -- it claims nothing about the model, so it is
  // never upgraded into one (only an explicit null / 'inherit' literal is).
  assert.deepEqual(
    S.checkNativeDelegateSelection({
      launch: { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: null },
      resolved: { source: 'session' }, agent: 'codex',
    }),
    { ok: true, constraints: { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: null } },
  );

  // Claude's own `inherit` literal keeps its exact semantics: it matches an inheriting or
  // model-less launch, and conflicts with a pin that installs a model -- reported through the same
  // bounded semantic label.
  for (const launch of [
    { state: 'known', agent: 'claude', kind: 'inherit', model: '', effort: null },
    { state: 'known', agent: 'claude', kind: 'native', model: '', effort: 'high' },
  ]) {
    assert.equal(S.checkNativeDelegateSelection({ launch, resolved: { model: 'inherit', source: 'session' }, agent: 'claude' }).ok, true, JSON.stringify(launch));
  }
  for (const launch of [
    { state: 'known', agent: 'claude', kind: 'native', model: 'opus', effort: null },
    { state: 'known', agent: 'claude', kind: 'routed', model: '', effort: null },
  ]) {
    const result = S.checkNativeDelegateSelection({ launch, resolved: { model: 'inherit', source: 'session' }, agent: 'claude' });
    assert.equal(result.ok, false, JSON.stringify(launch));
    assert.equal(result.refusal.reason, 'model_pinned', JSON.stringify(launch));
    assert.equal(result.refusal.requested_model, 'inherit');
    assert.equal(result.refusal.configured_model, launch.model);
  }
});

test('checkNativeDelegateSelection: Claude effort is never enforced, and a known cross-harness request is its own refusal', () => {
  // Claude applies no native role effort -- a saved Claude effort is not a pin.
  const claude = S.checkNativeDelegateSelection({
    launch: { state: 'known', agent: 'claude', kind: 'native', model: 'opus', effort: 'high' },
    resolved: { model: 'opus', source: 'session' }, agent: 'claude', effort: 'low',
  });
  assert.equal(claude.ok, true);
  assert.equal(claude.constraints.effort, 'high', 'the reported metadata is preserved, just not enforced');

  // A native helper runs on the LEAD's harness, so a cross-harness request refuses -- and the
  // remedy is an explicitly routed worker, because a relaunch cannot change the lead's harness.
  const cross = S.checkNativeDelegateSelection({
    launch: { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: null },
    resolved: { model: 'model-a', source: 'session' }, agent: 'claude', effort: '',
  });
  assert.equal(cross.ok, false);
  assert.deepEqual(Object.keys(cross.refusal).sort(),
    ['configured_agent', 'error', 'next_step', 'reason', 'requested_agent']);
  assert.equal(cross.refusal.error, 'native_delegate_harness_mismatch');
  assert.equal(cross.refusal.requested_agent, 'claude');
  assert.equal(cross.refusal.configured_agent, 'codex');
  assert.equal(cross.refusal.reason, 'harness_pinned');
  assert.match(cross.refusal.next_step, /native helper runs on the lead's own harness \(codex\)/);
  assert.match(cross.refusal.next_step, /explicitly routed worker/);
  assert.match(cross.refusal.next_step, /relaunching the lead cannot change that/);
  assert.equal(S.nativeSelectionRefusalError(cross.refusal).code, 'native_delegate_harness_mismatch');
});

test('nativeSelectionRefusalError: renders a JSON body and tolerates a malformed refusal without throwing', () => {
  const error = S.nativeSelectionRefusalError(null);
  assert.deepEqual(JSON.parse(error.message), { error: 'native_selection_requires_relaunch', next_step: S.RELAUNCH_NEXT_STEP });
  assert.equal(error.code, 'native_selection_requires_relaunch');
  assert.equal(pidentityRow.serializedLaunch(undefined), '{"state":"unknown"}');
});

test('a stored routed pick that resolves to nothing is delegate_pref_unresolvable with its rung -- no fallback to a lower rung', () => {
  const gone = { lane: 'routed', model: 'glm-9.9', route_id: 'zai-default' };
  const session = S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { session: gone, default: S.DEFAULT_PICKS.native });
  assert.equal(session.ok, false);
  assert.equal(session.code, 'delegate_pref_unresolvable');
  assert.equal(session.source, 'session');
  assert.equal(session.cause, 'model_unknown');
  assert.deepEqual(session.pref, { lane: 'routed', model: 'glm-9.9', route_id: 'zai-default' });
  // A pref whose route_id names a route that is NOT in the listing is
  // no longer fed to the phrase resolver as a model phrase -- before the
  // guard it fell through to resolveRoutedPair and came back
  // cause:'model_unknown' (the phrase found no such route); now the gone
  // route itself is the reported cause.
  const fromDefault = S.resolveDelegateArgs({ agent: 'codex' }, S.tableListing, undefined, undefined, { default: { lane: 'routed', model: 'glm-9.9', route_id: 'missing-route' } });
  assert.equal(fromDefault.code, 'default_route_not_servable');
  assert.equal(fromDefault.source, 'default');
  assert.equal(fromDefault.cause, 'route_unavailable');
  assert.deepEqual(fromDefault.default, { route: 'missing-route', model: 'glm-9.9', agents: [] });
  assert.deepEqual(fromDefault.eligible.map((e) => e.route), ['zai-default']);
  const body = JSON.parse(S.delegateArgsError(session.code, session).message);
  assert.equal(body.error, 'delegate_pref_unresolvable');
  assert.equal(body.source, 'session');
  assert.equal(body.cause, 'model_unknown');
  assert.match(body.detail, /glm-9\.9/);
});

test('a session pick on a route that cannot serve the agent is unresolvable; a default pick keeps the default_route_not_servable shape with source', () => {
  const builtIn = { lane: 'routed', model: 'claude-sonnet-5', route_id: 'anthropic-oauth' };
  const session = S.resolveDelegateArgs({ agent: 'codex' }, S.tableListing, undefined, undefined, { session: builtIn });
  assert.equal(session.code, 'delegate_pref_unresolvable');
  assert.equal(session.cause, 'route_not_servable');
  const def = S.resolveDelegateArgs({ agent: 'codex' }, S.tableListing, undefined, undefined, { default: builtIn });
  assert.equal(def.code, 'default_route_not_servable');
  assert.equal(def.source, 'default');
  assert.deepEqual(def.eligible.map((e) => e.route), ['zai-default']);
});

// A stored delegate pref route_id is an exact
// provider id written by the picker, never a human phrase. When the listing no longer
// carries that route the pick is an ERROR naming the route, and the phrase resolver is
// never entered -- before the guard, resolveRoutedPair fed the pair to resolveWorkerModel,
// whose pin tiers (matchRoutePin) could match the gone id onto a DIFFERENT enabled
// provider and launch there.
//
// proof: worker-delegate-args.js requires resolveWorkerModel directly, so it
// cannot be spied without editing a non-owned file. Instead the identity tier is given
// a live trap: an identityRows ctx that WOULD resolve 'glm-5-3' onto another provider
// if the resolver ran. A refusal proves it never did; a resolution would be the
// regression. The result shape is asserted exactly.
test('a session pref route_id missing from the listing is route_unavailable with offers, never re-resolved', () => {
  const trapRows = [
    pidentityRow.identityRow({
      registry_id: 'id-modal-trap', identity_id: 'zai/glm-5.3', maker: 'zai', family: 'glm', version: '5.3', tier: '',
      display_name: 'GLM 5.3', provider_id: 'portkey-int-example-modal', provider_type: 'modal', model_id: 'glm-5-3',
      base_url: 'https://modal.com/x', provider_name: 'Modal tenant 1',
    }),
  ];
  const trapCtx = { ...S.identityCtx, identityRows: trapRows };
  const gonePref = { lane: 'routed', model: 'glm-5-3', route_id: 'gone-route', source: 'session' };
  const result = S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, [], trapCtx, { session: gonePref });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'delegate_pref_unresolvable');
  assert.equal(result.source, 'session');
  assert.equal(result.cause, 'route_unavailable');
  assert.deepEqual(result.excluded, [{ registry_id: 'gone-route', reason: 'route_not_found', tried: ['route_id'] }]);
  assert.ok(Array.isArray(result.offers) && result.offers.length > 0, 'offers[] names the routes that exist');
  assert.deepEqual(result.pref, { lane: 'routed', model: 'glm-5-3', route_id: 'gone-route' });
  // The resolver was never entered: an identity-tier resolution would carry these.
  assert.equal('identity_id' in result, false);
  assert.equal('chosen' in result, false);
  assert.equal(result.route, undefined);
  assert.equal(result.model, undefined);
  // offers[0] is a real eligible route from the listing, never the gone id.
  assert.equal(S.tableListing.routes.some((row) => row.route === result.offers[0].route), true);
  assert.equal(result.offers.some((offer) => offer.route === 'gone-route'), false);
});

// The same gone route_id at the default rung keeps the
// default_route_not_servable shape (it names the route and lists eligible[]).
test('a default pref route_id missing from the listing is default_route_not_servable, cause route_unavailable, eligible capped at 5', () => {
  const goneDefault = { lane: 'routed', model: 'glm-5-3', route_id: 'gone-route', source: 'default' };
  const result = S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, [], S.identityCtx, { default: goneDefault });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'default_route_not_servable');
  assert.equal(result.source, 'default');
  assert.equal(result.cause, 'route_unavailable');
  assert.deepEqual(result.default, { route: 'gone-route', model: 'glm-5-3', agents: [] });
  assert.ok(Array.isArray(result.eligible) && result.eligible.length > 0, 'eligible[] lists what can serve');
  assert.ok(result.eligible.length <= 5, 'eligible[] is capped at 5');
  for (const offer of result.eligible) {
    assert.equal(S.tableListing.routes.some((row) => row.route === offer.route), true, `${offer.route} must be a real listing route`);
  }
});

// The sentence for a gone pref route names the route and the picker,
// not a re-resolved model.
test('delegateArgsError renders the route_unavailable sentence naming the gone route and the model picker', () => {
  const gonePref = { lane: 'routed', model: 'glm-5-3', route_id: 'gone-route', source: 'session' };
  const failed = S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, [], S.identityCtx, { session: gonePref });
  const body = JSON.parse(S.delegateArgsError(failed.code, failed).message);
  assert.equal(body.error, 'delegate_pref_unresolvable');
  assert.equal(body.cause, 'route_unavailable');
  assert.equal(
    body.detail,
    'The stored session delegate route "gone-route" is no longer configured -- pick another route in the model picker, or name a model in the call',
  );
});

// A stored default route that
// is not in the worker route feed (gone/not configured or no enabled models)
// carries cause:'route_unavailable'. delegateArgsError must surface that cause
// in the body and say the route is UNAVAILABLE -- not "cannot serve agent X"
// (which reads as a serve-time refusal of a route that exists).
test('delegateArgsError copies cause and renders the unavailable sentence for default_route_not_servable', () => {
  const err = S.delegateArgsError('default_route_not_servable', {
    cause: 'route_unavailable', source: 'default', agent: 'claude',
    default: { route: 'r1', model: 'm1', agents: [] }, eligible: [],
  });
  const body = JSON.parse(err.message);
  assert.equal(body.error, 'default_route_not_servable');
  assert.equal(body.cause, 'route_unavailable');
  assert.match(body.detail, /unavailable/);
  assert.doesNotMatch(body.detail, /cannot serve/);
  assert.match(body.detail, /r1/);
});

test('without a cause the body carries no cause key and keeps the "cannot serve" sentence', () => {
  const err = S.delegateArgsError('default_route_not_servable', {
    source: 'default', agent: 'claude',
    default: { route: 'r1', model: 'm1', agents: ['codex'] }, eligible: [],
  });
  const body = JSON.parse(err.message);
  assert.equal('cause' in body, false);
  assert.match(body.detail, /cannot serve agent claude/);
  assert.doesNotMatch(body.detail, /unavailable/);
});

test('an end-to-end stored default whose route id is absent from the listing keeps cause route_unavailable through delegateArgsError', () => {
  const goneDefault = { lane: 'routed', model: 'glm-5-3', route_id: 'gone-route', source: 'default' };
  const result = S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, [], S.identityCtx, { default: goneDefault });
  assert.equal(result.code, 'default_route_not_servable');
  assert.equal(result.cause, 'route_unavailable');
  const body = JSON.parse(S.delegateArgsError(result.code, result).message);
  assert.equal(body.cause, 'route_unavailable');
  assert.match(body.detail, /unavailable/);
  assert.match(body.detail, /gone-route/);
});

test('a routed pick without a route pins nothing: the phrase resolver finds the route, source stays the pick rung', () => {
  const result = S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { default: { lane: 'routed', model: 'glm-5.2' } });
  assert.deepEqual(result, S.withDecision({ ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }, { champion: { route: '', model: 'glm-5.2' } }));
});

// Stored effort rides on the resolver result.
S.effortListing = {
  default: { route: 'zai-default', model: 'glm-5.1', agents: ['claude', 'codex'] },
  routes: [{ route: 'zai-default', model: 'glm-5.1', models: ['glm-5.1', 'glm-5.2'], agents: ['claude', 'codex'], type: 'zai' }],
};

test('a native pick answers its effort with its source; empty effort is omitted', () => {
  const withEffort = S.resolveDelegateArgs({ agent: 'claude' }, S.effortListing, [], null, { default: { lane: 'native', model: 'opus', effort: 'high' } });
  assert.deepEqual(withEffort, S.withDecision({ ok: true, lane: 'native', model: 'opus', source: 'default', effort: 'high' }, { champion: { route: '', model: 'opus' } }));
  const none = S.resolveDelegateArgs({ agent: 'claude' }, S.effortListing, [], null, { default: { lane: 'native', model: 'opus', effort: '' } });
  assert.equal('effort' in none, false);
  assert.equal(S.resolveDelegateArgs({ agent: 'claude' }, S.effortListing, [], null, null).source, 'vendor');
});

test('a routed pick carries effort for claude, never for a codex worker; an explicit model carries none', () => {
  const pick = { session: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', effort: 'high' } };
  const claude = S.resolveDelegateArgs({ agent: 'claude' }, S.effortListing, [], null, pick);
  assert.equal(claude.lane, 'routed');
  assert.equal(claude.effort, 'high');
  assert.equal(claude.source, 'session');
  assert.equal('effort' in S.resolveDelegateArgs({ agent: 'codex' }, S.effortListing, [], null, pick), false);
  const explicit = S.resolveDelegateArgs({ agent: 'claude', model: 'glm-5.2' }, S.effortListing, [], null, pick);
  assert.equal(explicit.source, 'explicit');
  assert.equal('effort' in explicit, false);
});

// ---------------------------------------------------------------------------
// ONE health gate for every routed resolution. The health context
// { circuitFor, admissionFor } used to be consulted only by the phrase lane
// (rankRoutesForIdentity); the exact pass-through, the route-only path, and a stored
// pick all resolved without it, so a pinned route with a KNOWN open circuit (and a
// known retry time) was handed to CTM for launch. Below, every pinned shape meets
// the same gate; a refusal carries the same excluded[] row shape and offers[] the
// phrase lane already emits.
// ---------------------------------------------------------------------------

// The zai-default row with an identity_id so the identity_id pass-through is real.
S.routeListing = {
  default: { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] },
  routes: [
    { route: 'anthropic-oauth', model: 'claude-sonnet-5', models: ['claude-sonnet-5'], agents: ['claude'] },
    { route: 'zai-default', model: 'glm-5.2', models: ['glm-4.7', 'glm-5', 'glm-5.2'], agents: ['claude', 'codex'], type: 'zai', identity_id: 'zai/glm-5.2' },
  ],
};
S.openCircuitCtx = (probeDue) => ({
  identityRows: [],
  policyByMaker: {},
  prefs: {},
  circuitFor: (p) => (p === 'zai-default' ? { open: true, probe_due: probeDue, retry_after_ms: 120000 } : null),
  admissionFor: () => null,
});
S.throttledCtx = {
  identityRows: [],
  policyByMaker: {},
  prefs: {},
  circuitFor: () => null,
  admissionFor: (p) => (p === 'zai-default' ? { throttled: true, retry_after_ms: 30000 } : null),
};

// Explicit {route, model} on an open, not-due circuit -- refused with the
// same excluded[] row shape and healthy offers; never a `chosen` key.
test('an explicit pinned pair on an open, not-due circuit is route_unavailable with excluded[0] and healthy offers', () => {
  const result = S.resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2', agent: 'claude' }, S.routeListing, undefined, S.openCircuitCtx(false));
  assert.deepEqual(result, {
    ok: false,
    code: 'route_unavailable',
    identity_id: 'zai/glm-5.2',
    excluded: [{ registry_id: 'zai-default', reason: 'circuit_open', retry_after_ms: 120000 }],
    offers: [{ route: 'anthropic-oauth', model: 'claude-sonnet-5', identity_id: null, reason: 'serves claude; has a key; direct' }],
  });
  assert.equal('chosen' in result, false, 'a pinned refusal never carries chosen');
  assert.equal(result.offers.some((o) => o.route === 'zai-default'), false, 'offers never name the sick route');
});

// (route-only leg): `route` given alone on an open, not-due circuit is
// refused against the row's own default model.
test('route given alone on an open, not-due circuit is refused against the row default model', () => {
  const result = S.resolveDelegateArgs({ route: 'zai-default', agent: 'claude' }, S.routeListing, undefined, S.openCircuitCtx(false));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.deepEqual(result.excluded, [{ registry_id: 'zai-default', reason: 'circuit_open', retry_after_ms: 120000 }]);
});

// (throttled leg): the same pinned pair against CTM admission.
test('an explicit pinned pair on a throttled route is refused with reason throttled', () => {
  const result = S.resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2', agent: 'claude' }, S.routeListing, undefined, S.throttledCtx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.deepEqual(result.excluded, [{ registry_id: 'zai-default', reason: 'throttled', retry_after_ms: 30000 }]);
});

// A DUE probe passes the gate and the ok result says so (probe_due only
// ever true; never probe_due:false on the ok shape).
test('a due probe passes -- ok with probe_due:true; a not-due pass never writes probe_due', () => {
  const due = S.resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2', agent: 'claude' }, S.routeListing, undefined, S.openCircuitCtx(true));
  assert.deepEqual(due, S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', probe_due: true, lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }));
  // A healthy ctx (no circuit at all): the ok shape stays byte-identical to the ungated one.
  const healthyCtx = { circuitFor: () => null, admissionFor: () => null };
  assert.deepEqual(
    S.resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2', agent: 'claude' }, S.routeListing, undefined, healthyCtx),
    S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }),
  );
  // The stored session pick rides probe_due through ({ ...resolved, lane, source } spreads it).
  const stored = S.resolveDelegateArgs({ agent: 'claude' }, S.routeListing, undefined, S.openCircuitCtx(true), { session: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' } });
  assert.equal(stored.ok, true);
  assert.equal(stored.probe_due, true);
  assert.equal(stored.source, 'session');
});

// A stored session pick on a throttled route -- delegate_pref_unresolvable
// with cause route_unavailable, and the sentence says why and when.
test('a stored session pick on a throttled route is delegate_pref_unresolvable with the throttled sentence', () => {
  const result = S.resolveDelegateArgs(
    { agent: 'claude' }, S.routeListing, undefined, S.throttledCtx,
    { session: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'delegate_pref_unresolvable');
  assert.equal(result.source, 'session');
  assert.equal(result.cause, 'route_unavailable');
  assert.deepEqual(result.excluded, [{ registry_id: 'zai-default', reason: 'throttled', retry_after_ms: 30000 }]);
  assert.deepEqual(result.pref, { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' });
  assert.equal(result.offers.some((o) => o.route === 'zai-default'), false, 'offers exclude the throttled route');
  const err = S.delegateArgsError(result.code, result);
  assert.match(JSON.parse(err.message).detail, /The stored session delegate route "zai-default" is throttled \(retry in 30 s\) -- wait, pick another route in the model picker, or name a model in the call/);
});

// The stored DEFAULT pick on an open, not-due circuit -- same code with
// source:'default', the sentence naming the circuit and the retry time; a null
// retry time reads "retry time unknown".
test('a stored default pick on an open, not-due circuit says "stored default delegate route ... has an open circuit (retry in 2 min)"', () => {
  const result = S.resolveDelegateArgs(
    { agent: 'claude' }, S.routeListing, undefined, S.openCircuitCtx(false),
    { default: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'delegate_pref_unresolvable');
  assert.equal(result.source, 'default');
  assert.equal(result.cause, 'route_unavailable');
  assert.deepEqual(result.excluded, [{ registry_id: 'zai-default', reason: 'circuit_open', retry_after_ms: 120000 }]);
  const body = JSON.parse(S.delegateArgsError(result.code, result).message);
  assert.equal(body.detail, 'The stored default delegate route "zai-default" has an open circuit (retry in 2 min) -- wait, pick another route in the model picker, or name a model in the call');

  // retry_after_ms null (a quota-held hold with no reset time) reads the honest unknown.
  const nullRetryCtx = { ...S.openCircuitCtx(false), circuitFor: (p) => (p === 'zai-default' ? { open: true, probe_due: false, retry_after_ms: null } : null) };
  const unknown = S.resolveDelegateArgs(
    { agent: 'claude' }, S.routeListing, undefined, nullRetryCtx,
    { default: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' } },
  );
  const unknownBody = JSON.parse(S.delegateArgsError(unknown.code, unknown).message);
  assert.equal(unknownBody.detail, 'The stored default delegate route "zai-default" has an open circuit (retry time unknown) -- wait, pick another route in the model picker, or name a model in the call');
});

// identityCtx undefined/null keeps the pre-gate pass-throughs byte-identical
// (the pass-through tests above already prove the shapes; these assert the
// health gate is what changed, not the pass-through).
test('identityCtx undefined and null both mean no gate -- the pass-throughs stay exactly as before', () => {
  assert.deepEqual(S.resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2' }, S.listing, undefined, undefined),
    S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }));
  assert.deepEqual(S.resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2' }, S.listing, undefined, null),
    S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }));
  assert.deepEqual(S.resolveDelegateArgs({ route: 'zai-default' }, S.listing, undefined, undefined),
    S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }));
});

// Offers are healthy -- a ctx that only circuit-opens one route keeps the
// other offers, and a ctx that opens EVERY route yields [].
test('eligible offers drop sick routes and keep healthy ones; no ctx keeps every offer', () => {
  const mixed = {
    default: { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] },
    routes: [
      { route: 'sick-route', model: 'glm-5.2', models: ['glm-5.2'], agents: ['claude', 'codex'], type: 'zai' },
      { route: 'healthy-route', model: 'm2', models: ['m2'], agents: ['claude', 'codex'] },
      { route: 'also-throttled', model: 'm3', models: ['m3'], agents: ['claude', 'codex'] },
    ],
  };
  const ctx = {
    identityRows: [],
    policyByMaker: {},
    prefs: {},
    circuitFor: (p) => (p === 'sick-route' ? { open: true, probe_due: false, retry_after_ms: 60000 } : null),
    admissionFor: (p) => (p === 'also-throttled' ? { throttled: true, retry_after_ms: 1000 } : null),
  };
  const refused = S.resolveDelegateArgs({ route: 'sick-route', model: 'glm-5.2', agent: 'claude' }, mixed, undefined, ctx);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.offers.map((o) => o.route), ['healthy-route']);
  // Without a ctx the same pair passes the (absent) gate, and the offer filter is
  // inert: eligibleRouteOffers offers every servable route, exactly as before
  // -- proven through the gone-route refusal shape (source:'session' on
  // a route_id that is not in the listing).
  assert.equal(S.resolveDelegateArgs({ route: 'sick-route', model: 'glm-5.2', agent: 'claude' }, mixed, undefined, undefined).ok, true, 'no ctx means no gate -- the pair still passes');
  const gone = S.resolveDelegateArgs(
    { agent: 'claude' }, mixed, undefined, undefined,
    { session: { lane: 'routed', model: 'glm-5.2', route_id: 'gone-route' } },
  );
  assert.equal(gone.code, 'delegate_pref_unresolvable');
  assert.deepEqual(gone.offers.map((o) => o.route), ['also-throttled', 'healthy-route', 'sick-route'], 'no ctx -> every servable route is offered (route-id order), exactly as before');
  // A due probe route is NOT sick -- it passes the gate and stays offered next
  // to the healthy route when the throttled one is refused.
  const dueCtx = {
    identityRows: [],
    policyByMaker: {},
    prefs: {},
    circuitFor: (p) => (p === 'sick-route' ? { open: true, probe_due: true, retry_after_ms: 60000 } : null),
    admissionFor: (p) => (p === 'also-throttled' ? { throttled: true, retry_after_ms: 1000 } : null),
  };
  assert.equal(S.resolveDelegateArgs({ route: 'sick-route', model: 'glm-5.2', agent: 'claude' }, mixed, undefined, dueCtx).ok, true, 'a due probe passes the gate');
  const throttledRefused = S.resolveDelegateArgs({ route: 'also-throttled', model: 'm3', agent: 'claude' }, mixed, undefined, dueCtx);
  assert.equal(throttledRefused.ok, false);
  assert.deepEqual(throttledRefused.offers.map((o) => o.route), ['healthy-route', 'sick-route'], 'the due-probe route stays offered next to the healthy one');
});

// (meta): the gate is O(1) per resolution and the resolver NEVER reserves the
// probe itself (reservation is the MCP handler's job, exactly once per launch).
// "under 50 CPU ms" is a complexity property, so it is a work
// counter -- count the health-gate lookups (one per route, never one per route x
// model) rather than budgeting CPU time, which the host's load decides.
test('200 open-circuit routes -- one refusal, one gate lookup per route, offers empty; the resolver never reserves a probe', () => {
  const many = {
    default: { route: 'r0', model: 'm0', agents: ['claude', 'codex'] },
    routes: Array.from({ length: 200 }, (_, i) => ({ route: `r${i}`, model: `m${i}`, models: [`m${i}`], agents: ['claude', 'codex'] })),
  };
  let gateLookups = 0;
  const allOpenCtx = {
    identityRows: [],
    policyByMaker: {},
    prefs: {},
    circuitFor: () => { gateLookups += 1; return { open: true, probe_due: false, retry_after_ms: 60000 }; },
    admissionFor: () => null,
  };
  const refused = S.resolveDelegateArgs(
    { agent: 'claude' }, many, undefined, allOpenCtx,
    { session: { lane: 'routed', model: 'm0', route_id: 'r0' } },
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'delegate_pref_unresolvable');
  assert.equal(refused.cause, 'route_unavailable');
  assert.equal(refused.excluded[0].reason, 'circuit_open');
  assert.deepEqual(refused.offers, [], 'every route sick -- offers must be empty');
  // One lookup for the pinned pair, then one per offered route -- the gate's work is
  // linear in the route count, whatever the host is doing (llm/worker-delegate-args.js:151,176).
  assert.equal(gateLookups, many.routes.length + 1, `the health gate runs once per route (saw ${gateLookups})`);

  // 200 due-probe routes: the pick passes with probe_due:true and the resolver
  // never touches the circuit KV (provider-health-state is the handler's seam).
  const allDueCtx = { ...allOpenCtx, circuitFor: () => ({ open: true, probe_due: true, retry_after_ms: 60000 }) };
  const phs = require('../../../llm/provider-health-state');
  const calls = [];
  const originalReserve = phs.reserveProviderModelCircuitProbe;
  phs.reserveProviderModelCircuitProbe = (...args) => { calls.push(args); return null; };
  try {
    const passed = S.resolveDelegateArgs(
      { agent: 'claude' }, many, undefined, allDueCtx,
      { session: { lane: 'routed', model: 'm0', route_id: 'r0' } },
    );
    assert.equal(passed.ok, true);
    assert.equal(passed.probe_due, true);
  } finally {
    phs.reserveProviderModelCircuitProbe = originalReserve;
  }
  assert.deepEqual(calls, [], 'the resolver never reserves the probe -- the MCP handler owns that call');
});

// ---------------------------------------------------------------------------
// The SECOND input to the health gate -- the
// box's own origin reachability. A stored pick (session/default rung) whose route
// this machine cannot reach is refused here, with the same shapes; an explicit
// route/model never passes through the gate; no availability = no gate.
// ---------------------------------------------------------------------------

// The default rung names R (in the listing, serving claude); this box's origin probe
// says R is unreachable but zai-default is reachable. `ok`/`checkedAt` are the
// /api/models/availability envelope's own fields.
S.unreachableDefaultPref = { lane: 'routed', model: 'claude-sonnet-5', route_id: 'anthropic-oauth' };
S.originUnreachableAvailability = {
  ok: true,
  instanceId: 'box-a',
  checkedAt: '2026-10-27T00:00:00.000Z',
  routes: [
    { id: 'anthropic-oauth', origin: 'https://gw.example/v1', reach: 'unreachable' },
    { id: 'zai-default', origin: 'https://api.z.ai/v1', reach: 'reachable' },
  ],
};
S.ownOriginCtx = (availability) => ({ identityRows: [], policyByMaker: {}, prefs: {}, circuitFor: () => null, admissionFor: () => null, availability });

test('a stored default pick on an origin this box cannot reach is default_route_not_servable, cause route_unavailable, offers drop it', () => {
  const result = S.resolveDelegateArgs(
    { agent: 'claude' }, S.listing, undefined, S.ownOriginCtx(S.originUnreachableAvailability),
    { default: S.unreachableDefaultPref },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'default_route_not_servable');
  assert.equal(result.cause, 'route_unavailable');
  assert.equal(result.source, 'default');
  assert.equal(result.agent, 'claude');
  assert.deepEqual(result.default, { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: [] });
  // The default-rung refusal carries the SAME excluded[0] row as the
  // stored-pick one -- the lead must be able to see WHICH origin and when it was probed.
  assert.deepEqual(result.excluded, [{
    registry_id: 'anthropic-oauth',
    reason: 'origin_unreachable',
    origin: 'https://gw.example/v1',
    reach: 'unreachable',
    checked_at: '2026-10-27T00:00:00.000Z',
  }]);
  const offered = result.eligible.map((o) => o.route);
  assert.ok(offered.includes('zai-default'), `eligible names the reachable alternative (saw ${JSON.stringify(offered)})`);
  assert.equal(offered.includes('anthropic-oauth'), false, 'eligible never names the unreachable route');
});

test('a stored session pick on an origin this box cannot reach is delegate_pref_unresolvable, cause route_unavailable, excluded[0].reason origin_unreachable', () => {
  const result = S.resolveDelegateArgs(
    { agent: 'claude' }, S.listing, undefined, S.ownOriginCtx(S.originUnreachableAvailability),
    { session: { lane: 'routed', model: 'claude-sonnet-5', route_id: 'anthropic-oauth' } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'delegate_pref_unresolvable');
  assert.equal(result.cause, 'route_unavailable');
  assert.equal(result.source, 'session');
  assert.deepEqual(result.pref, { lane: 'routed', model: 'claude-sonnet-5', route_id: 'anthropic-oauth' });
  assert.equal(result.excluded[0].reason, 'origin_unreachable');
  assert.equal(result.excluded[0].registry_id, 'anthropic-oauth');
  assert.equal(result.excluded[0].origin, 'https://gw.example/v1');
  assert.equal(result.excluded[0].reach, 'unreachable');
  assert.equal(result.excluded[0].checked_at, '2026-10-27T00:00:00.000Z');
  assert.equal(result.offers.some((o) => o.route === 'anthropic-oauth'), false, 'offers exclude the unreachable route');

  // The sentence names the origin -- never "is no longer configured" (the route
  // IS configured; this machine cannot dial its origin).
  const body = JSON.parse(S.delegateArgsError(result.code, result).message);
  assert.equal(body.detail, 'The stored session delegate route "anthropic-oauth" cannot be reached from this machine (origin https://gw.example/v1, checked 2026-10-27T00:00:00.000Z) -- name a route this machine can reach, or pick one in the model picker');
  assert.match(body.detail, /cannot be reached from this machine/);
  assert.match(body.detail, /https:\/\/gw\.example\/v1/);
  assert.doesNotMatch(body.detail, /no longer configured/);
});

test('the default_route_not_servable sentence for an origin refusal names the origin too', () => {
  const result = S.resolveDelegateArgs(
    { agent: 'claude' }, S.listing, undefined, S.ownOriginCtx(S.originUnreachableAvailability),
    { default: S.unreachableDefaultPref },
  );
  const body = JSON.parse(S.delegateArgsError(result.code, result).message);
  assert.equal(body.cause, 'route_unavailable');
  assert.equal(body.detail, 'The default route anthropic-oauth cannot be reached from this machine (origin https://gw.example/v1, checked 2026-10-27T00:00:00.000Z) -- name a route this machine can reach, or pick one in the model picker');
  assert.match(body.detail, /cannot be reached from this machine/);
  assert.match(body.detail, /https:\/\/gw\.example\/v1/);
  assert.doesNotMatch(body.detail, /not in the worker route feed/);

  // A null origin / missing probe time degrades honestly, never prints "null" or a bare comma.
  const anon = S.resolveDelegateArgs(
    { agent: 'claude' }, S.listing, undefined,
    S.ownOriginCtx({ ok: true, routes: [{ id: 'anthropic-oauth', reach: 'no_server' }] }),
    { default: S.unreachableDefaultPref },
  );
  const anonBody = JSON.parse(S.delegateArgsError(anon.code, anon).message);
  assert.equal(anonBody.detail, 'The default route anthropic-oauth cannot be reached from this machine (origin unknown) -- name a route this machine can reach, or pick one in the model picker');
  assert.equal(anon.excluded[0].checked_at, null);
});

test('an explicit route/model pair never passes the origin gate -- ok, lane routed, source explicit', () => {
  const ctx = S.ownOriginCtx(S.originUnreachableAvailability);
  assert.deepEqual(
    S.resolveDelegateArgs({ route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude' }, S.listing, undefined, ctx),
    S.withDecision({ ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }),
  );
  // `route` alone is explicit too -- the gate is only for the stored-pick path.
  assert.deepEqual(
    S.resolveDelegateArgs({ route: 'anthropic-oauth', agent: 'claude' }, S.listing, undefined, ctx),
    S.withDecision({ ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }),
  );
});

test('missing availability, an absent route row, and reach unknown/reachable all leave today\'s result byte-identical', () => {
  const base = { identityRows: [], policyByMaker: {}, prefs: {}, circuitFor: () => null, admissionFor: () => null };
  const expected = S.resolveDelegateArgs({ agent: 'claude' }, S.listing, undefined, base, { default: S.unreachableDefaultPref });
  assert.deepEqual(expected, S.withDecision({ ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', lane: 'routed', source: 'default' }));
  // No availability at all.
  assert.deepEqual(S.resolveDelegateArgs({ agent: 'claude' }, S.listing, undefined, S.ownOriginCtx(null), { default: S.unreachableDefaultPref }), expected);
  // R absent from routes (the probe never saw it).
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'claude' }, S.listing, undefined, S.ownOriginCtx({ ok: true, checkedAt: 'x', routes: [{ id: 'zai-default', reach: 'reachable' }] }), { default: S.unreachableDefaultPref }),
    expected,
  );
  // R present but its verdict is not a refusal.
  for (const reach of ['reachable', 'unknown', 'no_server_later']) {
    assert.deepEqual(
      S.resolveDelegateArgs({ agent: 'claude' }, S.listing, undefined, S.ownOriginCtx({ ok: true, checkedAt: 'x', routes: [{ id: 'anthropic-oauth', origin: 'https://gw.example/v1', reach }] }), { default: S.unreachableDefaultPref }),
      expected,
      `reach=${reach} is not a refusal`,
    );
  }
  // A malformed availability value never throws and never gates.
  for (const junk of [undefined, 'nope', 42, {}, { routes: 'nope' }, { routes: [null] }]) {
    assert.deepEqual(
      S.resolveDelegateArgs({ agent: 'claude' }, S.listing, undefined, S.ownOriginCtx(junk), { default: S.unreachableDefaultPref }),
      expected,
      `availability=${JSON.stringify(junk)} is "no gate"`,
    );
  }
});

test('originReachabilityRefusal: only unreachable/no_server refuse; reachable/unknown/missing-row/null availability answer null', () => {
  const avail = (routes, checkedAt = '2026-10-27T00:00:00.000Z') => ({ ok: true, checkedAt, routes });
  assert.deepEqual(
    S.originReachabilityRefusal('r1', avail([{ id: 'r1', origin: 'https://gw.example/v1', reach: 'no_server' }])),
    { registry_id: 'r1', reason: 'origin_unreachable', origin: 'https://gw.example/v1', reach: 'no_server', checked_at: '2026-10-27T00:00:00.000Z' },
  );
  assert.deepEqual(
    S.originReachabilityRefusal('r1', avail([{ id: 'r1', reach: 'unreachable' }])),
    { registry_id: 'r1', reason: 'origin_unreachable', origin: null, reach: 'unreachable', checked_at: '2026-10-27T00:00:00.000Z' },
  );
  for (const reach of ['reachable', 'unknown', '']) {
    assert.equal(S.originReachabilityRefusal('r1', avail([{ id: 'r1', reach }])), null, `reach=${JSON.stringify(reach)} does not refuse`);
  }
  assert.equal(S.originReachabilityRefusal('r1', avail([{ id: 'other', reach: 'unreachable' }])), null, 'a missing row does not refuse');
  assert.equal(S.originReachabilityRefusal('r1', null), null);
  assert.equal(S.originReachabilityRefusal('r1', undefined), null);
  assert.equal(S.originReachabilityRefusal('r1', { ok: false }), null);
  assert.equal(S.originReachabilityRefusal('r1', { routes: [null, { id: 'r1' }] }), null, 'a row with no reach does not refuse');
  assert.equal(S.originReachabilityRefusal(undefined, avail([{ id: 'r1', reach: 'unreachable' }])), null, 'an absent route id matches no row');
});

// (delegated-worker stop verb): memda_stop_worker is listed by the MCP contract with that schema.
test('memda_stop_worker: contract tool carries the input and output schema', () => {
  const contract = require('../../../mcp-contract');
  const tool = contract.MCP_TOOLS.find((item) => item.name === 'memda_stop_worker');
  assert.ok(tool, 'memda_stop_worker is listed');
  assert.deepEqual(tool.inputSchema.required, ['ctm_session_id']);
  assert.deepEqual(tool.inputSchema.properties.mode.enum, ['after_turn', 'now']);
  assert.equal(tool.inputSchema.properties.mode.default, 'after_turn');
  assert.equal(tool.inputSchema.properties.reason.maxLength, 512);
  assert.equal(tool.inputSchema.properties.grace_ms.minimum, 15000);
  assert.equal(tool.inputSchema.properties.grace_ms.maximum, 600000);
  assert.equal(tool.inputSchema.properties.grace_ms.default, 120000);
  for (const key of ['accepted', 'code', 'ctm_session_id', 'generation', 'mode', 'status', 'stop_record_at_ms', 'next_step']) {
    assert.ok(tool.outputSchema.properties[key], `outputSchema declares ${key}`);
  }
});

// (owned-path progress): a no-write advisory wakes a waiting lead, so woke_on can say so.
test('memda_worker_wait: outputSchema woke_on enum includes advisory', () => {
  const contract = require('../../../mcp-contract');
  const tool = contract.MCP_TOOLS.find((item) => item.name === 'memda_worker_wait');
  assert.ok(tool, 'memda_worker_wait is listed');
  assert.ok(tool.outputSchema.properties.woke_on.enum.includes('advisory'));
  assert.ok(tool.outputSchema.properties.woke_on.enum.includes('generation'));
});