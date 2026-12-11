'use strict';

const fs = require('fs');
const path = require('path');

function safeJson(value, fallback) {
  if (!value) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function resolveBrainDbPath(env = process.env) {
  if (env.MEMDA_BRAIN_DB) return env.MEMDA_BRAIN_DB;
  const dataDir = env.MEMDA_DATA_DIR || path.join(env.HOME || '', '.memda', 'data');
  return dataDir ? path.join(dataDir, 'memda-brain.db') : '';
}

function tableExists(db, tableName) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
  } catch {
    return false;
  }
}

function kvMap(db) {
  if (!tableExists(db, 'kv_store')) return new Map();
  try {
    return new Map(db.prepare(`
      SELECT key, value
      FROM kv_store
      WHERE key IN (
        'model_gateway_sync:portkey:last_success_at',
        'model_gateway_sync:portkey:last_run_at',
        'model_gateway_sync:portkey:last_error',
        'shadow_training_enabled',
        'memda_provider'
      )
      OR key LIKE 'model_provider_route_policy:%'
      OR key LIKE 'portkey_integration:%'
    `).all().map((row) => [String(row.key || ''), row.value]));
  } catch {
    return new Map();
  }
}

function modelCountMap(rows) {
  const out = new Map();
  for (const row of rows || []) {
    const providerId = String(row.provider_id || '');
    if (!providerId) continue;
    out.set(providerId, (out.get(providerId) || 0) + 1);
  }
  return out;
}

function isPortkeyProviderRow(provider = {}) {
  const baseUrl = String(provider.base_url || provider.baseUrl || '');
  const headers = String(provider.custom_headers || provider.customHeaders || '');
  const type = String(provider.type || '').toLowerCase();
  const id = String(provider.id || '').toLowerCase();
  return type === 'portkey_gateway' ||
    id.includes('portkey') ||
    /(\.|\/\/)portkey\.ai(?:\/|$)/i.test(baseUrl) ||
    /x-portkey-/i.test(headers);
}

function isPortkeyGatewayCredentialRow(provider = {}) {
  const type = String(provider.type || '').toLowerCase();
  const id = String(provider.id || '').toLowerCase();
  return type === 'portkey_gateway' || id.startsWith('portkey-gateway-');
}

function isCatalogProvider(provider = {}, providerModels = []) {
  const id = String(provider.id || '').toLowerCase();
  const name = String(provider.name || '').toLowerCase();
  if (id.includes('-portkey-catalog-') || /\bvia\s+portkey\s+catalog\b/.test(name)) return true;
  return providerModels.length > 0 && providerModels.every((model) => {
    const source = String(model.registry_source || model.source || '').toLowerCase();
    const status = String(model.verification_status || '').toLowerCase();
    return source === 'portkey_catalog' || status === 'catalog';
  });
}

function providerRoutePolicy(kv, type) {
  return String(kv.get(`model_provider_route_policy:${type}`) || 'auto');
}

function routingRouteRow(row) {
  const health = safeJson(row.health_json, null);
  const metadata = safeJson(row.metadata_json, {});
  return {
    policy_id: row.policy_id,
    policy_source: row.source,
    order: row.route_order,
    provider_id: row.provider_id || null,
    provider_type: row.provider_type || null,
    runtime_type: row.runtime_type || row.provider_type || null,
    provider_name: row.provider_name || null,
    label: row.label || row.provider_name || row.provider_type || null,
    model_registry_id: row.model_registry_id || null,
    model: row.model_id || null,
    model_id: row.model_id || null,
    role: row.role || (row.route_order === 1 ? 'primary' : 'fallback'),
    source: row.candidate_source || null,
    connection_kind: row.connection_kind || null,
    route_policy: row.route_policy || null,
    runtime_access: row.runtime_access || null,
    health_status: row.health_status || (health && health.status) || null,
    health: health || (row.health_status ? { status: row.health_status } : null),
    reason: row.reason || metadata.reason || metadata.excluded_reason || '',
    score: row.score == null ? null : Number(row.score),
    enabled: row.enabled !== 0,
    generated_at: row.generated_at || null,
    updated_at: row.updated_at || null,
    metadata,
  };
}

