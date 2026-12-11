const S = require('../state');
const syncOutbox = require('../parts/01-sync-outbox');
const writeLock = require('../parts/03-write-lock');
const currentHosted = require('../parts/06-current-hosted');
const migrateTo2 = require('../parts/08-migrate-to-2');
const pclassifyDomain = require('../parts/10-classify-domain');
const runMigrations2 = require('../parts/13-run-migrations-2');
const recordSync = require('../parts/14-record-sync');
const updateStartup = require('../parts/20-update-startup');
const ploadScrollback = require('../parts/22-load-scrollback');
const getSession = require('../parts/23-get-session');
const getSession3 = require('../parts/25-get-session-3');
const setSession = require('../parts/27-set-session');
const path = require('path');

{ const __split_t = require('../../lib/terminal-draft-delivery-ledger'); S.retainDraftImagesForPromptDeletionOnHandle = __split_t.retainDraftImagesForPromptDeletionOnHandle; }
// --- SQLite Database Layer (WAL mode, better-sqlite3) ---
{ const __split_t = require('../../lib/media-journal-projection'); S.applyMediaJournalEntryOnHandle = __split_t.applyMediaJournalEntryOnHandle; S.listPurgedDraftAttachmentIdsOnHandle = __split_t.listPurgedDraftAttachmentIdsOnHandle; S._purgeTerminalDraftOnHandle = __split_t._purgeTerminalDraftOnHandle; }


// The single tier-2 agent-title apply, reused by the
// one-shot backfill (applyAgentTitleBackfillRows below) exactly as the ingest path uses it.
{ const __split_t = require('../../lib/agent-title-apply'); S.applyAgentTitleSignals = __split_t.applyAgentTitleSignals; }
{ const __split_t = require('../../lib/terminal-draft-create'); S.createLegacyTerminalDraftCreate = __split_t.createLegacyTerminalDraftCreate; }
// The shared canonical draft lifecycle contract — lifecycle-version reader,
// complete canonical field projection + comparator, and the single version allocator. Shared with
// lib/media-store.js so both lanes decide "same record" and "newer record" identically.
{ const __split_t = require('../../lib/terminal-draft-lifecycle'); S.CTM_DRAFT_STATE_VERSION_MAX = __split_t.DRAFT_STATE_VERSION_MAX; S.canonicalDraftDiff = __split_t.canonicalDraftDiff; S.readDraftStateVersion = __split_t.readDraftStateVersion; S._legacyDraftStateVersion = __split_t.legacyDraftStateVersion; S._nextDraftStateVersion = __split_t.nextDraftStateVersion; }
{ const __split_t = require('../../lib/terminal-draft-request-cancellations'); S.createLegacyDraftCancellationOperations = __split_t.createLegacyDraftCancellationOperations; }
{ const __split_t = require('../../lib/migrations/v43-terminal-draft-request-cancellations'); S.migrateToV43 = __split_t.migrateToV43; }
{ const __split_t = require('../../lib/migrations/v44-conversation-history-lifetime'); S.migrateToV44 = __split_t.migrateToV44; }
{ const __split_t = require('../../lib/migrations/v45-session-lead-route'); S._migrateToV45Impl = __split_t.migrateToV45; }
{ const __split_t = require('../../lib/migrations/v46-session-lead-token'); S._migrateToV46Impl = __split_t.migrateToV46; }
{ const __split_t = require('../../lib/migrations/v48-delegate-pref-mirror'); S._migrateToV48Impl = __split_t.migrateToV48; }
{ const __split_t = require('../../lib/approval-held-decision-store'); S.createApplyActiveApprovalMutation = __split_t.createApplyActiveApprovalMutation; S.createExpireStaleHeldApprovalDecision = __split_t.createExpireStaleHeldApprovalDecision; S.createSupersedeHeldApprovalDecision = __split_t.createSupersedeHeldApprovalDecision; }
{ const __split_t = require('../../lib/approval-decision-columns'); S.ensureApprovalDecisionColumns = __split_t.ensureApprovalDecisionColumns; }
// Shared SQL, also used off-thread by
// workers/read-pool-worker.js's 'memdaPermissionReconcileRead' case.
{ const __split_t = require('../../lib/memda-permission-reconcile-query'); S.queryNonTerminalPtyRuntimeApprovals = __split_t.queryNonTerminalPtyRuntimeApprovals; S.queryForwardingMemdaPermissionResolutions = __split_t.queryForwardingMemdaPermissionResolutions; }

// One SQLite destination is a file SET —
// the base plus its -journal/-wal/-shm sidecars. Every backup and live-copy writer reclaims the
// whole set when it throws, so no orphan sidecar (or base) survives a failed write.
{ const __split_t = require('../../lib/sqlite-file-set'); S.removeSqliteFileSet = __split_t.removeSqliteFileSet; }



{ const __split_t = require('node:worker_threads'); S.threadId = __split_t.threadId; S.isMainThread = __split_t.isMainThread; }
S.rowCursorRegistry = require('../../lib/row-cursor-registry');
{ const __split_t = require('../../lib/session-identity-guard'); S.reapGhostRows = __split_t.reapGhostRows; S.agentRowGhostVerdict = __split_t.agentRowGhostVerdict; }
S.conversationSourceRegistry = require('../../lib/conversation-source-registry');
S.conversationCommitKernel = require('../../lib/conversation-commit-kernel');
S.conversationStoreV2 = require('../../lib/conversation-store-v2');
// The clock's identity seam (it cannot import instance-identity-access; see its header).
require('../../lib/conversation-item-clock').setConversationInstanceIdResolver(() => {
  try { return currentHosted.getCurrentHostedInstanceIdStrict(); } catch { /* expected: identity not readable yet (pre-initDb / bare fixture) — the clock keeps origin '' rather than mislabelling */ return ''; }
});
S.memdaHistoryCutoverV2 = require('../../lib/memda-history-cutover-v2');
{ const __split_t = require('../../lib/storage/review-repos-store'); S.createReviewReposStore = __split_t.createReviewReposStore; }
{ const __split_t = require('../../lib/storage/resume-lineage-store'); S.insertResumeLineage = __split_t.insertResumeLineage; }
// workspace_bindings.git_remote stores the NORMALIZED key, never a raw remote URL.
{ const __split_t = require('@memda/shared/git-remote-key'); S.normalizeGitRemote = __split_t.normalizeGitRemote; }

