const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const handleMemda = require('../parts/04-handle-memda');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const getHeadless = require('../parts/08-get-headless');
const checkpointWal = require('../parts/10-checkpoint-wal');
const golivePreflight = require('../parts/12-golive-preflight');
const remoteTerminal = require('../parts/13-remote-terminal');
const runtimeDev = require('../parts/15-runtime-dev');
const recentSession = require('../parts/16-recent-session');
const scheduleRecent = require('../parts/17-schedule-recent');
const loadCursor = require('../parts/22-load-cursor');
const broadcastAnalysis = require('../parts/25-broadcast-analysis');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const terminalTail = require('../parts/28-terminal-tail');
const waitState = require('../parts/30-wait-state');
const fireResume = require('../parts/33-fire-resume');
const phandleKill = require('../parts/39-handle-kill');
const pactiveSession = require('../parts/42-active-session');
const heartbeatToken = require('../parts/46-heartbeat-token');
const refreshSession = require('../parts/47-refresh-session');
const papiCapabilities = require('../parts/50-api-capabilities');
const computeWorktree = require('../parts/51-compute-worktree');
const restartGuard = require('../parts/52-restart-guard');
const prestoreTask = require('../parts/53-restore-task');
const startDeferred = require('../parts/54-start-deferred');
const createHost = require('../parts/56-create-host');
const pidCommand = require('../parts/57-pid-command');
const apiDiagnostics = require('../parts/58-api-diagnostics');
const apiInstance = require('../parts/48-api-instance');
const path = require('path');
// The shutdown request is wired through the platform seam so a parent that owns us
// asks us to stop the same way on every platform (POSIX: SIGTERM/SIGINT; win32: the IPC
// `platform-shutdown` message, which win32 cannot express as a signal).
const { onShutdownRequest } = require('@memda/shared/platform/process-tree.js');
const VALID_GIT_REF = /^[a-zA-Z0-9][a-zA-Z0-9._\/-]*$/;


S._broadcastPayload = require('../../lib/broadcast-serialize').createBroadcastPayloadSerializer({ // Fan-out serialised off-main; see lib/broadcast-serialize.js
  offthreadRead: (...a) => scheduleRecent._offthreadRead(...a), createBreaker: S.createReadPoolBreaker,
  runSyncProbed: (n, fn, o) => S._perfTracker.runSyncProbed(n, fn, o), wsSend: (c, p) => wsOutbound._wsSend(c, p),
  onSendError: (err) => S.errorSink.report('broadcast:serialize-failed', err),
  isSnapshotCurrent: snapshot => S.sessionIdsMissingFromSnapshot(snapshot, pactiveSession._listableSessions()).length === 0,
  onObsolete: () => heartbeatToken.broadcastSessionList(true, { reason: 'serializer-obsolete' }) });

// The PEER catalog stream — a second serializer, and the projection that
// decides which rows a peer socket may be handed at all. The browser serializer above is unchanged:
// it still fans the merged (this host's rows ∪ registered boxes') set to browsers. A peer gets only
// THIS provider's owner-local rows, filtered BEFORE serialization (bounding sockets alone would
// still let whole-fleet catalogs cross every edge). The predicate is DI and fail-CLOSED
// (lib/peer-catalog-stream.js): an unavailable identity, owner or lineage withholds a row rather than
// exporting a foreign one. No auth scope is read, granted or changed.
S._peerCatalogStream = require('../../lib/peer-catalog-stream').createPeerCatalogStream({
  getInstanceIdentity: () => S._instanceIdentityAccess.getInstanceIdentity({ required: false }),
  isSameOwnerLineage: pdbOwner._isSameOwnerLineageSnapshot,
  getOwnershipProjection: (sessionId) => apiInstance._sessionOwnershipProjection(sessionId), getLiveOwnerProof: (sessionId) => apiInstance._liveOwnerProof(sessionId),
  // The PRIVATE raw-owner proof recorded by apiInstance._cacheSessionOwnershipProjection. It is what
  // distinguishes a display-defaulted blank owner from a real one, so the row's own
  // `ownership` object is consulted through it BEFORE any normalized alias.
  getCatalogOwnerEvidence: require('../../lib/catalog-owner-evidence').catalogOwnerEvidence, onWithheld: require('../../lib/peer-catalog-stream').createWithheldReporter({ log: (line) => console.log(line) }), // `[peer-catalog] withheld …` counts, see createWithheldReporter
});
S._peerCatalogPayload = require('../../lib/broadcast-serialize').createBroadcastPayloadSerializer({
  offthreadRead: (...a) => scheduleRecent._offthreadRead(...a), createBreaker: S.createReadPoolBreaker,
  runSyncProbed: (n, fn, o) => S._perfTracker.runSyncProbed(n, fn, o), wsSend: (c, p) => wsOutbound._wsSend(c, p),
  onSendError: (err) => S.errorSink.report('peer-catalog:serialize-failed', err),
  // The snapshot guard compares the OWNER-LOCAL live rows, never the merged list: a foreign mirror
  // row appearing or disappearing must not make every peer serialization look obsolete.
  isSnapshotCurrent: snapshot => S.sessionIdsMissingFromSnapshot(snapshot, S._peerCatalogStream.ownerLocalRows(pactiveSession._listableSessions()).rows).length === 0,
  onObsolete: () => heartbeatToken.broadcastSessionList(true, { reason: 'peer-catalog-serializer-obsolete' }),
  // A distinct coalesce key: the peer stream must never supersede, or be superseded by, the browser one.
  coalesceKey: 'peer-catalog-broadcast',
});
S._deferredRestoreBroadcastDepth = 0;
S._deferredRestoreBroadcastPending = false;
S._broadcastTimerReason = null;

// --- Live-status heartbeat (3s) ---
// Sends the server's current live status projection so background tabs, the
// sidebar, and Command Center converge without waiting for a full session-list
// broadcast. Timestamps still reflect observed session output/activity, never
// the heartbeat time, so this path cannot corrupt "last touched" sorting.
S._heartbeatTokenMemo = new Map();
S._heartbeatTokenFileInfo = new Map();
S._heartbeatProjectionMemo = new Map();
S._heartbeatClientDelivery = new WeakMap();

// The worst-case interval
// between successful `_memdaPendingPermissionSnapshot` refreshes for any memda
// session. `_memdaTurnWatchdogTick` (above, in the turn-watchdog section) reads this
// same constant for its snapshot-staleness check, so the two cadences can't drift
// apart from each other. Declared HERE (immediately below the dirty queue it
// configures) rather than near MEMDA_TURN_QUIET_MS because
// tests/main-loop-attribution.test.js evals this "Live-status heartbeat" section as
// an isolated source slice — a const declared outside that slice's marker range
// would be undefined in that sandbox. The 60_000 default is a bare literal for the
// same reason (the slice has no access to server.js's top-level `require`s) — keep
// it equal to lib/memda-turn-terminal.js's MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT,
// which is what the fixture (tests/memda-turn-watchdog.test.js) actually derives
// its threshold from.
S.MEMDA_PERMISSION_PROJECTION_REFRESH_MS = Math.max(10_000,
  Number(process.env.CTM_HEARTBEAT_FULL_RECONCILE_MS) || 60_000);
S._heartbeatDirtyQueue = S.createDirtyProjectionQueue({
  fullReconcileMs: S.MEMDA_PERMISSION_PROJECTION_REFRESH_MS,
});

S._heartbeatBuildInFlight = false;
S._heartbeatBuildPending = false;

S._heartbeatTokenDiscoveryRetryAt = new Map();
S._heartbeatTokenDiscoveryBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_HEARTBEAT_TOKEN_DISCOVERY_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_HEARTBEAT_TOKEN_DISCOVERY_COOLDOWN_MS) || 30000),
});

// token-path discovery is OFF the heartbeat tick's critical path.
// The tick never waits on the saturable service lane — a discovery started by an
// earlier tick writes `session._tokenJsonlPath` in place (exactly as it always
// did) and each tick simply reads whatever paths the sessions already carry. The
// guard keeps at most ONE discovery outstanding, so a saturated pool degrades to
// "cursor paths stay as they were", never to a 10 s build stall that discards the
// whole tick (a burst of consecutive send timeouts).
S._heartbeatTokenDiscoveryInFlight = false;
S._heartbeatTokenDiscoveryReportedAt = 0;


// Batch-fetch runtimeContextTruth.latestContextTruth for every heartbeat-eligible session
// in ONE read-pool op per tick, instead of a synchronous per-session `latestContextTruth(dbModule,
// id)` call inside _sessionTokenSummary on every memo miss (the per-changed-session cold-page DB
// read that blocked the loop up to 2205ms). CTM_HEARTBEAT_TRUTH_BATCH_OFFLOAD=0 disables (the
// heartbeatBatch opts flag then just serves the stale/last-primed value — never falls back to
// computing on main; see _tokenSummaryFromRuntimeTruth).
S._runtimeTruthBatchBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_RUNTIME_TRUTH_BATCH_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_RUNTIME_TRUTH_BATCH_COOLDOWN_MS) || 30000),
});

// Per-client settle: one client whose main thread is inside a 28 s
// wake tick must never discard the tick for every other client. `_deliverHeartbeat`
// returns the settle verdict instead of throwing; the caller requeues only when some
// client failed AND none acknowledged — a tick where every plan simply had nothing to
// send is a success and still commits the memo. A failed client keeps its old ledger
// (the loop below `continue`s on a rejected plan), so the next tick's
// _heartbeatDeliveryPlan re-sends it exactly the rows whose signatures it is missing.
// With no open client there is nothing to stage or requeue: it answers `null`.
S._heartbeatDeliveryFailureLoggedAt = 0;


// A boot-time census of WHERE each live Claude session's context window came from,
// printed once per process after the first heartbeat tick where >=1 Claude session in the
// dirty batch has a RESOLVED (non-null) token summary — mirrors the `[model-sync]` latch in
// lib/coding-agent-models.js:797. `snapshot` is this tick's dirty batch, not every live
// session, hence `batch=` (not `sessions=`) in the formatted line. A session with no
// `_lastTokenSummary` yet reports as `pending`, never folded into `unknown` — printing before
// any session has actually resolved would just latch on an all-pending, uninformative line.
// Prints even when unknown/pending are 0 (a census that prints 0 is evidence; one that never
// prints is not). A throwing census (e.g. a malformed summary) is left to surface, not
// swallowed — see tests/main-loop-attribution.test.js's real-function sandbox injection.
S._ctxWindowCensusReported = false;
S._perfTracker.namedInterval('timer:live-status-heartbeat', heartbeatToken._runLiveStatusHeartbeat, 3000);

// --- Unified 30-second maintenance loop ---
// Combines heartbeat, file change detection, and branch refresh into one interval
// to reduce timer callback overhead and prevent overlapping git process storms.
S._lastKnownFileCounts = new Map(); // project -> fileCount
S._workTreeSweepPolicy = require('../../lib/worktree-sweep-policy').createWorkTreeSweepPolicy();

// Debounce per-session so a burst of turn-close signals coalesces into one recheck.
S._branchRecheckTimers = new Map();

