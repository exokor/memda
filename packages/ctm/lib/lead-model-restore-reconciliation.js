'use strict';

const path = require('node:path');
const { sourceModelExecutionRecipeMetadata } = require('./model-execution-recipe-metadata');
// The bounds and the capture rule moved to lib/launch-environment.js. This file keeps its
// rule-1 caller contract: 'unknown' for non-object input, and 'captured' (with frozen values) for anything
// captureLaunchEnvironment accepts -- an empty set still reads as 'captured' with {}.
const { captureLaunchEnvironment, CREDENTIAL_KEY_RE } = require('./launch-environment');
// The thread clause is the SAME definition the pre-park planner check runs, so a
// plan this receipt refuses can never have been parked in the first place.
const { targetThreadClause } = require('./lead-switch-history-mode');

const ACTIVE_STATES = new Set(['queued', 'preparing', 'compacting', 'verified', 'handing_off', 'awaiting_turn']);
const RECOVERABLE_TARGET_STATES = new Set([...ACTIVE_STATES, 'failed', 'cancelled']);
const LEAD_MODEL_TRANSITION_RESTORE = Symbol('lead-model-transition-restore');
const privateSourceRecoveryEnvironment = new WeakMap();
const capturedEmptySourceEnvironmentRestores = new WeakSet();

function capturePrivateSourceEnvironment(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return Object.freeze({ state: 'unknown', values: null });
  const captured = captureLaunchEnvironment(env);
  if (captured.state === 'unavailable') return Object.freeze({ state: 'unavailable', values: null });
  return Object.freeze({ state: 'captured', values: captured.values });
}

// An EMPTY `modelId` is accepted ONLY together with the explicit
// `modelOrigin: 'cli-default'` a cli-default source recipe carries -- the rollback of such a source
// deliberately passes no `launchModelOverride`, so its recorded model is legitimately ''. Every other
// empty model stays invalid here, exactly as before.
// `freshRelaunch` records the ONE structural fact the launch-time guards cannot
// re-derive -- that this rollback relaunches the ORIGINAL argv with no resume selector and no model
// override. Only an explicit `true` is stored; every other input (absent, falsy, non-boolean) is
// `false`, so a record written before this change keeps today's exact resume-shaped rule.
function attachPrivateSourceRecoveryEnvironment(options, { ctmSessionId, agent, modelId, providerThreadId,
  routeId = null, environment, modelOrigin = null, freshRelaunch = false } = {}) {
  const origin = modelOrigin === 'cli-default' ? 'cli-default' : 'observed';
  if (!options || typeof options !== 'object' || !ctmSessionId || !providerThreadId
      || (!modelId && origin !== 'cli-default')
      || !['claude', 'codex'].includes(agent) || !environment || environment.state !== 'captured'
      || !environment.values || typeof environment.values !== 'object' || Array.isArray(environment.values)) return false;
  const bounded = capturePrivateSourceEnvironment(environment.values);
  if (bounded.state !== 'captured') return false;
  privateSourceRecoveryEnvironment.set(options, Object.freeze({ ctmSessionId: String(ctmSessionId), agent,
    modelId: String(modelId || ''), modelOrigin: origin, freshRelaunch: freshRelaunch === true,
    providerThreadId: String(providerThreadId), routeId: routeId || null, environment: bounded.values }));
  return true;
}

function carryPrivateSourceRecoveryEnvironment(source, target) {
  if (!source || typeof source !== 'object' || !target || typeof target !== 'object') return false;
  const captured = privateSourceRecoveryEnvironment.get(source);
  if (!captured) return false;
  privateSourceRecoveryEnvironment.set(target, captured);
  return true;
}

function getPrivateSourceRecoveryEnvironment(value) {
  if (!value || typeof value !== 'object') return null;
  const captured = privateSourceRecoveryEnvironment.get(value);
  if (!captured) return null;
  const environment = { ...captured.environment };
  // A routed source receives a freshly prepared proxy token. Do not carry native or stale
  // credential-shaped values into the route; its validated launch env remains final authority.
  if (captured.routeId) {
    for (const key of Object.keys(environment)) {
      if (CREDENTIAL_KEY_RE.test(key)) delete environment[key];
    }
  }
  return { ...captured, environment };
}

