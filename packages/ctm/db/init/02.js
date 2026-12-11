const S = require('../state');
const syncOutbox = require('../parts/01-sync-outbox');
const pquickCheck = require('../parts/02-quick-check');
const writeLock = require('../parts/03-write-lock');
// The configured-box outbox drain's batch owner mutation (see the DB_OWNER_MUTATION_ACTIONS
// entry below). Required here rather than on 14-record-sync so that file stays under its line cap.
const coreDbRetention = require('../../lib/core-db-retention');
// The journal compaction sweep's bounded batch (lib/storage/population-history-compaction.js),
// required here for the same reason coreDbRetention is — 14-record-sync.js is at its line cap. Safe as
// a top-level require because the compaction rule's own requires are require-free leaves
// (lib/core-db-retention.js, lib/storage/population-history-capabilities.js), so this edge closes no
// cycle (dependency-lint, cycleScope lib/** + db/**).
const populationHistoryCompaction = require('../../lib/storage/population-history-compaction');
const runtimeKernel = require('../parts/04-runtime-kernel');
const migrateTo = require('../parts/05-migrate-to');
const currentHosted = require('../parts/06-current-hosted');
const applySync = require('../parts/07-apply-sync');
const migrateTo2 = require('../parts/08-migrate-to-2');
const parseRuntime = require('../parts/09-parse-runtime');
const pclassifyDomain = require('../parts/10-classify-domain');
const listConversation = require('../parts/11-list-conversation');
const runMigrations2 = require('../parts/13-run-migrations-2');
const recordSync = require('../parts/14-record-sync');
const preorderPrompts = require('../parts/15-reorder-prompts');
const pcreateBackup = require('../parts/16-create-backup');
const queueTimestamp = require('../parts/17-queue-timestamp');
const listApproval = require('../parts/18-list-approval');
const normalizeReview = require('../parts/19-normalize-review');
const updateStartup = require('../parts/20-update-startup');
const listSession = require('../parts/21-list-session');
const ploadScrollback = require('../parts/22-load-scrollback');
const getSession = require('../parts/23-get-session');
const getSession2 = require('../parts/24-get-session-2');
const getSession3 = require('../parts/25-get-session-3');
const pupsertSession = require('../parts/26-upsert-session');
const setSession = require('../parts/27-set-session');
const getSession4 = require('../parts/28-get-session-4');
const path = require('path');
const SESSION_DIAGNOSTIC_TOTAL_CAP = 500;
const SESSION_DIAGNOSTIC_PROTECTED_RESERVE = 150;
const SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE = 96;
const SESSION_DIAGNOSTIC_SEAM_RESERVE = 64;
const SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE = 10;



/*
 * SPLIT-AWARE BACKUP COMPANIONS (domain split phases 3-5, lib/domain-split-migration.js).
 *
 * WHY THIS EXISTS: once a domain flips, its tables physically live in a SIBLING file
 * (core.db / telemetry.db) and the copies left in task-manager.db are renamed
 * _retired_split__* — then DROPPED entirely by phase-5 reclaim. A backup that captures
 * only task-manager.db therefore captures a base file with NO live core tables: restoring
 * it yields an install whose ctm_sessions/agent_sessions/prompts/folders are simply gone.
 * The split moved data out of the one file the backup system knew about, so the backup
 * system has to learn the other two. Every backup is a SET: base + one .db.gz per live
 * sibling + the images tarball, all sharing one `<ts><tag>` stamp (same convention the
 * images archive already used), so a set is identified by name alone with no index file.
 *
 * PRE-SPLIT INSTALLS ARE UNAFFECTED: _liveDomainSiblingPaths() returns [] when no sibling
 * file exists on disk, so every helper below degrades to exactly the old base-only behavior.
 *
 * INCOMPLETE SETS FAIL LOUD: if a sibling snapshot fails we delete the whole partial set and
 * throw, rather than leaving a base-only backup that LOOKS complete. A missing backup is a
 * visible, alertable problem; a silently truncated one is discovered only at restore time,
 * which is the worst possible moment to discover it.
 */
S.BACKUP_DOMAIN_FILENAMES = [
  ['core', S.CORE_DB_FILENAME],
  ['telemetry', S.TELEMETRY_DB_FILENAME],
];

// Optional hook (registered by server.js via setBackupRunner) that dispatches a backup to a
// dedicated worker thread, the same route the operator-triggered backup takes through
// api-prompts' dbMaintenanceRunner. The daily backup must use it too: `db.backup()` is only
// "async" in that better-sqlite3 yields between chunks; every page-copy step runs ON THE CALLING
// THREAD. That self-time is seconds, not milliseconds — and startDailyBackup fires immediately
// at boot whenever today's backup hasn't run yet, which is exactly a post-restart freeze.
S._backupRunner = null;
S._backupRunnerStats = { skippedNoRunner: 0, lastSkipReason: '', lastSkipAt: 0 };

// --- Approval Rules (learned by AI agent) ---
// listApprovalRules() is the Tier-2 fallback in findMatchingRule (approval-agent): a full
// table read + regex scan that recurs whenever the O(1) signature lookup misses, which is
// often across varied agent commands. The rule SET changes only on upsert/toggle/delete;
// the matcher iterates enabled rules and does not depend on times_matched (the ORDER BY key),
// so a times_matched bump need not bust the cache. Invalidate on the set-changing writes below;
// the shared TTL is only a backstop. CTM_APPROVAL_RULES_CACHE_MS=0 disables (shared with the
// refinement-rules cache — same table family, same freshness needs).
S._approvalRulesListCache = null;

// --- Approval Decisions (payload-free durable state + RAM-only live context) ---
S._APPROVAL_OPTION_BITS = Object.freeze({
  allow_once: 1,
  allow_always_project: 2,
  allow_always_user: 4,
  deny: 8,
  // The durable-command lane:
  // the codex durable-command lane presses a PROVIDER-owned persist
  // option ("don't ask again ... in the future") — distinct from CTM's own
  // always-user/always-project grants above, which this codebase never
  // issues for that lane. Next free bit.
  allow_persist_provider: 16,
});




S._ACTIVE_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
S._activeApprovalContextsById = new Map();
S._activeApprovalIdByRequest = new Map();

S.applyActiveApprovalMutation = S.createApplyActiveApprovalMutation({
  activeContexts: S._activeApprovalContextsById,
  remember: listApproval._rememberActiveApprovalContext,
  forget: listApproval._forgetActiveApprovalContext,
});

S.supersedeHeldApprovalDecision = S.createSupersedeHeldApprovalDecision(writeLock.getDomainDb);
S.expireStaleHeldApprovalDecision = S.createExpireStaleHeldApprovalDecision(writeLock.getDomainDb, listApproval._approvalDigest);

// approval_observations write-volume controls (see addApprovalObservation / prune).
S._APPROVAL_OBS_RETENTION_DAYS = Number(process.env.CTM_APPROVAL_OBS_RETENTION_DAYS || 7);
S._APPROVAL_OBS_MAX_ROWS = Number(process.env.CTM_APPROVAL_OBS_MAX_ROWS || 30000);
// approval_ai_refinement_rules accumulates a `failed` row per missed-approval signature
// whose AI-proposed parser rule didn't validate, with NO retention. They are dead weight:
// handleMiss only short-circuits on an
// ACTIVE rule — a recurring miss re-proposes whether or not its failed row exists — so
// pruning old/excess failed rows is behavior-preserving. active + candidate are never pruned.
S._AI_REFINEMENT_FAILED_RETENTION_DAYS = Number(process.env.CTM_AI_REFINEMENT_FAILED_RETENTION_DAYS || 30);
S._AI_REFINEMENT_FAILED_MAX_ROWS = Number(process.env.CTM_AI_REFINEMENT_FAILED_MAX_ROWS || 2000);
// Bound the work per run. The db-owner worker is single-threaded and processes ops serially,
// so a long burn-down (a large one-time backlog on cold synced I/O) would
// MONOPOLIZE the worker and starve other writes → the very fallback-to-main freezes we fix.
// Cap each run; the hourly schedule drains a backlog over a few ticks, and steady state
// (a few new failed rows/hour) never approaches the cap.
S._AI_REFINEMENT_PRUNE_MAX_PER_RUN = Number(process.env.CTM_AI_REFINEMENT_PRUNE_MAX_PER_RUN || 5000);



// Retention for approval_observations. The approver writes a high volume of rows per
// day, each historically carrying a large screen tail, with no pruning — the table grew
// unbounded. This caps it by age and by row count. Heavy DELETE → run on the db-owner
// worker (see workers/db-owner-worker.js 'pruneApprovalObservations' + the hourly
// trigger in server.js), never on the main event loop.
//
// The DELETEs are BATCHED (bounded LIMIT per statement) so each one holds the SQLite
// write lock only briefly. Each batch is its own statement = its own lock acquire/release,
// so the lock is freed between batches and the main thread can interleave its writes.
// (better-sqlite3's bundled SQLite is not built with DELETE...LIMIT, so we bound via a
// sub-select of ids.)
//
// The batch size is ADAPTIVE. A fixed 500-row batch was observed holding the write
// lock for seconds on a COLD, network-synced, large table (secondary-index maintenance
// on uncached pages — (session_id,created_at) and (screen_fingerprint,created_at)). That
// single multi-second hold starves the db-owner worker → its requests time out → callers
// fall back to the main thread (the real source of the bursty boot/runtime freezes). We
// measure each DELETE's wall time and halve/double the LIMIT to keep every lock hold near
// the target, so a cold backlog burn-down stays gentle and a warm steady-state prune stays
// efficient.
S._APPROVAL_OBS_PRUNE_BATCH = Math.max(
  20,
  Math.min(5000, Number(process.env.CTM_APPROVAL_OBS_PRUNE_BATCH) || 200),
);
S._APPROVAL_OBS_PRUNE_TARGET_MS = Math.max(
  50,
  Math.min(2000, Number(process.env.CTM_APPROVAL_OBS_PRUNE_TARGET_MS) || 250),
);

// Cache the active-rules lookup briefly. findActiveApprovalAiRefinementRules
// runs on the hot approval-observation path (parseApprovalContext, once per
// approval event), where repeated calls add up on the main loop. Active rules
// change only when an admin saves or prunes a rule, so a short TTL +
// write-invalidation stays correct. CTM_APPROVAL_RULES_CACHE_MS=0 disables.
S._APPROVAL_RULES_CACHE_MS = (() => {
  // An explicit 0 must disable (the `<= 0` guards below honor it); `Number('0') || 15000`
  // would wrongly yield 15000, so gate on a finite parse instead of `||`.
  const n = Number(process.env.CTM_APPROVAL_RULES_CACHE_MS);
  return process.env.CTM_APPROVAL_RULES_CACHE_MS && Number.isFinite(n) ? Math.max(0, n) : 15000;
})();
S._activeApprovalRulesCache = new Map();

S.REVIEW_COMMENT_SEVERITIES = new Set(['comment', 'suggestion', 'issue', 'nit', 'question']);
S.REVIEW_COMMENT_STATUSES = new Set(['open', 'resolved']);
S.REVIEW_COMMENT_SIDES = new Set(['old', 'new']);
S.REVIEW_COMMENT_ANCHORS = new Set(['line', 'block', 'file', 'page', 'element', 'text']);

