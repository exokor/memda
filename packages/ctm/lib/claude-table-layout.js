'use strict';

// Port of Claude Code 2.1.310's Markdown-table layout, read from the installed CLI
// (the versioned CLI binary under the user's local Claude install, Mach-O arm64; the layout sits at byte
// offset ~= 243,694,000, the `kind:"vertical"` literal: functions jr / Q / Z / Y / _t / ce,
// constants Ke=4 _e=3 as=4 Or=200).
//
// WHY THIS EXISTS: the reader re-draws a Claude transcript into rows and then proves the seam
// against what the live terminal painted. A table the transcript renderer draws differently from
// the TUI is content the screen never had, and the proof refuses (dup rows / an overlap). So this
// module reproduces Claude's own layout EXACTLY -- same branch choice, same column widths, same
// line breaks, same glyphs, same fallback to the stacked key-value "cards", quirks included
// (floor rounding in the proportional branch, `max(floor(E*C/W), 3)` in the hard branch,
// the `> 4` wrapped-line rule, `floor` vertical centring, the 200-row cap). No "improvement" here
// is a fix; every deviation is a bug.
//
// TWO FORMS: `bordered` (the box, lines carry NO indent and never exceed cols - 4) and `cards`
// (the vertical key-value form, re-wrapped a second time by Ink's box: see inkWrapLines). The
// caller (lib/claude-markdown-ansi.js emitTable) prefixes the 2-column message indent and closes
// each row; `cols` is the TERMINAL width and the indent is never subtracted from it.
//
// Layout is verified against the golden samples under
// tests/golden/claude-transcript/synthetic-tables/ (reproduced byte-for-byte by
// tests/claude-table-captures.test.js): a hard-branch table at 196 cols -> cards;
// a proportional one at 171 cols -> cards (the 170-cell card line re-wrapped at
// 169 by Ink's box); a proportional one at 196 cols -> bordered.
// There is no runtime switch on the Claude version: drift is caught by those fixtures.

const { stringCellWidth } = require('./terminal-cell-width');

// wrap-ansi is ESM-only; Node's require(esm) (>= 22.12, the pinned 25.2.1 here) hands back the
// namespace, so `.default` is the function. Loaded ONCE at module top.
const wrapAnsiModule = require('wrap-ansi');
const wrapAnsi = wrapAnsiModule.default || wrapAnsiModule;

// Claude's own constants, by their de-minified names (Ke / _e / as / Or) plus the rule cap and
// the version/offset the port was read from.
const CLAUDE_TABLE = Object.freeze({
  MARGIN: 4, // Ke: a bordered table must fit inside cols - 4
  MIN_COL: 3, // _e: never allocate less than 3 columns to a cell
  MAX_CELL_LINES: 4, // as: a cell wrapping to MORE lines than this sends the table to cards
  MAX_ROWS: 200, // Or: rows beyond this are dropped and announced
  RULE_MAX: 40, // the card separator is '─'.repeat(min(cols - 1, 40))
  VERSION: '2.1.310',
});

const SGR_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;

function stripSgr(text) {
  return String(text == null ? '' : text).replace(SGR_RE, '');
}

/**
 * Claude's `ce(text, width, {hard})`: wrap-ansi with `trimEnd()` first, `{hard, trim:false,
 * wordWrap:true}`, empty lines dropped, `['']` when nothing is left. `width <= 0` returns the
 * text untouched (Claude's own early return).
 */
function wrapCell(text, width, hard) {
  const source = String(text == null ? '' : text);
  if (width <= 0) return [source];
  const lines = wrapAnsi(source.trimEnd(), width, { hard: !!hard, trim: false, wordWrap: true })
    .split('\n')
    .filter((line) => line.length > 0);
  return lines.length > 0 ? carryExtendedColour(lines) : [''];
}

