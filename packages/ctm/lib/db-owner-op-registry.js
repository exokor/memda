'use strict';

// Budget for the GATED form of `testHoldWriteLock` (payload.gate present -- see
// getDbOwnerDispatchDeclaration). 5_000 * 8 = 40 s, deliberately above the wedge route's own
// 30 s durationMs cap plus its 5 s request margin, so a test-released hold is never recycled by
// the op's async deadline first. The ungated form keeps its 500 ms / 10 s bulk contract.
const GATED_TEST_HOLD_EXPECTED_MS = 5_000;

const RAW_DB_OWNER_OPS = {
  // `resumable` is a dispatch contract for this exact worker operation: true
  // means createCoopScheduler owns its redrive. It does not mean merely
  // retryable, idempotent, internally bounded, or part of a caller-side loop.
  appendScrollbackBatch: { expectedMs: 100, resumable: false },
  appendMemdaUserRow: { expectedMs: 100, resumable: false },
  clearScrollback: { expectedMs: 250, resumable: false },
  flushSessionDiagnostics: { expectedMs: 250, resumable: false },
  flushSessionMetadataUpdates: { expectedMs: 250, resumable: false },
  addApprovalObservationsBatch: { expectedMs: 250, resumable: false },
  appendRuntimeEventsBatch: { expectedMs: 250, resumable: false },
  prepareScrollbackForSession: { expectedMs: 500, resumable: false },
  loadRestoreScrollbackTail: { expectedMs: 500, resumable: false },
  batchRestoreIdentities: { expectedMs: 1000, resumable: false },
  materializeRestoredSessionIndex: { expectedMs: 500, resumable: false },
  retireStartupTask: { expectedMs: 250, resumable: false },
  renameSession: { expectedMs: 250, resumable: false },
  persistModelSelections: { expectedMs: 500, resumable: false },
  bindCodingSessionModelState: { expectedMs: 500, resumable: false },
  persistCodingSessionModelObservation: { expectedMs: 500, resumable: false },
  // One durable
  // allocation per new provider lifetime, and the verified host-adoption owner write.
  // Both are one synchronous IMMEDIATE transaction on the core writer — same budget
  // contract as bindCodingSessionModelState above. Neither is resumable: the caller owns
  // its own retry/rollback, and a resumable redrive could double-allocate a generation.
  reserveCodingSessionGeneration: { expectedMs: 500, resumable: false },
  adoptCodingSessionModelOwner: { expectedMs: 500, resumable: false },
  // One bounded
  // read of the approved session-model-intent row for a single session. It is NOT a mutation
  // action and has no writer here — the existing begin/commit transition transport stays the only
  // way approved intent is written. Not resumable: the caller owns any retry.
  getSessionModelIntent: { expectedMs: 100, resumable: false },
  // The prompt-origin
  // journal's writer half. ONE typed, non-resumable transaction on the CORE owner (origin row +
  // optional coverage row) and ONE coverage-only upsert. Neither is resumable -- the caller owns its
  // retry, and a redrive could only re-run an idempotent insert.
  recordPromptOrigin: { expectedMs: 250, resumable: false },
  recordPromptOriginCoverage: { expectedMs: 250, resumable: false },
  // The provenance
  // table's ONE writer. ONE typed, non-resumable INSERT on the CORE owner (lib/prompt-origin-stamp.js).
  // Not resumable: the caller owns its retry and a redrive could only re-run an idempotent-once insert.
  recordPromptProvenance: { expectedMs: 250, resumable: false },
  // The provenance table's
  // retention sweep (age 30 d, hard cap 200 000 rows oldest-first) on the CORE owner. Not resumable:
  // it is idempotent in the current contents, so the caller's next tick is the whole redrive.
  prunePromptProvenance: { expectedMs: 1000, resumable: false },
  // The owner-presence
  // tables' write, boot read and retention sweep. All three are small, bounded control-table ops on the
  // CORE owner (lib/owner-presence-store.js) — the persist is one throttled batch upsert (≤ 16 surfaces
  // + a handful of origins), the load is one whole-table read for the boot read-back, the prune is one
  // bounded DELETE pair. None is resumable: the persist is throttled telemetry a later window re-sends,
  // and the read/prune are idempotent against the current contents.
  persistOwnerPresence: { expectedMs: 250, resumable: false },
  loadOwnerPresence: { expectedMs: 100, resumable: false },
  pruneOwnerPresence: { expectedMs: 1000, resumable: false },
  // The tombstone-orphan
  // reconcile tick's one bounded sweep. It used to run synchronously on the MAIN thread
  // (server/parts/60-run-boot.js's coop step), where one cold DISTINCT page blocked the loop 560 ms
  // (live profile); lib/tombstone-orphan-reconciler.js:289 is a single synchronous statement no
  // deadline can interrupt, so the fix is the thread, not a smaller page. Not resumable: the coop
  // scheduler redrives the next tick itself and the CALLER owns the keyset cursors (carried in and out
  // as plain JSON), so a redrive of this one op could only re-run an idempotent sweep from a cursor the
  // caller already advanced.
  sweepTombstoneOrphans: { expectedMs: 250, resumable: false },
  // ONE bounded tick of the
  // automatic session-artifact backfill (lib/session-artifacts/auto-backfill.js). It reads at most
  // `payload.batch` sessions' stored transcripts, each under `payload.byteCap` bytes, and inserts only
  // the ledger keys those sessions do not already have — so the worst-case service time is bounded by
  // batch * byteCap and a re-run is a byte-level no-op. Not resumable: the coop scheduler redrives the
  // next tick itself, and what makes a RESTART resume is the durable v108 progress table (the caller's
  // own cursor), not a redrive of this one op.
  sessionArtifactsBackfill: { expectedMs: 2000, resumable: false },
  runDbMutation: { expectedMs: 500, resumable: false },
  // `runBootRepairs` is now a
  // cooperative, resumable slice chain — ONE dispatch is at most BOOT_REPAIR_SLICE_MS of work plus the
  // unit it was in, returns `{ done, cursor }`, and polls the worker's shouldCancel between units (see
  // workers/db-owner-worker/parts/02-run-op.js `_runBootRepairSlice`). It ran uninterruptibly before:
  // the boot held the base writer for minutes while three retries queued another full run each,
  // and every interactive op behind it — remote auth included — timed out at 30 s. expectedMs is a
  // PER-SLICE expectation now, not a whole-pass one; the caller awaits every slice and redrives the
  // next only after the previous one returned (server/parts/06-run-ctm.js `_runBootRepairSlices`).
  // It stays in BULK_OPS (see the ADMISSION_EXEMPT_OPS comment below): opClass here is about
  // budget/deadline, not about this op's yield behaviour.
  //
  // The caller-side slice bound is NOT enough on its own.
  // Each of the four repair families is ONE synchronous helper call (see _bootRepairFamilies'
  // note: "none of the helpers exposes a row cursor this file can drive"), so a single unit can
  // hold whichever worker it lands on for many seconds, stalling unrelated caller slices queued
  // behind it. `worker:'maintenance'` is therefore the load-bearing field: the
  // slice chain is dispatched on the maintenance db-owner client (the pattern
  // verifyMemdaProjection already uses), so the base interactive owner's hold per slice is ZERO by
  // construction. `assertDbOwnerOpDispatch` does not require the field (the op is not `blocking`),
  // so server/parts/06-run-ctm.js's `_getBootRepairsWorkerClient` + `_assertBootRepairsOffInteractiveOwner`
  // are what actually enforce it. The maintenance lane is also where a long op would starve these
  // 30 s caller slices, which is why quickCheckDomainFile left it (see that op's comment below).
  runBootRepairs: { expectedMs: 250, resumable: true, cooperative: true, worker: 'maintenance' },
  runMemdaIdentityRekey: { expectedMs: 2000, resumable: false },
  loadMediaStoreRegistry: { expectedMs: 1000, resumable: false },
  hasTerminalDraftRequestCancellation: { expectedMs: 250, resumable: false },
  // budget = expectedMs*4 = 40s (getDbOwnerBudgetMs). Copy/flip ticks finish in ms; the outlier is
  // the per-domain verify (streaming hash of every extracted row), a few seconds up to ~tens on a
  // large telemetry table — 40s covers it on the worker thread without blocking the main loop.
  advanceDomainSplitMigration: { expectedMs: 10000, resumable: true },
  runConversationSourceMigration: { expectedMs: 500, resumable: false },
  // Redrives a journal `pendingReconcile` request
  // (canonical_projection_mismatch) with a cooperative, resumable rebuild — see
  // workers/db-owner-worker.js's case body, which threads shouldCancel into
  // migration.rebuildMemdaFromCtm.
  //
  // expectedMs is now a PER-SLICE expectation, not a
  // whole-rebuild one. One dispatch walks at most REBUILD_MEMDA_PAGE_SIZE rows per page and stops
  // at the first page boundary past `sliceMs` (or on a pending-work yield), returning
  // `{ ok: true, done: false, cursor }` for the caller to redrive — the 134 s single-writer hold
  // that timed out checkpointWal/updateAgentSessionFileMetadata behind it cannot happen while this
  // op holds the base writer for ~`sliceMs`. Kept above 250 ms on purpose: `assertDbOwnerOpDispatch`
  // still requires the cooperative lane for this op, and the per-slice client timeout (30 s in
  // server.js's _scheduleProjectionReconcile) is what bounds a wedged slice.
  rebuildMemdaProjection: { expectedMs: 1500, resumable: true, cooperative: true, sliceMs: 1000 },
  // The detector that actually writes a
  // `pendingReconcile` request on a `shadowCtmToMemda` mismatch -- scheduled once per boot
  // OFF the serving path (server.js's post-listener hook), never inline with rebuild/redrive.
  // Not resumable: one shadow pass per boot, no coop-scheduler redrive of its own.
  // The op opens both DBs
  // readonly and runs ~60 s on a large corpus, so on the shared interactive worker it
  // head-of-line blocked every queued runDbMutation behind it (the queue-draft PUT that
  // answered 500). `blocking:true` + `worker:'maintenance'` is the same contract
  // runVacuum/quickCheckDomainFile carry; `_scheduleProjectionVerify` dispatches it on the
  // maintenance client explicitly.
  verifyMemdaProjection: { expectedMs: 60000, resumable: false, cooperative: true, blocking: true, worker: 'maintenance' },
  repairMemdaHistoryProjectionManifests: { expectedMs: 2000, resumable: false },
  listMemdaHistoryMigrationJobs: { expectedMs: 500, resumable: false },
  runMemdaHistoryMigrationStep: { expectedMs: 500, resumable: false, deadlineClass: 'bulk' },
  summarizeMemdaHistoryCutoverV2: { expectedMs: 250, resumable: false },
  persistMemdaProjectionManifest: { expectedMs: 250, resumable: false },
  getCtmPromptPurgeReadiness: { expectedMs: 250, resumable: false },
  createPromptPurgeIntent: { expectedMs: 250, resumable: false },
  startPromptPurgeJob: { expectedMs: 250, resumable: false },
  setPromptPurgeJobPhase: { expectedMs: 250, resumable: false },
  fencePromptPurgeJob: { expectedMs: 500, resumable: false },
  purgeCtmPromptFamily: { expectedMs: 2000, resumable: false },
  verifyCtmPromptFamilyAbsent: { expectedMs: 500, resumable: false },
  releasePromptPurgeFence: { expectedMs: 250, resumable: false },
  finalizePromptPurgeJob: { expectedMs: 250, resumable: false },
  applySyncPurgeCommand: { expectedMs: 2000, resumable: false },
  recordPromptPurgePeerAck: { expectedMs: 250, resumable: false },
  listPromptPurgePeerAcks: { expectedMs: 100, resumable: false },
  listPendingPromptPurgeJobs: { expectedMs: 250, resumable: false },
  listPromptPurgeBackupVersions: { expectedMs: 500, resumable: false },
  deletePromptPurgeBackupVersion: { expectedMs: 500, resumable: false },
  createPromptPurgeBackupBaseline: { expectedMs: 5000, resumable: false },
  restoreAndVerifyPromptPurgeBackupAbsent: { expectedMs: 5000, resumable: false },
  persistRecentSessionIndex: { expectedMs: 2000, resumable: false },
  updateAgentSessionFileMetadata: { expectedMs: 250, resumable: false },
  runStoreMutation: { expectedMs: 500, resumable: false },
  runOwnerAuthMutation: { expectedMs: 500, resumable: false },
  getLegacyRowStoreUpgradeStatus: { expectedMs: 250, resumable: false },
  listPendingConversationUpdates: { expectedMs: 100, resumable: false },
  // The 10-min
  // jsonl-reconciliation flush used to hold the core writer for one whole payload (0.4-5.4 s per
  // call). The op now commits one transaction per unit and yields at a boundary, returning
  // `{ ok:true, done:false, remaining }`; lib/session-jobs.js redrives the tail on the LOW lane
  // (never createCoopScheduler). `expectedMs` is the PER-SLICE expectation, kept <= 250 so
  // assertDbOwnerOpDispatch's resumable rule does not demand viaCoopScheduler for a caller-side
  // redrive. `sliceMs` is the writer-occupancy budget the op reads (lib/jsonl-reconciliation-
  // batch.js `reconSliceMs`); cooperative:true because the body polls the yield signal.
  persistJsonlReconciliationBatch: { expectedMs: 250, resumable: true, cooperative: true, sliceMs: 200 },
  // Transcript guard: the archive worker's only route to source_archive_manifest. One bounded
  // read or one transaction of <= 500 rows per call; hashing and fs work stay in the archive worker.
  transcriptManifestOp: { expectedMs: 250, resumable: false },
  heartbeatStartupTasks: { expectedMs: 250, resumable: false },
  updateStartupTaskLifecycle: { expectedMs: 250, resumable: false },
  backfillMemdaStartupTaskActivity: { expectedMs: 1000, resumable: false },
  saveImage: { expectedMs: 1000, resumable: false },
  getWriteLockStats: { expectedMs: 50, resumable: false },
  readSessionUserPrompts: { expectedMs: 50, resumable: false },
  // One bounded read for the compaction-summary backfill tick (settings + capped rows after the cursor).
  readConversationSummaryBackfillPlan: { expectedMs: 500, resumable: false },
  getMessageExtractionStats: { expectedMs: 100, resumable: false },
  checkpointWal: { expectedMs: 1000, resumable: false },
  checkpointWalOrThrow: { expectedMs: 1000, resumable: false },
  // Publish the
  // main-thread long-reader snapshot (lib/long-reader-registry) into ONE db-owner worker's own
  // registry, so a busy TRUNCATE checkpoint on that worker names the boot probe pinning the WAL
  // instead of a bare `busy=1`. Cheap (one Map rebuild), non-blocking, and deliberately NOT
  // worker:'maintenance' — it must land on the interactive owner worker that runs the hard-tier WAL
  // repair (workers/db-owner-worker.js loads init/01.js for EVERY role, and init/01.js builds
  // S.hardTierWalRepair; see that file's onResult/onError). Left opClass 'interactive' (not in
  // USER_BLOCKING_OPS/BULK_OPS/BACKGROUND_OPS) on purpose: ingest admission only parks bulk work, so
  // this publish still reaches the queue during a hard-tier WAL episode — exactly when it is needed.
  setLongReaders: { expectedMs: 50, resumable: false },
  // PRAGMA shrink_memory on the db-owner worker's own handle. Fire-and-forget
  // from _trimMemoryPressureCaches (server.js), same treatment as checkpointWal above --
  // best-effort, short timeout, zeroed/ignored on timeout/degraded worker.
  shrinkMemory: { expectedMs: 100, resumable: false },
  // api-prompts.js's runIncrementalConversationImport threads opts.shouldCancel
  // into _ensureConversationDiscovery -> _conversationImportCandidates, which polls it inside
  // its scan loop (`if (shouldCancel && shouldCancel())`). The worker case now wires the
  // task's shouldCancel into opts — see workers/db-owner-worker.js's
  // 'runIncrementalConversationImport' case.
  runIncrementalConversationImport: {
    expectedMs: 500,
    resumable: true,
    cooperative: true,
  },
  // Targeted conversation catch-up is allowed in the high lane for visible sessions,
  // but its transcript work still gets the bounded bulk deadline.
  importConversationSources: { expectedMs: 500, resumable: false, deadlineClass: 'bulk' },
  getConversationImportConvergenceStats: { expectedMs: 100, resumable: false },
  setConversationImportLowProgress: { expectedMs: 100, resumable: false },
  runCursorConversationImport: { expectedMs: 500, resumable: false },
  runOpencodeConversationImport: { expectedMs: 500, resumable: false },
  runIncrementalLifecycleRefresh: { expectedMs: 1000, resumable: false },
  getPromptHarvestPreview: { expectedMs: 5000, resumable: false },
  runPromptHarvest: { expectedMs: 5000, resumable: false },
  setPromptExecutionOutcome: { expectedMs: 250, resumable: false },
  refreshPromptLifecycle: { expectedMs: 5000, resumable: false },
  updatePromptEffectiveness: { expectedMs: 5000, resumable: false },
  applySafeRelinkRepairs: { expectedMs: 1000, resumable: false },
  recoverSessionIntegrity: { expectedMs: 1000, resumable: false },
  // One bounded,
  // idempotent boot pass that fills agent_sessions.jsonl_path for Claude rows whose transcript is
  // already at the derived path. `expectedMs` is a budget HINT, not a deadline: the dispatch
  // deadline is max(interactive floor 60s, expectedMs*8) (lib/db-owner-op-deadline.js), and the op
  // is additionally bounded by payload.limit (<=500 rows). Not resumable: the caller is a
  // fire-and-forget boot hook with no redrive, and a redrive could only re-run a no-op.
  linkDerivedClaudeTranscripts: { expectedMs: 2000, resumable: false },
  backfillSessionMessagesAsync: { expectedMs: 500, resumable: false },
  runContentRowsBackfillSweep: { expectedMs: 500, resumable: false },
  deleteStaleSessionAnalysesFromArtifact: {
    expectedMs: 1000,
    resumable: false,
    cooperative: true,
  },
  retireLegacyStores: { expectedMs: 2000, resumable: false },
  // A single
  // synchronous db.exec('VACUUM') with no yield points — measured 131s+ (dump-capped)
  // against a 5s declared budget. `blocking:true` + `worker:'maintenance'` route it off
  // the shared interactive worker thread (see assertDbOwnerOpDispatch below and
  // server.js's _getCtmDbMaintenanceWorkerClient) so it can never head-of-line block a
  // runDbMutation queued behind it.
  // `exclusiveLock: true` = this op holds an EXCLUSIVE whole-file lock for its duration, so
  // server.js's _runCtmDbWorkerOp raises _dbMaintenanceInProgress (which short-circuits the
  // background/boot sweeps) only for it. `blocking` alone is NOT that claim -- a report-only
  // quickCheckDomainFile is blocking (it is O(rows) and must own the maintenance thread) but
  // takes no lock and must suppress nothing.
  runVacuum: { expectedMs: 5000, resumable: false, blocking: true, exclusiveLock: true, worker: 'maintenance' },
  // A
  // boot-time PRAGMA quick_check of a split domain file (core.db/telemetry.db). Report-only —
  // never heals — but a full quick_check is O(rows), so it was declared `blocking:true` +
  // `worker:'maintenance'` like runVacuum: it must never head-of-line block runDbMutation on the
  // shared interactive worker.
  //
  // The declaration STAYS (the db-owner worker still has a
  // `quickCheckDomainFile` case, and tests/db-owner-op-registry.test.js pins the worker case list to
  // these keys), but the PRODUCTION caller no longer dispatches through any owner client at all.
  // Its `occupant=quickCheckDomainFile` rows were MAINTENANCE-lane rows, not
  // interactive ones (`writer=base` is derived from the dbPath, lib/db-owner-worker-client.js, which
  // both clients share) — but the maintenance lane is now shared with `runBootRepairs`, so a
  // 77-566 s quick_check parked in front of a boot repair whose caller slices at 30 s would spin the
  // repair's retry loop. lib/db-integrity-probe.js therefore runs the check in its OWN short-lived
  // worker_thread (`createQuickCheckOffOwnerRunner`, wired from server/parts/60-run-boot.js), which
  // holds no owner queue and no owner lock; the base interactive client and the maintenance client
  // both see ZERO requests from it (asserted by the cases in
  // tests/db-owner-op-registry.test.js). quick_check is read-only (db/parts/03-write-lock.js quickCheckDomainFile →
  // db/parts/02-quick-check.js `_quickCheckFile` opens the file readonly) and the domain files are
  // WAL (lib/domain-split-boot.js `journal_mode = WAL`), so its snapshot blocks no writer either.
  quickCheckDomainFile: { expectedMs: 600000, resumable: false, blocking: true, worker: 'maintenance' },
  pruneApprovalObservations: { expectedMs: 1000, resumable: false },
  pruneApprovalAiRefinementRules: { expectedMs: 1000, resumable: false },
  // These four genuinely thread `deadline`/`shouldCancel` from the worker's
  // task into a loop that polls it (workers/db-owner-worker.js's _taskCancelled(task) —
  // see the case bodies for catchUpTranscriptFiles/runIncrementalConversationImport and
  // lib/transcript-store.js's
  // _ingestJsonlFile / api-prompts.js's _conversationImportCandidates, which are the actual
  // functions that check it). `cooperative: true` here is a claim about THIS repo's code
  // path, verified by test — do not copy it onto an op whose body does not poll shouldCancel.
  // `sliceMs` is the wake/boot occupancy budget — the longest this op may hold the
  // base writer before yielding. The body's byte cursor makes a shorter budget idempotent (the
  // next tick resumes where it stopped), so this is the value workers/db-owner-worker.js's
  // _backgroundTranscriptOptions uses as catchUpBudgetMs' default (payload/env still override).
  catchUpTranscriptFiles: { expectedMs: 500, resumable: false, cooperative: true, sliceMs: 1000 },
  backfillTranscriptEventsFtsBatch: { expectedMs: 250, resumable: true },
  drainFtsIndexDebt: { expectedMs: 250, resumable: true },
  // Restored: the conversation-byte-backfill coop job's slice. Its body
  // forwards the task's deadline/shouldCancel into ingestJsonlFile → parseTranscriptTail.
  drainTranscriptByteBackfill: { expectedMs: 250, resumable: true, cooperative: true },
  // Active-session deltas may use the high lane, but their write body is still
  // transcript import work and must recycle on the bounded bulk deadline.
  applyTranscriptDelta: { expectedMs: 500, resumable: false, deadlineClass: 'bulk' },
  addApprovalObservation: { expectedMs: 100, resumable: false },
  drain: { expectedMs: 50, resumable: false },
  // Dev-only fault injection: deliberately exceeds the normal bulk budget so
  // the deadline/isolation-recycle path can be verified end to end. This 500 (-> the 10 s bulk
  // floor, lib/db-owner-op-deadline.js) is the ceiling on the UNGATED hold, and
  // tests-slow/r3-worker-wedge.test.js + tests-integration/client-diag-under-writer-hold.test.js
  // pin exactly that: a 30 s / 15 s request is cut off at ~10 s by OP_DEADLINE + isolation recycle.
  // A GATED request (payload.gate) is the exception -- see GATED_TEST_HOLD_EXPECTED_MS above and
  // getDbOwnerDispatchDeclaration below.
  testHoldWriteLock: { expectedMs: 500, resumable: false },
  // Dev-only fault injection.
  // Unlike testHoldWriteLock (which `await`s a setTimeout and therefore
  // never actually blocks the event loop), this op blocks the worker's loop
  // SYNCHRONOUSLY via Atomics.wait — the exact failure mode the parent-side
  // heartbeat watchdog exists to detect. Gated the same way testHoldWriteLock is.
  testSyncBusyWait: { expectedMs: 500, resumable: false },
  // Namespaced service operations are dispatched by the same owner worker and
  // therefore need the same explicit budget contract as core DB operations.
  'feedback.addAttachment': { expectedMs: 500, resumable: false },
  'feedback.appendClarification': { expectedMs: 500, resumable: false },
  'feedback.createFeedbackDraft': { expectedMs: 500, resumable: false },
  'feedback.markRemoteResult': { expectedMs: 500, resumable: false },
  'feedback.markMemdaResult': { expectedMs: 500, resumable: false },
  'feedback.refreshContextItems': { expectedMs: 500, resumable: false },
  'feedback.removeAttachment': { expectedMs: 500, resumable: false },
  'feedback.submitFeedback': { expectedMs: 500, resumable: false },
  'feedback.triageFeedback': { expectedMs: 500, resumable: false },
  'feedback.updateContextItems': { expectedMs: 500, resumable: false },
  'feedback.updateFeedback': { expectedMs: 500, resumable: false },
  'mobileAuth.approvePairingRequest': { expectedMs: 500, resumable: false },
  'mobileAuth.cancelDeviceClaim': { expectedMs: 500, resumable: false },
  'mobileAuth.cleanupExpiredDeviceClaims': { expectedMs: 500, resumable: false },
  'mobileAuth.cleanupExpiredPairingRequests': { expectedMs: 500, resumable: false },
  'mobileAuth.cleanupExpiredWebAuthnChallenges': { expectedMs: 500, resumable: false },
  'mobileAuth.cleanupMobileAuthArtifacts': { expectedMs: 500, resumable: false },
  'mobileAuth.consumeWebAuthnChallenge': { expectedMs: 500, resumable: false },
  'mobileAuth.createDeviceClaim': { expectedMs: 500, resumable: false },
  'mobileAuth.createPairingRequest': { expectedMs: 500, resumable: false },
  // The desktop-browser
  // pairing store + the desktop-token row's writer half. One small INSERT/UPDATE each on the CORE owner.
  'mobileAuth.createDesktopPairing': { expectedMs: 500, resumable: false },
  'mobileAuth.decideDesktopPairing': { expectedMs: 500, resumable: false },
  'mobileAuth.pollDesktopPairing': { expectedMs: 500, resumable: false },
  'mobileAuth.createDesktopDeviceToken': { expectedMs: 500, resumable: false },
  'mobileAuth.importDesktopDeviceRow': { expectedMs: 500, resumable: false },
  'mobileAuth.renewDesktopToken': { expectedMs: 500, resumable: false },
  // The presence-key revoke door.
  'mobileAuth.revokePresenceKeys': { expectedMs: 500, resumable: false },
  'mobileAuth.createStepUpSession': { expectedMs: 500, resumable: false },
  'mobileAuth.ensurePairingRequestClaim': { expectedMs: 500, resumable: false },
  'mobileAuth.finishDeviceClaim': { expectedMs: 500, resumable: false },
  'mobileAuth.insertAudit': { expectedMs: 500, resumable: false },
  'mobileAuth.recoverDeviceClaim': { expectedMs: 500, resumable: false },
  'mobileAuth.registerWebAuthnCredential': { expectedMs: 500, resumable: false },
  'mobileAuth.rejectPairingRequest': { expectedMs: 500, resumable: false },
  'mobileAuth.resolveDeviceToken': { expectedMs: 500, resumable: false },
  'mobileAuth.revokeAllDeviceTokens': { expectedMs: 500, resumable: false },
  'mobileAuth.revokeDeviceToken': { expectedMs: 500, resumable: false },
  'mobileAuth.revokeDuplicateDeviceTokens': { expectedMs: 500, resumable: false },
  'mobileAuth.saveWebAuthnChallenge': { expectedMs: 500, resumable: false },
  'mobileAuth.updateCredentialCounter': { expectedMs: 500, resumable: false },
  'mobileAuth.updateDeviceClaim': { expectedMs: 500, resumable: false },
  'mobileAuth.updateDeviceClaimScopes': { expectedMs: 500, resumable: false },
  'mobileAuth.updateDeviceToken': { expectedMs: 500, resumable: false },
  'mobilePush.claimNotification': { expectedMs: 500, resumable: false },
  'mobilePush.cleanupOldDedupe': { expectedMs: 500, resumable: false },
  'mobilePush.deletePushSubscription': { expectedMs: 500, resumable: false },
  'mobilePush.recordPushFailure': { expectedMs: 500, resumable: false },
  'mobilePush.recordPushSuccess': { expectedMs: 500, resumable: false },
  'mobilePush.updatePushSettings': { expectedMs: 500, resumable: false },
  'mobilePush.upsertPushSubscription': { expectedMs: 500, resumable: false },
  'remoteRelay.buildRemoteStatus': { expectedMs: 500, resumable: false },
  'remoteRelay.bumpSubmissionAttempt': { expectedMs: 500, resumable: false },
  'remoteRelay.completeRemoteCommand': { expectedMs: 500, resumable: false },
  'remoteRelay.getOrCreateInstance': { expectedMs: 500, resumable: false },
  'remoteRelay.markRemoteCommandUnknown': { expectedMs: 500, resumable: false },
  'remoteRelay.insertAudit': { expectedMs: 500, resumable: false },
  'remoteRelay.markConnected': { expectedMs: 500, resumable: false },
  'remoteRelay.reserveRemoteCommand': { expectedMs: 500, resumable: false },
  'remoteRelay.storeIdempotentResult': { expectedMs: 500, resumable: false },
  'remoteRelay.updateInstance': { expectedMs: 500, resumable: false },
  'remoteRelay.updateRemoteSubmission': { expectedMs: 500, resumable: false },
  'remoteRelay.upsertRemoteSubmission': { expectedMs: 500, resumable: false },
};

