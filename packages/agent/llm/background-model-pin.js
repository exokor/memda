'use strict';

// One authority for "which model does a
// background/task-pinned chat call use". Lifted out of
// http/background-completion-api.js's _resolveModelPin so that file and
// llm/model-identity.js's verify-and-correct batch share the
// exact same pin resolution instead of each keeping its own copy.
// modelPin = body.model || registryWireModel(brain.getModelDefault(taskType)); with no
// pin at all the answer is null (the tier-default fallback was removed — "no pin" is
// never a silently chosen tier model).
const VALID_TIERS = new Set(['fast', 'balanced', 'quality']);

function resolveModelPin(brain, { model, taskType, tier } = {}) {
  if (model) return { model, providerType: null, pinSource: 'explicit' };

  if (brain && typeof brain.getModelDefault === 'function') {
    try {
      const row = brain.getModelDefault(taskType);
      if (row && row.model_registry_id) {
        const entry = typeof brain.getModelRegistryEntry === 'function'
          ? brain.getModelRegistryEntry(row.model_registry_id)
          : null;
        if (entry && entry.model_id) {
          let providerType = null;
          try {
            const provider = typeof brain.getModelProvider === 'function'
              ? brain.getModelProvider(entry.provider_id)
              : null;
            providerType = provider?.type || null;
          } catch { /* expected: provider lookup is best-effort provenance only, wire model already resolved */ }
          return { model: entry.model_id, providerType, pinSource: 'task' };
        }
      }
    } catch { /* expected: model_defaults lookup best-effort — a lookup failure is "no pin" */ }
  }

  // No task pin is "no pin" (null), exactly like resolveModelPinStrict — the tier
  // default that used to sit here is the silent fallback this change removes. Every caller
// treats null as "no pin".
  return null;
}

// The rule ("auto rows -> resolveModelChoice; strict pin semantics unchanged
// for pinned rows"): a
// model_defaults row whose route_mode is 'auto' names an IDENTITY, not a registry id. The route is
// the ONE engine's answer each time the pin is used (llm/model-choice.js -> rankRoutesForIdentity),
// under the purpose the task name implies (`purposeForDefaultTask`), so when the preferred route's
// circuit is open the next ranked route serves instead of the job skipping.
//
// The engine's own reason for the route it picked rides back on `reason` -- `route-rank.js` writes
// `auto-failover-from:<provider_id>` for exactly this case, the same string the delegate path
// records as `chosen_reason` on its route decision, so a caller can record WHY the job left the
// preferred route. The strict contract is unchanged: nothing here falls through to a tier default,
// and an auto row the engine cannot serve is still "no pin" (null), never a different route.
function _autoPinStrict(brain, taskType, row) {
  const identityId = typeof row.identity_id === 'string' ? row.identity_id.trim() : '';
  if (!identityId) return null;
  const { resolveModelChoice, purposeForDefaultTask } = require('./model-choice');
  const built = require('./identity-rank-inputs').buildIdentityRankInputs(brain);
  const resolved = resolveModelChoice(
    { identity_id: identityId, route: 'auto' },
    purposeForDefaultTask(taskType),
    built || { identityRows: [] },
  );
  if (!resolved || !resolved.ok) return null;
  // The engine's answer is a registry id: it must still resolve to a real registry row and its
  // provider row, exactly like the pinned branch above (no row, no pin).
  const entry = typeof brain.getModelRegistryEntry === 'function' ? brain.getModelRegistryEntry(resolved.registry_id) : null;
  if (!entry || !entry.model_id || !entry.provider_id) return null;
  const getProvider = typeof brain.getModelProviderWithKey === 'function'
    ? brain.getModelProviderWithKey
    : brain.getModelProvider;
  if (typeof getProvider !== 'function') return null;
  const providerRow = getProvider.call(brain, entry.provider_id);
  if (!providerRow || !providerRow.type) return null;
  return {
    model: entry.model_id,
    providerId: entry.provider_id,
    providerType: providerRow.type,
    registryId: entry.id || resolved.registry_id,
    providerRow,
    identityId,
    source: 'auto',
    reason: (resolved.chosen && resolved.chosen.reason) || '',
  };
}

