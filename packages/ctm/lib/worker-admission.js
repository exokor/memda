'use strict';

// Admission per route, not retry, and not a concurrency cap. Both worker CLIs already retry
// internally against a 429 (Codex 4 HTTP + 5 SSE; Claude api_retry) -- this module gates
// LAUNCHES on a route that a provider has recently proven throttled or out of quota, so a new
// worker never launches straight into an exhausted window. There is deliberately NO limit on
// how many workers run at once on a route: only provider-sourced holds refuse a launch.
// It is pure, synchronous, in-memory bookkeeping: no timers, no queue, no re-issued launch
// (a source-contract test greps this exact file for setTimeout/setInterval = 0 -- do not add
// either).

const WINDOW_MS = 300_000; // window constant for the recent-429 count.
const THROTTLE_THRESHOLD = 2; // >=2 transient 429 endings within the window throttles the alias.

// alias -> { throttles: number[], holdUntil: number, quotaHeld: boolean,
//            quotaUntil: number|null, refusals: number, lastRefusalAt: number,
//            changedAtMs: number|null }
// throttles are sorted ascending; only throttling-failure timestamps within the window are
// ever kept -- pruned on every call so this map never grows unbounded across a long-lived
// server process. holdUntil (ms epoch, 0 = none) is the horizon a transient 429's
// retry_after_ms sets. Quota state is separate: quotaUntil is a trusted provider reset, or
// null for an indefinite hold released only by onUpstreamReady(alias) after a successful
// provider probe. refusals/lastRefusalAt count admit() refusals for observability.
// changedAtMs is the instant THIS process last wrote first-hand state for the route --
// stamped by onWorkerEnd/onUpstreamReady only, never by restoreQuotaHold, whose whole job is to
// fill a route this process has not touched since boot.
const _routes = new Map();
const _listeners = new Set();

function _entry(alias) {
  const key = String(alias || '');
  let entry = _routes.get(key);
  if (!entry) {
    entry = { throttles: [], holdUntil: 0, quotaHeld: false, quotaUntil: null, refusals: 0, lastRefusalAt: 0, changedAtMs: null };
    _routes.set(key, entry);
  }
  return entry;
}

// Returns true when at least one throttle timestamp was dropped.
function _prune(entry, now, windowMs) {
  const cutoff = now - windowMs;
  let i = 0;
  while (i < entry.throttles.length && entry.throttles[i] < cutoff) i += 1;
  if (i > 0) entry.throttles.splice(0, i);
  return i > 0;
}

// Returns true when an expired quota hold was cleared.
function _expireQuota(entry, nowMs) {
  if (entry.quotaHeld && entry.quotaUntil != null && entry.quotaUntil <= nowMs) {
    entry.quotaHeld = false;
    entry.quotaUntil = null;
    return true;
  }
  return false;
}

function _notify(alias) {
  const key = String(alias || '');
  for (const listener of Array.from(_listeners)) {
    try {
      listener(key);
    } catch (err) {
      console.warn('[worker-admission] onChange listener failed:', err && err.message);
    }
  }
}

// onChange(listener) -> unsubscribe. listener(alias) fires synchronously after a state change
// that can lift or alter a hold (onWorkerEnd, onUpstreamReady, restoreQuotaHold, and an
// admit() whose prune/expire step removed a throttle or cleared an expired quota hold).
function onChange(listener) {
  if (typeof listener !== 'function') return () => {};
  _listeners.add(listener);
  return () => { _listeners.delete(listener); };
}

// The instant the recent-429 window stops holding the route: throttles are sorted oldest
// first and the route is held while length >= threshold, so it clears when the
// (length - threshold)th oldest throttle ages out. 0 when the window is not holding.
function _windowClearsAt(entry, windowMs, throttleThreshold) {
  const recentThrottles = entry.throttles.length;
  if (recentThrottles < throttleThreshold) return 0;
  return entry.throttles[recentThrottles - throttleThreshold] + windowMs;
}

