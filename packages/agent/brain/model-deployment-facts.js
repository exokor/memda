'use strict';

const crypto = require('node:crypto');
const { canonicalModelFactsId, resolveDeploymentLimitsCore } = require('../lib/model-facts-core');
const { canonicalJson, validateModelDeployments, modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');

function _isoStored(value) {
  if (typeof value !== 'string' || !value) return '1970-01-01T00:00:00.000Z';
  const parsed = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError('stored observation timestamp is invalid');
  return parsed.toISOString();
}

// An anthropic-messages route relays the Claude CLI's own
// `output_config.effort` verbatim, so a deployment's levels are the Claude
// matrix for its own wire model id -- see `perModelLevels` below.
const ANTHROPIC_MESSAGES_PROTOCOL = 'anthropic-messages';

function buildModelDeploymentFacts({ db, providerId, protocol, getFactRow, routePolicy = {}, routeConfigRevision, routeReasoningLevels = [] } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('supplied db handle required');
  if (typeof getFactRow !== 'function') throw new TypeError('getFactRow required');
  if (!['openai-chat', 'openai-responses', 'anthropic-messages'].includes(protocol)) throw new TypeError('route-classified protocol required');
  if (typeof routeConfigRevision !== 'string' || !/^[a-f0-9]{64}$/.test(routeConfigRevision)) throw new TypeError('routeConfigRevision required');
  // The route's CLI-expressible effort levels (llm/worker-route.js
  // routeReasoningLevels) — every deployment inherits them unless its own
  // per-model routePolicy declares reasoningLevels.
  if (!Array.isArray(routeReasoningLevels)
    || routeReasoningLevels.some((level) => typeof level !== 'string' || !['low', 'medium', 'xhigh'].includes(level))) {
    throw new TypeError('routeReasoningLevels invalid');
  }
  // The per-(route, wire model) producer (llm/worker-route.js
  // routeModelReasoningLevels), called with each registry row's wireModelId.
  // Only an anthropic-messages route has one: `protocol` IS that route's
  // classified upstream API (upstreamApisForRow returns anthropic-messages for
  // exactly one row type), so it is the serializable fact that decides the
  // branch -- a function callback cannot travel here, this module runs inside
  // the brain read worker, whose JSON IPC drops it. The require is lazy for the
  // same reason brain/ never requires llm/ at load time (the seam
  // brain/delegate-model-prefs-store.js already uses). A non-array producer
  // result is a programming error and fails validateModelDeployments below.
  const perModelLevels = protocol === ANTHROPIC_MESSAGES_PROTOCOL
    ? (wireModelId) => require('../llm/worker-route').routeModelReasoningLevels({
      type: 'anthropic',
      upstream_apis: [ANTHROPIC_MESSAGES_PROTOCOL],
      model_id: wireModelId,
    })
    : null;
  const routeId = String(providerId || '');
  if (!routeId) throw new TypeError('providerId required');
  const rows = db.prepare(`SELECT r.provider_id, r.model_id, r.max_context_tokens, r.max_output_tokens, r.source AS registry_source, r.last_seen_at,
      m.identity_id, p.type AS provider_type
    FROM model_registry r
    JOIN model_providers p ON p.id = r.provider_id
    LEFT JOIN model_identity_map m ON m.registry_id = r.id
    WHERE r.provider_id = ? AND r.enabled = 1
    ORDER BY r.model_id`).all(routeId);
  const deployments = [];
  for (const row of rows) {
    const wireModelId = String(row.model_id);
    const identityId = String(row.identity_id || canonicalModelFactsId(wireModelId) || wireModelId);
    const limits = resolveDeploymentLimitsCore({
      providerId: routeId,
      wireModelId,
      identityId,
      overrideRow: row,
      getFactRow: (id) => getFactRow(canonicalModelFactsId(id)) || null,
    });
    const factRow = limits.factRow;
    const observedAt = _isoStored(factRow?.updated_at || factRow?.fetched_at || row.last_seen_at);
    const sourceKey = factRow ? (factRow.source === 'provider-api' ? 'model-facts-provider-api' : 'model-facts-vendor') : 'unknown';
    // A per-model routePolicy override still wins (existing precedence);
    // otherwise an anthropic-messages deployment gets the Claude matrix for its
    // own wire model id, and every other route keeps the route-wide list. The
    // caller's array is copied, never aliased.
    let reasoningLevels = routePolicy[wireModelId]?.reasoningLevels;
    if (!Array.isArray(reasoningLevels)) {
      reasoningLevels = perModelLevels ? perModelLevels(wireModelId) : routeReasoningLevels.slice();
    }
    const descriptorBase = {
      version: 1, providerId: routeId, routeId, wireModelId, identityId,
      protocol,
      contextTokens: limits.contextTokens, inputTokens: null, maxOutputTokens: limits.maxOutputTokens,
      limitsSource: limits.limitsSource,
      sourceKey, observedAt,
      inputModalities: Array.isArray(routePolicy[wireModelId]?.inputModalities) ? routePolicy[wireModelId].inputModalities : ['text'],
      toolCalling: typeof routePolicy[wireModelId]?.toolCalling === 'boolean' ? routePolicy[wireModelId].toolCalling : null,
      reasoningLevels,
    };
    const revisionInput = {
      version: descriptorBase.version,
      providerId: descriptorBase.providerId,
      routeId: descriptorBase.routeId,
      wireModelId: descriptorBase.wireModelId,
      identityId: descriptorBase.identityId,
      protocol: descriptorBase.protocol,
      contextTokens: descriptorBase.contextTokens,
      inputTokens: descriptorBase.inputTokens,
      maxOutputTokens: descriptorBase.maxOutputTokens,
      limitsSource: descriptorBase.limitsSource,
      sourceKey: descriptorBase.sourceKey,
      inputModalities: descriptorBase.inputModalities,
      toolCalling: descriptorBase.toolCalling,
      reasoningLevels: descriptorBase.reasoningLevels,
      registrySource: row.registry_source || null,
      factSource: factRow?.source || null,
      routeConfigRevision,
    };
    descriptorBase.factsRevision = crypto.createHash('sha256').update(canonicalJson(revisionInput)).digest('hex');
    deployments.push(descriptorBase);
  }
  const model_deployments = validateModelDeployments(deployments, { routeId });
  const metadata_revision = modelDeploymentsHash(model_deployments);
  return { model_deployments, metadata_revision };
}

module.exports = { buildModelDeploymentFacts };
