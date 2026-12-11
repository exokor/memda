'use strict';

// Shared query-embed cache (lib/query-embed-cache.js) plus the three
// query-time hotspots that now consume it: context-builder.js,
// mcp-server.js (covered indirectly by the module unit tests — mcp-server's
// own integration surface is exercised elsewhere), and
// routing/workflow-matcher.js.

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM || '1';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const qec = require('../lib/query-embed-cache');

const previousFlag = process.env.MEMDA_QUERY_EMBED_CACHE;

after(() => {
  if (previousFlag === undefined) delete process.env.MEMDA_QUERY_EMBED_CACHE;
  else process.env.MEMDA_QUERY_EMBED_CACHE = previousFlag;
});

beforeEach(() => {
  qec._clearForTests();
  process.env.MEMDA_QUERY_EMBED_CACHE = '1';
});

// --- (a) module unit tests: hit / miss / TTL / flag-off / timeout-not-cached ---

describe('lib/query-embed-cache module unit tests', () => {
  it('miss returns null; set+get is a hit', () => {
    assert.equal(qec.getCachedQueryEmbedding('never-set'), null);
    qec.setCachedQueryEmbedding('k1', [1, 2, 3]);
    assert.deepEqual(qec.getCachedQueryEmbedding('k1'), [1, 2, 3]);
  });

  it('a cached vector is keyed by model — another model never gets it', () => {
    qec.setCachedQueryEmbedding('same query', [1, 0, 0], 'nomic-embed-text');
    assert.deepEqual(qec.getCachedQueryEmbedding('same query', 'nomic-embed-text'), [1, 0, 0]);
    assert.equal(qec.getCachedQueryEmbedding('same query', 'text-embedding-3-small'), null);
    assert.equal(qec.getCachedQueryEmbedding('same query'), null, 'the model-less key is a different entry');
  });

  it('entries expire after the TTL', () => {
    qec.setCachedQueryEmbedding('ttl-key', [9]);
    assert.deepEqual(qec.getCachedQueryEmbedding('ttl-key'), [9]);
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60 * 1000; // past the 5-minute TTL
    try {
      assert.equal(qec.getCachedQueryEmbedding('ttl-key'), null);
    } finally {
      Date.now = realNow;
    }
  });

  it('queryEmbedCacheEnabled() reflects MEMDA_QUERY_EMBED_CACHE (default on)', () => {
    delete process.env.MEMDA_QUERY_EMBED_CACHE;
    assert.equal(qec.queryEmbedCacheEnabled(), true);
    process.env.MEMDA_QUERY_EMBED_CACHE = '0';
    assert.equal(qec.queryEmbedCacheEnabled(), false);
    process.env.MEMDA_QUERY_EMBED_CACHE = '1';
    assert.equal(qec.queryEmbedCacheEnabled(), true);
  });

  it('cachedComputeEmbedding: cache hit skips computeEmbedding entirely', async () => {
    let calls = 0;
    const embeddings = { computeEmbedding: async (q) => { calls++; return [0.1, q.length]; } };
    const first = await qec.cachedComputeEmbedding(embeddings, 'repeat me');
    const second = await qec.cachedComputeEmbedding(embeddings, 'repeat me');
    assert.equal(calls, 1, 'the second call must hit the cache');
    assert.deepEqual(first, second);
  });

  it('cachedComputeEmbedding: MEMDA_QUERY_EMBED_CACHE=0 recomputes every call', async () => {
    process.env.MEMDA_QUERY_EMBED_CACHE = '0';
    let calls = 0;
    const embeddings = { computeEmbedding: async () => { calls++; return [0.2]; } };
    await qec.cachedComputeEmbedding(embeddings, 'flag-off-query');
    await qec.cachedComputeEmbedding(embeddings, 'flag-off-query');
    assert.equal(calls, 2);
  });

  it('cachedComputeEmbedding: a timeout returns null and does NOT cache the miss', async () => {
    const embeddings = { computeEmbedding: () => new Promise(() => {}) }; // never resolves
    // One-sided race (TM-6 "test of the timeout itself"): the stub above never
    // settles, so only this deadline can end the call (lib/query-embed-cache.js:65 arms it
    // under `Number.isFinite(timeoutMs) && timeoutMs > 0`; undefined would await forever).
    const result = await qec.cachedComputeEmbedding(embeddings, 'slow-query', { timeoutMs: 20 /* timing-keep: one-sided — the stub never resolves, so only this deadline can end the call */ });
    assert.equal(result, null);
    assert.equal(qec.getCachedQueryEmbedding('slow-query'), null, 'a timed-out miss must not poison the cache');
  });

  it('cachedComputeEmbedding: never throws — a computeEmbedding rejection resolves to null', async () => {
    const embeddings = { computeEmbedding: async () => { throw new Error('boom'); } };
    const result = await qec.cachedComputeEmbedding(embeddings, 'error-query');
    assert.equal(result, null);
  });
});

// --- (b) context-builder consumes the shared cache ---

