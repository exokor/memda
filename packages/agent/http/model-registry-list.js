'use strict';

// GET /api/models/registry paged read:
// ?page_size=&page_token=[&provider_id=] pages the enabled catalog by registry
// id (byte order, keyset); ?ids=a,b,c fetches up to 100 rows unpaged. Factored
// out of http/model-admin.js's handleModelAdminApi (frozen function under the
// file-size ratchet), like model-registry-worker-projection.js. Rows are the
// same public row the unpaged branch builds: resolveModelFacts ->
// projectPublicRegistryModel -> identity stamp.
const { enabledRegistryProviders, projectPublicRegistryModel } = require('../lib/model-registry-public-row');
const { resolveModelFacts } = require('../lib/model-facts');
const { listIdentityDisplayByRegistryIds, listAllRoutePrefs } = require('../brain/model-identity-store');
const { rowIdentity } = require('../llm/model-catalog-identity');
const { parsePageRequest, fitPageToBudget, PAGE_BYTE_BUDGET } = require('../lib/paged-list');
const { effectiveRates, fallbackPricingRows } = require('@memda/shared/model-pricing');
const { addCatalogWarning, catalogStatusPayload, isSqliteCatalogReadError } = require('./model-admin-shared');

const MAX_IDS = 100;
// Every paged route hashes a distinct `route` into its token filter, so a token
// from one route is invalid_page_token on every other (never a silent cursor skip).
const PRICING_FILTER = { route: 'pricing' };
const FACTS_FILTER = { route: 'facts' };

function _badRequest(code, message) {
  return { status: 400, body: { error: message, code } };
}

// A bare list request (no page_size, no page_token) is refused with its own
// code; a page_token without page_size stays invalid_page_size (parsePageRequest
// path below). Returns the 400 result or null.
function pageSizeRequiredError(params) {
  if (params.has('page_size') || params.has('page_token')) return null;
  return _badRequest('page_size_required', 'page_size is required: this list is paged (see docs on the paged list contract)');
}

function _projectRow(row, provider) {
  const facts = resolveModelFacts({ registryRow: row, modelId: row.model_id, providerId: row.provider_id });
  return projectPublicRegistryModel({
    ...row,
    max_context_tokens: facts.contextWindow,
    cost_per_1m_input: facts.cost.input,
    cost_per_1m_output: facts.cost.output,
    cost_per_1m_cache_read: facts.cost.cacheRead,
    cost_per_1m_cache_write: facts.cost.cacheWrite,
    context_source: facts.source.context,
  }, provider);
}

function _projectRows(brainApi, rows, providerById) {
  const projected = rows.map((row) => _projectRow(row, providerById.get(row.provider_id)));
  let identities = new Map();
  try {
    identities = listIdentityDisplayByRegistryIds(brainApi.getDb(), projected.map((row) => row.id));
  } catch (e) {
    // expected: identity map may not exist yet on a fresh DB / mid-migration;
    // rows are served without identity_id, as the unpaged branch does.
  }
  return projected.map((row) => {
    const hit = identities.get(row.id);
    return hit ? { ...row, identity_id: hit.identity_id, identity_display_name: hit.display_name } : row;
  });
}

// A corrupt-class read degrades to an empty 200 + warning only on a first page
// (no page_token: the UI shows the unavailable warning). Mid-walk it rethrows so
// the route answers 500: an empty page with next_page_token '' would read as the
// end of the list and a walker would return a truncated list as complete.
function _unavailable(err, warnings, midWalk = false) {
  if (midWalk || !isSqliteCatalogReadError(err)) throw err;
  addCatalogWarning(warnings, 'model_registry_page', err);
  return { status: 200, body: { models: [], next_page_token: '', total_size: 0, ...catalogStatusPayload(warnings) } };
}

