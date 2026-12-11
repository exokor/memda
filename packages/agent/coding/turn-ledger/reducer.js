'use strict';

const { createHash, randomUUID } = require('node:crypto');

const SCHEMA_VERSION = 2;
const TERMINAL_EVENT_TYPES = new Set(['turn.completed', 'turn.blocked', 'turn.failed', 'turn.canceled', 'turn.interrupted']);
const SUCCESS_OUTCOMES = new Set([
  'verified',
  'delivered_unverified',
  'partial_answer',
  'read_only_answer',
  'answered_from_context',
  'unverified_replay',
  'command_completed',
]);

class TurnLedgerInvariantError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'TurnLedgerInvariantError';
    this.code = code;
    this.details = details;
  }
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function payloadHash(payload) {
  return createHash('sha256').update(JSON.stringify(stableValue(payload))).digest('hex');
}

function createTurnEvent(input = {}) {
  const payload = input.payload && typeof input.payload === 'object' ? structuredClone(input.payload) : {};
  const event = {
    schemaVersion: Number(input.schemaVersion || SCHEMA_VERSION),
    eventId: String(input.eventId || randomUUID()),
    sessionId: String(input.sessionId || ''),
    turnId: String(input.turnId || ''),
    seq: Number(input.seq),
    type: String(input.type || ''),
    occurredAt: String(input.occurredAt || new Date().toISOString()),
    causationId: input.causationId == null ? null : String(input.causationId),
    correlationId: input.correlationId == null ? null : String(input.correlationId),
    payload,
    payloadHash: String(input.payloadHash || payloadHash(payload)),
  };
  if (!event.sessionId) throw new TurnLedgerInvariantError('TURN_SESSION_REQUIRED', 'sessionId is required');
  if (!event.turnId) throw new TurnLedgerInvariantError('TURN_ID_REQUIRED', 'turnId is required');
  if (!event.eventId) throw new TurnLedgerInvariantError('TURN_EVENT_ID_REQUIRED', 'eventId is required');
  if (!Number.isSafeInteger(event.seq) || event.seq < 1) {
    throw new TurnLedgerInvariantError('TURN_SEQUENCE_INVALID', 'seq must be a positive safe integer');
  }
  if (!event.type) throw new TurnLedgerInvariantError('TURN_EVENT_TYPE_REQUIRED', 'type is required');
  if (event.schemaVersion !== SCHEMA_VERSION) {
    throw new TurnLedgerInvariantError('TURN_SCHEMA_UNSUPPORTED', `unsupported turn event schema ${event.schemaVersion}`);
  }
  if (event.payloadHash !== payloadHash(payload)) {
    throw new TurnLedgerInvariantError('TURN_PAYLOAD_HASH_MISMATCH', 'payloadHash does not match payload');
  }
  return Object.freeze(event);
}

function createInitialTurnSnapshot({ sessionId, turnId } = {}) {
  if (!sessionId || !turnId) {
    throw new TurnLedgerInvariantError('TURN_SNAPSHOT_ID_REQUIRED', 'sessionId and turnId are required');
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId: String(sessionId),
    turnId: String(turnId),
    mode: 'agentic',
    state: 'new',
    lastSeq: 0,
    lastEventId: null,
    lastModelAnswerId: null,
    messages: {},
    tools: {},
    facts: [],
    terminal: null,
  };
}

function invariant(condition, code, message, details = null) {
  if (!condition) throw new TurnLedgerInvariantError(code, message, details);
}

function allToolsTerminal(snapshot) {
  return Object.values(snapshot.tools).every((tool) => tool.state !== 'running');
}

