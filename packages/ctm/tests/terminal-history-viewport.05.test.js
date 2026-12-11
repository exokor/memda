'use strict';
// @test-inputs: ../public/js/row-join.js ../public/js/history-painted-rows.js ../public/js/history-scroller.js ../public/js/history-page-fetch.js ../public/js/history-seam-rejoin.js ../public/js/history-app-seam.js ../public/js/terminal-history-viewport.js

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
// ===========================================================================
// Wheel-history overlay regression:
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
// The "known total 0 refuses without fetching" test is retired -- the v2
// route has no total-count field at all, so `_enterTranscript` no longer has (or needs) a
// fetch guard; the "unknown total => try, then refuse on an actually empty first
// window" is the ONLY refusal path now, covered by the two tests above.


// ===========================================================================
// the app-view seam -- enterAboveApp/exitToApp/prefetchNextSegment/showBoundaryChip. Sandboxed
// the same way as the refusal suite above (hasDom is frozen at the top-of-file require),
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
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // The seam's page fetch
  // reader-seam-rejoin: the seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // The seam's page landings anchor through it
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
test('a body with a top-level reason keeps today\'s behaviour -- the beacon and the toast both carry that exact reason', async () => {
  const anchorCursor = 'anchor-cursor-reason-text';
  const fetchImpl = async (url) => {
    if (!url.includes('cursor=')) {
      return { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: anchorCursor, itemId: 'gen:agent:hash:rt' } } }) };
    }
    return { status: 503, json: async () => ({ ok: false, error: 'history_window_unavailable', state: 'source-missing', reason: 'the rollout is gone' }) };
  };
  const { HV: HVs, toasts } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  const beacons = [];
  const controller = HVs.attach('appview-top-level-reason-sess', {
    getLive: () => live,
    sendDiag: (details, event) => { if (event !== 'history-page-fetch') beacons.push(details); },
  });

  const entered = await controller.enterAboveApp('app-top');

  assert.strictEqual(entered, false);
  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].errorCode, 'history_window_unavailable');
  assert.strictEqual(beacons[0].reason, 'the rollout is gone');
  assert.strictEqual(toasts.length, 1);
  assert.strictEqual(toasts[0].errorCode, 'history_window_unavailable');
  assert.strictEqual(toasts[0].reasonText, 'the rollout is gone', 'the toast copy still appends err.reason verbatim');
});
