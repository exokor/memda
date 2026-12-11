'use strict';
const S = require('../state');
const FLAG_NAME = 'CTM_SUPER_AGENT';
const GRANTS_FLAG_NAME = 'CTM_PROGRAM_GRANTS';
const DEFAULT_CATALOG_TIMEOUT_MS = 8000;



function superAgentEnabled() {
  return S.boolFlag(FLAG_NAME, true);
}

// The grants feature flag. Separate from CTM_SUPER_AGENT so a rollout can turn grants off
// without turning the whole program surface off.
function grantsEnabled() {
  return S.boolFlag(GRANTS_FLAG_NAME, true);
}

// --- production wiring (self-contained; server.js passes only what it already has in scope) --------

// Memda's coding catalog, paged to the end (lib/memda-paged-read.js is the ONE paged reader). Local
// because this module must not depend on server.js's `requestMemdaData` closure.
//
// The per-page budget rides AbortSignal.timeout — a platform deadline, as server.js/oauth-proxy.js
// already use — rather than a hand-rolled setTimeout: no in-process timer handle to clear, and no new
// recovery-timer ownership surface for stabilization-lint.
async function defaultRequestMemdaData(pathname, _options, timeoutMs) {
  const { requestJson } = require('../../../memda-client');
  const budgetMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_CATALOG_TIMEOUT_MS;
  const signal = AbortSignal.timeout(budgetMs);
  let upstream;
  try {
    upstream = await requestJson(pathname, { method: 'GET', signal });
  } catch (error) {
    // REPORT: a bounded read that never answered is the caller's typed upstream failure, never a hang.
    const code = signal.aborted ? 'MEMDA_UPSTREAM_TIMEOUT' : 'MEMDA_UPSTREAM_UNAVAILABLE';
    const failure = new Error(`memda ${pathname} read failed after ${budgetMs}ms budget`);
    failure.code = code;
    failure.cause = error;
    throw failure;
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    const error = new Error(`memda ${pathname} -> ${upstream.status}`);
    error.code = 'MEMDA_UPSTREAM';
    throw error;
  }
  const json = upstream.json;
  if (json && typeof json === 'object' && Object.prototype.hasOwnProperty.call(json, 'data')) return json.data;
  return json || {};
}

async function defaultLoadCatalogItems() {
  const { requestMemdaAllPages } = require('../../../memda-paged-read');
  const page = await requestMemdaAllPages(defaultRequestMemdaData, '/api/models/coding-catalog', { listKey: 'models', timeoutMs: 8000 });
  return page.items;
}

// One catalog item groups an identity; each of its `routes[]` is a (provider_id, wire model_id) pair.
// `route_issue` is the catalog's own degraded marker and is the only state filtered out here — an
// unknown state is left healthy, never silently dropped.
//
// The item's identity id and display name ride onto EVERY route option, so a
// pick phrased `openai/gpt-6.1-sol` or `GPT 6.1 Sol` resolves to the wire id the launch needs.
function catalogItemsToOptions(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const degraded = item.availability_state === 'route_issue';
    for (const route of Array.isArray(item.routes) ? item.routes : []) {
      if (!route || typeof route !== 'object') continue;
      const model = String(route.model_id || '').trim();
      if (!model) continue;
      const health = degraded ? 'unavailable' : 'healthy';
      const identity = { identity_id: String(item.identity_id || ''), display_name: String(item.display_name || '') };
      out.push({ model, route: String(route.provider_id || '').trim() || null, health, ...identity });
    }
  }
  return out;
}

// production default. The coding catalog is keyed by ROUTE (provider_id × wire model_id), not by
// harness: a routed row (e.g. a wire model served through portkey) is legitimately offered to EITHER
// harness, which is exactly what exercises. So this offers the whole enabled catalog per harness
// and narrows nothing — per-harness narrowing is the model picker's concern, and a caller that has a
// better source injects its own `listModelOptions(harness)` in configure().
//
// The lead picker's own source is lib/lead-model-options.js (createLeadModelOptions). It is deliberately
// NOT loaded here: its loadCatalog/listCodexModels/getSessionInfo deps live in server.js's boot scope, so
// reaching them from the registration line would grow a frozen file. server.js therefore passes only what
// it already has in scope; a caller that wants the picker's exact rows (aliases + CLI list, no health
// filtering) injects listModelOptions instead.
async function defaultListModelOptions(harness, deps) {
  const loadCatalogItems = deps.loadCatalogItems || defaultLoadCatalogItems;
  const items = await loadCatalogItems();
  void harness;
  return catalogItemsToOptions(items);
}

// Without `all` the capped display view (unchanged); `all=1` the uncapped read.
function listOptionsFor(harness, deps, all = false) {
  const list = all ? S.listAllHealthyOptions : S.listHealthyOptions;
  return list(harness, { listModelOptions: () => deps.listModelOptions(harness) });
}

// --- handlers -------------------------------------------------------------------------------------

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
exports.superAgentEnabled = superAgentEnabled;
exports.grantsEnabled = grantsEnabled;
exports.defaultRequestMemdaData = defaultRequestMemdaData;
exports.defaultLoadCatalogItems = defaultLoadCatalogItems;
exports.catalogItemsToOptions = catalogItemsToOptions;
exports.defaultListModelOptions = defaultListModelOptions;
exports.listOptionsFor = listOptionsFor;
exports.writeJson = writeJson;
