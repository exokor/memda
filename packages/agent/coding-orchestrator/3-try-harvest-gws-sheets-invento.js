// @a4-section coding-orchestrator/3-try-harvest-gws-sheets-invento -- moved verbatim from ../coding-orchestrator.js (V lines 2653-3770) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let ArtifactClass, QuestionManager, REPEAT_ASK_REDRIVE_NOTE, RunBudgetController, _isPathSafeRelative,
  _progressEmitter, _truncateFailureDetail, agentRunners, bestEffortTelemetry, boolFlag, buildAgentSystemPrompt,
  buildArtifactManifestFromClassification, buildBlockedToolExecution, buildNoProgressNudge, buildOutputCapNudge,
  buildPlanningExplorationPrompt, callName, captureChangedFilesBaseline, changedFilesSince, codingMaxTokens,
  codingProviderModelCircuit, collectDeclaredArtifactObservations, collectEditedFilePaths,
  collectRunArtifactClassification, compactRepeatedInspectionToolResults, contentToText,
  createActionMemoryPolicyForRun, createApplicabilityTelemetry, createCodingCompactionService,
  createCodingTranscript, createInitialLlmParams, createNoProgressGuard, createSuspensionAwareTimer,
  createUpdateGoalTool, crypto, decideVerificationApplicability, deriveExternalActionLedger, deriveRunOutcome,
  detectProject, detectRepeatAsk, emitAgentRunContextWarnings, emitOllamaTurnTiming, errorSink,
  evaluateStopGate, extractConcreteRequestedArtifactPaths, extractGroundingForCompaction, extractTaskFileHints,
  filterToolsForRuntimeMode, formatTurnBudgetForPrompt, fsp, getActivityLog, getGitDiffForFiles, getLlmClient,
  getLocalTools, getToolsForMode, gitRootFor, hasCapability, hasFailedVerificationAttempt,
  hasVerificationEvidence, isFrontendTask, isGitRepository, isIncompleteToolFreeActionPromise, isInteractiveRun,
  isOutputCapTruncation, isProviderFailureRecoverableByCli, knownFailuresForActionMemory, loadCodingPromptText,
  loadRequestedSkillInstructions, maybeCompactCodingContext, maybePrewarmLocalOllama, normalizeGoalId,
  normalizeToolCallEvidence, ollamaKeepAliveForRun, outputCapRetryLimit, parseObjectiveContract,
  parsePromptCapabilityHints, path, positiveNumber, produceArtifactChecks, providerSupportsToolCalls,
  readKnowledgeSnapshot, readSessionChangedFiles, readSessionPlan, readSessionUserTurns, realpathBestEffort,
  recentShellCommandsForActionMemory, recordCodingProviderFailure, recordKnowledgeSnapshot, recordSessionAnchor,
  recordSessionChangedFiles, recordSessionUserTurn, recordSessionWorkspace, registerPostEditMiddleware,
  renderRuntimePromptEnvelope, resolveAgentTurnBudget, resolveCodingCapabilities, resolveCodingDeadlinePolicy,
  resolveCompactionJournalRepoKey, resolveDeadlineWrapupDelayMs, resolveEditedFilePath,
  resolveMemdaRuntimeProfile, resolveModelId, resolvePromptCapabilities, resolveRunTimeoutMs,
  resolveRuntimeMode, resolveTurnAccounting, routeArtifactCapabilities, runAgentLoop, runCliFallback,
  runCompactionTransaction, runProductionProjectVerification, safeTelemetry, screenshotTrackerHook,
  shouldAutoFallbackToCli, shouldExtendInteractiveBudget, shouldUseStreamProcessor, shutdownPostEditMiddleware,
  stringifyIntent, summarizeFailedTurnForRetry, usageUtil, validateArtifactManifestFiles, writeSessionPlan;
