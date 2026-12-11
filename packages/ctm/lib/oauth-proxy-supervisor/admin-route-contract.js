'use strict';

// The admin-channel error type and the two projections the supervisor and its callers share: a Memda
// provider row -> admin route, and the minted worker-token body. Moved VERBATIM out of
// lib/oauth-proxy-supervisor.js (frozen line ceiling; precedent lib/cloudflare-setup/local.js).
// None of these reads or writes the supervisor's module state; the supervisor requires them
// back under the same names (so the ProxyAdminError thrown here IS the one it throws) and re-exports them,
// so no caller or test changes.

const memdaClient = require('../memda-client');

// ── Admin channel ────────────────────────────────────────────────────
class ProxyAdminError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ProxyAdminError';
    this.code = code;
  }
}

// Forwards one worker-route contract row from Memda's internal feed verbatim.
// Field names match lib/model-proxy/routes.js's buildRoute() input contract.
// The feed already returns ready-to-send headers and the protocol
// set (upstream_apis) -- no api_key/custom_headers/enabled fields exist on
// this contract; the feed filters to routable rows already, this is just a
// defensive re-check.
function _rowToAdminRoute(entry) {
  return {
    id: entry.id,
    type: entry.type,
    base_url: entry.base_url,
    headers: entry.headers || {},
    ca_cert_pem: entry.ca_cert_pem || null,
    max_output_tokens: entry.max_output_tokens || null,
    reasoning_field: entry.reasoning_field || null,
    reasoning_effort_default: entry.reasoning_effort_default || null,
    upstream_apis: entry.upstream_apis || [],
    reasoning_params: entry.reasoning_params || null,
    worker_capabilities: entry.worker_capabilities || [],
    execution_profiles: entry.execution_profiles || {},
    max_output_tokens_facts: entry.max_output_tokens_facts || {},
    pricing: entry.pricing || {},
    ...(Object.hasOwn(entry, 'model_deployments') ? { model_deployments: entry.model_deployments } : {}),
    ...(entry.metadata_revision ? { metadata_revision: entry.metadata_revision } : {}),
    ...(entry.metadata_status ? { metadata_status: entry.metadata_status } : {}),
  };
}

// Fetches routable worker-route contract rows (WITH ready-to-send headers) from
// Memda's internal feed (packages/agent/api-memda.js: GET
// /api/memda/internal/model-proxy-providers, loopback-only, same bearer auth as
// every other CTM->Memda call).
async function _fetchProviderRoutes() {
  const resp = await memdaClient.requestJson('/api/memda/internal/model-proxy-providers', {
    method: 'GET',
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new ProxyAdminError('providers_fetch_failed', `Memda provider feed returned ${resp.status}`);
  }
  const providers = Array.isArray(resp.json && resp.json.providers) ? resp.json.providers : [];
  return providers.filter((entry) => entry && entry.routable !== false).map(_rowToAdminRoute);
}

// Delegation resolves against the same exact route feed as the proxy. The public
// /api/models/providers catalog can omit routes with no registry entries and does
// not carry worker capability revisions. Keep credentials out of this projection.
async function listWorkerRoutes() {
  const routes = await _fetchProviderRoutes();
  return routes.map((route) => ({
    id: route.id,
    enabled: true,
    routable: true,
    base_url: route.base_url,
    upstream_apis: route.upstream_apis,
    worker_capabilities: route.worker_capabilities,
    execution_profiles: route.execution_profiles,
    max_output_tokens_facts: route.max_output_tokens_facts,
    pricing: route.pricing,
    max_output_tokens: route.max_output_tokens,
    ...(Object.hasOwn(route, 'model_deployments') ? { model_deployments: route.model_deployments } : {}),
    ...(route.metadata_revision ? { metadata_revision: route.metadata_revision } : {}),
    ...(route.metadata_status ? { metadata_status: route.metadata_status } : {}),
  }));
}

function workerTokenAdminBody({ ctmSessionId, aliases, ttlMs, generation, modelId, routeId, harness, policyRevision, capabilityRevision, capabilityBasis, policy, carry, delegationInvocationId, dataDir }) {
  // The mint carries the task carry-in; an absent carry is omitted so the
  // proxy mints the default (zero counts, lease 1, ceiling 4).
  return { ctmSessionId, aliases, ttlMs, generation, modelId, routeId, harness, policyRevision, capabilityRevision, capabilityBasis, policy,
    ...(dataDir ? { dataDir } : {}),
    ...(delegationInvocationId ? { delegationInvocationId } : {}),
    ...(carry !== undefined ? { carry } : {}) };
}

module.exports = {
  ProxyAdminError,
  _rowToAdminRoute,
  _fetchProviderRoutes,
  listWorkerRoutes,
  workerTokenAdminBody,
};
