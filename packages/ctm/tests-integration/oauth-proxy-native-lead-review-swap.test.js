'use strict';

// The real routing
// pipeline must never hand a NATIVE Claude lead the review-refusal 400. When the lead's `memda-worker`
// request asks for the server-side review and its pick points at a chat-translate route, the swap is
// declined and the request is served on the lead's own native path -- with the body model rewritten to
// the lead's remembered native model, because the native Anthropic origin does not know CTM's worker
// alias. With no remembered lead model there is nothing to serve it on, so the swap (and its 400) stays.
//
// This drives the SHARED pipeline in-process -- exactly what the mTLS listener calls once it has proved
// the peer certificate and resolved the live owner (`proxy.handleRequest(req, res, trusted, ctx)`), and
// what the legacy `/r/` lane calls for a legacy-bearer native lead -- with the injected
// `nativeUpstreamRequest` dialer the native-lead tests use (copied from
// tests/model-proxy-auto-mode-review-labels.test.js) and a real local stub upstream for the
// chat-translate/ passthrough pick routes (copied from tests-integration/model-proxy-tokens.test.js
// bootLocalProxy). No TLS handshake runs, no certificate is generated and no real provider is dialed.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable, Writable } = require('node:stream');

const proxy = require('../oauth-proxy');
const tokens = require('../lib/model-proxy/tokens');
const routes = require('../lib/model-proxy/routes');
const leadWorkerPicks = require('../lib/model-proxy/lead-worker-picks');
const refusalScope = require('../lib/model-proxy/refusal-scope');
const nativeForwarder = require('../lib/model-proxy/native-claude-forwarder');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');

const LEAD_TOKEN = `ctml_${'a'.repeat(32)}`;
const ROUTED_TOKEN = `ctml_${'b'.repeat(32)}`;
const SESSION = '11111111-2222-4333-8444-555555555555';
const GENERATION = 7;

const CHAT_ALIAS = 'fx0-pick-chat';       // a chat-translate (OpenAI Chat) pick route
const PASSTHROUGH_ALIAS = 'fx0-pick-native'; // an Anthropic-format passthrough pick route
const PRIMARY_ALIAS = 'fx0-primary';       // the routed-primary lead's own chat-translate route
const CHAT_MODEL = 'fx0-chat-model';
const PASSTHROUGH_MODEL = 'fx0-pass-model';
const PRIMARY_MODEL = 'fx0-primary-model';
// The lead's OWN remembered native model (`leadWorkerPicks.noteLeadModel`) -- what a declined swap is
// served on, because the native Anthropic origin does not know CTM's `memda-worker` alias.
const NATIVE_MODEL = 'claude-native-model';

const REVIEW_HEADERS = { 'content-type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20, dangerous-tool-use-2026-09-03' };
const PLAIN_HEADERS = { 'content-type': 'application/json' };
const WORKER_BODY = { model: 'memda-worker', max_tokens: 16, messages: [{ role: 'user', content: 'subagent' }] };
const REVIEW_BETA = 'dangerous-tool-use-2026-09-03';

function deployment(routeId, wireModelId, protocol, factsRevision) {
  return {
    version: 1, providerId: routeId, routeId, wireModelId, identityId: `fx0/${wireModelId}`,
    factsRevision, protocol, contextTokens: 65536, inputTokens: null, maxOutputTokens: 4096,
    limitsSource: 'deployment-override', sourceKey: `fixture-${routeId}`,
    observedAt: '2026-12-05T00:00:00.000Z', inputModalities: ['text'], toolCalling: null,
    reasoningLevels: ['low', 'medium'],
  };
}

const CHAT_FACTS = 'a'.repeat(64);
const PASS_FACTS = 'b'.repeat(64);
const PRIMARY_FACTS = 'c'.repeat(64);

function routeRow(id, protocol, wireModelId, facts, stubPort) {
  const row = deployment(id, wireModelId, protocol, facts);
  return {
    id, type: protocol === 'anthropic-messages' ? 'anthropic' : 'openai-compatible',
    base_url: `http://127.0.0.1:${stubPort}/v1`,
    headers: { 'x-route-id': id }, upstream_apis: [protocol],
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    model_deployments: [row], metadata_revision: modelDeploymentsHash([row]),
  };
}