S._perfTracker.namedInterval('timer:status-process-sample', () => S._statusBindings.processSampleTick(), 10_000);
S._branchRefreshRunning = false;
S._perfTracker.namedInterval('timer:maintenance', async () => {
  if (checkpointWal._isStartupMaintenanceQuiet()) return;
  getHeadless._heartbeatStartupTasksOnDbOwner([...S.sessions.keys()]);
  stateSync._runLifecycleSweep().catch(error => console.warn(`[lifecycle] sweep failed: ${error.message}`));

  // 1. Heartbeat: ping all WebSocket clients, terminate dead ones (two-miss reaper).
  S.wss.clients.forEach((ws) => {
    const { terminate, missedPongs } = require('../../lib/socket-liveness').reaperDecision({ isAlive: ws.isAlive, missedPongs: ws._missedPongs, flagEnabled: S.CTM_SOCKET_LIVENESS_PONG_ENABLED });
    if (terminate) return S._attributedTerminate(ws, { initiator: 'reaper', clientId: ws.clientId, beacon: S._wsCloseBeacon });
    ws._missedPongs = missedPongs;
    ws.isAlive = false;
    ws.ping();
  });

  // Delivery-path reset: the periodic reconcile tick this used to gate on
  // CTM_EFFECTIVE_VISIBILITY_ENABLED existed only to catch a claim-visible client's EFFECTIVE
  // visibility silently expiring/contradicting between events -- that demotion mechanism is
  // deleted (claim-only now), so there is nothing left for a maintenance tick to reconcile;
  // ws.viewing membership only changes on an explicit event, and every such event already
  // re-messages the worker immediately from its own call site.

  if (S.wss.clients.size === 0) return;

  // 2. File change detection: check git status per unique project
  const trackedProjects = new Set();
  for (const [, session] of S.sessions) {
    if (session.cwd) trackedProjects.add(session.cwd);
  }
  // ONE snapshot
  // per tick, above the project loop. Building it per project re-parsed every mirror row's
  // status_json once per tracked project (a large self-time cost over a long window). The cards this tick
  // broadcasts are therefore the mirror as it stood at tick start — a refresh() in this loop
  // lands on the NEXT tick, which is fine for a 30 s file-count nudge.
  const reviewSnap = S._reviewRepoRegistry.snapshot();
  for (const project of trackedProjects) {
    try {
      // Route through the registry's cheap status_key-cached refresh (single-flight,
      // shared with the watcher/sweep) instead of spawning checkForChanges's own diff-stat
      // here. `checkForChanges` remains the fallback for a session cwd the registry hasn't
      // admitted yet. The card is keyed by matchedKey (the mirror's toplevel), not by an
      // arbitrary subdir cwd; `files-changed` below still broadcasts keyed by `project`.
      let fileCount;
      let files;
      let untracked;
      // A working-tree scan (it bypasses the git-dir status_key; see _refreshOne) runs on first
      // sight, after noted activity, or once per backstop; every other tick keeps the key-only gate.
      const { matched, matchedKey } = await S._reviewRepoRegistry.refresh({ project, reason: 'sweep-30s', workTree: S._workTreeSweepPolicy.shouldScanWorkTree(project) });
      const card = reviewSnap.projects.find((p) => p.path === (matchedKey || project));
      if (card) {
        fileCount = card.fileCount;
        untracked = card.untracked;
        files = card.files;
      } else if (!matched) {
        const result = await S.checkForChanges(project);
        fileCount = result.fileCount;
        untracked = result.untracked;
        files = result.files;
      } else continue;
      const prev = S._lastKnownFileCounts.get(project);
      if (fileCount === prev) continue;
      S._lastKnownFileCounts.set(project, fileCount);
      const payload = JSON.stringify({
        type: 'files-changed', project,
        fileCount,
        untracked: Number(untracked) || 0,
        files: (files || []).map(f => f.path),
      });
      for (const client of S.wss.clients) {
        if (client.readyState === 1) wsOutbound._wsSend(client, payload);
      }
    } catch {}
  }

  // 3. Session ID change detection — moved to scheduler 'session-relink' job

  // 4. Reconcile selected workspaces; the runtime shares probes across sessions.
  if (S._branchRefreshRunning) return;
  S._branchRefreshRunning = true;
  let changed = false;
  try {
    for (const [id, session] of S.sessions) {
      try {
        if (await refreshSession.refreshSessionBranch(id, session)) changed = true;
      } catch {} // git rev-parse failures are normal for non-git dirs
    }
    if (changed) { heartbeatToken.broadcastSessionList(false, { reason: 'branch-refresh' }); computeWorktree._invalidateInventoryCache(); }
    // Only force a fresh worktree-status fan-out (~4 git spawns/worktree) when a branch
    // actually changed; otherwise respect the TTL so this 30s timer doesn't re-spawn git
    // across every worktree each tick.
    await phandleKill._refreshSessionWorktreeStatusCache({ force: changed });
  } finally {
    S._branchRefreshRunning = false;
  }
}, 30000);

// Reuses the park path's proven
// TERM -> shared-grace -> KILL idiom for the whole session set at process exit,
// instead of the bare `.kill()` + flat-sleep loop below (which never observes
// whether a provider actually exited before teardown snapshots and process.exit's).
{ const __split_t = require('../../lib/provider-exit'); S.quiesceProviderProcesses = __split_t.quiesceProviderProcesses; }
// This file registers NO process.on('exit') handler, deliberately.
// 'exit' listeners in Node run synchronously as the event loop is already
// tearing down and cannot await anything — a wait-then-SIGKILL sequence like
// stopForProcessExit()'s killAll() literally cannot live there. The only
// place in this process able to await the Memda child's exit is right here,
// in the async SIGINT/SIGTERM-triggered shutdown() above, which runs BEFORE
// process.exit() is ever called. If a synchronous last-resort 'exit' handler
// is ever added, it must be exactly that — a bare SIGKILL of a still-alive
// child pid, never a wait — since anything more will silently no-op.
onShutdownRequest(refreshSession.shutdown);

// --- Crash Handlers ---
// Flush DB state on crash, then exit non-zero so launchd restarts us.
// Keep minimal — process state may be corrupted, don't touch PTYs/WebSockets.
// Shared fatal-shutdown path: drain owner writes, PASSIVE checkpoint (TRUNCATE is
// unsafe here — worker threads may still hold open connections, and a partial
// TRUNCATE leaves the WAL in a state that causes SQLITE_IOERR_READ on next
// startup), close, then exit. Re-entrancy guarded so a burst can't re-enter.
S._fatalExiting = false;

// Circuit breaker for "transient" errors. EAGAIN/EPIPE are genuinely transient in
// isolation (disk pressure, a restarting stdout pipe), so we
// keep ignoring the occasional one. But an ORPHANED process whose stdout/stderr
// reader is gone gets EPIPE on EVERY log write — and if it also has an always-armed
// setImmediate hot path, swallowing-and-returning turns into an infinite 100%-CPU
// error loop that never dies (the bug that pegged the machine). So: if we swallow
// too many transient throws in a short window, it is NOT transient — it is a hot
// loop. Exit and let the supervisor respawn instead of spinning forever.


S._transientTimes = [];

process.on('uncaughtException', (err) => {
  if (refreshSession._isTransientError(err)) {
    if (refreshSession._recordTransientAndMaybeDie(err)) return; // breaker tripped → already exiting
    try { console.error('[WARN] Transient error (ignored):', err.code || err.errno, err.syscall || 'unknown', err.path || ''); } catch {}
    return;
  }
  refreshSession._fatalShutdown(1, '[FATAL] Uncaught exception:', err);
});

process.on('unhandledRejection', (reason) => {
  refreshSession._fatalShutdown(1, '[FATAL] Unhandled rejection:', reason);
});

// --- Restart APIs ---
{ const __split_t = require('child_process'); S.execFile = __split_t.execFile; }

S._ctmStartTime = Date.now();
S._sdWatchdogTimer = null;
S._hostedSyncWorker = null;
// The boot-reach timeline
// and the readiness kick. Created HERE (before 13.js configures the population runtime and before
// 47-refresh-session.js starts the worker) and late-bound: `setRefresher` hands it the worker's own
// catalog leg a moment later, so a kick that arrives before the worker exists simply marks.
S.bootReach = require('../../lib/boot-reach').createBootReach();

S._syncOutboxReconcileTimer = null;
S._syncOutboxReconcileInterval = null;

// Hook executor — fires registered hooks when session events occur
S._hookListenerCleanup = null;

S._SESSION_OWNERSHIP_PROJECTION_TTL_MS = Math.max(250, Number(process.env.CTM_SESSION_OWNERSHIP_PROJECTION_TTL_MS) || 2000);
S._sessionOwnershipProjectionCache = new Map();
S._sessionOwnershipProjectionInflight = new Map();

S._terminalDraftOwnerResolver = null;

// /readyz, golive preflight, setup-status, and a dozen-plus other read-only
// endpoints each call _buildHostedRuntimeContext() independently, and something
// (k8s/systemd liveness probe, the golive wizard poll, the setup-status poll)
// hits several repeatedly. Without a cache every one of those
// hits fanned out its own _readHostedStorageContextOffThread + security-summary
// read-pool round trips. Single-flight + short TTL so concurrent/rapid callers
// within the window share one build; a failed rebuild falls back to the
// last-known-good value instead of surfacing a transient error to every caller
// at once. Everything embedded (uptime, instance manifest, security summary) is
// read-only status data — staleness up to the TTL is acceptable here (the same
// bound _buildRemoteSecuritySummary already tolerates on its own).
S._HOSTED_CONTEXT_TTL_MS = Math.max(1000, Number(process.env.CTM_HOSTED_CONTEXT_TTL_MS) || 20_000);
S._hostedRuntimeContextCache = null; // { at, value }
S._hostedRuntimeContextBuildPromise = null;

// --- macOS Full Disk Access capability ---
// Why: sessions can live under a cloud-synced home (a File Provider = "network
// volume" to macOS) or NFS mounts. Touching those re-fires the "Coding Task Manager would like
// to access files on a network volume" TCC prompt on every restart. FDA is a SUPERSET of the
// network-volume / app-data / removable services, so one FDA grant (persisting under the stable
// Dev-ID identity) ends all of them. We only NAG when FDA is missing AND there's actually a
// network/cloud-backed session — and we can only detect + guide, since Apple forbids granting
// FDA programmatically.
S._capabilitiesCache = null;


// Recently-observed read-access denials (EPERM/EACCES) on a file an agent NEEDS to launch —
// e.g. a Codex CODEX_HOME/config.toml on a cloud-synced volume. Recording one makes the FDA
// capability banner fire reliably (and name the cause) instead of letting the session fail
// silently. Keyed by path; pruned by TTL so the banner self-clears once access is restored.
S._accessDenials = new Map(); // path -> { path, provider, reason, code, at }
S.ACCESS_DENIAL_TTL_MS = 10 * 60 * 1000;

// --- Worktree API Handlers ---
S.branchInventory = require('../../lib/branch-inventory');
{ const __split_t = require('../../lib/worktree-cwd'); S.resolveWorktreeRepoRoot = __split_t.resolveWorktreeRepoRoot; S.resolveWorktreeRepoRootWithFallback = __split_t.resolveWorktreeRepoRootWithFallback; }
{ const __split_t = require('../../lib/worktree-create-idempotency'); S.normalizeWorktreeCreateRequestId = __split_t.normalizeRequestId; S.findReusableWorktreeCreateJob = __split_t.findReusableJob; }
S._projectRoot = path.resolve(S.__dirname, '../..');

// Validate git ref names (branch names, tags) — reject values starting with - and special chars

S.WORKTREE_JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store, max-age=0',
};

S.WORKTREE_CREATE_JOB_TTL_MS = papiCapabilities._worktreePositiveInt(process.env.CTM_WORKTREE_CREATE_JOB_TTL_MS, 60 * 60 * 1000);
S.WORKTREE_CREATE_ASYNC_TIMEOUT_MS = papiCapabilities._worktreePositiveInt(process.env.CTM_WORKTREE_CREATE_ASYNC_TIMEOUT_MS, 10 * 60 * 1000);
S._worktreeCreateJobs = new Map();



S._worktreeSyncLocks = new Set();

// TTL cache for the classified inventory (branches + orphan/drift decoration).
// Mirrors _cachedRichWorktrees so the inventory endpoint never blocks UI load and
// repeated polls are cheap. Force-invalidate after any branch/worktree mutation.
S._INVENTORY_TTL_MS = Number(process.env.CTM_WORKTREE_INVENTORY_TTL_MS || 30000);
S._inventoryCache = { at: 0, root: '', value: null };

// --- Queue Engine Hook ---
S.queueEngine.setOnQueueCreated((sessionId) => {
  if (S.sessions.has(sessionId)) {
    terminalTail.setupQueueForSession(sessionId);
    const initialState = S.queueEngine.getState(sessionId);
    if (initialState) terminalTail.broadcastQueueState(sessionId, initialState);
  }
});

// Re-wire restored queues to existing PTY sessions
for (const [sessionId] of Object.entries(S.queueEngine.getAllStates())) {
  if (S.sessions.has(sessionId)) {
    terminalTail.setupQueueForSession(sessionId);
  }
}

if (S.CTM_SUBMIT_ORPHAN_SWEEP) {
  setTimeout(() => {
    restartGuard._sweepOrphanedInputEnvelopes().catch(error => {
      console.warn('[prompt-submission] orphan sweep failed:', error && error.message || error);
    });
  }, 5000);
}

// --- Wire up tracked-projects API ---
// api-reviews.js is NO LONGER required at
// boot. The launcher, its three `S.*` getters and the `/api/review` path gate live in
// lib/review-api-lazy.js (this file is at its 1500-line ceiling) — see that module's header for why
// `handleReviewApi` is path-gated rather than a plain memoized getter.
require('../../lib/review-api-lazy').installLazyReviewApi(S, { runCtm, loadCursor, scheduleRecent });
S._REVIEW_PROJECTS_DB_TIMEOUT_MS = Math.max(1000, Number(process.env.CTM_REVIEW_PROJECTS_DB_TIMEOUT_MS) || 5000);
S._reviewProjectsReadPoolBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_REVIEW_PROJECTS_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_REVIEW_PROJECTS_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});

// --- Review Hub repo registry: DB-snapshot-backed project list, replacing the
// transcript-walk cache above. snapshot() is synchronous/never spawns; discover() runs
// _buildReviewProjectBaseEntries() (kept above) then admits each cwd through
// lib/review-repo-admission.js; refresh() fills git status for admitted repos.
// `db` is dbModule (db-owner-client) itself, not a standalone store instance — its
// three writes (upsertReviewRepo/updateReviewRepoStatus/deleteReviewRepo) are now named
// db.js exports listed in DB_OWNER_MUTATION_ACTIONS, so dbModule's Proxy routes them
// through the DB-owner worker exactly like every other mutation; listReviewRepos is a
// plain passthrough read.
{ const __split_t = require('../../lib/review-repo-registry'); S.createReviewRepoRegistry = __split_t.createReviewRepoRegistry; }
// The registry reads the SAME ui pref key the client's
// savePref('review_sources', …) writes through PUT /api/settings — default (unset) is
// `{auto:true, roots:[], hidden:[]}`, i.e. zero scanning until the user adds a root.
S._readReviewSources = () => S.dbModule.getSetting('ui_review_sources', { auto: true, roots: [], hidden: [] });
S._reviewRepoRegistry = S.createReviewRepoRegistry({
  db: S.dbModule,
  gitRead: (op, payload) => runCtm._runWorktreeWorkerOp(op, payload, { timeoutMs: 10_000 }),
  sessionFeed: restartGuard._buildReviewProjectBaseEntries,
  readSources: S._readReviewSources,
  broadcast: (paths, generatedAt) => restartGuard._broadcastReviewProjectsUpdated(paths, generatedAt, 'discover'),
});

