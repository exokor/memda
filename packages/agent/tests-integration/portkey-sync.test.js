'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { portkeyIntegrationRowId, portkeySlugFromRow } = require('../llm/portkey');
const {
  normalizePortkeyProviderType,
  listPortkeyModelsForIntegration,
  discoverPortkeyIntegrations,
  listPortkeyCatalogModels,
  enrichPricing,
  upsertLiveModels,
  syncPortkeyGateways,
  setResolutionStarter,
  _setRetrySleepForTest,
} = require('../llm/portkey-sync');

async function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-portkey-sync-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    await fn();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedGatewayRow({ id, baseUrl, apiKeyEncrypted, metadata }) {
  brain.upsertModelProvider({
    id,
    name: `Portkey Gateway (${id})`,
    type: 'portkey_gateway',
    baseUrl,
    apiKeyEncrypted,
    customHeaders: metadata ? JSON.stringify({ 'x-portkey-metadata': metadata }) : null,
    enabled: 1,
  });
}

// Simulates the state migration 62 leaves behind on disk: an
// integration row already converted in place under its OLD live-route id,
// with the kv metadata sync now reads to recognize it as "the row for this
// gateway + slug". Sync must reuse this row rather than creating
// a new portkey-int-<gw>-<slug> row under it.
function seedExistingIntegrationRow({ id, gatewayId, slug, type, baseUrl, apiKeyEncrypted, createdAt }) {
  brain.upsertModelProvider({
    id,
    name: `${type} via gateway`,
    type,
    baseUrl,
    apiKeyEncrypted,
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${id}`, JSON.stringify({ gateway_id: gatewayId, slug, created_at: createdAt || '2026-01-01T00:00:00.000Z' }));
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

// A response carrying headers (Retry-After) — sync honours a small integer
// seconds value instead of the fixed backoff.
function jsonResponseWithHeaders(status, body, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() in lower ? lower[name.toLowerCase()] : null) },
    async json() { return body; },
  };
}

// Fetch that simulates a transport timeout the way undici surfaces it —
// the call throws before any response exists (status 0 in fetchJsonOrError).
function timeoutError(message = 'The operation was aborted due to timeout') {
  return Object.assign(new Error(message), { name: 'TimeoutError' });
}

// A no-op pricing response — every full-sync test now triggers enrichPricing
// once per distinct vendor type, so any fetchFn stub that walks the
// full syncPortkeyGateways path needs a handler for configs.portkey.ai or it
// hits that test's "unexpected request" fail-closed branch.
function isPricingUrl(url) {
  return new URL(url).hostname === 'configs.portkey.ai';
}

// Records a shared, monotonic event log across both the brain's write
// methods and the fetchFn — used to prove pricing enrichment's request
// happens strictly AFTER the last registry write for that gateway:
// "during route creation" is an ordering constraint, not an absence one).
function withWriteSequence(realBrain) {
  const events = [];
  const wrapped = Object.create(realBrain);
  for (const method of ['upsertModelProvider', 'upsertModelRegistryEntry', 'disableModelRegistryEntry']) {
    wrapped[method] = (...args) => {
      events.push({ type: 'write', method });
      return realBrain[method](...args);
    };
  }
  return { brain: wrapped, events };
}

// The 13-provider control-plane shape: two OpenAI
// integrations, two Anthropic, four Vertex AI, two Bedrock, two Fireworks AI,
// one Modal — all `status: 'active'`.
const CONTROL_PLANE_PROVIDERS = [
  { slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI Marketplace', status: 'active', integration_id: 'int-1', workspace_id: 'ws-1' },
  { slug: 'openai-marketpl-0970ea', provider: 'openai', name: 'OpenAI Marketplace 2', status: 'active', integration_id: 'int-2', workspace_id: 'ws-1' },
  { slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active', integration_id: 'int-3', workspace_id: 'ws-1' },
  { slug: 'anthropic-api-k-0222b5', provider: 'anthropic', name: 'Anthropic 2', status: 'active', integration_id: 'int-4', workspace_id: 'ws-1' },
  { slug: 'vertex-ai-1', provider: 'vertex-ai', name: 'Vertex AI 1', status: 'active', integration_id: 'int-5', workspace_id: 'ws-1' },
  { slug: 'vertex-ai-2', provider: 'vertex-ai', name: 'Vertex AI 2', status: 'active', integration_id: 'int-6', workspace_id: 'ws-1' },
  { slug: 'vertex-ai-3', provider: 'vertex-ai', name: 'Vertex AI 3', status: 'active', integration_id: 'int-7', workspace_id: 'ws-1' },
  { slug: 'vertex-ai-4', provider: 'vertex-ai', name: 'Vertex AI 4', status: 'active', integration_id: 'int-8', workspace_id: 'ws-1' },
  { slug: 'bedrock-1', provider: 'bedrock', name: 'Bedrock 1', status: 'active', integration_id: 'int-9', workspace_id: 'ws-1' },
  { slug: 'bedrock-2', provider: 'bedrock', name: 'Bedrock 2', status: 'active', integration_id: 'int-10', workspace_id: 'ws-1' },
  { slug: 'fireworks-ai-1', provider: 'fireworks-ai', name: 'Fireworks AI 1', status: 'active', integration_id: 'int-11', workspace_id: 'ws-1' },
  { slug: 'fireworks-ai-2', provider: 'fireworks-ai', name: 'Fireworks AI 2', status: 'active', integration_id: 'int-12', workspace_id: 'ws-1' },
  { slug: 'modal-1', provider: 'modal', name: 'Modal', status: 'active', integration_id: 'int-13', workspace_id: 'ws-1' },
];

function discoveryHandler(providers = CONTROL_PLANE_PROVIDERS) {
  return (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/v1/providers');
    assert.equal(parsed.searchParams.get('current_page'), '0');
    assert.equal(parsed.searchParams.get('page_size'), '50');
    return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
  };
}

test('discoverPortkeyIntegrations pages the control plane and returns the 13-provider control-plane shape', async () => {
  const requests = [];
  const result = await discoverPortkeyIntegrations({
    apiKey: 'wk-key',
    controlPlaneUrl: 'https://api.portkey.ai/v1',
    fetchFn: async (url, options) => {
      requests.push({ url: url.toString(), headers: options.headers });
      return discoveryHandler()(url);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.providers.length, 13);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers['x-portkey-api-key'], 'wk-key');
  assert.equal(requests[0].headers['x-portkey-virtual-key'], undefined);
});

test('control-plane discovery creates 13 integration rows and the data-plane catalog pages by offset until total', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://data-plane.example.com/v1', apiKeyEncrypted: 'wk-key' });
    const { brain: sequencedBrain, events } = withWriteSequence(brain);

    const catalogPage1 = Array.from({ length: 500 }, (_, i) => ({ id: `@openai-marketplace/model-${i}`, slug: 'openai-marketplace', canonical_slug: `model-${i}` }));
    const catalogPage2 = Array.from({ length: 200 }, (_, i) => ({ id: `@anthropic/claude-${i}`, slug: 'anthropic', canonical_slug: `claude-${i}` }));

    const requests = [];
    const result = await syncPortkeyGateways({
      brainApi: sequencedBrain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        requests.push({ url: url.toString(), headers: options.headers });
        if (parsed.pathname === '/v1/providers') return discoveryHandler()(url);
        if (parsed.pathname === '/v1/models') {
          const offset = Number(parsed.searchParams.get('offset'));
          assert.equal(options.headers['x-portkey-fetch-integrated-models'], 'true');
          if (offset === 0) return jsonResponse(200, { object: 'list', total: 700, data: catalogPage1 });
          if (offset === 500) return jsonResponse(200, { object: 'list', total: 700, data: catalogPage2 });
        }
        if (isPricingUrl(url)) {
          events.push({ type: 'fetch', url: url.toString() });
          return jsonResponse(200, {});
        }
        assert.fail(`unexpected request during route creation: ${url}`);
      },
    });

    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 0);
    // 1 discovery page + 2 catalog pages + one pricing.json per distinct
    // vendor type among the 13 rows (openai, anthropic, vertex-ai, bedrock,
    // fireworks-ai, modal — 6). No raw.githubusercontent.com ever.
    assert.equal(requests.length, 3 + 6);
    const pricingRequests = requests.filter((r) => r.url.includes('configs.portkey.ai'));
    assert.equal(pricingRequests.length, 6);
    assert.ok(!requests.some((r) => r.url.includes('raw.githubusercontent.com')));

    // Every pricing request happens strictly after the last
    // registry/route write — "during route creation" is an ordering
    // constraint, not a blanket absence of configs.portkey.ai traffic.
    const lastWriteIndex = events.reduce((max, event, i) => (event.type === 'write' ? i : max), -1);
    const firstPricingFetchIndex = events.findIndex((event) => event.type === 'fetch');
    assert.ok(lastWriteIndex >= 0, 'expected at least one brain write');
    assert.ok(firstPricingFetchIndex > lastWriteIndex, 'pricing fetch must come after the last brain write');

    for (const provider of CONTROL_PLANE_PROVIDERS) {
      const rowId = portkeyIntegrationRowId('portkey-gateway-prod', provider.slug);
      const row = brain.getModelProviderWithKey(rowId);
      assert.ok(row, `expected integration row for ${provider.slug}`);
      assert.equal(row.type, normalizePortkeyProviderType(provider.provider));
      const headers = JSON.parse(row.custom_headers);
      assert.deepEqual(headers, { 'x-portkey-provider': `@${provider.slug}` });
    }

    const openaiRows = brain.listModelsByProvider(portkeyIntegrationRowId('portkey-gateway-prod', 'openai-marketplace'));
    assert.equal(openaiRows.length, 500);
    assert.equal(openaiRows[0].source, 'portkey');
    assert.equal(openaiRows[0].verification_status, 'live');
    assert.equal(openaiRows[0].gateway_type, 'portkey');

    const anthropicRows = brain.listModelsByProvider(portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic'));
    assert.equal(anthropicRows.length, 200);
  });
});

test('a pricing-host 500 leaves rows intact and records exactly one warning', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic');

    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' }] });
        }
        if (parsed.pathname === '/v1/models') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@anthropic/claude-opus-4-1' }] });
        }
        if (isPricingUrl(url)) return jsonResponse(500, { error: 'pricing service unavailable' });
        assert.fail(`unexpected request: ${url}`);
      },
    });

    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 1);
    assert.equal(result.warnings[0].scope, 'pricing');
    assert.equal(result.warnings[0].provider_type, 'anthropic');

    const rows = brain.listModelsByProvider(rowId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model_id, 'claude-opus-4-1');
    assert.equal(rows[0].enabled, 1);
    assert.equal(rows[0].cost_per_1m_input, null);
  });
});

test('the typesafe integration slug keeps its type and offers decide-only jev models', () => {
  const { inferGatewayCapabilities } = require('../llm/portkey-sync');
  assert.equal(normalizePortkeyProviderType('typesafe'), 'typesafe');
  assert.deepEqual(inferGatewayCapabilities('typesafe', { id: 'jev-latest' }), ['decide']);
  assert.deepEqual(inferGatewayCapabilities('typesafe', { id: 'jev-1.13.0' }), ['decide']);
});

test('a Jev row is decide-only under ANY integration type (openrouter included)', () => {
  const { inferGatewayCapabilities } = require('../llm/portkey-sync');
  // The openrouter integration/type — the Portkey catalogue lists Jev there.
  assert.deepEqual(inferGatewayCapabilities('openrouter', { id: 'typesafe/jev-1.13' }), ['decide']);
  assert.deepEqual(inferGatewayCapabilities('openrouter', { id: '~typesafe/jev-latest' }), ['decide']);
  assert.deepEqual(inferGatewayCapabilities('openai-compatible-openrouter', { id: 'typesafe/jev-1.13' }), ['decide']);
  // typesafe/jev-router is a real chat product, and other models are untouched.
  assert.deepEqual(inferGatewayCapabilities('openrouter', { id: 'typesafe/jev-router' }), ['chat']);
  assert.deepEqual(inferGatewayCapabilities('openrouter', { id: 'anthropic/claude-x' }), ['chat']);
  // A typesafe-typed row is decide-only whatever its id parses to (the old
  // type fallback is subsumed by the identity predicate).
  assert.deepEqual(inferGatewayCapabilities('typesafe', { id: 'not-a-known-model' }), ['decide']);
  assert.deepEqual(inferGatewayCapabilities('typesafe', { id: '' }), ['decide']);
  // An explicit capabilities array is still honoured verbatim.
  assert.deepEqual(inferGatewayCapabilities('openrouter', { id: 'typesafe/jev-1.13', capabilities: ['chat'] }), ['chat']);
});

test('vertex-ai/fireworks-ai/modal/bedrock keep their raw vendor slug as type (never folded into google)', () => {
  assert.equal(normalizePortkeyProviderType('vertex-ai'), 'vertex-ai');
  assert.equal(normalizePortkeyProviderType('fireworks-ai'), 'fireworks-ai');
  assert.equal(normalizePortkeyProviderType('modal'), 'modal');
  assert.equal(normalizePortkeyProviderType('bedrock'), 'bedrock');
  assert.equal(normalizePortkeyProviderType('openai'), 'openai');
  assert.equal(normalizePortkeyProviderType('anthropic'), 'anthropic');
  assert.equal(normalizePortkeyProviderType('gemini'), 'google');
});

test('an existing integration row for this gateway+slug is reused, never re-created under the new id', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-contoso-example-dev', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'example-key' });
    seedExistingIntegrationRow({
      id: 'anthropic-portkey-contoso-example-dev',
      gatewayId: 'portkey-gateway-contoso-example-dev',
      slug: 'anthropic',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'example-key',
    });

    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' }] });
        }
        if (parsed.pathname === '/v1/models') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@anthropic/claude-opus-4-1' }] });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });

    assert.equal(result.errors.length, 0);
    assert.ok(brain.getModelProviderWithKey('anthropic-portkey-contoso-example-dev'));
    assert.equal(brain.getModelProviderWithKey(portkeyIntegrationRowId('portkey-gateway-contoso-example-dev', 'anthropic')), null);
    assert.ok(brain.getModelRegistryEntry('anthropic-portkey-contoso-example-dev:claude-opus-4-1'));
  });
});

test('a live listing creates 11 rows; a second run with 10 disables the missing one and deletes none', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const discoverOnce = [{ slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' }];
    const models11 = Array.from({ length: 11 }, (_, i) => ({ id: `@anthropic/model-${i}` }));
    const models10 = models11.slice(0, 10);

    const run = (catalogModels) => syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: discoverOnce.length, data: discoverOnce });
        if (parsed.pathname === '/v1/models') return jsonResponse(200, { object: 'list', total: catalogModels.length, data: catalogModels });
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });

    const first = await run(models11);
    assert.equal(first.errors.length, 0);
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic');
    let live = brain.listModelsByProvider(rowId);
    assert.equal(live.length, 11);
    assert.ok(live.every((row) => row.source === 'portkey' && row.verification_status === 'live'));

    await run(models10);
    const allRows = brain.getDb().prepare('SELECT * FROM model_registry WHERE provider_id = ?').all(rowId);
    assert.equal(allRows.length, 11, 'no row deleted');
    const enabled = allRows.filter((row) => row.enabled === 1);
    const disabled = allRows.filter((row) => row.enabled === 0);
    assert.equal(enabled.length, 10);
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0].model_id, 'model-10');
  });
});

test('403 AB03 on discovery changes no row and records the redacted error', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'sk-secret-example-key-abcdefghijkl' });

    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async () => jsonResponse(403, { success: false, data: { message: 'Forbidden', errorCode: 'AB03' } }),
    });

    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].code, 'AB03');
    assert.doesNotMatch(result.errors[0].error, /sk-secret/);
    assert.equal(brain.listModelProviders().length, 1, 'only the seeded gateway row exists');
    assert.match(brain.getKv('model_gateway_sync:portkey:last_error'), /AB03|Forbidden/);
  });
});

// `redirect: 'manual'` is the DEFAULT for every
// request in the Portkey path, not only the resolver's probe. Every request
// here carries the full gateway key in x-portkey-api-key, and undici keeps
// that header across a cross-origin redirect — so a followed 3xx would hand
// the key to a host the user never named (the axios GHSA-jr5f-v2jv-69x6
// class). A 302 must therefore surface as an error, from ONE request.
test('a 302 on the catalog is recorded as a data-plane error and never followed', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'sk-secret-redirect-key' });

    const calls = [];
    const fetchFn = async (url, init) => {
      const u = String(url);
      calls.push({ url: u, init: init || {} });
      // Discovery succeeds with no providers, so the only other request this
      // run makes is the data-plane catalog read.
      if (u.includes('/providers')) return jsonResponse(200, { data: [], total: 0 });
      return { ok: false, status: 302, async json() { return {}; } };
    };

    await syncPortkeyGateways({ brainApi: brain, now: '2026-09-20T00:00:00.000Z', fetchFn });

    const catalogCalls = calls.filter((c) => c.url.includes('/models'));
    assert.equal(catalogCalls.length, 1, `a 302 must not produce a second request; got ${JSON.stringify(catalogCalls.map((c) => c.url))}`);
    for (const call of calls) {
      assert.equal(call.init.redirect, 'manual', `every key-carrying request must set redirect:'manual' (${call.url})`);
    }

    const keyScope = JSON.parse(brain.getKv('portkey_gateway:portkey-gateway-prod:key_scope') || '{}');
    assert.equal(keyScope.can_list_catalog, false);
    assert.equal(keyScope.last_error.plane, 'data');
    assert.equal(keyScope.last_error.status, 302);
    assert.equal(brain.getKv('portkey_gateway:portkey-gateway-prod:needs_data_plane_url') || '', '', 'a 302 is not a wrong-data-plane verdict');
  });
});

test('fallback: a catalog 4xx falls back to one per-integration /models call with exactly the api-key + provider headers', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [
      { slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' },
      { slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' },
    ];

    const perIntegrationRequests = [];
    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
        if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(403, { status: 'failure', message: 'Portkey Error: Forbidden' });
        }
        if (parsed.pathname === '/v1/models') {
          perIntegrationRequests.push({ url: url.toString(), headers: { ...options.headers } });
          const slug = options.headers['x-portkey-provider'].replace(/^@/, '');
          return jsonResponse(200, { object: 'list', data: [{ id: `${slug}-model-1`, object: 'model' }] });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });

    assert.equal(result.errors.length, 0);
    assert.equal(perIntegrationRequests.length, 2);
    for (const req of perIntegrationRequests) {
      assert.deepEqual(Object.keys(req.headers).sort(), ['x-portkey-api-key', 'x-portkey-provider']);
      assert.equal(req.headers['x-portkey-virtual-key'], undefined);
    }
    const openaiRow = brain.getModelRegistryEntry(`${portkeyIntegrationRowId('portkey-gateway-prod', 'openai-marketplace')}:openai-marketplace-model-1`);
    assert.equal(openaiRow.verification_status, 'live-passthrough');
    assert.equal(openaiRow.source, 'portkey');
  });
});

test('enrichPricing updates cost fields on an existing row and inserts nothing', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'openai-marketplace');
    brain.upsertModelProvider({
      id: rowId,
      name: 'OpenAI (openai-marketplace)',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'wk-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: `${rowId}:gpt-5.6-sol`,
      providerId: rowId,
      modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
      lastSeenAt: '2026-09-09T00:00:00.000Z',
    });

    const requests = [];
    const result = await enrichPricing({
      brainApi: brain,
      providerType: 'openai',
      fetchFn: async (url) => {
        requests.push(url.toString());
        assert.equal(url.toString(), 'https://configs.portkey.ai/pricing/openai.json');
        return jsonResponse(200, {
          'gpt-5.6-sol': {
            pricing_config: {
              pay_as_you_go: {
                request_token: { price: 0.00005 },
                response_token: { price: 0.00015 },
              },
            },
          },
        });
      },
    });

    assert.equal(result.ok, true);
    assert.equal(requests.length, 1);
    const before = brain.listModelsByProvider(rowId);
    assert.equal(before.length, 1);
    const updated = brain.getModelRegistryEntry(`${rowId}:gpt-5.6-sol`);
    assert.ok(Math.abs(updated.cost_per_1m_input - 0.5) < 1e-9);
    assert.ok(Math.abs(updated.cost_per_1m_output - 1.5) < 1e-9);
    assert.equal(brain.listModelsByProvider(rowId).length, 1, 'never inserts a row');
  });
});

// enrichPricing
// now also writes cost_per_1m_cache_read/cost_per_1m_cache_write when
// Portkey's pricing JSON carries cache_read_input_token/cache_write_input_
// token — same route-override contract as the input/output cost above.
test('enrichPricing writes cache_read/cache_write cost columns when Portkey supplies them', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic-marketplace');
    brain.upsertModelProvider({
      id: rowId,
      name: 'Anthropic (anthropic-marketplace)',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'wk-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@anthropic-marketplace' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: `${rowId}:claude-opus-5`,
      providerId: rowId,
      modelId: 'claude-opus-5',
      displayName: 'claude-opus-5',
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
      lastSeenAt: '2026-09-09T00:00:00.000Z',
    });

    const result = await enrichPricing({
      brainApi: brain,
      providerType: 'anthropic',
      fetchFn: async () => jsonResponse(200, {
        'claude-opus-5': {
          pricing_config: {
            pay_as_you_go: {
              request_token: { price: 0.00005 },
              response_token: { price: 0.00025 },
              cache_read_input_token: { price: 0.000005 },
              cache_write_input_token: { price: 0.0000625 },
            },
          },
        },
      }),
    });

    assert.equal(result.ok, true);
    const updated = brain.getModelRegistryEntry(`${rowId}:claude-opus-5`);
    assert.ok(Math.abs(updated.cost_per_1m_input - 0.5) < 1e-9);
    assert.ok(Math.abs(updated.cost_per_1m_output - 2.5) < 1e-9);
    assert.ok(Math.abs(updated.cost_per_1m_cache_read - 0.05) < 1e-9);
    assert.ok(Math.abs(updated.cost_per_1m_cache_write - 0.625) < 1e-9);
  });
});

test('a 033 on the data plane flags needs_data_plane_url and changes no row, including a slug discovery does not return', async () => {
  // A 033 must also queue the gateway for resolution and hand it to
  // whatever resolution starter is registered (llm/portkey-resolve.js's
  // startResolution in production) — exactly once, and never from the
  // resolver's own post-win sync (fromResolver: true), which would recurse.
  const starterCalls = [];
  setResolutionStarter((args) => { starterCalls.push(args); });
  try {
    await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-example-li-dev', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    seedExistingIntegrationRow({
      id: 'openai-portkey-example-li-dev',
      gatewayId: 'portkey-gateway-example-li-dev',
      slug: 'openai-marketplace',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'wk-key',
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-example-li-dev:gpt-5.6-sol',
      providerId: 'openai-portkey-example-li-dev',
      modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
      lastSeenAt: '2026-09-01T00:00:00.000Z',
    });
    // A second slug this gateway already owns, that the discovery fixture
    // below does NOT return (e.g. removed from the workspace since last
    // sync). "No row changes while flagged" must hold for it too, not just
    // for the slug discovery still lists.
    seedExistingIntegrationRow({
      id: 'anthropic-portkey-example-li-dev',
      gatewayId: 'portkey-gateway-example-li-dev',
      slug: 'anthropic',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'wk-key',
    });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-portkey-example-li-dev:claude-opus-4-1',
      providerId: 'anthropic-portkey-example-li-dev',
      modelId: 'claude-opus-4-1',
      displayName: 'claude-opus-4-1',
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
      lastSeenAt: '2026-09-01T00:00:00.000Z',
    });
    const anthropicRowBefore = brain.getModelProviderWithKey('anthropic-portkey-example-li-dev');

    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') {
          // Discovery returns ONLY openai-marketplace — 'anthropic' is gone
          // from this listing.
          return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' }] });
        }
        if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(403, { status: 'failure', message: 'Portkey Error: Forbidden!. Error Code: 033', error: { code: '033' } });
        }
        assert.fail(`unexpected request (no per-integration fallback or pricing expected on 033): ${url}`);
      },
    });

    assert.equal(brain.getKv('portkey_gateway:portkey-gateway-example-li-dev:needs_data_plane_url'), '1');
    const row = brain.getModelRegistryEntry('openai-portkey-example-li-dev:gpt-5.6-sol');
    assert.equal(row.verification_status, 'live');
    assert.equal(row.enabled, 1);
    assert.equal(brain.listModelsByProvider('openai-portkey-example-li-dev').length, 1);

    // The un-discovered 'anthropic' integration row: no new row under any
    // other id, and the existing row/registry entry is untouched (not
    // disabled, not deleted, not re-created).
    assert.equal(brain.getModelProviderWithKey(portkeyIntegrationRowId('portkey-gateway-example-li-dev', 'anthropic')), null);
    const anthropicRowAfter = brain.getModelProviderWithKey('anthropic-portkey-example-li-dev');
    assert.deepEqual(anthropicRowAfter, anthropicRowBefore);
    const anthropicRegistry = brain.getModelRegistryEntry('anthropic-portkey-example-li-dev:claude-opus-4-1');
    assert.equal(anthropicRegistry.enabled, 1);
    assert.equal(anthropicRegistry.verification_status, 'live');

    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 0);

    // needs_resolution names the flagged gateway, and the
    // registered starter was invoked once for it (fire-and-forget, after the
    // whole run).
    assert.deepEqual(result.needs_resolution, ['portkey-gateway-example-li-dev']);
    assert.equal(starterCalls.length, 1);
    assert.equal(starterCalls[0].gatewayId, 'portkey-gateway-example-li-dev');
    assert.equal(starterCalls[0].reason, 'sync_033');

    // A 033 seen from INSIDE the resolver's own post-win sync (fromResolver:
    // true) must not start a second resolution — that would recurse.
    starterCalls.length = 0;
    const resolverResult = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:01.000Z',
      fromResolver: true,
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' }] });
        }
        if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(403, { status: 'failure', message: 'Portkey Error: Forbidden!. Error Code: 033', error: { code: '033' } });
        }
        assert.fail(`unexpected request (no per-integration fallback or pricing expected on 033): ${url}`);
      },
    });
    assert.deepEqual(resolverResult.needs_resolution, ['portkey-gateway-example-li-dev']);
    assert.equal(starterCalls.length, 0, 'fromResolver:true must never re-arm the starter');
    });
  } finally {
    setResolutionStarter(null);
  }
});

test('no captured request ever carries x-portkey-virtual-key', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const requests = [];
    await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options) => {
        requests.push(options.headers || {});
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' }] });
        }
        return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@anthropic/claude-opus-4-1' }] });
      },
    });
    assert.ok(requests.length > 0);
    for (const headers of requests) {
      assert.equal(headers['x-portkey-virtual-key'], undefined);
    }
  });
});

// A steady-state second sync must be a true no-op on the
// integration row — upsertModelProvider's no-op guard only holds if
// every value the sync recomputes (customHeaders JSON, baseUrl, enabled) is
// byte-identical run-to-run against the same fixture responses.
test('a second syncPortkeyGateways run against the same fixture leaves updated_at and the routing-inputs generation unchanged', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic');

    const run = () => syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' }] });
        }
        if (parsed.pathname === '/v1/models') {
          return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@anthropic/claude-opus-4-1' }] });
        }
        if (isPricingUrl(url)) {
          return jsonResponse(200, { 'claude-opus-4-1': { pricing_config: { pay_as_you_go: { request_token: { price: 0.00005 }, response_token: { price: 0.00025 } } } } });
        }
        assert.fail(`unexpected request: ${url}`);
      },
    });

    const first = await run();
    assert.equal(first.errors.length, 0);
    const rowAfterFirst = brain.getModelProviderWithKey(rowId);
    assert.ok(rowAfterFirst);
    const listAfterFirst = JSON.stringify(brain.getModelRoutingPolicy('default').routes.effective);

    const second = await run();
    assert.equal(second.errors.length, 0);
    const rowAfterSecond = brain.getModelProviderWithKey(rowId);
    assert.equal(rowAfterSecond.updated_at, rowAfterFirst.updated_at, 'a steady-state sync must not touch updated_at');
    assert.equal(JSON.stringify(brain.getModelRoutingPolicy('default').routes.effective), listAfterFirst, 'a steady-state sync leaves the stored fallback list untouched');
  });
});

test('provider route policy prefers Portkey but falls back to direct when needed', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'openai-default',
      name: 'OpenAI direct',
      type: 'openai',
      apiKeyEncrypted: 'unit-openai-key',
      enabled: 1,
    });
    brain.upsertModelProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }),
      enabled: 1,
    });
    // A Portkey row only competes in the ranking once it actually owns
    // a model — an unverified Portkey row (no registry entry) is exactly
    // the shape the ranker must never prefer over a real direct row.
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-prod:gpt-5.5',
      providerId: 'openai-portkey-prod',
      modelId: 'gpt-5.5',
      displayName: 'GPT-5.5',
      source: 'portkey',
      enabled: 1,
    });

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });
    assert.equal(brain.getPreferredModelProviderForType('openai').id, 'openai-portkey-prod');

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'direct' });
    assert.equal(brain.getPreferredModelProviderForType('openai').id, 'openai-default');

    brain.deleteModelProvider('openai-default');
    assert.equal(brain.getPreferredModelProviderForType('openai').id, 'openai-portkey-prod');
  });
});

test('Portkey model listing for one integration uses exactly api-key + provider headers', async () => {
  const requests = [];
  const result = await listPortkeyModelsForIntegration({
    baseUrl: 'https://api.portkey.ai/v1',
    apiKey: 'wk-key',
    slug: 'openai-marketplace',
    fetchFn: async (url, options) => {
      requests.push({ url: url.toString(), headers: options.headers });
      return jsonResponse(200, { object: 'list', data: [{ id: 'gpt-5.6-sol', object: 'model' }] });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [{ id: 'gpt-5.6-sol', object: 'model' }]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.portkey.ai/v1/models');
  assert.deepEqual(requests[0].headers, { 'x-portkey-api-key': 'wk-key', 'x-portkey-provider': '@openai-marketplace' });
});

test('listPortkeyCatalogModels pages by offset until total and groups bare ids by slug', async () => {
  const requests = [];
  const result = await listPortkeyCatalogModels({
    baseUrl: 'https://api.portkey.ai/v1',
    apiKey: 'wk-key',
    fetchFn: async (url, options) => {
      requests.push(url.toString());
      const offset = Number(new URL(url).searchParams.get('offset'));
      assert.equal(options.headers['x-portkey-fetch-integrated-models'], 'true');
      if (offset === 0) {
        return jsonResponse(200, { object: 'list', total: 3, data: [
          { id: '@openai-marketplace/gpt-5.6-sol', slug: 'openai-marketplace' },
          { id: '@anthropic/claude-opus-4-1', slug: 'anthropic' },
        ] });
      }
      return jsonResponse(200, { object: 'list', total: 3, data: [{ id: '@anthropic/claude-haiku-4-5', slug: 'anthropic' }] });
    },
    pageSize: 2,
  });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(result.bySlug.get('openai-marketplace').map((m) => m.id), ['gpt-5.6-sol']);
  assert.deepEqual(result.bySlug.get('anthropic').map((m) => m.id), ['claude-opus-4-1', 'claude-haiku-4-5']);
});

// Scenario: a
// scope-limited workspace key gets 403 AB03 on GET /providers, and
// `syncOneGateway` pushed the error and RETURNED — so the gateway's
// already-converted anthropic integration row was never listed, the card stayed
// "Not connected", and its registry rows kept a null verification_status
// forever. The rule is "discovery attempt then fallback": an unlistable key is a fact
// about the key's SCOPE, not about the gateway, and the existing rows are still
// reachable on the data plane via `x-portkey-provider: @slug`.
test('discovery AB03 with an existing integration row continues to the listing steps and warns instead of erroring', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-remote-box', baseUrl: 'https://gw.example/v1', apiKeyEncrypted: 'sk-secret-remote-box-key-abcdefghijkl' });
    seedExistingIntegrationRow({
      id: 'anthropic-portkey-remote-box',
      gatewayId: 'portkey-gateway-remote-box',
      slug: 'claude-code-abc123',
      type: 'anthropic',
      baseUrl: 'https://gw.example/v1',
      apiKeyEncrypted: 'sk-secret-remote-box-key-abcdefghijkl',
    });

    const perIntegrationRequests = [];
    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') {
          return jsonResponse(403, { success: false, data: { message: 'Forbidden', errorCode: 'AB03' } });
        }
        if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(403, { status: 'failure', message: 'Portkey Error: Forbidden' });
        }
        if (parsed.pathname === '/v1/models') {
          perIntegrationRequests.push({ headers: { ...options.headers } });
          return jsonResponse(200, { object: 'list', data: [{ id: 'claude-sonnet-4-5', object: 'model' }] });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });

    assert.deepEqual(result.errors, [], 'a scope-limited key must not fail the whole gateway');
    const discoveryWarnings = result.warnings.filter((warning) => warning.scope === 'discovery');
    assert.equal(discoveryWarnings.length, 1);
    assert.equal(discoveryWarnings[0].gateway_id, 'portkey-gateway-remote-box');
    assert.equal(discoveryWarnings[0].code, 'AB03');
    assert.doesNotMatch(discoveryWarnings[0].warning, /sk-secret/);

    // The existing row WAS listed, via its own slug on the data plane.
    assert.equal(perIntegrationRequests.length, 1);
    assert.equal(perIntegrationRequests[0].headers['x-portkey-provider'], '@claude-code-abc123');
    const entry = brain.getModelRegistryEntry('anthropic-portkey-remote-box:claude-sonnet-4-5');
    assert.ok(entry, 'the existing integration row must get its live rows');
    assert.equal(entry.verification_status, 'live-passthrough');

    const meta = JSON.parse(brain.getKv('portkey_integration:anthropic-portkey-remote-box'));
    assert.equal(meta.last_success_at, '2026-09-09T00:00:00.000Z');
    assert.equal(brain.getKv('model_gateway_sync:portkey:last_success_at'), '2026-09-09T00:00:00.000Z');

    // key_scope still records the truth about the key itself.
    const keyScope = JSON.parse(brain.getKv('portkey_gateway:portkey-gateway-remote-box:key_scope'));
    assert.equal(keyScope.can_list_providers, false);
  });
});

test('discovery AB03 with NO existing integration row is still a hard error for that gateway', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-empty', baseUrl: 'https://gw.example/v1', apiKeyEncrypted: 'wk-key' });

    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async () => jsonResponse(403, { success: false, data: { message: 'Forbidden', errorCode: 'AB03' } }),
    });

    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].code, 'AB03');
    assert.equal(result.warnings.filter((warning) => warning.scope === 'discovery').length, 0);
  });
});

// The hourly unscoped sweep spent a discovery request — and
// a key_scope / last_error write — on gateways the operator had turned off.
// An explicit gatewayId ("Sync now" on that card) still runs.
test('an unscoped sync skips disabled gateways; an explicit gatewayId syncs one anyway', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-on', baseUrl: 'https://gw-on.example/v1', apiKeyEncrypted: 'wk-on' });
    seedGatewayRow({ id: 'portkey-gateway-off', baseUrl: 'https://gw-off.example/v1', apiKeyEncrypted: 'wk-off' });
    brain.upsertModelProvider({
      id: 'portkey-gateway-off',
      name: 'Portkey Gateway (portkey-gateway-off)',
      type: 'portkey_gateway',
      baseUrl: 'https://gw-off.example/v1',
      apiKeyEncrypted: 'wk-off',
      enabled: 0,
    });

    const providers = [{ slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' }];
    const makeFetch = (seen) => async (url, options = {}) => {
      const parsed = new URL(url);
      seen.push(`${parsed.hostname}${parsed.pathname}`);
      if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: 1, data: providers });
      if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
        return jsonResponse(200, { object: 'list', data: [{ id: 'gpt-5.6-sol', object: 'model' }] });
      }
      if (parsed.pathname === '/v1/models') return jsonResponse(200, { object: 'list', data: [{ id: 'gpt-5.6-sol', object: 'model' }] });
      if (isPricingUrl(url)) return jsonResponse(200, {});
      assert.fail(`unexpected request: ${url}`);
    };

    const unscopedSeen = [];
    const unscoped = await syncPortkeyGateways({ brainApi: brain, now: '2026-09-09T00:00:00.000Z', fetchFn: makeFetch(unscopedSeen) });
    assert.deepEqual(unscoped.errors, []);
    assert.ok(!unscopedSeen.some((entry) => entry.startsWith('gw-off.example')), `disabled gateway was touched: ${unscopedSeen.join(', ')}`);
    // The sweep stamps skipped_disabled_at (via writeKeyScope) without
    // spending a discovery/catalog request — no can_list_* flags are set.
    const offScope = JSON.parse(brain.getKv('portkey_gateway:portkey-gateway-off:key_scope') || '{}');
    assert.equal(offScope.skipped_disabled_at, '2026-09-09T00:00:00.000Z');
    assert.equal(offScope.can_list_providers, undefined);
    assert.equal(offScope.can_list_catalog, undefined);
    assert.ok(brain.getModelProviderWithKey(portkeyIntegrationRowId('portkey-gateway-on', 'openai-marketplace')));
    assert.equal(brain.getModelProviderWithKey(portkeyIntegrationRowId('portkey-gateway-off', 'openai-marketplace')), null);

    const scopedSeen = [];
    const scoped = await syncPortkeyGateways({
      brainApi: brain,
      gatewayId: 'portkey-gateway-off',
      now: '2026-09-09T00:01:00.000Z',
      fetchFn: makeFetch(scopedSeen),
    });
    assert.deepEqual(scoped.errors, []);
    assert.ok(scopedSeen.some((entry) => entry.startsWith('gw-off.example')), 'an explicit gatewayId must sync even a disabled gateway');
    assert.ok(brain.getModelProviderWithKey(portkeyIntegrationRowId('portkey-gateway-off', 'openai-marketplace')));
  });
});

// A brain DB can reach schema 62 while an old-code process
// was still running its legacy 3-hourly sync, which re-creates
// `<type>-portkey-catalog-<gw>` provider
// rows and `source='portkey_catalog'` registry rows. Migration 62
// cannot run again, so the sync itself must delete these on every pass.
function seedLegacyCatalogProvider(providerId, vendorType, modelCount) {
  brain.upsertModelProvider({
    id: providerId,
    name: `${vendorType} catalog (legacy)`,
    type: vendorType,
    baseUrl: null,
    apiKeyEncrypted: null,
    enabled: 1,
  });
  for (let i = 0; i < modelCount; i += 1) {
    brain.upsertModelRegistryEntry({
      id: `${providerId}::model-${i}`,
      providerId,
      modelId: `model-${i}`,
      displayName: `${vendorType} model ${i}`,
      source: 'portkey_catalog',
    });
  }
}

function emptyDiscoveryAndCatalogFetch() {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: 0, data: [] });
    if (parsed.pathname === '/v1/models') return jsonResponse(200, { object: 'list', total: 0, data: [] });
    assert.fail(`unexpected request: ${url}`);
  };
}

test('syncOneGateway prunes this gateway\'s legacy portkey_catalog rows, survives its portkey-int row, and reports counts', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-gw1', baseUrl: 'https://gw1.example/v1', apiKeyEncrypted: 'wk-gw1' });
    seedLegacyCatalogProvider('openai-portkey-catalog-gw1', 'openai', 3);
    seedLegacyCatalogProvider('ai21-portkey-catalog-gw1', 'ai21', 3);

    const intRowId = portkeyIntegrationRowId('portkey-gateway-gw1', 'openai');
    seedExistingIntegrationRow({
      id: intRowId,
      gatewayId: 'portkey-gateway-gw1',
      slug: 'openai',
      type: 'openai',
      baseUrl: 'https://gw1.example/v1',
      apiKeyEncrypted: 'wk-gw1',
    });
    brain.upsertModelRegistryEntry({
      id: 'int-model-survivor',
      providerId: intRowId,
      modelId: 'gpt-survivor',
      displayName: 'GPT Survivor',
      source: 'portkey',
    });

    // The legacy provider's registry rows are not ALL source=
    // 'portkey_catalog' — deleteModelRegistryByProvider deletes every row of
    // the provider regardless of source, so the reported count must include
    // this one too, not just the portkey_catalog-filtered subset.
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-catalog-gw1::manual-extra',
      providerId: 'openai-portkey-catalog-gw1',
      modelId: 'manual-extra',
      displayName: 'Manually added extra',
      source: 'manual',
    });

    const result = await syncPortkeyGateways({
      brainApi: brain,
      gatewayId: 'portkey-gateway-gw1',
      now: '2026-09-09T23:00:00.000Z',
      fetchFn: emptyDiscoveryAndCatalogFetch(),
    });

    assert.deepEqual(result.legacyCatalogPruned, { providers: 2, models: 7 });
    assert.equal(brain.getModelProvider('openai-portkey-catalog-gw1'), null);
    assert.equal(brain.getModelProvider('ai21-portkey-catalog-gw1'), null);
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = 'openai-portkey-catalog-gw1'").get().c, 0);
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS c FROM model_registry WHERE source = 'portkey_catalog'").get().c, 0);
    assert.ok(brain.getModelProviderWithKey(intRowId), 'the portkey-int row must survive');
    assert.ok(brain.getDb().prepare('SELECT * FROM model_registry WHERE id = ?').get('int-model-survivor'), 'the source=portkey model must survive');
  });
});

// The prune matches on id shape alone (`<type>-portkey-catalog-<suffix>`)
// -- guard against a real Portkey integration row whose id happens to end
// with that same suffix shape. isPortkeyIntegrationRow (custom_headers'
// x-portkey-provider = '@slug') is the truth, not the id string.
test('an integration row whose id is crafted to end with -portkey-catalog-<suffix> survives the prune', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-gw1', baseUrl: 'https://gw1.example/v1', apiKeyEncrypted: 'wk-gw1' });

    const trickyId = 'openai-portkey-catalog-gw1'; // exact shape pruneLegacyCatalogRows targets
    brain.upsertModelProvider({
      id: trickyId,
      name: 'openai (real integration, tricky id)',
      type: 'openai',
      baseUrl: 'https://gw1.example/v1',
      apiKeyEncrypted: 'wk-gw1',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-real' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: `${trickyId}::model-0`,
      providerId: trickyId,
      modelId: 'model-0',
      displayName: 'openai model 0',
      source: 'portkey',
    });

    const result = await syncPortkeyGateways({
      brainApi: brain,
      gatewayId: 'portkey-gateway-gw1',
      now: '2026-09-09T23:15:00.000Z',
      fetchFn: emptyDiscoveryAndCatalogFetch(),
    });

    assert.deepEqual(result.legacyCatalogPruned, { providers: 0, models: 0 });
    assert.ok(brain.getModelProviderWithKey(trickyId), 'the real integration row must survive despite its legacy-shaped id');
    assert.ok(brain.getDb().prepare('SELECT * FROM model_registry WHERE id = ?').get(`${trickyId}::model-0`), 'its registry row must survive too');
  });
});

test('an unscoped sync prunes a disabled gateway\'s legacy rows even though its discovery is skipped', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-off', baseUrl: 'https://gw-off.example/v1', apiKeyEncrypted: 'wk-off' });
    brain.upsertModelProvider({
      id: 'portkey-gateway-off',
      name: 'Portkey Gateway (portkey-gateway-off)',
      type: 'portkey_gateway',
      baseUrl: 'https://gw-off.example/v1',
      apiKeyEncrypted: 'wk-off',
      enabled: 0,
    });
    seedLegacyCatalogProvider('openai-portkey-catalog-off', 'openai', 2);

    const seen = [];
    const fetchFn = async (url) => {
      seen.push(url.toString());
      assert.fail(`disabled gateway must not be discovered: ${url}`);
    };

    const result = await syncPortkeyGateways({ brainApi: brain, now: '2026-09-09T23:05:00.000Z', fetchFn });

    assert.deepEqual(seen, []);
    assert.deepEqual(result.legacyCatalogPruned, { providers: 1, models: 2 });
    assert.equal(brain.getModelProvider('openai-portkey-catalog-off'), null);
  });
});

test('an unscoped sweep over a disabled gateway stamps key_scope.skipped_disabled_at', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-off', baseUrl: 'https://gw-off.example/v1', apiKeyEncrypted: 'wk-off' });
    brain.upsertModelProvider({
      id: 'portkey-gateway-off',
      name: 'Portkey Gateway (portkey-gateway-off)',
      type: 'portkey_gateway',
      baseUrl: 'https://gw-off.example/v1',
      apiKeyEncrypted: 'wk-off',
      enabled: 0,
    });

    await syncPortkeyGateways({ brainApi: brain, now: '2026-09-09T23:05:00.000Z', fetchFn: async () => { assert.fail('disabled gateway must not be discovered'); } });

    const scope = JSON.parse(brain.getKv('portkey_gateway:portkey-gateway-off:key_scope') || '{}');
    assert.equal(scope.skipped_disabled_at, '2026-09-09T23:05:00.000Z');
    // The stamp must NOT restamp checked_at — a
    // never-probed gateway is not "checked" just because the sweep noted it
    // was skipped.
    assert.equal(scope.checked_at, undefined);

    // A second sweep updates the stamp to the new `now`, still without
    // ever touching checked_at.
    await syncPortkeyGateways({ brainApi: brain, now: '2026-09-09T23:10:00.000Z', fetchFn: async () => { assert.fail('disabled gateway must not be discovered'); } });
    const scope2 = JSON.parse(brain.getKv('portkey_gateway:portkey-gateway-off:key_scope') || '{}');
    assert.equal(scope2.skipped_disabled_at, '2026-09-09T23:10:00.000Z');
    assert.equal(scope2.checked_at, undefined);
  });
});

test('the skipped_disabled_at stamp preserves a PRIOR checked_at instead of clobbering it', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-off2', baseUrl: 'https://gw-off2.example/v1', apiKeyEncrypted: 'wk-off2' });
    brain.upsertModelProvider({
      id: 'portkey-gateway-off2',
      name: 'Portkey Gateway (portkey-gateway-off2)',
      type: 'portkey_gateway',
      baseUrl: 'https://gw-off2.example/v1',
      apiKeyEncrypted: 'wk-off2',
      enabled: 0,
    });
    // This gateway WAS probed before it was disabled — its key_scope
    // already carries a real checked_at from that earlier probe/sync.
    brain.setKv('portkey_gateway:portkey-gateway-off2:key_scope', JSON.stringify({
      checked_at: '2026-09-01T00:00:00.000Z',
      can_list_providers: true,
      can_list_catalog: true,
    }));

    await syncPortkeyGateways({ brainApi: brain, now: '2026-09-09T23:05:00.000Z', fetchFn: async () => { assert.fail('disabled gateway must not be discovered'); } });

    const scope = JSON.parse(brain.getKv('portkey_gateway:portkey-gateway-off2:key_scope') || '{}');
    assert.equal(scope.skipped_disabled_at, '2026-09-09T23:05:00.000Z');
    assert.equal(scope.checked_at, '2026-09-01T00:00:00.000Z', 'the prior real checked_at must survive the skip stamp');
  });
});

test('a second gateway\'s legacy rows are untouched by the first gateway\'s sync', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-gw1', baseUrl: 'https://gw1.example/v1', apiKeyEncrypted: 'wk-gw1' });
    seedGatewayRow({ id: 'portkey-gateway-gw2', baseUrl: 'https://gw2.example/v1', apiKeyEncrypted: 'wk-gw2' });
    seedLegacyCatalogProvider('openai-portkey-catalog-gw1', 'openai', 3);
    seedLegacyCatalogProvider('openai-portkey-catalog-gw2', 'openai', 4);

    const result = await syncPortkeyGateways({
      brainApi: brain,
      gatewayId: 'portkey-gateway-gw1',
      now: '2026-09-09T23:10:00.000Z',
      fetchFn: emptyDiscoveryAndCatalogFetch(),
    });

    assert.deepEqual(result.legacyCatalogPruned, { providers: 1, models: 3 });
    assert.equal(brain.getModelProvider('openai-portkey-catalog-gw1'), null);
    assert.ok(brain.getModelProvider('openai-portkey-catalog-gw2'), 'gateway 2\'s legacy provider must survive gateway 1\'s sync');
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS c FROM model_registry WHERE source = 'portkey_catalog' AND provider_id = ?").get('openai-portkey-catalog-gw2').c, 4);
  });
});

// ---------------------------------------------------------------------------
// The meta-test: a PATCH landing mid-sweep.
//
// `syncPortkeyGateways` snapshots every gateway row once and walks them
// sequentially; a PATCH {baseUrl}|{apiKey} (which re-syncs the gateway
// itself) can land while THIS gateway's discovery/catalog call is still in
// flight. Everything the in-flight run writes afterwards describes a
// credential that no longer exists, so it must be skipped and reported as a
// `stale_run` warning instead of resurrecting a 033/needs_data_plane_url
// flag or stamping the stale base_url/key onto the integration rows.
// ---------------------------------------------------------------------------

function assertNoSecretLeak(value, secrets) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, `stale_run report leaked '${secret}'`);
  }
}

test('a baseUrl PATCH landing during the catalog call skips the stale run\'s 033/needs_data_plane_url writes', async () => {
  await withBrainDb(async () => {
    const gatewayId = 'portkey-gateway-example-li-dev';
    seedGatewayRow({ id: gatewayId, baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });

    let patched = false;
    const fetchFn = async (url, options = {}) => {
      const parsed = new URL(url);
      if (isPricingUrl(url)) return jsonResponse(200, { data: [] });
      if (parsed.pathname === '/v1/providers') {
        return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' }] });
      }
      if (parsed.pathname === '/v1/models' && parsed.hostname === 'api.portkey.ai') {
        if (!patched) {
          patched = true;
          // The PATCH: a new data-plane base_url, then the scoped re-sync
          // _patchPortkeyGateway runs for a credential change.
          seedGatewayRow({ id: gatewayId, baseUrl: 'https://data.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
          await syncPortkeyGateways({ brainApi: brain, gatewayId, fetchFn, now: '2026-09-09T00:00:30.000Z' });
        }
        return jsonResponse(403, { status: 'failure', message: 'Portkey Error: Forbidden!. Error Code: 033', error: { code: '033' } });
      }
      if (parsed.pathname === '/v1/models') {
        return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@openai-marketplace/gpt-test' }] });
      }
      return assert.fail(`unexpected request: ${url}`);
    };

    const result = await syncPortkeyGateways({ brainApi: brain, now: '2026-09-09T00:00:00.000Z', fetchFn });

    assert.notEqual(brain.getKv(`portkey_gateway:${gatewayId}:needs_data_plane_url`), '1');
    const keyScope = JSON.parse(brain.getKv(`portkey_gateway:${gatewayId}:key_scope`) || '{}');
    assert.equal(keyScope.last_error, null, 'the stale run must not resurrect a 033 last_error');
    const rowId = portkeyIntegrationRowId(gatewayId, 'openai-marketplace');
    assert.equal(brain.getModelProviderWithKey(rowId).base_url, 'https://data.portkey.ai/v1');

    const stale = result.warnings.filter((item) => item.scope === 'stale_run');
    assert.equal(stale.length, 1);
    assert.equal(stale[0].gateway_id, gatewayId);
    assertNoSecretLeak(result, ['wk-key']);
    assert.equal(result.errors.length, 0);
  });
});

test('an apiKey PATCH landing during discovery keeps the stale run\'s key off the integration rows', async () => {
  await withBrainDb(async () => {
    const gatewayId = 'portkey-gateway-example-li-dev';
    seedGatewayRow({ id: gatewayId, baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-old' });

    let patched = false;
    const fetchFn = async (url) => {
      const parsed = new URL(url);
      if (isPricingUrl(url)) return jsonResponse(200, { data: [] });
      if (parsed.pathname === '/v1/providers') {
        if (!patched) {
          patched = true;
          seedGatewayRow({ id: gatewayId, baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-new' });
          await syncPortkeyGateways({ brainApi: brain, gatewayId, fetchFn, now: '2026-09-09T00:00:30.000Z' });
        }
        return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' }] });
      }
      if (parsed.pathname === '/v1/models') {
        return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@openai-marketplace/gpt-test' }] });
      }
      return assert.fail(`unexpected request: ${url}`);
    };

    const result = await syncPortkeyGateways({ brainApi: brain, now: '2026-09-09T00:00:00.000Z', fetchFn });

    const rowId = portkeyIntegrationRowId(gatewayId, 'openai-marketplace');
    assert.equal(brain.getModelProviderWithKey(rowId).api_key_encrypted, 'wk-new');

    const stale = result.warnings.filter((item) => item.scope === 'stale_run');
    assert.equal(stale.length, 1);
    assert.equal(stale[0].gateway_id, gatewayId);
    assertNoSecretLeak(result, ['wk-old', 'wk-new']);
    assert.equal(result.errors.length, 0);
  });
});

// A Portkey sync writes
// routing-input rows (upsertModelProvider for the integration row, upsertModelRegistryEntry
// for its models) the same as any other brain caller. A NEW executable type appears in
// `available` (offered) -- never in the stored list/chain (offer, don't add).
test('a sync that makes a new type executable appears in `available`, never in the stored list', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const { getFallbackPolicy, seedFallbackRoutes } = require('../llm/routing-policy');

    const before = getFallbackPolicy({ brain, env: {}, isCliAvailable: () => false });
    assert.equal(before.candidates.some((r) => r.provider_type === 'anthropic'), false, 'fixture: nothing anthropic before the sync');
    brain.upsertModelProvider({ id: 'ollama-local', name: 'Ollama', type: 'ollama', apiKeyEncrypted: '', enabled: 1 });
    brain.upsertModelRegistryEntry({ id: 'ollama-local:m1', providerId: 'ollama-local', modelId: 'm1', displayName: 'm1', capabilities: ['chat'], enabled: 1 });
    seedFallbackRoutes({ brain, env: {}, isCliAvailable: () => false }); // the list is seeded BEFORE the new type arrives
    assert.ok(brain.getModelRoutingPolicy('default').policy.seeded_at, 'fixture: seeded');
    const listBefore = JSON.stringify(brain.getModelRoutingPolicy('default').routes.effective);

    const discovered = [{ slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' }];
    const models = [{ id: '@anthropic/claude-x' }];
    const result = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: discovered.length, data: discovered });
        if (parsed.pathname === '/v1/models') return jsonResponse(200, { object: 'list', total: models.length, data: models });
        if (isPricingUrl(url)) return jsonResponse(200, {});
        return assert.fail(`unexpected request: ${url}`);
      },
    });
    assert.equal(result.errors.length, 0);
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic');
    assert.ok(brain.listModelsByProvider(rowId).length >= 1, 'fixture: the sync registered >=1 enabled model for the new row');

    const after = getFallbackPolicy({ brain, env: {}, isCliAvailable: () => false });
    assert.ok(
      after.available.some((r) => r.provider_type === 'anthropic' && r.provider_id === rowId),
      'the new executable row is offered under available'
    );
    assert.equal(after.routes.some((r) => r.provider_id === rowId), false, 'a sync never adds a route to the list');
    assert.equal(after.chain.some((r) => r.provider_id === rowId), false);
    assert.equal(JSON.stringify(brain.getModelRoutingPolicy('default').routes.effective), listBefore, 'the stored list is byte-identical after the sync');
  });
});

test('CTM is told once when a gateway model appears or a price changes, and not when nothing changed', async () => {
  const notify = require('../lib/ctm-model-registry-notify');
  const posts = [];
  await withBrainDb(async () => {
    try {
      notify._setTransportForTests(async (url) => { posts.push(url); return { ok: true, status: 204 }; }, 60_000);
      seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
      const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'openai-marketplace');
      brain.upsertModelProvider({
        id: rowId, name: 'OpenAI (openai-marketplace)', type: 'openai', baseUrl: 'https://api.portkey.ai/v1',
        apiKeyEncrypted: 'wk-key', customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }), enabled: 1,
      });
      const rowInfo = { rowId, type: 'openai' };
      const models = [{ id: 'gpt-5.6-sol' }];

      upsertLiveModels(brain, rowInfo, models, 'live', '2026-09-09T00:00:00.000Z');
      await notify.flush();
      assert.equal(posts.length, 1, 'a new gateway model posts once');

      upsertLiveModels(brain, rowInfo, models, 'live', '2026-09-09T01:00:00.000Z');
      await notify.flush();
      assert.equal(posts.length, 1, 'a repeat sync that changed nothing posts nothing');

      const pricingFetch = (price) => async () => jsonResponse(200, {
        'gpt-5.6-sol': { pricing_config: { pay_as_you_go: { request_token: { price }, response_token: { price } } } },
      });
      await enrichPricing({ brainApi: brain, providerType: 'openai', fetchFn: pricingFetch(0.00005) });
      await notify.flush();
      assert.equal(posts.length, 2, 'a changed price posts once');
      await enrichPricing({ brainApi: brain, providerType: 'openai', fetchFn: pricingFetch(0.00005) });
      await notify.flush();
      assert.equal(posts.length, 2, 'the same price again posts nothing');
    } finally {
      notify._setTransportForTests(null);
    }
  });
});

test('a source:manual row under a gateway provider survives a sync whose listing omits it; a source:portkey row is disabled', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://gateway.example.test/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'fireworks-ai');
    brain.upsertModelProvider({ id: rowId, name: 'fireworks-ai via gateway', type: 'fireworks-ai', baseUrl: 'https://gateway.example.test/v1', apiKeyEncrypted: 'wk-key', enabled: 1 });
    const seed = (modelId, source) => brain.upsertModelRegistryEntry({
      id: `${rowId}:${modelId}`, providerId: rowId, modelId, displayName: modelId, capabilities: ['chat'], enabled: true, source,
    });
    seed('accounts/fireworks/models/deepseek-v4-pro', 'manual');
    seed('accounts/fireworks/models/llama-v3p3-70b-instruct', 'portkey');
    const result = upsertLiveModels(brain, { rowId, type: 'fireworks-ai' }, [{ id: 'accounts/fireworks/models/kimi-k2' }], 'live', '2026-09-09T00:00:00.000Z');
    assert.equal(result.disabled, 1);
    const byModel = Object.fromEntries(brain.getDb().prepare('SELECT model_id, enabled FROM model_registry WHERE provider_id = ?').all(rowId).map((r) => [r.model_id, r.enabled]));
    assert.equal(byModel['accounts/fireworks/models/deepseek-v4-pro'], 1, 'manual row stays enabled');
    assert.equal(byModel['accounts/fireworks/models/llama-v3p3-70b-instruct'], 0, 'omitted portkey row is disabled');
    assert.equal(byModel['accounts/fireworks/models/kimi-k2'], 1);
  });
});

// ---------------------------------------------------------------------------
// (portkey-sync transient-retry): a transient catalog failure is
// retried a bounded number of times and, if it never succeeds, is REPORTED and
// changes nothing — never swapped for a different (passthrough) listing. Every
// test installs a recording _setRetrySleepForTest so no real timer is waited.
// ---------------------------------------------------------------------------

test('a catalog that times out on every attempt reports and changes nothing', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [{ slug: 'modal', provider: 'modal', name: 'Modal', status: 'active' }];
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');
    const catalogModels = Array.from({ length: 3 }, (_, i) => ({ id: `@modal/model-${i}` }));

    const first = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
        if (parsed.pathname === '/v1/models' && options.headers && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(200, { object: 'list', total: catalogModels.length, data: catalogModels });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });
    assert.equal(first.errors.length, 0);
    assert.equal(brain.listModelsByProvider(rowId).length, 3);

    const delays = [];
    _setRetrySleepForTest(async (ms) => { delays.push(ms); });
    try {
      const requests = [];
      const second = await syncPortkeyGateways({
        brainApi: brain,
        now: '2026-09-09T01:00:00.000Z',
        fetchFn: async (url, options = {}) => {
          const parsed = new URL(url);
          requests.push({ url: url.toString(), headers: options.headers || {} });
          if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
          if (isPricingUrl(url)) return jsonResponse(200, {});
          if (parsed.pathname === '/v1/models') throw timeoutError();
          assert.fail(`unexpected request: ${url}`);
        },
      });

      const catalogRequests = requests.filter((r) => r.headers['x-portkey-fetch-integrated-models']);
      assert.equal(catalogRequests.length, 3, `the catalog must be attempted exactly 3 times; got ${catalogRequests.length}`);
      assert.deepEqual(delays, [1000, 3000], `expected backoff [1000,3000]; got ${JSON.stringify(delays)}`);
      assert.ok(!requests.some((r) => r.headers['x-portkey-provider']), 'a transient catalog failure must never run a passthrough request');

      const rows = brain.getDb().prepare('SELECT model_id, enabled FROM model_registry WHERE provider_id = ?').all(rowId);
      assert.equal(rows.length, 3, 'no row deleted');
      assert.ok(rows.every((row) => row.enabled === 1), `all rows must stay enabled; got ${JSON.stringify(rows)}`);

      const errorEntry = second.errors.find((item) => item.row_id === rowId);
      assert.ok(errorEntry, `expected a result.errors entry for ${rowId}; got ${JSON.stringify(second.errors)}`);
      assert.match(errorEntry.error, /catalog unavailable after 3 attempts/);

      const meta = JSON.parse(brain.getKv(`portkey_integration:${rowId}`) || '{}');
      assert.match(String(meta.last_error), /catalog unavailable after 3 attempts/);
    } finally {
      _setRetrySleepForTest(null);
    }
  });
});

test('a catalog that fails once then succeeds refreshes rows from the catalog with one backoff', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [{ slug: 'modal', provider: 'modal', name: 'Modal', status: 'active' }];
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');
    const catalogModels = Array.from({ length: 3 }, (_, i) => ({ id: `@modal/model-${i}` }));

    const first = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
        if (parsed.pathname === '/v1/models' && options.headers && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(200, { object: 'list', total: catalogModels.length, data: catalogModels });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });
    assert.equal(first.errors.length, 0);

    const delays = [];
    _setRetrySleepForTest(async (ms) => { delays.push(ms); });
    try {
      const requests = [];
      let catalogAttempt = 0;
      const second = await syncPortkeyGateways({
        brainApi: brain,
        now: '2026-09-09T01:00:00.000Z',
        fetchFn: async (url, options = {}) => {
          const parsed = new URL(url);
          requests.push({ url: url.toString(), headers: options.headers || {} });
          if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
          if (isPricingUrl(url)) return jsonResponse(200, {});
          if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
            catalogAttempt += 1;
            if (catalogAttempt === 1) throw timeoutError();
            return jsonResponse(200, { object: 'list', total: catalogModels.length, data: catalogModels });
          }
          assert.fail(`unexpected request: ${url}`);
        },
      });

      assert.deepEqual(delays, [1000], `expected one backoff of 1000; got ${JSON.stringify(delays)}`);
      assert.ok(!requests.some((r) => r.headers['x-portkey-provider']), 'a recovered catalog must not run a passthrough request');
      assert.equal(second.errors.length, 0);

      const rows = brain.listModelsByProvider(rowId);
      assert.equal(rows.length, 3);
      assert.ok(rows.every((row) => row.verification_status === 'live'), `catalog rows must be 'live'; got ${JSON.stringify(rows.map((r) => r.verification_status))}`);
      assert.ok(rows.every((row) => row.last_seen_at === '2026-09-09T01:00:00.000Z'), 'rows refreshed at the second run now');
    } finally {
      _setRetrySleepForTest(null);
    }
  });
});

test('a 503 retries per the schedule; a 429 with Retry-After: 2 sleeps 2000', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [{ slug: 'modal', provider: 'modal', name: 'Modal', status: 'active' }];
    const catalogModels = [{ id: '@modal/model-0' }];

    const delays = [];
    _setRetrySleepForTest(async (ms) => { delays.push(ms); });
    try {
      // (a) 503 twice then 200 -> succeeds with the fixed backoff.
      let attempt = 0;
      const run = (responses) => syncPortkeyGateways({
        brainApi: brain,
        now: '2026-09-09T00:00:00.000Z',
        fetchFn: async (url, options = {}) => {
          const parsed = new URL(url);
          if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
          if (isPricingUrl(url)) return jsonResponse(200, {});
          if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
            const next = responses[Math.min(attempt, responses.length - 1)];
            attempt += 1;
            return typeof next === 'function' ? next() : next;
          }
          assert.fail(`unexpected request: ${url}`);
        },
      });

      const a = await run([jsonResponse(503, {}), jsonResponse(503, {}), jsonResponse(200, { object: 'list', total: 1, data: catalogModels })]);
      assert.equal(a.errors.length, 0, 'two 503s then a 200 must succeed');
      assert.deepEqual(delays, [1000, 3000]);

      // (b) 429 with Retry-After: 2 then 200 -> the delay is 2000, not 1000.
      delays.length = 0;
      attempt = 0;
      const b = await run([jsonResponseWithHeaders(429, {}, { 'Retry-After': '2' }), jsonResponse(200, { object: 'list', total: 1, data: catalogModels })]);
      assert.equal(b.errors.length, 0, 'a 429 then a 200 must succeed');
      assert.deepEqual(delays, [2000]);
    } finally {
      _setRetrySleepForTest(null);
    }
  });
});

test('a catalog 403 is definitive — exactly ONE attempt, then the existing passthrough fallback', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [{ slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' }];

    const delays = [];
    _setRetrySleepForTest(async (ms) => { delays.push(ms); });
    try {
      const requests = [];
      const passthrough = [];
      const result = await syncPortkeyGateways({
        brainApi: brain,
        now: '2026-09-09T00:00:00.000Z',
        fetchFn: async (url, options = {}) => {
          const parsed = new URL(url);
          requests.push({ url: url.toString(), headers: options.headers || {} });
          if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
          if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
            return jsonResponse(403, { status: 'failure', message: 'Portkey Error: Forbidden' });
          }
          if (parsed.pathname === '/v1/models') {
            passthrough.push(url.toString());
            const slug = options.headers['x-portkey-provider'].replace(/^@/, '');
            return jsonResponse(200, { object: 'list', data: [{ id: `${slug}-model-1` }] });
          }
          if (isPricingUrl(url)) return jsonResponse(200, {});
          assert.fail(`unexpected request: ${url}`);
        },
      });

      const catalogRequests = requests.filter((r) => r.headers['x-portkey-fetch-integrated-models']);
      assert.equal(catalogRequests.length, 1, `a definitive 403 must not be retried; got ${catalogRequests.length}`);
      assert.deepEqual(delays, [], 'a definitive failure sleeps nothing');
      assert.equal(passthrough.length, 1, 'the passthrough fallback still runs for a definitive failure');
      assert.equal(result.errors.length, 0);
      const row = brain.getModelRegistryEntry(`${portkeyIntegrationRowId('portkey-gateway-prod', 'openai-marketplace')}:openai-marketplace-model-1`);
      assert.equal(row.verification_status, 'live-passthrough');
    } finally {
      _setRetrySleepForTest(null);
    }
  });
});

// This test SUPERSEDES its original premise. It used to assert that an
// ok empty listing is authoritative and disables the integration's rows; that
// is the defect this guards (an HTTP-200 catalog carrying nothing
// for a slug whose rows were enabled would sweep every integration to enabled=0 and
// hide its `portkey-int-*` route). The same fixture now asserts the floor:
// rows survive and the omission is reported as `catalog_empty`.
test('an ok catalog listing naming only another slug keeps this integration\'s enabled rows', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [{ slug: 'modal', provider: 'modal', name: 'Modal', status: 'active' }];
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');

    const first = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
        if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(200, { object: 'list', total: 2, data: [{ id: '@modal/model-0' }, { id: '@modal/model-1' }] });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });
    assert.equal(first.errors.length, 0);
    assert.equal(brain.listModelsByProvider(rowId).length, 2);

    const second = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T01:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
        if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
          // ok listing, but it names only ANOTHER slug — nothing for 'modal'.
          return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@anthropic/claude-x' }] });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });

    assert.equal(second.errors.length, 1, `a zero-model ok listing is reported; got ${JSON.stringify(second.errors)}`);
    assert.equal(second.errors[0].code, 'catalog_empty');
    assert.equal(second.errors[0].row_id, rowId);
    const rows = brain.getDb().prepare('SELECT model_id, enabled FROM model_registry WHERE provider_id = ?').all(rowId);
    assert.equal(rows.length, 2, 'no row deleted');
    assert.ok(rows.every((row) => row.enabled === 1), `an empty listing for a row with enabled models must change nothing; got ${JSON.stringify(rows)}`);
    const integration = second.integrations.find((item) => item.row_id === rowId);
    assert.equal(integration.disabled, 0);
    assert.match(String(integration.error), /0 models/);
  });
});

test('a passthrough listing that times out on every attempt reports and changes nothing', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [{ slug: 'modal', provider: 'modal', name: 'Modal', status: 'active' }];
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');
    const catalogModels = Array.from({ length: 2 }, (_, i) => ({ id: `@modal/model-${i}` }));

    // Seed two rows via a healthy sync first.
    const first = await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T00:00:00.000Z',
      fetchFn: async (url, options = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
        if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
          return jsonResponse(200, { object: 'list', total: catalogModels.length, data: catalogModels });
        }
        if (isPricingUrl(url)) return jsonResponse(200, {});
        assert.fail(`unexpected request: ${url}`);
      },
    });
    assert.equal(first.errors.length, 0);

    const delays = [];
    _setRetrySleepForTest(async (ms) => { delays.push(ms); });
    try {
      const passthrough = [];
      let catalog = 0;
      const second = await syncPortkeyGateways({
        brainApi: brain,
        now: '2026-09-09T01:00:00.000Z',
        fetchFn: async (url, options = {}) => {
          const parsed = new URL(url);
          if (parsed.pathname === '/v1/providers') return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
          if (isPricingUrl(url)) return jsonResponse(200, {});
          if (parsed.pathname === '/v1/models' && options.headers['x-portkey-fetch-integrated-models']) {
            catalog += 1;
            return jsonResponse(403, { status: 'failure', message: 'Portkey Error: Forbidden' });
          }
          if (parsed.pathname === '/v1/models') {
            passthrough.push(url.toString());
            throw timeoutError();
          }
          assert.fail(`unexpected request: ${url}`);
        },
      });

      assert.equal(catalog, 1, 'the definitive 403 is tried once');
      assert.equal(passthrough.length, 3, `the passthrough listing must be retried 3 times; got ${passthrough.length}`);
      assert.deepEqual(delays, [1000, 3000]);

      const rows = brain.getDb().prepare('SELECT model_id, enabled FROM model_registry WHERE provider_id = ?').all(rowId);
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.enabled === 1), `rows must be unchanged; got ${JSON.stringify(rows)}`);

      const errorEntry = second.errors.find((item) => item.row_id === rowId);
      assert.ok(errorEntry, `expected a result.errors entry; got ${JSON.stringify(second.errors)}`);
      // The error is the passthrough listing's own exhausted-retry message.
      assert.match(errorEntry.error, /aborted due to timeout/);
    } finally {
      _setRetrySleepForTest(null);
    }
  });
});

test('a caller-supplied fetchInit (the resolver probe) makes exactly ONE attempt', async () => {
  let attempts = 0;
  const result = await listPortkeyCatalogModels({
    baseUrl: 'https://api.portkey.ai/v1',
    apiKey: 'wk-key',
    fetchInit: { signal: { aborted: false } },
    fetchFn: async () => {
      attempts += 1;
      throw timeoutError();
    },
  });
  assert.equal(attempts, 1, `fetchInit must keep the probe single-shot; got ${attempts}`);
  assert.equal(result.ok, false);
  assert.equal(result.transient, true);
  assert.equal(result.attempts, 1);
});

// ---------------------------------------------------------------------------
// The catalog FLOOR. A zero-model `ok` listing is a signal, not a
// fact — it is never the truth for an integration that already has enabled
// rows (an HTTP 200 with zero entries
// while the control plane timed out would sweep every enabled row to
// disabled=0 and every `portkey-int-*` route would vanish from the provider feed).
// No counter, no backoff: the floor is a pure predicate on the current listing
// and the current rows.
// ---------------------------------------------------------------------------

const MODAL_PROVIDERS = [{ slug: 'modal', provider: 'modal', name: 'Modal', status: 'active' }];
const MODAL_CATALOG_MODELS = [{ id: '@modal/model-0' }, { id: '@modal/model-1' }, { id: '@modal/model-2' }];
const OTHER_SLUG_CATALOG_MODELS = [{ id: '@anthropic/claude-x' }];

// One full gateway sync whose catalog listing is exactly `catalogModels`.
function syncProviders({ brainApi = brain, now, providers = MODAL_PROVIDERS, catalogModels }) {
  return syncPortkeyGateways({
    brainApi,
    now,
    fetchFn: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/providers') {
        return jsonResponse(200, { object: 'list', total: providers.length, data: providers });
      }
      if (isPricingUrl(url)) return jsonResponse(200, {});
      if (parsed.pathname === '/v1/models') {
        return jsonResponse(200, { object: 'list', total: catalogModels.length, data: catalogModels });
      }
      return assert.fail(`unexpected request: ${url}`);
    },
  });
}

function enabledRowsOf(rowId) {
  return brain.getDb().prepare('SELECT model_id, enabled FROM model_registry WHERE provider_id = ? ORDER BY model_id').all(rowId);
}

function integrationMetaOf(rowId) {
  return JSON.parse(brain.getKv(`portkey_integration:${rowId}`) || '{}');
}

test('an ok catalog with the slug missing while 3 rows are enabled disables nothing and reports catalog_empty', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');

    const seedRun = await syncProviders({ now: '2026-09-09T00:00:00.000Z', catalogModels: MODAL_CATALOG_MODELS });
    assert.equal(seedRun.errors.length, 0, 'fixture: the seed listing is non-empty and clean');
    assert.equal(brain.listModelsByProvider(rowId).length, 3, 'fixture: 3 enabled rows');
    assert.equal(integrationMetaOf(rowId).last_success_at, '2026-09-09T00:00:00.000Z', 'fixture: last_success_at seeded');

    const { brain: sequencedBrain, events } = withWriteSequence(brain);
    const second = await syncProviders({
      brainApi: sequencedBrain,
      now: '2026-09-09T01:00:00.000Z',
      catalogModels: OTHER_SLUG_CATALOG_MODELS, // ok listing, but it names nothing for 'modal'
    });

    assert.equal(
      events.filter((event) => event.method === 'disableModelRegistryEntry').length,
      0,
      'a zero-model ok listing must never call disableModelRegistryEntry'
    );
    assert.equal(second.errors.length, 1, `expected exactly one error entry; got ${JSON.stringify(second.errors)}`);
    assert.equal(second.errors[0].row_id, rowId);
    assert.equal(second.errors[0].code, 'catalog_empty');

    const meta = integrationMetaOf(rowId);
    assert.match(String(meta.last_error), /0 models/, `last_error must name the zero-model listing; got ${JSON.stringify(meta.last_error)}`);
    assert.equal(meta.last_success_at, '2026-09-09T00:00:00.000Z', 'a reported empty listing must not restamp last_success_at');

    const rows = enabledRowsOf(rowId);
    assert.equal(rows.length, 3, 'no row deleted');
    assert.ok(rows.every((row) => row.enabled === 1), `rows kept; got ${JSON.stringify(rows)}`);
  });
});

test('the same empty ok listing with 0 enabled rows for the integration is a silent no-op', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');

    const { brain: sequencedBrain, events } = withWriteSequence(brain);
    const result = await syncProviders({ brainApi: sequencedBrain, now: '2026-09-09T00:00:00.000Z', catalogModels: OTHER_SLUG_CATALOG_MODELS });

    assert.equal(result.errors.length, 0, `an empty listing with no enabled rows is not an error; got ${JSON.stringify(result.errors)}`);
    assert.equal(events.filter((event) => event.method === 'disableModelRegistryEntry').length, 0);
    assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS n FROM model_registry WHERE provider_id = ?').get(rowId).n, 0, 'no registry row changes');
    const integration = result.integrations.find((item) => item.row_id === rowId);
    assert.equal(integration.models_seen, 0);
    assert.equal(integration.disabled, 0);
    assert.equal(integration.error, undefined, 'no error is reported for a 0-enabled-row integration');
    assert.equal(integrationMetaOf(rowId).last_success_at, '2026-09-09T00:00:00.000Z', 'the no-op still counts as a successful listing');
  });
});

test('a NON-empty listing omitting 1 of 3 rows disables exactly that row', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');

    const seedRun = await syncProviders({ now: '2026-09-09T00:00:00.000Z', catalogModels: MODAL_CATALOG_MODELS });
    assert.equal(seedRun.errors.length, 0);
    assert.equal(brain.listModelsByProvider(rowId).length, 3);

    const second = await syncProviders({
      now: '2026-09-09T01:00:00.000Z',
      catalogModels: [{ id: '@modal/model-0' }, { id: '@modal/model-2' }], // model-1 omitted
    });

    assert.equal(second.errors.length, 0, `a non-empty listing is authoritative; got ${JSON.stringify(second.errors)}`);
    const byModel = Object.fromEntries(enabledRowsOf(rowId).map((row) => [row.model_id, row.enabled]));
    assert.deepEqual(byModel, { 'model-0': 1, 'model-1': 0, 'model-2': 1 }, `omitted row disabled, the rest enabled; got ${JSON.stringify(byModel)}`);
    const integration = second.integrations.find((item) => item.row_id === rowId);
    assert.equal(integration.models_seen, 2);
    assert.equal(integration.disabled, 1);
  });
});

test('the floor logs exactly one catalog_empty line per integration per run, with status/total/data', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const providers = [
      { slug: 'modal', provider: 'modal', name: 'Modal', status: 'active' },
      { slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' },
    ];
    const modalRow = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');
    const anthropicRow = portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic');

    const seedRun = await syncProviders({ now: '2026-09-09T00:00:00.000Z', providers, catalogModels: [{ id: '@modal/model-0' }, { id: '@anthropic/claude-0' }] });
    assert.equal(seedRun.errors.length, 0);
    assert.equal(brain.listModelsByProvider(modalRow).length, 1);
    assert.equal(brain.listModelsByProvider(anthropicRow).length, 1);

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.map((a) => String(a)).join(' ')); };
    let second;
    try {
      second = await syncProviders({
        now: '2026-09-09T01:00:00.000Z',
        providers,
        catalogModels: [{ id: '@bedrock/only-model' }], // 200, total 1 — empty for BOTH integrations
      });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(second.errors.length, 2, 'both integrations are reported');
    const floorLines = warnings.filter((line) => line.includes('[portkey-sync] catalog_empty'));
    assert.equal(floorLines.length, 2, `exactly one line per integration per run; got ${JSON.stringify(floorLines)}`);
    assert.ok(floorLines.some((line) => line.startsWith(`[portkey-sync] catalog_empty slug=modal row=${modalRow} enabled=1 status=200 total=1 data=0`)), `modal line; got ${JSON.stringify(floorLines)}`);
    assert.ok(floorLines.some((line) => line.startsWith(`[portkey-sync] catalog_empty slug=anthropic row=${anthropicRow} enabled=1 status=200 total=1 data=0`)), `anthropic line; got ${JSON.stringify(floorLines)}`);
  });
});

test('20 alternating empty/non-empty passes never leave the registry empty', async () => {
  await withBrainDb(async () => {
    seedGatewayRow({ id: 'portkey-gateway-prod', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key' });
    const rowId = portkeyIntegrationRowId('portkey-gateway-prod', 'modal');

    for (let pass = 0; pass < 20; pass += 1) {
      const nonEmpty = pass % 2 === 0;
      await syncProviders({
        now: `2026-09-09T${String(pass).padStart(2, '0')}:00:00.000Z`,
        catalogModels: nonEmpty ? MODAL_CATALOG_MODELS : OTHER_SLUG_CATALOG_MODELS,
      });
      // Whatever pass we are on, the last non-empty listing stands: exactly its
      // 3 models, all enabled, never an emptied integration.
      const enabled = brain.listModelsByProvider(rowId);
      assert.deepEqual(
        enabled.map((row) => row.model_id).sort(),
        ['model-0', 'model-1', 'model-2'],
        `pass ${pass} (${nonEmpty ? 'non-empty' : 'empty'}) must leave the last non-empty listing in place`
      );
      assert.ok(enabled.every((row) => row.enabled === 1), `pass ${pass} rows must stay enabled`);
    }
  });
});

