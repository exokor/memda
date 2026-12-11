'use strict';

// The queued-ACK grid rollback
// is PRESENTATION ONLY -- it must not record a measurement.
//
// The incident (a tab stuck at 94 cols in a 196-col pane for 6 h):
//   1. the client fits 196 cols -> `_recordTerminalFitMeasurement` records ledger proof N and
//      sends claim N;
//   2. the PTY has output in flight, so the server answers
//      `{disposition:'queued', committedGrid:{cols:94,rows:45}}` and replays claim N after <=5 s;
//   3. the queued branch of `_onTerminalGeometryClaimAckV2` rolled the local xterm back through
//      `_applyTerminalActivationGrid` -> line 98 `_recordTerminalFitMeasurement(s, s._id || '',
//      { cols, rows })`. The ledger is SINGLE-SLOT, so proof N was REPLACED by proof N+1 at the
//      PTY's 94 cols and claim N+1 was sent;
//   4. the server accepted N+1 (it equals the PTY) and the replay of N was rejected
//      `measurement-stale` (lib/terminal-geometry-claim.js:143). The widening never committed.
//
// These tests compose the PRODUCTION runtime slices (real ledger, real geometry runtime, real
// claim/ACK/rollback functions); only DOM/UI effects and the WebSocket are reduced to a bounded
// queue -- the same shape as tests/geometry-claim-roundtrip.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { readDashboardClientSource, functionSpans } = require('../bin/dashboard-client-source');
const { createMeasurementLedger, buildGeometryClaim } = require('../public/js/terminal-geometry-claim');
const { evaluateGeometryClaimAck } = require('../public/js/terminal-geometry-claim-ack');
const { createSessionGeometryRuntime } = require('../public/js/session-geometry-runtime');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const sources = {
  runtime01: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-01.js'), 'utf8'),
  runtime02: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-02.js'), 'utf8'),
  runtime04: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-04.js'), 'utf8'),
  runtime18: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-18.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'public/js/terminal/runtime-18-b.js'), 'utf8'),
};

function slice(file, name) {
  return extractFunctionSource(sources[file], name, { kind: 'function' }).text;
}

const SOCKET_GENERATION = 11;
const OWNER_GENERATION = 3;
const WIDE_GRID = { cols: 196, rows: 45 };  // the pane's own fit
const PTY_GRID = { cols: 94, rows: 45 };    // the incumbent PTY grid the server echoes as committed

// The pre-fix body of the rollback helper, derived from the CURRENT source: no `opts` parameter
// and no `recordMeasurement` guard, so the queued ACK's 4-arg call (which a 3-param function
// simply ignores) behaves exactly as it did before -- it records the rolled-back grid as
// this session's measured fit. Bound into the harness by the RED-proof test below so the
// regression it describes stays executable, the same idiom as
// tests/geometry-claim-roundtrip.test.js's `prePatchSource()`.
function preFixApplyTerminalActivationGridSource() {
  const text = slice('runtime04', '_applyTerminalActivationGrid');
  const candidate = text
    .replace('function _applyTerminalActivationGrid(s, grid, viewportIntent, opts = {}) {',
      'function _applyTerminalActivationGrid(s, grid, viewportIntent) {')
    .replace('  const recordMeasurement = opts.recordMeasurement !== false;\n', '')
    .replace('if (recordMeasurement && !s._terminalMeasurementLedger', 'if (!s._terminalMeasurementLedger')
    .replace('if (recordMeasurement && canRecordMeasurement) {', 'if (canRecordMeasurement) {')
    .replace("} else if (recordMeasurement && typeof _sendTerminalResizeIfChanged === 'function') {",
      "} else if (typeof _sendTerminalResizeIfChanged === 'function') {")
    .replaceAll(', { adopted: true });', ');'); // the adopted-grid echo fix postdates this pre-fix
  assert.notEqual(candidate, text, 'the pre-fix candidate must differ from the fixed source');
  assert.doesNotMatch(candidate, /recordMeasurement/, 'the pre-fix candidate carries no opt-out');
  return candidate;
}

