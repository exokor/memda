'use strict';

// The continuous reader's
// LIVE segment is a byte-exact copy of the live xterm's active-buffer viewport rows, painted
// at the BOTTOM of the reader's own Terminal. Cell attributes must round-trip through ANSI
// the same way the archive capture path does (lib/state-sync/row-serializer.js, server-side,
// Node @xterm/headless) -- this is that same cell-walking technique, ported to a browser
// xterm.js buffer so it can run client-side with no server round trip. Pure, no DOM, no
// xterm import -- UMD like history-segments.js, callable from a real `@xterm/headless`
// Terminal in tests or a real browser xterm.js Terminal in the client.
//
// Getter conventions (cell.getFgColorMode/getFgColor/getBgColorMode/getBgColor/getWidth/
// getChars/isBold/isDim/isItalic/isUnderline/isInverse/isStrikethrough) are the SAME ones
// public/js/state-sync-cell-codec.js's canonicalCellFromXterm already reads -- checked there
// first.

(function initLiveRowsSerializer(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LiveRowsSerializer = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildLiveRowsSerializer() {
  const COLOR_MODE_DEFAULT = 0;
  const COLOR_MODE_ANSI = 0x1000000; // palette16
  const COLOR_MODE_INDEXED = 0x2000000; // palette256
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
      inverse: _bool(cell, 'isInverse'),
      strike: _bool(cell, 'isStrikethrough'),
    };
  }

  function _styleKey(style) {
    return [
      style.fgMode, style.fg, style.bgMode, style.bg,
      style.bold ? 1 : 0, style.dim ? 1 : 0, style.italic ? 1 : 0,
      style.underline ? 1 : 0, style.inverse ? 1 : 0, style.strike ? 1 : 0,
    ].join(':');
  }

  function _isDefaultStyle(style) {
    return style.fgMode === COLOR_MODE_DEFAULT && style.fg < 0 &&
      style.bgMode === COLOR_MODE_DEFAULT && style.bg < 0 &&
      !style.bold && !style.dim && !style.italic && !style.underline &&
      !style.inverse && !style.strike;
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
    if (style.inverse) params.push('7');
    if (style.strike) params.push('9');
    params.push(..._colorParams(style.fgMode, style.fg, false));
    params.push(..._colorParams(style.bgMode, style.bg, true));
    return `\x1b[0m\x1b[${params.join(';')}m`;
  }

  function _cellText(cell) {
    let text = '';
    try { text = cell && typeof cell.getChars === 'function' ? String(cell.getChars() || '') : ''; } catch { /* expected: a detached cell reads as blank */ }
    return text || ' ';
  }

  // A trailing run of default-style, empty (or width-0 placeholder) cells is trimmed --
  // "blank trailing cells trimmed". A non-default style with no text (e.g.
  // a painted-but-empty background) still counts as renderable, same rule as the archive path.
  function _lastRenderableColumn(line, cols) {
    for (let c = Math.max(0, Number(cols) || 0) - 1; c >= 0; c -= 1) {
      const cell = typeof line.getCell === 'function' ? line.getCell(c) : null;
      if (!cell) continue;
      if (_num(cell, 'getWidth', 1) === 0) continue;
      let chars = '';
      try { chars = typeof cell.getChars === 'function' ? String(cell.getChars() || '') : ''; } catch { /* expected: detached cell */ }
      if (chars) return c;
      if (!_isDefaultStyle(_cellStyle(cell))) return c;
    }
    return -1;
  }

  // One buffer line -> one self-contained ANSI string (opens with the first non-default
  // style change, resets at the end if it left the default style open). Wide chars: the
  // SECOND half of a wide char is a placeholder cell with getWidth() === 0 -- skipped so it
  // never emits a spurious extra column.
  function serializeLiveRow(line, cols) {
    if (!line || typeof line.getCell !== 'function') return '';
    const last = _lastRenderableColumn(line, cols);
    if (last < 0) return '';
    let out = '';
    let currentKey = _styleKey(_cellStyle(null));
    let currentNonDefault = false;
    for (let c = 0; c <= last; c += 1) {
      const cell = line.getCell(c);
      if (!cell) {
        if (currentNonDefault) { out += '\x1b[0m'; currentKey = _styleKey(_cellStyle(null)); currentNonDefault = false; }
        out += ' ';
        continue;
      }
      if (_num(cell, 'getWidth', 1) === 0) continue; // wide-char trailing placeholder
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

  // Serialize `rows` consecutive lines of `buffer` (an xterm IBuffer -- `.getLine`
  // is its public surface) starting at `viewportY` (defaults to `buffer.viewportY`, i.e. the
  // live pane's own current top row) into one ANSI string per row. Never throws on a
  // malformed/disposed buffer -- returns as many rows as it could read, short of `rows` only
  // when `getLine` itself answers null/undefined past the buffer's own end.
  function serializeLiveRows(buffer, opts) {
    const out = [];
    if (!buffer || typeof buffer.getLine !== 'function') return out;
    const o = opts || {};
    const viewportY = Number.isFinite(Number(o.viewportY)) ? Math.trunc(Number(o.viewportY)) : Math.trunc(Number(buffer.viewportY) || 0);
    const cols = Math.max(0, Math.trunc(Number(o.cols) || 0));
    const rows = Math.max(0, Math.trunc(Number(o.rows) || 0));
    for (let r = 0; r < rows; r += 1) {
      const line = buffer.getLine(viewportY + r);
      out.push(line ? serializeLiveRow(line, cols) : '');
    }
    return out;
  }

  return Object.freeze({
    serializeLiveRows,
    serializeLiveRow,
  });
});
