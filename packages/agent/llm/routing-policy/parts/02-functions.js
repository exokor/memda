'use strict';
const S = require('../state');
const functions1 = require('./01-functions');



function _resolvePrimaryIdentity(brain, options, stored) {
  if (options.providerId) return String(options.providerId).trim();
  const type = functions1.normalizeProviderType(options.providerType || '');
  if (!type) return '';
  const ofType = stored.filter((route) => functions1.normalizeProviderType(route.provider_type) === type || functions1.normalizeProviderType(route.runtime_type) === type);
  // Same-type cards are distinct routes: the card the default moved to is the type's
  // preferred row; when it is listed it wins, otherwise the first listed card of the type.
  let preferredId = '';
  try {
    preferredId = brain.getPreferredModelProviderForType?.(type, { honorPolicy: false })?.id || '';
  } catch { /* expected: brain unavailable/locked — fall back to the first listed card of the type, then the runtime-type identity below (CLI routes have no provider row) */ }
  const preferredHit = preferredId && ofType.find((route) => functions1.routeIdentity(route) === preferredId);
  if (preferredHit) return functions1.routeIdentity(preferredHit);
  if (ofType.length) return functions1.routeIdentity(ofType[0]);
  return preferredId || type;
}

/**
 * Owner only: the provider-card default moved. Moves/inserts that identity at
 * position 1 and changes nothing else. Seeds first when the list is unseeded.
 * Accepts providerId, or providerType (resolved to the type's listed/preferred row).
 */
function setFallbackPrimary(options = {}) {
  const brain = options.brain;
  functions1._assertOwnerWritable(brain);
  functions1.seedFallbackRoutes(options);
  const stored = functions1._storedRoutes(functions1._readSnapshot(brain));
  const id = _resolvePrimaryIdentity(brain, options, stored);
  if (!id) return functions1._listed(brain);
  // The freshly computed candidate carries the model the provider-card default now resolves
  // to (CLI-runtime mapping included); an explicit modelId wins over it.
  const fresh = (functions1._seedPolicy(options).candidates || []).find((candidate) => functions1.routeIdentity(candidate) === id) || null;
  const base = stored.find((route) => functions1.routeIdentity(route) === id) || fresh;
  if (!base) return functions1._listed(brain);
  const modelId = String(options.modelId || '').trim() || String((fresh && fresh.model) || '').trim();
  const primary = modelId ? { ...base, model: modelId, model_id: modelId } : base;
  const unchanged = stored[0] && functions1.routeIdentity(stored[0]) === id
    && (!modelId || (stored[0].model_id || stored[0].model) === modelId);
  if (unchanged) return functions1._listed(brain);
  return functions1._writeList(brain, [primary].concat(stored.filter((route) => functions1.routeIdentity(route) !== id)));
}

// Thin public-read wrapper kept for the callers that migrate off it in later work
// packages (llm/client.js, llm/provider-backpressure.js). It never generates,
// reconciles, or writes.
function getPersistedRoutingPolicy(options = {}) {
  return functions1.getFallbackPolicy({ ...options, includeAvailable: options.includeAvailable === true });
}
exports._resolvePrimaryIdentity = _resolvePrimaryIdentity;
exports.setFallbackPrimary = setFallbackPrimary;
exports.getPersistedRoutingPolicy = getPersistedRoutingPolicy;