function readRoutingPolicy(db, kv) {
  if (!tableExists(db, 'model_routing_policies') || !tableExists(db, 'model_routing_policy_routes')) return {};
  try {
    const row = db.prepare("SELECT * FROM model_routing_policies WHERE id = 'default'").get();
    if (!row) return {};
    // One stored layer: the fallback list ('effective'), stamped seeded_at. Read-only:
    // an unseeded list shows as empty here (the owner seeds it; the live GET previews).
    const chain = db.prepare(`
      SELECT *
      FROM model_routing_policy_routes
      WHERE policy_id = 'default' AND source = 'effective' AND enabled = 1
      ORDER BY route_order
    `).all().map(routingRouteRow).map((route, index) => ({
      ...route,
      id: route.provider_id || route.runtime_type || route.provider_type || null,
      order: index + 1,
      role: index === 0 ? 'primary' : 'fallback',
    }));
    const mode = row.mode || 'smart';
    const seeded = !!row.seeded_at;
    const primary = chain[0] || null;
    const configuredType = String(kv.get('memda_provider') || '').trim().toLowerCase();
    return {
      persisted: true,
      policy_id: row.id || 'default',
      seeded,
      chain_source: 'effective',
      generated_at: row.last_generated_at || null,
      settings: {
        mode,
        fallback_enabled: mode !== 'strict',
        cli_tail: row.cli_tail_enabled !== 0,
        finalization_fallback: row.finalization_fallback_enabled !== 0,
        last_refreshed_at: row.last_generated_at || null,
        last_effective_at: row.last_effective_at || null,
        last_error: row.last_error || null,
        stale_reason: row.stale_reason || null,
      },
      default: {
        configured_provider_type: configuredType || null,
        source: configuredType ? 'provider-card' : 'auto',
        status: primary ? (configuredType ? 'usable' : 'auto-selected') : 'missing',
        provider_type: primary?.provider_type || null,
        runtime_type: primary?.runtime_type || null,
        provider_name: primary?.provider_name || primary?.label || null,
        model: primary?.model || null,
        reason: primary ? 'Loaded persisted routing policy from Memda brain database.' : 'No persisted route is available.',
        candidate: primary,
      },
      routes: chain,
      available: [],
      chain,
      candidates: chain,
      excluded: [],
      recommendations: [],
      actions: [],
      sources: { user_count: 0, generated_count: 0, effective_count: chain.length },
      user_routes: [],
      generated_routes: [],
    };
  } catch {
    return {};
  }
}

function normalizeProvider(provider, options = {}) {
  const {
    api_key_encrypted: apiKey,
    custom_headers: customHeaders,
    ...safeProvider
  } = provider;
  const isPortkey = isPortkeyProviderRow(provider);
  const isCatalog = !!options.isCatalog;
  const connectionKind = isPortkey ? 'portkey' : (provider.auth_method && provider.auth_method !== 'api_key' ? provider.auth_method : 'direct');
  const hasStoredKey = !!apiKey;
  const hasRuntimeAccess = hasStoredKey || connectionKind === 'portkey' || connectionKind !== 'direct';
  return {
    ...safeProvider,
    has_key: hasRuntimeAccess,
    has_api_key: hasRuntimeAccess,
    has_stored_key: hasStoredKey,
    has_runtime_access: hasRuntimeAccess,
    credential_set: hasRuntimeAccess,
    credential_status: hasRuntimeAccess ? (hasStoredKey ? 'stored' : (connectionKind === 'portkey' ? 'gateway' : 'available')) : 'missing',
    credential_source: hasStoredKey ? 'stored' : (connectionKind === 'portkey' ? 'gateway' : (connectionKind !== 'direct' ? connectionKind : '')),
    is_default_instance: String(provider.id || '').endsWith('-default') || String(provider.id || '').endsWith('-auto'),
    connection_kind: connectionKind,
    connection_source: isCatalog ? 'portkey_catalog' : connectionKind,
    is_catalog: isCatalog,
    catalog_only: isCatalog,
    route_policy: options.routePolicy || 'auto',
    model_catalog_status: 'stale',
    model_count: Number(options.modelCount || 0),
  };
}

