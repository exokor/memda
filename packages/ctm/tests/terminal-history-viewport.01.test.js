'use strict';
// @test-inputs: ../public/js/row-join.js ../public/js/history-painted-rows.js ../public/js/history-scroller.js ../public/js/history-page-fetch.js ../public/js/history-seam-rejoin.js ../public/js/history-app-seam.js ../public/js/terminal-history-viewport.js ../public/css/app.css

// The pure core of the history viewport (public/js/terminal-history-viewport.js).
//
// These cover the arithmetic the DOM controller depends on: the archive/live seam,
// scroll -> absolute-row-range mapping, page retention, and gap markers. Every one of
// them fails if its fix is reverted (they are not "the implementation restated": each
// asserts a property the naive implementation gets wrong -- overlap subtraction,
// clamping at the newest row, retention window, and the "never stitch a hole" rule).

const { test, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const HV = require('../public/js/terminal-history-viewport.js');
const HI = require('../public/js/terminal/history-identity.js');
// term.reset() (RIS, TERMINAL_FULL_RESET_WITH_SCROLLBACK) replaces
// xterm's `lines` (CircularList) object wholesale, silently killing whatever subscribed to
// the OLD one. `fakeLines()` models a single onTrim emitter whose returned disposable
// actually disarms it (trim() after dispose() is a no-op) so a test can prove the OLD
// subscription is truly dead, not merely "not asserted on again".
function fakeLines() {
  let handler = null;
  let disposed = false;
  return {
    onTrim(fn) {
      handler = fn;
      disposed = false;
      return { dispose() { disposed = true; handler = null; } };
    },
    trim(n) { if (!disposed && handler) handler(n); },
    get disposed() { return disposed; },
  };
}
// A bare page warm is not enough any more -- prefetchNewestPage must also
// LOCATE the true seam by content (never trust the raw estimate) and cache
// controller._seamExactRow0 before isArchiveSeamReady can ever report true. This fixture's
// buffer line 0 matches archive row 1001 exactly (no elision, no marker), so the located
// exact value equals the estimate and no second (retry) page fetch is needed.
function fakeLiveTermLines(lines) {
  return {
    buffer: {
      normal: {
        getLine: (i) => (i < lines.length ? { translateToString: () => lines[i] } : undefined),
      },
    },
  };
}
// `_mountOverlay` is the ONLY place `Controller#active` becomes true, entry failures beacon
// instead of leaving the failure silent, and the module `exit()` routes through
// return-to-live. Sandboxed the same way as "history overlay paint resolves..." above, since
// `hasDom` is frozen at first `require()` time and this suite's top-of-file `require` runs
// with no `document` defined.
function sandboxedViewportModule(fetchImpl) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  // _loadOlderTranscriptWindow delegates its body-apply step to
  // history-app-seam.js -- load it into this same sandbox (see appViewSandbox's own note).
  const appSeamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const sandbox = {
    console, setTimeout, clearTimeout,
    document: {
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, append() {}, appendChild() {}, addEventListener() {} }),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    // Minimal real write path (matches the call-time resolution the paint test pins) so any
    // test that drives an actual paint (`_renderTranscript`, `_queueAcknowledgedPaint`) has a
    // working writer without needing its own bespoke vm context.
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryReaderPark: require('../public/js/history-reader-park.js'),
    // Present only when a caller actually needs the transcript
    // fetch path (_loadOlderTranscriptWindow/_transcriptProbe) -- every other test keeps
    // exercising refreshBounds/refreshBounds-adjacent code through its own mocks, same as
    // before, and gets the loud "no fetch wired" failure if it forgot to.
    fetch: fetchImpl || (() => Promise.reject(new Error('sandboxedViewportModule: no fetch wired for this test'))),
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // The seam's page fetch
  // The seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // The seam's page landings anchor through it
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  return sandbox.TerminalHistoryViewport;
}
// ===========================================================================
// The top-edge refusal truth table.
//
// The failure this guards: a Codex session cold-resumed with blank rows
// appended to its archive. At the top of its buffer `handleLiveWheel` refused FOREVER
// ('archive-seam-unlocated') with no chip, no toast, no beacon and nothing in
// session_diagnostics -- and `decideHistorySource`/`archiveCovers` judged coverage by ROW
// COUNT, so the transcript fallback never ran either. Each test below pins one cell of the
// {reason} -> {chip | toast | transcript attempt} + "exactly one beacon reason" table that
// makes that state unreachable.
// ===========================================================================

