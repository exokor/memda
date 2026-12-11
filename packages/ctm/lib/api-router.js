'use strict';

// Route table primitive for the incremental handleApi extraction.
// Modules that own a slice of the API register their
// routes here via registerApiRoutes(); server.js calls dispatchApi() once at
// the TOP of handleApi (right after the existing externalConnectorHostApi /
// browserHostApi / runtimeGoalApi sub-router lines). A route stays live in
// the legacy `handleApi` if/else chain until the SAME commit that registers
// it here also deletes the legacy branch — dual presence (registered here
// AND still present in the legacy chain) is a parity-test failure, not a
// runtime preference, because whichever runs first wins silently.
//
// Route kinds:
//   { method, path }   — exact match, dispatched via a Map (O(1)).
//   { method, prefix }  — url.pathname.startsWith(prefix).
//   { method, regex }   — url.pathname.match(regex); capture groups become
//                          `params` (named groups if the regex used them,
//                          otherwise positional keys '1', '2', ...).
// `method` is 'GET' | 'POST' | 'PUT' | 'DELETE' | ... or '*' for any method.
// `phase` defaults to 'api'. Callers may dispatch another named phase at an
// earlier or later security boundary without exposing the default API table.
//
// Exact routes are checked first (a Map lookup). If none match, prefix/regex
// routes are scanned in INSERTION ORDER (across groups, across prefix vs
// regex) — insertion order is dispatch order for anything that isn't an
// exact match. This mirrors handleApi's original positional if/else chain,
// where an earlier startsWith() could shadow a literal declared later.

// Main-thread stall rows name the running code: dispatchApi names the route it is about to
// run so a Linux `ctm-main-stalls.jsonl` row reads `api:<METHOD> <path pattern>` instead of ''. The
// tracker is the process SINGLETON (`./perf-tracker-singleton`, the same instance server/init/01.js
// assigns to `S._perfTracker`), so the shared op-stamp buffer the watchdog worker reads is the one
// dispatchApi writes; `options.perfTracker` overrides it for a test/embedder (`null` opts out), and
// with no tracker reachable the wrapper degrades to a plain call. The name is the REGISTERED pattern,
// never the raw URL, so the op interning table (MAX_OPS) stays bounded by the route count. Resolution
// is done here (before dispatch) so the pattern is known without the router having to report it back;
// `resolveOpName` mirrors `ApiRouter#dispatch`'s match order exactly (exact → scan, insertion order).
const { perfTrackerSingleton } = require('./perf-tracker-singleton');

function normalizeMethod(method) {
  return method ? String(method).toUpperCase() : '*';
}

function normalizePhase(phase) {
  return phase ? String(phase) : 'api';
}

function exactKey(phase, method, routePath) {
  return `${phase}\u0000${method} ${routePath}`;
}

// A registered handler returns this sentinel to tell dispatch() "the path/method
// matched, but I'm not actually handling this request" — dispatch() then
// treats the route as if it never matched (falls through to the next scan
// candidate, or to `false`/the legacy handleApi chain if nothing else
// matches). This is how handleSetupNetwork/handleRuntimeApprovalsApi's
// `!== false` fallthrough contract gets expressed through the router: the
// wrapper handler calls the legacy function and returns ROUTE_DECLINED
// exactly where that function returned `false`. The sentinel is purely an
// internal dispatch signal — dispatch() always resolves to a boolean, so it
// never reaches a response body.
const ROUTE_DECLINED = Symbol('route-declined');

function paramsFromMatch(match) {
  if (match.groups && Object.keys(match.groups).length) return { ...match.groups };
  const params = {};
  for (let i = 1; i < match.length; i += 1) {
    if (match[i] !== undefined) params[String(i)] = match[i];
  }
  return params;
}

class ApiRouter {
  constructor() {
    this._all = []; // every route descriptor, true insertion order (for list())
    this._exact = new Map(); // `${phase}\0${method} ${path}` -> route descriptor
    this._scan = []; // prefix + regex routes only, insertion order (for dispatch)
  }

  register(groupName, routes) {
    if (!groupName || typeof groupName !== 'string') {
      throw new TypeError('registerApiRoutes: groupName must be a non-empty string');
    }
    if (!Array.isArray(routes)) {
      throw new TypeError('registerApiRoutes: routes must be an array');
    }
    for (const route of routes) {
      this._registerOne(groupName, route);
    }
  }

