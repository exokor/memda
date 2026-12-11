'use strict';

const {
  normalizePortkeyBaseUrl,
  integrationHeaders,
  parseCustomHeaders,
  isPortkeyIntegrationRow,
  isPortkeyProviderConfig,
  portkeySlugFromRow,
  portkeyIntegrationRowId,
  portkeyGatewaySuffix,
  portkeyHostKey,
  portkeyKeyFingerprint,
} = require('./portkey');
const { scaleDecimal, canonicalRateNumber } = require('@memda/shared/usage-pricing');
const { findSupportedModel } = require('./supported-models');
const { isDecideOnlyModel } = require('./decide-only');
const { generateRouteGroups } = require('./route-groups');
const { scheduleRebuild } = require('./model-identity');
const { notifyModelRegistryChanged } = require('../lib/ctm-model-registry-notify');
const { fetchJsonOrError, safeJson, _setRetrySleepForTest } = require('./portkey-http');
const { boolFlag } = require('../lib/env-flags');

const PORTKEY_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const PORTKEY_SYNC_INITIAL_DELAY_MS = 15 * 1000;
const PORTKEY_GATEWAY_CREDENTIAL_TYPE = 'portkey_gateway';
const PORTKEY_CONTROL_PLANE_URL = 'https://api.portkey.ai/v1';
const PORTKEY_PRICING_BASE_URL = 'https://configs.portkey.ai/pricing';
const PORTKEY_DISCOVERY_PAGE_SIZE = 50;
const PORTKEY_CATALOG_PAGE_SIZE = 500;

// Vendor names Memda has a dedicated LLM adapter for. A discovered
// provider whose vendor slug does not resolve to one of these keeps its own
// raw slug as its type (e.g. 'vertex-ai', 'fireworks-ai', 'modal') — see the
// fallback branch below. Never invents a mapping for the rest.
function normalizePortkeyProviderType(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('anthropic') || raw.includes('claude')) return 'anthropic';
  if (raw.includes('deepseek')) return 'deepseek';
  // NOTE: 'vertex' used to be folded into 'google' here for model-id
  // inference (a Gemini model id never says "vertex"). Portkey's control
  // plane, however, reports a real vendor slug 'vertex-ai' distinct from
  // 'google' — folding it in would conflate two different integrations.
  if (raw.includes('gemini') || raw.includes('google')) return 'google';
  if (raw.includes('moonshot') || raw.includes('kimi')) return 'moonshot';
  if (raw.includes('openai') || raw.includes('azure-openai')) return 'openai';
  if (raw.includes('zhipu') || raw.includes('z-ai') || raw.includes('zai') || raw.includes('glm')) return 'zai';
  return raw
    .replace(/^@/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
}

// Kept for model-admin.js (not part of this rewrite's scope — those call
// sites classify existing rows for the Gateways/Providers UI, unrelated to
// the sync core replaced here).
function isPortkeyGatewayCredentialRow(row = {}) {
  const type = String(row.type || row.provider_type || '').toLowerCase();
  const id = String(row.id || row.provider_id || '').toLowerCase();
  return type === PORTKEY_GATEWAY_CREDENTIAL_TYPE || id.startsWith('portkey-gateway-');
}

function isPortkeyProviderRow(row = {}) {
  if (isPortkeyGatewayCredentialRow(row)) return false;
  return isPortkeyProviderConfig({
    baseUrl: row.base_url || row.baseUrl,
    customHeaders: row.custom_headers || row.customHeaders,
  });
}

