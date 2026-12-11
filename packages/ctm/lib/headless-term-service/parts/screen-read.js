'use strict';

// The VIEWPORT read.
//
// Pure over one `@xterm/headless` Terminal instance plus the per-entry OSC 8 ring (the
// `entry.oscLinks` array the mirror's OSC 8 handler appends to, lib/headless-term-service/
// parts/01-functions.js). It ships the terminal's visible grid exactly as it is drawn --
// styled runs, the caret, the terminal modes and the hyperlink targets inside the viewport --
// so a reader can draw the screen as-is instead of the server parsing it into a card.
//
// Nothing here matches a command name, a provider name or any screen phrase: the shape is the
// terminal's own, and the only decisions taken are "merge identical neighbouring cells into one
// run" and "drop trailing blank padding".

const functions1 = require('./01-functions');
// The mouse-tracking mode + SGR encoding vocabulary. This is the SAME reader the
// app's own surface state uses (`frame.surface.mouse`), so the phone's click gate and the desktop
// surface agree by construction rather than by a second parser.
const surfaceMouse = require('../../state-sync/surface-mouse');

// @xterm/headless cell colour modes (same constants lib/state-sync/row-serializer.js reads).
const COLOR_MODE_DEFAULT = 0;
const COLOR_MODE_ANSI = 0x1000000;
const COLOR_MODE_INDEXED = 0x2000000;
const COLOR_MODE_RGB = 0x3000000;

// Style-run attribute bits: 1 bold, 2 dim, 4 italic, 8 underline, 16 inverse,
// 32 invisible, 64 strikethrough.
const ATTR_BOLD = 1;
const ATTR_DIM = 2;
const ATTR_ITALIC = 4;
const ATTR_UNDERLINE = 8;
const ATTR_INVERSE = 16;
const ATTR_INVISIBLE = 32;
const ATTR_STRIKETHROUGH = 64;

function _bool(cell, name) {
  try {
    return !!(cell && typeof cell[name] === 'function' && cell[name]());
  } catch {
    // HANDLE: a third-party (@xterm/headless) attribute accessor that throws means "attribute not
    // set" -- the read is best-effort and the cell is still described, just without this bit.
    return false;
  }
}

function _num(cell, name, fallback) {
  try {
    if (!cell || typeof cell[name] !== 'function') return fallback;
    const value = Number(cell[name]());
    return Number.isFinite(value) ? value : fallback;
  } catch {
    // HANDLE: a numeric accessor that throws (or yields a non-finite value) degrades to the
    // caller's declared fallback -- one unreadable cell field never fails the whole viewport read.
    return fallback;
  }
}

function _attrs(cell) {
  let attrs = 0;
  if (_bool(cell, 'isBold')) attrs |= ATTR_BOLD;
  if (_bool(cell, 'isDim')) attrs |= ATTR_DIM;
  if (_bool(cell, 'isItalic')) attrs |= ATTR_ITALIC;
  if (_bool(cell, 'isUnderline')) attrs |= ATTR_UNDERLINE;
  if (_bool(cell, 'isInverse')) attrs |= ATTR_INVERSE;
  if (_bool(cell, 'isInvisible')) attrs |= ATTR_INVISIBLE;
  if (_bool(cell, 'isStrikethrough')) attrs |= ATTR_STRIKETHROUGH;
  return attrs;
}

function _hex2(n) {
  return (n & 0xff).toString(16).padStart(2, '0');
}

// null (default) | 0..255 (palette index) | '#rrggbb' (true colour).
function _color(cell, which) {
  const mode = _num(cell, which === 'fg' ? 'getFgColorMode' : 'getBgColorMode', COLOR_MODE_DEFAULT);
  if (mode === COLOR_MODE_DEFAULT) return null;
  const value = _num(cell, which === 'fg' ? 'getFgColor' : 'getBgColor', -1);
  if (!Number.isFinite(value) || value < 0) return null;
  if (mode === COLOR_MODE_RGB) {
    const v = value >>> 0;
    return `#${_hex2((v >> 16) & 0xff)}${_hex2((v >> 8) & 0xff)}${_hex2(v & 0xff)}`;
  }
  if (mode === COLOR_MODE_ANSI) return value & 0x0f;
  if (mode === COLOR_MODE_INDEXED) return Math.min(255, value & 0xff);
  return null;
}

