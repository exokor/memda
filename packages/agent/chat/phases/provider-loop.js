'use strict';
const { markAttempted } = require('../attempted-routes');

// Shared by both the normal shared-engine turn (below) and the route-group
// executor (runRouteGroupProviderTurn) — extracted so the executor's
// per-target attempts dispatch tools through the IDENTICAL callback a
// non-executor turn uses, rather than a second, drifting copy.
function makeExecuteTool(ctx, { provider, model }) {
  return async (call, executionContext = {}) => {
    const normalized = ctx.normalizeToolCall(call);
    const missing = ctx._missingRequiredToolFields(normalized);
    if (missing.length > 0) {
      return { error: `Invalid tool call: missing required field(s): ${missing.join(', ')}` };
    }
    const t0 = Date.now();
    console.log('[chat] Tool call:', normalized.name, JSON.stringify(normalized.input).slice(0, 150));
    const result = await ctx.executeRuntimeTool(ctx.chatToolRegistry, ctx.memdaRuntimeProfile, normalized.name, normalized.input, ctx.mergeRuntimeToolContext(
      ctx.chatToolContextBase,
      executionContext,
      {
        provider: provider.type || ctx.runState.usedProvider || ctx.targetProviderType,
        model,
        sessionId: ctx.sessionId,
        cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
      },
    ));
    const elapsed = Date.now() - t0;
    ctx.timings.toolMs += elapsed;
    const resultStr = JSON.stringify(result);
    console.log('[chat] Tool', normalized.name, 'done in', elapsed, 'ms, result:', resultStr.length, 'chars');
    const evidence = ctx.normalizeToolCallEvidence({ name: normalized.name, input: normalized.input }, result);
    const isError = evidence.ok === false;
    try {
      ctx._telemetry.track('tool_call', {
        name: normalized.name,
        status: isError ? 'error' : 'success',
        duration_ms: elapsed,
        error_type: isError ? (typeof result?.error === 'string' ? 'message' : (result?.auth_required ? 'auth_required' : 'object')) : undefined,
      });
    } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
    return result;
  };
}

