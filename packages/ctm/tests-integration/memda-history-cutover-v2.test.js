'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  acquireMemdaHistoryMigrationLease,
  activateMemdaHistoryImportGeneration,
  beginMemdaHistoryImportGeneration,
  ensureMemdaHistoryCutoverV2,
  getMemdaHistoryCutoverV2,
  summarizeMemdaHistoryCutoverV2,
  stageMemdaHistoryImportBatch,
  verifyMemdaHistoryImportGeneration,
} = require('../lib/memda-history-cutover-v2');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
  readConversationItemsV2,
} = require('../lib/conversation-store-v2');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-cutover-v2-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  return {
    db,
    dbPath,
    close() {
      if (db.open) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function durable(overrides = {}) {
  const item = {
    stableKey: 'memda:prompt:1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    kind: 'user_prompt',
    text: 'Inspect the durable history.',
    provider: 'memda',
    model: null,
    createdAtMs: 1_000,
    positionKey: '0001',
    ...overrides,
  };
  // Admission pairs provenance with kind: 'human' on a prompt, empty on
  // every assistant kind. An override that changes the kind gets the matching
  // provenance unless the caller states one.
  if (!Object.hasOwn(overrides, 'provenance')) {
    item.provenance = item.kind === 'user_prompt' ? 'human' : '';
  }
  return item;
}

test('an activated actual source restamp changes its fingerprint and preserves lifetime and generation', t => {
  const f = fixture();
  t.after(() => f.close());
  const filePath = path.join(path.dirname(f.dbPath), 'history-restamp.jsonl');
  fs.writeFileSync(filePath, JSON.stringify({ role: 'user', content: 'Fixture source text.' }) + '\n');
  const size = fs.statSync(filePath).size;
  const base = { sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'restamp-owner',
    sourceFingerprint: 'before-restamp', sourceSize: size, parserVersion: 2 };
  acquireMemdaHistoryMigrationLease(f.db, { ...base, nowMs: 1000, ttlMs: 10000 });
  const begun = beginMemdaHistoryImportGeneration(f.db, { ...base, sourcePath: filePath, nowMs: 1001 });
  const owned = { ...base, importGeneration: begun.importGeneration };
  stageMemdaHistoryImportBatch(f.db, { ...owned, items: [durable()], byteOffset: size, nowMs: 1002 });
  verifyMemdaHistoryImportGeneration(f.db, { ...owned, nowMs: 1003 });
  assert.equal(activateMemdaHistoryImportGeneration(f.db, { ...owned, nowMs: 1004 }).state, 'active');
  const generation = () => f.db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get(base.sessionId);
  const before = generation();
  assert.match(before.history_lifetime_id, /^[0-9a-f]{32}$/);
  const contentBefore = readConversationItemsV2(f.db, { sessionId: base.sessionId });
  const { restampMemdaHistorySourceSync } = require('../lib/memda-history-restamp');
  assert.deepEqual(restampMemdaHistorySourceSync(f.db, filePath), { sessions: 1, cursors: 1, generations: 1 });
  const { fingerprintMemdaHistorySourceV2Sync } = require('../lib/memda-history-source-fingerprint');
  const observed = fingerprintMemdaHistorySourceV2Sync(filePath);
  assert.notEqual(observed.fingerprint, before.source_fingerprint);
  assert.equal(generation().source_fingerprint, observed.fingerprint);
  assert.equal(generation().generation, before.generation);
  assert.equal(generation().history_lifetime_id, before.history_lifetime_id);
  assert.equal(getMemdaHistoryCutoverV2(f.db, base.sessionId).verifiedSourceFingerprint, observed.fingerprint);
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: base.sessionId }), contentBefore);
});

