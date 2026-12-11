'use strict';

// Test plan:
// query-string routing / unknown-path 404 through the REAL dispatcher (real port bind,
// hence tests-e2e/ per lint/test-tier.config.json rather than tests/ — split out of
// tests/model-proxy-translate.test.js, which stays pure-unit/no-network).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const proxy = require('../oauth-proxy');
const routesMod = require('../lib/model-proxy/routes');
const tokensMod = require('../lib/model-proxy/tokens');
const workerTokens = require('../lib/model-proxy/tokens');
const leadWorkerPicks = require('../lib/model-proxy/lead-worker-picks');
const nativeTls = require('../lib/native-lead-tls');
const nativeForwarder = require('../lib/model-proxy/native-claude-forwarder');
const {
  validateLeadWorkerTarget, safeRefusalReason, SAFE_LEAD_REFUSAL_REASONS,
} = require('../lib/model-proxy/lead-request-validation');
const proxySupervisor = require('../lib/oauth-proxy-supervisor');
const deploymentFacts = require('@memda/shared/coding-model-deployment');
const { testFetch } = require('../../../tools/test-http');
const { pickPortNumber, pickAdjacentPorts } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');

describe('query-string routing and unknown-path 404 (proxy dispatcher)', () => {
  it('strips ?beta=true before routing and reaches the upstream; unknown /r/ path 404s in the face envelope', async () => {
    routesMod.resetRoutes();
    const requests = [];
    const stub = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        requests.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'x', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
      });
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));

    routesMod.setRoutes([
      {
        id: 'qs-route',
        type: 'openai-compatible',
        base_url: `http://127.0.0.1:${stubPort}/v1`,
        upstream_apis: ['openai-chat'],
        headers: {},
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      },
    ]);
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'sess-1', aliases: ['qs-route'], ttlMs: 60000 });

    const port = await pickPortNumber();
    const server = await proxy.start({ port, adminSecret: null });
    try {
      const resp = await testFetch(`http://127.0.0.1:${port}/r/qs-route/v1/messages?beta=true`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resp.status, 200);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, '/v1/chat/completions'); // query string was stripped before routing/dialing

      const unknown = await testFetch(`http://127.0.0.1:${port}/r/qs-route/v1/nope`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(unknown.status, 404);
      const unknownBody = await unknown.json();
      assert.equal(unknownBody.type, 'error');
      assert.equal(unknownBody.error.type, 'not_found_error');
    } finally {
      server.close();
      await new Promise((resolve) => stub.close(resolve));
      routesMod.resetRoutes();
    }
  });
});

// /r/anthropic-oauth/v1/messages was
// forwarding to api.anthropic.com with route.headers = {} -- no Authorization, no
// anthropic-beta -- because the built-in route never resolved an OAuth token the way
// _legacyHandleRequest does. proxy.start({resolveOauthToken}) is the deterministic test
// seam (oauth-proxy.js) so this never depends on the real macOS keychain's state.
describe('/r/anthropic-oauth/... injects the OAuth Bearer + anthropic-beta header', () => {
  it('a resolvable OAuth token is forwarded as Authorization: Bearer <token> plus the oauth-2025-04-20 beta flag', async () => {
    routesMod.resetRoutes();
    const receivedRequests = [];
    const stub = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        receivedRequests.push({ headers: req.headers, url: req.url });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }));
      });
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    routesMod.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${stubPort}`);

    const port = await pickPortNumber();
    const server = await proxy.start({
      port,
      resolveOauthToken: async () => ({ token: 'sk-ant-oat-fake-injected-test-token', source: 'test' }),
    });
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'oauth-1', aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS], ttlMs: 60000 });
    try {
      const resp = await testFetch(`http://127.0.0.1:${port}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resp.status, 200);
      assert.equal(receivedRequests.length, 1);
      assert.equal(receivedRequests[0].headers['authorization'], 'Bearer sk-ant-oat-fake-injected-test-token');
      assert.match(receivedRequests[0].headers['anthropic-beta'], /oauth-2025-04-20/);
    } finally {
      server.close();
      await new Promise((resolve) => stub.close(resolve));
      routesMod.setOauthLegacyBaseUrlForTests(null);
      routesMod.resetRoutes();
    }
  });

  it('no OAuth token available -> 502 oauth_token_unavailable, never forwarded unauthenticated; stub sees zero requests', async () => {
    routesMod.resetRoutes();
    let requestCount = 0;
    const stub = http.createServer((req, res) => {
      requestCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    routesMod.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${stubPort}`);

    const port = await pickPortNumber();
    const server = await proxy.start({ port, resolveOauthToken: async () => null });
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'oauth-2', aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS], ttlMs: 60000 });
    try {
      const resp = await testFetch(`http://127.0.0.1:${port}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(resp.status, 502);
      const body = await resp.json();
      assert.equal(body.type, 'error');
      assert.equal(body.error.type, 'oauth_token_unavailable');
      assert.equal(requestCount, 0, 'must never forward unauthenticated');
    } finally {
      server.close();
      await new Promise((resolve) => stub.close(resolve));
      routesMod.setOauthLegacyBaseUrlForTests(null);
      routesMod.resetRoutes();
    }
  });

  // The Claude CLI sends `accept-encoding: gzip, deflate, br`; the
  // passthrough used to forward it upstream, api.anthropic.com answered brotli,
  // and HOP_BY_HOP stripped `content-encoding` — so the CLI got compressed bytes
  // labelled application/json and printed "API Error: JSON Parse error". The proxy
  // reads the body (usage/telemetry), so it must receive identity-encoded bytes.
  it('sends accept-encoding: identity upstream and relays a plain-JSON body the client can parse', async () => {
    routesMod.resetRoutes();
    const stubMessage = { type: 'message', id: 'msg_identity', role: 'assistant', content: [{ type: 'text', text: 'identity-body-ok' }] };
    let sawAcceptEncoding = null;
    // Stub upstream: records the inbound accept-encoding; if it is anything other
    // than `identity` it answers a gzip body with `content-encoding: gzip` (what
    // api.anthropic.com does for a compressing client), else plain JSON.
    const stub = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        sawAcceptEncoding = req.headers['accept-encoding'];
        if (req.headers['accept-encoding'] === 'identity') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(stubMessage));
        } else {
          const gz = zlib.gzipSync(Buffer.from(JSON.stringify(stubMessage), 'utf8'));
          res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
          res.end(gz);
        }
      });
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    routesMod.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${stubPort}`);

    const port = await pickPortNumber();
    const server = await proxy.start({
      port,
      resolveOauthToken: async () => ({ token: 'sk-ant-oat-fake-injected-test-token', source: 'test' }),
    });
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'oauth-ae', aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS], ttlMs: 60000 });
    try {
      const resp = await testFetch(`http://127.0.0.1:${port}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'accept-encoding': 'gzip, deflate, br',
        },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(sawAcceptEncoding, 'identity', 'the proxy must request an identity-encoded upstream body');
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('content-encoding'), null, 'content-encoding stays stripped (no decompression added)');
      const body = await resp.json();
      assert.equal(body.content[0].text, 'identity-body-ok');
    } finally {
      server.close();
      await new Promise((resolve) => stub.close(resolve));
      routesMod.setOauthLegacyBaseUrlForTests(null);
      routesMod.resetRoutes();
    }
  });
});

// Codex calls GET .../v1/models before its first turn -- through the
// proxy that's GET /r/<alias>/v1/models. Answered locally on the Responses face
// (no upstream call) so doesn't hit a surprise 404.
describe('GET /r/<alias>/v1/models (Responses face, answered locally)', () => {
  it('returns 200 {models:[]} without an upstream call', async () => {
    routesMod.resetRoutes();
    let requestCount = 0;
    const stub = http.createServer((req, res) => {
      requestCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const stubPort = await pickPortNumber();
    await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));
    routesMod.setRoutes([{
      id: 'models-route',
      type: 'openai-compatible',
      base_url: `http://127.0.0.1:${stubPort}/v1`,
      upstream_apis: ['openai-chat'],
      headers: { 'x-portkey-provider': 'x' },
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'models-1', aliases: ['models-route'], ttlMs: 60000 });

    const port = await pickPortNumber();
    const server = await proxy.start({ port });
    try {
      const resp = await testFetch(`http://127.0.0.1:${port}/r/models-route/v1/models`, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.deepEqual(body, { models: [] });
      assert.equal(requestCount, 0, 'answered locally, no upstream call');
    } finally {
      server.close();
      await new Promise((resolve) => stub.close(resolve));
      routesMod.resetRoutes();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Proxy memda-worker alias-swap tests.
// A lead CLI's subagents ask for the alias; the
// proxy re-targets it, per request, to the route + model of that lead session's current
// pick (pushed by CTM over /_admin/lead-worker-picks). Every other request is
// byte-identical. Moved here from the former tests-e2e/lead-worker-picks.test.js (a
// standalone e2e file pushed tests-e2e past the file-count ceiling). Helpers are `lwp`-
// prefixed to avoid clashing with the blocks above. This file NEVER touches 3456/3457/3459.
// ─────────────────────────────────────────────────────────────────────────

const {
  WORKER_MODEL_ALIAS, resolveWorkerAlias, setPicks, getPick, pickCount, noteLeadModel, lastLeadModel, forgetToken,
} = leadWorkerPicks;

const LWP_SESSION_ID = '11111111-2222-4333-8444-555555555555';
const LWP_LEAD_TOKEN = 'ctml_' + 'd'.repeat(32);
const LWP_CODEX_LEAD_TOKEN = 'ctml_' + 'e'.repeat(32);
const LWP_OAUTH_SECRET = 'oauth-subscription-secret';
const LWP_EMPTY_REASONING_PARAMS = { low: {}, medium: {}, xhigh: {}, off: {} };
const lwpPick = (overrides = {}) => ({ ctmSessionId: LWP_SESSION_ID, processGeneration: 1,
  harness: 'claude-code', revision: 1, alias: 'pick-r', model: 'deepseek-x', effort: undefined,
  metadataRevision: 'a'.repeat(64), ...overrides });
const lwpLeadEntry = (overrides = {}) => ({ ctmSessionId: LWP_SESSION_ID, kind: 'lead', purpose: 'routed-primary',
  delegateScope: true, processGeneration: 1, harness: 'claude-code', aliases: ['r'], ...overrides });

const LWP_ANTHROPIC_MESSAGE_JSON = {
  id: 'msg_stub',
  type: 'message',
  role: 'assistant',
  model: 'stub',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
};

// A stub upstream that records {method, url, headers, bodyText} and answers a minimal
// non-streaming Anthropic message JSON.
function lwpStartStubUpstream() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, headers: req.headers, bodyText });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(LWP_ANTHROPIC_MESSAGE_JSON));
    });
  });
  return { server, requests };
}

function lwpListenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function lwpCloseServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function lwpPostJson(url, body, headers = {}) {
  return testFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('proxy worker alias swap (real proxy + stub upstreams)', () => {
  let oauthStub; let oauthRequests; let oauthPort;
  let pickStub; let pickRequests; let pickPort;
  let proxyServer; let proxyPort;
  const adminSecret = 'lead-worker-picks-secret';

  const adminHeaders = () => ({ 'x-ctm-proxy-admin': adminSecret });
  const pickFacts = new Map();
  // `cleared` rides WITH the table (omitted -> the push carries no marks, replacing any).
  const pushPicks = (picks, { processGeneration = 1, harness = 'claude-code', cleared } = {}) => lwpPostJson(
    `http://127.0.0.1:${proxyPort}/_admin/lead-worker-picks`, { picks: picks.map((pick) => ({
      ctmSessionId: LWP_SESSION_ID, processGeneration, harness, revision: 1,
      metadataRevision: pickFacts.get(pick.alias)?.factsRevision, ...pick,
    })), cleared }, adminHeaders());

  // Send an /r/anthropic-oauth/v1/messages request with the lead token.
  const send = (model, { headers = {}, body } = {}) => testFetch(
    `http://127.0.0.1:${proxyPort}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${LWP_LEAD_TOKEN}`, ...headers },
      body: body !== undefined ? body : JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }),
    },
  );

  async function boot() {
    workerTokens.resetTokens();
    leadWorkerPicks.setPicks([]);
    leadWorkerPicks.forgetToken(LWP_LEAD_TOKEN); // fresh per-token last-lead-model state
    routesMod.setRoutes([]);
    ({ server: oauthStub, requests: oauthRequests } = lwpStartStubUpstream());
    ({ server: pickStub, requests: pickRequests } = lwpStartStubUpstream());
    oauthPort = await lwpListenEphemeral(oauthStub);
    pickPort = await lwpListenEphemeral(pickStub);
    routesMod.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${oauthPort}/v1`);
    proxyServer = await proxy.start({ port: 0, adminSecret, resolveOauthToken: async () => ({ token: LWP_OAUTH_SECRET }) });
    proxyPort = proxyServer.address().port;
    const deployment = (routeId, wireModelId, protocol, factsRevision) => ({ version: 1,
      providerId: routeId, routeId, wireModelId, identityId: wireModelId, factsRevision, protocol,
      contextTokens: 100000, inputTokens: null, maxOutputTokens: 8192, limitsSource: 'deployment-override',
      sourceKey: `fixture-${routeId}`, observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: ['low', 'medium'] });
    const pickAnthropicFacts = deployment('pick-r', 'deepseek-x', 'anthropic-messages', 'a'.repeat(64));
    const pickChatFacts = deployment('pick-r-chat', 'deepseek-x', 'openai-chat', 'b'.repeat(64));
    const codexLeadFacts = deployment('codex-lead', 'codex-primary-model', 'openai-chat', 'c'.repeat(64));
    pickFacts.set('pick-r', pickAnthropicFacts);
    pickFacts.set('pick-r-chat', pickChatFacts);
    // The built-in anthropic-oauth route is always available; push the pick route.
    // `pick-r-chat` is the openai-chat twin used by the Responses-face test: the Responses
    // face cannot serve an anthropic-messages route (502 route_not_servable), so a codex child's
    // swap must land on a route whose upstream_apis can be served from that face.
    await lwpPostJson(`http://127.0.0.1:${proxyPort}/_admin/routes`, {
      routes: [{
        id: 'pick-r',
        type: 'anthropic',
        base_url: `http://127.0.0.1:${pickPort}/v1`,
        upstream_apis: ['anthropic-messages'],
        headers: { 'x-api-key': 'pick-key' },
        reasoning_params: LWP_EMPTY_REASONING_PARAMS,
        model_deployments: [pickAnthropicFacts],
        metadata_revision: deploymentFacts.modelDeploymentsHash([pickAnthropicFacts]),
      }, {
        id: 'pick-r-chat',
        type: 'openai-compatible',
        base_url: `http://127.0.0.1:${pickPort}/v1`,
        upstream_apis: ['openai-chat'],
        headers: { 'x-api-key': 'pick-key' },
        reasoning_params: LWP_EMPTY_REASONING_PARAMS,
        model_deployments: [pickChatFacts],
        metadata_revision: deploymentFacts.modelDeploymentsHash([pickChatFacts]),
      }, {
        id: 'codex-lead',
        type: 'openai-compatible',
        base_url: `http://127.0.0.1:${pickPort}/v1`,
        upstream_apis: ['openai-chat'],
        headers: { 'x-api-key': 'lead-key' },
        reasoning_params: LWP_EMPTY_REASONING_PARAMS,
        model_deployments: [codexLeadFacts],
        metadata_revision: deploymentFacts.modelDeploymentsHash([codexLeadFacts]),
      }],
    }, adminHeaders());
    const reg = await lwpPostJson(`http://127.0.0.1:${proxyPort}/_admin/tokens`, {
      kind: 'lead', token: LWP_LEAD_TOKEN, ctmSessionId: LWP_SESSION_ID,
      aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS], bindings: [], processGeneration: 1,
      purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'native-claude-thread',
    }, adminHeaders());
    assert.equal(reg.status, 200);
    const codexReg = await lwpPostJson(`http://127.0.0.1:${proxyPort}/_admin/tokens`, {
      kind: 'lead', token: LWP_CODEX_LEAD_TOKEN, ctmSessionId: LWP_SESSION_ID,
      aliases: ['codex-lead'], bindings: [{ alias: 'codex-lead', wireModelId: 'codex-primary-model',
        harness: 'codex-cli', metadataRevision: codexLeadFacts.factsRevision }], processGeneration: 2,
      purpose: 'routed-primary', delegateScope: true, harness: 'codex-cli',
      providerThreadId: 'routed-codex-thread',
    }, adminHeaders());
    assert.equal(codexReg.status, 200);
  }

  beforeEach(async () => {
    if (proxyServer) await lwpCloseServer(proxyServer);
    if (oauthStub) await lwpCloseServer(oauthStub);
    if (pickStub) await lwpCloseServer(pickStub);
    await boot();
  });

  after(async () => {
    if (proxyServer) await lwpCloseServer(proxyServer);
    if (oauthStub) await lwpCloseServer(oauthStub);
    if (pickStub) await lwpCloseServer(pickStub);
    routesMod.setOauthLegacyBaseUrlForTests(null);
    routesMod.resetRoutes();
    workerTokens.resetTokens();
    leadWorkerPicks.setPicks([]);
  });

  it('a memda-worker request re-targets to the pick route + model, never the lead route, and leaks no bearer', async () => {
    const pushed = await pushPicks([{ ctmSessionId: LWP_SESSION_ID, alias: 'pick-r', model: 'deepseek-x' }]);
    assert.equal(pushed.status, 200);
    assert.deepEqual(await pushed.json(), { ok: true, count: 1 });

    oauthRequests.length = 0;
    pickRequests.length = 0;
    const resp = await send(WORKER_MODEL_ALIAS, { headers: { 'x-claude-code-agent-id': 'a1' } });
    assert.equal(resp.status, 200);

    assert.equal(pickRequests.length, 1, 'the pick route upstream was reached');
    const pickReq = pickRequests[0];
    assert.equal(JSON.parse(pickReq.bodyText).model, 'deepseek-x');
    assert.equal(pickReq.headers['x-api-key'], 'pick-key');
    assert.equal(oauthRequests.length, 0, 'the lead token route was never hit');

    // the keychain OAuth bearer never appears on the pick route.
    for (const [, value] of Object.entries(pickReq.headers)) {
      assert.ok(!String(value).includes(LWP_OAUTH_SECRET), `header leaked oauth secret: ${value}`);
    }
    assert.equal(pickReq.headers.authorization, undefined);
  });

  it('no pick and no last lead model -> 503 subagent_pick_unavailable; then the lead model is remembered', async () => {
    assert.equal((await pushPicks([])).status, 200);

    // fresh token, no pick, never cleared -> a retryable 503, never a silent fallback.
    const unset = await send(WORKER_MODEL_ALIAS);
    assert.equal(unset.status, 503); assert.match(await unset.text(), /subagent_pick_unavailable/);

    // the cleared mark is what authorises the fallback; then a lead request is remembered.
    assert.equal((await pushPicks([], { cleared: [LWP_SESSION_ID] })).status, 200);
    oauthRequests.length = 0;
    const lead = await send('claude-sonnet-5-5');
    assert.equal(lead.status, 200);
    assert.equal(oauthRequests.length, 1);
    assert.equal(JSON.parse(oauthRequests[0].bodyText).model, 'claude-sonnet-5-5');

    // The alias now resolves to the remembered model on the token's OWN route.
    oauthRequests.length = 0;
    pickRequests.length = 0;
    const swapped = await send(WORKER_MODEL_ALIAS);
    assert.equal(swapped.status, 200);
    assert.equal(oauthRequests.length, 1, 'last-lead-model swap serves on the token route');
    assert.equal(JSON.parse(oauthRequests[0].bodyText).model, 'claude-sonnet-5-5');
    assert.equal(pickRequests.length, 0);
  });

  it('a non-alias request forwards byte-identical, with and without a pick entry', async () => {
    const raw = '{"max_tokens": 5,  "model":"claude-sonnet-5-5","messages":[{"role":"user","content":"hi"}]}';
    const sendRaw = () => lwpPostJson(
      `http://127.0.0.1:${proxyPort}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`,
      raw,
      { authorization: `Bearer ${LWP_LEAD_TOKEN}` },
    );

    // Without a pick entry for the session.
    await pushPicks([]);
    oauthRequests.length = 0;
    assert.equal((await sendRaw()).status, 200);
    assert.equal(oauthRequests.length, 1);
    assert.equal(oauthRequests[0].bodyText, raw);

    // With a pick entry for the session.
    await pushPicks([{ ctmSessionId: LWP_SESSION_ID, alias: 'pick-r', model: 'deepseek-x' }]);
    oauthRequests.length = 0;
    pickRequests.length = 0;
    assert.equal((await sendRaw()).status, 200);
    assert.equal(oauthRequests.length, 1);
    assert.equal(oauthRequests[0].bodyText, raw, 'byte-identical even with a pick entry present');
    assert.equal(pickRequests.length, 0);
  });

  // A Codex
  // child always keeps the parent's provider -- CTM's proxy -- and requests the worker alias on the
  // Responses face. The proxy's per-request swap re-targets it to the pick route + model, exactly as
  // it does on the Anthropic face (the swap is face-agnostic: oauth-proxy.js resolveWorkerAlias runs
  // before the face dispatch). The Codex-style body omits `stream`, which the proxy must read as
  // non-stream (never `undefined` -> falsey -> a broken SSE downstream).
  it('a Responses-face memda-worker request on a routed codex lead swaps to the pick route + model, never the lead route, and leaks no bearer', async () => {
    const pushed = await pushPicks([{ ctmSessionId: LWP_SESSION_ID, alias: 'pick-r-chat', model: 'deepseek-x' }],
      { processGeneration: 2, harness: 'codex-cli' });
    assert.equal(pushed.status, 200);

    oauthRequests.length = 0;
    pickRequests.length = 0;
    // A minimal Codex-style Responses request on the LEAD's alias, with NO `stream` field. The
    // proxy swaps the alias to `pick-r-chat` before dispatch, so the Responses face is served by
    // the pick route (openai-chat -> chat-translate).
    const resp = await lwpPostJson(
      'http://127.0.0.1:' + proxyPort + '/r/codex-lead/v1/responses',
      { model: WORKER_MODEL_ALIAS, input: 'hi' },
      { authorization: `Bearer ${LWP_CODEX_LEAD_TOKEN}` },
    );
    assert.equal(resp.status, 200, 'the translated non-stream Responses request completes');

    assert.equal(pickRequests.length, 1, 'the pick route upstream was reached');
    const pickReq = pickRequests[0];
    assert.equal(pickReq.url, '/v1/chat/completions', 'the pick route was served on the chat upstream');
    assert.equal(JSON.parse(pickReq.bodyText).model, 'deepseek-x', 'the pick model reached the pick route');
    assert.equal(pickReq.headers['x-api-key'], 'pick-key');
    assert.equal(oauthRequests.length, 0, 'the lead token route was never hit');

    // parity: the keychain OAuth bearer never appears on the pick route.
    for (const [, value] of Object.entries(pickReq.headers)) {
      assert.ok(!String(value).includes(LWP_OAUTH_SECRET), `header leaked oauth secret: ${value}`);
    }
    assert.equal(pickReq.headers.authorization, undefined);
  });

  it('GET /_admin/lead-worker-picks reports count + session ids only, and 400s a malformed push', async () => {
    await pushPicks([{ ctmSessionId: LWP_SESSION_ID, alias: 'pick-r', model: 'deepseek-x' }]);
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/lead-worker-picks`, { headers: adminHeaders() });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.deepEqual({ ...body, resolutions: Array.isArray(body.resolutions), cleared: Array.isArray(body.cleared) }, { count: 1, sessions: [LWP_SESSION_ID], resolutions: true, cleared: true });
    assert.ok(!JSON.stringify(body).includes('deepseek-x'), 'the readback never carries the model');

    // A malformed push is a 400 and leaves the previous table in place.
    const bad = await pushPicks([{ ctmSessionId: '', alias: 'a', model: 'm' }]);
    assert.equal(bad.status, 400);
    assert.ok('error' in await bad.json());
    assert.equal((await (await testFetch(`http://127.0.0.1:${proxyPort}/_admin/lead-worker-picks`, { headers: adminHeaders() })).json()).count, 1);
  });
});