// The client-side executor for a route group whose
// compileRouteGroup() result was {executor:true} (a group on a gateway that
// isn't Portkey/OpenRouter-fallback, e.g. a plain fallback across two direct
// provider rows). Exported as its own seam — separate from the full
// runChatProviderLoopPhase/TurnEngine machinery — so it's independently
// testable against a real ctx.selectedRoute produced by resolveModelSelection,
// without dragging in the whole chat pipeline.
//
// `request` is the exact per-turn request object runProviderTurn already
// builds (model/messages/system/tools/etc.) — attempt() sends it, with only
// `model` overridden per target, through the target row's OWN client (built
// via the same _providerConfigFromRegistryRow/_createChatProvider path
// resolveModelSelection's registry-row route uses), so a target row's
// baseUrl/apiKey/customHeaders are honored exactly like a normal route.
//
// Every attempt goes through
// ctx.runChatTurnWithEngine — the SAME engine entry a non-executor turn
// uses — so tool dispatch, permission-service gating, and StreamProcessor
// projection are identical to a normal turn; this is turn-0-only (later
// turns in the message run through the now-fixed winning provider via the
// normal runProviderTurn path, never re-entering the executor).
// The legacy non-engine branch that attempt() used to fall back to is deleted,
// so the engine entry above is now the only path.
//
// On success: ctx.runState.provider/usedProvider are repointed at the
// winning target so every LATER turn in this message continues talking to
// the row that actually answered (never re-runs the executor mid-message);
// ctx.runState._routeGroupAttribution records {servedTargetIndex,
// servedProviderId, attempts} for the ledger. On total failure: rethrows
// the last target's error with `.attempts` attached (same contract as
// executeRouteGroup itself). A servedProviderId that doesn't resolve to a
// known row is a programming error, never a silent stick-on-target-0 —
// it throws rather than leaving ctx.runState.provider unrepointed.
async function runRouteGroupProviderTurn(ctx, request) {
  const { executeRouteGroup } = require('../../llm/route-groups');
  const group = ctx.selectedRoute.routeGroup;
  const rows = ctx.selectedRoute.routeGroupRows || {};
  const attempt = async (providerRowId, model) => {
    const row = rows[providerRowId];
    if (!row) throw new Error(`route group target row not found: ${providerRowId}`);
    const runtimeType = ctx._providerRuntimeType(row);
    const config = ctx._providerConfigFromRegistryRow(row);
    const provider = ctx._createChatProvider(runtimeType, config);
    return ctx.runChatTurnWithEngine({
      provider,
      model,
      request: { ...request, model },
      sessionId: ctx.sessionId,
      cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
      turnIndex: 0,
      retries: 0,
      permissionService: ctx.chatPermissionService,
      runtimeProfile: ctx.memdaRuntimeProfile,
      headless: !ctx.interactiveChatPermissions,
      compactToolResult: ctx.compactToolResult,
      normalizeToolCallEvidence: ctx.normalizeToolCallEvidence,
      onProgress: ctx.onProgress,
      executeTool: makeExecuteTool(ctx, { provider, model }),
    });
  };
  const result = await executeRouteGroup(group, attempt);
  const wonRow = rows[result.servedProviderId];
  if (!wonRow) {
    throw new Error(`route group executor: served provider id not found among targets: ${result.servedProviderId}`);
  }
  ctx.runState._routeGroupAttribution = {
    servedTargetIndex: result.servedTargetIndex,
    servedProviderId: result.servedProviderId,
    attempts: result.attempts,
  };
  const wonRuntimeType = ctx._providerRuntimeType(wonRow);
  const wonConfig = ctx._providerConfigFromRegistryRow(wonRow);
  ctx.runState.provider = ctx.withStablePromptCacheSession(
    ctx._createChatProvider(wonRuntimeType, wonConfig),
    ctx.sessionId,
    ctx.cacheStableSystem,
  );
  ctx.runState.usedProvider = wonRuntimeType;
  return result.response;
}

