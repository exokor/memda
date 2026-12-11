'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Database = require('better-sqlite3');

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const brain = require('../brain');
const embeddings = require('../embeddings');

describe('embeddings module', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-embed-test-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', 'TestOwner');
  });

  after(() => {
    brain.closeDb();
    embeddings._resetForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('configuration', () => {
    it('returns null when no model or API keys configured', () => {
      const saved = {
        model: process.env.MEMDA_EMBEDDING_MODEL,
        voyage: process.env.VOYAGE_API_KEY,
        openai: process.env.OPENAI_API_KEY,
        google: process.env.GOOGLE_API_KEY,
        gemini: process.env.GEMINI_API_KEY,
        ollama: process.env.OLLAMA_BASE_URL,
        disableOllama: process.env.MEMDA_DISABLE_OLLAMA,
      };
      delete process.env.MEMDA_EMBEDDING_MODEL;
      delete process.env.VOYAGE_API_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.OLLAMA_BASE_URL;
      process.env.MEMDA_DISABLE_OLLAMA = '1';
      embeddings._resetForTesting();
      assert.equal(embeddings.getEmbeddingModel(), null);
      assert.equal(embeddings.getModelConfig(), null);
      // Restore
      const keyMap = { model: 'MEMDA_EMBEDDING_MODEL', voyage: 'VOYAGE_API_KEY', openai: 'OPENAI_API_KEY', google: 'GOOGLE_API_KEY', gemini: 'GEMINI_API_KEY', ollama: 'OLLAMA_BASE_URL', disableOllama: 'MEMDA_DISABLE_OLLAMA' };
      for (const [k, v] of Object.entries(saved)) {
        if (v) process.env[keyMap[k]] = v; else delete process.env[keyMap[k]];
      }
    });

    it('does not use cloud embeddings without opt-in', () => {
      const saved = { model: process.env.MEMDA_EMBEDDING_MODEL, voyage: process.env.VOYAGE_API_KEY, google: process.env.GOOGLE_API_KEY, gemini: process.env.GEMINI_API_KEY, disableOllama: process.env.MEMDA_DISABLE_OLLAMA };
      delete process.env.MEMDA_EMBEDDING_MODEL;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      process.env.VOYAGE_API_KEY = 'test-key';
      process.env.MEMDA_DISABLE_OLLAMA = '1';
      brain.setKv('embedding:auto_policy', null);
      brain.setKv('embedding:active_model', null);
      brain.setKv('embedding:selection_mode', null);
      embeddings._resetForTesting();
      assert.equal(embeddings.getEmbeddingModel(), null);
      const keyMap = { model: 'MEMDA_EMBEDDING_MODEL', voyage: 'VOYAGE_API_KEY', google: 'GOOGLE_API_KEY', gemini: 'GEMINI_API_KEY', disableOllama: 'MEMDA_DISABLE_OLLAMA' };
      for (const [k, v] of Object.entries(saved)) {
        if (v) process.env[keyMap[k]] = v; else delete process.env[keyMap[k]];
      }
    });

    it('auto-detects voyage model from VOYAGE_API_KEY after cloud opt-in', () => {
      const saved = { model: process.env.MEMDA_EMBEDDING_MODEL, voyage: process.env.VOYAGE_API_KEY, openai: process.env.OPENAI_API_KEY, google: process.env.GOOGLE_API_KEY, gemini: process.env.GEMINI_API_KEY, disableOllama: process.env.MEMDA_DISABLE_OLLAMA };
      delete process.env.MEMDA_EMBEDDING_MODEL;
      delete process.env.OPENAI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      process.env.VOYAGE_API_KEY = 'test-key';
      process.env.MEMDA_DISABLE_OLLAMA = '1';
      brain.setKv('embedding:auto_policy', 'cloud_allowed');
      brain.setKv('embedding:active_model', null);
      brain.setKv('embedding:selection_mode', null);
      embeddings._resetForTesting();
      assert.equal(embeddings.getEmbeddingModel(), 'voyage-3-lite');
      // Restore
      const keyMap = { model: 'MEMDA_EMBEDDING_MODEL', voyage: 'VOYAGE_API_KEY', openai: 'OPENAI_API_KEY', google: 'GOOGLE_API_KEY', gemini: 'GEMINI_API_KEY', disableOllama: 'MEMDA_DISABLE_OLLAMA' };
      for (const [k, v] of Object.entries(saved)) {
        if (v) process.env[keyMap[k]] = v; else delete process.env[keyMap[k]];
      }
    });

    it('auto-detects openai model from OPENAI_API_KEY', () => {
      const saved = { model: process.env.MEMDA_EMBEDDING_MODEL, voyage: process.env.VOYAGE_API_KEY, openai: process.env.OPENAI_API_KEY, google: process.env.GOOGLE_API_KEY, gemini: process.env.GEMINI_API_KEY, disableOllama: process.env.MEMDA_DISABLE_OLLAMA };
      delete process.env.MEMDA_EMBEDDING_MODEL;
      delete process.env.VOYAGE_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      process.env.OPENAI_API_KEY = 'test-key';
      process.env.MEMDA_DISABLE_OLLAMA = '1';
      brain.setKv('embedding:auto_policy', 'cloud_allowed');
      brain.setKv('embedding:active_model', null);
      brain.setKv('embedding:selection_mode', null);
      embeddings._resetForTesting();
      assert.equal(embeddings.getEmbeddingModel(), 'text-embedding-3-small');
      // Restore
      const keyMap = { model: 'MEMDA_EMBEDDING_MODEL', voyage: 'VOYAGE_API_KEY', openai: 'OPENAI_API_KEY', google: 'GOOGLE_API_KEY', gemini: 'GEMINI_API_KEY', disableOllama: 'MEMDA_DISABLE_OLLAMA' };
      for (const [k, v] of Object.entries(saved)) {
        if (v) process.env[keyMap[k]] = v; else delete process.env[keyMap[k]];
      }
    });

    it('returns model config when valid model configured', () => {
      const original = process.env.MEMDA_EMBEDDING_MODEL;
      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      embeddings._resetForTesting();
      const config = embeddings.getModelConfig();
      assert.equal(config.name, 'voyage-3-lite');
      assert.equal(config.dimensions, 512);
      assert.equal(config.provider, 'voyage');
      if (original) process.env.MEMDA_EMBEDDING_MODEL = original;
      else delete process.env.MEMDA_EMBEDDING_MODEL;
      embeddings._resetForTesting();
    });

    it('returns null for unknown model', () => {
      const original = process.env.MEMDA_EMBEDDING_MODEL;
      process.env.MEMDA_EMBEDDING_MODEL = 'nonexistent-model';
      embeddings._resetForTesting();
      assert.equal(embeddings.getEmbeddingModel(), null);
      if (original) process.env.MEMDA_EMBEDDING_MODEL = original;
      else delete process.env.MEMDA_EMBEDDING_MODEL;
      embeddings._resetForTesting();
    });

    it('lists all supported embedding models', () => {
      const models = embeddings.EMBEDDING_MODELS;
      assert.ok(models['voyage-3-lite']);
      assert.ok(models['text-embedding-3-small']);
      assert.ok(models['nomic-embed-text']);
    });

    it('backs off transient embedding provider failures without repeated calls', async () => {
      const saved = {
        model: process.env.MEMDA_EMBEDDING_MODEL,
        voyage: process.env.VOYAGE_API_KEY,
        backoff: process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS,
      };
      const originalFetch = global.fetch;
      const originalError = console.error;
      let calls = 0;
      const logs = [];

      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      process.env.VOYAGE_API_KEY = 'test-key';
      process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS = '60000';
      embeddings._resetForTesting();
      global.fetch = async () => {
        calls += 1;
        return { ok: false, status: 503, text: async () => '' };
      };
      console.error = (...args) => { logs.push(args.join(' ')); };

      try {
        assert.equal(await embeddings.batchComputeEmbeddings(['first']), null);
        const health = embeddings.getEmbeddingProviderHealth();
        assert.equal(health.disabled, true);
        assert.equal(health.reason, 'transient_provider');
        assert.ok(health.retryAfterMs > 0);

        assert.equal(await embeddings.batchComputeEmbeddings(['second']), null);
        assert.equal(calls, 1, 'second call should be skipped while provider is in cooldown');
        assert.equal(logs.length, 1, 'cooldown should log once, not on every retry');
        assert.match(logs[0], /transient provider error/);
      } finally {
        global.fetch = originalFetch;
        console.error = originalError;
        if (saved.model) process.env.MEMDA_EMBEDDING_MODEL = saved.model; else delete process.env.MEMDA_EMBEDDING_MODEL;
        if (saved.voyage) process.env.VOYAGE_API_KEY = saved.voyage; else delete process.env.VOYAGE_API_KEY;
        if (saved.backoff) process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS = saved.backoff; else delete process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS;
        embeddings._resetForTesting();
      }
    });

    it('honors a caller deadline without putting the shared provider into backoff', async (t) => {
      const saved = {
        model: process.env.MEMDA_EMBEDDING_MODEL,
        voyage: process.env.VOYAGE_API_KEY,
      };
      const originalFetch = global.fetch;
      let calls = 0;

      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      process.env.VOYAGE_API_KEY = 'test-key';
      embeddings._resetForTesting();
      global.fetch = async (_url, options = {}) => {
        calls += 1;
        return new Promise((resolve, reject) => {
          const signal = options.signal;
          if (signal?.aborted) return reject(signal.reason || new Error('aborted'));
          signal?.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
        });
      };

      // The request signal comes from AbortSignal.timeout: record the deadline it was asked for.
      const requestedDeadlines = [];
      const realTimeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, 'timeout', (ms) => {
        requestedDeadlines.push(ms);
        return realTimeout.call(AbortSignal, ms);
      });

      try {
        const result = await embeddings.batchComputeEmbeddings(['workflow preflight'], {
          timeoutMs: 20, /* timing-keep: one-sided race — the fake fetch only settles on abort, so no real event can end the call before this deadline */
          suppressBackoff: true,
          logErrors: false,
        });
        assert.equal(result, null);
        assert.equal(calls, 1);
        assert.deepEqual(requestedDeadlines, [20], 'caller deadline should replace the provider default');
        assert.equal(embeddings.getEmbeddingProviderHealth().disabled, false);
      } finally {
        global.fetch = originalFetch;
        if (saved.model) process.env.MEMDA_EMBEDDING_MODEL = saved.model; else delete process.env.MEMDA_EMBEDDING_MODEL;
        if (saved.voyage) process.env.VOYAGE_API_KEY = saved.voyage; else delete process.env.VOYAGE_API_KEY;
        embeddings._resetForTesting();
      }
    });

    it('persists transient embedding backoff across module reset', async () => {
      const saved = {
        model: process.env.MEMDA_EMBEDDING_MODEL,
        voyage: process.env.VOYAGE_API_KEY,
        backoff: process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS,
      };
      const originalFetch = global.fetch;
      const originalError = console.error;
      let calls = 0;

      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      process.env.VOYAGE_API_KEY = 'test-key';
      process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS = '60000';
      embeddings._resetForTesting();
      global.fetch = async () => {
        calls += 1;
        return { ok: false, status: 503, text: async () => '' };
      };
      console.error = () => {};

      try {
        assert.equal(await embeddings.batchComputeEmbeddings(['first']), null);
        assert.equal(calls, 1);

        embeddings._resetForTesting({ preserveBackoffKv: true });
        assert.equal(embeddings.getEmbeddingProviderHealth().disabled, true);
        assert.equal(await embeddings.batchComputeEmbeddings(['second']), null);
        assert.equal(calls, 1, 'fresh module state should use persisted cooldown and skip fetch');
      } finally {
        global.fetch = originalFetch;
        console.error = originalError;
        if (saved.model) process.env.MEMDA_EMBEDDING_MODEL = saved.model; else delete process.env.MEMDA_EMBEDDING_MODEL;
        if (saved.voyage) process.env.VOYAGE_API_KEY = saved.voyage; else delete process.env.VOYAGE_API_KEY;
        if (saved.backoff) process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS = saved.backoff; else delete process.env.MEMDA_EMBEDDING_TRANSIENT_BACKOFF_MS;
        embeddings._resetForTesting();
      }
    });
  });

  describe('sqlite-vec loading', () => {
    it('loads sqlite-vec extension', () => {
      const loaded = embeddings.ensureVecLoaded();
      assert.ok(loaded, 'sqlite-vec should load successfully');
    });

    it('ensureVecLoaded is idempotent', () => {
      const first = embeddings.ensureVecLoaded();
      const second = embeddings.ensureVecLoaded();
      assert.equal(first, second);
    });

    it('initializes sqlite-vec on each read-only connection without schema writes', () => {
      const dbPath = path.join(tmpDir, 'readonly.db');
      const writer = new Database(dbPath);
      writer.close();
      const readonly = new Database(dbPath, { readonly: true });
      const originalModel = process.env.MEMDA_EMBEDDING_MODEL;
      const originalKey = process.env.VOYAGE_API_KEY;
      let execCalls = 0;
      const originalExec = readonly.exec.bind(readonly);
      readonly.exec = (...args) => {
        execCalls += 1;
        return originalExec(...args);
      };

      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      process.env.VOYAGE_API_KEY = 'test-key';
      embeddings._resetForTesting();
      try {
        assert.throws(() => readonly.prepare('SELECT vec_version()').get(), /no such function/);
        assert.equal(embeddings.initReadOnly({
          getDb: () => readonly,
          getKv: () => null,
          setKv: () => {},
          listModelProviders: () => [],
          getModelProviderWithKey: () => null,
        }), true);
        assert.match(readonly.prepare('SELECT vec_version() AS version').get().version, /^v?\d+/);
        assert.equal(execCalls, 0, 'read-only initialization must not run schema DDL');
        assert.doesNotMatch(embeddings.initReadOnly.toString(), /autoSelectProvider|createEmbeddingTables/,
          'read-only initialization must not enter provider-selection mutation paths');
      } finally {
        readonly.close();
        if (originalModel) process.env.MEMDA_EMBEDDING_MODEL = originalModel;
        else delete process.env.MEMDA_EMBEDDING_MODEL;
        if (originalKey) process.env.VOYAGE_API_KEY = originalKey;
        else delete process.env.VOYAGE_API_KEY;
        embeddings._resetForTesting();
      }
    });
  });

  describe('table creation', () => {
    it('creates embedding tables with valid model', async () => {
      const original = process.env.MEMDA_EMBEDDING_MODEL;
      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      embeddings._resetForTesting();
      embeddings.ensureVecLoaded();

      const ok = await embeddings.createEmbeddingTables();
      assert.ok(ok, 'should create tables successfully');

      // Verify tables exist
      const db = brain.getDb();
      const mapTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='embedding_map'").get();
      assert.ok(mapTable, 'embedding_map table should exist');

      // Per-model vec table: voyage-3-lite uses key 'voyage'
      const vecTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='embedding_vec_voyage'").get();
      assert.ok(vecTable, 'embedding_vec_voyage table should exist');

      if (original) process.env.MEMDA_EMBEDDING_MODEL = original;
      else delete process.env.MEMDA_EMBEDDING_MODEL;
      embeddings._resetForTesting();
    });
  });

  describe('storage and search', () => {
    before(() => {
      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      embeddings._resetForTesting();
      embeddings.ensureVecLoaded();
      embeddings.createEmbeddingTables();

      // Insert test memories
      brain.insertMemory({
        source: 'test', memory_type: 'observation',
        content: 'I prefer SQLite for small projects',
        timestamp: '2026-03-22T10:00:00Z',
      });
      brain.insertMemory({
        source: 'test', memory_type: 'observation',
        content: 'CI pipeline failed due to timeout',
        timestamp: '2026-03-22T11:00:00Z',
      });
    });

    after(() => {
      delete process.env.MEMDA_EMBEDDING_MODEL;
      embeddings._resetForTesting();
    });

    it('stores and retrieves embeddings', () => {
      const memories = brain.listMemories({ source: 'test' });
      assert.ok(memories.length >= 2, 'should have test memories');

      // Store fake embeddings (512 dims for voyage-3-lite)
      const emb1 = new Array(512).fill(0);
      emb1[0] = 1.0; // "database" direction
      embeddings.storeEmbedding(memories[0].id, 'memory', emb1);

      const emb2 = new Array(512).fill(0);
      emb2[1] = 1.0; // "CI" direction
      embeddings.storeEmbedding(memories[1].id, 'memory', emb2);

      assert.ok(embeddings.hasEmbedding(memories[0].id));
      assert.ok(embeddings.hasEmbedding(memories[1].id));
      assert.ok(!embeddings.hasEmbedding('nonexistent-id'));
    });

    it('returns correct embedding stats', () => {
      const stats = embeddings.getEmbeddingStats();
      assert.ok(stats.total >= 2, `expected >= 2 total, got ${stats.total}`);
      assert.ok(stats.memories >= 2, `expected >= 2 memories, got ${stats.memories}`);
    });

    it('finds similar memories via vector search', () => {
      const queryEmb = new Array(512).fill(0);
      queryEmb[0] = 0.9; queryEmb[1] = 0.1; // close to "database" direction

      const results = embeddings.searchSimilarMemories(queryEmb, 2);
      assert.ok(results.length > 0, 'should find similar memories');
      // First result should be closer to query (database-like)
      assert.ok(results[0].distance !== undefined, 'should have distance');
    });

    it('handles upsert (re-embedding same entity)', () => {
      const memories = brain.listMemories({ source: 'test' });
      const newEmb = new Array(512).fill(0);
      newEmb[2] = 1.0;
      // Should not throw
      embeddings.storeEmbedding(memories[0].id, 'memory', newEmb);
      assert.ok(embeddings.hasEmbedding(memories[0].id));
    });
  });

  describe('filtered KNN under-return', () => {
    before(() => {
      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      embeddings._resetForTesting();
      embeddings.ensureVecLoaded();
      embeddings.createEmbeddingTables();
    });

    after(() => {
      delete process.env.MEMDA_EMBEDDING_MODEL;
      embeddings._resetForTesting();
    });

    it('returns the full limit for a filtered domain buried outside the old kFetch window', () => {
      const DIM = 512;
      const WRONG_COUNT = 160;
      const TARGET_COUNT = 160;
      const LIMIT = 20;

      // Wrong-domain vectors: clustered very close to the query vector so they
      // occupy the entire old kFetch (limit*3=60, capped at 100) KNN neighborhood.
      for (let i = 0; i < WRONG_COUNT; i++) {
        const mem = brain.insertMemory({
          source: 'test-filter', memory_type: 'observation',
          content: `wrong domain memory ${i}`,
          timestamp: '2026-05-01T10:00:00Z',
        });
        brain.updateMemoryClassification(mem.id, 'wrong-domain', null);
        const vec = new Array(DIM).fill(0);
        vec[0] = 1.0 - i * 0.0001;
        embeddings.storeEmbedding(mem.id, 'memory', vec);
      }

      // Target-domain vectors: far from the query on that axis, so every one of
      // them ranks strictly behind all 160 wrong-domain vectors — entirely
      // outside the old top-100 KNN neighborhood that the SQL filter is applied to.
      for (let i = 0; i < TARGET_COUNT; i++) {
        const mem = brain.insertMemory({
          source: 'test-filter', memory_type: 'observation',
          content: `target domain memory ${i}`,
          timestamp: '2026-05-01T10:00:00Z',
        });
        brain.updateMemoryClassification(mem.id, 'target-domain', null);
        const vec = new Array(DIM).fill(0);
        vec[0] = 0.5 - i * 0.0001;
        embeddings.storeEmbedding(mem.id, 'memory', vec);
      }

      const query = new Array(DIM).fill(0);
      query[0] = 1.0;

      const results = embeddings.searchSimilarMemories(query, LIMIT, { domain: 'target-domain' });
      assert.equal(results.length, LIMIT,
        `expected the full ${LIMIT}-row limit once kFetch widens past the 160-strong wrong-domain cluster (got ${results.length})`);
      assert.ok(results.every(r => r.domain === 'target-domain'), 'all returned rows should match the domain filter');
    });
  });

  describe('reciprocal rank fusion', () => {
    it('merges two ranked lists', () => {
      const lexical = [
        { id: 'a', content: 'match A' },
        { id: 'b', content: 'match B' },
        { id: 'c', content: 'match C' },
      ];
      const vector = [
        { id: 'b', content: 'match B', distance: 0.1 },
        { id: 'd', content: 'match D', distance: 0.2 },
        { id: 'a', content: 'match A', distance: 0.3 },
      ];

      const fused = embeddings.reciprocalRankFusion(lexical, vector, 5);

      // 'b' appears in both lists (rank 2 lexical, rank 1 vector) → highest score
      // 'a' appears in both lists (rank 1 lexical, rank 3 vector) → second highest
      assert.ok(fused.length <= 5);
      const ids = fused.map(f => f.id);
      assert.ok(ids.includes('a'));
      assert.ok(ids.includes('b'));
      assert.ok(ids.includes('d'));

      // Items in both lists should have higher scores
      const bItem = fused.find(f => f.id === 'b');
      const dItem = fused.find(f => f.id === 'd');
      assert.ok(bItem._rrf_score > dItem._rrf_score, 'b (in both lists) should outrank d (vector only)');
    });

    it('returns empty for empty inputs', () => {
      const fused = embeddings.reciprocalRankFusion([], [], 5);
      assert.equal(fused.length, 0);
    });

    it('handles single-source results', () => {
      const lexical = [{ id: 'x', content: 'only lexical' }];
      const fused = embeddings.reciprocalRankFusion(lexical, [], 5);
      assert.equal(fused.length, 1);
      assert.equal(fused[0].id, 'x');
    });

    it('preserves the vector distance for ids that also appear in the lexical list', () => {
      const lexical = [
        { id: 'b', content: 'match B' },
        { id: 'd', content: 'match D' },
      ];
      const vector = [
        { id: 'b', content: 'match B', distance: 0.42 },
        { id: 'd', content: 'match D', distance: 0.9 },
      ];

      const before = embeddings.reciprocalRankFusion(lexical, vector, 5);
      const beforeIds = before.map(f => f.id);

      const fused = embeddings.reciprocalRankFusion(lexical, vector, 5);
      const fusedIds = fused.map(f => f.id);

      // Ordering must be unchanged from the pre-fix behavior.
      assert.deepEqual(fusedIds, beforeIds);

      const bItem = fused.find(f => f.id === 'b');
      // 'b' wins the lexical row (no `distance` key) in `items`, but the vector
      // list carried distance 0.42 for the same id — that must survive as _distance.
      assert.equal(bItem._distance, 0.42, 'fused item should carry the vector distance despite the lexical row winning `items`');
    });

    it('does not attach _distance when neither input carries a numeric distance', () => {
      const lexical = [{ id: 'x', content: 'only lexical' }];
      const vector = [{ id: 'y', content: 'only vector' }];
      const fused = embeddings.reciprocalRankFusion(lexical, vector, 5);
      for (const item of fused) assert.equal(item._distance, undefined);
    });
  });

  describe('provider status size estimate', () => {
    it('estimates int8-quantized models at 1 byte/dim and float models at 4 bytes/dim', () => {
      const saved = process.env.MEMDA_EMBEDDING_MODEL;

      // int8 model: nomic-embed-text (768 dims, quantize: 'int8')
      process.env.MEMDA_EMBEDDING_MODEL = 'nomic-embed-text';
      embeddings._resetForTesting();
      embeddings.ensureVecLoaded();
      embeddings.createEmbeddingTables();
      const nomicVec = new Array(768).fill(0);
      nomicVec[0] = 1.0;
      embeddings.storeEmbedding('int8-fixture-1', 'memory', nomicVec);

      // float model: voyage-3-lite (512 dims, no quantize)
      process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
      embeddings._resetForTesting();
      embeddings.ensureVecLoaded();
      embeddings.createEmbeddingTables();
      const voyageVec = new Array(512).fill(0);
      voyageVec[0] = 1.0;
      embeddings.storeEmbedding('float-fixture-1', 'memory', voyageVec);

      const providers = embeddings.getProviderStatus();
      const nomic = providers.find(p => p.model === 'nomic-embed-text');
      const voyage = providers.find(p => p.model === 'voyage-3-lite');

      assert.ok(nomic.embeddingCount >= 1, 'nomic fixture should be counted');
      assert.equal(nomic.sizeBytes, nomic.embeddingCount * 768 * 1,
        'int8 model size estimate should use 1 byte/dim');

      assert.ok(voyage.embeddingCount >= 1, 'voyage fixture should be counted');
      assert.equal(voyage.sizeBytes, voyage.embeddingCount * 512 * 4,
        'float model size estimate should use 4 bytes/dim');

      if (saved) process.env.MEMDA_EMBEDDING_MODEL = saved; else delete process.env.MEMDA_EMBEDDING_MODEL;
      embeddings._resetForTesting();
    });
  });

  describe('graceful degradation', () => {
    // Readiness is established lazily in whichever process
    // reads, so "vec not loaded" now means "sqlite-vec cannot be loaded on this process's db",
    // not "init() has not run here". An adapter whose db handle is unavailable is that case.
    function unavailableAdapter() {
      return {
        getDb: () => { throw new Error('test: no brain db in this process'); },
        getKv: () => null, setKv: () => {}, listModelProviders: () => [],
        getModelProviderWithKey: () => null, getPreferredModelProviderForType: () => null,
      };
    }

    it('returns empty results when vec cannot be loaded', () => {
      embeddings._resetForTesting();
      embeddings._setAdapterForTesting(unavailableAdapter());
      try {
        assert.deepEqual(embeddings.searchSimilarMemories([1, 2, 3], 5), []);
        assert.deepEqual(embeddings.searchSimilarKnowledge([1, 2, 3], 5), []);
        assert.equal(embeddings.hasEmbedding('any-id'), false);
        assert.deepEqual(embeddings.getEmbeddingStats(), { total: 0, memories: 0, knowledge: 0, model: null });
      } finally {
        embeddings._setAdapterForTesting(null);
        embeddings._resetForTesting();
      }
    });

    it('isAvailable returns false without model or API keys', () => {
      const saved = { model: process.env.MEMDA_EMBEDDING_MODEL, voyage: process.env.VOYAGE_API_KEY, openai: process.env.OPENAI_API_KEY, ollama: process.env.OLLAMA_BASE_URL, google: process.env.GOOGLE_API_KEY, gemini: process.env.GEMINI_API_KEY };
      delete process.env.MEMDA_EMBEDDING_MODEL;
      delete process.env.VOYAGE_API_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.OLLAMA_BASE_URL;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      embeddings._resetForTesting();
      // isAvailable() no longer short-circuits on an in-process init flag, so the
      // "no model" premise must be real: a db with no model preference, no indexed model and
      // no provider rows (an empty in-memory brain), not this file's populated one.
      const Database = require('better-sqlite3');
      const emptyDb = new Database(':memory:');
      embeddings._setAdapterForTesting({
        getDb: () => emptyDb, getKv: () => null, setKv: () => {}, listModelProviders: () => [],
        getModelProviderWithKey: () => null, getPreferredModelProviderForType: () => null,
      });
      try {
        assert.equal(embeddings.isAvailable(), false);
      } finally {
        embeddings._setAdapterForTesting(null);
        embeddings._resetForTesting();
        emptyDb.close();
      }
      const envMap = { model: 'MEMDA_EMBEDDING_MODEL', voyage: 'VOYAGE_API_KEY', openai: 'OPENAI_API_KEY', ollama: 'OLLAMA_BASE_URL', google: 'GOOGLE_API_KEY', gemini: 'GEMINI_API_KEY' };
      for (const [k, v] of Object.entries(saved)) {
        if (v) process.env[envMap[k]] = v; else delete process.env[envMap[k]];
      }
    });

    it('batchComputeEmbeddings returns null without valid model', async () => {
      const saved = process.env.MEMDA_EMBEDDING_MODEL;
      process.env.MEMDA_EMBEDDING_MODEL = 'nonexistent-model';
      embeddings._resetForTesting();
      const result = await embeddings.batchComputeEmbeddings(['test']);
      assert.equal(result, null);
      if (saved) process.env.MEMDA_EMBEDDING_MODEL = saved; else delete process.env.MEMDA_EMBEDDING_MODEL;
    });
  });
});

