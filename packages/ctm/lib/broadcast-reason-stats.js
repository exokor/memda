'use strict';

// Per-reason counters for the session-list broadcast. MEASUREMENT ONLY — this module
// holds counters and nothing else. It never decides whether to broadcast, never touches the
// serializer, and adds no cap/timeout/retry/early-exit.
//
// Why: after a hub boot the whole session list was serialized repeatedly in minutes
// and no caller recorded why (`broadcastSessionList` took no reason). "Which callers drive the
// rate" cannot be answered by code reading
// because ~74 call sites reach the function through `deps.broadcastSessionList(...)` too.
//
// Contract (asserted by tests/broadcast-reason-stats.test.js, per reason):
//   calls       === suppressed + coalesced + flushes
//   flushes     === serialized + elided
// where
//   calls       every invocation of `broadcastSessionList(immediate, { reason })`.
//   suppressed  the invocation produced no output: restore in progress, or a deferred-restore
//               depth > 0 (an intermediate broadcast folded into the post-restore flush), or an
//               internal flush that found restore in progress / no connected client.
//   coalesced   the invocation rode an already-armed flush instead of producing its own — a
//               debounced call while the 200 ms timer was armed (or whose timer an immediate
//               flush pre-empted), or a request folded into the in-flight sliced build.
//   flushes     a flush reached the send tail (`_doBroadcastSessionList` → `_finishBroadcast`),
//               attributed to the reason that armed it (or `rerun` for the sliced build's
//               self-re-run).
//   serialized  that flush actually handed the payload to the serializer.
//   elided      that flush was dropped by the serializer's no-change elision.
//
// Adds, per reason, two lazily-created maps over the serialized (non-elided) flushes:
//   notElided     { [cause]: n }        why the serializer did not elide the frame.
//   dispositions  { [disposition]: n }  what the frame's receipt became (delivered/superseded/...).
// Both partition `serialized`, so `sum(notElided) === serialized === sum(dispositions)`. A missing
// cause/disposition folds to `'unknown'`.
//
// Unknown/missing reason strings count under `unspecified`; the reason-key set is bounded
// (MAX_REASON_KEYS) and anything past the bound folds into `_other`, so the map is fixed-size
// and the per-event cost stays O(1).
//
// Gated by CTM_PERF_ATTRIBUTION (read through lib/env-flags.js, like every other counter):
// '0' (also 'false'/'no'/'off') records nothing and exposes `{ byReason: {} }`.

const { boolFlag } = require('./env-flags');

const MAX_REASON_KEYS = 128;
const OTHER_REASON = '_other';
const UNSPECIFIED_REASON = 'unspecified';
// A non-elided flush always records a cause and a disposition; one the caller omitted folds
// here, so `notElided`/`dispositions` always sum to `serialized`.
const UNKNOWN_KEY = 'unknown';
// `rerun` is the reason the sliced build's own self-re-run is counted under (server.js
// `_doBroadcastSessionList`'s `.finally`); it is a call AND a flush so the invariant holds.
const RERUN_REASON = 'rerun';


function _newCounts() {
  return { calls: 0, suppressed: 0, coalesced: 0, flushes: 0, serialized: 0, elided: 0 };
}

function normalizeReason(reason) {
  return typeof reason === 'string' && reason.length > 0 ? reason : UNSPECIFIED_REASON;
}

function createBroadcastReasonStats(options = {}) {
  const enabled = typeof options.enabled === 'function'
    ? options.enabled
    : () => boolFlag('CTM_PERF_ATTRIBUTION', true);
  const maxKeys = Number.isInteger(options.maxKeys) && options.maxKeys > 1
    ? options.maxKeys
    : MAX_REASON_KEYS;
  // One slot is reserved for `_other` so the total key count can never exceed maxKeys.
  const namedKeyCap = maxKeys - 1;
  const byReason = new Map();

  function slot(reason) {
    const key = normalizeReason(reason);
    const existing = byReason.get(key);
    if (existing) return existing;
    if (byReason.size >= namedKeyCap) {
      const other = byReason.get(OTHER_REASON);
      if (other) return other;
      const folded = _newCounts();
      byReason.set(OTHER_REASON, folded);
      return folded;
    }
    const fresh = _newCounts();
    byReason.set(key, fresh);
    return fresh;
  }

  function isOn() {
    return enabled() !== false;
  }

  function noteCall(reason) {
    if (!isOn()) return;
    slot(reason).calls += 1;
  }

  function noteSuppressed(reason) {
    if (!isOn()) return;
    slot(reason).suppressed += 1;
  }

  function noteCoalesced(reason) {
    if (!isOn()) return;
    slot(reason).coalesced += 1;
  }

  // A flush is one trip through the send tail. `elided` says which way its no-change decision
  // went; every flush is exactly one of serialized/elided, which is what makes
  // `flushes === serialized + elided` true by construction.
  //
  // For a NON-elided flush, `detail = { cause, disposition }` records WHY (the serializer's
  // `elision` cause) and what became of it (the receipt's disposition). `detail` is optional — a
  // caller that omits it (or omits a field) records `'unknown'`, so `notElided`/`dispositions`
  // always partition `serialized`. Both maps are created lazily on the first non-elided flush.
  function noteFlush(reason, elided, detail) {
    if (!isOn()) return;
    const entry = slot(reason);
    entry.flushes += 1;
    if (elided) { entry.elided += 1; return; }
    entry.serialized += 1;
    const cause = detail && typeof detail.cause === 'string' && detail.cause ? detail.cause : UNKNOWN_KEY;
    const disposition = detail && typeof detail.disposition === 'string' && detail.disposition
      ? detail.disposition : UNKNOWN_KEY;
    if (!entry.notElided) entry.notElided = {};
    if (!entry.dispositions) entry.dispositions = {};
    entry.notElided[cause] = (entry.notElided[cause] || 0) + 1;
    entry.dispositions[disposition] = (entry.dispositions[disposition] || 0) + 1;
  }

  function snapshot() {
    if (!isOn()) return { byReason: {} };
    const byReasonOut = {};
    for (const [key, counts] of byReason) {
      const out = {
        calls: counts.calls,
        suppressed: counts.suppressed,
        coalesced: counts.coalesced,
        flushes: counts.flushes,
        serialized: counts.serialized,
        elided: counts.elided,
      };
      // Emitted only once a reason has recorded at least one non-elided flush.
      if (counts.notElided) out.notElided = { ...counts.notElided };
      if (counts.dispositions) out.dispositions = { ...counts.dispositions };
      byReasonOut[key] = out;
    }
    return { byReason: byReasonOut };
  }

  function reset() {
    byReason.clear();
  }

  return { noteCall, noteSuppressed, noteCoalesced, noteFlush, snapshot, reset, normalizeReason, isOn };
}

// Process-wide instance used by server.js. Tests construct their own via the factory so they
// never depend on import order.
const _default = createBroadcastReasonStats();

module.exports = {
  createBroadcastReasonStats,
  normalizeReason,
  getBroadcastReasonStats: () => _default.snapshot(),
  resetBroadcastReasonStats: () => _default.reset(),
  noteCall: (reason) => _default.noteCall(reason),
  noteSuppressed: (reason) => _default.noteSuppressed(reason),
  noteCoalesced: (reason) => _default.noteCoalesced(reason),
  noteFlush: (reason, elided, detail) => _default.noteFlush(reason, elided, detail),
  MAX_REASON_KEYS,
  OTHER_REASON,
  UNSPECIFIED_REASON,
  UNKNOWN_KEY,
  RERUN_REASON,
};
