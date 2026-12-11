// Regression coverage: a pending client resize must survive the turn-idle final render.
//
// _forceCleanFinalRenderOnIdle used to probe the mid-stream guard with the PTY's
// OWN dims (_deferPrimaryPtyResizeIfStreaming(session, id, ptyCols, ptyRows, ...)).
// Same-dims can never defer there — but when a legitimate CLIENT resize was pending
// (rows-only flap held for deep quiet), the probe's bounce-cancel branch DESTROYED
// it at exactly the turn-idle moment it had been waiting for. The client re-proposed,
// queuedAt reset, so neither the deep-quiet apply nor the max-hold ever fired, and the
// divergence painted interleaved ghost rows.
//
// The fix: at turn-idle, an existing pending resize is APPLIED (the real SIGWINCH is
// itself the repaint-from-source nudge) instead of cancelled; only a pending that
// bounced back to the current grid is cancelled. Drives the REAL server.js source
// via the slice-eval convention (see pty-resize-guard.test.js).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'attachment.js'), 'utf8');

function slice(startAnchor, endAnchor) {
  const start = serverSrc.indexOf(startAnchor);
  const end = serverSrc.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return serverSrc.slice(start, end);
}

const src = slice('function _forceCleanFinalRenderOnIdle', '\n  runtime.session._forceCleanFinalRenderOnIdle')
  .replace(/runtime\.sessionRegistry/g, 'sessions')
  .replace(/runtime\.(session|_budgetSnapshotPending|recordSessionDiagnostic|_sendCleanSnapshot)/g, '$1');

function makeHarness(over = {}) {
  let now = 1_000_000;
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { const t = { fn, at: now + ms, unref() {} }; timers.push(t); return t; };
  const runDueTimers = () => {
    for (let guard = 0; guard < 100; guard++) {
      const due = timers.filter((t) => !t.done && t.at <= now);
      if (!due.length) return;
      for (const t of due) { t.done = true; t.fn(); }
    }
  };
  const resizes = [];
  const applied = [];
  const cleanSnapshots = [];
  const diags = [];
  const clampSyncs = [];
  const headless = [];
  const session = {
    ptyProcess: { resize: (c, r) => resizes.push({ cols: c, rows: r, at: now }) },
    _ptyCols: 189,
    _ptyRows: 41,
    _activeTurnStartedAt: now - 60_000,
    _pendingPtyResize: null,
    ...over.session,
  };
  const sessions = new Map([['sess-1', session]]);
  // Trusted input: `src` is this repo's own server.js source (slice-eval convention).
  const factory = new Function(
    'session', 'sessions', 'headlessWorker', '_budgetSnapshotPending',
    '_ptyOutputInFlight', '_markCtmUiRefreshActivitySuppression',
    '_applyPrimaryPtyResize', '_syncHeadlessEmitClamp', '_sendCleanSnapshot',
    '_sessionHasOpenTurn', '_noteTurnCompleteSnapshot', 'recordSessionDiagnostic', 'Date', 'setTimeout',
    src + '\n; return _forceCleanFinalRenderOnIdle;'
  );
  const outputInFlight = over.outputInFlight || (() => false);
  const fn = factory(
    session, sessions,
    { postMessage: (m) => headless.push(m) },
    false,
    (s) => outputInFlight(s),
    () => {},
    (s, id, cols, rows) => { applied.push({ cols, rows }); s._ptyCols = cols; s._ptyRows = rows; return true; },
    (s, id) => clampSyncs.push(id),
    (id, ws, opts) => cleanSnapshots.push({ id, opts }),
    () => false,
    () => {},
    (id, event, details) => diags.push({ id, event, details }),
    { now: () => now },
    fakeSetTimeout
  );
  return {
    fn, session, sessions, resizes, applied, cleanSnapshots, diags, clampSyncs, headless,
    advance: (ms) => { now += ms; runDueTimers(); },
  };
}

test('pending client resize is APPLIED at turn-idle, not bounce-cancelled', () => {
  const h = makeHarness();
  h.session._pendingPtyResize = { cols: 189, rows: 43, source: 'resize', queuedAt: 900_000 };
  h.fn('sess-1', 'status-idle');
  assert.deepEqual(h.applied, [{ cols: 189, rows: 43 }], 'canonical apply path drives the PTY to the client dims');
  assert.equal(h.session._pendingPtyResize, null, 'pending consumed');
  const apply = h.diags.find((d) => d.event === 'pty-resize-deferred-apply');
  assert.ok(apply, 'apply recorded');
  assert.equal(apply.details.cause, 'idle-final-render');
  assert.equal(apply.details.rows, 43);
  assert.ok(!h.diags.some((d) => d.event === 'pty-resize-bounce-cancel'),
    'the REGRESSION: a differing pending resize must never be cancelled here');
  assert.equal(h.resizes.length, 0, 'no extra nudge dance — the real SIGWINCH is the repaint nudge');
  // Settled clean snapshot still delivered at the converged grid.
  h.advance(250);
  assert.equal(h.cleanSnapshots.length, 1, 'clean final snapshot still sent');
  assert.match(h.cleanSnapshots[0].opts.reason, /^turn-finished-idle:/);
});

