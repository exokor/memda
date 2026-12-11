'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');

// @test-inputs: ../../../public/index.html ../../../lib/claude-model-truth.js ../../../public/js/index/



// The ONE reserved
// delegate alias. A lead's SUBAGENTS ask the proxy for `memda-worker`; a lead session's own model can
// never be it. On 2026-10-25 a lead session's SessionStart hook reported the alias as a concrete
// model, that `resolved` fact outranked the real `selection=claude-opus-5-5`, and the chip read
// "Memda Worker" for ~15 minutes. The alias is refused by value in the decoder, in admission and in
// the compatibility projection, and ignored by the shared presenter — while the historical ledger row
// itself is left untouched for audit.
S.describe('the reserved delegate alias is never a lead model', () => {
  const { WORKER_MODEL_ALIAS } = require('../../../lib/model-proxy/lead-worker-picks');
  const { compatibilityModelFact } = require('../../../lib/coding-session-model-projection');
  const isReservedWorkerModel = S.modelAdapters.isReservedWorkerModel;
  const owner = Object.freeze({ ctmSessionId: 'ctm-wp0', agentType: 'claude', providerSessionId: 'provider-wp0', processGeneration: 3 });
  const codexOwner = Object.freeze({ ...owner, agentType: 'codex' });
  // The label map deliberately gives the alias the incident's own display name, so a leaked fact would
  // read "Memda Worker" in the rendered chip text instead of failing on an unrelated formatting detail.
  const LABELS = { 'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5': 'Sonnet 5', 'memda-worker': 'Memda Worker' };
  const labelFor = (id) => LABELS[id] || id;
  const fact = (value, source, observedAtMs, selectionKind = 'concrete') =>
    ({ value, providerId: null, selectionKind, effort: null, source, observedAtMs, sourceRevision: null });
  const observation = (overrides = {}) => ({
    ctmSessionId: 'ctm-wp0', agentType: 'claude', providerSessionId: 'provider-wp0', processGeneration: 3,
    kind: 'resolved', value: WORKER_MODEL_ALIAS, providerId: null, selectionKind: 'concrete', effort: null,
    source: 'hook:SessionStart', observedAtMs: 10, sourceRevision: null, outcome: null, ...overrides,
  });
  // The incident row: the real Opus selection arrived first, the hook's alias "resolution" 10 ms later,
  // and no turn had completed yet.
  const incidentState = () => ({
    ctmSessionId: 'ctm-wp0', agentType: 'claude', providerSessionId: 'provider-wp0', processGeneration: 3, revision: 2,
    selection: fact('claude-opus-5-5', 'transcript:identity', 20),
    resolved: fact(WORKER_MODEL_ALIAS, 'hook:SessionStart', 30),
    lastCompletedTurn: null,
  });
  const aliasOnlyState = () => ({
    ctmSessionId: 'ctm-wp0', agentType: 'claude', providerSessionId: 'provider-wp0', processGeneration: 3, revision: 1,
    selection: null,
    resolved: fact(WORKER_MODEL_ALIAS, 'hook:SessionStart', 30),
    lastCompletedTurn: null,
  });

  S.test('the pinned alias is the value this incident was reported with', () => {
    assert.equal(WORKER_MODEL_ALIAS, 'memda-worker');
  });

  S.test('a SessionStart hook naming the reserved alias emits no observation', () => {
    for (const model of [WORKER_MODEL_ALIAS, ' MEMDA-Worker ']) {
      assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner,
        { hook_event_name: 'SessionStart', session_id: 'provider-wp0', model }, 1234), [], model);
    }
    // A PostModelSwitch record keeps its real requested alias and gains no alias resolution.
    assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner, {
      hook_event_name: 'PostModelSwitch', session_id: 'provider-wp0', requested_model: 'haiku', to_model: WORKER_MODEL_ALIAS,
    }, 1234).map((row) => [row.kind, row.value, row.selectionKind]), [['selection', 'haiku', 'alias']]);
  });

  S.test('real models and normal CLI aliases keep their existing hook behavior', () => {
    assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner,
      { hook_event_name: 'SessionStart', session_id: 'provider-wp0', model: 'claude-opus-5-5' }, 1234)
      .map((row) => [row.kind, row.value, row.selectionKind]), [['resolved', 'claude-opus-5-5', 'concrete']]);
    assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner,
      { hook_event_name: 'SessionStart', session_id: 'provider-wp0', model: 'opusplan' }, 1234), []);
    assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner, {
      hook_event_name: 'PostModelSwitch', session_id: 'provider-wp0', requested_model: 'fable', to_model: 'claude-fable-5-1',
    }, 1234).map((row) => [row.kind, row.value, row.selectionKind]),
    [['selection', 'fable', 'alias'], ['resolved', 'claude-fable-5-1', 'concrete']]);
  });

  S.test('Codex settings and turn-context alias evidence never becomes a lead fact', () => {
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [{ type: 'event_msg', timestamp: 10, ordinal: 1,
      payload: { type: 'thread_settings_applied', thread_id: 'provider-wp0',
        thread_settings: { model: WORKER_MODEL_ALIAS, reasoning_effort: 'high' } } }]), []);
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [
      { type: 'turn_context', timestamp: 10, payload: { model: ' MEMDA-WORKER ', turn_id: 't1', effort: 'high' } },
      { type: 'event_msg', timestamp: 11, payload: { type: 'task_complete', turn_id: 't1' } },
    ]), []);
    // An actual Codex model on the same records still emits its settings facts.
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [{ type: 'event_msg', timestamp: 10, ordinal: 1,
      payload: { type: 'thread_settings_applied', thread_id: 'provider-wp0', thread_settings: { model: 'gpt-5.5-codex' } } }])
      .map((row) => [row.kind, row.value, row.selectionKind]),
    [['selection', 'gpt-5.5-codex', 'concrete'], ['resolved', 'gpt-5.5-codex', 'concrete']]);
  });

  S.test('admission refuses the alias even when a caller marks it concrete', () => {
    const cases = [
      { kind: 'selection', selectionKind: 'concrete', source: 'hook:SessionStart', outcome: null },
      { kind: 'selection', selectionKind: 'alias', source: 'hook:SessionStart', outcome: null },
      { kind: 'resolved', selectionKind: 'concrete', source: 'hook:SessionStart', outcome: null },
      { kind: 'completed-turn', selectionKind: 'concrete', source: 'transcript:turn', outcome: 'completed' },
    ];
    for (const shape of cases) {
      const result = S.reduceModelObservation(null, observation(shape));
      assert.equal(result.changed, false, shape.kind);
      assert.equal(result.rejected, 'invalid', shape.kind);
      assert.equal(result.state, null, shape.kind);
    }
    assert.equal(S.reduceModelObservation(null, observation({ value: ' MEMDA-Worker ', selectionKind: 'concrete' })).rejected, 'invalid');
    // A real resolution through the same path is still accepted.
    assert.equal(S.reduceModelObservation(null, observation({ value: 'claude-opus-5-5' })).state.resolved.value, 'claude-opus-5-5');
  });

  S.test('a historical ledger row carrying the alias still validates, so the ledger loads', () => {
    const row = incidentState();
    assert.equal(S.validateModelState(row), true);
    assert.equal(S.validateModelState({ ...row, resolved: fact('claude-opus-5-5', 'hook:SessionStart', 30) }), true);
    // The historical fact is refused as NEW evidence for the same row, and the row is returned unchanged.
    const result = S.reduceModelObservation(row, observation({ kind: 'resolved' }));
    assert.equal(result.rejected, 'invalid');
    assert.equal(result.changed, false);
    assert.equal(result.state, row);
  });

  S.test('the compatibility projection skips the alias and keeps the real selection/turn', () => {
    const state = incidentState();
    const snapshot = JSON.parse(JSON.stringify(state));
    const chosen = compatibilityModelFact(state);
    assert.equal(chosen.value, 'claude-opus-5-5');
    assert.equal(chosen.source, 'transcript:identity');
    assert.deepEqual(state, snapshot, 'the historical row is never mutated');
    // A newer real completed turn still wins by the existing precedence.
    const withTurn = { ...incidentState(), lastCompletedTurn: fact('claude-sonnet-5', 'transcript:turn', 40) };
    assert.equal(compatibilityModelFact(withTurn).value, 'claude-sonnet-5');
    // An alias-only row has no compatibility model at all.
    assert.equal(compatibilityModelFact(aliasOnlyState()), null);
  });

  S.test('the shared browser presenter shows Opus 5.5 for incident-shaped state, never the alias', () => {
    const state = incidentState();
    const presentation = S.MODEL_PRESENTATION.presentLeadModel(state, null, WORKER_MODEL_ALIAS);
    assert.equal(presentation.modelId, 'claude-opus-5-5');
    assert.equal(presentation.state, 'selected-awaiting-turn');
    const view = S.MODEL_PRESENTATION.sessionModelChipView(presentation, state, WORKER_MODEL_ALIAS, false, { labelFor }, null);
    assert.equal(view.modelId, 'claude-opus-5-5');
    assert.equal(view.text, 'Opus 5.5');
    assert.doesNotMatch(view.text, /Memda Worker/);
    assert.doesNotMatch(view.title, /memda-worker/i);
  });

  S.test('an alias-only ledger presents unknown', () => {
    const state = aliasOnlyState();
    const presentation = S.MODEL_PRESENTATION.presentLeadModel(state, null, null);
    assert.equal(presentation.modelId, null);
    assert.equal(presentation.state, 'unknown');
    const view = S.MODEL_PRESENTATION.sessionModelChipView(presentation, state, '', false, { labelFor }, null);
    assert.equal(view.modelId, null);
    assert.equal(view.unknown, true);
    assert.equal(view.text, 'Model unavailable');
    assert.doesNotMatch(JSON.stringify(view), /memda-worker/i);
  });

  S.test('legacy raw desktop model-id paths do not display the alias', () => {
    // (a) the raw fallback id a legacy caller hands the presenter.
    const legacy = S.MODEL_PRESENTATION.presentLeadModel({}, null, WORKER_MODEL_ALIAS);
    assert.equal(legacy.modelId, null);
    assert.equal(legacy.state, 'unknown');
    // (b) a session whose raw `model_id` is the alias with no typed ledger at all.
    const view = S.MODEL_PRESENTATION.sessionModelChipView({}, null, WORKER_MODEL_ALIAS, false, { labelFor }, null);
    assert.doesNotMatch(JSON.stringify(view), /memda-worker/i);
    // (c) the compatibility entry point a legacy caller uses.
    const raw = S.MODEL_PRESENTATION.presentLeadModelCompat(WORKER_MODEL_ALIAS, null, null, null);
    assert.doesNotMatch(JSON.stringify(raw), /memda-worker/i);
  });

  S.test('the browser mirror stays in parity with the exported server constant', () => {
    const source = fs.readFileSync(S.__require.resolve('../public/js/coding-session-model-presentation'), 'utf8');
    assert.match(source, new RegExp(`RESERVED_MODEL_ALIAS\\s*=\\s*'${WORKER_MODEL_ALIAS}'`),
      'the browser mirror literal must equal the exported server constant');
    for (const spelling of [WORKER_MODEL_ALIAS, ' MEMDA-Worker ', 'MEMDA-WORKER']) {
      assert.equal(isReservedWorkerModel(spelling), true, spelling);
      const state = { ...aliasOnlyState(), resolved: fact(spelling, 'hook:SessionStart', 30) };
      assert.equal(S.MODEL_PRESENTATION.presentLeadModel(state, null, null).state, 'unknown', spelling);
    }
    for (const value of ['claude-opus-5-5', 'claude-opus-5-5[1m]', 'memda-worker-2', '', null, 42]) {
      assert.equal(isReservedWorkerModel(value), false, String(value));
    }
  });

  // The alias was checked BEFORE `modelClass` stripped the existing `[1m]` id
  // marker, so the SAME reserved alias spelled `memda-worker[1m]` walked through every guard (and,
  // through the raw-id fallbacks, could even be displayed as a concrete model). The marker is part of
  // the id, so the guard must normalise it exactly the way `modelClass` does — one alias, one marker,
  // no blacklist of lookalikes.
  S.test('the reserved alias WITH the existing [1m] marker is the same internal id', () => {
    for (const spelling of ['memda-worker[1m]', ' MEMDA-Worker[1M] ', 'Memda-Worker[1m]']) {
      assert.equal(isReservedWorkerModel(spelling), true, spelling);
    }
    // Exactly one marker, and only the reserved alias: nothing else becomes internal by stripping it.
    for (const value of ['claude-opus-5-5[1m]', 'memda-worker-2[1m]', 'memda-worker[1m][1m]', 'memda-worker1m', '[1m]',
      'worker[1m]', 'sonnet[1m]']) {
      assert.equal(isReservedWorkerModel(value), false, value);
    }
  });

  S.test('the marked alias is refused by every Claude and Codex decoder', () => {
    const marked = WORKER_MODEL_ALIAS + '[1m]';
    // Claude transcript: identity attachment and assistant turn, in the same mixed case/space the raw
    // `model_id` arrives in.
    assert.deepEqual(S.modelAdapters.claudeModelObservations(owner, [
      { type: 'attachment', timestamp: 10, uuid: 'wp0-marked', attachment: { type: 'model', identity: { modelId: marked } } },
      { type: 'assistant', timestamp: 20, uuid: 'wp0-marked-turn', message: { model: ' MEMDA-WORKER[1m] ' } },
    ]), []);
    assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner,
      { hook_event_name: 'SessionStart', session_id: 'provider-wp0', model: marked }, 1234), []);
    assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner, {
      hook_event_name: 'PostModelSwitch', session_id: 'provider-wp0', requested_model: 'haiku', to_model: marked,
    }, 1234).map((row) => [row.kind, row.value, row.selectionKind]), [['selection', 'haiku', 'alias']]);
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [{ type: 'event_msg', timestamp: 10, ordinal: 1,
      payload: { type: 'thread_settings_applied', thread_id: 'provider-wp0',
        thread_settings: { model: marked, reasoning_effort: 'high' } } }]), []);
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [
      { type: 'turn_context', timestamp: 10, payload: { model: marked, turn_id: 't1', effort: 'high' } },
      { type: 'event_msg', timestamp: 11, payload: { type: 'task_complete', turn_id: 't1' } },
    ]), []);
    // A real Claude `[1m]` concrete id on the same records is still accepted, marker and all.
    assert.deepEqual(S.modelAdapters.claudeModelObservations(owner, [
      { type: 'attachment', timestamp: 10, uuid: 'wp0-1m', attachment: { type: 'model', identity: { modelId: 'claude-opus-5-5[1m]' } } },
      { type: 'assistant', timestamp: 20, uuid: 'wp0-1m-turn', message: { model: 'claude-opus-5-5[1m]' } },
    ]).map((row) => [row.kind, row.value, row.selectionKind]), [
      ['selection', 'claude-opus-5-5[1m]', 'concrete'], ['resolved', 'claude-opus-5-5', 'concrete'],
      ['completed-turn', 'claude-opus-5-5', 'concrete'],
    ]);
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [{ type: 'event_msg', timestamp: 10, ordinal: 1,
      payload: { type: 'thread_settings_applied', thread_id: 'provider-wp0',
        thread_settings: { model: 'gpt-5.5-codex[1m]' } } }]).map((row) => [row.kind, row.value]),
    [['selection', 'gpt-5.5-codex[1m]'], ['resolved', 'gpt-5.5-codex[1m]']]);
  });

  S.test('admission refuses the marked alias and a historical marked row never headlines', () => {
    const marked = WORKER_MODEL_ALIAS + '[1m]';
    for (const shape of [
      { kind: 'selection', selectionKind: 'concrete', source: 'hook:SessionStart', outcome: null },
      { kind: 'resolved', selectionKind: 'concrete', source: 'hook:SessionStart', outcome: null },
      { kind: 'completed-turn', selectionKind: 'concrete', source: 'transcript:turn', outcome: 'completed' },
    ]) {
      const result = S.reduceModelObservation(null, observation({ value: marked, ...shape }));
      assert.equal(result.changed, false, shape.kind);
      assert.equal(result.rejected, 'invalid', shape.kind);
    }
    // The marked value still validates as a STORED row, so the ledger loads; it is simply not a model.
    const aliasOnly = { ...aliasOnlyState(), resolved: fact(marked, 'hook:SessionStart', 30) };
    assert.equal(S.validateModelState(aliasOnly), true);
    assert.equal(compatibilityModelFact(aliasOnly), null);
    const incident = { ...incidentState(), resolved: fact(marked, 'hook:SessionStart', 30) };
    assert.equal(S.validateModelState(incident), true);
    assert.equal(compatibilityModelFact(incident).value, 'claude-opus-5-5');
    // Re-ingesting the historical row's own alias fact is refused, and the row is returned unchanged.
    const result = S.reduceModelObservation(incident, observation({ value: marked }));
    assert.equal(result.rejected, 'invalid');
    assert.equal(result.state, incident);
  });

  S.test('the browser presenter refuses the marked alias on every raw-id path', () => {
    const marked = WORKER_MODEL_ALIAS + '[1m]';
    const markedResolved = { ...incidentState(), resolved: fact(marked, 'hook:SessionStart', 30) };
    const presentation = S.MODEL_PRESENTATION.presentLeadModel(markedResolved, null, marked);
    assert.equal(presentation.modelId, 'claude-opus-5-5');
    assert.equal(S.MODEL_PRESENTATION.presentLeadModel({ ...aliasOnlyState(), resolved: fact(marked, 'hook:SessionStart', 30) },
      null, null).state, 'unknown');
    // The raw session `model_id` can neither headline nor title the chip, nor become its token id.
    const state = aliasOnlyState();
    const view = S.MODEL_PRESENTATION.sessionModelChipView({}, null, marked, false, { labelFor }, null);
    assert.equal(view.modelId, null);
    assert.doesNotMatch(JSON.stringify(view), /memda-worker/i);
    const decorated = S.MODEL_PRESENTATION.nativeModelChipDecoration(S.MODEL_PRESENTATION.presentLeadModel(state, null, null),
      state, marked, false, null);
    assert.equal(decorated.tokenModelId, null);
    assert.doesNotMatch(JSON.stringify(decorated), /memda-worker/i);
  });

  // With the alias blanked but nothing else to project, the no-ledger compat entry
  // still answered `state: 'observed'` with an EMPTY model id — an "observed" claim about nothing. The
  // internal alias has no model evidence behind it, so it takes the presenter's existing true unknown.
  S.test('a direct compat call with the reserved alias and no ledger is the true unknown', () => {
    const trueUnknown = S.MODEL_PRESENTATION.presentLeadModelCompat('opaque-model-id', null, null,
      { model_owner: null, model_observation_health: null, model_switch_event: null });
    assert.equal(trueUnknown.state, 'unknown');
    assert.equal(trueUnknown.modelId, null);
    for (const spelling of [WORKER_MODEL_ALIAS, ' MEMDA-Worker ', 'MEMDA-WORKER', WORKER_MODEL_ALIAS + '[1m]', ' MEMDA-Worker[1M] ']) {
      const raw = S.MODEL_PRESENTATION.presentLeadModelCompat(spelling, null, null, null);
      assert.equal(raw.state, 'unknown', spelling);
      assert.equal(raw.modelId, null, spelling);
      assert.equal(raw.observedModelId, null, spelling);
      assert.deepEqual(raw, trueUnknown, spelling);
      assert.doesNotMatch(JSON.stringify(raw), /memda-worker/i, spelling);
    }
    // Every other empty/no-model path keeps its established behavior.
    assert.deepEqual(S.MODEL_PRESENTATION.presentLeadModelCompat('', null, null, null),
      { modelId: '', observedModelId: '', state: 'observed' });
    assert.deepEqual(S.MODEL_PRESENTATION.presentLeadModelCompat(null, null, null, null),
      { modelId: '', observedModelId: '', state: 'observed' });
    assert.deepEqual(S.MODEL_PRESENTATION.presentLeadModelCompat('gpt-5.5', null, null),
      { modelId: 'gpt-5.5', observedModelId: 'gpt-5.5', state: 'observed' });
    // A live pending transition is a REQUEST about the target, not a claim about the alias, so it
    // keeps its established projection (and still never echoes the alias as an observed id).
    const pending = S.MODEL_PRESENTATION.presentLeadModelCompat(WORKER_MODEL_ALIAS,
      { state: 'awaiting_turn', model_id: 'gpt-6.1-sol' }, null, null);
    assert.deepEqual(pending, { modelId: 'gpt-6.1-sol', observedModelId: '', state: 'awaiting_turn' });
  });
});

