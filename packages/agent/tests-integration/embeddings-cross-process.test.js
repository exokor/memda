'use strict';

// Embedding readiness is PER-PROCESS module
// state. Every scheduler pool runs its own child process, so
// `deferred:embeddings-init` loaded sqlite-vec in the DEFAULT child (agent.js:1019/1077,
// no schedulerPool) while the backfill job ran in the EMBEDDING child (`pool:'embedding'`,
// agent.js ~:1436). There `_vecLoaded` stayed false, `isAvailable()` was false, and the
// embed slice returned `{ advance: true }` every 30 s — for 26 days, with no error and no
// gauge. This file is that regression's red-then-green test:
//
//   The parent builds a brain + vec table through a normal init(); a SEPARATE child
//          process opens the same brain, NEVER calls init(), and must still embed a memory
//          row against a fake Ollama HTTP server (no real Ollama is ever contacted).
//   An embed slice that cannot run records WHY at kv backfill:embed:last_skip
//          (no_model / provider_backoff), and a slice that embeds clears it.
//
// The slice cases live here rather than in tests/ because a test that opens a real
// brain DB is integration-tier by tools/classify-test-tier.js (require('../brain') +
// file-backed sqlite), and tests/ has no baseline for that placement.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const { hangGuardMsFor } = require('../../../tools/wait-for');

const brain = require('../brain');
const embeddings = require('../embeddings');
const backfill = require('../loops/backfill');
const readiness = require('../embeddings/readiness');
// Schema-current db without walking the createTables()/migration ladder per case
// (One initDb per file, and it lives in this whitelisted helper).
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const MODEL = 'nomic-embed-text';
const DIMS = 768; // nomic-embed-text (embeddings.js EMBEDDING_MODELS)
const SKIP_KEY = 'backfill:embed:last_skip';

// Deterministic unit-norm 768-float vector (1/sqrt(768) each), the shape
// vec_quantize_int8(...,'unit') expects for nomic's int8 table.
function unitVector() {
  return new Array(DIMS).fill(1 / Math.sqrt(DIMS));
}

// A fake Ollama: /api/tags for reachability, /api/embed returning one deterministic
// vector per input text. Nothing here touches a real Ollama.
function startFakeOllama() {
  const server = http.createServer((req, res) => {
    if ((req.url || '').startsWith('/api/tags')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: MODEL }] }));
      return;
    }
    if ((req.url || '').startsWith('/api/embed')) {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let input = [];
        try { input = JSON.parse(body).input || []; } catch { input = []; /* expected: the test's own request body is JSON; a malformed body means zero inputs, not a crash */ }
        const count = Array.isArray(input) ? input.length : 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: Array.from({ length: count }, unitVector) }));
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

// The child that stands in for the `embedding` scheduler pool: it opens the SAME brain and
// deliberately never calls embeddings.init() — readiness must be established lazily in
// this process by the code under test. Written into the test's own temp dir (no new repo
// files), and run through the running node binary.
const CHILD_SOURCE = `
'use strict';
const path = require('path');
const root = process.argv[2];
const dbPath = process.argv[3];
const brain = require(path.join(root, 'brain'));
const backfill = require(path.join(root, 'loops/backfill'));
const embeddings = require(path.join(root, 'embeddings'));
(async () => {
  brain.initDb(dbPath);
  const modelGeneration = embeddings.isAvailable() ? embeddings.getEmbeddingModel() : null;
  brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'embed', modelGeneration }));
  const result = await backfill.runOnce({ phaseBudget: 1 });
  process.stdout.write('RESULT:' + JSON.stringify({
    available: embeddings.isAvailable(),
    phase: result.phase,
    embedded: result.embedded,
  }) + '\\n');
  brain.closeDb();
})().catch((err) => {
  process.stdout.write('CHILD_ERROR:' + (err && err.stack) + '\\n');
  process.exitCode = 1;
});
`;

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `memda-embed-xproc-${tag}-`));
}

// ASYNC spawn, never spawnSync: the fake Ollama is an in-process HTTP server, and
// spawnSync blocks this process's event loop for the child's whole lifetime — the child's
// /api/tags probe would then time out against a server that is not being serviced.
function runChild(scriptPath, args, options, timeoutMs = hangGuardMsFor(__filename)) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], options);
    let stdout = '';
    let stderr = '';
    let settled = false;
    // Bounded observation: a child that never exits is killed and reported, so a hang
    // here fails this file instead of stalling the run.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({ status: null, signal: 'SIGKILL', stdout, stderr: `${stderr}\nchild exceeded ${timeoutMs} ms` });
    }, timeoutMs);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => finish({ status: null, stdout, stderr: `${stderr}\n${err && err.stack}` }));
    child.on('close', (status, signal) => finish({ status, signal, stdout, stderr }));
  });
}

function seedMemory(content = 'cross-process memory content') {
  return brain.insertMemory({
    source: 'test', memory_type: 'observation',
    content, timestamp: '2026-11-03T00:00:00Z',
  });
}

function countEmbeddingRows(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT count(*) AS c FROM embedding_map WHERE model = ?').get(MODEL).c;
  } finally {
    db.close();
  }
}

// Drive exactly one sliced backfill phase and land on `embed` (backfill-phases PHASES).
// The phase state must carry the same modelGeneration the loop computes, or parseState
// restarts at `noise`.
async function runEmbedSlice() {
  const modelGeneration = embeddings.isAvailable() ? embeddings.getEmbeddingModel() : null;
  brain.setKv('backfill:phase', JSON.stringify({ schemaVersion: 1, phase: 'embed', modelGeneration }));
  return backfill.runOnce({ phaseBudget: 1 });
}

