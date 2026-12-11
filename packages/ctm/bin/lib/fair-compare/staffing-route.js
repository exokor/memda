'use strict';

// Resolve a staffing pick's ROUTE from the DEV INSTANCE'S OWN coding catalog at run time.
//
// Why this exists: the staffing door (`lib/program/staffing.js#resolveModelOption` -> `resolvePick`)
// scopes the coding catalog to `option.route === route` (staffing.js:385), and every catalog route is
// one ENABLED provider's id (`lib/api/programs/parts/01-super-agent.js#catalogItemsToOptions`). CTM's
// built-in model-proxy alias `anthropic-oauth` is deliberately NOT stored as a provider row
// (`lib/model-proxy/routes.js` — "always computes the built-in anthropic-oauth route fresh"), so a pick
// that names it is refused `invalid_model` even when the catalog really serves the model. The harness
// therefore reads the SAME catalog the door reads (`GET /api/programs/staffing?harness=<h>&all=1`) and
// derives the route to send.
//
// Anti-goal: never a model->provider table in code. The route comes from the catalog payload alone.
//
// The three cases, in order:
//   * the asked route IS one the catalog serves for that model        -> use it (`staffingRoute: null`);
//   * the asked route is NOT, and the catalog serves EXACTLY ONE route for that model
//                                                                     -> use that one and record the
//                                                                        substitution `{model, asked,
//                                                                        used, why}`;
//   * the catalog serves ZERO routes for that model                   -> REFUSE (list the routes).
//     Never guess.
//
// The SEVERAL-routes case is no longer a refusal. A stored staffing TL pick may
// carry NO route (just a model, no route),
// so the harness mirrors it — it sends the pick WITHOUT a route and lets the staffing door resolve the
// route exactly as it does for a live pick. The harness never chooses a route itself.

/**
 * A typed refusal: the catalog cannot name ONE route for the model. `routes` is the catalog's own list
 * for the model, so the operator can see exactly what the dev instance serves.
 */
class StaffingRouteError extends Error {
  constructor(model, asked, routes) {
    const list = Array.isArray(routes) ? routes : [];
    const shown = list.map((route) => (route === null ? '(no route)' : route)).join(', ') || '(none)';
    super(`staffing route for ${model || '(no model)'} is not resolvable from the dev catalog: asked ${asked === null ? '(none)' : asked}, the catalog serves ${list.length} route(s): ${shown}`);
    this.name = 'StaffingRouteError';
    this.code = list.length === 0 ? 'staffing_route_missing' : 'staffing_route_ambiguous';
    this.model = model || '';
    this.asked = asked;
    this.routes = list.slice();
  }
}

/** The distinct route ids the catalog serves for `model` (a `null` route is its own value). */
function catalogRoutesForModel(options, model) {
  const wanted = String(model === null || model === undefined ? '' : model).trim();
  if (!wanted) return [];
  const list = Array.isArray(options) ? options : [];
  const seen = new Set();
  const routes = [];
  for (const option of list) {
    if (!option || String(option.model === null || option.model === undefined ? '' : option.model).trim() !== wanted) continue;
    const route = option.route === null || option.route === undefined ? null : (String(option.route).trim() || null);
    const key = route === null ? '\u0000' : route;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push(route);
  }
  return routes;
}

/**
 * Resolve the route to send to the staffing door for ONE pick against the harness's own catalog options.
 *
 * When the asked route is NOT a catalog route for the model and the catalog serves
 * SEVERAL routes, the pick is sent WITHOUT a route — mirroring a stored TL pick, which
 * carries no route — rather than being refused. The staffing door then resolves the route exactly
 * as it does for a live pick. Zero routes still refuses: there is nothing to mirror.
 *
 * @param {{model:string, route?:string|null}} pick the owner-supplied model phrase + the route it asked for
 * @param {object[]} options the catalog options for the harness (`{model, route?, ...}`)
 * @returns {{model:string, route:string|null, staffingRoute:{model:string, asked:string|null, used:string|null, why:string}|null}}
 * @throws {StaffingRouteError} the catalog serves ZERO routes for the model
 */
function resolveCatalogRoute({ model, route = null } = {}, options = []) {
  const wanted = String(model === null || model === undefined ? '' : model).trim();
  const asked = route === null || route === undefined ? null : (String(route).trim() || null);
  const routes = catalogRoutesForModel(options, wanted);
  // Case 1: the asked route is a catalog route for the model — use it verbatim.
  if (asked !== null && routes.includes(asked)) return { model: wanted, route: asked, staffingRoute: null };
  // Case 2: exactly one route is served — substitute it, recording why.
  if (routes.length === 1) {
    const used = routes[0];
    if (used === asked) return { model: wanted, route: used, staffingRoute: null };
    return {
      model: wanted,
      route: used,
      staffingRoute: {
        model: wanted,
        asked,
        used,
        why: asked === null
          ? `the dev catalog serves ${wanted} on exactly one route`
          : `${asked} is not a catalog route for ${wanted}; the dev catalog serves exactly one route`,
      },
    };
  }
  // Case 3: zero routes — refuse; the catalog cannot serve this model at all.
  if (routes.length === 0) throw new StaffingRouteError(wanted, asked, routes);
  // Case 4: several routes, none of them the asked one — mirror the owner's pick: send NO route and
  // let the staffing door resolve it. Never choose a route here.
  return {
    model: wanted,
    route: null,
    staffingRoute: { model: wanted, asked, used: null, why: 'mirror owner pick: no route' },
  };
}

/**
 * The driver-side entry: read the dev CTM's OWN coding catalog for `harness`, then resolve the pick's
 * route against it. The catalog read is the same door the staffing door reads through
 * (`GET /api/programs/staffing?harness=<h>&all=1`).
 *
 * A driver that exposes NO catalog reader (a scripted test double) passes the pick through UNCHANGED —
 * there is no catalog to resolve against, and the staffing door still owns the final refusal. Every
 * real driver (`createLaneDriver`) carries `listStaffingOptions`, so production always resolves.
 *
 * @param {{listStaffingOptions?:Function}} driver a lane driver exposing `listStaffingOptions`
 * @param {{harness?:string, model:string, route?:string|null}} pick
 * @returns {Promise<{model:string, route:string|null, staffingRoute:object|null, options:object[]}>}
 */
async function resolveStaffingRoute(driver, { harness = 'claude-code', model, route = null } = {}) {
  const asked = route === null || route === undefined ? null : (String(route).trim() || null);
  if (!driver || typeof driver.listStaffingOptions !== 'function') {
    return { model: String(model === null || model === undefined ? '' : model).trim(), route: asked, staffingRoute: null, options: [] };
  }
  const options = await driver.listStaffingOptions({ harness });
  const list = Array.isArray(options) ? options : [];
  return { ...resolveCatalogRoute({ model, route: asked }, list), options: list };
}

module.exports = { StaffingRouteError, catalogRoutesForModel, resolveCatalogRoute, resolveStaffingRoute };