function _isDefaultRun(run) {
  return run[1] === 0 && run[2] === null && run[3] === null;
}

// One viewport row -> an array of [text, attrs, fg, bg] runs. Adjacent cells with identical
// style merge into one run; a width-0 cell (the tail of a wide glyph) contributes nothing, so a
// width-2 character is written once; trailing default-styled blanks are dropped.
function _rowRuns(line, cols) {
  const runs = [];
  if (!line || typeof line.getCell !== 'function') return runs;
  // xterm's getCell() allocates a fresh cell per call; reuse one instance for the whole scan
  // (same contract lib/state-sync/row-serializer.js relies on). Fields must be read before the
  // next getCell() call mutates it.
  let holder = null;
  for (let column = 0; column < cols; column += 1) {
    const cell = holder ? line.getCell(column, holder) : line.getCell(column);
    if (cell && !holder) holder = cell;
    if (!cell) continue;
    if (_num(cell, 'getWidth', 1) === 0) continue;
    let text = '';
    try {
      text = typeof cell.getChars === 'function' ? String(cell.getChars() || '') : '';
    } catch {
      // HANDLE: an unreadable glyph is drawn as the blank cell the loop already substitutes for
      // empty text below, so the run boundaries stay aligned to the grid rather than shifting.
      text = '';
    }
    if (!text) text = ' ';
    const attrs = _attrs(cell);
    const fg = _color(cell, 'fg');
    const bg = _color(cell, 'bg');
    const last = runs.length ? runs[runs.length - 1] : null;
    if (last && last[1] === attrs && last[2] === fg && last[3] === bg) last[0] += text;
    else runs.push([text, attrs, fg, bg]);
  }
  while (runs.length) {
    const last = runs[runs.length - 1];
    if (!_isDefaultRun(last)) break;
    const trimmed = last[0].replace(/\s+$/, '');
    if (trimmed) { last[0] = trimmed; break; }
    runs.pop();
  }
  return runs;
}

function _caret(term, buf) {
  let visible = true;
  try {
    const service = term && term._core && term._core.coreService;
    if (service && typeof service.isCursorHidden === 'boolean') visible = !service.isCursorHidden;
  } catch {
    // HANDLE: `_core.coreService` is an xterm private; if it is absent or throws, the caret is
    // reported as drawn (the safe, non-hiding default) rather than failing the whole read.
    visible = true;
  }
  return {
    x: Math.max(0, Number(buf && buf.cursorX) || 0),
    y: Math.max(0, Number(buf && buf.cursorY) || 0),
    visible,
  };
}

// The ring entries whose absolute screen row falls inside this viewport, re-based to viewport rows.
// Entries are tagged with the buffer they were recorded in (lib/headless-term-service/parts/
// 01-functions.js); only the entries belonging to the buffer being read are returned, so a target drawn
// on the normal screen is not reported while the alternate screen is shown, and vice versa.
function _viewportOscLinks(entry, viewportY, rows, bufferType) {
  const ring = entry && Array.isArray(entry.oscLinks) ? entry.oscLinks : [];
  const links = [];
  for (const item of ring) {
    if (item && item.buffer && item.buffer !== bufferType) continue;
    const absRow = Number(item && item.absRow);
    if (!Number.isFinite(absRow)) continue;
    if (absRow < viewportY || absRow >= viewportY + rows) continue;
    const uri = String((item && item.uri) || '');
    if (!uri) continue;
    links.push({ uri, row: absRow - viewportY });
  }
  return links;
}

