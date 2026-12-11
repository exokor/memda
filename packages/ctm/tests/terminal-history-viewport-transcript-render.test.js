'use strict';
// @test-inputs: ../public/js/row-join.js ../public/js/history-painted-rows.js ../public/js/history-scroller.js ../public/js/history-page-fetch.js ../public/js/history-seam-rejoin.js ../public/js/history-app-seam.js ../public/js/terminal-history-viewport.js ../public/js/history-window-core.js

// render() dispatches by source.
//
// THE LIVE BUG: the Term reader was in TRANSCRIPT mode
// (`c.source === 'transcript'`) when a transcript page fetch failed. history-page-fetch.js:139-140 sets
// `c.lastError` and calls `c.scheduleRender()`, which lands on `Controller.prototype.render` — the ARCHIVE
// renderer. Its only guard was `!this.active || !this.term || !this.seam`, and `this.seam` is written once by
// an archive entry (:1049) and never cleared on exit, so a later transcript entry still carried a STALE seam
// and the archive renderer ran inside the transcript reader: it painted an archive payload and appended the
// archive bar `.ctm-history-error-notice` ("Couldn't load older history. Scroll again to retry.") mid-band,
// because `this.lastError` was truthy. Live the code was the refusal `archive-seam-unlocated`.
//
// THE FIX: dispatch first, exactly as history-seek.js's `currentSegmentRow` already does:
// transcript -> `_renderTranscript()` (which owns the correct top-edge failure row) and never the archive
// path; archive -> unchanged.
//
// These four tests are RED before the fix (the archive renderer runs in transcript mode; the archive-path test is green
// both before and after — that is the point of it).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * The DOM stub the sibling viewport suites use (tests/terminal-history-viewport.0[1-5].test.js): rich enough
 * for the overlay band (`appendChild`/`remove`/`className`/`setAttribute`), which is all render() touches.
 */
