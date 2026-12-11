'use strict';

const agentSessionKernel = require('./agent-session-kernel');

function recordImportedAgentWebEvents(db, result, options = {}) {
  const adapter = String(options.adapter || 'opencode').trim().toLowerCase();
  const maxPackets = Math.max(1, Number(options.maxPackets || 8) || 8);
  const maxEvents = Math.max(1, Number(options.maxEvents || 500) || 500);
  const packets = Array.isArray(result?.agentWebEvents) ? result.agentWebEvents.slice(0, maxPackets) : [];
  let recorded = 0;
  for (const packet of packets) {
    const ctmSessionId = String(packet?.ctmSessionId || '').trim();
    const agentSessionId = String(packet?.agentSessionId || '').trim();
    if (!ctmSessionId || packet?.adapter !== adapter) continue;
    for (const event of (Array.isArray(packet.events) ? packet.events.slice(0, maxEvents) : [])) {
      if (!event || typeof event !== 'object') continue;
      agentSessionKernel.recordCanonicalEvent(db, ctmSessionId, event, { adapter, agentSessionId });
      recorded += 1;
    }
  }
  return recorded;
}

module.exports = { recordImportedAgentWebEvents };
