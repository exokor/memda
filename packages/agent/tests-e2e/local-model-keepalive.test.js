'use strict';

// Background/timer callers into the local (ollama)
// embedding model must not rent 5-minute GPU residency they don't need:
//   packages/agent/embeddings.js _ollamaEmbed sent no keep_alive at all.
//   packages/agent/loops/think.js embedded every 120s tick even with zero
//        collectible (non-blank) texts, re-arming the model for nothing.
//   packages/agent/loops/backfill.js's readiness probe WAS an embed call,
//        which itself loads/refreshes the model on every gated tick.
//   packages/agent/eval/evaluator.js + runtime/evaluation/evaluator.js sent no keep_alive.
//
// Every fixture upstream here is a loopback http.createServer (127.0.0.1) —
// NEVER a real network call and NEVER ollama (port 11434/3456/3457). Loading
// a large local model from a test is the failure these tests prevent.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function startFixtureUpstream(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function stopFixtureUpstream(server) {
  return new Promise((resolve) => server.close(resolve));
}

function freshRequire(modulePath) {
  const resolved = require.resolve(modulePath);
  delete require.cache[resolved];
  return require(modulePath);
}

// ── (1) body unit: _ollamaEmbed / batchComputeEmbeddings must send keep_alive ──

test('local-model-keepalive: embed request body includes BACKGROUND_KEEP_ALIVE', async (t) => {
  const savedModel = process.env.MEMDA_EMBEDDING_MODEL;
  const savedOllama = process.env.OLLAMA_BASE_URL;
  const savedFlag = process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE;
  delete require.cache[require.resolve('../lib/local-model-policy')];
  delete require.cache[require.resolve('../embeddings')];

  let capturedBody = null;
  const server = await startFixtureUpstream((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      capturedBody = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
    });
  });

  try {
    process.env.MEMDA_EMBEDDING_MODEL = 'nomic-embed-text';
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${server.address().port}`;
    delete process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE;

    const embeddings = freshRequire('../embeddings');
    const result = await embeddings.batchComputeEmbeddings(['background text']);

    assert.ok(result, 'embedding call should succeed against the fixture');
    assert.ok(capturedBody, 'fixture should have captured a request body');
    assert.equal(capturedBody.keep_alive, '2m', 'default BACKGROUND_KEEP_ALIVE should be sent');
    assert.equal(capturedBody.model, 'nomic-embed-text');
  } finally {
    await stopFixtureUpstream(server);
    if (savedModel === undefined) delete process.env.MEMDA_EMBEDDING_MODEL; else process.env.MEMDA_EMBEDDING_MODEL = savedModel;
    if (savedOllama === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = savedOllama;
    if (savedFlag === undefined) delete process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE; else process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE = savedFlag;
    delete require.cache[require.resolve('../lib/local-model-policy')];
    delete require.cache[require.resolve('../embeddings')];
  }
});

test('local-model-keepalive: MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE env override changes the value sent', async (t) => {
  const savedModel = process.env.MEMDA_EMBEDDING_MODEL;
  const savedOllama = process.env.OLLAMA_BASE_URL;
  const savedFlag = process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE;
  delete require.cache[require.resolve('../lib/local-model-policy')];
  delete require.cache[require.resolve('../embeddings')];

  let capturedBody = null;
  const server = await startFixtureUpstream((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      capturedBody = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
    });
  });

  try {
    process.env.MEMDA_EMBEDDING_MODEL = 'nomic-embed-text';
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE = '45s';

    const policy = freshRequire('../lib/local-model-policy');
    assert.equal(policy.BACKGROUND_KEEP_ALIVE, '45s', 'policy module should read the env override');

    const embeddings = freshRequire('../embeddings');
    await embeddings.batchComputeEmbeddings(['background text']);
    assert.equal(capturedBody.keep_alive, '45s');
  } finally {
    await stopFixtureUpstream(server);
    if (savedModel === undefined) delete process.env.MEMDA_EMBEDDING_MODEL; else process.env.MEMDA_EMBEDDING_MODEL = savedModel;
    if (savedOllama === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = savedOllama;
    if (savedFlag === undefined) delete process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE; else process.env.MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE = savedFlag;
    delete require.cache[require.resolve('../lib/local-model-policy')];
    delete require.cache[require.resolve('../embeddings')];
  }
});

// ── (2) think: zero collectible texts must skip batchComputeEmbeddings ──

test('local-model-keepalive: think tick with all-blank pending content skips batchComputeEmbeddings', async (t) => {
  const brain = require('../brain');
  const embeddings = require('../embeddings');
  const think = require('../loops/think');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-think-keepalive-'));
  brain.closeDb(true);
  brain.initDb(path.join(tmpDir, 'brain.db'));
  brain.setOwner('name', 'TestOwner');

  const originals = {
    isAvailable: embeddings.isAvailable,
    getEmbeddingProviderHealth: embeddings.getEmbeddingProviderHealth,
    batchComputeEmbeddings: embeddings.batchComputeEmbeddings,
    storeEmbeddingsBatch: embeddings.storeEmbeddingsBatch,
    getModelConfig: embeddings.getModelConfig,
  };
  let computeCalls = 0;
  embeddings.isAvailable = () => true;
  // think embeds through the content-addressed resolver, which reads
  // the model config (3-dim fake vectors below).
  embeddings.getModelConfig = () => ({ name: 'nomic-embed-text', provider: 'ollama', key: 'keepalivecas', dimensions: 3 });
  embeddings.getEmbeddingProviderHealth = () => ({ disabled: false });
  embeddings.batchComputeEmbeddings = async (texts) => {
    computeCalls += 1;
    return texts.map(() => [0.1, 0.2, 0.3]);
  };
  embeddings.storeEmbeddingsBatch = () => ({ stored: 0, skipped: 0, failedEntityIds: [] });

  const noopExtractFn = async () => Object.assign([], { _classifications: [] });

  try {
    // All-blank content: the collected embeddable-texts array must be empty.
    for (let i = 0; i < 3; i++) {
      brain.insertMemory({
        source: 'memda-chat', memory_type: 'message_received',
        content: '   ',
        timestamp: `2026-05-01T10:0${i}:00Z`,
      });
    }

    await think.runOnce({ extractFn: noopExtractFn });
    assert.equal(computeCalls, 0, 'all-blank pending batch must not call batchComputeEmbeddings');

    // Now with real content: must call it exactly once for the memory batch.
    computeCalls = 0;
    for (let i = 0; i < 2; i++) {
      brain.insertMemory({
        source: 'memda-chat', memory_type: 'message_received',
        content: `Real non-blank memory content number ${i}`,
        timestamp: `2026-05-01T11:0${i}:00Z`,
      });
    }
    await think.runOnce({ extractFn: noopExtractFn });
    assert.equal(computeCalls, 1, 'non-blank pending batch should call batchComputeEmbeddings once');
  } finally {
    embeddings.isAvailable = originals.isAvailable;
    embeddings.getModelConfig = originals.getModelConfig;
    embeddings.getEmbeddingProviderHealth = originals.getEmbeddingProviderHealth;
    embeddings.batchComputeEmbeddings = originals.batchComputeEmbeddings;
    embeddings.storeEmbeddingsBatch = originals.storeEmbeddingsBatch;
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ── (3) backfill: readiness probe must hit /api/tags, never /api/embed ──

test('local-model-keepalive: backfill readiness probe hits /api/tags, never /api/embed', async (t) => {
  const backfill = require('../loops/backfill');
  const embeddings = require('../embeddings');

  let tagsHits = 0;
  let embedHits = 0;
  const server = await startFixtureUpstream((req, res) => {
    if (req.url.startsWith('/api/tags')) {
      tagsHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url.startsWith('/api/embed')) {
      embedHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
      return;
    }
    res.writeHead(404); res.end();
  });

  const savedOllama = process.env.OLLAMA_BASE_URL;
  const originals = {
    getModelConfig: embeddings.getModelConfig,
    getEmbeddingProviderHealth: embeddings.getEmbeddingProviderHealth,
  };
  embeddings.getModelConfig = () => ({ name: 'nomic-embed-text', provider: 'ollama' });
  embeddings.getEmbeddingProviderHealth = () => ({ disabled: false });

  try {
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${server.address().port}`;

    const ready = await backfill._isEmbeddingProviderReady();
    assert.equal(ready, true);
    assert.equal(embedHits, 0, 'the readiness probe must never hit /api/embed (that loads the model)');
    assert.ok(tagsHits >= 1, 'the readiness probe should hit /api/tags for reachability');
  } finally {
    await stopFixtureUpstream(server);
    if (savedOllama === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = savedOllama;
    embeddings.getModelConfig = originals.getModelConfig;
    embeddings.getEmbeddingProviderHealth = originals.getEmbeddingProviderHealth;
  }
});

