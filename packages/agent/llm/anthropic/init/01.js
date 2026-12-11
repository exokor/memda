'use strict';
const S = require('../state');
const portkeyMessages = require('../parts/01-portkey-messages');
const createAnthropic = require('../parts/02-create-anthropic');




{ const __split_t = require('../../retry'); S.fetchWithRetry = __split_t.fetchWithRetry; }
{ const __split_t = require('../../supported-models'); S.filterToSupportedModels = __split_t.filterToSupportedModels; S.supportedModelsForProvider = __split_t.supportedModelsForProvider; }
{ const __split_t = require('../../portkey'); S.isPortkeyProviderConfig = __split_t.isPortkeyProviderConfig; S.portkeyUsageMetadataHeader = __split_t.portkeyUsageMetadataHeader; } { const __split_t = require('../../usage-accounting'); S.getUsageContext = __split_t.getUsageContext; }
{ const __split_t = require('../../request-compat'); S.isAllowlistedAnthropicSamplingCompatibilityError = __split_t.isAllowlistedAnthropicSamplingCompatibilityError; S.stripAnthropicUnsupportedParams = __split_t.stripAnthropicUnsupportedParams; }
{ const __split_t = require('../../reasoning-control'); S.providerReasoningParams = __split_t.providerReasoningParams; }
{ const __split_t = require('../../message-guard'); S.guardProviderFactory = __split_t.guardProviderFactory; }
require('../../anthropic-history');
{ const __split_t = require('../../replay-codec'); S.captureReplayArtifact = __split_t.captureReplayArtifact; }
{ const __split_t = require('../../tool-name-codec'); S.createAnthropicToolNameCodec = __split_t.createAnthropicToolNameCodec; S.annotateProviderToolOrdinal = __split_t.annotateProviderToolOrdinal; S.assertWireToolNames = __split_t.assertWireToolNames; }

// ============================================================
// Hardcoded model catalog (fallback when /v1/models is unreachable)
// ============================================================

S.MODELS = S.supportedModelsForProvider('anthropic');

// ============================================================
// Prompt caching
// ============================================================

S.EPHEMERAL = Object.freeze({ type: 'ephemeral' });

S.__module.exports = {
  buildClientOptsFromEnv: portkeyMessages.buildClientOptsFromEnv,
  createAnthropicProvider: S.guardProviderFactory(createAnthropic.createAnthropicProvider),
  createAnthropicFromEnv: S.guardProviderFactory(createAnthropic.createAnthropicFromEnv),
  portkeyMessagesUrl: portkeyMessages.portkeyMessagesUrl,
  applyAnthropicPromptCaching: createAnthropic.applyAnthropicPromptCaching,
  normalizeAnthropicStream: portkeyMessages.normalizeAnthropicStream,
  parseAnthropicSse: portkeyMessages.parseAnthropicSse,
};