function attachCapturedEmptySourceEnvironmentRestore(sourceSession, restoreMessage) {
  if (!sourceSession || typeof sourceSession !== 'object' || !restoreMessage || typeof restoreMessage !== 'object'
      || sourceSession._launchEnvOverridesCaptureState !== 'captured-empty') return false;
  // The canonical SOURCE generation is read RAW from its own field only: a real 0 stays 0, and an
  // absent/malformed value is unknown -- never a truthiness/Number() fallback to the recipe's
  // generation (the old `Number(x || recipe.processGeneration || 0)` laundered null/'' into a 0 and
  // borrowed a positive recipe generation). The recipe is validated by the SOURCE-only reading of the
  // same sanitizer (0 floor); it is never re-written as a fake generation 1.
  const generation = sourceSession._modelProcessGeneration;
  const sessionId = sourceSession.id;
  const recipe = sourceModelExecutionRecipeMetadata(sourceSession._modelExecutionRecipe,
    { sessionId, processGeneration: generation }).modelExecutionRecipe;
  if (typeof sessionId !== 'string' || !sessionId
      || !Number.isSafeInteger(generation) || generation < 0) return false;
  if (!recipe || recipe.sourceEnvironmentReference !== 'captured-empty') return false;
  capturedEmptySourceEnvironmentRestores.add(restoreMessage);
  return true;
}

function hasCapturedEmptySourceEnvironmentRestore(restoreMessage) {
  return !!restoreMessage && typeof restoreMessage === 'object'
    && capturedEmptySourceEnvironmentRestores.has(restoreMessage);
}

function forwardControllerRestoreClaim(normalizedOptions, controllerOptions) {
  const forwarded = { ...normalizedOptions };
  if (controllerOptions?.source === 'lead-model' && controllerOptions.leadModelTransition) {
    Object.defineProperty(forwarded, 'leadModelTransition', {
      value: controllerOptions.leadModelTransition, enumerable: false,
    });
    Object.defineProperty(forwarded, LEAD_MODEL_TRANSITION_RESTORE, { value: true });
  }
  carryPrivateSourceRecoveryEnvironment(controllerOptions, forwarded);
  return forwarded;
}

function classifyBootTransitionOwner({ transition, actualRecipe } = {}) {
  if (!transition || !actualRecipe) return 'unknown';
  const source = transition.source_recipe || transition.sourceRecipe || {};
  const target = transition.target_recipe || transition.targetRecipe || {};
  const state = String(transition.state || '');
  const targetMatches = exactRecipeOwner(target, actualRecipe,
    transition.target_generation ?? transition.targetGeneration, transition.transition_id);
  const sourceMatches = source.providerThreadId === actualRecipe.providerThreadId
    && Number(source.processGeneration) === Number(actualRecipe.processGeneration)
    && (source.routeId || null) === (actualRecipe.routeId || null)
    && (source.routeId
      ? String(source.wireModelId || '') === String(actualRecipe.wireModelId || '')
        && (source.profileFingerprint || null) === (actualRecipe.profileFingerprint || null)
        && (source.factsRevision || null) === (actualRecipe.factsRevision || null)
      : !actualRecipe.wireModelId && !actualRecipe.profileFingerprint && !actualRecipe.factsRevision);
  if (state === 'committed' && targetMatches) return 'committed-target';
  if ((state === 'awaiting_turn' || state === 'handing_off' || state === 'verified') && targetMatches) return 'awaiting-target';
  if (sourceMatches && (ACTIVE_STATES.has(state) || state === 'failed' || state === 'cancelled')) return 'source-owner';
  if (targetMatches && RECOVERABLE_TARGET_STATES.has(state)) return 'orphan-target';
  return 'unknown';
}