// The loaded functions are the production bodies, so every free identifier below is either a real
// production helper bound in the vm context or an explicitly stubbed DOM/UI effect. A missing one
// throws a ReferenceError (a harness blocker), never a silent pass.
function makeHarness(options) {
  const opts = options || {};
  const outbound = [];
  const view = { layoutEpoch: 1, visibilityEpoch: 1 };
  const context = {
    Number, String, Math, Date, JSON, Object, Array, Map, Set, Error, Boolean, Promise, console,
    state: { _socketGeneration: SOCKET_GENERATION, activeTab: 'sess-1', sessions: new Map() },
    document: { visibilityState: 'visible', hidden: false },
    window: {
      SessionGeometryRuntime: { createSessionGeometryRuntime },
      TerminalGeometryClaim: { createMeasurementLedger, buildGeometryClaim },
      TerminalGeometryClaimAck: { evaluateGeometryClaimAck },
    },
    send(message) { outbound.push(message); return true; },
    _sessionViewState: () => view,
    _sessionVisibility: () => 'visible',
    _isAgentTuiSession: () => false,
    _isSessionStreaming: () => false,
    _deferResizeDuringStream: () => {},
    _isAgentMicroRowsFlapDims: () => false,
    _recordRowsFlapDiagnostic: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _terminalResizeEmitSite: (reason) => reason,
    _terminalRestoreDimsAreMeasured: () => true,
    terminalGridProvenance: () => 'measured',
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => null,
    _recomputeFollowBottom: () => {},
    _scheduleTerminalActivationSettleFit: () => {},
    _queueTerminalActivationGridCorrection: () => {},
    isSessionVisibleInSplit: () => false,
    _onTerminalGeometryClaimAckResetV2: () => false,
  };
  vm.createContext(context);
  vm.runInContext([
    slice('runtime01', '_terminalGeometryMeasurementContextV2'),
    slice('runtime01', '_currentTerminalGeometryMeasurementV2'),
    slice('runtime01', '_sendTerminalGeometryClaimV2'),
    slice('runtime04', '_sessionGeometryRuntimeFor'),
    slice('runtime04', '_sessionGeometrySnapshot'),
    slice('runtime18', '_recordTerminalFitMeasurement'),
    opts.applyGridSource || slice('runtime04', '_applyTerminalActivationGrid'),
    slice('runtime02', '_sendTerminalResizeIfChanged'),
    slice('runtime02', '_queuedTerminalGeometryClaimRecordV2'),
    slice('runtime02', '_onTerminalGeometryClaimAckV2'),
  ].join('\n'), context);

  function newSession(id) {
    const session = {
      _id: id,
      term: {
        cols: PTY_GRID.cols,
        rows: PTY_GRID.rows,
        element: { getBoundingClientRect: () => ({ width: 960, height: 640 }) },
        resize(cols, rows) { session.term.cols = cols; session.term.rows = rows; return true; },
      },
      _geometryClaimDispositionV2: 'accepted',
    };
    session._sessionGeometryRuntime = createSessionGeometryRuntime({ socketGeneration: SOCKET_GENERATION });
    session._sessionGeometryRuntime.setAccess('owner');
    session._sessionGeometryRuntime.setLease({
      socketGeneration: SOCKET_GENERATION,
      ownerGeneration: OWNER_GENERATION,
      committedGrid: { ...PTY_GRID },
    });
    context.state.sessions.set(id, session);
    return session;
  }

  const claims = () => outbound.filter((message) => message.type === 'terminal-geometry-claim-v2');
  const resizes = () => outbound.filter((message) => message.type === 'resize');

  // The real local-fit path: xterm has already been resized to the pane's fit, then the
  // suppressed-resize report chokepoint runs. It coalesces into
  // `_terminalGeometryPendingResizeV2` and records/claims through the ONE measurement
  // chokepoint. `force` is the fit's own reassert path (it clears the claim dedupe first, so
  // a fit that creates the ledger always reaches the wire).
  function localFit(s, cols, rows, reason, opts) {
    s.term.cols = cols;
    s.term.rows = rows;
    return context._sendTerminalResizeIfChanged(s, s._id, reason || 'local-fit', { cols, rows, ...(opts || {}) });
  }

  // The fit's own record half (runtime-18 `_fitTerminalPreservingViewport`): the pane measures
  // its grid and the claim chokepoint decides whether that proof still needs to reach the wire.
  function refit(s, cols, rows) {
    s.term.cols = cols;
    s.term.rows = rows;
    return context._recordTerminalFitMeasurement(s, s._id, { cols, rows });
  }

  function queuedAck(s, claim, committedGrid) {
    context._onTerminalGeometryClaimAckV2({
      type: 'terminal-geometry-claim-ack-v2', id: s._id,
      socketGeneration: SOCKET_GENERATION,
      measurementId: claim.measurement.measurementId,
      expectedOwnerGeneration: claim.expectedOwnerGeneration,
      ownerGeneration: OWNER_GENERATION,
      committedGrid: { ...(committedGrid || PTY_GRID) },
      disposition: 'queued',
      reason: 'streaming-grid-transition-queued',
    });
  }

  function settledAck(s, claim, disposition, opts) {
    const extra = opts || {};
    context._onTerminalGeometryClaimAckV2({
      type: 'terminal-geometry-claim-ack-v2', id: s._id,
      socketGeneration: SOCKET_GENERATION,
      measurementId: claim.measurement.measurementId,
      expectedOwnerGeneration: claim.expectedOwnerGeneration,
      ownerGeneration: OWNER_GENERATION,
      committedGrid: { ...(extra.committedGrid || WIDE_GRID) },
      disposition,
      reason: extra.reason || (disposition === 'accepted' ? 'claim-accepted' : 'not-visible'),
      ...(extra.fields || {}),
    });
  }

  return { context, view, newSession, claims, resizes, localFit, refit, queuedAck, settledAck };
}