// wrap-ansi closes bold / italic / strike and the 16 basic colours at its own line break and re-opens
// them on the next line, but it has no closer for an EXTENDED colour selector (`38;5;n`, `38;2;r;g;b`):
// a coloured span that wraps inside a cell stays open past the cell's `│` and paints the border and
// the neighbouring cell. The live screen never does that -- the painted-rows census: every
// bordered row carrying a 256-colour span closes it before every border (Ink styles each text
// node on its own) -- so carry the colour across the break exactly the way wrap-ansi carries the
// other attributes: close it (`39`) at the end of the line, re-open it at the start of the next.
function carryExtendedColour(lines) {
  let open = null;
  return lines.map((line) => {
    const prefix = open || '';
    for (const m of line.matchAll(/\x1b\[([0-9;]*)m/g)) {
      const codes = m[1] === '' ? [0] : m[1].split(';').map(Number);
      for (let i = 0; i < codes.length; i += 1) {
        const code = codes[i];
        if (code === 38 && codes[i + 1] === 5) { open = `\x1b[38;5;${codes[i + 2]}m`; i += 2; }
        else if (code === 38 && codes[i + 1] === 2) { open = `\x1b[38;2;${codes.slice(i + 2, i + 5).join(';')}m`; i += 4; }
        else if (code === 0 || code === 39 || (code >= 30 && code <= 37) || (code >= 90 && code <= 97)) open = null;
      }
    }
    return prefix + line + (open ? '\x1b[39m' : '');
  });
}

// Claude's `bgr(text, width, align)` -- pad by VISIBLE width. `center` puts the odd space on the
// right (floor on the left), `right` pads all on the left, `left` all on the right.
function pad(text, width, align, strWidth) {
  const total = Math.max(0, width - strWidth(stripSgr(text)));
  if (align === 'center') {
    const left = Math.floor(total / 2);
    return ' '.repeat(left) + text + ' '.repeat(total - left);
  }
  if (align === 'right') return ' '.repeat(total) + text;
  return text + ' '.repeat(total);
}

/**
 * Lay a table out exactly as Claude Code 2.1.310 does.
 *
 *   header: ANSI-rendered header cells (emitInline output)   rows: ANSI-rendered body cells
 *   align:  ('left'|'center'|'right'|null)[]                 cols: terminal columns (p)
 *
 * Returns the layout DECISION, never the indented rows:
 *   { kind:'bordered', widths, hard, branch:'natural'|'proportional'|'hard', lines }
 *     -- lines carry no indent; the widest is <= cols - 4
 *   { kind:'cards', branch, reason:'cellLines'|'tooWide'|'headerOnly', headers, rows, truncated }
 *     -- the vertical form's inputs, before Ink's box wrap (see cardLines/inkWrapLines)
 */
function layoutClaudeTable({ header, rows, align } = {}, cols, { strWidth = stringCellWidth } = {}) {
  const p = Number(cols) || 0;
  const headerCells = (header || []).map((cell) => String(cell == null ? '' : cell));
  const everyRow = (rows || []).map((row) => (row || []).map((cell) => String(cell == null ? '' : cell)));
  const truncated = Math.max(0, everyRow.length - CLAUDE_TABLE.MAX_ROWS);
  const bodyRows = truncated > 0 ? everyRow.slice(0, CLAUDE_TABLE.MAX_ROWS) : everyRow;

  const K = headerCells.length;
  if (K === 0) return { kind: 'bordered', widths: [], hard: false, branch: 'natural', lines: [] };

  // Widths come from the SGR-stripped RENDERED cell (a link counts as `label (href)`).
  // E[c] = the widest whitespace-separated word, H[c] = the widest whole cell, both floored at 3.
  const wordWidth = (cell) => {
    const words = stripSgr(cell).split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) return CLAUDE_TABLE.MIN_COL;
    let widest = CLAUDE_TABLE.MIN_COL;
    for (const word of words) widest = Math.max(widest, strWidth(word));
    return widest;
  };
  const cellWidth = (cell) => Math.max(strWidth(stripSgr(cell)), CLAUDE_TABLE.MIN_COL);

  const E = headerCells.map((cell, i) => {
    let width = wordWidth(cell);
    for (const row of bodyRows) width = Math.max(width, wordWidth(row[i] || ''));
    return width;
  });
  const H = headerCells.map((cell, i) => {
    let width = cellWidth(cell);
    for (const row of bodyRows) width = Math.max(width, cellWidth(row[i] || ''));
    return width;
  });

  const M = 1 + 3 * K;
  const C = Math.max(p - M - CLAUDE_TABLE.MARGIN, K * CLAUDE_TABLE.MIN_COL);
  const W = E.reduce((sum, w) => sum + w, 0);
  const z = H.reduce((sum, w) => sum + w, 0);

  let hard = false;
  let branch;
  let D;
  if (z <= C) {
    D = H;
    branch = 'natural';
  } else if (W <= C) {
    // Proportional: hand out the slack in proportion to each column's (natural - minimum) want,
    // floored (Claude floors, it does not round).
    branch = 'proportional';
    const slack = C - W;
    const want = H.map((w, i) => w - E[i]);
    const U = want.reduce((sum, w) => sum + w, 0);
    D = E.map((w, i) => (U === 0 ? w : w + Math.floor((want[i] / U) * slack)));
  } else {
    // Hard: scale every minimum by C/W, never below 3.
    branch = 'hard';
    hard = true;
    const ratio = C / W;
    D = E.map((w) => Math.max(Math.floor(w * ratio), CLAUDE_TABLE.MIN_COL));
  }

  // > 4 wrapped lines anywhere -> the whole table becomes cards.
  let maxLines = 1;
  for (let i = 0; i < K; i += 1) maxLines = Math.max(maxLines, wrapCell(headerCells[i], D[i], hard).length);
  for (const row of bodyRows) {
    for (let i = 0; i < row.length; i += 1) maxLines = Math.max(maxLines, wrapCell(row[i] || '', D[i], hard).length);
  }

  // The vertical form's inputs: a header-only table has no labels and its one row is the header
  // (so it draws as unlabeled lines). `headerOnly` names that shape; the bordered attempt still
  // runs first, exactly as Claude's does (a header-only table that fits stays a box).
  const cards = (cause) => ({
    kind: 'cards',
    branch,
    reason: bodyRows.length === 0 ? 'headerOnly' : cause,
    headers: bodyRows.length === 0 ? [] : headerCells.map((cell) => stripSgr(cell).trim()),
    rows: (bodyRows.length === 0 ? [headerCells] : bodyRows).map((row) => row.slice()),
    truncated,
  });
  if (maxLines > CLAUDE_TABLE.MAX_CELL_LINES) return cards('cellLines');

  const border = (kind) => {
    const [left, bar, join, right] = {
      top: ['┌', '─', '┬', '┐'],
      middle: ['├', '─', '┼', '┤'],
      bottom: ['└', '─', '┴', '┘'],
    }[kind];
    let line = left;
    D.forEach((width, i) => {
      line += bar.repeat(width + 2);
      line += i < D.length - 1 ? join : right;
    });
    return line;
  };

  // One table row -> its bordered lines. Cells are vertically centred with floor((G - n)/2).
  // Header cells are centred; body cells follow `align[c] ?? 'left'` (both Claude's rules).
  const drawRow = (cells, isHeader) => {
    const lines = cells.map((cell, i) => wrapCell(cell || '', D[i], hard));
    const height = Math.max(...lines.map((l) => l.length), 1);
    const off = lines.map((l) => Math.floor((height - l.length) / 2));
    const out = [];
    for (let r = 0; r < height; r += 1) {
      let row = '│';
      for (let c = 0; c < cells.length; c += 1) {
        const idx = r - off[c];
        const text = idx >= 0 && idx < lines[c].length ? lines[c][idx] : '';
        row += ` ${pad(text, D[c], isHeader ? 'center' : ((align && align[c]) || 'left'), strWidth)} │`;
      }
      out.push(row);
    }
    return out;
  };

  const lines = [border('top'), ...drawRow(headerCells, true), border('middle')];
  bodyRows.forEach((row, i) => {
    lines.push(...drawRow(row, false));
    if (i < bodyRows.length - 1) lines.push(border('middle'));
  });
  lines.push(border('bottom'));

  let widest = 0;
  for (const line of lines) widest = Math.max(widest, strWidth(stripSgr(line)));
  if (widest > p - CLAUDE_TABLE.MARGIN) return cards('tooWide');

  if (truncated > 0) lines.push(notShown(truncated));
  return { kind: 'bordered', widths: D, hard, branch, lines };
}

