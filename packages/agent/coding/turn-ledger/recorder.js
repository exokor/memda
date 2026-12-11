'use strict';

const crypto = require('crypto');
const { redactFailureDetail } = require('../failure-kinds');
const { stableDigest } = require('../../runtime/stable-digest');
const { currentRequestContext, serializeRequestContext } = require('@memda/shared/request-context');
const { recordCausalBoundary } = require('@memda/shared/causal-trace');

const TOOL_TERMINAL_TYPES = Object.freeze({
  succeeded: 'tool.call.completed',
  failed: 'tool.call.failed',
  blocked: 'tool.call.blocked',
  canceled: 'tool.call.canceled',
});

function toolTerminalEventType(verdict) {
  const type = TOOL_TERMINAL_TYPES[verdict];
  if (!type) throw new TypeError(`unknown tool terminal verdict: ${verdict}`);
  return type;
}

function asObject(value) {
  return value && typeof value === 'object' ? value : {};
}

function safeFailureDetail(value) {
  const bytes = Buffer.from(redactFailureDetail(value), 'utf8');
  return bytes.subarray(0, 2048).toString('utf8').replace(/�+$/, '');
}

function toolCallId(call, index) {
  return String(call.id || call.callId || call.toolCallId || call.tool_call_id
    || `tool-final-${index + 1}-${call.name || call.tool || 'tool'}`);
}

function progressData(event) {
  return asObject(event?.data || event?.detail || event?.payload || event);
}

function durableEnvelopeIdentity(envelope) {
  if (!envelope) return null;
  return {
    version: envelope.version,
    ok: envelope.ok,
    toolCallId: envelope.toolCallId,
    name: envelope.name,
    inputPreview: envelope.inputPreview,
    outputPreview: envelope.outputPreview,
    outputForModel: envelope.outputForModel,
    artifactRefs: envelope.artifactRefs,
    summary: envelope.summary,
    error: envelope.error,
  };
}

function finalizationForLedger(value) {
  if (!value || value.schemaVersion !== 2) return null;
  return {
    schemaVersion: 2,
    verdict: String(value.verdict || ''),
    summary: safeFailureDetail(value.summary || ''),
    objective: asObject(value.objective),
    workspaceRevision: Number.isSafeInteger(value.workspaceRevision) ? value.workspaceRevision : null,
    claimResults: (Array.isArray(value.claimResults) ? value.claimResults : []).slice(0, 128).map((claim) => ({
      requirementId: String(claim.requirementId || ''), proofPolicy: String(claim.proofPolicy || ''),
      verdict: String(claim.verdict || ''), reason: String(claim.reason || ''),
      evidenceIds: (Array.isArray(claim.evidenceIds) ? claim.evidenceIds : []).slice(0, 128).map(String),
    })),
    evidenceRefs: (Array.isArray(value.evidenceRefs) ? value.evidenceRefs : []).slice(0, 128).map((ref) => ({
      evidenceId: String(ref.evidenceId || ''), kind: String(ref.kind || ''), result: String(ref.result || ''),
      workspaceRevision: Number.isSafeInteger(ref.workspaceRevision) ? ref.workspaceRevision : null,
      requirementIds: (Array.isArray(ref.requirementIds) ? ref.requirementIds : []).slice(0, 128).map(String),
      digest: String(ref.digest || ''), transcriptRef: String(ref.transcriptRef || ''),
    })),
    remainingWork: (Array.isArray(value.remainingWork) ? value.remainingWork : []).slice(0, 32).map((item) => safeFailureDetail(item)),
    error: value.error ? { code: String(value.error.code || ''), message: safeFailureDetail(value.error.message || '') } : null,
  };
}

// A timeout whose commit is unknown (request sent) or that never started is safe to
// retry exactly once because every event carries a stable eventId (store dedupes on it).
const LEDGER_RETRYABLE_OUTCOMES = new Set(['commit_unknown', 'cancelled_before_start']);