// opts.maxBytes is a test seam for the per-page byte budget.
function registryListResponse(brainApi, url, { maxBytes = PAGE_BYTE_BUDGET } = {}) {
  const params = url.searchParams;
  const warnings = [];
  const providers = enabledRegistryProviders(brainApi.listModelProviders());
  const providerById = new Map(providers.map((provider) => [provider.id, provider]));

  if (params.has('ids')) {
    const ids = [...new Set(params.get('ids').split(',').map((id) => id.trim()).filter(Boolean))];
    if (ids.length > MAX_IDS) return _badRequest('too_many_ids', `ids accepts at most ${MAX_IDS} registry ids`);
    let rows;
    try {
      rows = ids.length ? brainApi.listModelRegistryByIds(ids).filter((row) => providerById.has(row.provider_id)) : [];
    } catch (err) {
      return _unavailable(err, warnings);
    }
    return { status: 200, body: { models: _projectRows(brainApi, rows, providerById), next_page_token: '', total_size: rows.length, ...catalogStatusPayload(warnings) } };
  }

  const missing = pageSizeRequiredError(params);
  if (missing) return missing;
  const providerId = params.get('provider_id');
  const filter = providerId ? { route: 'registry', provider_id: providerId } : { route: 'registry' };
  let request;
  try {
    if (!params.has('page_size')) throw Object.assign(new Error('page_size is required'), { status: 400, code: 'invalid_page_size' });
    request = parsePageRequest(params, { filter });
  } catch (err) {
    if (err.status !== 400) throw err;
    return _badRequest(err.code, err.message);
  }
  const providerIds = providers.filter((provider) => !providerId || provider.id === providerId).map((provider) => provider.id);
  let rows;
  let total;
  try {
    rows = brainApi.listModelRegistryPage({ afterId: request.afterKey, limit: request.pageSize + 1, providerIds });
    total = brainApi.countModelRegistry({ providerIds });
  } catch (err) {
    return _unavailable(err, warnings, params.has('page_token'));
  }
  const body = fitPageToBudget(rows, (kept, nextPageToken) => ({
    models: _projectRows(brainApi, kept, providerById),
    next_page_token: nextPageToken,
    total_size: total,
    ...catalogStatusPayload(warnings),
  }), { pageSize: request.pageSize, keyOf: (row) => row.id, filter, maxBytes });
  return { status: 200, body };
}

// ---------------------------------------------------------------------------
// Sibling reads: pricing and facts
// paged by the same primitive; scorecard filtered to evaluated models.
// ---------------------------------------------------------------------------

// One pricing row from a joined registry row (listAllModels / listModelRegistryPage
// shape). Used by the paged pricing route.
function pricingRow(row, generatedAt) {
  // Resolved cost (route override -> model_facts fact) first; the
  // shared bundled fallback table (effectiveRates' own internal fallback,
  // unrelated to either resolver) is the last rung, kept for parity with
  // every other cost reader.
  const facts = resolveModelFacts({ registryRow: row, modelId: row.model_id, providerId: row.provider_id });
  const hasFactsCost = facts.cost.input != null || facts.cost.output != null;
  const rates = hasFactsCost ? null : effectiveRates({ registryRow: row, modelId: row.model_id, providerType: row.provider_type });
  return {
    id: row.id,
    provider_id: row.provider_id || null,
    provider_type: row.provider_type || null,
    provider_name: row.provider_name || null,
    model_id: row.model_id || row.id || null,
    display_name: row.display_name || row.model_id || row.id || null,
    enabled: row.enabled == null ? true : !!row.enabled,
    max_context_tokens: row.max_context_tokens || null,
    max_output_tokens: row.max_output_tokens || null,
    cost_per_1m_input: hasFactsCost ? facts.cost.input : (rates ? rates.cost_per_1m_input : null),
    cost_per_1m_output: hasFactsCost ? facts.cost.output : (rates ? rates.cost_per_1m_output : null),
    cost_per_1m_cache_read: hasFactsCost ? facts.cost.cacheRead : (rates ? rates.cost_per_1m_cache_read : null),
    cost_per_1m_cache_write: hasFactsCost ? facts.cost.cacheWrite : (rates ? rates.cost_per_1m_cache_write : null),
    source: hasFactsCost ? facts.source.cost : (rates ? rates.source : 'missing_price'),
    cost_source: hasFactsCost ? facts.source.cost : (rates ? rates.source : 'missing_price'),
    cache_source: hasFactsCost ? facts.source.cost : (rates ? rates.cache_source : null),
    generated_at: generatedAt,
  };
}

