const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const getHeadless = require('../parts/08-get-headless');
const checkpointWal = require('../parts/10-checkpoint-wal');
const authorizeWs = require('../parts/11-authorize-ws');
const golivePreflight = require('../parts/12-golive-preflight');
const remoteTerminal = require('../parts/13-remote-terminal');
const recordRuntime = require('../parts/14-record-runtime');
const scheduleRecent = require('../parts/17-schedule-recent');
const markServer = require('../parts/19-mark-server');
const apiSession2 = require('../parts/21-api-session-2');
const loadMessages = require('../parts/23-load-messages');
const broadcastAnalysis = require('../parts/25-broadcast-analysis');
const terminalTail = require('../parts/28-terminal-tail');
const waitState = require('../parts/30-wait-state');
const cachedSnapshot = require('../parts/35-cached-snapshot');
const refreshSession = require('../parts/47-refresh-session');
// the self-restart watchdog asks this
// lib which supervisor is running the process (dev-loop / launchd / systemd / null). Required at
// module top level, never lazily inside the watchdog's deps: requires every
// `./lib/restart-*` read to be a top-level module load, so that a teardown never pulls a NEW
// checkout's file while the old process is still running.
const restartGuard = require('../../lib/restart-guard');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');


S._perfTracker.namedInterval('timer:prompt-harvest', checkpointWal._triggerHarvest, 10 * 60 * 1000);
// CTM permissions are a standalone global config in the CTM DB — the periodic
// import from Claude/Codex settings files was removed (intentional decoupling).
// Session conversations: incremental import — now handled by scheduler 'conversation-import' job.
// Manual trigger on first boot for backward compat with setups without scheduler.

// --- FTS5 + Embeddings Search Initialization ---
// Backfill FTS5 index (fast, synchronous, one-time)
S._wrappedBackfillFts = () => pdbOwner._detachOwnerMutation(
  'backfill-fts',
  () => S._perfWrap('backfillFts', () => S.dbModule.backfillFts())(),
);
checkpointWal._scheduleAfterStartupMaintenanceQuiet(() => {
  void S._wrappedBackfillFts();
  // The owner mutation is idempotent and already filters to untagged rows. Dispatch it
  // directly so startup never performs a redundant count scan on the event loop.
  void pdbOwner._detachOwnerMutation('auto-tag-prompts', () => S.dbModule.autoTagAllPrompts());
}, 5000);

// Message backfill periodic — handled by scheduler 'message-backfill' job.

// Periodic WAL checkpoint — keeps -wal file small for Dropbox sync reliability.
// Checkpoints are first-class high-lane owner work and escalate with WAL size.
S._walCheckpointMetrics = {
  attempts: 0,
  completed: 0,
  failed: 0,
  skipped: 0,
  truncateAttempts: 0,
  truncateSuccesses: 0,
  lastMode: '',
  lastAt: 0,
  lastSizeBytes: 0,
  busyFrames: 0,
  logFrames: 0,
  checkpointedFrames: 0,
  admissionDenied: 0,
  interactiveOverlapFailures: 0,
  lastReaderGapAt: 0,
  lastEvent: null,
  recentEvents: [],
  stuckSince: 0,
  walStuck: false,
};
S._dbCloseOutcome = require('../../lib/db-owner-process-exit').dbCloseOutcome;

// With SQLite's inline auto-checkpoint disabled (db.js: wal_autocheckpoint=0), CTM owns WAL
// checkpointing entirely off the event loop. PASSIVE drains frequently; RESTART/TRUNCATE recycle
// stale readers first so the WAL can reset even while imports remain active.
// A single-flight guard ensures checkpoints never overlap/queue on the worker. Overrides:
// CTM_WAL_CHECKPOINT_INTERVAL_MS (frequent pass), CTM_WAL_SIZE_TRIGGER_BYTES (0 disables), and
// CTM_WAL_SIZE_TRIGGER_INTERVAL_MS.
S._walPolicy = require('../../lib/wal-checkpoint-policy');
S._walForcedMode = String(process.env.CTM_WAL_CHECKPOINT_MODE || '').toUpperCase();
S._walCkptIntervalMs = Math.max(5000, Number(process.env.CTM_WAL_CHECKPOINT_INTERVAL_MS) || 25000);
S._walTruncateIntervalMs = Math.max(0, Number(process.env.CTM_WAL_TRUNCATE_INTERVAL_MS ?? 120000));
S._walSizeTriggerBytes = Math.max(0, Number(process.env.CTM_WAL_SIZE_TRIGGER_BYTES ?? (64 * 1024 * 1024)));
S._walSizeTriggerIntervalMs = Math.max(1000, Number(process.env.CTM_WAL_SIZE_TRIGGER_INTERVAL_MS) || 5000);
S._lastWalTruncateMs = null;
S._walCheckpointInFlight = null;
S._wrappedCheckpointPassive = S._perfWrapAsync('checkpointWal-PASSIVE', () => checkpointWal._checkpointWalBackground('PASSIVE', undefined, 'periodic'));
S._wrappedCheckpointTruncate = S._perfWrapAsync('checkpointWal-TRUNCATE', () => checkpointWal._checkpointWalBackground('TRUNCATE', undefined, 'periodic'));

// Periodic pass: PASSIVE frequently, with size/cadence escalation to RESTART or TRUNCATE.
S._perfTracker.namedInterval('timer:wal-checkpoint', () => {
  if (S._walCheckpointInFlight) return;
  const mode = S._walForcedMode || S._walPolicy.pickCheckpointMode({
    lastTruncateMs: S._lastWalTruncateMs,
    now: Date.now(),
    truncateIntervalMs: S._walTruncateIntervalMs,
    walBytes: S._walCheckpointMetrics.lastSizeBytes,
  });
  const wrapped = mode === 'TRUNCATE'
    ? S._wrappedCheckpointTruncate
    : (mode === 'PASSIVE'
      ? S._wrappedCheckpointPassive
      : S._perfWrapAsync(`checkpointWal-${mode}`, () => checkpointWal._checkpointWalBackground(mode)));
  authorizeWs._runWalCheckpointOnce(wrapped).then((result) => {
    if (mode === 'TRUNCATE' && S._walPolicy.checkpointCompleted(mode, result)) {
      S._lastWalTruncateMs = Date.now();
    }
  }).catch(() => {});
}, S._walCkptIntervalMs).unref?.();

// Size trigger: a cheap -wal stat drives an immediate PASSIVE drain when a giant-import burst
// bloats the WAL, so the backlog never grows into a single multi-second checkpoint.
if (S._walSizeTriggerBytes > 0) {
  S._perfTracker.namedInterval('timer:wal-size', async () => {
    let walBytes = NaN;
    try {
      const dbPath = S.dbModule.getDbPath();
      if (dbPath) walBytes = (await fs.promises.stat(`${dbPath}-wal`)).size;
    } catch {}
    checkpointWal._recordWalSize(walBytes);
    if (S._walCheckpointInFlight) return;
    if (S._walPolicy.shouldCheckpointForWalSize(walBytes, S._walSizeTriggerBytes)) {
      const mode = S._walPolicy.pickCheckpointMode({
        lastTruncateMs: S._lastWalTruncateMs,
        now: Date.now(),
        truncateIntervalMs: S._walTruncateIntervalMs,
        walBytes,
      });
      const wrapped = S._perfWrapAsync(`checkpointWal-size-${mode}`, () => checkpointWal._checkpointWalBackground(mode, walBytes, 'wal-size'));
      authorizeWs._runWalCheckpointOnce(wrapped).then((result) => {
        if (mode === 'TRUNCATE' && S._walPolicy.checkpointCompleted(mode, result)) {
          S._lastWalTruncateMs = Date.now();
        }
      }).catch(() => {});
    }
  }, S._walSizeTriggerIntervalMs).unref?.();
}

// db.flushWal() (called after critical writes from 30+ sites) used to run a synchronous
// PASSIVE checkpoint on the main thread, holding the write lock for up to ~2s on a large
// WAL. Route those high-frequency nudges to the db-owner worker instead; on worker
// failure we skip (NOT a synchronous main-thread fallback) — the periodic TRUNCATE
// checkpoint above keeps the WAL file bounded.
S.dbModule.setWalCheckpointRunner((mode = 'PASSIVE') =>
  checkpointWal._checkpointWalBackground(mode === 'PASSIVE' ? mode : 'PASSIVE', undefined, 'write-flush').catch(() => {}));

// approval_observations has no retention and grows unboundedly (each a ~4KB
// screen tail). Each worker invocation is capped; a backlog is redriven one low-priority slice
// at a time so the serial writer is released between slices. First run shortly after startup.
S._pruneApprovalObservationsBackground = authorizeWs._createBoundedPruneRunner({
  op: 'pruneApprovalObservations',
  label: 'approval-observations',
  timeoutMs: 60 * 1000,
});
setTimeout(() => { S._pruneApprovalObservationsBackground(); }, 90 * 1000).unref?.();
S._perfTracker.namedInterval('timer:approval-observation-prune', () => {
  S._pruneApprovalObservationsBackground();
  void S._prunePromptProvenanceBackground();
  void S._pruneOwnerPresenceBackground();
}, 60 * 60 * 1000).unref?.();

// approval_ai_refinement_rules accumulates a `failed` row per missed-approval signature whose
// AI-proposed parser didn't validate, with no retention (mostly failed rows vs a few active).
// They're dead weight (handleMiss re-proposes for any non-active rule, so a failed row is never
// a functional short-circuit). Prune `failed` rows hourly on the db-owner worker, scoped + age/
// row-capped; the composite (status, updated_at) index keeps each batch an index seek.
S._pruneApprovalAiRefinementRulesBackground = authorizeWs._createBoundedPruneRunner({
  op: 'pruneApprovalAiRefinementRules',
  label: 'ai-refinement-rules',
  timeoutMs: 120 * 1000,
});
setTimeout(() => { S._pruneApprovalAiRefinementRulesBackground(); }, 120 * 1000).unref?.();
S._perfTracker.namedInterval('timer:approval-rule-prune', () => { S._pruneApprovalAiRefinementRulesBackground(); }, 60 * 60 * 1000).unref?.();

