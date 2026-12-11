'use strict';

// Identity + access routing: the non-admission
// half of mcp-server.js's buildIdentityResolutionCtx, MOVED here verbatim (not
// duplicated) so the decisions HTTP layer ranks identity routes against
// exactly the inputs the worker resolver uses.
//
// `policyByMaker` keys off the provider TYPE string for every type seen among
// the identity rows -- exact for the single-vendor makers (maker === type) and
// 'auto' (the default) for a multi-vendor connector (modal/bedrock/vertex-ai/
// openrouter); a real per-maker policy store is future work (policy is stored per
// provider TYPE).
//
// Returns null on any failure -- callers pass the result through as-is, and an
// undefined identityRows simply leaves the identity tier inert (backward compatible).
//
function buildIdentityRankInputs(brainApi) {
  if (!brainApi) return null;
  try {
    const store = require('../brain/model-identity-store');
    const { buildProviderModelCircuitLookup } = require('./provider-health-state');
    const db = brainApi.getDb();
    const identityRows = store.listIdentityMapProjectionRows(db);
    const lookupCircuit = buildProviderModelCircuitLookup({ brain: brainApi });
    // Policy is stored per MAKER type, never per
    // provider/connector type (a Portkey/Modal row for maker 'zai' must not
    // read getProviderRoutePolicy('modal')). One lookup per distinct maker;
    // getProviderRoutePolicy's default is already 'auto'.
    const policyByMaker = {};
    for (const row of identityRows) {
      if (row.maker && !(row.maker in policyByMaker)) {
        policyByMaker[row.maker] = brainApi.getProviderRoutePolicy(row.maker);
      }
    }
    const prefs = store.listAllRoutePrefs(db);
    const typeById = new Map(identityRows.map((r) => [r.provider_id, r.provider_type]));
    // Key presence only; a brainApi without it keeps the ranker's default (all keyed).
    const keyed = typeof brainApi.listKeyedProviderIds === 'function' ? new Set(brainApi.listKeyedProviderIds()) : null;
    return {
      identityRows,
      policyByMaker,
      prefs,
      circuitFor: (providerId, modelId) => {
        const entry = lookupCircuit([providerId, typeById.get(providerId)].filter(Boolean), modelId);
        // publicModelCircuit already carries probe_due -- ship it (a DUE probe passes the gate; not-yet-due is refused with its retry time).
        return entry ? { open: true, probe_due: entry.probe_due === true, retry_after_ms: entry.next_probe_in_ms ?? null } : null;
      },
      ...(keyed && { hasCredentialFor: (providerId) => keyed.has(providerId) }),
    };
  } catch {
    /* REPORT: identity rank inputs are advisory -- a failure here leaves the
       caller's resolveWorkerModel call exactly as it was before (no
       identity tier) */
    return null;
  }
}

module.exports = { buildIdentityRankInputs };
