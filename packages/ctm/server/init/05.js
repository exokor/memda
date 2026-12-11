const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const dispatchMobile = require('../parts/07-dispatch-mobile');
const notifyConversation = require('../parts/09-notify-conversation');
const checkpointWal = require('../parts/10-checkpoint-wal');
const authorizeWs = require('../parts/11-authorize-ws');
const scheduleRecent = require('../parts/17-schedule-recent');
const loadMessages = require('../parts/23-load-messages');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const waitState = require('../parts/30-wait-state');
const resumeLifecycle = require('../parts/32-resume-lifecycle');
const imageDelivery = require('../parts/36-image-delivery');
const pidCommand = require('../parts/57-pid-command');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { resolveAgentDir, AGENT_DIR_CANDIDATES } = require('@memda/shared/repo-root');
// the box profile decides which
// boot-time workers this process forks (small boxes start nothing without work).
const { getMemoryProfile } = require('@memda/shared/memory-profile');
const { createLazyLegacyHeadlessWorker } = require('../../lib/session-host-manager');
const { workerOptions } = require('@memda/shared/worker-heap-options');
// platform capability truth for the signal-based diagnostics below.
const { platformCapabilities } = require('@memda/shared/platform/capabilities.js');
const { getDailyBackupLedger } = require('../../lib/daily-backup-ledger');


S.remoteRelayStore.ensureRemoteRelaySchema(S.dbModule.getDb()); require('../../lib/automated-submission-index').setAutomationIndex(require('../../lib/automated-submission-index').createAutomatedSubmissionIndex({ getDb: () => S.dbModule.getDb(), getCoreDb: () => S.dbModule.getDomainDb('core') })); // convo-session-updates CTM's own submissions are tagged at read time
// settle every stale `reserved`/`unknown` phone receipt from the submission
// ledger BEFORE the orphan sweep below rewrites a stuck pending submission to
// needs_attention/orphaned_restart — that rewrite destroys the evidence the completer reads
// (typed_to_pty → typed_not_sent instead of restart_mid_command). Same gate as its neighbour.
S.settledRemoteCommandReceiptsAtBoot = S.submissionAck.CTM_SUBMIT_ACK_TRUTH
  ? require('../../lib/remote-command-settle').settleStaleRemoteCommandReceipts(S.dbModule.getDb(), { olderThanMs: 45_000 })
  : [];
S.orphanedRemoteSubmissionsAtBoot = S.submissionAck.CTM_SUBMIT_ACK_TRUTH
  ? S.remoteRelayStore.expireOrphanedSubmissions(S.dbModule.getDb(), { olderThanMs: 45_000 })
  : [];
// Materialize the singleton while boot writes are still permitted. Runtime status
// snapshots must stay read-only after the DB-owner bridge arms enforcement.
S._remoteRelayBootInstance = S.remoteRelayStore.getOrCreateInstance(S.dbModule.getDb());
require('../../lib/feedback-store').ensureFeedbackSchema(S.dbModule.getDb());
S.CTM_DB_OWNER_WORKER_ENABLED = process.env.CTM_DB_OWNER_WORKER !== '0';
S._ctmDbWorker = null;
// a second,
// on-demand worker thread for ops the registry declares `blocking:true` (today only
// runVacuum) — a synchronous stretch no deadline timer can interrupt. Kept OFF the
// shared `_ctmDbWorker` queue so a multi-minute VACUUM can never head-of-line block an
// interactive runDbMutation queued behind it. Spawned lazily and closed after an idle
// window (measured RSS below) rather than kept resident, since blocking ops are
// rare/operator-triggered — see _getCtmDbMaintenanceWorkerClient / idle-close below.
S._ctmDbMaintenanceWorker = null;
S._ctmDbMaintenanceWorkerIdleTimer = null;

// shared across every ctm-db-worker instance for the process lifetime (a recycled/
// respawned worker keeps whatever halving already happened — only a full CTM restart resets it).
{ const __split_t = require('../../lib/db-owner-oom-backoff'); S.createDbOwnerOomBackoff = __split_t.createDbOwnerOomBackoff; }
S._dbWorkerOomBackoff = S.createDbOwnerOomBackoff({ logger: console });
S._conversationFreshnessDebt = new Map();
// the drain DELETES an entry before dispatching, so the re-mark after a failed
// import read `prev = {}` and restarted attempts at 0 — DEBT_ATTEMPT_CEILING was never reached
// and the stuck sources re-dispatched on every tick, forever. This side map carries the count across
// the delete; only _clearConversationFreshnessDebt clears it.
S._conversationFreshnessDebtAttempts = new Map();
S._conversationImportProgress = S.createConversationImportProgressTracker();
{ const __split_t = require('../../lib/conversation-freshness-retry'); S.conversationFreshnessRetryReason = __split_t.conversationFreshnessRetryReason; S.isAdmissionRefusal = __split_t.isAdmissionRefusal; S.isOutstandingImportResult = __split_t.isOutstandingImportResult; S.importResultOwesRetry = __split_t.importResultOwesRetry; S.logPermanentImportSkips = __split_t.logPermanentImportSkips; S.permanentImportFaultCause = __split_t.permanentImportFaultCause; S.decideFreshnessDebtRetry = __split_t.decideFreshnessDebtRetry; }
{ const __split_t = require('../../lib/conversation-source-registry'); S.DEBT_ATTEMPT_CEILING = __split_t.DEBT_ATTEMPT_CEILING; }
S._conversationFreshnessDebtDrainTimer = null;
// --- Read/parse worker pool ---
// A small pool of DB-free workers that absorb CPU/IO-heavy *reads* (the up-to-
// 10MB JSONL transcript parse in apiSessionMessages) off the main event loop.
// Unlike the serial db-owner worker, this is a POOL — concurrent Conversation
// loads run in parallel instead of head-of-line blocking. Kill switch
// CTM_READ_POOL=0 → _runReadPoolOp rejects with CTM_READ_POOL_DISABLED so every
// caller transparently falls back to its existing main-thread path.
S.CTM_READ_POOL_ENABLED = process.env.CTM_READ_POOL !== '0';
S._ctmReadPool = null;

// T5: error.code values a read-pool rejection can carry that describe
// the POOL's own admission state (lane full/paused, pool disabled) rather than anything about
// the specific op's data -- see lib/read-pool-client.js _queueFullError/_recordQueueFull and the
// CTM_READ_POOL_DISABLED throw just below. A caller distinguishing these from a real data/config
// failure (e.g. _startDeferredRestoreSessionNow's 'prepare_deferred' tag) must retry, not blame.
S.READ_POOL_ADMISSION_ERROR_CODES = new Set(['QUEUE_FULL', 'CTM_READ_POOL_DISABLED', 'CTM_READ_POOL_REQUEST_EXPIRED', 'CTM_READ_POOL_BREAKER_OPEN', 'CTM_READ_POOL_UNAVAILABLE', 'CTM_READ_POOL_SLOT_TIMEOUT', 'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED']);

S._mainTranscriptReads = require('../../lib/main-transcript-reads').createMainTranscriptReads({
  runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options),
  getDbPath: () => S.dbModule.getDbPath(),
  getTimeoutMs: () => scheduleRecent._effectiveOffthreadTimeoutMs(S._RECENT_READPOOL_TIMEOUT_MS),
  getHomeDir: () => S.serverConfig.HOME,
  getClaudeConfigDir: () => S.serverConfig.CLAUDE_CONFIG_DIR,
  getResolveTimeoutMs: () => scheduleRecent._effectiveOffthreadTimeoutMs(Math.max(5_000, Number(S.serverConfig.CTM_SESSION_FILE_RESOLVE_TIMEOUT_MS) || 30_000)),
  getSession: (id) => S.getSession(id),
  getLiveSessionIds: () => [...S.sessions.keys()],
  applyCodexLink: (id, session, thread, source, resolved) => loadMessages._linkCodexThreadToSession(id, session, thread, source, resolved),
  reportError: (error, source) => S.errorSink.report('codex-link:prepared', error, { source }),
});

