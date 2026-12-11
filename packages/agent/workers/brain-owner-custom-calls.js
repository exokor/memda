'use strict';

// (no behaviour change): the `brainCall` owner RPC's custom-method table, lifted out of
// workers/brain-owner-worker.js, which sat close to the 839-line ceiling recorded for it in
// lint/file-size-baseline.json. The table is the largest self-contained unit in that file: its only
// reader there is `_brainCall`.
//
// It is built through a factory rather than a module-level object because the entries that need the
// owner node's database read the worker's `brain` binding (`brain.getDb()`, `{ brain }`), and that
// binding is only assigned at boot (`_boot()` -> `require('../brain')`). The worker calls this factory
// once, with that same binding, on the first `brainCall`. Keys, inline requires and comments are
// exactly as they were - only the indentation moved with the nesting.

function createCustomBrainCalls(brain) {
  // The declaration is deliberately still spelled `const CUSTOM_BRAIN_CALLS = { ... };`: the static
  // exhaustiveness test parses that literal out of the source text
  // (tests-integration/brain-owner-brain-call-whitelist.test.js -> parseCustomBrainCallKeys).
  const CUSTOM_BRAIN_CALLS = {
    agentRunShadowOperation: (args) => require('../runtime/agent-run-shadow-evidence').runAgentRunShadowOperation(brain.getDb(), args[0], args[1] || {}),
    captureWorkflowFollowUpSignal: (args) => require('../routing/workflow-service').captureFollowUpSignal(brain, ...args),
    // Same function loops/brain-write.js's direct (RW)
    // path calls — see packages/agent/loops/brain-custom-writes.js for what/why.
    commitThinkExtraction: (args) => require('../loops/brain-custom-writes').commitThinkExtraction(args[0]),
    // Scoped readable notes — one immediate transaction
    // on the owner's own connection (remember/correct/forget).
    commitAgentMemory: (args) => require('../loops/brain-custom-writes').commitAgentMemory(args[0]),
    // The writing-rule status transitions that are NOT note
    // writes — `supersedeInto(ids, successorId)` (one transaction, both replicated columns) and
    // `setShown(id, shown)` (active <-> disputed, summarized rules only). A process holding the brain
    // read-only reaches them here; the module never opens a second connection, it uses THIS worker's
    // own brain binding. The note writes themselves ride commitAgentMemory above.
    writingRuleSupersedeInto: (args) => require('../brain/agent-memory-writing')
      .ownerSupersedeInto(brain, args[0] || {}),
    writingRuleSetShown: (args) => require('../brain/agent-memory-writing')
      .ownerSetShown(brain, args[0] || {}),
    // The utility pass's ONE write — `knowledge.confidence`
    // for one row, run on THIS worker's own brain binding (the claim-loop runs in a read-only-brained
    // scheduler worker). Same CUSTOM_BRAIN_CALLS pattern as the writing-rule pair above; the refusal
    // of a `stated` row lives inside the operation (brain/knowledge-confidence.js), not here.
    knowledgeSetConfidence: (args) => require('../brain/knowledge-confidence')
      .setKnowledgeConfidence(brain, (args[0] || {}).id, (args[0] || {}).confidence),
    // The NARROW note-maintenance supersede — the one
    // caller-facing way to mark a memory note `superseded` (pointing at its survivor). It carries the
    // same-set guard INSIDE the operation, on THIS worker's own brain binding and on the rows as they
    // are at write time (brain/note-set-rows.js `maintenanceGuard`); the bare `supersedeKnowledge` is
    // deliberately not reachable, so a caller cannot bypass the guard.
    noteMaintenanceSupersede: (args) => require('../loops/brain-custom-writes').noteMaintenanceSupersede(args[0] || {}),
    // The reversible audit — quarantine/restore in ONE
    // immediate transaction on the owner's own connection.
    commitAgentMemoryAudit: (args) => require('../loops/brain-custom-writes').commitAgentMemoryAudit(args[0] || {}),
    // The native proof stamp's ONE metadata-only patch — reached by
    // adapters/memory-file-knowledge.js's stampNativeProofs() through brainWrite, which in a
    // read-only scheduler worker resolves here (loops/brain-write.js's owner-routed path).
    commitNativeProof: (args) => require('../loops/brain-custom-writes').commitNativeProof(args[0] || {}),
    // The running-fact row writes — the insert with its validity
    // window, and the lifecycle metadata/status patch. Reached by brain/running-facts.js through
    // brainWrite: the MCP server process holds the brain READ-ONLY on the standalone path
    // (`memda_fact set/resolve`), and the scheduler worker running the conversation subscriber
    // (whose promotion pass writes) is read-only by role, so both resolve here, on the owner's own
    // write connection. Same function the direct RW path calls.
    commitRunningFactRow: (args) => require('../loops/brain-custom-writes').commitRunningFactRow(args[0] || {}),
    // The memory judge's verdict batch + 365-day retention sweep, reached by
    // memory/memory-judge.js through brainWrite — which in a read-only scheduler worker resolves
    // here (loops/brain-write.js's owner-routed path). Same function the direct RW path calls.
    recordMemoryJudgments: (args) => require('../loops/brain-custom-writes').recordMemoryJudgments(args[0] || {}),
    // The v2 clock seed walk, on the owner's own db handle.
    brainSyncClockSeed: (args) => require('../loops/brain-custom-writes').brainSyncClockSeed(args[0] || {}),
    // The v2 change feed and apply; the module is
    // brain/brain-sync-v2.js (a storage module, no HTTP). Migration 104 retired the
    // v1 outbox trio that used to sit here.
    // The caller's OPTIONS travel through verbatim, exactly as sync-api's in-process fallback
    // passes them — no `args[0] || {}` on these three, which would erase an explicitly invalid
    // selector (null / a non-object) that the storage layer is the one place to refuse.
    brainSyncV2Vector: (args) => require('../brain/brain-sync-v2').readVector(brain.getDb(), args[0]),
    brainSyncV2Changes: (args) => require('../brain/brain-sync-v2').changesSince(brain.getDb(), args[0]),
    brainSyncV2Apply: (args) => require('../brain/brain-sync-v2').applyChanges(brain.getDb(), args[0]),
    brainSyncV2MemberVector: (args) => require('../brain/brain-sync-v2').recordMemberVector(brain.getDb(), args[0] || {}),
    // The memory-home move. Same verbatim-passing rule as the three ops above —
    // an explicitly invalid home/revision/role must reach the storage layer's own validators.
    brainSyncV2Rehome: (args) => require('../brain/brain-sync-v2').rehome(brain.getDb(), args[0]),
    brainSyncV2PruneTombstones: (args) => require('../brain/brain-sync-v2').pruneTombstones(brain.getDb(), args[0] || {}),
    brainSyncV2Digest: (args) => require('../brain/brain-sync-v2').digest(brain.getDb(), args[0] || {}),
    // The join trio + the import job's step — all on the owner's own
    // connection. createJoinSnapshot runs where the backup API runs; joinImportStep writes the four
    // replicated tables with the sentinel on (see loops/brain-custom-writes.js).
    brainSyncV2JoinSnapshot: (args) => require('../brain/brain-join').createJoinSnapshot({ db: brain.getDb(), ...(args[0] || {}) }),
    brainSyncV2JoinImport: (args) => require('../brain/brain-join').startJoinImport(brain.getDb(), args[0] || {}),
    brainSyncV2JoinStatus: (args) => require('../brain/brain-join').joinStatus(brain.getDb()),
    brainSyncV2JoinStep: (args) => require('../brain/brain-join').joinImportStep(brain.getDb(), args[0] || {}),
    backfillClassifyBatch: (args) => require('../loops/brain-custom-writes').backfillClassifyBatch(args[0]),
    backfillEntityLinkBatch: (args) => require('../loops/brain-custom-writes').backfillEntityLinkBatch(args[0], args[1]),
    commitEntityLinks: (args) => require('../loops/brain-custom-writes').commitEntityLinks(args[0]),
    syncSkillReference: (args) => require('../loops/brain-custom-writes').syncSkillReference(args[0]),
    dedupArchiveGroups: (args) => require('../loops/brain-custom-writes').dedupArchiveGroups(args[0]),
    backfillInsertMemoryIndexBatch: (args) => require('../loops/brain-custom-writes').backfillInsertMemoryIndexBatch(args[0]),
    backfillStripNoiseBatch: (args) => require('../loops/brain-custom-writes').backfillStripNoiseBatch(args[0]),
    backfillMarkEmbedFailed: (args) => require('../loops/brain-custom-writes').backfillMarkEmbedFailed(args[0]),
    consolidationLeaseAcquire: (args) => require('../loops/brain-custom-writes').consolidationLeaseAcquire(args[0]),
    consolidationLeaseRenew: (args) => require('../loops/brain-custom-writes').consolidationLeaseRenew(args[0]),
    consolidationLeaseRelease: (args) => require('../loops/brain-custom-writes').consolidationLeaseRelease(args[0]),
    promoterStampLastPromotionAlert: (args) => require('../loops/brain-custom-writes').promoterStampLastPromotionAlert(args[0]),
    evalInsertRegressionAlert: (args) => require('../loops/brain-custom-writes').evalInsertRegressionAlert(args[0]),
    ensureEmbeddingSchema: (args) => require('../embeddings')._commitEnsureEmbeddingSchema(args[0]),
    embeddingsUpsertBatch: (args) => require('../embeddings')._commitEmbeddingUpsertBatch(args[0]),
    embeddingsDeleteForModel: (args) => require('../embeddings')._commitDeleteEmbeddingsForModel(args[0]),
    embeddingsDeleteForEntity: (args) => require('../embeddings')._commitDeleteEmbeddingsForEntity(args[0]),
    embeddingsPruneOrphans: (args) => require('../embeddings')._commitPruneOrphanBatch(args[0]),
    // The content-addressed store's write bodies, reached
    // through vector-store._writeCustom when this process's brain is read-only — the same
    // owner-routed seam as the embeddings* entries above. Own module, so no require cycle back
    // into embeddings.js. Payloads are JSON (Buffers travel as hex; see vector-store._toBuffer).
    embeddingCasEnsureVecTable: (args) => require('../embeddings/vector-store')._commitEmbeddingCasEnsureVecTable(args[0]),
    embeddingCasPut: (args) => require('../embeddings/vector-store')._commitEmbeddingCasPut(args[0]),
    embeddingCasLink: (args) => require('../embeddings/vector-store')._commitEmbeddingCasLink(args[0]),
    embeddingCasGc: (args) => require('../embeddings/vector-store')._commitEmbeddingCasGc(args[0]),
    // The DERIVED memory-only vec0
    // table — its DDL and its chunked backfill. Same owner-routed seam as the writes above.
    embeddingCasEnsureMemoryVecTable: (args) => require('../embeddings/vector-store')._commitEmbeddingCasEnsureMemoryVecTable(args[0]),
    embeddingCasMemVecBackfill: (args) => require('../embeddings/vector-store')._commitMemoryVecBackfillChunk(args[0]),
    // Backfill v2's local-only writes —
    // the `embedding_waits` DDL/rows and the legacy `embedding_map` + `embedding_vec_<key>` rows
    // it reconstructs from stored int8 bytes. Same owner-route reasoning as the writes above;
    // this module does not require embeddings.js, so no cycle is added.
    embeddingCasEnsureWaits: () => require('../embeddings/backfill-embed-v2')._commitEnsureEmbedWaitSchema(),
    embeddingCasWaitRecord: (args) => require('../embeddings/backfill-embed-v2')._commitEmbedWaitRecord(args[0]),
    embeddingCasWaitClear: (args) => require('../embeddings/backfill-embed-v2')._commitEmbedWaitClear(args[0]),
    embeddingCasLegacyInt8Upsert: (args) => require('../embeddings/backfill-embed-v2')._commitEmbeddingLegacyInt8Upsert(args[0]),
    // The owner-gated legacy retirement's bounded
    // delete batch — reached through cas-cutover.js's _writeCustom when this process's brain is
    // read-only, exactly like the owner-routed writes above. That module does not require
    // embeddings.js, so no cycle is added.
    embeddingCasRetireLegacy: (args) => require('../embeddings/cas-cutover')._commitRetireLegacyBatch(args[0]),
    workflowCommitPutWorkflow: (args) => require('../routing/workflow-service')._commitPutWorkflow(args[0]),
    workflowRecordBanditEvent: (args) => require('../routing/workflow-service')._commitRecordBanditEvent(args[0]),
    workflowStartBanditPhaseB: (args) => require('../routing/workflow-service')._commitStartBanditPhaseB(args[0]),
    workflowUpsertSuggestion: (args) => require('../routing/workflow-service')._commitUpsertSuggestion(args[0]),
    workflowLogMatch: (args) => require('../routing/workflow-matcher')._commitLogMatch(args[0]),
    workflowRecordSignal: (args) => require('../routing/workflow-service')._commitRecordSignal(args[0]),
    workflowSetRunWait: (args) => require('../routing/workflow-service')._commitSetRunWait(args[0]),
    workflowCreateDecision: (args) => require('../routing/workflow-service')._commitCreateDecision(args[0]),
    workflowDecideRun: (args) => require('../routing/workflow-service')._commitDecideRun(args[0]),
    workflowSetSessionConsent: (args) => require('../routing/workflow-service')._commitSetSessionConsent(args[0]),
    workflowRecordNodeRunRaw: (args) => require('../routing/workflow-service')._commitRecordNodeRun(args[0]),
    workflowFinishRun: (args) => require('../routing/workflow-service')._commitFinishRun(args[0]),
    workflowSetDeliveryResult: (args) => require('../routing/workflow-service')._commitSetDeliveryResult(args[0]),
    workflowRateNodeRun: (args) => require('../routing/workflow-service')._commitRateNodeRun(args[0]),
    workflowSetBanditReadiness: (args) => require('../routing/workflow-service')._commitSetBanditReadiness(args[0]),
    workflowRecordLaunchOutcome: (args) => require('../routing/workflow-service')._commitRecordLaunchOutcome(args[0]),
    workflowSetLaunchMode: (args) => require('../routing/workflow-service')._commitSetLaunchMode(args[0]),
    workflowDecideSuggestion: (args) => require('../routing/workflow-service')._commitDecideSuggestion(args[0]),
    workflowDeleteWorkflow: (args) => require('../routing/workflow-service')._commitDeleteWorkflow(args[0]),
    workflowStartRun: (args) => require('../routing/workflow-service')._commitStartRun(args[0]),
    activityLogAppend: (args) => require('../lib/activity-log')._commitActivityLogAppend(args[0]),
    activityLogMarkRead: (args) => require('../lib/activity-log')._commitActivityLogMarkRead(args[0]),
    activityLogPrune: (args) => require('../lib/activity-log')._commitActivityLogPrune(args[0]),
    ingestInsertMemoryBatch: (args) => require('../loops/brain-custom-writes').ingestInsertMemoryBatch(args[0]),
    ingestTombstoneMemory: (args) => require('../loops/brain-custom-writes').ingestTombstoneMemory(args[0], args[1]),
    ingestUpdateMemoryContent: (args) => require('../loops/brain-custom-writes').ingestUpdateMemoryContent(args[0], args[1], args[2], args[3]),
    applyConversationFeedPage: (args) => require('../loops/brain-custom-writes').applyConversationFeedPage(args[0]),
    applyConversationSnapshotPage: (args) => require('../loops/brain-custom-writes').applyConversationSnapshotPage(args[0]),
    finishConversationBootstrap: (args) => require('../loops/brain-custom-writes').finishConversationBootstrap(args[0]),
    failConversationExtraction: (args) => require('../loops/brain-custom-writes').failConversationExtraction(args[0]),
    markMemoriesExtractionSkipped: (args) => require('../loops/brain-custom-writes').markMemoriesExtractionSkipped(args[0]),
    runDbOptimizeMigration: (args) => require('../loops/brain-custom-writes').runDbOptimizeMigration(args[0]),
    modelAdminRequest: (args) => require('../http/model-admin-isolated').runModelAdminRequest(args[0] || {}),
    // The WHOLE Portkey gateway sync / route-group regenerate, run on THIS
    // worker's writable brain — one op, not one per write, exactly as modelAdminRequest
    // above already carries the model-admin HTTP chain. The daemon main thread only
    // awaits the result, so the sync's synchronous SQLite I/O never blocks it.
    // `../llm/portkey-resolve` is required first on purpose: it arms the process-global
    // "033 -> host resolution" starter (llm/portkey-resolve/init/01.js), which is
    // otherwise armed by http/model-gateways.js. llm/portkey-sync must NOT require it
    // (cycle ceiling 0), so this workers-layer require is the one place that turns it on
    // for an owner-run sync. Payload is plain data only (a mode plus ids).
    gatewayRouteSync: (args) => {
      require('../llm/portkey-resolve');
      return require('../llm/portkey-sync').runGatewayRouteSyncOwnerCall(brain, args[0] || {});
    },
    // The producer usage journal's drain + orphan-recovery pass,
    // run on THIS worker's writable brain instead of the daemon main thread. Payload is
    // plain data (the producer journal path + identity); the op opens that journal, drains
    // it with the owner's own record methods and returns the receipt, so the daemon's 5 s
    // timer never does the synchronous SQLite I/O. See llm/usage-delivery.js.
    drainUsageJournal: (args) => require('../llm/usage-delivery').runUsageJournalDrainOwnerCall(brain, args[0] || {}),
    recordProviderFailureAlert: (args) => require('../llm/provider-error').recordProviderFailureAlert(args[0], brain, args[1] || {}),
    recordProviderHealthStatus: (args) => require('../llm/provider-health-state').recordProviderHealthStatus(args[0], { brain, ...(args[1] || {}) }),
    reserveProviderModelCircuitProbe: (args) => require('../llm/provider-health-state').reserveProviderModelCircuitProbe(args[0], args[1], { brain }),
    workflowStoreOperation: (args) => require('../routing/workflow-store-operations').runWorkflowStoreOperation(brain, args[0], args[1] || {}),
    helperRulesRecordOutcome: (args) => require('../loops/brain-custom-writes').helperRulesRecordOutcome(args[0]),
    helperRulesCloseOutcome: (args) => require('../loops/brain-custom-writes').helperRulesCloseOutcome(args[0], args[1]),
    helperRulesRecordRouteDecision: (args) => require('../loops/brain-custom-writes').helperRulesRecordRouteDecision(args[0]),
    helperRulesSetCellState: (args) => require('../loops/brain-custom-writes').helperRulesSetCellState(args[0], args[1]),
    // Review fix: the payload carries the tick's window (sinceDays/limit), or a `phase` that
    // asks for the delegate-facts read ('candidates') or the batch write of CTM's answers ('apply').
    // One already-whitelisted key, so the CTM fetch can move OUT of this process (see
    // loops/brain-custom-writes.js#helperRulesDailyTick) without a new owner-call name.
    helperRulesDailyTick: (args) => require('../loops/brain-custom-writes').helperRulesDailyTick(args[0] || {}),
    helperRulesSetGrade: (args) => require('../loops/brain-custom-writes').helperRulesSetGrade(args[0], args[1]),
    // The deterministic program verdict on one delegate row.
    helperRulesSetProgramVerdict: (args) => require('../loops/brain-custom-writes').helperRulesSetProgramVerdict(args[0], args[1]),
    // The close-by-worker path (the hook's terminal-read path) and the
    // one-time relabel/recovery pass.
    helperRulesCloseOutcomeByWorker: (args) => require('../loops/brain-custom-writes').helperRulesCloseOutcomeByWorker(args[0], args[1]),
    helperRulesRelabel: (args) => require('../loops/brain-custom-writes').helperRulesRelabel(args[0]),
  };
  return CUSTOM_BRAIN_CALLS;
}

module.exports = { createCustomBrainCalls };
