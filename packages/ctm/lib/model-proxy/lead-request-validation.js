'use strict';

// The ordered,
// pure target-tuple validation behind the lead worker-alias swap. It answers exactly one
// question -- may an authenticated lead token's worker-alias request be re-targeted at the
// pick's route + model? -- and names the FIRST failing predicate as a finite, safe reason.
//
// It is a leaf: no lookup, no network, no logging, no mutation. The caller resolves the
// route and deployment facts (and passes routes.ANTHROPIC_OAUTH_ALIAS as nativeAlias), so
// this module never imports the route table and can never dial, retry or fall back.
//
// Authorization is unchanged: this only replaces one long inline boolean with the same
// predicates in the same order, so a refusal keeps its HTTP 400 + code:'invalid_model'
// and merely gains error.reason.

const NATIVE_PURPOSE = 'native-claude-passthrough';
const ROUTED_PURPOSE = 'routed-primary';
const NATIVE_HARNESS = 'claude-code';

// The finite refusal vocabulary. Nothing else may reach error.reason or a log line.
const SAFE_LEAD_REFUSAL_REASONS = Object.freeze([
  'native_transport_mismatch',
  'delegate_scope_missing',
  'owner_generation_mismatch',
  'harness_mismatch',
  'deployment_revision_mismatch',
  'target_route_unservable',
  'forged_identity_fields',
  'primary_binding_mismatch',
  'unsupported_token_purpose',
  'historical_tool_declaration_invalid',
]);
const _SAFE_REASONS = new Set(SAFE_LEAD_REFUSAL_REASONS);

// A call site that forgets its reason must still produce a bounded code -- never
// `undefined`, and never anything derived from the request body, ciphertext or a token.
const UNCLASSIFIED_REFUSAL_REASON = 'lead_request_refused';

/**
 * @param {unknown} reason
 * @returns {string} one member of SAFE_LEAD_REFUSAL_REASONS, or the bounded fallback
 */
function safeRefusalReason(reason) {
  return typeof reason === 'string' && _SAFE_REASONS.has(reason) ? reason : UNCLASSIFIED_REFUSAL_REASON;
}

/**
 * Validate the lead's exact authorization tuple for a worker-alias re-target.
 *
 * First failing predicate wins (order is the previous inline order):
 *   1 delegateScope  2 authorized primary transport (native alias/harness, or an exact
 *   bound alias+harness tuple; an unknown purpose is refused, never thrown)
 *   3 target harness  4 process generation  5 deployment facts revision
 *   6 capability/upstream servability  7 forged identity fields in the body
 *
 * @param {{leadBinding?:object, requestHarness?:string, originalAlias?:string, workerSwap?:object,
 *   targetDeployment?:object|null, capabilityInvalid?:boolean, upstreamAvailable?:object|null,
 *   forgedIdentity?:boolean, nativeAlias?:string}} input
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
function validateLeadWorkerTarget({ leadBinding, requestHarness, originalAlias, workerSwap,
  targetDeployment, capabilityInvalid, upstreamAvailable, forgedIdentity, nativeAlias } = {}) {
  // 1. Scope: only the lead token's own delegateScope grants it. A subagent header never does.
  if (!leadBinding || leadBinding.delegateScope !== true) {
    return { ok: false, reason: 'delegate_scope_missing' };
  }

  // 2. Authorized primary transport: the request must sit on the lead token's own primary
  //    identity -- the fixed OAuth alias/harness for a native lead, an exact bound
  //    alias+harness tuple for a routed lead. A missing/unknown purpose is refused.
  const purpose = leadBinding.purpose;
  if (purpose === NATIVE_PURPOSE) {
    if (originalAlias !== nativeAlias || requestHarness !== NATIVE_HARNESS) {
      return { ok: false, reason: 'native_transport_mismatch' };
    }
  } else if (purpose === ROUTED_PURPOSE) {
    const bindings = Array.isArray(leadBinding.bindings) ? leadBinding.bindings : [];
    if (!bindings.some((binding) => binding && binding.alias === originalAlias && binding.harness === requestHarness)) {
      return { ok: false, reason: 'primary_binding_mismatch' };
    }
  } else {
    return { ok: false, reason: 'unsupported_token_purpose' };
  }

  // 3. Target harness: the pick was made for this face's harness, exactly.
  if (!workerSwap || workerSwap.harness !== requestHarness) {
    return { ok: false, reason: 'harness_mismatch' };
  }

  // 4. Process generation: the pick belongs to the lead's current process generation.
  if (workerSwap.processGeneration !== leadBinding.processGeneration) {
    return { ok: false, reason: 'owner_generation_mismatch' };
  }

  // 5. Deployment facts revision: the pick's revision is the resolved target deployment's.
  if (!targetDeployment || targetDeployment.factsRevision !== workerSwap.metadataRevision) {
    return { ok: false, reason: 'deployment_revision_mismatch' };
  }

  // 6. Servability: no quarantined/ambiguous capability and a face-servable upstream.
  if (capabilityInvalid || !upstreamAvailable) {
    return { ok: false, reason: 'target_route_unservable' };
  }

  // 7. Forged identity fields: the client may not assert route/model/harness/generation.
  if (forgedIdentity === true) {
    return { ok: false, reason: 'forged_identity_fields' };
  }

  return { ok: true };
}

module.exports = {
  validateLeadWorkerTarget,
  safeRefusalReason,
  SAFE_LEAD_REFUSAL_REASONS,
  UNCLASSIFIED_REFUSAL_REASON,
};