srv.$mirrors({
  ArtifactClass: (v) => { ArtifactClass = v; }, QuestionManager: (v) => { QuestionManager = v; },
  REPEAT_ASK_REDRIVE_NOTE: (v) => { REPEAT_ASK_REDRIVE_NOTE = v; },
  RunBudgetController: (v) => { RunBudgetController = v; },
  _isPathSafeRelative: (v) => { _isPathSafeRelative = v; }, _progressEmitter: (v) => { _progressEmitter = v; },
  _truncateFailureDetail: (v) => { _truncateFailureDetail = v; }, agentRunners: (v) => { agentRunners = v; },
  bestEffortTelemetry: (v) => { bestEffortTelemetry = v; }, boolFlag: (v) => { boolFlag = v; },
  buildAgentSystemPrompt: (v) => { buildAgentSystemPrompt = v; },
  buildArtifactManifestFromClassification: (v) => { buildArtifactManifestFromClassification = v; },
  buildBlockedToolExecution: (v) => { buildBlockedToolExecution = v; },
  buildNoProgressNudge: (v) => { buildNoProgressNudge = v; },
  buildOutputCapNudge: (v) => { buildOutputCapNudge = v; },
  buildPlanningExplorationPrompt: (v) => { buildPlanningExplorationPrompt = v; },
  callName: (v) => { callName = v; }, captureChangedFilesBaseline: (v) => { captureChangedFilesBaseline = v; },
  changedFilesSince: (v) => { changedFilesSince = v; }, codingMaxTokens: (v) => { codingMaxTokens = v; },
  codingProviderModelCircuit: (v) => { codingProviderModelCircuit = v; },
  collectDeclaredArtifactObservations: (v) => { collectDeclaredArtifactObservations = v; },
  collectEditedFilePaths: (v) => { collectEditedFilePaths = v; },
  collectRunArtifactClassification: (v) => { collectRunArtifactClassification = v; },
  compactRepeatedInspectionToolResults: (v) => { compactRepeatedInspectionToolResults = v; },
  contentToText: (v) => { contentToText = v; },
  createActionMemoryPolicyForRun: (v) => { createActionMemoryPolicyForRun = v; },
  createApplicabilityTelemetry: (v) => { createApplicabilityTelemetry = v; },
  createCodingCompactionService: (v) => { createCodingCompactionService = v; },
  createCodingTranscript: (v) => { createCodingTranscript = v; },
  createInitialLlmParams: (v) => { createInitialLlmParams = v; },
  createNoProgressGuard: (v) => { createNoProgressGuard = v; },
  createSuspensionAwareTimer: (v) => { createSuspensionAwareTimer = v; },
  createUpdateGoalTool: (v) => { createUpdateGoalTool = v; }, crypto: (v) => { crypto = v; },
  decideVerificationApplicability: (v) => { decideVerificationApplicability = v; },
  deriveExternalActionLedger: (v) => { deriveExternalActionLedger = v; },
  deriveRunOutcome: (v) => { deriveRunOutcome = v; }, detectProject: (v) => { detectProject = v; },
  detectRepeatAsk: (v) => { detectRepeatAsk = v; },
  emitAgentRunContextWarnings: (v) => { emitAgentRunContextWarnings = v; },
  emitOllamaTurnTiming: (v) => { emitOllamaTurnTiming = v; }, errorSink: (v) => { errorSink = v; },
  evaluateStopGate: (v) => { evaluateStopGate = v; },
  extractConcreteRequestedArtifactPaths: (v) => { extractConcreteRequestedArtifactPaths = v; },
  extractGroundingForCompaction: (v) => { extractGroundingForCompaction = v; },
  extractTaskFileHints: (v) => { extractTaskFileHints = v; },
  filterToolsForRuntimeMode: (v) => { filterToolsForRuntimeMode = v; },
  formatTurnBudgetForPrompt: (v) => { formatTurnBudgetForPrompt = v; }, fsp: (v) => { fsp = v; },
  getActivityLog: (v) => { getActivityLog = v; }, getGitDiffForFiles: (v) => { getGitDiffForFiles = v; },
  getLlmClient: (v) => { getLlmClient = v; }, getLocalTools: (v) => { getLocalTools = v; },
  getToolsForMode: (v) => { getToolsForMode = v; }, gitRootFor: (v) => { gitRootFor = v; },
  hasCapability: (v) => { hasCapability = v; },
  hasFailedVerificationAttempt: (v) => { hasFailedVerificationAttempt = v; },
  hasVerificationEvidence: (v) => { hasVerificationEvidence = v; },
  isFrontendTask: (v) => { isFrontendTask = v; }, isGitRepository: (v) => { isGitRepository = v; },
  isIncompleteToolFreeActionPromise: (v) => { isIncompleteToolFreeActionPromise = v; },
  isInteractiveRun: (v) => { isInteractiveRun = v; },
  isOutputCapTruncation: (v) => { isOutputCapTruncation = v; },
  isProviderFailureRecoverableByCli: (v) => { isProviderFailureRecoverableByCli = v; },
  knownFailuresForActionMemory: (v) => { knownFailuresForActionMemory = v; },
  loadCodingPromptText: (v) => { loadCodingPromptText = v; },
  loadRequestedSkillInstructions: (v) => { loadRequestedSkillInstructions = v; },
  maybeCompactCodingContext: (v) => { maybeCompactCodingContext = v; },
  maybePrewarmLocalOllama: (v) => { maybePrewarmLocalOllama = v; },
  normalizeGoalId: (v) => { normalizeGoalId = v; },
  normalizeToolCallEvidence: (v) => { normalizeToolCallEvidence = v; },
  ollamaKeepAliveForRun: (v) => { ollamaKeepAliveForRun = v; },
  outputCapRetryLimit: (v) => { outputCapRetryLimit = v; },
  parseObjectiveContract: (v) => { parseObjectiveContract = v; },
  parsePromptCapabilityHints: (v) => { parsePromptCapabilityHints = v; }, path: (v) => { path = v; },
  positiveNumber: (v) => { positiveNumber = v; }, produceArtifactChecks: (v) => { produceArtifactChecks = v; },
  providerSupportsToolCalls: (v) => { providerSupportsToolCalls = v; },
  readKnowledgeSnapshot: (v) => { readKnowledgeSnapshot = v; },
  readSessionChangedFiles: (v) => { readSessionChangedFiles = v; },
  readSessionPlan: (v) => { readSessionPlan = v; }, readSessionUserTurns: (v) => { readSessionUserTurns = v; },
  realpathBestEffort: (v) => { realpathBestEffort = v; },
  recentShellCommandsForActionMemory: (v) => { recentShellCommandsForActionMemory = v; },
  recordCodingProviderFailure: (v) => { recordCodingProviderFailure = v; },
  recordKnowledgeSnapshot: (v) => { recordKnowledgeSnapshot = v; },
  recordSessionAnchor: (v) => { recordSessionAnchor = v; },
  recordSessionChangedFiles: (v) => { recordSessionChangedFiles = v; },
  recordSessionUserTurn: (v) => { recordSessionUserTurn = v; },
  recordSessionWorkspace: (v) => { recordSessionWorkspace = v; },
  registerPostEditMiddleware: (v) => { registerPostEditMiddleware = v; },
  renderRuntimePromptEnvelope: (v) => { renderRuntimePromptEnvelope = v; },
  resolveAgentTurnBudget: (v) => { resolveAgentTurnBudget = v; },
  resolveCodingCapabilities: (v) => { resolveCodingCapabilities = v; },
  resolveCodingDeadlinePolicy: (v) => { resolveCodingDeadlinePolicy = v; },
  resolveCompactionJournalRepoKey: (v) => { resolveCompactionJournalRepoKey = v; },
  resolveDeadlineWrapupDelayMs: (v) => { resolveDeadlineWrapupDelayMs = v; },
  resolveEditedFilePath: (v) => { resolveEditedFilePath = v; },
  resolveMemdaRuntimeProfile: (v) => { resolveMemdaRuntimeProfile = v; },
  resolveModelId: (v) => { resolveModelId = v; },
  resolvePromptCapabilities: (v) => { resolvePromptCapabilities = v; },
  resolveRunTimeoutMs: (v) => { resolveRunTimeoutMs = v; },
  resolveRuntimeMode: (v) => { resolveRuntimeMode = v; },
  resolveTurnAccounting: (v) => { resolveTurnAccounting = v; },
  routeArtifactCapabilities: (v) => { routeArtifactCapabilities = v; },
  runAgentLoop: (v) => { runAgentLoop = v; }, runCliFallback: (v) => { runCliFallback = v; },
  runCompactionTransaction: (v) => { runCompactionTransaction = v; },
  runProductionProjectVerification: (v) => { runProductionProjectVerification = v; },
  safeTelemetry: (v) => { safeTelemetry = v; }, screenshotTrackerHook: (v) => { screenshotTrackerHook = v; },
  shouldAutoFallbackToCli: (v) => { shouldAutoFallbackToCli = v; },
  shouldExtendInteractiveBudget: (v) => { shouldExtendInteractiveBudget = v; },
  shouldUseStreamProcessor: (v) => { shouldUseStreamProcessor = v; },
  shutdownPostEditMiddleware: (v) => { shutdownPostEditMiddleware = v; },
  stringifyIntent: (v) => { stringifyIntent = v; },
  summarizeFailedTurnForRetry: (v) => { summarizeFailedTurnForRetry = v; },
  usageUtil: (v) => { usageUtil = v; },
  validateArtifactManifestFiles: (v) => { validateArtifactManifestFiles = v; },
  writeSessionPlan: (v) => { writeSessionPlan = v; },
});
// @a4-prelude-end

// Conservative inventory/read harvesters for the
// completion-audit evidence ledger. Recognize ONE structured shape today —
// a gws sheets `sheets.properties` fetch (a `spreadsheet` resource with a
// `sheets[].properties.title` array), optionally preceded by a `[gws] ...`
// banner line — and the paired `values get` read of a named tab. Anything
// that doesn't parse is left alone; an unrecognized ask simply keeps its
// coverage requirement unproven (cannot_verify), never a false failure.
// Directory-listing inventories are explicitly DEFERRED.
function tryHarvestGwsSheetsInventory(command = '', outputText = '') {
  const text = String(outputText || '');
  const jsonStart = text.indexOf('{');
  if (jsonStart === -1) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(jsonStart));
  } catch {
    return null; // not JSON, or truncated — conservative: skip, don't guess
  }
  if (!parsed || !Array.isArray(parsed.sheets)) return null;
  const items = parsed.sheets
    .map((sheet) => sheet && sheet.properties && sheet.properties.title)
    .filter((title) => typeof title === 'string' && title.length > 0);
  if (!items.length) return null;
  const idFromCommand = String(command || '').match(/[a-zA-Z0-9_-]{25,}/);
  const source = idFromCommand
    ? idFromCommand[0]
    : `title:${String(parsed.properties?.title || 'unknown')}`;
  return { source, items };
}

