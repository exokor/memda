'use strict';

// One width authority for the Claude history lane.
// lib/codex-history-terminal-renderer.js's `charWidth` is a hand-written East-
// Asian-Width range table (emoji U+1F300..1FAFF count 2) that disagrees with the xterm.js 6.0.0
// pane it draws into (default Unicode 6 tables: emoji count 1, a ZWJ family sequence counts 3).
// `string-width` (also installed) disagrees too. The only authority that cannot disagree with
// the pane is xterm itself, so this module measures through the SAME @xterm/headless build the
// client ships (both pinned at 6.0.0 in package.json) instead of re-deriving a table. See
// ../../shared/terminal-unicode-version.js for the version pin both sides read.
//
// `_core`/`unicodeService` are xterm's private surface (undocumented, not in the public d.ts);
// access is tolerated ONLY in this module, guarded below -- if a future xterm bump removes them,
// this throws loudly naming the version rather than silently falling back to a wrong table.

const { TERMINAL_UNICODE_VERSION } = require('@memda/shared/terminal-unicode-version');

const SGR_RE = /\x1b\[[0-9;]*m/g;
const SGR_SPLIT_RE = /(\x1b\[[0-9;]*m)/;
const SGR_TEST_RE = /^\x1b\[[0-9;]*m$/;
const ZWJ = '‍';

// Module-level singleton: one headless pane, created on first use (never at require time, so a
// caller that only needs e.g. `TERMINAL_UNICODE_VERSION` doesn't pay for @xterm/headless).
// Holds no timers/sockets, so a script that only requires this module still exits on its own.
let _unicodeService = null;

function _unicode() {
  if (_unicodeService) return _unicodeService;
  const { Terminal } = require('@xterm/headless');
  const term = new Terminal({ cols: 4, rows: 1, scrollback: 0, allowProposedApi: true });
  term.unicode.activeVersion = TERMINAL_UNICODE_VERSION;
  const core = term._core;
  const service = core && core.unicodeService;
  if (!service || typeof service.wcwidth !== 'function' || typeof service.getStringCellWidth !== 'function') {
    const version = require('@xterm/headless/package.json').version;
    throw new Error(
      `terminal-cell-width: @xterm/headless@${version} unicodeService.wcwidth/getStringCellWidth ` +
      'is missing -- the width authority contract is broken, refusing to fall back to a hand-written table',
    );
  }
  _unicodeService = service;
  return _unicodeService;
}

// -> 0 | 1 | 2. Non-integer/negative code points (bad input, not a real code point) are 0 width
// rather than thrown -- callers pass code points decoded from arbitrary transcript text.
function cellWidth(codePoint) {
  const cp = Number(codePoint);
  if (!Number.isInteger(cp) || cp < 0) return 0;
  const w = _unicode().wcwidth(cp);
  return w === 2 ? 2 : (w >= 1 ? 1 : 0);
}

// CSI SGR sequences count 0 -- xterm consumes them as styling, never as printed cells, so a
// string that still carries its SGR bytes (wrap-first/style-second call sites do) must measure
// the same as the styled string the pane actually paints.
function stringCellWidth(str) {
  const value = String(str == null ? '' : str);
  return _unicode().getStringCellWidth(value.replace(SGR_RE, ''));
}

// Groups codepoints into the atomic units wrapToCells/truncateToCells must never split inside:
// an SGR sequence (zero-width, kept intact), or a base codepoint plus any ZWJ-joined codepoints
// and trailing zero-width combining marks (width = sum of parts, which is what xterm measures --
// see the family-emoji comment on wrapToCells).
function _clusterizeRun(text) {
  const chars = Array.from(text);
  const out = [];
  let i = 0;
  while (i < chars.length) {
    let cluster = chars[i];
    let width = cellWidth(chars[i].codePointAt(0));
    i += 1;
    while (i + 1 < chars.length && chars[i] === ZWJ) {
      cluster += chars[i] + chars[i + 1];
      width += cellWidth(chars[i + 1].codePointAt(0));
      i += 2;
    }
    while (i < chars.length && chars[i] !== ZWJ && cellWidth(chars[i].codePointAt(0)) === 0) {
      cluster += chars[i];
      i += 1;
    }
    out.push({ text: cluster, width });
  }
  return out;
}

function _tokenizeLine(line) {
  const tokens = [];
  for (const part of line.split(SGR_SPLIT_RE)) {
    if (part === '') continue;
    if (SGR_TEST_RE.test(part)) tokens.push({ text: part, width: 0 });
    else tokens.push(..._clusterizeRun(part));
  }
  return tokens;
}

// Width-aware wrap to `cols` cells, mirroring lib/codex-history-terminal-renderer.js's
// `wrapToWidth` semantics (whitespace-preserving when a line fits, break at last space,
// hard-break unbreakable runs, tabs -> 4 spaces, `\r` stripped, indent / hangingIndent) but
// measured through the pane's own width table and never splitting inside a ZWJ sequence or
// detaching a combining mark from its base (e.g. "👨‍👩‍👧" is one 3-cell unit, not three
// 1-cell units that could land on different rows).
function wrapToCells(text, cols, opts = {}) {
  const indent = Math.max(0, opts.indent || 0);
  const hang = Math.max(0, opts.hangingIndent != null ? opts.hangingIndent : indent);
  const width = Math.max(1, cols);
  const out = [];
  const rawLines = String(text == null ? '' : text).replace(/\t/g, '    ').split('\n');
  for (const raw of rawLines) {
    const line = raw.replace(/\r$/, '');
    if (line === '') { out.push(''); continue; }
    let rest = _tokenizeLine(line);
    let first = true;
    while (rest.length) {
      const lead = first ? indent : hang;
      const avail = Math.max(1, width - lead);
      let takeW = 0;
      let i = 0;
      let lastSpace = -1; // token index just AFTER the last space within the take
      for (; i < rest.length; i++) {
        const cw = rest[i].width;
        if (takeW + cw > avail) break;
        takeW += cw;
        if (rest[i].text === ' ') lastSpace = i + 1;
      }
      if (i >= rest.length) {
        out.push(' '.repeat(lead) + rest.map((t) => t.text).join(''));
        rest = [];
      } else if (lastSpace > 0) {
        out.push(' '.repeat(lead) + rest.slice(0, lastSpace).map((t) => t.text).join('').replace(/\s+$/, ''));
        rest = rest.slice(lastSpace);
        while (rest.length && rest[0].text === ' ') rest.shift();
      } else {
        // an unbreakable run wider than the line: hard-break at the cell limit
        out.push(' '.repeat(lead) + rest.slice(0, Math.max(1, i)).map((t) => t.text).join(''));
        rest = rest.slice(Math.max(1, i));
      }
      first = false;
    }
  }
  return out;
}

function truncateToCells(text, cols, ellipsis = '…') {
  const value = String(text == null ? '' : text);
  const width = Math.max(1, Math.floor(Number(cols) || 1));
  if (stringCellWidth(value) <= width) return value;
  const ellipsisWidth = stringCellWidth(ellipsis);
  const bodyWidth = Math.max(0, width - ellipsisWidth);
  const tokens = _tokenizeLine(value);
  let used = 0;
  let out = '';
  for (const token of tokens) {
    if (used + token.width > bodyWidth) break;
    out += token.text;
    used += token.width;
  }
  return out + ellipsis;
}

function padToCells(text, cols) {
  const value = String(text == null ? '' : text);
  const target = Math.max(0, Math.floor(Number(cols) || 0));
  const width = stringCellWidth(value);
  return width < target ? value + ' '.repeat(target - width) : value;
}

module.exports = { cellWidth, stringCellWidth, wrapToCells, truncateToCells, padToCells, TERMINAL_UNICODE_VERSION };