{ const __split_t = require('child_process'); S.execFileSync = __split_t.execFileSync; }
{ const __split_t = require('../../lib/agent-capabilities'); S.normalizeAgentType = __split_t.normalizeAgentType; }
{ const __split_t = require('../../lib/permission-intent-schema'); S.PERMISSION_INTENT_COLUMNS = __split_t.PERMISSION_INTENT_COLUMNS; S.normalizeExpectedIntent = __split_t.normalizeExpectedIntent; S.buildExpectedIntentFromRow = __split_t.buildExpectedFromRow; }
{ const __split_t = require('../../lib/session-history'); S.codexRolloutIdFromPath = __split_t.codexRolloutIdFromPath; S.readCodexRolloutMetadata = __split_t.readCodexRolloutMetadata; }
// Single shared
// runtime_tasks query/parse, also required by workers/read-pool-worker.js's 'readRuntimeTasks'
// op -- see that module's header for why this must be the only implementation.
{ const __split_t = require('../../lib/runtime-task-row-query'); S.parseRuntimeTaskRow = __split_t.parseRuntimeTaskRow; S.listRuntimeTasksFromDb = __split_t.listRuntimeTasksFromDb; }
S.transcriptStore = require('../../lib/transcript-store');
{ const __split_t = S.transcriptStore; S.ensureTranscriptTables = __split_t.ensureTranscriptTables; S.healSelfLinkedTranscriptKeys = __split_t.healSelfLinkedTranscriptKeys; S.drainFtsIndexDebtOnHandle = __split_t.drainFtsIndexDebt; S.listPendingConversationUpdatesOnHandle = __split_t.listPendingConversationUpdates; S.markConversationUpdatePublishedOnHandle = __split_t.markConversationUpdatePublished; S.markConversationUpdateUnresolvableOnHandle = __split_t.markConversationUpdateUnresolvable; }
{ const __split_t = require('../../lib/migrations/v13-canonical-row-ownership'); S.ensureCanonicalOwnershipMigrationSchema = __split_t.ensureCanonicalOwnershipMigrationSchema; S.runCanonicalOwnershipMigrationOnHandle = __split_t.runCanonicalOwnershipMigration; }
{ const __split_t = require('../../lib/migrations/v14-conversation-source-kernel'); S.runConversationSourceMigrationOnHandle = __split_t.runConversationSourceMigration; }
{ const __split_t = require('../../lib/migrations/v15-incremental-import-control-plane'); S.runIncrementalImportControlPlaneMigration = __split_t.runIncrementalImportControlPlaneMigration; }
{ const __split_t = require('../../lib/migrations/v16-memda-submit-order'); S.runMemdaSubmitOrderMigration = __split_t.runMemdaSubmitOrderMigration; S.getMemdaSubmitOrderMigrationStatusOnHandle = __split_t.getMemdaSubmitOrderMigrationStatus; }
{ const __split_t = require('../../lib/migrations/dc-legacy-row-store-upgrade'); S.legacyRowStoreUpgradeStatus = __split_t.retirementStatus; S.runLegacyRowStoreUpgradeOnHandle = __split_t.runRetirementMigration; S.markLegacyRowStoreUpgradeCompleteIfAbsent = __split_t.markRetiredIfAbsent; }
// Per-version extraction of the schema-version ladder's
// migrateToVN bodies (v2..v12, v17 — v18's stays-PENDING semantics are untouched and
// stay inline; v1/v13-v16 were already extracted). Each thin migrateToVN() wrapper in
// this file delegates to the impl below, passing whatever db.js-private helpers that
// version's body needs.
{ const __split_t = require('../../lib/migrations/v1-schema-split'); S._migrateToV1Impl = __split_t.migrateToV1; S._createV1TablesImpl = __split_t.createV1Tables; }
{ const __split_t = require('../../lib/migrations/v2-slug-backfill-crosslink-repair'); S._migrateToV2Impl = __split_t.migrateToV2; }
{ const __split_t = require('../../lib/migrations/v3-title-fallback-columns'); S._migrateToV3Impl = __split_t.migrateToV3; }
{ const __split_t = require('../../lib/migrations/v4-provider-resume-alias'); S._migrateToV4Impl = __split_t.migrateToV4; }
{ const __split_t = require('../../lib/migrations/v5-title-provenance-status'); S._migrateToV5Impl = __split_t.migrateToV5; }
{ const __split_t = require('../../lib/migrations/v6-session-model-preferences'); S._migrateToV6Impl = __split_t.migrateToV6; }
{ const __split_t = require('../../lib/migrations/v7-provider-thread-lineage'); S._migrateToV7Impl = __split_t.migrateToV7; }
{ const __split_t = require('../../lib/migrations/v8-provider-child-detachment'); S._migrateToV8Impl = __split_t.migrateToV8; }
{ const __split_t = require('../../lib/migrations/v9-canonical-model-aliases'); S._migrateToV9Impl = __split_t.migrateToV9; }
{ const __split_t = require('../../lib/migrations/v10-drop-scrollback-log'); S._migrateToV10Impl = __split_t.migrateToV10; }
{ const __split_t = require('../../lib/migrations/v11-claude-desktop-fork-linkage'); S._migrateToV11Impl = __split_t.migrateToV11; }
{ const __split_t = require('../../lib/migrations/v12-smart-routing-summaries'); S._migrateToV12Impl = __split_t.migrateToV12; }
{ const __split_t = require('../../lib/migrations/v17-v16-rollout-reconciliation'); S._migrateToV17Impl = __split_t.migrateToV17; }
{ const __split_t = require('../../lib/migrations/v22-transcript-history-indexes'); S._migrateToV22Impl = __split_t.migrateToV22; S.ensureTranscriptHistoryIndexes = __split_t.ensureTranscriptHistoryIndexes; }
{ const __split_t = require('../../lib/migrations/v23-retire-session-message-rows'); S._migrateToV23Impl = __split_t.migrateToV23; } { const __split_t = require('../../lib/migrations/v24-session-title-mirror'); S._migrateToV24Impl = __split_t.migrateToV24; } // the title mirror
{ const __split_t = require('../../lib/migrations/v25-conversation-provenance'); S._migrateToV25Impl = __split_t.migrateToV25; S.backfillSetupTurnOwners = __split_t.backfillSetupTurnOwners; } { const __split_t = require('../../lib/migrations/v26-conversation-turn-ownership'); S._migrateToV26Impl = __split_t.migrateToV26; } { const __split_t = require('../../lib/migrations/v27-purge-activity-summary'); S._migrateToV27Impl = __split_t.migrateToV27; } { const __split_t = require('../../lib/migrations/v28-review-repos'); S._migrateToV28Impl = __split_t.migrateToV28; } // conversation provenance; v26 turn ownership by position; v27 activity_summary purge; setup-owner backfill; v28 review_repos table
{ const __split_t = require('../../lib/migrations/v29-usage-accounting'); S._migrateToV29Impl = __split_t.migrateToV29; }
{ const __split_t = require('../../lib/migrations/v30-usage-reporting'); S._migrateToV30Impl = __split_t.migrateToV30; }
{ const __split_t = require('../../lib/migrations/v31-conversation-turn-index'); S._migrateToV31Impl = __split_t.migrateToV31; } { const __split_t = require('../../lib/conversation-turn-index'); S.backfillTurnIndex = __split_t.backfillTurnIndex; } { const __split_t = require('../../lib/migrations/v32-conversation-turn-index-compaction-rule'); S._migrateToV32Impl = __split_t.migrateToV32; } { const __split_t = require('../../lib/migrations/v33-session-durability'); S._migrateToV33Impl = __split_t.migrateToV33; } { const __split_t = require('../../lib/migrations/v34-import-skipped-status'); S._migrateToV34Impl = __split_t.migrateToV34; }
{ const __split_t = require('../../lib/migrations/v35-delegated-worker-runtime'); S._migrateToV35Impl = __split_t.migrateToV35; }
{ const __split_t = require('../../lib/migrations/v36-conversation-projection-deletes'); S._migrateToV36Impl = __split_t.migrateToV36; } { const __split_t = require('../../lib/migrations/v37-conversation-turn-index-clear-kind'); S._migrateToV37Impl = __split_t.migrateToV37; }
{ const __split_t = require('../../lib/migrations/v38-session-workspace-activity'); S._migrateToV38Impl = __split_t.migrateToV38; } { const __split_t = require('../../lib/migrations/v39-microsoft-owner-auth'); S._migrateToV39Impl = __split_t.migrateToV39; } { const __split_t = require('../../lib/migrations/v40-session-lead-effort'); S._migrateToV40Impl = __split_t.migrateToV40; } { const __split_t = require('../../lib/migrations/v41-conversation-usage-turn-changes'); S._migrateToV41Impl = __split_t.migrateToV41; } { const __split_t = require('../../lib/migrations/v42-coding-session-model-state'); S._migrateToV42Impl = __split_t.migrateToV42; } { const __split_t = require('../../lib/storage/coding-session-model-store'); S.createCodingSessionModelStore = __split_t.createCodingSessionModelStore; S.createCodingSessionModelCompatibilityProjector = __split_t.createCodingSessionModelCompatibilityProjector; } { const __split_t = require('../../lib/migrations/v47-remote-command-receipts'); S._migrateToV47Impl = __split_t.migrateToV47; }
{ const __split_t = require('../../lib/migrations/v49-coding-model-transitions'); S._migrateToV49Impl = __split_t.migrateToV49; }
{ const __split_t = require('../../lib/migrations/v52-coding-session-launch-generations'); S._migrateToV52Impl = __split_t.migrateToV52; S.ensureCodingSessionLaunchGenerationSchema = __split_t.ensureCodingSessionLaunchGenerationSchema; }
{ const __split_t = require('../../lib/migrations/v54-session-lead-model'); S._migrateToV54Impl = __split_t.migrateToV54; }
// The no-echo scan offset's table is ensure-only — the ladder is closed at v64 — so, like v52/v53, its DDL is reached through this binding (the store calls the module directly on its first write; the binding is the boot-side home a catalog entry would use).
{ const __split_t = require('../../lib/migrations/v75-lead-model-pin-scans'); S.ensureLeadModelPinScansSchema = __split_t.ensureLeadModelPinScansSchema; }
{ const __split_t = require('../../lib/migrations/v53-session-model-intent'); S._migrateToV53Impl = __split_t.migrateToV53; S.ensureSessionModelIntentSchema = __split_t.ensureSessionModelIntentSchema; }
{ const __split_t = require('../../lib/storage/coding-session-generation-store'); S.createCodingSessionGenerationStore = __split_t.createCodingSessionGenerationStore; }
{ const __split_t = require('../../lib/lead-model-transition-store'); S.createLeadModelTransitionStore = __split_t.createLeadModelTransitionStore; S.resumesCandidateFork = __split_t.resumesCandidateFork; }
{ const __split_t = require('../../lib/storage/session-model-intent-store'); S.createSessionModelIntentStore = __split_t.createSessionModelIntentStore; }
{ const __split_t = require('../../lib/storage/session-lead-effort-store'); S.createSessionLeadEffortStore = __split_t.createSessionLeadEffortStore; }
{ const __split_t = require('../../lib/storage/session-lead-model-store'); S.createSessionLeadModelStore = __split_t.createSessionLeadModelStore; }
{ const __split_t = require('../../lib/storage/session-lead-route-store'); S.createSessionLeadRouteStore = __split_t.createSessionLeadRouteStore; S.createSessionLeadTokenStore = __split_t.createSessionLeadTokenStore; }
{ const __split_t = require('../../lib/storage/delegate-pref-mirror-store'); S.createDelegatePrefMirrorStore = __split_t.createDelegatePrefMirrorStore; }
{ const __split_t = require('../../lib/storage/session-workspace-activity-store'); S.createSessionWorkspaceActivityStore = __split_t.createSessionWorkspaceActivityStore; }
S.conversationChangeFeed = require('../../lib/conversation-change-feed');
{ const __split_t = require('../../lib/migrations/errors'); S.MigrationFailedError = __split_t.MigrationFailedError; }
S.usageAccountingStore = require('../../lib/usage-accounting-store').createUsageAccountingBindings(writeLock.getDomainDb); S.sessionEditPathsStore = require('../../lib/storage/session-edit-paths-store').createSessionEditPathsStore({ getCoreDb: () => writeLock.getDomainDb('core'), flushWal: () => recordSync.flushWal() }); S.programStore = require('../../lib/storage/program-store').createProgramStore({ getCoreDb: () => writeLock.getDomainDb('core'), flushWal: () => recordSync.flushWal() }); S.hubRoleStore = require('../../lib/storage/hub-role-store').createHubRoleStore({ getCoreDb: () => writeLock.getDomainDb('core'), flushWal: () => recordSync.flushWal() }); S.laneTrialStore = require('../../lib/storage/lane-trial-store').createLaneTrialStore({ getCoreDb: () => writeLock.getDomainDb('core'), flushWal: () => recordSync.flushWal() }); S.laneReviewStore = require('../../lib/storage/lane-review-store').createLaneReviewStore({ getCoreDb: () => writeLock.getDomainDb('core'), flushWal: () => recordSync.flushWal() }); // The final-review store's writer, same owner zone and closed-action shape as the lane-trial store // The target-owned hub role — same owner-execution zone and single closed action shape as the program store // The lane-trial store's writer, same zone and shape // Owner-side writer; the program store's single writer
S.peerHostHistoryStore = require('../../lib/storage/peer-host-history-store').createPeerHostHistoryStore({ getTelemetryDb: () => writeLock.getDomainDb('telemetry') });
// OWNER HALF: the linear CTM history journal — ONE owner
// action, nine closed ops, five ensure-only core tables. Every dependency is INJECTED (the store never
// requires db.js back): flip-aware handles, this box's id, the legacy applier it drives per source, and
// the two projections the bounded bootstrap reuses so a seeded row matches an incrementally captured one.
S.populationHistoryStore = require('../../lib/storage/population-history-store').createPopulationHistoryStore({
  getCoreDb: () => writeLock.getDomainDb('core'),
  getDomainDb: (domain) => writeLock.getDomainDb(domain),
  getTableDb: (table) => writeLock.dbFor(table),
  selfInstanceId: () => currentHosted._currentHostedInstanceId(),
  applySyncEntries: (options) => setSession.applySyncEntries(options),
  projectStartupTask: (row) => updateStartup._startupTaskRow(row) || row,
  sessionContentGeneration: (sessionId) => writeLock._sessionContentGenerationOnHandle(null, sessionId).generation,
  // The raw-file seed reader
  // (`readFileSeedSources` over lib/sync-transcript-file.js) is GONE — no session's transcript file is
  // shipped. The store keeps only its bounded phase reader; its `transcripts` feature kind is pinned OFF
  // (db/parts/01-sync-outbox.js), so no `population_history_file_seed` row is ever enqueued.
  featureEnabled: (kind) => syncOutbox._syncFeatureEnabled(kind),
  flushWal: () => recordSync.flushWal(),
});
{ const __split_t = require('../../lib/remote-tab-interests'); S.REMOTE_TAB_OWNERS_SETTING_KEY = __split_t.SETTING_KEY; } S.isLocalIntentSettingKey = require('../../lib/notify-prefs-pool').isLocalIntentSettingKey; // Local-intent keys never sync // Local-intent boundary — this box's own saved-tab owner hint never syncs
S.sessionRuntimeEvidence = require('../../lib/session-runtime/db-evidence'); { const __split_t = require('../../lib/migrations/v21-memda-cutover-source-path'); S._migrateToV21Impl = __split_t.migrateToV21; } // the Memda cutover source-path migration
{ const __split_t = require('@memda/shared/conversation-provenance'); S.classifyUserProvenance = __split_t.classifyUserProvenance; }
{ const __split_t = require('../../lib/session-image-refs'); S.buildSessionImageRefs = __split_t.buildSessionImageRefs; }
{ const __split_t = require('../../lib/runtime-contract'); S.normalizeRuntimeEvent = __split_t.normalizeRuntimeEvent; S.normalizeTurnRecord = __split_t.normalizeTurnRecord; S.normalizeInputEnvelope = __split_t.normalizeInputEnvelope; S.normalizeRouteSnapshot = __split_t.normalizeRouteSnapshot; S.normalizeApprovalRecord = __split_t.normalizeApprovalRecord; }
S.runtimeApprovalV2 = require('../../lib/runtime-approval-store-v2');
{ const __split_t = require('../../lib/sqlite-driver'); S.classifySqliteError = __split_t.classifySqliteError; S.ensureSqliteDriverReady = __split_t.ensureSqliteDriverReady; S.getSqliteDriverStatus = __split_t.getSqliteDriverStatus; S.loadSqliteDriver = __split_t.loadSqliteDriver; S.recordDriverEvent = __split_t.recordDriverEvent; }
{ const __split_t = require('../../lib/error-sink'); S.createErrorSink = __split_t.createErrorSink; }
{ const __split_t = require('@memda/shared/sqlite-storage-policy'); S.enforceSqliteStoragePolicy = __split_t.enforceSqliteStoragePolicy; }
{ const __split_t = require('@memda/shared/sqlite-write-lock'); S.installSqliteWriteLock = __split_t.installSqliteWriteLock; S.retryOnWriteLockBusy = __split_t.retryOnWriteLockBusy; }
{ const __split_t = require('@memda/shared/conversation-storage-v2-contract'); S.CTM_RETIRED_HISTORY_TABLES = __split_t.CTM_RETIRED_HISTORY_TABLES; }
{ const __split_t = require('@memda/shared/db-migration-runner'); S._createMigrationRunner = __split_t.createMigrationRunner; S._RunnerMigrationFailedError = __split_t.MigrationFailedError; }
// Pure release schema authority — data + pure functions, no app/native dependency.
{ const __split_t = require('@memda/shared/release-contract'); S.assertMigrationRegistry = __split_t.assertMigrationRegistry; }
// Backup retention policy shared with Memda.
S.backupRetention = require('@memda/shared/backup-retention');