// A `values get`-shaped read: `'TabTitle'!A1:AG3` or `TabTitle!A1:Z100` or a
// bare `TabTitle` (whole-tab read, no `range`). Sub-range reads count as
// reads for coverage purposes — sampling-vs-full
// distinction is future work.
const GWS_SHEETS_RANGE_RE = /(?:^|[\s='"])(?:'([^']+)'|([A-Za-z0-9 _-]{1,80}))!([A-Za-z0-9:$]+)/;

function tryHarvestGwsSheetsRead(command = '') {
  const text = String(command || '');
  if (!/\bvalues\b/i.test(text) || !/\bget\b/i.test(text)) return null;
  const match = text.match(GWS_SHEETS_RANGE_RE);
  if (!match) return null;
  const tab = (match[1] || match[2] || '').trim();
  if (!tab) return null;
  const cellRange = match[3] || '';
  const idFromCommand = text.match(/[a-zA-Z0-9_-]{25,}/);
  const source = idFromCommand ? idFromCommand[0] : '';
  const target = source ? `${source}:${tab}` : tab;
  // A range spanning the whole sheet (no cell reference, or a bare column
  // like "A:Z") is a full-tab read, not a sub-range sample — only record
  // `range` when it looks like a bounded cell window (has a row number).
  const isSubRange = /\d/.test(cellRange) && cellRange.includes(':');
  return { target, range: isSubRange ? cellRange : undefined };
}

/**
 * Model-agnostic agentic coding loop.
 * Uses Memda's LLM provider abstraction + local tools for file/shell access.
 * Works with any provider: anthropic, openai, google, ollama.
 *
 * Returns same interface as runHeadless() for drop-in compatibility.
 */
function resolveDefaultRouterModels(providerType, { brain = null } = {}) {
  const type = String(providerType || '').trim().toLowerCase();
  if (!type) return null;
  const { DEFAULT_TIER_MODELS, selectModelForTier } = require('./evaluation/tier-selector');
  const registry = require('./llm/registry');
  registry.ensureBootstrapped();
  if (!DEFAULT_TIER_MODELS[type]) return null;
  const localModel = selectModelForTier('fast', type, { brain, taskType: 'coding' });
  const strongModel = selectModelForTier('quality', type, { brain, taskType: 'coding' });
  if (!localModel || !strongModel
      || !registry.modelMatchesProvider(localModel, type)
      || !registry.modelMatchesProvider(strongModel, type)) return null;
  return {
    local: { provider: type, model: localModel },
    strong: { provider: type, model: strongModel },
  };
}

const AGENT_EXCHANGE_FINALIZE = Symbol('agentExchange.finalize');
const AGENT_EXCHANGE_RELEASE = Symbol('agentExchange.release');

function attachAgentExchangeLifecycle(exchange, { finalize, release = async () => {} }) {
  let settled = false;
  let released = false;
  const releaseOnce = async () => {
    if (released) return;
    released = true;
    await release();
  };
  Object.defineProperties(exchange, {
    [AGENT_EXCHANGE_FINALIZE]: {
      async value() {
        if (settled) throw new Error('agent exchange has already been finalized or released');
        settled = true;
        try {
          return await finalize();
        } finally {
          await releaseOnce();
        }
      },
    },
    [AGENT_EXCHANGE_RELEASE]: {
      async value() {
        if (!settled) settled = true;
        await releaseOnce();
      },
    },
  });
  return exchange;
}

function earlyAgentExchange({
  legacyResult,
  emittedEvents = [],
  providerStopReason,
  error,
  providerRunId,
  release = async () => {},
}) {
  return attachAgentExchangeLifecycle({
    stopKind: 'provider_error',
    providerStopReason: providerStopReason || error?.code || null,
    candidateAnswer: null,
    emittedEvents,
    waitState: null,
    error: {
      kind: 'provider_error',
      code: error?.code || null,
      message: error?.message || 'Attempt exchange failed',
      retryable: typeof error?.retryable === 'boolean' ? error.retryable : null,
      providerError: error?.providerError || error || null,
    },
    toolEvents: [],
    changedFiles: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    modelTodos: [],
    modelTransitionProposal: null,
    modelBlockerText: null,
    log: [],
    providerRunId,
  }, {
    finalize: typeof legacyResult === 'function' ? legacyResult : async () => legacyResult,
    release,
  });
}

async function finalizeAgentExchange(exchange) {
  if (!exchange || typeof exchange[AGENT_EXCHANGE_FINALIZE] !== 'function') {
    throw new TypeError('invalid agent exchange result');
  }
  return exchange[AGENT_EXCHANGE_FINALIZE]();
}

async function releaseAgentExchange(exchange) {
  if (exchange && typeof exchange[AGENT_EXCHANGE_RELEASE] === 'function') {
    await exchange[AGENT_EXCHANGE_RELEASE]();
  }
}

async function runAgentExchange(prompt, opts = {}, execution = {}) {
  const releaseRuntimeWorkerPoolLease = require('./lib/runtime-worker-pool')
    .acquireRuntimeWorkerPoolLease({ env: process.env });
  let exchangeCreated = false;
  try {
    const exchange = await runAgentLoopInternal(prompt, opts, {
      applyLegacyCompletionPolicy: execution.applyLegacyCompletionPolicy === true,
      releaseRuntimeWorkerPoolLease,
    });
    exchangeCreated = true;
    return exchange;
  } finally {
    if (!exchangeCreated) await releaseRuntimeWorkerPoolLease();
  }
}

async function runAgentLoopInternal(prompt, opts = {}, execution = {}) {
  const { cwd, timeoutMs, maxTurns, provider, model, tools, onProgress } = opts;
  const deferInteractiveWait = execution.applyLegacyCompletionPolicy !== true;
  const releaseRuntimeWorkerPoolLease = execution.releaseRuntimeWorkerPoolLease || (async () => {});
  const pinProvenanceProvided = Object.hasOwn(opts, 'providerPinned') || Object.hasOwn(opts, 'modelPinned');
  const explicitProvider = pinProvenanceProvided ? opts.providerPinned === true : Boolean(provider);
  const explicitProviderPin = pinProvenanceProvided
    ? opts.providerPinned === true || opts.modelPinned === true
    : Boolean(provider || model);
  const sid = opts.runSessionId || opts.agentRunId || crypto.randomUUID();
  const codingIntent = opts.codingIntent || opts.intent || null;

  // `node --test` must remain hermetic. Prewarming here otherwise reads the
  // user's real GWS routing map and starts OAuth/network work once per coding
  // loop, even when the test's provider is a local fake.
  if (!process.env.NODE_TEST_CONTEXT && String(process.env.MEMDA_CODING_GWS_PREWARM || '') !== '0') {
    const prewarm = Promise.resolve().then(() => {
      const gwsSetup = require('./skills/_bundled/gws-workspace/setup');
      return gwsSetup.prewarmGwsTokenCache();
    });
    let timeoutId = null;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve({ timedOut: true }), 15_000);
      timeoutId.unref?.();
    });
    Promise.race([prewarm, timeout]).then((result) => {
      if (result && result.timedOut) console.warn('[memda-coding] gws token prewarm exceeded 15s');
      else if (result && result.failed && result.failed.length) {
        console.warn(`[memda-coding] gws token prewarm failed for ${result.failed.length} account(s)`);
      }
    }).catch((error) => console.warn(`[memda-coding] gws token prewarm failed: ${error.message}`))
      .finally(() => { if (timeoutId) clearTimeout(timeoutId); });
  }

  const { CodingEvents } = require('./tools/coding-events');
  const { createRunAccounting, createRunKernel } = require('./coding/loop/create-run');
  const kernel = createRunKernel({
    sid, prompt, opts, onProgress,
    dependencies: {
      CodingEvents,
      activityLog: getActivityLog,
      bestEffortTelemetry,
      isInteractiveRun,
      progressEmitter: _progressEmitter,
      resolveAgentTurnBudget,
      resolveRunTimeoutMs,
    },
  });
  const {
    events, emittedEvents, emitProgress, externalSignal, externalAbortError,
    throwIfExternalAbort, withExternalAbort, withAbortSignal, linkExternalAbort,
    interactiveRun, timeout, deadlineWrapupReserveMs, log,
    attemptToolEvents, appendAttemptToolFacts,
  } = kernel;
  let deadline = kernel.deadline;
  let turns = kernel.turns;

  const { prepareModelRuntime } = require("./coding/loop/prepare-model-runtime");
  const preparedModel = await prepareModelRuntime({
    emitProgress, emittedEvents, events, explicitProvider, explicitProviderPin, log, model, opts, prompt, provider,
    releaseRuntimeWorkerPoolLease, sid, tools,
    dependencies: {
      RunMetrics: require("./coding/run-metrics").RunMetrics,
      buildAttachmentBlocks: require("./chat/attachment-blocks").buildAttachmentBlocks,
      captureChangedFilesBaseline,
      changedFilesSince,
      checkPermanentFailure: require("./llm/negative-cache").checkPermanentFailure,
      codingProviderModelCircuit,
      createBrowserToolDefinitions: require("./coding/browser/browser-tools").createBrowserToolDefinitions,
      createCodingTranscript,
      createLlmClient: (type, config) => getLlmClient().createClient(type, config),
      createUpdateGoalTool,
      decideRoute: require("./coding/model-router").decideRoute,
      deriveConfigFingerprint: require("./llm/negative-cache").deriveConfigFingerprint,
      earlyAgentExchange,
      emitAgentRunContextWarnings,
      extractConcreteRequestedArtifactPaths,
      extractTaskFileHints,
      filterToolsForRuntimeMode,
      getDefaultLlmClient: () => getLlmClient().getDefaultClient(),
      getProviderRuntimeConfig: (...args) => getLlmClient().getProviderRuntimeConfig?.(...args),
      getToolsForMode,
      isPathSafeRelative: _isPathSafeRelative,
      isProviderFailureRecoverableByCli,
      logger: console,
      normalizeGoalId,
      onMetricsError: (error) => errorSink.report("coding-model-runtime", "metrics-flush", error, { sessionId: sid }),
      onTranscriptError: (error) => errorSink.report("coding-transcript:user-append", error, { sessionId: sid }),
      parsePromptCapabilityHints,
      providerSupportsToolCalls,
      realpathBestEffort,
      resolveCodingCapabilities,
      resolveDefaultRouterModels,
      resolveModelId,
      resolveRuntimeMode,
      resolveMemdaRuntimeProfile,
      routeArtifactCapabilities,
      runCliFallback,
      safeTelemetry,
      shouldAutoFallbackToCli,
    },
  });
  if (preparedModel.earlyExchange) return preparedModel.earlyExchange;
  let { llm, modelId } = preparedModel;
  const {
    agentRunContext, artifactCapabilities, artifactObservations, capabilities, externalTranscriptMessages,
    flushRunMetrics, goalTransition, preRunFileBaseline, promptAttachmentBlocks, promptCapabilityHints,
    requestedArtifactPaths, requestedTools, resolvedCwd, runMetrics, runtimeMode, successfulEditTargets,
    taskFileHints, transcript, turnEnvelopeUuid, memdaRuntimeProfile,
  } = preparedModel;
  const { prepareSessionPrompt } = require("./coding/loop/prepare-session-prompt");
  const preparedPrompt = await prepareSessionPrompt({
    artifactCapabilities, capabilities, emitProgress, llm, modelId, opts, prompt, promptCapabilityHints,
    resolvedCwd, runtimeMode, sid, taskFileHints, transcript, withExternalAbort,
    dependencies: {
      InstructionService: require("./coding/instruction-service").InstructionService,
      buildAgentSystemPrompt,
      detectProject,
      detectRepeatAsk,
      getBrainOwnerClient: () => require("./lib/brain-owner-worker-client").getSharedBrainOwnerClient(),
      gitRootFor,
      hasCapability,
      hydrateWorkingSet: require("./coding/session-working-set-owner").hydrateCodingSessionWorkingSet,
      isFrontendTask,
      loadProjectMemory: require("./coding/project-memory").loadProjectMemory,
      loadProjectSkills: require("./skills/skill-loader").loadProjectSkills,
      loadRequestedSkillInstructions,
      logger: console,
      onOptionalError: () => {},
      readGoogleAccountRoutingMap: async () => {
        const setup = require("./skills/_bundled/gws-workspace/setup");
        return JSON.parse(await fsp.readFile(setup.ROUTING_MAP_FILE, "utf8"));
      },
      readGithubPromptContext: require("./github/prompt-context").readGithubPromptContext, resolveGithubAccountContext: require("./github/prompt-context").resolveGithubAccountContext, readKnowledgeSnapshot, // The ONE seam that resolves THIS session's selected GitHub account (caller identity = the per-turn opts, never the daemon process env)
      readSessionChangedFiles,
      readSessionPlan,
      readSessionUserTurns,
      recordKnowledgeSnapshot,
      recordSessionAnchor,
      recordSessionUserTurn,
      recordSessionWorkspace,
      renderRuntimePromptEnvelope,
      resolvePromptCapabilities,
    },
  });
  const {
    cacheStableSystem, gitRoot, groundingSessionKey, instructionService, instructionSessionId,
    projectInfo, workingSetBrain,
  } = preparedPrompt;
  let { messages, promptCapabilities, repeatAskCount, sessionPlan, systemPrompt } = preparedPrompt;
  let finalOutput = '';
  let finalAnswerDelivered = false;
  // Who authored the text that ends up in
  // `finalOutput`. 'model' once any model turn text lands in finalOutput
  // (including when the harness later appends trailing notices/caveats to
  // it); 'harness' only when the ~5802 buildHarnessFallbackReport fallback
  // had to synthesize the whole answer because no model text existed at
  // finalization time; 'none' while no final text exists yet (also the
  // terminal value on early-error return paths that never reach a model
  // turn, and — with MEMDA_FINAL_ANSWER_TRUTH=0 — on a run that legitimately
  // ends with no final text at all).
  let finalAnswerAuthor = 'none';
  let finalAnswerHarnessReason = null;
  // True once the run's final text
  // came from a solicited round — either the in-loop completion-report ask
  // (completionReportRequested) or the post-loop wrap-up
  // turnEngine.runTurn — rather than the model's own unprompted turn.
  // finalAnswerAuthor stays 'model' either way; this only distinguishes HOW
  // the model text was obtained.
  let finalAnswerSolicited = false;
  // Additive/observability: true once any harness-authored notice
  // (stopped-early, "_Not verified_", evidence caveats, "[Stopped by
  // user]", no-progress guard message, compaction failure) was appended
  // onto finalOutput this run. Does not change finalAnswerAuthor — these
  // notices append to, they never author, the delivered answer.
  let finalAnswerHarnessAppended = false;
  // Doom loop detection
  const toolCallHistory = []; // { name, inputHash }
  const DOOM_LOOP_THRESHOLD = 3;
  const noProgressAskEnabled = interactiveRun && (
    opts.noProgressAsk === true
    || opts.enableNoProgressAsk === true
    || opts.interactive === true
    || opts.channel === 'ctm-session'
    || Boolean(opts.permissionService)
  );
  const noProgressGuard = createNoProgressGuard({
    cwd: resolvedCwd,
    enabled: opts.noProgressGuard !== false && process.env.MEMDA_NO_PROGRESS_GUARD !== '0',
    threshold: opts.noProgressGuardThreshold || Number(process.env.MEMDA_NO_PROGRESS_THRESHOLD) || DOOM_LOOP_THRESHOLD,
    askEnabled: noProgressAskEnabled,
    headless: !noProgressAskEnabled,
  });
  const { createActionMemoryRun } = require("./coding/loop/action-memory-run");
  const actionMemoryRun = await createActionMemoryRun({
    codingIntent, emitProgress, getModel: () => modelId, getProvider: () => llm, opts,
    projectInfo, prompt, resolvedCwd, runtimeMode, sid, toolCallHistory, withExternalAbort,
    dependencies: {
      callName,
      createActionMemoryEmbedder: (config) => require("./coding/action-memory-embedder")
        .createConfiguredActionMemoryEmbedder(config),
      createActionMemoryPolicy: createActionMemoryPolicyForRun,
      hasFailedVerificationAttempt,
      hasVerificationEvidence,
      knownFailures: knownFailuresForActionMemory,
      logger: console,
      recentShellCommands: recentShellCommandsForActionMemory,
      resolveRepoKey: resolveCompactionJournalRepoKey,
      stringifyIntent,
    },
  });
  systemPrompt += actionMemoryRun.systemPromptSuffix;
  function compactNoProgressState(step, reason) {
    if (opts.noProgressGuard === false || process.env.MEMDA_NO_PROGRESS_GUARD === '0') return;
    const compacted = compactRepeatedInspectionToolResults(messages, { cwd: resolvedCwd });
    if (compacted.compacted > 0) {
      emitProgress({
        phase: opts.mode || 'executing',
        step,
        message: `Compacted ${compacted.compacted} repeated inspection result(s)`,
        detail: { reason, groups: compacted.groups },
      });
    }
  }

  // Compact-and-continue (interactive coding): a fixed turn cap that force-strips
  // tools and makes the model "summarize what's left" turns "out of steps" into a
  // dead-end ("I investigated; confirm and I'll apply it"). Interactive runs already
  // have NO wall-clock deadline (run until the agent finishes or the user stops, like
  // Claude Code / opencode) — the turn counter is the last hard ceiling contradicting
  // that. When an interactive run is STILL making progress at the cap edge, extend the
  // budget (bounded) + nudge it to land the edit, instead of forcing the wrap-up.
  // Headless/benchmark runs keep the hard cap (CI/background must not hang).
  const codingTurnContinueEnabled = process.env.MEMDA_CODING_TURN_CONTINUE !== '0';
  // Interactive runs get a much higher hard ceiling than headless/benchmark — a
  // todo-driven "finish everything" run needs real room to burn down a plan.
  // Headless/CI keeps the tight 200-turn cap so it can never hang.
  const ABSOLUTE_MAX_TURNS = Math.max(turns, interactiveRun
    ? (Number(process.env.MEMDA_CODING_ABSOLUTE_MAX_TURNS) || 500)
    : 200);
  // Reserve one tool-less round on top of `turns` for the max-steps
  // wrap-up, so a run budgeted N turns gets N full tool turns instead of one fewer.
  // Flag OFF reproduces the exact accounting (see resolveTurnAccounting).
  const wrapupReserveEnabled = process.env.MEMDA_WRAPUP_RESERVE !== '0';
  const turnAccounting = () => resolveTurnAccounting({
    turns,
    absoluteMax: ABSOLUTE_MAX_TURNS,
    reserveOn: wrapupReserveEnabled,
  });
  const TURN_EXTENSION_BATCH = 10;
  const MAX_TURN_EXTENSIONS = 12;
  let turnExtensions = 0;
  const maxNoProgressGuardBlocks = opts.noProgressGuardMaxBlocks || Number(process.env.MEMDA_NO_PROGRESS_MAX_BLOCKS) || 2, maxNoProgressRedrives = opts.noProgressRedriveLimit || Number(process.env.MEMDA_NO_PROGRESS_REDRIVE_LIMIT) || 3;
  const maxCompletionAuditRedrives = opts.maxCompletionAuditRedrives || Number(process.env.MEMDA_MAX_COMPLETION_AUDIT_REDRIVES) || 3, maxTodoContinuations = opts.maxTodoContinuations || Number(process.env.MEMDA_MAX_TODO_CONTINUATIONS) || 25, REDRIVE_CEILING = 8;
  const runBudgetLimits = {
    ...(process.env.MEMDA_REDRIVE_WINNABLE !== '0' ? { redriveTotal: REDRIVE_CEILING } : {}),
    noProgressRedriveStreak: maxNoProgressRedrives,
    completionAuditRedrives: maxCompletionAuditRedrives,
    todoContinuations: maxTodoContinuations,
    noProgressGuardBlockStreak: maxNoProgressGuardBlocks,
    ...(Number.isFinite(ABSOLUTE_MAX_TURNS) ? { turns: ABSOLUTE_MAX_TURNS } : {}),
  };
  const runBudgetController = opts.runBudgetController || new RunBudgetController({
    deadlineMs: deadline,
    limits: runBudgetLimits,
  });
  // Doom-loop breaker (OpenHands "monologue" detector): declared here (rather than
  // alongside maxNoProgressRedrives below) so tryExtendInteractiveTurnBudget — which
  // closes over this outer scope, not the `if (shouldUseStreamProcessor)` block below
  // — can read the live streak to gate budget extension (see shouldExtendInteractiveBudget).
  // Called at the top of a turn, BEFORE tools get stripped on the final budgeted
  // round. When an interactive run is still making progress at the cap edge, bump
  // `turns`, append a directive nudging the model to land the edit (appended to the
  // last message's content, not a new user message — consecutive user messages are
  // rejected by the API), and return true. Returns false to let the normal wrap-up run.
  function tryExtendInteractiveTurnBudget(turnIndex) {
    if (!shouldExtendInteractiveBudget({
      enabled: codingTurnContinueEnabled,
      interactive: interactiveRun,
      turnIndex,
      turns,
      turnExtensions,
      maxExtensions: MAX_TURN_EXTENSIONS,
      absoluteMax: ABSOLUTE_MAX_TURNS,
      recent: toolCallHistory.slice(-DOOM_LOOP_THRESHOLD),
      doomThreshold: DOOM_LOOP_THRESHOLD,
      noProgressStreak: runBudgetController.get('noProgressRedriveStreak'),
      hasUnfinishedTodos: hasUnfinishedTodos(),
    })) return false;
    turns = Math.min(ABSOLUTE_MAX_TURNS, turns + TURN_EXTENSION_BATCH);
    turnExtensions += 1;
    emitProgress({
      phase: opts.mode || 'executing',
      step: turnIndex,
      message: `Coding budget extended (${turnExtensions}/${MAX_TURN_EXTENSIONS}) — still making progress`,
      detail: { turns },
    });
    const directive = '[System: You still have budget. You have gathered enough context — STOP investigating and APPLY the change now with edit_file/multi_edit/apply_patch, then verify. Do not ask the user to confirm before applying; apply, then report what changed.]';
    const lastMsg = messages[messages.length - 1];
    if (lastMsg && Array.isArray(lastMsg.content)) {
      lastMsg.content.push({ type: 'text', text: directive });
    } else if (lastMsg && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
      lastMsg.content += '\n\n' + directive;
    } else {
      messages.push({ role: 'user', content: directive });
    }
    return true;
  }

  // Screenshots captured by browser_screenshot calls. Drives the
  // visual review pass in coding-review.js.
  const screenshotsTaken = []; // { path, viewport, width, height, url, ts }

  const runAccounting = createRunAccounting({
    sid,
    opts,
    emitProgress,
    getModel: () => modelId,
    getProvider: () => llm,
    dependencies: {
      appendRuntimeEvent: (event) => require('./brain').appendRuntimeEvent?.(event),
      bestEffortTelemetry,
      recordModelUsage: (row) => require('./brain').recordModelUsage?.(row),
      runMetrics,
      usageUtil,
    },
  });

  const { createToolCatalogRuntime } = require("./coding/loop/tool-catalog-runtime");
  const toolRuntime = await createToolCatalogRuntime({
    capabilities, emitProgress, events, getTurns: () => turns, interactiveRun, llm, model, modelId,
    onProgress, opts, originalCwd: cwd, prompt, promptCapabilities, promptCapabilityHints, provider,
    requestedTools, resolvedCwd, runtimeMode, screenshotsTaken, sid, timeout, transcript, withExternalAbort,
    dependencies: {
      AgentCatalog: require("./coding/agent-catalog").AgentCatalog,
      CodingMiddleware: require("./tools/coding-middleware").CodingMiddleware,
      PermissionService: require("./coding/permission-service").PermissionService,
      QuestionManager,
      ToolRegistry: require("./coding/tool-registry").ToolRegistry,
      WAIT_FOR_REPLY: require("./coding/permission-service").WAIT_FOR_REPLY,
      boolFlag,
      buildBlockedToolExecution,
      createCompactionService: createCodingCompactionService,
      createOracleTool: (config) => new (require("./coding/oracle-tool").OracleTool)(config),
      getLocalTools,
      maybePrewarmLocalOllama,
      onRulesError: (error) => errorSink.report("coding-tool-runtime", "doom-loop-rule-read", error, { sessionId: sid }),
      registerBuiltinMiddleware: require("./tools/builtin-middleware").registerBuiltinMiddleware,
      runAgentLoop,
      screenshotTrackerHook,
    },
  });
  const {
    agentCatalog, compactionService, middleware: mw, permissionService, questionManager,
    resolveNoProgressGuard, toolRegistry,
  } = toolRuntime;

  // Seed the turn from the prior conversation + tool trail so the agent reads
  // its own history (a bare "go ahead." now has the proposed plan to refer to,
  // and the agent does not re-investigate what it already explored). Bounded to
  // the context window via the compaction service just created above.
  const { buildInitialCodingMessages } = require('./coding/initial-messages');
  messages = buildInitialCodingMessages({
    prompt,
    contextMessages: opts.contextMessages,
    // Internal retry/resume snapshots are already cloned above. Give them
    // explicit precedence over the normal CTM projection so request-repair
    // runs exercise the exact provider history that failed without mutating
    // caller-owned diagnostic evidence.
    resumeMessages: Array.isArray(opts._resumeMessages) && opts._resumeMessages.length
      ? messages
      : undefined,
    compactionService,
    attachmentBlocks: promptAttachmentBlocks,
    parentUuid: opts.parentUuid,
    currentMessageId: opts.currentMessageId,
    projectionRequested: opts.projectionRequested === true,
    // Wire the run identity markInheritedEvidence needs to
    // scope-tag prior-run tool_result evidence in the seeded context. Same
    // fallback shape as the terminal-journal run id (coding-orchestrator.js
    // ~:1524's `opts._journalRunId || sessionId`).
    currentRunId: opts._journalRunId || sid,
  });
  const { COMPLETION_AUDIT_EVENT, VERIFICATION_APPLICABILITY_EVENT } = require("./coding/runtime-events");
  const { createRunEventRuntime } = require("./coding/loop/run-event-runtime");
  const eventRuntime = await createRunEventRuntime({
    agentRunContext, deferInteractiveWait, emitProgress, events, instructionSessionId, llm, messages, middleware: mw,
    modelId, opts, permissionService, prompt, promptCapabilities, questionManager, releaseRuntimeWorkerPoolLease,
    requestedTools, resolvedCwd, runtimeMode, sid, systemPrompt, toolRegistry, transcript, memdaRuntimeProfile,
    withExternalAbort,
    dependencies: {
      EventSpine: require("./coding/event-spine").EventSpine,
      HookPluginLoader: require("./coding/hooks/plugin-loader").HookPluginLoader,
      HookRegistry: require("./coding/hooks/registry").HookRegistry,
      LifecycleHookBus: require("./coding/lifecycle-hooks").LifecycleHookBus,
      RuntimeEventWriter: require("./coding/runtime-events").RuntimeEventWriter,
      ToolExecutionController: require("./coding/tool-execution-controller").ToolExecutionController,
      appendPromptManifest: require("./coding/prompt-section-registry").appendPromptManifest,
      bestEffortTelemetry,
      boolFlag,
      buildCodingPromptManifest: require("./coding/prompt-section-registry").buildCodingPromptManifest,
      buildContextSnapshot: require("./conversation/context-snapshot").buildContextSnapshot,
      createUserHooks: require("./coding/user-hooks").createUserHooks,
      hookForwarder: require("./coding/event-spine").hookForwarder,
      laneProjection: require("./coding/event-spine").laneProjection,
      progressProjection: require("./coding/event-spine").progressProjection,
      registerPostEditMiddleware: ({ middleware, resolvedCwd: root }) => registerPostEditMiddleware({ mw: middleware, resolvedCwd: root }),
      shutdownPostEditMiddleware,
    },
  });
  const {
    artifactProvenanceEnabled, cleanupEventSpine, eventSpine, hookRegistry, llmCtxRef, promptManifest,
    releaseResources: releaseExchangeResources, runtimeEvents, shutdownPostEditMiddlewareOnce,
    toolExecutionController, userHooks,
  } = eventRuntime;
  const {
    EvidenceLedger,
    auditCompletion,
    buildCompletionAuditNudge,
    finalizationCanSupplyVerification,
    extractRequirements,
    coverageVerdict,
    isAskCoverageEnabled,
    summarizeCoverage,
    isTransientRetryEnabled: isD4bTransientRetryEnabled,
    assessRedriveWinnability,
    computeAvailableToolClassesWithCapabilities,
  } = require('./coding/completion-audit');
  const completionAuditEnabled = opts.completionAudit !== false
    && opts.disableCompletionAudit !== true
    && process.env.MEMDA_CODING_COMPLETION_AUDIT !== '0';
  // Most recent assessRedriveWinnability verdict that blocked a
  // redrive, threaded onto the completion_audit spine event at finalization
  // time (additive field — see the COMPLETION_AUDIT_EVENT emission below).
  let redriveUnadjudicable = null;
  // The tool classes THIS run's registered tools can actually
  // produce evidence for — computed once (requestedTools is fixed for the
  // whole run), reused by every winnability check below.
  // Capability-aware — a tool that is registered but whose gating host
  // capability (e.g. browser.headless) is unavailable contributes nothing,
  // so assessRedriveWinnability never treats an impossible requirement as
  // provable and redrives for evidence that can never arrive.
  const redriveAvailableToolClasses = await computeAvailableToolClassesWithCapabilities(
    (requestedTools || []).map((tool) => tool?.name)
  );
  // Structurally, is verification configured for this run at
  // all? Reuses finalization-service's own hook-detection logic (never a
  // second, drifting notion of "configured") so the winnability gate agrees
  // with what finalization will actually do post-loop. Whether the hooks
  // ultimately PASS or FAIL is irrelevant here — either way, only
  // finalization's post-loop run can resolve a verification-class
  // requirement (structural bug: verification hooks run exactly once,
  // post-loop), so redriving mid-loop for that evidence can never win.
  const redriveVerificationConfigured = (() => {
    try {
      const { detectVerificationHooks } = require('./coding/project-verification');
      const hooks = detectVerificationHooks(resolvedCwd, {
        verify: interactiveRun && opts.verify !== false,
        verify_hooks: opts.verifyHooks || opts.verify_hooks,
      });
      return Array.isArray(hooks) && hooks.length > 0;
    } catch {
      return false; // expected: hook detection is best-effort; treat failures as "not configured"
    }
  })();
  const { createCompletionAuditOwner } = require('./coding/loop/completion-audit-owner');
  const completionAuditOwner = createCompletionAuditOwner({
    enabled: completionAuditEnabled,
    prompt,
    runBudgetController,
    sid,
    onPlanChanged: (todos) => {
      sessionPlan = writeSessionPlan(workingSetBrain, groundingSessionKey, todos);
    },
    dependencies: {
      EvidenceLedger,
      auditCompletion,
      coverageVerdict,
      extractRequirements,
      isAskCoverageEnabled,
      isTransientRetryEnabled: isD4bTransientRetryEnabled,
      onEvidenceError: (operation, error) => errorSink.report(
        'coding-completion-audit-owner', operation, error, { sessionId: sid },
      ),
      tryHarvestGwsSheetsInventory,
      tryHarvestGwsSheetsRead,
    },
  });
  const auditFinalEditedAnswer = completionAuditOwner.auditHandback;
  const hasUnfinishedTodos = completionAuditOwner.hasUnfinishedTodos;
  const recordCompletionEvidence = completionAuditOwner.recordEvidence;
  const seedCoverageTodosOnFirstHandback = completionAuditOwner.seedCoverageTodos;
  // Stream-native runtime: model deltas, tool states, snapshots, permissions,
  // and step boundaries are persisted as typed transcript parts while the loop
  // runs. Non-streaming providers are wrapped by streamFromChat, so the old
  // whole-response turn loop is no longer a production-selected path.
  if (!shouldUseStreamProcessor(opts)) {
    cleanupEventSpine();
    throw new Error('unreachable: stream processor runtime is mandatory');
  }
  const { executeRunLoop } = require('./coding/loop/execute-run-loop');
  return executeRunLoop({
    ArtifactClass, COMPLETION_AUDIT_EVENT, REDRIVE_CEILING, REPEAT_ASK_REDRIVE_NOTE, VERIFICATION_APPLICABILITY_EVENT,
    _isPathSafeRelative, _truncateFailureDetail, actionMemoryRun, agentRunContext, appendAttemptToolFacts,
    artifactObservations, artifactProvenanceEnabled, assessRedriveWinnability, attachAgentExchangeLifecycle, attemptToolEvents,
    auditCompletion, auditFinalEditedAnswer, bestEffortTelemetry, buildArtifactManifestFromClassification, buildCompletionAuditNudge,
    buildNoProgressNudge, buildOutputCapNudge, cacheStableSystem, cleanupEventSpine, codingMaxTokens,
    collectDeclaredArtifactObservations, collectEditedFilePaths, collectRunArtifactClassification, compactNoProgressState, compactionService,
    completionAuditOwner, contentToText, createApplicabilityTelemetry, createInitialLlmParams, createSuspensionAwareTimer,
    deadline, deadlineWrapupReserveMs, decideVerificationApplicability, deferInteractiveWait, deriveExternalActionLedger,
    deriveRunOutcome, emitOllamaTurnTiming, emitProgress, emittedEvents, errorSink,
    evaluateStopGate, eventSpine, events, execution, explicitProvider, externalSignal,
    externalTranscriptMessages, extractGroundingForCompaction, finalAnswerAuthor, finalAnswerDelivered, finalAnswerHarnessAppended,
    finalAnswerHarnessReason, finalAnswerSolicited, finalOutput, finalizationCanSupplyVerification, flushRunMetrics,
    formatTurnBudgetForPrompt, getGitDiffForFiles, goalTransition, groundingSessionKey, hasUnfinishedTodos,
    hookRegistry, instructionService, instructionSessionId, interactiveRun, isGitRepository,
    isIncompleteToolFreeActionPromise, isOutputCapTruncation, isProviderFailureRecoverableByCli, llm, llmCtxRef,
    loadCodingPromptText, log, maxCompletionAuditRedrives, maxNoProgressGuardBlocks, maxNoProgressRedrives,
    maxTodoContinuations, maybeCompactCodingContext, messages, model, modelId,
    mw, noProgressGuard, normalizeToolCallEvidence, ollamaKeepAliveForRun, opts,
    outputCapRetryLimit, parseObjectiveContract, permissionService, preRunFileBaseline, produceArtifactChecks,
    prompt, promptCapabilities, promptManifest, recordCodingProviderFailure, recordCompletionEvidence,
    recordSessionChangedFiles, redriveAvailableToolClasses, redriveUnadjudicable, redriveVerificationConfigured, releaseExchangeResources,
    repeatAskCount, requestedArtifactPaths, requestedTools, resolveCodingDeadlinePolicy, resolveDeadlineWrapupDelayMs,
    resolveEditedFilePath, resolveNoProgressGuard, resolvedCwd, runAccounting, runBudgetController,
    runCliFallback, runCompactionTransaction, runMetrics, runProductionProjectVerification, runtimeMode,
    safeTelemetry, seedCoverageTodosOnFirstHandback, sessionPlan, shouldAutoFallbackToCli, shutdownPostEditMiddlewareOnce,
    sid, successfulEditTargets, summarizeCoverage, summarizeFailedTurnForRetry, systemPrompt,
    throwIfExternalAbort, toolCallHistory, toolExecutionController, toolRegistry, transcript,
    tryExtendInteractiveTurnBudget, turnAccounting, turnEnvelopeUuid, turns, userHooks,
    validateArtifactManifestFiles, withAbortSignal, workingSetBrain, wrapupReserveEnabled,
  });
  cleanupEventSpine();
  throw new Error('unreachable: stream processor runtime is mandatory');
}

