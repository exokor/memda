'use strict';

// The Memda agent-host dispatcher for plugin HTTP routes.
// A plugin declares `api.http.registerRoutes({ host: 'agent', access, cors, routes })`; core
// mounts each route at `/api/plugins/<pluginId><path>` and enforces `access` HERE, because the
// handler is owner-supplied code that is trusted for nothing outside its own path. The CTM host
// has the same dispatcher (packages/ctm/lib/api-router.js `dispatchPluginRoute`); this is
// its Memda twin, deliberately dependency-light so the standalone product still loads no CTM
// file — only `packages/shared/plugin-host` and the vendored request-provenance copy.
const pluginHost = require('@memda/shared/plugin-host');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

// The same trailing-slash normalization `pluginHost.matchHttpRoute` applies, so an OPTIONS
// preflight for `/x/` and `/x` resolve to the one registered route.
function normalizePath(value) {
  const p = String(value || '');
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// The registered agent route whose mount path is this pathname, ignoring method (an OPTIONS
// preflight is not itself registered). Core never mounts a route outside /api/plugins/.
function findRouteForPath(pathname) {
  const want = normalizePath(pathname);
  return pluginHost.listHttpRoutes('agent').find((r) => r.mountPath === want) || null;
}

function originAllowed(route, origin) {
  return !!(origin && route && route.cors && route.cors.origins.includes(origin));
}

/**
 * Dispatch one request to a registered Memda agent-host plugin route. Returns false for any path
 * outside `/api/plugins/` (the caller then falls through to its own routing), true once this
 * dispatcher has answered (including its own 404/403/500).
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @param {{dataDir?: string, getTelemetryDb?: () => (object|null)}} [deps]
 * @returns {Promise<boolean>}
 */
async function handlePluginRoutes(req, res, url, deps = {}) {
  const pathname = String((url && url.pathname) || '');
  if (!pathname.startsWith('/api/plugins/')) return false;
  const method = String((req && req.method) || '').toUpperCase();
  const origin = req && req.headers && req.headers.origin;

  // CORS preflight: answer core-side from the route's declared `cors.origins`, never by calling
  // the plugin. A preflight for a route with no CORS policy (or an unlisted Origin) is still a
  // 204, just with no CORS headers — the browser then blocks the cross-origin call.
  if (method === 'OPTIONS') {
    const route = findRouteForPath(pathname);
    const headers = {};
    if (route && route.access === 'public-cors' && originAllowed(route, origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers.Vary = 'Origin';
      headers['Access-Control-Allow-Methods'] = route.method;
      headers['Access-Control-Allow-Headers'] = 'Content-Type';
      headers['Access-Control-Max-Age'] = '600';
    }
    res.writeHead(204, headers);
    res.end();
    return true;
  }

  const route = pluginHost.matchHttpRoute('agent', method, pathname);
  if (!route) {
    json(res, 404, { error: 'not found' });
    return true;
  }
  // `local-only` is the loopback provenance predicate, not the socket address alone (a managed
  // tunnel also has a loopback peer); `public-cors` is open by construction.
  if (route.access === 'local-only' && !isLoopbackRequest(req)) {
    json(res, 403, { error: 'local only' });
    return true;
  }
  if (originAllowed(route, origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  const prefix = `[plugin:${route.pluginId}]`;
  const logger = {
    info: (...a) => console.log(prefix, ...a),
    warn: (...a) => console.warn(prefix, ...a),
    error: (...a) => console.error(prefix, ...a),
  };
  try {
    // ctx.getTelemetryDb is the telemetry-database seam for a plugin whose data
    // lives in telemetry.db. Call it ONLY off the daemon main loop
    // — i.e. after handOffToTelemetryProcess() returned false, so this really is
    // the isolated worker (the sync-SQLite main-loop exemption names the worker).
    await route.handler(req, res, { dataDir: deps.dataDir, getTelemetryDb: deps.getTelemetryDb, logger, json, url });
  } catch (error) {
    // REPORT: a plugin handler's failure is contained at this boundary and surfaced as a 500;
    // the request is still answered, never left hanging.
    logger.error(`${route.method} ${route.mountPath} failed: ${error && error.message}`);
    if (!res.headersSent) json(res, 500, { error: 'plugin route failed' });
    else if (!res.writableEnded) res.end();
  }
  return true;
}

module.exports = { handlePluginRoutes };