function proofFor(s, cols, rows, layoutEpoch) {
  return s._terminalMeasurementLedger.recordFit({
    socketGeneration: SOCKET_GENERATION,
    layoutEpoch: layoutEpoch || 1,
    visibilityEpoch: 1,
    visible: true,
    termCols: cols,
    termRows: rows,
    containerWidth: 960,
    containerHeight: 640,
    cols,
    rows,
  });
}

test('a queued ACK rolls the grid back for presentation only -- no claim, and the queued proof stays the ledger proof', () => {
  const h = makeHarness();
  const s = h.newSession('sess-1');

  h.localFit(s, WIDE_GRID.cols, WIDE_GRID.rows, 'local-fit', { force: true });
  const sent = h.claims();
  assert.equal(sent.length, 1, 'the local fit records a measurement and sends exactly one claim');
  const claim = sent[0];
  const N = claim.measurement.measurementId;
  assert.ok(N > 0);
  assert.equal(claim.measurement.cols, WIDE_GRID.cols, 'the claim asserts the wide pane fit');
  assert.equal(s.term.cols, WIDE_GRID.cols);
  assert.ok(s._terminalGeometryPendingResizeV2, 'the real fit path leaves the coalesced pending resize');

  h.queuedAck(s, claim, PTY_GRID);

  assert.equal(s.term.cols, PTY_GRID.cols, 'the rollback presents the incumbent PTY grid');
  assert.equal(s.term.rows, PTY_GRID.rows);
  assert.equal(h.claims().length, 1,
    'the presentation rollback must not record a measurement at the PTY grid (that is the bug: proof N replaced by N+1, claim N+1 sent, the server then rejects the replay of N as measurement-stale)');
  assert.equal(s._terminalGeometryClaimAwaitingV2.measurementId, N,
    'the queued claim stays the correlation handle for the server\'s bounded replay');
  const proof = proofFor(s, WIDE_GRID.cols, WIDE_GRID.rows, 1);
  assert.ok(proof, 'the wide fit context is still recordable');
  assert.equal(proof.measurementId, N,
    'the ledger\'s current proof must still be the queued claim\'s proof -- a rollback is not a fit');
});

// RED proof: the same scenario, run against the PRE-FIX body of the rollback helper. It
// must exhibit the defect (the rollback mints proof N+1 at the PTY grid, sends claim N+1, and the
// queued claim's proof is gone), which is what makes the assertions above non-vacuous.
test('RED proof: the pre-fix rollback records a measurement at the PTY grid and mints a superseding claim', () => {
  const h = makeHarness({ applyGridSource: preFixApplyTerminalActivationGridSource() });
  const s = h.newSession('sess-1');

  h.localFit(s, WIDE_GRID.cols, WIDE_GRID.rows, 'local-fit', { force: true });
  const claim = h.claims()[0];
  const N = claim.measurement.measurementId;

  h.queuedAck(s, claim, PTY_GRID);

  assert.equal(s.term.cols, PTY_GRID.cols, 'the rollback still presents the incumbent PTY grid');
  assert.equal(h.claims().length, 2,
    'pre-fix the rollback recorded a measurement and sent claim N+1 -- the widening never commits (the pane stuck at 94 cols for 6 h)');
  assert.equal(h.claims()[1].measurement.measurementId, N + 1);
  assert.equal(h.claims()[1].measurement.cols, PTY_GRID.cols, 'claim N+1 asserts the PTY grid, not the pane fit');
  const proof = proofFor(s, WIDE_GRID.cols, WIDE_GRID.rows, 1);
  assert.notEqual(proof.measurementId, N,
    'pre-fix the single-slot ledger had already replaced the queued claim\'s proof, so the server rejects its replay as measurement-stale');
});