test('cutover schema is strict, payload-minimized, and idempotent on second boot', (t) => {
  const f = fixture();
  t.after(() => f.close());

  ensureMemdaHistoryCutoverV2(f.db);
  ensureMemdaHistoryCutoverV2(f.db);

  const tables = new Set(f.db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'",
  ).all().map((row) => row.name));
  assert.equal(tables.has('conversation_session_cutover_v2'), true);
  assert.equal(tables.has('conversation_import_stage_v2'), true);

  const stageColumns = f.db.prepare(
    'PRAGMA table_info(conversation_import_stage_v2)',
  ).all().map((row) => row.name);
  assert.deepEqual(stageColumns, [
    'session_id', 'import_generation', 'stable_key', 'turn_id', 'kind', 'text',
    'content_hash', 'provenance', 'provider', 'model', 'source_event_digest',
    'provider_message_digest', 'created_at_ms', 'position_key',
  ]);
  assert.equal(stageColumns.some((name) => /payload|meta|tool|reasoning/i.test(name)), false);

  assert.throws(() => f.db.prepare(`
    INSERT INTO conversation_session_cutover_v2
      (session_id,source_id,state,updated_at_ms)
    VALUES ('s','memda:s','unknown',1)
  `).run(), /CHECK constraint/i);
});

test('status summary exposes bounded per-state progress without session identities or source paths', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);

  f.db.prepare(`INSERT INTO conversation_session_cutover_v2(
    session_id,source_id,state,import_source_size,import_byte_offset,verified_visible_count,
    attempt_count,next_retry_at_ms,last_error_code,updated_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    'private-session', 'memda:/private/secret.jsonl', 'migrating', 100, 40, 0,
    2, 1_234, 'source_changed', 1_000,
  );
  f.db.prepare(`INSERT INTO conversation_session_cutover_v2(
    session_id,source_id,state,import_source_size,import_byte_offset,verified_visible_count,
    attempt_count,next_retry_at_ms,last_error_code,updated_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    'active-session', 'memda:/private/active.jsonl', 'active', 200, 200, 9,
    1, 0, '', 2_000,
  );

  const summary = summarizeMemdaHistoryCutoverV2(f.db);
  assert.deepEqual(summary, {
    totalSessions: 2,
    states: { legacy: 0, migrating: 1, verifying: 0, active: 1, failed: 0 },
    sourceBytes: 300,
    importedBytes: 240,
    verifiedVisibleItems: 9,
    attempts: 3,
    retryableSessions: 1,
    errorCodes: { source_changed: 1 },
  });
  assert.doesNotMatch(JSON.stringify(summary), /private-session|active-session|secret\.jsonl|active\.jsonl/);
});

test('one durable generation stages, verifies, and activates atomically', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);

  const lease = acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1',
    sourceId: 'memda:session-1',
    owner: 'worker-a',
    nowMs: 1_000,
    ttlMs: 10_000,
  });
  assert.equal(lease.leaseOwner, 'worker-a');
  assert.throws(() => acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1',
    sourceId: 'memda:session-1',
    owner: 'worker-b',
    nowMs: 1_001,
    ttlMs: 10_000,
  }), /migration lease/i);

  const started = beginMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1',
    sourceId: 'memda:session-1',
    sourceFingerprint: 'source-v1',
    sourceSize: 71_393_634,
    parserVersion: 10,
    checkpoint: { version: 1, consumedBytes: 0 },
    owner: 'worker-a',
    nowMs: 1_100,
  });
  assert.equal(started.importGeneration, 1);

  const staged = stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1',
    importGeneration: 1,
    items: [
      durable(),
      durable({
        stableKey: 'memda:answer:1',
        turnId: 'turn-1',
        kind: 'assistant_final',
        text: 'The history is durable.',
        createdAtMs: 2_000,
        positionKey: '0002',
      }),
    ],
    byteOffset: 2_097_152,
    sourceSize: 71_393_634,
    sourceFingerprint: 'source-v1',
    parserVersion: 10,
    checkpoint: { version: 1, consumedBytes: 2_097_152 },
    owner: 'worker-a',
    nowMs: 1_200,
  });
  assert.equal(staged.importByteOffset, 2_097_152);
  assert.equal(staged.importSourceSize, 71_393_634);

  stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1',
    importGeneration: 1,
    items: [],
    byteOffset: 71_393_634,
    sourceSize: 71_393_634,
    sourceFingerprint: 'source-v1',
    parserVersion: 10,
    checkpoint: { version: 1, consumedBytes: 71_393_634 },
    owner: 'worker-a',
    nowMs: 1_250,
  });

  const verified = verifyMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1',
    importGeneration: 1,
    sourceFingerprint: 'source-v1',
    sourceSize: 71_393_634,
    parserVersion: 10,
    owner: 'worker-a',
    nowMs: 1_300,
  });
  assert.equal(verified.visibleCount, 2);
  assert.match(verified.visibleDigest, /^[a-f0-9]{64}$/);

  const activated = activateMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1',
    importGeneration: 1,
    sourceFingerprint: 'source-v1',
    sourceSize: 71_393_634,
    parserVersion: 10,
    owner: 'worker-a',
    nowMs: 1_400,
  });
  assert.equal(activated.state, 'active');
  assert.equal(activated.verifiedVisibleCount, 2);
  assert.equal(readConversationItemsV2(f.db, { sessionId: 'session-1' }).length, 2);
  assert.equal(f.db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_import_stage_v2 WHERE session_id=?',
  ).get('session-1').n, 0);
  assert.deepEqual(f.db.prepare(`
    SELECT byte_offset,source_size,parser_version
      FROM conversation_ingest_cursor_v2 WHERE source_id=?
  `).get('memda:session-1'), {
    byte_offset: 71_393_634,
    source_size: 71_393_634,
    parser_version: 10,
  });

  const row = getMemdaHistoryCutoverV2(f.db, 'session-1');
  assert.equal(row.state, 'active');
  assert.equal(row.leaseOwner, '');
  assert.equal(row.verifiedSourceSize, 71_393_634);
});

