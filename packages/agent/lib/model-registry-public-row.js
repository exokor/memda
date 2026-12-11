'use strict';

const { rankRoutesForIdentity } = require('../llm/route-rank');

function projectPublicRegistryModel(model = {}, provider = {}) {
  return {
    id: model.id ?? null,
    provider_id: model.provider_id ?? provider.id ?? null,
    model_id: model.model_id ?? null,
    display_name: model.display_name ?? model.model_id ?? null,
    capabilities: model.capabilities ?? [],
    cost_per_1m_input: model.cost_per_1m_input ?? null,
    cost_per_1m_output: model.cost_per_1m_output ?? null,
    cost_per_1m_cache_read: model.cost_per_1m_cache_read ?? null,
    cost_per_1m_cache_write: model.cost_per_1m_cache_write ?? null,
    max_context_tokens: model.max_context_tokens ?? null,
    // The one resolver's provenance for max_context_tokens above
    // (route-override / model-facts / provider-api / unknown) — the caller
    // (http/model-admin.js) resolves it via resolveModelFacts and passes it
    // through here; this projection is a pure pass-through of that value.
    context_source: model.context_source ?? null,
    speed_tier: model.speed_tier ?? 3,
    enabled: model.enabled ?? 1,
    is_fine_tuned: model.is_fine_tuned ?? 0,
    source: model.source ?? 'catalog',
    provider_name: provider.name ?? model.provider_name ?? null,
    provider_type: provider.type ?? model.provider_type ?? null,
  };
}

function enabledRegistryProviders(providers = []) {
  return (Array.isArray(providers) ? providers : [])
    .filter((provider) => {
      if (!provider || provider.enabled === 0 || provider.enabled === false
          || provider.catalog_only === true || provider.is_catalog === true) return false;
      const id = String(provider.id || provider.provider_id || '').toLowerCase();
      const name = String(provider.name || '').toLowerCase();
      return !id.includes('-portkey-catalog-') && !/\bvia\s+portkey\s+catalog\b/.test(name);
    });
}

function _payloadBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload));
}

// Every tier below that actually fires must
// tell the client something was dropped -- stamp the same catalog_status/
// catalog_warnings fields http/model-admin-shared.js's catalogStatusPayload
// already produces for a read error, so the Gateways page's existing
// _modelCatalogHealthFromPayloads banner picks it up with zero client change.
// Warnings stack (pricing -> details -> truncated) as later tiers fire, and
// are added to the candidate BEFORE it is measured against maxBytes so the
// returned payload -- warnings included -- never exceeds the cap.
function _withCatalogDegradationWarning(payload, code, message) {
  const existingWarnings = Array.isArray(payload.catalog_warnings) ? payload.catalog_warnings : [];
  return {
    ...payload,
    catalog_status: 'partial',
    catalog_warnings: [...existingWarnings, { code, message }],
  };
}

// GET /api/models/identity?projection=grouped's
// builder. Pure -- callers (http/model-identity-routes.js) resolve `servable`
// (upstreamApisForRow on the provider row) and `circuit`/`retry_after_ms`
// (the live circuit-breaker state) BEFORE calling this,
// so this file stays DB/llm-free like the rest of it; `q` is the one exception
// -- parsePhrase is pure grammar, not DB, so requiring it here does not
// reintroduce the DB dependency this file avoids.
// The live-scale fixture's corrected
// census stats (hundreds of identities, with long model_id/registry_id values)
// measure the RAW payload at well over the 1 MiB cap -- so
// the size pin needs more than truncation headroom. The required fields
// (registry_id, provider_id, provider_type, model_id, kind, status,
// confidence, servable, circuit) are ALWAYS present; the four optional
// per-route fields (variant, revision, region, retry_after_ms) are omitted
// entirely -- not sent as ''/null -- whenever they carry no information.
// Every live row still has grammar/revision/region populated when the
// grammar actually parsed one (a Bedrock region, a dated revision, a
// quantisation variant); this only drops the common all-empty case, which
// covers the vast majority of rows (a census showed most connectors
// carry no variant/revision/region at all).
// connection_kind is the caller's classification (the identity
// route handler marks a row 'portkey' when its source is a gateway sync or its
// base_url is a Portkey one -- the same base_url signal rankRoutesForIdentity
// uses); a bare row falls back to its `source`. `preferred` is the one route
// per identity that rankRoutesForIdentity would choose, set by groupIdentityRoutes.
function _connectionKind(row) {
  if (row.connection_kind === 'portkey' || row.connection_kind === 'direct') return row.connection_kind;
  return row.source === 'portkey' ? 'portkey' : 'direct';
}

