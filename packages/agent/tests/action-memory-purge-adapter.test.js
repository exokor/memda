'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createActionMemoryPurgeAdapter } = require('../conversation/action-memory-purge-adapter');

test('action-memory purge adapter fails closed without its owner', async () => {
  const adapter = createActionMemoryPurgeAdapter({ getClient: () => null });
  assert.deepEqual(await adapter.readiness({ sourceMessageIds: ['source-1'] }), {
    ready: false,
    reason: 'action_memory_owner_unavailable',
    unqualified: 0,
  });
  await assert.rejects(() => adapter.purge({}), (error) => error.code === 'action_memory_owner_unavailable');
});

test('action-memory purge adapter delegates every phase to the owner', async () => {
  const calls = [];
  const owner = {
    promptPurgeReadiness: async (closure) => (calls.push(['readiness', closure]), { ready: true }),
    purgePromptFamily: async (closure) => (calls.push(['purge', closure]), { entries: 1 }),
    verifyPromptFamilyAbsent: async (closure) => (calls.push(['verify', closure]), { absent: true }),
    sanitizePromptPurgeStorage: async () => (calls.push(['sanitize']), { verified: true }),
  };
  const adapter = createActionMemoryPurgeAdapter({ getClient: () => owner });
  const closure = { sourceMessageIds: ['source-1'] };
  await adapter.readiness(closure);
  await adapter.purge(closure);
  await adapter.verify(closure);
  await adapter.sanitize();
  assert.deepEqual(calls.map(([name]) => name), ['readiness', 'purge', 'verify', 'sanitize']);
});