// Strict pin: a background job that must NEVER
// fall through to a tier default -- a silent fall-through could spend a paid
// route. Returns
// {model, providerId, providerType, registryId, providerRow} only when
// model_defaults[taskType] resolves all the way to a registry row AND its
// provider row; ANY miss or throw returns null. No tier, no default client.
// A row whose route_mode is 'auto' is resolved by the ONE engine
// (llm/model-choice.js) -- see _autoPinStrict; a pinned row is untouched.
function resolveModelPinStrict(brain, { taskType } = {}) {
  if (!brain || !taskType) return null;
  try {
    if (typeof brain.getModelDefault !== 'function' || typeof brain.getModelRegistryEntry !== 'function') return null;
    const row = brain.getModelDefault(taskType);
    if (!row) return null;
    if (row.route_mode === 'auto') return _autoPinStrict(brain, taskType, row);
    if (!row.model_registry_id) return null;
    const entry = brain.getModelRegistryEntry(row.model_registry_id);
    if (!entry || !entry.model_id || !entry.provider_id) return null;
    const getProvider = typeof brain.getModelProviderWithKey === 'function'
      ? brain.getModelProviderWithKey
      : brain.getModelProvider;
    if (typeof getProvider !== 'function') return null;
    const providerRow = getProvider.call(brain, entry.provider_id);
    if (!providerRow || !providerRow.type) return null;
    return {
      model: entry.model_id,
      providerId: entry.provider_id,
      providerType: providerRow.type,
      registryId: entry.id || row.model_registry_id,
      providerRow,
    };
  } catch {
    /* expected: a lookup failure (brain-worker timeout) means NO pin -- the strict caller skips, never falls through */
    return null;
  }
}

// A provider counts as local when its type is a local runtime or its
// base URL host is loopback, a private IPv4 range, 100.64.0.0/10 (CGNAT /
// tailnet) or a `.local` name. An unparseable or empty base URL on a
// non-local type is NOT local. Pure.
const LOCAL_PROVIDER_TYPES = new Set(['ollama', 'mlx', 'lmstudio']);

function _isLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return false;
  return a === 127
    || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127);
}

function isLocalProvider(providerRow) {
  if (!providerRow) return false;
  if (LOCAL_PROVIDER_TYPES.has(String(providerRow.type || providerRow.provider_type || '').toLowerCase())) return true;
  const baseUrl = providerRow.base_url || providerRow.baseUrl;
  if (!baseUrl || typeof baseUrl !== 'string') return false;
  try {
    return _isLocalHost(new URL(baseUrl).hostname);
  } catch {
    /* expected: an unparseable base URL is not local; the caller then asks for the acknowledgement */
    return false;
  }
}

// The 409 body when setting the model_identity task default to
// a non-local model needs `acknowledge_paid: true`, else null (the write may
// proceed). `inputs` = { provider_id, model_id, type, base_url, low_confidence }.
function paidRouteAckBody(inputs) {
  if (!inputs || isLocalProvider(inputs)) return null;
  return {
    error: 'paid_route_needs_ack',
    provider_id: inputs.provider_id,
    model_id: inputs.model_id,
    estimated_calls: 2 * Number(inputs.low_confidence || 0),
  };
}

// True when the gate applies at all: only the model_identity task, only a
// real registry id (clearing never asks), only without the boolean true.
function paidRouteAckApplies({ taskType, modelRegistryId, acknowledgePaid } = {}) {
  return taskType === 'model_identity' && !!modelRegistryId && acknowledgePaid !== true;
}

// The brain-side reader for the model-admin route (which owns the brain).
function paidRouteAckCheck(brain, request) {
  if (!paidRouteAckApplies(request)) return null;
  const entry = brain.getModelRegistryEntry(request.modelRegistryId);
  if (!entry || !entry.provider_id) return null; // unknown row: setTaskModelDefault reports it
  const provider = brain.getModelProvider(entry.provider_id);
  if (!provider) return null;
  const { countLowConfidence } = require('../brain/model-identity-store');
  return paidRouteAckBody({
    provider_id: entry.provider_id,
    model_id: entry.model_id,
    type: provider.type,
    base_url: provider.base_url,
    low_confidence: countLowConfidence(brain.getDb()),
  });
}

module.exports = { resolveModelPin, resolveModelPinStrict, isLocalProvider, paidRouteAckApplies, paidRouteAckBody, paidRouteAckCheck, VALID_TIERS };
