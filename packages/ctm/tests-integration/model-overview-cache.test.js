'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  CACHE_FILENAME,
  gatewaysFromLivePayload,
  readModelOverviewCache,
  sanitizeOverviewPayload,
  stampOfflineGatewayState,
  writeModelOverviewCache,
} = require('../lib/model-overview-cache');

test('model overview cache writes a sanitized lightweight provider summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-overview-'));
  const now = Date.parse('2026-05-23T12:00:00.000Z');

  const cached = writeModelOverviewCache(dir, {
    providers: [{ id: 'openai-default', type: 'openai', has_key: true, has_stored_key: true, credential_status: 'stored', credential_source: 'stored' }],
    models: [{ id: 'openai-default:gpt-test', model_id: 'gpt-test' }],
    gateways: [{ id: 'portkey', configured: true }],
    health: { providers: { openai: { ok: true } } },
    tierDefaults: { defaults: [{ task_type: 'coding', model_id: 'gpt-test' }] },
    defaults: { defaults: [{ task_type: 'chat', model_id: 'gpt-test' }] },
    routing_policy: {
      persisted: true,
      chain: [{ provider_type: 'openai', model: 'gpt-test', role: 'primary' }],
      sources: { effective_count: 1, generated_count: 1, user_count: 0 },
      api_key_encrypted: 'drop-me',
    },
    shadowConfig: { shadow: { enabled: false }, counts: {} },
    catalog_status: 'partial',
    catalog_warnings: ['registry stale'],
    ignored_field: 'not persisted',
  }, now);

  assert.equal(cached.source, 'cache');
  // A cache read at the moment it was written (age_ms 0) is fresh —
  // `stale` must reflect the TTL, not fire unconditionally (red at base).
  assert.equal(cached.stale, false);
  assert.equal(cached.cache.cached_at, '2026-05-23T12:00:00.000Z');
  assert.equal(cached.cache.age_ms, 0);
  assert.equal(cached.providers.length, 1);
  assert.equal(cached.models.length, 0);
  assert.equal(cached.providers.length, 1);
  assert.equal(cached.providers[0].has_key, true);
  assert.equal(cached.providers[0].has_stored_key, true);
  assert.equal(cached.providers[0].credential_status, 'stored');
  assert.equal(cached.providers[0].credential_source, 'stored');
  assert.equal(cached.tier_defaults.defaults.length, 1);
  assert.equal(cached.shadow_config.shadow.enabled, false);
  assert.equal(cached.routing_policy.persisted, true);
  assert.equal(cached.routing_policy.chain[0].provider_type, 'openai');
  assert.equal(cached.routing_policy.api_key_encrypted, undefined);
  assert.equal(cached.catalog_status, 'partial');
  assert.equal(cached.catalog_warnings[0].message, 'registry stale');
  assert.equal(Object.prototype.hasOwnProperty.call(cached, 'ignored_field'), false);
  assert.equal(fs.existsSync(path.join(dir, CACHE_FILENAME)), true);
});

test('model overview cache returns null for missing or invalid cache', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-overview-'));
  assert.equal(readModelOverviewCache(dir), null);
  fs.writeFileSync(path.join(dir, CACHE_FILENAME), '{not json');
  assert.equal(readModelOverviewCache(dir), null);
});

test('stale is false under the 5-minute TTL and true past it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-overview-'));
  const writtenAt = Date.parse('2026-05-23T12:00:00.000Z');
  writeModelOverviewCache(dir, { providers: [], models: [], gateways: [] }, writtenAt);

  const fresh = readModelOverviewCache(dir, writtenAt + 60 * 1000); // 1 minute later
  assert.equal(fresh.stale, false);
  assert.equal(fresh.cache.age_ms, 60 * 1000);

  const old = readModelOverviewCache(dir, writtenAt + 6 * 60 * 1000); // 6 minutes later
  assert.equal(old.stale, true);
  assert.equal(old.cache.age_ms, 6 * 60 * 1000);
});

