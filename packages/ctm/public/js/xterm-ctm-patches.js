(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.XtermCtmPatches = api;
    if (root.Terminal) {
      api.installResizeInvariantPatch(root.Terminal);
      api.installSelectionDisposePatch(root.Terminal);
      api.installCellMetricPatch(root.Terminal);
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PATCH_MARKER = '__ctmResizeInvariantPatch6063';
  const SELECTION_DISPOSE_MARKER = '__ctmSelectionDisposeFramePatch';
  const CELL_METRIC_MARKER = '__ctmCellMetricPatch';
  const cellMetricCounters = { installed: false, aligned: 0, failed: 0 };

  // The WebGL renderer's device char width, expressed in CSS px: it floors the measured glyph
  // width to whole device pixels, while the DOM renderer keeps the fractional width. Without
  // this the same terminal fits to a different column count depending on which renderer is
  // attached. Pure.
  function flooredCharWidth(width, dpr) {
    const w = Number(width);
    const d = Number(dpr);
    if (!(w > 0) || !(d > 0)) return w;
    return Math.floor(w * d) / d;
  }

  // Returns true when the renderer was aligned. Returns false (and changes nothing) when any
  // private field it needs is missing, so an xterm upgrade degrades to the upstream behaviour.
  function alignDomRendererCellMetric(renderer) {
    const real = renderer && renderer._charSizeService;
    const browser = renderer && renderer._coreBrowserService;
    const options = renderer && renderer._optionsService;
    if (!real || !browser || !options || !options.rawOptions || !renderer.dimensions
        || typeof renderer._updateDimensions !== 'function'
        || typeof renderer.handleCharSizeChanged !== 'function') return false;
    renderer._charSizeService = Object.create(real, {
      width: { get() { return flooredCharWidth(real.width, browser.dpr); } },
    });
    const update = renderer._updateDimensions;
    renderer._updateDimensions = function ctmUpdateDimensions() {
      update.call(this);
      const dpr = Number(browser.dpr) || 1;
      const deviceCell = Math.floor(real.width * dpr) + Math.round(Number(options.rawOptions.letterSpacing) || 0);
      this.dimensions.css.cell.width = deviceCell / dpr;
    };
    // The constructor already measured with the unfloored width.
    renderer.handleCharSizeChanged();
    return true;
  }

  // Installed once on Terminal.prototype.open. xterm calls core._createRenderer() at open()
  // and again when the WebGL addon is disposed, so the first DOM renderer and every fallback
  // DOM renderer are aligned. The WebGL renderer is built by the addon and is not touched.
  function installCellMetricPatch(TerminalCtor) {
    const proto = TerminalCtor && TerminalCtor.prototype;
    if (!proto || proto[CELL_METRIC_MARKER] || typeof proto.open !== 'function') return false;
    const upstreamOpen = proto.open;
    proto.open = function ctmCellMetricOpen(parent) {
      const core = this._core;
      if (core && !core[CELL_METRIC_MARKER] && typeof core._createRenderer === 'function') {
        const create = core._createRenderer;
        core._createRenderer = function ctmCreateRenderer() {
          const renderer = create.call(this);
          if (alignDomRendererCellMetric(renderer)) cellMetricCounters.aligned += 1;
          else cellMetricCounters.failed += 1;
          return renderer;
        };
        core[CELL_METRIC_MARKER] = true;
      }
      return upstreamOpen.call(this, parent);
    };
    proto[CELL_METRIC_MARKER] = true;
    cellMetricCounters.installed = true;
    return true;
  }

  function cellMetricPatchStatus() {
    return { installed: cellMetricCounters.installed, aligned: cellMetricCounters.aligned, failed: cellMetricCounters.failed };
  }

  // Pinned xterm 6.0.0 SelectionService.refresh() schedules a frame which its
  // disposable chain never cancels. A disposed terminal can therefore stay reachable
  // from Document -> ScriptedAnimationController -> callback -> SelectionService.
  // Keep this version-specific access in the compatibility layer, not in the history controller.
  function installSelectionDisposePatch(TerminalCtor) {
    const proto = TerminalCtor && TerminalCtor.prototype;
    if (!proto || typeof proto.dispose !== 'function' || proto[SELECTION_DISPOSE_MARKER]) return false;
    const upstreamDispose = proto.dispose;
    Object.defineProperty(proto, SELECTION_DISPOSE_MARKER, { value: true });
    proto.dispose = function ctmSelectionDisposePatch(...args) {
      const selection = this._core?._selectionService;
      const view = selection?._coreBrowserService?.window;
      const before = selection?._refreshAnimationFrame;
      try {
        return upstreamDispose.apply(this, args);
      } finally {
        // Capture the window before upstream disposes its browser service. Cleanup can
        // itself refresh selection, so cancel both the old and final handles if distinct.
        if (view && typeof view.cancelAnimationFrame === 'function') {
          if (Number.isInteger(before) && before >= 0) view.cancelAnimationFrame(before);
          const after = selection?._refreshAnimationFrame;
          if (Number.isInteger(after) && after >= 0 && after !== before) view.cancelAnimationFrame(after);
        }
        if (selection) selection._refreshAnimationFrame = undefined;
      }
    };
    return true;
  }

  function terminalBuffers(term) {
    const service = term?._core?._bufferService;
    const buffers = service?.buffers;
    if (!buffers) return [];
    const values = [buffers.normal, buffers.alt, service.buffer];
    return values.filter((value, index) => value && values.indexOf(value) === index);
  }

  function repairTerminalBufferRows(term) {
    const rows = Math.max(0, Number(term?.rows) || 0);
    if (!rows) return 0;
    let repaired = 0;
    for (const buffer of terminalBuffers(term)) {
      const lines = buffer?.lines;
      if (!lines || typeof lines.push !== 'function' || typeof buffer.getBlankLine !== 'function') continue;
      // A CircularList can never hold more than maxLength lines: push() on a full list
      // overwrites and leaves `length` unchanged. Demanding more than the list can hold spun
      // this loop forever. Cap the demand, and stop on any push that made no progress.
      const capacity = Number(lines.maxLength);
      let needed = Math.max(rows, Math.max(0, Number(buffer?.ybase) || 0) + rows);
      if (Number.isFinite(capacity) && capacity > 0) needed = Math.min(needed, capacity);
      while (Number(lines.length) < needed) {
        const before = Number(lines.length);
        lines.push(buffer.getBlankLine());
        if (Number(lines.length) <= before) break;
        repaired += 1;
      }
    }
    return repaired;
  }

  function installResizeInvariantPatch(TerminalCtor) {
    const proto = TerminalCtor && TerminalCtor.prototype;
    if (!proto || typeof proto.resize !== 'function') return false;
    if (proto[PATCH_MARKER] === true) return true;
    const upstreamResize = proto.resize;
    Object.defineProperty(proto, PATCH_MARKER, {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });
    proto.resize = function ctmResizeInvariantPatch(cols, rows) {
      const result = upstreamResize.call(this, cols, rows);
      repairTerminalBufferRows(this);
      return result;
    };
    return true;
  }

  return {
    installResizeInvariantPatch,
    repairTerminalBufferRows,
    installSelectionDisposePatch,
    flooredCharWidth,
    alignDomRendererCellMetric,
    installCellMetricPatch,
    cellMetricPatchStatus,
  };
});