S._remoteCommandRuntime = S.createRemoteCommandRuntime({
  getDb: () => S.dbModule.getDb(),
  remoteRelayStore: S.remoteRelayStore,
  runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options),
  getDbPath: () => S.dbModule.getDbPath(),
  reportAuditFailure: (error, action) => S.errorSink.report('remote-command-audit', error, { action }),
  resolveAuthContext: (req, url) => authorizeWs._authContextForRequest(req, url),
  authorizeOwnerHttp: (auth, req, url) => S._microsoftOwnerRuntime?.authorizeHttp(auth, req, url),
  validateOwnerAuth: (auth, action = { method: 'GET', pathname: '/api/remote/submissions' }) =>
    S._microsoftOwnerRuntime?.runAction(auth, action, (fresh) => fresh),
  authorizeOwnerWs: (auth, client, type) => S._microsoftOwnerRuntime?.authorizeWs(auth, {
    ownerHandshakeVerified: client?._ctmOwnerHandshakeVerified === true,
  }, type),
  readDeviceToken: (deviceId) => runCtm._readMobileAuthStore('getDeviceToken', deviceId),
  readDeviceRootPromptAuthSnapshot: (deviceId, hash) => runCtm._readMobileAuthStore('getDeviceRootPromptAuthSnapshot', deviceId, hash),
  validateLoopbackSocket: (client) => authorizeWs.isLocalhost(client?._ctmRequest),
  revalidateEnvAuth: (auth) => S.revalidateResolvedEnvAuth(auth),
});

S._resumeReadyEstimator = S.createResumeReadyEstimator({
  readHistory: async (agentType) => {
    const result = await runCtm._runReadPoolOp('readResumeReadyHistory', {
      dbPath: S.dbModule.getDbPath(),
      agentType,
      limit: 50,
      since: new Date(Date.now() - 14 * 86400_000).toISOString(),
    }, {
      requestClass: 'service',
      timeoutMs: 1000,
      telemetryReason: 'resume-ready-history',
    });
    return Array.isArray(result?.history) ? result.history : [];
  },
});

S._controlSnapshotRefreshPromise = null;
S._controlSnapshotRefreshPending = false;

S._perfTracker.namedInterval('timer:control-snapshot-reconcile', () => {
  runCtm._scheduleControlSnapshotRefresh('periodic-reconcile');
}, Math.max(10_000, Number(process.env.CTM_CONTROL_SNAPSHOT_RECONCILE_MS) || 60_000)).unref?.();
runCtm._scheduleControlSnapshotRefresh('startup');

// --- Background conversation-projection diagnostics snapshot --------------
// readConversationProjectionDiagnostics(db) is a doctor for cross-source message
// ordering/ownership drift: on a loaded DB it runs a denseOrderIntegrity
// ROW_NUMBER() OVER (PARTITION BY...) scan over ALL of session_message_rows
// (a few seconds of batch work) plus a manifestRowDrift join over the manifest
// table — several seconds of uncancellable batch
// SQL. It used to run inline inside the 'interactive'-class getHostedRuntimeStorageContext
// read-pool op, which /readyz and friends poll every ~30s, so an interactive-lane
// worker was pinned running this every cycle, timing out and starving the read
// pool for everything else. Now it's its own 'batch'-class op, refreshed on a
// slow background interval; _readHostedStorageContextOffThread reads the
// snapshot synchronously (no worker round trip on the hot path).
S._conversationProjectionDiagSnapshot = {
  available: false, degraded: false, affectedSessions: 0, checks: {}, pending: true,
};
S._conversationProjectionDiagRefreshInFlight = false;

S.CTM_CONV_PROJECTION_DIAG_INTERVAL_MS = Math.max(60_000,
  Number(process.env.CTM_CONV_PROJECTION_DIAG_INTERVAL_MS) || 15 * 60 * 1000);

// Delay the first refresh ~3min past boot so it never joins the boot/restore
// storm (session hydration, canonical-event replay, etc. already compete for
// the same read pool and main-thread time right after start).
setTimeout(() => {
  void runCtm._refreshConversationProjectionDiagSnapshot();
  S._perfTracker.namedInterval('timer:conversation-projection-diag',
    () => { void runCtm._refreshConversationProjectionDiagSnapshot(); },
    S.CTM_CONV_PROJECTION_DIAG_INTERVAL_MS).unref?.();
}, 3 * 60 * 1000).unref?.();

// Batch size bounds the per-call working set. With up to 10000 FULL-payload events/session
// (now capped, see workers/read-pool-worker.js CANONICAL_AGENT_EVENTS_LIMIT) a single
// call could materialize hundreds of thousands of event objects on the read-pool
// worker at once, which risks OOM-killing it during import-heavy boot storms. Smaller
// batches bound that set even though the worker-side per-session cap already does most of
// the work, and the per-op declared byte bound only protects ONE call's worth.
S.CANONICAL_HYDRATE_BATCH_SIZE = Math.max(1, Number(
  process.env.CTM_CANONICAL_HYDRATE_BATCH_SIZE) || 4);

// Git process creation has a synchronous fork/exec prefix even when child_process is
// called asynchronously. Keep every worktree inventory/sync command in one serial worker
// lane; worker failure makes the operation unavailable and never falls back to main.
S.CTM_WORKTREE_WORKER_ENABLED = process.env.CTM_WORKTREE_WORKER !== '0';
S._ctmWorktreeWorker = null;
// Start the serial Git lane during boot so the first interactive file click never pays worker cold-start cost.
// on the small profile the first use calls the getters instead (no boot fork).
if (getMemoryProfile().sizes.ctmEagerWorktreeWorkers) runCtm._getWorktreeWorkerClient();
S._ctmFileResolverWorker = null;
if (getMemoryProfile().sizes.ctmEagerWorktreeWorkers) runCtm._getFileResolverWorkerClient();

S._memdaProjectionRepairInFlight = new Set();
S._memdaProjectionRepairRetryTimers = new Map();
S._memdaProjectionRepairRetryPolicies = new Map();
S._memdaProjectionRepairSweepTimer = null;
S._memdaProjectionRepairSweepRunning = false;
S._memdaProjectionRepairPolicy = new S.HistoryRepairPolicy();
S._memdaProjectionRepairCooldown = new S.HistoryRepairCooldown();
S._memdaProjectionRepairBudget = new S.HistoryRepairBudget({
  maxAttempts: Number(process.env.CTM_MEMDA_REPAIR_BUDGET || 6),
});
S._memdaProjectionHealthAlertedAt = 0;

// repair_already_scheduled and
// repair_cooldown are common/expected under normal churn — logging every occurrence
// would just be noise — but silently discarding them entirely is how a starved sweep
// (or a wedged per-session cooldown) goes unnoticed for hours. Rate-limit to one
// console.warn per session per reason per 5 minutes.
S._memdaProjectionRepairDeferralLogger = new S.HistoryRepairDeferralLogger({ intervalMs: 5 * 60 * 1000 });

S._dbOwnerPolicyReadyPromise = null;
S.STORE_OWNER_MUTATION_METHODS = Object.freeze({
  mobileAuth: Object.freeze([
    'cancelDeviceClaim', 'cleanupExpiredDeviceClaims', 'cleanupExpiredPairingRequests',
    'cleanupExpiredWebAuthnChallenges', 'cleanupMobileAuthArtifacts', 'approvePairingRequest',
    'createPairingRequest', 'createStepUpSession', 'createDeviceClaim',
    'ensurePairingRequestClaim', 'finishDeviceClaim', 'insertAudit',
    'registerWebAuthnCredential', 'rejectPairingRequest', 'recoverDeviceClaim',
    'resolveDeviceToken', 'revokeAllDeviceTokens', 'revokeDuplicateDeviceTokens',
    'revokeDeviceToken', 'saveWebAuthnChallenge', 'consumeWebAuthnChallenge',
    'updateCredentialCounter', 'updateDeviceClaim', 'updateDeviceClaimScopes', 'updateDeviceToken',
    // the desktop-browser
    // pairing store + the desktop-token row's writer half. The desktop doors used to run this SQL on the
    // main-thread handle INSIDE a request zone; every write now rides this bridge.
    'createDesktopPairing', 'decideDesktopPairing', 'pollDesktopPairing',
    'createDesktopDeviceToken', 'importDesktopDeviceRow', 'renewDesktopToken',
    'revokePresenceKeys',
  ]),
  mobilePush: Object.freeze([
    'cleanupOldDedupe', 'claimNotification', 'deletePushSubscription',
    'recordPushFailure', 'recordPushSuccess', 'updatePushSettings', 'upsertPushSubscription',
  ]),
  remoteRelay: Object.freeze([
    'buildRemoteStatus', 'bumpSubmissionAttempt', 'completeRemoteCommand', 'getOrCreateInstance', 'insertAudit',
    'markConnected', 'markRemoteCommandUnknown',
    'reserveRemoteCommand',
    'storeIdempotentResult', 'updateInstance', 'updateRemoteSubmission', 'upsertRemoteSubmission',
  ]),
  feedback: Object.freeze([
    'createFeedbackDraft', 'updateFeedback', 'addAttachment', 'removeAttachment',
    'refreshContextItems', 'updateContextItems', 'triageFeedback', 'appendClarification',
    'submitFeedback', 'markMemdaResult', 'markRemoteResult',
  ]),
});