function authorizeLiveTargetRestore({ transition, options, launchPlan, stagedToken } = {}) {
  const source = transition?.source_recipe || transition?.sourceRecipe || {};
  const target = transition?.target_recipe || transition?.targetRecipe || {};
  const claim = options?.leadModelTransition;
  const route = options?.launchLeadRoute || null;
  const prepared = route?.preparedPlan || null;
  const ownership = prepared?.ownership || null;
  const targetThread = String(target.providerThreadId || '');
  const request = transition?.request || {};
  const requestModelId = String(request.modelId ?? request.model_id ?? '');
  const targetModelId = String(target.wireModelId || requestModelId || '');
  const sourceModelId = String(source.wireModelId || source.sourceModelId || '');
  const effortOnly = request.effortOnly === true || request.effort_only === true;
  const modelIntentMatches = effortOnly
    ? options?.launchModelOverride === undefined
      && !!requestModelId && requestModelId === sourceModelId && targetModelId === requestModelId
      && source.providerThreadId === target.providerThreadId
      && source.harness === target.harness && (source.routeId || null) === (target.routeId || null)
      && typeof request.effort === 'string' && options?.launchEffortOverride === request.effort
    : targetModelId.length > 0 && String(options?.launchModelOverride || '') === targetModelId;
  const targetGeneration = Number(transition?.target_generation ?? transition?.targetGeneration);
  const sourceGeneration = Number(transition?.source_generation ?? transition?.sourceGeneration);
  const exactClaim = options?.[LEAD_MODEL_TRANSITION_RESTORE] === true && transition?.state === 'handing_off'
    && claim?.transitionId === transition.transition_id
    && Number(claim.revision) === Number(transition.revision)
    && Number(claim.sourceGeneration) === sourceGeneration
    && Number(claim.targetGeneration) === targetGeneration
    && Number(options?.preparedLaunchPlan?.generation) === targetGeneration
    && launchPlan === options.preparedLaunchPlan
    && Number(launchPlan?.generation) === targetGeneration
    && modelIntentMatches
    && targetThreadClause({ source, target, launchPlan })
    && target.harness === (launchPlan?.agentType === 'codex' ? 'codex-cli' : 'claude-code')
    && Number(target.processGeneration) === targetGeneration;
  if (!exactClaim) return { authorized: false, reason: 'host_target_receipt_mismatch' };

  if (!target.routeId) {
    if (route || stagedToken) return { authorized: false, reason: 'unexpected_staged_target_owner' };
    return { authorized: true, ownerKind: 'native-target' };
  }
  const profileFingerprint = target.profileFingerprint || null;
  const factsRevision = target.factsRevision || null;
  const token = ownership?.token;
  const tokenEnvKey = target.harness === 'codex-cli' ? 'CTM_LEAD_TOKEN'
    : target.harness === 'claude-code' ? 'ANTHROPIC_AUTH_TOKEN' : null;
  const preparedToken = tokenEnvKey ? prepared?.env?.[tokenEnvKey] : null;
  const routeMatches = route?.routeId === target.routeId && route?.model === target.wireModelId
    && route?.transitionId === transition.transition_id
    && Number(route?.transitionRevision) === Number(transition.revision)
    && Number(route?.sourceGeneration) === sourceGeneration
    && Number(route?.targetGeneration) === targetGeneration
    && route?.providerThreadId === targetThread
    && route?.profileFingerprint === profileFingerprint && route?.factsRevision === factsRevision;
  const ownershipMatches = ownership?.staged === true && ownership.transitionId === transition.transition_id
    && Number(ownership.processGeneration) === targetGeneration && ownership.routeId === target.routeId
    && ownership.model === target.wireModelId && ownership.providerThreadId === targetThread
    && ownership.profileFingerprint === profileFingerprint && ownership.factsRevision === factsRevision
    && typeof preparedToken === 'string' && preparedToken.length > 0 && token === preparedToken;
  const stagedMatches = !!stagedToken && stagedToken.token === token
    && stagedToken.transition_id === transition.transition_id
    && Number(stagedToken.process_generation) === targetGeneration
    && stagedToken.route_id === target.routeId && stagedToken.alias === prepared?.alias
    && stagedToken.model === target.wireModelId && stagedToken.provider_thread_id === targetThread
    && stagedToken.profile_fingerprint === profileFingerprint && stagedToken.facts_revision === factsRevision;
  const profileMatches = prepared?.alias === target.routeId && prepared?.model === target.wireModelId
    && prepared?.profile?.fingerprint === profileFingerprint && prepared?.profile?.factsRevision === factsRevision;
  if (!routeMatches || !ownershipMatches || !stagedMatches || !profileMatches) {
    return { authorized: false, reason: 'staged_target_owner_mismatch' };
  }
  return { authorized: true, ownerKind: 'routed-target' };
}

