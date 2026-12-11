'use strict';

// The private source-to-placeholder handoff. Module-private WeakMaps carry the identity
// proof -- never an enumerable marker on a session, snapshot or provider DTO:
//   captures   : the EXACT frozen snapshot this module returned       -> { sourceSession, placeholder }
//   transfers  : the EXACT placeholder object it was transferred onto -> the values/references written
//   authorities: the startup attempt                                  -> its issued authority record
// A spread copy, a JSON round-trip or a hand-built equal-field object is in none of them, so no
// serialized/forged snapshot and no equal-field replacement session is ever authority here.
const captures = new WeakMap();
const transfers = new WeakMap();
const authorities = new WeakMap();
const { capturePrivateSourceEnvironment } = require('./lead-model-restore-reconciliation');

const LAUNCH_CONTEXT_FIELDS = Object.freeze([
  'executablePath', 'args', 'workingDirectory', 'providerThreadId', 'processGeneration',
  'homeDir', 'codexHome', 'nativeStorageRootConfiguredPath', 'nativeStorageRootReceipt',
  'tmpDir', 'nativeConfigReceipt',
]);

/*
 * Generations in this file are NEVER coerced. A canonical or physical generation is only accepted
 * RAW -- a non-negative safe integer -- because `Number(x || 0)` used to launder null/''/'3'/{} into
 * a 0 that collides with a REAL canonical 0, and a truthiness fallback could replace that canonical 0
 * with the recipe's or the physical counter's generation. `null` means unknown/absent, never a
 * generation.
 */
function rawGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// The immutable stand-in for an UNKNOWN private environment. It is a frozen empty object, never an
// upgrade to a captured-empty state: `_launchEnvOverridesCaptureState` stays 'unknown'.
const EMPTY_IMMUTABLE_ENV = Object.freeze({});

// Bounded structural-copy budget: a purported immutable DTO that cannot be copied inside these
// bounds is refused rather than guessed.
const MAX_CAPTURED_DATA_DEPTH = 8;
const MAX_CAPTURED_DATA_ENTRIES = 512;
const UNSAFE_CAPTURED_DATA = Symbol('unsafe-captured-data');

function plainDataPrototype(object) {
  const proto = Object.getPrototypeOf(object);
  return proto === Object.prototype || proto === null ? proto : undefined;
}

/*
 * A DETACHED, recursively frozen copy of captured launch DATA. Arrays and plain data records are
 * copied (own `undefined`/null values keep their exact value -- no JSON coercion, no dropped keys);
 * everything else -- a primitive, a function, a class instance, an opaque live resource -- is
 * RETAINED by reference and never cloned, frozen or serialized, which keeps its existing separate
 * private lifetime handling intact. Caller-owned originals are never frozen: only fresh copies are.
 * A structure that cannot be captured faithfully (cycle, bound breach) or that would invoke code or
 * hide state while claiming to be data (accessor, hole, non-enumerable or symbol-keyed own property)
 * returns UNSAFE_CAPTURED_DATA so the caller refuses the capture boundedly instead of guessing.
 */