S._mobileAuthCleanupTimer = null;

S._bootRepairsAfterServingPromise = null;
S.mobileNotifications = S.createMobileNotificationDispatcher({
  db: () => S.dbModule.getDb(),
  configDir: S.CONFIG_DIR,
});

// the in-app half of the
// one deduped "tool unavailable" notice — need-notify emits a `toast` frame the web UI already shows.
require('../../lib/local-browser/need-notify').configure({
  notifyFeed: (frame) => { try { waitState.broadcastToAll(frame); } catch (e) { console.error('[need-notify] broadcast error:', e.message); } },
});

// the connection watcher. Health used to be computed ONLY when a client asked, so nothing noticed
// a relay outage for a long stretch; this asks every 60 s and turns each transition into a
// BROKEN state into a desktop notice plus a high-severity phone push (Web Push reaches the phone
// through Apple, not through the relay, so the alert still lands while phone access is down).
//
// Every collaborator is resolved LAZILY inside the closures: `S.connectionHealth` is assigned in
// server/init/03.js and the dispatcher's `dispatchMobileNotification` in
// server/parts/07-dispatch-mobile.js, and neither needs to be touched at this point in boot.
// `getHealth` is `S.connectionHealth.getConnectionHealth` DIRECTLY — never
// `_connectionHealthForPairing`, whose extra step attaches egress fields and whose 10 s payload
// cache would replay an already-consumed `transitions` array.
//
// (F9): `consumer: 'connection-alerts'` gives the watcher its OWN transition cache. Sharing
// the default one meant the first of {this watcher, the Access page's poll} to run consumed the
// broken edge and the other saw `transitions: []` — the toast the owner depends on never fired.
// Each consumer now sees every edge exactly once, and the default consumer (the Access page, the
// phone's `/api/setup/connection-health`) is unchanged.
S.connectionAlerts = require('../../lib/connection-alerts').createConnectionAlerts({
  // the same
  // `configDir` the health probe below already gets. It buys the watcher
  // `<CONFIG_DIR>/connection-alerts-state.json`, the record of WHICH broken states this box has
  // already alerted about — the in-memory `since`-keyed dedupe re-sent one notice + one push per
  // boot because `_applyTransitions` restamps `since` whenever its cache is empty (every start).
  configDir: S.CONFIG_DIR,
  getHealth: () => S.connectionHealth.getConnectionHealth({
    consumer: 'connection-alerts',
    configDir: S.CONFIG_DIR,
    port: S.PORT,
    db: S.dbModule.getDb(),
    tlsConfig: S._tlsConfig,
    declaredPairableOrigins: S._declaredPairableOrigins,
  }),
  // this MUST go through the
  // module, never `S.dispatchMobileNotification` — nothing assigns that property (server/state.js is
  // an empty object; server/init/03.js lifts only `createMobileNotificationDispatcher`). Calling it
  // threw a TypeError that `_alert`'s own try/catch swallowed, AFTER `notifyConnectionBroken(n)` had
  // already started the claim — leaving the dispatcher's promise with no handler, so a 30 s
  // DB-owner-worker claim timeout (`runStoreMutation`) became an unhandled rejection and SIGKILLed
  // the primary repeatedly. `dispatchMobile.dispatchMobileNotification` is the REPORT site: one
  // console.error per failed push, no rethrow.
  dispatchMobile: (n) => dispatchMobile.dispatchMobileNotification(S.mobileNotifications.notifyConnectionBroken(n)),
  notifyDesktop: (t, b) => require('../../lib/desktop-notify').notifyDesktop(t, b),
  setInterval,
  clearInterval,
});

// Start it once boot has FINISHED — the same first-'listening' hook the boot sequence itself uses
// (server/init/14.js: `listener.server.on('listening', runBoot._runBootSequence)`), which is where
// every other post-boot watcher is started. It cannot be subscribed here directly: init/05 is
// required BEFORE init/06 builds `S._listenerServers`, so the subscription is deferred by one tick
// (requires are synchronous, so by then every init module has loaded and the listeners are armed),
// with an already-bound listener handled on the spot.
setImmediate(() => {
  const listeners = Array.isArray(S._listenerServers) ? S._listenerServers : [];
  const bound = listeners.some((listener) => listener.server && listener.server.listening);
  if (bound || listeners.length === 0) {
    S.connectionAlerts.start();
    return;
  }
  for (const listener of listeners) {
    if (listener.server) listener.server.once('listening', () => S.connectionAlerts.start());
  }
});

// --- Memda self-healing repair manager ---
// Detects unrecoverable Memda failures (crash-loop give-up, MCP-never-ready,
// native-dependency failure) via a scheduler watchdog, notifies the user, and
// on explicit approval spawns a full-auto coding-agent session in packages/agent/ to
// diagnose and fix the issue. See lib/memda-repair.js.
// The agent project directory comes from the repo's own layout resolver, never a literal join:
// the tools -> memda-oss export renames `packages/agent/` to `packages/agent/`, so a literal
// `path.join(S.__dirname, '..', 'memda')` names a directory the exported tree does not have
// (tools/repo-root-join-lint.js). This keeps the old best-effort contract: a tree with no agent
// checkout (the standalone-CTM case the telemetry load below already degrades on) still yields a
// path instead of throwing at boot. The fallback deliberately calls nothing that can throw (init/01
// swallows a REPO_ROOT_NOT_FOUND on this same walk, so a throw here would turn a degraded boot into
// no boot) and spells no literal segment: it asks the resolver module for its own first candidate,
// which is the `memda` directory itself in the tools checkout and in an installed release.
let memdaRepoDir = null;
try { memdaRepoDir = resolveAgentDir(S.__dirname); }
catch { memdaRepoDir = path.join(S.__dirname, '..', AGENT_DIR_CANDIDATES[0]); }
S.MEMDA_REPO_DIR = memdaRepoDir;
// Repair telemetry is forwarded through Memda's telemetry pipeline, which POSTs
// to the remote telemetry server independently of the
// local Memda daemon — so these events reach the server even while Memda is
// down. We flush on every track because repair events are low-volume and this
// CTM process never starts Memda's batch-flush timer. Best-effort: degrades to
// a no-op if Memda isn't a sibling checkout (e.g. standalone CTM install).
S._memdaTelemetryModule = null;
S._memdaTelemetryLoadFailed = false;
S.memdaRepairTelemetry = {
  track(event, props = {}) {
    const t = dispatchMobile._getMemdaTelemetry();
    if (!t) return;
    try {
      t.track(event, props);
      Promise.resolve(t.flush()).catch(() => {});
    } catch (e) {
      console.error('[memda-repair] telemetry track error:', e.message);
    }
  },
};
S.memdaRepair = S.createMemdaRepairManager({
  supervisor: S.memdaSupervisor,
  configDir: S.CONFIG_DIR,
  memdaDir: S.MEMDA_REPO_DIR,
  broadcast: (msg) => { try { waitState.broadcastToAll(msg); } catch (e) { console.error('[memda-repair] broadcast error:', e.message); } },
  mobileNotifications: S.mobileNotifications,
  dispatchMobileNotification: dispatchMobile.dispatchMobileNotification,
  spawnRepairSession: dispatchMobile.spawnMemdaRepairSession,
  getAvailableAgents: () => S.agentCliCache.getCachedAvailableAgents({ cacheFile: S.AGENT_CLI_CACHE_FILE }),
  resolveCliCommand: (cmd) => S.agentCliCache.resolveCliCommand(cmd, { cacheFile: S.AGENT_CLI_CACHE_FILE }),
  isSessionAlive: (sid) => { const s = S.sessions.get(sid); return !!(s && s.ptyProcess); },
  telemetry: S.memdaRepairTelemetry,
});