// A DOM stub rich enough for the affordance chip (dataset/setAttribute/appendChild/remove)
// and a recording `_noteHistoryEntryFailed`, so the chip-vs-toast half of the table is
// driven through the REAL Controller methods rather than asserted on the pure helper alone.
function refusalDomEl(tag) {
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
function refusalSandbox() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const toasts = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    document: {
      createElement: (tag) => refusalDomEl(tag),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    _noteHistoryEntryFailed: (session, errorCode) => { toasts.push({ session, errorCode }); return true; },
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  return { HV: sandbox.TerminalHistoryViewport, toasts, sandbox };
}
/** A live-pane stub whose xterm buffer is parked at the top (viewportY 0, normal buffer). */
function refusalLive(session) {
  const container = refusalDomEl('div');
  return {
    container,
    term: { buffer: { active: { type: 'normal', viewportY: 0, length: 30 }, normal: {} }, rows: 30, blur() {}, focus() {} },
    session: session || {},
  };
}
/**
 * Tests below replace `prefetchNewestPage` with narrow stubs, so hand the real teardown a
 * clean controller: drop the stub first, then `destroy()` -- which is what clears the 10s
 * refusal-window timer (no test leaves a live handle behind).
 */
function refusalTeardown(controller) {
  controller.prefetchNewestPage = () => false;
  controller.destroy();
}
// terminal-history-viewport.js:45 used to capture
// `globalThis.TerminalProjectionWriter || require(...)` into a MODULE-EVAL-TIME const. In
// index.html, terminal-history-viewport.js's <script> tag loads BEFORE terminal-projection-
// writer.js's, so in the real browser that const was permanently null and every history
// overlay paint threw. This test reproduces the actual browser load order in a vm context --
// no `require`, `TerminalProjectionWriter` defined AFTER the module is loaded and attached --
// and drives the real paint call site (_queueAcknowledgedPaint). RED on base: it throws
// TypeError ("Cannot read properties of null (reading 'write')"); GREEN once the writer is
// resolved at call time.
test('history overlay paint resolves TerminalProjectionWriter at call time, not module-load time', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: {
      createElement: () => ({ style: {} }),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    // Deliberately NO `require` and NO `TerminalProjectionWriter` yet -- the exact browser
    // load-order shape: the capturing script runs first, the provider script hasn't
    // executed yet.
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });

  const sandboxedHV = sandbox.TerminalHistoryViewport;
  assert.ok(sandboxedHV, 'module should attach itself to the sandbox global as a UMD root export');

  const controller = sandboxedHV.attach('writer-sess', {});
  assert.ok(controller, 'attach() should produce a controller when a DOM stub is present');

  const writeCalls = [];
  controller.term = { write(data, cb) { writeCalls.push(data); if (cb) cb(); } };
  controller.active = true;

  // The provider's <script> "runs" only NOW -- after the capturing module already loaded.
  sandbox.TerminalProjectionWriter = { write: (term, data, cb) => term.write(data, cb) };

  controller._queueAcknowledgedPaint('writer-payload', () => {});
  assert.deepStrictEqual(writeCalls, ['writer-payload']);
});
test('returnToLiveSeam sets a hold (follow OFF, user-scroll-locked) even when scrolling emits no event', () => {
  const writer = { followMode: true, _userScrollLocked: false };
  const term = { scrollToLine() {}, focus() {} };
  assert.strictEqual(HV.returnToLiveSeam(term, writer), true);
  assert.deepStrictEqual(writer, { followMode: false, _userScrollLocked: true });
});
test('returnToLiveSeam lands the live terminal at its own row 0 -- continuous with the seam -- before focusing it', () => {
  const calls = [];
  const term = {
    scrollToLine(n) { calls.push(['scrollToLine', n]); },
    focus() { calls.push('focus'); },
  };

  assert.strictEqual(HV.returnToLiveSeam(term), true);
  assert.deepStrictEqual(calls, [['scrollToLine', 0], 'focus']);
});
test('history exit uses the position-preserving live-seam transition', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const exitStart = source.indexOf('Controller.prototype.exit');
  const exitEnd = source.indexOf('// ---- DOM', exitStart);
  assert.ok(exitStart >= 0 && exitEnd > exitStart);
  assert.match(source.slice(exitStart, exitEnd), /returnToLiveSeam\(live\.term, live\.writer\)/);
});
test('historyWheelIntent classifies navigation without geometry or device thresholds', () => {
  const cases = [
    [{ deltaX: 0, deltaY: 1 }, 'browse-newer'],
    [{ deltaX: 0, deltaY: 120 }, 'browse-newer'],
    [{ deltaX: 3, deltaY: 4 }, 'browse-newer'],
    [{ deltaX: 0, deltaY: -1 }, 'browse-older'],
    [{ deltaX: 8, deltaY: 2 }, 'ignore'],
    [{ deltaX: 0, deltaY: 10, ctrlKey: true }, 'ignore'],
    [{ deltaX: 0, deltaY: 0 }, 'ignore'],
    [{ deltaX: NaN, deltaY: Infinity }, 'ignore'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(HV.historyWheelIntent(input), expected, JSON.stringify(input));
  }
});
// _renderTranscript's BODY moved to history-app-seam.js's renderTranscript(c)
// (file-size ceiling) -- Controller.prototype._renderTranscript is now a one-line delegate,
// checked separately below; this test follows the paint call into its new home.
test('archive and transcript paints share the acknowledged self-healing xterm write boundary', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const helperStart = source.indexOf('Controller.prototype._queueAcknowledgedPaint');
  const delegateStart = source.indexOf('Controller.prototype._renderTranscript');
  const delegateEnd = source.indexOf('Controller.prototype.exit', delegateStart);
  assert.ok(helperStart >= 0);
  assert.match(source.slice(helperStart, delegateStart), /writer\.write\(targetTerm, payload, function \(\)/);
  assert.match(source.slice(helperStart, delegateStart), /_painted\s*=\s*payload/);
  assert.match(source.slice(helperStart, delegateStart), /setTimeout[\s\S]*150/);
  assert.match(source.slice(delegateStart, delegateEnd), /historyAppSeam\(\)/, 'a one-line delegate to history-app-seam.js');

  const seamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const renderStart = seamSource.indexOf('function renderTranscript(c)');
  const renderEnd = seamSource.indexOf('function resetContinuous', renderStart);
  assert.ok(renderStart >= 0);
  assert.match(seamSource.slice(renderStart, renderEnd), /_queueAcknowledgedPaint\(payload/);
});
test('computeSeam: live pane deeper than the mirror stops history short of lastRow', () => {
  // Mirror 2000, browser xterm holding 10000 rows of scrollback -> the newest 8000
  // archived rows are still on screen in the live pane and must not be repeated.
  const seam = HV.computeSeam({
    archiveFirstRow: 0,
    archiveLastRow: 99999,
    liveScrollbackRows: 10000,
    mirrorRows: 2000,
  });
  assert.strictEqual(seam.overlapRows, 8000);
  assert.strictEqual(seam.topEndRow, 91999);
  assert.strictEqual(seam.totalRows, 92000);
  assert.strictEqual(seam.gapRows, 0);
});
test('computeSeam: live pane shallower than the mirror reports a gap, never hides it', () => {
  // Freshly restored client seeded with 300 rows while the mirror holds 2000: 1700 rows
  // exist in neither the archive nor the browser. That hole is REPORTED.
  const seam = HV.computeSeam({
    archiveFirstRow: 10,
    archiveLastRow: 500,
    liveScrollbackRows: 300,
    mirrorRows: 2000,
  });
  assert.strictEqual(seam.gapRows, 1700);
  assert.strictEqual(seam.overlapRows, 0);
  assert.strictEqual(seam.topEndRow, 500);
});
test('computeSeam: empty / absent archive yields no scrollable history', () => {
  const seam = HV.computeSeam({
    archiveFirstRow: null, archiveLastRow: null, liveScrollbackRows: 0, mirrorRows: 2000,
  });
  assert.strictEqual(seam.totalRows, 0);
});
test('computeSeam: overlap can never eat past the oldest archived row', () => {
  const seam = HV.computeSeam({
    archiveFirstRow: 0, archiveLastRow: 99, liveScrollbackRows: 10000, mirrorRows: 0,
  });
  assert.strictEqual(seam.totalRows, 0);
  assert.ok(seam.topEndRow < seam.firstRow);
});
test('computeWindow: scroll position maps to absolute rows with sub-row offset', () => {
  const w = HV.computeWindow({
    scrollTop: 1000, rowHeight: 20, viewportHeight: 400,
    totalRows: 100000, firstRow: 7, termRows: 30,
  });
  assert.strictEqual(w.startIndex, 50);
  assert.strictEqual(w.startRow, 57);      // firstRow + startIndex
  assert.strictEqual(w.renderRows, 30);
  assert.strictEqual(w.endRow, 86);
  assert.strictEqual(w.offsetPx, 0);
  assert.strictEqual(w.atOldest, false);
  assert.strictEqual(w.atNewest, false);
});
test('computeWindow: a non-integral scroll offset translates the window, it does not round', () => {
  const w = HV.computeWindow({
    scrollTop: 1013, rowHeight: 20, viewportHeight: 400,
    totalRows: 100000, firstRow: 0, termRows: 30,
  });
  assert.strictEqual(w.startIndex, 50);
  assert.strictEqual(w.offsetPx, -13);
});
test('computeWindow: clamps at the newest end and never renders past the archive', () => {
  const w = HV.computeWindow({
    scrollTop: 1e9, rowHeight: 20, viewportHeight: 400,
    totalRows: 100, firstRow: 0, termRows: 30,
  });
  assert.ok(w.atNewest, 'bottom of the history range is the newest archived row');
  assert.ok(w.endRow <= 99, `endRow ${w.endRow} must not exceed the archive`);
});
test('computeWindow: the oldest row is reachable and reports the beginning of history', () => {
  const w = HV.computeWindow({
    scrollTop: 0, rowHeight: 20, viewportHeight: 400,
    totalRows: 100000, firstRow: 4242, termRows: 30,
  });
  assert.strictEqual(w.startRow, 4242);
  assert.ok(w.atOldest);
});
test('historyTermRows: never exceeds the window budget however tall the pane', () => {
  assert.strictEqual(HV.historyTermRows({
    viewportHeight: 100000, rowHeight: 17, windowRows: 200, marginRows: 8,
  }), 200);
  assert.strictEqual(HV.historyTermRows({
    viewportHeight: 340, rowHeight: 17, windowRows: 200, marginRows: 8,
  }), 28); // 20 visible + 8 margin
});
test('rendererCellHeight prefers the canvas renderer cell dimension when .xterm-rows is absent', () => {
  // Canvas xterm has no DOM row elements. The previous archive reader fell through to
  // 13 * 1.2 (15.6px), even when the live terminal renderer had measured 18px cells.
  const canvasLive = {
    _core: { _renderService: { dimensions: { css: { cell: { height: 18 } } } } },
    element: { querySelector: () => null },
    rows: 57,
  };
  assert.strictEqual(HV.rendererCellHeight(canvasLive, 15.6), 18);
});
test('rendererCellHeight keeps a valid caller fallback only when renderer dimensions are unavailable', () => {
  assert.strictEqual(HV.rendererCellHeight({ element: { querySelector: () => null }, rows: 57 }, 18), 18);
});
test('pagesNeeded / retainedPages: read page plus one neighbour each side', () => {
  const needed = HV.pagesNeeded({ startRow: 1200, endRow: 1230, firstRow: 0, pageRows: 500 });
  assert.deepStrictEqual(needed, [1, 2, 3]); // page 2 + older neighbour + trailing
  assert.deepStrictEqual(HV.retainedPages(2), [1, 2, 3]);
  assert.deepStrictEqual(HV.retainedPages(0), [0, 1]); // no negative page
});
test('pageIndexFor is anchored at the archive first row, not at zero', () => {
  assert.strictEqual(HV.pageIndexFor(1000, 1000, 500), 0);
  assert.strictEqual(HV.pageIndexFor(1500, 1000, 500), 1);
});
test('gapMarkersFor: a hole in the requested range is marked, not stitched over', () => {
  const m = HV.gapMarkersFor([{ fromRow: 105, toRow: 109 }], 100, 120);
  assert.strictEqual(m.size, 5);
  assert.strictEqual(m.get(105).rows, 5);
  assert.strictEqual(m.get(105).head, true);
  assert.strictEqual(m.get(106).head, false);
  assert.strictEqual(m.has(104), false);
  assert.strictEqual(m.has(110), false);
});
test('gapMarkersFor: a gap that starts before the window still marks its head', () => {
  const m = HV.gapMarkersFor([{ fromRow: 50, toRow: 200 }], 100, 102);
  assert.strictEqual(m.get(100).head, true, 'the visible top of a straddling gap is labelled');
  assert.strictEqual(m.get(100).rows, 151);
});
// A server-classified (quarantined) gap carries `reason` through
// gapMarkersFor unchanged, and gapMarkerText() renders it as ONE dim
// HistorySegments.SEAM_TEXT.gap(n, reason) separator instead of the plain
// "N rows unavailable" marker; a gap with no reason is unchanged.
test('gapMarkersFor: a reasoned (quarantined) gap carries `reason` through; an unreasoned gap has reason:null', () => {
  const reasoned = HV.gapMarkersFor([{ fromRow: 105, toRow: 109, reason: 'compose' }], 100, 120);
  assert.strictEqual(reasoned.get(105).reason, 'compose');
  const plain = HV.gapMarkersFor([{ fromRow: 105, toRow: 109 }], 100, 120);
  assert.strictEqual(plain.get(105).reason, null);
});
test('gapMarkerText: a fake page response gap with a reason renders ONE dim SEAM_TEXT.gap() row at its head', () => {
  const HistorySegments = require('../public/js/history-segments.js');
  const gaps = HV.gapMarkersFor([{ fromRow: 200, toRow: 259, reason: 'blank-burst' }], 200, 259);
  const headText = HV.gapMarkerText(gaps.get(200));
  assert.strictEqual(headText, '\x1b[2m' + HistorySegments.SEAM_TEXT.gap(60, 'blank-burst') + '\x1b[0m');
  const restText = HV.gapMarkerText(gaps.get(201));
  assert.strictEqual(restText, '', 'only the head row of a gap renders text');
});
test('gapMarkerText: a fake page response gap with no reason renders the unchanged plain "rows unavailable" marker', () => {
  const gaps = HV.gapMarkersFor([{ fromRow: 200, toRow: 259 }], 200, 259);
  const headText = HV.gapMarkerText(gaps.get(200));
  assert.strictEqual(headText, '\x1b[0m\x1b[7m  60 rows unavailable (gap in archive)  \x1b[0m');
});
// Truth table: NO client-side hint any more -- source selection ('archive' vs 'transcript') comes from
// archivedRows/seamLocated alone, the server's own history-window route is what actually
// knows whether a transcript exists. Pulled out as CORE.decideHistorySource specifically so
// this is testable without a DOM/fetch fixture -- the Controller class that calls it
// (refreshBounds()) is DOM-only and not exported, per the module's UMD split (see file header).
test('decideHistorySource: the archive covers -> archive (rows present, seam located)', () => {
  assert.strictEqual(
    HV.decideHistorySource({ archivedRows: 42, seamLocated: true }),
    'archive',
    'archivedRows > 0 and a LOCATED seam is coverage',
  );
});
test('decideHistorySource: a genuinely empty archive -> transcript', () => {
  assert.strictEqual(HV.decideHistorySource({ archivedRows: 0, seamLocated: null }), 'transcript');
  assert.strictEqual(HV.decideHistorySource({ archivedRows: 0, seamLocated: true }), 'transcript',
    'archivedRows === 0 always means transcript, whatever a stale seamLocated tri-state says');
});
test('decideHistorySource: rows present but the seam RAN AND FAILED to locate -> transcript', () => {
  assert.strictEqual(
    HV.decideHistorySource({ archivedRows: 42, seamLocated: false }),
    'transcript',
    'coverage means a LOCATABLE seam, not a row count -- an unlocatable one hands the entry to the transcript source',
  );
});
test('decideHistorySource: rows present but the seam is UNKNOWN (not attempted yet) -> archive', () => {
  assert.strictEqual(HV.decideHistorySource({ archivedRows: 42, seamLocated: null }), 'archive');
  assert.strictEqual(HV.decideHistorySource({ archivedRows: 42, seamLocated: undefined }), 'archive',
    'an unknown seam is not evidence of an absent one -- default to the archive, never guess transcript');
});
// Live-trim identity + seam-clamped no-wait prefetch / refuse-until-ready, split into
// public/js/terminal/history-identity.js
// (terminal-history-viewport.js is at its line ceiling); pure/DOM-light, tested directly.

test('history-identity: clampedArchiveLastRow stops at the identity seam, not the raw archive bound', () => {
  assert.strictEqual(HI.clampedArchiveLastRow(5000, 1001), 1000, 'archiveRow0-1 wins when it is the smaller bound');
  assert.strictEqual(HI.clampedArchiveLastRow(300, 1001), 300, 'the raw bound wins when the archive itself stops first');
  assert.strictEqual(HI.clampedArchiveLastRow(null, 1001), null, 'an invalid raw bound refuses rather than guesses');
  assert.strictEqual(HI.clampedArchiveLastRow(5000, null), null, 'an unknown identity refuses rather than guesses');
});
test('history-identity: archiveSeamPageIndex locates the seam-clamped page, not the raw-bounds page', () => {
  const seamIdx = HI.archiveSeamPageIndex({ firstRow: 0, rawLastRow: 5000, archiveRow0: 1001, pageRows: 500 });
  assert.strictEqual(seamIdx, 2, 'seam row 1000 falls in page 2, not the raw-bounds page (10)');
  assert.strictEqual(
    HI.archiveSeamPageIndex({ firstRow: 0, rawLastRow: 5000, archiveRow0: null, pageRows: 500 }),
    null,
    'unknown identity -> cannot compute a page, must not guess',
  );
});
test('history-identity: trackLiveTrim advances a finite session archiveRow0 by the trimmed count', () => {
  let handler;
  const term = { _core: { buffers: { normal: { lines: { onTrim: (fn) => { handler = fn; return { dispose() {} }; } } } } } };
  const session = { _archiveRow0: 1000 };
  const disposable = HI.trackLiveTrim(term, () => session);
  assert.strictEqual(typeof disposable.dispose, 'function');
  handler(37);
  assert.strictEqual(session._archiveRow0, 1037, 'a trim advances the identity anchor so the seam never opens a hole');
  handler(0);
  assert.strictEqual(session._archiveRow0, 1037, 'a zero-count trim is a no-op');
});
test('history-identity: trackLiveTrim never advances an unknown (null) identity', () => {
  let handler;
  const term = { _core: { buffers: { normal: { lines: { onTrim: (fn) => { handler = fn; return { dispose() {} }; } } } } } };
  const session = { _archiveRow0: null };
  HI.trackLiveTrim(term, () => session);
  handler(10);
  assert.strictEqual(session._archiveRow0, null);
});
test('history-identity: trackLiveTrim returns null when the terminal exposes no core trim hook', () => {
  assert.strictEqual(HI.trackLiveTrim({}, () => ({})), null);
  assert.strictEqual(HI.trackLiveTrim(null, () => ({})), null);
});
test('history-identity: ensureLiveTrim subscribes on the first call', () => {
  const lines = fakeLines();
  const session = { _archiveRow0: 100 };
  const controller = { getLive: () => ({ term: { _core: { buffers: { normal: { lines } } } }, session }) };
  assert.strictEqual(HI.ensureLiveTrim(controller), true);
  lines.trim(5);
  assert.strictEqual(session._archiveRow0, 105);
});
test('history-identity: ensureLiveTrim is a no-op while the lines object is unchanged', () => {
  const lines = fakeLines();
  const session = { _archiveRow0: 0 };
  const controller = { getLive: () => ({ term: { _core: { buffers: { normal: { lines } } } }, session }) };
  HI.ensureLiveTrim(controller);
  assert.strictEqual(HI.ensureLiveTrim(controller), false, 'same lines object -- nothing to heal');
  lines.trim(3);
  assert.strictEqual(session._archiveRow0, 3, 'still tracked by the one original subscription, not double-counted by a second');
});
test('history-identity: ensureLiveTrim self-heals when the terminal replaces its lines object (term.reset()) -- the new emitter is tracked and the old (dead) subscription is disposed', () => {
  const lines1 = fakeLines();
  const lines2 = fakeLines();
  const session = { _archiveRow0: 0 };
  let current = lines1;
  const controller = { getLive: () => ({ term: { _core: { buffers: { normal: { lines: current } } } }, session }) };
  HI.ensureLiveTrim(controller);
  lines1.trim(10);
  assert.strictEqual(session._archiveRow0, 10, 'pre-reset trims tracked normally');

  current = lines2; // simulates term.reset() replacing Buffer/CircularList wholesale
  const changed = HI.ensureLiveTrim(controller);
  assert.strictEqual(changed, true, 'the lines object changed -- must re-subscribe');
  assert.strictEqual(lines1.disposed, true, 'the OLD (dead) subscription must be disposed');

  lines2.trim(7);
  assert.strictEqual(session._archiveRow0, 17, 'further trims on the NEW emitter still advance the identity');
});
// isArchiveSeamReady is now keyed off the LOCATED
// `controller._seamExactRow0`, never the raw seed+trims estimate (session._archiveRow0) --
// elision can make the estimate too low, so "ready" must mean the TRUE seam's page is
// resident, not merely the page the estimate happens to guess.
test('history-identity: isArchiveSeamReady refuses (false) until the exact seam is located', () => {
  const controller = { getLive: () => ({ session: { _archiveRow0: 1001 } }), bounds: { firstRow: 0, lastRow: 5000 }, cfg: { pageRows: 500 }, pages: new Map(), _seamExactRow0: null };
  assert.strictEqual(HI.isArchiveSeamReady(controller), false, 'the estimate alone (no located exact value) is not enough');
});
test('history-identity: isArchiveSeamReady is true only once the seam-clamped page (keyed off _seamExactRow0, not the raw-bounds page) is resident', () => {
  const controller = {
    getLive: () => ({ session: { _archiveRow0: 1001 } }),
    bounds: { firstRow: 0, lastRow: 5000 },
    cfg: { pageRows: 500 },
    pages: new Map(),
    _seamExactRow0: 1001,
  };
  assert.strictEqual(HI.isArchiveSeamReady(controller), false, 'page 2 (the seam page) is not resident yet');
  controller.pages.set(10, { rows: new Map(), gaps: [] }); // the RAW-bounds page -- must not count
  assert.strictEqual(HI.isArchiveSeamReady(controller), false, 'the raw-bounds page landing does not make the seam ready');
  controller.pages.set(2, { rows: new Map(), gaps: [] });
  assert.strictEqual(HI.isArchiveSeamReady(controller), true);
});
test('history-identity: prefetchNewestPage skips the page warm when the identity is unknown', async () => {
  const loaded = [];
  const controller = {
    active: false, v2: null, _entering: false, source: 'archive',
    getLive: () => ({ session: {} }),
    bounds: null, cfg: { pageRows: 500 },
    refreshBounds: () => { controller.bounds = { firstRow: 0, lastRow: 5000 }; controller.source = 'archive'; return Promise.resolve(); },
    loadPage: (idx) => loaded.push(idx),
  };
  assert.strictEqual(HI.prefetchNewestPage(controller, true), true, 'best-effort call itself reports started');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepStrictEqual(loaded, [], 'no page warmed while the identity anchor is unknown -- never guess the wrong page');
});
test('history-identity: prefetchNewestPage warms the seam-clamped page, not the raw-bounds page, and locates the exact seam', async () => {
  const loaded = [];
  const session = { _archiveRow0: 1001 };
  const term = fakeLiveTermLines(['line A', 'line B', 'line C']);
  const controller = {
    active: false, v2: null, _entering: false, source: 'archive',
    getLive: () => ({ session, term }),
    bounds: null, cfg: { pageRows: 500 },
    pages: new Map(),
    refreshBounds: () => { controller.bounds = { firstRow: 0, lastRow: 5000 }; controller.source = 'archive'; return Promise.resolve(); },
    loadPage: (idx) => {
      loaded.push(idx);
      const rows = new Map();
      if (idx === 2) {
        rows.set(1001, { r: 1001, a: 'line A' });
        rows.set(1002, { r: 1002, a: 'line B' });
        rows.set(1003, { r: 1003, a: 'line C' });
      }
      const page = { rows, gaps: [] };
      controller.pages.set(idx, page);
      return Promise.resolve(page);
    },
  };
  HI.prefetchNewestPage(controller, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepStrictEqual(loaded, [2], 'warms the page containing archiveRow0-1 (1000), not the raw lastRow page (10); no retry needed once located');
  assert.strictEqual(controller._seamExactRow0, 1001, 'exact seam located and cached from content, not left at the raw estimate by assumption');
});
test('history-identity: prefetchNewestPage is throttled unless force is passed', () => {
  const controller = {
    active: false, v2: null, _entering: false, source: 'archive', _probedAt: Date.now(),
    getLive: () => ({ session: {} }),
    bounds: null, cfg: { pageRows: 500 },
    refreshBounds: () => Promise.resolve(),
    loadPage: () => {},
  };
  assert.strictEqual(HI.prefetchNewestPage(controller, false), false, 'still inside the 5s throttle window');
  assert.strictEqual(HI.prefetchNewestPage(controller, true), true, 'force bypasses the throttle (the refuse-until-ready gate)');
});
test('Controller._mountOverlay builds the DOM, blurs the live term, focuses el, then sets active -- in that order', () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('mount-order-sess', {});
  const calls = [];
  controller._buildDom = () => {
    calls.push('buildDom');
    assert.strictEqual(controller.active, false, '_buildDom must run before active flips true');
    controller.el = { focus() { calls.push('focus'); } };
  };
  const live = { term: { blur() { calls.push('blur'); } } };

  controller._mountOverlay(live);

  assert.deepStrictEqual(calls, ['buildDom', 'blur', 'focus']);
  assert.strictEqual(controller.active, true);
});
test('Controller.enter() beacons a pre-mount entry failure (no bounds) and mounts nothing', async () => {
  const HVsandboxed = sandboxedViewportModule();
  const beacons = [];
  const controller = HVsandboxed.attach('entry-fail-sess', {
    getLive: () => null, // _enterInner's very first guard refuses before any DOM is touched
    sendDiag: (details) => beacons.push(details),
  });

  const entered = await controller.enter('top-edge');

  assert.strictEqual(entered, false);
  assert.strictEqual(controller.active, false);
  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].source, 'archive');
  assert.strictEqual(typeof beacons[0].ms, 'number');
});
test('module exit(sessionId) routes through Controller._returnToLive() when the overlay is active', () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('exit-route-archive-sess', {});
  controller.active = true;
  let called = 0;
  controller._returnToLive = () => { called += 1; return true; };

  assert.strictEqual(HVsandboxed.exit('exit-route-archive-sess'), true);
  assert.strictEqual(called, 1);
});
test('module exit(sessionId) is false for an unknown session', () => {
  const HVsandboxed = sandboxedViewportModule();
  assert.strictEqual(HVsandboxed.exit('never-attached'), false);
});
// _cleanupOutgoingTabForSurfaceResume (index.html) calls the
// module exit() on EVERY tab switch, active overlay or not -- pre-fix this fell through to
// _returnToLive()/returnToLive(), which unconditionally scroll+focus the live terminal even
// when nothing was ever mounted on the outgoing tab. exit() must be a true no-op when no
// overlay is active: never touch the terminal at all.
test('module exit(sessionId) on an inactive controller is a no-op: no focus, no scroll, no onReturnToLive', () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('exit-inactive-sess', {});
  controller._returnToLive = () => { throw new Error('must not touch the archive path when inactive'); };
  controller.exit = () => { throw new Error('must not call Controller.exit when nothing is mounted'); };

  assert.strictEqual(HVsandboxed.exit('exit-inactive-sess'), false);
});
// The live gate (default opts.focus !== false) still wants
// returnToLive/_returnToLive's scroll+focus handoff; a teardown caller (tab switch) passes
// { focus: false } and must unmount WITHOUT touching the outgoing terminal at all.
test('module exit(sessionId, { focus: false }) unmounts an active overlay without focusing', () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('exit-teardown-archive-sess', {});
  controller.active = true;
  controller._returnToLive = () => { throw new Error('teardown must not take the focusing _returnToLive path'); };
  let exitOptions = null;
  controller.exit = (opts) => { exitOptions = opts; return true; };

  assert.strictEqual(HVsandboxed.exit('exit-teardown-archive-sess', { focus: false }), true);
  assert.deepEqual(exitOptions, { silent: true });
});
// The v2/v3 reader's cross-tab-switch "suspended history" bookmark/resume() went away
// with that reader -- there is no suspended state left to preserve or discard. `resume()` is now a stable
// no-op (never a thrown TypeError against a `.v2` that no longer exists).
test('module resume(sessionId) is a stable no-op now that the v2/v3 reader is gone', async () => {
  const HVsandboxed = sandboxedViewportModule();
  HVsandboxed.attach('resume-noop-sess', {});
  assert.strictEqual(await HVsandboxed.resume('resume-noop-sess'), false);
  assert.strictEqual(await HVsandboxed.resume('never-attached'), false);
});
test('refusalDisposition: every top-edge reason is classified -- transient reasons get the chip, the rest get the toast, and only the two archive-identity reasons fall back to the transcript', () => {
  assert.deepStrictEqual(
    ['bounds-pending', 'seam-pending', 'entry-pending', 'archive-seam-unlocated',
      'archive-identity-unknown', 'transcript-indexing', 'no-history']
      .map((reason) => {
        const d = HV.refusalDisposition(reason);
        return [d.reason, d.surface, d.transcriptFallback];
      }),
    [
      ['bounds-pending', 'chip', false],
      ['seam-pending', 'chip', false],
      // An entry already in flight is transient by construction.
      ['entry-pending', 'chip', false],
      ['archive-seam-unlocated', 'toast', true],
      ['archive-identity-unknown', 'toast', true],
      ['transcript-indexing', 'toast', false],
      ['no-history', 'toast', false],
    ],
  );
  // No refusal is left unreasoned: an absent/blank reason is still named and still
  // surfaces (as a toast), rather than degrading to silence -- but it is flagged unknown so
  // a typo fails a test instead of quietly misreporting.
  assert.deepStrictEqual(HV.refusalDisposition(null), {
    reason: 'unknown', transient: false, surface: 'toast', transcriptFallback: false, known: false,
  });
});
// The decideHistorySource "coverage is a LOCATABLE SEAM, not a row count" truth table
// is now covered by the 4 `decideHistorySource:` tests above (no more
// historySourceHint parameter to thread through this table).

