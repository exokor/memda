// @a4-section server/api-prompts/part-01 -- moved verbatim from ../../api-prompts.js (V lines 77-1078) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let MIGRATION_DISPOSITIONS, _terminalDraftRoute, catchUpTranscriptFiles, classifySqliteError, db,
  giantSessionLifecycle, handleAiSearch, handleApplyStorageMigration, handleAutoTagPrompts, handleAutocomplete,
  handleConvertDesktopSession, handleCopilotChat, handleCopilotSuggest, handleCreateBackup, handleCreateChain,
  handleCreateFolder, handleCreateGroup, handleCreatePrompt, handleCreateQueue, handleCreateTemplate,
  handleDeleteApprovalRule, handleDeleteAutoApproval, handleDeleteBackup, handleDeleteChain, handleDeleteFolder,
  handleDeleteImage, handleDeleteMemdaDraft, handleDeletePermRule, handleDeletePrompt, handleDeleteQueue,
  handleDeleteQueueDraft, handleDeleteQueueLinkedItems, handleDeleteTemplate, handleDetectPatterns,
  handleDomainStats, handleDuplicatePrompt, handleFrequentQuestions, handleGetAlwaysAsk, handleGetBlocklist,
  handleGetChain, handleGetConversation, handleGetImage, handleGetMemdaDraft, handleGetPermCache,
  handleGetProjects, handleGetPrompt, handleGetQueue, handleGetQueueDraft, handleGetQueueLinkedItems,
  handleGetScanCache, handleGetSettings, handleGetStatusHooks, handleGetStorageLocations, handleGetTemplate,
  handleGetToolPermRules, handleGetUsage, handleGetUsageSessions, handleGetVersions, handleGhostComplete,
  handleHarvestPreview, handleHarvestStats, handleHotkeyInstall, handleHotkeyStatus, handleHotkeyUninstall,
  handleHybridSearch, handleImportConversations, handleImprovePrompt, handleIngestImagePath,
  handleLifecycleRefresh, handleListApprovalDecisions, handleListApprovalRules, handleListAutoApprovals,
  handleListBackups, handleListChains, handleListChildren, handleListConversations, handleListEscalations,
  handleListExecutionPairs, handleListExecutionSessions, handleListExecutions, handleListFolders,
  handleListPatterns, handleListPermLog, handleListPermRules, handleListQueues, handleListTemplates,
  handlePalette, handlePatternSuggestions, handlePermAISuggest, handlePreviewStorageMigration,
  handlePromptContext, handlePromptExecutionStats, handlePromptQuality, handlePromptSessions,
  handlePutBackupDirs, handlePutSettings, handlePutStatusHooks, handleQueueAction, handleReorderFolders,
  handleReorderPrompts, handleResolveApprovalDecision, handleResolveEscalations, handleResourceLinks,
  handleResourceViews, handleRestoreBackup, handleRestoreVersion, handleRunHarvest, handleSaveMemdaDraft,
  handleSaveQueueDraft, handleScanAutoApprovals, handleScanToolUsage, handleScreenshot, handleServeImage,
  handleSessionExecutions, handleSessionImageRefs, handleSessionPrompts, handleSessionTrajectory,
  handleSetAlwaysAsk, handleSetBlocklistEnabled, handleSetOutcome, handleSetParent, handleSetToolPermRules,
  handleSimilarPrompts, handleSkillAutocomplete, handleSkillResolveIntent, handleTerminalImageDraft,
  handleToggleApprovalRule, handleToggleAutoApproval, handleTrackUsage, handleUpdateAnnotations,
  handleUpdateChain, handleUpdateEffectiveness, handleUpdateFolder, handleUpdatePrompt, handleUploadImage,
  handleUploadMobileAttachment, handleUpsertApprovalRule, handleUpsertAutoApproval, handleUpsertPermRule,
  isMainThread, memdaClient, perfTracker, remoteSessionForward, resolveMigrationDisposition, routeError,
  tagRouteValidationError, transcriptSource;
srv.$mirrors({
  MIGRATION_DISPOSITIONS: (v) => { MIGRATION_DISPOSITIONS = v; },
  _terminalDraftRoute: (v) => { _terminalDraftRoute = v; },
  catchUpTranscriptFiles: (v) => { catchUpTranscriptFiles = v; },
  classifySqliteError: (v) => { classifySqliteError = v; }, db: (v) => { db = v; },
  giantSessionLifecycle: (v) => { giantSessionLifecycle = v; }, handleAiSearch: (v) => { handleAiSearch = v; },
  handleApplyStorageMigration: (v) => { handleApplyStorageMigration = v; },
  handleAutoTagPrompts: (v) => { handleAutoTagPrompts = v; },
  handleAutocomplete: (v) => { handleAutocomplete = v; },
  handleConvertDesktopSession: (v) => { handleConvertDesktopSession = v; },
  handleCopilotChat: (v) => { handleCopilotChat = v; },
  handleCopilotSuggest: (v) => { handleCopilotSuggest = v; },
  handleCreateBackup: (v) => { handleCreateBackup = v; }, handleCreateChain: (v) => { handleCreateChain = v; },
  handleCreateFolder: (v) => { handleCreateFolder = v; }, handleCreateGroup: (v) => { handleCreateGroup = v; },
  handleCreatePrompt: (v) => { handleCreatePrompt = v; }, handleCreateQueue: (v) => { handleCreateQueue = v; },
  handleCreateTemplate: (v) => { handleCreateTemplate = v; },
  handleDeleteApprovalRule: (v) => { handleDeleteApprovalRule = v; },
  handleDeleteAutoApproval: (v) => { handleDeleteAutoApproval = v; },
  handleDeleteBackup: (v) => { handleDeleteBackup = v; }, handleDeleteChain: (v) => { handleDeleteChain = v; },
  handleDeleteFolder: (v) => { handleDeleteFolder = v; }, handleDeleteImage: (v) => { handleDeleteImage = v; },
  handleDeleteMemdaDraft: (v) => { handleDeleteMemdaDraft = v; },
  handleDeletePermRule: (v) => { handleDeletePermRule = v; },
  handleDeletePrompt: (v) => { handleDeletePrompt = v; }, handleDeleteQueue: (v) => { handleDeleteQueue = v; },
  handleDeleteQueueDraft: (v) => { handleDeleteQueueDraft = v; },
  handleDeleteQueueLinkedItems: (v) => { handleDeleteQueueLinkedItems = v; },
  handleDeleteTemplate: (v) => { handleDeleteTemplate = v; },
  handleDetectPatterns: (v) => { handleDetectPatterns = v; },
  handleDomainStats: (v) => { handleDomainStats = v; },
  handleDuplicatePrompt: (v) => { handleDuplicatePrompt = v; },
  handleFrequentQuestions: (v) => { handleFrequentQuestions = v; },
  handleGetAlwaysAsk: (v) => { handleGetAlwaysAsk = v; },
  handleGetBlocklist: (v) => { handleGetBlocklist = v; }, handleGetChain: (v) => { handleGetChain = v; },
  handleGetConversation: (v) => { handleGetConversation = v; }, handleGetImage: (v) => { handleGetImage = v; },
  handleGetMemdaDraft: (v) => { handleGetMemdaDraft = v; },
  handleGetPermCache: (v) => { handleGetPermCache = v; }, handleGetProjects: (v) => { handleGetProjects = v; },
  handleGetPrompt: (v) => { handleGetPrompt = v; }, handleGetQueue: (v) => { handleGetQueue = v; },
  handleGetQueueDraft: (v) => { handleGetQueueDraft = v; },
  handleGetQueueLinkedItems: (v) => { handleGetQueueLinkedItems = v; },
  handleGetScanCache: (v) => { handleGetScanCache = v; }, handleGetSettings: (v) => { handleGetSettings = v; },
  handleGetStatusHooks: (v) => { handleGetStatusHooks = v; },
  handleGetStorageLocations: (v) => { handleGetStorageLocations = v; },
  handleGetTemplate: (v) => { handleGetTemplate = v; },
  handleGetToolPermRules: (v) => { handleGetToolPermRules = v; },
  handleGetUsage: (v) => { handleGetUsage = v; },
  handleGetUsageSessions: (v) => { handleGetUsageSessions = v; },
  handleGetVersions: (v) => { handleGetVersions = v; },
  handleGhostComplete: (v) => { handleGhostComplete = v; },
  handleHarvestPreview: (v) => { handleHarvestPreview = v; },
  handleHarvestStats: (v) => { handleHarvestStats = v; },
  handleHotkeyInstall: (v) => { handleHotkeyInstall = v; },
  handleHotkeyStatus: (v) => { handleHotkeyStatus = v; },
  handleHotkeyUninstall: (v) => { handleHotkeyUninstall = v; },
  handleHybridSearch: (v) => { handleHybridSearch = v; },
  handleImportConversations: (v) => { handleImportConversations = v; },
  handleImprovePrompt: (v) => { handleImprovePrompt = v; },
  handleIngestImagePath: (v) => { handleIngestImagePath = v; },
  handleLifecycleRefresh: (v) => { handleLifecycleRefresh = v; },
  handleListApprovalDecisions: (v) => { handleListApprovalDecisions = v; },
  handleListApprovalRules: (v) => { handleListApprovalRules = v; },
  handleListAutoApprovals: (v) => { handleListAutoApprovals = v; },
  handleListBackups: (v) => { handleListBackups = v; }, handleListChains: (v) => { handleListChains = v; },
  handleListChildren: (v) => { handleListChildren = v; },
  handleListConversations: (v) => { handleListConversations = v; },
  handleListEscalations: (v) => { handleListEscalations = v; },
  handleListExecutionPairs: (v) => { handleListExecutionPairs = v; },
  handleListExecutionSessions: (v) => { handleListExecutionSessions = v; },
  handleListExecutions: (v) => { handleListExecutions = v; },
  handleListFolders: (v) => { handleListFolders = v; }, handleListPatterns: (v) => { handleListPatterns = v; },
  handleListPermLog: (v) => { handleListPermLog = v; },
  handleListPermRules: (v) => { handleListPermRules = v; }, handleListQueues: (v) => { handleListQueues = v; },
  handleListTemplates: (v) => { handleListTemplates = v; }, handlePalette: (v) => { handlePalette = v; },
  handlePatternSuggestions: (v) => { handlePatternSuggestions = v; },
  handlePermAISuggest: (v) => { handlePermAISuggest = v; },
  handlePreviewStorageMigration: (v) => { handlePreviewStorageMigration = v; },
  handlePromptContext: (v) => { handlePromptContext = v; },
  handlePromptExecutionStats: (v) => { handlePromptExecutionStats = v; },
  handlePromptQuality: (v) => { handlePromptQuality = v; },
  handlePromptSessions: (v) => { handlePromptSessions = v; },
  handlePutBackupDirs: (v) => { handlePutBackupDirs = v; },
  handlePutSettings: (v) => { handlePutSettings = v; },
  handlePutStatusHooks: (v) => { handlePutStatusHooks = v; },
  handleQueueAction: (v) => { handleQueueAction = v; },
  handleReorderFolders: (v) => { handleReorderFolders = v; },
  handleReorderPrompts: (v) => { handleReorderPrompts = v; },
  handleResolveApprovalDecision: (v) => { handleResolveApprovalDecision = v; },
  handleResolveEscalations: (v) => { handleResolveEscalations = v; },
  handleResourceLinks: (v) => { handleResourceLinks = v; },
  handleResourceViews: (v) => { handleResourceViews = v; },
  handleRestoreBackup: (v) => { handleRestoreBackup = v; },
  handleRestoreVersion: (v) => { handleRestoreVersion = v; },
  handleRunHarvest: (v) => { handleRunHarvest = v; },
  handleSaveMemdaDraft: (v) => { handleSaveMemdaDraft = v; },
  handleSaveQueueDraft: (v) => { handleSaveQueueDraft = v; },
  handleScanAutoApprovals: (v) => { handleScanAutoApprovals = v; },
  handleScanToolUsage: (v) => { handleScanToolUsage = v; }, handleScreenshot: (v) => { handleScreenshot = v; },
  handleServeImage: (v) => { handleServeImage = v; },
  handleSessionExecutions: (v) => { handleSessionExecutions = v; },
  handleSessionImageRefs: (v) => { handleSessionImageRefs = v; },
  handleSessionPrompts: (v) => { handleSessionPrompts = v; },
  handleSessionTrajectory: (v) => { handleSessionTrajectory = v; },
  handleSetAlwaysAsk: (v) => { handleSetAlwaysAsk = v; },
  handleSetBlocklistEnabled: (v) => { handleSetBlocklistEnabled = v; },
  handleSetOutcome: (v) => { handleSetOutcome = v; }, handleSetParent: (v) => { handleSetParent = v; },
  handleSetToolPermRules: (v) => { handleSetToolPermRules = v; },
  handleSimilarPrompts: (v) => { handleSimilarPrompts = v; },
  handleSkillAutocomplete: (v) => { handleSkillAutocomplete = v; },
  handleSkillResolveIntent: (v) => { handleSkillResolveIntent = v; },
  handleTerminalImageDraft: (v) => { handleTerminalImageDraft = v; },
  handleToggleApprovalRule: (v) => { handleToggleApprovalRule = v; },
  handleToggleAutoApproval: (v) => { handleToggleAutoApproval = v; },
  handleTrackUsage: (v) => { handleTrackUsage = v; },
  handleUpdateAnnotations: (v) => { handleUpdateAnnotations = v; },
  handleUpdateChain: (v) => { handleUpdateChain = v; },
  handleUpdateEffectiveness: (v) => { handleUpdateEffectiveness = v; },
  handleUpdateFolder: (v) => { handleUpdateFolder = v; },
  handleUpdatePrompt: (v) => { handleUpdatePrompt = v; }, handleUploadImage: (v) => { handleUploadImage = v; },
  handleUploadMobileAttachment: (v) => { handleUploadMobileAttachment = v; },
  handleUpsertApprovalRule: (v) => { handleUpsertApprovalRule = v; },
  handleUpsertAutoApproval: (v) => { handleUpsertAutoApproval = v; },
  handleUpsertPermRule: (v) => { handleUpsertPermRule = v; }, isMainThread: (v) => { isMainThread = v; },
  memdaClient: (v) => { memdaClient = v; }, perfTracker: (v) => { perfTracker = v; },
  remoteSessionForward: (v) => { remoteSessionForward = v; },
  resolveMigrationDisposition: (v) => { resolveMigrationDisposition = v; },
  routeError: (v) => { routeError = v; }, tagRouteValidationError: (v) => { tagRouteValidationError = v; },
  transcriptSource: (v) => { transcriptSource = v; },
});
// @a4-prelude-end
// AI search uses direct HTTP calls to Claude API (supports Portkey proxy)