// prompt-provenance retention (30 d age, 200 000-row cap, oldest-first). It RIDES the
// existing hourly approval-observation tick above — no new timer. The op is one bounded DELETE pair
// whose result is `{expired, capped}` (not the runner's `deleted`/`hasMore` shape), so the runner's
// backlog continuation never fires; the sweep is idempotent against the current contents.
S._prunePromptProvenanceBackground = authorizeWs._createBoundedPruneRunner({
  op: 'prunePromptProvenance',
  label: 'prompt-provenance',
  timeoutMs: 60 * 1000,
});

// owner-presence retention (30 d age). It RIDES the SAME existing hourly
// approval-observation tick above — no new timer. The op is one bounded DELETE pair whose result is
// `{expired}` (not the runner's `deleted`/`hasMore` shape), so the runner's backlog continuation never
// fires; the sweep is idempotent against the current contents.
S._pruneOwnerPresenceBackground = authorizeWs._createBoundedPruneRunner({
  op: 'pruneOwnerPresence',
  label: 'owner-presence',
  timeoutMs: 60 * 1000,
});

// --- HTTP Server ---
S.MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

S._lastDeviceTokenLookupWarnAt = 0;

S._microsoftOwnerRuntime = null;
S._microsoftOwnerServer = null;

S.TRANSIENT_AUTH_FAILURE_SOURCES = new Set([
  'device_token_lookup_failed',
]);

S.WS_AUTH_TICKET_TTL_MS = 30 * 1000;

S.WS_AUTH_REVALIDATE_INTERVAL_MS = Math.max(5000, Number(process.env.CTM_WS_AUTH_REVALIDATE_INTERVAL_MS) || 30000);
S._wsAuthTickets = new Map();

S._purgeWsAuthTicketsForOwnerSessionIds = (ids) => require('../../lib/microsoft-owner-server').purgeOwnerTickets(S._wsAuthTickets, ids);

// a refused WS message used to be silent about WHICH session it named — the refusal
// was only an `ws_rate_limit` row in ctm_auth_audit with no session id. The
// session the message named is now recorded: one UNTHROTTLED first-seen row per (sessionId, wsType)
// ever, plus a 30 s-throttled row carrying the count accumulated in the window. Diagnostics only —
// nothing about what is allowed or refused (or how fast) changes here.
//
// threshold:1 — createDropThrottle treats 0 as "use default (20)", and warns when count EXCEEDS the
// threshold; 1 gives the earliest real report (the 2nd refusal in a window), matching
// _noteKeyframeReqDropped's precedent above.
S._wsMessageRateLimitFirstSeen = S.createFirstOccurrenceTracker({ cap: 2048 });
S._wsMessageRateLimitThrottle = S.createDropThrottle({ threshold: 1, throttleMs: 30000 });

S._tlsConfig = { enabled: false, scheme: 'http' };
try {
  const activeTailscaleCertificate = S.tailscaleCertificateLifecycle.resolveActiveTailscaleCertificatePathsSync({ configDir: S.CONFIG_DIR });
  const managedTailscaleRoot = path.join(S.CONFIG_DIR, 'tailscale-certs');
  if (activeTailscaleCertificate
    && S.tailscaleCertificateLifecycle.isManagedCertificatePathSync(S.serverConfig.CTM_TLS_CERT, managedTailscaleRoot)
    && S.tailscaleCertificateLifecycle.isManagedCertificatePathSync(S.serverConfig.CTM_TLS_KEY, managedTailscaleRoot)) {
    S.serverConfig.override("CTM_TLS_CERT", activeTailscaleCertificate.cert_path, 'ctm-config-seam: migrated write site');
    S.serverConfig.override("CTM_TLS_KEY", activeTailscaleCertificate.key_path, 'ctm-config-seam: migrated write site');
  }
  S._tlsConfig = S.loadTlsOptions(process.env);
} catch (e) {
  console.error(`[FATAL] ${e.message}`);
  process.exit(1);
}
S.cloudflareAccessVerifier = S.createCloudflareAccessVerifier({
  env: process.env,
  logger: console,
});
S.cloudflareAccessVerifier.prime().catch(() => {});

// the primary bind must
// honour the owner-set machine_self.outbound_only fact. The cache (lib/machine-self.js) is not polled
// until init/13, but the DB is open (init/04 `initDb()`) — so read the SAME row through the SAME
// read-only accessor the cache uses (`S.dbModule.getMachineSelf()`, synchronous), before the bind. No
// initDb() call, no promise: the fact is resolved once here and handed to the pure config builder.
let _outboundOnly = false;
try {
  _outboundOnly = require('../../lib/outbound-only').outboundOnlyInForce({
    machineSelf: { current: () => S.dbModule.getMachineSelf() },
  });
} catch {
  // expected: a pre-migration/partial handle has no machine_self row — the fact is off (today's binds)
}
S._outboundOnlyInForceAtBoot = _outboundOnly;
const _bindDecision = S.serverConfig.applyOutboundOnlyBindPolicy({
  host: S.HOST,
  outboundOnly: _outboundOnly,
  logger: console,
});
// record what was actually bound, so GET /api/machine-self can later tell a boot-time downgrade
// from the owner turning the fact on while this process still holds a non-loopback socket.
S.serverConfig.noteOutboundOnlyBind(_bindDecision);
if (_bindDecision.downgraded) {
  S.HOST = _bindDecision.host;
  // Keep the seam's own view honest too (RAW_ENV_NAMES carries CTM_HOST), so a later reader of
  // S.serverConfig.CTM_HOST sees the address this process actually bound.
  try {
    S.serverConfig.override('CTM_HOST', _bindDecision.host, 'outbound-only policy: non-loopback CTM_HOST downgraded to loopback');
  } catch {
    // expected: the seam refuses only a missing reason — nothing to do if it ever does
  }
}
S._listenerConfigs = S.buildCtmListenerConfigs({
  host: S.HOST,
  port: S.PORT,
  tlsEnabled: S._tlsConfig.enabled, pluginIngress: true, outboundOnly: _outboundOnly, // every registered plugin ingress listener (lib/server-listeners.js)
});
// The egress ledger persists beside the
// managed-tunnel state (same <dataDir>/microsoft-dev-tunnel/ directory the setup module
// resolves for its managed-tunnel.json), so a dev instance writes into its own data dir
// (CONFIG_DIR is CTM_DATA_DIR-aware) and never into the primary's ledger.
S._tunnelEgressLedger = S.createTunnelEgressLedger({
  filePath: path.join(S.CONFIG_DIR, 'microsoft-dev-tunnel', 'egress-ledger.json'),
});
// Wrap — do not edit — handleHttpRequest/_handleHttpRequest (frozen by the file-size
// ratchet): tunnel-sourced requests are tracked at the listener boundary, local traffic
// is never counted, and the handler itself is untouched.
S._ledgeredHttpHandler = (req, res) => {
  if (S.rejectInvalidOriginRequest(req, res)) return;
  // one gzip at the listener boundary, for every single-shot response.
  // It buffers writeHead until end, passes streaming/HEAD/already-coded responses through untouched,
  // and only negotiates on Accept-Encoding — so a client that does not ask for gzip keeps today's
  // bytes. Stats ride on GET /api/diagnostics/event-loop as `httpCompression`.
  require('../../lib/http-response-compression').installResponseCompression(req, res);
  // forwarded-header classification, never req.headers.host.
  const tc = S.classifyTunnelRequest(req);
  if (tc.kind !== 'local') S._tunnelEgressLedger.trackHttp(req, res, tc);
  return authorizeWs.handleHttpRequest(req, res);
};
S._listenerServers = S._listenerConfigs.map((listener) => ({
  ...listener,
  server: listener.secure
    ? https.createServer(S._tlsConfig.options, S._ledgeredHttpHandler)
    : http.createServer(S._ledgeredHttpHandler),
  started: false,
}));
S.installHttpConnectionTracking(S._listenerServers);
S.installHttpClientErrorLogging(S._listenerServers);
// the ONE process-wide
// reach APP server. A reach ingress (lib/reach-ingress.js `serveLink`) hands an already-authenticated
// in-process stream to an app server with `server.emit('connection', conn)` — Node's own pattern for
// a socket that arrived over another transport — and its JSDoc is explicit that the target "never
// listens on TCP". Handing those streams to a TCP LISTENER instead makes every tunnelled request
// depend on the listener's scheme: the coordinator's egress is plain HTTP by construction
// (`http://127.0.0.1:<port>`, lib/reach-links.js), so on a member whose CTM listens over TLS (the
// https.Server above) each request died as "Empty reply from server" and the coordinator could never
// reach or replicate to that member.
//
// Never `listen()`ed: it only ever receives sockets via `emit('connection', …)`, so it owns no port
// and no TLS context — the carrier (a WSS over the pool credential) is already the trust boundary.
// It shares `_ledgeredHttpHandler` with the listeners, so a tunnelled request keeps ORIGIN rejection,
// response compression and the tunnel-egress ledger, and it is wrapped like one so shutdown tracking
// and client-error logging behave the same.
S._reachAppServer = http.createServer(S._ledgeredHttpHandler);
S._reachAppServerListener = { id: 'reach-app', server: S._reachAppServer };
S.installHttpConnectionTracking([S._reachAppServerListener]);
S.installHttpClientErrorLogging([S._reachAppServerListener]);
S._primaryListener = S._listenerServers.find((listener) => listener.id === 'primary') || S._listenerServers[0];