// SQLite's online backup API copies pages on its calling thread. Keep that work off both the
// main loop and the single serial DB-owner writer: a multi-GB startup backup previously occupied
// the owner for minutes, causing every interactive write/checkpoint to time out behind it.
S.runOnlineDbBackup = S.createOnlineBackupRunner({
  getDbPath: () => S.dbModule.getDbPath(),
  getBackupDir: () => S.dbModule.getBackupDir(),
  getRetentionDays: () => S.dbModule.getBackupRetentionDays(),
  timeoutMs: Number(process.env.CTM_ONLINE_BACKUP_TIMEOUT_MS || 15 * 60 * 1000),
  // The budget's rate and cap, overridable so a dev test can force an overrun (the ledger's measured
  // throughput otherwise halves it). `null`/garbage falls back to the lib's defaults.
  bytesPerSec: Number(process.env.CTM_ONLINE_BACKUP_BYTES_PER_SEC) || undefined,
  maxTimeoutMs: Number(process.env.CTM_ONLINE_BACKUP_MAX_TIMEOUT_MS) || undefined,
  // The durable per-day attempt ledger shared with the scheduler in db/parts/16-create-backup.js.
  ledger: getDailyBackupLedger({ getDbPath: () => S.dbModule.getDbPath() }),
  // Size-scaled budget: the source db + its live domain siblings (core/telemetry), so a set whose
  // gzip leg outlives the flat 15-minute timeout still completes instead of being killed mid-write.
  // Guarded by typeof because the db facade is assembled by db/init/02.js: until it re-exports
  // these two names the runner simply falls back to today's fixed budget and no-op discard.
  getSourceSetBytes: typeof S.dbModule.getBackupSourceSetBytes === 'function'
    ? () => S.dbModule.getBackupSourceSetBytes()
    : undefined,
  // After a timeout/crash, drop every artifact of the run's `<ts><tag>` set the worker announced.
  discardIncompleteSet: typeof S.dbModule.discardBackupSet === 'function'
    ? (info) => S.dbModule.discardBackupSet(info?.ts, info?.tag)
    : undefined,
});
S.dbModule.setBackupRunner(S.runOnlineDbBackup);
S.dbModule.startDailyBackup();

// Clean up stale Dropbox-conflicted copies (not WAL/SHM — we're in WAL mode)
try {
  const dbDir = path.dirname(S.dbModule.getDbPath());
  for (const f of fs.readdirSync(dbDir)) {
    if (f.includes('conflicted') && f.includes('.db-')) {
      try { fs.unlinkSync(path.join(dbDir, f)); } catch {}
    }
  }
} catch {}
S.queueEngine.init();

// --- Worker Threads (offload terminal rendering from event loop) ---
// Headless terminal router: legacy sessions use one shared worker thread; hosted
// PTY sessions route headless operations into their per-session child process.
// (every profile): the legacy worker thread is forked on FIRST use, never at boot. The router
// is handed a lazy handle, so a boot with zero legacy sessions forks nothing.
S.getLegacyHeadlessWorker = () => (S.legacyHeadlessWorker ||= new S.Worker(path.join(S.__dirname, 'workers', 'headless-term-worker.js'), workerOptions('headlessTerm', {})));
S._lazyLegacyHeadlessWorker = createLazyLegacyHeadlessWorker(() => S.getLegacyHeadlessWorker());
S.sessionHostManager = S.createSessionHostManager({
  workerPath: path.join(S.__dirname, 'workers', 'session-host-process.js'),
  poolPath: path.join(S.__dirname, 'workers', 'session-host-pool-process.js'),
  usePool: process.env.CTM_SESSION_HOST_POOL !== '0',
  logger: console, isRecoveryProtectedHost: (id) => S._ownerRecovery?.protectsHost(id) === true,
  // when the redial ladder
  // exhausts and a host is declared dead, the manager hands the captured record to this collaborator
  // BEFORE emitting any exit -- so an unreachable-but-alive host is stopped (repo policy "evacuate
  // first, revive second, never keep") rather than left running a second writer on the same
  // transcript. `_shutdownOrphanHost` verifies the command line before signalling; a null record
  // (nothing registered) resolves false. Function declaration below hoists, so referencing it here
  // is safe.
  retireDeadHost: (record) => (record ? pidCommand._shutdownOrphanHost(record) : Promise.resolve(false)),
  // Registry/socket identity comes from the same data dir and boot as the primary;
  // the manager never resolves deployment state on its own.
  dataDir: require('../../lib/data-dir').getDataDir(),
  serverBootId: S._serverBootId,
  // thread the REAL scrollback-snapshot-store's
  // resolved dir (honors a CTM_SCROLLBACK_DIR override, unlike the manager's own
  // dataDir-relative fallback) through to host children as CTM_HOST_SNAPSHOT_DIR,
  // so a linger-TTL-expiry snapshot lands exactly where server.js's own restore
  // path already looks. A throwaway store instance -- NOT _getScrollbackStore()'s
  // module-scope singleton, whose backing `let _scrollbackStore` (declared later
  // in this file) is still in its temporal dead zone at this point in module
  // load -- resolves the identical default dir with zero other side effects.
  scrollbackDir: require('../../lib/scrollback-snapshot-store').createScrollbackSnapshotStore().snapshotDir(),
  // the manager observes host-lifecycle
  // events (crash-cap-relevant deaths today) it has no DB access to record
  // itself -- this is the one seam back into server.js's diagnostics, never a
  // db/server require() inside the manager.
  onDiagnostic: (event, details) => wsOutbound._recordHostLifecycleDiagnostic(event, details),
  // report-only seam for the pool/dedicated-host threadpool monitor's frames -- see
  // _recordThreadpoolDiagnostic above and apiServicesStatus's golden-signals feed below.
  // the record-only sink becomes the escalation's ingress too. `hostHealth` and
  // `_evacuateStalledHostSafe` are declared later in module evaluation -- this callback only ever
  // runs after it completes, and the function declaration below hoists.
  onThreadpoolReport: (snapshot) => { wsOutbound._recordThreadpoolDiagnostic(snapshot); const v = S.hostHealth.recordThreadpool(snapshot && snapshot.hostId, snapshot); if (v) pidCommand._evacuateStalledHostSafe(v); },
  // the manager has no
  // DB/session access of its own -- forward every input-ack frame to the one function
  // that turns it into typing-trace/durable-phase truth.
  onInputAck: (sessionId, ack, origin) => resumeLifecycle._onHostInputAck(S.sessions.get(sessionId), ack, origin),
  // Probe (mouse-mode handoff): host-reported per-session diagnostic rows (host-handoff-mirror-seed/-restored).
  onSessionDiagnostic: (sessionId, event, details) => wsOutbound.recordSessionDiagnostic(sessionId, event, details),
});
S._ownerRecovery = require('../../lib/surviving-owner-bootstrap').createSurvivingOwnerBootstrap({ dataDir: require('../../lib/data-dir').getDataDir(), bootId: S._serverBootId, manager: S.sessionHostManager, getTasks: () => S.dbModule.listStartupTasks(), getSession: (id) => S.sessions.get(id), send: (ws, reply) => wsOutbound._wsSend(ws, JSON.stringify(reply)), onSkip: recordLifecycle._restoreWakeSkipSink }); // wakeSkips('OwnerRecoveryFence'); the fence verdict is untouched
// the small profile skips the boot prewarm; the first session create forks the pool
// (lib/session-host-manager.js:1222), exactly as it already does after an empty-exit.
if (S.serverConfig.CTM_SESSION_HOST_PROCESS !== '0' && process.env.CTM_SESSION_HOST_POOL_PREWARM !== '0' && getMemoryProfile().sizes.ctmPrewarmSessionHostPool) {
  try { S.sessionHostManager.prewarmPool?.(); }
  catch (e) { console.error('[session-host-pool] prewarm error:', e.message); }
}
// the primary
// per-host deadline ledger, instantiated once. readStall is bound to the
// data dir this boot resolved so the ledger stays dependency-free (no
// process globals inside lib/host-health-ledger.js itself); its default
// (b) input is the stall file a stalled pool host writes for its
// own hostId.
// liveness is "the
// host sent any frame". The manager's own per-host frame clock is this ledger's
// one liveness input: a hard serialize miss on a host whose last frame is newer
// than the request was issued is 'degraded' (readiness -- reported, never
// killed), and only a host silent since the first missed request reaches
// 'unresponsive'.
S.hostHealth = S.createHostHealthLedger({
  readStall: (hostId) => S.readStallFromDataDir(require('../../lib/data-dir').getDataDir(), hostId),
  onEvacuate: (v) => pidCommand._evacuateStalledHostSafe(v), // the armed-timer half of the same escalation
  lastFrameAt: (hostId) => S.sessionHostManager.lastFrameAt(hostId),
});
// A host that exits (normally OR by crash) must leave the
// ledger, or its miss history outlives it -- and a later host reusing the same
// `pool-<pid>` hostId inherits that history and can be verdicted unresponsive on
// its first real deadline miss. The manager announces every host death.
S.sessionHostManager.on('host-exit', ({ hostId } = {}) => {
  if (hostId) S.hostHealth.forgetHost(hostId);
  // the exiting host took its sessions' worker viewer sets with it; drop every
  // dedupe key (cheap: the next push re-posts each session's set once) so a respawned host
  // is re-told who views what.
  S._stateSyncViewingKeys.clear();
}); S.sessionHostManager.on('host-replaced', ({ sessionIds } = {}) => { for (const id of Array.isArray(sessionIds) ? sessionIds : []) stateSync._forgetViewingKey(id); stateSync._pushViewingToWorker(); }); // a handoff successor starts with an empty viewer set, so the moved sessions' dedupe keys are forgotten and their unchanged sets re-posted (host-exit wipes every key; only the moved sessions' keys are stale here). Chained onto the host-exit statement, on its last line, so the split's statement spans are unchanged.
S.headlessWorker = S.createHeadlessTerminalRouter({
  legacyWorker: S._lazyLegacyHeadlessWorker,
  sessionHostManager: S.sessionHostManager,
});
S.headlessWorker.refreshStatus().catch(S.errorSink.tail('headless-worker:status'));
// CTM's SQLite connection is owned by this process. Background DB work that was
// previously in worker threads is serialized here so backup/restore/shutdown can
// await a quiet owner instead of racing secondary SQLite connections.
// Keep workers alive on error (non-fatal)
S.headlessWorker.setMaxListeners(100); // per-request snapshot listeners can overlap during restored-session browser tests
S.headlessWorker.on('error', (e) => { console.error('[headless-worker] Error:', e.message); });
S.headlessWorker.on('exit', () => { S._stateSyncViewingKeys.clear(); }); // see host-exit above
S.headlessWorker.on('host-error', ({ sessionId, error }) => {
  console.error(`[session-host] ${String(sessionId || '').slice(0, 8)} ${error?.message || error}`);
});
S._harvestRunning = false;



