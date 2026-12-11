'use strict';

// Stall-aware deadline for the session-host control-socket dial
// (lib/session-host-manager.js `_dialControlSocketWithRetry`).
//
// THE DEFECT THIS FIXES: a flake of the client build-info e2e test, in which a healthy pooled host
// was SIGTERM'd while the server was starving its own event loop during boot:
//
//     [session-host-pool] control socket hello failed: control socket dial timed out after 5000ms
//     [session-host]  session host pool control socket hello failed
//     [session-host-pool] process exited unexpectedly (code= signal=SIGTERM)
//
// ...logged alongside `[main-stall] main heartbeat delayed …ms cpu=…`, `armed CPU profiler after a
// …ms high-CPU freeze`, sqlite write-lock fail-fast, and `Launch planning timed out after …ms`.
//
// The dial deadline was plain wall clock -- `Date.now() + timeoutMs`, fixed at entry. The 200ms
// retry timers that drive the handshake could not run while the main loop was starved, so the
// budget drained without the child ever being given a chance to answer. The manager then read
// "deadline passed" as "this host is dead", SIGTERM'd a PERFECTLY HEALTHY pooled host, and every
// session it hosted died with it -- roughly five seconds after the user created one.
//
// This is the campaign's recurring shape: a wait whose clock measures the OBSERVER's stall and
// then blames the OBSERVED party. A deadline may only spend time in which we were actually able
// to look.
//
// THE INVARIANT: time in which our own event loop was starved is not evidence about the child, so
// it is credited back to the deadline -- but the total credit is CAPPED, so a permanently stalled
// server still gives up and reports failure instead of hanging forever. Every wait gets a clock,
// and every clock gets a consumer.

// Ordinary timer jitter. setTimeout is never exact; only lateness beyond this is read as a stall.
const DIAL_STALL_GRACE_MS = 250;

// Total credit ceiling, as a multiple of the caller's own timeout. At 2x, a 5s dial can stretch to
// at most 15s of wall clock (5s of budget + 10s of credited stall) before it reports failure --
// bounded, and still far below any human-visible "did my session start?" threshold.
const DIAL_MAX_STALL_EXTENSION_RATIO = 2;

function _finite(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// resolveDialRetryDeadline({deadline, scheduledAt, firedAt, retryDelayMs, extendedMs,
//                           maxExtensionMs, graceMs}) -> {deadline, extendedMs, credited}
//
// Pure. Call it when a retry timer actually fires: `scheduledAt` is when the timer was armed,
// `firedAt` is now, and `retryDelayMs` is the delay it was armed with. Anything later than
// scheduled+delay+grace is main-loop starvation on OUR side.
//
// Returns the (possibly extended) deadline, the new running total of credited stall, and how much
// this call credited. Never shortens the deadline and never returns a non-finite one: a backwards
// clock jump or malformed input degrades to "credit nothing", which is exactly today's behaviour.
function resolveDialRetryDeadline(options) {
  const opts = options || {};
  const deadline = _finite(opts.deadline, 0);
  const extendedMs = Math.max(0, _finite(opts.extendedMs, 0));
  const graceMs = Math.max(0, _finite(opts.graceMs, DIAL_STALL_GRACE_MS));
  const maxExtensionMs = Math.max(0, _finite(opts.maxExtensionMs, 0));
  const scheduledAt = _finite(opts.scheduledAt, NaN);
  const firedAt = _finite(opts.firedAt, NaN);
  const retryDelayMs = Math.max(0, _finite(opts.retryDelayMs, 0));

  if (!Number.isFinite(deadline) || !Number.isFinite(scheduledAt) || !Number.isFinite(firedAt)) {
    return { deadline: Number.isFinite(deadline) ? deadline : 0, extendedMs, credited: 0 };
  }

  const lateBy = (firedAt - scheduledAt) - retryDelayMs;
  if (!(lateBy > graceMs)) return { deadline, extendedMs, credited: 0 };

  const allowance = Math.max(0, maxExtensionMs - extendedMs);
  const credited = Math.min(lateBy, allowance);
  if (credited <= 0) return { deadline, extendedMs, credited: 0 };

  return { deadline: deadline + credited, extendedMs: extendedMs + credited, credited };
}

module.exports = {
  resolveDialRetryDeadline,
  DIAL_STALL_GRACE_MS,
  DIAL_MAX_STALL_EXTENSION_RATIO,
};
