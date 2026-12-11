'use strict';

// Identity routes: GET /api/models/identity[?projection=grouped]
// [&maker=][&family=][&q=][&identity_id=], GET /api/models/identity/pending,
// POST /api/models/identity/rebuild. Split out of model-admin.js so that
// frozen function's dispatch chain gains only the one call below (matching
// http/model-gateways.js's handleModelGatewayRoute precedent) rather than
// growing inline.
//
// UNFILTERED (no maker/family/q/identity_id)
// returns per-identity SUMMARIES (route_count/by_status/provider_types/
// circuit_summary, no `routes[]`) -- see groupIdentityRoutes's own comment
// for why. Naming ANY filter switches that identity to its full `routes[]`
// shape.
//
// The two GETs are read-pool ops (routed there automatically by
// lib/model-admin-proxy.js's `readOnly = ['GET','HEAD'].includes(method)`
// check -- there is no separate registration table to update). The rebuild
// POST is the only writer here, and it writes through llm/model-identity.js
// (the single writer), never through this file directly.
const { jsonResponse, isSqliteCatalogReadError, addCatalogWarning, safeListModelsByProvider } = require('./model-admin-shared');
const store = require('../brain/model-identity-store');
const { groupIdentityRoutes, boundIdentityProjectionPayload } = require('../lib/model-registry-public-row');
const { isGatewayRow } = require('../llm/route-rank');
const { upstreamApisForRow } = require('../llm/worker-route');
const { buildProviderModelCircuitLookup } = require('../llm/provider-health-state');
const { rebuildIdentityMap, startVerifyInBackground, getVerifyStatus, confirm, reject, VERIFY_BATCH } = require('../llm/model-identity');
const { parsePhrase, parseModelId } = require('../llm/model-id-grammar');
const { loadMakers } = require('../llm/model-makers');
const { readSmallJsonBody } = require('./model-admin-shared');

// The servable/circuit checks, computed per route row (never per identity
// -- two routes under the same identity can have different provider types
// and different circuit state). `servable` reuses upstreamApisForRow (the
// same primitive getProviderWithMeta/buildWorkerRoute already use) --
// only `type`/`base_url` are read, never a secret. `circuit` reads the
// existing circuit-breaker KV state via `lookupCircuit`: the
// caller builds ONE lookup per request (parses/prunes the circuit KV map
// exactly once) instead of this function re-reading the whole map per row --
// see provider-health-state.js's buildProviderModelCircuitLookup. 'throttled'
// (CTM admission) is handled elsewhere -- this only ever emits 'closed' or 'open'.
// `admissionSnapshot`, when present, is CTM's
// GET /api/sessions/delegate/admission shape ({ [route_alias]: { throttled_until, ... } });
// a route whose provider_id names a currently-throttled alias now reports
// circuit:'throttled' instead of the old hard-coded 'unknown'/'closed'. An
// open circuit-breaker still wins over a throttle read (both are unhealthy;
// 'open' is the more actionable of the two for a human).
function annotateRoute(lookupCircuit, row, admissionSnapshot) {
  const annotated = _annotateCircuit(lookupCircuit, row, admissionSnapshot);
  // The ranker's own gateway test, so connection_kind and ranking agree.
  annotated.connection_kind = isGatewayRow(row) ? 'portkey' : 'direct';
  return annotated;
}

function _annotateCircuit(lookupCircuit, row, admissionSnapshot) {
  const servable = upstreamApisForRow({ type: row.provider_type, base_url: row.base_url }).upstream_apis;
  const entry = lookupCircuit([row.provider_id, row.provider_type].filter(Boolean), row.model_id);
  if (entry) {
    return { ...row, servable, circuit: 'open', retry_after_ms: entry.next_probe_in_ms ?? null };
  }
  const admission = admissionSnapshot && typeof admissionSnapshot === 'object' ? admissionSnapshot[row.provider_id] : null;
  if (admission && (admission.throttled_until || admission.quota_held === true)) {
    const retryMs = admission.throttled_until ? Date.parse(admission.throttled_until) - Date.now() : NaN;
    const retry = admission.throttled_until ? (Number.isFinite(retryMs) && retryMs > 0 ? retryMs : 0) : null;
    return { ...row, servable, circuit: 'throttled', retry_after_ms: retry, reason: admission.reason || null };
  }
  return { ...row, servable, circuit: 'closed', retry_after_ms: null };
}

