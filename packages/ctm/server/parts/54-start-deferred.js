const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const recordRuntime = require('./14-record-runtime');
const markServer = require('./19-mark-server');
const broadcastAnalysis = require('./25-broadcast-analysis');
const recordLifecycle = require('./26-record-lifecycle');
const resumeLifecycle = require('./32-resume-lifecycle');
const fireResume = require('./33-fire-resume');
const setDeferred = require('./55-set-deferred');



// Thin wrappers -- see lib/restore-wire-contract.js for the contract.
function _restoreFailureWirePayload(sessionId, opts) {
  return S.restoreFailureWirePayload(sessionId, opts, {
    getSessionResumeBlocked: fireResume.getSessionResumeBlocked,
    restoreBackoff: S._restoreBackoff,
    maxAutoAttempts: S._RESTORE_BACKOFF_MAX_AUTO,
  });
}

function _announceDeferredRestoreRetry(session, opts) {
  return S.announceDeferredRestoreRetry(session, opts, { wsSend: wsOutbound._wsSend });
}

// A lead-model switch OWNS the placeholder it parked from the moment it claims the request
// (`relaunching`, claimed synchronously just before the park) until its own restore starts: no OTHER
// wake may start it. A wake that started here would run on the OLD model and the switch's own restore
// would then dedupe onto that in-flight `_activationStartPromise` and fail `relaunch_failed`. The
// switch's OWN restore is exempt: it carries `source:'lead-model'` plus the non-enumerable
// `leadModelTransition` claim. The switch's own SOURCE RECOVERY is exempt through the service
// predicate itself (`ownsParkedSession` is false while a recovery is running or waiting for idle).
function _leadModelSwitchBlocksWake(session, opts) {
  if (opts && opts.source === 'lead-model' && opts.leadModelTransition) return false;
  let service = null;
  try { service = S.leadModelSwitch; } catch { service = null; } // HANDLE: a partial server state has no switch
  if (!service || typeof service.ownsParkedSession !== 'function') return false;
  try { return service.ownsParkedSession(session?.id) === true; }
  catch { return false; } // HANDLE: a switch predicate that throws must never wedge a wake
}

function _startDeferredRestoreSession(session, opts = {}) {
  if (S._ownerRecovery.admissionResult(session?.id, session?._restoreTask)) return false; if (!session?._restoreDeferred) return true;
  if (!S.sessionPolicy(session).relaunchFromRestore) { wsOutbound.recordSessionDiagnostic(session.id, 'worker-relaunch-refused', { source: String(opts.source || '') }); return false; }
  if (_leadModelSwitchBlocksWake(session, opts)) {
    try { wsOutbound.recordSessionDiagnostic(session.id, 'deferred-restore-skip', { reason: 'lead_model_relaunching', source: String(opts.source || '') }); }
    catch { /* expected: session diagnostics ring is not constructed in sliced unit harnesses */ }
    return false;
  }
  const prewarm = opts.prewarm === true && S.normalizeActivationSource(opts.source) === 'prewarm';
  if (session._activationStartPromise) {
    resumeLifecycle._promotePendingResumeStormAdmission(session, opts.source || 'attach');
    if (!prewarm) broadcastAnalysis._claimLifecyclePrewarm(session, opts.source || 'attach');
    return session._activationStartPromise;
  }
  const pending = _startDeferredRestoreSessionAttempt(session, opts);
  session._activationStartPromise = pending;
  void pending.finally(() => {
    if (session._activationStartPromise === pending) session._activationStartPromise = null;
  }).catch(() => {});
  return pending;
}

