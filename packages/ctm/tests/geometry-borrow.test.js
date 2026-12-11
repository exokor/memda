'use strict';

// The phone borrows
// the terminal's columns while its prompt card shows the pane.
//
// The borrow module is driven directly, and the two SERVER seams it has to hold against --
// `_applyPrimaryPtyResize`'s gate and the wedge actor's forced convergence -- are sliced
// out of the real composed server source and evaluated, never re-implemented (the same slice-eval
// convention as tests/pty-resize-guard.test.js).
//
// TWO composition facts the slices force on us, both verified against the composed source:
//   * `tools/logical-source` rule 1 strips the `S.` prefix, so `S.geometryBorrow` reads as the bare
//     `geometryBorrow` in the composed text -- a slice harness must pass it as a parameter;
//   * the `typeof S === 'object'` guard in front of it keeps a harness with NO `S` seam inert (that is
//     exactly why tests/pty-resize-guard.test.js and tests/headless-fingerprint-memo-resize.test.js,
//     which evaluate these functions without an `S`, still pass unchanged).
// So a harness that WANTS the seam to act passes BOTH `S` (any object) and `geometryBorrow`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createGeometryBorrow, isPhoneCols, BORROW_TTL_MS, PHONE_COLS_MIN, PHONE_COLS_MAX }
  = require('../lib/session-geometry-borrow');
const { recordDivergenceAndAge, wedgeAgeMs } = require('../lib/geometry-divergence-clock');
const { createSessionGeometryAuthorityAdapter } = require('../lib/session-runtime/geometry-authority-adapter');
const relayProtocol = require('../lib/remote-relay-protocol');
const remoteSessionsApi = require('../lib/api/remote-sessions');
const screenInput = require('../lib/api/remote-screen-input');
const geometryAuthorityHandler = require('../lib/session-geometry-authority-handler');
const outcomeCodes = require('../public/js/core/remote-outcome-codes');
const { readLogicalSource } = require('./helpers/source-slice');

const SESSION_ID = 'sess-borrow';
const PHONE = 'phone-a';
const OTHER_PHONE = 'phone-b';

// ── the borrow harness ─────────────────────────────────────────────────────────────────────────
// A fake clock and fake timers, so the TTL path is exercised without waiting 30 s, and a
// `resizes` log that is the whole point of the restore-exactly-once checks ("exactly once" / "zero times").
function makeHarness({ ptyCols = 170, ptyRows = 44 } = {}) {
  const resizes = [];
  const diags = [];
  const timers = [];
  let clock = 1_000_000;
  const session = {
    id: SESSION_ID,
    ptyProcess: { resize: () => {} },
    _ptyCols: ptyCols,
    _ptyRows: ptyRows,
  };
  // The geometry lease is NOT on the session (lib/session-runtime/geometry-authority-adapter.js
  // delegates to a per-session authority), so "the lease is untouched" is asserted through
  // the server's OWN adapter: a borrow that wrote a lease at all would have to go through this object.
  const lease = Object.freeze({
    protocolVersion: 2, clientId: 'desktop-1', socketGeneration: 7, measurementId: 3,
    layoutEpoch: 1, cols: ptyCols, rows: ptyRows, claimedAtMs: 5, lastInteractionAtMs: 9,
  });
  const leaseAdapter = createSessionGeometryAuthorityAdapter({
    authority: {
      lease: () => lease,
      commitLease: () => ({ status: 'accepted' }),
      revokeLease: () => ({ status: 'accepted' }),
      ownerClient: () => null,
      primaryClient: () => null,
      primaryClaimedAtMs: () => 0,
      dimensions: () => null,
      viewer: () => null,
      recordDimensions: () => {},
    },
  });
  const api = createGeometryBorrow({
    applyPtyResize(s, sessionId, cols, rows, opts) {
      resizes.push({ sessionId, cols, rows, site: opts && opts.site });
      s._ptyCols = cols;
      s._ptyRows = rows;
      return true;
    },
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, at: clock + ms, unrefed: false, cleared: false, fired: false, unref() { this.unrefed = true; } };
      timers.push(timer);
      return timer;
    },
    clearTimer: (t) => { if (t) t.cleared = true; },
    recordDiagnostic: (id, event, details) => diags.push({ id, event, details }),
  });
  return {
    api, session, resizes, diags, timers, leaseAdapter, lease,
    borrowed: () => api.isBorrowed(session),
    clockNow: () => clock,
    advance(ms) {
      clock += ms;
      for (const timer of timers) {
        if (!timer.cleared && !timer.fired && timer.at <= clock) { timer.fired = true; timer.fn(); }
      }
    },
  };
}

