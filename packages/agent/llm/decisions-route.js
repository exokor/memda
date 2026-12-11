'use strict';

// Decision-model routing (design).
const { rankRoutesForIdentity, isGatewayRow } = require('./route-rank');
const { parseCustomHeaders } = require('./portkey');

const DECISION_LOGICAL_MODELS = Object.freeze({
  jev: Object.freeze({ maker: 'typesafe', family: 'jev', aliasIdentity: 'typesafe/jev' }),
});

const ENDPOINT_KINDS = Object.freeze({
  typesafe_direct: '/v1/systemone',
  portkey_typesafe: '/decisions', // appended to normalizePortkeyBaseUrl(base) (= …/v1)
  portkey_openrouter_alpha: '/alpha/decisions',
  openrouter_direct: '/api/alpha/decisions', // appended to new URL(base).origin
});

const OPENROUTER_DIRECT_TYPES = new Set(['openrouter', 'openai-compatible-openrouter']);

const DIRECT_KINDS = new Set(['typesafe_direct', 'openrouter_direct']);

function routeForKind(kind) {
  return DIRECT_KINDS.has(kind) ? 'direct' : 'portkey';
}

// Returns a key of ENDPOINT_KINDS or null (eligibility is this explicit table).
// row: one listIdentityMapProjectionRows row ({ provider_type, provider_id, base_url, source, ... })
//      plus `custom_headers` is NOT available there (secrets are not projected) -- the gateway
//      slug check uses providerHeadersFor(provider_id) supplied by the caller.
function decisionsEndpointKind(row, { providerHeadersFor = () => ({}) } = {}) {
  const type = String(row?.provider_type || '').toLowerCase();
  const gateway = isGatewayRow(row);
  if (type === 'typesafe' && !gateway) return 'typesafe_direct';
  if (OPENROUTER_DIRECT_TYPES.has(type) && !gateway) return 'openrouter_direct';
  const slug = String(parseCustomHeaders(providerHeadersFor(row.provider_id))['x-portkey-provider'] || '');
  if (!gateway || !/^@[^/\s]+$/.test(slug)) return null; // gateway kinds need an integration slug
  if (type === 'typesafe') return 'portkey_typesafe';
  if (type === 'openrouter') return 'portkey_openrouter_alpha';
  return null;
}

// Descending numeric compare of dotted version strings; '' (unknown version)
// sorts LAST, so a versioned identity always outranks the alias-only tier.
// A non-numeric part falls back to descending lexicographic compare.
function versionCompareDesc(a, b) {
  const va = String(a == null ? '' : a).trim();
  const vb = String(b == null ? '' : b).trim();
  if (!va && !vb) return 0;
  if (!va) return 1;
  if (!vb) return -1;
  const pa = va.split('.');
  const pb = vb.split('.');
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const ra = i < pa.length ? pa[i] : '0';
    const rb = i < pb.length ? pb[i] : '0';
    const na = Number(ra);
    const nb = Number(rb);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return nb - na;
    } else if (ra !== rb) {
      return ra < rb ? 1 : -1;
    }
  }
  return 0;
}

// `[aliasIdentity, ...every other identity_id of the same (maker, family)
// by version descending]`. The alias identity is first even when it has no rows
// (it then simply yields nothing).
function logicalIdentityOrder(identityRows, spec) {
  const versions = new Map();
  for (const row of identityRows) {
    if (!row) continue;
    if (row.maker !== spec.maker || row.family !== spec.family) continue;
    const id = row.identity_id;
    if (!id || id === spec.aliasIdentity) continue;
    const version = String(row.version == null ? '' : row.version);
    if (!versions.has(id)) { versions.set(id, version); continue; }
    // A repeated identity_id (one row per provider): keep the newest version seen.
    if (versionCompareDesc(version, versions.get(id)) < 0) versions.set(id, version);
  }
  const rest = [...versions.keys()].sort((a, b) => {
    const byVersion = versionCompareDesc(versions.get(a), versions.get(b));
    return byVersion !== 0 ? byVersion : String(a).localeCompare(String(b));
  });
  return [spec.aliasIdentity, ...rest];
}

