'use strict';
// Trailing-edge debounce decision for rows-only micro-flap PTY resizes on an IDLE
// (non-streaming) agent-TUI session.
//
// Background (a rows-flap recompose after a resume): after resuming a large
// codex/claude session the terminal container HEIGHT can jitter while layout
// settles. Each distinct rows value reaches handleResize and, on the non-streaming
// path, is applied to the PTY immediately. Every apply SIGWINCHes the agent TUI,
// which re-emits and forces a fresh full composed-history re-seed to the client;
// the client applies that via a RIS reset + rewrite -> the visible "renders from
// the top, keeps printing history."
//
// The mid-STREAM flap is already held by StreamResizePolicy (public/js/stream-resize-
// policy.js). This module is the IDLE counterpart: a rows-only micro-flap is NOT
// applied per-event but trailing-edge debounced, so an oscillation is absorbed and a
// settled correction applies exactly once. A cols change or a large rows delta is a
// genuine resize and applies immediately (never debounced). A bounded max-hold makes
// a never-settling oscillation still converge instead of stranding the PTY grid.
//
// Pure decision logic (no timers, no session object) so node tests drive it directly;
// the server owns the pending-state + timer around it.

const SMALL_ROWS_DELTA = 3;      // the chrome-flap signature: |Δrows| <= this, cols unchanged
const DEBOUNCE_MS = 500;         // trailing-edge settle window
const MAX_HOLD_MS = 3000;        // absolute bound: a persistent flap converges within this

function _num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// opts: { reqCols, reqRows, ptyCols, ptyRows, pendingQueuedAt?, now?, smallRowsDelta?, maxHoldMs? }
// -> { action: 'apply-now' | 'debounce' | 'noop', reason, deltaRows }
//
//   apply-now — a genuine resize (invalid/no baseline, cols change, or |Δrows| beyond
//               the flap band) OR a micro-flap that has been pending past maxHoldMs.
//               The caller applies it to the PTY immediately.
//   noop      — proposal equals the current PTY grid (a bounce back to where the PTY
//               already sits). The caller cancels any pending debounce; nothing to apply.
//   debounce  — a rows-only micro-flap. The caller (re)arms the settle timer and does
//               NOT touch the PTY until the timer fires with a settled value.
function rowsFlapResizeDecision(opts) {
  const o = opts || {};
  const rc = _num(o.reqCols);
  const rr = _num(o.reqRows);
  const pc = _num(o.ptyCols);
  const pr = _num(o.ptyRows);
  const delta = rr - pr;
  if (rc <= 0 || rr <= 0 || pc <= 0 || pr <= 0) return { action: 'apply-now', reason: 'no-baseline', deltaRows: delta };
  if (rc !== pc) return { action: 'apply-now', reason: 'cols-change', deltaRows: delta };
  if (rr === pr) return { action: 'noop', reason: 'equal', deltaRows: 0 };
  const band = Number(o.smallRowsDelta) > 0 ? Number(o.smallRowsDelta) : SMALL_ROWS_DELTA;
  if (Math.abs(delta) > band) return { action: 'apply-now', reason: 'large-rows-delta', deltaRows: delta };
  // Rows-only micro-flap. Honour a bounded max-hold so a never-settling oscillation
  // still converges rather than leaving the PTY grid stranded a couple rows off.
  const queuedAt = _num(o.pendingQueuedAt);
  const now = _num(o.now);
  const maxHoldMs = Number(o.maxHoldMs) > 0 ? Number(o.maxHoldMs) : MAX_HOLD_MS;
  if (queuedAt > 0 && now > 0 && now - queuedAt >= maxHoldMs) {
    return { action: 'apply-now', reason: 'max-hold', deltaRows: delta };
  }
  return { action: 'debounce', reason: 'rows-only-micro-flap', deltaRows: delta };
}

module.exports = { rowsFlapResizeDecision, SMALL_ROWS_DELTA, DEBOUNCE_MS, MAX_HOLD_MS };