async function runAgentLoopUnaccounted(prompt, opts = {}) {
  const startedAt = Date.now();
  // runSessionId is deliberately the stable transcript/activity session. A
  // terminal journal needs a distinct per-run identity, so never derive it from
  // that stable session when the caller omitted runId.
  const runId = String(opts.runId || crypto.randomUUID());
  const sessionId = String(opts.chatSessionId || opts.session_id || runId);
  // The wait policy belongs to the dispatcher actually selected at the terminal
  // boundary, which is why this is only the caller's explicit override, read
  // once at run start (see flushTerminalJournal). A daemon turn enqueues to the
  // already-running owner and returns without gating user-visible completion on
  // SQLite; a standalone/CLI run owns its process lifetime and drains the
  // one-shot writer before exiting.
  const explicitJournalAwait = opts.awaitTerminalJournal;
  const cwd = await realpathBestEffort(opts.cwd || process.cwd());
  let repoKey = String(opts.repoKey || '');
  if (!repoKey) {
    try { repoKey = require('./coding/repo-identity').canonicalRepoKey(cwd); }
    catch { repoKey = cwd; }
  }
  let journalNarrativePolisher = opts.journalNarrativePolisher || null;
  if (!journalNarrativePolisher && opts.journalNarrativeEnabled === true) {
    try {
      const { createJournalNarrativePolisher } = require('./coding/session-journal');
      journalNarrativePolisher = createJournalNarrativePolisher({
        client: opts.provider || null,
        model: opts.journalNarrativeModel,
        brain: opts.brain || null,
        budgetGate: opts.journalNarrativeBudgetGate,
        timeoutMs: opts.journalNarrativeTimeoutMs,
        logger: opts.journalNarrativeLogger || console,
        onError: opts.onJournalNarrativeError,
      });
    } catch (error) {
      opts.journalNarrativeLogger?.warn?.(`[coding-journal] narrative setup skipped: ${error?.message || String(error)}`);
    }
  }
  let terminalJournalOperation = null;
  const scheduleTerminalJournal = ({ result = null, error = null } = {}) => {
    const { startRunJournal } = require('./coding/session-journal');
    terminalJournalOperation = startRunJournal({
      runId,
      sessionId,
      repoKey,
      request: prompt,
      result,
      error,
      signal: opts.signal || opts.abortSignal || null,
      durationMs: Date.now() - startedAt,
    }, {
      dispatcher: opts.journalDispatcher || null,
      dbPath: opts.journalDbPath || opts.brainDbPath || null,
      backstopDir: opts.journalBackstopDir || null,
      timeoutMs: opts.journalWriterTimeoutMs,
      env: opts.journalEnv || process.env,
      onError: opts.onJournalError,
      narrativePolisher: journalNarrativePolisher,
      logger: opts.journalNarrativeLogger || console,
    });
  };
  const flushTerminalJournal = async () => {
    if (!terminalJournalOperation) return;
    const shouldAwait = explicitJournalAwait == null
      ? terminalJournalOperation.defaultAwaitTerminalJournal !== false
      : explicitJournalAwait;
    if (!shouldAwait) return;
    // The awaited caller joins the journal scheduler's own promise, so the
    // dispatch enqueue and the scheduler's durable-failure handling finish before
    // the run boundary returns; when the selected dispatcher is the native
    // writer, that same promise also covers its real child close. A caller-side
    // race would abandon that ownership while the write is still in flight. A
    // custom dispatcher proves only what its own promise proves: its resolved
    // Promise is not physical-effect evidence, and no timer can supply one.
    try {
      await terminalJournalOperation.completion;
    } catch (error) {
      console.warn?.(`[coding-journal] terminal flush failed: ${error.message}`);
    }
  };
  let actionMemoryWriter = opts.actionMemoryWriter || null;
  let ownsActionMemoryWriter = false;
  const explicitLiveWrites = opts.actionMemoryAuditWrites
    ?? ['1', 'true', 'yes'].includes(
      String(process.env.MEMDA_ACTION_MEMORY_LIVE_WRITES || '').trim().toLowerCase(),
    );
  const liveWritesEnabled = explicitLiveWrites === true && !process.env.NODE_TEST_CONTEXT;
  if (!actionMemoryWriter && liveWritesEnabled) {
    try {
      const {
        ActionMemoryWriterClient,
        getSharedActionMemoryWriterClient,
      } = require('./lib/action-memory-writer-client');
      const sharedWriter = getSharedActionMemoryWriterClient();
      const requestedDbPath = opts.actionMemoryDbPath ? path.resolve(opts.actionMemoryDbPath) : '';
      const requestedArtifactsDir = opts.actionMemoryArtifactsDir ? path.resolve(opts.actionMemoryArtifactsDir) : '';
      const sharedMatchesRequestedPaths = !sharedWriter
        || ((!requestedDbPath || requestedDbPath === sharedWriter.dbPath)
          && (!requestedArtifactsDir || requestedArtifactsDir === sharedWriter.artifactsDir));
      if (sharedWriter && sharedMatchesRequestedPaths) {
        actionMemoryWriter = sharedWriter;
      } else {
        // Standalone/CLI runs do not have the daemon-prestarted singleton. They
        // own one local writer and close it at the run boundary so its child
        // process cannot keep the CLI alive. Explicit alternate store paths
        // likewise stay isolated from the daemon owner.
        actionMemoryWriter = new ActionMemoryWriterClient({
          dbPath: opts.actionMemoryDbPath,
          artifactsDir: opts.actionMemoryArtifactsDir,
          maxPending: opts.actionMemoryWriterMaxPending || process.env.MEMDA_ACTION_MEMORY_WRITER_MAX_PENDING,
          onEvent: opts.onActionMemoryWriterEvent,
          logger: console,
        });
        await actionMemoryWriter.start();
        ownsActionMemoryWriter = true;
      }
    } catch (error) {
      console.warn?.(`[action-memory-writer] live audit unavailable: ${error.message}`);
      actionMemoryWriter = null;
    }
  }
  const journalOpts = {
    ...opts,
    runSessionId: opts.runSessionId || opts.agentRunId || runId,
    _journalRunId: runId,
    _journalSessionId: sessionId,
    _journalRepoKey: repoKey,
    _actionMemoryWriterClient: actionMemoryWriter,
  };
  try {
    const exchange = await runAgentExchange(prompt, journalOpts, { applyLegacyCompletionPolicy: true });
    const result = await finalizeAgentExchange(exchange);
    scheduleTerminalJournal({ result });
    return result;
  } catch (error) {
    scheduleTerminalJournal({ error });
    throw error;
  } finally {
    if (journalOpts._workingSetOwnerFacade) {
      try {
        await journalOpts._workingSetOwnerFacade.flush({ timeoutMs: opts.workingSetFlushTimeoutMs });
      } catch (error) { console.warn('[coding] working-set flush failed: ' + (error?.message || error)); }
    }
    await flushTerminalJournal();
    if (ownsActionMemoryWriter) {
      try { await actionMemoryWriter.close(); }
      catch (error) { console.warn?.(`[action-memory-writer] close failed: ${error.message}`); }
    }
  }
}