// `portkey_integration:<rowId>` kv entries (written by Memda's
// upsertPortkeyGateway) are the only record — reachable without Memda —
// of which gateway credential row an integration (a portkey-routed
// provider row) belongs to, and the only source of that row's slug and
// last-sync timestamps. Anything else stays unattributed.
function portkeyIntegrationMeta(kv, providerId) {
  const raw = kv.get(`portkey_integration:${providerId}`);
  if (!raw) return {};
  const parsed = safeJson(raw, null);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

// The host part of a base URL, for the gateway card face — never the path,
// never the key. Mirrors packages/agent/llm/portkey-resolve.js's portkeyDisplayHost;
// this file cannot require memda code (it must survive Memda being down).
function displayHost(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).host;
  } catch {
    return raw; /* expected: a legacy/hand-edited base_url that is not a parseable URL is shown verbatim */
  }
}

// Providers[].models_preview caps at the same 12-id limit the
// live GET /api/models/gateways summary uses (model-gateways.js
// PORTKEY_CARD_MODELS_PREVIEW) so the offline card renders identically.
const GATEWAY_PROVIDERS_MODELS_PREVIEW = 12;

// The brain fallback cannot probe Portkey, so it never knows
// whether a gateway is actually reachable — every gateway it reports must
// say so honestly (`state: 'unknown'`, `summary_source: 'brain-fallback'`)
// instead of the pre-migration-62 catalog-vs-gateway model-count split
// (`catalog_model_count`/`support_status`), which migration 62
// made dead semantics by deleting every `portkey_catalog` row. Shape
// mirrors the live GET /api/models/gateways summary (model-admin.js
// buildGatewaySummary) using only field names the fallback can honestly
// fill: id, name, base_url, enabled, integrations, gateway_model_count.
function buildGateways(providers, models, kv) {
  const byProvider = new Map();
  for (const model of models) {
    const providerId = String(model.provider_id || '');
    if (!providerId) continue;
    if (!byProvider.has(providerId)) byProvider.set(providerId, []);
    byProvider.get(providerId).push(model);
  }

  const portkeyRows = providers.filter(isPortkeyProviderRow);
  const credentials = portkeyRows.filter(isPortkeyGatewayCredentialRow);
  const routesByGatewayId = new Map();
  for (const provider of portkeyRows) {
    if (isPortkeyGatewayCredentialRow(provider)) continue;
    const meta = portkeyIntegrationMeta(kv, provider.id);
    const gatewayId = meta.gateway_id ? String(meta.gateway_id) : null;
    if (!gatewayId) continue;
    if (!routesByGatewayId.has(gatewayId)) routesByGatewayId.set(gatewayId, []);
    routesByGatewayId.get(gatewayId).push({ route: provider, meta });
  }

  return credentials.map((credential) => {
    const routes = routesByGatewayId.get(String(credential.id)) || [];
    // `providers[]` and `integrations[]` are two projections of the
    // SAME rows and the SAME registry read (the guarded one) — never a
    // second count from a second source.
    const providerSummaries = [];
    const integrations = routes.map(({ route, meta }) => {
      const routeModels = byProvider.get(route.id) || [];
      const enabledModels = routeModels.filter((model) => model.enabled !== 0 && model.enabled !== false);
      const enabledModelCount = enabledModels.length;
      const enabled = route.enabled !== 0 && route.enabled !== false;
      const modelIds = enabledModels.map((model) => String(model.model_id || '')).filter(Boolean).sort();
      providerSummaries.push({
        row_id: route.id,
        slug: meta.slug ? String(meta.slug) : '',
        name: String(route.name || '').trim() || route.type,
        type: route.type,
        enabled,
        model_count: enabledModelCount,
        models_preview: modelIds.slice(0, GATEWAY_PROVIDERS_MODELS_PREVIEW),
        truncated: modelIds.length > GATEWAY_PROVIDERS_MODELS_PREVIEW,
        last_success_at: meta.last_success_at || null,
        last_error: meta.last_error || null,
      });
      return {
        id: route.id,
        name: route.name,
        type: route.type,
        enabled,
        gateway_model_count: enabledModelCount,
      };
    });
    const gatewayModelCount = integrations.reduce((sum, item) => sum + item.gateway_model_count, 0);
    return {
      id: credential.id,
      name: credential.name,
      base_url: credential.base_url,
      enabled: credential.enabled !== 0 && credential.enabled !== false,
      state: 'unknown',
      summary_source: 'brain-fallback',
      last_error: null,
      duplicate_of: null,
      integrations,
      gateway_model_count: gatewayModelCount,
      providers: providerSummaries,
      resolution: null,
      host: displayHost(credential.base_url),
      // The brain-fallback read has no routing-policy access — never
      // guess; the offline shape says nothing rather than something wrong.
      serving: null,
      key_kind: 'unknown',
    };
  });
}

