'use strict';

// The ONE routed-lead catalog matcher.
//
// A routed lead request names a route (a `model_providers` id) and a wire model id — not an identity.
// Memda's coding catalog is identity-grouped: one item per identity, and BOTH the wire model id and
// its provider live inside `item.routes[]` (the top-level `model_id` is the identity id, and no item
// carries a top-level `provider_id`). The two sides therefore have to agree on the pair:
//
//   item I serves (routeId, wireModelId)  iff  some R in I.routes has
//       String(R.provider_id) === String(routeId)  and  String(R.model_id).trim() === String(wireModelId).trim()
//
// There is deliberately NO fallback — no top-level `provider_id`, no identity-level `model_id`, no
// "any route of the matching item". Such a fallback is what let a flat stub pass a test while every
// real switch was refused (the live catalog never produces that shape). See the meta-test.

/**
 * Find the coding-catalog item and route that serve (routeId, wireModelId).
 * @param {Array<object>} items  Memda coding-catalog items (identity-grouped)
 * @param {string} routeId       model_providers id, e.g. 'provider-route-example'
 * @param {string} wireModelId   the route's wire model id, e.g. 'wire-model-example'
 * @returns {{ item: object, route: object, display: string } | null}
 */
function findCatalogRoute(items, routeId, wireModelId) {
  if (!Array.isArray(items)) return null;
  const wantedRoute = String(routeId === undefined || routeId === null ? '' : routeId);
  const wantedWire = String(wireModelId === undefined || wireModelId === null ? '' : wireModelId).trim();
  // Empty ids can never name a real pair: an absent route or model is not "the first route".
  if (!wantedRoute.trim() || !wantedWire) return null;
  for (const item of items) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.routes)) continue;
    for (const route of item.routes) {
      if (!route || typeof route !== 'object') continue;
      if (String(route.provider_id) !== wantedRoute) continue;
      if (String(route.model_id).trim() !== wantedWire) continue;
      // The item's name is the identity's name; the route's own display name is the fallback, and the
      // requested wire id the last resort.
      return { item, route, display: item.display_name || route.display_name || wantedWire };
    }
  }
  return null;
}

module.exports = { findCatalogRoute };
