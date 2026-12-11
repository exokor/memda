'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const os = require('node:os');


// @test-inputs: ../../../lib/lead-model-switch.js ../../../lib/lead-model-switch-runtime.js ../../../lib/lead-model-observer.js ../../../lib/launch-model-override.js ../../../lib/codex-default-model.js ../../../lib/native-lead-settings.js ../../../lib/native-lead-settings-argv.js ../../../lib/coding-session-model-scan.js ../../../lib/coding-catalog-route.js ../../../public/js/session-model-picker.js ../../../public/js/coding-session-model-presentation.js ../../../server.js ../../../../shared/test-fixtures/coding-catalog-routed-item.json

// Pure per-session Claude model-truth ledger.
// This module has zero fs/db/net/timer dependencies; `now` is injected.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.beforeEach = __split_t.beforeEach; S.afterEach = __split_t.afterEach; }




{ const __split_t = require('../../../lib/coding-session-model-state'); S.reduceModelObservation = __split_t.reduceModelObservation; S.validateModelState = __split_t.validateModelState; }
S.modelAdapters = require('../../../lib/coding-session-model-adapters');
S.modelScan = require('../../../lib/coding-session-model-scan');
S.leadModelObserver = require('../../../lib/lead-model-observer');
{ const __split_t = require('../../../lib/coding-agent-models-read-op'); S.resolveAgentModelsRead = __split_t.resolveAgentModelsRead; }
{ const __split_t = require('../../../lib/lead-model-switch'); S.historyPreparationMessage = __split_t.historyPreparationMessage; }
// The one refusal-copy table. It enumerates every reason, so a new reason without its own copy fails.
// Red: on the base commit the export does not exist yet. The fallback keeps the red run on the
// ASSERTIONS (the generic detail) instead of dying on a load-time TypeError.
S.ROUTE_REFUSAL_MESSAGES = require('../../../lib/lead-model-switch-runtime').ROUTE_REFUSAL_MESSAGES || {};

// The client copy lives in the shared, host-free presenter both surfaces load.
S.MODEL_PRESENTATION = require('../../../public/js/coding-session-model-presentation');
{ const __split_t = require('../../../lib/coding-session-model-runtime'); S.createCodingSessionModelRuntime = __split_t.createCodingSessionModelRuntime; }
// Fixture profiles read the qualified table, never a hand-written Codex version.
{ const __split_t = require('../../../lib/codex-harness-qualification'); S.LATEST_QUALIFIED_CODEX_VERSION = __split_t.LATEST_QUALIFIED_CODEX_VERSION; S.CODEX_CONTROL_ADAPTER = __split_t.CODEX_CONTROL_ADAPTER; S.CODEX_COMPACTION_SCHEMA_RECEIPT = __split_t.CODEX_COMPACTION_SCHEMA_RECEIPT; }
// A Codex version string is recorded provenance, not admission to a table. The release
// installed on this host (0.165.0) and a synthetic future version beyond any row must traverse the
// SAME runtime paths; neither is a table row.


{ const __split_t = require('../../../lib/model-proxy/historical-tool-declarations'); S.CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT = __split_t.CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT; }

{ const __split_t = require('../../../lib/claude-model-truth'); S.SOURCE_RANK = __split_t.SOURCE_RANK; S.SYNC_INTERVAL_MS = __split_t.SYNC_INTERVAL_MS; S.normalizeClaudeModelId = __split_t.normalizeClaudeModelId; S.classifyClaudeSelection = __split_t.classifyClaudeSelection; S.createClaudeModelTruth = __split_t.createClaudeModelTruth; }

// Shared-entry split: the two over-cap registration groups moved to tests/helpers/*, whose
// functions are called at their original positions inside the same parents so the registration
// order, inherited hooks and cleanup lifetimes are unchanged.
{ const __split_t = require('../../helpers/claude-model-truth-switch-cases.js'); S.registerFailedFirstTurnCases = __split_t.registerFailedFirstTurnCases; S.registerRoutedSwitchCases = __split_t.registerRoutedSwitchCases; S.registerEffortAndObserverCases = __split_t.registerEffortAndObserverCases; S.registerCodexLastTurnContextCases = __split_t.registerCodexLastTurnContextCases; }
{ const __split_t = require('../../helpers/claude-model-truth-apply-cases.js'); S.registerConditionalApplyCases = __split_t.registerConditionalApplyCases; }
{ const __split_t = require('../../helpers/claude-model-truth-wiring-cases.js'); S.registerRuntimeRouteRefusalCases = __split_t.registerRuntimeRouteRefusalCases; S.registerRuntimeDeploymentCases = __split_t.registerRuntimeDeploymentCases; S.registerRuntimeCommitCases = __split_t.registerRuntimeCommitCases; }
{ const __split_t = require('../../helpers/claude-model-truth-runtime-apply-cases.js'); S.registerRuntimeConditionalApplyCases = __split_t.registerRuntimeConditionalApplyCases; }

// Os and createClaudeModelTruth are aliased here as whole, stable bindings so the moved
// registration group can receive them without snapshotting a mutable object property. Nothing mutates or
// exposes this object, and no other context value is captured this way.
S.registrationGlobals = { os, createClaudeModelTruth: S.createClaudeModelTruth };

S.describe('claude-model-truth: normalizeClaudeModelId', () => {
  S.test('strips [1m] suffix and lowercases', () => {
    assert.deepEqual(S.normalizeClaudeModelId('claude-opus-5[1m]'), { id: 'claude-opus-5', context1m: true });
  });

  S.test('trims whitespace and lowercases without [1m]', () => {
    assert.deepEqual(S.normalizeClaudeModelId('Claude-Opus-5 '), { id: 'claude-opus-5', context1m: false });
  });

  S.test('rejects synthetic marker', () => {
    assert.equal(S.normalizeClaudeModelId('<synthetic>'), null);
  });

  S.test('rejects bare aliases', () => {
    assert.equal(S.normalizeClaudeModelId('sonnet'), null);
    assert.equal(S.normalizeClaudeModelId('opus'), null);
    assert.equal(S.normalizeClaudeModelId('haiku'), null);
    assert.equal(S.normalizeClaudeModelId('default'), null);
    assert.equal(S.normalizeClaudeModelId('opusplan'), null);
  });

  S.test('rejects empty, null, non-string', () => {
    assert.equal(S.normalizeClaudeModelId(''), null);
    assert.equal(S.normalizeClaudeModelId(null), null);
    assert.equal(S.normalizeClaudeModelId(42), null);
  });

  S.test('rejects ids not starting with claude-', () => {
    assert.equal(S.normalizeClaudeModelId('gpt-5'), null);
    assert.equal(S.normalizeClaudeModelId('fable-5-1'), null);
  });
});