test('sanitizeOverviewPayload keeps only overview fields and normalizes warnings', () => {
  const sanitized = sanitizeOverviewPayload({
    providers: 'bad',
    models: [{ id: 'm' }],
    health: null,
    catalog_warnings: [{ code: 'x', message: 'bad row', ['secret']: 'drop' }],
  });
  assert.deepEqual(sanitized.providers, []);
  assert.deepEqual(sanitized.models, [{ id: 'm' }]);
  assert.deepEqual(sanitized.health, {});
  assert.deepEqual(sanitized.catalog_warnings, [{ code: 'x', message: 'bad row' }]);
});

test('sanitizeOverviewPayload redacts nested secret-like fields from cached overview data', () => {
  const sanitized = sanitizeOverviewPayload({
    providers: [{
      id: 'openai-default',
      has_key: true,
      has_api_key: true,
      has_stored_key: true,
      has_runtime_access: true,
      credential_set: true,
      credential_status: 'stored',
      credential_source: 'stored',
      api_key_encrypted: 'fake-api-key-value',
      apiKeyEncrypted: 'fake-api-key-value',
      custom_headers: { authorization: 'Bearer fake-secret-value' },
    }],
    gateways: [{
      id: 'portkey',
      route_count: 1,
      customHeaders: { 'x-portkey-api-key': 'fake-portkey-key-value' },
    }],
    health: {
      providers: {
        openai: {
          ok: true,
          authorization_status: 'authorized',
          ['access_token']: 'fake-oauth-value',
        },
      },
    },
  });

  assert.equal(sanitized.providers[0].has_key, true);
  assert.equal(sanitized.providers[0].has_api_key, true);
  assert.equal(sanitized.providers[0].has_stored_key, true);
  assert.equal(sanitized.providers[0].has_runtime_access, true);
  assert.equal(sanitized.providers[0].credential_set, true);
  assert.equal(sanitized.providers[0].credential_status, 'stored');
  assert.equal(sanitized.providers[0].credential_source, 'stored');
  assert.equal(sanitized.providers[0].api_key_encrypted, undefined);
  assert.equal(sanitized.providers[0].apiKeyEncrypted, undefined);
  assert.equal(sanitized.providers[0].custom_headers, undefined);
  assert.equal(sanitized.gateways[0].route_count, 1);
  assert.equal(sanitized.gateways[0].customHeaders, undefined);
  assert.equal(sanitized.health.providers.openai.ok, true);
  assert.equal(sanitized.health.providers.openai.authorization_status, 'authorized');
  assert.equal(sanitized.health.providers.openai.access_token, undefined);
});

// A cached overview built from the brain fallback carries
// `state: 'unknown'` on its gateways. A successful live
// GET /api/models/gateways payload REPLACES that list outright — the live
// state wins, and a gateway the live payload omits is gone, not kept.
test('a live gateways payload replaces the cached list, live state and all', () => {
  const liveGateways = [
    {
      id: 'portkey-gateway-main',
      name: 'Portkey Gateway',
      base_url: 'https://api.portkey.ai/v1',
      enabled: true,
      state: 'connected',
      last_error: null,
      duplicate_of: null,
      integrations: [{ row_id: 'openai-via-portkey', gateway_model_count: 3 }],
      gateway_model_count: 3,
    },
  ];

  const served = gatewaysFromLivePayload(liveGateways);
  assert.equal(served.length, 1);
  assert.equal(served[0].state, 'connected');
  assert.equal(served[0].summary_source, undefined);
  assert.equal(served[0].gateway_model_count, 3);
});