/**
 * Runs a delegated CLI coding agent as a headless session.
 * Compatibility wrapper for the old Claude-only runHeadless() surface.
 */
function runHeadless(prompt, { cwd, sessionId, timeoutMs, budgetUsd, runnerId, model, mode, permissionMode, maxTurns, onProgress } = {}) {
  const sid = sessionId || crypto.randomUUID();
  return agentRunners.runAgentTask(runnerId || 'claude-code', {
    prompt,
    cwd,
    sessionId: sid,
    timeoutMs,
    budgetUsd,
    model,
    mode: mode || 'build',
    permissionMode,
    maxTurns,
    onProgress,
  });
}

const PLANNER_SYSTEM_PROMPT = `You are Memda's coding planner.
Return exactly one JSON object matching the requested planning schema.
Do not call tools, inspect files, or narrate your reasoning in visible text.
Use only the request and context already included in the user message.
If context is incomplete, still produce the safest useful implementation plan and mention missing information inside subtask prompts.`;

function plannerExploreTurnLimit(config = {}) {
  const n = Number(config.planner_explore_turns);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.min(5, Math.floor(n)));
}

function plannerExploreTimeout(config = {}) {
  const configured = positiveNumber(config.planner_explore_timeout_ms);
  if (configured) return configured;
  const parent = positiveNumber(config.planner_timeout_ms) || positiveNumber(config.subtask_timeout_ms) || 300000;
  return Math.min(60000, Math.max(10000, Math.floor(parent / 4)));
}

