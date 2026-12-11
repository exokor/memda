'use strict';

// No terminal payload (snapshot serialize,
// cached snapshot, composed seed) may be SERVED at a grid that contradicts the current
// authoritative PTY grid. Production evidence: a snapshot request
// arrived carrying a STALE requested grid (185x48 — the client had been dragged back to it by an
// activation seed re-application) while the PTY had already moved on to 185x50. The server saw
// dimensionsMatch:false against its 50-row cache, skipped the cache, fresh-serialized the mirror
// AT THE STALE 48, and sent it — re-imposing the wrong grid on the client and re-arming the
// 48<->50 ping-pong.
//
// The fix is an invariant, not a special case: a requested grid is only honored when it agrees
// with the PTY. Otherwise the server serves/serializes at the PTY's grid and stamps the outgoing
// payload with those authoritative dims — the client already resizes itself to match whatever
// dims a payload carries, so once every payload carries the true grid the ping-pong has nothing
// left to feed on.
//
// Pure decision, no I/O — the caller applies it to whichever grid it is about to serve/serialize.
function decideServeGrid(input = {}) {
  const reqCols = Math.floor(Number(input.reqCols) || 0);
  const reqRows = Math.floor(Number(input.reqRows) || 0);
  const ptyCols = Math.floor(Number(input.ptyCols) || 0);
  const ptyRows = Math.floor(Number(input.ptyRows) || 0);
  const embargoEnabled = input.embargoEnabled !== false; // default on, mirrors CTM_STALE_GRID_EMBARGO
  const ptyValid = ptyCols > 0 && ptyRows > 0;
  if (!embargoEnabled || !ptyValid || (reqCols === ptyCols && reqRows === ptyRows)) {
    // Nothing to coerce: embargo disabled, PTY has no valid baseline yet (fresh spawn — the
    // request IS the baseline), or the request already agrees with the PTY.
    const cols = reqCols > 0 ? reqCols : ptyCols;
    const rows = reqRows > 0 ? reqRows : ptyRows;
    return { cols, rows, coerced: false };
  }
  return { cols: ptyCols, rows: ptyRows, coerced: true };
}

// Merged in from lib/stale-grid-circuit-breaker.js. decideServeGrid above
// has no memory: called again a moment later with the identical stale ask, it coerces again,
// every single time. Production evidence: identical stale-grid-request-coerced events in
// 42s (requestedCols=185 requestedRows=48 -> ptyCols=185 ptyRows=50), each producing a fresh
// ~22KB snapshot serialize the client then failed to apply — the server "coerces and re-serves
// indefinitely," with nothing detecting "the same client keeps asking for the same wrong grid
// and never acks the answer." One module now owns both halves of the feedback loop: whether a
// grid is stale (above) and how often to keep re-serving the same stale answer (below).
//
// This decides HOW OFTEN to actually re-serve for the SAME stale ask from the SAME client once an
// answer has already been sent and not yet acked: serve at most once per an escalating backoff
// window (1s -> 2s -> 5s, capped), coalesce the "throttled" observability into one note per
// window instead of one per dropped request, and — after enough consecutive unacked re-serves —
// surface exactly one `client-grid-mismatch-wedged` diagnostic so a future investigator can tell
// "this page is stale, reload it" instead of reading 117 near-identical rows.
//
// Pure decision + state transition. The caller owns a persistent Map entry per (session, client)
// — see server.js's `_staleGridThrottleState` — and passes it in as `prior`, storing whatever
// `next` this returns for the following call. No I/O, no clock reads (caller passes `now`), no
// Map internals leak into this module — same shape as lib/state-sync/ack-stall-autoheal.js's
// heal-state bookkeeping convention.

const BACKOFF_STEPS_MS = Object.freeze([1000, 2000, 5000]); // 1s -> 2s -> 5s, capped
const DEFAULT_WEDGED_THRESHOLD = 5; // consecutive unacked re-serves before the wedged diagnostic