// --- The hub's per-machine Review push. lib/remote-machine-link.js routes an upstream
// `review-projects-updated` here — one slim frame per box registry change, and one per link hello
// (a reconnect invalidates). The push coalesces per machine (1 s trailing debounce) and fans
// out: a DESKTOP gets the review type carrying the machine (public/js/reviews.js refreshes only the
// machine it is showing), a PHONE gets the `data-changed` type it already handles (so the mobile
// diet is untouched). The push takes its timers injected (from here, the globals) instead of reading
// them itself, so the debounce is unit-testable with fake timers (tests/review-registry-push.test.js)
// and the module adds no timer call site of its own.
S._reviewRegistryPush = require('../../lib/review-registry-push').createReviewRegistryPush({
  broadcastDesktop: (frame) => {
    if (!S.wss) return;
    const payload = JSON.stringify(frame);
    for (const client of S.wss.clients) {
      if (client.readyState === 1 && client.clientBuild?.surface !== 'mobile') wsOutbound._wsSend(client, payload);
    }
  },
  broadcastMobile: (frame) => {
    if (!S.wss) return;
    const payload = JSON.stringify(frame);
    for (const client of S.wss.clients) {
      if (client.readyState === 1 && client.clientBuild?.surface === 'mobile') wsOutbound._wsSend(client, payload);
    }
  },
  setTimeout,
  clearTimeout,
});
require('../../lib/remote-machine-link').setReviewProjectsSink((machine, frame) => S._reviewRegistryPush.note(machine, frame));

// Boot discover: run once ~2s after the 30s maintenance sweep is registered above, so the
// hub has a populated snapshot shortly after startup without racing the rest of boot. Also
// wires the debounced transcript-added discover() here — server.js's
// `_runBootSequence` is a frozen (file-size-lint) function at its line ceiling, so this
// listener attaches from here instead, off the module-scoped `_jsonlWatcher` alias
// (`const jsonlWatcher = _jsonlWatcher = new JsonlWatcher(...)` inside _runBootSequence) once
// boot has run; if boot hasn't populated it yet by the time this fires, transcript-added
// discovery is simply skipped for this process lifetime (best-effort, not required — the 2s
// boot discover() and the client Refresh button both still work).
setTimeout(() => {
  S._reviewRepoRegistry.discover({ reason: 'boot' }).catch((error) => {
    console.warn('[review-registry] boot discover failed:', error && error.message || error);
  });
  if (S._jsonlWatcher && typeof S._jsonlWatcher.on === 'function') {
    let reviewRegistryFileNewTimer = null;
    S._jsonlWatcher.on('file-new', () => {
      if (reviewRegistryFileNewTimer) return;
      reviewRegistryFileNewTimer = setTimeout(() => {
        reviewRegistryFileNewTimer = null;
        S._reviewRepoRegistry.discover({ reason: 'transcript-added' }).catch((error) => {
          console.warn('[review-registry] transcript-added discover failed:', error && error.message || error);
        });
      }, 5000);
    });
  }
}, 2000);

// --- Start ---
S.setup = require('../../../../tools/setup');

// Auto-detect owner and create .env if missing (no interactive prompts)
try { S.setup.runIfNeeded(); } catch (e) { console.error('[setup] first-run setup failed:', e && e.message); } // REPORT: a failed first-run setup must never abort the boot (it left S.rootPromptFlow unset)

// Load persisted hooks into the event bus
try { refreshSession._rebuildHookListeners(); } catch (e) { console.error('[hooks] rebuildHookListeners error:', e.message); }

// Boot ADOPT path -- reattach to a
// session host that survived a PREVIOUS boot (found by
// _reconcileSurvivingHostsForRestore) instead of respawning `claude --resume`.
//
// Shape choice: NOT routed through handleCreate. handleCreate
// (~L46097, lint/file-size.config.json frozenFunctions) is a ~3600-line function whose
// entire body threads live-spawn/launch-plan/resume-state-machine concerns inline with
// no extraction seam for "attach handlers to an ALREADY-adopted ptyProcess" -- it cannot
// grow under the frozen-size ceiling, and an `_adoptedPtyFactory` option would still need
// to skip resume/launch-plan/snapshot-hydration logic threaded through nearly all 3600
// lines. The codebase already has this exact shape of precedent: apiAttachSession
// (~L49961) builds its OWN session object + its OWN onData/onExit closures rather than
// routing through handleCreate, for the same reason (a different-shaped PTY attach that
// must not run handleCreate's launch-plan machinery). This function follows that
// precedent, trimmed further: a HOSTED adapter's OWN embedded headless terminal (inside
// the host process) is already authoritative for this session's screen state (it must
// never repaint a stored snapshot over an adopted live mirror), so this does LESS work
// than either handleCreate or apiAttachSession -- no local headless feed, no snapshot
// hydration, no resume state machine, no --resume args, no storm-budget admission, no
// ActivationGate (adoption is I/O-light, bounded instead by a plain-const concurrency cap).
//
// ANY failure (dial timeout, protocol error, missing snapshot, adapter/reservation error)
// resolves `null` -- the caller (the restore loop) falls through to today's defer/revive
// classification for this exact task. The tab must never end up dead.

S._adoptActiveCount = 0;
S._adoptWaiters = [];
// hostId -> Promise<Map<sessionId, {adapter, snapshot}>> -- one dial per host record,
// shared across every startup task that belongs to the same pool host.
S._adoptedHostDials = new Map();

// Yield between the major phases of a single session's resume
// burst. The spawn + map-commit + input-flush stay in one synchronous critical
// section (so synchronous callers like handleInput can re-read sessions.get(id)
// and write to ptyProcess the instant this returns), but the non-critical tail
// (memda history, scrollback queue, snapshot loop, broadcast) is split by
// macrotask yields (setTimeout(0).unref() — the file's existing idiom) so WS
// pings (~21753), /api/health, and frame delivery interleave and the loop is
// never frozen for a whole session's burst at once.
// Returns a Promise; the boolean result (started/failed) resolves through it.
// Synchronous callers that only need ptyProcess availability are unaffected
// because that work all happens before the first await.
S._restoreBurstYield = () => new Promise((r) => {
  const t = setTimeout(r, 0);
  if (t && typeof t.unref === 'function') t.unref();
});

// Per-session restore circuit-breaker (see lib/restore-backoff.js). Caps how often a single
// deferred session may be re-spawned. A giant/active session (e.g. a multi-GB Codex rollout)
// whose handleCreate blocks the loop seconds and never settles into a stable live session was
// being re-restored 10+ times on every re-attach — the dominant main-loop freeze. Disable with
// CTM_RESTORE_BACKOFF=0.
S._RESTORE_BACKOFF_ENABLED = process.env.CTM_RESTORE_BACKOFF !== '0';
S._RESTORE_BACKOFF_BASE_MS = Math.max(0, Number(process.env.CTM_RESTORE_BACKOFF_BASE_MS) || 1500);
S._RESTORE_BACKOFF_MAX_MS = Math.max(S._RESTORE_BACKOFF_BASE_MS, Number(process.env.CTM_RESTORE_BACKOFF_MAX_MS) || 30000);
S._RESTORE_BACKOFF_MAX_AUTO = Math.max(1, Number(process.env.CTM_RESTORE_BACKOFF_MAX_AUTO) || 4);
// A restore must keep the session live this long before the breaker is cleared. Longer than a
// giant session's go-live-then-exit cycle (its snapshot pre-cache alone can wait ~60s), so a
// looping session never resets its count, while a genuinely-stable session clears quickly.
S._RESTORE_BACKOFF_STABLE_MS = Math.max(1000, Number(process.env.CTM_RESTORE_BACKOFF_STABLE_MS) || 45000);
S._restoreBackoff = S.createRestoreBackoff({
  baseCooldownMs: S._RESTORE_BACKOFF_BASE_MS,
  maxCooldownMs: S._RESTORE_BACKOFF_MAX_MS,
  maxAutoAttempts: S._RESTORE_BACKOFF_MAX_AUTO,
});

// Extracted to lib/restore-backoff-gate.js (semantics unchanged; 'prepare-retry' is user-initiated).
S._awaitRestoreBackoffOutsideGate = S.createAwaitRestoreBackoffOutsideGate({
  enabled: S._RESTORE_BACKOFF_ENABLED, restoreBackoff: S._restoreBackoff, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, getSession: S.getSession, maxCooldownMs: S._RESTORE_BACKOFF_MAX_MS,
  onSkip: recordLifecycle._restoreWakeSkipSink, // BackoffTaskMissingSessionId / BackoffSessionReplaced
});

// ============================================================================================
// An adopted host that is declared dead is NEVER silent. One `[adopted-host-dead]` line, one WS
// broadcast, and a drain of the deferred placeholders through the SAME boot restore selector
// (activation-first boot order + the boot cap), plus a "Resume N sessions" control that drains the
// remainder on demand. It is deliberately NOT the attached-path crash auto-restart (server.js
// ~38853): that path relaunches per session and would produce a ×13 relaunch storm for one host.
//
// Deaths are grouped per hostId behind a short coalesce window: the manager's terminal path
// (_declareHostDead, lib/adopted-host-redial.js) emits one exit per adopted adapter, so a host
// serving N sessions produces N exits -- and must still produce ONE event. The grouping state is
// bounded by the number of hosts that actually died, never by session count.
// ============================================================================================


S._hostDeathDrain = createHost.createHostDeathDrain({
  sessions: S.sessions,
  startDeferredRestore: (session, opts) => startDeferred._startDeferredRestoreSession(session, opts),
  broadcast: (frame) => waitState.broadcastToAll(frame),
  log: (line) => console.log(line),
  orderIds: S.orderAutoResumeDeferredIds,
  selectIds: S.selectAutoResumeDeferredIds,
  priorityIds: prestoreTask._restoreTaskPriorityIds,
  bootPolicy: () => S.bootAutoResumePolicy(),
});

// Background auto-resume of deferred restore placeholders. Re-spawns the
// selected priority agents (codex/claude/etc.) one at a time, staggered by the
// background spawn gap. The default is bounded so restart does not wake every
// hidden PTY; explicit CTM_AUTO_RESUME_DEFERRED=all keeps the legacy full drain.
// Skips sessions the user already activated (no longer deferred).
S._restoreResumeCacheCleanupTimer = null;
S._pendingAutoResumeDeferredSource = '';
S._pendingAutoResumeDeferredTimer = null;

// The revive decision now lives in
// lib/host-health-revive.js (dependency-injected, its own test seam, and a
// single-flight in-flight Map that can never leak a stale hostId). This is
// just the wiring of the real collaborators.
S._reviveUnresponsiveHost = S.createReviveUnresponsiveHost({
  hostHealth: S.hostHealth,
  hostRecordForId: (id) => S.sessionHostManager.hostRecordForId(id),
  readHostCrashes: () => S._readHostCrashes(require('../../lib/data-dir').getDataDir()),
  recordHostCrash: () => S._recordHostCrash(require('../../lib/data-dir').getDataDir()),
  isCrashCapTripped: S._isHostCrashCapTripped,
  shutdownHost: (record) => pidCommand._shutdownOrphanHost(record),
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  log: (msg) => console.warn(msg),
});
// The stall action -- one handoffHost per episode, the existing revive as its fallback.
// `_evacuateStalledHostSafe` is a function declaration so the hoisted references above (the manager's
// onThreadpoolReport option and the ledger's onEvacuate) resolve to it.
S._evacuateStalledHost = S.createEvacuateStalledHost({ manager: S.sessionHostManager, handoffHost: S._hostHandoffOrchestrator.handoffHost, reviveUnresponsiveHost: S._reviveUnresponsiveHost, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, hostHealth: S.hostHealth, log: (m) => console.warn(m), handoffOpts: { errorSink: S.errorSink } });

// Reconcile previous-boot hosts before classifying startup tasks. Incompatible
// hosts are quiesced, then restored through the ordinary provider-resume path.


// The derived-transcript
// boot backfill — one bounded, idempotent, fire-and-forget pass that fills agent_sessions.jsonl_path
// for Claude rows whose transcript already sits at the DERIVED path (nothing else ever does: resume,
// the targeted import, the review view and usage attribution all come up empty for them).
//
// The latch is module scope, not a local in _restoreSessionsAsync, so a re-entrant restore cannot
// re-run the pass; only a process restart clears it. It means "scheduled this process", not "finished
// this process" — the single re-arm below is the only extra attempt. The dispatch lives in this helper
// — rather than inline at the call site — because the restore-loop test files slice
// _restoreSessionsAsync into a vm sandbox with a curated global list: the call site must read nothing
// that sandbox does not inject (see the typeof guard at the call site). Nothing in the restore loop
// waits on this pass.
S._derivedTranscriptLinkBackfillStarted = false;

