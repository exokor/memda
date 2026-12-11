'use strict';

const crypto = require('crypto');
const {
  AttemptStopKind,
  AttemptErrorKind,
  createAttemptResult,
} = require('./goal-state');
const { normalizeArtifactManifest } = require('./artifact-manifest');

function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function nonNegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function valueId(value) {
  if (!value || typeof value !== 'object') return '';
  return firstText(value.toolCallId, value.tool_call_id, value.toolUseId, value.tool_use_id, value.id);
}

function collectToolEvents(raw, providerRunId) {
  if (Array.isArray(raw?.toolEvents)) return raw.toolEvents;
  const events = [];
  for (const [stepIndex, turn] of (Array.isArray(raw?.log) ? raw.log : []).entries()) {
    const turnNo = Number.isSafeInteger(turn?.turn) ? turn.turn : stepIndex;
    const calls = Array.isArray(turn?.toolCalls) ? turn.toolCalls : [];
    const results = Array.isArray(turn?.toolResults) ? turn.toolResults : [];
    const unmatchedResults = results.map((result, index) => ({ result, index, used: false }));

    for (const [callIndex, call] of calls.entries()) {
      const callId = valueId(call);
      const match = callId
        ? unmatchedResults.find((entry) => !entry.used && valueId(entry.result) === callId)
        : null;
      if (match) match.used = true;
      events.push({
        sourceEventId: `${providerRunId}:step:${stepIndex}:turn:${turnNo}:call:${callIndex}`,
        type: match ? 'tool_pair' : 'tool_call',
        toolCallId: callId || null,
        toolName: firstText(call?.name, call?.tool, call?.toolName, call?.tool_name) || 'tool',
        input: call?.input ?? call?.args ?? {},
        result: match ? match.result : null,
      });
    }

    for (const entry of unmatchedResults) {
      if (entry.used) continue;
      const resultId = valueId(entry.result);
      events.push({
        sourceEventId: `${providerRunId}:step:${stepIndex}:turn:${turnNo}:result:${entry.index}`,
        type: 'tool_result',
        toolCallId: resultId || null,
        toolName: firstText(entry.result?.name, entry.result?.tool, entry.result?.toolName, entry.result?.tool_name) || 'tool',
        input: null,
        result: entry.result,
      });
    }
  }
  return events;
}

function candidateAnswer(raw, providerRunId) {
  if (raw?.candidateAnswer === null || raw?.finalAnswerDelivered === false) return null;
  const text = firstText(raw?.candidateAnswer?.text, raw?.output, raw?.reply);
  if (!text) return null;
  return {
    text,
    transcriptRef: firstText(
      raw?.candidateAnswer?.transcriptRef,
      raw?.transcriptRef,
      raw?.messageId,
    ) || `transcript:${providerRunId}`,
  };
}

function resultFromExchange(raw, request, capturedEvents) {
  const usage = raw?.usage || {};
  const artifacts = Array.isArray(raw?.artifacts)
    ? normalizeArtifactManifest({ artifacts: raw.artifacts }, { cwd: request.options?.cwd }).artifacts
    : [];
  return createAttemptResult({
    goalId: request.goalId,
    attemptNo: request.attemptNo,
    providerRunId: request.providerRunId,
    stopKind: raw?.stopKind,
    candidateAnswer: candidateAnswer(raw, request.providerRunId),
    emittedEvents: Array.isArray(raw?.emittedEvents) ? raw.emittedEvents : capturedEvents,
    providerStopReason: raw?.providerStopReason ?? null,
    waitState: raw?.waitState ?? null,
    error: raw?.error ?? null,
    toolEvents: collectToolEvents(raw, request.providerRunId),
    changedFiles: Array.isArray(raw?.changedFiles) ? raw.changedFiles : [],
    artifacts,
    usage: {
      inputTokens: nonNegativeInteger(usage.inputTokens ?? usage.input),
      outputTokens: nonNegativeInteger(usage.outputTokens ?? usage.output),
      costUsd: nonNegativeNumber(usage.costUsd ?? raw?.costUsd ?? raw?.cost),
    },
    modelTodos: Array.isArray(raw?.modelTodos)
      ? raw.modelTodos
      : (Array.isArray(raw?.todos) ? raw.todos : []),
    modelTransitionProposal: raw?.modelTransitionProposal ?? null,
    modelBlockerText: raw?.modelBlockerText ?? null,
  });
}