S.dbErrorSink = S.createErrorSink({ name: 'db' });
S.transcriptStore.setErrorSink?.(S.dbErrorSink);
S.rowCursorRegistry.setErrorSink?.(S.dbErrorSink);
{ const __split_t = require('@memda/shared/sqlite-owner-guard'); S.assertNoForeignSqliteOwner = __split_t.assertNoForeignSqliteOwner; }
{ const __split_t = require('@memda/shared/sqlite-owner-write-queue'); S.createSqliteOwnerWriteQueue = __split_t.createSqliteOwnerWriteQueue; }
{ const __split_t = require('@memda/shared/storage'); S.createDirectShadowTap = __split_t.createDirectShadowTap; S.withDirectShadowSuppressed = __split_t.withDirectShadowSuppressed; }
{ const __split_t = require('../../lib/backup-status'); S.buildHostedBackupStatus = __split_t.buildHostedBackupStatus; }
{ const __split_t = require('../../lib/image-file-validation'); S.validateImageFile = __split_t.validateImageFile; }
{ const __split_t = require('@memda/shared/state-classes'); S.listStateClasses = __split_t.listStateClasses; }
{ const __split_t = require('../../lib/host-identity'); S.computeHostFingerprint = __split_t.computeHostFingerprint; S.computeHostLocator = __split_t.computeHostLocator; S.defaultHostIdentityInstanceId = __split_t.defaultInstanceId; S.ensureHostIdentity = __split_t.ensureHostIdentity; S.identityFilePath = __split_t.identityFilePath; S._isSameOwnerLineagePure = __split_t.isSameOwnerLineage; S._lineageCrossHost = __split_t.lineageCrossHost; S._ownerLineageComponentPure = __split_t.ownerLineageComponent; S.readOsMachineIdHash = __split_t.readOsMachineIdHash; }
{ const __split_t = require('../../lib/resource-lease'); S.ensureResourceLeaseSchema = __split_t.ensureResourceLeaseSchema; S.inspectResourceLease = __split_t.inspectResourceLease; S.acquireResourceLease = __split_t.acquireResourceLease; S.renewResourceLease = __split_t.renewResourceLease; S.transferResourceLease = __split_t.transferResourceLease; }
{ const __split_t = require('../../lib/domain-db-paths'); S.resolveDomainDbPath = __split_t.resolveDomainDbPath; S.isDomainSplitEnabled = __split_t.isDomainSplitEnabled; S.CORE_DB_FILENAME = __split_t.CORE_DB_FILENAME; S.TELEMETRY_DB_FILENAME = __split_t.TELEMETRY_DB_FILENAME; }
{ const __split_t = require('../../lib/db-domains'); S.domainForTable = __split_t.domainForTable; S.isKnownTable = __split_t.isKnownTable; S.BASE_RESIDENT_TABLES = __split_t.BASE_RESIDENT_TABLES; S.FTS_REBUILD_SQL = __split_t.FTS_REBUILD_SQL; }
{ const __split_t = require('../../lib/delete-ctm-session-saga'); S.runDeleteCtmSessionSaga = __split_t.runDeleteCtmSessionSaga; S.CORE_CLEANUP_TABLES = __split_t.CORE_CLEANUP_TABLES; }