// --- Startup Tasks (crash-safe session restore) ---
//
// THREE different things in this repo
// are called an "instance id". They are not interchangeable, and only ONE of them is identity:
//
//   1. THE MINTED IDENTITY ROW — instance_identity.instance_id (db.js getOrCreateInstanceIdentity,
//      lib/instance-identity-*.js). A random, durable, per-DATABASE id minted once at boot,
//      transferable on an ownership handoff. THE HUB KEYS ON THIS ONE (`machines.instance_id`
//      is exactly this value, pinned from the box's GET /api/sync/manifest) and it is what
//      workspace/ownership lineage and the sync layer compare against. Reminting it is a visible
//      event with a restamp path (restampOwnerLineage) — never a side effect.
//   2. THE LIVENESS STAMP BELOW — `${hostname}:${pid}:${Date.now()}`, deliberately NOT durable and
//      NOT unique per database: it is regenerated on every process start and exists to answer
//      "is the process that wrote this startup_tasks row still the one running?" inside one boot.
//   3. CTM_EXECUTION_HOST — the env var a remote/forwarded launch may name for the PTY child
//      (server.js's create path), i.e. "where the work ran", a display/attribution field.
//
// The hub (lib/machine-registry.js) keys ONLY on (1). (2) must never be registered as a machine
// — it changes on every restart; (3) is not an identity at all.
S.CTM_INSTANCE_ID = `${require('os').hostname()}:${process.pid}:${Date.now()}`;

// --- Scrollback Persistence ---


// --- FTS5 Search (Phase 1) ---

S._ftsTableCache = new Map();

// Diagnostic counters for the incremental-append fast path (opportunity D). They let a
// restart's logs / diagnostics show how often append engaged vs fell back to a full
// rewrite, and WHY — so the append-engagement gap can be measured, not guessed.
S._messageExtractionStats = {
  append: 0,
  fullRewrite: 0,
  fallbackReasons: { no_hwm: 0, shrank: 0, no_rows: 0, prefix_changed: 0, hwm_read_error: 0 },
  lastFullRewrite: null, // { sid, reason, rows, at } — most recent full-rewrite context
};

// ---------------------------------------------------------------------------
// session_message_rows: the canonical per-message render store.
// The commit kernel owns all row mutations; this module exposes read projections only.
// The external-content FTS triggers keep session_message_rows_fts in sync automatically.
// ---------------------------------------------------------------------------

S._knownDenseSessionRows = new Map();

S._sessionRowsShadowRepairReader = null;
S._rowCursorRegistryFullySeeded = false;

// True only when faithful rows can serve this session: rows exist and any known source cursor has
// reached the live file size. The contract uses transcript_files as the durable
// source watermark; projected row counts are not freshness authority.
S._rowsAvailCache = new Map();

S._rowCountMemo = new Map(); // ctmSessionId -> { key, n, at }

// Backstop only — the version key below is the real freshness signal. But _recordSessionRowsWrite
// swallows publish failures (`catch {}`), so a write whose publish threw would otherwise pin a
// stale count for the life of the process. Re-reading each session at most once per max-age is
// ~0.1 queries/sec across a full primary and bounds that window. Same convention and rationale as
// _TIMELINE_SUMMARY_CACHE_MAX_AGE_MS in server.js.
S._ROW_COUNT_MEMO_MAX_AGE_MS = Number(process.env.CTM_ROW_COUNT_MEMO_MAX_AGE_MS ?? 300000);

// USER-scoped freshness signal for the prompt-preview cache. The prompt list only
// changes when a new USER prompt is flushed to the index — assistant streaming output
// grows the all-message index (busting getSessionMessageIndexFreshness on every chunk)
// but never changes the prompts. Keying the prompt cache on user-only max-index + count
// stops a streaming session from recomputing the (sha1-per-prompt) summary on every
// assistant flush. Uses idx_session_messages_user_prompts(ctm_session_id, role,
// message_index) — a covering index probe, no table scan.
// Per-id memo for the user-only COUNT, keyed on the O(1) all-message maxIndex anchor (see the loop
// body). CTM_USER_PROMPT_FRESHNESS_MEMO=0 disables (falls back to the direct COUNT every call).
S._USER_PROMPT_FRESHNESS_MEMO = process.env.CTM_USER_PROMPT_FRESHNESS_MEMO !== '0';
S._userPromptFreshnessMemo = new Map();

S.sessionWorkspaceActivityStore = S.createSessionWorkspaceActivityStore(() => writeLock.getDomainDb('core'));
S.sessionLeadEffortStore = S.createSessionLeadEffortStore({ getCoreDb: () => writeLock.getDomainDb('core'), tableExists: writeLock._tableExists, flushWal: recordSync.flushWal });
S.sessionQueueOriginStore = require('../../lib/storage/session-queue-origin-store').createSessionQueueOriginStore({ getCoreDb: () => writeLock.getDomainDb('core'), getOwnerInstanceId: currentHosted._currentHostedInstanceIdStrict });
S.sessionLeadModelStore = S.createSessionLeadModelStore({ getCoreDb: () => writeLock.getDomainDb('core'), tableExists: writeLock._tableExists, flushWal: recordSync.flushWal });
S.sessionLeadRouteStore = S.createSessionLeadRouteStore({ getCoreDb: () => writeLock.getDomainDb('core'), tableExists: writeLock._tableExists, flushWal: recordSync.flushWal });
S.sessionLeadTokenStore = S.createSessionLeadTokenStore({ getCoreDb: () => writeLock.getDomainDb('core'), tableExists: writeLock._tableExists, flushWal: recordSync.flushWal });
S.delegatePrefMirrorStore = S.createDelegatePrefMirrorStore({ getCoreDb: () => writeLock.getDomainDb('core'), tableExists: writeLock._tableExists, flushWal: recordSync.flushWal });

// Named owner actions reuse the store's dependency-bound operations directly.
{ const __split_t = S.delegatePrefMirrorStore; S.upsertDelegatePrefMirrorFromLadder = __split_t.upsertFromLadder; S.setSessionSubagentPickLaunch = __split_t.setLaunch; S.deleteOwnedSessionSubagentPickLaunch = __split_t.deleteOwnedLaunch; S.deleteDelegatePrefMirrorSession = __split_t.deleteSession; }
// The ONE intent-store instance, bound to its own flip-aware core handle. The transition
// store receives its handle-local operations through the single explicit `modelIntentStore`
// dependency below; it never requires the store module, db.js or a global handle of its own.
S.sessionModelIntentStore = S.createSessionModelIntentStore({ getCoreDb: () => writeLock.dbFor('session_model_intent') });
S.leadModelTransitionStore = S.createLeadModelTransitionStore({
  getCoreDb: () => writeLock.getDomainDb('core'), flushWal: recordSync.flushWal,
  modelIntentStore: S.sessionModelIntentStore,
  enqueueStartupTaskOutbox: (d, sessionId, op) => updateStartup._maybeEnqueueStartupTaskOutbox(d, sessionId, op),
});

// Outcome of mirroring a CTM title to its provider.
// UPDATE only, no stub rows (a mirror attempt is meaningless for a row that doesn't exist).
// The REASON is persisted with the outcome — title_mirror_error is
// `reason + (error ? ': ' + error : '')`, so an `unsupported` outcome can no longer be stored with
// an empty error and no recorded cause.
// 'drifted' joins the closed set — applyAgentTitleSignals records
// it when the agent's own name has drifted from a rank>=40 CTM name (a later converging batch clears it).
S.TITLE_MIRROR_STATES = new Set(['mirrored', 'unsupported', 'failed', 'drifted']); // listWorkerSessionsByParent = every not-hidden worker row of one lead (the whole-set wait route)

// The worker lifecycle columns only (terminal_at/terminal_status/failure_json/consumed_at/
// acknowledged_at/hidden_at) -- later changes are the actual writers; this is the
// one generic patch helper so they never hand-roll their own UPDATE statement (one
// writer, one code path).
S._WORKER_SESSION_PATCHABLE_COLUMNS = new Set([
  'parent_ctm_session_id', 'parent_input', 'terminal_at', 'terminal_status',
  'failure_json', 'consumed_at', 'acknowledged_at', 'hidden_at', 'hide_at', 'launch_json', 'runtime_json', 'generation',
]);