test('a refit at the wide grid sends no claim, and the accepted ACK for the queued id settles on the wide grid', () => {
  const h = makeHarness();
  const s = h.newSession('sess-1');

  h.localFit(s, WIDE_GRID.cols, WIDE_GRID.rows, 'local-fit', { force: true });
  const claim = h.claims()[0];
  const N = claim.measurement.measurementId;
  h.queuedAck(s, claim, PTY_GRID);
  assert.equal(s.term.cols, PTY_GRID.cols);

  h.refit(s, WIDE_GRID.cols, WIDE_GRID.rows);
  assert.equal(s.term.cols, WIDE_GRID.cols, 'the refit lands the wide grid locally');
  assert.equal(h.claims().length, 1,
    'a refit with identical epochs re-observes the same proof, so the claim dedupe must suppress a second claim');

  h.settledAck(s, claim, 'accepted', { committedGrid: WIDE_GRID });
  assert.equal(s.term.cols, WIDE_GRID.cols, 'the accepted ACK must not roll the wide grid back');
  assert.equal(s.term.rows, WIDE_GRID.rows);
  assert.equal(s._geometryClaimDispositionV2, 'accepted');
  assert.equal(h.claims().length, 1, 'the accepted ACK is not a new claim');
});

test('after the queued ACK, a genuinely new layout epoch still supersedes the queued proof', () => {
  const h = makeHarness();
  const s = h.newSession('sess-1');

  h.localFit(s, WIDE_GRID.cols, WIDE_GRID.rows, 'local-fit', { force: true });
  const claim = h.claims()[0];
  const N = claim.measurement.measurementId;
  h.queuedAck(s, claim, PTY_GRID);

  h.view.layoutEpoch = 2;                    // a real relayout, not a presentation rollback
  h.refit(s, 180, 45);

  const sent = h.claims();
  assert.equal(sent.length, 2, 'a new layout epoch mints a new measurement and claims it');
  assert.equal(sent[1].measurement.measurementId, N + 1);
  assert.equal(sent[1].measurement.layoutEpoch, 2);
  assert.equal(sent[1].measurement.cols, 180);
});

test('after a REJECTED ACK for the queued claim, the next fit still claims (convergence is not wedged)', () => {
  const h = makeHarness();
  const s = h.newSession('sess-1');

  h.localFit(s, WIDE_GRID.cols, WIDE_GRID.rows, 'local-fit', { force: true });
  const claim = h.claims()[0];
  const N = claim.measurement.measurementId;
  h.queuedAck(s, claim, PTY_GRID);

  h.settledAck(s, claim, 'rejected', { reason: 'not-visible', fields: { leaseMeasurementId: 0 } });
  assert.equal(s._terminalGeometryClaimAwaitingV2, null, 'a rejected ACK releases the correlation handle');
  assert.equal(s._geometryClaimDispositionV2, 'rejected');

  h.refit(s, WIDE_GRID.cols, WIDE_GRID.rows);
  const sent = h.claims();
  assert.equal(sent.length, 2, 'the next fit must still reach the wire after a rejection');
  assert.ok(sent[1].measurement.measurementId > N, 'the rejected proof was invalidated, so a strictly newer one is claimed');
});

// The DEFAULT behaviour of `_applyTerminalActivationGrid` (opts omitted) is unchanged --
// both the applied-resize branch and the equal-grid-no-ledger branch still record a measurement.
// This is the extracted-function harness (tests/activation-grid-reports-resize.test.js shape) so
// the default path is asserted independently of the queued branch's new 4th argument.
function loadApplyGrid(context) {
  const text = functionSpans(readDashboardClientSource(root))
    .find((span) => span.name === '_applyTerminalActivationGrid').text;
  // eslint-disable-next-line no-new-func
  return new Function('context', `with (context) { return (${text}); }`)(context);
}

