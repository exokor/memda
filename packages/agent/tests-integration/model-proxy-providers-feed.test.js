'use strict';

// GET /api/memda/internal/model-proxy-providers hands out real provider keys, so it must be
// loopback-only in addition to bearer-authed -- Memda can be bound to a tailnet address.
// Follows tests-integration/server.test.js's real-server pattern (real brain, real
// startServer()) so the auth layer (bearer check in server.js) and the loopback predicate
// (lib/transport-security.js's isLoopbackRequest, reused from the CTM sibling) are both
// exercised for real, not mocked.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');

let TEST_PORT;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-proxy-feed-test-'));
const TOKEN = 'model-proxy-feed-test-token';
const PROVIDER_ID = 'feed-test-provider';
const API_KEY = 'sk-fixture-real-looking-key-do-not-log';
const CA_PEM = '-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----';
const PORTKEY_PROVIDER_ID = 'feed-test-portkey-integration';
const PORTKEY_API_KEY = 'pk-fixture-real-looking-key-do-not-log';
const UNROUTABLE_PROVIDER_ID = 'feed-test-gateway-credential';
const ANTHROPIC_PROVIDER_ID = 'feed-test-anthropic-passthrough';

const origEnv = {};
let server;
let brain;
let brainReadPool;
let originalFeedReadPool;

