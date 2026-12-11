// lane-added narration/watchdog + reader pane-fit helpers, moved out of public/index.html
// to bring it back under its file-size freeze. Classic script: shares the page's one global
// environment with index.html and js/index/*, so every call site there keeps resolving these by
// name. Loaded before the main inline <script> that holds the call sites. No wrapper.
function _chipStateClass(state) {
  return 'rs-chip-' + String(state || 'idle').replace(/[^a-z0-9_-]/gi, '');
}
// The height the terminal grid is fitted to, in CSS px -- the PANE's usable height.
// The pane is the flex slot the live terminal is laid out in. While the reader is open that slot is taken by
// `.ctm-term-scroller` (public/css/app.css: "an in-flow flex item that takes the slot .xterm used to fill"), and
// the reader's own transient affordance/boundary chip band is an ADDITIONAL in-flow item of the same column
// (`order:-1`, terminal-history-viewport.js STYLE_TEXT) that reserves its own strip above the surface for its
// ~1.8 s life. So for exactly as long as the band is up, the `.xterm` box is one band shorter than the pane --
// and fitting to it left the grid rows short until the next refit, because the band fading away is not a resize
// (the reader's ResizeObserver ignores a rowHeight-preserving change). Measuring the pane keeps reader open,
// reader close and a pane resize on ONE box; the width/scrollbar handling and the `.xterm` padding are untouched
// (this returns a height only, and with the reader closed the displacement is 0 -- today's value byte for byte).
function _terminalFitPaneHeight(container, xtermEl) {
  const scrollerEl = container.querySelector('.ctm-term-scroller');
  if (!scrollerEl || !scrollerEl.contains(xtermEl)) return xtermEl.getBoundingClientRect().height; // reader closed
  const surfaceBox = scrollerEl.getBoundingClientRect();
  const paneEl = scrollerEl.parentElement;
  if (!paneEl || typeof paneEl.getBoundingClientRect !== 'function') return surfaceBox.height;
  const paneStyle = window.getComputedStyle(paneEl);
  const paneBox = paneEl.getBoundingClientRect();
  // the pane's content-box top: borders and padding belong to the pane, not to the grid (flex children live in it)
  const contentTop = paneBox.top + (parseFloat(paneStyle.borderTopWidth) || 0) + (parseFloat(paneStyle.paddingTop) || 0);
  // the reader chrome above the surface, if any. Measured from the SURFACE's own box -- never from the `.xterm`'s
  // rect top, which inside the reader's scrolled surface is the reader's scroll offset (the spacer above it), not
  // the pane's top; measuring that would add the scroll position to the pane height.
  const displaced = surfaceBox.top - contentTop;
  return surfaceBox.height + (displaced > 0 ? displaced : 0);
}
// --- The retry narration's bounded staleness carrier --------------------
// A retryable restore failure leaves `s._restoreRetryNarration` set until a terminating notice
// clears it, and a pending narration must always have exactly ONE bounded carrier so it can never
// pin the UI (a permanently black cover, or a chip reading "retry a of N") after the client lost
// the server's retry loop. The mounted-cover 15 s _degradeTick is the covered carrier; the
// cover-less watchdog below is the one that survives a dismissed cover. Hoisted both out of
// _showLoadingOverlay so the single cover-teardown chokepoint (_dismissLoadingOverlay) can hand a
// still-pending narration over instead of leaving it uncarried.
//
// The shared verdict: 'fresh' = still inside the window (remainingMs to the deadline);
// 'stale-handled' = older than max(1, maxAttempts) minutes -- the client lost the server's retry
// loop (the terminating notice never arrived, e.g. a socket drop mid-retry), so the honest state is
// the failure banner, not a silently re-armed cover; 'none' = there is no narration to consider.
function _narrationStaleVerdict(s) {
  const narration = s._restoreRetryNarration;
  if (!narration) return { kind: 'none', remainingMs: 0 };
  const staleMs = Math.max(1, Number(narration.maxAttempts) || 0) * 60000;
  const remainingMs = staleMs - (Date.now() - Number(narration.at || 0));
  if (!narration.at || remainingMs <= 0) return { kind: 'stale-handled', remainingMs: 0 };
  return { kind: 'fresh', remainingMs };
}
// The conversion itself: retryable:false routes through the existing non-retryable path
// (clears the narration, paints the honest red banner, needsAttach), never a new wire action.
function _runStaleNarrationSelfHeal(s) {
  return onSessionRestoreFailed({
    id: s._id || s.id,
    code: 'restore_narration_stale',
    message: "CTM lost track of this session's restore. Retry to resume.",
    retryable: false,
  });
}
// The cover-less half. A session with no mounted cover has no _degradeTick to reach for
// it (that tick's first line bails without one), so this bounded per-session watchdog carries the
// narration instead: it is armed by every cover-less mount path and by every cover dismiss while a
// narration is still pending, fires once at the remaining staleness window, no-ops if the narration
// was replaced or retracted since arming (every narration clear site clears this handle too),
// refuses to convert while a cover is mounted (the tick owns that case), and re-arms only while
// still short of the deadline. The two carriers can therefore never convert the same narration.
function _armNarrationStaleWatchdog(s) {
  if (s._restoreNarrationStaleTimer) clearTimeout(s._restoreNarrationStaleTimer);
  s._restoreNarrationStaleTimer = null;
  if (s.container && s.container.querySelector('.snapshot-loading-overlay')) return;
  const verdict = _narrationStaleVerdict(s);
  if (verdict.kind !== 'fresh') return;
  const narration = s._restoreRetryNarration;
  s._restoreNarrationStaleTimer = setTimeout(() => {
    s._restoreNarrationStaleTimer = null;
    if (s._restoreRetryNarration !== narration) return; // replaced or retracted since arming
    if (s.container && s.container.querySelector('.snapshot-loading-overlay')) return; // the tick owns it
    const next = _narrationStaleVerdict(s);
    if (next.kind === 'fresh') _armNarrationStaleWatchdog(s);
    else if (next.kind === 'stale-handled') _runStaleNarrationSelfHeal(s);
  }, verdict.remainingMs);
}
