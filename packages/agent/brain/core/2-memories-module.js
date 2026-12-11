// @a4-section brain/core/2-memories-module -- moved verbatim from ../../brain.js (V lines 686-1824) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
const __dirname = srv.$dirname;
let BACKUP_DIR, DATA_DIR, DEFAULT_DB_PATH, Database, _assertDevBrainDbPathIsNotPrimary,
  _conversationArtifactProvenance, _emitBrainEvent, _kvShadow, _shadowPrimaryStart, _stripNoise,
  assertMigrationAuthority, backfillChatMessageParents, bestEffortTelemetry, brainSchemaEnsures,
  conversationProjectionV2, createMigrationRunner, createTables, currentDbPath, db, enforceSqliteStoragePolicy,
  ensureUsageSchema, errorSink, findEntityFuzzy, fs, getKv, getMemoryProfile, isMainThread, logWrite,
  memoryDelete, path, pragmaVersionStore, registerPromptArtifactProvenance, runImmediateTransaction, setKv,
  storageRisk, suspendWriteLockHoldBudget, threadId;
srv.$mirrors({
  BACKUP_DIR: (v) => { BACKUP_DIR = v; }, DATA_DIR: (v) => { DATA_DIR = v; },
  DEFAULT_DB_PATH: (v) => { DEFAULT_DB_PATH = v; }, Database: (v) => { Database = v; },
  _assertDevBrainDbPathIsNotPrimary: (v) => { _assertDevBrainDbPathIsNotPrimary = v; },
  _conversationArtifactProvenance: (v) => { _conversationArtifactProvenance = v; },
  _emitBrainEvent: (v) => { _emitBrainEvent = v; }, _kvShadow: (v) => { _kvShadow = v; },
  _shadowPrimaryStart: (v) => { _shadowPrimaryStart = v; }, _stripNoise: (v) => { _stripNoise = v; },
  assertMigrationAuthority: (v) => { assertMigrationAuthority = v; },
  backfillChatMessageParents: (v) => { backfillChatMessageParents = v; },
  bestEffortTelemetry: (v) => { bestEffortTelemetry = v; },
  brainSchemaEnsures: (v) => { brainSchemaEnsures = v; },
  conversationProjectionV2: (v) => { conversationProjectionV2 = v; },
  createMigrationRunner: (v) => { createMigrationRunner = v; }, createTables: (v) => { createTables = v; },
  currentDbPath: (v) => { currentDbPath = v; }, db: (v) => { db = v; },
  enforceSqliteStoragePolicy: (v) => { enforceSqliteStoragePolicy = v; },
  ensureUsageSchema: (v) => { ensureUsageSchema = v; }, errorSink: (v) => { errorSink = v; },
  findEntityFuzzy: (v) => { findEntityFuzzy = v; }, fs: (v) => { fs = v; }, getKv: (v) => { getKv = v; },
  getMemoryProfile: (v) => { getMemoryProfile = v; }, isMainThread: (v) => { isMainThread = v; },
  logWrite: (v) => { logWrite = v; }, memoryDelete: (v) => { memoryDelete = v; }, path: (v) => { path = v; },
  pragmaVersionStore: (v) => { pragmaVersionStore = v; },
  registerPromptArtifactProvenance: (v) => { registerPromptArtifactProvenance = v; },
  runImmediateTransaction: (v) => { runImmediateTransaction = v; }, setKv: (v) => { setKv = v; },
  storageRisk: (v) => { storageRisk = v; },
  suspendWriteLockHoldBudget: (v) => { suspendWriteLockHoldBudget = v; }, threadId: (v) => { threadId = v; },
});
// @a4-prelude-end

// memoriesModule is assigned after createMigrationsModule (memories.js needs
// PROJECT_JOURNAL_OPEN_WORK_LIMIT, which migrations.js defines), but
// migrations.js needs detectRuleHostHygiene, which memories.js defines --
// broken via a lazy thunk below so neither module needs the other
// constructed first (detectRuleHostHygiene is only ever CALLED from inside
// a migration body, at migration-run time, long after both modules exist).
let memoriesModule;

// benchmarksModule has no deps on migrations/memories/models, so it's
// constructed first; migrations.js's ladder calls four of its
// registry-hygiene backfill/sweep helpers directly (no thunk needed).
let createBenchmarksModule; srv.$step(() => { (createBenchmarksModule = require('./brain/benchmarks')); }, 'const');
let benchmarksModule; srv.$step(() => { (benchmarksModule = createBenchmarksModule({ getDb })); }, 'const');
let MODEL_REGISTRY_ALIAS_SUFFIX_RE, _benchmarkHash, _benchmarkManifestProvider, _inferBenchmarkTrust, _isEmbeddingModelName, _normalizeBenchmarkManifestJson, _normalizeBenchmarkResult, _parseCapabilitySet, _safeJsonString, backfillDefaultBenchmarkProviders, backfillDefaultBenchmarkProvidersForDb, backfillOllamaCodingModelCapabilitiesForDb, getBenchmarkCoverageSummary, getBenchmarkLeaderboard, getBenchmarkLeaderboardWithDimensions, getBenchmarkResults, getBenchmarkRuns, insertBenchmarkResult, isInvalidBenchmarkResult, pruneUnsupportedCloudModelRegistryRowsForDb, purgeInvalidBenchmarkResults, sweepModelRegistryAnomalies; srv.$step(() => { ({
  MODEL_REGISTRY_ALIAS_SUFFIX_RE,
  _benchmarkHash,
  _benchmarkManifestProvider,
  _inferBenchmarkTrust,
  _isEmbeddingModelName,
  _normalizeBenchmarkManifestJson,
  _normalizeBenchmarkResult,
  _parseCapabilitySet,
  _safeJsonString,
  backfillDefaultBenchmarkProviders,
  backfillDefaultBenchmarkProvidersForDb,
  backfillOllamaCodingModelCapabilitiesForDb,
  getBenchmarkCoverageSummary,
  getBenchmarkLeaderboard,
  getBenchmarkLeaderboardWithDimensions,
  getBenchmarkResults,
  getBenchmarkRuns,
  insertBenchmarkResult,
  isInvalidBenchmarkResult,
  pruneUnsupportedCloudModelRegistryRowsForDb,
  purgeInvalidBenchmarkResults,
  sweepModelRegistryAnomalies,
} = benchmarksModule); }, 'const');

let createMigrationsModule; srv.$step(() => { (createMigrationsModule = require('./brain/migrations')); }, 'const');
let createTaskLedgerTables, ensureModelFactsSeeded, healExecutionShapedSkillTriggers, MIGRATIONS, SCHEMA_INVARIANTS, SCHEMA_VERSION, PROJECT_JOURNAL_OPEN_WORK_LIMIT; srv.$step(() => { ({
  createTaskLedgerTables,
  ensureModelFactsSeeded,
  healExecutionShapedSkillTriggers,
  MIGRATIONS,
  SCHEMA_INVARIANTS,
  SCHEMA_VERSION,
  PROJECT_JOURNAL_OPEN_WORK_LIMIT,
} = createMigrationsModule({
  backfillChatMessageParents,
  backfillDefaultBenchmarkProvidersForDb,
  backfillOllamaCodingModelCapabilitiesForDb,
  detectRuleHostHygiene: (...args) => memoriesModule.detectRuleHostHygiene(...args),
  pruneUnsupportedCloudModelRegistryRowsForDb,
  sweepModelRegistryAnomalies,
  ensureMemorySourceUniqueIndex,
})); }, 'const');

