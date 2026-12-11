'use strict';

// A turn that names `{ provider, model }` must never
// build the VENDOR-DIRECT client when this machine holds no credential for that
// provider. The identity the turn named is very likely served by a gateway
// (Portkey) route instead; today's fall-through in chat.js returned the
// credential-less vendor route, whose factory then sent the literal 'placeholder'
// to the vendor's own endpoint (401 "rejected the configured credential").
//
// Two refusals live here because they are ONE decision — "is there a route that
// can actually serve this turn?":
//   * resolveIdentityRoute() rebuilds the identity `<provider>/<model>` and ranks
//     it through the ONE engine (llm/model-choice.js) exactly as
//     llm/model-roles.js `_autoRowTarget` does for a stored auto row.
//   * ModelRouteError — nothing on this machine serves that identity.
//   * ProviderCredentialMissingError — a vendor factory was asked to build a
//     client against the vendor's own default endpoint with no key at all.

const { resolveModelChoice, isKnownPurpose, purposeForDefaultTask } = require('./model-choice');
const { buildIdentityRankInputs } = require('./identity-rank-inputs');

// The refusal. `.code` is what llm/provider-error keys off; the message is
// the copy the owner reads, so it names the identity and the fix.
class ModelRouteError extends Error {
  constructor(identityId, { provider = null } = {}) {
    super(
      `No route on this machine serves ${identityId}: ${providerLabelFor(provider)} has no API key here and no gateway lists it. `
      + 'Pick another model, or add a key in Setup.'
    );
    this.name = 'ModelRouteError';
    this.code = 'model_no_servable_route';
    this.identityId = identityId;
    this.provider = provider;
  }
}

// The missing-credential refusal, thrown by the vendor factories at FIRST USE (lazy client()).
class ProviderCredentialMissingError extends Error {
  constructor(provider) {
    super(`No API key for ${providerLabelFor(provider)} on this machine. Pick a gateway route for this model or add a key in Setup.`);
    this.name = 'ProviderCredentialMissingError';
    this.code = 'provider_credential_missing';
    this.provider = provider;
  }
}

// The provider-display name for a refusal. Cosmetic only — a lookup failure keeps
// the raw type so the sentence still names SOMETHING.
function providerLabelFor(provider) {
  try {
    const { providerLabel } = require('./provider-error');
    return providerLabel(provider) || provider || 'AI provider';
  } catch {
    return provider || 'AI provider'; /* REPORT: label lookup is cosmetic; the raw provider type is still named */
  }
}

// The ONE credential predicate (llm/client/parts/01-functions.js), re-exposed
// here so the chat.js call site needs a single import instead of reaching into a
// split part of the client entry. Delegates — never re-implements.
function hasProviderConnectionConfig(config) {
  const { _hasProviderConnectionConfig } = require('./client/parts/01-functions');
  return _hasProviderConnectionConfig(config || {});
}

function _defaultBrain() {
  try { return require('../lib/brain-events').getBrainCapabilities(); } catch { return null; /* REPORT: no brain handle in this process → no identity rows → the caller's refusal path (never a vendor-direct route) */ }
}

// The purpose the ranker runs under. A caller may pass a purpose id
// ('role:chat') or a stored-task name ('chat'); the default is the chat role.
function _purpose(purpose) {
  if (typeof purpose === 'string' && isKnownPurpose(purpose)) return purpose;
  return purposeForDefaultTask(typeof purpose === 'string' && purpose ? purpose : 'chat');
}

// registry_id -> the joined registry+provider row `_registryRouteFromRow` expects
// (the same shape modelRegistryResolution returns), or null for a missing/disabled
// row — a stale choice is never resurrected here.
function _registryRowById(brainApi, registryId) {
  if (!registryId || !brainApi || typeof brainApi.getModelRegistryEntry !== 'function') return null;
  let entry = null;
  try { entry = brainApi.getModelRegistryEntry(registryId); } catch { return null; /* REPORT: an unreadable registry row resolves to "no route", never a vendor-direct one */ }
  if (!entry || entry.enabled === 0) return null;
  let provider = null;
  try { provider = typeof brainApi.getModelProvider === 'function' ? brainApi.getModelProvider(entry.provider_id) : null; } catch { return null; /* REPORT: an unreadable provider row resolves to "no route" */ }
  if (!provider || provider.enabled === 0) return null;
  return {
    ...provider,
    id: entry.id,
    model_id: entry.model_id,
    display_name: entry.display_name,
    provider_id: provider.id,
    provider_name: provider.name,
    name: provider.name,
    provider_type: provider.type,
  };
}