test('staged incremental removals delete only the exact prior parser projection', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);
  acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'worker-a',
    nowMs: 1_000, ttlMs: 10_000,
  });
  beginMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', sourceFingerprint: 'source-v1',
    sourceSize: 200, parserVersion: 10, checkpoint: { consumedBytes: 0 },
    owner: 'worker-a', nowMs: 1_100,
  });
  stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1', importGeneration: 1,
    items: [durable({
      stableKey: 'provisional-final', kind: 'assistant_final',
      text: 'The answer is streaming.', positionKey: '0001',
    })],
    removals: [],
    byteOffset: 100, sourceSize: 200, sourceFingerprint: 'source-v1', parserVersion: 10,
    checkpoint: { consumedBytes: 100 }, owner: 'worker-a', nowMs: 1_200,
  });
  stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1', importGeneration: 1,
    items: [durable({
      stableKey: 'canonical-final', kind: 'assistant_final',
      text: 'The answer is streaming. It is now complete.', positionKey: '0002',
    })],
    removals: [{ sessionId: 'session-1', stableKey: 'provisional-final' }],
    byteOffset: 200, sourceSize: 200, sourceFingerprint: 'source-v1', parserVersion: 10,
    checkpoint: { consumedBytes: 200 }, owner: 'worker-a', nowMs: 1_300,
  });

  assert.deepEqual(f.db.prepare(`SELECT stable_key FROM conversation_import_stage_v2
      WHERE session_id=? AND import_generation=? ORDER BY position_key`).all('session-1', 1), [
    { stable_key: 'canonical-final' },
  ]);
});

test('staging a removal whose key is re-added in the same batch is a re-placement (add wins)', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);
  acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'worker-a',
    nowMs: 1_000, ttlMs: 10_000,
  });
  beginMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', sourceFingerprint: 'source-v1',
    sourceSize: 200, parserVersion: 10, checkpoint: { consumedBytes: 0 },
    owner: 'worker-a', nowMs: 1_100,
  });
  const base = {
    sessionId: 'session-1', importGeneration: 1, sourceSize: 200,
    sourceFingerprint: 'source-v1', parserVersion: 10, owner: 'worker-a',
  };
  stageMemdaHistoryImportBatch(f.db, {
    ...base,
    items: [durable({ stableKey: 'k', kind: 'assistant_final', text: 'Same text.', positionKey: '0001' })],
    removals: [], byteOffset: 100, checkpoint: { consumedBytes: 100 }, nowMs: 1_200,
  });
  const staged = stageMemdaHistoryImportBatch(f.db, {
    ...base,
    items: [durable({ stableKey: 'k', kind: 'assistant_final', text: 'Same text.', positionKey: '0002' })],
    removals: [{ sessionId: 'session-1', stableKey: 'k' }],
    byteOffset: 200, checkpoint: { consumedBytes: 200 }, nowMs: 1_300,
  });
  assert.equal(staged.replacedRemovals, 1);
  assert.deepEqual(f.db.prepare(`SELECT stable_key,position_key FROM conversation_import_stage_v2
      WHERE session_id=? AND import_generation=?`).all('session-1', 1), [
    { stable_key: 'k', position_key: '0002' },
  ]);
});

