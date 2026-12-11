'use strict';

// Flow-control / backpressure helpers (server side). Pure logic so it can be
// unit-tested without spinning a PTY or a server. When a client's xterm write
// buffer fills, the client asks the server to pause the PTY; the PTY (and thus
// the child program) then applies real kernel backpressure instead of CTM
// dropping output and repairing via a snapshot. See
// public/js/flow-control-policy.js for the client-side watermark decision.

const DEFAULT_MAX_PAUSE_MS = 5000;

function flowControlEnabled(env = process.env) {
  return env.CTM_FLOW_CONTROL !== '0';
}

// Watchdog cap: a PTY paused longer than this is force-resumed. With working
// watermarks the client resumes in tens of ms; this only fires for a wedged or
// silently-disconnected client. A wedged PTY is worse than the original bug, so
// this guard is mandatory.
function maxPauseMs(env = process.env) {
  const n = Number(env.CTM_FLOW_MAX_PAUSE_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_PAUSE_MS;
}

// A 'resume' (or 'pause') that arrives out of order — gen <= the last gen this
// client applied — must be ignored so a stale resume can't cancel a fresher
// pause. Returns true if `gen` should be accepted.
function flowGenAccept(lastGen, gen) {
  const last = Number(lastGen || 0);
  const next = Number(gen || 0);
  return next > last;
}

// Pause the PTY only when EVERY raw-stream consumer is saturated (present in the
// pauser set), and resume the moment any raw consumer is clear. With CTM's
// single-primary election this is usually a set of one, but the cover semantics
// stop a second fast viewer from being frozen by a slow one. With no raw
// consumer at all, never pause (nothing to protect).
function shouldPausePty(pauserCount, rawConsumerCount) {
  const pausers = Number(pauserCount || 0);
  const consumers = Number(rawConsumerCount || 0);
  if (consumers <= 0) return false;
  return pausers >= consumers;
}

module.exports = {
  DEFAULT_MAX_PAUSE_MS,
  flowControlEnabled,
  maxPauseMs,
  flowGenAccept,
  shouldPausePty,
};