S.test('history refusals explain safe pre-park and post-park recovery states', () => {
  const beforePark = S.historyPreparationMessage('native_target_profile_unavailable');
  assert.match(beforePark, /context limits/);
  assert.match(beforePark, /still running unchanged/);
  assert.doesNotMatch(beforePark, /token|prompt|path/i);
  const afterPark = S.historyPreparationMessage('native_history_control_failed', '', { postPark: true });
  assert.match(afterPark, /source was parked/);
  assert.match(afterPark, /restoring the captured source session/);
  assert.doesNotMatch(afterPark, /still running unchanged/);
});

// The reason NAME stays
// `encrypted_history_not_portable` (its rename was dropped); only the copy changes. Both copies say
// what the user actually has -- an encrypted summary the target cannot read -- and what happens next.
S.test('Copy: the server sentence for an encrypted history names the summary and the still-running session', () => {
  const message = S.historyPreparationMessage('encrypted_history_not_portable');
  assert.equal(message,
    'Earlier history exists only as an encrypted summary that the target model cannot read, so it cannot be carried over. The current session is still running unchanged.');
  assert.doesNotMatch(message, /cannot\s+(?:be\s+safely\s+checked|safely\s+read)/i, 'the old vague wording is gone');
});

S.test('Copy: the client toast for an encrypted history names the summary and keeps the session', () => {
  const toast = S.MODEL_PRESENTATION.requestToastPresentation(
    { state: 'failed', reason: 'encrypted_history_not_portable' }, 'GPT-6.1-sol', 'Codex', null);
  assert.equal(toast.type, 'error');
  assert.match(toast.message,
    /Earlier history exists only as an encrypted summary the target cannot read\. Start a new session, or keep this one\./);
  assert.doesNotMatch(toast.message, /encrypted records the target cannot safely read/i, 'the old vague wording is gone');
});

S.describe('claude-model-truth: classifyClaudeSelection', () => {
  S.test('opusplan is a policy', () => {
    assert.deepEqual(S.classifyClaudeSelection('opusplan'), { kind: 'policy', value: 'opusplan', context1m: false });
  });

  S.test('alias with [1m] suffix', () => {
    assert.deepEqual(S.classifyClaudeSelection('opus[1m]'), { kind: 'alias', value: 'opus', context1m: true });
  });

  S.test('concrete claude- id', () => {
    assert.deepEqual(S.classifyClaudeSelection('claude-fable-5-1'), { kind: 'concrete', id: 'claude-fable-5-1', context1m: false });
  });

  S.test('default is an alias', () => {
    assert.deepEqual(S.classifyClaudeSelection('default'), { kind: 'alias', value: 'default', context1m: false });
  });

  S.test('unrecognised non-claude id is null', () => {
    assert.equal(S.classifyClaudeSelection('gpt-5'), null);
  });

  S.test('non-string / empty is null', () => {
    assert.equal(S.classifyClaudeSelection(''), null);
    assert.equal(S.classifyClaudeSelection(null), null);
    assert.equal(S.classifyClaudeSelection(undefined), null);
  });
});

S.describe('claude-model-truth: the supersede window', () => {
  S.test('a lower-class turn observation inside the sync window does not move resolved, but does set lastTurn', () => {
    const ledger = S.createClaudeModelTruth({ now: () => 0 });
    const sid = 's1';

    const r0 = ledger.observe(sid, {
      kind: 'resolved',
      value: 'claude-opus-5',
      source: 'hook:PostModelSwitch',
      observedAtMs: 0,
    });
    assert.equal(r0.changed, true);
    assert.equal(r0.view.resolved.id, 'claude-opus-5');
    assert.equal(r0.view.source, 'hook:PostModelSwitch');

    // t = 3000 < SYNC_INTERVAL_MS (5000) after the hook observation: resolved must NOT move.
    const r1 = ledger.observe(sid, {
      kind: 'turn',
      value: 'claude-sonnet-5',
      source: 'transcript:turn',
      observedAtMs: 3000,
    });
    assert.equal(r1.view.resolved.id, 'claude-opus-5', 'resolved must not regress inside the sync window');
    assert.equal(r1.view.resolved.source, 'hook:PostModelSwitch');
    assert.equal(r1.view.lastTurn.id, 'claude-sonnet-5');
    assert.equal(r1.view.lastTurn.observedAtMs, 3000);

    // t = 6000 >= 0 + SYNC_INTERVAL_MS: resolved DOES move now.
    const r2 = ledger.observe(sid, {
      kind: 'turn',
      value: 'claude-sonnet-5',
      source: 'transcript:turn',
      observedAtMs: 6000,
    });
    assert.equal(r2.view.resolved.id, 'claude-sonnet-5');
    assert.equal(r2.view.resolved.source, 'transcript:turn');
    assert.equal(r2.view.lastTurn.observedAtMs, 6000);
  });

  S.test('SYNC_INTERVAL_MS constant is 5000', () => {
    assert.equal(S.SYNC_INTERVAL_MS, 5000);
  });
});

S.describe('claude-model-truth: .observe / .view / .forget basics', () => {
  S.test('unknown sessionId returns an all-null view', () => {
    const ledger = S.createClaudeModelTruth();
    const view = ledger.view('nope');
    assert.deepEqual(view, { selected: null, resolved: null, lastTurn: null, source: null, observedAtMs: 0 });
  });

  S.test('view() returns a fresh object each call (no shared mutable state leaks)', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-fresh';
    ledger.observe(sid, { kind: 'resolved', value: 'claude-opus-5', source: 'hook:SessionStart', observedAtMs: 10 });
    const v1 = ledger.view(sid);
    v1.resolved.id = 'MUTATED';
    v1.selected = 'MUTATED';
    const v2 = ledger.view(sid);
    assert.equal(v2.resolved.id, 'claude-opus-5');
    assert.equal(v2.selected, null);
    assert.notEqual(v1, v2);
    assert.notEqual(v1.resolved, v2.resolved);
  });

  S.test('invalid observations (unknown source, missing value, kind mismatch) do not throw and do not change state', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-invalid';

    let res = ledger.observe(sid, { kind: 'resolved', value: 'claude-opus-5', source: 'not-a-real-source', observedAtMs: 1 });
    assert.equal(res.changed, false);

    res = ledger.observe(sid, { kind: 'resolved', source: 'hook:SessionStart', observedAtMs: 1 });
    assert.equal(res.changed, false);

    res = ledger.observe(sid, { kind: 'bogus-kind', value: 'claude-opus-5', source: 'hook:SessionStart', observedAtMs: 1 });
    assert.equal(res.changed, false);

    // kind mismatch: 'turn' facts may only arrive via transcript:turn or db:restore.
    res = ledger.observe(sid, { kind: 'turn', value: 'claude-opus-5', source: 'hook:PostModelSwitch', observedAtMs: 1 });
    assert.equal(res.changed, false);

    assert.deepEqual(ledger.view(sid), { selected: null, resolved: null, lastTurn: null, source: null, observedAtMs: 0 });
  });

  S.test('turn rows that fail normalizeClaudeModelId are ignored entirely', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-synthetic';
    const res = ledger.observe(sid, { kind: 'turn', value: '<synthetic>', source: 'transcript:turn', observedAtMs: 1 });
    assert.equal(res.changed, false);
    assert.equal(res.view.lastTurn, null);
  });

  S.test('forget() clears a session back to the all-null view', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-forget';
    ledger.observe(sid, { kind: 'resolved', value: 'claude-opus-5', source: 'hook:SessionStart', observedAtMs: 1 });
    assert.notEqual(ledger.view(sid).resolved, null);
    ledger.forget(sid);
    assert.deepEqual(ledger.view(sid), { selected: null, resolved: null, lastTurn: null, source: null, observedAtMs: 0 });
  });

  S.test('selected observation is stored verbatim (trimmed) with kind/context1m classification', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-selected';
    const res = ledger.observe(sid, {
      kind: 'selected',
      value: '  opusplan  ',
      source: 'hook:SessionStart',
      observedAtMs: 5,
    });
    assert.equal(res.changed, true);
    assert.equal(res.view.selected.value, 'opusplan');
    assert.equal(res.view.selected.kind, 'policy');
    assert.equal(res.view.selected.source, 'hook:SessionStart');
    assert.equal(res.view.selected.observedAtMs, 5);
  });
});

