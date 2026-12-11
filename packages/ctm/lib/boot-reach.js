'use strict';

// the boot-reach TIMELINE and the readiness-triggered CATALOG KICK.
//
// The problem this exists for (eight measured hub boots): the hub's own sessions are back ~6 s
// after the [boot] line, but every other box's sessions appear only 23.5–45.2 s after it, and the
// fetch itself takes 99–240 ms once it starts. The time is spent WAITING TO ASK: the catalog fetch
// only rides two polled loops (the 15 s probe sweep and the 30 s hub-bridge mesh), and both are
// gated on readiness facts — the owner-routed hub-role and population caches, each box's 30 s
// interest round — that become true at some point and are then not acted on until the next tick.
//
// Two moves, in order:
//   MEASURE. `mark()` writes one `[boot-reach] <milestone> +<ms>` line per readiness
//        milestone, once per process and only inside the boot window, so the remaining latency is
//        attributed instead of guessed (the gate chain's Tready is logged nowhere today).
//   ACT. `kick(reason)` runs the sweep's CATALOG LEG ONLY, on the moment readiness lands
//        (the caches loaded, a box was admitted, a role/assignment write). The periodic ticks stay
//        as the safety net — this is "event first, resync as backstop", not "poll faster".
//
// (coalesced, single-flight, idempotent): this module does NOT own a timer, a queue or a retry.
// It calls the refresher it was handed and never awaits it in the caller; the SINGLE-FLIGHT with one
// coalesced follow-up lives in the worker's own `refreshCatalogsNow`
// (lib/hosted-sync-worker.js), and the idempotence comes from the watch policy's
// `stream_current` skip (lib/remote-machine-catalog-watch.js). A kick storm therefore costs at most
// two passes, and never a second dial for a box whose stream is already current.
//
// Never throws, for any input: every method is a best-effort reporter called from a boot path or an
// owner-write callback, and none of them may fail the thing it observes.
//
// DEPENDENCY DIRECTION: this module requires lib/env-flags.js only (a leaf — the shared truthiness
// parser). It is a SINK for the composition roots: the worker, the runtime callbacks and the boot
// ladder all call INTO it, so it requires none of them.

const { strFlag } = require('./env-flags');

// "all within the first 300 s of uptime" — a boot timeline describes a boot, not a process
// lifetime. Past the horizon a milestone is silently dropped (never an error, never a late line).
const DEFAULT_HORIZON_MS = 300_000;

/** A milestone/detail string, clamped — an injected caller must not be able to blow up the log line. */
function _label(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * `CTM_CATALOG_READY_KICK`, DEFAULT ON in source, read through lib/env-flags (the one module
 * allowed to read `CTM_*` — tools/flag-lint.js) with the exact `!== '0'` polarity: only the
 * literal `0` turns the kicks off, and the milestones keep logging either way.
 */
function catalogReadyKickEnabled() {
  return strFlag('CTM_CATALOG_READY_KICK', '1') !== '0';
}

/**
 * The boot timeline + readiness kick.
 *
 * @param {object} [options]
 * @param {() => number} [options.now] ms since process start; defaults to `process.uptime() * 1000`.
 * @param {(line: string) => void} [options.log] the line sink; defaults to `console.log`.
 * @param {number} [options.horizonMs] no milestone is logged after this; defaults to 300_000.
 * @param {(reason: string) => any} [options.refreshCatalogsNow] the late-bindable catalog leg. The
 *        worker's own `refreshCatalogsNow` is single-flight, so `kick` may call it freely.
 * @param {() => boolean} [options.kickEnabled] the kick switch; off ⇒ no kicks, milestones still log.
 */
function createBootReach(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : (() => process.uptime() * 1000);
  const log = typeof opts.log === 'function' ? opts.log : console.log;
  const horizonMs = Number.isFinite(Number(opts.horizonMs)) ? Math.max(0, Number(opts.horizonMs)) : DEFAULT_HORIZON_MS;
  const kickEnabled = typeof opts.kickEnabled === 'function' ? opts.kickEnabled : catalogReadyKickEnabled;

  // One line per DISTINCT milestone string per process, so a repeated readiness fact (a second
  // cache settle, a re-broadcast) never doubles the timeline.
  const _logged = new Set();
  // The previous admitted-id set, so only a genuinely NEW id kicks (a lease renewal and a
  // shrink never do). Updated on every call, so a shrink then a re-grow kicks again.
  let _admitted = new Set();
  // Late binding: server/init/12.js creates this object before server/parts/47-refresh-session.js
  // starts the worker that owns the catalog leg.
  let _refresher = typeof opts.refreshCatalogsNow === 'function' ? opts.refreshCatalogsNow : null;
  // A kick that arrived before any refresher was bound (one reason; a later one replaces it).
  let _pendingKick = null;

  function mark(milestone, detail) {
    try {
      const name = _label(milestone, 120);
      if (!name || _logged.has(name)) return;
      const at = Number(now());
      if (!Number.isFinite(at) || at > horizonMs) return; // Silent past the horizon
      _logged.add(name);
      const extra = detail === undefined || detail === null || detail === '' ? '' : ` ${detail}`;
      log(`[boot-reach] ${name} +${Math.round(at)}ms${extra}`);
    } catch {
      /* expected: a faulty observer (a throwing clock or log sink) never reaches the observed path */
    }
  }

  function kick(reason) {
    try {
      if (!kickEnabled()) return;
      const label = _label(reason, 80) || 'ready';
      const fn = _refresher;
      // Not bound yet (the caches can settle before the sync worker starts): hold ONE reason and run
      // it when `setRefresher` binds, so the boot's readiness kick is never lost to that race.
      if (typeof fn !== 'function') { _pendingKick = label; return; }
      // Fire-and-forget: a kick never awaits in its caller and never throws into it. The
      // refresher resolves its own per-machine failures, so this catch is a wart on a contract the
      // worker owns (`refreshCatalogsNow` never rejects).
      Promise.resolve(fn(label)).then((result) => {
        if (result && result.ran === true) {
          mark(`kick:${label}`, `scope=${result.scope} refreshed=${result.refreshed}`);
        }
      }).catch(() => { /* expected: refreshCatalogsNow never rejects — see lib/hosted-sync-worker.js */ });
    } catch {
      // expected: an unreadable flag or a throwing refresher never fails the caller's own write
    }
  }

  function admissionsChanged(ids) {
    try {
      const next = new Set();
      for (const id of Array.isArray(ids) ? ids : []) {
        if (typeof id === 'string' && id) next.add(id);
      }
      let grew = false;
      for (const id of next) {
        if (_admitted.has(id)) continue;
        grew = true;
        mark(`admission:${id}`);
      }
      _admitted = next;
      if (grew) kick('admission');
    } catch {
      // expected: an admissions callback never fails the runtime that called it
    }
  }

  function setRefresher(fn) {
    _refresher = typeof fn === 'function' ? fn : null;
    if (_refresher && _pendingKick) {
      const held = _pendingKick;
      _pendingKick = null;
      kick(held);
    }
  }

  return { mark, kick, admissionsChanged, setRefresher };
}

module.exports = { createBootReach, DEFAULT_HORIZON_MS, catalogReadyKickEnabled };
