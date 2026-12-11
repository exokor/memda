'use strict';

// Knowledge graph: knowledge_fts + searchKnowledge + embed-on-insert + backfill phase.
// The embeddings module is stubbed (no provider, no sqlite-vec): searchSimilarKnowledge is stubbed
// to return the rows a KNN over the stub vectors would, and storeEmbedding* write embedding_map rows.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const embeddings = require('../embeddings');
const backfill = require('../loops/backfill');

const MODEL = 'stub-model';
// `embedding_map` is the LEGACY store table: it is deliberately not in the migrated schema
// (embeddings/vector-store.js guards every read with _tableExists), so the fixture creates it
// explicitly. Keep the DDL in one place: the finally re-clones the DB, and a bare re-clone
// would silently drop the table the shared beforeEach deletes from.
const EMBEDDING_MAP_DDL = "CREATE TABLE IF NOT EXISTS embedding_map (rowid INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, model TEXT NOT NULL, created_at TEXT, UNIQUE(entity_id, model))";
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet',
  'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango', 'uniform',
  'victor', 'whiskey', 'xray', 'yankee', 'zulu'];
const CATS = ['technical', 'preference', 'relationship', 'work', 'personal', 'world', 'decision'];
const TARGET = { category: 'preference', subject: 'Owner', predicate: 'wants to eventually deploy', object: 'MEMDA to the cloud so it always runs' };
// This file's own repository-relative path, derived from the tree (`packages/agent/tests-integration/…` here,
// `packages/agent/tests-integration/…` in the OSS export) — the receipt names its harness with it.
const HARNESS_REL = path.relative(require('@memda/shared/repo-root').resolveRepoRoot(__dirname), __filename).split(path.sep).join('/');

let tmpDir;
let savedEmbeddedFlag;
let db;
const saved = {};
const STUBBED = ['isAvailable', 'getEmbeddingModel', 'getModelConfig', 'computeEmbedding', 'batchComputeEmbeddings',
  'searchSimilarKnowledge', 'hasEmbedding', 'storeEmbedding', 'storeEmbeddingsBatch', 'getEmbeddingProviderHealth'];

function seedRow(db, i, over = {}) {
  const w = () => WORDS[Math.floor(Math.random() * WORDS.length)];
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, valid_from)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    over.id || `seed-${i}`, over.category || CATS[i % CATS.length],
    over.subject || `${w()} ${w()}`, over.predicate || `${w()} ${w()}`, over.object || `${w()} ${w()} ${w()}`,
    over.confidence ?? 0.7, now, now, over.valid_from ?? now);
}

function stubEmbeddings({ available = true, vectorFor = () => null, failCompute = false } = {}) {
  const embedded = new Set();
  embeddings.isAvailable = () => available;
  embeddings.getEmbeddingModel = () => MODEL;
  embeddings.getModelConfig = () => ({ provider: 'stub', name: MODEL, key: 'stub', dimensions: 3 }); // The v2 resolver builds the CAS vec table from it (3-dim fake vectors)
  embeddings.getEmbeddingProviderHealth = () => ({ disabled: false });
  embeddings.computeEmbedding = async (text) => {
    if (failCompute) throw new Error('provider down');
    return vectorFor(text);
  };
  embeddings.batchComputeEmbeddings = async (texts) => {
    if (failCompute) throw new Error('provider down');
    return texts.map((t) => vectorFor(t) || [0, 0, 1]);
  };
  const put = (id, type) => {
    db.prepare("INSERT OR IGNORE INTO embedding_map(entity_id, entity_type, model, created_at) VALUES (?, ?, ?, datetime('now'))").run(id, type, MODEL);
    embedded.add(id);
  };
  embeddings.hasEmbedding = (id, type) => !!db.prepare('SELECT 1 FROM embedding_map WHERE entity_id=? AND entity_type=? AND model=?').get(id, type, MODEL);
  embeddings.storeEmbedding = async (id, type) => { put(id, type); };
  embeddings.storeEmbeddingsBatch = async (items) => { for (const it of items) put(it.entityId, it.entityType); return { stored: items.length, skipped: 0, failedEntityIds: [] }; };
  embeddings.searchSimilarKnowledge = (vec, limit) => {
    const hit = db.prepare("SELECT * FROM knowledge WHERE object = ? AND status = 'active'").all(TARGET.object);
    return hit.map((r) => ({ ...r, distance: 0.01 })).slice(0, limit);
  };
  return embedded;
}