// ── the sliced server seams ───────────────────────────────────────────────────────────────────
// The tree's own resolver, never a `packages/ctm...` literal (lint/lint-chain.json's
// layout-literal-lint): an absolute path is what readLogicalSource accepts.
const serverSrc = readLogicalSource(path.join(__dirname, '..', 'server.js'));

function slice(startAnchor, endAnchor) {
  const start = serverSrc.indexOf(startAnchor);
  const end = serverSrc.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return serverSrc.slice(start, end);
}

const RESIZE_SRC = slice('function _applyPrimaryPtyResize', '\n// Queue a primary resize while output is in flight');
const CONVERGE_SRC = slice('function _tryForceGeometryConvergence', '\n// Forces convergence from a rejected claim');
// The resume-evidence probe, whose `cols - 1` write the borrow gate would absorb — and
// whose `cols - 1` the gate would then record as the desktop's restore target.
const PROBE_SRC = slice('function _probeResumeEvidence', '\n// Bottom-anchor the headless state-sync emit');

// The REAL `_applyPrimaryPtyResize`, with the file's own mirror/headless neighbours stubbed: the only
// question here is what the borrow gate does to it. The stubs are the whole reachable neighbourhood of
// the function (the gate's branch returns; the non-borrow path below it needs them).
function makeResizeSlice(api) {
  return new Function(
    'S', 'geometryBorrow', 'recordSessionDiagnostic', 'buildPtyResizeAppliedDetail', 'headlessWorker',
    '_invalidateHeadlessFingerprintMemo', '_refreshSessionFingerprint', '_scheduleFingerprintRefreshAfterOutputQuiet',
    '_scheduleSecondaryPush', '_syncHeadlessEmitClamp', 'bottomAnchorClampRows',
    RESIZE_SRC + '\n; return { _applyPrimaryPtyResize };',
  )(
    {}, api, () => {}, () => ({}), { postMessage: () => {} },
    () => {}, () => Promise.resolve(), () => {}, () => {}, () => {}, () => 0,
  )._applyPrimaryPtyResize;
}

// `_tryForceGeometryConvergence` with an inert neighbourhood and a `shouldForceConvergence` that is
// RECORDED: the assertion is "the actor never even asks" while a borrow is held.
function makeConvergeSlice(api) {
  const consulted = [];
  const fn = new Function(
    'S', 'geometryBorrow', '_geometryLease', 'shouldForceConvergence', '_soleVisibleSubscribedClientId',
    '_sessionHasOpenTurn',
    CONVERGE_SRC + '\n; return { _tryForceGeometryConvergence };',
  )(
    {}, api, () => null,
    (input) => { consulted.push(input); return false; }, () => 'client-1', () => false,
  )._tryForceGeometryConvergence;
  return { fn, consulted };
}

const FORCE_ARGS = {
  claimantId: 'desktop-1', cols: 170, rows: 44, measurementId: 4, layoutEpoch: 0, socketGeneration: 7,
};

// The REAL `_probeResumeEvidence`, with the composed source's unprefixed neighbours passed in (`S.` is
// stripped, so `S.sessions`/`S.errorSink` read as bare names) and a write recorder behind it. `apply`
// is the caller's writer, so a test can put the borrow's own gate behind the probe.
function makeProbeSlice(api, session, { apply = () => true } = {}) {
  const calls = [];
  const timers = [];
  const probe = new Function(
    'S', 'geometryBorrow', '_applyPrimaryPtyResize', 'sessions', 'errorSink', 'setTimeout',
    PROBE_SRC + '\n; return { _probeResumeEvidence };',
  )(
    { sessions: new Map([[session.id, session]]), errorSink: { report: () => {} } },
    api,
    (s, sessionId, cols, rows, opts) => {
      calls.push({ sessionId, cols, rows, site: opts && opts.site });
      return apply(s, sessionId, cols, rows, opts);
    },
    new Map([[session.id, session]]),
    { report: () => {} },
    (fn, ms) => { timers.push({ fn, ms }); return { unref: () => {} }; },
  )._probeResumeEvidence;
  return { probe, calls, timers };
}

