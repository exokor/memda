'use strict';

// Split a (potentially large) session-id list into ≤batchSize chunks and merge each
// chunk's { eventsBySession, truncated } read-pool response. Extracted out of server.js
// _hydrateCanonicalAgentEventCaches so the chunk-size behavior (≤4 sessions/call by default,
// was 16 — see server.js CANONICAL_HYDRATE_BATCH_SIZE) is unit-testable without booting the
// full server: the per-op declared byte bound (lib/read-pool-output-bound.js) only protects a
// SINGLE call's worth of sessions, so keeping each call small is what makes that bound useful.
async function hydrateCanonicalEventsChunked(sessionIds, { batchSize, fetchBatch, onBatch } = {}) {
  if (typeof fetchBatch !== 'function') throw new Error('hydrateCanonicalEventsChunked requires fetchBatch');
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
    .map((value) => String(value || '').trim()).filter(Boolean))];
  const size = Math.max(1, Number(batchSize) || 1);
  const eventsBySession = {};
  const truncated = {};
  for (let offset = 0; offset < ids.length; offset += size) {
    const batch = ids.slice(offset, offset + size);
    const result = await fetchBatch(batch);
    for (const sessionId of batch) {
      eventsBySession[sessionId] = (result && result.eventsBySession && result.eventsBySession[sessionId]) || [];
    }
    for (const sessionId of Object.keys((result && result.truncated) || {})) {
      if (result.truncated[sessionId]) truncated[sessionId] = true;
    }
    if (typeof onBatch === 'function') onBatch(batch, result);
  }
  return { eventsBySession, truncated };
}

module.exports = { hydrateCanonicalEventsChunked };
