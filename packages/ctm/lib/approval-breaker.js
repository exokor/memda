'use strict';

// A logged, TTL-bounded, token-bucket breaker replaces the earlier latch
// (`_rememberFailedTransition`/`_failedProviderTransitions`, now deleted).
// Per-(sessionId, promptId) state machine:
//   closed -> open{reasonCode, openedAtMs, untilMs, attempts} -> half_open -> closed
// `open()` is only legal (by contract, enforced by the CALLER — the breaker
// has no visibility into delivery state) after delivery.state ∈ {sent,
// unknown} and the provider transition is not resolved. A human-
// initiated approval (`source:'human_pending'`) bypasses the breaker exactly
// as it bypassed the latch before — callers simply never call
// `allow()`/`open()` on that path.

const DEFAULT_TTL_MS = Number(process.env.CTM_APPROVAL_BREAKER_TTL_MS ?? 30000);
const DEFAULT_BUCKET = Object.freeze({ capacity: 3, refillMs: 600000 });

function createApprovalBreaker(options = {}) {
  const ttlMs = Math.max(1, Number(options.ttlMs ?? DEFAULT_TTL_MS) || DEFAULT_TTL_MS);
  const bucket = {
    capacity: Math.max(1, Number(options.bucket?.capacity ?? DEFAULT_BUCKET.capacity) || DEFAULT_BUCKET.capacity),
    refillMs: Math.max(1, Number(options.bucket?.refillMs ?? DEFAULT_BUCKET.refillMs) || DEFAULT_BUCKET.refillMs),
  };
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : console.log;
  const record = typeof options.record === 'function' ? options.record : () => {};

  // key -> { state, reasonCode, openedAtMs, untilMs, attempts, tokens,
  //          lastRefillAtMs, probeInFlight }
  const rows = new Map();

  function keyFor(sessionId, promptId) {
    return `${String(sessionId || '')}\u241F${String(promptId || '')}`;
  }

  // Breaker log lines carry the same 8-char id slices
  // every other [approval-*] line in this codebase uses \u2014 a full session/
  // prompt id per transition made the log unreadable next to its neighbours.
  function shortId(value) {
    return String(value || '').slice(0, 8);
  }

  function freshRow(nowMs) {
    return {
      state: 'closed',
      reasonCode: '',
      openedAtMs: 0,
      untilMs: 0,
      attempts: 0,
      tokens: bucket.capacity,
      lastRefillAtMs: nowMs,
      probeInFlight: false,
    };
  }

  function getRow(sessionId, promptId, nowMs) {
    const key = keyFor(sessionId, promptId);
    let row = rows.get(key);
    if (!row) {
      row = freshRow(nowMs);
      rows.set(key, row);
    }
    return { key, row };
  }

  // Passive TTL expiry ("cleared by TTL expiry"): a row whose `open`
  // window has elapsed reads as `half_open` even before the next `allow()`
  // mutates it. Read-only — callers that want the transition recorded call
  // `allow()`.
  function effective(row, nowMs) {
    if (row.state === 'open' && nowMs >= row.untilMs) {
      return { ...row, state: 'half_open' };
    }
    return row;
  }

  function refill(row, nowMs) {
    if (row.tokens >= bucket.capacity) {
      row.lastRefillAtMs = nowMs;
      return;
    }
    const elapsed = nowMs - row.lastRefillAtMs;
    if (elapsed <= 0) return;
    const grant = Math.floor(elapsed / bucket.refillMs);
    if (grant <= 0) return;
    row.tokens = Math.min(bucket.capacity, row.tokens + grant);
    row.lastRefillAtMs += grant * bucket.refillMs;
  }

  function publicState(row, nowMs) {
    const eff = effective(row, nowMs);
    return Object.freeze({
      state: eff.state,
      reasonCode: eff.reasonCode,
      openedAtMs: eff.openedAtMs,
      untilMs: eff.untilMs,
      attempts: eff.attempts,
      tokens: eff.tokens,
    });
  }

  function state(sessionId, promptId) {
    const nowMs = now();
    const { row } = getRow(sessionId, promptId, nowMs);
    return publicState(row, nowMs);
  }

  // The gate has two modes. `peek()` answers "would this
  // pass right now?" WITHOUT spending a token or claiming the half_open
  // probe; `allow()` spends. Callers that classify a detection long before
  // they know whether a delivery attempt will actually be scheduled (see
  // approval-agent.js handleApprovalCheck: dedup window, policy kernel and
  // the deny lane all sit between the gate check and `_scheduleRescueAttempt`)
  // must peek first and allow() only immediately before scheduling — otherwise
  // three detections that never reach delivery empty a 3-token bucket and the
  // outward code becomes attempts_exhausted while the breaker is still closed.
  function _gate(sessionId, promptId, consume) {
    const nowMs = now();
    const { row } = getRow(sessionId, promptId, nowMs);

    if (row.state === 'open' && nowMs >= row.untilMs) {
      if (!consume) return { ok: true };
      row.state = 'half_open';
      row.probeInFlight = false;
      log(`[approval-breaker] session=${shortId(sessionId)} prompt=${shortId(promptId)} open→half_open reason=ttl_expired until=${row.untilMs}`);
      record({ event: 'breaker', reasonCode: 'ttl_expired', promptId, sessionId, transition: 'open->half_open' });
    }

    if (row.state === 'open') {
      return { ok: false, reasonCode: 'breaker_open' };
    }

    if (row.state === 'half_open') {
      if (row.probeInFlight) return { ok: false, reasonCode: 'breaker_open' };
      if (!consume) return { ok: true };
      row.probeInFlight = true;
      return { ok: true };
    }

    if (!consume) {
      // A read-only refill projection: never mutate the row on a peek.
      const elapsed = Math.max(0, nowMs - row.lastRefillAtMs);
      const projected = Math.min(bucket.capacity, row.tokens + Math.floor(elapsed / bucket.refillMs));
      return projected < 1 ? { ok: false, reasonCode: 'bucket_empty' } : { ok: true };
    }
    refill(row, nowMs);
    if (row.tokens < 1) {
      return { ok: false, reasonCode: 'bucket_empty' };
    }
    row.tokens -= 1;
    return { ok: true };
  }

  function allow(sessionId, promptId) {
    return _gate(sessionId, promptId, true);
  }

  function peek(sessionId, promptId) {
    return _gate(sessionId, promptId, false);
  }

  function open(sessionId, promptId, reasonCode) {
    const nowMs = now();
    const { row } = getRow(sessionId, promptId, nowMs);
    const from = effective(row, nowMs).state;
    // Idempotency (concurrent-episode race fix): the breaker is keyed by
    // (sessionId, promptId), but the broker dedupes by episodeKey (which
    // also folds in humanInputGeneration + a recurrence suffix) — so two
    // concurrent episodes for the exact same prompt can both reach open()
    // for the SAME still-open row. A duplicate open() must not extend the
    // TTL window or inflate the attempts/token-bucket bookkeeping (that
    // would let a burst of concurrent failures silently lengthen the
    // cooldown far past a single caller's own TTL). Only a row that is
    // ACTUALLY open right now (not a stale/expired one, which `effective()`
    // already reports as 'half_open') is treated as a duplicate; a
    // half_open row whose probe just failed opens normally below.
    if (from === 'open') {
      log(`[approval-breaker] session=${shortId(sessionId)} prompt=${shortId(promptId)} open→open reason=open_duplicate until=${row.untilMs}`);
      record({ event: 'breaker', reasonCode: 'open_duplicate', promptId, sessionId, transition: 'open->open' });
      return publicState(row, nowMs);
    }
    row.state = 'open';
    row.reasonCode = String(reasonCode || 'transition_unverified');
    row.openedAtMs = nowMs;
    row.untilMs = nowMs + ttlMs;
    row.attempts += 1;
    row.probeInFlight = false;
    log(`[approval-breaker] session=${shortId(sessionId)} prompt=${shortId(promptId)} ${from}→open reason=${row.reasonCode} until=${row.untilMs}`);
    record({ event: 'breaker', reasonCode: row.reasonCode, promptId, sessionId, transition: `${from}->open` });
    return publicState(row, nowMs);
  }

  function succeed(sessionId, promptId) {
    const nowMs = now();
    const { row } = getRow(sessionId, promptId, nowMs);
    const from = effective(row, nowMs).state;
    row.state = 'closed';
    row.reasonCode = '';
    row.openedAtMs = 0;
    row.untilMs = 0;
    row.attempts = 0;
    row.probeInFlight = false;
    row.tokens = bucket.capacity;
    row.lastRefillAtMs = nowMs;
    log(`[approval-breaker] session=${shortId(sessionId)} prompt=${shortId(promptId)} ${from}→closed reason=delivery_succeeded until=0`);
    record({ event: 'breaker', reasonCode: 'delivery_succeeded', promptId, sessionId, transition: `${from}->closed` });
    return publicState(row, nowMs);
  }

  function reset(sessionId, promptId, by = 'human') {
    const nowMs = now();
    const { row } = getRow(sessionId, promptId, nowMs);
    const from = effective(row, nowMs).state;
    row.state = 'closed';
    row.reasonCode = '';
    row.openedAtMs = 0;
    row.untilMs = 0;
    row.attempts = 0;
    row.probeInFlight = false;
    row.tokens = bucket.capacity;
    row.lastRefillAtMs = nowMs;
    const reasonCode = `reset_${by}`;
    log(`[approval-breaker] session=${shortId(sessionId)} prompt=${shortId(promptId)} ${from}→closed reason=${reasonCode} until=0`);
    record({ event: 'breaker', reasonCode, promptId, sessionId, transition: `${from}->closed` });
    return publicState(row, nowMs);
  }

  function forgetSession(sessionId) {
    const prefix = `${String(sessionId || '')}\u241F`;
    for (const key of rows.keys()) {
      if (key.startsWith(prefix)) rows.delete(key);
    }
  }

  function snapshot() {
    const nowMs = now();
    return Object.freeze([...rows.values()].map(row => publicState(row, nowMs)));
  }

  return Object.freeze({
    state, allow, peek, open, succeed, reset, forgetSession, snapshot,
  });
}

module.exports = { createApprovalBreaker, DEFAULT_TTL_MS, DEFAULT_BUCKET };