function projectIdentityRoute(row = {}, preferred = false) {
  const route = {
    registry_id: row.registry_id ?? null,
    provider_id: row.provider_id ?? null,
    provider_type: row.provider_type ?? null,
    model_id: row.model_id ?? null,
    kind: row.kind || 'model',
    status: row.status || 'grammar',
    confidence: Number.isFinite(row.confidence) ? row.confidence : 0,
    servable: Array.isArray(row.servable) ? row.servable : [],
    // Wires admission (throttled); the emitter only ever emits closed/open
    // from the circuit-breaker state itself.
    circuit: row.circuit || 'closed',
    connection_kind: _connectionKind(row),
    provider_name: row.provider_name ?? null,
    preferred: Boolean(preferred),
  };
  if (row.variant) route.variant = row.variant;
  if (row.revision) route.revision = row.revision;
  if (row.region) route.region = row.region;
  if (row.retry_after_ms != null) route.retry_after_ms = row.retry_after_ms;
  return route;
}

const IDENTITY_STATUS_KEYS = ['grammar', 'proposed', 'confirmed', 'rejected', 'disputed'];
const IDENTITY_CIRCUIT_KEYS = ['closed', 'open', 'throttled'];

function _circuitBucketKey(circuit) {
  return IDENTITY_CIRCUIT_KEYS.includes(circuit) ? circuit : 'closed';
}

// An UNFILTERED grouped feed at true live
// scale (602 identities) cannot carry every route and still clear the 1 MiB
// envelope in any field shape (an earlier measurement: ~1.36 MB raw even
// after the field-omission ruling) -- and a size-pin-truncated
// identity catalog (which landed at 325/602) defeats the "one identity
// feed" promise: half the identities silently vanishing is worse than a
// smaller response. So the shape now branches on whether the caller named
// a filter at all: UNFILTERED (no maker/family/identityId) returns a
// SUMMARY per identity -- route_count/by_status/provider_types/
// circuit_summary, no `routes` key -- which is small by construction
// (identity-header bytes only, no per-route bytes) and therefore never
// needs truncation. Any filter (maker, family, identityId -- q resolves to
// one of maker/family/identityId in the HTTP layer) narrows the result set
// enough that returning full `routes[]` stays small too (`q=glm 5.2`
// returns exactly one identity WITH its routes).
// `policyByMaker` ({maker: policy}), `prefs` ({identity: registry_id})
// and `makerDisplay` ({maker: display}) are read ONCE per request by the caller
// and passed in, so this stays DB-free.
function _buildMakers(rows, { policyByMaker, makerDisplay }) {
  const byMaker = new Map();
  for (const row of rows) {
    if (!row || !row.maker) continue;
    let entry = byMaker.get(row.maker);
    if (!entry) {
      entry = { identities: new Set(), routeCount: 0, direct: new Set(), hasDirect: false, hasGateway: false };
      byMaker.set(row.maker, entry);
    }
    entry.identities.add(row.identity_id);
    entry.routeCount += 1;
    if (_connectionKind(row) === 'portkey') entry.hasGateway = true;
    else {
      entry.hasDirect = true;
      if (row.provider_type) entry.direct.add(row.provider_type);
    }
  }
  return Array.from(byMaker.keys()).sort().map((slug) => {
    const entry = byMaker.get(slug);
    return {
      maker: slug,
      display: (makerDisplay && makerDisplay[slug]) || slug,
      identity_count: entry.identities.size,
      route_count: entry.routeCount,
      direct_provider_types: Array.from(entry.direct).sort(),
      has_direct: entry.hasDirect,
      has_gateway: entry.hasGateway,
      route_policy: (policyByMaker && policyByMaker[slug]) || 'auto',
    };
  });
}

function groupIdentityRoutes(rows = [], { maker, family, identityId, noMatch, policyByMaker = {}, prefs = {}, makerDisplay = {} } = {}) {
  const includeRoutes = Boolean(maker || family || identityId || noMatch);
  const allRows = Array.isArray(rows) ? rows : [];
  const makers = _buildMakers(allRows, { policyByMaker, makerDisplay });
  const byIdentity = new Map();
  const overallByStatus = { grammar: 0, proposed: 0, confirmed: 0, rejected: 0, disputed: 0 };
  let totalRows = 0;
  for (const row of (Array.isArray(rows) ? rows : [])) {
    // Explicit "filter matched nothing but
    // still use the routes-bearing shape" signal, replacing the old
    // sentinel-identityId trick (see http/model-identity-routes.js's
    // identityQueryFilter comment).
    if (noMatch) continue;
    if (maker && row.maker !== maker) continue;
    if (family && row.family !== family) continue;
    if (identityId && row.identity_id !== identityId) continue;
    let bucket = byIdentity.get(row.identity_id);
    if (!bucket) {
      bucket = {
        identity_id: row.identity_id,
        maker: row.maker,
        family: row.family,
        version: row.version,
        tier: row.tier,
        display_name: row.display_name,
        routeCount: 0,
        byStatus: { grammar: 0, proposed: 0, confirmed: 0, rejected: 0, disputed: 0 },
        providerTypes: new Set(),
        circuitSummary: { closed: 0, open: 0, throttled: 0 },
        routes: null,
        routeRows: [],
      };
      byIdentity.set(row.identity_id, bucket);
    }
    bucket.routeCount += 1;
    totalRows += 1;
    if (IDENTITY_STATUS_KEYS.includes(row.status)) {
      bucket.byStatus[row.status] += 1;
      overallByStatus[row.status] += 1;
    }
    if (row.provider_type) bucket.providerTypes.add(row.provider_type);
    bucket.circuitSummary[_circuitBucketKey(row.circuit)] += 1;
    if (includeRoutes) bucket.routeRows.push(row);
  }
  if (includeRoutes) {
    for (const bucket of byIdentity.values()) {
      const ranked = rankRoutesForIdentity(bucket.identity_id, allRows, { policyByMaker, prefs, requireServable: false });
      const chosenId = ranked.chosen ? ranked.chosen.registry_id : null;
      bucket.routes = bucket.routeRows.map((r) => projectIdentityRoute(r, chosenId != null && r.registry_id === chosenId));
    }
  }
  const identities = Array.from(byIdentity.values()).map((bucket) => (includeRoutes ? {
    identity_id: bucket.identity_id,
    maker: bucket.maker,
    family: bucket.family,
    version: bucket.version,
    tier: bucket.tier,
    display_name: bucket.display_name,
    routes: bucket.routes,
  } : {
    identity_id: bucket.identity_id,
    maker: bucket.maker,
    family: bucket.family,
    version: bucket.version,
    tier: bucket.tier,
    display_name: bucket.display_name,
    route_count: bucket.routeCount,
    by_status: bucket.byStatus,
    provider_types: Array.from(bucket.providerTypes).sort(),
    circuit_summary: bucket.circuitSummary,
  }));
  return {
    generated_at: new Date().toISOString(),
    identities,
    makers,
    counts: {
      identities: identities.length,
      rows: totalRows,
      by_status: overallByStatus,
    },
    catalog_status: 'ok',
  };
}