// ── a borrow narrows the PTY and never touches the lease ──────────────────────────────────────
test('a borrow narrows the PTY to the phone cols, keeps rows, and never touches the lease', () => {
  const h = makeHarness();
  const leaseBefore = JSON.stringify(h.leaseAdapter.lease(h.session, SESSION_ID));

  const answer = h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });

  assert.equal(answer.ok, true);
  assert.equal(answer.outcome, 'borrowed');
  assert.equal(answer.cols, 62);
  assert.equal(answer.rows, 44, 'rows are never the phone business');
  assert.equal(answer.restore_cols, 170);
  assert.equal(answer.expires_at_ms, 1_000_000 + BORROW_TTL_MS);
  assert.equal(h.session._ptyCols, 62);
  assert.equal(h.session._ptyRows, 44);
  assert.deepEqual(h.resizes, [{ sessionId: SESSION_ID, cols: 62, rows: 44, site: 'geometry-borrow' }]);
  assert.equal(h.borrowed(), true);
  assert.deepEqual(h.session._geometryBorrow, {
    deviceId: PHONE, cols: 62, restoreCols: 170, restoreRows: 44, startedAt: 1_000_000,
    expiresAt: 1_000_000 + BORROW_TTL_MS, timer: h.timers[0],
  });
  assert.equal(h.timers[0].unrefed, true, 'the TTL timer never holds the process open');
  assert.equal(JSON.stringify(h.leaseAdapter.lease(h.session, SESSION_ID)), leaseBefore,
    'the geometry lease is byte-identical across a borrow');
  // The one diagnostic row, and its exact shape (never any screen text).
  assert.deepEqual(h.diags.map((d) => [d.event, Object.keys(d.details).sort()]),
    [['geometry-borrow', ['cols', 'op', 'reason', 'restoreCols']]]);
  assert.deepEqual(h.diags[0].details, { op: 'borrow', reason: 'borrowed', cols: 62, restoreCols: 170 });

  // …and a release puts the desktop's size back through the SAME single writer, exactly once.
  const released = h.api.release(h.session, SESSION_ID, { deviceId: PHONE });
  assert.equal(released.outcome, 'released');
  assert.equal(h.session._ptyCols, 170);
  assert.equal(h.session._ptyRows, 44);
  assert.equal(h.borrowed(), false);
  assert.equal(h.session._geometryBorrow, null);
  assert.deepEqual(h.resizes[1], { sessionId: SESSION_ID, cols: 170, rows: 44, site: 'geometry-borrow-restore' });
});

// ── a desktop resize while borrowed is absorbed ───────────────────────────────────────────────
test('while borrowed, a desktop resize is absorbed and becomes the restore target', () => {
  const h = makeHarness();
  const applyResize = makeResizeSlice(h.api);
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  h.resizes.length = 0;

  // The desktop client re-fits and asks for its own pane width. The gate answers "do not resize".
  assert.equal(applyResize(h.session, SESSION_ID, 170, 44, { site: 'geometry-claim-commit' }), true,
    'the gate reports the caller must not resize');
  assert.deepEqual(h.resizes, [], 'nothing was written');
  assert.equal(h.session._ptyCols, 62, 'the borrowed width still stands');
  assert.equal(h.session._geometryBorrow.restoreCols, 170, 'the restore target moved to the pane width');
  assert.equal(h.session._geometryBorrow.restoreRows, 44);

  // A request that names exactly the borrowed cols is the desktop echoing what it can see: the gate
  // still absorbs it, but it must NOT become the restore target.
  assert.equal(applyResize(h.session, SESSION_ID, 62, 44, { site: 'geometry-claim-commit' }), true);
  assert.deepEqual(h.resizes, []);
  assert.equal(h.session._geometryBorrow.restoreCols, 170, 'the borrowed cols never become the target');

  // The borrow's own two sites pass, so the restore itself is not swallowed.
  assert.equal(h.api.gate(h.session, SESSION_ID, 170, 44, 'geometry-borrow'), false);
  assert.equal(h.api.gate(h.session, SESSION_ID, 170, 44, 'geometry-borrow-restore'), false);

  // …and with no borrow at all the gate is inert for every caller.
  h.api.release(h.session, SESSION_ID, { deviceId: PHONE });
  assert.equal(h.api.gate(h.session, SESSION_ID, 170, 44, 'geometry-claim-commit'), false);
  assert.equal(applyResize(h.session, SESSION_ID, 120, 30, { site: 'geometry-claim-commit' }), true);
  assert.equal(h.session._ptyCols, 120, 'without a borrow the writer is the ordinary one again');
});

