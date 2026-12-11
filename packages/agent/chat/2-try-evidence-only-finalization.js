// @a4-section chat/2-try-evidence-only-finalization -- moved verbatim from ../chat.js (V lines 1914-3033) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let ASSISTANT_SAFE_ALLOW_TOOLS, EventEmitter, PermissionService, RuntimeToolExecutor, WAIT_FOR_REPLY,
  _allowChatProviderFallback, _allowCrossProviderFallbackForTurn, _ambiguousModelRoute,
  _buildCodingActionContinuationNudge, _buildEvidenceOnlyFinalizationMessages,
  _buildWeatherLocationClarification, _cancelledError, _chatCircuitOpenError, _chatHistoryLimit,
  _chatProviderModelCircuit, _compactToolInputForHistory, _createChatProvider, _executeApprovedExternalActions,
  _finalizationResponseIsProtocol, _formatCurrentLocationReply, _formatInvalidToolCallNotice,
  _formatMissingCurrentLocationReply, _formatMissingSkillReply, _formatSkillResolutionFailureReply,
  _formatWeatherRuntimeFailureReply, _getCommandRegistry, _hasExplicitWeatherLocation,
  _isChatCodingActionRequest, _isEmptyOrGarbage, _isExplicitCalendarRequest, _isProviderTimeout,
  _isUserCancellation, _listChatFallbackRows, _listChatProviderFallbacks, _locationSourceLabel,
  _missingRequestedSkills, _missingRequiredToolFields, _needsWeatherLocationClarification,
  _postToolFinalizationFailureReply, _postToolSummaryFailureReply, _postToolTimeoutReply,
  _progressToolResultPayload, _providerConfigFromRegistryRow, _providerRuntimeType,
  _recordChatCircuitRoutingNotice, _refreshRoutingPolicySnapshot, _registryRouteFromRow,
  _requestedSkillProgressEvents, _resolveChatPromptCapabilities, _runtimeLocationPart,
  _sanitizeProtocolFinalText, _telemetry, _tryProviderFinalizationFallback, _weatherToolCallPart,
  _weatherToolResultPart, analyzeLocalPreviewClaims, answerWeatherFromRuntimeLocation, buildArtifactContext,
  buildArtifactInstruction, buildArtifactRepairPrompt, buildAttachmentBlocks, buildCodeReviewContextBlock,
  buildConversationFramePrompt, buildConversationRuntime, buildFrameRepairPrompt, buildLanguageRepairPrompt,
  buildLocalPreviewVerificationNudge, buildProviderMessagesForChat, buildResponseLanguagePolicy,
  buildRuntimePromptManifest, buildTurnContext, buildUnsupportedLocalPreviewReply, cacheMetricsFromUsage,
  calculateCost, canonicalSessionModelId, checkPermission, classifyAuthInteractiveError, compactMessages,
  compactToolResult, configurePermissions, conversationSourcePayloadHash, createChatRunState,
  createMemdaToolRegistry, createSessionRecorder, ctmContextClient, ctmOperationalContext,
  decorateProviderError, detectProviderForModel, detectResponseLanguageMismatch, emitAgentRunContextWarnings,
  errorSink, estimateMessagesTokens, estimateTokens, execFileAsync, executeChatToolPhase, executeLocalTool,
  executeRuntimeTool, explicitProviderRoute, extractTextToolCalls, finalizeChatRunPhase, formatCodingProgress,
  fsp, getCodingDefaultCwd, getCodingOrchestrator, getDefaultClient, getDefaultModelForProvider,
  getDefaultProviderType, getProviderRuntimeConfig, getRuntimeToolDefinitions, hasUsableRuntimeWeatherLocation,
  isCodeReviewRequest, isCodingAgentContext, isCurrentLocationQuestion, isExternalActionTool,
  isPortkeyIntegrationRow, isUsableCodeReviewSnapshot, isWeatherQuestion, listLocalToolDefinitions,
  looksLikeContradictoryCleanReviewReply, looksLikePrematureCodeReviewReply,
  looksLikePrematureToolFollowupReply, mergeRuntimeToolContext, normalizeContextMessagesForChat,
  normalizeToolCall, normalizeToolCallEvidence, path, prepareChatRunPhase, prepareConversationTurnPhase,
  readApi, readBrain, registerConversationTurn, repairChatRunPhase, resolveCompatibleModel,
  resolveContextWindow, resolveContextWindowWithSource, resolveLocationForMessage, resolveMemdaRuntimeProfile,
  resolveProjectPath, resolveReasoningOptions, reviewExternalAction, reviewExternalActionGateway,
  rowToChatMessage, runChatProviderLoopPhase, runChatTurnWithEngine, runShadow, runStepPhase,
  runtimeToolContext, sanitizeQuery, selectModelForMessage, shouldCompact, shouldUseLocationForMessage,
  slackMcp, unavailableProviderError, usageUtil, validateArtifactAnswer, validateFrameAnswer,
  warnOnTextToolCallFormatMismatch, wireModelId, withChatUsageContext, withProviderMessageGuard,
  withStablePromptCacheSession, withUsageAccounting, workflowSuggestionPart, writeBrain;