S.describe('claude-model-truth: module purity', () => {
  S.test('does not require fs/path/db', () => {
    const src = require('fs').readFileSync(S.__require.resolve('../lib/claude-model-truth'), 'utf8');
    assert.doesNotMatch(src, /require\(\s*['"](?:fs|path|node:fs|node:path|\.\.\/db|\.\/db)['"]\s*\)/);
  });

  S.test('SOURCE_RANK matches the specified order exactly', () => {
    assert.deepEqual(S.SOURCE_RANK, {
      'hook:PostModelSwitch': 3,
      'hook:SessionStart': 3,
      'transcript:identity': 2,
      'transcript:turn': 1,
      'db:restore': 0,
    });
  });
});

// Property/meta test over 1,000 seeded pseudo-random observation sequences.
S.describe('claude-model-truth: property test over random sequences', () => {
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function rand() {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const SOURCES = Object.keys(S.SOURCE_RANK);
  const RESOLVED_VALUES = ['claude-opus-5', 'claude-opus-5[1m]', 'claude-sonnet-5', 'claude-fable-5-1', '<synthetic>', 'sonnet'];
  const SELECTED_VALUES = ['opusplan', 'opus', 'opus[1m]', 'sonnet', 'default', 'claude-opus-5', 'claude-fable-5-1[1m]', 'gpt-5'];

  const KIND_SOURCES = {
    resolved: ['hook:PostModelSwitch', 'hook:SessionStart', 'transcript:identity', 'db:restore'],
    selected: ['hook:PostModelSwitch', 'hook:SessionStart', 'transcript:identity', 'db:restore'],
    turn: ['transcript:turn', 'db:restore'],
  };

  function randomObs(rand, kind) {
    const sources = KIND_SOURCES[kind];
    const source = sources[Math.floor(rand() * sources.length)];
    const value = kind === 'selected'
      ? SELECTED_VALUES[Math.floor(rand() * SELECTED_VALUES.length)]
      : RESOLVED_VALUES[Math.floor(rand() * RESOLVED_VALUES.length)];
    const observedAtMs = Math.floor(rand() * 20000);
    return { kind, value, source, observedAtMs };
  }

  S.test('1000 seeded random sequences preserve ledger invariants', () => {
    const kinds = ['selected', 'resolved', 'turn'];
    for (let seed = 1; seed <= 1000; seed += 1) {
      const rand = mulberry32(seed);
      const ledger = S.createClaudeModelTruth();
      const sid = `seq-${seed}`;
      const len = 3 + Math.floor(rand() * 12);
      let sawLiveResolved = false;

      for (let i = 0; i < len; i += 1) {
        const kind = kinds[Math.floor(rand() * kinds.length)];
        const obs = randomObs(rand, kind);

        assert.doesNotThrow(() => ledger.observe(sid, obs));
        const { view } = ledger.observe(sid, obs);

        if (kind === 'resolved' && obs.source !== 'db:restore') {
          const norm = S.normalizeClaudeModelId(obs.value);
          if (norm) sawLiveResolved = true;
        }

        // Invariant 1: resolved non-null => source set and observedAtMs > 0 is NOT required
        // (observedAtMs may legitimately be 0 for a t=0 hook push); assert source is always set
        // and is a valid SOURCE_RANK key whenever resolved is non-null.
        if (view.resolved !== null) {
          assert.ok(SOURCES.includes(view.source), `source must be a valid key, got ${view.source}`);
          assert.equal(view.source, view.resolved.source);
          assert.ok(view.observedAtMs >= 0);

          // Invariant 2: resolved.id always passes normalizeClaudeModelId.
          const renorm = S.normalizeClaudeModelId(view.resolved.id);
          assert.ok(renorm !== null, `resolved.id ${view.resolved.id} must pass normalizeClaudeModelId`);
          assert.equal(renorm.id, view.resolved.id);
        }

        // Invariant 3: once any live resolved observation has been accepted, a db:restore
        // value never becomes/stays the current resolved value.
        if (sawLiveResolved && view.resolved !== null) {
          assert.notEqual(view.resolved.source, 'db:restore');
        }
      }
    }
  });

  S.test('same-class equal-timestamp observations are order-independent when values are equal', () => {
    for (let seed = 1; seed <= 1000; seed += 1) {
      const rand = mulberry32(seed + 999999);
      const value = RESOLVED_VALUES[Math.floor(rand() * RESOLVED_VALUES.length)];
      const norm = S.normalizeClaudeModelId(value);
      if (!norm) continue; // only meaningful when the value is a valid resolved id
      const source = 'transcript:identity';
      const observedAtMs = Math.floor(rand() * 1000);

      const a = S.createClaudeModelTruth();
      assert.doesNotThrow(() => {
        a.observe('x', { kind: 'resolved', value, source, observedAtMs });
        a.observe('x', { kind: 'resolved', value, source, observedAtMs });
      });
      const b = S.createClaudeModelTruth();
      assert.doesNotThrow(() => {
        b.observe('x', { kind: 'resolved', value, source, observedAtMs });
        b.observe('x', { kind: 'resolved', value, source, observedAtMs });
      });
      assert.equal(a.view('x').resolved.id, b.view('x').resolved.id);
      assert.equal(a.view('x').resolved.id, norm.id);
    }
  });
});

// Re-adding a global-settings read is a TEST FAILURE, not a review catch. The whole
// point is that no file outside the session's own transcript can name its model, so
// the ban is on the SOURCE TEXT — comments included, because a stale comment is how the heuristic
// grew back the last two times.
S.describe('the source-text ban', () => {
  const fs = require('fs');
  const path = require('path');
  const BANNED = ['settings.json', 'CC_ALIAS_MAP', 'shouldPreferClaudeSelectedModel', 'sessionActivityMs', '.claude.json', 'remote-settings'];
  const FILES = [
    'lib/coding-agent-models.js',
    'lib/claude-model-truth.js',
    'workers/read-pool-worker.js',
  ];
  for (const rel of FILES) {
    S.test(`${rel} names no global model-settings source`, () => {
      // Deliberately unguarded: a rename must fail loudly here, not silently pass.
      const text = fs.readFileSync(path.join(S.__dirname, '..', rel), 'utf8');
      for (const token of BANNED) {
        assert.equal(
          text.includes(token),
          false,
          `${rel} must not mention \`${token}\` — a Claude session's model comes only from its own transcript`,
        );
      }
    });
  }
});

// The browser model chip renders the truth this ledger produces.
// public/js/model-chip-label.js is the shared client script (window.CtmModelChip);
// its classifySelection() must never drift from this file's classifyClaudeSelection().
S.describe('CtmModelChip (public/js/model-chip-label.js): client/server parity', () => {
  const CtmModelChip = require('../../../public/js/model-chip-label.js');

  S.test('classifySelection matches lib/claude-model-truth classifyClaudeSelection over 12 inputs', () => {
    const inputs = [
      'opusplan',
      'opus[1m]',
      'claude-fable-5-1',
      'default',
      'gpt-5',
      '',
      null,
      undefined,
      'sonnet',
      'haiku[1m]',
      'claude-opus-5[1m]',
      '   ',
    ];
    for (const raw of inputs) {
      assert.deepEqual(
        CtmModelChip.classifySelection(raw),
        S.classifyClaudeSelection(raw),
        `classifySelection(${JSON.stringify(raw)}) must match the server ledger's classifyClaudeSelection`,
      );
    }
  });

  S.test('prettyModelName: explicit Claude family regex (opus|sonnet|haiku|fable|mythos), not the generic fallback', () => {
    assert.equal(CtmModelChip.prettyModelName('claude-opus-5'), 'Opus 5');
    assert.equal(CtmModelChip.prettyModelName('claude-fable-5-1[1m]'), 'Fable 5.1');
    assert.equal(CtmModelChip.prettyModelName('claude-mythos-5'), 'Mythos 5');
    assert.equal(CtmModelChip.prettyModelName('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  });

  S.test('prettyModelName: non-Claude branches (gpt/gemini/generic) match today\'s behavior', () => {
    assert.equal(CtmModelChip.prettyModelName('gpt-5.5'), 'GPT-5.5');
    assert.equal(CtmModelChip.prettyModelName('gpt-5-5'), 'GPT-5.5');
    assert.equal(CtmModelChip.prettyModelName('o3'), 'O3');
    assert.equal(CtmModelChip.prettyModelName('gemini-2.5-flash'), 'Gemini 2.5 Flash');
    assert.equal(CtmModelChip.prettyModelName('deepseek-v4-pro'), 'DeepSeek V4 Pro');
    assert.equal(CtmModelChip.prettyModelName(''), '');
  });

  // The mobile formatter this helper replaced stripped "provider/" and
  // "provider:" prefixes (stacked too) plus an "@YYYYMMDD" suffix. Losing that
  // regressed every non-Claude label on public/m ("Zai/glm 4.6").
  S.test('prettyModelName: strips provider prefixes (":" and "/") and an @date suffix', () => {
    assert.equal(CtmModelChip.prettyModelName('zai/glm-4.6'), 'Glm 4.6');
    assert.equal(CtmModelChip.prettyModelName('openrouter/anthropic/claude-opus-5'), 'Opus 5');
    assert.equal(CtmModelChip.prettyModelName('gpt-5.5@20260101'), 'GPT-5.5');
    assert.equal(CtmModelChip.prettyModelName('anthropic:claude-opus-5'), 'Opus 5');
  });

  S.test('headline: tags carry policy/alias + 1M, text is the resolved model name', () => {
    assert.deepEqual(
      CtmModelChip.headline({ model_id: 'claude-fable-5-1', model_selected: 'claude-fable-5-1[1m]' }),
      { text: 'Fable 5.1', tags: ['1M'] },
    );
    assert.deepEqual(
      CtmModelChip.headline({ model_id: 'claude-opus-5', model_selected: 'opusplan' }),
      { text: 'Opus 5', tags: ['Plan mode'] },
    );
    assert.deepEqual(
      CtmModelChip.headline({ model_id: 'claude-sonnet-5', model_selected: 'sonnet' }),
      { text: 'Sonnet 5', tags: ['sonnet'] },
    );
    assert.deepEqual(
      CtmModelChip.headline({ model_id: '', model_selected: '' }),
      { text: '', tags: [] },
    );
  });

  S.test('title: omits empty segments, formats source, and appends "as of" from model_observed_at', () => {
    const observedAt = new Date(2026, 0, 1, 10, 48, 0).getTime();
    assert.equal(
      CtmModelChip.title({
        model_selected: 'opusplan',
        model_id: 'claude-opus-5',
        model_last_turn: 'claude-sonnet-5',
        model_source: 'hook:PostModelSwitch',
        model_observed_at: observedAt,
      }),
      'Selected: opusplan · Resolved: Opus 5 · Last turn: Sonnet 5 · Source: hook PostModelSwitch · as of 10:48',
    );
    assert.equal(
      CtmModelChip.title({ model_id: 'claude-opus-5', model_source: 'db:restore' }),
      'Resolved: Opus 5 · Source: restored from CTM db (awaiting live signal)',
    );
    assert.equal(CtmModelChip.title({}), '');
  });

  // Evaluates the REAL desktop source slice (_prettyModelNameFromId + getShortModelName)
  // with an injectable _modelRegistryById map, so both the registry-less parity contract and
  // the "registry display_name wins" contract are asserted against shipped bytes.
  function loadDesktopGetShortModelName(registryCache, chipApi = CtmModelChip) {
    const fs = require('fs');
    const path = require('path');
    const html = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
    const start = html.indexOf('function _prettyModelNameFromId');
    const end = html.indexOf('function _modelProviderGlyph');
    assert.ok(start > 0 && end > start, 'getShortModelName source anchors must be present');
    const src =
      'var window = { CtmModelChip: CtmModelChip };\n' +
      'var _modelRegistryById = new Map((registryCache || []).map(function(r) { return [r.id, r]; }));\n' +
      html.slice(start, end) +
      '\n; return getShortModelName;';
    // eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
    return new Function('CtmModelChip', 'registryCache', src)(chipApi, registryCache);
  }

  S.test('desktop getShortModelName (registry cache null) equals CtmModelChip.prettyModelName for the same ids', () => {
    const desktopGetShortModelName = loadDesktopGetShortModelName(null);
    for (const id of ['claude-opus-5', 'claude-fable-5-1[1m]', 'claude-haiku-4-5-20251001', 'gpt-5.5', '']) {
      assert.equal(desktopGetShortModelName(id), CtmModelChip.prettyModelName(id), `mismatch for ${JSON.stringify(id)}`);
    }
  });

  // The chip's headline text must stay sourced from the model registry's
  // display_name when the registry is warm — CtmModelChip.headline() only derives
  // a name from the id and would silently drop every provider's curated label.
  S.test('desktop getShortModelName: a warm registry display_name wins over the derived name', () => {
    const desktopGetShortModelName = loadDesktopGetShortModelName([
      { id: 'zai/glm-4.6', display_name: 'GLM 4.6 (Zhipu)' },
      { id: 'claude-opus-5', display_name: 'Claude Opus 5' },
    ]);
    assert.equal(desktopGetShortModelName('zai/glm-4.6'), 'GLM 4.6 (Zhipu)');
    assert.equal(desktopGetShortModelName('claude-opus-5'), 'Claude Opus 5');
    // Not in the registry → still the derived name.
    assert.equal(desktopGetShortModelName('gpt-5.5'), 'GPT-5.5');
  });

  // A failed /js/model-chip-label.js load must degrade to the raw id, not throw.
  S.test('desktop getShortModelName: missing window.CtmModelChip degrades to the raw id', () => {
    const desktopGetShortModelName = loadDesktopGetShortModelName(null, null); // script never loaded
    assert.equal(desktopGetShortModelName('claude-opus-5'), 'claude-opus-5');
  });
});

// The session model chips look up registry display names for the open sessions'
// model ids only (one ids= read), never the whole catalog. Real index.html slices.
S.describe('session model chips: scoped registry lookup', () => {
  function loadChipLookup() {
    const fs = require('fs');
    const path = require('path');
    const html = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
    const declStart = html.indexOf('var _modelRegistryById');
    const declEnd = html.indexOf('// Derive a clean, human display name', declStart);
    const nameStart = html.indexOf('function getShortModelName');
    const nameEnd = html.indexOf('function _modelProviderGlyph');
    const reqStart = html.indexOf('function _requestModelRegistryNames');
    const reqEnd = html.indexOf('function updateAllModelSwitchers');
    const invStart = html.indexOf("  if (r === 'models' || r === 'model-registry' || r === 'providers') {");
    const invEnd = html.indexOf('\n  }\n', invStart);
    assert.ok(declStart > 0 && declEnd > declStart && nameStart > 0 && nameEnd > nameStart
      && reqStart > 0 && reqEnd > reqStart && invStart > 0 && invEnd > invStart, 'chip lookup source anchors must be present');
    const src =
      html.slice(declStart, declEnd) + '\n' + html.slice(nameStart, nameEnd) + '\n' + html.slice(reqStart, reqEnd) + '\n' +
      'function _prettyModelNameFromId(id) { return "derived:" + id; }\n' +
      'function invalidate(r) {\n' + html.slice(invStart, invEnd) + '\n  }\n}\n' +
      '; return { getShortModelName, request: _requestModelRegistryNames, invalidate, byId: _modelRegistryById };';
    const calls = [];
    const rerenders = [];
    const registry = {
      A: { id: 'A', display_name: 'Alpha Model' },
      B: { id: 'B', display_name: 'Beta Model' },
    };
    const sessions = new Map(['A', 'B', 'C'].map((id, i) => ['s' + i, { meta: { model_id: id } }]));
    const stubs = {
      state: { sessions },
      fetchModelsByIds: async (ids) => { calls.push(ids.slice()); return ids.filter((id) => registry[id]).map((id) => registry[id]); },
      populateModelSwitcher: (sid) => rerenders.push(sid),
      _clearModelPricingCache: () => {},
      localStorage: { removeItem() {} },
      MemdaSession: undefined,
    };
    const names = Object.keys(stubs);
    // eslint-disable-next-line no-new-func -- evaluating our OWN trusted source slice
    const api = new Function(...names, src)(...names.map((n) => stubs[n]));
    return { api, calls, rerenders };
  }

  S.test('one ids= request covers every open session id; A/B show registry names, C falls back; no re-request', async () => {
    const { api, calls, rerenders } = loadChipLookup();
    api.request();
    api.request(); // a re-render of another chip while the lookup is in flight
    assert.deepEqual(calls, [['A', 'B', 'C']]);
    await new Promise((r) => setImmediate(r));
    assert.equal(api.getShortModelName('A'), 'Alpha Model');
    assert.equal(api.getShortModelName('B'), 'Beta Model');
    assert.equal(api.getShortModelName('C'), 'derived:C', 'absent id falls back to the derived name');
    assert.deepEqual(rerenders, ['s0', 's1', 's2'], 'every chip re-rendered once when the lookup landed');
    api.request();
    assert.equal(calls.length, 1, 'ids that came back absent are not retried until invalidation');
  });

  S.test('a models/model-registry/providers invalidation clears the map and allows one new request', async () => {
    const { api, calls } = loadChipLookup();
    api.request();
    await new Promise((r) => setImmediate(r));
    api.invalidate('model-registry');
    assert.equal(api.byId.size, 0);
    assert.equal(api.getShortModelName('A'), 'derived:A');
    api.request();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ['A', 'B', 'C']);
  });
});