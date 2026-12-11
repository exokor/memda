'use strict';
const S = require('../state');
const rawSourceTest = require('node:test');
const assert = require('node:assert/strict');



// The SOURCE owner counter may be a real 0. It cannot borrow a recipe or physical counter.

rawSourceTest('source boundary: exit owner keeps explicit canonical zero and refuses unknown raw generations', () => {
  const assert = require('node:assert/strict');
  const { captureExitLeadOwner } = require('../../../lib/session-create/native-lead-server-wiring');
  const base = { id: 'source-zero-exit', _launchPlanGeneration: 12,
    _modelExecutionRecipe: { processGeneration: 9, harness: 'claude-code', providerThreadId: 'source-thread' } };
  assert.equal(captureExitLeadOwner({ ...base, _modelProcessGeneration: 0 }).processGeneration, 0);
  for (const value of [undefined, null, '', '0', '9', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(captureExitLeadOwner({ ...base, _modelProcessGeneration: value }).processGeneration, null);
  }
  assert.equal(captureExitLeadOwner({ ...base, _modelProcessGeneration: 9 }).processGeneration, 9);
});

rawSourceTest('source boundary: captured-empty source zero requires its matching raw recipe and private carry', () => {
  const assert = require('node:assert/strict');
  const { attachCapturedEmptySourceEnvironmentRestore, hasCapturedEmptySourceEnvironmentRestore } = require('../../../lib/lead-model-restore-reconciliation');
  const source = { id: 'source-zero-empty', _modelProcessGeneration: 0, _launchPlanGeneration: 12,
    _launchEnvOverridesCaptureState: 'captured-empty', _modelExecutionRecipe: {
      version: 1, ctmSessionId: 'source-zero-empty', processGeneration: 0, harness: 'claude-code',
      providerThreadId: 'source-thread', routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null, transitionId: null, sourceEnvironmentReference: 'captured-empty' } };
  const message = {};
  assert.equal(attachCapturedEmptySourceEnvironmentRestore(source, message), true);
  assert.equal(hasCapturedEmptySourceEnvironmentRestore(message), true);
  assert.equal(hasCapturedEmptySourceEnvironmentRestore({ ...message }), false);
  assert.equal(attachCapturedEmptySourceEnvironmentRestore({ ...source,
    _modelExecutionRecipe: { ...source._modelExecutionRecipe, processGeneration: 12 } }, {}), false);
});

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.beforeEach = __split_t.beforeEach; }