srv.$mirrors({
  ASSISTANT_SAFE_ALLOW_TOOLS: (v) => { ASSISTANT_SAFE_ALLOW_TOOLS = v; },
  EventEmitter: (v) => { EventEmitter = v; }, PermissionService: (v) => { PermissionService = v; },
  RuntimeToolExecutor: (v) => { RuntimeToolExecutor = v; }, WAIT_FOR_REPLY: (v) => { WAIT_FOR_REPLY = v; },
  _allowChatProviderFallback: (v) => { _allowChatProviderFallback = v; },
  _allowCrossProviderFallbackForTurn: (v) => { _allowCrossProviderFallbackForTurn = v; },
  _ambiguousModelRoute: (v) => { _ambiguousModelRoute = v; },
  _buildCodingActionContinuationNudge: (v) => { _buildCodingActionContinuationNudge = v; },
  _buildEvidenceOnlyFinalizationMessages: (v) => { _buildEvidenceOnlyFinalizationMessages = v; },
  _buildWeatherLocationClarification: (v) => { _buildWeatherLocationClarification = v; },
  _cancelledError: (v) => { _cancelledError = v; },
  _chatCircuitOpenError: (v) => { _chatCircuitOpenError = v; },
  _chatHistoryLimit: (v) => { _chatHistoryLimit = v; },
  _chatProviderModelCircuit: (v) => { _chatProviderModelCircuit = v; },
  _compactToolInputForHistory: (v) => { _compactToolInputForHistory = v; },
  _createChatProvider: (v) => { _createChatProvider = v; },
  _executeApprovedExternalActions: (v) => { _executeApprovedExternalActions = v; },
  _finalizationResponseIsProtocol: (v) => { _finalizationResponseIsProtocol = v; },
  _formatCurrentLocationReply: (v) => { _formatCurrentLocationReply = v; },
  _formatInvalidToolCallNotice: (v) => { _formatInvalidToolCallNotice = v; },
  _formatMissingCurrentLocationReply: (v) => { _formatMissingCurrentLocationReply = v; },
  _formatMissingSkillReply: (v) => { _formatMissingSkillReply = v; },
  _formatSkillResolutionFailureReply: (v) => { _formatSkillResolutionFailureReply = v; },
  _formatWeatherRuntimeFailureReply: (v) => { _formatWeatherRuntimeFailureReply = v; },
  _getCommandRegistry: (v) => { _getCommandRegistry = v; },
  _hasExplicitWeatherLocation: (v) => { _hasExplicitWeatherLocation = v; },
  _isChatCodingActionRequest: (v) => { _isChatCodingActionRequest = v; },
  _isEmptyOrGarbage: (v) => { _isEmptyOrGarbage = v; },
  _isExplicitCalendarRequest: (v) => { _isExplicitCalendarRequest = v; },
  _isProviderTimeout: (v) => { _isProviderTimeout = v; },
  _isUserCancellation: (v) => { _isUserCancellation = v; },
  _listChatFallbackRows: (v) => { _listChatFallbackRows = v; },
  _listChatProviderFallbacks: (v) => { _listChatProviderFallbacks = v; },
  _locationSourceLabel: (v) => { _locationSourceLabel = v; },
  _missingRequestedSkills: (v) => { _missingRequestedSkills = v; },
  _missingRequiredToolFields: (v) => { _missingRequiredToolFields = v; },
  _needsWeatherLocationClarification: (v) => { _needsWeatherLocationClarification = v; },
  _postToolFinalizationFailureReply: (v) => { _postToolFinalizationFailureReply = v; },
  _postToolSummaryFailureReply: (v) => { _postToolSummaryFailureReply = v; },
  _postToolTimeoutReply: (v) => { _postToolTimeoutReply = v; },
  _progressToolResultPayload: (v) => { _progressToolResultPayload = v; },
  _providerConfigFromRegistryRow: (v) => { _providerConfigFromRegistryRow = v; },
  _providerRuntimeType: (v) => { _providerRuntimeType = v; },
  _recordChatCircuitRoutingNotice: (v) => { _recordChatCircuitRoutingNotice = v; },
  _refreshRoutingPolicySnapshot: (v) => { _refreshRoutingPolicySnapshot = v; },
  _registryRouteFromRow: (v) => { _registryRouteFromRow = v; },
  _requestedSkillProgressEvents: (v) => { _requestedSkillProgressEvents = v; },
  _resolveChatPromptCapabilities: (v) => { _resolveChatPromptCapabilities = v; },
  _runtimeLocationPart: (v) => { _runtimeLocationPart = v; },
  _sanitizeProtocolFinalText: (v) => { _sanitizeProtocolFinalText = v; },
  _telemetry: (v) => { _telemetry = v; },
  _tryProviderFinalizationFallback: (v) => { _tryProviderFinalizationFallback = v; },
  _weatherToolCallPart: (v) => { _weatherToolCallPart = v; },
  _weatherToolResultPart: (v) => { _weatherToolResultPart = v; },
  analyzeLocalPreviewClaims: (v) => { analyzeLocalPreviewClaims = v; },
  answerWeatherFromRuntimeLocation: (v) => { answerWeatherFromRuntimeLocation = v; },
  buildArtifactContext: (v) => { buildArtifactContext = v; },
  buildArtifactInstruction: (v) => { buildArtifactInstruction = v; },
  buildArtifactRepairPrompt: (v) => { buildArtifactRepairPrompt = v; },
  buildAttachmentBlocks: (v) => { buildAttachmentBlocks = v; },
  buildCodeReviewContextBlock: (v) => { buildCodeReviewContextBlock = v; },
  buildConversationFramePrompt: (v) => { buildConversationFramePrompt = v; },
  buildConversationRuntime: (v) => { buildConversationRuntime = v; },
  buildFrameRepairPrompt: (v) => { buildFrameRepairPrompt = v; },
  buildLanguageRepairPrompt: (v) => { buildLanguageRepairPrompt = v; },
  buildLocalPreviewVerificationNudge: (v) => { buildLocalPreviewVerificationNudge = v; },
  buildProviderMessagesForChat: (v) => { buildProviderMessagesForChat = v; },
  buildResponseLanguagePolicy: (v) => { buildResponseLanguagePolicy = v; },
  buildRuntimePromptManifest: (v) => { buildRuntimePromptManifest = v; },
  buildTurnContext: (v) => { buildTurnContext = v; },
  buildUnsupportedLocalPreviewReply: (v) => { buildUnsupportedLocalPreviewReply = v; },
  cacheMetricsFromUsage: (v) => { cacheMetricsFromUsage = v; }, calculateCost: (v) => { calculateCost = v; },
  canonicalSessionModelId: (v) => { canonicalSessionModelId = v; },
  checkPermission: (v) => { checkPermission = v; },
  classifyAuthInteractiveError: (v) => { classifyAuthInteractiveError = v; },
  compactMessages: (v) => { compactMessages = v; }, compactToolResult: (v) => { compactToolResult = v; },
  configurePermissions: (v) => { configurePermissions = v; },
  conversationSourcePayloadHash: (v) => { conversationSourcePayloadHash = v; },
  createChatRunState: (v) => { createChatRunState = v; },
  createMemdaToolRegistry: (v) => { createMemdaToolRegistry = v; },
  createSessionRecorder: (v) => { createSessionRecorder = v; },
  ctmContextClient: (v) => { ctmContextClient = v; },
  ctmOperationalContext: (v) => { ctmOperationalContext = v; },
  decorateProviderError: (v) => { decorateProviderError = v; },
  detectProviderForModel: (v) => { detectProviderForModel = v; },
  detectResponseLanguageMismatch: (v) => { detectResponseLanguageMismatch = v; },
  emitAgentRunContextWarnings: (v) => { emitAgentRunContextWarnings = v; },
  errorSink: (v) => { errorSink = v; }, estimateMessagesTokens: (v) => { estimateMessagesTokens = v; },
  estimateTokens: (v) => { estimateTokens = v; }, execFileAsync: (v) => { execFileAsync = v; },
  executeChatToolPhase: (v) => { executeChatToolPhase = v; },
  executeLocalTool: (v) => { executeLocalTool = v; }, executeRuntimeTool: (v) => { executeRuntimeTool = v; },
  explicitProviderRoute: (v) => { explicitProviderRoute = v; },
  extractTextToolCalls: (v) => { extractTextToolCalls = v; },
  finalizeChatRunPhase: (v) => { finalizeChatRunPhase = v; },
  formatCodingProgress: (v) => { formatCodingProgress = v; }, fsp: (v) => { fsp = v; },
  getCodingDefaultCwd: (v) => { getCodingDefaultCwd = v; },
  getCodingOrchestrator: (v) => { getCodingOrchestrator = v; },
  getDefaultClient: (v) => { getDefaultClient = v; },
  getDefaultModelForProvider: (v) => { getDefaultModelForProvider = v; },
  getDefaultProviderType: (v) => { getDefaultProviderType = v; },
  getProviderRuntimeConfig: (v) => { getProviderRuntimeConfig = v; },
  getRuntimeToolDefinitions: (v) => { getRuntimeToolDefinitions = v; },
  hasUsableRuntimeWeatherLocation: (v) => { hasUsableRuntimeWeatherLocation = v; },
  isCodeReviewRequest: (v) => { isCodeReviewRequest = v; },
  isCodingAgentContext: (v) => { isCodingAgentContext = v; },
  isCurrentLocationQuestion: (v) => { isCurrentLocationQuestion = v; },
  isExternalActionTool: (v) => { isExternalActionTool = v; },
  isPortkeyIntegrationRow: (v) => { isPortkeyIntegrationRow = v; },
  isUsableCodeReviewSnapshot: (v) => { isUsableCodeReviewSnapshot = v; },
  isWeatherQuestion: (v) => { isWeatherQuestion = v; },
  listLocalToolDefinitions: (v) => { listLocalToolDefinitions = v; },
  looksLikeContradictoryCleanReviewReply: (v) => { looksLikeContradictoryCleanReviewReply = v; },
  looksLikePrematureCodeReviewReply: (v) => { looksLikePrematureCodeReviewReply = v; },
  looksLikePrematureToolFollowupReply: (v) => { looksLikePrematureToolFollowupReply = v; },
  mergeRuntimeToolContext: (v) => { mergeRuntimeToolContext = v; },
  normalizeContextMessagesForChat: (v) => { normalizeContextMessagesForChat = v; },
  normalizeToolCall: (v) => { normalizeToolCall = v; },
  normalizeToolCallEvidence: (v) => { normalizeToolCallEvidence = v; }, path: (v) => { path = v; },
  prepareChatRunPhase: (v) => { prepareChatRunPhase = v; },
  prepareConversationTurnPhase: (v) => { prepareConversationTurnPhase = v; }, readApi: (v) => { readApi = v; },
  readBrain: (v) => { readBrain = v; }, registerConversationTurn: (v) => { registerConversationTurn = v; },
  repairChatRunPhase: (v) => { repairChatRunPhase = v; },
  resolveCompatibleModel: (v) => { resolveCompatibleModel = v; },
  resolveContextWindow: (v) => { resolveContextWindow = v; },
  resolveContextWindowWithSource: (v) => { resolveContextWindowWithSource = v; },
  resolveLocationForMessage: (v) => { resolveLocationForMessage = v; },
  resolveMemdaRuntimeProfile: (v) => { resolveMemdaRuntimeProfile = v; },
  resolveProjectPath: (v) => { resolveProjectPath = v; },
  resolveReasoningOptions: (v) => { resolveReasoningOptions = v; },
  reviewExternalAction: (v) => { reviewExternalAction = v; },
  reviewExternalActionGateway: (v) => { reviewExternalActionGateway = v; },
  rowToChatMessage: (v) => { rowToChatMessage = v; },
  runChatProviderLoopPhase: (v) => { runChatProviderLoopPhase = v; },
  runChatTurnWithEngine: (v) => { runChatTurnWithEngine = v; }, runShadow: (v) => { runShadow = v; },
  runStepPhase: (v) => { runStepPhase = v; }, runtimeToolContext: (v) => { runtimeToolContext = v; },
  sanitizeQuery: (v) => { sanitizeQuery = v; }, selectModelForMessage: (v) => { selectModelForMessage = v; },
  shouldCompact: (v) => { shouldCompact = v; },
  shouldUseLocationForMessage: (v) => { shouldUseLocationForMessage = v; }, slackMcp: (v) => { slackMcp = v; },
  unavailableProviderError: (v) => { unavailableProviderError = v; }, usageUtil: (v) => { usageUtil = v; },
  validateArtifactAnswer: (v) => { validateArtifactAnswer = v; },
  validateFrameAnswer: (v) => { validateFrameAnswer = v; },
  warnOnTextToolCallFormatMismatch: (v) => { warnOnTextToolCallFormatMismatch = v; },
  wireModelId: (v) => { wireModelId = v; }, withChatUsageContext: (v) => { withChatUsageContext = v; },
  withProviderMessageGuard: (v) => { withProviderMessageGuard = v; },
  withStablePromptCacheSession: (v) => { withStablePromptCacheSession = v; },
  withUsageAccounting: (v) => { withUsageAccounting = v; },
  workflowSuggestionPart: (v) => { workflowSuggestionPart = v; }, writeBrain: (v) => { writeBrain = v; },
});
// @a4-prelude-end