// --- Update checker / auto-title / session-ID healer ---
// State + job bodies moved to
// server/boot.js (strangler-fig, behavior unchanged) — deps wired here because this is
// the first point in server.js where every dependency (dbModule, telemetry,
// broadcastToAll, isCtmInternalSession, callClaudeAsync, _detachOwnerMutation,
// _inRestoreStorm, _offthreadRead) is already initialized. See server/boot.js's own
// header comment for the TDZ-safety argument.
{ const __split_t = require('../boot'); S.createBootJobs = __split_t.createBootJobs; S.readPackageVersion = __split_t.readPackageVersion; S.isHumanPromptCandidate = __split_t.isHumanPromptCandidate; S.cleanFirstMessage = __split_t.cleanFirstMessage; }
S._bootJobs = S.createBootJobs({
  installRoot: path.join(S.__dirname, '../..'),
  telemetry: S.telemetry,
  trackUpdateTelemetry: S.trackUpdateTelemetry,
  updateTelemetryErrorKind: S.updateTelemetryErrorKind,
  broadcastToAll: waitState.broadcastToAll,
  dbModule: S.dbModule,
  isCtmInternalSession: recentSession.isCtmInternalSession,
  callClaudeAsync: broadcastAnalysis.callClaudeAsync,
  detachOwnerMutation: pdbOwner._detachOwnerMutation,
  inRestoreStorm: scheduleRecent._inRestoreStorm,
  offthreadRead: scheduleRecent._offthreadRead,
});
S._updateState = S._bootJobs.updateState;
S.checkForUpdates = S._bootJobs.checkForUpdates;
S.updateStateIsStale = S._bootJobs.updateStateIsStale;
S.refreshUpdateState = S._bootJobs.refreshUpdateState;
S.runAutoTitleGeneration = S._bootJobs.runAutoTitleGeneration;
S.healStartupTaskSessionIds = S._bootJobs.healStartupTaskSessionIds;

S.PUBLIC_ASSET_FILES = Object.freeze(S._bootStaticAssets.paths.map((assetPath) => (
  'packages/ctm/public' + assetPath
)));

S.APP_BUILD_ID_FILES = Object.freeze(Array.from(new Set([
  'package.json',
  'packages/ctm/package.json',
  'packages/ctm/server.js',
  'packages/ctm/public/index.html',
  'packages/ctm/public/m/index.html',
  'packages/ctm/public/m/claim.html',
  'packages/ctm/public/m/app.css',
  'packages/ctm/public/m/app.js',
  'packages/ctm/public/m/reconnect-policy.js',
  'packages/ctm/public/m/sw.js',
  'packages/agent/package.json',
  'packages/installer/package.json',
  ...S.PUBLIC_ASSET_FILES,
])));

