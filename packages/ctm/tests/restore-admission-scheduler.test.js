'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

test('Tier-B scheduler jobs use restore admission before starting', async () => {
  const { Scheduler } = require('../lib/scheduler');
  const { registerSessionJobs, registerStreamJobs } = require('../lib/session-jobs');
  let admitted = false;
  const s = new Scheduler({ tickMs: 1000 });
  try {
    registerSessionJobs(s, {
      dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
      parseSessionFile: () => ({}),
      getAllSessionFilesAsync: async () => [],
      encodeProjectEntry: (value) => value,
      decodeProjectEntry: (value) => value,
      sessions: new Map(),
      broadcastSessionList: () => {},
      runAutoTitleGeneration: async () => {},
      healStartupTaskSessionIds: async () => {},
      sessionIntegrity: { runIntegrityCheck: () => ({}) },
      getAllSessionFiles: () => [],
      telemetry: { track: () => {} },
      syncCodingSessionModels: () => {},
      runIncrementalConversationImport: async () => ({ imported: 0 }),
      backfillSessionMessages: () => 0,
      backfillSessionMessagesAsync: async () => ({ extracted: 0 }),
      isRestoreInProgress: () => false,
      getServerStartedAt: () => Date.now() - 10 * 60_000,
      getRestoreCompletedAt: () => Date.now() - 10 * 60_000,
      canAdmitTierB: () => admitted,
    });
    registerStreamJobs(s, {
      sessionStream: { cleanStale: () => 0, reconcile: async () => ({ checked: 0 }) },
      isRestoreInProgress: () => false,
      getServerStartedAt: () => Date.now() - 10 * 60_000,
      getRestoreCompletedAt: () => Date.now() - 10 * 60_000,
      canAdmitTierB: () => admitted,
    });

    for (const name of ['conversation-import', 'message-backfill', 'jsonl-reconciliation', 'stream-reconciliation']) {
      assert.equal(s._jobs.get(name)?.descriptor.shouldRun(), false, `${name} must not start before Tier-B admission`);
    }
    admitted = true;
    for (const name of ['conversation-import', 'message-backfill', 'jsonl-reconciliation', 'stream-reconciliation']) {
      assert.equal(s._jobs.get(name)?.descriptor.shouldRun(), true, `${name} should start after Tier-B admission`);
    }
  } finally {
    await s.shutdown();
  }
});
