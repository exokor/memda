// Server-side belt for the duplicate-scrollback bug: while PTY output is in flight,
// primary resizes must NOT reach ptyProcess.resize() (each mid-stream SIGWINCH makes
// the TUI re-emit its in-flight block -> permanent duplicate lines for every viewer).
// Drives the REAL guard functions sliced from server.js:
//   _ptyOutputInFlight / _applyPrimaryPtyResize / _deferPrimaryPtyResizeIfStreaming /
//   _armPtyResizeGuard
// with fake timers + clock. The client has its own hold (stream-resize-policy.js);
// this guard exists because stale tabs / foreign clients bypass the client hold.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const streamResizePolicy = require('../public/js/stream-resize-policy');
const { bottomAnchorClampRows } = require('../lib/state-sync/emit-clamp');
const { turnSettleQuietResizeAction, deferredResizeReleaseDecision } = require('../lib/deferred-resize-quiet-policy');
const { rowsFlapResizeDecision } = require('../lib/rows-flap-debounce');
const { buildPtyResizeAppliedDetail } = require('../lib/geometry-diagnostic-rows');

// handleResize/handleReflow moved verbatim into lib/terminal-attach-geometry.js. Their bodies
// read server.js bindings as `_deps.<name>`; the guard helpers they call stayed in server.js.
const wsHandlerSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8')
  .replace(/\b_deps\./g, '');

function slice(startAnchor, endAnchor, source = serverSrc) {
  const start = source.indexOf(startAnchor);
  const end = source.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return source.slice(start, end);
}

// handleResize moved verbatim into lib/terminal-attach-geometry.js, so the end boundary is
// now the next declaration that still follows the guard block in server.js
// (was '\nfunction handleResize').
const src = slice('const PTY_RESIZE_GUARD_POLL_MS', '\nconst RENDER_CHURN_WINDOW_MS');

function makeHarness() {
  let now = 1_000_000;
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { const t = { fn, at: now + ms, unref() {} }; timers.push(t); return t; };
  const runDueTimers = () => {
    // run timers due at the current clock (newly armed ones included)
    for (let guard = 0; guard < 100; guard++) {
      const due = timers.filter((t) => !t.done && t.at <= now);
      if (!due.length) return;
      for (const t of due) { t.done = true; t.fn(); }
    }
  };
  const resizes = [];
  const headless = [];
  const diags = [];
  const session = {
    id: 'sess-1', // _maybeApplyDeferredResizeOnOutputQuiet derives sessionId from session.id
    ptyProcess: { resize: (c, r) => resizes.push({ cols: c, rows: r, at: now }) },
    cmd: '/usr/local/bin/claude', // agent TUI — the guard is scoped to these
    _ptyCols: 118,
    _ptyRows: 45,
    lastPtyActivity: now - 100, // output 100ms ago: streaming
    _hasSecondaryViewers: false,
  };
  const sessions = new Map([['sess-1', session]]);
  // Trusted input: `src` is this repo's own server.js source (slice-eval convention,
  // same as codex-reconcile-flash-gate.test.js) — no external strings are interpolated.
  const fingerprintRefreshes = [];
  const factory = new Function(
    'streamResizePolicy', 'turnSettleQuietResizeAction', 'deferredResizeReleaseDecision', 'rowsFlapResizeDecision',
    'sessions', 'headlessWorker', 'recordSessionDiagnostic', 'buildPtyResizeAppliedDetail',
    '_scheduleFingerprintRefreshAfterOutputQuiet', '_scheduleSecondaryPush', '_providerIdFromCmd',
    '_resumeQueuedGeometryClaimOnOutputQuiet', 'CTM_PAINT_STALE_RELEASE_ENABLED',
    '_geometryFocusClient', 'bottomAnchorClampRows', 'Date', 'setTimeout',
    '_invalidateHeadlessFingerprintMemo', '_refreshSessionFingerprint',
    src + '\n; return { _ptyOutputInFlight, _applyPrimaryPtyResize, _deferPrimaryPtyResizeIfStreaming, _armPtyResizeGuard, _syncHeadlessEmitClamp, _maybeApplyDeferredResizeOnOutputQuiet };'
  );
  const api = factory(
    streamResizePolicy, turnSettleQuietResizeAction, deferredResizeReleaseDecision, rowsFlapResizeDecision, sessions,
    { postMessage: (m) => headless.push(m) },
    (id, event, details) => diags.push({ id, event, details }),
    buildPtyResizeAppliedDetail,
    () => {}, () => {},
    (cmd) => (String(cmd || '').includes('claude') ? 'claude-code' : 'shell'),
    () => false, true,
    (current) => current?._geometryFocusWs || null,
    bottomAnchorClampRows, { now: () => now }, fakeSetTimeout,
    // _applyPrimaryPtyResize
    // now invalidates the fingerprint memo and fires an immediate heartbeat refresh on
    // every dims change. This guard's own tests are about the deferred-resize/streaming
    // hold, not the fingerprint heartbeat, so both are recorded and left otherwise inert.
    (sessionId) => fingerprintRefreshes.push({ kind: 'invalidate', sessionId }),
    (session) => { fingerprintRefreshes.push({ kind: 'refresh', sessionId: session?.id }); return Promise.resolve(); },
  );
  return {
    api, session, sessions, resizes, headless, diags, fingerprintRefreshes,
    setNow: (t) => { now = t; },
    getNow: () => now,
    advance: (ms) => { now += ms; runDueTimers(); },
    markOutput: () => { session.lastPtyActivity = now; },
  };
}