function hasPlanningExplorationSignal(request = '') {
  return /\b(fix|debug|investigate|review|refactor|regression|bug|error|failing|failure|test|tests|api|route|component|function|class|module|model|provider|llm|planner|session|conversation|mcp|skill)\b/i
    .test(String(request || ''));
}

function hasExplorableCodeContext(context = {}) {
  const relevantFiles = context.relevantFiles || {};
  if (Object.keys(relevantFiles).length > 0) return true;
  const tree = String(context.fileTree || '');
  return /\b(src|lib|server|app|packages|memda|tests?)\b|\.([cm]?[jt]sx?|json|py|go|rs|rb|java|swift|kt)\b/i.test(tree);
}

function shouldRunPlannerExploration(request, context, config = {}) {
  const turns = plannerExploreTurnLimit(config);
  if (turns <= 0) return false;
  const setting = config.planner_explore;
  if (setting === false || setting === 'false' || setting === 'off' || setting === 'never') return false;
  if (setting === true || setting === 'true' || setting === 'always') return true;
  return hasPlanningExplorationSignal(request) && hasExplorableCodeContext(context);
}

// A brain-KV-capable object to persist the verification-ladder
// knowledge snapshot across plan() calls for the same repo. options.brain,
// when supplied by a caller, may be a narrow facade (e.g. chat.js's
// codingBrain, which only exposes insert* methods) rather than the full
// brain module, so fall back to the module-level brain singleton the same
// way the rest of this file already does (coding-orchestrator.js:158,172,195).
function resolveKnowledgeBrain(candidate) {
  if (candidate && typeof candidate.getKv === 'function' && typeof candidate.setKv === 'function') return candidate;
  try { return require('./brain'); } catch { return null; }
}

