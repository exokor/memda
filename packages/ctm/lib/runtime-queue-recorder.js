'use strict';

const {
  cleanLooseString,
  cleanString,
  normalizeAdapter,
} = require('./runtime-contract');
const agentSessionKernel = require('./agent-session-kernel');

const MAX_QUEUE_EVENT_ITEMS = 100;

function _nonNegativeInteger(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function _queueIndex(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(-1, Math.floor(number)) : -1;
}

function queueItemSummary(item = {}) {
  const images = Array.isArray(item.images) ? item.images : [];
  const sendMode = item.metadata && item.metadata.sendMode === 'steer' ? 'steer' : 'queue';
  return {
    id: cleanString(item.id || '', 220),
    type: cleanString(item.type || 'prompt', 80),
    label: cleanLooseString(item.title || item.label || item.text || '', 180),
    status: cleanString(item.status || 'pending', 80),
    imageCount: Math.min(images.length, 1000),
    metadata: { sendMode },
  };
}

function boundedQueueState(state = {}) {
  const sourceItems = Array.isArray(state.items) ? state.items : [];
  const items = sourceItems.slice(0, MAX_QUEUE_EVENT_ITEMS).map(queueItemSummary);
  const currentIndex = _queueIndex(state.currentIndex);
  return {
    mode: cleanString(state.mode || 'manual', 40),
    status: cleanString(state.status || 'idle', 80),
    currentIndex,
    revision: _nonNegativeInteger(state.revision, 0),
    updatedAt: _nonNegativeInteger(state.updatedAt, Date.now()),
    itemCount: sourceItems.length,
    items,
    current: currentIndex >= 0 ? (items[currentIndex] || null) : null,
    hasMore: sourceItems.length > items.length,
    waitingCode: cleanString(state.waitingCode || '', 120),
    waitingReason: cleanLooseString(state.waitingReason || '', 500),
    waitingMessage: cleanLooseString(state.waitingMessage || '', 500),
    error: cleanLooseString(state.error || '', 500),
  };
}

function recordRuntimeQueueUpdated(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function') return null;
  const ctmSessionId = cleanString(
    input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '',
    160,
  );
  if (!ctmSessionId) return null;
  const state = boundedQueueState(input.state);
  const adapter = normalizeAdapter(input.adapter || input.provider || 'unknown');
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const [normalized] = agentSessionKernel.canonicalizeProviderRecords(adapter, [{
    id: `queue-updated:${state.revision}`,
    source: 'ctm-control',
    ctmControl: true,
    type: 'queue.updated',
    fidelity: 'runtime',
    timestamp: state.updatedAt,
    data: {
      ...state,
      authoritative: true,
    },
  }], {
    sessionId: ctmSessionId,
    providerSessionId: agentSessionId,
  });
  if (!normalized) return null;
  return agentSessionKernel.recordCanonicalEvent(db, ctmSessionId, normalized, {
    adapter,
    agentSessionId,
  });
}

module.exports = {
  MAX_QUEUE_EVENT_ITEMS,
  boundedQueueState,
  queueItemSummary,
  recordRuntimeQueueUpdated,
};
