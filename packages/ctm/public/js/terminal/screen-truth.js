'use strict';

// screen-truth.js — a pure, read-only sampler of the visible pane.
// OBSERVE ONLY: reads what the visible pane ACTUALLY shows and reports flat scalars; it changes no
// delivery, gate, renderer, overlay or timer beyond its own bounded sample, and never heals (no renderer
// re-create, no reload, no refresh loop). The ONE `term.refresh()` below is the render-service handoff
// — it lands the sample in the same task as a draw, which is what makes a sample
// possible at all on a paused/re-created renderer (xterm.js #6239/#6240). Nothing leaves the page
// but FNV-1a 32-bit hex hashes and lengths — never key text, screen text or pixels. One sample at a
// time per caller, <= SAMPLE_CELLS cells of one REGION (`{row, startCol, count}`, cursor-derived by
// default), resolving within SAMPLE_TIMEOUT_MS; every `term._core` read is guarded and reports `false`/
// `-1`/`''` when unreadable, so nothing here throws into the caller (recorder, WS switch, server). UMD:
// `module.exports` under node (the unit tests), `window.CTMScreenTruth` in the page.
// the recorder's "did the renderer draw it?" proof is the renderer's OWN MODEL —
// the cells the last draw was built from — never a GPU readback. It costs no GL call, works on a paused
// renderer, and cannot be confused by a cleared drawing buffer (with `preserveDrawingBuffer:false` a
// no-dirty frame issues no draw and `readPixels` returns an undefined buffer — why the pixel path below
// is probe-only and informational).
(function initScreenTruth(root) {
  var SAMPLE_TIMEOUT_MS = 500;    // A sample resolves within 500 ms ('none' on timeout)
  var SAMPLE_CELLS = 16;          // Read <=16x1 cells around the cursor
  var PROBE_SAMPLE_GAP_MS = 1000; // The live probe takes two samples 1000 ms apart
  var RAF_DEADLINE_MS = 500;      // RafAlive = a requestAnimationFrame fired within 500 ms
  var MAX_ANCESTORS = 64;         // the hidden-walk is bounded; a deeper tree reports the last read
  var FNV_OFFSET = 0x811c9dc5;
  var FNV_PRIME = 0x01000193;
  // The WebGL render model's per-cell stride, cited from the vendored addon
  // (`addon-webgl-0.19.0-ctm.js`: `var ke=4...cells=new Uint32Array(cols*rows*ke)`): one Uint32 per cell per field, laid out `[codepoint(+flags), bg, fg, ext]` at `(row*cols+col)*ke`.
  var MODEL_INDICIES_PER_CELL = 4;
  var _probeRafSlot = {};         // rafAlive's own slot: the frame is requested through requestOwnerFrame (core/frame-slot.js), never a bare rAF
  function _win() { return (typeof window !== 'undefined' && window) ? window : null; }
  function _doc() { return (typeof document !== 'undefined' && document) ? document : null; }
  function _now() { return Date.now(); }

  // FNV-1a 32-bit over ONE CELL BLOCK of the region's single `readPixels`: a rectangle of device pixels walked scanline by scanline. Consumed here, never stored or sent.
  function _fnv1aBlock(bytes, stridePx, rows, fromX, toX) {
    var hash = FNV_OFFSET >>> 0;
    var stride = Math.max(1, _intOr(stridePx, 1));
    var rowCount = Math.max(0, _intOr(rows, 0));
    var x0 = Math.max(0, _intOr(fromX, 0));
    var x1 = Math.max(x0, _intOr(toX, 0));
    var limit = bytes.length;
    for (var r = 0; r < rowCount; r += 1) {
      var from = (r * stride + x0) * 4;
      var to = Math.min(limit, (r * stride + x1) * 4);
      for (var i = from; i < to; i += 1) {
        hash = (hash ^ (bytes[i] & 0xff)) >>> 0;
        hash = Math.imul(hash, FNV_PRIME) >>> 0;
      }
    }
    return ('00000000' + hash.toString(16)).slice(-8);
  }

  // FNV-1a 32-bit over text, one byte per half of each UTF-16 code unit so the digest is stable
  // for the BMP and never depends on a locale-aware encoder.
  function _fnv1aText(text) {
    var str = String(text == null ? '' : text);
    var hash = FNV_OFFSET >>> 0;
    for (var i = 0; i < str.length; i += 1) {
      var code = str.charCodeAt(i);
      hash = (hash ^ (code & 0xff)) >>> 0;
      hash = Math.imul(hash, FNV_PRIME) >>> 0;
      hash = (hash ^ ((code >>> 8) & 0xff)) >>> 0;
      hash = Math.imul(hash, FNV_PRIME) >>> 0;
    }
    return ('00000000' + hash.toString(16)).slice(-8);
  }

  function _text(value) { return typeof value === 'string' ? value : (value == null ? '' : String(value)); }

  function _intOr(value, fallback) {
    var num = Number(value);
    return Number.isFinite(num) ? Math.trunc(num) : fallback;
  }

  function _state() {
    var win = _win();
    if (win && win._ctmState) return win._ctmState;
    // `state` is index.html's global lexical binding (`const state = window._ctmState = {...}`);
    // typeof never throws for it once its script has run, and it is simply undeclared before then.
    return (typeof state !== 'undefined') ? state : null;
  }

  function _sessionById(id) {
    var st = _state();
    if (!st || !id || !st.sessions || typeof st.sessions.get !== 'function') return null;
    return st.sessions.get(id) || null;
  }

  function _termOf(s) {
    try {
      return (s && s.term) || null;
    } catch (_) {
      /* expected: a malformed session entry must never throw into a probe */
      return null;
    }
  }

  function _renderService(term) {
    try {
      return (term && term._core && term._core._renderService) || null;
    } catch (_) {
      /* expected: `_core`/`_renderService` are xterm.js private internals — an upgrade can throw here */
      return null;
    }
  }

  function _hasRenderer(rs) {
    try {
      return !!(rs && rs._renderer && rs._renderer.value != null);
    } catch (_) {
      /* expected: the renderer holder is a private MutableDisposable; unreadable reads as "none" */
      return false;
    }
  }

  function _cellDims(term) {
    try {
      var cell = term && term._core && term._core._renderService
        && term._core._renderService.dimensions && term._core._renderService.dimensions.css
        && term._core._renderService.dimensions.css.cell;
      var width = Number(cell && cell.width);
      var height = Number(cell && cell.height);
      return { width: width > 0 ? width : 0, height: height > 0 ? height : 0 };
    } catch (_) {
      /* expected: render metrics are private and may be missing before the first paint */
      return { width: 0, height: 0 };
    }
  }

  function _rect(el) {
    try {
      if (!el || typeof el.getBoundingClientRect !== 'function') return null;
      var rect = el.getBoundingClientRect();
      if (!rect) return null;
      var width = Number(rect.width);
      var height = Number(rect.height);
      var left = Number(rect.left);
      var top = Number(rect.top);
      if (![width, height, left, top].every(function (value) { return Number.isFinite(value); })) return null;
      return { left: left, top: top, width: width, height: height };
    } catch (_) {
      /* expected: geometry reads are best-effort; a detached element reads as "unreadable" */
      return null;
    }
  }

  // The cursor cell, viewport-relative (buffer.active's own cursor row/col).
  function _cursor(term) {
    var out = { x: 0, y: 0 };
    try {
      var active = term && term.buffer && term.buffer.active;
      if (!active) return out;
      out.x = Math.max(0, _intOr(active.cursorX, 0));
      out.y = Math.max(0, _intOr(active.cursorY, 0));
    } catch (_) {
      /* expected: buffer internals unreadable -> the top-left cell stands in, never a throw */
    }
    return out;
  }

  // A sample reads a REGION `{row, startCol, count}` of viewport cells — with none
  // given, the cursor's own (`row = cursorY`, `startCol = cursorX`, `count = cols - cursorX`), clamped
  // into the pane so both reads of a pair always cover the SAME real columns.
  function _clampRegion(term, cursor, region) {
    var cols = 1;
    var rows = 1;
    try {
      cols = Math.max(1, _intOr(term && term.cols, 1));
      rows = Math.max(1, _intOr(term && term.rows, 1));
    } catch (_) {
      /* expected: unreadable pane metrics fall back to a single-cell region, never a throw */
    }
    var row = (region && region.row != null) ? _intOr(region.row, 0) : _intOr(cursor && cursor.y, 0);
    var startCol = (region && region.startCol != null) ? _intOr(region.startCol, 0) : _intOr(cursor && cursor.x, 0);
    var count = (region && region.count != null) ? _intOr(region.count, 0) : Math.min(SAMPLE_CELLS, cols - startCol);
    row = Math.max(0, Math.min(rows - 1, row));
    startCol = Math.max(0, Math.min(cols - 1, startCol));
    count = Math.max(0, Math.min(count, Math.min(SAMPLE_CELLS, cols - startCol)));
    return { row: row, startCol: startCol, count: count };
  }

  function _canvasList(term) {
    var el = null;
    try { el = (term && term.element) || null; } catch (_) { /* expected: a detached term.element reads as "no canvases" */ el = null; }
    if (!el || typeof el.querySelectorAll !== 'function') return null;
    try {
      var found = el.querySelectorAll('canvas');
      var list = [];
      for (var i = 0; i < found.length; i += 1) list.push(found[i]);
      return list;
    } catch (_) {
      /* expected: a malformed element cannot be enumerated; the caller reports -1 */
      return null;
    }
  }

  // (blocking): NEVER call `getContext` on a page canvas — with no context it CREATES one, claiming
  // that canvas and spending a WebGL context, which can evict ANOTHER terminal's (the class this
  // probe diagnoses). Read the addon's OWN context: `addon-webgl-0.19.0-ctm.js` sets `this._gl = this._canvas.getContext("webgl2", d)`, held as `session._webglAddon` (public/index.html:10795).
  function _glOf(holder) {
    try {
      var gl = holder && holder._gl;
      return (gl && typeof gl.readPixels === 'function') ? gl : null;
    } catch (_) {
      /* expected: an unreadable addon field reads as "no context" — never a throw, never a getContext */
      return null;
    }
  }

  function _hasAddon(s) {
    try { return !!(s && s._webglAddon); } catch (_) {
      /* expected: an unreadable addon reference reads as "no addon", never a throw */
      return false;
    }
  }

  function _addonGl(s) {
    var addon = null;
    try { addon = (s && s._webglAddon) || null; } catch (_) { /* expected: a malformed session entry has no addon */ addon = null; }
    if (!addon) return null;
    var gl = _glOf(addon);
    if (gl) return gl;
    var renderer = null;
    try { renderer = addon._renderer || null; } catch (_) { /* expected: the renderer holder is private; unreadable reads as "none" */ renderer = null; }
    gl = _glOf(renderer);
    if (gl) return gl;
    try { return _glOf(renderer && renderer._glyphRenderer) || null; } catch (_) {
      /* expected: the glyph renderer is private too; unreadable reads as "none" */
      return null;
    }
  }

  function _glCanvas(gl, fallback) {
    var canvas = null;
    try { canvas = (gl && gl.canvas) || null; } catch (_) { /* expected: a lost context can refuse its canvas; the DOM canvas stands in */ canvas = null; }
    return canvas || fallback || null;
  }

  function _isContextLost(gl) {
    try {
      return typeof gl.isContextLost === 'function' ? gl.isContextLost() === true : false;
    } catch (_) {
      /* expected: a lost context can throw out of isContextLost(); treat it as not-lost */
      return false;
    }
  }

  function _isHidden(el, doc, win) {
    var getStyle = (win && typeof win.getComputedStyle === 'function')
      ? win.getComputedStyle.bind(win)
      : (doc && doc.defaultView && typeof doc.defaultView.getComputedStyle === 'function'
        ? doc.defaultView.getComputedStyle.bind(doc.defaultView)
        : null);
    if (!getStyle || !el) return false;
    var node = el;
    for (var depth = 0; node && depth < MAX_ANCESTORS; depth += 1) {
      try {
        var style = getStyle(node);
        if (style) {
          if (style.display === 'none') return true;
          if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;
          var opacity = Number(style.opacity);
          if (Number.isFinite(opacity) && opacity === 0) return true;
        }
      } catch (_) {
        /* expected: a computed-style read can throw for a detached node; that level is skipped */
      }
      node = node.parentElement || null;
    }
    return false;
  }

  function _emptyProbe() {
    return {
      rendererMode: '', hasRenderer: false, renderPaused: false, webglAddon: false,
      glCanvases: -1, glLost: -1, canvasW: -1, canvasH: -1, screenW: -1, screenH: -1,
      elementConnected: false, xtermsInContainer: -1,
      occluded: false, topTag: '', topClass: '',
      hidden: false, historyReader: false, docHidden: false, activeTab: false,
      cursorX: 0, cursorY: 0, cols: -1, rows: -1,
    };
  }

  // The synchronous read of the pane's visible truth. Flat scalars only, hashes not text.
  function probe(s, id) {
    var out = _emptyProbe();
    var doc = _doc();
    var win = _win();
    var term = _termOf(s);
    if (!term) return out;
    out.rendererMode = _text(s && s._rendererMode);
    out.webglAddon = _hasAddon(s);
    out.cols = _intOr(term.cols, -1);
    out.rows = _intOr(term.rows, -1);
    var rs = _renderService(term);
    out.hasRenderer = _hasRenderer(rs);
    out.renderPaused = !!(rs && rs._isPaused === true);

    // `glCanvases` is a DOM census of the pane's canvas elements — it never calls getContext (see
    // _glOf above). `glLost` and the canvas size come from the addon's own context.
    var canvases = _canvasList(term);
    if (canvases) out.glCanvases = canvases.length;
    var gl = _addonGl(s);
    if (gl) {
      out.glLost = _isContextLost(gl) ? 1 : 0;
      var glCanvas = _glCanvas(gl, canvases && canvases.length ? canvases[0] : null);
      if (glCanvas) {
        out.canvasW = _intOr(glCanvas.width, -1);
        out.canvasH = _intOr(glCanvas.height, -1);
      }
    }

    var element = null;
    try { element = (term && term.element) || null; } catch (_) { /* expected: a detached term.element reads as disconnected */ element = null; }
    out.elementConnected = !!(element && element.isConnected === true);
    var screen = null;
    try {
      screen = (element && typeof element.querySelector === 'function') ? element.querySelector('.xterm-screen') : null;
    } catch (_) {
      /* expected: a malformed element cannot be queried; the screen size stays -1 */
      screen = null;
    }
    var screenRect = _rect(screen);
    if (screenRect) {
      out.screenW = Math.round(screenRect.width);
      out.screenH = Math.round(screenRect.height);
    }

    var container = null;
    try { container = (s && s.container) || null; } catch (_) { /* expected: a container-less session reports -1 xterms */ container = null; }
    if (container && typeof container.querySelectorAll === 'function') {
      try { out.xtermsInContainer = container.querySelectorAll('.xterm').length; } catch (_) {
        /* expected: a malformed container cannot be enumerated; the count stays -1 */
        out.xtermsInContainer = -1;
      }
    }

    var cursor = _cursor(term);
    out.cursorX = cursor.x;
    out.cursorY = cursor.y;

    // Occlusion is ONE hit-test at the cursor cell centre: an occluded cell reads true only when
    // something else sits on top. An unanswerable hit-test is NOT proof of occlusion, so it reads false.
    if (element && doc && typeof doc.elementFromPoint === 'function') {
      var cell = _cellDims(term);
      var base = screenRect || _rect(element) || { left: 0, top: 0, width: 0, height: 0 };
      var cellW = cell.width > 0 ? cell.width : (Number(term.cols) > 0 ? base.width / Number(term.cols) : 0);
      var cellH = cell.height > 0 ? cell.height : (Number(term.rows) > 0 ? base.height / Number(term.rows) : 0);
      var pointX = base.left + (cursor.x + 0.5) * cellW;
      var pointY = base.top + (cursor.y + 0.5) * cellH;
      if (Number.isFinite(pointX) && Number.isFinite(pointY)) {
        var top = null;
        try { top = doc.elementFromPoint(pointX, pointY); } catch (_) {
          /* expected: elementFromPoint can throw for a non-finite point; the pane then reads unoccluded */
          top = null;
        }
        if (top) {
          var contains = typeof element.contains === 'function' ? element.contains(top) === true : true;
          out.occluded = !contains;
          out.topTag = _text(top.tagName).toLowerCase();
          var classAttr = (typeof top.className === 'string') ? top.className : '';
          out.topClass = classAttr ? String(classAttr.trim().split(/\s+/)[0] || '') : '';
        }
      }
    }

    out.hidden = _isHidden(element, doc, win);
    try {
      out.historyReader = !!(_win() && _win().TerminalHistoryViewport
        && typeof _win().TerminalHistoryViewport.isActive === 'function'
        && _win().TerminalHistoryViewport.isActive(id) === true);
    } catch (_) {
      /* expected: the history viewport is optional and its predicate can throw on a stale entry */
      out.historyReader = false;
    }
    out.docHidden = !!(doc && doc.hidden === true);
    var st = _state();
    out.activeTab = !!(st && id && st.activeTab === id);

    return out;
  }

  // the GL read is ADDRESSED with xterm's OWN device-pixel geometry — never
  // `css.cell * dpr`, never `canvas.width / cols` — so a fractional device cell cannot drift the block
  // boundaries as `i * round(cellW * dpr)` did (round-2 mis-addressing). Vendored `xterm-6.0.0-ctm.js`,
  // `RenderService._updateDimensions`: `device.cell.w = device.char.w + round(letterSpacing)`, `device.cell.h = floor(device.char.h * lineHeight)`, `device.canvas = device.cell * cols/rows`.
  function _deviceGeometry(term) {
    try {
      var rs = _renderService(term);
      var dev = (rs && rs.dimensions && rs.dimensions.device) || null;
      var cell = dev && dev.cell;
      var canvas = dev && dev.canvas;
      var cellW = Number(cell && cell.width);
      var cellH = Number(cell && cell.height);
      var canvasW = Number(canvas && canvas.width);
      var canvasH = Number(canvas && canvas.height);
      if (!Number.isFinite(cellW) || !(cellW > 0)) return null;
      if (!Number.isFinite(cellH) || !(cellH > 0)) return null;
      if (!Number.isFinite(canvasW) || !(canvasW > 0)) return null;
      if (!Number.isFinite(canvasH) || !(canvasH > 0)) return null;
      return {
        cellW: cellW,
        cellH: cellH,
        canvasW: Math.floor(canvasW),
        canvasH: Math.floor(canvasH),
      };
    } catch (_) {
      /* expected: unreadable render-service internals read as "no device geometry"; the caller falls
         back to the DOM row sample rather than inventing a hash */
      return null;
    }
  }

  // The region's <=16-cell pixel window, read in ONE `readPixels` inside the render callback and hashed
  // per DEVICE cell (column c spans `floor(c*cellW)..floor((c+1)*cellW)`; row r's GL y is
  // `deviceCanvasH - floor((r+1)*cellH)`). Null without device geometry or a WebGL canvas.
  function _readRegionPixels(term, canvas, gl, region) {
    try {
      var geo = _deviceGeometry(term);
      if (!geo) return null;
      // A hard bounds clamp against the addon's REAL drawing buffer: `readPixels` past it is a GL error,
      // and that integer size is not a cell metric (the rule forbids deriving the cell size from it).
      var bufW = Math.max(1, Math.trunc(Number(canvas && canvas.width) || 0));
      var bufH = Math.max(1, Math.trunc(Number(canvas && canvas.height) || 0));
      var cols = Math.max(1, _intOr(term && term.cols, 1));
      var rows = Math.max(1, _intOr(term && term.rows, 1));
      var count = Math.max(0, _intOr(region && region.count, 0));
      if (!count) return null;
      var startCol = Math.max(0, Math.min(cols - 1, _intOr(region.startCol, 0)));
      var startRow = Math.max(0, Math.min(rows - 1, _intOr(region.row, 0)));
      var limitW = Math.min(geo.canvasW, bufW);
      var limitH = Math.min(geo.canvasH, bufH);
      var px = Math.max(0, Math.floor(startCol * geo.cellW));
      var pxEnd = Math.min(limitW, Math.floor((startCol + count) * geo.cellW));
      var pyTop = Math.max(0, Math.floor(startRow * geo.cellH));
      var pyEnd = Math.min(limitH, Math.floor((startRow + 1) * geo.cellH));
      var pw = pxEnd - px;
      var ph = pyEnd - pyTop;
      if (px >= limitW || pyTop >= limitH || pw <= 0 || ph <= 0) return null;
      var buffer = new Uint8Array(pw * ph * 4);
      gl.readPixels(px, limitH - pyEnd, pw, ph, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
      // One FNV-1a per cell block of the SAME read: the cells a key sample and an end sample compare
      // are always the same absolute columns, and no cell is read twice.
      var cellHashes = [];
      for (var i = 0; i < count; i += 1) {
        var col = startCol + i;
        var x0 = Math.max(0, Math.min(pw, Math.floor(col * geo.cellW) - px));
        var x1 = Math.max(0, Math.min(pw, Math.floor((col + 1) * geo.cellW) - px));
        cellHashes.push(x1 > x0 ? _fnv1aBlock(buffer, pw, ph, x0, x1) : '');
      }
      return { screenHash: _fnv1aText(cellHashes.join(',')), cellHashes: cellHashes };
    } catch (_) {
      /* expected: readPixels is best-effort (a GL error only surfaces on the NEXT call, per MDN);
         a failure here falls back to the DOM sample rather than inventing a hash */
      return null;
    }
  }

  function _sampleOnce(term, gl, region) {
    // The cursor column AS READ (`cursorCol`): the column the cursor sits on at sample time, when it
    // is on the region's own row — the cell that may blink, so the pair comparison never trusts it.
    var cursor = _cursor(term);
    var cursorCol = (region && cursor.y === region.row) ? cursor.x : -1;
    // The addon's own context only (never getContext): no addon/gl -> the DOM row sample below.
    if (gl) {
      var canvases = _canvasList(term);
      var canvas = _glCanvas(gl, canvases && canvases.length ? canvases[0] : null);
      var read = canvas ? _readRegionPixels(term, canvas, gl, region) : null;
      if (read) return { screenHash: read.screenHash, sampledBy: 'gl', cellHashes: read.cellHashes, cursorCol: cursorCol };
    }
    var element = null;
    try { element = (term && term.element) || null; } catch (_) { /* expected: a detached term.element yields no DOM row */ element = null; }
    if (!element || typeof element.querySelector !== 'function') return { screenHash: '', sampledBy: 'none', cellHashes: [], cursorCol: cursorCol };
    var rows = null;
    var screen = null;
    try {
      rows = element.querySelector('.xterm-rows');
      screen = element.querySelector('.xterm-screen');
    } catch (_) {
      /* expected: a malformed element cannot be queried; nothing to sample */
      rows = null;
      screen = null;
    }
    var row = null;
    if (rows && rows.children && rows.children.length) {
      var index = Math.max(0, Math.min(rows.children.length - 1, region.row));
      row = rows.children[index] || null;
    }
    var text = null;
    if (row && typeof row.textContent === 'string') text = row.textContent;
    else if (screen && typeof screen.textContent === 'string') text = screen.textContent;
    if (typeof text !== 'string') return { screenHash: '', sampledBy: 'none', cellHashes: [], cursorCol: cursorCol };
    // DOM has no pixels to block: the cells of the region are the CHARACTERS at those columns, and
    // `screenHash` stays the digest of the row text the sample read (its pre-region meaning).
    var cellHashes = [];
    var count = Math.max(0, _intOr(region && region.count, 0));
    var startCol = Math.max(0, _intOr(region && region.startCol, 0));
    for (var i = 0; i < count; i += 1) cellHashes.push(_fnv1aText(text.charAt(startCol + i)));
    return { screenHash: _fnv1aText(text), sampledBy: 'dom', cellHashes: cellHashes, cursorCol: cursorCol };
  }

  // the ONE column a pair comparison never trusts is the cursor column at BOTH
  // read times (the intersection) — the only cell that flips with no input (blink). Every other column IS
  // compared, the key's own cursor cell included: once the cursor moves off it, that column is where a typed character lands.
  function _cursorMask(a, b) {
    var skip = {};
    var cursorA = _intOr(a && a.cursorCol, -1);
    var cursorB = _intOr(b && b.cursorCol, -1);
    if (cursorA >= 0 && cursorA === cursorB) skip[cursorA] = true;
    return skip;
  }

  function _sameRegion(ra, rb) {
    return !!(ra && rb && _intOr(ra.row, -1) === _intOr(rb.row, -1)
      && _intOr(ra.startCol, -1) === _intOr(rb.startCol, -1) && _intOr(ra.count, -1) === _intOr(rb.count, -1));
  }

  // the comparison is LOCALIZED — a column counts only when its BUFFER text moved AND its pixels
  // moved (a whole-region redraw of unchanged text is the drawing buffer, not the screen). this
  // pixel pair is the LIVE PROBE's informational read only — the recorder's row rule never uses it
  // (`preserveDrawingBuffer:false` leaves the buffer undefined; see the module header). `comparable` is false unless both sides landed non-empty with the same region, the same cell count and per-column buffer digests — a missing sample is never evidence of a stale screen.
  function compareSamples(a, b) {
    var ha = (a && Array.isArray(a.cellHashes)) ? a.cellHashes : [];
    var hb = (b && Array.isArray(b.cellHashes)) ? b.cellHashes : [];
    var ba = (a && Array.isArray(a.cellBufHashes)) ? a.cellBufHashes : [];
    var bb = (b && Array.isArray(b.cellBufHashes)) ? b.cellBufHashes : [];
    var ra = (a && a.region) ? a.region : null;
    var rb = (b && b.region) ? b.region : null;
    var source = ra || rb;
    var regionCount = _intOr(source && source.count, 0);
    var startCol = _intOr(source && source.startCol, 0);
    // Comparable needs BOTH readings of the same region on both sides: the pixel hashes (the
    // localization) and the buffer digests (what makes a column's change mean anything).
    var comparable = !!(_sameRegion(ra, rb) && ha.length > 0 && ha.length === hb.length && regionCount > 0
      && ba.length === ha.length && bb.length === hb.length);
    var skip = _cursorMask(a, b);
    var cols = [];
    var bufChangedCols = 0;
    var pixChangedCols = 0;
    var localized = false;
    for (var i = 0; i < regionCount; i += 1) {
      var col = startCol + i;
      if (skip[col]) continue;
      cols.push(col);
      var bufMoved = comparable && ba[i] !== bb[i];
      var pixMoved = comparable && ha[i] !== hb[i];
      if (bufMoved) bufChangedCols += 1;
      if (pixMoved) pixChangedCols += 1;
      // only a column whose BUFFER text moved AND whose pixels moved is a screen change.
      if (bufMoved && pixMoved) localized = true;
    }
    return {
      comparable: comparable,
      cmpCols: cols,
      cmpCells: cols.length,
      changedBufCols: bufChangedCols,
      changedPixCols: pixChangedCols,
      screenChanged: comparable && localized,
    };
  }

  // The same region read from the pane's own BUFFER model, one entry per region column
  // (`buffer.active.getLine(viewportY + row).getCell(col)`). Memory only: nothing leaves the page but
  // `hash` — the per-cell text is what the recorder compares, column by column.
  function _bufferCellTexts(term, reg) {
    if (!term || !reg) return [];
    var cells = [];
    try {
      var active = term.buffer && term.buffer.active;
      var viewportY = _intOr(active && active.viewportY, 0);
      var line = (active && typeof active.getLine === 'function') ? active.getLine(viewportY + reg.row) : null;
      for (var i = 0; i < reg.count; i += 1) {
        var text = '';
        try {
          var cell = (line && typeof line.getCell === 'function') ? line.getCell(reg.startCol + i) : null;
          if (cell && typeof cell.getChars === 'function') text = _text(cell.getChars());
        } catch (_) {
          /* expected: a single unreadable cell reads as empty text; the other columns still compare */
          text = '';
        }
        cells.push(text);
      }
    } catch (_) {
      /* expected: buffer internals are private; an unreadable row yields no cells at all */
      cells = [];
    }
    return cells;
  }

  // the per-column digest of the same region's BUFFER text, carried by the sample beside its pixel hashes so the comparison can localize a change to a column. Digests only, memory only.
  function _bufCellHashes(term, reg) {
    var cells = _bufferCellTexts(term, reg);
    var hashes = [];
    for (var i = 0; i < cells.length; i += 1) hashes.push(_fnv1aText(cells[i]));
    return hashes;
  }

  function bufferCells(s, id, region) {
    var term = _termOf(s);
    var reg = _clampRegion(term, _cursor(term), region);
    var cells = _bufferCellTexts(term, reg);
    return {
      region: reg,
      cells: cells,
      hash: cells.length ? _fnv1aText(cells.join('\u0000')) : '',
    };
  }

  // the renderer's model OBJECT — the cells it last DREW — or null when this pane has no
  // WebGL renderer. The vendored addon keeps it at `s._webglAddon._renderer._model` (`new Bt`); a DOM
  // renderer, a canvas-mode fallback and a detached addon all read as null, never a throw.
  function _rendererModel(s) {
    try {
      var addon = s && s._webglAddon;
      var renderer = addon && addon._renderer;
      var model = (renderer && renderer._model) || (addon && addon._model) || null;
      return (model && model.cells && typeof model.cells.length === 'number') ? model : null;
    } catch (_) {
      /* expected: unreadable addon internals read as "no model"; the caller falls back to the DOM row */
      return null;
    }
  }

  // The codepoints the WebGL renderer last DREW for one viewport row: `cells[(row * cols + col) * 4]` is
  // the cell's codepoint (0 = blank; the high bit flags a multi-codepoint cluster). Null if unanswerable.
  function _modelRowCells(model, term, reg) {
    try {
      var cells = model.cells;
      var cols = Math.max(1, _intOr(term && term.cols, 1));
      var rows = Math.max(1, _intOr(term && term.rows, 1));
      if (!reg || reg.row < 0 || reg.row >= rows) return null;
      var out = [];
      for (var i = 0; i < reg.count; i += 1) {
        var col = reg.startCol + i;
        if (col < 0 || col >= cols) return null;
        var index = (reg.row * cols + col) * MODEL_INDICIES_PER_CELL;
        if (index + MODEL_INDICIES_PER_CELL > cells.length) return null;
        out.push(Number(cells[index]) >>> 0);
      }
      return out;
    } catch (_) {
      /* expected: a private typed array cannot be read positionally; the caller falls back */
      return null;
    }
  }

  // The DOM renderer's own drawn model: the region row element's (`.xterm-rows`) characters, one
  // codepoint per region column (an off-the-end column reads as 0, i.e. blank).
  function _domRowCells(term, reg) {
    try {
      var element = (term && term.element) || null;
      if (!element || typeof element.querySelector !== 'function' || !reg) return null;
      var rows = element.querySelector('.xterm-rows');
      if (!rows || !rows.children || !rows.children.length) return null;
      var index = Math.max(0, Math.min(rows.children.length - 1, reg.row));
      var row = rows.children[index];
      if (!row || typeof row.textContent !== 'string') return null;
      var out = [];
      for (var i = 0; i < reg.count; i += 1) out.push(row.textContent.charCodeAt(reg.startCol + i) || 0);
      return out;
    } catch (_) {
      /* expected: a malformed row element cannot be read; the caller reports 'none' */
      return null;
    }
  }

  // the per-cell codepoints the renderer last drew for `region` — the WebGL render model first
  // (no GPU call, works on a paused renderer), else the DOM row. Null when neither answers; callers send
  // only hashes and counts.
  function modelCells(s, id, region) {
    var term = _termOf(s);
    var reg = _clampRegion(term, _cursor(term), region);
    var cells = null;
    var by = 'none';
    var model = _rendererModel(s);
    if (model) {
      cells = _modelRowCells(model, term, reg);
      if (cells) by = 'webgl-model';
    }
    if (!cells) {
      cells = _domRowCells(term, reg);
      if (cells) by = 'dom';
    }
    if (!cells) return null;
    return { region: reg, by: by, cells: cells, hash: _fnv1aText(cells.join(',')) };
  }

  // the recorder's synchronous drawn-model sample — no listener, no `readPixels`, no GPU call,
  // so a cleared or undefined drawing buffer cannot confuse it.
  function sampleDrawn(s, id, region) {
    var term = _termOf(s);
    var reg = _clampRegion(term, _cursor(term), region);
    var cursor = _cursor(term);
    var drawn = modelCells(s, id, reg);
    var count = Math.max(0, _intOr(reg && reg.count, 0));
    var cells = (drawn && Array.isArray(drawn.cells)) ? drawn.cells : [];
    return {
      region: reg,
      drawnBy: drawn ? drawn.by : 'none',
      drawnComparable: !!(drawn && count > 0 && cells.length === count),
      drawnCells: cells,
      drawnHash: drawn ? drawn.hash : '',
      cursorCol: (cursor.y === reg.row) ? cursor.x : -1,
    };
  }

  // the column-localized comparison over the DRAWN model — same region, same mask as
  // `compareSamples`; `drawnChanged` is true only for a comparable pair (an unreadable model is never
  // evidence that the screen is stale).
  function compareDrawn(a, b) {
    var ca = (a && Array.isArray(a.drawnCells)) ? a.drawnCells : [];
    var cb = (b && Array.isArray(b.drawnCells)) ? b.drawnCells : [];
    var ra = (a && a.region) ? a.region : null;
    var rb = (b && b.region) ? b.region : null;
    var source = ra || rb;
    var count = _intOr(source && source.count, 0);
    var startCol = _intOr(source && source.startCol, 0);
    var comparable = !!(_sameRegion(ra, rb) && count > 0 && ca.length === count && cb.length === count
      && a && b && a.drawnComparable === true && b.drawnComparable === true);
    var skip = _cursorMask(a, b);
    var cols = [];
    var changed = 0;
    for (var i = 0; i < count; i += 1) {
      var col = startCol + i;
      if (skip[col]) continue;
      cols.push(col);
      if (comparable && ca[i] !== cb[i]) changed += 1;
    }
    return {
      comparable: comparable,
      cmpCols: cols,
      cmpCells: cols.length,
      changedDrawnCols: changed,
      drawnChanged: comparable && changed > 0,
    };
  }

  // (PROBE-ONLY — the recorder's row rule uses `sampleDrawn`/`compareDrawn`, so typing never
  // calls `readPixels`): ONE onRender listener, one refresh of the region's row, one read, then dispose on
  // every path. The result adds the region it read, that region's per-cell hashes and BUFFER digests (`cellBufHashes`, the localization; memory only, never a row) and `cursorCol` (the cursor's column at read time on that row, else -1).
  function sampleScreen(s, id, region) {
    return new Promise(function (resolve) {
      var startedAt = _now();
      var reg = { row: 0, startCol: 0, count: 0 };
      var finish = function (result) {
        resolve({
          screenHash: _text(result && result.screenHash),
          sampledBy: _text(result && result.sampledBy) || 'none',
          sampleMs: Math.max(0, _now() - startedAt),
          region: reg,
          cellHashes: (result && Array.isArray(result.cellHashes)) ? result.cellHashes.slice() : [],
          cellBufHashes: _bufCellHashes(term, reg),
          cursorCol: _intOr(result && result.cursorCol, -1),
        });
      };
      // The guard reads are xterm.js private internals, so they are read defensively: an
      // unreadable pane resolves 'none' rather than rejecting (the module never throws into its
      // caller — the recorder, the WS switch, or the server).
      var term = null;
      var canRender = false;
      try {
        term = _termOf(s);
        reg = _clampRegion(term, _cursor(term), region);
        canRender = !!(term && typeof term.onRender === 'function') && _hasRenderer(_renderService(term));
      } catch (_) {
        /* expected: an unreadable _core / onRender read resolves 'none', never rejects */
        canRender = false;
      }
      if (!canRender) {
        finish({ screenHash: '', sampledBy: 'none' });
        return;
      }
      var settled = false;
      var disposer = null;
      var timer = null;
      var done = function (result) {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          try { clearTimeout(timer); } catch (_) { /* expected: a cleared timer id cannot fail a sample */ }
          timer = null;
        }
        // xterm's own `Terminal.onRender` returns an IDisposable OBJECT (`{dispose()}`), not a bare
        // function (in the vendored build `_onRender` is an IEvent, so `typeof term.onRender(cb)`
        // === 'object'). Disposing only a function would leave one listener armed per sample, on
        // every episode, forever.
        if (typeof disposer === 'function') {
          try { disposer(); } catch (_) { /* expected: a throwing disposer must not swallow the sample */ }
        } else if (disposer && typeof disposer.dispose === 'function') {
          try { disposer.dispose(); } catch (_) { /* expected: a throwing dispose must not swallow the sample */ }
        }
        disposer = null;
        finish(result);
      };
      try {
        disposer = term.onRender(function () { done(_sampleOnce(term, _addonGl(s), reg)); });
      } catch (_) {
        /* expected: a renderer that refuses a listener yields 'none' rather than throwing */
        done({ screenHash: '', sampledBy: 'none' });
        return;
      }
      try {
        // The sample's own bound (SAMPLE_TIMEOUT_MS), never a recovery or resume deadline: it
        // decides only whether this read answered, and is cleared by `done` on every path.
        timer = /* deadline-exempt: bounded read of one screen sample (SAMPLE_TIMEOUT_MS), cleared on every path */ setTimeout(function () {
          timer = null;
          done({ screenHash: '', sampledBy: 'none' });
        }, SAMPLE_TIMEOUT_MS);
      } catch (_) {
        /* expected: an unrunnable scheduler leaves the sample to the render callback */
        timer = null;
      }
      if (settled) return; // the render callback already ran (a synchronous renderer)
      try {
        if (typeof term.refresh === 'function') term.refresh(reg.row, reg.row);
      } catch (_) {
        /* expected: the refresh is a best-effort nudge; a throw is covered by the sample timeout */
      }
    });
  }

  // rafAlive: a frame fired within RAF_DEADLINE_MS of the probe, requested through the page's
  // ONE rAF primitive (requestOwnerFrame, core/frame-slot.js — a frozen page stops firing frames).
  function _watchRaf() {
    var state = { fired: false };
    var start = _now();
    if (typeof requestOwnerFrame !== 'function') return state;
    try {
      requestOwnerFrame(_probeRafSlot, '_probeRaf', function () { state.fired = _now() - start <= RAF_DEADLINE_MS; });
    } catch (_) {
      /* expected: a page with frameless rendering refuses rAF; rafAlive stays false */
      state.fired = false;
    }
    return state;
  }

  function _delay(ms) {
    return new Promise(function (resolve) {
      try { setTimeout(resolve, ms); /* deadline-exempt: the fixed 1000 ms gap between the probe's two samples, not a recovery/resume deadline */ } catch (_) { /* expected: an unrunnable scheduler resolves immediately */ resolve(); }
    });
  }

  // The page half of POST /api/debug/screen-probe. Two samples PROBE_SAMPLE_GAP_MS apart, one
  // client-diag frame back, flat scalars only; never throws into the WS switch. The second sample reads
  // the SAME region the first computed, and the row carries BOTH comparisons — the informational pixel
  // pair (`screenChanged`, the localization rule) and the drawn-model pair (the drawn-model rule) — plus their counts.
  function handleProbeRequest(msg, send) {
    try {
      var id = msg && msg.id;
      var requestId = msg && typeof msg.requestId === 'string' ? msg.requestId : '';
      if (!id || !requestId || typeof send !== 'function') return;
      var s = _sessionById(id);
      if (!s) return;
      var raf = _watchRaf();
      sampleScreen(s, id).then(function (first) {
        var region = (first && first.region) ? first.region : null;
        var drawnFirst = sampleDrawn(s, id, region);
        return _delay(PROBE_SAMPLE_GAP_MS).then(function () {
          return sampleScreen(s, id, region).then(function (second) {
            var cmp = compareSamples(first, second);
            var drawnSecond = sampleDrawn(s, id, region);
            var dCmp = compareDrawn(drawnFirst, drawnSecond);
            var details = probe(s, id);
            details.requestId = requestId;
            // `lib/client-diag-handler.js`'s
            // `sanitizeGenericDetails` keeps only the first MAX_GENERIC_DETAIL_KEYS (32) keys of a
            // generic detail object, and this row is already 39 keys (23 generic + requestId +
            // bufferRegionHash + 14 extras).
            // In practice the recorded row keeps 32 and drops the rest — so the
            // drawn-model fields below are truncated unless that branch gets its own allowlist (or a
            // higher cap). The module still SENDS every field; the truncation is server-side.
            details.screenHash1 = first.screenHash;
            details.screenHash2 = second.screenHash;
            // the pixel pair stays INFORMATIONAL on the probe (never a row trigger) ...
            details.screenChanged = cmp.screenChanged === true;
            details.screenComparable = cmp.comparable === true;
            details.changedPixCols = _intOr(cmp.changedPixCols, 0);
            // ... beside the drawn-model pair, which is the same question asked of the renderer's own
            // model instead of an undefined drawing buffer.
            details.drawnBy = drawnSecond.drawnBy !== 'none' ? drawnSecond.drawnBy : drawnFirst.drawnBy;
            details.drawnChanged = dCmp.drawnChanged === true;
            details.drawnComparable = dCmp.comparable === true;
            details.changedDrawnCols = _intOr(dCmp.changedDrawnCols, 0);
            details.cmpCells = cmp.cmpCells;
            details.changedBufCols = _intOr(cmp.changedBufCols, 0);
            details.regionCount = _intOr(region && region.count, 0);
            // The region's own buffer digest: FNV-1a over the SAME region's per-cell buffer texts the
            // two samples compare, so the reply still reports a buffer digest now that the probe
            // carries none (digest only — the cells never leave the page).
            var regionCells = bufferCells(s, id, region);
            details.bufferRegionHash = (regionCells && typeof regionCells.hash === 'string') ? regionCells.hash : '';
            details.sampledBy = second.sampledBy !== 'none' ? second.sampledBy : first.sampledBy;
            details.rafAlive = raf.fired === true;
            send({ type: 'client-diag', id: id, event: 'screen-probe', details: details });
          });
        });
      }).catch(function () {
        /* expected: the probe is read-only telemetry; a rejected sample chain sends nothing (the
           server's own 3 s deadline reports the timeout) rather than a half-filled row */
      });
    } catch (_) {
      /* expected: a malformed probe request must never throw into the WS message switch */
    }
  }

  // The module's public surface — nothing else (the recorder's own proof is `sampleDrawn` /
  // `compareDrawn`; `sampleScreen` / `compareSamples` are the live probe's informational pixel pair).
  function buildScreenTruth() {
    return {
      probe: probe,
      sampleScreen: sampleScreen,
      sampleDrawn: sampleDrawn,
      modelCells: modelCells,
      bufferCells: bufferCells,
      compareSamples: compareSamples,
      compareDrawn: compareDrawn,
      handleProbeRequest: handleProbeRequest,
      // Test-only: the digest the module uses, so a test can assert its own expectations without
      // duplicating the algorithm's spelling.
      _fnv1aText: _fnv1aText,
      _constants: {
        SAMPLE_TIMEOUT_MS: SAMPLE_TIMEOUT_MS,
        SAMPLE_CELLS: SAMPLE_CELLS,
        PROBE_SAMPLE_GAP_MS: PROBE_SAMPLE_GAP_MS,
        RAF_DEADLINE_MS: RAF_DEADLINE_MS,
        MODEL_INDICIES_PER_CELL: MODEL_INDICIES_PER_CELL,
      },
    };
  }

  if (typeof module === 'object' && module.exports) module.exports = buildScreenTruth();
  else root.CTMScreenTruth = buildScreenTruth();
})(typeof globalThis !== 'undefined' ? globalThis : this);