// sessionId -> Map(`${cols}x${rows}` -> { version, result }). `version` is
// `session._lastRawPtyOutputAt`, the timestamp stamped synchronously wherever raw PTY output is
// queued/fed toward the headless mirror (see `_drainPtyData`/`processPtyData`) -- it changes on
// EVERY byte the mirror is fed and on nothing else (keystroke echo, resize, etc. don't touch
// it), so a cache hit (same version) can only occur when truly zero mirror-mutating writes
// happened between the two samples. This is deliberately an over-invalidator, not an
// under-invalidator: any real content change is guaranteed to change the key, so a hit is
// always sound; it just won't survive a write that happened to be a no-op paint. Capped to 4
// grids per session (LRU-ish via Map insertion order) so a session probed at several viewport
// sizes doesn't grow unbounded; cleared on session destroy in
// `_destroySession`.
S._headlessFpMemo = new Map();


S._conversationImportRunning = false;
S._conversationRecoveryFocus = { sessionId: '', expiresAt: 0 };
S._rowCursorFocusSeedAt = new Map();
S.CTM_CONVERSATION_IMPORT_SLICE_MS = Math.min(50, Math.max(1, Number(process.env.CTM_CONVERSATION_IMPORT_SLICE_MS) || 25));
// Most recent user keystroke across all sessions. Read by the scheduler's
// interactive guard so heavy maintenance jobs don't start their synchronous DB
// scans while the user is actively typing (those scans block the event loop and
// were the measured cause of per-keystroke lag — see lib/session-jobs.js).
S._lastUserInteractiveInputAt = 0;
S._ctmDbClosingForProcessExit = false;

// Best-effort owner-op drops share the process-wide bounded error accounting.
S._logDroppedBestEffortOp = S.errorSink.report;

// Fallback policy for periodic, heavy, idempotent backfill/import sweeps: skip the tick on a
// slow/degraded/timed-out worker (never run the heavy sweep on the main loop), in-process only
// for a genuinely DISABLED worker. Extracted to lib/heavy-worker-fallback.js for unit testing.
S._skipHeavyWorkerJobOnDegraded = (label, skippedResult) => (err) => {
  S._logDroppedBestEffortOp(label, err);
  return { ...(skippedResult || {}), deferred: true, error: err?.message || 'worker unavailable' };
};

// Scrollback is no longer streamed to SQLite. It is purely a visual terminal-repaint
// cache, read only after a CTM restart (the agent resumes independently via --resume).
// The per-session-per-second `appendScrollbackBatch` transaction was the last
// high-frequency DB-lock writer and a structural bottleneck at scale. Instead the live
// headless xterm holds the buffer; we snapshot it to a LOCAL per-session file on
// graceful shutdown + every ~30s (crash insurance) and repaint-then-delete on restart.
// See lib/scrollback-snapshot-store.js. The store dir is namespaced by DB path so the
// primary and any /ctm-dev instance never touch each other's files.
S._scrollbackStore = null;

// Cap for the small per-session in-memory plain-text tail kept for the synchronous
// standup "needs attention" reader (_loadScrollbackTail). Must exceed the largest
// reader request (SCROLLBACK_TAIL_CACHE_BYTES 192KB / standup 128KB).
S.TEXT_TAIL_MAX_BYTES = Math.max(1, Number(process.env.CTM_TEXT_TAIL_MAX_BYTES) || 256 * 1024);
S._scrollbackSnapshotReqSeq = 0;

// default ON. When '0', _snapshotSessionScrollbackToFile always writes
// the live serialize result, exactly as before this change -- restores the behavior
// for anyone who needs to roll it back.
S.CTM_SNAPSHOT_SHALLOW_GUARD_ENABLED = process.env.CTM_SNAPSHOT_SHALLOW_GUARD !== '0';
// Deep-vs-viewport heuristic: the existing on-disk record must be at least this many times
// larger (by `.data` character length) than a non-composed candidate write before the
// write is treated as a shallow-overwrite regression and skipped. See
// lib/snapshot-honesty.js's shouldSkipShallowOverwrite for the exact decision.
S.SNAPSHOT_SHALLOW_OVERWRITE_RATIO = Math.max(1, Number(process.env.CTM_SNAPSHOT_SHALLOW_OVERWRITE_RATIO) || 4);

// default ON. When '0', turn-complete snapshots never fire; a hard kill (no
// quiesce) can then lose the whole final turn instead of at most its last partial one.
S.CTM_TURN_COMPLETE_SNAPSHOT_ENABLED = process.env.CTM_TURN_COMPLETE_SNAPSHOT !== '0';

S.USER_CLOSE_RETIRE_STARTUP_TASK_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.CTM_USER_CLOSE_RETIRE_STARTUP_TASK_TIMEOUT_MS || 5000)
);

S._startupTaskHeartbeatRunning = false;

