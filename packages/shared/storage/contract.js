'use strict';
const { APPROVAL_ASSESSMENT_OP_META } = require('./approval-assessment-contract');
const { CTM_DOMAIN_OPERATION_META } = require('./ctm-domain-operation-contract');
/*
 * Storage abstraction — the shared backend contract for CTM (db.js) and Memda
 * (brain.js). Part of the SQLite↔Postgres migration.
 *
 * A backend is a flat bag of async operations keyed by the SAME names the app
 * already calls (db.js / brain.js exports). Both reads and writes flow through
 * run(ctx, ...args); ctx classifies the op so the shadow/parity layer can treat
 * deterministic ops (exact) differently from rank/vector ones.
 *
 * NOTE: this is the single canonical copy at /shared/storage/contract.js. The former
 * byte-identical vendored twin at packages/agent/shared/storage/contract.js has been removed
 * Memda now requires this file directly.
 */
// op-name -> { kind: 'read'|'write'|'sqlite-only', equality: 'exact'|'set'|'rank'|'vector', requiresPg?: boolean }.
// Populated incrementally as ops are migrated. An op missing here falls back to
// a conservative default (write + exact) so a forgotten entry never silently
// weakens a future parity check.
const OP_META = {
  // The owner-action dispatcher and row-cursor registry are process-local routing
  // and cache machinery. They do not define an independently durable mutation;
  // their delegated storage actions are classified at their concrete operation.
  runDbOwnerMutationAction: { kind: 'sqlite-only', equality: 'exact' },
  seedRowCursorRegistry: { kind: 'sqlite-only', equality: 'exact' },
  declaredIndexStatements: { kind: 'sqlite-only', equality: 'exact' },
  acknowledgeTurnLedgerOutboxThrough: { kind: 'write', equality: 'exact' },
  auditTurnLedger: { kind: 'read', equality: 'exact' },
  // These
  // conversation-store commits write only firehose tables (the base/task-manager.db
  // file, which never extracts), so the tag is routing bookkeeping — the op already
  // runs on the base worker. Added so the routing gate sees an explicit declaration
  // instead of an omission.
  commitConversationBatchV2: { kind: 'sqlite-only', equality: 'exact', domain: 'firehose', tables: ['conversation_text_items_v2', 'conversation_item_placement_v2', 'conversation_projection_outbox_v2', 'conversation_session_generation_v2', 'conversation_ingest_cursor_v2', 'conversation_text_fts_v2', 'conversation_storage_metrics_v2'] },
  commitConversationProjectionV2: { kind: 'sqlite-only', equality: 'exact' },
  overlayActiveApprovalRows: { kind: 'sqlite-only', equality: 'exact' }, isRuntimeApprovalTerminal: { kind: 'sqlite-only', equality: 'exact' },
  // Shadow approvals describe a permission prompt currently painted by a PTY
  // owned by this process. Expiring records from an older process epoch is
  // owner-host reconciliation, not a portable approval decision.
  // The PG classification above is orthogonal to worker routing — this op writes
  // only ctm_runtime_approvals (core), so it carries the domain tag too (precedent:
  // cancelTerminalDraftRequest below is sqlite-only AND domain:'core').
  expirePendingShadowRuntimeApprovalsBefore: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['ctm_runtime_approvals'] },
  retirePoisonedApprovalRules: { kind: 'maintenance', equality: 'exact' },
  detectRuleHostHygiene: { kind: 'sqlite-only', equality: 'exact' },
  healExecutionShapedSkillTriggers: { kind: 'maintenance', equality: 'exact' },
  runLegacyRowStoreUpgrade: { kind: 'sqlite-only', equality: 'exact' },
  // Terminal drafts couple SQLite metadata to owner-host managed files. Moving
  // only their rows would create unusable drafts on another host, so the whole
  // draft lifecycle remains in the owner-host execution plane.
  createTerminalDraftImage: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['images', 'terminal_draft_images', 'terminal_draft_image_revisions'] },
  cancelTerminalDraftRequest: { kind: 'sqlite-only', equality: 'exact', domain: 'core' }, recordSessionEditPath: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_edit_paths'] }, programStoreMutate: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['programs', 'program_lanes', 'program_reports', 'program_members', 'program_rulings', 'program_events'] }, // The lead's edit paths, CTM-only core rows; the program store's one owner-mutation surface, all six tables core
  laneTrialStoreMutate: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['lane_trials', 'lane_trial_enrollments', 'checkpoint_reviews'] }, // The lane trial store's one owner-mutation surface, all three tables core
  laneReviewStoreMutate: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['lane_final_reviews', 'lane_review_findings'] }, // The final-review store's one owner-mutation surface, both tables core
  insertProbeReceipt: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['probe_receipts'] }, // The lane-probe door's one receipt write; `probe_receipts` is core and the serving thread never writes it
  // The turn-route ledger's three db-owner
  // write actions, each writing only `turn_routes` (lib/db-domain-tables.js: 'firehose').
  recordTurnRouteDecision: { kind: 'sqlite-only', equality: 'exact', domain: 'firehose', tables: ['turn_routes'] },
  recordTurnRouteToolCall: { kind: 'sqlite-only', equality: 'exact', domain: 'firehose', tables: ['turn_routes'] },
  recordTurnRouteEditPath: { kind: 'sqlite-only', equality: 'exact', domain: 'firehose', tables: ['turn_routes'] },
  recordMemoryInjection: { kind: 'sqlite-only', equality: 'exact', domain: 'firehose', tables: ['memory_injections'] },
  markMemoryInjectionDelivery: { kind: 'sqlite-only', equality: 'exact', domain: 'firehose', tables: ['memory_injections'] },
  applyTerminalDraftImage: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['images', 'terminal_draft_images', 'terminal_draft_image_revisions'] },
  getTerminalDraftImageInternal: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images'] },
  listTerminalDraftImages: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images'] },
  listTerminalDraftImageRevisions: { kind: 'sqlite-only', equality: 'exact' },
  setTerminalDraftImageState: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images'] },
  reconcileStaleTerminalDraftImages: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images'] },
  pruneTerminalDraftImages: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images', 'terminal_draft_delivery_ledger', 'media_journal_applied'] },
  hasRuntimeEvents: { kind: 'read', equality: 'exact', requiresPg: true },
  // Canonical Memda conversation history is durable user data. These helpers
  // compose several ledger tables, so mark them explicitly even when static SQL
  // extraction cannot see through their transaction/helper boundaries.
  createConversationSession: { kind: 'write', equality: 'exact', requiresPg: true },
  appendConversationTurn: { kind: 'write', equality: 'exact', requiresPg: true },
  appendRunAttempt: { kind: 'write', equality: 'exact', requiresPg: true },
  getContextSnapshot: { kind: 'read', equality: 'exact', requiresPg: true },
  materializeConversationTranscript: { kind: 'write', equality: 'exact', requiresPg: true },
  getConversationMaterialization: { kind: 'read', equality: 'exact', requiresPg: true },
  resolveConversationItemBySourceMessage: { kind: 'read', equality: 'exact', requiresPg: true },
  getConversationProjection: { kind: 'read', equality: 'exact', requiresPg: true },
  forkConversationSession: { kind: 'write', equality: 'exact', requiresPg: true },
  deleteConversationItem: { kind: 'write', equality: 'exact', requiresPg: true },
  restoreConversationItem: { kind: 'write', equality: 'exact', requiresPg: true },
  listConversationTombstonedSourceMessageIds: { kind: 'read', equality: 'set', requiresPg: true },
  resolveConversationTurnBySourceMessage: { kind: 'read', equality: 'exact', requiresPg: true },
  listOrphanConversationSessions: { kind: 'read', equality: 'set', requiresPg: true },
  listConversationActivity: { kind: 'read', equality: 'set', requiresPg: true },
  listConversationContext: { kind: 'read', equality: 'set', requiresPg: true },
  getConversationLineage: { kind: 'read', equality: 'exact', requiresPg: true },
  revertConversationSession: { kind: 'write', equality: 'exact', requiresPg: true },
  eraseConversationItem: { kind: 'write', equality: 'exact', requiresPg: true },
  reapGhostSessions: { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core' },
  // Resource leases fence live host processes. Per STATE_CLASSES.live_execution,
  // their authority is the owner host and a live process is never migrated. The
  // transfer operation below is shadowed because it also persists ctm_sessions
  // ownership; the raw lease APIs remain host-local control-plane primitives.
  // That host-local argument is about the PG shadow, not worker routing — all three
  // write resource_leases (core), so they carry the core tag too.
  acquireLease: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['resource_leases'] },
  renewLease: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['resource_leases'] },
  transferLease: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['resource_leases'] },
  transferSessionOwnership: { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core' },
  // Reconciliation repairs the durable outbox from durable domain rows. It must
  // remain in full shadow so a repair cannot diverge before it reaches a peer.
  reconcileSyncOutbox: { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core' },
  applySyncEntries: { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core' },
  applySyncSnapshot: { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core' },
  // Resync-snapshot creation writes sync_hwm/sync_peer_conflicts (core) via getDb() and is
  // dispatched (runDbMutation) — needs the core tag so keystone A routes it to the core worker
  // (its getDb() → core.db) rather than the base worker post-flip. It shadows via _settingsShadow,
  // not the main PG path, so no requiresPg / PG handler here.
  createSyncResyncSnapshot: { kind: 'write', equality: 'exact', domain: 'core' },
  // Hosted migration-pack import writes workspace_bindings/startup_tasks (core) and wraps a
  // getDb()-based upsertSession in its own transaction — must route to the core worker so both
  // share one core.db handle (atomic). Host-local (receiving-host migration import), so localOnly.
  importHostedMigrationPack: { kind: 'write', equality: 'exact', domain: 'core', localOnly: true },
  // Responder mode is an in-process side-effect gate; it maps to
  // STATE_CLASSES.side_effect_action, not a replicable database mutation.
  configureResponderMode: { kind: 'sqlite-only', equality: 'exact' },
  // CTM proof-of-path slice (exact)
  getSetting:       { kind: 'read',  equality: 'exact' },
  getSettingsByPrefix: { kind: 'read', equality: 'set' },
  // `settings` is BASE_RESIDENT (lib/db-domains.js) — it never extracts to core.db (it
  // holds schema_version + the domain_routing_flip markers themselves), so a setSetting
  // dispatched to a core-scoped owner worker post-flip would `INSERT INTO settings` on
  // core.db, which has no such table. Tag it 'firehose' so it routes to the base worker
  // (firehose == the base task-manager.db file), where `settings` actually lives, matching
  // getSetting's bare getDb() read. Shadow/PG (setSetting handler) is domain-independent.
  setSetting: { kind: 'write', equality: 'exact', domain: 'firehose' },
  deleteSetting: { kind: 'write', equality: 'exact', domain: 'firehose' },
  createPrompt: { kind: 'write', equality: 'exact', domain: 'core' },
  updatePrompt: { kind: 'write', equality: 'exact', domain: 'core' },
  getPrompt:        { kind: 'read',  equality: 'exact' },
  // P3 read-pool domain tagging (server.js _domainRouteReadPayload, applied at
  // _runReadPoolOp/_offthreadRead — see the read-pool op → domain audit near
  // batchRestoreIdentities below): lib/prompts-query.js's queryPrompts touches only
  // prompts/prompt_versions/prompt_usage, all core (prompt_usage is core per the
  // cross-domain-FK finding — see lib/db-domains.js TABLE_DOMAINS). Same op name serves
  // both the Stage 1 shadow/parity 'kind' classification above AND the read-pool worker's
  // 'listPrompts' op (lib/read-pool-op-registry.js) — domain below is read by resolveDomain()
  // for the LATTER, harmlessly inert for the former.
  listPrompts:      { kind: 'read',  equality: 'set', idKey: 'id', domain: 'core' },
  listChildPrompts: { kind: 'read',  equality: 'set', idKey: 'id' },
  setPromptParent: { kind: 'write', equality: 'exact', domain: 'core' },
  deletePrompt: { kind: 'write', equality: 'exact', domain: 'core' },
  reorderPrompts: { kind: 'write', equality: 'exact', domain: 'core' },
  getPromptVersions: { kind: 'read', equality: 'set', idKey: 'id' },
  restorePromptVersion: { kind: 'write', equality: 'exact', domain: 'core' },
  createFolder: { kind: 'write', equality: 'exact', domain: 'core' },
  listFolders:      { kind: 'read',  equality: 'set', idKey: 'id' },
  updateFolder: { kind: 'write', equality: 'exact', domain: 'core' },
  deleteFolder: { kind: 'write', equality: 'exact', domain: 'core' },
  reorderFolders: { kind: 'write', equality: 'exact', domain: 'core' },
  createTemplate: { kind: 'write', equality: 'exact', domain: 'core' },
  listTemplates:    { kind: 'read',  equality: 'set', idKey: 'id' },
  getTemplate:      { kind: 'read',  equality: 'exact' },
  deleteTemplate: { kind: 'write', equality: 'exact', domain: 'core' },
  trackPromptUsage: { kind: 'write', equality: 'exact', domain: 'core' },
  getPromptUsageStats: { kind: 'read', equality: 'exact' },
  createChain: { kind: 'write', equality: 'exact', domain: 'core' },
  getChain:         { kind: 'read',  equality: 'exact' },
  listChains:       { kind: 'read',  equality: 'set', idKey: 'id' },
  updateChain: { kind: 'write', equality: 'exact', domain: 'core' },
  deleteChain: { kind: 'write', equality: 'exact', domain: 'core' },
  listPermRules:    { kind: 'read',  equality: 'set', idKey: 'id' },
  addPermRule: { kind: 'write', equality: 'exact', domain: 'core' },
  removePermRule: { kind: 'write', equality: 'exact', domain: 'core' },
  setPermRuleExceptions: { kind: 'write', equality: 'exact', domain: 'core' },
  setAlwaysAsk: { kind: 'write', equality: 'exact', domain: 'core' },
  listPermissionRules: { kind: 'read', equality: 'set', idKey: 'id' },
  upsertPermissionRule: { kind: 'write', equality: 'exact', domain: 'core' },
  deletePermissionRule: { kind: 'write', equality: 'exact', domain: 'core' },
  listPermissionLog: { kind: 'read', equality: 'set', idKey: 'id' },
  addPermissionLog: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  // CTM code reviews + comments
  createReview: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  getReview:        { kind: 'read',  equality: 'exact' },
  listReviews:      { kind: 'read',  equality: 'set', idKey: 'id' },
  updateReview: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  deleteReview: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  addReviewComment: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  updateReviewComment: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  deleteReviewComment: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  // CTM auto-approvals (id-forwarded)
  listAutoApprovals: { kind: 'read', equality: 'set', idKey: 'id' },
  upsertAutoApproval: { kind: 'write', equality: 'exact', domain: 'core' },
  toggleAutoApproval: { kind: 'write', equality: 'exact', domain: 'core' },
  deleteAutoApproval: { kind: 'write', equality: 'exact', domain: 'core' },
  getEnabledAutoApprovals: { kind: 'read', equality: 'set', idKey: 'id' },
  // CTM approval_rules (learned rules; id-forwarded upsert on natural-key pattern)
  listApprovalRules: { kind: 'read', equality: 'set', idKey: 'id' },
  upsertApprovalRule: { kind: 'write', equality: 'exact', domain: 'core' },
  findApprovalRuleBySignature: { kind: 'read', equality: 'exact' },
  toggleApprovalRule: { kind: 'write', equality: 'exact', domain: 'core' },
  deleteApprovalRule: { kind: 'write', equality: 'exact', domain: 'core' },
  incrementApprovalRuleMatch: { kind: 'write', equality: 'exact', domain: 'core' },
  // The Memda task-ledger ops (insertTask, getTask,
  // listTasks, updateTask, deleteTask, getDueTasks) are gone with the `tasks`
  // table (brain migration 97).
  // CTM full-text search (FTS5 → tsvector): bm25 vs ts_rank orderings differ, so
  // compare top-K by prompt id, not by the engine-specific rank / row shape.
  ftsSearchPrompts: { kind: 'read',  equality: 'rank', idKey: 'id' },
  // Memda vector search (sqlite-vec int8 → pgvector halfvec): int8 vs fp16
  // quantization perturb distances, so compare top-K recall by memory id.
  searchSimilarMemories: { kind: 'read', equality: 'vector', idKey: 'id' },
  // Memda embeddings (sqlite-vec → pgvector halfvec). Searches compare by top-K
  // recall (int8 vs fp16 quantization perturbs exact order); the rest are exact.
  searchSimilarKnowledge: { kind: 'read', equality: 'vector', idKey: 'id' },
  searchSimilarEntities: { kind: 'read', equality: 'vector', idKey: 'entity_id' },
  hasEmbedding: { kind: 'read', equality: 'exact' },
  getEmbeddingStats: { kind: 'read', equality: 'exact' },
  getAllEmbeddingStats: { kind: 'read', equality: 'exact' },
  storeEmbedding: { kind: 'write', equality: 'exact' },
  // SQLite-side batching wrapper around the SAME per-item upsert storeEmbedding performs (it
  // exists because individual sqlite-vec writes are slow; MEMDA_EMBEDDING_WRITE_BATCH=0 falls
  // straight back to calling storeEmbedding per item). It does NOT shadow under its own name:
  // packages/agent/embeddings.js records one `_vectorShadow.recordWrite('storeEmbedding', ...)` per
  // successfully written item, so every write still reaches PG through storeEmbedding's existing
  // handler. Same shape as createSessionWithStartupTask below -- decomposes into another op that
  // owns the PG side, so no separate handler here. localOnly keeps it out of full-shadow
  // coverage; without it the inventory counts a handler that must never exist.
  storeEmbeddingsBatch: { kind: 'write', equality: 'exact', localOnly: true },
  createEmbeddingTables: { kind: 'write', equality: 'exact' },
  deleteEmbeddingsForModel: { kind: 'write', equality: 'exact' },
  deleteEmbeddingsForEntity: { kind: 'write', equality: 'exact' },
  getProviderStatus: { kind: 'sqlite-only', equality: 'exact' },
  autoSelectProvider: { kind: 'sqlite-only', equality: 'exact' },
  batchComputeEmbeddings: { kind: 'sqlite-only', equality: 'exact' },
  reciprocalRankFusion: { kind: 'sqlite-only', equality: 'exact' },
  // Memda proof-of-path slice (exact)
  getOwner:         { kind: 'read',  equality: 'exact' },
  getOwnerName:     { kind: 'read',  equality: 'exact' },
  setOwner:         { kind: 'write', equality: 'exact' },
  getKv:            { kind: 'read',  equality: 'exact' },
  setKv:            { kind: 'write', equality: 'exact' },
  deleteKv:         { kind: 'write', equality: 'exact' },
  getMemory:        { kind: 'read',  equality: 'exact' },
  listMemories:     { kind: 'read',  equality: 'set', idKey: 'id' },
  listMemoryConsolidationCandidates: { kind: 'read', equality: 'set', idKey: 'id' },
  markMemoryConsolidated: { kind: 'write', equality: 'exact' },
  getProjectMemorySummary: { kind: 'read', equality: 'exact' },
  listDailyCodingJournals: { kind: 'read', equality: 'set', idKey: 'id' },
  listStaleUnrecalledJournals: { kind: 'read', equality: 'set', idKey: 'id' },
  archiveMemoryIfUnrecalled: { kind: 'write', equality: 'exact' },
  getProjectJournalMemories: { kind: 'read', equality: 'set', idKey: 'id' },
  getSessionMemorySummaries: { kind: 'read', equality: 'set', idKey: 'id' },
  searchMemories:   { kind: 'read',  equality: 'rank', idKey: 'id' },
  searchMemoryRecallHints: { kind: 'read', equality: 'rank', idKey: 'id' },
  getMemoryIndex:   { kind: 'read',  equality: 'exact' },
  updateMemory: { kind: 'write', equality: 'exact' },
  updateMemoryMetadata: { kind: 'write', equality: 'exact' },
  supersedeOpenCodingJournals: { kind: 'write', equality: 'exact' },
  archiveMemory: { kind: 'write', equality: 'exact' },
  updateMemoryExtraction: { kind: 'write', equality: 'exact' },
  updateMemoryClassification: { kind: 'write', equality: 'exact' },
  upsertCheckpoint: { kind: 'write', equality: 'exact' },
  getCheckpoint:    { kind: 'read',  equality: 'exact' },
  getSourceSyncLedger: { kind: 'read', equality: 'set', idKey: 'loopName' },
  setCurrentLocation: { kind: 'write', equality: 'exact' },
  getCurrentLocation: { kind: 'read', equality: 'exact' },
  clearCurrentLocation: { kind: 'write', equality: 'exact' },
  upsertSchedulerJobState: { kind: 'write', equality: 'exact' },
  getSchedulerJobState: { kind: 'read', equality: 'exact' },
  listSchedulerJobStates: { kind: 'read', equality: 'set', idKey: 'job_name' },
  deleteSchedulerJobState: { kind: 'write', equality: 'exact' },
  insertKnowledge:  { kind: 'write', equality: 'exact', requiresPg: true },
  getKnowledge:     { kind: 'read',  equality: 'exact' },
  findKnowledge:    { kind: 'read',  equality: 'set', idKey: 'id' },
  getKnowledgeTimeline: { kind: 'read', equality: 'set', idKey: 'id' },
  supersedeKnowledge: { kind: 'write', equality: 'exact' },
  updateKnowledgeStatus: { kind: 'write', equality: 'exact' },
  confirmKnowledge: { kind: 'write', equality: 'exact' },
  getBrainStats: { kind: 'read', equality: 'exact' },
  runBrainRetention: { kind: 'maintenance', equality: 'exact' },
  updateKnowledgeEntityLinks: { kind: 'write', equality: 'exact' },
  insertAuthProfile:    { kind: 'write', equality: 'exact' },
  getAuthProfile:       { kind: 'read',  equality: 'exact' },
  getAuthProfileByName: { kind: 'read',  equality: 'exact' },
  updateAuthProfile:    { kind: 'write', equality: 'exact' },
  deleteAuthProfile:    { kind: 'write', equality: 'exact' },
  listHooks:        { kind: 'read',  equality: 'set', idKey: 'id' },
  getEnabledHooks:  { kind: 'read',  equality: 'set', idKey: 'id' },
  createHook: { kind: 'write', equality: 'exact', domain: 'core' },
  toggleHook: { kind: 'write', equality: 'exact', domain: 'core' },
  deleteHook: { kind: 'write', equality: 'exact', domain: 'core' },
  upsertSlackThread: { kind: 'write', equality: 'exact' },
  getSlackThread:    { kind: 'read',  equality: 'exact' },
  listActiveSlackThreads: { kind: 'read', equality: 'set', idKey: 'id' },
  updateSlackThread: { kind: 'write', equality: 'exact' },
  deleteExpiredSlackThreads: { kind: 'write', equality: 'exact' },
  insertDailySummary: { kind: 'write', equality: 'exact' },
  getDailySummary:    { kind: 'read',  equality: 'exact' },
  listDailySummaries: { kind: 'read',  equality: 'set', idKey: 'id' },
  listWorkspaces:   { kind: 'read',  equality: 'set', idKey: 'id' },
  createWorkspace: { kind: 'write', equality: 'exact', domain: 'core' },
  updateWorkspace: { kind: 'write', equality: 'exact', domain: 'core' },
  deleteWorkspace: { kind: 'write', equality: 'exact', domain: 'core' },
  insertAgentRunnerEvaluation: { kind: 'write', equality: 'exact' },
  getAgentRunnerScorecard: { kind: 'read', equality: 'exact' },
  saveApprovalAiRefinementRule: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  getApprovalAiRefinementRule: { kind: 'read', equality: 'exact' },
  // P3 keystone A: bounded-retention sweep for approval_ai_refinement_rules
  // (db-owner-worker op 'pruneApprovalAiRefinementRules', see
  // workers/db-owner-worker.js) — same table/domain as saveApprovalAiRefinementRule
  // above.
  pruneApprovalAiRefinementRules: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  ...APPROVAL_ASSESSMENT_OP_META,
  claimMemdaPermissionResolution: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  commitMemdaPermissionResolution: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  expireOpenMemdaPermissions: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  getPendingEscalations: { kind: 'read', equality: 'set', idKey: 'id' },
  getApprovalRescuePattern:  { kind: 'read',  equality: 'exact' },
  saveApprovalRescuePattern: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  // P3 keystone A: coalesced approval_observations batch insert + bounded-retention
  // sweep (db-owner-worker ops 'addApprovalObservationsBatch' / 'pruneApprovalObservations',
  // see workers/db-owner-worker.js) — approval_observations is a telemetry table
  // (lib/db-domains.js TABLE_DOMAINS).
  addApprovalObservationsBatch: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  pruneApprovalObservations: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  claimChannelMessageEvent:   { kind: 'write', equality: 'exact' },
  getChannelMessageEvent:     { kind: 'read',  equality: 'exact' },
  // The draft drain's paging read over the same
  // table — a row SET keyed by id (brain.js clamps `limit` to 50).
  listChannelMessageEventsByStatus: { kind: 'read', equality: 'set', idKey: 'id' },
  releaseChannelMessageEvent: { kind: 'write', equality: 'exact' },
  pruneChannelMessageEvents:  { kind: 'write', equality: 'exact' },
  channelMessageEventId:      { kind: 'sqlite-only', equality: 'exact' },
  claimOutboundSend:          { kind: 'write', equality: 'exact' },
  pruneChannelOutboundLocks:  { kind: 'write', equality: 'exact' },
  insertCodingSession: { kind: 'write', equality: 'exact' },
  markBenchmarkGenerated: { kind: 'write', equality: 'exact' },
  getCodingSessions: { kind: 'read', equality: 'set', idKey: 'id' },
  saveImage: { kind: 'write', equality: 'exact', domain: 'core' },
  getImage:               { kind: 'read',  equality: 'exact' },
  updateImageAnnotations: { kind: 'write', equality: 'exact', domain: 'core' },
  listImages:             { kind: 'read',  equality: 'set', idKey: 'id' },
  deleteImage: { kind: 'write', equality: 'exact', domain: 'core' },
  getRuntimeInputEnvelope: { kind: 'read', equality: 'exact' },
  insertRuntimeInputEnvelopeIfAbsent: { kind: 'write', equality: 'exact', domain: 'core' },
  upsertRuntimeInputEnvelope: { kind: 'write', equality: 'exact', domain: 'core' },
  latestRuntimeEventOfTypes: { kind: 'read', equality: 'exact' },
  upsertRuntimeTurn: { kind: 'write', equality: 'exact', domain: 'core' },
  getRuntimeTurn:    { kind: 'read',  equality: 'exact' },
  // P3 keystone A ("A. Worker-op domain routing"): db-owner-worker op that
  // batch-appends ctm_runtime_events rows (workers/db-owner-worker.js 'appendRuntimeEventsBatch');
  // ctm_runtime_events is telemetry.
  appendRuntimeEventsBatch: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  appendSessionRuntimeShadowObservation: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  appendSessionRuntimeAuthorityObservation: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  upsertSession: { kind: 'write', equality: 'exact', domain: 'core' },
  // Wraps a getDb()-based upsertSession in its own d.transaction() (session-identity is core).
  // Dispatched via runDbMutation — must route to the core worker so the wrapper transaction and
  // upsertSession's write share ONE core.db handle (atomic); rerouting the body alone can't fix
  // it because upsertSession resolves its own handle. Session writes shadow via upsertSession's
  // own PG handler, so no separate handler here (its own body names no table literally).
  createSessionWithStartupTask: { kind: 'write', equality: 'exact', domain: 'core' },
  // P3 keystone A: coalesced agent_sessions file-metadata UPDATE batch (db-owner-worker op
  // 'flushSessionMetadataUpdates', see workers/db-owner-worker.js) — agent_sessions is core.
  flushSessionMetadataUpdates: { kind: 'write', equality: 'exact', domain: 'core', localOnly: true },
  // The JSONL watcher's
  // agent_sessions file-metadata write.
  // It ran on the BASE worker with no domain tag while writing core's agent_sessions through
  // getDomainDb('core'), one op per watcher event — so every write waited on the core writer's
  // lock while occupying the base worker head, and base reads (grants-pending) queued behind it.
  // `domain: 'core'` routes it to the core worker next
  // to flushSessionMetadataUpdates. sqlite-only, not write: agent_sessions file metadata is
  // host-local (there is no PG shadow of file_size/compact_bak_size/modified_at), and a
  // kind:'write' tag would have to be mirrored in lib/db-domains.js CTM_WRITE_OPS — Gate
  // 2c-inventory (tests/domain-tagging-gate.test.js) fails any write+domain entry outside it.
  updateAgentSessionFileMetadata: { kind: 'sqlite-only', equality: 'exact', domain: 'core', localOnly: true, tables: ['agent_sessions'] },
  // P3 keystone A: three composite db-owner-worker ops whose ENTIRE body writes only
  // ctm_sessions/agent_sessions (both core) — see workers/db-owner-worker.js's
  // 'persistRecentSessionIndex' / 'materializeRestoredSessionIndex' /
  // 'persistJsonlReconciliationBatch' cases (each wraps db.upsertSession /
  // db.upsertAgentSessionIdentity calls, plus direct ctm_sessions/agent_sessions
  // statements, in one transaction) — confirmed single-domain, not a CROSS_DOMAIN_OPS
  // saga candidate.
  persistRecentSessionIndex: { kind: 'write', equality: 'exact', domain: 'core' },
  materializeRestoredSessionIndex: { kind: 'write', equality: 'exact', domain: 'core' },
  persistJsonlReconciliationBatch: { kind: 'write', equality: 'exact', domain: 'core' },
  getAllSessionTitles:      { kind: 'read',  equality: 'exact' },
  setSessionTitleStatusNew: { kind: 'write', equality: 'exact', domain: 'core' }, setSessionTitleMirror: { kind: 'write', equality: 'exact', domain: 'core' }, getSessionTitleMirror: { kind: 'read', equality: 'exact' }, applyAgentTitleBackfillRows: { kind: 'write', equality: 'exact', domain: 'core' }, // session-name
  updateSessionTokens: { kind: 'write', equality: 'exact', domain: 'core' },
  getSessionTokens:         { kind: 'read',  equality: 'exact' },
  // Last known physical-footprint sample, persisted at
  // park/shutdown -- same durability tier as the other per-session diagnostic fields
  // above (updateSessionTokens et al.), core domain.
  updateSessionLastFootprint: { kind: 'write', equality: 'exact', domain: 'core' },
  getSessionLastFootprint:    { kind: 'read',  equality: 'exact' },
  insertBenchmarkResult: { kind: 'write', equality: 'exact' },
  getBenchmarkResults:   { kind: 'read',  equality: 'set', idKey: 'id' },
  insertModelEvaluation:      { kind: 'write', equality: 'exact' },
  getModelScorecard:          { kind: 'read',  equality: 'exact' },
  getModelScorecardForTask:   { kind: 'read',  equality: 'exact' },
  getModelScorecardsBatch:    { kind: 'read',  equality: 'exact' },
  getModelEvaluationTimeline: { kind: 'read',  equality: 'set' },
  listModelRoutingPolicyRoutes: { kind: 'read', equality: 'set' },
  hasModelRoutingPolicyRoutes:  { kind: 'read', equality: 'exact' },
  replaceModelRoutingPolicyRoutes: { kind: 'write', equality: 'exact' },
  // The policy row (seeded_at) and the seed transaction are SQLite-only; pg mirrors the routes table.
  seedModelRoutingPolicyRoutes: { kind: 'sqlite-only', equality: 'exact' }, getModelRoutingPolicy: { kind: 'sqlite-only', equality: 'exact' },
  updateModelRoutingPolicy: { kind: 'sqlite-only', equality: 'exact' }, ensureModelRoutingPolicy: { kind: 'sqlite-only', equality: 'exact' },
  recordModelUsage:         { kind: 'write', equality: 'exact' },
  getModelUsageLedgerEntry: { kind: 'read',  equality: 'exact' },
  totalModelUsage:          { kind: 'read',  equality: 'exact' },
  insertQuestion:   { kind: 'write', equality: 'exact' },
  listQuestions:    { kind: 'read',  equality: 'set', idKey: 'id' },
  answerQuestion:   { kind: 'write', equality: 'exact' },
  insertPerson:     { kind: 'write', equality: 'exact' },
  getPerson:        { kind: 'read',  equality: 'exact' },
  updatePerson:     { kind: 'write', equality: 'exact' },
  insertPersona:    { kind: 'write', equality: 'exact' },
  listPersonas:     { kind: 'read',  equality: 'set' },
  updatePersona:       { kind: 'write', equality: 'exact' },
  getPersonaForPerson: { kind: 'read',  equality: 'exact' },
  duplicatePrompt: { kind: 'write', equality: 'exact', domain: 'core' },
  autoTagAllPrompts: { kind: 'write', equality: 'exact', domain: 'core' },
  upsertRuntimeTask: { kind: 'write', equality: 'exact', domain: 'core' },
  getRuntimeTask:   { kind: 'read',  equality: 'exact' },
  enqueueRuntimeWorkItem:     { kind: 'write', equality: 'exact' },
  getRuntimeWorkItem:         { kind: 'read',  equality: 'exact' },
  summarizeRuntimeWorkItems:  { kind: 'read',  equality: 'exact' },
  addSessionDiagnostic: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  // Batch twin + the LIVE session_diagnostics writer (addSessionDiagnostic is unused). Worker-
  // dispatched (server.js coalesce → _runCtmDbWorkerOp), so it needs the telemetry domain tag or
  // keystone A routes it to the base worker whose file no longer holds session_diagnostics post-flip.
  flushSessionDiagnostics: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  listSessionDiagnostics: { kind: 'read', equality: 'set', idKey: 'id' },
  upsertSessionModelPreference: { kind: 'write', equality: 'exact', domain: 'core' },
  upsertSessionSmartRoutingPreference: { kind: 'write', equality: 'exact', domain: 'core' },
  getSessionModelPreference: { kind: 'read', equality: 'exact' },
  clearSessionModelPreference: { kind: 'write', equality: 'exact', domain: 'core' },
  upsertSessionSurfacePreference: { kind: 'write', equality: 'exact', domain: 'core' },
  getSessionSurfacePreference: { kind: 'read', equality: 'exact' },
  clearSessionSurfacePreference: { kind: 'write', equality: 'exact', domain: 'core' },
  upsertSmartRoutingSummary: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  getSmartRoutingSummary: { kind: 'read', equality: 'exact' },
  listSmartRoutingSummaries: { kind: 'read', equality: 'set', idKey: 'ctm_session_id' },
  getSmartRoutingSummaryRefreshInput: { kind: 'read', equality: 'exact' },
  // These inspect or rewrite the local install's sync/workspace control plane.
  // Mirroring them would recursively treat replication bookkeeping as app data.
  getHostedSyncSchemaStatus: { kind: 'sqlite-only', equality: 'exact' },
  listHostedWorkspaceBindings: { kind: 'sqlite-only', equality: 'set', idKey: 'logical_id' },
  upsertHostedWorkspaceBinding: { kind: 'write', equality: 'exact', domain: 'core' },
  // The hub
  // machine-registry writes. Single-table (`machines`, classified 'core' in
  // packages/ctm/lib/db-domain-tables.js) — hence the explicit `tables` list Gate 2i
  // checks against the tag, and the domain tag itself, which is what keeps these off the base
  // (firehose) writer behind conversation import once the domain split is on.
  upsertMachineRow: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machines'] },
  recordMachineProbe: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machines'] },
  deleteMachineRow: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machines'] },
  // The
  // host-sample pair. `recordHostSample` is one INSERT OR REPLACE plus the 24 h DELETE in a single
  // transaction, single-table (`host_samples`, classified 'core' in
  // packages/ctm/lib/db-domain-tables.js) — so the explicit `tables` list Gate 2i checks
  // against the tag is exact, and Gate 2g finds the routing declaration the action needs.
  recordHostSample: { kind: 'write', equality: 'exact', domain: 'core', tables: ['host_samples'] },
  // The bounded read beside it (oldest first, `sinceMs`/`limit`). `set` equality, keyed on `at`
  // — the same shape as listSyncOutbox below.
  listHostSamples: { kind: 'read', equality: 'set', idKey: 'at' },
  // The machine-owned settings write (single row, single table `machine_self`), the roster
  // replacement (single table `machines`, one transaction) and the leave() sweep (`machines`).
  // Both tables are classified 'core' in packages/ctm/lib/db-domain-tables.js.
  setMachineSelf: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machine_self'] },
  replaceRosterMachines: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machines'] },
  deleteAllMachineRows: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machines'] },
  // The
  // pairing-offer trio — mint one offer, mark exactly one redeemed (single-use), and the burn
  // that flips every live offer at once. Single-table (`machine_pairing_offers`, classified 'core' in
  // packages/ctm/lib/db-domain-tables.js), so Gate 2i's `tables` list is exact. The bounded
  // read beside them (`listLivePairingOffers`, unspent+unexpired as of `at`) is `set` equality keyed
  // on `id`, the same shape as listHostSamples above.
  insertPairingOffer: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machine_pairing_offers'] },
  markPairingOfferRedeemed: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machine_pairing_offers'] },
  burnLivePairingOffers: { kind: 'write', equality: 'exact', domain: 'core', tables: ['machine_pairing_offers'] },
  listLivePairingOffers: { kind: 'read', equality: 'set', idKey: 'id' },
  seedHostedWorkspaceBindings: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['workspace_bindings'] },
  updateStartupTaskWorkspaceMapping: { kind: 'write', equality: 'exact', domain: 'core' },
  repointStartupTaskWorkspace: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['startup_tasks', 'sync_outbox', 'synced_entities'] },
  enqueueSyncOutbox: { kind: 'write', equality: 'exact', domain: 'core' },
  listSyncOutbox: { kind: 'read', equality: 'set', idKey: 'seq' },
  markSyncOutboxDeliveredThrough: { kind: 'write', equality: 'exact', domain: 'core' }, recordSyncOutboxServed: { kind: 'write', equality: 'exact', domain: 'core' },
  applySyncEntries: { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core' },
  reviveStartupTask: { kind: 'write', equality: 'exact', domain: 'core' },
  insertShadowResult:       { kind: 'write', equality: 'exact' },
  updateShadowResultEval:   { kind: 'write', equality: 'exact' },
  getShadowResultById:      { kind: 'read',  equality: 'exact' },
  getModelWinRates:         { kind: 'read',  equality: 'set' },
  getModelWinRatesForModel: { kind: 'read',  equality: 'set' },
  getBestWorstExamples:     { kind: 'read',  equality: 'exact' },
  upsertSkillUsage: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  listSkillUsage:   { kind: 'read',  equality: 'set', idKey: 'id' },
  insertSkill:          { kind: 'write', equality: 'exact' },
  getSkill:             { kind: 'read',  equality: 'exact' },
  insertSkillExecution: { kind: 'write', equality: 'exact' },
  listSkillExecutions:  { kind: 'read',  equality: 'set', idKey: 'id' },
  deleteSkill:          { kind: 'write', equality: 'exact' },
  setSlackDmAlias:  { kind: 'write', equality: 'exact' },
  getSlackDmChannelForUser: { kind: 'read', equality: 'exact' },
  addStartupTask: { kind: 'write', equality: 'exact', domain: 'core' },
  // Sibling startup_tasks writer (attention-dismiss marker), dispatched via the generic
  // runDbMutation path — resolveDomain unwraps payload.action, so it needs this core tag or
  // keystone A routes it to the base worker whose file no longer holds startup_tasks post-flip.
  markStartupTaskUserPromptInput: { kind: 'write', equality: 'exact', domain: 'core' },
  updateStartupTaskLabel: { kind: 'write', equality: 'exact', domain: 'core' },
  updateStartupTaskMcpProfile: { kind: 'write', equality: 'exact', domain: 'core' },
  updateStartupTaskBranch: { kind: 'write', equality: 'exact', domain: 'core' },
  updateStartupTaskCwd: { kind: 'write', equality: 'exact', domain: 'core' },
  updateStartupTaskAgentSession: { kind: 'write', equality: 'exact', domain: 'core' },
  removeStartupTask: { kind: 'write', equality: 'exact', domain: 'core' },
  markStartupTaskExited: { kind: 'write', equality: 'exact', domain: 'core' },
  heartbeatStartupTasks: { kind: 'write', equality: 'exact', domain: 'core' },
  clearStartupTasks: { kind: 'write', equality: 'exact', domain: 'core' },
  getStartupTask:               { kind: 'read',  equality: 'exact' },
  listStartupTasks:             { kind: 'read',  equality: 'set', idKey: 'ctm_session_id' },
  // The `briefing_items` ops (insertBriefingItem,
  // getBriefingItem, updateBriefingItem, findBriefingItemByTitle,
  // listOpenBriefingItems) are gone with the table (brain migration 97).
  insertChatMessage:     { kind: 'write', equality: 'exact' },
  insertChatMessagePart: { kind: 'write', equality: 'exact' },
  listChatMessages:      { kind: 'read',  equality: 'set', idKey: 'id' },
  listChatMessageParts:  { kind: 'read',  equality: 'set', idKey: 'id' },
  clearChatSession:      { kind: 'write', equality: 'exact' },
  // The chat thread record (brain/chat-thread-store.js,
  // migration 95). `chat_threads` has no PG mirror yet, so these are ordinary
  // metadata rows: the two route transitions write one row each, `listChatThreads`
  // is a bounded page keyed by id.
  ensureChatThread: { kind: 'write', equality: 'exact' },
  createChatThread: { kind: 'write', equality: 'exact' },
  updateChatThread: { kind: 'write', equality: 'exact' },
  listChatThreads:  { kind: 'read',  equality: 'set', idKey: 'id' },
  // The memory surface (brain/memory-surface-store.js) —
  // GET /memory/timeline plus GET|POST /memory/conflicts. The two reads are
  // bounded, id-keyed pages (the store clamps them); `resolveMemoryConflicts` is
  // one write op over rows that are already mirrored (`knowledge`,
  // `pending_questions`), committed once per page of 500 ids.
  getMemoryTimeline:      { kind: 'read',  equality: 'set', idKey: 'id' },
  listMemoryConflicts:    { kind: 'read',  equality: 'set', idKey: 'id' },
  // The System surface's MCP tool-usage read
  // (brain/mcp-usage-store.js) — GET /api/memda/mcp/usage. One grouped page over
  // `mcp_tool_usage` for a ≤90-day window: one row per distinct tool name, keyed by it.
  getMcpToolUsage:        { kind: 'read',  equality: 'set', idKey: 'tool' },
  resolveMemoryConflicts: { kind: 'write', equality: 'exact' },
  updateHarvestState: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  getHarvestState:    { kind: 'read',  equality: 'exact' },
  setModelDefault:   { kind: 'write', equality: 'exact' },
  getModelDefault:   { kind: 'read',  equality: 'exact' },
  listModelDefaults: { kind: 'read',  equality: 'set', idKey: 'task_type' },
  upsertModelTaskScore:    { kind: 'write', equality: 'exact' },
  getModelTaskScores:      { kind: 'read',  equality: 'set', idKey: 'id' },
  getPromotionCandidates:  { kind: 'read',  equality: 'set', idKey: 'id' },
  getPromotionActivityLog: { kind: 'read',  equality: 'set', idKey: 'id' },
  insertTrainingRun: { kind: 'write', equality: 'exact' },
  updateTrainingRun: { kind: 'write', equality: 'exact' },
  getTrainingRuns:   { kind: 'read',  equality: 'set', idKey: 'id' },
  addSessionToWorkspace: { kind: 'write', equality: 'exact', domain: 'core' },
  removeSessionFromWorkspace: { kind: 'write', equality: 'exact', domain: 'core' },
  getWorkspaceSessions:       { kind: 'read',  equality: 'exact' },
  getSessionWorkspace:        { kind: 'read',  equality: 'exact' },
  beginSessionWorkspaceEpoch: { kind: 'write', equality: 'exact', domain: 'core' },
  applySessionWorkspaceActivity: { kind: 'write', equality: 'exact', domain: 'core' },
  readSessionWorkspaceTracking: { kind: 'read', equality: 'exact', domain: 'core' },
  insertMemory:     { kind: 'write', equality: 'exact' },
  touchMemory:      { kind: 'write', equality: 'exact' },
  touchMemories:    { kind: 'write', equality: 'exact' },
  decayImportance:  { kind: 'write', equality: 'exact' },
  deleteMemory:     { kind: 'write', equality: 'exact' },
  getSchemaVersion: { kind: 'read',  equality: 'exact' },
  getSkillByName:       { kind: 'read',  equality: 'exact' },
  updateSkill:          { kind: 'write', equality: 'exact' },
  updateSkillStats:     { kind: 'write', equality: 'exact' },
  getSession:        { kind: 'read',  equality: 'exact' },
  expireSessions:    { kind: 'write', equality: 'exact' },
  getAgentSession:                    { kind: 'read',  equality: 'exact' },
  getSessionIdentity:                 { kind: 'read',  equality: 'exact' },
  listSessionLinkedRefs:              { kind: 'read',  equality: 'exact' },
  setSessionStar: { kind: 'write', equality: 'exact', domain: 'core' },
  getStarredSessionIds:               { kind: 'read',  equality: 'set' },
  getSessionTitleNew:                 { kind: 'read',  equality: 'exact' },
  getSessionTitlesByIds:              { kind: 'read',  equality: 'set', idKey: 'id' },
  updateCodingSessionModel: { kind: 'write', equality: 'exact', domain: 'core' },
  listProviderChildAgentOwnerMappings: { kind: 'read', equality: 'set' },
  getForkForDesktopUuid:              { kind: 'read',  equality: 'exact' },
  listDesktopForks:                   { kind: 'read',  equality: 'set' },
  // CROSS-DOMAIN deletes across core (startup_tasks,
  // prompt_queues, ctm_sessions+cascade), firehose (session_message_rows+fts,
  // session_messages, transcript_events, cursors, files), telemetry (session_analyses,
  // runtime_tasks) in one d.transaction(). Domain below = primary table (ctm_sessions).
  // CROSS-DOMAIN: firehose, telemetry
  deleteCtmSession: { kind: 'write', equality: 'set', domain: 'core' },
  deleteAgentSessionForCtm: { kind: 'write', equality: 'exact', domain: 'core' },
  deleteAgentSessionIdentity: { kind: 'write', equality: 'exact', domain: 'core' },
  // reapGhostSessions is classified ONCE, in the special-cases section near the top
  // (requiresPg: true). A duplicate plain entry here used to silently override it
  // (later key wins) and dropped full-shadow coverage for the op.
  insertEntity:     { kind: 'write', equality: 'exact' },
  getEntity:        { kind: 'read',  equality: 'exact' },
  getEntityGraph:   { kind: 'read',  equality: 'exact' },
  findEntity:       { kind: 'read',  equality: 'exact' },
  findEntityFuzzy:  { kind: 'read',  equality: 'exact' },
  mergeEntities:    { kind: 'write', equality: 'exact' },
  replaceInsightGroups: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  listInsightGroups: { kind: 'read', equality: 'set', idKey: 'id' },
  replaceInsightSkills: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  listInsightSkills: { kind: 'read', equality: 'set', idKey: 'id' },
  replaceInsightRecommendations: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  listInsightRecommendations: { kind: 'read', equality: 'set', idKey: 'id' },
  upsertModelProvider:              { kind: 'write', equality: 'exact' },
  getModelProvider:                 { kind: 'read',  equality: 'exact' },
  getModelProviderWithKey:          { kind: 'read',  equality: 'exact' },
  listModelProviders:               { kind: 'read',  equality: 'set', idKey: 'id' },
  listEnabledProviders:             { kind: 'read',  equality: 'set', idKey: 'id' },
  getProviderByType:                { kind: 'read',  equality: 'exact' },
  getPreferredModelProviderForType: { kind: 'read',  equality: 'exact' },
  setProviderAuthMethod:            { kind: 'write', equality: 'exact' },
  getProviderAuthMethod:            { kind: 'read',  equality: 'exact' },
  enableModelProviderByType:        { kind: 'write', equality: 'exact' },
  disableModelProviderByType:       { kind: 'write', equality: 'exact' },
  deleteModelProvider:              { kind: 'write', equality: 'exact' },
  upsertModelFacts:                 { kind: 'write', equality: 'exact' },
  getModelFacts:                    { kind: 'read',  equality: 'exact' },
  listModelFacts:                   { kind: 'read',  equality: 'set', idKey: 'model_id' },
  countModelFacts:                  { kind: 'read',  equality: 'exact' },
  upsertModelRegistryEntry:         { kind: 'write', equality: 'exact' },
  clearModelRegistryOverrides:      { kind: 'write', equality: 'exact' },
  getModelRegistryEntry:            { kind: 'read',  equality: 'exact' },
  countModelRegistry:               { kind: 'read',  equality: 'exact' },
  listModelsByProvider:             { kind: 'read',  equality: 'set', idKey: 'id' },
  listModelRegistryPage:            { kind: 'read',  equality: 'set', idKey: 'id' },
  listModelRegistryByIds:           { kind: 'read',  equality: 'set', idKey: 'id' },
  listModelFactsPage:               { kind: 'read',  equality: 'set', idKey: 'model_id' },
  listModelRegistryFallbackSummary: { kind: 'read',  equality: 'set', idKey: 'provider_id' },
  listModelCountsByProvider:        { kind: 'read',  equality: 'set', idKey: 'provider_id' },
  listAllModels:                    { kind: 'read',  equality: 'set', idKey: 'id' },
  deleteModelRegistryEntry:         { kind: 'write', equality: 'exact' },
  deleteModelRegistryByProvider:    { kind: 'write', equality: 'exact' },
  isReadOnly:                       { kind: 'read',  equality: 'exact' },
  // scrollback_log was dropped in schema v10 (db.js ~4818) — this is a permanent
  // no-op kept for db-owner queue op registry + test compatibility. domain below
  // is nominal (matches scrollback_identity, its sibling core table) since there
  // is no live table to classify.
  appendScrollbackBatch: { kind: 'write', equality: 'exact', domain: 'core' },
  getNextScrollbackSeq:  { kind: 'read',  equality: 'exact' },
  loadScrollback:        { kind: 'read',  equality: 'set', idKey: 'chunk_seq' },
  // scrollback_log was dropped in schema v10 (db.js ~4818) — permanent no-op, see
  // appendScrollbackBatch above. Domain is nominal.
  clearScrollback: { kind: 'write', equality: 'exact', domain: 'core' },
  getScrollbackIdentity: { kind: 'read',  equality: 'exact' },
  setScrollbackIdentity: { kind: 'write', equality: 'exact', domain: 'core' },
  clearScrollbackIdentities: { kind: 'write', equality: 'exact', domain: 'core' },
  upsertSessionAnalysis: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  getSessionAnalysis:      { kind: 'read',  equality: 'exact' },
  getAllSessionAnalyses:   { kind: 'read',  equality: 'set', idKey: 'ctm_session_id' },
  getSessionAnalysisCount: { kind: 'read',  equality: 'exact' },
  deleteSessionAnalysis: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  deleteStaleAnalyses: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  upsertAnalysisFts: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  ftsSearchAnalyses:       { kind: 'read',  equality: 'rank', idKey: 'ctm_session_id' },
  startAnalysisRun: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  completeAnalysisRun: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  getLastAnalysisRun:      { kind: 'read',  equality: 'exact' },
  getSessionRowConversation: { kind: 'read', equality: 'exact', requiresPg: true },
  // P3 read-pool domain tagging: db.js's getSessionRowMetadata (_getSessionConversationFromCanonicalRows
  // without includeMessages) and the read-pool worker's identically-named op (via
  // session-messages-page.js's getCanonicalConversationMeta) both touch only
  // agent_sessions LEFT JOIN ctm_sessions — core, core. Parity by construction (same
  // shared SQL shape); domain is read by resolveDomain() for the read-pool dispatch path
  // only, not the requiresPg shadow/parity classification above.
  getSessionRowMetadata: { kind: 'read', equality: 'exact', requiresPg: true, domain: 'core' },
  getSessionMessagesArray: { kind: 'read', equality: 'exact', requiresPg: true },
  replaceSessionMessages: { kind: 'write', equality: 'exact', domain: 'firehose' },
  ftsSearchMessages:       { kind: 'read',  equality: 'rank', idKey: 'session_id' },
  updateSessionModel: { kind: 'write', equality: 'exact', domain: 'core' },
  // P3 keystone A ("A. Worker-op domain routing"): a db-owner-worker-dispatched READ (runs inside the
  // exclusive-writer worker, not the read-pool) still needs FILE routing once its domain
  // has flipped, even though read-domain PG-parity tagging is out of scope (see resolveDomain()
  // in packages/ctm/lib/dal.js) — `domain` here is consumed only by that worker-routing
  // path, not by the shadow/parity 'kind' classification above.
  batchRestoreIdentities:   { kind: 'read',  equality: 'exact', domain: 'core' },
  detachPromotedProviderChildSessions: { kind: 'write', equality: 'exact', domain: 'core' },
  replaceSessionMessageRows:    { kind: 'write', equality: 'exact' },
  appendSessionMessageRows:     { kind: 'write', equality: 'exact' },
  appendSingleSessionMessageRow: { kind: 'write', equality: 'exact' },
  appendSessionMessageRowsChunk: { kind: 'write', equality: 'exact' },
  countSessionMessageRows:      { kind: 'read',  equality: 'exact' },
  sessionContentRowsAvailable:  { kind: 'read',  equality: 'exact' },
  sessionRowsBackfillPending:   { kind: 'read',  equality: 'exact' },
  getSessionMessageRowsDensity: { kind: 'read',  equality: 'exact', requiresPg: true },
  getSessionMessagesTurnPage:   { kind: 'read',  equality: 'exact' },
  loadRecoverableDeferredQueues: { kind: 'read', equality: 'set', idKey: 'sessionId', requiresPg: true },
  getApprovalDecisionsByIds: { kind: 'read', equality: 'set', idKey: 'id', requiresPg: true },
  getSkillExecution: { kind: 'read', equality: 'exact', requiresPg: true },
  // Existing kind:'maintenance' preserved (constant no-op / operator-gated DDL); pinned to
  // the base worker — runContentRowsBackfillSweep writes nothing, and retireLegacyStores DROPs
  // session_messages(+fts), which are firehose (the base file).
  runContentRowsBackfillSweep:  { kind: 'maintenance', equality: 'exact', writer: 'base' },
  retireLegacyStores:           { kind: 'maintenance', equality: 'exact', domain: 'firehose', tables: ['session_messages', 'session_messages_fts'] },
  runSessionConversationsRetirementMigration: { kind: 'maintenance', equality: 'exact' },
  classifyDomain:               { kind: 'sqlite-only', equality: 'exact' },
  runDbOwnerMutationAction:      { kind: 'sqlite-only', equality: 'exact' },
  // installMainThreadMutationBridge is deliberately NOT in OP_META (it is a bridge
  // installer, not a storage operation — see storage-compare.test.js). A branch merge
  // re-added it here after it was removed; keep it out.
  seedRowCursorRegistry:         { kind: 'sqlite-only', equality: 'exact' },
  // -------------------------------------------------------------------------
  // P3 read-pool domain tagging (the follow-up to the read-pool routing
  // mechanism — server.js's _domainRouteReadPayload,
  // applied at BOTH _runReadPoolOp and _offthreadRead). These op names are the
  // lib/read-pool-op-registry.js READ_POOL_OP_DECLARATIONS keys dispatched inside
  // workers/read-pool-worker.js's switch — not db.js function names (same pattern
  // keystone A already used for db-owner-worker op names like
  // appendRuntimeEventsBatch/flushSessionMetadataUpdates above). `domain` here is
  // consumed ONLY by dal.resolveDomain() for read-pool dispatch routing — these are
  // NOT added to lib/db-domains.js CTM_WRITE_OPS (Gate 2c only enforces write ops;
  // it does not restrict which reads may carry a domain tag).
  //
  // Each op below was audited by reading its handler's SQL (workers/read-pool-worker.js)
  // through to every helper module it calls, and tagged ONLY when every table it can
  // touch (across all payload branches) is in exactly one domain AND that domain
  // physically extracts (core/telemetry — firehose is correctly left untagged: it
  // never moves, so base is always correct; a handful of core-only ops also mix in
  // the base-resident `settings` table and are deliberately left untagged too).
  // kind: 'read' throughout — these do not participate in Stage 1's PG shadow/parity
  // 'kind' classification (none of them carry requiresPg).
  getAllSessionsData: { kind: 'read', equality: 'exact', domain: 'core' }, // lib/all-sessions-query.js: ctm_sessions + agent_sessions
  resolveSessionFiles: { kind: 'read', equality: 'exact', domain: 'core' }, // lib/session-file-resolver.js: ctm_sessions/agent_sessions/startup_tasks/sessions
  resolveHeartbeatTokenPaths: { kind: 'read', equality: 'exact', domain: 'core' }, // delegates to resolveSessionFiles per item
  loadBroadcastPayloadRows: { kind: 'read', equality: 'exact', domain: 'core' }, // lib/broadcast-payload-query.js: agent_sessions + session_surface_preferences
  searchSessionConversations: { kind: 'read', equality: 'exact', domain: 'core' }, // worker hardcodes countsFromRows:false -> agent_sessions LEFT JOIN ctm_sessions only, no firehose join
  ghostReaperCandidates: { kind: 'read', equality: 'exact', domain: 'core' }, // lib/ghost-reaper-query.js: sessions (legacy) + agent_sessions
  promptDomainStats: { kind: 'read', equality: 'exact', domain: 'core' }, // lib/prompt-stats-query.js queryPromptDomainStats: prompts only
  readRuntimeInputEnvelope: { kind: 'read', equality: 'exact', domain: 'core' }, // ctm_runtime_input_envelopes only
  findRuntimeInputEnvelope: { kind: 'read', equality: 'exact', domain: 'core' }, // ctm_runtime_input_envelopes only
  readLaunchMetadata: { kind: 'read', equality: 'exact', domain: 'core' }, // ctm_sessions + agent_sessions + session_model_preferences
  readSessionOwnership: { kind: 'read', equality: 'exact', domain: 'core' }, // ctm_sessions + agent_sessions (alias lookup)
  // baseResident: true — ctm_device_tokens/ctm_device_claims/ctm_webauthn_*/ctm_auth_audit/
  // ctm_pairing_requests/ctm_step_up_sessions are tagged domain:'core' for classification
  // (lib/db-domains.js TABLE_DOMAINS) but are ALSO in BASE_RESIDENT_TABLES — they never
  // physically extract to core.db even once 'core' has flipped (same exemption dbFor()
  // applies on the write side). Without this flag, dal.js's flip-aware read routing
  // (resolveFlipAwareReadDbPath) rewrites payload.dbPath to core.db post-flip, and the
  // read-pool worker's readonly connection then throws "no such table: ctm_device_claims"
  // — reachable on the live flipped primary, not just tests. See resolveDomain()'s
  // baseResident handling in lib/dal.js.
  readRemoteSecuritySummary: { kind: 'read', equality: 'exact', domain: 'core', baseResident: true }, // ctm_device_tokens only
  readMobileAuthStore: { kind: 'read', equality: 'exact', domain: 'core', baseResident: true }, // lib/mobile-auth-store.js: ctm_step_up_sessions/ctm_device_tokens/ctm_device_claims/ctm_webauthn_*/ctm_auth_audit/ctm_pairing_requests — all in the core mobile-auth cluster regardless of payload.method
  loadAgentSessionsCompact: { kind: 'read', equality: 'exact', domain: 'core' }, // agent_sessions only
  getSessionIdentitiesCompact: { kind: 'read', equality: 'exact', domain: 'core' }, // ctm_sessions + agent_sessions + scrollback_identity
  titleCandidates: { kind: 'read', equality: 'exact', domain: 'core' }, // agent_sessions LEFT JOIN ctm_sessions only (the auto-title candidate read)
  auditRelink: { kind: 'read', equality: 'exact', domain: 'core' }, // lib/relink-audit.js: agent_sessions + startup_tasks only
  getHostedRuntimeStorageContext: { kind: 'read', equality: 'exact', domain: 'core' }, // lib/hosted-sync-read.js: workspace_bindings + sync_outbox/sync_hwm/sync_peer_conflicts
  // -------------------------------------------------------------------------
  // The
  // db-owner mutation actions that had no OP_META routing row at all. Every one is
  // a member of db.js's DB_OWNER_MUTATION_ACTIONS and was therefore dispatched to
  // the BASE worker by default (lib/dal.js resolveDomain -> null), i.e. behind the
  // conversation import that saturates the base writer. `writer: 'base'` is the new
  // optional key: an
  // explicit pin for an entry that is deliberately NOT being re-routed, so the
  // routing gate (tests/domain-tagging-gate.test.js Gate 2g) can tell "pinned on
  // purpose" from "forgotten". resolveDomain() ignores it (returns null -> base),
  // so a pin changes no behaviour. `tables` lists the tables the op writes, so Gate
  // 2i can prove a domain tag matches what the op actually touches.
  //
  // New entries keep the conservative default kind ('write' + 'exact'), matching
  // what an absent OP_META row already implied, so the only behaviour change is
  // routing. Entries listed here as 'sqlite-only'/'maintenance' match the
  // neighbouring entries of the same family (host-local control plane, snapshots,
  // integrity probes) or the shared API spec — see each comment.
  // -------------------------------------------------------------------------
  // --- telemetry (observational; must add zero contention to core/firehose) ---
  // Review-repo bookkeeping (db.js:745 createReviewReposStore -> lib/storage/review-repos-store.js)
  // writes review_repos, which TABLE_DOMAINS classifies telemetry.
  upsertReviewRepo: { kind: 'write', equality: 'exact', domain: 'telemetry', tables: ['review_repos'] },
  updateReviewRepoStatus: { kind: 'write', equality: 'exact', domain: 'telemetry', tables: ['review_repos'] },
  deleteReviewRepo: { kind: 'write', equality: 'exact', domain: 'telemetry', tables: ['review_repos'] },
  // Runtime-events log. Its batch sibling appendRuntimeEventsBatch is already telemetry-tagged
  // (lib/db-domains.js:240 classifies ctm_runtime_events telemetry); the single-row entry was
  // simply missed.
  appendRuntimeEvent: { kind: 'write', equality: 'exact', domain: 'telemetry', tables: ['ctm_runtime_events'] },
  // Approval-learning observations/warnings: batch/prune siblings are telemetry-tagged already.
  addApprovalObservation: { kind: 'write', equality: 'exact', domain: 'telemetry', tables: ['approval_observations'] },
  saveApprovalAiRefinementWarning: { kind: 'write', equality: 'exact', domain: 'telemetry', tables: ['approval_ai_refinement_warnings'] },
  // FTS backfill writes session_analyses_fts, co-located with session_analyses (telemetry).
  backfillFts: { kind: 'write', equality: 'exact', domain: 'telemetry', tables: ['session_analyses_fts'] },
  // --- firehose (the base/task-manager.db file; never extracts, so this is bookkeeping) ---
  commitConversationDelta: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_projection_state', 'conversation_update_outbox', 'conversation_reindex_debt', 'conversation_reindex_plan', 'conversation_source_manifest', 'conversation_projection_staging', 'conversation_sources'] },
  enrollConversationSource: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_sources', 'conversation_source_members', 'conversation_source_manifest', 'conversation_source_debt', 'conversation_migration_state', 'conversation_content_generations', 'conversation_projection_staging', 'conversation_import_audit_state', 'conversation_artifact_provenance'] },
  // Migration-ladder op: schema-source, not a CRUD reroute target.
  // 'maintenance' matches the neighbouring migration entries (retireLegacyStores, runSessionConversationsRetirementMigration).
  runConversationSourceMigration: { kind: 'maintenance', equality: 'exact', domain: 'firehose', tables: ['conversation_migration_state', 'conversation_source_manifest', 'conversation_projection_state', 'conversation_update_outbox'] },
  markConversationUpdatePublished: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_update_outbox'] },
  markConversationUpdateUnresolvable: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_update_outbox'] },
  redriveConversationSourceDebt: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_source_debt', 'conversation_sources'] },
  recordResumeLineage: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['session_resume_lineage'] },
  // Change feed: the ACK is a write on the firehose file (db.js:19895).
  ackConversationChanges: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_projection_outbox_v2', 'conversation_projection_deletes_v2'] },
  conversationSyncVector: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_item_clock', 'conversation_vv', 'conversation_local_seq'] },
  conversationSyncChanges: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_item_clock', 'conversation_vv', 'conversation_local_seq'] },
  conversationSyncApply: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_text_items_v2', 'conversation_item_placement_v2', 'conversation_item_clock', 'conversation_vv'] },
  // --- core (session identity, user content, runtime control state; latency-critical) ---
  updateRuntimeInputEnvelope: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_runtime_input_envelopes'] },
  upsertRuntimeRouteSnapshot: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_runtime_route_snapshots'] },
  upsertRuntimeApproval: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_runtime_approvals'] },
  resolveRuntimeApproval: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_runtime_approvals'] },
  updateRuntimeTask: { kind: 'write', equality: 'exact', domain: 'core', tables: ['runtime_tasks'] },
  completeRuntimeTasksForTurn: { kind: 'write', equality: 'exact', domain: 'core', tables: ['runtime_tasks'] },
  deleteRuntimeTasksForSession: { kind: 'write', equality: 'exact', domain: 'core', tables: ['runtime_tasks'] },
  createGroupFromPrompts: { kind: 'write', equality: 'exact', domain: 'core', tables: ['prompts', 'prompt_versions', 'prompts_fts', 'sync_outbox'] },
  saveImageDecoupled: { kind: 'write', equality: 'exact', domain: 'core', tables: ['images'] },
  applyMediaJournalEntry: { kind: 'write', equality: 'exact', domain: 'core', tables: ['media_upload_requests', 'images', 'terminal_draft_images', 'terminal_draft_image_revisions', 'terminal_draft_request_cancellations', 'terminal_draft_delivery_ledger', 'media_journal_applied'] },
  // Terminal-draft family: the rest of the lifecycle (create/apply/state/reconcile/prune above)
  // is already sqlite-only + domain:'core'. These three were simply omitted.
  ...require('./terminal-draft-delivery-contract'),
  // Read-only core (symlinks + a manifest JSON on disk; no DB write). Tagged so it runs behind
  // core writes rather than firehose work — same shape as listTerminalDraftImages above.
  recordSessionImageRefs: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['images', 'terminal_draft_images', 'terminal_draft_image_revisions'] },
  projectSessionMetadata: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_sessions', 'agent_sessions'] },
  setSessionTitle: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_sessions', 'agent_sessions'] },
  setSessionTitleNew: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_sessions', 'agent_sessions'] },
  setSessionTitleAiState: { kind: 'write', equality: 'exact', domain: 'core', tables: ['ctm_sessions'] }, // The AI-title checkpoint/backoff bookkeeping write
  saveQueue: { kind: 'write', equality: 'exact', domain: 'core', tables: ['prompt_queues'] },
  deleteQueueDb: { kind: 'write', equality: 'exact', domain: 'core', tables: ['prompt_queues'] },
  pruneSyncOutbox: { kind: 'write', equality: 'exact', domain: 'core', tables: ['sync_outbox', 'sync_applied', 'sync_peer_conflicts', 'sync_outbox_peer_hwm', 'sync_hwm'] },
  // The bounded outbox DRAIN batch — one short owner call, PK-range delete on sync_outbox alone
  // (the table set pruneSyncOutbox's own drain used to touch). Split out of pruneSyncOutbox so the drain
  // rides its own owner mutation instead of one long call.
  drainSyncOutboxBatch: { kind: 'write', equality: 'exact', domain: 'core', tables: ['sync_outbox'] },
  // The population-history journal's bounded COMPACTION batch — one short owner call that scans
  // one descending source_seq window and deletes the superseded rows it found (the rule), on the
  // core domain. Its own owner mutation so the writer is released between batches, the same split
  // drainSyncOutboxBatch above gives the outbox.
  compactPopulationHistoryBatch: { kind: 'write', equality: 'exact', domain: 'core', tables: ['population_history_entries', 'population_history_fanout'] },
  recordSyncPeerConflict: { kind: 'write', equality: 'exact', domain: 'core', tables: ['sync_peer_conflicts'] },
  updateStartupTaskTitle: { kind: 'write', equality: 'exact', domain: 'core', tables: ['startup_tasks', 'sync_outbox', 'synced_entities'] },
  updateStartupTaskClaudeSession: { kind: 'write', equality: 'exact', domain: 'core', tables: ['startup_tasks', 'sync_outbox', 'synced_entities'] },
  updateStartupTaskAttentionDismissal: { kind: 'write', equality: 'exact', domain: 'core', tables: ['startup_tasks', 'sync_outbox', 'synced_entities'] },
  updateStartupTaskLifecycle: { kind: 'write', equality: 'exact', domain: 'core', tables: ['startup_tasks', 'sync_outbox', 'synced_entities'] },
  markStartupTaskParked: { kind: 'write', equality: 'exact', domain: 'core', tables: ['startup_tasks', 'sync_outbox', 'synced_entities'] },
  // clearScrollback's legacy scrollback_log table is not in TABLE_DOMAINS (dropped by v10), so only
  // the live scrollback_identity table is listed.
  prepareScrollbackForSession: { kind: 'write', equality: 'exact', domain: 'core', tables: ['scrollback_identity'] },
  upsertAgentSessionIdentity: { kind: 'write', equality: 'exact', domain: 'core', tables: ['agent_sessions'] },
  repairCodexRolloutAgentIdentities: { kind: 'write', equality: 'exact', domain: 'core', tables: ['agent_sessions', 'ctm_sessions'] },
  cleanupOrphanScrollbackIdentities: { kind: 'write', equality: 'exact', domain: 'core', tables: ['scrollback_identity', 'startup_tasks'] },
  // --- writer:'base' pins (deliberately NOT re-routed; behaviour unchanged) ---
  // NOT in the action table, added because the routing gate (which is derived from the ACTION
  // REGISTRY, not from a hand-list) sees them: a hand count found 205 actions / 74 untagged
  // at authoring time, but db.js's map holds 219 today. These are the 13 legacy
  // usage-accounting bindings (lib/usage-accounting-store.js, spread into the map at
  // db.js:19665) plus commitConversationSummaryRepair and getMemdaSubmitOrderMigrationStatus.
  // The usage-accounting write path is the one fixed by MOVING it to its own file
  // (usage.db / workers/usage-ledger-worker.js — recordPricedUsageObservations),
  // not by tagging, so these are pinned (no routing change) rather than re-routed here.
  // Ditto the two conversation helpers below, which already run on the base/firehose worker.
  recordUsageObservations: { kind: 'write', equality: 'exact', writer: 'base' },
  recordPricedUsageObservations: { kind: 'write', equality: 'exact', writer: 'base' },
  ensureUsageSchema: { kind: 'write', equality: 'exact', writer: 'base' },
  purgeUsageAccounting: { kind: 'write', equality: 'exact', writer: 'base' },
  saveUsageTariffSnapshot: { kind: 'write', equality: 'exact', writer: 'base' },
  saveUsageBudgetTarget: { kind: 'write', equality: 'exact', writer: 'base' },
  saveUsageBillingReport: { kind: 'write', equality: 'exact', writer: 'base' },
  createUsageExportSnapshot: { kind: 'write', equality: 'exact', writer: 'base' },
  beginUsageBackfill: { kind: 'write', equality: 'exact', writer: 'base' },
  appendUsageBackfill: { kind: 'write', equality: 'exact', writer: 'base' },
  setUsageBackfillState: { kind: 'write', equality: 'exact', writer: 'base' },
  purgeUsageReporting: { kind: 'write', equality: 'exact', writer: 'base' },
  pruneUsageReporting: { kind: 'write', equality: 'exact', writer: 'base' },
  // Writes/reads the conversation-store tables (conversation_text_items_v2 etc.), i.e. firehose —
  // the base file. Listing them makes the firehose claim checkable. kind:'write' matches the
  // generic runDbMutation default it had before (no entry); the op rewrites conversation rows.
  commitConversationSummaryRepair: { kind: 'write', equality: 'exact', domain: 'firehose', tables: ['conversation_text_items_v2', 'conversation_item_placement_v2', 'conversation_ingest_cursor_v2', 'conversation_session_generation_v2'] },
  // A STATUS helper misregistered as a mutation (db.js:19725): it runs ensureConversationKernelTables
  // (DDL) then reads conversation_source_manifest/conversation_sources/session_message_rows. All
  // firehose (the base file), so the tag changes no routing; session_message_rows is not in
  // TABLE_DOMAINS, so no `tables` list here (Gate 2i would have nothing to check).
  getMemdaSubmitOrderMigrationStatus: { kind: 'sqlite-only', equality: 'exact', writer: 'base' }, // read-only status of the base file's migration ladder
  // CROSS-DOMAIN (single transaction spans core + firehose + telemetry — db.js:3566). Tagging a
  // single domain would break the other two (a domain worker has no firehose handle: db.js:748
  // returns its OWN sibling file, so `dbFor(<firehose table>)` hits "no such table"). Pinned
  // pending the saga/tombstone split, exactly like deleteCtmSession's CROSS_DOMAIN_OPS entry.
  // kind/equality follow the explicit spec for this op, and match the sync/workspace
  // control-plane family at :420-427 (sqlite-only).
  applySyncPurgeCommand: { kind: 'sqlite-only', equality: 'exact', writer: 'base', tables: ['sync_session_generation_keys', 'sync_id_map', 'sync_outbox', 'synced_entities', 'ctm_sessions', 'startup_tasks', 'agent_sessions', 'runtime_tasks', 'ctm_runtime_events', 'session_messages', 'conversation_update_outbox', 'conversation_projection_state', 'conversation_content_generations'] },
  // CROSS-DOMAIN read: leases + sync outbox (core) plus conversation_content_generations
  // (firehose, db.js:3646). Hoist that generation read to the caller to drop the pin.
  offerStoppedSessionHandoff: { kind: 'sqlite-only', equality: 'exact', writer: 'base', tables: ['resource_leases', 'sync_outbox', 'synced_entities', 'startup_tasks', 'conversation_content_generations'] },
  // CROSS-DOMAIN read: writes startup_tasks/sync_outbox (core) but scans session_messages /
  // session_message_rows (firehose, separate handle). The function already accepts a
  // `transcriptActivity` argument, so a caller can pass it and drop the pin.
  backfillMemdaStartupTaskActivity: { kind: 'write', equality: 'exact', writer: 'base', tables: ['startup_tasks', 'sync_outbox'] },
  // NO-WRITE in practice: scrollback_log was dropped by v10 and is not in TABLE_DOMAINS (so no
  // `tables`), and the function is still called from initDb (db.js:4578) and db.js:12724.
  cleanupScrollbackChunkSeqIntegrity: { kind: 'maintenance', equality: 'exact', writer: 'base' },
  // NO-WRITE (file-level): VACUUMs the worker's OWN file, so it must stay on the base worker
  // (the example entry). Existing behaviour preserved; the entry is new because the op had
  // no OP_META row at all.
  runVacuum: { kind: 'maintenance', equality: 'exact', writer: 'base' },
  // NO-WRITE: report-only PRAGMA quick_check over a fresh read-only connection (db.js:4053).
  // Same 'maintenance' family as runVacuum (both run on the maintenance worker).
  quickCheckDomainFile: { kind: 'maintenance', equality: 'exact', writer: 'base' },
  // CROSS-DOMAIN read: writes agent_sessions/ctm_sessions (core) but looks up the first user
  // message in conversation_text_items_v2 / conversation_item_placement_v2 (firehose).
  repairCodexSessionMetadataFromConversations: { kind: 'write', equality: 'exact', writer: 'base', tables: ['agent_sessions', 'ctm_sessions', 'conversation_text_items_v2', 'conversation_item_placement_v2'] },
  // CROSS-DOMAIN: two independent single-domain deletes (firehose session_messages + telemetry
  // session_analyses), so no single tag is correct. Split into two ops, or leave pinned.
  invalidateSessionCachesForIds: { kind: 'write', equality: 'exact', writer: 'base', tables: ['session_messages', 'session_messages_fts', 'session_analyses'] },
  // NO-WRITE (file-level): VACUUM INTO a temp copy of the worker's OWN file; the snapshot's
  // contents depend on which worker runs it, so it stays pinned.
  createHostedMigrationPack: { kind: 'maintenance', equality: 'exact', writer: 'base', tables: ['instance_identity'] },
  // NO-WRITE (fs): db.backup(tmp) of the worker's OWN file — same reasoning as
  // createHostedMigrationPack.
  copyLiveDatabaseTo: { kind: 'maintenance', equality: 'exact', writer: 'base' },
  ...CTM_DOMAIN_OPERATION_META,
  // -------------------------------------------------------------------------
  // <<FANOUT_OPMETA>>
};

