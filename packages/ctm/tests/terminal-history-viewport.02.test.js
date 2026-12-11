'use strict';
// @test-inputs: ../public/js/row-join.js ../public/js/history-painted-rows.js ../public/js/history-scroller.js ../public/js/history-page-fetch.js ../public/js/history-seam-rejoin.js ../public/js/history-app-seam.js ../public/js/terminal-history-viewport.js

// Pure core of the history viewport (public/js/terminal-history-viewport.js).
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
const TerminalWheel = require('../public/js/terminal-wheel.js');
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
    // Minimal real write path (matches the call-time resolution the writer test above pins) so any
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
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // the seam's page fetch
  // reader-seam-rejoin: the seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // the seam's page landings anchor through it
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  return sandbox.TerminalHistoryViewport;
}
// ===========================================================================
// The top-edge refusal truth table.
//
// The failure this guards: a cold-resumed session with blank rows
// appended to its archive. At the top of its buffer `handleLiveWheel` refuses forever
// ('archive-seam-unlocated') with no chip, no toast, no beacon and nothing in
// session_diagnostics -- and `decideHistorySource`/`archiveCovers` judge coverage by ROW
// COUNT, so the transcript fallback never runs either. Each test below pins one cell of the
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
// The "known total 0 refuses without fetching" test is retired -- the v2
// route has no total-count field at all, so `_enterTranscript` no longer has (or needs) a
// pre-fetch guard; "unknown total => try, then refuse on an actually empty first
// window" is the ONLY refusal path now, covered by the two UNKNOWN-total tests.


// ===========================================================================
// The app-view seam -- enterAboveApp/exitToApp/prefetchNextSegment/showBoundaryChip. Sandboxed
// the same way as the top-edge refusal suite above (hasDom is frozen at the top-of-file require),
// extended with a `Terminal` global (a minimal fake ephemeral history Terminal -- no real
// xterm rendering needed to exercise the fetch/mount/chip/exit plumbing) and a `fetch` this
// suite controls per test.
// ===========================================================================