// ── pure-unit contracts (no server) ──────────────────────────────────────
describe('lead-worker-picks unit contracts', () => {
  after(() => { setPicks([]); });

  it('a worker (ctmw_) token never swaps, even with a pick for its session', () => {
    setPicks([lwpPick()]);
    try {
      assert.deepEqual(
        resolveWorkerAlias({
          token: 'x',
          tokenEntry: { ctmSessionId: LWP_SESSION_ID, kind: 'worker', aliases: ['pick-r'] },
          tokenAlias: 'pick-r',
          model: WORKER_MODEL_ALIAS,
        }),
        { swapped: false },
      );
    } finally {
      setPicks([]);
    }
  });

  it('a non-alias model is a no-op; a lead pick resolves to the pick route + model', () => {
    setPicks([lwpPick()]);
    try {
      assert.deepEqual(
        resolveWorkerAlias({ token: 'x', tokenEntry: lwpLeadEntry(), tokenAlias: 'r', model: 'claude-sonnet-5-5' }),
        { swapped: false },
      );
      assert.deepEqual(
        resolveWorkerAlias({ token: 'x', tokenEntry: lwpLeadEntry(), tokenAlias: 'r', model: WORKER_MODEL_ALIAS }),
        { swapped: true, alias: 'pick-r', model: 'deepseek-x', effort: undefined,
          metadataRevision: 'a'.repeat(64), processGeneration: 1, harness: 'claude-code', revision: 1, source: 'pick' },
      );
      assert.deepEqual(getPick(LWP_SESSION_ID), { processGeneration: 1, harness: 'claude-code', revision: 1,
        alias: 'pick-r', model: 'deepseek-x', effort: undefined, metadataRevision: 'a'.repeat(64) });
      assert.equal(pickCount(), 1);
    } finally {
      setPicks([]);
    }
  });

  it('with no pick, the token\'s own last non-alias model is used on its own alias', () => {
    setPicks([], { cleared: [LWP_SESSION_ID] });
    forgetToken('tok-1');
    noteLeadModel('tok-1', 'claude-sonnet-5-5');
    assert.equal(lastLeadModel('tok-1'), 'claude-sonnet-5-5');
    assert.deepEqual(
      resolveWorkerAlias({ token: 'tok-1', tokenEntry: lwpLeadEntry(), tokenAlias: 'r', model: WORKER_MODEL_ALIAS }),
      { swapped: true, alias: 'r', model: 'claude-sonnet-5-5', source: 'last_lead_model' },
    );
    // Never another token's state.
    assert.equal(lastLeadModel('tok-2'), null);
    assert.deepEqual(
      resolveWorkerAlias({ token: 'tok-2', tokenEntry: lwpLeadEntry(), tokenAlias: 'r', model: WORKER_MODEL_ALIAS }),
      { error: 'subagent_pick_unset' },
    );
    forgetToken('tok-1');
  });

  it('setPicks throws TypeError on a malformed entry and keeps the previous table', () => {
    setPicks([lwpPick()]);
    assert.throws(() => setPicks([lwpPick({ ctmSessionId: '' })]), TypeError);
    assert.throws(() => setPicks([lwpPick({ alias: '' })]), TypeError);
    assert.throws(() => setPicks([lwpPick({ model: '' })]), TypeError);
    assert.throws(() => setPicks([lwpPick({ effort: 5 })]), TypeError);
    assert.throws(() => setPicks('nope'), TypeError);
    // The previous table survived the failed replace.
    assert.deepEqual(getPick(LWP_SESSION_ID), { processGeneration: 1, harness: 'claude-code', revision: 1,
      alias: 'pick-r', model: 'deepseek-x', effort: undefined, metadataRevision: 'a'.repeat(64) });
    setPicks([]);
  });

  it('noteLeadModel ignores the empty model and the worker alias itself', () => {
    forgetToken('tok-z');
    noteLeadModel('tok-z', '');
    assert.equal(lastLeadModel('tok-z'), null);
    noteLeadModel('tok-z', WORKER_MODEL_ALIAS);
    assert.equal(lastLeadModel('tok-z'), null);
    noteLeadModel('tok-z', 'claude-sonnet-5-5');
    assert.equal(lastLeadModel('tok-z'), 'claude-sonnet-5-5');
    forgetToken('tok-z');
    assert.equal(lastLeadModel('tok-z'), null);
  });
});

// ── supervisor push (no child) ─────────────────────────────────────
describe('supervisor pushLeadWorkerPicks (no child)', () => {
  after(() => { proxySupervisor._internals._leadWorkerPicks = []; });

  it('stores the table and resolves {ok:false,reason} (no throw) with no child running', async () => {
    try { proxySupervisor.stop(); } catch { /* expected: nothing running */ }
    proxySupervisor._internals._leadWorkerPicks = [];
    const picks = [lwpPick()];
    const result = await proxySupervisor.pushLeadWorkerPicks(picks);
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, 'string');
    assert.deepEqual(proxySupervisor._internals._leadWorkerPicks, picks);
    // A shallow copy is stored, not the caller's array identity.
    assert.notEqual(proxySupervisor._internals._leadWorkerPicks, picks);
    proxySupervisor._internals._leadWorkerPicks = [];
  });
});

