'use strict';

// ONE scrollbar per terminal pane, spanning transcript/archive/buffer/app-view segments
// (HistorySegments). xterm's own ScrollableElement still owns wheel + drag-select
// auto-scroll inside the buffer -- app.css hides xterm's scrollbar widget (public/css/app.css,
// `.xterm-scrollable-element` rules) -- this module draws and drives
// the single ALWAYS VISIBLE thumb (no auto-hide), mapping it to `getModel()`'s segment-space row
// through HistorySegments.scrollbarModel, and turns a drag/click into `onSeek(row)`. A wheel over
// the track is routed through onWheel: reader open -> reader scrolls; closed -> the caller
// re-dispatches on the live screen so decideWheel stays the one router.
//
// Same CommonJS + globalThis factory pattern as public/js/terminal-wheel.js, so the
// row<->fraction geometry stays unit-testable with a minimal fake DOM (no real window) --
// see tests/unified-scrollbar.test.js.

(function initUnifiedScrollbar(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UnifiedScrollbar = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildUnifiedScrollbar() {
  function historySegments() {
    return (typeof globalThis !== 'undefined' && globalThis.HistorySegments)
      || (typeof require === 'function' ? require('./history-segments') : null);
  }

  const STYLE_ID = 'ctm-unified-scrollbar-style';
  const STYLE_TEXT = `
.ctm-unified-scrollbar {
  position: absolute; top: 0; right: 0; width: 8px; height: 100%;
  z-index: 43; /* above the history overlay's 42 (terminal-history-viewport.js) */
  opacity: 1; pointer-events: auto; touch-action: none;
}
.ctm-unified-scrollbar-thumb {
  position: absolute; left: 1px; width: 6px; min-height: 16px; border-radius: 3px;
  background: var(--fg-dim, #889); opacity: 0.55;
}
.ctm-unified-scrollbar-thumb:hover, .ctm-unified-scrollbar-thumb.is-dragging { opacity: 0.85; }
`;

  function ensureStyle(doc) {
    if (!doc || doc.getElementById(STYLE_ID)) return;
    const el = doc.createElement('style');
    el.id = STYLE_ID;
    el.textContent = STYLE_TEXT;
    (doc.head || doc.documentElement).appendChild(el);
  }

  /**
   * Pure: the inverse of HistorySegments.scrollbarModel -- a pointer fraction (0..1 down
   * the track) maps to a segment-space row, clamped to [0, total-1]. Exported so
   * tests/unified-scrollbar.test.js can pin the geometry directly.
   */
  function rowFromFraction(fraction, total, viewportRows) {
    const t = Number(total) || 0;
    if (t <= 0) return 0;
    const vp = Math.max(0, Number(viewportRows) || 0);
    const thumbSize = Math.max(0.02, Math.min(1, vp / t));
    const f = Math.max(0, Math.min(1, Number(fraction) || 0));
    const thumbStart = Math.min(f, 1 - thumbSize);
    return Math.max(0, Math.min(t - 1, Math.round(thumbStart * t)));
  }

  /**
   * @param {{container:Element, getModel:Function, onSeek:Function, now?:Function,
   *   rafFn?:Function, ResizeObserverCtor?:Function}} opts
   * `getModel()` returns `{ segments, total, viewportRows, row }` (built by the caller --
   * see index.html's createTerminal, which delegates to
   * TerminalHistoryViewport.get(id).segmentModel()).
   */
  function createUnifiedScrollbar(opts) {
    const {
      container, getModel, onSeek, now, rafFn, ResizeObserverCtor, onWheel,
    } = opts || {};
    const doc = container && container.ownerDocument;
    void now; // accepted for API symmetry with the brief; no internal use needs the clock today
    const raf = typeof rafFn === 'function' ? rafFn
      : ((typeof requestAnimationFrame === 'function')
        ? requestAnimationFrame
        /* deadline-exempt: ~60fps rAF-scheduling fallback for a non-browser host with no requestAnimationFrame, not a recovery/activation deadline */
        : (fn) => setTimeout(fn, 16));
    const RO = typeof ResizeObserverCtor === 'function' ? ResizeObserverCtor
      : (typeof ResizeObserver === 'function' ? ResizeObserver : null);

    ensureStyle(doc);

    const el = doc.createElement('div');
    el.className = 'ctm-unified-scrollbar';
    el.dataset.ctmScrollbar = '1';
    const thumb = doc.createElement('div');
    thumb.className = 'ctm-unified-scrollbar-thumb';
    el.appendChild(thumb);
    container.appendChild(el);

    let lastModel = { segments: [], total: 0, viewportRows: 0, row: 0 };
    let rafScheduled = false;
    let dragging = false;
    let disposed = false;
    // The model snapshot a drag maps
    // every pointermove against. Captured once at pointerdown, held for the WHOLE drag, and
    // cleared at pointerup -- a streaming buffer grows `total` between moves, so re-reading the
    // live model each move makes the target row climb in lockstep with baseY. The live model is
    // re-read only at pointerup and on the next update() -- never mid-drag.
    let dragModel = null;

    function applyModel() {
      const seg = historySegments();
      const model = (typeof getModel === 'function' && getModel()) || lastModel;
      lastModel = model;
      const shaped = seg
        ? seg.scrollbarModel(model.segments, model.total, model.viewportRows, model.row)
        : { thumbStart: 0, thumbSize: 1, extent: 0 };
      thumb.style.top = (shaped.thumbStart * 100) + '%';
      thumb.style.height = (shaped.thumbSize * 100) + '%';
      return shaped;
    }

    // Called from term.onScroll, from the viewport's render/scroll path (via the
    // Controller's injected onSegmentChange), and on resize -- coalesced with rAF so a
    // burst of calls in one frame repaints the thumb once.
    function update() {
      if (disposed || rafScheduled) return;
      rafScheduled = true;
      raf(() => {
        rafScheduled = false;
        if (disposed) return;
        applyModel();
      });
    }

    // Used by a single, one-off click (the track click below) -- refreshes the model
    // synchronously (not through update()'s rAF coalescing) since it is not part of a drag.
    function seekFromClientY(clientY) {
      applyModel();
      const rect = el.getBoundingClientRect();
      const height = rect.height || 1;
      const fraction = (clientY - rect.top) / height;
      const row = rowFromFraction(fraction, lastModel.total, lastModel.viewportRows);
      if (typeof onSeek === 'function') onSeek(row);
      return row;
    }

    // Every pointermove of a drag maps against the FROZEN `model` snapshot captured at
    // pointerdown -- never re-reads getModel() mid-drag.
    function seekFromClientYUsingModel(clientY, model) {
      const rect = el.getBoundingClientRect();
      const height = rect.height || 1;
      const fraction = (clientY - rect.top) / height;
      const row = rowFromFraction(fraction, model.total, model.viewportRows);
      if (typeof onSeek === 'function') onSeek(row);
      return row;
    }

    function onThumbPointerDown(e) {
      dragging = true;
      // Snapshot the model ONCE for the whole drag -- applyModel() also refreshes
      // `lastModel`/the thumb's own visual position from the live model one last time before
      // the freeze takes effect, so the thumb still starts the drag where it visually is.
      applyModel();
      dragModel = lastModel;
      thumb.classList.add('is-dragging');
      try { thumb.setPointerCapture(e.pointerId); } catch { /* expected: capture unsupported in some test DOMs */ }
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
    }
    function onThumbPointerMove(e) {
      if (!dragging || !dragModel) return;
      seekFromClientYUsingModel(e.clientY, dragModel);
    }
    function onThumbPointerUp(e) {
      if (!dragging) return;
      dragging = false;
      dragModel = null; // The live model is re-read only now, or on the next update().
      thumb.classList.remove('is-dragging');
      try { thumb.releasePointerCapture(e.pointerId); } catch { /* expected: release on an already-released/unsupported pointer */ }
    }

    // A pointerdown on the TRACK itself (not the thumb) seeks one page toward the click,
    // the conventional "click above/below the thumb" scrollbar gesture.
    function onTrackPointerDown(e) {
      if (e.target === thumb) return;
      const shaped = applyModel();
      const rect = el.getBoundingClientRect();
      const height = rect.height || 1;
      const clickFraction = (e.clientY - rect.top) / height;
      const dir = clickFraction < shaped.thumbStart ? -1 : 1;
      const page = Math.max(1, Math.round(lastModel.viewportRows || 1));
      const total = Math.max(1, lastModel.total || 1);
      const row = Math.max(0, Math.min(total - 1, (lastModel.row || 0) + dir * page));
      if (typeof onSeek === 'function') onSeek(row);
    }

    // A wheel over the 8px track is otherwise lost (no listener at all today).
    function onTrackWheel(e) { if (typeof onWheel === 'function') onWheel(e); }

    thumb.addEventListener('pointerdown', onThumbPointerDown);
    el.addEventListener('pointermove', onThumbPointerMove);
    el.addEventListener('pointerup', onThumbPointerUp);
    el.addEventListener('pointercancel', onThumbPointerUp);
    el.addEventListener('pointerdown', onTrackPointerDown);
    el.addEventListener('wheel', onTrackWheel, { passive: false });

    let ro = null;
    if (RO) {
      ro = new RO(() => update());
      try { ro.observe(container); } catch { /* expected: observe on a detached/test container */ }
    }

    function dispose() {
      disposed = true;
      if (ro) { try { ro.disconnect(); } catch { /* expected: observer teardown on a node already gone */ } }
      thumb.removeEventListener('pointerdown', onThumbPointerDown);
      el.removeEventListener('pointermove', onThumbPointerMove);
      el.removeEventListener('pointerup', onThumbPointerUp);
      el.removeEventListener('pointercancel', onThumbPointerUp);
      el.removeEventListener('pointerdown', onTrackPointerDown);
      el.removeEventListener('wheel', onTrackWheel);
      if (el.parentNode) el.parentNode.removeChild(el);
    }

    return { update, dispose, el };
  }

  return Object.freeze({
    createUnifiedScrollbar,
    rowFromFraction,
  });
});