S._settingsShadow = S.createDirectShadowTap({
  prefix: 'CTM',
  ops: [
    'getSetting', 'getSettingsByPrefix', 'setSetting', 'deleteSetting',
    'createPrompt', 'updatePrompt', 'getPrompt', 'listPrompts',
    'listChildPrompts', 'setPromptParent', 'deletePrompt',
    'reorderPrompts', 'getPromptVersions',
    'createFolder', 'listFolders', 'updateFolder', 'deleteFolder', 'reorderFolders',
    'createTemplate', 'listTemplates', 'getTemplate', 'deleteTemplate',
    'trackPromptUsage', 'getPromptUsageStats',
    'createChain', 'getChain', 'listChains', 'updateChain', 'deleteChain',
    'listPermRules', 'addPermRule', 'removePermRule', 'setPermRuleExceptions',
    'setAlwaysAsk',
    'listPermissionRules', 'upsertPermissionRule', 'deletePermissionRule',
    'listPermissionLog', 'addPermissionLog',
    'countSessionMessageRows', 'sessionContentRowsAvailable', 'sessionRowsBackfillPending',
    'getSessionMessageRowsDensity', 'getSessionMessagesTurnPage',
    'updateSessionTokens', 'getSessionTokens',
    'upsertSessionModelPreference', 'upsertSessionSmartRoutingPreference',
    'getSessionModelPreference', 'clearSessionModelPreference',
    'upsertSessionSurfacePreference', 'getSessionSurfacePreference', 'clearSessionSurfacePreference',
    'upsertSmartRoutingSummary', 'getSmartRoutingSummary', 'listSmartRoutingSummaries',
    'getSmartRoutingSummaryRefreshInput',
    'getHostedSyncSchemaStatus', 'listHostedWorkspaceBindings', 'upsertHostedWorkspaceBinding',
    'seedHostedWorkspaceBindings', 'updateStartupTaskWorkspaceMapping', 'repointStartupTaskWorkspace',
    'enqueueSyncOutbox', 'listSyncOutbox', 'markSyncOutboxDeliveredThrough',
    'applySyncEntries', 'reviveStartupTask',
    'ftsSearchPrompts',
  ],
  sourceIdentity: syncOutbox._ctmShadowSourceIdentity,
  repairProvider: {
    getSessionMessageRows: getSession._sessionMessageRowsForShadowRepair,
    // Per-session row counts for the idle-session drift-probe repair
    // sweep (direct-shadow.js _idleSessionRowRepairSweep) — cheap enough for
    // a bounded replay-tick GROUP BY; used only to rank |PG - SQLite| deltas.
    getSessionMessageRowCounts: getSession._sessionMessageRowCountsForShadowRepair,
  },
  logger: console,
});

S.assertNoForeignSqliteOwner({
  blockedEnv: 'MEMDA_PROCESS_ROLE',
  overrideEnv: 'CTM_ALLOW_EMBEDDED_TASK_DB_IN_MEMDA',
  databaseLabel: 'CTM task-manager DB',
  ownerLabel: 'CTM',
});

S.DATA_DIR = require('../../lib/data-dir').getDataDir();
S.DEFAULT_DB_PATH = path.join(S.DATA_DIR, 'task-manager.db');
S.DEFAULT_IMAGES_DIR = path.join(S.DATA_DIR, 'images');
S.SESSION_IMAGES_DIR = path.join(S.DATA_DIR, 'session-images');
S.TERMINAL_DRAFTS_DIR = path.join(S.DATA_DIR, 'terminal-drafts');
// Backup location is configurable independently of the data dir (e.g. keep the live DB on
// fast local disk but backups on a synced/off-machine volume, or vice-versa). Defaults to
// <data dir>/backups. The resolved directory can be changed at runtime from Settings;
// keep all backup call sites reading this module-level value instead of capturing it.
S.DEFAULT_BACKUP_DIR = syncOutbox._normalizeUserPath(process.env.CTM_BACKUP_DIR || path.join(S.DATA_DIR, 'backups'));
S.BACKUP_DIR = S.DEFAULT_BACKUP_DIR;
// Retention is a module value read at prune time; the default is 3.
S.BACKUP_RETENTION_DAYS = S.backupRetention.DEFAULT_BACKUP_RETENTION_DAYS;
S.IMAGE_HASH_CHUNK_BYTES = Math.max(
  16 * 1024,
  Number(process.env.CTM_IMAGE_HASH_CHUNK_BYTES || 512 * 1024) || 512 * 1024
);

