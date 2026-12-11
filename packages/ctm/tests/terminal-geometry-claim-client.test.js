'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const {
  activationTupleMatches,
  buildGeometryClaim,
  createMeasurementLedger,
} = require('../public/js/terminal-geometry-claim');

test('only a visible successful fit mints immutable current measurement proof', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 4 });
  const fit = {
    visible: true, socketGeneration: 4, layoutEpoch: 2, visibilityEpoch: 1,
    cols: 80, rows: 24, termCols: 80, termRows: 24,
    containerWidth: 800, containerHeight: 480,
  };
  assert.equal(ledger.recordFit({ ...fit, visible: false }), null);
  const proof = ledger.recordFit(fit);
  assert.deepEqual(proof, {
    schemaVersion: 2, measurementId: 1, socketGeneration: 4, layoutEpoch: 2,
    visibilityEpoch: 1, cols: 80, rows: 24, source: 'fit',
  });
  assert.equal(Object.isFrozen(proof), true);
  assert.equal(ledger.current(fit), proof);
});

test('socket, layout, and visibility generations fence stale measurement proof', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 7 });
  const fit = {
    visible: true, socketGeneration: 7, layoutEpoch: 3, visibilityEpoch: 2,
    cols: 189, rows: 44, termCols: 189, termRows: 44,
    containerWidth: 1200, containerHeight: 600,
  };
  ledger.recordFit(fit);
  assert.equal(ledger.current({ ...fit, socketGeneration: 8 }), null);
  assert.equal(ledger.current({ ...fit, layoutEpoch: 4 }), null);
  assert.equal(ledger.current({ ...fit, visibilityEpoch: 3 }), null);
  assert.equal(ledger.current({ ...fit, visible: false }), null);
});

test('invalid, fractional, and out-of-range fit data fails closed', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 1 });
  for (const sample of [
    { cols: 0, rows: 24 }, { cols: 80.5, rows: 24 }, { cols: 1001, rows: 24 },
    { cols: 80, rows: NaN }, { cols: 80, rows: 24, layoutEpoch: 0 },
  ]) {
    assert.equal(ledger.recordFit({
      visible: true, socketGeneration: 1, layoutEpoch: 1, visibilityEpoch: 1,
      termCols: sample.cols, termRows: sample.rows,
      containerWidth: 800, containerHeight: 480,
      ...sample,
    }), null);
  }
});

// Reproduces C2 live -- a socket-generation bump zeroes nextMeasurementId (via
// beginSocket) while the server's lease measurementId is still ahead. Without seeding, the
// gap between the client's restart-at-1 and the server's held id is PERMANENT (the server
// never decrements its lease). seedMeasurementLedger must close it.
test('seedMeasurementLedger closes the socket-generation restart gap (RED at base: beginSocket alone leaves the client permanently behind)', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 4 });
  const fit = {
    visible: true, socketGeneration: 4, layoutEpoch: 1, visibilityEpoch: 1,
    cols: 170, rows: 40, termCols: 170, termRows: 40,
    containerWidth: 1200, containerHeight: 600,
  };
  const first = ledger.recordFit(fit); // mints measurementId 1 -- this is the client's claim
  assert.equal(first.measurementId, 1);
  // The server's lease is already at measurementId 2 (e.g. from a prior generation this
  // client lost track of). A new socket generation arrives:
  ledger.beginSocket(5);
  // BASE BEHAVIOR (documented, not asserted as the fix): beginSocket alone resets to 0, so
  // the very next fit would mint measurementId 1 again -- permanently behind the server's 2.
  // THE FIX: seed from the server's taught identity before the next fit.
  const seeded = ledger.seedMeasurementLedger({ leaseMeasurementId: 2, ownerGeneration: 7, socketGeneration: 5 });
  assert.equal(seeded, true);
  const next = ledger.recordFit({ ...fit, socketGeneration: 5, layoutEpoch: 2, visibilityEpoch: 2 });
  assert.equal(next.measurementId, 3, 'next fit must mint strictly above the taught leaseMeasurementId (2)');
});