let createMemoriesModule; srv.$step(() => { (createMemoriesModule = require('./brain/memories')); }, 'const');
srv.$step(() => { memoriesModule = createMemoriesModule({
  getDb, getKv, logWrite, _emitBrainEvent, _kvShadow,
  _tableExists,
  _shadowPrimaryStart,
  _stripNoise,
  findEntityFuzzy,
  registerPromptArtifactProvenance,
  PROJECT_JOURNAL_OPEN_WORK_LIMIT,
}); });
let RULE_HOST_HYGIENE_INTENT_RE, RULE_HOST_URL_RE, _CODING_SESSION_MEMORY_SOURCES, _CODING_SOURCE_SET, _DURABLE_CONVERSATION_MEMORY_TYPES, _MEMORY_STOPWORDS, _conversationSourceForProvider, _hasMemoriesFts, _memoryQueryTerms, _memoryRecallHint, _ruleHostExtractHosts, _ruleHostHygieneEnabled, _ruleHostRedact, _searchConversationMemories, _searchMemoriesFts, archiveMemory, archiveMemoryIfUnrecalled, commitConversationProjectionV2, countMemories, getBackfillBootCounts, decayImportance, detectRuleHostHygiene, getMemory, getProjectJournalMemories, getProjectMemorySummary, getSessionMemorySummaries, insertMemory, listDailyCodingJournals, listMemories, listMemoriesToSkipExtraction, listMemoryConsolidationCandidates, listStaleUnrecalledJournals, markMemoryConsolidated, mirrorMemoryToShadow, readConversationProjectionV2, resolvePersonIdentities, searchConversationProjectionV2, searchMemories, searchMemoryRecallHints, supersedeOpenCodingJournals, touchMemories, touchMemory, updateMemory, updateMemoryClassification, updateMemoryExtraction, updateMemoryMetadata, resetMemoriesFtsProbe; srv.$step(() => { ({
  RULE_HOST_HYGIENE_INTENT_RE,
  RULE_HOST_URL_RE,
  _CODING_SESSION_MEMORY_SOURCES,
  _CODING_SOURCE_SET,
  _DURABLE_CONVERSATION_MEMORY_TYPES,
  _MEMORY_STOPWORDS,
  _conversationSourceForProvider,
  _hasMemoriesFts,
  _memoryQueryTerms,
  _memoryRecallHint,
  _ruleHostExtractHosts,
  _ruleHostHygieneEnabled,
  _ruleHostRedact,
  _searchConversationMemories,
  _searchMemoriesFts,
  archiveMemory,
  archiveMemoryIfUnrecalled,
  commitConversationProjectionV2,
  countMemories,
  getBackfillBootCounts,
  decayImportance,
  detectRuleHostHygiene,
  getMemory,
  getProjectJournalMemories,
  getProjectMemorySummary,
  getSessionMemorySummaries,
  insertMemory,
  listDailyCodingJournals,
  listMemories, listMemoriesToSkipExtraction,
  listMemoryConsolidationCandidates,
  listStaleUnrecalledJournals,
  markMemoryConsolidated,
  mirrorMemoryToShadow,
  readConversationProjectionV2,
  resolvePersonIdentities,
  searchConversationProjectionV2,
  searchMemories,
  searchMemoryRecallHints,
  supersedeOpenCodingJournals,
  touchMemories,
  touchMemory,
  updateMemory,
  updateMemoryClassification,
  updateMemoryExtraction,
  updateMemoryMetadata,
  resetMemoriesFtsProbe,
} = memoriesModule); }, 'const');
let createModelsModule; srv.$step(() => { (createModelsModule = require('./brain/models')); }, 'const');
let modelsModule; srv.$step(() => { (modelsModule = createModelsModule({ getDb, getKv, setKv, runImmediateTransaction, _conversationArtifactProvenance, registerPromptArtifactProvenance })); }, 'const');
let workerRouteCapabilitiesModule; srv.$step(() => { (workerRouteCapabilitiesModule = require('./brain/model-worker-capabilities')({ getDb })); }, 'const');
let DEFAULT_MODEL_ROUTING_POLICY_ID, ROUTING_INPUTS_GENERATION_KEY, VALID_AUTH_METHODS, VALID_MODEL_ROUTING_ROUTE_SOURCES, VALID_PROVIDER_ROUTE_POLICIES, _LEDGER_EFFECTIVE_COST_SOURCE_SQL, _LEDGER_EFFECTIVE_COST_SQL, _LEDGER_MISSING_COST_ROWS_SQL, _LOCAL_FREE_USAGE_PROVIDER_SQL, _LOCAL_FREE_USAGE_PROVIDER_TYPES, _USAGE_BUCKET_COLUMNS, _boolToInt, _compactUsageTokens, _finiteNumberOrNull, _isLocalFreeUsageProvider, _jsonOrNull, _ledgerCountedTokens, _ledgerMetadata, _modelContextWindowForUsageRow, _modelProviderCatalogRank, _modelProviderConnectionKind, _modelProviderHasCredential, _modelProviderMatchesFallbackConnection, _modelProviderRoutePolicyKey, _modelProviderRouteRank, _modelRoutingPolicyRowToPublic, _modelRoutingRouteRowToPublic, _modelUsageWhere, _nonNegativeInteger, _normalizeModelRoutingPolicyId, _normalizeUsageTokens, _parseLedgerMetadata, _routingPolicySettingsFromKv, _safeParseModelRoutingJson, _stringOrNull, _usageRouteLabel, clearModelRegistryOverrides, countModelFacts, countModelRegistryByProvider, deleteModelProvider, deleteModelRegistryByProvider, deleteModelRegistryEntry, disableModelRegistryEntry, disableModelProviderByType, enableModelProviderByType, ensureModelRoutingPolicy, estimateModelUsageCost, findModelRegistryForUsage, getAgentRunnerScorecard, getEvaluationDaysCutoff, getModelDefault, getModelFacts, getModelFactsBootCensusRouteCounts, getModelProvider, getModelProviderWithKey, getModelRegistryEntry, getModelRoutingPolicy, getModelScorecard, getModelScorecardForTask, getModelScorecardsBatch, getModelUsageLedgerEntry, getPreferredModelProviderForType, getProviderAuthMethod, getProviderByType, getProviderRoutePolicy, hasModelRoutingPolicyRoutes, insertAgentRunnerEvaluation, insertModelEvaluation, listAllModels, listEnabledProviders, listExecutableModelProvidersByType, listModelCountsByProvider, listModelDefaults, listModelFacts, listModelProviders, listKeyedProviderIds, listModelRoutingPolicyRoutes, listModelUsageLedger, listModelsByProvider, recordModelUsage, replaceModelRoutingPolicyRoutes, seedModelRoutingPolicyRoutes, saveSetupProvider, setDefaultProviderSelection, setModelDefault, setProviderAuthMethod, setProviderRoutePolicy, setTaskModelDefault, sortModelProvidersByRoutePolicy, summarizeModelUsageBuckets, summarizeModelUsageLedger, summarizeSessionModelUsage, totalModelUsage, updateModelRoutingPolicy, upsertModelFacts, upsertModelProvider, upsertModelRegistryEntry, workerRouteProfileFacts; srv.$step(() => { ({
  DEFAULT_MODEL_ROUTING_POLICY_ID,
  ROUTING_INPUTS_GENERATION_KEY,
  VALID_AUTH_METHODS,
  VALID_MODEL_ROUTING_ROUTE_SOURCES,
  VALID_PROVIDER_ROUTE_POLICIES,
  _LEDGER_EFFECTIVE_COST_SOURCE_SQL,
  _LEDGER_EFFECTIVE_COST_SQL,
  _LEDGER_MISSING_COST_ROWS_SQL,
  _LOCAL_FREE_USAGE_PROVIDER_SQL,
  _LOCAL_FREE_USAGE_PROVIDER_TYPES,
  _USAGE_BUCKET_COLUMNS,
  _boolToInt,
  _compactUsageTokens,
  _finiteNumberOrNull,
  _isLocalFreeUsageProvider,
  _jsonOrNull,
  _ledgerCountedTokens,
  _ledgerMetadata,
  _modelContextWindowForUsageRow,
  _modelProviderCatalogRank,
  _modelProviderConnectionKind,
  _modelProviderHasCredential,
  _modelProviderMatchesFallbackConnection,
  _modelProviderRoutePolicyKey,
  _modelProviderRouteRank,
  _modelRoutingPolicyRowToPublic,
  _modelRoutingRouteRowToPublic,
  _modelUsageWhere,
  _nonNegativeInteger,
  _normalizeModelRoutingPolicyId,
  _normalizeUsageTokens,
  _parseLedgerMetadata,
  _routingPolicySettingsFromKv,
  _safeParseModelRoutingJson,
  _stringOrNull,
  _usageRouteLabel,
  clearModelRegistryOverrides,
  countModelFacts,
  countModelRegistryByProvider,
  deleteModelProvider,
  deleteModelRegistryByProvider,
  deleteModelRegistryEntry,
  disableModelRegistryEntry,
  disableModelProviderByType,
  enableModelProviderByType,
  ensureModelRoutingPolicy,
  estimateModelUsageCost,
  findModelRegistryForUsage,
  getAgentRunnerScorecard,
  getEvaluationDaysCutoff,
  getModelDefault,
  getModelFacts,
  getModelFactsBootCensusRouteCounts,
  getModelProvider,
  getModelProviderWithKey,
  getModelRegistryEntry,
  getModelRoutingPolicy,
  getModelScorecard,
  getModelScorecardForTask,
  getModelScorecardsBatch,
  getModelUsageLedgerEntry,
  getPreferredModelProviderForType,
  getProviderAuthMethod,
  getProviderByType,
  getProviderRoutePolicy,
  hasModelRoutingPolicyRoutes,
  insertAgentRunnerEvaluation,
  insertModelEvaluation,
  listAllModels,
  listEnabledProviders,
  listExecutableModelProvidersByType,
  listModelCountsByProvider,
  listModelDefaults,
  listModelFacts,
  listModelProviders,
  listKeyedProviderIds,
  listModelRoutingPolicyRoutes,
  listModelUsageLedger,
  listModelsByProvider,
  recordModelUsage,
  replaceModelRoutingPolicyRoutes,
  seedModelRoutingPolicyRoutes,
  saveSetupProvider,
  setDefaultProviderSelection,
  setModelDefault,
  setProviderAuthMethod,
  setProviderRoutePolicy,
  setTaskModelDefault,
  sortModelProvidersByRoutePolicy,
  summarizeModelUsageBuckets,
  summarizeModelUsageLedger,
  summarizeSessionModelUsage,
  totalModelUsage,
  updateModelRoutingPolicy,
  upsertModelFacts,
  upsertModelProvider,
  upsertModelRegistryEntry, workerRouteProfileFacts,
} = modelsModule); }, 'const');
let listModelRegistryPage, countModelRegistry, listModelRegistryByIds, listModelFactsPage, listModelRegistryFallbackSummary; srv.$step(() => { ({
  listModelRegistryPage, countModelRegistry, listModelRegistryByIds, listModelFactsPage, listModelRegistryFallbackSummary,
} = require('./brain/model-registry-page')({ getDb })); }, 'const');

