'use strict';

const { projectTurnSnapshot } = require('./memda-turn-event-reducer');

function projectCanonicalTurnEvent({
  frame,
  session,
  runtimeTurnId,
  memdaTranscript,
  recordTranscriptAppend,
  appendPart,
  appendTerminal,
} = {}) {
  const event = frame?.event;
  if (!event || typeof event !== 'object') return { assistantAppend: null, terminalWritten: false, noAnswer: false };
  if (frame?.snapshot) projectTurnSnapshot(frame.snapshot);
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const result = { assistantAppend: null, terminalWritten: false, noAnswer: false };

  if (event.type === 'message.assistant.completed' && payload.author === 'model' && String(payload.text || '').trim()) {
    result.assistantAppend = memdaTranscript.appendAssistantMessage(session.jsonlPath, {
      sessionId: session.id,
      chatSessionId: session.chatSessionId,
      uuid: payload.messageId,
      parentUuid: session._memdaLastTranscriptUuid || null,
      cwd: session.cwd,
      text: payload.text,
      model: payload.model || '',
      provider: payload.provider || '',
      modelProvider: payload.provider || session.model_provider || '',
      timestamp: event.occurredAt || new Date().toISOString(),
    });
    recordTranscriptAppend?.(session, result.assistantAppend);
    return result;
  }

  if (event.type === 'system.notice') {
    appendPart?.(session, 'runtime_event', {
      type: 'turn.system_notice',
      messageId: payload.messageId || '',
      text: String(payload.text || ''),
      author: 'harness',
      turnId: event.turnId || runtimeTurnId,
      ledgerEventId: event.eventId || '',
      ledgerSeq: event.seq || 0,
    });
    result.noAnswer = true;
    return result;
  }

  if (event.type === 'turn.completed' || event.type === 'turn.blocked' || event.type === 'turn.failed'
      || event.type === 'turn.canceled' || event.type === 'turn.interrupted') {
    const completed = event.type === 'turn.completed';
    const hasAnswer = completed || (payload.hasAnswer === true
      && payload.finalAnswerAuthor === 'model' && !!payload.answerMessageId);
    const data = {
      ...payload,
      status: completed ? 'completed' : (event.type === 'turn.blocked' ? 'blocked'
        : (event.type === 'turn.canceled' ? 'canceled' : (event.type === 'turn.interrupted' ? 'interrupted_infra' : 'failed'))),
      hasAnswer,
      finalAnswerAuthor: completed ? 'model' : (payload.finalAnswerAuthor || null),
      turnId: event.turnId || runtimeTurnId,
      ledgerEventId: event.eventId || '',
      ledgerSeq: event.seq || 0,
    };
    if (data.status === 'failed' && !String(payload.message || '').trim()) {
      data.message = String(payload.failureDetail || '').trim().slice(0, 200);
    }
    appendTerminal?.(session, runtimeTurnId, data);
    result.terminalWritten = true;
    result.noAnswer = !hasAnswer;
  }
  return result;
}

module.exports = { projectCanonicalTurnEvent };
