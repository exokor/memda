'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createCoopScheduler } = require('../lib/db-owner-cooperative-scheduler');

// Asserts the wiring CONTRACT used by server.js: a coop job whose step delegates to a dispatch
// function, gated by a degraded/startup gate, that re-wakes while the dispatch reports hasMore.
test('conversation-import coop job drains via hasMore then stops', async () => {
  const wakes = [];
  const sched = {
    registered: new Map(),
    register(d) { this.registered.set(d.name, d); return this; },
    wake(n, r) { wakes.push(n); },
  };
  const coop = createCoopScheduler({ scheduler: sched, now: () => 0 });
  let calls = 0;
  coop.register({
    name: 'conversation-import',
    intervalMs: 1000,
    startGate: () => true,
    step: async () => ({ hasMore: (++calls) < 3 }),   // stand-in for the dispatch wrapper
  });
  // Simulate the scheduler ticking until the job stops asking to be re-woken.
  await coop._drive('conversation-import'); // 1: hasMore
  await coop._drive('conversation-import'); // 2: hasMore
  await coop._drive('conversation-import'); // 3: done
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(wakes, ['conversation-import', 'conversation-import'], 're-woke only while hasMore');
});
