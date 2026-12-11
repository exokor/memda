'use strict';
// The off-thread catalog provider
// reader maps the existing getSessionIdentitiesCompact op's answer to { provider, agentSessionCount }.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionCatalogProviderReader, READ_TIMEOUT_MS } = require('../lib/session-catalog-provider-read');

function readerWith(answer, calls = []) {
  return createSessionCatalogProviderReader({
    runReadPoolOp: async (op, payload, options) => { calls.push({ op, payload, options }); return answer(payload); },
    getDbPath: () => '/tmp/core.db',
  });
}

test('maps a shell row: provider + zero agent sessions, via getSessionIdentitiesCompact with a 1500 ms bound', async () => {
  const calls = [];
  const read = readerWith(() => ({ identities: { s1: { ctmProvider: 'shell', agentSessionIds: [] } } }), calls);
  assert.deepEqual(await read('s1'), { provider: 'shell', agentSessionCount: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'getSessionIdentitiesCompact');
  assert.deepEqual(calls[0].payload, { dbPath: '/tmp/core.db', ids: ['s1'] });
  assert.equal(calls[0].options.timeoutMs, READ_TIMEOUT_MS);
  assert.equal(calls[0].options.requestClass, 'interactive');
});

test('counts linked agent sessions', async () => {
  const read = readerWith(() => ({ identities: { s2: { ctmProvider: 'unknown', agentSessionIds: ['a', 'b'] } } }));
  assert.deepEqual(await read('s2'), { provider: 'unknown', agentSessionCount: 2 });
});

test('a missing identity reads as no provider (never a verdict)', async () => {
  const read = readerWith(() => ({ identities: { s3: null } }));
  assert.deepEqual(await read('s3'), { provider: '', agentSessionCount: 0 });
});

test('an empty id never dials the read pool', async () => {
  const calls = [];
  const read = readerWith(() => ({}), calls);
  assert.deepEqual(await read('  '), { provider: '', agentSessionCount: 0 });
  assert.equal(calls.length, 0);
});

test('a read-pool rejection propagates (the caller reports and falls through)', async () => {
  const read = createSessionCatalogProviderReader({
    runReadPoolOp: async () => { throw new Error('pool_timeout'); },
    getDbPath: () => '/tmp/core.db',
  });
  await assert.rejects(read('s4'), /pool_timeout/);
});