test('plain shell sessions are never held — SIGWINCH must reach vim/htop promptly', () => {
  const h = makeHarness();
  h.session.cmd = '/bin/zsh'; // streaming output, but not an agent TUI
  const deferred = h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  assert.equal(deferred, false);
});

test('idle session is not deferred — resize applies on the normal path', () => {
  const h = makeHarness();
  h.session.lastPtyActivity = h.getNow() - 60_000; // long quiet
  const deferred = h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  assert.equal(deferred, false);
  assert.equal(h.resizes.length, 0, 'caller applies; the guard itself touches nothing');
});

test('mid-stream rows flap is deferred and a bounce-back cancels it: zero SIGWINCHes', () => {
  const h = makeHarness();
  const deferred = h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  assert.equal(deferred, true);
  assert.equal(h.diags[0].event, 'pty-resize-deferred-streaming');
  // The chrome flap bounces back to the current PTY dims a little later.
  h.advance(2_000); h.markOutput(); // still streaming
  const second = h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 45, 'resize');
  assert.equal(second, false, 'bounce-back is a PTY no-op for the caller');
  assert.equal(h.session._pendingPtyResize, null, 'pending resize cancelled');
  assert.ok(h.diags.some((d) => d.event === 'pty-resize-bounce-cancel'));
  h.advance(60_000);
  assert.equal(h.resizes.length, 0, 'the oscillation cost zero PTY resizes');
});

test('sustained rows flap waits through streaming and applies once on deep quiet', () => {
  const h = makeHarness();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  // Keep output flowing for a minute: the old code would have applied at 1.5s.
  for (let i = 0; i < 30; i++) { h.advance(2_000); h.markOutput(); }
  assert.equal(h.resizes.length, 0, 'no SIGWINCH while output flows');
  // Output stops; deep quiet (15s) elapses -> exactly one resize.
  h.advance(16_000);
  assert.equal(h.resizes.length, 1, 'one resize after deep quiet');
  assert.deepEqual({ cols: h.resizes[0].cols, rows: h.resizes[0].rows }, { cols: 118, rows: 43 });
  assert.equal(h.session._ptyCols, 118);
  assert.equal(h.session._ptyRows, 43);
  assert.ok(h.diags.some((d) => d.event === 'pty-resize-deferred-apply'));
  assert.ok(h.headless.some((m) => m.type === 'resize' && m.rows === 43), 'headless follows the PTY at apply time');
});

