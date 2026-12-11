'use strict';

// DOM-free primitives shared by the history viewport (public/js/terminal-history-viewport.js):
// archive page loading/eviction, the ephemeral history Terminal's construction/resize, and the
// renderer cell-height measurement they both need.
// Deleted the v2/v3 bidirectional reader (history-window-controller.js)
// this module used to also serve -- the cursor/cache/URL-building primitives that existed only
// for that reader (navigationIntent, normalizeResponse, createPageCache,
// createAbsoluteRowPageCache, createGenerationGate, buildUrl, buildV3Url,
// columnsForUsableWidth, captureAnchor, locateAnchor, hasExactAnchor) went with it.
(function initHistoryWindowCore(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryWindowCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryWindowCore() {
  function rendererCellHeight(term, fallback, root) {
    const cell = term && term._core && term._core._renderService
      && term._core._renderService.dimensions && term._core._renderService.dimensions.css
      && term._core._renderService.dimensions.css.cell;
    const rendered = Number(cell && cell.height);
    if (rendered > 0) return rendered;
    const element = (term && term.element) || root;
    const rows = element && element.querySelector && element.querySelector('.xterm-rows');
    const row = rows && rows.firstElementChild;
    const height = row && row.getBoundingClientRect && Number(row.getBoundingClientRect().height);
    if (height > 0) return height;
    const screen = element && element.querySelector && element.querySelector('.xterm-screen');
    const screenHeight = screen && screen.getBoundingClientRect && Number(screen.getBoundingClientRect().height);
    if (screenHeight > 0 && Number(term && term.rows) > 0) return screenHeight / Number(term.rows);
    return Number(fallback) > 0 ? Number(fallback) : 16;
  }

  const HISTORY_VISUAL_OPTIONS = ['theme', 'fontFamily', 'fontSize', 'fontWeight', 'fontWeightBold',
    'lineHeight', 'letterSpacing', 'drawBoldTextInBrightColors', 'minimumContrastRatio'];

  function copyHistoryVisualOptions(target, source) {
    const options = source && source.options || {};
    const copied = {};
    for (const key of HISTORY_VISUAL_OPTIONS) if (options[key] != null) copied[key] = options[key];
    if (target && target.options) Object.assign(target.options, copied);
    return copied;
  }

  function historyTermRows(viewportHeight, rowHeight, windowRows, marginRows) {
    const rh = Number(rowHeight) > 0 ? Number(rowHeight) : 17;
    const visible = Math.max(1, Math.ceil((Number(viewportHeight) || 0) / rh));
    const wanted = visible + Math.max(0, Math.floor(Number(marginRows) || 0));
    return Math.max(1, Math.min(Math.max(1, Math.floor(Number(windowRows) || 1)), wanted));
  }

  // Pure re-measurement -- rowHeight + the proportional scrollTop carry-over across a
  // rowHeight change. Every ResizeObserver tick needs this (both history sources track the
  // live renderer's cell height), but ONLY the archive source also needs a Terminal resize
  // to the sliding viewport+margin window; the transcript source resizes to its own exact
  // rendered-line count instead (`_renderTranscript`). No resize happens here.
  function remeasureHistoryTerminal(input) {
    const value = input || {}; const term = value.term;
    const oldHeight = Number(value.oldHeight) > 0 ? Number(value.oldHeight) : 16;
    const oldTop = Number(value.oldTop) || 0; const row = Math.max(0, Math.floor(oldTop / oldHeight));
    copyHistoryVisualOptions(term, value.liveTerm);
    const rowHeight = rendererCellHeight(value.liveTerm, rendererCellHeight(term, oldHeight));
    return { rowHeight, scrollTop: row * rowHeight + (oldTop - row * oldHeight) * (rowHeight / oldHeight) };
  }

  function resizeHistoryWindow(input) {
    const value = input || {}; const term = value.term;
    const { rowHeight, scrollTop } = remeasureHistoryTerminal(value);
    const rows = historyTermRows(value.viewportHeight, rowHeight, value.windowRows, value.marginRows);
    if (term && rows !== term.rows) {
      try { term.resize(term.cols, rows); } catch { /* expected: terminal disposed during overlay teardown */ }
    }
    return { rowHeight, rows, scrollTop };
  }

  function createHistoryTerminal(TerminalCtor, input) {
    const value = input || {};
    const term = new TerminalCtor({
      cols: value.cols, rows: value.rows, ...copyHistoryVisualOptions(null, value.liveTerm),
      cursorBlink: false, cursorInactiveStyle: 'none', scrollback: 0,
      disableStdin: true, allowProposedApi: true,
    });
    // Width authority pin (rule, packages/shared/terminal-unicode-version.js): '6' is xterm's
    // default, so this is a no-op today -- it just makes the pin visible so a version bump
    // here can't drift from the server-side wrapper (lib/terminal-cell-width.js) unnoticed.
    if (term.unicode) term.unicode.activeVersion = '6';
    return term;
  }

  function loadArchivePage(controller, pageIndex) {
    if (pageIndex < 0 || controller.pages.has(pageIndex) || controller.inflight.has(pageIndex)) {
      return Promise.resolve(controller.pages.get(pageIndex) || controller.inflight.get(pageIndex) || null);
    }
    const seam = controller.seam;
    if (!seam || seam.totalRows <= 0 || controller.inflight.size >= 3) return Promise.resolve(null);
    const from = seam.firstRow + pageIndex * controller.cfg.pageRows;
    if (from > seam.topEndRow) return Promise.resolve(null);
    const count = Math.min(controller.cfg.pageRows, seam.topEndRow - from + 1);
    controller.requestCount += 1;
    const generation = controller._generation;
    const aborter = typeof AbortController === 'function' ? new AbortController() : null;
    if (aborter) controller._aborters.add(aborter);
    if (!controller._archiveAborters) controller._archiveAborters = new Map();
    if (aborter) controller._archiveAborters.set(pageIndex, aborter);
    const request = fetch(controller._url(from, count), { credentials: 'same-origin', signal: aborter && aborter.signal })
      .then((response) => { if (response.ok === false) throw new Error('scrollback_http_' + response.status); return response.text(); })
      .then((body) => {
        const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(body).byteLength : unescape(encodeURIComponent(body)).length;
        if (bytes > controller.cfg.archivePageMaxBytes) throw new Error('scrollback_page_too_large');
        const parsed = JSON.parse(body);
        if (!parsed || parsed.ok !== true) throw new Error(parsed && parsed.error || 'scrollback_unavailable');
        const center = controller._centerPage == null ? pageIndex : controller._centerPage;
        const keep = !controller.active || Math.abs(pageIndex - center) <= 1;
        if (controller._generation !== generation || !keep || aborter?.signal.aborted) return null;
        const rows = new Map(); for (const row of (parsed.rows || [])) rows.set(Number(row.r), row);
        const page = { rows, gaps: Array.isArray(parsed.gaps) ? parsed.gaps : [], complete: parsed.complete === true };
        controller.pages.set(pageIndex, page); controller.lastError = null; return page;
      })
      .catch((error) => {
        if (controller._generation === generation && !aborter?.signal.aborted && !(error && error.name === 'AbortError')) controller.lastError = error && error.message || String(error);
        return null;
      })
      .finally(() => {
        if (controller.inflight.get(pageIndex) === request) controller.inflight.delete(pageIndex);
        if (controller._archiveAborters.get(pageIndex) === aborter) controller._archiveAborters.delete(pageIndex);
        if (aborter) controller._aborters.delete(aborter); controller.scheduleRender();
      });
    controller.inflight.set(pageIndex, request);
    return request;
  }

  // Render dispatches by SOURCE, like
  // history-seek.js currentSegmentRow. A failed transcript page fetch sets lastError and schedules a render
  // that lands on the ARCHIVE renderer, whose error bar is keyed on lastError alone while controller.seam is
  // stale from an earlier archive entry -- so the bar was painted mid-band inside a transcript reader.
  // Returns true when the transcript renderer ran instead and the caller must skip the archive path.
  function renderOtherSource(controller) {
    if (!controller || controller.source !== 'transcript') return false;
    if (controller.errorEl) { controller.errorEl.remove(); controller.errorEl = null; }
    controller._renderTranscript();
    return true;
  }

  function evictArchivePages(controller, centerPage) {
    for (const page of Array.from(controller.pages.keys())) if (Math.abs(page - centerPage) > 1) controller.pages.delete(page);
    for (const [page, aborter] of controller._archiveAborters || []) {
      if (Math.abs(page - centerPage) > 1) { try { aborter.abort(); } catch { /* expected: stale archive request may already settle */ } }
    }
  }

  return {
    rendererCellHeight,
    copyHistoryVisualOptions,
    historyTermRows,
    remeasureHistoryTerminal,
    resizeHistoryWindow,
    createHistoryTerminal,
    loadArchivePage,
    evictArchivePages,
    renderOtherSource,
  };
});