const USER_BLOCKING_OPS = new Set([
  'appendMemdaUserRow',
  'renameSession',
  'saveImage',
  'createPromptPurgeIntent',
  'startPromptPurgeJob',
  'fencePromptPurgeJob',
  'setPromptExecutionOutcome',
  'mobileAuth.approvePairingRequest',
  'mobileAuth.cancelDeviceClaim',
  'mobileAuth.createDeviceClaim',
  'mobileAuth.createPairingRequest',
  'mobileAuth.finishDeviceClaim',
  'mobileAuth.recoverDeviceClaim',
  'mobileAuth.rejectPairingRequest',
  'remoteRelay.storeIdempotentResult',
  'remoteRelay.completeRemoteCommand',
  'remoteRelay.markRemoteCommandUnknown',
  'remoteRelay.reserveRemoteCommand',
  'remoteRelay.bumpSubmissionAttempt',
  'remoteRelay.updateRemoteSubmission',
  'remoteRelay.upsertRemoteSubmission',
]);

const BULK_OPS = new Set([
  'runIncrementalConversationImport',
  'runCursorConversationImport',
  'runOpencodeConversationImport',
  'catchUpTranscriptFiles',
  'drainTranscriptByteBackfill',
  'runBootRepairs',
  'runMemdaIdentityRekey',
  'advanceDomainSplitMigration',
  'runConversationSourceMigration',
  'rebuildMemdaProjection',
  'verifyMemdaProjection',
  'repairMemdaHistoryProjectionManifests',
  'runContentRowsBackfillSweep',
  'deleteStaleSessionAnalysesFromArtifact',
  'retireLegacyStores',
  'runVacuum',
  'createPromptPurgeBackupBaseline',
  'restoreAndVerifyPromptPurgeBackupAbsent',
  'backfillTranscriptEventsFtsBatch',
  'drainFtsIndexDebt',
  'pruneApprovalObservations',
  'pruneApprovalAiRefinementRules',
  'prunePromptProvenance',
  'testHoldWriteLock',
  'testSyncBusyWait',
]);

