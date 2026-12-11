'use strict';

const crypto = require('crypto');
const { cleanString } = require('./runtime-contract');
const agentSessionKernel = require('./agent-session-kernel');
const { normalizeWorkPayload } = require('./agent-native-event-normalizer');

function _hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 20);
}

function recordRuntimeWorkUpdated(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function') return null;
  const ctmSessionId = cleanString(
    input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '',
    160,
  );
  if (!ctmSessionId) return null;
  const state = input.state && typeof input.state === 'object' ? input.state : {};
  const data = {
    ...normalizeWorkPayload({
      items: state.items || state.tasks || [],
      current: state.current || state.currentTask || null,
    }),
    authoritative: true,
  };
  const identity = _hash(JSON.stringify({ items: data.items, current: data.current }));
  const timestamp = Number(input.timestamp || state.updatedAt || 0) || Date.now();
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const [normalized] = agentSessionKernel.canonicalizeProviderRecords('memda', [{
    type: 'memda_part',
    partType: 'lane_event',
    uuid: `work-updated:${identity}`,
    timestamp,
    data,
  }], {
    sessionId: ctmSessionId,
    providerSessionId: agentSessionId,
  });
  if (!normalized) return null;
  return agentSessionKernel.recordCanonicalEvent(db, ctmSessionId, normalized, {
    adapter: 'memda',
    agentSessionId,
  });
}

module.exports = {
  recordRuntimeWorkUpdated,
};