function copyCapturedData(value, state, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_CAPTURED_DATA_DEPTH || state.ancestors.has(value)) return UNSAFE_CAPTURED_DATA;
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (state.entries + value.length > MAX_CAPTURED_DATA_ENTRIES) return UNSAFE_CAPTURED_DATA;
      // A dense array has exactly its indices plus `length`: anything else (a stray own property, a
      // symbol key) would be silently dropped by the copy, so it is refused instead. The name COUNT
      // alone is NOT proof of density -- the per-index descriptor check below refuses a hole.
      if (Object.getOwnPropertySymbols(value).length
          || Object.getOwnPropertyNames(value).length !== value.length + 1) return UNSAFE_CAPTURED_DATA;
      const copy = new Array(value.length);
      for (let index = 0; index < value.length; index += 1) {
        // Every expected index must be an own ENUMERABLE DATA property. A hole, a non-enumerable index
        // or an accessor index refuses, and the item is read from the descriptor, so a getter is never
        // invoked to decide whether the structure is safe.
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) {
          return UNSAFE_CAPTURED_DATA;
        }
        const item = copyCapturedData(descriptor.value, state, depth + 1);
        if (item === UNSAFE_CAPTURED_DATA) return UNSAFE_CAPTURED_DATA;
        copy[index] = item;
        state.entries += 1;
      }
      return Object.freeze(copy);
    }
    const proto = plainDataPrototype(value);
    if (proto === undefined) return value;
    if (Object.getOwnPropertySymbols(value).length
        || Object.getOwnPropertyNames(value).length !== Object.keys(value).length) return UNSAFE_CAPTURED_DATA;
    const copy = proto === null ? Object.create(null) : {};
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return UNSAFE_CAPTURED_DATA;
      const item = copyCapturedData(descriptor.value, state, depth + 1);
      if (item === UNSAFE_CAPTURED_DATA) return UNSAFE_CAPTURED_DATA;
      // Always an own DATA property on the fresh copy -- never the inherited `__proto__` setter, so a
      // JSON own `__proto__` key is preserved and detached instead of rewriting the copy's prototype.
      Object.defineProperty(copy, key, { value: item, enumerable: true, writable: true, configurable: true });
      state.entries += 1;
      if (state.entries > MAX_CAPTURED_DATA_ENTRIES) return UNSAFE_CAPTURED_DATA;
    }
    return Object.freeze(copy);
  } finally {
    state.ancestors.delete(value);
  }
}

// A fresh bounded copy state per capture: one entry budget and one ancestor path for the snapshot.
function newCaptureCopyState() {
  return { ancestors: new Set(), entries: 0 };
}

// The source's own provider-thread identities, compared RAW (no String()/coercion). A launch plan may
// name the same thread through `_providerResumeId` while the session also carries it as
// `_claudeSessionId`, `agentSessionId` or the recipe thread, so the accepted set is what the source
// itself holds -- a thread matching none of them is not this source's launch.
function sourceThreadIdentities(sourceSession, recipe) {
  const identities = new Set();
  for (const value of [sourceSession._providerResumeId, sourceSession._claudeSessionId,
    sourceSession.agentSessionId, recipe?.providerThreadId]) {
    if (typeof value === 'string' && value) identities.add(value);
  }
  return identities;
}