test('seedMeasurementLedger only raises (never lowers) nextMeasurementId within the same generation', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 9 });
  const fit = {
    visible: true, socketGeneration: 9, layoutEpoch: 1, visibilityEpoch: 1,
    cols: 100, rows: 30, termCols: 100, termRows: 30,
    containerWidth: 800, containerHeight: 480,
  };
  ledger.recordFit(fit); // measurementId 1
  ledger.recordFit({ ...fit, layoutEpoch: 2 }); // measurementId 2
  // A stale/lower teach must not roll nextMeasurementId backward.
  assert.equal(ledger.seedMeasurementLedger({ leaseMeasurementId: 1, socketGeneration: 9 }), false);
  const after = ledger.recordFit({ ...fit, layoutEpoch: 3 });
  assert.equal(after.measurementId, 3);
  // A higher same-generation teach (e.g. a rejected claim's leaseMeasurementId) does raise it.
  assert.equal(ledger.seedMeasurementLedger({ leaseMeasurementId: 9, socketGeneration: 9 }), true);
  const raised = ledger.recordFit({ ...fit, layoutEpoch: 4 });
  assert.equal(raised.measurementId, 10);
});

test('seedMeasurementLedger seeding a NEWER generation invalidates the frozen proof and adopts that generation without waiting for beginSocket', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 1 });
  const fit = {
    visible: true, socketGeneration: 1, layoutEpoch: 1, visibilityEpoch: 1,
    cols: 80, rows: 24, termCols: 80, termRows: 24,
    containerWidth: 640, containerHeight: 480,
  };
  const proof = ledger.recordFit(fit);
  assert.equal(ledger.current(fit), proof);
  assert.equal(ledger.seedMeasurementLedger({ leaseMeasurementId: 5, socketGeneration: 2 }), true);
  // The old proof (generation 1) must no longer be current once generation 2 is adopted.
  assert.equal(ledger.current(fit), null);
  const next = ledger.recordFit({ ...fit, socketGeneration: 2, layoutEpoch: 2, visibilityEpoch: 2 });
  assert.equal(next.measurementId, 6);
});

test('activation payloads and painted frames require the exact accepted geometry tuple', () => {
  const measurement = Object.freeze({
    schemaVersion: 2, measurementId: 4, socketGeneration: 7, layoutEpoch: 3,
    visibilityEpoch: 2, cols: 189, rows: 44, source: 'fit',
  });
  const message = {
    geometryProtocolVersion: 2,
    socketGeneration: 7,
    ownerGeneration: 9,
    measurementId: 4,
    layoutEpoch: 3,
    grid: { cols: 189, rows: 44 },
  };
  assert.equal(activationTupleMatches({ measurement, ownerGeneration: 9, message }), true);
  assert.equal(activationTupleMatches({
    measurement,
    ownerGeneration: 9,
    message: { ...message, grid: undefined, cols: 189, rows: 44 },
  }), true, 'state-sync frames carry the same tuple with top-level grid dimensions');
  for (const mismatch of [
    { socketGeneration: 8 },
    { ownerGeneration: 10 },
    { measurementId: 5 },
    { layoutEpoch: 4 },
    { grid: { cols: 120, rows: 30 } },
    { geometryProtocolVersion: 1 },
  ]) {
    assert.equal(activationTupleMatches({
      measurement,
      ownerGeneration: 9,
      message: { ...message, ...mismatch },
    }), false);
  }
});

test('reviewer guard: a stale-generation teach never drags the ledger backwards', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 10 });
  // Mint two measurements on generation 10 so nextMeasurementId is ahead.
  const fit = (over = {}) => ledger.recordFit({
    visible: true, socketGeneration: 10, layoutEpoch: 1, visibilityEpoch: 1,
    cols: 170, rows: 47, termCols: 170, termRows: 47,
    containerWidth: 1200, containerHeight: 600, ...over,
  });
  assert.equal(fit().measurementId, 1);
  assert.equal(fit({ cols: 171, termCols: 171 }).measurementId, 2);
  // A late ack from dead generation 9 teaches a lease id from that old world.
  const moved = ledger.seedMeasurementLedger({
    leaseMeasurementId: 1, ownerGeneration: 4, socketGeneration: 9,
  });
  assert.equal(moved, false, 'an older generation must not adopt');
  // The ledger must still be on generation 10 with its counter intact: a fresh
  // fit on generation 10 mints 3, not a restart at or below the stale teach.
  assert.equal(fit({ cols: 172, termCols: 172 }).measurementId, 3);
  // A strictly newer generation DOES adopt and seeds from the taught lease id.
  assert.equal(ledger.seedMeasurementLedger({
    leaseMeasurementId: 5, ownerGeneration: 6, socketGeneration: 11,
  }), true);
  assert.equal(ledger.recordFit({
    visible: true, socketGeneration: 11, layoutEpoch: 1, visibilityEpoch: 1,
    cols: 172, rows: 47, termCols: 172, termRows: 47,
    containerWidth: 1200, containerHeight: 600,
  }).measurementId, 6, 'post-adoption fits mint strictly above the taught lease id');
});