function ensureTerminalAllowed(snapshot, event) {
  invariant(!snapshot.terminal, 'TURN_ALREADY_TERMINAL', 'turn already has a terminal event');
  invariant(allToolsTerminal(snapshot), 'TURN_TOOL_STILL_OPEN', 'terminal event cannot precede tool completion');

  if (event.type === 'turn.completed') {
    const answerMessageId = String(event.payload.answerMessageId || '');
    invariant(answerMessageId, 'TURN_ANSWER_REQUIRED', 'completed turn requires answerMessageId');
    const answer = snapshot.messages[answerMessageId];
    invariant(answer && answer.role === 'assistant' && String(answer.text || '').trim(),
      'TURN_ANSWER_REQUIRED', 'completed turn requires a non-empty assistant answer');
    const expectedAuthor = snapshot.mode === 'command' ? 'command_runtime' : 'model';
    invariant(answer.author === expectedAuthor, 'TURN_ANSWER_AUTHOR_INVALID',
      `completed ${snapshot.mode} turn requires ${expectedAuthor} answer`, { answerMessageId, author: answer.author });
    if (snapshot.mode === 'agentic') {
      invariant(answerMessageId === snapshot.lastModelAnswerId, 'TURN_ANSWER_NOT_LATEST',
        'completed agentic turn must reference the latest model answer');
    }
  } else {
    invariant(!SUCCESS_OUTCOMES.has(String(event.payload.outcome || '')),
      'TURN_FAILURE_SUCCESS_OUTCOME', 'failed or interrupted terminal cannot carry a success outcome');
    if (event.payload.hasAnswer === true) {
      const answerMessageId = String(event.payload.answerMessageId || '');
      const answer = snapshot.messages[answerMessageId];
      invariant(answerMessageId && answer && answer.role === 'assistant' && String(answer.text || '').trim(),
        'TURN_ANSWER_REQUIRED', 'failed turn answer truth requires a durable assistant answer');
      invariant(answer.author === 'model' && event.payload.finalAnswerAuthor === 'model',
        'TURN_ANSWER_AUTHOR_INVALID', 'failed turn answer truth requires model provenance');
    }
  }
}