test('_reportRefusal: exactly ONE beacon per reason per 10s window, and a new reason flushes the prior window early instead of merging into it', () => {
  const { HV: HVs } = refusalSandbox();
  const beacons = [];
  const controller = HVs.attach('refusal-beacon-sess', {
    getLive: () => null,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });

  controller._reportRefusal('no-history');
  controller._reportRefusal('no-history');
  assert.deepStrictEqual(beacons, [], 'the window is a rollup: nothing is sent while it is still open');

  controller._reportRefusal('transcript-indexing');
  // NOTE: `details` is built inside the vm sandbox, so its prototype is that realm's --
  // deepStrictEqual would fail on identical values. Compare the fields.
  assert.strictEqual(beacons.length, 1, 'the prior reason flushes when a new one starts');
  assert.strictEqual(beacons[0].event, 'history-entry-refused');
  assert.strictEqual(beacons[0].details.reason, 'no-history');
  assert.strictEqual(beacons[0].details.count, 2, 'ITS own count -- never misattributed to the new reason');
  assert.strictEqual(beacons[0].details.windowMs, 10000);

  assert.strictEqual(controller._flushRefusalWindow(), true);
  assert.strictEqual(beacons.length, 2);
  assert.strictEqual(beacons[1].details.reason, 'transcript-indexing');
  assert.strictEqual(beacons[1].details.count, 1);
  refusalTeardown(controller);
});
test('_reportRefusal: a transient reason shows the loading chip and never toasts; a non-transient reason toasts the reason and shows no chip', () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const live = refusalLive({ id: 'chip-sess' });
  const controller = HVs.attach('chip-sess', { getLive: () => live });
  const chip = () => live.container.children.find((el) => el.className === 'ctm-history-affordance-chip') || null;

  // A transient refusal only ever means "the probe I already started has not landed yet".
  controller._probing = true;
  controller._reportRefusal('seam-pending');
  assert.strictEqual(chip() && chip().textContent, 'Loading older history…');
  assert.deepStrictEqual(toasts, [], 'a *-pending refusal must never claim history is unavailable');

  // The probe landed: the chip has said all it had to say.
  controller._probing = false;
  controller._syncEnterAffordance();
  assert.strictEqual(chip(), null);

  controller._reportRefusal('archive-seam-unlocated');
  assert.deepStrictEqual(toasts.map((t) => t.errorCode), ['archive-seam-unlocated']);
  assert.strictEqual(chip(), null, 'a real refusal is a toast, not a "loading" chip that never resolves');
  refusalTeardown(controller);
});
// `prefetchNewestPage` (history-identity.js) clears
// `_probing` as soon as `refreshBounds()` resolves, BEFORE `loadPage` + `_locateAndCache`
// run -- those are the calls that actually decide whether the crossing can proceed.
// Pre-fix, keying the chip on `_probing` alone made it vanish mid-crossing, well before the
// gesture it was explaining had settled. `_locating` (set for exactly the loadPage+locate
// span) must keep the chip up until the whole crossing -- not just the bounds probe -- ends.
test('chip text: stays up while the bounds probe has resolved but the locate is still pending, and clears once the whole crossing settles', () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const live = refusalLive({ id: 'chip-locating-sess' });
  const controller = HVs.attach('chip-locating-sess', { getLive: () => live });
  const chip = () => live.container.children.find((el) => el.className === 'ctm-history-affordance-chip') || null;

  // Bounds resolved (prefetchNewestPage already cleared _probing) but loadPage/_locateAndCache
  // for this crossing have not settled yet.
  controller._probing = false;
  controller._locating = true;
  controller._reportRefusal('seam-pending');
  assert.strictEqual(chip() && chip().textContent, 'Loading older history…',
    'the chip must survive the crossing, not just the bounds probe');
  assert.deepStrictEqual(toasts, []);

  // The locate settles: nothing left for the chip to explain.
  controller._locating = false;
  controller._syncEnterAffordance();
  assert.strictEqual(chip(), null);
  refusalTeardown(controller);
});
// ---------------------------------------------------------------------------
// Chip overlap: the cheap deterministic guard. The chip used to be
// `position:absolute; top:6px` inside `.term-container`, so it floated over whatever
// terminal row sat at the top of the scroller -- at the seam that row is the in-flow
// "older history · … rows may repeat" divider, which the chip then covered. The fix makes
// it an IN-FLOW band (flex item) that reserves its own space above the scroller. This reads
// the two shipped sources and fails loudly if the chip is ever pinned back over the divider.
// ---------------------------------------------------------------------------
function declarationBlock(cssText, selector) {
  const at = cssText.indexOf(selector);
  assert.notStrictEqual(at, -1, `selector "${selector}" must exist in the source`);
  const open = cssText.indexOf('{', at);
  const close = cssText.indexOf('}', open);
  return cssText.slice(open + 1, close);
}