async function _tryEvidenceOnlyFinalization({
  provider,
  model,
  originalRequest,
  toolCalls = [],
  opts = {},
  resetFinalizationTimeout,
  resolveCurrentReasoningOptions,
  signal,
  getSignal,
} = {}) {
  if (typeof opts.finalizationFailureReply === 'string') return null;
  if (!provider || !Array.isArray(toolCalls) || toolCalls.length === 0) return null;
  try {
    resetFinalizationTimeout?.();
    const activeSignal = typeof getSignal === 'function' ? getSignal() : signal;
    const reasoning = typeof resolveCurrentReasoningOptions === 'function'
      ? resolveCurrentReasoningOptions(provider, model)
      : {};
    const response = await provider.chat({
      model,
      maxTokens: Math.max(2048, Math.min(4096, Number(opts.finalizationMaxTokens) || 4096)),
      system: [
        'You are Memda final-answer synthesizer.',
        'The main agent has already gathered tool evidence.',
        'You cannot call tools and must not emit tool markup or progress notes.',
        'Answer the original user request directly from the supplied evidence.',
      ].join(' '),
      messages: _buildEvidenceOnlyFinalizationMessages({ originalRequest, toolCalls }),
      tools: [],
      ...reasoning,
      thinking: 'disabled',
      promptCache: true,
      signal: activeSignal,
    });
    const parsed = extractTextToolCalls(response);
    const text = String(parsed.content || response.content || '').trim();
    if (text && !_finalizationResponseIsProtocol(parsed, text)) {
      try {
        _telemetry.track('chat_evidence_only_finalization', {
          status: 'success',
          provider: response.provider || provider.type || '',
          model: response.model || model || '',
        });
      } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
      return {
        text,
        response,
        meta: {
          model: response.model || model,
          provider: response.provider || provider.type,
          usage: response.usage || null,
          stopReason: response.stopReason || null,
          evidenceOnlyFinalization: true,
        },
      };
    }
    try {
      _telemetry.track('chat_evidence_only_finalization', {
        status: 'protocol_text',
        provider: response.provider || provider.type || '',
        model: response.model || model || '',
      });
    } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
  } catch (err) {
    if (_isUserCancellation(opts, err)) throw _cancelledError();
    console.warn('[chat] Evidence-only finalization failed:', err.message);
    try {
      _telemetry.track('chat_evidence_only_finalization', {
        status: 'error',
        provider: provider.type || '',
        model: model || '',
        error_type: err.name || err.code || 'error',
      });
    } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
  }
  return null;
}

async function _findChatProviderFallback(args) {
  return (await _listChatProviderFallbacks(args) || [])[0] || null;
}

// A session chip pin is a hard reference — never silently coerced
// to a different row the way a bare model string can be.
let ModelRouteGoneError; srv.$step(() => { (ModelRouteGoneError = class ModelRouteGoneError extends Error {
  constructor(id) {
    super(`model route no longer exists: ${id}`);
    this.name = 'ModelRouteGoneError';
  }
}); }, 'class');

// Reuses background-completion-api.js's colon-pin semantics (exact row,
// no coercion) for the session chip's registryId/providerId pin — runs
// before the bare-model coercion branch, never through it.
async function _resolvePinnedModelRoute(model, { registryId, providerId }) {
  if (registryId) {
    let resolution = null;
    try {
      resolution = await readApi('modelRegistryResolution', { input: String(registryId), explicitProvider: null });
    } catch { /* expected: a missing legacy registry table or worker error resolves to no exact row below, which throws ModelRouteGoneError — never silent coercion for a pin */ }
    const exact = resolution?.exact || null;
    if (!exact || (providerId && exact.provider_id !== providerId)) {
      throw new ModelRouteGoneError(registryId);
    }
    return _registryRouteFromRow(exact, model || registryId, exact.provider_type || null);
  }
  let providerRow = null;
  try {
    providerRow = await readBrain('getModelProvider', [providerId]);
  } catch { /* expected: a missing/unreachable provider row resolves to null below, which throws ModelRouteGoneError — never silent coercion for a pin */ }
  if (!providerRow || providerRow.enabled === 0) throw new ModelRouteGoneError(providerId);
  let resolution = null;
  try {
    resolution = await readApi('modelRegistryResolution', { input: String(model || ''), explicitProvider: providerRow.type });
  } catch { /* expected: a missing legacy registry table or worker error leaves candidates empty, which throws ModelRouteGoneError below — never silent coercion for a pin */ }
  const candidates = resolution?.exact ? [resolution.exact] : (resolution?.rows || []);
  const row = candidates.find((candidate) => candidate.provider_id === providerId) || null;
  if (!row) throw new ModelRouteGoneError(providerId);
  return _registryRouteFromRow(row, model, providerRow.type);
}

// resolveModelSelection's rows.length===1
// and rows.length>1 branches each compiled the SAME route-group attach
// sequence (stamp routeGroup/routeGroupRows, compile, fold the compiled
// header/executor onto the route) against two different "which row decides
// the gateway kind" inputs -- one row vs. the preferred row of many. One
// helper, one behaviour, instead of two copies drifting apart.
function _attachRouteGroupToRoute(route, { routeGroup, routeGroupRows, gatewayRow }) {
  route.routeGroup = routeGroup;
  route.routeGroupRows = routeGroupRows;
  const { compileRouteGroup } = require('./llm/route-groups');
  const gatewayKind = isPortkeyIntegrationRow(gatewayRow)
    ? 'portkey'
    : (String(gatewayRow.type || gatewayRow.provider_type || '').toLowerCase() === 'openrouter' ? 'openrouter' : 'none');
  const compiled = compileRouteGroup(routeGroup, { gatewayKind, rows: routeGroupRows });
  route.routeGroupGatewayKind = gatewayKind;
  if (compiled.header && Object.keys(compiled.header).length) {
    route.providerConfig = { ...(route.providerConfig || {}) };
    const customHeaders = { ...(route.providerConfig.customHeaders || {}) };
    delete customHeaders['x-portkey-provider'];
    delete customHeaders['x-portkey-virtual-key'];
    Object.assign(customHeaders, compiled.header);
    route.providerConfig.customHeaders = customHeaders;
  } else if (compiled.executor) {
    route.routeGroupExecutor = true;
  }
  return route;
}