// ── release, TTL and desktop input each restore exactly once ─────────────────────────────────
test('release, TTL and desktop input each restore exactly once; session exit restores zero times', () => {
  // release
  const released = makeHarness();
  released.api.borrow(released.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  released.resizes.length = 0;
  released.api.release(released.session, SESSION_ID, { deviceId: PHONE });
  assert.equal(released.resizes.length, 1, 'release restores once');

  // TTL (fake timers)
  const expired = makeHarness();
  expired.api.borrow(expired.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  expired.resizes.length = 0;
  expired.advance(BORROW_TTL_MS - 1);
  assert.equal(expired.borrowed(), true, 'the borrow is still held one tick before the deadline');
  assert.equal(expired.resizes.length, 0);
  expired.advance(1);
  assert.equal(expired.resizes.length, 1, 'the TTL restore fires exactly once');
  assert.equal(expired.borrowed(), false);
  expired.advance(BORROW_TTL_MS * 4);
  assert.equal(expired.resizes.length, 1, 'and never again');

  // desktop input (first half)
  const typed = makeHarness();
  typed.api.borrow(typed.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  typed.resizes.length = 0;
  typed.api.end(typed.session, SESSION_ID, 'desktop-input');
  assert.equal(typed.resizes.length, 1, 'a desktop keystroke restores once');
  assert.equal(typed.borrowed(), false);

  // an interaction claim (second half) is driven through the real authority handler below.
  const claimed = makeHarness();
  claimed.api.borrow(claimed.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  claimed.resizes.length = 0;
  claimed.api.end(claimed.session, SESSION_ID, 'interaction-claim');
  assert.equal(claimed.resizes.length, 1, 'an interaction claim restores once');

  // session exit: the state and the timer go, NOTHING is written.
  const exited = makeHarness();
  exited.api.borrow(exited.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  exited.resizes.length = 0;
  exited.api.end(exited.session, SESSION_ID, 'session-exit');
  assert.equal(exited.resizes.length, 0, 'a dead PTY is never resized');
  assert.equal(exited.borrowed(), false, 'the borrow is still cleared');
  assert.equal(exited.timers[0].cleared, true);
  exited.advance(BORROW_TTL_MS * 4);
  assert.equal(exited.resizes.length, 0, 'and the cleared timer never fires');

  // …and the same for a session whose PTY is already gone, whatever the reason given.
  const gone = makeHarness();
  gone.api.borrow(gone.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  gone.session.ptyProcess = null;
  gone.resizes.length = 0;
  gone.api.end(gone.session, SESSION_ID, 'release');
  assert.equal(gone.resizes.length, 0);
  assert.equal(gone.borrowed(), false);
});

// ── a non-holder release is refused; a new device takes over ──────────────────────────────────
test('a non-holder release is refused; a new device takes over and keeps the restore target', () => {
  const h = makeHarness();
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  h.resizes.length = 0;

  const refused = h.api.release(h.session, SESSION_ID, { deviceId: OTHER_PHONE });
  assert.deepEqual(refused, { ok: false, error: 'geometry_borrow_not_holder' });
  assert.equal(h.borrowed(), true, 'a refused release does not disturb the holder');
  assert.deepEqual(h.resizes, []);
  assert.ok(outcomeCodes.specFor(refused.error), 'the code is a registered refusal');

  // A NEW device's borrow replaces the holder and KEEPS the existing restore target.
  const taken = h.api.borrow(h.session, SESSION_ID, { deviceId: OTHER_PHONE, cols: 74 });
  assert.equal(taken.outcome, 'borrowed');
  assert.equal(taken.cols, 74);
  assert.equal(taken.restore_cols, 170, 'the target is still the desktop pane, not the first phone width');
  assert.equal(h.session._geometryBorrow.deviceId, OTHER_PHONE);
  assert.deepEqual(h.resizes, [{ sessionId: SESSION_ID, cols: 74, rows: 44, site: 'geometry-borrow' }]);

  // …and the DISPLACED device is now the non-holder.
  assert.deepEqual(h.api.release(h.session, SESSION_ID, { deviceId: PHONE }),
    { ok: false, error: 'geometry_borrow_not_holder' });
  assert.equal(h.api.release(h.session, SESSION_ID, { deviceId: OTHER_PHONE }).outcome, 'released');

  // Idempotent: a release with nothing held is a success, not an error.
  assert.equal(h.api.release(h.session, SESSION_ID, { deviceId: OTHER_PHONE }).outcome, 'released');
});

// ── a renewal extends the deadline ─────────────────────────────────────────────────────────────
test('a renewal extends the deadline and the old deadline restores nothing', () => {
  const h = makeHarness();
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  const firstTimer = h.timers[0];
  h.resizes.length = 0;

  h.advance(BORROW_TTL_MS - 10_000);
  const renewed = h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  assert.equal(renewed.outcome, 'renewed');
  assert.equal(renewed.expires_at_ms, 1_000_000 + (BORROW_TTL_MS - 10_000) + BORROW_TTL_MS);
  assert.equal(firstTimer.cleared, true, 'the old timer is cleared, not left to fire');
  assert.deepEqual(h.resizes, [], 'a renewal writes nothing');

  h.advance(10_001); // past the ORIGINAL deadline
  assert.equal(h.resizes.length, 0, 'nothing fires at the old deadline');
  assert.equal(h.borrowed(), true);
  h.advance(renewed.expires_at_ms - h.clockNow()); // now the extended deadline itself
  assert.equal(h.resizes.length, 1, 'the extended deadline is the one that restores');
  assert.equal(h.borrowed(), false);
});

// ── while borrowed, the divergence clock and forced convergence do not act ────────────────────
test('while borrowed the divergence clock and forced convergence do not act', () => {
  const h = makeHarness();
  const { fn: tryForce, consulted } = makeConvergeSlice(h.api);

  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });

  // The clock: a grid divergence report neither stamps nor ages while the borrow holds.
  assert.equal(recordDivergenceAndAge(h.session, 'desktop-1', ['cols', 'rows']), 0);
  assert.equal(h.session._geometryDivergenceSince, undefined, 'the report left no marker behind');
  assert.equal(wedgeAgeMs(h.session, 'desktop-1'), 0);

  // The wedge actor: the borrow is refused before the decision is even asked for.
  assert.equal(tryForce(h.session, SESSION_ID, FORCE_ARGS), null);
  assert.deepEqual(consulted, [], 'shouldForceConvergence is never consulted for a borrowed session');

  // Positive control: the same call DOES reach the decision once the borrow is gone.
  h.api.release(h.session, SESSION_ID, { deviceId: PHONE });
  assert.equal(tryForce(h.session, SESSION_ID, FORCE_ARGS), null);
  assert.equal(consulted.length, 1, 'without a borrow the decision is reached');

  // …and the clock works again too.
  assert.equal(recordDivergenceAndAge(h.session, 'desktop-1', ['cols'], 2_000_000), 0);
  assert.equal(h.session._geometryDivergenceSince.clientId, 'desktop-1');
  assert.equal(wedgeAgeMs(h.session, 'desktop-1', 2_030_000), 30_000);
});

// ── session.screen_geometry dispatches and refusals are registered ────────────────────────────
test('session.screen_geometry dispatches, its refusals are registered, and a preempted device re-borrows', async () => {
  const h = makeHarness();
  const sessions = new Map([[SESSION_ID, h.session]]);
  remoteSessionsApi.configure({
    geometryBorrow: h.api,
    getSession: (id) => sessions.get(String(id || '')) || null,
    recordSessionDiagnostic: () => {},
  });
  const handlers = screenInput.relayHandlers({});
  const send = (body, deviceId = PHONE) => relayProtocol.dispatchMessage(
    { id: 'm-1', type: 'session.screen_geometry', device_id: deviceId, body }, { handlers },
  );

  // The registry row exists, is phone-owner-routed, and needs no step-up.
  assert.equal(relayProtocol.MESSAGE_REGISTRY['session.screen_geometry'].scope, 'respond');
  assert.equal(relayProtocol.MESSAGE_REGISTRY['session.screen_geometry'].risk, 'medium');
  assert.equal(relayProtocol.MESSAGE_REGISTRY['session.screen_geometry'].stepUp, false);
  assert.equal(relayProtocol.MESSAGE_REGISTRY['session.screen_geometry'].enabled, true);
  assert.equal(relayProtocol.PHONE_OWNER_ROUTED_TYPES.has('session.screen_geometry'), true);

  // The happy path, through the real dispatch.
  assert.equal((await send({ session_id: SESSION_ID, op: 'borrow', cols: 62 })).outcome, 'borrowed');
  assert.equal(h.borrowed(), true);
  assert.equal((await send({ session_id: SESSION_ID, op: 'release' })).outcome, 'released');
  assert.equal(h.borrowed(), false);

  // Validation refusals, each naming a REGISTERED code.
  const refusals = [
    [await send({ op: 'borrow', cols: 62 }), 'geometry_invalid'],
    [await send({ session_id: SESSION_ID, op: 'resize', cols: 62 }), 'geometry_invalid'],
    [await send({ session_id: SESSION_ID, op: 'borrow', cols: '62' }), 'geometry_invalid'],
    [await send({ session_id: SESSION_ID, op: 'borrow', cols: PHONE_COLS_MIN - 1 }), 'geometry_invalid'],
    [await send({ session_id: SESSION_ID, op: 'borrow', cols: PHONE_COLS_MAX + 1 }), 'geometry_invalid'],
    [await send({ session_id: 'nope', op: 'borrow', cols: 62 }), 'session_not_found'],
  ];
  for (const [answer, code] of refusals) {
    assert.equal(answer.ok, false, `${code}: refused`);
    assert.equal(answer.error, code);
    assert.ok(outcomeCodes.specFor(code), `${code} has an owner-facing registry row`);
  }

  // A session with no live PTY is refused, not resized.
  h.session.ptyProcess = null;
  const dead = await send({ session_id: SESSION_ID, op: 'borrow', cols: 62 });
  assert.equal(dead.error, 'session_not_live');
  assert.ok(outcomeCodes.specFor('session_not_live'));
  h.session.ptyProcess = { resize: () => {} };

  // After desktop use, THIS device's next borrow is told to re-borrow from a fresh read…
  assert.equal((await send({ session_id: SESSION_ID, op: 'borrow', cols: 62 })).outcome, 'borrowed');
  h.api.end(h.session, SESSION_ID, 'desktop-input');
  const preempted = await send({ session_id: SESSION_ID, op: 'borrow', cols: 62 });
  assert.equal(preempted.ok, false);
  assert.equal(preempted.error, 'geometry_borrow_preempted');
  assert.ok(outcomeCodes.specFor('geometry_borrow_preempted'), 'the preemption code is registered');
  assert.equal(h.borrowed(), false, 'a preempted device holds nothing');

  // …and its own release retires the marker, so it can borrow again.
  assert.equal((await send({ session_id: SESSION_ID, op: 'release' })).outcome, 'released');
  assert.equal((await send({ session_id: SESSION_ID, op: 'borrow', cols: 62 })).outcome, 'borrowed');

  // A type with no handler is the relay's own contract error, unchanged by this row.
  assert.equal((await relayProtocol.dispatchMessage(
    { type: 'session.screen_geometry', body: {} }, { handlers: {} },
  )).error, 'handler_missing');
});

test('an interaction geometry claim ends the borrow through the real authority handler', () => {
  const h = makeHarness();
  const ended = [];
  const deps = {};
  for (const name of geometryAuthorityHandler.REQUIRED_DEPS) deps[name] = () => {};
  Object.assign(deps, {
    CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED: true,
    CTM_FRESH_PROCESS_ADOPT_ENABLED: false,
    CTM_FRESH_PROCESS_ADOPT_MS: 0,
    CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED: false,
    GEOMETRY_OWNER_MIN_HOLD_MS: 5000,
    _applyPrimaryPtyResize: () => true,
    _commitGeometryLease: () => ({ status: 'accepted' }),
    _geometryLease: () => null,
    _geometryFocusClient: () => null,
    _geometryRevokeGraceTracker: { has: () => false },
    _providerIdFromCmd: () => 'claude',
    _ptyOutputInFlight: () => false,
    _viewerDimensions: () => null,
    _lifecycleClientKind: () => 'browser',
    getSession: (id) => (String(id) === SESSION_ID ? h.session : null),
    isSubscribed: () => true,
    isSecondaryViewer: () => false,
    // The OPTIONAL seam under test. It is deliberately NOT in REQUIRED_DEPS, so a caller that
    // composed this handler before the borrow existed still configures it (see the `typeof` guard in
    // the handler) -- and tests/session-geometry-authority-handler.test.js's hand-built deps keep
    // working untouched.
    _endGeometryBorrow: (session, sessionId, reason) => {
      ended.push({ session, sessionId, reason });
      h.api.end(session, sessionId, reason);
    },
  });
  geometryAuthorityHandler.configure(deps);

  const ws = { readyState: 1, socketGeneration: 1, clientId: 'desktop-1', clientBuild: {}, viewing: new Set([SESSION_ID]) };
  const claim = (intent) => ({
    type: 'terminal-geometry-claim-v2', id: SESSION_ID, socketGeneration: 1, intent, expectedOwnerGeneration: 0,
    measurement: {
      schemaVersion: 2, measurementId: 1, socketGeneration: 1, layoutEpoch: 1, visibilityEpoch: 1,
      cols: 80, rows: 24, source: 'fit',
    },
  });

  // A NON-interaction claim leaves the borrow alone.
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  assert.doesNotThrow(() => geometryAuthorityHandler.handleSessionGeometryClaim(ws, claim('activation')));
  assert.deepEqual(ended, [], 'an activation claim is not desktop USE');
  assert.equal(h.borrowed(), true);

  // An interaction claim ends it, before the claim is arbitrated.
  for (const intent of ['pointer', 'keyboard', 'split-focus']) {
    // Retire the previous iteration's own preemption marker (a no-op release: `end` set it).
    h.api.release(h.session, SESSION_ID, { deviceId: PHONE });
    ended.length = 0;
    assert.equal(h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 }).outcome, 'borrowed');
    assert.doesNotThrow(() => geometryAuthorityHandler.handleSessionGeometryClaim(ws, claim(intent)));
    assert.deepEqual(ended.map((e) => [e.sessionId, e.reason]), [[SESSION_ID, 'interaction-claim']],
      `${intent}: the borrow ends with the interaction-claim reason`);
    assert.equal(h.borrowed(), false, `${intent}: and it really is gone`);
  }
});

// ── a request at or above the PTY width is not_borrowed and writes nothing ───────────────────
test('a request at or above the PTY width is not_borrowed and writes nothing', () => {
  const h = makeHarness({ ptyCols: 62, ptyRows: 44 });

  for (const cols of [62, 63, 100]) {
    const answer = h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols });
    assert.equal(answer.ok, true, `cols ${cols}: a no-op is not an error`);
    assert.equal(answer.outcome, 'not_borrowed', `cols ${cols}: nothing to borrow`);
    assert.equal(answer.cols, 62);
    assert.equal(answer.restore_cols, 62);
    assert.equal(answer.expires_at_ms, 0);
    assert.equal(h.borrowed(), false, `cols ${cols}: no borrow is held`);
    assert.equal(h.session._geometryBorrow, undefined, 'and no state is left on the session');
  }
  assert.deepEqual(h.resizes, [], 'nothing was ever written');
  assert.equal(h.diags.filter((d) => d.details.reason === 'not_borrowed').length, 3);

  // One narrower than the PTY does borrow, so the boundary itself is pinned.
  assert.equal(h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 61 }).outcome, 'borrowed');
});