test('chip overlap: the affordance chip is an in-flow band, never an absolute overlay', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');

  const chipRule = declarationBlock(js, '.ctm-history-affordance-chip');
  assert.doesNotMatch(chipRule, /position\s*:\s*(absolute|fixed)/,
    'the chip must not be an absolute/fixed overlay -- that is exactly the overlap this guards');
  assert.match(chipRule, /position\s*:\s*static/, 'the chip is an in-flow box (or the flow is irrelevant and it is unset)');
  // Reserves its own space in .term-container's flex column and is ordered ABOVE the scroller,
  // so the terminal is pushed down by the band's height while the chip is up.
  assert.match(chipRule, /flex\s*:\s*0\s+0\s+auto/, 'the band reserves its own height (flex: 0 0 auto)');
  assert.match(chipRule, /order\s*:\s*-1/, 'the band sits above .ctm-term-scroller');
  assert.doesNotMatch(chipRule, /(?<![\w-])top\s*:/, 'no fixed top offset -- the band is placed by flex flow, not pinned');

  // The reader-prompt-header override must PUSH the band down (margin-top) rather than pin it
  // back to a fixed `top`, or the absolute header would cover it again. `margin-top` is not a
  // fixed top offset, so the lookbehind excludes a preceding `-` (as in `margin-top`).
  const onRule = declarationBlock(css, '.ctm-reader-prompt-header-on .ctm-history-affordance-chip');
  assert.doesNotMatch(onRule, /(?<![\w-])top\s*:/, 'the header override must not re-introduce a fixed top offset');
  assert.match(onRule, /margin-top\s*:\s*calc\(/, 'the header pushes the band down by its own height');
});