// nothing about
// the single-instance lock happens here. init/04.js runs the SYNCHRONOUS sidecar pre-check
// (lib/instance-lock.js#syncInstanceLockedHolder) and arms the socket — both immediately BEFORE its
// `S.dbModule.initDb()`, which is why a second CTM exits 75 without opening core.db. This module
// loads after init/04.js, and init/05.js has already read the DB at module scope, so arming here
// would be a no-op AFTER the database had opened. `armInstanceLock` is memoized, and
// `lib/server-listeners.js`'s coordinator awaits that SAME promise before its first `listen()`, so
// nothing has bound a TCP port when a live holder exits 75 (EX_TEMPFAIL, so the service manager backs
// off) and a SIGKILLed holder's stale socket is reclaimed. CTM_INSTANCE_LOCK=0 (read through
// lib/env-flags.js in init/04.js, tools/flag-lint.js) disarms it and restores the boot path
// byte-for-byte.
S._tailscaleCertificateSupervisor = S.createTailscaleCertificateSupervisor({
  configDir: S.CONFIG_DIR,
  port: S.PORT,
  installationId: process.env.CTM_INSTALLATION_ID || S.CONFIG_DIR,
  getTlsConfig: () => S._tlsConfig,
  setTlsConfig: (next) => {
    S._tlsConfig = next;
    S.serverConfig.override("CTM_TLS_CERT", next.certPath, 'ctm-config-seam: migrated write site');
    S.serverConfig.override("CTM_TLS_KEY", next.keyPath, 'ctm-config-seam: migrated write site');
  },
  getListeners: () => S._listenerServers,
  logger: console,
});

// --- Boot listener watchdog --------
// Generic backstop, armed as close to process start as possible: if this
// process never binds ANY listener within the deadline — for any reason,
// not just today's known root cause (a runBootRepairs timeout permanently
// skipping listener activation with no retry) — force-exit so launchd's
// KeepAlive (ThrottleInterval=5s) can respawn a clean process instead of
// leaving a listener-less zombie holding the DB open forever (observed:
// a pid alive for many minutes at ~0.4% CPU, never opening the port).
// lib/server-listeners.js `createBootListenerWatchdog` is the pure,
// unit-tested decision core; this is just the real-timer/real-exit wiring.
// Kill switch (default ON in source): CTM_BOOT_LISTENER_WATCHDOG !== '0'.
S._bootStage = 'module-load';
S._bootListenerWatchdog = process.env.CTM_BOOT_LISTENER_WATCHDOG !== '0'
  ? S.createBootListenerWatchdog({
      deadlineMs: process.env.CTM_BOOT_LISTENER_DEADLINE_MS,
      isShuttingDown: () => S._isShuttingDown,
      getStage: () => S._bootStage,
    })
  : null;
for (const _bootWatchedListener of S._listenerServers) { if (_bootWatchedListener.ingress) continue; // an ingress listener serves only its plugin's traffic, never a client
  _bootWatchedListener.server.once('listening', () => {
    S._hasBootListenerBound = true;
    S._bootListenerWatchdog?.markListening();
  });
}

// --- self-restart watchdog ---
// Failure mode: the process stays alive but serves nobody. At EMFILE libuv's accept path
// closes every inbound connection WITHOUT firing a server event, so the only detector is an active
// probe on a timer and the only cure is the guarded in-process restart. This block owns the
// watchdog's lifetime: it builds the SHARED fd-evidence primitive, points the LAN listener's local-errno
// sink at that same ring, builds the watchdog and starts it the moment the first non-ingress
// listener is listening (never before boot is serving). Roles dev/test run it ONLY under
// CTM_SELF_RESTART_DEV=1, so a box can never be talked into a fast probe; WATCH=0 opens
// nothing at all.
const _selfRestartEnv = require('../../lib/env-flags');
// fix: `resolveInstanceRole` recognises `dev` only from `env.DEV_CTM_PORT`,
// which `tools/dev.sh` keeps shell-local — so on a launcher-started dev instance the role read `unknown`
// and the fault seam refused with reason 'role' before injecting. `selfRestartRoleOf` honours the
// codebase's own dev mark (`CTM_DEV_INSTANCE=1`) ONLY where the shared role would otherwise be unknown,
// and never overrides a real `primary`/`installed`; the shared module stays untouched so the GitHub
// launch/session context that also reads it is unaffected.
const _selfRestartRole = require('../../lib/self-restart-policy').selfRestartRoleOf({
  env: process.env,
  configDir: S.CONFIG_DIR,
  resolveInstanceRole: require('../../lib/instance-role').resolveInstanceRole,
});
const _selfRestartIsDevOrTest = _selfRestartRole === 'dev' || _selfRestartRole === 'test';
const _selfRestartShouldRun = _selfRestartEnv.selfRestartWatchEnabled()
  && (!_selfRestartIsDevOrTest || _selfRestartEnv.selfRestartDevEnabled());
S._selfRestartRole = _selfRestartRole;