async function resolveModelSelection(model, providerOrOpts) {
  const opts = (providerOrOpts && typeof providerOrOpts === 'object')
    ? providerOrOpts
    : { explicitProvider: providerOrOpts };
  const explicitProvider = opts.explicitProvider || null;
  const registryId = opts.registryId || null;
  const providerId = opts.providerId || null;
  if (registryId || providerId) {
    return _resolvePinnedModelRoute(model, { registryId, providerId });
  }
  if (!model) {
    return {
      input: model,
      model: null,
      provider: explicitProvider || null,
      providerConfig: explicitProvider ? getProviderRuntimeConfig(explicitProvider) : null,
      registryId: null,
    };
  }

  const input = String(model);
  try {
    const resolution = await readApi('modelRegistryResolution', { input, explicitProvider });
    const exact = resolution?.exact || null;
    if (exact) {
      return _registryRouteFromRow(exact, input, explicitProvider);
    }

    const rows = resolution?.rows || [];

    // Identity: an identity-keyed generated group's
    // targets carry DIFFERENT raw spellings on DIFFERENT provider types
    // (that is the whole point: two spellings of one model join
    // ONE group) -- so a query scoped to one explicit provider type almost
    // always surfaces exactly ONE candidate row here, even though the
    // group has >=2 targets. Without this branch that single row would
    // fall straight into the plain single-row return below and
    // resolution.routeGroup (already correctly computed by
    // api-read-operations.js's routeGroupFor call) would simply never be
    // read -- the exact same "computed correctly but never surfaced"
    // Failure shape the review caught at the DB layer, one level
    // up the call stack. Mirrors the rows.length > 1 branch below; the
    // `defaultRegistryId` pin only applies when >1 candidate exists to pin
    // among, so it has no analogue here.
    if (rows.length === 1 && resolution?.routeGroup) {
      const row = rows[0];
      const route = _registryRouteFromRow(row, input, explicitProvider);
      const routeGroupRows = { [row.provider_id]: row };
      return _attachRouteGroupToRoute(route, { routeGroup: resolution.routeGroup, routeGroupRows, gatewayRow: row });
    }

    if (rows.length === 1) {
      const row = rows[0];
      if (explicitProvider) {
        const compatibleModel = resolveCompatibleModel(row.model_id, explicitProvider);
        if (compatibleModel !== row.model_id) {
          const wireModel = wireModelId(compatibleModel);
          return {
            input,
            model: wireModel,
            // Non-null only when compatibleModel carried an alias/date
            // suffix (e.g. `@default`) that wireModelId stripped before
            // it reached the wire — mirrors _registryRouteFromRow.
            wireModelSource: compatibleModel === wireModel ? null : compatibleModel,
            provider: explicitProvider,
            providerConfig: null,
            registryId: null,
            coercedFrom: row.model_id,
            detectedProvider: row.provider_type || detectProviderForModel(row.model_id) || null,
          };
        }
      }
      return _registryRouteFromRow(row, input, explicitProvider);
    }

    if (rows.length > 1) {
      const defaultRegistryId = resolution?.defaultRegistryId || '';
      const defaultRow = defaultRegistryId ? rows.find((row) => row.id === defaultRegistryId) : null;
      if (defaultRow) return _registryRouteFromRow(defaultRow, input, explicitProvider);
      // A bare model with an enabled route group -> the group IS
      // the route. api-read-operations.js already skipped the ranker for
      // this case and picked the group's first target as
      // preferredRegistryId.
      if (resolution?.routeGroup) {
        const preferredRow = rows.find(row => row.id === resolution.preferredRegistryId) || rows[0];
        const route = _registryRouteFromRow(preferredRow, input, explicitProvider);
        // Keyed by provider_id (the target's
        // provider_row_id), not the registry row's own id — `rows` here are
        // model_registry rows joined to model_providers, so `row.id` is a
        // REGISTRY id while a target references the PROVIDER row.
        const routeGroupRows = Object.fromEntries(rows.map((row) => [row.provider_id, row]));
        // Compile now (inside the shared helper) so the request
        // assembled from this route never carries the row-level
        // x-portkey-provider header alongside an x-portkey-config for the
        // group; the helper's header branch also strips any leftover
        // virtual-key header for the same reason.
        return _attachRouteGroupToRoute(route, { routeGroup: resolution.routeGroup, routeGroupRows, gatewayRow: preferredRow });
      }
      const preferredRow = resolution?.preferredRegistryId
        ? rows.find(row => row.id === resolution.preferredRegistryId)
        : null;
      if (preferredRow) return _registryRouteFromRow(preferredRow, input, explicitProvider);
      return _ambiguousModelRoute(input, rows, explicitProvider);
    }
  } catch (error) { if (String(error?.code || '').startsWith('MEMDA_QUERY_')) throw error; /* expected: an absent legacy registry table falls through to name-based provider detection below, and the returned route carries registryId:null */ }

  const raw = canonicalSessionModelId(input, explicitProvider || detectProviderForModel(input) || '');
  const detectedProvider = detectProviderForModel(raw);
  if (explicitProvider) {
    // The whole branch lives in llm/identity-route-fallback.js.
    return explicitProviderRoute({
      input, raw, explicitProvider, detectedProvider,
      clientOverride: _clientOverride, getProviderRuntimeConfig, resolveCompatibleModel,
      routeFromRow: _registryRouteFromRow,
    });
  }

  return {
    input,
    model: raw,
    provider: detectedProvider || null,
    providerConfig: detectedProvider ? getProviderRuntimeConfig(detectedProvider) : null,
    registryId: null,
  };
}

function _commandBrainFacade() {
  return {
    getSession: (id) => readBrain('getSession', [id]),
    listChatMessages: (options) => readBrain('listChatMessages', [options]),
    getConversationProjection: (id, options) => readBrain('getConversationProjection', [id, options]),
    appendConversationContextGeneration: (value) => writeBrain('appendConversationContextGeneration', [value]),
    upsertSession: (value) => writeBrain('upsertSession', [value]),
  };
}

function chatPreparationServices() {
  return {
    ASSISTANT_SAFE_ALLOW_TOOLS, AbortSignal, LOCAL_TOOL_DEFINITIONS: listLocalToolDefinitions(), _clientOverride,
    _createChatProvider, _formatCurrentLocationReply, _formatMissingCurrentLocationReply,
    _formatMissingSkillReply, _formatSkillResolutionFailureReply,
    _formatWeatherRuntimeFailureReply, _hasExplicitWeatherLocation,
    _isExplicitCalendarRequest, _locationSourceLabel, _missingRequestedSkills,
    _requestedSkillProgressEvents, _resolveChatPromptCapabilities, _runtimeLocationPart,
    _weatherToolCallPart, _weatherToolResultPart, answerWeatherFromRuntimeLocation,
    buildArtifactContext, buildArtifactInstruction, buildCodeReviewContextBlock,
    buildConversationFramePrompt, buildConversationRuntime, buildResponseLanguagePolicy,
    chat, checkPermission, classifyAuthInteractiveError, createMemdaToolRegistry,
    ctmContextClient, ctmOperationalContext, errorSink, execFileAsync,
    executeChatToolPhase, executeLocalTool, formatCodingProgress, fsp,
    getCodingDefaultCwd, getCodingOrchestrator, getDefaultClient,
    getDefaultModelForProvider, getDefaultProviderType, getProviderRuntimeConfig,
    hasUsableRuntimeWeatherLocation, isCodeReviewRequest, isCurrentLocationQuestion,
    isExternalActionTool, isUsableCodeReviewSnapshot, isWeatherQuestion,
    mergeRuntimeToolContext, normalizeContextMessagesForChat, normalizeToolCall,
    path, readApi, readBrain, resolveCompatibleModel, resolveContextWindow, resolveContextWindowWithSource,
    resolveLocationForMessage, resolveProjectPath, resolveReasoningOptions,
    reviewExternalAction, reviewExternalActionGateway, rowToChatMessage,
    runtimeToolContext, sanitizeQuery, shouldUseLocationForMessage, slackMcp,
    unavailableProviderError, withProviderMessageGuard, withStablePromptCacheSession,
    writeBrain,
  };
}