S.DESKTOP_SHELL_FILES = Object.freeze([
  // The desktop page's own assets: public/index.html is the desktop page, and every local
  // <script src> / <link rel="stylesheet"> it loads is an ordinary, marker-free URL, so nothing
  // else names those bytes. An entry here is what makes a change to them move the DESKTOP asset
  // epoch — and so what makes an open desktop tab reload instead of running stale client code.
  // Kept in page load order; index.html itself is first (any A4 section it ever splits into
  // follows it through expandSectionFiles below). The guard test that fails when index.html grows
  // a local script/stylesheet this list does not name lives in tests/app-version-a4-sections.test.js.
  'packages/ctm/public/index.html', 'packages/ctm/public/js/core/machine-owner-label.js', // index.html loads the ONE label policy first, so its bytes belong to the desktop epoch; appended to this row (not its own line) because the file sits on its 1500-line cap.
  'packages/ctm/public/js/core/mobile-home-screen-root.js',
  // The sidebar's "typing goes into Search
  // sessions" module, chained onto the mobile-home-screen-root.js script line in index.html.
  'packages/ctm/public/js/core/session-list-type-to-search.js', 'packages/ctm/public/js/app/usage-limit-chip.js', // The fleet-wide usage-limit chip, on the SAME index.html script line as the two above; appended here (not its own line) because this file sits exactly on its 1500-line cap.
  'packages/ctm/public/css/vendor/xterm-6.0.0-ctm.css',
  'packages/ctm/public/css/prompts.css',
  'packages/ctm/public/css/reviews.css',
  'packages/ctm/public/css/native-subagent-review.css',
  'packages/ctm/public/css/feedback.css',
  'packages/ctm/public/css/memda.css',
  'packages/ctm/public/css/memda-session.css',
  'packages/ctm/public/css/agent-ui-primitives.css',
  'packages/ctm/public/css/setup.css',
  'packages/ctm/public/css/mac-permissions.css',
  'packages/ctm/public/css/app.css',
  'packages/ctm/public/css/session-cleanup.css',
  'packages/ctm/public/css/session-pin.css',
  'packages/ctm/public/css/session-pin-order.css',
  'packages/ctm/public/css/list-reorder-drag.css', 'packages/ctm/public/css/conversation-turn.css', 'packages/ctm/public/css/conversation-chrome.css', // Conv view: same index.html line as list-reorder-drag.css; one line because this file sits on its 1500-line cap.
  'packages/ctm/public/css/machine-access.css',
  'packages/ctm/public/js/core/raf-hidden-accounting.js',
  'packages/ctm/public/js/core/frame-slot.js', 'packages/ctm/public/js/vendor/marked-15.0.12.min.js', 'packages/ctm/public/js/vendor/dompurify-3.4.17.min.js', 'packages/ctm/public/js/vendor/highlight-11.9.0.min.js',
  'packages/ctm/public/js/vendor/xterm-6.0.0-ctm.js',
  'packages/ctm/public/js/xterm-ctm-patches.js', 'packages/ctm/public/js/vendor/addon-fit-0.11.0.js',
  'packages/ctm/public/js/vendor/addon-webgl-0.19.0-ctm.js', 'packages/ctm/public/js/vendor/addon-search-0.16.0.js', 'packages/ctm/public/js/vendor/html2canvas-1.4.1.min.js', 'packages/ctm/public/js/core/vendor-boot-check.js',
  'packages/ctm/public/js/session-surface-runtime.js',
  'packages/ctm/public/js/presentation-arbiter.js', 'packages/ctm/public/js/core/notice-dismiss.js', 'packages/ctm/public/js/core/notice-rail.js', 'packages/ctm/public/js/core/desktop-notice-dismiss.js', // The shared dismiss store + the presentation rail's renderer, loaded by public/index.html right before presentation-arbiter.js; appended onto this line (not its own) because the file sits exactly on its 1500-line cap.
  'packages/ctm/public/js/lifecycle-cover-render.js',
  'packages/ctm/public/js/porter-stemmer.js',
  'packages/ctm/public/js/agent-command.js',
  'packages/ctm/public/js/session-search-utils.js',
  'packages/ctm/public/js/recent-active-identity-index.js',
  'packages/ctm/public/js/session-activity-utils.js',
  // The ONE landing-chip text
  // module both shells load; its bytes move both asset epochs (git-count-text.js sits beside it).
  'packages/ctm/public/js/landing-chip-text.js', 'packages/ctm/public/js/git-count-text.js',
  'packages/ctm/public/js/global-banner-details.js',
  'packages/ctm/public/js/plugin-parity-notice.js',
  'packages/ctm/public/js/machine-successor-view.js',
  'packages/ctm/public/js/active-session-search-fields.js',
  'packages/ctm/public/js/session-cleanup-fleet.js',
  'packages/ctm/public/js/session-cleanup.js',
  'packages/ctm/public/js/session-pin.js',
  'packages/ctm/public/js/list-reorder-drag.js',
  'packages/ctm/public/js/session-pin-order.js',
  'packages/ctm/public/js/session-pin-order-ui.js',
  'packages/ctm/public/js/session-status-precedence.js',
  'packages/ctm/public/js/session-phase.js',
  'packages/ctm/public/js/resume-state.js',
  'packages/ctm/public/js/prompt-anchor-core.js',
  'packages/ctm/public/js/terminal-text-plain.js',
  'packages/ctm/public/js/codex-transient-restore-sanitize.js',
  'packages/ctm/public/js/resume-noise.js',
  'packages/ctm/public/js/terminal-restore-state.js',
  'packages/ctm/public/js/history-window-core.js',
  'packages/ctm/public/js/history-transcript-pages.js',
  'packages/ctm/public/js/row-join.js',
  'packages/ctm/public/js/terminal/clean-copy.js',
  'packages/ctm/public/js/terminal/clean-copy-wire.js',
  'packages/ctm/public/js/history-painted-rows.js',
  'packages/ctm/public/js/live-rows-serializer.js',
  'packages/ctm/public/js/history-reader-park.js',
  'packages/ctm/public/js/terminal/history-identity.js',
  'packages/ctm/public/js/history-scroller.js',
  'packages/ctm/public/js/history-seek.js',
  'packages/ctm/public/js/history-page-fetch.js',
  'packages/ctm/public/js/history-entry-hold.js',
  'packages/ctm/public/js/history-seam-rejoin.js',
  'packages/ctm/public/js/history-app-seam.js',
  'packages/ctm/public/js/terminal-history-viewport.js',
  // Cross-seam selection: the reader's selection model and its wire are loaded
  // by public/index.html as ordinary marker-free <script src> files, so their bytes must move the
  // DESKTOP asset epoch. They sit at the end of the reader's own script line, in load order.
  'packages/ctm/public/js/terminal/seam-selection.js',
  'packages/ctm/public/js/terminal/seam-selection-wire.js',
  'packages/ctm/public/js/frame-nack-fence.js',
  'packages/ctm/public/js/terminal-geometry-claim.js',
  'packages/ctm/public/js/history-segments.js',
  'packages/ctm/public/js/history-prompt-header.js',
  'packages/ctm/public/js/unified-scrollbar.js',
  'packages/ctm/public/js/terminal-wheel.js',
  'packages/ctm/public/js/mouse-input-class.js',
  'packages/ctm/public/js/terminal-geometry-claim-ack.js',
  'packages/ctm/public/js/session-geometry-runtime.js',
  'packages/ctm/public/js/authority-adopt-rules.js',
  'packages/ctm/public/js/terminal-tail-readiness.js',
  'packages/ctm/public/js/apply-span.js',
  'packages/ctm/public/js/core/sweep-registry.js',
  'packages/ctm/public/js/core/wake-first-tick.js',
  'packages/ctm/public/js/core/session-status-store.js',
  'packages/ctm/public/js/activation-pressure.js',
  'packages/ctm/public/js/terminal-geometry-stabilizer.js',
  'packages/ctm/public/js/webgl-steward.js',
  'packages/ctm/public/js/terminal-reconciler.js',
  'packages/ctm/public/js/stream-resize-policy.js',
  'packages/ctm/public/js/flow-control-policy.js',
  'packages/ctm/public/js/image-normalize-decision.js',
  'packages/ctm/public/js/image-normalize.js',
  'packages/ctm/public/js/terminal-image-transport.js',
  'packages/ctm/public/js/image-composer-scan.js',
  'packages/ctm/public/js/terminal-paste-classify.js',
  'packages/ctm/public/js/terminal-image-orchestration.js', 'packages/ctm/public/js/surface-save-retry.js',
  'packages/ctm/public/js/terminal-attachment-send-failure.js',
  'packages/ctm/public/js/terminal-attachment-draft.js',
  'packages/ctm/public/js/terminal-queue-attachments.js',
  'packages/ctm/public/js/terminal-image-token-ack.js',
  'packages/ctm/public/js/terminal-image-submit-guard.js',
  'packages/ctm/public/js/tool-state.js',
  'packages/ctm/public/js/memda-draft-policy.js',
  'packages/ctm/public/js/memda-message-contract.js',
  'packages/ctm/public/js/memda-history-integrity.js',
  'packages/ctm/public/js/agent-ui-primitives.js', 'packages/ctm/public/js/send-refusal-copy.js',
  'packages/ctm/public/js/ctm-uploader.js',
  'packages/ctm/public/js/turn-step-model.js',
  'packages/ctm/public/js/stream-guards.js',
  'packages/ctm/public/js/notify-prefs.js',
  'packages/ctm/public/js/net-reliability.js',
  'packages/ctm/public/js/model-chip-label.js',
  'packages/ctm/public/js/coding-session-model-presentation.js',
  'packages/ctm/public/js/prompt-outbox.js', 'packages/ctm/public/js/prompt-outbox-confirm.js', 'packages/ctm/public/js/prompt-outbox-drain.js',
  'packages/ctm/public/js/history-view-proof.js',
  'packages/ctm/public/js/history-view-observation-fields.js',
  'packages/ctm/public/js/memda-history-request-registry.js',
  'packages/ctm/public/js/memda-turn-event-reducer.js',
  'packages/ctm/public/js/memda-history-operation-controller.js',
  'packages/ctm/public/js/memda-goal-projection.js',
  'packages/ctm/public/js/memda-external-interaction.js',
  'packages/ctm/public/js/memda-session-runtime-helpers.js',
  'packages/ctm/public/js/core/01-util.js',
  'packages/ctm/public/js/core/02-toast.js',
  // Notification-tier top-layer order (public/js/core/top-layer-order.js): the toast stack, the
  // screenshot waiting stack and the annotate overlay share the browser top layer with the owner-ask
  // popover so they draw above it. Loaded by public/index.html right after 02-toast.js.
  'packages/ctm/public/js/core/top-layer-order.js',
  'packages/ctm/public/js/core/pending-create.js',
  // The client's one copy of the path rules, loaded by public/index.html right here.
  'packages/ctm/public/js/core/fs-path.js',
  'packages/ctm/public/js/core/client-platform.js',
  // The setup section's server-OS wording, loaded by public/index.html right here.
  'packages/ctm/public/js/core/server-os-text.js',
  'packages/ctm/public/js/core/box-load.js',
  'packages/ctm/public/js/model-search.js',
  'packages/ctm/public/js/model-picker.js',
  'packages/ctm/public/js/model-choice-rows.js',
  'packages/ctm/public/js/model-picker-field.js',
  'packages/ctm/public/js/private-model-lifetime.js',
  'packages/ctm/public/js/session-model-picker-delegate-rows.js',
  'packages/ctm/public/js/session-model-picker.js',
  'packages/ctm/public/js/memda-session.js',
  'packages/ctm/public/js/ws/shared-memda-handlers.js',
  'packages/ctm/public/js/ws/live-dispatch.js',
  'packages/ctm/public/js/ws/wake-digest-dispatch.js',
  'packages/ctm/public/js/review-target.js',
  'packages/ctm/public/js/file-resolution-client.js',
  'packages/ctm/public/js/file-context-menu.js',
  'packages/ctm/public/js/file-reference.js',
  'packages/ctm/public/js/terminal-reference-adapter.js',
  'packages/ctm/public/js/document-review-links.js',
  'packages/ctm/public/js/terminal-url-links.js',
  'packages/ctm/public/js/conversation-turn-cards.js',
  'packages/ctm/public/js/root-review-actions.js',
  'packages/ctm/public/js/pasted-content.js',
  // Browser-entry split files: public/index.html loads the members below, not the entry; the entry is
  // still listed (its bytes are the module the members build) and its members follow it through
  // expandSectionFiles.
  'packages/ctm/public/js/message-renderer.js',
  'packages/ctm/public/js/message-renderer/core.js',
  'packages/ctm/public/js/message-renderer/parts/01-functions.js',
  'packages/ctm/public/js/message-renderer/parts/02-functions.js',
  'packages/ctm/public/js/message-renderer/parts/03-functions.js',
  'packages/ctm/public/js/message-renderer/parts/04-functions.js',
  'packages/ctm/public/js/message-renderer/init/01.js',
  'packages/ctm/public/js/message-renderer/init/02.js',
  'packages/ctm/public/js/message-renderer/init/03.js',
  'packages/ctm/public/js/message-renderer/init/04.js',
  'packages/ctm/public/js/native-subagent-review.js',
  'packages/ctm/public/js/main-thread-budget.js',
  'packages/ctm/public/js/render-coordinator.js',
  'packages/ctm/public/js/browser-qos.js',
  'packages/ctm/public/js/terminal-write-outcome.js',
  'packages/ctm/public/js/terminal-apply-supervisor.js',
  'packages/ctm/public/js/terminal-presentation-runtime.js',
  'packages/ctm/public/js/terminal-projection-recovery.js',
  'packages/ctm/public/js/terminal/composer-row-divergence.js',
  'packages/ctm/public/js/terminal-presentation-integration.js',
  'packages/ctm/public/js/stream-status-reconciler.js',
  'packages/ctm/public/js/conversation-page-contract.js',
  'packages/ctm/public/js/conversation-timeline-store.js',
  'packages/ctm/public/js/conversation-window-selector.js',
  'packages/ctm/public/js/conversation-loading-state.js', 'packages/ctm/public/js/conversation-follow.js', 'packages/ctm/public/js/conversation-jump-latest.js', 'packages/ctm/public/js/conversation-update-pill.js', // Conv view: same index.html <script> line
  'packages/ctm/public/js/conversation-timeline-controller.js',
  'packages/ctm/public/js/conversation-older-lane.js',
  'packages/ctm/public/js/root-private-state-runtime.js',
  'packages/ctm/public/js/root-profile-actions.js',
  'packages/ctm/public/js/root-readiness-actions.js',
  'packages/ctm/public/js/root-queue-actions.js',
  'packages/ctm/public/js/root-queue-builder-lifetime.js',
  'packages/ctm/public/js/queue-draft-recovery.js',
  'packages/ctm/public/js/root-draft-lifetime.js',
  'packages/ctm/public/js/net-scheduler.js', 'packages/ctm/public/js/surface-save-retry.js', // surface-save-remote: loaded by public/index.html right after net-scheduler.js; same line because this file sits on its 1500-line cap.
  'packages/ctm/public/js/stream-view.js',
  'packages/ctm/public/js/min-client-build.js',
  'packages/ctm/public/js/away-wake-client.js',
  'packages/ctm/public/js/client-error-sink.js',
  'packages/ctm/public/js/client-health-core.js',
  'packages/ctm/public/js/client-health-main.js',
  'packages/ctm/public/js/client-ws-dispatch-rollup.js',
  'packages/ctm/public/js/protocol.js',
  'packages/ctm/public/js/terminal-query-protocol.js',
  'packages/ctm/public/js/state-sync-cell-codec.js',
  'packages/ctm/public/js/terminal-projection-writer.js',
  'packages/ctm/public/js/state-sync-client/core.js',
  'packages/ctm/public/js/state-sync-client/parts/01-verify-frame.js',
  'packages/ctm/public/js/state-sync-client/parts/02-note-episode.js',
  'packages/ctm/public/js/state-sync-client/parts/03-alt-screen.js',
  'packages/ctm/public/js/state-sync-client/init/01.js',
  'packages/ctm/public/js/terminal-bootstrap-client.js',
  'packages/ctm/public/js/client-update-advisory.js',
  'packages/ctm/public/js/terminal-queue-plan.js',
  'packages/ctm/public/js/session-image-materialize.js',
  'packages/ctm/public/js/queue-remote-send.js',
  'packages/ctm/public/js/prompt-submission-client.js',
  'packages/ctm/public/js/queue-panel-submission-reconcile.js',
  'packages/ctm/public/js/prompt-submission-tray.js',
  'packages/ctm/public/js/screenshot-router.js',
  'packages/ctm/public/js/screenshot-capture-route.js', 'packages/ctm/public/js/screenshot-pickup-ui.js',
  'packages/ctm/public/js/upload-banner-state.js',
  'packages/ctm/public/js/standup-stale-followup.js',
  'packages/ctm/public/js/session-search-grammar.js',
  'packages/ctm/public/js/terminal/runtime-22.js',
  'packages/ctm/public/js/session-workspace-tracking.js',
  'packages/ctm/public/js/app/models-paged-client.js',
  // The "New Claude
  // sessions start with" card + the New Session "starts on" line, one client module both hosts call
  // into; index.html loads it just before app/models-tab.js.
  'packages/ctm/public/js/lead-default-model-ui.js',
  'packages/ctm/public/js/app/models-tab.js',
  'packages/ctm/public/js/app/coding-agent-upgrade.js',
  'packages/ctm/public/js/app/models-gateways.js',
  'packages/ctm/public/js/app/training-review.js',
  'packages/ctm/public/js/app/models-providers.js',
  'packages/ctm/public/js/app/models-makers.js',
  'packages/ctm/public/js/app/models-defaults.js',
  'packages/ctm/public/js/app/models-identity.js',
  'packages/ctm/public/js/app/models-provider-tls.js',
  'packages/ctm/public/js/app/backups-panel.js',
  'packages/ctm/public/js/app/worktree-delete.js',
  'packages/ctm/public/js/app/worktrees-panel.js',
  'packages/ctm/public/js/machine-pool-hub-bridge.js',
  'packages/ctm/public/js/machine-pool-shared.js',
  // The ONE copy of "answer an ask where it
  // is CHECKED", loaded by public/index.html immediately after machine-pool-shared.js (which resolves it
  // at call time) — its bytes are desktop-shell bytes like every other shell script's. The phone page
  // does not load it, so there is deliberately no MOBILE entry beside it.
  'packages/ctm/public/js/machine-remote-asks.js',
  // Step-up ceremony (js/core/step-up.js, step-up-sentence.js) removed by design: no
  // shell loads it, so it is no longer a shell asset.
  // The pool-config presenter both shells load (public/index.html and public/m/index.html, right after machine-pool-shared.js), so a change to its bytes moves the desktop/mobile shell epoch like every other shell script.
  'packages/ctm/public/js/pool-config-shared.js', 'packages/ctm/public/js/pool-config-controller.js', 'packages/ctm/public/js/machines-shared-config-section.js', // + the Shared configuration section
  'packages/ctm/public/js/machines-view-model.js',
  'packages/ctm/public/js/machines-switch-view.js', 'packages/ctm/public/js/machines-replicas-view.js',
  'packages/ctm/public/js/machines-card-html.js', 'packages/ctm/public/js/machines-name-edit.js', // machine-rename: the name-box commit seam, loaded right after the card html that renders its input
  'packages/ctm/public/js/fleet-settings-view.js',
  'packages/ctm/public/js/machine-access-shared.js', 'packages/ctm/public/js/machine-phone-origin.js', 'packages/ctm/public/js/phone-url-readiness-view.js', 'packages/ctm/public/js/access-methods-view.js', 'packages/ctm/public/js/access-methods-controller.js', 'packages/ctm/public/js/access-methods-mount.js',
  // The ONE "Join a pool" flow public/index.html loads right after the dialog markup it drives, so its bytes are desktop-shell bytes.
  'packages/ctm/public/js/machine-join-pool.js',
  'packages/ctm/public/js/machine-hub-presenter.js',
  'packages/ctm/public/js/machine-hub-switch-words.js',
  'packages/ctm/public/js/machine-hub-controls.js',
  'packages/ctm/public/js/app/machines-page.js',
  'packages/ctm/public/js/machines-relay-setup.js',
  'packages/ctm/public/js/app/machines-reach.js',
  'packages/ctm/public/js/app/machines-search.js',
  'packages/ctm/public/js/app/phone-access.js',
  'packages/ctm/public/js/app/plugin-access.js',
  'packages/ctm/public/js/app/plugins-tab-model.js',
  'packages/ctm/public/js/app/plugins-tab-catalog.js',
  'packages/ctm/public/js/app/plugins-tab.js',
  'packages/ctm/public/js/app/approvals-ui.js',
  'packages/ctm/public/js/app/restart-banner.js',
  'packages/ctm/public/js/app/topbar-priority-nav.js',
  'packages/ctm/public/js/background-work.js',
  'packages/ctm/public/js/core/session-selectors.js',
  'packages/ctm/public/js/core/session-commands.js',
  'packages/ctm/public/js/core/active-session-groups.js',
  'packages/ctm/public/js/core/active-computer-picker.js',
  'packages/ctm/public/js/core/recent-machine-source.js',
  'packages/ctm/public/js/core/review-terminal-history.js',
  'packages/ctm/public/js/core/new-session-machine-folders.js',
  'packages/ctm/public/js/core/away-banner.js',
  'packages/ctm/public/js/core/worker-tree.js',
  'packages/ctm/public/js/core/session-list-delta-client.js',
  // The desktop's session-group
  // scripts. public/index.html loads every one of them as an ordinary <script src> file with no A4
  // marker line, so their bytes reach the DESKTOP asset epoch only when this list names them — the same
  // rule the MOBILE list already applies to user-groups.js / program-group-render.js (the note in
  // S.MOBILE_SHELL_FILES flagged this desktop gap). A change to any of them must move the desktop epoch
  // so an installed client reloads the cached shell instead of running stale group code.
  'packages/ctm/public/js/core/program-groups.js',
  'packages/ctm/public/js/core/service-groups.js',
  'packages/ctm/public/js/core/program-group-render.js',
  'packages/ctm/public/js/core/grant-failure-text.js', 'packages/ctm/public/js/core/grant-card-util.js', 'packages/ctm/public/js/core/grant-card-queue.js', 'packages/ctm/public/js/surface-save-retry.js', 'packages/ctm/public/js/core/grant-card.js', 'packages/ctm/public/js/core/grant-card-hub-asks.js',
  'packages/ctm/public/js/core/pending-grant-pill.js',
  'packages/ctm/public/js/core/owner-asks-inbox-style.js',
  'packages/ctm/public/js/core/owner-asks-external.js', 'packages/ctm/public/js/core/owner-asks-inbox-dismiss.js',
  'packages/ctm/public/js/core/owner-asks-outcome.js', 'packages/ctm/public/js/core/owner-asks-answered.js', 'packages/ctm/public/js/core/owner-asks-permission-card.js', 'packages/ctm/public/js/core/owner-waiting-rule.js', 'packages/ctm/public/js/core/owner-asks-cards.js', 'packages/ctm/public/js/core/owner-ask-grant-card.js', 'packages/ctm/public/js/core/owner-asks-seen.js', 'packages/ctm/public/js/core/owner-asks-hidden.js', /* The per-browser hide the Dismiss writes */ 'packages/ctm/public/js/core/owner-presence-beat.js', 'packages/ctm/public/js/core/relay-prewarm.js', 'packages/ctm/public/js/terminal/box-composer.js', /* owner presence: the page loads it; relay prewarm: hub-desktop parity */ // The seen-receipt reporter, loaded immediately before the inbox that reads it
  'packages/ctm/public/js/core/owner-pair-now.js', 'packages/ctm/public/js/core/owner-asks-inbox.js',
  'packages/ctm/public/js/core/user-groups.js',
  'packages/ctm/public/js/core/active-session-tree.js',
  'packages/ctm/public/js/core/active-session-tree-ui-parts.js',
  'packages/ctm/public/js/core/active-session-tree-ui.js',
  'packages/ctm/public/js/core/program-em-resume.js',
  'packages/ctm/public/js/session-group-actions.js',
  'packages/ctm/public/js/core/session-group-gesture-actions.js',
  'packages/ctm/public/js/core/session-group-menu.js',
  'packages/ctm/public/js/core/recent-group-drag.js',
  'packages/ctm/public/js/core/message-origin.js',
  'packages/ctm/public/js/core/turn-activity-fold.js', 'packages/ctm/public/js/core/disclosure-state.js', // line-neutral: 12.js is at its 1500-line cap and is a member of the server.js split, so it cannot be split again
  'packages/ctm/public/js/core/session-update-runs.js',
  'packages/ctm/public/js/new-session-agent-availability.js',
  'packages/ctm/public/js/new-session-agent-grid.js',
  'packages/ctm/public/js/new-session-machine-section.js',
  'packages/ctm/public/js/new-session-worktree-gate.js',
  'packages/ctm/public/js/terminal-input-policy.js',
  'packages/ctm/public/js/session-transport-state.js',
  'packages/ctm/public/js/terminal-surface-resume-policy.js',
  'packages/ctm/public/js/restart-banner-policy.js',
  'packages/ctm/public/js/terminal/revived-chip.js',
  'packages/ctm/public/js/core/link-delay-view.js', 'packages/ctm/public/js/terminal/relay-link-state.js',
  'packages/ctm/public/js/terminal/relay-held-keys.js',
  'packages/ctm/public/js/terminal/runtime-01.js',
  'packages/ctm/public/js/terminal/runtime-02.js',
  'packages/ctm/public/js/terminal/runtime-03.js',
  'packages/ctm/public/js/terminal/runtime-04.js',
  'packages/ctm/public/js/terminal/runtime-05.js',
  'packages/ctm/public/js/terminal/runtime-06.js',
  'packages/ctm/public/js/terminal/runtime-07.js',
  'packages/ctm/public/js/terminal/runtime-08.js',
  'packages/ctm/public/js/terminal/runtime-09.js',
  'packages/ctm/public/js/terminal/runtime-10.js',
  'packages/ctm/public/js/terminal/runtime-10-b.js',
  'packages/ctm/public/js/terminal/runtime-11.js',
  'packages/ctm/public/js/terminal/runtime-12.js',
  'packages/ctm/public/js/terminal/runtime-12-b.js',
  'packages/ctm/public/js/terminal/runtime-13.js',
  'packages/ctm/public/js/terminal/runtime-13-b.js',
  'packages/ctm/public/js/terminal-apply-stall.js',
  'packages/ctm/public/js/terminal/runtime-14.js',
  'packages/ctm/public/js/terminal/runtime-15.js',
  'packages/ctm/public/js/terminal/runtime-15-b.js',
  'packages/ctm/public/js/terminal/state-sync-receipt-test-hook.js',
  'packages/ctm/public/js/terminal/runtime-16.js',
  'packages/ctm/public/js/terminal/runtime-17.js',
  'packages/ctm/public/js/terminal/frame-completion-fence-diag.js',
  'packages/ctm/public/js/terminal/runtime-18.js',
  'packages/ctm/public/js/terminal/runtime-18-b.js',
  'packages/ctm/public/js/terminal/runtime-19.js',
  'packages/ctm/public/js/terminal/warm-terminal-guard.js', 'packages/ctm/public/js/terminal/runtime-20.js',
  'packages/ctm/public/js/composer-image-tokens.js', 'packages/ctm/public/js/terminal/conv-composer-send.js', 'packages/ctm/public/js/terminal/conv-composer.js', 'packages/ctm/public/js/terminal/conv-composer-slash.js', 'packages/ctm/public/js/terminal/conv-only-session.js',
  'packages/ctm/public/js/sidebar-active-reveal.js',
  'packages/ctm/public/js/terminal/runtime-21.js', 'packages/ctm/public/js/terminal/typed-paint-recorder.js', 'packages/ctm/public/js/terminal/screen-truth.js',
  'packages/ctm/public/js/terminal/runtime-23.js',
  'packages/ctm/public/js/presentation-projection-registry.js',
  // The shared auth vocabulary +
  // bounded trace that public/index.html loads (before desktop-auth-bootstrap.js). They are ordinary
  // <script src> files, so no A4 marker line names them — the epoch list has to.
  'packages/ctm/public/js/auth-recovery-policy.js',
  'packages/ctm/public/js/auth-recovery-trace.js',
  // The desktop's recovery adapter. index.html loads desktop-auth-bootstrap.js, so a
  // change to its bytes must move the DESKTOP asset epoch.
  'packages/ctm/public/js/desktop-auth-bootstrap.js',
  'packages/ctm/public/js/private-state-scope.js',
  'packages/ctm/public/js/root-prompt-history-lifetime.js',
  'packages/ctm/public/js/prompt-organize.js',
  'packages/ctm/public/js/prompt-editor-modes.js',
  'packages/ctm/public/js/prompt-editor-chrome.js',
  'packages/ctm/public/js/prompt-reuse.js',
  'packages/ctm/public/js/prompt-diff.js',
  'packages/ctm/public/js/pe-private-preferences.js',
  'packages/ctm/public/js/pe-private-backup-view.js',
  'packages/ctm/public/js/pe-private-content-loaders.js',
  'packages/ctm/public/js/pe-private-content-lifetime.js',
  'packages/ctm/public/js/prompts.js',
  'packages/ctm/public/js/reviews.js',
  'packages/ctm/public/js/review-sources-panel.js',
  'packages/ctm/public/js/review-tree.js',
  'packages/ctm/public/js/review-hub-sections.js',
  'packages/ctm/public/js/review-pane.js',
  'packages/ctm/public/js/review-edit.js',
  'packages/ctm/public/js/review-file-comments.js',
  'packages/ctm/public/js/review-comments-rail.js',
  'packages/ctm/public/js/review-doc-blocks.js',
  'packages/ctm/public/js/feedback.js',
  'packages/ctm/public/js/memda-core.js',
  'packages/ctm/public/js/memda/transport.js',
  'packages/ctm/public/js/memda/shell.js',
  'packages/ctm/public/js/memda/views/inbox.js',
  'packages/ctm/public/js/memda/views/jobs.js',
  'packages/ctm/public/js/memda/views/connections.js',
  'packages/ctm/public/js/memda/location.js',
  'packages/ctm/public/js/memda/slack-cards.js',
  'packages/ctm/public/js/memda/chat-conversation.js',
  'packages/ctm/public/js/memda/composer-autosize.js',
  'packages/ctm/public/js/memda/views/chat.js',
  'packages/ctm/public/js/memda/views/skills.js',
  'packages/ctm/public/js/memda/views/memory.js',
  'packages/ctm/public/js/memda/views/system.js',
  'packages/ctm/public/js/memda/dictation.js',
  'packages/ctm/public/js/memda.js',
  'packages/ctm/public/js/memda/core.js',
  'packages/ctm/public/js/memda/parts/01-functions.js',
  'packages/ctm/public/js/memda/parts/02-functions.js',
  'packages/ctm/public/js/memda/init/01.js',
  'packages/ctm/public/js/memda/init/02.js',
  'packages/ctm/public/js/setup-private-services-github-card.js',
  'packages/ctm/public/js/setup-private-services-cache.js',
  'packages/ctm/public/js/setup-private-services-lifetime.js',
  'packages/ctm/public/js/device-scope-editor.js',
  'packages/ctm/public/js/setup.js',
  'packages/ctm/public/js/setup-repo-trust-card.js',
  'packages/ctm/public/js/setup-egress.js',
  'packages/ctm/public/js/setup-mac-permissions.js',
  // Split by tools/split-file.js: public/index.html's
  // last inline <script> block moved verbatim to this classic script, loaded in place by the page's own
  // `<script src="js/index/init-01.js">` tag -- so its bytes are desktop-shell bytes and the epoch moves with it.
  'packages/ctm/public/js/index/init-01.js', 'packages/ctm/public/js/index/restore-narration-watchdog.js',
  // The desktop's lazily loaded assets — no <script>/<link> tag names them, so the tag census in
  // tests/app-version-a4-sections.test.js cannot see them and only an entry here puts their bytes in
  // the DESKTOP epoch (LAZY_LOADED_ASSETS names the loader file:line that pulls each in):
  // setup-private-services-github-card.js appends the two GitHub card modules as <script> tags;
  // client-health-main.js starts client-health-worker.js, which importScripts client-health-core.js;
  // image-normalize.js starts image-normalize-worker.js, which imports image-normalize-decision.js
  // (listed above); machine-access.css @imports machine-hub.css.
  'packages/ctm/public/js/setup-github-lifetime.js',
  'packages/ctm/public/js/setup-github-accounts.js',
  'packages/ctm/public/js/client-health-worker.js',
  'packages/ctm/public/js/image-normalize-worker.js',
  'packages/ctm/public/css/machine-hub.css',
]);

