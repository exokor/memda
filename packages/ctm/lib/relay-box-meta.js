'use strict';

// The BOX's
// load rides the state-sync frame meta.
//
// The hub needs "was the box starved at this minute?" as a COLUMN, not an inference, and
// it has to arrive on an existing wire — no new socket message. The frame meta is that wire:
// the box attaches `boxMeta` to the state-sync frame it rebuilds for its viewers in
// server/init/09.js, AT MOST ONCE PER SECOND PER SESSION (the cap lives here, keyed by session id).
// Frames between carry no field at all, which is what bounds the byte cost: one meta per second
// per viewing socket, never one per frame.
//
// The hub reads it in lib/relay-typing-rollup.js (`noteRelayedFrameMeta`) and joins it into the
// relayed `typing-latency-rollup` row as `boxLoad1` / `boxCpuSome10` / `boxMainLoopBlockedMs`.
//
// Inputs are the same ones the local rollup's extras read (server/init/01.js's `getRollupExtras`,
// built by lib/state-sync/worker-loop-lag-state.js):
//   - load1             : the host run-queue 1-minute average (`os.loadavg()[0]`). This is the exact
//                         quantity `loadPerCore` is derived from (lib/perf-tracker.js rounds
//                         `load1 / cores` to 2 dp), so it agrees with the extras' loadPerCore
//                         without inheriting that rounding.
//   - mainLoopBlockedMs : ms the main loop was blocked inside the last minute, from the watchdog
//                         thread's MEASURED stall spans. When that
//                         source is unavailable (worker absent, non-Linux, test) it falls back to
//                         the `_eventLoopIncidents.summarize({ startedAt, endedAt })` store the
//                         local rollup's per-minute window uses (server/init/01.js).
//   - cpuSome10         : "some" CPU pressure. Its only producer in this repo is a Linux PSI read
//                         (workers/watchdog-worker.js's /proc/pressure/cpu), so off Linux it is
//                         `null` — "not measured here" — never a stand-in number.
//
// PURE and bounded: no timers, the clock and the readers are the caller's, and the per-session cap
// map is LRU-capped. An absent reader omits its field, NEVER the frame — `spread()` returns an empty
// object the caller can spread unconditionally.

const os = require('node:os');

/** the frame meta is emitted at most once per second per session. */
const MIN_INTERVAL_MS = 1000;
/** The incident window `mainLoopBlockedMs` sums over — the same 60 s the local rollup reports. */
const MAIN_LOOP_WINDOW_MS = 60000;
/** Bounded memory: sessions seen by the 1 Hz cap; the oldest entry is evicted past this. */
const MAX_SESSIONS = 512;

/** sessionId -> epoch ms of the last attached meta (module state, like lib/relay-input-rollup.js). */
const _lastAt = new Map();

function _numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function _loads(d) {
  try {
    return typeof d.loadavg === 'function' ? d.loadavg() : os.loadavg();
  } catch {
    return null; // expected: a platform without loadavg omits the field, never the frame
  }
}

function _readLoad1(d) {
  const loads = _loads(d);
  const direct = _numOrNull(Array.isArray(loads) ? loads[0] : null);
  if (direct != null) return direct;
  // Fallback: reconstruct from the pressure verdict's `loadPerCore` when the platform's own loadavg
  // has nothing to say. That input is rounded to 2 dp per core, so this is an approximation — used
  // only when the direct read failed.
  try {
    const status = d.loadPressure && typeof d.loadPressure.getStatus === 'function' ? d.loadPressure.getStatus() : null;
    const loadPerCore = _numOrNull(status && status.inputs && status.inputs.loadPerCore);
    if (loadPerCore == null) return null;
    const cores = Math.max(1, Number(os.cpus().length) || 1);
    return Math.round(loadPerCore * cores * 100) / 100;
  } catch {
    return null; // expected: a pressure-read fault omits the field, never the frame
  }
}

