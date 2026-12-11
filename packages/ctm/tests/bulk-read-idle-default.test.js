'use strict';

// The bulk-read child idles out after 10 minutes by
// default (each refork is a fork of the whole server), while an explicit idleMs still wins.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBulkReadServiceClient } = require('../lib/bulk-read-service-client');

let savedIdle;
test.before(() => { savedIdle = process.env.CTM_BULK_IDLE_MS; delete process.env.CTM_BULK_IDLE_MS; });
test.after(() => { if (savedIdle === undefined) delete process.env.CTM_BULK_IDLE_MS; else process.env.CTM_BULK_IDLE_MS = savedIdle; });

test('bulk-read idle exit defaults to 600 000 ms', () => {
  const client = createBulkReadServiceClient({});
  assert.equal(client.idleMs, 600_000);
});

test('an explicit idleMs still overrides the default', () => {
  const client = createBulkReadServiceClient({ idleMs: 100 });
  assert.equal(client.idleMs, 100);
});