async function runPlannerExploration(request, context, config, {
  cwd,
  onProgress,
  promptCapabilities,
  promptCapabilityHints,
  brain,
} = {}) {
  if (!shouldRunPlannerExploration(request, context, config)) return null;

  const maxTurns = plannerExploreTurnLimit(config);
  const timeoutMs = plannerExploreTimeout(config);
  // Per coding-prompts.js renderKnowledgeBlock: the verification-ladder
  // block is superseded, not accumulated, across planning runs for the same
  // repo. Keyed by the repo's canonical identity (coding/repo-identity.js) —
  // the ladder is a project-level fact, not a per-session one.
  let knowledgeBrain = null;
  let ladderRepoKey = '';
  let priorLadderSnapshot = null;
  try {
    knowledgeBrain = resolveKnowledgeBrain(brain);
    ladderRepoKey = require('./coding/repo-identity').canonicalRepoKey(cwd);
    priorLadderSnapshot = readKnowledgeSnapshot(knowledgeBrain, ladderRepoKey, 'verification-ladder');
  } catch {
    /* expected: repo-identity resolution / brain KV are best-effort here —
       a failure just means the ladder block always renders, matching the
       earlier behavior. */
    knowledgeBrain = null;
    priorLadderSnapshot = null;
  }
  context.priorKnowledgeSnapshots = { ...(context.priorKnowledgeSnapshots || {}), verificationLadder: priorLadderSnapshot };
  const { text: prompt, snapshot: emittedSnapshots } = buildPlanningExplorationPrompt(request, context, {
    max_findings: config.planner_explore_max_findings,
    returnSnapshot: true,
  });
  if (knowledgeBrain && ladderRepoKey) {
    recordKnowledgeSnapshot(knowledgeBrain, ladderRepoKey, 'verification-ladder', emittedSnapshots?.verificationLadder || null);
  }

  if (onProgress) {
    onProgress({
      phase: 'planning',
      step: -1,
      message: `Exploring code context with read-only tools (${maxTurns} turns max)...`,
    });
  }

  const result = await runAgentLoop(prompt, {
    cwd,
    timeoutMs,
    provider: config.provider,
    model: config.model,
    thinking: config.thinking,
    reasoningEffort: config.reasoningEffort,
    options: config.options,
    mode: 'plan',
    runtimeMode: 'agent',
    maxTurns,
    tools: getToolsForMode('plan'),
    capabilities: { mcpClient: null, skillRunner: null },
    promptCapabilityHints,
    promptCapabilities,
    onProgress,
    headless: true,
    headlessPolicy: 'allow',
    allowCliFallback: false,
    useStreamProcessor: config.planner_explore_stream_processor,
  });

  const notes = String(result.output || '').trim();
  if (!result.success || !notes) {
    if (onProgress) {
      onProgress({
        phase: 'planning',
        step: -1,
        message: 'Planner exploration skipped after a bounded read-only attempt.',
        detail: { stderr: result.stderr || '' },
      });
    }
    return { success: false, output: '', stderr: result.stderr || 'no exploration notes' };
  }

  if (onProgress) {
    onProgress({ phase: 'planning', step: -1, message: 'Planner exploration notes collected.' });
  }
  return { success: true, output: notes, stderr: '', sessionId: result.sessionId, usage: result.usage };
}