  _registerOne(groupName, route) {
    if (!route || typeof route.handler !== 'function') {
      throw new TypeError(`registerApiRoutes(${groupName}): each route needs a handler function`);
    }
    const method = normalizeMethod(route.method);
    const phase = normalizePhase(route.phase);
    const hasPath = typeof route.path === 'string' && route.path.length > 0;
    const hasPrefix = typeof route.prefix === 'string' && route.prefix.length > 0;
    const hasRegex = route.regex instanceof RegExp;
    if ([hasPath, hasPrefix, hasRegex].filter(Boolean).length !== 1) {
      throw new TypeError(`registerApiRoutes(${groupName}): route needs exactly one of path/prefix/regex`);
    }
    if (hasPath) {
      const key = exactKey(phase, method, route.path);
      if (this._exact.has(key)) {
        throw new Error(`registerApiRoutes(${groupName}): duplicate exact route registration: ${phase} ${method} ${route.path}`);
      }
      const descriptor = { group: groupName, phase, method, kind: 'exact', spec: route.path, handler: route.handler };
      this._exact.set(key, descriptor);
      this._all.push(descriptor);
      return;
    }
    if (hasPrefix) {
      const descriptor = { group: groupName, phase, method, kind: 'prefix', spec: route.prefix, handler: route.handler };
      this._scan.push(descriptor);
      this._all.push(descriptor);
      return;
    }
    const descriptor = { group: groupName, phase, method, kind: 'regex', spec: route.regex.source, regex: route.regex, handler: route.handler };
    this._scan.push(descriptor);
    this._all.push(descriptor);
  }

  async dispatch(req, res, url, options = {}) {
    const phase = normalizePhase(options.phase);
    const method = normalizeMethod(req.method);
    const pathname = url.pathname;
    const exact = this._exact.get(exactKey(phase, method, pathname))
      || this._exact.get(exactKey(phase, '*', pathname));
    if (exact) {
      const result = await exact.handler(req, res, url, {});
      if (result !== ROUTE_DECLINED) return true;
    }
    for (const route of this._scan) {
      if (route.phase !== phase) continue;
      if (route.method !== '*' && route.method !== method) continue;
      if (route.kind === 'prefix') {
        if (!pathname.startsWith(route.spec)) continue;
        const result = await route.handler(req, res, url, {});
        if (result !== ROUTE_DECLINED) return true;
        continue;
      }
      const match = route.regex.exec(pathname);
      if (!match) continue;
      const result = await route.handler(req, res, url, paramsFromMatch(match));
      if (result !== ROUTE_DECLINED) return true;
    }
    return false;
  }

  // The registered PATTERN dispatch would run for this request (exact → prefix → regex, the
  // same order `dispatch` scans), or null when nothing matches. Mirrors `dispatch`'s matching — keep
  // the two in step: a regex route reports its source, exact/prefix their literal spec, so the op
  // name is a static string per route and the interning table stays bounded. The phase/method are
  // normalized HERE (as `dispatch` does for itself) so a direct caller passing them raw still agrees.
  resolveOpName(phase, method, pathname) {
    const normPhase = normalizePhase(phase);
    const normMethod = normalizeMethod(method);
    const exact = this._exact.get(exactKey(normPhase, normMethod, pathname))
      || this._exact.get(exactKey(normPhase, '*', pathname));
    if (exact) return exact.spec;
    for (const route of this._scan) {
      if (route.phase !== normPhase) continue;
      if (route.method !== '*' && route.method !== normMethod) continue;
      if (route.kind === 'prefix') {
        if (pathname.startsWith(route.spec)) return route.spec;
        continue;
      }
      // `test` on a /g or /y regex advances lastIndex, and this exec runs BEFORE dispatch's own exec
      // on the same pattern — zero it on both sides so naming a route can never perturb which route
      // dispatch matches. No registered route carries those flags today; the guard keeps it true.
      const re = route.regex;
      if (re.lastIndex !== 0) re.lastIndex = 0;
      const matched = re.test(pathname);
      if (re.lastIndex !== 0) re.lastIndex = 0;
      if (matched) return re.source;
    }
    return null;
  }

  list() {
    return this._all.map((route) => {
      const listed = { group: route.group, method: route.method, kind: route.kind, spec: route.spec };
      if (route.phase !== 'api') listed.phase = route.phase;
      return listed;
    });
  }
}

const _router = new ApiRouter();

function registerApiRoutes(groupName, routes) {
  _router.register(groupName, routes);
}

// Plugin routes (/api/plugins/<pluginId>/…, host 'ctm') dispatch in the default
// 'api' phase — after the auth gate, which already applied the rule core derived from the route's
// declared access (lib/auth-rules.js pluginRouteAuthRule). 'local-only' is re-checked here with
// isLoopbackRequest as defence in depth. With no plugin routes registered nothing changes.
// A plugin route's own 502: the handler reported an incomplete cleanup
// (`relay_stop_incomplete`), i.e. it cannot say what state it left behind.
const PLUGIN_CLEANUP_INCOMPLETE_STATUS = 502;
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Should this completed plugin route drop cached access status? Never a read; a 2xx
 * mutation drops its own plugin's window; a 502 cleanup-incomplete reply drops every window,
 * because an unproven cleanup is the case where a stale cached row is most likely to be wrong.
 */