S.MOBILE_SHELL_FILES = Object.freeze([
  'packages/ctm/public/m/index.html', 'packages/ctm/public/js/core/machine-owner-label.js', // public/m/index.html loads the ONE label policy, so its bytes belong to the mobile epoch; appended to this row (not its own line) because the file sits on its 1500-line cap.
  'packages/ctm/public/m/claim.html',
  'packages/ctm/public/m/app.css',
  'packages/ctm/public/m/landscape.css', // Phone landscape: the compact landscape layout, linked by index.html right after app.css, so a phone reload moves the shell epoch and picks up its bytes. Kept on one line: this list sits at its 1500-line cap (see the packed rows below for the same idiom).
  'packages/ctm/public/js/terminal/clean-copy.js', 'packages/ctm/public/m/live-tail-copy.js', 'packages/ctm/public/m/desktop-pairing-card.js', 'packages/ctm/public/m/app.js', // The phone Live-terminal copy; index.html loads desktop-pairing-card.js right before app.js
  // The outcome registry and the phone's send state machine.
  'packages/ctm/public/js/core/remote-outcome-codes.js',
  'packages/ctm/public/m/send-outcome.js', 'packages/ctm/public/js/send-refusal-copy.js', 'packages/ctm/public/m/pending-echo.js', 'packages/ctm/public/js/core/phone-prompt.js', 'packages/ctm/public/m/prompt-card-screen.js', 'packages/ctm/public/m/prompt-card-geometry.js', 'packages/ctm/public/m/prompt-card-feedback.js', 'packages/ctm/public/m/prompt-card.js', 'packages/ctm/public/m/prompt-card-triggers.js', // The PhonePrompt model + the ONE prompt card, both loaded by public/m/index.html. prompt-card.js's inline-row renderer + mount pass, loaded before the card. The card's geometry-borrow state machine, loaded right after the renderer. The card's pinned foot + "every tap answers" feedback, loaded right after the geometry module. The trigger state machine loaded right after the card. pending-echo.js holds the dangling-token strip + the supersede test, loaded before app.js.
  'packages/ctm/public/m/reconnect-policy.js',
  // claim.html's controller, which requires /m/reconnect-policy.js above.
  'packages/ctm/public/m/claim-recovery.js',
  'packages/ctm/public/m/sw.js', 'packages/ctm/public/js/core/notice-dismiss.js', // The shared dismiss store, loaded by public/m/index.html in <head> before any banner code; appended onto this line (not its own) because the file sits exactly on its 1500-line cap.
  'packages/ctm/public/js/porter-stemmer.js',
  'packages/ctm/public/js/agent-command.js',
  'packages/ctm/public/js/session-search-utils.js',
  'packages/ctm/public/js/image-normalize.js',
  'packages/ctm/public/js/conversation-turn-cards.js',
  'packages/ctm/public/js/message-renderer.js',
  'packages/ctm/public/js/document-review-links.js',
  'packages/ctm/public/js/session-phase.js',
  'packages/ctm/public/js/background-work.js',
  'packages/ctm/public/js/landing-chip-text.js', 'packages/ctm/public/js/git-count-text.js',
  // The shared auth vocabulary + bounded trace that public/m/index.html loads.
  'packages/ctm/public/js/auth-recovery-policy.js',
  'packages/ctm/public/js/auth-recovery-trace.js',
  // The phone's recovery adapters — the same shared DesktopOwnerAccess, the phone's
  // principal-access owner and the More tab card that renders the trace. public/m/index.html loads
  // all three, so their bytes belong to the MOBILE asset epoch.
  'packages/ctm/public/js/desktop-auth-bootstrap.js',
  'packages/ctm/public/m/principal-access.js',
  // The unreachable notice public/m/index.html loads before /m/app.js.
  'packages/ctm/public/m/reachability-notice.js',
  'packages/ctm/public/m/session-unreachable.js', 'packages/ctm/public/m/transcript-retry.js', // The phone detail view's transient-verify code, its ONE re-run and the identity-pause notice, loaded by public/m/index.html right after session-unreachable.js (whose renderNotice it extends). Packed onto this row: the list sits at its 1500-line cap.
  // The blocked-state
  // classifier + card public/m/app.js delegates to. Ordinary script bytes with no A4 marker line, so
  // the MOBILE asset epoch has to name it (a change must reach an installed phone).
  'packages/ctm/public/m/phone-blocked-state.js',
  // The instance-change decision public/m/index.html loads before /m/app.js.
  // Ordinary script bytes with no A4 marker line, so the MOBILE asset epoch has to name it.
  'packages/ctm/public/m/instance-change.js',
  // The phone's one-line
  // service-health banner public/m/index.html loads before /m/app.js and public/m/sw.js precaches.
  // Ordinary script bytes with no A4 marker line, so the MOBILE asset epoch has to name it.
  'packages/ctm/public/m/memda-health.js',
  // The phone's wake record and computer names, loaded before /m/app.js, no A4 marker line.
  'packages/ctm/public/m/wake-status.js',
  // The phone's one-line relay link status in #composer-status, loaded before /m/app.js.
  'packages/ctm/public/js/core/link-delay-view.js', 'packages/ctm/public/m/relay-link-status.js',
  // The phone's program-collapse state and its box filter — ordinary
  // <script src> files with no A4 marker line, so the MOBILE asset epoch has to name them (a change
  // to either one must reach an installed phone, which serves the cached shell until the epoch moves).
  'packages/ctm/public/m/program-collapse.js',
  // The phone's group sheet and the ONE grouping rule it
  // shares with the desktop. public/m/index.html loads both as ordinary <script src> files with no A4
  // marker line, so the MOBILE asset epoch has to name them — a change to either must reach an
  // installed phone, which serves the cached shell until the epoch moves.
  'packages/ctm/public/m/session-groups.js',
  'packages/ctm/public/js/core/user-groups.js',
  // The phone's other session-group asset -- the renderer that
  // writes the group heads and the "⋯" door. public/m/index.html loads it and public/m/sw.js precaches it,
  // but this list did not name it, so its bytes moved no MOBILE asset epoch. (The desktop epoch had the
  // same gap -- public/index.html loads it too -- and that gap is now closed: DESKTOP_SHELL_FILES names
  // this file and the rest of the desktop session-group scripts.)
  'packages/ctm/public/js/core/program-group-render.js', 'packages/ctm/public/js/core/service-groups.js', 'packages/ctm/public/js/core/phone-home-model.js', // public/m/index.html loads the phone Status model and the service-grouping rule it resolves, so their bytes move the MOBILE epoch (same line: the list is at its 1500-line cap).
  'packages/ctm/public/m/box-self.js', 'packages/ctm/public/m/box-filter.js', 'packages/ctm/public/m/delivery-status-copy.js', 'packages/ctm/public/m/session-chrome.js', 'packages/ctm/public/m/session-chrome.css', 'packages/ctm/public/m/status-freshness.js', 'packages/ctm/public/m/row-age-ticker.js', // The notice foundation + the 60 px header, loaded by public/m/index.html after app.css and before landscape.css; the freshness model + receipt sender and the shared row-age ticker onto this same row, loaded by public/m/index.html before app.js (the list is at its 1500-line cap).
  'packages/ctm/public/m/owner-asks.js',
  'packages/ctm/public/m/more.js',
  // The phone's MEMDA tab is the shared shell + the seven native
  // views (public/m/index.html loads them), so a change to any of them must move
  // the MOBILE asset epoch — same reasoning as DESKTOP_SHELL_FILES above.
  'packages/ctm/public/css/memda.css',
  'packages/ctm/public/js/memda-core.js',
  'packages/ctm/public/js/memda/transport.js',
  'packages/ctm/public/js/memda/shell.js',
  'packages/ctm/public/js/memda/chat-conversation.js',
  'packages/ctm/public/js/memda/composer-autosize.js',
  'packages/ctm/public/js/memda/dictation.js',
  'packages/ctm/public/js/memda/views/chat.js',
  'packages/ctm/public/js/memda/views/inbox.js',
  'packages/ctm/public/js/memda/views/jobs.js',
  'packages/ctm/public/js/memda/views/skills.js',
  'packages/ctm/public/js/memda/views/memory.js',
  'packages/ctm/public/js/memda/views/connections.js',
  'packages/ctm/public/js/memda/views/system.js',
  // The phone's remaining page assets, in public/m/index.html load order. Every one of them is an
  // ordinary, marker-free <script src> / <link rel="stylesheet"> URL the phone page loads, so
  // nothing else names those bytes: without an entry here a change to the file moves no MOBILE asset
  // epoch, and an installed phone keeps running the cached shell. Same rule DESKTOP_SHELL_FILES
  // applies to public/index.html; the guard test that fails when either page grows a local
  // script/stylesheet its list does not name lives in tests/app-version-a4-sections.test.js.
  'packages/ctm/public/js/vendor/dompurify-3.4.17.min.js',
  'packages/ctm/public/js/mobile-markdown-fallback.js',
  'packages/ctm/public/js/mobile-review-core.js',
  'packages/ctm/public/js/session-home-buckets.js',
  'packages/ctm/public/js/core/active-session-groups.js',
  // The client's one copy of the path rules, loaded by public/m/index.html right here.
  'packages/ctm/public/js/core/fs-path.js',
  'packages/ctm/public/js/core/client-platform.js',
  'packages/ctm/public/js/core/worker-tree.js',
  'packages/ctm/public/js/core/program-groups.js',
  'packages/ctm/public/js/core/grant-failure-text.js', 'packages/ctm/public/js/core/grant-card-util.js', 'packages/ctm/public/js/core/grant-card-queue.js', 'packages/ctm/public/js/core/grant-card.js', 'packages/ctm/public/js/core/grant-card-hub-asks.js',
  'packages/ctm/public/js/pasted-content.js',
  'packages/ctm/public/js/core/message-origin.js',
  'packages/ctm/public/js/core/provider-user-context-patterns.js',
  'packages/ctm/public/js/core/turn-activity-fold.js', 'packages/ctm/public/js/core/disclosure-state.js', // line-neutral: 12.js is at its 1500-line cap and is a member of the server.js split, so it cannot be split again
  'packages/ctm/public/js/core/session-update-runs.js',
  'packages/ctm/public/js/model-chip-label.js',
  'packages/ctm/public/js/ctm-uploader.js',
  'packages/ctm/public/js/turn-step-model.js',
  'packages/ctm/public/js/native-subagent-review.js',
  'packages/ctm/public/js/review-target.js',
  'packages/ctm/public/js/file-resolution-client.js',
  'packages/ctm/public/js/file-context-menu.js',
  'packages/ctm/public/js/file-reference.js',
  'packages/ctm/public/js/terminal-reference-adapter.js',
  'packages/ctm/public/js/mobile-file-link-router.js',
  'packages/ctm/public/js/client-error-sink.js',
  'packages/ctm/public/js/memda-turn-event-reducer.js',
  'packages/ctm/public/js/app/models-paged-client.js',
  'packages/ctm/public/js/private-model-lifetime.js',
  'packages/ctm/public/js/coding-session-model-presentation.js',
  'packages/ctm/public/js/session-model-picker-delegate-rows.js',
  'packages/ctm/public/js/session-model-picker.js',
  'packages/ctm/public/js/model-search.js',
  'packages/ctm/public/m/model-sheet.js',
  'packages/ctm/public/m/detail-fold.js',
  'packages/ctm/public/m/overlay-navigation.js',
  'packages/ctm/public/m/phone-presence.js', 'packages/ctm/public/m/transcript-freshness.js', // index.html loads transcript-freshness.js right after phone-presence.js (same line: 12.js is at its 1500-line freeze)
  'packages/ctm/public/m/update-notice.js',
  'packages/ctm/public/m/principal-ui-policy.js',
  'packages/ctm/public/m/command-outcome-policy.js',
  'packages/ctm/public/m/outbox-persistence.js',
  'packages/ctm/public/js/private-state-scope.js',
  'packages/ctm/public/m/private-state-runtime.js',
  'packages/ctm/public/m/private-cache.js',
  'packages/ctm/public/m/private-api.js',
  'packages/ctm/public/m/private-health-actions.js',
  'packages/ctm/public/m/private-worktree-actions.js',
  'packages/ctm/public/m/private-history-skill-actions.js',
  'packages/ctm/public/m/private-queue-actions.js',
  'packages/ctm/public/m/private-push-actions.js',
  'packages/ctm/public/m/private-terminal-choice-actions.js',
  'packages/ctm/public/m/session-pins.js',
  'packages/ctm/public/m/session-row.js',
  'packages/ctm/public/js/agent-ui-primitives.js',
  'packages/ctm/public/js/memda/location.js',
  'packages/ctm/public/js/memda/slack-cards.js',
  'packages/ctm/public/js/machine-pool-hub-bridge.js',
  'packages/ctm/public/js/machine-pool-shared.js',
  // The pool-config presenter both shells load (public/index.html and public/m/index.html, right after machine-pool-shared.js), so a change to its bytes moves the desktop/mobile shell epoch like every other shell script.
  'packages/ctm/public/js/pool-config-shared.js', 'packages/ctm/public/js/pool-config-controller.js', 'packages/ctm/public/js/machines-shared-config-section.js', // + the Shared configuration section
  'packages/ctm/public/js/machines-view-model.js',
  'packages/ctm/public/js/machines-switch-view.js', 'packages/ctm/public/js/machines-replicas-view.js',
  'packages/ctm/public/js/machines-card-html.js', 'packages/ctm/public/js/machines-name-edit.js', // machine-rename: the name-box commit seam, loaded right after the card html that renders its input
  'packages/ctm/public/js/fleet-settings-view.js',
  'packages/ctm/public/js/machine-access-shared.js', 'packages/ctm/public/js/machine-phone-origin.js', 'packages/ctm/public/js/phone-url-readiness-view.js', 'packages/ctm/public/js/access-methods-view.js', 'packages/ctm/public/js/access-methods-controller.js', 'packages/ctm/public/js/access-methods-mount.js',
  // The ONE "Join a pool" flow public/m/index.html loads right after the dialog markup it drives — phone-shell bytes like the markup's.
  'packages/ctm/public/js/machine-join-pool.js',
  'packages/ctm/public/js/machine-hub-presenter.js',
  'packages/ctm/public/js/machine-hub-switch-words.js',
  'packages/ctm/public/js/machine-hub-controls.js',
  'packages/ctm/public/m/pool-failover.js',
  'packages/ctm/public/m/machines.js',
  'packages/ctm/public/m/machine-surface-lifecycle.js',
  'packages/ctm/public/js/restart-banner-policy.js',
  'packages/ctm/public/js/core/owner-asks-inbox-style.js',
  'packages/ctm/public/js/core/owner-asks-external.js', 'packages/ctm/public/js/core/owner-asks-inbox-dismiss.js',
  'packages/ctm/public/js/core/owner-asks-outcome.js', 'packages/ctm/public/js/core/owner-asks-answered.js', 'packages/ctm/public/js/core/owner-asks-permission-card.js', 'packages/ctm/public/js/core/owner-waiting-rule.js', 'packages/ctm/public/js/core/owner-asks-cards.js', 'packages/ctm/public/js/core/owner-ask-grant-card.js', 'packages/ctm/public/js/core/owner-asks-seen.js', 'packages/ctm/public/js/core/owner-asks-hidden.js', /* The per-browser hide the Dismiss writes */ 'packages/ctm/public/js/core/owner-presence-beat.js', 'packages/ctm/public/js/core/relay-prewarm.js', 'packages/ctm/public/js/terminal/box-composer.js', /* owner presence: the page loads it; relay prewarm: hub-desktop parity */ // The seen-receipt reporter, loaded immediately before the inbox that reads it
  'packages/ctm/public/js/core/owner-pair-now.js', 'packages/ctm/public/js/core/owner-asks-inbox.js',
  'packages/ctm/public/js/sidebar-active-reveal.js',
  'packages/ctm/public/m/active-row-reveal.js', 'packages/ctm/public/m/scroll-nav.js', 'packages/ctm/public/m/show-less-dock.js', 'packages/ctm/public/m/home-screen-hint.js', 'packages/ctm/public/m/reading-anchor.js', 'packages/ctm/public/m/prompt-turn-tap.js',
  'packages/ctm/public/css/agent-ui-primitives.css',
  'packages/ctm/public/css/native-subagent-review.css',
  'packages/ctm/public/css/machine-access.css',
  // The phone's lazily loaded assets (no tag names them; see LAZY_LOADED_ASSETS in
  // tests/app-version-a4-sections.test.js): image-normalize.js spins up image-normalize-worker.js,
  // which imports image-normalize-decision.js; machines.js injects prompt-diff.js when a diff is
  // shown; machine-access.css @imports machine-hub.css. Each is phone-shell bytes, so each needs a
  // MOBILE entry for a change to reach an installed phone.
  'packages/ctm/public/js/image-normalize-worker.js',
  'packages/ctm/public/js/image-normalize-decision.js',
  'packages/ctm/public/js/prompt-diff.js',
  'packages/ctm/public/css/machine-hub.css',
]);