// The deferred-restore guard's decision. A journal transition in an ACTIVE
// state (queued|preparing|compacting|verified|handing_off|awaiting_turn) that this restore cannot
// prove is its own source, and that no host receipt claims, is a two-phase-commit "presumed abort":
// the target was never confirmed by a turn and no live process holds it, so the switch is aborted
// and the SOURCE recipe restored. A restore carrying `expectedProviderThreadId` is a nested source
// recovery and keeps today's refusal instead (no recursion), and a non-active journal state stays
// 'unknown' -- the controller owns it.
function classifyDeferredTransitionRestore({ transition, options, exactSource } = {}) {
  if (options?.leadModelTransition || String(options?.source || '') === 'lead-model') return 'controller-claim';
  if (exactSource === true) return 'exact-source';
  if (options?.expectedProviderThreadId && !exactSource) return 'source-recovery-mismatch';
  if (ACTIVE_STATES.has(String(transition?.state || ''))) return 'presumed-abort';
  return 'unknown';
}

/**
 * Run the presumed abort for an unconfirmed target with no live process.
 * `clearRestoreLatch` runs FIRST: the source recovery issues a nested restore of its own, which
 * would otherwise read the restore latch as "a restore is already starting" and bail. When the
 * controller still holds the transition in memory in `awaiting_turn`, its own `fail()` owns the
 * recovery (one owner, never two). Otherwise the journal is recovered through the same unowned
 * actors boot adoption uses for an orphan target. A recovery that REFUSES (returns `{ok:false}` --
 * `recoverSource` reports `source_launch_environment_unavailable` / `source_launch_context_unavailable`
 * / `source_model_unknown`, and `recoverUnownedTransition` itself `transition_source_recipe_unavailable`)
 * is reported, but the journal is still terminalized: a presumed abort must never leave the deadlock
 * in place, and the next plain restore then launches the session's own pinned/default model.
 * @returns {Promise<{action: 'controller-abandoned'|'recovered'|'terminalized'|'failed', error?: Error, reason?: string,
 *   relaunch?: boolean}>}
 */
async function runPresumedAbort({ sessionId, transition, stagedToken = null, leadModelSwitch,
  getActiveTransition, sourceLaunchContext, recordDiagnostic, clearRestoreLatch } = {}) {
  const id = String(sessionId || '');
  const transitionId = String(transition?.transition_id ?? transition?.transitionId ?? '');
  const entry = typeof leadModelSwitch?.get === 'function' ? leadModelSwitch.get(id) : null;
  if (typeof recordDiagnostic === 'function') {
    recordDiagnostic(id, 'lead-transition-presumed-abort', { transition_id: transitionId.slice(0, 16),
      state: String(transition?.state || ''), controller: entry?.state === 'awaiting_turn' ? 'entry' : 'none' });
  }
  if (typeof clearRestoreLatch === 'function') clearRestoreLatch();
  try {
    const abandoned = leadModelSwitch?.abandonUnconfirmedTarget?.(id, 'target_unconfirmed_presumed_abort');
    if (abandoned?.ok) return { action: 'controller-abandoned' };
    const recovery = await leadModelSwitch.recoverUnownedTransition({ sessionId: id, transition, actual: null,
      sourceLaunchContext });
    const recoveryRefused = recovery?.ok !== true;
    const reason = String(recovery?.reason || 'unknown').slice(0, 80);
    if (recoveryRefused && typeof recordDiagnostic === 'function') {
      recordDiagnostic(id, 'lead-transition-presumed-abort-recovery-refused', { reason });
    }
    const fresh = await getActiveTransition?.(id);
    const freshId = String(fresh?.transition_id ?? fresh?.transitionId ?? '');
    if (fresh && freshId && freshId === transitionId) {
      await leadModelSwitch.reconcileUnownedTransition({ sessionId: id, transition: fresh, stagedToken,
        reason: 'target_unconfirmed_presumed_abort' });
    }
    if (!recoveryRefused) return { action: 'recovered' };
    // After a CTM restart the in-memory source launch context
    // is gone, so recovery refuses `source_launch_context_unavailable` -- the very case this abort
    // exists for. No nested restore was issued and the client's bootstrap attempt is already spent, so
    // "the next plain restore" never came. `relaunch` tells the caller to run that plain restore NOW,
    // and only when no transition is active any more (so the re-entry can never abort again).
    const remaining = await getActiveTransition?.(id);
    return { action: 'terminalized', reason, relaunch: !remaining };
  } catch (error) {
    // HANDLE: the caller returns false either way (the restore is refused for this pass); the failure
    // is reported to the session diagnostic ring, never swallowed.
    if (typeof recordDiagnostic === 'function') {
      recordDiagnostic(id, 'lead-transition-presumed-abort-failed',
        { message: String(error?.message || error).slice(0, 160) });
    }
    return { action: 'failed', error };
  }
}

