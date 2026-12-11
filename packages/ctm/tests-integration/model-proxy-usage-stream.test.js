'use strict';

// Usage truth end
// to end through the real proxy dispatcher (real port bind, hence
// tests-integration/ rather than tests/) -- a fake chat/completions upstream
// feeds SSE chunks (including a trailing usage-only chunk) through the real
// oauth-proxy.js + anthropic-face.js/chat-upstream.js pipeline, and asserts
// on the exact client-visible SSE frames plus the one `[model-proxy] req `
// telemetry log line per request.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const proxy = require('../oauth-proxy');
const routesMod = require('../lib/model-proxy/routes');
const tokensMod = require('../lib/model-proxy/tokens');
const { installModelTokenizerAssets } = require('../bin/install-model-tokenizer');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { parseProxyEvents, readProxyEvents } = require('../tests/helpers/proxy-abuse-fixture');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

describe('proxy abuse fixture event decoding', () => {
  it('decodes the same 20 emitted events under event, coalesced and byte partitions', async () => {
    assert.equal(typeof parseProxyEvents, 'function', 'fixture parser must exist');
    assert.equal(typeof readProxyEvents, 'function', 'fixture response reader must exist');
    const expected = Array.from({ length: 20 }, (_, i) => ({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `c${i + 1}🌍` } },
    }));
    const frames = expected.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const bytes = Buffer.from(frames.join(''));
    const partitions = [frames.map((frame) => Buffer.from(frame)), [bytes], Array.from(bytes, (byte) => Uint8Array.of(byte))];
    for (const chunks of partitions) {
      const response = new Response(new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }));
      const actual = await readProxyEvents(response);
      assert.deepEqual(actual, expected);
      assert.deepEqual(actual.map(({ data }) => data.delta.text), expected.map(({ data }) => data.delta.text));
      assert.equal(response.bodyUsed, true);
    }
    assert.deepEqual(parseProxyEvents(frames.join('').replaceAll('\n', '\r\n')), expected);
    assert.deepEqual(parseProxyEvents('event: message_stop\ndata: {\ndata: "type":"message_stop"}\n\n'), [
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);
  });

  it('rejects malformed JSON and nonempty incomplete tails instead of discarding them', async () => {
    assert.equal(typeof parseProxyEvents, 'function', 'fixture parser must exist');
    assert.equal(typeof readProxyEvents, 'function', 'fixture response reader must exist');
    for (const text of ['event: error\ndata: {broken}\n\n', 'event: message_stop\ndata: {}\n', 'event: message_stop\r\ndata: {}\r\n']) {
      assert.throws(() => parseProxyEvents(text));
      const response = new Response(text);
      await assert.rejects(readProxyEvents(response));
      assert.equal(response.bodyUsed, true);
    }
  });
});

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function installTinyTokenizerFixture(dataDir) {
  const tokenizer = JSON.stringify({
    version: '1.0', truncation: null, padding: null, added_tokens: [], normalizer: null,
    pre_tokenizer: { type: 'WhitespaceSplit' }, post_processor: null, decoder: null,
    model: { type: 'WordPiece', unk_token: '[UNK]', continuing_subword_prefix: '##', max_input_chars_per_word: 100,
      vocab: { '[UNK]': 0, user: 1, hello: 2, assistant: 3, foo: 4, bar: 5, high: 6 } },
  });
  const config = JSON.stringify({ unk_token: '[UNK]' });
  const template = '{% for message in messages %}{{ message.role }}{% if message.content %} {{ message.content }}{% endif %}{% if message.reasoning_content %} {{ message.reasoning_content }}{% endif %}{% if message.tool_calls %}{% for call in message.tool_calls %} {{ call.function.name }} {{ call.function.arguments.x }}{% endfor %}{% endif %} {% endfor %}{% if add_generation_prompt %}assistant{% endif %} {{ reasoning_effort }}';
  const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const values = { tokenizer, config, template };
  const profile = {
    format: 'huggingface-json-v1', tokenizer_sha256: hash(tokenizer), config_sha256: hash(config),
    template_sha256: hash(template), calibration_sha256: 'd'.repeat(64), max_input_bytes: 1024,
    max_messages: 8, max_tools: 4, extra_tokens: 2, parameters: { reasoning_effort: 'high', clear_thinking: true },
  };
  const dir = path.join(dataDir, 'model-tokenizers');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(values)) fs.writeFileSync(path.join(dir, profile[`${name}_sha256`]), value);
  return profile;
}

async function closeLocalTokenCounterIfAvailable() {
  const counterPath = path.join(__dirname, '..', 'lib', 'model-proxy', 'local-token-count.js');
  if (fs.existsSync(counterPath)) await require('../lib/model-proxy/local-token-count').close();
}

async function withProxy(upstreamHandler, testFn) {
  routesMod.resetRoutes();
  const stub = http.createServer(upstreamHandler);
  const stubPort = await pickPortNumber();
  await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
  routesMod.setRoutes([{
    id: 'usage-route',
    type: 'openai-compatible',
    base_url: `http://127.0.0.1:${stubPort}/v1`,
    upstream_apis: ['openai-chat'],
    headers: {},
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
  }]);
  const token = tokensMod.mintWorkerToken({ ctmSessionId: 'usage-sess', aliases: ['usage-route'], ttlMs: 60000 });
  const port = await pickPortNumber();
  const server = await proxy.start({ port, adminSecret: null });
  try {
    await testFn({ port, token });
  } finally {
    server.close();
    await new Promise((resolve) => stub.close(resolve));
    routesMod.resetRoutes();
  }
}

// Captures console.log lines without silencing them (tests still see failures
// printed elsewhere) -- restores the original in a finally.
async function withConsoleLogSpy(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    await fn(lines);
  } finally {
    console.log = original;
  }
}

describe('native effort mapping through the proxy', () => {
  it('forwards the profile provider effort while retaining the request model and output cap', async () => {
    let forwardedBody;
    await withProxy((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        forwardedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      });
    }, async ({ port, token }) => {
      const upstream = routesMod.getRoute('usage-route').baseUrl;
      routesMod.setRoutes([{
        id: 'usage-route', type: 'test', base_url: upstream, upstream_apis: ['anthropic-messages'], headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        worker_capabilities: [{ model_id: 'external-model', harness: 'claude-code', state: 'production', revision: 1,
          expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'anthropic-messages', count_tokens_mode: 'local-estimate',
          max_output_tokens: 4096, reasoning_field: null, effort_params: { low: { reasoning_effort: 'low' } } }],
      }]);
      const response = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
          'x-ctm-invocation-id': 'forged-client-invocation' },
        body: JSON.stringify({ model: 'external-model', max_tokens: 2048, messages: [{ role: 'user', content: 'task' }], output_config: { effort: 'low' } }),
      });
      assert.equal(response.status, 200);
      await response.json();
      assert.equal(forwardedBody.reasoning_effort, 'low');
      assert.equal(forwardedBody.model, 'external-model');
      assert.equal(forwardedBody.max_tokens, 2048);
      assert.deepEqual(forwardedBody.messages, [{ role: 'user', content: 'task' }]);
    });
  });
});

describe('reasoning history replay through the proxy', () => {
  it('forwards opted-in assistant reasoning in the configured field while preserving visible content and tools', async () => {
    let forwarded;
    await withProxy((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        forwarded = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
      });
    }, async ({ port, token }) => {
      const baseUrl = routesMod.getRoute('usage-route').baseUrl;
      routesMod.setRoutes([{
        id: 'usage-route', type: 'test', base_url: baseUrl, upstream_apis: ['openai-chat'], headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        worker_capabilities: [{ model_id: 'external-model', harness: 'claude-code', state: 'production', revision: 1,
          expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'upstream',
          max_output_tokens: 2048, reasoning_field: 'reasoning_content', reasoning_replay: 'text', effort_params: null }],
      }]);
      const response = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'external-model', max_tokens: 100, messages: [{ role: 'assistant', content: [
          { type: 'thinking', thinking: '  private\n', signature: '' }, { type: 'text', text: 'visible' },
          { type: 'thinking', thinking: 'more  ' }, { type: 'tool_use', id: 'call-1', name: 'f', input: { x: 1 } },
        ] }] }),
      });
      assert.equal(response.status, 200);
      await response.json();
      const assistant = forwarded.messages[0];
      assert.equal(assistant.reasoning_content, '  private\nmore  ');
      assert.equal(assistant.content, 'visible');
      assert.equal(assistant.tool_calls[0].id, 'call-1');
    });
  });
});

