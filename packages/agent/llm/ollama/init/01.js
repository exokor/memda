'use strict';
const S = require('../state');
const isGemma4 = require('../parts/01-is-gemma4');
const responseFrom = require('../parts/02-response-from');



{ const __split_t = require('../../tool-adapter'); S.toOpenAI = __split_t.toOpenAI; S.messagesToOpenAI = __split_t.messagesToOpenAI; S.responseFromOpenAI = __split_t.responseFromOpenAI; S.responseFormatToOpenAI = __split_t.responseFormatToOpenAI; S.responseFormatToOllama = __split_t.responseFormatToOllama; }
{ const __split_t = require('../../message-guard'); S.guardProviderFactory = __split_t.guardProviderFactory; }
{ const __split_t = require('../../provider-facts-write'); S.recordProviderApiContextWindow = __split_t.recordProviderApiContextWindow; }

// Module-level in-flight counter for REAL local-model inference calls (chat/prewarm) —
// used by packages/agent/lib/local-model-policy.js's pressure unloader to avoid unloading
// a model out from under an in-progress generation. Diagnostic reads (loadedModels,
// listModels, isAvailable, deleteModel) and the unloader's own keep_alive:0 pings do NOT
// increment this: they are not generation work, and counting them would make the
// unloader's "no call in flight" check race its own unload.
S._localCallsInFlight = 0;

S.__module.exports = {
  createOllamaProvider: S.guardProviderFactory(responseFrom.createOllamaProvider),
  buildOllamaOptions: isGemma4.buildOllamaOptions,
  resolveThinkValue: isGemma4.resolveThinkValue,
  isFastGemma4Model: isGemma4.isFastGemma4Model,
  isReasoningCapableOllamaModel: isGemma4.isReasoningCapableOllamaModel,
  capabilitiesForOllamaModel: isGemma4.capabilitiesForOllamaModel,
  isLocalCallInFlight: responseFrom.isLocalCallInFlight,
  _inFlightCount: responseFrom._inFlightCount,
  extractContextLengthFromModelInfo: responseFrom.extractContextLengthFromModelInfo,
  fetchOllamaModelContextLength: responseFrom.fetchOllamaModelContextLength,
  recordOllamaPulledModelContextFact: responseFrom.recordOllamaPulledModelContextFact,
};