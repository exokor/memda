'use strict';

// Every
// generation-probe failure that HAS an HTTP response carries the proxy's own classification
// (`failure.upstream_outcome`), so a caller can tell a pair that cannot run from a pair that is
// merely busy. Transport failures carry no outcome at all, and success results are unchanged.
//
// Dialled against a local 127.0.0.1 http.createServer() stub, exactly as the probe dials a real
// route (its own node:http dial path in lib/model-proxy/upstream-http.js).

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { probeGeneration } = require('../lib/model-proxy/generation-probe');
const { pickPort } = require('../tests/helpers/server-fixture');

const ROUTE_HEADERS = {};
const INFERENCE_PROFILE_BODY = JSON.stringify({
  error: { message: "Invocation of model ID x with on-demand throughput isn't supported. Retry with an inference profile." },
});
const CHAT_OK_BODY = JSON.stringify({
  choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
});
// A responses wire that answers 200 for the same model the chat wire refuses to run.
const RESPONSES_OK_BODY = JSON.stringify({ object: 'response', status: 'completed', output: [{ type: 'message' }] });
const MAX_TOKENS_400_BODY = JSON.stringify({
  error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." },
});

// The failure keys the probe returned BEFORE this change, plus the one field added here. Pinned so a
// future edit cannot quietly grow (or drop) the shape, and so no provider prose can appear in it.
const FAILURE_KEYS = ['class', 'code', 'http_status', 'message', 'retry_after_ms', 'upstream_outcome'];
const OUTCOME_KEYS = ['kind', 'retryable', 'upstreamCode', 'upstreamStatus'];