// Bottom-anchor emit clamp: while a rows-only SHRINK is HELD, the PTY/mirror stays taller than the
// already-shrunk client, so the worker must emit only the bottom N rows (composer kept) instead of a
// top-aligned full-height frame that CUP-clamps the composer blank. Engage on hold, release on apply.
test('held rows-only SHRINK forwards a bottom-anchor clamp to the worker; apply releases it', () => {
  const h = makeHarness(); // ptyCols 118, ptyRows 45, streaming
  const deferred = h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize'); // client shrank to 43
  assert.equal(deferred, true);
  const engage = h.headless.filter((m) => m.type === 'set-emit-clamp');
  assert.equal(engage.length, 1, 'one clamp message on engage');
  assert.equal(engage[0].rows, 43, 'clamp = the held shrink target (composer stays inside the emitted frame)');
  assert.equal(h.session._headlessEmitClampRows, 43);

  // Output flows then stops; deep quiet applies the resize → PTY catches up → clamp released.
  for (let i = 0; i < 30; i++) { h.advance(2_000); h.markOutput(); }
  h.advance(16_000);
  assert.equal(h.resizes.length, 1, 'resize applied after deep quiet');
  const clampMsgs = h.headless.filter((m) => m.type === 'set-emit-clamp');
  assert.equal(clampMsgs[clampMsgs.length - 1].rows, 0, 'clamp released (0) once the PTY matches the client');
  assert.equal(h.session._headlessEmitClampRows, 0);
});

test('a held GROW is NOT bottom-anchored (client-taller is the orphan-rows path, handled on the client)', () => {
  const h = makeHarness(); // ptyRows 45
  const deferred = h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 48, 'resize'); // grow to 48
  assert.equal(deferred, true);
  assert.equal(h.headless.filter((m) => m.type === 'set-emit-clamp').length, 0, 'grow ⇒ no clamp engaged');
  assert.ok(!h.session._headlessEmitClampRows, 'no clamp stored for a grow');
});

test('a held cols change is NOT bottom-anchored (real resize → width arbitration, not the flap shrink)', () => {
  const h = makeHarness(); // ptyCols 118, ptyRows 45
  const deferred = h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 100, 43, 'resize'); // cols AND rows shrink
  assert.equal(deferred, true);
  assert.equal(h.headless.filter((m) => m.type === 'set-emit-clamp').length, 0, 'cols change ⇒ no clamp engaged');
  assert.ok(!h.session._headlessEmitClampRows, 'no clamp stored when cols also changed');
});

test('real cols change applies PROMPTLY even if output never pauses (no sustained divergence)', () => {
  const h = makeHarness();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 80, 45, 'resize');
  // Output keeps flowing every 500ms (never a lull). A real cols change must reach the
  // PTY within a short coalesce window — holding it long leaves the PTY at the stale
  // wide width while the viewer is narrow, and the reflowed snapshots corrupt.
  h.advance(500); h.markOutput();
  assert.equal(h.resizes.length, 0, 'still inside the coalesce window');
  for (let i = 0; i < 3; i++) { h.advance(500); h.markOutput(); } // past the ~1.5s real max-hold
  assert.equal(h.resizes.length, 1, 'real resize applied promptly, not starved for 10s');
  assert.equal(h.resizes[0].cols, 80);
});

test('coalescing keeps the latest dims and the first queue time', () => {
  const h = makeHarness();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  const q0 = h.session._pendingPtyResize.queuedAt;
  h.advance(3_000); h.markOutput();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 44, 'reflow');
  assert.equal(h.session._pendingPtyResize.rows, 44, 'latest dims win');
  assert.equal(h.session._pendingPtyResize.queuedAt, q0, 'first queue time kept (max-hold bounds total wait)');
});

test('session replaced/closed at poll time: pending dropped, no resize on the dead pty', () => {
  const h = makeHarness();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  h.sessions.delete('sess-1');
  h.advance(60_000);
  assert.equal(h.resizes.length, 0);
  assert.equal(h.session._pendingPtyResize, null);
});

test('_applyPrimaryPtyResize swallows the PTY race-exit errors (EBADF family)', () => {
  const h = makeHarness();
  h.session.ptyProcess = { resize: () => { throw new Error('ioctl(12) failed'); } };
  const ok = h.api._applyPrimaryPtyResize(h.session, 'sess-1', 118, 43);
  assert.equal(ok, false);
});