/**
 * resolveIdentityRoute(identityId, { brain, purpose, routeFromRow }) -> route | null
 *
 * Rebuilds `<provider>/<model>` and ranks it with the ONE engine, then renders
 * the chosen row through the caller's existing `_registryRouteFromRow` so the
 * route carries the same shape every registry route has (registryId, providerId,
 * providerConfig). Returns null when this machine has no route that can serve the
 * identity, so the caller decides whether to refuse. Never throws for a refusal.
 */
function resolveIdentityRoute(identityId, { brain = null, purpose = 'chat', routeFromRow = null } = {}) {
  const id = typeof identityId === 'string' ? identityId.trim() : '';
  if (!id) return null;
  if (typeof routeFromRow !== 'function') {
    const error = new Error('resolveIdentityRoute requires routeFromRow (the caller\'s _registryRouteFromRow)');
    error.code = 'identity_route_wiring';
    throw error;
  }
  const brainApi = brain || _defaultBrain();
  if (!brainApi) return null;
  const ctx = buildIdentityRankInputs(brainApi) || { identityRows: [] };
  const resolved = resolveModelChoice({ identity_id: id, route: 'auto' }, _purpose(purpose), ctx);
  if (!resolved || !resolved.ok) return null;
  const row = _registryRowById(brainApi, resolved.registry_id);
  if (!row) return null;
  return routeFromRow(row, id, null);
}

/**
 * explicitProviderRoute({...}) -> route
 *
 * The WHOLE `if (explicitProvider) { … }` branch of chat.js's
 * resolveModelSelection fall-through, relocated here because
 * chat.js is line-frozen. Two outcomes, in this order:
 *
 *   * the vendor has a connection config — or the caller injected its own
 *     provider (`chat._setClient`, whose module comment says "Allow injecting a
 *     custom provider (for testing)"; prepare-run.js:340 makes that override THE
 *     turn's provider, so no vendor client is ever built): return today's
 *     vendor-direct route object, byte-for-byte the same content as before;
 *   * otherwise the identity `<explicitProvider>/<raw>` is ranked by the ONE
 *     engine and the chosen registry row is returned through `routeFromRow`;
 *     nothing serves the identity → ModelRouteError.
 *
 * `getProviderRuntimeConfig` / `resolveCompatibleModel` are injected by the
 * caller so this module never re-implements or re-resolves chat.js's own wiring.
 */
function explicitProviderRoute({
  input,
  raw,
  explicitProvider,
  detectedProvider,
  clientOverride = null,
  getProviderRuntimeConfig,
  resolveCompatibleModel,
  routeFromRow,
} = {}) {
  const compatibleModel = resolveCompatibleModel(raw, explicitProvider);
  const providerConfig = getProviderRuntimeConfig(explicitProvider);
  if (!clientOverride && !hasProviderConnectionConfig(providerConfig)) {
    const identityId = `${explicitProvider}/${raw}`;
    const viaIdentity = resolveIdentityRoute(identityId, { purpose: 'chat', routeFromRow });
    if (viaIdentity) return { ...viaIdentity, input, resolvedFromIdentity: identityId };
    throw new ModelRouteError(identityId, { provider: explicitProvider });
  }
  return {
    input,
    model: compatibleModel,
    provider: explicitProvider,
    providerConfig,
    registryId: null,
    coercedFrom: compatibleModel === input ? null : input,
    detectedProvider,
  };
}

module.exports = {
  resolveIdentityRoute,
  explicitProviderRoute,
  hasProviderConnectionConfig,
  ModelRouteError,
  ProviderCredentialMissingError,
  providerLabelFor,
};