function captureDeferredRestoreLaunchOwnership(sourceSession) {
  if (!sourceSession || typeof sourceSession !== 'object' || typeof sourceSession.id !== 'string' || !sourceSession.id) return null;
  // The canonical SOURCE generation must be EXPLICIT and RAW on the identity this model owner is
  // bound to. An unknown canonical source has no capture at all: it is never inferred from the
  // recipe, from the physical launch counter, or from a truthiness fallback.
  const processGeneration = rawGeneration(sourceSession._modelProcessGeneration);
  if (processGeneration === null) return null;
  const copyState = newCaptureCopyState();
  // The recipe is COPIED before it is validated (the copier refuses an accessor without invoking it),
  // so the raw-generation agreement check can never execute caller code either.
  const rawRecipe = sourceSession._modelExecutionRecipe;
  const recipe = rawRecipe && typeof rawRecipe === 'object'
    ? copyCapturedData(rawRecipe, copyState) : null;
  if (recipe === UNSAFE_CAPTURED_DATA) return null;
  // A present recipe is the launch that produced this owner, so its own raw generation must be the
  // same number -- a different or malformed generation describes a different launch.
  if (recipe && recipe.processGeneration !== processGeneration) return null;
  // The physical launch counter is an INDEPENDENT floor, copied raw: a valid 0 stays 0, and an
  // unknown counter stays unknown instead of borrowing the canonical generation.
  const launchPlanGeneration = rawGeneration(sourceSession._launchPlanGeneration);
  const sourceContext = sourceSession._modelTransitionLaunchContext;
  let launchContext = null;
  if (sourceContext && typeof sourceContext === 'object') {
    launchContext = {};
    for (const key of LAUNCH_CONTEXT_FIELDS) {
      if (!Object.hasOwn(sourceContext, key)) continue;
      // A whitelisted field is read from its own DATA descriptor only: a field that is an accessor
      // refuses the capture instead of executing inside the copy.
      const descriptor = Object.getOwnPropertyDescriptor(sourceContext, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
      const copied = copyCapturedData(descriptor.value, copyState);
      if (copied === UNSAFE_CAPTURED_DATA) return null;
      launchContext[key] = copied;
    }
    Object.freeze(launchContext);
    // A present launch context must be THIS launch: the raw generation has to match (the old
    // `Number(ctx.processGeneration || 0)` compared a MISSING generation as canonical 0), and any
    // thread it carries has to be one of the source's own raw thread identities. Both are read from
    // the validated COPY, never by touching a possibly-accessor source field.
    if (launchContext.processGeneration !== processGeneration) return null;
    if (Object.hasOwn(launchContext, 'providerThreadId') && launchContext.providerThreadId !== null
        && !sourceThreadIdentities(sourceSession, recipe).has(launchContext.providerThreadId)) return null;
  }
  // A session whose launch environment the host could not capture parks as unavailable, not as a
  // captured environment re-read off a roots-only override set. Every other state keeps today's capture.
  const launchEnvironment = sourceSession._launchEnvOverridesCaptureState === 'unavailable'
    ? Object.freeze({ state: 'unavailable', values: null })
    : capturePrivateSourceEnvironment(
      Object.hasOwn(sourceSession, '_launchEnvOverrides') ? sourceSession._launchEnvOverrides : null);
  const leadRoute = sourceSession.lead_route && typeof sourceSession.lead_route === 'object'
    ? copyCapturedData(sourceSession.lead_route, copyState) : null;
  const leadRouteTokenOwnership = sourceSession._leadRouteTokenOwnership
    && typeof sourceSession._leadRouteTokenOwnership === 'object'
    ? copyCapturedData(sourceSession._leadRouteTokenOwnership, copyState) : null;
  if (leadRoute === UNSAFE_CAPTURED_DATA || leadRouteTokenOwnership === UNSAFE_CAPTURED_DATA) return null;
  const snapshot = Object.freeze({
    sessionId: sourceSession.id,
    processGeneration,
    launchPlanGeneration,
    modelExecutionRecipe: recipe,
    modelTransitionLaunchContext: launchContext,
    launchEnvOverrides: launchEnvironment.state === 'captured' ? launchEnvironment.values : null,
    launchEnvOverridesState: launchEnvironment.state,
    leadRoute,
    leadRouteTokenOwnership,
    providerResumeId: sourceSession._providerResumeId || null,
    claudeSessionId: sourceSession._claudeSessionId || null,
    agentSessionId: sourceSession.agentSessionId || recipe?.providerThreadId || null,
  });
  captures.set(snapshot, { sourceSession, placeholder: null });
  return snapshot;
}

// The recorded transfer, re-read from the placeholder. Reference equality for the object-valued
// fields is the point: replacing one with an equal-field copy is a DIFFERENT handoff.
function placeholderMatchesTransfer(placeholder, record) {
  if (!placeholder || typeof placeholder !== 'object' || placeholder._restoreDeferred !== true) return false;
  return placeholder.id === record.sessionId
    && placeholder._modelProcessGeneration === record.processGeneration
    && placeholder._launchPlanGeneration === record.launchPlanGeneration
    && placeholder._modelExecutionRecipe === record.modelExecutionRecipe
    && placeholder._modelTransitionLaunchContext === record.modelTransitionLaunchContext
    && placeholder._launchEnvOverrides === record.launchEnvOverrides
    && placeholder._launchEnvOverridesCaptureState === record.launchEnvOverridesState
    && placeholder.lead_route === record.leadRoute
    && placeholder._leadRouteTokenOwnership === record.leadRouteTokenOwnership
    && placeholder._providerResumeId === record.providerResumeId
    && placeholder._claudeSessionId === record.claudeSessionId
    && placeholder.agentSessionId === record.agentSessionId;
}

function transferDeferredRestoreLaunchOwnership(snapshot, placeholder) {
  const capture = snapshot && typeof snapshot === 'object' ? captures.get(snapshot) : null;
  if (!capture) return false;
  if (!placeholder || typeof placeholder !== 'object'
      || placeholder.id !== snapshot.sessionId || placeholder._restoreDeferred !== true) return false;
  // A genuine capture always carries a raw canonical source generation (0 is real) and a raw-or-
  // unknown physical counter; anything else did not come from this module.
  if (rawGeneration(snapshot.processGeneration) === null) return false;
  if (snapshot.launchPlanGeneration !== null && rawGeneration(snapshot.launchPlanGeneration) === null) return false;
  const existing = transfers.get(placeholder);
  // An idempotent repeat is EXACTLY the captured snapshot this placeholder is already bound to, on an
  // unchanged placeholder: a second, distinct genuine capture -- even of the same source object and
  // even with equal values -- is not replay and is refused. Its own capture binding is left unbound,
  // so it can only ever bind its own placeholder later; a refused attempt is never a successful one.
  if (existing) {
    return existing.snapshot === snapshot && capture.placeholder === placeholder
      && placeholderMatchesTransfer(placeholder, existing);
  }
  // One capture can only ever be bound to ONE placeholder object: a second, different placeholder
  // (even one with equal fields) can never claim this source's handoff.
  if (capture.placeholder && capture.placeholder !== placeholder) return false;
  placeholder._modelProcessGeneration = snapshot.processGeneration;
  placeholder._launchPlanGeneration = snapshot.launchPlanGeneration;
  placeholder._modelExecutionRecipe = snapshot.modelExecutionRecipe;
  placeholder._modelTransitionLaunchContext = snapshot.modelTransitionLaunchContext;
  // An UNKNOWN environment keeps its state and gets an immutable empty record: it is never mutable
  // data outside the capture and never upgraded to a captured-empty environment.
  placeholder._launchEnvOverrides = snapshot.launchEnvOverrides || EMPTY_IMMUTABLE_ENV;
  placeholder._launchEnvOverridesCaptureState = snapshot.launchEnvOverridesState || 'unknown';
  placeholder.lead_route = snapshot.leadRoute;
  placeholder._leadRouteTokenOwnership = snapshot.leadRouteTokenOwnership;
  placeholder._providerResumeId = snapshot.providerResumeId;
  placeholder._claudeSessionId = snapshot.claudeSessionId;
  placeholder.agentSessionId = snapshot.agentSessionId;
  transfers.set(placeholder, Object.freeze({
    snapshot,
    sourceSession: capture.sourceSession,
    sessionId: placeholder.id,
    processGeneration: placeholder._modelProcessGeneration,
    launchPlanGeneration: placeholder._launchPlanGeneration,
    modelExecutionRecipe: placeholder._modelExecutionRecipe,
    modelTransitionLaunchContext: placeholder._modelTransitionLaunchContext,
    launchEnvOverrides: placeholder._launchEnvOverrides,
    launchEnvOverridesState: placeholder._launchEnvOverridesCaptureState,
    leadRoute: placeholder.lead_route,
    leadRouteTokenOwnership: placeholder._leadRouteTokenOwnership,
    providerResumeId: placeholder._providerResumeId,
    claudeSessionId: placeholder._claudeSessionId,
    agentSessionId: placeholder.agentSessionId,
  }));
  capture.placeholder = placeholder;
  return true;
}

/*
 * The additive private proof of the phase handoff: TRUE only when this exact placeholder was
 * transferred from this exact sourceSession OBJECT by this module AND every transferred
 * identity/field still matches the recorded transfer. It deliberately does NOT re-read the dead
 * source's PTY or other mutable runtime fields -- after a legitimate park only the source object
 * identity plus the immutable capture establish origin -- and the caller stays responsible for the
 * current registry/canonical-tuple checks. It is not a model-approval source of its own.
 */
function matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession } = {}) {
  if (!placeholder || typeof placeholder !== 'object'
      || !sourceSession || typeof sourceSession !== 'object') return false;
  const record = transfers.get(placeholder);
  if (!record) return false;
  if (record.sourceSession !== sourceSession) return false;
  if (!captures.has(record.snapshot)) return false;
  return placeholderMatchesTransfer(placeholder, record);
}