describe('probeGeneration upstream_outcome', () => {
  let server = null;
  let port = 0;
  // Set per test: either a fixed response, or 'destroy' to cut the socket mid-request.
  let respond = () => ({ status: 200, body: CHAT_OK_BODY });
  // Per-path answers, keyed by the request path the probe dialled.
  let byPath = null;
  let requests = 0;
  const paths = [];

  before(async () => {
    const picked = await pickPort();
    // pickPort() hands back an ALREADY-LISTENING server only on its ephemeral fallback; this file
    // owns the number, so it is closed and re-bound here rather than shared.
    if (picked.server) await new Promise((resolve) => picked.server.close(resolve));
    port = picked.port;
    server = http.createServer((req, res) => {
      requests += 1;
      paths.push(req.url);
      req.resume();
      req.on('end', () => {
        const next = byPath && byPath[req.url] ? byPath[req.url]() : respond();
        if (next === 'destroy') { req.socket.destroy(); return; }
        res.writeHead(next.status, { 'content-type': 'application/json' });
        res.end(next.body);
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    requests = 0;
    paths.length = 0;
    byPath = null;
    respond = () => ({ status: 200, body: CHAT_OK_BODY });
  });

  const route = () => ({ baseUrl: `http://127.0.0.1:${port}`, upstreamApis: ['openai-chat'], headers: { ...ROUTE_HEADERS } });

  test('a 400 naming the inference profile classifies as model_not_invocable, not retryable', async () => {
    respond = () => ({ status: 400, body: INFERENCE_PROFILE_BODY });
    const result = await probeGeneration(route(), { model: 'anthropic.claude-opus-5-5' });
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.http_status, 400);
    assert.deepEqual(result.failure.upstream_outcome, {
      kind: 'model_not_invocable', upstreamStatus: 400, upstreamCode: null, retryable: false,
    });
    assert.deepEqual(Object.keys(result.failure).sort(), FAILURE_KEYS);
    assert.deepEqual(Object.keys(result.failure.upstream_outcome).sort(), OUTCOME_KEYS);
    // The provider's own prose is never copied into the outcome.
    assert.doesNotMatch(JSON.stringify(result.failure.upstream_outcome), /on-demand throughput|inference profile/i);
  });

  test('a 403 classifies as model_access_denied, not retryable', async () => {
    respond = () => ({ status: 403, body: JSON.stringify({ error: { message: 'forbidden' } }) });
    const result = await probeGeneration(route(), { model: 'anthropic.claude-opus-5-5' });
    assert.equal(result.http_status, 403);
    assert.equal(result.failure.upstream_outcome.kind, 'model_access_denied');
    assert.equal(result.failure.upstream_outcome.retryable, false);
    assert.equal(result.failure.upstream_outcome.upstreamStatus, 403);
  });

  test('a 500 classifies as retryable', async () => {
    respond = () => ({ status: 500, body: JSON.stringify({ error: { message: 'upstream exploded' } }) });
    const result = await probeGeneration(route(), { model: 'anthropic.claude-opus-5-5' });
    assert.equal(result.http_status, 500);
    assert.equal(result.failure.upstream_outcome.retryable, true);
    assert.equal(result.failure.upstream_outcome.upstreamStatus, 500);
  });

  test('a socket cut mid-response is a transport failure: http_status null and NO upstream_outcome', async () => {
    respond = () => 'destroy';
    const result = await probeGeneration(route(), { model: 'anthropic.claude-opus-5-5' });
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.http_status, null);
    assert.equal(result.failure.http_status, null);
    assert.equal(Object.hasOwn(result.failure, 'upstream_outcome'), false, 'a transport failure has no upstream outcome');
    assert.equal(requests, 1, 'the probe really dialled the stub');
  });

  test('a refused connection is a transport failure: http_status null and NO upstream_outcome', async () => {
    // A port this file leased and then closed: nothing is listening, so the dial is refused outright.
    const picked = await pickPort();
    if (picked.server) await new Promise((resolve) => picked.server.close(resolve));
    const closed = http.createServer();
    await new Promise((resolve) => closed.listen(picked.port, '127.0.0.1', resolve));
    await new Promise((resolve) => closed.close(resolve));
    const result = await probeGeneration(
      { baseUrl: `http://127.0.0.1:${picked.port}`, upstreamApis: ['openai-chat'], headers: {} },
      { model: 'anthropic.claude-opus-5-5' },
    );
    assert.equal(result.http_status, null);
    assert.equal(Object.hasOwn(result.failure, 'upstream_outcome'), false);
  });

  test('a valid 200 chat completion is byte-identical to before the change plus the two wire fields', async () => {
    respond = () => ({ status: 200, body: CHAT_OK_BODY });
    const result = await probeGeneration(route(), { model: 'anthropic.claude-opus-5-5' });
    // The shape is exact -- the four fields that were here, and ONLY the two new ones.
    assert.deepEqual(result, {
      generation_succeeded: true, http_status: 200, probe_wire: 'openai-chat', route_wire_count: 1,
    });
    assert.equal(Object.hasOwn(result, 'failure'), false);
  });

  test('an oversized response body still reports its status AND gains the outcome', async () => {
    respond = () => ({ status: 200, body: `{"pad":"${'x'.repeat(64 * 1024 + 64)}"}` });
    const result = await probeGeneration(route(), { model: 'anthropic.claude-opus-5-5' });
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.http_status, 200);
    assert.equal(result.failure.code, 'probe_response_too_large');
    // The body was never parsed, so the status alone decides the class (server_error -> retryable).
    assert.deepEqual(result.failure.upstream_outcome, {
      kind: 'server_error', upstreamStatus: 200, upstreamCode: null, retryable: true,
    });
  });

  test('a route with no supported wire stays outcome-free (no HTTP response exists)', async () => {
    const result = await probeGeneration(
      { baseUrl: `http://127.0.0.1:${port}`, upstreamApis: ['unsupported-wire'], headers: {} },
      { model: 'anthropic.claude-opus-5-5' },
    );
    assert.equal(result.failure.code, 'probe_unsupported_wire');
    assert.equal(result.http_status, null);
    assert.equal(Object.hasOwn(result.failure, 'upstream_outcome'), false);
    assert.equal(requests, 0, 'no wire means nothing was dialled');
  });
});

describe('probeGeneration probes the wire the FACE will dial', () => {
  let server = null;
  let port = 0;
  let byPath = null;
  const paths = [];

  before(async () => {
    const picked = await pickPort();
    if (picked.server) await new Promise((resolve) => picked.server.close(resolve));
    port = picked.port;
    server = http.createServer((req, res) => {
      paths.push(req.url);
      req.resume();
      req.on('end', () => {
        const next = byPath[req.url] ? byPath[req.url]() : { status: 500, body: '{"error":{"message":"unexpected path"}}' };
        res.writeHead(next.status, { 'content-type': 'application/json' });
        res.end(next.body);
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    paths.length = 0;
    // The observed provider shape: the SAME model is refused on chat (a probe-shaped 400)
    // and answered on /responses. A verdict is therefore per (route, model, wire).
    byPath = {
      '/chat/completions': () => ({ status: 400, body: MAX_TOKENS_400_BODY }),
      '/responses': () => ({ status: 200, body: RESPONSES_OK_BODY }),
    };
  });

  const multiWireRoute = () => ({
    baseUrl: `http://127.0.0.1:${port}`, upstreamApis: ['openai-responses', 'openai-chat'], headers: {},
  });

  test("face 'responses' dials /responses and succeeds where chat would have failed", async () => {
    const result = await probeGeneration(multiWireRoute(), { model: 'gpt-5', face: 'responses' });
    assert.equal(result.generation_succeeded, true);
    assert.equal(result.probe_wire, 'openai-responses');
    assert.equal(result.route_wire_count, 2);
    assert.deepEqual(paths, ['/responses'], 'only the face wire was dialled');
  });

  test("face 'anthropic' dials the chat wire, and the 400 stays an invalid_prompt", async () => {
    const result = await probeGeneration(multiWireRoute(), { model: 'gpt-5', face: 'anthropic' });
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.probe_wire, 'openai-chat');
    assert.equal(result.route_wire_count, 2);
    assert.equal(result.failure.upstream_outcome.kind, 'invalid_prompt');
    assert.deepEqual(paths, ['/chat/completions']);
  });

  test('no face keeps the legacy preference order (the chat wire)', async () => {
    const result = await probeGeneration(multiWireRoute(), { model: 'gpt-5' });
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.probe_wire, 'openai-chat');
    assert.equal(result.route_wire_count, 2);
    assert.equal(result.failure.upstream_outcome.kind, 'invalid_prompt');
    assert.deepEqual(paths, ['/chat/completions']);
  });

  test("a route that cannot serve the face is probe_unsupported_wire and dials nothing", async () => {
    const result = await probeGeneration(
      { baseUrl: `http://127.0.0.1:${port}`, upstreamApis: ['anthropic-messages'], headers: {} },
      { model: 'claude-opus-5-5', face: 'responses' },
    );
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.http_status, null);
    assert.equal(result.failure.code, 'probe_unsupported_wire');
    assert.equal(result.probe_wire, null);
    assert.equal(result.route_wire_count, 1);
    assert.deepEqual(paths, [], 'no request was sent');
  });
});
