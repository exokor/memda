'use strict';

function createAgentWebStreamIngress({ recordCanonicalEvent } = {}) {
  if (typeof recordCanonicalEvent !== 'function') {
    throw new TypeError('recordCanonicalEvent is required');
  }
  const bySourceEvent = new WeakMap();
  const counters = {
    sourceEvents: 0,
    canonicalizations: 0,
    cacheHits: 0,
    projections: 0,
  };

  function canonicalize(ctmSessionId, sourceEvent, context = {}) {
    if (!sourceEvent || typeof sourceEvent !== 'object') return null;
    const cleanSessionId = String(ctmSessionId || '').trim();
    if (!cleanSessionId) return null;
    const cached = bySourceEvent.get(sourceEvent);
    if (cached?.ctmSessionId === cleanSessionId) {
      counters.cacheHits += 1;
      return cached.canonical;
    }
    counters.sourceEvents += 1;
    counters.canonicalizations += 1;
    const canonical = recordCanonicalEvent(cleanSessionId, sourceEvent, context) || null;
    bySourceEvent.set(sourceEvent, { ctmSessionId: cleanSessionId, canonical });
    return canonical;
  }

  function projectWsPayload(ctmSessionId, sourceEvent, canonical) {
    if (!canonical || !Number.isFinite(Number(canonical.seq)) || Number(canonical.seq) <= 0) return null;
    counters.projections += 1;
    const revision = Math.max(1, Number(canonical.revision || canonical.seq));
    return {
      ...canonical,
      revision,
      type: 'stream-event',
      eventType: canonical.type,
      role: canonical.role,
      ctmSessionId,
      sessionId: sourceEvent?.sessionId,
      agentSessionId: sourceEvent?.agentSessionId || sourceEvent?.sessionId,
      data: { type: canonical.type, ...(canonical.data || {}), revision },
    };
  }

  function getCounters() {
    return { ...counters };
  }

  return { canonicalize, projectWsPayload, getCounters };
}

module.exports = { createAgentWebStreamIngress };
