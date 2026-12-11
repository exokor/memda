'use strict';
// Option B state-sync — bottom-anchor emit clamp decision (server side).
//
// While a primary rows-only SHRINK resize is HELD mid-stream (StreamResizePolicy flap-hold), the PTY/mirror
// stays TALLER than the already-shrunk client. A top-aligned full-height frame then positions the agent's
// bottom-pinned composer at rows past the client's last row, where xterm CUP-clamps every write onto the
// bottom row and the composer renders BLANK (the "running Claude composer is blank, reflow won't fix" bug).
// The fix bottom-anchors the worker's emitted grid to the held target height so the composer stays inside
// the frame; this predicate decides the clamp value from the PTY + held-resize dims.
//
// Returns the clampRows (the held target row count) when a bottom-anchor clamp should be engaged, else 0
// (no clamp / full viewport). Engages ONLY for the rows-only shrink signature:
//   - a resize is held (pend present, positive dims), AND
//   - cols are unchanged (a cols change is a real resize handled promptly via width arbitration — never
//     bottom-anchor it), AND
//   - the held target is strictly SHORTER than the current PTY (a GROW is the client-taller / orphan-rows
//     case, compensated on the client, not here).
// Fail-safe: any non-finite / non-positive input ⇒ 0 (no clamp).
function bottomAnchorClampRows(opts) {
  const o = opts || {};
  const ptyCols = Number(o.ptyCols);
  const ptyRows = Number(o.ptyRows);
  const pendCols = Number(o.pendCols);
  const pendRows = Number(o.pendRows);
  if (![ptyCols, ptyRows, pendCols, pendRows].every(Number.isFinite)) return 0;
  if (ptyCols <= 0 || ptyRows <= 0 || pendCols <= 0 || pendRows <= 0) return 0;
  if (pendCols !== ptyCols) return 0;   // cols change ⇒ real resize, not the chrome-flap shrink
  if (pendRows >= ptyRows) return 0;     // grow / equal ⇒ nothing to bottom-anchor
  return pendRows;
}

module.exports = { bottomAnchorClampRows };