// boot-wedge incident: `runBootRepairs` gates HTTP listener activation
// (server.js awaits it before `listen()`). Ingest admission parking exists to hold
// back import/backfill work that would otherwise starve the main loop — it must
// NEVER be able to block boot itself, or a stuck-reporting WAL gauge (see
// lib/ingest-admission.js fix) wedges the process alive with no listening port
// forever, as it did when a hard tier parked runBootRepairs every 250ms until the caller's 30s
// timeout killed boot).
//
// `runBootRepairs` STAYS in BULK_OPS below — that classification is about
// budget/deadline (getDbOwnerBudgetMs, assertDbOwnerOpDispatch's low-lane
// requirement), which is still correct for this op. ADMISSION_EXEMPT_OPS is a
// SEPARATE, narrower carve-out that only disables admission PARKING/soft-delay for
// this op. Do not "simplify" by removing runBootRepairs from BULK_OPS to make this
// set redundant, and do not remove this set to make BULK_OPS "cleaner" — they
// answer different questions and both are load-bearing.
const ADMISSION_EXEMPT_OPS = new Set([
  'runBootRepairs',
]);

const BACKGROUND_OPS = new Set([
  'loadMediaStoreRegistry',
  'flushSessionDiagnostics',
  'flushSessionMetadataUpdates',
  'addApprovalObservationsBatch',
  'heartbeatStartupTasks',
  'setConversationImportLowProgress',
  'persistRecentSessionIndex',
  'checkpointWal',
  'checkpointWalOrThrow',
  'shrinkMemory',
  // Owner-presence telemetry — throttled bookkeeping that never carries user-visible
  // latency and must not compete with the interactive lane.
  'persistOwnerPresence',
  'loadOwnerPresence',
  'pruneOwnerPresence',
  // One bounded tick of the automatic session-artifact backfill. Never user-visible latency,
  // and it must not compete with the interactive lane.
  'sessionArtifactsBackfill',
]);

