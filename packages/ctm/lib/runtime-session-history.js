'use strict';

const { buildThreadHistory } = require('./runtime-history-builder');

const ASSISTANT_EVENT_TYPES = new Set([
  'assistant_delta',
  'assistant_message',
  'error',
]);

function _runtimeHistoryUsable(events, history, options = {}) {
  if (options.allowUserOnly === true) return (history.messages || []).length > 0;
  if (!Array.isArray(events) || events.length === 0) return false;
  if (!history || !Array.isArray(history.messages) || history.messages.length === 0) return false;
  return events.some((event) => ASSISTANT_EVENT_TYPES.has(String(event && (event.type || event.event_type) || '')));
}

function readRuntimeThreadHistory(db, ctmSessionId, options = {}) {
  if (!db || typeof db.listRuntimeEvents !== 'function') return null;
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId) return null;
  const events = db.listRuntimeEvents(cleanSessionId, {
    limit: options.limit || 5000,
    turnId: options.turnId || '',
    sinceId: options.sinceId || 0,
  });
  if (!Array.isArray(events) || events.length === 0) return null;
  // Runtime events are operational telemetry, not a conversation transcript.
  // Historical payload-bearing rows must never be projected back into user
  // history during the v2 migration window.
  const history = buildThreadHistory(events, { includeSystem: false });
  return {
    messages: [],
    turns: [],
    changeSet: { appendedMessages: 0, turnCount: 0, lastEventId: history.changeSet?.lastEventId || '' },
    usable: false,
    eventCount: events.length,
    source: 'runtime-events',
  };
}

module.exports = {
  readRuntimeThreadHistory,
  _runtimeHistoryUsable,
};
