// @a4-section stream-processor/methods-a mode=class (15 members of class StreamProcessor) -- moved verbatim from ../stream-processor.js (V lines 236-1259) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let Confidence, EventName, FailureClass, Provenance, RuntimeToolExecutor, TOOL_ABORT_GRACE_MS,
  assistantMessageFromResponse, cacheMetricsFromUsage, createLaneEvent, createReasoningStateEvent,
  createTurnToolAbortScope, crypto, decorateProviderError, interruptionReason, newId, nextStreamEvent,
  normalizeReasoningDelta, normalizeReasoningState, normalizeReasoningStateEvent, normalizeStreamStallMs,
  normalizeToolCall, orderToolResultsByCalls, providerId, reasoningAvailabilityForEffort,
  recoverAllowedTextToolCalls, settleWithin, snapshotOfferedTools, snapshotToolNames, streamFromChat,
  textFromContent, throwIfAborted, toolResultMessage, withAbortSignal;
srv.$mirrors({
  Confidence: (v) => { Confidence = v; }, EventName: (v) => { EventName = v; },
  FailureClass: (v) => { FailureClass = v; }, Provenance: (v) => { Provenance = v; },
  RuntimeToolExecutor: (v) => { RuntimeToolExecutor = v; },
  TOOL_ABORT_GRACE_MS: (v) => { TOOL_ABORT_GRACE_MS = v; },
  assistantMessageFromResponse: (v) => { assistantMessageFromResponse = v; },
  cacheMetricsFromUsage: (v) => { cacheMetricsFromUsage = v; },
  createLaneEvent: (v) => { createLaneEvent = v; },
  createReasoningStateEvent: (v) => { createReasoningStateEvent = v; },
  createTurnToolAbortScope: (v) => { createTurnToolAbortScope = v; }, crypto: (v) => { crypto = v; },
  decorateProviderError: (v) => { decorateProviderError = v; },
  interruptionReason: (v) => { interruptionReason = v; }, newId: (v) => { newId = v; },
  nextStreamEvent: (v) => { nextStreamEvent = v; },
  normalizeReasoningDelta: (v) => { normalizeReasoningDelta = v; },
  normalizeReasoningState: (v) => { normalizeReasoningState = v; },
  normalizeReasoningStateEvent: (v) => { normalizeReasoningStateEvent = v; },
  normalizeStreamStallMs: (v) => { normalizeStreamStallMs = v; },
  normalizeToolCall: (v) => { normalizeToolCall = v; },
  orderToolResultsByCalls: (v) => { orderToolResultsByCalls = v; }, providerId: (v) => { providerId = v; },
  reasoningAvailabilityForEffort: (v) => { reasoningAvailabilityForEffort = v; },
  recoverAllowedTextToolCalls: (v) => { recoverAllowedTextToolCalls = v; },
  settleWithin: (v) => { settleWithin = v; }, snapshotOfferedTools: (v) => { snapshotOfferedTools = v; },
  snapshotToolNames: (v) => { snapshotToolNames = v; }, streamFromChat: (v) => { streamFromChat = v; },
  textFromContent: (v) => { textFromContent = v; }, throwIfAborted: (v) => { throwIfAborted = v; },
  toolResultMessage: (v) => { toolResultMessage = v; }, withAbortSignal: (v) => { withAbortSignal = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  _transitionPermissionPark(park, next) {
    const from = String(park.phase || 'unknown');
    const to = String(next || 'unknown');
    const key = `${from}->${to}`;
    this.permissionParkStats.transitions[key] = (this.permissionParkStats.transitions[key] || 0) + 1;
    park.phase = to;
  }

  getPermissionParkStats() {
    return {
      transitions: { ...this.permissionParkStats.transitions },
      publishFailures: this.permissionParkStats.publishFailures,
      quiescenceRecoveries: this.permissionParkStats.quiescenceRecoveries,
    };
  }

  async _bestEffortObserver(observer) {
    try { return await observer(); } catch { return null; }
  }

  _deferredAttemptKey(turn = {}) {
    return `${String(turn.sessionId || '')}\0${String(turn.turnId || '')}\0${String(turn.messageId || '')}`;
  }

  // The attempt-evidence part and the finalize terminal part persist the
  // SAME `friendly` string for one failure (stream-processor.js:797-801 explains
  // why both are written). Give them a shared idempotency key — turn id + a hash
  // of the message — so CTM's reader can collapse them into one user-facing row
  // without depending on the two writes landing adjacently in the transcript
  // (an interleaved event, e.g. a `task_failed` spine projection, breaks pure
  // adjacency). Computed once per failure and threaded through `state`/`turn` so
  // the attempt write and the later finalize write agree on the exact same key
  // even if `friendly` is ever recomputed slightly differently downstream.
  _failureDedupeKey(turnId, message) {
    return crypto.createHash('sha256')
      .update(String(turnId || ''))
      .update('\0')
      .update(String(message || ''))
      .digest('hex')
      .slice(0, 24);
  }

  _deferredProjectionProgress(registry, key) {
    let progress = registry.get(key);
    if (!progress) {
      progress = { completed: new Set(), inFlight: new Map() };
      registry.set(key, progress);
    }
    return progress;
  }

  async _completeDeferredProjection(progress, name, observer) {
    if (progress.completed.has(name)) return true;
    if (progress.inFlight.has(name)) return progress.inFlight.get(name);
    // Defer the observer to a microtask so the in-flight claim is visible even
    // when an observer throws synchronously.
    const pending = Promise.resolve()
      .then(observer)
      .then(() => {
        progress.completed.add(name);
        return true;
      }, () => {
        return false;
      })
      .finally(() => {
        progress.inFlight.delete(name);
      });
    progress.inFlight.set(name, pending);
    return pending;
  }

  async _completeDeferredLifecycle({ registry, completed, key, projections }) {
    const progress = this._deferredProjectionProgress(registry, key);
    for (const [name, observer] of projections) {
      await this._completeDeferredProjection(progress, name, observer);
    }
    const complete = projections.every(([name]) => progress.completed.has(name));
    if (!complete || completed.has(key)) return false;
    completed.add(key);
    registry.delete(key);
    return true;
  }

  async _spineProjection(type, payload, state = {}) {
    if (!this.eventSpine?.emitEvent) return null;
    return this.eventSpine.emitEvent(type, payload, {
      sessionId: state.sessionId,
      cwd: state.cwd,
      turnId: state.turnId,
      provider: state.provider,
      model: state.model,
      actor: 'stream-processor',
    });
  }

  async settleDeferredProviderAttempt(turn = {}, { outcome = 'retried' } = {}) {
    if (!turn?.providerError && turn?.failureKind !== 'control') return false;
    const key = this._deferredAttemptKey(turn);
    if (this._deferredProviderFailuresFinalized.has(key)
        || this._deferredProviderFailureProgress.has(key)
        || this._deferredProviderAttemptsSettled.has(key)) return false;
    const sessionId = String(turn.sessionId || '');
    const cwd = turn.cwd || '';
    const threadId = String(turn.threadId || sessionId);
    const turnId = String(turn.turnId || '');
    const messageId = String(turn.messageId || '');
    const settlement = {
      outcome: String(outcome || 'retried'),
      providerAttempt: Boolean(turn.providerError),
      ...(turn.failureKind === 'control' ? { controlAttempt: true } : {}),
    };
    return this._completeDeferredLifecycle({
      registry: this._deferredProviderSettlementProgress,
      completed: this._deferredProviderAttemptsSettled,
      key,
      projections: [
        ['runtime_item', () => this._runtimeItem(sessionId, cwd, {
          threadId, turnId, itemId: messageId, kind: 'item', role: 'assistant',
          status: 'cancelled', name: 'assistant_message',
          data: { stopReason: turn.stopReason, usage: turn.usage, ...settlement },
        })],
        ['runtime_turn', () => this._runtimeTurn(sessionId, cwd, {
          threadId, turnId, itemId: messageId, status: 'cancelled', name: 'cancelled',
          data: { stopReason: turn.stopReason, usage: turn.usage, ...settlement },
        })],
        ['step_finish', () => this._record(sessionId, cwd, 'step_finish', {
          messageId, threadId, turnId, status: 'cancelled', stopReason: turn.stopReason,
          usage: turn.usage, ...settlement,
        })],
        ['step_finish_live', () => this._emit({
          type: 'step_finish', sessionId, messageId, status: 'cancelled', ...settlement,
        })],
      ],
    });
  }

  // Follow-up (gate fix for the finalization-outage duplicate): the
  // orchestrator's fallback error part must fire only when the deferred
  // lifecycle did NOT land its durable 'error' projection — a PARTIAL
  // lifecycle (error projection written, e.g. runtime_turn still failing)
  // returns false from finalizeDeferredProviderFailure yet already owns the
  // error record. Answers "was the error projection completed?" without
  // touching lifecycle state.
  deferredErrorProjectionCompleted(turn = {}) {
    if (!turn) return false;
    const key = this._deferredAttemptKey(turn);
    if (this._deferredProviderFailuresFinalized.has(key)) return true;
    const progress = this._deferredProviderFailureProgress.get(key);
    return Boolean(progress && progress.completed && progress.completed.has('error'));
  }

  async finalizeDeferredProviderFailure(turn = {}) {
    if (!turn?.providerError) return false;
    const sessionId = String(turn.sessionId || '');
    const cwd = turn.cwd || '';
    const threadId = String(turn.threadId || sessionId);
    const turnId = String(turn.turnId || '');
    const messageId = String(turn.messageId || '');
    const key = this._deferredAttemptKey(turn);
    if (this._deferredProviderFailuresFinalized.has(key)) return false;
    // A retry-neutralized attempt may still become the terminal failure when
    // local request repair/compaction fails before a replacement provider turn
    // exists. Final projections intentionally overwrite the latest cancelled
    // item/turn/step states. Once failure progress starts, settle() refuses to
    // downgrade it via _deferredProviderFailureProgress.
    const providerError = turn.providerError;
    const rawError = turn.errors?.[0] || providerError.rawMessage || 'Coding provider request failed';
    const friendly = providerError.userMessage || providerError.message || rawError;
    // Reuse the key the attempt-evidence write already computed for this exact
    // failure when available (state.failureDedupeKey, set in runTurn's catch
    // block) so the two writes always agree; recompute deterministically from
    // (turnId, friendly) as a fallback for callers that construct `turn`
    // without having gone through that path.
    const failureDedupeKey = String(turn.failureDedupeKey || '') || this._failureDedupeKey(turnId, friendly);
    const baseData = { messageId, threadId, turnId, providerError, rawError, dedupeKey: failureDedupeKey };
    const failureProgress = this._deferredProjectionProgress(this._deferredProviderFailureProgress, key);
    const laneFailure = failureProgress.laneFailure || createLaneEvent({
      provenance: Provenance.LIVE,
      timestamp: this.now(),
      name: EventName.SESSION_FAILED,
      sessionId,
      cwd,
      provider: turn.provider,
      model: turn.model,
      runId: messageId,
      failureClass: FailureClass.PROVIDER,
      reason: friendly,
      confidence: Confidence.HIGH,
      data: { error: friendly, providerError, rawError },
    });
    failureProgress.laneFailure = laneFailure;

    return this._completeDeferredLifecycle({
      registry: this._deferredProviderFailureProgress,
      completed: this._deferredProviderFailuresFinalized,
      key,
      projections: [
        ['error', () => this._record(sessionId, cwd, 'error', {
          ...baseData,
          message: friendly,
        })],
        ['runtime_item', () => this._runtimeItem(sessionId, cwd, {
          threadId, turnId, itemId: messageId, kind: 'item', role: 'assistant',
          status: 'failed', name: 'assistant_message', data: { stopReason: turn.stopReason, usage: turn.usage },
        })],
        ['runtime_turn', () => this._runtimeTurn(sessionId, cwd, {
          threadId, turnId, itemId: messageId, status: 'failed', name: 'failed',
          data: { stopReason: turn.stopReason, usage: turn.usage },
        })],
        ['step_finish', () => this._record(sessionId, cwd, 'step_finish', {
          messageId, threadId, turnId, status: 'error', stopReason: turn.stopReason, usage: turn.usage,
        })],
        ['lane_live', () => this._emit({ type: 'lane_event', sessionId, data: laneFailure })],
        ['lane', () => {
          if (!this.emitLaneEvents || !this.transcript?.appendLaneEvent) return null;
          return this.transcript.appendLaneEvent(laneFailure);
        }],
        ['error_live', () => this._emit({
          type: 'error', sessionId, messageId, error: friendly, providerError,
        })],
        ['task_failed', () => this._spineProjection('task_failed', {
          messageId, status: 'error', error: friendly, providerError, dedupeKey: failureDedupeKey, turnId,
        }, turn)],
      ],
    });
  }

  async runTurn({ sessionId, cwd, system, messages = [], tools = [], signal, samplingSignal = signal, timeoutBudget = null, maxTokens, temperature, providerTimeoutMs = null, ...requestOptions } = {}) {
    const nonGenerationBudgetKey = `non-generation:${String(requestOptions.turnId || sessionId || 'turn')}`;
    let nonGenerationBudgetPaused = timeoutBudget?.pause?.(nonGenerationBudgetKey) === true;
    const streamAbortController = new AbortController();
    const providerAbortScope = createTurnToolAbortScope([samplingSignal, streamAbortController.signal]);
    const assistantMessageId = newId('assistant');
    const threadId = String(requestOptions.threadId || sessionId);
    const turnId = String(requestOptions.turnId || newId('turn'));
    const state = {
      sessionId,
      cwd,
      threadId,
      turnId,
      messageId: assistantMessageId,
      provider: providerId(this.provider),
      model: this.model,
      text: '',
      reasoning: '',
      providerHistory: null,
      reasoningObserved: false,
      reasoningVisibilityCounts: {},
      _reasoningCountedSections: new Set(),
      reasoningState: normalizeReasoningState({
        availability: reasoningAvailabilityForEffort(requestOptions.reasoningEffort),
        visibility: 'unknown',
        effort: requestOptions.reasoningEffort == null ? null : requestOptions.reasoningEffort,
        source: 'request_policy',
        messageId: assistantMessageId,
      }),
      toolCalls: [],
      partialToolInputs: new Map(),
      toolResults: [],
      settledToolIds: new Set(),
      _offeredToolNames: new Set(),
      _offeredTools: [],
      inFlight: [],
      usage: { input: 0, output: 0 },
      usageProvided: false,
      stopReason: '',
      status: 'running',
      errors: [],
      toolErrors: [],
      hadEdit: false,
      verified: false,
      events: [],
      // Every tool and queued lock receives one turn-owned signal composed from
      // hard step cancellation and soft sampling/steering cancellation.
      signal: null,
      toolAbortController: null,
      timeoutBudget,
      activeToolBudgetCount: 0,
      activeToolBudgetPaused: false,
    };
    const enterProviderGeneration = () => {
      if (!nonGenerationBudgetPaused) return;
      if (timeoutBudget?.resume?.(nonGenerationBudgetKey) === true) {
        nonGenerationBudgetPaused = false;
      }
    };
    const leaveProviderGeneration = () => {
      if (nonGenerationBudgetPaused) return;
      if (timeoutBudget?.pause?.(nonGenerationBudgetKey) === true) {
        nonGenerationBudgetPaused = true;
      }
    };
    const toolAbortScope = createTurnToolAbortScope([signal, samplingSignal]);
    state.signal = toolAbortScope.signal;
    state.toolAbortController = toolAbortScope.controller;
    let providerIterationError = null;
    try {
      // Request assembly plus all local pre-stream observers belong to this
      // turn's provenance boundary. A local failure here must return a typed
      // local turn instead of escaping as an unowned error whose code could be
      // mistaken for TurnEngine control flow by the orchestrator.
      throwIfAborted(state.signal);
      const originalToolNames = snapshotToolNames(tools);
      const request = this.transformProviderRequest({
        ...requestOptions,
        provider: this.provider,
        model: this.model,
        sessionId,
        system,
        messages,
        tools,
        cwd,
        maxTokens,
        temperature,
        signal: providerAbortScope.signal,
      });
      state._offeredTools = snapshotOfferedTools(originalToolNames, request.tools);
      state._offeredToolNames = new Set(state._offeredTools.map((tool) => tool.name));
      const makeStream = typeof this.provider.chatStream === 'function'
        ? () => this.provider.chatStream(request)
        : () => streamFromChat(this.provider, request);
      // Retry ownership lives in coding-orchestrator.js. The processor makes
      // exactly one provider request so SDK, fetch, processor, and orchestrator
      // retry layers cannot multiply one another.
      const stream = makeStream();

      await withAbortSignal(this._runtimeThread(sessionId, cwd, {
        threadId,
        status: 'created',
        name: 'created',
        data: { sessionId },
      }), state.signal);
      throwIfAborted(state.signal);
      await withAbortSignal(this._runtimeTurn(sessionId, cwd, {
        threadId,
        turnId,
        itemId: assistantMessageId,
        status: 'in_progress',
        name: 'started',
        data: { provider: state.provider, model: state.model },
      }), state.signal);
      throwIfAborted(state.signal);
      await withAbortSignal(this._runtimeItem(sessionId, cwd, {
        threadId,
        turnId,
        itemId: assistantMessageId,
        kind: 'item',
        role: 'assistant',
        status: 'in_progress',
        name: 'assistant_message',
        data: { provider: state.provider, model: state.model },
      }), state.signal);
      throwIfAborted(state.signal);
      await withAbortSignal(this._record(sessionId, cwd, 'step_start', {
        messageId: assistantMessageId,
        threadId,
        turnId,
        provider: state.provider,
        model: state.model,
      }), state.signal);
      if (state.reasoningState.availability !== 'unknown') {
        const requestReasoningEvent = createReasoningStateEvent({
          ...state.reasoningState,
          evidence: 'request',
        });
        this._countReasoningVisibility(state, requestReasoningEvent, 'request');
        await withAbortSignal(this._record(sessionId, cwd, 'reasoning_state', {
          ...requestReasoningEvent.data,
          text: '',
        }), state.signal);
        this._emit({ ...requestReasoningEvent, sessionId });
      }
      throwIfAborted(state.signal);
      await withAbortSignal(this._laneEvent({
        name: EventName.SESSION_RUNNING,
        sessionId,
        cwd,
        provider: state.provider,
        model: state.model,
        runId: assistantMessageId,
        confidence: Confidence.HIGH,
        data: { messageId: assistantMessageId },
      }), state.signal);
      throwIfAborted(state.signal);
      await this.lifecycleRecorder?.observeProviderEvent?.({ type: 'step_start', sessionId, messageId: assistantMessageId, provider: state.provider, model: state.model });
      this._emit({ type: 'step_start', sessionId, messageId: assistantMessageId });
      this._spine('session_started', {
        messageId: assistantMessageId,
        provider: state.provider,
        model: state.model,
      }, state);
      this._spine('model_stream_started', {
        messageId: assistantMessageId,
        provider: state.provider,
        model: state.model,
      }, state);
      if (this.snapshotService?.captureStepStart) {
        const snapshot = await withAbortSignal(this.snapshotService.captureStepStart({
          sessionId, cwd, messageId: assistantMessageId, signal: state.signal,
        }), state.signal);
        throwIfAborted(state.signal);
        if (snapshot) await withAbortSignal(this._record(sessionId, cwd, 'snapshot', snapshot), state.signal);
      }

      throwIfAborted(state.signal);
      const iterator = stream[Symbol.asyncIterator]();
      const timeoutKind = this.transportBounds.mode === 'stream' ? 'idle' : 'deadline';
      const timeoutMs = normalizeStreamStallMs(
        providerTimeoutMs
          ?? (timeoutKind === 'idle'
            ? this.transportBounds.idleTimeoutMs
            : this.transportBounds.requestDeadlineMs),
      );
      for (;;) {
        let next;
        enterProviderGeneration();
        try {
          next = await nextStreamEvent(iterator, {
            signal: providerAbortScope.signal,
            timeoutMs,
            kind: timeoutKind,
            onSlow: (detail) => {
              const event = {
                type: 'slow_provider',
                sessionId,
                messageId: assistantMessageId,
                provider: state.provider,
                model: state.model,
                detail,
                message: `Waiting for ${state.provider} (${Math.round(detail.elapsedMs / 1000)}s)`,
              };
              this._emit(event);
              this._bestEffortObserver(() => this._record(sessionId, cwd, 'status', {
                type: 'slow_provider',
                status: 'waiting',
                message: event.message,
                messageId: assistantMessageId,
                ...detail,
              }));
            },
            onStall: (error) => streamAbortController.abort(error),
          });
        } catch (error) {
          providerIterationError = error;
          throw error;
        } finally {
          leaveProviderGeneration();
        }
        if (next.done) break;
        await this._handleEvent(next.value, state, { sessionId, cwd, tools: state._offeredTools });
      }
      if (state.stopReason === 'max_tokens' && state.partialToolInputs.size > 0) {
        for (const partial of state.partialToolInputs.values()) {
          if (state.toolCalls.some((call) => String(call.id) === String(partial.id))) continue;
          const call = {
            id: partial.id,
            name: partial.name || 'unknown_tool',
            input: partial.input || '',
            status: 'input_incomplete',
            inputTruncated: true,
          };
          state.toolCalls.push(call);
          await this._record(sessionId, cwd, 'tool', {
            state: 'input_incomplete',
            toolCallId: call.id,
            name: call.name,
            inputTruncated: true,
          });
        }
      }
      if (state.inFlight.length > 0) {
        await this._withToolTimeoutBudgetPaused(state, () => (
          this._awaitInFlightOrAbort(state, { sessionId, cwd })
        ));
        orderToolResultsByCalls(state, state.toolCalls);
      }
      const executableCalls = state.toolCalls.filter((call) => (
        call.status !== 'input_incomplete' && !state.settledToolIds.has(String(call.id))
      ));
      if (executableCalls.length > 0 && this.toolExecutor) {
        throwIfAborted(state.signal);
        const executor = new RuntimeToolExecutor({
          toolSpecs: state._offeredTools,
          executeToolCall: async (call) => this._dispatchWithLock(call, state, { sessionId, cwd, tools: state._offeredTools }),
          runtimeProfile: this.runtimeProfile,
          now: this.now,
        });
        await this._withToolTimeoutBudgetPaused(state, () => executor.run(executableCalls, {
          sessionId,
          cwd,
          provider: state.provider,
          model: state.model,
        }));
        throwIfAborted(state.signal);
        orderToolResultsByCalls(state, state.toolCalls);
      }
      if (this.snapshotService?.captureStepFinish) {
        const snapshot = await withAbortSignal(this.snapshotService.captureStepFinish({
          sessionId, cwd, messageId: assistantMessageId, signal: state.signal,
        }), state.signal);
        throwIfAborted(state.signal);
        if (snapshot) {
          await withAbortSignal(this._record(sessionId, cwd, 'snapshot', snapshot), state.signal);
          throwIfAborted(state.signal);
          if (snapshot.turnDiff?.filePaths?.length) {
            const filesChanged = {
              messageId: assistantMessageId,
              conversationHeadMessageId: this.conversationHeadMessageId,
              boundaryId: snapshot.boundaryId,
              files: snapshot.turnDiff.files,
              filePaths: snapshot.turnDiff.filePaths,
              totalAdditions: snapshot.turnDiff.totalAdditions,
              totalDeletions: snapshot.turnDiff.totalDeletions,
              patch: snapshot.turnDiff.patch,
              coarse: snapshot.turnDiff.coarse,
              elapsedMs: snapshot.turnDiff.elapsedMs,
            };
            await withAbortSignal(this._record(sessionId, cwd, 'turn_files_changed', filesChanged), state.signal);
            throwIfAborted(state.signal);
            this._spine('turn.files_changed', filesChanged, state);
            this._emit({
              type: 'turn.files_changed',
              sessionId,
              messageId: assistantMessageId,
              data: filesChanged,
              ...filesChanged,
            });
          }
        }
      }
      state.status = 'finished';
    } catch (err) {
      if (err?.attemptWait === true) {
        state.status = 'waiting';
        state.stopReason = err.code === 'MEMDA_WAITING_APPROVAL' ? 'waiting_approval' : 'waiting_input';
        state.waitState = err.waitState || null;
      } else {
      const signalControlReason = samplingSignal?.aborted
        ? samplingSignal.reason
        : (signal?.aborted ? signal.reason : null);
      const signalControlCode = String(signalControlReason?.code || '');
      const caughtCode = String(err?.code || '');
      const sdkCancellation = err?.name === 'AbortError'
        || ['20', 'ABORT_ERR', 'ERR_ABORTED', 'ERR_CANCELED', 'ERR_CANCELLED'].includes(caughtCode);
      const controlFailure = [
        'MEMDA_DEADLINE_WRAPUP',
        'MEMDA_TURN_TIMEOUT',
        'MEMDA_TURN_DEADLINE',
      ].includes(signalControlCode)
        && (err === signalControlReason || sdkCancellation);
      const controlCode = controlFailure ? signalControlCode : caughtCode;
      const providerFailure = err === providerIterationError && !controlFailure;
      const abortCause = samplingSignal?.aborted
        ? samplingSignal.reason
        : (signal?.aborted ? signal.reason : err);
      if (providerFailure && !state.signal?.aborted && state.inFlight.length > 0) {
        // A complete tool call is already admitted. Let its bounded execution settle so
        // retry history contains the one authoritative outcome instead of cancelling an
        // uncertain side effect and inviting the model to repeat it after reconnecting.
        const settled = await this._withToolTimeoutBudgetPaused(
          state,
          () => settleWithin(state.inFlight, TOOL_ABORT_GRACE_MS),
        );
        if (!settled) this._abortTurnTools(state, abortCause);
      } else {
        this._abortTurnTools(state, abortCause);
      }
      await this._settleInterruptedTools(
        state,
        { sessionId, cwd },
        interruptionReason(err, signal, samplingSignal),
        { bestEffortObservers: controlFailure || (this.deferProviderErrors && providerFailure) },
      );
      orderToolResultsByCalls(state, state.toolCalls);
      if (samplingSignal?.aborted && samplingSignal.reason?.code === 'MEMDA_STEER_INTERRUPT') {
        state.status = 'interrupted';
        state.stopReason = 'steered';
        await this._record(sessionId, cwd, 'interrupted_turn', {
          messageId: assistantMessageId,
          reason: 'user_steering',
          partialText: state.text,
          completedToolResults: state.toolResults.length,
        });
        this._emit({ type: 'turn.interrupted', sessionId, messageId: assistantMessageId, reason: 'user_steering' });
      } else {
        state.status = 'error';
        state.failureKind = controlFailure ? 'control' : (providerFailure ? 'provider' : 'local');
        state.errorCode = controlCode;
        state.errorName = err?.name || '';
        const rawError = err?.message || String(err || 'Coding turn failed');
        state.errors.push(rawError);
        if (controlFailure) {
          // Time limits are control flow owned by TurnEngine/the orchestrator,
          // not terminal local failures. Preserve the turn and paired tool
          // evidence; the owner will neutrally settle it before retry/wrap-up.
          await this._bestEffortObserver(() => this._record(sessionId, cwd, 'control_attempt', {
            message: rawError, code: controlCode, messageId: assistantMessageId, threadId, turnId,
          }));
        } else if (providerFailure) {
          // Only errors from provider stream establishment/iteration (or an
          // explicitly typed transport failure) enter provider recovery.
          const { providerError } = decorateProviderError(err, { provider: state.provider, model: state.model });
          const friendly = providerError.userMessage || rawError;
          state.providerError = providerError;
          const localRequestInvariant = providerError.type === 'request_invariant';
          // Threaded through `state` so finalizeDeferredProviderFailure/
          // settleDeferredProviderAttempt reuse this EXACT key instead of
          // recomputing it from a possibly-redecorated `friendly` string later.
          const failureDedupeKey = this._failureDedupeKey(turnId, friendly);
          state.failureDedupeKey = failureDedupeKey;
          if (this.deferProviderErrors && !localRequestInvariant) {
            // The coding orchestrator owns the outer retry/repair budget. Persist
            // attempt evidence, but don't flash a terminal failure card while that
            // owner may still reconnect successfully.
            await this._bestEffortObserver(() => this._record(
              sessionId,
              cwd,
              'provider_attempt_error',
              { message: friendly, providerError, rawError, messageId: assistantMessageId, threadId, turnId, dedupeKey: failureDedupeKey },
            ));
            this._emit({
              type: 'provider_attempt_error',
              sessionId,
              messageId: assistantMessageId,
              threadId,
              turnId,
              message: friendly,
              rawError,
              providerError,
              dedupeKey: failureDedupeKey,
            });
          } else if (!localRequestInvariant) {
            await this._record(sessionId, cwd, 'error', { message: friendly, providerError, rawError, dedupeKey: failureDedupeKey, turnId, threadId });
            await this._laneEvent({
              name: EventName.SESSION_FAILED,
              sessionId,
              cwd,
              provider: state.provider,
              model: state.model,
              runId: assistantMessageId,
              failureClass: FailureClass.PROVIDER,
              reason: friendly,
              confidence: Confidence.HIGH,
              data: { error: friendly, providerError, rawError },
            });
            this._emit({ type: 'error', sessionId, messageId: assistantMessageId, error: friendly, providerError });
            this._spine('task_failed', {
              messageId: assistantMessageId,
              status: 'error',
              error: friendly,
              providerError,
              dedupeKey: failureDedupeKey,
              turnId,
            }, state);
          }
        } else {
          // A local transcript/snapshot/tool/runtime failure is terminal for this
          // step but must remain untyped so the outer model policy cannot retry it.
          // Preserve its original code/name as evidence and isolate all failure
          // observers so they cannot replace the root cause.
          await this._bestEffortObserver(() => this._record(sessionId, cwd, 'error', {
            message: rawError, rawError, localRuntimeError: true,
          }));
          await this._bestEffortObserver(() => this._laneEvent({
            name: EventName.SESSION_FAILED,
            sessionId,
            cwd,
            provider: state.provider,
            model: state.model,
            runId: assistantMessageId,
            failureClass: FailureClass.TOOL_RUNTIME,
            reason: rawError,
            confidence: Confidence.HIGH,
            data: { error: rawError, localRuntimeError: true },
          }));
          await this._bestEffortObserver(() => this._emit({
            type: 'error', sessionId, messageId: assistantMessageId, error: rawError, localRuntimeError: true,
          }));
          this._spine('task_failed', {
            messageId: assistantMessageId,
            status: 'error',
            error: rawError,
            localRuntimeError: true,
          }, state);
        }
      }
      }
    } finally {
      providerAbortScope.cleanup();
      toolAbortScope.cleanup();
      const deferredAttempt = state.status === 'error'
        && (state.failureKind === 'control'
          || (this.deferProviderErrors && state.failureKind === 'provider'));
      const publicStatus = deferredAttempt
        ? 'retrying'
        : (state.status === 'error'
          ? 'failed'
          : (state.status === 'interrupted' ? 'cancelled' : (state.status === 'waiting' ? 'waiting' : 'completed')));
      const observeAttempt = deferredAttempt || state.status === 'error'
        ? (observer) => this._bestEffortObserver(observer)
        : (observer) => observer();
      if (publicStatus === 'completed' && !state.reasoningObserved
          && state.reasoningState.availability === 'enabled') {
        const omittedEvent = createReasoningStateEvent({
          ...state.reasoningState,
          visibility: 'omitted',
          source: 'provider',
          evidence: 'model_step_finished',
        });
        state.reasoningState = normalizeReasoningState(omittedEvent);
        this._countReasoningVisibility(state, omittedEvent, 'model_step_finished');
        await observeAttempt(() => this._record(sessionId, cwd, 'reasoning_state', {
          ...omittedEvent.data,
          text: '',
        }));
        this._emit({ ...omittedEvent, sessionId });
        await observeAttempt(() => this._runtimeEvent(sessionId, cwd, {
          threadId, turnId, itemId: assistantMessageId, name: 'reasoning_state', status: 'completed',
          data: { availability: omittedEvent.availability, visibility: omittedEvent.visibility, evidence: omittedEvent.evidence },
        }));
      }
      await observeAttempt(() => this._runtimeItem(sessionId, cwd, {
        threadId,
        turnId,
        itemId: assistantMessageId,
        kind: 'item',
        role: 'assistant',
        status: publicStatus,
        name: 'assistant_message',
        data: { stopReason: state.stopReason, usage: state.usage },
      }));
      await observeAttempt(() => this._runtimeTurn(sessionId, cwd, {
        threadId,
        turnId,
        itemId: assistantMessageId,
        status: publicStatus,
        name: publicStatus,
        data: { stopReason: state.stopReason, usage: state.usage },
      }));
      await observeAttempt(() => this._record(sessionId, cwd, 'step_finish', {
        messageId: assistantMessageId,
        threadId,
        turnId,
        status: publicStatus,
        stopReason: state.stopReason,
        usage: state.usage,
      }));
      if (state.status !== 'error' && state.status !== 'interrupted' && state.status !== 'waiting') {
        await this._laneEvent({
          name: EventName.SESSION_FINISHED,
          sessionId,
          cwd,
          provider: state.provider,
          model: state.model,
          runId: assistantMessageId,
          confidence: Confidence.HIGH,
          data: { messageId: assistantMessageId, stopReason: state.stopReason, usage: state.usage },
        });
        this._spine('session_finished', {
          messageId: assistantMessageId,
          status: state.status,
          stopReason: state.stopReason,
          usage: state.usage,
        }, state);
      }
      await observeAttempt(() => this._emit({ type: 'step_finish', sessionId, messageId: assistantMessageId, status: publicStatus }));
      await observeAttempt(() => this._spine('model_stream_finished', {
        messageId: assistantMessageId,
        status: publicStatus,
        stopReason: state.stopReason,
        usage: state.usage,
      }, state));
      const cacheMetric = cacheMetricsFromUsage(state.usage || {});
      await observeAttempt(() => this._spine('runtime.cache', cacheMetric, state));
    }

    const {
      settledToolIds: _settledToolIds,
      _offeredToolNames: _offeredToolNames,
      _offeredTools: _offeredTools,
      toolAbortController: _toolAbortController,
      partialToolInputs: _partialToolInputs,
      _reasoningCountedSections: _reasoningCountedSections,
      ...publicState
    } = state;
    return {
      ...publicState,
      assistantMessage: assistantMessageFromResponse({
        content: state.text,
        reasoningContent: state.reasoning,
        toolCalls: state.toolCalls,
        providerHistory: state.providerHistory,
      }),
      toolResultMessage: state.toolResults.length > 0 ? toolResultMessage(state.toolResults) : null,
      hadEdit: state.hadEdit,
      verified: state.verified,
      next: state.status === 'error' ? 'stop' : state.toolResults.length > 0 ? 'continue' : 'stop',
    };
  }

  async _handleEvent(event, state, ctx) {
    if (!event || !event.type) return;
    if (event.type === 'finish' && event.data?.response) {
      const { providerHistory, raw, ...publicResponse } = event.data.response;
      if (providerHistory) state.providerHistory = providerHistory;
      // Provider replay state and raw SDK payloads are internal history, never live/transcript events — the UI already receives their safe projections.
      event = {
        ...event,
        data: { ...event.data, response: publicResponse },
      };
    }
    if (event.type === 'reasoning_delta') {
      const normalized = normalizeReasoningDelta(event, { messageId: state.messageId });
      if (normalized.redacted || normalized.visibility === 'redacted') {
        event = createReasoningStateEvent({
          availability: 'enabled', visibility: 'redacted', source: 'provider', evidence: 'provider_block',
          effort: state.reasoningState.effort, messageId: normalized.messageId, sectionId: normalized.sectionId,
        });
      } else {
        event = {
          ...event,
          ...normalized,
          data: { ...(event.data || {}), ...normalized },
        };
      }
    } else if (event.type === 'reasoning_state') {
      const normalized = normalizeReasoningStateEvent(event, {
        availability: state.reasoningState.availability,
        effort: state.reasoningState.effort,
        messageId: state.messageId,
      });
      event = { ...event, ...normalized, data: { ...(event.data || {}), ...normalized } };
    }
    await this.lifecycleRecorder?.observeProviderEvent?.(event); state.events.push(event);
    this._emit({ ...event, sessionId: ctx.sessionId });
    if (event.type === 'reasoning_state') {
      state.reasoningState = normalizeReasoningState(event, state.reasoningState);
      this._countReasoningVisibility(state, event, event.evidence);
      if (event.visibility === 'summary' || event.visibility === 'raw' || event.visibility === 'redacted') {
        state.reasoningObserved = true;
      }
      await this._runtimeEvent(ctx.sessionId, ctx.cwd, {
        threadId: state.threadId,
        turnId: state.turnId,
        itemId: state.messageId,
        name: 'reasoning_state',
        status: 'streaming',
        data: { availability: event.availability, visibility: event.visibility, evidence: event.evidence },
      });
      await this._record(ctx.sessionId, ctx.cwd, 'reasoning_state', {
        ...event.data,
        text: '',
        redacted: event.visibility === 'redacted',
      });
      return;
    }
    if (event.type === 'text_delta') {
      const text = textFromContent(event.data?.text ?? event.text ?? event.delta ?? '');
      if (!text) return;
      if (!state._firstDeltaSeen) {
        state._firstDeltaSeen = true;
        this._spine('model_stream_first_delta', { messageId: state.messageId, kind: 'text' }, state);
      }
      state.text += text;
      await this._runtimeEvent(ctx.sessionId, ctx.cwd, {
        threadId: state.threadId,
        turnId: state.turnId,
        itemId: state.messageId,
        name: 'text_delta',
        status: 'streaming',
        data: { bytes: Buffer.byteLength(text), chars: text.length },
      });
      await this._record(ctx.sessionId, ctx.cwd, 'text', { text, messageId: state.messageId, partId: event.partId || newId('text') });
      return;
    }
    if (event.type === 'reasoning_delta') {
      const text = textFromContent(event.text ?? event.data?.text ?? event.delta ?? '');
      if (!text) return;
      state.reasoningObserved = true;
      state.reasoningState = normalizeReasoningState({
        availability: state.reasoningState.availability === 'unknown' ? 'enabled' : state.reasoningState.availability,
        visibility: event.visibility,
        effort: state.reasoningState.effort,
        source: event.visibility === 'unknown' ? 'legacy' : 'provider',
        messageId: event.messageId || state.messageId,
        sectionId: event.sectionId,
      });
      this._countReasoningVisibility(state, event, event.sectionId || event.partId);
      if (!state._firstDeltaSeen) {
        state._firstDeltaSeen = true;
        this._spine('model_stream_first_delta', { messageId: state.messageId, kind: 'reasoning' }, state);
      }
      state.reasoning += text;
      await this._runtimeEvent(ctx.sessionId, ctx.cwd, {
        threadId: state.threadId,
        turnId: state.turnId,
        itemId: state.messageId,
        name: 'reasoning_delta',
        status: 'streaming',
        data: { bytes: Buffer.byteLength(text), chars: text.length, visibility: event.visibility },
      });
      await this._record(ctx.sessionId, ctx.cwd, 'reasoning', {
        text,
        availability: state.reasoningState.availability,
        visibility: event.visibility,
        evidence: 'provider_block',
        messageId: event.messageId || state.messageId,
        sectionId: event.sectionId || event.partId || newId('reasoning'),
        partId: event.partId || event.sectionId || newId('reasoning'),
      });
      return;
    }
    if (event.type === 'tool_input_delta') {
      const toolCallId = String(event.toolCallId || event.data?.toolCallId || event.data?.id || '');
      if (toolCallId) {
        const prior = state.partialToolInputs.get(toolCallId) || { id: toolCallId, name: '' , input: '' };
        prior.name = String(event.name || event.toolName || event.data?.name || prior.name || '');
        prior.input += String(event.data?.delta ?? event.delta ?? '');
        state.partialToolInputs.set(toolCallId, prior);
      }
      await this._record(ctx.sessionId, ctx.cwd, 'tool', {
        state: 'input_delta',
        toolCallId: event.toolCallId,
        delta: event.data?.delta ?? event.delta ?? '',
      });
      return;
    }
    if (event.type === 'tool_call') {
      const call = normalizeToolCall(event.data || event);
      state.partialToolInputs.delete(String(call.id));
      state.toolCalls.push(call);
      await this._record(ctx.sessionId, ctx.cwd, 'tool', {
        state: 'pending',
        toolCallId: call.id,
        name: call.name,
        input: call.input,
      });
      if (!state._offeredToolNames.has(call.name)) {
        await this._runTool(call, state, ctx);
        return;
      }
      if (this.inStreamTools && this.toolExecutor) {
        this._pauseForActiveTool(state);
        state.inFlight.push(
          this._dispatchWithLock(call, state, ctx)
            .finally(() => this._resumeAfterActiveTool(state)),
        );
      }
      return;
    }
    if (event.type === 'finish') {
      const data = event.data || {};
      state.stopReason = data.stopReason || data.response?.stopReason || '';
      const providerUsage = data.usage || data.response?.usage || null;
      if (providerUsage) {
        state.usage = providerUsage;
        state.usageProvided = true;
      }
      if (data.model) state.model = data.model; if (data.provider) state.provider = data.provider;
      if (data.response?.reasoningEffortApplied !== undefined) state.reasoningEffortApplied = data.response.reasoningEffortApplied;
      if (data.response) state.reasoningDegraded = data.response.reasoningDegraded || null;
      if (data.response?.textToolCallFormat) {
        state.textToolCallFormat = data.response.textToolCallFormat;
        state.recoveredTextToolCalls = data.response.recoveredTextToolCalls || [];
        state.droppedTextToolCalls = data.response.droppedTextToolCalls || [];
        state.incompleteTextToolCallMarkup = Boolean(data.response.incompleteTextToolCallMarkup);
      }
      await this._recoverTextToolCalls(state, ctx);
    }
  }

  async _recoverTextToolCalls(state, ctx) {
    const recovered = recoverAllowedTextToolCalls({
      content: state.text,
      toolCalls: state.toolCalls,
      stopReason: state.stopReason,
      usage: state.usage,
      model: state.model,
      provider: state.provider,
    }, ctx.tools || []);
    if (!recovered.textToolCallFormat) {
      if (state.textToolCallFormat) {
        await this._record(ctx.sessionId, ctx.cwd, 'text_tool_call_recovery', {
          format: state.textToolCallFormat,
          recovered: (state.recoveredTextToolCalls || []).map((call) => ({ id: call.id, name: call.name })),
          dropped: (state.droppedTextToolCalls || []).map((call) => ({ id: call.id, name: call.name })),
        });
      }
      return;
    }

    const seenIds = new Set(state.toolCalls.map((call) => String(call.id)));
    state.text = textFromContent(recovered.content || '');
    const recoveredCalls = (recovered.recoveredTextToolCalls || []).map(normalizeToolCall)
      .filter((call) => {
        const id = String(call.id || '');
        if (!id || seenIds.has(id)) return false;
        seenIds.add(id);
        return true;
      });
    state.toolCalls.push(...recoveredCalls);
    await this._record(ctx.sessionId, ctx.cwd, 'text_tool_call_recovery', {
      format: recovered.textToolCallFormat,
      recovered: (recovered.recoveredTextToolCalls || []).map((call) => ({ id: call.id, name: call.name })),
      dropped: (recovered.droppedTextToolCalls || []).map((call) => ({ id: call.id, name: call.name })),
    });
    this._emit({
      type: 'text_tool_call_recovery',
      sessionId: ctx.sessionId,
      format: recovered.textToolCallFormat,
      recovered: recovered.recoveredTextToolCalls || [],
      dropped: recovered.droppedTextToolCalls || [],
    });
    for (const call of recoveredCalls) {
      await this._record(ctx.sessionId, ctx.cwd, 'tool', {
        state: 'pending',
        toolCallId: call.id,
        name: call.name,
        input: call.input,
        recoveredFromText: recovered.textToolCallFormat,
      });
    }
  }
// @a4-epilogue-begin
}, {
  proto: [
    '_transitionPermissionPark', 'getPermissionParkStats', '_bestEffortObserver', '_deferredAttemptKey',
    '_failureDedupeKey', '_deferredProjectionProgress', '_completeDeferredProjection',
    '_completeDeferredLifecycle', '_spineProjection', 'settleDeferredProviderAttempt',
    'deferredErrorProjectionCompleted', 'finalizeDeferredProviderFailure', 'runTurn', '_handleEvent',
    '_recoverTextToolCalls',
  ],
  static: [],
  after: { proto: ['_laneEvent', '_emit', '_countReasoningVisibility', '_spine'], static: [] },
});
}; // @a4-epilogue-end