const USER_BLOCKING_MUTATION_ACTIONS = new Set([
  'insertRuntimeInputEnvelopeIfAbsent',
  'upsertRuntimeInputEnvelope',
  'updateRuntimeInputEnvelope',
  'addApprovalDecision',
  'supersedeHeldApprovalDecision',
  'expireStaleHeldApprovalDecision',
  'resolveApprovalDecision',
  'claimMemdaPermissionResolution',
  'commitMemdaPermissionResolution',
  'expireOpenMemdaPermissions',
  'markStartupTaskUserPromptInput',
  'saveImage',
  'saveImageDecoupled',
  'recordSessionImageRefs',
  'createTerminalDraftImage',
  'cancelTerminalDraftRequest',
  'applyTerminalDraftImage',
  'getTerminalDraftImageInternal',
  'listTerminalDraftImages',
  'setTerminalDraftImageState',
  'beginTerminalDraftImageDelivery',
  'completeTerminalDraftImageDelivery',
  'admitTerminalDraftImageDelivery',
  'recordTerminalDraftImageDispatch',
  'recordTerminalDraftImageWriteAck',
  'withdrawTerminalDraftImageDelivery',
  'reconcileStaleTerminalDraftImages',
  'purgeTerminalDraftImage',
  'upsertRuntimeApproval',
  'resolveRuntimeApproval',
]);