function FakeHistoryTerminal(opts) {
  this.cols = opts.cols; this.rows = opts.rows; this.options = {};
}
FakeHistoryTerminal.prototype.open = function open() {};
FakeHistoryTerminal.prototype.resize = function resize(cols, rows) { this.cols = cols; this.rows = rows; };
FakeHistoryTerminal.prototype.write = function write(data, cb) { if (cb) cb(); };
FakeHistoryTerminal.prototype.dispose = function dispose() {};
function appViewSandbox(fetchImpl) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  // enterAboveApp/exitToApp/prefetchNextSegment/showBoundaryChip moved to
  // history-app-seam.js -- it must run IN THIS SAME sandbox (not be `require()`d from the
  // outer Node realm) so its own `hasDom`/`document`/`fetch` bind to the sandbox's fakes,
  // not the outer (DOM-less) process's.
  const appSeamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const toasts = [];
  const sandbox = {
    console, setTimeout, clearTimeout, Date,
    document: {
      createElement: (tag) => refusalDomEl(tag),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: require('../public/js/history-window-core.js'),
    LiveRowsSerializer: require('../public/js/live-rows-serializer.js'),
    HistoryReaderPark: require('../public/js/history-reader-park.js'),
    Terminal: FakeHistoryTerminal,
    fetch: fetchImpl || (() => Promise.reject(new Error('appViewSandbox: no fetch wired for this test'))),
    // `reasonText` is the toast copy's own reason suffix (runtime-13.js appends ` — <reasonText>`);
    // recorded so a test can assert the copy is unchanged, not just which code refused.
    _noteHistoryEntryFailed: (session, errorCode, reasonText) => { toasts.push({ session, errorCode, reasonText }); return true; },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // the seam's page fetch
  // reader-seam-rejoin: the seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // the seam's page landings anchor through it
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  return { HV: sandbox.TerminalHistoryViewport, HistoryAppSeam: sandbox.HistoryAppSeam, toasts };
}
/** A live-pane stub shaped like a mouse-claiming alt-screen (Claude fullscreen) session. */
function appViewLive() {
  const container = refusalDomEl('div');
  const xtermEl = refusalDomEl('div');
  container.querySelector = (sel) => (sel === '.xterm' ? xtermEl : null);
  return {
    container,
    term: {
      cols: 80, rows: 24,
      // getLine returns null for every row -- serializeLiveRows then yields `rows` empty
      // strings (right LENGTH, blank content), enough to exercise enterContinuous's own
      // geometry math without a real xterm cell grid.
      buffer: { active: { type: 'alternate', viewportY: 0, baseY: 0, getLine: () => null } },
      blur() {}, focus() {},
    },
  };
}
function chipOn(el) {
  return (el.children || []).find((c) => c.className === 'ctm-history-affordance-chip') || null;
}
// ===========================================================================
// Refusal surfaces. Each of these was a hole
// in the first cut of the top-edge refusal: a refusal that carried a beacon but no user-visible surface, a
// refusal with no reason at all, and a reason read off a string anything could overwrite.
// ===========================================================================

test('a refusal toast surfaces on its own -- no transcript fallback to defer past', async () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'deferred-toast-sess' });
  const controller = HVs.attach('deferred-toast-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 1990 };
    controller._archivedRows = 1991;
    return controller.bounds;
  };
  controller.prefetchNewestPage = () => {
    controller._prefetchPromise = Promise.resolve().then(() => {
      controller._seamLocated = false;
      controller._seamUncoveredReason = 'archive-seam-unlocated';
    });
    return true;
  };
  // A seam-unlocated entry refuses directly -- `_enterInner`/
  // `_enterTranscript` is never reached, so there is nothing to defer past any more. Spy to
  // prove it.
  let transcriptTried = false;
  controller._enterTranscript = async () => { transcriptTried = true; return false; };

  assert.strictEqual(await controller._enterFromGesture('top-edge'), false);

  assert.strictEqual(transcriptTried, false, 'no transcript substitution');
  assert.deepStrictEqual(toasts.map((t) => t.errorCode), ['archive-seam-unlocated'],
    'exactly one toast, naming the archive reason -- never a beacon with no surface');
  controller._flushRefusalWindow();
  const refused = beacons.filter((b) => b.event === 'history-entry-refused');
  assert.deepStrictEqual(refused.map((b) => [b.details.reason, b.details.count]), [['archive-seam-unlocated', 1]]);
  assert.strictEqual(controller._pendingRefusalToast, null, 'the toast is consumed, not left to leak into a later gesture');
  assert.strictEqual(controller.unknownRefusalReasons || 0, 0);
  refusalTeardown(controller);
});
test('a terminal gesture does not mount transcript fallback when its recording cannot be located', async () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const live = refusalLive({ id: 'deferred-ok-sess' });
  const controller = HVs.attach('deferred-ok-sess', { getLive: () => live });
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 1990 };
    controller._archivedRows = 1991;
    return controller.bounds;
  };
  controller.prefetchNewestPage = () => {
    controller._prefetchPromise = Promise.resolve().then(() => {
      controller._seamLocated = false;
      controller._seamUncoveredReason = 'archive-seam-unlocated';
    });
    return true;
  };
  // Named literally -- this is the no-substitution assertion. The archive refuses
  // directly; the transcript fallback is never attempted.
  let transcriptTried = false;
  controller._enterTranscript = async () => { transcriptTried = true; return false; };

  assert.strictEqual(await controller._enterFromGesture('top-edge'), false);
  assert.strictEqual(transcriptTried, false, 'the transcript fallback is never mounted/attempted');
  assert.strictEqual(controller.active, false, 'nothing mounted');
  assert.deepStrictEqual(toasts.map((t) => t.errorCode), ['archive-seam-unlocated']);
  assert.strictEqual(controller._pendingRefusalToast, null);
  refusalTeardown(controller);
});
test('a wheel that arrives while an entry is in flight is a reasoned entry-pending refusal -- chip, one beacon window, no toast', async () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'entry-pending-sess' });
  const controller = HVs.attach('entry-pending-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  controller._entering = true;      // an entry (e.g. the refusal path's own awaited locate) is in flight
  controller._probing = true;       // ...and the probe it is waiting on has not landed
  const chip = () => live.container.children.find((el) => el.className === 'ctm-history-affordance-chip') || null;

  assert.strictEqual(HVs.handleLiveWheel('entry-pending-sess', -120, live.term), false);
  assert.strictEqual(HVs.handleLiveWheel('entry-pending-sess', -120, live.term), false);

  assert.strictEqual(controller.lastRefusal.reason, 'entry-pending');
  assert.strictEqual(HVs.refusalDisposition('entry-pending').transient, true);
  assert.strictEqual(chip() && chip().textContent, 'Loading older history…');
  assert.deepStrictEqual(toasts, [], 'the entry it is waiting on will report its own reason -- this one never toasts');
  controller._flushRefusalWindow();
  assert.deepStrictEqual(beacons.map((b) => [b.details.reason, b.details.count]), [['entry-pending', 2]],
    'ONE 10s window for the whole burst, not one beacon per tick');
  assert.strictEqual(controller.unknownRefusalReasons || 0, 0);
  refusalTeardown(controller);
});
test('the coverage gate reports the reason carried on the tri-state, never a stale lastError', async () => {
  const { HV: HVs } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'reason-attribution-sess' });
  const controller = HVs.attach('reason-attribution-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 1990 };
    controller._archivedRows = 1991;
    return controller.bounds;
  };
  // The locate ran and failed with an UNLOCATED seam...
  controller._seamLocated = false;
  controller._seamUncoveredReason = 'archive-seam-unlocated';
  // enter() re-attempts a locate when the seam is not yet located; keep this test's
  // pre-set tri-state stable instead of letting a real (unmocked) locate overwrite it.
  controller.prefetchNewestPage = () => { controller._prefetchPromise = Promise.resolve(); return true; };
  // A seam-unlocated entry refuses directly -- `_enterTranscript` is never
  // reached. Spy to prove it (this test's OWN focus, reason attribution, is unaffected).
  let transcriptTried = false;
  controller._enterTranscript = async () => { transcriptTried = true; return false; };
  // ...and afterwards something unrelated (a failed archive page, a transcript window, even
  // a clipboard denial -- they all write this field) left a DIFFERENT string behind.
  controller.lastError = 'archive-identity-unknown';
  assert.strictEqual(await controller.enter('top-edge'), false);
  assert.strictEqual(transcriptTried, false, 'no transcript substitution');
  controller._flushRefusalWindow();
  const refused = beacons.filter((b) => b.event === 'history-entry-refused');
  assert.deepStrictEqual(refused.map((b) => b.details.reason), ['archive-seam-unlocated'],
    'attribution follows the evidence, not whatever wrote lastError most recently');
  refusalTeardown(controller);
});
test('a background warm with no identity estimate marks the archive uncovered under its own reason, silently', async () => {
  const { HV: HVs, toasts } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'no-estimate-sess' });
  const controller = HVs.attach('no-estimate-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  // No `_archiveRow0` on the session at all: the content locate has nothing to centre on.
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 5000 };
    controller.source = 'archive';
    return controller.bounds;
  };
  controller.loadPage = () => { throw new Error('no page may be warmed without an identity estimate'); };

  assert.strictEqual(HI.prefetchNewestPage(controller, true), true);
  await controller._prefetchPromise;

  assert.strictEqual(controller._seamLocated, false, 'the gate must stop waiting for a locate that can never run');
  assert.strictEqual(controller._seamUncoveredReason, 'archive-identity-unknown');
  assert.deepStrictEqual(toasts, [], 'a warm is not a refusal');
  assert.deepStrictEqual(beacons, []);
  refusalTeardown(controller);
});
test('locating the seam clears the uncovered reason along with the tri-state', async () => {
  const { HV: HVs } = refusalSandbox();
  const live = refusalLive({ id: 'reason-cleared-sess' });
  const controller = HVs.attach('reason-cleared-sess', { getLive: () => live });
  live.session._archiveRow0 = 1001;
  live.term.buffer.normal = { getLine: (i) => (i < 3 ? { translateToString: () => 'line ' + i } : undefined) };
  controller._seamLocated = false;
  controller._seamUncoveredReason = 'archive-seam-unlocated';
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 5000 };
    controller.source = 'archive';
    return controller.bounds;
  };
  controller.loadPage = (idx) => {
    const rows = new Map([[1001, { r: 1001, a: 'line 0' }], [1002, { r: 1002, a: 'line 1' }], [1003, { r: 1003, a: 'line 2' }]]);
    const page = { rows, gaps: [] };
    controller.pages.set(idx, page);
    return Promise.resolve(page);
  };

  assert.strictEqual(HI.prefetchNewestPage(controller, false), true);
  await controller._prefetchPromise;

  assert.strictEqual(controller._seamExactRow0, 1001);
  assert.strictEqual(controller._seamLocated, true);
  assert.strictEqual(controller._seamUncoveredReason, null, 'a located seam must not leave a stale "uncovered" reason behind');
  refusalTeardown(controller);
});
test('destroy() removes the chip and starts nothing during teardown', () => {
  const { HV: HVs } = refusalSandbox();
  const live = refusalLive({ id: 'teardown-chip-sess' });
  const controller = HVs.attach('teardown-chip-sess', { getLive: () => live });
  const chip = () => live.container.children.find((el) => el.className === 'ctm-history-affordance-chip') || null;
  controller._probing = true;
  controller._reportRefusal('seam-pending');
  assert.ok(chip(), 'precondition: the transient chip is up');

  controller.prefetchNewestPage = () => { throw new Error('teardown must never start a probe'); };
  controller.destroy();

  assert.strictEqual(chip(), null);
  assert.strictEqual(controller._destroyed, true);
  // A late affordance sync (an in-flight onScroll, a resolving prefetch chain) must also
  // stay inert rather than re-mounting a chip on a controller that is gone.
  controller._syncEnterAffordance();
  assert.strictEqual(chip(), null);
});
test('REFUSAL_REASONS is the frozen, complete vocabulary and every classified reason is a member', () => {
  assert.deepStrictEqual(Object.values(HV.REFUSAL_REASONS).slice().sort(), [
    // app-view-covers-all --
    // enterAboveApp's own refusal when the server reports no compact-boundary anchor.
    'app-view-covers-all', 'archive-identity-unknown', 'archive-seam-unlocated', 'bounds-pending',
    'entry-pending', 'no-history', 'seam-pending', 'transcript-indexing',
  ]);
  assert.ok(Object.isFrozen(HV.REFUSAL_REASONS));
  for (const reason of Object.values(HV.REFUSAL_REASONS)) {
    assert.strictEqual(HV.refusalDisposition(reason).known, true, reason);
  }
  assert.deepStrictEqual(HV.REFUSAL_TRANSIENT_REASONS.slice().sort(),
    ['bounds-pending', 'entry-pending', 'seam-pending']);
  // A typo is a BUG, not a silent misreport: refusalDisposition flags it and
  // _reportRefusal counts it (asserted as 0 in every other test in this file).
  assert.strictEqual(HV.refusalDisposition('archive-seam-unlocatd').known, false);
});
// Pin the two
// new client-diag events emitted by public/js/terminal-history-viewport.js.

