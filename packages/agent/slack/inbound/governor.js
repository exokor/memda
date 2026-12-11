'use strict';

// Slack inbound rate governor.
//
// Two token buckets, one per lane CLASS — not per lane, because the two MCP search
// walks (mentions + dms) share Slack's per-app search budget and both read lanes
// that call `slack_read_channel` (history only) share the history one:
//
//   search   18 / min   — slack_search_public_and_private (mentions + dms lanes)
//   history  40 / min   — slack_read_channel (history lane only)
//
// The dms lane moved off `slack_list_user_channels` +
// round-robin `slack_read_channel` and onto the search walk, so it is charged to
// `search`; `slack_list_user_channels` is no longer called at all.
//
// The bucket state lives in MODULE memory: the runtime worker process persists
// across runs, so a burst in one run reduces what the next run may spend.
// The clock is injectable so a test can prove a 429 blocks a class for the
// advertised `Retry-After` without sleeping.
//
// Blocking semantics: on a 429 the class is blocked until
// `now + Retry-After*1000`. `peek()`/`tryAcquire()` then refuse that class, so
// the lane YIELDS for this run — the job never waits inside the run beyond a page
// boundary, and the run finishes `succeeded` with a `partial:` note.

// Tokens per 60 000 ms window, per class.
const CLASS_LIMITS = Object.freeze({ search: 18, history: 40 });
const WINDOW_MS = 60_000;
const CLASS_NAMES = Object.freeze(Object.keys(CLASS_LIMITS));

function assertClass(cls) {
  if (!Object.prototype.hasOwnProperty.call(CLASS_LIMITS, cls)) {
    throw new Error(`unknown governor class: ${JSON.stringify(cls)}`);
  }
}

/** Milliseconds, or 0 for anything non-finite (a malformed Retry-After). */
function msOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** "rate-limited 7s" — the phrase run.js renders after `partial: <lane> `. */
function rateLimitedReason(retryAfterMs) {
  const seconds = Math.max(1, Math.ceil(Number(retryAfterMs || 0) / 1000));
  return `rate-limited ${seconds}s`;
}

function createGovernor({ now = () => Date.now() } = {}) {
  const buckets = new Map();

  function bucket(cls) {
    assertClass(cls);
    let b = buckets.get(cls);
    if (!b) {
      b = { tokens: CLASS_LIMITS[cls], updatedAtMs: Number(now()), blockedUntilMs: 0 };
      buckets.set(cls, b);
    }
    return b;
  }

  /** Refill a bucket for the time elapsed since it was last touched. */
  function refill(cls, b) {
    const at = Number(now());
    const elapsed = Math.max(0, at - b.updatedAtMs);
    if (elapsed > 0) {
      b.tokens = Math.min(CLASS_LIMITS[cls], b.tokens + elapsed * (CLASS_LIMITS[cls] / WINDOW_MS));
      b.updatedAtMs = at;
    }
    return at;
  }

  function blockedRemainingMs(b, at) {
    return b.blockedUntilMs > at ? b.blockedUntilMs - at : 0;
  }

  function msUntilToken(cls, b) {
    const missing = 1 - b.tokens;
    if (missing <= 0) return 0;
    return Math.ceil(missing * (WINDOW_MS / CLASS_LIMITS[cls]));
  }

  /** The class's per-window capacity (18 or 40). */
  function capacity(cls) {
    assertClass(cls);
    return CLASS_LIMITS[cls];
  }

  /**
   * Look at a class without spending a token. `{ok:true}` or
   * `{ok:false, reason:'blocked'|'exhausted', retryAfterMs}`.
   */
  function peek(cls) {
    const b = bucket(cls);
    const at = refill(cls, b);
    const blocked = blockedRemainingMs(b, at);
    if (blocked > 0) return { ok: false, reason: 'blocked', retryAfterMs: blocked };
    if (b.tokens < 1) return { ok: false, reason: 'exhausted', retryAfterMs: msUntilToken(cls, b) };
    return { ok: true, retryAfterMs: 0 };
  }

  /** Spend one token from a class, or report why it cannot. */
  function tryAcquire(cls, count = 1) {
    const b = bucket(cls);
    const at = refill(cls, b);
    const blocked = blockedRemainingMs(b, at);
    if (blocked > 0) return { ok: false, reason: 'blocked', retryAfterMs: blocked };
    if (b.tokens < count) return { ok: false, reason: 'exhausted', retryAfterMs: msUntilToken(cls, b) };
    b.tokens -= count;
    return { ok: true, retryAfterMs: 0 };
  }

  /** Blocks the class until `now + retryAfterMs`. Only ever moves the block later. */
  function noteRateLimit(cls, retryAfterMs) {
    const b = bucket(cls);
    const at = refill(cls, b);
    const until = at + Math.max(0, msOrZero(retryAfterMs));
    b.blockedUntilMs = Math.max(b.blockedUntilMs, until);
    return blockedRemainingMs(b, at);
  }

  /** Whole tokens left in the class right now (floored, after refill). */
  function remaining(cls) {
    const b = bucket(cls);
    refill(cls, b);
    return Math.floor(b.tokens);
  }

  function snapshot() {
    const out = {};
    for (const cls of CLASS_NAMES) {
      const b = bucket(cls);
      refill(cls, b);
      out[cls] = { tokens: b.tokens, blockedUntilMs: b.blockedUntilMs };
    }
    return out;
  }

  function reset() {
    buckets.clear();
  }

  return { capacity, peek, tryAcquire, noteRateLimit, remaining, snapshot, reset, rateLimitedReason };
}

// The process-wide governor the builtin uses in production (bucket state
// lives in module memory because the runtime worker persists across runs).
let _defaultGovernor = null;

function getDefaultGovernor(now) {
  if (!_defaultGovernor) _defaultGovernor = createGovernor(now ? { now } : {});
  return _defaultGovernor;
}

function resetDefaultGovernorForTests() {
  _defaultGovernor = null;
}

module.exports = {
  CLASS_LIMITS,
  CLASS_NAMES,
  WINDOW_MS,
  createGovernor,
  getDefaultGovernor,
  resetDefaultGovernorForTests,
  rateLimitedReason,
};