test('pending that bounced back to the current grid is cancelled with zero SIGWINCHes, nudge proceeds', () => {
  const h = makeHarness();
  h.session._pendingPtyResize = { cols: 189, rows: 41, source: 'resize', queuedAt: 900_000 };
  h.fn('sess-1', 'status-idle');
  assert.equal(h.session._pendingPtyResize, null, 'stale bounce pending cleared');
  assert.equal(h.applied.length, 0, 'no dims change applied');
  assert.ok(h.diags.some((d) => d.event === 'pty-resize-bounce-cancel'
    && d.details.source === 'idle-final-render'));
  assert.deepEqual(h.clampSyncs, ['sess-1'], 'held emit clamp released');
  // The normal repaint nudge dance still runs (nudge enter, then restore).
  assert.equal(h.resizes.length, 1, 'nudge enter fired');
  assert.equal(h.resizes[0].cols, 188, 'one-column nudge');
  h.advance(100); // outer 80ms: restore grid, arm the 120ms settle
  assert.equal(h.resizes.length, 2, 'grid restored');
  assert.equal(h.resizes[1].cols, 189);
  h.advance(200); // inner 120ms settle: snapshot
  assert.equal(h.cleanSnapshots.length, 1, 'clean final snapshot sent after settle');
});

test('no pending: plain nudge dance, unchanged behavior', () => {
  const h = makeHarness();
  h.fn('sess-1', 'status-idle');
  assert.equal(h.applied.length, 0);
  assert.equal(h.resizes.length, 1, 'nudge enter fired');
  h.advance(100);
  assert.equal(h.resizes.length, 2);
  h.advance(200);
  assert.equal(h.cleanSnapshots.length, 1);
  assert.equal(h.diags.length, 0, 'no resize diagnostics for the plain nudge');
});

test('output in flight: skip entirely, keep the pending AND un-consume the one-shot token', () => {
  const h = makeHarness({ outputInFlight: () => true });
  h.session._pendingPtyResize = { cols: 189, rows: 43, source: 'resize', queuedAt: 900_000 };
  h.fn('sess-1', 'status-idle');
  assert.ok(h.session._pendingPtyResize, 'pending survives a false-positive idle');
  assert.equal(h.applied.length, 0);
  assert.equal(h.resizes.length, 0, 'no SIGWINCH while output is in flight');
  assert.equal(h.session._idleFinalRenderTurnToken, null,
    'token released so the REAL turn-finish still gets its clean render');
  h.advance(1_000);
  assert.equal(h.cleanSnapshots.length, 0);
});

test('structural pin: idle-final-render must not probe the stream guard with the PTY’s own dims', () => {
  assert.ok(!src.includes('_deferPrimaryPtyResizeIfStreaming(session'),
    'the same-dims probe can never defer but DID bounce-cancel legitimate pending resizes');
  assert.ok(src.includes('_ptyOutputInFlight(session)'), 'in-flight check is direct');
  assert.ok(src.includes("_applyPrimaryPtyResize(session, sessionId, pendCols, pendRows, { site: 'idle-final-render-pending' })"),
    'pending resize routes through the canonical apply path, tagged with its site');
});

// Content-frame-v2 exit banner: the server mirror owns the banner and must be fed it exactly once.
test('server: final-exit snapshot feeds the banner into the mirror once and never double-appends', () => {
  const block = slice('const mirrorHasExitBanner', 'const snapshotResp = {');
  const posts = [];
  const runtime = {
    id: 's1',
    session: {},
    sessionRegistry: { get: () => runtime.session },
  };
  const headlessWorker = { postMessage: (m) => posts.push(m) };
  const _terminalExitBanner = (c) => `\r\n[Process exited with code ${c}]\r\n`;
  const run = (resp, exitBannerIncluded, exitCode) => new Function(
    'runtime', 'headlessWorker', '_terminalExitBanner', 'resp', 'exitBannerIncluded', 'exitCode',
    `${block}; return rawSnapshotResp;`,
  )(runtime, headlessWorker, _terminalExitBanner, resp, exitBannerIncluded, exitCode);

  const first = run({ data: 'BODY' }, true, 0);
  assert.strictEqual(first.data, 'BODY\r\n[Process exited with code 0]\r\n');
  assert.deepStrictEqual(posts, [{ type: 'feed', sessionId: 's1', data: '\r\n[Process exited with code 0]\r\n' }]);

  // A second final snapshot serializes the mirror, which now contains the banner.
  const second = run({ data: 'BODY+BANNER' }, true, 0);
  assert.strictEqual(second.data, 'BODY+BANNER');
  assert.strictEqual(posts.length, 1);

  // A non-final snapshot is untouched.
  const live = run({ data: 'LIVE' }, false, undefined);
  assert.strictEqual(live.data, 'LIVE');
  assert.strictEqual(posts.length, 1);
});

// Content-frame-v2 exit banner: the client never records a banner as rendered when the write was refused.
test('client: a refused lifecycle write is reported skipped, a completed one is not', () => {
  const runtime17Src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-17.js'), 'utf8');
  const start = runtime17Src.indexOf('function _queueTerminalLifecycleWrite');
  const end = runtime17Src.indexOf('function _beginTerminalSnapshotRestore', start);
  assert.ok(start >= 0 && end > start, 'runtime-17 anchors must be present');
  const body = runtime17Src.slice(start, end);
  const make = (status) => {
    const s = { term: {} };
    const results = [];
    const fn = new Function(
      'TERMINAL_LIFECYCLE_WRITE_MAX_WAIT_MS', '_terminalWriteOrSyncActive', '_terminalChunkSizeForWrite',
      '_terminalWriteTracked', 'chunkedWrite', '_terminalRenderCheckFullyRendered', 's', 'onDone',
      `${body}; _queueTerminalLifecycleWrite(s, 'x', 'exit-banner', onDone);`,
    );
    fn(
      5000, () => false, () => 1000,
      (_s, _t, _src, done) => done(status), () => {}, () => {}, s, (r) => results.push(r),
    );
    return results[0];
  };
  assert.strictEqual(make('content-v2-authority').skipped, true);
  assert.strictEqual(make('canceled').skipped, true);
  assert.strictEqual(make('complete').skipped, false);
});