S.describe('claude-model-truth: seedFromDb', () => {
  S.test('seeds selected/resolved/lastTurn with source db:restore', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-seed';
    const view = ledger.seedFromDb(sid, {
      model_id: 'claude-opus-5',
      model_selected: 'opusplan',
      model_source: 'transcript:identity',
      model_observed_at: 1000,
      model_last_turn: 'claude-opus-5',
    });
    assert.equal(view.resolved.id, 'claude-opus-5');
    assert.equal(view.resolved.source, 'db:restore');
    assert.equal(view.resolved.dbSource, 'transcript:identity');
    assert.equal(view.selected.value, 'opusplan');
    assert.equal(view.lastTurn.id, 'claude-opus-5');
    assert.equal(view.source, 'db:restore');
  });

  S.test('a live resolved observation, even at observedAtMs=1, replaces a db:restore seed', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-seed-then-live';
    ledger.seedFromDb(sid, { model_id: 'claude-fable-5-1', model_observed_at: 999999 });
    const res = ledger.observe(sid, {
      kind: 'resolved',
      value: 'claude-opus-5',
      source: 'hook:PostModelSwitch',
      observedAtMs: 1,
    });
    assert.equal(res.changed, true);
    assert.equal(res.view.resolved.id, 'claude-opus-5');
    assert.equal(res.view.resolved.source, 'hook:PostModelSwitch');
  });

  S.test('a seed applied after a live value is ignored, regardless of timestamps', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-live-then-seed';
    ledger.observe(sid, {
      kind: 'resolved',
      value: 'claude-opus-5',
      source: 'hook:PostModelSwitch',
      observedAtMs: 1,
    });
    const view = ledger.seedFromDb(sid, { model_id: 'claude-fable-5-1', model_observed_at: 999999999 });
    assert.equal(view.resolved.id, 'claude-opus-5');
    assert.equal(view.resolved.source, 'hook:PostModelSwitch');
  });

  S.test('non-empty fields only are seeded; missing fields stay null', () => {
    const ledger = S.createClaudeModelTruth();
    const sid = 's-seed-partial';
    const view = ledger.seedFromDb(sid, { model_id: '', model_selected: null, model_last_turn: undefined });
    assert.equal(view.resolved, null);
    assert.equal(view.selected, null);
    assert.equal(view.lastTurn, null);
  });
});