// Main-thread DB census + budget guard. OFF by default and primary-safe: dev can arm
// with CTM_DB_CENSUS=1; primary also requires CTM_DB_CENSUS_ALLOW_PRIMARY=1. When
// disabled this is a transparent pass-through. See lib/main-db-census.js.
S._mainDbCensus = null;
try { S._mainDbCensus = require('../../lib/main-db-census'); } catch { /* optional */ }

S.db = null;
S.currentDbPath = null;
S.ownerWriteQueue = null;
S.backupIntervalId = null;
S.storageRisk = null;
S._hostedBackupStatusCache = null;
S.hostedIdentityState = null;
// getOrCreateInstanceIdentity returns this immutable process-cached snapshot once set
// (since an earlier fix), and `instance_identity` was removed from DB_OWNER_MUTATION_ACTIONS. INVARIANT this
// relies on: the table's ONLY writer is _replaceInstanceIdentityRow, called ONLY from
// getOrCreateInstanceIdentity itself — so once hostedIdentitySnapshot is populated, the row it
// reflects never changes underneath it for the life of this snapshot. The snapshot is reset to
// null (forcing a re-derive on the next getOrCreateInstanceIdentity call) ONLY at initDb/connectDb
// (boot / reconnect to a possibly-different DB file) and closeDb (teardown) — never by a live,
// already-running runtime path. If a hosted-primary runtime path (peer sync, migration-pack
// import, clone/re-key handling) ever needs to change the instance identity WHILE the process is
// already serving traffic, it MUST also null out hostedIdentitySnapshot right there, or every
// caller downstream of getOrCreateInstanceIdentity silently keeps serving the stale identity for
// the rest of the process's life. NOTHING test-enforces this today: the grep-based
// tests/instance-identity-snapshot-invariant.test.js was deleted, so a new writer/reset site must be
// reviewed by hand.
S.hostedIdentitySnapshot = null;

// lib/instance-identity-access.js keeps its
// own memo of the derived identity (reused by server.js's hot ownership paths — see that
// module's header comment), which must be invalidated at exactly the same three reset sites as
// hostedIdentitySnapshot above (initDb, connectDb, closeDb) — never a fourth site.
//
// This used to `require('./lib/instance-identity-access')` lazily
// here, which -- together with that module's own lazy require of db.js -- was a static
// two-node cycle once db.js entered dependency-lint's cycleScope (lazy require only avoids
// Node's load-order partial-exports pitfall, not a static cycle: a text scan sees both
// require() calls regardless of timing). registerInstanceIdentityInvalidator() inverts the
// direction: lib/instance-identity-access.js registers ITS OWN invalidator here (the first
// time it needs db.js) instead of db.js reaching back into it, so db.js no longer requires
// that module at all. `_instanceIdentityInvalidator` staying null (module never loaded, or
// loaded but never yet called db.js) is the exact same "nothing to invalidate" case the old
// try/catch covered.
S._instanceIdentityInvalidator = null;
// Total clone_detected mints observed in THIS process's lifetime. Deliberately NOT reset
// by initDb/connectDb/closeDb (a legitimate reconnect to the same host is not a flap) — see the
// mint-logging block in getOrCreateInstanceIdentity for why more than one matters.
S._hostIdentityMintCountThisProcess = 0;

S._hostedBackupStatusRefreshing = false;

// Cache for resolveGitRoot — avoids repeated git calls for the same path
S._gitRootCache = new Map();

// --- Domain handles (deleteCtmSession saga + tombstone reconciler) -----
// The DB-lock domain-handle stage.
// Lazily opens + caches a direct
// connection to core.db/telemetry.db (the SAME open recipe
// lib/domain-split-boot.js uses: loadSqliteDriver + installSqliteWriteLock +
// WAL + foreign_keys=ON) ONLY when CTM_DB_DOMAIN_SPLIT=1. When the flag is
// off, resolveDomainDbPath resolves every domain to the base path, so
// getDomainDb('core'|'telemetry') just returns getDb() unchanged — callers
// never need their own on/off branching.
S._domainHandles = new Map();

// Stage 3c-part-2 (P2c-2) addition: is `domain` past its rename-at-flip
// completion marker RIGHT NOW? Reads the exact `domain_routing_flip:<domain>`
// settings key lib/domain-split-boot-assertion.js's Gate 4 and
// lib/domain-split-migration.js's flipDomain() both already use — `settings`
// is the one table that never extracts (see that module's doc), so this read
// via the plain base handle stays correct throughout the whole migration
// window, pre- or post-flip, for every domain. Defaults to false (pre-flip,
// the SAFE answer — base file is still authoritative) on any absence/error.
//
// STICKY once flipped: a domain flip is MONOTONIC (never reverts in normal operation — only a
// deliberate rollbackFlip un-flips, which is a maintenance action, not a live path). So once we
// have observed 'flipped', cache it permanently. This is load-bearing for CORRECTNESS, not just
// speed: the write-side worker routing (lib/dal.js resolveDbOwnerWriterClient → this check) runs
// on the MAIN thread, whose settings read fails FAST on write-lock contention (timeoutMs:0). On a
// busy primary that read intermittently throws SQLITE_BUSY → the router's catch would treat the
// domain as NOT flipped and fall the op through to the BASE worker → "no such table" for a table
// that lives in the flipped sibling (dropped best-effort/deferred core writes, silently).
// The sticky cache makes a transient read failure after the first success harmless. It also
// removes the per-call settings read from the hot getDomainDb() path once warm.
S._domainFlipStickyCache = new Map(); // domain -> true (only ever set once 'flipped' is seen)

// The TRUE base file path (the one physical db that holds every base-resident table —
// `settings`, `_retired_split__*`, firehose). On the MAIN thread and the BASE owner-worker
// this equals currentDbPath. But a DOMAIN owner-worker (workers/db-owner-worker.js →
// db.connectDb(core.db|telemetry.db)) sets currentDbPath to its OWN sibling file, whose
// getDb() has NO settings table. Such a worker is told its base path at boot via
// setBaseDbPath() (plumbed through lib/domain-writer-router.js → db-owner-worker-client.js →
// workerData.baseDbPath) so flip detection and cross-domain handle resolution can anchor to
// the real base instead of the worker's sibling. Null ⇒ currentDbPath IS the base (main thread).
S._baseDbPathOverride = null;
S._baseFileHandle = null;

// Stage 3c-part-2 (P2c-2): FLIP-AWARE. Returns whichever handle is currently
// AUTHORITATIVE for `domain`'s reads/writes:
//   - flag off, or domain === 'firehose': always the base handle (unchanged
//     from P2a/P2b).
//   - flag on, domain NOT YET flipped: still the base handle — the copy phase
//     writes only into the new sibling file; the OLD table in the base file
//     remains authoritative until the verify->rename->flag flip completes
//     (the "no live duplicate" rule — a mis-routed read/write before
//     that point must still see the real data, not an empty new file).
//   - flag on, domain flipped: the sibling file handle (opened/cached via
//     _getOrOpenDomainSiblingHandle — the same handle the migration itself
//     used, reused rather than reopened).
// Review Hub registry writes: reachable as named db.js exports so they route through the DB-owner mutation Proxy below, like every other write.
{ const __split_t = S.createReviewReposStore((domain) => writeLock.getDomainDb(domain)); S.listReviewRepos = __split_t.listReviewRepos; S.upsertReviewRepo = __split_t.upsertReviewRepo; S.deleteReviewRepo = __split_t.deleteReviewRepo; S.updateReviewRepoStatus = __split_t.updateReviewRepoStatus; }

