'use strict';
// Small reusable per-key(-per-reason) drop/warn throttle: accumulate a count per
// (key, reason) pair and signal "warn now" once the accumulated count exceeds `threshold` AND at
// least `throttleMs` has passed since the last warn for that pair. Resets the count on warn so the
// NEXT warn reports drops accumulated since then, not a running total.
//
// Used for state-sync frame fan-out drops and worker ack-stall visibility — both cases where a
// failure was previously silent (recorded nowhere, or only in a DB diagnostic nobody watches) and
// needed a throttled console line without spamming on every single occurrence.
function createDropThrottle(opts) {
  const o = opts || {};
  const threshold = Number(o.threshold) > 0 ? Number(o.threshold) : 20;
  const throttleMs = Number(o.throttleMs) > 0 ? Number(o.throttleMs) : 30000;
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const byKey = new Map(); // key -> { [reason]: { count, lastWarnAt } }

  // Returns the count to report (and resets it) when this note should trigger a warn; null otherwise.
  function note(key, reason) {
    if (!key) return null;
    let byReason = byKey.get(key);
    if (!byReason) { byReason = {}; byKey.set(key, byReason); }
    let entry = byReason[reason];
    if (!entry) { entry = { count: 0, lastWarnAt: 0 }; byReason[reason] = entry; }
    entry.count += 1;
    const t = now();
    if (entry.count > threshold && (t - entry.lastWarnAt) >= throttleMs) {
      entry.lastWarnAt = t;
      const reported = entry.count;
      entry.count = 0;
      return reported;
    }
    return null;
  }

  return { note };
}

// Fires exactly once
// per key, ever (until evicted), then never again -- orthogonal to createDropThrottle's
// repeated warn-after-threshold behavior above. Used to persist one UNTHROTTLED diagnostic row
// per (sessionId, reason, clientId) triple the very first time it is ever seen, alongside the
// existing threshold/throttle counter, which keeps counting every occurrence including the
// first. Bounded (oldest evicted) so an adversarial/high-cardinality key can't grow this
// unboundedly.
function createFirstOccurrenceTracker(opts) {
  const o = opts || {};
  const cap = Number(o.cap) > 0 ? Number(o.cap) : 2048;
  const seen = new Map();

  // Returns true the first time `key` is noted, false every time after.
  function noteFirst(key) {
    if (!key) return false;
    if (seen.has(key)) return false;
    seen.set(key, true);
    while (seen.size > cap) seen.delete(seen.keys().next().value);
    return true;
  }

  return { noteFirst };
}

module.exports = { createDropThrottle, createFirstOccurrenceTracker };