// The merge used to keep every cache-only gateway and
// to fall back to the whole cached list when live was `[]`, and the refresh
// writes the result back to the cache — so a gateway removed by per-card
// Remove, Remove all, or migration 63's loser row was a permanent ghost.
test('a gateway the live payload omits is dropped from the served AND re-cached list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-overview-ghost-'));
  const cachedGateways = [
    { id: 'gateway-a', state: 'unknown', summary_source: 'brain-fallback' },
    { id: 'gateway-b', state: 'unknown', summary_source: 'brain-fallback' },
  ];
  writeModelOverviewCache(dir, { providers: [], gateways: cachedGateways });
  assert.deepEqual(readModelOverviewCache(dir).gateways.map((g) => g.id), ['gateway-a', 'gateway-b']);

  const served = gatewaysFromLivePayload([{ id: 'gateway-b', state: 'connected' }]);
  assert.deepEqual(served.map((g) => g.id), ['gateway-b']);
  writeModelOverviewCache(dir, { providers: [], gateways: served });
  assert.deepEqual(readModelOverviewCache(dir).gateways.map((g) => g.id), ['gateway-b']);

  // The last gateway removed: an empty live list means zero gateways, never
  // "keep whatever the cache had".
  const emptied = gatewaysFromLivePayload([]);
  assert.deepEqual(emptied, []);
  writeModelOverviewCache(dir, { providers: [], gateways: emptied });
  assert.deepEqual(readModelOverviewCache(dir).gateways, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

// The live fetch failed and the cache is being served —
// every gateway state is last-known, not current.
test('an offline fallback restamps every gateway unknown/overview-cache, keeping its other fields', () => {
  const payload = {
    source: 'cache',
    providers: [{ id: 'openai-default' }],
    gateways: [
      { id: 'gateway-a', name: 'A', base_url: 'https://a/v1', state: 'connected', gateway_model_count: 7 },
      { id: 'gateway-b', name: 'B', base_url: 'https://b/v1', state: 'needs_data_plane_url' },
    ],
  };

  const stamped = stampOfflineGatewayState(payload);
  assert.deepEqual(stamped.gateways.map((g) => g.state), ['unknown', 'unknown']);
  assert.deepEqual(stamped.gateways.map((g) => g.summary_source), ['overview-cache', 'overview-cache']);
  assert.equal(stamped.gateways[0].name, 'A');
  assert.equal(stamped.gateways[0].gateway_model_count, 7);
  assert.equal(stamped.gateways[1].base_url, 'https://b/v1');
  assert.deepEqual(stamped.providers, payload.providers);
  // The source payload is not mutated.
  assert.equal(payload.gateways[0].state, 'connected');
  // A payload with no gateways at all stays empty.
  assert.deepEqual(stampOfflineGatewayState({}).gateways, []);
});

// The Memda payload adds `providers[]` (with `models_preview`), `resolution` (with
// `attempts[]`) and `host` per gateway. None of these field names match the secret-name
// redaction, so they must survive sanitize + a cache write/read round trip, and the offline
// stamp must leave them untouched while it restamps `state`. Decoy secret-shaped fields
// alongside them must still be stripped.
test('providers[], resolution and host survive sanitize + cache round trip; offline stamp keeps them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-overview-gw-fields-'));
  const gateway = {
    id: 'portkey-gateway-main',
    name: 'Portkey Gateway',
    base_url: 'https://buildhost-service-gateway.example/v1',
    host: 'buildhost-service-gateway.example',
    state: 'resolving',
    providers: [{
      row_id: 'openai-via-portkey-main',
      slug: 'openai',
      name: 'openai via Portkey Gateway',
      type: 'openai',
      enabled: true,
      model_count: 2,
      models_preview: ['gpt-a', 'gpt-b'],
      truncated: false,
      last_success_at: '2026-05-23T12:00:00.000Z',
      last_error: null,
      // decoys: field names that match the secret-name redaction regex.
      api_key: 'x',
      custom_headers: { authorization: 'Bearer fake-secret' },
    }],
    resolution: {
      status: 'resolved',
      reason: 'user_set',
      started_at: '2026-05-23T11:59:59.000Z',
      finished_at: '2026-05-23T12:00:00.000Z',
      chosen_host: 'buildhost-service-gateway.example',
      attempts: [
        { host: 'buildhost-service-gateway.example', verdict: 'ok', status: 200, code: '', ms: 42, at: '2026-05-23T12:00:00.000Z' },
      ],
    },
    // decoy at the gateway level too.
    custom_headers: { 'x-portkey-api-key': 'fake-portkey-key' },
  };

  const cached = writeModelOverviewCache(dir, { providers: [], gateways: [gateway] });
  const gw = cached.gateways[0];
  assert.equal(gw.host, 'buildhost-service-gateway.example');
  assert.equal(gw.state, 'resolving');
  assert.equal(gw.providers.length, 1);
  assert.deepEqual(gw.providers[0].models_preview, ['gpt-a', 'gpt-b']);
  assert.equal(gw.providers[0].model_count, 2);
  assert.equal(gw.providers[0].row_id, 'openai-via-portkey-main');
  assert.equal(gw.providers[0].api_key, undefined);
  assert.equal(gw.providers[0].custom_headers, undefined);
  assert.equal(gw.custom_headers, undefined);
  assert.equal(gw.resolution.status, 'resolved');
  assert.equal(gw.resolution.chosen_host, 'buildhost-service-gateway.example');
  assert.equal(gw.resolution.attempts.length, 1);
  assert.equal(gw.resolution.attempts[0].host, 'buildhost-service-gateway.example');
  assert.equal(gw.resolution.attempts[0].verdict, 'ok');

  const readBack = readModelOverviewCache(dir);
  assert.deepEqual(readBack.gateways[0].providers, gw.providers);
  assert.deepEqual(readBack.gateways[0].resolution, gw.resolution);
  assert.equal(readBack.gateways[0].host, gw.host);

  const stamped = stampOfflineGatewayState(readBack);
  assert.equal(stamped.gateways[0].state, 'unknown');
  assert.equal(stamped.gateways[0].summary_source, 'overview-cache');
  assert.deepEqual(stamped.gateways[0].providers, gw.providers);
  assert.deepEqual(stamped.gateways[0].resolution, gw.resolution);
  assert.equal(stamped.gateways[0].host, gw.host);
  fs.rmSync(dir, { recursive: true, force: true });
});

