'use strict';

const BRAIN_CALL_WHITELIST = new Set([
  'getUsageAccountingCapabilities',
  'agentRunShadowOperation', 'appendTurnLedgerEvent', 'acknowledgeTurnLedgerOutboxThrough', 'markTurnLedgerOutboxDelivered', 'recordTurnLedgerOutboxFailure',
  // memory/consolidation.js stale-journal archive pass now
  // routes archiveMemoryIfUnrecalled through brainWrite/_write instead of calling it
  // directly on brain — see packages/agent/brain/memories.js:355 for the write itself.
  'archiveMemoryIfUnrecalled',
  // reflect.js importance-decay pass routes decayImportance
  // through brainWrite instead of calling it directly on brain — see
  // packages/agent/brain/memories.js:832 for the write itself.
  'decayImportance',
  // Gate hardening: the WRITE_VERBS extension surfaced the
  // (now-retired) pricing-sync skill registry-anomaly sweep as a
  // direct, unrouted write reachable from a scheduler worker job (readonly
  // brain) — see packages/agent/brain/benchmarks.js:229 for the write itself. Kept
  // whitelisted for migration 56 and any future repair caller.
  'sweepModelRegistryAnomalies',
  'appendConversationContextGeneration',
  'appendConversationTurn',
  'appendRunAttempt',
  'appendRuntimeEvent',
  'answerQuestion',
  // Chat prompt recall/usage log, written from the main daemon through the brain owner.
  'recordKnowledgeRecall',
  'markKnowledgeUsed',
  // Review fix: commitThinkExtraction is a CUSTOM_BRAIN_CALLS
  // entry, not a bare brain.js export — see that map below and
  // packages/agent/loops/brain-custom-writes.js for what it does and why.
  'commitThinkExtraction',
  // Scoped readable notes (remember/correct/forget).
  // Same CUSTOM_BRAIN_CALLS pattern — brain/agent-memory.js owns the ONE immediate transaction,
  // while loops/brain-custom-writes.js supplies the existing brain knowledge primitives.
  'commitAgentMemory',
  // The writing-rule status transitions (supersedeInto /
  // setShown). Same CUSTOM_BRAIN_CALLS pattern as commitAgentMemory above — the owner worker's own
  // brain binding runs the one transaction, so a read-only-brained caller can reach them.
  'writingRuleSupersedeInto',
  'writingRuleSetShown',
  // The utility pass's one write — `knowledge.confidence` for
  // one row. Reached from memory/claim-utility.js's LAST step of the daily claim-loop through
  // brainWrite, which in a read-only scheduler worker resolves at the owner. Same CUSTOM_BRAIN_CALLS
  // pattern as the writing-rule pair above; the operation itself refuses a `stated` row.
  'knowledgeSetConfidence',
  // The NARROW note-maintenance
  // supersede the daily note-maintenance job reaches from the read-only scheduler worker. Unlike the
  // writing-rule pair above, this is the ONLY caller-facing supersede: it carries the same-set guard
  // (brain/note-set-rows.js `maintenanceGuard`) inside the owner operation, and the bare
  // `supersedeKnowledge` stays OFF this list so no caller can skip that guard. Same CUSTOM_BRAIN_CALLS
  // pattern — the owner worker's own brain binding runs the transition.
  'noteMaintenanceSupersede',
  // The reversible audit — one immediate transaction
  // that moves retired-heuristic / exact-duplicate rows to `disputed` with a stamped before-state,
  // and its exact reverse. Reached from the CUSTOM_BRAIN_CALLS seam like commitAgentMemory.
  'commitAgentMemoryAudit',
  // The native PROOF STAMP — one metadata-only patch on a native knowledge row,
  // written by adapters/memory-file-knowledge.js's stampNativeProofs() through brainWrite. The
  // ingest loop runs in the read-only scheduler worker, so the write must run here, on the owner's
  // connection. Same CUSTOM_BRAIN_CALLS pattern as commitAgentMemoryAudit — see
  // loops/brain-custom-writes.js. Deliberately NOT in INTERNAL_BRAIN_OP_WHITELIST: no
  // skill/subprocess door reaches it, only the ingest loop.
  'commitNativeProof',
  // The running-fact row writes — the insert with its validity
  // window and the lifecycle metadata/status patch. Reached by brain/running-facts.js through
  // brainWrite: the MCP server process opens the brain READ-ONLY on the standalone path
  // (`memda_fact set/resolve`) and the scheduler worker running the conversation subscriber is
  // read-only by role, so the writes must run here, on the owner's connection. Same
  // CUSTOM_BRAIN_CALLS pattern as commitNativeProof — see loops/brain-custom-writes.js.
  'commitRunningFactRow',
  // The v2 clock seed walk (packages/agent/brain/brain-sync-store.js seedClockPage) — one
  // bounded page per call, on the owner's connection, driven by the brain-clock-seed job. Same
  // CUSTOM_BRAIN_CALLS pattern as the other v2 sync ops — see loops/brain-custom-writes.js.
  // (migration 104 retired the v1 trio brainSyncOutbox/brainSyncApplyEntries/brainSyncPrune.)
  'brainSyncClockSeed',
  // The v2 change feed (packages/agent/brain/brain-sync-v2.js, served by the
  // /api/memda/sync/v2/* routes). The apply is the one that must run on the OWNER's connection —
  // it opens an IMMEDIATE transaction with the connection-scoped TEMP sentinel the capture
  // triggers test; the rest are reads and one small hub-bookkeeping write.
  'brainSyncV2Vector',
  'brainSyncV2Changes',
  'brainSyncV2Apply',
  'brainSyncV2MemberVector',
  // The memory-home MOVE (the rehome marker write) — one small host-local kv
  // write, reached from POST /api/memda/sync/v2/rehome through the same owner seam as the feed above.
  'brainSyncV2Rehome',
  'brainSyncV2PruneTombstones',
  'brainSyncV2Digest',
  // The join trio + the import job's step. The snapshot runs where the backup API
  // runs (the owner's connection); the import records and then imports only the four replicated
  // tables on the owner, with the sentinel on; the step is what the brain-join-import job drives.
  'brainSyncV2JoinSnapshot',
  'brainSyncV2JoinImport',
  'brainSyncV2JoinStatus',
  'brainSyncV2JoinStep',
  // Same CUSTOM_BRAIN_CALLS pattern for loops/backfill.js — three
  // per-row transaction batches, see brain-custom-writes.js.
  'backfillClassifyBatch',
  'backfillEntityLinkBatch',
  'commitEntityLinks',
  'syncSkillReference',
  // raw-SQL worker-job writes generalised the same way — see
  // packages/agent/loops/brain-custom-writes.js for what each of these does and why.
  'dedupArchiveGroups',
  'backfillInsertMemoryIndexBatch',
  'backfillStripNoiseBatch',
  'backfillMarkEmbedFailed',
  'consolidationLeaseAcquire',
  'consolidationLeaseRenew',
  'consolidationLeaseRelease',
  'promoterStampLastPromotionAlert',
  'evalInsertRegressionAlert',
  'ensureEmbeddingSchema',
  'embeddingsUpsertBatch',
  'embeddingsDeleteForModel',
  'embeddingsDeleteForEntity',
  'embeddingsPruneOrphans',
  // Content-addressed vector store (d12a1e3dd7 / 0126eb8fba / 4fa6590d71): CUSTOM_BRAIN_CALLS entries in
  // workers/brain-owner-worker.js reached from runtime workers via embeddings/vector-store.js _writeCustom
  // and embeddings/cas-cutover.js.
  'embeddingCasEnsureVecTable',
  'embeddingCasPut',
  'embeddingCasLink',
  'embeddingCasGc',
  'embeddingCasEnsureWaits',
  'embeddingCasWaitRecord',
  'embeddingCasWaitClear',
  'embeddingCasLegacyInt8Upsert',
  'embeddingCasRetireLegacy',
  // The DERIVED memory-only vec0 table's
  // DDL and its chunked backfill, CUSTOM_BRAIN_CALLS entries in workers/brain-owner-custom-calls.js
  // reached from embeddings/vector-store.js _writeCustom — the same owner-routed seam as the
  // embeddingCas* block above.
  'embeddingCasEnsureMemoryVecTable',
  'embeddingCasMemVecBackfill',
  'workflowCommitPutWorkflow',
  'workflowRecordBanditEvent',
  'workflowStartBanditPhaseB',
  'workflowUpsertSuggestion',
  'workflowLogMatch',
  'workflowRecordSignal',
  'workflowSetRunWait',
  'workflowCreateDecision',
  'workflowDecideRun',
  'workflowSetSessionConsent',
  'workflowRecordNodeRunRaw',
  'workflowFinishRun',
  'workflowSetDeliveryResult',
  'workflowRateNodeRun',
  'workflowSetBanditReadiness',
  'workflowRecordLaunchOutcome',
  'workflowSetLaunchMode',
  'workflowDecideSuggestion',
  'workflowDeleteWorkflow',
  'workflowStartRun',
  'activityLogAppend',
  'activityLogMarkRead',
  'activityLogPrune',
  'ingestInsertMemoryBatch',
  // The adapter reconcile job two owner
  // RPCs, both single-statement UPDATEs (see loops/brain-custom-writes.js).
  'ingestTombstoneMemory',
  'ingestUpdateMemoryContent',
  // The conversation subscriber's page + cursor writes.
  'applyConversationFeedPage',
  'applyConversationSnapshotPage',
  'finishConversationBootstrap',
  // think-loop failure sink for projection rows.
  'failConversationExtraction',
  // Think tick marks allowlist-excluded memories skipped (one UPDATE).
  'markMemoriesExtractionSkipped',
  'runDbOptimizeMigration',
  'claimChannelMessageEvent',
  'completeChannelMessageEvent',
  'releaseChannelMessageEvent',
  'recordChannelOutboundEvent',
  'claimOutboundSend',
  'confirmKnowledge',
  'clearChatSession',
  'clearCurrentLocation',
  'captureWorkflowFollowUpSignal',
  'createConversationSession',
  'createPromptPurgeBackupBaseline',
  'deleteChatMessages',
  'deleteMemory',
  'deletePromptPurgeBackupVersion',
  'deleteBackup',
  'deleteSkill',
  'disableModelProviderByType',
  'discardConversationSession',
  'expireSessions',
  'fencePromptFamily',
  'forkConversationSession',
  'insertBenchmarkResult',
  'insertAgentRunnerEvaluation',
  'insertChatMessage',
  'insertChatMessagePart',
  'insertCodingSession',
  'insertDailySummary',
  'insertKnowledge',
  'insertMemory',
  'insertModelEvaluation',
  'insertPersona',
  'insertQuestion',
  'insertSkill',
  'insertSkillExecution',
  'insertShadowResult',
  'markBenchmarkGenerated',
  'markMemoryConsolidated',
  'materializeConversationTranscript',
  'modelAdminRequest',
  // The whole Portkey gateway sync / route-group regenerate, run on the
  // owner worker's writable brain instead of the daemon main thread — see
  // workers/brain-owner-custom-calls.js. One op for the whole sync, never one per write.
  'gatewayRouteSync',
  // The producer usage journal's drain + orphan-recovery pass, run on the
  // owner worker's writable brain instead of the daemon main thread — see
  // llm/usage-delivery.js and workers/brain-owner-custom-calls.js. One op for the whole
  // pass, never one per row.
  'drainUsageJournal',
  'purgePromptFamily',
  'purgePromptMedia',
  'releasePromptFamilyFence',
  'recordModelUsage',
  // The memory judge's verdict batch + 365-day retention sweep. The SQL lives in
  // loops/brain-custom-writes.js; a read-only scheduler worker reaches it through brainWrite, so the
  // owner worker must execute it (see workers/brain-owner-custom-calls.js CUSTOM_BRAIN_CALLS).
  'recordMemoryJudgments',
  ...require('./usage-accounting').USAGE_ACCOUNTING_MUTATIONS,
  'recordProviderFailureAlert',
  'recordProviderHealthStatus',
  'recordSkillLastDecision',
  'recordSkillLastDecisions',
  'reserveProviderModelCircuitProbe',
  'restoreAndVerifyPromptPurgeBackupAbsent',
  'restoreConversationSession',
  'revertConversationSession',
  'sanitizePromptPurgeStorage',
  'setKv',
  'setCurrentLocation',
  'setBackupDir',
  'setBackupRetentionDays',
  'setDefaultProviderSelection',
  'setModelDefault',
  'setTaskModelDefault',
  'saveSetupProvider',
  'updateHarvestState',
  'updateKnowledgeStatus',
  'updateMemory',
  'updateMemoryClassification',
  'updateMemoryExtraction',
  'updateMemoryMetadata',
  'updateModelRoutingPolicy',
  'updatePersona',
  'updateSkill',
  'updateSkillStats',
  'updateShadowResultEval',
  'updateTrainingRun',
  'upsertCheckpoint',
  // The daemon's MCP tool-usage flusher writes aggregate
  // call/error/latency deltas through brainWrite, so the owner worker must execute
  // it — see lib/mcp-usage.js and brain.js upsertMcpToolUsage (migration 89).
  'upsertMcpToolUsage',
  'upsertModelTaskScore',
  'upsertModelFacts',
  'upsertModelRegistryEntry',
  'clearModelRegistryOverrides',
  'upsertSession',
  'upsertModelProvider',
  'upsertSlackThread',
  'updateSlackThread',
  'verifyPromptMediaAbsent',
  'workflowStoreOperation',
  'touchMemories',
  'commitConversationProjectionV2',
  // Hourly brain-retention scheduler job runs in a read-only worker; the sweep must execute on the owner.
  'runBrainRetention',
  // The brain-retention job sends each retention table as its own short owner op.
  'runBrainRetentionStep',
  // deferred:temporal-backfill (sliced one-time migration) runs in the read-only worker; routed to the owner.
  'backfillTemporalValidity',
  // The Inbox's two writes (brain/inbox-store.js, the
  // table's only writer). addInboxItem is the single INSERT ... ON CONFLICT
  // DO NOTHING; setInboxState is one UPDATE keyed by id — both reached from the
  // HTTP layer through writeBrain, so the owner worker must execute them.
  'addInboxItem',
  'setInboxState',
  // The job runner executes inside the scheduler worker
  // (read-only brain handle), so every jobs/job_runs write it makes — plus the
  // HTTP layer's create/patch/delete — has to be executable on the owner.
  // brain/job-store.js is the only writer of both tables.
  'createJob',
  'updateJob',
  'deleteJob',
  'startRun',
  'finishRun',
  'markLostRuns',
  'pruneRuns',
  // The policy + approval records (brain/policy-store.js
  // and brain/approval-store.js). createPolicy/deletePolicy are the Policies
  // surface's two writes; expireApprovals is the jobs tick's TTL sweep.
  //
  // decideApproval is GONE from here. The decision is split
  // across the process boundary — requestApproval / markApprovalDecided /
  // setApprovalResult are the record's three pure-DB transitions and run on the
  // owner (the CAS must commit there), while the SEND that follows
  // markApprovalDecided runs in the CALLER (actions/approvals.js, which holds the
  // send primitives). Keeping the sender out of this process is the point: the
  // owner gets a credential-free minimal env (lib/brain-owner-env.js).
  'createPolicy',
  'deletePolicy',
  'expireApprovals',
  'requestApproval',
  'markApprovalDecided',
  'setApprovalResult',
  // The connection record (brain/connection-store.js). The
  // `connections` scheduler probe and every caller that observes a real use report
  // through this ONE write op — the row upsert and, on entering
  // `reconnect_required`, its single inbox item commit in the same transaction, so
  // it belongs where the write handle is. The probe itself (connections/probe.js)
  // runs in the scheduler worker and talks to providers; only the record write
  // crosses to the owner, which is what keeps the owner credential-free.
  'reportConnection',
  // The Slack page-walk record (brain/slack-cursor-store.js
  // is the only writer of `slack_cursors`, migration 94). The Slack inbound builtin
  // runs inside the scheduler worker's read-only handle and talks to Slack from
  // there; only these three cursor transitions cross to the owner, so the owner
  // stays the single writer and stays credential-free. All three are pure DB.
  'beginSlackCursorWalk',
  'saveSlackCursorPage',
  'commitSlackCursorWalk',
  // The chat thread record (brain/chat-thread-store.js is
  // the only writer of `chat_threads`, migration 95). All three are pure DB — the
  // two route transitions (POST/PATCH /chat/threads) plus `ensureChatThread`, which
  // the live path calls INSIDE `insertChatMessage`'s own transaction (so the
  // chat surfaces and Slack inbound get their threads for free). Nothing here
  // reaches a provider, so the owner stays credential-free.
  'ensureChatThread',
  'createChatThread',
  'updateChatThread',
  // The bulk conflict verdict behind POST
  // /memory/conflicts (brain/memory-surface-store.js). Pure DB — it supersedes or
  // retracts `knowledge` rows and answers `pending_questions` rows, in one
  // transaction per page of 500 so the live 2,619-question backlog never holds one
  // unbounded write. It is a brain.js export (brain.js:2478), so the owner runs it
  // directly and the store's INNER `supersedeKnowledge` / `updateKnowledgeStatus` /
  // `answerQuestion` calls need no entries of their own — the bare `supersedeKnowledge`
  // is NOT whitelisted anywhere in this file (an earlier revision of this comment said
  // otherwise); the only caller-facing supersede is `noteMaintenanceSupersede`, because
  // it is the one that carries the same-set guard. No provider is reachable from here,
  // so the owner stays credential-free.
  'resolveMemoryConflicts',
  // The helper-rules record's four writes. Same
  // CUSTOM_BRAIN_CALLS pattern as commitThinkExtraction above — see
  // packages/agent/loops/brain-custom-writes.js and packages/agent/lib/helper-rules/store.js (the only
  // writer of the three helper_* tables).
  'helperRulesRecordOutcome',
  'helperRulesCloseOutcome',
  'helperRulesRecordRouteDecision',
  'helperRulesSetCellState',
  'helperRulesDailyTick',
  // The close path resolves an open explore row BY worker id
  // (a restart cannot orphan it), and the one-time relabel/recovery pass runs through
  // the same owner seam. `helperRulesCloseOutcome` above stays for the id-keyed callers.
  'helperRulesCloseOutcomeByWorker',
  'helperRulesRelabel',
  // The spot-check grader's verdict on one explore row — pure DB, written
  // fire-and-forget from the lead-call hook, which runs in the read-only MCP worker.
  'helperRulesSetGrade',
  // The deterministic program verdict on one delegate row, written by
  // the same read-only MCP worker. Verdict-only: it never re-evaluates a cell.
  'helperRulesSetProgramVerdict',
]);