const BACKGROUND_MUTATION_ACTIONS = new Set([
  'applyMediaJournalEntry',
  'flushSessionDiagnostics',
  'flushSessionMetadataUpdates',
  'markConversationUpdatePublished',
  'markConversationUpdateUnresolvable',
  // Workspace-identity metadata: the owner CAS revalidation and the provider
  // source-generation binding are bookkeeping on session_workspace_activity. They never carry
  // user-visible latency and must not compete with user-blocking actions in the high lane.
  'revalidateSessionWorkspaceSelection',
  'bindSessionWorkspaceActivitySource',
  // Change-feed ACK: published_at_ms stamping +
  // retention prune — subscriber bookkeeping, never user-visible latency work.
  'ackConversationChanges',
  // The configured-box sync_outbox DRAIN batch is
  // pure reclaim of a dead legacy outbox — never user-visible. It rides the generic `runDbMutation`
  // op (there is no RAW_DB_OWNER_OPS entry, and a `runDbMutation` action's opClass comes ONLY from
  // this set / USER_BLOCKING_MUTATION_ACTIONS — BULK_OPS membership would be inert here), so this
  // is the one declaration that marks the action `background` at dispatch. The effective lane,
  // though, is chosen by the caller: server/parts/47-refresh-session.js dispatches it with
  // `priority: 'low'` so an interactive write always outranks a queued drain batch. `assertDbOwnerOpDispatch`
  // would refuse this action at 'urgent' and REQUIRES 'low' only for opClass 'bulk' — 'background'
  // is therefore the honest class for a low-lane, explicitly-dispatched maintenance action.
  'drainSyncOutboxBatch',
  // The population-history journal's COMPACTION batch is
  // pure reclaim of superseded journal rows — never user-visible. Same reasoning as drainSyncOutboxBatch
  // above: it rides the generic `runDbMutation` op (no RAW_DB_OWNER_OPS entry), so THIS set is the one
  // declaration that marks the action `background` at dispatch, and server/parts/47-refresh-session.js
  // dispatches it with `priority: 'low'` so an interactive write always outranks a queued batch.
  'compactPopulationHistoryBatch',
]);

