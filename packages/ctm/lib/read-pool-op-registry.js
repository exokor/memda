'use strict';

const { REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES } = require('./remote-command-limits');

// The read pool is a shared latency resource. Every worker operation must be
// declared here so admission remains deliberate as new read paths are added.
const READ_POOL_OP_DECLARATIONS = {
  ping: { class: 'interactive', expectedMs: 25 },
  readOwnerEvidence: { class: 'interactive', expectedMs: 250, maxOutputBytes: 2 * 1024 * 1024 }, // converge owner-words evidence (<=1000 transcript rows + 200 ledger entries)
  // the injection-ledger probe plus one
  // bounded page (LIMIT <= 200) or one receipt row, off the request zone — the same shape the
  // owner-evidence read takes, for the same reason (lib/main-db-census.js's request guard refuses a
  // synchronous main-DB read on the serving thread). Rows are text-free (ids, counts, closed codes,
  // times), so 512 KiB covers a full 200-row page with headroom.
  readMemoryInjections: {
    class: 'interactive', expectedMs: 250, maxRows: 200,
    maxInputBytes: 8 * 1024, maxOutputBytes: 512 * 1024,
  },
  statFiles: { class: 'interactive', expectedMs: 100, maxRows: 5000 },
  // the trusted-root facts refresh — the two
  // fs-derived facts (repo root + `origin` remote) of up to 256 already-canonical roots, computed by
  // `lib/trusted-repos.js#computeRootFacts` off the main thread and returned as
  // `{ facts: { [real]: { repoRoot, originUrl } } }` (each a string or null). It replaces the
  // main-thread lstat walk that blocks the first key of a typed line; the trust LIST itself is never
  // read here. Row-bounded by the caller-supplied `reals` array (maxRows 256).
  trustedRootFacts: { class: 'interactive', expectedMs: 200, maxRows: 256 },
  statTranscripts: {
    class: 'service', expectedMs: 5000, maxRows: 5000, maxOutputBytes: 2 * 1024 * 1024,
  },
  // the Codex descendant walk for
  // one lead thread. Bounded by MAX_DEPTH (8) and MAX_ITEMS (50), one interactive round-trip.
  nativeSubagentCodexDescendants: { class: 'interactive', expectedMs: 50, maxRows: 500 },
  readNativeSubagentReview: {
    class: 'interactive', expectedMs: 500, maxRows: 100,
    maxInputBytes: 64 * 1024, maxOutputBytes: 768 * 1024,
  },
  // Existing installs can have thousands of provider/CTM cursor pairs. Keep the
  // full boot publication bounded, but above the 8 MiB default so a large
  // primary DB is not rejected and request freshness stays complete.
  seedRowCursorRegistry: {
    class: 'batch', expectedMs: 5000, maxRows: 10000, maxOutputBytes: 32 * 1024 * 1024,
  },
  // User-visible terminal activation supplies only exact session/source ids. Keep that bounded
  // lookup out of the boot/full-scan batch lane; the worker independently enforces the cap.
  seedScopedRowCursorRegistry: {
    class: 'interactive', expectedMs: 500, maxRows: 16, maxOutputBytes: 1024 * 1024,
  },
  codexFullTokenScan: { class: 'service', expectedMs: 5000 },
  // This op is memory-heavy: it runs behind the bulk-read CHILD process, not a worker thread, so a V8
  // fatal OOM costs a child instead of aborting the whole server. See lib/read-pool-isolation.js.
  computeSessionTokenUsage: {
    class: 'service', expectedMs: 5000, interactiveEligible: true, isolation: 'process',
  },
  readUsageObservations: {
    class: 'interactive', expectedMs: 250, maxRows: 500,
    maxInputBytes: 64 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  readUsageAccounting: {
    class: 'interactive', expectedMs: 500, maxRows: 10000,
    maxInputBytes: 64 * 1024, maxOutputBytes: 4 * 1024 * 1024,
  },
  readUsageReporting: {
    class: 'service', expectedMs: 500, maxRows: 500,
    maxInputBytes: 64 * 1024, maxOutputBytes: 4 * 1024 * 1024,
  },
  // The session usage read model
  // over <dataDir>/usage.db. A user-visible page read, so it stays on the interactive lane;
  // the row cap covers the rollup truncation probe (5,001 rows) with headroom.
  readUsageLedgerSession: {
    class: 'interactive', expectedMs: 100, maxRows: 10000,
    maxInputBytes: 8 * 1024, maxOutputBytes: 8 * 1024 * 1024,
  },
  // One keyset page of raw calls (limit clamped to 500); the row cap allows the limit+1 probe.
  readUsageLedgerPrompt: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 256 * 1024,
  },
  // The callers' own timeout is the deadline the pool enforces here (nothing reads `deadlineMs` for a
  // pool op): `timeoutMs` 2000 ms from lib/program/park-wiring.js (the Stop hook's park read and the
  // stop-compact sweep's `ctxOf`), 4000 ms from lib/program/program-spend.js, 10000/5000 ms from the
  // reporting and API pagers. Measured (synthetic ledger, 2,000,000 calls / 4,000 sessions, 282 MB):
  // one page 0-3 ms for limit 1/100/500, plan `SEARCH usage_calls USING INDEX
  // usage_calls_session_ts (session_id=?)` — so `expectedMs: 50` is the honest typical cost and is
  // deliberately NOT raised to cover the tail. A call that occupies a worker for seconds is NOT doing
  // this op's compute: it is waiting (queue, lock, or a stalled stat of a fresh transcript), which is
  // what the caller-side coalescing in lib/usage-ledger-calls-flight.js removes.
  readUsageLedgerCalls: {
    class: 'interactive', expectedMs: 50, maxRows: 501,
    maxInputBytes: 8 * 1024, maxOutputBytes: 1024 * 1024,
  },
  // one keyset page of the CORE
  // agent_sessions source catalog (provider + session id + path/expected size/mtime, and no
  // prompt text). Discovery is deliberately independent of terminal state -- hidden workers and
  // native subagents are sources like any other -- so this is background reconciliation work off
  // the 5s hint interval, not a user-visible page read. The row cap is the op's own 200-row page
  // plus its one-row keyset probe; the byte cap is generous for 200 metadata rows (~50 KiB).
  readUsageLedgerSources: {
    class: 'service', expectedMs: 250, maxRows: 201,
    maxInputBytes: 8 * 1024, maxOutputBytes: 1024 * 1024,
  },
  readConversationImportDiagnostics: {
    class: 'service', expectedMs: 250, maxRows: 1000, maxOutputBytes: 8 * 1024 * 1024,
  },
  latestContextTruthBatch: { class: 'interactive', expectedMs: 100, maxRows: 256 },
  serializeHeartbeatDelta: {
    class: 'interactive', expectedMs: 100, maxRows: 256,
    maxInputBytes: 2 * 1024 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  readRuntimeProjection: { class: 'interactive', expectedMs: 100 },
  readRuntimeInputEnvelope: { class: 'interactive', expectedMs: 50 },
  findRuntimeInputEnvelope: { class: 'interactive', expectedMs: 50 },
  readPromptSubmissionDiagnostics: {
    class: 'interactive', expectedMs: 100, maxRows: 400,
    maxInputBytes: 64 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  readLaunchMetadata: { class: 'interactive', expectedMs: 100 },
  readSessionOwnership: { class: 'interactive', expectedMs: 100 },
  findCodexThreadForSession: { class: 'service', expectedMs: 2000 },
  // bounded metadata-only history snapshot for one DB-owned Codex source thread. The
  // caller also carries a host-captured canonical sessions-root receipt (not a client path);
  // the worker checks it against the owned rollout path before resolving native prefix IDs.
  readHistoryTransitionSnapshot: {
    class: 'service', expectedMs: 5000, deadlineMs: 30000, maxRows: 1,
    maxInputBytes: 16 * 1024, maxOutputBytes: 1024 * 1024,
  },
  verifyHistoryTransitionFork: {
    class: 'service', expectedMs: 5000, deadlineMs: 30000, maxRows: 1,
    maxInputBytes: 16 * 1024, maxOutputBytes: 1024 * 1024,
  },
  // maxRows tracks the worker's own per-session cap (workers/read-pool-worker.js
  // CANONICAL_AGENT_EVENTS_LIMIT), cut 10000→2000: full-payload events across up to
  // 64 (now 16, see server.js _hydrateCanonicalAgentEventCaches) sessions per call
  // could materialize hundreds of thousands of event objects at once — a prime
  // suspect for read-pool worker OOM-kills during import-heavy boot storms.
  readCanonicalAgentEvents: { class: 'service', expectedMs: 1500, maxRows: 2000 },
  // hosted-sync-read.js queries are single-row aggregates + PRAGMA table_info +
  // a handful of GROUP BY scans over ctm_sessions/prompts/folders — small and
  // effectively-indexed relative to the projection-diagnostics op below (which
  // was split OUT of this op; see server.js _refreshConversationProjectionDiagSnapshot).
  getHostedRuntimeStorageContext: { class: 'interactive', expectedMs: 250 },
  // denseOrderIntegrity/manifestRowDrift scan session_message_rows and the
  // manifest table in full (batch-shaped, uncancellable SQL, refreshed on a slow background
  // interval rather than polled inline.
  readConversationProjectionDiagnostics: { class: 'batch', expectedMs: 30000 },
  readMemdaProjectionManifestHealth: { class: 'service', expectedMs: 1500, maxRows: 1000 },
  readRemoteSecuritySummary: {
    class: 'interactive', expectedMs: 100, maxRows: 1000,
    maxInputBytes: 128 * 1024, maxOutputBytes: 128 * 1024,
  },
  listRemoteSubmissions: {
    class: 'interactive', expectedMs: 100, maxRows: 200,
    maxInputBytes: 128 * 1024, maxOutputBytes: 512 * 1024,
  },
  // Single-row keyed read by message id (PRIMARY KEY), ahead of every POST /api/remote/messages.
  getRemoteIdempotentResult: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 256 * 1024,
  },
  getRemoteCommandReceipt: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES,
  },
  getAcceptedRootJobMetadata: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 16 * 1024,
  },
  getLatestRootJobDeliveryReceipt: {
    class: 'interactive', expectedMs: 50, maxRows: 2,
    maxInputBytes: 8 * 1024,
    maxOutputBytes: REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES + 16 * 1024,
  },
  // Accepted prompt delivery needs this bounded row read in reserved interactive capacity.
  // Background scans must not hold delivery behind service admission.
  getAcceptedRootJobText: {
    class: 'interactive', expectedMs: 1000, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 16 * 1024, resumable: false,
  },
  hasLegacyRemoteCommandPresence: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 8 * 1024,
  },
  // the draft-create
  // cancellation-tombstone check (lib/media-store-options.js lookupCancelledDraftRequest). A pure
  // single-row existence read of the CORE terminal_draft_request_cancellations table; a WAL reader
  // answers it without waiting on the serial write queue (SQLite WAL: readers do not block writers).
  // The op answers a bare boolean, the same contract the write-queue path returned.
  hasTerminalDraftRequestCancellation: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 8 * 1024,
  },
  getRemoteCommandPublicIdentity: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 8 * 1024,
  },
  listScopedRemoteSubmissions: {
    class: 'interactive', expectedMs: 100, maxRows: 200,
    maxInputBytes: 128 * 1024, maxOutputBytes: 512 * 1024,
  },
  readMobileAuthStore: {
    class: 'interactive', expectedMs: 100, maxRows: 500,
    maxInputBytes: 128 * 1024, maxOutputBytes: 512 * 1024,
  },
  readOwnerAuthStore: {
    class: 'interactive', expectedMs: 100, maxRows: 20,
    maxInputBytes: 8 * 1024, maxOutputBytes: 32 * 1024,
  },
  resolveAgentModels: { class: 'interactive', expectedMs: 100 },
  parseSessionFiles: { class: 'batch', expectedMs: 5000 },
  // The one op that can saturate the service
  // lane at wake: a burst of identical-age resolveSessionFiles calls would open the breaker for
  // searchSessionFtsCorpus. Two resolves leave the other ten workers
  // for interactive/service work. maxInFlight is undefined (unlimited) for every other op.
  resolveSessionFiles: { class: 'service', expectedMs: 5000, maxInFlight: 2 },
  resolveHeartbeatTokenPaths: { class: 'service', expectedMs: 5000 },
  // the op is now
  // KEYSET-PAGED on ctm_sessions.rowid (lib/all-sessions-paged.js loops it; the worker serves
  // one page per reply — see workers/read-pool-worker/parts/04-run-op.js case
  // 'getAllSessionsData'). The 64 MiB single-reply cap below cannot hold a full catalog: a whole
  // catalog reply
  // would exceed it and fail the API routes that read it. With paging the
  // reply only ever carries a 16 MiB page (lib/all-sessions-paged.js default pageBytes) plus one
  // row of slack, plus the first page's owner mappings, so 24 MiB is the page cap + slack. The
  // reply bound is enforced while the page is encoded (helpers `_framedJsonBuffer` /
  // `_transferJson`, workers/read-pool-worker/parts/05-pump.js) and re-checked on the client at
  // lib/read-pool-worker-handle.js:280-288 — the msg.byteLength the client compares to this value.
  getAllSessionsData: {
    class: 'service', expectedMs: 1500, maxOutputBytes: 24 * 1024 * 1024, isolation: 'process',
  },
  // the jsonl-reconciliation
  // metadata count, moved OFF the serial db-owner worker onto the pool. The op body's in-worker count read
  // blocked the worker's message handler for the whole FIREHOSE COUNT, so a queued urgent op waited it out
  // `batch` class: a background reconciliation pass, never request-zone work -- a pool under
  // batch shedding refuses it and the caller falls back to the in-worker read (lib/jsonl-reconciliation-batch.js
  // `attachReconCounts`). Input is <=25 session ids; output is one small row per id.
  reconSessionCounts: {
    class: 'batch', expectedMs: 1500, maxRows: 256,
    maxInputBytes: 64 * 1024, maxOutputBytes: 256 * 1024,
  },
  readControlSnapshot: {
    class: 'interactive', expectedMs: 250, maxRows: 10000,
    maxInputBytes: 64 * 1024, maxOutputBytes: 4 * 1024 * 1024,
  },
  readSessionMessageExclusions: {
    class: 'interactive', expectedMs: 100, maxRows: 256,
    maxInputBytes: 64 * 1024, maxOutputBytes: 256 * 1024,
  },
  readSessionDiagnostics: {
    class: 'interactive', expectedMs: 100, maxRows: 500,
    maxInputBytes: 64 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  // Stop-compact's last-resort
  // durable floor: the session's newest `ctm_runtime_events` row of type `context_compacted` with a
  // positive `post_tokens` (TELEMETRY domain, `<dataDir>/telemetry.db` after the flip). ONE row, keyed
  // by `ctm_session_id`, off the request zone — the main-thread rule may not open telemetry.db itself
  // (lib/main-db-census.js refuses a synchronous main-DB read in the request zone). Interactive class
  // (the Stop hook / 60 s sweep both call it) and a single bounded row.
  readLatestCompactionEvent: {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 64 * 1024,
  },
  // a general-purpose read over session_diagnostics for
  // GET /api/diagnostics/session-diagnostics -- optionally scoped by sessionId (incl. the
  // '__host__' rows the server-memory sampler and lifecycle diagnostics write), event name,
  // and an hours window, unlike readSessionDiagnostics above (single sessionId only).
  listSessionDiagnostics: {
    class: 'interactive', expectedMs: 150, maxRows: 500,
    maxInputBytes: 64 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  readResumeReadyHistory: {
    class: 'service', expectedMs: 250, maxRows: 50,
    maxInputBytes: 64 * 1024, maxOutputBytes: 256 * 1024,
  },
  readMemdaPendingPermissions: {
    class: 'service', expectedMs: 1000, maxRows: 256,
    maxInputBytes: 4 * 1024 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  extractMemdaRuntimeDiagnostics: {
    class: 'service', expectedMs: 1500, maxRows: 1000,
    maxInputBytes: 64 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  loadCodingJournalOutcomes: { class: 'batch', expectedMs: 3000, maxRows: 5000 },
  buildSessionAnalysisCandidates: {
    class: 'batch',
    expectedMs: 20_000,
    deadlineMs: 20_000,
    maxRows: 25,
    maxInputBytes: 256 * 1024,
    maxOutputBytes: 640 * 1024,
  },
  scanRecentSessions: { class: 'batch', expectedMs: 30000 },
  buildRecentCatalogVariants: {
    class: 'batch', expectedMs: 5000, maxInputBytes: 16 * 1024 * 1024, maxOutputBytes: 32 * 1024 * 1024,
    isolation: 'process',
  },
  loadBroadcastPayloadRows: { class: 'batch', expectedMs: 1500 },
  // the un-projected payload can exceed the inherited 8 MiB default and be rejected.
  // Projecting conversationRows to a few fields with first_message clamped to 240 chars keeps it well
  // inside, leaving the explicit 8 MiB bound below with generous headroom over the projected shape.
  searchSessionFtsCorpus: {
    class: 'service', expectedMs: 2000, maxRows: 20000, maxOutputBytes: 8 * 1024 * 1024,
  },
  listSessionRowMetadata: { class: 'batch', expectedMs: 1500 },
  searchSessionConversations: { class: 'interactive', expectedMs: 250 },
  listPrompts: { class: 'interactive', expectedMs: 250 },
  requestControlRead: {
    class: 'interactive', expectedMs: 250, maxRows: 500,
    maxInputBytes: 128 * 1024, maxOutputBytes: 8 * 1024 * 1024,
  },
  ghostReaperCandidates: {
    class: 'service', expectedMs: 1000, maxRows: 1000,
    maxInputBytes: 64 * 1024, maxOutputBytes: 512 * 1024,
  },
  listPromptExecutions: { class: 'batch', expectedMs: 1500, maxRows: 10000 },
  listPromptExecutionPairs: { class: 'batch', expectedMs: 1500, maxRows: 500 },
  listPromptExecutionSessions: { class: 'batch', expectedMs: 1500, maxRows: 100 },
  promptExecutionStats: { class: 'service', expectedMs: 1500 },
  promptDomainStats: { class: 'service', expectedMs: 1000 },
  promptHarvestStats: { class: 'service', expectedMs: 500 },
  loadCursorConversation: { class: 'service', expectedMs: 3000 },
  computeUserPromptIndex: { class: 'interactive', expectedMs: 100 },
  projectSessionMessagesPage: { class: 'interactive', expectedMs: 500 },
  buildSessionExportResponse: {
    class: 'batch', expectedMs: 5000,
    maxInputBytes: 2 * 1024 * 1024, maxOutputBytes: 64 * 1024 * 1024,
  },
  buildConversationPageV4: {
    class: 'service', expectedMs: 500, maxOutputBytes: 8 * 1024 * 1024,
    interactiveEligible: true,
  },
  // Resume from the store : whole-turn selection within a byte budget.
  buildResumeContext: {
    class: 'service', expectedMs: 3000,
    maxInputBytes: 4 * 1024, maxOutputBytes: 2 * 1024 * 1024 + 64 * 1024,
    interactiveEligible: true,
  },
  // Resume ladder : which rung resumes this session, plus the store's coverage.
  resolveResumeRung: {
    class: 'interactive', expectedMs: 500,
    maxInputBytes: 4 * 1024, maxOutputBytes: 64 * 1024,
  },
  buildSessionMessagesPageResponseFromRows: {
    class: 'service', expectedMs: 1500, maxOutputBytes: 24 * 1024 * 1024,
    interactiveEligible: true,
  },
  // Background projection work remains service-class, but an attached conversation asks
  // for this op with requestClass=interactive. Let that request use the pool's reserved
  // interactive worker instead of timing out behind restore/import work and opening the
  // Memda history breaker while healthy durable rows are already available.
  getMemdaHistoryWindow: { class: 'service', expectedMs: 2000, interactiveEligible: true },
  renderRolloutHistory: { class: 'service', expectedMs: 3000, interactiveEligible: true },
  // the on-demand transcript history pager
  // (GET /api/session:id/history-window). Same shape as its 'renderRolloutHistory'
  // sibling -- service-class by declaration, but every caller requests it interactive
  // (a user scrolled) since there is no durable/background caller for this op.
  renderRolloutHistoryWindow: { class: 'service', expectedMs: 3000, interactiveEligible: true },
  readTranscriptHistoryWindow: {
    class: 'interactive', expectedMs: 500, maxRows: 500,
    maxInputBytes: 64 * 1024, maxOutputBytes: 768 * 1024,
  },
  parseJsonlTail: { class: 'interactive', expectedMs: 250 },
  loadAgentSessionsCompact: { class: 'interactive', expectedMs: 500 },
  parseSessionMetaBatch: { class: 'batch', expectedMs: 3000 },
  getSessionIdentitiesCompact: { class: 'interactive', expectedMs: 500, maxRows: 5000 },
  findSessionTextMentions: { class: 'interactive', expectedMs: 100, maxRows: 8 },
  appVersionSignature: { class: 'interactive', expectedMs: 100 },
  staticAssetEpoch: { class: 'service', expectedMs: 1000 },
  restoreInterruptionTail: { class: 'interactive', expectedMs: 250 },
  parseTranscriptDelta: { class: 'interactive', expectedMs: 500 },
  loadTranscriptMessagesBounded: { class: 'interactive', expectedMs: 500 },
  loadMemdaCtmHistory: { class: 'service', expectedMs: 3000 },
  loadMemdaTurnContext: {
    class: 'service', expectedMs: 3000, maxOutputBytes: 6 * 1024 * 1024,
  },
  getSessionMessagesPage: { class: 'interactive', expectedMs: 500 },
  getSessionMessagesHwm: { class: 'interactive', expectedMs: 250, maxOutputBytes: 64 * 1024 },
  getSessionMessageFullContent: {
    class: 'interactive', expectedMs: 1000, maxRows: 1, maxOutputBytes: 64 * 1024 * 1024,
  },
  // the
  // Memda history resume path (_memdaRowHistoryForCtmId -> _sendMemdaSessionHistory)
  // serves a live-connected viewer waiting on this exact op, so it needs the interactive
  // promotion path a plain `service` class never gets. Background callers (standup
  // summary's cache/direct/cursor-local-store readers) don't pass requestClass, so this
  // is additive-only for them -- unchanged 'service' behavior.
  getSessionMessagesArray: { class: 'service', expectedMs: 3000, interactiveEligible: true },
  readRuntimeThreadHistory: { class: 'service', expectedMs: 3000, interactiveEligible: true },
  getSessionMessagesRecent: { class: 'interactive', expectedMs: 500 },
  getSessionTimelineSummary: { class: 'service', expectedMs: 2000 },
  getCanonicalConversationResponse: { class: 'service', expectedMs: 2000 },
  getSessionRowMetadata: { class: 'interactive', expectedMs: 250 },
  // the title-candidate read, replacing the retired auto-title candidate op.
  // Same shape of work — one indexed metadata scan over ctm_sessions/agent_sessions plus
  // <=3 conversation rows per hit.
  titleCandidates: { class: 'interactive', expectedMs: 250, maxRows: 40 },
  sessionSearchStatus: { class: 'interactive', expectedMs: 100 },
  searchSessionVectors: { class: 'service', expectedMs: 2500, maxRows: 100 },
  sessionIntegrityDetect: { class: 'service', expectedMs: 60000, isolation: 'process' },
  auditRelink: { class: 'service', expectedMs: 30000 },
  ctmSessionMemorySearch: { class: 'service', expectedMs: 2000 },
  ctmSessionMemoryContext: {
    class: 'service', expectedMs: 2000, maxOutputBytes: 4 * 1024 * 1024,
  },
  ctmSessionMemoryHealth: { class: 'service', expectedMs: 2000 },
  ctmSessionMemoryContextPack: { class: 'service', expectedMs: 2000 },
  // resolve provenance authority for a bounded batch of feed items from the CTM prompt-origin journal. One
  // service-class round trip; the worker caps the batch at 500 items / 1000 candidate origin rows
  // (ORIGIN_LIMITS) and the declared row/byte budgets mirror that bound.
  resolvePromptOriginAuthorities: {
    class: 'service', expectedMs: 500, maxRows: 1001,
    maxInputBytes: 512 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  },
  // The source-bound scope lookup. ONE named source, resolved against the
  // durable conversation item + the immutable journal binding; small, keyed reads only.
  resolveSourceBoundAuthority: {
    class: 'interactive', expectedMs: 250, maxRows: 8,
    maxInputBytes: 16 * 1024, maxOutputBytes: 64 * 1024,
  },
  // conversation change feed: one page of
  // change events / snapshot items from the firehose file. The 768 KiB byte
  // ceiling keeps a page under the 1 MiB interactive result cap.
  ctmConversationChanges: { class: 'service', expectedMs: 2000 },
  ctmConversationItems: { class: 'service', expectedMs: 2000 },
  // scrollback-archive-store.js read()+bounds() for one page of the HTTP scrollback
  // route. maxRows mirrors server.js's ARCHIVE_READ_MAX_ROWS clamp (2000 rows); a 2000-row page
  // serializes to a few hundred KB, so 4MB leaves ample headroom for
  // pathological (unusually wide/colorful) rows without approaching the pool's 8MB default.
  readScrollbackArchive: {
    class: 'interactive', expectedMs: 250, maxRows: 2000, maxOutputBytes: 4 * 1024 * 1024,
  },
  // resume-path scrollback-snapshot-store.js JSON.parse, moved off the main
  // thread. Only routed when the snapshot file is >=256KiB (stat'd first -- cheap).
  readScrollbackSnapshotRecord: {
    class: 'interactive', expectedMs: 250, maxOutputBytes: 16 * 1024 * 1024,
  },
  // runtime-work-registry.js's db.listRuntimeTasks sync .all() reachable from
  // attach/subscribe, routed through the pool like its getAllSessionsData-class siblings.
  readRuntimeTasks: {
    class: 'interactive', expectedMs: 250, maxRows: 500,
  },
  readSessionRuntimeAuthorityReadiness: {
    class: 'interactive', expectedMs: 100, maxRows: 10000,
    maxInputBytes: 64 * 1024, maxOutputBytes: 512 * 1024,
  },
  // 'persist-agent-session-id' scheduler job's PRAGMA table_info +
  // bounded startup_tasks scan, off the main thread. Service-class (background
  // maintenance, not a user-visible interaction) and small (maxRows mirrors the
  // job's own LIMIT 200 bound).
  startupTasksScan: {
    class: 'service', expectedMs: 250, maxRows: 200, maxOutputBytes: 512 * 1024,
  },
  // the one-shot agent-title backfill's read
  // half — up to 20 candidate rows plus a ≤64 KiB positional tail read per row. Background
  // maintenance (service class, not user-visible): it is dispatched by the boot job, never by a
  // keystroke, and 20 rows × a 64 KiB window is the whole budget of one task.
  backfillAgentTitles: {
    class: 'service', expectedMs: 5000, maxRows: 20, maxOutputBytes: 2 * 1024 * 1024,
  },
  drain: { class: 'interactive', expectedMs: 25 },
  // the 15s memda-permission-reconcile tick's
  // two plain reads (approval_decisions forwarding rows + non-terminal pty:
  // ctm_runtime_approvals rows), moved off the main thread. Cross-domain (telemetry +
  // core) — the worker case opens both handles itself, like listSessionRowMetadata.
  memdaPermissionReconcileRead: {
    class: 'interactive', expectedMs: 250, maxRows: 600,
    maxInputBytes: 8 * 1024, maxOutputBytes: 4 * 1024 * 1024,
  },
  // the session-list broadcast fan-out payload
  // (`{ type: 'sessions', restoring, sessions: [...] }`) is serialised ONCE here instead of with
  // one whole-collection `JSON.stringify` on the main thread . Same shape as
  // serializeHeartbeatDelta above: interactive class, small (a lightweight per-session payload),
  // bounded generously above the ~40-session live primary.
  // the op now takes `{ envelope, base }` and answers with the dual frame
  // `[u32 fullLen][full][u32 deltaLen][delta][rowHashes JSON]` (lib/session-list-delta.js). Both
  // numbers still fit 8 MiB with room to spare: the envelope is the same rows as before, the base is
  // ≤ maxRows (4096) `[id, 16-char hash]` pairs (~0.25 MiB at the cap), the delta upserts are a
  // subset of the full rows and the row-hash tail is the same ~0.25 MiB, so input ≈ 0.9 MiB and
  // output ≈ 1.6 MiB at 4096 rows.
  // `admission: 'rows'` admits this op on `rowsOf(payload) <= maxRows` and nothing
  // else. Its input is a row collection BY CONSTRUCTION -- the same ~40 live rows expand to tens of
  // thousands of walk nodes -- so the bounded byte walk always fell through to
  // `JSON.stringify(payload)` on the calling thread.
  // The client reads `.length` instead and never walks or stringifies this payload.
  // rowsOf follows the WORKER's own destructuring (`payload.envelope || payload`, see
  // workers/read-pool-worker/parts/04-run-op.js), so the bare-envelope call shape stays admitted;
  // anything it cannot count is Infinity and is refused.
  serializeSessionListPayload: {
    class: 'interactive', expectedMs: 100, maxRows: 4096,
    maxInputBytes: 8 * 1024 * 1024, maxOutputBytes: 8 * 1024 * 1024,
    admission: 'rows',
    rowsOf: (payload) => {
      const envelope = payload?.envelope || payload;
      return Array.isArray(envelope?.sessions) ? envelope.sessions.length : Infinity;
    },
  },
  // codex rollout metadata (statSync + 512KB
  // openSync/readSync prefix + JSON.parse, up to 64 paths per call) for the main-thread
  // session-file walk. `~.codex/sessions` can be Dropbox/CloudStorage-backed, so a single
  // call can legitimately take hundreds of ms — not an interactive-class read, and not a
  // single-row lookup, so it gets the same background-maintenance class as
  // startupTasksScan above (service, not user-visible).
  codexRolloutMetadataBatch: { class: 'service', expectedMs: 3000, maxRows: 64 },
  // the session-metadata-sync
  // job's whole read decision (row selection + logical stat + Codex fallback discovery +
  // effective compact-bak size) off the main thread. Batch-class maintenance work; the row cap
  // reuses statFiles' own 5000-row capacity and 2 MiB is the explicit bounded metadata output.
  sessionMetadataBatch: {
    class: 'batch', expectedMs: 5000, maxRows: 5000, maxOutputBytes: 2 * 1024 * 1024,
  },
};

const DEFAULT_MAX_INPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const READ_POOL_OPS = Object.freeze(Object.fromEntries(
  Object.entries(READ_POOL_OP_DECLARATIONS).map(([op, declaration]) => [op, Object.freeze({
    ...declaration,
    deadlineMs: Math.max(declaration.expectedMs, Number(declaration.deadlineMs) || declaration.expectedMs * 3),
    maxInputBytes: Math.max(1024, Number(declaration.maxInputBytes) || DEFAULT_MAX_INPUT_BYTES),
    maxOutputBytes: Math.max(1024, Number(declaration.maxOutputBytes) || DEFAULT_MAX_OUTPUT_BYTES),
    resumable: declaration.resumable === true || declaration.class === 'batch',
    cancellable: declaration.cancellable !== false,
  })]),
));

function getReadPoolOp(op, payload) {
  const name = String(op || '');
  const declaration = READ_POOL_OPS[name] || null;
  if (!declaration) return null;
  if (name !== 'getAcceptedRootJobText' || arguments.length < 2) return declaration;
  const expectedTextBytes = payload?.expectedTextBytes;
  if (!Number.isSafeInteger(expectedTextBytes) || expectedTextBytes < 1
    || expectedTextBytes > Number.MAX_SAFE_INTEGER - 16 * 1024) {
    const error = new TypeError('invalid expectedTextBytes for root job text read');
    error.code = 'CTM_ROOT_JOB_TEXT_BUDGET_INVALID';
    throw error;
  }
  return Object.freeze({ ...declaration, maxOutputBytes: expectedTextBytes + 16 * 1024 });
}

function getUndeclaredReadPoolOpError(op) {
  const error = new Error(`Undeclared read-pool op: ${String(op || '')}`);
  error.code = 'CTM_READ_POOL_UNDECLARED_OP';
  return error;
}

const READ_POOL_CLASS_RANK = Object.freeze({ interactive: 0, service: 1, batch: 2 });

function resolveReadPoolClass(declaration, requestedClass) {
  const declared = declaration?.class;
  if (!(declared in READ_POOL_CLASS_RANK)) return null;
  if (!(requestedClass in READ_POOL_CLASS_RANK)) return declared;
  if (requestedClass === 'interactive' && declaration.interactiveEligible === true) {
    return 'interactive';
  }
  return READ_POOL_CLASS_RANK[requestedClass] > READ_POOL_CLASS_RANK[declared]
    ? requestedClass
    : declared;
}

module.exports = {
  READ_POOL_OPS,
  getReadPoolOp,
  getUndeclaredReadPoolOpError,
  resolveReadPoolClass,
};
