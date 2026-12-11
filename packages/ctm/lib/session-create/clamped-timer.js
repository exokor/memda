'use strict';

// Node fires a setTimeout whose delay exceeds
// 2^31-1 after ~1 ms (TimeoutOverflowWarning coerces it to 1), so a retention target past the
// clamped maximum would act immediately instead of at its deadline. armAt is the ONE
// self-re-arming wrapper every long-delay timer in session-create goes through: each
// underlying setTimeout is clamped to MAX_TIMER_MS and unref'd, and when a clamped hop
// fires it arms the REMAINING wait until the target is reached -- so fire() runs exactly
// once, at/after targetMs, however far ahead that is.
//
// Hop accounting is arithmetic, never a wall-clock re-check: an injected/static `now`
// (every fake-timer test in tests/worker-retention.test.js drives now() this way and
// cannot observe mock-timer advancement) would make a re-check loop forever, and a real
// Date.now() can drift late -- the delay each timer was armed WITH is the exact,
// clock-independent measure of how much of the wait has elapsed. (The previous inline
// re-arm in retireWorkerLater re-checked once and then hid unconditionally, so the second clamped
// hop's uncapped remainder overflowed.

// 2^31-1: Node coerces a larger setTimeout delay to 1 ms (TimeoutOverflowWarning).
const MAX_TIMER_MS = 2147483647;

// Calls fire() once at/after targetMs; each underlying timer is unref'd and clamped.
// onArm(timer) is called for every (re)arm so the caller keeps ONE map entry current.
function armAt(targetMs, { now = Date.now, fire, onArm } = {}) {
  if (typeof fire !== 'function') return null;
  const baseMs = typeof now === 'function' ? now() : Number(now);
  if (!Number.isFinite(targetMs) || !Number.isFinite(baseMs)) return null;
  let remaining = targetMs - baseMs;
  const arm = () => {
    // Clamp this hop, then bank exactly the delay the timer was asked for -- when it
    // fires, that much of the wait has elapsed by construction (Node timers fire at
    // or after their delay), so the next hop is the true remainder, never a re-check.
    // A past target still arms one 0 ms timer: fire() is always async and onArm always runs.
    const delay = Math.min(Math.max(0, remaining), MAX_TIMER_MS);
    remaining -= delay;
    const timer = setTimeout(() => (remaining > 0 ? arm() : fire()), delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    if (typeof onArm === 'function') onArm(timer);
  };
  arm();
  return null;
}

module.exports = { MAX_TIMER_MS, armAt };