function projectDeferredRestoreLaunch({ task, sessionLaunchContext, sessionLaunchOverrides, options } = {}) {
  let projectedTask = task;
  if (options?.expectedProviderThreadId && Array.isArray(options.launchArgsOverride)) {
    projectedTask = { ...task, args: [...options.launchArgsOverride],
      ...(typeof options.launchModelOverride === 'string' ? { model_id: options.launchModelOverride } : {}),
      ...(typeof options.launchCmdOverride === 'string' ? { cmd: options.launchCmdOverride } : {}),
      ...(typeof options.launchCwdOverride === 'string' ? { cwd: options.launchCwdOverride } : {}) };
  }
  const explicit = options?.expectedProviderThreadId && options.launchEnvironmentOverrides
    && typeof options.launchEnvironmentOverrides === 'object' && !Array.isArray(options.launchEnvironmentOverrides)
    ? options.launchEnvironmentOverrides : {};
  const env = {};
  for (const [key, captured] of [
    ['HOME', sessionLaunchContext?.homeDir], ['CODEX_HOME', sessionLaunchContext?.codexHome],
    ['TMPDIR', sessionLaunchContext?.tmpDir],
  ]) {
    const value = explicit[key] || captured || sessionLaunchOverrides?.[key];
    if (typeof value === 'string' && path.isAbsolute(value)) env[key] = value;
  }
  const sourceRecovery = getPrivateSourceRecoveryEnvironment(options);
  let sourceRecoveryEnvironmentInvalid = false;
  if (privateSourceRecoveryEnvironment.has(options || {})) {
    // The empty model an override-less rollback carries is valid ONLY for a source
    // whose private record says 'cli-default'; any other empty model — and any record that disagrees
    // with the launch options or the projected task — stays invalid here.
    const emptyModelAllowed = sourceRecovery?.modelOrigin === 'cli-default';
    sourceRecoveryEnvironmentInvalid = !sourceRecovery
      || (sourceRecovery.modelId === '' && !emptyModelAllowed)
      || sourceRecovery.ctmSessionId !== String(projectedTask.session_id || projectedTask.id || '')
      || sourceRecovery.providerThreadId !== String(options?.expectedProviderThreadId || '')
      || sourceRecovery.modelId !== String(options?.launchModelOverride || '')
      || String(projectedTask.model_id || '') !== sourceRecovery.modelId;
    if (!sourceRecoveryEnvironmentInvalid) {
      for (const key of ['HOME', 'CODEX_HOME', 'TMPDIR']) {
        const value = sourceRecovery.environment[key];
        if (typeof value === 'string' && path.isAbsolute(value)) env[key] = value;
      }
      carryPrivateSourceRecoveryEnvironment(options, env);
    }
  }
  return { task: projectedTask, env, sourceRecoveryEnvironmentInvalid };
}

function exactRecipeOwner(recipe, actual, generation, transitionId) {
  if (!recipe || !actual || Number(recipe.processGeneration) !== Number(generation)
      || Number(actual.processGeneration) !== Number(generation)
      || String(recipe.providerThreadId || '') !== String(actual.providerThreadId || '')
      || (recipe.routeId || null) !== (actual.routeId || null)) return false;
  if (transitionId && actual.transitionId !== transitionId) return false;
  if (!recipe.routeId) return !actual.wireModelId && !actual.profileFingerprint && !actual.factsRevision;
  return String(recipe.wireModelId || '') === String(actual.wireModelId || '')
    && (recipe.profileFingerprint || null) === (actual.profileFingerprint || null)
    && (recipe.factsRevision || null) === (actual.factsRevision || null);
}

module.exports = { classifyBootTransitionOwner, authorizeLiveTargetRestore, projectDeferredRestoreLaunch,
  classifyDeferredTransitionRestore, runPresumedAbort,
  forwardControllerRestoreClaim, capturePrivateSourceEnvironment, attachPrivateSourceRecoveryEnvironment,
  carryPrivateSourceRecoveryEnvironment, getPrivateSourceRecoveryEnvironment,
  attachCapturedEmptySourceEnvironmentRestore, hasCapturedEmptySourceEnvironmentRestore };