function _pageRequest(params, filter = {}, { maxPageSize } = {}) {
  const missing = pageSizeRequiredError(params);
  if (missing) return { error: missing };
  try {
    if (!params.has('page_size')) throw Object.assign(new Error('page_size is required'), { status: 400, code: 'invalid_page_size' });
    return { request: parsePageRequest(params, { filter, maxPageSize }) };
  } catch (err) {
    if (err.status !== 400) throw err;
    return { error: _badRequest(err.code, err.message) };
  }
}

// GET /api/models/pricing?page_size=&page_token= -- every registry row (enabled
// or not, every provider that still has a row) keyset-paged by registry id.
// `fallbacks` (the bundled rate table) rides on the first page only.
function pricingListResponse(brainApi, url, { maxBytes = PAGE_BYTE_BUDGET } = {}) {
  const { request, error } = _pageRequest(url.searchParams, PRICING_FILTER);
  if (error) return error;
  const providerIds = (brainApi.listModelProviders() || []).map((provider) => provider.id);
  const rows = brainApi.listModelRegistryPage({ afterId: request.afterKey, limit: request.pageSize + 1, providerIds, includeDisabled: true });
  const total = brainApi.countModelRegistry({ providerIds, includeDisabled: true });
  const generatedAt = new Date().toISOString();
  const firstPage = !url.searchParams.get('page_token');
  const body = fitPageToBudget(rows, (kept, nextPageToken) => ({
    schema_version: 2,
    generated_at: generatedAt,
    models: kept.map((row) => pricingRow(row, generatedAt)),
    next_page_token: nextPageToken,
    total_size: total,
    ...(firstPage ? { fallbacks: fallbackPricingRows() } : {}),
  }), { pageSize: request.pageSize, keyOf: (row) => row.id, filter: PRICING_FILTER, maxBytes });
  return { status: 200, body };
}

// GET /api/models/facts?page_size=&page_token= -- model_facts rows, keyset-paged
// by model_id (byte order). total_size is the existing countModelFacts().total.
function factsListResponse(brainApi, url, { maxBytes = PAGE_BYTE_BUDGET } = {}) {
  const { request, error } = _pageRequest(url.searchParams, FACTS_FILTER);
  if (error) return error;
  const rows = brainApi.listModelFactsPage({ afterModelId: request.afterKey, limit: request.pageSize + 1 });
  const total = brainApi.countModelFacts().total;
  const body = fitPageToBudget(rows, (kept, nextPageToken) => ({
    facts: kept,
    next_page_token: nextPageToken,
    total_size: total,
  }), { pageSize: request.pageSize, keyOf: (row) => row.model_id, filter: FACTS_FILTER, maxBytes });
  return { status: 200, body };
}

// GET /api/models/scorecard?days= -- one row per model with evaluations in the
// window (the dashboard only ever renders those), plus total_models: the
// registry row count before that filter.
function scorecardPayload(brainApi, days) {
  // One GROUP BY for all models instead of one query per model (thousands).
  const statsByModel = brainApi.getModelScorecardsBatch(days);
  const all = brainApi.listAllModels();
  const scorecard = [];
  for (const model of all) {
    const stats = statsByModel.get(model.id);
    if (stats && stats.total_evals > 0) scorecard.push({ ...model, stats });
  }
  return { scorecard, total_models: all.length };
}

// ---------------------------------------------------------------------------
// GET /api/models/coding-catalog.
// `catalog` is the whole built catalog (buildSessionModelCatalog + status
// fields). With page_size/page_token the models are paged by position in the
// built (provider order, display name) list; the token carries the last
// model's catalog_id (`${providerType}|${canonicalModelId}`, the builder's
// byCanonical map key, so unique). providers/counts ride on every page.
// A request without paging params is refused (page_size_required) by the
// handler before the catalog is built.
// ---------------------------------------------------------------------------
function _codingCatalogFilter(params) {
  return { route: 'coding-catalog', provider_id: params.get('provider_id') || '', live: params.get('live') === '1' || params.get('live') === 'true' };
}