let dbMaintenanceRunner = null;
let imageSaveRunner = null;
let imageMetricsRecorder = null;
let _threadpoolStatusReader = () => null;
let terminalDraftRunner = null;
let conversationRepairScheduler = null;
let conversationReader = null;
let harvestRunner = null;
let promptsListOffThread = null;
const MEMDA_MIGRATION_DEFERRED_LOG_INTERVAL_MS = 5 * 60_000;
const MEMDA_MIGRATION_LOG_STATE_LIMIT = 2_000;
const memdaMigrationLogState = new Map();

function _memdaMigrationMadeProgress(result = {}) {
  return ['append', 'stage', 'activate'].includes(String(result?.action || ''))
    || Math.max(0, Number(result?.bytesRead || 0)) > 0;
}

function _shouldLogMemdaMigrationStep(sessionId, result = {}, nowMs = Date.now()) {
  if (_memdaMigrationMadeProgress(result)) return true;
  const id = String(sessionId || '').trim();
  if (!id) return false;
  const signature = JSON.stringify([
    String(result.state || ''),
    String(result.action || ''),
    resolveMigrationDisposition(result),
    String(result.errorCode || ''),
    Number(result.generation || 0),
    Number(result.byteOffset || 0),
    Number(result.sourceSize || 0),
  ]);
  const prior = memdaMigrationLogState.get(id);
  // A step that made no progress and whose
  // disposition is already `complete` is a settled fact about the session, not a clock-driven event.
  // Re-logging it every 5 minutes per session was 64% of ctm.log (605k lines in 26.8 d). Log it once
  // per session per process: only when this session has no prior state, or the signature changed.
  // Every other step keeps the 5-minute deferred repeat below.
  if (!_memdaMigrationMadeProgress(result)
      && String(result.action || '') === 'noop'
      && resolveMigrationDisposition(result) === MIGRATION_DISPOSITIONS.complete) {
    if (prior?.signature === signature) return false;
  } else if (prior?.signature === signature
      && nowMs - prior.loggedAtMs < MEMDA_MIGRATION_DEFERRED_LOG_INTERVAL_MS) return false;
  if (!prior && memdaMigrationLogState.size >= MEMDA_MIGRATION_LOG_STATE_LIMIT) {
    memdaMigrationLogState.delete(memdaMigrationLogState.keys().next().value);
  }
  memdaMigrationLogState.delete(id);
  memdaMigrationLogState.set(id, { signature, loggedAtMs: nowMs });
  return true;
}

function _resetMemdaMigrationLogStateForTest() {
  memdaMigrationLogState.clear();
}