// Merged from tests/terminal-geometry-measurement.test.js (≥
// 80 % surface pair — see consolidated). That
// file's "only a successful visible fit mints immutable current measurement
// proof" test and the fail-closed half of "measurement proof is contextual
// and stale layout, visibility, or socket generations fail closed" were
// dropped as true duplicates of the two tests above (same normalised body,
// different literal socketGeneration/cols/rows). The beginSocket-then-fit
// monotonic-reset tail of that second test is unique and kept below.
test('beginSocket resets the measurement id sequence for the new socket generation', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 7 });
  const fit = {
    visible: true, socketGeneration: 7, layoutEpoch: 3, visibilityEpoch: 2,
    cols: 189, rows: 44, termCols: 189, termRows: 44,
    containerWidth: 1200, containerHeight: 600,
  };
  ledger.recordFit(fit);

  ledger.beginSocket(8);
  assert.equal(ledger.current({ ...fit, socketGeneration: 8 }), null);
  const next = ledger.recordFit({ ...fit, socketGeneration: 8, cols: 80, rows: 24, termCols: 80, termRows: 24 });
  assert.equal(next.measurementId, 1, 'measurement ids are monotonic within a socket generation');
  assert.equal(next.cols, 80, 'a genuinely measured narrow terminal is valid');
  assert.equal(next.rows, 24);
});

test('repeated no-op fits reuse one proof so claim acknowledgements cannot be starved', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 7 });
  const fit = {
    socketGeneration: 7, layoutEpoch: 3, visibilityEpoch: 2, visible: true,
    containerWidth: 1200, containerHeight: 600,
    cols: 189, rows: 44, termCols: 189, termRows: 44,
  };
  const first = ledger.recordFit(fit);
  const repeated = ledger.recordFit(fit);
  assert.equal(repeated, first);
  assert.equal(repeated.measurementId, 1);

  const changedLayout = ledger.recordFit({ ...fit, layoutEpoch: 4 });
  assert.notEqual(changedLayout, first);
  assert.equal(changedLayout.measurementId, 2);
});

test('geometry claims carry the complete proof and compare-and-set generation', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 7 });
  const measurement = ledger.recordFit({
    socketGeneration: 7, layoutEpoch: 3, visibilityEpoch: 2, visible: true,
    containerWidth: 1200, containerHeight: 600,
    cols: 189, rows: 44, termCols: 189, termRows: 44,
  });
  assert.deepEqual(buildGeometryClaim({
    sessionId: 'session-a',
    intent: 'reconnect',
    expectedOwnerGeneration: 4,
    measurement,
  }), {
    type: 'terminal-geometry-claim-v2',
    id: 'session-a',
    socketGeneration: 7,
    intent: 'reconnect',
    measurement,
    expectedOwnerGeneration: 4,
  });
  assert.equal(buildGeometryClaim({ sessionId: 'session-a', intent: 'reconnect', measurement: null }), null);
});

test('only the successful FitAddon boundary records fit proof in browser wiring', () => {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const measuredStart = html.indexOf('function _markTerminalDimsMeasured');
  const fitRecordStart = html.indexOf('function _recordTerminalFitMeasurement');
  const fitStart = html.indexOf('function _fitTerminalWithBaseline');
  const fitEnd = html.indexOf('function _scheduleTerminalActivationSettleFit', fitStart);
  assert.ok(measuredStart > 0 && fitRecordStart > measuredStart && fitStart > fitRecordStart && fitEnd > fitStart);
  assert.doesNotMatch(html.slice(measuredStart, fitRecordStart), /\.recordFit\s*\(/,
    'state-sync or restored measured provenance cannot mint FitAddon proof');
  assert.match(html.slice(fitRecordStart, fitStart), /\.recordFit\s*\(/);
  assert.match(html.slice(fitStart, fitEnd),
    /_deferTerminalMutationForRenderController\([\s\S]*?\(\) => _fitTerminalWithBaseline\(s, id, options\)/,
    'deferred activation fit preserves allowActivationMeasurement and the exact fit options');
  assert.match(html.slice(fitStart, fitEnd), /if \((?:fitMeasured|completedVisibleFit)\) \{[\s\S]*?_recordTerminalFitMeasurement\(s, id\);[\s\S]*?\}/);
});