test('chip overlap: the chip is REMOVED from the container when loading finishes, not merely blanked', () => {
  const { HV: HVs } = refusalSandbox();
  const live = refusalLive({ id: 'chip-removal-sess' });
  const controller = HVs.attach('chip-removal-sess', { getLive: () => live });
  const chip = () => live.container.children.find((el) => el.className === 'ctm-history-affordance-chip') || null;

  controller._probing = true;
  controller._reportRefusal('seam-pending');
  const el = chip();
  assert.ok(el, 'the loading chip is mounted while the probe is in flight');
  assert.strictEqual(el.parentNode, live.container);

  // Loading ends: both the bounds probe and the locate have settled, so `_refusalChipText()`
  // returns null and the element must be detached from the DOM -- a removed band cannot cover
  // the divider the way the old overlay did.
  controller._probing = false;
  controller._locating = false;
  controller._syncEnterAffordance();
  assert.strictEqual(chip(), null, 'the chip is gone from the container');
  assert.strictEqual(el.parentNode, null, 'and is truly detached from the DOM, not left in place');
  assert.strictEqual(controller._chipEl, null, 'the controller drops its reference too');
  refusalTeardown(controller);
});
test('handleLiveWheel: the top-edge refuse branch names its reason, beacons it, forces the page warm, and still refuses the gesture', async () => {
  const { HV: HVs } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'wheel-refuse-sess' });
  const controller = HVs.attach('wheel-refuse-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  let forced = 0;
  controller.prefetchNewestPage = (force) => { forced += force === true ? 1 : 0; controller._probing = true; return true; };

  // Cold: no bounds probe has ever landed.
  assert.strictEqual(HVs.handleLiveWheel('wheel-refuse-sess', -120, live.term), false);
  assert.strictEqual(controller.lastRefusal.reason, 'bounds-pending');
  assert.strictEqual(forced, 1, 'the refuse branch still forces the warm the next gesture needs');

  // Bounds known, archive has rows, the seam page is not resident yet.
  controller.bounds = { firstRow: 0, lastRow: 5000 };
  controller._archivedRows = 5001;
  assert.strictEqual(HVs.handleLiveWheel('wheel-refuse-sess', -120, live.term), false);
  assert.strictEqual(controller.lastRefusal.reason, 'seam-pending');

  controller._flushRefusalWindow();
  assert.deepStrictEqual(beacons.map((b) => [b.event, b.details.reason, b.details.count]), [
    ['history-entry-refused', 'bounds-pending', 1],
    ['history-entry-refused', 'seam-pending', 1],
  ], 'exactly one beacon reason each -- the old state (refused forever, nothing recorded) is unreachable');
  refusalTeardown(controller);
});
test('handleLiveWheel: once the locate has RUN AND FAILED the gate stops refusing and hands the entry to enter(), instead of refusing forever', () => {
  const { HV: HVs } = refusalSandbox();
  const live = refusalLive({ id: 'unlocated-sess' });
  const controller = HVs.attach('unlocated-sess', { getLive: () => live });
  controller.bounds = { firstRow: 0, lastRow: 1990 };
  controller._archivedRows = 1991;
  controller._seamLocated = false;   // the failing archive: rows, but no locatable seam
  controller.prefetchNewestPage = () => { throw new Error('must not re-warm a seam already proven unlocatable'); };
  let enteredWith = null;
  controller.enter = (reason) => { enteredWith = reason; return Promise.resolve(true); };

  assert.strictEqual(HVs.handleLiveWheel('unlocated-sess', -120, live.term), true);
  assert.strictEqual(enteredWith, 'top-edge');
  refusalTeardown(controller);
});
// An archived-rows-without-a-located-seam entry REFUSES --
// the transcript is never substituted for a non-covering archive (the segment
// order has the transcript OLDER than the archive, never a stand-in for it). A "re-decide to
// transcript" branch used to sit in enter() right after the one locate attempt; deleted --
// covered by the unlocatable-seam tests below, which now assert the refusal (toast, beacon,
// nothing mounted) and that the transcript fallback is never attempted.