// GET /api/models/overview?refresh=1 never reads the registry — the browser loads
// the list itself through the paged loader — and always answers `models: ` with
// `cache.model_list_omitted`. Real server.js slice (server.js can't be required directly).
test('overview ?refresh=1 issues no /api/models/registry request and omits the model list', async () => {
  const vm = require('node:vm');
  const src = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = src.indexOf('function _modelOverviewWarningsFromPayload');
  const end = src.indexOf('async function handleModelsHealthApi', start);
  assert.ok(start > 0 && end > start, 'overview source anchors must exist');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-overview-'));
  const paths = [];
  const sent = [];
  const sandbox = {
    requestMemdaData: async (pathname) => {
      paths.push(pathname);
      if (pathname === '/api/models/providers') return { providers: [{ id: 'p', name: 'P' }] };
      if (pathname === '/api/models/gateways') return { gateways: [] };
      return {};
    },
    getMemdaStatusDataOrNull: async () => ({}),
    getMemdaModelDefaultsOrNull: async () => ({}),
    sanitizeModelsHealthRoutingNotice: (data) => data,
    normalizeModelOverviewProviders: (p) => p || [],
    sanitizeOverviewPayload,
    gatewaysFromLivePayload,
    readModelOverviewCache,
    writeModelOverviewCache,
    stampOfflineGatewayState,
    readBrainModelOverview: () => null,
    sendJsonResponse: (res, status, body) => sent.push({ status, body }),
    errorSink: { report() {} },
    CONFIG_DIR: dir,
    MEMDA_PORT: 3457,
    process,
    URL,
    Date,
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${src.slice(start, end)}\nmodule.exports = { handleModelOverviewApi };`, sandbox);
  try {
    await sandbox.module.exports.handleModelOverviewApi({ method: 'GET' }, {}, new URL('http://x/api/models/overview?refresh=1'));
    assert.equal(sent[0].status, 200);
    assert.equal(JSON.stringify(sent[0].body.models), '[]');
    assert.equal(sent[0].body.cache.model_list_omitted, true);
    assert.equal(sent[0].body.providers.length, 1);
    assert.ok(paths.includes('/api/models/gateways'), 'the other optional reads still run');
    assert.equal(paths.filter((p) => p.startsWith('/api/models/registry')).length, 0, 'no registry request while building the overview');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
