'use strict';

// This module is the
// hub's half of the live push: a box's Review-registry change, coalesced per machine and fanned
// out to every hub client.
//
// The BOX sends one slim, session-less frame per registry change (`{type:'review-projects-updated',
// generatedAt, count}` -- never the paths; lib/peer-link-frame-policy.js carries the peer-diet half
// of that contract). A box's registry can churn several times in a second (a watcher discovering
// transcripts, a worktree sweep), and every hub client that refetches is a REST round-trip, so the
// hub COALESCES per machine: one trailing debounce per machine, then exactly two frames --
//   * desktops get `{type:'review-projects-updated', machine, generatedAt}` (the desktop handler,
//     public/js/reviews.js `CR.handleReviewProjectsUpdated`, refreshes only the machine it shows);
//   * phones get `{type:'data-changed', resource:'review-projects', id: machine}` -- the type the
//     phone ALREADY handles (public/m/app.js), so the mobile diet stays untouched
//
//
// a (re)connect is an invalidation, and it is the caller's job to say so -- the hub's link
// calls `note(machine, {reconnect: true, ...})` once per hello (lib/remote-machine-link.js
// `_onHello`), so a change missed while the link was down is never permanent.
//
// Injectable timers, one per note: this module never reads the global `setTimeout`/`clearTimeout`,
// so a unit test drives the debounce with fake timers and a booted hub owns exactly one timer per
// machine with a pending change.

/** A machine id longer than this is not an instance id -- ignore the note rather than broadcast it. */
const MAX_MACHINE_ID = 160;

/**
 * The burst MAX-WAIT, as a multiple of the debounce. A trailing debounce alone
 * POSTPONES the fan-out for as long as the churn keeps up (a watcher discovering transcripts beside a
 * worktree sweep can out-pace 1 s indefinitely), so every hub client would refetch late or never. The
 * max-wait bounds one burst's total lateness: the first note of a burst starts the window, and every
 * later re-arm is capped at `firstAt + maxWait`.
 */
const DEFAULT_MAX_WAIT_FACTOR = 5;

/**
 * `{ note(machine, frame), stop() }`.
 *
 * @param {object} deps
 * @param {(frame: object) => void} deps.broadcastDesktop  one `review-projects-updated` frame per burst
 * @param {(frame: object) => void} deps.broadcastMobile   one `data-changed` frame per burst
 * @param {Function} deps.setTimeout                        required; `(fn, ms) => handle`
 * @param {Function} deps.clearTimeout                      required; `(handle) => void`
 * @param {number} [deps.debounceMs=1000]                   the trailing debounce, per machine
 * @param {number} [deps.maxWaitMs=debounceMs*5]            the burst max-wait, per machine
 * @param {() => number} [deps.now=Date.now]                the clock, injectable like the timers
 *
 * `note()` is a no-op when either timer is missing (a half-wired push has nothing to schedule with).
 */
function createReviewRegistryPush({
  broadcastDesktop,
  broadcastMobile,
  setTimeout: schedule = null,
  clearTimeout: cancel = null,
  debounceMs = 1000,
  maxWaitMs = null,
  now = Date.now,
} = {}) {
  // machine -> { handle, generatedAt, firstAt }. One entry per machine with a change not yet fanned
  // out; `firstAt` is the burst's first-note stamp, the anchor the max-wait is measured from.
  const pending = new Map();
  const delay = Number.isFinite(Number(debounceMs)) && Number(debounceMs) >= 0 ? Number(debounceMs) : 1000;
  // `null`/`undefined` means "unset" — note `Number(null) === 0`, so the absent case must be tested
  // BEFORE the numeric coercion, or every caller that omits maxWaitMs would get a 0 ms max-wait.
  const maxWait = maxWaitMs === null || maxWaitMs === undefined
    ? delay * DEFAULT_MAX_WAIT_FACTOR
    : (Number.isFinite(Number(maxWaitMs)) && Number(maxWaitMs) >= 0 ? Number(maxWaitMs) : delay * DEFAULT_MAX_WAIT_FACTOR);
  const clock = typeof now === 'function' ? now : Date.now;

  function fire(machine) {
    const entry = pending.get(machine);
    pending.delete(machine);
    if (!entry) return;
    const generatedAt = entry.generatedAt;
    try { if (typeof broadcastDesktop === 'function') broadcastDesktop({ type: 'review-projects-updated', machine, generatedAt }); } catch { /* expected: a desktop fan-out fault must not stop the phone one or poison the next burst */ }
    try { if (typeof broadcastMobile === 'function') broadcastMobile({ type: 'data-changed', resource: 'review-projects', id: machine }); } catch { /* expected: ditto -- the phone lane is independent of the desktop lane */ }
  }

  function note(machine, frame) {
    // a machine id is a non-empty string within the instance-id budget. Anything else (a hub
    // frame with no machine, a number, an oversized id) is not a machine and is ignored.
    if (typeof machine !== 'string' || machine.length === 0 || machine.length > MAX_MACHINE_ID) return;
    if (typeof schedule !== 'function' || typeof cancel !== 'function') return;
    const at = Number(clock());
    const stamp = Number(frame && frame.generatedAt);
    const seen = Number.isFinite(stamp) ? stamp : at;
    const entry = pending.get(machine);
    if (entry) cancel(entry.handle); // trailing debounce: each note pushes THIS machine's deadline out
    const generatedAt = entry ? Math.max(entry.generatedAt, seen) : seen; // the MAX seen in the burst
    // The trailing debounce, CAPPED at the burst's max-wait — `firstAt + maxWait` is the latest
    // this burst may be fanned out, and `Math.max(0, …)` means an overdue burst fires immediately
    // (the next `schedule` callback) rather than at a negative delay.
    const firstAt = entry ? entry.firstAt : at;
    const waitMs = Math.max(0, Math.min(delay, firstAt + maxWait - at));
    pending.set(machine, { handle: schedule(() => fire(machine), waitMs), generatedAt, firstAt });
  }

  /** Drop every pending burst (teardown). A stopped push never fires again. */
  function stop() {
    for (const entry of pending.values()) {
      if (typeof cancel === 'function') cancel(entry.handle);
    }
    pending.clear();
  }

  return { note, stop };
}

module.exports = { createReviewRegistryPush, MAX_MACHINE_ID, DEFAULT_MAX_WAIT_FACTOR };