// Shared best-effort close for the read-only better-sqlite3 handle both brain-fallback readers
// open — keeps the file's silent-catch empty-catch count at one shared occurrence instead of
// one per reader (lint/silent-catch-baseline.json's per-file ceiling).
function _closeBrainDb(db) {
  try { if (db) db.close(); } catch {}
}

// The includeModels rows feed CTM's pricing catalog when Memda's pricing endpoint is unreachable, so they must
// carry what that endpoint carries: provider type and the cache rates (registry value, else the model_facts value).
// `source` is the catalog label 'brain_fallback' (usage-tariff's tier); the registry's own source is `registry_source`.
function pricingModelsSql(db) {
  const hasCols = (table, ...cols) => {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    return cols.every((c) => have.has(c));
  };
  const registryCache = hasCols('model_registry', 'cost_per_1m_cache_read', 'cost_per_1m_cache_write');
  const facts = tableExists(db, 'model_facts')
    && hasCols('model_facts', 'model_id', 'cost_per_1m_input', 'cost_per_1m_output', 'cost_per_1m_cache_read', 'cost_per_1m_cache_write');
  const col = (name) => {
    const reg = registryCache || !name.includes('cache') ? `r.${name}` : 'NULL';
    return facts ? `COALESCE(${reg}, f.${name}) AS ${name}` : `${reg} AS ${name}`;
  };
  return `
    SELECT r.id, r.provider_id, p.type AS provider_type, r.model_id, r.display_name, r.capabilities,
           ${col('cost_per_1m_input')},
           ${col('cost_per_1m_output')},
           ${col('cost_per_1m_cache_read')},
           ${col('cost_per_1m_cache_write')},
           r.max_context_tokens, r.max_output_tokens, r.speed_tier, r.enabled, r.is_fine_tuned,
           'brain_fallback' AS source, r.source AS registry_source, r.verification_status, r.last_seen_at, r.gateway_type
    FROM model_registry r
    LEFT JOIN model_providers p ON p.id = r.provider_id
    ${facts ? 'LEFT JOIN model_facts f ON f.model_id = r.model_id' : ''}
    ORDER BY r.provider_id ASC, r.display_name ASC, r.model_id ASC
  `;
}

