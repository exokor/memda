'use strict';
// Release a deferred PTY/mirror resize at a turn-settle output-quiet window.
//
// _deferPrimaryPtyResizeIfStreaming (server.js) queues a resize while an agent TUI is streaming
// and relies on StreamResizePolicy (public/js/stream-resize-policy.js) to decide when it may
// reach the PTY. A rows-only "chrome flap" (|Δrows| small) is deliberately held until DEEP raw-PTY
// output-quiet (flapQuietMs, 15s) or a 10-minute max-hold — that defends against SIGWINCHing a
// streaming TUI into re-emitting its in-flight block and baking a duplicate into scrollback.
//
// A restore-created session once had a 1-row dims disagreement
// (`restore-spawn-seed-applied rows:40` vs `attach-deferred-status-send rows:39`). The client's
// fit-resize 39->40 was queued as a flap and held for the ENTIRE 4-minute streaming turn, even
// though the turn-settle output-quiet mechanism (`turn-settle-output-quiet-fired`, a much shorter
// per-provider debounce — floor ~1.5s) fired 6+ times in that window. Raw PTY silence never
// reached 15s, so the flap never got a chance to apply.
//
// This is a NARROWER, separate gate from StreamResizePolicy.action: it only runs from the
// turn-settle output-quiet callback, and only lets a pending resize through once it has survived
// the SAME stability floor (minHoldMs, mirrors StreamResizePolicy's flapMinHoldMs) — a fresh flap
// (e.g. an idle chrome blip) still gets a chance to bounce-cancel (dims match applied again)
// before this fires.
function turnSettleQuietResizeAction(opts) {
  const o = opts || {};
  const now = Number(o.now) || 0;
  const proposal = o.proposal || null;
  const pc = proposal ? Number(proposal.cols) : 0;
  const pr = proposal ? Number(proposal.rows) : 0;
  if (!(pc > 0) || !(pr > 0)) return { action: 'wait', cause: 'no-proposal' };
  const applied = o.applied || {};
  const ac = Number(applied.cols) || 0;
  const ar = Number(applied.rows) || 0;
  if (pc === ac && pr === ar) return { action: 'drop', cause: 'bounce-cancel' };
  const queuedAt = Number(o.queuedAt) || 0;
  const minHoldMs = Number(o.minHoldMs) > 0 ? Number(o.minHoldMs) : 8000;
  if (queuedAt && now - queuedAt < minHoldMs) return { action: 'wait', cause: 'quiet-window:min-hold' };
  return { action: 'apply', cause: 'quiet-window' };
}

// A residual guard layered on top of
// turnSettleQuietResizeAction's own release. By the time the quiet-window fires, the client may
// have ALREADY converged back onto the PTY grid (the held pend is now a pure no-op — applying it
// would be a stale-apply that re-diverges from what the client currently wants) or the pend may
// be a rows-only micro-flap that has sat so long the client has surely moved on. Re-validate the
// pend against a FRESH rowsFlapResizeDecision (lib/rows-flap-debounce.js) right before applying;
// the caller passes that decision's `action` in so this stays a pure function of it, not a
// reimplementation of the flap-classification logic.
//
//   drop:converged — flapAction === 'noop' (the PTY already equals the pend's dims).
//   drop:stale     — flapAction === 'debounce' (rows-only micro-delta) AND the pend has been
//                     held >= staleMs. The client has had ample time to re-propose if it still
//                     wants this; applying a possibly-obsolete micro-correction now risks a
//                     needless SIGWINCH for nothing the client currently asked for.
//   proceed        — anything else (a genuine resize, or a fresh rows-only flap) — apply as
//                     turnSettleQuietResizeAction already decided.
function deferredResizeReleaseDecision(opts = {}) {
  const flapAction = opts.flapAction;
  const heldMs = Number(opts.heldMs) || 0;
  const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : 60000;
  if (flapAction === 'noop') return { action: 'drop', cause: 'converged' };
  if (flapAction === 'debounce' && heldMs >= staleMs) return { action: 'drop', cause: 'stale' };
  return { action: 'proceed' };
}

module.exports = { turnSettleQuietResizeAction, deferredResizeReleaseDecision };