// Hermetic data dir (set in before(), restored in after(), never at module top level). Several
// suites below drive the REAL prepareProviderSession, which resolves the hub agent bundle from
// lib/data-dir.js's getDataDir() -- process.env.CTM_DATA_DIR, else ~/.memda/data. On a box that
// carries exactly ONE hub pointer the agent-bundle sole-hub fallback resolves a bundle
// for this file's synthetic session ids, so applyAgentBundleToSpawn prepends `--add-dir <tree>/claude`
// to the argv under test and every argv deep-equal fails. Pin the data dir at a fresh empty temp dir
// for this file so the result never depends on the caller's machine state. The CTM skills plugin lane
// likewise inserts `--plugin-dir <tree>/claude`
// into every Claude lead spawn; this file pins model argv, not plugin wiring (covered by
// tests/agent-bundle-spawn.test.js), so the lane is pinned off here.
{
  const __envT = require('node:test');
  const __envFs = require('node:fs');
  const __envOs = require('node:os');
  const __envPath = require('node:path');
  const retiredDataDir = process.env.CTM_DATA_DIR;
  const retiredPluginFlag = process.env.CTM_SKILLS_PLUGIN;
  let pinnedDataDir = '';
  __envT.before(() => {
    pinnedDataDir = __envFs.mkdtempSync(__envPath.join(__envOs.tmpdir(), 'ctm-native-agent-model-args-'));
    process.env.CTM_DATA_DIR = pinnedDataDir;
    process.env.CTM_SKILLS_PLUGIN = '0';
  });
  __envT.after(() => {
    if (retiredDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = retiredDataDir;
    if (retiredPluginFlag === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = retiredPluginFlag;
    __envFs.rmSync(pinnedDataDir, { recursive: true, force: true });
  });
}






{ const __split_t = require('../../../lib/native-agent-model-args'); S.hasExplicitNativeModelArg = __split_t.hasExplicitNativeModelArg; S.injectNativeAgentModelArgs = __split_t.injectNativeAgentModelArgs; S.nativeProviderForAgent = __split_t.nativeProviderForAgent; S.selectNativeAgentLaunchModel = __split_t.selectNativeAgentLaunchModel; }
{ const __split_t = require('../../../lib/session-history'); S.extractResumeTarget = __split_t.extractResumeTarget; }
// The one reserved worker alias; imported (never respelled) -- the literal is pinned below.
{ const __split_t = require('../../../lib/model-proxy/lead-worker-picks'); S.WORKER_MODEL_ALIAS = __split_t.WORKER_MODEL_ALIAS; }
// Fixtures read the qualified table, never a hand-written Codex version.
{ const __split_t = require('../../../lib/codex-harness-qualification'); S.LATEST_QUALIFIED_CODEX_VERSION = __split_t.LATEST_QUALIFIED_CODEX_VERSION; S.CODEX_QUALIFIED_FLOOR = __split_t.CODEX_QUALIFIED_FLOOR; S.CODEX_COMPACTION_SCHEMA_RECEIPT = __split_t.CODEX_COMPACTION_SCHEMA_RECEIPT; }
// The ONE deny constant the
// launch prepends for an unservable Codex pick -- imported, never respelled in this file.
{ const __split_t = require('../../../lib/session-create/subagent-pick'); S.CODEX_NATIVE_SUBAGENT_DENY_ARGS = __split_t.CODEX_NATIVE_SUBAGENT_DENY_ARGS; }

S.describe('deferred canonical-source ownership', () => {
  S.it('preserves canonical generation zero independently of physical launch generation twelve', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = { id: 'deferred-zero', _modelProcessGeneration: 0, _launchPlanGeneration: 12,
      _claudeSessionId: 'source-zero-thread', _launchEnvOverrides: {},
      _modelTransitionLaunchContext: { processGeneration: 0, providerThreadId: 'source-zero-thread',
        executablePath: 'claude', args: ['--resume', 'source-zero-thread'], workingDirectory: '/tmp' } };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.ok(snapshot);
    assert.equal(snapshot.processGeneration, 0);
    const placeholder = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    assert.equal(placeholder._modelProcessGeneration, 0);
    assert.equal(placeholder._launchPlanGeneration, 12);
    assert.equal(placeholder._modelTransitionLaunchContext.processGeneration, 0);
  });

  S.it('proves the actual source-to-placeholder transfer without granting a cloned replacement', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    assert.equal(typeof runtime.matchesDeferredRestoreLaunchOwnership, 'function');
    const source = { id: 'deferred-transfer', _modelProcessGeneration: 2, _launchPlanGeneration: 12,
      _claudeSessionId: 'source-transfer-thread', _launchEnvOverrides: {} };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    const placeholder = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: { ...placeholder }, sourceSession: source }), false);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: { ...source } }), false);
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership({ ...snapshot }, { id: source.id, _restoreDeferred: true }), false);
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, { id: source.id, _restoreDeferred: true }), false, 'one source capture cannot rebind onto another placeholder');
    placeholder._launchEnvOverrides = { ...placeholder._launchEnvOverrides };
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), false, 'same fields on a new private environment object do not preserve the handoff');
  });

  S.it('refuses an unknown or malformed canonical source generation instead of borrowing a recipe or physical counter', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    for (const canonical of [undefined, null, '', '0', '3', 1.5, -1, -0.5, NaN, Infinity, {}, [], true]) {
      const source = { id: 'deferred-malformed', _modelProcessGeneration: canonical, _launchPlanGeneration: 12,
        _modelExecutionRecipe: { processGeneration: 3 }, _claudeSessionId: 'malformed-thread' };
      assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source), null,
        `canonical source ${JSON.stringify(canonical)} is not a launch owner`);
    }
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership({ id: 'deferred-malformed', _launchPlanGeneration: 12,
      _modelExecutionRecipe: { processGeneration: 3 } }), null,
    'a missing canonical generation is unknown, never 0');
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership({ id: 'deferred-malformed-only-physical',
      _launchPlanGeneration: 12, agentSessionId: 'generic-thread' }), null,
    'a generic physical counter alone grants no canonical ownership to this module');
  });

  S.it('requires a present recipe generation to agree with the canonical source raw, and never lets it stand in', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const canonicalZero = { id: 'deferred-recipe', _modelProcessGeneration: 0, _launchPlanGeneration: 12 };
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership({ ...canonicalZero,
      _modelExecutionRecipe: { processGeneration: 3 } }), null,
    'a recipe generation different from the canonical 0 is a different launch, never a fallback');
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership({ ...canonicalZero,
      _modelExecutionRecipe: { processGeneration: '0' } }), null, 'a recipe generation is compared raw');
    const agreeing = runtime.captureDeferredRestoreLaunchOwnership({ ...canonicalZero,
      _modelExecutionRecipe: { processGeneration: 0, providerThreadId: 'recipe-thread' } });
    assert.ok(agreeing, 'a recipe that agrees raw with the canonical 0 still captures');
    assert.equal(agreeing.processGeneration, 0);
    assert.equal(agreeing.modelExecutionRecipe.processGeneration, 0);
  });

  S.it('requires a present launch context to carry the source raw generation and one of its own threads', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = (context, extra = {}) => ({ id: 'deferred-context', _modelProcessGeneration: 0,
      _launchPlanGeneration: 12, _claudeSessionId: 'source-thread', _modelTransitionLaunchContext: context, ...extra });
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source({ processGeneration: '0', providerThreadId: 'source-thread' })), null,
      'a numeric-string context generation is not the raw canonical generation');
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source({ providerThreadId: 'source-thread' })), null,
      'a missing context generation is unknown, never canonical 0');
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source({ processGeneration: 1, providerThreadId: 'source-thread' })), null,
      'a context from another generation is not this launch');
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source({ processGeneration: 0, providerThreadId: 'other-thread' })), null,
      'a context naming a foreign thread is not this launch');
    const captured = runtime.captureDeferredRestoreLaunchOwnership(source({ processGeneration: 0,
      providerThreadId: 'source-thread', executablePath: 'claude', args: ['--resume', 'source-thread'] }));
    assert.ok(captured);
    assert.equal(captured.modelTransitionLaunchContext.processGeneration, 0);
    assert.equal(captured.modelTransitionLaunchContext.providerThreadId, 'source-thread');
    assert.deepEqual(captured.modelTransitionLaunchContext.args, ['--resume', 'source-thread']);
    assert.ok(runtime.captureDeferredRestoreLaunchOwnership(source({ processGeneration: 0, providerThreadId: null })),
      'a context that names no thread at all is not a mismatch');
  });

  S.it('reads a canonical SOURCE recipe at generation zero while the ordinary target/env reading still refuses it', () => {
    const { modelExecutionRecipeFromEnv, modelExecutionRecipeMetadata,
      sourceModelExecutionRecipeMetadata } = require('../../../lib/model-execution-recipe-metadata');
    const { attachCapturedEmptySourceEnvironmentRestore,
      hasCapturedEmptySourceEnvironmentRestore } = require('../../../lib/lead-model-restore-reconciliation');
    const recipe = { version: 1, ctmSessionId: 'source-zero-recipe', processGeneration: 0, harness: 'claude-code',
      providerThreadId: 'source-thread', routeId: null, wireModelId: null, profileFingerprint: null,
      factsRevision: null, transitionId: null, sourceEnvironmentReference: 'captured-empty' };
    // The SOURCE-only reading keeps an EXPLICIT raw 0 as a real generation (never re-written as 1)...
    assert.deepEqual(sourceModelExecutionRecipeMetadata(recipe,
      { sessionId: 'source-zero-recipe', processGeneration: 0 }), { modelExecutionRecipe: recipe });
    assert.notEqual(sourceModelExecutionRecipeMetadata(recipe, {}).modelExecutionRecipe, recipe,
      'the sanitized recipe is a closed copy, not the caller object');
    // ...but a missing/malformed canonical source never borrows the recipe's own generation.
    for (const generation of [undefined, null, '0', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.deepEqual(sourceModelExecutionRecipeMetadata(recipe,
        { sessionId: 'source-zero-recipe', processGeneration: generation }), {},
      `canonical source ${JSON.stringify(generation)} is not this recipe's generation`);
    }
    assert.deepEqual(sourceModelExecutionRecipeMetadata(recipe,
      { sessionId: 'other-session', processGeneration: 0 }), {}, 'a mismatched source session refuses');
    assert.deepEqual(sourceModelExecutionRecipeMetadata(recipe,
      { sessionId: 'source-zero-recipe', processGeneration: 1 }), {}, 'a mismatched source generation refuses');
    assert.deepEqual(sourceModelExecutionRecipeMetadata(undefined,
      { sessionId: 'source-zero-recipe', processGeneration: 0 }), {}, 'an absent recipe is never a fallback');
    assert.deepEqual(sourceModelExecutionRecipeMetadata({}, {}), {});
    // The ORDINARY target/host readings keep their >= 1 floor.
    assert.deepEqual(modelExecutionRecipeMetadata(recipe,
      { sessionId: 'source-zero-recipe', processGeneration: 0 }), {}, 'a TARGET recipe at generation 0 is still invalid');
    assert.equal(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(recipe) }), undefined);
    assert.equal(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE:
      JSON.stringify({ ...recipe, processGeneration: 1 }) }).processGeneration, 1);

    // The captured-empty private carry accepts a genuine raw SOURCE 0 with its matching raw recipe...
    const source = (overrides = {}) => ({ id: 'source-zero-recipe', _modelProcessGeneration: 0,
      _launchEnvOverridesCaptureState: 'captured-empty', _modelExecutionRecipe: recipe, ...overrides });
    const message = {};
    assert.equal(attachCapturedEmptySourceEnvironmentRestore(source(), message), true);
    assert.equal(hasCapturedEmptySourceEnvironmentRestore(message), true);
    // ...a spread/serialized copy of the message is never the private carry...
    assert.equal(hasCapturedEmptySourceEnvironmentRestore({ ...message }), false);
    assert.equal(hasCapturedEmptySourceEnvironmentRestore(JSON.parse(JSON.stringify(message))), false);
    // ...a mismatched recipe generation, session or missing marker refuses...
    assert.equal(attachCapturedEmptySourceEnvironmentRestore(source({
      _modelExecutionRecipe: { ...recipe, processGeneration: 12 } }), {}), false);
    assert.equal(attachCapturedEmptySourceEnvironmentRestore(source({
      _modelExecutionRecipe: { ...recipe, ctmSessionId: 'other-session' } }), {}), false);
    assert.equal(attachCapturedEmptySourceEnvironmentRestore(source({
      _modelExecutionRecipe: { ...recipe, sourceEnvironmentReference: undefined } }), {}), false);
    // ...and an unknown/malformed canonical source never borrows the recipe's generation.
    for (const generation of [undefined, null, '0', -1, 1.5, 12]) {
      assert.equal(attachCapturedEmptySourceEnvironmentRestore(source({ _modelProcessGeneration: generation }), {}),
        false, `canonical source ${JSON.stringify(generation)} never borrows the recipe generation`);
    }
    assert.equal(attachCapturedEmptySourceEnvironmentRestore(source({ _modelProcessGeneration: 0,
      _launchEnvOverridesCaptureState: 'unknown' }), {}), false, 'only the captured-empty state restores');
  });

  S.it('copies the independent physical launch counter raw and keeps a valid zero', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    for (const physical of [undefined, null, '12', 12.5, -1, NaN, {}]) {
      const snapshot = runtime.captureDeferredRestoreLaunchOwnership({ id: 'deferred-physical',
        _modelProcessGeneration: 5, _launchPlanGeneration: physical });
      assert.ok(snapshot, `canonical 5 with physical ${JSON.stringify(physical)} still captures`);
      assert.equal(snapshot.launchPlanGeneration, null, `physical ${JSON.stringify(physical)} is bounded unknown, never borrowed`);
    }
    const zero = { id: 'deferred-physical-zero', _modelProcessGeneration: 5, _launchPlanGeneration: 0 };
    const zeroSnapshot = runtime.captureDeferredRestoreLaunchOwnership(zero);
    assert.equal(zeroSnapshot.launchPlanGeneration, 0, 'a valid physical zero is not replaced by truthiness');
    const zeroPlaceholder = { id: zero.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(zeroSnapshot, zeroPlaceholder), true);
    assert.equal(zeroPlaceholder._modelProcessGeneration, 5);
    assert.equal(zeroPlaceholder._launchPlanGeneration, 0, 'the independent counter stays 0 through the transfer');
    const unknownSource = { id: 'deferred-physical-unknown', _modelProcessGeneration: 5 };
    const unknownPlaceholder = { id: unknownSource.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(
      runtime.captureDeferredRestoreLaunchOwnership(unknownSource), unknownPlaceholder), true);
    assert.equal(unknownPlaceholder._launchPlanGeneration, null,
      'an unknown physical counter is never borrowed from the canonical generation');
  });

  S.it('proves the actual handoff privately: forged, cloned, rebound and mutated placeholders are not the origin', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = { id: 'deferred-forgery', _modelProcessGeneration: 2, _launchPlanGeneration: 12,
      _claudeSessionId: 'source-forgery-thread', _launchEnvOverrides: { HOME: '/tmp/source-home' },
      _modelExecutionRecipe: { processGeneration: 2, providerThreadId: 'source-forgery-thread' },
      _modelTransitionLaunchContext: { processGeneration: 2, providerThreadId: 'source-forgery-thread' },
      lead_route: { route_id: 'source-route', model: 'source-model' },
      _leadRouteTokenOwnership: { token: 'private-source-token', processGeneration: 2 } };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.ok(snapshot);
    for (const forged of [{ ...snapshot }, JSON.parse(JSON.stringify(snapshot)),
      { ...snapshot, launchEnvOverrides: { ...snapshot.launchEnvOverrides } }]) {
      assert.equal(runtime.transferDeferredRestoreLaunchOwnership(forged, { id: source.id, _restoreDeferred: true }), false,
        'only the exact frozen snapshot this module returned can be transferred');
    }
    const genuine = () => {
      const sourceSession = { ...source };
      const captured = runtime.captureDeferredRestoreLaunchOwnership(sourceSession);
      const placeholder = { id: sourceSession.id, _restoreDeferred: true };
      assert.equal(runtime.transferDeferredRestoreLaunchOwnership(captured, placeholder), true);
      return { sourceSession, captured, placeholder };
    };
    const first = genuine();
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: first.placeholder, sourceSession: first.sourceSession }), true);
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(first.captured, first.placeholder), true,
      'an exact repeat on the SAME unchanged placeholder is idempotent');
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(first.captured, { id: source.id, _restoreDeferred: true }), false,
      'one capture binds to exactly one placeholder object');
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(
      runtime.captureDeferredRestoreLaunchOwnership({ ...source }), first.placeholder), false,
    'one placeholder never accepts a second source handoff');
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(runtime.captureDeferredRestoreLaunchOwnership({ ...source }),
      { id: source.id }), false, 'a non-deferred object is not a park placeholder');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: first.placeholder,
      sourceSession: { ...first.sourceSession } }), false, 'an equal-field replacement session is not the captured source object');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: { ...first.placeholder },
      sourceSession: first.sourceSession }), false, 'a same-ID replacement placeholder was never transferred onto');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({}), false);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership(), false);
    const mutations = {
      'deferred flag': (p) => { p._restoreDeferred = false; },
      'session id': (p) => { p.id = `${source.id}-other`; },
      'canonical generation': (p) => { p._modelProcessGeneration = 3; },
      'physical counter': (p) => { p._launchPlanGeneration = 13; },
      'recipe object': (p) => { p._modelExecutionRecipe = { ...p._modelExecutionRecipe }; },
      'launch context': (p) => { p._modelTransitionLaunchContext = { ...p._modelTransitionLaunchContext }; },
      'private environment': (p) => { p._launchEnvOverrides = { ...p._launchEnvOverrides }; },
      'environment capture state': (p) => { p._launchEnvOverridesCaptureState = 'unknown'; },
      'lead route': (p) => { p.lead_route = { ...p.lead_route }; },
      'route token ownership': (p) => { p._leadRouteTokenOwnership = { ...p._leadRouteTokenOwnership }; },
      'provider thread identity': (p) => { p._claudeSessionId = 'replacement-thread'; },
      'agent session identity': (p) => { p.agentSessionId = 'replacement-agent-thread'; },
    };
    for (const [label, mutate] of Object.entries(mutations)) {
      const handedOff = genuine();
      assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: handedOff.placeholder,
        sourceSession: handedOff.sourceSession }), true, `${label} starts from a genuine handoff`);
      mutate(handedOff.placeholder);
      assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: handedOff.placeholder,
        sourceSession: handedOff.sourceSession }), false, `${label} mutation breaks the private handoff proof`);
      assert.equal(runtime.transferDeferredRestoreLaunchOwnership(handedOff.captured, handedOff.placeholder), false,
        `${label} mutation prevents an idempotent rebind`);
    }
  });

  S.it('issues and validates a genuine canonical-zero source against a strictly newer target, refusing zero/equal/older/raw-string targets', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = { id: 'deferred-zero-attempt', _modelProcessGeneration: 0, _launchPlanGeneration: 12,
      _claudeSessionId: 'source-zero-attempt-thread', _launchEnvOverrides: {} };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.ok(snapshot);
    const placeholder = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    assert.equal(placeholder._modelProcessGeneration, 0, 'the canonical source zero survives the park transfer');
    assert.equal(placeholder._launchPlanGeneration, 12, 'the physical source counter survives the park transfer');
    placeholder._launchPlanGeneration = 13; // activation reserves the TARGET generation after parking
    placeholder._activationStartPromise = Promise.resolve();
    placeholder._activationAdmissionPromise = Promise.resolve();
    const coordinatorState = Object.freeze({ sessionId: source.id, generation: 13, status: 'spawning' });
    const registry = new Map([[source.id, placeholder]]);
    const coordinator = { getState: () => coordinatorState };
    const launchPlan = { generation: 13, sessionId: source.id, agentType: 'claude', args: ['--resume', 'target-thread'] };
    const claim = { transitionId: 'transition-zero-source', revision: 3, sourceGeneration: 0, targetGeneration: 13 };
    const base = { sourceSession: placeholder, launchPlan, generation: 13, coordinator,
      getSession: (sessionId) => registry.get(sessionId), transitionClaim: claim };
    const issueWith = (overrides = {}) => runtime.issueDeferredRestoreAttempt({ ...base, ...overrides });
    const anAttempt = () => ({ sessionId: source.id });
    assert.equal(issueWith({ attempt: anAttempt(), generation: 0 }), false, 'target generation 0 is never issued');
    assert.equal(issueWith({ attempt: anAttempt(), generation: 12 }), false,
      'a target generation that disagrees with the reserved launch plan is refused');
    assert.equal(issueWith({ attempt: anAttempt(), transitionClaim: { ...claim, targetGeneration: 12 } }), false,
      'a claim that disagrees with the reserved target generation is refused');
    assert.equal(issueWith({ attempt: anAttempt(), transitionClaim: { ...claim, targetGeneration: 0 } }), false,
      'a claim naming target 0 is refused');
    assert.equal(issueWith({ attempt: anAttempt(), transitionClaim: { ...claim, targetGeneration: '13' } }), false,
      'a raw-string claim target generation is refused');
    assert.equal(issueWith({ attempt: anAttempt(), transitionClaim: { ...claim, sourceGeneration: '0' } }), false,
      'a raw-string claim source generation is refused');
    assert.equal(issueWith({ attempt: anAttempt(), transitionClaim: { ...claim, sourceGeneration: 1 } }), false,
      'a claim naming a different source generation is refused');
    assert.equal(issueWith({ attempt: anAttempt(), launchPlan: { ...launchPlan, generation: '13' } }), false,
      'a raw-string launch-plan generation is refused');
    assert.equal(issueWith({ attempt: anAttempt(),
      coordinator: { getState: () => ({ sessionId: source.id, generation: '13', status: 'spawning' }) } }), false,
    'a raw-string coordinator generation is refused');
    placeholder._launchPlanGeneration = '13';
    assert.equal(issueWith({ attempt: anAttempt() }), false, 'a raw-string physical counter is not the target generation');
    placeholder._launchPlanGeneration = 13;
    placeholder._modelExecutionRecipe = { processGeneration: 1 };
    assert.equal(issueWith({ attempt: anAttempt() }), false, 'a recipe disagreeing with the canonical zero is refused');
    placeholder._modelExecutionRecipe = null;
    delete placeholder._modelProcessGeneration;
    assert.equal(issueWith({ attempt: anAttempt() }), false, 'an unknown canonical source is refused even with a physical counter');
    placeholder._modelProcessGeneration = 0;
    const attempt = anAttempt();
    assert.equal(issueWith({ attempt }), true, 'canonical 0 authorizes a strictly newer target generation');
    registry.delete(source.id); // the server tears the issued placeholder down before the target spawns
    const validateWith = (overrides = {}) => runtime.validateDeferredRestoreAttempt(attempt,
      { sessionId: source.id, launchPlan, generation: 13, signal: null, currentSession: null, transitionClaim: claim, ...overrides });
    assert.deepEqual(validateWith(), { sourceGeneration: 0, nativeConfigReceipt: null },
      'the issued authority reports the RAW canonical zero, not a recipe or physical fallback');
    assert.equal(validateWith({ generation: 12 }), null);
    assert.equal(validateWith({ transitionClaim: { ...claim } }), null, 'an equal-field claim copy is not the issued claim');
    assert.equal(validateWith({ currentSession: placeholder }), null);
    registry.set(source.id, placeholder);
    assert.equal(validateWith(), null, 'a live registry owner invalidates the retired placeholder attempt');
    registry.delete(source.id);
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(validateWith({ signal: aborted.signal }), null, 'an aborted transition signal refuses the attempt');
    assert.equal(runtime.retireDeferredRestoreAttempt(attempt), true);
    assert.equal(validateWith(), null, 'a retired attempt carries no authority');
    const positiveSource = { id: 'deferred-positive-attempt', _modelProcessGeneration: 3, _launchPlanGeneration: 4 };
    const positivePlaceholder = { id: positiveSource.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(
      runtime.captureDeferredRestoreLaunchOwnership(positiveSource), positivePlaceholder), true);
    positivePlaceholder._launchPlanGeneration = 9;
    positivePlaceholder._activationStartPromise = Promise.resolve();
    positivePlaceholder._activationAdmissionPromise = Promise.resolve();
    const positiveRegistry = new Map([[positiveSource.id, positivePlaceholder]]);
    const positiveIssue = (generation) => runtime.issueDeferredRestoreAttempt({
      attempt: { sessionId: positiveSource.id }, sourceSession: positivePlaceholder,
      launchPlan: { generation, sessionId: positiveSource.id }, generation,
      coordinator: { getState: () => ({ sessionId: positiveSource.id, generation, status: 'spawning' }) },
      getSession: (sessionId) => positiveRegistry.get(sessionId),
      transitionClaim: { transitionId: 'transition-positive-source', revision: 2, sourceGeneration: 3, targetGeneration: generation } });
    assert.equal(positiveIssue(9), true, 'a positive canonical source still authorizes a newer target');
    assert.equal(positiveIssue(3), false, 'an EQUAL target generation is refused');
    assert.equal(positiveIssue(2), false, 'an OLDER target generation is refused');
    assert.equal(positiveIssue(0), false, 'target generation 0 is refused');
  });
});