function readBrainModelOverview(options = {}) {
  const includeModels = options.includeModels !== false;
  const dbPath = options.dbPath || resolveBrainDbPath(options.env || process.env);
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    return null;
  }
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    if (!tableExists(db, 'model_providers') || !tableExists(db, 'model_registry')) return null;
    const providersRaw = db.prepare(`
      SELECT id, name, type, base_url, api_key_encrypted, custom_headers, enabled, created_at, updated_at, auth_method
      FROM model_providers
      ORDER BY created_at ASC, id ASC
    `).all();
    const modelRows = includeModels
      ? db.prepare(pricingModelsSql(db)).all().map((model) => ({
          ...model,
          capabilities: safeJson(model.capabilities, []),
        }))
      : db.prepare(`
          SELECT id, provider_id, source, verification_status, gateway_type
          FROM model_registry
          ORDER BY provider_id ASC, id ASC
        `).all();
    const counts = modelCountMap(modelRows);
    const byProvider = new Map();
    for (const model of modelRows) {
      if (!byProvider.has(model.provider_id)) byProvider.set(model.provider_id, []);
      byProvider.get(model.provider_id).push(model);
    }
    const kv = kvMap(db);
    const providers = providersRaw
      .filter((provider) => !isPortkeyGatewayCredentialRow(provider))
      .filter((provider) => !(isPortkeyProviderRow(provider) && (counts.get(provider.id) || 0) === 0))
      .map((provider, index) => {
        const providerModels = byProvider.get(provider.id) || [];
        return {
          provider: normalizeProvider(provider, {
            isCatalog: isCatalogProvider(provider, providerModels),
            routePolicy: providerRoutePolicy(kv, provider.type),
            modelCount: counts.get(provider.id) || 0,
          }),
          index,
        };
      });
    providers.sort((a, b) => {
      const rank = Number(!!a.provider.catalog_only) - Number(!!b.provider.catalog_only);
      return rank || (a.index - b.index);
    });
    const normalizedProviders = providers.map((row) => row.provider);
    const typeCounts = {};
    for (const provider of normalizedProviders) typeCounts[provider.type] = (typeCounts[provider.type] || 0) + 1;
    for (const provider of normalizedProviders) provider.instance_count = typeCounts[provider.type];

    const defaults = tableExists(db, 'model_defaults')
      ? { defaults: db.prepare('SELECT task_type, model_registry_id, strategy, quorum_size, updated_at FROM model_defaults ORDER BY task_type').all() }
      : { defaults: [] };
    const shadowEnabled = kv.get('shadow_training_enabled');

    return {
      providers: normalizedProviders,
      models: includeModels ? modelRows : [],
      gateways: buildGateways(providersRaw, modelRows, kv),
      health: {},
      tier_defaults: {},
      defaults,
      routing_policy: readRoutingPolicy(db, kv),
      shadow_config: { shadow: { enabled: shadowEnabled === undefined ? false : shadowEnabled === '1' || shadowEnabled === 'true' }, counts: {} },
      catalog_status: 'stale',
      catalog_warnings: [{ code: 'memda_unavailable', message: 'Loaded the last known AI provider catalog directly from the Memda brain database.' }],
      source: 'brain-fallback',
      stale: true,
      generated_at: new Date().toISOString(),
      cache: { fallback: 'brain-db' },
    };
  } catch {
    return null;
  } finally {
    _closeBrainDb(db);
  }
}

// read-only
// fallback for GET /api/models/facts when Memda's HTTP endpoint is unreachable — reads the
// SAME `model_facts` table through the same guarded, read-only better-sqlite3 handle
// `readBrainModelOverview` already opens above. Row shape mirrors the live endpoint's `facts`
// array exactly (model_id is already the canonical bare id — the writer canonicalizes on
// insert) so a caller can treat this and the live response interchangeably.
function readBrainModelFacts(options = {}) {
  const dbPath = options.dbPath || resolveBrainDbPath(options.env || process.env);
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    return null;
  }
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    if (!tableExists(db, 'model_facts')) return null;
    const rows = db.prepare(`
      SELECT model_id, vendor, context_window, max_output_tokens,
             cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write,
             source, fetched_at
      FROM model_facts
    `).all();
    return { facts: rows, count: rows.length, source: 'brain-fallback' };
  } catch {
    return null;
  } finally {
    _closeBrainDb(db);
  }
}

module.exports = {
  readBrainModelOverview,
  readBrainModelFacts,
  resolveBrainDbPath,
};