test('seam beacon (a): enter() success on the archive path emits exactly one history-seam-crossing {from:buffer,to:archive}', async () => {
  const { HV: HVs } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'seam-archive-sess' });
  const controller = HVs.attach('seam-archive-sess', {
    getLive: () => live,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  controller.refreshBounds = async () => {
    controller.bounds = { firstRow: 0, lastRow: 5000 };
    controller._archivedRows = 5001;
    return controller.bounds;
  };
  controller._seamExactRow0 = 4000;
  controller._seamLocated = true;
  controller.prefetchNewestPage = () => { throw new Error('a located seam needs no further locate'); };
  // Real DOM mount (_mountOverlay/_buildDom) is exercised elsewhere (top-edge refusal suite above); this
  // pins enter()'s own emit hook, which runs after _enterInner resolves, so a narrow
  // stub here is the same pattern the existing archive-success tests already use.
  controller._enterInner = () => Promise.resolve(true);

  assert.strictEqual(await controller.enter('top-edge'), true);
  assert.strictEqual(controller.source, 'archive');

  const crossings = beacons.filter((b) => b.event === 'history-seam-crossing');
  assert.strictEqual(crossings.length, 1);
  assert.strictEqual(crossings[0].details.from, 'buffer');
  assert.strictEqual(crossings[0].details.to, 'archive');
  assert.strictEqual(typeof crossings[0].details.gestureMs, 'number');
  assert.ok(crossings[0].details.gestureMs >= 0);
  assert.strictEqual(typeof crossings[0].details.firstPaintMs, 'number');
  assert.ok(crossings[0].details.firstPaintMs >= 0);
  assert.strictEqual(typeof crossings[0].details.prefetched, 'boolean');
  // The module no longer invents a `provider` -- the attach site merges the
  // session's kind in (public/index.html's sendDiag, asserted separately below). The literal was
  // `provider: 'unknown'`, so every landing was unsplittable by provider.
  assert.ok(!('provider' in crossings[0].details), 'the viewport module must not carry a provider field');
  refusalTeardown(controller);
});
test('seam beacon (b): _enterTranscript success emits exactly one history-seam-crossing {from:archive,to:transcript}', async () => {
  const { HV: HVs } = refusalSandbox();
  const beacons = [];
  const live = refusalLive({ id: 'seam-transcript-sess' });
  const controller = HVs.attach('seam-transcript-sess', {
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  controller._buildDom = () => {
    controller.el = { focus() {} };
    controller.spacerEl = { style: {} };
    controller.scrollEl = { scrollTop: 0, scrollHeight: 100, removeEventListener() {} };
  };
  controller._loadOlderTranscriptWindow = async () => ({ ok: true, rows: 1 });

  assert.strictEqual(await controller._enterTranscript('top-edge', live), true);

  const crossings = beacons.filter((b) => b.event === 'history-seam-crossing');
  assert.strictEqual(crossings.length, 1);
  assert.strictEqual(crossings[0].details.from, 'archive');
  assert.strictEqual(crossings[0].details.to, 'transcript');
  assert.strictEqual(typeof crossings[0].details.gestureMs, 'number');
  assert.strictEqual(typeof crossings[0].details.firstPaintMs, 'number');
  refusalTeardown(controller);
});
// The crossing beacon carries this open's skeletonMs and travelPx; the
// transcript URL asks the Codex lane for 256 KiB of source bytes per page (the Claude lane ignores it).
test('_emitSeamCrossing adds skeletonMs and travelPx (numbers, 0 before any reader mounted); _transcriptUrl carries &maxBytes=262144', () => {
  const HVsandboxed = sandboxedViewportModule();
  const beacons = [];
  const controller = HVsandboxed.attach('crossing-sess', { sendDiag: (details, event) => beacons.push({ event, details }) });
  controller._emitSeamCrossing('appView', 'transcript', Date.now());
  assert.strictEqual(beacons[0].details.skeletonMs, 0);
  assert.strictEqual(beacons[0].details.travelPx, 0);
  controller._skeletonMs = 412.6; controller._travelPx = 9000.4;
  controller._emitSeamCrossing('transcript', 'appView', Date.now());
  assert.strictEqual(beacons[1].details.skeletonMs, 413);
  assert.strictEqual(beacons[1].details.travelPx, 9000);
  assert.match(controller._transcriptUrl('cur', 500, 'older'), /[?&]maxRows=500&maxBytes=262144&/);
  assert.match(controller._transcriptUrl(null, 40, 'newer'), /direction=newer&maxRows=40&maxBytes=262144/);
});
test('seam beacon (c): 3 _onScroll events + one render raf emit exactly one history-scroll-latency {segment, samples:3, numeric p50/p95}', () => {
  const HVsandboxed = sandboxedViewportModule();
  const beacons = [];
  const controller = HVsandboxed.attach('scroll-latency-sess', {
    sendDiag: (details, event) => beacons.push({ event, details }),
  });

  // Fake timers shared by the raf fallback (scheduleRender's `setTimeout(fn, 16)` path, since
  // this sandbox defines no requestAnimationFrame) and the recorder's own idle timer -- no
  // real timers anywhere in this test.
  const timers = [];
  const fakeSetTimeout = (fn) => { const t = { fn }; timers.push(t); return t; };
  const fakeClearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
  const fireAll = () => { const due = timers.splice(0); for (const t of due) t.fn(); };

  // Replace the production recorder (built at construction time with the real Date.now/
  // setTimeout) with one wired to the fake clock above -- same factory, same emit mapping
  // terminal-history-viewport.js itself uses (the recorder's injected
  // setTimeoutFn/clearTimeoutFn and now).
  // This copy mirrors the module exactly -- the module's `provider: 'unknown'`
  // literal is deleted, so the copy drops it too.
  controller._scrollLatency = TerminalWheel.createWheelGestureRecorder({
    now: () => 0,
    idleMs: 300,
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
    emit: (m) => controller.sendDiag({
      segment: controller.source === 'transcript' ? 'transcript' : 'archive',
      samples: m.details.events,
      p50: m.details.rttP50,
      p95: m.details.rttP95,
    }, 'history-scroll-latency'),
  });
  controller.active = true;
  controller.source = 'archive';
  controller.render = () => {};

  controller._onScroll();
  controller._onScroll();
  controller._onScroll();
  fireAll(); // fires the one scheduled raf (noteApplied), then the recorder's idle timer (emit)

  const latencies = beacons.filter((b) => b.event === 'history-scroll-latency');
  assert.strictEqual(latencies.length, 1);
  assert.strictEqual(latencies[0].details.segment, 'archive');
  assert.strictEqual(latencies[0].details.samples, 3);
  assert.strictEqual(typeof latencies[0].details.p50, 'number');
  assert.strictEqual(typeof latencies[0].details.p95, 'number');
  // Same as the crossing beacon -- no provider from the module.
  assert.ok(!('provider' in latencies[0].details), 'the scroll-latency beacon must not carry a provider field');
});
// ===========================================================================
// The two
// reader beacons named a constant `provider: 'unknown'`, which could not be split by provider
// without a cross-DB join, and the attach site -- the only place that owns
// the session id -- now merges the session's agent kind instead. Global lookups are forbidden
// inside the viewport module, so the module stays provider-free and the seam is at the
// `sendDiag` the caller injects.
// ===========================================================================

test('_emitSeamCrossing sends no provider key, and the module source holds no hard-coded provider literal', () => {
  const HVsandboxed = sandboxedViewportModule();
  const beacons = [];
  const controller = HVsandboxed.attach('provider-crossing', { sendDiag: (details, event) => beacons.push({ event, details }) });

  controller._emitSeamCrossing('archive', 'transcript', Date.now());

  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].event, 'history-seam-crossing');
  assert.strictEqual(beacons[0].details.from, 'archive');
  assert.ok(!('provider' in beacons[0].details), 'the crossing beacon carries no provider of its own');

  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  assert.doesNotMatch(source, /provider:\s*'unknown'/, "the `provider: 'unknown'` literals are deleted, not shadowed");
});
test('the TerminalHistoryViewport.attach sendDiag merges the session kind from _clientAgentTypeForSession', () => {
  // Follows the same index.html-as-text pattern as tests/history-app-seam.test.js's
  // deleted-symbol guard: the attach site is shipped source, so it is read, not required.
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const attachAt = html.indexOf('TerminalHistoryViewport.attach(');
  assert.ok(attachAt >= 0, 'the viewport attach call exists in public/index.html');
  const sendDiagAt = html.indexOf('sendDiag:', attachAt);
  assert.ok(sendDiagAt > attachAt, 'the attach call still injects sendDiag (option injection)');
  const sendDiagLine = html.slice(sendDiagAt, html.indexOf('\n', sendDiagAt));
  assert.match(sendDiagLine, /_clientAgentTypeForSession\(/, 'the attach site names the session kind');
  assert.match(sendDiagLine, /provider:/, 'and merges it into the beacon details as `provider`');
  // The beacon's own details are what the caller passed, plus that one merged field.
  assert.match(sendDiagLine, /Object\.assign\(\{\}, details, \{ provider:/, 'details are spread, never replaced wholesale');
  assert.match(sendDiagLine, /unknown/, "a session that is gone reports 'unknown'");
});
// ===========================================================================
// ONE reader. The v2/v3 transcript
// overlay (history-window-controller.js) is deleted; the viewport's own Controller is the
// only reader, mounted through the one `_mountOverlay` gate, with a separator row drawn
// through the same writer as every other transcript row.
// ===========================================================================

test('the transcript segment renders SEAM_TEXT.transcript as the LAST row of the reader content (the seam is crossed at the newest edge, not the oldest)', () => {
  const HistorySegments = require('../public/js/history-segments.js');
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('seam-last-row-sess', {});
  const writes = [];
  const resizeCalls = [];
  controller.term = {
    rows: 5, cols: 80,
    resize(cols, rows) { resizeCalls.push([cols, rows]); this.rows = rows; },
    write(data, cb) { writes.push(data); if (cb) cb(); },
  };
  controller.termCols = 80;
  // _renderTranscript now sizes spacerEl to the rendered content (the fix for the
  // absolutely-positioned history window never contributing to the spacer's own height).
  controller.spacerEl = { style: {} };
  controller.windowEl = { style: {} };
  const Pages = require('../public/js/history-transcript-pages.js');
  controller._transcriptModel = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(controller._transcriptModel, 0, { rows: ['first loaded line', 'second loaded line'], olderCursor: null });

  controller._renderTranscript();

  assert.strictEqual(writes.length, 1);
  const header = '\x1b[H\x1b[2J';
  // The separator is no longer `\x1b[2m` dim -- it is
  // drawn full-pane-width, steel blue (38;5;110), via the shared `HistorySegments.seamRow`
  // helper every seam drawer now goes through.
  const expectedSeamRow = HistorySegments.seamRow(HistorySegments.SEAM_TEXT.transcript, controller.termCols);
  const body = writes[0].slice(header.length);
  const renderedLines = body.split('\r\n');
  assert.strictEqual(renderedLines.length, 3, '1 separator + 2 loaded lines = 3 rendered lines');
  assert.strictEqual(renderedLines[renderedLines.length - 1], expectedSeamRow,
    'the seam separator is the LAST row of the whole reader content, full-width and not dim');
  assert.ok(expectedSeamRow.startsWith('\x1b[38;5;110m'), 'steel-blue, not dim');
  assert.ok(!expectedSeamRow.startsWith('\x1b[2m'), 'not dim');
  // Rows = EXACTLY the rendered line count. term.rows started at 5, content is 3 lines,
  // so the shrink to 3 must actually happen -- no Math.max(this.term.rows, ...) padding.
  assert.deepStrictEqual(resizeCalls, [[80, 3]]);
});
test('_renderTranscript resizes to exactly the rendered line count on BOTH grow and shrink, invalidates `_painted` only when the row count actually changes, and sizes the spacer to rows * rowHeight', () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('geometry-sess', {});
  const resizeCalls = [];
  controller.term = {
    rows: 1, cols: 80,
    resize(cols, rows) { resizeCalls.push(rows); this.rows = rows; },
    write(data, cb) { if (cb) cb(); },
  };
  controller.spacerEl = { style: {} };
  controller.windowEl = { style: {} };
  controller.rowHeight = 17;
  const Pages = require('../public/js/history-transcript-pages.js');

  // Grow: 1 -> 4 rows (3 content lines + 1 separator).
  controller._transcriptModel = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(controller._transcriptModel, 0, { rows: ['a', 'b', 'c'], olderCursor: null });
  controller._renderTranscript();
  assert.strictEqual(controller.term.rows, 4, 'rows === lines.length exactly on grow');
  assert.deepStrictEqual(resizeCalls, [4]);
  assert.strictEqual(controller._painted, null, '_painted invalidated -- the row count changed');
  assert.strictEqual(controller.spacerEl.style.height, (4 * 17) + 'px');

  // Re-render with the SAME content: no row-count change, so `_painted` must be left alone
  // (the paint's own value from `_queueAcknowledgedPaint`, not re-nulled by _renderTranscript).
  controller._painted = 'sentinel-unrelated-rerender';
  controller._renderTranscript();
  assert.deepStrictEqual(resizeCalls, [4], 'no resize call when the row count is unchanged');
  assert.strictEqual(controller._painted, 'sentinel-unrelated-rerender',
    '_renderTranscript must not touch `_painted` when wantRows === term.rows');

  // Shrink: 4 -> 2 rows (1 content line + 1 separator) -- no blank band left below.
  controller._transcriptModel = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(controller._transcriptModel, 0, { rows: ['a'], olderCursor: null });
  controller._renderTranscript();
  assert.strictEqual(controller.term.rows, 2, 'rows === lines.length exactly on shrink too');
  assert.deepStrictEqual(resizeCalls, [4, 2]);
  assert.strictEqual(controller._painted, null, '_painted invalidated -- the row count changed again');
  assert.strictEqual(controller.spacerEl.style.height, (2 * 17) + 'px');
});
test('one reader (b): with decideHistorySource -> transcript the reader mounts via _mountOverlay exactly once and isActive is true', async () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('mount-once-sess', {});
  let mountCalls = 0;
  const originalMount = controller._mountOverlay.bind(controller);
  controller._mountOverlay = function _mountOverlay(live) { mountCalls += 1; originalMount(live); };
  controller._buildDom = () => {
    controller.el = { focus() {} };
    controller.spacerEl = { style: {} };
    controller.scrollEl = { scrollTop: 0, scrollHeight: 100, removeEventListener() {} };
  };
  controller._loadOlderTranscriptWindow = async () => ({ ok: true, rows: 1 });
  const live = { term: { blur() {} } };

  const entered = await controller._enterTranscript('top-edge', live);

  assert.strictEqual(entered, true);
  assert.strictEqual(mountCalls, 1, 'exactly one _mountOverlay call -- the only place `active` becomes true');
  assert.strictEqual(controller.active, true);
  assert.strictEqual(HVsandboxed.isActive('mount-once-sess'), true);
});
test('one reader (c): exit() restores focus with no v2 field on the controller', () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('no-v2-field-sess', {});
  assert.equal('v2' in controller, false, 'the v2/v3 reader is deleted -- Controller carries no v2 field at all');
  controller.active = true;
  let called = 0;
  controller._returnToLive = () => { called += 1; return true; };

  assert.strictEqual(HVsandboxed.exit('no-v2-field-sess'), true);
  assert.strictEqual(called, 1, 'exit() restores focus via the position-preserving live-seam transition');
});
// ===========================================================================
// Render-test findings against the real dev server.
// ===========================================================================

