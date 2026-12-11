'use strict';

const { sampleCodingStep } = require('./sample-step');
const { applySamplingResult } = require('./apply-sampling-result');
const { samplingFollowUpFor } = require('../../runtime/agent-run-authority');

// TurnEngine invokes this phase sequentially: a step and its paired recovery
// settle before another step begins. The composition root supplies a plain-data
// phase context plus named services; changed mutable fields are committed through
// an explicit patch after this function returns. No getter/setter aliases are
// permitted. Sampling has its own immutable StepContext, applySamplingResult owns
// provider facts, and runAccounting owns cumulative usage/cost state.
async function runStepPhase(ctx, { turnIndex, control, signal: stepSignal, deadlineMs: stepDeadlineMs, timeoutBudget }) {
      const continueWithBudget = (result, reason, remainingWork = []) => control.continue(result, {
        reason,
        remainingWork,
        budgetRevision: ctx.runBudgetController?.snapshot?.().revision,
      });
      const preProviderBudgetKey = `orchestrator-pre-provider:${turnIndex}`;
      let preProviderBudgetPaused = timeoutBudget?.pause?.(preProviderBudgetKey) === true;
      const awaitLocalPreProvider = async (promise) => {
        try {
          return await ctx.withAbortSignal(promise, stepSignal);
        } catch (error) {
          if (!ctx.isTurnEngineTimeControl(error) && error && typeof error === 'object') {
            error.localRuntimeError = true;
          }
          throw error;
        }
      };
      ctx.throwIfExternalAbort();
      if (ctx.opts.inputQueue?.hasPending) {
        const drained = await awaitLocalPreProvider(ctx.drainInputQueueIntoMessages(ctx.opts.inputQueue, ctx.messages, {
          hooks: ctx.hookRegistry,
          sessionId: ctx.sid,
          cwd: ctx.resolvedCwd,
          mode: ctx.opts.mode || 'build',
        }));
        if (drained.injected) {
          ctx.emitProgress({
            phase: ctx.opts.mode || 'executing',
            step: turnIndex,
            message: `Injected ${drained.injected} queued user update(s)`,
          });
        }
        if (drained.stopRequested) {
          ctx.streamStatus = 'error';
          ctx.streamErrors.push('Stopped by queued user request');
          ctx.finalOutput += '\n[Stopped by user]';
          ctx.finalAnswerHarnessAppended = true;
          return control.stop();
        }
      }
      const remaining = stepDeadlineMs - Date.now();
      if (remaining <= 0) {
        ctx.streamStatus = 'stopped_early';
        ctx.streamStopReason = 'deadline';
        return control.stop(null, 'deadline');
      }
      if (!ctx.deadlineWrapupRequested
          && ctx.deadlineWrapupReserveMs > 0
          && remaining <= ctx.deadlineWrapupReserveMs) {
        ctx.retryRuntime.requestDeadlineWrapup(ctx, turnIndex, remaining);
      }
      // Compact-and-continue: if we're at the budget edge but still making progress,
      // extend the turn budget (+ nudge to land the edit) BEFORE tools get stripped
      // below, instead of forcing the model into a tool-less "summarize what's left".
      ctx.tryExtendInteractiveTurnBudget(turnIndex);
      ctx.emitProgress({
        phase: ctx.opts.mode || 'executing',
        step: turnIndex,
        message: Number.isFinite(ctx.turns)
          ? `Stream turn ${turnIndex + 1}/${ctx.turns}...`
          : `Stream turn ${turnIndex + 1}...`,
      });
      let turn;
      let toolsForTurn = [];
      {
        // No tools on the reserved wrap-up round (turnIndex >= stripAt — one round
        // AFTER `usable` full tool turns), and none on the
        // completion-report round (the model must answer, not start new work).
        const acct = ctx.turnAccounting();
        const atFinalBudgetedRound = turnIndex >= acct.stripAt;
        toolsForTurn = (atFinalBudgetedRound || ctx.completionReportRequested || ctx.deadlineWrapupRequested)
          ? []
          : await awaitLocalPreProvider(ctx.toolRegistry.getDefinitions({
            provider: ctx.llm.type,
            model: ctx.modelId,
            mode: ctx.opts.mode,
            runtimeMode: ctx.runtimeMode.id,
            cwd: ctx.resolvedCwd,
            promptCapabilities: ctx.promptCapabilities,
          }));
        // Graceful wrap-up: tools are being stripped because we hit
        // the run's real ceiling (not the separate one-shot completion-report
        // round) — inject the max-steps guidance once so the model summarizes
        // progress, runs the cheapest verification, and gives a final answer
        // with a remaining-work list instead of just losing its tools mid-plan.
        if (atFinalBudgetedRound && !ctx.completionReportRequested && !ctx.maxStepsWrapupInjected) {
          ctx.maxStepsWrapupInjected = true;
          const wrapupText = ctx.loadCodingPromptText('max-steps.txt');
          if (wrapupText) {
            const directive = `[System: ${wrapupText}]`;
            const lastMsg = ctx.messages[ctx.messages.length - 1];
            if (lastMsg && Array.isArray(lastMsg.content)) {
              lastMsg.content.push({ type: 'text', text: directive });
            } else if (lastMsg && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
              lastMsg.content += '\n\n' + directive;
            } else {
              ctx.messages.push({ role: 'user', content: directive });
            }
          }
        }
        // Turn-budget visibility: the wrap-up injection above
        // only fires once, on the final round. This fires every turn a finite turn
        // budget or wall-clock deadline is in play, so the model always knows where
        // it stands — mirrors codex surfacing its token budget as numbers each
        // auto-continued turn. Appended at the tail only (never rewrites earlier
        // messages, never touches systemPrompt) to stay cache-safe; a stale fragment
        // from a prior turn is left sitting in history, same as codex.
        // `turns` is passed through `acct.usable` so "Turn N of M" counts
        // USABLE tool turns, not the reserved round. On the reserved round itself the
        // fragment is suppressed — max-steps.txt already owns that round's messaging,
        // and "turn usable+1 of usable" would read as a contradiction. Only suppressed
        // when the reserve is actually on (flag off keeps the exact prior behavior,
        // where the fragment did fire on the final/only-stripped round).
        const suppressBudgetFragment = ctx.wrapupReserveEnabled && atFinalBudgetedRound;
        if (process.env.MEMDA_TURN_BUDGET_PROMPT !== '0' && !suppressBudgetFragment) {
          const budgetText = ctx.formatTurnBudgetForPrompt({
            turnIndex,
            turns: acct.usable,
            deadlineMs: Number.isFinite(ctx.deadline) ? ctx.deadline : null,
            reserveFollows: ctx.wrapupReserveEnabled,
          });
          if (budgetText) {
            const directive = `[System: ${budgetText}]`;
            const lastMsg = ctx.messages[ctx.messages.length - 1];
            if (lastMsg && Array.isArray(lastMsg.content)) {
              lastMsg.content.push({ type: 'text', text: directive });
            } else if (lastMsg && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
              lastMsg.content += '\n\n' + directive;
            } else {
              ctx.messages.push({ role: 'user', content: directive });
            }
          }
        }
        const llmCtx = { params: ctx.createInitialLlmParams(ctx.opts, ctx.codingMaxTokens()), system: ctx.systemPrompt, cwd: ctx.resolvedCwd,
          provider: ctx.llm.type, model: ctx.modelId, mode: ctx.opts.mode, runtimeMode: ctx.runtimeMode.id, claudeMd: ctx.opts.claudeMd, log: {},
          toolsAvailable: toolsForTurn.length > 0, promptCapabilities: ctx.promptCapabilities, promptManifest: ctx.promptManifest };
        ctx.llmCtxRef.current = llmCtx;
        await awaitLocalPreProvider(ctx.mw.run('llm.before', llmCtx));
        const invariantNormalizationFingerprint = ctx.retryRuntime.retryState.invariantNormalizationAuthorizations.get(turnIndex) || '';
        const compactionResult = invariantNormalizationFingerprint ? null : await awaitLocalPreProvider(ctx.maybeCompactCodingContext({
          messages: ctx.messages,
          compactionService: ctx.compactionService,
          systemPrompt: llmCtx.system,
          sessionId: ctx.sid,
          cwd: ctx.resolvedCwd,
          transcript: ctx.transcript,
          events: ctx.events,
          emitProgress: ctx.emitProgress,
          mode: ctx.opts.mode || 'executing',
          step: turnIndex,
          sessionMemory: ctx.opts.sessionMemory,
          userHooks: ctx.userHooks,
          reason: 'token_pressure',
          actualInputTokens: ctx.runAccounting.contextOccupancy(),
          tools: toolsForTurn,
          planSnapshot: ctx.sessionPlan,
          opts: ctx.opts,
        }));
        if (compactionResult?.status === 'failed'
          && compactionResult?.code !== 'COMPACTION_NOT_NEEDED') {
          const message = compactionResult.message || 'Context compaction could not safely prepare the provider request.';
          ctx.streamStatus = 'error';
          ctx.streamStopReason = compactionResult.code;
          ctx.streamErrors.push(message);
          ctx.finalOutput = `${ctx.finalOutput}${ctx.finalOutput ? '\n\n' : ''}${message}`;
          ctx.finalAnswerHarnessAppended = true;
          return control.stop({
            status: 'error',
            stopReason: compactionResult.code,
            text: message,
            errors: [message],
          }, compactionResult.code);
        }
        ctx.compactNoProgressState(turnIndex, 'token_pressure');
        const requestKeepAlive = llmCtx.params.keepAlive ?? ctx.ollamaKeepAliveForRun(ctx.opts);
        const llmStartedAt = Date.now();
        const steeringAbort = new AbortController();
        const deadlineWrapupAbort = new AbortController();
        let deadlineWrapupTimer = null;
        if (!ctx.deadlineWrapupRequested && ctx.deadlineWrapupReserveMs > 0) {
          const untilWrapupMs = ctx.resolveDeadlineWrapupDelayMs({
            deadlineMs: stepDeadlineMs,
            nowMs: Date.now(),
            reserveMs: ctx.deadlineWrapupReserveMs,
            injectedDelayMs: ctx.opts._deadlineWrapupDelayMs,
          });
          deadlineWrapupTimer = ctx.createSuspensionAwareTimer({
            delayMs: untilWrapupMs,
            // The wrap-up reserve is a wall-clock run deadline. It must keep
            // ticking during provider generation instead of sharing the
            // generation budget's suspension state.
            callback: () => {
            const error = new Error('Deadline wrap-up reserve reached');
            error.code = 'MEMDA_DEADLINE_WRAPUP';
            deadlineWrapupAbort.abort(error);
            },
          });
        }
        const samplingSignal = typeof AbortSignal.any === 'function'
          ? AbortSignal.any([stepSignal, steeringAbort.signal, deadlineWrapupAbort.signal])
          : stepSignal;
        const removeSteeringListener = ctx.opts.inputQueue?.onPush?.((item) => {
          if (item?.source !== 'interject' || steeringAbort.signal.aborted) return;
          const error = new Error('Sampling interrupted by user steering');
          error.code = 'MEMDA_STEER_INTERRUPT';
          steeringAbort.abort(error);
        }) || (() => {});
        try {
          // Repair directives are one-shot transforms, never message-array
          // snapshots. Apply them only now, after queued input was drained and
          // automatic compaction completed, so the retry always sends the
          // current canonical history.
          const requestMode = ctx.retryRuntime.retryState.requestModes.get(turnIndex) || '';
          ctx.retryRuntime.retryState.requestModes.delete(turnIndex);
          let requestMessages = ctx.messages;
          if (invariantNormalizationFingerprint) {
            ctx.retryRuntime.retryState.invariantNormalizationAuthorizations.delete(turnIndex);
            try {
              const pairNormalized = ctx.repairProviderToolPairing(structuredClone(ctx.messages));
              requestMessages = ctx.toWireMessages(pairNormalized, { provider: ctx.llm.type, model: ctx.modelId });
              ctx.assertWireMessages(requestMessages, { provider: ctx.llm.type, model: ctx.modelId });
              ctx.assertToolPairing(requestMessages, { strict: true, provider: ctx.llm.type, model: ctx.modelId });
            } catch (requestError) {
              const repeated = ctx.retryRuntime.requestInvariantBreaker.trip(
                invariantNormalizationFingerprint,
                requestError,
                { provider: ctx.llm.type, modelFamily: ctx.modelId, turnIndex },
              );
              const validation = repeated.error;
              const wrapped = ctx.retryRuntime.typedRequestLintError(requestError, turnIndex);
              wrapped.requestValidation = validation;
              wrapped.providerError = {
                ...(wrapped.providerError || {}),
                type: ctx.REQUEST_ERROR_CHANNELS.REQUEST_INVARIANT,
                requestValidation: validation,
                providerCalled: false,
                toolExecutionAllowed: false,
                compactionAllowed: false,
                retryAllowed: false,
                diagnosticId: validation.diagnosticId,
                fingerprint: validation.fingerprint,
              };
              delete wrapped.providerError.repairError;
              if (wrapped.turn) {
                wrapped.turn = { ...wrapped.turn, providerError: wrapped.providerError };
              }
              throw wrapped;
            }
          } else if (requestMode) {
            try {
              requestMessages = ctx.toWireMessages(ctx.messages, { provider: ctx.llm.type, model: ctx.modelId });
              ctx.assertWireMessages(requestMessages, { provider: ctx.llm.type, model: ctx.modelId });
              // Every repair rung includes full request lint. In particular,
              // sanitize_lint must catch a known bad pair locally instead of
              // spending a second deterministic provider round-trip.
              ctx.assertToolPairing(requestMessages, { strict: true, provider: ctx.llm.type, model: ctx.modelId });
            } catch (requestError) {
              throw ctx.retryRuntime.typedRequestLintError(requestError, turnIndex);
            }
          }
          // StreamProcessor synchronously claims its own non-generation pause
          // before its first await. Invoke it first, then release this
          // orchestrator pre-provider key so only iterator.next() generation
          // waits consume the per-step ceiling.
          const pendingTurn = sampleCodingStep(ctx, {
            sessionId: ctx.sid,
            cwd: ctx.resolvedCwd,
            system: llmCtx.system,
            cacheStableSystem: llmCtx.system.startsWith(ctx.cacheStableSystem) ? ctx.cacheStableSystem : '',
            messages: requestMessages,
            tools: toolsForTurn,
            signal: stepSignal,
            samplingSignal,
            maxTokens: llmCtx.params.maxTokens,
            temperature: ctx.retryRuntime.retryState.samplingRepairAttempted
              ? undefined
              : llmCtx.params.temperature,
            thinking: llmCtx.params.thinking,
            reasoningEffort: llmCtx.params.reasoningEffort,
            options: llmCtx.params.options,
            keepAlive: requestKeepAlive,
            promptCache: true,
            providerTimeoutMs: ctx.processor.transportBounds?.mode === 'blocking'
              ? (ctx.retryRuntime.retryState.providerTimeouts.get(turnIndex) ?? ctx.opts.providerRequestTimeoutMs ?? null)
              : null,
            timeoutBudget,
          }, {
            mode: 'coding',
            turnIndex,
            runtimeMode: ctx.runtimeMode.id,
          });
          if (preProviderBudgetPaused) {
            timeoutBudget?.resume?.(preProviderBudgetKey);
            preProviderBudgetPaused = false;
          }
          turn = await ctx.withAbortSignal(pendingTurn, stepSignal);
        } finally {
          deadlineWrapupTimer?.dispose?.();
          removeSteeringListener();
        }
        if (turn.status === 'error') {
          ctx.retryRuntime.recordFailedTurnEvidence(ctx, turn, turnIndex);
          throw turn.providerError
            ? ctx.retryRuntime.providerTurnError(turn)
            : ctx.retryRuntime.localTurnError(turn);
        }
        ctx.bestEffortTelemetry('coding.run_metrics.reasoning_visibility', () => ctx.runMetrics?.recordReasoningVisibilityCounts?.(turn.provider, turn.reasoningVisibilityCounts));
        ctx.emitOllamaTurnTiming({
          emitProgress: ctx.emitProgress,
          provider: ctx.llm,
          model: ctx.modelId,
          phase: ctx.opts.mode || 'executing',
          step: turnIndex,
          startedAt: llmStartedAt,
          usage: turn.usage,
          params: { ...llmCtx.params, keepAlive: requestKeepAlive },
          toolsCount: toolsForTurn.length,
        });
      }
      const {
        finalOutputBeforeTurn,
        noProgressBlocks,
        streamToolCalls,
        streamToolResults,
      } = applySamplingResult(ctx, { turn, turnIndex });
      // Shared tail for the three no-tool re-drive branches below (promise-rejected,
      // stop-gate, completion-audit). Below the cap: reset finalOutput to this turn's
      // pre-append value (the eventual answer will be appended by a later turn) and
      // re-drive as before. At the cap: soft-stop — KEEP finalOutput as-is (it already
      // has this turn's honest answer appended above) and hand back to the human,
      // instead of spinning to the turn ceiling (Codex-style soft hand-back).
      function noProgressRedrive(reason) {
        const noProgressRedriveStreak = ctx.runBudgetController.increment('noProgressRedriveStreak');
        // Every call here IS a redrive — promise-rejected,
        // stop-gate, and completion-audit (including todo-driven continuation,
        // which funnels through this same call site) all count toward the
        // monotonic ceiling. Never reset within the run (unlike
        // noProgressRedriveStreak above).
        const redriveTotal = ctx.runBudgetController.increment('redriveTotal');
        // Observability-only accumulating twin, never reset.
        ctx.runBudgetController.increment('noProgressRedriveTotal');
        const ceilingTripped = ctx.redriveEconomicsEnabled && redriveTotal >= ctx.REDRIVE_CEILING;
        if (noProgressRedriveStreak >= ctx.maxNoProgressRedrives || ceilingTripped) {
          ctx.emitProgress({
            phase: ctx.opts.mode || 'executing',
            step: turnIndex,
            message: ceilingTripped
              ? `Stopped after ${redriveTotal} total re-drives this run (ceiling) — returning the agent's latest answer`
              : `Stopped after ${noProgressRedriveStreak} no-progress re-drives — returning the agent's latest answer`,
            detail: { reason, redriveTotal, ceilingTripped },
          });
          if (ctx.contentToText(turn.text).trim()) ctx.finalAnswerDelivered = true;
          return { trip: true };
        }
        ctx.finalOutput = finalOutputBeforeTurn;
        return { trip: false };
      }
      // A typed approval/input wait is a provider-exchange boundary. Completed
      // parallel siblings remain in the log/tool facts above, but must not make
      // `turn.next` look continuable and trigger another provider request.
      if (turn.status === 'waiting') {
        return control.stop(turn, turn.stopReason || 'waiting');
      }

      if (process.env.MEMDA_OUTPUT_CAP_RECOVERY !== '0' && ctx.isOutputCapTruncation(turn)) {
        const outputCapRetries = ctx.runBudgetController.increment('outputCapRetries');
        const truncatedName = String(streamToolCalls.find((call) => call.inputTruncated)?.name || 'tool');
        const toolAttempt = Number(ctx.outputCapToolRetries.get(truncatedName) || 0) + 1;
        ctx.outputCapToolRetries.set(truncatedName, toolAttempt);
        ctx.finalOutput = finalOutputBeforeTurn;
        if (outputCapRetries <= ctx.outputCapRetryLimit()) {
          ctx.messages.push({ role: 'user', content: ctx.buildOutputCapNudge(turn, toolAttempt) });
          ctx.emitProgress({
            phase: ctx.opts.mode || 'executing',
            step: turnIndex,
            message: `Response-size limit cut off ${truncatedName} — retrying with smaller pieces`,
            detail: { reason: 'output_cap_truncation', attempt: outputCapRetries },
          });
          return continueWithBudget(turn, 'retry', ['complete the truncated tool request']);
        }
        ctx.streamStopReason = 'output_cap';
        return control.stop(turn, 'output_cap');
      }

      if (ctx.deadlineWrapupRequested) {
        if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
        if (turn.toolResultMessage) ctx.messages.push(turn.toolResultMessage);
        if (ctx.contentToText(turn.text).trim()) ctx.finalAnswerDelivered = true;
        ctx.streamStopReason = 'deadline_wrapup';
        return control.stop(turn, 'deadline_wrapup');
      }

      if (turn.status === 'interrupted' && turn.stopReason === 'steered') {
        if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
        if (turn.toolResultMessage) ctx.messages.push(turn.toolResultMessage);
        ctx.messages.push({
          role: 'user',
          content: '[System: The preceding assistant turn was interrupted by the user. Its partial output and completed tool results remain in history. Apply the user correction below before choosing the next tool.]',
          _memdaSynthetic: 'interrupted-turn-history-marker',
        });
        const steeringItems = ctx.opts.inputQueue?.drainSource?.('interject') || [];
        const injected = await ctx.injectInputItemsIntoMessages(steeringItems, ctx.messages, {
          hooks: ctx.hookRegistry,
          sessionId: ctx.sid,
          cwd: ctx.resolvedCwd,
          mode: ctx.opts.mode || 'build',
        });
        const steeringEvent = {
          messageId: turn.messageId || '',
          partialText: turn.text || '',
          completedToolResults: streamToolResults.length,
          injected: injected.injected,
          steeringText: steeringItems.map((item) => item.text).filter(Boolean).join('\n\n'),
        };
        ctx.eventSpine?.emitEvent?.('turn.steered', steeringEvent);
        ctx.emitProgress({
          phase: ctx.opts.mode || 'executing',
          step: turnIndex,
          message: 'User interjected — continuing with the correction',
          detail: steeringEvent,
        });
        ctx.streamStatus = 'finished';
        ctx.runBudgetController.reset('noProgressRedriveStreak');
        return continueWithBudget(turn, 'steering', ['apply the queued user correction']);
      }

      if (noProgressBlocks.length > 0) {
        const noProgressGuardBlockStreak = ctx.runBudgetController.increment('noProgressGuardBlockStreak', noProgressBlocks.length);
        const latestBlock = noProgressBlocks[noProgressBlocks.length - 1]?.result || noProgressBlocks[noProgressBlocks.length - 1] || {};
        if (noProgressGuardBlockStreak >= ctx.maxNoProgressGuardBlocks) {
          const message = `No-progress guard stopped repeated ${latestBlock.tool || 'inspection'} loop after ${noProgressGuardBlockStreak} blocked tool calls.`;
          ctx.streamStatus = 'error';
          ctx.streamErrors.push(message);
          ctx.finalOutput += `\n[${message}]`;
          ctx.finalAnswerHarnessAppended = true;
          ctx.emitProgress({
            phase: ctx.opts.mode || 'executing',
            step: turnIndex,
            message,
            detail: {
              tool: latestBlock.tool || '',
              target: latestBlock.target || '',
              repeatCount: latestBlock.repeatCount || noProgressGuardBlockStreak,
            },
          });
          return control.stop(turn, 'no_progress_guard');
        }
      } else if (streamToolCalls.length > 0 || turn.hadEdit) {
        ctx.runBudgetController.reset('noProgressGuardBlockStreak');
        ctx.runBudgetController.reset('noProgressRedriveStreak'); // a turn that used tools or edited is progress
      }

      if (turn.status === 'error') return control.stop(turn, 'turn_error');
      if ((turn.toolCalls || []).length === 0) {
        if (ctx.execution.applyLegacyCompletionPolicy !== true) {
          if (ctx.contentToText(turn.text).trim()) ctx.finalAnswerDelivered = true;
          if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
          if (turn.toolResultMessage) ctx.messages.push(turn.toolResultMessage);
          return control.stop(turn, 'attempt_finished');
        }
        if (ctx.isIncompleteToolFreeActionPromise(turn.text) && turnIndex + 1 < ctx.turns) {
          if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
          ctx.messages.push({
            role: 'user',
            content: '[System: Your previous response described implementation work but did not call any tools, so the task is not complete. Use the available tools now to make and verify the changes, or provide a concise final answer only if no changes are needed.]',
          });
          ctx.emitProgress({ phase: ctx.opts.mode || 'executing', step: turnIndex, message: 'No-tool implementation promise rejected — continuing' });
          if (noProgressRedrive('promise_rejected').trip) return control.stop(turn, 'no_progress_redrive');
          return continueWithBudget(turn, 'retry', ['execute the promised implementation work']);
        }
        // Codex model: no tool calls = the turn is complete. We do NOT inject a
        // "[SYSTEM] go execute" nudge to re-drive the model — if it answered without
        // editing, that is the turn, and the user responds. The only thing that can
        // re-open the turn here is an explicit user-configured `stop` hook below.
        const stopGate = await ctx.evaluateStopGate({
          userHooks: ctx.userHooks, log: ctx.log, sessionId: ctx.sid, cwd: ctx.resolvedCwd, mode: ctx.opts.mode, turn: turnIndex, text: ctx.contentToText(turn.text),
        });
        if (stopGate) {
          if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
          ctx.messages.push({ role: 'user', content: stopGate.message });
          ctx.emitProgress({ phase: ctx.opts.mode || 'executing', step: turnIndex, message: 'Stop hook rejected completion — continuing', detail: { reason: stopGate.reason } });
          if (noProgressRedrive('stop_gate').trip) return control.stop(turn, 'no_progress_redrive');
          return continueWithBudget(turn, 'completion_review', [stopGate.reason || 'satisfy the stop hook']);
        }
        // This is the model's first hand-back attempt this turn
        // (zero tool calls) — seed coverage todos before the audit runs so
        // hasUnfinishedTodos()/auditFinalEditedAnswer immediately see them.
        ctx.seedCoverageTodosOnFirstHandback();
        const completionAudit = ctx.auditFinalEditedAnswer(ctx.contentToText(turn.text), ctx.streamHadEdit);
        if (completionAudit && !completionAudit.ok) {
          const nudge = ctx.buildCompletionAuditNudge(completionAudit);
          // Aider-style reflection cap: only re-drive while under BOTH the
          // completion-audit-specific limit and turns remaining. The model has
          // already honestly answered "no authoritative evidence" once per prior
          // re-drive — that is the audit's own fail condition, so without a cap
          // this loops until the turn ceiling (see doom-loop bug).
          // While the model's own plan has unfinished items, use the
          // much higher progress-resetting todo-continuation cap instead of the
          // generic (non-resetting) completion-audit cap.
          const stillHasUnfinishedTodos = ctx.hasUnfinishedTodos();
          const effectiveRedriveCap = stillHasUnfinishedTodos ? ctx.maxTodoContinuations : ctx.maxCompletionAuditRedrives;
          // Before issuing an
          // audit-driven redrive, check whether it can possibly WIN — the
          // todo-continuation path is explicitly out of scope (anti-goal:
          // "do NOT touch ... the todo gate and its redrives"), so this only
          // gates the plain (non-todo) completion-audit redrive path. Flag
          // off (MEMDA_REDRIVE_WINNABLE='0') is byte-identical current
          // behavior.
          const redriveWinnableGateEnabled = process.env.MEMDA_REDRIVE_WINNABLE !== '0';
          // Scope guard: the winnability gate only applies to runs that
          // did REAL work (>=1 tool call). A pure zero-tool monologue ("Let
          // me apply the changes now." × N) is exactly the case where
          // redriving IS the correct pressure — the classic redrive →
          // no-progress-breaker path stops it in ~3 calls with an honest
          // stopped_early/needs_you. Without this guard the gate refuses the
          // redrive, the loop ends turn_complete, every finalization gate is
          // vacuously not-applicable, and a run that did NOTHING ships as
          // finished/delivered_unverified — the doom-loop breaker test in
          // tests/coding-orchestrator.test.js pins the honest outcome. The
          // waste case this gate exists for always has real work
          // (an edit + post-loop verification hooks).
          // Closed loop: do not TRUST the "finalization will supply
          // verification" promise -- test it against evidence already in hand.
          // See finalizationCanSupplyVerification() for why; the short version
          // is that when the promise is wrong the turn ends with the
          // requirement unproven and nothing re-enters the loop.
          const finalizationPromise = ctx.finalizationCanSupplyVerification({
            hooksConfigured: Boolean(ctx.streamHadEdit && ctx.redriveVerificationConfigured),
            evidenceLedger: ctx.completionEvidenceLedger,
          });
          const redriveWinnability = (redriveWinnableGateEnabled && !stillHasUnfinishedTodos && ctx.toolCallHistory.length > 0)
            ? ctx.assessRedriveWinnability({
              unproven: completionAudit.unproven,
              ledger: ctx.completionEvidenceLedger,
              priorRedriveLedgerCount: ctx.lastRedriveLedgerCount,
              availableToolClasses: ctx.redriveAvailableToolClasses,
              finalizationSupplied: finalizationPromise.canSupply
                ? new Set(['verification'])
                : new Set(),
            })
            : null;
          // This decision was previously emitted only into the
          // completion_audit spine payload, and runtime_events has no payload
          // column -- so in production you could not tell WHICH exit the loop
          // took. Persist it where it is greppable (~/.memda/logs/telemetry.jsonl).
          ctx.bestEffortTelemetry('coding.finalization_deferral.track', () => ctx.safeTelemetry()?.track?.('coding_finalization_deferral', {
              can_supply: finalizationPromise.canSupply,
              promise_reason: finalizationPromise.reason,
              failing_command: finalizationPromise.command || '',
              had_edit: Boolean(ctx.streamHadEdit),
              hooks_configured: Boolean(ctx.redriveVerificationConfigured),
              unproven: completionAudit.unproven.length,
              winnable: redriveWinnability ? redriveWinnability.winnable : null,
              winnability_reason: redriveWinnability ? redriveWinnability.reason : '',
              redrives_used: ctx.runBudgetController.get('completionAuditRedrives'),
          }));
          if (redriveWinnability && !redriveWinnability.winnable) {
            // Not winnable: do NOT redrive. The model's answer remains useful
            // attempt prose, but it cannot become a completion verdict. Mark
            // the audit (and the sibling outer variable used for the
            // completion_audit spine event at finalization time, below) so
            // the unadjudicable state is visible rather than silently
            // dropped.
            completionAudit.unadjudicable = {
              requirements: redriveWinnability.unprovable.map((item) => item?.requirement?.text || item?.requirement?.id || ''),
              reason: redriveWinnability.reason,
            };
            ctx.redriveUnadjudicable = completionAudit.unadjudicable;
            ctx.falseCompletePrevented += 1;
            ctx.emitProgress({
              phase: ctx.opts.mode || 'executing',
              step: turnIndex,
              message: 'Completion audit unproven but not winnable via redrive — ending the turn',
              detail: { unproven: completionAudit.unproven.length, reason: redriveWinnability.reason },
            });
          } else if (turnIndex + 1 < ctx.turns && nudge && ctx.runBudgetController.get('completionAuditRedrives') < effectiveRedriveCap
              // The monotonic ceiling also gates entry to this
              // branch — todo-driven continuations use the much higher
              // maxTodoContinuations cap (25) here, but still count toward,
              // and are bounded by, the aggregate redriveTotal ceiling below
              // (checked again, unconditionally, inside noProgressRedrive()).
              && (!ctx.redriveEconomicsEnabled || ctx.runBudgetController.get('redriveTotal') < ctx.REDRIVE_CEILING)) {
            ctx.runBudgetController.increment('completionAuditRedrives');
            if (stillHasUnfinishedTodos) ctx.runBudgetController.increment('todoContinuations');
            if (redriveWinnability) ctx.lastRedriveLedgerCount = (ctx.completionEvidenceLedger?.entries || []).length;
            if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
            // When the redrive happens because verification is RED rather
            // than merely unproven, say so. A generic "prove the remaining
            // items" nudge invites another prose answer; naming the failing
            // command points at the work.
            const redFeedback = finalizationPromise.reason === 'ledger_shows_failing_verification'
              ? `\n\nVerification is currently RED${finalizationPromise.command ? ` (\`${finalizationPromise.command}\`)` : ''} and it failed because of a change made in this run. Post-run finalization cannot turn a failing check into a passing one — only you can. Fix it, or revert the change that broke it, then re-run that command. Do not report this as a blocker.`
              : '';
            ctx.messages.push({ role: 'user', content: `${nudge}${redFeedback}` });
            // The verified-pivot branch below may have stripped tools for a
            // one-shot "final completion report" round (completionReportRequested).
            // If the plan still has unfinished items, the model needs its tools
            // back to actually keep working — otherwise this would nudge "continue
            // with tools" into a permanently tool-less turn.
            if (stillHasUnfinishedTodos) ctx.completionReportRequested = false;
            ctx.emitProgress({
              phase: ctx.opts.mode || 'executing',
              step: turnIndex,
              message: 'Completion audit requested more evidence',
              detail: { unproven: completionAudit.unproven.length },
            });
            if (noProgressRedrive('completion_audit').trip) return control.stop(turn, 'no_progress_redrive');
            return continueWithBudget(turn, 'completion_review', completionAudit.unproven.map((item) => item?.requirement?.text || item?.requirement?.id || 'supply required evidence'));
          } else {
            // Cap reached (or genuinely out of turns/no nudge): preserve the
            // latest answer as attempt output, but leave the unproven audit as
            // a blocker. Spend limits are not evidence of completion.
            ctx.falseCompletePrevented += 1;
            ctx.emitProgress({
              phase: ctx.opts.mode || 'executing',
              step: turnIndex,
              message: `Completion audit remains unproven after ${ctx.runBudgetController.get('completionAuditRedrives')} attempts — stopping without claiming completion`,
              detail: { unproven: completionAudit.unproven.length },
            });
          }
        }
        // The run is about to hand
        // this zero-tool-call turn back — the completion-audit branch above
        // already had its chance to redrive/soft-accept/park it and did not (a
        // redrive there returns early via control.continue, so reaching here
        // means it either passed, was not applicable, or was soft-accepted).
        // If this ask is a REPEAT (repeatAskCount is computed once, before the
        // loop starts, from the harness's own detectRepeatAsk brain-KV record —
        // never from model output or request options, so it cannot be spoofed)
        // and the whole run so far has produced ZERO fresh authoritative
        // evidence, the model is restating a prior conclusion, not
        // re-verifying it (the zero-work-replay shape). Redrive
        // exactly ONCE (repeatAskRedriven) with the in-band REPEAT_ASK_REDRIVE_NOTE
        // — a separate, once-per-run mechanism from the completion-audit branch
        // above; it must never entangle with that branch's own winnability/cap
        // logic. Goes through noProgressRedrive() so it counts toward, and is
        // bounded by, the same monotonic redriveTotal ceiling as every other
        // redrive this run.
        const repeatAskEvidenceEnabled = process.env.MEMDA_REPEAT_ASK_EVIDENCE !== '0';
        const hasFreshAuthoritativeEvidenceThisRun = ctx.completionEvidenceLedger
          ? ctx.completionEvidenceLedger.entries.some((entry) => entry.authoritative === true)
          : ctx.toolCallHistory.length > 0;
        if (repeatAskEvidenceEnabled && ctx.repeatAskCount >= 2 && !ctx.repeatAskRedriven
            && turnIndex + 1 < ctx.turns && !hasFreshAuthoritativeEvidenceThisRun) {
          ctx.repeatAskRedriven = true;
          if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
          ctx.messages.push({ role: 'user', content: ctx.REPEAT_ASK_REDRIVE_NOTE, _memdaSynthetic: 'repeat-ask-redrive' });
          ctx.emitProgress({
            phase: ctx.opts.mode || 'executing',
            step: turnIndex,
            message: 'Repeat ask with no fresh evidence this run — requesting re-verification',
            detail: { repeatAskCount: ctx.repeatAskCount },
          });
          if (noProgressRedrive('repeat_ask').trip) return control.stop(turn, 'no_progress_redrive');
          return continueWithBudget(turn, 'verification', ['collect fresh authoritative evidence']);
        }
        if (ctx.contentToText(turn.text).trim()) ctx.finalAnswerDelivered = true;
      }
      if (turn.assistantMessage) ctx.messages.push(turn.assistantMessage);
      if (turn.toolResultMessage) ctx.messages.push(turn.toolResultMessage);
      if (ctx.execution.applyLegacyCompletionPolicy === true
          && turn.verified && ctx.streamHadEdit && !ctx.completionReportRequested && !ctx.hasUnfinishedTodos()) {
        // Verification succeeded after edits — but breaking here ends the run
        // before the model has seen the verification result, so the persisted
        // reply is accumulated narration that stops mid-thought ("finished
        // without an answer"). When a human is reading the
        // reply, spend ONE no-tools round on the final completion report, then
        // stop. Headless/benchmark runs keep the fast exit — their consumers
        // score outcomes, not prose.
        // Todo-gate: only pivot to the FINAL report when the model's
        // own plan is actually done. While unfinished todos remain, a verified
        // sub-part is not the end — falling through lets the loop keep driving
        // the burn-down (avoids a wasted report round per verification that the
        // completion gate would just discard and re-drive with tools restored).
        if (ctx.interactiveRun && turnIndex + 1 < ctx.turns) {
          ctx.completionReportRequested = true;
          ctx.messages.push({
            role: 'user',
            content: '[System: Verification succeeded and your edits are in place. Provide the final completion report now — what changed, how it was verified, and anything the user should know. Do not call more tools.]',
          });
          ctx.emitProgress({ phase: ctx.opts.mode || 'executing', step: turnIndex, message: 'Verified after edits — requesting final completion report' });
          ctx.finalOutput = finalOutputBeforeTurn;
          return continueWithBudget(turn, 'completion_review', ['deliver the final completion report']);
        }
        return control.stop(turn, 'verified');
      }
      const samplingFollowUp = samplingFollowUpFor(turn);
      if (!samplingFollowUp.value) return control.stop(turn, 'turn_complete');
      return continueWithBudget(turn, samplingFollowUp.reason, ['continue after the recorded provider response']);
    }

module.exports = { runStepPhase };
