'use strict';
const S = require('../state');
const buildCoding = require('../parts/01-build-coding');
const displayName = require('../parts/02-display-name');
const manifestModels = require('../parts/03-manifest-models');



{ const __split_t = require('../../coding-availability'); S.codingCapabilityReason = __split_t.codingCapabilityReason; S.codingCapabilityReasonWithNegativeCache = __split_t.codingCapabilityReasonWithNegativeCache; S.isNonCodingModel = __split_t.isNonCodingModel; S.normalizeCapabilities = __split_t.normalizeCapabilities; }
{ const __split_t = require('../../portkey'); S.connectionKind = __split_t.connectionKind; S.connectionLabel = __split_t.connectionLabel; }
// ("<N>K ctx"): resolve a model's context window from
// model facts. This module MUST NOT require ../lib/model-facts.js: that closes a real dependency
// cycle (llm/model-catalog.js -> lib/model-facts.js -> loops/brain-write.js -> ... -> brain.js ->
// brain/benchmarks.js -> llm/model-catalog.js) which dependency-lint's ceiling-0 refuses -- proved
// for BOTH a top-level and a lazy (in-function) require, since the lint extracts every require
// regardless of position. Use the same cycle-free seam llm/supported-models.js uses:
// model-facts-core.js (zero requires of brain/* or lib/model-facts.js) plus brain reached through
// lib/brain-events.js's getBrainCapabilities().
S.modelFactsCore = require('../../../lib/model-facts-core');
{ const __split_t = require('../../reasoning-control'); S.resolveReasoningControl = __split_t.resolveReasoningControl; S.intersectReasoningControls = __split_t.intersectReasoningControls; }
{ const __split_t = require('../../route-rank'); S.routeRankPolicyStage = __split_t.policyRankFor; }
// llm/worker-route.js is a cycle-free leaf (node builtins + ./portkey + ../../shared/*).
{ const __split_t = require('../../worker-route'); S.reasoningParamsForRoute = __split_t.reasoningParamsForRoute; S.routeReasoningLevels = __split_t.routeReasoningLevels; S.routeModelReasoningLevels = __split_t.routeModelReasoningLevels; }
{ const __split_t = require('../../model-catalog-identity'); S.KNOWN_MAKER_TYPES = __split_t.KNOWN_MAKER_TYPES; S.canonicalModelId = __split_t.canonicalModelId; S.canonicalProviderType = __split_t.canonicalProviderType; S.makerLabel = __split_t.makerLabel; S.normalizeRouteModelIdentity = __split_t.normalizeRouteModelIdentity; S.orderRoutes = __split_t.orderRoutes; S.rowIdentity = __split_t.rowIdentity; S.stripSessionModelAlias = __split_t.stripSessionModelAlias; }

// The session catalog crosses a process boundary (brain worker -> HTTP) whose
// response is capped at 1 MiB by lib/isolated-http-handler.js. Routes ship in
// the narrow public shape (publicSessionRoute) and every route of every model
// ships; size is controlled by paging the models (http/model-registry-list.js
// codingCatalogResponse), never by dropping fields.

S.PROVIDER_LABELS = Object.freeze({
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google Gemini',
  deepseek: 'DeepSeek',
  moonshot: 'Moonshot / Kimi',
  zai: 'Z.AI',
  ollama: 'Ollama',
  mlx: 'MLX',
});

S.__module.exports = {
  buildCodingModelCatalog: buildCoding.buildCodingModelCatalog,
  buildSessionModelCatalog: displayName.buildSessionModelCatalog,
  canonicalModelId: S.canonicalModelId,
  canonicalProviderType: S.canonicalProviderType,
  catalogRouteRank: displayName.catalogRouteRank,
  codingCatalogReason: manifestModels.codingCatalogReason,
  isVersionedModel: manifestModels.isVersionedModel,
  manifestModelsForProvider: manifestModels.manifestModelsForProvider,
  normalizeCatalogModel: manifestModels.normalizeCatalogModel,
  routeRank: displayName.routeRank,
  stripSessionModelAlias: S.stripSessionModelAlias,
  wireModelId: manifestModels.wireModelId,
};