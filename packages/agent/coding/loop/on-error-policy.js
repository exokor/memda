'use strict';

// Extracted verbatim from coding-orchestrator.js's
// `runAgentLoopInternal` — this was the inline `turnEngine.policy.onError`
// handler assigned just before the `turnEngine.runLoop({ ... })` call. It is
// invoked by TurnEngine.runLoop's internal `recover()` on every step failure,
// strictly sequentially with `runStep` (never concurrently — TurnEngine's
// loop is a single `for` with `await`). No statement was reordered and no
// local was renamed; every bare reference to one of the names below became
// `ctx.<name>` via an AST-based codemod (acorn, free-variable analysis; see
// packages/agent/coding/loop/finalize-legacy-exchange.js for the same free-variable
// technique in slice 1).
//
// Mutable fields are plain data on ctx. retryRuntime receives that same ctx
// explicitly whenever it needs to update failure evidence or terminal state;
// the caller commits only changed fields through an explicit patch.
async function onErrorPhase(ctx, { error, turnIndex }) {
      if (error?.providerError && error?.turn) ctx.retryRuntime.retryState.lastProviderFailures.set(turnIndex, error);
      const timeLimitCode = String(
        error?.providerError?.channelCode || error?.code || error?.localErrorCode || '',
      );
      const engineTimeControl = error?.turn?.failureKind === 'control'
        || (!error?.turn && ctx.isTurnEngineTimeControl(error));
      if (ctx.deferInteractiveWait
          && (timeLimitCode === 'MEMDA_WAITING_APPROVAL' || timeLimitCode === 'MEMDA_WAITING_INPUT')) {
        ctx.streamStatus = 'waiting';
        ctx.streamStopReason = timeLimitCode === 'MEMDA_WAITING_APPROVAL'
          ? 'waiting_approval'
          : 'waiting_input';
        return { action: 'stop', reason: ctx.streamStopReason };
      }
      if (engineTimeControl && timeLimitCode === 'MEMDA_DEADLINE_WRAPUP') {
        ctx.runBudgetController.reset('consecutiveStepCeilings');
        if (error?.turn) ctx.retryRuntime.recordFailedTurnEvidence(ctx, error.turn, turnIndex);
        ctx.retryRuntime.requestDeadlineWrapup(ctx, turnIndex, Math.max(0, ctx.deadline - Date.now()));
        return ctx.retryRuntime.scheduleStepRetry(error, {
          turnIndex,
          message: 'Deadline reserve reached — starting the final wrap-up turn',
          channel: 'deadline_wrapup',
          attempt: 1,
          delayMs: 0,
          repair: 'graceful_wrapup',
        }, { delayMs: 0, reason: 'deadline_wrapup' });
      }
      if (engineTimeControl && timeLimitCode === 'MEMDA_TURN_TIMEOUT') {
        ctx.runBudgetController.increment('consecutiveStepCeilings');
        if (error?.turn) ctx.retryRuntime.recordFailedTurnEvidence(ctx, error.turn, turnIndex);
        if (ctx.runBudgetController.get('consecutiveStepCeilings') === 1) {
          ctx.messages.push({
            role: 'user',
            content: '[System: the previous step exceeded its time budget — proceed in smaller steps]',
          });
          return ctx.retryRuntime.scheduleStepRetry(error, {
            turnIndex,
            message: 'Step time budget reached — retrying once with smaller steps',
            channel: 'step_ceiling',
            attempt: 1,
            delayMs: 0,
            repair: 'smaller_steps',
          }, { delayMs: 0, reason: 'step_ceiling' });
        }
        await ctx.retryRuntime.replayDeferredProviderLifecycle(
          () => ctx.processor.settleDeferredProviderAttempt(error?.turn, { outcome: 'step_ceiling' }),
        );
        ctx.streamStatus = 'stopped_early';
        ctx.streamStopReason = 'step_ceiling';
        return { action: 'stop', reason: 'step_ceiling' };
      }
      if (engineTimeControl && timeLimitCode === 'MEMDA_TURN_DEADLINE') {
        if (error?.turn) {
          ctx.retryRuntime.recordFailedTurnEvidence(ctx, error.turn, turnIndex);
          await ctx.retryRuntime.replayDeferredProviderLifecycle(
            () => ctx.processor.settleDeferredProviderAttempt(error.turn, { outcome: 'deadline' }),
          );
        }
        ctx.streamStatus = 'stopped_early';
        ctx.streamStopReason = 'deadline';
        return { action: 'stop', reason: 'deadline' };
      }
      // StreamProcessor provenance is authoritative. A local transcript,
      // snapshot, tool, or runtime error may coincidentally carry an HTTP-like
      // status or transport-like code; never route it through provider retry.
      if (error?.localRuntimeError === true || error?.turn?.failureKind === 'local') {
        return ctx.retryRuntime.stopForTurnError(ctx, error, 'internal_error', 'Local coding runtime failed');
      }
      const legacyChannel = ctx.classifyProviderErrorChannel(error);
      const channel = ctx.classifyRequestError(error);
      ctx.runBudgetController.reset('consecutiveStepCeilings');

      if (channel === ctx.REQUEST_ERROR_CHANNELS.CANCELLATION || legacyChannel === 'fatal_config') {
        return ctx.retryRuntime.stopForTurnError(ctx, error, channel, 'Coding turn failed');
      }

      if (channel === ctx.REQUEST_ERROR_CHANNELS.REQUEST_INVARIANT) {
        if (error?.providerError?.responseInvariant === true) {
          return ctx.retryRuntime.stopForTurnError(ctx, error, 'response_validation_failed', 'Provider returned an invalid tool response');
        }
        if (error?.requestValidation?.fingerprint) {
          return ctx.retryRuntime.stopForTurnError(ctx, error, 'request_validation_failed', error.requestValidation.userMessage);
        }
        const attempted = ctx.retryRuntime.requestInvariantBreaker.attempt(error, {
          provider: ctx.llm.type,
          modelFamily: ctx.modelId,
          turnIndex,
        }, () => {
          const pairNormalized = ctx.repairProviderToolPairing(structuredClone(ctx.messages));
          const normalized = ctx.toWireMessages(pairNormalized, {
            provider: ctx.llm.type,
            model: ctx.modelId,
          });
          ctx.assertWireMessages(normalized, { provider: ctx.llm.type, model: ctx.modelId });
          ctx.assertToolPairing(normalized, { strict: true, provider: ctx.llm.type, model: ctx.modelId });
          return normalized;
        });
        if (!attempted.ok) {
          const validation = attempted.error || ctx.requestInvariantFailure(error, {
            provider: ctx.llm.type, modelFamily: ctx.modelId, turnIndex,
          });
          const wrapped = new Error(validation.userMessage);
          wrapped.code = validation.code;
          wrapped.status = 400;
          wrapped.turn = error?.turn || null;
          wrapped.requestValidation = validation;
          wrapped.providerError = {
            ...(error?.providerError || {}),
            type: ctx.REQUEST_ERROR_CHANNELS.REQUEST_INVARIANT,
            requestValidation: validation,
            providerCalled: false,
            toolExecutionAllowed: false,
            compactionAllowed: false,
            retryAllowed: false,
            diagnosticId: validation.diagnosticId,
            fingerprint: validation.fingerprint,
          };
          if (wrapped.turn) wrapped.turn = { ...wrapped.turn, providerError: wrapped.providerError };
          return ctx.retryRuntime.stopForTurnError(ctx, wrapped, 'request_validation_failed', validation.userMessage);
        }
        ctx.retryRuntime.retryState.invariantNormalizationAuthorizations.set(turnIndex, attempted.fingerprint);
        return ctx.retryRuntime.scheduleStepRetry(error, {
          turnIndex,
          message: 'Normalized invalid provider request locally — retrying once',
          channel,
          attempt: 1,
          repair: 'deterministic_normalization',
        }, { delayMs: 0, reason: channel });
      }

      if (channel === ctx.REQUEST_ERROR_CHANNELS.CONTEXT_OVERFLOW) {
        if (ctx.retryRuntime.retryState.overflowRepaired) {
          return ctx.retryRuntime.stopForTurnError(ctx, error, 'overflow_after_compaction', 'Context overflow persisted after compaction');
        }
        ctx.retryRuntime.retryState.overflowRepaired = true;
        let compacted;
        try {
          compacted = await ctx.runCompactionTransaction({
            messages: ctx.messages,
            compactionService: ctx.compactionService,
            sessionId: ctx.sid,
            cwd: ctx.resolvedCwd,
            reason: 'context_overflow',
            transcript: ctx.transcript,
            durability: ctx.opts.compactionDurability || '',
            sessionMemory: ctx.opts.sessionMemory,
            signal: ctx.externalSignal,
            state: ctx.retryRuntime.invalidCompactionState,
            generation: ctx.opts.currentContextSnapshot?.compactionGeneration
              ?? ctx.opts.contextSnapshot?.compactionGeneration
              ?? ctx.opts.compactionGeneration
              ?? 0,
            sourceSnapshotId: ctx.opts.currentContextSnapshot?.snapshotId
              || ctx.opts.contextSnapshot?.snapshotId
              || '',
            provider: ctx.llm,
            model: ctx.modelId,
            trace: ctx.opts.compactionTrace || null,
            journal: {
              brain: ctx.opts.brain || null,
              dispatcher: ctx.opts.journalDispatcher || null,
              runId: ctx.opts._journalRunId || ctx.sid,
              sessionId: ctx.opts._journalSessionId || ctx.sid,
              repoKey: ctx.opts._journalRepoKey || ctx.opts.repoKey || ctx.resolvedCwd,
            },
            onLifecycle: (lifecycle) => ctx.events?.emit?.('context.compaction_lifecycle', { sessionId: ctx.sid, ...lifecycle }),
            prepareOptions: {
              tailMode: 'continue',
              grounding: ctx.extractGroundingForCompaction(ctx.systemPrompt),
              planSnapshot: ctx.sessionPlan,
              enforceShrinkGuard: true,
              state: ctx.retryRuntime.invalidCompactionState,
            },
          });
        } catch (compactionError) {
          return ctx.retryRuntime.stopForTurnError(ctx, error, 'overflow_compaction_failed', 'Context overflow could not be compacted', compactionError);
        }
        if (!compacted?.compacted || !Array.isArray(compacted.messages)) {
          const failure = compacted?.message ? new Error(compacted.message) : null;
          return ctx.retryRuntime.stopForTurnError(ctx, error, 'overflow_compaction_failed', 'Context overflow could not be compacted', failure);
        }
        ctx.retryRuntime.retryState.requestModes.set(turnIndex, 'sanitize_lint');
        return ctx.retryRuntime.scheduleStepRetry(error, {
          turnIndex, message: 'Context overflow repaired — continuing from compacted history',
          channel, attempt: 1, repair: 'continue_compaction',
        });
      }

      if (channel === ctx.REQUEST_ERROR_CHANNELS.REMOTE_PROVIDER_INVALID
          || channel === ctx.REQUEST_ERROR_CHANNELS.REQUEST_COMPATIBILITY) {
        if (String(ctx.llm.type || '').toLowerCase() === 'anthropic'
            && ctx.isAllowlistedAnthropicSamplingCompatibilityError(error, {
              provider: ctx.llm.type,
              model: ctx.modelId,
            })
            && !ctx.retryRuntime.retryState.samplingRepairAttempted) {
          ctx.retryRuntime.retryState.samplingRepairAttempted = true;
          ctx.retryRuntime.retryState.requestModes.set(turnIndex, 'sampling_sanitize_lint');
          return ctx.retryRuntime.scheduleStepRetry(error, {
            turnIndex,
            message: 'Repairing unsupported sampling parameters…',
            channel: ctx.REQUEST_ERROR_CHANNELS.REQUEST_COMPATIBILITY,
            attempt: 1,
            repair: 'sampling_params',
          });
        }
        return ctx.retryRuntime.stopForTurnError(ctx, error, 'remote_provider_invalid', 'Provider rejected the request');
      }

      if (!ctx.isTypedProviderOrTransportFailure(error)) {
        return ctx.retryRuntime.stopForTurnError(ctx, error, 'internal_error', 'Local coding runtime failed');
      }

      const stepUsed = ctx.retryRuntime.retryState.stepRetries.get(turnIndex) || 0;
      const stepExhausted = stepUsed >= ctx.retryRuntime.retryBudgets.stepMax;
      const runExhausted = ctx.retryRuntime.retryState.runRetries >= ctx.retryRuntime.retryBudgets.runMax;
      if (stepExhausted && runExhausted) {
        return ctx.retryRuntime.stopForTurnError(ctx, error, 'retry_budget_exhausted', 'Provider retry budget exhausted');
      }
      if (legacyChannel === 'provider_deadline') {
        const currentDeadline = Number(
          ctx.retryRuntime.retryState.providerTimeouts.get(turnIndex)
          ?? ctx.opts.providerRequestTimeoutMs
          ?? ctx.processor.transportBounds?.requestDeadlineMs,
        );
        const deadlineCap = Number(ctx.processor.transportBounds?.requestDeadlineMs);
        const nextDeadline = Math.min(currentDeadline * 2, deadlineCap);
        if (ctx.retryRuntime.retryState.providerDeadlineRetried.has(turnIndex)
            || !Number.isFinite(nextDeadline)
            || nextDeadline <= currentDeadline) {
          return ctx.retryRuntime.stopForTurnError(
            ctx, error,
            'provider_deadline',
            'Provider request deadline reached; continue the run or switch provider/model',
          );
        }
        ctx.retryRuntime.retryState.providerDeadlineRetried.add(turnIndex);
        ctx.retryRuntime.retryState.providerTimeouts.set(turnIndex, nextDeadline);
        const deadlineAttempt = stepUsed + 1;
        ctx.retryRuntime.retryState.stepRetries.set(turnIndex, deadlineAttempt);
        ctx.retryRuntime.retryState.runRetries += 1;
        return ctx.retryRuntime.scheduleStepRetry(error, {
          turnIndex,
          message: `Provider request timed out — retrying once with a larger ${nextDeadline}ms deadline`,
          channel,
          attempt: deadlineAttempt,
          delayMs: 0,
          deadlineMs: nextDeadline,
        }, { delayMs: 0, reason: channel });
      }
      const attempt = stepUsed + 1;
      ctx.retryRuntime.retryState.stepRetries.set(turnIndex, attempt);
      ctx.retryRuntime.retryState.runRetries += 1;
      const delayMs = ctx.opts.retryDelayMs != null
        ? Math.max(0, Number(ctx.opts.retryDelayMs) || 0)
        : ctx.outerRetryDelay(error, stepUsed, { random: ctx.opts.retryRandom || Math.random });
      return ctx.retryRuntime.scheduleStepRetry(error, {
        turnIndex,
        message: `Reconnecting… ${attempt}/${Math.max(ctx.retryRuntime.retryBudgets.stepMax, attempt)} (provider ${ctx.retryRuntime.retryProviderLabel(error)})`,
        channel,
        attempt,
        delayMs,
      }, { delayMs, reason: channel });
    }

module.exports = { onErrorPhase };
