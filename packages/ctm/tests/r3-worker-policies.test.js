'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createWorkSignal,
  shouldYieldToPending,
} = require('../lib/db-owner-work-signal');
const {
  createIngestAdmissionController,
  createIngestAdmissionSignal,
} = require('../lib/ingest-admission');

test('R3-B1 interactive work rings a separate doorbell and yields after the minimum bulk slice', () => {
  const signal = createWorkSignal();
  signal.increment('high');
  assert.equal(shouldYieldToPending(signal.view, { bulkElapsedMs: 199, minimumSliceMs: 200 }), false);
  assert.equal(shouldYieldToPending(signal.view, { bulkElapsedMs: 200, minimumSliceMs: 200 }), true);
  signal.increment('urgent');
  assert.equal(shouldYieldToPending(signal.view, { bulkElapsedMs: 0, minimumSliceMs: 200 }), true);
  signal.decrement('urgent');
  signal.decrement('high');
  assert.deepEqual(signal.snapshot(), { urgentPending: 0, interactivePending: 0 });
});

test('R3-B4 admission soft-throttles, hard-parks, and resumes with hysteresis', () => {
  const controller = createIngestAdmissionController({
    softWalBytes: 32,
    hardWalBytes: 128,
    softSojournMs: 100,
    hardSojournMs: 1000,
    recoverySamples: 2,
  });
  assert.equal(controller.sample({ walBytes: 40, sojournMs: 0 }).tier, 'soft');
  assert.equal(controller.getStatus().chunkMultiplier, 0.5);
  assert.equal(controller.sample({ walBytes: 140, sojournMs: 0 }).tier, 'hard');
  assert.equal(controller.getStatus().parked, true);
  assert.equal(controller.sample({ walBytes: 1, sojournMs: 1 }).tier, 'hard');
  assert.equal(controller.getStatus().reason, 'wal', 'hysteresis must preserve the triggering signal');
  assert.equal(controller.sample({ walBytes: 1, sojournMs: 1 }).tier, 'normal');
  assert.equal(controller.getStatus().parked, false);
});

test('R3-B4 admission publishes WAL and interactive sojourn gauges through shared memory', () => {
  const signal = createIngestAdmissionSignal();
  signal.publish({ tier: 'hard', walBytes: 129 * 1024, sojournMs: 1001, transitions: 3 });
  assert.deepEqual(signal.snapshot(), {
    tier: 'hard',
    walBytes: 129 * 1024,
    sojournMs: 1001,
    transitions: 3,
  });
});

test('R3-B4 interactive sojourn must remain elevated for one second before soft admission', () => {
  let now = 0;
  const controller = createIngestAdmissionController({
    now: () => now,
    softWalBytes: 1024,
    hardWalBytes: 2048,
    softSojournMs: 100,
    hardSojournMs: 1000,
    softSojournSustainMs: 1000,
  });
  assert.equal(controller.sample({ walBytes: 0, sojournMs: 101 }).tier, 'normal');
  now = 999;
  assert.equal(controller.sample({ walBytes: 0, sojournMs: 101 }).tier, 'normal');
  now = 1000;
  assert.equal(controller.sample({ walBytes: 0, sojournMs: 101 }).tier, 'soft');
  assert.equal(controller.sample({ walBytes: 0, sojournMs: 0 }).tier, 'soft');
  assert.equal(controller.sample({ walBytes: 0, sojournMs: 0 }).tier, 'normal');
});
