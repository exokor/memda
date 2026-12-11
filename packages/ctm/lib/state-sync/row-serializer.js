'use strict';

const crypto = require('node:crypto');
const cellCodec = require('../../public/js/state-sync-cell-codec');

// Serialize one xterm buffer line into self-contained ANSI for state-sync rows.
// @xterm/addon-serialize is still used for full snapshots, but its per-row
// range mode can omit palette foreground/background attributes from live rows.
// Option B rewrites rows independently, so we serialize directly from cell attrs.

const COLOR_MODE_DEFAULT = 0;
const COLOR_MODE_ANSI = 0x1000000;
const COLOR_MODE_INDEXED = 0x2000000;
const COLOR_MODE_RGB = 0x3000000;

function _bool(cell, name) {
  try { return !!(cell && typeof cell[name] === 'function' && cell[name]()); } catch { return false; }
}

function _num(cell, name, fallback) {
  try {
    if (!cell || typeof cell[name] !== 'function') return fallback;
    const value = Number(cell[name]());
    return Number.isFinite(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function _cellStyle(cell) {
  const fgMode = _num(cell, 'getFgColorMode', COLOR_MODE_DEFAULT);
  const bgMode = _num(cell, 'getBgColorMode', COLOR_MODE_DEFAULT);
  return {
    fgMode,
    fg: fgMode === COLOR_MODE_DEFAULT ? -1 : _num(cell, 'getFgColor', -1),
    bgMode,
    bg: bgMode === COLOR_MODE_DEFAULT ? -1 : _num(cell, 'getBgColor', -1),
    bold: _bool(cell, 'isBold'),
    dim: _bool(cell, 'isDim'),
    italic: _bool(cell, 'isItalic'),
    underline: _bool(cell, 'isUnderline'),
    blink: _bool(cell, 'isBlink'),
    inverse: _bool(cell, 'isInverse'),
    invisible: _bool(cell, 'isInvisible'),
    strike: _bool(cell, 'isStrikethrough'),
  };
}

function _styleKey(style) {
  return [
    style.fgMode, style.fg, style.bgMode, style.bg,
    style.bold ? 1 : 0,
    style.dim ? 1 : 0,
    style.italic ? 1 : 0,
    style.underline ? 1 : 0,
    style.blink ? 1 : 0,
    style.inverse ? 1 : 0,
    style.invisible ? 1 : 0,
    style.strike ? 1 : 0,
  ].join(':');
}

function _isDefaultStyle(style) {
  return style.fgMode === COLOR_MODE_DEFAULT && style.fg < 0 &&
    style.bgMode === COLOR_MODE_DEFAULT && style.bg < 0 &&
    !style.bold && !style.dim && !style.italic && !style.underline &&
    !style.blink && !style.inverse && !style.invisible && !style.strike;
}

function _colorParams(mode, color, background) {
  if (mode === COLOR_MODE_ANSI) {
    const n = Number(color);
    if (n >= 0 && n <= 7) return [String((background ? 40 : 30) + n)];
    if (n >= 8 && n <= 15) return [String((background ? 100 : 90) + (n - 8))];
    return [];
  }
  if (mode === COLOR_MODE_INDEXED) {
    const n = Math.max(0, Math.min(255, Number(color) || 0));
    return background ? ['48', '5', String(n)] : ['38', '5', String(n)];
  }
  if (mode === COLOR_MODE_RGB) {
    const rgb = Math.max(0, Number(color) || 0);
    const r = (rgb >> 16) & 0xff;
    const g = (rgb >> 8) & 0xff;
    const b = rgb & 0xff;
    return background ? ['48', '2', String(r), String(g), String(b)] : ['38', '2', String(r), String(g), String(b)];
  }
  return [];
}

function _styleSgr(style) {
  if (_isDefaultStyle(style)) return '\x1b[0m';
  const params = [];
  if (style.bold) params.push('1');
  if (style.dim) params.push('2');
  if (style.italic) params.push('3');
  if (style.underline) params.push('4');
  if (style.blink) params.push('5');
  if (style.inverse) params.push('7');
  if (style.invisible) params.push('8');
  if (style.strike) params.push('9');
  params.push(..._colorParams(style.fgMode, style.fg, false));
  params.push(..._colorParams(style.bgMode, style.bg, true));
  return `\x1b[0m\x1b[${params.join(';')}m`;
}

function _cellText(cell) {
  let text = '';
  try { text = cell && typeof cell.getChars === 'function' ? String(cell.getChars() || '') : ''; } catch {}
  return text || ' ';
}

// Perf (WP-1B hot-path finding): `line.getCell(x)` allocates a fresh cell object on every
// call in @xterm/headless -- calling it once per column, twice per row (once in the
// reverse trim scan below, once in the forward serialize loop), is the dominant cost of
// serializeRow() (most of it spent building throwaway cell objects and computing full style
// for cells that turn out irrelevant).
// `line.getCell(x, reuseCell)` is part of xterm.js's public IBufferLine contract
// (confirmed on the pinned @xterm/headless@6.0.0: xterm's own internal
// BufferLineApiView#getCell mutates and returns the passed cell instead of allocating)
// and is semantically identical to the no-reuse form -- same field values, no new
// object. `_reuseCellHolder()` lazily captures ONE cell instance per serializeRow() call
// (the first getCell() we happen to make) and every subsequent getCell() reuses it.
function _reuseCellHolder() {
  return { cell: null };
}

// Cheap accessor. `holder.cell` starts null (nothing to reuse yet); once a real cell
// object exists, every future call passes it back in to avoid another allocation.
// getCell() itself decides in/out-of-range (returns undefined out of range) -- the
// holder's stale content from a prior column is never read when that happens, only the
// return value is, so an out-of-range call can never leak stale data into the caller.
function _getCellReusing(line, c, holder) {
  if (!line || typeof line.getCell !== 'function') return null;
  const got = holder.cell ? line.getCell(c, holder.cell) : line.getCell(c);
  if (!holder.cell && got) holder.cell = got;
  return got || null;
}

function _lastRenderableColumn(line, cols, holder) {
  for (let c = Math.max(0, Number(cols) || 0) - 1; c >= 0; c -= 1) {
    const cell = _getCellReusing(line, c, holder);
    if (!cell) continue;
    const width = _num(cell, 'getWidth', 1);
    if (width === 0) continue;
    let chars = '';
    try { chars = typeof cell.getChars === 'function' ? String(cell.getChars() || '') : ''; } catch {}
    // Cheap check first: a cell with real text always counts as renderable, so skip the
    // 12-accessor _cellStyle() computation entirely for the common case. Only cells with
    // NO text need the (more expensive) full-style check, because a trailing cell with no
    // text but a non-default style (e.g. a painted-but-empty background) still counts --
    // same outcome as the original unconditional `chars || !_isDefaultStyle(style)`, just
    // short-circuited.
    if (chars) return c;
    const style = _cellStyle(cell);
    if (!_isDefaultStyle(style)) return c;
  }
  return -1;
}

function serializeRow(line, cols) {
  if (!line || typeof line.getCell !== 'function') return '';
  const holder = _reuseCellHolder();
  const last = _lastRenderableColumn(line, cols, holder);
  if (last < 0) return '';

  let out = '';
  let currentKey = _styleKey(_cellStyle(null));
  let currentNonDefault = false;

  for (let c = 0; c <= last; c += 1) {
    const cell = _getCellReusing(line, c, holder);
    if (!cell) {
      if (currentNonDefault) {
        out += '\x1b[0m';
        currentKey = _styleKey(_cellStyle(null));
        currentNonDefault = false;
      }
      out += ' ';
      continue;
    }
    if (_num(cell, 'getWidth', 1) === 0) continue;
    const style = _cellStyle(cell);
    const key = _styleKey(style);
    if (key !== currentKey) {
      out += _styleSgr(style);
      currentKey = key;
      currentNonDefault = !_isDefaultStyle(style);
    }
    out += _cellText(cell);
  }

  if (currentNonDefault) out += '\x1b[0m';
  return out;
}

function canonicalizeRow(line, cols) {
  const width = Math.max(0, Number(cols) || 0);
  const cells = new Array(width);
  const lastRenderableColumn = _lastRenderableColumn(line, width, _reuseCellHolder());
  const holder = _reuseCellHolder();
  for (let column = 0; column < width; column += 1) {
    const canonical = cellCodec.canonicalCellFromXterm(_getCellReusing(line, column, holder));
    // ANSI has no operation for preserving an untouched empty cell while moving
    // through it to paint a later column. serializeRow() must write a literal
    // space for every width-bearing empty cell inside its rendered span, and
    // xterm stores that replayed cell as " ". Hash the replayable form so the
    // server's authoritative digest describes the terminal the row ANSI creates.
    if (column <= lastRenderableColumn && canonical[0] === '' && canonical[1] !== 0) {
      canonical[0] = ' ';
    }
    cells[column] = canonical;
  }
  return cells;
}

function digestCanonicalRowSync(cells) {
  return crypto.createHash('sha256').update(cellCodec.encodeCanonicalRow(cells)).digest('hex');
}

function serializeRowState(line, cols) {
  const cells = canonicalizeRow(line, cols);
  return {
    ansi: serializeRow(line, cols),
    cells,
    digest: digestCanonicalRowSync(cells),
  };
}

// WRAPPED ROWS. xterm sets IBufferLine.isWrapped
// only when a print overflows the previous row, and the painter's EL2 clears it, so a wrapped row's
// ANSI re-creates the overflow itself: CUU to the predecessor, CHA to its last glyph, reprint that glyph
// with its exact style (a no-op for cells, leaving the cursor wrap-pending), then the row body overflows
// onto the row. The prefix uses only CUU/CHA/SGR (never CUP) and always has the shape
//   ESC[A ESC[<n>G (SGR)* <glyph, no ESC> ESC[0m
// so stripWrapPrefix can remove exactly it. serializeRow output never starts with ESC[A.
const WRAP_PREFIX_RE = /^\x1b\[A\x1b\[\d+G(?:\x1b\[[0-9;]*m)*[^\x1b]+\x1b\[0m/;
const WRAP_RESTORE_RE = /\x1b\[0m\x1b\[A\x1b\[\d+G\x1b\[X$/;
const WRAP_EMPTY_BODY = ' \b\x1b[X';

function _wrapGlyph(prevLine, cols) {
  let c = cols - 1;
  let cell = prevLine.getCell(c);
  if (cell && _num(cell, 'getWidth', 1) === 0 && c > 0) { c -= 1; cell = prevLine.getCell(c); } // wide-glyph tail
  const chars = cell ? _cellText(cell) : ' ';
  const style = _cellStyle(cell);
  const emptyCell = !cell || (!(typeof cell.getChars === 'function' && cell.getChars()) && _isDefaultStyle(style));
  return { col: c, chars, sgr: _styleSgr(style), emptyCell };
}

function wrapRowAnsi(prevLine, cols, body) {
  const text = body == null ? '' : String(body);
  const width = Math.floor(Number(cols) || 0);
  if (!prevLine || typeof prevLine.getCell !== 'function' || width < 1) return text;
  const g = _wrapGlyph(prevLine, width);
  const sgr = g.emptyCell ? '\x1b[0m' : g.sgr;
  let out = `\x1b[A\x1b[${g.col + 1}G${sgr}${g.chars}\x1b[0m${text || WRAP_EMPTY_BODY}`;
  // The filler space printed to force the overflow must not stay in the predecessor's empty cell.
  if (g.emptyCell) out += `\x1b[0m\x1b[A\x1b[${width}G\x1b[X`;
  return out;
}

function stripWrapPrefix(rowAnsi) {
  const row = rowAnsi == null ? '' : String(rowAnsi);
  const m = WRAP_PREFIX_RE.exec(row);
  if (!m) return row;
  let rest = row.slice(m[0].length).replace(WRAP_RESTORE_RE, '');
  if (rest === WRAP_EMPTY_BODY) rest = '';
  return rest;
}

module.exports = {
  serializeRow,
  wrapRowAnsi,
  stripWrapPrefix,
  serializeRowState,
  canonicalizeRow,
  digestCanonicalRowSync,
  ROW_DIGEST_ALGORITHM: cellCodec.ROW_DIGEST_ALGORITHM,
  _internal: {
    COLOR_MODE_DEFAULT,
    COLOR_MODE_ANSI,
    COLOR_MODE_INDEXED,
    COLOR_MODE_RGB,
    _colorParams,
  },
};
