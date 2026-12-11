'use strict';

const {
  normalizeRuntimeEvent,
  cleanLooseString,
  cleanString,
} = require('./runtime-contract');

function _eventSortKey(event) {
  return `${String(event.createdAtMs || 0).padStart(16, '0')}:${event.eventId || ''}`;
}

function _messageText(payload = {}) {
  if (typeof payload.text === 'string') return payload.text;
  if (typeof payload.content === 'string') return payload.content;
  if (typeof payload.message === 'string') return payload.message;
  if (Array.isArray(payload.content)) {
    return payload.content.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      return part.text || part.content || part.message || '';
    }).filter(Boolean).join('\n');
  }
  return '';
}

function _timestamp(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  try { return new Date(n).toISOString(); } catch { return ''; }
}

function _newMessage({ role, text, event, metadata = {} }) {
  return {
    role,
    text: cleanLooseString(text || '', 200000),
    timestamp: _timestamp(event.createdAtMs),
    metadata: {
      runtime: true,
      eventId: event.eventId,
      eventType: event.type,
      turnId: event.turnId || '',
      adapter: event.adapter || '',
      ...metadata,
    },
  };
}

function _ensureTurn(turns, byId, event) {
  const turnId = event.turnId || `implicit:${event.eventId}`;
  if (byId.has(turnId)) return byId.get(turnId);
  const turn = {
    turnId,
    ctmSessionId: event.ctmSessionId,
    agentSessionId: event.agentSessionId || '',
    adapter: event.adapter || '',
    startedAtMs: event.createdAtMs,
    endedAtMs: 0,
    status: 'open',
    messageStart: 0,
    messageEnd: 0,
    eventIds: [],
  };
  byId.set(turnId, turn);
  turns.push(turn);
  return turn;
}

function buildThreadHistory(rawEvents = [], options = {}) {
  const events = (Array.isArray(rawEvents) ? rawEvents : [])
    .map(normalizeRuntimeEvent)
    .filter((event) => event.ctmSessionId && event.type)
    .sort((a, b) => _eventSortKey(a).localeCompare(_eventSortKey(b)));

  const messages = [];
  const turns = [];
  const turnsById = new Map();
  const assistantByTurn = new Map();
  const includeSystem = options.includeSystem === true;

  for (const event of events) {
    let turn = event.turnId ? _ensureTurn(turns, turnsById, event) : null;
    if (turn) {
      turn.eventIds.push(event.eventId);
      if (!turn.messageEnd) turn.messageStart = messages.length;
    }

    switch (event.type) {
      case 'turn_started': {
        if (turn) {
          turn.status = 'open';
          turn.startedAtMs = Math.min(Number(turn.startedAtMs || event.createdAtMs), event.createdAtMs);
          turn.messageStart = messages.length;
        }
        break;
      }
      case 'user_input': {
        turn = turn || _ensureTurn(turns, turnsById, event);
        const text = _messageText(event.payload);
        if (text.trim()) {
          messages.push(_newMessage({ role: 'user', text, event, metadata: { source: event.payload.source || 'runtime' } }));
        }
        break;
      }
      case 'assistant_delta': {
        turn = turn || _ensureTurn(turns, turnsById, event);
        const text = _messageText(event.payload);
        if (!text) break;
        const key = turn.turnId;
        let idx = assistantByTurn.get(key);
        if (idx == null || !messages[idx]) {
          idx = messages.length;
          assistantByTurn.set(key, idx);
          messages.push(_newMessage({ role: 'assistant', text: '', event, metadata: { streaming: true } }));
        }
        messages[idx].text += text;
        messages[idx].timestamp = _timestamp(event.createdAtMs) || messages[idx].timestamp;
        break;
      }
      case 'assistant_message': {
        turn = turn || _ensureTurn(turns, turnsById, event);
        const text = _messageText(event.payload);
        if (!text.trim()) break;
        const key = turn.turnId;
        const idx = assistantByTurn.get(key);
        if (idx != null && messages[idx] && messages[idx].metadata?.streaming) {
          messages[idx] = _newMessage({ role: 'assistant', text, event });
          assistantByTurn.delete(key);
        } else {
          messages.push(_newMessage({ role: 'assistant', text, event }));
        }
        break;
      }
      case 'tool_call_started':
      case 'tool_call_finished': {
        if (!includeSystem) break;
        turn = turn || _ensureTurn(turns, turnsById, event);
        const name = cleanString(event.payload.toolName || event.payload.name || 'tool', 160);
        const status = event.type === 'tool_call_finished' ? 'finished' : 'started';
        messages.push(_newMessage({
          role: 'system',
          text: `${name} ${status}`,
          event,
          metadata: { sourceKind: 'tool', toolName: name, status },
        }));
        break;
      }
      case 'approval_requested':
      case 'approval_resolved': {
        if (!includeSystem) break;
        turn = turn || _ensureTurn(turns, turnsById, event);
        const status = event.type === 'approval_resolved' ? 'resolved' : 'requested';
        messages.push(_newMessage({
          role: 'system',
          text: `Approval ${status}: ${cleanLooseString(event.payload.prompt || event.payload.toolName || '', 500)}`,
          event,
          metadata: { sourceKind: 'approval', status },
        }));
        break;
      }
      case 'turn_finished': {
        if (turn) {
          turn.status = event.payload.status || 'closed';
          turn.endedAtMs = event.createdAtMs;
        }
        break;
      }
      case 'error': {
        turn = turn || (event.turnId ? _ensureTurn(turns, turnsById, event) : null);
        const text = _messageText(event.payload) || event.payload.error || event.payload.message || 'Runtime error';
        messages.push(_newMessage({ role: 'system', text, event, metadata: { sourceKind: 'error' } }));
        if (turn) {
          turn.status = 'failed';
          turn.endedAtMs = event.createdAtMs;
        }
        break;
      }
      default:
        break;
    }

    if (turn) turn.messageEnd = messages.length;
  }

  for (const turn of turns) {
    if (!turn.messageEnd) turn.messageEnd = messages.length;
    if (!turn.endedAtMs && ['closed', 'cancelled', 'failed'].includes(turn.status)) {
      turn.endedAtMs = turn.startedAtMs;
    }
  }

  return {
    messages,
    turns,
    changeSet: {
      appendedMessages: messages.length,
      turnCount: turns.length,
      lastEventId: events.length ? events[events.length - 1].eventId : '',
    },
  };
}

module.exports = {
  buildThreadHistory,
};
