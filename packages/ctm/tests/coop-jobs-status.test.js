'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createCoopScheduler } = require('../lib/db-owner-cooperative-scheduler');

test('statusReport shape feeds the endpoint payload', async () => {
  const sched = { register() { return this; }, wake() {} };
  const coop = createCoopScheduler({ scheduler: sched, now: () => 0, log: { error() {} } });
  coop.register({ name: 'conversation-import', intervalMs: 1000, step: async () => ({ hasMore: false }) });
  await coop._drive('conversation-import');
  const jobs = coop.statusReport();
  assert.strictEqual(jobs.length, 1);
  assert.strictEqual(jobs[0].name, 'conversation-import');
  assert.strictEqual(jobs[0].steps, 1);
  assert.strictEqual(typeof jobs[0].quarantined, 'boolean');
});