// Point the module at a manual local model through the shared brain kv, exactly as the
// live hub has it — no env var, so the child must read the model out of the DB itself.
function selectLocalModelManually() {
  brain.setKv('embedding:active_model', MODEL);
  brain.setKv('embedding:selection_mode', 'manual');
}

describe('embeddings cross-process readiness', () => {
  let fakeOllama = null;
  let xprocDir = null;
  let xprocDbPath = null;
  let childScript = null;

  let savedOllamaBaseUrl;
  before(async () => {
    fakeOllama = await startFakeOllama();
    // Inside before(): a per-file env mutation, never module top level; restored in after().
    savedOllamaBaseUrl = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = fakeOllama.url;
  });

  after(async () => {
    if (savedOllamaBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = savedOllamaBaseUrl;
    if (fakeOllama) await new Promise((resolve) => fakeOllama.server.close(resolve));
    if (xprocDir && fs.existsSync(xprocDir)) fs.rmSync(xprocDir, { recursive: true, force: true });
  });

  it('a child process that never ran init() still embeds', async () => {
    xprocDir = makeTempDir('xproc');
    xprocDbPath = path.join(xprocDir, 'brain.db');
    childScript = path.join(xprocDir, 'embedding-pool-child.js');
    fs.writeFileSync(childScript, CHILD_SOURCE);

    cloneDb(xprocDir, { name: 'brain.db' });
    brain.setOwner('name', 'TestOwner');
    embeddings._resetForTesting();
    selectLocalModelManually();
    // The owner-side boot work: this is the ONLY process that runs init().
    assert.equal(await embeddings.init(), true, 'parent init() must build the vec table');
    for (let i = 0; i < 3; i += 1) seedMemory(`cross-process memory ${i} with enough content to embed`);
    const rowsBefore = countEmbeddingRows(xprocDbPath);
    brain.closeDb();
    embeddings._resetForTesting();

    const childEnv = { ...process.env };
    delete childEnv.CTM_PROCESS_ROLE; // a worker child runs as Memda, not CTM
    delete childEnv.MEMDA_DISABLE_OLLAMA;
    const child = await runChild(childScript, [MEMDA_ROOT, xprocDbPath], {
      env: childEnv, encoding: 'utf8',
    });

    const rowsAfter = countEmbeddingRows(xprocDbPath);
    assert.equal(child.status, 0, `child exited ${child.status}\n${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /RESULT:/, `child produced no result\n${child.stdout}\n${child.stderr}`);
    assert.ok(
      rowsAfter > rowsBefore,
      `the embedding-pool child must embed without init() (rows ${rowsBefore} -> ${rowsAfter}); child said: ${child.stdout.trim()}`,
    );
  });

  it("a slice with no active model records reason 'no_model'", async () => {
    const dir = makeTempDir('no-model');
    const savedModel = process.env.MEMDA_EMBEDDING_MODEL;
    const savedDisable = process.env.MEMDA_DISABLE_OLLAMA;
    delete process.env.MEMDA_EMBEDDING_MODEL;
    process.env.MEMDA_DISABLE_OLLAMA = '1'; // no cloud keys + no local provider -> no model
    try {
      cloneDb(dir, { name: 'brain.db' });
      brain.setOwner('name', 'TestOwner');
      embeddings._resetForTesting();
      brain.setKv('backfill:embed:last_skip', null);
      seedMemory();
      await runEmbedSlice();
      assert.equal(readiness.readLastEmbedSkip()?.reason, 'no_model');
    } finally {
      if (savedModel === undefined) delete process.env.MEMDA_EMBEDDING_MODEL; else process.env.MEMDA_EMBEDDING_MODEL = savedModel;
      if (savedDisable === undefined) delete process.env.MEMDA_DISABLE_OLLAMA; else process.env.MEMDA_DISABLE_OLLAMA = savedDisable;
      brain.closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a slice while the provider is backed off records 'provider_backoff'", async () => {
    const dir = makeTempDir('backoff');
    try {
      cloneDb(dir, { name: 'brain.db' });
      brain.setOwner('name', 'TestOwner');
      embeddings._resetForTesting(); // clears any persisted backoff, so set it after
      selectLocalModelManually();
      brain.setKv(`embedding:provider_backoff:${encodeURIComponent(`ollama:${MODEL}`)}`, JSON.stringify({
        until: Date.now() + 60_000, reason: 'transient_provider', status: 503, message: 'test fixture',
      }));
      brain.setKv('backfill:embed:last_skip', null);
      seedMemory();
      assert.equal(embeddings.getEmbeddingProviderHealth().disabled, true, 'fixture must put the provider in backoff');
      await runEmbedSlice();
      assert.equal(readiness.readLastEmbedSkip()?.reason, 'provider_backoff');
    } finally {
      brain.closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a slice that embeds clears the skip gauge', async () => {
    const dir = makeTempDir('clear');
    try {
      cloneDb(dir, { name: 'brain.db' });
      brain.setOwner('name', 'TestOwner');
      embeddings._resetForTesting();
      selectLocalModelManually();
      assert.equal(await embeddings.init(), true, 'init() must build the vec table');
      await readiness.recordEmbedSkip('no_model', 'stale gauge from an earlier tick');
      assert.equal(readiness.readLastEmbedSkip()?.reason, 'no_model');
      seedMemory('a memory that this slice will embed');
      await runEmbedSlice();
      assert.equal(readiness.readLastEmbedSkip(), null, 'a slice that embedded must clear the gauge');
      assert.ok(countEmbeddingRows(path.join(dir, 'brain.db')) >= 1, 'the slice must have written a vector');
    } finally {
      brain.closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