async function runPlannerPrompt(prompt, {
  cwd,
  timeoutMs,
  provider,
  model,
  thinking,
  reasoningEffort,
  options,
  keepAlive,
  temperature,
  maxTokens,
  onProgress,
} = {}) {
  const sid = crypto.randomUUID();
  let llm;
  try {
    llm = provider || getLlmClient().getDefaultClient();
  } catch (err) {
    const { classifyProviderError } = require('./llm/provider-error');
    const providerError = classifyProviderError(err, { type: 'provider_unavailable_local' });
    return {
      success: false, output: '', stderr: err.message || 'No LLM provider configured',
      providerError, sessionId: sid, exitCode: -1,
    };
  }
  if (!llm || typeof llm.chat !== 'function') {
    return {
      success: false, output: '', stderr: 'Planner provider does not support chat()',
      providerError: { type: 'tool_calls_unsupported', rawMessage: 'Planner provider does not support chat()' },
      sessionId: sid, exitCode: -1,
    };
  }

  const modelId = resolveModelId(model, llm);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1, timeoutMs || 300000));
  try {
    if (onProgress) onProgress({ phase: 'planning', step: -1, message: 'Calling planner model with tools disabled...' });
    const params = createInitialLlmParams({
      thinking,
      reasoningEffort,
      options,
      keepAlive,
      temperature: temperature ?? 0,
    }, maxTokens || 4096);
    const response = await llm.chat({
      model: modelId,
      system: PLANNER_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: prompt }],
      tools: [],
      cwd,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      thinking: params.thinking,
      reasoningEffort: params.reasoningEffort,
      options: params.options,
      keepAlive: params.keepAlive ?? ollamaKeepAliveForRun(keepAlive !== undefined ? { keepAlive } : {}),
      signal: ac.signal,
    });
    const output = contentToText(response?.content || '');
    return {
      success: true,
      output,
      stderr: '',
      sessionId: sid,
      exitCode: 0,
      log: [{
        turn: 0,
        model: response?.model || modelId,
        provider: response?.provider || llm.type,
        toolCalls: [],
        content: output,
        stopReason: response?.stopReason,
      }],
      usage: response?.usage || { input: 0, output: 0 },
      provider: response?.provider || llm.type,
      model: response?.model || modelId,
    };
  } catch (err) {
    const { classifyProviderError } = require('./llm/provider-error');
    const providerError = classifyProviderError(err, { provider: llm.type, model: modelId });
    return {
      success: false,
      output: '',
      stderr: err?.message || String(err),
      sessionId: sid,
      exitCode: -1,
      log: [],
      usage: { input: 0, output: 0 },
      provider: llm.type,
      model: modelId,
      providerError,
    };
  } finally {
    clearTimeout(timer);
  }
}
// @a4-epilogue-begin
srv.$provide({
  get resolveDefaultRouterModels() { return resolveDefaultRouterModels; },
  get finalizeAgentExchange() { return finalizeAgentExchange; },
  get releaseAgentExchange() { return releaseAgentExchange; },
  get runAgentExchange() { return runAgentExchange; },
  get runAgentLoopUnaccounted() { return runAgentLoopUnaccounted; }, get runHeadless() { return runHeadless; },
  get runPlannerExploration() { return runPlannerExploration; },
  get runPlannerPrompt() { return runPlannerPrompt; },
}, 'ffffffff');
}; // @a4-epilogue-end
