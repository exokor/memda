'use strict';

// The four events that are the EVIDENCE a client freeze / server-pressure investigation
// needs must not share the base writer's fate. A db-owner worker held for many seconds can make a
// diagnostic row reach only the console and never telemetry.db. The drop site is the durable
// batcher: its flush is a best-effort db-owner op, and lib/db-owner-worker-client.js refuses
// best-effort ops outright while the worker is degraded (`CTM_DB_OWNER_WORKER_DEGRADED`), while a
// timed-out flush just rejects into server.js's `.catch(() => {})`. Either way the whole batch
// vanishes silently.
//
// So the event NAMES live here (one authority, consumed by server.js's batcher wiring and by the
// characterization/abuse tests) rather than being re-typed as string literals at each call site.
// Membership is deliberately exact-match, not a prefix glob: a future chatty `client-wake-*`
// event must opt in explicitly instead of silently consuming the protected evidence ring.
const EVIDENCE_CAP = 64;
const EVIDENCE_EVENTS = new Set([
  'client-loaf-burst',
  'client-wake-first-tick',
  'client-wake-longtasks',
  'server-memory',
]);

function isEvidenceEvent(event) {
  return EVIDENCE_EVENTS.has(String(event || ''));
}

// The protected evidence ring. Deliberately a bounded, oldest-dropping buffer whose
// `requeue` is the inverse of `drain` — that pair is what lets a REJECTED evidence flush put its
// rows back at the front for the next window instead of losing them (the earlier best-effort
// flush's `.catch(() => {})`). It is separate from the batcher's `pending`/`maxBuffer` ring, so
// ordinary diagnostic churn can never evict wake/freeze evidence.
function createEvidenceRing({ cap = EVIDENCE_CAP, onDrop = () => {} } = {}) {
  const capacity = Math.max(1, Number(cap) || EVIDENCE_CAP);
  let rows = [];
  function trim() {
    if (rows.length <= capacity) return;
    const overflow = rows.length - capacity;
    rows.splice(0, overflow); // newest kept
    onDrop(overflow);
  }
  return {
    push(row) { rows.push(row); trim(); },
    requeue(batch) { rows = batch.concat(rows); trim(); },
    drain() { const batch = rows; rows = []; return batch; },
    size() { return rows.length; },
  };
}

// A `client-wake-first-tick` beacon can reach ctm.log but produce NO
// `session_diagnostics` row, and the cause is unknowable after the fact — an overflow drop, a flush
// that timed out/rejected, and a store that skipped the row all look identical from the outside.
// These counters name the loss point for the NEXT occurrence. REPORT-ONLY: nothing here changes what
// is written, retried, dropped, or when — it only counts outcomes.
//
// Every counter counts ROWS (not batches) and is monotonic; `byEvent` is pre-seeded from
// EVIDENCE_EVENTS and ignores unknown names, so it stays bounded no matter what a caller passes.

/** The zeroed snapshot shape — the ONE definition shared by the counters and the no-op default. */
function zeroEvidenceLaneSnapshot(events = EVIDENCE_EVENTS) {
  const byEvent = {};
  for (const event of events) byEvent[event] = { enqueued: 0, flushedOk: 0 };
  return {
    enqueued: 0, flushedOk: 0, flushFailed: 0, requeued: 0, droppedOverflow: 0, insertedShortfall: 0,
    lastFailureAt: 0, lastFailure: '', byEvent,
  };
}

// The default when a caller passes no `laneStats`: every method a no-op and `snapshot()` zeroed. That
// is what keeps every existing caller — and the characterization golden — behaving as before.
const EVIDENCE_LANE_NOOP_STATS = Object.freeze({
  noteEnqueued() {}, noteDropped() {}, noteFlushed() {}, noteFlushFailed() {}, noteRequeued() {},
  snapshot: () => zeroEvidenceLaneSnapshot(),
});

function createEvidenceLaneStats({ events = EVIDENCE_EVENTS } = {}) {
  const known = events instanceof Set ? events : new Set(events);
  const byEvent = new Map();
  for (const event of Object.keys(zeroEvidenceLaneSnapshot(known).byEvent)) byEvent.set(event, { enqueued: 0, flushedOk: 0 });
  const totals = {
    enqueued: 0, flushedOk: 0, flushFailed: 0, requeued: 0, droppedOverflow: 0, insertedShortfall: 0,
  };
  let lastFailureAt = 0;
  let lastFailure = '';
  const rows = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);

  return {
    noteEnqueued(event) {
      const bucket = byEvent.get(String(event || ''));
      if (!bucket) return; // unknown event names are ignored: byEvent stays bounded to the allow-list
      totals.enqueued += 1;
      bucket.enqueued += 1;
    },
    noteDropped(n) {
      totals.droppedOverflow += rows(n);
    },
    noteFlushed(batch, result) {
      const count = Array.isArray(batch) ? batch.length : 0;
      totals.flushedOk += count;
      for (const row of batch || []) {
        const bucket = byEvent.get(String(row?.event || ''));
        if (bucket) bucket.flushedOk += 1;
      }
      const inserted = result && typeof result === 'object' ? result.inserted : null;
      if (Number.isFinite(inserted)) totals.insertedShortfall += Math.max(0, count - inserted);
    },
    noteFlushFailed(batch, error) {
      totals.flushFailed += Array.isArray(batch) ? batch.length : 0;
      lastFailureAt = Date.now();
      lastFailure = String((error && error.message) || error || '').slice(0, 120);
    },
    noteRequeued(n) {
      totals.requeued += rows(n);
    },
    snapshot() {
      const byEventSnapshot = {};
      for (const [event, bucket] of byEvent) {
        byEventSnapshot[event] = { enqueued: bucket.enqueued, flushedOk: bucket.flushedOk };
      }
      return { ...totals, lastFailureAt, lastFailure, byEvent: byEventSnapshot };
    },
  };
}

// One warn per class per window (default 60 s), carrying the current counters. Factored out of
// server.js so the rate limiter is unit-testable with an injected clock instead of only readable —
// the failure being diagnosed was exactly "the warning existed but the counters did not".
function createEvidenceLaneWarner({ log = (line) => console.warn(line), now = () => Date.now(), windowMs = 60000, counters = null } = {}) {
  const window = Math.max(1, Number(windowMs) || 60000);
  const lastAt = new Map();
  return {
    /** @returns {boolean} true when this call emitted a line (the class's window was open). */
    warn(cls, message) {
      const t = now();
      const last = lastAt.get(cls);
      // `undefined` (never warned) always warns — a fresh class must never be silenced by the
      // `0`-is-falsy trap, which is exactly the "the warning existed but never fired" failure mode.
      if (last !== undefined && t - last < window) return false;
      lastAt.set(cls, t);
      const snapshot = typeof counters === 'function' ? counters() : null;
      log(snapshot ? `${message} :: evidence-lane ${JSON.stringify(snapshot)}` : message);
      return true;
    },
  };
}

module.exports = {
  EVIDENCE_EVENTS, EVIDENCE_CAP, isEvidenceEvent, createEvidenceRing,
  zeroEvidenceLaneSnapshot, EVIDENCE_LANE_NOOP_STATS, createEvidenceLaneStats, createEvidenceLaneWarner,
};
