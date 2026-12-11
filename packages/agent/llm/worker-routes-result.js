'use strict';

// The `memda_list_worker_routes` listing and the delegate resolver's input: the built-in OAuth
// passthrough plus one row per enabled model_providers row, with the lead's routed default pref as
// the multi-route tie-break. Moved out of mcp-server.js verbatim (file-size freeze); the shape is
// pinned by tests-integration/mcp-server.test.js and tests/worker-delegate-args.test.js.

const { servableAgents } = require('./worker-route');

// The ONE name for the built-in OAuth
// passthrough route. The alias is not a model_providers row: it launches a Claude worker on the
// CLI's own login, so the delegate resolver treats it specially (`resolveRoutedPair` serves ANY
// Claude model on it). Shared so the listing row and the resolver can never drift apart. The
// row's default model stays a literal inside buildWorkerRoutesResult.
const ANTHROPIC_OAUTH_ROUTE = 'anthropic-oauth';

function buildWorkerRoutesResult({ providers, registryModels, defaultPref }) {
  const builtIn = {
    route: ANTHROPIC_OAUTH_ROUTE,
    model: 'claude-sonnet-5',
    kind: 'anthropic-messages',
    upstream_apis: ['anthropic-messages'],
    agents: ['claude'],
    health: 'unknown',
    models: ['claude-sonnet-5'],
    type: 'anthropic',
    note: 'Always-available built-in OAuth passthrough; not a model_providers row.',
  };

  // A routed default naming its route is the multi-route tie-break; anything else leaves the built-in.
  const pinned = defaultPref && defaultPref.lane === 'routed' && defaultPref.route_id && defaultPref.model;
  const defaultRoute = pinned ? { route: String(defaultPref.route_id), model: String(defaultPref.model) } : { route: builtIn.route, model: builtIn.model };

  const routes = [builtIn, ...(providers || [])
    .filter((p) => p && p.enabled !== false && p.enabled !== 0)
    .map((p) => {
      const providerModels = (registryModels || [])
        .filter((m) => m && String(m.provider_id) === String(p.id) && m.enabled !== false && m.enabled !== 0)
        .map((m) => String((m && m.model_id) || '')).filter(Boolean);
      const apis = Array.isArray(p.upstream_apis) ? p.upstream_apis : [];
      return {
        route: String(p.id || ''),
        model: defaultRoute.route === p.id ? defaultRoute.model : (providerModels[0] || ''),
        models: providerModels,
        kind: apis[0] || 'unroutable',
        upstream_apis: apis,
        agents: servableAgents(apis),
        health: 'unknown',
        has_credential: p.has_credential === true, // presence only, from the redacted provider row
        gateway: p.connection_kind === 'portkey',
        type: String(p.type || ''),
        note: p.routable === false ? `not routable: ${p.unroutable_reason || 'unknown'}` : String(p.name || ''),
      };
    })];
  return { default: { ...defaultRoute, agents: (routes.find((r) => r.route === defaultRoute.route) || {}).agents || [] }, routes };
}

module.exports = { buildWorkerRoutesResult, ANTHROPIC_OAUTH_ROUTE };
