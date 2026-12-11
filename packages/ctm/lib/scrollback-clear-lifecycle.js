'use strict';

// Owns ED(3)'s parser/scroll lifecycle. The capture owner keeps archive identity and
// persistence; this module decides which normal-buffer rows are safe to hand it.
function attachClearScrollbackLifecycle(term, {
  isCaptureActive,
  isSuppressed,
  noteWriteComplete,
  captureRemovedRows,
  captureFrontierRow,
  // (reason, rows) => void, optional. Called exactly once per attachment, the first
  // time unavailableRows flips from 0 to >0 -- see markUnavailable() below. `reason`
  // is one of 'missing-line' | 'incomplete-capture' | 'trim-mismatch' | 'frontier-missing'.
  onUnavailable,
}) {
  let csi;
  let scroll;
  let pendingTrimCount = null;
  let needsFrontier = false;
  let unavailableRows = 0;

  function isUnavailable() { return unavailableRows > 0 || needsFrontier; }
  // The first call that takes unavailableRows from 0 to >0 notifies `onUnavailable` --
  // later calls (this attachment is already unavailable) only add to the row count.
  function markUnavailable(rows = 1, reason = 'incomplete-capture') {
    const wasUnavailable = unavailableRows > 0;
    unavailableRows += rows;
    if (!wasUnavailable && typeof onUnavailable === 'function') onUnavailable(reason, rows);
  }

  function captureFrontier() {
    if (!needsFrontier || unavailableRows > 0 || !isCaptureActive() || isSuppressed()) return;
    const normal = term.buffer.normal;
    if (!normal || normal.baseY < 1) return;
    const line = normal.getLine(0);
    if (!line || captureFrontierRow(line) !== true) {
      markUnavailable(1, 'frontier-missing');
      return;
    }
    needsFrontier = false;
  }

  function onEraseInDisplay(params) {
    // Plain CSI 3 J only. DECSED (`CSI ? 3 J`) is a distinct parser identifier and
    // never reaches this handler. Returning false lets xterm's built-in ED handler run.
    if (!Array.isArray(params) || params.length !== 1 || params[0] !== 3) return false;
    if (!isCaptureActive() || unavailableRows > 0 || term.buffer.active.type !== 'normal' || isSuppressed()) return false;
    const count = Math.max(0, Number(term.buffer.normal.baseY) || 0);
    // A no-op ED(3) cannot settle (or invalidate) an existing frontier.
    if (count === 0) return false;
    captureFrontier();
    if (needsFrontier) {
      markUnavailable(1, 'frontier-missing');
      return false;
    }
    // Index 0 is already archived. ED(3) removes [0, count), so retain the
    // post-clear index-0 seam for the next settled normal scroll.
    noteWriteComplete();
    const result = captureRemovedRows(count - 1);
    pendingTrimCount = count;
    needsFrontier = true;
    if (result.incomplete) markUnavailable(count, 'missing-line');
    else if (result.archived !== count - 1) markUnavailable(count, 'incomplete-capture');
    return false;
  }

  // ED(3)'s onTrim fires after xterm advances past the doomed rows. Consume only
  // that exact notification; any mismatch is an explicit archive gap.
  function consumeTrim(count) {
    if (pendingTrimCount === null) return false;
    const expected = pendingTrimCount;
    pendingTrimCount = null;
    if (count !== expected) markUnavailable(expected, 'trim-mismatch');
    return true;
  }

  function bind() {
    csi = term.parser.registerCsiHandler({ final: 'J' }, onEraseInDisplay);
    scroll = term.onScroll(captureFrontier);
  }
  function disposeOne(handle) { try { handle?.dispose?.(); } catch { /* expected: terminal reset may already detach it */ } }
  function rehook() { disposeOne(csi); disposeOne(scroll); bind(); }
  function dispose() { disposeOne(csi); disposeOne(scroll); }

  bind();
  return {
    consumeTrim,
    captureFrontier,
    isUnavailable,
    markUnavailable,
    get unavailableRows() { return unavailableRows; },
    rehook,
    dispose,
  };
}

module.exports = { attachClearScrollbackLifecycle };
