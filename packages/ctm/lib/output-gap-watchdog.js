'use strict';

// Logic reimplemented as an arm on lib/kernel/deadline-registry instead of a
// hand-rolled "if (gapMs < thresholdMs) reschedule" loop. The module still owns exactly one raw
// OS timer at a time (same as pre-migration — schedule() is called with the EXACT remaining
// delay, not a coarse poll tick, so callers relying on that precision — e.g.
// tests/terminal-output-flush.test.js's `assert.equal(scheduled.delay, 1000)` — see unchanged
// behavior), but the "is this deadline still due, and what fires when it is" bookkeeping is now
// the registry's, not a private `timer`/`reported` pair hand-managed here. On fire, the OS timer
// callback asks the registry to evaluate its one armed key via tick() — reentrancy and
// disarm/rearm safety come from the registry, not from this module re-deriving them.
const { createDeadlineRegistry, invariant } = require('./kernel');

const ARM_KEY = 'output-gap';

function createOutputGapWatchdog(options = {}) {
  const now = options.now || Date.now;
  const schedule = options.schedule || setTimeout;
  const clear = options.clear || clearTimeout;
  const report = options.report || (() => {});
  const thresholdMs = Math.max(1, Number(options.thresholdMs) || 1000);
  const registry = createDeadlineRegistry({ clock: now });
  let pendingSince = 0;
  let pendingBytes = 0;
  let reported = false;
  let timerHandle = null;

  function clearTimer() {
    if (timerHandle) clear(timerHandle);
    timerHandle = null;
    registry.disarm(ARM_KEY);
  }

  function fire() {
    if (!pendingSince || reported) return;
    const gapMs = Math.max(0, now() - pendingSince);
    if (gapMs < thresholdMs) {
      arm();
      return;
    }
    reported = true;
    report({ gapMs, bytes: pendingBytes, pendingSince });
  }

  function arm() {
    // Same one-outstanding-timer guard the pre-migration `if (timer) return` enforced.
    if (timerHandle || !pendingSince || reported) return;
    const delay = Math.max(0, thresholdMs - (now() - pendingSince));
    registry.arm({ key: ARM_KEY, afterMs: delay, rearm: true, onFire: fire });
    // This invariant expresses the same "at most one outstanding timer per instance"
    // guarantee the removed `if (timer) return` check used to enforce structurally — now
    // asserted explicitly against the registry's armed-key count instead of implied by a
    // truthiness check on a single local variable.
    invariant(registry.size <= 1, 'output-gap-watchdog: at most one armed deadline per instance', { size: registry.size });
    timerHandle = schedule(() => {
      timerHandle = null;
      registry.tick(now());
    }, delay);
    if (timerHandle && typeof timerHandle.unref === 'function') timerHandle.unref();
  }

  return {
    notePtyOutput(at = now(), bytes = 0) {
      if (!pendingSince) pendingSince = Number(at) || now();
      pendingBytes += Math.max(0, Number(bytes) || 0);
      arm();
    },
    noteFrameDelivered() {
      clearTimer();
      pendingSince = 0;
      pendingBytes = 0;
      reported = false;
    },
    dispose() {
      clearTimer();
      pendingSince = 0;
      pendingBytes = 0;
      reported = false;
    },
  };
}

module.exports = { createOutputGapWatchdog };