// The app's mouse-tracking mode, read through lib/state-sync/surface-mouse.js --
// the one place the app already derives `surface.mouse` from the mirror's own parsed modes.
//
//   tracking  none | x10 | vt200 | drag | any          (xterm's own `IModes.mouseTrackingMode`)
//   encoding  x10 | utf8 | sgr | urxvt | sgr-pixels   (the wire spelling of xterm's internal
//                                                       `CoreMouseEncoding`; xterm's `DEFAULT`
//                                                       encoder is reported as `x10`, its documented
//                                                       Fallback -- see surface-mouse.js's
//                                                       XTERM_ENCODING_TO_WIRE map)
//
// `urxvt` is listed for completeness of the vocabulary but is NOT observable through a headless mirror:
// xterm rejects `?1015h` ("DECSET 1015 not supported"), so a mirror never enters that encoder. Neither
// real CLI sends it either, so it cannot mislead the phone.
//
// The phone clicks only when `encoding === 'sgr'`. Both reads are fail-closed inside the
// helper: a private-layout change yields { tracking: 'none', encoding: 'x10' } rather than throwing.
// @xterm/headless exposes no buffer-level mouse encoding, so the helper reads the encoding through
// the same private accessor (`_core.coreMouseService.activeEncoding`) the browser client uses; a
// headless Terminal fed `ESC[?1000h ESC[?1006h` reports tracking `vt200` / encoding `sgr`, and an
// untouched mirror reports `none` / `x10`. A raw CSI handler is therefore NOT needed to observe the
// modes here, so none is registered.
function _mouseModes(term) {
  return {
    tracking: surfaceMouse.mouseTrackingOfTerm(term),
    encoding: surfaceMouse.mouseEncodingOfTerm(term),
  };
}

/**
 * Read one terminal's visible viewport.
 * @param {{term: import('@xterm/headless').Terminal, oscLinks?: Array<{uri: string, absRow: number}>}} entry
 * @returns {null | {cols:number,rows:number,buffer:'normal'|'alternate',
 *   cursor:{x:number,y:number,visible:boolean},
 *   modes:{bracketedPaste:boolean,appCursor:boolean,
 *          mouse:{tracking:'none'|'x10'|'vt200'|'drag'|'any',
 *                 encoding:'x10'|'utf8'|'sgr'|'urxvt'|'sgr-pixels'}},
 *   lines:Array<Array<[string,number,null|number|string,null|number|string]>>,
 *   wrapped:boolean[], oscLinks:Array<{uri:string,row:number}>, fingerprint:string}}
 */
function readScreen(entry) {
  const term = entry && entry.term;
  if (!term || !term.buffer || !term.buffer.active) return null;
  const buf = term.buffer.active;
  const cols = Math.max(0, Number(term.cols) || 0);
  const rows = Math.max(0, Number(term.rows) || 0);
  const viewportY = Math.max(0, Number(buf.viewportY) || 0);
  const bufferType = buf.type === 'alternate' ? 'alternate' : 'normal';
  const lines = [];
  const wrapped = [];
  for (let i = 0; i < rows; i += 1) {
    const line = typeof buf.getLine === 'function' ? buf.getLine(viewportY + i) : null;
    lines.push(_rowRuns(line, cols));
    wrapped.push(!!(line && line.isWrapped));
  }
  return {
    cols,
    rows,
    buffer: bufferType,
    cursor: _caret(term, buf),
    modes: {
      bracketedPaste: !!(term.modes && term.modes.bracketedPasteMode),
      appCursor: !!(term.modes && term.modes.applicationCursorKeysMode),
      mouse: _mouseModes(term),
    },
    lines,
    wrapped,
    oscLinks: _viewportOscLinks(entry, viewportY, rows, bufferType),
    fingerprint: functions1.viewportFingerprint(term),
  };
}

module.exports = {
  readScreen,
  _internal: {
    COLOR_MODE_DEFAULT,
    COLOR_MODE_ANSI,
    COLOR_MODE_INDEXED,
    COLOR_MODE_RGB,
    ATTR_BOLD,
    ATTR_DIM,
    ATTR_ITALIC,
    ATTR_UNDERLINE,
    ATTR_INVERSE,
    ATTR_INVISIBLE,
    ATTR_STRIKETHROUGH,
    _rowRuns,
    _attrs,
    _color,
  },
};