describe('profile-pinned local token counting through the proxy', () => {
  it('preserves the legacy bytes/4 counter when an exact capability has no tokenizer profile', async () => {
    await withProxy(() => {}, async ({ port, token }) => {
      const body = { model: 'unprofiled-model', messages: [{ role: 'user', content: 'hello' }] };
      const response = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages/count_tokens`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { input_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(body.messages), 'utf8') / 4) });
    });
  });

  it('runs the pinned tokenizer/template in a worker and returns the real count plus profile extra tokens', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-local-token-count-'));
    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    const profile = installTinyTokenizerFixture(dataDir);
    try {
      await withProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{}');
        });
      }, async ({ port, token }) => {
        const baseUrl = routesMod.getRoute('usage-route').baseUrl;
        routesMod.setRoutes([{
          id: 'usage-route', type: 'test', base_url: baseUrl, upstream_apis: ['openai-chat'], headers: {},
          reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
          worker_capabilities: [{ model_id: 'external-model', harness: 'claude-code', state: 'production', revision: 1,
            expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
            max_output_tokens: null, reasoning_field: 'reasoning_content', reasoning_replay: 'text',
            count_tokenizer: profile, effort_params: null }],
        }]);
        const body = { model: 'external-model', messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'hello', signature: '' }, { type: 'text', text: 'hello' },
            { type: 'tool_use', id: 'call-1', name: 'foo', input: { x: 'bar' } }] },
        ] };
        const original = structuredClone(body);
        const response = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages/count_tokens`, {
          method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { input_tokens: 11 });
        assert.deepEqual(body, original);
      });
    } finally {
      await closeLocalTokenCounterIfAvailable();
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('returns structured errors for profile domain overflow and missing assets instead of using bytes/4', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-local-token-overflow-'));
    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    const profile = installTinyTokenizerFixture(dataDir);
    profile.max_input_bytes = 128;
    profile.max_messages = 1;
    profile.max_tools = 1;
    profile.extra_tokens = 0;
    profile.parameters = { reasoning_effort: 'low', clear_thinking: false };
    try {
      await withProxy(() => {}, async ({ port, token }) => {
        const baseUrl = routesMod.getRoute('usage-route').baseUrl;
        routesMod.setRoutes([{
          id: 'usage-route', type: 'test', base_url: baseUrl, upstream_apis: ['openai-chat'], headers: {},
          reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
          worker_capabilities: [{ model_id: 'external-model', harness: 'claude-code', state: 'production', revision: 1,
            expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
            max_output_tokens: null, reasoning_field: 'reasoning_content', reasoning_replay: null,
            count_tokenizer: profile, effort_params: null }],
        }]);
        const request = (body) => testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages/count_tokens`, {
          method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const overflow = await request({ model: 'external-model', messages: [{ role: 'user', content: 'x'.repeat(200) }] });
        assert.equal(overflow.status, 400);
        assert.equal((await overflow.json()).error.type, 'invalid_request_error');
        const tooManyMessages = await request({ model: 'external-model', messages: [
          { role: 'user', content: 'x' }, { role: 'assistant', content: 'y' },
        ] });
        assert.equal(tooManyMessages.status, 400);
        const tooManyTools = await request({ model: 'external-model', messages: [], tools: [{}, {}] });
        assert.equal(tooManyTools.status, 400);
        const tokenizerPath = path.join(dataDir, 'model-tokenizers', profile.tokenizer_sha256);
        fs.unlinkSync(tokenizerPath);
        const missing = await request({ model: 'external-model', messages: [] });
        assert.equal(missing.status, 502);
        assert.equal((await missing.json()).error.type, 'tokenizer_error');
        fs.writeFileSync(tokenizerPath, 'CORRUPT_ASSET_SENTINEL');
        const corrupt = await request({ model: 'external-model', messages: [] });
        assert.equal(corrupt.status, 502);
        assert.equal((await corrupt.text()).includes('CORRUPT_ASSET_SENTINEL'), false);
        fs.unlinkSync(tokenizerPath);
        fs.symlinkSync(path.join(dataDir, 'model-tokenizers', profile.config_sha256), tokenizerPath);
        const symlink = await request({ model: 'external-model', messages: [] });
        assert.equal(symlink.status, 502);
      });
    } finally {
      await closeLocalTokenCounterIfAvailable();
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects image and opaque reasoning blocks instead of undercounting hidden multimodal input', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-local-token-media-'));
    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    const profile = installTinyTokenizerFixture(dataDir);
    try {
      await withProxy(() => {}, async ({ port, token }) => {
        const baseUrl = routesMod.getRoute('usage-route').baseUrl;
        routesMod.setRoutes([{
          id: 'usage-route', type: 'test', base_url: baseUrl, upstream_apis: ['openai-chat'], headers: {},
          reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
          worker_capabilities: [{ model_id: 'external-model', harness: 'claude-code', state: 'production', revision: 1,
            expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
            max_output_tokens: null, reasoning_field: 'reasoning_content', reasoning_replay: null,
            count_tokenizer: profile, effort_params: null }],
        }]);
        const request = (messages) => testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages/count_tokens`, {
          method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'external-model', messages }),
        });
        for (const messages of [
          [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'PRIVATE_IMAGE_SENTINEL' } }] }],
          [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden', signature: 'PRIVATE_SIGNATURE_SENTINEL' }] }],
          [{ role: 'assistant', content: [{ type: 'redacted_thinking', data: 'PRIVATE_REDACTED_SENTINEL' }] }],
        ]) {
          const response = await request(messages);
          assert.equal(response.status, 400);
          const responseText = await response.text();
          assert.equal(responseText.includes('PRIVATE_'), false);
        }
      });
    } finally {
      await closeLocalTokenCounterIfAvailable();
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('local tokenizer asset installer', () => {
  it('installs only hash-addressed assets, preserves identical files, and refuses symlink destinations', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tokenizer-installer-'));
    const dataDir = path.join(root, 'data');
    const sources = path.join(root, 'sources');
    fs.mkdirSync(dataDir);
    fs.mkdirSync(sources);
    const contents = { tokenizer: '{"small":true}', config: '{"unk_token":"[UNK]"}', template: '{{ messages|length }}' };
    const hashes = {};
    for (const [name, value] of Object.entries(contents)) {
      const source = path.join(sources, `${name}.json`);
      fs.writeFileSync(source, value);
      hashes[name] = crypto.createHash('sha256').update(value).digest('hex');
    }
    const installer = path.join(__dirname, '..', 'bin', 'install-model-tokenizer.js');
    const runInstall = (configPath = path.join(sources, 'config.json')) => execFileSync(process.execPath, [installer, '--data-dir', dataDir,
      '--tokenizer', path.join(sources, 'tokenizer.json'), '--config', configPath,
      '--template', path.join(sources, 'template.json')], { encoding: 'utf8' });
    try {
      const firstOutput = runInstall();
      for (const name of Object.keys(contents)) {
        const dest = path.join(dataDir, 'model-tokenizers', hashes[name]);
        assert.equal(fs.readFileSync(dest, 'utf8'), contents[name]);
      }
      const tokenizerPath = path.join(dataDir, 'model-tokenizers', hashes.tokenizer);
      const originalInode = fs.statSync(tokenizerPath).ino;
      assert.equal(runInstall(), firstOutput);
      assert.equal(fs.statSync(tokenizerPath).ino, originalInode);

      fs.writeFileSync(path.join(sources, 'template.json'), '{{ messages|length }} altered');
      const assetDir = path.join(dataDir, 'model-tokenizers');
      const originalUnlink = fs.unlinkSync;
      try {
        fs.unlinkSync = (target, ...args) => {
          if (path.dirname(target) === assetDir && path.basename(target).startsWith('.install-')) {
            const error = new Error('temporary asset cleanup denied');
            error.code = 'EACCES';
            throw error;
          }
          return originalUnlink.call(fs, target, ...args);
        };
        assert.throws(() => installModelTokenizerAssets({ dataDir,
          tokenizerPath: path.join(sources, 'tokenizer.json'), configPath: path.join(sources, 'config.json'),
          templatePath: path.join(sources, 'template.json') }), (error) => error.code === 'EACCES');
      } finally {
        fs.unlinkSync = originalUnlink;
        for (const name of fs.readdirSync(assetDir).filter((entry) => entry.startsWith('.install-'))) {
          originalUnlink.call(fs, path.join(assetDir, name));
        }
      }

      const oversizedConfig = path.join(sources, 'oversized-config.json');
      fs.writeFileSync(oversizedConfig, Buffer.alloc(2 * 1024 * 1024 + 1, 0x78));
      assert.throws(() => runInstall(oversizedConfig));

      fs.unlinkSync(tokenizerPath);
      fs.symlinkSync(path.join(sources, 'tokenizer.json'), tokenizerPath);
      assert.throws(() => runInstall(), /asset|symlink|destination/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('invalid exact tokenizer capability fails closed on the real proxy', () => {
  it('rejects expired and malformed exact records without bytes/4 success or provider egress', async () => {
    let upstreamRequests = 0;
    await withProxy((req, res) => {
      upstreamRequests += 1;
      req.resume();
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    }, async ({ port, token }) => {
      const baseUrl = routesMod.getRoute('usage-route').baseUrl;
      const baseCapability = { harness: 'claude-code', state: 'production', revision: 1,
        generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate', max_output_tokens: null,
        reasoning_field: 'reasoning_content', reasoning_replay: null, effort_params: null };
      routesMod.setRoutes([{
        id: 'usage-route', type: 'test', base_url: baseUrl, upstream_apis: ['openai-chat'], headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        worker_capabilities: [
          { ...baseCapability, model_id: 'expired-model', expires_at: '2000-01-01T00:00:00Z' },
          { ...baseCapability, model_id: 'invalid-model', expires_at: '2099-01-01T00:00:00Z', count_tokenizer: {
            format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
            template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 0,
            max_messages: 1, max_tools: 1, extra_tokens: 0, parameters: { reasoning_effort: 'low', clear_thinking: false },
          } },
        ],
      }]);
      for (const [model, expectedStatus] of [['expired-model', 200], ['invalid-model', 502]]) {
        const response = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages/count_tokens`, {
          method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
        });
        assert.equal(response.status, expectedStatus);
        if (expectedStatus === 502) assert.equal((await response.json()).error.type, 'protocol_error');
      }
    });
    assert.equal(upstreamRequests, 0);
  });

  it('rejects a protected reasoning_field before replay can overwrite content or reach the upstream', async () => {
    let upstreamRequests = 0;
    await withProxy((req, res) => {
      upstreamRequests += 1;
      req.resume();
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    }, async ({ port, token }) => {
      const baseUrl = routesMod.getRoute('usage-route').baseUrl;
      routesMod.setRoutes([{
        id: 'usage-route', type: 'test', base_url: baseUrl, upstream_apis: ['openai-chat'], headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        worker_capabilities: [{ model_id: 'unsafe-field-model', harness: 'claude-code', state: 'production', revision: 1,
          expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
          max_output_tokens: null, reasoning_field: 'content', reasoning_replay: 'text', count_tokenizer: null, effort_params: null }],
      }]);
      const response = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'unsafe-field-model', messages: [{ role: 'assistant', content: [
          { type: 'text', text: 'VISIBLE_SENTINEL' }, { type: 'thinking', thinking: 'PRIVATE_SENTINEL' },
        ] }] }),
      });
      assert.equal(response.status, 502);
      const responseText = await response.text();
      assert.equal(responseText.includes('PRIVATE_SENTINEL'), false);
      assert.equal(responseText.includes('VISIBLE_SENTINEL'), false);
    });
    assert.equal(upstreamRequests, 0);
  });
});

describe('usage truth through the real streaming pipeline', () => {
  it('(a) content + finish_reason + trailing usage-only chunk -> one message_delta{usage} + one message_stop, after content_block_stop', async () => {
    await withProxy(
      (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sseChunk({ choices: [{ delta: { content: 'hi' } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
        res.write(sseChunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } }));
        res.write('data: [DONE]\n\n');
        res.end();
      },
      async ({ port, token }) => {
        const resp = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(resp.status, 200);
        const text = await resp.text();
        const events = [...text.matchAll(/^event: (\S+)/gm)].map((m) => m[1]);
        const messageDeltaCount = events.filter((e) => e === 'message_delta').length;
        const messageStopCount = events.filter((e) => e === 'message_stop').length;
        assert.equal(messageDeltaCount, 1, 'exactly one message_delta');
        assert.equal(messageStopCount, 1, 'exactly one message_stop');
        assert.ok(events.indexOf('content_block_stop') < events.indexOf('message_delta'), 'content_block_stop precedes message_delta');
        assert.ok(events.indexOf('message_delta') < events.indexOf('message_stop'));

        const deltaFrame = text.split('\n\n').find((f) => f.includes('"message_delta"'));
        const deltaData = JSON.parse(deltaFrame.match(/^data: (.*)$/m)[1]);
        assert.equal(deltaData.usage.input_tokens, 40);
        assert.equal(deltaData.usage.cache_read_input_tokens, 60);
        assert.equal(deltaData.usage.output_tokens, 7);
      },
    );
  });

  it('(b) a stream without finish_reason is interrupted, has no fabricated success terminal, and retains trailing usage evidence', async () => {
    await withConsoleLogSpy(async (lines) => {
      await withProxy(
        (req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(sseChunk({ choices: [{ delta: { content: 'hi' } }] }));
          res.write(sseChunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } }));
          res.write('data: [DONE]\n\n');
          res.end();
        },
        async ({ port, token }) => {
          const resp = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          });
          assert.equal(resp.status, 200);
          const text = await resp.text();
          const events = [...text.matchAll(/^event: (\S+)/gm)].map((m) => m[1]);
          assert.equal(events.filter((e) => e === 'error').length, 1, 'client receives an interruption event');
          assert.equal(events.filter((e) => e === 'message_delta').length, 0, 'no fabricated terminal delta');
          assert.equal(events.filter((e) => e === 'message_stop').length, 0, 'no fabricated success stop');
          const errorFrame = text.split('\n\n').find((f) => f.startsWith('event: error'));
          const errorData = JSON.parse(errorFrame.match(/^data: (.*)$/m)[1]);
          assert.equal(errorData.error.type, 'api_error', 'Anthropic receives its native error type for an interrupted stream');
        },
      );
      const reqLine = lines.find((line) => line.startsWith('[model-proxy] req '));
      assert.ok(reqLine, 'request telemetry was recorded');
      assert.match(reqLine, /in=40 cached=60 out=7\b/, 'trailing usage evidence is retained');
      assert.match(reqLine, /stop=stream_interrupted\b/);
    });
  });

  it('(c) non-stream response with prompt_tokens_details -> mapped Anthropic usage', async () => {
    await withProxy(
      (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'x',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } },
        }));
      },
      async ({ port, token }) => {
        const resp = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(resp.status, 200);
        const body = await resp.json();
        assert.deepEqual(body.usage, { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 60, cache_creation_input_tokens: 0 });
      },
    );
  });

  it('(d) the translated upstream request carries stream_options.include_usage only when streaming', async () => {
    const upstreamBodies = [];
    await withProxy(
      (req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          if (req.url.includes('chat/completions')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'x', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: {} }));
          }
        });
      },
      async ({ port, token }) => {
        await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal('stream_options' in upstreamBodies[0], false);
      },
    );
  });

  it('(e) exactly one [model-proxy] req line per request, carrying tools=/effort=/in=40 cached=60 out=7, never Bearer/sk-/x-api-key/prompt text', async () => {
    await withConsoleLogSpy(async (lines) => {
      await withProxy(
        (req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(sseChunk({ choices: [{ delta: { content: 'a-super-secret-prompt-snippet-xyz' } }] }));
          res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
          res.write(sseChunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } }));
          res.write('data: [DONE]\n\n');
          res.end();
        },
        async ({ port, token }) => {
          const resp = await testFetch(`http://127.0.0.1:${port}/r/usage-route/v1/messages`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'x',
              stream: true,
              messages: [{ role: 'user', content: 'a-super-secret-prompt-snippet-xyz' }],
              tools: [{ name: 'Bash', description: 'x', input_schema: { type: 'object' } }],
            }),
          });
          await resp.text();
        },
      );
      const reqLines = lines.filter((l) => l.startsWith('[model-proxy] req '));
      assert.equal(reqLines.length, 1, `expected exactly one req line, got ${reqLines.length}: ${JSON.stringify(reqLines)}`);
      const line = reqLines[0];
      assert.match(line, /tools=1\b/);
      assert.match(line, /effort=medium/); // no route override -> DEFAULT_REASONING_EFFORT
      assert.match(line, /\bin=40 cached=60 out=7\b/);
      assert.doesNotMatch(line, /Bearer/);
      assert.doesNotMatch(line, /sk-/);
      assert.doesNotMatch(line, /x-api-key/);
      assert.doesNotMatch(line, /a-super-secret-prompt-s/);
    });
  });
});

describe('pinned worker capability ingress', () => {
  it('denies a changed capability before forwarding and keeps empty-revision legacy tokens working', async () => {
    let proxyServer;
    let upstreamServer;
    let forwarded = 0;
    tokensMod.resetTokens();
    routesMod.resetRoutes();
    upstreamServer = http.createServer((req, res) => {
      forwarded += 1;
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'ok' }], model: 'model-x', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    try {
      const upstreamPort = await pickPortNumber();
      await new Promise((resolve) => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));
      const upstreamUrl = `http://127.0.0.1:${upstreamPort}/v1`;
      const capability = { model_id: 'model-x', harness: 'claude-code', state: 'production', revision: 8, expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'anthropic-messages', count_tokens_mode: 'local-estimate', max_output_tokens: 4096, reasoning_field: null, effort_params: null };
      const routeRow = (worker_capabilities) => ({ id: 'route-x', type: 'test', base_url: upstreamUrl, upstream_apis: ['anthropic-messages'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} }, worker_capabilities });
      routesMod.setRoutes([routeRow([capability])]);
      const proxyPort = await pickPortNumber();
      proxyServer = await proxy.start({ port: proxyPort });
      const url = `http://127.0.0.1:${proxyPort}/r/route-x/v1/messages`;
      const send = (token) => testFetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: 'model-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }) });
      const pinned = await tokensMod.mintWorkerToken({ ctmSessionId: 'worker-capability-change', aliases: ['route-x'], ttlMs: 60000, generation: 1, modelId: 'model-x', routeId: 'route-x', harness: 'claude-code', capabilityRevision: '7' });
      const denied = await send(pinned);
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).error.type, 'worker_capability_changed');
      assert.equal(forwarded, 0);

      routesMod.setRoutes([routeRow([])]);
      const legacy = await tokensMod.mintWorkerToken({ ctmSessionId: 'worker-legacy', aliases: ['route-x'], ttlMs: 60000 });
      const accepted = await send(legacy);
      assert.equal(accepted.status, 200);
      assert.equal(forwarded, 1);
    } finally {
      tokensMod.resetTokens();
      routesMod.resetRoutes();
      if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
      if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
    }
  });

  it('denies a baseline worker when a valid capability appears mid-generation before forwarding', async () => {
    let proxyServer;
    let upstreamServer;
    let forwarded = 0;
    tokensMod.resetTokens();
    routesMod.resetRoutes();
    upstreamServer = http.createServer((req, res) => {
      forwarded += 1;
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'ok' }], model: 'model-x', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    try {
      const upstreamPort = await pickPortNumber();
      await new Promise((resolve) => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));
      const upstreamUrl = `http://127.0.0.1:${upstreamPort}/v1`;
      const capability = { model_id: 'model-x', harness: 'claude-code', state: 'production', revision: 8, expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'anthropic-messages', count_tokens_mode: 'local-estimate', max_output_tokens: 4096, reasoning_field: null, effort_params: null };
      const routeRow = (worker_capabilities) => ({ id: 'route-x', type: 'test', base_url: upstreamUrl, upstream_apis: ['anthropic-messages'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} }, worker_capabilities });
      routesMod.setRoutes([routeRow([])]);
      const proxyPort = await pickPortNumber();
      proxyServer = await proxy.start({ port: proxyPort });
      const url = `http://127.0.0.1:${proxyPort}/r/route-x/v1/messages`;
      const send = (token) => testFetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: 'model-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }) });
      const token = await tokensMod.mintWorkerToken({
        ctmSessionId: 'worker-baseline-change', aliases: ['route-x'], ttlMs: 60000,
        generation: 1, modelId: 'model-x', routeId: 'route-x', harness: 'claude-code',
        policyRevision: 'exec-profile-v1', capabilityBasis: 'route-default-v1',
        policy: require('../lib/model-proxy/request-budget').BASELINE_POLICY,
      });
      routesMod.setRoutes([routeRow([capability])]);
      const denied = await send(token);
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).error.type, 'worker_capability_changed');
      assert.equal(forwarded, 0);

      routesMod.setRoutes([routeRow([])]);
      const accepted = await send(token);
      assert.equal(accepted.status, 200);
      assert.equal(forwarded, 1);
    } finally {
      tokensMod.resetTokens();
      routesMod.resetRoutes();
      if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
      if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
    }
  });
});