function shouldInvalidateAccessStatus(method, status) {
  const verb = String(method || '').toUpperCase();
  if (READ_METHODS.has(verb)) return false;
  if (status === PLUGIN_CLEANUP_INCOMPLETE_STATUS) return true;
  return Number.isFinite(status) && status >= 200 && status < 300;
}

async function dispatchPluginRoute(req, res, url) {
  const pluginHost = require('@memda/shared/plugin-host');
  const route = pluginHost.matchHttpRoute('ctm', req.method, url.pathname);
  if (!route) return false;
  const json = (r, code, body) => {
    r.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    r.end(JSON.stringify(body));
  };
  const provenance = require('@memda/shared/request-provenance');
  if (route.access === 'local-only' && !provenance.isLoopbackRequest(req)) {
    // Egress the 403 keeps its status and its `{ error: 'local only' }` body verbatim
    // unless a local proxy or an invalid browser Origin explains the refusal.
    const notice = provenance.proxyRefusalNotice(req);
    json(res, 403, notice ? { error: 'local only', ...notice } : { error: 'local only' });
    return true;
  }
  const { getDataDir } = require('./data-dir');
  const prefix = `[plugin:${route.pluginId}]`;
  const logger = { info: (...a) => console.log(prefix, ...a), warn: (...a) => console.warn(prefix, ...a), error: (...a) => console.error(prefix, ...a) };
  try {
    await route.handler(req, res, { dataDir: getDataDir(), logger, json, url });
  } catch (error) {
    logger.error(`${route.method} ${route.mountPath} failed: ${error && error.message}`);
    if (!res.headersSent) json(res, 500, { error: 'plugin route failed' });
    else if (!res.writableEnded) res.end();
  }
  // A plugin MUTATION can change what its Access row reports, so the
  // cached status window for that plugin is dropped once the response is complete. A 502
  // (cleanup-incomplete: the plugin could not prove its own shutdown) means core cannot know what
  // stuck, so every completed mutation's window is dropped rather than guessing which one. Reads
  // never invalidate. The require names the LEAF owner of the cache (lib/machine-access-status.js),
  // never lib/api/access-status.js — that module requires THIS one to register its route, so going
  // through it would be a dependency cycle, not a shorter path. Best effort by design: a failure
  // here must not alter the response already sent.
  if (shouldInvalidateAccessStatus(req.method, res.statusCode)) {
    try {
      const { invalidateAccessStatus } = require('./machine-access-status');
      invalidateAccessStatus(res.statusCode === PLUGIN_CLEANUP_INCOMPLETE_STATUS ? {} : { pluginId: route.pluginId });
    } catch (error) {
      logger.warn(`access-status invalidation failed after ${route.method} ${route.mountPath}: ${error && error.message}`);
    }
  }
  return true;
}

// The dispatch body, split out so dispatchApi can hold the perf tracker's op stamp for its
// synchronous prefix without a second copy of the plugin/router logic.
async function _dispatchApi(req, res, url, options) {
  if (!options || !options.phase || options.phase === 'api') {
    if (String(url.pathname || '').startsWith('/api/plugins/') && await dispatchPluginRoute(req, res, url)) return true;
  }
  return _router.dispatch(req, res, url, options);
}

async function dispatchApi(req, res, url, options) {
  // `perfTracker: null` opts out (a test/embedder); absent means the process singleton.
  const tracker = options && options.perfTracker !== undefined ? options.perfTracker : perfTrackerSingleton();
  if (!tracker || typeof tracker.runSyncProbed !== 'function') return _dispatchApi(req, res, url, options);
  const method = normalizeMethod(req.method);
  const spec = _router.resolveOpName(normalizePhase(options && options.phase), method, String(url.pathname || ''));
  // A matched route names itself (`api:GET /api/sessions/:id`); an unmatched path is one
  // bounded bucket so a 404 storm cannot flood the op table.
  const opName = spec === null ? 'api:unmatched' : `api:${method} ${spec}`;
  // runSyncProbed stamps the watchdog op slots for the SYNCHRONOUS prefix only (the part that blocks
  // the loop) and records the span; the awaited remainder runs with the enclosing stamp, exactly as
  // server/init/08.js's `ws:message` wrap behaves.
  return tracker.runSyncProbed(opName, () => _dispatchApi(req, res, url, options));
}

function listRegisteredRoutes() {
  return _router.list();
}

module.exports = { registerApiRoutes, dispatchApi, dispatchPluginRoute, listRegisteredRoutes, ApiRouter, ROUTE_DECLINED, shouldInvalidateAccessStatus, PLUGIN_CLEANUP_INCOMPLETE_STATUS };
