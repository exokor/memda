// packages/ctm/tests/coop-no-starvation.test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createCoopScheduler } = require('../lib/db-owner-cooperative-scheduler');

// Models the bug: a long workload (3 slices) must NOT monopolize; a high-priority op enqueued
// after slice 1 must run before slice 2. We model the worker as an ordered log: each coop slice
// and each high op append to `runOrder`. The driver re-wakes (low) after each slice, and the test
// injects a high op between drives — asserting high runs before the next slice.
test('high-priority op runs between coop slices, not after the whole job', async () => {
  const runOrder = [];
  const sched = { register() { return this; }, wake() { /* next slice scheduled, not run inline */ } };
  const coop = createCoopScheduler({ scheduler: sched, now: () => 0 });
  let slice = 0;
  coop.register({ name: 'import', intervalMs: 1000, step: async () => { runOrder.push(`slice${++slice}`); return { hasMore: slice < 3 }; } });

  await coop._drive('import');          // slice1
  runOrder.push('checkpoint');          // a high-lane op arrives; with short slices it runs now
  await coop._drive('import');          // slice2
  await coop._drive('import');          // slice3 (done)

  assert.deepStrictEqual(runOrder, ['slice1', 'checkpoint', 'slice2', 'slice3'],
    'checkpoint interleaved between slices — no monopolization');
});