// Usage truth feeds the budget journal on every face/path
// Anthropic non-SSE passthrough, and Responses passthrough (stream and
// JSON), each yield all four usage fields in telemetry -> the budget's complete
// record. Responses→chat translate reports the same net input/cache-read
// telemetry for stream and non-stream. Both are asserted through the journal's
// priced fields (inputTokens/cacheReadTokens/cacheWriteTokens/costUsd), which
// priceCompletion derives from telemetry.usage.
describe('usage reaches the budget journal from every proxy path', () => {
  const SESSION_UUID = '5e5565ea-5e55-4fb9-8ac4-6e01b33e726b';
  const { createRequestBudgetStore } = require('../lib/model-proxy/request-budget-store');
  const { effectiveRates, priceUsage } = require('@memda/shared/model-pricing');
  const glmRates = effectiveRates({ modelId: 'glm-5-3' });

  const journalCompletes = (dataDir, generation = 1) => {
    const dir = path.join(dataDir, 'worker-request-budgets');
    if (!fs.existsSync(dir)) return [];
    const file = path.join(dir, `${SESSION_UUID}.${generation}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; /* expected: a torn tail line is skipped */ } })
      .filter((record) => record && record.type === 'complete');
  };

  // The complete record is journaled by the proxy's request finally-block, which
  // resolves after the client response is sent — wait for it (the hang guard bounds a
  // genuinely missing record).
  const awaitCompletes = (dataDir, generation = 1) => waitFor(() => {
    const completes = journalCompletes(dataDir, generation);
    return completes.length ? completes : null;
  }, { label: `budget journal complete record (generation ${generation})` });

  // A priced route row: pricing rides alongside the other feed fields.
  const pricedRouteRow = (baseUrl, workerCapabilities = []) => ({
    id: 'usage-route', type: 'test', base_url: baseUrl, upstream_apis: ['openai-chat'], headers: {},
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} }, worker_capabilities: workerCapabilities,
    pricing: { 'glm-5-3': glmRates },
  });

  const mintPricedToken = (harness = 'claude-code', generation = 1) => tokensMod.mintWorkerToken({
    ctmSessionId: SESSION_UUID, aliases: ['usage-route'], ttlMs: 60000,
    generation, modelId: 'glm-5-3', routeId: 'usage-route', harness,
    delegationInvocationId: `delegation-${generation}`,
    policyRevision: 'exec-profile-v1',
    policy: { maxProviderRequests: 20, maxOutputTokensTotal: 100000, maxOutputTokensPerRequest: 8192, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 600000 },
  });

  const expectPricedRecord = (completed, { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }) => {
    assert.ok(completed.length >= 1, 'a complete record was journaled');
    const record = completed.at(-1);
    assert.equal(record.inputTokens, inputTokens, 'inputTokens journaled');
    assert.equal(record.cacheReadTokens, cacheReadTokens, 'cacheReadTokens journaled');
    assert.equal(record.cacheWriteTokens, cacheWriteTokens, 'cacheWriteTokens journaled');
    assert.equal(record.outputTokens, outputTokens, 'outputTokens journaled');
    assert.equal(record.pricingBasis, 'list_price_fallback');
    const expected = priceUsage({
      input_tokens: inputTokens, cache_read_input_tokens: cacheReadTokens,
      cache_creation_input_tokens: cacheWriteTokens, output_tokens: outputTokens,
    }, glmRates).costUsd;
    assert.equal(record.costUsd, expected, 'costUsd equals priceUsage for the same usage');
    return record;
  };

  it('Anthropic non-SSE JSON passthrough yields all four usage fields in the budget journal', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx0-anthropic-json-'));
    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    let upstreamServer;
    let proxyServer;
    try {
      upstreamServer = http.createServer((req, res) => {
        req.resume();
        res.on('error', () => {});
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json', 'request-id': `bad ${'x'.repeat(161)}` });
          res.end(JSON.stringify({
            id: 'msg_provider_response_1', type: 'message', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
            usage: { input_tokens: 400, output_tokens: 50, cache_read_input_tokens: 600, cache_creation_input_tokens: 100 },
          }));
        });
      });
      const upstreamPort = await pickPortNumber();
      await new Promise((resolve) => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));
      routesMod.setRoutes([{
        id: 'usage-route', type: 'test', base_url: `http://127.0.0.1:${upstreamPort}/v1`, upstream_apis: ['anthropic-messages'], headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        pricing: { 'glm-5-3': glmRates },
      }]);
      const token = await mintPricedToken();
      const proxyPort = await pickPortNumber();
      proxyServer = await proxy.start({ port: proxyPort });
      const resp = await testFetch(`http://127.0.0.1:${proxyPort}/r/usage-route/v1/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
          'x-ctm-invocation-id': 'forged-client-invocation' },
        body: JSON.stringify({ model: 'glm-5-3', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resp.status, 200);
      const clientBody = await resp.json();
      assert.equal(clientBody.usage.input_tokens, 400, 'client sees the untouched upstream JSON');
      const record = expectPricedRecord(await awaitCompletes(dataDir), { inputTokens: 400, cacheReadTokens: 600, cacheWriteTokens: 100, outputTokens: 50 });
      assert.equal(record.invocationId, 'delegation-1');
      assert.equal(record.downstreamRequestId, null, 'malformed downstream identity disables attribution only');
      assert.equal(record.downstreamResponseId, 'msg_provider_response_1');
    } finally {
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
      tokensMod.resetTokens();
      routesMod.resetRoutes();
      if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
      if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('Responses passthrough (SSE stream) yields all four usage fields in the budget journal', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx0-responses-sse-'));
    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    let upstreamServer;
    let proxyServer;
    try {
      upstreamServer = http.createServer((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: response.completed\ndata: ' + JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_provider_1', status: 'completed',
            output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
            usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 600 } },
          },
        }) + '\n\n');
        res.end();
      });
      const upstreamPort = await pickPortNumber();
      await new Promise((resolve) => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));
      routesMod.setRoutes([{
        id: 'usage-route', type: 'test', base_url: `http://127.0.0.1:${upstreamPort}/v1`, upstream_apis: ['openai-responses'], headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        pricing: { 'glm-5-3': glmRates },
      }]);
      const token = await mintPricedToken('codex-cli');
      const proxyPort = await pickPortNumber();
      proxyServer = await proxy.start({ port: proxyPort });
      const resp = await testFetch(`http://127.0.0.1:${proxyPort}/r/usage-route/v1/responses`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5-3', stream: true, input: 'hi' }),
      });
      assert.equal(resp.status, 200);
      await resp.text();
      // Responses usage.input_tokens INCLUDES cached (OpenAI convention); the
      // journal's inputTokens must be NET (1000-600=400) with cacheRead 600.
      const record = expectPricedRecord(await awaitCompletes(dataDir), { inputTokens: 400, cacheReadTokens: 600, cacheWriteTokens: null, outputTokens: 50 });
      assert.equal(record.invocationId, 'delegation-1');
      assert.equal(record.downstreamResponseId, 'resp_provider_1');
    } finally {
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
      tokensMod.resetTokens();
      routesMod.resetRoutes();
      if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
      if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('Responses passthrough (plain JSON) yields all four usage fields in the budget journal', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx0-responses-json-'));
    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    let upstreamServer;
    let proxyServer;
    try {
      upstreamServer = http.createServer((req, res) => {
        req.resume();
        res.on('error', () => {});
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            object: 'response', status: 'completed',
            output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
            usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 600 } },
          }));
        });
      });
      const upstreamPort = await pickPortNumber();
      await new Promise((resolve) => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));
      routesMod.setRoutes([{
        id: 'usage-route', type: 'test', base_url: `http://127.0.0.1:${upstreamPort}/v1`, upstream_apis: ['openai-responses'], headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        pricing: { 'glm-5-3': glmRates },
      }]);
      const token = await mintPricedToken('codex-cli');
      const proxyPort = await pickPortNumber();
      proxyServer = await proxy.start({ port: proxyPort });
      const resp = await testFetch(`http://127.0.0.1:${proxyPort}/r/usage-route/v1/responses`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5-3', input: 'hi' }),
      });
      assert.equal(resp.status, 200);
      await resp.json();
      const record = expectPricedRecord(await awaitCompletes(dataDir), { inputTokens: 400, cacheReadTokens: 600, cacheWriteTokens: null, outputTokens: 50 });
      assert.equal(record.downstreamResponseId, null, 'an absent response ID stays unknown');
    } finally {
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
      tokensMod.resetTokens();
      routesMod.resetRoutes();
      if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
      if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('Responses→chat non-stream and stream report the same net input/cache-read telemetry', async () => {
    // Same fixture usage on both paths (prompt_tokens 1000, cached 600,
    // completion 50): the journal must show net input 400, cache read 600 on
    // BOTH the non-stream and the stream translate path.
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx0-responses-translate-'));
    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    let upstreamServer;
    let proxyServer;
    try {
      const CHAT_USAGE = { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 } };
      upstreamServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (body.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(sseChunk({ choices: [{ delta: { content: 'ok' } }] }));
            res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
            res.write(sseChunk({ choices: [], usage: CHAT_USAGE }));
            res.write('data: [DONE]\n\n');
            res.end();
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'x', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: CHAT_USAGE }));
          }
        });
      });
      const upstreamPort = await pickPortNumber();
      await new Promise((resolve) => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));
      routesMod.setRoutes([pricedRouteRow(`http://127.0.0.1:${upstreamPort}/v1`)]);
      const proxyPort = await pickPortNumber();
      proxyServer = await proxy.start({ port: proxyPort });

      const tokenNonStream = await mintPricedToken('codex-cli');
      const nonStream = await testFetch(`http://127.0.0.1:${proxyPort}/r/usage-route/v1/responses`, {
        method: 'POST', headers: { authorization: `Bearer ${tokenNonStream}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5-3', input: 'hi' }),
      });
      assert.equal(nonStream.status, 200);
      const nonStreamBody = await nonStream.json();
      // The emitted Responses object stays OpenAI-convention gross+details.
      assert.equal(nonStreamBody.usage.input_tokens, 1000);
      assert.equal(nonStreamBody.usage.input_tokens_details.cached_tokens, 600);
      // but the journaled telemetry is net. chatUsageToAnthropic carries
      // no cache-write tier for chat upstreams, so cacheWriteTokens is its 0.
      expectPricedRecord(await awaitCompletes(dataDir), { inputTokens: 400, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 50 });

      // Generation 2: a fresh journal for the stream half — minting the same
      // identity twice would trip resumeLostToken's stop on the replayed one.
      const tokenStream = await mintPricedToken('codex-cli', 2);
      const stream = await testFetch(`http://127.0.0.1:${proxyPort}/r/usage-route/v1/responses`, {
        method: 'POST', headers: { authorization: `Bearer ${tokenStream}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5-3', stream: true, input: 'hi' }),
      });
      assert.equal(stream.status, 200);
      await stream.text();
      expectPricedRecord(await awaitCompletes(dataDir, 2), { inputTokens: 400, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 50 });
    } finally {
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
      tokensMod.resetTokens();
      routesMod.resetRoutes();
      if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
      if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

// The stop +
// delta shape on the one [model-proxy] req line, driven end to end per face.
describe('finish= / delta_keys= log suffix through the real proxy', () => {
  it('a chat stream ending finish_reason:length driven through the Responses face logs finish=length and delta_keys=', async (t) => {
    tokensMod.resetTokens();
    routesMod.resetRoutes();
    t.after(() => { tokensMod.resetTokens(); routesMod.resetRoutes(); });

    const stub = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const frame = (o) => `data: ${JSON.stringify(o)}\n\n`;
        res.write(frame({ id: 'chatcmpl-x', model: 'x', choices: [{ index: 0, delta: { reasoning_content: 'think' } }] }));
        res.write(frame({ id: 'chatcmpl-x', model: 'x', choices: [{ index: 0, delta: { content: 'hi' } }] }));
        res.write(frame({ id: 'chatcmpl-x', model: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }));
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => stub.close(resolve)));

    routesMod.setRoutes([{
      id: 'fx0-resp',
      type: 'openai-compatible',
      base_url: `http://127.0.0.1:${stubPort}/v1`,
      upstream_apis: ['openai-chat'],
      headers: {},
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'sess-fx0', aliases: ['fx0-resp'], ttlMs: 60000 });
    const server = await proxy.start({ port: 0 });
    t.after(() => server.close());
    const port = server.address().port;

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    let resp;
    try {
      resp = await testFetch(`http://127.0.0.1:${port}/r/fx0-resp/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], stream: true }),
      });
      await resp.text(); // drain the SSE body so the finally-block log line has fired by assertion time
    } finally {
      console.log = origLog;
    }
    assert.equal(resp.status, 200);
    const line = logs.find((l) => l.includes('[model-proxy] req') && l.includes('alias=fx0-resp'));
    assert.ok(line, `expected a [model-proxy] req line; got:\n${logs.join('\n')}`);
    assert.ok(line.includes('finish=length'), line);
    assert.ok(line.includes('delta_keys='), line);
  });

  it('a chat stream driven through the ANTHROPIC face logs finish= on the req line', async (t) => {
    tokensMod.resetTokens();
    routesMod.resetRoutes();
    t.after(() => { tokensMod.resetTokens(); routesMod.resetRoutes(); });

    const stub = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const frame = (o) => `data: ${JSON.stringify(o)}\n\n`;
        res.write(frame({ id: 'chatcmpl-a', model: 'x', choices: [{ index: 0, delta: { reasoning_content: 'think' } }] }));
        res.write(frame({ id: 'chatcmpl-a', model: 'x', choices: [{ index: 0, delta: { content: 'hi' } }] }));
        res.write(frame({ id: 'chatcmpl-a', model: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }));
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => stub.close(resolve)));

    routesMod.setRoutes([{
      id: 'fx0-anth',
      type: 'openai-compatible',
      base_url: `http://127.0.0.1:${stubPort}/v1`,
      upstream_apis: ['openai-chat'],
      headers: {},
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'sess-fx0b', aliases: ['fx0-anth'], ttlMs: 60000 });
    const server = await proxy.start({ port: 0 });
    t.after(() => server.close());
    const port = server.address().port;

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    let resp;
    try {
      resp = await testFetch(`http://127.0.0.1:${port}/r/fx0-anth/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await resp.text(); // drain the SSE body so the finally-block log line has fired by assertion time
    } finally {
      console.log = origLog;
    }
    assert.equal(resp.status, 200);
    const line = logs.find((l) => l.includes('[model-proxy] req') && l.includes('alias=fx0-anth'));
    assert.ok(line, `expected a [model-proxy] req line; got:\n${logs.join('\n')}`);
    assert.ok(line.includes('face=anthropic'), line);
    assert.ok(line.includes('finish=length'), line);
  });
});

// Bounded observation of a review-requested generation through the REAL native relay (routed
// passthrough and the legacy OAuth path): exact wire bytes, exactly one finite diagnostic per
// cycle, presence/absence from the parsed bounded JSON side copy, and an interrupted stream
// that never claims complete/absent. Pure observer/diagnostic contracts live in
// tests/model-proxy-translate.test.js; the translated negotiation in
// tests-integration/model-proxy-face-selection.test.js.

/** The one finite diagnostic vocabulary, so a test can assert the exact line set. */
function autoReviewLines(lines) {
  return lines.filter((line) => line.startsWith('[model-proxy] auto_review '));
}

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

// The native relay needs an Anthropic-shaped route (the shared `withProxy` helper above is
// chat-translate only), so this fixture boots the real proxy against a local stub the test
// drives chunk by chunk.
async function withNativeProxy(upstreamHandler, testFn) {
  routesMod.resetRoutes();
  const stub = http.createServer(upstreamHandler);
  const stubPort = await pickPortNumber();
  await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
  routesMod.setRoutes([{
    id: 'fx1-native',
    type: 'anthropic',
    base_url: `http://127.0.0.1:${stubPort}/v1`,
    upstream_apis: ['anthropic-messages'],
    headers: {},
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
  }]);
  const token = tokensMod.mintWorkerToken({ ctmSessionId: 'fx1-native-sess', aliases: ['fx1-native'], ttlMs: 60000 });
  const server = await proxy.start({ port: 0 });
  try {
    // `server` is handed to the test so a client-disconnect case can observe the PROXY's own
    // response closing (a second 'request' listener) instead of sleeping: that event is the
    // deterministic handshake for "the downstream is gone".
    await testFn({ port: server.address().port, token, stubPort, server });
  } finally {
    // Idle keep-alive sockets (undici's pool on the client side, the proxy's global agent
    // on the upstream side) would otherwise hold close() open until their timeouts.
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    stub.closeAllConnections?.();
    await new Promise((resolve) => stub.close(resolve));
    routesMod.resetRoutes();
    tokensMod.resetTokens();
  }
}

