'use strict';

// Output-liveness-gated first-frame resume watchdog decision.
//
// A resuming agent (Claude Code / Codex) replays its transcript / rollout to the terminal as
// fast, append/column-positioned output BEFORE it paints the cursor-addressed interactive frame
// that the resume detector keys on (isRenderedFrameChunk). For a large session that replay can
// stream continuously for a minute or more, past the old 120s wall-clock deadline.
//
// The ORIGINAL watchdog armed a FIXED deadline the moment the first byte arrived and killed the
// PTY if no recognized frame landed within it. That measures the wrong thing: it can't tell a
// slow-but-healthy replay (bytes flowing the whole time) from a genuine stall (hung CLI, auth
// wall) — and so it killed working resumes mid-replay, showing the honest-but-misdirected
// "producing output but never painted its screen" card. It tripped on resumes that had a fast first
// byte and then kept flowing output to the deadline.
//
// This decision measures OUTPUT SILENCE instead: fail only when no frame has arrived AND the PTY
// has been quiet for `quietMs` (nothing is being produced — a real stall). While bytes keep
// flowing the deadline slides forward, so a multi-minute replay is never killed. The absolute
// safety cap (_resumeLoadingTimer / _resumeLoadingMaxMs, default 10min) stays as the ultimate
// ceiling for a pathological resume that streams forever without ever painting a frame.
const RESUME_FIRSTFRAME_QUIET_MS = 120 * 1000;

// Pure, side-effect-free so it is unit-testable with an injected `now`. The caller owns the
// timer, the `lastOutputAt` stamp (bumped on every resume-loading PTY chunk), and the kill.
// Returns one of:
//   { action: 'fail',  remainingMs: 0 }    no frame + output silent past the window — kill it
//   { action: 'rearm', remainingMs: <ms> } still streaming — reschedule for the remaining budget
//   { action: 'skip',  remainingMs: 0 }    no longer eligible (frame cleared / exited / no
//                                          frame detector) — drop the timer
function resumeFirstFrameWatchdogDecision({
  resumeLoading = false,
  requiresFrame = false,
  lastOutputAt = 0,
  now = 0,
  quietMs = RESUME_FIRSTFRAME_QUIET_MS,
} = {}) {
  if (!resumeLoading || !requiresFrame) return { action: 'skip', remainingMs: 0 };
  const win = Number(quietMs) > 0 ? Number(quietMs) : RESUME_FIRSTFRAME_QUIET_MS;
  const last = Number(lastOutputAt) || 0;
  // No output stamp at all → treat as fully quiet (fail). The caller only ever arms this after
  // the first byte and stamps lastOutputAt in the same breath, so a missing stamp means the
  // accounting is broken, not that a stream is silently in flight.
  const silentMs = last > 0 ? (Number(now) || 0) - last : win;
  if (silentMs >= win) return { action: 'fail', remainingMs: 0 };
  // Still streaming — or a future-dated stamp from clock skew (negative silentMs) — reschedule
  // for the remaining silence budget, floored so the timer can't busy-loop.
  return { action: 'rearm', remainingMs: Math.max(250, win - silentMs) };
}

module.exports = { resumeFirstFrameWatchdogDecision, RESUME_FIRSTFRAME_QUIET_MS };