S.describe('provider-neutral coding-session model reducer', () => {
  const base = (overrides = {}) => ({
    ctmSessionId: 'tab-a', agentType: 'claude', providerSessionId: 'provider-a',
    processGeneration: 0, kind: 'selection', value: 'claude-sonnet-5', providerId: null,
    selectionKind: 'concrete', effort: null, source: 'hook:SessionStart',
    observedAtMs: 10, sourceRevision: null, outcome: null, ...overrides,
  });

  S.test('accepts all four agents and keeps each fact category independent', () => {
    const cases = [
      ['claude', 'hook:SessionStart'], ['codex', 'codex:thread-settings'],
      ['gemini', 'gemini:selection'], ['opencode', 'opencode:session-store'],
    ];
    for (const [agentType, source] of cases) {
      const result = S.reduceModelObservation(null, base({ agentType, source }));
      assert.equal(result.changed, true, agentType);
      assert.equal(result.state.revision, 1, agentType);
      assert.ok(result.state.selection);
      assert.equal(result.state.resolved, null);
      assert.equal(result.state.lastCompletedTurn, null);
    }
  });

  S.test('exports the durable state validator for storage and read paths', () => {
    const state = S.reduceModelObservation(null, base()).state;
    assert.equal(S.validateModelState(state), true);
    assert.equal(S.validateModelState({ ...state, revision: -1 }), false);
    assert.equal(S.validateModelState({ ...state, selection: { value: '<synthetic>' } }), false);
  });

  S.test('accepts provider-specific resolved and completed-turn sources for every agent', () => {
    const cases = [
      ['claude', 'hook:PostModelSwitch', 'transcript:turn', 'claude-sonnet-5'],
      ['codex', 'codex:state-db', 'codex:turn-context', 'gpt-5-codex'],
      ['gemini', 'gemini:selection', 'gemini:transcript-turn', 'gemini-2.5-pro'],
      ['opencode', 'opencode:plugin-model', 'opencode:message', 'anthropic/claude-sonnet-4'],
    ];
    for (const [agentType, resolvedSource, turnSource, model] of cases) {
      const resolved = S.reduceModelObservation(null, base({
        agentType, kind: 'resolved', source: resolvedSource, value: model,
      }));
      const turn = S.reduceModelObservation(resolved.state, base({
        agentType, kind: 'completed-turn', source: turnSource, value: model,
        outcome: 'completed', selectionKind: 'concrete', observedAtMs: 11,
      }));
      assert.equal(turn.changed, true, `${agentType} completed turn`);
      assert.equal(turn.state.resolved.value, model);
      assert.equal(turn.state.lastCompletedTurn.value, model);
    }
  });

  S.test('preserves aliases and policies without turning them into concrete ids', () => {
    for (const [value, selectionKind] of [['Auto', 'alias'], ['opusplan', 'policy']]) {
      const result = S.reduceModelObservation(null, base({ value, selectionKind }));
      assert.equal(result.state.selection.value, value.trim());
      assert.equal(result.state.selection.selectionKind, selectionKind);
      assert.equal(result.state.resolved, null);
    }
  });

  S.test('resolved observations reject tagged aliases and policies, while custom default is concrete', () => {
    for (const [value, selectionKind] of [['auto', 'alias'], ['opusplan', 'policy']]) {
      const result = S.reduceModelObservation(null, base({
        kind: 'resolved', source: 'hook:PostModelSwitch', value, selectionKind,
      }));
      assert.equal(result.changed, false, value);
      assert.equal(result.rejected, 'invalid', value);
    }
    const custom = S.reduceModelObservation(null, base({ agentType: 'opencode', source: 'opencode:session-store', value: 'default', providerId: 'custom', selectionKind: 'concrete' }));
    assert.equal(custom.changed, true);
    const resolved = S.reduceModelObservation(custom.state, base({ agentType: 'opencode', kind: 'resolved', source: 'opencode:session-store', value: 'default', providerId: 'custom', selectionKind: 'concrete' }));
    assert.equal(resolved.changed, true);
  });

  S.test('rejects owner, provider session, and generation changes for an existing state', () => {
    const state = S.reduceModelObservation(null, base()).state;
    for (const change of [
      { ctmSessionId: 'tab-b' }, { agentType: 'codex', source: 'codex:thread-settings' },
      { providerSessionId: 'provider-b' }, { processGeneration: 1 },
    ]) {
      const result = S.reduceModelObservation(state, base({ ...change, observedAtMs: 99 }));
      assert.equal(result.changed, false);
      assert.equal(result.rejected, 'owner');
      assert.equal(result.state, state);
    }
  });

  S.test('live facts beat restore regardless of timestamps; older live data is stale', () => {
    const restored = S.reduceModelObservation(null, base({ source: 'db:restore', observedAtMs: 999 })).state;
    const live = S.reduceModelObservation(restored, base({ source: 'hook:PostModelSwitch', observedAtMs: 1 }));
    assert.equal(live.changed, true);
    const staleRestore = S.reduceModelObservation(live.state, base({ source: 'db:restore', observedAtMs: 9999, value: 'claude-haiku-5' }));
    assert.equal(staleRestore.rejected, 'stale');
    const stale = S.reduceModelObservation(live.state, base({ source: 'hook:SessionStart', observedAtMs: 0, value: 'claude-haiku-5' }));
    assert.equal(stale.rejected, 'stale');
  });

  S.test('rejects failed and synthetic completed turns, and permits concrete fallback results', () => {
    const common = { kind: 'completed-turn', agentType: 'codex', source: 'codex:turn-context', selectionKind: 'concrete' };
    for (const change of [{ outcome: 'failed' }, { value: '<synthetic>' }, { value: 'Auto', selectionKind: 'alias' }]) {
      const result = S.reduceModelObservation(null, base({ ...common, ...change }));
      assert.equal(result.changed, false);
      assert.equal(result.rejected, 'invalid');
    }
    const result = S.reduceModelObservation(null, base({ ...common, value: 'gpt-5-codex', outcome: 'completed' }));
    assert.equal(result.state.lastCompletedTurn.value, 'gpt-5-codex');
  });

  S.test('duplicate observations do not advance revision; selection does not populate resolved', () => {
    const first = S.reduceModelObservation(null, base());
    const duplicate = S.reduceModelObservation(first.state, base());
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.state.revision, 1);
    const sameResolvedId = S.reduceModelObservation(first.state, base({ kind: 'resolved', source: 'hook:PostModelSwitch' }));
    assert.equal(sameResolvedId.changed, true);
    assert.equal(sameResolvedId.state.selection.value, 'claude-sonnet-5');
    assert.equal(sameResolvedId.state.resolved.value, 'claude-sonnet-5');
  });

  S.test('same-source canonical cursors order facts numerically ahead of timestamps', () => {
    const initial = S.reduceModelObservation(null, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', value: 'claude-sonnet-5',
      observedAtMs: 50, sourceRevision: '900719925474099300000',
    }));
    const newerCursor = S.reduceModelObservation(initial.state, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', value: 'claude-opus-5',
      observedAtMs: 1, sourceRevision: '900719925474099300001',
    }));
    assert.equal(newerCursor.changed, true);
    assert.equal(newerCursor.state.revision, initial.state.revision + 1);
    assert.equal(newerCursor.state.resolved.value, 'claude-opus-5');
    const duplicate = S.reduceModelObservation(newerCursor.state, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', value: 'claude-opus-5',
      observedAtMs: 1, sourceRevision: '900719925474099300001',
    }));
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.state.revision, newerCursor.state.revision);
    const olderCursor = S.reduceModelObservation(newerCursor.state, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', value: 'claude-haiku-5',
      observedAtMs: 999, sourceRevision: '900719925474099300000',
    }));
    assert.equal(olderCursor.rejected, 'stale');
    assert.equal(olderCursor.state, newerCursor.state);
  });

  S.test('unrelated source-row updates advance only the selection watermark, preserving choice time', () => {
    const first = S.reduceModelObservation(null, base({
      agentType: 'opencode', kind: 'selection', source: 'opencode:session-store', value: 'custom/default',
      providerId: 'custom', selectionKind: 'concrete', observedAtMs: 100, sourceRevision: '1',
    }));
    const laterStoreActivity = S.reduceModelObservation(first.state, base({
      agentType: 'opencode', kind: 'selection', source: 'opencode:session-store', value: 'custom/default',
      providerId: 'custom', selectionKind: 'concrete', observedAtMs: 900, sourceRevision: '2',
    }));
    assert.equal(laterStoreActivity.changed, true);
    assert.equal(laterStoreActivity.state.selection.observedAtMs, 100);
    assert.equal(laterStoreActivity.state.selection.sourceRevision, '2');

    const completed = S.reduceModelObservation(laterStoreActivity.state, base({
      agentType: 'opencode', kind: 'completed-turn', source: 'opencode:message', value: 'custom/default',
      providerId: 'custom', selectionKind: 'concrete', observedAtMs: 700, sourceRevision: 'message-v1', outcome: 'completed',
    }));
    assert.equal(completed.state.lastCompletedTurn.observedAtMs, 700);
    const nextCompleted = S.reduceModelObservation(completed.state, base({
      agentType: 'opencode', kind: 'completed-turn', source: 'opencode:message', value: 'custom/default',
      providerId: 'custom', selectionKind: 'concrete', observedAtMs: 800, sourceRevision: 'message-v2', outcome: 'completed',
    }));
    assert.equal(nextCompleted.state.lastCompletedTurn.observedAtMs, 800);

    const changedEffort = S.reduceModelObservation(completed.state, base({
      agentType: 'opencode', kind: 'selection', source: 'opencode:session-store', value: 'custom/default',
      providerId: 'custom', selectionKind: 'concrete', effort: 'high', observedAtMs: 910, sourceRevision: '3',
    }));
    assert.equal(changedEffort.state.selection.effort, 'high');
    assert.equal(changedEffort.state.selection.observedAtMs, 910);
    const changedModel = S.reduceModelObservation(changedEffort.state, base({
      agentType: 'opencode', kind: 'selection', source: 'opencode:session-store', value: 'custom/other',
      providerId: 'custom', selectionKind: 'concrete', effort: 'high', observedAtMs: 920, sourceRevision: '4',
    }));
    assert.equal(changedModel.state.selection.value, 'custom/other');
    assert.equal(changedModel.state.selection.observedAtMs, 920);

    const duplicate = S.reduceModelObservation(changedModel.state, base({
      agentType: 'opencode', kind: 'selection', source: 'opencode:session-store', value: 'custom/other',
      providerId: 'custom', selectionKind: 'concrete', effort: 'high', observedAtMs: 930, sourceRevision: '4',
    }));
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.state.selection.observedAtMs, 920);
    const stale = S.reduceModelObservation(changedModel.state, base({
      agentType: 'opencode', kind: 'selection', source: 'opencode:session-store', value: 'custom/other',
      providerId: 'custom', selectionKind: 'concrete', effort: 'high', observedAtMs: 919, sourceRevision: 'hash-5',
    }));
    assert.equal(stale.rejected, 'stale');
    const staleCursor = S.reduceModelObservation(changedModel.state, base({
      agentType: 'opencode', kind: 'selection', source: 'opencode:session-store', value: 'custom/other',
      providerId: 'custom', selectionKind: 'concrete', effort: 'high', observedAtMs: 940, sourceRevision: '3',
    }));
    assert.equal(staleCursor.rejected, 'stale');
  });

  S.test('same immutable source revision cannot describe different fact content', () => {
    const initial = S.reduceModelObservation(null, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', value: 'claude-sonnet-5',
      sourceRevision: 'opaque-cursor', observedAtMs: 10,
    }));
    const duplicate = S.reduceModelObservation(initial.state, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', value: 'claude-sonnet-5',
      sourceRevision: 'opaque-cursor', observedAtMs: 10,
    }));
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.rejected, undefined);
    const conflict = S.reduceModelObservation(initial.state, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', value: 'claude-opus-5',
      sourceRevision: 'opaque-cursor', observedAtMs: 11,
    }));
    assert.equal(conflict.changed, false);
    assert.equal(conflict.rejected, 'invalid');
    assert.equal(conflict.state, initial.state);
  });

  S.test('opaque or noncanonical cursors keep timestamp ordering', () => {
    const initial = S.reduceModelObservation(null, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', sourceRevision: 'rev-a', observedAtMs: 10,
    }));
    const older = S.reduceModelObservation(initial.state, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', sourceRevision: 'rev-b', observedAtMs: 9,
    }));
    assert.equal(older.rejected, 'stale');
    const newer = S.reduceModelObservation(initial.state, base({
      kind: 'resolved', source: 'hook:PostModelSwitch', sourceRevision: '01', observedAtMs: 11,
    }));
    assert.equal(newer.changed, true);
  });

  S.test('rejects oversized strings and invalid provider sources', () => {
    for (const change of [
      { ctmSessionId: 'é'.repeat(129) },
      { providerSessionId: 'p'.repeat(257) },
      { value: 'm'.repeat(257) },
      { source: 'hook:Unknown' },
    ]) {
      const result = S.reduceModelObservation(null, base(change));
      assert.equal(result.changed, false);
      assert.equal(result.rejected, 'invalid');
    }
  });

  S.test('rejects malformed prior revisions, owners, and facts without throwing', () => {
    const valid = S.reduceModelObservation(null, base()).state;
    const badStates = [
      { ...valid, revision: -1 },
      { ...valid, revision: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, ctmSessionId: ' ' },
      { ...valid, providerSessionId: 'p'.repeat(257) },
      { ...valid, selection: { ...valid.selection, source: 'not-a-provider' } },
      { ...valid, selection: { ...valid.selection, observedAtMs: NaN } },
      { ...valid, resolved: { ...valid.selection, selectionKind: 'alias' } },
    ];
    for (const malformed of badStates) {
      assert.doesNotThrow(() => S.reduceModelObservation(malformed, base({ observedAtMs: 20 })));
      const result = S.reduceModelObservation(malformed, base({ observedAtMs: 20 }));
      assert.equal(result.changed, false);
      assert.equal(result.rejected, 'invalid');
      assert.equal(result.state, malformed);
    }
    const oversizedGeneration = S.reduceModelObservation(null, base({ processGeneration: Number.MAX_SAFE_INTEGER + 1 }));
    assert.equal(oversizedGeneration.rejected, 'invalid');
  });

  S.test('rejects a changed update when the state revision cannot increment safely', () => {
    const first = S.reduceModelObservation(null, base());
    const saturated = { ...first.state, revision: Number.MAX_SAFE_INTEGER };
    const duplicate = S.reduceModelObservation(saturated, base());
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.state.revision, Number.MAX_SAFE_INTEGER);
    const changed = S.reduceModelObservation(saturated, base({ value: 'claude-opus-5', observedAtMs: 11 }));
    assert.equal(changed.changed, false);
    assert.equal(changed.rejected, 'invalid');
    assert.equal(changed.state, saturated);
  });

  S.test('does not mutate either input and resolves timestamp ties by source priority/order', () => {
    const observation = Object.freeze(base());
    const snapshot = { ...observation };
    const first = S.reduceModelObservation(null, observation);
    assert.deepEqual(observation, snapshot);
    const frozenState = Object.freeze({
      ...first.state,
      selection: Object.freeze({ ...first.state.selection }),
    });
    const linked = S.reduceModelObservation(frozenState, base({ source: 'hook:PostModelSwitch', value: 'claude-opus-5' }));
    assert.equal(linked.changed, true);
    assert.equal(frozenState.selection.value, 'claude-sonnet-5');
    const ownerMismatch = S.reduceModelObservation(first.state, base({ source: 'codex:link', agentType: 'codex', value: 'gpt-4', selectionKind: 'concrete' }));
    assert.equal(ownerMismatch.rejected, 'owner');
    const tied = S.reduceModelObservation(first.state, base({ source: 'hook:PostModelSwitch', value: 'claude-opus-5' }));
    assert.equal(tied.changed, true);
    const codexLinked = S.reduceModelObservation(null, base({
      agentType: 'codex', source: 'codex:link', kind: 'resolved', value: 'gpt-4',
    }));
    const nativeWins = S.reduceModelObservation(codexLinked.state, base({
      agentType: 'codex', source: 'codex:thread-settings', kind: 'resolved', value: 'gpt-5',
    }));
    assert.equal(nativeWins.changed, true);
    // The fallback (`codex:state-db`) no longer wins by the accident that its
    // source string sorts after `codex:thread-settings` at equal rank; the native event wins on
    // PROVENANCE, whatever the two timestamps are. See the dedicated codex-provenance test below.
    const fallbackLoses = S.reduceModelObservation(nativeWins.state, base({
      agentType: 'codex', source: 'codex:state-db', kind: 'resolved', value: 'gpt-5.1',
    }));
    assert.equal(fallbackLoses.changed, false);
    assert.equal(fallbackLoses.rejected, 'stale');
    assert.equal(fallbackLoses.state.resolved.value, 'gpt-5');
    const nativeRepairs = S.reduceModelObservation(fallbackLoses.state, base({
      agentType: 'codex', source: 'codex:thread-settings', kind: 'resolved', value: 'gpt-5.2',
    }));
    assert.equal(nativeRepairs.changed, true);
    assert.equal(nativeRepairs.state.resolved.value, 'gpt-5.2');
  });

  S.test('codex native settings outrank the state-db fallback in both arrival orders', () => {
    const codex = (overrides = {}) => base({ agentType: 'codex', kind: 'resolved', ...overrides });
    // A fallback whose row timestamp is NEWER still may not replace native evidence: the state row's
    // updated_at is a generic row-change stamp, not a per-model-change receipt.
    const nativeFirst = S.reduceModelObservation(null, codex({ source: 'codex:thread-settings', value: 'gpt-5', observedAtMs: 10 }));
    const newerFallback = S.reduceModelObservation(nativeFirst.state, codex({ source: 'codex:state-db', value: 'gpt-5.9', observedAtMs: 999 }));
    assert.equal(newerFallback.changed, false);
    assert.equal(newerFallback.rejected, 'stale');
    assert.equal(newerFallback.state.resolved.value, 'gpt-5');
    // ... and the inverse: an OLDER native event repairs an already-persisted fallback winner.
    const fallbackFirst = S.reduceModelObservation(null, codex({ source: 'codex:state-db', value: 'gpt-4', observedAtMs: 500 }));
    const repaired = S.reduceModelObservation(fallbackFirst.state, codex({ source: 'codex:thread-settings', value: 'gpt-5', observedAtMs: 1 }));
    assert.equal(repaired.changed, true);
    assert.equal(repaired.state.resolved.value, 'gpt-5');
    assert.equal(repaired.state.resolved.source, 'codex:thread-settings');
    // The rule is Codex-only: an identical source pair for another agent keeps the ordinary ordering.
    const claudeFallback = S.reduceModelObservation(null, base({ source: 'db:restore', kind: 'resolved', value: 'restored', observedAtMs: 500 }));
    const claudeLive = S.reduceModelObservation(claudeFallback.state, base({ source: 'transcript:identity', kind: 'resolved', value: 'live', observedAtMs: 1 }));
    assert.equal(claudeLive.changed, true);
    assert.equal(claudeLive.state.resolved.value, 'live');
  });

  S.test('handles 1000 interleaved observations across two sessions and two generations', () => {
    const states = new Map();
    let accepted = 0;
    for (let i = 0; i < 1000; i += 1) {
      const session = i % 2;
      const generation = Math.floor(i / 2) % 2;
      const key = `${session}:${generation}`;
      const obs = base({
        ctmSessionId: `tab-${session}`, providerSessionId: `provider-${session}`,
        processGeneration: generation, observedAtMs: Math.floor(i / 4) + 1,
        value: `model-${Math.floor(i / 4)}`,
      });
      const result = S.reduceModelObservation(states.get(key) || null, obs);
      if (result.changed) accepted += 1;
      states.set(key, result.state);
    }
    assert.equal(states.size, 4);
    assert.equal(accepted, 1000);
    for (const state of states.values()) {
      assert.equal(state.revision, 250);
      assert.equal(state.selection.value, 'model-249');
    }
  });
});