// `settings` is classified 'core' in db-domains.js (TABLE_DOMAINS) for
// TAGGING purposes (Gate 2 requires every live table to carry a domain), but
// it is the one table that PHYSICALLY NEVER EXTRACTS — lib/domain-split-
// migration.js's own NEVER_SPLIT_TABLES and lib/domain-split-boot-
// assertion.js's ALWAYS_BASE_RESIDENT_TABLES already encode this same
// exemption (both currently `Set(['settings'])`; see domain-split-
// migration.js's module doc, "Why settings is the one table that NEVER
// extracts"). Routing settings through the generic domain resolver would be
// WRONG once 'core' flips: getDomainDb('core') would then return the core.db
// sibling for EVERY core-classified table, including settings — even though
// settings was never physically copied there. dbFor() needs its own copy of
// this exemption (domain-level getDomainDb() has no per-table awareness) so
// settings DDL/reads/writes always land in the one file that actually holds
// the table, flipped or not.
// The base-resident exemption is the canonical set from db-domains.js
// (BASE_RESIDENT_TABLES) — one source of truth, shared with the migration's
// NEVER_SPLIT_TABLES and Gate 4's ALWAYS_BASE_RESIDENT_TABLES.
S.DBFOR_NEVER_ROUTED_TABLES = S.BASE_RESIDENT_TABLES;

// Memoized — the sqlite_master probe ran per call on hot read/broadcast paths while the
// schema is static after migrations. Negative results
// are cached too; every runtime CREATE TABLE site invalidates (createTables / runMigrations
// wrappers, ensureRuntimeKernelTables, _ensureHostedPrimarySchema, _ensureSmartRoutingSummaryTables,
// _ensureSyncedEntitiesOriginKey, closeDb/initDb). While a schema mutation is in progress
// (_schemaMutationDepth > 0) the memo is fully bypassed — DDL-phase checks behave exactly legacy.
//
// Entries carry a timestamp and expire after CTM_TABLE_EXISTS_MEMO_TTL_MS (default 60s, min 1s):
// the schema can change OUTSIDE this module instance's invalidation hooks. The legacy row-store
// upgrade runs as a separate process, and DB-owner maintenance can drop tables from another
// db.js instance, so a process-lifetime entry could serve stale schema state forever.
// One probe per table per TTL keeps ~all the win while self-healing cross-process/cross-thread
// schema changes within a minute.
S._tableExistsMemo = new Map(); // tableName -> { exists, at }
S._schemaMutationDepth = 0;

S._hostedSchemaEnsuredHandle = null;
S._hostedSchemaEnsuredPath = '';

S._osMachineIdHashMemo = null;

// Re-stamp migration:
// one-shot, idempotent. For every ctm_sessions / startup_tasks row whose owner id is
// lineage-linked to the CURRENT instance id (but not already equal to it), rewrite it to the
// current id. This is a belt-and-suspenders companion to isSameOwnerLineage's read-time
// acceptance, not a replacement for it — restamping collapses the historical ping-pong onto one
// canonical id going forward (so lineage lookups get cheaper over time and a future report that
// greps `current_owner_instance_id` directly sees the truth), while isSameOwnerLineage keeps
// ownership checks correct for any row this migration hasn't reached yet (or a NEW row written by
// a peer/worker that still has the old id cached at the moment it runs).
//
// Idempotent: rows already stamped with the current id are simply not matched by the `!=` filter
// below on a second run, so running this twice is a no-op the second time. Kill switch:
// CTM_OWNER_LINEAGE_RESTAMP=0 skips the migration entirely (isSameOwnerLineage's read-time
// acceptance still protects those rows either way).
S._RESTAMP_EMPTY_RESULT = Object.freeze({
  ctm_sessions: 0,
  startup_tasks: 0,
  ctm_sessions_execution_host: 0,
  // More live ownership
  // pointers the census found unrestamped. Drafts are not one of them: the media-store allocator
  // normalizes their owner at boot, never this transaction (the dead counter was removed).
  workspace_bindings: 0,
  workspace_bindings_conflicts_resolved: 0,
  startup_tasks_ctm_instance: 0,
  // Found during the full-schema census (lib/instance-id-ownership-manifest.js) rather
  // than named up front — a genuine live holder pointer (lib/resource-lease.js), not part
  // of resource_leases' PRIMARY KEY (resource_type, resource_id) so no conflict handling needed.
  resource_leases: 0,
});

// Write-lock instrumentation. The main thread acquires the lock fail-fast (0ms),
// the db-owner worker waits up to 5s; surfacing slow holds / long waits / fast-fail
// busies (with the thread id) is how we tell a single long transaction apart from
// starvation. Thresholds are tunable; logging is gated so it stays quiet normally.
S.WRITE_LOCK_SLOW_HOLD_MS = writeLock._sqlitePositiveInt('CTM_SQLITE_WRITE_LOCK_SLOW_HOLD_MS', 250);
S.WRITE_LOCK_SLOW_WAIT_MS = writeLock._sqlitePositiveInt('CTM_SQLITE_WRITE_LOCK_SLOW_WAIT_MS', 250);

// Phase 1.5: in-process aggregation of every write-lock acquire/hold (per thread —
// each thread has its own db.js module instance, so main vs worker stats are
// naturally separate and re-combined at the diagnostics endpoint). Coarse latency
// histogram gives p50/p95 without storing every sample. Turns "I think it's
// starvation" into numbers and points at WHICH label dominates hold time.
S.WRITE_LOCK_HIST_BUCKETS_MS = [1, 5, 10, 20, 25, 50, 100, 250, 500, 2000];
S._writeLockStats = writeLock._newWriteLockStats();

// Test seam only: counts ensureRuntimeKernelTables() invocations so
// migration-runner-adoption.test.js can assert boot calls it exactly once. Not read by
// any production path.
S._ensureRuntimeKernelTablesCallCountForTest = 0;
S._migrationSteps = getSession3._defaultMigrationSteps(); // conversation provenance; v26 turn ownership; v27 activity_summary purge; v28 review_repos; v29 usage accounting

// Off-boot AUTO-DRIVER for the copy -> verify -> flip progression (the later rollout phases). This
// is what makes the split complete AUTOMATICALLY once enrolled — every install (incl. `npx
// create-memda` users) advances to flipped on its own, with NO manual bin/run-domain-split-
// migration.js. Advances the FIRST not-yet-flipped extractable domain by ONE bounded step per
// call — a single copy batch (<= batchSize rows), a verify, or the (atomic, one-transaction)
// flip — then returns. The coop-scheduler calls it repeatedly at a low cadence, so each tick
// stays cheap and the copy of a large table is spread across many ticks. Idempotent + resumable
// (the ctm_domain_split_state phase machine guarantees it; a killed process resumes from the last
// persisted cursor). Returns { done:true } once every extractable domain is flipped, so the
// scheduler can stop. Runs on the db-owner worker (base handle + write lock), never main-thread.
// Per-domain consecutive finalize-failure streak (in-memory; resets on restart). The converging
// cutover (finalizeConvergingCutover) reconciles live-write drift and flips atomically under the
// base write lock, so a BUSY install now flips normally — the old "can't converge online" defer
// is gone. This streak only guards against a finalize that repeatedly THROWS (a row-count / FK /
// rename anomaly — a real bug, not normal drift): after DOMAIN_SPLIT_VERIFY_DEFER_AFTER attempts
// the domain is deferred so the driver stops re-running a broken finalize every tick.
S._domainVerifyFailStreak = new Map();
S.DOMAIN_SPLIT_VERIFY_DEFER_AFTER = Math.max(3, Number(process.env.CTM_DB_DOMAIN_SPLIT_VERIFY_DEFER_AFTER) || 10);

// Phase 5 (reclaim) auto-driver state. Per-domain in-memory backoff after a reclaim attempt
// THROWS (e.g. a locked/busy DROP) — resets on restart, same posture as _domainVerifyFailStreak
// above. Kept separate from that map deliberately: a reclaim failure is a harmless, cheap,
// retryable DDL op (unlike a finalize failure, which can indicate real data-integrity trouble),
// so it gets a short fixed backoff instead of the defer-after-N-attempts treatment.
S._reclaimErrorBackoffUntil = new Map();


S._smartRoutingSummaryTablesEnsuredDb = null;