function _readMainLoopBlockedMs(d, at) {
  // The honest source is the watchdog
  // thread's MEASURED stall spans — `d.stallSpans.blockedMsWithin(start, end)` sums only the
  // overlap of each measured span with the window. The old source below (`summarize`) is a per-tick
  // LATENESS sum: a loop whose 50 ms timer ran 300 ms late booked 50,000 ms out of 60,000, so it
  // saturates under steady load and cannot tell "busy" from "behind".
  const spans = d.stallSpans;
  if (spans && typeof spans.blockedMsWithin === 'function') {
    try {
      const measured = _numOrNull(spans.blockedMsWithin(at - MAIN_LOOP_WINDOW_MS, at));
      if (measured != null) return measured;
    } catch {
      /* expected: a broken span reader falls back to the incident store, never the frame */
    }
  }
  // Fallback (worker absent, non-Linux, or a fault above): the incident store, exactly as before,
  // so nothing regresses where the watchdog is off.
  try {
    const store = d.eventLoopIncidents;
    if (!store || typeof store.summarize !== 'function') return null;
    const summary = store.summarize({ startedAt: at - MAIN_LOOP_WINDOW_MS, endedAt: at });
    return _numOrNull(summary && summary.blockedMs);
  } catch {
    return null; // expected: an incident-store fault omits the field, never the frame
  }
}

/**
 * The meta object, or null when nothing could be measured. Readings are the caller's
 * (`deps.loadPressure`, `deps.eventLoopIncidents`, `deps.cpuSome10`, `deps.loadavg`, `deps.now`);
 * every one is optional and an absent/broken reader drops only its own field.
 */
function boxMetaFor(deps, now) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const at = Number.isFinite(Number(now)) ? Number(now) : (typeof d.now === 'function' ? Number(d.now()) : Date.now());
  const load1 = _readLoad1(d);
  const mainLoopBlockedMs = _readMainLoopBlockedMs(d, at);
  const cpuSome10 = typeof d.cpuSome10 === 'function' ? _numOrNull(d.cpuSome10()) : null;
  if (load1 == null && mainLoopBlockedMs == null && cpuSome10 == null) return null; // absent provider ⇒ no field
  return {
    load1: load1 == null ? 0 : load1,
    cpuSome10,
    mainLoopBlockedMs: mainLoopBlockedMs == null ? 0 : mainLoopBlockedMs,
  };
}

/**
 * the frame-literal spread for one session — `{ boxMeta }` when this call is the first in
 * the last second, `{}` otherwise (and `{}` whenever nothing could be measured, so the frame is
 * byte-for-byte today's wire). The caller spreads the result unconditionally:
 *
 *   ..relayBoxMeta.spread(msg.sessionId, { loadPressure: S._loadPressure, eventLoopIncidents: S._eventLoopIncidents }),
 *
 * A caller may also pass `stallSpans`; when it
 * is present, `mainLoopBlockedMs` is read from the watchdog thread's measured spans instead of the
 * incident store (see `_readMainLoopBlockedMs`).
 */
function spread(sessionId, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const key = String(sessionId == null ? '' : sessionId).slice(0, 160);
  if (!key) return {};
  const now = typeof d.now === 'function' ? Number(d.now()) : Date.now();
  if (now - Number(_lastAt.get(key) || 0) < MIN_INTERVAL_MS) return {};
  const meta = boxMetaFor(d, now);
  if (!meta) return {};
  if (_lastAt.size >= MAX_SESSIONS && !_lastAt.has(key)) _lastAt.delete(_lastAt.keys().next().value);
  _lastAt.set(key, now);
  return { boxMeta: meta };
}

/** Test seam: the 1 Hz cap map is process-lifetime state. */
function _resetForTests() {
  _lastAt.clear();
}

module.exports = {
  MIN_INTERVAL_MS,
  MAIN_LOOP_WINDOW_MS,
  MAX_SESSIONS,
  boxMetaFor,
  spread,
  _resetForTests,
};