test('enter(): a LOCATED seam wins for the archive', async () => {
  const { HV: HVs } = refusalSandbox();
  const live = refusalLive({ id: 'archive-first-sess' });
  const controller = HVs.attach('archive-first-sess', { getLive: () => live });
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 5000 };
    controller._archivedRows = 5001;
    return controller.bounds;
  };
  controller._seamExactRow0 = 4000;
  controller._seamLocated = true;
  controller.prefetchNewestPage = () => { throw new Error('a located seam needs no further locate'); };
  let innerReason = null;
  controller._enterInner = (reason) => { innerReason = reason; return Promise.resolve(true); };

  assert.strictEqual(await controller.enter('top-edge'), true);
  assert.strictEqual(innerReason, 'top-edge');
  refusalTeardown(controller);
});
test('_enterInner: an unknown archive identity reports the reason and toasts it immediately -- there is no other source left to try', async () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'identity-sess' });
  live.container.querySelector = () => refusalDomEl('div'); // an .xterm is present
  const controller = HVs.attach('identity-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  controller.bounds = { firstRow: 0, lastRow: 5000 };
  controller._archivedRows = 5001;
  controller._seamExactRow0 = null; // resolveArchiveSeamBound refuses

  assert.strictEqual(await controller._enterInner('top-edge', null, true), false);
  assert.strictEqual(controller.lastError, 'archive-identity-unknown');
  assert.deepStrictEqual(toasts.map((t) => t.errorCode), ['archive-identity-unknown']);
  controller._flushRefusalWindow();
  assert.deepStrictEqual(beacons.map((b) => [b.event, b.details.reason]), [
    ['history-entry-refused', 'archive-identity-unknown'],
  ]);
  refusalTeardown(controller);
});
test('an unlocatable seam inside the page warm records the tri-state and REFUSES outright -- no transcript substitution, nothing mounted', async () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'locate-fail-sess' });
  const controller = HVs.attach('locate-fail-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  // The failing shape: the archive serves rows, but none of them match the live buffer's
  // content, so the seam cannot be located at any of the three searched pages.
  live.session._archiveRow0 = 1001;
  live.term.buffer.normal = {
    getLine: (i) => (i < 3 ? { translateToString: () => 'BUFFER_LINE_' + i } : undefined),
  };
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 5000 };
    controller.source = 'archive';
    controller._archivedRows = 5001;
    return controller.bounds;
  };
  controller.loadPage = (idx) => {
    const rows = new Map();
    rows.set(1001, { r: 1001, a: 'ARCHIVE_BLANK' });
    const page = { rows, gaps: [] };
    controller.pages.set(idx, page);
    return Promise.resolve(page);
  };
  // The segment order never substitutes the transcript for a
  // non-covering archive -- enter()'s old re-decide-to-transcript branch is deleted, so a
  // seam-unlocated entry refuses directly and `_enterTranscript` is never reached. Spy
  // (rather than mock a real outcome) to prove that explicitly.
  let transcriptTried = false;
  controller._enterTranscript = async () => { transcriptTried = true; return false; };

  assert.strictEqual(HI.prefetchNewestPage(controller, true), true);
  await controller._prefetchPromise;

  assert.strictEqual(controller.lastError, 'archive-seam-unlocated');
  assert.strictEqual(controller._seamLocated, false, 'the tri-state is what stops decideHistorySource/archiveCovers counting these rows as coverage');
  assert.strictEqual(transcriptTried, false, 'refuses WITHOUT transcript substitution -- _enterTranscript is never attempted');
  assert.strictEqual(controller.active, false, 'nothing mounted');
  assert.deepStrictEqual(toasts.map((t) => t.errorCode), ['archive-seam-unlocated'],
    'the toast names the archive reason');
  controller._flushRefusalWindow();
  const refused = beacons.filter((b) => b.event === 'history-entry-refused');
  assert.deepStrictEqual(refused.map((b) => [b.event, b.details.reason]), [
    ['history-entry-refused', 'archive-seam-unlocated'],
  ], 'the archive refusal is recorded');
  refusalTeardown(controller);
});
test('a background page warm (no gesture waiting) records the tri-state but never toasts or mounts anything on its own', async () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'background-warm-sess' });
  const controller = HVs.attach('background-warm-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  live.session._archiveRow0 = 1001;
  live.term.buffer.normal = { getLine: (i) => (i < 3 ? { translateToString: () => 'BUFFER_LINE_' + i } : undefined) };
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 5000 };
    controller.source = 'archive';
    return controller.bounds;
  };
  controller.loadPage = (idx) => {
    const page = { rows: new Map([[1001, { r: 1001, a: 'ARCHIVE_BLANK' }]]), gaps: [] };
    controller.pages.set(idx, page);
    return Promise.resolve(page);
  };
  assert.strictEqual(HI.prefetchNewestPage(controller, false), true);
  await controller._prefetchPromise;

  assert.strictEqual(controller._seamLocated, false);
  assert.deepStrictEqual(toasts, [], 'nobody asked for older history: a warm is not a refusal');
  assert.deepStrictEqual(beacons, []);
  refusalTeardown(controller);
});
test('reaching the top warms the newest page (not just the bounds), and the affordance re-syncs once it lands', async () => {
  const { HV: HVs } = refusalSandbox();
  const live = refusalLive({ id: 'probe-warms-sess' });
  const controller = HVs.attach('probe-warms-sess', { getLive: () => live });
  const warms = [];
  controller.prefetchNewestPage = (force) => {
    warms.push(force);
    controller._prefetchPromise = Promise.resolve();
    return true;
  };

  controller._syncEnterAffordance();          // the live pane is parked at viewportY 0
  assert.deepStrictEqual(warms, [false], 'the throttled warm, not a bounds-only probe -- so the first wheel can cross from cache');
  await controller._prefetchPromise;
  refusalTeardown(controller);
});
