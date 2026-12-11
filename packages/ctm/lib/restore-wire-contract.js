'use strict';

// Every
// `session-restore-failed` emit site in server.js (attach/memda, prepare-catch, create-rollback)
// funnels through restoreFailureWirePayload so the retryable/code/attempt/maxAttempts contract
// can never drift between sites. retryable === false iff EITHER the session is deterministically
// resume_blocked OR the restore backoff reports the auto-attempt ceiling is exhausted
// (attempt >= maxAutoAttempts, or shouldAttempt() reporting 'auto-ceiling') -- both read-only checks
// (shouldAttempt is pure; peek returns a copy), so this never itself consumes an attempt or
// perturbs the backoff ledger.
//
// Dependencies are injected (never required directly) so this stays testable in isolation and
// server.js singletons (getSessionResumeBlocked, the module's _restoreBackoff instance, _wsSend)
// stay the single source of truth.
function restoreFailureWirePayload(sessionId, { code, message, error, retryable: retryableOverride, detail } = {}, deps) {
  const { getSessionResumeBlocked, restoreBackoff, maxAutoAttempts } = deps;
  const blocked = getSessionResumeBlocked(sessionId);
  const bo = restoreBackoff.shouldAttempt(sessionId, Date.now());
  const attempt = Number(restoreBackoff.peek(sessionId)?.count || 0);
  // Critical: exhaustion may NOT be keyed on `reason === 'auto-ceiling'`
  // alone. shouldAttempt() checks its COOLDOWN window first, so a failure that lands inside its
  // own cooldown at attempt >= maxAutoAttempts reports reason:'cooldown' -- and the old
  // predicate then said retryable:true forever, which made the exhausted card literally
  // unreachable on exactly the route that produces it. The attempt COUNT is the authority; the
  // 'auto-ceiling' reason stays as a second, independent witness of the same fact.
  const exhausted = (maxAutoAttempts > 0 && attempt >= maxAutoAttempts)
    || (!bo.allow && bo.reason === 'auto-ceiling');
  // Important: a caller that KNOWS no server retry follows its own bail
  // (handleAttach's memda site A) may pin retryable:false. The override is one-way -- it can
  // never manufacture retryable:true over a real block/exhaustion, which stays authoritative.
  const retryable = !blocked && !exhausted && retryableOverride !== false;
  // Surface the launch-plan worker's last progress step (and phase) on the wire
  // so a client-visible restore failure can say WHERE it got stuck, not just that it did.
  // `detail` (an explicit override) wins over `error.detail`; either shape is honored as-is.
  const d = detail || error?.detail || null;
  const lastStep = d && typeof d.lastStep === 'string' && d.lastStep ? d.lastStep : '';
  const phase = d && typeof d.phase === 'string' && d.phase ? d.phase : '';
  return {
    type: 'session-restore-failed',
    id: sessionId,
    code: String(blocked?.code || code || error?.code || 'restore_failed'),
    message: String(message || error?.message || 'CTM could not restart the terminal process.').slice(0, 240),
    retryable, attempt, maxAttempts: maxAutoAttempts,
    ...(retryable ? { retryAfterMs: Math.max(0, Number(bo.retryAfterMs || 0)) } : {}),
    ...(lastStep || phase ? { detail: { ...(lastStep ? { lastStep } : {}), ...(phase ? { phase } : {}) } } : {}),
  };
}

// Announce a server-initiated retry to every attached OPEN client of a session, BEFORE
// prepare begins on that retry -- so a client that painted a red failure banner on the prior
// attempt learns the server is already retrying instead of waiting out its own timeout.
function announceDeferredRestoreRetry(session, { attempt, maxAttempts, source, phase, waitedMs }, deps) {
  const { wsSend } = deps;
  const hasPhase = typeof phase === 'string' && phase;
  for (const client of session.clients || []) {
    if (client?.readyState !== 1) continue;
    try {
      wsSend(client, JSON.stringify({
        type: 'session-restore-deferred',
        id: session.id,
        starting: true,
        attempt,
        maxAttempts,
        source,
        ...(hasPhase ? { phase, waitedMs: Number(waitedMs) || 0 } : {}),
      }));
    } catch { /* expected: best-effort notify, socket may already be closed */ }
  }
}

module.exports = { restoreFailureWirePayload, announceDeferredRestoreRetry };
