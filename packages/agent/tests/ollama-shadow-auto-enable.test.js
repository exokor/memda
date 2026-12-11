'use strict';

// Regression guard for registerOllamaProvider's shadow auto-enable block
// (../llm/ollama-setup.js). Before this guard the block hard-coded
// `path.join(__dirname, '..', 'memda-config.json')`, so every test that
// called the real function wrote an auto-enabled shadow config into the
// CHECKOUT's own memda-config.json -- a gitignored file that installs link
// into shared state and that, on a developer box, is the developer's real
// config (every later boot from that tree reported "Shadow on").
// Production behaviour is unchanged: with no `configPath` the
// canonical file is still the target. Case (d) is the guard -- it fails if
// the function ever regresses to the hard-coded path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ensureOllamaEmbeddingModel, registerOllamaProvider } = require('../llm/ollama-setup.js');

// The checkout's own config: the file the defect used to write.
const CHECKOUT_CONFIG = path.join(__dirname, '..', 'memda-config.json');

// The only brain surface registerOllamaProvider touches. scheduleRebuild is
// not injectable (module-scope require of ./model-identity), but it is an
// unref'd 2 s debounce whose rebuild failure is caught and logged, so a fake
// that simply lacks getDb() tolerates it.
function makeBrain() {
  const providers = [];
  const entries = [];
  return {
    providers,
    entries,
    upsertModelProvider(row) { providers.push(row); },
    upsertModelRegistryEntry(row) { entries.push(row); },
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ollama-shadow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshotCheckoutConfig() {
  try {
    const st = fs.statSync(CHECKOUT_CONFIG);
    return {
      exists: true,
      mtimeMs: st.mtimeMs,
      content: fs.readFileSync(CHECKOUT_CONFIG, 'utf8'),
    };
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false };
    throw err;
  }
}

// Recorded before any case runs; case (d) re-reads and compares.
const checkoutBefore = snapshotCheckoutConfig();

test('case (a): no config file -> shadow auto-enabled at opts.configPath, mode 0o600', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  assert.equal(fs.existsSync(configPath), false, 'case must start with no config file');

  const brain = makeBrain();
  const result = registerOllamaProvider(brain, ['llama-a'], { providerId: 'ollama-a', configPath });

  assert.ok(fs.existsSync(configPath), 'shadow config written at opts.configPath');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(cfg.shadow.enabled, true);
  assert.equal(cfg.shadow.models[0].model, 'llama-a');
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

  assert.equal(result.providerId, 'ollama-a');
  assert.deepEqual(result.modelIds, ['ollama-a::llama-a']);
  assert.equal(brain.providers.length, 1);
  assert.equal(brain.providers[0].id, 'ollama-a');
  assert.equal(brain.entries.length, 1);
  assert.equal(brain.entries[0].id, 'ollama-a::llama-a');
});

test('case (b): explicit shadow disable is never overridden (file stays byte-identical)', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const original = JSON.stringify({ owner: { name: 'x' }, shadow: { enabled: false } }, null, 2);
  fs.writeFileSync(configPath, original);

  registerOllamaProvider(makeBrain(), ['llama-b'], { providerId: 'ollama-b', configPath });

  assert.deepEqual(fs.readFileSync(configPath), Buffer.from(original, 'utf8'));
});

test('case (c): no shadow key -> owner preserved and shadow added', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  fs.writeFileSync(configPath, JSON.stringify({ owner: { name: 'x' } }, null, 2));

  registerOllamaProvider(makeBrain(), ['llama-c'], { providerId: 'ollama-c', configPath });

  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(cfg.owner, { name: 'x' });
  assert.equal(cfg.shadow.enabled, true);
  assert.equal(cfg.shadow.models[0].model, 'llama-c');
});

test('case (d): the checkout\'s own memda-config.json is untouched', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  registerOllamaProvider(makeBrain(), ['llama-d'], { providerId: 'ollama-d', configPath });

  const after = snapshotCheckoutConfig();
  assert.deepEqual(after, checkoutBefore, 'registerOllamaProvider must not touch the checkout config');
  if (!checkoutBefore.exists) {
    assert.equal(fs.existsSync(CHECKOUT_CONFIG), false, `checkout config was created: ${CHECKOUT_CONFIG}`);
  }
});

// The Ollama one-click setup must also
// pull an embedding model, or Memory Search cannot work after "one click".
// Pure unit coverage for ensureOllamaEmbeddingModel -- no DB, no network
// (the puller is injected). Moved here from the former
// tests/ollama-embedding-model.test.js to stay under the test-file ceiling.

test('ensureOllamaEmbeddingModel: model already installed (suffixed) is not pulled', async () => {
  const pulls = [];
  const events = [];
  const res = await ensureOllamaEmbeddingModel({
    installedModels: ['gemma3:12b', 'nomic-embed-text:latest'],
    embedModel: 'nomic-embed-text',
    pull: async (name) => { pulls.push(name); },
    emit: (e) => events.push(e),
  });

  assert.deepEqual(pulls, []);
  assert.deepEqual(res, { model: 'nomic-embed-text', pulled: false, ok: true });
  assert.deepEqual(events, []);
});

test('ensureOllamaEmbeddingModel: missing model is pulled once with the exact name', async () => {
  const pulls = [];
  const res = await ensureOllamaEmbeddingModel({
    installedModels: ['gemma3:12b'],
    embedModel: 'nomic-embed-text',
    pull: async (name) => { pulls.push(name); },
  });

  assert.deepEqual(pulls, ['nomic-embed-text']);
  assert.deepEqual(res, { model: 'nomic-embed-text', pulled: true, ok: true });
});

test('ensureOllamaEmbeddingModel: a failed pull is handled, not rethrown', async () => {
  const events = [];
  const res = await ensureOllamaEmbeddingModel({
    installedModels: [],
    embedModel: 'nomic-embed-text',
    pull: async () => { throw new Error('disk full'); },
    emit: (e) => events.push(e),
  });

  assert.deepEqual(res, { model: 'nomic-embed-text', pulled: false, ok: false, error: 'disk full' });
  assert.equal(events.length, 1);
  assert.equal(events[0].step, 'embed_model');
  assert.equal(events[0].status, 'failed');
  assert.equal(events[0].message, 'disk full');
});

test('ensureOllamaEmbeddingModel: defaults tolerate an omitted installedModels list', async () => {
  const pulls = [];
  const res = await ensureOllamaEmbeddingModel({
    embedModel: 'nomic-embed-text',
    pull: async (name) => { pulls.push(name); },
  });

  assert.deepEqual(pulls, ['nomic-embed-text']);
  assert.equal(res.ok, true);
});