S._appVersionInfoCache = null;
S._lastAppVersionBroadcastIdentity = '';
S._bootAppVersionInfo = null;
S._pendingClientUpdateAdvisory = null;
S._lastClientUpdateAdvisoryIdentity = '';

// Shared with the read-pool worker op `appVersionSignature` (see lib) — identical values
// whichever thread computes them.
{ const __split_t = require('../../lib/app-version-signature'); S.statSignatureForFiles = __split_t.statSignatureForFiles; S.hashFileContents = __split_t.hashFileContents; S.expandSectionFiles = __split_t.expandSectionFiles; }

// A4 file splits: the watched / hashed lists also carry every section and part file of the listed
// entries (server.js -> server/**, index.html -> js/dashboard/**, memda-session.js ->
// js/memda-session/**, css parts, ...), derived once at boot from the entries' generated marker
// lines (lib/app-version-signature.js expandSectionFiles), so editing a section moves the
// buildId / asset hashes exactly as editing the entry did before the split. Public texts come from
// the boot static snapshot (no extra disk reads); the build list's public files are already all
// listed (PUBLIC_ASSET_FILES), so only its non-public entries are expanded.
// The prefix is DERIVED from the public list (never a layout literal) so a path rewrite that moves
// this file's tree cannot leave the comparison behind: every entry is the prefix + its own asset
// path (`/...`), so the first entry minus that path is the prefix, trailing slash included.
const _A4_PUBLIC_PREFIX = `${S.PUBLIC_ASSET_FILES[0].slice(0, -S._bootStaticAssets.paths[0].length)}/`;
function _bootSnapshotText(rel) {
  if (!rel.startsWith(_A4_PUBLIC_PREFIX)) return undefined;
  const bytes = S._bootStaticAssets.get('/' + rel.slice(_A4_PUBLIC_PREFIX.length));
  return bytes ? bytes.toString('utf8') : null;
}
S.APP_BUILD_ID_WATCH_FILES = Object.freeze(Array.from(new Set([
  ...S.APP_BUILD_ID_FILES,
  ...S.expandSectionFiles(path.join(S.__dirname, '../..'), S.APP_BUILD_ID_FILES.filter((rel) => !rel.startsWith(_A4_PUBLIC_PREFIX))),
])));
S.DESKTOP_SHELL_WATCH_FILES = Object.freeze(S.expandSectionFiles(path.join(S.__dirname, '../..'), S.DESKTOP_SHELL_FILES, _bootSnapshotText));
S.MOBILE_SHELL_WATCH_FILES = Object.freeze(S.expandSectionFiles(path.join(S.__dirname, '../..'), S.MOBILE_SHELL_FILES, _bootSnapshotText));

