'use strict';

// Source-side backstop for the "generating that never ends" misclassification.
//
// A claude/codex agent TUI continuously repaints its "esc to interrupt" / spinner / elapsed
// footer while a turn is genuinely running. Sustained progress silence with the turn still
// open is therefore the signature of a wedge. The legacy caller closes that turn; the newer
// stall policy composes this decision with process liveness so a live wedged process is
// surfaced as Stalled while flag-off and exited-process behavior retain the close verb.
//
// Memda sessions are excluded on purpose: their turns have an explicit open/close lifecycle
// (memda-turn-started / memda-turn-finished) and legitimately run long LLM calls that produce
// no PTY output, so output-silence is not a wedge signal for them.
//
// The window is deliberately generous (10 min) — far longer than any real inter-frame gap a
// working agent TUI produces — so the backstop only ever trips on a genuine wedge. It matches
// the client watchdog's STATE_SYNC_WATCHDOG_RECENT_OUTPUT_MS so the two sides agree on when a
// turn stops counting as "generating". The backstop is not sticky: if output resumes, the
// normal pty-activity path re-opens the turn and re-broadcasts working:true.
const TURN_OUTPUT_QUIET_BACKSTOP_MS = 10 * 60 * 1000;

// Pure decision, side-effect-free so it is unit-testable with an injected `now`. The caller
// owns the timer and the working:false broadcast. Returns one of:
//   { action: 'fire',  remainingMs: 0 }         close the turn + emit working:false
//   { action: 'rearm', remainingMs: <ms> }      still within the window — reschedule
//   { action: 'skip',  remainingMs: 0 }         no longer eligible — drop the timer
//
// `lastLivenessAt` is the caller's most recent genuine progress stamp. Generic session
// activity (input echo, WS attach) must not be passed because it does not prove agent progress.
function turnOutputQuietBackstopDecision({
  enabled = true,
  hasLifecycle = false,
  isMemda = false,
  activeTurnOpen = false,
  waitingForInput = false,
  exited = false,
  intentionalKill = false,
  lastLivenessAt = 0,
  now = 0,
  windowMs = TURN_OUTPUT_QUIET_BACKSTOP_MS,
} = {}) {
  if (!enabled || !hasLifecycle || isMemda) return { action: 'skip', remainingMs: 0 };
  if (!activeTurnOpen || waitingForInput || exited || intentionalKill) {
    return { action: 'skip', remainingMs: 0 };
  }
  const win = Number(windowMs) > 0 ? Number(windowMs) : TURN_OUTPUT_QUIET_BACKSTOP_MS;
  const liveness = Number(lastLivenessAt) || 0;
  // No liveness stamp at all → treat the turn as fully quiet (fire). A future-dated stamp
  // (clock skew) yields a negative quietMs → rearm for the full window, never a spurious fire.
  const quietMs = liveness > 0 ? (Number(now) || 0) - liveness : win;
  if (quietMs >= win) return { action: 'fire', remainingMs: 0 };
  return { action: 'rearm', remainingMs: Math.max(250, win - quietMs) };
}

module.exports = { turnOutputQuietBackstopDecision, TURN_OUTPUT_QUIET_BACKSTOP_MS };