function setPromptsListOffThread(fn) { promptsListOffThread = typeof fn === 'function' ? fn : null; }
let promptExecutionStatsOffThread = null;
function setPromptExecutionStatsOffThread(fn) {
  srv.$set('promptExecutionStatsOffThread', typeof fn === 'function' ? fn : null);
}
let promptStatsOffThread = null;
function setPromptStatsOffThread(fn) {
  srv.$set('promptStatsOffThread', typeof fn === 'function' ? fn : null);
}
let controlSnapshotReader = null;
function setControlSnapshotReader(reader) {
  controlSnapshotReader = reader && typeof reader === 'object' ? reader : null;
}
let requestControlReader = null;
function setRequestControlReader(fn) {
  requestControlReader = typeof fn === 'function' ? fn : null;
}
let approvalDecisionExecutor = null;
function setApprovalDecisionExecutor(fn) {
  srv.$set('approvalDecisionExecutor', typeof fn === 'function' ? fn : null);
}
let liveHookParkResolver = null; // answers a live hook park's row; see _executeAndResolveApprovalDecisionRow
function setLiveHookParkResolver(fn) { srv.$set('liveHookParkResolver', typeof fn === 'function' ? fn : null); }
function _withActiveApprovalRead(action, result) {
  if (!result || !['pendingEscalations', 'approvalDecisions'].includes(action)) return result;
  return { ...result, rows: db.raw.overlayActiveApprovalRows(result.rows) };
}
async function _readRequestControl(action, input = {}) {
  if (requestControlReader) {
    const result = await requestControlReader(action, input);
    if (result != null) return _withActiveApprovalRead(action, result);
  } else if (!isMainThread || process.env.NODE_TEST_CONTEXT) {
    const { queryRequestControl } = require('./lib/request-control-query');
    // Production dispatches every action through workers/read-pool-worker.js's
    // _readonlyRoutedDb(), a domain-routing handle. This is the no-worker fallback (tests,
    // non-main threads without a dedicated read pool) — it must route the same way, or a
    // query against a flipped core/telemetry table throws `no such table` here even though
    // the same action succeeds in production. See db.js's getRoutedDb().
    return _withActiveApprovalRead(action, queryRequestControl(db.getRoutedDb(), action, input));
  }
  const error = new Error(`Interactive control read unavailable: ${action}`);
  error.code = 'CTM_REQUEST_CONTROL_UNAVAILABLE';
  throw error;
}
function _publishedControl(method, args, fallback) {
  if (controlSnapshotReader && typeof controlSnapshotReader[method] === 'function') {
    return controlSnapshotReader[method](...(args || []));
  }
  // Worker-local import code and isolated node:test fixtures retain the synchronous
  // db.js contract. A production main process must never silently reopen that path.
  if (!isMainThread || process.env.NODE_TEST_CONTEXT) return fallback();
  const error = new Error(`Published control snapshot is unavailable for ${method}`);
  error.code = 'CTM_CONTROL_SNAPSHOT_UNAVAILABLE';
  throw error;
}
function _getPublishedSetting(key, defaultValue) {
  return _publishedControl('getSetting', [key, defaultValue], () => db.getSetting(key, defaultValue));
}
function _getPublishedSettingsByPrefix(prefix) {
  return _publishedControl('getSettingsByPrefix', [prefix], () => db.getSettingsByPrefix(prefix));
}
function _getPublishedPermissionRules() {
  return _publishedControl('getPermissionRules', [], () => db.listPermissionRules());
}
function _getPublishedPermRules(opts = {}) {
  return _publishedControl('getPermRules', [opts], () => db.listPermRules(opts));
}
function _getPublishedAlwaysAskTools() {
  return _getPublishedPermRules().filter((row) => Number(row.always_ask) === 1).map((row) => row.rule);
}
let transcriptIngestRunner = null;
function setTranscriptIngestRunner(fn) {
  transcriptIngestRunner = typeof fn === 'function' ? fn : null;
}
let manualConversationImportRunner = null;
function setManualConversationImportRunner(fn) {
  srv.$set('manualConversationImportRunner', typeof fn === 'function' ? fn : null);
}
async function runTranscriptIngest(op, payload) {
  let result = null;
  if (transcriptIngestRunner) result = await transcriptIngestRunner(op, payload);
  // Conversation import itself runs in the DB-owner worker. Keeping that worker-local path
  // preserves its bounded catch-up behavior without ever opening the main process DB handle.
  else if (!isMainThread && op === 'catchUpTranscriptFiles') {
    result = catchUpTranscriptFiles(db.getDb(), { ...payload, coreDb: (payload && payload.coreDb) || db.getDomainDb('core') });
  }
  // Unit tests intentionally exercise importSessionFile against an isolated temp DB without
  // booting server.js or a worker. Keep that adapter explicit to Node's test runner; production
  // main-thread calls never receive an inline fallback.
  else if (process.env.NODE_TEST_CONTEXT && op === 'catchUpTranscriptFiles') {
    result = catchUpTranscriptFiles(db.getDb(), payload);
  }
  if (!result || typeof result !== 'object') return null;
  if (Array.isArray(result.fileResults) && result.fileResults.length === 1) {
    return result.fileResults[0];
  }
  return result;
}
const MOBILE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
let IMAGE_SERVE_DRAFT_FALLBACK; srv.$step(() => { (IMAGE_SERVE_DRAFT_FALLBACK = process.env.CTM_IMAGE_SERVE_DRAFT_FALLBACK !== '0'); }, 'const');
let TRANSCRIPT_IMPORT_MAX_BYTES; srv.$step(() => { (TRANSCRIPT_IMPORT_MAX_BYTES = Math.max(1024 * 1024, Number(process.env.CTM_TRANSCRIPT_IMPORT_MAX_BYTES || 10 * 1024 * 1024))); }, 'const');
const CONVERSATION_IMPORT_RETRY_AFTER_MS = 30 * 1000;
const BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES = 2 * 1024 * 1024;
// Per-session re-import debounce. An actively-typed session's JSONL grows on every keystroke turn,
// so it is "cacheBehind" (file > cached size) on practically every import tick — which made the
// importer re-process the WHOLE conversation (a worker write-lock hold of 0.2–1s for 16k-msg
// sessions) continuously, starving the main thread off-CPU on the shared lock and lagging the very
// Codex typing that triggered the re-import. Coalesce: once a session has been imported, don't
// re-import it on a small-growth ("cacheBehind") trigger again until either MIN_INTERVAL elapses or
// a large byte delta accrues. Urgent reasons (cold file, stale parser, missing model, linked-missing,
// shrink-after-change) are never debounced. Tunable; MIN_INTERVAL=0 disables.
let CONVERSATION_IMPORT_MIN_INTERVAL_MS; srv.$step(() => { (CONVERSATION_IMPORT_MIN_INTERVAL_MS = Math.max(0, Number(process.env.CTM_CONVERSATION_IMPORT_MIN_INTERVAL_MS ?? 8000))); }, 'const');
let CONVERSATION_IMPORT_FORCE_BYTES; srv.$step(() => { (CONVERSATION_IMPORT_FORCE_BYTES = Math.max(0, Number(process.env.CTM_CONVERSATION_IMPORT_FORCE_BYTES ?? 256 * 1024))); }, 'const');
const _lastConversationImportAt = new Map(); // sessionId → Date.now() of last completed import
let CACHE_BEHIND_LIVELOCK_LIMIT; srv.$step(() => { (CACHE_BEHIND_LIVELOCK_LIMIT = Math.max(1, Number(process.env.CTM_CONVERSATION_IMPORT_LIVELOCK_LIMIT ?? 5))); }, 'const');
let CACHE_BEHIND_LIVELOCK_WINDOW_MS; srv.$step(() => { (CACHE_BEHIND_LIVELOCK_WINDOW_MS = Math.max(1000, Number(process.env.CTM_CONVERSATION_IMPORT_LIVELOCK_WINDOW_MS ?? 60 * 60 * 1000))); }, 'const');
let CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS; srv.$step(() => { (CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS = Math.max(1000, Number(process.env.CTM_CONVERSATION_IMPORT_LIVELOCK_COOLDOWN_MS ?? 15 * 60 * 1000))); }, 'const');
const _cacheBehindLivelock = new Map(); // sessionId -> { firstAt, count, cooledUntil, lastStaleBytes, logged }
const ORPHAN_BAK_STATUS = 'orphan-bak';
let IMPORT_SKIPPED_TRANSCRIPT_STATUS; srv.$step(() => { (IMPORT_SKIPPED_TRANSCRIPT_STATUS = giantSessionLifecycle.IMPORT_SKIPPED_TRANSCRIPT_STATUS); }, 'const');
let GIANT_ARCHIVE_BYTES; srv.$step(() => { (GIANT_ARCHIVE_BYTES = Math.max(1024 * 1024, Number(process.env.CTM_TRANSCRIPT_ARCHIVE_BYTES ?? 1024 * 1024 * 1024))); }, 'const');
let GIANT_ARCHIVE_IDLE_MS; srv.$step(() => { (GIANT_ARCHIVE_IDLE_MS = Math.max(0, Number(process.env.CTM_TRANSCRIPT_ARCHIVE_IDLE_MS ?? 30 * 24 * 60 * 60 * 1000))); }, 'const');
let GIANT_WATCH_WARN_BYTES; srv.$step(() => { (GIANT_WATCH_WARN_BYTES = Math.max(1024 * 1024, Number(process.env.CTM_TRANSCRIPT_GIANT_WATCH_WARN_BYTES ?? 512 * 1024 * 1024))); }, 'const');
const _giantWatchWarned = new Set();