S.describe('native provider model adapters', () => {
  const owner = Object.freeze({ ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'provider-1', processGeneration: 2 });
  const frozen = (value) => Object.freeze(value);

  S.test('Claude hook records alias selection and concrete resolution before any turn', () => {
    const claudeOwner = Object.freeze({ ...owner });
    const rows = S.modelAdapters.claudeHookModelObservations(claudeOwner, frozen({
      hook_event_name: 'PostModelSwitch', session_id: 'provider-1', requested_model: 'haiku',
      from_model: 'claude-sonnet-5-5', to_model: 'claude-haiku-5-5', source: 'command',
    }), 1234);
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.selectionKind, x.source]), [
      ['selection', 'haiku', 'alias', 'hook:PostModelSwitch'],
      ['resolved', 'claude-haiku-5-5', 'concrete', 'hook:PostModelSwitch'],
    ]);
  });

  S.test('Claude Fable CLI alias stays an alias in hook and transcript evidence', () => {
    const hookRows = S.modelAdapters.claudeHookModelObservations(owner, {
      hook_event_name: 'PostModelSwitch', session_id: 'provider-1', requested_model: 'fable', to_model: 'claude-fable-5-1',
    }, 1234);
    assert.deepEqual(hookRows.map((fact) => [fact.kind, fact.value, fact.selectionKind]), [
      ['selection', 'fable', 'alias'], ['resolved', 'claude-fable-5-1', 'concrete'],
    ]);

    const transcriptRows = S.modelAdapters.claudeModelObservations(owner, [
      { type: 'attachment', timestamp: 1234, uuid: 'fable-identity', attachment: { type: 'model', identity: { modelId: 'fable' } } },
    ]);
    assert.deepEqual(transcriptRows.map((fact) => [fact.kind, fact.value, fact.selectionKind]), [
      ['selection', 'fable', 'alias'],
    ]);
  });

  S.test('Claude context suffix matching is case-insensitive and keeps raw selection text', () => {
    const rows = S.modelAdapters.claudeHookModelObservations(owner, {
      hook_event_name: 'PostModelSwitch', session_id: 'provider-1', requested_model: 'Sonnet[1M]', to_model: 'gpt-6.1-sol[1M]',
    }, 1234);
    assert.deepEqual(rows.map((fact) => [fact.kind, fact.value, fact.selectionKind]), [
      ['selection', 'Sonnet[1M]', 'alias'], ['resolved', 'gpt-6.1-sol', 'concrete'],
    ]);
  });

  S.test('Claude automatic switch selection, concrete turns and invalid hook sessions are separated', () => {
    const auto = S.modelAdapters.claudeHookModelObservations(owner, { hook_event_name: 'PostModelSwitch', session_id: 'provider-1', requested_model: null, to_model: 'gpt-6.1-sol' }, 5);
    assert.deepEqual(auto.map((x) => [x.kind, x.value]), [['resolved', 'gpt-6.1-sol']]);
    assert.deepEqual(S.modelAdapters.claudeHookModelObservations(owner, { hook_event_name: 'PostModelSwitch', session_id: 'other', to_model: 'claude-opus-5' }, 5), []);
    const rows = S.modelAdapters.claudeModelObservations(owner, [
      { type: 'attachment', timestamp: '2026-01-01T00:00:00Z', uuid: 'a', attachment: { type: 'model', identity: { modelId: 'sonnet[1m]' } } },
      { type: 'assistant', timestamp: '2026-01-02T00:00:00Z', uuid: 'side', isSidechain: true, message: { model: 'claude-opus-5' } },
      { type: 'assistant', timestamp: '2026-01-03T00:00:00Z', uuid: 'err', error: true, message: { model: 'claude-opus-5' } },
      { type: 'assistant', timestamp: '2026-01-04T00:00:00Z', uuid: 'ok', effort: 'high', message: { model: 'gpt-6.1-sol' } },
      { type: 'assistant', timestamp: '2026-01-05T00:00:00Z', message: { model: '<synthetic>' } },
    ]);
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.selectionKind]), [
      ['selection', 'sonnet[1m]', 'alias'], ['completed-turn', 'gpt-6.1-sol', 'concrete'],
    ]);
    assert.equal(rows[1].effort, 'high');
  });

  S.test('automatic Claude resolution leaves a previously selected policy intact', () => {
    const selected = S.modelAdapters.claudeHookModelObservations(owner, {
      hook_event_name: 'PostModelSwitch', session_id: 'provider-1', requested_model: 'opusplan', to_model: 'claude-opus-5',
    }, 100);
    let state = null;
    for (const fact of selected) state = S.reduceModelObservation(state, fact).state;
    assert.equal(state.selection.value, 'opusplan');
    const automatic = S.modelAdapters.claudeHookModelObservations(owner, {
      hook_event_name: 'PostModelSwitch', session_id: 'provider-1', requested_model: null, to_model: 'claude-sonnet-5',
    }, 200);
    assert.deepEqual(automatic.map((fact) => fact.kind), ['resolved']);
    state = S.reduceModelObservation(state, automatic[0]).state;
    assert.equal(state.selection.value, 'opusplan');
    assert.equal(state.selection.selectionKind, 'policy');
    assert.equal(state.resolved.value, 'claude-sonnet-5');
  });

  S.test('Claude transcript ignores foreign session, child-agent and sidechain identity evidence', () => {
    const rows = S.modelAdapters.claudeModelObservations(owner, [
      { type: 'attachment', session_id: 'foreign', timestamp: 100, attachment: { type: 'model', identity: { modelId: 'claude-bad' } } },
      { type: 'attachment', sessionId: 'provider-1', agent_id: 'child', timestamp: 110, attachment: { type: 'model', identity: { modelId: 'claude-child' } } },
      { type: 'attachment', sessionId: 'provider-1', parentSessionId: 'provider-1', timestamp: 120, attachment: { type: 'model', identity: { modelId: 'claude-child-parent' } } },
      { type: 'attachment', sessionId: 'provider-1', isSidechain: true, timestamp: 130, attachment: { type: 'model', identity: { modelId: 'claude-sidechain' } } },
      { type: 'attachment', timestamp: 90, attachment: { type: 'model', identity: { modelId: 'claude-root' } } },
    ]);
    assert.deepEqual(rows.map((x) => [x.kind, x.value]), [['selection', 'claude-root'], ['resolved', 'claude-root']]);
  });

  S.test('Codex idle settings do not overwrite the older completed turn and reject foreign thread records', () => {
    const codexOwner = Object.freeze({ ...owner, agentType: 'codex' });
    const rows = S.modelAdapters.codexModelObservations(codexOwner, [
      { type: 'turn_context', timestamp: '2026-01-01T00:00:00Z', payload: { model: 'gpt-old', effort: 'low', turn_id: 't1' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
      { type: 'event_msg', timestamp: '2026-01-02T00:00:00Z', ordinal: 15, payload: { type: 'thread_settings_applied', thread_id: 'provider-1', thread_settings: { model: 'gpt-new', reasoning_effort: 'high' } } },
      { type: 'event_msg', timestamp: '2026-01-03T00:00:00Z', ordinal: 99, payload: { type: 'thread_settings_applied', thread_id: 'foreign', thread_settings: { model: 'bad' } } },
    ]);
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.sourceRevision]), [
      ['selection', 'gpt-new', '15'], ['resolved', 'gpt-new', '15'], ['completed-turn', 'gpt-old', 't1'],
    ]);
    const replay = S.modelAdapters.codexModelObservations(codexOwner, [
      { type: 'turn_context', timestamp: '2026-01-01T00:00:00Z', payload: { model: 'gpt-old', effort: 'low', turn_id: 't1' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'unrelated appended record' } },
    ]);
    assert.equal(replay.find((fact) => fact.kind === 'completed-turn').sourceRevision, 't1');
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [
      { type: 'turn_context', timestamp: '2026-01-01T00:00:00Z', payload: { model: 'gpt-failed', turn_id: 'x' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'x', error: { message: 'no' } } },
      { type: 'turn_context', timestamp: '2026-01-02T00:00:00Z', payload: { model: 'gpt-aborted', turn_id: 'y' } },
      { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'y' } },
      { type: 'turn_context', timestamp: '2026-01-03T00:00:00Z', payload: { model: 'gpt-pending', turn_id: 'z' } },
    ]), []);
  });

  S.test('Codex preserves the latest successful turn when newer turns are pending or fail', () => {
    const codexOwner = Object.freeze({ ...owner, agentType: 'codex' });
    const rows = S.modelAdapters.codexModelObservations(codexOwner, [
      { type: 'turn_context', timestamp: '2026-01-01T00:00:00Z', payload: { model: 'gpt-complete', turn_id: 'done' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'done' } },
      { type: 'turn_context', timestamp: '2026-01-02T00:00:00Z', payload: { model: 'gpt-pending', turn_id: 'pending' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'unrelated' } },
      { type: 'turn_context', timestamp: '2026-01-03T00:00:00Z', payload: { model: 'gpt-failed', turn_id: 'failed' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'failed', error: { message: 'failed' } } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'pending' } },
    ]);
    assert.deepEqual(rows.map((x) => [x.kind, x.value]), [['completed-turn', 'gpt-complete']]);
  });

  S.test('Gemini emits only recorded concrete response turns and ignores subagent and policy rows', () => {
    const geminiOwner = Object.freeze({ ...owner, agentType: 'gemini' });
    const rows = S.modelAdapters.geminiModelObservations(geminiOwner, { sessionId: 'provider-1', messages: [
      { type: 'gemini', model: 'pro', content: 'policy', timestamp: '2026-01-01T00:00:00Z' },
      { type: 'gemini', model: '<synthetic>', content: 'x', timestamp: '2026-01-02T00:00:00Z' },
      { type: 'gemini', model: 'gemini-2.5-pro', content: 'answer', id: 'm1', timestamp: '2026-01-03T00:00:00Z' },
    ] });
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.source, x.sourceRevision]), [['completed-turn', 'gemini-2.5-pro', 'gemini:transcript-turn', 'm1']]);
    assert.deepEqual(S.modelAdapters.geminiModelObservations(geminiOwner, { sessionId: 'provider-1', kind: 'subagent', messages: [{ type: 'gemini', model: 'gemini-2.5-pro', content: 'x', timestamp: '2026-01-01T00:00:00Z' }] }), []);
  });

  S.test('Gemini accepts long string or array response content and excludes errors and utility-only messages', () => {
    const geminiOwner = Object.freeze({ ...owner, agentType: 'gemini' });
    const rows = S.modelAdapters.geminiModelObservations(geminiOwner, { sessionId: 'provider-1', messages: [
      { type: 'gemini', model: 'gemini-2.5-pro', content: 'x'.repeat(2000), timestamp: '2026-01-01T00:00:00Z' },
      { type: 'gemini', model: 'gemini-2.5-pro', content: ['response'], timestamp: '2026-01-02T00:00:00Z' },
      { type: 'gemini', model: 'gemini-2.5-pro', content: 'error content', error: { message: 'failed' }, timestamp: '2026-01-03T00:00:00Z' },
      { type: 'gemini', model: 'gemini-2.5-pro', content: '', metadata: { utility: true }, timestamp: '2026-01-04T00:00:00Z' },
      { type: 'gemini', model: 'gemini-2.5-pro', content: '', tokens: { input: 1, output: 2 }, timestamp: '2026-01-05T00:00:00Z' },
    ] });
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.observedAtMs]), [['completed-turn', 'gemini-2.5-pro', Date.parse('2026-01-05T00:00:00Z')]]);
  });

  S.test('OpenCode preserves explicit providers and custom default models, filtering auxiliary rows', () => {
    const openOwner = Object.freeze({ ...owner, agentType: 'opencode' });
    const rows = S.modelAdapters.opencodeModelObservations(openOwner, {
      sessionRow: frozen({ id: 'provider-1', model: '{"id":"default","providerID":"custom"}', time_updated: 77 }),
      assistantRows: [
        { id: 'summary', data: { role: 'assistant', summary: true, modelID: 'bad', providerID: 'x', time: { completed: 80 } } },
        { id: 'incomplete', data: { role: 'assistant', modelID: 'bad', providerID: 'x', time: { completed: 0 } } },
        { id: 'good', data: JSON.stringify({ role: 'assistant', modelID: 'kimi-k2.7-code-highspeed', providerID: 'moonshotai', time: { completed: 99 } }) },
      ],
    });
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.providerId]), [
      ['selection', 'default', 'custom'], ['resolved', 'default', 'custom'], ['completed-turn', 'kimi-k2.7-code-highspeed', 'moonshotai'],
    ]);
    assert.deepEqual(S.modelAdapters.opencodeModelObservations(openOwner, { sessionRow: { id: 'provider-1', parent_id: 'child', model: { id: 'auto', providerID: 'custom' } }, assistantRows: [] }), []);
  });

  S.test('OpenCode 1.x: a later turn on another model outranks the session row its turn bumped (row model is creation-time)', () => {
    const { compatibilityModelFact } = require('../../../lib/coding-session-model-projection');
    const openOwner = Object.freeze({ ...owner, agentType: 'opencode' });
    // Observed on 1.19.5 after a carrier switch: session.model stays m1, time_updated lands 2 ms after the m2 turn.
    const rows = S.modelAdapters.opencodeModelObservations(openOwner, {
      sessionRow: { id: 'provider-1', model: '{"id":"m1","providerID":"probe"}', time_created: 1000, time_updated: 21280 },
      assistantRows: [
        { id: 'a1', data: { role: 'assistant', modelID: 'm1', providerID: 'probe', time: { completed: 1500 } } },
        { id: 'a2', data: { role: 'assistant', modelID: 'm2', providerID: 'probe', time: { completed: 21278 } } },
      ],
    });
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.observedAtMs]), [
      ['selection', 'm1', 1000], ['resolved', 'm1', 1000], ['completed-turn', 'm2', 21278],
    ]);
    const byKind = Object.fromEntries(rows.map((x) => [x.kind === 'completed-turn' ? 'lastCompletedTurn' : x.kind, x]));
    const winner = compatibilityModelFact(byKind);
    assert.equal(winner.value, 'm2');
    assert.equal(winner.source, 'opencode:message');
  });

  S.test('OpenCode binds explicit assistant session IDs and accepts model objects without providerID', () => {
    const openOwner = Object.freeze({ ...owner, agentType: 'opencode' });
    const rows = S.modelAdapters.opencodeModelObservations(openOwner, {
      sessionRow: { id: 'provider-1', model: { modelID: 'custom/default' } },
      assistantRows: [
        { id: 'foreign', session_id: 'other', data: { role: 'assistant', modelID: 'bad', providerID: 'custom', time: { completed: 10 } } },
        { id: 'valid', sessionID: 'provider-1', data: { role: 'assistant', modelID: 'good', providerID: 'custom', time: { completed: 20 } } },
      ],
    });
    assert.deepEqual(rows.map((x) => [x.kind, x.value, x.providerId]), [
      ['selection', 'custom/default', null], ['resolved', 'custom/default', null], ['completed-turn', 'good', 'custom'],
    ]);
  });

  S.test('oversized values are ignored and inputs stay frozen and unchanged', () => {
    const record = Object.freeze({ type: 'assistant', timestamp: 1, message: Object.freeze({ model: 'm'.repeat(257) }) });
    const input = Object.freeze([record]);
    assert.deepEqual(S.modelAdapters.claudeModelObservations(owner, input), []);
    const codexOwner = Object.freeze({ ...owner, agentType: 'codex' });
    assert.deepEqual(S.modelAdapters.codexModelObservations(codexOwner, [{ type: 'event_msg', timestamp: 5, ordinal: 1,
      payload: { type: 'thread_settings_applied', thread_id: 'provider-1', thread_settings: { model: 'gpt-good', reasoning_effort: 'ø'.repeat(129) } } }]), []);
    assert.equal(record.message.model.length, 257);
    assert.equal(owner.processGeneration, 2);
  });
});