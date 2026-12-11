'use strict';

// A composed unit regression for the forced geometry claim round-trip. This deliberately
// executes the production runtime slices together: the measurement ledger and geometry
// runtime are real; only DOM/UI effects and the WebSocket are reduced to a bounded queue.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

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

const currentSource = slice('runtime01', '_currentTerminalGeometryMeasurementV2');
const claimSource = slice('runtime01', '_sendTerminalGeometryClaimV2');
const ackSource = [
  slice('runtime02', '_queuedTerminalGeometryClaimRecordV2'),
  slice('runtime02', '_onTerminalGeometryClaimAckV2'),
].join('\n');
const resizeSource = slice('runtime02', '_sendTerminalResizeIfChanged');
const runtimeForSource = slice('runtime04', '_sessionGeometryRuntimeFor');
const snapshotSource = slice('runtime04', '_sessionGeometrySnapshot');
const measurementContextSource = slice('runtime01', '_terminalGeometryMeasurementContextV2');
const recordSource = slice('runtime18', '_recordTerminalFitMeasurement');

function prePatchSource() {
  // The exact two broken identity comparisons from the base: snapshots clone their
  // measurements, therefore each comparison remains false/true forever respectively.
  const oldResize = resizeSource.replace(
    /const acceptedCurrentMeasurement = measurement[\s\S]*?s\._geometryClaimDispositionV2 === 'accepted';/,
    "const acceptedCurrentMeasurement = measurement\n      && measurement === _sessionGeometrySnapshot(s).measurement\n      && Number(measurement.cols) === cols\n      && Number(measurement.rows) === rows\n      && s._geometryClaimDispositionV2 === 'accepted';",
  );
  const oldRecord = recordSource.replace(
    /const measurementChanged = !!measurement && \([\s\S]*?\n  \);/,
    'const measurementChanged = !!measurement && measurement !== previousMeasurement;',
  );
  assert.notEqual(oldResize, resizeSource, 'candidate must replace the fixed resize proof');
  assert.notEqual(oldRecord, recordSource, 'candidate must replace the fixed measurement comparison');
  return { resize: oldResize, record: oldRecord };
}

function makeHarness(candidate = null) {
  const outbound = [];
  const context = {
    Number, String, Math, Date, queueMicrotask, console,
    state: { _socketGeneration: 11, activeTab: 'roundtrip', sessions: new Map() },
    document: { visibilityState: 'visible' },
    window: {
      SessionGeometryRuntime: { createSessionGeometryRuntime },
      TerminalGeometryClaim: { createMeasurementLedger, buildGeometryClaim },
      TerminalGeometryClaimAck: { evaluateGeometryClaimAck },
    },
    send(message) { outbound.push(message); return true; },
    _sessionViewState: () => ({ layoutEpoch: 1, visibilityEpoch: 1 }),
    _sessionVisibility: () => 'visible',
    _isAgentTuiSession: () => false,
    _isSessionStreaming: () => false,
    _deferResizeDuringStream: () => {},
    _isAgentMicroRowsFlapDims: () => false,
    _recordRowsFlapDiagnostic: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _terminalResizeEmitSite: reason => reason,
    _terminalRestoreDimsAreMeasured: () => true,
    terminalGridProvenance: () => 'measured',
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => null,
    _applyTerminalActivationGrid: () => {},
    isSessionVisibleInSplit: () => false,
    _onTerminalGeometryClaimAckResetV2: () => false,
  };
  const session = {
    _id: 'roundtrip', term: {
      cols: 120, rows: 40,
      element: { getBoundingClientRect: () => ({ width: 960, height: 640 }) },
    },
    _geometryClaimDispositionV2: 'accepted',
  };
  context.state.sessions.set(session._id, session);
  vm.createContext(context);
  vm.runInContext([
    measurementContextSource, runtimeForSource, snapshotSource, currentSource, claimSource,
    candidate?.record || recordSource, candidate?.resize || resizeSource, ackSource,
  ].join('\n'), context);

  let cursor = 0;
  function acknowledge(message, disposition = 'accepted', reason = 'claim-accepted') {
    context._onTerminalGeometryClaimAckV2({
      type: 'terminal-geometry-claim-ack-v2', id: session._id,
      socketGeneration: message.socketGeneration,
      measurementId: message.measurement.measurementId,
      expectedOwnerGeneration: message.expectedOwnerGeneration,
      ownerGeneration: 7, committedGrid: { cols: message.measurement.cols, rows: message.measurement.rows },
      disposition, reason,
    });
  }
  function drain(max = 12) {
    let drained = 0;
    while (cursor < outbound.length && drained < max) {
      const message = outbound[cursor++];
      drained += 1;
      if (message.type !== 'terminal-geometry-claim-v2') continue;
      acknowledge(message);
    }
    return { drained, exhausted: drained === max && cursor < outbound.length };
  }

  return {
    context, session, outbound, drain, acknowledge,
    resize: (reason, opts) => context._sendTerminalResizeIfChanged(session, session._id, reason, opts),
    snapshot: () => context._sessionGeometrySnapshot(session),
  };
}

function counts(outbound) {
  return {
    claims: outbound.filter(message => message.type === 'terminal-geometry-claim-v2').length,
    resizes: outbound.filter(message => message.type === 'resize').length,
  };
}