/** One structured line per watchdog event; `[self-restart] ESCALATED` rides level 'warn' → stderr. */
function _selfRestartLog(event, meta = {}) {
  const level = meta && typeof meta.level === 'string' ? meta.level : 'info';
  const rest = { ...(meta || {}) };
  delete rest.level;
  const line = `[${event}] ${JSON.stringify(rest)}`;
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

// the two "leave it alone" switches (either one suppresses the restart action; each verdict is
// then recorded as `suppressed_by_hold`) — the operator maintenance hold and the no-respawn sentinel.
const _selfRestartHoldFiles = {
  present: () => {
    try {
      const home = require('os').homedir();
      return fs.existsSync(path.join(home, '.memda', 'ctm-watchdog.hold'))
        || fs.existsSync(path.join(home, '.memda', 'logs', '.ctm-no-respawn'));
    } catch {
      return false; /* expected: an unreadable home path must not hold restarts forever by itself */
    }
  },
};

if (_selfRestartShouldRun) {
  const _fdEvidence = require('../../lib/fd-evidence').createFdEvidence({
    now: Date.now,
    // fd-evidence.js reads the fd limit from procfs on Linux and never spawns there; where there is no
    // procfs (darwin) it is handed ONE async `ulimit` reader, started at construction — boot, never on
    // the 30 s tick path and never at EMFILE — and cached. (It replaced a process.report.getReport()
    // call, which blocked the main thread while a worker thread sat in a synchronous native call.) The
    // launcher is called in METHOD position on the broker, the same convention lib/host-stats.js and
    // lib/session-resource-sampler.js use: bin/main-thread-lint.js reads a bare `execFile(` as a new,
    // unledgered main-thread spawn site, and this change does not own the exemption ledger.
    execLimits: () => {
      const launcher = require('../../lib/process-launch');
      return new Promise((resolve, reject) => {
        launcher.execFile(
          '/bin/sh', ['-c', 'ulimit -Sn; ulimit -Hn'], { timeout: 2000 },
          (err, stdout) => (err ? reject(err) : resolve(stdout)),
        );
      });
    },
  });
  S._fdEvidence = _fdEvidence;
  // the LAN listener reports local errnos (EMFILE/ENFILE/ENOBUFS/ENOMEM) to this same ring.
  require('../../lib/lan-listener').setLocalErrnoSink((code, site) => _fdEvidence.noteError(code, site));

  // Dev/test compression: the tunables are honoured ONLY on role dev/test, so a box can never
  // be talked into a 1 s probe. Merged over the frozen DEFAULTS the policy exports (what the watchdog
  // reads when no policy is injected).
  const _selfRestartPolicyDefaults = require('../../lib/self-restart-policy').DEFAULTS;
  const _selfRestartPolicy = _selfRestartIsDevOrTest
    ? {
        ..._selfRestartPolicyDefaults,
        PROBE_INTERVAL_MS: _selfRestartEnv.selfRestartProbeMs(),
        BOOT_GRACE_MS: _selfRestartEnv.selfRestartBootGraceMs(),
        MIN_INTERVAL_MS: _selfRestartEnv.selfRestartMinIntervalMs(),
      }
    : _selfRestartPolicyDefaults;

  // the second vantage and the pool lease. The op module is the
  // HUB half (its four ops are registered on the bridge by lib/hub-bridge-ops.js#registerHostOps) and
  // its `localLease` / `localAgentLease` are the in-process pair this machine's OWN restarts and
  // escalations take from the same ledger file. The peer is the BOX half: it asks every
  // live hub over the hub-bridge control link it already holds, so the ask still lands at EMFILE
  // (row 9). The ledger lives under the same data dir the watchdog uses.
  // The SHARED process singleton, so this in-process pair and the four
  // ops registered by lib/hub-bridge-ops.js#registerHostOps are ONE instance over one write chain —
  // not two instances racing over the same ledger file. Whichever site runs first creates it.
  S._selfRestartOps = require('../../lib/hub-bridge-self-restart-op').getSharedSelfRestartOps({
    dataDir: require('../../lib/data-dir').getDataDir(),
    log: _selfRestartLog,
  });
  S._selfRestartPeer = require('../../lib/self-restart-peer').createSelfRestartPeer({
    call: (req) => require('../../lib/hub-bridge-box').call(req),
    listHubs: () => require('../../lib/hub-bridge-box').listHubs(),
    localLease: (args) => S._selfRestartOps.localLease(args),
    localAgentLease: (args) => S._selfRestartOps.localAgentLease(args),
    now: Date.now,
    log: _selfRestartLog,
  });

  S._selfRestartWatchdog = require('../../lib/self-restart-watchdog').createSelfRestartWatchdog({
    flags: {
      enabled: _selfRestartEnv.selfRestartWatchEnabled(),
      restartEnabled: _selfRestartEnv.selfRestartEnabled(),
    },
    policy: _selfRestartPolicy,
    fdEvidence: _fdEvidence,
    dataDir: require('../../lib/data-dir').getDataDir(),
    log: _selfRestartLog,
    setInterval: (fn, ms) => S._perfTracker.namedInterval('timer:self-restart-probe', fn, ms),
    clearInterval: (timer) => clearInterval(timer),
    loopbackPort: S.PORT,
    lanListeners: () => require('../../lib/lan-listener').currentLanListeners(),
    hostSuspendWatch: require('../../lib/host-suspend-watch'),
    lastResumeAt: () => {
      try { return Number(require('../../lib/host-suspend-watch').lastResumeAt()) || 0; }
      catch { return 0; /* expected: a missing resume stamp is "no resume seen", never a throw */ }
    },
    isShuttingDown: () => S._isShuttingDown === true,
    guardSnapshot: () => {
      const rg = require('../parts/52-restart-guard');
      return typeof rg._restartGuardSnapshot === 'function'
        ? rg._restartGuardSnapshot(Date.now())
        : { blockingCount: 0, blockers: [] };
    },
    supervisor: () => restartGuard.restartSupervisorOf({ env: process.env }),
    restartCtmInProcess: (o) => {
      // stop the dev/test fault seam topping up BEFORE the teardown runs — it must reclaim only the
      // fds the fd-evidence reserve release frees, never one the seam grabs mid-teardown. A machine with
      // no fault armed has no `halt`, so this is a no-op there.
      if (S._selfRestartFault && typeof S._selfRestartFault.halt === 'function') S._selfRestartFault.halt();
      const fn = S.restartCtmInProcess; // published by server/parts/52-restart-guard.js (loaded later)
      if (typeof fn !== 'function') throw new Error('restartCtmInProcess is not installed');
      return fn(o);
    },
    holdFiles: _selfRestartHoldFiles,
    // `ask_peer` / `ask_lease` are answered by the box-side peer client above.
    peer: S._selfRestartPeer,
    // fix: the seam re-exhausts the process before every probe. Lazy — the fault is armed
    // AFTER this watchdog is built — and a no-op on a box with nothing armed.
    beforeProbe: () => S._selfRestartFault && S._selfRestartFault.topUp && S._selfRestartFault.topUp(),
  });

  // the fault seam injects EMFILE on purpose, but ONLY where the watchdog is running and only on
  // dev/test (the module refuses every other role outright). A fault is never injected without its cure.
  const _selfRestartFaultMode = _selfRestartEnv.selfRestartFault();
  if (_selfRestartFaultMode) {
    S._selfRestartFault = require('../../lib/self-restart-fault').armSelfRestartFault({
      mode: _selfRestartFaultMode,
      role: _selfRestartRole,
      dataDir: require('../../lib/data-dir').getDataDir(),
      bootGraceMs: _selfRestartEnv.selfRestartBootGraceMs(),
      log: _selfRestartLog,
    });
  }

  // Start once the first non-ingress listener is listening (the same condition the boot watchdog
  // marks). Guarded so N listeners still yield exactly ONE start.
  let _selfRestartStarted = false;
  const _startSelfRestartWatchdog = () => {
    if (_selfRestartStarted) return;
    _selfRestartStarted = true;
    try {
      S._selfRestartWatchdog.start();
      _selfRestartLog('self-restart.started', { role: _selfRestartRole });
    } catch (err) {
      _selfRestartLog('self-restart.start-failed', { level: 'error', error: (err && err.message) || String(err) });
      /* expected: a watchdog that cannot start must never take boot down with it */
    }
  };
  for (const _selfRestartWatchedListener of S._listenerServers) {
    if (_selfRestartWatchedListener.ingress) continue;
    _selfRestartWatchedListener.server.once('listening', _startSelfRestartWatchdog);
  }
}

// --- the LAN listener ---
// A machine that holds a pool credential ALSO serves https on its own private IPv4 addresses, for
// pool members only (cookie/device-token/env/loopback/credential-less callers are refused
// with `lan_listener_machines_only`). Standalone ON PURPOSE — the lib/model-proxy/native-lead-listener.js
// precedent, never a `buildCtmListenerConfigs` entry — so the boot watchdog, the ingress marks and
// `boundListenerUrls()` above stay exactly as they are, and all of the logic lives in
// lib/lan-listener.js. Started here beside the primary listeners and deliberately NOT awaited:
// CTM_LAN_DIRECT=0 or no pool opens nothing at all, a bind failure on one address is one
// log line rather than a boot failure, and nothing downstream waits on it. The WebSocket router is
// attached by server/init/08.js once it exists (same handler as the primary listeners); the handle
// is stopped beside the other listener stops (server/parts/47-refresh-session.js).
//
// the listener is no longer
// started directly here — lib/lan-pairing-window.js owns its lifetime, so an UNPOOLED machine serves
// it for exactly as long as it is showing a pairing code (the window's predicate is
// `lanDirectEnabled() && (hasPool() || hasLiveOffers())`), and `reconcile()` is the seam calls
// before advertising. CTM_LAN_DIRECT=0 still opens nothing and no pool + no live offer still
// opens nothing.
//
// The box's "is a code showing right now" reader. `S.machinePairingStore` is the canonical store
// (server/init/13.js, loaded after this module); the fallback is built off the same `S.dbModule` so a
// boot-time read before init/13 still answers, and is reused rather than recreated per reconcile.
let _lanFallbackPairingStore = null;
function _lanPairingStore() {
  const store = S.machinePairingStore;
  if (store && typeof store.hasLiveOffers === 'function') return store;
  if (!_lanFallbackPairingStore) {
    _lanFallbackPairingStore = require('../../lib/machine-pairing').createMachinePairing({ db: S.dbModule });
  }
  return _lanFallbackPairingStore;
}

// while this window serves, the box
// advertises `_ctm-join._tcp` over the system mDNS daemon, so a hub holding only a join code can
// BROWSE it instead of being handed a typed address; the advertisement dies with the listener
// (`onClosed`). Identity is read the same way lib/api/machine-pairing.js `handleOffers` reads it —
// the instance identity plus the machine-self label — and the TLS material is taken straight off the
// listener row the window just bound, never re-derived here. `startAdvertising` is a no-op handle on
// a host with no daemon or with CTM_POOL_MDNS off, so nothing below branches on the flag.
//
// the per-box access-method
// preference store. Created HERE, before the LAN window, because the window and the advertiser read it;
// the store resolves its db handle lazily per call (`S.dbModule.dbFor`), so it needs nothing but the db
// module that init/01 already set. Exposed on `S.accessMethodPrefs` for the route. An absent row is
// today's rule: no preference ⇒ the listener and mDNS behave exactly as before.
const _accessMethodPrefsModule = require('../../lib/access-method-prefs');
S.accessMethodPrefs = _accessMethodPrefsModule.createAccessMethodPrefs({ db: S.dbModule });
function _lanJoinIdentity() {
  let instanceId = '';
  try {
    const access = S._instanceIdentityAccess;
    instanceId = access && typeof access.getCachedInstanceId === 'function' ? String(access.getCachedInstanceId() || '') : '';
  } catch {
    instanceId = ''; // expected: identity is not primed yet — an empty id advertises nothing, never a throw
  }
  let displayName = '';
  try {
    const store = S.machineSelfStore; // created by server/init/13.js, LATER than this module
    const current = store && typeof store.current === 'function' ? store.current() : null;
    displayName = String((current && current.displayName) || '').trim();
  } catch {
    displayName = ''; // expected: the machine-self cache is not loaded yet — fall through to the host name
  }
  if (!displayName) displayName = String(S.HOSTNAME || '').trim();
  return { instanceId, displayName };
}
function _lanJoinStartAdvertiser(rows) {
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || !row.spki) return null;
  const { instanceId, displayName } = _lanJoinIdentity();
  if (!instanceId) return null;
  // Before a new advertisement starts, reap any advertiser this SAME instance left orphaned when
  // an earlier CTM was hard-killed (ppid 1). Ownership is proven by the exact `id=`/port argv, so a
  // dev instance's or the primary's live advertiser is never touched; the call is fire-and-forget
  // and never rejects into the window's onServing.
  require('../../lib/pool-discovery-sweep').sweepOrphanedAdvertisers({ instanceId, port: row.port, logger: console });
  return require('../../lib/pool-discovery').startAdvertising({
    instanceId, displayName, spki: row.spki, port: row.port,
  });
}
// The sweep above only runs when a pairing window opens, so a box that never shows another
// code would keep an orphaned advertiser from a hard-killed CTM forever. Reap ours ONCE at boot,
// with the SAME strict proof (exact `id=` TXT, this listener's port, ppid 1). The port is
// deterministic — `CTM_LAN_PORT`, else the primary port + LAN_PORT_OFFSET, via the very
// resolver lib/lan-listener.js binds with — so it is known here; the identity is read through the
// accessor server/init/04.js's boot mint already primed, and an unprimed identity sweeps nothing
// rather than guessing. Fire-and-forget: it never throws into boot.
const _lanJoinBootSweep = require('../../lib/pool-discovery-sweep').createBootSweep({
  identityAccess: S._instanceIdentityAccess,
  port: require('../../lib/lan-listener').resolveLanPort({
    override: require('../../lib/lan-direct-flag').lanPortOverride(),
    primaryPort: S.PORT,
  }),
  logger: console,
});
_lanJoinBootSweep();

