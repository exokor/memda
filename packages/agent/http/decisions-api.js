'use strict';

// Decisions API.
//
// GET  /api/decisions/status?model=jev   -> the ranked route POST /api/decisions
//      would call, resolved with the SAME resolver and the SAME inputs, so
//      "configured" can never disagree with what decide does. Cheap by contract:
//      no decide(), no fetch, no ledger row. The payload carries ids and reason
//      strings only — never a key, a header or a base_url.
// POST /api/decisions { model?, state, questions, feature? } -> resolve the route
//      once, build the TypeSafe client for THAT route's brain row and decide with
//      the row's own model_id (never the logical name). No in-request failover to
//      another route: a failure is a failure.
//
// Injectable deps (tests): brain (getModelProvider + the rank-input builder),
// buildInputs, llm (the client module: _internals._configFromProviderRow +
// createClient), createClient, providerConfig (merged last into the client
// config — fetch/recordModelUsage).
// Auth is the Memda server's outer gate (http/auth.js), same as every /api route.
const { jsonResponse, readBody } = require('./api-utils');
const { resolveDecisionRoute } = require('../llm/decisions-route');
const { boolFlag } = require('../lib/env-flags');

const DEFAULT_MODEL = 'jev';
const EXCLUDED_CAP = 20;
const DETAIL_CHARS = 300;

// `url` is a WHATWG URL in production and a plain { pathname } in some tests:
// read the model defensively and always fall back to the logical default.
function requestedModel(url) {
  const raw = url && url.searchParams && typeof url.searchParams.get === 'function' ? url.searchParams.get('model') : null;
  const model = typeof raw === 'string' ? raw.trim() : '';
  return model || DEFAULT_MODEL;
}

function bodyModel(model) {
  if (model === undefined || model === null) return DEFAULT_MODEL;
  const requested = String(model).trim();
  return requested || DEFAULT_MODEL;
}

// The identity-map projection (`identityRows`, the
// circuit lookup, the route prefs) is a pure read of the brain, rebuilt on every decisions
// request. HTTP requests are the only rebuild trigger, and the projection is the same for
// every request in that window, so cache it for INPUTS_CACHE_MS keyed by its source
// (`deps.buildInputs` when a test injects one, else the brain module). The ranking itself still
// runs per request; only the read is shared. Flag MEMDA_ROUTE_RANK_PROJECTION_CACHE (default ON);
// off rebuilds on every request (today's path). Chosen over the read pool: buildIdentityRankInputs
// is synchronous (listIdentityMapProjectionRows → a better-sqlite3 SELECT), so it cannot be served
// from the async read pool without turning the whole decisions path async.
const INPUTS_CACHE_MS = 1000;
const _inputsCache = new WeakMap(); // source object -> { at:number, inputs:object }

function _inputsCacheSource(deps, brain) {
  const source = deps.buildInputs || brain;
  return (source && (typeof source === 'object' || typeof source === 'function')) ? source : null;
}

// One resolver call per request: inputs are handed to the resolver the same way for
// status and decide; the projection read is cached across requests.
function resolveForRequest(deps, model) {
  const brain = deps.brain || require('../brain');
  const buildInputs = deps.buildInputs
    || ((brainApi) => require('../llm/identity-rank-inputs').buildIdentityRankInputs(brainApi));
  const cacheSource = boolFlag('MEMDA_ROUTE_RANK_PROJECTION_CACHE', true) ? _inputsCacheSource(deps, brain) : null;
  let inputs = null;
  if (cacheSource) {
    const hit = _inputsCache.get(cacheSource);
    if (hit && (Date.now() - hit.at) < INPUTS_CACHE_MS) inputs = hit.inputs;
  }
  if (!inputs) {
    inputs = buildInputs(brain);
    // buildIdentityRankInputs returns null on any failure (DB unavailable): the
    // caller answers 503, it never guesses a route, and a null is never cached.
    if (!inputs) return { inputs: null, result: null };
    if (cacheSource) _inputsCache.set(cacheSource, { at: Date.now(), inputs });
  }
  const providerHeadersFor = (providerId) => brain.getModelProvider(providerId)?.custom_headers || '';
  return { inputs, result: resolveDecisionRoute({ model, inputs, providerHeadersFor }) };
}

