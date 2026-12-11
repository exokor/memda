'use strict';

const { StreamProcessor } = require('../coding/stream-processor');
const { normalizeToolCall } = require('../llm/text-tool-calls');
const { TurnEngine } = require('../runtime/turn-engine');

// The shared TurnEngine IS the chat turn
// engine — the env flag that used to gate it and the legacy non-engine branch it
// fell back to (chat/phases/provider-loop.js) are both deleted, along with the
// per-call engine opt-out. There is nothing left to decide, so nothing here
// decides it.

function projectChatProgressEvent(event = {}) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'tool_call') {
    if (!event.summary) return null; // Drop raw model tool_call; keep the processor's "Running..." event.
    return event;
  }
  if (event.type === 'tool_result') {
    return {
      ...event,
      result: progressToolResultPayload(event.result !== undefined ? event.result : (event.error ? { error: event.error } : null)),
    };
  }
  if (
    event.type === 'permission_request'
    || event.type === 'permission_resolved'
    || event.type === 'error'
  ) {
    return event;
  }
  return null;
}

function safeJson(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function progressToolResultPayload(result) {
  const resultStr = safeJson(result);
  if (result && typeof result === 'object' && result.external_action === true && result.action) {
    return resultStr;
  }
  return resultStr.slice(0, 2000);
}

function buildEngineToolOutputs(turnResult = {}, {
  compactToolResult,
  normalizeToolCallEvidence,
} = {}) {
  const calls = (turnResult.toolCalls || []).map((call) => normalizeToolCall(call));
  const callsById = new Map(calls.map((call) => [String(call.id || ''), call]));
  return (turnResult.toolResults || []).map((entry = {}) => {
    const call = callsById.get(String(entry.toolCallId || entry.id || '')) || {};
    const name = entry.name || call.name || call.tool || '';
    const input = call.input || call.args || {};
    const result = entry.result !== undefined
      ? entry.result
      : { error: entry.error || 'Tool execution failed' };
    const resultStr = safeJson(result);
    const content = typeof compactToolResult === 'function'
      ? compactToolResult(name, resultStr)
      : resultStr;
    const evidence = typeof normalizeToolCallEvidence === 'function'
      ? normalizeToolCallEvidence({ name, input }, result)
      : { ok: !entry.error && !(result && typeof result === 'object' && result.error) };
    const isError = evidence.ok === false;
    return {
      message: {
        type: 'tool_result',
        tool_use_id: entry.toolCallId || call.id,
        content,
        is_error: isError,
      },
      call: {
        id: entry.toolCallId || call.id,
        tool: name,
        name,
        args: input,
        input,
        result,
        ok: evidence.ok === true,
        result_summary: isError ? 'Tool returned unsuccessful evidence' : 'Completed',
        error: isError ? (result?.error || entry.error || true) : false,
      },
    };
  });
}

async function runChatTurnWithEngine({
  provider,
  model,
  request,
  sessionId,
  cwd,
  turnIndex = 0,
  retries = 2,
  executeTool,
  permissionService = null,
  runtimeProfile = null,
  headless = false,
  toolExecutorHandlesPermissions = false,
  onProgress,
  compactToolResult,
  normalizeToolCallEvidence,
  now,
} = {}) {
  if (!provider) throw new Error('runChatTurnWithEngine requires provider');
  if (typeof executeTool !== 'function') {
    throw new Error('runChatTurnWithEngine requires executeTool');
  }

  const processor = new StreamProcessor({
    provider,
    model,
    toolExecutor: executeTool,
    toolExecutorHandlesPermissions,
    permissionService,
    runtimeProfile,
    emitLaneEvents: false,
    headless,
    artifactStore: false,
    inStreamTools: true,
    providerRetries: retries,
    transformProviderRequest: (providerRequest) => providerRequest,
    now,
  });
  const textToolRecoveryEvents = [];
  if (typeof onProgress === 'function') {
    processor.on('event', (event) => {
      if (event?.type === 'text_tool_call_recovery') {
        textToolRecoveryEvents.push(event);
      }
      const projected = projectChatProgressEvent(event);
      if (projected) onProgress(projected);
    });
  } else {
    processor.on('event', (event) => {
      if (event?.type === 'text_tool_call_recovery') {
        textToolRecoveryEvents.push(event);
      }
    });
  }
  const engine = new TurnEngine({
    processor,
    policy: { mode: 'chat' },
  });
  const turnResult = await engine.runTurn({
    ...(request || {}),
    sessionId,
    cwd,
    threadId: sessionId,
    turnId: `chat-turn-${turnIndex}`,
  }, {
    mode: 'chat',
    turnIndex,
  });

  if (turnResult.status === 'error') {
    const providerError = turnResult.providerError || null;
    const rawMessage = turnResult.errors?.[0] || providerError?.rawMessage || providerError?.message || providerError?.userMessage;
    const err = new Error(rawMessage || 'Chat provider turn failed');
    err.providerError = providerError;
    err.rawTurn = turnResult;
    throw err;
  }

  const toolCalls = (turnResult.toolCalls || []).map((call) => normalizeToolCall(call));
  return {
    content: turnResult.text || '',
    reasoningContent: turnResult.reasoning || '',
    toolCalls,
    usage: turnResult.usageProvided ? turnResult.usage : (turnResult.usage || null),
    model: turnResult.model || model,
    provider: turnResult.provider || provider.type || provider.provider || null,
    stopReason: turnResult.stopReason || '',
    latencyMs: turnResult.engine?.latencyMs || null,
    // Only set the key when the adapter actually applied a value.
    // chat.js:2499 reads this with `??`, so absent OR null falls back to
    // the caller's requested effort; only a concrete string is the applied
    // truth for every adapter that never sets this.
    ...(turnResult.reasoningEffortApplied !== undefined ? { reasoningEffortApplied: turnResult.reasoningEffortApplied } : {}),
    reasoningDegraded: turnResult.reasoningDegraded || null,
    textToolCallFormat: turnResult.textToolCallFormat || textToolRecoveryEvents[0]?.format || null,
    recoveredTextToolCalls: [
      ...(turnResult.recoveredTextToolCalls || []),
      ...textToolRecoveryEvents.flatMap((event) => event.recovered || []),
    ],
    droppedTextToolCalls: [
      ...(turnResult.droppedTextToolCalls || []),
      ...textToolRecoveryEvents.flatMap((event) => event.dropped || []),
    ],
    incompleteTextToolCallMarkup: Boolean(turnResult.incompleteTextToolCallMarkup),
    _engineTurn: turnResult,
    _engineToolOutputs: buildEngineToolOutputs(turnResult, {
      compactToolResult,
      normalizeToolCallEvidence,
    }),
  };
}

module.exports = {
  buildEngineToolOutputs,
  projectChatProgressEvent,
  runChatTurnWithEngine,
};