function issueDeferredRestoreAttempt({ attempt, sourceSession, launchPlan, generation, coordinator,
  getSession, transitionSignal, transitionClaim } = {}) {
  if (!attempt || typeof attempt !== 'object' || !sourceSession || typeof sourceSession !== 'object'
      || !launchPlan || typeof launchPlan !== 'object' || !Number.isSafeInteger(generation) || generation < 1
      || !coordinator || typeof coordinator.getState !== 'function' || typeof getSession !== 'function') return false;
  const sessionId = String(sourceSession.id || '');
  const coordinatorState = coordinator.getState(sessionId);
  // The canonical SOURCE generation is RAW: 0 is a real generation, an absent/malformed one is not,
  // and the recipe may never stand in for it. The newly reserved TARGET generation stays positive AND
  // strictly newer than the source it replaces.
  const sourceGeneration = rawGeneration(sourceSession._modelProcessGeneration);
  if (sourceGeneration === null || generation <= sourceGeneration) return false;
  const sourceRecipe = sourceSession._modelExecutionRecipe;
  if (sourceRecipe && typeof sourceRecipe === 'object' && sourceRecipe.processGeneration !== sourceGeneration) return false;
  if (!sessionId || launchPlan.sessionId && launchPlan.sessionId !== sessionId
      || launchPlan.generation !== generation
      || sourceSession._launchPlanGeneration !== generation
      || sourceSession._restoreDeferred !== true
      || typeof sourceSession._activationStartPromise?.then !== 'function'
      || typeof sourceSession._activationAdmissionPromise?.then !== 'function'
      || coordinatorState?.sessionId !== sessionId || coordinatorState?.generation !== generation
      || coordinatorState?.status !== 'spawning' || getSession(sessionId) !== sourceSession) return false;
  const capturedConfigReceipt = sourceSession._modelTransitionLaunchContext?.nativeConfigReceipt || null;
  if (!transitionClaim || typeof transitionClaim.transitionId !== 'string'
      || !Number.isSafeInteger(transitionClaim.revision)
      || transitionClaim.targetGeneration !== generation
      || transitionClaim.sourceGeneration !== sourceGeneration) return false;
  const record = Object.freeze({ attempt, sourceSession, launchPlan, generation, sourceGeneration, sessionId,
    coordinator, coordinatorState, getSession, transitionSignal,
    transitionClaim,
    activationStartPromise: sourceSession._activationStartPromise,
    activationAdmissionPromise: sourceSession._activationAdmissionPromise,
    capturedConfigReceipt: capturedConfigReceipt && Object.freeze({ ...capturedConfigReceipt }) });
  authorities.set(attempt, record);
  return true;
}

