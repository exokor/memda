'use strict';

// The DEDUPE MAP a gate refusal is passed through before it becomes an audit row.
//
// Why this file exists: a refused gated op writes no audit line today (lib/hub-bridge.js's gate
// branch), so a "refused right after approval" report cannot be settled from the hub's own log.
// Writing one row per refusal is not an option either — a refusal storm would
// have produced one row per retry — so the audit bounds it: at most ONE row per
// (machineId, callerSessionId, tier, code) per 60 s, and the op is still never executed.
//
// The map is a small pure factory so a test drives it with an injected clock and a recording sink and
// never reaches the audit store, the data dir or the filesystem. `now` is the access store's injected
// clock (`_d().now()`), so the window a production hub measures is the same wall clock every other
// access row is stamped with.

// The window, and the ceiling that keeps a hostile caller from growing the map without bound (one
// entry per distinct triple; a hub that sees more than 2048 distinguishable triples inside one window
// has far bigger problems than a dropped dedupe entry).
const REFUSAL_WINDOW_MS = 60_000;
const REFUSAL_MAX_KEYS = 2048;

/**
 * The refusal dedupe map.
 *
 * @param {object} deps
 * @param {(row: object) => void} deps.audit  the audit writer a written row is handed to
 * @param {() => number} deps.now             the injected clock (ms)
 * @param {number} [deps.windowMs]            the dedupe window (default 60 s)
 * @returns {{ note: (row: object) => boolean, reset: () => void }}
 */
function createRefusalAudit({ audit, now, windowMs = REFUSAL_WINDOW_MS } = {}) {
  // `${machineId}\u0000${callerSessionId}\u0000${tier}\u0000${code}` -> the ms of the last row WRITTEN
  // for that triple. Insertion-ordered, so "drop the oldest" below is the entry that was written first.
  const seen = new Map();
  const window = Number(windowMs) > 0 ? Number(windowMs) : REFUSAL_WINDOW_MS;
  const nowMs = () => Number(now()) || 0;
  const sink = typeof audit === 'function' ? audit : () => {};

  /** Drop every entry older than the window. An entry exactly one window old is already stale. */
  function prune(at) {
    for (const [key, writtenAt] of seen) {
      if (at - writtenAt >= window) seen.delete(key);
    }
  }

  function keyOf(row) {
    const source = row && typeof row === 'object' ? row : {};
    return [
      String(source.machineId || ''),
      String(source.callerSessionId || ''),
      String(source.tier || ''),
      String(source.code || ''),
    ].join('\u0000');
  }

  /**
   * Audit this refusal UNLESS the same triple was written inside the window. Returns whether a
   * row was written, so a caller (or a test) can tell a fresh row from a suppressed one. The op this
   * row describes is never executed — this map decides nothing, it only decides whether to speak.
   * @returns {boolean} true when `audit` was handed a row
   */
  function note(row) {
    const at = nowMs();
    prune(at);
    const key = keyOf(row);
    const last = seen.get(key);
    if (last !== undefined && at - last < window) return false;
    seen.set(key, at);
    // Size bound: prune alone leaves the map at "distinct triples in the window"; a caller that
    // names more than REFUSAL_MAX_KEYS of them must not be able to grow it without bound. Drop the
    // OLDEST (first-inserted) until it fits again.
    while (seen.size > REFUSAL_MAX_KEYS) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
    sink(row);
    return true;
  }

  /** Tests only: forget every triple, so the next `note()` always writes. */
  function reset() {
    seen.clear();
  }

  return { note, reset };
}

module.exports = {
  REFUSAL_WINDOW_MS,
  REFUSAL_MAX_KEYS,
  createRefusalAudit,
};
