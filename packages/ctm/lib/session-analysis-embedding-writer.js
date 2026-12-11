'use strict';

const memdaClient = require('./memda-client');

// Fire-and-forget push of a session's freshly (re)computed analysis
// text to Memda's embedding store (entityType 'session_analysis') so CTM's
// semantic session search has something to read. Before this, NOTHING wrote
// entity_type='session_analysis' embeddings — read-pool-worker.js's
// searchSimilarEntities(..., 'session_analysis') and search-status-query.js's
// embeddedSessions count were permanently 0, making the whole semantic-search
// leg a silent no-op (design rule: search surfaces must not imply
// semantic capability they don't have).
//
// Deliberately opportunistic: existing sessions gain an embedding the next
// time their analysis runs. There is NO mass backfill sweep here, by design.
//
// Callers must treat this as fire-and-forget: never await it in a way that
// blocks the analysis-save path, and never let its rejection fail the save.
// Failure logs once per process (throttled), not once per session.
let _warned = false;

function pushSessionAnalysisEmbedding(sessionId, text, { requestJson } = {}) {
  const id = String(sessionId || '').trim();
  const body = String(text || '').trim();
  if (!id || !body) return Promise.resolve({ ok: false, skipped: true, reason: 'missing_input' });
  const doRequest = requestJson || memdaClient.requestJson;
  return Promise.resolve()
    .then(() => doRequest('/api/memda/embeddings/upsert', {
      method: 'POST',
      body: { entityId: id, entityType: 'session_analysis', text: body },
    }))
    .catch((error) => {
      if (!_warned) {
        _warned = true;
        console.warn(
          '[session-analysis-embedding] memda upsert failed (throttled to once per boot; opportunistic-only, never blocks analysis save):',
          error?.message || error,
        );
      }
      return { ok: false, error: error?.message || String(error) };
    });
}

function _resetWarnedForTests() {
  _warned = false;
}

module.exports = { pushSessionAnalysisEmbedding, _resetWarnedForTests };