test('activation ceiling fails closed and preserves the prior readable view', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);
  commitConversationBatchV2(f.db, {
    items: [durable({ stableKey: 'prior', text: 'Prior readable history.' })],
    cursor: {
      sourceId: 'prior-source', provider: 'memda', sourceFingerprint: 'prior',
      byteOffset: 1, sourceSize: 1, parserVersion: 9,
    },
    nowMs: 900,
  });
  acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'worker-a',
    nowMs: 1_000, ttlMs: 10_000,
  });
  beginMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, checkpoint: { consumedBytes: 0 },
    owner: 'worker-a', nowMs: 1_100,
  });
  stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1', importGeneration: 1,
    items: [durable(), durable({
      stableKey: 'answer', kind: 'assistant_final', text: 'New answer.', positionKey: '0002',
    })],
    byteOffset: 100, sourceSize: 100, sourceFingerprint: 'v1', parserVersion: 10,
    checkpoint: { consumedBytes: 100 }, owner: 'worker-a', nowMs: 1_200,
  });
  verifyMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_300,
  });

  assert.throws(() => activateMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_400,
    maxActivationItems: 1,
  }), (error) => error.code === 'activation_set_too_large');
  assert.equal(getMemdaHistoryCutoverV2(f.db, 'session-1').state, 'verifying');
  assert.deepEqual(
    readConversationItemsV2(f.db, { sessionId: 'session-1' }).map((item) => item.text),
    ['Prior readable history.'],
  );
});

test('activation rejects a staged store that diverges after verification', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);
  acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'worker-a',
    nowMs: 1_000, ttlMs: 10_000,
  });
  beginMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, checkpoint: { consumedBytes: 0 },
    owner: 'worker-a', nowMs: 1_100,
  });
  stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1', importGeneration: 1, items: [durable()],
    byteOffset: 100, sourceSize: 100, sourceFingerprint: 'v1', parserVersion: 10,
    checkpoint: { consumedBytes: 100 }, owner: 'worker-a', nowMs: 1_200,
  });
  verifyMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_300,
  });
  f.db.prepare(`UPDATE conversation_import_stage_v2
    SET position_key='tampered' WHERE session_id='session-1'`).run();

  assert.throws(() => activateMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_400,
  }), (error) => error.code === 'activation_proof_conflict');
  assert.equal(getMemdaHistoryCutoverV2(f.db, 'session-1').state, 'verifying');
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' }), []);
});

test('a failing structured companion rolls back the staged safe-text checkpoint', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);
  f.db.exec('CREATE TABLE companion_probe(value TEXT NOT NULL)');
  acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'worker-a',
    nowMs: 1_000, ttlMs: 10_000,
  });
  beginMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, checkpoint: { consumedBytes: 0 },
    owner: 'worker-a', nowMs: 1_100,
  });

  assert.throws(() => stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1', importGeneration: 1, items: [durable()],
    byteOffset: 100, sourceSize: 100, sourceFingerprint: 'v1', parserVersion: 10,
    checkpoint: { consumedBytes: 100 }, owner: 'worker-a', nowMs: 1_200,
    commitCompanion() {
      f.db.prepare('INSERT INTO companion_probe(value) VALUES (?)').run('structured');
      throw new Error('structured projection failed');
    },
  }), /structured projection failed/);

  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM companion_probe').get().n, 0);
  assert.equal(f.db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_import_stage_v2 WHERE session_id=?',
  ).get('session-1').n, 0);
  assert.equal(getMemdaHistoryCutoverV2(f.db, 'session-1').importByteOffset, 0);
});