// Move the watch tick's ~40 statSync + change-triggered SHA-256 hashing to the read pool.
// One op returns { statSig, hashes? } (hashes only when statSig moved vs the previous value in
// the payload); main keeps the cache/compare/broadcast logic. Pool failure → keep the previous
// version info (skip tick), never stat/hash on main. CTM_APP_VERSION_OFFLOAD=0 restores the
// legacy on-main watch compute.
S.CTM_APP_VERSION_OFFLOAD = process.env.CTM_APP_VERSION_OFFLOAD !== '0';
S._appVersionBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_APP_VERSION_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_APP_VERSION_COOLDOWN_MS) || 60000),
});

S.STATIC_ASSET_EPOCH_WATCH_MS = (() => {
  const configured = Number(process.env.CTM_STATIC_ASSET_EPOCH_WATCH_MS);
  if (configured === 0) return 0;
  return Math.max(5000, Number.isFinite(configured) && configured > 0
    ? configured
    : 5 * 60 * 1000);
})();

S._staticAssetEpochBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_STATIC_ASSET_EPOCH_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_STATIC_ASSET_EPOCH_COOLDOWN_MS) || 60000),
});

// Pin the backend identity before the listeners accept normal traffic. The
// watcher may observe newer files later, but clients are told that those assets
// require a backend restart instead of hot-reloading into a mixed protocol.
S._bootAppVersionInfo = apiDiagnostics.getAppVersionInfo({ forceStat: true });

// apiUpdatesCheck/apiUpdatesApply/
// apiUpdatesTelemetry moved to lib/api/worktrees.js (registered via
// registerApiRoutes('worktrees', ...) + dispatched by lib/api-router.js at
// the top of handleApi). configure() is called here because this is the
// first point in server.js where every dependency it needs (_updateState,
// getCurrentVersion, updateStateIsStale, refreshUpdateState, telemetry,
// memdaSupervisor, worktree cwd/worker helpers) is already initialized —
// several of those are top-level `const`s declared later in this file than
// the sub-router setup near externalConnectorHostApi/browserHostApi, so
// calling configure() any earlier would hit the temporal dead zone.
S.worktreesApi.configure({
  updateState: S._updateState,
  getCurrentVersion: apiDiagnostics.getCurrentVersion,
  build: S._bootBuildSha, // Threaded to apiRestartMemda's accepted-path ledger entry
  // The pair protocol this CTM booted with (captured in init/01.js
  // beside _bootBuildSha) — apiRestartMemda refuses a Memda-only restart that is ahead of it.
  bootPairProtocol: S._bootPairProtocol,
  updateStateIsStale: S.updateStateIsStale,
  refreshUpdateState: S.refreshUpdateState,
  telemetry: S.telemetry,
  memdaSupervisor: S.memdaSupervisor,
  resolveWorktreeApiCwd: papiCapabilities._resolveWorktreeApiCwd,
  worktreeJsonHeaders: S.WORKTREE_JSON_HEADERS,
  validGitRef: VALID_GIT_REF,
  runWorktreeWorkerOp: runCtm._runWorktreeWorkerOp,
  invalidateWorktreeCaches: phandleKill._invalidateWorktreeCaches,
  installRoot: path.join(S.__dirname, '../..'),
  projectRoot: S._projectRoot,
  apiListWorktrees: computeWorktree.apiListWorktrees,
  apiCreateWorktree: computeWorktree.apiCreateWorktree,
  apiCancelWorktreeCreateJob: papiCapabilities.apiCancelWorktreeCreateJob,
  apiGetWorktreeCreateJob: papiCapabilities.apiGetWorktreeCreateJob,
  apiSyncWorktree: computeWorktree.apiSyncWorktree,
  apiSyncAllWorktrees: computeWorktree.apiSyncAllWorktrees,
  apiWorktreeInventory: computeWorktree.apiWorktreeInventory,
  apiDeleteBranches: computeWorktree.apiDeleteBranches,
  apiCleanupWorktrees: computeWorktree.apiCleanupWorktrees,
  apiAdoptBranch: computeWorktree.apiAdoptBranch,
  apiRemoveWorktree: computeWorktree.apiRemoveWorktree,
});
S.worktreesApi.register();
// The daily disk reaper's
// read-only ownership route. configure() injects the session matcher from the SAME computeWorktree
// module worktreesApi above uses — lib/** may not import server/** (lint/dependency-rules.json), so the
// matcher is passed in rather than required; the module's own `require('../../db')` fallback supplies
// the core handle (lib/api/fleet.js:115 idiom). register() mounts GET /api/disk-reaper/ownership;
// Its status/run/alarm rows are appended to the same module (lib/api/disk-reaper.js).
S.diskReaperApi = require('../../lib/api/disk-reaper');
S.diskReaperApi.configure({ findActiveSessionForWorktree: computeWorktree._findActiveSessionForWorktree });
S.diskReaperApi.register();
// devFaultApi's own primary-safety gate (lib/dev-fault-injection.js) refuses arm/clear unless getInstanceTag() is an explicit non-'primary' dev tag.
S.devFaultApi.configure({
  getInstanceTag: () => S.INSTANCE_TAG, readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse, recordDiagnostic: wsOutbound.recordSessionDiagnostic,
}); S.devFaultApi.register();
// The setup-network/runtime-approvals clusters, moved to
// lib/api/setup-network.js + lib/api/runtime-approvals.js via the
// ROUTE_DECLINED seam (lib/api-router.js) — see those modules' headers.
// handleRuntimeApprovalsApi is a top-level `async function` declaration below
// (hoisted), so it's already defined at this point in module evaluation even
// though its body appears later in this file.
// handleSetupNetwork moved VERBATIM to lib/api/setup-network.js
// and is no longer passed here; what it closed over is injected instead.
// The two mutable bindings are getters so a later reassignment in this file
// stays visible.
S.setupNetworkApi.configure({ CONFIG_DIR: S.CONFIG_DIR, CTM_SESSION_STREAM_SLICE: S.CTM_SESSION_STREAM_SLICE, PORT: S.PORT, _applyTransportEnvValues: golivePreflight._applyTransportEnvValues, _cacheGolivePlan: golivePreflight._cacheGolivePlan, _connectionHealthForPairing: stateSync._connectionHealthForPairing,
  _goliveManifestRefreshLease: S._goliveManifestRefreshLease, _golivePlan: S._golivePlan, _invalidateGoliveProbes: golivePreflight._invalidateGoliveProbes, _mergeAllowedOriginTransportEnv: golivePreflight._mergeAllowedOriginTransportEnv, _mergeCloudflareTransportEnv: golivePreflight._mergeCloudflareTransportEnv, _noteMicrosoftTunnelOrigin: golivePreflight._noteMicrosoftTunnelOrigin,
  _readSetupJsonBody: golivePreflight._readSetupJsonBody, _runMicrosoftTunnelRecovery: golivePreflight._runMicrosoftTunnelRecovery, _scheduleTransportRestart: golivePreflight._scheduleTransportRestart, _tailscaleCertificateSupervisor: S._tailscaleCertificateSupervisor, _transportEnvValuesFromInput: golivePreflight._transportEnvValuesFromInput, _transportNetworkStatus: golivePreflight._transportNetworkStatus,
  applyCloudflareFallbackSetup: S.applyCloudflareFallbackSetup, applyMicrosoftDevTunnelSetup: S.applyMicrosoftDevTunnelSetup, checkMicrosoftDevTunnelLoginStatus: S.checkMicrosoftDevTunnelLoginStatus, clearMicrosoftDevTunnelTraffic: S.clearMicrosoftDevTunnelTraffic, detectMicrosoftDevTunnelSetup: S.detectMicrosoftDevTunnelSetup, detectTailscaleSetup: S.detectTailscaleSetup,
  generateTailscaleCert: S.generateTailscaleCert, getMicrosoftDevTunnelProgress: S.getMicrosoftDevTunnelProgress, isLocalOrTailnetRequest: S.isLocalOrTailnetRequest, loadManagedTunnelState: S.loadManagedTunnelState, logoutMicrosoftDevTunnelUser: S.logoutMicrosoftDevTunnelUser, managedTunnelDesiredRunning: S.managedTunnelDesiredRunning,
  probeMicrosoftDevTunnelPublicAccess: S.probeMicrosoftDevTunnelPublicAccess, redactGolivePlanSteps: S.redactGolivePlanSteps, resetMicrosoftDevTunnelPrivateAccess: S.resetMicrosoftDevTunnelPrivateAccess, setMicrosoftDevTunnelKeepAwake: S.setMicrosoftDevTunnelKeepAwake, startMicrosoftDevTunnelInstall: S.startMicrosoftDevTunnelInstall, startMicrosoftDevTunnelLogin: S.startMicrosoftDevTunnelLogin,
  stopMicrosoftDevTunnel: S.stopMicrosoftDevTunnel, tailscaleCertificateLifecycle: S.tailscaleCertificateLifecycle,
  // What guards the app-gated tunnel URL. The Go-Live wizard (init/06.js tunnel.applySetup) IS the first-device enrollment and stays ungated; a pending pairing request is an enrollment in flight.
  appAuthEnrollmentState: async () => ({ enrolled_credentials: Number(await runCtm._readMobileAuthStore('countWebAuthnCredentials')) + Number(await runCtm._readMobileAuthStore('countAuthorizedDeviceTokens')), enrollment_in_progress: ((await runCtm._readMobileAuthStore('listPairingRequests', { skipCleanup: true })) || []).length > 0 }),
  get _golivePlanCache() { return S._golivePlanCache; }, get _golivePeersSummaryCache() { return S._golivePeersSummaryCache; } }); S.setupNetworkApi.register();
S.resumeFromStoreApi.configure({ recoveryAdmission: (id) => S._ownerRecovery.admissionResult(id), db: S.dbModule, getDbPath: () => S.dbModule.getDbPath(), readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse, codexBaseEnv: process.env, trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT, restoreTranscript: fireResume._restoreTranscriptFromArchive, memdaSessionsDir: S.MEMDA_SESSIONS_DIR, resumeOrigin: (ctmRow) => S._resumeOriginFor(ctmRow, S._instanceIdentityAccess.getInstanceIdentity({ required: false })) }); S.resumeFromStoreApi.register();
S.runtimeApprovalsApi.configure({ handleRuntimeApprovalsApi: runtimeDev.handleRuntimeApprovalsApi }); S.runtimeApprovalsApi.register();
S.approvalDeliveryActionApi.configure({ handleApprovalDeliveryActionApi: runtimeDev.handleApprovalDeliveryActionApi }); S.approvalDeliveryActionApi.register();

// Prompt-submission diagnostics owns its body in this small API module.
S.sessionRuntimeDiagnosticsApi = require('../../lib/api/session-runtime-diagnostics');
S.sessionRuntimeDiagnosticsApi.configure({
  runReadPoolOp: runCtm._runReadPoolOp,
  remoteSubmissionPublic: remoteTerminal._remoteSubmissionPublic,
  sendJsonResponse: handleMemda.sendJsonResponse,
});
{ const __split_t = S.sessionRuntimeDiagnosticsApi; S.apiDiagnosticsSubmissions = __split_t.apiDiagnosticsSubmissions; }