let createCodingModule; srv.$step(() => { (createCodingModule = require('./brain/coding')); }, 'const');
let appendTurnLedgerEvent, acknowledgeTurnLedgerOutboxThrough, auditTurnLedger, getBestWorstExamples, getCodingSessions, getHarvestState, getModelEvaluationTimeline, getModelTaskScores, getModelWinRates, getModelWinRatesForModel, getPromotionActivityLog, getPromotionCandidates, getShadowResultById, getShadowResults, getShadowResultsForReview, getTrainingRuns, getTurnLedgerSnapshot, insertCodingSession, insertShadowResult, insertTrainingRun, markBenchmarkGenerated, listTurnLedgerEvents, listTurnLedgerOutbox, markTurnLedgerOutboxDelivered, recordTurnLedgerOutboxFailure, updateHarvestState, updateShadowResultEval, updateTrainingRun, upsertModelTaskScore; srv.$step(() => { ({
  appendTurnLedgerEvent, acknowledgeTurnLedgerOutboxThrough, auditTurnLedger, getBestWorstExamples,
  getCodingSessions,
  getHarvestState,
  getModelEvaluationTimeline,
  getModelTaskScores,
  getModelWinRates,
  getModelWinRatesForModel,
  getPromotionActivityLog,
  getPromotionCandidates,
  getShadowResultById,
  getShadowResults,
  getShadowResultsForReview,
  getTrainingRuns, getTurnLedgerSnapshot,
  insertCodingSession,
  insertShadowResult,
  insertTrainingRun,
  markBenchmarkGenerated, listTurnLedgerEvents, listTurnLedgerOutbox,
  markTurnLedgerOutboxDelivered, recordTurnLedgerOutboxFailure,
  updateHarvestState,
  updateShadowResultEval,
  updateTrainingRun,
  upsertModelTaskScore,
} = createCodingModule({ getDb, getEvaluationDaysCutoff, _conversationArtifactProvenance, registerPromptArtifactProvenance })); }, 'const');

function _columnExists(d, table, column) {
  try {
    d.prepare(`SELECT ${column} FROM ${table} LIMIT 0`).run();
    return true;
  } catch (_) {
    return false;
  }
}

function _tableExists(d, table) {
  try {
    return !!d.prepare(
      "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1"
    ).get(String(table));
  } catch {
    return false;
  }
}

function dedupeMemorySourceRows(d) {
  const duplicates = d.prepare(`
    SELECT rowid, id
      FROM memories
     WHERE source_id IS NOT NULL
       AND rowid NOT IN (
         SELECT MIN(rowid)
           FROM memories
          WHERE source_id IS NOT NULL
          GROUP BY source, source_id
       )
  `).all();
  if (duplicates.length === 0) return { deleted: 0 };

  const duplicateIds = duplicates.map((row) => row.id).filter(Boolean);
  // Same row/index/knowledge/FTS handling as deleteMemory (sync half), then its embeddings.
  const { knowledgeIds } = memoryDelete.deleteMemoryRowsSync(d, duplicateIds);
  memoryDelete.deleteEmbeddingsForEntitiesSync(d, [...duplicateIds, ...knowledgeIds]);
  return { deleted: duplicateIds.length };
}

