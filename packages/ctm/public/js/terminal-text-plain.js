(function initTerminalTextPlain(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TerminalTextPlain = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createTerminalTextPlain() {
  'use strict';

  // The ONE plain-text
  // ANSI stripper. The CSI/OSC/control passes are lifted verbatim from
  // codex-transient-restore-sanitize.js:18 so the Review pane's terminal history and the
  // transient-restore sanitizer cannot drift. No color markup, no ANSI->HTML library, no xterm
  // instance: a raw terminal archive is rendered as text, never re-emulated.
  //
  //  - CSI: ESC '[' parameters (0x30-0x3F) + intermediates (0x20-0x2F) + one final byte 0x40-0x7E.
  //  - OSC: ESC ']' up to BEL (0x07) or ST (ESC '\').
  //  - Other lone ESC pairs: one optional intermediate (0x20-0x2F) plus one final byte 0x30-0x7E,
  //    which the two passes above leave in place (charset selection `ESC ( B`, saved cursor
  //    `ESC 7`, an orphaned ST `ESC \`, ...).
  //  - Remaining C0 controls and DEL. \n (0x0A) and \r (0x0D) are deliberately kept so callers can
  //    still split the result into lines exactly as they did before.
  const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
  const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
  const OTHER_ESC_RE = /\x1b[ -/]*[0-~]/g;
  const CONTROL_RE = /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g;

  function stripAnsi(text) {
    return String(text || '')
      .replace(CSI_RE, '')
      .replace(OSC_RE, '')
      .replace(OTHER_ESC_RE, '')
      .replace(CONTROL_RE, '');
  }

  return { stripAnsi };
});