S.describe('deferred handoff review regressions', () => {
  S.it('detaches and freezes captured launch contents and the unknown-environment fallback', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = { id: 'immutable-transfer', _modelProcessGeneration: 0, _launchPlanGeneration: 12,
      _claudeSessionId: 'immutable-thread', _modelTransitionLaunchContext: {
        processGeneration: 0, providerThreadId: 'immutable-thread', args: ['--resume', 'immutable-thread'],
        nativeConfigReceipt: { sha256: 'a'.repeat(64), details: { mode: 'original' } },
        nativeStorageRootReceipt: { rootKey: 'b'.repeat(64), details: { mode: 'original' } },
      } };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    const captured = snapshot.modelTransitionLaunchContext;
    source._modelTransitionLaunchContext.nativeConfigReceipt.details.mode = 'changed-at-source';
    assert.equal(captured.nativeConfigReceipt.details.mode, 'original', 'captured private config is detached from its source');
    assert.ok(Object.isFrozen(captured.args));
    assert.ok(Object.isFrozen(captured.nativeConfigReceipt));
    assert.ok(Object.isFrozen(captured.nativeConfigReceipt.details));
    assert.ok(Object.isFrozen(captured.nativeStorageRootReceipt));
    assert.throws(() => captured.args.push('--model', 'fable'), TypeError);
    const placeholder = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    assert.ok(Object.isFrozen(placeholder._launchEnvOverrides), 'unknown environment cannot be mutated into a captured one');
    assert.throws(() => { placeholder._launchEnvOverrides.ANTHROPIC_MODEL = 'fable'; }, TypeError);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true);
  });

  S.it('does not mistake a second genuine capture from the SAME source object for idempotent replay', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = { id: 'capture-identity', _modelProcessGeneration: 2, _launchPlanGeneration: 12,
      _claudeSessionId: 'capture-thread', _launchEnvOverrides: {} };
    const first = runtime.captureDeferredRestoreLaunchOwnership(source);
    const placeholder = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(first, placeholder), true);
    const equalCapture = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.notEqual(equalCapture, first);
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(equalCapture, placeholder), false, 'a distinct capture is not replay of the bound capture');
    source._modelProcessGeneration = 3;
    const changedCapture = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.equal(changedCapture.processGeneration, 3);
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(changedCapture, placeholder), false);
    assert.equal(placeholder._modelProcessGeneration, 2);
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(first, placeholder), true);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true, 'teardown changes on the dead original do not revoke its immutable handoff');
  });
});