// Explicit mutation surface allowed to cross from the main process to the DB-owner
// worker. Keep this as a closed map of local function references: the worker never
// accepts an arbitrary exported method name, SQL string, or callback from the caller.
S.recordResumeLineage = (row) => S.insertResumeLineage(syncOutbox.getDb(), row); // lib/storage/resume-lineage-store.js
S.terminalDraftDeliveryActions = require('../../lib/terminal-draft-delivery-actions').createTerminalDraftDeliveryActions({
  assertLocalOwnerSync: pclassifyDomain._assertLocalTerminalDraftOwnerSync, enqueueOwnerWrite: writeLock.enqueueOwnerWrite,
});
S.DB_OWNER_MUTATION_ACTIONS = Object.freeze({
  getSessionQueueOrigin: (id) => S.sessionQueueOriginStore.get(id),
  backfillSessionQueueOrigins: (roots) => S.sessionQueueOriginStore.backfill(roots),
  recordPeerHostSamples: (args) => S.peerHostHistoryStore.recordPeerHostSamples(args),
  ...S.terminalDraftDeliveryActions,
  ...S.usageAccountingStore.dbOwnerMutationActions,
  recordSessionEditPath: (...args) => S.sessionEditPathsStore.record(...args), programStoreMutate: (op, args) => S.programStore.mutate(op, args), hubRoleStoreMutate: (op, args) => S.hubRoleStore.mutate(op, args), laneTrialStoreMutate: (op, args) => S.laneTrialStore.mutate(op, args), laneReviewStoreMutate: (op, args) => S.laneReviewStore.mutate(op, args), // The hub role's seven-op owner surface (no SQL on the serving thread) // The four-op final-review surface — the serving thread never writes lane_final_reviews/lane_review_findings // The five-op lane-trial surface — the serving thread never writes lane_trials/lane_trial_enrollments/checkpoint_reviews // The lead's edit paths, owner-routed from the Claude hook; the eleven-op program store surface
  // The lane-probe door's single receipt
  // write, owner-routed so CTM's serving thread never writes probe_receipts. `probe_receipts` is a CORE
  // table (lib/db-domain-tables.js), so the handle is the core one; the write waits on the db-owner
  // worker's 5,000 ms/3 ms lock recipe, never the serving thread's 0 ms. The store is required LAZILY
  // inside the arrow — no new top-level statement, because db/init is a split emit and its statement
  // pairing is what keeps db.js's logical source reassemblable (same convention as recordTurnRoute* below).
  insertProbeReceipt: (row) => require('../../lib/storage/probe-receipt-store').insertReceipt(writeLock.getDomainDb('core'), row),
  // The history journal's single nine-op owner surface (lib/storage/population-history-store.js).
  populationHistoryMutate: (op, args) => S.populationHistoryStore.mutate(op, args),
  // The
  // turn-route ledger's three owner writes, owner-routed from the native hooks exactly like
  // recordSessionEditPath above. `turn_routes` is a FIREHOSE table (lib/db-domain-tables.js) — the
  // base task-manager.db file Memda opens READ-ONLY — so the store's handle is the firehose one
  // (getDomainDb('firehose') IS the base handle and never extracts). The store instance is memoized
  // on the state object (no new top-level statement: db/init is a split emit, and its statement
  // pairing is what keeps db.js's logical source reassemblable).
  recordTurnRouteDecision: (...args) => (S.turnRoutesStore || (S.turnRoutesStore = require('../../lib/storage/turn-routes-store').createTurnRoutesStore({ getDb: () => writeLock.getDomainDb('firehose'), flushWal: () => recordSync.flushWal() }))).recordRouteDecision(...args),
  recordTurnRouteToolCall: (...args) => (S.turnRoutesStore || (S.turnRoutesStore = require('../../lib/storage/turn-routes-store').createTurnRoutesStore({ getDb: () => writeLock.getDomainDb('firehose'), flushWal: () => recordSync.flushWal() }))).recordToolCall(...args),
  recordTurnRouteEditPath: (...args) => (S.turnRoutesStore || (S.turnRoutesStore = require('../../lib/storage/turn-routes-store').createTurnRoutesStore({ getDb: () => writeLock.getDomainDb('firehose'), flushWal: () => recordSync.flushWal() }))).recordEditPath(...args),
  // The injection ledger's two
  // owner writes, on the SAME firehose handle and by the SAME memoized-store convention as the
  // turn-route trio above. `memory_injections` is a FIREHOSE table (lib/db-domain-tables.js) — the
  // base task-manager.db file Memda opens READ-ONLY — so `getDomainDb('firehose')` IS the base handle
  // and never extracts. The store is reached LAZILY on first write, so a process that never delivers
  // a notice never loads it.
  recordMemoryInjection: (payload) => (S.memoryInjectionsStore || (S.memoryInjectionsStore = require('../../lib/storage/memory-injections-store').createMemoryInjectionsStore({ getDb: () => writeLock.getDomainDb('firehose'), flushWal: () => recordSync.flushWal() }))).recordInjection(payload),
  markMemoryInjectionDelivery: (payload) => (S.memoryInjectionsStore || (S.memoryInjectionsStore = require('../../lib/storage/memory-injections-store').createMemoryInjectionsStore({ getDb: () => writeLock.getDomainDb('firehose'), flushWal: () => recordSync.flushWal() }))).markDelivery(payload.receipt_id, payload.outcome, payload.carrier_stage, payload.at_ms),
  upsertReviewRepo: S.upsertReviewRepo,
  updateReviewRepoStatus: S.updateReviewRepoStatus,
  deleteReviewRepo: S.deleteReviewRepo,
  appendRuntimeEvent: parseRuntime.appendRuntimeEvent,
  upsertRuntimeTurn: parseRuntime.upsertRuntimeTurn,
  upsertRuntimeInputEnvelope: parseRuntime.upsertRuntimeInputEnvelope,
  updateRuntimeInputEnvelope: parseRuntime.updateRuntimeInputEnvelope,
  upsertRuntimeRouteSnapshot: parseRuntime.upsertRuntimeRouteSnapshot,
  upsertRuntimeApproval: parseRuntime.upsertRuntimeApproval,
  resolveRuntimeApproval: parseRuntime.resolveRuntimeApproval,
  expirePendingShadowRuntimeApprovalsBefore: parseRuntime.expirePendingShadowRuntimeApprovalsBefore,
  setSetting: recordSync.setSetting,
  deleteSetting: recordSync.deleteSetting,
  addSessionDiagnostic: S.addSessionDiagnostic,
  flushSessionDiagnostics: S.flushSessionDiagnostics,
  flushSessionMetadataUpdates: migrateTo2.flushSessionMetadataUpdates,
  upsertRuntimeTask: migrateTo2.upsertRuntimeTask,
  updateRuntimeTask: migrateTo2.updateRuntimeTask,
  completeRuntimeTasksForTurn: migrateTo2.completeRuntimeTasksForTurn,
  deleteRuntimeTasksForSession: migrateTo2.deleteRuntimeTasksForSession,
  createPrompt: recordSync.createPrompt,
  updatePrompt: recordSync.updatePrompt,
  setPromptParent: recordSync.setPromptParent,
  createGroupFromPrompts: recordSync.createGroupFromPrompts,
  deletePrompt: recordSync.deletePrompt,
  duplicatePrompt: recordSync.duplicatePrompt,
  reorderPrompts: preorderPrompts.reorderPrompts,
  restorePromptVersion: pcreateBackup.restorePromptVersion,
  createFolder: pcreateBackup.createFolder,
  updateFolder: pcreateBackup.updateFolder,
  deleteFolder: pcreateBackup.deleteFolder,
  reorderFolders: pcreateBackup.reorderFolders,
  saveImage: ploadScrollback.saveImage,
  saveImageDecoupled: ploadScrollback.saveImageDecoupled,
  applyMediaJournalEntry: writeLock.applyMediaJournalEntry,
  updateImageAnnotations: pclassifyDomain.updateImageAnnotations,
  deleteImage: S.deleteImage,
  recordSessionImageRefs: pclassifyDomain.recordSessionImageRefs,
  createTerminalDraftImage: S.createTerminalDraftImage,
  cancelTerminalDraftRequest: S.cancelTerminalDraftRequest,
  applyTerminalDraftImage: ploadScrollback.applyTerminalDraftImage,
  getTerminalDraftImageInternal: pclassifyDomain.getTerminalDraftImageInternal,
  listTerminalDraftImages: pclassifyDomain.listTerminalDraftImages,
  setTerminalDraftImageState: pclassifyDomain.setTerminalDraftImageState,
  beginTerminalDraftImageDelivery: pclassifyDomain.beginTerminalDraftImageDelivery,
  completeTerminalDraftImageDelivery: pclassifyDomain.completeTerminalDraftImageDelivery,
  reconcileStaleTerminalDraftImages: pclassifyDomain.reconcileStaleTerminalDraftImages,
  purgeTerminalDraftImage: pclassifyDomain.purgeTerminalDraftImage,
  pruneTerminalDraftImages: S.pruneTerminalDraftImages,
  createChain: listConversation.createChain,
  updateChain: listConversation.updateChain,
  deleteChain: listConversation.deleteChain,
  upsertPermissionRule: listConversation.upsertPermissionRule,
  deletePermissionRule: listConversation.deletePermissionRule,
  addPermissionLog: listConversation.addPermissionLog,
  setAlwaysAsk: listConversation.setAlwaysAsk,
  commitConversationDelta: listConversation.commitConversationDelta,
  commitConversationBatchV2: getSession4.commitConversationBatchV2, commitConversationSummaryRepair: (repair) => require('../../lib/conversation-summary-backfill').commitSessionRepair(syncOutbox.getDb(), repair),
  enrollConversationSource: listConversation.enrollConversationSource,
  projectSessionMetadata: pupsertSession.projectSessionMetadata,
  runConversationSourceMigration: migrateTo.runConversationSourceMigration, getMemdaSubmitOrderMigrationStatus: migrateTo.getMemdaSubmitOrderMigrationStatus,
  markConversationUpdatePublished: getSession4.markConversationUpdatePublished,
  markConversationUpdateUnresolvable: getSession4.markConversationUpdateUnresolvable,
  redriveConversationSourceDebt: getSession4.redriveConversationSourceDebt,
  updateSessionModel: pcreateBackup.updateSessionModel,
  updateCodingSessionModel: pcreateBackup.updateCodingSessionModel,
  setSessionLeadEffort: (...args) => S.sessionLeadEffortStore.set(...args),
  deleteSessionLeadEffort: (...args) => S.sessionLeadEffortStore.remove(...args),
  setSessionLeadModel: (...args) => S.sessionLeadModelStore.set(...args),
  // The restore-time backfill's insert-if-absent. The weakest writer — it never
  // replaces a row that exists, so it can lose to a hook write but never overwrite one.
  insertSessionLeadModelIfAbsent: (...args) => S.sessionLeadModelStore.insertIfAbsent(...args),
  recordLeadModelPinScan: (...args) => S.sessionLeadModelStore.recordScan(...args),
  deleteSessionLeadModel: (...args) => S.sessionLeadModelStore.remove(...args),
  setSessionLeadRoute: (...args) => S.sessionLeadRouteStore.set(...args),
  deleteSessionLeadRoute: (...args) => S.sessionLeadRouteStore.remove(...args),
  setSessionLeadToken: (...args) => S.sessionLeadTokenStore.set(...args),
  deleteSessionLeadToken: (...args) => S.sessionLeadTokenStore.remove(...args),
  saveCodingModelProfile: (profile) => S.leadModelTransitionStore.saveProfile(profile),
  beginCodingModelTransition: (transition) => S.leadModelTransitionStore.begin(transition),
  advanceCodingModelTransition: (transition) => S.leadModelTransitionStore.advance(transition),
  commitCodingModelTransition: (transition) => S.leadModelTransitionStore.commit(transition),
  recordCodingModelTransitionFork: (receipt) => S.leadModelTransitionStore.recordFork(receipt),
  stageSessionLeadToken: (token) => S.leadModelTransitionStore.stageToken(token),
  clearStagedSessionLeadToken: (token) => S.leadModelTransitionStore.clearStagedToken(token),
  getActiveCodingModelTransitionForSession: (sessionId) => S.leadModelTransitionStore.getActiveForSession(sessionId),
  upsertDelegatePrefMirrorFromLadder: S.upsertDelegatePrefMirrorFromLadder,
  setSessionSubagentPickLaunch: S.setSessionSubagentPickLaunch,
  deleteOwnedSessionSubagentPickLaunch: S.deleteOwnedSessionSubagentPickLaunch,
  deleteDelegatePrefMirrorSession: S.deleteDelegatePrefMirrorSession,
  recordLeadRouteLaunchOwnership: getSession3.recordLeadRouteLaunchOwnership,
  updateSessionTokens: pupsertSession.updateSessionTokens,
  updateSessionLastFootprint: pcreateBackup.updateSessionLastFootprint,
  setSessionTitle: setSession.setSessionTitle,
  setSessionTitleNew: setSession.setSessionTitleNew,
  setSessionTitleStatusNew: setSession.setSessionTitleStatusNew,
  // The AI-title bookkeeping write (checkpoint watermark,
  // generation counter, per-session backoff). Owner-routed like setSessionTitleNew beside it, so the
  // generator's write never lands on the serving thread.
  setSessionTitleAiState: setSession.setSessionTitleAiState,
  applyAgentTitleBackfillRows: getSession4.applyAgentTitleBackfillRows,
  createTemplate: runMigrations2.createTemplate,
  deleteTemplate: runMigrations2.deleteTemplate,
  trackPromptUsage: runMigrations2.trackPromptUsage,
  saveQueue: queueTimestamp.saveQueue,
  deleteQueueDb: queueTimestamp.deleteQueueDb,
  addPermRule: listConversation.addPermRule,
  removePermRule: listConversation.removePermRule,
  setPermRuleExceptions: listConversation.setPermRuleExceptions,
  upsertAutoApproval: queueTimestamp.upsertAutoApproval,
  toggleAutoApproval: queueTimestamp.toggleAutoApproval,
  deleteAutoApproval: queueTimestamp.deleteAutoApproval,
  upsertApprovalRule: queueTimestamp.upsertApprovalRule,
  toggleApprovalRule: queueTimestamp.toggleApprovalRule,
  deleteApprovalRule: queueTimestamp.deleteApprovalRule,
  incrementApprovalRuleMatch: listApproval.incrementApprovalRuleMatch,
  addApprovalDecision: listApproval.addApprovalDecision,
  supersedeHeldApprovalDecision: S.supersedeHeldApprovalDecision,
  expireStaleHeldApprovalDecision: S.expireStaleHeldApprovalDecision,
  resolveApprovalDecision: listApproval.resolveApprovalDecision,
  claimMemdaPermissionResolution: listApproval.claimMemdaPermissionResolution,
  commitMemdaPermissionResolution: listApproval.commitMemdaPermissionResolution,
  expireOpenMemdaPermissions: listApproval.expireOpenMemdaPermissions,
  addApprovalObservation: listApproval.addApprovalObservation,
  addApprovalObservationsBatch: listApproval.addApprovalObservationsBatch,
  appendSessionRuntimeShadowObservation: (observation) => migrateTo.getSchemaVersion() < 19 ? { inserted: false, skipped: 'schema_pending' } : S.sessionRuntimeEvidence.appendShadow(writeLock.dbFor('session_runtime_shadow_observations'), observation),
  appendSessionRuntimeAuthorityObservation: (observation) => migrateTo.getSchemaVersion() < 20 ? { inserted: false, skipped: 'schema_pending' } : S.sessionRuntimeEvidence.appendAuthority(writeLock.dbFor('session_runtime_authority_observations'), observation),
  pruneApprovalObservations: listApproval.pruneApprovalObservations,
  pruneApprovalAiRefinementRules: listApproval.pruneApprovalAiRefinementRules,
  saveApprovalRescuePattern: listApproval.saveApprovalRescuePattern,
  saveApprovalAiRefinementRule: listApproval.saveApprovalAiRefinementRule,
  saveApprovalAiRefinementWarning: normalizeReview.saveApprovalAiRefinementWarning,
  createReview: normalizeReview.createReview,
  updateReview: normalizeReview.updateReview,
  deleteReview: normalizeReview.deleteReview,
  addReviewComment: normalizeReview.addReviewComment,
  updateReviewComment: normalizeReview.updateReviewComment,
  deleteReviewComment: normalizeReview.deleteReviewComment,
  upsertSessionAnalysis: ploadScrollback.upsertSessionAnalysis,
  deleteSessionAnalysis: ploadScrollback.deleteSessionAnalysis,
  deleteStaleAnalyses: ploadScrollback.deleteStaleAnalyses,
  replaceInsightGroups: normalizeReview.replaceInsightGroups,
  replaceInsightSkills: normalizeReview.replaceInsightSkills,
  replaceInsightRecommendations: normalizeReview.replaceInsightRecommendations,
  startAnalysisRun: normalizeReview.startAnalysisRun,
  completeAnalysisRun: normalizeReview.completeAnalysisRun,
  upsertSessionModelPreference: normalizeReview.upsertSessionModelPreference,
  clearSessionModelPreference: normalizeReview.clearSessionModelPreference,
  upsertSessionSmartRoutingPreference: normalizeReview.upsertSessionSmartRoutingPreference,
  upsertSessionSurfacePreference: normalizeReview.upsertSessionSurfacePreference,
  clearSessionSurfacePreference: normalizeReview.clearSessionSurfacePreference,
  upsertSmartRoutingSummary: normalizeReview.upsertSmartRoutingSummary,
  acquireLease: currentHosted.acquireLease,
  renewLease: currentHosted.renewLease,
  transferLease: currentHosted.transferLease,
  transferSessionOwnership: currentHosted.transferSessionOwnership,
  upsertHostedWorkspaceBinding: recordSync.upsertHostedWorkspaceBinding,
  // The
  // machine-registry writes are reachable as named db.js exports so they route through the DB-owner
  // mutation Proxy — the same shape as the Review Hub registry writes above. Without these three
  // entries lib/machine-registry.js's dispatchOwnerMutation() calls landed on the MAIN thread
  // (db-owner-client's Proxy only crosses for a member of this map), which is exactly the
  // serial-writer contention the owner worker exists to prevent. Their OP_META rows
  // (packages/shared/storage/contract.js) tag them domain:'core' on `machines`.
  upsertMachineRow: recordSync.upsertMachineRow,
  recordMachineProbe: recordSync.recordMachineProbe,
  deleteMachineRow: recordSync.deleteMachineRow,
  // The 60 s host
  // sample write. It joins this map for the same reason the three rows above did — the tick must
  // not put an insert+purge on the main thread — and its OP_META row tags domain:'core' on
  // `host_samples` (lib/db-domains.js CTM_WRITE_OPS carries the same name).
  recordHostSample: recordSync.recordHostSample,
  // The
  // machine-owned settings write, the roster replacement, and the leave() sweep. All three are
  // single-domain 'core' mutations over `machines`/`machine_self`, so they join this map for the
  // same main-thread reason as the rows above; lib/db-domains.js CTM_WRITE_OPS and
  // packages/shared/storage/contract.js OP_META carry the matching names.
  setMachineSelf: recordSync.setMachineSelf,
  replaceRosterMachines: recordSync.replaceRosterMachines,
  deleteAllMachineRows: recordSync.deleteAllMachineRows,
  // The three
  // pairing-offer writes. They join this map for the same main-thread reason as the rows above —
  // `machine_pairing_offers` is domain 'core' (lib/db-domain-tables.js), and each op's OP_META row in
  // packages/shared/storage/contract.js carries the matching kind:'write' + tables:['machine_pairing_offers'].
  // `listLivePairingOffers` is the bounded read beside them and is deliberately NOT here.
  insertPairingOffer: recordSync.insertPairingOffer,
  markPairingOfferRedeemed: recordSync.markPairingOfferRedeemed,
  burnLivePairingOffers: recordSync.burnLivePairingOffers,
  seedHostedWorkspaceBindings: recordSync.seedHostedWorkspaceBindings,
  updateStartupTaskWorkspaceMapping: updateStartup.updateStartupTaskWorkspaceMapping,
  repointStartupTaskWorkspace: updateStartup.repointStartupTaskWorkspace,
  enqueueSyncOutbox: recordSync.enqueueSyncOutbox,
  markSyncOutboxDeliveredThrough: recordSync.markSyncOutboxDeliveredThrough,
  recordSyncOutboxServed: recordSync.recordSyncOutboxServed,
  reconcileSyncOutbox: updateStartup.reconcileSyncOutbox,
  pruneSyncOutbox: recordSync.pruneSyncOutbox,
  // The configured-box outbox drain's OWN owner mutation — one bounded
  // PK-range batch per call, so the core writer is released between batches instead of being held for
  // the whole sweep (an earlier version ran every batch inside pruneSyncOutbox's one call). Same inline-arrow,
  // handle-resolving shape as insertProbeReceipt above; the gate (drain released + population
  // configured) lives in lib/core-db-retention.js drainSyncOutboxBatch.
  drainSyncOutboxBatch: (options) => coreDbRetention.drainSyncOutboxBatch(writeLock.dbFor('sync_outbox'), { ...options, populationConfigured: syncOutbox._populationHistoryConfigured() }),
  // The population-history journal's compaction sweep is driven as
  // its OWN owner mutation — ONE bounded batch per call (scan ≤ maxScanRows rows of one descending
  // source_seq window AND delete the superseded ones), so the core writer is released between calls
  // instead of being held for a whole sweep. Reuses the compaction rule verbatim
  // (lib/storage/population-history-compaction.js `compactionBatchCall`). Same inline-arrow,
  // handle-resolving shape as drainSyncOutboxBatch above; the release gate (CORE_DB_RETENTION_RELEASED)
  // lives there, in `retentionReleased`.
  // Required at the top of this file (see the `populationHistoryCompaction` require above).
  compactPopulationHistoryBatch: (options) => populationHistoryCompaction.compactionBatchCall(writeLock.dbFor('population_history_entries'), options),
  createSyncResyncSnapshot: updateStartup.createSyncResyncSnapshot,
  applySyncSnapshot: setSession.applySyncSnapshot,
  applySyncEntries: setSession.applySyncEntries,
  applySyncPurgeCommand: recordSync.applySyncPurgeCommand,
  recordSyncPeerConflict: recordSync.recordSyncPeerConflict,
  offerStoppedSessionHandoff: updateStartup.offerStoppedSessionHandoff,
  importHostedMigrationPack: pupsertSession.importHostedMigrationPack,
  addStartupTask: updateStartup.addStartupTask,
  updateStartupTaskLabel: updateStartup.updateStartupTaskLabel,
  updateStartupTaskTitle: updateStartup.updateStartupTaskTitle,
  updateStartupTaskMcpProfile: updateStartup.updateStartupTaskMcpProfile,
  updateStartupTaskClaudeSession: updateStartup.updateStartupTaskClaudeSession,
  updateStartupTaskAgentSession: updateStartup.updateStartupTaskAgentSession,
  updateStartupTaskBranch: updateStartup.updateStartupTaskBranch,
  updateStartupTaskCwd: updateStartup.updateStartupTaskCwd,
  updateStartupTaskAttentionDismissal: updateStartup.updateStartupTaskAttentionDismissal,
  updateStartupTaskLifecycle: updateStartup.updateStartupTaskLifecycle,
  backfillMemdaStartupTaskActivity: updateStartup.backfillMemdaStartupTaskActivity,
  markStartupTaskUserPromptInput: normalizeReview.markStartupTaskUserPromptInput,
  removeStartupTask: updateStartup.removeStartupTask,
  markStartupTaskExited: updateStartup.markStartupTaskExited,
  markStartupTaskParked: updateStartup.markStartupTaskParked,
  reviveStartupTask: updateStartup.reviveStartupTask,
  heartbeatStartupTasks: updateStartup.heartbeatStartupTasks,
  clearStartupTasks: updateStartup.clearStartupTasks,
  createSessionWithStartupTask: getSession4.createSessionWithStartupTask,
  appendScrollbackBatch: listSession.appendScrollbackBatch,
  cleanupScrollbackChunkSeqIntegrity: listSession.cleanupScrollbackChunkSeqIntegrity,
  clearScrollback: ploadScrollback.clearScrollback,
  setScrollbackIdentity: ploadScrollback.setScrollbackIdentity,
  prepareScrollbackForSession: ploadScrollback.prepareScrollbackForSession,
  createHook: ploadScrollback.createHook,
  deleteHook: ploadScrollback.deleteHook,
  toggleHook: ploadScrollback.toggleHook,
  upsertAnalysisFts: ploadScrollback.upsertAnalysisFts,
  backfillFts: ploadScrollback.backfillFts,
  replaceSessionMessages: getSession.replaceSessionMessages,
  runContentRowsBackfillSweep: getSession2.runContentRowsBackfillSweep,
  retireLegacyStores: getSession2.retireLegacyStores,
  runVacuum: pcreateBackup.runVacuum,
  quickCheckDomainFile: writeLock.quickCheckDomainFile,
  beginSessionWorkspaceEpoch: S.sessionWorkspaceActivityStore.beginSessionWorkspaceEpoch,
  applySessionWorkspaceActivity: S.sessionWorkspaceActivityStore.applySessionWorkspaceActivity,
  readSessionWorkspaceTracking: S.sessionWorkspaceActivityStore.readSessionWorkspaceTracking,
  revalidateSessionWorkspaceSelection: S.sessionWorkspaceActivityStore.revalidateSessionWorkspaceSelection,
  bindSessionWorkspaceActivitySource: S.sessionWorkspaceActivityStore.bindSessionWorkspaceActivitySource,
  upsertSkillUsage: getSession3.upsertSkillUsage,
  upsertSession: pupsertSession.upsertSession,
  upsertAgentSessionIdentity: setSession.upsertAgentSessionIdentity,
  recordResumeLineage: S.recordResumeLineage,
  setSessionStar: setSession.setSessionStar,
  repairCodexSessionMetadataFromConversations: getSession4.repairCodexSessionMetadataFromConversations,
  repairCodexRolloutAgentIdentities: getSession4.repairCodexRolloutAgentIdentities,
  detachPromotedProviderChildSessions: getSession3.detachPromotedProviderChildSessions,
  deleteCtmSession: getSession4.deleteCtmSession,
  deleteAgentSessionIdentity: getSession4.deleteAgentSessionIdentity,
  clearScrollbackIdentities: getSession4.clearScrollbackIdentities,
  autoTagAllPrompts: getSession3.autoTagAllPrompts,
  invalidateSessionCachesForIds: getSession3.invalidateSessionCachesForIds,
  cleanupOrphanScrollbackIdentities: getSession3.cleanupOrphanScrollbackIdentities,
  deleteAgentSessionForCtm: getSession3.deleteAgentSessionForCtm,
  reapGhostSessions: getSession3.reapGhostSessions,
  createHostedMigrationPack: updateStartup.createHostedMigrationPack,
  copyLiveDatabaseTo: pcreateBackup.copyLiveDatabaseTo,
  // Conversation change feed: the ACK
  // is a write on the firehose file, so it crosses to the DB-owner worker through the
  // same closed mutation surface as every other firehose write.
  ackConversationChanges: (payload) => S.conversationChangeFeed.ackConversationChanges(
    writeLock.dbFor('conversation_projection_outbox_v2'), payload,
  ),
  // /api/sync/conversation/v2/* run here, never in the request zone.
  conversationSyncVector: (opts) => require('../../lib/conversation-sync').ownerVector(writeLock.dbFor('conversation_text_items_v2'), opts),
  conversationSyncChanges: (opts) => require('../../lib/conversation-sync').ownerChanges(writeLock.dbFor('conversation_text_items_v2'), opts),
  conversationSyncApply: (opts) => require('../../lib/conversation-sync').ownerApply(writeLock.dbFor('conversation_text_items_v2'), opts),
});