function modelLookupId(modelId) {
  const id = String(modelId || '').trim();
  const slash = id.lastIndexOf('/');
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function prettyGatewayModelName(model = {}) {
  const id = String(model.id || model.model_id || model.modelId || '').trim();
  if (model.name && model.name !== id) return model.name;
  const base = modelLookupId(id);
  return base || id;
}

function inferGatewayCapabilities(providerType, model = {}) {
  if (Array.isArray(model.capabilities) || (model.capabilities && typeof model.capabilities === 'object')) {
    return model.capabilities;
  }
  const id = String(model.id || model.model_id || model.modelId || '').trim();
  const supported = findSupportedModel(providerType, id) || findSupportedModel(providerType, modelLookupId(id));
  return supported?.capabilities || (isDecideOnlyModel({ providerType, modelId: id }) ? ['decide'] : ['chat']);
}

// Per-integration data-plane listing, scoped by the '@slug' header —
// never a virtual key.
async function listPortkeyModelsForIntegration({ baseUrl, apiKey, slug, fetchFn = fetch, timeoutMs = 8000 }) {
  const root = normalizePortkeyBaseUrl(baseUrl);
  const url = `${root}/models`;
  const headers = { 'x-portkey-api-key': apiKey, 'x-portkey-provider': `@${slug}` };
  const result = await fetchJsonOrError(fetchFn, url, {
    headers,
    timeoutMs,
    fallbackMessage: (status) => `Portkey models request failed (${status})`,
  });
  if (!result.ok) return result;
  const models = Array.isArray(result.body?.data) ? result.body.data : [];
  return { ok: true, models };
}

// Control-plane discovery, paged until `total` providers are seen.
async function discoverPortkeyIntegrations({
  apiKey,
  controlPlaneUrl = PORTKEY_CONTROL_PLANE_URL,
  fetchFn = fetch,
  timeoutMs = 8000,
} = {}) {
  const root = normalizePortkeyBaseUrl(controlPlaneUrl);
  const providers = [];
  let page = 0;
  let total = Infinity;
  while (providers.length < total) {
    const url = `${root}/providers?current_page=${page}&page_size=${PORTKEY_DISCOVERY_PAGE_SIZE}`;
    const result = await fetchJsonOrError(fetchFn, url, {
      headers: { 'x-portkey-api-key': apiKey },
      timeoutMs,
      fallbackMessage: (status) => `Portkey providers request failed (${status})`,
    });
    if (!result.ok) return result;
    const data = Array.isArray(result.body?.data) ? result.body.data : [];
    total = Number.isFinite(result.body?.total) ? result.body.total : data.length;
    for (const item of data) {
      providers.push({
        slug: item.slug,
        provider: item.provider,
        name: item.name,
        status: item.status,
        // Kept for a future identity-based twin grouping; today's
        // grouping still uses name (see models-gateways.js).
        integration_id: item.integration_id,
        workspace_id: item.workspace_id,
      });
    }
    if (!data.length) break;
    page += 1;
  }
  return { ok: true, providers };
}

// Data-plane Model Catalog listing, paged by offset/limit until `total`
// entries have been seen; grouped by the '@slug/' prefix into bare ids.
async function listPortkeyCatalogModels({
  baseUrl,
  apiKey,
  fetchFn = fetch,
  timeoutMs = 15000,
  pageSize = PORTKEY_CATALOG_PAGE_SIZE,
  fetchInit = null,
  // The host resolver reads ONE page — it only needs the
  // status/code of a single request to classify a host (200 vs 033 vs AB03 vs
  // 401), and `timeoutMs` is a PER-REQUEST budget, so a paging host would
  // otherwise let one "5 s per host" probe run for N x 5 s. The post-win
  // scoped sync still pages the whole catalog (maxPages stays Infinity).
  maxPages = Infinity,
} = {}) {
  const root = normalizePortkeyBaseUrl(baseUrl);
  const bySlug = new Map();
  let offset = 0;
  let total = Infinity;
  let seen = 0;
  let pages = 0;
  let last = {}; // Last page's HTTP status + raw body.total ride along as evidence for catalog_empty
  while (seen < total && pages < maxPages) {
    const url = `${root}/models?offset=${offset}&limit=${pageSize}`;
    const result = await fetchJsonOrError(fetchFn, url, {
      headers: { 'x-portkey-api-key': apiKey, 'x-portkey-fetch-integrated-models': 'true' },
      timeoutMs,
      fetchInit,
      fallbackMessage: (status) => `Portkey catalog request failed (${status})`,
    });
    if (!result.ok) return result;
    const data = Array.isArray(result.body?.data) ? result.body.data : [];
    total = Number.isFinite(result.body?.total) ? result.body.total : data.length;
    last = { status: typeof result.status === 'number' ? result.status : null, total: Number.isFinite(result.body?.total) ? result.body.total : null };
    for (const model of data) {
      const id = String(model.id || '').trim();
      const match = id.match(/^@([^/]+)\/(.+)$/);
      if (!match) continue;
      const [, slug, bareId] = match;
      if (!bySlug.has(slug)) bySlug.set(slug, []);
      bySlug.get(slug).push({ ...model, id: bareId });
    }
    seen += data.length;
    pages += 1;
    if (!data.length) break;
    offset += pageSize;
  }
  return { ok: true, bySlug, status: last.status ?? null, total: last.total ?? null };
}

function extractPortkeyPricing(modelConfig = {}) {
  const config = modelConfig.pricing_config || modelConfig;
  const payg = config.pay_as_you_go || {};
  // configs.portkey.ai/pricing/<type>.json prices are cents per token:
  // cost per 1M tokens in dollars = cents_per_token * 10^4 (exact digit shift).
  const toPer1m = (value) => {
    try { return canonicalRateNumber(scaleDecimal(value, 4)); } catch (_) { return null; /* expected: absent/non-numeric price means no price */ }
  };
  return {
    costPer1mInput: toPer1m(payg.request_token && payg.request_token.price),
    costPer1mOutput: toPer1m(payg.response_token && payg.response_token.price),
    costPer1mCacheRead: toPer1m(payg.cache_read_input_token && payg.cache_read_input_token.price),
    costPer1mCacheWrite: toPer1m(payg.cache_write_input_token && payg.cache_write_input_token.price),
  };
}

// (reworded "route override" — this is model_registry's one
// legitimate ROUTE-level cost writer, distinct from model_facts, which
// lib/model-facts.js's syncModelFacts owns exclusively): pricing is
// enrichment only — it UPDATEs cost fields on rows that already exist under
// this vendor type's integration rows; it never creates a provider row or a
// registry row.
async function enrichPricing({ brainApi, providerType, fetchFn = fetch }) {
  const brain = brainApi;
  const type = String(providerType || '').trim().toLowerCase();
  if (!brain || !type) return { ok: false, updated: 0 };
  const url = `${PORTKEY_PRICING_BASE_URL}/${type}.json`;
  let response;
  try {
    response = await fetchFn(url);
  } catch {
    return { ok: false, updated: 0 }; /* expected: pricing enrichment is best-effort; a network failure leaves cost fields untouched */
  }
  if (!response.ok) return { ok: false, updated: 0 };
  const body = await safeJson(response);
  if (!body || typeof body !== 'object') return { ok: false, updated: 0 };

  const rows = (brain.listModelProviders?.() || [])
    .filter((row) => String(row.type || '').toLowerCase() === type)
    .map((row) => brain.getModelProviderWithKey?.(row.id) || row)
    .filter((row) => isPortkeyIntegrationRow(row));

  const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
  let updated = 0;
  for (const row of rows) {
    const models = brain.listModelsByProvider?.(row.id) || [];
    for (const model of models) {
      const config = body[model.model_id];
      if (!config || typeof config !== 'object') continue;
      const pricing = extractPortkeyPricing(config);
      const columns = Object.entries({
        cost_per_1m_input: pricing.costPer1mInput,
        cost_per_1m_output: pricing.costPer1mOutput,
        cost_per_1m_cache_read: pricing.costPer1mCacheRead,
        cost_per_1m_cache_write: pricing.costPer1mCacheWrite,
      }).filter(([, value]) => value != null);
      if (!columns.length || !db) continue;
      db.prepare(`UPDATE model_registry SET ${columns.map(([name]) => `${name} = ?`).join(', ')} WHERE id = ?`)
        .run(...columns.map(([, value]) => value), model.id);
      updated += 1;
      if (columns.some(([name, value]) => model[name] !== value)) notifyModelRegistryChanged();
    }
  }
  return { ok: true, updated };
}

function gatewayMetadataFor(gateway) {
  const headers = parseCustomHeaders(gateway.custom_headers || gateway.customHeaders);
  return headers['x-portkey-metadata'] || null;
}

function readIntegrationMeta(brain, rowId) {
  if (typeof brain.getKv !== 'function') return {};
  try {
    const raw = brain.getKv(`portkey_integration:${rowId}`);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; /* expected: legacy or malformed kv value; treated as no prior metadata */
  }
}

function writeIntegrationMeta(brain, rowId, meta) {
  if (typeof brain.setKv !== 'function') return;
  brain.setKv(`portkey_integration:${rowId}`, JSON.stringify(meta));
}

// An existing integration row for this gateway already carrying `slug`
// (e.g. the row migration 62 converted in place) is reused by id rather than
// re-created under the new naming convention, so pins survive.
function findExistingIntegrationRowId(brain, rows, gatewayId, slug) {
  for (const row of rows) {
    if (!isPortkeyIntegrationRow(row)) continue;
    if (portkeySlugFromRow(row) !== slug) continue;
    const meta = readIntegrationMeta(brain, row.id);
    if (meta.gateway_id === gatewayId) return row.id;
  }
  return null;
}

function upsertIntegrationRow(brain, gateway, provider, rows, now) {
  const slug = String(provider.slug || '').trim();
  const existingRowId = findExistingIntegrationRowId(brain, rows, gateway.id, slug);
  const rowId = existingRowId || portkeyIntegrationRowId(gateway.id, slug);
  const vendorType = normalizePortkeyProviderType(provider.provider) || 'unknown';
  const metadata = gatewayMetadataFor(gateway);
  const enabled = String(provider.status || '').toLowerCase() === 'active' ? 1 : 0;
  const priorMeta = readIntegrationMeta(brain, rowId);

  brain.upsertModelProvider({
    id: rowId,
    name: provider.name || `${vendorType} (${slug})`,
    type: vendorType,
    baseUrl: gateway.base_url || gateway.baseUrl,
    apiKeyEncrypted: gateway.api_key_encrypted || gateway.apiKeyEncrypted,
    customHeaders: JSON.stringify(integrationHeaders({ slug, metadata })),
    enabled,
  });
  writeIntegrationMeta(brain, rowId, {
    gateway_id: gateway.id,
    slug,
    created_at: priorMeta.created_at || now,
    last_success_at: priorMeta.last_success_at,
    last_error: priorMeta.last_error,
    models_seen: priorMeta.models_seen,
    // Present only when the control-plane item carried it — never
    // written as null, so a reader can tell "not offered" from "cleared".
    ...(provider.integration_id != null ? { integration_id: provider.integration_id } : {}),
    ...(provider.workspace_id != null ? { workspace_id: provider.workspace_id } : {}),
  });

  const freshRow = brain.getModelProviderWithKey?.(rowId);
  const existingIdx = rows.findIndex((row) => row.id === rowId);
  if (existingIdx >= 0) rows[existingIdx] = freshRow || rows[existingIdx];
  else if (freshRow) rows.push(freshRow);

  return { rowId, slug, type: vendorType, enabled };
}

// A NON-EMPTY `ok` listing (catalog or passthrough) is authoritative —
// it refreshes rows and disables omitted ones ('manual' rows excepted). An empty
// `ok` listing for an integration with ≥1 enabled row never reaches here: it is
// reported as `catalog_empty`. Transient failures too.
function upsertLiveModels(brain, rowInfo, models, verificationStatus, now) {
  const seenIds = new Set();
  let imported = 0;
  for (const model of models || []) {
    const modelId = String(model.id || model.model_id || model.modelId || '').trim();
    if (!modelId) continue;
    seenIds.add(modelId);
    const registryId = `${rowInfo.rowId}:${modelId}`;
    const existing = brain.getModelRegistryEntry?.(registryId);
    brain.upsertModelRegistryEntry({
      id: registryId,
      providerId: rowInfo.rowId,
      modelId,
      displayName: prettyGatewayModelName({ id: modelId, name: model.name }),
      capabilities: inferGatewayCapabilities(rowInfo.type, { id: modelId }),
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus,
      lastSeenAt: now,
    });
    if (!existing) imported += 1;
  }
  const existingModels = brain.listModelsByProvider?.(rowInfo.rowId) || [];
  let disabled = 0;
  for (const row of existingModels) {
    if (!seenIds.has(row.model_id) && row.source !== 'manual') {
      brain.disableModelRegistryEntry?.(row.id);
      disabled += 1;
    }
  }
  scheduleRebuild(brain); // Debounced identity rebuild after this registry write
  if (imported > 0 || disabled > 0) notifyModelRegistryChanged();
  return { modelsSeen: seenIds.size, imported, disabled };
}

async function syncModelsForIntegration(brain, gateway, rowInfo, catalog, { fetchFn, now, result }) {
  let models = null;
  let verificationStatus = 'live';
  let listError = null;

  if (catalog.ok) {
    models = catalog.bySlug.get(rowInfo.slug) || [];
    // A zero-model ok listing never disables rows enabled now (the control plane timed
    // out while the catalog still answered 200) — report it via the error branch below.
    const enabledNow = models.length ? 0 : (brain.listModelsByProvider?.(rowInfo.rowId) || []).length;
    if (enabledNow > 0) {
      console.warn(`[portkey-sync] catalog_empty slug=${rowInfo.slug} row=${rowInfo.rowId} enabled=${enabledNow} status=${catalog.status ?? 200} total=${catalog.total ?? 'n/a'} data=0`);
      listError = { ok: false, status: catalog.status ?? 200, code: 'catalog_empty', message: `Portkey catalog listed 0 models for ${rowInfo.slug} while ${enabledNow} are enabled; rows kept` };
    }
  } else if (catalog.transient) {
    // A transient catalog failure says nothing about this integration's
    // models — report and change NOTHING (never swap in a passthrough listing,
    // which could disable every vendor's models).
    listError = {
      ok: false,
      status: catalog.status,
      code: catalog.code || 'transient',
      message: `Portkey catalog unavailable after ${catalog.attempts} attempts: ${catalog.message}`,
    };
  } else {
    const listed = await listPortkeyModelsForIntegration({
      baseUrl: gateway.base_url || gateway.baseUrl,
      apiKey: gateway.api_key_encrypted || gateway.apiKeyEncrypted,
      slug: rowInfo.slug,
      fetchFn,
    });
    if (listed.ok) {
      models = listed.models;
      verificationStatus = 'live-passthrough';
    } else {
      listError = listed;
    }
  }

  if (listError) {
    result.errors.push({ gateway_id: gateway.id, row_id: rowInfo.rowId, code: listError.code, error: listError.message });
    const meta = readIntegrationMeta(brain, rowInfo.rowId);
    writeIntegrationMeta(brain, rowInfo.rowId, { ...meta, last_error: listError.message });
    result.integrations.push({
      row_id: rowInfo.rowId, gateway_id: gateway.id, slug: rowInfo.slug, type: rowInfo.type,
      models_seen: 0, imported: 0, disabled: 0, error: listError.message,
    });
    return;
  }

  const summary = upsertLiveModels(brain, rowInfo, models, verificationStatus, now);
  const meta = readIntegrationMeta(brain, rowInfo.rowId);
  writeIntegrationMeta(brain, rowInfo.rowId, { ...meta, last_success_at: now, last_error: '', models_seen: summary.modelsSeen });
  result.integrations.push({
    row_id: rowInfo.rowId, gateway_id: gateway.id, slug: rowInfo.slug, type: rowInfo.type,
    models_seen: summary.modelsSeen, imported: summary.imported, disabled: summary.disabled,
  });
}

// key_scope: `can_list_providers`/`can_list_catalog` are the last
// discovery/catalog outcomes for this gateway; `code` is the most recent
// non-ok code between the two. Read-merge-write so a discovery-only call
// (which returns before the catalog call ever runs) never clobbers the
// catalog half with a stale default.
function readKeyScope(brain, gatewayId) {
  if (typeof brain.getKv !== 'function') return {};
  try {
    const raw = brain.getKv(`portkey_gateway:${gatewayId}:key_scope`);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; /* expected: legacy or malformed kv value; treated as no prior key_scope */
  }
}

// The skipped_disabled_at stamp must NOT
// restamp `checked_at` — a disabled gateway that was never probed is not
// suddenly "checked" just because the sweep noted it was skipped (that
// would make classifyGatewayState's `unchecked` rule lie, and a
// re-enabled never-probed gateway would wrongly classify as
// `scope_limited` instead of `unchecked`). Every OTHER caller (the sync's
// real discovery/catalog writes, the probe route) restamps checked_at as
// before — only the sweep caller opts out.
function writeKeyScope(brain, gatewayId, patch, now, { restampCheckedAt = true } = {}) {
  if (typeof brain.setKv !== 'function') return;
  const prior = readKeyScope(brain, gatewayId);
  const merged = { ...prior, ...patch };
  if (restampCheckedAt) merged.checked_at = now;
  brain.setKv(`portkey_gateway:${gatewayId}:key_scope`, JSON.stringify(merged));
}

// Builds the `last_error` object writeKeyScope's patch carries for a
// failed plane call — a status of 0/undefined (fetchJsonOrError's catch
// branch, no HTTP response at all) is a transport error, reported as
// `status: null, code: 'transport'` so classifyGatewayState's 'unreachable'
// rule (`plane==='data' && status===null`) can key off it.
function portkeyPlaneError(plane, result, now) {
  if (!result || result.ok) return null;
  const isTransport = !result.status;
  return {
    plane,
    status: isTransport ? null : result.status,
    code: isTransport ? 'transport' : (result.code || ''),
    message: result.message || '',
    at: now,
  };
}

// Id equality without building a RegExp out of
// `suffix` (a gateway id is operator-controlled; interpolating it into a
// dynamic RegExp source is unnecessary risk when a plain string check does
// the same match). Equivalent to `^[a-z0-9-]+-portkey-catalog-<suffix>$`.
function isLegacyCatalogProviderId(id, legacySuffix) {
  return id.length > legacySuffix.length && id.endsWith(legacySuffix) && /^[a-z0-9-]+$/.test(id);
}

// A pre-migration runtime kept
// running its old 3-hourly sync after migration 62 already converted this
// gateway's rows, re-creating `<type>-portkey-catalog-<gatewaySuffix>`
// provider rows and their `source='portkey_catalog'` registry rows.
// Migration 62 will not run again, so every sync pass prunes these legacy
// shapes for THIS gateway's suffix — never `portkey-int-*` rows,
// `source='portkey'` registry rows, or user-created providers. Counted
// before deleting so `legacyCatalogPruned.models` is accurate whether or not
// the FK `ON DELETE CASCADE` on model_registry.provider_id (schema.js) beats
// the explicit `deleteModelRegistryByProvider` below to it. Only covers
// registry rows tied to a legacy provider row that still exists — an
// orphaned `source='portkey_catalog'` row with no matching provider row is
// not this function's problem.
function pruneLegacyCatalogRows(brain, rows, gateway, result) {
  const suffix = portkeyGatewaySuffix(gateway.id);
  if (!suffix) return;
  const legacySuffix = `-portkey-catalog-${suffix}`;
  const legacyProviders = (rows || brain.listModelProviders?.() || [])
    .filter((row) => isLegacyCatalogProviderId(String(row.id || ''), legacySuffix))
    // Id shape alone is not proof of legacy-ness — a real gateway row or
    // a real Portkey integration row (x-portkey-provider: '@slug') must
    // never be pruned even if its id happens to end with this suffix shape.
    .filter((row) => row.type !== 'portkey_gateway' && !isPortkeyIntegrationRow(row));
  if (legacyProviders.length === 0) return;

  // Count through the models-domain helper (backend-agnostic via the
  // injected getDb(), unlike a raw brain.getDb() which is undefined on a
  // pg-backed brain) and count every row of the provider — the same rows
  // deleteModelRegistryByProvider below deletes, not just the
  // source='portkey_catalog' subset.
  let modelsPruned = 0;
  for (const provider of legacyProviders) {
    if (typeof brain.countModelRegistryByProvider === 'function') {
      modelsPruned += brain.countModelRegistryByProvider(provider.id);
    }
    if (typeof brain.deleteModelRegistryByProvider === 'function') brain.deleteModelRegistryByProvider(provider.id);
    if (typeof brain.deleteModelProvider === 'function') brain.deleteModelProvider(provider.id);
  }

  if (!result.legacyCatalogPruned) result.legacyCatalogPruned = { providers: 0, models: 0 };
  result.legacyCatalogPruned.providers += legacyProviders.length;
  result.legacyCatalogPruned.models += modelsPruned;
}

// The identity of the credential a run is probing — the same (host,
// key fingerprint) pair model-admin.js uses, plus `enabled` (a sweep
// must stop writing for a gateway turned off mid-run). Never logged, never
// persisted: in-memory comparison only.
function gatewayCredentialIdentity(row) {
  if (!row) return null;
  const baseUrl = String(row.base_url || row.baseUrl || '');
  let hostKey;
  try {
    hostKey = portkeyHostKey(baseUrl);
  } catch {
    hostKey = baseUrl.trim().toLowerCase(); /* expected: a malformed stored base_url still has to compare equal to itself */
  }
  return {
    hostKey,
    fingerprint: portkeyKeyFingerprint(row.api_key_encrypted || row.apiKeyEncrypted || ''),
    enabled: row.enabled !== 0 && row.enabled !== false,
  };
}

// The row as it stands NOW, key included — `undefined` when this brain has
// no key-bearing read, which is NOT `null` ("the row is gone"): staleness
// is undetectable there, so the run proceeds on its snapshot as before.
function readGatewayRow(brain, gatewayId) {
  if (typeof brain.getModelProviderWithKey !== 'function') return undefined;
  return brain.getModelProviderWithKey(gatewayId) || null;
}

// meta-test: `syncPortkeyGateways` snapshots
// every gateway row once and walks them sequentially, so a PATCH
// {baseUrl}|{apiKey} (which re-syncs the gateway itself) can land while this
// gateway's discovery/catalog call is still in flight. Every write that
// follows would describe a credential that no longer exists — a resurrected
// 033/`needs_data_plane_url` flag, or the stale base_url/key stamped onto
// every integration row. So the row is re-read before each write phase and
// the run gives up the moment it is gone, disabled, or a different
// credential. `stale_run` is a warning: nothing failed, it is just too late.
function makeStaleRunGuard(brain, gateway, result) {
  const baseline = gatewayCredentialIdentity(gateway);
  let reported = false;
  return function isStale() {
    if (!baseline) return false;
    const row = readGatewayRow(brain, gateway.id);
    if (row === undefined) return false;
    const current = gatewayCredentialIdentity(row);
    const stale = !current
      || (baseline.enabled && !current.enabled)
      || current.hostKey !== baseline.hostKey
      || current.fingerprint !== baseline.fingerprint;
    if (stale && !reported) {
      reported = true;
      result.warnings.push({
        gateway_id: gateway.id,
        scope: 'stale_run',
        warning: 'gateway row changed while this sync was in flight; skipped the remaining writes',
      });
    }
    return stale;
  };
}

async function syncOneGateway(brain, gatewaySnapshot, rows, { fetchFn, now, result }) {
  // Re-read at entry — the snapshot `syncPortkeyGateways` took may
  // already be one PATCH old by the time this gateway's turn comes round.
  const gateway = readGatewayRow(brain, gatewaySnapshot.id) || gatewaySnapshot;
  const isStale = makeStaleRunGuard(brain, gateway, result);
  pruneLegacyCatalogRows(brain, rows, gateway, result);
  const controlPlaneUrl = (typeof brain.getKv === 'function' && brain.getKv(`portkey_gateway:${gateway.id}:control_plane_url`)) || PORTKEY_CONTROL_PLANE_URL;
  const apiKey = gateway.api_key_encrypted || gateway.apiKeyEncrypted;

  const discovered = await discoverPortkeyIntegrations({ apiKey, controlPlaneUrl, fetchFn });
  if (isStale()) return;
  writeKeyScope(brain, gateway.id, {
    can_list_providers: discovered.ok,
    code: discovered.ok ? '' : (discovered.code || ''),
    last_error: discovered.ok ? null : portkeyPlaneError('control', discovered, now),
  }, now);
  // A workspace key
  // scoped without provider-list permission gets 403/AB03 on /providers. That
  // is a fact about the KEY's scope, not about the gateway: the integration
  // rows migration 62 already converted (or the operator added by hand) are
  // still reachable on the data plane via `x-portkey-provider: @slug`. Aborting
  // the whole gateway here left the gateway showing "Not connected"
  // with a null verification_status forever. So fall back to this gateway's
  // EXISTING integration rows and continue; only a gateway with none left is a
  // real error.
  let integrationRows;
  if (!discovered.ok) {
    integrationRows = rows
      .filter((row) => isPortkeyIntegrationRow(row) && readIntegrationMeta(brain, row.id).gateway_id === gateway.id)
      .map((row) => ({ rowId: row.id, slug: portkeySlugFromRow(row), type: row.type }));
    if (integrationRows.length === 0) {
      result.errors.push({ gateway_id: gateway.id, code: discovered.code, error: discovered.message });
      return;
    }
    result.warnings.push({
      gateway_id: gateway.id,
      scope: 'discovery',
      code: discovered.code,
      warning: discovered.message,
    });
  } else {
    integrationRows = discovered.providers.map((provider) => upsertIntegrationRow(brain, gateway, provider, rows, now));
  }

  const catalog = await listPortkeyCatalogModels({ baseUrl: gateway.base_url || gateway.baseUrl, apiKey, fetchFn });
  if (isStale()) return;
  // last_error is the most recent FAILING plane — a data-plane failure
  // always wins (it is checked last here); a data-plane success clears a
  // stale error only if control also succeeded, so a still-failing control
  // plane is not silently forgotten.
  writeKeyScope(brain, gateway.id, {
    can_list_catalog: catalog.ok,
    code: catalog.ok ? '' : (catalog.code || ''),
    last_error: !catalog.ok
      ? portkeyPlaneError('data', catalog, now)
      : (!discovered.ok ? portkeyPlaneError('control', discovered, now) : null),
  }, now);
  const needsDataPlane = !catalog.ok && catalog.code === '033';
  if (typeof brain.setKv === 'function') {
    if (needsDataPlane) brain.setKv(`portkey_gateway:${gateway.id}:needs_data_plane_url`, '1');
    else if (catalog.ok) brain.setKv(`portkey_gateway:${gateway.id}:needs_data_plane_url`, '');
  }
  // The kv flag above stays as the record of fact; a 033 ALSO
  // means "this gateway's host is wrong" — the run collects the id here and
  // syncPortkeyGateways hands the whole list to the host resolver once the
  // run is over (outside this gateway's stale guard).
  if (needsDataPlane && !result.needs_resolution.includes(gateway.id)) result.needs_resolution.push(gateway.id);

  // A 033 on the data plane changes nothing for this gateway
  // beyond the kv flag above — the discovered integration rows still land,
  // but no model listing (live or fallback) runs against a plane we know is
  // wrong.
  if (!needsDataPlane) {
    for (const rowInfo of integrationRows) {
      await syncModelsForIntegration(brain, gateway, rowInfo, catalog, { fetchFn, now, result });
      // Each integration's listing is its own network round-trip.
      if (isStale()) return;
    }
    // Auto-create/refresh generated route groups for this gateway
    // now that its live rows are up to date — strictly after the live-row
    // upserts/disables above, strictly before pricing enrichment below (a
    // best-effort, ordering-insensitive pass).
    try {
      generateRouteGroups(brain, { gatewayId: gateway.id });
    } catch (err) {
      result.warnings.push({ gateway_id: gateway.id, scope: 'route_groups', warning: err && err.message ? err.message : String(err) });
    }
    // Pricing enrichment runs once per distinct vendor type this
    // gateway touched, strictly AFTER the last registry upsert/disable above
    // — "no request to configs.portkey.ai during route creation" is
    // about ordering, not absence. Best-effort: a failure is a warning, never
    // an error, and never rolls back the rows already written.
    const vendorTypes = integrationRows.map((row) => row.type).filter(Boolean);
    await enrichPricingForTypes(brain, vendorTypes, gateway, { fetchFn, result });
  }
  // A 033 gateway (needsDataPlane) gets no pricing pass either — its "no
  // row changes" while flagged covers cost fields too.
}

async function enrichPricingForTypes(brain, vendorTypes, gateway, { fetchFn, result }) {
  const seen = new Set();
  for (const vendorType of vendorTypes) {
    if (!vendorType || seen.has(vendorType)) continue;
    seen.add(vendorType);
    let pricing;
    try {
      pricing = await enrichPricing({ brainApi: brain, providerType: vendorType, fetchFn });
    } catch (err) {
      pricing = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    if (!pricing || !pricing.ok) {
      result.warnings.push({
        gateway_id: gateway.id,
        scope: 'pricing',
        provider_type: vendorType,
        warning: (pricing && pricing.error) || 'pricing enrichment unavailable',
      });
    }
  }
}

function finalizeSyncKv(brain, now, result) {
  if (typeof brain.setKv !== 'function') return;
  brain.setKv('model_gateway_sync:portkey:last_run_at', now);
  if (result.errors.length === 0) {
    brain.setKv('model_gateway_sync:portkey:last_success_at', now);
    brain.setKv('model_gateway_sync:portkey:last_error', '');
  } else {
    brain.setKv('model_gateway_sync:portkey:last_error', result.errors.map((item) => `${item.gateway_id}: ${item.error}`).join('; '));
  }
}

// The one seam from this module to the host resolver. It is a
// registration rather than a `require('./portkey-resolve')` because the
// resolver requires THIS module for its probe/stale-guard/key_scope
// primitives, and lint/dependency-rules.json's cycle ceiling is 0 — so the
// edge may only run one way. llm/portkey-resolve.js calls this at module
// load, and http/model-gateways.js (which every route- and boot-carrying
// process loads) requires the resolver, so the hook is armed wherever a sync
// can actually run. Exactly one starter; last registration wins.
let _resolutionStarter = null;

function setResolutionStarter(fn) {
  _resolutionStarter = typeof fn === 'function' ? fn : null;
}

async function syncPortkeyGateways({
  brainApi,
  gatewayId = null,
  integrationRowId = null,
  fetchFn = fetch,
  now = new Date().toISOString(),
  // Set by the resolver's own post-win sync so a 033 seen inside it cannot
  // start a second resolution for the same gateway (no recursion).
  fromResolver = false,
} = {}) {
  const brain = brainApi || require('../lib/brain-events').getBrainCapabilities();
  const rows = (brain.listModelProviders?.() || []).map((row) => brain.getModelProviderWithKey?.(row.id) || row);
  const result = { gateway: 'portkey', synced_at: now, integrations: [], errors: [], warnings: [], needs_resolution: [], legacyCatalogPruned: { providers: 0, models: 0 } };

  if (integrationRowId) {
    const row = rows.find((candidate) => candidate.id === integrationRowId) || brain.getModelProviderWithKey?.(integrationRowId);
    if (row && isPortkeyIntegrationRow(row)) {
      const meta = readIntegrationMeta(brain, row.id);
      const gateway = meta.gateway_id ? rows.find((candidate) => candidate.id === meta.gateway_id) : null;
      const rowInfo = { rowId: row.id, slug: portkeySlugFromRow(row), type: row.type };
      const catalog = await listPortkeyCatalogModels({ baseUrl: row.base_url || row.baseUrl, apiKey: row.api_key_encrypted || row.apiKeyEncrypted, fetchFn });
      await syncModelsForIntegration(brain, gateway || row, rowInfo, catalog, { fetchFn, now, result });
      await enrichPricingForTypes(brain, [rowInfo.type], gateway || row, { fetchFn, result });
      finalizeSyncKv(brain, now, result);
      return result;
    }
    // integrationRowId didn't resolve to an integration row (e.g. the caller
    // actually passed a gateway id) — fall through to the gateway-scoped sync
    // below rather than silently doing nothing.
  }

  let gateways = rows.filter((row) => String(row.type || '').toLowerCase() === PORTKEY_GATEWAY_CREDENTIAL_TYPE);
  if (gatewayId) {
    // An explicit gatewayId is the operator asking for THIS gateway (the "Sync
    // now" button on its card), so it runs even while disabled.
    gateways = gateways.filter((row) => row.id === gatewayId);
  } else {
    // The hourly unscoped sweep must not spend a discovery
    // request on a gateway the operator turned off. The legacy-catalog
    // prune still runs for a disabled gateway's rows (syncOneGateway, which
    // also prunes, is never called for it below) — the legacy rows
    // migration 62 left behind belong to disabled gateways too. The
    // sweep does stamp key_scope.skipped_disabled_at (via writeKeyScope) so
    // the Gateways card can say *when* a disabled gateway was last seen
    // skipped, without spending a discovery/catalog request on it.
    const disabledGateways = gateways.filter((row) => row.enabled === 0 || row.enabled === false);
    for (const gateway of disabledGateways) {
      pruneLegacyCatalogRows(brain, rows, gateway, result);
      writeKeyScope(brain, gateway.id, { skipped_disabled_at: now }, now, { restampCheckedAt: false });
    }
    gateways = gateways.filter((row) => row.enabled !== 0 && row.enabled !== false);
  }

  for (const gateway of gateways) {
    await syncOneGateway(brain, gateway, rows, { fetchFn, now, result });
  }

  finalizeSyncKv(brain, now, result);
  // A 033 is the trigger for host resolution. Fire-and-forget, after the
  // whole run (so no gateway's stale guard is still open), and never from the
  // resolver's own post-win sync.
  if (!fromResolver && !_resolutionStarter && result.needs_resolution.length) {
    // A 033 with nobody to resolve it is a silent dead end — the card
    // would keep showing "wrong data plane" with no job behind it. Say so
    // (ids only; never key material).
    console.warn(`[portkey-sync] 033 seen but no resolution starter registered gateway=${result.needs_resolution.join(',')}`);
  }
  if (!fromResolver && _resolutionStarter && result.needs_resolution.length) {
    for (const id of result.needs_resolution) {
      try {
        Promise.resolve(_resolutionStarter({ brainApi: brain, gatewayId: id, reason: 'sync_033', fetchImpl: fetchFn }))
          .catch((err) => console.warn(`[portkey-sync] resolution for ${id} failed: ${err && err.message ? err.message : err}`));
      } catch (err) {
        console.warn(`[portkey-sync] could not start resolution for ${id}: ${err && err.message ? err.message : err}`);
      }
    }
  }
  return result;
}

// Run the sync where its synchronous SQLite I/O belongs — the brain
// owner worker, which holds the writable brain handle — instead of on the daemon
// main thread, where a busy disk turned every route-group/model-registry write into
// a 10 s+ heartbeat miss. The owner runs the WHOLE sync
// under ONE op (`gatewayRouteSync`), exactly as `modelAdminRequest` already runs the
// model-admin HTTP chain (workers/brain-owner-custom-calls.js:161); no per-write op.
//
// Flag off (or no owner client — a test or child context), the historical in-process
// path runs unchanged. Flag on, the daemon main thread only awaits the owner's result.
function _gatewayRouteSyncPayload(opts = {}) {
  return {
    mode: opts.mode === 'regenerate-route-groups' ? 'regenerate-route-groups' : 'sync',
    gatewayId: opts.gatewayId || null,
    integrationRowId: opts.integrationRowId || null,
  };
}

// The body the owner worker runs: THIS process holds the writable brain, so the sync
// writes its rows here and returns a JSON-serialisable result. `payload` carries only
// plain data (ids and a mode), never functions.
async function runGatewayRouteSyncOwnerCall(brain, payload = {}) {
  if (!brain) throw new Error('gatewayRouteSync requires the owner brain');
  if (payload.mode === 'regenerate-route-groups') {
    return generateRouteGroups(brain, { gatewayId: payload.gatewayId || null });
  }
  return syncPortkeyGateways({
    brainApi: brain,
    gatewayId: payload.gatewayId || null,
    integrationRowId: payload.integrationRowId || null,
  });
}

// Send one `gatewayRouteSync` op to whichever brain owner this process
// can reach, reproducing lib/brain-service.js#writeBrain's two non-embedded routes
// (writeBrain:104-124) against the same two client modules. writeBrain itself cannot
// be used here: llm/portkey-sync.js is ALREADY reachable from the owner-side brain
// cluster (brain/migrations.js lazily requires this module), so a
// `require('../lib/brain-service')` edge closes a 42-node require cycle that
// tools/dependency-lint.js refuses at its 0-cycle baseline. Neither client module below
// can reach back into llm/ (checked with a graph probe), so these edges stay acyclic.
// `gatewayRouteSync` is not a method of the isolated brain and not in writeBrain's
// EMBEDDED_CUSTOM_WRITES, so writeBrain's embedded branch is a no-op for this op and
// is deliberately not reproduced. Keep this in step with writeBrain if it changes.
function _dispatchGatewayRouteSyncToOwner(payload) {
  const { getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
  const client = getSharedBrainOwnerClient();
  if (client && typeof client.brainCall === 'function') {
    return Promise.resolve(client.brainCall('gatewayRouteSync', [payload]))
      .then((envelope) => (envelope && Object.prototype.hasOwnProperty.call(envelope, 'result') ? envelope.result : null));
  }
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner && typeof parentBrainOwner.isAvailable === 'function' && parentBrainOwner.isAvailable()) {
    return Promise.resolve(parentBrainOwner.request('brainCall', { method: 'gatewayRouteSync', args: [payload] }))
      .then((envelope) => (envelope && Object.prototype.hasOwnProperty.call(envelope, 'result') ? envelope.result : envelope));
  }
  const err = new Error('Brain owner is unavailable; operation was not executed');
  err.code = 'MEMDA_BRAIN_OWNER_UNAVAILABLE';
  err.retryAfterMs = 500;
  return Promise.reject(err);
}

// One in-flight sync per (mode, gateway, integration) — a second trigger joins the
// first instead of starting another. The hourly loop keeps its own `running` latch;
// this is the shared one the HTTP triggers also pass through.
const _gatewayRouteSyncInFlight = new Map();

function _runGatewayRouteSyncLocally(payload, opts) {
  const brainApi = opts.brainApi || require('../lib/brain-events').getBrainCapabilities();
  if (payload.mode === 'regenerate-route-groups') {
    return Promise.resolve(generateRouteGroups(brainApi, { gatewayId: payload.gatewayId || null }));
  }
  return syncPortkeyGateways({
    brainApi,
    gatewayId: payload.gatewayId || null,
    integrationRowId: payload.integrationRowId || null,
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
  });
}

/**
 * Dispatch one gateway sync/route-regenerate.
 * @param {{brainApi?:object, gatewayId?:string, integrationRowId?:string, mode?:string, fetchFn?:Function}} opts
 * @returns {Promise<object>} the sync result (or generateRouteGroups summary) — the same
 *   shape the HTTP routes returned before, so their response bodies are unchanged.
 */
async function runGatewayRouteSync(opts = {}) {
  const payload = _gatewayRouteSyncPayload(opts);
  const key = `${payload.mode}|${payload.gatewayId || ''}|${payload.integrationRowId || ''}`;
  const existing = _gatewayRouteSyncInFlight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    if (!boolFlag('MEMDA_GATEWAY_SYNC_WORKER', true)) return _runGatewayRouteSyncLocally(payload, opts);
    try {
      return await _dispatchGatewayRouteSyncToOwner(payload);
    } catch (err) {
      // No owner client (test/child context) or the op is not serviceable here: fall
      // back to today's in-process path rather than losing the sync.
      if (err && (err.code === 'MEMDA_BRAIN_OWNER_UNAVAILABLE' || err.code === 'MEMDA_BRAIN_CALL_FORBIDDEN')) {
        return _runGatewayRouteSyncLocally(payload, opts);
      }
      throw err;
    }
  })().finally(() => {
    if (_gatewayRouteSyncInFlight.get(key) === promise) _gatewayRouteSyncInFlight.delete(key);
  });
  _gatewayRouteSyncInFlight.set(key, promise);
  return promise;
}

