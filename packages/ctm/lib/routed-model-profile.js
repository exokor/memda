'use strict';

// The ONE
// projection of a routed model's deployment facts (the route feed's `model_deployments[]` entry)
// shared by the lead path (harness-model-profile.js) and the worker catalog writer
// (codex-worker-model-catalog.js), so a lead and a worker on the same route compact identically
// And a route whose context is unknown fails closed the SAME way on both paths.
//
// Window != compaction window. The window (`contextTokens`) is the deployment's own limit;
// the compaction threshold (`compactAt`) is the smaller of the caller's policy value and 90% of
// the window, so a 1M-window belief can never let a worker grow to ~943k.
//
// Pure: no I/O, no module-level env reads, and -- deliberately -- it requires NEITHER
// harness-model-profile.js NOR codex-worker-model-catalog.js (both of which require this module),
// so there is no require cycle (the "one profile" seam).
//
// The signature also refuses `limitsSource === 'vendor'` on a
// SELF_HOSTED connector (modal/vllm/sglang) as `unverified`. That refusal is intentionally NOT
// implemented here -- (the override rows that make the current routes verified) must land
// first, so adding the refusal now would refuse every live routed worker. It is a
// follow-up, not this change.

const { validateModelDeployment } = require('@memda/shared/coding-model-deployment');

/**
 * Resolve one routed model's profile from its deployment row.
 * @param {object} deployment  the route feed's matching `model_deployments[]` entry.
 * @param {object} [opts]
 * @param {string} [opts.routeId]     expected route id (validateModelDeployment cross-check).
 * @param {string} [opts.providerId]  expected provider id (validateModelDeployment cross-check).
 * @param {string} [opts.wireModelId] expected wire model id (validateModelDeployment cross-check).
 * @param {'codex-cli'|'claude-code'} [opts.harness]
 * @param {number} [opts.compactAt]   policy compaction window; default floor(0.9 * contextTokens).
 * @returns {{wireModelId: string, contextTokens: number, compactAt: number, reasoningLevels: string[],
 *   inputModalities: string[], limitsSource: string, factsRevision: string, facts: object}}
 * @throws {Error & {code: 'model_context_unknown'}} when the deployment is missing or its
 *   contextTokens is not a positive safe integer (fail closed -- the exact message/code the
 *   lead path already throws today).
 */
function resolveRoutedModelProfile(deployment, opts = {}) {
  // A missing/absent deployment row is an unknown context, not a malformed row: fail closed with
  // the same code the lead throws, BEFORE validateModelDeployment's TypeError (which stays the
  // verdict for a present-but-malformed row, exactly as the lead path behaves today).
  if (!deployment || typeof deployment !== 'object' || Array.isArray(deployment)) {
    throw Object.assign(new Error('deployment context is unknown'), { code: 'model_context_unknown' });
  }
  // A malformed row throws validateModelDeployment's own TypeError -- let it propagate unchanged.
  const facts = validateModelDeployment(deployment, {
    routeId: opts.routeId, providerId: opts.providerId, wireModelId: opts.wireModelId, harness: opts.harness,
  });
  if (!Number.isSafeInteger(facts.contextTokens) || facts.contextTokens <= 0) {
    throw Object.assign(new Error('deployment context is unknown'), { code: 'model_context_unknown' });
  }
  // Compaction is the smaller of the policy value and 90% of the true window. An absent or
  // invalid policy value falls back to the 90% derivation; the two are never added or averaged.
  const ninetieth = Math.floor(0.9 * facts.contextTokens);
  const compactAt = Number.isSafeInteger(opts.compactAt) && opts.compactAt > 0
    ? Math.min(opts.compactAt, ninetieth)
    : ninetieth;
  return {
    wireModelId: facts.wireModelId,
    contextTokens: facts.contextTokens,
    compactAt,
    reasoningLevels: facts.reasoningLevels,
    inputModalities: facts.inputModalities,
    limitsSource: facts.limitsSource,
    factsRevision: facts.factsRevision,
    facts,
  };
}

module.exports = { resolveRoutedModelProfile };