function validateDeferredRestoreAttempt(attempt, { sessionId, launchPlan, generation, signal, currentSession,
  transitionClaim } = {}) {
  const record = attempt && typeof attempt === 'object' ? authorities.get(attempt) : null;
  if (!record) return null;
  const registeredOwner = record.getSession(record.sessionId);
  if (record.attempt !== attempt || record.sessionId !== String(sessionId || '')
      || record.launchPlan !== launchPlan || record.generation !== generation
      || record.transitionClaim !== transitionClaim
      || signal && record.transitionSignal !== signal || signal?.aborted || record.transitionSignal?.aborted
      || currentSession !== null || (registeredOwner !== null && registeredOwner !== undefined)
      || record.sourceSession._restoreDeferred !== true
      || record.sourceSession._launchPlanGeneration !== record.generation
      || record.sourceSession._activationStartPromise !== record.activationStartPromise
      || record.sourceSession._activationAdmissionPromise !== record.activationAdmissionPromise) return null;
  const state = record.coordinator.getState(record.sessionId);
  if (state !== record.coordinatorState || state?.status !== 'spawning'
      || state?.generation !== record.generation) return null;
  return { sourceGeneration: record.sourceGeneration,
    nativeConfigReceipt: record.capturedConfigReceipt && { ...record.capturedConfigReceipt } };
}

function retireDeferredRestoreAttempt(attempt) {
  if (!attempt || typeof attempt !== 'object') return false;
  return authorities.delete(attempt);
}

module.exports = { captureDeferredRestoreLaunchOwnership, transferDeferredRestoreLaunchOwnership,
  matchesDeferredRestoreLaunchOwnership,
  issueDeferredRestoreAttempt, validateDeferredRestoreAttempt, retireDeferredRestoreAttempt };