const DB_OWNER_OPS = Object.freeze(Object.fromEntries(
  Object.entries(RAW_DB_OWNER_OPS).map(([name, declaration]) => [name, Object.freeze({
    ...declaration,
    opClass: USER_BLOCKING_OPS.has(name) ? 'user-blocking'
      : (BULK_OPS.has(name) ? 'bulk' : (BACKGROUND_OPS.has(name) ? 'background' : 'interactive')),
  })]),
));

function getDbOwnerOpDeclaration(op) {
  const decl = DB_OWNER_OPS[op];
  if (!decl) throw new Error(`db-owner op '${op}' is missing a budget declaration`);
  return decl;
}

// Same condition workers/db-owner-worker/parts/02-run-op.js:113 uses to decide the hold is GATED
// (an Int32Array view over a SharedArrayBuffer the caller owns), so the declaration and the op can
// never disagree about which form is being dispatched.
function _isGatedTestHold(payload) {
  const gate = payload?.gate;
  return gate instanceof Int32Array && gate.buffer instanceof SharedArrayBuffer;
}

function getDbOwnerDispatchDeclaration(op, payload = {}) {
  const declaration = getDbOwnerOpDeclaration(op);
  if (op === 'runStoreMutation') {
    return getDbOwnerOpDeclaration(String(payload?.action || ''));
  }
  if (op === 'testHoldWriteLock' && _isGatedTestHold(payload)) {
    // Gated (test-held) hold: the op ends on the caller's release, and the route's own 30 s
    // durationMs cap is the backstop, so the 500 ms declaration above (10 s bulk deadline) would
    // recycle the worker out from under the test it is serving. Raise THIS dispatch's budget to
    // 40 s -- above 30 s cap + 5 s route request margin -- and nothing else. The ungated form is
    // bit-for-bit the declaration above (tests-slow/r3-worker-wedge.test.js,
    // tests-integration/client-diag-under-writer-hold.test.js).
    return { ...declaration, expectedMs: GATED_TEST_HOLD_EXPECTED_MS };
  }
  if (op === 'importConversationSources') {
    // Targeted/interactive catch-up (visible-session cache miss, queue-builder read) stays in
    // the high lane so opening a session is never held up — see the base declaration's opClass
    // ('interactive') and the "targeted imports stay interactive" test. Everything dispatched
    // WITHOUT an explicit 'high' priority — the proactive debt-drain sweep, file-watcher-driven
    // background catch-up — is reclassified as 'bulk' at DISPATCH time so it can never compete
    // with USER_BLOCKING ops (saveImage, queue/publication reads) in the high lane, and so a
    // caller bug that tries to dispatch background ingest at 'high'/'urgent' is rejected instead
    // of silently running there.
    if (String(payload?.priority || '').trim() === 'high') return declaration;
    return { ...declaration, opClass: 'bulk' };
  }
  if (op !== 'runDbMutation') return declaration;
  const action = String(payload?.action || '');
  if (USER_BLOCKING_MUTATION_ACTIONS.has(action)) return { ...declaration, opClass: 'user-blocking' };
  if (action === 'applyMediaJournalEntry') {
    const entry = Array.isArray(payload?.args) ? payload.args[0] : null;
    return { ...declaration, opClass: entry?.projectionPriority === 'urgent' ? 'user-blocking' : 'background' };
  }
  if (BACKGROUND_MUTATION_ACTIONS.has(action)) return { ...declaration, opClass: 'background' };
  return declaration;
}