async function chatUnaccounted(message, opts = {}) {
  const chatStartTime = Date.now();
  await _refreshRoutingPolicySnapshot();
  const timings = {
    promptBuildMs: 0,
    gitContextMs: 0,
    modelMs: 0,
    toolMs: 0,
    repairMs: 0,
    persistMs: 0,
    turns: 0,
    codeReviewMode: 'normal',
    reasoning: null,
  };
  const runState = createChatRunState();

  // ── Slash Command Intercept ──
  // Inspired by OpenCode Command service (packages/opencode/src/command/index.ts)
  // Check if the message is a slash command before normal LLM processing.
  if (message && typeof message === 'string' && message.trim().startsWith('/')) {
    try {
      const registry = _getCommandRegistry();

      const result = await registry.execute(message, {
        cwd: opts.cwd || process.cwd(),
        brain: _commandBrainFacade(),
        session_id: opts.session_id,
      });
      if (result.handled) {
        return {
          reply: result.reply || `Command /${result.command} executed.`,
          model: 'system', provider: 'command', latencyMs: Date.now() - chatStartTime,
          tokens: { input: 0, output: 0 }, cost: 0, toolCalls: [],
          command: result.command,
        };
      }
      // If not handled (unknown command), fall through to normal chat
    } catch (e) {
      console.warn('[chat] Command registry error:', e.message);
      // Fall through to normal chat on error
    }
  }

  // Provider availability check — before any LLM call
  // Only gate when providers have been explicitly registered but are all unhealthy.
  // When no providers are registered yet (size === 0), skip the gate to preserve
  // backward compatibility (the LLM client will use its own env-based config).
  const { default: providerAvailability } = require('./llm/provider-availability');

  // Detect user signals from follow-up messages (retroactive quality scoring)
  try {
    const lastMeta = await readBrain('getKv', ['last_response_meta']);
    if (lastMeta) {
      const meta = JSON.parse(lastMeta);
      if (Date.now() - meta.timestamp < 1800000) { // 30 min window
        const { detectSignal } = require('./evaluation/user-signals');
        const signal = detectSignal(message, meta.originalMessage);
        if (signal && meta.model) {
          // Apply signal retroactively — insert a signal evaluation record
          const currentScore = meta.qualityScore || 0.7;
          const adjustedScore = Math.max(0, Math.min(1, currentScore + signal.impact));
          await writeBrain('insertModelEvaluation', [{
            modelRegistryId: meta.model,
            taskType: meta.taskType || 'chat',
            qualityScore: adjustedScore,
            latencyMs: 0, inputTokens: 0, outputTokens: 0, costEstimate: 0,
            wasSelected: false, quorumId: `signal:${signal.type}`,
          }]);
        }
      }
    }
  } catch (error) { errorSink.report('chat', 'user-signal-evaluation', error); }

  // Configure permission checker with CTM connection if available (shared resolver;
  // MEMDA_CTM_API=0 disables the bridge and an explicit base URL still wins).
  configurePermissions({ ctmUrl: ctmContextClient.resolveApiBaseUrl(process.env) || null, ctmToken: process.env.CTM_TOKEN });

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalReasoningTokens = 0;
  let lastChatUsage = null; // most recent turn's usage → context-window occupancy
  runState.usedModel = null;
  runState.usedProvider = null;
  const allToolCalls = [];
  const channel = opts.channel || 'ctm';
  const memdaRuntimeProfile = resolveMemdaRuntimeProfile({ ...opts, channel });
  const agentRunContext = memdaRuntimeProfile.context;
  emitAgentRunContextWarnings({ ...agentRunContext, warnings: memdaRuntimeProfile.warnings }, { telemetry: _telemetry });
  const memdaCodingMode = isCodingAgentContext(agentRunContext);
  const interactiveChatPermissions = !opts.headless && channel === 'ctm';
  // The PermissionService is the one permission authority, unconditionally —
  // the flag that could null it out is deleted.
  const chatPermissionService = new PermissionService({
    events: new EventEmitter(),
    timeoutMs: interactiveChatPermissions ? WAIT_FOR_REPLY : 0,
    headlessPolicy: opts.headlessPermissionPolicy || 'reject',
    permissionProfile: memdaRuntimeProfile.permissionProfile,
  });

  function noteUsageTotals(usage) {
    if (!usage) return;
    totalInputTokens += usage.input || usage.input_tokens || 0;
    totalOutputTokens += usage.output || usage.output_tokens || 0;
    totalCacheReadTokens += usage.cacheRead || usage.cache_read_input_tokens || usage.cached_input_tokens || 0;
    totalCacheWriteTokens += usage.cacheWrite || usage.cache_creation_input_tokens || 0;
    totalReasoningTokens += usage.reasoning || usage.reasoning_output_tokens || 0;
    lastChatUsage = usage;
    onProgress({
      type: 'runtime.cache',
      ...cacheMetricsFromUsage(usage),
      provider: runState.usedProvider || targetProviderType || null,
      model: runState.usedModel || runState.selectedModel || null,
    });
  }

  // Scorecard-aware model selection (computed once per chat, used by all turns)
  // A session chip pin (registryId/providerId) forces the explicit
  // branch even with no typed model string, same as an opts.model pin.
  const modelSelectionOpts = { explicitProvider: opts.provider, registryId: opts.registryId, providerId: opts.providerId };
  const explicitModelSelection = (opts.model || opts.registryId || opts.providerId)
    ? await resolveModelSelection(opts.model, modelSelectionOpts)
    : null;
  const modelSelection = explicitModelSelection
    ? { model: explicitModelSelection.model, modelTier: 'balanced', scorecardUsed: false }
    : await selectModelForMessage(message, opts.taskType);
  runState.selectedModel = modelSelection.model;
  const selectedRoute = explicitModelSelection || await resolveModelSelection(runState.selectedModel, modelSelectionOpts);
  if (selectedRoute.ambiguous) {
    const choices = (selectedRoute.candidates || [])
      .map((candidate) => `${candidate.registryId} (${candidate.label})`)
      .join(', ');
    throw new Error(`Ambiguous model route for "${selectedRoute.input}". Choose a specific model route: ${choices}`);
  }
  if (selectedRoute.model) {
    // Registry routes own the executable model id. The picker may pass an alias
    // or display id, but provider calls must use the route's wire model —
    // _registryRouteFromRow already ran it through wireModelId, so any
    // alias/date suffix on the registry row (e.g. `@default`) is stripped
    // before it ever reaches a provider.
    runState.selectedModel = selectedRoute.model;
  }
  const effectiveCwd = opts.cwd || opts.context?.cwd || opts.context?.projectPath || null;

  // Log routing decision via
  // recovery-logger so operators can answer "why did this call use
  // model X?" + "what did it cost?" without ssh+grep.
  try {
    const { ROUTING_REASONS, buildRoutingDecision } = require('./skills/routing-reason-codes');
    let reason = ROUTING_REASONS.AUTO_TIER;
    if (opts.model && !_allowChatProviderFallback(opts)) reason = ROUTING_REASONS.PINNED;
    else if (modelSelection.scorecardUsed) reason = ROUTING_REASONS.AUTO_SCORECARD;
    const recoveryLogger = require('./lib/recovery-logger');
    if (recoveryLogger && typeof recoveryLogger.info === 'function') {
      recoveryLogger.info('chat-router', 'model_selected', buildRoutingDecision({
        model: runState.selectedModel,
        provider: selectedRoute.provider || opts.provider || null,
        reason,
        attempt: 1,
      }));
    }
  } catch { /* expected: recovery-log routing decision — the recovery logger is a diagnostic side-channel and must never abort the chat turn; the same selection is already carried by selectedRoute/selectedModel for this turn */ }

  // Build dynamic system prompt — selects relevant context based on the user's message
  // Async: computes query embedding for hybrid search (lexical + vector RRF)
  // Classify intent ONCE — drives prompt assembly, tool filtering, and adaptive limits
  const { classifyTopics, classifyIntent } = require('./context/topic-matcher');
  const routingMessage = String(opts.routingMessage || opts.originalMessage || message || '');
  const queryTopics = classifyTopics(routingMessage);
  const codingActionRequested = _isChatCodingActionRequest(routingMessage, queryTopics);
  const intent = codingActionRequested ? 'direct_action' : classifyIntent(queryTopics);
  const codingConversationContinuation = memdaCodingMode && !codingActionRequested;
  const finalizationOptions = { ...opts, codingActionRequested };

  // Conversation collapse policy.
  // 'main' (default) keeps the historical 'default' bucket;
  // 'per-source' uses opts.source to derive `source:<id>` so different
  // channels stop bleeding context into each other.
  const { resolveSessionId } = require('./dispatch/collapse-policy');
  const collapsePolicy = process.env.MEMDA_CONVERSATION_COLLAPSE
    || await readBrain('getKv', ['memda_conversation_collapse']).catch(() => { /* expected: getKv('memda_conversation_collapse') read — a brain read failure resolves to null and resolveSessionId applies the 'main' default collapse policy */ return null; });
  const sessionId = resolveSessionId({
    source: opts.source || channel || 'chat',
    sessionIdHint: opts.session_id,
    fallback: 'default',
    policy: collapsePolicy,
  });
  try {
    await writeBrain('captureWorkflowFollowUpSignal', [{ sessionId, text: message }]);
  } catch (err) {
    console.warn('[chat] Workflow follow-up signal capture skipped:', err.message);
  }
  const existingSession = await readBrain('getSession', [sessionId]);
  const sessionRecorder = createSessionRecorder({
    sessionId,
    channel,
    cwd: effectiveCwd || opts.cwd || process.cwd(),
    metadata: {
      taskType: opts.taskType || 'chat',
      source: opts.source || channel || 'chat',
      model: runState.selectedModel,
      provider: selectedRoute.provider || opts.provider || null,
      runtimeProfile: memdaRuntimeProfile.profileId,
      permissionProfile: memdaRuntimeProfile.permissionProfile,
    },
  });
  const recordSessionMessage = (role, content, extra) => {
    try {
      return sessionRecorder.appendMessage(role, content, extra);
    } catch (err) {
      console.error('[chat] Failed to append session message:', err.message);
      return null;
    }
  };
  // route_group_id/served_target_index/served_provider_id — metadata
  // JSON keys only, no schema change. Attribution is best-effort: a response
  // with no attributable header (or an executor route that never surfaced
  // one) records the group id with a null target/provider rather than
  // fabricating one.
  const routeGroupAttribution = (response) => {
    if (!selectedRoute?.routeGroup) return null;
    try {
      const { attributionFromResponse } = require('./llm/route-groups');
      const kind = selectedRoute.routeGroupGatewayKind || 'none';
      const headers = response?.headers || runState._routeGroupResponseHeaders;
      const responseWithHeaders = headers && !response?.headers ? { ...response, headers } : response;
      return attributionFromResponse(kind, responseWithHeaders, selectedRoute.routeGroup, selectedRoute.routeGroupRows || {});
    } catch { return null; /* expected: attribution is a ledger enrichment, never a ledger-write blocker */ }
  };
  const routeGroupLedgerMetadata = (attribution) => {
    if (!selectedRoute?.routeGroup) return {};
    attribution = attribution || { servedTargetIndex: null, servedProviderId: null };
    return {
      route_group_id: selectedRoute.routeGroup.id,
      served_target_index: attribution.servedTargetIndex,
      served_provider_id: attribution.servedProviderId,
    };
  };
  const recordUsageLedger = async (response, feature, extra = {}) => {
    if (!response?.usage) return null;
    try {
      const raw = response.raw && typeof response.raw === 'object' ? response.raw : {};
      // Route wins over the adapter's literal: the resolved route row
      // is the truth for what will be billed/attributed, not the adapter
      // that happened to serve the response (e.g. a Portkey gateway target
      // that answered on behalf of a different provider type).
      const providerType = selectedRoute?.provider
        || response.provider || extra.provider || runState.usedProvider || targetProviderType || null;
      const modelId = response.model || extra.model || runState.selectedModel || null;
      const routeProvider = selectedRoute?.provider || null;
      const routeModel = selectedRoute?.model || null;
      const routeMatches = !!selectedRoute
        && (!providerType || !routeProvider || String(providerType).toLowerCase() === String(routeProvider).toLowerCase())
        && (!modelId || !routeModel || String(modelId).toLowerCase() === String(routeModel).toLowerCase());
      const requestId = response.requestId
        || response.responseId
        || response.id
        || raw.id
        || raw.response_id
        || raw.request_id
        || null;
      const routeGroupAttr = routeGroupAttribution(response);
      return await writeBrain('recordModelUsage', [{
        source: 'memda.chat',
        feature,
        sessionId,
        providerType,
        providerId: routeGroupAttr?.servedProviderId || selectedRoute?.providerId || extra.providerId || null,
        modelId,
        modelRegistryId: extra.modelRegistryId || (routeMatches ? selectedRoute.registryId : null) || null,
        gatewayType: extra.gatewayType || (routeMatches ? selectedRoute.gatewayType : null) || null,
        routeLabel: extra.routeLabel || (routeMatches ? selectedRoute.routeLabel : null) || null,
        requestId,
        usage: response.usage,
        latencyMs: response.latencyMs,
        stopReason: response.stopReason || null,
        workflowId: opts.workflowId || null,
        workflowRunId: opts.workflowRunId || null,
        workflowNodeId: opts.workflowNodeId || null,
        reasoningEffort: response?.reasoningEffortApplied ?? (opts.reasoningEffort || null),
        provenance: runState._conversationTurn ? {
          originTurnId: runState._conversationTurn.id,
          sourceMessageId: runState._userMessageId || opts.clientMessageId || '',
          contentGeneration: runState._contextGeneration,
        } : undefined,
        metadata: {
          channel,
          taskType: opts.taskType || 'chat',
          turn: extra.turn ?? null,
          fallback: !!extra.fallback,
          repair: extra.repair || null,
          runtimeProfile: memdaRuntimeProfile.profileId,
          reasoningDegraded: response?.reasoningDegraded || null,
          ...routeGroupLedgerMetadata(routeGroupAttr),
        },
      }]);
    } catch (err) {
      console.warn('[chat] Failed to record model usage ledger:', err.message);
      return null;
    }
  };
  const progressSink = opts.onProgress || (() => {});
  const runtimeLedgerEventTypes = new Set([
    'model_selected',
    'provider_fallback',
    'runtime.cache',
  ]);
  let runtimeLedgerWarningLogged = false;
  const appendRuntimeProgressEvent = (event = {}) => {
    try {
      if (!require('./lib/diagnostics-flags').runtimeEventLedgerEnabled()) return;
    } catch { return; }
    if (!event || typeof event !== 'object') return;
    const eventType = String(event.type || event.event_type || '').trim();
    if (!runtimeLedgerEventTypes.has(eventType)) return;
    writeBrain('appendRuntimeEvent', [{
      source: 'memda.chat',
      event_type: eventType,
      session_id: sessionId,
      channel,
      turn_id: opts.clientMessageId || opts.messageId || null,
      status: event.status || event.state || null,
      duration_ms: event.duration_ms ?? event.durationMs ?? event.elapsedMs ?? null,
    }]).catch((err) => {
      if (runtimeLedgerWarningLogged) return;
      runtimeLedgerWarningLogged = true;
      console.warn('[chat] Failed to append runtime event ledger:', err.message);
    });
  };
  const onProgress = (event) => {
    try { sessionRecorder.appendProgress(event); } catch (err) {
      console.error('[chat] Failed to append session progress:', err.message);
    }
    appendRuntimeProgressEvent(event);
    return progressSink(event);
  };
  const emitActiveModelProgress = (meta = {}) => {
    const providerType = meta.provider || meta.providerType || runState.usedProvider || selectedRoute.provider || opts.provider || null;
    const modelId = meta.model || runState.selectedModel || null;
    if (!providerType && !modelId && !meta.routeLabel) return;
    onProgress({
      type: meta.type || 'model_selected',
      provider: providerType,
      model: modelId,
      providerId: meta.providerId || null,
      modelRegistryId: meta.modelRegistryId || meta.registryId || null,
      routeLabel: meta.routeLabel || null,
      reason: meta.reason || null,
      fallback: !!meta.fallback,
      attempt: meta.attempt || null,
      fromProvider: meta.fromProvider || null,
      fromModel: meta.fromModel || null,
      source: meta.source || 'memda.chat',
    });
  };
  const recordSessionFrame = (frame, extra = {}) => {
    try {
      return typeof sessionRecorder.appendFrame === 'function'
        ? sessionRecorder.appendFrame(frame, extra)
        : sessionRecorder.appendProgress({ type: 'conversation_frame', frame, ...(extra || {}) });
    } catch (err) {
      console.error('[chat] Failed to append conversation frame:', err.message);
      return null;
    }
  };
  const returnSystemReply = async (text, meta = {}) => {
    const persistStart = Date.now();
    // Branch-tree identity for system replies too, so a guard/error turn is a normal
    // user→assistant edge (no orphan/duplicate node): honor the client id + parent.
    let sysUserMessageId = null;
    let sysUserParentUuid = null;
    if (!opts._fallbackRetry) {
      const { randomUUID: uuidv4 } = require('node:crypto');
      if (Array.isArray(opts.attachments) && opts.attachments.length > 0) {
        sysUserMessageId = opts.clientMessageId || uuidv4();
        const storage = require('./chat/attachment-storage');
        const persisted = await storage.persistAttachments(sysUserMessageId, opts.attachments);
        const saved = await writeBrain('insertChatMessage', [{
          id: sysUserMessageId,
          role: 'user',
          content: message,
          channel,
          session_id: sessionId,
          parent_uuid: opts.parentUuid,
          attachments: persisted,
        }]);
        sysUserParentUuid = saved.parent_uuid;
        recordSessionMessage('user', message, { dbMessageId: sysUserMessageId, attachments: persisted });
      } else {
        const saved = await writeBrain('insertChatMessage', [{
          id: opts.clientMessageId || uuidv4(),
          role: 'user', content: message, channel, session_id: sessionId,
          parent_uuid: opts.parentUuid,
        }]);
        sysUserMessageId = saved.id;
        sysUserParentUuid = saved.parent_uuid;
        recordSessionMessage('user', message);
      }
    }
    const assistantMessage = await writeBrain('insertChatMessage', [{
      role: 'assistant', content: text, channel, session_id: sessionId,
      parent_uuid: sysUserMessageId || undefined,
      model_id: meta.model || null,
      model_provider: meta.provider || null,
    }]);
    const parts = [];
    if (Array.isArray(meta.parts)) {
      for (let i = 0; i < meta.parts.length; i++) {
        const part = meta.parts[i] || {};
        const partIdentity = {
          session_id: part.session_id || sessionId,
          message_id: part.message_id || assistantMessage.id,
          parent_message_id: part.parent_message_id || sysUserMessageId || null,
          role: part.role || 'assistant',
        };
        if (!['assistant_progress_summary', 'assistant_context_summary'].includes(part.part_type)) {
          parts.push({ ...part, ...partIdentity, ordinal: i, ephemeral: true });
          continue;
        }
        try {
          const saved = await writeBrain('insertChatMessagePart', [{
            ...part,
            ...partIdentity,
            turn_id: part.turn_id || sysUserMessageId || assistantMessage.id,
            ordinal: Number.isInteger(part.ordinal) ? part.ordinal : i,
          }]);
          parts.push({
            ...part,
            ...partIdentity,
            id: saved.id,
            ordinal: saved.ordinal,
          });
        } catch (err) {
          console.error('[chat] Failed to persist chat message part:', err.message);
        }
      }
    }
    recordSessionMessage('assistant', text, {
      dbMessageId: assistantMessage.id,
      provider: meta.provider || 'system',
      model: meta.model || 'system',
      final: true,
    });
    await writeBrain('upsertSession', [{
      id: sessionId,
      channel,
      summary: text.slice(0, 500),
      turn_count: 1,
      token_estimate: estimateTokens(text),
    }]);
    timings.persistMs += Date.now() - persistStart;
    await sessionRecorder.flush();
    return {
      reply: text,
      model: meta.model || 'system',
      provider: meta.provider || 'system',
      messageId: assistantMessage?.id || null,
      userMessageId: sysUserMessageId,
      userParentUuid: sysUserParentUuid,
      parts,
      latencyMs: Date.now() - chatStartTime,
      tokens: { input: 0, output: 0 },
      cost: 0,
      toolCalls: parts
        .filter((part) => part.part_type === 'tool_call' || part.part_type === 'tool_result')
        .map((part) => ({
          id: part.id,
          name: part.tool_name || part.part_type,
          status: part.status || '',
          summary: part.summary || part.title || '',
        })),
      errorType: meta.reason || undefined,
    };
  };

  const approvedExternalActions = await _executeApprovedExternalActions({
    approvals: opts.externalActionApprovals,
    userMessage: routingMessage || message,
    sessionId,
    onProgress,
    senders: opts.externalActionSenders,
  });
  if (approvedExternalActions) {
    return returnSystemReply(approvedExternalActions.reply, {
      provider: 'memda',
      model: 'external-action-controller',
      reason: 'external_action_approved',
    });
  }

  const preparation = await prepareChatRunPhase({
    ...chatPreparationServices(),
    channel,
    codingActionRequested,
    codingConversationContinuation,
    effectiveCwd,
    emitActiveModelProgress,
    existingSession,
    intent,
    interactiveChatPermissions,
    message,
    onProgress,
    opts,
    providerAvailability,
    queryTopics,
    recordSessionFrame,
    returnSystemReply,
    routingMessage,
    runState,
    selectedRoute,
    sessionId,
    timings,
    memdaCodingMode,
    memdaRuntimeProfile,
  });
  if (preparation.earlyResult) return preparation.earlyResult;
  const {
    requestedSkillEvents, workflowSuggestion, artifactContext, conversationRuntime,
    codeReviewContextBlock, currentLocationSummary, systemPrompt, cacheStableSystem, targetProviderType,
    chatContextWindow, chatContextWindowSource, primaryProviderErrorContext, codeReviewFastPath,
    resolveCurrentReasoningOptions, MAX_TURN_TIMEOUT_MS, resetTurnTimeout,
    providerSignalForStep, chatToolRegistry, chatToolContextBase, filterToolsForIntent,
    TASK_CHANNEL_EXCLUDE,
  } = preparation;
  // ── Attachment handling (image+pdf, Anthropic+OpenAI) ──
  // opts.attachments is the validated/parsed array from the chat-api
  // endpoint. Build provider-shaped content blocks here; persist binaries
  // to disk under the new message id; store JSON descriptors in the
  // chat_messages.attachments column.
  runState._attachmentBlocks = null;
  runState._userMessageId = null;
  runState._userParentUuid = null;
  runState._conversationTurn = null;
  runState._retryTurn = null;
  runState._editTurn = null;
  runState._attemptContextMessages = [];
  runState._attemptCountBefore = 0;
  runState._contextGeneration = 1;
  const _hasAttachments = Array.isArray(opts.attachments) && opts.attachments.length > 0;
  if (_hasAttachments) {
    runState._attachmentBlocks = buildAttachmentBlocks(runState.provider.type, opts.attachments);
  }

  try {
    const conversationPreparation = await prepareConversationTurnPhase({
      _buildWeatherLocationClarification,
      _chatHistoryLimit,
      _hasAttachments,
      _needsWeatherLocationClarification,
      buildProviderMessagesForChat,
      buildTurnContext,
      channel,
      chatContextWindow,
      chatContextWindowSource,
      chatStartTime,
      conversationSourcePayloadHash,
      currentLocationSummary,
      estimateTokens,
      intent,
      message,
      onProgress,
      opts,
      queryTopics,
      readBrain,
      recordSessionMessage,
      registerConversationTurn,
      routingMessage,
      rowToChatMessage,
      runState,
      sessionId,
      sessionRecorder,
      targetProviderType,
      timings,
      writeBrain,
    });
    if (conversationPreparation.earlyResult) return conversationPreparation.earlyResult;
    const { messages } = conversationPreparation;
    const { initialHistoryMessageCount, attemptedRoutes, hasPrematureToolControlText, resetFinalizationTimeout } = await runChatProviderLoopPhase({
      MAX_TURN_TIMEOUT_MS,
      RuntimeToolExecutor,
      TASK_CHANNEL_EXCLUDE,
      _allowChatProviderFallback,
      _allowCrossProviderFallbackForTurn,
      _buildCodingActionContinuationNudge,
      _cancelledError,
      _chatCircuitOpenError,
      _chatProviderModelCircuit,
      _clientOverride,
      _createChatProvider,
      _compactToolInputForHistory,
      _formatInvalidToolCallNotice,
      _isProviderTimeout,
      _isUserCancellation,
      _listChatFallbackRows,
      _listChatProviderFallbacks,
      _missingRequiredToolFields,
      _postToolFinalizationFailureReply,
      _postToolSummaryFailureReply,
      _postToolTimeoutReply,
      _progressToolResultPayload,
      _providerConfigFromRegistryRow,
      _providerRuntimeType,
      _recordChatCircuitRoutingNotice,
      _telemetry,
      allToolCalls,
      analyzeLocalPreviewClaims,
      buildLocalPreviewVerificationNudge,
      buildRuntimePromptManifest,
      cacheStableSystem,
      channel,
      chatContextWindow,
      chatContextWindowSource,
      chatPermissionService,
      chatToolContextBase,
      chatToolRegistry,
      codeReviewFastPath,
      codingActionRequested,
      compactMessages,
      compactToolResult,
      decorateProviderError,
      effectiveCwd,
      emitActiveModelProgress,
      errorSink,
      estimateMessagesTokens,
      estimateTokens,
      executeRuntimeTool,
      extractTextToolCalls,
      filterToolsForIntent,
      finalizationOptions,
      getDefaultProviderType,
      getRuntimeToolDefinitions,
      intent,
      interactiveChatPermissions,
      lastChatUsage,
      looksLikePrematureToolFollowupReply,
      mergeRuntimeToolContext,
      message,
      messages,
      normalizeToolCall,
      normalizeToolCallEvidence,
      noteUsageTotals,
      onProgress,
      opts,
      primaryProviderErrorContext,
      providerAvailability,
      providerSignalForStep,
      queryTopics,
      recordSessionMessage,
      recordUsageLedger,
      resetTurnTimeout,
      resolveCurrentReasoningOptions,
      routingMessage,
      runChatTurnWithEngine,
      runState,
      runStepPhase,
      selectedRoute,
      sessionId,
      shouldCompact,
      systemPrompt,
      targetProviderType,
      timings,
      memdaCodingMode,
      memdaRuntimeProfile,
      warnOnTextToolCallFormatMismatch,
      withProviderMessageGuard,
      withStablePromptCacheSession,
      writeBrain,
    });
    const { text, selfCritiqueOutcome } = await repairChatRunPhase({
      _cancelledError,
      _isEmptyOrGarbage,
      _isUserCancellation,
      _postToolFinalizationFailureReply,
      _postToolSummaryFailureReply,
      _sanitizeProtocolFinalText,
      _tryEvidenceOnlyFinalization,
      _tryProviderFinalizationFallback,
      allToolCalls,
      analyzeLocalPreviewClaims,
      artifactContext,
      attemptedRoutes,
      buildArtifactRepairPrompt,
      buildFrameRepairPrompt,
      buildLanguageRepairPrompt,
      buildUnsupportedLocalPreviewReply,
      codeReviewContextBlock,
      conversationRuntime,
      decorateProviderError,
      detectResponseLanguageMismatch,
      errorSink,
      estimateTokens,
      extractTextToolCalls,
      finalizationOptions,
      getDefaultProviderType,
      hasPrematureToolControlText,
      initialHistoryMessageCount,
      looksLikeContradictoryCleanReviewReply,
      looksLikePrematureCodeReviewReply,
      looksLikePrematureToolFollowupReply,
      message,
      messages,
      modelSelection,
      noteUsageTotals,
      onProgress,
      opts,
      primaryProviderErrorContext,
      providerAvailability,
      readApi,
      recordUsageLedger,
      resetFinalizationTimeout,
      resolveCurrentReasoningOptions,
      routingMessage,
      runState,
      systemPrompt,
      targetProviderType,
      timings,
      validateArtifactAnswer,
      validateFrameAnswer,
      writeBrain,
    });
    return finalizeChatRunPhase({
      allToolCalls,
      calculateCost,
      channel,
      chatContextWindow,
      chatContextWindowSource,
      chatStartTime,
      conversationSourcePayloadHash,
      errorSink,
      estimateMessagesTokens,
      lastChatUsage,
      message,
      messages,
      modelSelection,
      opts,
      recordSessionMessage,
      requestedSkillEvents,
      runShadow,
      runState,
      selfCritiqueOutcome,
      sessionId,
      sessionRecorder,
      targetProviderType,
      text,
      timings,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      totalInputTokens,
      totalOutputTokens,
      totalReasoningTokens,
      usageUtil,
      workflowSuggestion,
      workflowSuggestionPart,
      writeBrain,
    });
  } catch (err) {
    const cancelled = _isUserCancellation(opts, err) || err?.code === 'MEMDA_CANCELLED' || err?.message === 'Cancelled';
    if (runState._conversationTurn) {
      try {
        const projected = await readBrain('getConversationProjection', [sessionId, { include_deleted: true }]);
        const ledgerTurn = projected?.turns?.find((turn) => turn.id === runState._conversationTurn.id);
        if ((ledgerTurn?.attempts?.length || 0) <= runState._attemptCountBefore) {
          await writeBrain('appendRunAttempt', [{
            session_id: sessionId,
            turn_id: runState._conversationTurn.id,
            status: cancelled ? 'cancelled' : 'failed',
            provider: runState.usedProvider || targetProviderType || runState.provider.type || null,
            model_id: runState.usedModel || runState.selectedModel || null,
            token_count: estimateMessagesTokens(runState._attemptContextMessages),
            context_window: chatContextWindow,
            context_window_source: chatContextWindowSource,
            context_generation: runState._contextGeneration,
            token_source: 'estimated',
            model_registry_id: runState.usedModel || runState.selectedModel || null,
            head_uuid: runState._userMessageId || null,
            active_path_leaf_count: runState._attemptContextMessages.length,
          }]);
        }
      } catch (ledgerErr) {
        console.error('[chat] Failed to append failed canonical run attempt:', ledgerErr.message);
      }
    }
    if (cancelled) {
      throw _cancelledError();
    }
    try {
      sessionRecorder.appendError(err);
      await sessionRecorder.flush();
    } catch (sessionErr) {
      console.error('[chat] Failed to append session error:', sessionErr.message);
    }
    throw err;
  } finally {
    clearTimeout(runState.timeout);
  }
}

// Allow injecting a custom provider (for testing) — must conform to unified provider interface (.chat())
let _clientOverride = null;
function _setClient(client) { srv.$set('_clientOverride', withUsageAccounting(client)); }

async function chat(message, opts = {}) {
  return withChatUsageContext(message, opts, chatUnaccounted);
}
// @a4-epilogue-begin
srv.$provide({
  get ModelRouteGoneError() { return ModelRouteGoneError; },
  get resolveModelSelection() { return resolveModelSelection; },
  get _clientOverride() { return _clientOverride; }, set _clientOverride(v) { _clientOverride = v; },
  get _setClient() { return _setClient; }, get chat() { return chat; },
}, 'cflff');
}; // @a4-epilogue-end