// Retention must
// protect one-shot LIFECYCLE evidence from eviction by high-frequency render telemetry -- a
// render storm can otherwise fill a session's cap and evict the resume-attempt/resume-transition
// rows the storm itself was supposed to explain. The PROTECTED set (one-shot lifecycle events:
// resume-*, restore-*, terminal-activation-*, scrollback-*, and any event ending in -failed or
// -blocked) gets its own reserve that the rest of the traffic cannot evict. The reserve is a
// SUBSET of the existing per-session cap, never an addition,
// and the SQL lives here ONCE so addSessionDiagnostic (below) and flushSessionDiagnostics (its
// batched twin) share it byte-for-byte — exactly the kind of sibling drift found and fixed earlier
// for the domain-routing handle, applied here to the retention SQL itself.


// Column reference is bare `event` so this fragment can be embedded directly in either the
// per-session-diagnostics-table WHERE clause below (no ambiguity — only one table is ever in
// scope at the point this is spliced in).
// Fence set/clear and
// the 10 s secondary-push summary are one-shot lifecycle evidence for diagnosing a fenced-
// primary storm -- same reserve as resume-*/restore-*, never the unprotected general budget.
// geometry-lease
// diagnostics (claim/owner-revoked, focus-owner, the authority-divergence report, viewer-roles)
// join the protected lane so a warm-switch churn burst can't evict the evidence a geometry
// convergence bug needs.
// 'state-sync-nack-
// blocked' lands in the '%-blocked' lane, but the rows saying the episode ENDED or was FENCED
// matched no clause and sat unprotected -- so after render/telemetry churn the census
// read a healed episode as still stuck: the storm destroying its own explanation again. Both are
// one-shot episode-scoped lifecycle evidence. Named explicitly, never a 'state-sync-%' glob:
// state-sync is also the highest-frequency render-telemetry family here and would eat the reserve.
// The keystroke-
// to-paint rollup, the client readiness-flip beacon, the interaction-stall signal, and the two
// apply-pipeline freeze rows (server-side content-superseded + client-side stall report) are
// the exact evidence a keystroke-freeze investigation needs -- named explicitly, never a
// 'state-sync-%' glob (state-sync is also the highest-frequency render-telemetry family here
// and would eat the reserve).


// 'client-memory'
// rows (the beacon extended to v2 — lib/client-health-ingest.js) were briefly added
// to SESSION_DIAGNOSTIC_PROTECTED_SQL above so beacon-v2 rows survive snapshot churn. That
// re-created the eviction the comment above describes: trimProtected keeps only the
// newest SESSION_DIAGNOSTIC_PROTECTED_RESERVE (150) rows as ONE shared pool, and the beacon
// writes ~30 client-memory rows/hour for the active session (Poisson mean 120s) — in ~5h
// that pool fills with client-memory rows and evicts the actual resume-attempt/lifecycle
// rows the reserve exists to protect. client-memory
// gets its OWN third lane/reserve instead — sized for ~3.2h of beacon traffic at the 120s
// mean (96 rows), independent of and never competing with the protected reserve.



// Seam beacons are the acceptance evidence of the reader seam designs; their own
// lane (a fourth), never competing with the protected or client-memory lanes and never evicted by render telemetry.



// The reader incident beacons (scroll-write, chain-advance, page-fetch, parked) are the
// evidence of a reader jump; a fifth lane, newest 10 rows PER EVENT, never a glob.



/*
 * The generic
 * sanitizer, the UTC timestamp/immediate-transaction helpers, SESSION_DIAGNOSTIC_INSERT_BATCH_MAX
 * and BOTH diagnostic writers moved to lib/storage/session-diagnostic-store.js because this file
 * is at its line ceiling. Retention policy/constants/SQL and the sweep helper deliberately STAY
 * here (legacy source-contract tests read them), and the two exported names plus their
 * DB_OWNER_MUTATION_ACTIONS entries are unchanged — this is a move, not a new lane.
 */
{ const __split_t = require('../../lib/storage/session-diagnostic-store'); S.createSessionDiagnosticStore = __split_t.createSessionDiagnosticStore; }
{ const __split_t = S.createSessionDiagnosticStore({
  getDomainDb: writeLock.getDomainDb,
  retentionStatements: migrateTo2._sessionDiagnosticRetentionStatements,
  sweepRetention: migrateTo2._sweepSessionDiagnosticsRetention,
}); S.addSessionDiagnostic = __split_t.addSessionDiagnostic; S.flushSessionDiagnostics = __split_t.flushSessionDiagnostics; }

// The literal db.js must check against —
// hardcoded rather than required from lib/agent-session-kernel.js because db.js is loaded far
// earlier in boot than that module and importing it here risks a require cycle (agent-session-kernel
// has no db.js dependency itself, but several of ITS callers are reached from inside db.js
// migrations). Kept in sync by the schema-contract style tests that assert on
// agentSessionKernel.CANONICAL_EVENT_TYPE's literal value.




S._RUNTIME_CONTEXT_EVENT_TYPES = new Set([
  'context_token_usage', 'token_usage', 'context_compacted', 'compact_boundary',
]);

S._CTM_CONV_TAIL_TRUTH = process.env.CTM_CONV_TAIL_TRUTH !== '0';

S.DOMAIN_RULES = [
  { domain: 'coding', patterns: /\b(code|function|class|method|variable|bug|test|refactor|implement|api|endpoint|import|export|module|compile|syntax|type(script)?|lint|format|regex|array|object|string|int|float|boolean|null|undefined|return|async|await|promise|callback|error handling|unit test|integration test|debug|stack trace|exception|try.catch|react|component|hook|useState|useEffect|vue|angular|svelte|html|css|dom|frontend|backend|database|sql|orm|schema|migration|git|commit|branch|merge|pr|pull.request|npm|pip|cargo|maven|gradle|python|javascript|java|rust|go|ruby|php|swift|kotlin)\b/i },
  { domain: 'ops', patterns: /\b(deploy|restart|logs?|infra|server|docker|kubernetes|k8s|ci.?cd|pipeline|monitoring|alert|incident|ssh|nginx|aws|gcp|azure|terraform|ansible|helm|flyctl|fly\.io|port|process|daemon|cron|systemd|uptime|scaling|load.?balanc)\b/i },
  { domain: 'writing', patterns: /\b(draft|edit|summarize|article|blog|essay|write|rewrite|proofread|tone|voice|grammar|style guide|outline|paragraph|headline|copy|content|narrative|story|memo|report|document|template|format|structure)\b/i },
  { domain: 'research', patterns: /\b(compare|analyz|evaluat|investigat|research|benchmark|survey|pros.?cons|tradeoff|alternative|landscape|state of the art|literature|findings|methodology|data.?analysis|data.?science|metrics|statistics)\b/i },
  { domain: 'personal', patterns: /\b(schedule|remind|preference|habit|goal|todo|task list|journal|reflection|daily|weekly|morning|evening|workout|health|finance|budget|travel|recipe)\b/i },
  { domain: 'meta', patterns: /\b(prompt|ctm|(?:memda)|claude|anthropic|skill|harvest|session|workspace|mcp|embedding|memory|brain|ingestion|agent|copilot)\b/i },
// Precompiled ONCE here (module scope) — classifyDomain() used to do
// `new RegExp(patterns.source, 'gi')` per rule on EVERY call.
].map(({ domain, patterns }) => ({ domain, re: new RegExp(patterns.source, 'gi') }));

{ const __split_t = require('../../lib/prompts-query'); S.queryPrompts = __split_t.queryPrompts; }

{ const __split_t = S.createLegacyDraftCancellationOperations({
  getCoreDb: () => writeLock.getDomainDb('core'), assertOwner: pclassifyDomain._assertLocalTerminalDraftOwnerSync,
  identity: pclassifyDomain._terminalDraftIdentity, withMutationLock: pclassifyDomain._withTerminalDraftMutationLock,
  enqueueOwnerWrite: writeLock.enqueueOwnerWrite, publicDraft: pclassifyDomain._terminalDraftPublic,
}); S.hasTerminalDraftRequestCancellation = __split_t.hasTerminalDraftRequestCancellation; S.cancelTerminalDraftRequest = __split_t.cancelTerminalDraftRequest; }