function reduceTurnEvent(current, rawEvent) {
  const event = createTurnEvent(rawEvent);
  invariant(current && typeof current === 'object', 'TURN_SNAPSHOT_REQUIRED', 'snapshot is required');
  invariant(event.sessionId === current.sessionId, 'TURN_SESSION_MISMATCH', 'event session does not match snapshot');
  invariant(event.turnId === current.turnId, 'TURN_ID_MISMATCH', 'event turn does not match snapshot');
  invariant(event.seq === current.lastSeq + 1, 'TURN_SEQUENCE_GAP',
    `expected seq ${current.lastSeq + 1}, got ${event.seq}`);
  invariant(!current.terminal, 'TURN_ALREADY_TERMINAL', 'turn already has a terminal event');

  const next = structuredClone(current);
  const payload = event.payload;

  switch (event.type) {
    case 'turn.accepted': {
      invariant(current.lastSeq === 0, 'TURN_ACCEPTED_NOT_FIRST', 'turn.accepted must be the first event');
      const mode = String(payload.mode || 'agentic');
      invariant(mode === 'agentic' || mode === 'command', 'TURN_MODE_INVALID', `unsupported turn mode ${mode}`);
      next.mode = mode;
      next.state = 'accepted';
      break;
    }
    case 'message.user.created': {
      const messageId = String(payload.messageId || '');
      invariant(messageId, 'TURN_MESSAGE_ID_REQUIRED', 'user message requires messageId');
      invariant(!next.messages[messageId], 'TURN_MESSAGE_DUPLICATE', `duplicate message ${messageId}`);
      next.messages[messageId] = { role: 'user', author: 'user', text: String(payload.text || '') };
      next.state = 'running';
      break;
    }
    case 'message.assistant.started':
    case 'message.assistant.delta':
    case 'model.attempt.started':
    case 'model.attempt.finished':
    case 'attachment.bound':
    case 'compaction.completed': {
      next.state = 'running';
      break;
    }
    case 'message.assistant.completed':
    case 'system.notice': {
      const messageId = String(payload.messageId || '');
      const text = String(payload.text || '');
      const author = event.type === 'system.notice' ? 'harness' : String(payload.author || 'model');
      invariant(messageId, 'TURN_MESSAGE_ID_REQUIRED', 'assistant message requires messageId');
      invariant(text.trim(), 'TURN_MESSAGE_EMPTY', 'assistant message must be non-empty');
      invariant(['model', 'harness', 'command_runtime'].includes(author),
        'TURN_MESSAGE_AUTHOR_INVALID', `unsupported assistant author ${author}`);
      invariant(!next.messages[messageId], 'TURN_MESSAGE_DUPLICATE', `duplicate message ${messageId}`);
      next.messages[messageId] = { role: event.type === 'system.notice' ? 'system' : 'assistant', author, text };
      if (event.type === 'message.assistant.completed' && author === 'model') next.lastModelAnswerId = messageId;
      next.state = 'running';
      break;
    }
    case 'tool.call.started': {
      const callId = String(payload.callId || '');
      invariant(callId, 'TURN_TOOL_ID_REQUIRED', 'tool start requires callId');
      invariant(!next.tools[callId], 'TURN_TOOL_DUPLICATE', `duplicate tool call ${callId}`);
      next.tools[callId] = { state: 'running', name: String(payload.name || ''), startedSeq: event.seq };
      next.state = 'running';
      break;
    }
    case 'tool.call.completed':
    case 'tool.call.failed':
    case 'tool.call.blocked':
    case 'tool.call.canceled': {
      const callId = String(payload.callId || '');
      invariant(next.tools[callId]?.state === 'running', 'TURN_TOOL_NOT_RUNNING', `tool call ${callId} is not running`);
      const terminalState = {
        'tool.call.completed': 'completed',
        'tool.call.failed': 'failed',
        'tool.call.blocked': 'blocked',
        'tool.call.canceled': 'canceled',
      }[event.type];
      next.tools[callId] = {
        ...next.tools[callId],
        state: terminalState,
        completedSeq: event.seq,
        outputRef: payload.outputRef || null,
        error: payload.error || null,
      };
      break;
    }
    case 'permission.requested':
    case 'input.requested': {
      next.state = event.type === 'permission.requested' ? 'waiting_permission' : 'waiting_input';
      next.facts.push({ type: event.type, seq: event.seq, payload });
      break;
    }
    case 'permission.resolved':
    case 'input.received': {
      next.state = 'running';
      next.facts.push({ type: event.type, seq: event.seq, payload });
      break;
    }
    case 'verification.recorded':
    case 'artifact.recorded':
    case 'external_action.recorded':
    case 'todo.updated': {
      next.facts.push({ type: event.type, seq: event.seq, payload });
      break;
    }
    case 'followup.decided': {
      invariant(typeof payload.value === 'boolean', 'TURN_FOLLOWUP_VALUE_REQUIRED',
        'followup decision requires explicit boolean value');
      next.facts.push({ type: event.type, seq: event.seq, payload });
      next.state = payload.value ? 'running' : next.state;
      break;
    }
    case 'turn.completed':
    case 'turn.blocked':
    case 'turn.failed':
    case 'turn.canceled':
    case 'turn.interrupted': {
      ensureTerminalAllowed(next, event);
      next.terminal = { ...payload, status: event.type.slice('turn.'.length), eventId: event.eventId, seq: event.seq };
      next.state = next.terminal.status;
      break;
    }
    default:
      throw new TurnLedgerInvariantError('TURN_EVENT_TYPE_UNKNOWN', `unsupported turn event type ${event.type}`);
  }

  next.lastSeq = event.seq;
  next.lastEventId = event.eventId;
  return next;
}

module.exports = {
  SCHEMA_VERSION,
  SUCCESS_OUTCOMES,
  TERMINAL_EVENT_TYPES,
  TurnLedgerInvariantError,
  createInitialTurnSnapshot,
  createTurnEvent,
  payloadHash,
  reduceTurnEvent,
};