function getDbOwnerBudgetMs(declaration) {
  return Math.max(1000, Math.round(Number(declaration?.expectedMs || 0) * 4));
}

// Of ~90 declared ops,
// only a handful genuinely poll shouldCancel mid-execution today. A hard throw here would stop
// dispatch for every unmarked bulk op — a self-inflicted outage — so this is a warn-once burn-down
// gate, not an admission-control throw (anti-goal stays intact: nothing here refuses to
// dispatch). Flip to a throw only once the burn-down is complete
// Test-only: call _resetCooperativeDispatchWarnings() between assertions.
const _warnedNonCooperativeBulkOps = new Set();
function _resetCooperativeDispatchWarnings() {
  _warnedNonCooperativeBulkOps.clear();
}

function assertDbOwnerOpDispatch(declaration, options = {}) {
  // An op with a synchronous stretch no deadline timer can interrupt
  // must declare worker:'maintenance' — otherwise it can wedge whichever worker it
  // lands on, including the shared interactive one this assertion already gates.
  if (declaration?.blocking && declaration.worker !== 'maintenance') {
    throw new Error(`blocking op ${options.op || '(unnamed)'} must declare worker:'maintenance'`);
  }
  const priority = options.priority === 'urgent' ? 'urgent'
    : (options.priority === 'low' ? 'low' : 'high');
  if (declaration?.opClass === 'user-blocking' && priority !== 'urgent') {
    throw new Error('user-blocking DB owner operations must use the urgent lane');
  }
  if (declaration?.opClass !== 'user-blocking' && priority === 'urgent') {
    throw new Error(`${declaration.opClass} DB owner operations cannot use the urgent lane`);
  }
  if (declaration?.opClass === 'bulk' && priority !== 'low') {
    throw new Error('bulk DB owner operations must use the low lane');
  }
  if (declaration?.resumable && Number(declaration.expectedMs) > 250 && !options.viaCoopScheduler) {
    throw new Error('resumable DB owner operations over 250ms must run through the cooperative scheduler');
  }
  if (declaration?.opClass === 'bulk' && !declaration.cooperative) {
    const op = options.op || '(unnamed)';
    if (!_warnedNonCooperativeBulkOps.has(op)) {
      _warnedNonCooperativeBulkOps.add(op);
      console.warn(
        `[db-owner-op-registry] bulk op '${op}' does not declare cooperative:true — it cannot `
        + 'be interrupted mid-execution once dispatched. '
        + 'Thread shouldCancel into its body and mark cooperative:true, or leave it on the burn-down list.',
      );
    }
  }
}