/**
 * resolveDecisionRoute({ model, inputs, providerHeadersFor }) -> result
 *
 * inputs: the object returned by buildIdentityRankInputs -- identityRows,
 *         policyByMaker, prefs, circuitFor, hasCredentialFor? -- plus, optionally,
 *         providerHeadersFor.
 * model:  'jev' (logical) or a concrete registry model_id of a jev-family identity.
 * Returns {
 *   chosen: null | { registry_id, provider_id, provider_type, model_id, identity_id,
 *                    endpoint_kind, route: 'direct'|'portkey', reason },
 *   logical: string|null, policy: 'auto'|'direct'|'portkey',
 *   identities_tried: string[],
 *   excluded: [{ registry_id, identity_id, reason }],   // reasons: ranker's + 'no_decisions_endpoint'
 *   offers:   [{ route, model, ... }],
 *   error: null | 'unknown_decision_model'
 * }
 *
 * Pure: no I/O, no clock, no brain require. Never carries base_url, headers or keys
 * into any returned field.
 */
function resolveDecisionRoute({ model = 'jev', inputs, providerHeadersFor } = {}) {
  const src = inputs || {};
  const identityRows = Array.isArray(src.identityRows) ? src.identityRows : [];
  const policyByMaker = src.policyByMaker || {};
  const prefs = src.prefs || {};
  const circuitFor = typeof src.circuitFor === 'function' ? src.circuitFor : null;
  const hasCredentialFor = typeof src.hasCredentialFor === 'function' ? src.hasCredentialFor : null;
  const headersFor = typeof providerHeadersFor === 'function'
    ? providerHeadersFor
    : (typeof src.providerHeadersFor === 'function' ? src.providerHeadersFor : () => ({}));

  let spec = DECISION_LOGICAL_MODELS[model] || null;
  let logical = spec ? model : null;
  let identityOrder = null;
  if (spec) {
    identityOrder = logicalIdentityOrder(identityRows, spec);
  } else {
    // A request naming a concrete registry model id ranks only that identity,
    // when its (maker, family) is one of the catalogue's logical models.
    const row = identityRows.find((r) => r && r.model_id === model);
    if (row) spec = Object.values(DECISION_LOGICAL_MODELS).find((s) => s.maker === row.maker && s.family === row.family) || null;
    if (!spec) {
      return {
        chosen: null, logical: null, policy: 'auto', identities_tried: [], excluded: [], offers: [],
        error: 'unknown_decision_model',
      };
    }
    identityOrder = [row.identity_id];
  }

  const identitiesTried = [];
  const excluded = [];
  const offers = [];
  let chosen = null;
  for (const identityId of identityOrder) {
    identitiesTried.push(identityId);
    const rows = identityRows.filter((r) => r && r.identity_id === identityId);
    const eligible = [];
    for (const row of rows) {
      const endpointKind = decisionsEndpointKind(row, { providerHeadersFor: headersFor });
      if (endpointKind) eligible.push({ ...row, _endpointKind: endpointKind });
      else excluded.push({ registry_id: row.registry_id, identity_id: row.identity_id, reason: 'no_decisions_endpoint' });
    }
    const ranked = rankRoutesForIdentity(identityId, eligible, {
      policyByMaker,
      prefs,
      circuitFor,
      hasCredentialFor,
      requireServable: false, // Servability describes delegated workers, not in-process decide
    });
    for (const e of ranked.excluded || []) {
      excluded.push({ registry_id: e.registry_id, identity_id: identityId, reason: e.reason });
    }
    for (const o of ranked.offers || []) offers.push(o);
    if (ranked.chosen) {
      const row = eligible.find((r) => r.registry_id === ranked.chosen.registry_id) || {};
      chosen = {
        registry_id: ranked.chosen.registry_id,
        provider_id: row.provider_id,
        provider_type: row.provider_type,
        model_id: row.model_id,
        identity_id: identityId,
        endpoint_kind: row._endpointKind,
        route: routeForKind(row._endpointKind),
        reason: ranked.chosen.reason || '',
      };
      break;
    }
  }

  return {
    chosen,
    logical,
    policy: policyByMaker[spec.maker] || 'auto',
    identities_tried: identitiesTried,
    excluded,
    offers,
    error: null,
  };
}

module.exports = {
  DECISION_LOGICAL_MODELS,
  ENDPOINT_KINDS,
  decisionsEndpointKind,
  routeForKind,
  resolveDecisionRoute,
};