// Extracted from chat.js: one bounded phase with explicit value/state inputs.
async function runChatProviderLoopPhase(ctx) {
    const initialHistoryMessageCount = ctx.messages.length;
    ctx.runState.finalText = '';
    ctx.runState.lastTurnText = '';  // Only the last turn's text (prevents error accumulation across turns)
    ctx.runState.lastTurn = 0;
    ctx.runState.finalResponseMeta = null;
    ctx.runState.forceFinalNoTools = false;
    ctx.runState.toolLimitNoticeSent = false;
    // Start each run with no stop reason; the loop and run-step set it.
    ctx.runState.stopReason = null;
    ctx.runState.postToolProgressContinuationCount = 0;
    ctx.runState.localPreviewVerificationContinuationCount = 0;
    ctx.runState.codingActionCompletionContinuationCount = 0;
    ctx.runState._routeGroupResolved = false;

    // Adaptive limits based on intent classification
    const INTENT_LIMITS = {
      direct_action:  { maxTurns: 3,  maxTools: 6,  timeoutMs: 30000  },
      knowledge:      { maxTurns: 8,  maxTools: 15, timeoutMs: 120000 },
      conversational: { maxTurns: 2,  maxTools: 2,  timeoutMs: 15000  },
    };
    const baseLimits = INTENT_LIMITS[ctx.intent] || INTENT_LIMITS.knowledge;
    // Unified with coding mode on the WALL-CLOCK axis only. Keep the intent's
    // turn/tool caps (a conversational chat is still a 2-turn chat), but lift
    // the message-level deadline so slow local providers can complete
    // post-tool synthesis instead of being cut off at 15-30s.
    const limits = ctx.memdaCodingMode ? {
      maxTurns: Math.max(baseLimits.maxTurns, 12),
      maxTools: Math.max(baseLimits.maxTools, 24),
      timeoutMs: Math.max(baseLimits.timeoutMs, 1200000),
    } : {
      maxTurns: baseLimits.maxTurns,
      maxTools: baseLimits.maxTools,
      timeoutMs: Math.max(baseLimits.timeoutMs, 1200000),
    };
    const MAX_TURNS = limits.maxTurns;
    const MAX_TOOL_CALLS = ctx.opts.maxToolCalls != null ? ctx.opts.maxToolCalls : limits.maxTools;
    ctx.runState.toolCallCount = 0;
    let allowedTurns = MAX_TURNS;
    let codingTurnExtensionCount = 0;
    ctx.runState.invalidToolCallRepairCount = 0;
    // Unified with coding mode: same extension budget + same finalization
    // ceiling so post-tool synthesis isn't capped at 30s on the chat path.
    const MAX_CODING_TURN_EXTENSIONS = 8;
    const MESSAGE_TIMEOUT_MS = ctx.opts.timeoutMs || limits.timeoutMs;
    const FINALIZATION_TIMEOUT_MS = ctx.opts.finalizationTimeoutMs
      || Math.min(300000, Math.max(120000, Math.ceil(MESSAGE_TIMEOUT_MS * 0.5)));
    ctx.runState.messageDeadline = Date.now() + MESSAGE_TIMEOUT_MS;
    console.log('[chat] Intent:', ctx.intent, '| topics:', ctx.queryTopics.join(','), '| limits: turns=', MAX_TURNS, 'tools=', MAX_TOOL_CALLS, 'timeout=', MESSAGE_TIMEOUT_MS, 'ms');
    const resetFinalizationTimeout = () => ctx.resetTurnTimeout(FINALIZATION_TIMEOUT_MS);
    const canExtendCodingTurnBudget = () => ctx.memdaCodingMode
      && !ctx.codeReviewFastPath
      && codingTurnExtensionCount < MAX_CODING_TURN_EXTENSIONS
      && ctx.runState.toolCallCount < MAX_TOOL_CALLS
      && Date.now() < ctx.runState.messageDeadline;
    const extendCodingTurnBudget = (reason) => {
      if (!canExtendCodingTurnBudget()) return false;
      codingTurnExtensionCount += 1;
      allowedTurns += 1;
      console.log('[chat] Extending coding tool loop:', reason, '| extension', codingTurnExtensionCount, 'of', MAX_CODING_TURN_EXTENSIONS);
      return true;
    };
    const hasPrematureToolControlText = (responseLike, text) => Boolean(
      responseLike?.textToolCallFormat
      || responseLike?.incompleteTextToolCallMarkup
      || (Array.isArray(responseLike?.droppedTextToolCalls) && responseLike.droppedTextToolCalls.length > 0)
      || ctx.looksLikePrematureToolFollowupReply(text),
    );
    // Unified permissions are enforced by StreamProcessor, and the shared
    // TurnEngine is the only chat turn path: both env flags that used to
    // gate these are deleted, so there is no fallback left to test for.
    console.log('[chat] Shared TurnEngine path enabled');
    const runProviderTurn = async ({
      providerForTurn,
      modelForTurn,
      toolsForTurn,
      maxTokensForTurn,
      retries,
      turnIndex,
      requestMessages = ctx.messages,
      requestSystem = ctx.systemPrompt,
      reasoningOptions,
      signal,
    }) => {
      const activeProvider = providerForTurn || ctx.runState.provider;
      const activeModel = modelForTurn || ctx.runState.selectedModel;
      const request = {
        model: activeModel,
        sessionId: ctx.sessionId,
        maxTokens: maxTokensForTurn,
        system: requestSystem,
        cacheStableSystem: ctx.cacheStableSystem,
        messages: requestMessages,
        tools: toolsForTurn,
        ...(reasoningOptions || ctx.resolveCurrentReasoningOptions(activeProvider, activeModel)),
        promptCache: true,
        signal: signal || ctx.runState.controller.signal,
        // A route-group route captures the gateway's attribution
        // headers (x-portkey-last-used-option-index etc.) off the raw
        // response so the ledger can record which target actually served
        // the request — see packages/agent/llm/route-groups.js attributionFromResponse.
        ...(ctx.selectedRoute?.routeGroup ? {
          onResponseHeaders: (headers) => { ctx.runState._routeGroupResponseHeaders = headers; },
        } : {}),
      };
      // A route whose compiled form is {executor:true} (not
      // Portkey/OpenRouter-fallback) never reaches the gateway with a
      // multi-target config — the client-side executor picks a target by
      // actually calling it. Only for the FIRST turn of this message: once a
      // target has won, ctx.runState.provider is repointed at it (see
      // runRouteGroupProviderTurn) and every later turn is a normal single-
      // provider call, same as any other route.
      if (turnIndex === 0 && ctx.selectedRoute?.routeGroupExecutor && ctx.selectedRoute?.routeGroup && !ctx.runState._routeGroupResolved) {
        ctx.runState._routeGroupResolved = true;
        return runRouteGroupProviderTurn(ctx, request);
      }
      return ctx.runChatTurnWithEngine({
        provider: activeProvider,
        model: activeModel,
        request,
        sessionId: ctx.sessionId,
        cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
        turnIndex,
        retries,
        permissionService: ctx.chatPermissionService,
        runtimeProfile: ctx.memdaRuntimeProfile,
        headless: !ctx.interactiveChatPermissions,
        compactToolResult: ctx.compactToolResult,
        normalizeToolCallEvidence: ctx.normalizeToolCallEvidence,
        onProgress: ctx.onProgress,
        executeTool: makeExecuteTool(ctx, { provider: activeProvider, model: activeModel }),
      });
    };

    const chatStart = Date.now();
    // Card identity when the route names one, else the by-type markers (see chat/attempted-routes.js).
    const attemptedRoutes = markAttempted(new Set(), { providerId: ctx.selectedRoute?.providerId || null, types: [ctx.targetProviderType, ctx.runState.provider.type] });
    const primaryCircuit = !ctx._clientOverride
      ? await ctx._chatProviderModelCircuit([ctx.runState.provider.type, ctx.targetProviderType, ctx.selectedRoute.provider], ctx.runState.selectedModel, { allowProbe: true })
      : null;
    if (primaryCircuit) {
      let fallback = null;
      if (ctx._allowCrossProviderFallbackForTurn({
        opts: ctx.opts,
        memdaCodingMode: ctx.memdaCodingMode,
        provider: ctx.runState.provider,
        model: ctx.runState.selectedModel,
      })) {
        const fallbacks = await ctx._listChatProviderFallbacks({
          attemptedRoutes,
          providerError: { type: 'model_circuit_open' },
          taskType: ctx.opts.taskType || 'chat',
          opts: ctx.opts,
          providerAvailability: ctx.providerAvailability,
        }) || [];
        fallback = fallbacks[0] || null;
      }
      if (fallback) {
        const fromProvider = primaryCircuit.provider || ctx.targetProviderType;
        const fromModel = primaryCircuit.model || ctx.runState.selectedModel;
        ctx.runState.provider = ctx.withStablePromptCacheSession(ctx.withProviderMessageGuard(fallback.provider), ctx.sessionId, ctx.cacheStableSystem);
        ctx.runState.selectedModel = fallback.model;
        ctx.runState.usedProvider = fallback.provider.type || fallback.providerType;
        markAttempted(attemptedRoutes, { providerId: fallback.providerId, types: [fallback.providerType, fallback.provider?.type] });
        ctx.emitActiveModelProgress({
          provider: ctx.runState.usedProvider,
          model: ctx.runState.selectedModel,
          providerId: fallback.providerId || null,
          reason: 'model_circuit_open',
          fallback: true,
          fromProvider,
          fromModel,
        });
        ctx._recordChatCircuitRoutingNotice(primaryCircuit, fallback);
        try {
          ctx._telemetry.track('chat_provider_failover', {
            from_provider: fromProvider,
            from_model: fromModel,
            to_provider: fallback.providerType,
            to_model: fallback.model,
            reason: 'model_circuit_open',
          });
        } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
      } else {
        ctx._recordChatCircuitRoutingNotice(primaryCircuit, null);
        throw ctx._chatCircuitOpenError(primaryCircuit);
      }
    }
    const summarizeTimedOutChat = async () => {
      console.log('[chat] Message timeout reached after', Date.now() - chatStart, 'ms');
      ctx.messages.push({ role: 'user', content: '[System: Time limit reached. Please summarize your progress so far.]' });
      resetFinalizationTimeout();
      const timeoutResp = await ctx.runState.provider.chat({
        model: ctx.runState.selectedModel,
        maxTokens: 1024,
        system: ctx.systemPrompt,
        messages: ctx.messages,
        tools: [],
        ...ctx.resolveCurrentReasoningOptions(ctx.runState.provider, ctx.runState.selectedModel),
        promptCache: true,
        signal: ctx.runState.controller.signal,
      });
      ctx.runState.finalText = timeoutResp.content || ctx.runState.finalText || 'Time limit reached.';
      ctx.runState.lastTurnText = ctx.runState.finalText;
      ctx.runState.finalResponseMeta = {
        model: timeoutResp.model || ctx.runState.selectedModel,
        provider: timeoutResp.provider || ctx.runState.usedProvider || ctx.targetProviderType,
        usage: timeoutResp.usage || null,
        stopReason: timeoutResp.stopReason || 'deadline',
        deadlineSummary: true,
      };
    };
    const { TurnEngine } = require('../../runtime/turn-engine');
    const chatLoopEngine = new TurnEngine({
      policy: {
        mode: 'chat',
        onError: async ({ error }) => {
          if (error?.code !== 'MEMDA_TURN_DEADLINE' || error?.timeLimitPhase !== 'pre_step') return null;
          await summarizeTimedOutChat();
          return { action: 'stop', reason: 'deadline_summary' };
        },
      },
    });
    const chatLoopResult = await chatLoopEngine.runLoop({
      context: { mode: 'chat', sessionId: ctx.sessionId, channel: ctx.channel },
      state: { messages: ctx.messages },
      maxTurns: () => allowedTurns,
      signal: ctx.opts.abortSignal || null,
      deadlineMs: ctx.runState.messageDeadline,
      deadlineInFlight: false,
      perTurnTimeoutMs: ctx.opts.perTurnTimeoutMs || ctx.MAX_TURN_TIMEOUT_MS,
      runStep: async (stepArgs) => {
        const stepContext = {
          FINALIZATION_TIMEOUT_MS, MAX_TOOL_CALLS, MESSAGE_TIMEOUT_MS, RuntimeToolExecutor: ctx.RuntimeToolExecutor, TASK_CHANNEL_EXCLUDE: ctx.TASK_CHANNEL_EXCLUDE, _allowChatProviderFallback: ctx._allowChatProviderFallback,
          _allowCrossProviderFallbackForTurn: ctx._allowCrossProviderFallbackForTurn, _buildCodingActionContinuationNudge: ctx._buildCodingActionContinuationNudge, _cancelledError: ctx._cancelledError, _compactToolInputForHistory: ctx._compactToolInputForHistory, _formatInvalidToolCallNotice: ctx._formatInvalidToolCallNotice, _isProviderTimeout: ctx._isProviderTimeout,
          _isUserCancellation: ctx._isUserCancellation, _listChatFallbackRows: ctx._listChatFallbackRows, _listChatProviderFallbacks: ctx._listChatProviderFallbacks, _missingRequiredToolFields: ctx._missingRequiredToolFields, _postToolFinalizationFailureReply: ctx._postToolFinalizationFailureReply, _postToolSummaryFailureReply: ctx._postToolSummaryFailureReply,
          _postToolTimeoutReply: ctx._postToolTimeoutReply, _progressToolResultPayload: ctx._progressToolResultPayload, _telemetry: ctx._telemetry, allToolCalls: ctx.allToolCalls, allowedTurns, analyzeLocalPreviewClaims: ctx.analyzeLocalPreviewClaims,
          attemptedRoutes, buildLocalPreviewVerificationNudge: ctx.buildLocalPreviewVerificationNudge, buildRuntimePromptManifest: ctx.buildRuntimePromptManifest, channel: ctx.channel, chatContextWindow: ctx.chatContextWindow, chatStart,
          chatToolContextBase: ctx.chatToolContextBase, chatToolRegistry: ctx.chatToolRegistry, codeReviewFastPath: ctx.codeReviewFastPath, codingActionRequested: ctx.codingActionRequested, compactMessages: ctx.compactMessages, compactToolResult: ctx.compactToolResult,
          decorateProviderError: ctx.decorateProviderError, effectiveCwd: ctx.effectiveCwd, emitActiveModelProgress: ctx.emitActiveModelProgress, errorSink: ctx.errorSink, estimateMessagesTokens: ctx.estimateMessagesTokens, estimateTokens: ctx.estimateTokens,
          executeRuntimeTool: ctx.executeRuntimeTool, extendCodingTurnBudget, extractTextToolCalls: ctx.extractTextToolCalls, filterToolsForIntent: ctx.filterToolsForIntent, finalizationOptions: ctx.finalizationOptions, getDefaultProviderType: ctx.getDefaultProviderType,
          getRuntimeToolDefinitions: ctx.getRuntimeToolDefinitions, hasPrematureToolControlText, intent: ctx.intent, lastChatUsage: ctx.lastChatUsage, looksLikePrematureToolFollowupReply: ctx.looksLikePrematureToolFollowupReply, message: ctx.message,
          messages: ctx.messages, normalizeToolCall: ctx.normalizeToolCall, normalizeToolCallEvidence: ctx.normalizeToolCallEvidence, noteUsageTotals: ctx.noteUsageTotals, onProgress: ctx.onProgress,
          opts: ctx.opts, primaryProviderErrorContext: ctx.primaryProviderErrorContext, providerAvailability: ctx.providerAvailability, providerSignalForStep: ctx.providerSignalForStep, recordSessionMessage: ctx.recordSessionMessage, recordUsageLedger: ctx.recordUsageLedger,
          resetTurnTimeout: ctx.resetTurnTimeout, routingMessage: ctx.routingMessage, runProviderTurn, sessionId: ctx.sessionId, shouldCompact: ctx.shouldCompact, summarizeTimedOutChat,
          systemPrompt: ctx.systemPrompt, targetProviderType: ctx.targetProviderType, timings: ctx.timings, memdaCodingMode: ctx.memdaCodingMode, memdaRuntimeProfile: ctx.memdaRuntimeProfile,
          warnOnTextToolCallFormatMismatch: ctx.warnOnTextToolCallFormatMismatch, withProviderMessageGuard: ctx.withProviderMessageGuard, withStablePromptCacheSession: ctx.withStablePromptCacheSession, writeBrain: ctx.writeBrain,
          state: ctx.runState,
        };
        return ctx.runStepPhase(stepContext, stepArgs);
      },
    });

    // Map how the shared loop ended onto the stored stop reason. A run
    // that already stopped on the tool cap keeps 'tool_budget' — the loop
    // result describes the final turn, not the budget that forced finalization.
    if (!ctx.runState.stopReason) {
      const loopStop = chatLoopResult && chatLoopResult.stopReason;
      if (loopStop === 'max_turns') ctx.runState.stopReason = 'turn_budget';
      else if (loopStop === 'deadline' || loopStop === 'deadline_summary') ctx.runState.stopReason = 'timeout';
    }

  return { initialHistoryMessageCount, attemptedRoutes, hasPrematureToolControlText, resetFinalizationTimeout };

}

module.exports = { runChatProviderLoopPhase, runRouteGroupProviderTurn };