// the advertiser follows the window's onServing/onClosed as before, but a stored
// `mdns=false` stops it (the listener keeps serving) and a later `true` restarts it from the
// last serving rows. With no stored preference it is the ungated advertiser.
S._lanJoinAdvertiser = _accessMethodPrefsModule.createPrefGatedAdvertiser({
  prefs: S.accessMethodPrefs, method: 'mdns', start: _lanJoinStartAdvertiser,
});

S._lanPairingWindow = require('../../lib/lan-pairing-window').createLanPairingWindow({
  dataDir: S.CONFIG_DIR,
  primaryPort: S.PORT,
  handler: S._ledgeredHttpHandler,
  // The two real predicates, resolved lazily: init/13.js creates the canonical pairing store LATER
  // than this module, so the store is read through `S.machinePairingStore` at call time (with a
  // store built from the same db module as the fallback) rather than captured here as undefined.
  hasPool: () => require('../../lib/machine-pool').getMachinePool().hasPool(),
  offersLive: () => _lanPairingStore().hasLiveOffers(),
  // the window's first reconcile is armed BELOW (on the primary listener's 'listening'),
  // which is BEFORE init/13.js kicks the pool singleton's `load()` — so `hasPool()` can still be false
  // on a pooled machine and the window decides "do not serve", with nothing to re-check it. This
  // subscription is that re-check: `load()` notifies on every outcome, and a later membership write
  // notifies too, so the window reconciles again once the pool is known. `addPoolListener` is the
  // multi-subscriber pool-state notify — deliberately NOT `setMembershipChangedListener`, whose one
  // slot init/13.js already gives to the hub-bridge mesh.
  subscribe: (fn) => require('../../lib/machine-pool').getMachinePool().addPoolListener(fn),
  // advertise exactly while the listener serves, and stop the instant it closes.
  onServing: S._lanJoinAdvertiser.onServing,
  onClosed: S._lanJoinAdvertiser.onClosed,
  // the owner's per-box LAN preference, read live; a change
  // reconciles the window (stop on false, reopen on true) with no restart.
  prefAllowsLan: () => _accessMethodPrefsModule.prefAllows(S.accessMethodPrefs, 'lan_listener'),
  subscribePrefs: (fn) => _accessMethodPrefsModule.subscribeMethod(S.accessMethodPrefs, 'lan_listener', fn),
});
// the LAN/peer listener
// starts only AFTER the primary listener is bound. Before this change the reconcile ran at module load,
// so the LAN bind could win the race for the peer port while the primary was still failing (the box
// journal's `[lan-listener] bind failed … EADDRINUSE`), and a foreign primary holder could never be
// told apart from a slow self-restart. On a primary bind failure the coordinator exits 75 and
// this never runs, so a LAN port is never left bound by a process that could not serve.
function _startLanPairingWindow() {
  S._lanPairingWindow.reconcile()
    .then(() => {
      // A shutdown that raced this async start still releases the listener it just created, so the
      // process can never exit with a bound LAN port nobody will close.
      if (S._isShuttingDown) S._lanPairingWindow.close();
    })
    .catch((error) => {
      // REPORT: the LAN listener is never load-bearing for boot — the module already refused per
      // address (one log line each) and returns an empty handle on its own recoverable failures, so
      // reaching here means starting it threw outright and CTM must still boot normally.
      console.warn('[lan-listener] start failed:', (error && error.message) || 'unknown error');
    });
}
const _primaryListenerServer = S._primaryListener && S._primaryListener.server;
if (_primaryListenerServer && !_primaryListenerServer.listening && typeof _primaryListenerServer.once === 'function') {
  _primaryListenerServer.once('listening', _startLanPairingWindow);
} else {
  _startLanPairingWindow();
}

// --- API Helpers ---

// Preferred model order — most capable (and commonly available) first.
// probeModel tries each until one succeeds with the given key.
S.MODEL_PROBE_ORDER = [
  'claude-sonnet-4-6',
  'claude-3-5-sonnet-20241022',
  'claude-haiku-4-5-20251001',
];

S._microsoftTunnelWatchdogTimer = null;
S._microsoftTunnelWatchdogRunning = false;
S._microsoftTunnelWatchdogLastTick = Date.now();
// Baseline for URL-rotation detection (phone cookies + passkeys are bound to the
// exact tunnel hostname, so a rotated URL silently breaks every paired phone).
// Seeded from the persisted state so a rotation across a CTM restart is caught too.
S._lastMicrosoftTunnelOrigin = (() => {
  try { return (S.loadManagedTunnelState({ configDir: S.CONFIG_DIR }) || {}).origin || ''; } catch { return ''; }
})();

// The 30 s watchdog used to print one
// "recovery failed" line per tick for the SAME failure — hundreds of identical lines per quota
// window. The dedup latch lives in lib/devtunnel-edge-limit.js (createTunnelRecoveryLogLatch);
// here we only construct it and route every recovery result through it.
S.microsoftTunnelLogLatch = S.createTunnelRecoveryLogLatch();

// WAN self-scan assist (router_check + step-9 wan_exposure_scan).
// Default vantage is a hairpin-limited direct connect; wan-scan.js labels
// that caveat itself. Shared instance — bounded, human-paced callers only.
S._goliveWanScan = S.createWanScan({});

S._goliveCloudflareOptions = () => ({ configDir: S.CONFIG_DIR, port: S.PORT });

// Spawning a CLI costs MAIN-THREAD time even though execFile is "async": the fork/exec syscall
// runs synchronously on the calling thread, and forking a ~1GB Node process is expensive. The
// go-live plan re-verifies ALL steps on every getPlan() — and getPlan() runs on a 30s timer
// (_startGoliveManifestCacheTimer) as well as on every GET /api/setup/golive. Each pass shells out
// to the devtunnel/cloudflared CLIs, so the loop took a recurring multi-second hit forever, on an
// idle machine, whether or not anyone had the wizard open. A CPU profile caught
// it: defaultExecFile <- detectLoginStatus/detectMicrosoftDevTunnelSetup <- verifyTunnelCreate <-
// computeStep <- getPlan, seconds of main-thread self-time in a single 15s window.
//
// The probes are STATE, not events — the tunnel does not change second to second, and a watchdog
// (on its own worker thread) independently keeps it alive. So memoize them: passive readers (the
// timer, the wizard's polling GET) reuse a recent result, while anything that MUTATES tunnel state
// busts the memo so the next verify sees the truth immediately.
// Pure/DI module so the caching + stampede + invalidation contract is unit-testable
// (tests/golive-probe-memo). CTM_GOLIVE_PROBE_TTL_MS=0 disables it (every verify probes live).
{ const __split_t = require('../../lib/golive-probe-memo'); S.createGoliveProbeMemo = __split_t.createGoliveProbeMemo; S.createGoliveRefreshLease = __split_t.createGoliveRefreshLease; }
S._goliveProbeMemo = S.createGoliveProbeMemo({
  ttlMs: S.serverConfig.CTM_GOLIVE_PROBE_TTL_MS !== undefined
    ? Number(S.serverConfig.CTM_GOLIVE_PROBE_TTL_MS)
    : undefined,
});
S._goliveMemoizedProbe = (key, run) => S._goliveProbeMemo.run(key, run);

S._golivePlan = S.createGolivePlan({
  dataDir: S.CONFIG_DIR,
  wanScan: S._goliveWanScan,
  method: () => golivePreflight._goliveSelectedMethod(),
  cloudflareTunnel: {
    checkLoginStatus: () => S._goliveMemoizedProbe('cf:login',
      () => S.checkCloudflareTunnelSignin({}, S._goliveCloudflareOptions())),
    // No startLogin: Cloudflare has no device-code ceremony; golive-plan
    // re-verifies credential presence instead.
    detectSetup: () => S._goliveMemoizedProbe('cf:detect',
      () => S.detectCloudflareTunnelSetup({}, S._goliveCloudflareOptions())),
    // Mutates tunnel state → the memoized probes above are now lying; drop them.
    applySetup: (input) => {
      golivePreflight._invalidateGoliveProbes();
      return S.applyCloudflareFallbackSetup(input || {}, S._goliveCloudflareOptions());
    },
    probePublicAccess: (setup) => {
      let hostname = setup?.managed_tunnel?.hostname || '';
      if (!hostname && setup?.managed_tunnel?.origin) {
        try { hostname = new URL(setup.managed_tunnel.origin).hostname; } catch {}
      }
      return S.probeCloudflarePublicAccess(hostname, { timeoutMs: 6000 });
    },
  },
  preflight: {
    checkHealth: golivePreflight._golivePreflightCheckHealth,
    auditListeners: golivePreflight._golivePreflightAuditListeners,
    dbPath: () => S.dbModule.getDbPath(),
    configSnapshot: () => ({
      CTM_HOST: S.serverConfig.CTM_HOST || '',
      CTM_ALLOWED_ORIGINS: S.serverConfig.CTM_ALLOWED_ORIGINS || '',
      CTM_CANONICAL_PUBLIC_ORIGIN: process.env.CTM_CANONICAL_PUBLIC_ORIGIN || '',
      CTM_TLS_CERT_CONFIGURED: !!S.serverConfig.CTM_TLS_CERT,
    }),
  },
  identity: {
    readIdentityFile: () => {
      let dir = S.CONFIG_DIR;
      try {
        const dbPath = S.dbModule.getDbPath();
        if (dbPath) dir = path.dirname(dbPath);
      } catch {}
      return S.readHostIdentityFile(dir);
    },
  },
  tailscale: {
    detectPrivatePath: () => S.detectTailscalePrivatePath({ configDir: S.CONFIG_DIR, port: S.PORT }),
    applyServe: ({ port } = {}) => S.applyTailscaleServe({ port: port || S.PORT }),
    probe: async (url) => {
      try {
        const res = await fetch(`${String(url || '').replace(/\/$/, '')}/livez`, { method: 'GET' });
        return { ok: !!res.ok, status: res.status };
      } catch (err) {
        return { ok: false, error: err.message || String(err) };
      }
    },
    port: S.PORT,
  },
  tunnel: {
    checkLoginStatus: () => S._goliveMemoizedProbe('devtunnel:login',
      () => S.checkMicrosoftDevTunnelLoginStatus({ configDir: S.CONFIG_DIR, port: S.PORT, env: golivePreflight._devtunnelExecEnv() })),
    startLogin: (input) => {
      golivePreflight._invalidateGoliveProbes();
      return S.startMicrosoftDevTunnelLogin(input || {}, { configDir: S.CONFIG_DIR, port: S.PORT, env: golivePreflight._devtunnelExecEnv() });
    },
    detectSetup: () => S._goliveMemoizedProbe('devtunnel:detect',
      () => S.detectMicrosoftDevTunnelSetup({ configDir: S.CONFIG_DIR, port: S.PORT, env: golivePreflight._devtunnelExecEnv() })),
    applySetup: (input) => {
      golivePreflight._invalidateGoliveProbes();
      return S.applyMicrosoftDevTunnelSetup(input || {}, { configDir: S.CONFIG_DIR, port: S.PORT, env: golivePreflight._devtunnelExecEnv() });
    },
    probePublicAccess: (setup) => S.probeMicrosoftDevTunnelPublicAccess(setup, { timeoutMs: 6000 }),
    port: S.PORT,
  },
  origin: golivePreflight._goliveOriginDeps(),
  pairing: {
    countAuthorizedDevices: () => runCtm._readMobileAuthStore('countAuthorizedDeviceTokens'),
    countCredentials: () => runCtm._readMobileAuthStore('countWebAuthnCredentials'),
  },
  acceptance: {
    fetchImpl: (...args) => fetch(...args),
    getManifest: async () => refreshSession._buildInstanceManifest(null, Math.floor((Date.now() - S._ctmStartTime) / 1000)),
  },
});

