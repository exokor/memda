'use strict';

const crypto = require('node:crypto');
const { boolFlag } = require('../../lib/env-flags');

async function prepareModelRuntime({
  emitProgress,
  emittedEvents,
  events,
  explicitProvider,
  explicitProviderPin,
  log,
  model,
  opts = {},
  prompt,
  provider,
  releaseRuntimeWorkerPoolLease,
  sid,
  tools,
  dependencies = {},
}) {
  const {
    RunMetrics,
    captureChangedFilesBaseline,
    changedFilesSince,
    codingProviderModelCircuit,
    createBrowserToolDefinitions,
    createCodingTranscript,
    createLlmClient,
    createUpdateGoalTool,
    decideRoute,
    earlyAgentExchange,
    emitAgentRunContextWarnings,
    extractConcreteRequestedArtifactPaths,
    extractTaskFileHints,
    filterToolsForRuntimeMode,
    getDefaultLlmClient,
    getProviderRuntimeConfig,
    getProviderRuntimeRow,
    getToolsForMode,
    isPathSafeRelative,
    isProviderFailureRecoverableByCli,
    normalizeGoalId,
    parsePromptCapabilityHints,
    providerSupportsToolCalls,
    realpathBestEffort,
    resolveCodingCapabilities,
    resolveDefaultRouterModels,
    resolveModelId,
    resolveRuntimeMode,
    resolveMemdaRuntimeProfile,
    routeArtifactCapabilities,
    runCliFallback,
    safeTelemetry,
    shouldAutoFallbackToCli,
    buildAttachmentBlocks,
    checkPermanentFailure,
    deriveConfigFingerprint,
  } = dependencies;

  const providerRunId = String(opts.runId || opts._journalRunId || sid);
  const failExchange = ({ legacyResult, stopReason, code, message, providerError, legacyFactory }) => ({
    earlyExchange: earlyAgentExchange({
      legacyResult: legacyFactory || legacyResult,
      emittedEvents,
      release: releaseRuntimeWorkerPoolLease,
      providerStopReason: stopReason,
      providerRunId,
      error: { code, message, retryable: false, providerError },
    }),
  });

  let llm;
  try {
    llm = provider || getDefaultLlmClient();
  } catch {
    const message = 'No LLM provider configured';
    return failExchange({
      legacyResult: {
        success: false, output: '', stderr: message, sessionId: sid, exitCode: -1,
        completionAudit: null, completionAuditInLoop: null, finalAnswerAuthor: 'none',
        finalAnswerHarnessReason: null, failureKind: 'no_provider_configured', failureDetail: message,
      },
      stopReason: 'provider_not_configured',
      code: 'provider_not_configured',
      message,
      providerError: { type: 'configuration', channelCode: 'provider_not_configured', retryable: false },
    });
  }

  let modelId = resolveModelId(model, llm);
  const normalizedAttachments = Array.isArray(opts.attachments) ? opts.attachments : [];
  let promptAttachmentBlocks = [];
  const resolvedCwd = await realpathBestEffort(opts.cwd || process.cwd());
  const preRunFileBaseline = await captureChangedFilesBaseline(resolvedCwd);
  const successfulEditTargets = new Set();
  const artifactObservations = [];
  const memdaRuntimeProfile = resolveMemdaRuntimeProfile({
    ...opts,
    channel: opts.channel || 'coding',
    agentMode: opts.agentMode || 'coding',
    agentKind: opts.agentKind || opts.agent || 'memda-coding',
    taskType: opts.taskType || 'coding',
    session_id: opts.session_id || opts.chatSessionId || sid,
    agentSessionId: opts.agentSessionId || sid,
    chatSessionId: opts.chatSessionId || opts.session_id || '',
    cwd: resolvedCwd,
  });
  const agentRunContext = memdaRuntimeProfile.context;
  emitAgentRunContextWarnings(
    { ...agentRunContext, warnings: memdaRuntimeProfile.warnings },
    { telemetry: safeTelemetry() },
  );
  const promptCapabilityHints = opts.promptCapabilityHints || parsePromptCapabilityHints(prompt);
  const capabilities = resolveCodingCapabilities({ ...opts, promptCapabilityHints }, {
    cwd: resolvedCwd,
    brain: opts.brain || null,
  });
  const taskFileHints = extractTaskFileHints(prompt);
  const requestedArtifactPaths = [...new Set([
    ...taskFileHints,
    ...extractConcreteRequestedArtifactPaths(prompt),
  ])].filter(isPathSafeRelative);

  let modelRoute = null;
  const routerModels = opts.routerModels || (!explicitProviderPin
    ? resolveDefaultRouterModels?.(llm.type, { brain: opts.brain || null })
    : null);
  if (routerModels && opts.modelRouting !== false && !explicitProviderPin) {
    try {
      modelRoute = decideRoute({
        prompt,
        fileHints: taskFileHints,
        retrievalHit: typeof opts.retrievalHit === 'boolean' ? opts.retrievalHit : null,
        explicitDifficulty: opts.difficulty || opts.taskDifficulty,
        models: routerModels,
      });
      modelRoute = {
        ...modelRoute,
        selectedProvider: modelRoute?.model?.provider || llm.type || '',
        selectedModel: modelRoute?.model?.model || modelId || '',
        applied: false,
      };
      if (modelRoute?.model?.provider) {
        const routedProvider = modelRoute.model.provider;
        const routedModel = modelRoute.model.model || '';
        const circuit = codingProviderModelCircuit(routedProvider, routedModel, { allowProbe: true });
        if (circuit) {
          modelRoute.skippedReason = 'provider_model_circuit_open';
          emitProgress({
            phase: opts.mode || 'executing',
            step: 0,
            message: `Model routing skipped ${modelRoute.routedTo}: auto-fallback active`,
            detail: {
              reasons: modelRoute.reasons,
              provider: circuit.provider || routedProvider,
              model: circuit.model || routedModel,
              failureRatePct: circuit.failure_rate_pct,
              nextProbeInMs: circuit.next_probe_in_ms,
            },
          });
        } else {
          if (String(routedProvider).toLowerCase() !== String(llm.type || '').toLowerCase()) {
            const runtimeConfig = getProviderRuntimeConfig?.(
              routedProvider,
              modelRoute.model.adapterPath ? { adapterPath: modelRoute.model.adapterPath } : {},
            ) || (modelRoute.model.adapterPath ? { adapterPath: modelRoute.model.adapterPath } : {});
            llm = createLlmClient(routedProvider, runtimeConfig);
            // Stamp the row getProviderRuntimeConfig built the client
            // from, so provider-failure attribution has a real row id
            // instead of null (like resolveCodingProvider's route).
            const routedRow = (typeof getProviderRuntimeRow === 'function'
              ? getProviderRuntimeRow
              : require('../../llm/client').getProviderRuntimeRow)(routedProvider);
            if (llm && typeof llm === 'object') {
              llm.providerId = routedRow?.id || null;
              llm.providerType = routedProvider || null;
            }
          }
          modelId = resolveModelId(routedModel, llm);
          modelRoute.applied = true;
          modelRoute.selectedProvider = llm.type || routedProvider;
          modelRoute.selectedModel = modelId;
          emitProgress({
            phase: opts.mode || 'executing', step: 0,
            message: `Model routing → ${modelRoute.routedTo} (${modelRoute.difficulty})`,
            detail: { reasons: modelRoute.reasons, model: modelId },
          });
        }
      }
    } catch (error) {
      dependencies.logger?.warn?.(`[model-router] routing skipped: ${error.message}`);
    }
  }

  const artifactCapabilities = routeArtifactCapabilities({ prompt, taskFileHints, projectInfo: null });
  const runtimeMode = resolveRuntimeMode(opts);
  const baseTools = Array.isArray(tools) ? tools : getToolsForMode(opts.mode || 'build');
  const requestedTools = filterToolsForRuntimeMode(baseTools, runtimeMode);
  const goalTransition = { proposal: null, blockerText: null };
  if (normalizeGoalId?.(opts.goalId) && boolFlag('MEMDA_MODEL_GOAL_TOOL', true)) {
    requestedTools.push(createUpdateGoalTool(goalTransition));
  }
  if (boolFlag('MEMDA_BROWSER_USE', true)) {
    requestedTools.push(...(createBrowserToolDefinitions?.({
      sessionId: opts.ctmSessionId || opts.ctm_session_id || opts.chatSessionId || opts.session_id || sid,
    }) || []));
  }

  const transcriptMessageOwner = String(
    opts.transcriptMessageOwner || opts.transcript_message_owner || '',
  ).toLowerCase();
  const externalTranscriptMessages = opts.externalTranscriptMessages === true
    || opts.external_transcript_messages === true
    || opts.skipTranscriptMessages === true
    || opts.skip_transcript_messages === true
    || ['ctm', 'host', 'external'].includes(transcriptMessageOwner);
  const transcript = createCodingTranscript({
    transcript: opts.transcript,
    persistTranscript: opts.persistTranscript,
    sessionId: sid,
    cwd: resolvedCwd,
    chatSessionId: opts.chatSessionId || '',
    label: String(prompt || '').slice(0, 160),
    modelId,
    modelProvider: llm.type || '',
    runtimeMode: runtimeMode.id,
    agentKind: agentRunContext.agentKind,
    agentMode: agentRunContext.agentMode,
    agent: opts.agent || '',
    mode: opts.mode || '',
  });
  transcript?.ensureSession?.({
    sessionId: sid, cwd: resolvedCwd, chatSessionId: opts.chatSessionId || '',
    label: String(prompt || '').slice(0, 160), modelId, modelProvider: llm.type || '',
    runtimeMode: runtimeMode.id, agentKind: agentRunContext.agentKind,
    agentMode: agentRunContext.agentMode, agent: opts.agent || '', mode: opts.mode || '',
  });
  let turnEnvelopeUuid = String(opts.currentMessageId || opts.clientMessageId || '');
  if (!externalTranscriptMessages && transcript?.appendUserMessage) {
    if (!turnEnvelopeUuid) turnEnvelopeUuid = crypto.randomUUID();
    const appended = transcript.appendUserMessage(prompt, {
      sessionId: sid, cwd: resolvedCwd, chatSessionId: opts.chatSessionId || '', uuid: turnEnvelopeUuid,
    });
    appended?.catch?.((error) => dependencies.onTranscriptError?.(error));
  }
  if (transcript?.appendPart && opts._journalRunId) {
    await transcript.appendPart({
      sessionId: sid,
      cwd: resolvedCwd,
      chatSessionId: opts.chatSessionId || '',
      partType: 'coding_journal_run',
      data: {
        runId: opts._journalRunId,
        sessionId: opts._journalSessionId || opts.chatSessionId || opts.session_id || sid,
        request: String(prompt || ''),
      },
    });
  }

  const runMetrics = opts.runMetrics || (boolFlag('MEMDA_RUN_METRICS', true)
    ? new RunMetrics({ sessionId: sid, provider: llm.type || '', model: modelId, transcript, events })
    : null);
  let runMetricsFlushed = false;
  const flushRunMetrics = (outcome, extra = {}) => {
    if (!runMetrics || runMetricsFlushed) return null;
    runMetricsFlushed = true;
    try {
      return runMetrics.flush({
        outcome,
        extra: {
          ...(modelRoute ? { modelRoute: {
            difficulty: modelRoute.difficulty,
            score: modelRoute.score,
            reasons: modelRoute.reasons,
            routedTo: modelRoute.routedTo,
            provider: modelRoute.selectedProvider,
            model: modelRoute.selectedModel,
            applied: modelRoute.applied === true,
            skippedReason: modelRoute.skippedReason || '',
          } } : {}),
          ...extra,
        },
      });
    } catch (error) {
      dependencies.onMetricsError?.(error);
      return null;
    }
  };

  if (checkPermanentFailure) {
    const fingerprint = deriveConfigFingerprint(llm.type, modelId, { brain: opts.brain || null });
    const block = checkPermanentFailure(llm.type, modelId, fingerprint, { brain: opts.brain || null });
    if (block.blocked) {
      const remediationSuffix = block.remediation?.label
        ? ` ${block.remediation.label}${block.remediation.url ? `: ${block.remediation.url}` : ''}`
        : '';
      const message = `${block.message || 'This model is blocked for this configuration.'}${remediationSuffix}`;
      transcript?.appendPart?.({
        sessionId: sid, cwd: resolvedCwd, chatSessionId: opts.chatSessionId || '', partType: 'error',
        data: {
          code: block.code || 'MODEL_PERMANENTLY_BLOCKED', message, provider: llm.type || '',
          model: modelId, remediation: block.remediation || null,
        },
      });
      emitProgress({
        type: 'coding_error', code: block.code || 'MODEL_PERMANENTLY_BLOCKED', message,
        provider: llm.type || '', model: modelId, remediation: block.remediation || null,
      });
      const changedFiles = await changedFilesSince(resolvedCwd, preRunFileBaseline);
      flushRunMetrics('error', { changedFiles, blockedByNegativeCache: true });
      return failExchange({
        legacyResult: {
          success: false, output: '', stderr: message, sessionId: sid, exitCode: -1, log,
          usage: { input: 0, output: 0 }, costUsd: 0, provider: llm.type || '', model: modelId,
          runtimeMode: runtimeMode.id,
          error: { code: block.code || 'MODEL_PERMANENTLY_BLOCKED', message, remediation: block.remediation || null },
          completionAudit: null, completionAuditInLoop: null, finalAnswerAuthor: 'none', finalAnswerHarnessReason: null,
        },
        stopReason: String(block.code || 'MODEL_PERMANENTLY_BLOCKED'),
        code: String(block.code || 'MODEL_PERMANENTLY_BLOCKED'),
        message,
        providerError: {
          type: 'configuration', channelCode: String(block.code || 'MODEL_PERMANENTLY_BLOCKED'),
          retryable: false, remediation: block.remediation || null,
        },
      });
    }
  }

  if (normalizedAttachments.length > 0) {
    try {
      promptAttachmentBlocks = buildAttachmentBlocks(llm.type, normalizedAttachments) || [];
      emitProgress({
        type: 'coding_attachments_ready', attachmentCount: normalizedAttachments.length,
        contentBlockCount: promptAttachmentBlocks.length, provider: llm.type || '',
      });
    } catch (error) {
      const message = error?.message || String(error || 'Attachment processing failed');
      transcript?.appendPart?.({
        sessionId: sid, cwd: resolvedCwd, chatSessionId: opts.chatSessionId || '', partType: 'error',
        data: {
          code: error?.code || 'ATTACHMENT_ERROR', message,
          attachmentCount: normalizedAttachments.length, provider: llm.type || '',
        },
      });
      emitProgress({
        type: 'coding_error', code: error?.code || 'ATTACHMENT_ERROR', message,
        attachmentCount: normalizedAttachments.length, provider: llm.type || '',
      });
      return failExchange({
        legacyResult: {
          success: false, output: '', stderr: message, sessionId: sid, exitCode: -1, log,
          usage: { input: 0, output: 0 }, costUsd: 0, provider: llm.type || '', model: modelId,
          runtimeMode: runtimeMode.id, completionAudit: null, completionAuditInLoop: null,
          finalAnswerAuthor: 'none', finalAnswerHarnessReason: null,
        },
        stopReason: String(error?.code || 'ATTACHMENT_ERROR'),
        code: String(error?.code || 'ATTACHMENT_ERROR'),
        message,
        providerError: {
          type: 'request_invariant', channelCode: String(error?.code || 'ATTACHMENT_ERROR'), retryable: false,
        },
      });
    }
  }

  if (requestedTools.length > 0 && !providerSupportsToolCalls(llm)) {
    const providerType = llm.type || 'unknown';
    const message = `Provider ${providerType} does not support tool calls`;
    const selectedCliRoute = providerType === 'codex-cli' || providerType === 'claude-cli';
    // Auto CLI fallback only for a LISTED CLI route (coding/cli-fallback-policy.js).
    if ((selectedCliRoute || shouldAutoFallbackToCli({ opts, explicitProvider, requestedTools, brain: opts.brain || null, fromProvider: providerType }))
        && isProviderFailureRecoverableByCli({ type: 'tool_calls_unsupported' })) {
      return failExchange({
        legacyFactory: () => runCliFallback(prompt, opts, {
          sid, cwd: resolvedCwd, reason: message, fromProvider: providerType, model, runtimeMode,
        }),
        stopReason: 'tool_calls_unsupported', code: 'tool_calls_unsupported', message,
        providerError: { type: 'tool_calls_unsupported', channelCode: 'tool_calls_unsupported', retryable: false },
      });
    }
    transcript?.appendPart?.({ sessionId: sid, cwd: resolvedCwd, partType: 'error', data: { message } });
    const changedFiles = await changedFilesSince(resolvedCwd, preRunFileBaseline);
    flushRunMetrics('error', { changedFiles });
    const detail = `${message}; use MEMDA_CODING_USE_CLI=true or configure an API provider with tool support for Memda coding agent.`;
    return failExchange({
      legacyResult: {
        success: false, output: '', stderr: detail, sessionId: sid, exitCode: -1, log,
        usage: { input: 0, output: 0 }, completionAudit: null, completionAuditInLoop: null,
        finalAnswerAuthor: 'none', finalAnswerHarnessReason: null,
      },
      stopReason: 'tool_calls_unsupported', code: 'tool_calls_unsupported', message: detail,
      providerError: { type: 'tool_calls_unsupported', channelCode: 'tool_calls_unsupported', retryable: false },
    });
  }

  return {
    agentRunContext,
    artifactCapabilities,
    artifactObservations,
    capabilities,
    externalTranscriptMessages,
    flushRunMetrics,
    goalTransition,
    llm,
    modelId,
    modelRoute,
    preRunFileBaseline,
    promptAttachmentBlocks,
    promptCapabilityHints,
    requestedArtifactPaths,
    requestedTools,
    resolvedCwd,
    runMetrics,
    runtimeMode,
    successfulEditTargets,
    taskFileHints,
    transcript,
    turnEnvelopeUuid,
    memdaRuntimeProfile,
  };
}

module.exports = { prepareModelRuntime };
