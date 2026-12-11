'use strict';

const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');

const { reportModelUsage, normalizeUsageShape } = require('../lib/ctm-usage-report');

// Spin up a throwaway server that captures the first POST body, point MEMDA_PORT at it,
// and confirm reportModelUsage delivers a correctly-shaped, normalized payload.
function withCaptureServer(fn) {
  return new Promise((resolve, reject) => {
    const posts = [];
    let received = null;
    let resolveGot;
    const got = new Promise((r) => { resolveGot = r; });
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try { received = { path: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }; }
        catch { received = { path: req.url, method: req.method, body: null }; }
        posts.push(received);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: 'row-1' }));
        resolveGot();
      });
    });
    server.listen(0, '127.0.0.1', async () => {
      const prevPort = process.env.MEMDA_PORT;
      process.env.MEMDA_PORT = String(server.address().port);
      try {
        await fn({ got: () => got, getReceived: () => received, getPosts: () => posts });
        resolve();
      } catch (e) {
        reject(e);
      } finally {
        if (prevPort === undefined) delete process.env.MEMDA_PORT;
        else process.env.MEMDA_PORT = prevPort;
        server.close();
      }
    });
  });
}

test('normalizeUsageShape maps Ollama counts to input/output tokens', () => {
  const out = normalizeUsageShape({ prompt_eval_count: 120, eval_count: 45 });
  assert.equal(out.input_tokens, 120);
  assert.equal(out.output_tokens, 45);
  // Non-Ollama shapes pass through untouched.
  const passthrough = { input_tokens: 5, output_tokens: 6 };
  assert.equal(normalizeUsageShape(passthrough), passthrough);
});

test('reportModelUsage POSTs a normalized ledger row to Memda', async () => {
  await withCaptureServer(async ({ got, getReceived }) => {
    reportModelUsage({
      feature: 'session-summary',
      usage: { prompt_eval_count: 200, eval_count: 30 },
      provider: 'ollama',
      model: 'ollama:gemma4:e4b',
      sessionId: 'sess-xyz',
      costUsd: 0,
    });
    await got();
    const rec = getReceived();
    assert.equal(rec.method, 'POST');
    assert.equal(rec.path, '/api/models/usage-ledger');
    assert.equal(rec.body.source, 'ctm');
    assert.equal(rec.body.feature, 'session-summary');
    assert.equal(rec.body.providerType, 'ollama');
    assert.equal(rec.body.modelId, 'ollama:gemma4:e4b');
    assert.equal(rec.body.sessionId, 'sess-xyz');
    assert.equal(rec.body.costUsd, 0);
    assert.equal(rec.body.usage.input_tokens, 200);
    assert.equal(rec.body.usage.output_tokens, 30);
    assert.ok(rec.body.requestId, 'auto-generates a requestId for dedup');
  });
});

test('reportModelUsage drops calls with no usage (no POST)', async () => {
  await withCaptureServer(async ({ got, getPosts }) => {
    reportModelUsage({ feature: 'session-summary', usage: {}, provider: 'anthropic', model: 'x' });
    // Causal barrier instead of a sleep: one later report on the SAME request
    // path, this one carrying usage. `reportModelUsage` returns before it creates any
    // request (lib/ctm-usage-report.js:62), so the second call's POST arriving proves
    // the empty-usage call issued nothing ahead of it -- the absence needs no delay.
    reportModelUsage({
      feature: 'session-title', usage: { input_tokens: 1, output_tokens: 1 }, provider: 'anthropic', model: 'x',
    });
    await got();
    const posts = getPosts();
    assert.equal(posts.length, 1, 'empty usage must not produce a ledger row');
    assert.equal(posts[0].body.feature, 'session-title', 'the only POST is the report that carried usage');
  });
});

test('reportModelUsage never throws even when Memda is unreachable', () => {
  const prev = process.env.MEMDA_PORT;
  process.env.MEMDA_PORT = '1'; // nothing listening
  try {
    assert.doesNotThrow(() => reportModelUsage({
      feature: 'session-title',
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'x',
    }));
  } finally {
    if (prev === undefined) delete process.env.MEMDA_PORT;
    else process.env.MEMDA_PORT = prev;
  }
});