// Decides what admit() would answer right now. Pure: no counters touched.
function _decide(entry, nowMs, windowMs, throttleThreshold) {
  const recentThrottles = entry.throttles.length;
  if (entry.quotaHeld) {
    const retryAfter = entry.quotaUntil == null ? null : Math.max(0, entry.quotaUntil - nowMs);
    return {
      reason: 'quota_held',
      retry_after_ms: retryAfter,
      until: entry.quotaUntil == null ? null : new Date(entry.quotaUntil).toISOString(),
      recent_throttles: recentThrottles,
    };
  }
  const windowClearsAt = _windowClearsAt(entry, windowMs, throttleThreshold);
  const windowed = windowClearsAt > 0;
  const held = entry.holdUntil > nowMs;
  if (held) {
    const windowRetry = windowed ? windowClearsAt - nowMs : 0;
    const retryAfterMs = Math.max(0, windowRetry, entry.holdUntil - nowMs);
    return {
      reason: 'provider_retry_after',
      retry_after_ms: retryAfterMs,
      until: new Date(nowMs + retryAfterMs).toISOString(),
      recent_throttles: recentThrottles,
    };
  }
  if (windowed) {
    const retryAfterMs = Math.max(0, windowClearsAt - nowMs);
    return {
      reason: 'recent_429s',
      retry_after_ms: retryAfterMs,
      until: new Date(nowMs + retryAfterMs).toISOString(),
      recent_throttles: recentThrottles,
    };
  }
  return null;
}

// admit(alias, opts) ->
//   { ok: true }
//   { ok: false, reason: 'quota_held'|'provider_retry_after'|'recent_429s',
//     retry_after_ms: number|null, until: string|null, recent_throttles: number }
// Pure read on the ok path (never increments anything). A refusal bumps the alias's
// refusals counter. Precedence when several apply: quota_held > provider_retry_after >
// recent_429s. retry_after_ms/until are null only for a quota hold with no trusted reset.
function admit(alias, {
  windowMs = WINDOW_MS,
  throttleThreshold = THROTTLE_THRESHOLD,
  now = Date.now,
} = {}) {
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const entry = _entry(alias);
  const pruned = _prune(entry, nowMs, windowMs);
  const expired = _expireQuota(entry, nowMs);
  const decision = _decide(entry, nowMs, windowMs, throttleThreshold);
  if (decision) {
    entry.refusals += 1;
    entry.lastRefusalAt = nowMs;
  }
  if (pruned || expired) _notify(alias);
  return decision ? { ok: false, ...decision } : { ok: true };
}

function _setQuotaHold(entry, failure, nowMs) {
  const wasQuotaHeld = entry.quotaHeld;
  entry.quotaHeld = true;
  const retryAfter = failure.retry_after_ms == null ? NaN : Number(failure.retry_after_ms);
  if (!Number.isFinite(retryAfter)) {
    entry.quotaUntil = null;
  } else if (!wasQuotaHeld) {
    entry.quotaUntil = nowMs + Math.max(0, retryAfter);
  } else if (entry.quotaUntil != null) {
    entry.quotaUntil = Math.max(entry.quotaUntil, nowMs + Math.max(0, retryAfter));
  }
}

// onWorkerEnd(alias, failure) -- records a throttle timestamp only when
// (failure.class === 'transient' AND failure.http_status === 429) OR failure.class ===
// 'quota' -- an unclassified failure (classifyFailure's own safe default) carries
// http_status: null and must never trip admission on its own. A quota failure is a
// provider saying "stop", so ONE of them holds the route for the provider's own positive
// failure.retry_after_ms (else indefinitely until a probe succeeds); a 429 with a positive
// retry_after_ms holds it for that long too (holdUntil = max(existing, now + retry_after_ms)).
function onWorkerEnd(alias, failure, { windowMs = WINDOW_MS, now = Date.now } = {}) {
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const entry = _entry(alias);
  entry.changedAtMs = nowMs;
  const isQuota = !!failure && failure.class === 'quota';
  if (isQuota) {
    _setQuotaHold(entry, failure, nowMs);
  } else if (failure && failure.class === 'transient' && failure.http_status === 429) {
    entry.throttles.push(nowMs);
    const retryAfter = Number(failure.retry_after_ms);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      entry.holdUntil = Math.max(entry.holdUntil, nowMs + retryAfter);
    }
  }
  _prune(entry, nowMs, windowMs);
  _notify(alias);
}

