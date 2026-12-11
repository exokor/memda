'use strict';

// Sidebar active-row reveal: attribution log + the reveal itself.
//
// Classic script: no imports, no build step, no feature flag, no network. The page globals
// (`state` and `_activeSessionPointerActivationIsFresh`) are read lazily, at call time, never at
// load time.
//
// The attribution log answers "who moved the list?"; revealStep (below) moves it — and only it:
// that function's one assignment to the list's scroll offset is this module's whole vocabulary of
// movement. Nothing here walks an ancestor scroller, focuses an element, or starts a timer.
// (This header and revealStep's JSDoc name no API in call form on purpose: the
// source pins grep this file for those names, and a pin must not match a comment.)
//
// The list and the row markup are install-time options:
// install({ list, getActiveId, sidebarOriginFresh, findRow }). `findRow` is the row
// lookup — (list, id) => Element | null — and defaults to the desktop selector below, so a
// desktop install is unaffected.
//
// Always-on ring buffer: every scroll event on #session-list is recorded, oldest dropped
// past LOG_LIMIT entries, readable through CtmSidebarActiveReveal.log.
(function () {
  'use strict';

  const LOG_LIMIT = 200;
  const VISIBLE_TOLERANCE_PX = 1;
  const INTERACTION_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

  // --- module state (one list per document) -------------------------------------------------
  const logBuffer = [];
  let installedList = null;
  let listObserver = null;
  let lifecycleBound = false;
  let armed = false;
  let userSinceLastScroll = false;
  // The offset this module itself wrote. null until the first write, so the
  // 'own' source is reachable only after the module has really moved the list.
  let lastWritten = null;
  let lastScrollTop = 0;
  let lastActiveId = null;
  let batchScheduled = false;
  let batchCount = 0;
  let readActiveId = defaultActiveId;
  let isSidebarOriginFresh = defaultSidebarOriginFresh;
  // The row lookup: a new install on a
  // different list may supply its own `findRow`, because the phone marks its rows differently from
  // the desktop sidebar. Unset, this is the desktop selector below, unchanged.
  let locateRow = findActiveRow;

  function defaultActiveId() {
    // `state` is `const state = window._ctmState = {...}` in public/index.html's inline script.
    // Reading the window property resolves to the same object and cannot throw a TDZ
    // ReferenceError if this module is ever evaluated before that inline script has run.
    const shared = window._ctmState;
    const id = shared ? shared.activeTab : null;
    return id == null ? null : id;
  }

  function defaultSidebarOriginFresh(id) {
    // runtime-20.js declares this at classic-script top level; the typeof guard is what keeps a
    // page without that runtime (or a test double) from throwing.
    return typeof _activeSessionPointerActivationIsFresh === 'function'
      && _activeSessionPointerActivationIsFresh(id, 'sidebar');
  }

  function readOffset(list) {
    const value = Number(list.scrollTop);
    return Number.isFinite(value) ? value : 0;
  }

  function currentActiveId() {
    const id = readActiveId();
    return id == null ? null : id;
  }

  // Same selector pair _projectSessionListSelection uses (public/index.html), and the same
  // CSS.escape for an id that may contain quotes or dots.
  function findActiveRow(list, activeId) {
    if (activeId == null) return null;
    const escaped = CSS.escape(String(activeId));
    return list.querySelector(
      `.session-group[data-session-id="${escaped}"], .session-item[data-session-id="${escaped}"]`,
    );
  }

  function computeActiveVisible(list, activeId) {
    const row = locateRow(list, activeId);
    if (!row) return null;
    const rowBox = row.getBoundingClientRect();
    const listBox = list.getBoundingClientRect();
    return rowBox.top >= listBox.top - VISIBLE_TOLERANCE_PX
      && rowBox.bottom <= listBox.bottom + VISIBLE_TOLERANCE_PX;
  }

  function describeFocus() {
    const el = document.activeElement;
    if (!el || !el.tagName) return 'none';
    const tag = String(el.tagName).toLowerCase();
    const classAttr = typeof el.className === 'string' ? el.className.trim() : '';
    const firstClass = classAttr ? classAttr.split(/\s+/)[0] : '';
    return firstClass ? `${tag}.${firstClass}` : tag;
  }

  /**
   * Pure: all values are in the list's content coordinates, px.
   * Returns null when the row is already fully visible or when the rounded target
   * equals the current offset; otherwise the offset that centres the row, clamped to
   * [0, scrollHeight - clientHeight]. A row taller than the list is top-aligned.
   */
  function computeRevealScrollTop(input) {
    const values = input || {};
    const current = Number(values.scrollTop) || 0;
    const clientHeight = Number(values.clientHeight) || 0;
    const scrollHeight = Number(values.scrollHeight) || 0;
    const rowTop = Number(values.rowTop) || 0;
    const rowHeight = Number(values.rowHeight) || 0;

    const fullyVisible = rowTop >= current - VISIBLE_TOLERANCE_PX
      && rowTop + rowHeight <= current + clientHeight + VISIBLE_TOLERANCE_PX;
    if (fullyVisible) return null;

    const target = rowHeight >= clientHeight ? rowTop : rowTop - (clientHeight - rowHeight) / 2;
    const maxOffset = Math.max(0, scrollHeight - clientHeight);
    const clamped = Math.round(Math.min(Math.max(0, target), maxOffset));
    return clamped === current ? null : clamped;
  }

  // --- one rAF per pending mutation batch ----------------------------------------------

  function scheduleBatch() {
    if (batchScheduled) return;
    batchScheduled = true;
    requestAnimationFrame(runBatch);
  }

  function runBatch() {
    batchScheduled = false;
    batchCount += 1;
    // Never act on a list the user cannot see; rAF is paused while hidden anyway, and the
    // visibilitychange arm below re-checks on return.
    if (document.visibilityState !== 'visible') return;
    const id = currentActiveId();
    if (id !== lastActiveId) {
      lastActiveId = id;
      // (a): a selection the user made by clicking the row is theirs, not the module's.
      if (!isSidebarOriginFresh(id)) armed = true;
    }
    if (armed) revealStep();
  }

  /**
   * Reveal the active row while armed.
   *
   * The module's ONLY write to a scroll offset. No ancestor scroller is touched, no element is
   * focused, no timer is started: the one offset assignment below is the whole move, so
   * nothing outside the list can shift.
   *
   * `lastWritten` is set BEFORE the assignment and then re-read from the element afterwards: the
   * browser may clamp the value, and the resulting scroll event must attribute to 'own' (by value)
   * exactly, or it would be logged as 'other'. A subsequent `handleScroll` therefore never disarms
   * the reveal — only a user gesture does.
   */
  function revealStep() {
    const list = installedList;
    if (!list) return;
    // No active id, or a row that is not rendered (filtered out, collapsed group, beyond the
    // visible-row limit) — nothing to do, and nothing throws.
    const row = locateRow(list, currentActiveId());
    if (!row) return;

    // Content coordinates. The row's top relative to the list's visible box, shifted by
    // the current offset, is the row's offset inside the scrollable content.
    const listBox = list.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    const rowTop = rowBox.top - listBox.top + list.scrollTop;
    const rowHeight = rowBox.height;

    const next = computeRevealScrollTop({
      scrollTop: list.scrollTop,
      clientHeight: list.clientHeight,
      scrollHeight: list.scrollHeight,
      rowTop,
      rowHeight,
    });
    // Already fully visible (±1 px), or the rounded target is where we already are.
    if (next === null) return;

    lastWritten = next;
    list.scrollTop = next;
    // The browser may clamp; the logged value must match what the element really holds.
    lastWritten = list.scrollTop;
  }

  function handleMutations() {
    scheduleBatch();
  }

  // --- the user's gesture takes ownership ----------------------------------------------

  function handleUserInteraction() {
    armed = false;
    userSinceLastScroll = true;
  }

  // --- (b): returning to the page re-arms -------------------------------------------------
  //
  // Each arming path also schedules a batch: a return whose list does not re-render afterwards
  // would otherwise never be checked (the observer is the only other way into `runBatch`).
  // `scheduleBatch` is a no-op while another batch is pending, so re-arming cannot stack rAFs.

  function handleVisibilityChange() {
    if (document.visibilityState !== 'visible') return;
    armed = true;
    scheduleBatch();
  }

  function handlePageShow(event) {
    if (!event || !event.persisted) return;
    armed = true;
    scheduleBatch();
  }

  function handleResume() {
    armed = true;
    scheduleBatch();
  }

  function bindLifecycle() {
    if (lifecycleBound) return;
    lifecycleBound = true;
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pageshow', handlePageShow);
    document.addEventListener('resume', handleResume);
  }

  // --- the attribution ring buffer -----------------------------------------------------

  function handleScroll() {
    const list = installedList;
    if (!list) return;
    const offset = readOffset(list);
    let source;
    if (lastWritten !== null && offset === lastWritten) {
      source = 'own';
    } else if (userSinceLastScroll) {
      source = 'user';
      userSinceLastScroll = false;
    } else {
      source = 'other';
    }
    const activeId = currentActiveId();
    logBuffer.push({
      t: Date.now(),
      scrollTop: offset,
      delta: offset - lastScrollTop,
      vis: document.visibilityState,
      armed,
      activeId,
      activeVisible: computeActiveVisible(list, activeId),
      focusTag: describeFocus(),
      source,
    });
    lastScrollTop = offset;
    if (logBuffer.length > LOG_LIMIT) logBuffer.splice(0, logBuffer.length - LOG_LIMIT);
  }

  function log() {
    // A copy, never the live buffer: the live read must not be able to rewrite history.
    return logBuffer.map((entry) => Object.assign({}, entry));
  }

  function armedFlag() {
    return armed;
  }

  /**
   * An explicit reveal request.
   * Arms the reveal and records the current active id as seen, so the next batch reveals even
   * when the id did not change. Schedules one batch through the existing rAF coalescer.
   * Movement still happens only inside revealStep (reveal only when needed; an absent row is a no-op);
   * a later user gesture still disarms it.
   */
  function reveal() {
    armed = true;
    lastActiveId = currentActiveId();
    scheduleBatch();
  }

  function batchCountHook() {
    return batchCount;
  }

  // --- install ------------------------------------------------------------------------------

  function install(options) {
    const opts = options || {};
    const list = opts.list || document.getElementById('session-list');
    if (!list || typeof list.addEventListener !== 'function') return null;
    // Idempotent per list element: a second install() on the same list adds no observer and no
    // listener, and leaves the buffer/arming state alone.
    if (list._ctmRevealInstalled) return list;
    list._ctmRevealInstalled = true;

    installedList = list;
    if (typeof opts.getActiveId === 'function') readActiveId = opts.getActiveId;
    if (typeof opts.sidebarOriginFresh === 'function') isSidebarOriginFresh = opts.sidebarOriginFresh;
    // How this list names its rows. Left alone, the desktop selector below is what runs.
    if (typeof opts.findRow === 'function') locateRow = opts.findRow;

    lastScrollTop = readOffset(list);
    lastActiveId = currentActiveId();

    list.addEventListener('scroll', handleScroll, { passive: true });
    for (const type of INTERACTION_EVENTS) {
      list.addEventListener(type, handleUserInteraction, { capture: true, passive: true });
    }
    listObserver = new MutationObserver(handleMutations);
    listObserver.observe(list, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    bindLifecycle();
    return list;
  }

  window.CtmSidebarActiveReveal = {
    computeRevealScrollTop,
    install,
    log,
    reveal,
    armed: armedFlag,
    _batchCount: batchCountHook,
  };

  // Self-install. #session-list is static markup, so it is already parsed by the time
  // DOMContentLoaded fires; if it is missing, install is a no-op and nothing throws.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function onReady() { install(); }, { once: true });
  } else {
    install();
  }
})();