test('isPhoneCols is the closed phone range, and a non-phone width is geometry_invalid', () => {
  for (const cols of [PHONE_COLS_MIN, 60, PHONE_COLS_MAX]) assert.equal(isPhoneCols(cols), true, `${cols}`);
  for (const cols of [PHONE_COLS_MIN - 1, PHONE_COLS_MAX + 1, 62.5, '62', null, undefined, NaN]) {
    assert.equal(isPhoneCols(cols), false, `${String(cols)}`);
  }
  const h = makeHarness();
  assert.deepEqual(h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: '62' }),
    { ok: false, error: 'geometry_invalid' });
  assert.equal(h.resizes.length, 0);
  assert.equal(h.borrowed(), false);
});

// ── the resume-evidence probe must not write while the phone borrows the columns ────────────────
test('while borrowed the resume-evidence probe writes nothing and leaves the restore target alone', () => {
  const h = makeHarness();
  const applyResize = makeResizeSlice(h.api);   // the REAL gate behind the probe
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  h.resizes.length = 0;
  h.session._ptyCols = 62;                      // the probe reads the BORROWED width
  h.session._ptyRows = 44;
  h.session._launchPlanGeneration = 4;

  const probe = makeProbeSlice(h.api, h.session, { apply: applyResize });

  const answer = probe.probe(h.session);
  assert.equal(answer.applied, false, 'the probe did not apply');
  assert.equal(answer.reason, 'geometry_borrowed', 'and says why');
  assert.equal(answer.cols, 62);
  assert.equal(answer.rows, 44);
  assert.deepEqual(probe.calls, [], 'no resize was even attempted');
  assert.equal(h.session._resumeEvidenceProbes, undefined, 'and no probe was counted');
  assert.equal(h.session._geometryBorrow.restoreCols, 170, 'the restore target is still the pane width');
  assert.equal(h.session._geometryBorrow.restoreRows, 44);

  // What the probe WOULD have written without the guard — its `cols - 1` (61) through the gate — is
  // driven directly here, so the regression is pinned rather than merely asserted: the gate absorbs the
  // write and then records 61 as the desktop's restore target (the pane would come back a column narrow).
  assert.equal(applyResize(h.session, SESSION_ID, 61, 44, { site: 'resume-evidence-probe' }), true);
  assert.deepEqual(h.resizes, [], 'the gate absorbs it');
  assert.equal(h.session._geometryBorrow.restoreCols, 61, 'and that is exactly the bad restore target');

  // Negative control: with no borrow held, the probe behaves exactly as before.
  h.api.release(h.session, SESSION_ID, { deviceId: PHONE });
  h.session._ptyCols = 170;
  const after = probe.probe(h.session);
  assert.equal(after.applied, true);
  assert.equal(after.reason, 'ok');
  assert.deepEqual(probe.calls, [{ sessionId: SESSION_ID, cols: 169, rows: 44, site: 'resume-evidence-probe' }]);
  assert.equal(h.session._resumeEvidenceProbes, 1);
  probe.timers[0].fn();                         // the +50 ms restore write
  assert.deepEqual(probe.calls[1],
    { sessionId: SESSION_ID, cols: 170, rows: 44, site: 'resume-evidence-probe-restore' });
});