// Called only after a successful upstream readiness probe. Clears any quota hold for alias.
function onUpstreamReady(alias, { now = Date.now } = {}) {
  const entry = _entry(alias);
  entry.changedAtMs = typeof now === 'function' ? now() : Number(now);
  entry.quotaHeld = false;
  entry.quotaUntil = null;
  _notify(alias);
}

// Restore a durable terminal quota record. The stored retry_after_ms is relative to
// observedAtMs, so subtract time elapsed while CTM was down. Returns true only when a hold was
// actually applied (false for a non-quota failure, or a skip) so the boot caller counts what
// it really restored.
function restoreQuotaHold(alias, failure, { observedAtMs, now = Date.now } = {}) {
  if (!failure || failure.class !== 'quota') return false;
  if (_entry(alias).changedAtMs != null) return false; // This process already has first-hand state for the route
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const observedMs = Number(observedAtMs);
  const retryAfter = failure.retry_after_ms == null ? NaN : Number(failure.retry_after_ms);
  const elapsedMs = Number.isFinite(observedMs) ? Math.max(0, nowMs - observedMs) : 0;
  const restoredFailure = {
    ...failure,
    retry_after_ms: Number.isFinite(retryAfter) ? Math.max(0, retryAfter - elapsedMs) : null,
  };
  _setQuotaHold(_entry(alias), restoredFailure, nowMs);
  _notify(alias);
  return true;
}

// snapshot() -> { [alias]: { recent_throttles, throttled_until, quota_held, reason,
//                            refusals, last_refusal_at } }
// GET /api/sessions/delegate/admission returns this verbatim; memda_list_worker_routes
// (memda side) merges throttled_until onto the matching route. `reason` is what admit()
// would answer right now (null when it would admit); computing it never bumps `refusals`.
function snapshot({
  windowMs = WINDOW_MS,
  throttleThreshold = THROTTLE_THRESHOLD,
  now = Date.now,
} = {}) {
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const out = {};
  for (const [alias, entry] of _routes) {
    _prune(entry, nowMs, windowMs);
    _expireQuota(entry, nowMs);
    const recentThrottles = entry.throttles.length;
    const untilMs = Math.max(
      _windowClearsAt(entry, windowMs, throttleThreshold),
      entry.holdUntil > nowMs ? entry.holdUntil : 0,
      entry.quotaHeld && entry.quotaUntil != null ? entry.quotaUntil : 0,
    );
    const decision = _decide(entry, nowMs, windowMs, throttleThreshold);
    out[alias] = {
      recent_throttles: recentThrottles,
      throttled_until: untilMs > 0 ? new Date(untilMs).toISOString() : null,
      quota_held: entry.quotaHeld,
      reason: decision ? decision.reason : null,
      refusals: entry.refusals,
      last_refusal_at: entry.lastRefusalAt > 0 ? new Date(entry.lastRefusalAt).toISOString() : null,
    };
  }
  return out;
}

// Test-only: clears all in-memory state so tests never leak an alias's throttles into a
// later, unrelated test.
function _reset() {
  _routes.clear();
  _listeners.clear();
}

module.exports = {
  admit,
  onWorkerEnd,
  onUpstreamReady,
  restoreQuotaHold,
  snapshot,
  onChange,
  _reset,
  WINDOW_MS,
  THROTTLE_THRESHOLD,
};