function fakeResizableSession(cols, rows) {
  const term = {
    cols,
    rows,
    resize(c, r) { term.cols = c; term.rows = r; return true; },
  };
  return { _id: 'sess-1', term };
}

function applyGridContext() {
  const recorded = [];
  const resizeReports = [];
  const context = {
    Math,
    Number,
    _recomputeFollowBottom() {},
    _recordTerminalFitMeasurement(s, id, grid) { recorded.push({ id, grid }); return { measurementId: recorded.length }; },
    _sendTerminalResizeIfChanged(...args) { resizeReports.push(args); return true; },
    window: { TerminalGeometryClaim: {} },
  };
  return { context, recorded, resizeReports, apply: loadApplyGrid(context) };
}

test('_applyTerminalActivationGrid with opts omitted still records a measurement on the applied-resize branch', () => {
  const h = applyGridContext();
  const s = fakeResizableSession(94, 45);
  assert.equal(h.apply(s, { cols: 196, rows: 45 }, null), true);
  assert.deepEqual(h.recorded, [{ id: 'sess-1', grid: { cols: 196, rows: 45 } }],
    'the default (no opts) path must record the applied grid');
  assert.equal(h.resizeReports.length, 0, 'the measurement chokepoint replaces the bare resize report');
});

test('_applyTerminalActivationGrid with opts omitted still bootstraps the ledger on the equal-grid branch', () => {
  const h = applyGridContext();
  const s = fakeResizableSession(196, 45);
  assert.equal(h.apply(s, { cols: 196, rows: 45 }, null), true);
  assert.deepEqual(h.recorded, [{ id: 'sess-1', grid: { cols: 196, rows: 45 } }],
    'an equal grid with no ledger must still register the viewer');
  assert.equal(h.resizeReports.length, 0);
});

test('the presentation-only opt-out records nothing and reports nothing on either branch', () => {
  const h = applyGridContext();
  const applied = fakeResizableSession(94, 45);
  assert.equal(h.apply(applied, { cols: 196, rows: 45 }, null, { recordMeasurement: false }), true);
  assert.equal(applied.term.cols, 196, 'the presentation rollback still applies the grid');

  const equal = fakeResizableSession(196, 45);
  assert.equal(h.apply(equal, { cols: 196, rows: 45 }, null, { recordMeasurement: false }), true);

  assert.deepEqual(h.recorded, [], 'opts.recordMeasurement === false must record no measurement on either branch');
  assert.equal(h.resizeReports.length, 0, 'and must not fall back to a bare resize report');
});

// Meta-test over 50 seeded cycles. Deterministic PRNG (no Math.random, no clock).
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('50 seeded cycles -- exactly one claim per cycle and the wide grid wins every time', () => {
  const rng = mulberry32(0xC0FFEE);
  const h = makeHarness();
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const s = h.newSession(`sess-cycle-${cycle}`);
    const before = h.claims().length;

    h.localFit(s, WIDE_GRID.cols, WIDE_GRID.rows, 'local-fit', { force: true });
    const sent = h.claims();
    assert.equal(sent.length - before, 1, `cycle ${cycle}: the fit sends exactly one claim`);
    const claim = sent[sent.length - 1];

    h.queuedAck(s, claim, PTY_GRID);
    assert.equal(s.term.cols, PTY_GRID.cols, `cycle ${cycle}: the queued ACK presents the PTY grid`);

    // The pane is still 196 wide, so its own next measure re-widens the local xterm; K in [0, 5]
    // further refits at the same grid follow. Every one of them re-observes the SAME proof.
    h.refit(s, WIDE_GRID.cols, WIDE_GRID.rows);
    const refits = Math.floor(rng() * 6); // K in [0, 5]
    for (let i = 0; i < refits; i += 1) h.refit(s, WIDE_GRID.cols, WIDE_GRID.rows);

    assert.equal(h.claims().length, sent.length,
      `cycle ${cycle}: ${refits} refit(s) at the same grid/epochs must send no claim`);

    h.settledAck(s, claim, 'accepted', { committedGrid: WIDE_GRID });
    assert.equal(s.term.cols, WIDE_GRID.cols, `cycle ${cycle}: the wide grid must be what the pane ends on`);
    assert.equal(h.claims().length, sent.length, `cycle ${cycle}: the terminal ACK must not mint another claim`);
  }
});