{ const __split_t = require('../../lib/inflight-coalescer'); S.createInflightCoalescer = __split_t.createInflightCoalescer; }

S._conversationUpdateOutboxDrainRunning = false;
S._conversationUpdateOutboxTimer = null;
S._conversationUpdateOutboxBackoff = S.createConversationPublicationBackoff();
S._conversationUpdateOutboxState = 'healthy';
S._conversationUpdateOutboxHysteresis = S.createStateTransitionHysteresis({
  initialState: 'healthy',
  holdMs: 30_000,
});
S._conversationUpdateOutboxNeedsRecoveryNudge = false;

S._conversationPermanentStale = new Map(); // sessionId -> { firstAt, loggedAt, state, count }
S._conversationPermanentStaleCount = 0;
S.CONVERSATION_PERMANENT_STALE_MS = Math.max(1000, Number(process.env.CTM_CONVERSATION_PERMANENT_STALE_MS || 5 * 60 * 1000));

// throttles the "[targeted-import] <reason>: <sourceId>:<skip-reason> ..." log line to at
// most once per minute per (sourceId, reason) — see the call site below for why
// once-per-second log-burying incident).
S._targetedImportSkipLogAt = new Map(); // `${sourceId}:${reason}` -> last logged Date.now()


// Per-source latest-wins coalescer: dedups concurrent targeted imports per session while
// remembering a TRAILING request that arrives mid-flight (the watcher fires exactly while a
// chatty session's previous import is still running — dropping that event, as the plain
// in-flight Set did, left the durable store stale until the next poll sweep).
S._targetedConversationImportCoalescer = S.createInflightCoalescer({
  dispatch: (sourceId, payload) => runCtm._runCtmDbWorkerOp('importConversationSources', {
    sourceIds: [sourceId],
    maxSources: 1,
    reason: payload.reason,
    priority: payload.priority,
    lane: payload.lane,
    ...(Number.isFinite(Number(payload.maxBytesPerFile)) && Number(payload.maxBytesPerFile) > 0
      ? {
          maxBytesPerFile: Number(payload.maxBytesPerFile),
        }
      : {}),
    // cursorOnly:false runs the structured Memda delta adapter instead of the plain-text
    // transcript-store projector. Both paths are incremental, but they intentionally project
    // different provider semantics and must not write into the same enrolled source.
    ...(payload.cursorOnly === false ? { cursorOnly: false } : {}),
  }, {
    timeoutMs: Math.max(30 * 1000, Number(S.serverConfig.CTM_TARGETED_CONVERSATION_IMPORT_WORKER_TIMEOUT_MS || 5 * 60 * 1000)),
    bestEffort: true,
    priority: payload.priority === 'low' ? 'low' : undefined,
    coalesceKey: `conversation-source:${sourceId}`,
  }).then((r) => {
    const importResults = Array.isArray(r?.results) ? r.results : [];
    const bytesAdvanced = importResults.reduce(
      (sum, result) => sum + Math.max(0, Number(result?.bytesAdvanced || 0)), 0,
    );
    const progress = S._conversationImportProgress.record(sourceId, bytesAdvanced);
    const statsSourceIds = [...new Set(importResults
      .map((result) => String(result?.registrySourceId || '').trim()).filter(Boolean))];
    if (progress.changed) {
      for (const statsSourceId of statsSourceIds) {
        runCtm._runCtmDbWorkerOp('setConversationImportLowProgress', {
          sourceId: statsSourceId,
          lowProgress: progress.lowProgress,
        }, { priority: 'low', bestEffort: true, timeoutMs: 5000 }).catch(() => {});
      }
    }
    const importFailed = S.importResultOwesRetry(r);
    S.logPermanentImportSkips(r?.results, payload.reason, console.log);
    if (r && !r.hasMore && !importFailed) {
      pdbOwner._clearConversationFreshnessDebt(sourceId);
      S._conversationImportProgress.clear(sourceId);
      if (progress.lowProgress) {
        for (const statsSourceId of statsSourceIds) {
          runCtm._runCtmDbWorkerOp('setConversationImportLowProgress', {
            sourceId: statsSourceId,
            lowProgress: false,
          }, { priority: 'low', bestEffort: true, timeoutMs: 5000 }).catch(() => {});
        }
      }
    }
    if (r?.hasMore) {
      if (progress.backoffMs > 0) {
        pdbOwner._markConversationFreshnessDebt(sourceId, {
          ...payload,
          lowProgress: true,
          backoffMs: progress.backoffMs,
          notBefore: Date.now() + progress.backoffMs,
        }, 'low-progress');
      }
    } else if (importFailed) {
      // carry the per-source fault cause instead of the generic token, so a permanent one
      // (no jsonl path, a cross-tab claim) parks the source here instead of re-dispatching it.
      pdbOwner._markConversationFreshnessDebt(sourceId, {
        ...payload,
        firstRefusedAt: Number(payload.firstRefusedAt || Date.now()),
        notBefore: Date.now() + 5000,
      }, S.permanentImportFaultCause(importResults) || 'import_incomplete');
    }
    // Surface silent dead-ends (no agent row / missing file / per-source errors) — without this
    // a watcher-triggered import that resolves nothing is indistinguishable from one that ran.
    const skipped = Array.isArray(r?.results) ? r.results.filter(S.isOutstandingImportResult) : [];
    if (skipped.length) {
      // this line was
      // observed writing to ctm.log once per second indefinitely for a session with no jsonl path
      // (e.g. memda-session-rows-nocache-refresh:...:no-jsonl-path), burying every other log line
      // in the same window. Throttle the SAME (sourceId, reason) pair to at most once per minute
      // — a genuinely new source/reason combination still logs immediately.
      if (notifyConversation._shouldLogTargetedImportSkip(sourceId, payload.reason)) {
        console.log(`[targeted-import] ${payload.reason}: ${skipped.map((x) => `${String(x.sourceId).slice(0, 8)}:${x.reason || x.error}`).join(' ')}`);
      }
    }
    for (const x of (Array.isArray(r?.results) ? r.results : [])) {
      if (x && x.imported) {
        notifyConversation._notifyConversationUpdated(x.sourceId, {
          inserted: x.inserted || x.sessionRowsBackfilled || 0,
          reason: payload.reason || 'targeted-conversation-import',
        });
      }
    }
    return r;
  }).catch((err) => {
    pdbOwner._markConversationFreshnessDebt(sourceId, payload, err && (err.code || err.message));
    S._logDroppedBestEffortOp('targeted-conversation-import', err);
    return null;
  }),
  mergePending: (existing, incoming) => {
    if (!existing) return incoming;
    const existingRank = S.targetedConversationImportRank(existing.priority || S.targetedConversationImportPriority(existing.reason, existing));
    const incomingRank = S.targetedConversationImportRank(incoming.priority || S.targetedConversationImportPriority(incoming.reason, incoming));
    if (incomingRank < existingRank) return incoming;
    if (incomingRank > existingRank) return existing;
    return incoming;
  },
});
S.setConversationRepairScheduler((sourceId, reason, opts = {}) => {
  const repairReason = reason || 'conversation-row-repair';
  if (scheduleRecent._underTransientLoadSurge()) {
    return Promise.resolve({ skipped: 'load_pressure', sourceId });
  }
  if (pdbOwner._dbOwnerIngestParked()) return Promise.resolve({ skipped: 'ingest_parked', sourceId });
  return runCtm._runCtmDbWorkerOp('importConversationSources', {
    sourceIds: [sourceId],
    maxSources: 1,
    reason: repairReason,
    priority: 'low',
    lane: 'background-targeted',
    cursorOnly: false,
  }, {
    timeoutMs: Math.max(30 * 1000, Number(S.serverConfig.CTM_TARGETED_CONVERSATION_IMPORT_WORKER_TIMEOUT_MS || 5 * 60 * 1000)),
    bestEffort: true,
    priority: 'low',
    coalesceKey: `conversation-source:${sourceId}`,
  });
});

S._cursorImportRunning = false;

// Wake the cursor import (or run it directly if the scheduler job isn't registered). Debounced
// by the job's own `already_running` guard. Called on a cold cursor cache miss so the next poll
// is served from session_message_rows.
S._lastCursorImportRequestAt = 0;