function domEl(tag) {
  return {
    tagName: tag,
    style: {},
    dataset: {},
    attrs: {},
    children: [],
    parentNode: null,
    className: '',
    textContent: '',
    classList: { add() {}, remove() {} },
    setAttribute(key, value) { this.attrs[key] = value; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) {
      const at = this.children.indexOf(child);
      if (at >= 0) this.children.splice(at, 1);
      child.parentNode = null;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    querySelector() { return null; },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
  };
}

/** The archive-seam shape the live controller carried: a real archive entry, long gone. */
const STALE_SEAM = { firstRow: 1, topEndRow: 84, totalRows: 84, overlapRows: 0, gapRows: 0 };

/**
 * The controller under test, built the way the sibling viewport suites build theirs: the module is loaded
 * into a vm context that HAS a `document` (the module's own `hasDom` is frozen at load time), with the
 * reader stack loaded in index.html's order so `historyWindowCore()`/`historyAppSeam()` resolve to the real
 * hidden-halves rather than to null.
 */
function viewportSandbox() {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8');
  const box = {
    console, setTimeout, clearTimeout, Date,
    document: {
      createElement: (tag) => domEl(tag),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    // The acknowledged paint boundary render() writes through (a real write path, synchronous callback).
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: require('../public/js/history-window-core.js'),
    LiveRowsSerializer: require('../public/js/live-rows-serializer.js'),
    HistoryReaderPark: require('../public/js/history-reader-park.js'),
    Terminal: function FakeHistoryTerminal(opts) { this.cols = opts.cols; this.rows = opts.rows; },
    fetch: () => Promise.reject(new Error('viewportSandbox: no fetch wired for this suite')),
    _noteHistoryEntryFailed: () => true,
  };
  vm.createContext(box);
  vm.runInContext(read('row-join.js'), box, { filename: 'row-join.js' });
  vm.runInContext(read('history-painted-rows.js'), box, { filename: 'history-painted-rows.js' });
  vm.runInContext(read('history-scroller.js'), box, { filename: 'history-scroller.js' });
  vm.runInContext(read('history-page-fetch.js'), box, { filename: 'history-page-fetch.js' });
  vm.runInContext(read('history-seam-rejoin.js'), box, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(read('history-app-seam.js'), box, { filename: 'history-app-seam.js' });
  vm.runInContext(read('terminal-history-viewport.js'), box, { filename: 'terminal-history-viewport.js' });
  return box.TerminalHistoryViewport;
}

/**
 * A controller seated exactly as the live one was: mounted (`active`), with a STALE archive seam, rendered
 * against a minimal seated DOM (the band `el`, the scroller, the two positioned children).
 */
function seatedController(HVs, sessionId, { source, lastError = null, errorEl = null }) {
  const writes = [];
  const term = {
    cols: 80,
    rows: 24,
    write(data, cb) { writes.push(data); if (cb) cb(); },
    resize() {}, dispose() {}, blur() {}, focus() {},
  };
  const controller = HVs.attach(sessionId, { getLive: () => ({ container: domEl('div'), term }), sendDiag: () => {} });
  assert.ok(controller, 'attach() should produce a controller when a DOM stub is present');
  controller.el = domEl('div');
  controller.scrollEl = Object.assign(domEl('div'), { clientHeight: 432, scrollTop: 0 });
  controller.spacerEl = domEl('div');
  controller.windowEl = domEl('div');
  controller.term = term;
  controller.rowHeight = 17;
  controller.termCols = 80;
  controller.seam = Object.assign({}, STALE_SEAM); // stale: written by an earlier archive entry, never cleared on exit
  controller.source = source;
  controller.lastError = lastError;
  controller.active = true;
  if (errorEl) { controller.el.appendChild(errorEl); controller.errorEl = errorEl; }
  return { controller, writes };
}

/** Stub the two renderers render() can reach, so the test measures the DISPATCH and nothing else. */
function stubRenderers(controller) {
  const calls = { transcript: 0, loadPage: [] };
  controller._renderTranscript = () => { calls.transcript += 1; };
  controller.loadPage = (page) => { calls.loadPage.push(page); };
  return calls;
}

const noticeIn = (el) => el.children.find((child) => child.className === 'ctm-history-error-notice');
/** render()'s acknowledged-paint guard timer is the only handle either path can leave behind. */
function teardown(controller) {
  if (controller._paintCheck) { clearTimeout(controller._paintCheck); controller._paintCheck = null; }
}

// ---------------------------------------------------------------------------
// Transcript source + stale seam + lastError -> NO archive bar.
// ---------------------------------------------------------------------------
test('a transcript reader with a stale archive seam and lastError mounts no .ctm-history-error-notice', () => {
  const HVs = viewportSandbox();
  const { controller, writes } = seatedController(HVs, 'seated-a', { source: 'transcript', lastError: 'archive-seam-unlocated' });
  const calls = stubRenderers(controller);

  controller.render();

  assert.strictEqual(noticeIn(controller.el), undefined, 'the archive error bar is never mounted in transcript mode');
  assert.ok(!controller.errorEl, 'no archive errorEl reference is taken');
  assert.strictEqual(calls.transcript, 1, 'the transcript renderer is the one that ran');
  assert.deepStrictEqual(calls.loadPage, [], 'the archive pager was not driven');
  assert.deepStrictEqual(writes, [], 'no archive payload was painted into the history terminal');
  teardown(controller);
});

// ---------------------------------------------------------------------------
// A bar already mounted when render() takes the transcript branch is REMOVED.
// ---------------------------------------------------------------------------
test('render() in transcript mode removes a mounted archive error notice and drops the reference', () => {
  const HVs = viewportSandbox();
  const mounted = domEl('div');
  mounted.className = 'ctm-history-error-notice';
  mounted.setAttribute('role', 'status');
  const { controller } = seatedController(HVs, 'seated-b', { source: 'transcript', lastError: 'archive-seam-unlocated', errorEl: mounted });
  const calls = stubRenderers(controller);
  assert.strictEqual(noticeIn(controller.el), mounted, 'precondition: the bar is mounted on the band');

  controller.render();

  assert.strictEqual(controller.errorEl, null, 'render() dropped the errorEl reference');
  assert.strictEqual(mounted.parentNode, null, 'the bar was detached from the band');
  assert.strictEqual(noticeIn(controller.el), undefined, 'nothing with the archive bar class is left on the band');
  assert.strictEqual(calls.transcript, 1, 'the transcript renderer still ran');
  teardown(controller);
});

// ---------------------------------------------------------------------------
// Dispatch is exactly-once to the transcript renderer and never drives the archive pager.
// ---------------------------------------------------------------------------
test('render() in transcript mode calls _renderTranscript exactly once and loadPage zero times', () => {
  const HVs = viewportSandbox();
  const { controller } = seatedController(HVs, 'seated-c', { source: 'transcript', lastError: 'archive-seam-unlocated' });
  const calls = stubRenderers(controller);

  controller.render();

  assert.strictEqual(calls.transcript, 1, 'exactly one transcript render');
  assert.strictEqual(calls.loadPage.length, 0, 'zero archive page loads');
  teardown(controller);
});

// ---------------------------------------------------------------------------
// The archive path is unchanged — an archive reader with lastError still mounts the bar.
// ---------------------------------------------------------------------------
test('an archive reader with lastError still mounts the notice and still drives the pager', () => {
  const HVs = viewportSandbox();
  const { controller } = seatedController(HVs, 'seated-d', { source: 'archive', lastError: 'archive-seam-unlocated' });
  const calls = stubRenderers(controller);

  controller.render();

  const notice = noticeIn(controller.el);
  assert.ok(notice, 'archive mode keeps today\'s behavior: lastError mounts the notice');
  assert.strictEqual(controller.errorEl, notice, 'the controller holds the mounted notice');
  assert.strictEqual(notice.textContent, 'Couldn\'t load older history. Scroll again to retry.', 'the copy is untouched');
  assert.strictEqual(calls.transcript, 0, 'the archive path never calls the transcript renderer');
  assert.ok(calls.loadPage.length > 0, 'the archive pager is still driven');
  teardown(controller);
});
