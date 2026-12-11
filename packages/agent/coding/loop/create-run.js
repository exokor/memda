'use strict';

const crypto = require('node:crypto');
const { intFlag } = require('../../lib/env-flags');

function cancellationError() {
  const error = new Error('Cancelled');
  error.code = 'MEMDA_CANCELLED';
  return error;
}

function attemptToolResultFact(record, authoritativeId) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const nested = record.result;
  const ok = typeof record.ok === 'boolean'
    ? record.ok
    : (typeof record.envelope?.ok === 'boolean'
      ? record.envelope.ok
      : (typeof nested?.ok === 'boolean'
        ? nested.ok
        : (nested?.error == null && record.error == null ? null : false)));
  return { ...record, toolCallId: authoritativeId, ...(typeof ok === 'boolean' ? { ok } : {}) };
}

function createAttemptToolLedger({ providerRunId }) {
  const events = [];
  let stepOrdinal = 0;
  const idOf = (value) => String(
    value?.toolCallId || value?.tool_call_id || value?.toolUseId || value?.tool_use_id || value?.id || '',
  );
  const append = (calls = [], results = [], turnIndex = 0) => {
    const ordinal = stepOrdinal++;
    const unmatched = results.map((result, index) => ({ result, index, used: false }));
    for (const [callIndex, call] of calls.entries()) {
      const callId = idOf(call);
      const match = callId ? unmatched.find((entry) => !entry.used && idOf(entry.result) === callId) : null;
      if (match) match.used = true;
      events.push({
        sourceEventId: `${providerRunId}:step:${ordinal}:turn:${turnIndex}:call:${callIndex}`,
        type: match ? 'tool_pair' : 'tool_call',
        toolCallId: callId || null,
        toolName: String(call?.name || call?.tool || call?.toolName || call?.tool_name || 'tool'),
        input: call?.input ?? call?.args ?? {},
        result: match ? attemptToolResultFact(match.result, callId) : null,
      });
    }
    for (const entry of unmatched) {
      if (entry.used) continue;
      const resultId = idOf(entry.result);
      events.push({
        sourceEventId: `${providerRunId}:step:${ordinal}:turn:${turnIndex}:result:${entry.index}`,
        type: 'tool_result',
        toolCallId: resultId || null,
        toolName: String(entry.result?.name || entry.result?.tool || entry.result?.toolName || entry.result?.tool_name || 'tool'),
        input: null,
        result: entry.result,
      });
    }
  };
  return Object.freeze({ events, append });
}

