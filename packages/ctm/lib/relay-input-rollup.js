'use strict';

// the PER-MINUTE relay-input rollup — one diagnostic row per (link, session) minute that summarizes what
// happened to relayed keystrokes, so the next incident is read from `session_diagnostics` instead of
// reconstructed from a burst of per-frame records.
//
// No single row ties these together: the hub ledger
// (lib/relay-input-ledger.js) counts stamped/confirmed/replayed/refused, and the box dedupe
// (lib/relay-input-dedupe.js) counts dup/staleSocket/gap/malformed, but both are process-cumulative, so
// neither answers how many keys were replayed in a given minute.
//
//   HUB row  `relay-input-rollup { side:'hub', machine, lineage, stamped, confirmed, replayed,
//            refused:{relay_link_lost,relay_replay_overflow,relay_box_no_dedupe} }` — the DELTA of the
//            link's ledger counters over the minute.
//   BOX row  `relay-input-rollup { side:'box', lineage, dup, staleSocket, gap, malformed }` — the
//            per-(session, minute) outcomes of `admitRelayedInput`.
//
// Nothing is emitted for an idle link: a bucket exists only once a counter moved, and it is written
// ONCE when its minute closes (the roll-over on the next event), with an unref'd backstop timer so a
// burst followed by silence is still written within ~60 s. Memory is bounded (ROLLUP_MAX_BUCKETS,
// oldest dropped). The module is PURE — the clock, the diagnostic sink and the flush tick are the
// caller's — and it never requires the relay or the box server back, so lib/** stays acyclic (the same
// shape as lib/relay-upstream-health.js's throttled `relay-upstream-drop` record).

const ROLLUP_BUCKET_MS = 60000; // per-MINUTE buckets.
const ROLLUP_MAX_BUCKETS = 256; // "bounded memory": cap open buckets, drop the oldest.
const ROLLUP_FLUSH_TICK_MS = 15000; // the backstop tick: a bucket is written within ~60-75 s of its first event.

/** The three refusal reasons, in a fixed order in every hub row. */
const REFUSE_REASONS = Object.freeze(['relay_link_lost', 'relay_replay_overflow', 'relay_box_no_dedupe']);

/** The kinds each side records (a kind from the other side is ignored, never a crash). */
const HUB_KINDS = Object.freeze(new Set(['stamped', 'confirmed', 'replayed', 'refused']));
const BOX_KINDS = Object.freeze(new Set(['dup', 'staleSocket', 'gap', 'malformed']));

/** Open buckets, keyed `side \0 machine \0 lineage \0 session`; module state (mirrors the drop ledger). */
const _buckets = new Map();
let _timer = null;

function _str(value, max) {
  if (value === undefined || value === null) return '';
  return String(value).slice(0, max);
}

function _key(side, machine, lineage, sessionId) {
  return `${side}\u0000${machine}\u0000${lineage}\u0000${sessionId}`;
}

function _armTimer() {
  if (_timer) return;
  /* deadline-exempt: the rollup's backstop flush tick — unref'd, reports a closed minute, and is cleared by _resetForTests(); never a recovery or resume deadline */
  _timer = setInterval(() => {
    try {
      flushRelayInputRollups();
    } catch {
      /* expected: a flush fault must never break the backstop tick */
    }
  }, ROLLUP_FLUSH_TICK_MS);
  // Never hold the process open for a rollup: it is reporting, not work.
  if (_timer && typeof _timer.unref === 'function') _timer.unref();
}

function _clearTimer() {
  if (!_timer) return;
  try {
    clearInterval(_timer);
  } catch {
    /* expected: an interval that already fired and was cleared is a no-op */
  }
  _timer = null;
}

/** The one diagnostic row for a closed bucket — the hub shape or the box shape, keyed by session. */
function _detailsOf(bucket) {
  if (bucket.side === 'hub') {
    const refused = {};
    for (const reason of REFUSE_REASONS) refused[reason] = bucket.refuse[reason] || 0;
    return {
      side: 'hub',
      machine: bucket.machine,
      lineage: bucket.lineage,
      stamped: bucket.counts.stamped || 0,
      confirmed: bucket.counts.confirmed || 0,
      replayed: bucket.counts.replayed || 0,
      refused,
    };
  }
  return {
    side: 'box',
    lineage: bucket.lineage,
    dup: bucket.counts.dup || 0,
    staleSocket: bucket.counts.staleSocket || 0,
    gap: bucket.counts.gap || 0,
    malformed: bucket.counts.malformed || 0,
  };
}

