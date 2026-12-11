'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

const brain = require('../brain.js');
const { createOllamaProvider } = require('../llm/ollama.js');
const {
  getInstallCommand,
  pullModel,
  registerOllamaProvider,
} = require('../llm/ollama-setup.js');

// ── getInstallCommand ─────────────────────────────────────────────────

describe('getInstallCommand', () => {
  it('darwin returns string containing brew or curl', () => {
    const cmd = getInstallCommand('darwin');
    assert.ok(
      cmd.includes('brew') || cmd.includes('curl'),
      `Expected brew or curl in: ${cmd}`
    );
  });

  it('linux returns string containing curl', () => {
    const cmd = getInstallCommand('linux');
    assert.ok(cmd.includes('curl'), `Expected curl in: ${cmd}`);
  });
});

// ── pullModel ─────────────────────────────────────────────────────────

describe('pullModel', () => {
  it('rejects when Ollama is not running', async () => {
    await assert.rejects(
      () => pullModel('gemma4:e4b', { baseUrl: 'http://localhost:1' }),
      (err) => {
        assert.ok(err instanceof Error);
        return true;
      }
    );
  });
});

// ── createOllamaProvider probe ───────────────────────────────────────

describe('createOllamaProvider', () => {
  it('classifies native provider thinking as raw reasoning', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        message: { content: 'final answer', thinking: 'provider reasoning' },
        prompt_eval_count: 5,
        eval_count: 2,
      }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = createOllamaProvider({ baseUrl: `http://127.0.0.1:${server.address().port}` });
      const response = await provider.chat({
        model: 'gemma4:e4b',
        messages: [{ role: 'user', content: 'Hi' }],
      });
      assert.equal(response.reasoningContent, 'provider reasoning');
      assert.equal(response.reasoningVisibility, 'raw');
    } finally {
      server.close();
    }
  });

  it('probes tags, loaded state, and chat using the selected model', async () => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/api/tags') {
          res.end(JSON.stringify({ models: [{ name: 'gemma4:e4b', size: 123 }] }));
        } else if (req.url === '/api/ps') {
          res.end(JSON.stringify({ models: [{ name: 'gemma4:e4b', context_length: 16384, size_vram: 456 }] }));
        } else if (req.url === '/api/chat') {
          res.end(JSON.stringify({
            message: { content: 'OK.' },
            total_duration: 10_000_000,
            load_duration: 2_000_000,
            prompt_eval_count: 5,
            eval_count: 2,
          }));
        } else {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = createOllamaProvider({ baseUrl: `http://127.0.0.1:${server.address().port}` });
      const probe = await provider.probeConnection({ model: 'gemma4:e4b' });
      assert.equal(probe.ok, true);
      assert.equal(probe.daemon_ok, true);
      assert.equal(probe.model_present, true);
      assert.deepEqual(probe.models, ['gemma4:e4b']);
      assert.equal(probe.loaded.loaded, true);
      assert.equal(probe.diagnostics.load_duration_ms, 2);
      const chatRequest = requests.find((r) => r.url === '/api/chat');
      assert.equal(chatRequest.body.model, 'gemma4:e4b');
      assert.equal(chatRequest.body.keep_alive, '5m');
      assert.equal(chatRequest.body.options.num_ctx, 2048);
      assert.equal(chatRequest.body.options.num_predict, 8);
    } finally {
      server.close();
    }
  });

  it('reports a missing selected model without running chat', async () => {
    let chatCalled = false;
    const server = http.createServer((req, res) => {
      if (req.url === '/api/chat') chatCalled = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
      } else {
        res.end(JSON.stringify({ models: [] }));
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = createOllamaProvider({ baseUrl: `http://127.0.0.1:${server.address().port}` });
      const probe = await provider.probeConnection({ model: 'gemma4:e4b' });
      assert.equal(probe.ok, false);
      assert.equal(probe.daemon_ok, true);
      assert.equal(probe.model_present, false);
      assert.equal(probe.error_type, 'model_missing');
      assert.equal(chatCalled, false);
    } finally {
      server.close();
    }
  });
});

// ── registerOllamaProvider ────────────────────────────────────────────

describe('registerOllamaProvider', () => {
  let testDir;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ollama-test-'));
    const testDbPath = path.join(testDir, 'test-brain.db');
    brain.initDb(testDbPath);
  });

  afterEach(() => {
    try { brain.closeDb(); } catch (_) {}
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('registers provider and models in brain.db', () => {
    const result = registerOllamaProvider(brain, ['gemma4:e4b'], {
      baseUrl: 'http://localhost:11434',
      // Shadow auto-enable writes here, never the checkout's own config.
      configPath: path.join(testDir, 'memda-config.json'),
    });

    // providerId exists
    assert.ok(result.providerId, 'Expected providerId to be defined');

    // one model registered
    assert.equal(result.modelIds.length, 1);

    // provider persisted with type === 'ollama'
    const provider = brain.getModelProvider(result.providerId);
    assert.ok(provider, 'Provider should exist in DB');
    assert.equal(provider.type, 'ollama');
    const model = brain.getModelRegistryEntry(result.modelIds[0]);
    assert.deepEqual(model.capabilities, ['chat', 'code', 'tools', 'reasoning']);
  });
});