describe('knowledge search, embed-on-insert, backfill phase', () => {
  before(() => {
    savedEmbeddedFlag = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    for (const k of STUBBED) saved[k] = embeddings[k];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-kg-search-'));
    db = cloneDb(tmpDir, { brainModule: brain });
    db.exec(EMBEDDING_MAP_DDL);
  });
  after(() => {
    if (savedEmbeddedFlag === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM; else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = savedEmbeddedFlag;
    for (const k of STUBBED) embeddings[k] = saved[k];
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    // Vectors are content-addressed now, so a test's knowledge text must not find a key
    // a previous test left behind (it would link without calling the provider under test).
    db.exec("DELETE FROM knowledge; DELETE FROM embedding_map; DELETE FROM embedding_refs; DELETE FROM embedding_keys;");
    brain.setKv('backfill:embed-knowledge:cursor', null);
  });
  require('./helpers/automatic-memory-query-contracts').registerAutomaticMemoryQueryContracts({ test: it, assert, brain, getDb: () => db }); // Scoped automatic-recall query contracts

  describe('retrieval', () => {
    beforeEach(() => {
      db.transaction(() => {
        for (let i = 0; i < 2000; i++) seedRow(db, i);
        seedRow(db, 0, { id: 'target', ...TARGET, confidence: 0.8 });
      })();
    });

    it('a caller embedding budget returns lexical facts when the provider stalls', async (t) => {
      stubEmbeddings();
      const cache = require('../lib/query-embed-cache');
      cache._clearForTests();
      let started;
      const embeddingStarted = new Promise(resolve => { started = resolve; });
      embeddings.computeEmbedding = () => { started(); return new Promise(() => {}); };
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let rows;
      const search = brain.searchKnowledge({ query: 'deploy memda cloud budget', embeddingTimeoutMs: 600 })
        .then(result => { rows = result; });
      await embeddingStarted;
      t.mock.timers.tick(600);
      // A later event-loop turn drains the deadline's promise chain, without a real-time verdict.
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(rows?.some(row => row.id === 'target'), 'the caller budget preserves lexical facts');
      await search;
      cache._clearForTests();
    });

    it('lexical-only (embeddings unavailable) returns the target in the top 3', async () => {
      stubEmbeddings({ available: false });
      const rows = await brain.searchKnowledge({ query: 'deploy memda cloud' });
      const idx = rows.findIndex((r) => r.id === 'target');
      assert.ok(idx >= 0 && idx < 3, `target rank ${idx}`);
      assert.ok(rows[idx].lexical_rank >= 1);
      assert.equal(rows[idx].vector_rank, null);
    });

    it('a throwing embedding provider degrades to lexical-only', async () => {
      stubEmbeddings({ failCompute: true });
      const rows = await brain.searchKnowledge({ query: 'deploy memda cloud' });
      assert.ok(rows.findIndex((r) => r.id === 'target') < 3);
    });

    it('hybrid (stub KNN also ranks it first) keeps it top 3 with lexical_rank and vector_rank set', async () => {
      stubEmbeddings({ vectorFor: () => [1, 0, 0] });
      const rows = await brain.searchKnowledge({ query: 'deploy memda cloud' });
      const idx = rows.findIndex((r) => r.id === 'target');
      assert.ok(idx >= 0 && idx < 3);
      assert.ok(rows[idx].lexical_rank >= 1);
      assert.equal(rows[idx].vector_rank, 1);
      assert.ok(rows[idx].score > 0);
    });

    it('FTS syntax in the query is neutralised', async () => {
      stubEmbeddings({ available: false });
      await assert.doesNotReject(() => brain.searchKnowledge({ query: 'deploy" OR NEAR( * ^ AND "cloud\'' }));
      assert.deepEqual(await brain.searchKnowledge({ query: '   ' }), []);
      assert.deepEqual(await brain.searchKnowledge({}), []);
    });
  });

  describe('limits and filters', () => {
    beforeEach(() => {
      stubEmbeddings({ available: false });
      db.transaction(() => { for (let i = 0; i < 300; i++) seedRow(db, i, { subject: 'zebra', predicate: `p${i}`, object: 'stripes' }); })();
    });

    it('clamps limit to 1..200', async () => {
      assert.equal((await brain.searchKnowledge({ query: 'zebra', limit: 999 })).length, 200);
      assert.equal((await brain.searchKnowledge({ query: 'zebra', limit: 0 })).length, 1);
    });

    it('asOf excludes a row whose valid_to is before the date; status and categories filter', async () => {
      db.exec("DELETE FROM knowledge");
      seedRow(db, 0, { id: 'live', subject: 'zebra', category: 'technical', valid_from: '2025-01-01T00:00:00Z' });
      seedRow(db, 1, { id: 'expired', subject: 'zebra', category: 'technical' });
      seedRow(db, 2, { id: 'old', subject: 'zebra', category: 'work' });
      db.prepare("UPDATE knowledge SET valid_to = '2020-01-01T00:00:00Z', valid_from = '2019-01-01T00:00:00Z' WHERE id = 'expired'").run();
      db.prepare("UPDATE knowledge SET status = 'superseded' WHERE id = 'old'").run();
      const ids = async (o) => (await brain.searchKnowledge({ query: 'zebra', ...o })).map((r) => r.id).sort();
      assert.deepEqual(await ids({ asOf: '2026-01-01T00:00:00Z' }), ['live']);
      assert.deepEqual(await ids({ asOf: '2019-06-01T00:00:00Z' }), ['expired']);
      assert.deepEqual(await ids({ status: 'superseded' }), ['old']);
      assert.deepEqual(await ids({ status: 'all' }), ['expired', 'live', 'old']);
      assert.deepEqual(await ids({ status: 'all', categories: ['technical'] }), ['expired', 'live']);
    });

    it('entityIds add rows after the FTS hits; minConfidence filters', async () => {
      db.exec("DELETE FROM knowledge");
      seedRow(db, 0, { id: 'fts-hit', subject: 'zebra' });
      seedRow(db, 1, { id: 'linked', subject: 'nothing', predicate: 'matches', object: 'else' });
      seedRow(db, 2, { id: 'lowconf', subject: 'zebra', confidence: 0.2 });
      db.prepare("UPDATE knowledge SET subject_entity_id = 'e1' WHERE id = 'linked'").run();
      const rows = await brain.searchKnowledge({ query: 'zebra', entityIds: ['e1'] });
      assert.deepEqual(rows.map((r) => r.id).sort(), ['fts-hit', 'linked']);
      assert.deepEqual((await brain.searchKnowledge({ entityIds: ['e1'] })).map((r) => r.id), ['linked']);
    });
  });

  describe('FTS triggers', () => {
    const match = (w) => db.prepare('SELECT rowid FROM knowledge_fts WHERE knowledge_fts MATCH ?').all(w).length;
    it('insert, delete and update keep knowledge_fts in sync', () => {
      const { id } = brain.insertKnowledge({ category: 'technical', subject: 'svc', predicate: 'runs in', object: 'the cloud' });
      assert.equal(match('cloud'), 1);
      db.prepare('UPDATE knowledge SET object = ? WHERE id = ?').run('a datacenter', id);
      assert.equal(match('cloud'), 0);
      assert.equal(match('datacenter'), 1);
      db.prepare('DELETE FROM knowledge WHERE id = ?').run(id);
      assert.equal(match('datacenter'), 0);
    });
  });

  describe('think embeds the committed knowledge after the commit', () => {
    const think = require('../loops/think');
    const errorSink = require('../lib/error-sink');
    const run = async () => {
      const mem = brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: `kg probe ${Math.random()}`, timestamp: new Date().toISOString() });
      const extractFn = async () => {
        const out = [
          { category: 'technical', subject: 'a', predicate: 'uses', object: 'b', confidence: 0.9, source_memory_ids: [mem.id] },
          { category: 'work', subject: 'c', predicate: 'owns', object: 'd', confidence: 0.9, source_memory_ids: [mem.id] },
        ];
        out._classifications = [];
        return out;
      };
      await think.runOnce({ extractFn });
      return mem;
    };
    it('leaves an embedding_map row per inserted knowledge id', async () => {
      stubEmbeddings({ vectorFor: () => [1, 0, 0] });
      await run();
      const rows = db.prepare('SELECT id FROM knowledge').all();
      assert.equal(rows.length, 2);
      for (const r of rows) {
        assert.ok(db.prepare("SELECT 1 FROM embedding_map WHERE entity_id=? AND entity_type='knowledge'").get(r.id));
      }
    });
    it('a throwing provider leaves the knowledge rows and the done mark intact', async () => {
      stubEmbeddings({ vectorFor: () => [1, 0, 0] });
      const okBatch = embeddings.batchComputeEmbeddings;
      embeddings.batchComputeEmbeddings = async (texts) => {
        if (texts.some((t) => t.startsWith('a uses'))) throw new Error('provider down');
        return okBatch(texts);
      };
      const reports = [];
      const orig = errorSink.report;
      errorSink.report = (...a) => { reports.push(a); return orig.apply(errorSink, a); };
      let mem;
      try { mem = await run(); } finally { errorSink.report = orig; }
      assert.equal(db.prepare('SELECT count(*) c FROM knowledge').get().c, 2);
      assert.equal(db.prepare("SELECT extraction_status s FROM memories WHERE id = ?").get(mem.id).s, 'done');
      assert.equal(db.prepare("SELECT count(*) c FROM embedding_map WHERE entity_type='knowledge'").get().c, 0);
      assert.ok(reports.some((r) => r[0] === 'think' && r[1] === 'knowledge-embed'), 'embedding failure reported to the error sink');
    });
  });

  describe('embedKnowledgeBatch', () => {
    it('processes 500 rows per call, three calls finish 1,200 rows, and the rowid cursor advances', async () => {
      const embedded = stubEmbeddings();
      db.transaction(() => { for (let i = 0; i < 1200; i++) seedRow(db, i); })();
      assert.equal(await backfill.embedKnowledgeBatch(), 500);
      const c1 = Number(brain.getKv('backfill:embed-knowledge:cursor'));
      assert.ok(c1 > 0);
      assert.equal(await backfill.embedKnowledgeBatch(), 500);
      assert.ok(Number(brain.getKv('backfill:embed-knowledge:cursor')) > c1);
      assert.equal(await backfill.embedKnowledgeBatch(), 200);
      assert.equal(await backfill.embedKnowledgeBatch(), 0);
      assert.equal(embedded.size, 1200);
    });
    it('an empty batch with unembedded rows below the cursor resets the cursor to 0, once per bout of progress', async () => {
      const embedded = stubEmbeddings();
      db.transaction(() => { for (let i = 0; i < 3; i++) seedRow(db, i); })();
      assert.equal(await backfill.embedKnowledgeBatch(), 3);
      const top = brain.getKv('backfill:embed-knowledge:cursor');
      assert.ok(Number(top) > 0);
      const loseVector = () => { // a row below the cursor lost its vector — in both stores (a CAS hit is resolved otherwise)
        db.prepare("DELETE FROM embedding_map WHERE entity_id = 'seed-0'").run();
        db.prepare("DELETE FROM embedding_refs WHERE entity_id = 'seed-0'").run();
        db.prepare('DELETE FROM embedding_keys WHERE NOT EXISTS (SELECT 1 FROM embedding_refs r WHERE r.model_key = embedding_keys.model_key AND r.text_hash = embedding_keys.text_hash)').run();
      };
      loseVector();
      assert.equal(await backfill.embedKnowledgeBatch(), 0);
      assert.equal(brain.getKv('backfill:embed-knowledge:cursor'), '0');
      assert.equal(await backfill.embedKnowledgeBatch(), 1);
      assert.ok(embedded.has('seed-0'));
      // A row whose vector never comes back is retried once, then the reset is suppressed (no progress since).
      const cursor = brain.getKv('backfill:embed-knowledge:cursor');
      loseVector();
      embeddings.batchComputeEmbeddings = async (texts) => texts.map(() => null);
      assert.equal(await backfill.embedKnowledgeBatch(), 0); // empty above the cursor: reset (the last pass stored a row)
      assert.equal(brain.getKv('backfill:embed-knowledge:cursor'), '0');
      assert.equal(await backfill.embedKnowledgeBatch(), 0); // null vector: nothing stored, cursor advances
      assert.equal(brain.getKv('backfill:embed-knowledge:cursor'), cursor);
      assert.equal(await backfill.embedKnowledgeBatch(), 0); // empty again: no progress since the reset, so no second reset
      assert.equal(brain.getKv('backfill:embed-knowledge:cursor'), cursor);
    });
    it('a provider outage leaves the cursor so the rows are retried', async () => {
      stubEmbeddings({ failCompute: true });
      seedRow(db, 0);
      await assert.rejects(() => backfill.embedKnowledgeBatch());
      assert.equal(brain.getKv('backfill:embed-knowledge:cursor') || null, null);
    });
  });

  describe('migration timing', () => {
    it('migration 81 indexes 100,000 existing rows', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-kg-mig-'));
      brain.closeDb();
      let mdb;
      try {
        mdb = cloneDb(dir, { brainModule: brain });
        // The fixture is a PRE-migration-81 database: no FTS triggers yet, and no
        // brain-sync capture triggers either (migration 98 is later still). Seeding
        // 100,000 rows under the 30 s write-lock hold budget leaves no room for the two
        // extra inserts per row those triggers would add.
        mdb.exec("DROP TRIGGER knowledge_ai; DROP TRIGGER knowledge_ad; DROP TRIGGER knowledge_au; DROP TABLE knowledge_fts;"
          + " DROP TRIGGER IF EXISTS brain_outbox_knowledge_ai; DROP TRIGGER IF EXISTS brain_outbox_knowledge_au;");
        mdb.transaction(() => { for (let i = 0; i < 100000; i++) seedRow(mdb, i, { id: `m-${i}` }); })();
        const migrations = require('../brain/migrations')({ getDb: () => mdb, _columnExists: () => true });
        const t0 = Date.now();
        migrations.MIGRATIONS[81](mdb);
        const ms = Date.now() - t0;
        console.log(`# migration 81 over 100000 knowledge rows: ${ms} ms`);
        assert.equal(mdb.prepare('SELECT count(*) c FROM knowledge_fts_docsize').get().c, 100000);
        assert.equal(mdb.prepare("SELECT count(*) c FROM knowledge_fts WHERE knowledge_fts MATCH 'alpha'").get().c > 0, true);
        migrations.MIGRATIONS[81](mdb); // idempotent
      } finally {
        brain.closeDb();
        fs.rmSync(dir, { recursive: true, force: true });
        db = cloneDb(tmpDir, { name: 'brain2.db', brainModule: brain });
        // initDb creates embedding_keys/embedding_refs (schema-ensures) but NOT the legacy
        // embedding_map, so restore the table the shared beforeEach assumes.
        db.exec(EMBEDDING_MAP_DDL);
      }
    });
  });

  // An optional `memoryScope`
  // restricts automatic recall to scope-verified notes. These assert the SQL eligibility that
  // runs BEFORE the lexical/entity LIMIT, and that the vector leg is not fused as an exhaustive
  // scoped retrieval.
  describe('agent memory automatic recall scope', () => {
    const QUERY = 'zebra stripes';
    const SCOPED = { session_id: 'S1', repository_id: 'R1' };
    // A canonical note is automatically eligible only
    // when it was written under the CURRENT capture policy, so the ordinary fixture carries
    // policy_version 3 (the write-door fidelity policy).
    const verified = (scope, over = {}) => JSON.stringify({
      agent_memory: { scope, scope_verified: true, policy_version: 3, ...over },
    });

    function seed(id, { scope, status = 'active', metadata, object = 'zebra stripes scoped recall', subject = 'Owner', predicate = 'recall' } = {}) {
      db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES (?, 'work', ?, ?, ?, 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', ?, 'agent-memory', ?)`)
        .run(id, subject, predicate, object, status, metadata === undefined ? verified(scope) : metadata);
    }

    const ids = async (opts = {}) => (await brain.searchKnowledge({ query: QUERY, ...opts })).map((r) => r.id).sort();

    it('returns only scope-verified session/repository/global notes and never legacy or unverified rows', async () => {
      stubEmbeddings({ available: false });
      seed('s-session', { scope: { kind: 'session', id: 'S1' } });
      seed('s-repo', { scope: { kind: 'repository', id: 'R1' } });
      seed('s-global', { scope: { kind: 'global', id: 'owner' } });
      seed('s-other-session', { scope: { kind: 'session', id: 'S2' } });
      seed('s-other-repo', { scope: { kind: 'repository', id: 'R2' } });
      seed('s-unverified', { metadata: JSON.stringify({ agent_memory: { scope: { kind: 'session', id: 'S1' } } }) });
      seed('s-legacy', { metadata: null });
      seed('s-malformed', { metadata: '{' });
      seed('s-retracted', { scope: { kind: 'session', id: 'S1' }, status: 'retracted' });
      seed('s-superseded', { scope: { kind: 'session', id: 'S1' }, status: 'superseded' });

      assert.deepEqual(await ids({ memoryScope: SCOPED }), ['s-global', 's-repo', 's-session']);
      // Automatic recall excludes retracted/superseded even when the caller asks for everything.
      assert.deepEqual(await ids({ memoryScope: SCOPED, status: 'all' }), ['s-global', 's-repo', 's-session']);
      // Explicit (scope-less) search is unchanged: legacy rows stay reachable.
      const explicit = await ids({});
      assert.ok(explicit.includes('s-legacy'));
      assert.ok(explicit.includes('s-unverified'));
      // A session-only caller never sees a repository note for another repository.
      assert.deepEqual(await ids({ memoryScope: { session_id: 'S1' } }), ['s-global', 's-session']);
    });

    it('a legacy capture-policy note is auto-omitted but stays explicitly searchable', async () => {
      stubEmbeddings({ available: false });
      seed('p-current', { scope: { kind: 'session', id: 'S1' } });
      // The legacy shapes: the IMMEDIATELY older capture policy (2 — it predates the write-door
      // fidelity check), pre-verified-capture policy 1, and a row that predates the field entirely.
      // None is a status change — all stay active rows.
      seed('p-legacy', { metadata: verified({ kind: 'session', id: 'S1' }, { policy_version: 2 }) });
      seed('p-legacy-1', { metadata: verified({ kind: 'session', id: 'S1' }, { policy_version: 1 }) });
      seed('p-nopolicy', {
        metadata: JSON.stringify({ agent_memory: { scope: { kind: 'session', id: 'S1' }, scope_verified: true } }),
      });
      // A malformed policy value is not a version at all: both legs reject it (SQLite would order
      // the text above every number, so the type is checked as well as the value).
      seed('p-malformed-policy', {
        metadata: verified({ kind: 'session', id: 'S1' }, { policy_version: 'anything' }),
      });

      assert.deepEqual(await ids({ memoryScope: SCOPED }), ['p-current']);
      assert.deepEqual(await ids({ memoryScope: { session_id: 'S1' } }), ['p-current']);
      // Explicit (scope-less) search is unchanged: the legacy rows were omitted, never hidden.
      const explicit = await ids({});
      assert.deepEqual(explicit, ['p-current', 'p-legacy', 'p-legacy-1', 'p-malformed-policy', 'p-nopolicy']);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge WHERE status = 'active'").get().n, 5,
        'the policy gate mutates no status and deletes nothing');
    });

    it('applies the same eligibility to the entity-Id leg', async () => {
      stubEmbeddings({ available: false });
      seed('e-eligible', { scope: { kind: 'session', id: 'S1' }, subject: 'nothing', predicate: 'matches', object: 'else' });
      db.prepare("UPDATE knowledge SET subject_entity_id = 'e1' WHERE id = 'e-eligible'").run();
      seed('e-ineligible', { metadata: null, subject: 'nothing', predicate: 'matches', object: 'else' });
      db.prepare("UPDATE knowledge SET subject_entity_id = 'e1' WHERE id = 'e-ineligible'").run();

      const rows = await brain.searchKnowledge({ entityIds: ['e1'], memoryScope: { session_id: 'S1' } });
      assert.deepEqual(rows.map((r) => r.id), ['e-eligible']);
      const explicit = await brain.searchKnowledge({ entityIds: ['e1'] });
      assert.deepEqual(explicit.map((r) => r.id).sort(), ['e-eligible', 'e-ineligible']);
    });

    it('does not fuse post-filtered KNN hits as an exhaustive scoped retrieval', async () => {
      const embedded = stubEmbeddings({ vectorFor: () => [1, 0, 0] });
      assert.equal(embedded.size, 0);
      seed('v-eligible', { scope: { kind: 'session', id: 'S1' } });
      // No scope metadata: this row can only ever be surfaced by the vector leg.
      seed('v-ineligible', { metadata: null, object: 'qqq www' });
      const vectorOnly = db.prepare("SELECT * FROM knowledge WHERE id = 'v-ineligible'").get();
      embeddings.searchSimilarKnowledge = () => [{ ...vectorOnly, distance: 0.01 }];

      const scoped = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' } });
      assert.deepEqual(scoped.map((r) => r.id), ['v-eligible']);
      const explicit = await brain.searchKnowledge({ query: QUERY });
      assert.equal(explicit.some((r) => r.id === 'v-ineligible'), true);
    });

    it('filters before the LIMIT, so more than 40 ineligible rows cannot hide the scoped match', async () => {
      stubEmbeddings({ available: false });
      for (let i = 0; i < 60; i++) {
        seed(`filler-${i}`, { metadata: null, object: `zebra stripes filler ${i}`, predicate: `filler${i}` });
      }
      seed('scoped-target', { scope: { kind: 'session', id: 'S1' } });
      // The injected SQL counter reads the ACTUAL bound limit off the statement's own parameters —
      // never a claim about the source text. A scoped leg binds its own cap (one bounded window), while
      // an unscoped explicit query keeps the historical 5x materialization.
      const withLimitCapture = async (run) => {
        const limits = [];
        const real = db.prepare.bind(db);
        db.prepare = (sql) => {
          const stmt = real(sql);
          if (!sql.includes('knowledge_fts MATCH')) return stmt;
          return { all: (...args) => { limits.push(args[args.length - 1]); return stmt.all(...args); } };
        };
        try {
          return { value: await run(), limits };
        } finally {
          db.prepare = real;
        }
      };
      const scoped = await withLimitCapture(() => brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, limit: 5 }));
      assert.deepEqual(scoped.value.map((r) => r.id), ['scoped-target']);
      assert.deepEqual(scoped.limits, [5], 'the scoped leg binds the caller cap, not 5x it');
      const explicit = await withLimitCapture(() => brain.searchKnowledge({ query: QUERY, limit: 5 }));
      assert.deepEqual(explicit.limits, [25], 'the unscoped explicit leg is unchanged');
    });

    // =====================================================================================
    //
    // The automatic caller passes no `asOf`, so the scoped leg resolves one to now() and an
    // expired row (valid_to in the past) is filtered by BOTH the SQL window and the row-level check.
    //
    // A `writing/` row belongs to the writing pack delivered on the AUTOMATIC surface, so
    // it is excluded INSIDE the same pre-LIMIT scoped predicate and never consumes a candidate slot
    // there. The exclusion is gated on the caller's own surface label — NOT on `memoryScope` alone,
    // because the scoped leg is SHARED: brain/agent-memory-recall.js sets a memoryScope for every
    // recall, so the direct/explicit doors (`memda_memory_recall` labelled 'explicit', and an
    // unlabelled stdio call) reach it too. The memory-block delivery of a writing rule
    // ("three doors, one text", pinned by
    // tests-integration/agent-memory-writing-store.test.js) rides those doors, so
    // only a caller that named the automatic surface carries the exclusion. The `valid_to` window has
    // no such ruling against it and rides every scoped search.
    // =====================================================================================
    const AUTOMATIC = { session_id: 'S1', repository_id: 'R1', surface: 'automatic' };
    const VALID_TO_PAST = '2020-01-01T00:00:00.000Z';
    const VALID_FROM_LONG_AGO = '2019-06-01T00:00:00.000Z';
    const WRITING_ROW_PREDICATE = 'writing/chat/stated/deadbeefdead';
    // A writing rule keyed the way the store keys it: the `writing/<surface>/<origin>/<hash>` predicate
    // AND the row's own delivery data (`agent_memory.type` / `applies_to`), never a second keyword.
    const writing = (scope, over = {}) => verified(scope, { type: 'writing', applies_to: { surface: 'chat' }, origin: 'stated', ...over });

    it('a scoped search drops a row whose valid_to is in the past; an explicit asOf before it keeps it', async () => {
      stubEmbeddings({ available: false });
      seed('a-live', { scope: { kind: 'session', id: 'S1' } });
      seed('a-expired', { scope: { kind: 'session', id: 'S1' } });
      db.prepare('UPDATE knowledge SET valid_from = ?, valid_to = ? WHERE id = ?')
        .run(VALID_FROM_LONG_AGO, VALID_TO_PAST, 'a-expired');

      // The automatic leg passes no asOf: the expired note must not be returned.
      assert.deepEqual(await ids({ memoryScope: AUTOMATIC }), ['a-live']);
      // An explicit asOf BEFORE valid_to admits it — the window is honoured, the row is never hidden.
      assert.deepEqual(await ids({ memoryScope: AUTOMATIC, asOf: VALID_FROM_LONG_AGO }), ['a-expired', 'a-live']);
      // The unscoped explicit search keeps today's behaviour: no temporal window at all.
      assert.deepEqual(await ids({}), ['a-expired', 'a-live']);
      // The window is a read filter: no status mutation and no deletion.
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n, 2);
    });

    it('a writing/ row is excluded from the AUTOMATIC leg and never takes its slot; the direct door keeps it', async () => {
      stubEmbeddings({ available: false });
      // The writing row is the STRONGER lexical match (its object repeats the query terms), so without
      // the exclusion it would take the single slot; the ordinary row is the only survivor.
      seed('w-writing', {
        scope: { kind: 'global', id: 'owner' }, predicate: WRITING_ROW_PREDICATE,
        metadata: writing({ kind: 'global', id: 'owner' }),
        object: 'zebra stripes scoped recall zebra stripes zebra stripes',
      });
      seed('w-ordinary', { scope: { kind: 'session', id: 'S1' } });

      // limit 1: if the writing row consumed the single slot the ordinary row would be hidden.
      const automatic = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1', surface: 'automatic' }, limit: 1 });
      assert.deepEqual(automatic.map((r) => r.id), ['w-ordinary']);
      // A scoped search whose caller named NO surface is the direct/explicit door: the owner-ruled
      // memory-block delivery of the writing rule keeps working there.
      const direct = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, limit: 10 });
      assert.ok(direct.map((r) => r.id).includes('w-writing'), 'the direct door still recalls the writing rule');
      assert.ok((await ids({})).includes('w-writing'), 'the unscoped explicit search is untouched');
    });

    it('the automatic statement carries both refinements; the plain scoped and unscoped statements do not', async () => {
      stubEmbeddings({ available: false });
      seed('w-writing', { scope: { kind: 'global', id: 'owner' }, predicate: WRITING_ROW_PREDICATE });
      const capture = async (run) => {
        const seen = [];
        const real = db.prepare.bind(db);
        db.prepare = (sql) => { if (sql.includes('knowledge_fts MATCH')) seen.push(sql); return real(sql); };
        try { await run(); } finally { db.prepare = real; }
        return seen.join('\n');
      };
      const automaticSql = await capture(() => brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1', surface: 'automatic' } }));
      assert.ok(automaticSql.includes("NOT LIKE 'writing/%'"), 'the automatic leg excludes writing rules');
      assert.ok(automaticSql.includes('valid_to'), 'the automatic leg applies the temporal window');
      const scopedSql = await capture(() => brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' } }));
      assert.equal(scopedSql.includes('writing/'), false, 'a caller that named no surface appends no writing exclusion');
      assert.ok(scopedSql.includes('valid_to'), 'the temporal window rides every scoped search');
      const unscopedSql = await capture(() => brain.searchKnowledge({ query: QUERY }));
      assert.equal(unscopedSql.includes('writing/'), false, 'the unscoped leg appends no writing exclusion');
      assert.equal(unscopedSql.includes('valid_to'), false, 'the unscoped leg appends no temporal window');
    });

    // Property 1: over synthetic rows whose valid_to is past, future or null — ACROSS several
    // predicates and queries — a scoped search never returns a past-valid_to row, while the future and
    // null rows still come back (so the filter is the window, never a blanket drop).
    it('Property 1: a scoped search never returns a row whose valid_to is in the past, for every query', async () => {
      stubEmbeddings({ available: false });
      const VALID_TO_FUTURE = '2999-01-01T00:00:00.000Z';
      const FIXTURE = [
        { id: 'p1-past-a', predicate: 'kestrel', object: 'nimbus quartz kestrel nimbus', validTo: VALID_TO_PAST },
        { id: 'p1-past-b', predicate: 'quartz', object: 'quartz kestrel nimbus quartz', validTo: VALID_TO_PAST },
        { id: 'p1-future', predicate: 'kestrel', object: 'nimbus quartz kestrel future', validTo: VALID_TO_FUTURE },
        { id: 'p1-null', predicate: 'quartz', object: 'nimbus quartz kestrel open', validTo: null },
      ];
      for (const row of FIXTURE) {
        seed(row.id, { scope: { kind: 'session', id: 'S1' }, predicate: row.predicate, object: row.object });
        db.prepare('UPDATE knowledge SET valid_from = ?, valid_to = ? WHERE id = ?').run(VALID_FROM_LONG_AGO, row.validTo, row.id);
      }
      for (const query of ['nimbus', 'kestrel quartz', 'quartz kestrel nimbus']) {
        const got = (await brain.searchKnowledge({ query, embedding: false, memoryScope: { session_id: 'S1' }, limit: 50 })).map((r) => r.id);
        for (const row of FIXTURE) {
          if (row.validTo === VALID_TO_PAST) {
            assert.equal(got.includes(row.id), false, `${row.id} expired before now, so query "${query}" must not return it`);
          } else {
            assert.ok(got.includes(row.id), `${row.id} is open, so query "${query}" must still return it`);
          }
        }
      }
    });

    // Property 2: fill the LIMIT with candidates in which ONE writing row is the best lexical
    // match; on the automatic surface the writing row is absent and its slot goes to the next candidate.
    it('Property 2: a writing row never takes a candidate slot on the automatic surface', async () => {
      stubEmbeddings({ available: false });
      const ORDINARY = 3;
      seed('p2-writing', {
        scope: { kind: 'global', id: 'owner' }, predicate: 'writing/email/stated/0f1e2d3c4b5a',
        metadata: writing({ kind: 'global', id: 'owner' }, { applies_to: { surface: 'email' } }),
        object: 'nimbus quartz nimbus quartz nimbus quartz nimbus quartz',
      });
      for (let i = 0; i < ORDINARY; i += 1) {
        seed(`p2-ordinary-${i}`, { scope: { kind: 'session', id: 'S1' }, predicate: `ordinary${i}`, object: `nimbus quartz ordinary ${i}` });
      }
      const automatic = (await brain.searchKnowledge({
        query: 'nimbus quartz', embedding: false, memoryScope: { session_id: 'S1', surface: 'automatic' }, limit: ORDINARY,
      })).map((r) => r.id);
      assert.equal(automatic.includes('p2-writing'), false, 'the writing row is not an automatic candidate');
      assert.equal(automatic.length, ORDINARY, 'the freed slot went to the next candidate');
      // The same rows on the direct/explicit door: the writing row IS a candidate.
      const direct = (await brain.searchKnowledge({
        query: 'nimbus quartz', embedding: false, memoryScope: { session_id: 'S1' }, limit: ORDINARY + 1,
      })).map((r) => r.id);
      assert.ok(direct.includes('p2-writing'));
    });

    // =====================================================================================
    // The scoped vector leg.
    //
    // The KNN backends expose no scope prefilter, so `searchKnowledge` cannot run the vector leg for a
    // scoped search as an EXHAUSTIVE retrieval. `MEMDA_MEMORY_SCOPED_KNN` (DEFAULT OFF pending a replay
    // that can measure it — the replay brain carries no vectors) turns it on as a best-effort leg:
    // over-fetch the KNN hits, post-filter them with the SAME predicate the lexical SQL leg binds (the
    // `_rowEligibleForScope` / `_rowPasses` / context / writing-gate twins), and fuse only the survivors —
    // each vector-only row marked `vector_partial: true` so nothing presents a post-filtered scan as an
    // exhaustive scoped retrieval. Unset (the shipped default) restores today's empty scoped vector leg;
    // `1` turns it on.
    // =====================================================================================
    describe('the scoped KNN vector leg (MEMDA_MEMORY_SCOPED_KNN)', () => {
      const { scopedKnnEnabled, SCOPED_KNN_OVERFETCH } = require('../brain/knowledge-search');

      // The flag is DEFAULT OFF, so every ON-path case below sets `1` explicitly and restores the caller's
      // prior value afterward (defined OR absent — an unset key is deleted again, never left as '').
      async function withScopedKnn(value, fn) {
        const previous = process.env.MEMDA_MEMORY_SCOPED_KNN;
        if (value === undefined) delete process.env.MEMDA_MEMORY_SCOPED_KNN;
        else process.env.MEMDA_MEMORY_SCOPED_KNN = value;
        try {
          return await fn();
        } finally {
          if (previous === undefined) delete process.env.MEMDA_MEMORY_SCOPED_KNN;
          else process.env.MEMDA_MEMORY_SCOPED_KNN = previous;
        }
      }

      // A scoped row whose object carries NO query term, so the lexical leg can never surface it — any
      // appearance must come from the vector leg alone (that is what makes `vector_partial` observable).
      const seedVectorOnly = (id, over = {}) => seed(id, { scope: { kind: 'session', id: 'S1' }, object: 'qqq www unrelated', ...over });

      it('the in-scope KNN hit is fused and marked non-exhaustive; the out-of-scope hit is dropped', async () => {
        await withScopedKnn('1', async () => {
          assert.equal(scopedKnnEnabled(), true, 'the flag =1 turns the scoped vector leg on');
          stubEmbeddings({ vectorFor: () => [1, 0, 0] });
          seedVectorOnly('k-in');
          seed('k-out', { metadata: null, object: 'qqq www unrelated' });
          const inRow = db.prepare("SELECT * FROM knowledge WHERE id='k-in'").get();
          const outRow = db.prepare("SELECT * FROM knowledge WHERE id='k-out'").get();
          // The out-of-scope hit is returned FIRST: the post-filter (not the window) must drop it.
          embeddings.searchSimilarKnowledge = () => [{ ...outRow, distance: 0.01 }, { ...inRow, distance: 0.02 }];

          const rows = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: true });
          const byId = new Map(rows.map((r) => [r.id, r]));
          assert.ok(byId.has('k-in'), 'the in-scope KNN hit is fused');
          assert.equal(byId.get('k-in').vector_partial, true, 'a vector-only row is marked non-exhaustive');
          assert.equal(byId.get('k-in').vector_rank, 1, 'its vector rank is the post-filtered scan rank');
          assert.equal(byId.has('k-out'), false, 'a hit that cannot be proven in scope is dropped');
        });
      });

      it('a KNN leg that returns nothing leaves the lexical-only ranking byte-identical', async () => {
        await withScopedKnn('1', async () => {
          stubEmbeddings({ vectorFor: () => [1, 0, 0] });
          seedVectorOnly('lex-a');
          seed('lex-b', { scope: { kind: 'session', id: 'S1' }, object: 'zebra stripes scoped recall' });
          embeddings.searchSimilarKnowledge = () => [];

          const withKnn = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: true });
          const lexicalOnly = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: false });
          assert.deepEqual(withKnn.map((r) => r.id), lexicalOnly.map((r) => r.id));
          assert.equal(withKnn.some((r) => r.vector_partial), false, 'no row is marked vector-partial when the leg is empty');
        });
      });

      it('the scoped KNN over-fetches by SCOPED_KNN_OVERFETCH × the caller window, hard-capped at MAX_LIMIT', async () => {
        await withScopedKnn('1', async () => {
          stubEmbeddings({ vectorFor: () => [1, 0, 0] });
          seedVectorOnly('k-in');
          const seen = [];
          embeddings.searchSimilarKnowledge = (vec, limit) => { seen.push(limit); return []; };

          await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: true, limit: 4 });
          assert.deepEqual(seen, [4 * SCOPED_KNN_OVERFETCH], 'the over-fetch is the caller window times the factor');
          await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: true, limit: 200 });
          assert.deepEqual(seen, [4 * SCOPED_KNN_OVERFETCH, 200], 'the over-fetch can never exceed the module window cap');
        });
      });

      it('default unset and an explicit 0: the scoped search returns exactly today\'s rows and never runs the KNN', async () => {
        // The shipped default is UNSET (off). Prove the unset contract AND the explicit kill switch.
        await withScopedKnn(undefined, async () => {
          assert.equal(scopedKnnEnabled(), false, 'the flag defaults OFF when unset');
          stubEmbeddings({ vectorFor: () => [1, 0, 0] });
          seedVectorOnly('k-in');
          const inRow = db.prepare("SELECT * FROM knowledge WHERE id='k-in'").get();
          let knnCalls = 0;
          embeddings.searchSimilarKnowledge = () => { knnCalls += 1; return [{ ...inRow, distance: 0.01 }]; };

          const off = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: true });
          const lexicalOnly = await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: false });
          assert.equal(knnCalls, 0, 'unset scoped leg is empty — the KNN is never consulted');
          assert.equal(off.some((r) => r.vector_partial), false);
          assert.deepEqual(off.map((r) => r.id), lexicalOnly.map((r) => r.id), 'unset is today\'s scoped search, byte for byte');
        });
        await withScopedKnn('0', async () => {
          assert.equal(scopedKnnEnabled(), false, 'the explicit kill switch is also off');
          assert.deepEqual(
            (await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: true })).map((r) => r.id),
            (await brain.searchKnowledge({ query: QUERY, memoryScope: { session_id: 'S1' }, embedding: false })).map((r) => r.id),
            'flag 0 is today\'s scoped search, byte for byte',
          );
        });
      });

      it('a stalled embedder degrades the scoped read to its lexical rows, within the caller budget', async (t) => {
        await withScopedKnn('1', async () => {
          stubEmbeddings();
          const cache = require('../lib/query-embed-cache');
          cache._clearForTests();
          let started;
          const embeddingStarted = new Promise((resolve) => { started = resolve; });
          embeddings.computeEmbedding = () => { started(); return new Promise(() => {}); };
          seed('k-lex', { scope: { kind: 'session', id: 'S1' }, object: 'zebra stripes scoped recall' });
          t.mock.timers.enable({ apis: ['setTimeout'] });
          let rows;
          const search = brain.searchKnowledge({
            query: QUERY, memoryScope: { session_id: 'S1' }, embedding: true, embeddingTimeoutMs: 500,
          }).then((result) => { rows = result; });
          await embeddingStarted;
          t.mock.timers.tick(500);
          // A later event-loop turn drains the deadline's promise chain, without a real-time verdict.
          await new Promise((resolve) => setImmediate(resolve));
          assert.ok(rows?.some((row) => row.id === 'k-lex'), 'the caller budget preserves the lexical rows');
          await search;
          cache._clearForTests();
        });
      });
    });

    // =====================================================================================
    // end-to-end (through the REAL recall walk, not just the search leg).
    //
    // The automatic surface is decided by the caller's own CLOSED surface label, which
    // brain/agent-memory-recall.js#_memoryScopeFor forwards into the scoped search (the chain is
    // lib/agent-memory-tools.js#_memorySurface(context) → `_recallOptions` → `_recallLegs` →
    // `_readerIdentity(scope, surface)` → `identity.surface` → `_memoryScopeFor` → `memoryScope.surface`
    // → knowledge-search.js#searchKnowledge's `AUTOMATIC_SURFACE` gate). These rows are written through
    // the PRODUCTION write doors (brainWrite('commitAgentMemory', …) behind the writing store's facade),
    // so the search leg, the validation walk and the note shape under test are all the shipped ones.
    // =====================================================================================
    describe('end-to-end: the automatic surface drops writing rules and expired notes', () => {
      const writing = require('../brain/agent-memory-writing');
      const { brainWrite } = require('../loops/brain-write');
      const { hashSourceContent } = require('../brain/agent-memory-evidence');
      const { recallAgentMemory } = require('../brain/agent-memory-recall');
      const E2E_SESSION = 'sess-wp4-e2e';
      const E2E_REPO = '/repo/wp4/e2e';
      const E2E_QUERY = 'orchard lantern';
      const RULE_BODY = 'Keep the orchard lantern closing line short and never restate the request.';
      // A writing rule's summary must be a verbatim span of its own assertion (the write door refuses
      // `summary_not_in_assertion`), and the query terms live in the summary — the FTS-indexed column.
      const RULE_SUMMARY = 'Keep the orchard lantern closing line short';
      const CONTROL_BODY = 'The owner records an orchard lantern control note for this repository.';
      const EXPIRED_BODY = 'The owner records an orchard lantern expired note for this repository.';
      // A rule's stored scope is global/owner; the caller's ordinary identity is the owner-ruled
      // shape (an unrelated repository that allows global notes).
      const IDENTITY = { session_id: E2E_SESSION, repository_id: E2E_REPO, allow_global: true, native_memory: null };
      let ruleId = null;
      let controlId = null;
      let expiredId = null;

      // One owner-attributed source row plus the evidence reference the write door proves the note
      // against — the same seam the tool and the job use.
      const sourceOf = (content) => {
        const memory = brain.insertMemory({
          source: 'memda-chat', memory_type: 'user_message', content, timestamp: '2026-05-01T10:00:00.000Z',
        });
        const row = brain.getMemory(memory.id);
        return [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: content }];
      };
      const writeNote = async (note, content) => {
        const written = await brainWrite('commitAgentMemory', { action: 'remember', note, evidence: sourceOf(content), context: IDENTITY });
        assert.equal(written.ok, true, `the fixture note must be written: ${JSON.stringify(written)}`);
        return written.id;
      };
      const recall = (identity) => recallAgentMemory({ query: E2E_QUERY, limit: 10, identity });
      const idsOf = (result) => result.notes.map((note) => note.id);

      beforeEach(async () => {
        stubEmbeddings({ available: false });
        brain.setOwner('name', 'Test User');
        const notes = writing.createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });
        const rule = await notes.writeStated({
          summary: RULE_SUMMARY, body: RULE_BODY, surface: 'chat',
          evidence: sourceOf(RULE_BODY), context: IDENTITY,
        });
        assert.equal(rule.ok, true, `the fixture writing rule must be stored: ${JSON.stringify(rule)}`);
        ruleId = rule.id;
        controlId = await writeNote({ key: 'wp4-e2e-control', type: 'preference', summary: 'orchard lantern control', body: CONTROL_BODY, scope: { kind: 'repository', id: E2E_REPO } }, CONTROL_BODY);
        expiredId = await writeNote({ key: 'wp4-e2e-expired', type: 'preference', summary: 'orchard lantern expired', body: EXPIRED_BODY, scope: { kind: 'repository', id: E2E_REPO } }, EXPIRED_BODY);
        // The expiry is the ROW's own state: a window that closed long before the read.
        db.prepare('UPDATE knowledge SET valid_from = ?, valid_to = ? WHERE id = ?')
          .run('2019-06-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', expiredId);
      });

      it('the automatic surface returns neither the writing rule nor the expired note', async () => {
        const automatic = await recall({ ...IDENTITY, surface: 'automatic' });
        assert.equal(automatic.status, 'ok', `diagnostics: ${JSON.stringify(automatic.diagnostics)}`);
        assert.equal(idsOf(automatic).includes(ruleId), false, 'a writing rule is not an automatic candidate');
        assert.equal(idsOf(automatic).includes(expiredId), false, 'an expired note is not an automatic candidate');
        // The control note proves the leg really ran and matched the query — the absences above are the
        // two rules, never an empty answer.
        assert.ok(idsOf(automatic).includes(controlId), `the control note must come back: ${JSON.stringify(idsOf(automatic))}`);
      });

      it('the direct door (no surface label) still recalls the writing rule', async () => {
        const direct = await recall({ ...IDENTITY });
        assert.equal(direct.status, 'ok', `diagnostics: ${JSON.stringify(direct.diagnostics)}`);
        assert.ok(idsOf(direct).includes(ruleId), `the writing rule rides the direct door: ${JSON.stringify(idsOf(direct))}`);
        assert.ok(idsOf(direct).includes(controlId), 'the control note still comes back on the direct door');
      });
    });

    // A trusted native locator binding admits `memory-file` derived DOCUMENTS
    // from this repository's own provider storage. They ride BESIDE the scope-verified notes — never
    // replacing them — and carry no `agent_memory.scope_verified` block, so they can never be
    // mistaken for a human quotation.
    const nativeRow = (id, { source = 'claude-memory', project = 'ns-mine', extraction = 'memory-file', status = 'active', object = 'zebra stripes scoped recall' } = {}) => {
      db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES (?, 'preference', 'Owner', 'recall', ?, 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', ?, ?, ?)`)
        .run(id, object, status, extraction, JSON.stringify({ source, source_project: project, source_id: `${project}/${id}.md`, type: 'feedback' }));
    };
    const NATIVE = {
      session_id: 'S1',
      repository_id: 'R1',
      native_memory: {
        version: 1,
        bindings: [
          { source: 'claude-memory', project: 'ns-mine', namespaces: ['ns-mine'], repository_id: 'R1', project_paths: ['/repo/app'], roots: ['/home/u/.claude'] },
          { source: 'codex-memory', repository_id: 'R1', project_paths: ['/repo/app'], roots: ['/home/u/.codex'] },
        ],
      },
    };

    it('a native binding admits this repository documents and leaves the verified notes untouched', async () => {
      stubEmbeddings({ available: false });
      seed('s-session', { scope: { kind: 'session', id: 'S1' } });
      seed('s-repo', { scope: { kind: 'repository', id: 'R1' } });
      seed('s-global', { scope: { kind: 'global', id: 'owner' } });
      nativeRow('n-claude'); // the namespace this repository proved
      nativeRow('n-codex', { source: 'codex-memory', project: '/repo/app' }); // the exact project path this repository proved
      nativeRow('n-foreign-ns', { source: 'claude-memory', project: 'ns-other' }); // another repository's namespace
      nativeRow('n-foreign-path', { source: 'codex-memory', project: '/repo/elsewhere' });
      nativeRow('n-wrong-source', { source: 'claude-memory', project: '/repo/app' }); // path is a Codex locator, not a Claude namespace
      nativeRow('n-not-memory-file', { extraction: 'agent-memory' }); // only the native importer's own rows qualify
      nativeRow('n-retracted', { status: 'retracted' });

      // The three canonical notes are still ALL returned with a native binding present — the pre-native-binding
      // predicate is an OR-alternatives group, never a conjunction with the native branch.
      assert.deepEqual(await ids({ memoryScope: NATIVE }),
        ['n-claude', 'n-codex', 's-global', 's-repo', 's-session']);
      // Without the native binding the canonical answer is byte-for-byte the pre-native-binding one.
      assert.deepEqual(await ids({ memoryScope: SCOPED }), ['s-global', 's-repo', 's-session']);
      // A native document is never reachable WITHOUT a binding: it is not global scope.
      assert.equal((await ids({ memoryScope: { session_id: 'S1' } })).includes('n-claude'), false);
    });

    it('the SQL scope filter and its JS twin agree row-for-row over the same bindings', async () => {
      stubEmbeddings({ vectorFor: () => [1, 0, 0] });
      seed('s-session', { scope: { kind: 'session', id: 'S1' } });                 // lexical leg: eligible
      nativeRow('n-claude');                                                       // lexical leg: eligible
      seed('x-legacy', { metadata: null, object: 'qqq vector only' });             // vector leg: ineligible
      nativeRow('x-foreign-vector', { project: 'ns-other', object: 'qqq vector only' }); // vector leg: ineligible
      nativeRow('x-foreign-lexical', { project: 'ns-other' });                    // lexical leg: matches the query, INELIGIBLE by scope

      // Drive the vector leg with EVERY active row; it is filtered in JS by _rowEligibleForScope.
      seed('x-legacy-policy', {
        metadata: verified({ kind: 'session', id: 'S1' }, { policy_version: 2 }), object: 'qqq vector only',
      });
      const every = db.prepare("SELECT * FROM knowledge WHERE status = 'active'").all();
      embeddings.searchSimilarKnowledge = () => every.map((r) => ({ ...r, distance: 0.01 }));
      const rows = await ids({ memoryScope: NATIVE });
      // Both ineligible rows are dropped exactly once each — by the SQL branch on the lexical leg and
      // by the JS twin on the vector leg — so the row sets cannot disagree.
      assert.deepEqual(rows, ['n-claude', 's-session']);
    });

    // Integration: the caller's trusted identity carries TWO repository axes and
    // the SQL predicate plus its JS twin must admit EXACTLY those two — no alias, no path prefix, no
    // union with anything else.
    it('the SQL scope filter and its JS twin admit exactly the proved portable + local repository ids', async () => {
      stubEmbeddings({ available: false });
      const PORTABLE = 'memory-repository:v1:portable';
      const dual = { session_id: 'S1', repository_id: 'R1', memory_repository_id: PORTABLE };
      seed('s-portable', { scope: { kind: 'repository', id: PORTABLE } });
      seed('s-local', { scope: { kind: 'repository', id: 'R1' } });
      seed('s-other-repo', { scope: { kind: 'repository', id: 'R2' } });
      // A near-miss of the portable id: a PREFIX is not the id.
      seed('s-prefix', { scope: { kind: 'repository', id: `${PORTABLE}-x` } });
      // The two legs must agree row-for-row over the same scope object.
      const { buildScopeFilterSql, rowEligibleForScope } = require('../brain/knowledge-search');
      const scopeFilter = buildScopeFilterSql(dual);
      assert.equal((scopeFilter.sql.match(/IN \(\?,\?\)/g) || []).length, 1, 'ONE pre-LIMIT branch, two bound ids');
      assert.equal(scopeFilter.sql.includes('LIKE'), false, 'an exact membership test, never a prefix match');
      assert.deepEqual(scopeFilter.params.slice(-3, -1), [PORTABLE, 'R1'], 'portable first, local second, both bound');
      // The stamped-replica branch (emitted only for a caller with a portable id)
      // binds that id once more, LAST — so the membership pair above stays second-to-last and the
      // placeholder order still matches the SQL branch order exactly.
      assert.equal(scopeFilter.params[scopeFilter.params.length - 1], PORTABLE,
        'the stamped branch binds the caller portable id once, last');
      assert.deepEqual(await ids({ memoryScope: dual }), ['s-local', 's-portable']);
      // ...and the JS twin makes the same call for the SAME rows (the vector leg's defensive filter).
      const every = db.prepare("SELECT * FROM knowledge WHERE status = 'active'").all();
      assert.deepEqual(every.filter((row) => rowEligibleForScope(row, dual)).map((row) => row.id).sort(),
        ['s-local', 's-portable']);
      // Dropping EITHER axis narrows the set — neither is an alias of the other.
      assert.deepEqual(await ids({ memoryScope: { session_id: 'S1', repository_id: 'R1' } }), ['s-local']);
      assert.deepEqual(await ids({ memoryScope: { session_id: 'S1', memory_repository_id: PORTABLE } }), ['s-portable']);
    });

    it('ineligible native rows cannot saturate the window and hide this repository documents', async () => {
      stubEmbeddings({ available: false });
      for (let i = 0; i < 60; i++) {
        nativeRow(`nn-filler-${i}`, { source: 'claude-memory', project: 'ns-unrelated', object: `zebra stripes filler ${i}` });
        seed(`filler-${i}`, { metadata: null, object: `zebra stripes filler ${i}`, predicate: `filler${i}` });
      }
      nativeRow('nn-target', { object: 'zebra stripes scoped recall' });
      const rows = await brain.searchKnowledge({ query: QUERY, memoryScope: NATIVE, limit: 5 });
      assert.deepEqual(rows.map((r) => r.id), ['nn-target']);
    });

    // A row that DECLARES itself a statically truncated import is not a
    // candidate at all — the SQL native branch excludes it BEFORE the lexical LIMIT, and the defensive
    // JS twin makes the same call — so it can neither consume a window slot nor hide this repository's
    // real notes below it. The runtime file/hash proof is unchanged: this is the same decision, one
    // stage earlier.
    it('a statically truncated native document is excluded before the LIMIT, and the JS twin agrees', async () => {
      stubEmbeddings({ available: false });
      const { buildScopeFilterSql, rowEligibleForScope } = require('../brain/knowledge-search');
      const setFlag = (id, value) => {
        const meta = JSON.parse(db.prepare('SELECT metadata_json AS m FROM knowledge WHERE id = ?').get(id).m);
        meta.body_truncated = value;
        db.prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?').run(JSON.stringify(meta), id);
      };
      seed('s-pref', { scope: { kind: 'session', id: 'S1' } });
      nativeRow('n-ok');
      nativeRow('n-truncated');
      nativeRow('n-numeric-flag');
      setFlag('n-truncated', true);
      setFlag('n-numeric-flag', 1); // a non-boolean value is not a truncated DECLARATION

      assert.deepEqual(await ids({ memoryScope: NATIVE }), ['n-numeric-flag', 'n-ok', 's-pref']);
      // The defensive JS twin agrees row-for-row with the SQL branch over every active row, so the two
      // legs cannot drift apart on the same declaration.
      const scope = buildScopeFilterSql(NATIVE);
      const sqlKept = db.prepare(`SELECT k.* FROM knowledge k WHERE k.status = 'active'${scope.sql}`)
        .all(...scope.params).map((r) => r.id).sort();
      const jsKept = db.prepare("SELECT * FROM knowledge WHERE status = 'active'").all()
        .filter((row) => rowEligibleForScope(row, NATIVE)).map((r) => r.id).sort();
      assert.deepEqual(jsKept, sqlKept);
      assert.deepEqual(jsKept, ['n-numeric-flag', 'n-ok', 's-pref']);
      // A wall of declared-truncated rows cannot saturate the window and hide the real preference.
      for (let i = 0; i < 60; i += 1) {
        nativeRow(`nt-${i}`);
        setFlag(`nt-${i}`, true);
      }
      assert.deepEqual(await ids({ memoryScope: NATIVE }), ['n-numeric-flag', 'n-ok', 's-pref']);
    });
  });
  // ── shared-agent-memory: deterministic integration replay over the independent histories ────────
  // The WHOLE replay responsibility now lives in its own helper module (cohesive extraction).
  // This file owns the runner wiring (its real temp-brain `cloneDb`, `brain`,
  // `stubEmbeddings` and before/after/beforeEach hooks) and registers the contracts ONCE — no new
  // `.test.js` entry, and the test bodies/inputs are preserved by the move.
  require('./helpers/agent-memory-history-replay-contracts').registerAgentMemoryHistoryReplayContracts({
    describe, it, assert, brain, getDb: () => db, stubEmbeddings, harnessRel: HARNESS_REL,
  });
});
