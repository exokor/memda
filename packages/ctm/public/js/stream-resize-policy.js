// Mid-stream terminal-resize hold policy.
//
// SIGWINCHing a PTY while its TUI (ink/ratatui) is streaming makes the TUI re-emit
// its in-flight message at the new size; the previous copy has scrolled and can't be
// erased, so every mid-stream resize bakes a permanent duplicate block into
// scrollback. This module decides WHEN a deferred resize may reach the PTY:
//
//   - 'drop'  — the proposed dims equal what the PTY already has (the container
//               bounced back, e.g. status-driven chrome showed then hid). The whole
//               resize cancels: zero SIGWINCHes for an oscillation.
//   - rows-only small delta (the chrome-flap signature: cols unchanged, |Δrows| ≤
//     smallRowsDelta) — hold until DEEP output-quiet (flapQuietMs) or a very long
//     max-hold. These are CTM-inflicted, not user intent; clipping ≤3 rows for a
//     while beats permanent scrollback corruption.
//   - cols change / large rows delta (a deliberate user resize) — apply at the next
//     short lull (realQuietMs) or after a SHORT coalesce window (realMaxHoldMs) even
//     mid-stream. This must be short: while the PTY sits at a stale-wide width and the
//     viewer is narrower, every reflow re-runs xterm's lossy cols-narrowing of the
//     agent's width-aware output (right-aligned token chips, full-width rules) and
//     bakes in-place corruption into scrollback (e.g. "session" ->
//     "s6ssion"). SIGWINCHing the PTY to the viewer width lets the agent re-lay-out
//     natively; one re-emit matches native-terminal behavior. The window only exists
//     to coalesce a drag's intermediate widths into one SIGWINCH.
//
// Pure decision logic (no DOM, no timers) so node tests can drive it directly.
// Mirrored by the server-side guard in server.js (handleResize/handleReflow).
(function (global) {
  'use strict';

  var DEFAULTS = {
    smallRowsDelta: 3,
    flapQuietMs: 15000,
    flapMaxHoldMs: 600000,
    realQuietMs: 2000,
    // Short coalesce window for a real resize. A LONG hold here lets the PTY width and
    // the (narrower) viewer width diverge for seconds, and the reflowed snapshots in
    // that gap corrupt the agent's width-aware output. Keep it just long
    // enough to fold a window-drag's intermediate widths into one SIGWINCH.
    realMaxHoldMs: 1500,
    // Stability floor for a rows-only flap: even when output is already deep-quiet
    // (idle), a queued flap must survive this long before it may apply. Idle chrome
    // transients (a banner/queue-bar showing for a couple of seconds) bounce back
    // within the floor and get dropped with zero SIGWINCHes; a PERSISTENT correction
    // (the pane truly changed, or a stale PTY grid needs to converge) survives it and
    // applies once. Without the floor, an idle flap applied on the first poll (~500ms)
    // because lastOutputAt was ancient — SIGWINCH out AND back for every transient.
    flapMinHoldMs: 8000,
    // A flapMaxHoldMs of 600000 is deliberately generous
    // for a chrome-flap that's oscillating -- but when the HELD target already equals the
    // client's CURRENT viewport, there is no oscillation left to protect against holding
    // for; every extra second is pure convergence lag. Cap that specific case far below the
    // full flap hold so a settled client doesn't wait up to 10 minutes for its own dims.
    flapHoldViewportCapMs: 15000,
  };

  function _num(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  // opts: { now, queuedAt, lastOutputAt, streaming, proposal:{cols,rows}|null,
  //         applied:{cols,rows}, pinnedNarrow (an agent TUI whose proposal is narrower than
  //         its grid: the term.resize wrapper refuses that narrow while streaming, so the
  //         hold lasts the whole stream and the max-hold must not fire),
  //         + optional threshold overrides (DEFAULTS keys) }
  // -> { action: 'wait'|'drop'|'apply', cause }
  function action(opts) {
    var o = opts || {};
    var now = Number(o.now) || 0;
    var proposal = o.proposal || null;
    var pc = proposal ? Number(proposal.cols) : 0;
    var pr = proposal ? Number(proposal.rows) : 0;
    if (!(pc > 0) || !(pr > 0)) return { action: 'wait', cause: 'no-proposal' };
    var applied = o.applied || {};
    var ac = Number(applied.cols) || 0;
    var ar = Number(applied.rows) || 0;
    if (pc === ac && pr === ar) return { action: 'drop', cause: 'bounce-cancel' };
    if (o.pinnedNarrow === true && o.streaming === true) return { action: 'wait', cause: 'real:pinned-narrow' };

    var smallRowsDelta = _num(o.smallRowsDelta, DEFAULTS.smallRowsDelta);
    var flap = pc === ac && Math.abs(pr - ar) <= smallRowsDelta;
    var kind = flap ? 'flap' : 'real';
    var quietMs = flap ? _num(o.flapQuietMs, DEFAULTS.flapQuietMs) : _num(o.realQuietMs, DEFAULTS.realQuietMs);
    var maxHoldMs = flap ? _num(o.flapMaxHoldMs, DEFAULTS.flapMaxHoldMs) : _num(o.realMaxHoldMs, DEFAULTS.realMaxHoldMs);
    var cv = o.currentViewport;
    if (cv && Number(cv.cols) === pc && Number(cv.rows) === pr) {
      maxHoldMs = Math.min(maxHoldMs, _num(o.flapHoldViewportCapMs, DEFAULTS.flapHoldViewportCapMs));
    }

    var queuedAt = Number(o.queuedAt) || 0;
    if (queuedAt && now - queuedAt >= maxHoldMs) return { action: 'apply', cause: kind + ':max-hold' };
    if (flap && queuedAt && now - queuedAt < _num(o.flapMinHoldMs, DEFAULTS.flapMinHoldMs)) {
      return { action: 'wait', cause: 'flap:min-hold' }; // stability floor — see DEFAULTS.flapMinHoldMs
    }
    var paintEpisode = Number(o.paintStaleSince) || 0;
    if (o.visibleActive === true
        && Number(o.paintStaleMs) >= 15000
        && paintEpisode > 0
        && Number(o.paintStaleReleasedEpisode) !== paintEpisode) {
      return { action: 'apply', cause: 'paint-stale-release', episode: paintEpisode };
    }
    var quietFor = now - (Number(o.lastOutputAt) || 0);
    if (!o.streaming && quietFor >= quietMs) return { action: 'apply', cause: kind + ':output-quiet' };
    return { action: 'wait', cause: kind + ':hold' };
  }

  // Micro rows-flap classifier for the client's suppress-at-source guards
  // (_isAgentMicroRowsFlapDims): same width as the last-SENT grid, |Δrows| ≤
  // smallRowsDelta — the signature of CTM chrome stealing rows, suppressed outright
  // for agent TUIs (never SIGWINCH a flap).
  //
  // EXCEPTION — converge-to-mirror: a proposal that EQUALS the server's mirror/PTY
  // grid (o.mirrorCols/mirrorRows, stamped from state-sync frame dims) is NOT a flap.
  // It converges the local grid to the one the TUI already renders at, so the PTY
  // resize is an equality no-op — zero SIGWINCH / duplicate-scrollback risk — while
  // SUPPRESSING it strands the client short forever: a fresh page measures its rows
  // pre-layout-settle and seeds the baseline there; when the settled fit corrects to
  // the true (= PTY) rows, that correction has the flap signature and was eaten
  // (a client whose baseline rows lag the PTY's would clamp every frame
  // into the stale terminal indefinitely).
  function isMicroRowsFlap(o) {
    o = o || {};
    var cols = Number(o.cols) || 0;
    var rows = Number(o.rows) || 0;
    if (!(cols > 0) || !(rows > 0)) return false;
    var lastCols = Number(o.lastCols) || 0;
    var lastRows = Number(o.lastRows) || 0;
    if (!(lastCols > 0) || !(lastRows > 0)) return false; // no baseline — must size
    if (cols !== lastCols) return false;                  // any width change is real
    var delta = Math.abs(rows - lastRows);
    if (!(delta > 0 && delta <= _num(o.smallRowsDelta, DEFAULTS.smallRowsDelta))) return false;
    var mCols = Number(o.mirrorCols) || 0;
    var mRows = Number(o.mirrorRows) || 0;
    if (o.gridMismatchActive === true) return false;
    if (mCols > 0 && mRows > 0 && cols === mCols && rows === mRows) return false; // converge-to-mirror
    return true;
  }

  var api = { action: action, isMicroRowsFlap: isMicroRowsFlap, DEFAULTS: DEFAULTS };
  global.StreamResizePolicy = api;
  // Dual-environment: the server-side guard (server.js handleResize/handleReflow)
  // requires this same file so client and server can never drift.
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
