'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const {
  targetedConversationImportPriority,
  droppedImportRetryPriority,
} = require('../lib/conversation-import-priority');
const {
  ensureConversationKernelTables,
  markConversationSourceDebt,
  listConversationSourceDebt,
} = require('../lib/conversation-source-registry');

test('a live or focused Memda source is promoted out of the low import lane', () => {
  assert.equal(targetedConversationImportPriority('memda-file-change'), 'low');
  assert.equal(targetedConversationImportPriority('memda-file-change', { runningTurn: true }), 'high');
  assert.equal(targetedConversationImportPriority('memda-file-new', { focusedViewer: true }), 'high');
});

test('continuous low-lane refusal ages into a high-priority retry after 60 seconds', () => {
  assert.equal(droppedImportRetryPriority({
    priority: 'low',
    firstRefusedAt: 1_000,
    now: 60_999,
    runningTurn: true,
  }), 'low');
  assert.equal(droppedImportRetryPriority({
    priority: 'low',
    firstRefusedAt: 1_000,
    now: 61_000,
    focusedViewer: true,
  }), 'high');
  assert.equal(droppedImportRetryPriority({
    priority: 'low',
    firstRefusedAt: 1_000,
    now: 121_000,
  }), 'low', 'background-only debt remains low priority');
});

test('source debt distinguishes age, remarks, and actual attempts', () => {
  const db = new Database(':memory:');
  ensureConversationKernelTables(db);
  db.prepare(`INSERT INTO conversation_sources
    (source_id, provider, adapter_kind, canonical_session_id, logical_session_key, lineage_group)
    VALUES ('memda:s1', 'memda', 'structured-projection', 's1', 'memda-s1', 'memda:memda-s1')`).run();

  markConversationSourceDebt(db, 'memda:s1', { reason: 'source-observed', nowMs: 1_000 });
  markConversationSourceDebt(db, 'memda:s1', { reason: 'source-audit-change', nowMs: 5_000 });
  const [debt] = listConversationSourceDebt(db, { nowMs: 10_000 });

  assert.equal(debt.firstObservedAtMs, 1_000);
  assert.equal(debt.updatedAtMs, 5_000);
  assert.equal(debt.remarkCount, 2);
  assert.equal(debt.attempts, 0);
  assert.equal(debt.debtAgeMs, 9_000);
  db.close();
});