function postNativeMessages({ port, token }, payload) {
  return testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

describe('native observation through the real relay', () => {
  it('relays the exact SSE bytes (unknown frames, tool id, safeguard_results) and logs exactly one presence line', async () => {
    const PROMPT_SENTINEL = 'fx1-prompt-sentinel-3f9a';
    const CONTEXT_SENTINEL = 'fx1-context-sentinel-51ce';
    const VERDICT_SENTINEL = 'fx1-verdict-sentinel-77b2';
    const frames = [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_a_sse', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_a_exact', name: 'Bash', input: {} } })}\n\n`,
      'event: future_extension\ndata: {"type":"future_extension","unknown_field":[1,2,3]}\n\n',
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use', safeguard_results: [{ type: 'auto_mode', allowed: false, note: VERDICT_SENTINEL }] }, usage: { output_tokens: 2 } })}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const upstreamBodies = [];
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          upstreamBodies.push(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.end(frames);
        });
      }, async ({ port, token }) => {
        const resp = await postNativeMessages({ port, token }, {
          model: 'x',
          max_tokens: 64,
          stream: true,
          messages: [{ role: 'user', content: PROMPT_SENTINEL }],
          safeguards: { option: 'server' },
          classifier_context: { note: CONTEXT_SENTINEL },
        });
        assert.equal(resp.status, 200);
        assert.equal(await resp.text(), frames, 'native SSE bytes reach the client unmodified, unknown frames included');
      });
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=native status=200 results=present completion=complete class=unknown review=requested refusal=none scope=none',
      ]);
      for (const line of lines) {
        assert.equal(line.includes(PROMPT_SENTINEL), false, `prompt text must never be logged: ${line}`);
        assert.equal(line.includes(CONTEXT_SENTINEL), false, `classified context must never be logged: ${line}`);
        assert.equal(line.includes(VERDICT_SENTINEL), false, `verdict text must never be logged: ${line}`);
        assert.equal(line.includes('toolu_a_exact'), false);
        assert.equal(line.includes('Bearer'), false);
        assert.equal(line.includes('sk-'), false);
      }
    });
    // The observation is read-only: the request still carries the client's own prompt and
    // safeguards field, unchanged.
    const forwarded = JSON.parse(upstreamBodies[0]);
    assert.equal(forwarded.messages[0].content, PROMPT_SENTINEL);
    assert.equal(forwarded.classifier_context.note, CONTEXT_SENTINEL);
    assert.deepEqual(forwarded.safeguards, { option: 'server' });
  });

  it('the first frame reaches the client while the upstream is still open (no whole-stream buffering)', async () => {
    const earlyFrame = `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `early-${'p'.repeat(8192)}` } })}\n\n`;
    const tailFrames = [
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', safeguard_results: null } })}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let upstreamFinished = false;
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy(async (req, res) => {
        req.resume();
        await new Promise((resolve) => req.on('end', resolve));
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(earlyFrame);
        // Held open until the TEST has seen that first frame arrive: a relay that buffered
        // the whole stream before writing would never let the read below resolve. The
        // connection teardown also releases it, so a failure cannot wedge cleanup.
        res.on('close', release);
        await gate;
        upstreamFinished = true;
        res.write(tailFrames);
        res.end();
      }, async ({ port, token }) => {
        const resp = await postNativeMessages({ port, token }, {
          model: 'x', max_tokens: 64, stream: true,
          messages: [{ role: 'user', content: 'hi' }],
          safeguards: {},
        });
        assert.equal(resp.status, 200);
        const reader = resp.body.getReader();
        const first = await reader.read();
        assert.ok(Buffer.from(first.value).toString('utf8').includes('early-'), 'the early frame arrived before the upstream finished');
        release();
        let rest = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          rest += Buffer.from(value).toString('utf8');
        }
        assert.ok(rest.includes('event: message_stop'), 'the terminal frame still arrives');
      });
      assert.equal(upstreamFinished, true);
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=native status=200 results=present completion=complete class=unknown review=requested refusal=none scope=none',
      ]);
    });
  });

  it('a native JSON review response reports presence, absence, and never a false absence on error or interruption', async () => {
    let respond = () => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'msg_a_json', safeguard_results: [{ type: 'auto_mode', allowed: true }] }),
    });
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          const next = respond();
          res.writeHead(next.status, { 'content-type': next.contentType });
          res.end(next.body);
        });
      }, async (target) => {
        const post = () => postNativeMessages(target, {
          model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: { mode: 'server' },
        });
        const present = await post();
        assert.equal(present.status, 200);
        assert.equal((await present.json()).safeguard_results.length, 1, 'the field itself is never rewritten');

        respond = () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'msg_a_plain', usage: { input_tokens: 2 } }) });
        const absent = await post();
        assert.equal(absent.status, 200);

        respond = () => ({ status: 500, contentType: 'application/json', body: JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream failure' } }) });
        const errored = await post();
        assert.equal(errored.status, 500);

        respond = () => ({ status: 200, contentType: 'application/json', body: '{"id":"truncated"' });
        const malformed = await post();
        assert.equal(malformed.status, 200);
        assert.equal(await malformed.text(), '{"id":"truncated"', 'a failed observation never alters the forwarded bytes');
      });
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=native status=200 results=present completion=complete class=unknown review=requested refusal=none scope=none',
        '[model-proxy] auto_review path=routed transport=native status=200 results=absent completion=complete class=unknown review=requested refusal=none scope=none',
        '[model-proxy] auto_review path=routed transport=native status=500 results=unobserved completion=complete class=unknown review=requested refusal=none scope=none',
        '[model-proxy] auto_review path=routed transport=native status=200 results=unobserved completion=incomplete class=unknown review=requested refusal=none scope=none',
      ]);
    });
  });

  it('an over-cap native JSON body is never retained (the crossing chunk clears the copy) and still reaches the client in full', async () => {
    const padding = 'x'.repeat(4 * 1024 * 1024);
    const payload = Buffer.from(JSON.stringify({ id: 'msg_a_big', safeguard_results: null, padding }));
    assert.ok(payload.length > 4 * 1024 * 1024, 'the fixture body must cross the 4MiB observation cap');
    const cap = 4 * 1024 * 1024;
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write(payload.subarray(0, cap)); // exactly the cap: retained
          res.write(payload.subarray(cap)); // crossing chunk: refused, and clears what was held
          res.end();
        });
      }, async (target) => {
        const resp = await postNativeMessages(target, { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: {} });
        assert.equal(resp.status, 200);
        const text = await resp.text();
        assert.equal(Buffer.byteLength(text), payload.length, 'every byte still reaches the client');
        assert.equal(sha256Hex(text), sha256Hex(payload));
      });
      // The body above is valid JSON that would parse to a present observation. Over-cap
      // evidence is never parsed from a partial prefix, so it stays unobserved; the unit
      // test (tests/model-proxy-translate.test.js) pins the clearing itself.
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=native status=200 results=unobserved completion=incomplete class=unknown review=requested refusal=none scope=none',
      ]);
    });
  });

  it('an upstream that dies mid-stream never logs complete/absent', async () => {
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const partial = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_a_die', usage: { input_tokens: 1 } } })}\n\n`
            + `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', safeguard_results: null } })}\n\n`;
          // Tear the connection down once those frames are flushed (no terminal frame, no
          // timer): the relay sees a read error rather than a clean end.
          res.write(partial, () => res.destroy());
        });
      }, async (target) => {
        const resp = await postNativeMessages(target, { model: 'x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }], safeguards: {} });
        assert.equal(resp.status, 200);
        await resp.text().catch(() => 'truncated');
      });
      const observed = autoReviewLines(lines);
      assert.equal(observed.length, 1, `exactly one diagnostic: ${JSON.stringify(lines)}`);
      // Partial evidence is unobserved/incomplete whether the socket died before or after
      // the frame carrying the field: never absent, never complete.
      assert.equal(observed[0], '[model-proxy] auto_review path=routed transport=native status=200 results=unobserved completion=incomplete class=unknown review=requested refusal=none scope=none');
    });
  });

  it('a native fetch failure logs exactly one unobserved diagnostic for the review request', async () => {
    routesMod.resetRoutes();
    // A leased-but-unbound port: the dial fails before any response exists.
    const deadPort = await pickPortNumber();
    routesMod.setRoutes([{
      id: 'fx1-unreachable',
      type: 'anthropic',
      base_url: `http://127.0.0.1:${deadPort}/v1`,
      upstream_apis: ['anthropic-messages'],
      headers: {},
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'fx1-unreachable-sess', aliases: ['fx1-unreachable'], ttlMs: 60000 });
    const server = await proxy.start({ port: 0 });
    try {
      await withConsoleLogSpy(async (lines) => {
        const resp = await testFetch(`http://127.0.0.1:${server.address().port}/r/fx1-unreachable/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: {} }),
        });
        assert.equal(resp.status, 502);
        await resp.json();
        assert.deepEqual(autoReviewLines(lines), [
          '[model-proxy] auto_review path=routed transport=native status=502 results=unobserved completion=unobserved class=unknown review=requested refusal=none scope=none',
        ]);
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      routesMod.resetRoutes();
      tokensMod.resetTokens();
    }
  });

  it('count_tokens and a native request without safeguards log no diagnostic at all', async () => {
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'msg_a_plain', usage: { input_tokens: 1, output_tokens: 1 } }));
        });
      }, async ({ port, token }) => {
        const plain = await postNativeMessages({ port, token }, { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(plain.status, 200);
        await plain.text();
        const counted = await testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages/count_tokens`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} }),
        });
        // count_tokens keeps its own behaviour; it is never a review request.
        assert.notEqual(counted.status, 400, `count_tokens must not negotiate the review: ${counted.status}`);
        await counted.text().catch(() => '');
        const unauthenticated = await testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [], safeguards: {} }),
        });
        assert.equal(unauthenticated.status, 401);
        await unauthenticated.text();
      });
      assert.deepEqual(autoReviewLines(lines), []);
    });
  });

  it('a native generation and count_tokens relay preserve the client\'s own query verbatim on the upstream URL', async () => {
    const seen = [];
    await withNativeProxy((req, res) => {
      seen.push(req.url);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_a_query', usage: { input_tokens: 1 } }));
      });
    }, async ({ port, token }) => {
      // The installed client's own query (`beta=true`) plus an encoded extension value: an
      // upstream that receives only the path answers without them.
      const query = '?beta=true&future_extension=%2B&redirect=%2F%2Fevil.example%2Fv1%2Fmessages';
      const generation = await testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages${query}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(generation.status, 200);
      await generation.text();

      const counted = await testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages/count_tokens${query}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(counted.status, 200);
      await counted.text();
    });
    // The stub is the only host ever dialed: the path-like encoded value above is carried as
    // query data on the configured route's own base URL, never resolved as a location.
    const expectedQuery = '?beta=true&future_extension=%2B&redirect=%2F%2Fevil.example%2Fv1%2Fmessages';
    assert.deepEqual(seen, [`/v1/messages${expectedQuery}`, `/v1/messages/count_tokens${expectedQuery}`]);
  });

  it('a native SSE client that disconnects mid-stream is never reported complete', async () => {
    const head = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_a_cut_sse', usage: { input_tokens: 1 } } })}\n\n`;
    const tail = [
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', safeguard_results: null }, usage: { output_tokens: 2 } })}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    let releaseUpstream;
    const upstreamGate = new Promise((resolve) => { releaseUpstream = resolve; });
    let upstreamFinished = false;
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          res.on('error', () => {});
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(head);
          // The downstream abort above may have torn this response down already; the gate is
          // an ORDERING device, so a failed post-abort write is not this test's subject.
          upstreamGate.then(() => {
            upstreamFinished = true;
            try { res.end(tail); } catch { /* aborted by the proxy */ }
          });
        });
      }, async ({ port, token, server }) => {
        // Deterministic handshake: the PROXY's own response for this request is observed
        // closing before the upstream is released, so "the client was gone first" is an
        // ordering fact rather than a timing guess. The wait is on that real event, and it is
        // bounded, so a broken handshake fails loudly instead of hanging to the tier budget.
        let downstreamObserved = false;
        server.on('request', (req, res) => {
          res.once('close', () => { if (!res.writableEnded) downstreamObserved = true; });
        });
        const abort = new AbortController();
        const response = await testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }], safeguards: {},
          }),
          signal: abort.signal,
        });
        assert.equal(response.status, 200);
        const reader = response.body.getReader();
        const first = await reader.read();
        assert.ok(Buffer.from(first.value).toString('utf8').includes('event: message_start'), 'the early frame reached the client first');
        abort.abort();
        await reader.read().catch(() => {});
        await waitFor(() => downstreamObserved, { label: 'the proxy observed its downstream closing (native SSE)' });
        releaseUpstream();
        await waitFor(() => autoReviewLines(lines).length >= 1, { label: 'native SSE disconnect diagnostic' });
        assert.equal(upstreamFinished, true, 'the upstream completed after the client left (ordering, not a delivery claim)');
      });
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=native status=200 results=unobserved completion=incomplete class=unknown review=requested refusal=none scope=none',
      ]);
    });
  });

  it('a native response whose `end` throws publishes exactly one unobserved fallback, never a complete verdict', async () => {
    // The upstream answered a complete, parseable body that DOES carry a result field, so
    // "present/complete" is what the observation saw. The relay still must not publish that as a
    // verdict when its own `end` fails: the client never received the response.
    const payload = JSON.stringify({ id: 'msg_a_end_throw', safeguard_results: [{ type: 'auto_mode', allowed: true }] });
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          res.on('error', () => {});
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(payload);
        });
      }, async ({ port, token, server }) => {
        // Inject the failure into the PROXY's own response object before its relay reaches the
        // end of the body. The proxy's own handler runs first and yields on reading the request
        // body, so this listener always patches `end` before the relay calls it.
        const endError = new Error('fx1-injected-end-failure');
        server.on('request', (req, res) => {
          res.end = () => { throw endError; };
        });
        // The HEADERS do arrive -- the relay wrote them before `end` failed -- so a flag set on
        // fetch resolution would prove nothing. The unfinished thing is the BODY: it reaches EOF
        // only if the response really completes, so the client must read it to completion. Both
        // fulfil and reject paths are absorbed, so the fixture's teardown can close the connection
        // without leaving an unhandled rejection.
        let bodySettled = false;
        testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: { option: 'server' },
          }),
        }).then(
          (response) => response.text(),
          () => null,
        ).then(
          () => { bodySettled = true; },
          () => { bodySettled = true; },
        );
        await waitFor(() => autoReviewLines(lines).length >= 1, { label: 'native end-failure fallback' });
        assert.equal(bodySettled, false, 'the client body never reached EOF: the response was never finished');
      });
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=native status=200 results=unobserved completion=unobserved class=unknown review=requested refusal=none scope=none',
      ], 'exactly one fallback line, and never a present/complete claim for an undelivered response');
      assert.equal(lines.join('\n').includes('fx1-injected-end-failure'), false, 'no raw error text reaches the line');
    });
  });

  it('a native JSON client that disconnects mid-body is never reported complete', async () => {
    const payload = JSON.stringify({ id: 'msg_a_cut_json', safeguard_results: [{ type: 'auto_mode', allowed: true }] });
    const half = Math.floor(payload.length / 2);
    let releaseUpstream;
    const upstreamGate = new Promise((resolve) => { releaseUpstream = resolve; });
    let upstreamFinished = false;
    await withConsoleLogSpy(async (lines) => {
      await withNativeProxy((req, res) => {
        req.resume();
        req.on('end', () => {
          res.on('error', () => {});
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write(payload.slice(0, half));
          upstreamGate.then(() => {
            upstreamFinished = true;
            try { res.end(payload.slice(half)); } catch { /* aborted by the proxy */ }
          });
        });
      }, async ({ port, token, server }) => {
        let downstreamObserved = false;
        server.on('request', (req, res) => {
          res.once('close', () => { if (!res.writableEnded) downstreamObserved = true; });
        });
        const abort = new AbortController();
        const response = await testFetch(`http://127.0.0.1:${port}/r/fx1-native/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: { option: 'server' },
          }),
          signal: abort.signal,
        });
        assert.equal(response.status, 200);
        const reader = response.body.getReader();
        const first = await reader.read();
        const firstText = Buffer.from(first.value).toString('utf8');
        assert.ok(firstText.length > 0 && payload.startsWith(firstText), `the first half arrived before the disconnect: ${firstText}`);
        abort.abort();
        await reader.read().catch(() => {});
        await waitFor(() => downstreamObserved, { label: 'the proxy observed its downstream closing (native JSON)' });
        releaseUpstream();
        await waitFor(() => autoReviewLines(lines).length >= 1, { label: 'native JSON disconnect diagnostic' });
        assert.equal(upstreamFinished, true, 'the upstream completed after the client left (ordering, not a delivery claim)');
      });
      // The whole body carried a result field, and it still is not claimed: a client that left
      // before its response finished cannot be reported as a complete observation.
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=native status=200 results=unobserved completion=incomplete class=unknown review=requested refusal=none scope=none',
      ]);
    });
  });
});

describe('legacy OAuth relay observation', () => {
  const LEGACY_SSE = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_legacy_sse', usage: { input_tokens: 2 } } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`,
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    'event: message_delta\ndata: {"type":"mess', // a partial tail after a valid terminal pair
  ].join('');

  it('one diagnostic per review-requested legacy generation, none otherwise, with the raw bytes and credential untouched', async () => {
    const PROMPT_SENTINEL = 'legacy-prompt-sentinel-b41c';
    const VERDICT_SENTINEL = 'legacy-verdict-sentinel-9d0e';
    const originalFetch = global.fetch;
    const originalApiKey = process.env.ANTHROPIC_API_KEY;
    const forwarded = [];
    const jsonBody = JSON.stringify({ id: 'msg_legacy_json', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], safeguard_results: [{ type: 'auto_mode', note: VERDICT_SENTINEL }] });
    const stub = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const url = new URL(req.url, 'http://legacy-stub');
        forwarded.push({ pathname: url.pathname, caseName: url.searchParams.get('case'), raw: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
        if (url.pathname !== '/v1/messages') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: 3 }));
          return;
        }
        if (url.searchParams.get('case') === 'sse') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(LEGACY_SSE);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(jsonBody);
      });
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    routesMod.resetRoutes();
    // A token env value short-circuits the resolver before any keychain read; the global
    // fetch fake is scoped to this test and restores both in `finally`.
    process.env.ANTHROPIC_API_KEY = 'sk-ant-oat-fx1-fixture-token';
    global.fetch = (input, init) => {
      const target = String(input);
      assert.ok(target.startsWith('https://api.anthropic.com/'), `the legacy relay dials its fixed base, got ${target}`);
      if (target.includes('case=refused')) return Promise.reject(new Error('simulated upstream dial failure'));
      return testFetch(target.replace('https://api.anthropic.com', `http://127.0.0.1:${stubPort}`), init);
    };
    let server;
    try {
      server = await proxy.start({ port: 0, clientSecret: 'legacy-relay-fixture-secret' });
      const port = server.address().port;
      // The client->proxy hop always uses the REAL fetch: `global.fetch` is replaced below
      // for the relay's fixed api.anthropic.com outbound hop only, and a client call routed
      // through that replacement would be rewritten to the wrong host (or trip its assert).
      const simplePost = (path, body) => testFetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'legacy-relay-fixture-secret' },
        body: JSON.stringify(body),
      });
      await withConsoleLogSpy(async (lines) => {
        const reviewJson = await simplePost('/v1/messages?case=json', {
          model: 'x', max_tokens: 16, stream: false,
          messages: [{ role: 'user', content: PROMPT_SENTINEL }],
          safeguards: { option: 'server' },
        });
        assert.equal(reviewJson.status, 200);
        assert.equal(await reviewJson.text(), jsonBody, 'the legacy relay returns the raw upstream bytes');

        const reviewSse = await simplePost('/v1/messages?case=sse', {
          model: 'x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }], safeguards: {},
        });
        assert.equal(reviewSse.status, 200);
        assert.equal(await reviewSse.text(), LEGACY_SSE);

        const notReview = await simplePost('/v1/messages', { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(notReview.status, 200);
        await notReview.text();

        const countTokens = await simplePost('/v1/messages/count_tokens', { model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} });
        assert.equal(countTokens.status, 200);
        await countTokens.text();

        const refused = await simplePost('/v1/messages?case=refused', { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: {} });
        assert.equal(refused.status, 502, 'a dial failure keeps its existing 502 behaviour');
        await refused.json();

        assert.deepEqual(autoReviewLines(lines), [
          '[model-proxy] auto_review path=legacy transport=native status=200 results=present completion=complete class=unknown review=requested refusal=none scope=none',
          '[model-proxy] auto_review path=legacy transport=native status=200 results=unobserved completion=incomplete class=unknown review=requested refusal=none scope=none',
          '[model-proxy] auto_review path=legacy transport=native status=502 results=unobserved completion=unobserved class=unknown review=requested refusal=none scope=none',
        ]);
        for (const line of lines) {
          assert.equal(line.includes(PROMPT_SENTINEL), false, `prompt text must never be logged: ${line}`);
          assert.equal(line.includes(VERDICT_SENTINEL), false, `verdict text must never be logged: ${line}`);
        }
      });
    } finally {
      global.fetch = originalFetch;
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = originalApiKey;
      if (server) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
      stub.closeAllConnections?.();
      await new Promise((resolve) => stub.close(resolve));
      routesMod.resetRoutes();
    }
    // Wire untouched: the client's own request bytes, prompt included, reached the upstream,
    // and the OAuth bearer was still injected by the relay.
    const first = forwarded.find((hit) => hit.caseName === 'json');
    assert.equal(first.pathname, '/v1/messages');
    assert.equal(JSON.parse(first.raw).messages[0].content, PROMPT_SENTINEL);
    assert.deepEqual(JSON.parse(first.raw).safeguards, { option: 'server' });
    assert.equal(first.headers.authorization, 'Bearer sk-ant-oat-fx1-fixture-token');
    assert.match(String(first.headers['anthropic-beta']), /oauth-2025-04-20/);
  });

  it('a legacy client that disconnects mid-stream is never reported complete, even though the upstream then finishes normally', async () => {
    // This relay has NO abort signal at all, and `res.write` on a response whose connection
    // is gone is not guaranteed to throw -- so this is the case where the premature
    // downstream closure itself has to be tracked: the upstream below runs to its own normal
    // end (full terminal frame pair included) AFTER the client left.
    const originalFetch = global.fetch;
    const originalApiKey = process.env.ANTHROPIC_API_KEY;
    const head = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_legacy_cut', usage: { input_tokens: 1 } } })}\n\n`;
    const tail = [
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', safeguard_results: [{ type: 'auto_mode', allowed: true }] }, usage: { output_tokens: 2 } })}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    let releaseUpstream;
    const upstreamGate = new Promise((resolve) => { releaseUpstream = resolve; });
    let upstreamFinished = false;
    const stub = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(head);
        upstreamGate.then(() => {
          upstreamFinished = true;
          res.end(tail);
        });
      });
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    routesMod.resetRoutes();
    process.env.ANTHROPIC_API_KEY = 'sk-ant-' + 'oat-fx1-disconnect';
    global.fetch = (input, init) => {
      const target = String(input);
      assert.ok(target.startsWith('https://api.anthropic.com/'), `the legacy relay dials its fixed base, got ${target}`);
      return testFetch(target.replace('https://api.anthropic.com', `http://127.0.0.1:${stubPort}`), init);
    };
    let server;
    try {
      server = await proxy.start({ port: 0, clientSecret: 'legacy-relay-fixture-secret' });
      const port = server.address().port;
      await withConsoleLogSpy(async (lines) => {
        // Deterministic handshake: the PROXY's own response for this request is observed
        // closing before the upstream is released (bounded, so a broken handshake fails
        // loudly rather than hanging to the tier budget).
        let downstreamObserved = false;
        server.on('request', (req, res) => {
          res.once('close', () => { if (!res.writableEnded) downstreamObserved = true; });
        });
        const abort = new AbortController();
        const response = await testFetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'legacy-relay-fixture-secret' },
          body: JSON.stringify({
            model: 'x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }], safeguards: {},
          }),
          signal: abort.signal,
        });
        assert.equal(response.status, 200);
        const reader = response.body.getReader();
        const first = await reader.read();
        assert.ok(Buffer.from(first.value).toString('utf8').includes('event: message_start'), 'the first frame reached the client');
        abort.abort();
        await reader.read().catch(() => {});
        await waitFor(() => downstreamObserved, { label: 'the proxy observed its downstream closing (legacy relay)' });
        releaseUpstream();
        await waitFor(() => autoReviewLines(lines).length >= 1, { label: 'legacy disconnect diagnostic' });
        assert.equal(upstreamFinished, true, 'the upstream reached its own normal end after the client left');
        assert.deepEqual(autoReviewLines(lines), [
          '[model-proxy] auto_review path=legacy transport=native status=200 results=unobserved completion=incomplete class=unknown review=requested refusal=none scope=none',
        ]);
      });
    } finally {
      global.fetch = originalFetch;
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = originalApiKey;
      if (server) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
      stub.closeAllConnections?.();
      await new Promise((resolve) => stub.close(resolve));
      routesMod.resetRoutes();
    }
  });
});

