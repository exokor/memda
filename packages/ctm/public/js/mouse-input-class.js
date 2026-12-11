'use strict';

// Classifies a raw
// PTY input string as a pure mouse-report batch (one or more mouse reports and NOTHING else), so the
// server's wheel-rtt-split diagnostic can sample recvAt only for input that is unambiguously a wheel
// forward, never a keystroke or mixed batch. The live routing path reuses this classifier too;
// here it is report-only.
//
// Encodings covered (see public/js/state-sync-client.js altScreenWheelInput, the encoder that
// produces these bytes):
//   SGR (DECSET 1006):   CSI < Cb ; Cx ; Cy M|m   e.g. \x1b[<64;12;3M
//   urxvt (DECSET 1015): CSI Cb ; Cx ; Cy M        e.g. \x1b[96;12;3M
//   x10 (DECSET 1000/1005 byte form): CSI M <button><col><row>, three raw bytes after 'M'

(function initMouseInputClass(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MouseInputClass = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildMouseInputClass() {
  const SGR_REPORT = /^(?:\x1b\[<\d+;\d+;\d+[Mm])+$/;
  const URXVT_REPORT = /^(?:\x1b\[\d+;\d+;\d+M)+$/;
  // x10: ESC [ M <byte><byte><byte> -- the three bytes after 'M' are unconstrained (they are
  // 32-biased coordinates/button, not printable-only), so match any 3 bytes.
  const X10_REPORT = /^(?:\x1b\[M[\s\S]{3})+$/;

  function isPureMouseReportInput(data) {
    if (typeof data !== 'string' || data.length === 0) return false;
    return SGR_REPORT.test(data) || URXVT_REPORT.test(data) || X10_REPORT.test(data);
  }

  // Report-only counter for the client wheel-gesture-summary diagnostic: how many
  // mouse reports (any of the three encodings) are present in a string the client is about to send.
  // Not a validity check -- unlike isPureMouseReportInput, a mixed/malformed string simply counts
  // whatever full report shapes it can find; it never changes what is sent.
  const ANY_REPORT = /\x1b\[(?:<\d+;\d+;\d+[Mm]|\d+;\d+;\d+M|M[\s\S]{3})/g;
  function countMouseReports(data) {
    if (typeof data !== 'string' || data.length === 0) return 0;
    const matches = data.match(ANY_REPORT);
    return matches ? matches.length : 0;
  }

  // A scroll
  // repaint is not work. Output that arrives within MOUSE_PROVOKED_OUTPUT_WINDOW_MS of a
  // PURE mouse-report input, with no non-mouse input since, is the terminal repainting
  // because the wheel moved the viewport -- not because the agent produced anything. Both
  // the server (the ledger's PTY classifier, server.js _mouseProvokedNow) uses this to decide
  // whether that output may count as agent evidence.
  const MOUSE_PROVOKED_OUTPUT_WINDOW_MS = 1500;

  function outputIsMouseProvoked({
    lastMouseInputAtMs = 0,
    lastNonMouseInputAtMs = 0,
    nowMs,
    windowMs = MOUSE_PROVOKED_OUTPUT_WINDOW_MS,
  } = {}) {
    const mouseAt = Number(lastMouseInputAtMs) || 0;
    const nonMouseAt = Number(lastNonMouseInputAtMs) || 0;
    const now = Number(nowMs) || 0;
    const win = Number(windowMs) || 0;
    return mouseAt > 0 && mouseAt >= nonMouseAt && (now - mouseAt) < win;
  }

  return Object.freeze({
    isPureMouseReportInput,
    countMouseReports,
    MOUSE_PROVOKED_OUTPUT_WINDOW_MS,
    outputIsMouseProvoked,
  });
});