S.describe('deferred handoff immutable-copy controls', () => {
  function sourceWithDeepData() {
    const argsTransform = () => ['--resume', 'deep-copy-thread'];
    const opaqueStamp = new Date('2026-10-16T00:00:00.000Z');
    return {
      id: 'deep-copy-source', _modelProcessGeneration: 2, _launchPlanGeneration: 12,
      _providerResumeId: 'deep-copy-thread',
      _launchEnvOverrides: { ANTHROPIC_MODEL: 'source-model' },
      _modelExecutionRecipe: { processGeneration: 2, providerThreadId: 'deep-copy-thread',
        nested: { mode: 'original' }, bindings: [{ alias: 'source-alias' }] },
      _modelTransitionLaunchContext: { processGeneration: 2, providerThreadId: 'deep-copy-thread',
        executablePath: '/opt/claude', args: ['--resume', 'deep-copy-thread'],
        nativeConfigReceipt: { state: 'present', sha256: 'a'.repeat(64),
          details: { mode: 'original', levels: [1, 2] } },
        nativeStorageRootReceipt: { configuredPath: '/tmp/sessions', fingerprint: 'b'.repeat(64),
          details: { mode: 'original' } } },
      lead_route: { route_id: 'source-route', model: 'source-model',
        env: { ANTHROPIC_MODEL: 'source-model' }, argsTransform, stamp: opaqueStamp,
        profile: { fingerprint: 'c'.repeat(64),
          contextEnv: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000' } } },
      _leadRouteTokenOwnership: { token: 'private-source-token', processGeneration: 2,
        bindings: [{ alias: 'source-alias' }] },
      argsTransform, opaqueStamp,
    };
  }

  S.it('detaches and recursively freezes every captured DATA child without freezing caller-owned originals', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = sourceWithDeepData();
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.ok(snapshot);
    const captured = snapshot.modelTransitionLaunchContext;
    const frozenPaths = {
      args: () => captured.args,
      nativeConfigReceipt: () => captured.nativeConfigReceipt,
      'nativeConfigReceipt.details': () => captured.nativeConfigReceipt.details,
      'nativeConfigReceipt.details.levels': () => captured.nativeConfigReceipt.details.levels,
      nativeStorageRootReceipt: () => captured.nativeStorageRootReceipt,
      'nativeStorageRootReceipt.details': () => captured.nativeStorageRootReceipt.details,
      recipe: () => snapshot.modelExecutionRecipe,
      'recipe.nested': () => snapshot.modelExecutionRecipe.nested,
      'recipe.bindings': () => snapshot.modelExecutionRecipe.bindings,
      'recipe.bindings[0]': () => snapshot.modelExecutionRecipe.bindings[0],
      'route.env': () => snapshot.leadRoute.env,
      'route.profile.contextEnv': () => snapshot.leadRoute.profile.contextEnv,
      'token.bindings': () => snapshot.leadRouteTokenOwnership.bindings,
      'token.bindings[0]': () => snapshot.leadRouteTokenOwnership.bindings[0],
    };
    for (const [label, read] of Object.entries(frozenPaths)) {
      assert.ok(Object.isFrozen(read()), `${label} is frozen`);
    }
    // Caller-owned originals stay mutable: the capture copies, it never freezes what it was handed.
    assert.equal(Object.isFrozen(source._modelTransitionLaunchContext), false);
    assert.equal(Object.isFrozen(source._modelTransitionLaunchContext.nativeConfigReceipt.details), false);
    assert.equal(Object.isFrozen(source.lead_route), false);
    assert.equal(Object.isFrozen(source.lead_route.env), false);
    assert.doesNotThrow(() => { source.lead_route.env.ANTHROPIC_MODEL = 'mutated-at-source'; });
    // Source-side mutation cannot reach the captured data.
    source._modelTransitionLaunchContext.nativeConfigReceipt.details.mode = 'changed-at-source';
    source._modelTransitionLaunchContext.args[0] = '--mutated';
    source._modelTransitionLaunchContext.nativeStorageRootReceipt.details.mode = 'changed-at-source';
    source.lead_route.profile.contextEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '1';
    source._modelExecutionRecipe.nested.mode = 'changed-at-source';
    source._leadRouteTokenOwnership.bindings[0].alias = 'changed-at-source';
    assert.equal(captured.nativeConfigReceipt.details.mode, 'original');
    assert.equal(captured.nativeStorageRootReceipt.details.mode, 'original');
    assert.deepEqual(captured.args, ['--resume', 'deep-copy-thread']);
    assert.equal(snapshot.modelExecutionRecipe.nested.mode, 'original');
    assert.equal(snapshot.leadRoute.profile.contextEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000');
    assert.equal(snapshot.leadRouteTokenOwnership.bindings[0].alias, 'source-alias');
    assert.equal(snapshot.launchEnvOverrides.ANTHROPIC_MODEL, 'source-model');
    // The captured copies themselves cannot be mutated through the snapshot.
    assert.throws(() => captured.args.push('--model', 'fable'), TypeError);
    assert.throws(() => { captured.nativeConfigReceipt.details.mode = 'fable'; }, TypeError);
    assert.throws(() => snapshot.modelExecutionRecipe.bindings.push({ alias: 'fable' }), TypeError);
    assert.throws(() => { snapshot.leadRoute.env.ANTHROPIC_MODEL = 'fable'; }, TypeError);
    assert.throws(() => snapshot.leadRouteTokenOwnership.bindings.push({ alias: 'fable' }), TypeError);
    // Opaque live resources are retained by reference, never cloned, frozen or serialized.
    assert.equal(snapshot.leadRoute.argsTransform, source.argsTransform);
    assert.equal(snapshot.leadRoute.stamp, source.opaqueStamp);
    assert.equal(Object.isFrozen(source.argsTransform), false);
    // ...and the same immutability holds after the transfer, while the handoff still proves.
    const placeholder = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true);
    assert.equal(Object.isFrozen(placeholder._modelTransitionLaunchContext.nativeConfigReceipt.details), true);
    assert.equal(placeholder._modelTransitionLaunchContext.args[0], '--resume');
    assert.throws(() => { placeholder._modelTransitionLaunchContext.args[1] = '--mutated'; }, TypeError);
    assert.throws(() => { placeholder.lead_route.env.ANTHROPIC_MODEL = 'fable'; }, TypeError);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true,
      'the refused mutations leave the recorded handoff unchanged');
  });

  S.it('refuses a capture boundedly when a purported immutable data record cannot be copied faithfully', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const base = (receipt) => ({ id: 'unsafe-capture', _modelProcessGeneration: 0, _launchPlanGeneration: 12,
      _claudeSessionId: 'unsafe-thread',
      _modelTransitionLaunchContext: { processGeneration: 0, providerThreadId: 'unsafe-thread',
        nativeConfigReceipt: receipt } });
    const cyclic = { state: 'present' };
    cyclic.self = cyclic;
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(base(cyclic)), null,
      'a cyclic record is refused rather than guessed');
    const accessor = {};
    Object.defineProperty(accessor, 'sha256', { enumerable: true, get: () => 'a'.repeat(64) });
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(base(accessor)), null,
      'an accessor property is code, not capturable data');
    const hidden = Object.defineProperty({ state: 'present' }, 'hidden', { value: 1, enumerable: false });
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(base(hidden)), null,
      'a non-enumerable own property would be silently dropped');
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(base({ [Symbol('hidden')]: 1 })), null,
      'a symbol-keyed own property is not capturable data');
    let deep = { mode: 'leaf' };
    for (let level = 0; level < 12; level += 1) deep = { child: deep };
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(base(deep)), null,
      'a structure beyond the bounded copy depth is refused');
    const wide = {};
    for (let index = 0; index < 600; index += 1) wide[`key${index}`] = index;
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(base(wide)), null,
      'a structure beyond the bounded copy budget is refused');
    const plain = runtime.captureDeferredRestoreLaunchOwnership(base({ state: 'present', sha256: 'a'.repeat(64) }));
    assert.ok(plain, 'the same record is captured when it is plain bounded data');
    assert.equal(plain.modelTransitionLaunchContext.nativeConfigReceipt.sha256, 'a'.repeat(64));
  });

  S.it('refuses array accessor data without executing it or losing a sparse extra property', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = (data) => ({ id: 'array-copy-review', _modelProcessGeneration: 0,
      _modelTransitionLaunchContext: { processGeneration: 0, nativeConfigReceipt: { data } } });
    let getters = 0;
    const accessor = [0];
    Object.defineProperty(accessor, '0', { enumerable: true, get() { getters += 1; return 'changed'; } });
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source(accessor)), null);
    assert.equal(getters, 0, 'capturing data must never execute the array getter');
    const sparse = new Array(1);
    sparse.extra = 'must-not-disappear';
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source(sparse)), null,
      'a hole plus an extra own key is not a dense faithfully copied array');
  });

  S.it('faithfully detaches an own __proto__ data key without changing the copy prototype', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const receipt = JSON.parse('{"__proto__":{"label":"original"},"state":"present"}');
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership({ id: 'proto-copy-review',
      _modelProcessGeneration: 0, _modelTransitionLaunchContext: { processGeneration: 0,
        nativeConfigReceipt: receipt } });
    assert.ok(snapshot);
    const copy = snapshot.modelTransitionLaunchContext.nativeConfigReceipt;
    assert.equal(Object.hasOwn(copy, '__proto__'), true);
    assert.equal(Object.getPrototypeOf(copy), Object.prototype);
    assert.equal(copy.__proto__.label, 'original');
    receipt.__proto__.label = 'changed';
    assert.equal(copy.__proto__.label, 'original');
    assert.equal(Object.isFrozen(copy.__proto__), true);
  });

  S.it('treats only the exact bound snapshot as idempotent replay and never binds a rejected capture', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = { id: 'capture-replay', _modelProcessGeneration: 2, _launchPlanGeneration: 12,
      _claudeSessionId: 'replay-thread', _launchEnvOverrides: {} };
    const first = runtime.captureDeferredRestoreLaunchOwnership(source);
    const placeholder = { id: source.id, _restoreDeferred: true };
    const other = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(first, placeholder), true);
    const equalCapture = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.notEqual(equalCapture, first);
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(equalCapture, placeholder), false,
      'a distinct genuine capture is not replay of the bound capture');
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(first, placeholder), true,
      'the exact bound snapshot repeats idempotently on the unchanged placeholder');
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(first, other), false,
      'one capture binds to exactly one placeholder object');
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(equalCapture, other), true,
      'the rejected capture stays unbound and may bind its own placeholder');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: other, sourceSession: source }), true);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true,
      'the rejected attempt on the first placeholder never rebound or unbound it');
    assert.equal(placeholder._modelTransitionLaunchContext, first.modelTransitionLaunchContext);
    assert.equal(other._modelTransitionLaunchContext, equalCapture.modelTransitionLaunchContext);
  });

  S.it('keeps proving the immutable handoff for the exact dead source object, without re-reading its fields', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = { id: 'dead-source', _modelProcessGeneration: 0, _launchPlanGeneration: 12,
      _claudeSessionId: 'dead-thread', _launchEnvOverrides: { HOME: '/tmp/dead-home' },
      _modelTransitionLaunchContext: { processGeneration: 0, providerThreadId: 'dead-thread',
        args: ['--resume', 'dead-thread'] },
      _modelExecutionRecipe: { processGeneration: 0, providerThreadId: 'dead-thread' } };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    const placeholder = { id: source.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    // A legitimate park teardown: the dead source loses its PTY and every mutable runtime field moves on.
    source.ptyProcess = null;
    source._exited = true;
    source._lifecycleState = 'exited';
    source._modelProcessGeneration = 7;
    source._launchPlanGeneration = 99;
    source._modelTransitionLaunchContext = null;
    source._modelExecutionRecipe = null;
    source._launchEnvOverrides = { HOME: '/tmp/changed-home' };
    source.lead_route = { route_id: 'changed-route' };
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true,
      'source-object identity plus the immutable capture still prove origin after teardown');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: { ...source } }), false,
      'a same-ID replacement object with equal fields is not the captured source');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: null }), false);
    assert.equal(placeholder._modelProcessGeneration, 0, 'the placeholder keeps the captured canonical zero');
    assert.equal(placeholder._launchPlanGeneration, 12, 'the placeholder keeps the captured physical counter');
    assert.equal(placeholder._modelTransitionLaunchContext.args[1], 'dead-thread',
      'the placeholder serves the captured launch data, not the dead source object');
  });

  S.it('keeps an unknown private environment immutable without upgrading it to a captured one', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const unknownSource = { id: 'env-unknown', _modelProcessGeneration: 1, _launchPlanGeneration: 12 };
    const unknownSnapshot = runtime.captureDeferredRestoreLaunchOwnership(unknownSource);
    assert.equal(unknownSnapshot.launchEnvOverrides, null);
    assert.equal(unknownSnapshot.launchEnvOverridesState, 'unknown');
    const unknownPlaceholder = { id: unknownSource.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(unknownSnapshot, unknownPlaceholder), true);
    assert.equal(unknownPlaceholder._launchEnvOverridesCaptureState, 'unknown');
    assert.equal(Object.isFrozen(unknownPlaceholder._launchEnvOverrides), true);
    assert.deepEqual(unknownPlaceholder._launchEnvOverrides, {});
    assert.throws(() => { unknownPlaceholder._launchEnvOverrides.ANTHROPIC_MODEL = 'fable'; }, TypeError);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: unknownPlaceholder,
      sourceSession: unknownSource }), true);
    const capturedSource = { id: 'env-captured', _modelProcessGeneration: 1, _launchPlanGeneration: 12,
      _launchEnvOverrides: { HOME: '/tmp/captured-home' } };
    const capturedSnapshot = runtime.captureDeferredRestoreLaunchOwnership(capturedSource);
    assert.equal(capturedSnapshot.launchEnvOverridesState, 'captured');
    const capturedPlaceholder = { id: capturedSource.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(capturedSnapshot, capturedPlaceholder), true);
    assert.deepEqual(capturedPlaceholder._launchEnvOverrides, { HOME: '/tmp/captured-home' });
    assert.equal(Object.isFrozen(capturedPlaceholder._launchEnvOverrides), true);
    assert.notStrictEqual(capturedPlaceholder._launchEnvOverrides, capturedSource._launchEnvOverrides,
      'the captured environment is a detached copy, never the caller-owned object');
    capturedSource._launchEnvOverrides.HOME = '/tmp/mutated-at-source';
    assert.equal(capturedPlaceholder._launchEnvOverrides.HOME, '/tmp/captured-home');
    assert.throws(() => { capturedPlaceholder._launchEnvOverrides.HOME = '/tmp/mutated'; }, TypeError);
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder: capturedPlaceholder,
      sourceSession: capturedSource }), true);
    const emptySource = { id: 'env-captured-empty', _modelProcessGeneration: 1, _launchPlanGeneration: 12,
      _launchEnvOverrides: {} };
    const emptySnapshot = runtime.captureDeferredRestoreLaunchOwnership(emptySource);
    assert.equal(emptySnapshot.launchEnvOverridesState, 'captured',
      'an explicitly captured empty environment stays captured, never unknown');
    assert.equal(Object.isFrozen(emptySnapshot.launchEnvOverrides), true);
  });

  S.it('parks a session whose launch environment could not be captured as unavailable', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    // After adoption, an uncapturable environment is NAMED on the session. The park must
    // carry that state instead of re-reading a roots-only override set as a captured environment.
    const unavailableSource = { id: 'env-unavailable', _modelProcessGeneration: 1, _launchPlanGeneration: 12,
      _launchEnvOverrides: {}, _launchEnvOverridesCaptureState: 'unavailable',
      _launchEnvUnavailableReason: 'legacy_no_receipt' };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(unavailableSource);
    assert.equal(snapshot.launchEnvOverridesState, 'unavailable');
    assert.equal(snapshot.launchEnvOverrides, null, 'an unavailable environment is carried as no values');
    const placeholder = { id: unavailableSource.id, _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    assert.equal(placeholder._launchEnvOverridesCaptureState, 'unavailable');
    assert.deepEqual(placeholder._launchEnvOverrides, {});
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: unavailableSource }), true);
  });

  S.it('never executes an array accessor, and refuses holes, non-enumerable indexes and stray keys', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const source = (data) => ({ id: 'array-shape-review', _modelProcessGeneration: 0,
      _modelTransitionLaunchContext: { processGeneration: 0, nativeConfigReceipt: { data } } });
    let throwingGetters = 0;
    const throwing = [0];
    Object.defineProperty(throwing, '0', { enumerable: true,
      get() { throwingGetters += 1; throw new Error('an array getter must never run during capture'); } });
    let escaping;
    assert.doesNotThrow(() => { escaping = runtime.captureDeferredRestoreLaunchOwnership(source(throwing)); },
      'a throwing getter is refused without being executed, so it cannot escape as a capture exception');
    assert.equal(escaping, null);
    assert.equal(throwingGetters, 0);
    const hole = new Array(2);
    hole[1] = 'present';
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source(hole)), null,
      'a plain sparse array with a hole is refused, never silently normalized');
    const nonEnumerable = ['value'];
    Object.defineProperty(nonEnumerable, '0', { value: 'value', enumerable: false });
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source(nonEnumerable)), null,
      'a non-enumerable index would be silently upgraded by the copy, so it is refused');
    const stray = ['value'];
    stray.extra = 'stray-own-key';
    assert.equal(runtime.captureDeferredRestoreLaunchOwnership(source(stray)), null,
      'a stray own non-index key is refused instead of being dropped');
    const nested = ['outer', ['inner', 1]];
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source(nested));
    assert.ok(snapshot, 'a dense plain data array is copied');
    const copy = snapshot.modelTransitionLaunchContext.nativeConfigReceipt.data;
    assert.notEqual(copy, nested);
    assert.deepEqual(copy, ['outer', ['inner', 1]]);
    assert.ok(Object.isFrozen(copy));
    assert.ok(Object.isFrozen(copy[1]));
    nested[0] = 'mutated-at-source';
    nested[1].push(2);
    assert.deepEqual(copy, ['outer', ['inner', 1]], 'the copy is detached from the caller array');
    assert.throws(() => copy.push('fable'), TypeError);
  });

  S.it('never invokes an accessor on a whitelisted launch-context field or on the recipe', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    let whitelistGetters = 0;
    const context = { processGeneration: 0, providerThreadId: 'accessor-thread' };
    Object.defineProperty(context, 'args', { enumerable: true,
      get() { whitelistGetters += 1; return ['--resume', 'accessor-thread']; } });
    let snapshot;
    assert.doesNotThrow(() => { snapshot = runtime.captureDeferredRestoreLaunchOwnership({ id: 'accessor-fields',
      _modelProcessGeneration: 0, _claudeSessionId: 'accessor-thread', _modelTransitionLaunchContext: context }); });
    assert.equal(snapshot, null, 'an accessor whitelisted field refuses the capture');
    assert.equal(whitelistGetters, 0, 'the whitelisted field getter is never invoked');
    assert.equal(Object.hasOwn(context, 'args'), true, 'the caller object is left untouched');
    let throwingGetters = 0;
    const throwingContext = { processGeneration: 0, providerThreadId: 'accessor-thread' };
    Object.defineProperty(throwingContext, 'nativeConfigReceipt', { enumerable: true,
      get() { throwingGetters += 1; throw new Error('a launch-context getter must never run'); } });
    assert.doesNotThrow(() => { snapshot = runtime.captureDeferredRestoreLaunchOwnership({ id: 'accessor-fields',
      _modelProcessGeneration: 0, _claudeSessionId: 'accessor-thread',
      _modelTransitionLaunchContext: throwingContext }); });
    assert.equal(snapshot, null);
    assert.equal(throwingGetters, 0);
    let recipeGetters = 0;
    const recipe = { providerThreadId: 'accessor-thread' };
    Object.defineProperty(recipe, 'processGeneration', { enumerable: true,
      get() { recipeGetters += 1; return 0; } });
    assert.doesNotThrow(() => { snapshot = runtime.captureDeferredRestoreLaunchOwnership({ id: 'accessor-recipe',
      _modelProcessGeneration: 0, _claudeSessionId: 'accessor-thread', _modelExecutionRecipe: recipe }); });
    assert.equal(snapshot, null, 'an accessor recipe generation refuses the capture');
    assert.equal(recipeGetters, 0, 'the recipe getter is never invoked to decide the generation');
    const plain = runtime.captureDeferredRestoreLaunchOwnership({ id: 'accessor-fields-plain',
      _modelProcessGeneration: 0, _claudeSessionId: 'accessor-thread',
      _modelTransitionLaunchContext: { processGeneration: 0, providerThreadId: 'accessor-thread',
        args: ['--resume', 'accessor-thread'] },
      _modelExecutionRecipe: { processGeneration: 0, providerThreadId: 'accessor-thread' } });
    assert.ok(plain, 'the same fields are captured when they are plain data');
    assert.deepEqual(plain.modelTransitionLaunchContext.args, ['--resume', 'accessor-thread']);
  });

  S.it('detaches an own __proto__ data key through the transfer without touching the caller object', () => {
    const runtime = require('../../../lib/deferred-restore-attempt');
    const receipt = JSON.parse('{"__proto__":{"label":"original"},"state":"present"}');
    assert.equal(Object.hasOwn(receipt, '__proto__'), true);
    assert.equal(Object.getPrototypeOf(receipt), Object.prototype);
    const source = { id: 'proto-transfer-review', _modelProcessGeneration: 0,
      _modelTransitionLaunchContext: { processGeneration: 0, nativeConfigReceipt: receipt } };
    const snapshot = runtime.captureDeferredRestoreLaunchOwnership(source);
    assert.ok(snapshot);
    const copy = snapshot.modelTransitionLaunchContext.nativeConfigReceipt;
    assert.equal(Object.hasOwn(copy, '__proto__'), true, 'the own __proto__ key survives the copy');
    assert.equal(Object.getPrototypeOf(copy), Object.prototype, 'the intended prototype is unchanged');
    assert.deepEqual(Object.keys(copy), ['__proto__', 'state'], 'no field is invented or dropped');
    assert.equal(Object.hasOwn(copy, 'label'), false, 'no inherited field is flattened into the copy');
    assert.equal(copy.__proto__.label, 'original');
    assert.throws(() => { copy.__proto__ = { label: 'rebound' }; }, TypeError, 'the copied own key is immutable');
    assert.throws(() => { copy.__proto__.label = 'rebound'; }, TypeError, 'the copied nested value is frozen');
    receipt.__proto__.label = 'changed';
    receipt.state = 'changed';
    assert.equal(copy.__proto__.label, 'original', 'the copy is detached from the caller record');
    assert.equal(copy.state, 'present');
    assert.equal(Object.getPrototypeOf(receipt), Object.prototype, 'the caller prototype is never rewritten');
    assert.equal(Object.hasOwn(receipt, 'state'), true, 'the caller record keeps its own keys');
    assert.equal(Object.prototype.label, undefined, 'no global prototype was polluted');
    const placeholder = { id: 'proto-transfer-review', _restoreDeferred: true };
    assert.equal(runtime.transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true);
    const onPlaceholder = placeholder._modelTransitionLaunchContext.nativeConfigReceipt;
    assert.equal(onPlaceholder, copy, 'the transferred receipt is the same immutable copy');
    assert.equal(Object.hasOwn(onPlaceholder, '__proto__'), true);
    assert.equal(Object.getPrototypeOf(onPlaceholder), Object.prototype);
    assert.equal(onPlaceholder.__proto__.label, 'original');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession: source }), true,
      'the mutated caller record does not revoke the immutable copied handoff');
    assert.equal(runtime.matchesDeferredRestoreLaunchOwnership({ placeholder }), false,
      'the predicate still demands the exact source object');
    const nullProto = Object.create(null);
    nullProto.key = 'value';
    nullProto.other = 1;
    const nullSnapshot = runtime.captureDeferredRestoreLaunchOwnership({ id: 'null-proto-review',
      _modelProcessGeneration: 0,
      _modelTransitionLaunchContext: { processGeneration: 0, nativeConfigReceipt: nullProto } });
    assert.ok(nullSnapshot, 'a null-prototype record is still plain data');
    const nullCopy = nullSnapshot.modelTransitionLaunchContext.nativeConfigReceipt;
    assert.equal(Object.getPrototypeOf(nullCopy), null, 'a null prototype is preserved, never upgraded');
    assert.deepEqual(Object.keys(nullCopy), ['key', 'other']);
    assert.equal(nullCopy.key, 'value');
  });
});

S.describe('native app-server process ownership', () => {
  S.it('stamps the owned native-control role and passes only the staged target credential', () => {
    const { buildAppServerEnv } = require('../../../lib/native-history-control');
    const env = buildAppServerEnv({ homeDir: '/host/home', codexHome: '/host/home/.codex', tmpDir: null },
      { authEnvKey: 'CTM_LEAD_TOKEN' }, 'ctml_staged-target');
    assert.equal(env.CTM_PROCESS_ROLE, 'ctm-native-history-control');
    assert.equal(env.HOME, '/host/home');
    assert.equal(env.CODEX_HOME, '/host/home/.codex');
    assert.deepEqual(Object.keys(env).sort(), ['CODEX_HOME', 'CTM_LEAD_TOKEN', 'CTM_PROCESS_ROLE', 'HOME', 'LANG', 'PATH'].sort());
  });
});