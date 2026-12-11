'use strict';

/**
 * red-then-green specs for the false done-flag heal:
 *
 * Proves checkIntegrity()'s coverage numerator is memory-scoped (not a
 * bare `count(*) FROM embedding_map WHERE model = ?`, which knowledge/prompt
 * rows can inflate past the 0.8 reset threshold even while memories are
 * mostly unembedded).
 *
 * Proves runOnce()'s done-flag early-exit is a guarded recheck, not
 * an unconditional trust of kv `backfill:done === '1'` —
 * a wrongly-set done flag must self-heal and resume embedding.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain');
const embeddings = require('../embeddings');
const backfill = require('../loops/backfill');
// Open each describe's brain through the sanctioned temp-brain-db seam
// (byte copy of the pre-migrated template) instead of a literal brain.initDb().
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const MODEL = 'test-model';

function createBareEmbeddingMapTable(db) {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS embedding_map (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT,
      UNIQUE(entity_id, model)
    )
  `).run();
}

describe('backfill - checkIntegrity numerator is memory-scoped', () => {
  let tmpDir;
  let originalIsAvailable;
  let originalGetModel;
  let originalGetConfig;
  let memoryIds;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-integrity-g2-'));
    cloneDb(tmpDir, { name: 'test.db' });
    brain.setOwner('name', 'TestOwner');
    createBareEmbeddingMapTable(brain.getDb());

    originalIsAvailable = embeddings.isAvailable;
    originalGetModel = embeddings.getEmbeddingModel;
    originalGetConfig = embeddings.getModelConfig;
    embeddings.isAvailable = () => true;
    embeddings.getEmbeddingModel = () => MODEL;
    embeddings.getModelConfig = () => ({ name: MODEL, provider: 'test', key: 'testcas', dimensions: 3 }); // The v2 resolver reads the config (3-dim fake vectors)

    // 100 embeddable memories (content length > 10).
    memoryIds = [];
    for (let i = 0; i < 100; i++) {
      const id = brain.insertMemory({
        source: 'test',
        memory_type: 'message_received',
        content: `Fixture memory number ${i} with enough content to be embeddable`,
        timestamp: `2026-03-22T10:${String(i % 60).padStart(2, '0')}:00Z`,
      });
      memoryIds.push(typeof id === 'object' ? id.lastInsertRowid : id);
    }
    // listMemories to resolve real ids if insertMemory didn't return one directly.
    if (memoryIds.some((v) => v == null)) {
      const rows = brain.listMemories({ extractionStatus: 'pending' });
      memoryIds = rows.map((r) => r.id);
    }

    const db = brain.getDb();
    const insertMap = db.prepare(
      "INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, ?, ?, datetime('now'))"
    );

    // 60 embedding_map rows for entity_type='memory', matching 60 of the real
    // memory ids — these are the ONLY rows that should count toward coverage.
    for (let i = 0; i < 60; i++) {
      insertMap.run(String(memoryIds[i]), 'memory', MODEL);
    }
    // 50 embedding_map rows for entity_type='knowledge', for OTHER entity ids
    // (never memory ids) — these inflate the OLD bare-count numerator to 110
    // (110/100 = 1.1 => old code sees coverage above 0.8 and skips reset) but
    // must NOT count under the fixed memory-scoped numerator.
    for (let i = 0; i < 50; i++) {
      insertMap.run(`knowledge-${i}`, 'knowledge', MODEL);
    }

    brain.setKv('backfill:done', '1');
    brain.setKv('backfill:classify:cursor', '999');
    brain.setKv('backfill:embed:cursor', '999');
  });

  after(() => {
    embeddings.isAvailable = originalIsAvailable;
    embeddings.getEmbeddingModel = originalGetModel;
    embeddings.getModelConfig = originalGetConfig;
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resets when only 60/100 memories are actually embedded, despite 110 total embedding_map rows', async () => {
    // Base-code behavior: numerator = count(*) FROM embedding_map
    // WHERE model = ? = 60 + 50 = 110, coverage = 110/100 = 1.10 >= 0.8, so
    // checkIntegrity() returns WITHOUT calling reset() — done stays '1' and
    // the cursors stay at '999'. This spec must FAIL against that code.
    await backfill.checkIntegrity();

    // Fixed behavior: numerator is memory-only (via the shared predicate),
    // so coverage = 60/100 = 0.60 < 0.8 => reset() is called.
    assert.equal(brain.getKv('backfill:done'), null, 'reset() should have cleared the done flag');
    assert.equal(brain.getKv('backfill:classify:cursor'), null, 'reset() should have cleared the classify cursor');
    assert.equal(brain.getKv('backfill:embed:cursor'), null, 'reset() should have cleared the embed cursor');
  });
});

describe('backfill - runOnce() heals a false done-flag', () => {
  let tmpDir;
  let originalIsAvailable;
  let originalGetModel;
  let originalGetConfig;
  let originalBatchCompute;
  let originalStoreBatch;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backfill-integrity-g3-'));
    cloneDb(tmpDir, { name: 'test.db' });
    brain.setOwner('name', 'TestOwner');
    createBareEmbeddingMapTable(brain.getDb());

    // Stub the embeddings module (a require()-cache singleton also held by
    // loops/backfill.js) — same pattern as tests/backfill.test.js's
    // "countUnembedded cache" describe block.
    originalIsAvailable = embeddings.isAvailable;
    originalGetModel = embeddings.getEmbeddingModel;
    originalGetConfig = embeddings.getModelConfig;
    originalBatchCompute = embeddings.batchComputeEmbeddings;
    originalStoreBatch = embeddings.storeEmbeddingsBatch;
    embeddings.isAvailable = () => true;
    embeddings.getEmbeddingModel = () => MODEL;
    embeddings.getModelConfig = () => ({ name: MODEL, provider: 'test', key: 'testcas', dimensions: 3 }); // The v2 resolver reads the config (3-dim fake vectors)
    embeddings.batchComputeEmbeddings = async (texts) => texts.map(() => [0.1, 0.2, 0.3]);
    embeddings.storeEmbeddingsBatch = (items) => {
      const db = brain.getDb();
      const insert = db.prepare(
        "INSERT OR IGNORE INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, ?, ?, datetime('now'))"
      );
      for (const item of items) insert.run(String(item.entityId), item.entityType, MODEL);
      return { stored: items.length, skipped: 0 };
    };

    // 10 unembedded memories, long enough content to qualify.
    for (let i = 0; i < 10; i++) {
      brain.insertMemory({
        source: 'test',
        memory_type: 'message_received',
        content: `Unembedded fixture memory number ${i} with plenty of content`,
        timestamp: `2026-03-22T11:${String(i % 60).padStart(2, '0')}:00Z`,
      });
    }

    // Falsely mark backfill done — nothing above is actually embedded.
    brain.setKv('backfill:done', '1');
    backfill._resetDoneGuardForTests();
  });

  after(() => {
    embeddings.isAvailable = originalIsAvailable;
    embeddings.getEmbeddingModel = originalGetModel;
    embeddings.getModelConfig = originalGetConfig;
    embeddings.batchComputeEmbeddings = originalBatchCompute;
    embeddings.storeEmbeddingsBatch = originalStoreBatch;
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('contradicts the false done flag and embeds the backlog', async () => {
    // Base-code behavior: runOnce() unconditionally returns the
    // inert { ...done: true } result the instant kv backfill:done === '1',
    // never running embedBatch() — result.embedded would be 0 forever. This
    // spec must FAIL against that code.
    const result = await backfill.runOnce();

    assert.equal(result.embedded, 10, 'the false done-flag should have been contradicted and the backlog embedded');

    const db = brain.getDb();
    const embeddedCount = db.prepare(
      "SELECT count(*) AS c FROM embedding_map WHERE model = ? AND entity_type = 'memory'"
    ).get(MODEL).c;
    assert.equal(embeddedCount, 10);

    // Done flag is either cleared (contradicted) or re-set to '1' by the
    // normal done path now that the real backlog is actually drained — both
    // are acceptable; what matters is the backlog got embedded.
    const doneFlag = brain.getKv('backfill:done');
    assert.ok(doneFlag === null || doneFlag === '1', `unexpected done flag value: ${doneFlag}`);
  });
});

// The boot backfill check reads its counts in a brain read worker.
describe('backfill boot check off the main thread', () => {
  const backfillPredicate = require('../loops/backfill-predicate');
  let dir;
  let realAvailable;
  let realModel;
  let realConfig;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bootcheck-'));
    brain.closeDb();
    cloneDb(dir);
    const d0 = brain.getDb();
    createBareEmbeddingMapTable(d0);
    const ins = brain.getDb().prepare("INSERT INTO memories (id, source, source_id, memory_type, content, timestamp) VALUES (?, 't', ?, 'note', ?, ?)");
    let n = 0;
    for (let i = 0; i < 6; i++) ins.run(`m${n}`, `s${n++}`, `embedded memory number ${i}`, new Date().toISOString());
    for (let i = 0; i < 4; i++) ins.run(`m${n}`, `s${n++}`, `unembedded memory number ${i}`, new Date().toISOString());
    ins.run(`m${n}`, `s${n++}`, 'tiny', new Date().toISOString());
    const map = brain.getDb().prepare("INSERT INTO embedding_map (entity_id, entity_type, model) VALUES (?, 'memory', ?)");
    const ids = brain.getDb().prepare("SELECT id FROM memories WHERE content LIKE 'embedded%' ORDER BY id").all();
    for (const r of ids) map.run(r.id, MODEL);
    realAvailable = embeddings.isAvailable;
    realModel = embeddings.getEmbeddingModel;
    realConfig = embeddings.getModelConfig;
    embeddings.isAvailable = () => true;
    embeddings.getEmbeddingModel = () => MODEL;
    embeddings.getModelConfig = () => ({ name: MODEL, provider: 'test', key: 'testcas', dimensions: 3 }); // The v2 resolver reads the config (3-dim fake vectors)
  });

  after(() => {
    embeddings.isAvailable = realAvailable;
    embeddings.getEmbeddingModel = realModel;
    embeddings.getModelConfig = realConfig;
    backfill._seams.readPool = undefined;
    brain.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fakeClient = (counts, calls) => ({ brainCall: async (method, args, options) => { calls.push({ method, args, options }); return counts; } });

  it('getBackfillBootCounts matches the predicate counts; includeTotal false runs no total; empty model gives 0', () => {
    const db = brain.getDb();
    const full = brain.getBackfillBootCounts({ model: MODEL, includeTotal: true });
    assert.equal(full.unembedded, backfillPredicate.countUnembedded(db, MODEL));
    assert.equal(full.unembedded, 4);
    assert.equal(full.embeddableTotal, backfillPredicate.embeddableTotal(db));
    assert.equal(full.embeddableTotal, 10);
    assert.equal(full.unclassified, 10);
    assert.equal(brain.getBackfillBootCounts({ model: MODEL, includeTotal: false }).embeddableTotal, null);
    assert.equal(brain.getBackfillBootCounts({ model: '', includeTotal: true }).unembedded, 0);
  });

  it('(i): not done returns the counts, no reset, no total requested', async () => {
    await brain.setKv('backfill:done', null);
    const calls = [];
    backfill._seams.readPool = fakeClient({ unclassified: 3, unembedded: 4, embeddableTotal: null }, calls);
    const r = await backfill.bootCheck();
    assert.deepEqual(r, { unclassified: 3, unembedded: 4, done: false });
    assert.equal(calls[0].method, 'getBackfillBootCounts');
    assert.deepEqual(calls[0].args, [{ model: MODEL, includeTotal: false }]);
    assert.equal(calls[0].options.timeoutMs, 60000);
  });

  it('(ii): done with coverage below 0.8 logs the integrity line and resets', async () => {
    await brain.setKv('backfill:done', '1');
    const calls = [];
    backfill._seams.readPool = fakeClient({ unclassified: 0, unembedded: 50, embeddableTotal: 100 }, calls);
    const lines = [];
    const realLog = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    let r;
    try { r = await backfill.bootCheck(); } finally { console.log = realLog; }
    assert.ok(lines.some((l) => l.startsWith('[backfill] Integrity check: only 50% embedded')), lines.join('\n'));
    assert.equal(brain.getKv('backfill:done'), null);
    assert.equal(r.done, false);
    assert.equal(calls[0].args[0].includeTotal, true);
  });

  it('(iii): done with coverage at or above 0.8 does not reset', async () => {
    await brain.setKv('backfill:done', '1');
    backfill._seams.readPool = fakeClient({ unclassified: 0, unembedded: 20, embeddableTotal: 100 }, []);
    const r = await backfill.bootCheck();
    assert.equal(brain.getKv('backfill:done'), '1');
    assert.deepEqual(r, { unclassified: 0, unembedded: 20, done: true });
  });

  it('(iv): no read pool client falls back to checkIntegrity + getProgress', async () => {
    await brain.setKv('backfill:done', null);
    backfill._seams.readPool = null;
    const r = await backfill.bootCheck();
    assert.deepEqual(r, backfill.getProgress());
  });
});
