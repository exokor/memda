'use strict';

// "verified" must mean at least one LIVE registry
// row (source='portkey') under a Portkey row of that type — not any enabled
// registry row. Before this change, getVerifiedPortkeyProviderTypes counted
// any enabled row, including pricing-catalog rows (source='portkey_catalog'),
// so the policy setter would accept a type that could never actually serve a
// request through the gateway (an earlier failure this change closes).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { blockExternalNetwork } = require('../tests/helpers/block-external-network');
const brain = require('../brain');
const { drainResolutions } = require('../llm/portkey-resolve');
const { handleModelAdminApi } = require('../http/model-admin');
const { portkeyIntegrationRowId } = require('../llm/portkey');
// Remove
// leaves nothing behind + discovery keeps integration/workspace identity.
const { generateRouteGroups, listRouteGroups, routeGroupId } = require('../llm/route-groups');
const { getFallbackPolicy, seedFallbackRoutes } = require('../llm/routing-policy');
const { upsertIntegrationRow, readIntegrationMeta } = require('../llm/portkey-sync');

// Creates kick a background host resolution whose default probe is the real
// global fetch; block anything that would leave the process.
const FIXTURE_HOSTS = ['gw-b.example', 'real-data-plane.example'];
let guard;
test.before(() => { guard = blockExternalNetwork(); });
test.after(() => { guard.restore(); });

function makeJsonReq(method, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers: {},
    body: '',
    done,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
    },
    end(chunk) {
      if (chunk) this.body += chunk.toString();
      resolveDone();
    },
  };
}

async function dispatch(pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return {
    status: res.statusCode,
    body: JSON.parse(res.body || '{}'),
  };
}

