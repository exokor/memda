'use strict';

function createRetryRuntime({
  deadlineWrapupReserveMs,
  emitProgress,
  interactiveRun,
  log,
  opts,
  processor,
  resolvedCwd,
  sid,
  transcript,
  dependencies = {},
}) {
  const {
    RequestInvariantCircuitBreaker,
    appendAttemptToolFacts,
    assertToolPairing,
    bestEffortTelemetry,
    contentToText,
    normalizeToolCallEvidence,
    recordCompletionEvidence,
    resolveOuterRetryBudgets,
    summarizeFailedTurnForRetry,
  } = dependencies;
  const retryBudgets = resolveOuterRetryBudgets({
    headless: !interactiveRun,
    stepMax: opts.stepRetryMax,
    runMax: opts.runRetryMax,
  });
  const retryState = {
    runRetries: 0,
    stepRetries: new Map(),
    samplingRepairAttempted: false,
    requestModes: new Map(),
    invariantNormalizationAuthorizations: new Map(),
    preservedTurnIds: new Set(),
    recordedFailedTurnIds: new Set(),
    overflowRepaired: false,
    lastProviderFailures: new Map(),
    providerTimeouts: new Map(),
    providerDeadlineRetried: new Set(),
  };
  const requestInvariantBreaker = new RequestInvariantCircuitBreaker();
  const invalidCompactionState = {};
  let deferredFailureTurn = null;
  let deferredTerminalLifecycleSettled = false;
  let deadlineWrapupRequested = false;
  let streamFailureKind = null;

  function providerTurnError(turn) {
    const raw = turn?.errors?.[0] || turn?.providerError?.rawMessage || 'Coding provider request failed';
    const error = new Error(raw);
    error.code = turn?.providerError?.code || 'AI_PROVIDER_ERROR';
    error.name = turn?.providerError?.channelName || error.name;
    error.status = turn?.providerError?.status || null;
    error.providerError = turn?.providerError;
    error.turn = turn;
    return error;
  }

  function localTurnError(turn) {
    const error = new Error(turn?.errors?.[0] || 'Local coding runtime failed');
    error.localRuntimeError = turn?.failureKind !== 'control';
    error.code = turn?.errorCode || '';
    error.localErrorCode = turn?.errorCode || '';
    error.localErrorName = turn?.errorName || '';
    error.turn = turn;
    return error;
  }

  function failedAttemptKey(turn, turnIndex = 0) {
    return `${String(turn?.sessionId || sid)}\0${String(turn?.turnId || `turn-${turnIndex}`)}\0${String(turn?.messageId || '')}`;
  }

  function preserveFailedTurnHistory(ctx, turn, turnIndex = 0) {
    const attemptKey = failedAttemptKey(turn, turnIndex);
    if (retryState.preservedTurnIds.has(attemptKey)) return;
    const hasAssistantHistory = Boolean(
      contentToText(turn?.assistantMessage?.content || '').trim()
      || (turn?.toolCalls || []).length
      || (turn?.assistantMessage?.tool_calls || []).length
    );
    const candidate = ctx.messages.slice();
    if (hasAssistantHistory && turn?.assistantMessage) candidate.push(turn.assistantMessage);
    if (turn?.toolResultMessage && (turn?.toolResults || []).length) candidate.push(turn.toolResultMessage);
    if (hasAssistantHistory || turn?.toolResultMessage) {
      try {
        assertToolPairing(candidate, { strict: true, provider: ctx.llm.type, model: ctx.modelId });
        ctx.messages.splice(0, ctx.messages.length, ...candidate);
      } catch (historyError) {
        turn.historyValidationError = historyError.message;
        ctx.messages.push({
          role: 'assistant',
          content: summarizeFailedTurnForRetry(turn),
          _memdaSynthetic: 'failed-turn-summary',
        });
      }
    }
    retryState.preservedTurnIds.add(attemptKey);
  }

  function recordFailedTurnEvidence(ctx, turn, turnIndex) {
    const attemptKey = failedAttemptKey(turn, turnIndex);
    if (retryState.recordedFailedTurnIds.has(attemptKey)) return;
    preserveFailedTurnHistory(ctx, turn, turnIndex);
    appendAttemptToolFacts(turn?.toolCalls || [], turn?.toolResults || [], turnIndex);
    const failedToolCalls = (turn?.toolCalls || []).map((call) => ({ name: call.name, input: call.input }));
    const failedToolResults = turn?.toolResults || [];
    const producedOutput = Boolean(
      String(turn?.text || '').trim()
      || failedToolCalls.length
      || failedToolResults.length
    );
    recordCompletionEvidence(failedToolCalls, failedToolResults, turnIndex);
    ctx.toolCallHistory.push(...failedToolCalls.map((call, index) => {
      const resultRecord = failedToolResults[index] || {};
      return normalizeToolCallEvidence(call, resultRecord.result || resultRecord);
    }));
    log.push({
      turn: turnIndex,
      attempt: 'failed',
      attempted: true,
      outputState: producedOutput ? 'partial_output' : 'attempted_no_output',
      model: turn?.model || ctx.modelId,
      provider: turn?.provider || ctx.llm.type,
      toolCalls: failedToolCalls,
      toolResults: failedToolResults.map((record) => ({
        name: record.name,
        ok: normalizeToolCallEvidence(record, record.result || record).ok === true,
        error: record.error || record.result?.error || null,
        result: record.result || null,
      })),
      content: turn?.text || '',
      stopReason: turn?.stopReason || 'provider_error',
    });
    if (turn?.hadEdit) ctx.streamHadEdit = true;
    retryState.recordedFailedTurnIds.add(attemptKey);
  }

  function stopForTurnError(ctx, error, reason, fallbackMessage, extraError = null) {
    streamFailureKind = reason || streamFailureKind || 'agent_runtime_failed';
    ctx.streamStatus = 'error';
    ctx.streamProviderError = error?.providerError || ctx.streamProviderError || null;
    deferredFailureTurn = error?.turn || deferredFailureTurn;
    const primary = error?.providerError?.rawMessage || error?.message || fallbackMessage || 'Coding turn failed';
    if (primary && !ctx.streamErrors.includes(primary)) ctx.streamErrors.push(primary);
    if (extraError?.message && !ctx.streamErrors.includes(extraError.message)) ctx.streamErrors.push(extraError.message);
    return { action: 'stop', reason };
  }

  function typedRequestLintError(error, turnIndex) {
    const prior = retryState.lastProviderFailures.get(turnIndex) || null;
    const wrapped = new Error(error?.message || 'Provider request lint failed');
    wrapped.name = error?.name || 'ProviderRequestInvariantError';
    wrapped.code = error?.code || 'MEMDA_INVALID_PROVIDER_MESSAGES';
    wrapped.status = 400;
    wrapped.turn = prior?.turn || error?.turn || null;
    const priorProviderError = prior?.providerError || null;
    wrapped.providerError = {
      ...(priorProviderError || error?.providerError || {}),
      code: 'AI_PROVIDER_ERROR',
      type: 'request_invariant',
      status: 400,
      channelCode: wrapped.code,
      channelName: wrapped.name,
      rawMessage: priorProviderError?.rawMessage || error?.providerError?.rawMessage || error?.message || wrapped.message,
      repairError: error?.message || wrapped.message,
    };
    return wrapped;
  }

  async function emitRetryStatus({ turnIndex, message, channel, attempt, delayMs = 0, repair = null, deadlineMs = null }) {
    const detail = {
      channel, attempt, stepMax: retryBudgets.stepMax, runRetries: retryState.runRetries,
      runMax: retryBudgets.runMax, delayMs, repair, deadlineMs,
    };
    emitProgress({ type: 'retry', phase: opts.mode || 'executing', step: turnIndex, message, detail });
    if (transcript?.appendPart) await bestEffortTelemetry('coding.transcript.retry_status', () => transcript.appendPart({
      sessionId: sid,
      cwd: resolvedCwd,
      partType: 'status',
      data: { type: 'retry', status: 'retrying', step: turnIndex, message, ...detail },
    }));
  }

  function retryProviderLabel(error) {
    return error?.providerError?.status
      || error?.status
      || error?.providerError?.channelCode
      || error?.code
      || error?.providerError?.type
      || 'connection';
  }

  async function replayDeferredProviderLifecycle(operation) {
    let complete = await operation();
    if (!complete) complete = await operation();
    return complete;
  }

  async function settleDeferredTerminalLifecycleOnce(operation) {
    if (deferredTerminalLifecycleSettled) return false;
    const complete = await replayDeferredProviderLifecycle(operation);
    deferredTerminalLifecycleSettled = true;
    return complete;
  }

  async function scheduleStepRetry(error, status, { delayMs = 0, reason = status.channel } = {}) {
    await replayDeferredProviderLifecycle(
      () => processor.settleDeferredProviderAttempt(error?.turn, { outcome: 'retried' }),
    );
    await emitRetryStatus(status);
    return { action: 'retry_step', delayMs, reason };
  }

  function requestDeadlineWrapup(ctx, turnIndex, remainingMs) {
    if (deadlineWrapupRequested) return false;
    deadlineWrapupRequested = true;
    ctx.messages.push({
      role: 'user',
      content: '[System: The hard run deadline is approaching. Stop starting new work. Summarize completed work and list every remaining todo for a clean hand-off.]',
    });
    emitProgress({
      phase: opts.mode || 'executing',
      step: turnIndex,
      message: 'Run deadline approaching — requesting a graceful wrap-up',
      detail: { remainingMs, reserveMs: deadlineWrapupReserveMs },
    });
    return true;
  }

  function snapshot() {
    return {
      deferredFailureTurn,
      deferredTerminalLifecycleSettled,
      deadlineWrapupRequested,
      streamFailureKind,
    };
  }

  return {
    invalidCompactionState,
    localTurnError,
    providerTurnError,
    recordFailedTurnEvidence,
    replayDeferredProviderLifecycle,
    requestDeadlineWrapup,
    requestInvariantBreaker,
    retryBudgets,
    retryProviderLabel,
    retryState,
    scheduleStepRetry,
    settleDeferredTerminalLifecycleOnce,
    snapshot,
    stopForTurnError,
    typedRequestLintError,
  };
}

module.exports = { createRetryRuntime };
