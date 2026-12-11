'use strict';

const { performance } = require('perf_hooks');

// Time-sliced payload build. Maps `buildOne` over `items`, running synchronously in slices bounded by
// `sliceMs` of wall-clock and yielding the event loop (via setImmediate) between slices, so a large
// session set never blocks the main loop for more than ~sliceMs at a time. This replaces the single
// `arr.map(buildOne)` in _doBroadcastSessionList that blocked the loop for the FULL build (median
// ~350ms / p90 ~970ms / max 3s with ~40 sessions when many miss the lightweight-payload memo, e.g.
// under a multi-session output storm) — the recurring `broadcast:buildPayloads` [perf-lag] drip.
//
// The synchronous run of each slice is passed through `runSlice(fn)` so the caller can wrap it in a
// perf probe (runSyncProbed) and keep [perf-lag]/topOps attribution to e.g. 'broadcast:buildPayloads'
// — now as several bounded blocks instead of one big one. At least one item is always built per slice
// so a single slow item cannot stall progress (it just produces one over-budget block, same as today).
//
// `now` / `yieldTick` / `runSlice` are injected so the builder is pure and unit-testable without real
// timers or the perf tracker.
async function buildSlicedPayloads(items, buildOne, opts = {}) {
  const sliceMs = opts.sliceMs != null ? opts.sliceMs : 24;
  const now = opts.now || (() => performance.now());
  const yieldTick = opts.yieldTick || (() => new Promise(resolve => setImmediate(resolve)));
  const runSlice = opts.runSlice || (fn => fn());

  const n = items.length;
  const out = new Array(n);
  let i = 0;
  while (i < n) {
    const sliceStart = now();
    i = runSlice(() => {
      let j = i;
      // Always build at least one item, then keep going until the slice budget is spent.
      do {
        out[j] = buildOne(items[j], j);
        j++;
      } while (j < n && (now() - sliceStart) < sliceMs);
      return j;
    });
    if (i < n) await yieldTick();
  }
  return out;
}

// WP-9an: a sliced build yields the event loop, so a `create` can register a session after the
// snapshot was taken. Publishing that snapshot makes the client's onSessionsList remove every
// unlisted id, disposing the just-created (active) session. Returns ids in `live` absent from
// `snapshot` (live order); removals (ids only in snapshot) are deliberately ignored.
function sessionIdsMissingFromSnapshot(snapshot, live) {
  const have = new Set();
  for (const s of snapshot || []) if (s) have.add(s.id);
  const missing = [];
  for (const s of live || []) if (s && !have.has(s.id)) missing.push(s.id);
  return missing;
}

module.exports = { buildSlicedPayloads, sessionIdsMissingFromSnapshot };