// `?q=glm 5.2` resolves through the same parsePhrase grammar the
// resolver uses to a single candidate identity id -- exact-match
// filter, never a fuzzy/LLM lookup over the raw registry (the anti-goal
// rules ban). A phrase that names no version (`q=glm`) parses to a
// family with no version rather than a full identity id -- filtering on
// identity_id would then match nothing, so this returns a {maker, family}
// pair for the caller to filter on instead whenever `version` is empty;
// `q=glm 5.2` still resolves a full identity_id.
// An unparseable/unresolved `q` used to
// signal "filter to zero identities" via a sentinel identityId value
// ('\u0000no-match\u0000') that groupIdentityRoutes could never equal-match
// against a real row -- an implicit, brittle contract. { noMatch: true } is
// the explicit version of that same "filter everything out, but still use
// the routes-bearing shape" instruction; see groupIdentityRoutes's own
// noMatch branch.
function identityQueryFilter(q) {
  if (!q) return {};
  let parsed;
  try {
    parsed = parsePhrase(q);
  } catch {
    /* expected: parsePhrase throws on an unparseable phrase; an unmatched q filters to zero identities */
    return { noMatch: true };
  }
  const { identity } = parsed;
  if (!identity || !identity.id) return { noMatch: true };
  if (!identity.version) return { maker: identity.maker || undefined, family: identity.family || undefined };
  return { identityId: identity.id };
}

// `identity_id` is a fourth, exact-match filter alongside
// maker/family/q -- any of the four present routes groupIdentityRoutes into
// its routes-bearing (filtered) shape rather than the unfiltered summary.
// An explicit `identity_id` wins over `q`'s own resolved id (a caller who
// names both meant the explicit one) -- so an explicit identityId also
// overrides q's noMatch (naming both meant the explicit one, even if q
// itself didn't resolve).
function identityGroupedProjection(brainApi, { maker, family, q, identityId, admissionSnapshot } = {}) {
  const rawRows = store.listIdentityMapProjectionRows(brainApi.getDb());
  // One circuit-KV parse/prune per request, not one per row.
  const lookupCircuit = buildProviderModelCircuitLookup({ brain: brainApi });
  const rows = rawRows.map((row) => annotateRoute(lookupCircuit, row, admissionSnapshot));
  // Maker policy, route prefs and maker display names are read once
  // per request, never per route. Reads only -- the projection stays read-only.
  const makerSlugs = Array.from(new Set(rows.map((row) => row.maker).filter(Boolean)));
  const policyByMaker = {};
  for (const slug of makerSlugs) {
    policyByMaker[slug] = typeof brainApi.getProviderRoutePolicy === 'function' ? brainApi.getProviderRoutePolicy(slug) : 'auto';
  }
  const prefs = store.listAllRoutePrefs(brainApi.getDb());
  const catalog = loadMakers();
  const makerDisplay = {};
  for (const slug of makerSlugs) makerDisplay[slug] = (catalog.bySlug.get(slug) || {}).display || slug;
  const qFilter = identityQueryFilter(q);
  const payload = groupIdentityRoutes(rows, {
    maker: maker || qFilter.maker,
    family: family || qFilter.family,
    identityId: identityId || qFilter.identityId,
    noMatch: !identityId && qFilter.noMatch,
    policyByMaker,
    prefs,
    makerDisplay,
  });
  return boundIdentityProjectionPayload(payload);
}

// Makers with an enabled source:'portkey' registry row under ANY provider type.
// The maker comes from the identity map; a row the (debounced, see scheduleRebuild)
// rebuild has not mapped yet falls back to the grammar the rebuild itself uses.
// Read-only: never rebuilds from the request.
function getPortkeyCapableMakers(brainApi, warnings = null) {
  const makers = new Set();
  const mapped = new Set();
  try {
    for (const r of store.listIdentityMapProjectionRows(brainApi.getDb()) || []) {
      mapped.add(r.registry_id);
      if (r.source === 'portkey' && r.maker && r.status !== 'rejected') makers.add(r.maker);
    }
  } catch (err) {
    if (!isSqliteCatalogReadError(err)) throw err;
    addCatalogWarning(warnings, 'identity_map_projection', err, {});
  }
  for (const provider of brainApi.listModelProviders()) {
    if (provider.enabled === 0 || provider.enabled === false) continue;
    const read = safeListModelsByProvider(brainApi, provider.id, warnings);
    for (const row of read.models) {
      if (row.source !== 'portkey' || mapped.has(row.id)) continue;
      const maker = parseModelId(row.model_id, { providerType: provider.type }).identity.maker;
      if (maker) makers.add(maker);
    }
  }
  return Array.from(makers).sort();
}