// --- peer go-live visibility ---------------------------------------
// Peers get read-only visibility, computed best-effort on a timer.
// Local plan refresh is separately lease-gated below; after its one-time cache bootstrap, GET and
// manifest readers serve last-known data without running local or remote probes on the request path.

S.GOLIVE_CLIENT_LEASE_MS = Number(S.serverConfig.CTM_GOLIVE_CLIENT_LEASE_MS) > 0
  ? Number(S.serverConfig.CTM_GOLIVE_CLIENT_LEASE_MS)
  : 90000;
S.CTM_SESSION_STREAM_SLICE = process.env.CTM_SESSION_STREAM_SLICE !== '0';

S._goliveManifestSummaryCache = { verified: 0, total: 9, active_step: null, failed: [], updated_at: null };
S._golivePlanCache = null;
S._golivePeersSummaryCache = [];
S._goliveManifestCacheTimer = null;

S._goliveManifestRefreshLease = S.createGoliveRefreshLease({
  enabled: S.CTM_SESSION_STREAM_SLICE,
  leaseMs: S.GOLIVE_CLIENT_LEASE_MS,
  refreshLocal: golivePreflight._refreshGoliveManifestSummaryCache,
  refreshPeers: golivePreflight._refreshGolivePeersSummaryCache,
});





S.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS = S.submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS;
S.REMOTE_SUBMISSION_FINAL_STATUSES = new Set([
  'blocked',
  'failed',
  'needs_attention',
  'accepted_by_terminal',
  'durable_user_message_seen',
  'response_started',
  // Stays final on purpose: it guards the Enter-retry rungs (an already-typed prompt must not be
  // re-typed). Its ONLY exit is the durable-only follow-up, which promotes it to
  // durable_user_message_seen (lib/remote-submission-queued-followup.js).
  'queued_by_agent',
]);
S.remoteSubmissionObservers = new Map();
S.promptSubmissionSubmitters = new Map();
S.CTM_SUBMIT_PROMPT_CONTRACT_ENABLED = process.env.CTM_SUBMIT_PROMPT_CONTRACT !== '0';
// Server-side auto-drain of blocked-but-retryable submissions on the ready
// transition (statechange idle/waiting_input, turn-closed, a bounded sweep,
// and a boot escalation). 69
// blocked rows sat at attempts=0 in production because the only retry path
// was a client re-POST of the same clientMessageId, and nothing on the
// server reacted to "the session became ready" by delivering them.
S.CTM_QUEUE_AUTOSEND_ENABLED = process.env.CTM_QUEUE_AUTOSEND !== '0';
// Compatibility-only support for persisted input holds created by an older server. New terminal
// input is rejected before the current live-frame acknowledgment and never enters this queue.
S.CTM_SUBMIT_ACK_TRUTH = S.submissionAck.CTM_SUBMIT_ACK_TRUTH;
S.CTM_PROMPT_OUTBOX = process.env.CTM_PROMPT_OUTBOX !== '0';
S.CTM_OUTBOX_TRUTH = process.env.CTM_OUTBOX_TRUTH !== '0';
S.CTM_SUBMIT_JOURNAL_FIRST = process.env.CTM_SUBMIT_JOURNAL_FIRST !== '0';
S.CTM_SUBMIT_ORPHAN_SWEEP = process.env.CTM_SUBMIT_ORPHAN_SWEEP !== '0';
S.CTM_HISTORY_DEFERRED_QUEUE = process.env.CTM_HISTORY_DEFERRED_QUEUE !== '0';
S.CTM_SUBMIT_PROMPT_MAX_BYTES = Math.max(1024, Number(process.env.CTM_SUBMIT_PROMPT_MAX_BYTES) || (1024 * 1024));
S.promptSubmissionCounters = S.promptSubmissionContract.createSubmissionCounters();
S.memdaSubmissionInFlight = S.submissionAck.createInFlightSubmissionRegistry();
{ const __split_t = require('../../lib/submit-orphan-sweep'); S.selectOrphanedInputEnvelopes = __split_t.selectOrphanedInputEnvelopes; }

S.RECOVERED_PROMPT_RESCUE_ENABLED = process.env.CTM_RECOVERED_PROMPT_RESCUE_V1 !== '0';
S.PROVIDER_PROMPT_ACTION_ENABLED = process.env.CTM_PROVIDER_PROMPT_ACTION_V1 !== '0';
S.RECOVERED_PROMPT_LIVE_SOURCES = new Set(['realtime']);

S._approvalAttentionRuntime = S.createApprovalAttentionRuntime({
  getSession: sessionId => S.sessions.get(sessionId), sequenceBase: () => Math.max(1, Number(S._serverStartedAt) || Date.now()) * 1000,
  providerPromptActionEnabled: S.PROVIDER_PROMPT_ACTION_ENABLED, markServerSessionTurnClosed: markServer._markServerSessionTurnClosed,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, broadcastAttention: waitState.broadcastToAll,
  recordRuntimeApprovalRequested: input => S.runtimeApprovals.recordRuntimeApprovalRequested(S.dbModule, input),
  markTerminalLifecycleChanged: cachedSnapshot._markTerminalLifecycleChanged, broadcastToSession: terminalTail.broadcastToSession,
  reportProjectionError: error => console.error('[recovered-prompt-rescue] runtime approval projection failed:', error.message),
  // every COMMITTED attention
  // change marks the owner-ask outbox dirty, so a hub that is not viewing the session still learns
  // about the prompt. Read lazily off `S` — the outbox is constructed later (server/init/13.js) and
  // is null on a machine with CTM_OWNER_ASKS=0.
  onChange: () => { if (S.ownerAskOutbox) S.ownerAskOutbox.markDirty('attention'); },
});
{ const __split_t = S._approvalAttentionRuntime; S._clearApprovalAttentionForRequest = __split_t.clearForRequest; S._clearDeliveryBlockedAttention = __split_t.clearDeliveryBlocked; S._approvalAttentionFrame = __split_t.frame; S.publishApprovalAttention = __split_t.publish; S._recordRecoveredPromptProjection = __split_t.recordRecoveredPromptProjection; S._publicRecoveredPromptRescueProjection = __split_t.publicRecoveredPromptRescueProjection; }
S._recoveredPromptRescueService = S.createRecoveredPromptRescueService({
  currentTuple: remoteTerminal._recoveredPromptCurrentTuple, isLiveSession: session => remoteTerminal._isLiveTerminalSession(session),
  classifyProviderInteraction: (text, providerId) => {
    const classified = S.approvalAgent.classifyProviderInteraction(text, providerId);
    return classified.valid ? classified.interaction : null;
  },
  publish: S._recordRecoveredPromptProjection,
});

