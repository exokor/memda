'use strict';
const S = require('../state');
// A host RESUME is a
// network wake — lib/link-quality-wiring.js restarts its dial-park silence clock, so a long-unreachable
// member row is probed at the base cadence again for the first 10 min.
const lqWiring = require('../../link-quality-wiring');
const RESUME_SWEEP_DELAY_MS = 3000;



/**
 * Run ONE sweep tick RESUME_SWEEP_DELAY_MS after a HOST RESUME. The delay is
 * the point — see RESUME_SWEEP_DELAY_MS — and a tick fired while one is running is a no-op (both
 * loops' own `running || stopped` guard), so a wake can never overlap a sweep. A SECOND resume during
 * the wait restarts the wait: one pending timer per loop, never a stream of them.
 *
 * Returns the loop's stop hook, which drops the subscription AND clears a pending timer, so a stopped
 * loop is never woken by a resume. `onResume` is the injection seam (`options.onResume`); production
 * omits it and gets the process-wide detector.
 */
function _subscribeResumeSweep(tick, onResume) {
  const subscribe = typeof onResume === 'function' ? onResume : S.hostSuspendWatch.onResume;
  let pending = null;
  const unsubscribe = subscribe(() => {
    if (pending) clearTimeout(pending);
    // Wake the dial park BEFORE the sweep tick (the tick itself is delayed, so this is the
    // process-wide wake stamp the next cadence check reads).
    try {
      lqWiring.noteNetworkWake();
    } catch {
      /* expected: a wake fault never blocks the resume sweep */
    }
    pending = setTimeout(() => { pending = null; tick(); }, RESUME_SWEEP_DELAY_MS);
    if (pending && typeof pending.unref === 'function') pending.unref();
  });
  return () => {
    if (typeof unsubscribe === 'function') unsubscribe();
    if (pending) { clearTimeout(pending); pending = null; }
  };
}
exports._subscribeResumeSweep = _subscribeResumeSweep;
