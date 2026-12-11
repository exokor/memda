'use strict';

// CTM probes a
// (route, model) pair before it parks a routed Lead and POSTs the verdict here.
// The verdict is written into the EXISTING per-route+model circuit breaker
// (`provider_model_circuit_breakers`, key `${route_id}:${model}` lower-cased —
// llm/provider-health-state.js's providerModelKey) and then read back by
// `GET /api/models/coding-catalog`, which annotates every route with the
// circuit. No new state, no new constant, no new flag: the "nothing else
// changes" rule.
const { jsonResponse, readSmallJsonBody } = require('./model-admin-shared');
const errorSink = require('../lib/error-sink');
// Read off the module object (not destructured) so the catalog annotation's
// one-build-per-call property stays observable to callers/tests that spy on the
// factory; the lookup itself is built once per annotateCatalogRouteCircuits call.
const providerHealthState = require('../llm/provider-health-state');

const ROUTE_HEALTH_PATH = '/api/models/route-health';

// Only the non-retryable, pair-class outcomes are recorded. A retryable
// condition (rate limit, overload, 5xx) or an unknown/absent outcome is a
// property of the moment, not of the pair — CTM refuses to spend a circuit on
// it, and so does this endpoint (400, nothing written).
const NON_RETRYABLE_OUTCOMES = new Set([
  'model_not_invocable',
  'model_access_denied',
  // The route does not serve this model id at all. Recorded like the other pair-class
  // outcomes (error_type `model_unavailable`), and only ever sent for a single-wire route.
  'model_not_found',
  'invalid_prompt',
  'context_length_exceeded',
  'insufficient_quota',
]);

function isNonEmptyString(value, maxLength) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= maxLength;
}

function isValidOptionalHttpStatus(value) {
  if (value == null) return true;
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

function isValidOutcome(body) {
  if (body.ok === true) return body.outcome == null;
  return typeof body.outcome === 'string' && NON_RETRYABLE_OUTCOMES.has(body.outcome);
}

// Validates CTM's probe verdict; null means "acceptable", otherwise the reason
// is unused today but kept for the 400 body and future diagnostics.
function invalidRouteHealthReason(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body';
  if (!isNonEmptyString(body.route_id, 120)) return 'route_id';
  if (!isNonEmptyString(body.model, 200)) return 'model';
  if (typeof body.ok !== 'boolean') return 'ok';
  if (!isValidOutcome(body)) return 'outcome';
  if (!isValidOptionalHttpStatus(body.http_status)) return 'http_status';
  return null;
}

function routeHealthStatusFor(row, body) {
  const routeId = body.route_id.trim();
  const model = body.model.trim();
  const ok = body.ok === true;
  return {
    provider: row.type,
    provider_id: routeId,
    provider_type: row.type,
    runtime_type: row.type,
    model,
    ok,
    source: 'ctm-lead-preflight',
    // A route-level `model_access_denied` is an HTTP 403 — a
    // policy/authority refusal, not a credential fault. It is reported with the
    // classifier's own 403 type (`auth_forbidden`), which is what keeps the
    // pair circuit opening on a single occurrence.
    error_type: ok ? '' : (body.outcome === 'model_access_denied' ? 'auth_forbidden' : 'model_unavailable'),
    error: ok ? '' : body.outcome,
    checked_at: new Date().toISOString(),
  };
}

// POST /api/models/route-health. Returns a truthy
// response value when it handled the request, null otherwise (the caller's
// one-line dispatch convention).
async function handleModelRouteHealthRoute({ req, res, p, m, brainApi, deps = {} } = {}) {
  if (p !== ROUTE_HEALTH_PATH || m !== 'POST') return null;
  let body;
  try {
    body = await readSmallJsonBody(req);
  } catch {
    // an unparseable / oversized body is a caller error, not a brain error
    return jsonResponse(res, 400, { error: 'invalid_route_health' });
  }
  try {
    if (invalidRouteHealthReason(body)) return jsonResponse(res, 400, { error: 'invalid_route_health' });
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const routeId = body.route_id.trim();
    const model = body.model.trim();
    const row = (brainApi.listModelProviders() || []).find((r) => r && r.id === routeId);
    if (!row) return jsonResponse(res, 404, { error: 'route_not_found' });
    const brain = deps.brain || require('../lib/brain-events').getBrainCapabilities();
    providerHealthState.recordProviderHealthStatus(routeHealthStatusFor(row, body), { brain, recoverySuccesses: 1 });
    const circuit = providerHealthState.getProviderModelCircuit(routeId, model, { brain });
    return jsonResponse(res, 200, { recorded: true, circuit });
  } catch (e) {
    return jsonResponse(res, 500, { error: e.message });
  }
}

// Annotate every OPEN route of a coding-catalog page with the pair's
// circuit; absent = closed (keeps the page byte-identical when nothing is
// open). The catalog payload is a PINNED SNAPSHOT reused across pages, so this
// never mutates its input — it returns a fresh body. The lookup is built ONCE
// per call (one parse/prune of the circuit KV map for the whole page), never
// per route; model-identity-routes.js uses the same lookup call shape.
function annotateCatalogRouteCircuits(body, { lookup } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.models)) {
    return { ...body };
  }
  let lookupFn = lookup;
  if (typeof lookupFn !== 'function') {
    try {
      const brain = require('../lib/brain-events').getBrainCapabilities();
      lookupFn = providerHealthState.buildProviderModelCircuitLookup({ brain });
    } catch (e) {
      // expected: the catalog is a read path — a brain/circuit read failure must
      // never fail the page; it ships without the circuit fields (the clients
      // treat a missing circuit as 'closed').
      errorSink.report('model-route-health', 'catalog-circuit-lookup', e);
      return { ...body };
    }
  }
  return {
    ...body,
    models: body.models.map((item) => {
      if (!item || typeof item !== 'object') return item;
      if (!Array.isArray(item.routes)) return { ...item };
      return {
        ...item,
        routes: item.routes.map((route) => {
          if (!route || typeof route !== 'object') return route;
          const circuit = lookupFn([route.provider_id], route.model_id);
          // A closed pair carries NO circuit fields at all: the page stays
          // byte-identical when nothing is open (clients read absent as closed).
          if (!circuit) return { ...route };
          return {
            ...route,
            circuit: 'open',
            circuit_retry_after_ms: Number.isFinite(circuit.next_probe_in_ms) ? circuit.next_probe_in_ms : 0,
            circuit_error_type: circuit.error_type || null,
          };
        }),
      };
    }),
  };
}

module.exports = { handleModelRouteHealthRoute, annotateCatalogRouteCircuits };