// ── in-memory request/response, exactly the shapes the native-lead tests drive ──────────────────────
function fakeRequest({ url, method = 'POST', headers = {}, body = '' }) {
  // A plain Readable that quacks like an IncomingMessage: the pipeline only reads `url`, `method`,
  // `headers` and `aborted`, and drains the body with `for await`. It is deliberately NOT an
  // `http.IncomingMessage`: one built over a bare socket emits a spurious `aborted` on the tick after
  // its EOF (the socket never carried an end), which the ROUTED pipeline reads as "the client left"
  // and answers with `status=0 stop=stream_interrupted` -- no status written. The native DIRECT lane
  // never checks that flag, which is why the labels test (native lane only) never saw it.
  const req = Readable.from([Buffer.from(body)]);
  req.url = url;
  req.method = method;
  req.headers = headers;
  req.aborted = false;
  return req;
}

function fakeResponse() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
  });
  res.headersSent = false;
  res.writeHead = function writeHead(status, headers) {
    this.statusCode = status;
    this.headersSent = true;
    this.egressHeaders = headers;
    return this;
  };
  res.body = () => Buffer.concat(chunks).toString('utf8');
  return res;
}

// The injected native dialer: asserts nothing dials the real origin, records, and answers from memory.
function recordingDialer(seen) {
  return async ({ url, rawPath, method, headers, body }) => {
    seen.push({ url, rawPath, method, headers, body: body ? Buffer.from(body) : Buffer.alloc(0) });
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Readable.from([Buffer.from(JSON.stringify({ type: 'message', id: 'msg_a', role: 'assistant', content: [] }))]),
    };
  };
}

async function withStderrLines(fn) {
  const original = process.stderr.write;
  const lines = [];
  process.stderr.write = (chunk, ..._rest) => { lines.push(String(chunk)); return true; };
  try {
    await fn(lines);
  } finally {
    process.stderr.write = original;
  }
}

