'use strict';
// Memda's structured error body (code/tls/hint) must survive into CTM callers so they can
// branch on code (MEMDA_QUERY_SERVICE_UNAVAILABLE) instead of guessing from the message.
function memdaDataError(upstream) {
  const message = upstream.json?.error || upstream.json?.reason || upstream.body || `Memda API returned ${upstream.status}`;
  return Object.assign(new Error(message), { status: upstream.status, code: upstream.json?.code || undefined, upstream: upstream.json });
}

// A brain-read outage answers with a MEMDA_QUERY_SERVICE_* code: UNAVAILABLE inside a slot's
// start backoff, and the trial start's own failure (START_TIMEOUT, EXITED, START_FAILED, ...)
// once the window ends. Every one of them means Memda answered — it is up, its reader is down.
const BRAIN_QUERY_OUTAGE_CODE = /^MEMDA_QUERY_SERVICE_/;

// The AI Providers overview's memda row. A brain-read outage means Memda is UP
// but degraded — not unreachable; every other failure keeps today's reachable:false shape.
function overviewMemdaState(err, port, message) {
  return err && BRAIN_QUERY_OUTAGE_CODE.test(String(err.code || ''))
    ? { reachable: true, degraded: true, port, code: err.code, error: message }
    : { reachable: false, port, error: message };
}

module.exports = { memdaDataError, overviewMemdaState, BRAIN_QUERY_OUTAGE_CODE };