// ── supervisor replay across a real child SIGKILL ──────────────────
// Mirrors the harness of tests/oauth-proxy.test.js's
// "oauth-proxy-supervisor lead tokens (real child spawn)" block. The supervisor owns the
// child spawn (no direct child_process require here); the injected route fetcher keeps the
// child off the live feed. This file binds real ports and SIGKILLs a real proxy child, so
// it lives in the e2e tier.
// The child's admin secret is deliberately not exposed, so the replayed table is proven
// BEHAVIOURALLY: the pick route points at a real stub upstream, so a `memda-worker`
// request after the restart reaches that stub only if the pick table was replayed.
describe('supervisor lead-worker-picks replay (real child spawn)', () => {
  const LEAD_ALIAS = 'lead-alias-1';
  const PICK_ALIAS = 'pick-alias-1';
  let rfStub; let rfRequests; let rfPort;
  const leadFacts = { version: 1, providerId: LEAD_ALIAS, routeId: LEAD_ALIAS,
    wireModelId: 'lead-model', identityId: 'lead-model', factsRevision: 'd'.repeat(64),
    protocol: 'anthropic-messages', contextTokens: 65536, inputTokens: null, maxOutputTokens: 4096,
    limitsSource: 'deployment-override', sourceKey: 'fixture-lead', observedAt: '2026-10-14T00:00:00.000Z',
    inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium'] };
  const targetFacts = { ...leadFacts, providerId: PICK_ALIAS, routeId: PICK_ALIAS,
    wireModelId: 'deepseek-x', identityId: 'deepseek-x', factsRevision: 'e'.repeat(64),
    sourceKey: 'fixture-pick' };

  function stubRoutesFetcher() {
    proxySupervisor._internals._setRouteFetcherForTest(async () => ([
      {
        id: LEAD_ALIAS,
        type: 'anthropic',
        base_url: 'http://127.0.0.1:1/v1', // reserved port: never a listener
        upstream_apis: ['anthropic-messages'],
        headers: {},
        reasoning_params: LWP_EMPTY_REASONING_PARAMS,
        model_deployments: [leadFacts],
        metadata_revision: deploymentFacts.modelDeploymentsHash([leadFacts]),
      },
      {
        id: PICK_ALIAS,
        type: 'anthropic',
        base_url: `http://127.0.0.1:${rfPort}/v1`,
        upstream_apis: ['anthropic-messages'],
        headers: {},
        reasoning_params: LWP_EMPTY_REASONING_PARAMS,
        model_deployments: [targetFacts],
        metadata_revision: deploymentFacts.modelDeploymentsHash([targetFacts]),
      },
    ]));
  }

  // A `memda-worker` generation request; returns the status.
  function sendAlias(port, token) {
    return testFetch(`http://127.0.0.1:${port}/r/${LEAD_ALIAS}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: WORKER_MODEL_ALIAS, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }),
    }).then((r) => r.status, () => 0);
  }

  it('a pushed pick table survives a child SIGKILL and is replayed into the new child', async (t) => {
    workerTokens.resetTokens();
    proxySupervisor._internals._leadTokens.clear();
    proxySupervisor._internals._pendingLeadRevokes.clear();
    proxySupervisor._internals._leadWorkerPicks = [];
    ({ server: rfStub, requests: rfRequests } = lwpStartStubUpstream());
    rfPort = await lwpListenEphemeral(rfStub);
    stubRoutesFetcher();
    const port = await pickPortNumber();
    t.after(() => {
      proxySupervisor._internals._leadTokens.clear();
      proxySupervisor._internals._pendingLeadRevokes.clear();
      proxySupervisor._internals._leadWorkerPicks = [];
      workerTokens.resetTokens();
      try { proxySupervisor.stop(); } catch { /* expected: already stopped at teardown */ }
      return lwpCloseServer(rfStub);
    });

    const started = proxySupervisor.start({ port });
    assert.equal(started.ok, true);
    await waitFor(() => proxySupervisor.isRunning() === true, { label: 'proxy running' });
    await waitFor(() => proxySupervisor.waitForHealth({ port, timeoutMs: 500 }), { label: 'proxy healthy' });

    // Register a lead token, then push picks pointing at the real stub route.
    const reg = await proxySupervisor.registerLeadToken({ ctmSessionId: LWP_SESSION_ID, aliases: [LEAD_ALIAS],
      bindings: [{ alias: LEAD_ALIAS, wireModelId: leadFacts.wireModelId,
        harness: 'claude-code', metadataRevision: leadFacts.factsRevision }], processGeneration: 1,
      purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'lead-thread', port });
    assert.equal(reg.ok, true);
    const token = reg.token;
    // start() replays routes only when a lead token already exists; push them now.
    assert.deepEqual(await proxySupervisor.pushRoutesNow({ port }), { ok: true, count: 2 });
    const pushed = await proxySupervisor.pushLeadWorkerPicks([lwpPick({ alias: PICK_ALIAS, model: 'deepseek-x',
      metadataRevision: targetFacts.factsRevision })], { port });
    assert.equal(pushed.ok, true);

    // Live push works: the alias request reaches the pick stub with the pick model.
    await waitFor(async () => (await sendAlias(port, token)) === 200, { label: 'live swap reaches pick stub' });
    assert.ok(rfRequests.some((r) => JSON.parse(r.bodyText).model === 'deepseek-x'), 'pick model reached the stub');

    // SIGKILL the child: the fresh child starts empty, so only a replay proves persistence.
    rfRequests.length = 0;
    const firstPid = (await proxySupervisor.status({ port })).pid;
    assert.equal(typeof firstPid, 'number');
    process.kill(firstPid, 'SIGKILL');
    await waitFor(async () => {
      const s = await proxySupervisor.status({ port });
      return Boolean(s?.running === true && s.pid !== firstPid);
    }, { label: 'auto-restarted' });

    // The replayed table serves the same swap on the new child.
    await waitFor(async () => (await sendAlias(port, token)) === 200, { label: 'replayed swap reaches pick stub' });
    assert.ok(rfRequests.some((r) => JSON.parse(r.bodyText).model === 'deepseek-x'), 'replayed pick model reached the stub');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Typed lead-refusal tests.
// A refused AUTHENTICATED lead keeps its exact HTTP 400, error.type
// 'invalid_request_error', error.code 'invalid_model' and generic message, and now names the
// FIRST failing authorization predicate in error.reason. Every refused path is proven to
// dial nothing, and neither the response body nor the one telemetry line may carry the task
// or secret sentinel. Authorization, retry and fallback behaviour is unchanged: no retry, no
// substitute model, no weaker token binding.
// The full routed-subagent path is NOT claimed here -- asks for instrumentation first
// and a reproduction on isolated dev.
// Predicates that the transport cannot currently reach (harness, owner generation,
// unsupported purpose) are covered by the pure-leaf block below, which is the extracted
// seam itself, not a stand-in for an end-to-end path.
// ─────────────────────────────────────────────────────────────────────────

const W4_ROUTED_SESSION_ID = '22222222-3333-4444-8555-666666666666';
const W4_NATIVE_SESSION_ID = '33333333-4444-4555-8666-777777777777';
const W4_ROUTED_TOKEN = 'ctml_' + '1'.repeat(32);
const W4_NATIVE_TOKEN = 'ctml_' + '2'.repeat(32);
const W4_SCOPELESS_TOKEN = 'ctml_' + '3'.repeat(32);
const W4_ROUTED_GENERATION = 7;
const W4_LEAD_ALIAS = 'w4-lead';
const W4_TARGET_ALIAS = 'w4-target';
const W4_RESP_ALIAS = 'w4-target-resp';
const W4_QUAR_ALIAS = 'w4-target-quarantined';
const W4_LEAD_MODEL = 'w4-lead-model';
const W4_FORGED_MODEL = 'w4-forged-model';
const W4_TARGET_MODEL = 'w4-target-model';
const W4_RESP_MODEL = 'w4-target-model-resp';
const W4_QUAR_MODEL = 'w4-quarantined-model';
const W4_FACTS_REVISION = 'a'.repeat(64);
const W4_TARGET_FACTS_REVISION = 'b'.repeat(64);
const W4_RESP_FACTS_REVISION = 'c'.repeat(64);
const W4_QUAR_FACTS_REVISION = 'd'.repeat(64);
const W4_STALE_FACTS_REVISION = 'e'.repeat(64);
// Synthetic sentinels: a refused request must never echo either one back.
const W4_TASK_SENTINEL = 'TASK-SENTINEL-must-not-be-echoed';
const W4_SECRET_SENTINEL = 'sk-ant-oat-SECRET-SENTINEL-0123456789';
const W4_GENERIC_REFUSAL_MESSAGE = 'The requested model is not authorized for this lead token.';

describe('typed lead refusal reasons (real proxy dispatcher + stub upstreams)', () => {
  // lwpStartStubUpstream() returns {server, requests}: the recording array is a sibling of the
  // server, never a property of it. Both are held here exactly like oauthRequests/pickRequests.
  let w4Stub; let w4Requests; let w4OauthStub; let w4OauthRequests; let w4Server; let w4Port;
  const adminSecret = 'lead-refusal-secret';

  const adminHeaders = () => ({ 'x-ctm-proxy-admin': adminSecret });

  const w4Deployment = (routeId, wireModelId, protocol, factsRevision) => ({ version: 1,
    providerId: routeId, routeId, wireModelId, identityId: wireModelId, factsRevision, protocol,
    contextTokens: 100000, inputTokens: null, maxOutputTokens: 8192, limitsSource: 'deployment-override',
    sourceKey: `fixture-${routeId}`, observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'],
    toolCalling: null, reasoningLevels: ['low', 'medium'] });

  const w4LeadFacts = w4Deployment(W4_LEAD_ALIAS, W4_LEAD_MODEL, 'anthropic-messages', W4_FACTS_REVISION);
  const w4TargetFacts = w4Deployment(W4_TARGET_ALIAS, W4_TARGET_MODEL, 'anthropic-messages', W4_TARGET_FACTS_REVISION);
  const w4RespFacts = w4Deployment(W4_RESP_ALIAS, W4_RESP_MODEL, 'openai-responses', W4_RESP_FACTS_REVISION);
  const w4QuarFacts = w4Deployment(W4_QUAR_ALIAS, W4_QUAR_MODEL, 'anthropic-messages', W4_QUAR_FACTS_REVISION);

  // Every refusal request carries both sentinels asserts neither reaches the client
  // or the telemetry line.
  const w4Body = (model, extra = {}) => JSON.stringify({
    model,
    max_tokens: 5,
    messages: [{ role: 'user', content: `please read ${W4_TASK_SENTINEL}` }],
    metadata: { user_id: W4_SECRET_SENTINEL },
    ...extra,
  });

  const w4Pick = (overrides = {}) => ({ ctmSessionId: W4_ROUTED_SESSION_ID,
    processGeneration: W4_ROUTED_GENERATION, harness: 'claude-code', revision: 1,
    alias: W4_TARGET_ALIAS, model: W4_TARGET_MODEL, metadataRevision: W4_TARGET_FACTS_REVISION, ...overrides });

  const pushPicks = (picks) => lwpPostJson(`http://127.0.0.1:${w4Port}/_admin/lead-worker-picks`, { picks }, adminHeaders());

  // The refusal's one telemetry line is captured around exactly one request; nothing else in
  // this file logs while it runs (tests in a file run sequentially).
  async function w4Send(pathPrefix, token, body, headers = {}) {
    const lines = [];
    const originalLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    let resp;
    try {
      resp = await testFetch(`http://127.0.0.1:${w4Port}/r/${pathPrefix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
        body,
      });
    } finally {
      console.log = originalLog;
    }
    return { status: resp.status, text: await resp.text(), lines };
  }

  // Every refusal checked in one place: unchanged status + code + generic message, the exact
  // reason, zero upstream sends, and no sentinel in the body or the single log line.
  function assertRefused(result, reason) {
    assert.equal(result.status, 400, `expected a 400 refusal, got: ${result.text}`);
    const body = JSON.parse(result.text);
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'invalid_request_error');
    assert.equal(body.error.code, 'invalid_model');
    assert.equal(body.error.reason, reason);
    assert.equal(body.error.message, W4_GENERIC_REFUSAL_MESSAGE);
    assert.ok(SAFE_LEAD_REFUSAL_REASONS.includes(body.error.reason), 'reason is from the finite vocabulary');
    assert.ok(!result.text.includes(W4_TASK_SENTINEL), 'the refusal body never echoes the task sentinel');
    assert.ok(!result.text.includes(W4_SECRET_SENTINEL), 'the refusal body never echoes the secret sentinel');

    const telemetryLines = result.lines.filter((line) => line.includes('[model-proxy] req'));
    assert.equal(telemetryLines.length, 1, `exactly one telemetry line per refusal: ${JSON.stringify(result.lines)}`);
    assert.ok(telemetryLines[0].includes('status=400'), telemetryLines[0]);
    assert.match(telemetryLines[0], new RegExp(` refusal_reason=${reason}$`));
    for (const line of result.lines) {
      assert.ok(!line.includes(W4_TASK_SENTINEL), 'the telemetry line never carries the task sentinel');
      assert.ok(!line.includes(W4_SECRET_SENTINEL), 'the telemetry line never carries the secret sentinel');
    }

    assert.equal(w4Requests.length, 0, 'a refusal dials no route upstream');
    assert.equal(w4OauthRequests.length, 0, 'a refusal dials no oauth upstream');
  }

  async function boot() {
    workerTokens.resetTokens();
    leadWorkerPicks.setPicks([]);
    // Fresh per-token last-lead-model state: one test's remembered model must never reach
    // another test's alias request (state is keyed by token).
    leadWorkerPicks.forgetToken(W4_ROUTED_TOKEN);
    leadWorkerPicks.forgetToken(W4_NATIVE_TOKEN);
    leadWorkerPicks.forgetToken(W4_SCOPELESS_TOKEN);
    routesMod.setRoutes([]);
    ({ server: w4Stub, requests: w4Requests } = lwpStartStubUpstream());
    ({ server: w4OauthStub, requests: w4OauthRequests } = lwpStartStubUpstream());
    const stubPort = await lwpListenEphemeral(w4Stub);
    const oauthPort = await lwpListenEphemeral(w4OauthStub);
    routesMod.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${oauthPort}/v1`);
    w4Server = await proxy.start({ port: 0, adminSecret, resolveOauthToken: async () => ({ token: W4_SECRET_SENTINEL }) });
    w4Port = w4Server.address().port;

    const routesPush = await lwpPostJson(`http://127.0.0.1:${w4Port}/_admin/routes`, { routes: [{
      id: W4_LEAD_ALIAS,
      type: 'anthropic',
      base_url: `http://127.0.0.1:${stubPort}/v1`,
      upstream_apis: ['anthropic-messages'],
      headers: { 'x-api-key': 'w4-lead-key' },
      reasoning_params: LWP_EMPTY_REASONING_PARAMS,
      model_deployments: [w4LeadFacts],
      metadata_revision: deploymentFacts.modelDeploymentsHash([w4LeadFacts]),
    }, {
      id: W4_TARGET_ALIAS,
      type: 'anthropic',
      base_url: `http://127.0.0.1:${stubPort}/v1`,
      upstream_apis: ['anthropic-messages'],
      headers: { 'x-api-key': 'w4-target-key' },
      reasoning_params: LWP_EMPTY_REASONING_PARAMS,
      model_deployments: [w4TargetFacts],
      metadata_revision: deploymentFacts.modelDeploymentsHash([w4TargetFacts]),
    }, {
      id: W4_RESP_ALIAS,
      type: 'openai-compatible',
      base_url: `http://127.0.0.1:${stubPort}/v1`,
      upstream_apis: ['openai-responses'],
      headers: { 'x-api-key': 'w4-resp-key' },
      reasoning_params: LWP_EMPTY_REASONING_PARAMS,
      model_deployments: [w4RespFacts],
      metadata_revision: deploymentFacts.modelDeploymentsHash([w4RespFacts]),
    }, {
      id: W4_QUAR_ALIAS,
      type: 'anthropic',
      base_url: `http://127.0.0.1:${stubPort}/v1`,
      upstream_apis: ['anthropic-messages'],
      headers: { 'x-api-key': 'w4-quar-key' },
      reasoning_params: LWP_EMPTY_REASONING_PARAMS,
      model_deployments: [w4QuarFacts],
      metadata_revision: deploymentFacts.modelDeploymentsHash([w4QuarFacts]),
      // One quarantined capability for exactly this model+harness: workerCapabilityForModel
      // reports invalid, so the target is unservable (capability half).
      worker_capabilities: [{ model_id: W4_QUAR_MODEL, harness: 'claude-code', state: 'quarantined',
        revision: 1, expires_at: '2099-01-01T00:00:00.000Z', generation_protocol: 'anthropic-messages',
        count_tokens_mode: 'upstream', count_tokenizer: null, max_output_tokens: null,
        reasoning_field: null }],
    }] }, adminHeaders());
    // /_admin/routes answers 204 (and setRoutes() skips a malformed row silently), so the
    // fixture's own acceptance is re-read from the in-process table instead.
    assert.equal(routesPush.status, 204);
    for (const alias of [W4_LEAD_ALIAS, W4_TARGET_ALIAS, W4_RESP_ALIAS, W4_QUAR_ALIAS]) {
      assert.ok(routesMod.getRoute(alias), `fixture route ${alias} was accepted`);
    }
    assert.equal(routesMod.getRoute(W4_QUAR_ALIAS).workerCapabilities.length, 1,
      'the quarantined capability reached the route table');

    const leadReg = await lwpPostJson(`http://127.0.0.1:${w4Port}/_admin/tokens`, {
      kind: 'lead', token: W4_ROUTED_TOKEN, ctmSessionId: W4_ROUTED_SESSION_ID,
      aliases: [W4_LEAD_ALIAS],
      bindings: [{ alias: W4_LEAD_ALIAS, wireModelId: W4_LEAD_MODEL, harness: 'claude-code',
        metadataRevision: w4LeadFacts.factsRevision }],
      processGeneration: W4_ROUTED_GENERATION,
      purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'w4-routed-thread',
    }, adminHeaders());
    assert.equal(leadReg.status, 200);
    const nativeReg = await lwpPostJson(`http://127.0.0.1:${w4Port}/_admin/tokens`, {
      kind: 'lead', token: W4_NATIVE_TOKEN, ctmSessionId: W4_NATIVE_SESSION_ID,
      aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS], bindings: [], processGeneration: 3,
      purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'w4-native-thread',
    }, adminHeaders());
    assert.equal(nativeReg.status, 200);
    const scopelessReg = await lwpPostJson(`http://127.0.0.1:${w4Port}/_admin/tokens`, {
      kind: 'lead', token: W4_SCOPELESS_TOKEN, ctmSessionId: W4_NATIVE_SESSION_ID,
      aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS], bindings: [], processGeneration: 4,
      purpose: 'native-claude-passthrough', delegateScope: false, harness: 'claude-code',
      providerThreadId: 'w4-native-scope-thread',
    }, adminHeaders());
    assert.equal(scopelessReg.status, 200);
  }

  beforeEach(async () => {
    if (w4Server) await lwpCloseServer(w4Server);
    if (w4Stub) await lwpCloseServer(w4Stub);
    if (w4OauthStub) await lwpCloseServer(w4OauthStub);
    await boot();
  });

  after(async () => {
    if (w4Server) await lwpCloseServer(w4Server);
    if (w4Stub) await lwpCloseServer(w4Stub);
    if (w4OauthStub) await lwpCloseServer(w4OauthStub);
    routesMod.setOauthLegacyBaseUrlForTests(null);
    routesMod.resetRoutes();
    workerTokens.resetTokens();
    leadWorkerPicks.setPicks([]);
    leadWorkerPicks.forgetToken(W4_ROUTED_TOKEN);
    leadWorkerPicks.forgetToken(W4_NATIVE_TOKEN);
  });

  it('the VALID routed swap still re-targets to the pick route + model (no reason in a 200)', async () => {
    assert.equal((await pushPicks([w4Pick()])).status, 200);
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(WORKER_MODEL_ALIAS));
    assert.equal(resp.status, 200, resp.text);
    assert.equal(w4Requests.length, 1, 'the pick route upstream was reached exactly once');
    assert.equal(w4Requests[0].url, '/v1/messages');
    assert.equal(JSON.parse(w4Requests[0].bodyText).model, W4_TARGET_MODEL, 'the pick model reached the pick route');
    assert.equal(w4Requests[0].headers['x-api-key'], 'w4-target-key');
    assert.equal(w4OauthRequests.length, 0, 'the lead route was never dialed');
    assert.ok(!resp.text.includes('invalid_model'));
    assert.ok(!resp.text.includes('refusal_reason'));
  });

  it('the VALID native passthrough path still completes (no refusal, no reason)', async () => {
    const resp = await w4Send(`${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, W4_NATIVE_TOKEN, w4Body('claude-sonnet-5-5'));
    assert.equal(resp.status, 200, resp.text);
    assert.equal(w4OauthRequests.length, 1, 'the native route upstream was reached exactly once');
    assert.equal(JSON.parse(w4OauthRequests[0].bodyText).model, 'claude-sonnet-5-5');
    assert.equal(w4Requests.length, 0);
    assert.ok(!resp.text.includes('refusal_reason'));
  });

  it('deployment_revision_mismatch -- a stale pick revision refuses before any dial', async () => {
    assert.equal((await pushPicks([w4Pick({ metadataRevision: W4_STALE_FACTS_REVISION })])).status, 200);
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(WORKER_MODEL_ALIAS));
    assertRefused(resp, 'deployment_revision_mismatch');
  });

  it('target_route_unservable -- the target route cannot serve this face', async () => {
    assert.equal((await pushPicks([w4Pick({ alias: W4_RESP_ALIAS, model: W4_RESP_MODEL,
      metadataRevision: W4_RESP_FACTS_REVISION })])).status, 200);
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(WORKER_MODEL_ALIAS));
    assertRefused(resp, 'target_route_unservable');
  });

  it('target_route_unservable -- a quarantined worker capability refuses (capability half)', async () => {
    assert.equal((await pushPicks([w4Pick({ alias: W4_QUAR_ALIAS, model: W4_QUAR_MODEL,
      metadataRevision: W4_QUAR_FACTS_REVISION })])).status, 200);
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(WORKER_MODEL_ALIAS));
    assertRefused(resp, 'target_route_unservable');
  });

  it('forged_identity_fields -- a body asserting its own route/harness refuses after the tuple passes', async () => {
    assert.equal((await pushPicks([w4Pick()])).status, 200);
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN,
      w4Body(WORKER_MODEL_ALIAS, { harness: 'codex-cli' }));
    assertRefused(resp, 'forged_identity_fields');
  });

  it('primary_binding_mismatch -- a routed lead on the Codex face is not its bound harness', async () => {
    assert.equal((await pushPicks([w4Pick()])).status, 200);
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/responses`, W4_ROUTED_TOKEN, w4Body(WORKER_MODEL_ALIAS));
    assertRefused(resp, 'primary_binding_mismatch');
  });

  it('primary_binding_mismatch -- a non-alias model outside the bound tuple refuses', async () => {
    assert.equal((await pushPicks([w4Pick()])).status, 200);
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(W4_FORGED_MODEL));
    assertRefused(resp, 'primary_binding_mismatch');
  });

  it('native_transport_mismatch -- the native OAuth alias on the Codex face refuses', async () => {
    const resp = await w4Send(`${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/responses`, W4_NATIVE_TOKEN, w4Body('claude-sonnet-5-5'));
    assertRefused(resp, 'native_transport_mismatch');
  });

  it('delegate_scope_missing -- a subagent header never grants delegate scope', async () => {
    const resp = await w4Send(`${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, W4_SCOPELESS_TOKEN,
      w4Body(WORKER_MODEL_ALIAS), { 'x-claude-code-agent-id': 'w4-subagent-1' });
    assertRefused(resp, 'delegate_scope_missing');
  });

  // The eager route facts the leaf is fed (target route, deployment row, capability,
  // selectUpstream) must stay null-safe: an absent route or an absent model on a real route is a
  // 400 refusal, never a 500 from a throw, and never a dial.
  it('an unknown target route or a missing target model refuses as deployment_revision_mismatch', async () => {
    assert.equal((await pushPicks([w4Pick({ alias: 'w4-unknown-route' })])).status, 200);
    assertRefused(
      await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(WORKER_MODEL_ALIAS)),
      'deployment_revision_mismatch',
    );

    // Same lead token, a real target route, a model that route does not deploy.
    assert.equal((await pushPicks([w4Pick({ model: 'w4-absent-model' })])).status, 200);
    assertRefused(
      await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(WORKER_MODEL_ALIAS)),
      'deployment_revision_mismatch',
    );
  });

  it('a secret value in the unvalidated model field refuses as primary_binding_mismatch and never reaches the log', async () => {
    assert.equal((await pushPicks([w4Pick()])).status, 200);
    const refused = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, W4_ROUTED_TOKEN, w4Body(W4_SECRET_SENTINEL));
    assertRefused(refused, 'primary_binding_mismatch');
    // The refusal is logged as an opaque model, so the unvalidated field cannot leak a value.
    const line = refused.lines.find((l) => l.includes('[model-proxy] req'));
    assert.ok(line.includes('model=- '), line);
  });

  it('an unknown token still 401s with no reason field and no dial (auth path unchanged)', async () => {
    const resp = await w4Send(`${W4_LEAD_ALIAS}/v1/messages`, 'ctml_' + '9'.repeat(32), w4Body(WORKER_MODEL_ALIAS));
    assert.equal(resp.status, 401, resp.text);
    const body = JSON.parse(resp.text);
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'authentication_error');
    assert.ok(!('reason' in body.error), 'the pre-auth 401 envelope is unchanged');
    assert.equal(w4Requests.length, 0);
    assert.equal(w4OauthRequests.length, 0);
  });
});

// ── pure-leaf contracts (no server): the extracted ordered predicate list ──
describe('validateLeadWorkerTarget unit contracts (pure leaf)', () => {
  const lead = (overrides = {}) => ({ ctmSessionId: W4_ROUTED_SESSION_ID, aliases: [W4_LEAD_ALIAS],
    bindings: [{ alias: W4_LEAD_ALIAS, wireModelId: W4_LEAD_MODEL, harness: 'claude-code',
      metadataRevision: W4_FACTS_REVISION }],
    processGeneration: W4_ROUTED_GENERATION, purpose: 'routed-primary', delegateScope: true,
    harness: 'claude-code', ...overrides });
  const swap = (overrides = {}) => ({ swapped: true, alias: W4_TARGET_ALIAS, model: W4_TARGET_MODEL,
    source: 'pick', harness: 'claude-code', processGeneration: W4_ROUTED_GENERATION,
    metadataRevision: W4_TARGET_FACTS_REVISION, revision: 1, ...overrides });
  const input = (overrides = {}) => ({ leadBinding: lead(), requestHarness: 'claude-code',
    originalAlias: W4_LEAD_ALIAS, workerSwap: swap(), targetDeployment: { factsRevision: W4_TARGET_FACTS_REVISION },
    capabilityInvalid: false, upstreamAvailable: { mode: 'passthrough', api: 'anthropic-messages' },
    forgedIdentity: false, nativeAlias: routesMod.ANTHROPIC_OAUTH_ALIAS, ...overrides });

  it('the fully authorized tuple is ok:true and the leaf is pure (same input, same answer)', () => {
    const arg = input();
    assert.deepEqual(validateLeadWorkerTarget(arg), { ok: true });
    const snapshot = JSON.stringify(arg);
    assert.deepEqual(validateLeadWorkerTarget(arg), { ok: true });
    assert.equal(JSON.stringify(arg), snapshot, 'the leaf never mutates its input');
  });

  it('predicates the transport cannot reach are still refused, and never throw', () => {
    // No argument object at all.
    assert.deepEqual(validateLeadWorkerTarget(), { ok: false, reason: 'delegate_scope_missing' });
    // A missing bindings array must refuse, not throw (routed purpose).
    assert.deepEqual(validateLeadWorkerTarget(input({ leadBinding: lead({ bindings: undefined }) })),
      { ok: false, reason: 'primary_binding_mismatch' });
    // An unknown/unsupported purpose with no bindings array must refuse, not throw.
    assert.deepEqual(validateLeadWorkerTarget(input({ leadBinding: lead({ purpose: 'not-a-purpose', bindings: undefined }) })),
      { ok: false, reason: 'unsupported_token_purpose' });
    assert.deepEqual(validateLeadWorkerTarget(input({ leadBinding: lead({ purpose: undefined }) })),
      { ok: false, reason: 'unsupported_token_purpose' });
    // Target harness and process generation (both already fenced earlier by the pick table).
    assert.deepEqual(validateLeadWorkerTarget(input({ workerSwap: swap({ harness: 'codex-cli' }) })),
      { ok: false, reason: 'harness_mismatch' });
    assert.deepEqual(validateLeadWorkerTarget(input({ workerSwap: swap({ processGeneration: W4_ROUTED_GENERATION + 1 }) })),
      { ok: false, reason: 'owner_generation_mismatch' });
    assert.deepEqual(validateLeadWorkerTarget(input({ workerSwap: undefined })),
      { ok: false, reason: 'harness_mismatch' });
  });

  it('native and servability branches keep their exact predicates', () => {
    assert.deepEqual(validateLeadWorkerTarget(input({ leadBinding: lead({ purpose: 'native-claude-passthrough', bindings: [] }) })),
      { ok: false, reason: 'native_transport_mismatch' });
    assert.deepEqual(validateLeadWorkerTarget(input({
      leadBinding: lead({ purpose: 'native-claude-passthrough', bindings: [] }),
      originalAlias: routesMod.ANTHROPIC_OAUTH_ALIAS,
    })), { ok: true });
    // Native purpose with the right alias but the wrong face harness.
    assert.deepEqual(validateLeadWorkerTarget(input({
      leadBinding: lead({ purpose: 'native-claude-passthrough', bindings: [] }),
      originalAlias: routesMod.ANTHROPIC_OAUTH_ALIAS, requestHarness: 'codex-cli',
    })), { ok: false, reason: 'native_transport_mismatch' });
    // Routed purpose needs an EXACT alias+harness binding.
    assert.deepEqual(validateLeadWorkerTarget(input({ originalAlias: 'w4-other-lead' })),
      { ok: false, reason: 'primary_binding_mismatch' });
    assert.deepEqual(validateLeadWorkerTarget(input({ requestHarness: 'codex-cli' })),
      { ok: false, reason: 'primary_binding_mismatch' });
    assert.deepEqual(validateLeadWorkerTarget(input({ targetDeployment: null })),
      { ok: false, reason: 'deployment_revision_mismatch' });
    assert.deepEqual(validateLeadWorkerTarget(input({ workerSwap: swap({ metadataRevision: W4_STALE_FACTS_REVISION }) })),
      { ok: false, reason: 'deployment_revision_mismatch' });
    assert.deepEqual(validateLeadWorkerTarget(input({ capabilityInvalid: true })), { ok: false, reason: 'target_route_unservable' });
    assert.deepEqual(validateLeadWorkerTarget(input({ upstreamAvailable: null })), { ok: false, reason: 'target_route_unservable' });
    assert.deepEqual(validateLeadWorkerTarget(input({ forgedIdentity: true })), { ok: false, reason: 'forged_identity_fields' });
  });

  it('the FIRST failing predicate in the documented order wins', () => {
    // scope beats primary transport, harness, servability and forgery
    assert.deepEqual(validateLeadWorkerTarget(input({ leadBinding: lead({ delegateScope: false, purpose: 'nope', bindings: undefined }),
      workerSwap: swap({ harness: 'codex-cli' }), capabilityInvalid: true, forgedIdentity: true })),
      { ok: false, reason: 'delegate_scope_missing' });
    // primary transport beats harness, generation and forgery
    assert.deepEqual(validateLeadWorkerTarget(input({ originalAlias: 'w4-other-lead',
      workerSwap: swap({ harness: 'codex-cli' }), forgedIdentity: true, targetDeployment: null })),
      { ok: false, reason: 'primary_binding_mismatch' });
    // harness beats generation, revision, servability and forgery
    assert.deepEqual(validateLeadWorkerTarget(input({ workerSwap: swap({ harness: 'codex-cli', processGeneration: 99 }),
      targetDeployment: null, capabilityInvalid: true, forgedIdentity: true })),
      { ok: false, reason: 'harness_mismatch' });
    // generation beats revision, servability and forgery
    assert.deepEqual(validateLeadWorkerTarget(input({ workerSwap: swap({ processGeneration: 99 }),
      targetDeployment: null, capabilityInvalid: true, forgedIdentity: true })),
      { ok: false, reason: 'owner_generation_mismatch' });
    // revision beats servability and forgery
    assert.deepEqual(validateLeadWorkerTarget(input({ targetDeployment: null, capabilityInvalid: true, forgedIdentity: true })),
      { ok: false, reason: 'deployment_revision_mismatch' });
    // servability beats forgery
    assert.deepEqual(validateLeadWorkerTarget(input({ upstreamAvailable: null, forgedIdentity: true })),
      { ok: false, reason: 'target_route_unservable' });
  });

  it('safeRefusalReason bounds the vocabulary: known codes pass, anything else is replaced', () => {
    for (const reason of SAFE_LEAD_REFUSAL_REASONS) assert.equal(safeRefusalReason(reason), reason);
    assert.equal(SAFE_LEAD_REFUSAL_REASONS.length, 10);
    assert.ok(Object.isFrozen(SAFE_LEAD_REFUSAL_REASONS));
    assert.equal(safeRefusalReason('an arbitrary string'), 'lead_request_refused');
    assert.equal(safeRefusalReason(undefined), 'lead_request_refused');
    assert.equal(safeRefusalReason(W4_TASK_SENTINEL), 'lead_request_refused');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The certificate-bound native ingress end to end — a REAL
// strict-HTTPS listener on a brokered ADJACENT port pair, a REAL signed local authority, REAL admin
// registrations and REAL upstream stubs... live here.
// Discipline this block obeys:
// * ports come from ONE brokered adjacent pair (pickAdjacentPorts) — no random port, no
// probe-and-close, no "+1" outside the block this file was leased;
// * the authority and every client leaf are generated into an mkdtemp'd 0700 directory under
// os.tmpdir() and removed in `after`; no real settings file, keychain entry or credential is read;
// * the native OAuth resolver is a counting function that THROWS, so any lane that reaches for a
// shared credential fails loudly instead of silently substituting one;
// * the only transport redirection is the injected `nativeUpstreamRequest` fixture, which asserts the
// input URL is the literal Anthropic origin before dialing the local stub. No production route, env
// var or header can move that origin.
// ─────────────────────────────────────────────────────────────────────────

const NATIVE_LEAD_PATH = '/native-lead/v1';
const NATIVE_SETTINGS_REF = '4f'.repeat(16);
const NATIVE_THREAD_ID = 'native-mtls-thread-1';
const NATIVE_CALLER_OAUTH = 'sk-ant-' + 'oat-caller-native';

// A private (0700) throwaway directory for one generated authority.
function nativePrivateDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

// Publish the authority at dataDir/native-lead-tls/authority.json through the library's own
// parent-reserved-candidate contract (never a hand-written PEM, never a trust override).
async function publishAuthority(dataDir) {
  const tlsDir = path.join(dataDir, 'native-lead-tls');
  fs.mkdirSync(tlsDir, { mode: 0o700 });
  const candidate = path.join(tlsDir, 'ab'.repeat(16));
  fs.mkdirSync(candidate, { mode: 0o700 });
  return nativeTls.ensureNativeLeadAuthority({ dataDir, candidate });
}

// A recording HTTP stub standing in for the fixed Anthropic origin. Its responder is swappable per test
// so one server covers the plain, compressed and error responses.
function makeRecordingStub() {
  const requests = [];
  let responder = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', id: 'msg_native_stub', role: 'assistant', content: [{ type: 'text', text: 'native-ok' }] }));
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    // The entry is recorded BEFORE the body finishes so a cancellation is observable: `aborted` marks a
    // request the proxy destroyed, `responseClosed` a response the proxy abandoned mid-stream.
    const entry = { method: req.method, url: req.url, headers: req.headers, buffer: Buffer.alloc(0), aborted: false, responseClosed: false };
    requests.push(entry);
    req.on('aborted', () => { entry.aborted = true; });
    res.on('close', () => { if (!res.writableEnded) entry.responseClosed = true; });
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      entry.buffer = Buffer.concat(chunks);
      responder(req, res, entry.buffer);
    });
  });
  return { server, requests, setResponder: (fn) => { responder = fn; } };
}

// Fire a request, wait for the first response byte, then DESTROY the client socket mid-stream. The
// upstream cancellation this is meant to prove is observed on the STUB, never inferred from a local flag.
function abandonMidStream({ port, caPem, certPem, keyPem, requestPath, headers, body }) {
  return new Promise((resolve) => {
    const request = https.request({ host: '127.0.0.1', port, path: requestPath, method: 'POST', ca: caPem, cert: certPem, key: keyPem, headers }, (res) => {
      res.once('data', () => { request.destroy(); resolve(); });
      res.on('error', () => resolve());
    });
    request.on('error', () => resolve());
    request.end(body);
  });
}

function abandonPlainMidStream({ port, requestPath, headers, body }) {
  return new Promise((resolve) => {
    const request = http.request({ host: '127.0.0.1', port, path: requestPath, method: 'POST', headers }, (res) => {
      res.once('data', () => { request.destroy(); resolve(); });
      res.on('error', () => resolve());
    });
    request.on('error', () => resolve());
    request.end(body);
  });
}

// Send the headers IMMEDIATELY (`flushHeaders`) and then deliberately never write the declared body.
// This is how "the refusal arrived before the body was read" is proven: the server has a complete request
// head to act on and a body that will never arrive, so a handler that awaited the body could not answer.
// Flushing is the whole point — WITHOUT it nothing reaches the server, the response never comes, and the
// test file hangs forever (that is exactly the EXIT-HANG this fixture caused). The caller
// owns teardown through `onRequest` and must register it BEFORE awaiting, so a failure cannot leak the
// socket.
function withheldBodyRequest({ port, requestPath, headers, tls = null, onRequest }) {
  const transport = tls ? https : http;
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: requestPath, method: 'POST', headers: { ...headers, 'content-length': '64' } };
    if (tls) {
      options.ca = tls.caPem;
      options.cert = tls.certPem;
      options.key = tls.keyPem;
    }
    // The handle is published IMMEDIATELY — before `flushHeaders` and long before any
    // response — so the caller's teardown can reach the request even if the auth-before-body contract
    // regresses and no response ever arrives. Publishing it from the response callback made the teardown
    // unreachable in exactly the failure this test exists to catch.
    const request = transport.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), request }));
    });
    if (typeof onRequest === 'function') onRequest(request);
    request.on('error', reject);
    request.flushHeaders();
  });
}

// A Node-HTTP "fetch" returning a real `Response`. Used where a fetch MOCK has to reach a recording stub:
// dialing through `globalThis.fetch` from inside the mock that replaced it is the recursion this avoids.
function nodeHttpFetch({ port, requestPath, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = chunks.length ? Buffer.concat(chunks) : null;
        resolve(new Response(buffer, {
          status: res.statusCode,
          headers: { 'content-type': String(res.headers['content-type'] || 'application/json') },
        }));
      });
    });
    request.on('error', reject);
    if (body !== undefined && body !== null) request.end(body);
    else request.end();
  });
}

// An EXPIRED client leaf under the CURRENT (valid) authority, minted in-test with the pinned X.509 library
// and the authority's own CA key. The negative control must be an expired CLIENT under the
// live authority — not an expired server or CA — and it must be real enough that Node's own X509 verifies
// the issuer signature and reports the (past) validity window before it is ever presented.
// A real expired CLIENT leaf under the CURRENT authority, minted in-test. `now` is the ONE captured
// reference for this fixture: the leaf's window is BUILT from it and the window contract is ASSERTED
// against it, so the test never reads a second wall clock (this is a
// certificate-semantics check, not a performance threshold).
async function issueExpiredClientLeaf(authority, { serialNumber = '01', now = Date.now() } = {}) {
  const x509 = require('@peculiar/x509');
  const provider = crypto.webcrypto;
  const caCertificate = new x509.X509Certificate(authority.caPem);
  const keys = await provider.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const signingKey = await provider.subtle.importKey(
    'pkcs8', nativeTls.pemDecodeBody(authority.caKeyPem), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
  );
  const certificate = await x509.X509CertificateGenerator.create({
    serialNumber,
    subject: 'CN=CTM Native Lead Expired Test Client',
    issuer: caCertificate.subjectName,
    notBefore: new Date(now - 48 * 60 * 60 * 1000),
    // Ended yesterday: a genuinely expired client, under a genuinely current authority.
    notAfter: new Date(now - 24 * 60 * 60 * 1000),
    publicKey: keys.publicKey,
    signingKey,
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    extensions: [
      // The same leaf profile the production issuer uses: pathLength OMITTED, digitalSignature,
      // clientAuth and no serverAuth.
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.clientAuth], false),
    ],
  }, provider);
  const certPem = certificate.toString('pem');
  const keyPem = await (async () => {
    const pkcs8 = await provider.subtle.exportKey('pkcs8', keys.privateKey);
    return nativeTls.pemEncode('PRIVATE KEY', Buffer.from(pkcs8));
  })();
  // Verify the SYNTHETIC fixture with Node's own X509 before it is used: issuer signature under the current
  // CA key, a validity window that had already closed at `now`, and an authority that is still current at
  // that SAME reference. A test that presented an unverifiable cert, or that judged expiry against a
  // different clock than the one it issued against, would prove nothing about the production expiry check.
  const parsed = new crypto.X509Certificate(certPem);
  const caParsed = new crypto.X509Certificate(authority.caPem);
  assert.equal(parsed.verify(caParsed.publicKey), true, 'the synthetic expired leaf is really signed by the current CA');
  assert.equal(Date.parse(parsed.validTo) < now, true, 'the synthetic client leaf really is expired at the captured reference');
  assert.equal(Date.parse(parsed.validFrom) <= now, true, 'its window had already opened at that same reference');
  assert.equal(Date.parse(caParsed.validFrom) <= now && now <= Date.parse(caParsed.validTo), true,
    'the authority it chains to is current at that same reference');
  return { certPem, keyPem, notAfter: parsed.validTo, reference: now };
}

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

// The injected dialer. It PROVES the fixed origin and only then redirects the transport, so a change to
// the native origin fails the recording assertion instead of quietly reaching the stub.
function makeOriginAssertingDialer(stubPort, seen) {
  return ({ url, rawPath, method, headers, body, signal }) => {
    seen.push({ url, rawPath, method, headers, body: body ? Buffer.from(body) : Buffer.alloc(0) });
    if (url !== nativeForwarder.NATIVE_UPSTREAM_ORIGIN) {
      return Promise.reject(new Error(`native forwarder dialed ${url}, not the fixed Anthropic origin`));
    }
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: stubPort, method, path: rawPath, headers }, (res) => {
        resolve({ status: res.statusCode, headers: res.headers, body: res });
      });
      const onAbort = () => request.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        request.once('close', () => signal.removeEventListener('abort', onAbort));
      }
      request.on('error', reject);
      if (body && body.length) request.end(body);
      else request.end();
    });
  };
}

// One request against the native listener with a real client leaf. `sessionReused` records what the
// runtime actually negotiated, so the resumption test can speak about reality instead of assuming it.
// `headers` MUST reach `https.request` (a fixture that silently dropped
// them would make every OAuth/beta/session/forged-header case vacuous), and the connection facts are
// captured WHILE THE SOCKET IS ALIVE, in the response callback, as PRIMITIVES (`localPort`, the session
// bytes, `reusedSocket`) plus the socket object for identity comparison. A TLS socket is unusable once the
// response has ended — reading `getSession()`/`isSessionReused()` afterwards is how `first.socket` silently
// became `undefined` and the reuse proof became an assertion about nothing.
// No `secureConnect` listener is attached: with a keep-alive agent every request in the file would add one
// to the SAME pooled TLSSocket, which is exactly the
// `MaxListenersExceededWarning: 11 secureConnect listeners added to [TLSSocket]` the run logged. The
// response callback runs after the handshake either way, so nothing is lost by not listening for it.
function nativeRequest({
  nativePort: port, caPem, certPem, keyPem, requestPath, method = 'POST', headers = {}, body, agent, session, extraTls = {}, onRequest,
}) {
  return new Promise((resolve, reject) => {
    let liveSocket = null;
    let sessionReused = null;
    let capturedSession = null;
    let localPort = null;
    let remotePort = null;
    const captureSocketFacts = (socket) => {
      if (!socket || liveSocket) return;
      liveSocket = socket;
      sessionReused = typeof socket.isSessionReused === 'function' ? socket.isSessionReused() : null;
      localPort = Number.isSafeInteger(socket.localPort) ? socket.localPort : null;
      remotePort = Number.isSafeInteger(socket.remotePort) ? socket.remotePort : null;
      try {
        capturedSession = typeof socket.getSession === 'function' ? socket.getSession() : null;
      } catch {
        capturedSession = null; // expected: a socket that never finished a handshake has no session
      }
    };
    const request = https.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers,
      ca: caPem,
      cert: certPem,
      key: keyPem,
      session,
      agent,
      ...extraTls,
    }, (res) => {
      captureSocketFacts(res.socket);
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer,
          text: buffer.toString('utf8'),
          // `reusedSocket` is the client's own account of whether the pooled connection was reused; the
          // live locals carry the socket identity and the negotiated session facts.
          reusedSocket: request.reusedSocket === true,
          socket: liveSocket,
          sessionReused,
          session: capturedSession,
          localPort,
          remotePort,
        });
      });
    });
    if (typeof onRequest === 'function') onRequest(request);
    request.on('error', reject);
    if (body !== undefined) request.end(body);
    else request.end();
  });
}

describe('native mTLS ingress and fixed-origin forwarding (real listener, real authority)', () => {
  const adminSecret = 'native-lead-admin-secret';
  const adminHeaders = { 'x-ctm-proxy-admin': adminSecret };
  let dataDirA; let dataDirB;
  let authorityA; let authorityB;
  let clientA; let clientA2; let clientA3; let clientA4; let clientA5; let clientB;
  // Dedicated leaves for the gated-readiness cases: those deliberately drive registrations to every possible
  // outcome (committed, fenced, torn down), so they must never share a certificate with a case that
  // depends on "still unregistered".
  let clientG1; let clientG2; let clientG3; let clientG4;
  let originStub; let originRequests; let originFixture; let originPort;
  let dialed; let keychainCalls;
  let proxyServer; let proxyPort; let nativePort;
  let token;

  const adminPost = (adminPath, body) => testFetch(`http://127.0.0.1:${proxyPort}${adminPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...adminHeaders },
    body: JSON.stringify(body),
  });

  const mtlsOwner = (overrides = {}) => ({
    kind: 'lead',
    token,
    ctmSessionId: 'native-mtls-session',
    aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS],
    bindings: [],
    processGeneration: 1,
    purpose: 'native-claude-passthrough',
    delegateScope: true,
    harness: 'claude-code',
    providerThreadId: NATIVE_THREAD_ID,
    nativeTransport: 'mtls-v1',
    nativeCertFingerprint: clientA.fingerprint,
    nativeSettingsRef: NATIVE_SETTINGS_REF,
    ...overrides,
  });

  const send = ({
    requestPath = `${NATIVE_LEAD_PATH}/v1/messages`, method = 'POST', headers = {}, body,
    agent, session, client = clientA, ca = authorityA.caPem, extraTls,
  } = {}) => nativeRequest({
    nativePort, caPem: ca, certPem: client.certPem, keyPem: client.keyPem,
    requestPath, method, headers, body, agent, session, extraTls,
  });

  const callerHeaders = (overrides = {}) => ({
    'content-type': 'application/json',
    authorization: `Bearer ${NATIVE_CALLER_OAUTH}`,
    'anthropic-beta': 'oauth-2025-04-20',
    'x-claude-code-session-id': NATIVE_THREAD_ID,
    ...overrides,
  });

  const messagesBody = (overrides = {}) => JSON.stringify({
    model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], ...overrides,
  });

  // The file's SHARED native owner, registered once in `before`. A case that legitimately drops the whole
  // registry (a `resetTokens` control) must put it back, so no later case depends on suite order.
  async function reestablishSharedOwner() {
    if (workerTokens.leadTokenForNativeCertificate(clientA.fingerprint) === token) return;
    const response = await adminPost('/_admin/tokens', mtlsOwner());
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.equal(workerTokens.leadTokenForNativeCertificate(clientA.fingerprint), token);
  }

  before(async () => {
    dataDirA = nativePrivateDir('ctm-native-lead-a-');
    dataDirB = nativePrivateDir('ctm-native-lead-b-');
    authorityA = await publishAuthority(dataDirA);
    authorityB = await publishAuthority(dataDirB);
    clientA = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientA2 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientA3 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientA4 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientA5 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientG1 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientG2 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientG3 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientG4 = await nativeTls.issueNativeLeadClient({ authority: authorityA });
    clientB = await nativeTls.issueNativeLeadClient({ authority: authorityB });
    // Sanity: three independent certificates, and the two servers really are different authorities.
    assert.notEqual(clientA.fingerprint, clientA2.fingerprint);
    assert.notEqual(clientA.fingerprint, clientA3.fingerprint);
    assert.notEqual(clientA.fingerprint, clientA4.fingerprint);
    assert.notEqual(clientA.fingerprint, clientA5.fingerprint);
    for (const extra of [clientG1, clientG2, clientG3, clientG4]) {
      assert.notEqual(clientA.fingerprint, extra.fingerprint);
    }
    assert.notEqual(clientA.fingerprint, clientB.fingerprint);
    assert.notEqual(authorityA.authorityFingerprint, authorityB.authorityFingerprint);

    originFixture = makeRecordingStub();
    originStub = originFixture.server;
    originRequests = originFixture.requests;
    originPort = await listenEphemeral(originStub);
    dialed = [];
    keychainCalls = 0;
    ({ port: proxyPort, nativePort } = pickAdjacentPorts());
    token = 'ctml_' + '5a'.repeat(16);
    proxyServer = await proxy.start({
      port: proxyPort,
      adminSecret, clientSecret: 'caller-api-key', // the legacy lane's per-spawn caller secret (sent with each request)
      dataDir: dataDirA,
      nativeUpstreamRequest: makeOriginAssertingDialer(originPort, dialed),
      // if any native lane reaches the shared credential resolver, this throws and the request
      // fails loudly. ZERO calls is the assertion.
      resolveOauthToken: () => {
        keychainCalls += 1;
        throw new Error('the native lane must never resolve a shared OAuth credential');
      },
    });
  });

  after(async () => {
    if (proxyServer) await new Promise((resolve) => proxyServer.close(() => resolve()));
    if (originStub) await new Promise((resolve) => originStub.close(() => resolve()));
    routesMod.resetRoutes();
    workerTokens.resetTokens();
    leadWorkerPicks.setPicks([]);
    fs.rmSync(dataDirA, { recursive: true, force: true });
    fs.rmSync(dataDirB, { recursive: true, force: true });
  });

  it('legacy traffic never starts the transport — nothing listens on the native port before the first mtls-v1 registration', async () => {
    const refused = await new Promise((resolve) => {
      const probe = net.connect({ host: '127.0.0.1', port: nativePort }, () => { probe.destroy(); resolve(null); });
      probe.on('error', (err) => resolve(err));
    });
    assert.ok(refused, 'the native listener must not exist until an mtls-v1 owner registers');
    assert.equal(refused.code, 'ECONNREFUSED');
  });

  it('the first mtls-v1 registration binds the strict listener and is acknowledged only once it is ready', async () => {
    const response = await adminPost('/_admin/tokens', mtlsOwner());
    // The body is read ONCE. `assert.equal(..., await response.text())` followed by
    // `response.json()` consumed the same stream twice, which fails (or hangs) on the second read.
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.deepEqual(JSON.parse(text), { token });
    assert.equal(workerTokens.leadTokenForNativeCertificate(clientA.fingerprint), token);
    assert.equal(workerTokens.leadTokenNativeTransport(token), 'mtls-v1');
    // The acknowledgment is only meaningful if the transport it names really answers: a real handshake
    // with the registered leaf succeeds on the very next tick, with no polling.
    const authorized = await send({ headers: callerHeaders(), body: messagesBody() });
    assert.equal(authorized.status, 200, authorized.text);
  });

  it('a missing certificate and a foreign-CA certificate are refused by the handshake, with zero upstream calls', async () => {
    dialed.length = 0;
    originRequests.length = 0;
    await assert.rejects(
      send({ client: { certPem: undefined, keyPem: undefined }, headers: callerHeaders(), body: messagesBody() }),
      (err) => err instanceof Error,
    );
    // A certificate the listener's CA never signed. The client still trusts the SERVER (ca = A), so the
    // refusal is unambiguously the server refusing THIS peer.
    await assert.rejects(
      send({ client: clientB, headers: callerHeaders(), body: messagesBody() }),
      (err) => err instanceof Error,
    );
    assert.equal(dialed.length, 0, 'an unauthenticated peer never reaches the upstream');
    assert.equal(originRequests.length, 0);
  });

  it('a trusted-but-unregistered certificate is a bounded 401 that arrives BEFORE the body, and forged headers choose no owner', async (t) => {
    dialed.length = 0;
    // Teardown is registered BEFORE the await, so a failed assertion cannot leak the half-sent request.
    const inFlight = [];
    t.after(() => {
      for (const request of inFlight) {
        try { request.destroy(); } catch { /* expected: already torn down */ }
      }
    });
    const withheld = await withheldBodyRequest({
      port: nativePort,
      requestPath: `${NATIVE_LEAD_PATH}/v1/messages`,
      tls: { caPem: authorityA.caPem, certPem: clientA2.certPem, keyPem: clientA2.keyPem },
      headers: {
        'content-type': 'application/json',
        // A forged fingerprint, the real token and a valid thread header: none of them chooses an owner.
        'x-ctm-native-cert-fingerprint': clientA.fingerprint,
        authorization: `Bearer ${token}`,
        'x-claude-code-session-id': NATIVE_THREAD_ID,
      },
      onRequest: (request) => inFlight.push(request),
    });
    assert.equal(withheld.status, 401, withheld.text);
    assert.match(withheld.text, /native_owner_unknown/);
    assert.equal(dialed.length, 0);
    assert.equal(originRequests.length, 0);
  });

  it('a claim on /native-lead/... over PLAIN HTTP is refused before legacy dispatch, whatever the spelling', async (t) => {
    dialed.length = 0;
    for (const claimed of ['/native-lead/v1/v1/messages', '/native-lead/v1/_health', '/native-lead/',
      '/native-lead/v2/v1/messages', '/%6eative-lead/v1/v1/messages']) {
      const response = await testFetch(`http://127.0.0.1:${proxyPort}${claimed}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      const body = await response.json();
      assert.equal(response.status, 404, `${claimed} -> ${response.status} ${JSON.stringify(body)}`);
      assert.equal(body.error.code, 'native_endpoint_invalid', JSON.stringify(body));
    }
    assert.equal(dialed.length, 0, 'the plaintext lane never dials the native origin');

    // The same claim with the BODY still in flight: the refusal is decided from the request line, so it
    // does not wait for a payload the caller deliberately never finishes sending.
    const inFlight = [];
    t.after(() => {
      for (const request of inFlight) {
        try { request.destroy(); } catch { /* expected: already torn down */ }
      }
    });
    const withheld = await withheldBodyRequest({
      port: proxyPort,
      requestPath: `${NATIVE_LEAD_PATH}/v1/messages`,
      headers: { 'content-type': 'application/json' },
      onRequest: (request) => inFlight.push(request),
    });
    assert.equal(withheld.status, 404, withheld.text);
    assert.match(withheld.text, /native_endpoint_invalid/);
  });

  it('an mtls-v1 owner is refused on the /r/ Bearer lane, and the refusal arrives before its body is read', async (t) => {
    const plaintextToken = 'ctml_' + '3c'.repeat(16);
    const registered = await adminPost('/_admin/tokens', mtlsOwner({
      token: plaintextToken, ctmSessionId: 'plaintext-mtls-session', nativeSettingsRef: 'cf'.repeat(16),
      nativeCertFingerprint: clientA5.fingerprint,
    }));
    const registeredText = await registered.text();
    assert.equal(registered.status, 200, registeredText);
    try {
      assert.equal(workerTokens.leadTokenNativeTransport(plaintextToken), 'mtls-v1');
      const inFlight = [];
      t.after(() => {
        for (const request of inFlight) {
          try { request.destroy(); } catch { /* expected: already torn down */ }
        }
      });
      const withheld = await withheldBodyRequest({
        port: proxyPort,
        requestPath: `/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${plaintextToken}` },
        onRequest: (request) => inFlight.push(request),
      });
      assert.equal(withheld.status, 401, withheld.text);
      assert.match(withheld.text, /native_transport_mismatch/);

      // The same token is equally unusable with a complete request, so the refusal is not an artefact of
      // the withheld body.
      const complete = await testFetch(`http://127.0.0.1:${proxyPort}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${plaintextToken}` },
        body: messagesBody(),
      });
      const completeText = await complete.text();
      assert.equal(complete.status, 401, completeText);
      assert.match(completeText, /native_transport_mismatch/);
    } finally {
      // Only THIS test's own owner is retired; the file's shared native owner stays live.
      const revoked = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/tokens`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ token: plaintextToken }),
      });
      assert.equal(revoked.status, 204);
    }
  });

  it('a legacy-bearer native owner keeps its exact existing /r/ lane (no carrier regression)', async () => {
    const legacyToken = 'ctml_' + '4d'.repeat(16);
    const registered = await adminPost('/_admin/tokens', {
      kind: 'lead', token: legacyToken, ctmSessionId: 'legacy-lane-session',
      aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS], bindings: [], processGeneration: 1,
      purpose: 'native-claude-passthrough', delegateScope: false, harness: 'claude-code',
      providerThreadId: 'legacy-lane-thread',
    });
    const registeredText = await registered.text();
    assert.equal(registered.status, 200, registeredText);
    try {
      assert.equal(workerTokens.leadTokenNativeTransport(legacyToken), 'legacy-bearer');
      // No pick, no last-lead-model, `delegateScope: false`: the request passes the carrier check and the
      // native purpose authorization, then refuses on the alias model with the pre-existing bounded code.
      const response = await testFetch(`http://127.0.0.1:${proxyPort}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${legacyToken}` },
        body: messagesBody({ model: leadWorkerPicks.WORKER_MODEL_ALIAS }),
      });
      const text = await response.text();
      assert.equal(response.status, 400, text);
      const body = JSON.parse(text);
      assert.equal(body.error.code, 'invalid_model');
      assert.equal(body.error.reason, 'delegate_scope_missing');
    } finally {
      const revoked = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/tokens`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ token: legacyToken }),
      });
      assert.equal(revoked.status, 204);
    }
  });

  it('revocation bites on the very next request of an already-open keep-alive connection', async () => {
    // A fresh owner for this test so the shared registration above is untouched.
    const raceToken = 'ctml_' + '6b'.repeat(16);
    const registered = await adminPost('/_admin/tokens', mtlsOwner({
      token: raceToken, ctmSessionId: 'keepalive-session', nativeSettingsRef: '5f'.repeat(16),
      nativeCertFingerprint: clientA3.fingerprint,
    }));
    const registeredText = await registered.text();
    assert.equal(registered.status, 200, registeredText);
    assert.equal(workerTokens.leadTokenForNativeCertificate(clientA3.fingerprint), raceToken);
    // ONE agent, `maxSockets: 1`, keep-alive: the second request must travel on the SAME TLS connection
    // the first one used — asserted from the client's own view (`reusedSocket`) and from
    // the actual socket identity, not from "the request succeeded".
    const agent = new https.Agent({ keepAlive: true, maxSockets: 1, ca: authorityA.caPem, cert: clientA3.certPem, key: clientA3.keyPem });
    try {
      const first = await send({ agent, client: clientA3, headers: callerHeaders(), body: messagesBody() });
      assert.equal(first.status, 200, first.text);
      assert.ok(first.socket, 'the first response carried a live TLS socket');
      const removed = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/tokens`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ token: raceToken }),
      });
      assert.equal(removed.status, 204);
      const second = await send({ agent, client: clientA3, headers: callerHeaders(), body: messagesBody() });
      assert.ok(second.socket, 'the second response carried a live TLS socket');
      // Identity is asserted from PRIMITIVES captured while the socket was alive (the client's
      // own ephemeral port) plus the client's own `reusedSocket` account — never from a property read off a
      // socket that has already closed.
      assert.ok(Number.isSafeInteger(first.localPort) && Number.isSafeInteger(second.localPort),
        'both requests reported a live local port');
      assert.ok(second.reusedSocket === true || second.localPort === first.localPort || second.socket === first.socket,
        'the second request must reuse the pooled connection, not open a fresh one');
      assert.equal(second.status, 401, second.text);
      assert.match(second.text, /native_owner_unknown/);
    } finally {
      agent.destroy();
    }
  });

  it('a TLS session-resumed connection keeps the peer identity available, and revocation still rejects it', async () => {
    const resumedToken = 'ctml_' + '7c'.repeat(16);
    const registered = await adminPost('/_admin/tokens', mtlsOwner({
      token: resumedToken, ctmSessionId: 'resumption-session', nativeSettingsRef: '6f'.repeat(16),
      nativeCertFingerprint: clientA4.fingerprint,
    }));
    const registeredText = await registered.text();
    assert.equal(registered.status, 200, registeredText);

    // The resumption proof must be DECISIVE, so the client explicitly negotiates TLS 1.2 —
    // the version whose session tickets this runtime resumes without any listener-side setting.
    // `agent: false` guarantees a NEW TCP connection per request, and the local port check
    // below proves it. Production listener options are untouched, and trust is never disabled.
    const tls12 = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };
    const first = await send({ agent: false, client: clientA4, headers: callerHeaders(), body: messagesBody(), extraTls: tls12 });
    assert.equal(first.status, 200, first.text);
    // The session bytes are the ones captured in the response callback, while the socket was
    // alive — not a `getSession()` call on a socket whose response has already ended.
    const session = first.session;
    assert.ok(session && session.length > 0, 'the runtime issued a non-empty resumable TLS session');

    // Second, separate TCP connection, presenting the session. The peer certificate is NOT re-sent, so the
    // listener has to reach the cached identity: this is the path that must not silently degrade into "a
    // fresh handshake that happens to work".
    const resumed = await send({
      agent: false, client: clientA4, headers: callerHeaders(), body: messagesBody(), session, extraTls: tls12,
    });
    assert.ok(resumed.socket, 'the resumed response carried a live TLS socket');
    assert.ok(Number.isSafeInteger(resumed.localPort) && Number.isSafeInteger(first.localPort),
      'both connections reported a live local port');
    assert.notEqual(resumed.localPort, first.localPort, 'the resumed request used a NEW TCP connection');
    assert.notEqual(resumed.socket, first.socket, 'the two connections are distinct socket objects');
    assert.equal(resumed.sessionReused, true, 'the second connection ACTUALLY resumed the TLS session');
    assert.equal(resumed.status, 200, `a resumed connection with a live owner authorizes: ${resumed.text}`);

    const removed = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/tokens`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ token: resumedToken }),
    });
    assert.equal(removed.status, 204);
    assert.equal(workerTokens.leadTokenForNativeCertificate(clientA4.fingerprint), null, 'the certificate has no live owner left');
    // The identity the listener used is gone, so even another ACTUALLY RESUMED connection can no longer
    // authorize, and it reaches no upstream: the registry, not the handshake, is the authority.
    dialed.length = 0;
    const afterRevoke = await send({
      agent: false, session, client: clientA4, headers: callerHeaders(), body: messagesBody(), extraTls: tls12,
    });
    assert.equal(afterRevoke.sessionReused, true, 'the post-revocation connection resumed the same session');
    assert.equal(afterRevoke.status, 401, afterRevoke.text);
    assert.equal(dialed.length, 0, 'a revoked owner never reaches the upstream');
  });

  it('caller OAuth/beta/version/query and the raw body reach the LITERAL origin, and no native request touches the shared resolver', async () => {
    dialed.length = 0;
    originRequests.length = 0;
    const raw = '{"max_tokens": 5,  "model":"claude-sonnet-5-5","messages":[{"role":"user","content":"hi"}]}';
    const response = await send({
      requestPath: `${NATIVE_LEAD_PATH}/v1/messages?beta=true`,
      headers: callerHeaders({
        'anthropic-version': '2023-06-01', cookie: 'session=caller', 'proxy-authorization': 'Basic caller',
        referer: 'https://caller.invalid/', 'x-ctm-proxy-admin': 'not-an-admin-secret',
      }),
      body: raw,
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(dialed.length, 1);
    assert.equal(dialed[0].url, 'https://api.anthropic.com', 'the native lane is pinned to the literal origin');
    assert.equal(dialed[0].rawPath, '/v1/messages?beta=true', 'raw suffix AND query survive verbatim');
    assert.equal(dialed[0].method, 'POST');
    assert.equal(dialed[0].headers.authorization, `Bearer ${NATIVE_CALLER_OAUTH}`, 'the caller credential is forwarded, never reconstructed');
    assert.equal(dialed[0].headers['anthropic-beta'], 'oauth-2025-04-20');
    assert.equal(dialed[0].headers['anthropic-version'], '2023-06-01');
    assert.equal(dialed[0].headers['x-claude-code-session-id'], NATIVE_THREAD_ID);
    assert.equal(dialed[0].headers.cookie, 'session=caller', 'the caller\'s own request headers are their business on this lane');
    assert.equal('x-ctm-proxy-admin' in dialed[0].headers, false, 'the CTM-internal namespace never leaves this process');
    assert.equal('host' in dialed[0].headers, false);
    assert.equal(dialed[0].body.toString('utf8'), raw, 'the ordinary native body is byte-exact');
    assert.equal(originRequests[0].headers.authorization, `Bearer ${NATIVE_CALLER_OAUTH}`);
    assert.equal(keychainCalls, 0, 'no native request may reach the shared credential resolver');
  });

  it('an opaque native suffix is forwarded verbatim — no JSON requirement, no local 400', async () => {
    dialed.length = 0;
    const opaque = 'not json at all { "unterminated": ';
    const response = await send({
      requestPath: `${NATIVE_LEAD_PATH}/v1/organizations/me/usage`,
      headers: callerHeaders({ 'content-type': 'application/octet-stream' }),
      body: opaque,
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(dialed.length, 1);
    assert.equal(dialed[0].rawPath, '/v1/organizations/me/usage');
    assert.equal(dialed[0].body.toString('utf8'), opaque);

    // A native `GET /v1/models` is the same rule from the other direction: the certificate proved the
    // native carrier, so a path that happens to be shared with the Codex face must not re-label the
    // harness and refuse the caller's own endpoint.
    dialed.length = 0;
    const models = await send({ requestPath: `${NATIVE_LEAD_PATH}/v1/models`, method: 'GET', headers: { authorization: `Bearer ${NATIVE_CALLER_OAUTH}`, 'x-claude-code-session-id': NATIVE_THREAD_ID } });
    assert.equal(models.status, 200, models.text);
    assert.equal(dialed.length, 1);
    assert.equal(dialed[0].rawPath, '/v1/models');
    assert.equal(dialed[0].method, 'GET');
  });

  it('a compressed upstream body keeps its content-encoding and its bytes, and upstream 401/403 pass through unchanged', async () => {
    const payload = Buffer.from(JSON.stringify({ type: 'message', id: 'msg_gz', content: [{ type: 'text', text: 'compressed-native' }] }));
    const gzipped = zlib.gzipSync(payload);
    originFixture.setResponder((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(gzipped.length) });
      res.end(gzipped);
    });
    try {
      const compressed = await send({ headers: callerHeaders({ 'accept-encoding': 'gzip' }), body: messagesBody() });
      assert.equal(compressed.status, 200, compressed.text);
      assert.equal(compressed.headers['content-encoding'], 'gzip', 'a byte-exact relay must not relabel compressed bytes');
      assert.deepEqual(zlib.gunzipSync(compressed.buffer), payload);
    } finally {
      originFixture.setResponder((req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'upstream says no' } }));
      });
    }
    // A caller that sent NO credential gets the upstream's own 401 -- nothing is healed from the keychain.
    dialed.length = 0;
    const bare = await send({ headers: { 'content-type': 'application/json', 'x-claude-code-session-id': NATIVE_THREAD_ID }, body: messagesBody() });
    assert.equal(bare.status, 401, bare.text);
    assert.match(bare.text, /upstream says no/);
    assert.equal(dialed.length, 1);
    assert.equal(dialed[0].headers.authorization, undefined, 'an absent caller credential is never reconstructed');
    assert.equal(keychainCalls, 0);

    originFixture.setResponder((req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'upstream forbidden' } }));
    });
    const forbidden = await send({ headers: callerHeaders(), body: messagesBody() });
    assert.equal(forbidden.status, 403, forbidden.text);
    assert.match(forbidden.text, /upstream forbidden/);
    originFixture.setResponder((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', id: 'msg_native_stub', role: 'assistant', content: [{ type: 'text', text: 'native-ok' }] }));
    });
  });

  it('a trailing? in the target survives, and a mismatched session header is refused', async () => {
    dialed.length = 0;
    const trailing = await send({ requestPath: `${NATIVE_LEAD_PATH}/v1/messages?`, headers: callerHeaders(), body: messagesBody() });
    assert.equal(trailing.status, 200, trailing.text);
    assert.equal(dialed[0].rawPath, '/v1/messages?');
    const mismatch = await send({ headers: callerHeaders({ 'x-claude-code-session-id': 'some-other-thread' }), body: messagesBody() });
    assert.equal(mismatch.status, 403, mismatch.text);
    assert.match(mismatch.text, /native_thread_mismatch/);
  });

  it('the TLS lane refuses _health/_admin/non-native targets, and plaintext HTTP never serves the namespace', async () => {
    dialed.length = 0;
    for (const bad of [
      `${NATIVE_LEAD_PATH}/_health`,
      `${NATIVE_LEAD_PATH}/_admin/tokens`,
      // A genuinely WRONG reserved prefix. `${NATIVE_LEAD_PATH}/v2/v1/messages` is NOT one —
      // it parses to the opaque, valid suffix `/v2/v1/messages` under the fixed `/native-lead/v1` prefix, and
      // the pure parser deliberately does not police which API version a caller addresses (the suffix is
      // opaque caller data). Tightening the grammar to satisfy a mistaken negative would be a regression, so
      // the negative names the reserved namespace's own version segment instead.
      '/native-lead/v2/v1/messages',
      NATIVE_LEAD_PATH,
      '/v1/messages',
      '/%6eative-lead/v1/v1/messages',
    ]) {
      const response = await send({ requestPath: bad, method: 'GET', headers: { 'x-claude-code-session-id': NATIVE_THREAD_ID } });
      assert.equal(response.status, 404, `${bad} -> ${response.status} ${response.text}`);
      assert.match(response.text, /native_endpoint_invalid/);
    }
    assert.equal(dialed.length, 0, 'a non-native target on this listener never reaches the upstream');

    // The positive control the wrong-prefix negative must not be confused with: an OPAQUE suffix under the
    // fixed prefix is caller data, forwarded verbatim to the fixed origin.
    dialed.length = 0;
    const opaque = await send({
      requestPath: `${NATIVE_LEAD_PATH}/v2/v1/messages`,
      headers: callerHeaders({ 'content-type': 'application/json' }),
      body: messagesBody(),
    });
    assert.equal(opaque.status, 200, opaque.text);
    assert.equal(dialed.length, 1, 'an opaque suffix under the fixed prefix reaches the fixed origin');
    assert.equal(dialed[0].url, nativeForwarder.NATIVE_UPSTREAM_ORIGIN);
    assert.equal(dialed[0].rawPath, '/v2/v1/messages', 'the opaque suffix is forwarded verbatim, not rewritten');
    // The same namespace over the PLAIN HTTP lane: refused before legacy dispatch, so it can never fall
    // back to the keychain-bearing passthrough.
    const plain = await testFetch(`http://127.0.0.1:${proxyPort}${NATIVE_LEAD_PATH}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-code-session-id': NATIVE_THREAD_ID },
      body: messagesBody(),
    });
    assert.equal(plain.status, 404);
    assert.match(await plain.text(), /native_endpoint_invalid/);
  });

  it('a configured child pick re-targets the alias request to its own route, while a native fallback stays on the fixed origin', async () => {
    routesMod.resetRoutes();
    leadWorkerPicks.setPicks([]);
    const childStub = makeRecordingStub();
    const childPort = await listenEphemeral(childStub.server);
    const factsRevision = 'c1'.repeat(32);
    const deployment = {
      version: 1, providerId: 'native-child-route', routeId: 'native-child-route',
      wireModelId: 'native-child-model', identityId: 'native-child-model', factsRevision, protocol: 'anthropic-messages',
      contextTokens: 100000, inputTokens: null, maxOutputTokens: 8192, limitsSource: 'deployment-override',
      sourceKey: 'fixture-native-child', observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: ['low', 'medium'],
    };
    routesMod.setRoutes([{
      id: 'native-child-route', type: 'anthropic', base_url: `http://127.0.0.1:${childPort}/v1`,
      upstream_apis: ['anthropic-messages'], headers: { 'x-api-key': 'native-child-key' },
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      model_deployments: [deployment], metadata_revision: deploymentFacts.modelDeploymentsHash([deployment]),
    }]);
    try {
      const pushed = await adminPost('/_admin/lead-worker-picks', {
        picks: [{
          ctmSessionId: 'native-mtls-session', processGeneration: 1, harness: 'claude-code', revision: 1,
          alias: 'native-child-route', model: 'native-child-model', metadataRevision: factsRevision,
        }],
      });
      assert.equal(pushed.status, 200, await pushed.text());

      dialed.length = 0;
      const swapped = await send({ headers: callerHeaders(), body: messagesBody({ model: leadWorkerPicks.WORKER_MODEL_ALIAS }) });
      assert.equal(swapped.status, 200, swapped.text);
      assert.equal(childStub.requests.length, 1, 'the child pick re-targeted the alias request to its own route');
      assert.equal(JSON.parse(childStub.requests[0].buffer.toString('utf8')).model, 'native-child-model');
      assert.equal(childStub.requests[0].headers['x-api-key'], 'native-child-key');
      assert.equal(dialed.length, 0, 'a pick-sourced swap does not use the native fixed-origin lane');

      // Native fallback (cleared mark): the alias resolves to this lead's remembered PRIMARY model.
      leadWorkerPicks.setPicks([], { cleared: ['native-mtls-session'] });
      dialed.length = 0;
      const fallback = await send({ headers: callerHeaders(), body: messagesBody({ model: leadWorkerPicks.WORKER_MODEL_ALIAS }) });
      assert.equal(fallback.status, 200, fallback.text);
      assert.equal(dialed.length, 1, 'the fallback is served by the native forwarder');
      assert.equal(dialed[0].url, nativeForwarder.NATIVE_UPSTREAM_ORIGIN);
      assert.equal(JSON.parse(dialed[0].body.toString('utf8')).model, 'claude-sonnet-5-5', 'the fallback uses the remembered primary model');
      assert.equal(childStub.requests.length, 1, 'the child route is not reached by the fallback');
      assert.equal(keychainCalls, 0);
    } finally {
      await new Promise((resolve) => childStub.server.close(() => resolve()));
      routesMod.resetRoutes();
      leadWorkerPicks.setPicks([]);
    }
  });

  it('the routed faces drop caller credential headers and the x-ctm-* namespace while the configured route credential survives', async () => {
    routesMod.resetRoutes();
    const anthropicStub = makeRecordingStub();
    const chatStub = makeRecordingStub();
    const anthropicPort = await listenEphemeral(anthropicStub.server);
    const chatPort = await listenEphemeral(chatStub.server);
    // The chat-translate face speaks OpenAI chat-completions upstream, so its stub answers in that dialect.
    chatStub.setResponder((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl_boundary', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
    routesMod.setRoutes([
      {
        id: 'boundary-anthropic', type: 'anthropic', base_url: `http://127.0.0.1:${anthropicPort}/v1`,
        upstream_apis: ['anthropic-messages'], headers: { 'x-api-key': 'configured-anthropic-key' },
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      },
      {
        id: 'boundary-chat', type: 'openai-compatible', base_url: `http://127.0.0.1:${chatPort}/v1`,
        upstream_apis: ['openai-chat'], headers: { authorization: 'Bearer configured-provider-key' },
        reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      },
    ]);
    const workerToken = tokensMod.mintWorkerToken({
      ctmSessionId: 'boundary-session', aliases: ['boundary-anthropic', 'boundary-chat'], ttlMs: 60000,
    });
    const callerExtras = {
      authorization: `Bearer ${workerToken}`, cookie: 'session=caller', 'proxy-authorization': 'Basic caller',
      referer: 'https://caller.invalid/', 'x-ctm-proxy-admin': 'leaky', 'x-ctm-worker-generation': '9',
    };
    try {
      const anthropicResponse = await testFetch(`http://127.0.0.1:${proxyPort}/r/boundary-anthropic/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...callerExtras }, body: messagesBody(),
      });
      assert.equal(anthropicResponse.status, 200, await anthropicResponse.text());
      const chatResponse = await testFetch(`http://127.0.0.1:${proxyPort}/r/boundary-chat/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...callerExtras }, body: messagesBody(),
      });
      assert.equal(chatResponse.status, 200, await chatResponse.text());

      for (const [label, request] of [['anthropic-passthrough', anthropicStub.requests[0]], ['chat-translate', chatStub.requests[0]]]) {
        assert.ok(request, `${label} upstream was reached`);
        for (const name of ['cookie', 'proxy-authorization', 'referer']) {
          assert.equal(name in request.headers, false, `${label} must not forward the caller's ${name}`);
        }
        for (const name of Object.keys(request.headers)) {
          assert.equal(name.startsWith('x-ctm-'), false, `${label} must not forward CTM-internal header ${name}`);
        }
        assert.equal(String(request.headers.authorization || '').includes(workerToken), false, `${label} must not forward the caller's token`);
      }
      // The filter is caller-side: the route's OWN configured credential still reaches the provider.
      assert.equal(anthropicStub.requests[0].headers['x-api-key'], 'configured-anthropic-key');
      assert.equal(chatStub.requests[0].headers.authorization, 'Bearer configured-provider-key');
    } finally {
      // The SHARED native owner (the `mtls-v1` registration this file makes first) must
      // survive every later case. `resetTokens()` here would delete it, and the next native test would
      // silently get 401 `native_owner_unknown` while waiting on an upstream nobody dialed. Only THIS
      // test's own worker grant and its own routes are cleaned up.
      workerTokens.revokeWorkerToken(workerToken);
      await new Promise((resolve) => anthropicStub.server.close(() => resolve()));
      await new Promise((resolve) => chatStub.server.close(() => resolve()));
      routesMod.resetRoutes();
    }
  });

  it('an abandoned response cancels the ACTUAL upstream request on both the native and the routed lane', async () => {
    // (a) Native lane: the fixed-origin relay must cancel its dial, not merely stop relaying.
    const nativeDefault = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', id: 'msg_native_stub', role: 'assistant', content: [{ type: 'text', text: 'native-ok' }] }));
    };
    originFixture.setResponder((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      // Deliberately never ends: the client is the one that has to go away.
    });
    try {
      const mark = originRequests.length;
      await abandonMidStream({
        port: nativePort, caPem: authorityA.caPem, certPem: clientA.certPem, keyPem: clientA.keyPem,
        requestPath: `${NATIVE_LEAD_PATH}/v1/messages`,
        headers: callerHeaders(), body: messagesBody(),
      });
      await waitFor(() => originRequests.slice(mark).some((entry) => entry.aborted || entry.responseClosed),
        { label: 'the native upstream request was cancelled when the client abandoned the stream' });
    } finally {
      originFixture.setResponder(nativeDefault);
    }

    // (b) Routed lane: the same contract through the shared /r/ face.
    const routedStub = makeRecordingStub();
    routedStub.setResponder((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"type":"message"');
      // Never ends either.
    });
    const routedPort = await listenEphemeral(routedStub.server);
    routesMod.setRoutes([{
      id: 'abort-route', type: 'anthropic', base_url: `http://127.0.0.1:${routedPort}/v1`,
      upstream_apis: ['anthropic-messages'], headers: {},
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const workerToken = tokensMod.mintWorkerToken({ ctmSessionId: 'abort-session', aliases: ['abort-route'], ttlMs: 60000 });
    try {
      await abandonPlainMidStream({
        port: proxyPort, requestPath: '/r/abort-route/v1/messages',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` }, body: messagesBody(),
      });
      await waitFor(() => routedStub.requests.some((entry) => entry.aborted || entry.responseClosed),
        { label: 'the routed upstream request was cancelled when the client abandoned the stream' });
    } finally {
      // Again: revoke only the token THIS test minted; the shared native owner is not this
      // test's to delete.
      workerTokens.revokeWorkerToken(workerToken);
      await new Promise((resolve) => routedStub.server.close(() => resolve()));
      routesMod.resetRoutes();
    }
  });

  // A fresh proxy instance whose authority loader is GATED: it announces that it was entered and then
  // waits until `release()` is called. This is the real HTTP boundary (a real admin POST, a real DELETE, a
  // real client socket) with the readiness wait made DETERMINISTIC instead of hoped for — which is the only
  // way to prove the pending-ticket fence rather than to observe whichever interleaving happened to occur.
  async function gatedInstance(secret) {
    const pair = pickAdjacentPorts();
    let releaseLoader = () => {};
    const gate = new Promise((resolve) => { releaseLoader = resolve; });
    let enteredResolve = () => {};
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    const state = { loaderCalls: 0 };
    const instance = await proxy.start({
      port: pair.port,
      adminSecret: secret,
      dataDir: dataDirA,
      nativeUpstreamRequest: makeOriginAssertingDialer(originPort, []),
      nativeLoadAuthority: async ({ dataDir }) => {
        state.loaderCalls += 1;
        enteredResolve();
        await gate;
        return nativeTls.loadNativeLeadAuthority({ dataDir });
      },
    });
    return {
      pair,
      state,
      entered,
      release: () => releaseLoader(),
      close: () => new Promise((resolve) => instance.close(() => resolve())),
      post: (body) => testFetch(`http://127.0.0.1:${pair.port}/_admin/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': secret },
        body: JSON.stringify(body),
      }),
      del: (token) => testFetch(`http://127.0.0.1:${pair.port}/_admin/tokens`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': secret },
        body: JSON.stringify({ token }),
      }),
    };
  }

  it('a DELETE that lands while the authority loader is gated leaves no live grant', async () => {
    const adminSecretB = 'native-gated-delete-secret';
    const gated = await gatedInstance(adminSecretB);
    const token = 'ctml_' + '1a'.repeat(16);
    try {
      const registration = gated.post(mtlsOwner({
        token, ctmSessionId: 'gated-delete-session', nativeSettingsRef: 'ab'.repeat(16),
        nativeCertFingerprint: clientG1.fingerprint,
      }));
      // The loader is provably INSIDE its await before anything else happens to this token.
      await gated.entered;
      assert.equal(gated.state.loaderCalls, 1, 'the readiness loader was entered exactly once');
      assert.equal(workerTokens.pendingLeadRegistrationCount(), 1, 'the pending ticket exists while the loader is gated');
      assert.equal(workerTokens.leadTokenForNativeCertificate(clientG1.fingerprint), null, 'no live owner exists yet');

      const deleted = await gated.del(token);
      assert.equal(deleted.status, 204);

      gated.release();
      const response = await registration;
      const text = await response.text();
      assert.equal(response.status, 409, text);
      assert.deepEqual(JSON.parse(text), { error: 'native_token_registration_invalidated' });
      assert.equal(workerTokens.pendingLeadRegistrationCount(), 0, 'the fence retired the ticket');
      assert.equal(workerTokens.leadTokenForNativeCertificate(clientG1.fingerprint), null, 'the certificate has no owner');
      assert.equal(workerTokens.authorize(token, routesMod.ANTHROPIC_OAUTH_ALIAS).ok, false, 'no grant was created');
    } finally {
      gated.release();
      await gated.close();
    }
  });

  it('resetTokens during the readiness wait invalidates the pending registration', async () => {
    const gated = await gatedInstance('native-gated-reset-secret');
    const token = 'ctml_' + '2b'.repeat(16);
    try {
      const registration = gated.post(mtlsOwner({
        token, ctmSessionId: 'gated-reset-session', nativeSettingsRef: 'bb'.repeat(16),
        nativeCertFingerprint: clientG2.fingerprint,
      }));
      await gated.entered;
      assert.equal(workerTokens.pendingLeadRegistrationCount(), 1);
      workerTokens.resetTokens();
      assert.equal(workerTokens.pendingLeadRegistrationCount(), 0, 'a reset releases every in-flight ticket');
      gated.release();
      const response = await registration;
      const text = await response.text();
      assert.equal(response.status, 409, text);
      assert.deepEqual(JSON.parse(text), { error: 'native_token_registration_invalidated' });
      assert.equal(workerTokens.authorize(token, routesMod.ANTHROPIC_OAUTH_ALIAS).ok, false);
    } finally {
      gated.release();
      await gated.close();
      // The reset above dropped the file's SHARED native owner, so it is explicitly
      // re-established here instead of leaving every later case to depend on test order.
      await reestablishSharedOwner();
    }
  });

  it('a client that disconnects during the readiness wait creates no grant', async () => {
    const gated = await gatedInstance('native-gated-disconnect-secret');
    const token = 'ctml_' + '3c'.repeat(16);
    try {
      // A real request whose socket is destroyed mid-flight: the child is inside `await ensureReady()`.
      const request = http.request({
        host: '127.0.0.1',
        port: gated.pair.port,
        path: '/_admin/tokens',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ctm-proxy-admin': 'native-gated-disconnect-secret',
        },
      });
      request.on('error', () => { /* expected: this socket is deliberately destroyed below */ });
      request.end(JSON.stringify(mtlsOwner({
        token, ctmSessionId: 'gated-disconnect-session', nativeSettingsRef: 'cb'.repeat(16),
        nativeCertFingerprint: clientG3.fingerprint,
      })));
      await gated.entered;
      assert.equal(workerTokens.pendingLeadRegistrationCount(), 1, 'the registration is pending when the client leaves');
      request.destroy();
      // Give the server's own 'close' handling a bounded moment to observe the disconnect: this is a wait on
      // a CONDITION (the ticket being retired), never a sleep.
      await waitFor(() => workerTokens.pendingLeadRegistrationCount() === 0,
        { label: 'the abandoned registration was cancelled while the loader was gated' });
      gated.release();
      // After releasing the loader, WAIT for real post-readiness transport progress on the
      // gated listener before claiming nothing was left behind. A cancelled registration is only proven
      // harmless once the readiness path it was racing has actually completed — otherwise the fixture close
      // could hide a late bad commit. The fence is a real strict-HTTPS control request through the SAME
      // listener with the ALREADY-REGISTERED shared owner: a 200 means the gated listener finished binding
      // AND is authorizing live owners, i.e. the very step a late commit would have had to pass through.
      const control = await waitFor(async () => {
        try {
          const probed = await nativeRequest({
            nativePort: gated.pair.nativePort,
            caPem: authorityA.caPem,
            certPem: clientA.certPem,
            keyPem: clientA.keyPem,
            requestPath: `${NATIVE_LEAD_PATH}/v1/messages`,
            headers: callerHeaders(),
            body: messagesBody(),
          });
          return probed.status === 200 ? probed : false;
        } catch {
          return false; // expected: the gated listener has not finished its readiness path yet
        }
      }, { label: 'the gated listener completed readiness and serves the shared owner' });
      assert.equal(control.status, 200, control.text);
      // ...and only now is "no grant for the abandoned registration" a meaningful claim.
      assert.equal(workerTokens.leadTokenForNativeCertificate(clientG3.fingerprint), null, 'a cancelled registration commits nothing');
      assert.equal(workerTokens.authorize(token, routesMod.ANTHROPIC_OAUTH_ALIAS).ok, false);
      assert.equal(workerTokens.pendingLeadRegistrationCount(), 0);
    } finally {
      gated.release();
      await gated.close();
    }
  });

  it('a close that begins while the loader is gated refuses the registration, releases both listeners and creates no grant', async () => {
    const gated = await gatedInstance('native-gated-close-secret');
    const token = 'ctml_' + '4d'.repeat(16);
    let closeStarted = false;
    let closeDone = null;
    try {
      const registration = gated.post(mtlsOwner({
        token, ctmSessionId: 'gated-close-session', nativeSettingsRef: 'db'.repeat(16),
        nativeCertFingerprint: clientG4.fingerprint,
      })).then((res) => res.status, (err) => `transport_error:${(err && err.message) || err}`);
      await gated.entered;
      // The close starts AFTER the loader is provably inside its await and BEFORE it is
      // released, which is the ordering that makes this a real in-flight race instead of a request that
      // never reached a handler. The old immediate-close case could not prove anything (its client saw a
      // transport error before the registration existed), so it is replaced by this deterministic one.
      closeStarted = true;
      closeDone = gated.close();
      gated.release();
      const status = await registration;
      await closeDone;
      // A closed admission cannot commit: the answer is a bounded refusal (409 invalidated/settled, or 503
      // from the closed listener), NEVER a 200, and the certificate has no owner unconditionally.
      assert.ok([409, 503].includes(status), `a registration interrupted by close is refused, never granted (${status})`);
      assert.equal(workerTokens.leadTokenForNativeCertificate(clientG4.fingerprint), null, 'no grant on a closed registration');
      assert.equal(workerTokens.authorize(token, routesMod.ANTHROPIC_OAUTH_ALIAS).ok, false, 'the refused token authorizes nothing');
      assert.equal(workerTokens.pendingLeadRegistrationCount(), 0, 'the interrupted registration retired its ticket');
      // Both listeners are gone: the HTTP port and the native port are both released.
      for (const port of [gated.pair.port, gated.pair.nativePort]) {
        const refused = await new Promise((resolve) => {
          const probe = net.connect({ host: '127.0.0.1', port }, () => { probe.destroy(); resolve(null); });
          probe.on('error', (err) => resolve(err));
        });
        assert.ok(refused, `port ${port} must be released after close`);
      }
    } finally {
      gated.release();
      if (!closeStarted) await gated.close();
      else if (closeDone) await closeDone;
    }
  });

  it('a client that disconnects while the budget admission is being prepared starts no inference and settles the admission', async (t) => {
    routesMod.resetRoutes();
    const admissionStub = makeRecordingStub();
    const admissionPort = await listenEphemeral(admissionStub.server);
    const routeId = 'admission-route';
    routesMod.setRoutes([{
      id: routeId, type: 'anthropic', base_url: `http://127.0.0.1:${admissionPort}/v1`,
      upstream_apis: ['anthropic-messages'], headers: {},
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    // A worker token with a real policy, so `admitRequest` is NOT the exempt no-op: the admission below is
    // an actual reservation, which is exactly what must not be leaked when the client goes away.
    const workerToken = tokensMod.mintWorkerToken({
      ctmSessionId: 'admission-abort-session', aliases: [routeId], ttlMs: 60000, generation: 1,
      modelId: 'admission-model', routeId, harness: 'claude-code', policyRevision: 'p1', capabilityBasis: '',
      policy: {
        maxProviderRequests: 4, maxOutputTokensTotal: 32768, maxConsecutiveTruncationsNoAction: 2,
        maxOutputTokensPerRequest: 16384, deadlineMs: 60000,
      },
    });
    let releaseAdmission = () => {};
    const admissionGate = new Promise((resolve) => { releaseAdmission = resolve; });
    let enteredResolve = () => {};
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    // The EXISTING trusted module seam: the proxy calls `tokens.admitRequest`, so deferring that call is
    // how the admission window is held open. No production request/env option is added for this test.
    const realAdmit = tokensMod.admitRequest;
    t.mock.method(tokensMod, 'admitRequest', async (...args) => {
      enteredResolve();
      await admissionGate;
      return realAdmit(...args);
    });
    // The server-side observation of "the client went away": the proxy counts the cancellation when it
    // DECIDES it, and `/_health` exposes that count. Waiting on it — rather than on a sleep or on the
    // client's own close event — is what makes the disconnect/release ordering causal: by the time the
    // admission is released, the proxy has provably already processed the disconnect.
    const abortedStreams = async () => {
      const response = await testFetch(`http://127.0.0.1:${proxyPort}/_health`);
      return (await response.json()).aborted_streams;
    };
    try {
      const abortedBefore = await abortedStreams();
      const request = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: `/r/${routeId}/v1/messages`,
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` },
      });
      const clientSettled = new Promise((resolve) => {
        request.on('error', () => resolve('error'));
        request.on('close', () => resolve('close'));
      });
      request.end(JSON.stringify({ model: 'admission-model', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }));
      await entered;
      request.destroy();
      await waitFor(async () => (await abortedStreams()) > abortedBefore,
        { label: 'the proxy observed the client disconnect' });
      releaseAdmission();
      await clientSettled;

      assert.equal(admissionStub.requests.length, 0, 'a disconnected client starts ZERO upstream requests');
      // the client's own close proves nothing about the HANDLER's progress, so the settlement is
      // a CONDITION to wait for — the cancel path resolves the admission, then settles it through
      // `completeRequest`, several microtasks later. Waiting on the condition keeps the assertion hard (it
      // still fails if the settlement never happens) without reading the snapshot mid-flight; no sleep.
      await waitFor(() => workerTokens.budgetSnapshot(workerToken)?.reservedOutputTokens === 0,
        { label: 'the cancelled admission settled and released its reservation' });
      const snapshot = workerTokens.budgetSnapshot(workerToken);
      assert.equal(snapshot.requestCount, 1, 'the admission was taken exactly once');
      assert.equal(snapshot.reservedOutputTokens, 0, 'its reservation was released, never leaked');
      assert.equal(snapshot.streamIntegrity, 'aborted', 'the settlement records the abort');
      assert.equal(workerTokens.authorize(workerToken, routeId).ok, true, 'the token itself is untouched');
    } finally {
      releaseAdmission();
      await new Promise((resolve) => admissionStub.server.close(() => resolve()));
      workerTokens.revokeWorkerToken(workerToken);
      routesMod.resetRoutes();
    }
  });

  it('a REJECTED admission is answered honestly and detaches the request\'s cancellation listeners', async (t) => {
    routesMod.resetRoutes();
    const rejectStub = makeRecordingStub();
    const rejectPort = await listenEphemeral(rejectStub.server);
    const routeId = 'admission-reject-route';
    routesMod.setRoutes([{
      id: routeId, type: 'anthropic', base_url: `http://127.0.0.1:${rejectPort}/v1`,
      upstream_apis: ['anthropic-messages'], headers: {},
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const workerToken = tokensMod.mintWorkerToken({
      ctmSessionId: 'admission-reject-session', aliases: [routeId], ttlMs: 60000, generation: 1,
      modelId: 'admission-model', routeId, harness: 'claude-code', policyRevision: 'p1', capabilityBasis: '',
      policy: {
        maxProviderRequests: 4, maxOutputTokensTotal: 32768, maxConsecutiveTruncationsNoAction: 2,
        maxOutputTokensPerRequest: 16384, deadlineMs: 60000,
      },
    });
    // The trusted module seam: the FIRST admission is the real one (baseline), the SECOND throws out of the
    // budget store — the reject path whose cleanup is under test.
    let admitCalls = 0;
    const realAdmit = tokensMod.admitRequest;
    t.mock.method(tokensMod, 'admitRequest', async (...args) => {
      admitCalls += 1;
      if (admitCalls === 1) return realAdmit(...args);
      throw new Error('admission store unavailable');
    });
    // Capture the ACTUAL req/res objects the production handler uses, so the listener counts are read off the
    // real emitters rather than inferred from a helper.
    const observed = [];
    const capture = (req, res) => observed.push({ req, res });
    proxyServer.on('request', capture);
    t.after(() => proxyServer.removeListener('request', capture));
    const post = () => testFetch(`http://127.0.0.1:${proxyPort}/r/${routeId}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` },
      body: JSON.stringify({ model: 'admission-model', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    try {
      // (1) BASELINE: the normal path, waited out until its `finally` has run (the settlement releases the
      // reservation), so the comparison is against a response that is really finished with.
      const baseline = await post();
      const baselineText = await baseline.text();
      assert.equal(baseline.status, 200, baselineText);
      await waitFor(() => workerTokens.budgetSnapshot(workerToken)?.reservedOutputTokens === 0,
        { label: 'the baseline admission settled and its finally ran' });
      const baselineCounts = { close: observed[0].res.listenerCount('close'), aborted: observed[0].req.listenerCount('aborted') };

      // (2) REJECT: the admission itself throws. The client is told the truth (500), nothing is dialed, and
      // the two listeners this request attached are detached on the reject path.
      const rejected = await post();
      const rejectedText = await rejected.text();
      assert.equal(rejected.status, 500, rejectedText);
      assert.equal(observed.length, 2, 'both requests reached the real handler');
      const rejectCounts = { close: observed[1].res.listenerCount('close'), aborted: observed[1].req.listenerCount('aborted') };
      // Compared against the baseline rather than against an assumed zero, so this depends only on OUR
      // listeners: a leaked one would make the rejected response carry one more than the baseline.
      assert.ok(rejectCounts.close <= baselineCounts.close,
        `a rejected admission leaked a res.close listener (${rejectCounts.close} > ${baselineCounts.close})`);
      assert.ok(rejectCounts.aborted <= baselineCounts.aborted,
        `a rejected admission leaked a req.aborted listener (${rejectCounts.aborted} > ${baselineCounts.aborted})`);
      assert.equal(rejectStub.requests.length, 1, 'only the baseline request was served upstream');
    } finally {
      await new Promise((resolve) => rejectStub.server.close(() => resolve()));
      workerTokens.revokeWorkerToken(workerToken);
      routesMod.resetRoutes();
    }
  });

  it('only POST /v1/messages[-/count_tokens] is intercepted, and a count_tokens model never becomes the fallback', async () => {
    leadWorkerPicks.setPicks([], { cleared: ['native-mtls-session'] });
    leadWorkerPicks.forgetToken(token);
    dialed.length = 0;

    // (1) A native generation is remembered as this lead's own model (the fallback target).
    const generation = await send({ headers: callerHeaders(), body: messagesBody({ model: 'native-parent-model' }) });
    assert.equal(generation.status, 200, generation.text);
    assert.equal(leadWorkerPicks.lastLeadModel(token), 'native-parent-model');

    // (2) count_tokens is intercepted (it IS one of the two JSON endpoints) but must NOT become the fallback:
    // a token count says nothing about which model this session actually runs.
    const count = await send({
      requestPath: `${NATIVE_LEAD_PATH}/v1/messages/count_tokens`,
      headers: callerHeaders(),
      body: messagesBody({ model: 'native-count-tokens-model' }),
    });
    assert.equal(count.status, 200, count.text);
    assert.equal(leadWorkerPicks.lastLeadModel(token), 'native-parent-model', 'count_tokens never becomes the fallback');

    // (3) An alias request with no pick falls back to the remembered generation model, on the fixed origin.
    dialed.length = 0;
    const fallback = await send({ headers: callerHeaders(), body: messagesBody({ model: leadWorkerPicks.WORKER_MODEL_ALIAS }) });
    assert.equal(fallback.status, 200, fallback.text);
    assert.equal(dialed.length, 1);
    assert.equal(JSON.parse(dialed[0].body.toString('utf8')).model, 'native-parent-model');

    // (4) Every OTHER native endpoint or method is forwarded UNCHANGED: no JSON requirement, no model lookup,
    // no routed refusal — the caller's bytes are the contract.
    dialed.length = 0;
    const responses = await send({
      requestPath: `${NATIVE_LEAD_PATH}/v1/responses`,
      headers: callerHeaders({ 'content-type': 'application/json' }),
      body: '{ this is not json at all',
    });
    assert.equal(responses.status, 200, responses.text);
    assert.equal(dialed.length, 1);
    assert.equal(dialed[0].rawPath, '/v1/responses');
    assert.equal(dialed[0].body.toString('utf8'), '{ this is not json at all');

    const models = await send({
      requestPath: `${NATIVE_LEAD_PATH}/v1/models`,
      method: 'GET',
      headers: { authorization: `Bearer ${NATIVE_CALLER_OAUTH}`, 'x-claude-code-session-id': NATIVE_THREAD_ID },
    });
    assert.equal(models.status, 200, models.text);
    assert.equal(dialed.length, 2);
    assert.equal(dialed[1].method, 'GET');
    assert.equal(dialed[1].rawPath, '/v1/models');

    // (5) A DELETE on a non-messages endpoint is likewise forwarded, not refused by the routed pipeline.
    const deleted = await send({
      requestPath: `${NATIVE_LEAD_PATH}/v1/messages/nonexistent-op`,
      method: 'DELETE',
      headers: { authorization: `Bearer ${NATIVE_CALLER_OAUTH}`, 'x-claude-code-session-id': NATIVE_THREAD_ID },
    });
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(dialed[2].method, 'DELETE');
    assert.equal(dialed[2].rawPath, '/v1/messages/nonexistent-op');
    assert.equal(keychainCalls, 0);
  });

  it("the SAME owner's pick switch A→B is honoured per request, then the fallback is native parent A", async () => {
    routesMod.resetRoutes();
    leadWorkerPicks.setPicks([]);
    const stubA = makeRecordingStub();
    const stubB = makeRecordingStub();
    const portA = await listenEphemeral(stubA.server);
    const portB = await listenEphemeral(stubB.server);
    const deployment = (routeId, wireModelId, factsRevision) => ({
      version: 1, providerId: routeId, routeId, wireModelId, identityId: wireModelId, factsRevision,
      protocol: 'anthropic-messages', contextTokens: 100000, inputTokens: null, maxOutputTokens: 8192,
      limitsSource: 'deployment-override', sourceKey: `fixture-${routeId}`, observedAt: '2026-10-14T00:00:00.000Z',
      inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium'],
    });
    const factsA = deployment('native-live-a', 'native-model-a', 'a1'.repeat(32));
    const factsB = deployment('native-live-b', 'native-model-b', 'b1'.repeat(32));
    const route = (id, port, factsRow) => ({
      id, type: 'anthropic', base_url: `http://127.0.0.1:${port}/v1`, upstream_apis: ['anthropic-messages'],
      headers: { 'x-api-key': `${id}-key` }, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      model_deployments: [factsRow], metadata_revision: deploymentFacts.modelDeploymentsHash([factsRow]),
    });
    routesMod.setRoutes([route('native-live-a', portA, factsA), route('native-live-b', portB, factsB)]);
    const pushPick = (alias, model, factsRow, revision) => adminPost('/_admin/lead-worker-picks', {
      picks: [{
        ctmSessionId: 'native-mtls-session', processGeneration: 1, harness: 'claude-code', revision,
        alias, model, metadataRevision: factsRow.factsRevision,
      }],
    });
    try {
      // (1) A native GENERATION remembers this lead's own primary model — the fallback target.
      dialed.length = 0;
      const primary = await send({ headers: callerHeaders(), body: messagesBody({ model: 'native-model-a' }) });
      assert.equal(primary.status, 200, primary.text);
      assert.equal(dialed.length, 1, 'an ordinary native generation stays on the fixed origin');
      assert.equal(leadWorkerPicks.lastLeadModel(token), 'native-model-a');

      // (2) Pick A: the alias request is re-targeted at route A and never touches the native origin.
      const pushedA = await pushPick('native-live-a', 'native-model-a', factsA, 1);
      assert.equal(pushedA.status, 200, await pushedA.text());
      dialed.length = 0;
      const viaA = await send({ headers: callerHeaders(), body: messagesBody({ model: leadWorkerPicks.WORKER_MODEL_ALIAS }) });
      assert.equal(viaA.status, 200, viaA.text);
      assert.equal(stubA.requests.length, 1, 'the pick A route really served it');
      assert.equal(JSON.parse(stubA.requests[0].buffer.toString('utf8')).model, 'native-model-a');
      assert.equal(stubB.requests.length, 0);
      assert.equal(dialed.length, 0);

      // (3) Pick B for the SAME owner + generation: the very next alias request goes to route B.
      const pushedB = await pushPick('native-live-b', 'native-model-b', factsB, 2);
      assert.equal(pushedB.status, 200, await pushedB.text());
      const viaB = await send({ headers: callerHeaders(), body: messagesBody({ model: leadWorkerPicks.WORKER_MODEL_ALIAS }) });
      assert.equal(viaB.status, 200, viaB.text);
      assert.equal(stubA.requests.length, 1, 'route A was not used again');
      assert.equal(stubB.requests.length, 1, 'route B served the switched pick');
      assert.equal(JSON.parse(stubB.requests[0].buffer.toString('utf8')).model, 'native-model-b');
      assert.equal(stubB.requests[0].headers['x-api-key'], 'native-live-b-key');

      // (4) Clearing the pick under the cleared mark falls back to the remembered native parent model.
      leadWorkerPicks.setPicks([], { cleared: ['native-mtls-session'] });
      dialed.length = 0;
      const fallback = await send({ headers: callerHeaders(), body: messagesBody({ model: leadWorkerPicks.WORKER_MODEL_ALIAS }) });
      assert.equal(fallback.status, 200, fallback.text);
      assert.equal(dialed.length, 1, 'the fallback is served by the native forwarder');
      assert.equal(dialed[0].url, nativeForwarder.NATIVE_UPSTREAM_ORIGIN);
      assert.equal(JSON.parse(dialed[0].body.toString('utf8')).model, 'native-model-a', 'the fallback uses the remembered native parent model');
      assert.equal(dialed[0].headers.authorization, `Bearer ${NATIVE_CALLER_OAUTH}`);
      assert.equal(stubA.requests.length, 1);
      assert.equal(stubB.requests.length, 1);
      assert.equal(keychainCalls, 0);
    } finally {
      await new Promise((resolve) => stubA.server.close(() => resolve()));
      await new Promise((resolve) => stubB.server.close(() => resolve()));
      routesMod.resetRoutes();
      leadWorkerPicks.setPicks([]);
    }
  });

  it('an EXPIRED client leaf under the CURRENT authority is refused with zero upstream', async () => {
    const expired = await issueExpiredClientLeaf(authorityA, { serialNumber: '0e01' });
    dialed.length = 0;
    // The leaf is real: signed by the current CA, with a validity window that closed yesterday (asserted with
    // Node's own X509 inside the fixture). Trust is never relaxed and no production validity override was
    // added for this test.
    await assert.rejects(
      nativeRequest({
        nativePort, caPem: authorityA.caPem, certPem: expired.certPem, keyPem: expired.keyPem,
        requestPath: `${NATIVE_LEAD_PATH}/v1/messages`, headers: callerHeaders(), body: messagesBody(),
      }),
      (err) => err instanceof Error,
      'an expired client certificate must be refused by the handshake',
    );
    assert.equal(dialed.length, 0, 'an expired client never reaches the upstream');
    // A client that is NOT expired still works: the refusal is about expiry and nothing else.
    const live = await send({ headers: callerHeaders(), body: messagesBody() });
    assert.equal(live.status, 200, live.text);
  });

  it('the Responses face drops caller credentials and CTM headers, keeps caller extras, and the shared dialer strips configured x-ctm-* after the merge', async () => {
    routesMod.resetRoutes();
    const responsesStub = makeRecordingStub();
    responsesStub.setResponder((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_stub', status: 'completed', output: [] }));
    });
    const responsesPort = await listenEphemeral(responsesStub.server);
    routesMod.setRoutes([{
      id: 'boundary-responses', type: 'openai-compatible', base_url: `http://127.0.0.1:${responsesPort}/v1`,
      upstream_apis: ['openai-responses'],
      // A configured provider credential AND a configured CTM-internal header: the credential must survive
      // the caller-side filter, and the internal header must still be stripped by the SHARED dialer after
      // the merge — a route cannot smuggle CTM's namespace out to a provider.
      headers: { authorization: 'Bearer configured-responses-key', 'x-ctm-configured-leak': 'sentinel' },
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const workerToken = tokensMod.mintWorkerToken({
      ctmSessionId: 'boundary-responses-session', aliases: ['boundary-responses'], ttlMs: 60000,
    });
    try {
      const response = await testFetch(`http://127.0.0.1:${proxyPort}/r/boundary-responses/v1/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${workerToken}`,
          'x-api-key': 'caller-api-key',
          cookie: 'session=caller',
          'proxy-authorization': 'Basic caller',
          referer: 'https://caller.invalid/',
          'x-ctm-proxy-admin': 'leaky',
          'x-caller-custom': 'caller-sentinel',
        },
        body: JSON.stringify({ model: 'gpt-5-codex', input: [{ role: 'user', content: 'hi' }] }),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const request = responsesStub.requests[0];
      assert.ok(request, 'the Responses upstream was reached');
      for (const name of ['x-api-key', 'cookie', 'proxy-authorization', 'referer']) {
        assert.equal(name in request.headers, false, `the Responses face must not forward the caller's ${name}`);
      }
      for (const name of Object.keys(request.headers)) {
        assert.equal(name.startsWith('x-ctm-'), false, `CTM-internal header ${name} reached the provider`);
      }
      assert.equal(String(request.headers.authorization || '').includes(workerToken), false, "the caller's token was not forwarded");
      // A normal caller header is still forwarded: the rule is a credential/namespace denylist, not a
      // blanket strip.
      assert.equal(request.headers['x-caller-custom'], 'caller-sentinel');
      // The configured credential survives; the configured CTM header does not.
      assert.equal(request.headers.authorization, 'Bearer configured-responses-key');
      assert.equal('x-ctm-configured-leak' in request.headers, false);
      assert.equal(JSON.parse(request.buffer.toString('utf8')).input.length, 1, 'the Responses body was relayed');
    } finally {
      workerTokens.revokeWorkerToken(workerToken);
      await new Promise((resolve) => responsesStub.server.close(() => resolve()));
      routesMod.resetRoutes();
    }
  });

  it('the legacy passthrough reaches the FIXED origin with the OAuth bearer and no CTM header', async (t) => {
    const legacyStub = makeRecordingStub();
    legacyStub.setResponder((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', id: 'msg_legacy', role: 'assistant', content: [{ type: 'text', text: 'legacy-ok' }] }));
    });
    const legacyPort = await listenEphemeral(legacyStub.server);
    const seen = [];
    // A SYNTHETIC OAuth token in the env: the legacy lane reads env before the keychain, so this test never
    // touches the real keychain and is never evidence of real-account acceptance. Restored in `t.after`.
    const syntheticToken = 'sk-ant-' + 'oat-synthetic-legacy-fixture';
    const savedApiKey = process.env.ANTHROPIC_API_KEY;
    const savedAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.ANTHROPIC_API_KEY = syntheticToken;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t.after(() => {
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedApiKey;
      if (savedAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = savedAuthToken;
    });
    // The fetch mock ASSERTES the one fixed production origin and then dials the recording stub through Node
    // HTTP — so the mock can never intercept its own delegation, and the client below never re-enters it.
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
      const target = String(url);
      assert.match(target, /^https:\/\/api\.anthropic\.com\//, `the legacy lane must dial the fixed origin, not ${target}`);
      seen.push({ url: target, method: init.method, headers: init.headers || {} });
      const parsed = new URL(target);
      return nodeHttpFetch({
        port: legacyPort, requestPath: `${parsed.pathname}${parsed.search}`,
        method: init.method || 'GET', headers: init.headers || {}, body: init.body,
      });
    });
    try {
      const response = await nodeHttpFetch({
        port: proxyPort,
        requestPath: '/v1/messages',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'caller-api-key',
          'x-ctm-proxy-admin': 'leaky',
          'x-ctm-worker-generation': '9',
        },
        body: messagesBody(),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.equal(seen.length, 1, 'the legacy lane made exactly one upstream call');
      assert.equal(seen[0].url, 'https://api.anthropic.com/v1/messages');
      const request = legacyStub.requests[0];
      assert.ok(request, 'the recording stub was reached');
      // The PRODUCTION filter, observed at the provider: the caller's key is replaced by the OAuth bearer,
      // and CTM's namespace never leaves the process.
      assert.equal(request.headers.authorization, `Bearer ${syntheticToken}`);
      for (const name of Object.keys(request.headers)) {
        assert.equal(name.startsWith('x-ctm-'), false, `CTM-internal header ${name} reached the fixed origin`);
      }
      assert.equal('x-api-key' in request.headers, false);
    } finally {
      await new Promise((resolve) => legacyStub.server.close(() => resolve()));
    }
  });

  it('two live proxy servers keep separate listener roots, ports, dialers and admin secrets', async () => {
    const pairB = pickAdjacentPorts();
    const pairC = pickAdjacentPorts();
    const secretB = 'native-instance-b-secret';
    const secretC = 'native-instance-c-secret';
    const dialerB = [];
    const dialerC = [];
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-no-authority-'));
    let instanceB = null;
    let instanceC = null;
    try {
      instanceB = await proxy.start({
        port: pairB.port, adminSecret: secretB, dataDir: dataDirB,
        nativeUpstreamRequest: makeOriginAssertingDialer(originPort, dialerB),
      });
      // C's pinned directory has NO authority at all, so its transport can never become ready — and it must
      // fail on THAT, never borrow A's or B's already-bound controller.
      instanceC = await proxy.start({
        port: pairC.port, adminSecret: secretC, dataDir: emptyDir,
        nativeUpstreamRequest: makeOriginAssertingDialer(originPort, dialerC),
      });

      const tokenB = 'ctml_' + 'b7'.repeat(16);
      const registeredB = await testFetch(`http://127.0.0.1:${pairB.port}/_admin/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': secretB },
        body: JSON.stringify(mtlsOwner({
          token: tokenB, ctmSessionId: 'instance-b-session', nativeSettingsRef: 'ba'.repeat(16),
          nativeCertFingerprint: clientB.fingerprint,
        })),
      });
      const registeredBText = await registeredB.text();
      assert.equal(registeredB.status, 200, registeredBText);

      // (1) The admin surfaces are separate: A's secret opens neither B nor C, and B's opens neither A nor C.
      for (const [label, port, wrongSecret] of [
        ['B with A secret', pairB.port, adminSecret],
        ['A with B secret', proxyPort, secretB],
        ['C with B secret', pairC.port, secretB],
      ]) {
        const response = await testFetch(`http://127.0.0.1:${port}/_admin/tokens`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': wrongSecret },
          body: JSON.stringify({ kind: 'lead' }),
        });
        assert.equal(response.status, 401, `${label} -> ${response.status}`);
      }

      // (2) B's owner is served by B's own listener and B's own dialer — and never by A's.
      assert.equal(workerTokens.leadTokenForNativeCertificate(clientB.fingerprint), tokenB);
      dialed.length = 0;
      dialerB.length = 0;
      const viaB = await nativeRequest({
        nativePort: pairB.nativePort, caPem: authorityB.caPem, certPem: clientB.certPem, keyPem: clientB.keyPem,
        requestPath: `${NATIVE_LEAD_PATH}/v1/messages`, headers: callerHeaders(), body: messagesBody(),
      });
      assert.equal(viaB.status, 200, viaB.text);
      assert.equal(dialerB.length, 1, "B's request used B's dialer");
      assert.equal(dialed.length, 0, "B's request never touched A's dialer");

      // (3) A is still served on A's own port and dialer.
      dialed.length = 0;
      dialerB.length = 0;
      const viaA = await send({ headers: callerHeaders(), body: messagesBody() });
      assert.equal(viaA.status, 200, viaA.text);
      assert.equal(dialed.length, 1, "A's request used A's dialer");
      assert.equal(dialerB.length, 0, "A's request never touched B's dialer");

      // (4) C cannot borrow a ready controller: with no authority in ITS directory the registration is
      // refused by the bounded loader failure and creates nothing.
      const viaC = await testFetch(`http://127.0.0.1:${pairC.port}/_admin/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': secretC },
        body: JSON.stringify(mtlsOwner({
          token: 'ctml_' + 'c8'.repeat(16), ctmSessionId: 'instance-c-session',
          nativeSettingsRef: 'ca'.repeat(16), nativeCertFingerprint: clientG1.fingerprint,
        })),
      });
      const viaCText = await viaC.text();
      assert.equal(viaC.status, 503, viaCText);
      assert.match(viaCText, /native_lead_listener_authority_unavailable/);
      assert.equal(workerTokens.leadTokenForNativeCertificate(clientG1.fingerprint), null, "C's refusal created no owner");
      assert.equal(dialerC.length, 0, 'C dialed nothing');
      const cRefused = await new Promise((resolve) => {
        const probe = net.connect({ host: '127.0.0.1', port: pairC.nativePort }, () => { probe.destroy(); resolve(null); });
        probe.on('error', (err) => resolve(err));
      });
      assert.ok(cRefused, 'C never bound a native listener');

      // (5) Closing B releases B's transport and leaves A fully usable.
      await new Promise((resolve) => instanceB.close(() => resolve()));
      instanceB = null;
      const bRefused = await new Promise((resolve) => {
        const probe = net.connect({ host: '127.0.0.1', port: pairB.nativePort }, () => { probe.destroy(); resolve(null); });
        probe.on('error', (err) => resolve(err));
      });
      assert.ok(bRefused, "B's native listener is gone after its close");
      const afterBClosed = await send({ headers: callerHeaders(), body: messagesBody() });
      assert.equal(afterBClosed.status, 200, afterBClosed.text);
    } finally {
      // Every extra instance is released even when a setup step or an assertion above threw.
      if (instanceB) await new Promise((resolve) => instanceB.close(() => resolve()));
      if (instanceC) await new Promise((resolve) => instanceC.close(() => resolve()));
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('a native port collision is reported as a bounded failure and creates no grant', async () => {
    const pair = pickAdjacentPorts();
    const squatter = net.createServer();
    let colliding = null;
    try {
      await new Promise((resolve, reject) => {
        squatter.once('error', reject);
        squatter.listen(pair.nativePort, '127.0.0.1', resolve);
      });
      colliding = await proxy.start({
        port: pair.port,
        adminSecret: 'native-collision-secret',
        dataDir: dataDirA,
        nativeUpstreamRequest: makeOriginAssertingDialer(originPort, []),
      });
      const collisionToken = 'ctml_' + 'ad'.repeat(16);
      const response = await testFetch(`http://127.0.0.1:${pair.port}/_admin/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': 'native-collision-secret' },
        body: JSON.stringify(mtlsOwner({
          token: collisionToken, ctmSessionId: 'native-collision', nativeSettingsRef: '7f'.repeat(16),
          nativeCertFingerprint: clientA2.fingerprint,
        })),
      });
      const text = await response.text();
      assert.equal(response.status, 503, text);
      assert.match(text, /native_lead_listener_port_unavailable/);
      assert.equal(workerTokens.leadTokenForNativeCertificate(clientA2.fingerprint), null, 'a failed bind leaves NO new grant');
      assert.equal(workerTokens.authorize(collisionToken, routesMod.ANTHROPIC_OAUTH_ALIAS).ok, false);
    } finally {
      // Both fixtures are released even when the setup or an assertion above threw.
      if (colliding) await new Promise((resolve) => colliding.close(() => resolve()));
      await new Promise((resolve) => squatter.close(() => resolve()));
    }
  });
});