// OpenCode conversation import — same shape as cursor (external SQLite store, off the main loop on
// the db-owner worker). Kicked on a cold session-messages miss so the next poll is cache-served.
S._opencodeImportRunning = false;
S._lastOpencodeImportRequestAt = 0;

S._sessionIntegrityRunning = false;

// this used to be a
// permanently-false constant — every one of its 7 read sites was dead code, since nothing
// ever set it. It is now a REAL flag: `_runCtmDbWorkerOp` sets it for the duration of a
// `blocking:true` op (currently only runVacuum) dispatched to the maintenance worker.
// VACUUM takes an EXCLUSIVE lock on the whole file, and that op now runs on a
// SEPARATE thread from these background sweeps — they are no longer implicitly serialized
// behind it by sharing one worker's queue, so without this flag they would race VACUUM's
// exclusive lock and thrash on SQLITE_BUSY. Online snapshots still do NOT set this: readers,
// imports, and interactive writes are safe to continue while SQLite copies a snapshot file.
S._dbMaintenanceInProgress = false;

// --- Event Loop Lag Detector ---
// Always-on event loop lag detector — logs blocks > 200ms. Op-tagging lives
// in lib/perf-tracker.js so the scheduler (different require tree) can share
// the same tag state. The detector's own setInterval body now lives in
// lib/mainloop-observability.js's runLagTick(), driven by the main watchdog's single
// heartbeat timer instead of a second independent interval — see the wiring block below
// (search "_mainloopObservability").
S._perfDebug = process.env.CTM_PERF_DEBUG === '1';
S._perfWrap = S._perfTracker.wrap;
S._perfWrapAsync = S._perfTracker.wrapAsync; // eslint-disable-line no-unused-vars

S._pressureEluBaseline = S.performance.eventLoopUtilization();
S._trimCadence = S.createTrimCadence();
// the pressure timer's OWN loop-delay histogram (NOT perf-tracker's -- that one
// resets on its own cadence). Report-only this change: feeds inputs.loopDelayP99Ms/hostContext.
{ const __split_t = require('node:perf_hooks'); S._monitorEventLoopDelay = __split_t.monitorEventLoopDelay; }
S._pressureLoopDelay = S._monitorEventLoopDelay({ resolution: 20 });
S._pressureLoopDelay.enable();
S._pressureTimer = S._perfTracker.namedInterval('timer:load-pressure', () => {
  let elu = 0;
  try {
    const sample = S.performance.eventLoopUtilization(S._pressureEluBaseline);
    S._pressureEluBaseline = S.performance.eventLoopUtilization();
    elu = Number(sample.utilization) || 0;
  } catch {}
  // p99 loop delay (ms) over the previous 5 s window, then reset for the next one.
  const loopDelayP99Ms = Math.round((S._pressureLoopDelay.percentile(99) || 0) / 1e6);
  S._pressureLoopDelay.reset();
  // at fd exhaustion this is
  // the FIRST read to throw — on Linux `process.memoryUsage()`'s rss field is a
  // `uv_resident_set_memory` syscall that opens a procfs fd, so at EMFILE it raises
  // `Error: EMFILE ... uv_resident_set_memory` (errno -24). Unguarded, that throw escapes this timer
  // as an uncaught exception and SIGKILLs the process shortly after exhaustion — before the self-restart
  // watchdog can reach its 6-tick/150 s verdict. Degrade THIS sample to null and record the errno in
  // the shared fd-evidence ring; every other error keeps its current behaviour (rethrow unchanged).
  let _pressureRssBytes = null;
  try {
    _pressureRssBytes = process.memoryUsage().rss;
  } catch (err) {
    if (err && (err.code === 'EMFILE' || err.code === 'ENFILE')) {
      // HANDLE: skip/degrade this one sample — a missing rss read is not itself a fatal fault.
      if (S._fdEvidence) S._fdEvidence.noteError(err.code, 'load-pressure-rss');
    } else {
      throw err;
    }
  }
  const state = S._loadPressure.sample({
    loadPerCore: S._perfTracker.loadPerCore() || 0,
    elu,
    loopDelayP99Ms,
    swapUsedFrac: Number(S._sessionResourceSampler.snapshot?.host?.swapUsedFrac) || 0,
    ...(S._sessionResourceSampler.snapshot?.signals || {}),
    primaryRssBytes: _pressureRssBytes,
    // CTM's own phys_footprint from the last server-memory row feeds the
    // process-footprint pressure term (null until the first sample; the term stays silent).
    processFootprintMB: S._serverMemorySampler.lastMainFootprintMB(),
    footprint: { observed: S._sessionResourceSampler.snapshot?.pressure, effective: S._lifecyclePressure.level, budgetInputMB: S._lastLifecycleBudget.inputMB },
  });
  // an extra server-memory row when main RSS stepped >= 2 GB since the
  // last one -- a large swing can otherwise fall entirely between Poisson samples.
  // Skipped for the tick whose rss read degraded to null above (an fd-exhausted sample has no rss).
  if (_pressureRssBytes != null) {
    S._serverMemorySampler.sampleIfStep({ rssMB: _pressureRssBytes / (1024 * 1024) }).catch(() => {});
  }
  const readPoolStatus = S._ctmReadPool?.getStatus?.();
  S._loadPressure.recordProducerDebt('read-pool-batch', {
    count: Number(readPoolStatus?.queueDepths?.batch) || 0,
    oldestAt: readPoolStatus?.oldestDebtAgeMs
      ? Date.now() - readPoolStatus.oldestDebtAgeMs
      : 0,
  });
  const providerStatus = S._desktopIndex.status();
  S._loadPressure.recordProducerDebt('provider-index', {
    count: providerStatus.circuit === 'closed' ? 0 : 1,
    oldestAt: providerStatus.publishedAt || Date.now(),
  });
  try { runCtm._getReadPoolClient()?.setPressure?.(state); } catch {}
  S._trimCadence.relax({ capacityConstrained: state.capacityConstrained }); // unwind the interval after one unconstrained stretch
  if (state.capacityConstrained) {
    // reuse the lifecycle module's own tiered pressure level as the "actually critical" signal (this timer has only the boolean).
    checkpointWal._trimMemoryPressureCaches('capacity-pressure', { critical: S._lifecyclePressure.level === 'critical' })
      .catch((error) => console.warn(`[memory-pressure] trim failed: ${error.message}`));
  }
}, 5000);
S._pressureTimer.unref?.();

// on-demand CPU profiler + `(unknown)`-freeze auto-capture + the main watchdog
// (SharedArrayBuffer heartbeat / stall detector) + boot-profile arming all live in
// lib/mainloop-observability.js now — strangler-fig extraction, behavior unchanged. This is the
// ONE main-thread liveness setInterval remaining in this path (its stamp() callback also runs
// the event-loop lag tick — see the module for why that's safe at the finer cadence).
{ const __split_t = require('../../lib/mainloop-observability'); S.createMainloopObservability = __split_t.createMainloopObservability; }
S._mainloopObservability = S.createMainloopObservability({
  perfTracker: S._perfTracker,
  dbModule: S.dbModule,
  getSessions: () => S.sessions,
  getMainDbCensus: () => S._mainDbCensus,
  eventLoopIncidents: S._eventLoopIncidents,
  getServerBootId: () => S._serverBootId,
  getCtmReadPool: () => S._ctmReadPool,
  getCtmWorktreeWorker: () => S._ctmWorktreeWorker,
  getCtmDbWorker: () => S._ctmDbWorker,
  mainloopDiagLogger: S._mainloopDiagLogger,
  onSuspectedSleep: (now) => { S._lastSuspectedSleepAt = now; },
  watchdogWorkerPath: path.join(S.__dirname, 'workers', 'watchdog-worker.js'),
  logDir: path.join(S.serverConfig.HOME || os.homedir(), '.memda', 'logs'),
  strFlag: require('../../lib/env-flags').strFlag,
});
S._mainWatchdogSnapshot = S._mainloopObservability.mainWatchdogSnapshot;
// the CPU-profile toggle is a POSIX signal (SIGUSR2); win32 has no signal to
// deliver it with, so it is registered only where the platform reports a graceful signal.
if (platformCapabilities().gracefulSignal) {
  process.on('SIGUSR2', () => S._mainloopObservability.toggleCpuProfile());
}
S._mainloopObservability.startMainWatchdog();
S._mainloopObservability.maybeStartBootProfile();
S._mainloopObservability.warmCpuInspectorSession(); // connect+enable off the hot path, at boot