function errorAttemptResult(error, request, emittedEvents) {
  if (error?.attemptWait === true && error.waitState) {
    const approval = error.waitState.kind === 'approval';
    return createAttemptResult({
      goalId: request.goalId,
      attemptNo: request.attemptNo,
      providerRunId: request.providerRunId,
      stopKind: approval ? AttemptStopKind.WAITING_APPROVAL : AttemptStopKind.WAITING_INPUT,
      candidateAnswer: null,
      emittedEvents,
      providerStopReason: 'tool_wait',
      waitState: error.waitState,
      error: null,
      toolEvents: [], changedFiles: [], artifacts: [],
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      modelTodos: [], modelTransitionProposal: null, modelBlockerText: null,
    });
  }
  const cancelled = request.signal?.aborted
    || error?.name === 'AbortError'
    || error?.code === 'ABORT_ERR'
    || error?.code === 'MEMDA_CANCELLED'
    || error?.providerError?.channelCode === 'aborted_user';
  const providerError = error?.providerError || null;
  const kind = cancelled
    ? AttemptErrorKind.USER_INTERRUPT
    : (providerError ? AttemptErrorKind.PROVIDER_ERROR : AttemptErrorKind.RUNTIME_ERROR);
  const message = firstText(
    providerError?.userMessage,
    providerError?.rawMessage,
    error?.message,
  ) || 'Attempt exchange failed';
  const codeValue = providerError?.channelCode
    ?? providerError?.type
    ?? error?.code
    ?? error?.name
    ?? null;
  return createAttemptResult({
    goalId: request.goalId,
    attemptNo: request.attemptNo,
    providerRunId: request.providerRunId,
    stopKind: cancelled ? AttemptStopKind.USER_INTERRUPT : AttemptStopKind.PROVIDER_ERROR,
    candidateAnswer: null,
    emittedEvents,
    providerStopReason: codeValue == null ? null : String(codeValue),
    waitState: null,
    error: {
      kind,
      code: codeValue == null ? null : String(codeValue),
      message,
      retryable: typeof providerError?.retryable === 'boolean' ? providerError.retryable : null,
      providerError,
    },
    toolEvents: [],
    changedFiles: [],
    artifacts: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    modelTodos: [],
    modelTransitionProposal: null,
    modelBlockerText: null,
  });
}

function normalizeRequest(request, idFactory) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('attempt request must be an object');
  }
  const options = request.options && typeof request.options === 'object' ? request.options : {};
  const providerRunId = String(request.providerRunId || options.runId || idFactory()).trim();
  return {
    goalId: String(request.goalId || '').trim(),
    attemptNo: request.attemptNo,
    providerRunId,
    prompt: String(request.prompt ?? request.continuation ?? ''),
    options,
    inputQueue: request.inputQueue ?? options.inputQueue,
    signal: request.signal || options.signal || options.abortSignal || null,
  };
}

class AttemptExecutor {
  constructor({
    runExchange = null,
    runCompatibility = null,
    releaseExchange = null,
    idFactory = () => crypto.randomUUID(),
  } = {}) {
    if (!runExchange || !runCompatibility || !releaseExchange) {
      const orchestrator = require('../../coding-orchestrator');
      runExchange ||= orchestrator.runAgentExchange;
      runCompatibility ||= orchestrator.runAgentLoop;
      releaseExchange ||= orchestrator.releaseAgentExchange;
    }
    if (typeof runExchange !== 'function') throw new TypeError('runExchange must be a function');
    if (typeof runCompatibility !== 'function') throw new TypeError('runCompatibility must be a function');
    if (typeof releaseExchange !== 'function') throw new TypeError('releaseExchange must be a function');
    if (typeof idFactory !== 'function') throw new TypeError('idFactory must be a function');
    this.runExchange = runExchange;
    this.runCompatibility = runCompatibility;
    this.releaseExchange = releaseExchange;
    this.idFactory = idFactory;
  }

  async run(request) {
    const normalized = normalizeRequest(request, this.idFactory);
    const emittedEvents = [];
    const callerProgress = normalized.options.onProgress;
    const onProgress = (...args) => {
      if (args[0] && typeof args[0] === 'object') emittedEvents.push(args[0]);
      return typeof callerProgress === 'function' ? callerProgress(...args) : undefined;
    };
    const exchangeOptions = {
      ...normalized.options,
      goalId: normalized.goalId,
      attemptNo: normalized.attemptNo,
      runId: normalized.providerRunId,
      inputQueue: normalized.inputQueue,
      signal: normalized.signal,
      abortSignal: normalized.signal,
      onProgress,
    };
    let raw;
    try {
      raw = await this.runExchange(normalized.prompt, exchangeOptions);
    } catch (error) {
      return errorAttemptResult(error, normalized, emittedEvents);
    }
    try {
      return resultFromExchange(raw || {}, normalized, emittedEvents);
    } finally {
      await this.releaseExchange(raw);
    }
  }

  runCompatible(prompt, options = {}) {
    return this.runCompatibility(prompt, options);
  }
}

function createAttemptCompatibilityAdapter(executor) {
  if (!executor || typeof executor.runCompatible !== 'function') {
    throw new TypeError('attempt executor must implement runCompatible(prompt, options)');
  }
  return function runAgentLoopCompatibilityAdapter(prompt, options = {}) {
    return executor.runCompatible(prompt, options);
  };
}

module.exports = {
  AttemptExecutor,
  createAttemptCompatibilityAdapter,
};