// Claude's `lt(n)`: the 200-row cap's footnote.
function notShown(count) {
  return `… ${count.toLocaleString()} more ${count === 1 ? 'row' : 'rows'} not shown`;
}

/**
 * The vertical form, before Ink's box wrap: one `Bold Header: value` line per non-empty cell,
 * continuation lines verbatim, a `─`.repeat(min(cols - 1, 40)) rule BETWEEN cards only (never
 * before the first, never after the last). `style.bold`/`style.boldOff` label the key (Claude
 * paints `\x1b[1m`…`\x1b[22m`).
 */
function cardLines(layout, cols, style) {
  const m = Number(cols) || 0;
  const out = [];
  const rule = '─'.repeat(Math.max(0, Math.min(m - 1, CLAUDE_TABLE.RULE_MAX)));
  const headers = (layout && layout.headers) || [];
  for (const row of (layout && layout.rows) || []) {
    const lines = [];
    row.forEach((cell, i) => {
      const label = headers[i] || '';
      // Claude flattens the cell to one line for the FIRST line, then re-wraps the rest.
      const flat = String(cell == null ? '' : cell)
        .trimEnd()
        .replace(/\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!label && !flat) return; // an unlabeled empty cell prints nothing at all
      const firstWidth = label ? m - stringCellWidth(label) - 3 : m - 1;
      const contWidth = m - 3;
      const wrapped = wrapCell(flat, Math.max(firstWidth, 10), false);
      const head = wrapped[0] || '';
      const rest = wrapped.length <= 1
        ? wrapped
        : [head, ...wrapCell(wrapped.slice(1).map((line) => line.trim()).join(' '), contWidth, false)];
      lines.push(label
        ? `${styleSpanText(`${label}:`, style)} ${rest[0] || ''}`
        : (rest[0] || ''));
      for (let d = 1; d < rest.length; d += 1) {
        if (!rest[d].trim()) continue;
        lines.push(rest[d]);
      }
    });
    if (!lines.length) continue;
    if (out.length) out.push(rule);
    out.push(...lines);
  }
  if (layout && layout.truncated > 0) {
    if (out.length) out.push(rule);
    out.push(notShown(layout.truncated));
  }
  return out;
}