const { OWNER_METHOD_PRIORITY, ownerPriorityFor } = require('../lib/brain-owner-op-priority');

// The HTTP-safe SUBSET of the owner whitelist served by POST /api/memda/internal/brain-op
// (moved here verbatim from api-memda.js, which is at its file-size freeze). The route is
// reachable by any local caller holding the runtime bearer, so it stays deliberately smaller than
// BRAIN_CALL_WHITELIST: only the ops the skill/subprocess door actually needs. Never reuse the
// full owner whitelist here. (The file-size freeze on api-memda.js is why this lives in its own
// module rather than inline; nothing else about the list changed.)
const INTERNAL_BRAIN_OP_WHITELIST = new Set([
  'claimChannelMessageEvent',
  'completeChannelMessageEvent',
  'releaseChannelMessageEvent',
  'recordChannelOutboundEvent',
  'claimOutboundSend',
  'setKv',
  'upsertSlackThread',
  'updateSlackThread',
  // The adapter reconcile job two owner RPCs.
  'ingestTombstoneMemory',
  'ingestUpdateMemoryContent',
  // The operator's explicit apply/restore door — see bin/agent-memory-audit.js.
  'commitAgentMemoryAudit',
]);

module.exports = { BRAIN_CALL_WHITELIST, INTERNAL_BRAIN_OP_WHITELIST, OWNER_METHOD_PRIORITY, ownerPriorityFor };
