'use strict';

// Single width authority pin.
// Both the live xterm.js pane (public/index.html, public/js/history-window-core.js --
// `term.unicode.activeVersion = TERMINAL_UNICODE_VERSION`, pinned as a literal there since
// public/ does not import packages/shared/) and the server-side wrapper
// (packages/ctm/lib/terminal-cell-width.js, via a headless xterm of the same version)
// must agree on which Unicode width table is active. Changing this value changes what counts
// as 1 vs 2 cells for CJK/emoji/ZWJ text -- it requires loading the matching xterm unicode
// addon (e.g. @xterm/addon-unicode11) on the client in the SAME commit, or the pane and the
// server wrapper will disagree about where a line wraps.
module.exports = { TERMINAL_UNICODE_VERSION: '6' };