// The card label's own span: open with `style.bold`, close with `style.boldOff` (never a blanket
// reset, so a caller's surrounding style survives). Kept local so this module stays pure.
function styleSpanText(text, style) {
  const open = (style && style.bold) || [];
  const close = (style && style.boldOff) || [];
  const openCodes = (Array.isArray(open) ? open : [open]).filter((c) => c !== undefined && c !== null && c !== '');
  if (!openCodes.length) return text;
  const closeCodes = (Array.isArray(close) ? close : [close]).filter((c) => c !== undefined && c !== null && c !== '');
  return `\x1b[${openCodes.join(';')}m${text}${closeCodes.length ? `\x1b[${closeCodes.join(';')}m` : ''}`;
}

/**
 * Ink's `<Text wrap="wrap">` inside the 2-column message box: every line is re-wrapped with
 * `wrapAnsi(line, boxWidth, {trim:false, hard:true})` and split on '\n' (a 170-cell card
 * line re-wraps at 169).
 */
function inkWrapLines(lines, boxWidth) {
  const out = [];
  for (const line of lines || []) {
    out.push(...wrapAnsi(String(line == null ? '' : line), boxWidth, { trim: false, hard: true }).split('\n'));
  }
  return out;
}

module.exports = { CLAUDE_TABLE, wrapCell, layoutClaudeTable, cardLines, inkWrapLines };