describe('a native lead never receives the review-refusal 400', () => {
  let stub;
  let stubPort;
  let records;

  before(async () => {
    records = [];
    stubPort = await pickPortNumber();
    stub = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const url = req.url;
        records.push({ url, headers: req.headers, bodyText: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (url.includes('/chat/completions')) {
          res.end(JSON.stringify({ id: 'chatcmpl-x', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
        } else {
          res.end(JSON.stringify({ id: 'msg_x', type: 'message', role: 'assistant', model: 'stub', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        }
      });
    });
    await new Promise((resolve, reject) => { stub.once('error', reject); stub.listen(stubPort, '127.0.0.1', resolve); });
  });

  after(async () => {
    routes.setOauthLegacyBaseUrlForTests(null);
    routes.resetRoutes();
    tokens.resetTokens();
    leadWorkerPicks.setPicks([]);
    if (typeof stub.closeAllConnections === 'function') stub.closeAllConnections();
    await new Promise((resolve) => stub.close(resolve));
  });

  beforeEach(() => {
    tokens.resetTokens();
    routes.resetRoutes();
    leadWorkerPicks.setPicks([]);
    // The remembered native lead model is per-token state that `setPicks` does not own; drop it so no
    // test inherits another's fallback (each test that needs one calls `noteLeadModel` itself).
    leadWorkerPicks.forgetToken(LEAD_TOKEN);
    records.length = 0;
    routes.setRoutes([
      routeRow(CHAT_ALIAS, 'openai-chat', CHAT_MODEL, CHAT_FACTS, stubPort),
      routeRow(PASSTHROUGH_ALIAS, 'anthropic-messages', PASSTHROUGH_MODEL, PASS_FACTS, stubPort),
      routeRow(PRIMARY_ALIAS, 'openai-chat', PRIMARY_MODEL, PRIMARY_FACTS, stubPort),
    ]);
    // The built-in anthropic-oauth route is the native lead's own upstream; point it at the stub.
    routes.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${stubPort}/v1`);
    tokens.registerLeadToken({
      token: LEAD_TOKEN, ctmSessionId: SESSION, aliases: [routes.ANTHROPIC_OAUTH_ALIAS], bindings: [],
      processGeneration: GENERATION, purpose: 'native-claude-passthrough', delegateScope: true,
      harness: 'claude-code', providerThreadId: 'fx0-thread',
    });
    tokens.registerLeadToken({
      token: ROUTED_TOKEN, ctmSessionId: SESSION, aliases: [PRIMARY_ALIAS],
      bindings: [{ alias: PRIMARY_ALIAS, wireModelId: PRIMARY_MODEL, harness: 'claude-code', metadataRevision: PRIMARY_FACTS }],
      processGeneration: GENERATION, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
    });
  });

  const pushPick = (alias, model, facts) => leadWorkerPicks.setPicks([{
    ctmSessionId: SESSION, processGeneration: GENERATION, harness: 'claude-code', revision: 1,
    alias, model, metadataRevision: facts,
  }]);

  // The lead's own native model is remembered from an earlier PRIMARY generation; a declined
  // subagent swap is served on it, so every shape must establish it first.
  const rememberLeadModel = () => leadWorkerPicks.noteLeadModel(LEAD_TOKEN, NATIVE_MODEL);

  const ctx = (seen) => ({ resolveOauthToken: async () => ({ token: 'sk-ant-' + 'oat-fx0-fixture' }), nativeUpstreamRequest: recordingDialer(seen) });

  function drive({ url, trusted = null, headers = PLAIN_HEADERS, body = WORKER_BODY, seen, token = LEAD_TOKEN }) {
    // The legacy /r/ lane authenticates from the bearer header; the trusted native lane carries its
    // token out of band. Passing it here too is harmless and keeps one call shape.
    const reqHeaders = { ...headers, authorization: `Bearer ${token}` };
    const req = fakeRequest({ url, headers: reqHeaders, body: JSON.stringify(body) });
    const res = fakeResponse();
    return proxy.handleRequest(req, res, trusted, ctx(seen)).then(() => res);
  }

  const nativeTrusted = () => ({ native: true, token: LEAD_TOKEN, binding: tokens.leadTokenBinding(LEAD_TOKEN), suffix: '/v1/messages', query: '' });
  const NATIVE_URL = `/r/${routes.ANTHROPIC_OAUTH_ALIAS}/v1/messages`;

  it('native lead (legacy /r/ lane) + chat-translate pick + review beta -> native passthrough on the lead model, not 400, one line', async () => {
    pushPick(CHAT_ALIAS, CHAT_MODEL, CHAT_FACTS);
    rememberLeadModel();
    const seen = [];
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, headers: REVIEW_HEADERS, seen });
      assert.equal(res.statusCode, 200, res.body());
      // The request was served on the native passthrough (the anthropic-oauth route -> the stub's
      // /v1/messages), NOT the pick's chat-translate route.
      assert.equal(records.length, 1);
      assert.equal(records[0].url, '/v1/messages');
      assert.equal(records[0].headers['x-route-id'], undefined, 'never reached the pick route');
      // The worker alias is CTM's own and unknown to the native origin: the declined request must name
      // the lead's remembered model, not `memda-worker`.
      assert.equal(JSON.parse(records[0].bodyText).model, NATIVE_MODEL, 'rewritten to the lead model');
      assert.equal(seen.length, 0, 'the native dialer is not used on the legacy bearer lane');
      const declinedLines = lines.filter((line) => line.includes('swap_declined'));
      assert.deepEqual(declinedLines,
        [`[lead-worker-picks] swap_declined session=${SESSION.slice(0, 8)} reason=server_review_needs_native\n`]);
    });
  });

  it('native lead (mTLS lane shape) + chat-translate pick + review beta -> forwarded to the native origin on the lead model', async () => {
    pushPick(CHAT_ALIAS, CHAT_MODEL, CHAT_FACTS);
    rememberLeadModel();
    const seen = [];
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, trusted: nativeTrusted(), headers: REVIEW_HEADERS, seen });
      assert.equal(res.statusCode, 200, res.body());
      assert.equal(seen.length, 1, 'the native dialer served the request');
      assert.equal(seen[0].url, nativeForwarder.NATIVE_UPSTREAM_ORIGIN, 'always the fixed Anthropic origin');
      const dialed = JSON.parse(seen[0].body.toString('utf8'));
      assert.equal(dialed.model, NATIVE_MODEL, 'the forwarded body names the lead model, not the alias');
      assert.deepEqual(dialed.safeguards, undefined, 'the legacy lane body carried only the beta header');
      assert.equal(records.length, 0, 'the pick route was never dialed');
      assert.equal(lines.filter((line) => line.includes('swap_declined')).length, 1);
    });
  });

  it('review-asking + chat-translate pick but NO remembered lead model -> today\'s 400, zero decline lines', async () => {
    // Nothing to serve the request on: the native origin would be handed CTM's own worker alias. The
    // predicate therefore answers false and the swap runs as it did before, 400 included.
    pushPick(CHAT_ALIAS, CHAT_MODEL, CHAT_FACTS);
    assert.equal(leadWorkerPicks.lastLeadModel(LEAD_TOKEN), null, 'no remembered lead model in this test');
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, headers: REVIEW_HEADERS, seen: [] });
      assert.equal(res.statusCode, 400, res.body());
      assert.equal(JSON.parse(res.body()).error.message, refusalScope.REVIEW_UNAVAILABLE_MESSAGE);
      assert.equal(records.length, 0, 'no provider call on the refusal');
      assert.equal(lines.filter((line) => line.includes('swap_declined')).length, 0);
    });
  });

  it('same pick but NO review asked -> the swap happens (chat-translate route, pick model)', async () => {
    pushPick(CHAT_ALIAS, CHAT_MODEL, CHAT_FACTS);
    const seen = [];
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, headers: PLAIN_HEADERS, seen });
      assert.equal(res.statusCode, 200, res.body());
      assert.equal(records.length, 1);
      assert.equal(records[0].url, '/v1/chat/completions');
      assert.equal(records[0].headers['x-route-id'], CHAT_ALIAS);
      assert.equal(JSON.parse(records[0].bodyText).model, CHAT_MODEL, 'swapped to the pick model');
      assert.equal(lines.filter((line) => line.includes('swap_declined')).length, 0);
    });
  });

  it('a translated ROUTED lead asking review still gets the registry 400', async () => {
    const body = { model: PRIMARY_MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: {} };
    const res = await drive({ url: `/r/${PRIMARY_ALIAS}/v1/messages`, headers: REVIEW_HEADERS, body, seen: [], token: ROUTED_TOKEN });
    assert.equal(res.statusCode, 400, res.body());
    assert.equal(JSON.parse(res.body()).error.message, refusalScope.REVIEW_UNAVAILABLE_MESSAGE);
    assert.equal(records.length, 0, 'no provider call on the refusal');
  });

  it('a pick to a passthrough (Anthropic-format) route still swaps, review or not', async () => {
    pushPick(PASSTHROUGH_ALIAS, PASSTHROUGH_MODEL, PASS_FACTS);
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, headers: REVIEW_HEADERS, seen: [] });
      assert.equal(res.statusCode, 200, res.body());
      assert.equal(records.length, 1);
      assert.equal(records[0].url, '/v1/messages');
      assert.equal(records[0].headers['x-route-id'], PASSTHROUGH_ALIAS, 'the Anthropic-format pick route carried the review');
      assert.equal(JSON.parse(records[0].bodyText).model, PASSTHROUGH_MODEL);
      assert.equal(lines.filter((line) => line.includes('swap_declined')).length, 0);
    });
  });

  it('declines for the `safeguards` body spelling too, and logs the reason once', async () => {
    pushPick(CHAT_ALIAS, CHAT_MODEL, CHAT_FACTS);
    rememberLeadModel();
    const body = { ...WORKER_BODY, safeguards: { option: 'server' } };
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, headers: PLAIN_HEADERS, body, seen: [] });
      assert.equal(res.statusCode, 200, res.body());
      assert.equal(records.length, 1);
      assert.equal(records[0].url, '/v1/messages', 'served natively');
      assert.equal(JSON.parse(records[0].bodyText).model, NATIVE_MODEL);
      // The declared `safeguards` field itself still rides along to the passthrough upstream.
      assert.deepEqual(JSON.parse(records[0].bodyText).safeguards, { option: 'server' });
      assert.equal(lines.filter((line) => line.includes('swap_declined')).length, 1);
    });
  });

  it('a beta token that is not in the dangerous-tool-use family does NOT decline', async () => {
    pushPick(CHAT_ALIAS, CHAT_MODEL, CHAT_FACTS);
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, headers: { 'content-type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20' }, seen: [] });
      assert.equal(res.statusCode, 200, res.body());
      assert.equal(records.length, 1);
      assert.equal(records[0].url, '/v1/chat/completions', 'still swapped');
      assert.equal(lines.filter((line) => line.includes('swap_declined')).length, 0);
    });
  });

  it('a `last_lead_model` fallback (no pick) is not declined even with a review beta', async () => {
    // No pick row: the session is explicitly cleared, so `memda-worker` resolves through the
    // remembered lead model on the native route (source 'last_lead_model'), not a pick route.
    rememberLeadModel();
    leadWorkerPicks.setPicks([], { cleared: [SESSION] });
    await withStderrLines(async (lines) => {
      const res = await drive({ url: NATIVE_URL, trusted: nativeTrusted(), headers: REVIEW_HEADERS, seen: [] });
      assert.equal(res.statusCode, 200, res.body());
      assert.equal(lines.filter((line) => line.includes('swap_declined')).length, 0);
    });
  });
});
