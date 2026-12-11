'use strict';
const S = require('../state');
const previsionIdentity = require('../parts/01-revision-identity');
const crypto = require('node:crypto');
const MUTATION_FENCE_MAX_CONFLICTS = 50;
const REDRIVE_MAX_ATTEMPTS = 5;



S.GoalController = class GoalController {
  constructor({
    store,
    attemptExecutor,
    evidenceRecorder = { normalize: S.normalizeAttemptEvidence },
    workspaceRevision = {
      capture: S.captureWorkspaceRevision,
      recheck: S.captureWorkspaceRevision,
    },
    verificationPlanner = { plan: (input) => S.planVerification(input) },
    verificationRunner = {
      run: (plan, workspaceRevision) => S.runVerificationPlan({ plan, workspaceRevision }),
    },
    completionEvaluator = { evaluate: S.evaluateGoalCompletion },
    finalizationFactsCollector = { collect: async (input) => S.collectGoalFinalizationFacts(input) },
    instanceId = `goal-controller-${crypto.randomUUID()}`,
    leaseTtlMs = 60_000,
    now = Date.now,
    idFactory = (scope, attemptNo = 0) => `${scope}-${attemptNo}-${crypto.randomUUID()}`,
    onCheckpoint = null,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    activeDrives = S.SHARED_ACTIVE_GOAL_DRIVES,
    autoContinueEnabled = process.env.MEMDA_GOAL_AUTO_CONTINUE !== '0',
    autoRedriveEnabled = process.env.MEMDA_GOAL_AUTO_REDRIVE !== '0',
    redriveRandom = Math.random,
    onTelemetry = null,
    lifecycleTelemetry = null,
    continuationResolverRegistry = null,
    interactionActionResolver = null,
    readRemoteArtifact = null,
  } = {}) {
    for (const name of S.REQUIRED_STORE_METHODS) previsionIdentity.requiredFunction(store, name, 'goal store adapter');
    previsionIdentity.requiredFunction(attemptExecutor, 'run', 'attemptExecutor');
    previsionIdentity.requiredFunction(evidenceRecorder, 'normalize', 'evidenceRecorder');
    previsionIdentity.requiredFunction(workspaceRevision, 'capture', 'workspaceRevision');
    previsionIdentity.requiredFunction(workspaceRevision, 'recheck', 'workspaceRevision');
    previsionIdentity.requiredFunction(verificationPlanner, 'plan', 'verificationPlanner');
    previsionIdentity.requiredFunction(verificationRunner, 'run', 'verificationRunner');
    previsionIdentity.requiredFunction(completionEvaluator, 'evaluate', 'completionEvaluator');
    previsionIdentity.requiredFunction(finalizationFactsCollector, 'collect', 'finalizationFactsCollector');
    if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs < 1) throw new TypeError('leaseTtlMs must be positive');
    this.store = store;
    this.attemptExecutor = attemptExecutor;
    this.evidenceRecorder = evidenceRecorder;
    this.workspaceRevision = workspaceRevision;
    this.verificationPlanner = verificationPlanner;
    this.verificationRunner = verificationRunner;
    this.completionEvaluator = completionEvaluator;
    this.finalizationFactsCollector = finalizationFactsCollector;
    this.instanceId = String(instanceId);
    this.acquisitionId = crypto.randomUUID();
    this.leaseTtlMs = leaseTtlMs;
    this.now = now;
    this.idFactory = idFactory;
    this.onCheckpoint = onCheckpoint;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.activeDrives = activeDrives;
    this.autoContinueEnabled = autoContinueEnabled === true;
    this.autoRedriveEnabled = autoRedriveEnabled === true;
    if (typeof redriveRandom !== 'function') throw new TypeError('redriveRandom must be a function');
    this.redriveRandom = redriveRandom;
    this.onTelemetry = typeof onTelemetry === 'function' ? onTelemetry : null;
    this.lifecycleTelemetry = lifecycleTelemetry?.emit ? lifecycleTelemetry : null;
    this.continuationResolverRegistry = continuationResolverRegistry;
    this.interactionActionResolver = interactionActionResolver;
    this.readRemoteArtifact = typeof readRemoteArtifact === 'function' ? readRemoteArtifact : null;
  }

  async resolveClaimedInteractionContinuation(goalId, attemptNo, goal, interaction) {
    const binding = interaction?.resolution?.continuation;
    if (!binding) return interaction;
    if (binding.completed) {
      const content = interaction.resolution?.fallbackPayload?.content;
      if (typeof content === 'string' && content) interaction.resolution = { ...interaction.resolution,
        text: content, fallbackPayload: undefined };
      return interaction;
    }
    const registry = this.continuationResolverRegistry;
    if (typeof registry?.resolve !== 'function') {
      const error = new S.GoalControllerAdapterError(
        `registered continuation resolver ${binding.retryOperationRef} is unavailable`,
      );
      error.code = 'GOAL_CONTINUATION_RESOLVER_UNAVAILABLE';
      throw error;
    }
    const idempotencyKey = `interaction-continuation:${interaction.interactionId}`;
    const execution = await registry.resolve({
      ...binding,
      interactionId: interaction.interactionId, goalId, attemptNo,
      resolution: interaction.resolution,
      idempotencyKey,
    });
    await this.checkpoint('after_interaction_continuation_receipted', {
      goalId, attemptNo, interactionId: interaction.interactionId,
    });
    const result = execution?.result;
    const receipt = execution?.receipt;
    const protectedFallbackPayload = execution?.protectedFallbackPayload;
    if (!result || typeof result.text !== 'string' || !result.text.trim()) {
      const error = new S.GoalControllerAdapterError('registered continuation resolver returned no durable result');
      error.code = 'GOAL_CONTINUATION_RESULT_INVALID';
      throw error;
    }
    previsionIdentity.requiredFunction(this.store, 'completeExternalInteractionContinuation', 'goal store adapter');
    const completed = await this.store.completeExternalInteractionContinuation(goalId, {
      interactionId: interaction.interactionId, attemptNo,
      leaseOwner: this.instanceId, leaseToken: goal.leaseToken,
      result: { text: result.text, source: result.source || 'registered_continuation' },
      receipt,
    });
    await this.checkpoint('after_interaction_continuation_resolved', {
      goalId, attemptNo, interactionId: interaction.interactionId,
    });
    if (typeof protectedFallbackPayload?.content === 'string' && protectedFallbackPayload.content) {
      completed.resolution = { ...completed.resolution, text: protectedFallbackPayload.content,
        source: protectedFallbackPayload.source || completed.resolution.source,
        fallbackPayload: undefined };
    }
    return completed;
  }

  emitTelemetry(event) {
    if (!this.onTelemetry && !this.lifecycleTelemetry) return;
    try {
      if (this.lifecycleTelemetry) this.lifecycleTelemetry.emit(event);
      else this.onTelemetry(Object.freeze({ ...event }));
    } catch {
      return undefined;
    }
  }

  incrementMetric(name, value, labels) {
    try { this.lifecycleTelemetry?.increment?.(name, value, labels); }
    catch { return undefined; }
    return undefined;
  }

  getSnapshot(goalId) {
    return this.store.getSnapshot(goalId, { includeProtectedContinuation: true });
  }

  _releaseActiveDrive(goalId, guard) {
    if (guard && this.activeDrives.get(goalId) === guard) {
      this.activeDrives.delete(goalId);
      return true;
    }
    return false;
  }

  async resolveWait(goalId, { kind, requestId, text, source, idempotencyKey = null } = {}) {
    previsionIdentity.requiredFunction(this.store, 'resolveWait', 'goal store adapter');
    const cleanKind = String(kind || '').trim().toLowerCase();
    const cleanRequestId = String(requestId || '').trim();
    const cleanText = String(text || '').trim();
    const cleanSource = String(source || '').trim();
    if (!['input', 'approval'].includes(cleanKind)) throw new TypeError('wait kind must be input or approval');
    if (!cleanRequestId) throw new TypeError('requestId is required');
    if (!cleanText) throw new TypeError('wait resolution text is required');
    for (;;) {
      const snapshot = await this.getSnapshot(goalId);
      if (!snapshot) throw new S.GoalControllerAdapterError(`goal ${goalId} was not found`);
      try {
        return await this.store.resolveWait(goalId, {
          expectedVersion: snapshot.goal.version,
          kind: cleanKind, requestId: cleanRequestId, text: cleanText, source: cleanSource,
          idempotencyKey: idempotencyKey || this.key(goalId, snapshot.goal.attemptCount, `resolve_${cleanKind}`, cleanRequestId),
        });
      } catch (error) {
        if (previsionIdentity.isVersionConflict(error)) continue;
        if (error?.code === 'GOAL_WAIT_CONFLICT' && !(error instanceof S.GoalControllerWaitConflictError)) {
          throw new S.GoalControllerWaitConflictError(goalId, error.message, error.details);
        }
        throw error;
      }
    }
  }

  async resolveExternalInteraction(interactionId, {
    ctmSessionId, action, text = '', source, metadata = {}, idempotencyKey = null,
  } = {}) {
    previsionIdentity.requiredFunction(this.store, 'getExternalInteraction', 'goal store adapter');
    const interaction = await this.store.getExternalInteraction(interactionId, { ctmSessionId });
    const actionKey = idempotencyKey
      || this.key(interaction.goalId, interaction.attemptNo, 'resolve_interaction', interactionId);
    const emitResolved = (result) => {
      if (this.onTelemetry && ['resolved', 'cancelled', 'expired'].includes(result?.status)) {
        const now = typeof this.now === 'function' ? this.now() : Date.now();
        this.emitTelemetry({ type: 'interaction.resolved', interactionId: interaction.interactionId,
          resolutionMode: String(result?.resolution?.source || source || action || 'unknown').slice(0, 80),
          semanticDigest: crypto.createHash('sha256').update(JSON.stringify({
            interactionId: interaction.interactionId, action, status: result.status, version: result.version,
          })).digest('hex'),
          latencyMs: Math.max(0, now - Number(interaction.createdAtMs || now)) });
      }
      return result;
    };
    if (typeof this.store.resolveExternalInteractionAction === 'function') {
      return emitResolved(await this.store.resolveExternalInteractionAction(interactionId, {
        action, text, source, metadata, idempotencyKey: actionKey,
      }));
    }
    previsionIdentity.requiredFunction(this.store, 'resolveExternalInteraction', 'goal store adapter');
    let routed = null;
    if (interaction.kind === 'external_auth' && this.interactionActionResolver?.resolve) {
      routed = await this.interactionActionResolver.resolve({ interaction, action, text, metadata });
      if (routed.terminal !== true) return { ...interaction, browser: routed.browser || interaction.browser,
        pendingReason: routed.reason || 'authentication_pending' };
      if (routed.cancel === true) {
        previsionIdentity.requiredFunction(this.store, 'cancelExternalInteraction', 'goal store adapter');
        return emitResolved(await this.store.cancelExternalInteraction(interactionId, { ctmSessionId,
          expectedVersion: interaction.version, reason: 'user_cancelled',
          idempotencyKey: idempotencyKey || this.key(interaction.goalId, interaction.attemptNo, 'cancel_interaction', interactionId) }));
      }
    }
    return emitResolved(await this.store.resolveExternalInteraction(interactionId, {
      ctmSessionId,
      expectedVersion: interaction.version,
      action: routed?.action || action,
      text: routed?.text ?? text,
      source: routed?.source || source,
      metadata: routed?.metadata || metadata,
      idempotencyKey: actionKey,
    }));
  }

  async resume(goalId, { activationTurnId, expectedVersion = null, idempotencyKey = null } = {}) {
    const snapshot = await this.store.getSnapshot(goalId);
    if (!snapshot) throw new S.GoalControllerAdapterError(`goal ${goalId} was not found`);
    return this.store.resumeGoal(goalId, {
      expectedVersion: expectedVersion == null ? snapshot.goal.version : Number(expectedVersion),
      activationTurnId,
      idempotencyKey: idempotencyKey || this.key(goalId, snapshot.goal.attemptCount, 'resume'),
    });
  }

  async cancel(goalId, { reason = 'user_cancelled', idempotencyKey = null } = {}) {
    for (;;) {
      const snapshot = await this.store.getSnapshot(goalId);
      if (!snapshot) throw new S.GoalControllerAdapterError(`goal ${goalId} was not found`);
      if (snapshot.goal.status === S.GoalStatus.CANCELLED) return snapshot.goal;
      try {
        const goal = await this.store.cancelGoal(goalId, {
          expectedVersion: snapshot.goal.version,
          reason,
          idempotencyKey: idempotencyKey || this.key(goalId, snapshot.goal.attemptCount, 'cancel'),
        });
        this.activeDrives.get(goalId)?.abort(reason);
        return goal;
      } catch (error) {
        if (previsionIdentity.isVersionConflict(error)) continue;
        throw error;
      }
    }
  }

  async pause(goalId, { reason = 'user_stop', idempotencyKey = null } = {}) {
    previsionIdentity.requiredFunction(this.store, 'transitionGoal', 'goal store adapter');
    for (;;) {
      const snapshot = await this.store.getSnapshot(goalId);
      if (!snapshot) throw new S.GoalControllerAdapterError(`goal ${goalId} was not found`);
      if (snapshot.goal.status === S.GoalStatus.PAUSED) return snapshot.goal;
      try {
        const goal = await this.store.transitionGoal(goalId, {
          expectedVersion: snapshot.goal.version,
          leaseOwner: snapshot.goal.leaseOwner || undefined,
          leaseToken: snapshot.goal.leaseToken || undefined,
          status: S.GoalStatus.PAUSED,
          phase: 'idle', statusReason: reason, eventType: 'goal.paused', releaseLease: true,
          idempotencyKey: idempotencyKey || this.key(goalId, snapshot.goal.attemptCount, 'pause'),
        });
        this.activeDrives.get(goalId)?.abort(reason);
        return goal;
      } catch (error) {
        if (previsionIdentity.isVersionConflict(error)) continue;
        throw error;
      }
    }
  }

  async checkpoint(name, context = {}) {
    if (!S.DURABLE_CHECKPOINTS.includes(name)) throw new TypeError(`unknown controller checkpoint: ${name}`);
    if (typeof this.onCheckpoint !== 'function') return;
    try {
      await this.onCheckpoint(name, context);
    } catch (error) {
      if (error instanceof S.GoalControllerCheckpointError) throw error;
      throw new S.GoalControllerCheckpointError(name, error);
    }
  }

  key(goalId, attemptNo, operation, suffix = '') {
    return `controller:${goalId}:${attemptNo}:${operation}${suffix ? `:${suffix}` : ''}`;
  }

  async decision(snapshot, attemptNo, {
    status,
    phase,
    statusReason,
    eventType,
    payload,
    noProgressStreak = snapshot.goal.noProgressStreak || 0,
    fingerprint = snapshot.goal.progressFingerprint || '',
    releaseLease = true,
  }, guard = null) {
    const apply = (current) => this.store.applyControllerDecision(snapshot.goal.goalId, {
      expectedVersion: current.goal.version,
      ...(current.goal.leaseOwner && current.goal.leaseToken ? {
        leaseOwner: current.goal.leaseOwner,
        leaseToken: current.goal.leaseToken,
      } : {}),
      attemptNo,
      status,
      phase,
      statusReason,
      noProgressStreak,
      progressFingerprint: fingerprint,
      releaseLease,
      eventType,
      payload,
      idempotencyKey: this.key(snapshot.goal.goalId, attemptNo, 'decision', eventType),
    });
    const goal = guard ? await guard.mutate(apply) : await apply(snapshot);
    await this.checkpoint('after_decision', { goalId: snapshot.goal.goalId, attemptNo, eventType });
    const verification = previsionIdentity.latestVerification(snapshot, attemptNo);
    const pendingInteraction = [...(snapshot.interactions || [])].reverse()
      .find((item) => !['resolved', 'cancelled', 'expired'].includes(item.status));
    this.emitTelemetry({ type: 'outcome.projected', goalStatus: status, goalPhase: phase || 'idle',
      verificationStatus: verification?.status || 'not_run', verificationReason: verification?.reason || '',
      interactionStatus: pendingInteraction?.status || '', uiLabel: previsionIdentity.projectedOutcomeLabel(status, statusReason) });
    return goal;
  }

  async blockForBudget(snapshot) {
    const reason = previsionIdentity.budgetBlocker(snapshot.goal, this.now());
    if (!reason) return null;
    return this.decision(snapshot, snapshot.goal.attemptCount || 0, {
      status: S.GoalStatus.BLOCKED,
      phase: null,
      statusReason: 'budget_exhausted',
      eventType: 'goal.blocked',
      payload: { blocker: previsionIdentity.controllerBlocker('budget_exhausted', `Configured ${reason} was exhausted.`) },
    });
  }

  beginHeartbeat(goal, attemptNo, externalSignal = null) {
    const state = {
      goal, pending: null, failure: null, tick: 0, paused: 0, stopped: false, cancelled: false,
    };
    const abortController = new AbortController();
    const signal = abortController.signal;
    let removeExternalAbort = () => {};
    if (externalSignal) {
      const forwardExternalAbort = () => {
        if (!signal.aborted) abortController.abort(externalSignal.reason);
      };
      if (externalSignal.aborted) forwardExternalAbort();
      else {
        externalSignal.addEventListener('abort', forwardExternalAbort, { once: true });
        removeExternalAbort = () => externalSignal.removeEventListener('abort', forwardExternalAbort);
      }
    }
    const ensureLease = async () => {
      for (let conflicts = 0; ; conflicts += 1) {
        // Same hazard as guard.mutate() below: the awaits here resolve
        // synchronously against SQLite, so an unbounded conflict retry spins on
        // the microtask queue and starves the event loop rather than failing.
        if (conflicts > 0) {
          if (conflicts >= MUTATION_FENCE_MAX_CONFLICTS) {
            throw new S.GoalControllerAdapterError(
              `goal ${state.goal.goalId} could not renew its lease after `
              + `${conflicts} consecutive version conflicts`,
            );
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
        const current = await this.getSnapshot(state.goal.goalId);
        if (!current) throw new S.GoalControllerAdapterError('durable goal disappeared while leased');
        if (current.goal.status === S.GoalStatus.CANCELLED) {
          state.cancelled = true;
          abortController.abort('goal_cancelled');
          throw previsionIdentity.controllerCancelledError();
        }
        if (current.goal.status !== S.GoalStatus.ACTIVE) {
          throw new S.GoalControllerAdapterError(
            `leased goal became terminal or inactive (${current.goal.status})`,
          );
        }
        if (current.goal.leaseOwner !== this.instanceId) {
          throw new S.GoalControllerAdapterError('controller lost its durable goal lease');
        }
        try {
          const renewed = await this.store.renewLease(current.goal.goalId, {
            expectedVersion: current.goal.version,
            owner: this.instanceId,
            leaseToken: state.goal.leaseToken,
            ttlMs: this.leaseTtlMs,
            idempotencyKey: this.key(
              current.goal.goalId,
              attemptNo,
              'mutation_lease_fence',
              `${this.instanceId}:${++state.tick}`,
            ),
          });
          state.goal = renewed;
          return { ...current, goal: renewed };
        } catch (error) {
          if (previsionIdentity.isVersionConflict(error)) continue;
          throw error;
        }
      }
    };
    const heartbeat = () => {
      if (state.pending || state.failure || state.paused || state.stopped) return;
      state.pending = ensureLease().then(() => {}, (error) => {
        if (error?.code === 'GOAL_CONTROLLER_CANCELLED') return;
        if (!previsionIdentity.isVersionConflict(error)) {
          state.failure = error;
          abortController.abort(error);
          return;
        }
        return this.getSnapshot(state.goal.goalId).then((snapshot) => {
          if (snapshot?.goal?.status === S.GoalStatus.CANCELLED) {
            state.cancelled = true;
            abortController.abort('goal_cancelled');
          } else if (snapshot?.goal?.leaseOwner === this.instanceId) {
            state.goal = snapshot.goal;
          } else {
            state.failure = error;
            abortController.abort(error);
          }
        });
      }).finally(() => { state.pending = null; });
    };
    const timer = this.setIntervalFn(heartbeat, Math.max(1, Math.floor(this.leaseTtlMs / 3)));
    timer?.unref?.();
    const guard = {
      signal,
      abort: (reason) => { state.cancelled = true; abortController.abort(reason); },
      get cancelled() { return state.cancelled; },
      get failure() { return state.failure; },
      setGoal: (next) => { state.goal = next; },
      mutate: async (mutation) => {
        state.paused += 1;
        try {
          if (state.pending) await state.pending;
          for (let conflicts = 0; ; conflicts += 1) {
            // Every await in this loop resolves synchronously against SQLite, so
            // awaiting alone only drains the MICROtask queue. An unbounded retry
            // therefore starves timers and IO and wedges the whole event loop at
            // 100% CPU instead of failing — the hang this bound exists to stop.
            // Yield to the macrotask queue between attempts, and give up with a
            // diagnosable error rather than spinning forever.
            if (conflicts > 0) {
              if (conflicts >= MUTATION_FENCE_MAX_CONFLICTS) {
                throw new S.GoalControllerAdapterError(
                  `goal ${state.goal.goalId} could not fence a durable mutation after `
                  + `${conflicts} consecutive version/lease conflicts`,
                );
              }
              await new Promise((resolve) => setImmediate(resolve));
            }
            const current = await ensureLease();
            try {
              const next = await mutation(current);
              if (next?.goalId) state.goal = next;
              return next;
            } catch (error) {
              // Renewal and mutation are separate durable transactions. If the
              // scheduler stalls between them, reload and fence the generation
              // again; ensureLease rejects any intervening owner/token takeover.
              if (previsionIdentity.isVersionConflict(error) || previsionIdentity.isLeaseFenceConflict(error)) continue;
              throw error;
            }
          }
        } finally {
          state.paused -= 1;
        }
      },
      stop: async () => {
        state.stopped = true;
        removeExternalAbort();
        this.clearIntervalFn(timer);
        if (state.pending) await state.pending;
      },
    };
    return guard;
  }

  async runAttemptWithHeartbeat(guard, request) {
    let result;
    try {
      result = await this.attemptExecutor.run({ ...request,
        options: {
          ...(request.options || {}),
          continuationResolverRegistry: this.continuationResolverRegistry,
          // The run needs to know a goal is behind it, so the orchestrator can
          // offer the model the update_goal affordance codex gives it. Without
          // this, modelTransitionProposal can only ever be null — which is what it
          // always was, on every attempt.
          goalId: request.goalId,
          goalProofContext: request.goalProofContext,
        },
        signal: guard.signal });
    } catch (error) {
      if (guard.failure) throw guard.failure;
      if (guard.cancelled || guard.signal.aborted) throw previsionIdentity.controllerCancelledError();
      result = S.createAttemptResult({
        goalId: request.goalId,
        attemptNo: request.attemptNo,
        providerRunId: request.providerRunId,
        stopKind: S.AttemptStopKind.PROVIDER_ERROR,
        candidateAnswer: null,
        emittedEvents: [],
        providerStopReason: 'provider_exception',
        waitState: null,
        error: {
          kind: S.AttemptErrorKind.PROVIDER_ERROR,
          code: String(error?.code || 'provider_exception'),
          message: String(error?.message || 'provider execution failed'),
          retryable: false,
          providerError: null,
        },
        toolEvents: [],
        changedFiles: [],
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        modelTodos: [],
        modelTransitionProposal: null,
        modelBlockerText: null,
      });
    }
    if (guard.failure) throw guard.failure;
    return result;
  }

  async acquireAndRun(snapshot, options) {
    const goalId = snapshot.goal.goalId;
    let inputQueue = options.inputQueue;
    const priorAttemptNo = snapshot.goal.attemptCount;
    const pendingInteractionDelivery = [...(snapshot.interactions || [])].reverse().find((interaction) =>
      interaction.status === 'resolved' && interaction.deliveryStatus !== 'acked');
    const resolution = [...(snapshot.events || [])].reverse().find((event) =>
      ((event.eventType === 'goal.input_received' || event.eventType === 'goal.approval_resolved')
        && event.payload?.attemptNo === priorAttemptNo)
      || (event.eventType === 'interaction.resolved'
        && event.payload?.interactionId === pendingInteractionDelivery?.interactionId));
    if (resolution && resolution.eventType !== 'interaction.resolved') {
      inputQueue ||= new S.InputQueue();
      inputQueue.push({
        text: resolution.payload.text,
        source: resolution.payload.source,
        requestId: resolution.payload.requestId,
        waitKind: resolution.payload.kind,
        action: resolution.payload.action,
        interactionId: resolution.payload.interactionId,
        deliveryId: resolution.payload.deliveryId,
      });
    }
    const startSnapshot = (options.startSnapshot && typeof options.startSnapshot === 'object')
      ? options.startSnapshot : await S.captureStartOrCancel({ controller: this, goalId, options });
    let goal = await this.store.acquireLease(goalId, {
      expectedVersion: snapshot.goal.version,
      owner: this.instanceId,
      ttlMs: this.leaseTtlMs,
      idempotencyKey: this.key(
        goalId, snapshot.goal.attemptCount + 1, 'lease', `${this.instanceId}:${this.acquisitionId}`,
      ),
    });
    const attemptNo = goal.attemptCount + 1;
    const startRevision = previsionIdentity.revisionNumber(startSnapshot);
    const runId = previsionIdentity.providerRunId(goalId, attemptNo, this.idFactory);
    let guard;
    try {
      await this.checkpoint('after_lease', { goalId });
      guard = this.beginHeartbeat(goal, attemptNo, options.signal);
      this.activeDrives.set(goalId, guard);
      goal = await guard.mutate((current) => this.store.startAttempt(goalId, {
        expectedVersion: current.goal.version, leaseOwner: this.instanceId,
        leaseToken: current.goal.leaseToken,
        activationTurnId: options.activationTurnId || current.goal.currentActivationTurnId || `goal:${goalId}`,
        providerRunId: runId, startRevision, startRevisionIdentity: previsionIdentity.revisionIdentity(startSnapshot),
        idempotencyKey: this.key(goalId, attemptNo, 'start'),
      }));
    } catch (error) {
      if (guard) {
        await guard.stop();
        this._releaseActiveDrive(goalId, guard);
      }
      await S.releaseAbortedDrive({ controller: this, goalId, attemptNo, error });
      throw error;
    }
    try {
    await this.checkpoint('after_attempt_started', { goalId, attemptNo });

    let claimedInteraction = null;
    if (resolution?.eventType === 'interaction.resolved') {
      previsionIdentity.requiredFunction(this.store, 'claimExternalInteractionDelivery', 'goal store adapter');
      previsionIdentity.requiredFunction(this.store, 'ackExternalInteractionDelivery', 'goal store adapter');
      claimedInteraction = await this.store.claimExternalInteractionDelivery(goalId, {
        interactionId: resolution.payload.interactionId,
        attemptNo,
        leaseOwner: this.instanceId,
        leaseToken: goal.leaseToken,
      });
      if (claimedInteraction) {
        await this.checkpoint('after_interaction_delivery_claimed', {
          goalId, attemptNo, interactionId: claimedInteraction.interactionId,
        });
        claimedInteraction = await this.resolveClaimedInteractionContinuation(
          goalId, attemptNo, goal, claimedInteraction,
        );
        inputQueue ||= new S.InputQueue();
        inputQueue.push(claimedInteraction.resolution);
      }
    }

    const current = await this.getSnapshot(goalId);
    const startedAttempt = previsionIdentity.latestAttempt(current);
    let attemptContract = previsionIdentity.currentContract(current);
    if (startedAttempt && Number.isSafeInteger(startedAttempt.contractVersion)) {
      attemptContract = previsionIdentity.contractAtVersion(current, startedAttempt.contractVersion);
    }
    const goalProofContext = S.deriveGoalProofContext(current, startedAttempt);
    const canonical = S.buildCanonicalGoalContext({
      goal: current.goal,
      contract: attemptContract,
      requirementVerdicts: previsionIdentity.latestRequirementVerdicts(current),
      evidence: S.durableEvidence(current).records,
      verification: previsionIdentity.latestVerification(current, Math.max(0, attemptNo - 1)),
      workspaceRevision: startRevision,
      nextAction: previsionIdentity.firstNextAction(previsionIdentity.latestAttempt(current)?.evaluation),
    });
    const result = await this.runAttemptWithHeartbeat(guard, {
      goalId,
      attemptNo,
      providerRunId: runId,
      continuation: canonical,
      inputQueue,
      goalProofContext,
      options: options.attemptOptions || {},
    });
    if (guard.cancelled) return { snapshot: await this.getSnapshot(goalId), guard, cancelled: true };
    const endSnapshot = await this.captureOrDegrade(startSnapshot, options, { goalId, attemptNo });
    const endRevision = previsionIdentity.revisionNumber(endSnapshot);
    goal = await guard.mutate((currentSnapshot) => this.store.finishAttempt(goalId, {
      expectedVersion: currentSnapshot.goal.version, leaseOwner: this.instanceId,
      leaseToken: currentSnapshot.goal.leaseToken,
      attemptNo,
      status: result.error ? 'failed' : 'finished',
      endRevision,
      endRevisionIdentity: previsionIdentity.revisionIdentity(endSnapshot),
      candidateAnswerRef: result.candidateAnswer?.transcriptRef || '',
      stopKind: result.stopKind,
      progressFingerprint: '',
      result,
      idempotencyKey: this.key(goalId, attemptNo, 'finish'),
    }));
    await this.checkpoint('after_attempt_finished', { goalId, attemptNo });
    if (claimedInteraction && !result.error) {
      await this.store.ackExternalInteractionDelivery(goalId, {
        interactionId: claimedInteraction.interactionId,
        attemptNo,
        leaseOwner: this.instanceId,
        leaseToken: goal.leaseToken,
      });
      await this.checkpoint('after_interaction_delivery_acked', {
        goalId, attemptNo, interactionId: claimedInteraction.interactionId,
      });
    }
      return { snapshot: await this.getSnapshot(goalId), revisionSnapshot: endSnapshot, guard };
    } catch (error) {
      await guard.stop();
      this._releaseActiveDrive(goalId, guard);
      throw error;
    }
  }

  captureOrDegrade(previous, options, context, method = 'capture') {
    const { goalId, attemptNo, fallback } = context;
    const onDegraded = (d) => this.emitTelemetry({ type: 'workspace_revision.degraded', goalId, attemptNo, ...d });
    return S.captureOrDegrade({ workspaceRevision: this.workspaceRevision, method, cwd: options.cwd, previous, fallback, onDegraded });
  }

  async persistEvidence(snapshot, attemptRow, revision, options, guard) {
    const attempt = attemptRow.result;
    const contract = previsionIdentity.contractAtVersion(snapshot, attemptRow.contractVersion);
    const normalized = S.retainRawRuntimeEvidenceAsInformative(await this.evidenceRecorder.normalize({
      attempt,
      contract,
      workspaceRevision: revision,
      requirementBindings: {},
      trustedEmittedEventIds: [],
    }));
    const hostProof = await S.bindAttemptProof({
      snapshot, attemptRow, workspaceRevision: revision, cwd: options.cwd,
    });
    const persisted = await S.appendEvidenceRecords({
      snapshot, attemptRow, records: [...normalized, ...hostProof.witnessRecords, ...hostProof.records],
      guard, store: this.store, leaseOwner: this.instanceId,
      readSnapshot: (goalId) => this.getSnapshot(goalId),
      keyForEvidence: (goalId, attemptNo, sourceEventId) => this.key(goalId, attemptNo, 'evidence', sourceEventId),
      checkpoint: (name, payload) => this.checkpoint(name, payload),
    });
    persisted.hostProofDiagnostics = hostProof.diagnostics;
    return persisted;
  }

  async acknowledgeFinishedInteractionDelivery(snapshot, attemptRow, guard) {
    if (attemptRow?.status !== 'finished' || attemptRow.result?.error) return false;
    const claimed = (snapshot.interactions || []).find((interaction) =>
      interaction.status === 'resolved'
      && interaction.deliveryStatus === 'claimed'
      && interaction.deliveryAttemptNo === attemptRow.attemptNo);
    if (!claimed) return false;
    previsionIdentity.requiredFunction(this.store, 'ackExternalInteractionDelivery', 'goal store adapter');
    await guard.mutate(async (current) => {
      await this.store.ackExternalInteractionDelivery(snapshot.goal.goalId, {
        interactionId: claimed.interactionId,
        attemptNo: attemptRow.attemptNo,
        leaseOwner: this.instanceId,
        leaseToken: current.goal.leaseToken,
      });
      return current.goal;
    });
    await this.checkpoint('after_interaction_delivery_acked', {
      goalId: snapshot.goal.goalId,
      attemptNo: attemptRow.attemptNo,
      interactionId: claimed.interactionId,
      reconciled: true,
    });
    return true;
  }

  async evaluate(snapshot, attemptRow, revisionSnapshot, options, guard) {
    const attempt = attemptRow.result;
    const goalId = snapshot.goal.goalId;
    const contract = previsionIdentity.contractAtVersion(snapshot, attemptRow.contractVersion);
    const revision = previsionIdentity.revisionNumber(revisionSnapshot);
    const expectedRevisionIdentity = previsionIdentity.revisionIdentity(revisionSnapshot);
    const expectedRevisionKey = previsionIdentity.revisionIdentityKey(expectedRevisionIdentity);
    const hostProofDiagnostics = Array.isArray(snapshot.hostProofDiagnostics) ? snapshot.hostProofDiagnostics : [];
    const evaluatingGoal = {
      ...snapshot.goal, contractVersion: contract.contractVersion, phase: S.GoalPhase.EVALUATING,
    };
    const evidenceArtifacts = (snapshot.evidence || [])
      .filter((item) => item.attemptNo === attempt.attemptNo && item.workspaceRevision === revision
        && item.kind === 'artifact' && item.authority === 'authoritative')
      .map((item) => ({
        ...(item.subject?.ref ? { ref: item.subject.ref } : { path: item.subject?.path || item.subject?.file }),
        ...(item.subject?.class ? { class: item.subject.class } : {}),
        ...(typeof item.subject?.intentional === 'boolean' ? { intentional: item.subject.intentional } : {}),
        authority: 'safety_backstop', source: 'durable_evidence', checks: item.subject?.checks || [],
      })).filter((item) => item.path || item.ref);
    const hostProofArtifacts = S.hostProofArtifactEntries(snapshot, attempt, contract, revision);
    const artifactManifest = await S.produceArtifactChecks({
      cwd: options.cwd,
      contract,
      workspaceRevision: revision,
      readRemoteArtifact: this.readRemoteArtifact,
      artifactManifest: S.createArtifactManifest({
        cwd: options.cwd,
        artifacts: [...evidenceArtifacts, ...(attempt.artifacts || []), ...hostProofArtifacts],
        changedFiles: attempt.changedFiles,
        workspaceRevision: revision,
      }),
    });
    this.emitTelemetry({ type: 'verification.applicability',
      artifactClasses: [...new Set((artifactManifest.artifacts || []).map((item) => item.class))],
      policy: 'artifact_manifest_v1',
      requiredChecks: (artifactManifest.artifacts || []).flatMap((item) => item.checks || [])
        .map((item) => item.checkId).filter(Boolean),
      excludedScratchCount: (artifactManifest.artifacts || [])
        .filter((item) => ['scratch', 'cache'].includes(item.class)).length });
    const finalizationFacts = await this.finalizationFactsCollector.collect({
      goal: snapshot.goal,
      contract,
      attempt,
      revision,
      cwd: options.cwd,
      artifactManifest,
    });
    const preliminary = await this.completionEvaluator.evaluate({
      goal: evaluatingGoal,
      contract,
      durableEvidence: S.durableEvidence(snapshot),
      revision,
      attempt,
      verification: null,
      artifactManifest,
      finalizationFacts,
      blockers: [],
    });
    let verification = previsionIdentity.latestVerification(snapshot, attempt.attemptNo);
    if (!previsionIdentity.sameRevisionIdentity(verification?.workspaceRevisionIdentity, expectedRevisionIdentity)) {
      verification = null;
    }
    let current = snapshot;
    if (preliminary.needsVerification && verification == null) {
      const plan = await this.verificationPlanner.plan({
        cwd: options.cwd,
        contract,
        changedFiles: attempt.changedFiles,
        artifactManifest,
        workspaceRevision: revision,
        config: options.verificationConfig || {},
      });
      const durableVerification = S.createVerificationResult(
        await this.verificationRunner.run(plan, revision),
      );
      verification = {
        ...durableVerification,
        workspaceRevisionIdentity: expectedRevisionIdentity,
      };
      const verificationFact = {
        verificationId: `${String(this.idFactory('verification', attempt.attemptNo))}:${expectedRevisionKey.slice(0, 16)}`,
        attemptNo: attempt.attemptNo,
        workspaceRevision: verification.workspaceRevision ?? revision,
        workspaceRevisionIdentity: expectedRevisionIdentity,
        status: verification.status,
        plan,
        result: verification,
        artifactManifest,
        reason: verification.reason,
      };
      const goal = await guard.mutate((live) => this.store.recordVerification(goalId, {
        expectedVersion: live.goal.version, leaseOwner: this.instanceId,
        leaseToken: live.goal.leaseToken,
        verification: verificationFact,
        idempotencyKey: this.key(goalId, attempt.attemptNo, 'verification', expectedRevisionKey),
      }));
      await this.checkpoint('after_verification', { goalId, attemptNo: attempt.attemptNo });
      current = await this.getSnapshot(goal.goalId);
      current.hostProofDiagnostics = hostProofDiagnostics;
      const applicableClasses = [...new Set((artifactManifest.artifacts || [])
        .filter((artifact) => artifact.intentional !== false && !['scratch', 'cache'].includes(artifact.class))
        .map((artifact) => artifact.class || 'unknown'))];
      if (verification.status === 'not_run' && verification.reason === 'no_safe_verifier'
        && applicableClasses.some((artifactClass) => ['source_code', 'test_code', 'config'].includes(artifactClass))) {
        this.incrementMetric('code_changes_no_verifier', 1, { artifactClass: applicableClasses
          .find((artifactClass) => ['source_code', 'test_code', 'config'].includes(artifactClass)) });
      }
      if (verification.status === 'failed'
        && !applicableClasses.some((artifactClass) => ['source_code', 'test_code'].includes(artifactClass))) {
        this.incrementMetric('non_code_verification_failure', 1,
          { artifactClass: applicableClasses[0] || 'unknown' });
      }
    }
    const storedVerificationFact = S.latestStoredVerification(current, attempt.attemptNo);
    const verificationRecords = S.verificationEvidence({
      attemptRow, contract, revision, revisionIdentity: expectedRevisionIdentity,
      verificationFact: storedVerificationFact,
    });
    if (verificationRecords.length) {
      current = await S.appendEvidenceRecords({
        snapshot: current, attemptRow, records: verificationRecords, guard, store: this.store,
        readSnapshot: (currentGoalId) => this.getSnapshot(currentGoalId), leaseOwner: this.instanceId,
        keyForEvidence: (currentGoalId, attemptNo, sourceEventId) => this.key(
          currentGoalId, attemptNo, 'evidence', sourceEventId,
        ),
        checkpoint: (name, payload) => this.checkpoint(name, payload),
      });
    }
    current.hostProofDiagnostics = hostProofDiagnostics;
    const rechecked = await this.captureOrDegrade(revisionSnapshot, options,
      { goalId: snapshot.goal.goalId, attemptNo: attemptRow.attemptNo }, 'recheck');
    const currentRevision = previsionIdentity.revisionNumber(rechecked);
    const currentRevisionIdentity = previsionIdentity.revisionIdentity(rechecked);
    if (!previsionIdentity.sameRevisionIdentity(verification?.workspaceRevisionIdentity, currentRevisionIdentity)) {
      verification = null;
    }
    const evaluatedVerdict = await this.completionEvaluator.evaluate({
      goal: { ...current.goal, contractVersion: contract.contractVersion, phase: S.GoalPhase.EVALUATING },
      contract,
      durableEvidence: S.durableEvidence(current),
      revision: currentRevision,
      attempt,
      verification,
      artifactManifest: currentRevision === revision ? artifactManifest : null,
      finalizationFacts,
      blockers: [],
    });
    const verdict = {
      ...evaluatedVerdict,
      ...(hostProofDiagnostics.length ? { hostProofDiagnostics } : {}),
      workspaceRevisionIdentity: currentRevisionIdentity,
    };
    const persistedAttempt = previsionIdentity.latestAttempt(current);
    let goal = current.goal;
    if (!persistedAttempt?.evaluation?.action
      || !previsionIdentity.sameRevisionIdentity(
        persistedAttempt.evaluation.workspaceRevisionIdentity, currentRevisionIdentity,
      )) {
      goal = await guard.mutate((live) => this.store.recordEvaluation(goalId, {
        expectedVersion: live.goal.version, leaseOwner: this.instanceId,
        leaseToken: live.goal.leaseToken,
        attemptNo: attempt.attemptNo,
        evaluation: verdict,
        idempotencyKey: this.key(
          goalId, attempt.attemptNo, 'evaluation', previsionIdentity.revisionIdentityKey(currentRevisionIdentity),
        ),
      }));
      await this.checkpoint('after_evaluation', { goalId, attemptNo: attempt.attemptNo });
    }
    const persisted = await this.getSnapshot(goal.goalId);
    let decisionVerdict = verdict;
    let decisionVerification = verification;
    if (persisted.goal.contractVersion !== contract.contractVersion) {
      const steeredContract = previsionIdentity.currentContract(persisted);
      decisionVerification = null;
      decisionVerdict = await this.completionEvaluator.evaluate({
        goal: { ...persisted.goal, phase: S.GoalPhase.EVALUATING },
        contract: steeredContract,
        durableEvidence: S.durableEvidence(persisted),
        revision: currentRevision,
        attempt,
        verification: null,
        finalizationFacts,
        blockers: [],
      });
      if (decisionVerdict.action === S.GoalVerdictAction.COMPLETE) {
        decisionVerdict = {
          ...decisionVerdict,
          action: S.GoalVerdictAction.CONTINUE,
          reason: 'steering_requires_fresh_attempt',
        };
      }
    }
    return {
      snapshot: persisted,
      verdict: decisionVerdict,
      verification: decisionVerification,
      revision: currentRevisionIdentity,
      revisionSnapshot: rechecked,
      finalizationFacts,
    };
  }

  async finishDecision(evaluation, attempt, guard) {
    let { snapshot, verdict, verification, revision } = evaluation;
    const fresh = await this.getSnapshot(snapshot.goal.goalId);
    if (fresh.goal.version !== snapshot.goal.version
      || fresh.goal.contractVersion !== verdict.contractVersion) {
      snapshot = fresh;
      verdict = { ...verdict, action: S.GoalVerdictAction.CONTINUE, reason: 'stale_contract_version' };
    }
    const fingerprint = S.progressFingerprint({
      contractVersion: snapshot.goal.contractVersion,
      workspaceRevision: revision,
      evidence: S.durableEvidence(snapshot).records,
      requirementVerdicts: verdict.requirementVerdicts,
      verification,
      blocker: verdict.blocker,
      pendingApprovalIds: evaluation.finalizationFacts?.pendingApprovalIds,
      pendingUserInputIds: evaluation.finalizationFacts?.pendingUserInputIds,
    });
    let next = S.decideContinuation({ goal: snapshot.goal, attempt, verdict, fingerprint });
    const autoContinueBlocked = next.action === 'continue' && !this.autoContinueEnabled;
    const authorityAction = autoContinueBlocked ? 'block' : next.action;
    const authorityReason = autoContinueBlocked ? 'auto_continuation_disabled' : (next.blocker?.code || verdict.reason);
    const modelProposal = attempt.modelTransitionProposal || null;
    this.emitTelemetry({
      type: 'goal.authority_decision',
      goalId: snapshot.goal.goalId,
      contractVersion: snapshot.goal.contractVersion,
      attemptNo: attempt.attemptNo,
      action: authorityAction,
      reason: authorityReason,
      modelProposal,
      verdictMismatch: modelProposal != null && modelProposal !== authorityAction,
      falseCompletePrevented: modelProposal === 'complete' && authorityAction !== 'complete',
      extraAttemptScheduled: authorityAction === 'continue',
      noProgressStreak: next.noProgressStreak,
      verificationStatus: verification?.status || 'not_run',
      blockerCode: autoContinueBlocked ? 'auto_continuation_disabled' : (next.blocker?.code || ''),
    });
    const common = {
      noProgressStreak: next.noProgressStreak,
      fingerprint,
      payload: { verdict, fingerprint, noProgressStreak: next.noProgressStreak, blocker: next.blocker || null },
    };
    if (next.action === 'complete') {
      return this.decision(snapshot, attempt.attemptNo, {
        ...common,
        status: S.GoalStatus.COMPLETED,
        phase: null,
        // Only say "proven" when the harness verdict proved it. A completion
        // the model declared is recorded as exactly that, so the distinction
        // survives into the event log instead of being laundered into "proven".
        statusReason: 'objective_proven_complete',
        eventType: 'goal.completed',
      }, guard);
    }
    if (next.action === 'wait_approval' || next.action === 'wait_input') {
      const approval = next.action === 'wait_approval';
      return this.decision(snapshot, attempt.attemptNo, {
        ...common,
        status: S.GoalStatus.ACTIVE,
        phase: approval ? S.GoalPhase.WAITING_APPROVAL : S.GoalPhase.WAITING_INPUT,
        statusReason: approval ? 'approval_required' : 'user_input_required',
        eventType: approval ? 'goal.waiting_approval' : 'goal.waiting_input',
      }, guard);
    }
    if (next.action === 'pause') {
      return this.decision(snapshot, attempt.attemptNo, {
        ...common,
        status: S.GoalStatus.PAUSED,
        phase: null,
        statusReason: 'user_interrupt',
        eventType: 'goal.paused',
      }, guard);
    }
    if (next.action === 'block') {
      return this.decision(snapshot, attempt.attemptNo, {
        ...common,
        status: S.GoalStatus.BLOCKED,
        phase: null,
        statusReason: next.blocker.code,
        eventType: 'goal.blocked',
      }, guard);
    }
    if (autoContinueBlocked) {
      const blocker = {
        code: 'auto_continuation_disabled',
        recoveryActions: ['resume_goal'],
      };
      return this.decision(snapshot, attempt.attemptNo, {
        ...common,
        payload: { ...common.payload, blocker },
        status: S.GoalStatus.BLOCKED,
        phase: null,
        statusReason: blocker.code,
        eventType: 'goal.blocked',
      }, guard);
    }
    return this.decision(snapshot, attempt.attemptNo, {
      ...common,
      status: S.GoalStatus.ACTIVE,
      phase: S.GoalPhase.CONTINUING,
      statusReason: verdict.reason,
      eventType: 'goal.continuation_scheduled',
    }, guard);
  }

  // Bounded auto-redrive. Returns true when it performed a durable write (armed
  // the backoff timer, or transitioned BLOCKED -> ACTIVE), meaning the caller should
  // re-fetch the snapshot and re-evaluate rather than trusting the `goal` it was
  // handed. Returns false when the goal should keep its existing early-return
  // behavior (not blocked, redrive disabled, not a recoverable code, attempts
  // exhausted, or armed-but-not-yet-elapsed).
  //
  // Concurrency: every write here is a version-CAS (via the store, same as every
  // other controller mutation). Two controllers racing both see the same starting
  // version; only one write wins, the other gets a version conflict and this method
  // reports `true` so drive()'s loop re-fetches and re-evaluates from the new
  // (already-transitioned) state instead of attempting a second write. The actual
  // provider attempt that follows a successful redrive is further gated by the
  // existing acquireLease() CAS that every normal drive already goes through — no
  // second concurrency mechanism is introduced here.
  async advanceBlockedGoal(goalId, goal) {
    if (goal.status !== S.GoalStatus.BLOCKED) return false;
    if (!this.autoRedriveEnabled) return false;
    if (!S.isRecoverableBlockerCode(goal.statusReason)) return false;
    if ((goal.redriveAttempts || 0) >= REDRIVE_MAX_ATTEMPTS) return false;
    // Capability check, deliberately SOFT. runtime-goal-store-postgres.js does not
    // implement these two methods, and auto-redrive is an enhancement: a store that
    // cannot do it must fall back to the previous behavior (return the blocked goal),
    // never throw. Using requiredFunction() here would turn a harmless blocked goal
    // into a GoalControllerAdapterError on every drive() for Postgres-backed
    // deployments — trading the bug we are fixing for a worse one.
    if (typeof this.store?.armGoalRedrive !== 'function'
      || typeof this.store?.redriveGoal !== 'function') return false;
    const now = this.now();
    if (goal.nextRedriveAtMs == null) {
      const delayMs = previsionIdentity.fullJitterRedriveDelayMs(this.redriveRandom, goal.redriveAttempts || 0);
      try {
        await this.store.armGoalRedrive(goalId, {
          expectedVersion: goal.version,
          nextRedriveAtMs: now + delayMs,
          idempotencyKey: this.key(goalId, goal.attemptCount, 'arm_redrive', `v${goal.version}`),
        });
      } catch (error) {
        if (previsionIdentity.isVersionConflict(error)) return true;
        throw error;
      }
      return true;
    }
    if (!previsionIdentity.redriveEligible(goal, now)) return false;
    try {
      await this.store.redriveGoal(goalId, {
        expectedVersion: goal.version,
        idempotencyKey: this.key(goalId, goal.attemptCount, 'redrive', `v${goal.version}`),
      });
    } catch (error) {
      if (previsionIdentity.isVersionConflict(error)) return true;
      throw error;
    }
    return true;
  }

  async drive(goalId, options = {}) {
    for (;;) {
      let guard = null;
      let snapshot = await this.getSnapshot(goalId);
      if (!snapshot) throw new S.GoalControllerAdapterError(`goal ${goalId} was not found`);
      const { goal } = snapshot;
      if (goal.status !== S.GoalStatus.ACTIVE) {
        if (await this.advanceBlockedGoal(goalId, goal)) continue;
        return goal;
      }
      if (goal.phase === S.GoalPhase.WAITING_APPROVAL || goal.phase === S.GoalPhase.WAITING_INPUT) return goal;

      const budget = await this.blockForBudget(snapshot);
      if (budget) return budget;

      if (goal.phase === S.GoalPhase.RUNNING) {
        const attempt = previsionIdentity.latestAttempt(snapshot);
        if (!attempt || attempt.status !== 'running') {
          throw new S.GoalControllerAdapterError('running goal must have one durable running attempt');
        }
        if (goal.leaseOwner && goal.leaseExpiresAtMs > this.now()) {
          return { ...goal, outcome: 'lease_held' };
        }
        await this.store.recoverExpiredAttempt(goalId, {
          expectedVersion: goal.version,
          leaseOwner: goal.leaseOwner,
          leaseToken: goal.leaseToken,
          attemptNo: attempt.attemptNo,
          idempotencyKey: this.key(goalId, attempt.attemptNo, 'recover'),
        });
        continue;
      }

      if ((goal.phase === S.GoalPhase.EVALUATING || goal.phase === S.GoalPhase.VERIFYING)
        && goal.leaseOwner !== this.instanceId) {
        if (goal.leaseOwner && goal.leaseExpiresAtMs > this.now()) {
          return { ...goal, outcome: 'lease_held' };
        }
        await this.store.acquireLease(goalId, {
          expectedVersion: goal.version,
          owner: this.instanceId,
          ttlMs: this.leaseTtlMs,
          idempotencyKey: this.key(
            goalId, goal.attemptCount, 'evaluation_lease', `${this.instanceId}:${this.acquisitionId}`,
          ),
        });
        snapshot = await this.getSnapshot(goalId);
        guard = this.beginHeartbeat(snapshot.goal, goal.attemptCount, options.signal);
        this.activeDrives.set(goalId, guard);
      }

      let revisionSnapshot;
      if (goal.phase === S.GoalPhase.IDLE || goal.phase === S.GoalPhase.CONTINUING) {
        const started = await this.acquireAndRun(snapshot, options);
        if (started.cancelled) {
          await started.guard.stop();
          this._releaseActiveDrive(goalId, started.guard);
          return started.snapshot.goal;
        }
        snapshot = started.snapshot;
        revisionSnapshot = started.revisionSnapshot;
        guard = started.guard;
      }
      try {
        const attemptRow = previsionIdentity.latestAttempt(snapshot);
        if (!attemptRow || !attemptRow.result) {
          throw new S.GoalControllerAdapterError('evaluation recovery requires a persisted normalized AttemptResult');
        }
        if (!guard) {
          guard = this.beginHeartbeat(snapshot.goal, attemptRow.attemptNo, options.signal);
          this.activeDrives.set(goalId, guard);
        }
        if (await this.acknowledgeFinishedInteractionDelivery(snapshot, attemptRow, guard)) {
          snapshot = await this.getSnapshot(goalId);
        }
        const externalInteraction = S.interactionRequest(snapshot, attemptRow);
        if (externalInteraction) {
          if (typeof this.store.createExternalInteraction !== 'function') {
            throw new S.GoalControllerAdapterError('goal store adapter must implement createExternalInteraction()');
          }
          const parked = await guard.mutate((live) => this.store.createExternalInteraction(goalId, {
            ...externalInteraction,
            expectedVersion: live.goal.version,
            leaseOwner: this.instanceId,
            leaseToken: live.goal.leaseToken,
            idempotencyKey: this.key(goalId, attemptRow.attemptNo, 'external_interaction',
              externalInteraction.interactionId),
          }));
          this.emitTelemetry({ type: 'interaction.requested', interactionId: externalInteraction.interactionId,
            goalId, attemptNo: attemptRow.attemptNo,
            tool: externalInteraction.continuation?.toolName || externalInteraction.source || 'external',
            kind: externalInteraction.kind, source: externalInteraction.source,
            completionMode: externalInteraction.completion?.mode || 'exact_continuation' });
          await guard.stop();
          this._releaseActiveDrive(goalId, guard);
          return (await this.getSnapshot(parked.goalId)).goal;
        }
        if (!revisionSnapshot) {
          revisionSnapshot = await this.captureOrDegrade(null, options,
            { goalId, attemptNo: attemptRow.attemptNo, fallback: attemptRow.endRevisionIdentity });
        }
        const revision = previsionIdentity.revisionNumber(revisionSnapshot);
        snapshot = await this.persistEvidence(snapshot, attemptRow, revision, options, guard);
        const evaluation = await this.evaluate(snapshot, attemptRow, revisionSnapshot, options, guard);
        const result = await this.finishDecision(evaluation, attemptRow.result, guard);
        await guard.stop();
        this._releaseActiveDrive(goalId, guard);
        if (result.status === S.GoalStatus.ACTIVE && result.phase === S.GoalPhase.CONTINUING) continue;
        return result;
      } catch (error) {
        await guard?.stop();
        this._releaseActiveDrive(goalId, guard);
        if (error?.code === 'GOAL_CONTROLLER_CANCELLED') {
          return (await this.getSnapshot(goalId)).goal;
        }
        if (previsionIdentity.isVersionConflict(error)) continue;
        throw error;
      }
    }
  }
};