test('forced geometry ACK round-trip emits one resize, stays bounded, and only trusts its correlated proof', () => {
  const h = makeHarness();

  // The first call refreshes the current measurement into a cloned runtime snapshot;
  // it may not resize until the ACK records an independent accepted proof.
  assert.equal(h.resize('forced-roundtrip', { force: true, cols: 120, rows: 40 }), false);
  assert.deepEqual(counts(h.outbound), { claims: 1, resizes: 0 });
  assert.equal(h.snapshot().pending, true);
  assert.equal(h.drain().exhausted, false, 'one accepted ACK must converge without queue growth');
  assert.deepEqual(counts(h.outbound), { claims: 1, resizes: 1 });
  assert.deepEqual({ ...h.outbound.find(message => message.type === 'resize') }, {
    type: 'resize', id: 'roundtrip', cols: 120, rows: 40,
    geometryProtocolVersion: 2, socketGeneration: 11, ownerGeneration: 7,
    measurementId: h.snapshot().measurement.measurementId, layoutEpoch: 1,
    emitSite: 'forced-roundtrip',
  });
  assert.equal(h.snapshot().pending, false);
  assert.equal(h.session._terminalGeometryPendingResizeV2, null);

  // An unchanged fit observes the same stable ledger proof and neither queues nor claims.
  const unchanged = h.context._recordTerminalFitMeasurement(h.session, h.session._id, { cols: 120, rows: 40 });
  assert.equal(unchanged.measurementId, h.snapshot().measurement.measurementId);
  assert.deepEqual(counts(h.outbound), { claims: 1, resizes: 1 });
  assert.equal(h.snapshot().pending, false);
  assert.equal(h.session._terminalGeometryPendingResizeV2, null);

  // _currentTerminalGeometryMeasurementV2 updates the runtime before the forced decision.
  // That newer measurement must not borrow the old accepted proof/disposition.
  h.session.term.cols = 121; // make the next fit valid before current() refreshes its snapshot
  const newer = h.session._terminalMeasurementLedger.recordFit({ socketGeneration: 11, layoutEpoch: 1, visibilityEpoch: 1, visible: true, termCols: 121, termRows: 40, containerWidth: 960, containerHeight: 640, cols: 121, rows: 40 });
  assert.ok(newer.measurementId > h.snapshot().acceptedMeasurement.measurementId);
  assert.equal(h.resize('new-measurement', { force: true, cols: 121, rows: 40 }), false);
  assert.deepEqual(counts(h.outbound), { claims: 2, resizes: 1 });
  assert.notEqual(h.snapshot().acceptedMeasurement.measurementId, h.snapshot().measurement.measurementId);
  assert.equal(h.drain().exhausted, false);
  assert.deepEqual(counts(h.outbound), { claims: 2, resizes: 2 });
  assert.equal(h.snapshot().acceptedMeasurement.measurementId, h.snapshot().measurement.measurementId);
});

test('accepted proof is cloned and socket reset clears it before a stale proof can authorize resize', () => {
  const h = makeHarness();
  h.resize('seed', { force: true, cols: 120, rows: 40 });
  h.drain();
  const clone = h.snapshot();
  clone.acceptedMeasurement.measurementId = 999;
  assert.notEqual(h.snapshot().acceptedMeasurement.measurementId, 999, 'snapshot must not expose runtime state');

  h.context.state._socketGeneration = 12;
  h.session._sessionGeometryRuntime.resetSocket(12);
  assert.equal(h.snapshot().acceptedMeasurement, null);
  assert.equal(h.resize('after-socket-reset', { force: true, cols: 120, rows: 40 }), false);
  assert.equal(counts(h.outbound).resizes, 1, 'stale accepted proof must not send after reset');
  assert.equal(counts(h.outbound).claims, 2);
  assert.equal(h.drain().exhausted, false);
  assert.equal(counts(h.outbound).resizes, 2);
});

test('queued and retained ACKs cannot manufacture an accepted resize proof', () => {
  const queued = makeHarness();
  queued.resize('queued-claim', { force: true, cols: 120, rows: 40 });
  const queuedClaim = queued.outbound[0];
  queued.acknowledge(queuedClaim, 'queued', 'interaction-hysteresis-queued');
  assert.equal(queued.snapshot().acceptedMeasurement, null);
  assert.equal(queued.snapshot().queued, true);
  assert.deepEqual(counts(queued.outbound), { claims: 1, resizes: 0 });
  queued.acknowledge(queuedClaim);
  assert.deepEqual(counts(queued.outbound), { claims: 1, resizes: 1 });
  assert.equal(queued.snapshot().acceptedMeasurement.measurementId, queuedClaim.measurement.measurementId);

  const retained = makeHarness();
  retained.resize('retained-claim', { force: true, cols: 120, rows: 40 });
  retained.acknowledge(retained.outbound[0], 'retained', 'other-client-live');
  assert.equal(retained.snapshot().acceptedMeasurement, null);
  assert.equal(retained.snapshot().pending, false);
  assert.deepEqual(counts(retained.outbound), { claims: 1, resizes: 0 });
});

test('injected base identity comparisons reproduce the unbounded forced ACK loop (RED proof)', () => {
  const h = makeHarness(prePatchSource());
  assert.equal(h.resize('base-forced-roundtrip', { force: true, cols: 120, rows: 40 }), false);
  const result = h.drain(8);
  assert.equal(result.exhausted, true, 'base candidate must keep generating claim/ACK work');
  assert.deepEqual(counts(h.outbound), { claims: 9, resizes: 0 });
});
