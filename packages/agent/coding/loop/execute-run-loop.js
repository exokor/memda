'use strict';

const path = require('node:path');
const { strFlag } = require('../../lib/env-flags');
const { finalizeLegacyExchangePhase } = require('./finalize-legacy-exchange');
const { finalizeRunExchange } = require('./finalize-run');
const { onErrorPhase } = require('./on-error-policy');
const { runStepPhase } = require('./run-step');

function normalizeCancelledLoopOutcome({ error, execution, externalSignal, streamErrors }) {
  if (execution.applyLegacyCompletionPolicy === true || !externalSignal?.aborted) {
    return { handled: false };
  }
  const cancellationMessage = externalSignal.reason?.message || error?.message || 'Cancelled';
  if (!streamErrors.includes(cancellationMessage)) streamErrors.push(cancellationMessage);
  return {
    handled: true,
    patch: { streamStatus: 'error', streamStopReason: 'MEMDA_CANCELLED' },
    outcome: { turnsExecuted: 0, stopReason: 'MEMDA_CANCELLED', lastResult: null },
  };
}

async function executeRunLoop(context = {}) {
  const {
    ArtifactClass, COMPLETION_AUDIT_EVENT, REDRIVE_CEILING, REPEAT_ASK_REDRIVE_NOTE, VERIFICATION_APPLICABILITY_EVENT,
    _isPathSafeRelative, _truncateFailureDetail, actionMemoryRun, agentRunContext, appendAttemptToolFacts,
    artifactObservations, artifactProvenanceEnabled, assessRedriveWinnability, attachAgentExchangeLifecycle, attemptToolEvents,
    auditCompletion, auditFinalEditedAnswer, bestEffortTelemetry, buildArtifactManifestFromClassification, buildCompletionAuditNudge,
    buildNoProgressNudge, buildOutputCapNudge, cacheStableSystem, cleanupEventSpine, codingMaxTokens,
    collectDeclaredArtifactObservations, collectEditedFilePaths, collectRunArtifactClassification, compactNoProgressState, compactionService,
    completionAuditOwner, contentToText, createApplicabilityTelemetry, createInitialLlmParams, createSuspensionAwareTimer,
    deadlineWrapupReserveMs, decideVerificationApplicability, deferInteractiveWait, deriveExternalActionLedger, deriveRunOutcome,
    emitOllamaTurnTiming, emitProgress, emittedEvents, errorSink, evaluateStopGate,
    execution,
    eventSpine, events, explicitProvider, externalSignal, externalTranscriptMessages,
    extractGroundingForCompaction, finalAnswerAuthor, finalAnswerHarnessReason, finalizationCanSupplyVerification, flushRunMetrics,
    formatTurnBudgetForPrompt, getGitDiffForFiles, goalTransition, groundingSessionKey, hasUnfinishedTodos,
    hookRegistry, instructionService, instructionSessionId, interactiveRun, isGitRepository,
    isIncompleteToolFreeActionPromise, isOutputCapTruncation, isProviderFailureRecoverableByCli, llmCtxRef, loadCodingPromptText,
    log, maxCompletionAuditRedrives, maxNoProgressGuardBlocks, maxNoProgressRedrives, maxTodoContinuations,
    maybeCompactCodingContext, model, mw, noProgressGuard, normalizeToolCallEvidence,
    ollamaKeepAliveForRun, opts, outputCapRetryLimit, parseObjectiveContract, permissionService,
    preRunFileBaseline, produceArtifactChecks, prompt, promptManifest, recordCodingProviderFailure,
    recordCompletionEvidence, recordSessionChangedFiles, redriveAvailableToolClasses, redriveVerificationConfigured, releaseExchangeResources,
    requestedArtifactPaths, requestedTools, resolveCodingDeadlinePolicy, resolveDeadlineWrapupDelayMs, resolveEditedFilePath,
    resolveNoProgressGuard, resolvedCwd, runAccounting, runBudgetController, runCliFallback,
    runCompactionTransaction, runMetrics, runProductionProjectVerification, runtimeMode, safeTelemetry,
    seedCoverageTodosOnFirstHandback, shouldAutoFallbackToCli, shutdownPostEditMiddlewareOnce, sid, successfulEditTargets,
    summarizeCoverage, summarizeFailedTurnForRetry, throwIfExternalAbort, toolCallHistory, toolExecutionController,
    toolRegistry, transcript, tryExtendInteractiveTurnBudget, turnAccounting, turnEnvelopeUuid,
    userHooks, validateArtifactManifestFiles, withAbortSignal, workingSetBrain, wrapupReserveEnabled,
  } = context;
  let {
    deadline, finalAnswerDelivered, finalAnswerHarnessAppended, finalAnswerSolicited, finalOutput,
    llm, messages, modelId, promptCapabilities, redriveUnadjudicable,
    repeatAskCount, sessionPlan, systemPrompt, turns,
  } = context;

  const { StreamProcessor } = require('../stream-processor');
  const { SnapshotService, BoundaryStore } = require('../snapshot-service');
  const { TurnEngine, isTurnEngineTimeControl } = require('../../runtime/turn-engine');
  const processor = new StreamProcessor({
    provider: llm,
    model: modelId,
    transcript,
    prepareToolCall: actionMemoryRun.prepareToolCall,
    recordToolOutcome: actionMemoryRun.recordToolOutcome,
    snapshotService: opts.snapshotService || new SnapshotService({
      cwd: resolvedCwd,
      // Whole-worktree step snapshots + restart-surviving boundaries for
      // the rewind API. Was gated by MEMDA_WORKTREE_SNAPSHOTS=0; the
      // reaper (tools/flag-reaper.js) constant-folded this flag —
      // 8+ weeks with zero drift and no checked-in override — to always
      // on (feature-manifest.js: memda_memda_worktree_snapshots, removed).
      worktreeSnapshots: !opts.benchmark,
      boundaryStore: new BoundaryStore(),
    }),
    artifactStore: opts.artifactStore,
    permissionService,
    headless: Boolean(opts.headless || opts.benchmark),
    goal: String(prompt || ''),
    conversationHeadMessageId: opts.currentMessageId || '',
    eventSpine,
    streamStallMs: opts.streamStallMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    requestDeadlineMs: opts.requestDeadlineMs,
    deferProviderErrors: true, lifecycleRecorder: opts.turnRecorder || null,
    // When the event spine is live, laneProjection owns transcript lane events.
    // Keep the processor's direct lane emission only as the no-spine fallback.
    emitLaneEvents: !eventSpine,
    toolExecutorHandlesPermissions: true,
    toolExecutor: async (call, runtimeCtx = {}) => {
      const guardBlock = noProgressGuard.check(call, { cwd: resolvedCwd });
      if (guardBlock) {
        const blockedExecution = await resolveNoProgressGuard(call, guardBlock, 0);
        if (blockedExecution) {
          noProgressGuard.record({ name: call.name, input: blockedExecution.evidenceInput }, {
            ok: false,
            result: blockedExecution.result,
            blocked: true,
            cwd: resolvedCwd,
          });
          emitProgress({
            phase: opts.mode || 'executing',
            step: 0,
            message: `No-progress guard blocked repeated ${call.name}`,
            detail: { tool: call.name, target: guardBlock.target, repeatCount: guardBlock.repeatCount },
          });
          events.emit('no_progress.detected', {
            tool: call.name,
            target: guardBlock.target,
            repeatCount: guardBlock.repeatCount,
            threshold: guardBlock.threshold,
            verdict: guardBlock.verdict || 'block',
            sessionId: sid,
          });
          return {
            __memdaActionMemoryExecutionV1: true,
            result: blockedExecution.result,
            controller: { ok: false, blocked: true, result: blockedExecution.result },
          };
        }
      }
      const execution = await toolExecutionController.execute(call, {
        sessionId: sid,
        instructionSessionId,
        turnId: runtimeCtx.turnId || '',
        providerTurnId: runtimeCtx.turnId || '',
        runtimeTurnId: opts._journalRunId || '',
        goalId: opts.goalId || '',
        attemptNo: opts.attemptNo,
        goalProofContext: opts.goalProofContext,
        ctmViewSessionId: agentRunContext.ctmSessionId || '',
        cwd: resolvedCwd,
        projectRoot: resolvedCwd,
        // Codex-aligned write boundary: run_shell + write_file may only write under the
        // project root (OS-sandboxed for shell). Replaces the old name-pattern clone block.
        confineWrites: true,
        model: modelId,
        provider: llm.type,
        mode: opts.mode || '',
        runtimeMode: runtimeMode.id,
        interactive: opts.interactive,
        onTodos: completionAuditOwner.updateTodos,
        // Forward the turn's abort signal so user Stop kills an in-flight
        // run_shell child, and a heartbeat so a long command shows live motion.
        signal: runtimeCtx.signal,
        timeoutBudget: runtimeCtx.timeoutBudget,
        onPermissionCheck: runtimeCtx.onPermissionCheck,
        onPermissionRegistering: runtimeCtx.onPermissionRegistering,
        onPermissionAsked: runtimeCtx.onPermissionAsked,
        onPermissionResolved: runtimeCtx.onPermissionResolved,
        deferInteractiveWait,
        onProgress: (info) => emitProgress({
          phase: opts.mode || 'executing',
          step: 0,
          message: info?.message || 'still running…',
          detail: info,
        }),
      });
      const guardRecord = noProgressGuard.record({ name: call.name, input: execution.evidenceInput || call.input }, {
        ok: execution.ok,
        result: execution.result,
        blocked: execution.blocked,
        cwd: resolvedCwd,
      });
      const guardNudge = buildNoProgressNudge(guardRecord);
      if (guardNudge && execution.result && typeof execution.result === 'object' && !execution.result.error) {
        execution.result._memdaNoProgressAdvice = guardNudge.trim();
      }
      if (execution.ok !== false && !execution.result?.error) {
        artifactObservations.push(...collectDeclaredArtifactObservations(call, execution));
        const editedFiles = (await Promise.all(collectEditedFilePaths(call.name, call.input || {}, execution.result || {})
          .map(async file => path.relative(resolvedCwd, await resolveEditedFilePath(file, resolvedCwd)))))
          .filter(_isPathSafeRelative);
        if (editedFiles.length) {
          for (const file of editedFiles) {
            successfulEditTargets.add(file);
            artifactObservations.push({
              path: file,
              intent: 'deliverable',
              source: call.name === 'write_file' ? 'write_tool' : 'edit_tool',
              operation: 'modify',
              toolCallId: call.id || null,
            });
          }
          recordSessionChangedFiles(workingSetBrain, groundingSessionKey, editedFiles);
        }
      }
      return {
        __memdaActionMemoryExecutionV1: true,
        result: execution.result,
        controller: execution,
      };
    },
  });
  const turnEngine = new TurnEngine({
    processor,
    policy: { mode: 'coding' },
    sleep: opts.retrySleep,
  });
  processor.on('event', (evt) => {
    // Forward structured runtime events with their top-level `type` intact.
    // CTM (server.js onEvent: event.type === 'lane_event'/'permission_resolved')
    // and the browser (memda-session.js: switch(ev.type) → case 'permission_request')
    // both dispatch on the top-level type, so wrapping these into
    // {phase,step,message,detail} silently swallowed the live approval card and
    // the "Needs You" wait state — the request then parked until the user
    // reloaded (the durable restore card in memda-ctm-history.js still worked).
    // Keep approval + lane events un-wrapped so a watching client surfaces the
    // card and waiting state without a reload.
    if (evt && [
      'tool_call', 'tool_result', 'tool_done', 'skill_loaded', 'skill_load_failed',
      'action_memory',
      'permission_request', 'permission_resolved', 'permission_denied', 'lane_event', 'error',
      'slow_provider', 'provider_attempt_error',
      // Live narration/reasoning: the browser interleaves these between tool rows
      // as the turn runs (memda-session.js handleProgress coalesces by messageId).
      // CTM does NOT persist them (_memdaProgressTranscriptPart returns null) —
      // the durable copy is the jsonl text/reasoning part memda already writes.
      // Volume is provider-dependent: streaming providers can emit many deltas per LLM turn.
      'text_delta', 'reasoning_delta', 'reasoning_state',
    ].includes(evt.type)) {
      emitProgress(evt);
      return;
    }
    emitProgress({
      phase: opts.mode || 'executing',
      step: 0,
      message: evt?.type || 'event',
      detail: evt,
    });
  });

  let streamStatus = 'finished';
  let streamStopReason = '';
  let streamWaitState = null;
  let streamModel = modelId;
  const streamErrors = [];
  let streamProviderError = null;
  let streamHadEdit = false;
  let completionReportRequested = false;
  const {
    classifyProviderErrorChannel,
    isTypedProviderOrTransportFailure,
  } = require('../../llm/provider-error');
  const {
    REQUEST_ERROR_CHANNELS,
    RequestInvariantCircuitBreaker,
    classifyRequestError,
    requestInvariantFailure,
  } = require('../request-error-policy');
  const {
    outerRetryDelay,
    resolveOuterRetryBudgets,
  } = require('../../llm/retry');
  const { toWireMessages, assertWireMessages, assertToolPairing } = require('../../llm/message-guard');
  const { repairToolPairing } = require('../../conversation/turn-context');
  const { isAllowlistedAnthropicSamplingCompatibilityError } = require('../../llm/request-compat');
  const repairProviderToolPairing = typeof opts.repairToolPairing === 'function'
    ? opts.repairToolPairing
    : repairToolPairing;
  const { createRetryRuntime } = require("./retry-runtime");
  const retryRuntime = createRetryRuntime({
    deadlineWrapupReserveMs, emitProgress, interactiveRun, log, opts, processor, resolvedCwd, sid, transcript,
    dependencies: {
      RequestInvariantCircuitBreaker, appendAttemptToolFacts, assertToolPairing, bestEffortTelemetry,
      contentToText, normalizeToolCallEvidence, recordCompletionEvidence, resolveOuterRetryBudgets,
      summarizeFailedTurnForRetry,
    },
  });

  // Max-step wrap-up remains ordinary phase state. The deadline one-shot is
  // owned by retryRuntime so a throwing step cannot discard it before recovery.
  let maxStepsWrapupInjected = false;
  // Doom-loop breaker (OpenHands "monologue" detector): counts CONSECUTIVE no-tool
  // re-drives across the three branches below (promise-rejected, stop-gate,
  // completion-audit). A no-tool turn is invisible to noProgressGuardBlockStreak
  // (which only counts blocked TOOL calls), so a model that keeps answering with
  // prose alone can loop until the turn ceiling. At the cap, soft-stop and hand
  // back the model's latest honest answer instead of re-driving forever.
  // (noProgressRedriveStreak itself is declared further up, outside this
  // `if (shouldUseStreamProcessor)` block, so tryExtendInteractiveTurnBudget can see it too.)
  // Aider-style reflection cap: the completion-audit branch specifically may only
  // re-drive this many times over the WHOLE run (not reset by progress elsewhere,
  // unlike noProgressRedriveStreak) — after that, soft-accept the model's answer
  // rather than keep demanding "authoritative evidence" it has already said it
  // doesn't have.
  // Todo-driven runs get a much higher redrive cap — but it is
  // PROGRESS-RESETTING: the onTodos callback above resets
  // completionAuditRedrives to 0 every time a todo flips to 'completed', so
  // a genuinely-progressing burn-down never hits this; only a run that stops
  // completing todos accumulates toward it and eventually stops.
  // NoProgressRedriveStreak
  // (resets on ANY tool call) and completionAuditRedrives (resets on ANY
  // completed todo) each reset on the OTHER's progress signal — alternating
  // tool-call/todo-completion activity can hold BOTH below their own caps
  // forever while still paying for redrive after redrive (the 170-turn
  // doom-loop shape). redriveTotal is a THIRD counter that
  // is NEVER reset within a run — it bounds the aggregate spend regardless
  // of which per-branch counter is "fresh". Gated behind the same
  // MEMDA_REDRIVE_WINNABLE flag (one flag for the redrive-economics
  // pair): off = byte-identical legacy behavior (no ceiling check anywhere
  // below, and the stop-reason precedence/"clean gates ⇒ success" logic
  // further down also reverts to its earlier `||` shape).
  const redriveEconomicsEnabled = strFlag('MEMDA_REDRIVE_WINNABLE', '') !== '0';
  // Run_metrics needs an honest per-run no-progress spend,
  // but noProgressRedriveStreak resets on any tool call/edit. This is its
  // accumulating twin — pure observability, never read by any gating or
  // ceiling decision, never reset within the run. (redriveTotal above is
  // the monotonic ceiling counter and doubles as the metrics total.)
  // Fires the repeat-ask structural redrive (REPEAT_ASK_REDRIVE_NOTE)
  // At most ONCE per run (no loop) — a separate, once-per-run mechanism from
  // the completion-audit redrive branch above; it still goes through
  // noProgressRedrive() below so it counts toward the same monotonic redriveTotal
  // ceiling as every other redrive this run.
  let repeatAskRedriven = false;
  // Ledger entry count observed at the PREVIOUS audit redrive
  // (0 = no prior redrive this run) — assessRedriveWinnability's rule
  // (iii) uses this to refuse a redrive that would just re-ask the model
  // the same unanswerable question with no new evidence to show for it.
  let lastRedriveLedgerCount = 0;
  // Privacy-safe truth-floor telemetry. This counts occasions where the
  // legacy loop would previously have soft-accepted an unproven answer.
  // The count carries no transcript/objective text and cannot affect the
  // final verdict.
  let falseCompletePrevented = 0;
  const outputCapToolRetries = new Map();
  let lastAssistantText = '';
  const { drainInputQueueIntoMessages, injectInputItemsIntoMessages } = require('../input-queue');
  const {
    applyPhasePatch,
    changedPhaseState,
    createPhaseContext,
  } = require('./create-step-context');
  // Engine-level provider/time-limit failures must retain the stream path's
  // result semantics: record the failure, then run the normal coding
  // fallback/finalization path below instead of rejecting runAgentLoop.
  //
  // Extracted phases receive plain data. Only fields the phase actually
  // changes are committed through explicit commands, so a referenced
  // sibling closure can update the outer owner without a stale snapshot
  // overwriting it on return.
  turnEngine.policy.onError = async ({ error, turnIndex }) => {
    const phaseState = {
      deadline, deadlineWrapupRequested: retryRuntime.snapshot().deadlineWrapupRequested,
      llm, messages, modelId, sessionPlan, streamErrors,
      streamHadEdit, streamProviderError, streamStatus, streamStopReason, systemPrompt,
    };
    const ctx = createPhaseContext({
      REQUEST_ERROR_CHANNELS, assertToolPairing, assertWireMessages, classifyProviderErrorChannel, classifyRequestError,
      compactionService, deferInteractiveWait, events, externalSignal, extractGroundingForCompaction,
      isAllowlistedAnthropicSamplingCompatibilityError, isTurnEngineTimeControl, isTypedProviderOrTransportFailure, opts,
      outerRetryDelay, processor, repairProviderToolPairing, requestInvariantFailure, resolvedCwd,
      retryRuntime, runBudgetController, runCompactionTransaction, sid, toWireMessages, transcript,
    }, phaseState);
    const result = await onErrorPhase(ctx, { error, turnIndex });
    applyPhasePatch(changedPhaseState(phaseState, ctx), {
      deadline: (value) => { deadline = value; },
      llm: (value) => { llm = value; },
      messages: (value) => { messages = value; },
      modelId: (value) => { modelId = value; },
      sessionPlan: (value) => { sessionPlan = value; },
      streamHadEdit: (value) => { streamHadEdit = value; },
      streamProviderError: (value) => { streamProviderError = value; },
      streamStatus: (value) => { streamStatus = value; },
      streamStopReason: (value) => { streamStopReason = value; },
      systemPrompt: (value) => { systemPrompt = value; },
    });
    return result;
  };
  const injectedLoopDeadlineDelay = Number(opts._loopDeadlineDelayMs);
  if (Number.isFinite(injectedLoopDeadlineDelay) && injectedLoopDeadlineDelay >= 0) {
    deadline = Date.now() + injectedLoopDeadlineDelay;
  }
  const loopOutcome = await turnEngine.runLoop({
    context: { mode: 'coding', runtimeMode: runtimeMode.id, sessionId: sid },
    state: { messages },
    startTurn: 0,
    maxTurns: () => turnAccounting().total,
    signal: externalSignal,
    deadlineMs: deadline,
    deadlinePolicy: resolveCodingDeadlinePolicy(opts),
    perTurnTimeoutMs: opts.perTurnTimeoutMs || 0,
    budgetController: runBudgetController,
    runStep: async (stepArgs) => {
      const phaseState = {
        completionReportRequested, deadline,
        deadlineWrapupRequested: retryRuntime.snapshot().deadlineWrapupRequested,
        falseCompletePrevented,
        finalAnswerDelivered, finalAnswerHarnessAppended, finalAnswerSolicited, finalOutput,
        lastAssistantText, lastRedriveLedgerCount, llm, maxStepsWrapupInjected,
        messages, modelId, promptCapabilities, redriveUnadjudicable, repeatAskCount,
        repeatAskRedriven, sessionPlan, streamHadEdit, streamModel, streamProviderError,
        streamStatus, streamStopReason, streamWaitState, systemPrompt, turns,
      };
      const ctx = createPhaseContext({
        REDRIVE_CEILING, REPEAT_ASK_REDRIVE_NOTE, REQUEST_ERROR_CHANNELS, appendAttemptToolFacts, assertToolPairing,
        assertWireMessages, assessRedriveWinnability, auditFinalEditedAnswer, bestEffortTelemetry, buildCompletionAuditNudge,
        buildOutputCapNudge, cacheStableSystem, codingMaxTokens, compactNoProgressState, compactionService,
        completionEvidenceLedger: completionAuditOwner.evidenceLedger, contentToText,
        createInitialLlmParams, createSuspensionAwareTimer, deadlineWrapupReserveMs,
        drainInputQueueIntoMessages, emitOllamaTurnTiming, emitProgress, evaluateStopGate,
        eventSpine, events, execution, finalizationCanSupplyVerification, formatTurnBudgetForPrompt,
        hasUnfinishedTodos, hookRegistry, injectInputItemsIntoMessages, interactiveRun, isIncompleteToolFreeActionPromise,
        isOutputCapTruncation, isTurnEngineTimeControl, llmCtxRef, loadCodingPromptText,
        log, maxCompletionAuditRedrives, maxNoProgressGuardBlocks, maxNoProgressRedrives, maxTodoContinuations,
        maybeCompactCodingContext, mw, normalizeToolCallEvidence, ollamaKeepAliveForRun,
        opts, outputCapRetryLimit, outputCapToolRetries, processor, promptManifest,
        recordCompletionEvidence, redriveAvailableToolClasses,
        redriveEconomicsEnabled, redriveVerificationConfigured, repairProviderToolPairing,
        resolveDeadlineWrapupDelayMs, resolvedCwd, retryRuntime, runAccounting, runBudgetController, runMetrics, runtimeMode,
        safeTelemetry, seedCoverageTodosOnFirstHandback, sid, streamErrors, throwIfExternalAbort,
        toWireMessages, toolCallHistory, toolRegistry, transcript, tryExtendInteractiveTurnBudget,
        turnAccounting, turnEngine, userHooks,
        withAbortSignal, wrapupReserveEnabled,
      }, phaseState);
      const result = await runStepPhase(ctx, stepArgs);
      applyPhasePatch(changedPhaseState(phaseState, ctx), {
        completionReportRequested: (value) => { completionReportRequested = value; },
        deadline: (value) => { deadline = value; },
        falseCompletePrevented: (value) => { falseCompletePrevented = value; },
        finalAnswerDelivered: (value) => { finalAnswerDelivered = value; },
        finalAnswerHarnessAppended: (value) => { finalAnswerHarnessAppended = value; },
        finalAnswerSolicited: (value) => { finalAnswerSolicited = value; },
        finalOutput: (value) => { finalOutput = value; },
        lastAssistantText: (value) => { lastAssistantText = value; },
        lastRedriveLedgerCount: (value) => { lastRedriveLedgerCount = value; },
        llm: (value) => { llm = value; },
        maxStepsWrapupInjected: (value) => { maxStepsWrapupInjected = value; },
        messages: (value) => { messages = value; },
        modelId: (value) => { modelId = value; },
        promptCapabilities: (value) => { promptCapabilities = value; },
        redriveUnadjudicable: (value) => { redriveUnadjudicable = value; },
        repeatAskCount: (value) => { repeatAskCount = value; },
        repeatAskRedriven: (value) => { repeatAskRedriven = value; },
        sessionPlan: (value) => { sessionPlan = value; },
        streamHadEdit: (value) => { streamHadEdit = value; },
        streamModel: (value) => { streamModel = value; },
        streamProviderError: (value) => { streamProviderError = value; },
        streamStatus: (value) => { streamStatus = value; },
        streamStopReason: (value) => { streamStopReason = value; },
        streamWaitState: (value) => { streamWaitState = value; },
        systemPrompt: (value) => { systemPrompt = value; },
        turns: (value) => { turns = value; },
      });
      return result;
    },
  }).catch((error) => {
    const cancelled = normalizeCancelledLoopOutcome({ error, execution, externalSignal, streamErrors });
    if (!cancelled.handled) throw error;
    streamStatus = cancelled.patch.streamStatus;
    streamStopReason = cancelled.patch.streamStopReason;
    return cancelled.outcome;
  });

  const completionSnapshot = completionAuditOwner.snapshot();
  const retrySnapshot = retryRuntime.snapshot();
  const finalizationState = {
    currentTodos: completionSnapshot.todos,
    deferredFailureTurn: retrySnapshot.deferredFailureTurn,
    finalAnswerAuthor,
    finalAnswerDelivered,
    finalAnswerHarnessAppended,
    finalAnswerHarnessReason,
    finalAnswerSolicited,
    finalOutput,
    lastAssistantText,
    streamErrors,
    streamProviderError,
    streamStatus,
    streamStopReason,
    streamWaitState,
  };
  const runUsage = runAccounting.snapshot();
  return finalizeRunExchange({
    state: finalizationState,
    context: {
      artifactObservations, artifactProvenanceEnabled, emittedEvents, externalSignal,
      goalTransition, log, loopOutcome, opts, preRunFileBaseline, processor,
      releaseExchangeResources, requestedArtifactPaths, resolvedCwd, sid,
      successfulEditTargets, toolEvents: attemptToolEvents,
      totalCostUsd: runUsage.costUsd, totalInput: runUsage.inputTokens, totalOutput: runUsage.outputTokens,
      legacyFinalizationContext: {
        AbortSignal, ArtifactClass, COMPLETION_AUDIT_EVENT, VERIFICATION_APPLICABILITY_EVENT, _isPathSafeRelative,
        _truncateFailureDetail, artifactObservations, artifactProvenanceEnabled, auditCompletion, bestEffortTelemetry,
        buildArtifactManifestFromClassification, cleanupEventSpine, codingMaxTokens, collectRunArtifactClassification,
        completionAuditRedrives: runBudgetController.get('completionAuditRedrives'),
        completionEvidenceLedger: completionSnapshot.evidenceLedger,
        completionRequirements: completionSnapshot.requirements,
        contentToText, createApplicabilityTelemetry, createInitialLlmParams,
        currentTodos: completionSnapshot.todos, deadline, decideVerificationApplicability,
        deferredFailureTurn: retrySnapshot.deferredFailureTurn, deriveExternalActionLedger,
        deriveRunOutcome, emitProgress, errorSink, eventSpine, explicitProvider,
        externalTranscriptMessages, falseCompletePrevented, flushRunMetrics, getGitDiffForFiles,
        groundingSessionKey, hasUnfinishedTodos, instructionService, interactiveRun, isGitRepository,
        isProviderFailureRecoverableByCli, lastCompletionAudit: completionSnapshot.lastAudit,
        llm, loadCodingPromptText,
        log, loopOutcome, messages, model, modelId,
        noProgressRedriveTotal: runBudgetController.get('noProgressRedriveTotal'), opts, parseObjectiveContract, path, permissionService,
        preRunFileBaseline, processor, produceArtifactChecks, prompt, recordCodingProviderFailure,
        recordSessionChangedFiles, redriveEconomicsEnabled,
        redriveTotal: runBudgetController.get('redriveTotal'), redriveUnadjudicable, requestedArtifactPaths,
        requestedTools, resolvedCwd, runCliFallback, runProductionProjectVerification, runtimeMode,
        settleDeferredTerminalLifecycleOnce: retryRuntime.settleDeferredTerminalLifecycleOnce,
        shouldAutoFallbackToCli, shutdownPostEditMiddlewareOnce, sid, streamErrors,
        streamFailureKind: retrySnapshot.streamFailureKind, streamModel, streamProviderError, streamStopReason,
        successfulEditTargets, summarizeCoverage, systemPrompt, toolCallHistory,
        totalCostUsd: runUsage.costUsd, totalInput: runUsage.inputTokens, totalOutput: runUsage.outputTokens,
        transcript, transcriptUsageFields: () => runAccounting.transcriptUsageFields(), turnEngine,
        turnEnvelopeUuid, turns, validateArtifactManifestFiles, workingSetBrain,
      },
    },
    services: {
      appendAttemptLifecycle: attachAgentExchangeLifecycle,
      buildArtifactManifestFromClassification,
      collectRunArtifactClassification,
      finalizeLegacyExchangePhase,
      settleDeferredTerminalLifecycleOnce: retryRuntime.settleDeferredTerminalLifecycleOnce,
      validateArtifactManifestFiles,
    },
  });
}

module.exports = { executeRunLoop, normalizeCancelledLoopOutcome };