function _emitBucket(bucket) {
  const sink = bucket.deps && typeof bucket.deps.recordDiagnostic === 'function' ? bucket.deps.recordDiagnostic : null;
  if (!sink) return;
  try {
    sink(bucket.sessionId, 'relay-input-rollup', _detailsOf(bucket));
  } catch {
    /* expected: a diagnostics-sink fault must never break relayed frame delivery */
  }
}

/**
 * Record one relay-input event into its (side, link, session) minute bucket.
 *
 * @param {{ now?: () => number, recordDiagnostic?: (sessionId: string, event: string, details: object) => void }} deps
 *        the caller's deps — the same object the sibling modules take (`d` on the hub, the box part's own).
 *        `now()` drives the minute window; `recordDiagnostic` receives the closed row.
 * @param {{ side: 'hub'|'box', machine?: string, lineage?: string, sessionId?: string,
 *           kind: string, n?: number, reason?: string }} entry
 *        `kind` is a counter name for the side (`stamped`/`confirmed`/`replayed`/`refused` on the hub;
 *        `dup`/`staleSocket`/`gap`/`malformed` on the box). A kind unknown to the side is dropped.
 */
function noteRelayInputRollup(deps, entry) {
  if (!entry || (entry.side !== 'hub' && entry.side !== 'box')) return;
  const kinds = entry.side === 'hub' ? HUB_KINDS : BOX_KINDS;
  const kind = _str(entry.kind, 40);
  if (!kind || !kinds.has(kind)) return;
  const d = deps && typeof deps === 'object' ? deps : {};
  const now = typeof d.now === 'function' ? d.now() : Date.now();
  const machine = _str(entry.machine, 200);
  const lineage = _str(entry.lineage, 200);
  const sessionId = _str(entry.sessionId, 200);
  const key = _key(entry.side, machine, lineage, sessionId);
  let bucket = _buckets.get(key);
  // a bucket closes when the minute rolls over on the next event.
  if (bucket && now - bucket.startMs >= ROLLUP_BUCKET_MS) {
    _emitBucket(bucket);
    _buckets.delete(key);
    bucket = null;
  }
  if (!bucket) {
    // Bounded memory: at the cap the OLDEST open bucket is dropped (Map keeps insertion order).
    while (_buckets.size >= ROLLUP_MAX_BUCKETS) { const oldestKey = _buckets.keys().next().value; _emitBucket(_buckets.get(oldestKey)); _buckets.delete(oldestKey); } // the cap evicts by WRITING the oldest bucket early (a partial minute), never by dropping its counts
    bucket = { side: entry.side, machine, lineage, sessionId, startMs: now, counts: Object.create(null), refuse: Object.create(null), deps: d };
    _buckets.set(key, bucket);
  }
  const n = Number.isFinite(Number(entry.n)) && Number(entry.n) > 0 ? Math.floor(Number(entry.n)) : 1;
  bucket.counts[kind] = (bucket.counts[kind] || 0) + n;
  if (kind === 'refused' && REFUSE_REASONS.includes(entry.reason)) bucket.refuse[entry.reason] = (bucket.refuse[entry.reason] || 0) + n;
  _armTimer();
}

/** flush. Write every open bucket whose minute has elapsed and drop it. Called by the unref'd
 * backstop timer and directly by a test (advance the injected clock past ROLLUP_BUCKET_MS first).
 * Returns the number of rows written.
 */
function flushRelayInputRollups() {
  let written = 0;
  for (const [key, bucket] of [..._buckets]) {
    const now = bucket.deps && typeof bucket.deps.now === 'function' ? bucket.deps.now() : Date.now();
    if (now - bucket.startMs < ROLLUP_BUCKET_MS) continue;
    _emitBucket(bucket);
    _buckets.delete(key);
    written += 1;
  }
  if (_buckets.size === 0) _clearTimer();
  return written;
}

/** Test seam: the buckets and the backstop timer are process-lifetime module state. */
function _resetForTests() {
  _buckets.clear();
  _clearTimer();
}

module.exports = {
  ROLLUP_BUCKET_MS,
  ROLLUP_MAX_BUCKETS,
  ROLLUP_FLUSH_TICK_MS,
  REFUSE_REASONS,
  noteRelayInputRollup,
  flushRelayInputRollups,
  _resetForTests,
};