async function _startDeferredRestoreSessionAttempt(session, opts = {}) {
  if (S._ownerRecovery.admissionResult(session?.id, session?._restoreTask)) return false; if (!session?._restoreDeferred) return true;
  const prewarm = opts.prewarm === true && S.normalizeActivationSource(opts.source) === 'prewarm';
  const id = String(session.id || session._restoreTask?.session_id || '');
  if (!id) return false;
  // The backoff ledger is keyed on `task.session_id` by every READER
  // (_awaitRestoreBackoffOutsideGate's shouldAttempt/peek, the retry-announce peek,
  // recordSuccess) but the WRITE below used `id`, whose fallback order is the other way round.
  // They agree on every real session today, but a disagreement would silently make `attempt`
  // read 0 forever -- one identifier, derived the same way the readers derive theirs.
  const _restoreBackoffKey = String(session._restoreTask?.session_id || session.id || '');
  const source = S.normalizeActivationSource(opts.source);
  session._resumeStormPromotedSource = '';
  session._resumeStormPromotionRequestedSource = '';
  const clientKind = S.normalizeClientKind(opts.clientKind);
  // Any activation that isn't the background auto-resume drain (or its
  // speculative prewarm sibling) is "interactive" for the drain-pause gate — see
  // lib/resume-drain-gate.js. Bumped once this call owns its own attempt (not a dedup
  // onto another in-flight _activationAdmissionPromise); released at every synchronous
  // bail-out below via _endInteractiveActivationIfNeeded(), and — for the path that
  // reaches a real resume attempt — from `pending`'s own .finally() further down.
  const _isInteractiveActivation = !prewarm && source !== 'auto-resume';
  if (_isInteractiveActivation) S.noteInteractiveActivationStart();
  let _interactiveActivationEnded = false;
  const _endInteractiveActivationIfNeeded = () => {
    if (_isInteractiveActivation && !_interactiveActivationEnded) {
      _interactiveActivationEnded = true;
      S.noteInteractiveActivationEnd();
    }
  };
  // Coarse priority-lane tag for this activation, independent from (but in
  // practice always agreeing with, on every real call site today) the
  // `_isInteractiveActivation` flag above — see lib/activation-origin.js. Threads into the
  // wake-slot reservation queue (a), the activation-gate queue (b), and read-pool class
  // selection for this activation's launch-metadata read (c).
  const _wakeOrigin = S.activationOriginForSource(prewarm ? 'prewarm' : source);
  if (!(await S._awaitRestoreBackoffOutsideGate(session, { ...opts, source }))) { _endInteractiveActivationIfNeeded(); return false; }
  // The epoch of THIS activation attempt. Computed here (before the capacity and
  // activation gates) so every revert path below can stamp `_wakeFailure.epoch` with the attempt
  // that failed, even the two that never reach the `waking` write at `_lifecycleState='waking'`.
  const wakeStartedAt = Date.now();
  let wakeSlotReserved = false;
  if (!prewarm) {
    const sharedCapacityAdmission = session._wakeCapacityAdmissionPromise;
    const capacityAdmission = sharedCapacityAdmission || recordLifecycle._reserveLifecycleWakeSlot(id, { origin: _wakeOrigin });
    if (!sharedCapacityAdmission) session._wakeCapacityAdmissionPromise = capacityAdmission;
    let capacity;
    try {
      capacity = await capacityAdmission;
    } finally {
      if (!sharedCapacityAdmission && session._wakeCapacityAdmissionPromise === capacityAdmission) {
        session._wakeCapacityAdmissionPromise = null;
      }
    }
    if (sharedCapacityAdmission) {
      // A shared admission that came back refused is a skip of THIS activation.
      if (!capacity.ok) {
        recordLifecycle._noteWakeSkip(session, 'CapacityRejected', {}, id);
        // A governance refusal is a real revert -- state the verdict and log it.
        recordLifecycle._noteWakeRevert(session, 'capacity', wakeStartedAt, id);
        _endInteractiveActivationIfNeeded();
        return false;
      }
      if (session._activationAdmissionPromise) { _endInteractiveActivationIfNeeded(); return session._activationAdmissionPromise; }
    }
    if (!capacity.ok) {
      session._lifecycleState = session._parkedAt ? 'parked' : 'deferred';
      recordLifecycle._noteWakeSkip(session, 'WakeBlocked', {}, id);
      recordLifecycle._noteWakeRevert(session, 'capacity', wakeStartedAt, id);
      console.log(`[lifecycle] wake-blocked id=${id.slice(0, 8)} reason=${capacity.code || 'live-session-cap'}`);
      _endInteractiveActivationIfNeeded();
      return false;
    }
    wakeSlotReserved = S._lifecycleWakeReservations.has(id);
  }
  if (prewarm) {
    const speculativeCount = [...S.sessions.values()].filter(candidate => candidate !== session
      && candidate?._prewarmRequested && !candidate?._prewarmClaimed).length;
    if (speculativeCount >= Math.max(1, Number(S._lifecycleConfig.prewarmTopK || 1))) {
      S._lifecycleDiagnostics.recordPrewarm({ id, outcome: 'skipped', reason: 'top-k-cap' });
      return false;
    }
    session._prewarmRequested = true;
    session._prewarmClaimed = false;
    session._prewarmClaimedSource = '';
  }
  const deferredAt = Number(session._parkedAt || session._restoreDeferredAt || session.createdAt || Date.now());
  session._lifecycleState = 'waking';
  markServer._scheduleStandupMaterializedRefresh(`lifecycle:waking:${id.slice(0, 8)}`, 0, { markDirty: true });
  // A NEW wake clears any verdict left by an earlier one and records the epoch the
  // phone will compare its own last-seen wake epoch against.
  session._wakeFailure = null;
  session._wakeEpoch = wakeStartedAt;
  session._wakeStartedAt = wakeStartedAt;
  session._wakeFirstOutputAt = 0;
  session._wakePromptReadyAt = 0;
  session._wakeBusyAt = 0;
  session._wakeOutcome = '';
  session._wakePhases = { activationRequestedAt: wakeStartedAt };
  if (session._wakeAttributionTimer) clearTimeout(session._wakeAttributionTimer);
  session._wakeAttributionTimer = setTimeout(() => {
    const current = S.sessions.get(id);
    if (current) recordLifecycle._finalizeLifecycleWakeOutcome(current, Date.now());
  }, S._lifecycleConfig.wakeAttributionMaxMs);
  session._wakeAttributionTimer.unref?.();
  session._agentWebLifecycleEpoch = wakeStartedAt;
  recordRuntime._recordRuntimeSessionLifecycle(session, 'restoring', {
    epoch: wakeStartedAt,
    timestamp: wakeStartedAt,
    reason: 'activation_restore',
  });
  const notifyWaking = (queued, position = 0) => {
    resumeLifecycle._notifyResumeStormQueueState(session, queued, position, source);
  };
  const start = () => {
    if (S._RESTORE_BACKOFF_ENABLED) S._restoreBackoff.recordAttempt(_restoreBackoffKey, Date.now());
    const restoreOpts = require('../../lib/lead-model-restore-reconciliation').forwardControllerRestoreClaim({
      ...opts,
      source,
      clientKind,
    }, opts);
    return setDeferred._startDeferredRestoreSessionNow(session, restoreOpts);
  };
  const admitted = prewarm
    ? S._lifecycleActivationGate.tryRunPrewarm(id, start)
    : S._lifecycleActivationGate.run(id, start, {
      onQueued: (position) => notifyWaking(true, position),
      onStarted: () => {
        session._wakePhases = { ...(session._wakePhases || {}), gateAdmittedAt: Date.now() };
        notifyWaking(false, 0);
      },
      isCurrent: () => S.sessions.get(id) === session && session._restoreDeferred,
      // A user-click activation jumps the activation-gate queue ahead of any
      // already-queued background activation (lib/session-lifecycle.js ActivationGate).
      origin: _wakeOrigin,
    });
  if (!admitted) {
    if (wakeSlotReserved) recordLifecycle._releaseLifecycleWakeSlot(id);
    session._lifecycleState = session._parkedAt ? 'parked' : 'deferred';
    markServer._scheduleStandupMaterializedRefresh(`lifecycle:deferred:${id.slice(0, 8)}`, 0, { markDirty: true });
    broadcastAnalysis._clearLifecyclePrewarm(session);
    // recordPrewarm fires ONLY for a real prewarm; the non-prewarm case is a
    // genuine restore skip, counted GateBusy instead of polluting prewarmByOutcome.
    if (prewarm) S._lifecycleDiagnostics.recordPrewarm({ id, outcome: 'skipped', reason: 'gate-busy' });
    else recordLifecycle._noteWakeSkip(session, 'GateBusy', {}, id);
    // The activation gate refused THIS attempt -- state the verdict and log it. A
    // speculative prewarm is not a wake anyone asked for, so it never stamps a verdict (the phone
    // would otherwise print "Couldn't wake it" for a wake the owner never requested); its skip
    // already logs `prewarm-skip` above.
    if (!prewarm) recordLifecycle._noteWakeRevert(session, 'gate_busy', wakeStartedAt, id);
    console.log(`[lifecycle] prewarm-skip id=${id.slice(0, 8)} reason=gate-busy`);
    _endInteractiveActivationIfNeeded();
    return false;
  }
  if (prewarm) {
    session._wakePhases = { ...(session._wakePhases || {}), gateAdmittedAt: Date.now() };
    notifyWaking(false, 0);
  }
  const pending = admitted.then((started) => {
    const restored = S.sessions.get(id);
    const claimedSource = prewarm ? String(session._prewarmClaimedSource || '') : '';
    const promotedSource = String(session._resumeStormPromotedSource || '');
    session._resumeStormPromotedSource = '';
    const effectiveSource = claimedSource
      ? S.normalizeActivationSource(claimedSource)
      : (promotedSource ? S.normalizeActivationSource(promotedSource) : source);
    const remainsSpeculative = prewarm && !claimedSource;
    if (started && restored && !restored._restoreDeferred) {
      restored._lifecycleState = 'live';
      restored._lastActivatedAt = Date.now();
      restored._lastActivation = { at: restored._lastActivatedAt, source: effectiveSource, clientKind };
      restored._wakeStartedAt = wakeStartedAt;
      // Carry the epoch onto the object the phone reads and clear any earlier verdict --
      // a session that reached `live` is not failed. (`restored` may differ from `session`.)
      restored._wakeEpoch = wakeStartedAt;
      restored._wakeFailure = null;
      restored._agentWebLifecycleEpoch = wakeStartedAt;
      if (remainsSpeculative) {
        restored._prewarmRequested = true;
        broadcastAnalysis._scheduleLifecyclePrewarmExpiry(restored);
        S._lifecycleDiagnostics.recordPrewarm({ id, outcome: 'admitted', reason: String(opts.intent || '') });
      } else {
        // Only stamp meaningful activity when a real user drove this
        // activation. Background materialization (auto-resume waves, attach/snapshot
        // reconnects, prewarm claims) must not reset idleMin for a session nobody touched.
        if (!S.SIDEBAR_ACTIVITY_TRUTH_ENABLED || broadcastAnalysis._isUserInitiatedActivation(effectiveSource, clientKind)) {
          broadcastAnalysis._markMeaningfulActivity(restored, 'activation', restored._lastActivatedAt);
        }
        if (prewarm) broadcastAnalysis._clearLifecyclePrewarm(restored, 'claimed', effectiveSource);
      }
      // If the last auto-resume pass skipped this session for budget/
      // pressure/limit, the reason rides along here rather than vanishing silently.
      const warmDrainSkipReason = String(restored._resumeDrainSkipReason || '') || 'none';
      // Name the launch
      // KIND of THIS restore on the activate line. A claude session whose replayed argv is
      // `--session-id <uuid>` (never healed to `--resume`) is respawned as a FRESH launch and emits
      // NO `[resume]` line -- a fact the log never stated, so that absence was indistinguishable
      // from a lost/stalled resume. Same predicate the arming site uses, over the args THIS restored
      // session actually launched with. Observation only.
      const launchKind = fireResume._restoreLaunchKind(
        restored.agentType || S.detectAgentType(restored.cmd),
        restored.args,
      );
      S._lifecycleDiagnostics.recordActivation({
        id,
        source: effectiveSource,
        clientKind,
        deferredForMs: Math.max(0, wakeStartedAt - deferredAt),
        skipReason: warmDrainSkipReason,
      });
      console.log(`[lifecycle] activate id=${id.slice(0, 8)} reason=${effectiveSource} client=${clientKind} deferredForMin=${Math.floor(Math.max(0, wakeStartedAt - deferredAt) / 60_000)} skipReason=${warmDrainSkipReason} launch=${launchKind}`);
    } else if (restored?._restoreDeferred) {
      restored._lifecycleState = restored._parkedAt ? 'parked' : 'deferred';
      // Admitted, but the restore never took the placeholder out of `_restoreDeferred`
      // -- a real revert. This path used to be silent. Only a wake someone ASKED for stamps a verdict:
      // a speculative prewarm must not, or the phone would say "Couldn't wake it" for a wake the owner
      // never requested. (The `prewarm && claimedSource` branch below retries right away as a
      // non-prewarm wake, and THAT attempt stamps its own verdict -- so skipping the prewarm stamp
      // here never leaves the phone without one when a real wake was in fact demanded.)
      if (!prewarm) recordLifecycle._noteWakeRevert(restored, 'not_started', wakeStartedAt, id);
      if (prewarm && claimedSource) {
        setImmediate(() => {
          const latest = S.sessions.get(id);
          if (latest?._restoreDeferred) {
            broadcastAnalysis._clearLifecyclePrewarm(latest);
            _startDeferredRestoreSession(latest, { ...opts, prewarm: false, source: effectiveSource })
            .catch(() => {});
          }
        });
      } else if (prewarm) {
        broadcastAnalysis._clearLifecyclePrewarm(restored);
        S._lifecycleDiagnostics.recordPrewarm({ id, outcome: 'failed', reason: 'restore-not-started' });
      }
    }
    return started;
  }).catch((error) => {
    session._lifecycleState = session._parkedAt ? 'parked' : 'deferred';
    // The restore threw -- a real revert. This path used to be silent. Only a wake
    // someone ASKED for stamps a verdict; a speculative prewarm never does (its failure is already
    // reported through recordPrewarm below).
    if (!prewarm) recordLifecycle._noteWakeRevert(session, 'restore_error', wakeStartedAt, id);
    if (prewarm) {
      broadcastAnalysis._clearLifecyclePrewarm(session);
      S._lifecycleDiagnostics.recordPrewarm({
        id,
        outcome: 'failed',
        reason: String(error?.code || error?.message || 'restore-error').slice(0, 48),
      });
    }
    throw error;
  }).finally(() => {
    if (wakeSlotReserved) recordLifecycle._releaseLifecycleWakeSlot(id);
    if (session._activationAdmissionPromise === pending) session._activationAdmissionPromise = null;
    markServer._scheduleStandupMaterializedRefresh(`lifecycle:settled:${id.slice(0, 8)}`, 0, { markDirty: true });
    _endInteractiveActivationIfNeeded();
  });
  session._activationAdmissionPromise = pending;
  return pending;
}
exports._restoreFailureWirePayload = _restoreFailureWirePayload;
exports._announceDeferredRestoreRetry = _announceDeferredRestoreRetry;
exports._startDeferredRestoreSession = _startDeferredRestoreSession;
exports._startDeferredRestoreSessionAttempt = _startDeferredRestoreSessionAttempt;