// Wall-clock slice budget for BACKGROUND (non-'high'-priority) transcript catch-up — see
// catchUpTranscriptFiles' own catchUpBudgetMs/assertCatchUpLive/budgetExceeded pattern in
// lib/transcript-store.js, which this feeds. Left unset (undefined) for targeted/high-priority
// interactive imports so opening a session keeps its existing (larger/uncapped) behavior.
const CONVERSATION_IMPORT_SLICE_BUDGET_DEFAULT_MS = 2000;
function _conversationImportSliceBudgetMs(priority) {
  if (String(priority || '').trim() === 'high') return undefined;
  const raw = Number(process.env.CTM_CONVERSATION_IMPORT_SLICE_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : CONVERSATION_IMPORT_SLICE_BUDGET_DEFAULT_MS;
}

// Proactive background catch-up (the debt-drain sweep) must not force-crawl a cold, giant,
// not-currently-open source — see giant-session-lifecycle.shouldDeferBackgroundIngest. This
// only gates the PROACTIVE path; a source still ingests fully, at full priority, the moment the
// user opens the session (requestTargetedConversationImport's 'high' lane never calls it).
const TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES_DEFAULT = 32 * 1024 * 1024;
function _backgroundTranscriptMaxBacklogBytes() {
  const raw = Number(process.env.CTM_TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES);
  return Number.isFinite(raw) && raw >= 0 ? raw : TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES_DEFAULT;
}
// 'active' for the defer check above is file-idle-recency, NOT debt.priority: an actively-
// growing live session (e.g. a giant Codex rollout still being appended to right now) is enrolled
// at priority=0 same as any other freshly-touched source, so a priority-based proxy would wrongly
// exempt it from deferral even though it's exactly the source giant _reindexDense used to choke
// on — except that's now fixed to be O(1) statements (see conversation-commit-kernel.js), so an
// actively-written giant source is cheap to ingest incrementally and must NOT be deferred either
// way. A genuinely cold giant backlog (file untouched for a while) should defer regardless of its
// debt priority.
const TRANSCRIPT_BACKGROUND_IDLE_MS_DEFAULT = 15 * 60 * 1000;
function _backgroundTranscriptIdleMs() {
  const raw = Number(process.env.CTM_TRANSCRIPT_BACKGROUND_IDLE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : TRANSCRIPT_BACKGROUND_IDLE_MS_DEFAULT;
}
// Hard backlog ceiling: a >=64MB remaining backlog defers from the background sweep no matter
// how recently the file was touched. An actively-growing giant (e.g. a live 712MB Codex rollout,
// mtime=now) is NOT "idle" by _backgroundTranscriptIdleMs' definition, so it would otherwise slip
// past the soft/idle-mtime defer above and still pay a background-sweep ingest attempt — at this
// scale that's a multi-second write-lock hold on the serial db-owner worker regardless of the
// session being live. Larger than TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES_DEFAULT on purpose: the
// soft/idle threshold (32MB) is for "small enough to trickle even if cold-but-not-ancient"; this
// ceiling (64MB) is "large enough that background must never touch it, active or not".
const TRANSCRIPT_BACKGROUND_HARD_DEFER_BYTES_DEFAULT = 64 * 1024 * 1024;
function _backgroundTranscriptHardDeferBytes() {
  const raw = Number(process.env.CTM_TRANSCRIPT_BACKGROUND_HARD_DEFER_BYTES);
  return Number.isFinite(raw) && raw >= 0 ? raw : TRANSCRIPT_BACKGROUND_HARD_DEFER_BYTES_DEFAULT;
}
// Idle-aware giant drain: the hard ceiling above is a permanent
// "never touch in the background" refusal — even a machine idle for days never drains a giant cold
// backlog; only opening the session ingests it. When this is on, a hard-ceiling hit is downgraded
// from "defer forever" to "defer unless the source is genuinely idle AND nothing pending/urgent is
// waiting", in which case it falls through to the SAME bounded/windowed import path already used
// below the ceiling (maxBytesPerFile-capped, one window per sweep, re-queued for the next tick).
// This does not change what a single sweep can do to memory — it only changes whether a cold giant
// backlog is allowed onto that already-safe path at all. Default ON; opt out with
// CTM_IMPORT_IDLE_GIANT_DRAIN=0 to restore the unconditional hard-defer.
let CONVERSATION_IMPORT_IDLE_GIANT_DRAIN; srv.$step(() => { (CONVERSATION_IMPORT_IDLE_GIANT_DRAIN = process.env.CTM_IMPORT_IDLE_GIANT_DRAIN !== '0'); }, 'const');
// Active-slice drain: the idle escape above needs !activeDebtSource, so an actively-growing source hard-defers forever; lets it fall through to one bounded window/pass instead. =0 restores.
let CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED; srv.$step(() => { (CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED = require('./lib/env-flags').boolFlag('CTM_IMPORT_ACTIVE_SLICE', true)); }, 'const');
const _deferredBackgroundIngestWarned = new Map();
const DEFERRED_BACKGROUND_RELOG_MS = 30 * 60 * 1000;
function _shouldLogDeferredBackground(key, now = Date.now()) {
  const id = String(key || '');
  const last = Number(_deferredBackgroundIngestWarned.get(id) || 0);
  if (last > 0 && now - last < DEFERRED_BACKGROUND_RELOG_MS) return false;
  _deferredBackgroundIngestWarned.set(id, now);
  if (_deferredBackgroundIngestWarned.size > 4096) {
    _deferredBackgroundIngestWarned.delete(_deferredBackgroundIngestWarned.keys().next().value);
  }
  return true;
}

// Event-driven (near-real-time) durable import. The 8s floor above exists to stop a hot session's
// rapid small appends from re-processing the WHOLE conversation each tick (the giant-transcript
// write-lock thrash). With blob retirement the common case is now an O(Δ) append (a tiny write on
// the low-priority lane), so when this is on we track the live tail at a short coalescing window —
// but ONLY for the cheap append path. A session that recently fell back to a FULL rebuild keeps the
// long floor so a rewrite-in-progress session can't thrash. DEFAULT ON; opt out with
// CTM_CONVERSATION_IMPORT_EVENT_DRIVEN=0 → exact legacy 8s/batch behavior.
function _conversationImportEventDrivenEnabled(raw) { return raw !== '0'; }
let CONVERSATION_IMPORT_EVENT_DRIVEN; srv.$step(() => { (CONVERSATION_IMPORT_EVENT_DRIVEN = _conversationImportEventDrivenEnabled(process.env.CTM_CONVERSATION_IMPORT_EVENT_DRIVEN)); }, 'const');
let CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS; srv.$step(() => { (CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS = Math.max(0, Number(
  process.env.CTM_CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS ?? 250))); }, 'const');
const _lastConversationFullRebuildAt = new Map(); // sessionId → Date.now() of last FULL rebuild
let CONVERSATION_CONVERGENCE_WINDOW_MS; srv.$step(() => { (CONVERSATION_CONVERGENCE_WINDOW_MS = Math.max(60 * 1000, Number(process.env.CTM_CONVERSATION_CONVERGENCE_WINDOW_MS || 60 * 60 * 1000))); }, 'const');
let CONVERSATION_CONVERGENCE_FULL_REBUILD_LIMIT; srv.$step(() => { (CONVERSATION_CONVERGENCE_FULL_REBUILD_LIMIT = Math.max(1, Number(process.env.CTM_CONVERSATION_CONVERGENCE_FULL_REBUILD_LIMIT || 3))); }, 'const');
const _conversationConvergence = new Map(); // sessionId -> counters + recent timestamps
const _nonDenseRepairState = new Map(); // sessionId -> { status, alarmLogged }

function _convergenceEntry(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  let entry = _conversationConvergence.get(id);
  if (!entry) {
    entry = {
      sessionId: id,
      fullRebuildCount: 0,
      appendRefusedCount: 0,
      fullRebuildTimestamps: [],
      appendRefusedTimestamps: [],
      lastFullRebuildAt: 0,
      lastAppendRefusedAt: 0,
      lastAppendRefusedReason: '',
      lastFullRebuildReason: '',
      lastConvergenceLogAt: 0,
    };
    _conversationConvergence.set(id, entry);
  }
  return entry;
}

function _pruneConvergenceWindow(list, now = Date.now()) {
  while (list.length && now - Number(list[0] || 0) > CONVERSATION_CONVERGENCE_WINDOW_MS) list.shift();
}

function _noteAppendRefused(sessionId, reason = '') {
  const now = Date.now();
  const entry = _convergenceEntry(sessionId);
  if (!entry) return null;
  entry.appendRefusedCount += 1;
  entry.appendRefusedTimestamps.push(now);
  _pruneConvergenceWindow(entry.appendRefusedTimestamps, now);
  entry.lastAppendRefusedAt = now;
  entry.lastAppendRefusedReason = String(reason || '').slice(0, 120);
  return entry;
}

function _noteFullRebuild(sessionId, reason = '') {
  const now = Date.now();
  const entry = _convergenceEntry(sessionId);
  if (!entry) return null;
  entry.fullRebuildCount += 1;
  entry.fullRebuildTimestamps.push(now);
  _pruneConvergenceWindow(entry.fullRebuildTimestamps, now);
  entry.lastFullRebuildAt = now;
  entry.lastFullRebuildReason = String(reason || '').slice(0, 120);
  const recent = entry.fullRebuildTimestamps.length;
  if (recent > CONVERSATION_CONVERGENCE_FULL_REBUILD_LIMIT
      && now - Number(entry.lastConvergenceLogAt || 0) > Math.min(10 * 60 * 1000, CONVERSATION_CONVERGENCE_WINDOW_MS)) {
    entry.lastConvergenceLogAt = now;
    console.warn(`[convergence] session=${String(sessionId).slice(0, 8)} full-rebuilds=${recent}/hr reason=${entry.lastFullRebuildReason || 'full-rebuild'}`);
  }
  return entry;
}

function getConversationImportConvergenceStats(sessionId) {
  const ids = sessionId
    ? [String(sessionId).trim()]
    : Array.from(_conversationConvergence.keys());
  const now = Date.now();
  const sessions = [];
  for (const id of ids.filter(Boolean)) {
    const entry = _conversationConvergence.get(id);
    if (!entry) {
      if (sessionId) sessions.push({
        sessionId: id,
        fullRebuildCount: 0,
        appendRefusedCount: 0,
        fullRebuildsInWindow: 0,
        appendRefusedInWindow: 0,
      });
      continue;
    }
    _pruneConvergenceWindow(entry.fullRebuildTimestamps, now);
    _pruneConvergenceWindow(entry.appendRefusedTimestamps, now);
    sessions.push({
      sessionId: id,
      fullRebuildCount: entry.fullRebuildCount,
      appendRefusedCount: entry.appendRefusedCount,
      fullRebuildsInWindow: entry.fullRebuildTimestamps.length,
      appendRefusedInWindow: entry.appendRefusedTimestamps.length,
      lastFullRebuildAt: entry.lastFullRebuildAt,
      lastAppendRefusedAt: entry.lastAppendRefusedAt,
      lastFullRebuildReason: entry.lastFullRebuildReason,
      lastAppendRefusedReason: entry.lastAppendRefusedReason,
      windowMs: CONVERSATION_CONVERGENCE_WINDOW_MS,
      fullRebuildLimit: CONVERSATION_CONVERGENCE_FULL_REBUILD_LIMIT,
    });
  }
  return sessionId ? (sessions[0] || null) : { sessions };
}

// Giant-session RESTART-freeze guard. When a chunked-route session's deferred per-message rows are
// still backfilling, the O(Δ) append fast-path refuses ('rows-not-appendable') and the caller would
// fall through to a multi-second full-rebuild blob re-parse — the giant-session restore freeze. We
// SKIP that rebuild while the rows backfill (the next tick's cheap append succeeds), but bound the
// deferral with a time window so a stuck/disabled backfill still eventually imports the tail.
const _fullRebuildDeferSince = new Map(); // sessionId → Date.now() of the FIRST deferred tick
function _fullRebuildDeferMaxMs() {
  const raw = Number(process.env.CTM_IMPORT_FULL_REBUILD_DEFER_MAX_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 120000; // 2 min: covers a normal backfill drain
}
function _noteFullRebuildDefer(id, now = Date.now()) { if (id && !_fullRebuildDeferSince.has(id)) _fullRebuildDeferSince.set(id, now); }
function _clearFullRebuildDefer(id) { if (id) _fullRebuildDeferSince.delete(id); }
function _fullRebuildDeferExpired(id, now = Date.now()) {
  const t = _fullRebuildDeferSince.get(id);
  return t != null && (now - t) >= _fullRebuildDeferMaxMs();
}

function _nonDenseRowStore(sessionId) {
  try {
    return typeof db.getSessionMessageRowsDensity === 'function'
      ? db.getSessionMessageRowsDensity(sessionId)
      : null;
  } catch {
    return null;
  }
}

function _maybeScheduleNonDenseRepair(sessionId, reason, opts = {}) {
  const id = String(sessionId || '').trim();
  if (!id || typeof conversationRepairScheduler !== 'function') return false;
  const prior = _nonDenseRepairState.get(id);
  if (prior) {
    if (prior.status === 'scheduled') return false;
    if (!prior.alarmLogged) {
      prior.alarmLogged = true;
      console.warn(`[convergence-alarm] sid=${id}`);
    }
    return false;
  }

  const state = { status: 'scheduled', alarmLogged: false };
  _nonDenseRepairState.set(id, state);
  try {
    const scheduled = conversationRepairScheduler(id, reason || 'rows-not-appendable-nondense', {
      cursorOnly: false,
      priority: 'low',
    });
    // Production returns the db-owner request promise. Tests/embedders that return a
    // plain boolean retain the scheduled state, which still enforces one flight per boot.
    if (scheduled && typeof scheduled.then === 'function') {
      Promise.resolve(scheduled).then((result) => {
        let converged = false;
        try {
          converged = (Array.isArray(result?.results)
            && result.results.some((item) => item && item.convergenceSignal))
            || _nonDenseRowStore(id)?.dense === true;
        } catch { /* expected: convergence signal lookup on the repair result may throw (missing/malformed result, non-dense store lookup failure); converged stays false and status falls to 'failed', the conservative outcome */ }
        state.status = converged ? 'repaired' : 'failed';
      }, () => {
        state.status = 'failed';
      });
    }
    console.warn(`[conversation-import] scheduled dense row repair sid=${id.slice(0, 8)} reason=${reason || 'rows-not-appendable'}`);
    return true;
  } catch (e) {
    state.status = 'failed';
    console.warn(`[conversation-import] failed to schedule dense row repair sid=${id.slice(0, 8)}: ${e.message}`);
    return false;
  }
}

// Pure decision: the debounce floor for a hot session's small-growth (append-eligible) re-import.
// Extracted so the rebuild-thrash guard is unit-testable without the import machinery.
function _conversationImportFloorMs({ eventDriven, baseFloorMs, eventFloorMs, lastRebuildAt, now }) {
  if (!eventDriven) return baseFloorMs;
  // Held back to the long floor only while a recent full rebuild is still "warm".
  const rebuiltRecently = lastRebuildAt > 0 && (now - lastRebuildAt) < baseFloorMs;
  return rebuiltRecently ? baseFloorMs : eventFloorMs;
}

function setDbMaintenanceRunner(fn) {
  srv.$set('dbMaintenanceRunner', typeof fn === 'function' ? fn : null);
}

function setConversationRepairScheduler(fn) {
  conversationRepairScheduler = typeof fn === 'function' ? fn : null;
}

function setConversationReader(fn) {
  srv.$set('conversationReader', typeof fn === 'function' ? fn : null);
}

function setImageSaveRunner(fn) {
  imageSaveRunner = typeof fn === 'function' ? fn : null;
}

function setImageMetricsRecorder(fn) {
  imageMetricsRecorder = typeof fn === 'function' ? fn : null;
}

// The main-process
// threadpool monitor's snapshot reader (server.js wires it to lib/host-threadpool-monitor.js).
// Sampled once per upload handler, at request start — that reading is what separates "our fs
// syscalls queued behind a wedged threadpool" from "the loop was descheduled".
function setThreadpoolStatusReader(fn) {
  _threadpoolStatusReader = typeof fn === 'function' ? fn : () => null;
}

function _tpOldestPendingMs() {
  let status = null;
  try { status = _threadpoolStatusReader(); } catch { /* expected: an unavailable monitor must never break an upload */ }
  const oldest = Number(status?.oldestPendingMs);
  return Number.isFinite(oldest) ? oldest : -1;
}

function _recordImageMetric(event) {
  try { return imageMetricsRecorder ? (imageMetricsRecorder(event) || {}) : {}; }
  catch { return {}; }
}

function setTerminalDraftRunner(fn) {
  terminalDraftRunner = typeof fn === 'function' ? fn : null;
}

function runTerminalDraft(op, payload) {
  if (terminalDraftRunner) return terminalDraftRunner(op, payload);
  const error = new Error('Terminal image draft service is unavailable');
  error.code = 'CTM_TERMINAL_DRAFT_UNAVAILABLE';
  throw error;
}

// The prompt harvester owns raw SQLite statements for its large batch operations.
// It is intentionally executed only by the DB-owner worker; request handlers must
// never fall back to calling it on the primary event loop.
function setHarvestRunner(fn) {
  harvestRunner = typeof fn === 'function' ? fn : null;
}
let setMemdaImportAuthorityResolver, setSessionDiagnosticRecorder, checkMemdaImportAuthorityOrSuperseded, _recordMemdaImportSourceSuperseded, _memdaSourceSupersededResult, _memdaRecordDiagnostic; srv.$step(() => { ({ setMemdaImportAuthorityResolver, setSessionDiagnosticRecorder, checkMemdaImportAuthorityOrSuperseded, recordMemdaImportSourceSuperseded: _recordMemdaImportSourceSuperseded, supersededResult: _memdaSourceSupersededResult, recordDiagnostic: _memdaRecordDiagnostic } = require('./lib/memda-import-source-authority')); }, 'const'); // lib/memda-import-source-authority.js — server.js wires these in at boot; recordDiagnostic threads into migrateMemdaHistorySessionV2 below
function runHarvestViaOwner(op, payload) {
  if (harvestRunner) return harvestRunner(op, payload);
  const error = new Error('Prompt harvest worker is unavailable');
  error.code = 'CTM_PROMPT_HARVEST_WORKER_UNAVAILABLE';
  throw error;
}

// deferRow is a legacy-compatible alias for whether a caller needs the projected
// image row id. With write-behind enabled every upload completes from the durable
// filesystem+journal plane; row-id callers await an urgent projection afterward.
async function saveImageViaOwner(promptId, buffer, filename, mimeType, deferRow = false, options = {}) {
  if (imageSaveRunner) {
    return await imageSaveRunner({ promptId, buffer, filename, mimeType, deferRow, ...options });
  }
  return await db.saveImageDecoupled(promptId, buffer, filename, mimeType, { deferRow });
}

// Measurement scaffolding for "image paste sometimes takes a long time". Logs one
// `[img-upload]` line per save (→ ctm.log) and returns the result with the internal
// `_timing` stripped so it isn't sent to the client.
//
// Every slow second is NAMED. `roundTripMs` is the full saveImageViaOwner call;
// `bodyMs` is the request body (or file) read; the blob stages (open/write/fsync/close/rename/
// dirSync) and `journalMs` come from lib/media-store.js's own measurement; `queueMs` is the
// residual that is none of those (lane wait + row projection). `stall=<overlapMs>/<signal>` is the
// main-loop block time that overlapped this request's whole span — a request that took 2.8 s
// because the HOST descheduled the loop is reported as such, not as slow code.
// Missing stages print `-`; nothing here is a fabricated 0.
function _logImageTiming(label, meta, result) {
  try {
    const t = (result && result._timing) || {};
    const num = (value) => (value == null || !Number.isFinite(Number(value)) ? '-' : Math.round(Number(value)));
    const blobStageKeys = ['openMs', 'writeMs', 'fsyncMs', 'closeMs', 'renameMs', 'dirSyncMs'];
    const blobTimed = blobStageKeys.some(key => Number.isFinite(Number(t[key])));
    const blobMs = blobTimed
      ? blobStageKeys.reduce((sum, key) => sum + Math.max(0, Number(t[key]) || 0), 0)
      : (Number.isFinite(Number(t.blobMs)) ? Math.round(Number(t.blobMs)) : null);
    const rt = Number.isFinite(Number(meta.roundTripMs)) ? Number(meta.roundTripMs) : null;
    const bodyMs = Number.isFinite(Number(meta.bodyMs)) ? Number(meta.bodyMs) : 0;
    const hashMs = Number.isFinite(Number(t.hashMs)) ? Number(t.hashMs) : 0;
    const journalMs = Number.isFinite(Number(t.journalMs)) ? Number(t.journalMs) : 0;
    const queueMs = rt == null
      ? null
      : Math.max(0, Math.round(rt - bodyMs - hashMs - (blobMs || 0) - journalMs));
    const bytes = meta.bytes != null ? meta.bytes : (t.bytes != null ? t.bytes : '?');
    const writeValue = Number.isFinite(Number(t.writeMs)) ? Math.round(Number(t.writeMs)) : '-';
    const stall = perfTracker.eventLoopBlockOverlap(meta.startedAtMs, Date.now());
    // `path` (caller source, e.g. terminal/prompt/mobile) + `defer` (whether the
    // caller waited for row projection) disambiguate which upload route a slow
    // line came from. The blob+journal path is filesystem-first in both cases;
    // a slow line with defer=0 is a route that intentionally awaits the row (prompt
    // editor / feedback).
    const deferMark = (meta.defer != null) ? (meta.defer ? 1 : 0) : (t.deferred ? 1 : null);
    const tpOldestMs = Number.isFinite(Number(meta.tpOldestMs)) ? Number(meta.tpOldestMs) : -1;
    const diagnostics = _recordImageMetric({
      source: meta.source || label,
      latencyMs: rt == null ? 0 : rt,
      ok: true,
      bytes: Number(bytes) || 0,
      stallOverlapMs: stall.overlapMs,
      stallSignal: stall.dominantSignal,
    });
    console.log(
      `[img-upload] ${label} bytes=${bytes}`
      + (meta.source ? ` path=${meta.source}` : '')
      + (deferMark != null ? ` defer=${deferMark}` : '')
      + (rt != null ? ` roundTripMs=${Math.round(rt)}` : '')
      + ` bodyMs=${num(meta.bodyMs)}`
      + ` hashMs=${num(t.hashMs)}`
      + ` blobMs=${blobMs == null ? '-' : blobMs}`
      + ` open=${num(t.openMs)}`
      + ` write=${writeValue}${t.wrote === false ? '(dedup)' : ''}`
      + ` fsync=${num(t.fsyncMs)}`
      + ` close=${num(t.closeMs)}`
      + ` rename=${num(t.renameMs)}`
      + ` dirSync=${num(t.dirSyncMs)}`
      + ` journalMs=${num(t.journalMs)}`
      + ` queueMs=${queueMs == null ? '-' : queueMs}`
      + ` stall=${stall.overlapMs}/${stall.dominantSignal || 'none'}`
      + ` tpOldestMs=${tpOldestMs}`
      + ` lane=${diagnostics.lane || 'filesystem'}`
      + ` laneDepth=${Number(diagnostics.laneDepth || 0)}`
      + ` journalLagMs=${Number(diagnostics.journalLagMs || 0)}`
    );
  } catch { /* never let logging break an upload */ }
  if (result && result._timing) { const r = { ...result }; delete r._timing; return r; }
  return result;
}

// Embed a prompt (async, fire-and-forget)
async function _embedPrompt(promptId, title, content) {
  try {
    await memdaClient.requestJson('/api/memda/prompt-embeddings/upsert', {
      method: 'POST',
      body: { promptId: String(promptId), title, content },
    });
  } catch { /* embedding failures are non-critical */ }
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let bytes = 0; // bytes, decoded once at end: a split multi-byte char stays intact
    req.on('data', chunk => {
      chunks.push(Buffer.from(chunk)); bytes += chunks[chunks.length - 1].length;
      if (bytes > limit) {
        const error = tagRouteValidationError(new Error('Body too large'), {
          code: 'PAYLOAD_TOO_LARGE',
          error: 'payload_too_large',
          status: 413,
        });
        req.destroy();
        reject(error);
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(tagRouteValidationError(error, {
          code: 'INVALID_BODY',
          error: 'invalid_body',
          status: 400,
        }));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, limit = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let ended = false;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const abort = () => {
      const error = new Error('Client aborted image upload');
      error.code = 'CTM_UPLOAD_ABORTED';
      error.status = 499;
      fail(error);
    };
    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        const error = tagRouteValidationError(new Error('Body too large'), {
          code: 'PAYLOAD_TOO_LARGE',
          error: 'payload_too_large',
          status: 413,
        });
        fail(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      ended = true;
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', abort);
    req.on('close', () => {
      if (!ended && req.complete !== true) abort();
    });
    req.on('error', fail);
  });
}

function jsonResponse(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function listReadResponse(res, result) {
  const rows = Array.isArray(result)
    ? result
    : (result && Array.isArray(result.rows) ? result.rows : null);
  if (!rows) return false;
  const headers = { 'Content-Type': 'application/json' };
  if (!Array.isArray(result) && result.stale === true) headers['X-CTM-Stale'] = '1';
  res.writeHead(200, headers);
  res.end(JSON.stringify(rows));
  return true;
}

function promptRouteError(res, error, options = {}) {
  return routeError(res, res?._ctmRouteScope || 'api-prompts', error, options);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withSqliteBusyRetry(fn, { timeoutMs = 12000, delayMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const result = await fn();
      return result;
    } catch (err) {
      if (classifySqliteError(err) !== 'sqlite_busy' || Date.now() >= deadline) throw err;
      await sleep(delayMs);
    }
  }
}

function handlePromptApi(req, res, url, deps = {}) {
  const p = url.pathname;
  const m = req.method;
  res._ctmRouteScope = `${m} ${p}`;

  // --- Claude Desktop → Code conversion (snapshot-and-fork) ---
  if (p === '/api/claude-desktop/forks' && m === 'GET') return handleListDesktopForks(req, res);
  if (p === '/api/claude-desktop/convert' && m === 'POST') return handleConvertDesktopSession(req, res, deps);

  // --- Prompts ---
  if (p === '/api/prompts' && m === 'GET') return handleListPrompts(req, res, url);
  if (p === '/api/prompts' && m === 'POST') return handleCreatePrompt(req, res);
  if (p.match(/^\/api\/prompts\/\d+$/) && m === 'GET') return handleGetPrompt(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+$/) && m === 'PUT') return handleUpdatePrompt(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+$/) && m === 'DELETE') return handleDeletePrompt(req, res, url);
  if (p === '/api/prompts/reorder' && m === 'POST') return handleReorderPrompts(req, res);
  if (p === '/api/prompts/ai-search' && m === 'POST') return handleAiSearch(req, res);
  if (p.match(/^\/api\/prompts\/\d+\/duplicate$/) && m === 'POST') return handleDuplicatePrompt(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+\/versions$/) && m === 'GET') return handleGetVersions(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+\/restore$/) && m === 'POST') return handleRestoreVersion(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+\/usage$/) && m === 'GET') return handleGetUsage(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+\/usage$/) && m === 'POST') return handleTrackUsage(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+\/usage\/sessions$/) && m === 'GET') return handleGetUsageSessions(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+\/children$/) && m === 'GET') return handleListChildren(req, res, url);
  if (p.match(/^\/api\/prompts\/\d+\/parent$/) && m === 'PUT') return handleSetParent(req, res, url);
  if (p === '/api/prompts/create-group' && m === 'POST') return handleCreateGroup(req, res);

  // --- Folders ---
  if (p === '/api/folders' && m === 'GET') return handleListFolders(req, res);
  if (p === '/api/folders' && m === 'POST') return handleCreateFolder(req, res);
  if (p.match(/^\/api\/folders\/\d+$/) && m === 'PUT') return handleUpdateFolder(req, res, url);
  if (p.match(/^\/api\/folders\/\d+$/) && m === 'DELETE') return handleDeleteFolder(req, res, url);
  if (p === '/api/folders/reorder' && m === 'POST') return handleReorderFolders(req, res);

  // --- Images ---
  if (p === '/api/images/upload' && m === 'POST') return handleUploadImage(req, res, url);
  if (/^\/api\/sessions\/[^/]+\/image-drafts(?:\/[^/]+(?:\/content|\/delivery|\/freeze|\/submit|\/retry)?)?$/.test(p)) {
    const route = _terminalDraftRoute(url); // A MIRROR id is answered by the box; a local id takes the same-tick path
    if (!route || !remoteSessionForward.isMirrorSessionRequest(req, url, route.sessionId)) return handleTerminalImageDraft(req, res, url);
    return remoteSessionForward.maybeForwardSessionRequest(req, res, url, route.sessionId)
      .then((forwarded) => (forwarded ? undefined : handleTerminalImageDraft(req, res, url)));
  }
  if (p === '/api/images/ingest-path' && m === 'POST') return handleIngestImagePath(req, res);
  // The session id rides the
  // QUERY (`session_id`), so an upload that names a BOX-owned session is stream-forwarded to the box
  // that runs the agent — the path it returns must exist on THAT filesystem. No `session_id` (Memda
  // chat) or a local id misses the forward and keeps today's anchor-local upload, byte-identical.
  if (p === '/api/mobile/attachments/upload' && m === 'POST') {
    return remoteSessionForward.serveMirrorOrLocal(req, res, url, url.searchParams.get('session_id') || '', (r, s, u) => handleUploadMobileAttachment(r, s, u));
  }
  // Session-scoped so a MIRROR id is answered by the box.
  const imageRefsMatch = /^\/api\/sessions\/([^/]+)\/image-refs$/.exec(p);
  if (imageRefsMatch && m === 'POST') {
    let sessionId = '';
    try { sessionId = decodeURIComponent(imageRefsMatch[1]); } catch { return jsonResponse(res, 400, { error: 'Invalid session id' }); }
    if (!remoteSessionForward.isMirrorSessionRequest(req, url, sessionId)) return handleSessionImageRefs(req, res, sessionId);
    return remoteSessionForward.maybeForwardSessionRequest(req, res, url, sessionId)
      .then((forwarded) => (forwarded ? undefined : handleSessionImageRefs(req, res, sessionId)));
  }
  if (p.match(/^\/api\/images\/\d+$/) && m === 'GET') return handleGetImage(req, res, url);
  if (p.match(/^\/api\/images\/\d+\/annotations$/) && m === 'PUT') return handleUpdateAnnotations(req, res, url);
  if (p.match(/^\/api\/images\/\d+$/) && m === 'DELETE') return handleDeleteImage(req, res, url);
  if (p.match(/^\/api\/images\/file\//)) return handleServeImage(req, res, url);

  // --- Chains ---
  if (p === '/api/chains' && m === 'GET') return handleListChains(req, res);
  if (p === '/api/chains' && m === 'POST') return handleCreateChain(req, res);
  if (p.match(/^\/api\/chains\/\d+$/) && m === 'GET') return handleGetChain(req, res, url);
  if (p.match(/^\/api\/chains\/\d+$/) && m === 'PUT') return handleUpdateChain(req, res, url);
  if (p.match(/^\/api\/chains\/\d+$/) && m === 'DELETE') return handleDeleteChain(req, res, url);

  // --- Permissions ---
  if (p === '/api/permissions/rules' && m === 'GET') return handleListPermRules(req, res);
  if (p === '/api/permissions/rules' && m === 'POST') return handleUpsertPermRule(req, res);
  if (p.match(/^\/api\/permissions\/rules\/\d+$/) && m === 'DELETE') return handleDeletePermRule(req, res, url);
  if (p === '/api/permissions/log' && m === 'GET') return handleListPermLog(req, res, url);

  // --- Session Conversations ---
  if (p === '/api/conversations' && m === 'GET') return (handleListConversations.fleet ||= require('./lib/fleet-session-lists').fleetRouted('GET /api/conversations', handleListConversations, require('./lib/fleet-conversation-route').conversationsFleetSpec))(req, res, url); // fleet wrapped once
  if (p === '/api/conversations/import' && m === 'POST') return handleImportConversations(req, res);
  if (p.match(/^\/api\/conversations\/[a-f0-9-]+$/) && m === 'GET') return (handleGetConversation.byMachine ||= require('./lib/remote-machine-proxy').machineRouted('GET /api/conversations/:id', handleGetConversation))(req, res, url); // fleet ?machine= -> owner box

  // --- Templates ---
  if (p === '/api/templates' && m === 'GET') return handleListTemplates(req, res);
  if (p === '/api/templates' && m === 'POST') return handleCreateTemplate(req, res);
  if (p.match(/^\/api\/templates\/\d+$/) && m === 'GET') return handleGetTemplate(req, res, url);
  if (p.match(/^\/api\/templates\/\d+$/) && m === 'DELETE') return handleDeleteTemplate(req, res, url);

  // --- Prompt Usage by Session ---
  if (p === '/api/session-prompts' && m === 'GET') return handleSessionPrompts(req, res, url);
  if (p === '/api/resource-links' && m === 'GET') return handleResourceLinks(req, res, url);
  if (p === '/api/resource-views' && m === 'GET') return handleResourceViews(req, res, url);

  // --- Settings ---
  if (p === '/api/settings' && m === 'GET') return handleGetSettings(req, res, url);
  if (p === '/api/settings' && m === 'PUT') return handlePutSettings(req, res);

  // --- Screenshot --- (the recent-capture ring, so a page that missed the broadcast still finds the shot)
  if (p === '/api/screenshot' && m === 'POST') return handleScreenshot(req, res); if (p === '/api/screenshot/recent' && m === 'GET') return require('./lib/screenshot-recent').handleScreenshotRecent(req, res); if (p.match(/^\/api\/screenshot\/recent\/[^/]+\/ack$/) && m === 'POST') return require('./lib/screenshot-recent').handleScreenshotRecentAck(req, res, url);

  // --- Global Hotkey ---
  if (p === '/api/hotkey/status' && m === 'GET') return handleHotkeyStatus(req, res);
  if (p === '/api/hotkey/install' && m === 'POST') return handleHotkeyInstall(req, res);
  if (p === '/api/hotkey/uninstall' && m === 'POST') return handleHotkeyUninstall(req, res);

  // --- Backups ---
  if (p === '/api/backups' && m === 'GET') return handleListBackups(req, res);
  if (p === '/api/backups' && m === 'POST') return handleCreateBackup(req, res);
  if (p === '/api/backups/restore' && m === 'POST') return handleRestoreBackup(req, res);
  if (p.match(/^\/api\/backups\/[^/]+$/) && m === 'DELETE') return handleDeleteBackup(req, res, url);
  if (p === '/api/storage/locations' && m === 'GET') return handleGetStorageLocations(req, res);
  if (p === '/api/storage/backup-dirs' && m === 'PUT') return handlePutBackupDirs(req, res);
  if (p === '/api/storage/migration/preview' && m === 'POST') return handlePreviewStorageMigration(req, res);
  if (p === '/api/storage/migration/apply' && m === 'POST') return handleApplyStorageMigration(req, res);

  // --- Tool Permissions (Claude Code native) ---
  if (p === '/api/tool-permissions/scan' && m === 'POST') return handleScanToolUsage(req, res);
  if (p === '/api/tool-permissions/scan-cache' && m === 'GET') return handleGetScanCache(req, res);
  if (p === '/api/tool-permissions/rules' && m === 'GET') return handleGetToolPermRules(req, res);
  if (p === '/api/tool-permissions/rules' && m === 'POST') return handleSetToolPermRules(req, res);
  if (p === '/api/tool-permissions/projects' && m === 'GET') return handleGetProjects(req, res);
  if (p === '/api/tool-permissions/always-ask' && m === 'GET') return handleGetAlwaysAsk(req, res);
  if (p === '/api/tool-permissions/always-ask' && m === 'POST') return handleSetAlwaysAsk(req, res);
  if (p === '/api/tool-permissions/cache' && m === 'GET') return handleGetPermCache(req, res);
  if (p === '/api/tool-permissions/ai-suggest' && m === 'POST') return handlePermAISuggest(req, res);

  // --- Auto Approvals ---
  if (p === '/api/auto-approvals' && m === 'GET') return handleListAutoApprovals(req, res);
  if (p === '/api/auto-approvals' && m === 'POST') return handleUpsertAutoApproval(req, res);
  if (p === '/api/auto-approvals/scan' && m === 'POST') return handleScanAutoApprovals(req, res);
  if (p === '/api/auto-approvals/toggle' && m === 'POST') return handleToggleAutoApproval(req, res);
  if (p.match(/^\/api\/auto-approvals\/\d+$/) && m === 'DELETE') {
    const aaId = parseInt(p.split('/').pop());
    return handleDeleteAutoApproval(req, res, aaId);
  }

  // --- Approval Rules (AI Agent) ---
  if (p === '/api/approval-rules' && m === 'GET') return handleListApprovalRules(req, res);
  if (p === '/api/approval-rules' && m === 'POST') return handleUpsertApprovalRule(req, res);
  if (p === '/api/approval-rules/toggle' && m === 'POST') return handleToggleApprovalRule(req, res);
  if (p.match(/^\/api\/approval-rules\/\d+$/) && m === 'DELETE') {
    return handleDeleteApprovalRule(req, res, parseInt(p.split('/').pop()));
  }
  if (p === '/api/approval-decisions' && m === 'GET') return handleListApprovalDecisions(req, res);
  if (p.match(/^\/api\/approval-decisions\/\d+\/resolve$/) && m === 'POST') {
    return handleResolveApprovalDecision(req, res, parseInt(p.split('/')[3]));
  }

  // --- Escalation review (grouped "Needs Review" surface in the Permission page) ---
  if (p === '/api/approval-escalations' && m === 'GET') return handleListEscalations(req, res);
  if (p === '/api/approval-escalations/resolve' && m === 'POST') return handleResolveEscalations(req, res);

  // --- Dangerous-command blocklist (opt-in safety net) ---
  if (p === '/api/approval/blocklist' && m === 'GET') return handleGetBlocklist(req, res);
  if (p === '/api/approval/blocklist' && m === 'POST') return handleSetBlocklistEnabled(req, res);

  // --- Status-change hooks (idle/busy/waiting_input) ---
  if (p === '/api/hooks/status' && m === 'GET') return handleGetStatusHooks(req, res);
  if (p === '/api/hooks/status' && m === 'PUT') return handlePutStatusHooks(req, res);

  // --- Prompt Queue ---
  if (p === '/api/queues' && m === 'GET') return handleListQueues(req, res);
  if (p === '/api/queues' && m === 'POST') return handleCreateQueue(req, res);
  const queueLinkedMatch = p.match(/^\/api\/queue-linked-prompts\/(\d+)$/);
  if (queueLinkedMatch && m === 'GET') return handleGetQueueLinkedItems(req, res, parseInt(queueLinkedMatch[1]));
  if (queueLinkedMatch && m === 'DELETE') return handleDeleteQueueLinkedItems(req, res, parseInt(queueLinkedMatch[1]));
  const draftMatch = p.match(/^\/api\/queue-draft\/([^/]+)$/);
  if (draftMatch && m === 'GET') return handleGetQueueDraft(req, res, draftMatch[1]);
  if (draftMatch && m === 'PUT') return handleSaveQueueDraft(req, res, draftMatch[1]);
  if (draftMatch && m === 'DELETE') return handleDeleteQueueDraft(req, res, draftMatch[1]);
  // --- Memda composer draft (DB-backed so a reload doesn't lose an unsent
  // message — see public/js/memda-draft-policy.js for the client-side
  // adoption/save policy this pairs with).
  const memdaDraftMatch = p.match(/^\/api\/memda-draft\/([^/]+)$/);
  if (memdaDraftMatch && m === 'GET') return handleGetMemdaDraft(req, res, memdaDraftMatch[1]);
  // POST is accepted as a save alias: the client's unload-time flush uses
  // navigator.sendBeacon, which can only issue POST.
  if (memdaDraftMatch && (m === 'PUT' || m === 'POST')) return handleSaveMemdaDraft(req, res, memdaDraftMatch[1]);
  if (memdaDraftMatch && m === 'DELETE') return handleDeleteMemdaDraft(req, res, memdaDraftMatch[1]);
  const queueMatch = p.match(/^\/api\/queues\/([^/]+)$/);
  const queueActionMatch = p.match(/^\/api\/queues\/([^/]+)\/(start|pause|resume|next|skip|stop|mode|remove|reorder)$/);
  if (queueMatch && !queueActionMatch && m === 'GET') return handleGetQueue(req, res, queueMatch[1]);
  if (queueMatch && !queueActionMatch && m === 'DELETE') return handleDeleteQueue(req, res, queueMatch[1]);
  if (queueActionMatch && m === 'POST') return handleQueueAction(req, res, queueActionMatch[1], queueActionMatch[2]);

  // --- Harvest & Autocomplete & Copilot ---
  if (p === '/api/harvest/preview' && m === 'GET') return handleHarvestPreview(req, res);
  if (p === '/api/harvest' && m === 'POST') return handleRunHarvest(req, res);
  if (p === '/api/autocomplete' && m === 'GET') return handleAutocomplete(req, res, url);
  if (p === '/api/palette' && m === 'GET') return handlePalette(req, res, url);
  if (p === '/api/ghost-complete' && m === 'GET') return handleGhostComplete(req, res, url);
  if (p === '/api/similar' && m === 'GET') return handleSimilarPrompts(req, res, url);
  if (p === '/api/patterns' && m === 'GET') return handleListPatterns(req, res);
  if (p === '/api/patterns/detect' && m === 'POST') return handleDetectPatterns(req, res);
  if (p === '/api/copilot/suggest' && m === 'POST') return handleCopilotSuggest(req, res);
  if (p === '/api/copilot/chat' && m === 'POST') return handleCopilotChat(req, res);
  if (p === '/api/prompt-quality' && m === 'GET') return handlePromptQuality(req, res, url);
  if (p === '/api/prompt-execution-pairs' && m === 'GET') return handleListExecutionPairs(req, res, url);
  if (p === '/api/prompt-execution-sessions' && m === 'GET') return handleListExecutionSessions(req, res, url);
  if (p === '/api/prompt-executions' && m === 'GET') return handleListExecutions(req, res, url);
  if (p === '/api/prompt-executions/stats' && m === 'GET') return handlePromptExecutionStats(req, res);
  const execSessionMatch = p.match(/^\/api\/prompt-executions\/session\/([^/]+)$/);
  if (execSessionMatch && m === 'GET') return handleSessionExecutions(req, res, execSessionMatch[1]);
  const execOutcomeMatch = p.match(/^\/api\/prompt-executions\/(\d+)\/outcome$/);
  if (execOutcomeMatch && m === 'POST') return handleSetOutcome(req, res, parseInt(execOutcomeMatch[1]));
  const promptSessionsMatch = p.match(/^\/api\/prompts\/(\d+)\/sessions$/);
  if (promptSessionsMatch && m === 'GET') return handlePromptSessions(req, res, parseInt(promptSessionsMatch[1]));
  if (p === '/api/frequent-questions' && m === 'GET') return handleFrequentQuestions(req, res, url);
  if (p === '/api/lifecycle/refresh' && m === 'POST') return handleLifecycleRefresh(req, res);
  if (p === '/api/effectiveness/update' && m === 'POST') return handleUpdateEffectiveness(req, res);
  if (p === '/api/prompt-context' && m === 'POST') return handlePromptContext(req, res);
  if (p === '/api/session-trajectory' && m === 'GET') return handleSessionTrajectory(req, res, url);

  // --- Prompt Intelligence (auto-tag, domain stats, hybrid search, skills) ---
  if (p === '/api/prompts/auto-tag' && m === 'POST') return handleAutoTagPrompts(req, res);
  if (p === '/api/prompts/domain-stats' && m === 'GET') return handleDomainStats(req, res);
  if (p === '/api/prompts/hybrid-search' && m === 'GET') return handleHybridSearch(req, res, url);
  if (p === '/api/prompts/improve' && m === 'POST') return handleImprovePrompt(req, res);
  if (p === '/api/skills/autocomplete' && m === 'GET') return handleSkillAutocomplete(req, res, url);
  if (p === '/api/skills/resolve-intent' && m === 'GET') return handleSkillResolveIntent(req, res, url);
  if (p === '/api/harvest/stats' && m === 'GET') return handleHarvestStats(req, res);
  if (p === '/api/prompts/pattern-suggestions' && m === 'GET') return handlePatternSuggestions(req, res);

  return false;
}

// --- Prompts ---
async function handleListPrompts(req, res, url) {
  const opts = {};
  if (url.searchParams.has('folder_id')) opts.folder_id = parseInt(url.searchParams.get('folder_id'));
  if (url.searchParams.has('context_type')) opts.context_type = url.searchParams.get('context_type');
  if (url.searchParams.has('search')) opts.search = url.searchParams.get('search');
  if (url.searchParams.has('starred')) opts.starred = true;
  if (url.searchParams.has('lifecycle_status')) opts.lifecycle_status = url.searchParams.get('lifecycle_status');
  if (url.searchParams.has('include_children')) opts.include_children = true;
  if (url.searchParams.has('limit')) opts.limit = parseInt(url.searchParams.get('limit'));
  if (url.searchParams.has('offset')) opts.offset = parseInt(url.searchParams.get('offset'));
  try {
    if (!promptsListOffThread) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
    const result = await promptsListOffThread(opts);
    if (!listReadResponse(res, result)) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
  } catch (error) {
    routeError(res, 'GET /api/prompts', error);
  }
}

// Convert a read-only Claude Desktop conversation into a resumable Claude Code session.
// Thin HTTP wrapper around lib/desktop-fork.convertDesktopConversation; `deps` is injectable
// for unit tests (defaults to the real Desktop cache + fork orchestrator).
const DESKTOP_CACHE_ONLY_MESSAGE =
  'Claude Desktop has only cached this conversation in the recent list — the full transcript ' +
  'is not in the local cache yet. Open the conversation in Claude Desktop once, then rescan, ' +
  'before converting it to a Claude Code session.';

// List Desktop conversations that already have a live Claude Code fork, so the client can
// flip "Convert" → "Resume fork" per conversation. Excludes forks whose transcript was
// deleted (those should re-offer conversion). `deps` injectable for tests.
async function handleListDesktopForks(req, res, deps = {}) {
  let rows;
  try {
    rows = deps.db
      ? (deps.db.listDesktopForks() || [])
      : ((await _readRequestControl('desktopForks')).rows || []);
  } catch (e) {
    return promptRouteError(res, e, { payload: { error: 'list_failed' } });
  }
  let liveRows = rows;
  if (deps.db) {
    const pathExists = deps.pathExists || (async (filePath) => (await transcriptSource.statTranscript(filePath)).exists);
    const existence = await Promise.all(rows.map((row) => (
      row.jsonlPath ? pathExists(row.jsonlPath) : Promise.resolve(false)
    )));
    liveRows = rows.filter((_row, index) => existence[index]);
  }
  const forks = liveRows.map((f) => ({
    desktopUuid: f.desktopUuid,
    forkSessionId: f.forkSessionId,
    cwd: f.projectPath || '',
  }));
  return jsonResponse(res, 200, { forks });
}
// @a4-epilogue-begin
srv.$provide({
  get dbMaintenanceRunner() { return dbMaintenanceRunner; }, set dbMaintenanceRunner(v) { dbMaintenanceRunner = v; },
  get conversationReader() { return conversationReader; }, set conversationReader(v) { conversationReader = v; },
  get _memdaMigrationMadeProgress() { return _memdaMigrationMadeProgress; },
  get _shouldLogMemdaMigrationStep() { return _shouldLogMemdaMigrationStep; },
  get _resetMemdaMigrationLogStateForTest() { return _resetMemdaMigrationLogStateForTest; },
  get setPromptsListOffThread() { return setPromptsListOffThread; },
  get promptExecutionStatsOffThread() { return promptExecutionStatsOffThread; }, set promptExecutionStatsOffThread(v) { promptExecutionStatsOffThread = v; },
  get setPromptExecutionStatsOffThread() { return setPromptExecutionStatsOffThread; },
  get promptStatsOffThread() { return promptStatsOffThread; }, set promptStatsOffThread(v) { promptStatsOffThread = v; },
  get setPromptStatsOffThread() { return setPromptStatsOffThread; },
  get setControlSnapshotReader() { return setControlSnapshotReader; },
  get setRequestControlReader() { return setRequestControlReader; },
  get approvalDecisionExecutor() { return approvalDecisionExecutor; }, set approvalDecisionExecutor(v) { approvalDecisionExecutor = v; },
  get setApprovalDecisionExecutor() { return setApprovalDecisionExecutor; },
  get liveHookParkResolver() { return liveHookParkResolver; }, set liveHookParkResolver(v) { liveHookParkResolver = v; },
  get setLiveHookParkResolver() { return setLiveHookParkResolver; },
  get _readRequestControl() { return _readRequestControl; },
  get _getPublishedSetting() { return _getPublishedSetting; },
  get _getPublishedSettingsByPrefix() { return _getPublishedSettingsByPrefix; },
  get _getPublishedPermissionRules() { return _getPublishedPermissionRules; },
  get _getPublishedPermRules() { return _getPublishedPermRules; },
  get _getPublishedAlwaysAskTools() { return _getPublishedAlwaysAskTools; },
  get setTranscriptIngestRunner() { return setTranscriptIngestRunner; },
  get manualConversationImportRunner() { return manualConversationImportRunner; }, set manualConversationImportRunner(v) { manualConversationImportRunner = v; },
  get setManualConversationImportRunner() { return setManualConversationImportRunner; },
  get runTranscriptIngest() { return runTranscriptIngest; },
  get MOBILE_ATTACHMENT_MAX_BYTES() { return MOBILE_ATTACHMENT_MAX_BYTES; },
  get IMAGE_SERVE_DRAFT_FALLBACK() { return IMAGE_SERVE_DRAFT_FALLBACK; },
  get TRANSCRIPT_IMPORT_MAX_BYTES() { return TRANSCRIPT_IMPORT_MAX_BYTES; },
  get CONVERSATION_IMPORT_RETRY_AFTER_MS() { return CONVERSATION_IMPORT_RETRY_AFTER_MS; },
  get BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES() { return BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES; },
  get CONVERSATION_IMPORT_MIN_INTERVAL_MS() { return CONVERSATION_IMPORT_MIN_INTERVAL_MS; },
  get CONVERSATION_IMPORT_FORCE_BYTES() { return CONVERSATION_IMPORT_FORCE_BYTES; },
  get _lastConversationImportAt() { return _lastConversationImportAt; },
  get CACHE_BEHIND_LIVELOCK_LIMIT() { return CACHE_BEHIND_LIVELOCK_LIMIT; },
  get CACHE_BEHIND_LIVELOCK_WINDOW_MS() { return CACHE_BEHIND_LIVELOCK_WINDOW_MS; },
  get CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS() { return CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS; },
  get _cacheBehindLivelock() { return _cacheBehindLivelock; },
  get ORPHAN_BAK_STATUS() { return ORPHAN_BAK_STATUS; },
  get IMPORT_SKIPPED_TRANSCRIPT_STATUS() { return IMPORT_SKIPPED_TRANSCRIPT_STATUS; },
  get GIANT_ARCHIVE_BYTES() { return GIANT_ARCHIVE_BYTES; },
  get GIANT_ARCHIVE_IDLE_MS() { return GIANT_ARCHIVE_IDLE_MS; },
  get GIANT_WATCH_WARN_BYTES() { return GIANT_WATCH_WARN_BYTES; },
  get _giantWatchWarned() { return _giantWatchWarned; },
  get _conversationImportSliceBudgetMs() { return _conversationImportSliceBudgetMs; },
  get _backgroundTranscriptMaxBacklogBytes() { return _backgroundTranscriptMaxBacklogBytes; },
  get _backgroundTranscriptIdleMs() { return _backgroundTranscriptIdleMs; },
  get _backgroundTranscriptHardDeferBytes() { return _backgroundTranscriptHardDeferBytes; },
  get CONVERSATION_IMPORT_IDLE_GIANT_DRAIN() { return CONVERSATION_IMPORT_IDLE_GIANT_DRAIN; },
  get CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED() { return CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED; },
  get _deferredBackgroundIngestWarned() { return _deferredBackgroundIngestWarned; },
  get _shouldLogDeferredBackground() { return _shouldLogDeferredBackground; },
  get _conversationImportEventDrivenEnabled() { return _conversationImportEventDrivenEnabled; },
  get CONVERSATION_IMPORT_EVENT_DRIVEN() { return CONVERSATION_IMPORT_EVENT_DRIVEN; },
  get CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS() { return CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS; },
  get _lastConversationFullRebuildAt() { return _lastConversationFullRebuildAt; },
  get getConversationImportConvergenceStats() { return getConversationImportConvergenceStats; },
  get _nonDenseRowStore() { return _nonDenseRowStore; },
  get _conversationImportFloorMs() { return _conversationImportFloorMs; },
  get setDbMaintenanceRunner() { return setDbMaintenanceRunner; },
  get setConversationRepairScheduler() { return setConversationRepairScheduler; },
  get setConversationReader() { return setConversationReader; },
  get setImageSaveRunner() { return setImageSaveRunner; },
  get setImageMetricsRecorder() { return setImageMetricsRecorder; },
  get setThreadpoolStatusReader() { return setThreadpoolStatusReader; },
  get _tpOldestPendingMs() { return _tpOldestPendingMs; },
  get _recordImageMetric() { return _recordImageMetric; },
  get setTerminalDraftRunner() { return setTerminalDraftRunner; },
  get runTerminalDraft() { return runTerminalDraft; }, get setHarvestRunner() { return setHarvestRunner; },
  get setMemdaImportAuthorityResolver() { return setMemdaImportAuthorityResolver; },
  get setSessionDiagnosticRecorder() { return setSessionDiagnosticRecorder; },
  get checkMemdaImportAuthorityOrSuperseded() { return checkMemdaImportAuthorityOrSuperseded; },
  get _recordMemdaImportSourceSuperseded() { return _recordMemdaImportSourceSuperseded; },
  get _memdaSourceSupersededResult() { return _memdaSourceSupersededResult; },
  get _memdaRecordDiagnostic() { return _memdaRecordDiagnostic; },
  get runHarvestViaOwner() { return runHarvestViaOwner; },
  get saveImageViaOwner() { return saveImageViaOwner; }, get _logImageTiming() { return _logImageTiming; },
  get _embedPrompt() { return _embedPrompt; }, get readBody() { return readBody; },
  get readRawBody() { return readRawBody; }, get jsonResponse() { return jsonResponse; },
  get listReadResponse() { return listReadResponse; }, get promptRouteError() { return promptRouteError; },
  get withSqliteBusyRetry() { return withSqliteBusyRetry; }, get handlePromptApi() { return handlePromptApi; },
  get DESKTOP_CACHE_ONLY_MESSAGE() { return DESKTOP_CACHE_ONLY_MESSAGE; },
  get handleListDesktopForks() { return handleListDesktopForks; },
}, 'llfffflflffflflfffffffflffccccccccccccccccccffffcccffcccffffffffffffffccccccfffffffffffcf');
}; // @a4-epilogue-end
