'use strict';

const { buildRuntimeToolResultEnvelope } = require('../runtime/tool-result-envelope');
const { EventName, Confidence, classifyToolFailure } = require('./lane-events');
const { classifyActionMemoryOutcome } = require('./action-memory-outcome');

async function persistToolResultBeforeProjection(
  lifecycleRecorder,
  event,
  { envelope = null, verdict, error = null } = {},
  project,
) {
  if (typeof project !== 'function') throw new TypeError('tool result projection requires project');
  await lifecycleRecorder?.recordToolTerminal?.({
    callId: event?.toolCallId || event?.id,
    name: event?.name || event?.tool || '',
    verdict,
    envelope,
    error,
  });
  return project(event);
}

async function recordPermissionDeniedToolResult(processor, call, state, { sessionId, cwd, permission, startedAt }) {
  const denied = permission?.permission || permission || {};
  const message = `Permission denied: ${denied.reason || denied.message || denied.decision || 'deny'}`;
  const result = { error: message };
  const envelope = buildRuntimeToolResultEnvelope({
    call,
    spec: { name: call.name },
    result,
    error: new Error(message),
    startedAt,
    endedAt: Date.now(),
    now: processor.now,
  });
  state.toolErrors.push(message);
  if (!processor._appendToolResult(state, { toolCallId: call.id, name: call.name, result, error: message, envelope })) return;
  await processor._runtimeItem(sessionId, cwd, {
    threadId: state.threadId,
    turnId: state.turnId,
    itemId: call.id,
    role: 'tool',
    status: 'failed',
    name: call.name,
    data: { error: message, envelope },
  });
  await processor._record(sessionId, cwd, 'tool', {
    state: 'error',
    toolCallId: call.id,
    name: call.name,
    input: call.input,
    error: message,
    envelope,
  });
  await persistToolResultBeforeProjection(processor.lifecycleRecorder, {
    type: 'tool_result',
    id: call.id,
    toolCallId: call.id,
    tool: call.name,
    name: call.name,
    summary: `Failed ${call.name}`,
    error: message,
  }, { envelope, verdict: 'blocked', error: message }, (event) => processor._emit(event));
  await processor._laneEvent({
    name: EventName.TOOL_FAILED,
    sessionId,
    cwd,
    provider: state.provider,
    model: state.model,
    runId: state.messageId,
    failureClass: classifyToolFailure(result, new Error(message)),
    reason: message,
    confidence: Confidence.HIGH,
    data: { toolCallId: call.id, name: call.name, error: message },
  });
  processor._recordToolOutcome(call, state, { sessionId, cwd }, classifyActionMemoryOutcome({
    result,
    controller: { ok: false, denied: true, error: message },
    durationMs: Date.now() - startedAt,
    resultType: 'permission_denied',
  }));
}

module.exports = { persistToolResultBeforeProjection, recordPermissionDeniedToolResult };
