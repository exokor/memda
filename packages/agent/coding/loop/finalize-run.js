'use strict';

const RESOURCE_CAP_STOP_REASONS = new Set([
  'max_turns',
  'deadline',
  'deadline_wrapup',
  'step_ceiling',
  'timeout',
  'output_cap',
  'followup_budget_exhausted',
]);

const LEGACY_FINALIZATION_STATE_FIELDS = Object.freeze([
  'streamStatus',
  'finalOutput',
  'lastAssistantText',
  'finalAnswerAuthor',
  'finalAnswerDelivered',
  'finalAnswerHarnessAppended',
  'finalAnswerHarnessReason',
  'finalAnswerSolicited',
]);

function createLegacyFinalizer({ state, context = {}, phase }) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('createLegacyFinalizer requires plain owned state');
  }
  if (typeof phase !== 'function') throw new TypeError('createLegacyFinalizer requires a phase function');
  return async () => {
    const phaseState = Object.fromEntries(
      LEGACY_FINALIZATION_STATE_FIELDS.map((field) => [field, state[field]]),
    );
    const phaseContext = { ...context, ...phaseState };
    const result = await phase(phaseContext);
    for (const field of LEGACY_FINALIZATION_STATE_FIELDS) {
      if (!Object.is(phaseContext[field], phaseState[field])) state[field] = phaseContext[field];
    }
    return result;
  };
}

function classifyAttemptTermination({
  externalSignal = null,
  loopOutcome = {},
  streamErrors = [],
  streamProviderError = null,
  streamStatus = 'finished',
  streamStopReason = '',
  streamWaitState = null,
} = {}) {
  const providerErrorCode = streamProviderError?.channelCode
    ?? streamProviderError?.type
    ?? null;
  const cancelled = externalSignal?.aborted
    || providerErrorCode === 'aborted_user'
    || streamStopReason === 'MEMDA_CANCELLED'
    || loopOutcome.stopReason === 'MEMDA_CANCELLED';
  if (cancelled) {
    return {
      stopKind: 'user_interrupt',
      waitState: null,
      attemptError: {
        kind: 'user_interrupt',
        code: providerErrorCode == null ? 'MEMDA_CANCELLED' : String(providerErrorCode),
        message: streamProviderError?.userMessage || streamErrors[streamErrors.length - 1] || 'Cancelled',
        retryable: null,
        providerError: streamProviderError,
      },
    };
  }
  if (streamWaitState?.kind === 'approval') {
    return { stopKind: 'waiting_approval', waitState: streamWaitState, attemptError: null };
  }
  if (streamWaitState?.kind === 'input') {
    return { stopKind: 'waiting_input', waitState: streamWaitState, attemptError: null };
  }
  if (streamProviderError || streamStatus === 'error') {
    return {
      stopKind: 'provider_error',
      waitState: null,
      attemptError: {
        kind: streamProviderError ? 'provider_error' : 'runtime_error',
        code: providerErrorCode == null ? null : String(providerErrorCode),
        message: streamProviderError?.userMessage || streamErrors[streamErrors.length - 1] || 'Attempt exchange failed',
        retryable: typeof streamProviderError?.retryable === 'boolean' ? streamProviderError.retryable : null,
        providerError: streamProviderError,
      },
    };
  }
  if (RESOURCE_CAP_STOP_REASONS.has(loopOutcome.stopReason)
      || RESOURCE_CAP_STOP_REASONS.has(streamStopReason)) {
    return {
      stopKind: 'resource_cap',
      waitState: null,
      attemptError: {
        kind: 'resource_cap',
        code: String(loopOutcome.stopReason || streamStopReason),
        message: loopOutcome.followUpBlocked?.remainingWork?.length
          ? `Attempt resource limit reached; remaining work: ${loopOutcome.followUpBlocked.remainingWork.join('; ')}`
          : (streamErrors[streamErrors.length - 1] || 'Attempt resource limit reached'),
        retryable: null,
        providerError: null,
      },
    };
  }
  return { stopKind: 'no_tool_answer', waitState: null, attemptError: null };
}

async function finalizeRunExchange({ state, context = {}, services = {} }) {
  const {
    appendAttemptLifecycle,
    buildArtifactManifestFromClassification,
    collectRunArtifactClassification,
    finalizeLegacyExchangePhase,
    settleDeferredTerminalLifecycleOnce,
    validateArtifactManifestFiles,
  } = services;
  const {
    artifactObservations,
    artifactProvenanceEnabled,
    emittedEvents,
    externalSignal,
    goalTransition,
    log,
    loopOutcome,
    opts,
    preRunFileBaseline,
    processor,
    releaseExchangeResources,
    requestedArtifactPaths,
    resolvedCwd,
    sid,
    successfulEditTargets,
    totalCostUsd,
    totalInput,
    totalOutput,
    toolEvents,
  } = context;
  const finalize = createLegacyFinalizer({
    state,
    context: context.legacyFinalizationContext,
    phase: finalizeLegacyExchangePhase,
  });
  const { changedFiles, artifacts } = await collectRunArtifactClassification({
    cwd: resolvedCwd,
    baseline: preRunFileBaseline,
    successfulEditTargets,
    artifactObservations,
    requestedPaths: requestedArtifactPaths,
    artifactProvenanceEnabled,
  });
  const artifactManifest = buildArtifactManifestFromClassification({
    cwd: resolvedCwd,
    classification: artifacts,
    changedFiles,
    artifactObservations,
    remoteArtifacts: artifactObservations.filter((artifact) => artifact?.ref),
  });
  validateArtifactManifestFiles(artifactManifest, { cwd: resolvedCwd });
  const providerStopReason = String(
    log[log.length - 1]?.stopReason
    || state.streamStopReason
    || loopOutcome.stopReason
    || '',
  ) || null;
  const { stopKind, waitState, attemptError } = classifyAttemptTermination({
    externalSignal,
    loopOutcome,
    streamErrors: state.streamErrors,
    streamProviderError: state.streamProviderError,
    streamStatus: state.streamStatus,
    streamStopReason: state.streamStopReason,
    streamWaitState: state.streamWaitState || loopOutcome.lastResult?.waitState || null,
  });
  const providerRunId = String(opts.runId || opts._journalRunId || sid);
  const candidateText = String(state.finalOutput || '');
  const exchange = {
    stopKind,
    providerStopReason,
    candidateAnswer: candidateText.trim() ? {
      text: candidateText,
      transcriptRef: loopOutcome.lastResult?.messageId || `transcript:${providerRunId}`,
    } : null,
    emittedEvents,
    waitState,
    error: attemptError,
    toolEvents,
    changedFiles,
    artifacts: artifactManifest.artifacts,
    usage: { inputTokens: totalInput, outputTokens: totalOutput, costUsd: totalCostUsd },
    modelTodos: Array.isArray(state.currentTodos) ? state.currentTodos : [],
    modelTransitionProposal: goalTransition.proposal,
    modelBlockerText: goalTransition.blockerText,
    log,
  };
  return appendAttemptLifecycle(exchange, {
    finalize,
    release: async () => {
      try {
        if (state.streamStatus === 'error' && state.deferredFailureTurn) {
          await settleDeferredTerminalLifecycleOnce(
            () => processor.finalizeDeferredProviderFailure(state.deferredFailureTurn),
          );
        }
      } finally {
        await releaseExchangeResources();
      }
    },
  });
}

module.exports = {
  LEGACY_FINALIZATION_STATE_FIELDS,
  RESOURCE_CAP_STOP_REASONS,
  classifyAttemptTermination,
  createLegacyFinalizer,
  finalizeRunExchange,
};