function ensureMemorySourceUniqueIndex(d) {
  dedupeMemorySourceRows(d);
  d.prepare(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_unique
      ON memories(source, source_id)
      WHERE source_id IS NOT NULL
  `).run();
}

// CreateTables() runs unconditionally on
// EVERY boot (not just fresh installs) — it used to call ensureMemorySourceIndex()
// itself, which means dedupeMemorySourceRows()'s DELETE-issuing full-table scan ran
// on every single boot, forever, even though migration 32 already deduped the table
// once and the unique index has prevented new duplicates ever since. This slim copy
// keeps createTables()'s effect (the index exists on a fresh/legacy-caught-up DB)
// without the dedupe scan. Migration 32 keeps calling the full
// ensureMemorySourceUniqueIndex() (dedupe-then-index, unchanged) — old DBs upgrading
// through 32 still need the dedupe before the unique index can build.
//
// Guard: only attempt the bare CREATE eagerly when it's provably safe —
//   - the index already exists (CREATE ... IF NOT EXISTS is then a pure no-op), or
//   - user_version >= 32 (migration 32 already ran on THIS db at some point, so any
//     (source, source_id) duplicates should already be gone), or
//   - the memories table is empty (nothing to violate the constraint) — this is the
//     fresh-install case: the shared runner's baseline()+stamp path calls createTables()
//     as `baseline` BEFORE stamping user_version to SCHEMA_VERSION (the stamp only
//     happens after baseline() returns), so at this exact call site user_version still
//     reads 0 on a brand-new DB even though it's fully fresh — added beyond the bare
//     two-condition guard specifically to keep this parity with the old full-replay
//     fresh-install path (createTables()+migrations 1..N), which always ended up with
//     the index built on an all-empty table. See tests/migration-baseline-parity.test.js.
// Otherwise (a genuinely legacy pre-32 DB with real data): leave it to migration 32,
// which will run during ensureSchema()'s forward pass on this same boot.
// Defensive-only fallback: if the eager CREATE unexpectedly throws (e.g. schema/data
// desync — same class of hazard as the rerunSafe invariant-recovery rewind), self-heal
// once via the real dedupe instead of crashing boot.
function ensureMemorySourceUniqueIndexOnly(d) {
  const indexExists = !!d.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_memories_source_unique'"
  ).get();
  if (indexExists) return;
  const userVersion = d.pragma('user_version', { simple: true }) || 0;
  const memoriesEmpty = d.prepare('SELECT NOT EXISTS(SELECT 1 FROM memories) AS empty').get().empty === 1;
  if (userVersion < 32 && !memoriesEmpty) return; // leave it to migration 32
  const createIndexSql = `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_unique
      ON memories(source, source_id)
      WHERE source_id IS NOT NULL
  `;
  try {
    d.prepare(createIndexSql).run();
  } catch (_) {
    dedupeMemorySourceRows(d);
    d.prepare(createIndexSql).run();
  }
}

function findSchemaIssues(d) {
  return SCHEMA_INVARIANTS.filter((inv) => !_columnExists(d, inv.table, inv.column));
}

// Test-only overlay: lets tests stub/inject a single MIGRATIONS[version] entry
// (e.g. force a failure, or add a step beyond the highest declared version)
// without touching the real MIGRATIONS table, which stays const. Production
// code paths never populate this map, so behavior is byte-identical when unused.
let _migrationOverlayForTest = null;

/** Test seam only: overlay/stub a single migration step. */
function __setMigrationForTest(version, fn) {
  if (!_migrationOverlayForTest) _migrationOverlayForTest = {};
  _migrationOverlayForTest[version] = fn;
}

/** Test seam only: restore the real MIGRATIONS table (drop the overlay). */
function __resetMigrationsForTest() {
  _migrationOverlayForTest = null;
}

// Wrap MIGRATIONS into the shared runner's
// spec shape. rerunSafe:false for 13/23/52 — those steps are not safe to
// re-execute on a forced re-run (ensureSchema's invariant-recovery rewind);
// every other step is additive/idempotent (addCol-style guards). The overlay
// indirection is re-read on every call, so the test seam
// (__setMigrationForTest/__resetMigrationsForTest) keeps working unchanged.
const NOT_RERUN_SAFE_MIGRATIONS = new Set([13, 23, 52, 58]);
const RUNNER_MIGRATIONS = {};
srv.$step(() => { for (const v of Object.keys(MIGRATIONS).map(Number)) {
  RUNNER_MIGRATIONS[v] = {
    up: (d, ctx) => ((_migrationOverlayForTest && _migrationOverlayForTest[v]) || MIGRATIONS[v])(d, ctx),
    label: `v${v}`,
    rerunSafe: !NOT_RERUN_SAFE_MIGRATIONS.has(v),
  };
} });

// The runner spec is shared by the module-singleton
// getter below AND __migrationRunnerForCli() (tools/migrate.js) — only `backup.dir` varies
// (bound to whatever dataDir the caller is targeting), so tools/migrate.js drives the exact
// same migrations/baseline/ensures/versionStore/invariants the product boots with, never
// a second implementation.
function _buildBrainMigrationRunnerSpec(dataDir) {
  return {
    name: 'memda-brain',
    migrations: RUNNER_MIGRATIONS,
    baseline: createTables,
    ensures: brainSchemaEnsures({ conversationProjectionV2, ensureModelFactsSeeded, ensureUsageSchema }),
    versionStore: pragmaVersionStore(),
    invariants: SCHEMA_INVARIANTS,
    backup: { dir: path.join(dataDir, 'backups'), keep: 2 },
  };
}

let _brainMigrationRunner = null;
function _getBrainMigrationRunner() {
  if (!_brainMigrationRunner) {
    // The ladder is the ONE legitimately unbounded brain write — the only thing exempt from the per-hold write-lock budget (shared/sqlite-write-lock.js).
    const runner = createMigrationRunner(_buildBrainMigrationRunnerSpec(DATA_DIR));
    _brainMigrationRunner = { ...runner, apply: (...a) => suspendWriteLockHoldBudget(() => runner.apply(...a)) };
  }
  return _brainMigrationRunner;
}

// Take the pre-migration backup BEFORE
// the synchronous initDb(), on the caller's (async) event loop, so the liveness
// heartbeat keeps firing while a multi-GB brain is copied. VACUUM INTO held the main
// thread for its whole duration, which starves every main-thread timer in the process —
// running it inside initDb() risked the supervisor killing the daemon after a stretch of
// stale heartbeat. The prepared file is remembered by the runner and reused by the
// migration that follows, instead of copying the database a second time.
//
// A read-only handle is enough (and all this needs): the copy is a read of the
// source. Never throws — a missing file (fresh install), a refusal from the
// ownership/migration-authority guards, or any backup failure returns null, and
// initDb() then runs exactly as it does today, synchronous VACUUM INTO included.
async function prepareMigrationBackup(dbPath) {
  const resolvedPath = dbPath || DEFAULT_DB_PATH;
  try {
    if (!fs.existsSync(resolvedPath)) return null; // fresh install: nothing to copy
    _assertDevBrainDbPathIsNotPrimary(resolvedPath);
    assertMigrationAuthority(resolvedPath); // Same two guards initDb() opens with
    const runner = _getBrainMigrationRunner();
    const readonlyDb = new Database(resolvedPath, { readonly: true, fileMustExist: true });
    try {
      return await runner.prepareBackup(readonlyDb);
    } finally {
      readonlyDb.close();
    }
  } catch (error) {
    console.warn(`[brain] async pre-migration backup unavailable: ${error && error.message ? error.message : error}`);
    return null;
  }
}

// Exposes the SAME runner spec _getBrainMigrationRunner()
// builds, parameterized by dataDir (for tools/migrate.js's --data-dir), instead of the module
// singleton bound to the live DATA_DIR. Requiring brain.js does not open any db handle or
// touch disk (verified in tests/migrate-cli.test.js by requiring it against a scratch HOME
// with no memda data dir present and asserting nothing is created) — the caller opens its
// OWN Database handle and drives status()/apply() on it.
//
// createTables() (the runner's `baseline`) closes over the module-scoped `db` variable
// instead of taking a handle argument (same reason __applyMigrationsForTest() below swaps
// it) — so status()/apply() here swap `db` to the caller's handle for the duration of the
// call and restore it afterward, exactly like __applyMigrationsForTest does.
function __migrationRunnerForCli(dataDir) {
  const runner = createMigrationRunner(_buildBrainMigrationRunnerSpec(dataDir || DATA_DIR));
  const withSwappedDb = (d, fn) => {
    const previousDb = db;
    srv.$set('db', d);
    try {
      return fn();
    } finally {
      srv.$set('db', previousDb);
    }
  };
  return {
    targetVersion: runner.targetVersion,
    status: (d) => withSwappedDb(d, () => runner.status(d)),
    apply: (d, opts) => withSwappedDb(d, () => runner.apply(d, opts)),
    // Mirrors initDb()'s non-fresh branch, which runs createTables() unconditionally
    // BEFORE ensureSchema()'s runner.apply({isFresh:false}) — some tables createTables()
    // defines have no dedicated migration step, so an older DB upgrading across versions
    // relies on this IF-NOT-EXISTS pass to pick them up (same comment as initDb() above).
    // No-op-safe to call on a fresh db too (idempotent CREATE TABLE IF NOT EXISTS).
    ensureBaselineTables: (d) => withSwappedDb(d, createTables),
  };
}

/** Test seam only (baseline-parity test): reproduce, against a raw handle,
 * exactly what every pre-consolidation initDb() call did for a from-0 database —
 * createTables() (genesis tables migrations 1+ ALTER onto) followed by a full
 * replay of every migration body. This is the "B" side of the parity check:
 * baseline()+stamp (the new fresh-install path) must produce an identical
 * schema to createTables()+full-replay (the old fresh-install path), which
 * is exactly what proves it's safe to skip the replay on fresh installs. */
function __applyMigrationsForTest(d) {
  const previousDb = db;
  srv.$set('db', d);
  try {
    createTables();
  } finally {
    srv.$set('db', previousDb);
  }
  return _getBrainMigrationRunner().apply(d, { isFresh: false });
}

// Run any forward migrations the pragma says are missing, then verify the
// invariants — if any are missing despite pragma, force-rerun the affected
// migrations. This guards against sync conflicts that desync pragma from
// the actual schema.
function ensureSchema(d) {
  const runner = _getBrainMigrationRunner();
  const before = d.pragma('user_version', { simple: true }) || 0;
  runner.apply(d, { isFresh: false });
  const issues = findSchemaIssues(d);
  if (issues.length === 0) return before;

  const minMigration = Math.min(...issues.map((i) => i.migration));
  console.warn(
    `[brain] schema validator: ${issues.length} schema invariant violation(s) despite ` +
    `user_version=${d.pragma('user_version', { simple: true })}: ` +
    issues.map((i) => `${i.table}.${i.column}`).join(', ') +
    `\n  Forcing re-run of migrations from v${minMigration} onward (Dropbox-sync ` +
    `or manual-DB-restore is the usual cause).`
  );
  runner.apply(d, { isFresh: false, forceFromVersion: minMigration });

  const remaining = findSchemaIssues(d);
  if (remaining.length > 0) {
    console.error(
      `[brain] schema validator: re-run did NOT recover. Still missing: ` +
      remaining.map((i) => `${i.table}.${i.column}`).join(', ') +
      `\n  Manual ALTER TABLE may be required.`
    );
  } else {
    console.log('[brain] schema validator: re-run recovered all invariants.');
  }
  return before;
}

function _detectUpgrade(previousSchemaVersion) {
  try {
    const telemetry = require('./telemetry');
    const compat = require('./compat');
    const pkgVersion = telemetry.getVersion ? telemetry.getVersion() : _readVersion();

    const storedVersion = getKv('installed_version');
    if (!storedVersion) {
      const existingInstall = previousSchemaVersion > 0 || _hasExistingInstallFootprint();
      setKv('installed_version', pkgVersion);
      if (existingInstall) {
        telemetry.track('upgrade', {
          from: 'unknown',
          to: pkgVersion,
          schema_from: previousSchemaVersion,
          schema_to: SCHEMA_VERSION,
          migrations_applied: Math.max(0, SCHEMA_VERSION - previousSchemaVersion),
          first_tracked: true,
        });
        telemetry.trackFunnelStep?.('upgrade_completed');
        setKv('last_upgrade_at', new Date().toISOString());
      } else {
        setKv('first_installed_at', new Date().toISOString());
        telemetry.track('install', { version: pkgVersion, fresh: true, schema: SCHEMA_VERSION });
      }
    } else if (storedVersion !== pkgVersion) {
      telemetry.track('upgrade', {
        from: storedVersion,
        to: pkgVersion,
        schema_from: previousSchemaVersion,
        schema_to: SCHEMA_VERSION,
        migrations_applied: SCHEMA_VERSION - previousSchemaVersion,
      });
      telemetry.trackFunnelStep?.('upgrade_completed');
      setKv('installed_version', pkgVersion);
      setKv('last_upgrade_at', new Date().toISOString());
    }

    compat.checkDeprecations(pkgVersion);
  } catch (_) {
    /* expected: telemetry/compat modules may not be available in tests */
  }
}

function _readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version || 'unknown';
  } catch { return 'unknown'; }
}

function _hasExistingInstallFootprint() {
  try {
    const d = getDb();
    const hasTable = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1");
    const footprintTables = [
      ['memories', 'SELECT count(*) AS c FROM memories'],
      ['knowledge', 'SELECT count(*) AS c FROM knowledge'],
      ['skills', 'SELECT count(*) AS c FROM skills'],
      ['chat_messages', 'SELECT count(*) AS c FROM chat_messages'],
      ['sessions', 'SELECT count(*) AS c FROM sessions'],
    ];
    for (const [table, countSql] of footprintTables) {
      if (!hasTable.get(table)) continue;
      if ((d.prepare(countSql).get()?.c || 0) > 0) return true;
    }
    if (hasTable.get('kv_store')) {
      const row = d.prepare(
        "SELECT 1 FROM kv_store WHERE key NOT IN ('installed_version', 'first_installed_at', 'last_upgrade_at') LIMIT 1"
      ).get();
      if (row) return true;
    }
  } catch (error) { errorSink.report('brain', 'existing-install-footprint-probe', error, {}); } // REPORT: an unreadable footprint table is answered "no footprint", so the boot is funnel-tracked as a fresh install instead of an upgrade — the misclassification must be visible, not silent
  return false;
}

function getDb() {
  if (db) {
    if (process.env.MEMDA_PROCESS_ROLE === 'memda-daemon') {
      return require('./lib/foreground-contract').getForegroundContract().wrapDatabase(db, { name: 'brain' });
    }
    return db;
  }
  throw new Error('Database not initialized. Call initDb() first.');
}

function isDbOpen() {
  return db != null;
}

// True when this process holds the brain DB read-only
// (better-sqlite3's own `.readonly`) and cannot safely write.
function isReadOnly() {
  return !!(db && db.readonly);
}

function getDbPath() {
  return currentDbPath || DEFAULT_DB_PATH;
}

function getStorageRisk() {
  return storageRisk;
}

function _storagePolicyEnvForCurrentProcess() {
  const isScriptSkillProcess = Boolean(process.env.MEMDA_BUNDLED_SKILL_NAME || process.env.MEMDA_SKILL_DIR);
  if (!isScriptSkillProcess) return process.env;
  if (process.env.MEMDA_SQLITE_STORAGE_POLICY || process.env.SQLITE_STORAGE_POLICY) return process.env;
  return {
    ...process.env,
    MEMDA_SQLITE_STORAGE_POLICY: 'error',
  };
}

function _checkStoragePolicy(dbPath) {
  srv.$set('storageRisk', enforceSqliteStoragePolicy(dbPath, {
    env: _storagePolicyEnvForCurrentProcess(),
    prefix: 'MEMDA',
    label: 'Memda memda-brain.db',
  }));
  return storageRisk;
}

function _loadSqliteVec(d) {
  // Load sqlite-vec before schema/PRAGMA reads. Without it, DBs containing
  // vec0 virtual tables can look corrupt even when the file is structurally OK.
  try {
    const sqliteVec = require('sqlite-vec');
    sqliteVec.load(d);
  } catch {
    /* expected: sqlite-vec not installed — fine if DB has no vec0 tables */
  }
}

function _quickCheckFile(filePath) {
  let d = null;
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
      return { ok: true, skipped: true, reason: 'missing_or_empty' };
    }
    d = new Database(filePath, { readonly: true, fileMustExist: true });
    _loadSqliteVec(d);
    d.pragma('busy_timeout = 5000');
    const rows = d.pragma('quick_check');
    const messages = (Array.isArray(rows) ? rows : [rows])
      .map(row => String(Object.values(row || {})[0] || '').trim())
      .filter(Boolean);
    if (messages.length === 1 && messages[0].toLowerCase() === 'ok') return { ok: true };
    return { ok: false, error: messages.join('\n') || 'quick_check failed', classification: 'sqlite_structural_corruption' };
  } catch (err) {
    return _classifySqliteError(err);
  } finally { try { if (d) d.close(); } catch { /* expected: closing a handle whose open/quick_check already failed on a corrupt file; the verdict is computed above */ } }
}

// Map a thrown SQLite error to {ok:false, error, code, classification}.
function _classifySqliteError(err) {
  const code = String(err?.code || '');
  const message = String(err?.message || err || '');
  const text = `${code} ${message}`.toLowerCase();
  let classification = 'unknown';
  if (/sqlite_(corrupt|notadb)|database disk image is malformed|malformed database|database schema is corrupt|file is not a database/.test(text)) {
    classification = 'sqlite_structural_corruption';
  } else if (/sqlite_(busy|locked)|database is locked|database table is locked/.test(text)) {
    classification = 'sqlite_locked';
  } else if (/sqlite_cantopen|unable to open database file/.test(text)) {
    classification = 'sqlite_unavailable';
  }
  return { ok: false, error: message, code: code || undefined, classification };
}

// Cheap boot-time integrity probe: open readonly + read the header (user_version) and the
// schema. Catches GROSS corruption (truncated / not-a-db / malformed header or schema) in
// milliseconds, WITHOUT the full-file `quick_check` page scan — which costs 12-42s on a
// multi-GB brain on EVERY boot (measured via the boot profile). Deep page-level integrity
// is still verified off the boot path by the daily backup job (createBackup runs
// quick_check on the produced image and fails/alerts if it's bad).
function _cheapIntegrityCheck(filePath) {
  let d = null;
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
      return { ok: true, skipped: true, reason: 'missing_or_empty' };
    }
    d = new Database(filePath, { readonly: true, fileMustExist: true });
    d.pragma('busy_timeout = 5000');
    d.pragma('user_version');                                   // reads the DB header
    d.prepare('SELECT count(*) AS n FROM sqlite_master').get(); // reads the schema
    return { ok: true };
  } catch (err) {
    return _classifySqliteError(err);
  } finally { try { if (d) d.close(); } catch { /* expected: closing a handle whose open/quick_check already failed on a corrupt file; the verdict is computed above */ } }
}

function _archiveDbFamily(dbPath, reason) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const archived = [];
  for (const ext of ['', '-wal', '-shm']) {
    const src = dbPath + ext;
    if (!fs.existsSync(src)) continue;
    const dst = `${dbPath}.corrupt-${ts}${ext}`;
    fs.renameSync(src, dst);
    archived.push(dst);
  }
  console.error(`[brain] Archived corrupt DB family (${reason}): ${archived.map(f => path.basename(f)).join(', ')}`);
  return archived;
}

function _trackBrainRecovery(meta = {}) {
  // REPORT (once per label) via bestEffortTelemetry: the recovery already happened; a dead telemetry sink must not fail it.
  bestEffortTelemetry('brain.recovery', () => require('./telemetry').track('brain_recovery', {
    action: meta.action || 'unknown',
    classification: meta.classification || 'unknown',
    reason: String(meta.reason || '').slice(0, 160),
    db_name: meta.dbPath ? path.basename(meta.dbPath) : undefined,
    restored_from: meta.restoredFrom ? path.basename(meta.restoredFrom) : undefined,
    archived_count: Number(meta.archivedCount) || 0,
    ok: meta.ok === false ? 0 : 1,
  }));
}

function _recoverStructuralCorruption(dbPath, reason, check = {}) {
  const classification = check.classification || 'sqlite_structural_corruption';
  const archived = _archiveDbFamily(dbPath, reason);
  const restoredFrom = _restoreLatestHealthyBackup(dbPath);
  if (!restoredFrom) {
    _trackBrainRecovery({
      action: 'restore_failed',
      classification,
      reason,
      dbPath,
      archivedCount: archived.length,
      ok: false,
    });
    throw new Error(`Memda brain ${reason} and no healthy backup was found: ${check.error || 'sqlite structural corruption'}`);
  }
  _trackBrainRecovery({
    action: 'restored_backup',
    classification,
    reason,
    dbPath,
    restoredFrom,
    archivedCount: archived.length,
    ok: true,
  });
  return { restoredFrom, archived };
}

function _backupDirsForRestore(dbPath) {
  const dirs = [
    path.join(path.dirname(dbPath), 'backups'),
    BACKUP_DIR,
  ];
  return [...new Set(dirs)].filter(Boolean);
}

function _materializeBackupCandidate(backupPath, tmpPath) {
  fs.rmSync(tmpPath, { force: true });
  fs.copyFileSync(backupPath, tmpPath);
}

function _restoreLatestHealthyBackup(dbPath) {
  const candidates = [];
  for (const dir of _backupDirsForRestore(dbPath)) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('memda-brain-') || !name.endsWith('.db')) continue;
      const backupPath = path.join(dir, name);
      try { candidates.push({ path: backupPath, mtimeMs: fs.statSync(backupPath).mtimeMs }); } catch { /* expected: backup pruned between readdir and stat (rotation race) — that candidate is simply not offered */ }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const dir = path.dirname(dbPath);
  for (const candidate of candidates) {
    const tmp = path.join(dir, `memda-brain.db.restore-candidate-${process.pid}-${Date.now()}`);
    try {
      _materializeBackupCandidate(candidate.path, tmp);
      const check = _quickCheckFile(tmp);
      if (!check.ok) {
        fs.rmSync(tmp, { force: true });
        continue;
      }
      fs.renameSync(tmp, dbPath);
      console.error(`[brain] Recovered from healthy backup ${path.basename(candidate.path)}`);
      return candidate.path;
    } catch (err) {
      console.error(`[brain] Skipped backup candidate ${path.basename(candidate.path)}: ${err.message}`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* expected: the tmp copy was never written when copyFileSync/quick_check failed first; force:true already covers ENOENT */ }
    }
  }
  return null;
}

function _recoverCorruptDbIfNeeded(dbPath) {
  if (!fs.existsSync(dbPath) || fs.statSync(dbPath).size === 0) return null;
  // Cheap header/schema probe (ms) instead of a full quick_check (12-42s/boot). Gross
  // corruption that actually blocks operation is still caught here → archive + restore.
  // Subtle page corruption is caught off-boot by the daily backup's quick_check.
  const check = _cheapIntegrityCheck(dbPath);
  if (check.ok) return null;
  const classification = check.classification || 'unknown';
  if (classification !== 'sqlite_structural_corruption') {
    throw new Error(`Memda brain health check failed with ${classification}: ${check.error}`);
  }
  return _recoverStructuralCorruption(
    dbPath,
    `quick_check failed: ${String(check.error || '').split('\n')[0] || 'sqlite structural corruption'}`,
    check
  );
}

function _openDatabaseWithRecovery(dbPath, options) {
  try {
    return new Database(dbPath, options);
  } catch (err) {
    const check = _classifySqliteError(err);
    if (check.classification !== 'sqlite_structural_corruption'
        || !fs.existsSync(dbPath)
        || fs.statSync(dbPath).size === 0) {
      throw err;
    }
    _recoverStructuralCorruption(
      dbPath,
      `open failed: ${String(check.error || '').split('\n')[0] || 'sqlite structural corruption'}`,
      check
    );
    return new Database(dbPath, options);
  }
}

function _sqliteTimeoutMs(name, fallback) {
  return _sqliteTimeoutMsFromEnv(process.env, name, fallback);
}

function _sqliteTimeoutMsFromEnv(env, name, fallback) {
  const n = Number(env?.[name]);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function _sqlitePositiveInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? Math.max(1, Math.trunc(n)) : fallback;
}

// ---------------------------------------------------------------------------
// Shared pragma defaults applied at every brain-DB connection open, for
// ALL roles (daemon + owner-worker writers via initDb; read workers via
// initReadonlyDb — every caller funnels through one of these two, see
// workers/brain-owner-worker.js and workers/brain-read-worker.js). Each
// default lives in code and is env-overridable + clamped; never touches
// journal_mode (that stays owned by initDb's WAL setup and is never applied
// on readonly connections — SQLITE_BUSY hazard).
function _clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function _memdaDbBusyTimeoutMs(env = process.env) {
  const raw = _hasEnv(env, 'MEMDA_DB_BUSY_TIMEOUT_MS') ? env.MEMDA_DB_BUSY_TIMEOUT_MS : 5000;
  return _clampInt(raw, 100, 60000, 5000);
}

// Mmap_size is file-backed and clean — the OS shares its resident pages
// across every connection that maps the same db file, so it does not multiply
// RSS the way SQLite's own docs warn about for virtual address space ("mmap_size
// times the number of open database files"); it inflates a reclaimable mapping,
// not private memory. cache_size is the opposite: anonymous, dirty, and private
// per connection — that is the real cost that scales with connection count
// (writer=1, readers=2 pool + N lazy per-process). So this change cuts reader
// cache_size, the high-value change, and only trims reader mmap_size modestly
// (half the writer's window) to match the narrower per-connection working set a
// read-only point-lookup connection actually touches — not zeroed just to make
// an RSS number drop, since mmap isn't the genuine private cost here.
const _MEMDA_DB_MMAP_SIZE_DEFAULTS = { writer: 268435456, reader: 134217728 }; // 256 MB writer (merges/compaction scan a wide working set) / 128 MB reader (narrower point-lookup window; still shares OS page cache, so this is not a private-memory saving)

function _memdaDbMmapSize(env = process.env, role = 'writer') {
  const fallback = _MEMDA_DB_MMAP_SIZE_DEFAULTS[role] || _MEMDA_DB_MMAP_SIZE_DEFAULTS.writer;
  // 0 explicitly disables mmap; any other non-finite/negative override falls back to the role default.
  if (!_hasEnv(env, 'MEMDA_DB_MMAP_SIZE')) return fallback;
  const n = Number(env.MEMDA_DB_MMAP_SIZE);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

// The profile's sizes.sqliteCacheKib (small −16000/−2000, standard −64000/−8000); `profile` is test-injectable.
function _memdaDbCacheSizeKib(env = process.env, role = 'writer', profile) {
  const sizes = (profile || getMemoryProfile()).sizes.sqliteCacheKib;
  const fallback = role === 'reader' ? sizes.memdaReader : sizes.memdaWriter;
  // Env is a positive KiB count; PRAGMA cache_size wants the negative form (KiB, not pages).
  if (!_hasEnv(env, 'MEMDA_DB_CACHE_KIB')) return fallback;
  const n = Number(env.MEMDA_DB_CACHE_KIB);
  return Number.isFinite(n) && n > 0 ? -Math.trunc(n) : fallback;
}

function _memdaDbJournalSizeLimit(env = process.env) {
  if (!_hasEnv(env, 'MEMDA_DB_JOURNAL_SIZE_LIMIT')) return 67108864; // 64 MB
  const n = Number(env.MEMDA_DB_JOURNAL_SIZE_LIMIT);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 67108864;
}

// Applies the pragma set to a brain-DB connection. Safe on readonly
// connections: busy_timeout/mmap_size/cache_size are legal there, and
// journal_size_limit is a harmless no-op (no journal to bound). Callers must
// NEVER pass this a connection on which they then flip journal_mode — this
// function itself never touches journal_mode.
//
// `role` ('writer' | 'reader') selects the per-role mmap_size/cache_size
// default — see the defaults table above _memdaDbMmapSize for the reasoning.
// Any unrecognized role falls back to 'writer' (the earlier behavior). An optional
// `profile` overrides the process memory profile for cache_size.
function _applyMemdaDbPragmas(d, env = process.env, role = 'writer', profile) {
  d.pragma(`busy_timeout = ${_memdaDbBusyTimeoutMs(env)}`);
  d.pragma(`mmap_size = ${_memdaDbMmapSize(env, role)}`);
  d.pragma(`cache_size = ${_memdaDbCacheSizeKib(env, role, profile)}`);
  d.pragma(`journal_size_limit = ${_memdaDbJournalSizeLimit(env)}`);
}

function _isWriteLockBusyError(err) {
  if (!err) return false;
  if (err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_WRITE_LOCK_BUSY') return true;
  return /write lock busy|SQLITE_BUSY/i.test(String(err.message || ''));
}

function _hasEnv(env, name) {
  return Object.prototype.hasOwnProperty.call(env || {}, name);
}

// Tier is keyed on process ROLE (MEMDA_PROCESS_ROLE, set at fork by the spawning
// client — e.g. brain-owner-worker-client.js) first, isMainThread second. The brain
// OWNER is a forked CHILD PROCESS (see BrainOwnerWorkerClient._spawnOwnerProcess),
// not a worker_thread — inside it, `isMainThread` from node:worker_threads is TRUE,
// which used to fall through to the daemon's 0ms fail-fast tier instead of the
// owner's intended bounded wait. The owner's writes matter most (it's the sole
// writer most callers route through), so it must get the bounded tier regardless
// of isMainThread. Every other role is unaffected: real worker_threads workers
// keep resolving via isMainThread=false below, and the daemon main thread (and any
// other forked-process role, e.g. coding-journal-writer-child) keeps the 0ms
// fail-fast tier it already had.
function _sqliteWriteLockTimeoutMs(env = process.env, mainThread = isMainThread) {
  if (_hasEnv(env, 'MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS')) {
    return _sqliteTimeoutMsFromEnv(env, 'MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS', 0);
  }
  if (env?.MEMDA_PROCESS_ROLE === 'brain-owner-worker') {
    return _sqliteTimeoutMsFromEnv(env, 'MEMDA_WORKER_SQLITE_WRITE_LOCK_TIMEOUT_MS', 5000);
  }
  if (!mainThread) {
    return _sqliteTimeoutMsFromEnv(env, 'MEMDA_WORKER_SQLITE_WRITE_LOCK_TIMEOUT_MS', 5000);
  }
  return 0;
}

// Boot-only bounded SYNC retry for cross-process write-lock contention while
// OPENING the brain (journal_mode=WAL, table create, migrations). Steady-state
// writes keep their 0ms main-thread fail-fast (set at installSqliteWriteLock);
// this runs only during initDb — before the daemon serves — so a transient busy
// lock at boot no longer throws FATAL and crash-loops with "MCP never became
// ready". The wrapped init writes are all idempotent, so re-running is safe.
function _retryBusySync(fn, deadlineMs, pollMs = 50) {
  const start = Date.now();
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!_isWriteLockBusyError(err) || (Date.now() - start) >= deadlineMs) throw err;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, pollMs));
      } catch {
        /* expected: SharedArrayBuffer unavailable — fall through and retry immediately */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Write-lock probes (mirrors CTM's db.js instrumentation). The brain DB is
// contended CROSS-PROCESS (the daemon + each spawned skill subprocess opens its
// own connection to the same file lock), so the primary identity is still the OS
// pid. Runtime workers are worker_threads and share the same pid, so slow/busy
// logs also include a thread label to distinguish daemon-main writes from worker
// writes. We aggregate per-label acquire/busy/hold/wait stats with hold/wait
// histograms (p50/p95) and, on slow/busy events, log the originating caller plus
// the lock HOLDER's pid — so log analysis can map "caller X in pid A/thread B
// blocked by holder pid C". Exposed via
// GET /api/memda/diagnostics/write-lock.
let _writeLockEpisode; srv.$step(() => { (_writeLockEpisode = require('./lib/write-lock-episode').createWriteLockEpisodeTracker()); }, 'const');
let WRITE_LOCK_SLOW_HOLD_MS; srv.$step(() => { (WRITE_LOCK_SLOW_HOLD_MS = _sqlitePositiveInt('MEMDA_WRITE_LOCK_SLOW_HOLD_MS', 250)); }, 'const');
let WRITE_LOCK_SLOW_WAIT_MS; srv.$step(() => { (WRITE_LOCK_SLOW_WAIT_MS = _sqlitePositiveInt('MEMDA_WRITE_LOCK_SLOW_WAIT_MS', 250)); }, 'const');
const WRITE_LOCK_HIST_BUCKETS_MS = [1, 5, 25, 100, 500, 2000];
function _newWriteLockHist() {
  return new Array(WRITE_LOCK_HIST_BUCKETS_MS.length + 1).fill(0);
}
function _writeLockHistAdd(hist, ms) {
  const value = Number(ms) || 0;
  for (let i = 0; i < WRITE_LOCK_HIST_BUCKETS_MS.length; i += 1) {
    if (value < WRITE_LOCK_HIST_BUCKETS_MS[i]) { hist[i] += 1; return; }
  }
  hist[WRITE_LOCK_HIST_BUCKETS_MS.length] += 1;
}
function _writeLockBucketLabel(i) {
  if (i < WRITE_LOCK_HIST_BUCKETS_MS.length) return `<${WRITE_LOCK_HIST_BUCKETS_MS[i]}ms`;
  return `>=${WRITE_LOCK_HIST_BUCKETS_MS[WRITE_LOCK_HIST_BUCKETS_MS.length - 1]}ms`;
}
function _writeLockPercentile(hist, pct) {
  const total = hist.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const target = Math.ceil(total * pct);
  let cumulative = 0;
  for (let i = 0; i < hist.length; i += 1) {
    cumulative += hist[i];
    if (cumulative >= target) return _writeLockBucketLabel(i);
  }
  return _writeLockBucketLabel(hist.length - 1);
}
function _newWriteLockStats() {
  return {
    startedAtMs: Date.now(),
    acquires: 0, busy: 0, contended: 0,
    holdSum: 0, holdMax: 0, holdHist: _newWriteLockHist(),
    waitSum: 0, waitMax: 0, waitHist: _newWriteLockHist(),
    byLabel: new Map(),
  };
}
let _writeLockStats; srv.$step(() => { (_writeLockStats = _newWriteLockStats()); }, 'let');
function _writeLockLabelStat(label) {
  let stat = _writeLockStats.byLabel.get(label);
  if (!stat) {
    stat = { acquires: 0, busy: 0, holdSum: 0, holdMax: 0, waitMax: 0 };
    _writeLockStats.byLabel.set(label, stat);
  }
  return stat;
}
// Identify the originating call site for slow/busy log lines. onEvent runs
// synchronously inside withSqliteWriteLock (invoked synchronously via
// stmt.run/exec/pragma/transaction), so the caller frame is still on the stack.
// Only computed on a slow/busy event (rare), so the Error().stack cost is moot.
function _writeLockCallerHint() {
  try {
    const lines = String(new Error().stack || '').split('\n').slice(2);
    for (const line of lines) {
      if (/sqlite-write-lock\.js|_onWriteLockEvent|_writeLockCallerHint|node:|node_modules/.test(line)) continue;
      const m = line.match(/at\s+(?:(\S+)\s+\()?(?:.*\/)?([^/\s):]+):(\d+):\d+\)?/);
      if (m) return `${m[1] ? m[1] + '@' : ''}${m[2]}:${m[3]}`;
    }
  } catch { /* expected: Error.stack is a non-string / empty under a custom prepareStackTrace or --stack-trace-limit=0; the caller hint degrades to '?' in the slow-lock log line */ }
  return '?';
}
function _writeLockThreadLabel() {
  return isMainThread ? 'main' : `worker:${threadId}`;
}
function _onWriteLockEvent(ev) {
  try {
    const label = ev.label || '';
    const labelStat = _writeLockLabelStat(label);
    const waited = Number(ev.waitedMs) || 0;
    _writeLockStats.waitSum += waited;
    if (waited > _writeLockStats.waitMax) _writeLockStats.waitMax = waited;
    if (waited > labelStat.waitMax) labelStat.waitMax = waited;
    _writeLockHistAdd(_writeLockStats.waitHist, waited);

    if (ev.acquired === false) {
      _writeLockStats.busy += 1;
      labelStat.busy += 1;
      _writeLockEpisode.recordFailFast(ev.error?.lockInfo, waited); // episode, not per-fail-fast
      return;
    }

    _writeLockEpisode.recordAcquired(); const held = Number(ev.heldMs) || 0; // end episode
    _writeLockStats.acquires += 1;
    labelStat.acquires += 1;
    if (ev.contended) _writeLockStats.contended += 1;
    _writeLockStats.holdSum += held;
    if (held > _writeLockStats.holdMax) _writeLockStats.holdMax = held;
    labelStat.holdSum += held;
    if (held > labelStat.holdMax) labelStat.holdMax = held;
    _writeLockHistAdd(_writeLockStats.holdHist, held);

    if (held >= WRITE_LOCK_SLOW_HOLD_MS || waited >= WRITE_LOCK_SLOW_WAIT_MS) {
      console.warn(`[sqlite-write-lock] slow label=${label} heldMs=${held} waitedMs=${waited} contended=${ev.contended} pid=${process.pid} thread=${_writeLockThreadLabel()} caller=${_writeLockCallerHint()}`);
    }
  } catch { /* expected: stats-only observer of a lock event — a malformed ev (no label/heldMs from an older sqlite-write-lock emitter) must never fail the write it describes */ }
}
// Snapshot accumulated write-lock stats for this process. `byLabel` sorted by
// total hold time (the most likely contention culprit first).
function getWriteLockStats() {
  const s = _writeLockStats;
  const topLabelsByHold = [...s.byLabel.entries()]
    .map(([label, v]) => ({
      label,
      acquires: v.acquires,
      busy: v.busy,
      holdSumMs: v.holdSum,
      holdMaxMs: v.holdMax,
      holdAvgMs: v.acquires ? Math.round(v.holdSum / v.acquires) : 0,
      waitMaxMs: v.waitMax,
    }))
    .sort((a, b) => b.holdSumMs - a.holdSumMs)
    .slice(0, 12);
  return {
    pid: process.pid,
    uptimeMs: Date.now() - s.startedAtMs,
    acquires: s.acquires,
    busy: s.busy,
    contended: s.contended,
    hold: {
      sumMs: s.holdSum,
      maxMs: s.holdMax,
      avgMs: s.acquires ? Math.round(s.holdSum / s.acquires) : 0,
      p50: _writeLockPercentile(s.holdHist, 0.5),
      p95: _writeLockPercentile(s.holdHist, 0.95),
    },
    wait: { sumMs: s.waitSum, maxMs: s.waitMax, p95: _writeLockPercentile(s.waitHist, 0.95) },
    topLabelsByHold,
  };
}
// @a4-epilogue-begin
srv.$provide({
  get backfillDefaultBenchmarkProviders() { return backfillDefaultBenchmarkProviders; },
  get backfillOllamaCodingModelCapabilitiesForDb() { return backfillOllamaCodingModelCapabilitiesForDb; },
  get getBenchmarkCoverageSummary() { return getBenchmarkCoverageSummary; },
  get getBenchmarkLeaderboard() { return getBenchmarkLeaderboard; },
  get getBenchmarkLeaderboardWithDimensions() { return getBenchmarkLeaderboardWithDimensions; },
  get getBenchmarkResults() { return getBenchmarkResults; },
  get getBenchmarkRuns() { return getBenchmarkRuns; },
  get insertBenchmarkResult() { return insertBenchmarkResult; },
  get isInvalidBenchmarkResult() { return isInvalidBenchmarkResult; },
  get pruneUnsupportedCloudModelRegistryRowsForDb() { return pruneUnsupportedCloudModelRegistryRowsForDb; },
  get purgeInvalidBenchmarkResults() { return purgeInvalidBenchmarkResults; },
  get sweepModelRegistryAnomalies() { return sweepModelRegistryAnomalies; },
  get createTaskLedgerTables() { return createTaskLedgerTables; },
  get healExecutionShapedSkillTriggers() { return healExecutionShapedSkillTriggers; },
  get MIGRATIONS() { return MIGRATIONS; }, get SCHEMA_VERSION() { return SCHEMA_VERSION; },
  get PROJECT_JOURNAL_OPEN_WORK_LIMIT() { return PROJECT_JOURNAL_OPEN_WORK_LIMIT; },
  get _ruleHostRedact() { return _ruleHostRedact; },
  get _searchConversationMemories() { return _searchConversationMemories; },
  get archiveMemory() { return archiveMemory; },
  get archiveMemoryIfUnrecalled() { return archiveMemoryIfUnrecalled; },
  get commitConversationProjectionV2() { return commitConversationProjectionV2; },
  get countMemories() { return countMemories; }, get getBackfillBootCounts() { return getBackfillBootCounts; },
  get decayImportance() { return decayImportance; },
  get detectRuleHostHygiene() { return detectRuleHostHygiene; }, get getMemory() { return getMemory; },
  get getProjectJournalMemories() { return getProjectJournalMemories; },
  get getProjectMemorySummary() { return getProjectMemorySummary; },
  get getSessionMemorySummaries() { return getSessionMemorySummaries; },
  get insertMemory() { return insertMemory; },
  get listDailyCodingJournals() { return listDailyCodingJournals; },
  get listMemories() { return listMemories; },
  get listMemoriesToSkipExtraction() { return listMemoriesToSkipExtraction; },
  get listMemoryConsolidationCandidates() { return listMemoryConsolidationCandidates; },
  get listStaleUnrecalledJournals() { return listStaleUnrecalledJournals; },
  get markMemoryConsolidated() { return markMemoryConsolidated; },
  get mirrorMemoryToShadow() { return mirrorMemoryToShadow; },
  get readConversationProjectionV2() { return readConversationProjectionV2; },
  get resolvePersonIdentities() { return resolvePersonIdentities; },
  get searchConversationProjectionV2() { return searchConversationProjectionV2; },
  get searchMemories() { return searchMemories; },
  get searchMemoryRecallHints() { return searchMemoryRecallHints; },
  get supersedeOpenCodingJournals() { return supersedeOpenCodingJournals; },
  get touchMemories() { return touchMemories; }, get touchMemory() { return touchMemory; },
  get updateMemory() { return updateMemory; },
  get updateMemoryClassification() { return updateMemoryClassification; },
  get updateMemoryExtraction() { return updateMemoryExtraction; },
  get updateMemoryMetadata() { return updateMemoryMetadata; },
  get resetMemoriesFtsProbe() { return resetMemoriesFtsProbe; },
  get workerRouteCapabilitiesModule() { return workerRouteCapabilitiesModule; },
  get VALID_AUTH_METHODS() { return VALID_AUTH_METHODS; },
  get _modelProviderHasCredential() { return _modelProviderHasCredential; },
  get clearModelRegistryOverrides() { return clearModelRegistryOverrides; },
  get countModelFacts() { return countModelFacts; },
  get countModelRegistryByProvider() { return countModelRegistryByProvider; },
  get deleteModelProvider() { return deleteModelProvider; },
  get deleteModelRegistryByProvider() { return deleteModelRegistryByProvider; },
  get deleteModelRegistryEntry() { return deleteModelRegistryEntry; },
  get disableModelRegistryEntry() { return disableModelRegistryEntry; },
  get disableModelProviderByType() { return disableModelProviderByType; },
  get enableModelProviderByType() { return enableModelProviderByType; },
  get ensureModelRoutingPolicy() { return ensureModelRoutingPolicy; },
  get estimateModelUsageCost() { return estimateModelUsageCost; },
  get findModelRegistryForUsage() { return findModelRegistryForUsage; },
  get getAgentRunnerScorecard() { return getAgentRunnerScorecard; },
  get getModelDefault() { return getModelDefault; }, get getModelFacts() { return getModelFacts; },
  get getModelFactsBootCensusRouteCounts() { return getModelFactsBootCensusRouteCounts; },
  get getModelProvider() { return getModelProvider; },
  get getModelProviderWithKey() { return getModelProviderWithKey; },
  get getModelRegistryEntry() { return getModelRegistryEntry; },
  get getModelRoutingPolicy() { return getModelRoutingPolicy; },
  get getModelScorecard() { return getModelScorecard; },
  get getModelScorecardForTask() { return getModelScorecardForTask; },
  get getModelScorecardsBatch() { return getModelScorecardsBatch; },
  get getModelUsageLedgerEntry() { return getModelUsageLedgerEntry; },
  get getPreferredModelProviderForType() { return getPreferredModelProviderForType; },
  get getProviderAuthMethod() { return getProviderAuthMethod; },
  get getProviderByType() { return getProviderByType; },
  get getProviderRoutePolicy() { return getProviderRoutePolicy; },
  get hasModelRoutingPolicyRoutes() { return hasModelRoutingPolicyRoutes; },
  get insertAgentRunnerEvaluation() { return insertAgentRunnerEvaluation; },
  get insertModelEvaluation() { return insertModelEvaluation; }, get listAllModels() { return listAllModels; },
  get listEnabledProviders() { return listEnabledProviders; },
  get listExecutableModelProvidersByType() { return listExecutableModelProvidersByType; },
  get listModelCountsByProvider() { return listModelCountsByProvider; },
  get listModelDefaults() { return listModelDefaults; }, get listModelFacts() { return listModelFacts; },
  get listModelProviders() { return listModelProviders; },
  get listKeyedProviderIds() { return listKeyedProviderIds; },
  get listModelRoutingPolicyRoutes() { return listModelRoutingPolicyRoutes; },
  get listModelUsageLedger() { return listModelUsageLedger; },
  get listModelsByProvider() { return listModelsByProvider; },
  get recordModelUsage() { return recordModelUsage; },
  get replaceModelRoutingPolicyRoutes() { return replaceModelRoutingPolicyRoutes; },
  get seedModelRoutingPolicyRoutes() { return seedModelRoutingPolicyRoutes; },
  get saveSetupProvider() { return saveSetupProvider; },
  get setDefaultProviderSelection() { return setDefaultProviderSelection; },
  get setModelDefault() { return setModelDefault; },
  get setProviderAuthMethod() { return setProviderAuthMethod; },
  get setProviderRoutePolicy() { return setProviderRoutePolicy; },
  get setTaskModelDefault() { return setTaskModelDefault; },
  get sortModelProvidersByRoutePolicy() { return sortModelProvidersByRoutePolicy; },
  get summarizeModelUsageBuckets() { return summarizeModelUsageBuckets; },
  get summarizeModelUsageLedger() { return summarizeModelUsageLedger; },
  get summarizeSessionModelUsage() { return summarizeSessionModelUsage; },
  get totalModelUsage() { return totalModelUsage; },
  get updateModelRoutingPolicy() { return updateModelRoutingPolicy; },
  get upsertModelFacts() { return upsertModelFacts; },
  get upsertModelProvider() { return upsertModelProvider; },
  get upsertModelRegistryEntry() { return upsertModelRegistryEntry; },
  get workerRouteProfileFacts() { return workerRouteProfileFacts; },
  get listModelRegistryPage() { return listModelRegistryPage; },
  get countModelRegistry() { return countModelRegistry; },
  get listModelRegistryByIds() { return listModelRegistryByIds; },
  get listModelFactsPage() { return listModelFactsPage; },
  get listModelRegistryFallbackSummary() { return listModelRegistryFallbackSummary; },
  get appendTurnLedgerEvent() { return appendTurnLedgerEvent; },
  get acknowledgeTurnLedgerOutboxThrough() { return acknowledgeTurnLedgerOutboxThrough; },
  get auditTurnLedger() { return auditTurnLedger; },
  get getBestWorstExamples() { return getBestWorstExamples; },
  get getCodingSessions() { return getCodingSessions; }, get getHarvestState() { return getHarvestState; },
  get getModelEvaluationTimeline() { return getModelEvaluationTimeline; },
  get getModelTaskScores() { return getModelTaskScores; }, get getModelWinRates() { return getModelWinRates; },
  get getModelWinRatesForModel() { return getModelWinRatesForModel; },
  get getPromotionActivityLog() { return getPromotionActivityLog; },
  get getPromotionCandidates() { return getPromotionCandidates; },
  get getShadowResultById() { return getShadowResultById; },
  get getShadowResults() { return getShadowResults; },
  get getShadowResultsForReview() { return getShadowResultsForReview; },
  get getTrainingRuns() { return getTrainingRuns; },
  get getTurnLedgerSnapshot() { return getTurnLedgerSnapshot; },
  get insertCodingSession() { return insertCodingSession; },
  get insertShadowResult() { return insertShadowResult; },
  get insertTrainingRun() { return insertTrainingRun; },
  get markBenchmarkGenerated() { return markBenchmarkGenerated; },
  get listTurnLedgerEvents() { return listTurnLedgerEvents; },
  get listTurnLedgerOutbox() { return listTurnLedgerOutbox; },
  get markTurnLedgerOutboxDelivered() { return markTurnLedgerOutboxDelivered; },
  get recordTurnLedgerOutboxFailure() { return recordTurnLedgerOutboxFailure; },
  get updateHarvestState() { return updateHarvestState; },
  get updateShadowResultEval() { return updateShadowResultEval; },
  get updateTrainingRun() { return updateTrainingRun; },
  get upsertModelTaskScore() { return upsertModelTaskScore; }, get _columnExists() { return _columnExists; },
  get _tableExists() { return _tableExists; },
  get ensureMemorySourceUniqueIndex() { return ensureMemorySourceUniqueIndex; },
  get ensureMemorySourceUniqueIndexOnly() { return ensureMemorySourceUniqueIndexOnly; },
  get findSchemaIssues() { return findSchemaIssues; },
  get __setMigrationForTest() { return __setMigrationForTest; },
  get __resetMigrationsForTest() { return __resetMigrationsForTest; },
  get _getBrainMigrationRunner() { return _getBrainMigrationRunner; },
  get prepareMigrationBackup() { return prepareMigrationBackup; },
  get __migrationRunnerForCli() { return __migrationRunnerForCli; },
  get __applyMigrationsForTest() { return __applyMigrationsForTest; },
  get ensureSchema() { return ensureSchema; }, get _detectUpgrade() { return _detectUpgrade; },
  get getDb() { return getDb; }, get isDbOpen() { return isDbOpen; }, get isReadOnly() { return isReadOnly; },
  get getDbPath() { return getDbPath; }, get getStorageRisk() { return getStorageRisk; },
  get _checkStoragePolicy() { return _checkStoragePolicy; }, get _loadSqliteVec() { return _loadSqliteVec; },
  get _quickCheckFile() { return _quickCheckFile; },
  get _recoverCorruptDbIfNeeded() { return _recoverCorruptDbIfNeeded; },
  get _openDatabaseWithRecovery() { return _openDatabaseWithRecovery; },
  get _sqliteTimeoutMs() { return _sqliteTimeoutMs; }, get _sqlitePositiveInt() { return _sqlitePositiveInt; },
  get _memdaDbBusyTimeoutMs() { return _memdaDbBusyTimeoutMs; },
  get _memdaDbMmapSize() { return _memdaDbMmapSize; },
  get _memdaDbCacheSizeKib() { return _memdaDbCacheSizeKib; },
  get _memdaDbJournalSizeLimit() { return _memdaDbJournalSizeLimit; },
  get _applyMemdaDbPragmas() { return _applyMemdaDbPragmas; },
  get _sqliteWriteLockTimeoutMs() { return _sqliteWriteLockTimeoutMs; },
  get _retryBusySync() { return _retryBusySync; }, get _newWriteLockStats() { return _newWriteLockStats; },
  get _writeLockStats() { return _writeLockStats; }, set _writeLockStats(v) { _writeLockStats = v; },
  get _onWriteLockEvent() { return _onWriteLockEvent; }, get getWriteLockStats() { return getWriteLockStats; },
}, 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccffffffffffffffffffffffffffffffffflff');
}; // @a4-epilogue-end