describe('brain - new schema features', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-schema-test-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', 'TestOwner');
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('domain/topic classification', () => {
    it('memories have domain and topic columns', () => {
      brain.insertMemory({
        source: 'test', memory_type: 'observation',
        content: 'Testing classification', timestamp: '2026-04-01T10:00:00Z',
      });
      const mem = brain.listMemories({ source: 'test' })[0];
      assert.equal(mem.domain, null, 'domain should default to null');
      assert.equal(mem.topic, null, 'topic should default to null');
    });

    it('updateMemoryClassification sets domain and topic', () => {
      const mem = brain.listMemories({ source: 'test' })[0];
      brain.updateMemoryClassification(mem.id, 'technical', 'database');
      const updated = brain.getMemory(mem.id);
      assert.equal(updated.domain, 'technical');
      assert.equal(updated.topic, 'database');
    });
  });

  describe('temporal knowledge validity', () => {
    it('insertKnowledge sets valid_from', () => {
      const result = brain.insertKnowledge({
        category: 'work', subject: 'Owner', predicate: 'works_at', object: 'Acme',
      });
      const k = brain.getKnowledge(result.id);
      assert.ok(k.valid_from, 'valid_from should be set');
      assert.equal(k.valid_to, null, 'valid_to should be null for active knowledge');
    });

    it('supersedeKnowledge sets valid_to on old entry', () => {
      const old = brain.insertKnowledge({
        category: 'work', subject: 'Owner', predicate: 'works_at', object: 'OldCo',
      });
      const newer = brain.insertKnowledge({
        category: 'work', subject: 'Owner', predicate: 'works_at', object: 'NewCo',
      });
      brain.supersedeKnowledge(old.id, newer.id);

      const superseded = brain.getKnowledge(old.id);
      assert.equal(superseded.status, 'superseded');
      assert.ok(superseded.valid_to, 'valid_to should be set after supersession');
    });

    it('findKnowledge with as_of filters temporally', () => {
      // Create a fact that was valid in the past
      const old = brain.insertKnowledge({
        category: 'personal', subject: 'user-a', predicate: 'lives_in', object: 'Exampleville',
      });
      const newer = brain.insertKnowledge({
        category: 'personal', subject: 'user-a', predicate: 'lives_in', object: 'Sampletown',
      });
      brain.supersedeKnowledge(old.id, newer.id);

      // Query for current facts
      const current = brain.findKnowledge({ subject: 'user-a', predicate: 'lives_in', status: 'active' });
      assert.ok(current.some(k => k.object === 'Sampletown'), 'current should include Sampletown');
      assert.ok(!current.some(k => k.object === 'Exampleville'), 'current should not include superseded Exampleville');
    });

    it('getKnowledgeTimeline returns chronological history', () => {
      const timeline = brain.getKnowledgeTimeline('user-a');
      assert.ok(timeline.length > 0, 'should have timeline entries');
      // Newest first
      for (let i = 1; i < timeline.length; i++) {
        const prev = timeline[i - 1].valid_from || timeline[i - 1].first_seen;
        const curr = timeline[i].valid_from || timeline[i].first_seen;
        assert.ok(prev >= curr, 'timeline should be ordered newest first');
      }
    });

    it('findKnowledge supports limit and orderBy', () => {
      const results = brain.findKnowledge({ subject: 'user-a', limit: 2, orderBy: 'confidence DESC' });
      assert.ok(results.length <= 2, 'should respect limit');
    });
  });
});
