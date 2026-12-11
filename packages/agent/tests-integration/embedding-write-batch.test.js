'use strict';

// storeEmbeddingsBatch — writes every item's
// embedding_map upsert + vec-table insert inside ONE db.transaction instead of one
// transaction per vector.
//
// NOTE: MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM must be set before `require('../brain')` —
// brain.js checks CTM_PROCESS_ROLE at module-load time (packages/shared/sqlite-owner-guard), so
// this one assignment has to happen before the require() below runs, not inside before().
// This matches the existing convention across the embeddings/brain test suite (e.g.
// tests/embeddings.test.js, tests/embeddings-telemetry.test.js).
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain');
const embeddings = require('../embeddings');

const MODEL = 'voyage-3-lite';
const DIMS = 512; // voyage-3-lite dimensions (embeddings.js EMBEDDING_MODELS)

function makeVector(seedIndex) {
  const v = new Array(DIMS).fill(0);
  v[seedIndex % DIMS] = 1.0;
  return v;
}

describe('embeddings.storeEmbeddingsBatch', () => {
  let tmpDir;
  let savedFlag;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-embed-batch-test-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', 'TestOwner');

    savedFlag = process.env.MEMDA_EMBEDDING_WRITE_BATCH;
    process.env.MEMDA_EMBEDDING_MODEL = MODEL;
    embeddings._resetForTesting();
    embeddings.ensureVecLoaded();
    embeddings.createEmbeddingTables();
  });

  after(() => {
    if (savedFlag === undefined) delete process.env.MEMDA_EMBEDDING_WRITE_BATCH;
    else process.env.MEMDA_EMBEDDING_WRITE_BATCH = savedFlag;
    delete process.env.MEMDA_EMBEDDING_MODEL;
    embeddings._resetForTesting();
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    delete process.env.MEMDA_EMBEDDING_WRITE_BATCH; // default-on for each test unless overridden
  });

  function insertMemories(n, label) {
    const ids = [];
    for (let i = 0; i < n; i++) {
      const mem = brain.insertMemory({
        source: 'test', memory_type: 'observation',
        content: `${label} memory #${i}`,
        timestamp: '2026-07-18T10:00:00Z',
      });
      ids.push(mem.id ?? mem.lastInsertRowid ?? mem);
    }
    return ids;
  }

  // Counts actual TOP-LEVEL transactions (BEGIN..COMMIT), not db.transaction()
  // factory calls — storeEmbeddingsBatch legitimately calls db.transaction()
  // twice (once for the per-item upsert, once for the outer batch wrapper), but
  // better-sqlite3 only opens a real BEGIN for the outermost one; nested
  // invocations (db.inTransaction already true) become SAVEPOINT/RELEASE
  // instead. Checking db.inTransaction right before each wrapped-function call
  // distinguishes "opened a new top-level transaction" from "nested savepoint".
  function spyOnTopLevelTransactions() {
    const db = brain.getDb();
    const originalTransaction = db.transaction.bind(db);
    let topLevelCount = 0;
    db.transaction = (fn) => {
      const wrapped = originalTransaction(fn);
      return function (...args) {
        if (!db.inTransaction) topLevelCount++;
        return wrapped.apply(this, args);
      };
    };
    return {
      count: () => topLevelCount,
      restore: () => { db.transaction = originalTransaction; },
    };
  }

  it('writes a batch of K embeddings in ONE transaction, producing K map rows + K vec rows', async () => {
    const K = 10;
    const ids = insertMemories(K, 'atomic');
    const statsBefore = embeddings.getEmbeddingStats();

    const spy = spyOnTopLevelTransactions();
    const items = ids.map((id, i) => ({ entityId: id, entityType: 'memory', embedding: makeVector(i) }));
    const result = await embeddings.storeEmbeddingsBatch(items);
    const transactionCalls = spy.count();
    spy.restore();

    assert.equal(result.stored, K, 'all K items should be stored');
    assert.equal(result.skipped, 0);
    assert.equal(transactionCalls, 1, 'batch write must open exactly ONE db.transaction, not one per item');

    const statsAfter = embeddings.getEmbeddingStats();
    assert.equal(statsAfter.total, statsBefore.total + K, 'embedding_map should gain exactly K rows');
    for (const id of ids) {
      assert.ok(embeddings.hasEmbedding(id, 'memory'), `expected embedding for ${id}`);
    }
  });

  it('falls back to the per-item storeEmbedding loop (one transaction per item) when the flag is off', async () => {
    process.env.MEMDA_EMBEDDING_WRITE_BATCH = '0';
    const K = 5;
    const ids = insertMemories(K, 'flagoff');

    const spy = spyOnTopLevelTransactions();
    const items = ids.map((id, i) => ({ entityId: id, entityType: 'memory', embedding: makeVector(i + 100) }));
    const result = await embeddings.storeEmbeddingsBatch(items);
    const transactionCalls = spy.count();
    spy.restore();

    assert.equal(result.stored, K);
    assert.equal(transactionCalls, K, 'flag off must preserve today\'s one-transaction-per-item behavior');
    for (const id of ids) {
      assert.ok(embeddings.hasEmbedding(id, 'memory'));
    }
  });

  it('stores byte-identical vectors to the single-item storeEmbedding path (parity)', async () => {
    const [singleId, batchId] = insertMemories(2, 'parity');
    const vec = makeVector(7);

    await embeddings.storeEmbedding(singleId, 'memory', vec);
    await embeddings.storeEmbeddingsBatch([{ entityId: batchId, entityType: 'memory', embedding: vec }]);

    const config = embeddings.getModelConfig();
    const vecTable = `embedding_vec_${config.key}`;
    const db = brain.getDb();

    const singleRowid = db.prepare('SELECT rowid FROM embedding_map WHERE entity_id = ? AND model = ?').get(singleId, config.name).rowid;
    const batchRowid = db.prepare('SELECT rowid FROM embedding_map WHERE entity_id = ? AND model = ?').get(batchId, config.name).rowid;

    const singleBlob = db.prepare(`SELECT embedding FROM "${vecTable}" WHERE rowid = ?`).get(BigInt(singleRowid)).embedding;
    const batchBlob = db.prepare(`SELECT embedding FROM "${vecTable}" WHERE rowid = ?`).get(BigInt(batchRowid)).embedding;

    assert.ok(Buffer.isBuffer(singleBlob) && Buffer.isBuffer(batchBlob), 'vec column should read back as a buffer');
    assert.equal(Buffer.compare(singleBlob, batchBlob), 0, 'batch-stored vector must be byte-identical to the single-item path for the same input');
  });

  it('a mid-batch bad row is skipped (log-and-continue) without losing the good rows', async () => {
    const ids = insertMemories(3, 'badrow');
    const statsBefore = embeddings.getEmbeddingStats();

    const items = [
      { entityId: ids[0], entityType: 'memory', embedding: makeVector(1) },
      // Wrong dimensionality — the vec0 virtual table rejects this at INSERT time.
      { entityId: ids[1], entityType: 'memory', embedding: [0.1, 0.2, 0.3] },
      { entityId: ids[2], entityType: 'memory', embedding: makeVector(2) },
    ];

    const result = await embeddings.storeEmbeddingsBatch(items);

    assert.equal(result.stored, 2, 'the two good rows should still be stored');
    assert.equal(result.skipped, 1, 'the bad row should be counted as skipped');
    assert.ok(embeddings.hasEmbedding(ids[0], 'memory'));
    assert.ok(!embeddings.hasEmbedding(ids[1], 'memory'), 'bad row must not be stored');
    assert.ok(embeddings.hasEmbedding(ids[2], 'memory'));

    const statsAfter = embeddings.getEmbeddingStats();
    assert.equal(statsAfter.total, statsBefore.total + 2, 'only the good rows should land in embedding_map');
  });

  it('throwOnWriteLockBusy aborts and rolls back the WHOLE batch (fail-fast, matching the single-item contract)', async () => {
    const ids = insertMemories(3, 'busy');
    const statsBefore = embeddings.getEmbeddingStats();

    const config = embeddings.getModelConfig();
    const vecTable = `embedding_vec_${config.key}`;
    const db = brain.getDb();
    const originalPrepare = db.prepare.bind(db);
    let insertCalls = 0;
    db.prepare = (sql, ...rest) => {
      const stmt = originalPrepare(sql, ...rest);
      if (typeof sql === 'string' && sql.startsWith(`INSERT INTO "${vecTable}"`)) {
        const originalRun = stmt.run.bind(stmt);
        stmt.run = (...args) => {
          insertCalls++;
          if (insertCalls === 2) {
            throw Object.assign(new Error('simulated busy'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
          }
          return originalRun(...args);
        };
      }
      return stmt;
    };

    let threw = null;
    try {
      await embeddings.storeEmbeddingsBatch([
        { entityId: ids[0], entityType: 'memory', embedding: makeVector(1), options: { throwOnWriteLockBusy: true } },
        { entityId: ids[1], entityType: 'memory', embedding: makeVector(2), options: { throwOnWriteLockBusy: true } },
        { entityId: ids[2], entityType: 'memory', embedding: makeVector(3), options: { throwOnWriteLockBusy: true } },
      ]);
    } catch (err) {
      threw = err;
    } finally {
      db.prepare = originalPrepare;
    }

    assert.ok(threw, 'storeEmbeddingsBatch must rethrow a SQLITE_WRITE_LOCK_BUSY so the caller can retry the whole batch');
    assert.equal(threw.code, 'SQLITE_WRITE_LOCK_BUSY');

    const statsAfter = embeddings.getEmbeddingStats();
    assert.equal(statsAfter.total, statsBefore.total, 'a throwOnWriteLockBusy abort must roll back ALL items in the batch, not just the poisoned one');
    for (const id of ids) {
      assert.ok(!embeddings.hasEmbedding(id, 'memory'), `${id} must not be committed after a rolled-back batch`);
    }
  });
});