// { provider_id, model_id, reason } per excluded entry, capped, looked up from the
// identity projection rows by registry_id. Ids only — the row's base_url and
// headers never leave this function.
function excludedFor(result, identityRows) {
  const rows = Array.isArray(identityRows) ? identityRows : [];
  return (Array.isArray(result?.excluded) ? result.excluded : []).slice(0, EXCLUDED_CAP).map((entry) => {
    const row = rows.find((r) => r && r.registry_id === entry.registry_id) || null;
    return { provider_id: row?.provider_id ?? null, model_id: row?.model_id ?? null, reason: entry.reason };
  });
}

// The row -> client-config mapper lives on the client module's `_internals`
// (packages/agent/llm/client.js:758-765); a test may inject it top-level via deps.llm.
function configFromProviderRow(llm) {
  return llm._configFromProviderRow || llm._internals._configFromProviderRow;
}

function statusBody(result, identityRows) {
  const chosen = result.chosen || null;
  return {
    configured: chosen !== null,
    // CTM whitelists this vocabulary: 'direct' | 'portkey' | null.
    route: chosen?.route ?? null,
    provider_id: chosen?.provider_id ?? null,
    provider_type: chosen?.provider_type ?? null,
    model_id: chosen?.model_id ?? null,
    identity_id: chosen?.identity_id ?? null,
    endpoint_kind: chosen?.endpoint_kind ?? null,
    policy: result.policy,
    reason: chosen?.reason ?? '',
    excluded: excludedFor(result, identityRows),
  };
}

async function handleDecisionsApi(req, res, url, deps = {}) {
  const isStatus = url.pathname === '/api/decisions/status' && req.method === 'GET';
  const isDecide = url.pathname === '/api/decisions' && req.method === 'POST';
  if (!isStatus && !isDecide) return false;

  if (isStatus) {
    const { inputs, result } = resolveForRequest(deps, requestedModel(url));
    if (!result) return jsonResponse(res, { error: 'decisions_inputs_unavailable' }, 503), true;
    if (result.error) return jsonResponse(res, { error: result.error }, 400), true;
    return jsonResponse(res, statusBody(result, inputs.identityRows), 200), true;
  }

  let body;
  try { body = await readBody(req); } catch { return jsonResponse(res, { error: 'invalid_json' }, 400), true; }
  const { model, state, questions, feature } = body || {};
  if (state === undefined || !questions || typeof questions !== 'object' || Array.isArray(questions)) {
    return jsonResponse(res, { error: 'invalid_request', detail: 'state and questions are required' }, 400), true;
  }

  const { inputs, result } = resolveForRequest(deps, bodyModel(model));
  if (!result) return jsonResponse(res, { error: 'decisions_inputs_unavailable' }, 503), true;
  if (result.error) return jsonResponse(res, { error: result.error }, 400), true;
  const chosen = result.chosen;
  // No route: the same excluded list status reports, and zero fetches.
  if (!chosen) return jsonResponse(res, { error: 'decisions_unconfigured', excluded: excludedFor(result, inputs.identityRows) }, 503), true;

  const brain = deps.brain || require('../brain');
  const llm = deps.llm || require('../llm/client');
  const row = brain.getModelProvider(chosen.provider_id);
  const config = {
    ...configFromProviderRow(llm)(row || {}),
    endpointKind: chosen.endpoint_kind,
    providerId: chosen.provider_id,
    providerType: chosen.provider_type,
    registryId: chosen.registry_id,
    ...(deps.providerConfig || {}),
  };
  try {
    const client = (deps.createClient || llm.createClient)('typesafe', config);
    // The chosen ROW's model_id, never the logical name: the wire carries what
    // that route serves.
    const decided = await client.decide({
      model: chosen.model_id,
      state,
      questions,
      ...(feature ? { feature: String(feature).slice(0, 80) } : {}),
    });
    return jsonResponse(res, { ...decided, route_id: chosen.provider_id }, 200), true;
  } catch (err) {
    const upstream = err?.upstreamStatus;
    if (upstream >= 400 && upstream < 500) {
      return jsonResponse(res, { error: 'typesafe_upstream', upstream_status: upstream, detail: err.upstreamBody || '' }, 502), true;
    }
    if (err?.code === 'decisions_route_misconfigured') {
      return jsonResponse(res, { error: 'decisions_route_misconfigured', detail: String(err?.message || err).slice(0, DETAIL_CHARS) }, 502), true;
    }
    return jsonResponse(res, { error: 'typesafe_failed', detail: String(err?.message || err).slice(0, DETAIL_CHARS) }, 502), true;
  }
}

module.exports = { handleDecisionsApi, resolveForRequest };
