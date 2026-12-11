(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.CtmTerminalInputPolicy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  function decideTerminalInput(state) {
    const { socketReady, helloAccepted, routeLive, ptyAlive, readOnly } = state || {};
    const routePending = state?.routePending === true;
    // An UNANNOUNCED drop is silent for 1,000 ms while the page is away; a keystroke
    // inside that grace is HELD (bounded, runtime-10.js) and flushed in order once the transport is
    // READY, not refused -- a blip under a second then costs nothing. The policy stays the single
    // decider: it is handed the cause and the grace's end, and a planned restart (whose grace has
    // already ended at its own start instant) falls through to the same refusal as before.
    const transportGrace = state?.transportReason === 'connection-lost'
      && Number(state?.now) < Number(state?.graceUntil);
    if (!socketReady || !helloAccepted) {
      return transportGrace
        ? { allowed: true, reason: null, hold: true }
        : { allowed: false, reason: 'transport-unavailable' };
    }
    // A live session whose bootstrap is
    // still in flight on THIS socket generation is not yet a proven route, but it is not a dead one
    // either -- the keystroke is HELD, bounded, and flushed once the result lands (runtime-10.js).
    // `routeLive` still wins when both hold. Every other branch is exactly as before.
    if (!routeLive && routePending) return { allowed: true, reason: null, hold: true };
    if (!routeLive || !ptyAlive) return { allowed: false, reason: 'pty-unavailable' };
    if (readOnly) return { allowed: false, reason: 'read-only' };
    return { allowed: true, reason: null };
  }

  return { decideTerminalInput };
});
