'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCancelCadence } = require('../lib/cancel-cadence');

test('cancellation checks are triggered by bytes before the 500-row ceiling', () => {
  let checks = 0;
  const cadence = createCancelCadence(() => { checks += 1; }, {
    maxRows: 500,
    maxBytes: 64 * 1024,
  });
  for (let i = 0; i < 100; i += 1) cadence.observe(1024 * 1024);
  assert.equal(checks, 100, 'one-megabyte rows must be cancellable at every row boundary');
});

test('cancellation checks remain bounded for many tiny rows', () => {
  let checks = 0;
  const cadence = createCancelCadence(() => { checks += 1; });
  for (let i = 0; i < 999; i += 1) cadence.observe(1);
  assert.equal(checks, 1, '500-row cadence checks once before row 1000');
});

test('a cancelled scan of one-megabyte records abandons at the first cancellation boundary', () => {
  const cancelled = new Error('cancelled');
  let processed = 0;
  const cadence = createCancelCadence(() => { throw cancelled; }, {
    maxRows: 500,
    maxBytes: 64 * 1024,
  });
  assert.throws(() => {
    for (let i = 0; i < 100; i += 1) {
      processed += 1;
      cadence.observe(1024 * 1024);
    }
  }, cancelled);
  // The scan abandons synchronously at the first cancellation check, not after some wait:
  // `processed === 1` proves the loop stopped at record 1 of 100, before any further work.
  assert.equal(processed, 1, 'the first large record reaches a cancellation boundary');
});