// A locally enforced stop must leave the proxy as 400 invalid_request_error carrying the stop's own
// stable code -- the installed CLI renders a 403 as "Failed to authenticate" -- with no retry and no
// provider call, while a binding mismatch and the provider's OWN 403 keep exactly today's response.
// Everything below runs through the real dispatcher, a real port and a real upstream; the injected
// clock keeps every deadline deterministic (no real sleep, no real-clock verdict).
describe('local budget stops are protocol refusals on the real proxy boundary', () => {
  const ROUTE_REASONING_PARAMS = { low: {}, medium: {}, xhigh: {}, off: {} };
  const ANTHROPIC_REPLY = { id: 'msg_a', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } };
  const RESPONSES_REPLY = { id: 'resp_a', object: 'response', status: 'completed', output: [], usage: {} };
  const PROVIDER_ERROR = { type: 'error', error: { type: 'permission_error', message: 'the provider refused this key' } };
  const POLICY = {
    revision: 'fx1-protocol-v1', maxProviderRequests: 5, maxOutputTokensTotal: 100000,
    maxOutputTokensPerRequest: 8192, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 600000,
  };
  const ANTHROPIC_PAYLOAD = { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
  const RESPONSES_PAYLOAD = { model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };

  // One clock with two independent readings: `wall` is the epoch (it includes host sleep), `awake`
  // is OS uptime (it does not).
  const makeClock = () => {
    const readings = { wall: 1_000_000, awake: 100 };
    return { readings, clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' } };
  };

  // One real proxy plus one real upstream per test. The upstream records every dial, so a refusal
  // that must not reach a provider is proven by the count rather than by the response alone.
  async function startWorld({ routeId, upstreamApis, reply }) {
    routesMod.resetRoutes();
    tokensMod.resetTokens();
    const dials = [];
    const upstream = http.createServer((req, res) => {
      dials.push(req.url);
      req.resume();
      req.on('error', () => {});
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
    const upstreamPort = await pickPortNumber();
    await new Promise((resolve) => upstream.listen(upstreamPort, '127.0.0.1', resolve));
    routesMod.setRoutes([{
      id: routeId, type: 'test', base_url: `http://127.0.0.1:${upstreamPort}/v1`,
      upstream_apis: upstreamApis, headers: {}, reasoning_params: ROUTE_REASONING_PARAMS,
    }]);
    const port = await pickPortNumber();
    const server = await proxy.start({ port, adminSecret: null });
    return {
      dials,
      port,
      post: (suffix, token, payload) => testFetch(`http://127.0.0.1:${port}/r/${routeId}${suffix}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      close: async () => {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        upstream.closeAllConnections?.();
        await new Promise((resolve) => upstream.close(resolve));
        routesMod.resetRoutes();
        tokensMod.resetTokens();
      },
    };
  }

  // A non-UUID session id keeps the budget in memory (no journal, no data dir) while every rule
  // under test -- binding, limits, stops -- stays the production one.
  const mint = (routeId, suffix, { harness, policy = POLICY, clock, carry } = {}) => tokensMod.mintWorkerToken({
    ctmSessionId: `fx1-${suffix}`, aliases: [routeId], ttlMs: 60000, generation: 1,
    modelId: 'x', routeId, harness, policyRevision: policy.revision, policy,
    ...(clock ? { clock } : {}), ...(carry ? { carry } : {}),
  });

  it('the Anthropic face answers an exhausted request budget with 400 invalid_request_error, its own code, no retry and no second provider call', async () => {
    const world = await startWorld({ routeId: 'fx1-anth', upstreamApis: ['anthropic-messages'], reply: { status: 200, body: ANTHROPIC_REPLY } });
    try {
      const { clock } = makeClock();
      const token = mint('fx1-anth', 'request-budget', { harness: 'claude-code', clock, policy: { ...POLICY, maxProviderRequests: 1 } });

      const admitted = await world.post('/v1/messages', token, ANTHROPIC_PAYLOAD);
      assert.equal(admitted.status, 200, await admitted.text());
      assert.equal(world.dials.length, 1, 'the admitted request reached the provider');
      // this one admission IS the generation's finalizing request, so wait for its
      // completion to be recorded (its reservation released) before the refusal below -- otherwise
      // the refusal would honestly be the in-flight-final guard instead of the exhausted budget.
      await waitFor(() => tokensMod.budgetSnapshot(token).reservedOutputTokens === 0);

      const refused = await world.post('/v1/messages', token, ANTHROPIC_PAYLOAD);
      assert.equal(refused.status, 400, 'a local stop is not an authentication failure');
      assert.equal(refused.headers.get('x-should-retry'), 'false', 'no client may retry a spent budget');
      const body = await refused.json();
      assert.equal(body.type, 'error');
      assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message', 'type']);
      assert.equal(body.error.type, 'invalid_request_error');
      assert.equal(body.error.code, 'provider_request_budget', 'the stop kind stays the machine reason');
      assert.equal(typeof body.error.message, 'string');
      assert.doesNotMatch(body.error.message, /authenticat|unauthoriz|api[-_ ]?key|bearer/i);
      assert.match(body.error.message, /provider_request_budget/, 'the CLI renders the message, so it names the reason');
      assert.equal(world.dials.length, 1, 'a refused request dials no provider');
      const snapshot = tokensMod.budgetSnapshot(token);
      assert.equal(snapshot.stop.kind, 'provider_request_budget');
      assert.equal(snapshot.requestCount, 1, 'the refusal reserved nothing');
    } finally {
      await world.close();
    }
  });

  it('the active deadline, the absolute lifetime, a failed local clock and an exhausted output budget each answer 400 with their own machine reason and zero provider calls', async () => {
    const world = await startWorld({ routeId: 'fx1-anth-stop', upstreamApis: ['anthropic-messages'], reply: { status: 200, body: ANTHROPIC_REPLY } });
    try {
      const active = makeClock();
      const activeToken = mint('fx1-anth-stop', 'active-deadline', { harness: 'claude-code', clock: active.clock, policy: { ...POLICY, deadlineMs: 1000 } });
      active.readings.awake += 1000; // exactly the active allowance, with no wall time at all
      const deadlineStop = await world.post('/v1/messages', activeToken, ANTHROPIC_PAYLOAD);

      const absolute = makeClock();
      const absoluteToken = mint('fx1-anth-stop', 'absolute-lifetime', { harness: 'claude-code', clock: absolute.clock });
      absolute.readings.wall += 24 * 60 * 60 * 1000; // the 24 h absolute lifetime; the active allowance is untouched
      const absoluteStop = await world.post('/v1/messages', absoluteToken, ANTHROPIC_PAYLOAD);

      const clockToken = mint('fx1-anth-stop', 'clock-fault', {
        harness: 'claude-code',
        clock: { wallNow: () => 1_000_000, awakeNow: () => { throw new Error('the native awake clock failed to load'); }, source: 'injected' },
      });
      const clockStop = await world.post('/v1/messages', clockToken, ANTHROPIC_PAYLOAD);

      const outputToken = mint('fx1-anth-stop', 'output-budget', {
        harness: 'claude-code', clock: makeClock().clock, policy: { ...POLICY, maxOutputTokensTotal: 16 },
        carry: { priorRequests: 0, priorOutputTokens: 16, startLease: 1, leaseCeiling: 4 },
      });
      const outputStop = await world.post('/v1/messages', outputToken, ANTHROPIC_PAYLOAD);

      const codes = [];
      for (const [index, response] of [deadlineStop, absoluteStop, clockStop, outputStop].entries()) {
        assert.equal(response.status, 400, `stop ${index}`);
        assert.equal(response.headers.get('x-should-retry'), 'false', `stop ${index}`);
        const body = await response.json();
        assert.equal(body.error.type, 'invalid_request_error', `stop ${index}`);
        codes.push(body.error.code);
      }
      assert.deepEqual(codes, ['worker_deadline_exceeded', 'worker_absolute_deadline_exceeded', 'worker_clock_unavailable', 'provider_output_budget']);
      assert.equal(world.dials.length, 0, 'no refused request dials the provider');
    } finally {
      await world.close();
    }
  });

  it('the Responses face carries the same refusal in its own envelope schema, also without dialing', async () => {
    const world = await startWorld({ routeId: 'fx1-resp', upstreamApis: ['openai-responses'], reply: { status: 200, body: RESPONSES_REPLY } });
    try {
      const { clock } = makeClock();
      const token = mint('fx1-resp', 'responses-budget', { harness: 'codex-cli', clock, policy: { ...POLICY, maxProviderRequests: 1 } });

      const admitted = await world.post('/v1/responses', token, RESPONSES_PAYLOAD);
      assert.equal(admitted.status, 200, await admitted.text());
      assert.equal(world.dials.length, 1);
      // same barrier as above -- the single admission is the finalization, and its
      // completion must be recorded before the exhausted-budget refusal is the one under test.
      await waitFor(() => tokensMod.budgetSnapshot(token).reservedOutputTokens === 0);

      const refused = await world.post('/v1/responses', token, RESPONSES_PAYLOAD);
      assert.equal(refused.status, 400);
      assert.equal(refused.headers.get('x-should-retry'), 'false');
      const body = await refused.json();
      assert.deepEqual(Object.keys(body), ['error'], 'the Responses envelope keeps its own schema');
      assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message', 'type']);
      assert.equal(body.error.type, 'invalid_request_error');
      assert.equal(body.error.code, 'provider_request_budget');
      assert.equal(typeof body.error.message, 'string');
      assert.match(body.error.message, /provider_request_budget/, 'the Responses message names the reason too');
      assert.equal(world.dials.length, 1, 'the refused Responses request never dials');
    } finally {
      await world.close();
    }
  });

  it('a missing token, a binding mismatch and the provider\'s own 403 keep exactly today\'s responses', async (t) => {
    const world = await startWorld({ routeId: 'fx1-anth-403', upstreamApis: ['anthropic-messages'], reply: { status: 403, body: PROVIDER_ERROR } });
    try {
      const noToken = await testFetch(`http://127.0.0.1:${world.port}/r/fx1-anth-403/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ANTHROPIC_PAYLOAD),
      });
      assert.equal(noToken.status, 401, 'authentication is still 401, decided before any budget');
      assert.equal(noToken.headers.get('x-should-retry'), null);
      assert.equal((await noToken.json()).error.type, 'authentication_error');

      const { clock } = makeClock();
      const token = mint('fx1-anth-403', 'binding', { harness: 'claude-code', clock, policy: { ...POLICY, maxProviderRequests: 2 } });
      const mismatch = await world.post('/v1/messages', token, { ...ANTHROPIC_PAYLOAD, model: 'other-model' });
      assert.equal(mismatch.status, 403, 'a token identity mismatch is still 403');
      assert.equal(mismatch.headers.get('x-should-retry'), null);
      assert.deepEqual(await mismatch.json(), { type: 'error', error: { type: 'worker_token_binding_mismatch', message: 'worker_token_binding_mismatch' } });
      assert.equal(world.dials.length, 0, 'a binding mismatch dials no provider');

      const lostBinding = t.mock.method(tokensMod, 'admitRequest', async () => ({ accepted: false, code: 'worker_token_lost' }));
      try {
        const lost = await world.post('/v1/messages', token, ANTHROPIC_PAYLOAD);
        assert.equal(lost.status, 403);
        assert.equal(lost.headers.get('x-should-retry'), null);
        assert.deepEqual(await lost.json(), { type: 'error', error: { type: 'worker_token_lost', message: 'worker_token_lost' } });
        assert.equal(world.dials.length, 0);
      } finally { lostBinding.mock.restore(); }

      const providerForbidden = await world.post('/v1/messages', token, ANTHROPIC_PAYLOAD);
      assert.equal(providerForbidden.status, 403, 'the provider\'s own 403 is relayed, never rewritten as a local stop');
      assert.equal(providerForbidden.headers.get('x-should-retry'), null, 'CTM adds no retry directive to an upstream refusal');
      assert.deepEqual(await providerForbidden.json(), PROVIDER_ERROR);
      assert.equal(world.dials.length, 1);
    } finally {
      await world.close();
    }
  });
});

// The bounded finalization end to end through the real dispatcher and a real
// upstream. ONE working request is byte-unchanged; the NEXT admission -- with the active allowance
// nearly spent on an injected clock, so the boundary is deterministic -- reaches the provider as the
// report instruction with `tool_choice: none` and the 8192 cap; a request racing that admitted final
// one is refused WITHOUT a durable stop (the final response still completes); and once it has
// completed, a further request records the terminal refusal. No real time passes.
describe('the bounded finalization request on the real proxy boundary', () => {
  const ROUTE_REASONING_PARAMS = { low: {}, medium: {}, xhigh: {}, off: {} };
  const REPLY = { id: 'msg_b', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'the report' }], stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 3 } };
  const POLICY = {
    revision: 'fx3-finalization-v1', maxProviderRequests: 8, maxOutputTokensTotal: 100000,
    maxOutputTokensPerRequest: 64000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 600000,
  };
  const payload = () => ({
    model: 'x', max_tokens: 32000, tool_choice: { type: 'auto' },
    tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: {} } }],
    thinking: { type: 'enabled', budget_tokens: 4096 },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'do the task' }] }],
  });
  const { FINALIZATION_INSTRUCTION } = require('../lib/model-proxy/worker-finalization');

  // One real proxy plus one real stub upstream per case (leased ports, no real provider): the upstream
  // records every dial AND every forwarded body, so "refused before any provider call" and "the wire
  // really carried this" are measured rather than inferred from the client-visible answer.
  async function startWire({ routeId, upstreamApis, reply }) {
    routesMod.resetRoutes();
    tokensMod.resetTokens();
    const dials = [];
    const bodies = [];
    const upstream = http.createServer((req, res) => {
      dials.push(req.url);
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('error', () => {});
      req.on('end', () => {
        if (chunks.length) bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    const upstreamPort = await pickPortNumber();
    await new Promise((resolve) => upstream.listen(upstreamPort, '127.0.0.1', resolve));
    routesMod.setRoutes([{
      id: routeId, type: 'test', base_url: `http://127.0.0.1:${upstreamPort}/v1`,
      upstream_apis: upstreamApis, headers: {}, reasoning_params: ROUTE_REASONING_PARAMS,
    }]);
    const port = await pickPortNumber();
    const server = await proxy.start({ port, adminSecret: null });
    return {
      dials, bodies,
      post: (suffix, token, payloadBody) => testFetch(`http://127.0.0.1:${port}/r/${routeId}${suffix}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payloadBody),
      }),
      close: async () => {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        upstream.closeAllConnections?.();
        await new Promise((resolve) => upstream.close(resolve));
        routesMod.resetRoutes();
        tokensMod.resetTokens();
      },
    };
  }
  // A non-UUID session id keeps the budget in memory (no journal, no data dir) while every rule under
  // test -- binding, limits, phases, stops -- stays the production one.
  const mintWire = (routeId, suffix, { harness, policy = POLICY, clock } = {}) => tokensMod.mintWorkerToken({
    ctmSessionId: `fx3-wire-${suffix}`, aliases: [routeId], ttlMs: 60000, generation: 1,
    modelId: 'x', routeId, harness, policyRevision: policy.revision, policy,
    ...(clock ? { clock } : {}),
  });

  it('the finalizing request carries the instruction, tool_choice none and the cap; a concurrent one is refused without cancelling it', async () => {
    const { FINALIZATION_INSTRUCTION } = require('../lib/model-proxy/worker-finalization');
    routesMod.resetRoutes();
    tokensMod.resetTokens();
    const bodies = [];
    let releaseFinal = () => {};
    const finalGate = new Promise((resolve) => { releaseFinal = resolve; });
    let announceFinal = () => {};
    const finalArrived = new Promise((resolve) => { announceFinal = resolve; });
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', async () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        // The SECOND dial is the admitted finalization. Hold it open so the concurrent request
        // really does race an IN-FLIGHT final response (a causal barrier, never a delay).
        if (bodies.length === 2) { announceFinal(); await finalGate; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(REPLY));
      });
    });
    const routeId = 'fx3-final';
    const upstreamPort = await pickPortNumber();
    await new Promise((resolve) => upstream.listen(upstreamPort, '127.0.0.1', resolve));
    routesMod.setRoutes([{
      id: routeId, type: 'test', base_url: `http://127.0.0.1:${upstreamPort}/v1`,
      upstream_apis: ['anthropic-messages'], headers: {}, reasoning_params: ROUTE_REASONING_PARAMS,
    }]);
    const port = await pickPortNumber();
    const server = await proxy.start({ port, adminSecret: null });
    try {
      const readings = { wall: 1_000_000, awake: 100 };
      const token = tokensMod.mintWorkerToken({
        ctmSessionId: 'fx3-finalization-session', aliases: [routeId], ttlMs: 60000, generation: 1,
        modelId: 'x', routeId, harness: 'claude-code', policyRevision: POLICY.revision, policy: POLICY,
        clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' },
      });
      const post = () => testFetch(`http://127.0.0.1:${port}/r/${routeId}/v1/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload()),
      });

      const working = await post();
      // the response body is consumed exactly ONCE. Reading it twice throws "Body is already
      // read", and the status message below wants the raw evidence anyway.
      const workingBody = await working.text();
      assert.equal(working.status, 200, workingBody);
      assert.equal(bodies.length, 1);
      assert.deepEqual(bodies[0].tool_choice, { type: 'auto' }, 'a working request keeps the caller\'s tool_choice');
      assert.equal(bodies[0].messages.length, 1, 'and gains no instruction');
      assert.equal(bodies[0].max_tokens, 32000, 'and keeps its own cap while the allowance lasts');
      assert.deepEqual(bodies[0].thinking, { type: 'enabled', budget_tokens: 4096 });

      // 560000 of the 600000ms active allowance spent: the next admission is the finalization.
      readings.awake += 560000;
      const finalizing = post();
      await finalArrived;
      assert.equal(bodies.length, 2);
      assert.deepEqual(bodies[1].messages.at(-1), { role: 'user', content: [{ type: 'text', text: FINALIZATION_INSTRUCTION }] });
      assert.deepEqual(bodies[1].messages[0].content[0].text, 'do the task', 'the caller\'s own history is untouched');
      assert.deepEqual(bodies[1].tool_choice, { type: 'none' }, 'the Anthropic face is told to call no tool');
      assert.equal(bodies[1].max_tokens, 8192, 'the finalization cap bounds the request');
      assert.deepEqual(bodies[1].thinking, { type: 'enabled', budget_tokens: 4096 }, 'a configured thinking budget is preserved, never lowered');
      assert.equal(bodies[1].tools.length, 1, 'the tool definitions survive');

      const concurrent = await post();
      assert.equal(concurrent.status, 400, 'a local refusal is not an authentication failure');
      assert.equal(concurrent.headers.get('x-should-retry'), 'false');
      const refusal = await concurrent.json();
      assert.equal(refusal.error.type, 'invalid_request_error');
      assert.equal(refusal.error.code, 'worker_finalization_exhausted');
      assert.match(refusal.error.message, /worker_finalization_exhausted/, 'the CLI renders the message, so it names the reason');
      assert.equal(bodies.length, 2, 'the concurrent refusal dialed nothing');
      const inFlight = tokensMod.budgetSnapshot(token);
      assert.equal(inFlight.stop, null, 'no stop was recorded, so the admitted final response is not cancelled');
      assert.equal(inFlight.requestCount, 2, 'and no extra request was granted');
      assert.equal(inFlight.phase, 'finalizing');

      releaseFinal();
      const report = await finalizing;
      assert.equal(report.status, 200, 'the admitted final response still completes');
      assert.equal((await report.json()).content[0].text, 'the report');

      // Once the admitted final request has COMPLETED, the refusal is the terminal one.
      await waitFor(() => tokensMod.budgetSnapshot(token).reservedOutputTokens === 0);
      const after = await post();
      assert.equal(after.status, 400);
      assert.equal(after.headers.get('x-should-retry'), 'false');
      assert.equal((await after.json()).error.code, 'worker_finalization_exhausted');
      assert.equal(bodies.length, 2, 'and still dials nothing');
      assert.equal(tokensMod.budgetSnapshot(token).stop.kind, 'worker_finalization_exhausted', 'the post-completion refusal is the terminal one');
    } finally {
      releaseFinal();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      upstream.closeAllConnections?.();
      await new Promise((resolve) => upstream.close(resolve));
      routesMod.resetRoutes();
      tokensMod.resetTokens();
    }
  });

  // the Responses face's own wire, end to end. The stub upstream keeps the last
  // request body, so the finalizing input item, the string tool_choice and the 8192 cap are read off
  // the wire -- and the opaque provider state (`previous_response_id`, reasoning items with their
  // encrypted content, function-call/result items) is proven byte-unchanged rather than assumed.
  it('the Responses wire carries the finalizing instruction, tool_choice none and the cap with the opaque history unchanged', async () => {
    const world = await startWire({
      routeId: 'fx3-wire-resp', upstreamApis: ['openai-responses'],
      reply: { status: 200, body: { id: 'resp_b', object: 'response', status: 'completed', output: [], usage: {} } },
    });
    try {
      const readings = { wall: 1_000_000, awake: 100 };
      const token = mintWire('fx3-wire-resp', 'responses-final', {
        harness: 'codex-cli', clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' },
      });
      const payloadFor = () => ({
        model: 'x', instructions: 'be careful', previous_response_id: 'resp_prev_1', max_output_tokens: 32000,
        reasoning: { effort: 'low' }, tool_choice: 'auto',
        tools: [{ type: 'function', name: 'Bash', parameters: { type: 'object', properties: {} } }],
        input: [
          { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-reasoning-blob' },
          { type: 'function_call', call_id: 'call-1', name: 'Bash', arguments: '{}' },
          { type: 'function_call_output', call_id: 'call-1', output: 'ok' },
        ],
      });

      const working = await world.post('/v1/responses', token, payloadFor());
      const workingBody = await working.text();
      assert.equal(working.status, 200, workingBody);
      assert.equal(world.bodies.length, 1, 'a working Responses request reaches the provider once');
      assert.equal(world.bodies[0].input.length, 3, 'and gains no instruction');
      assert.equal(world.bodies[0].tool_choice, 'auto', 'and keeps the caller\'s tool_choice');
      assert.equal(world.bodies[0].max_output_tokens, 32000, 'and its own cap while the allowance lasts');

      // 560000 of the 600000 ms active allowance spent: the next admission is the finalization.
      readings.awake += 560000;
      const finalizing = await world.post('/v1/responses', token, payloadFor());
      const finalBody = await finalizing.text();
      assert.equal(finalizing.status, 200, finalBody);
      assert.equal(world.bodies.length, 2);
      const final = world.bodies[1];
      assert.deepEqual(final.input.at(-1), { type: 'message', role: 'user', content: [{ type: 'input_text', text: FINALIZATION_INSTRUCTION }] },
        'the Responses face appends exactly one user instruction');
      assert.deepEqual(final.input.slice(0, -1), payloadFor().input,
        'opaque reasoning items, call ids and tool results keep their exact shape');
      assert.equal(final.tool_choice, 'none', 'the Responses face is told to call no tool');
      assert.equal(final.max_output_tokens, 8192, 'the finalization cap bounds the translated request');
      assert.equal(final.previous_response_id, 'resp_prev_1', 'the opaque provider history pointer is untouched');
      assert.equal(final.instructions, 'be careful');
      assert.deepEqual(final.tools, payloadFor().tools);
      assert.deepEqual(final.reasoning, { effort: 'low' });
    } finally {
      await world.close();
    }
  });

  // The refusal is decided on the WIRE this body will be sent to, before any
  // reservation or dial. A manual thinking budget that needs 64001 output tokens cannot fit the 32000
  // the caller asked for, so the native Anthropic wire refuses by name; the SAME body on a
  // chat-translated route is served, because that translator never sends this body's thinking field.
  it('an incompatible manual thinking allowance is refused before any dial on the native wire, and the same body is served on a chat-translated route', async () => {
    const readings = { wall: 1_000_000, awake: 100 };
    const manualThinking = () => ({
      model: 'x', max_tokens: 32000, tool_choice: { type: 'auto' },
      tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: {} } }],
      thinking: { type: 'enabled', budget_tokens: 64000 },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'do the task' }] }],
    });

    const native = await startWire({ routeId: 'fx3-wire-anth', upstreamApis: ['anthropic-messages'], reply: { status: 200, body: REPLY } });
    try {
      const token = mintWire('fx3-wire-anth', 'incompatible', {
        harness: 'claude-code', clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' },
      });
      const refused = await native.post('/v1/messages', token, manualThinking());
      assert.equal(refused.status, 400, 'a local configuration refusal is not an authentication failure');
      assert.equal(refused.headers.get('x-should-retry'), 'false');
      const refusal = await refused.json();
      assert.equal(refusal.error.type, 'invalid_request_error');
      assert.equal(refusal.error.code, 'worker_output_allowance_incompatible', 'the caller\'s own thinking is refused, never silently lowered');
      assert.equal(native.dials.length, 0, 'the refusal happens before any provider dial');
      const snapshot = tokensMod.budgetSnapshot(token);
      assert.equal(snapshot.requestCount, 0, 'and grants no request');
      assert.equal(snapshot.reservedOutputTokens, 0, 'and commits no reservation');
      assert.equal(snapshot.terminalCode, 'worker_output_allowance_incompatible');
    } finally {
      await native.close();
    }

    const translated = await startWire({
      routeId: 'fx3-wire-chat', upstreamApis: ['openai-chat'],
      reply: { status: 200, body: { choices: [{ message: { content: 'the report' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } } },
    });
    try {
      const token = mintWire('fx3-wire-chat', 'translated', {
        harness: 'claude-code', clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' },
      });
      readings.awake += 560000; // the translated request below is the generation's finalizing one
      const served = await translated.post('/v1/messages', token, manualThinking());
      const servedBody = await served.text();
      assert.equal(served.status, 200, servedBody);
      assert.equal(translated.bodies.length, 1, 'a chat-translated route is never refused for a thinking field it does not send');
      const chat = translated.bodies[0];
      assert.equal(chat.tool_choice, 'none', 'the finalization tool_choice survives translation, never the auto fallthrough');
      assert.equal(chat.messages.at(-1).role, 'user');
      assert.equal(chat.messages.at(-1).content, FINALIZATION_INSTRUCTION);
      assert.equal(chat.max_tokens, 8192, 'the finalization cap still bounds the translated request');
      assert.equal(chat.tools.length, 1, 'and the tool definitions survive');
    } finally {
      await translated.close();
    }
  });
});
