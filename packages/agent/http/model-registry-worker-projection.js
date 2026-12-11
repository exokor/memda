'use strict';

// GET /api/models/registry?projection=worker's body, factored out of
// http/model-admin.js's handleModelAdminApi so that frozen-function grew by
// only a few lines instead of the whole branch body (file-size-lint's
// per-function ceiling). Also switched shape: the original flat
// five-field-per-row array filled a large fraction of the
// brain read pool's 1 MiB `modelAdminRequest` cap. `id === `${provider_id}:
// ${model_id}`` for every row and `display_name === model_id` for the vast
// majority, so grouping by provider_id and collapsing each model to a bare
// `model_id` string (or a `[model_id, display_name]` tuple only when the
// display name actually differs) removes almost all of the redundant
// bytes. The one consumer, ctm-context-client.js's `expandWorkerRegistry`,
// reconstructs the flat row shape locally (after following every page).
const { enabledRegistryProviders } = require('../lib/model-registry-public-row');
const { fitPageToBudget, PAGE_BYTE_BUDGET } = require('../lib/paged-list');
const { addCatalogWarning, catalogStatusPayload, isSqliteCatalogReadError } = require('./model-admin-shared');
const WORKER_PROJECTION_PAGE_SIZE_MAX = 5000; // tens of bytes per entry; fitPageToBudget still halves an oversized page
const { pageRequest } = require('./model-registry-list');
const { listIdentityDisplayByRegistryIds } = require('../brain/model-identity-store');

// Entry stays a bare model_id string (the common case,
// no display-name diff, no identity yet) or grows only as far as the data
// actually needs: a 2-tuple [model_id, display_name] when the display name
// differs, or a 3-tuple [model_id, display_name_or_null, identity_id] once
// this row has an identity -- display_name is null in the 3-tuple when it
// equals model_id, so a row with an identity never pays for both a
// redundant display_name AND the identity_id.
function _addProviderRows(byProvider, providerId, models, identityById) {
  const entries = [];
  for (const model of models) {
    const enabled = model.enabled !== 0 && model.enabled !== false;
    if (!enabled) continue;
    const modelId = model.model_id ?? null;
    const displayName = model.display_name ?? null;
    const identity = identityById.get(model.id);
    if (identity) {
      entries.push([modelId, (displayName && displayName !== modelId) ? displayName : null, identity.identity_id]);
    } else {
      entries.push(displayName && displayName !== modelId ? [modelId, displayName] : modelId);
    }
  }
  if (entries.length) byProvider[providerId] = (byProvider[providerId] || []).concat(entries);
}

// GET /api/models/registry?projection=worker&page_size=&page_token=[&provider_id=]
// pages the SAME keyset rows the plain registry read pages (listModelRegistryPage:
// enabled rows of enabled registry providers, ordered by registry id) and groups
// each page by provider. Ids are `${provider_id}:${model_id}`, so one provider's rows
// are normally contiguous (checked on the live-scale fixture by a test), but
// correctness does not depend on it: a provider whose rows span two pages appears in
// both pages' by_provider and the client concatenates. The token filter includes
// projection:'worker', so a plain-registry token cannot be replayed here and back.
function workerRegistryResponse(brainApi, url, { maxBytes = PAGE_BYTE_BUDGET } = {}) {
  const params = url.searchParams;
  const providerId = params.get('provider_id');
  const filter = { route: 'registry-worker', projection: 'worker', provider_id: providerId || '' };
  const { request, error } = pageRequest(params, filter, { maxPageSize: WORKER_PROJECTION_PAGE_SIZE_MAX });
  if (error) return error;
  const warnings = [];
  const providerIds = enabledRegistryProviders(brainApi.listModelProviders())
    .map((provider) => provider.id).filter((id) => !providerId || id === providerId);
  let rows;
  let total;
  try {
    rows = brainApi.listModelRegistryPage({ afterId: request.afterKey, limit: request.pageSize + 1, providerIds });
    total = brainApi.countModelRegistry({ providerIds });
  } catch (err) {
    if (params.has('page_token') || !isSqliteCatalogReadError(err)) throw err; // mid-walk: fail, never end the walk early (see _unavailable)
    addCatalogWarning(warnings, 'model_registry_page', err);
    return { status: 200, body: { projection: 'worker', by_provider: {}, next_page_token: '', total_size: 0, ...catalogStatusPayload(warnings) } };
  }
  const body = fitPageToBudget(rows, (kept, nextPageToken) => {
    const identityById = listIdentityDisplayByRegistryIds(brainApi.getDb(), kept.map((row) => row.id));
    const byProvider = {};
    const rowsByProvider = new Map();
    for (const row of kept) {
      if (!rowsByProvider.has(row.provider_id)) rowsByProvider.set(row.provider_id, []);
      rowsByProvider.get(row.provider_id).push(row);
    }
    for (const [pid, providerRows] of rowsByProvider) _addProviderRows(byProvider, pid, providerRows, identityById);
    return { projection: 'worker', by_provider: byProvider, next_page_token: nextPageToken, total_size: total, ...catalogStatusPayload(warnings) };
  }, { pageSize: request.pageSize, keyOf: (row) => row.id, filter, maxBytes });
  return { status: 200, body };
}

module.exports = { workerRegistryResponse };