function createRunAccounting({
  sid,
  opts = {},
  emitProgress,
  getModel,
  getProvider,
  dependencies = {},
}) {
  const {
    appendRuntimeEvent,
    bestEffortTelemetry,
    recordModelUsage,
    runMetrics,
    usageUtil,
  } = dependencies;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCostUsd = 0;
  let unpricedContributionCount = 0;
  let lastRawUsage = null;
  let usageRequestSeq = 0;
  const executionId = String(opts.runId || opts._journalRunId || crypto.randomUUID());
  const usageContributions = new Map();
  const explicitRequestIds = new Map();

  const providerType = () => getProvider()?.type || '';
  const modelId = () => getModel() || '';
  let latestModelId = modelId();
  let latestProviderType = providerType();
  const providerIdentity = (provider) => {
    if (typeof provider === 'string' && provider.trim()) return provider.trim();
    if (!provider || typeof provider !== 'object') return null;
    for (const value of [provider.type, provider.id, provider.providerId]) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  };
  const servedProviderType = (turn) => {
    const provider = providerIdentity(turn?.provider);
    if (provider) return provider;
    return providerType();
  };
  const servedModelId = (turn) => typeof turn?.model === 'string' && turn.model.trim() ? turn.model : modelId();
  const usageValue = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
  };
  const explicitRequestId = (turn) => {
    const raw = turn?.raw && typeof turn.raw === 'object' ? turn.raw : {};
    const rawUsage = raw.usage && typeof raw.usage === 'object' ? raw.usage : {};
    for (const value of [
      turn?.requestId, turn?.request_id, turn?.responseId, turn?.response_id, turn?.id,
      raw.requestId, raw.request_id, raw.responseId, raw.response_id, raw.id,
      rawUsage.requestId, rawUsage.request_id, rawUsage.responseId, rawUsage.response_id, rawUsage.id,
    ]) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  };
  const requestIdFor = (turn, turnIndex) => {
    const explicitId = explicitRequestId(turn);
    const raw = turn?.raw && typeof turn.raw === 'object' ? turn.raw : {};
    const route = String(turn?.routeLabel || turn?.routeId || raw.routeLabel || raw.route_id || raw.routeId || '').trim();
    const scope = `${servedProviderType(turn)}${route ? `:${route}` : ''}`;
    if (explicitId) {
      const key = `${scope}:${explicitId}`;
      if (!explicitRequestIds.has(key)) {
        explicitRequestIds.set(key, `${executionId}:turn:${turnIndex}:sequence:${usageRequestSeq++}:provider:${scope}:${explicitId}`);
      }
      return { explicitId: key, requestId: explicitRequestIds.get(key) };
    }
    return { explicitId: null, requestId: `${executionId}:turn:${turnIndex}:sequence:${usageRequestSeq++}` };
  };
  const lineageMetadata = (turn) => {
    const originPromptId = opts.originPromptId || opts.currentMessageId || opts.clientMessageId;
    const parentAgentRunId = opts.parentAgentRunId || opts.parentRunId;
    const requestedModel = opts.model || opts.requestedModel;
    const requestedProvider = providerIdentity(opts.requestedProvider) || providerIdentity(opts.provider);
    const appliedEffort = turn?.reasoningEffortApplied ?? turn?.appliedEffort ?? opts.appliedEffort ?? opts.reasoningEffort;
    return {
      ...(originPromptId ? { originPromptId } : {}),
      agentRunId: executionId,
      ...(parentAgentRunId ? { parentAgentRunId } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      ...(requestedProvider ? { requestedProvider } : {}),
      ...(appliedEffort ? { appliedEffort } : {}),
    };
  };
  const noteTurnCost = (costUsd) => {
    if (costUsd == null) return null;
    const value = Number(costUsd);
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const replaceContribution = (key, contribution) => {
    const prior = usageContributions.get(key);
    if (prior) {
      totalInput -= prior.input;
      totalOutput -= prior.output;
      if (prior.cost == null) unpricedContributionCount -= 1;
      else totalCostUsd -= prior.cost;
    }
    totalInput += contribution.input;
    totalOutput += contribution.output;
    if (contribution.cost == null) unpricedContributionCount += 1;
    else totalCostUsd += contribution.cost;
    usageContributions.set(key, contribution);
  };
  const recordUsageRuntimeEvent = (type, detail = {}) => {
    bestEffortTelemetry('coding.runtime_event.usage', () => appendRuntimeEvent?.({
      source: 'memda.coding',
      event_type: type,
      session_id: sid,
      channel: 'coding',
      turn_id: detail.turn == null ? null : String(detail.turn),
      status: type === 'model_call_usage_recorded' ? 'recorded' : 'missing',
      summary: detail.reason || detail.cost_source || type,
      provider: providerType(),
      model: modelId(),
      reason: detail.reason || null,
      turn: detail.turn,
      detail,
    }));
  };
  const recordTurnUsageLedger = (rawUsage, turn, turnIndex, attribution) => {
    if (!rawUsage) {
      const detail = { source: 'memda.coding', turn: turnIndex, reason: 'provider_response_missing_usage' };
      emitProgress({ type: 'model_call_usage_missing', detail });
      recordUsageRuntimeEvent('model_call_usage_missing', detail);
      return;
    }
    bestEffortTelemetry('coding.run_metrics.usage', () => runMetrics?.recordUsage?.(rawUsage, { turnIndex }));
    try {
      const usageCost = usageUtil.costFor(rawUsage, attribution.modelId, attribution.providerType);
      const lineage = lineageMetadata(turn);
      const row = recordModelUsage?.({
        source: 'memda.coding',
        feature: 'coding_turn',
        sessionId: sid,
        messageId: opts.currentMessageId || opts.clientMessageId || null,
        providerType: attribution.providerType,
        modelId: attribution.modelId,
        requestId: attribution.requestId,
        executionId,
        originPromptId: lineage.originPromptId || null,
        agentRunId: executionId,
        parentAgentRunId: lineage.parentAgentRunId || null,
        requestedModelId: lineage.requestedModel || null,
        usageFinal: attribution.usageFinal,
        usage: usageUtil.normalizeUsage(rawUsage, { model: attribution.modelId, provider: attribution.providerType }),
        stopReason: rawUsage.stopReason || null,
        costUsd: usageCost,
        costSource: Number.isFinite(usageCost) ? 'memda.usage' : null,
        workflowId: opts.workflowId || null,
        workflowRunId: opts.workflowRunId || null,
        workflowNodeId: opts.workflowNodeId || null,
        reasoningEffort: attribution.appliedEffort || opts.reasoningEffort || null,
        provenance: opts.provenance,
        metadata: {
          turn: turnIndex, runtimeMode: opts.mode || 'executing', usageFinal: attribution.usageFinal, ...lineage,
        },
      });
      const detail = {
        source: 'memda.coding',
        turn: turnIndex,
        ledger_id: row?.id || null,
        cost_source: row?.cost_source || null,
      };
      emitProgress({ type: 'model_call_usage_recorded', detail });
      recordUsageRuntimeEvent('model_call_usage_recorded', detail);
    } catch (error) {
      const detail = {
        source: 'memda.coding',
        turn: turnIndex,
        reason: 'ledger_record_failed',
        error: error?.message || String(error || ''),
      };
      emitProgress({ type: 'model_call_usage_missing', detail });
      recordUsageRuntimeEvent('model_call_usage_missing', detail);
    }
  };
  const emitUsageSnapshot = (rawUsage) => {
    if (rawUsage) lastRawUsage = rawUsage;
    bestEffortTelemetry('coding.usage_snapshot', () => {
      const capacity = usageUtil.resolveContextCapacity({
        model: latestModelId,
        provider: latestProviderType,
        providerClient: getProvider(),
        contextWindow: opts.contextWindow || opts.modelContextWindow || opts.maxContextTokens,
      });
      emitProgress({
        type: 'usage',
        usage: usageUtil.usageSnapshot({
          rawUsage: lastRawUsage,
          cumulativeInput: totalInput,
          cumulativeOutput: totalOutput,
          costUsd: unpricedContributionCount ? null : totalCostUsd,
          model: latestModelId,
          provider: latestProviderType,
          contextWindow: capacity.tokens,
          contextWindowSource: capacity.source,
        }),
      });
    });
  };
  const recordTurn = (turn, turnIndex) => {
    const rawUsage = turn.raw?.usage || turn.usage;
    const model = servedModelId(turn);
    const provider = servedProviderType(turn);
    const request = requestIdFor(turn, turnIndex);
    const usageFinal = Object.hasOwn(turn, 'usageFinal')
      ? turn.usageFinal
      : (Object.hasOwn(turn, 'finalUsage')
        ? turn.finalUsage
        : (['completed', 'complete', 'done', 'finished'].includes(String(turn.status || '').toLowerCase()) ? true : null));
    latestModelId = model;
    latestProviderType = provider;
    const contribution = {
      input: usageValue(turn.usage?.input),
      output: usageValue(turn.usage?.output),
      cost: null,
    };
    if (turn.usageProvided !== false && turn.usage) {
      contribution.cost = noteTurnCost(usageUtil.costFor(turn.usage, model, provider));
      replaceContribution(request.explicitId || request.requestId, contribution);
      recordTurnUsageLedger(rawUsage, turn, turnIndex, {
        modelId: model, providerType: provider, requestId: request.requestId,
        appliedEffort: turn.reasoningEffortApplied ?? turn.appliedEffort ?? opts.appliedEffort ?? opts.reasoningEffort,
        usageFinal,
      });
      emitUsageSnapshot(turn.usage);
    } else {
      replaceContribution(request.explicitId || request.requestId, contribution);
      recordTurnUsageLedger(null, turn, turnIndex, {
        modelId: model, providerType: provider, requestId: request.requestId, usageFinal,
      });
    }
  };
  const snapshot = () => ({
    inputTokens: totalInput,
    outputTokens: totalOutput,
    costUsd: totalCostUsd,
    costKnown: unpricedContributionCount === 0,
    lastRawUsage,
  });
  const transcriptUsageFields = () => ({
    tokens: {
      input: totalInput,
      output: totalOutput,
      cost_usd: unpricedContributionCount ? null : totalCostUsd,
    },
    usage: lastRawUsage
      ? usageUtil.normalizeUsage(lastRawUsage, { model: latestModelId, provider: latestProviderType })
      : null,
    cost: unpricedContributionCount ? null : totalCostUsd,
  });
  return Object.freeze({
    contextOccupancy: () => (lastRawUsage
      ? usageUtil.contextOccupancy(lastRawUsage, { model: latestModelId, provider: latestProviderType })
      : null),
    lastRawUsage: () => lastRawUsage,
    recordTurn,
    snapshot,
    transcriptUsageFields,
  });
}

function createRunKernel({ sid, prompt, opts = {}, onProgress, dependencies = {} }) {
  const {
    CodingEvents, activityLog, bestEffortTelemetry, isInteractiveRun,
    progressEmitter, resolveAgentTurnBudget, resolveRunTimeoutMs,
  } = dependencies;
  bestEffortTelemetry('coding.activity_log.start', () => activityLog().log({
    session_id: sid, type: 'coding_start', title: 'Coding session started', body: prompt.slice(0, 200),
  }));
  const events = opts.events || new CodingEvents();
  const emittedEvents = [];
  const emitProgress = (event) => {
    const full = { sessionId: sid, ...event };
    emittedEvents.push(full);
    if (onProgress) bestEffortTelemetry('coding.progress.callback', () => onProgress(full));
    bestEffortTelemetry('coding.progress.emitter', () => progressEmitter.emit('progress', full));
    if (events) bestEffortTelemetry('coding.progress.events_bus', () => events.emit('progress', full));
  };
  const externalSignal = opts.signal || opts.abortSignal || null;
  const externalAbortError = cancellationError;
  const throwIfExternalAbort = () => {
    if (externalSignal?.aborted) throw externalAbortError();
  };
  const withExternalAbort = (promise) => {
    if (!externalSignal) return promise;
    if (externalSignal.aborted) return Promise.reject(externalAbortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(externalAbortError());
      externalSignal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(resolve, reject).finally(() => {
        bestEffortTelemetry('coding.abort_listener.remove', () => externalSignal.removeEventListener('abort', onAbort));
      });
    });
  };
  const withAbortSignal = (promise, signal) => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason || externalAbortError());
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (operation, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.('abort', onAbort);
        operation(value);
      };
      const onAbort = () => finish(reject, signal.reason || externalAbortError());
      signal.addEventListener?.('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
    });
  };
  const linkExternalAbort = (controller) => {
    if (!externalSignal || !controller) return () => {};
    if (externalSignal.aborted) {
      bestEffortTelemetry('coding.abort_controller.abort', () => controller.abort());
      return () => {};
    }
    const onAbort = () => bestEffortTelemetry('coding.abort_controller.abort', () => controller.abort());
    externalSignal.addEventListener('abort', onAbort, { once: true });
    return () => bestEffortTelemetry(
      'coding.abort_listener.remove', () => externalSignal.removeEventListener('abort', onAbort),
    );
  };
  const interactiveRun = isInteractiveRun(opts);
  const timeout = resolveRunTimeoutMs(opts);
  const requestedAbsoluteDeadline = Number(opts.absoluteDeadlineMs);
  const deadline = Number.isFinite(requestedAbsoluteDeadline) && requestedAbsoluteDeadline > 0
    ? requestedAbsoluteDeadline : (timeout > 0 ? Date.now() + timeout : Infinity);
  const initialWindowMs = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : Infinity;
  const defaultReserve = Number.isFinite(initialWindowMs) && initialWindowMs > 0
    ? Math.min(30_000, Math.max(1, Math.floor(initialWindowMs * 0.1))) : 0;
  const configuredReserve = opts.deadlineWrapupReserveMs
    ?? intFlag('MEMDA_DEADLINE_WRAPUP_RESERVE_MS', defaultReserve);
  const deadlineWrapupReserveMs = Number.isFinite(deadline)
    ? Math.max(0, Math.min(Math.max(0, deadline - Date.now()), Number(configuredReserve ?? defaultReserve) || 0)) : 0;
  const attemptTools = createAttemptToolLedger({ providerRunId: String(opts.runId || opts._journalRunId || sid) });
  return {
    events, emittedEvents, emitProgress, externalSignal, externalAbortError,
    throwIfExternalAbort, withExternalAbort, withAbortSignal, linkExternalAbort,
    interactiveRun, timeout, deadline, deadlineWrapupReserveMs,
    turns: resolveAgentTurnBudget({ interactive: interactiveRun, maxTurns: opts.maxTurns }),
    log: [], attemptToolEvents: attemptTools.events, appendAttemptToolFacts: attemptTools.append,
  };
}

module.exports = {
  attemptToolResultFact,
  cancellationError,
  createAttemptToolLedger,
  createRunAccounting,
  createRunKernel,
};