function startPortkeyModelSyncLoop(options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : PORTKEY_SYNC_INTERVAL_MS;
  const initialDelayMs = Number.isFinite(options.initialDelayMs) ? options.initialDelayMs : PORTKEY_SYNC_INITIAL_DELAY_MS;
  const log = options.log || console;
  let stopped = false;
  let timer = null;
  let running = false;

  const schedule = (delay) => {
    if (stopped) return;
    timer = setTimeout(run, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  const run = async () => {
    if (stopped) return;
    if (running) {
      schedule(intervalMs);
      return;
    }
    running = true;
    try {
      const result = await runGatewayRouteSync(options);
      const imported = result.integrations.reduce((sum, item) => sum + (item.imported || 0), 0);
      const disabled = result.integrations.reduce((sum, item) => sum + (item.disabled || 0), 0);
      if ((imported || disabled) && log && typeof log.log === 'function') {
        log.log(`[portkey-sync] synced ${imported} new and disabled ${disabled} model(s)`);
      }
    } catch (err) {
      if (log && typeof log.warn === 'function') log.warn('[portkey-sync] failed:', err.message);
    } finally {
      running = false;
      schedule(intervalMs);
    }
  };

  schedule(initialDelayMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

module.exports = {
  PORTKEY_SYNC_INTERVAL_MS,
  PORTKEY_GATEWAY_CREDENTIAL_TYPE,
  PORTKEY_CONTROL_PLANE_URL,
  normalizePortkeyProviderType,
  isPortkeyGatewayCredentialRow,
  isPortkeyProviderRow,
  modelLookupId,
  prettyGatewayModelName,
  inferGatewayCapabilities,
  extractPortkeyPricing,
  listPortkeyModelsForIntegration,
  discoverPortkeyIntegrations,
  upsertLiveModels,
  // The /discover endpoint upserts rows through the SAME
  // writer sync uses, so a discovered integration never has a second shape.
  upsertIntegrationRow,
  readIntegrationMeta,
  writeKeyScope,
  listPortkeyCatalogModels,
  enrichPricing,
  readKeyScope,
  // The retry backoff test seam (pass null to restore the real sleep).
  _setRetrySleepForTest,
  portkeyPlaneError,
  // The resolver's async job runs under the SAME stale-run guard
  // the sync uses — one definition of "this row changed under me".
  readGatewayRow,
  makeStaleRunGuard,
  // The resolver's re-run latch compares "the credential this run
  // started on" with "the credential now" — the SAME identity the stale guard
  // uses, never a second definition.
  gatewayCredentialIdentity,
  setResolutionStarter,
  syncPortkeyGateways,
  // The owner-routed sync seam. `runGatewayRouteSync` is the main-thread
  // dispatcher (flag-gated, single-flight, owner-routed with an in-process fallback);
  // `runGatewayRouteSyncOwnerCall` is the body the owner worker runs.
  runGatewayRouteSync,
  runGatewayRouteSyncOwnerCall,
  startPortkeyModelSyncLoop,
};
