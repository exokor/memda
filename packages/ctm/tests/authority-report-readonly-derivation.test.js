'use strict';
// The
// 'terminal-authority-divergence' diagnostic's `readOnly` field switched from the client's
// self-report to the SERVER's own verdict -- does THIS socket hold input authority over the
// current lease, per validateGeometryInputAuthority (the exact same check
// _maybeHandoffPrimaryOnInteract already runs at server.js ~44048). The client's own word is
// kept alongside as `clientReadOnly` so a disagreement between the two is visible in one row.
//
// Sliced with extractFunctionSource (vm-sandboxed) rather than requiring server.js directly --
// server.js has heavy top-level side effects (opening the real DB, binding ports) that a unit
// test must not trigger.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { diffTerminalAuthority } = require('../lib/terminal-authority-divergence');
const { validateGeometryInputAuthority } = require('../lib/terminal-geometry-claim');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// Builds a fresh sandbox per call so recorded rows/spy calls from one case never leak into
// the next. `overrides` lets a case replace the lease/session/details shape.
function load(overrides = {}) {
  const recorded = [];
  const dispatched = [];
  const ctx = Object.assign({
    console,
    Number, String, Math, Date,
    devFaultApi: {
      applyLeaseBeliefDesyncIfArmed() {},
      applyMeasurementSkewIfArmed() {},
    },
    _geometryLease: () => overrides.lease || null,
    _revokeGeometryLease: () => {},
    _commitGeometryLease: () => {},
    recordSessionDiagnostic: (sessionId, event, payload) => { recorded.push({ sessionId, event, payload }); },
    diffTerminalAuthority,
    _isLiveTerminalSession: () => true,
    _sendAuthorityVerdictV2: () => {},
    recordDivergenceAndAge: () => 0,
    activationRemediationDeferred: () => false,
    computeWedgeActionable: () => false,
    _wedgeConsecutiveTracker: { observe: () => ({}) },
    _authorityReportReconcilerDispatch: (args) => { dispatched.push(args); },
    _isAuthorityAdoptReconcilable: () => false,
    validateGeometryInputAuthority,
    _geometryFocusClient: (session) => (overrides.focusOwnerWs !== undefined ? overrides.focusOwnerWs : session?._focusOwnerWs),
  }, overrides.sandbox || {});
  vm.runInNewContext(
    `${extractFunctionSource(serverSrc, '_recordTerminalAuthorityReport', { kind: 'function', sourcePath: SERVER_PATH }).text}\nthis._fn = _recordTerminalAuthorityReport;`,
    ctx,
  );
  return { fn: ctx._fn, recorded, dispatched };
}

const SESSION_ID = 'sess-1';
const CLIENT_ID = 'client-a';

function baseSession(ws) {
  return { _ptyCols: 80, _ptyRows: 24, _focusOwnerWs: ws };
}

test('lease held by ANOTHER client, client reports locked ⇒ server readOnly:true, clientReadOnly:false, lockedWithoutDivergence:true', () => {
  const ws = { clientId: CLIENT_ID, socketGeneration: 3 };
  const otherLease = { clientId: 'client-b', ownerGeneration: 5, socketGeneration: 9, measurementId: 1 };
  const session = baseSession(ws);
  const { fn, recorded } = load({ lease: otherLease });
  fn(ws, session, SESSION_ID, {
    believesOwnsLease: false,
    ownerGeneration: 5,
    measurementId: 1,
    cols: 80,
    rows: 24,
    inputEnabled: false,
    readOnly: false,
    blocker: 'read_only',
  });
  assert.strictEqual(recorded.length, 1, 'a locked-without-divergence row must be recorded');
  const row = recorded[0].payload;
  assert.strictEqual(row.readOnly, true, 'server verdict: this client does not hold the lease');
  assert.strictEqual(row.clientReadOnly, false, "client's own self-report is preserved verbatim");
  assert.strictEqual(row.lockedWithoutDivergence, true);
});

test('lease held by THIS client, inputEnabled:true ⇒ healthy report, no row recorded (early return)', () => {
  const ws = { clientId: CLIENT_ID, socketGeneration: 3 };
  const ownLease = { clientId: CLIENT_ID, ownerGeneration: 5, socketGeneration: 3, measurementId: 1 };
  const session = baseSession(ws);
  const { fn, recorded } = load({ lease: ownLease });
  fn(ws, session, SESSION_ID, {
    believesOwnsLease: true,
    ownerGeneration: 5,
    measurementId: 1,
    cols: 80,
    rows: 24,
    inputEnabled: true,
    readOnly: false,
  });
  assert.strictEqual(recorded.length, 0, 'a healthy, non-divergent, non-locked report must not write a diagnostic row');
});

test('lease held by THIS client but client claims readOnly:true ⇒ server readOnly:false, clientReadOnly:true', () => {
  const ws = { clientId: CLIENT_ID, socketGeneration: 3 };
  const ownLease = { clientId: CLIENT_ID, ownerGeneration: 5, socketGeneration: 3, measurementId: 1 };
  const session = baseSession(ws);
  const { fn, recorded } = load({ lease: ownLease });
  fn(ws, session, SESSION_ID, {
    believesOwnsLease: true,
    ownerGeneration: 5,
    measurementId: 1,
    cols: 80,
    rows: 24,
    inputEnabled: false,
    readOnly: true,
    blocker: 'client-side-lock',
  });
  assert.strictEqual(recorded.length, 1, 'a lockedWithoutDivergence row must still be recorded (agree-but-locked)');
  const row = recorded[0].payload;
  assert.strictEqual(row.readOnly, false, 'server verdict: this client DOES hold the lease, so server says NOT read-only');
  assert.strictEqual(row.clientReadOnly, true, "client's own self-report of readOnly is preserved verbatim");
});