S._runtimeApprovalExecutor = S.createRuntimeApprovalExecutor({
  getSession: sessionId => S.sessions.get(sessionId),
  isLiveSession: session => remoteTerminal._isLiveTerminalSession(session) || S.isAcpSession(session),
  listPendingApprovals: sessionId => S.dbModule.listRuntimeApprovals(sessionId, { status: 'pending', limit: 100 }),
  getApproval: (approvalId, sessionId) => S.dbModule.listRuntimeApprovals(sessionId, { limit: 100 })
    .find(row => String(row?.approvalId || row?.approval_id || '') === String(approvalId || '')) || null,
  isHookPending: sessionId => S.dshPromptLane.isPending(sessionId) || S._hookApprovalPark.has(sessionId),
  resolveHook: (sessionId, decision, source, approvalId, options) => (
    S.dshPromptLane.resolvePermission(sessionId, decision, source, approvalId) || waitState._resolveHookApproval(sessionId, decision, source, approvalId, options)
  ),
  resolveProvider: (sessionId, observedProviderId) => (
    S._approvalProviderForSession(sessionId, observedProviderId)
  ),
  authorizePendingInteraction: ({ session, pending, providerId, expectedPromptId }) => {
    if (!pending?.metadata?.recoveryState) return null;
    if (!S.PROVIDER_PROMPT_ACTION_ENABLED) {
      return { ok: false, reasonCode: 'provider_prompt_action_disabled' };
    }
    const projection = S._recoveredPromptRescueService.snapshot(session);
    return S._recoveredPromptRescueService.authorizePendingInteraction(session, {
      interactionId: projection?.interactionId || '',
      providerId,
      promptId: expectedPromptId,
    });
  },
  getSnapshot: sessionId => getHeadless._getHeadlessText(sessionId, 700),
  executeProviderInteraction: input => S.approvalAgent.executeApprovedProviderInteraction({
    ...input,
    headlessWorker: S.headlessWorker,
    broadcastFn: terminalTail.broadcastToSession,
    snapshotProvider: sid => getHeadless._getHeadlessText(sid, 700),
    verifySnapshotProvider: sid => getHeadless._getHeadlessText(sid, 700),
  }),
  resolveRuntimeApproval: (approvalId, input) => S.runtimeApprovals.recordRuntimeApprovalResolved(S.dbModule, approvalId, input),
  onVerified: ({ sessionId, session, decision }) => {
    S.approvalAgent.clearSessionDedup(sessionId);
    broadcastAnalysis._markMeaningfulActivity(session, 'approval', Date.now());
    remoteTerminal._finishRemoteApprovalResponse(sessionId, session, `local-approval-${decision}`);
  },
});

S._deliveryBlockedApprover = S.createDeliveryBlockedApprover({
  attentionFrame: S._approvalAttentionFrame, getSession: sid => S.sessions.get(sid),
  requestSnapshot: sid => S.approvalAgent._requestHeadlessSnapshot(S.headlessWorker, sid),
  providerIdForSession: markServer._providerIdForSession,
  executeProviderInteraction: input => S.approvalAgent.executeApprovedProviderInteraction({ ...input, headlessWorker: S.headlessWorker, broadcastFn: terminalTail.broadcastToSession }),
  clearDeliveryBlocked: S._clearDeliveryBlockedAttention,
});
S._humanApprovalResolver = S.createHumanApprovalResolver({
  attentionFrame: S._approvalAttentionFrame, executeRuntime: input => S._runtimeApprovalExecutor.execute(input),
  resolveDecisionRow: S.resolveApprovalDecisionById,
  approveDeliveryBlocked: (sid, id) => S._deliveryBlockedApprover.approveDeliveryBlockedNow(sid, id),
  clearAttention: S._clearApprovalAttentionForRequest,
});

// Spacing between navigation keystrokes so the TUI commits each arrow before the
// next one (and before the verifying Enter). Small enough to feel instant.

S._remoteSubmissionStatusWriter = undefined;

S._remoteSubmissionDurability = undefined;

// --- Queue-autosend: server-driven drain of blocked-but-retryable submissions ---
// Busy is never a refusal, so no busy-class reason can
// land in a blocked row anymore — only these two ownership-transient reasons
// can. `choice`, `approval`, `session_not_live`, and anything not in this set
// need the user — auto-driving those would answer a prompt or resurrect a dead
// session on the user's behalf, which is exactly what this feature must never do.
S.CTM_QUEUE_AUTOSEND_ALLOWED_REASONS = new Set([
  'session_input_in_flight',
  'resume-blocked',
  'slash_command_mid_turn',
  // the agent TUI has not
  // drawn its composer yet, so nothing was written to the PTY. Same ownership-transient
  // class as the reasons above -- re-running the identical submission once the ready
  // transition fires is always safe, and the ready transition is exactly the statechange
  // into idle the autosend drain already hangs off.
  'provider_not_ready',
  // (live-check fix): a write refused because the raw-input
  // admission rejected it for an ownership/transport artifact is transient
  // in the exact same sense -- the user did nothing wrong, so it is safe to
  // auto-drive once the condition clears.
  'terminal_input_pty_unavailable',
  'terminal_input_transport_unavailable',
  // A lead-model switch is relaunching the session (_remoteTerminalSubmissionBlocker): nothing
  // was written, and the switch request record settles it -- safe to auto-drive after.
  'lead_model_switching',
]);


S.CTM_QUEUE_AUTOSEND_MAX_AGE_MS = 30 * 60 * 1000;

S.CTM_QUEUE_AUTOSEND_SWEEP_INTERVAL_MS = 60 * 1000;

// Dirty set: session ids that MAY have undelivered retryable blocked rows.
// Added at every blocked-status write site whose reason is auto-drivable (see
// the two _markQueueAutosendDirty call sites in _sendRemoteTerminalSubmission
// and submitPromptToSession), cleared once a drain observes zero rows for that
// session. The 60s sweep only walks this set, never the whole submissions
// table, so a quiet instance costs nothing per tick.
S._queueAutosendDirtySessions = new Set();

// Piggybacks on the 60s autosend sweep tick rather than its own timer — the
// full submission text only needs pruning occasionally, so this guards itself
// to run at most once an hour regardless of how often the sweep itself fires.
S.CTM_SUBMISSION_TEXT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
S._lastSubmissionTextPruneAt = 0;

if (S.CTM_QUEUE_AUTOSEND_ENABLED) {
  const _queueAutosendSweepTimer = S._perfTracker.namedInterval('timer:queue-autosend-sweep', () => {
    recordRuntime._maybePruneSubmissionText();
    for (const sid of Array.from(S._queueAutosendDirtySessions)) {
      const s = S.sessions.get(sid);
      if (!s || !remoteTerminal._isLiveTerminalSession(s)) {
        S._queueAutosendDirtySessions.delete(sid);
        continue;
      }
      void remoteTerminal._autoDriveBlockedSubmissions(sid, 'sweep');
    }
  }, S.CTM_QUEUE_AUTOSEND_SWEEP_INTERVAL_MS);
  if (typeof _queueAutosendSweepTimer.unref === 'function') _queueAutosendSweepTimer.unref();
}

// --- Phone activation of deferred (post-restart) sessions --------------------
// After a Mac restart a prior session sits in the map as a deferred placeholder
// (ptyProcess:null) until something resumes it. The phone revives it in place via
// the `session.activate` envelope. When the user activates-on-send, the message is
// queued HERE on the server — not just retried by the phone — and delivered once the
// revived terminal is live and settled, so the prompt lands reliably even if the
// phone drops off mid-activation. The queue is keyed by session id (a module-level
// map) so it survives the placeholder being swapped for the live session object
// during restore.
S._pendingRemoteSubmissionsBySession = new Map();




S.AGENT_WEB_LIFECYCLE_ADAPTERS = new Set(['memda', 'codex', 'claude', 'opencode']);

// the phone chatted only in the default thread before this change —
// the relay branch below accepted the three default aliases and nothing else.
// Now any Memda chat THREAD id may be addressed, because the phone mounts the
// same Chat view as the desktop and can be sitting in any thread.
//
// The shapes are Memda's own (its chat-thread store's
// `classifyThreadId`): `default`, `chat-<uuid>`, `review-<id>`, `job-<id>`,
// `slack-<team>-<channel>-<ts>`. This predicate is consulted ONLY when no CTM
// session holds the id (see the sendMemdaMessage handler): a live session id
// still wins, so a CTM session that happens to be named `job-…` can never be
// shadowed by a Memda thread lookup.



// Per-file in-flight metadata ownership, shared by new/change events. Identity admission is
// separately fenced: a superseded size observation must not discard a still-valid new identity.
S._claudeWatcherMetadataTokens = new Map();

// --- Event-driven transcript delta pipeline (near-realtime import) ---
// The hot path for a watcher file event: parse the tail on the READ POOL (no db-owner queue
// time, no write lock), then apply the pre-parsed delta on the db-owner as a pure bounded
// write. The ingest byte-cursor CAS makes the race with the poll reconciler safe: whoever
// ingests first wins, the loser is refused without writes and falls back to the reconciler.
// Kill switch: CTM_EVENT_DELTA_OFFTHREAD=0 → the pre-Phase-3 targeted cursorOnly import.
S._eventDeltaOffthreadEnabled = process.env.CTM_EVENT_DELTA_OFFTHREAD !== '0';

// Helper: detect sessions spawned by CTM itself (title generation, analysis, etc.)
S.CTM_PROMPT_PATTERNS = [
  /^Generate short, descriptive titles/,
  /^Analyze these Claude Code sessions/,
  /^Analyze this Claude Code session history/,
  /^You are summarizing a group of prompts/,
  /^Session categorization with JSON output/,
  /^Batch (?:generate |session )?title/i,
  /^Return ONLY a JSON/,
];

// the ONE machine-tag rule for a recent row, shared with the CPU/worker projection
// (lib/recent-catalog-query.js) so the legacy and worker outputs can never disagree.
{ const __split_t = require('../../lib/recent-catalog-query'); S._machineFactsForRecentRow = __split_t.machineFactsForRecentRow; }

S._SESSION_CATALOG_SLICE_MS = Math.max(1, Number(process.env.CTM_SESSION_CATALOG_SLICE_MS) || 4);



// Cache for recent sessions. Durable writes explicitly invalidate it, so the TTL is only a
// safety-net for out-of-process changes. Rebuilding every 10s transferred megabytes of catalog rows
// to main each time, causing repeated decode/rebuild GC; one minute preserves
// convergence while event-driven invalidation keeps normal updates immediate.
S._recentSessionsCache = null;
S._recentSessionsCacheTime = 0;
S._RECENT_SESSIONS_CACHE_TTL = require('../../lib/ttl-memo').parseCacheTtl(
  process.env.CTM_RECENT_SESSIONS_CACHE_TTL_MS,
  { defaultMs: 60_000, minPositiveMs: 10_000 },
);