// Version 1 for a brand-new draft is allocated ATOMICALLY inside
// lib/terminal-draft-create.js's single INSERT (state_version = 1), i.e. in the same SQL statement
// and transaction as the row itself. There is deliberately NO second, compensating write here — a
// two-transaction create could expose a window where the row exists at version 0 and a later store
// boot allocates a version that disagrees with the journal.
S.createTerminalDraftImage = S.createLegacyTerminalDraftCreate({
  assertOwner: pclassifyDomain._assertLocalTerminalDraftOwnerSync, validateImage: pclassifyDomain._validateTerminalDraftImage,
  identity: pclassifyDomain._terminalDraftIdentity, getCoreDb: () => writeLock.getDomainDb('core'),
  hasCancellation: S.hasTerminalDraftRequestCancellation, getDraftsDir: () => S.TERMINAL_DRAFTS_DIR,
  saveImageDecoupled: ploadScrollback.saveImageDecoupled, atomicReplace: pclassifyDomain._atomicReplaceTerminalDraft, enqueueOwnerWrite: writeLock.enqueueOwnerWrite,
  removeFile: pclassifyDomain._removeFileIfPresent, publicDraft: pclassifyDomain._terminalDraftPublic, withMutationLock: pclassifyDomain._withTerminalDraftMutationLock,
});

S._terminalDraftMutationLocks = new Map();

S._completeTerminalDraftImageDelivery = require('../../lib/terminal-draft-legacy-completion').createLegacyDraftCompletion({
  _terminalDraftIdentity: pclassifyDomain._terminalDraftIdentity, _terminalDraftError: pclassifyDomain._terminalDraftError, getTerminalDraftImageInternal: pclassifyDomain.getTerminalDraftImageInternal, _nextDraftStateVersion: S._nextDraftStateVersion,
  _legacyDraftStateVersion: S._legacyDraftStateVersion, enqueueOwnerWrite: writeLock.enqueueOwnerWrite, _terminalDraftPublic: pclassifyDomain._terminalDraftPublic, getDomainDb: writeLock.getDomainDb,
});

S.terminalDraftRetentionModule = require('../../lib/terminal-draft-retention');
{ const __split_t = S.terminalDraftRetentionModule.createTerminalDraftRetentionOperations({
  enqueueOwnerWrite: writeLock.enqueueOwnerWrite, TERMINAL_DRAFTS_DIR: S.TERMINAL_DRAFTS_DIR, _removeFileIfPresent: pclassifyDomain._removeFileIfPresent,
}); S.pruneTerminalDraftImages = __split_t.pruneTerminalDraftImages; S.deleteImage = __split_t.deleteImage; }

// --- Perm Rules (source of truth for Claude Code permissions) ---
// Perm rules gate Claude Code permissions and are read on EVERY approval evaluation
// (listPermRules({}) in approval-agent). The table changes rarely (rule add/remove/
// reconcile), yet under host CPU oversubscription each synchronous main-thread read stalls
// off-CPU for 200ms+ and wedges the event loop. Cache the rows keyed by the query args and
// invalidate on every write below, so an actual rule change is reflected on the very next
// read; the TTL is only a backstop for any out-of-band (non-db.js) writer. Callers treat the
// result as read-only (find/filter/for-of/length — see callers), so the cached array is
// shared without cloning. CTM_PERM_RULES_CACHE_MS=0 disables (an explicit 0 must win over the
// default — `Number('0') || 5000` would wrongly yield 5000, so gate on a finite parse).
S._PERM_RULES_CACHE_MS = (() => {
  const n = Number(process.env.CTM_PERM_RULES_CACHE_MS);
  return process.env.CTM_PERM_RULES_CACHE_MS && Number.isFinite(n) ? Math.max(0, n) : 5000;
})();
S._permRulesCache = new Map();

S._permissionLogShapeByHandle = new WeakMap();

S._overCapImportLogged = new Set(); // session_id → already warned about an over-parse-cap import (log once)
// session_id → message count at the last full token estimate. The estimate is an O(N) walk of the
// WHOLE message array; recomputing it on every re-import of an actively-appending session (just to
// nudge an APPROXIMATE (~) count by one message) is wasted work under the write lock. Only re-estimate
// when the count grew past a delta (or the model changed); otherwise the upsert's COALESCE preserves
// the prior stored value — exact recompute still happens on the live path for Claude/Codex.
S._importTokenEstimateLen = new Map();

// SQL lives in lib/canonical-conversations-query.js so the read-pool worker runs
// IDENTICAL SQL (see that file for the O(all-rows) GROUP-BY perf trap and the
// `countsFromRows:false` cheap path used by the per-keystroke search corpus).
{ const __split_t = require('../../lib/canonical-conversations-query'); S.queryCanonicalSessionConversations = __split_t.queryCanonicalSessionConversations; }

// _getSessionConversationFromCanonicalRows() deliberately degrades to null/empty on any read
// failure (a hot path — see its two `catch` blocks below), including a genuinely missing table
// during an in-progress migration, which is legitimate and must not throw. But `no such table`
// specifically is ALSO the signature of a domain-routing fault (a query reaching a handle
// that doesn't own the table post-flip, e.g. _canonicalRowOwnerId querying agent_sessions on the
// firehose handle). Silently swallowing that class hides a one-line routing fix behind confusing
// `AssertionError` (0 vs N) failures instead of one obvious `SQLITE_ERROR`. So: keep the graceful
// degrade (never throw), but leave a trace the first time, deduped by message so a hot loop can't
// spam the log.
S._domainRoutingFaultsWarned = new Set();

S._startupTaskColumnCache = null;

// Mirrors _startupTaskColumns' cache pattern
// so the provenance columns (model_selected/model_source/model_observed_at/model_last_turn) are
// written only when they exist — a fixture DB predating this migration boots and reads back
// model_source='' rather than throwing.
S._agentSessionColumnCache = null;
{ const __split_t = S.createCodingSessionModelStore({ getCoreDb: () => writeLock.dbFor('coding_session_model_state'), tableExists: (d, name) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name), projectCompatibility: S.createCodingSessionModelCompatibilityProjector({ updateModelOnHandle: runMigrations2._updateCodingSessionModelOnHandle, getAgentSessionColumns: runMigrations2._agentSessionColumns }) }); S.getCodingSessionModelState = __split_t.get; S.bindCodingSessionModelState = __split_t.bind; S.persistCodingSessionModelObservation = __split_t.persist; S.adoptCodingSessionModelOwner = __split_t.adopt; }
{ const __split_t = S.createCodingSessionGenerationStore({ getCoreDb: () => writeLock.dbFor('coding_session_launch_generations'), tableExists: (d, name) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name) }); S.reserveCodingSessionGeneration = __split_t.reserve; }

// --- WAL Flush & Checkpoint ---

// Optional hook (registered by server.js via setWalCheckpointRunner) that dispatches a
// checkpoint to the db-owner worker thread. flushWal uses it so the main thread never
// runs a checkpoint synchronously.
S._walCheckpointRunner = null;

// Throttle window shared by all flushWal callers. WAL mode already makes committed
// writes durable (the WAL *is* the durable record; a checkpoint only merges its pages
// into the main DB), so checkpointing after every critical write is redundant — the
// periodic 5-min worker checkpoint and SQLite auto-checkpoint keep the WAL bounded.
S._FLUSH_WAL_MIN_INTERVAL_MS = Number(process.env.CTM_FLUSH_WAL_MIN_INTERVAL_MS || 10000);
S._flushWalLastMs = 0;
S._flushWalTrailingTimer = null;

// WAL checkpoint. Mode defaults to PASSIVE (non-blocking, returns immediately if
// pages are locked). Use 'TRUNCATE' only at shutdown or before backups where a
// complete checkpoint is required. PASSIVE avoids blocking the event loop — critical
// when the DB is on a network-synced filesystem where I/O can stall.
S._VALID_CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);