test('_emitEntryFailureBeacon(null) does not throw (a null `error` used to crash reading `.httpStatus` off it)', () => {
  const HVsandboxed = sandboxedViewportModule();
  const beacons = [];
  const controller = HVsandboxed.attach('null-error-beacon-sess', {
    sendDiag: (details, event) => beacons.push({ event, details }),
  });

  // Capture the clock read into a variable before the assertion
  // line, rather than reading Date.now() inline in the assert -- _emitEntryFailureBeacon's
  // `startedAt` argument only needs A timestamp, not the real wall clock, for this test.
  const startedAt = 0;
  assert.doesNotThrow(() => controller._emitEntryFailureBeacon('transcript', null, startedAt));

  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].details.httpStatus, null);
  assert.strictEqual(beacons[0].details.errorCode, 'unknown');
});
test('_enterTranscript with an UNKNOWN total (probe never landed) tries the first window -- a 503 there unmounts, beacons the real server error, and never guesses "no history"', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 503,
    json: async () => ({ ok: false, error: 'history_window_unavailable' }),
  });
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const beacons = [];
  const live = { term: { blur() {} } };
  const pageFetches = [];
  const controller = HVsandboxed.attach('unknown-total-503-sess', {
    getLive: () => live,
    sendDiag: (details, event) => (event === 'history-page-fetch' ? pageFetches : beacons).push({ event, details }),
  });
  controller.source = 'transcript';
  assert.strictEqual(controller.transcriptTotal, undefined, 'precondition: the probe never ran');
  controller._buildDom = () => {
    controller.el = { focus() {} };
    controller.spacerEl = { style: {} };
    controller.scrollEl = { scrollTop: 0, scrollHeight: 100, removeEventListener() {} };
  };

  const entered = await controller._enterTranscript('top-edge', live);

  assert.strictEqual(entered, false);
  assert.strictEqual(controller.active, false, 'a failed first window must unmount, not leave a retryable overlay');
  assert.strictEqual(controller.lastError, 'history_window_unavailable');
  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].details.source, 'transcript');
  assert.strictEqual(beacons[0].details.httpStatus, 503);
  assert.strictEqual(beacons[0].details.errorCode, 'history_window_unavailable');
  // The failed first window is ONE history-page-fetch row, never retried (the entry refuses on it).
  assert.deepStrictEqual(pageFetches.map((b) => [b.details.index, b.details.attempt, b.details.outcome]), [[0, 1, 'failed']]);
});
test('_enterTranscript with an UNKNOWN total mounts once the first window actually returns rows', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, rows: ['row 0', 'row 1'], toMessageOffset: 0, totalMessages: 2 }),
  });
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const controller = HVsandboxed.attach('unknown-total-rows-sess', {});
  controller.source = 'transcript';
  assert.strictEqual(controller.transcriptTotal, undefined, 'precondition: the probe never ran');
  controller._buildDom = () => {
    controller.el = { focus() {} };
    controller.spacerEl = { style: {} };
    controller.scrollEl = { scrollTop: 0, scrollHeight: 100, removeEventListener() {} };
    controller.term = { rows: 5, cols: 80, resize() {}, write(data, cb) { if (cb) cb(); } };
  };
  const live = { term: { blur() {} } };

  const entered = await controller._enterTranscript('top-edge', live);

  assert.strictEqual(entered, true);
  assert.strictEqual(controller.active, true);
  assert.strictEqual(controller._transcriptModel.pages.get(0).length, 2);
});
test('_renderTranscript sizes the spacer to the model\'s totalRows() -- known rows + the virtual not-yet-fetched slot -- and the prepend scroll-preservation delta is real', async () => {
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    if (call === 1) {
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true, version: 2, source: 'transcript',
          rows: Array.from({ length: 100 }, (_, i) => `row ${i}`),
          olderCursor: 'cursor-1', reachedStart: false,
        }),
      };
    }
    return {
      ok: true, status: 200,
      json: async () => ({
        ok: true, version: 2, source: 'transcript',
        rows: Array.from({ length: 50 }, (_, i) => `older row ${i}`),
        olderCursor: null, reachedStart: true,
      }),
    };
  };
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const controller = HVsandboxed.attach('spacer-height-sess', {});
  controller._buildDom = () => {
    controller.el = { focus() {} };
    controller.spacerEl = { style: {} };
    controller.windowEl = { style: {} };
    // Mirror the real DOM relationship this fix relies on -- `scrollEl.scrollHeight`
    // is derived from its content box (the spacer), so the fake tracks `spacerEl.style.height`
    // via a getter instead of a static field (a static field would let the delta math below
    // pass even if the production code never actually wired the two together). The `scrollTop`
    // setter clamps to [0, scrollHeight] -- a real DOM element always does this; the virtual
    // slot can make totalRows() SHRINK once it resolves smaller than the placeholder assumed
    // (the spacer's virtual height is tolerated exactly as the scrollbar tolerates it), and a
    // real browser clamping the resulting negative scrollTop back to 0 is exactly what this
    // test's second assertion below relies on.
    let scrollTop = 0;
    controller.scrollEl = {
      get scrollTop() { return scrollTop; },
      set scrollTop(v) { scrollTop = Math.max(0, Math.min(Number(v) || 0, this.scrollHeight)); },
      get scrollHeight() { return parseInt(controller.spacerEl.style.height, 10) || 0; },
      removeEventListener() {},
    };
    controller.term = { rows: 5, cols: 80, resize() {}, write(data, cb) { if (cb) cb(); } };
    // `rowHeight` is always the renderer's measured cell height by the time
    // `_enterTranscript` runs in production (`_buildHistoryTerm`'s `rendererCellHeight()`,
    // called from the real `_mountOverlay` -> `_buildDom`) -- fix it at a known value here
    // since this test's `_buildDom` override skips the real xterm measurement.
    controller.rowHeight = 18;
  };
  const live = { term: { blur() {} } };

  const entered = await controller._enterTranscript('top-edge', live);

  assert.strictEqual(entered, true);
  // totalRows() = 100 known rows + a full pageRows(500) virtual slot (olderCursor is
  // still non-null -- there really is more transcript, size unknown) + 1 separator = 601 rows
  // * 18px = 10818px. This is the change from the old accumulator (which had no virtual
  // placeholder and would have sized to exactly 101 rows here).
  assert.strictEqual(controller.spacerEl.style.height, '10818px');
  assert.strictEqual(controller.scrollEl.scrollTop, 10818,
    'entry scrolls to the bottom AFTER the spacer height is set, so scrollHeight is real');

  // Simulate the user scrolling to the top edge, triggering the next older-window fetch.
  controller.scrollEl.scrollTop = 0;
  const outcome = await controller._loadOlderTranscriptWindow();

  assert.strictEqual(outcome.ok, true);
  assert.strictEqual(outcome.rows, 50);
  // reachedStart:true resolves the virtual slot to 0: totalRows() = 150 known rows + 0 virtual
  // + 1 separator = 151 rows * 18px = 2718px -- the placeholder's estimate (500) was larger
  // than the real remainder (50), so the spacer SHRINKS.
  assert.strictEqual(controller.spacerEl.style.height, '2718px');
  // The scroll-preserve delta (prevScrollTop + (newScrollHeight - prevScrollHeight)) computes
  // 0 + (2718 - 10818) = -8100 here; a real DOM scrollTop setter clamps that back to 0, which
  // is the fake's own clamping above and the correct real-browser outcome.
  assert.strictEqual(controller.scrollEl.scrollTop, 0);
});
test('enterAboveApp refuses app-view-covers-all when the server anchor is null, and mounts nothing', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: null } }) };
  };
  const { HV: HVs, toasts } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  const controller = HVs.attach('appview-null-sess', { getLive: () => live, sendDiag: () => {} });

  const entered = await controller.enterAboveApp('app-top');

  assert.strictEqual(entered, false);
  assert.strictEqual(controller.active, false);
  assert.strictEqual(controller.lastError, 'app-view-covers-all');
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0], /direction=older/);
  assert.strictEqual(toasts.length, 1);
  assert.strictEqual(toasts[0].errorCode, 'app-view-covers-all');
});
test('enterAboveApp mounts once from the compact-boundary anchor, its first request carries the anchor cursor, and the transcript chip shows then fades', async () => {
  const calls = [];
  const anchorCursor = 'anchor-cursor-token';
  const fetchImpl = async (url) => {
    calls.push(url);
    if (!url.includes('cursor=')) {
      return { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: anchorCursor, itemId: 'gen:agent:hash:5' } } }) };
    }
    assert.ok(url.includes('cursor=' + anchorCursor), 'the first older window request carries the anchor cursor');
    return { status: 200, json: async () => ({ ok: true, rows: ['[Conversation compacted]'], olderCursor: null, reachedStart: true }) };
  };
  // No hardcoded real-clock delay -- the sandbox's `setTimeout` is
  // captured at vm-context-creation time, so enabling mock timers BEFORE building the
  // sandbox makes showBoundaryChip's own CHIP_MS/fade timers fake ones `mock.timers.tick`
  // can advance synchronously.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { HV: HVs } = appViewSandbox(fetchImpl);
    const live = appViewLive();
    const controller = HVs.attach('appview-anchor-sess', { getLive: () => live, sendDiag: () => {} });

    const entered = await controller.enterAboveApp('app-top');

    assert.strictEqual(entered, true);
    assert.strictEqual(controller.active, true);
    assert.strictEqual(controller._appViewSegment, true);
    // Exactly two requests: the anchor probe, then the anchor cursor's own first window --
    // _prefetchAppViewAnchor's warm page is consumed directly, no third round trip.
    assert.strictEqual(calls.length, 2);

    const chip = chipOn(controller.el);
    assert.ok(chip, 'the transcript boundary chip is shown on mount');
    assert.strictEqual(chip.textContent, 'Re-drawn from transcript');

    // Two ticks: the CHIP_MS timer's own callback schedules a SECOND (fade) timer, which a
    // single tick() call does not also process -- advance past each boundary separately.
    mock.timers.tick(1500); // CHIP_MS
    mock.timers.tick(350); // fade (300) + margin
    assert.strictEqual(controller._boundaryChipEl, null, 'the chip is gone after CHIP_MS + the fade');
    assert.strictEqual(chipOn(controller.el), null);
  } finally {
    mock.timers.reset();
  }
});
test('enterAboveApp reports a REAL request/parse error exactly like _enterTranscript does -- its own code and toast, a beacon, and NOT the generic app-view-covers-all reason', async () => {
  const calls = [];
  const anchorCursor = 'anchor-cursor-token-err';
  const fetchImpl = async (url) => {
    calls.push(url);
    if (!url.includes('cursor=')) {
      return { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: anchorCursor, itemId: 'gen:agent:hash:err' } } }) };
    }
    // The first older window's own request fails server-side -- a real error, distinct from
    // "there genuinely is nothing older" (rows === 0 with ok: true).
    return { status: 503, json: async () => ({ ok: false, error: 'history_window_unavailable', state: 'retryable-error' }) };
  };
  const { HV: HVs, toasts } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  const beacons = [];
  const controller = HVs.attach('appview-first-window-error-sess', { getLive: () => live, sendDiag: (details, event) => { if (event !== 'history-page-fetch') beacons.push(details); } });

  const entered = await controller.enterAboveApp('app-top');

  assert.strictEqual(entered, false);
  assert.strictEqual(controller.active, false);
  assert.strictEqual(controller.lastError, 'history_window_unavailable', 'the real server error code, not app-view-covers-all');
  assert.notStrictEqual(controller.lastError, 'app-view-covers-all');
  assert.strictEqual(beacons.length, 1, '_emitEntryFailureBeacon still fires exactly like the anchor-null/empty-rows refusals');
  assert.strictEqual(beacons[0].source, 'transcript');
  assert.strictEqual(beacons[0].errorCode, 'history_window_unavailable');
  assert.strictEqual(beacons[0].httpStatus, 503);
  assert.strictEqual(toasts.length, 1, 'toasted directly -- no fallback chain exists above enterAboveApp to defer to');
  assert.strictEqual(toasts[0].errorCode, 'history_window_unavailable');
});
test('enterAboveApp still refuses app-view-covers-all when the first window is genuinely empty (ok: true, rows: []) -- unchanged behaviour', async () => {
  const anchorCursor = 'anchor-cursor-token-empty';
  const fetchImpl = async (url) => {
    if (!url.includes('cursor=')) {
      return { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: anchorCursor, itemId: 'gen:agent:hash:empty' } } }) };
    }
    return { status: 200, json: async () => ({ ok: true, rows: [], olderCursor: null, reachedStart: true }) };
  };
  const { HV: HVs, toasts } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  const beacons = [];
  const controller = HVs.attach('appview-first-window-empty-sess', { getLive: () => live, sendDiag: (details) => beacons.push(details) });

  const entered = await controller.enterAboveApp('app-top');

  assert.strictEqual(entered, false);
  assert.strictEqual(controller.active, false);
  assert.strictEqual(controller.lastError, 'app-view-covers-all');
  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].source, 'transcript');
  assert.strictEqual(toasts.length, 1);
  assert.strictEqual(toasts[0].errorCode, 'app-view-covers-all');
});