// Persisted recent-sessions cache (survives restart). Without it, a cold restart serves an empty
// list while the off-thread rebuild runs (seconds warm, ~30s cold Dropbox). Persist the last good
// list to a small JSON file in the data dir; load it on first access so a cold restart serves the
// list IMMEDIATELY (marked stale → refreshed in the background). Best-effort, throttled, top-N capped.


S._recentSessionsPersistAt = 0;
S._recentSessionsPersistLoaded = false;
S._recentSessionsPersistLoadPromise = null;

// getStarredSessionIds runs a LEFT JOIN over ctm_sessions + agent_sessions; apiRecentSessions
// called it on EVERY poll (~10-50/min). Starred ids change only on a user star/unstar action, so
// cache the rows in-memory and bust the cache on setSessionStar. (Review: ~15-50ms/poll saved.)
S._starredIdsCache = null;
S._starredIdsCacheAt = 0;
S._STARRED_IDS_CACHE_TTL_MS = Math.max(1000, Number(process.env.CTM_STARRED_CACHE_TTL_MS) || 30000);
// apiRecentSessions ALSO needs a by-id lookup of the full catalog (titles/stars/mappings +
// ghost filtering). That was a SECOND unconditional getAllSessionsData() on the main thread
// per request (line ~10579) — the same data the list is built from, re-queried every poll.
// Cache the lookup from the SAME rows the list build/rebuild already fetched, so a recent-
// sessions poll runs the query at most once per TTL instead of twice every time.
S._recentSessionRowsMapCache = { at: 0, map: null };

// serialized-response cache for apiRecentSessions. The handler ended with an UNPROBED
// multi-hundred-KB JSON.stringify per poll (server hellos + UI polls). Key = every stamped input
// of the response (list-cache time, rows-map-cache time, starred-cache time, limit); the short
// TTL bounds staleness from any un-stamped input (e.g. last_active_project). A key hit skips the
// whole enrichment + sort + stringify pass. CTM_RECENT_SERIALIZE_CACHE=0 disables.
S.CTM_RECENT_SERIALIZE_CACHE_ENABLED = process.env.CTM_RECENT_SERIALIZE_CACHE !== '0';
S._RECENT_SERIALIZE_CACHE_TTL_MS = Math.max(250, Number(process.env.CTM_RECENT_SERIALIZE_CACHE_TTL_MS) || 2000);
S._recentSessionsSerializedCache = null; // { key, at, buffer }

S._RECENT_PUBLISHED_CATALOG_ENABLED = process.env.CTM_RECENT_PUBLISHED_CATALOG !== '0';
S._RECENT_CATALOG_COMMON_LIMITS = Object.freeze([1, 50, 100, 200, 500]);

S._recentCatalogRequestedLimits = new Set(S._RECENT_CATALOG_COMMON_LIMITS);
S._RECENT_CATALOG_PENDING_BUFFER = Buffer.from(JSON.stringify({
  sessions: [], lastActiveProject: null, stale: true, catalogGeneration: 0, pending: true,
}), 'utf8');
S._recentCatalogGeneration = 0;
S._recentCatalogBuildInFlight = false;
S._recentCatalogBuildPending = false;
S._recentCatalogRetryTimer = null;
S._recentCatalogPublished = { generation: 0, builtAt: 0, variants: new Map(), bytes: 0 };
S._recentCatalogStartedAt = Date.now();
S._recentCatalogConsecutiveFailures = 0;
S._recentCatalogDegraded = false;
S._recentCatalogMetrics = {
  builds: 0, buildFailures: 0, buildDeferred: 0, hits: 0, staleHits: 0, misses: 0, pendingResponses: 0,
  lastBuildMs: 0, lastBuildBytes: 0, lastDeferReason: null,
};
S._RECENT_CATALOG_RETRY_MS = Math.max(
  1000,
  Number(process.env.CTM_RECENT_CATALOG_RETRY_MS) || 5000,
);

setImmediate(scheduleRecent._schedulePersistedRecentSessionsLoad);
// Opportunity A: apiRecentSessions used to recompute getAllSessionsData() (two
// window-function queries + per-row mapping = multi-second main-loop blocks) synchronously
// inside the request handler whenever the cache was cold or invalidated. With many
// active sessions firing lifecycle events, the `= null` invalidations blew the cache
// constantly, so most UI polls ate that scan. Switch to stale-while-revalidate: serve
// the last good value immediately and rebuild in the background (coalesced), so a
// request handler only ever blocks on the FIRST (cold) build.
S._recentSessionsRebuildPending = false;
S._recentSessionsRebuildInFlight = false;
S._recentSessionsLastBuildAt = 0;
// getAllSessionsData() is a synchronous multi-hundred-ms main-thread query even at steady state
// (two window-function queries). SWR keeps it off the request path; this min-interval
// stops an invalidation storm (many active sessions firing lifecycle events) from firing
// back-to-back background rebuilds — at most one such block per interval.
S._RECENT_SESSIONS_MIN_REBUILD_MS = Math.max(0, Number(process.env.CTM_RECENT_SESSIONS_MIN_REBUILD_MS || 8000));
// Read-pool circuit breaker for the off-thread getAllSessionsData. At early boot the
// worker's read-only connection can't attach to the WAL shared-memory until a writer is
// established + the DB settles, so the request times out and we fall back to a heavy
// cold main-thread build. A lower timeout (don't wait 15s) + a short degrade window
// (skip background rebuilds entirely after a couple of failures, serving the last good
// list via SWR) keeps that early-boot churn off the main thread; one success resets it.
// 5s was too tight for a cold-Dropbox getAllSessionsData read once outside the restore
// storm: the off-thread read timed out, the breaker opened, and the failure fell to a multi-second
// main-thread build. Give cold reads room to finish OFF the loop (the read never blocks the loop).
S._RECENT_READPOOL_TIMEOUT_MS = Math.max(1000, Number(process.env.CTM_RECENT_SESSIONS_READPOOL_TIMEOUT_MS) || 20000);
// During the session-restore storm the read pool is COLD and FLOODED — every restored session
// triggers its first-load prompt-index compute + a recent-sessions build at once, on cold
// Dropbox pages. The per-read steady-state timeouts are too short for that: a read that would
// finish on the pool instead times out, falls back to a multi-second MAIN-THREAD
// compute, and freezes the event loop (the `(unknown)` boot-storm blocks). While
// restoring, give off-thread reads a much larger timeout so the cold reads finish ON the pool;
// the circuit breaker still trips on a genuinely wedged pool (so a dead pool degrades fast).
S._RESTORE_READPOOL_TIMEOUT_MS = Math.max(5000, Number(process.env.CTM_RESTORE_READPOOL_TIMEOUT_MS) || 45000);
{ const __split_t = require('../../lib/readpool-breaker'); S.createReadPoolBreaker = __split_t.createReadPoolBreaker; }
S._remoteSubmissionDurability = S.createRemoteSubmissionDurability({
  getSession: sessionId => S.sessions.get(sessionId),
  loadPromptMessages: apiSession2._loadPromptMessagesFromFreshestSource,
  resolveAllSessionFiles: (sessionId, projectEntry, options) => loadMessages._resolveAllSessionFilesOffThread(
    sessionId, projectEntry, { ...options, origin: 'remote-submission' }),
  statFiles: scheduleRecent._statFilesOffThread,
  readOffThread: options => scheduleRecent._offthreadRead(options),
  runWithConcurrency: S.runWithConcurrency,
  recordDiagnostic: wsOutbound.recordSessionDiagnostic,
  breaker: S.createReadPoolBreaker({ degradeAfter: 2, cooldownMs: 5000 }),
  maxPromptBytes: S.CTM_SUBMIT_PROMPT_MAX_BYTES,
});
// The post-restore "second stampede" — broadcastSessionList(true) + auto-resume + every UI
// tab cold-loading at once — lands just after the restore loop clears _restoreInProgress.
// Keep the off-thread read protections (long timeout + degrade-not-main fallback) active for
// this grace period after restore completes, not just during the loop.
S._RESTORE_STORM_GRACE_MS = Math.max(0, Number(process.env.CTM_RESTORE_STORM_GRACE_MS) || 90000);

// Wall-clock of the last detected process suspension (laptop sleep), stamped by the event-loop lag
// detector. On wake, a backlog of imports/restore/harvest fires at once and saturates the db-owner
// worker + read pool, so the same on-main fallbacks that the boot restore storm defers should also
// defer for a short grace window here — otherwise the loop freezes for the first ~minute after wake.
S._lastSuspectedSleepAt = 0;
S._SLEEP_RESUME_GRACE_MS = Math.max(0, Number(process.env.CTM_SLEEP_RESUME_GRACE_MS) || 45000);
S._recentReadPoolBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_RECENT_SESSIONS_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_RECENT_SESSIONS_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});

// Batch fs.stat off the main loop for maintenance jobs (session-metadata-sync). Resolves to a
// Map<path, {exists,size,mtimeMs}> on success, or null when the pool is unavailable / times out
// so the caller can fall back to its on-main stat loop. Reuses the existing read-pool `statFiles`
// op (light — kept out of HEAVY_OPS). Injected into session-jobs via deps.statFilesOffThread.
S._maintenanceStatBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_MAINTENANCE_STAT_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_MAINTENANCE_STAT_COOLDOWN_MS) || 30000),
});

S._ghostReaperBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_GHOST_REAPER_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_GHOST_REAPER_COOLDOWN_MS) || 30000),
});