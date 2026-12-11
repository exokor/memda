'use strict';

const modelIdentityStore = require('./model-identity-store');

// Assemble the worker-feed profile around the existing database, model-facts,
// pricing, and deployment-facts owners. Capacity decisions stay in the
// injected deployment projection; this component never reads capacity fields.
function buildModelRouteProfileFacts({
  db,
  providerId,
  protocol,
  routeConfigRevision,
  getModelOutputFact,
  getDeploymentFactRow,
  priceModel,
  buildDeploymentFacts,
  routePolicy = {},
  routeReasoningLevels = [],
} = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('supplied db handle required');
  if (typeof getModelOutputFact !== 'function' || typeof getDeploymentFactRow !== 'function'
    || typeof priceModel !== 'function' || typeof buildDeploymentFacts !== 'function') {
    throw new TypeError('worker route profile callbacks required');
  }

  const execution_profiles = modelIdentityStore.execProfilesByModelId(db, providerId);
  const identityIds = modelIdentityStore.identityIdByModelId(db, providerId);
  const max_output_tokens_facts = {};
  const pricing = {};
  const providerType = db.prepare('SELECT type FROM model_providers WHERE id = ?').get(providerId)?.type || null;
  for (const modelId of Object.keys(execution_profiles)) {
    max_output_tokens_facts[modelId] = getModelOutputFact(modelId, identityIds[modelId]);
    pricing[modelId] = priceModel({ providerId, providerType, modelId, identityId: identityIds[modelId] });
  }

  let deploymentFacts;
  try {
    deploymentFacts = buildDeploymentFacts({
      db,
      providerId,
      protocol,
      routeConfigRevision,
      routePolicy,
      routeReasoningLevels,
      getFactRow: getDeploymentFactRow,
    });
  } catch (error) {
    deploymentFacts = { model_deployments: null, metadata_revision: null, metadata_status: 'unavailable' };
  }
  return { execution_profiles, max_output_tokens_facts, pricing, ...deploymentFacts };
}

module.exports = { buildModelRouteProfileFacts };