// Arm the synchronous-I/O census BEFORE restore so a STAGING boot's blocking fs/git syscalls
// (the "idle" time a CPU profile can't name) are timed + attributed. It is a no-op on the
// primary (arms only on a /ctm-dev instance with CTM_FS_CENSUS=1) — never the primary.
try { require('../../lib/sync-io-census').arm(); } catch { /* optional diagnostic */ }

S.setDbMaintenanceRunner(S.runOnlineDbBackup);
S.setImageMetricsRecorder(event => S._uploadMetrics.recordUpload(event));
// tpOldestMs on the [img-upload] line comes from the main-process monitor above.
S.setThreadpoolStatusReader(() => S._mainThreadpoolMonitor.snapshot());
S._legacyDraftCancellationRecovery = S.createLegacyDraftCancellationRecovery({
  getDirectory: () => path.join(S.serverConfig.CTM_DATA_DIR || path.dirname(S.dbModule.getDbPath()), 'media-journal'),
  getContext: () => S._ctmDbClosingForProcessExit ? null : S.dbModule.getDb(),
  projectEntry: S.createMediaJournalProjector(runCtm._runCtmDbWorkerOp),
});

S._imageSaveRunner = async ({ promptId, buffer, filename, mimeType, deferRow, requestId, allowNonImage }) => {
  if (S._mediaWriteBehindEnabled) {
    const store = await checkpointWal._prepareMediaStore();
    return store.saveImage({
      promptId, buffer, filename, mimeType, requestId, allowNonImage,
      awaitRow: !deferRow,
    });
  }
  return pdbOwner._detachOwnerMutation('save-image', () =>
    S.dbModule.saveImageDecoupled(promptId, buffer, filename, mimeType, { deferRow: !!deferRow }));
}; S.setImageSaveRunner(S._imageSaveRunner); // also the session image store's saver (lib/api/session-images.js)

// (review finding 5): a deletion performed by the direct/legacy SQL lane (an explicit
// purge while write-behind is off, or the retention sweep) is a permanent marker in the DB. The
// LIVE media store owns the in-process registry, so it must invalidate the same ids BEFORE any
// further receipt is acknowledged — otherwise a suppressed `purged:true` replay could still expose
// a ready registry row (and a request-key alias) for an attachment that no longer exists.
//
// Review finding 6: a receipt can arrive while the store is still PREPARING (`_mediaStorePromise`
// in flight, `_mediaStore` not yet assigned). Such an id must not be dropped — it is queued here
// and applied by `_applyPendingPurgedDraftIds()` inside `_prepareMediaStore()`'s resolve handler
// BEFORE the store is exposed, so no reader can ever observe a row that a completed deletion
// already tombstoned. There is deliberately no second allocator and no fallback write here.
//
{ const __split_t = require('../../lib/media-draft-purge-receipts'); S.createMediaDraftPurgeReceipts = __split_t.createMediaDraftPurgeReceipts; }
S._draftPurgeReceipts = S.createMediaDraftPurgeReceipts({ getStore: () => S._mediaStore });
S._notePurgedDraftsInMediaStore = S._draftPurgeReceipts.note;
S._applyPendingPurgedDraftIds = S._draftPurgeReceipts.apply;

// draft ops that must be fenced while their session is retiring.
S.MUTATING_DRAFT_OPS = new Set([
  'create', 'apply', 'state', 'delivery-begin', 'delivery-complete', 'purge', 'purge-if-unreferenced',
]);

// NOTE: this canary's
// awaited purge historically force-drained the whole media journal as a side effect (global
// journal ordering + user-blocking priority inheritance) -- that was an ACCIDENT, not deliberate,
// and left drain freshness hostage to this probe's 10-minute period. (lag-aware drain
// escalation) now owns drain freshness; this canary must not be relied on as the rescue path.
S._imageCanarySessionId = `__ctm_image_canary__:${S._serverBootId}`;
S._imageCanarySequence = 0;
S._imageCanaryPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
S._imageUploadCanary = S.createImageUploadCanary({
  startDelayMs: Math.max(0, Number(process.env.CTM_IMAGE_CANARY_START_DELAY_MS ?? 5_000)),
  intervalMs: Math.max(
    S.serverConfig.DEV_CTM_PORT ? 100 : 60_000,
    Number(S.serverConfig.CTM_IMAGE_CANARY_INTERVAL_MS ?? 10 * 60_000),
  ),
  probe: async () => {
    const store = await wsOutbound._prepareImageCanaryStore();
    const sessionId = `${S._imageCanarySessionId}:store:${++S._imageCanarySequence}`;
    const item = await store.createDraft({
      sessionId, provider: 'canary', ordinal: 1,
      filename: 'ctm-image-canary.png', mimeType: 'image/png', buffer: S._imageCanaryPng,
    });
    const orphan = await store.setDraftState({
      sessionId, attachmentId: item.attachmentId, expectedRevision: item.revision,
      state: 'orphaned', reason: 'synthetic-canary-cleanup',
    });
    await store.purgeDraft({
      sessionId, attachmentId: item.attachmentId, expectedRevision: orphan.revision,
    });
    return { attachmentId: item.attachmentId };
  },
  recordAlert: status => wsOutbound.recordSessionDiagnostic(S._imageCanarySessionId, 'system-alert', {
    subsystem: 'image-upload',
    code: status.code,
    reason: status.reason,
    checkedAt: status.checkedAt,
    failingSince: status.failingSince,
  }),
});
S.setTerminalDraftRunner(S.terminalDraftOperation._runTerminalDraftOperation);
S._terminalDraftPruneTimer = S._perfTracker.namedInterval('timer:terminal-draft-prune', () => {
  S.dbModule.pruneTerminalDraftImages().then(result => {
    // (review finding 5): the retention sweep is a permanent deletion performed outside
    // the store owner, so its receipts must invalidate the live registry ids too.
    S._notePurgedDraftsInMediaStore((result.items || []).map(item => item.attachmentId));
    // the retention sweep is a permanent deletion, so its ids must also leave the
    // publication and write-proof registries through the same release boundary as an explicit purge —
    // otherwise a late callback for a pruned draft could still publish (or a stale ack could still
    // resolve) into a state the store no longer owns.
    imageDelivery._releaseDraftPublicationOwnership(result.items || []);
    for (const item of (result.items || [])) {
      wsOutbound.recordSessionDiagnostic(item.sessionId, 'image-draft-pruned', {
        attachmentId: item.attachmentId, state: item.state,
      });
    }
  }).catch(error => {
    console.warn('[terminal-image] retention sweep failed:', error && error.message ? error.message : error);
  });
}, Math.max(60 * 60 * 1000, Number(process.env.CTM_TERMINAL_DRAFT_SWEEP_MS || 6 * 60 * 60 * 1000)));
if (S._terminalDraftPruneTimer.unref) S._terminalDraftPruneTimer.unref();
S.setHarvestRunner((op, payload) => runCtm._runCtmDbWorkerOp(op, payload, {
  timeoutMs: Math.max(30 * 1000, Number(process.env.CTM_PROMPT_HARVEST_WORKER_TIMEOUT_MS || 5 * 60 * 1000)),
}));
// Heavy maintenance (harvest/backfill/import/integrity) all funnels through the single
// serial db-owner worker. When that worker is DEGRADED (busy/wedged under load — set after
// repeated timeouts), piling more maintenance onto it just deepens the back-pressure, and a
// timed-out op's in-process fallback would run the write on the main loop. That contention
// cascade is what wedged the cold-boot restart storm (a harvest that is fast in isolation but
// slow behind a saturated worker). So defer heavy maintenance while the worker is degraded;
// each job's scheduler re-runs it once the worker recovers (all are incremental/idempotent).
// Rate-limited log so the deferral is observable without spamming the per-second gate checks.
S._dbWorkerDegradedDeferLogAt = 0;
S._postRestoreHarvestTimer = null;