// Request-shape check the handler runs BEFORE building the catalog (and before any
// live probe): page_size / page_token shape and filter binding. Returns the 400
// result or null.
function codingCatalogRequestError(params) {
  return _pageRequest(params, _codingCatalogFilter(params)).error || null;
}

// The maker route policy (one read per maker present) and the route pins,
// read once per catalog build and handed to the pure builder, which never
// touches the brain.
function catalogRouteInputs(brainApi, models) {
  const policyByMaker = {};
  for (const row of models) {
    const identity = rowIdentity(row);
    if (identity && !(identity.maker in policyByMaker)) {
      policyByMaker[identity.maker] = typeof brainApi.getProviderRoutePolicy === 'function' ? brainApi.getProviderRoutePolicy(identity.maker) : 'auto';
    }
  }
  let prefs = {};
  try {
    prefs = listAllRoutePrefs(brainApi.getDb());
  } catch { /* expected: the identity tables may not exist yet on a fresh or mid-migration DB; no pins then */ }
  return { policyByMaker, prefs };
}

// The coding-catalog token gains `snap` — the id of the snapshot
// its page was sliced from — riding NEXT TO the route-binding hash `f`, which
// stays byte-identical (decodePageToken ignores unknown fields, so the
// existing invalid_page_token contract and filter binding are unchanged).
// The snap rides inside the measured payload, so the byte budget still bounds
// the real response (the token grows by about 50 bytes).
function _tokenWithSnap(token, snapshotId) {
  if (!token || !snapshotId) return token;
  try {
    const parsed = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
    return Buffer.from(JSON.stringify({ ...parsed, snap: String(snapshotId) })).toString('base64url');
  } catch {
    /* expected: fitPageToBudget hands this only tokens it just encoded, so the decode cannot fail; a snapless token would just read as an expired snapshot (400 + client re-walk) */
    return token;
  }
}

// The `snap` a coding-catalog token carries, or '' when it has none. Called
// only AFTER codingCatalogRequestError validated the token's shape and route
// binding, so a token that reaches this point always decodes.
function codingCatalogTokenSnap(token) {
  try {
    const parsed = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
    return parsed && typeof parsed.snap === 'string' ? parsed.snap : '';
  } catch {
    /* expected: the handler calls this only for tokens that already passed codingCatalogRequestError's decode; '' reads as "no snapshot" and answers the existing 400 invalid_page_token */
    return '';
  }
}

function codingCatalogResponse(catalog, url, { maxBytes = PAGE_BYTE_BUDGET, snapshotId = '' } = {}) {
  const params = url.searchParams;
  const filter = _codingCatalogFilter(params);
  const { request, error } = _pageRequest(params, filter);
  if (error) return error;
  const { models, ...rest } = catalog;
  let start = 0;
  if (request.afterKey) {
    const at = models.findIndex((model) => model.catalog_id === request.afterKey);
    if (at < 0) return _badRequest('invalid_page_token', 'page_token no longer matches the catalog; restart the walk');
    start = at + 1;
  }
  const body = fitPageToBudget(models.slice(start, start + request.pageSize + 1), (kept, nextPageToken) => ({
    ...rest,
    models: kept,
    next_page_token: _tokenWithSnap(nextPageToken, snapshotId),
    total_size: models.length,
  }), { pageSize: request.pageSize, keyOf: (model) => model.catalog_id, filter, maxBytes });
  return { status: 200, body };
}

// Runs a paged response builder for a handler branch: the page primitive's
// MEMDA_HTTP_RESPONSE_TOO_LARGE (a single row over the page budget) is rethrown so
// the proxy answers 413; any other error is a 500 result.
function pagedResult(build) {
  try {
    return build();
  } catch (e) {
    if (e.code === 'MEMDA_HTTP_RESPONSE_TOO_LARGE') throw e;
    return { status: 500, body: { error: e.message } };
  }
}

module.exports = { catalogRouteInputs, pagedResult, pageRequest: _pageRequest, pageSizeRequiredError, codingCatalogRequestError, codingCatalogResponse, codingCatalogTokenSnap, registryListResponse, pricingListResponse, factsListResponse, pricingRow, scorecardPayload };
