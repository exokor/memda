'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const Database = require('better-sqlite3');
const { readBrainModelOverview } = require('../lib/model-overview-brain-fallback');

function createBrainDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-brain-'));
  const dbPath = path.join(dir, 'memda-brain.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE model_providers (
      id TEXT PRIMARY KEY,
      name TEXT,
      type TEXT,
      base_url TEXT,
      api_key_encrypted TEXT,
      custom_headers TEXT,
      enabled INTEGER,
      created_at TEXT,
      updated_at TEXT,
      auth_method TEXT
    );
    CREATE TABLE model_registry (
      id TEXT PRIMARY KEY,
      provider_id TEXT,
      model_id TEXT,
      display_name TEXT,
      capabilities TEXT,
      cost_per_1m_input REAL,
      cost_per_1m_output REAL,
      max_context_tokens INTEGER,
      max_output_tokens INTEGER,
      speed_tier TEXT,
      enabled INTEGER,
      is_fine_tuned INTEGER,
      source TEXT,
      verification_status TEXT,
      last_seen_at TEXT,
      gateway_type TEXT
    );
    CREATE TABLE model_defaults (
      task_type TEXT,
      model_registry_id TEXT,
      strategy TEXT,
      quorum_size INTEGER,
      updated_at TEXT
    );
    CREATE TABLE model_routing_policies (
      id TEXT PRIMARY KEY,
      mode TEXT,
      cli_tail_enabled INTEGER,
      finalization_fallback_enabled INTEGER,
      last_generated_at TEXT,
      last_effective_at TEXT,
      stale_reason TEXT,
      last_error TEXT,
      seeded_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE model_routing_policy_routes (
      policy_id TEXT,
      source TEXT,
      route_order INTEGER,
      provider_id TEXT,
      provider_type TEXT,
      runtime_type TEXT,
      provider_name TEXT,
      label TEXT,
      model_registry_id TEXT,
      model_id TEXT,
      role TEXT,
      candidate_source TEXT,
      connection_kind TEXT,
      route_policy TEXT,
      runtime_access TEXT,
      health_status TEXT,
      health_json TEXT,
      reason TEXT,
      score REAL,
      enabled INTEGER,
      generated_at TEXT,
      metadata_json TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT);
  `);
  return { db, dbPath };
}

test('brain model overview fallback reads last-known providers without exposing secrets', () => {
  const { db, dbPath } = createBrainDb();
  const insertProvider = db.prepare(`
    INSERT INTO model_providers
      (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, created_at, updated_at, auth_method)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertProvider.run('anthropic-default', 'Anthropic', 'anthropic', 'https://api.anthropic.com', 'encrypted-anthropic-key', '{"authorization":"secret"}', 1, '2026-05-01', '2026-05-01', 'api_key');
  insertProvider.run('portkey-gateway-main', 'Portkey Gateway', 'portkey_gateway', 'https://api.portkey.ai/v1', 'encrypted-portkey-key', '{"x-portkey-api-key":"secret"}', 1, '2026-05-01', '2026-05-01', 'api_key');
  insertProvider.run('openrouter-portkey-catalog-main', 'OpenRouter via Portkey catalog', 'openrouter', 'https://api.portkey.ai/v1', null, '{"x-portkey-api-key":"secret"}', 1, '2026-05-02', '2026-05-02', 'api_key');

  const insertModel = db.prepare(`
    INSERT INTO model_registry
      (id, provider_id, model_id, display_name, capabilities, cost_per_1m_input, cost_per_1m_output,
       max_context_tokens, max_output_tokens, speed_tier, enabled, is_fine_tuned, source, verification_status,
       last_seen_at, gateway_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertModel.run('anthropic-default:claude-test', 'anthropic-default', 'claude-test', 'Claude Test', '["chat"]', 1, 2, 1000, 100, 'balanced', 1, 0, 'provider_api', 'verified', '2026-05-01', null);
  insertModel.run('openrouter-portkey-catalog-main:or-test', 'openrouter-portkey-catalog-main', 'or-test', 'OpenRouter Test', '["chat","tools"]', 0.1, 0.2, 2000, 200, 'fast', 1, 0, 'portkey_catalog', 'catalog', '2026-05-02', 'portkey');
  db.prepare('INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('chat', 'anthropic-default:claude-test', 'single', 1, '2026-05-02');
  db.prepare(`
    INSERT INTO model_routing_policies
      (id, mode, cli_tail_enabled, finalization_fallback_enabled, last_generated_at, last_effective_at, seeded_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('default', 'smart', 1, 1, '2026-05-02T10:00:00.000Z', '2026-05-02T10:00:01.000Z', '2026-05-02T10:00:01.000Z', '2026-05-02T10:00:00.000Z', '2026-05-02T10:00:01.000Z');
  // Retired layers must be ignored by the reader: only 'effective' is the stored list.
  db.prepare(`INSERT INTO model_routing_policy_routes (policy_id, source, route_order, provider_id, provider_type, runtime_type, model_id, role, enabled)
    VALUES ('default', 'generated', 1, 'ghost-provider', 'moonshot', 'moonshot', 'kimi', 'primary', 1), ('default', 'user', 1, 'ghost-provider', 'moonshot', 'moonshot', 'kimi', 'fallback', 1)`).run();
  db.prepare(`
    INSERT INTO model_routing_policy_routes
      (policy_id, source, route_order, provider_id, provider_type, runtime_type, provider_name, label,
       model_registry_id, model_id, role, candidate_source, connection_kind, route_policy, runtime_access,
       health_status, health_json, reason, score, enabled, generated_at, metadata_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'default',
    'effective',
    1,
    'anthropic-default',
    'anthropic',
    'anthropic',
    'Anthropic',
    'Anthropic',
    'anthropic-default:claude-test',
    'claude-test',
    'primary',
    'provider-card',
    'direct',
    'auto',
    'stored_key',
    'usable',
    '{"status":"usable"}',
    'Test route',
    100,
    1,
    '2026-05-02T10:00:00.000Z',
    '{"note":"no secret"}',
    '2026-05-02T10:00:00.000Z',
    '2026-05-02T10:00:00.000Z',
  );
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)')
    .run('shadow_training_enabled', 'true');
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)')
    .run('memda_provider', 'anthropic');
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)')
    .run('model_provider_route_policy:openrouter', 'portkey');
  db.close();

  const overview = readBrainModelOverview({ dbPath });

  assert.equal(overview.source, 'brain-fallback');
  assert.equal(overview.stale, true);
  assert.equal(overview.providers.length, 2);
  assert.equal(overview.models.length, 2);
  assert.equal(overview.providers.some((provider) => provider.id === 'portkey-gateway-main'), false);
  assert.equal(overview.providers[0].api_key_encrypted, undefined);
  assert.equal(overview.providers[0].custom_headers, undefined);
  assert.equal(overview.providers[0].has_key, true);
  assert.equal(overview.providers[0].has_stored_key, true);
  assert.equal(overview.providers[0].credential_status, 'stored');
  assert.equal(overview.providers[0].credential_source, 'stored');
  const catalogProvider = overview.providers.find((provider) => provider.type === 'openrouter');
  assert.equal(catalogProvider.catalog_only, true);
  assert.equal(catalogProvider.has_key, true);
  assert.equal(catalogProvider.has_stored_key, false);
  assert.equal(catalogProvider.credential_status, 'gateway');
  assert.equal(catalogProvider.credential_source, 'gateway');
  // Each gateway credential row becomes its own honest,
  // `state: 'unknown'` summary object — no catalog-arithmetic fields.
  assert.equal(overview.gateways.length, 1);
  const gateway = overview.gateways[0];
  assert.equal(gateway.id, 'portkey-gateway-main');
  assert.equal(gateway.name, 'Portkey Gateway');
  assert.equal(gateway.base_url, 'https://api.portkey.ai/v1');
  assert.equal(gateway.enabled, true);
  assert.equal(gateway.state, 'unknown');
  assert.equal(gateway.summary_source, 'brain-fallback');
  assert.equal(gateway.last_error, null);
  assert.equal(gateway.duplicate_of, null);
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'catalog_model_count'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'support_status'), false);
  assert.equal(gateway.api_key_encrypted, undefined);
  // The catalog integration row isn't linked to the gateway via a
  // portkey_integration kv entry in this fixture, so it contributes 0.
  assert.equal(gateway.gateway_model_count, 0);
  assert.deepEqual(gateway.integrations, []);
  assert.equal(overview.defaults.defaults[0].task_type, 'chat');
  assert.equal(overview.routing_policy.persisted, true);
  assert.equal(overview.routing_policy.chain_source, 'effective');
  assert.equal(overview.routing_policy.chain[0].provider_type, 'anthropic');
  assert.equal(overview.routing_policy.default.status, 'usable');
  // fallback-routing-seed-once: one stored layer; routes/available/seeded, compat sources.
  assert.equal(overview.routing_policy.seeded, true);
  assert.deepEqual(overview.routing_policy.routes.map((route) => route.id), ['anthropic-default']);
  assert.deepEqual(overview.routing_policy.available, []);
  assert.equal(overview.routing_policy.chain.some((route) => route.provider_id === 'ghost-provider'), false, 'generated/user rows are not read');
  assert.deepEqual(overview.routing_policy.sources, { user_count: 0, generated_count: 0, effective_count: 1 });
  assert.equal(overview.shadow_config.shadow.enabled, true);
  assert.equal(overview.cache.db_path, undefined);
});

test('brain model overview fallback can return a lightweight provider summary', () => {
  const { db, dbPath } = createBrainDb();
  db.prepare(`
    INSERT INTO model_providers
      (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, created_at, updated_at, auth_method)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('openrouter-portkey-catalog-main', 'OpenRouter via Portkey catalog', 'openrouter', 'https://api.portkey.ai/v1', null, null, 1, '2026-05-02', '2026-05-02', 'api_key');
  db.prepare(`
    INSERT INTO model_registry
      (id, provider_id, model_id, display_name, capabilities, cost_per_1m_input, cost_per_1m_output,
       max_context_tokens, max_output_tokens, speed_tier, enabled, is_fine_tuned, source, verification_status,
       last_seen_at, gateway_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('openrouter-portkey-catalog-main:or-test', 'openrouter-portkey-catalog-main', 'or-test', 'OpenRouter Test', '["chat"]', 0.1, 0.2, 2000, 200, 'fast', 1, 0, 'portkey_catalog', 'catalog', '2026-05-02', 'portkey');
  db.close();

  const overview = readBrainModelOverview({ dbPath, includeModels: false });

  assert.equal(overview.models.length, 0);
  assert.equal(overview.providers[0].model_count, 1);
});

test('gateway_model_count counts only enabled registry rows across a gateway\'s linked integrations, no catalog arithmetic', () => {
  const { db, dbPath } = createBrainDb();
  db.prepare(`
    INSERT INTO model_providers
      (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, created_at, updated_at, auth_method)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('portkey-gateway-main', 'Portkey Gateway', 'portkey_gateway', 'https://api.portkey.ai/v1', 'encrypted-portkey-key', '{"x-portkey-api-key":"secret"}', 1, '2026-05-01', '2026-05-01', 'api_key');
  db.prepare(`
    INSERT INTO model_providers
      (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, created_at, updated_at, auth_method)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('openai-via-portkey-main', 'openai via Portkey Gateway', 'openai', 'https://api.portkey.ai/v1', null, '{"x-portkey-api-key":"secret"}', 1, '2026-05-02', '2026-05-02', 'api_key');
  const insertModel = db.prepare(`
    INSERT INTO model_registry
      (id, provider_id, model_id, display_name, capabilities, cost_per_1m_input, cost_per_1m_output,
       max_context_tokens, max_output_tokens, speed_tier, enabled, is_fine_tuned, source, verification_status,
       last_seen_at, gateway_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertModel.run('openai-via-portkey-main:gpt-a', 'openai-via-portkey-main', 'gpt-a', 'GPT A', '["chat"]', 1, 2, 1000, 100, 'balanced', 1, 0, 'provider_api', 'verified', '2026-05-02', 'portkey');
  insertModel.run('openai-via-portkey-main:gpt-b-disabled', 'openai-via-portkey-main', 'gpt-b-disabled', 'GPT B (disabled)', '["chat"]', 1, 2, 1000, 100, 'balanced', 0, 0, 'provider_api', 'verified', '2026-05-02', 'portkey');
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(
    'portkey_integration:openai-via-portkey-main',
    JSON.stringify({ gateway_id: 'portkey-gateway-main', slug: 'openai' }),
  );
  db.close();

  const overview = readBrainModelOverview({ dbPath });
  assert.equal(overview.gateways.length, 1);
  const gateway = overview.gateways[0];
  assert.equal(gateway.id, 'portkey-gateway-main');
  assert.equal(gateway.state, 'unknown');
  assert.equal(gateway.summary_source, 'brain-fallback');
  assert.equal(gateway.integrations.length, 1);
  assert.equal(gateway.integrations[0].id, 'openai-via-portkey-main');
  // 2 registry rows total for the integration, only 1 enabled — the count
  // must reflect enabled rows, not the old catalog-vs-gateway arithmetic.
  assert.equal(gateway.gateway_model_count, 1);
});

// The brain fallback must emit `providers[]` from the SAME kv
// (`portkey_integration:<rowId>.gateway_id`) and registry reads the guards above — no second
// count from a second source. `models_preview` caps at 12 ids (sorted), `truncated` reflects
// the overflow, `resolution` is always null (the fallback cannot probe Portkey), and `host` is
// the bare host of base_url.
test('providers mirrors the count, caps models_preview at 12, resolution is null, host is bare', () => {
  const { db, dbPath } = createBrainDb();
  const insertProvider = db.prepare(`
    INSERT INTO model_providers
      (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, created_at, updated_at, auth_method)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const dd = insertProvider.run(
    'portkey-gateway-main', 'Portkey Gateway', 'portkey_gateway',
    'https://buildhost-service-gateway.example/v1', 'encrypted-portkey-key',
    '{"x-portkey-api-key":"secret"}', 1, '2026-05-01', '2026-05-01', 'api_key',
  );
  const li = insertProvider.run(
    'openai-via-portkey-main', 'openai via Portkey Gateway', 'openai',
    'https://buildhost-service-gateway.example/v1', null,
    '{"x-portkey-api-key":"secret"}', 1, '2026-05-02', '2026-05-02', 'api_key',
  );
  assert.ok(dd.changes && li.changes);

  const insertModel = db.prepare(`
    INSERT INTO model_registry
      (id, provider_id, model_id, display_name, capabilities, cost_per_1m_input, cost_per_1m_output,
       max_context_tokens, max_output_tokens, speed_tier, enabled, is_fine_tuned, source, verification_status,
       last_seen_at, gateway_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // 13 enabled models (one over the 12-id preview cap) plus 1 disabled model that must not
  // count toward model_count, models_preview or truncated.
  for (let i = 0; i < 13; i += 1) {
    const modelId = `model-${String(i).padStart(2, '0')}`;
    insertModel.run(
      `openai-via-portkey-main:${modelId}`, 'openai-via-portkey-main', modelId, modelId,
      '["chat"]', 1, 2, 1000, 100, 'balanced', 1, 0, 'provider_api', 'verified', '2026-05-02', 'portkey',
    );
  }
  insertModel.run(
    'openai-via-portkey-main:model-disabled', 'openai-via-portkey-main', 'model-disabled', 'model-disabled',
    '["chat"]', 1, 2, 1000, 100, 'balanced', 0, 0, 'provider_api', 'verified', '2026-05-02', 'portkey',
  );
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(
    'portkey_integration:openai-via-portkey-main',
    JSON.stringify({ gateway_id: 'portkey-gateway-main', slug: 'openai', last_success_at: '2026-05-23T12:00:00.000Z', last_error: null }),
  );
  db.close();

  const overview = readBrainModelOverview({ dbPath });
  assert.equal(overview.gateways.length, 1);
  const gateway = overview.gateways[0];
  assert.equal(gateway.host, 'buildhost-service-gateway.example');
  assert.equal(gateway.resolution, null);
  assert.equal(gateway.providers.length, 1);
  const provider = gateway.providers[0];
  // The count is the same enabled-registry-rows count gateway_model_count/
  // integrations[0].gateway_model_count already asserts — 13 enabled, 1 disabled.
  assert.equal(provider.model_count, 13);
  assert.equal(gateway.gateway_model_count, 13);
  assert.equal(gateway.integrations[0].gateway_model_count, 13);
  assert.equal(provider.models_preview.length, 12);
  assert.equal(provider.truncated, true);
  assert.deepEqual(provider.models_preview, [...provider.models_preview].sort());
  assert.equal(provider.row_id, 'openai-via-portkey-main');
  assert.equal(provider.slug, 'openai');
  assert.equal(provider.type, 'openai');
  assert.equal(provider.enabled, true);
  assert.equal(provider.last_success_at, '2026-05-23T12:00:00.000Z');
});

function seedPricingBrain({ withFacts, withCacheCols }) {
  const { db, dbPath } = createBrainDb();
  if (withCacheCols) db.exec('ALTER TABLE model_registry ADD COLUMN cost_per_1m_cache_read REAL; ALTER TABLE model_registry ADD COLUMN cost_per_1m_cache_write REAL;');
  db.prepare("INSERT INTO model_providers (id, name, type, enabled, created_at, updated_at) VALUES ('anthropic-default', 'Anthropic', 'anthropic', 1, '2026-05-01', '2026-05-01')").run();
  db.prepare("INSERT INTO model_providers (id, name, type, enabled, created_at, updated_at) VALUES ('p2', 'P2', 'anthropic', 1, '2026-05-02', '2026-05-02')").run();
  const ins = db.prepare('INSERT INTO model_registry (id, provider_id, model_id, display_name, capabilities, cost_per_1m_input, cost_per_1m_output, enabled, source, verification_status) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)');
  ins.run('anthropic-default:claude-sonnet-5-5', 'anthropic-default', 'claude-sonnet-5-5', 'Sonnet 5.5', '[]', null, null, 'provider_api', 'verified');
  ins.run('p2:claude-opus-5', 'p2', 'claude-opus-5', 'Opus 5', '[]', 5, 25, 'portkey_catalog', 'catalog');
  if (withFacts) {
    db.exec('CREATE TABLE model_facts (model_id TEXT PRIMARY KEY, cost_per_1m_input REAL, cost_per_1m_output REAL, cost_per_1m_cache_read REAL, cost_per_1m_cache_write REAL)');
    const f = db.prepare('INSERT INTO model_facts VALUES (?, ?, ?, ?, ?)');
    f.run('claude-sonnet-5-5', 2, 10, 0.2, 2.5);
    f.run('claude-opus-5', 5, 25, 0.5, 6.25);
  }
  db.close();
  return dbPath;
}

test('fallback pricing rows carry provider type and facts-backed cache rates, and price a cached Anthropic attempt', async () => {
  const { createCtmTariffResolver, priceAttempt } = require('../lib/usage-tariff');
  const { normalizeTokenUsage } = require('@memda/shared/usage-contract');
  const overview = readBrainModelOverview({ dbPath: seedPricingBrain({ withFacts: true, withCacheCols: true }) });
  const sonnet = overview.models.find((m) => m.model_id === 'claude-sonnet-5-5');
  assert.equal(sonnet.provider_type, 'anthropic');
  assert.equal(sonnet.cost_per_1m_input, 2);
  assert.equal(sonnet.cost_per_1m_cache_read, 0.2);
  assert.equal(sonnet.cost_per_1m_cache_write, 2.5);
  assert.equal(sonnet.source, 'brain_fallback');
  assert.equal(sonnet.registry_source, 'provider_api');
  const opus = overview.models.find((m) => m.model_id === 'claude-opus-5');
  assert.deepEqual([opus.cost_per_1m_input, opus.cost_per_1m_output, opus.cost_per_1m_cache_read, opus.cost_per_1m_cache_write], [5, 25, 0.5, 6.25]);
  assert.equal(opus.registry_source, 'portkey_catalog');

  const resolver = createCtmTariffResolver({ fetchPricingRows: async () => overview.models, seedRows: [] });
  await resolver.refresh();
  const usage = normalizeTokenUsage({ input_tokens: 10, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } }, { shape: 'anthropic' });
  const priced = priceAttempt(resolver, { provider: 'anthropic', served_model: 'claude-sonnet-5-5', usage, occurred_at: '2026-10-02T20:55:11.762Z' });
  assert.notEqual(priced.cost_usd, null);
  assert.equal(priced.unpriced_reason, null);
  assert.equal(priced.tariff_source, 'brain_fallback');
});

test('the registry source still decides catalog-only providers after `source` became the catalog label', () => {
  const overview = readBrainModelOverview({ dbPath: seedPricingBrain({ withFacts: true, withCacheCols: true }) });
  const p2 = overview.providers.find((p) => p.id === 'p2');
  assert.equal(p2.catalog_only, true, 'every p2 row is portkey_catalog in the registry');
  assert.equal(overview.providers.find((p) => p.id === 'anthropic-default').catalog_only, false);
});

test('a brain without model_facts or registry cache columns still returns rows with null cache rates', () => {
  const overview = readBrainModelOverview({ dbPath: seedPricingBrain({ withFacts: false, withCacheCols: false }) });
  const sonnet = overview.models.find((m) => m.model_id === 'claude-sonnet-5-5');
  assert.equal(sonnet.provider_type, 'anthropic');
  assert.equal(sonnet.cost_per_1m_cache_read, null);
  assert.equal(sonnet.cost_per_1m_cache_write, null);
  assert.equal(overview.models.find((m) => m.model_id === 'claude-opus-5').cost_per_1m_input, 5);
});