/**
 * @param {Object} input
 * @param {number} input.now - caller's clock (ms)
 * @param {number} input.ackedSeq - the client's current acked/received sequence for this session
 *   (whatever monotonic counter the caller already tracks — e.g. the state-sync client ledger's
 *   ackReceivedSeq). Advancing since the last serve means the client is alive and processing
 *   frames again — reset the backoff immediately; a healthy client pays no penalty.
 * @param {number} input.cols - the (coerced) grid about to be served
 * @param {number} input.rows
 * @param {Object|null} input.prior - the caller's persisted state for this (session, client), or
 *   null/undefined on the very first observation.
 * @param {number} [input.wedgedThreshold]
 * @returns {{action: 'serve'|'throttle', shouldLogThrottle: boolean, emitWedged: boolean, next: Object}}
 *   `next` must be stored by the caller and passed back as `prior` on the following call.
 */
function decideStaleGridThrottle({
  now = 0,
  ackedSeq = 0,
  cols = 0,
  rows = 0,
  prior = null,
  wedgedThreshold = DEFAULT_WEDGED_THRESHOLD,
} = {}) {
  const ackedSince = !prior || Number(ackedSeq) > Number(prior.lastAckedSeqAtServe || 0);
  const sameGrid = !!prior && prior.grid && prior.grid.cols === cols && prior.grid.rows === rows;

  if (ackedSince || !sameGrid) {
    // Either the client acked since the last serve (a healthy client resets the backoff
    // immediately — no penalty), or the coerced grid CHANGED (the PTY resized again — a
    // genuinely new ask, not a repeat of the same stale one). Serve now, fresh state.
    return {
      action: 'serve',
      shouldLogThrottle: false,
      emitWedged: false,
      next: {
        lastServedAt: now, lastAckedSeqAtServe: ackedSeq, grid: { cols, rows },
        consecutiveUnacked: 1, backoffIndex: 0, wedgedEmitted: false, throttleLoggedThisWindow: false,
      },
    };
  }

  const backoffIndex = Math.min(Math.max(Number(prior.backoffIndex) || 0, 0), BACKOFF_STEPS_MS.length - 1);
  const backoffMs = BACKOFF_STEPS_MS[backoffIndex];
  const elapsed = Number(now) - Number(prior.lastServedAt || 0);

  if (elapsed < backoffMs) {
    // Still inside the backoff window for this exact repeat ask: do not re-serve. Log the
    // "throttled" observability at most ONCE per window (first throttle after the last serve),
    // not once per dropped request — see throttleLoggedThisWindow.
    return {
      action: 'throttle',
      shouldLogThrottle: !prior.throttleLoggedThisWindow,
      emitWedged: false,
      next: { ...prior, throttleLoggedThisWindow: true },
    };
  }

  // Backoff elapsed with no intervening ack: this is another unacked re-serve of the identical
  // stale ask. Escalate the backoff for next time and count it toward the wedged threshold.
  const consecutiveUnacked = (Number(prior.consecutiveUnacked) || 0) + 1;
  const nextBackoffIndex = Math.min(backoffIndex + 1, BACKOFF_STEPS_MS.length - 1);
  const shouldEmitWedged = consecutiveUnacked >= wedgedThreshold && !prior.wedgedEmitted;
  return {
    action: 'serve',
    shouldLogThrottle: false,
    emitWedged: shouldEmitWedged,
    next: {
      lastServedAt: now, lastAckedSeqAtServe: ackedSeq, grid: { cols, rows },
      consecutiveUnacked, backoffIndex: nextBackoffIndex,
      wedgedEmitted: prior.wedgedEmitted || shouldEmitWedged,
      throttleLoggedThisWindow: false,
    },
  };
}

module.exports = { decideServeGrid, decideStaleGridThrottle, BACKOFF_STEPS_MS, DEFAULT_WEDGED_THRESHOLD };