// ── the preemption marker is BOUNDED by the borrow TTL ─────────────────────────────────────────
// The phone-side fix retires the marker with exactly one `release`. A tab that is KILLED or RELOADED
// while preempted never sends it, and an unbounded marker would refuse that device forever (until a
// server restart) -- so the first panel after the reload would be drawn at the desktop width, which is
// the owner's original complaint. These three tests pin the bound, using the harness's fake clock.
test('inside the TTL a preempted device is still refused', () => {
  const h = makeHarness();
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  h.api.end(h.session, SESSION_ID, 'desktop-input');
  assert.equal(h.session._geometryBorrowPreemptedFor, PHONE, 'the device is marked preempted');
  h.resizes.length = 0;

  h.advance(BORROW_TTL_MS - 1);                 // one millisecond inside the bound
  assert.deepEqual(h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 }),
    { ok: false, error: 'geometry_borrow_preempted' }, '(a) still refused inside the TTL');
  assert.equal(h.borrowed(), false, 'and the device holds nothing');
  assert.deepEqual(h.resizes, [], 'nothing was written');
  assert.equal(h.session._geometryBorrowPreemptedFor, PHONE, 'and the marker is still there');
});

test('past the TTL with no release, the borrow is fresh again', () => {
  const h = makeHarness();
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  h.api.end(h.session, SESSION_ID, 'desktop-input');
  assert.equal(h.session._geometryBorrowPreemptedFor, PHONE, 'the device is marked preempted');
  assert.equal(h.session._geometryBorrowPreemptedAt, h.clockNow(), 'stamped from the injected now()');
  h.resizes.length = 0;

  h.advance(BORROW_TTL_MS);                     // the tab never sent its release
  const fresh = h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  assert.equal(fresh.ok, true, '(b) the stale marker no longer refuses the borrow');
  assert.equal(fresh.outcome, 'borrowed');
  assert.equal(fresh.cols, 62);
  assert.equal(h.session._ptyCols, 62, 'and the PTY is at the phone width');
  assert.equal(h.session._geometryBorrowPreemptedFor, null, 'the stale marker was dropped');
  assert.equal(h.session._geometryBorrowPreemptedAt, 0, 'and its stamp with it');
  assert.deepEqual(h.resizes, [{ sessionId: SESSION_ID, cols: 62, rows: 44, site: 'geometry-borrow' }],
    'exactly one borrow write, to the phone cols');
});

test('a release inside the TTL still retires the marker at once', () => {
  const h = makeHarness();
  h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 });
  h.api.end(h.session, SESSION_ID, 'interaction-claim');
  assert.equal(h.session._geometryBorrowPreemptedFor, PHONE);
  h.advance(1_000);                             // still well inside the TTL

  assert.equal(h.api.release(h.session, SESSION_ID, { deviceId: PHONE }).outcome, 'released');
  assert.equal(h.session._geometryBorrowPreemptedFor, null, '(c) retired immediately, not after the TTL');
  assert.equal(h.api.borrow(h.session, SESSION_ID, { deviceId: PHONE, cols: 62 }).outcome, 'borrowed',
    'and the very next borrow is accepted');
});