S.__module.exports = {
  ...S.terminalDraftDeliveryActions,
  setErrorSink: syncOutbox.setErrorSink,
  SESSION_DIAGNOSTIC_TOTAL_CAP,
  SESSION_DIAGNOSTIC_PROTECTED_RESERVE,
  SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE,
  SESSION_DIAGNOSTIC_SEAM_RESERVE,
  SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE,
  MigrationFailedError: S.MigrationFailedError,
  migrateSchemaIfNeeded: migrateTo.migrateSchemaIfNeeded,
  // The durable-command lane:
  // exported so a test can assert the REAL encoder maps the durable
  // command lane's stamped option-scope strings onto real, distinct bits
  // (not just that a mocked db module received a field).
  _approvalOptionFlags: listApproval._approvalOptionFlags,
  _setMigrationStepForTests: migrateTo._setMigrationStepForTests,
  _resetMigrationStepsForTests: getSession3._resetMigrationStepsForTests,
  _getMigrationLadderInfo: migrateTo._getMigrationLadderInfo,
  // Canonical filename for tools/migrate.js; avoids a second DEFAULT_DB_PATH basename.
  CTM_DB_FILENAME: path.basename(S.DEFAULT_DB_PATH),
  initDb: listSession.initDb, connectDb: runtimeKernel.connectDb, getDb: syncOutbox.getDb, closeDb: pcreateBackup.closeDb, getDbPath: () => S.currentDbPath, getBackupDir: () => S.BACKUP_DIR, getBackupDirInfo: migrateTo2.getBackupDirInfo, getHostedBackupStatus: pcreateBackup.getHostedBackupStatus, setBackupDir: recordSync.setBackupDir, moveBackupsToDir: syncOutbox.moveBackupsToDir, flushWal: recordSync.flushWal, resolveGitRoot: syncOutbox.resolveGitRoot, getBackupRetentionDays: syncOutbox.getBackupRetentionDays, setBackupRetentionDays: syncOutbox.setBackupRetentionDays, cleanOldBackups: pcreateBackup.cleanOldBackups,
  getDomainDb: writeLock.getDomainDb,
  getBaseDbPath: syncOutbox.getBaseDbPath,
  setBaseDbPath: syncOutbox.setBaseDbPath,
  isDomainFlipped: writeLock.isDomainFlipped,
  dbFor: writeLock.dbFor, ensureTableSchema: writeLock.ensureTableSchema, getRoutedDb: writeLock.getRoutedDb,
  enqueueOwnerWrite: writeLock.enqueueOwnerWrite, drainOwnerWrites: writeLock.drainOwnerWrites, getOwnerWriteQueueStatus: writeLock.getOwnerWriteQueueStatus,
  getWriteLockStats: writeLock.getWriteLockStats, resetWriteLockStats: writeLock.resetWriteLockStats,
  getStorageRisk: pquickCheck.getStorageRisk,
  getDirectShadowStats: getSession4.getDirectShadowStats,
  DB_OWNER_MUTATION_ACTIONS: S.DB_OWNER_MUTATION_ACTIONS, runDbOwnerMutationAction: getSession4.runDbOwnerMutationAction, getCodingSessionModelState: S.getCodingSessionModelState, bindCodingSessionModelState: S.bindCodingSessionModelState, persistCodingSessionModelObservation: S.persistCodingSessionModelObservation,
  reserveCodingSessionGeneration: S.reserveCodingSessionGeneration, adoptCodingSessionModelOwner: S.adoptCodingSessionModelOwner,
  ...S.usageAccountingStore.dbExports,
  invalidateSessionCachesForIds: getSession3.invalidateSessionCachesForIds, cleanupOrphanScrollbackIdentities: getSession3.cleanupOrphanScrollbackIdentities, deleteAgentSessionForCtm: getSession3.deleteAgentSessionForCtm, reapGhostSessions: getSession3.reapGhostSessions,
  getSqliteDriverStatus: S.getSqliteDriverStatus,
  ensureRuntimeKernelTables: migrateTo.ensureRuntimeKernelTables,
  _getRuntimeKernelTablesCallCountForTest: () => S._ensureRuntimeKernelTablesCallCountForTest,
  _resetRuntimeKernelTablesCallCountForTest: migrateTo._resetRuntimeKernelTablesCallCountForTest,
  appendRuntimeEvent: parseRuntime.appendRuntimeEvent, appendRuntimeEventsBatch: parseRuntime.appendRuntimeEventsBatch, listRuntimeEvents: parseRuntime.listRuntimeEvents, hasRuntimeEvents: parseRuntime.hasRuntimeEvents, latestRuntimeEventOfTypes: parseRuntime.latestRuntimeEventOfTypes, summarizeRuntimeTokenUsage: parseRuntime.summarizeRuntimeTokenUsage,
  appendSessionRuntimeShadowObservation: S.DB_OWNER_MUTATION_ACTIONS.appendSessionRuntimeShadowObservation,
  appendSessionRuntimeAuthorityObservation: S.DB_OWNER_MUTATION_ACTIONS.appendSessionRuntimeAuthorityObservation,
  upsertRuntimeTurn: parseRuntime.upsertRuntimeTurn, getRuntimeTurn: parseRuntime.getRuntimeTurn, listRuntimeTurns: parseRuntime.listRuntimeTurns,
  insertRuntimeInputEnvelopeIfAbsent: parseRuntime.insertRuntimeInputEnvelopeIfAbsent, upsertRuntimeInputEnvelope: parseRuntime.upsertRuntimeInputEnvelope, updateRuntimeInputEnvelope: parseRuntime.updateRuntimeInputEnvelope, getRuntimeInputEnvelope: parseRuntime.getRuntimeInputEnvelope, listRuntimeInputEnvelopes: parseRuntime.listRuntimeInputEnvelopes,
  upsertRuntimeRouteSnapshot: parseRuntime.upsertRuntimeRouteSnapshot, getLatestRuntimeRouteSnapshot: parseRuntime.getLatestRuntimeRouteSnapshot,
  upsertRuntimeApproval: parseRuntime.upsertRuntimeApproval, resolveRuntimeApproval: parseRuntime.resolveRuntimeApproval, expirePendingShadowRuntimeApprovalsBefore: parseRuntime.expirePendingShadowRuntimeApprovalsBefore,
  isRuntimeApprovalTerminal: parseRuntime.isRuntimeApprovalTerminal,
  listRuntimeApprovals: parseRuntime.listRuntimeApprovals, listPendingMemdaRuntimeApprovals: parseRuntime.listPendingMemdaRuntimeApprovals, listNonTerminalPtyRuntimeApprovals: parseRuntime.listNonTerminalPtyRuntimeApprovals,
  getSetting: migrateTo2.getSetting, getSettingsByPrefix: migrateTo2.getSettingsByPrefix, setSetting: recordSync.setSetting, deleteSetting: recordSync.deleteSetting,
  listReviewRepos: S.listReviewRepos, upsertReviewRepo: S.upsertReviewRepo, updateReviewRepoStatus: S.updateReviewRepoStatus, deleteReviewRepo: S.deleteReviewRepo,
  addSessionDiagnostic: S.addSessionDiagnostic, flushSessionDiagnostics: S.flushSessionDiagnostics, flushSessionMetadataUpdates: migrateTo2.flushSessionMetadataUpdates, listSessionDiagnostics: migrateTo2.listSessionDiagnostics,
  upsertRuntimeTask: migrateTo2.upsertRuntimeTask, updateRuntimeTask: migrateTo2.updateRuntimeTask, getRuntimeTask: migrateTo2.getRuntimeTask, listRuntimeTasks: migrateTo2.listRuntimeTasks, completeRuntimeTasksForTurn: migrateTo2.completeRuntimeTasksForTurn, deleteRuntimeTasksForSession: migrateTo2.deleteRuntimeTasksForSession,
  createPrompt: recordSync.createPrompt, updatePrompt: recordSync.updatePrompt, getPrompt: pclassifyDomain.getPrompt, listPrompts: pclassifyDomain.listPrompts, listChildPrompts: pclassifyDomain.listChildPrompts, setPromptParent: recordSync.setPromptParent, createGroupFromPrompts: recordSync.createGroupFromPrompts, deletePrompt: recordSync.deletePrompt, duplicatePrompt: recordSync.duplicatePrompt, reorderPrompts: preorderPrompts.reorderPrompts,
  getPromptVersions: pclassifyDomain.getPromptVersions, restorePromptVersion: pcreateBackup.restorePromptVersion,
  createFolder: pcreateBackup.createFolder, listFolders: pclassifyDomain.listFolders, updateFolder: pcreateBackup.updateFolder, deleteFolder: pcreateBackup.deleteFolder, reorderFolders: pcreateBackup.reorderFolders,
  saveImage: ploadScrollback.saveImage, saveImageDecoupled: ploadScrollback.saveImageDecoupled, getImage: pclassifyDomain.getImage, updateImageAnnotations: pclassifyDomain.updateImageAnnotations, listImages: pclassifyDomain.listImages, deleteImage: S.deleteImage,
  applyMediaJournalEntry: writeLock.applyMediaJournalEntry, listMediaUploadRequests: pclassifyDomain.listMediaUploadRequests, loadTerminalDraftRegistry: pclassifyDomain.loadTerminalDraftRegistry, hasTerminalDraftRequestCancellation: S.hasTerminalDraftRequestCancellation,
  listPurgedDraftAttachmentIds: writeLock.listPurgedDraftAttachmentIds,
  recordSessionImageRefs: pclassifyDomain.recordSessionImageRefs, recordSessionImageRefsOnHandle: pclassifyDomain.recordSessionImageRefsOnHandle, readSessionImageRefs: pclassifyDomain.readSessionImageRefs,
  createTerminalDraftImage: S.createTerminalDraftImage, cancelTerminalDraftRequest: S.cancelTerminalDraftRequest, applyTerminalDraftImage: ploadScrollback.applyTerminalDraftImage, getTerminalDraftImageInternal: pclassifyDomain.getTerminalDraftImageInternal, listTerminalDraftImages: pclassifyDomain.listTerminalDraftImages,
  assertLocalTerminalDraftOwner: pclassifyDomain.assertLocalTerminalDraftOwner, assertLocalTerminalDraftOwnerSync: pclassifyDomain.assertLocalTerminalDraftOwnerSync,
  listTerminalDraftImageRevisions: pclassifyDomain.listTerminalDraftImageRevisions, setTerminalDraftImageState: pclassifyDomain.setTerminalDraftImageState,
  beginTerminalDraftImageDelivery: pclassifyDomain.beginTerminalDraftImageDelivery, completeTerminalDraftImageDelivery: pclassifyDomain.completeTerminalDraftImageDelivery, reconcileStaleTerminalDraftImages: pclassifyDomain.reconcileStaleTerminalDraftImages,
  purgeTerminalDraftImage: pclassifyDomain.purgeTerminalDraftImage, pruneTerminalDraftImages: S.pruneTerminalDraftImages,
  createChain: listConversation.createChain, getChain: listConversation.getChain, listChains: listConversation.listChains, updateChain: listConversation.updateChain, deleteChain: listConversation.deleteChain,
  listPermissionRules: listConversation.listPermissionRules, upsertPermissionRule: listConversation.upsertPermissionRule, deletePermissionRule: listConversation.deletePermissionRule,
  listPermissionLog: listConversation.listPermissionLog, addPermissionLog: listConversation.addPermissionLog,
  setAlwaysAsk: listConversation.setAlwaysAsk,
  commitConversationDelta: listConversation.commitConversationDelta, repairConversationOrderKeys: listConversation.repairConversationOrderKeys, enrollConversationSource: listConversation.enrollConversationSource, getConversationSource: listConversation.getConversationSource, listConversationSourcesForSession: listConversation.listConversationSourcesForSession, listConversationSourceMembers: listConversation.listConversationSourceMembers, listConversationSourceManifest: listConversation.listConversationSourceManifest, projectSessionMetadata: pupsertSession.projectSessionMetadata,
  ensureConversationStoreV2: getSession4.ensureConversationStoreV2, commitConversationBatchV2: getSession4.commitConversationBatchV2, readConversationItemsV2: getSession4.readConversationItemsV2, getConversationCursorV2: getSession4.getConversationCursorV2, searchConversationItemsV2: getSession4.searchConversationItemsV2, verifyConversationFtsV2: getSession4.verifyConversationFtsV2, readSessionUserPrompts: getSession4.readSessionUserPrompts,
  listSessionRowMetadata: listConversation.listSessionRowMetadata, getSessionRowConversation: getSession.getSessionRowConversation, getSessionRowMetadata: getSession.getSessionRowMetadata, updateSessionModel: pcreateBackup.updateSessionModel, updateCodingSessionModel: pcreateBackup.updateCodingSessionModel,
  getSessionMessagesArray: getSession.getSessionMessagesArray, sessionContentRowsAvailable: getSession.sessionContentRowsAvailable, getSessionRowSourceCursorState: getSession.getSessionRowSourceCursorState, seedRowCursorRegistry: getSession.seedRowCursorRegistry, sessionRowsBackfillPending: getSession.sessionRowsBackfillPending, getSessionMessageRowsDensity: getSession.getSessionMessageRowsDensity, getSessionMessagesPage: getSession.getSessionMessagesPage, getSessionMessagesTurnPage: getSession2.getSessionMessagesTurnPage, countSessionMessageRows: getSession.countSessionMessageRows, getSessionRowRegistryFreshness: getSession2.getSessionRowRegistryFreshness, setSessionRowsShadowRepairReader: getSession.setSessionRowsShadowRepairReader, markRowCursorRegistryFullySeeded: getSession.markRowCursorRegistryFullySeeded,
  runContentRowsBackfillSweep: getSession2.runContentRowsBackfillSweep, getSessionRowsStatus: getSession2.getSessionRowsStatus, retireLegacyStores: getSession2.retireLegacyStores, runVacuum: pcreateBackup.runVacuum, quickCheckDomainFile: writeLock.quickCheckDomainFile, _hasSqliteHeader: pquickCheck._hasSqliteHeader, // _hasSqliteHeader is a test-only export (the lock oracle test drives the real body; db.js is line-frozen, so it rides this line)
  runConversationSourceMigration: migrateTo.runConversationSourceMigration,
  advanceDomainSplitMigration: migrateTo.advanceDomainSplitMigration,
  updateSessionTokens: pupsertSession.updateSessionTokens, getSessionTokens: getSession3.getSessionTokens, selectSessionTokensRow: getSession3.selectSessionTokensRow,
  updateSessionLastFootprint: pcreateBackup.updateSessionLastFootprint, getSessionLastFootprint: listConversation.getSessionLastFootprint,
  resolveTitleText: listConversation.resolveTitleText,
  getSessionTitle: getSession4.getSessionTitle, setSessionTitle: setSession.setSessionTitle, isSessionUserRenamed: getSession4.isSessionUserRenamed, getAllSessionTitles: listConversation.getAllSessionTitles,
  createTemplate: runMigrations2.createTemplate, listTemplates: runMigrations2.listTemplates, getTemplate: runMigrations2.getTemplate, deleteTemplate: runMigrations2.deleteTemplate,
  trackPromptUsage: runMigrations2.trackPromptUsage, getPromptUsageStats: recordSync.getPromptUsageStats,
  checkpointWal: pcreateBackup.checkpointWal, checkpointWalOrThrow: pcreateBackup.checkpointWalOrThrow, shrinkMemory: pcreateBackup.shrinkMemory, setWalCheckpointRunner: recordSync.setWalCheckpointRunner, setBackupRunner: pcreateBackup.setBackupRunner, getBackupRunnerStats: pcreateBackup.getBackupRunnerStats, createBackup: pcreateBackup.createBackup, createBackupFromPath: pcreateBackup.createBackupFromPath, getBackupSourceSetBytes: pcreateBackup.getBackupSourceSetBytes, discardBackupSet: pcreateBackup.discardBackupSet, copyLiveDatabaseTo: pcreateBackup.copyLiveDatabaseTo, createBackupSync: pcreateBackup.createBackupSync, listBackups: pcreateBackup.listBackups, listBackupsAsync: pcreateBackup.listBackupsAsync, restoreBackup: listSession.restoreBackup, deleteBackup: pcreateBackup.deleteBackup, startDailyBackup: pcreateBackup.startDailyBackup,
  listPromptPurgeBackupVersions: pcreateBackup.listPromptPurgeBackupVersions, deletePromptPurgeBackupVersion: pcreateBackup.deletePromptPurgeBackupVersion,
  createPromptPurgeBackupBaseline: pcreateBackup.createPromptPurgeBackupBaseline, restoreAndVerifyPromptPurgeBackupAbsent: pcreateBackup.restoreAndVerifyPromptPurgeBackupAbsent,
  declaredIndexStatements: migrateTo.declaredIndexStatements, _ensureDeclaredIndexes: migrateTo._ensureDeclaredIndexes,
  _discardStaleSessionReplicaOnHandle: currentHosted._discardStaleSessionReplicaOnHandle,
  _deletePromptFtsOnHandle: syncOutbox._deletePromptFtsOnHandle,
  _handleLegacyBackfillFailure: syncOutbox._handleLegacyBackfillFailure,
  _getSchemaVersionOnHandle: migrateTo._getSchemaVersionOnHandle,
  _startupTaskColumns: listConversation._startupTaskColumns,
  _resetStartupTaskColumnCache: listConversation._resetStartupTaskColumnCache,
  _agentSessionColumns: runMigrations2._agentSessionColumns,
  _resetAgentSessionColumnCache: listConversation._resetAgentSessionColumnCache,
  _startupTaskRawOnHandle: normalizeReview._startupTaskRawOnHandle,
  saveQueue: queueTimestamp.saveQueue, loadQueue: queueTimestamp.loadQueue, loadAllQueues: queueTimestamp.loadAllQueues, loadRecoverableDeferredQueues: queueTimestamp.loadRecoverableDeferredQueues, deleteQueueDb: queueTimestamp.deleteQueueDb,
  listPermRules: listConversation.listPermRules, addPermRule: listConversation.addPermRule, removePermRule: listConversation.removePermRule,
  setPermRuleExceptions: listConversation.setPermRuleExceptions,
  listAutoApprovals: queueTimestamp.listAutoApprovals, upsertAutoApproval: queueTimestamp.upsertAutoApproval, toggleAutoApproval: queueTimestamp.toggleAutoApproval, deleteAutoApproval: queueTimestamp.deleteAutoApproval, getEnabledAutoApprovals: queueTimestamp.getEnabledAutoApprovals,
  listApprovalRules: queueTimestamp.listApprovalRules, upsertApprovalRule: queueTimestamp.upsertApprovalRule, findApprovalRuleBySignature: queueTimestamp.findApprovalRuleBySignature, toggleApprovalRule: queueTimestamp.toggleApprovalRule, deleteApprovalRule: queueTimestamp.deleteApprovalRule, incrementApprovalRuleMatch: listApproval.incrementApprovalRuleMatch,
  addApprovalDecision: listApproval.addApprovalDecision, listApprovalDecisions: listApproval.listApprovalDecisions, getApprovalDecisionsByIds: listApproval.getApprovalDecisionsByIds, supersedeHeldApprovalDecision: S.supersedeHeldApprovalDecision, expireStaleHeldApprovalDecision: S.expireStaleHeldApprovalDecision, resolveApprovalDecision: listApproval.resolveApprovalDecision, getPendingEscalations: listApproval.getPendingEscalations,
  getRepeatApprovalState: listApproval.getRepeatApprovalState,
  overlayActiveApprovalRows: listApproval.overlayActiveApprovalRows, applyActiveApprovalMutation: S.applyActiveApprovalMutation,
  claimMemdaPermissionResolution: listApproval.claimMemdaPermissionResolution, commitMemdaPermissionResolution: listApproval.commitMemdaPermissionResolution, expireOpenMemdaPermissions: listApproval.expireOpenMemdaPermissions, listForwardingMemdaPermissionResolutions: listApproval.listForwardingMemdaPermissionResolutions,
  addApprovalObservation: listApproval.addApprovalObservation, addApprovalObservationsBatch: listApproval.addApprovalObservationsBatch, listApprovalObservations: listApproval.listApprovalObservations, pruneApprovalObservations: listApproval.pruneApprovalObservations, pruneApprovalAiRefinementRules: listApproval.pruneApprovalAiRefinementRules,
  getApprovalRescuePattern: listApproval.getApprovalRescuePattern, saveApprovalRescuePattern: listApproval.saveApprovalRescuePattern, listApprovalRescuePatterns: listApproval.listApprovalRescuePatterns,
  getApprovalAiRefinementRule: listApproval.getApprovalAiRefinementRule, saveApprovalAiRefinementRule: listApproval.saveApprovalAiRefinementRule, listApprovalAiRefinementRules: listApproval.listApprovalAiRefinementRules,
  findActiveApprovalAiRefinementRules: normalizeReview.findActiveApprovalAiRefinementRules, saveApprovalAiRefinementWarning: normalizeReview.saveApprovalAiRefinementWarning, listApprovalAiRefinementWarnings: normalizeReview.listApprovalAiRefinementWarnings,
  createReview: normalizeReview.createReview, getReview: normalizeReview.getReview, listReviews: normalizeReview.listReviews, updateReview: normalizeReview.updateReview, deleteReview: normalizeReview.deleteReview,
  addReviewComment: normalizeReview.addReviewComment, updateReviewComment: normalizeReview.updateReviewComment, deleteReviewComment: normalizeReview.deleteReviewComment,
  upsertSessionAnalysis: ploadScrollback.upsertSessionAnalysis, getSessionAnalysis: normalizeReview.getSessionAnalysis, getAllSessionAnalyses: normalizeReview.getAllSessionAnalyses, getSessionAnalysisCount: normalizeReview.getSessionAnalysisCount,
  deleteSessionAnalysis: ploadScrollback.deleteSessionAnalysis, deleteStaleAnalyses: ploadScrollback.deleteStaleAnalyses,
  replaceInsightGroups: normalizeReview.replaceInsightGroups, listInsightGroups: normalizeReview.listInsightGroups,
  replaceInsightSkills: normalizeReview.replaceInsightSkills, listInsightSkills: normalizeReview.listInsightSkills,
  replaceInsightRecommendations: normalizeReview.replaceInsightRecommendations, listInsightRecommendations: normalizeReview.listInsightRecommendations,
  startAnalysisRun: normalizeReview.startAnalysisRun, completeAnalysisRun: normalizeReview.completeAnalysisRun, getLastAnalysisRun: normalizeReview.getLastAnalysisRun,
  getInsightsData: normalizeReview.getInsightsData,
  upsertSessionModelPreference: normalizeReview.upsertSessionModelPreference, getSessionModelPreference: normalizeReview.getSessionModelPreference, clearSessionModelPreference: normalizeReview.clearSessionModelPreference,
  getSessionLeadEffort: S.sessionLeadEffortStore.get, setSessionLeadEffort: S.sessionLeadEffortStore.set, deleteSessionLeadEffort: S.sessionLeadEffortStore.remove, recordSessionEditPath: (...args) => S.sessionEditPathsStore.record(...args), programStoreMutate: (op, args) => S.programStore.mutate(op, args), hubRoleStoreMutate: (op, args) => S.hubRoleStore.mutate(op, args), laneTrialStoreMutate: (op, args) => S.laneTrialStore.mutate(op, args), laneReviewStoreMutate: (op, args) => S.laneReviewStore.mutate(op, args), // The hub role's seven-op owner surface (no SQL on the serving thread) // The final-review store's four-op owner surface (aliases S.DB_OWNER_MUTATION_ACTIONS.laneReviewStoreMutate) // The lane-trial store's five-op owner surface (aliases S.DB_OWNER_MUTATION_ACTIONS.laneTrialStoreMutate)
  // The lane-probe door's receipt write, on the
  // same exported surface every other owner mutation uses (aliases S.DB_OWNER_MUTATION_ACTIONS.insertProbeReceipt).
  insertProbeReceipt: S.DB_OWNER_MUTATION_ACTIONS.insertProbeReceipt,
  populationHistoryMutate: (op, args) => S.populationHistoryStore.mutate(op, args), // The linear history journal's nine-op owner surface
  // The turn-route ledger, on the SAME exported surface every other owner mutation
  // uses — db-owner-client's Proxy routes `db.<action>` through the DB-owner worker whenever the name
  // is a key of DB_OWNER_MUTATION_ACTIONS, so the serving process never writes the ledger itself.
  recordTurnRouteDecision: S.DB_OWNER_MUTATION_ACTIONS.recordTurnRouteDecision,
  recordTurnRouteToolCall: S.DB_OWNER_MUTATION_ACTIONS.recordTurnRouteToolCall,
  recordTurnRouteEditPath: S.DB_OWNER_MUTATION_ACTIONS.recordTurnRouteEditPath,
  // The injection ledger's two owner writes on the same exported surface. NOTE: a new
  // db-owner mutation action needs an OP_META routing row (Gate 2g) in packages/shared/storage/contract.js,
  // beside the `recordTurnRoute*` rows. (The former byte-identical vendored twin at
  // packages/agent/shared/storage/contract.js was removed; there is now only this
  // one file to update.)
  recordMemoryInjection: S.DB_OWNER_MUTATION_ACTIONS.recordMemoryInjection,
  markMemoryInjectionDelivery: S.DB_OWNER_MUTATION_ACTIONS.markMemoryInjectionDelivery,
  getSessionLeadModel: S.sessionLeadModelStore.get, setSessionLeadModel: S.sessionLeadModelStore.set,
  // The restore path's read of
  // the durable no-echo scan offset, beside the pin row and on the same core handle — the caller
  // (provider-process/parts/01-read-codex.js) probes `typeof dbModule.getLeadModelPinScan`, so a
  // checkout without this line simply scans from 0. The WRITE half (`recordLeadModelPinScan`) is
  // deliberately NOT bound here yet: an owner-routed write needs an OP_META routing row in
  // packages/shared/storage/ctm-domain-operation-contract.js (Gate 2g), and a local sync write on the
  // serving thread is what that gate exists to prevent.
  getLeadModelPinScan: S.sessionLeadModelStore.getScan,
  recordLeadModelPinScan: S.DB_OWNER_MUTATION_ACTIONS.recordLeadModelPinScan,
  // The restore-time insert-if-absent writer (the third, weakest pin writer).
  insertSessionLeadModelIfAbsent: S.sessionLeadModelStore.insertIfAbsent,
  deleteSessionLeadModel: S.sessionLeadModelStore.remove,
  getSessionLeadRoute: S.sessionLeadRouteStore.get, setSessionLeadRoute: S.sessionLeadRouteStore.set, deleteSessionLeadRoute: S.sessionLeadRouteStore.remove,
  getCodingModelTransition: S.leadModelTransitionStore.get,
  getActiveCodingModelTransitionForSession: S.leadModelTransitionStore.getActiveForSession, getCodingModelTransitionsForThread: S.leadModelTransitionStore.listForThread,
  recordLeadRouteLaunchOwnership: getSession3.recordLeadRouteLaunchOwnership,
  getCodingModelTransitionStagedToken: S.leadModelTransitionStore.getStagedToken,
  // The bounded owner-side approved-intent read. Synchronous BY DESIGN — it is the DB-owner
  // worker's op body (workers/db-owner-worker.js `getSessionModelIntent`), never a serving-thread
  // read path. It is NOT a DB_OWNER_MUTATION_ACTIONS entry and exposes no writer.
  getSessionModelIntent: (ctmSessionId) => S.sessionModelIntentStore.get(ctmSessionId),
  saveCodingModelProfile: S.DB_OWNER_MUTATION_ACTIONS.saveCodingModelProfile,
  beginCodingModelTransition: S.DB_OWNER_MUTATION_ACTIONS.beginCodingModelTransition,
  advanceCodingModelTransition: S.DB_OWNER_MUTATION_ACTIONS.advanceCodingModelTransition,
  commitCodingModelTransition: S.DB_OWNER_MUTATION_ACTIONS.commitCodingModelTransition,
  recordCodingModelTransitionFork: S.DB_OWNER_MUTATION_ACTIONS.recordCodingModelTransitionFork,
  stageSessionLeadToken: S.DB_OWNER_MUTATION_ACTIONS.stageSessionLeadToken,
  clearStagedSessionLeadToken: S.DB_OWNER_MUTATION_ACTIONS.clearStagedSessionLeadToken,
  upsertDelegatePrefMirrorFromLadder: S.DB_OWNER_MUTATION_ACTIONS.upsertDelegatePrefMirrorFromLadder,
  setSessionSubagentPickLaunch: S.DB_OWNER_MUTATION_ACTIONS.setSessionSubagentPickLaunch,
  deleteOwnedSessionSubagentPickLaunch: S.DB_OWNER_MUTATION_ACTIONS.deleteOwnedSessionSubagentPickLaunch,
  deleteDelegatePrefMirrorSession: S.DB_OWNER_MUTATION_ACTIONS.deleteDelegatePrefMirrorSession,
  getSessionLeadToken: S.sessionLeadTokenStore.get, setSessionLeadToken: S.sessionLeadTokenStore.set, deleteSessionLeadToken: S.sessionLeadTokenStore.remove,
  delegatePrefMirror: S.delegatePrefMirrorStore,
  upsertSessionSmartRoutingPreference: normalizeReview.upsertSessionSmartRoutingPreference,
  upsertSessionSurfacePreference: normalizeReview.upsertSessionSurfacePreference, getSessionSurfacePreference: normalizeReview.getSessionSurfacePreference, clearSessionSurfacePreference: normalizeReview.clearSessionSurfacePreference,
  upsertSmartRoutingSummary: normalizeReview.upsertSmartRoutingSummary, getSmartRoutingSummary: normalizeReview.getSmartRoutingSummary, listSmartRoutingSummaries: getSession3.listSmartRoutingSummaries, getSmartRoutingSummaryRefreshInput: getSession.getSmartRoutingSummaryRefreshInput,
  _getSmartRoutingSummaryFingerprint: getSession._getSmartRoutingSummaryFingerprint,
  getOrCreateInstanceIdentity: currentHosted.getOrCreateInstanceIdentity, withBoundedIdentityLock: currentHosted.withBoundedIdentityLock, getHostedIdentityState: currentHosted.getHostedIdentityState, getCurrentHostedInstanceId: currentHosted.getCurrentHostedInstanceId, getCurrentHostedInstanceIdStrict: currentHosted.getCurrentHostedInstanceIdStrict, getHostedSyncSchemaStatus: writeLock.getHostedSyncSchemaStatus, isSameOwnerLineage: currentHosted.isSameOwnerLineage, getOwnerLineageComponent: currentHosted.getOwnerLineageComponent, restampOwnerLineage: currentHosted.restampOwnerLineage, retirePoisonedApprovalRules: queueTimestamp.retirePoisonedApprovalRules, registerInstanceIdentityInvalidator: syncOutbox.registerInstanceIdentityInvalidator,
  acquireLease: currentHosted.acquireLease, renewLease: currentHosted.renewLease, inspectLease: writeLock.inspectLease, transferLease: currentHosted.transferLease, transferSessionOwnership: currentHosted.transferSessionOwnership,
  listHostedWorkspaceBindings: currentHosted.listHostedWorkspaceBindings, upsertHostedWorkspaceBinding: recordSync.upsertHostedWorkspaceBinding, seedHostedWorkspaceBindings: recordSync.seedHostedWorkspaceBindings,
  updateStartupTaskWorkspaceMapping: updateStartup.updateStartupTaskWorkspaceMapping, repointStartupTaskWorkspace: updateStartup.repointStartupTaskWorkspace,
  _syncFeatureEnabled: syncOutbox._syncFeatureEnabled,
  enqueueSyncOutbox: recordSync.enqueueSyncOutbox, listSyncOutbox: applySync.listSyncOutbox, markSyncOutboxDeliveredThrough: recordSync.markSyncOutboxDeliveredThrough, recordSyncOutboxServed: recordSync.recordSyncOutboxServed, getSyncOutboxDeliveredSeq: applySync.getSyncOutboxDeliveredSeq, reconcileSyncOutbox: updateStartup.reconcileSyncOutbox, pruneSyncOutbox: recordSync.pruneSyncOutbox, drainSyncOutboxBatch: S.DB_OWNER_MUTATION_ACTIONS.drainSyncOutboxBatch, compactPopulationHistoryBatch: S.DB_OWNER_MUTATION_ACTIONS.compactPopulationHistoryBatch,
  // Hub machine registry (lib/machine-registry.js): read + the three writes it takes so
  // far (register/enable, probe outcome, unregister). Handles resolve via getDomainDb('core').
  listMachineRows: migrateTo2.listMachineRows, upsertMachineRow: recordSync.upsertMachineRow, recordMachineProbe: recordSync.recordMachineProbe, deleteMachineRow: recordSync.deleteMachineRow, _ensureMachineRegistrySchema: currentHosted._ensureMachineRegistrySchema,
  // The host-sample pair. `recordHostSample` is a DB_OWNER_MUTATION_ACTIONS entry
  // (above); `listHostSamples` is the bounded read beside it, both on the domain-'core' handle.
  recordHostSample: recordSync.recordHostSample, listHostSamples: migrateTo2.listHostSamples,
  recordPeerHostSamples: (args) => S.peerHostHistoryStore.recordPeerHostSamples(args),
  readPeerHostHistory: (args) => S.peerHostHistoryStore.readPeerHostHistory(args),
  // The machine-owned settings read/write, the roster replacement and the
  // leave() sweep — all on the domain-'core' handle beside the registry pair above.
  getMachineSelf: migrateTo2.getMachineSelf, setMachineSelf: recordSync.setMachineSelf, replaceRosterMachines: recordSync.replaceRosterMachines, deleteAllMachineRows: recordSync.deleteAllMachineRows,
  // The pairing-offer trio (DB_OWNER_MUTATION_ACTIONS entries above) plus its read —
  // all on the domain-'core' handle beside the machine rows.
  insertPairingOffer: recordSync.insertPairingOffer, markPairingOfferRedeemed: recordSync.markPairingOfferRedeemed, burnLivePairingOffers: recordSync.burnLivePairingOffers, listLivePairingOffers: migrateTo2.listLivePairingOffers,
  createSyncResyncSnapshot: updateStartup.createSyncResyncSnapshot, createSyncLocalSnapshot: updateStartup.createSyncLocalSnapshot, applySyncSnapshot: setSession.applySyncSnapshot, applySyncEntries: setSession.applySyncEntries, validateSyncEntries: applySync.validateSyncEntries, applySyncPurgeCommand: recordSync.applySyncPurgeCommand,
  getSessionContentGeneration: applySync.getSessionContentGeneration, getSyncHighWaterMark: applySync.getSyncHighWaterMark, getOpenSyncGapConflict: applySync.getOpenSyncGapConflict, recordSyncPeerConflict: recordSync.recordSyncPeerConflict, offerStoppedSessionHandoff: updateStartup.offerStoppedSessionHandoff,
  createHostedMigrationPack: updateStartup.createHostedMigrationPack, importHostedMigrationPack: pupsertSession.importHostedMigrationPack,
  addStartupTask: updateStartup.addStartupTask, updateStartupTaskLabel: updateStartup.updateStartupTaskLabel, updateStartupTaskTitle: updateStartup.updateStartupTaskTitle, updateStartupTaskMcpProfile: updateStartup.updateStartupTaskMcpProfile, updateStartupTaskClaudeSession: updateStartup.updateStartupTaskClaudeSession, updateStartupTaskAgentSession: updateStartup.updateStartupTaskAgentSession, updateStartupTaskBranch: updateStartup.updateStartupTaskBranch, updateStartupTaskCwd: updateStartup.updateStartupTaskCwd, updateStartupTaskAttentionDismissal: updateStartup.updateStartupTaskAttentionDismissal, updateStartupTaskLifecycle: updateStartup.updateStartupTaskLifecycle, backfillMemdaStartupTaskActivity: updateStartup.backfillMemdaStartupTaskActivity, markStartupTaskUserPromptInput: normalizeReview.markStartupTaskUserPromptInput, removeStartupTask: updateStartup.removeStartupTask, markStartupTaskExited: updateStartup.markStartupTaskExited, markStartupTaskParked: updateStartup.markStartupTaskParked, reviveStartupTask: updateStartup.reviveStartupTask, heartbeatStartupTasks: updateStartup.heartbeatStartupTasks, getStartupTask: updateStartup.getStartupTask, listStartupTasks: updateStartup.listStartupTasks, getCtmSessionOwnerRow: updateStartup.getCtmSessionOwnerRow, getCtmSessionOwnerRows: updateStartup.getCtmSessionOwnerRows, findSessionsMissingStartupTask: updateStartup.findSessionsMissingStartupTask, clearStartupTasks: updateStartup.clearStartupTasks, listSessionLinkedRefs: listSession.listSessionLinkedRefs,
  createSessionWithStartupTask: getSession4.createSessionWithStartupTask,
  getSessionQueueOrigin: S.DB_OWNER_MUTATION_ACTIONS.getSessionQueueOrigin, backfillSessionQueueOrigins: S.DB_OWNER_MUTATION_ACTIONS.backfillSessionQueueOrigins,
  appendScrollbackBatch: listSession.appendScrollbackBatch, cleanupScrollbackChunkSeqIntegrity: listSession.cleanupScrollbackChunkSeqIntegrity, getNextScrollbackSeq: ploadScrollback.getNextScrollbackSeq, loadScrollback: ploadScrollback.loadScrollback, loadScrollbackTail: ploadScrollback.loadScrollbackTail, clearScrollback: ploadScrollback.clearScrollback,
  getScrollbackIdentity: ploadScrollback.getScrollbackIdentity, setScrollbackIdentity: ploadScrollback.setScrollbackIdentity, inspectScrollbackForSession: ploadScrollback.inspectScrollbackForSession, prepareScrollbackForSession: ploadScrollback.prepareScrollbackForSession,
  listHooks: ploadScrollback.listHooks, getEnabledHooks: ploadScrollback.getEnabledHooks, createHook: ploadScrollback.createHook, deleteHook: ploadScrollback.deleteHook, toggleHook: ploadScrollback.toggleHook,
  upsertAnalysisFts: ploadScrollback.upsertAnalysisFts, backfillFts: ploadScrollback.backfillFts, ftsSearchAnalyses: ploadScrollback.ftsSearchAnalyses, invalidateFtsRowidMap: ploadScrollback.invalidateFtsRowidMap,
  extractSessionMessages: getSession.extractSessionMessages, extractSessionMessagesAsync: getSession2.extractSessionMessagesAsync, replaceSessionMessages: getSession.replaceSessionMessages, backfillSessionMessages: getSession2.backfillSessionMessages, backfillSessionMessagesAsync: getSession2.backfillSessionMessagesAsync, ftsSearchMessages: getSession2.ftsSearchMessages,
  getMessageExtractionStats: ploadScrollback.getMessageExtractionStats, resetMessageExtractionStats: ploadScrollback.resetMessageExtractionStats,
  runLegacyRowStoreUpgrade: getSession4.runLegacyRowStoreUpgrade, getLegacyRowStoreUpgradeStatus: getSession4.getLegacyRowStoreUpgradeStatus,
  listPendingConversationUpdates: getSession4.listPendingConversationUpdates, markConversationUpdatePublished: getSession4.markConversationUpdatePublished,
  markConversationUpdateUnresolvable: getSession4.markConversationUpdateUnresolvable, drainFtsIndexDebt: getSession4.drainFtsIndexDebt,
  getMainDbBudget: syncOutbox.getMainDbBudget,
  DEFAULT_IMAGES_DIR: S.DEFAULT_IMAGES_DIR, SESSION_IMAGES_DIR: S.SESSION_IMAGES_DIR, TERMINAL_DRAFTS_DIR: S.TERMINAL_DRAFTS_DIR, BACKUP_DIR: S.BACKUP_DIR, DEFAULT_BACKUP_DIR: S.DEFAULT_BACKUP_DIR,
  // Session workspace activity (park/activity tracking)
  ...S.sessionWorkspaceActivityStore,
  // Auto-tagging & search
  classifyDomain: pclassifyDomain.classifyDomain, autoTagAllPrompts: getSession3.autoTagAllPrompts, ftsSearchPrompts: getSession3.ftsSearchPrompts,
  // Skill usage
  upsertSkillUsage: getSession3.upsertSkillUsage, listSkillUsage: getSession3.listSkillUsage,
  // Session index (CTM tab ID ↔ Claude session ID) — legacy compat
  upsertSessionIndex: getSession4.upsertSessionIndex, resolveSessionId: getSession4.resolveSessionId,
  // CTM Sessions + Agent Sessions (v1 schema)
  getSessionIdentity: getSession3.getSessionIdentity, existingSessionIds: getSession3.existingSessionIds, getLatestAgentSessionForCtm: getSession3.getLatestAgentSessionForCtm, getSessionConversationSourceIds: getSession3.getSessionConversationSourceIds, getSessionMessageIndexFreshness: getSession2.getSessionMessageIndexFreshness, getSessionUserPromptFreshness: getSession2.getSessionUserPromptFreshness, resolveSession: getSession3.resolveSession, batchRestoreIdentities: getSession3.batchRestoreIdentities, upsertSession: pupsertSession.upsertSession, upsertAgentSessionIdentity: setSession.upsertAgentSessionIdentity, recordResumeLineage: S.recordResumeLineage, setSessionStar: setSession.setSessionStar, getStarredSessionIds: setSession.getStarredSessionIds,
  setSessionTitleNew: setSession.setSessionTitleNew, setSessionTitleStatusNew: setSession.setSessionTitleStatusNew, setSessionTitleAiState: setSession.setSessionTitleAiState, getSessionTitleNew: getSession4.getSessionTitleNew, getSessionTitlesByIds: getSession4.getSessionTitlesByIds, getSessionTitleSourceById: getSession4.getSessionTitleSourceById, getSessionDisplayTitleInfo: getSession4.getSessionDisplayTitleInfo, getAllSessionsData: getSession4.getAllSessionsData, setSessionTitleMirror: setSession.setSessionTitleMirror, getSessionTitleMirror: setSession.getSessionTitleMirror, applyAgentTitleBackfillRows: getSession4.applyAgentTitleBackfillRows,
  repairCodexSessionMetadataFromConversations: getSession4.repairCodexSessionMetadataFromConversations, repairCodexRolloutAgentIdentities: getSession4.repairCodexRolloutAgentIdentities, detachPromotedProviderChildSessions: getSession3.detachPromotedProviderChildSessions,
  listProviderChildAgentOwnerMappings: migrateTo2.listProviderChildAgentOwnerMappings,
  getAgentSessions: getSession4.getAgentSessions, getAgentSession: getSession4.getAgentSession, getAgentSessionByCtmId: getSession4.getAgentSessionByCtmId, getForkForDesktopUuid: setSession.getForkForDesktopUuid, listDesktopForks: setSession.listDesktopForks, deleteCtmSession: getSession4.deleteCtmSession,
  deleteAgentSessionIdentity: getSession4.deleteAgentSessionIdentity, clearScrollbackIdentities: getSession4.clearScrollbackIdentities, updateAgentSessionTranscriptLink: migrateTo2.updateAgentSessionTranscriptLink,
  // worker_sessions — one writer: lib/session-create/delegate-worker.js
  insertWorkerSession: getSession4.insertWorkerSession, getWorkerSession: getSession4.getWorkerSession, listWorkerTranscriptRows: getSession4.listWorkerTranscriptRows, updateWorkerSession: getSession4.updateWorkerSession, listLiveWorkerSessions: getSession4.listLiveWorkerSessions, listWorkerSessionsByParent: getSession4.listWorkerSessionsByParent, getWorkerOwnership: getSession4.getWorkerOwnership, listHiddenWorkerStartupTaskIds: getSession4.listHiddenWorkerStartupTaskIds, listWorkerStartupTaskIds: getSession4.listWorkerStartupTaskIds, listLatestTerminalWorkerSessionsByRoute: getSession4.listLatestTerminalWorkerSessionsByRoute, listTerminalWorkerSessionsSince: getSession4.listTerminalWorkerSessionsSince,
  // Schema version
  getSchemaVersion: migrateTo.getSchemaVersion,
};