test('a failing structured companion rolls back safe-text activation', (t) => {
  const f = fixture();
  t.after(() => f.close());
  ensureMemdaHistoryCutoverV2(f.db);
  f.db.exec('CREATE TABLE companion_probe(value TEXT NOT NULL)');
  acquireMemdaHistoryMigrationLease(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'worker-a',
    nowMs: 1_000, ttlMs: 10_000,
  });
  beginMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', sourceId: 'memda:session-1', sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, checkpoint: { consumedBytes: 0 },
    owner: 'worker-a', nowMs: 1_100,
  });
  stageMemdaHistoryImportBatch(f.db, {
    sessionId: 'session-1', importGeneration: 1, items: [durable()],
    byteOffset: 100, sourceSize: 100, sourceFingerprint: 'v1', parserVersion: 10,
    checkpoint: { consumedBytes: 100 }, owner: 'worker-a', nowMs: 1_200,
  });
  verifyMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_300,
  });

  assert.throws(() => activateMemdaHistoryImportGeneration(f.db, {
    sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
    sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_400,
    commitCompanion() {
      f.db.prepare('INSERT INTO companion_probe(value) VALUES (?)').run('structured');
      throw new Error('structured activation failed');
    },
  }), /structured activation failed/);

  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM companion_probe').get().n, 0);
  assert.equal(getMemdaHistoryCutoverV2(f.db, 'session-1').state, 'verifying');
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' }), []);
});

test('activation crash checkpoints leave prior authority or a complete active generation', (t) => {
  const checkpoints = [
    'preflight',
    'canonical_reconcile',
    'cursor_write',
    'cutover_write',
    'stage_cleanup',
  ];
  for (const checkpoint of checkpoints) {
    const f = fixture();
    try {
      ensureMemdaHistoryCutoverV2(f.db);
      acquireMemdaHistoryMigrationLease(f.db, {
        sessionId: 'session-1', sourceId: 'memda:session-1', owner: 'worker-a',
        nowMs: 1_000, ttlMs: 10_000,
      });
      beginMemdaHistoryImportGeneration(f.db, {
        sessionId: 'session-1', sourceId: 'memda:session-1', sourceFingerprint: 'v1',
        sourceSize: 100, parserVersion: 10, checkpoint: { consumedBytes: 0 },
        owner: 'worker-a', nowMs: 1_100,
      });
      stageMemdaHistoryImportBatch(f.db, {
        sessionId: 'session-1', importGeneration: 1, items: [durable()],
        byteOffset: 100, sourceSize: 100, sourceFingerprint: 'v1', parserVersion: 10,
        checkpoint: { consumedBytes: 100 }, owner: 'worker-a', nowMs: 1_200,
      });
      verifyMemdaHistoryImportGeneration(f.db, {
        sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
        sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_300,
      });
      assert.throws(() => activateMemdaHistoryImportGeneration(f.db, {
        sessionId: 'session-1', importGeneration: 1, sourceFingerprint: 'v1',
        sourceSize: 100, parserVersion: 10, owner: 'worker-a', nowMs: 1_400,
        crashCheckpoint(name) {
          if (name === checkpoint) throw new Error(`crash:${checkpoint}`);
        },
      }), new RegExp(`crash:${checkpoint}`));

      f.db.close();
      f.db = new Database(f.dbPath);
      f.db.pragma('foreign_keys = ON');
      const cutover = getMemdaHistoryCutoverV2(f.db, 'session-1');
      const visible = readConversationItemsV2(f.db, { sessionId: 'session-1' });
      assert.equal(cutover.state === 'active' ? visible.length === 1 : visible.length === 0, true, checkpoint);
      if (cutover.state === 'active') {
        assert.equal(f.db.prepare(
          'SELECT COUNT(*) AS n FROM conversation_import_stage_v2 WHERE session_id=?',
        ).get('session-1').n, 0, checkpoint);
      }
    } finally {
      f.close();
    }
  }
});