// Kill switch, default ON in source (see ADMISSION_EXEMPT_OPS comment above for why):
// never flip this to '=== "1"', and never rely on a plist/.env to enable it — the
// exemption must be the code default.
function isAdmissionParkExempt(op, options = {}) {
  const bootExemptEnabled = typeof options.bootExemptEnabled === 'boolean'
    ? options.bootExemptEnabled
    : process.env.CTM_ADMISSION_BOOT_EXEMPT !== '0';
  return bootExemptEnabled && ADMISSION_EXEMPT_OPS.has(op);
}

// Pure predicate for "does ingest admission (park / soft-delay) apply to this op",
// extracted so the boot-exemption behavior is unit-testable without a live worker.
// db-owner-worker.js's _pump() calls this with the same declaration + INGEST_ADMISSION_OPS
// membership it dispatches with, so this IS the production decision, not a parallel copy.
function isAdmissionControlledOp(op, declaration, options = {}) {
  if (isAdmissionParkExempt(op, options)) return false;
  return declaration?.opClass === 'bulk'
    || declaration?.deadlineClass === 'bulk'
    || options.ingestAdmissionOp === true;
}

// Full dispatch decision given a live admission status ({ parked, delayMs, ... } from
// createIngestAdmissionController). Mirrors db-owner-worker.js's _pump() branching exactly:
// parked -> 'park' (requeue +250ms), delayMs>0 -> 'delay' (requeue +delayMs, soft tier),
// else -> 'dispatch'.
function getAdmissionDispatchDecision(op, declaration, admissionStatus = {}, options = {}) {
  if (!isAdmissionControlledOp(op, declaration, options)) return 'dispatch';
  if (admissionStatus?.parked) return 'park';
  if (Number(admissionStatus?.delayMs) > 0) return 'delay';
  return 'dispatch';
}

module.exports = {
  DB_OWNER_OPS,
  ADMISSION_EXEMPT_OPS,
  // Exported for the routing gate:
  // The gate derives "user-blocking" from this registry set rather than
  // re-declaring it, so reclassifying an action requires editing the registry here.
  USER_BLOCKING_MUTATION_ACTIONS,
  getDbOwnerOpDeclaration,
  getDbOwnerDispatchDeclaration,
  getDbOwnerBudgetMs,
  assertDbOwnerOpDispatch,
  isAdmissionParkExempt,
  isAdmissionControlledOp,
  getAdmissionDispatchDecision,
  _resetCooperativeDispatchWarnings,
};