// Recomputes `counts` for a (possibly truncated) slice of `identities` --
// boundIdentityProjectionPayload used to leave the
// pre-truncation `counts` object untouched on the truncated branch, so a
// caller reading `counts.identities`/`counts.rows` after a real truncation
// saw the FULL pre-cut numbers next to `catalog_status:'partial'` -- an
// honesty bug the live-scale fixture's real truncation now
// actually exercises. `by_status` is recomputed the same way so it never
// counts a status from a dropped identity either. It now handles
// BOTH identity shapes -- a routes-bearing (filtered) identity sums its
// `routes[].status`, a summary (unfiltered) identity adds its own
// `route_count`/`by_status` directly -- since this is now a last-resort
// guard for either response shape (an earlier review keeps the
// unfiltered summary from ever actually reaching it in practice).
function _identityCounts(identities) {
  const byStatus = { grammar: 0, proposed: 0, confirmed: 0, rejected: 0, disputed: 0 };
  let rows = 0;
  for (const identity of identities) {
    if (Array.isArray(identity.routes)) {
      for (const route of identity.routes) {
        rows += 1;
        if (Object.prototype.hasOwnProperty.call(byStatus, route.status)) byStatus[route.status] += 1;
      }
    } else if (identity.by_status) {
      rows += identity.route_count || 0;
      for (const key of Object.keys(byStatus)) byStatus[key] += identity.by_status[key] || 0;
    }
  }
  return { identities: identities.length, rows, by_status: byStatus };
}

// Size-pinned at 75% of the 1 MiB read-pool cap (786,432 B) on the
// live-scale fixture -- 8 KiB of margin below that line absorbs the IPC
// envelope's own wrapper bytes (statusCode/headers) so the ENCODED envelope,
// not just this function's own JSON, clears the bound.
// Binary-search-truncates `identities` (never a single dropped field --
// every route in the spec's shape is required) to the largest prefix that
// fits, stamping catalog_status/catalog_warnings exactly like
// the retired registry/facts bounds, and recomputing `counts` to describe what actually came back, never
// the pre-truncation totals.
function boundIdentityProjectionPayload(payload = {}, maxBytes = 786432 - 8192) {
  if (_payloadBytes(payload) <= maxBytes) return payload;
  const identities = Array.isArray(payload.identities) ? payload.identities : [];
  const base = _withCatalogDegradationWarning(
    { ...payload, identities: [], counts: _identityCounts([]), truncated: true, total_identities: identities.length },
    'identity_truncated',
    'The identity list was truncated because the full identity catalog exceeds the 1 MiB API response cap.',
  );
  let low = 0;
  let high = identities.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const slice = identities.slice(0, mid);
    // Measure with the REAL recomputed counts, not the empty placeholder --
    // counts.by_status's digits grow as `mid` grows, so searching against a
    // fixed-size stand-in could let the final candidate overshoot maxBytes
    // by the few bytes the real numbers cost.
    const candidate = { ...base, identities: slice, counts: _identityCounts(slice) };
    if (_payloadBytes(candidate) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const kept = identities.slice(0, low);
  return { ...base, identities: kept, counts: _identityCounts(kept) };
}

module.exports = {
  enabledRegistryProviders, projectPublicRegistryModel,
  projectIdentityRoute, groupIdentityRoutes, boundIdentityProjectionPayload,
};