describe('context-builder shared query-embed cache', () => {
  let brain;
  let embeddings;
  let contextBuilder;
  let testDbPath;

  before(() => {
    brain = require('../brain');
    embeddings = require('../embeddings');
    contextBuilder = require('../context/context-builder');
    testDbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ctx-embed-cache-')), 'brain.db');
    brain.initDb(testDbPath);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: best-effort teardown */ }
  });

  function stubEmbeddings() {
    const originalIsAvailable = embeddings.isAvailable;
    const originalComputeEmbedding = embeddings.computeEmbedding;
    let calls = 0;
    embeddings.isAvailable = () => true;
    embeddings.computeEmbedding = async (query) => { calls++; return [0.1, 0.2, 0.3, String(query).length / 100]; };
    return {
      getCalls: () => calls,
      restore() {
        embeddings.isAvailable = originalIsAvailable;
        embeddings.computeEmbedding = originalComputeEmbedding;
      },
    };
  }

  it('the same message on a second knowledge-intent turn computes the embedding exactly once', async () => {
    const spy = stubEmbeddings();
    try {
      const message = 'what did we decide about the graphite telemetry queue';
      await contextBuilder.buildSystemPromptEnvelope(message, 'memda', { intent: 'knowledge', topics: ['general'] });
      await contextBuilder.buildSystemPromptEnvelope(message, 'memda', { intent: 'knowledge', topics: ['general'] });
      assert.equal(spy.getCalls(), 1, 'the second identical knowledge-intent turn must hit the shared cache');
    } finally {
      spy.restore();
    }
  });

  it('a distinct message computes its own embedding (no cross-key hits)', async () => {
    const spy = stubEmbeddings();
    try {
      await contextBuilder.buildSystemPromptEnvelope('distinct message one', 'memda', { intent: 'knowledge', topics: ['general'] });
      await contextBuilder.buildSystemPromptEnvelope('distinct message two', 'memda', { intent: 'knowledge', topics: ['general'] });
      assert.equal(spy.getCalls(), 2);
    } finally {
      spy.restore();
    }
  });

  it('a slow embedding provider times out and falls back to lexical-only (no throw)', async () => {
    const originalIsAvailable = embeddings.isAvailable;
    const originalComputeEmbedding = embeddings.computeEmbedding;
    embeddings.isAvailable = () => true;
    embeddings.computeEmbedding = () => new Promise(() => {}); // never resolves
    process.env.MEMDA_CONTEXT_EMBED_TIMEOUT_MS = '20';
    try {
      const result = await contextBuilder.buildSystemPromptEnvelope('a message that will time out', 'memda', {
        intent: 'knowledge', topics: ['general'],
      });
      assert.equal(typeof result.text, 'string');
    } finally {
      delete process.env.MEMDA_CONTEXT_EMBED_TIMEOUT_MS;
      embeddings.isAvailable = originalIsAvailable;
      embeddings.computeEmbedding = originalComputeEmbedding;
    }
  });
});

// --- (c) workflow-matcher anchors embed once per workflow-set version ---

describe('workflow-matcher shared anchor cache', () => {
  let brain;
  let service;
  let matcher;
  let testDir;

  before(() => {
    brain = require('../brain');
    service = require('../routing/workflow-service');
    matcher = require('../routing/workflow-matcher');
  });

  beforeEach(() => {
    matcher.clearMatcherCaches();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-matcher-embed-cache-'));
    brain.initDb(path.join(testDir, 'brain.db'));
    service.seedTemplates(brain);
  });

  afterEach(() => {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function anchorTextsFor() {
    const workflows = service.listWorkflows(brain, { includeDisabled: false }).filter((item) => item.autoMatch);
    return workflows.map((workflow) => [workflow.summary, ...(workflow.examples || [])].join('\n'));
  }

  it('anchors embed once per workflow-set version across 3 sequential prompts, not once per prompt', async () => {
    const embeddedTexts = [];
    const embedBatch = async (texts) => {
      embeddedTexts.push(...texts);
      return texts.map(() => [1, 0]);
    };

    const prompts = [
      'implement a brand-new billing reconciliation feature',
      'refactor the checkout retry logic end to end',
      'fix the flaky pagination bug in the order list',
    ];
    for (const prompt of prompts) {
      // eslint-disable-next-line no-await-in-loop
      await matcher.resolveWorkflowMatchAsync(brain, prompt, {
        log: false,
        embedBatch,
        tieBreakAsync: async () => 'none',
      });
    }

    const anchors = anchorTextsFor();
    assert.ok(anchors.length >= 3, 'expected at least 3 auto-match workflows from the seeded templates');
    for (const anchor of anchors) {
      const occurrences = embeddedTexts.filter((t) => t === anchor).length;
      assert.equal(occurrences, 1, `anchor should embed exactly once across ${prompts.length} prompts, got ${occurrences}`);
    }
    // Each distinct prompt still needs its own embedding (not cached across distinct prompts).
    for (const prompt of prompts) {
      const occurrences = embeddedTexts.filter((t) => t === prompt).length;
      assert.equal(occurrences, 1);
    }
  });

  it('bumping the workflow-set version forces every anchor to re-embed', async () => {
    const embeddedTexts = [];
    const embedBatch = async (texts) => {
      embeddedTexts.push(...texts);
      return texts.map(() => [1, 0]);
    };

    await matcher.resolveWorkflowMatchAsync(brain, 'implement a brand-new billing reconciliation feature', {
      log: false, embedBatch, tieBreakAsync: async () => 'none',
    });
    const anchors = anchorTextsFor();
    for (const anchor of anchors) {
      assert.equal(embeddedTexts.filter((t) => t === anchor).length, 1);
    }

    // Bump every workflow's version — workflowSetVersion() hashes the whole
    // set, so this must invalidate the anchor cache for every anchor.
    const workflows = service.listWorkflows(brain, { includeDisabled: false }).filter((item) => item.autoMatch);
    for (const workflow of workflows) {
      brain.getDb().prepare('UPDATE routing_workflows SET version = version + 1 WHERE id = ?').run(workflow.id);
    }

    await matcher.resolveWorkflowMatchAsync(brain, 'implement a brand-new billing reconciliation feature', {
      log: false, embedBatch, tieBreakAsync: async () => 'none',
    });

    for (const anchor of anchors) {
      assert.equal(embeddedTexts.filter((t) => t === anchor).length, 2, 'a version bump must force a fresh anchor embed');
    }
  });
});
