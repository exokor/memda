'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionGeometryRuntime } = require('../public/js/session-geometry-runtime');

test('geometry runtime owns viewer role, lease fence, and local measurement without activation state', () => {
  const runtime = createSessionGeometryRuntime({ socketGeneration: 4 });
  assert.deepEqual(runtime.snapshot(), {
    access: 'owner', socketGeneration: 4, ownerGeneration: 0,
    committedGrid: { cols: 0, rows: 0 }, measurement: null, acceptedMeasurement: null,
    pending: false, queued: false, correctionFence: 0, stabilizer: null,
  });

  runtime.setViewerRole('secondary');
  runtime.setLease({ socketGeneration: 4, ownerGeneration: 7, committedGrid: { cols: 120, rows: 40 } });
  runtime.setMeasurement({ socketGeneration: 4, measurementId: 9, cols: 120, rows: 40 });
  runtime.setPending(true);
  runtime.setQueued(true);
  runtime.setCorrectionFence(4);
  assert.deepEqual(runtime.snapshot(), {
    access: 'read-only', socketGeneration: 4, ownerGeneration: 7,
    committedGrid: { cols: 120, rows: 40 },
    measurement: { socketGeneration: 4, measurementId: 9, cols: 120, rows: 40 }, acceptedMeasurement: null,
    pending: true, queued: true, correctionFence: 4, stabilizer: null,
  });
  assert.equal('activationEpoch' in runtime.snapshot(), false);
});

test('a socket generation reset clears stale geometry authority but preserves no activation data', () => {
  const runtime = createSessionGeometryRuntime({ socketGeneration: 1 });
  runtime.setLease({ socketGeneration: 1, ownerGeneration: 3, committedGrid: { cols: 80, rows: 24 } });
  runtime.setMeasurement({ socketGeneration: 1, measurementId: 2, cols: 80, rows: 24 });
  runtime.resetSocket(2);
  assert.deepEqual(runtime.snapshot(), {
    access: 'owner', socketGeneration: 2, ownerGeneration: 0,
    committedGrid: { cols: 0, rows: 0 }, measurement: null, acceptedMeasurement: null,
    pending: false, queued: false, correctionFence: 0, stabilizer: null,
  });
});

test('stale socket updates cannot repopulate reset geometry authority', () => {
  const runtime = createSessionGeometryRuntime({ socketGeneration: 4 });
  runtime.resetSocket(5);
  runtime.setLease({ socketGeneration: 4, ownerGeneration: 9, committedGrid: { cols: 120, rows: 40 } });
  runtime.setMeasurement({ socketGeneration: 4, measurementId: 8, cols: 120, rows: 40 });
  assert.deepEqual(runtime.snapshot(), {
    access: 'owner', socketGeneration: 5, ownerGeneration: 0,
    committedGrid: { cols: 0, rows: 0 }, measurement: null, acceptedMeasurement: null,
    pending: false, queued: false, correctionFence: 0, stabilizer: null,
  });
});