// These leaves are loopback-only AND proof-bearing: the bearer alone is exactly what CTM's generic
// proxy attaches on behalf of a remote caller, so a direct token holder also computes the proof.
// Every request below carries a genuine on-box caller's headers.
const requestProvenance = require('@memda/shared/internal-caller-proof');
const { INTERNAL_FEED_PATHS } = require('../http/model-proxy-providers');
function authHeaders(extra = {}) {
  return {
    authorization: `Bearer ${TOKEN}`,
    [requestProvenance.INTERNAL_CALLER_PROOF_HEADER]: requestProvenance.internalCallerProof(TOKEN),
    ...extra,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function feedRequest({ headers = {} } = {}) {
  const request = new EventEmitter();
  request.method = 'GET';
  // A direct on-box caller's headers: the configured bearer plus the internal-caller proof the
  // leaves now require on top of the loopback socket. `headers` can still replace either.
  request.headers = { ...authHeaders(), ...headers };
  request.socket = { remoteAddress: '127.0.0.1' };
  return request;
}

function feedResponse({ headersSent = false, writableEnded = false, throwOnHead = false, throwOnEnd = false } = {}) {
  const response = new EventEmitter();
  response.destroyed = false;
  response.headersSent = headersSent;
  response.writableEnded = writableEnded;
  response.writes = [];
  response.headAttempts = 0;
  response.endAttempts = 0;
  response.writeHead = (status, headers) => {
    response.headAttempts += 1;
    if (throwOnHead) throw new Error('fixture response head failed');
    response.headersSent = true;
    response.writes.push({ status, headers });
  };
  response.end = (body) => {
    response.endAttempts += 1;
    if (throwOnEnd) throw new Error('fixture response end failed');
    response.writableEnded = true;
    response.body = body;
    response.emit('ended');
  };
  return response;
}

function waitForFeedEnd(response) {
  if (response.writableEnded) return Promise.resolve();
  return new Promise((resolve) => response.once('ended', resolve));
}

function request(urlPath, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: urlPath,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(bodyText); } catch { /* expected: non-JSON body (e.g. 401 plain text) */ }
        resolve({ status: res.statusCode, json, bodyText });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('GET /api/memda/internal/model-proxy-providers loopback enforcement', () => {
  before(async () => {
    delete process.env.CTM_PROCESS_ROLE;
    TEST_PORT = await pickPortNumber();
    origEnv.MEMDA_PORT = process.env.MEMDA_PORT;
    origEnv.MEMDA_HOST = process.env.MEMDA_HOST;
    origEnv.MEMDA_DATA_DIR = process.env.MEMDA_DATA_DIR;
    origEnv.MEMDA_API_TOKEN = process.env.MEMDA_API_TOKEN;
    origEnv.MEMDA_MCP_AUTO_CONFIG = process.env.MEMDA_MCP_AUTO_CONFIG;
    process.env.MEMDA_PORT = String(TEST_PORT);
    process.env.MEMDA_HOST = '127.0.0.1';
    process.env.MEMDA_DATA_DIR = tmpDir;
    process.env.MEMDA_API_TOKEN = TOKEN;
    process.env.MEMDA_MCP_AUTO_CONFIG = '0';

    brain = require('../brain');
    const { _setBrain } = require('../api-memda');
    try { brain.closeDb(); } catch {}
    brain.initDb(path.join(tmpDir, 'test-brain.db'));
    _setBrain(brain);

    brain.upsertModelProvider({
      id: PROVIDER_ID,
      name: 'Feed Test Provider',
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1',
      apiKeyEncrypted: API_KEY,
      customHeaders: null,
      enabled: true,
      caCertPem: CA_PEM,
    });

    brain.upsertModelProvider({
      id: PORTKEY_PROVIDER_ID,
      name: 'Feed Test Portkey Integration',
      type: 'modal',
      baseUrl: 'https://gw.example/v1',
      apiKeyEncrypted: PORTKEY_API_KEY,
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@modal' }),
      enabled: true,
    });

    brain.upsertModelProvider({
      id: UNROUTABLE_PROVIDER_ID,
      name: 'Feed Test Gateway Credential',
      type: 'portkey_gateway',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'pk-fixture-gateway-key-do-not-log',
      customHeaders: null,
      enabled: true,
    });

    // One enabled deployment row on the modal Portkey provider, so the feed
    // builds real model_deployments for an openai-chat route.
    brain.upsertModelRegistryEntry({
      id: `${PORTKEY_PROVIDER_ID}:vendor/feed-deployment-model`,
      providerId: PORTKEY_PROVIDER_ID,
      modelId: 'vendor/feed-deployment-model',
      displayName: 'Feed Deployment Model',
      capabilities: ['chat', 'tools'],
      maxContextTokens: 100000,
      maxOutputTokens: 4096,
      enabled: true,
    });

    // An anthropic-messages passthrough route (type anthropic =>
    // upstream_apis ['anthropic-messages']) with two Claude rows — one whose
    // matrix is the five-level ladder, one (Opus 4.5) the matrix calls fixed.
    brain.upsertModelProvider({
      id: ANTHROPIC_PROVIDER_ID,
      name: 'Feed Test Anthropic Passthrough',
      type: 'anthropic',
      baseUrl: 'https://int.example/anthropic',
      apiKeyEncrypted: 'sk-ant-fixture-real-looking-key-do-not-log',
      customHeaders: null,
      enabled: true,
    });
    for (const [modelId, displayName] of [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-opus-4-5-20251101', 'Claude Opus 4.5']]) {
      brain.upsertModelRegistryEntry({
        id: `${ANTHROPIC_PROVIDER_ID}:${modelId}`,
        providerId: ANTHROPIC_PROVIDER_ID,
        modelId,
        displayName,
        capabilities: ['chat', 'tools'],
        maxContextTokens: 200000,
        maxOutputTokens: 8192,
        enabled: true,
      });
    }

    for (const harness of ['claude-code', 'codex-cli']) {
      brain.upsertWorkerRouteCapability({
        provider_id: PORTKEY_PROVIDER_ID,
        model_id: 'vendor/feed-fixture-model',
        harness,
        state: 'observed',
        revision: 1,
        expires_at: '2099-01-01T00:00:00.000Z',
        capabilities: {
          generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
          max_output_tokens: 4096, reasoning_field: 'reasoning_content',
          reasoning_replay: harness === 'claude-code' ? 'text' : null,
          count_tokenizer: harness === 'claude-code' ? {
            format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
            template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 1048576, max_messages: 1024,
            max_tools: 64, extra_tokens: 3, parameters: { reasoning_effort: 'high', clear_thinking: true },
          } : null,
          effort_params: null, default_effort: null,
        },
        evidence: { source: 'fixture', observed_at: new Date().toISOString(), artifact_sha256: 'a'.repeat(64) },
      });
    }
    brain.upsertWorkerRouteCapability({
      provider_id: PORTKEY_PROVIDER_ID,
      model_id: 'vendor/feed-expired-quarantine-model',
      harness: 'claude-code',
      state: 'quarantined',
      revision: 3,
      expires_at: '2000-01-01T00:00:00.000Z',
      capabilities: {
        generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
        max_output_tokens: null, reasoning_field: null, reasoning_replay: null,
        count_tokenizer: null, effort_params: null, default_effort: null,
      },
      evidence: { source: 'fixture', checked_at: new Date().toISOString() },
    });

    const { BrainReadPoolClient, getSharedBrainReadPoolClient, setSharedBrainReadPoolClient } = require('../lib/brain-read-pool-client');
    originalFeedReadPool = getSharedBrainReadPoolClient();
    brainReadPool = new BrainReadPoolClient({
      dbPath: path.join(tmpDir, 'test-brain.db'),
      size: 2,
      logger: { log() {}, warn() {}, error() {} },
    });
    await brainReadPool.start();
    setSharedBrainReadPoolClient(brainReadPool);

    const { startServer } = require('../server');
    server = startServer();
    await server.ready;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (brainReadPool) await brainReadPool.close();
    require('../lib/brain-read-pool-client').setSharedBrainReadPoolClient(originalFeedReadPool);
    try { brain.closeDb(); } catch {}
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('a request with no loopback socket and no bearer is rejected by the outer auth gate (401)', () => {
    // memda's outer gate (http/auth.js: isAuthorizedRequest) trusts ANY loopback-socket
    // caller regardless of bearer -- isLocalRequest(req) || requireBearer(req, token) -- so a
    // real request from THIS test process (always 127.0.0.1) can never exercise the
    // "missing bearer" 401 path; only a genuinely non-loopback remote peer can. Exercised
    // directly against the real exported predicate (the same function server.js's request
    // handler calls before ever reaching handleMemdaApi) rather than re-implementing it.
    const { isAuthorizedRequest } = require('../http/auth');
    const fakeReq = { headers: {}, socket: { remoteAddress: '10.0.0.5' } };
    assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/internal/model-proxy-providers', TOKEN), false);
  });

  it('a loopback caller with no bearer and no proof is refused by the leaf itself (the outer gate still admits it)', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers');
    // isLocalRequest bypasses the bearer at the outer gate (pre-existing behavior), so the refusal
    // has to come from the leaf: loopback alone is no longer enough to read stored provider keys.
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { error: 'internal_caller_proof_required' });
    assert.doesNotMatch(res.bodyText, new RegExp(API_KEY));
    assert.doesNotMatch(res.bodyText, /BEGIN CERTIFICATE/);
  });

  it('loopback + bearer + the internal-caller proof -> 200 with the worker-route contract shape (no raw key/header fields)', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const row = (res.json.providers || []).find((p) => p.id === PROVIDER_ID);
    assert.ok(row, `provider ${PROVIDER_ID} missing from ${JSON.stringify(res.json)}`);
    assert.deepEqual(row.upstream_apis, ['openai-chat']);
    assert.equal(row.headers.authorization, `Bearer ${API_KEY}`);
    assert.equal(row.ca_cert_pem, CA_PEM);
    assert.ok(row.base_url.endsWith('/v1'), `base_url should end with /v1, got ${row.base_url}`);
    assert.deepEqual(row.reasoning_params.low, { reasoning_effort: 'low' });
    for (const forbiddenKey of ['api_key_encrypted', 'api_key', 'custom_headers', 'auth_method', 'enabled']) {
      assert.ok(!Object.keys(row).includes(forbiddenKey), `row should not contain ${forbiddenKey}`);
    }
  });

  it('a Portkey integration row projects x-portkey-* headers, not authorization', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const row = (res.json.providers || []).find((p) => p.id === PORTKEY_PROVIDER_ID);
    assert.ok(row, `provider ${PORTKEY_PROVIDER_ID} missing from ${JSON.stringify(res.json)}`);
    assert.equal(row.headers['x-portkey-api-key'], PORTKEY_API_KEY);
    assert.equal(row.headers['x-portkey-provider'], '@modal');
    assert.equal(row.headers.authorization, undefined);
    assert.deepEqual(row.upstream_apis, ['openai-chat']);
    const fixtureCapabilities = row.worker_capabilities.filter((capability) => capability.model_id === 'vendor/feed-fixture-model');
    assert.deepEqual(fixtureCapabilities.map((capability) => capability.harness).sort(), ['claude-code', 'codex-cli']);
    for (const capability of fixtureCapabilities) {
      assert.deepEqual(Object.keys(capability).sort(), [
        'model_id', 'harness', 'state', 'revision', 'expires_at', 'generation_protocol',
        'count_tokens_mode', 'max_output_tokens', 'reasoning_field', 'reasoning_replay', 'count_tokenizer', 'effort_params', 'default_effort',
      ].sort());
      assert.equal(capability.model_id, 'vendor/feed-fixture-model');
      assert.equal(capability.reasoning_replay, capability.harness === 'claude-code' ? 'text' : null);
      assert.equal(capability.count_tokenizer?.max_messages ?? null, capability.harness === 'claude-code' ? 1024 : null);
      assert.equal(Object.hasOwn(capability, 'evidence'), false);
      assert.equal(Object.hasOwn(capability, 'api_key_encrypted'), false);
      assert.equal(JSON.stringify(capability).includes(PORTKEY_API_KEY), false);
    }
  });

  it('keeps an expired quarantined worker capability denied in the route feed', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const row = (res.json.providers || []).find((provider) => provider.id === PORTKEY_PROVIDER_ID);
    const capability = row.worker_capabilities.find((item) => item.model_id === 'vendor/feed-expired-quarantine-model');
    assert.ok(capability, 'the exact quarantined model record remains visible to downstream route validation');
    assert.equal(capability.harness, 'claude-code');
    assert.equal(capability.state, 'quarantined');
    assert.equal(capability.generation_protocol, null);
  });

  it('a modal openai-chat route ships its CLI effort levels on the route and every deployment', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const row = (res.json.providers || []).find((p) => p.id === PORTKEY_PROVIDER_ID);
    assert.ok(row, `provider ${PORTKEY_PROVIDER_ID} missing from ${JSON.stringify(res.json)}`);
    assert.deepEqual(row.upstream_apis, ['openai-chat']);
    assert.deepEqual(row.reasoning_levels, ['low', 'medium', 'xhigh'], 'the route carries its CLI effort levels');
    const deployment = row.model_deployments.find((item) => item.wireModelId === 'vendor/feed-deployment-model');
    assert.ok(deployment, 'the enabled registry row is projected as a deployment');
    assert.deepEqual(deployment.reasoningLevels, ['low', 'medium', 'xhigh'], 'the modal openai-chat deployment carries the route default');
  });

  it('an anthropic-messages route ships the Claude matrix per wire model, [] for Opus 4.5', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const row = (res.json.providers || []).find((p) => p.id === ANTHROPIC_PROVIDER_ID);
    assert.ok(row, `provider ${ANTHROPIC_PROVIDER_ID} missing from ${JSON.stringify(res.json)}`);
    assert.deepEqual(row.upstream_apis, ['anthropic-messages']);
    // The ROUTE-wide value stays the chat-translate fragment subset,
    // which is empty for this wire shape.
    assert.deepEqual(row.reasoning_levels, [], 'the route-wide value stays fragment-derived');
    const levelsByModel = Object.fromEntries((row.model_deployments || []).map((item) => [item.wireModelId, item.reasoningLevels]));
    assert.deepEqual(Object.keys(levelsByModel).sort(), ['claude-opus-4-5-20251101', 'claude-opus-5-5'], 'both enabled registry rows are projected');
    assert.deepEqual(levelsByModel['claude-opus-5-5'], ['low', 'medium', 'high', 'xhigh', 'max'], 'Opus 5.5 carries the Claude CLI ladder');
    assert.deepEqual(levelsByModel['claude-opus-4-5-20251101'], [], 'Opus 4.5 is fixed in the matrix, so it carries no level');
  });

  it('an unroutable (portkey_gateway) row is absent from the feed', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const row = (res.json.providers || []).find((p) => p.id === UNROUTABLE_PROVIDER_ID);
    assert.equal(row, undefined, `unroutable provider ${UNROUTABLE_PROVIDER_ID} should not appear in the feed`);
  });

  it('uses the real shared read pool rather than parent raw provider getters', async () => {
    const originalList = brain.listEnabledProviders;
    const originalKey = brain.getModelProviderWithKey;
    // A settlement, not a wait: the boot gateway resolution
    // (http/model-gateways.js startBootGatewayResolution -> llm/portkey-resolve)
    // is fire-and-forget and reads a gateway row on a later tick, so it must be
    // allowed to settle before the sentinels below are installed. It is
    // otherwise a real read this test never made and must not attribute.
    await require('../llm/portkey-resolve').drainResolutions();
    let rawListCalls = 0;
    let rawKeyCalls = 0;
    brain.listEnabledProviders = () => { rawListCalls += 1; throw new Error('raw list sentinel'); };
    brain.getModelProviderWithKey = () => { rawKeyCalls += 1; throw new Error('raw key sentinel'); };
    try {
      const res = await request('/api/memda/internal/model-proxy-providers', { headers: authHeaders() });
      assert.equal(res.status, 200);
      assert.equal(rawListCalls, 0);
      assert.equal(rawKeyCalls, 0);
    } finally {
      brain.listEnabledProviders = originalList;
      brain.getModelProviderWithKey = originalKey;
    }
  });

  it('a proxy-forwarded request (spoofed x-forwarded-for) -> 403 loopback_only, no keys in the body', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders({ 'x-forwarded-for': '10.0.0.5' }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'loopback_only');
    assert.doesNotMatch(res.bodyText, new RegExp(API_KEY));
    assert.doesNotMatch(res.bodyText, /BEGIN CERTIFICATE/);
  });

  it('a forwarded (RFC 7239) header also trips the loopback_only rejection', async () => {
    const res = await request('/api/memda/internal/model-proxy-providers', {
      headers: authHeaders({ forwarded: 'for=10.0.0.5' }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'loopback_only');
  });

  // The box's own /delegate defaults,
  // so a hub can say whether the route the box's pick names is even reachable. Same loopback-only
  // rule as the provider feed above — and ONLY the two `default:*` rows: a `session:<id>` row is
  // another user's in-flight pick, never part of "what can this box serve".
  it('the delegate-defaults feed answers the two default:* rows over loopback, and never a session row', async () => {
    const store = require('../brain/delegate-model-prefs-store');
    const db = brain.getDb();
    store.putDelegatePref(db, { scope_key: 'default:claude', lane: 'routed', model: 'deepseek-v4p1-flash', route_id: PROVIDER_ID });
    store.putDelegatePref(db, { scope_key: 'default:codex', lane: 'native', model: 'gpt-5.6-sol' });
    store.putDelegatePref(db, { scope_key: 'session:11111111-2222-4333-8444-555555555555', lane: 'routed', model: 'session-only-model', route_id: 'session-only-route' });

    const unproven = await request(INTERNAL_FEED_PATHS.delegateDefaults);
    assert.equal(unproven.status, 403);
    assert.deepEqual(unproven.json, { error: 'internal_caller_proof_required' });

    const res = await request(INTERNAL_FEED_PATHS.delegateDefaults, { headers: authHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(res.json.defaults, [
      { agent: 'claude', lane: 'routed', model: 'deepseek-v4p1-flash', routeId: PROVIDER_ID },
      { agent: 'codex', lane: 'native', model: 'gpt-5.6-sol', routeId: '' },
    ]);
    assert.equal(res.bodyText.includes('session-only-model'), false, 'a session scope is never served');
    assert.equal(res.bodyText.includes('session-only-route'), false);
  });

  it('a proxy-forwarded request to the delegate-defaults feed is 403 loopback_only', async () => {
    const res = await request('/api/memda/internal/delegate-defaults', {
      headers: authHeaders({ 'x-forwarded-for': '10.0.0.5' }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'loopback_only');
    assert.equal(res.bodyText.includes('defaults'), false, 'a refused caller learns nothing about the box');
  });
});

describe('model-proxy provider-feed read ownership', () => {
  const api = require('../api-memda');
  const { handleModelProxyProvidersFeed } = require('../http/model-proxy-providers');
  const { buildWorkerRoute, routeDeploymentConfigRevision, routeReasoningLevelsForRow } = require('../llm/worker-route');
  const readPool = require('../lib/brain-read-pool-client');
  let previousClient;
  let originalListEnabledProviders;
  let originalGetModelProviderWithKey;
  let rawListCalls = 0;
  let rawKeyCalls = 0;
  let previousToken;

  before(async () => {
    previousClient = readPool.getSharedBrainReadPoolClient();
    api._setReadDb(null);
    originalListEnabledProviders = brain.listEnabledProviders;
    originalGetModelProviderWithKey = brain.getModelProviderWithKey;
    // Test isolation, not a wait (no timer, no sleep, no retry). The
    // before's startServer() fires the boot gateway resolution
    // (http/model-gateways.js startBootGatewayResolution -> llm/portkey-resolve);
    // it is fire-and-forget and reaches readGatewayRow -> brain.getModelProviderWithKey
    // on a later tick, i.e. inside this describe's sentinel window, on a read
    // the tests below never made. Awaiting settlement first closes the window at
    // its root instead of relaxing the assertion.
    await require('../llm/portkey-resolve').drainResolutions();
    brain.listEnabledProviders = () => { rawListCalls += 1; throw new Error('raw list getter must not run'); };
    brain.getModelProviderWithKey = () => { rawKeyCalls += 1; throw new Error('raw key getter must not run'); };
    // The loopback-enforcement block above restores the environment it saved, so re-pin the configured service
    // token here: routeMemdaApi hands the leaves no token of their own, exactly as in a real run.
    previousToken = process.env.MEMDA_API_TOKEN;
    process.env.MEMDA_API_TOKEN = TOKEN;
  });

  afterEach(() => {
    assert.equal(rawListCalls, 0, 'parent raw list getter must not run');
    assert.equal(rawKeyCalls, 0, 'parent raw key getter must not run');
    rawListCalls = 0;
    rawKeyCalls = 0;
  });

  after(() => {
    readPool.setSharedBrainReadPoolClient(previousClient);
    brain.listEnabledProviders = originalListEnabledProviders;
    brain.getModelProviderWithKey = originalGetModelProviderWithKey;
    if (previousToken === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = previousToken;
  });

  it('owns asynchronous shared-client reads sequentially and preserves returned name order', async () => {
    const list = deferred();
    const alpha = deferred();
    const beta = deferred();
    const alphaCapabilities = deferred();
    const betaCapabilities = deferred();
    const calls = [];
    readPool.setSharedBrainReadPoolClient({
      brainCall(method, args) {
        calls.push({ method, args });
        if (method === 'listModelProviders') return list.promise;
        if (method === 'listWorkerRouteCapabilities' && args[0]?.provider_id === 'alpha') return alphaCapabilities.promise;
        if (method === 'listWorkerRouteCapabilities' && args[0]?.provider_id === 'beta') return betaCapabilities.promise;
        if (method === 'workerRouteProfileFacts') return Promise.resolve(null);
        if (args[0] === 'alpha') return alpha.promise;
        if (args[0] === 'beta') return beta.promise;
        throw new Error(`unexpected shared-client read: ${method}`);
      },
    });

    const response = feedResponse();
    const handled = api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers'));
    assert.equal(handled, true);
    assert.deepEqual(calls, [{ method: 'listModelProviders', args: [] }]);
    assert.equal(response.writes.length, 0, 'the owner must not reply before the list read settles');

    list.resolve([
      { id: 'alpha', name: 'Alpha', enabled: 1 },
      { id: 'disabled', name: 'Disabled', enabled: 0 },
      { id: 'beta', name: 'Beta', enabled: 1 },
    ]);
    await nextTurn();
    assert.deepEqual(calls, [
      { method: 'listModelProviders', args: [] },
      { method: 'getModelProviderWithKey', args: ['alpha'] },
    ]);
    assert.equal(response.writes.length, 0, 'the owner must not reply while a key read is in flight');

    const alphaRow = { id: 'alpha', name: 'Alpha', type: 'openai-compatible', base_url: 'https://alpha.example', api_key_encrypted: 'alpha-fixture-key', custom_headers: JSON.stringify({ 'x-alpha': 'one' }), ca_cert_pem: 'fixture-ca', max_output_tokens: 1234, reasoning_field: 'reasoning_effort', reasoning_effort_default: 'medium', enabled: 1 };
    alpha.resolve(alphaRow);
    await nextTurn();
    assert.deepEqual(calls, [
      { method: 'listModelProviders', args: [] },
      { method: 'getModelProviderWithKey', args: ['alpha'] },
      { method: 'listWorkerRouteCapabilities', args: [{ provider_id: 'alpha' }] },
    ], 'the alpha capability read must finish before the beta key read');

    const alphaCapabilityRows = [{
      provider_id: 'alpha', model_id: 'vendor/alpha-model', harness: 'codex-cli', state: 'observed',
      revision: 1, expires_at: '2099-01-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'local-estimate', max_output_tokens: 321, reasoning_field: 'reasoning_content',
      reasoning_replay: 'text', effort_params: null, evidence: { api_key_encrypted: 'capability-private-sentinel' },
    }];
    alphaCapabilities.resolve(alphaCapabilityRows);
    await nextTurn();
    assert.deepEqual(calls, [
      { method: 'listModelProviders', args: [] },
      { method: 'getModelProviderWithKey', args: ['alpha'] },
      { method: 'listWorkerRouteCapabilities', args: [{ provider_id: 'alpha' }] },
      { method: 'workerRouteProfileFacts', args: ['alpha', 'openai-chat', routeDeploymentConfigRevision({ row: alphaRow, capabilityRows: alphaCapabilityRows }), { routeReasoningLevels: routeReasoningLevelsForRow(alphaRow) }] },
      { method: 'getModelProviderWithKey', args: ['beta'] },
    ], 'only one key read may be in flight');

    const betaRow = { id: 'beta', name: 'Beta', type: 'openai-compatible', base_url: 'https://beta.example', api_key_encrypted: 'beta-fixture-key', enabled: 1 };
    beta.resolve(betaRow);
    await nextTurn();
    assert.deepEqual(calls, [
      { method: 'listModelProviders', args: [] },
      { method: 'getModelProviderWithKey', args: ['alpha'] },
      { method: 'listWorkerRouteCapabilities', args: [{ provider_id: 'alpha' }] },
      { method: 'workerRouteProfileFacts', args: ['alpha', 'openai-chat', routeDeploymentConfigRevision({ row: alphaRow, capabilityRows: alphaCapabilityRows }), { routeReasoningLevels: routeReasoningLevelsForRow(alphaRow) }] },
      { method: 'getModelProviderWithKey', args: ['beta'] },
      { method: 'listWorkerRouteCapabilities', args: [{ provider_id: 'beta' }] },
    ]);
    betaCapabilities.resolve([]);
    await nextTurn();
    assert.deepEqual(calls.at(-1), { method: 'workerRouteProfileFacts', args: ['beta', 'openai-chat', routeDeploymentConfigRevision({ row: betaRow, capabilityRows: [] }), { routeReasoningLevels: routeReasoningLevelsForRow(betaRow) }] });
    await waitForFeedEnd(response);
    assert.equal(response.writes.length, 1);
    assert.equal(response.writes[0].status, 200);
    assert.deepEqual(JSON.parse(response.body).providers, [
      buildWorkerRoute(alphaRow, { includeSecrets: true, capabilityRows: alphaCapabilityRows, profileFacts: null }),
      buildWorkerRoute(betaRow, { includeSecrets: true, capabilityRows: [] }),
    ]);
    const [projected] = JSON.parse(response.body).providers;
    assert.deepEqual(projected.execution_profiles, {});
    assert.deepEqual(projected.max_output_tokens_facts, {});
    assert.equal(projected.ca_cert_pem, 'fixture-ca');
    assert.equal(projected.headers['x-alpha'], 'one');
    assert.equal(projected.max_output_tokens, 1234);
    assert.equal(projected.reasoning_field, 'reasoning_effort');
    assert.equal(projected.reasoning_effort_default, 'medium');
    assert.deepEqual(projected.worker_capabilities, [{
      model_id: 'vendor/alpha-model', harness: 'codex-cli', state: 'observed', revision: 1,
      expires_at: '2099-01-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'local-estimate', max_output_tokens: 321, reasoning_field: 'reasoning_content', reasoning_replay: 'text',
      count_tokenizer: null, effort_params: null,
      default_effort: null,
    }]);
    assert.equal(JSON.stringify(projected.worker_capabilities).includes('capability-private-sentinel'), false);
  });

  it('returns an exact empty feed and omits missing key rows', async () => {
    for (const rows of [[], [{ id: 'missing', enabled: 1 }, { id: 'disabled', enabled: 0 }, { id: 'valid', enabled: 1 }]]) {
      const calls = [];
      readPool.setSharedBrainReadPoolClient({
        brainCall(method, args) {
          calls.push([method, args]);
          if (method === 'listModelProviders') return Promise.resolve(rows);
          if (method === 'listWorkerRouteCapabilities' || method === 'workerRouteProfileFacts') return Promise.resolve(method === 'workerRouteProfileFacts' ? null : []);
          return Promise.resolve(args[0] === 'valid'
            ? { id: 'valid', type: 'openai-compatible', base_url: 'https://valid', api_key_encrypted: 'key' }
            : null);
        },
      });
      const response = feedResponse();
      api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers'));
      await waitForFeedEnd(response);
      const body = JSON.parse(response.body);
      if (!rows.length) {
        assert.deepEqual(body, { providers: [] });
      } else {
        assert.deepEqual(body.providers.map((row) => row.id), ['valid']);
        assert.ok(!calls.some(([, args]) => args[0] === 'disabled'));
      }
    }
  });

  it('contains a rejected shared-client read in one credential-safe error response', async () => {
    readPool.setSharedBrainReadPoolClient({
      brainCall() { return Promise.reject(new Error('sensitive fixture key must not escape')); },
    });
    const response = feedResponse();
    assert.equal(api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    await waitForFeedEnd(response);
    assert.equal(response.writes.length, 1);
    assert.equal(response.writes[0].status, 500);
    assert.deepEqual(JSON.parse(response.body), { error: 'Failed to list providers' });
    assert.doesNotMatch(response.body, /sensitive fixture key/);
  });

  it('contains a rejected key read in one credential-safe error response', async () => {
    readPool.setSharedBrainReadPoolClient({
      brainCall(method) {
        if (method === 'listModelProviders') return Promise.resolve([{ id: 'alpha', enabled: 1 }]);
        return Promise.reject(new Error('sensitive key-read fixture must not escape'));
      },
    });
    const response = feedResponse();
    assert.equal(api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    await waitForFeedEnd(response);
    assert.equal(response.writes.length, 1);
    assert.equal(response.writes[0].status, 500);
    assert.deepEqual(JSON.parse(response.body), { error: 'Failed to list providers' });
    assert.doesNotMatch(response.body, /sensitive key-read fixture/);
  });

  it('reports constant-only errors for rejected reads', async () => {
    const sink = require('../lib/error-sink');
    const original = sink.report;
    const reports = [];
    const injectedErrors = [];
    sink.report = (...args) => reports.push(args);
    try {
      for (const key of [false, true]) {
        const injected = new Error('injected-secret');
        injectedErrors.push(injected);
        readPool.setSharedBrainReadPoolClient({
          brainCall(method) {
            return method === 'listModelProviders' && key
              ? Promise.resolve([{ id: 'x', enabled: 1 }])
              : Promise.reject(injected);
          },
        });
        const response = feedResponse();
        api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers'));
        await waitForFeedEnd(response);
      }
      assert.equal(reports.length, 2);
      for (const [index, report] of reports.entries()) {
        const [source, operation, error] = report;
        assert.equal(source, 'api-memda');
        assert.equal(operation, 'model_proxy_provider_feed');
        assert.ok(error instanceof Error);
        assert.notEqual(error, injectedErrors[index]);
        assert.equal(error.message, 'Provider feed failed');
        assert.equal(error.cause, undefined);
        assert.equal(error.code, undefined);
        assert.doesNotMatch(error.message, /injected-secret/);
        assert.doesNotMatch(error.stack || '', /injected-secret/);
        assert.doesNotMatch(String(error.cause || ''), /injected-secret/);
      }
    } finally {
      sink.report = original;
    }
  });

  it('fails closed when the shared read client is unavailable', async () => {
    readPool.setSharedBrainReadPoolClient(null);
    const response = feedResponse();
    assert.equal(api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    await waitForFeedEnd(response);
    assert.equal(response.writes.length, 1);
    assert.equal(response.writes[0].status, 503);
    assert.deepEqual(JSON.parse(response.body), { error: 'Failed to list providers' });
  });

  it('does not begin another read or reply after the response closes during the list read', async () => {
    const list = deferred();
    const calls = [];
    readPool.setSharedBrainReadPoolClient({
      brainCall(method, args) {
        calls.push({ method, args });
        return list.promise;
      },
    });
    const response = feedResponse();
    assert.equal(api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    response.emit('close');
    list.resolve([{ id: 'alpha', enabled: 1 }]);
    await nextTurn();
    assert.deepEqual(calls, [{ method: 'listModelProviders', args: [] }]);
    assert.equal(response.writes.length, 0);
  });

  it('does not begin another read or reply after the response closes during a key read', async () => {
    const key = deferred();
    const calls = [];
    readPool.setSharedBrainReadPoolClient({
      brainCall(method, args) {
        calls.push({ method, args });
        if (method === 'listModelProviders') return Promise.resolve([{ id: 'alpha', enabled: 1 }, { id: 'beta', enabled: 1 }]);
        return key.promise;
      },
    });
    const response = feedResponse();
    assert.equal(api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    await nextTurn();
    response.emit('close');
    key.resolve({ id: 'alpha', type: 'openai-compatible', base_url: 'https://alpha.example', api_key_encrypted: 'fixture' });
    await nextTurn();
    assert.deepEqual(calls, [
      { method: 'listModelProviders', args: [] },
      { method: 'getModelProviderWithKey', args: ['alpha'] },
    ]);
    assert.equal(response.writes.length, 0);
  });

  it('keeps a normal incoming request close distinct from a closed response', async () => {
    const response = feedResponse();
    readPool.setSharedBrainReadPoolClient({
      brainCall(method, args) {
        if (method === 'listModelProviders') return Promise.resolve([]);
        throw new Error(`unexpected key read: ${args[0]}`);
      },
    });
    const request = feedRequest();
    assert.equal(api.routeMemdaApi(request, response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    request.emit('close');
    await waitForFeedEnd(response);
    assert.equal(response.writes.length, 1);
    assert.equal(response.writes[0].status, 200);
  });

  it('returns false synchronously for a non-Memda route', () => {
    readPool.setSharedBrainReadPoolClient({ brainCall() { throw new Error('must not read'); } });
    assert.equal(api.routeMemdaApi(feedRequest(), feedResponse(), new URL('http://localhost/not-memda')), false);
  });

  // The delegate-defaults leaf, dispatched
  // from routeMemdaApi beside the provider feed. Its guards mirror the feed's exactly, and its
  // failure reply is a CONSTANT — a DB error must not become a readable message or a leaked row.
  it('the delegate-defaults leaf fails closed for a missing predicate and an unavailable brain', () => {
    const { handleDelegateDefaultsFeed } = require('../http/model-proxy-providers');
    for (const [isLoopbackRequest, brainAvailable, status] of [[undefined, true, 403], [() => true, false, 503]]) {
      let reads = 0;
      const response = feedResponse();
      assert.equal(handleDelegateDefaultsFeed(feedRequest(), response, new URL('http://localhost/api/memda/internal/delegate-defaults'), {
        isLoopbackRequest, brainAvailable, readDefaults() { reads += 1; return []; }, errorStatus() { return 500; },
      }), true);
      assert.equal(reads, 0);
      assert.equal(response.writes.length, 1);
      assert.equal(response.writes[0].status, status);
    }
  });

  it('the delegate-defaults leaf answers ok:true with the read rows, a constant 500 on a throw, [] on a non-array', () => {
    const { handleDelegateDefaultsFeed } = require('../http/model-proxy-providers');
    const path = new URL('http://localhost/api/memda/internal/delegate-defaults');
    const send = (readDefaults) => {
      const response = feedResponse();
      assert.equal(handleDelegateDefaultsFeed(feedRequest(), response, path, {
        isLoopbackRequest: () => true, brainAvailable: true, readDefaults, errorStatus: () => 500,
      }), true);
      return { status: response.writes[0]?.status, body: response.body };
    };

    const ok = send(() => [{ agent: 'claude', lane: 'routed', model: 'm', routeId: 'r' }]);
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { ok: true, defaults: [{ agent: 'claude', lane: 'routed', model: 'm', routeId: 'r' }] });

    const empty = send(() => null);
    assert.equal(empty.status, 200);
    assert.deepEqual(JSON.parse(empty.body), { ok: true, defaults: [] }, 'a non-array read is "no defaults", never a 500');

    const failed = send(() => { throw new Error('sensitive fixture row must not escape'); });
    assert.equal(failed.status, 500);
    assert.deepEqual(JSON.parse(failed.body), { error: 'Failed to read delegate defaults' });
    assert.doesNotMatch(failed.body, /sensitive fixture/);

    // …and it claims nothing outside its own path and method.
    const notHandled = feedResponse();
    assert.equal(handleDelegateDefaultsFeed(feedRequest(), notHandled, new URL('http://localhost/api/memda/internal/model-proxy-providers'), {
      isLoopbackRequest: () => true, brainAvailable: true, readDefaults: () => [],
    }), false);
    const post = feedRequest();
    post.method = 'POST';
    assert.equal(handleDelegateDefaultsFeed(post, feedResponse(), path, {
      isLoopbackRequest: () => true, brainAvailable: true, readDefaults: () => [],
    }), false);
  });

  it('routeMemdaApi refuses a forwarded delegate-defaults caller before reading the brain', () => {
    const response = feedResponse();
    const request = feedRequest({ headers: { 'x-forwarded-for': '10.0.0.5' } });
    assert.equal(api.routeMemdaApi(request, response, new URL('http://localhost/api/memda/internal/delegate-defaults')), true);
    assert.equal(response.writes.length, 1);
    assert.equal(response.writes[0].status, 403);
    // A loopback TCP peer with a forwarding marker is exactly the "behind a
    // proxy" case, so the refusal keeps its 403 and its error code and gains the refusal notice.
    assert.deepEqual(JSON.parse(response.body), {
      error: 'loopback_only',
      hint: 'proxy_forwarding_headers',
      message: "This request reached CTM through a proxy. Add localhost and 127.0.0.1 to your proxy client's bypass list.",
    });
  });

  it('rejects non-loopback requests before reading the shared client', () => {
    let reads = 0;
    readPool.setSharedBrainReadPoolClient({ brainCall() { reads += 1; return Promise.resolve([]); } });
    const response = feedResponse();
    const request = feedRequest({ headers: { 'x-forwarded-for': '10.0.0.5' } });
    assert.equal(api.routeMemdaApi(request, response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    assert.equal(response.writes[0].status, 403);
    assert.equal(reads, 0);
  });

  it('direct leaf fails closed for missing predicate and unavailable brain without reads', () => {
    for (const [isLoopbackRequest, brainAvailable, status] of [[undefined, true, 403], [() => true, false, 503]]) {
      let reads = 0;
      const response = feedResponse();
      assert.equal(handleModelProxyProvidersFeed(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers'), { isLoopbackRequest, brainAvailable, readBrain() { reads += 1; }, errorStatus() { return 500; } }), true);
      assert.equal(reads, 0); assert.equal(response.writes.length, 1); assert.equal(response.writes[0].status, status);
    }
  });

  it('direct leaf suppresses auth and brain guards on closed responses', () => {
    for (const options of [{ headersSent: true }, { writableEnded: true }]) for (const [predicate, available] of [[undefined, true], [() => true, false]]) {
      let reads = 0; const response = feedResponse(options);
      handleModelProxyProvidersFeed(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers'), { isLoopbackRequest: predicate, brainAvailable: available, readBrain() { reads += 1; }, errorStatus() { return 500; } });
      assert.equal(reads, 0); assert.equal(response.writes.length, 0);
    }
  });

  it('does not write to an already-ended or headers-sent response', () => {
    for (const response of [feedResponse({ writableEnded: true }), feedResponse({ headersSent: true })]) {
      readPool.setSharedBrainReadPoolClient({ brainCall() { throw new Error('must not read'); } });
      assert.equal(api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
      assert.equal(response.writes.length, 0);
    }
  });

  for (const [name, reject, options] of [
    ['success head', false, { throwOnHead: true }],
    ['success end', false, { throwOnEnd: true }],
    ['error head', true, { throwOnHead: true }],
    ['error end', true, { throwOnEnd: true }],
  ]) it(`contains ${name} write failure without a second send`, async () => {
    readPool.setSharedBrainReadPoolClient({
      brainCall() {
        return reject ? Promise.reject(new Error('secret')) : Promise.resolve([]);
      },
    });
    const response = feedResponse(options);
    assert.equal(api.routeMemdaApi(feedRequest(), response, new URL('http://localhost/api/memda/internal/model-proxy-providers')), true);
    await nextTurn();
    assert.equal(response.headAttempts, 1);
    assert.ok(response.endAttempts <= 1);
    assert.equal(response.listenerCount('close'), 0);
  });
});

describe('provider export leaf', () => {
  const EXPORT_PATH = '/api/memda/internal/provider-export';
  // This block drives the leaf directly, so it supplies the token the way a real run does (the
  // loopback-enforcement block above restores the environment it saved) — the proof header alone proves nothing
  // without a configured token to prove against.
  let previousToken;
  before(() => { previousToken = process.env.MEMDA_API_TOKEN; process.env.MEMDA_API_TOKEN = TOKEN; });
  after(() => {
    if (previousToken === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = previousToken;
  });
  const FAKE_KEY = 'sk-fixture-export-key-do-not-log';
  const brainRow = () => ({
    id: 'corporate-gw',
    name: 'Corporate gateway',
    type: 'openai',
    base_url: 'https://gw.corp.test/v1',
    auth_method: 'api_key',
    api_key_encrypted: FAKE_KEY,
    enabled: 1,
    max_output_tokens: 8192,
    reasoning_field: 'reasoning_effort',
    reasoning_effort_default: 'medium',
    ca_cert_pem: CA_PEM,
    // Columns the export must NOT carry: nothing here is accepted by the raw upsert, so forwarding
    // it would put a column in the box's table that the hub never reviewed.
    custom_headers: JSON.stringify({ 'x-secret': 'fixture-header-secret' }),
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-02 00:00:00',
    usage_tokens: 12345,
    health: 'degraded',
    api_key_rotated_at: '2026-01-03 00:00:00',
  });

  /**
   * Drive the leaf directly, the way the delegate-defaults tests above do. A `guard` object is passed
   * through verbatim, so `{ isLoopbackRequest: undefined }` can spell "this call site has no
   * predicate" — an omitted top-level key would instead take this helper's permissive default.
   */
  async function exportOnce({ id = 'corporate-gw', guard, readBrain } = {}) {
    const { handleProviderExport } = require('../http/model-proxy-providers');
    const response = feedResponse();
    const reads = [];
    const handled = handleProviderExport(feedRequest(), response, new URL(`http://localhost${EXPORT_PATH}?id=${id}`), {
      ...(guard || { isLoopbackRequest: () => true, brainAvailable: true }),
      readBrain: readBrain || (async (method, args) => { reads.push({ method, args }); return brainRow(); }),
      errorStatus: () => 500,
    });
    await waitForFeedEnd(response);
    return { handled, response, reads, status: response.writes[0] && response.writes[0].status };
  }

  it('answers one allowlisted row over loopback — id, the plain columns, and the key under the import name', async () => {
    const { handled, status, response, reads } = await exportOnce();
    assert.equal(handled, true);
    assert.equal(status, 200);
    const body = JSON.parse(response.body);
    assert.deepEqual(body, {
      ok: true,
      row: {
        id: 'corporate-gw',
        name: 'Corporate gateway',
        type: 'openai',
        base_url: 'https://gw.corp.test/v1',
        auth_method: 'api_key',
        api_key: FAKE_KEY,
        enabled: true,
        max_output_tokens: 8192,
        reasoning_field: 'reasoning_effort',
        reasoning_effort_default: 'medium',
        ca_cert_pem: CA_PEM,
      },
    });
    // The allowlist is the contract: an extra field here is a field the box would write unvetted.
    assert.deepEqual(Object.keys(body.row).sort(), [
      'api_key', 'auth_method', 'base_url', 'ca_cert_pem', 'enabled', 'id',
      'max_output_tokens', 'name', 'reasoning_effort_default', 'reasoning_field', 'type',
    ]);
    assert.equal(response.body.includes('fixture-header-secret'), false, 'custom headers never leave');
    assert.equal(response.body.includes('usage_tokens'), false);
    assert.equal(response.body.includes('health'), false);
    assert.equal(response.body.includes('api_key_rotated_at'), false);
    assert.equal(response.body.includes('2026-01-01'), false, 'no created_at/updated_at');
    assert.deepEqual(reads, [{ method: 'getModelProviderWithKey', args: ['corporate-gw'] }], 'exactly one brain read, for the requested id');
  });

  it('fails closed: no loopback predicate and an unavailable brain are constant refusals with no row', async () => {
    for (const [guard, status, error] of [
      [{ isLoopbackRequest: undefined, brainAvailable: true }, 403, 'loopback_only'],
      [{ isLoopbackRequest: () => false, brainAvailable: true }, 403, 'loopback_only'],
      [{ isLoopbackRequest: () => true, brainAvailable: false }, 503, 'Brain not available'],
    ]) {
      let reads = 0;
      const { status: got, response } = await exportOnce({
        guard, readBrain: async () => { reads += 1; return brainRow(); },
      });
      assert.equal(reads, 0, 'a refused caller never reaches the brain');
      assert.equal(got, status);
      assert.deepEqual(JSON.parse(response.body), { error });
      assert.equal(response.body.includes(FAKE_KEY), false);
    }
  });

  it('is 404 for an unknown id and never echoes the request or the row', async () => {
    const missing = await exportOnce({ readBrain: async () => null });
    assert.equal(missing.status, 404);
    assert.deepEqual(JSON.parse(missing.response.body), { error: 'Provider not found' });

    // A blank/oversized id cannot name a row, so it is the same 404 — and the brain is never asked.
    for (const id of ['', 'x'.repeat(201)]) {
      const blank = await exportOnce({ id });
      assert.equal(blank.status, 404);
      assert.deepEqual(blank.reads, [], 'an unnamed id never reaches the brain');
      assert.equal(blank.response.body.includes('x'.repeat(201)), false, 'and the id is not echoed back');
    }
  });

  it('a brain read failure is a constant 500 — never the error text, never a partial row', async () => {
    const { status, response } = await exportOnce({
      readBrain: async () => { throw new Error(`fixture failure for ${FAKE_KEY}`); },
    });
    assert.equal(status, 500);
    assert.deepEqual(JSON.parse(response.body), { error: 'Failed to read provider' });
    assert.equal(response.body.includes(FAKE_KEY), false);
    assert.equal(response.body.includes('fixture failure'), false);
  });

  it('claims only its own path and method, and routeMemdaApi applies the loopback guard', async () => {
    const { handleProviderExport } = require('../http/model-proxy-providers');
    const path = new URL(`http://localhost${EXPORT_PATH}`);
    assert.equal(handleProviderExport(feedRequest(), feedResponse(), new URL('http://localhost/api/memda/internal/delegate-defaults'), {
      isLoopbackRequest: () => true, brainAvailable: true, readBrain: async () => brainRow(),
    }), false);
    const post = feedRequest();
    post.method = 'POST';
    assert.equal(handleProviderExport(post, feedResponse(), path, {
      isLoopbackRequest: () => true, brainAvailable: true, readBrain: async () => brainRow(),
    }), false);
    // …and the dispatch site refuses a forwarded caller before any brain read, exactly like the feed.
    const api = require('../api-memda');
    const readPool = require('../lib/brain-read-pool-client');
    const previousClient = readPool.getSharedBrainReadPoolClient();
    readPool.setSharedBrainReadPoolClient({ brainCall() { throw new Error('must not read'); } });
    try {
      const response = feedResponse();
      const request = feedRequest({ headers: { 'x-forwarded-for': '10.0.0.5' } });
      assert.equal(api.routeMemdaApi(request, response, path), true);
      assert.equal(response.writes.length, 1);
      assert.equal(response.writes[0].status, 403);
      // The same refusal notice as the delegate-defaults dispatch site — the
      // status and the error code are unmoved; only the explanation is added.
      assert.deepEqual(JSON.parse(response.body), {
        error: 'loopback_only',
        hint: 'proxy_forwarding_headers',
        message: "This request reached CTM through a proxy. Add localhost and 127.0.0.1 to your proxy client's bypass list.",
      });
    } finally {
      readPool.setSharedBrainReadPoolClient(previousClient);
    }
  });
});
