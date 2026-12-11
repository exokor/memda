'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const {
  parseOllamaLibraryHtml,
  fetchOllamaLibrary,
  _clearCache,
} = require('../llm/ollama-library.js');
const { createOllamaProvider } = require('../llm/ollama.js');

// A trimmed two-card + embedding fixture mirroring ollama.com/library markup.
const FIXTURE = `
<ul>
  <li x-test-model class="flex">
    <a href="/library/llama3.1" class="group">
      <div x-test-model-title title="llama3.1" class="flex">
        <h2><span class="truncate">llama3.1</span></h2>
        <p class="max-w-lg break-words text-neutral-800 text-md">Llama 3.1 from Meta in 8B, 70B and 405B sizes.</p>
      </div>
      <div>
        <span x-test-capability class="x">tools</span>
        <span x-test-size class="x">8b</span>
        <span x-test-size class="x">70b</span>
        <span x-test-size class="x">405b</span>
        <span x-test-pull-count>116M</span>
        <span x-test-updated>1 year ago</span>
      </div>
    </a>
  </li>
  <li x-test-model class="flex">
    <a href="/library/nomic-embed-text">
      <div x-test-model-title title="nomic-embed-text"><h2><span>nomic-embed-text</span></h2>
        <p class="max-w-lg break-words text-neutral-800 text-md">An embedding model.</p></div>
      <div><span x-test-size>v1.5</span><span x-test-pull-count>30M</span></div>
    </a>
  </li>
  <li x-test-model class="flex">
    <a href="/library/qwen2.5">
      <div x-test-model-title title="qwen2.5"><h2><span>qwen2.5</span></h2>
        <p class="max-w-lg break-words text-neutral-800 text-md">Qwen2.5 &amp; friends.</p></div>
      <div><span x-test-capability>tools</span><span x-test-size>0.5b</span><span x-test-size>7b</span>
        <span x-test-pull-count>50M</span><span x-test-updated>2 months ago</span></div>
    </a>
  </li>
</ul>`;

describe('parseOllamaLibraryHtml', () => {
  it('extracts name, description, sizes, capabilities, pulls, updated', () => {
    const models = parseOllamaLibraryHtml(FIXTURE);
    // nomic-embed-text is filtered out (embedding model).
    assert.equal(models.length, 2);
    const llama = models.find((m) => m.name === 'llama3.1');
    assert.ok(llama);
    assert.match(llama.description, /Llama 3\.1 from Meta/);
    assert.deepEqual(llama.sizes, ['8b', '70b', '405b']);
    assert.deepEqual(llama.capabilities, ['tools']);
    assert.equal(llama.pulls, '116M');
    assert.equal(llama.updated, '1 year ago');
    const qwen = models.find((m) => m.name === 'qwen2.5');
    assert.deepEqual(qwen.sizes, ['0.5b', '7b']);
    assert.equal(qwen.description, 'Qwen2.5 & friends.'); // entity decoded
  });

  it('returns [] for empty or unparseable HTML', () => {
    assert.deepEqual(parseOllamaLibraryHtml(''), []);
    assert.deepEqual(parseOllamaLibraryHtml('<html><body>nope</body></html>'), []);
  });
});

describe('fetchOllamaLibrary', () => {
  const realFetch = global.fetch;
  beforeEach(() => { _clearCache(); });
  afterEach(() => { global.fetch = realFetch; _clearCache(); });

  it('parses on success and is not degraded', async () => {
    global.fetch = async () => ({ ok: true, status: 200, text: async () => FIXTURE });
    const result = await fetchOllamaLibrary({ force: true });
    assert.equal(result.degraded, false);
    assert.equal(result.models.length, 2);
  });

  it('degrades gracefully (empty models) when the fetch throws', async () => {
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const result = await fetchOllamaLibrary({ force: true });
    assert.equal(result.degraded, true);
    assert.deepEqual(result.models, []);
    assert.match(result.error, /ECONNREFUSED/);
  });

  it('degrades when the page parses to zero rows but keeps the last good cache', async () => {
    global.fetch = async () => ({ ok: true, status: 200, text: async () => FIXTURE });
    const good = await fetchOllamaLibrary({ force: true });
    assert.equal(good.models.length, 2);
    // Now the page structure "changes" and yields nothing.
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>changed</html>' });
    const degraded = await fetchOllamaLibrary({ force: true });
    assert.equal(degraded.degraded, true);
    assert.equal(degraded.models.length, 2); // last good cache preserved
  });
});

describe('createOllamaProvider.deleteModel', () => {
  it('issues DELETE /api/delete with the model name', async () => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = createOllamaProvider({ baseUrl: `http://127.0.0.1:${server.address().port}` });
      const out = await provider.deleteModel('llama3.2:3b');
      assert.deepEqual(out, { ok: true, model: 'llama3.2:3b' });
      const del = requests.find((r) => r.url === '/api/delete');
      assert.ok(del, 'expected a DELETE /api/delete request');
      assert.equal(del.method, 'DELETE');
      assert.deepEqual(JSON.parse(del.body), { name: 'llama3.2:3b' });
    } finally {
      server.close();
    }
  });

  it('rejects an empty model name', async () => {
    const provider = createOllamaProvider({ baseUrl: 'http://127.0.0.1:1' });
    await assert.rejects(() => provider.deleteModel('  '), /requires a model name/);
  });
});