const DEFAULT_META = { kind: 'write', equality: 'exact' };

const OP_CONTEXT_CACHE = new Map();

// Build the immutable per-op context the seam/shadow layer threads through run().
// The common no-extra path is reused instead of allocating on every routed call.
function opContext(name, extra) {
  const meta = OP_META[name] || DEFAULT_META;
  let base = OP_CONTEXT_CACHE.get(name);
  if (!base) {
    const ctx = { name, kind: meta.kind, equality: meta.equality };
    if (meta.idKey != null) ctx.idKey = meta.idKey; // only present for row set/rank/vector ops
    base = Object.freeze(ctx);
    OP_CONTEXT_CACHE.set(name, base);
  }
  return extra == null ? base : Object.assign({}, base, extra);
}

class StorageBackend {
  /* eslint-disable no-unused-vars, class-methods-use-this */
  async init(_opts) {}
  async close() {}
  async health() { return { ok: true }; }
  // Execute the named op. ctx = { name, kind, equality, ... }.
  async run(_ctx, ..._args) {
    throw new Error('StorageBackend.run() not implemented');
  }

  // Atomically apply a LIST of write ops — ops = [{ name, args }, ...]. The list
  // form (vs an async callback) is deliberate: it has no async control flow to
  // span, so it stays atomic on better-sqlite3 (synchronous db.transaction) AND
  // Postgres (BEGIN/COMMIT) without the two engines' execution models fighting.
  // All-or-nothing: any op throwing rolls the whole batch back.
  async transaction(_ops) {
    throw new Error('StorageBackend.transaction() not implemented');
  }
  /* eslint-enable no-unused-vars, class-methods-use-this */
}

module.exports = { StorageBackend, OP_META, DEFAULT_META, opContext };