// W3: _maybeApplyDeferredResizeOnOutputQuiet — hooks a deferred resize into the turn-settle
// output-quiet callback instead of requiring 15s of deep raw-PTY silence. A 1-row flap resize must
// not be held for a whole streaming turn.
test('output-quiet applies a held flap once past the stability floor — no deep-quiet wait needed', () => {
  const h = makeHarness();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  h.advance(2_000); h.markOutput(); // still streaming — well short of the 15s deep-quiet threshold
  h.api._maybeApplyDeferredResizeOnOutputQuiet(h.session);
  assert.equal(h.resizes.length, 0, 'too fresh — under the stability floor');
  h.advance(6_001); h.markOutput(); // total queued age > flapMinHoldMs (8000ms), output still flowing
  h.api._maybeApplyDeferredResizeOnOutputQuiet(h.session);
  assert.equal(h.resizes.length, 1, 'output-quiet applied it without waiting for deep raw-PTY silence');
  assert.deepEqual({ cols: h.resizes[0].cols, rows: h.resizes[0].rows }, { cols: 118, rows: 43 });
  assert.equal(h.session._pendingPtyResize, null);
  assert.ok(h.diags.some((d) => d.event === 'pty-resize-deferred-apply' && d.details.trigger === 'output-quiet'));
});

test('output-quiet respects the bounce-cancel: a proposal equal to current PTY dims drops, not applies', () => {
  const h = makeHarness();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  h.session._pendingPtyResize.rows = 45; // simulate the dims bouncing back to applied without going through the defer path
  h.advance(9_000);
  h.api._maybeApplyDeferredResizeOnOutputQuiet(h.session);
  assert.equal(h.resizes.length, 0, 'bounce-cancel is a drop, not a PTY resize');
  assert.equal(h.session._pendingPtyResize, null);
  assert.ok(h.diags.some((d) => d.event === 'pty-resize-deferred-drop' && d.details.cause === 'bounce-cancel'));
});

test('output-quiet is a no-op when there is no pending resize', () => {
  const h = makeHarness();
  h.api._maybeApplyDeferredResizeOnOutputQuiet(h.session);
  assert.equal(h.resizes.length, 0);
  assert.equal(h.diags.length, 0);
});

test('output-quiet no-ops on a dead/replaced session (never touches a foreign PTY)', () => {
  const h = makeHarness();
  h.api._deferPrimaryPtyResizeIfStreaming(h.session, 'sess-1', 118, 43, 'resize');
  h.sessions.delete('sess-1');
  h.advance(9_000);
  h.api._maybeApplyDeferredResizeOnOutputQuiet(h.session);
  assert.equal(h.resizes.length, 0);
  assert.equal(h.session._pendingPtyResize, null, 'pending cleared for the dead session too');
});

test('structural pin: the turn-settle output-quiet callback consults the deferred-resize hook', () => {
  const settleBody = slice(
    'function _scheduleTurnSettleCleanSnapshotAfterOutputQuiet',
    '\nfunction _fingerprintRefreshEligible',
  );
  assert.ok(settleBody.includes('_maybeApplyDeferredResizeOnOutputQuiet(session)'),
    'the output-quiet timer must attempt to release a pending deferred resize');
});

test('structural pin: handleResize and handleReflow route through the guard', () => {
  const resizeBody = slice('function handleResize', '\nfunction handleReflow', wsHandlerSrc);
  assert.ok(resizeBody.includes('_deferPrimaryPtyResizeIfStreaming(session, msg.id, cols, rows'),
    'handleResize must consult the guard before touching the PTY');
  const reflowBody = slice('function handleReflow', '\nmodule.exports = ', wsHandlerSrc);
  assert.ok(reflowBody.includes('_deferPrimaryPtyResizeIfStreaming'),
    'handleReflow must consult the guard');
  assert.ok(reflowBody.includes('reflow-redraw-downgraded-streaming'),
    'mid-stream redraw:true must downgrade to a plain serialize');
});