test('local-model-keepalive: backfill readiness probe is unreachable-safe (server down => not ready)', async (t) => {
  const backfill = require('../loops/backfill');
  const embeddings = require('../embeddings');

  const savedOllama = process.env.OLLAMA_BASE_URL;
  const originals = {
    getModelConfig: embeddings.getModelConfig,
    getEmbeddingProviderHealth: embeddings.getEmbeddingProviderHealth,
  };
  embeddings.getModelConfig = () => ({ name: 'nomic-embed-text', provider: 'ollama' });
  embeddings.getEmbeddingProviderHealth = () => ({ disabled: false });

  try {
    // Port 0 range with nothing listening — guaranteed connection refusal,
    // never a real ollama/CTM port.
    process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:1';
    const ready = await backfill._isEmbeddingProviderReady();
    assert.equal(ready, false);
  } finally {
    if (savedOllama === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = savedOllama;
    embeddings.getModelConfig = originals.getModelConfig;
    embeddings.getEmbeddingProviderHealth = originals.getEmbeddingProviderHealth;
  }
});

// ── (4) evaluator body anchor: source-scan for keep_alive on the one evaluator ──
//
// There used to be a second copy (the training feature's own evaluator). That feature is a
// personal plugin now (plugins/model-trainer), so core has exactly one evaluator to anchor on.

test('local-model-keepalive: runtime/evaluation/evaluator.js embed body includes BACKGROUND_KEEP_ALIVE', () => {
  const src = fs.readFileSync(path.join(__dirname, '../runtime/evaluation/evaluator.js'), 'utf8');
  assert.match(src, /BACKGROUND_KEEP_ALIVE/, 'runtime/evaluation/evaluator.js should reference the shared background keep_alive policy');
  assert.match(src, /keep_alive\s*:\s*BACKGROUND_KEEP_ALIVE/, 'runtime/evaluation/evaluator.js embed body should set keep_alive: BACKGROUND_KEEP_ALIVE');
});
