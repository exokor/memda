'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const registry = require('../lib/conversation-source-registry');
const { readConversationImportDiagnostics } = require('../lib/conversation-import-diagnostics');

function sourceDb(provider = 'claude') {
  const db = new Database(':memory:');
  registry.ensureConversationKernelTables(db);
  db.prepare(`INSERT INTO conversation_sources
    (source_id, provider, adapter_kind, canonical_session_id, logical_session_key, lineage_group)
    VALUES (?, ?, 'compound-log', 'session-1', 'logical-1', 'lineage-1')`).run(`${provider}:source-1`, provider);
  return { db, sourceId: `${provider}:source-1` };
}

test('schema ensure automatically normalizes legacy free-form debt reasons', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE conversation_source_debt (
        source_id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT 'source-observed',
        priority INTEGER NOT NULL DEFAULT 5,
        observed_hwm TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,
        not_before_ms INTEGER NOT NULL DEFAULT 0,
        first_observed_at_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO conversation_source_debt (source_id, reason)
      VALUES ('claude:legacy-source', 'watcher:file:changed:because:legacy');
    `);

    registry.ensureConversationKernelTables(db);

    assert.equal(
      db.prepare('SELECT reason FROM conversation_source_debt WHERE source_id=?')
        .pluck().get('claude:legacy-source'),
      'registry-debt',
    );
    db.prepare(`INSERT INTO conversation_sources
      (source_id, provider, adapter_kind, canonical_session_id, logical_session_key, lineage_group)
      VALUES ('claude:legacy-source', 'claude', 'compound-log', 'session-1', 'logical-1', 'lineage-1')`).run();
    assert.equal(
      registry.markConversationSourceDebt(db, 'claude:legacy-source', { reason: 'source-observed' }).reason,
      'source-observed',
    );
  } finally {
    db.close();
  }
});

test('debt reasons are closed enum tokens capped at 64 characters', () => {
  const { db, sourceId } = sourceDb();
  try {
    assert.throws(
      () => registry.markConversationSourceDebt(db, sourceId, { reason: 'registry-debt:registry-debt' }),
      /invalid conversation debt reason/,
    );
    const row = registry.markConversationSourceDebt(db, sourceId, { reason: 'registry-debt' });
    assert.equal(row.reason, 'registry-debt');
    assert.ok(row.reason.length <= 64);
    for (let cycle = 0; cycle < 50; cycle += 1) {
      const repeated = registry.markConversationSourceDebt(db, sourceId, {
        reason: 'registry-debt', nowMs: 2_000 + cycle,
      });
      assert.equal(repeated.reason, 'registry-debt');
      assert.ok(repeated.reason.length <= 64);
    }
  } finally {
    db.close();
  }
});

test('re-marking failing debt preserves error evidence and never shortens backoff', () => {
  const { db, sourceId } = sourceDb();
  try {
    registry.markConversationSourceDebt(db, sourceId, { reason: 'source-observed', nowMs: 1_000 });
    registry.failConversationSourceDebt(db, sourceId, new Error('parse failed'), { nowMs: 2_000, delayMs: 20_000 });
    registry.markConversationSourceDebt(db, sourceId, {
      reason: 'jsonl-file-change', nowMs: 3_000, notBeforeMs: 4_000,
    });
    const row = db.prepare('SELECT * FROM conversation_source_debt WHERE source_id=?').get(sourceId);
    assert.equal(row.last_error, 'parse failed');
    assert.equal(row.not_before_ms, 22_000);
    assert.equal(row.attempts, 1);
  } finally {
    db.close();
  }
});

test('every provider quarantines at the attempt ceiling and redrive resets it', () => {
  for (const provider of ['claude', 'codex', 'memda', 'opencode']) {
    const { db, sourceId } = sourceDb(provider);
    try {
      registry.markConversationSourceDebt(db, sourceId, { reason: 'pipeline-error', nowMs: 1_000 });
      for (let attempt = 0; attempt < registry.DEBT_ATTEMPT_CEILING; attempt += 1) {
        registry.failConversationSourceDebt(db, sourceId, new Error(`failure ${attempt}`), {
          nowMs: 2_000 + attempt, delayMs: 1_000,
        });
      }
      let row = db.prepare('SELECT * FROM conversation_source_debt WHERE source_id=?').get(sourceId);
      assert.equal(row.quarantined, 1, provider);
      assert.equal(row.attempts, registry.DEBT_ATTEMPT_CEILING, provider);
      assert.equal(registry.redriveConversationSourceDebt(db, sourceId), 1);
      row = db.prepare('SELECT * FROM conversation_source_debt WHERE source_id=?').get(sourceId);
      assert.equal(row.quarantined, 0);
      assert.equal(row.attempts, 0);
    } finally {
      db.close();
    }
  }
});

test('permanent missing-file faults quarantine immediately', () => {
  const { db, sourceId } = sourceDb('claude');
  try {
    registry.markConversationSourceDebt(db, sourceId, { reason: 'pipeline-error', nowMs: 1_000 });
    const error = Object.assign(new Error('transcript disappeared'), { code: 'ENOENT' });
    registry.failConversationSourceDebt(db, sourceId, error, { nowMs: 2_000 });
    const row = db.prepare('SELECT * FROM conversation_source_debt WHERE source_id=?').get(sourceId);
    assert.equal(row.quarantined, 1);
    assert.match(row.last_error, /missing-file/);
  } finally {
    db.close();
  }
});

test('backlog census includes future-deferred rows and lag bytes', () => {
  const { db, sourceId } = sourceDb('codex');
  try {
    registry.upsertConversationSourceMember(db, sourceId, {
      memberId: 'rollout.jsonl', locator: '/tmp/rollout.jsonl', observedSize: 10_000, byteCursor: 2_000,
    });
    registry.markConversationSourceDebt(db, sourceId, {
      memberId: 'rollout.jsonl', reason: 'deferred-large-cold-backlog',
      nowMs: 1_000, notBeforeMs: 100_000,
    });
    assert.deepEqual(registry.getConversationSourceDebtBacklog(db), {
      count: 1,
      oldestFirstObservedMs: 1_000,
      lagBytes: 8_000,
    });
  } finally {
    db.close();
  }
});

test('cold diagnostics attribute debt through the canonical provider source id', () => {
  const { db, sourceId } = sourceDb('codex');
  try {
    db.exec(`CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT, ctm_session_id TEXT, provider TEXT,
      offset INTEGER, size INTEGER, status TEXT, last_error TEXT, updated_at TEXT
    )`);
    db.prepare(`INSERT INTO transcript_files VALUES
      ('/tmp/source-1.jsonl', 'source-1', 'session-1', 'codex', 10, 20, 'pending', '', 'now')`).run();
    registry.markConversationSourceDebt(db, sourceId, { reason: 'pipeline-error', nowMs: 1_000 });

    const source = readConversationImportDiagnostics(db).sources[0];
    assert.equal(source.sourceId, sourceId);
    assert.equal(source.importDebt.rule, 'pipeline-error');
  } finally {
    db.close();
  }
});
