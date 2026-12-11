'use strict';

// Migration coverage for the additive
// `conversation_source_debt.quarantined` column (mirroring the conversation_reindex_debt
// quarantine pattern). Proves: (1) the column is added additively with existing rows
// defaulting to 0 (non-destructive -- no data loss, no behavior change for untouched rows), and
// (2) listConversationSourceDebt's selection query excludes quarantined=1 rows.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const sourceRegistry = require('../lib/conversation-source-registry');

function tempDb(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  const dbPath = path.join(dir, 'task-manager.db');
  dbModule.initDb(dbPath);
  return { dir, dbPath, db: dbModule.getDb() };
}

function closeAndRemove(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort in tests */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

test('conversation_source_debt.quarantined is added additively; existing rows default to 0', () => {
  const { dir, db } = tempDb('ctm-quarantine-migration-');
  try {
    // ensureConversationKernelTables (which owns the _addColumn call) is idempotent and safe to
    // call again even though initDb already ran the full migration chain -- this simulates an
    // upgrade from a pre-quarantine schema onto a live db handle without a destructive rebuild.
    sourceRegistry.ensureConversationKernelTables(db);
    const columns = db.prepare('PRAGMA table_info(conversation_source_debt)').all();
    const quarantinedCol = columns.find((c) => c.name === 'quarantined');
    assert.ok(quarantinedCol, 'quarantined column exists');
    assert.equal(quarantinedCol.notnull, 1, 'NOT NULL');
    assert.equal(String(quarantinedCol.dflt_value), '0', 'DEFAULT 0');

    db.prepare(`
      INSERT INTO conversation_sources (source_id, provider, adapter_kind, canonical_session_id, state)
      VALUES ('claude:pre-existing-row', 'claude', 'compound-log', 'pre-existing-row', 'active')
    `).run();
    sourceRegistry.markConversationSourceDebt(db, 'claude:pre-existing-row', {
      memberId: 'pre-existing-row.jsonl', reason: 'source-observed', priority: 5,
    });
    const row = db.prepare('SELECT quarantined FROM conversation_source_debt WHERE source_id=?')
      .get('claude:pre-existing-row');
    assert.equal(row.quarantined, 0, 'a freshly-inserted (pre-quarantine-shaped) debt row defaults to not-quarantined');
  } finally {
    closeAndRemove(dir);
  }
});

test('listConversationSourceDebt excludes quarantined=1 rows; quarantineConversationSourceDebt is additive (row is kept, not deleted)', () => {
  const { dir, db } = tempDb('ctm-quarantine-selection-');
  try {
    db.prepare(`
      INSERT INTO conversation_sources (source_id, provider, adapter_kind, canonical_session_id, state)
      VALUES ('claude:normal-row', 'claude', 'compound-log', 'normal-row', 'active'),
             ('memda:quarantined-row', 'memda', 'structured-projection', 'quarantined-row', 'active')
    `).run();
    sourceRegistry.markConversationSourceDebt(db, 'claude:normal-row', {
      memberId: 'normal-row.jsonl', reason: 'source-observed', priority: 5,
    });
    sourceRegistry.markConversationSourceDebt(db, 'memda:quarantined-row', {
      memberId: 'ctm-jsonl', reason: 'upgrade-memda-checkpoint', priority: 7,
    });

    const before = sourceRegistry.listConversationSourceDebt(db, { limit: 50 });
    assert.ok(before.some((r) => r.sourceId === 'claude:normal-row'));
    assert.ok(before.some((r) => r.sourceId === 'memda:quarantined-row'));

    const changed = sourceRegistry.quarantineConversationSourceDebt(db, 'memda:quarantined-row', 'checkpoint-unrecoverable');
    assert.equal(changed, 1, 'exactly one row updated');

    const after = sourceRegistry.listConversationSourceDebt(db, { limit: 50 });
    assert.ok(after.some((r) => r.sourceId === 'claude:normal-row'), 'the untouched row is still selectable');
    assert.ok(!after.some((r) => r.sourceId === 'memda:quarantined-row'), 'the quarantined row is excluded from selection');

    // Additive, non-destructive: the row itself still exists (for operator visibility/diagnostics)
    // -- quarantine flags it, it does not delete it the way clearConversationSourceDebt does.
    const rawRow = db.prepare('SELECT quarantined, last_error FROM conversation_source_debt WHERE source_id=?')
      .get('memda:quarantined-row');
    assert.ok(rawRow, 'quarantined row is kept, not deleted');
    assert.equal(rawRow.quarantined, 1);
    assert.equal(rawRow.last_error, 'checkpoint-unrecoverable');
  } finally {
    closeAndRemove(dir);
  }
});