function identityPendingProjection(brainApi) {
  const db = brainApi.getDb();
  const fetched = store.listPendingMapRows(db);
  const truncated = fetched.length > store.PENDING_ROWS_LIMIT;
  const pendingRows = truncated ? fetched.slice(0, store.PENDING_ROWS_LIMIT) : fetched;
  const corrections = store.listCorrectionsByRegistryIds(db, pendingRows.map((row) => row.registry_id));
  const byRegistryId = new Map();
  for (const correction of corrections) {
    const list = byRegistryId.get(correction.registry_id) || [];
    list.push(correction);
    byRegistryId.set(correction.registry_id, list);
  }
  return {
    proposals: pendingRows.map((row) => ({ ...row, corrections: byRegistryId.get(row.registry_id) || [] })),
    truncated,
    total: store.countPendingMapRows(db),
  };
}

async function handleModelIdentityRoute({ req, res, p, m, brainApi, url = null }) {
  if (p === '/api/models/identity' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const projection = url ? url.searchParams.get('projection') : null;
    if (projection && projection !== 'grouped') return jsonResponse(res, 400, { error: 'unknown projection' });
    try {
      // Best-effort admission overlay -- an unreachable CTM must never
      // block this read, it just means no route ever shows 'throttled'.
      let admissionSnapshot = null;
      try {
        admissionSnapshot = await require('../memory/ctm-context-client').delegateAdmission({ timeoutMs: 3000 });
      } catch { /* expected: admission is advisory; CTM down/unreachable leaves circuit at closed/open */ }
      return jsonResponse(res, 200, identityGroupedProjection(brainApi, {
        maker: url ? url.searchParams.get('maker') : null,
        family: url ? url.searchParams.get('family') : null,
        q: url ? url.searchParams.get('q') : null,
        identityId: url ? url.searchParams.get('identity_id') : null,
        admissionSnapshot,
      }));
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/identity/pending' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      return jsonResponse(res, 200, identityPendingProjection(brainApi));
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/identity/rebuild' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const { rows, changed, low_confidence } = rebuildIdentityMap(brainApi);
      return jsonResponse(res, 200, { rows, changed, low_confidence });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // Identity: the bounded verify-and-correct batch.
  // Always answers 202 with the status; a start while a run is active (or with
  // no model set) answers started:false and starts nothing. Progress and the
  // last result are read from GET /verify/status.
  if (p === '/api/models/identity/verify' && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req).catch(() => ({}));
      const limit = Number.isFinite(Number(body?.limit)) && Number(body.limit) > 0 ? Math.floor(Number(body.limit)) : VERIFY_BATCH;
      const { started } = startVerifyInBackground(brainApi, { limit });
      return jsonResponse(res, 202, { accepted: true, started, status: getVerifyStatus(brainApi) });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/models/identity/verify/status' && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      return jsonResponse(res, 200, getVerifyStatus(brainApi));
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  const confirmMatch = p.match(/^\/api\/models\/identity\/([^/]+)\/confirm$/);
  if (confirmMatch && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req).catch(() => ({}));
      const registryId = decodeURIComponent(confirmMatch[1]);
      const result = confirm(brainApi, registryId, { identityId: body?.identity_id || undefined });
      if (!result.ok && result.code === 'not_found') return jsonResponse(res, 404, { error: 'registry id not found' });
      // An identity_id override that names no real model_identity row is
      // a 400 (bad request), never a silent dangling write.
      if (!result.ok && result.code === 'identity_not_found') return jsonResponse(res, 400, { error: 'identity id not found' });
      return jsonResponse(res, 200, { ok: true, row: result.row });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  // PUT /api/models/identity/:identity_id/route-pref: the
  // per-identity user pin rankRoutesForIdentity sorts first. `registry_id`
  // must name a real map row for THIS identity -- never a dangling pin.
  const routePrefMatch = p.match(/^\/api\/models\/identity\/([^/]+)\/route-pref$/);
  if (routePrefMatch && m === 'PUT') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const identityId = decodeURIComponent(routePrefMatch[1]);
      const body = await readSmallJsonBody(req).catch(() => ({}));
      const registryId = body && body.registry_id;
      if (!registryId) return jsonResponse(res, 400, { error: 'registry_id required' });
      const db = brainApi.getDb();
      const row = store.getMapRow(db, registryId);
      if (!row || row.identity_id !== identityId) return jsonResponse(res, 400, { error: 'registry_id is not a route for this identity' });
      store.putRoutePref(db, identityId, registryId);
      return jsonResponse(res, 200, { ok: true });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  const rejectMatch = p.match(/^\/api\/models\/identity\/([^/]+)\/reject$/);
  if (rejectMatch && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const registryId = decodeURIComponent(rejectMatch[1]);
      const row = reject(brainApi, registryId);
      if (!row) return jsonResponse(res, 404, { error: 'registry id not found' });
      return jsonResponse(res, 200, { ok: true, row });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  return undefined;
}

module.exports = {
  getPortkeyCapableMakers,
  handleModelIdentityRoute,
  identityGroupedProjection,
  identityPendingProjection,
};
