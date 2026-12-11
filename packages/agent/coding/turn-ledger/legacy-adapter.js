'use strict';

const { createTurnEvent } = require('./reducer');
const { isPartRecordType } = require('@memda/shared/transcript-record-type');

function messageText(record = {}) {
  const content = record.message?.content ?? record.content ?? record.text ?? '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => typeof item === 'string' ? item : String(item?.text || '')).join('');
}

function legacyRecordToTurnEvent(record = {}, context = {}) {
  const common = {
    eventId: String(context.eventId || record.eventId || record.uuid || `legacy-${context.turnId}-${context.seq}`),
    sessionId: String(context.sessionId || record.sessionId || record.chatSessionId || ''),
    turnId: String(context.turnId || record.turnId || record.data?.turnId || ''),
    seq: Number(context.seq || record.ledgerSeq || record.data?.ledgerSeq),
    occurredAt: String(context.occurredAt || record.timestamp || new Date().toISOString()),
  };
  if (record.type === 'user') {
    return createTurnEvent({
      ...common,
      type: 'message.user.created',
      payload: { messageId: String(record.uuid || common.turnId), text: messageText(record) },
    });
  }
  if (record.type === 'assistant') {
    return createTurnEvent({
      ...common,
      type: 'message.assistant.completed',
      payload: { messageId: String(record.uuid || `answer-${common.turnId}`), author: 'model', text: messageText(record) },
    });
  }
  if (isPartRecordType(record.type) && record.partType === 'turn_terminal') {
    const data = record.data && typeof record.data === 'object' ? record.data : {};
    const completed = data.status === 'completed' && data.hasAnswer === true && data.answerMessageId;
    const terminalType = completed ? 'turn.completed'
      : (data.status === 'blocked' ? 'turn.blocked' : (data.status === 'canceled' ? 'turn.canceled' : 'turn.failed'));
    return createTurnEvent({
      ...common,
      type: terminalType,
      payload: completed
        ? {
          status: 'completed',
          outcome: String(data.outcome || 'delivered_unverified'),
          answerMessageId: String(data.answerMessageId),
        }
        : {
          status: 'failed',
          reason: data.status === 'completed'
            ? 'legacy_terminal_without_answer'
            : String(data.reason || 'legacy_terminal_failed'),
          hasAnswer: false,
          failureDetail: String(data.failureDetail || data.message || ''),
        },
    });
  }
  throw new TypeError(`unsupported legacy Memda record type: ${record.type || 'unknown'}`);
}

function turnEventToLegacyRecord(event = {}) {
  const base = {
    provider: 'memda',
    version: 'memda-jsonl-v1',
    sessionId: event.sessionId,
    timestamp: event.occurredAt,
    ledgerEventId: event.eventId,
    ledgerSeq: event.seq,
    turnId: event.turnId,
  };
  if (event.type === 'message.user.created') {
    return {
      ...base,
      type: 'user',
      uuid: event.payload.messageId,
      message: { role: 'user', content: [{ type: 'text', text: String(event.payload.text || '') }] },
    };
  }
  if (event.type === 'message.assistant.completed') {
    return {
      ...base,
      type: 'assistant',
      uuid: event.payload.messageId,
      message: { role: 'assistant', content: [{ type: 'text', text: String(event.payload.text || '') }] },
    };
  }
  if (event.type === 'turn.completed' || event.type === 'turn.blocked' || event.type === 'turn.failed' || event.type === 'turn.canceled' || event.type === 'turn.interrupted') {
    const completed = event.type === 'turn.completed';
    const status = completed ? 'completed' : (event.type === 'turn.blocked' ? 'blocked'
      : (event.type === 'turn.canceled' ? 'canceled' : (event.type === 'turn.interrupted' ? 'interrupted_infra' : 'failed')));
    return {
      ...base,
      type: 'memda_part',
      partType: 'turn_terminal',
      data: {
        ...event.payload,
        status,
        hasAnswer: event.payload.hasAnswer === true || completed,
        answerMessageId: event.payload.answerMessageId || undefined,
        ledgerEventId: event.eventId,
        ledgerSeq: event.seq,
        turnId: event.turnId,
      },
    };
  }
  return {
    ...base,
    type: 'memda_part',
    partType: 'runtime_event',
    data: { type: event.type, payload: event.payload, ledgerEventId: event.eventId, ledgerSeq: event.seq, turnId: event.turnId },
  };
}

module.exports = { legacyRecordToTurnEvent, messageText, turnEventToLegacyRecord };