function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-portkey-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  return (async () => {
    try {
      await fn();
    } finally {
      // A create/PATCH kicks a host resolution that outlives the
      // request — let it finish before the DB it writes to goes away.
      await drainResolutions();
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function seedGatewayCredential(id, { baseUrl = 'https://api.portkey.ai/v1', apiKey = 'unit-portkey-key' } = {}) {
  brain.upsertModelProvider({
    id,
    name: `Portkey Gateway (${id})`,
    type: 'portkey_gateway',
    baseUrl,
    apiKeyEncrypted: apiKey,
    customHeaders: JSON.stringify({}),
    enabled: 1,
  });
}

function seedIntegration({ gatewayId, slug, type, models = [] }) {
  const gateway = brain.getModelProviderWithKey(gatewayId);
  const rowId = portkeyIntegrationRowId(gatewayId, slug);
  brain.upsertModelProvider({
    id: rowId,
    name: `${type} via ${gateway.name}`,
    type,
    baseUrl: gateway.base_url,
    apiKeyEncrypted: gateway.api_key_encrypted,
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${rowId}`, JSON.stringify({
    gateway_id: gatewayId,
    slug,
    created_at: new Date().toISOString(),
    last_success_at: new Date().toISOString(),
    last_error: '',
  }));
  for (const modelId of models) {
    brain.upsertModelRegistryEntry({
      id: `${rowId}:${modelId}`,
      providerId: rowId,
      modelId,
      displayName: modelId,
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
    });
  }
  return rowId;
}

test('provider-route-policy portkey is rejected (409) when the only OpenAI Portkey row owns just a pricing-catalog model', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }),
      enabled: 1,
    });
    // Pricing-catalog row only — upsertModelRegistryEntry still accepts
    // source:'portkey_catalog' (nothing rejects writing it, only the
    // verification gate must stop treating it as "verified").
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-prod:@openai-marketplace/gpt-5.6-sol',
      providerId: 'openai-portkey-prod',
      modelId: '@openai-marketplace/gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey_catalog',
      gatewayType: 'portkey',
      verificationStatus: 'catalog',
    });

    const policy = await dispatch('/api/models/provider-route-policy', 'POST', {
      type: 'openai',
      policy: 'portkey',
    });
    assert.strictEqual(policy.status, 409);
    assert.strictEqual(policy.body.code, 'portkey_provider_not_verified');
  });
});

test('provider-route-policy portkey is accepted (200) once the row owns a live registry model', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-prod:@openai-marketplace/gpt-5.6-sol',
      providerId: 'openai-portkey-prod',
      modelId: '@openai-marketplace/gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
    });

    require('../llm/model-identity').rebuildIdentityMap(brain);
    const policy = await dispatch('/api/models/provider-route-policy', 'POST', {
      type: 'openai',
      policy: 'portkey',
    });
    assert.strictEqual(policy.status, 200);
    assert.strictEqual(policy.body.policy, 'portkey');
  });
});

test('a live-passthrough source also counts as verified', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'anthropic-portkey-prod',
      name: 'Anthropic via Portkey',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@anthropic-prod' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-portkey-prod:@anthropic-prod/claude-sonnet-4-6',
      providerId: 'anthropic-portkey-prod',
      modelId: '@anthropic-prod/claude-sonnet-4-6',
      displayName: 'claude-sonnet-4-6',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live-passthrough',
    });
    require('../llm/model-identity').rebuildIdentityMap(brain);

    const policy = await dispatch('/api/models/provider-route-policy', 'POST', {
      type: 'anthropic',
      policy: 'portkey',
    });
    assert.strictEqual(policy.status, 200);
  });
});

test('apply-all sets portkey only for types with a live row and resets the rest to auto', async () => {
  await withBrainDb(async () => {
    // openai: live row -> should end up on 'portkey'.
    brain.upsertModelProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-prod:@openai-marketplace/gpt-5.6-sol',
      providerId: 'openai-portkey-prod',
      modelId: '@openai-marketplace/gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
    });

    // deepseek: only a pricing-catalog row -> must be skipped and reset to auto.
    brain.upsertModelProvider({
      id: 'deepseek-portkey-prod',
      name: 'DeepSeek via Portkey',
      type: 'deepseek',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@deepseek-prod' }),
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'deepseek-portkey-prod:@deepseek-prod/deepseek-v4',
      providerId: 'deepseek-portkey-prod',
      modelId: '@deepseek-prod/deepseek-v4',
      displayName: 'deepseek-v4',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey_catalog',
      gatewayType: 'portkey',
      verificationStatus: 'catalog',
    });
    // Force deepseek's policy to 'portkey' first, as if it verified earlier
    // and has since regressed to catalog-only; apply-all must reset it.
    // brain.setProviderRoutePolicy is a raw setter (no verification gate —
    // that gate lives only in the HTTP handler), so this bypasses it on purpose.
    brain.setProviderRoutePolicy({ type: 'deepseek', policy: 'portkey' });

    const apply = await dispatch('/api/models/portkey/apply-all', 'POST', {});
    assert.strictEqual(apply.status, 200);
    assert.deepStrictEqual(apply.body.provider_types, ['openai']);
    assert.deepStrictEqual(apply.body.skipped_provider_types, ['deepseek']);

    const openaiPolicy = brain.getProviderRoutePolicy('openai');
    const deepseekPolicy = brain.getProviderRoutePolicy('deepseek');
    assert.strictEqual(openaiPolicy, 'portkey');
    assert.strictEqual(deepseekPolicy, 'auto');
  });
});

// Maker data on the server. Fixture mirrors the
// catalog fixture in tests/model-roles.test.js.
function seedMakerCatalog() {
  const gw = 'https://gateway.example.test/v1';
  const provider = (id, name, type, baseUrl) => brain.upsertModelProvider({ id, name, type, baseUrl, apiKeyEncrypted: 'unit-key', enabled: 1 });
  provider('deepseek-default', 'DeepSeek', 'deepseek', null);
  provider('gw-fireworks', 'Fireworks (Portkey)', 'fireworks-ai', gw);
  provider('gw-bedrock', 'Bedrock (Portkey)', 'bedrock', gw);
  provider('anthropic-default', 'Anthropic', 'anthropic', null);
  const row = (providerId, modelId, source) => brain.upsertModelRegistryEntry({
    id: `${providerId}:${modelId}`, providerId, modelId, displayName: modelId, capabilities: ['chat', 'tools'], enabled: true, source,
  });
  row('deepseek-default', 'deepseek-v4-pro', 'manual');
  row('gw-fireworks', 'accounts/fireworks/models/deepseek-v4-pro', 'portkey');
  row('gw-bedrock', 'us.anthropic.claude-sonnet-4-6-v1:0', 'portkey');
  row('anthropic-default', 'claude-sonnet-4-6', 'manual');
  row('gw-fireworks', 'accounts/fireworks/models/llama-v3p3-70b-instruct', 'portkey');
  require('../llm/model-identity').rebuildIdentityMap(brain);
}

test('grouped projection returns makers[] and per-route connection_kind/provider_name/preferred, honouring a route pref', async () => {
  await withBrainDb(async () => {
    seedMakerCatalog();
    const filtered = await dispatch('/api/models/identity?projection=grouped&maker=deepseek', 'GET');
    assert.strictEqual(filtered.status, 200, JSON.stringify(filtered.body));
    const ds = filtered.body.makers.find((m) => m.maker === 'deepseek');
    assert.deepStrictEqual(
      { identity_count: ds.identity_count, route_count: ds.route_count, has_direct: ds.has_direct, has_gateway: ds.has_gateway, direct_provider_types: ds.direct_provider_types, route_policy: ds.route_policy },
      { identity_count: 1, route_count: 2, has_direct: true, has_gateway: true, direct_provider_types: ['deepseek'], route_policy: 'auto' },
    );
    assert.ok(typeof ds.display === 'string' && ds.display);
    assert.ok(filtered.body.makers.find((m) => m.maker === 'anthropic').has_gateway);
    const identity = filtered.body.identities.find((i) => i.identity_id === 'deepseek/deepseek-v4-pro');
    assert.strictEqual(identity.routes.length, 2);
    for (const route of identity.routes) {
      assert.ok(['direct', 'portkey'].includes(route.connection_kind));
      assert.ok('provider_name' in route && typeof route.preferred === 'boolean');
    }
    assert.strictEqual(identity.routes.filter((r) => r.preferred).length, 1);
    assert.strictEqual(identity.routes.find((r) => r.provider_id === 'gw-fireworks').connection_kind, 'portkey');
    assert.strictEqual(identity.routes.find((r) => r.provider_id === 'deepseek-default').connection_kind, 'direct');
    assert.strictEqual(identity.routes.find((r) => r.provider_id === 'gw-fireworks').provider_name, 'Fireworks (Portkey)');

    // makers[] is present on the unfiltered summary shape too.
    const unfiltered = await dispatch('/api/models/identity?projection=grouped', 'GET');
    assert.ok(Array.isArray(unfiltered.body.makers) && unfiltered.body.makers.length >= 3);

    // A route pref makes the pinned route the preferred one.
    require('../brain/model-identity-store').putRoutePref(brain.getDb(), 'deepseek/deepseek-v4-pro', 'gw-fireworks:accounts/fireworks/models/deepseek-v4-pro');
    const pinned = await dispatch('/api/models/identity?projection=grouped&identity_id=deepseek%2Fdeepseek-v4-pro', 'GET');
    const routes = pinned.body.identities[0].routes;
    assert.deepStrictEqual(routes.filter((r) => r.preferred).map((r) => r.provider_id), ['gw-fireworks']);

    // With the pin gone, policy 'portkey' prefers the gateway route; 'direct' the native one.
    brain.getDb().prepare('DELETE FROM model_identity_route_pref').run();
    brain.setProviderRoutePolicy({ type: 'deepseek', policy: 'portkey' });
    const viaPolicy = await dispatch('/api/models/identity?projection=grouped&identity_id=deepseek%2Fdeepseek-v4-pro', 'GET');
    assert.deepStrictEqual(viaPolicy.body.identities[0].routes.filter((r) => r.preferred).map((r) => r.provider_id), ['gw-fireworks']);
    brain.setProviderRoutePolicy({ type: 'deepseek', policy: 'direct' });
    const viaDirect = await dispatch('/api/models/identity?projection=grouped&identity_id=deepseek%2Fdeepseek-v4-pro', 'GET');
    assert.deepStrictEqual(viaDirect.body.identities[0].routes.filter((r) => r.preferred).map((r) => r.provider_id), ['deepseek-default']);
  });
});

test('provider-route-policy portkey is gated by the maker having a portkey-sourced row under ANY provider type', async () => {
  await withBrainDb(async () => {
    seedMakerCatalog();
    const ok = await dispatch('/api/models/provider-route-policy', 'POST', { type: 'deepseek', policy: 'portkey' });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.strictEqual(brain.getProviderRoutePolicy('deepseek'), 'portkey');
    // Moonshot has no portkey-sourced row at all.
    brain.upsertModelProvider({ id: 'moonshot-default', name: 'Moonshot', type: 'moonshot', apiKeyEncrypted: 'unit-key', enabled: 1 });
    brain.upsertModelRegistryEntry({ id: 'moonshot-default:kimi-k2', providerId: 'moonshot-default', modelId: 'kimi-k2', displayName: 'kimi-k2', capabilities: ['chat'], enabled: true, source: 'manual' });
    require('../llm/model-identity').rebuildIdentityMap(brain);
    const refused = await dispatch('/api/models/provider-route-policy', 'POST', { type: 'moonshot', policy: 'portkey' });
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.code, 'portkey_provider_not_verified');
  });
});

// The generic gateway admin API —
// buildGatewaySummary's per-gateway payload, the manual "Add integration"
// fallback, and the "Discover" button surfacing AB03 verbatim.

test('GET /api/models/gateways — contoso shape is connected with an exact model count and no catalog_* fields', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-contoso', { apiKey: 'unit-contoso-key' });
    const rowId = 'portkey-int-contoso-anthropic-prod';
    brain.upsertModelProvider({
      id: rowId,
      name: 'anthropic via contoso',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-contoso-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@anthropic-prod' }),
      enabled: 1,
    });
    brain.setKv('portkey_integration:' + rowId, JSON.stringify({
      gateway_id: 'portkey-gateway-contoso',
      slug: 'anthropic-prod',
      created_at: new Date().toISOString(),
      last_success_at: new Date().toISOString(),
      last_error: '',
    }));
    for (let i = 0; i < 11; i += 1) {
      brain.upsertModelRegistryEntry({
        id: `${rowId}:claude-model-${i}`,
        providerId: rowId,
        modelId: `claude-model-${i}`,
        displayName: `claude-model-${i}`,
        capabilities: ['chat'],
        enabled: true,
        source: 'portkey',
        gatewayType: 'portkey',
        verificationStatus: 'live',
      });
    }

    const gateways = await dispatch('/api/models/gateways', 'GET');
    assert.strictEqual(gateways.status, 200);
    const contoso = gateways.body.gateways.find((g) => g.id === 'portkey-gateway-contoso');
    assert.ok(contoso, 'expected the contoso gateway in the payload');
    assert.strictEqual(contoso.connected, true);
    assert.strictEqual(contoso.integrations.length, 1);
    assert.strictEqual(contoso.integrations[0].gateway_model_count, 11);
    assert.strictEqual(JSON.stringify(contoso).includes('catalog_model_count'), false);
    assert.strictEqual(JSON.stringify(contoso).includes('catalog_status'), false);

    // A gateway the sync flagged with a control-plane-vs-data-plane 033 is
    // never "connected" and carries the code verbatim in key_scope.
    seedGatewayCredential('portkey-gateway-033', { apiKey: 'unit-033-key' });
    brain.setKv('portkey_gateway:portkey-gateway-033:needs_data_plane_url', '1');
    brain.setKv('portkey_gateway:portkey-gateway-033:key_scope', JSON.stringify({
      can_list_providers: true,
      can_list_catalog: false,
      code: '033',
      checked_at: new Date().toISOString(),
    }));

    const gateways2 = await dispatch('/api/models/gateways', 'GET');
    const flagged = gateways2.body.gateways.find((g) => g.id === 'portkey-gateway-033');
    assert.ok(flagged, 'expected the 033 gateway in the payload');
    assert.strictEqual(flagged.connected, false);
    assert.strictEqual(flagged.needs_data_plane_url, true);
    assert.strictEqual(flagged.key_scope.code, '033');
  });
});

test('POST .../integrations with a slug the gateway rejects returns 422 slug_not_valid and writes no row', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-prod');
    const originalFetch = global.fetch;
    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ message: 'nope is not valid' }) });
    try {
      const res = await dispatch('/api/models/gateways/portkey/integrations', 'POST', {
        gatewayId: 'portkey-gateway-prod',
        slug: 'nope',
      });
      assert.strictEqual(res.status, 422);
      assert.strictEqual(res.body.code, 'slug_not_valid');
      assert.strictEqual(res.body.upstream_status, 400);
      assert.strictEqual(
        brain.listModelProviders().some((provider) => provider.id.includes('nope')),
        false,
        'a rejected slug must never land a row'
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('POST .../discover surfaces AB03 verbatim instead of an empty catalog', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-prod');
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: { code: 'AB03', message: 'missing scope virtual_keys.list' } }),
    });
    try {
      const res = await dispatch('/api/models/gateways/portkey/discover', 'POST', { gatewayId: 'portkey-gateway-prod' });
      assert.strictEqual(res.body.ok, false);
      assert.strictEqual(res.body.code, 'AB03');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('POST .../gateways/portkey/integrations 404s for an unknown gateway, 400s for a missing slug', async () => {
  await withBrainDb(async () => {
    const missingGateway = await dispatch('/api/models/gateways/portkey/integrations', 'POST', {
      gatewayId: 'portkey-gateway-does-not-exist',
      slug: 'anthropic-prod',
    });
    assert.strictEqual(missingGateway.status, 404);
    assert.strictEqual(missingGateway.body.error, 'gateway not found');

    seedGatewayCredential('portkey-gateway-prod');
    const missingSlug = await dispatch('/api/models/gateways/portkey/integrations', 'POST', {
      gatewayId: 'portkey-gateway-prod',
    });
    assert.strictEqual(missingSlug.status, 400);
  });
});

// The per-card Remove button must delete
// exactly the ONE gateway it targets — a sibling gateway's credential,
// integrations, and models must survive, and route policy must only reset
// for a vendor type that was served EXCLUSIVELY by the deleted gateway.
test('DELETE /api/models/gateways/portkey/:gatewayId deletes only that gateway, leaving a sibling gateway intact', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-a');
    const aRowId = seedIntegration({ gatewayId: 'portkey-gateway-a', slug: 'openai-a', type: 'openai', models: ['gpt-a'] });
    seedGatewayCredential('portkey-gateway-b');
    const bRowId = seedIntegration({ gatewayId: 'portkey-gateway-b', slug: 'anthropic-b', type: 'anthropic', models: ['claude-b'] });

    brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });
    brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });

    const res = await dispatch('/api/models/gateways/portkey/portkey-gateway-a', 'DELETE');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.gateway_id, 'portkey-gateway-a');
    assert.strictEqual(res.body.deleted_integrations, 1);
    assert.strictEqual(res.body.deleted_models, 1);

    // A: gateway credential, integration, and models are gone.
    assert.strictEqual(brain.getModelProviderWithKey('portkey-gateway-a'), null);
    assert.strictEqual(brain.getModelProviderWithKey(aRowId), null);
    assert.strictEqual((brain.listModelsByProvider(aRowId) || []).length, 0);
    // A's exclusive type resets to auto; B's type (never touched) stays portkey.
    assert.strictEqual(brain.getProviderRoutePolicy('openai'), 'auto');
    assert.strictEqual(brain.getProviderRoutePolicy('anthropic'), 'portkey');

    // B: gateway credential, integration, and models are untouched.
    const gatewayB = brain.getModelProviderWithKey('portkey-gateway-b');
    assert.ok(gatewayB, 'gateway B must survive deleting gateway A');
    const integrationB = brain.getModelProviderWithKey(bRowId);
    assert.ok(integrationB, 'integration B must survive deleting gateway A');
    assert.strictEqual((brain.listModelsByProvider(bRowId) || []).length, 1);

    const gateways = await dispatch('/api/models/gateways', 'GET');
    assert.strictEqual(gateways.body.gateways.length, 1);
    assert.strictEqual(gateways.body.gateways[0].id, 'portkey-gateway-b');
  });
});

test('DELETE /api/models/gateways/portkey/:gatewayId 404s for an unknown gateway id', async () => {
  await withBrainDb(async () => {
    const res = await dispatch('/api/models/gateways/portkey/does-not-exist', 'DELETE');
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.error, 'gateway not found');
  });
});

// Remove must DELETE its kv keys, not blank them —
// remove any stale route group whose targets were only this gateway's rows,
// and delete the deleted rows' routes from the stored list
// in the same transaction.
test('DELETE /api/models/gateways/portkey/:gatewayId deletes kv (not blanks), stale route groups, and the deleted rows\' routes', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-a');
    const row1 = seedIntegration({ gatewayId: 'portkey-gateway-a', slug: 'openai-a', type: 'openai', models: ['gpt-shared'] });
    const row2 = seedIntegration({ gatewayId: 'portkey-gateway-a', slug: 'openai-b', type: 'openai', models: ['gpt-shared'] });
    brain.setKv('portkey_gateway:portkey-gateway-a:control_plane_url', 'https://api.portkey.ai/v1');
    brain.setKv('portkey_gateway:portkey-gateway-a:needs_data_plane_url', '');
    brain.setKv('portkey_gateway:portkey-gateway-a:key_scope', JSON.stringify({ can_list_catalog: true }));

    const groupId = routeGroupId('openai', 'gpt-shared');
    const generated = generateRouteGroups(brain, { gatewayId: 'portkey-gateway-a' });
    assert.strictEqual(generated.created, 1);
    assert.ok(listRouteGroups(brain).some((g) => g.id === groupId), 'route group must exist before Remove');

    seedFallbackRoutes({ brain, env: {}, isCliAvailable: () => false });
    const listedBefore = brain.getModelRoutingPolicy('default').routes.effective.map((route) => route.provider_id);
    assert.ok(listedBefore.some((pid) => pid === row1 || pid === row2), 'fixture: a row of the gateway is in the stored list before Remove');

    const res = await dispatch('/api/models/gateways/portkey/portkey-gateway-a', 'DELETE');
    assert.strictEqual(res.status, 200);

    const kvKeys = [
      'portkey_gateway:portkey-gateway-a:control_plane_url',
      'portkey_gateway:portkey-gateway-a:needs_data_plane_url',
      'portkey_gateway:portkey-gateway-a:key_scope',
      `portkey_integration:${row1}`,
      `portkey_integration:${row2}`,
    ];
    for (const key of kvKeys) {
      assert.strictEqual(brain.getKv(key), null, `${key} must be absent, not ''`);
    }

    assert.strictEqual(listRouteGroups(brain).some((g) => g.id === groupId), false, 'stale route group must be gone');

    const policy = getFallbackPolicy({ brain, env: {}, isCliAvailable: () => false });
    const allRoutes = [...policy.routes, ...policy.available, ...brain.getModelRoutingPolicy('default').routes.effective];
    const namesRemovedRow = allRoutes.some((route) => {
      const pid = route.provider_id || route.providerId;
      return pid === row1 || pid === row2;
    });
    assert.strictEqual(namesRemovedRow, false, 'no route may name a deleted row');
  });
});

// Model-admin GETs are served by the brain-read-worker, which holds the brain
// DB via initReadonlyDb (readonly + query_only=ON) — there even a no-op
// INSERT OR IGNORE throws "attempt to write a readonly database".
// Before the first seed the GET answers 200 with the
// computed preview flagged seeded:false and writes NOTHING; once the owner has seeded it,
// the same GET serves the stored list.
test('read-only brain: GET gateways and routing-policy answer 200; unseeded = preview, nothing written', async () => {
  await withBrainDb(async () => {
    const dbPath = brain.getDbPath();
    seedGatewayCredential('portkey-gateway-ro');
    const rowId = seedIntegration({ gatewayId: 'portkey-gateway-ro', slug: 'anthropic-ro', type: 'anthropic', models: ['claude-ro'] });
    // Populate the identity map while the brain is
    // still writable -- rebuildIdentityMap is the one writer and must run
    // BEFORE the switch to the readonly (query_only=ON) connection below.
    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    brain.closeDb(true);
    brain.initReadonlyDb(dbPath);

    const counts = () => ({
      routes: brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_routing_policy_routes').get().c,
      policies: brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_routing_policies').get().c,
    });
    const before = counts();

    const gateways = await dispatch('/api/models/gateways', 'GET');
    assert.strictEqual(gateways.status, 200, JSON.stringify(gateways.body));
    const gw = gateways.body.gateways.find((g) => g.id === 'portkey-gateway-ro');
    assert.ok(gw, 'expected the seeded gateway in the payload');
    assert.ok(Array.isArray(gw.serving.types));

    const preview = await dispatch('/api/models/routing-policy', 'GET');
    assert.strictEqual(preview.status, 200, JSON.stringify(preview.body));
    assert.strictEqual(preview.body.seeded, false, 'unseeded: the computed preview');
    assert.strictEqual(preview.body.routes[0]?.provider_id, rowId);
    assert.deepStrictEqual(counts(), before, 'the read-only GETs wrote nothing (row counts unchanged)');

    // The two new identity GETs must also
    // answer 200 over the same stale, query_only=ON snapshot -- if either
    // handler ever tried a write (even a no-op INSERT OR IGNORE) this would
    // 500 with "attempt to write a readonly database", exactly like the
    // gateways/routing-policy case above. The unfiltered GET
    // now returns identity SUMMARIES (no routes[]), so the readonly
    // assertion checks the summary shape; a filtered GET (identity_id)
    // covers the routes-bearing shape over the same readonly snapshot.
    const identity = await dispatch('/api/models/identity?projection=grouped', 'GET');
    assert.strictEqual(identity.status, 200, JSON.stringify(identity.body));
    assert.ok(identity.body.identities.some((entry) => entry.route_count > 0));
    assert.ok(identity.body.makers.some((entry) => entry.maker === 'anthropic'), 'makers[] over a read-only brain');

    const identityFiltered = await dispatch(`/api/models/identity?projection=grouped&identity_id=${encodeURIComponent('anthropic/claude-ro')}`, 'GET');
    assert.strictEqual(identityFiltered.status, 200, JSON.stringify(identityFiltered.body));
    assert.ok(identityFiltered.body.identities.some((entry) => entry.routes && entry.routes.some((route) => route.registry_id === `${rowId}:claude-ro`)));

    const pending = await dispatch('/api/models/identity/pending', 'GET');
    assert.strictEqual(pending.status, 200, JSON.stringify(pending.body));
    assert.ok(Array.isArray(pending.body.proposals));
  });
});

test('read-only brain: once the owner has seeded the list, the routing-policy GET serves the stored list', async () => {
  await withBrainDb(async () => {
    const dbPath = brain.getDbPath();
    seedGatewayCredential('portkey-gateway-ro2');
    const rowId = seedIntegration({ gatewayId: 'portkey-gateway-ro2', slug: 'anthropic-ro2', type: 'anthropic', models: ['claude-ro2'] });
    seedFallbackRoutes({ brain, env: {}, isCliAvailable: () => false });
    brain.closeDb(true);
    brain.initReadonlyDb(dbPath);
    const stored = await dispatch('/api/models/routing-policy', 'GET');
    assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
    assert.strictEqual(stored.body.seeded, true);
    assert.strictEqual(stored.body.persisted, true);
    assert.strictEqual(stored.body.default?.candidate?.provider_id, rowId);
  });
});
test('upsertIntegrationRow persists integration_id/workspace_id only when the control-plane item has them', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-c');
    const gateway = brain.getModelProviderWithKey('portkey-gateway-c');
    const rows = [];

    upsertIntegrationRow(brain, gateway, {
      slug: 'openai-with-identity',
      provider: 'openai',
      name: 'OpenAI',
      status: 'active',
      integration_id: 'int-1',
      workspace_id: 'ws-1',
    }, rows, new Date().toISOString());
    const withIdRowId = portkeyIntegrationRowId('portkey-gateway-c', 'openai-with-identity');
    const withIdMeta = readIntegrationMeta(brain, withIdRowId);
    assert.strictEqual(withIdMeta.integration_id, 'int-1');
    assert.strictEqual(withIdMeta.workspace_id, 'ws-1');

    upsertIntegrationRow(brain, gateway, {
      slug: 'openai-no-identity',
      provider: 'openai',
      name: 'OpenAI 2',
      status: 'active',
    }, rows, new Date().toISOString());
    const noIdRowId = portkeyIntegrationRowId('portkey-gateway-c', 'openai-no-identity');
    const noIdMeta = readIntegrationMeta(brain, noIdRowId);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(noIdMeta, 'integration_id'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(noIdMeta, 'workspace_id'), false);
  });
});

// `upsertPortkeyGateway` used to purge every zero-model
// Portkey row of EVERY gateway before writing. `isPortkeyProviderRow` is true
// for the new integration rows and `listModelsByProvider` only counts
// enabled=1 rows, so adding gateway B (or merely saving A's data-plane URL)
// deleted every freshly discovered integration that had no live model yet.
test('POST /api/models/gateways/portkey (create B) leaves gateway A\'s zero-model integration row intact', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-a');
    const aRowId = seedIntegration({ gatewayId: 'portkey-gateway-a', slug: 'openai-a', type: 'openai', models: [] });
    assert.strictEqual((brain.listModelsByProvider(aRowId) || []).length, 0, 'fixture: A has no live model yet');

    const res = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'Second Workspace',
      apiKey: 'unit-portkey-key-b',
      baseUrl: 'https://gw-b.example/v1',
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);

    assert.ok(brain.getModelProviderWithKey(aRowId), 'gateway A\'s zero-model integration row must survive creating gateway B');
    assert.ok(brain.getModelProviderWithKey('portkey-gateway-a'), 'gateway A\'s credential must survive');
    assert.ok(brain.getKv(`portkey_integration:${aRowId}`), 'gateway A\'s integration kv must survive');
  });
});

// "Save data-plane URL" is the one endpoint that MUST be
// gateway-scoped and was the only one that wasn't — it recomputed the row id
// from the label, which does not round-trip for a gateway whose name isn't
// `Portkey Gateway (<label>)`. The mismatch targeted a non-existent id, found
// no existing row, and threw "Portkey API key required" (400).
test('POST /api/models/gateways/portkey with gatewayId updates a gateway whose name does not match the label convention', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'portkey-gateway-example',
      name: 'Example Corp Portkey',            // NOT `Portkey Gateway (<label>)`
      type: 'portkey_gateway',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({}),
      enabled: 1,
    });
    brain.setKv('portkey_gateway:portkey-gateway-example:needs_data_plane_url', '1');

    const res = await dispatch('/api/models/gateways/portkey', 'POST', {
      gatewayId: 'portkey-gateway-example',
      baseUrl: 'https://real-data-plane.example/v1',
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.provider.id, 'portkey-gateway-example');
    // The row keeps its id AND its name (no label was supplied).
    assert.strictEqual(res.body.provider.name, 'Example Corp Portkey');

    const row = brain.getModelProviderWithKey('portkey-gateway-example');
    assert.strictEqual(row.base_url, 'https://real-data-plane.example/v1');
    assert.strictEqual(row.api_key_encrypted, 'unit-portkey-key', 'the existing key is preserved');
    // Typing a URL no longer clears the 033 flag on input —
    // only a probe result may clear it, so the create starts a
    // resolution instead of declaring the problem fixed. (The "not cleared
    // on input" half is pinned deterministically, with the probe held open,
    // in model-admin-portkey-gateway-identity.test.js.)
    assert.strictEqual(res.body.resolution_started, true);
    assert.strictEqual(res.body.state, 'resolving');
    // No second, label-derived gateway row was fabricated.
    const gateways = brain.listModelProviders().filter((p) => p.type === 'portkey_gateway');
    assert.strictEqual(gateways.length, 1);
  });
});

// "Discover" returned the provider list and wrote NOTHING —
// integration rows only appeared after "Sync now", so the click looked like a
// no-op. It now upserts one integration row per discovered provider through
// the SAME writer sync uses, and records the key's discovery scope.
test('POST /api/models/gateways/portkey/discover upserts one integration row per discovered provider', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-prod');

    const urls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({
        total: 2,
        data: [
          { slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI Marketplace', status: 'active', integration_id: 'i1', workspace_id: 'w1' },
          { slug: 'anthropic-prod', provider: 'anthropic', name: 'Anthropic Prod', status: 'active', integration_id: 'i2', workspace_id: 'w1' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    let res;
    try {
      res = await dispatch('/api/models/gateways/portkey/discover', 'POST', { gatewayId: 'portkey-gateway-prod' });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.providers.length, 2);
    assert.strictEqual(res.body.rows.length, 2);

    const openaiRowId = portkeyIntegrationRowId('portkey-gateway-prod', 'openai-marketplace');
    const anthropicRowId = portkeyIntegrationRowId('portkey-gateway-prod', 'anthropic-prod');
    assert.deepStrictEqual(res.body.rows.map((r) => r.row_id).sort(), [anthropicRowId, openaiRowId].sort());
    assert.ok(res.body.rows.every((r) => r.enabled === true));

    for (const [rowId, slug, type] of [[openaiRowId, 'openai-marketplace', 'openai'], [anthropicRowId, 'anthropic-prod', 'anthropic']]) {
      const row = brain.getModelProviderWithKey(rowId);
      assert.ok(row, `discover must create ${rowId}`);
      assert.strictEqual(row.type, type);
      assert.deepStrictEqual(JSON.parse(row.custom_headers), { 'x-portkey-provider': `@${slug}` });
      const kv = JSON.parse(brain.getKv(`portkey_integration:${rowId}`));
      assert.strictEqual(kv.gateway_id, 'portkey-gateway-prod');
      assert.strictEqual(kv.slug, slug);
    }

    // key_scope records that this key CAN list providers.
    const keyScope = JSON.parse(brain.getKv('portkey_gateway:portkey-gateway-prod:key_scope'));
    assert.strictEqual(keyScope.can_list_providers, true);

    // No model listing from this endpoint — only the control-plane /providers call.
    assert.ok(urls.every((url) => url.includes('/providers')), `unexpected fetches: ${urls.join(', ')}`);
    assert.strictEqual((brain.listModelsByProvider(openaiRowId) || []).length, 0);
  });
});

// Runs last: what would have left the process. Only the product's default
// control-plane probe (api.portkey.ai) and hosts this file's fixtures name.
test('network guard: only fixture hosts and the default control plane were attempted', () => {
  const hosts = [...new Set(guard.attempts.map((a) => a.host))];
  const unexpected = hosts.filter((h) => h !== 'api.portkey.ai' && !FIXTURE_HOSTS.some((f) => h === f));
  assert.deepEqual(unexpected, [], `unexpected hosts attempted: ${unexpected.join(', ')}`);
});

// ---- Test Connection never answers ok without a probe (http/model-test-credential.js) ----
const CLOSED = 'http://127.0.0.1:1/v1';
const { testConnectionCredentialGap } = require('../http/model-test-credential');

test('an openai-compatible provider with no key fails NO_CREDENTIAL without connecting', () => withBrainDb(async () => {
  const res = await dispatch('/api/models/test-connection', 'POST', { type: 'openai-compatible-box-a', baseUrl: CLOSED });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.code, 'NO_CREDENTIAL');
  assert.equal(res.body.error, 'This provider has no API key.');
  assert.equal(res.body.ok, undefined);
}));

test('a saved provider with no key (instance_id) fails NO_CREDENTIAL', () => withBrainDb(async () => {
  brain.upsertModelProvider({ id: 'openai-compatible-nokey', name: 'No key', type: 'openai-compatible-nokey', baseUrl: CLOSED, enabled: 1 });
  const res = await dispatch('/api/models/test-connection', 'POST', { instance_id: 'openai-compatible-nokey' });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.code, 'NO_CREDENTIAL');
}));

test('a provider with a key is probed (fails with a connection error, not NO_CREDENTIAL)', () => withBrainDb(async () => {
  const res = await dispatch('/api/models/test-connection', 'POST', { type: 'openai-compatible-box-a', baseUrl: CLOSED, apiKey: 'unit-test-key' });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.notEqual(res.body.code, 'NO_CREDENTIAL');
}));

test('ollama needs no key and is really probed', () => withBrainDb(async () => {
  const res = await dispatch('/api/models/test-connection', 'POST', { type: 'ollama', baseUrl: 'http://127.0.0.1:1' });
  assert.notEqual(res.body.code, 'NO_CREDENTIAL', JSON.stringify(res.body));
  assert.notEqual(res.body.ok, true, 'a closed port is never ok');
}));

test('a non-api_key auth method is probed, not refused for lack of a key', () => withBrainDb(async () => {
  const res = await dispatch('/api/models/test-connection', 'POST', { type: 'openai', authMethod: 'codex_cli', baseUrl: CLOSED });
  assert.notEqual(res.body.code, 'NO_CREDENTIAL', JSON.stringify(res.body));
}));

test('testConnectionCredentialGap: local runtimes, non-api_key auth and credential headers pass; empty keys fail', () => {
  const gap = (input) => testConnectionCredentialGap({ brainApi: brain, ...input });
  for (const providerType of ['ollama', 'mlx', 'lmstudio', 'OLLAMA']) assert.equal(gap({ providerType }), null, providerType);
  assert.equal(gap({ providerType: 'openai', authMethod: 'codex_cli' }), null);
  assert.equal(gap({ providerType: 'openai-compatible-x', apiKey: 'k' }), null);
  assert.equal(gap({ providerType: 'openai-compatible-x', customHeaders: { 'x-portkey-api-key': 'k' } }), null);
  assert.equal(gap({ providerType: 'openai-compatible-x', customHeaders: '{"Authorization":"Bearer k"}' }), null);
  assert.deepEqual(gap({ providerType: 'openai-compatible-x', apiKey: '' }), { error: 'This provider has no API key.', code: 'NO_CREDENTIAL' });
  assert.equal(gap({ providerType: 'openai-compatible-x', customHeaders: { 'x-portkey-api-key': '' } }).code, 'NO_CREDENTIAL');
});