function createTurnLedgerRecorder({
  appendEvent, sessionId, turnId, mode = 'agentic', idFactory = crypto.randomUUID,
} = {}) {
  if (typeof appendEvent !== 'function') throw new TypeError('turn ledger recorder requires appendEvent');
  if (!sessionId || !turnId) throw new TypeError('turn ledger recorder requires sessionId and turnId');
  let chain = Promise.resolve();
  const tools = new Map();
  const toolTerminals = new Map();
  const toolTerminalOwners = new Set();
  const modelAttempts = new Set();
  const followupSteps = new Set();
  let started = false;
  let terminal = false;
  const causalContext = serializeRequestContext(currentRequestContext());

  function record(type, payload = {}, metadata = {}) {
    // The eventId is minted once per event and reused by the single retry, so a retry
    // after a timeout with unknown commit is an idempotent duplicate, never a second row.
    const input = {
      eventId: idFactory(),
      sessionId,
      turnId,
      type,
      // The trace rides in correlationId (an opaque id, outside payloadHash),
      // never merged into payload -- payload_hash must stay a pure function of business
      // content so a same-eventId replay under a different request trace is an idempotent
      // duplicate, not a spurious TURN_EVENT_ID_CONFLICT (store.js only compares
      // session/turn/type/payload_hash; correlation_id is not part of that check).
      payload,
      causationId: metadata.causationId || null,
      correlationId: metadata.correlationId || causalContext?.traceId || null,
    };
    chain = chain.then(async () => {
      let result;
      try {
        result = await appendEvent(input);
      } catch (error) {
        if (!LEDGER_RETRYABLE_OUTCOMES.has(error?.outcome)) throw error;
        result = await appendEvent(input);
      }
      recordCausalBoundary('memda.write', type, null, causalContext);
      return result;
    });
    return chain;
  }

  // A rejected earlier link must not suppress the terminal event. The prior error is
  // swallowed here only because the caller already holds the original turn error.
  async function releaseRejectedChain() {
    const prior = await chain.then(() => null, (error) => error);
    chain = Promise.resolve();
    return prior;
  }

  async function start({ messageId, prompt, attachments = [], objectiveContract = null } = {}) {
    if (started) return chain;
    started = true;
    recordCausalBoundary('memda.turn', mode, null, causalContext);
    await record('turn.accepted', {
      mode,
      objectiveHash: objectiveContract?.objectiveHash || null,
      objectiveContractVersion: objectiveContract?.contractVersion || null,
      objectiveMode: objectiveContract?.mode || null,
      objectiveRequirements: (objectiveContract?.requirements || []).slice(0, 128).map((item) => ({
        requirementId: String(item.requirementId || ''),
        kind: String(item.kind || ''),
        proofPolicy: String(item.proofPolicy || ''),
        status: String(item.status || ''),
      })),
    });
    await record('message.user.created', {
      messageId: String(messageId || turnId),
      text: String(prompt || ''),
    });
    for (const [index, attachment] of (Array.isArray(attachments) ? attachments : []).entries()) {
      const item = asObject(attachment);
      await record('attachment.bound', {
        attachmentId: String(item.id || item.attachmentId || item.filename || `attachment-${index + 1}`),
        mediaType: String(item.mediaType || item.mimeType || ''),
        storageObjectId: String(item.storageObjectId || item.contentHash || ''),
      });
    }
    return chain;
  }

  async function startTool(callId, name, payload = {}) {
    if (tools.has(callId)) return chain;
    tools.set(callId, 'running');
    recordCausalBoundary('memda.tool', String(name || 'unknown'), null, causalContext);
    return record('tool.call.started', { callId, name: String(name || ''), ...payload });
  }

  async function claimToolTerminalOwnership({ callId, name } = {}) {
    if (typeof callId !== 'string' || !callId.trim()) throw new TypeError('tool terminal ownership callId is required');
    toolTerminalOwners.add(callId);
    return startTool(callId, name);
  }

  async function finishTool(callId, failed, payload = {}) {
    return recordToolTerminal({
      callId,
      name: payload.name || payload.tool || '',
      verdict: failed ? 'failed' : 'succeeded',
      error: payload.error || null,
      outputRef: payload.outputRef || null,
    });
  }

  async function recordToolTerminal({
    callId,
    name = '',
    verdict,
    envelope = null,
    outputRef = null,
    error = null,
  } = {}) {
    const id = String(callId || '');
    if (!id) throw new TypeError('tool terminal callId is required');
    const eventType = toolTerminalEventType(verdict);
    if (!tools.has(id)) await startTool(id, name);
    const envelopeRef = outputRef || envelope?.artifactRefs?.[0]?.sha256
      || (envelope ? `sha256:${stableDigest(durableEnvelopeIdentity(envelope))}` : null);
    const terminal = {
      verdict,
      outputRef: envelopeRef,
      error: error ? safeFailureDetail(error) : null,
    };
    const digest = stableDigest(terminal);
    const prior = toolTerminals.get(id);
    if (prior) {
      if (prior.digest === digest) return chain;
      const conflict = new Error(`conflicting terminal verdict for tool call ${id}`);
      conflict.code = 'TURN_TOOL_TERMINAL_CONFLICT';
      throw conflict;
    }
    if (tools.get(id) !== 'running') {
      const conflict = new Error(`tool call ${id} is already terminal`);
      conflict.code = 'TURN_TOOL_TERMINAL_CONFLICT';
      throw conflict;
    }
    tools.set(id, verdict);
    toolTerminals.set(id, { digest, verdict });
    return record(eventType, { callId: id, name: String(name || ''), ...terminal });
  }

  async function observeProgress(event = {}) {
    const type = String(event.type || '');
    const data = progressData(event);
    const callId = String(data.callId || data.toolCallId || data.tool_call_id || event.callId || event.toolCallId || '');
    if (type === 'tool_started' && callId) return startTool(callId, data.name || data.tool || event.name || event.tool);
    if (['tool_finished', 'tool_failed', 'tool_blocked', 'tool_canceled'].includes(type) && callId) {
      if (toolTerminalOwners.has(callId)) return chain;
      const verdict = {
        tool_finished: 'succeeded', tool_failed: 'failed', tool_blocked: 'blocked', tool_canceled: 'canceled',
      }[type];
      return recordToolTerminal({
        callId,
        name: data.name || data.tool || event.name || event.tool || '',
        verdict,
        outputRef: data.outputRef || data.artifactRef || null,
        error: data.error || data.reason ? safeFailureDetail(data.error || data.reason) : null,
      });
    }
    if (type === 'permission_request' || type === 'permission_requested') {
      return record('permission.requested', {
        permissionId: String(data.permId || data.permissionId || ''),
        tool: String(data.tool || data.name || ''),
      });
    }
    if (type === 'permission_resolved') {
      return record('permission.resolved', {
        permissionId: String(data.permId || data.permissionId || ''),
        decision: String(data.decision || ''),
      });
    }
    if (type === 'input_requested') return record('input.requested', data);
    if (type === 'input_received') return record('input.received', data);
    return chain;
  }

  async function observeProviderEvent(event = {}) {
    const type = String(event.type || '');
    const data = progressData(event);
    const messageId = String(event.messageId || data.messageId || '');
    if (type === 'step_start') {
      if (!messageId || modelAttempts.has(messageId)) return chain;
      modelAttempts.add(messageId);
      return record('model.attempt.started', {
        messageId,
        provider: String(event.provider || data.provider || ''),
        model: String(event.model || data.model || ''),
      }, { correlationId: messageId });
    }
    if (type === 'tool_call') {
      const call = asObject(data);
      return startTool(String(call.id || call.toolCallId || event.toolCallId || ''), call.name || call.tool || '');
    }
    if (type === 'finish') {
      return record('model.attempt.finished', {
        messageId,
        stopReason: String(data.stopReason || data.response?.stopReason || ''),
        usage: asObject(data.usage || data.response?.usage),
        provider: String(data.provider || data.response?.provider || ''),
        model: String(data.model || data.response?.model || ''),
      }, { correlationId: messageId || null });
    }
    return chain;
  }

  async function recordSamplingResult(result = {}) {
    const stepId = String(result.stepId || '');
    if (!stepId || followupSteps.has(stepId)) return chain;
    followupSteps.add(stepId);
    const decision = asObject(result.needsFollowUp);
    return record('followup.decided', {
      stepId,
      value: decision.value,
      reason: String(decision.reason || ''),
      budgetRevision: Number(decision.budgetSnapshot?.revision) || 0,
    }, { correlationId: stepId });
  }

  async function recordFinalTools(toolCalls) {
    for (const [index, rawCall] of (Array.isArray(toolCalls) ? toolCalls : []).entries()) {
      const call = asObject(rawCall);
      const callId = toolCallId(call, index);
      if (toolTerminals.has(callId)) continue;
      const missing = new Error(`tool call ${callId} has no durable terminal lifecycle`);
      missing.code = 'TURN_TOOL_LIFECYCLE_MISSING';
      throw missing;
    }
  }

  async function finalize({ response = {}, outcome = {} } = {}) {
    if (terminal) return chain;
    await chain;
    await recordFinalTools(response.toolCalls);
    await record('verification.recorded', {
      state: outcome.verified === true ? 'verified' : 'unverified',
      reason: String(outcome.reason || ''),
    });
    for (const action of (Array.isArray(response.externalActionLedger?.actions)
      ? response.externalActionLedger.actions
      : [])) {
      await record('external_action.recorded', asObject(action));
    }
    if (Array.isArray(response.changedFiles) && response.changedFiles.length) {
      await record('artifact.recorded', { kind: 'changed_files', paths: response.changedFiles.map(String) });
    }

    const answerText = String(response.output || response.reply || '').trim();
    const hasModelAnswer = outcome.hasAnswer === true
      && outcome.finalAnswerAuthor === 'model'
      && answerText.length > 0;
    const answerMessageId = `answer-${turnId}`;
    if (hasModelAnswer) {
      await record('message.assistant.completed', {
        messageId: answerMessageId,
        author: 'model',
        text: answerText,
        model: String(response.model || ''),
        provider: String(response.provider || ''),
      });
    } else if (answerText) {
      await record('system.notice', {
        messageId: `notice-${turnId}`,
        author: 'harness',
        text: answerText,
      });
    }

    terminal = true;
    const finalizationResult = finalizationForLedger(response.finalizationResult);
    const terminalPayload = {
      changedFiles: Array.isArray(outcome.changedFiles) ? outcome.changedFiles : [],
      hasAnswer: hasModelAnswer,
      answerMessageId: hasModelAnswer ? answerMessageId : null,
      finalAnswerAuthor: hasModelAnswer ? 'model' : (outcome.finalAnswerAuthor || null),
      ...(finalizationResult ? { finalizationResult } : {}),
    };
    if (finalizationResult?.verdict === 'blocked') {
      return record('turn.blocked', { ...terminalPayload, status: 'blocked', reason: String(outcome.reason || 'agent_run_blocked') });
    }
    if (finalizationResult?.verdict === 'canceled') {
      return record('turn.canceled', { ...terminalPayload, status: 'canceled', reason: String(outcome.reason || 'user_stop') });
    }
    if (outcome.success === true && hasModelAnswer && finalizationResult?.verdict !== 'failed') {
      return record('turn.completed', {
        ...terminalPayload,
        status: 'completed',
        outcome: String(response.runOutcome || outcome.status || 'delivered_unverified'),
        verified: outcome.verified === true,
      });
    }
    return record('turn.failed', {
      ...terminalPayload,
      status: 'failed',
      reason: String(outcome.reason || 'agent_runtime_failed'),
      failureDetail: safeFailureDetail(outcome.failureDetail || response.stderr || ''),
    });
  }

  async function finalizeCommand({ output, command } = {}) {
    if (terminal) return chain;
    await chain;
    const answerMessageId = `answer-${turnId}`;
    await record('message.assistant.completed', {
      messageId: answerMessageId,
      author: 'command_runtime',
      text: String(output || '').trim() || `Command ${command || ''} completed.`,
    });
    terminal = true;
    return record('turn.completed', {
      status: 'completed',
      outcome: 'command_completed',
      answerMessageId,
      command: String(command || ''),
    });
  }

  async function closeOpenTools(reason) {
    for (const [callId, state] of tools.entries()) {
      if (state !== 'running') continue;
      await finishTool(callId, true, { error: String(reason || 'turn ended before tool completion') });
    }
  }

  async function finalizeFailed({ reason = 'agent_runtime_failed', message = '' } = {}) {
    if (terminal) return chain;
    await releaseRejectedChain();
    await closeOpenTools(reason);
    terminal = true;
    return record('turn.failed', {
      status: 'failed',
      reason: String(reason),
      failureDetail: safeFailureDetail(message || ''),
      hasAnswer: false,
    });
  }

  async function notice({ kind, reason = '', detail = '', code = '', cwd = '' } = {}) {
    if (terminal || !kind) return chain;
    const safeDetail = safeFailureDetail(detail || '');
    return record('system.notice', {
      messageId: `notice-${turnId}-${String(kind)}`,
      author: 'harness',
      text: `Workspace snapshot unavailable (${reason}${safeDetail ? ': ' + safeDetail : ''}). This turn ran as a plain reply without a durable goal.`,
      kind: String(kind), reason: String(reason), code: String(code), cwd: String(cwd),
    });
  }

  async function finalizeInterrupted({ reason = 'user_stop', message = '' } = {}) {
    if (terminal) return chain;
    await releaseRejectedChain();
    await closeOpenTools(reason);
    terminal = true;
    return record('turn.canceled', {
      status: 'canceled',
      reason: String(reason),
      failureDetail: safeFailureDetail(message || ''),
      hasAnswer: false,
    });
  }

  return {
    finalize,
    finalizeCommand,
    finalizeFailed,
    finalizeInterrupted,
    notice,
    claimToolTerminalOwnership,
    observeProgress,
    observeProviderEvent,
    record,
    recordSamplingResult,
    recordToolTerminal,
    start,
  };
}

module.exports = { TOOL_TERMINAL_TYPES, createTurnLedgerRecorder, toolTerminalEventType };
