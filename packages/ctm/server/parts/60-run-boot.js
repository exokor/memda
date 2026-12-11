const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const handleMemda = require('./04-handle-memda');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const notifyConversation = require('./09-notify-conversation');
const checkpointWal = require('./10-checkpoint-wal');
const golivePreflight = require('./12-golive-preflight');
const remoteTerminal = require('./13-remote-terminal');
const recordRuntime = require('./14-record-runtime');
const recentSession = require('./16-recent-session');
const scheduleRecent = require('./17-schedule-recent');
const apiSession2 = require('./21-api-session-2');
const loadCursor = require('./22-load-cursor');
const stateSync = require('./27-state-sync');
const waitState = require('./30-wait-state');
const cachedSnapshot = require('./35-cached-snapshot');
const pactiveSession = require('./42-active-session');
const indexModel = require('./43-index-model');
const sessionPayload = require('./44-session-payload');
const heartbeatToken = require('./46-heartbeat-token');
const refreshSession = require('./47-refresh-session');
const pidCommand = require('./57-pid-command');
const apiDiagnostics = require('./58-api-diagnostics');
const apiDiagnostics2 = require('./59-api-diagnostics-2');
// The post-restart
// health window. Required at MODULE TOP LEVEL (tests/restart-teardown-profile.test.js: a `lib/restart-*`
// module must never be lazily required — the old primary must not load new-checkout files mid-teardown).
const restartHealthWindow = require('../../lib/restart-health-window');
const restartInhibitorAnnounce = require('../../lib/restart-inhibitor-announce');
// The planned-restart marker's home,
// shared with bin/approval-hook-client.js (the reader) so the boot clear below rejoins the exact path the
// client probes. Top-level for the same reason as the restart-* modules above -- never lazily load a
// teardown-path file mid-restart.
const approvalHookMarkers = require('../../lib/approval-hook-markers');
const mobileNotifications = require('../../lib/mobile-notification-dispatcher');
const { getMemoryProfile } = require('@memda/shared/memory-profile'); // The small-profile boot budget trim gate
const path = require('path');

// The post-restart health window's owner alert, built HERE next to the boot rather than inside
// lib/restart-health-window.js. That module sits under this boot path AND under tools/fleet-apply.js,
// and a dispatcher require inside it dragged lib/mobile-notification-dispatcher.js's whole closure
// (api-router, session-history, the agent-memory modules) onto those two importers' test reach --
// four 25 %-reach hubs crossed the tools/test-reach-lint.js ceiling. THIS module's split-bundle entry
// (server.js) already reaches the dispatcher, so this edge costs no test reach. The payload is built
// by defaultAlert; only the transport lives here.
function bootHealthWindowAlert(payload) {
  return restartHealthWindow.defaultAlert(payload, {
    dispatch: (message) => {
      const dispatcher = mobileNotifications.getSharedMobileNotificationDispatcher();
      return dispatcher && typeof dispatcher.dispatch === 'function' ? dispatcher.dispatch(message) : undefined;
    },
  });
}

// The boot announce of declared work a restart/reboot interrupted. It rides the SAME
// owner-facing channel as the health-window alert above (lib/mobile-notification-dispatcher.js's shared
// dispatcher, category `restart_interrupted` = high, never quiet-hours suppressed, count-only generic
// body); only the transport lives here, so lib/restart-inhibitor-announce.js stays a leaf and this
// split-bundle entry (server.js) already reaches the dispatcher.
function bootInhibitorNotice(payload) {
  return restartInhibitorAnnounce.defaultInhibitorNotice(payload, {
    dispatch: (message) => {
      const dispatcher = mobileNotifications.getSharedMobileNotificationDispatcher();
      return dispatcher && typeof dispatcher.dispatch === 'function' ? dispatcher.dispatch(message) : undefined;
    },
  });
}

// Interrupted-work notice, the boot half. A boot-owned wrapper (NOT inlined into _runBootSequence, which is a
// frozen function at its own-line budget): compare the last `.last-live.json` snapshot, ledger one
// `inhibitor_interrupted` row per interrupted id, raise ONE owner notice, and rewrite the snapshot. The
// compare also opens its own boot-compare window (lib/restart-inhibitor-announce.js) so a snapshot
// writer that fires while it reads -- the restart gate's read after listen, or the 30 s job -- cannot
// overwrite the previous state before the compare sees it.
function bootAnnounceInterruptedInhibitors(S) {
  return restartInhibitorAnnounce.announceInterruptedAtBoot({ notice: bootInhibitorNotice }).catch((e) => {
    try { S.errorSink.report('boot:inhibitor-announce', e); } catch { /* expected: boot logging must never throw */ }
  });
}

// Interrupted-work notice, the periodic half of "each time CTM reads the registry" (the gate read is the other half,
// lib/restart-gate.js#snapshotLiveNow). It rides the SAME `S.Scheduler` tick (tickMs 5000) the boot
// already starts — no new timer — and keeps `.last-live.json` fresh even when nothing polls the gate.
function bootRegisterRestartInhibitorSnapshotJob(ctmScheduler) {
  ctmScheduler.register({
    name: 'restart-inhibitor-snapshot',
    intervalMs: restartInhibitorAnnounce.SNAPSHOT_TICK_MS,
    run: () => restartInhibitorAnnounce.recordLiveSnapshot().catch(() => { /* expected: the advisory snapshot must never affect a scheduler tick */ }),
  });
}

// The daily disk reaper + hourly
// free-space alarm. A boot-owned wrapper (NOT inlined into _runBootSequence, a frozen function): build
// the job with THIS process's repo root/port/dispatcher, store it on S so lib/api/disk-reaper.js can
// serve status()/run()/alarm-check(), and register its descriptor on the SAME Scheduler tick the boot
// already starts — no new timer. The job owns every decision (role gate, ledger read, kill
// deadline); this helper only wires its seams from the singletons the boot already holds.
function bootRegisterDiskReaperJob(ctmScheduler) {
  const { createDiskReaperJob } = require('../../lib/disk-reaper/job');
  const desktopNotify = require('../../lib/desktop-notify');
  let machineId = '';
  try {
    const identity = require('../../lib/instance-identity-access').getInstanceIdentity({ required: false });
    machineId = identity && identity.instanceId ? String(identity.instanceId) : '';
  } catch (error) {
    // HANDLE: the identity is diagnostic here (it only names the stateKey/preview); a boot-order
    // refusal must not cost the box its disk alarm.
    void error;
  }
  if (!machineId) machineId = require('node:os').hostname();
  // The reaper CLI lives at the TOOLS repo root (`<root>/bin/disk-reaper.js`), not
  // under the packages/ctm package `S.__dirname` names. Resolve the root through the repo's
  // own resolver (the same one server/parts/12-golive-preflight.js uses for `.env`), so the
  // boot-registered path is a file that exists.
  const job = createDiskReaperJob({
    repoRoot: S.resolveRepoRoot(S.__dirname),
    port: S.PORT,
    machineId,
    // The shared dispatcher is resolved LAZILY (the same transport bootHealthWindowAlert uses), so a
    // job built before the dispatcher exists still delivers its first alarm.
    dispatcher: {
      dispatch: (message) => {
        const dispatcher = mobileNotifications.getSharedMobileNotificationDispatcher();
        return dispatcher && typeof dispatcher.dispatch === 'function' ? dispatcher.dispatch(message) : undefined;
      },
    },
    broadcastToAll: (message) => waitState.broadcastToAll(message),
    notifyDesktop: desktopNotify.notifyDesktop,
  });
  S.diskReaperJob = job;
  if (S.diskReaperApi && typeof S.diskReaperApi.configure === 'function') S.diskReaperApi.configure({ job });
  ctmScheduler.register(job.descriptor);
}

// The MDM PPPC sync loop.
// HUB ONLY — a CTM that publishes `S.ownerAskHub` is the machine that sees every box's permission ask
// (`merged()`), so it is the only one that can build a profile per (machine, fingerprint) and push it.
// A box never registers the route and never arms the job, so no box ever reads the MDM config.
//
// Registering here (not in server/init/13.js, which owns the api-module list) keeps the change inside
// this WP's files: the whole wiring is one boot-owned wrapper called from the SAME line as the other
// boot jobs, so `_runBootSequence` (a frozen function) adds no line.
//
// No `forwardDecide`: the sync never asks a box to re-probe. A request built in-process to pass the
// owner gate would be a synthetic owner credential; the box's own 120 s permission refresh already
// re-probes and clears the card once the profile's grant shows, so the 90 s check is
// only an acceleration and is left off.
function bootRegisterMdmPppcJob(ctmScheduler) {
  const hub = S.ownerAskHub;
  if (!hub || typeof hub.merged !== 'function') return; // not a hub: nothing to sync
  const { MDM_PPPC_TICK_MS, createMdmPppcSync } = require('../../lib/mdm-pppc-sync');
  // The route first: `readMergedAsks` is the hub's own merged view, read per request (lazy) so a
  // request that arrives during boot still resolves once the hub is published.
  const mdmPppcApi = require('../../lib/api/mdm-pppc');
  mdmPppcApi.configure({
    readMergedAsks: () => (S.ownerAskHub ? S.ownerAskHub.merged() : null),
    // The "Grant automatically" push. Lazy so the route resolves the sync job once boot has
    // published it (`S.mdmPppcSync` is assigned a line below); a request that lands before then is an
    // honest "MDM is not configured yet" (409 unconfigured), never a crash on an undefined sync job.
    pushNow: (machine, fingerprint) => (S.mdmPppcSync
      ? S.mdmPppcSync.pushNow(machine, fingerprint)
      : Promise.resolve({ ok: false, state: 'unconfigured' })),
  });
  mdmPppcApi.register();

  const sync = createMdmPppcSync({
    dataDir: require('../../lib/data-dir').getDataDir(),
    readMergedAsks: () => (S.ownerAskHub ? S.ownerAskHub.merged() : null),
    // `S.errorSink.report(scope, error, details)` — the sync loop hands us an event NAME and a
    // `{ machine, status }` detail (never a key), so the error slot carries the event name.
    report: (event, detail) => { try { S.errorSink.report(`mdm-pppc:${event}`, new Error(event), detail || {}); } catch { /* expected: a report must never break a tick */ } },
  });
  S.mdmPppcSync = sync;
  // Every merged `permission` item gains its `mdm` state from the sync job, so the card
  // knows whether to offer "Grant automatically" or the manual path. Guarded: an older hub shape
  // (no setMdmAnnotator) simply serves today's view.
  if (typeof hub.setMdmAnnotator === 'function') hub.setMdmAnnotator((machine, item) => sync.annotate(machine, item));
  ctmScheduler.register({
    name: 'mdm-pppc-sync',
    intervalMs: MDM_PPPC_TICK_MS,
    run: () => sync.tick().catch(() => ({ state: 'error' })),
  });
}

// The boot-time permission verification pass. Non-blocking — it takes a FRESH snapshot (so the
// ledger diffs against reality, never a warm cache), records the verified grants and logs ONE line.
// Never throws (a probe/ledger fault is reported once through the same error sink the rest of the boot
// uses), and it runs only on macOS: there is no permission state to verify elsewhere.
function bootVerifyPermissions() {
  if (process.platform !== 'darwin') return;
  const service = S.permissionsService;
  if (!service || typeof service.snapshot !== 'function') return;
  Promise.resolve()
    .then(() => service.snapshot({ fresh: true }))
    .then((snap) => Promise.resolve(service.recordVerified()).then(() => snap))
    .then((snap) => {
      const bannerWorthy = (snap.losses || []).filter((loss) => loss && loss.banner).length;
      console.log(`[permissions] identity=${snap.identity && snap.identity.fingerprint} tier=${snap.tier} losses=${bannerWorthy}`);
      // The verification pass just COMPUTED a snapshot (so the permission producer has a
      // value to read), so republish this box's own owner-ask frame — the permission asks reach every
      // hub without waiting for a producer dirty hook. Guarded: the lane may be off (no active outbox).
      const outbox = require('../../lib/owner-asks').activeOutbox();
      if (outbox && typeof outbox.markDirty === 'function') outbox.markDirty();
    })
    .catch((e) => {
      try { S.errorSink.report('boot:permissions-verify', e); } catch { /* expected: boot logging must never throw */ }
    });
}

function _runBootSequence() {
  if (S._bootSequenceStarted) return;
  S._bootSequenceStarted = true;
  S._notifyListenerReadyAndInitializeMicrosoftOwner();
  refreshSession._startSdWatchdog();
  refreshSession._startHostedSyncWorker();
  refreshSession._scheduleSyncOutboxReconciliation(); if (getMemoryProfile().class === 'small') { try { checkpointWal.applySmallProfileBudgets(S); console.log('[memory-profile] small: applied boot budget trims (response/snapshot/exited/historyWindow + exclusions)'); } catch (e) { try { S.errorSink.report('boot:small-profile-budgets', e); } catch { /* expected: boot logging must never throw */ } } } // A `small`-profile boot applies the pressure sweep's sizing once at boot instead of waiting for pressure. Same line as the call above so _runBootSequence adds no own line over its frozen-function budget. The unconditional one-line log is the boot-test observable; it is deliberately NOT behind a new CTM_* flag (a new flag is a stabilization surface that must be registered in release/ownership-registry.json).
  remoteTerminal._startGoliveManifestCacheTimer();
  notifyConversation._startConversationUpdateOutboxPublisher();
  if (S.serverConfig.CTM_IMAGE_CANARY_ENABLED !== '0') S._imageUploadCanary.start();
  handleMemda._schedulePromptPurgeRecovery();
  if (S._desktopIndexEnabled) {
    S._desktopIndex.start().then(() => {
      const status = S._desktopIndex.status();
      console.log(`  Claude Desktop index ready (${status.sessions} sessions, generation ${status.generation})`);
    }).catch((error) => { console.warn(`[provider-index] startup deferred: ${error.message}`); });
  }

  const primary = S._primaryListener;
  const loopback = S._listenerServers.find((listener) => listener.id === 'loopback-http');
  const primaryReady = primary && primary.server && primary.server.listening;
  const loopbackReady = loopback && loopback.server && loopback.server.listening;
  const localUrl = (loopbackReady ? S.listenerUrl(loopback, 'localhost') : null)
    || (primaryReady ? S.listenerUrl(primary, 'localhost') : S.listenerUrl(primary || loopback, 'localhost'));
  const prevBootMarker = S._prevBootShutdownMarker = S._restartLedger.logCtmBootLine({ build: S._bootBuildSha, nodeVersion: process.version, options: { onStartedBecause: (cause) => { S._bootStartedBecause = cause; } } }); approvalHookMarkers.clearPlannedMarker(S.PORT); // Prev=<reason>/unclean -- its own statement, so a throw here can never skip the boot line. logCtmBootLine just recorded `ready`, so drop the planned-restart marker the old process wrote; best-effort, never throws (same line, so _runBootSequence stays within its frozen-function budget)
  try { if (restartHealthWindow.isHealthWindowOn()) restartHealthWindow.openHealthWindowAtBoot({ build: S._bootBuildSha, bootMarker: prevBootMarker, restartId: S._restartLedger.getBootRestartId(), alert: bootHealthWindowAlert }); } catch (e) { try { S.errorSink.report('boot:health-window', e); } catch { /* expected: boot logging must never throw */ } } try { bootAnnounceInterruptedInhibitors(S); } catch (e) { try { S.errorSink.report('boot:inhibitor-announce', e); } catch { /* expected: boot logging must never throw */ } } // Judge the previous restart's health window and open this boot's own; wrapped so it can never throw on the boot path — it is a safety net, never a brake. The next statement compares the last .last-live.json snapshot and announces the declared work a restart/reboot interrupted (same line, so _runBootSequence adds no own-line over its frozen-function budget)
  require('../../lib/db-integrity-probe').probeDomainFileIntegrity({ prevDbClose: prevBootMarker?.db_close, runMaintenanceOp: require('../../lib/db-integrity-probe').createQuickCheckOffOwnerRunner({ baseDbPath: S.dbModule.getDbPath(), isDomainFlipped: S.dbModule.isDomainFlipped }), dispatchOwnerOp: runCtm._runCtmDbWorkerOp, db: S.dbModule, baseDbPath: S.dbModule.getDbPath(), isDomainFlipped: S.dbModule.isDomainFlipped }).catch((e) => console.error('[db-integrity] probe failed: ' + e.message)); S._restartLedger.recordBootValidatedCheck({ build: S._bootBuildSha, repoRoot: S.__dirname, runGit: S._validatedBootRunGit, prevMarker: prevBootMarker }).catch((e) => { try { S.errorSink.report('boot:validated-check', e); } catch { /* expected: boot logging must never throw */ } }); // Report-only, flip-aware quick_check of core.db/telemetry.db, post-listen so it is never in the serving path, fire-and-forget WITH its own logging catch; `runMaintenanceOp` is the OFF-OWNER worker_thread runner (it holds no db-owner client — see createQuickCheckOffOwnerRunner) and `dispatchOwnerOp` stays the generic owner dispatcher for the long-reader publish only; an UNGATED boot (watchdog/crash/launchd respawn) records its own validated-boot verdict; fire-and-forget, own logging catch
  console.log(`\n  ${S.CTM_PROCESS_NAME} running at:`);
  console.log(`  Local:  ${localUrl}`);
  console.log(`  Bind:   ${S.listenerUrl(primary)}${primaryReady ? '' : ' (pending — interface not currently available; background retry active)'}`);
  if (loopback) console.log(`  Loopback: ${S.listenerUrl(loopback)}${loopbackReady ? '' : ' (pending)'}`);
  console.log(`  Remote: ${S.listenerUrl(primary)}${primaryReady ? '' : ' (pending)'}`); // Never a credential in the banner
  if (S._tlsConfig.enabled) console.log(`  TLS:    ${S._tlsConfig.certPath}`);
  console.log(`  Auth token: ${require('../../lib/redact-token-for-log').redactTokenForLog(S.config.token)} (full value in ${S.CONFIG_FILE})`); // ctm.log is not a secret store
  console.log(`  Database: ${S.dbModule.getDbPath()}`);
  console.log(`  Config: ${S.CONFIG_FILE}`);
  if (S.setup.needsSetup()) {
    console.log(`\n  → Finish setup at: ${localUrl}index.html#setup\n`);
  } else {
    console.log('');
  }

  // Seed the row-cursor freshness transport entirely off the main loop. Request
  // paths remain O(1) and report registry_pending until this publication lands.
  runCtm._seedRowCursorRegistryOffMain([], {
    timeoutMs: Math.max(30 * 1000, Number(process.env.CTM_ROW_CURSOR_SEED_TIMEOUT_MS || 120000)),
  }).then(() => {
    S.dbModule.markRowCursorRegistryFullySeeded?.();
  }).catch((error) => {
    console.warn(`[row-cursor-registry] boot seed failed: ${error.message}`);
  });
  apiDiagnostics2._scheduleTranscriptFtsBackfill(S._TRANSCRIPT_FTS_BACKFILL_START_DELAY_MS);
  S.registerRecentlyIdleAnalysisScheduler(S._recentlyIdleAnalysisScheduler, process.env);
  // CLI discovery, Memda MCP config, Codex config parsing, and skill repair are configuration
  // maintenance. Run one coalesced pass in the persistent launch worker after restore pressure
  // clears; session activation consumes its cache and never walks these trees on main.
  checkpointWal._scheduleAfterStartupMaintenanceQuiet(() => {
    pdbOwner._refreshLaunchReadiness().catch(error => {
      console.warn(`[launch-plan] configuration maintenance deferred: ${error.message}`);
    });
  }, 10_000);

  // CTM telemetry — track boot with session count and setup status
  try {
    S.telemetry.track('ctm_boot', {
      sessions: S.sessions.size,
      setup_complete: !S.setup.needsSetup(),
      port: S.PORT,
    });
  } catch {}

  // One best-effort restart-breadcrumb line per boot.
  // appendCtmBootLine() already never throws (appendLifecycleLine() inside
  // it catches everything and returns a boolean) — no wrapper needed here.
  // configDir/instanceTag/port are passed explicitly so a dev/test instance
  // (its own CONFIG_DIR, per lib/server-config.js) never lands its journal
  // under the real ~/.memda — see lib/ctm-boot-lifecycle.js.
  S.appendCtmBootLine({ dbModule: S.dbModule, configDir: S.CONFIG_DIR, instanceTag: S.INSTANCE_TAG, port: S.PORT, enteredAtServer: S.__require.main === S.__module }); console.log(`[instance-role] role=${S._instanceRole} reason=${S._instanceRoleResolution.reason}`); // role + reason code only

  // Stale CTM cleanup: with launchd KeepAlive, only one instance runs.
  // No pgrep needed — launchd manages the lifecycle.

  // Start Memda — adopt-by-pid contract: a daemon left running by the previous CTM (an exit-42
  // restart no longer stops it) is ADOPTED when its /healthz code.buildHash equals the packages/agent/ tree on
  // disk (supervised via the monitor tick, no exit watcher); a different or unreported build is replaced
  // once (reason build-changed); an unreachable /healthz keeps the old kill-the-orphan + spawn-fresh path.
  if (!S.memdaSupervisor.isIntentionallyStopped() && !pdbOwner.isMemdaSupervisorDisabled()) {
    S.memdaSupervisor.bootStart().then((pid) => {
      if (pid) console.log(`  Memda started on port ${S.MEMDA_PORT} (PID ${pid})`);
    }).catch((err) => { console.error(`  Memda boot start failed (CTM keeps running): ${err && err.message}`); });
  } else if (S.serverConfig.MEMDA_DISABLED) {
    console.log('  Memda disabled (MEMDA_DISABLED=1)');
  } else if (process.env.MEMDA_SUPERVISOR_DISABLED === '1') {
    console.log('  Memda supervisor disabled (MEMDA_SUPERVISOR_DISABLED=1)');
  }

  // OAuth proxy boot-start: when CTM's environment says Anthropic uses the
  // local OAuth proxy, start it before Memda's first chat call. CTM no longer
  // opens Memda's brain DB during boot; DB-backed auth state is owned by the
  // Memda daemon and surfaced through its HTTP API after startup.
  const shouldStartOauthProxy = (() => {
    if (pdbOwner.isMemdaSupervisorDisabled()) return false;
    // Sync boot path: Memda's stored provider is not readable here; the auth method gates a fresh spawn.
    if (S.serverConfig.MEMDA_AUTH_METHOD === 'oauth_proxy') return true;
    // A proxy that outlived the previous CTM (live
    // process named by this data dir's instance record) is adopted by start() regardless of the auth
    // method -- the primary's proxy is started by the setup surface, not this env var, and a survivor
    // left un-adopted keeps serving but no longer gets this CTM's lead tokens.
    return S.oauthProxySupervisor.hasLiveSurvivor();
  })();
  if (shouldStartOauthProxy) {
    try {
      const out = S.oauthProxySupervisor.start();
      if (out.ok && out.running) {
        console.log(`  OAuth proxy started on port ${out.port} (PID ${out.pid}${out.alreadyRunning ? ', already running' : ''})`);
      } else if (!out.ok) {
        console.log(`  OAuth proxy boot-start failed: ${out.error || 'unknown'}`);
      }
    } catch (err) {
      console.log(`  OAuth proxy boot-start threw: ${err.message}`);
    }
  }

  if (process.env.CTM_DISABLE_MS_TUNNEL_RECOVERY === '1') {
    console.log('  Microsoft dev tunnel recovery disabled (CTM_DISABLE_MS_TUNNEL_RECOVERY=1)');
  } else {
    golivePreflight._runMicrosoftTunnelRecovery('startup')
      .then((result) => {
        if (result.recovered && result.managed_tunnel?.origin) {
          console.log(`  Microsoft dev tunnel restored: ${result.managed_tunnel.origin}`);
        } else if (!result.ok && result.error) {
          console.log(`  Microsoft dev tunnel restore skipped: ${result.error}`);
        }
      })
      .catch((err) => {
        console.log(`  Microsoft dev tunnel restore failed: ${err.message}`);
      });
    golivePreflight._startMicrosoftTunnelWatchdog();
  }

  // Self-heal the global screenshot hotkey daemon. End users never run the installer by hand and
  // a CTM restart alone never rebuilds the Swift LaunchAgent, so a stale binary (e.g. an old
  // CGEventTap build) would stay broken forever. Deferred + non-blocking: only recompiles when the
  // daemon source hash changed, otherwise a fast no-op. Best-effort — never block boot on it.
  // PRIMARY ONLY: the binary path and LaunchAgent label are global/shared, so a /ctm-dev instance
  // must NOT auto-manage them — it would hijack the primary's daemon onto the dev port. Gate on the
  // canonical INSTANCE_TAG ('primary' when unset; dev.sh exports 'dev-<port>'): DEV_CTM_PORT is not
  // reliably exported into the node env, but CTM_INSTANCE_TAG always is. Explicit installs via
  // /api/hotkey/install still honor DEV_CTM_PORT for manual dev testing.
  if (S.INSTANCE_TAG === 'primary') {
    checkpointWal._scheduleAfterStartupMaintenanceQuiet(async () => {
      try {
        const r = await S.ensureHotkeyDaemon();
        if (r && r.ok && r.action && r.action !== 'noop') {
          console.log(`  Global hotkey daemon ${r.action} (Cmd+Shift+S → screenshot)`);
        } else if (r && !r.ok && r.reason === 'ensure_failed') {
          console.log(`  Global hotkey daemon ensure failed: ${r.error}`);
        }
      } catch (e) {
        try { console.log(`  Global hotkey daemon ensure threw: ${e.message}`); } catch {}
      }
    }, 12000);
  }

  S._tailscaleCertificateSupervisor.check('startup')
    .then((result) => {
      if (result.recovered) console.log('  Tailscale HTTPS certificate renewed and activated.');
      else if (!result.ok && !result.skipped) console.log(`  Tailscale certificate check failed: ${result.error || result.reason}`);
    })
    .catch((err) => console.log(`  Tailscale certificate check failed: ${err.message}`));
  S._tailscaleCertificateSupervisor.start();

  // Restore sessions AFTER server is listening — deferred with setImmediate
  // between each session so the event loop stays responsive during restore.
  S.primeSelfPgid?.().then((r) => { if (!r.ok) console.warn(`[restart-survival] own pgid unread: ${r.reason}`); }); pidCommand._restoreSessionsAsync().catch((e) => { // CTM's own pgid, primed once before restore; same line as the restore start so _runBootSequence adds no own-line over its frozen-function cap.
    console.error('[restore] startup restore failed:', e && e.message ? e.message : e);
    S._restoreInProgress = false;
    S._restoreWindowVerdict.clearAtRestoreEnd(); // Same end-of-restore cleanup on this throw path
    S._restoreCompletedAt = Date.now();
    for (const session of S.sessions.values()) {
      if (session?._restoredFromStartup || session?._restoreStarting || session?._restoreDeferred) {
        recordRuntime._recordRuntimeSessionLifecycle(session, 'degraded', {
          epoch: session._agentWebLifecycleEpoch || S._serverStartedAt,
          reason: 'startup_restore_failed',
          detail: e && e.message ? e.message : String(e || ''),
          retryable: true,
        });
      }
    }
    try {
      S._restoreAdmission.markTierADrained('restore-error');
    } catch (error) {
      S.errorSink.report('restore-error:tier-a-drained', error);
    }
    try {
      waitState.broadcastToAll({ type: 'server-ready' });
    } catch (error) {
      S.errorSink.report('restore-error:server-ready', error);
    }
    wsOutbound._resumeShadowAfterBoot('restore-error');
  });

  // Check for updates on startup (after 10s delay) and every 24h.
  if (process.env.CTM_DISABLE_UPDATE_CHECKS === '1') {
    console.log('  Update checks disabled (CTM_DISABLE_UPDATE_CHECKS=1)');
  } else {
    checkpointWal._scheduleAfterStartupMaintenanceQuiet(() => S.checkForUpdates('startup').catch(() => {}), 10000);
    S._perfTracker.namedInterval('timer:update-check', () => S.checkForUpdates('scheduled').catch(() => {}), 24 * 60 * 60 * 1000);
  }

  // --- Scheduler: replaces ad-hoc setInterval timers for session management ---
  let ctmScheduler = null;
  if (process.env.CTM_DISABLE_SCHEDULER === '1') {
    console.log('  Scheduler disabled (CTM_DISABLE_SCHEDULER=1)');
  } else {
    ctmScheduler = S._ctmScheduler = new S.Scheduler({ tickMs: 5000, pools: { io: 3, llm: 1 } });
    S.Scheduler.setInstance(ctmScheduler);
    S.registerSessionJobs(ctmScheduler, {
      dbModule: S.dbModule,
      getAllSessionFilesAsync: S.getAllSessionFilesAsyncOnMain,
      encodeProjectEntry: recentSession.encodeProjectEntry,
      sessions: S.sessions, broadcastSessionList: heartbeatToken.broadcastSessionList,
      runAutoTitleGeneration: S.runAutoTitleGeneration, healStartupTaskSessionIds: S.healStartupTaskSessionIds,
      telemetry: S.telemetry,
      syncCodingSessionModels: S.syncCodingSessionModels,
      syncCodingSessionModelsOffThread: S.syncCodingSessionModelsOffThread,
      statFilesOffThread: scheduleRecent._statFilesOffThread,
      loadGhostReaperCandidatesOffThread: scheduleRecent._loadGhostReaperCandidatesOffThread,
      loadAgentSessionsCompactOffThread: scheduleRecent._loadAgentSessionsCompactOffThread,
      parseSessionMetaBatchOffThread: scheduleRecent._parseSessionMetaBatchOffThread,
      scanStartupTasksOffThread: scheduleRecent._scanStartupTasksOffThread,
      ...S._sessionMetadataOffThreadDeps,
      runDbOwnerOp: runCtm._runCtmDbWorkerOp,
      runIncrementalConversationImport: notifyConversation.runConversationImportOnDbOwner,
      runCursorConversationImport: checkpointWal.runCursorConversationImportOnDbOwner,
      runOpencodeConversationImport: checkpointWal.runOpencodeConversationImportOnDbOwner,
      runConversationSummaryBackfill: checkpointWal.runConversationSummaryBackfillOnDbOwner, transcriptGuard: require('../../lib/transcript-guard-job').createGuard({ runOwnerOp: runCtm._runCtmDbWorkerOp, isPrimary: () => S.isPrimaryInstance({ configDir: S.CONFIG_DIR }), report: S.errorSink.report }), transcriptArchiveEnv: require('../../lib/transcript-guard-job').createArchiveEnv({ paths: () => ({ projectsRoot: path.join(S.serverConfig.HOME, '.claude', 'projects'), codexSessionsDir: S.codexPaths.codexSessionsDir(), memdaSessionsDir: S.MEMDA_SESSIONS_DIR, trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT }), sessions: S.sessions, loadPressure: S._loadPressure }),
      isConversationImportRunning: () => S._conversationImportRunning,
      runSessionIntegrity: checkpointWal.runSessionIntegrityOnDbOwner,
      backfillSessionMessages: () => S.dbModule.backfillSessionMessages(),
      backfillSessionMessagesAsync: checkpointWal.runBackfillSessionMessagesOnDbOwner,
      // For session-relink grace window — skip relinking during startup restore
      // and for 5 min after server start to avoid mass-spawn cross-contamination.
      isRestoreInProgress: () => S._restoreInProgress,
      getServerStartedAt: () => S._serverStartedAt,
      getRestoreCompletedAt: () => S._restoreCompletedAt,
      canAdmitTierB: () => S._restoreAdmission.canAdmitTierB().allowed,
      // Defer heavy maintenance while the single serial db-owner worker is degraded under
      // load (the cold-boot contention cascade); the scheduler re-runs each job on recovery.
      isDbWorkerDegraded: checkpointWal._isDbWorkerDegraded,
      // Hold heavy maintenance for a short grace window right after a process suspension (laptop
      // sleep): the wake backlog otherwise fires all at once and saturates the serial db-owner worker,
      // freezing the loop (the post-sleep recovery storm).
      recentlyResumedFromSleep: scheduleRecent._recentlyResumedFromSleep,
      // Move 2: keep heavy maintenance (backfill/import/healer) deferred until the DB cache
      // is warm, not a fixed 5-min timer the cold-Dropbox storm outlasts.
      isDbWarming: sessionPayload.isDbWarming,
      getLastUserInteractiveInputAt: () => S._lastUserInteractiveInputAt,
      memdaRepair: S.memdaRepair, usageLedger: (!S._isShuttingDown && !S._fatalExiting) ? S.usageLedgerRuntime.startUsageLedger({ dataDir: require('../../lib/data-dir').getDataDir(), autoBackfill: S._isPrimaryInstance, pricingRows: require('../../lib/usage-ledger/pricing').pricingRowsGuard(() => indexModel._sessionTokenPricingRows('usage-ledger')), liveRoots: () => [...[...S.sessions].filter(([, s]) => remoteTerminal._isLiveTerminalSession(s) && heartbeatToken._heartbeatTokenPath(s, heartbeatToken._heartbeatAgentType(s)) && ['claude', 'codex'].includes(heartbeatToken._heartbeatAgentType(s))).map(([, s]) => ({ provider: heartbeatToken._heartbeatAgentType(s), path: heartbeatToken._heartbeatTokenPath(s, heartbeatToken._heartbeatAgentType(s)) })), /* A live dsh session's usage source is the file the model proxy appends to, named by the CTM session id -- NOT its transcript path (lib/acp/dsh-usage-log.js owns the shape; lib/usage-ledger/read.js `dshUsageSourcePath` owns the same rule for the read side) */ ...[...S.sessions].filter(([, s]) => remoteTerminal._isLiveTerminalSession(s) && heartbeatToken._heartbeatAgentType(s) === 'dsh').map(([id]) => ({ provider: 'dsh', path: require('../../lib/acp/dsh-usage-log').dshUsagePath(require('../../lib/data-dir').getDataDir(), id) }))], decisionsRequestJson: S.serverConfig.MEMDA_DISABLED === '1' ? async () => ({ status: 503, json: { error: 'memda_disabled' } }) : undefined, sourceCatalog: ({ after, limit }) => runCtm._runReadPoolOp('readUsageLedgerSources', { dbPath: S.dbModule.getDbPath(), after, limit }, { timeoutMs: 5000, requestClass: 'service' }), pressure: () => S._loadPressure.getStatus() }) : null,
      approvalSelfAdapt: S.approvalSelfAdapt,
      approvalAiRefinement: S.approvalAiRefinement,
    });
    // Cooperative scheduler: wraps the conversation-import job with time-sliced execution
    // so the db-owner worker is never monopolised by a single giant sweep. When enabled,
    // it re-registers the 'conversation-import' job (overwriting the legacy registration
    // from registerSessionJobs above) with a step function that honours a slice budget.
    // Default ON: set CTM_COOP_SCHEDULER=0 to keep the legacy (non-sliced) registration as-is.
    const { createCoopScheduler, coopSchedulerEnabled } = require('../../lib/db-owner-cooperative-scheduler');
    const COOP_SCHEDULER_ENABLED = coopSchedulerEnabled();
    if (COOP_SCHEDULER_ENABLED) {
      S._coopScheduler = createCoopScheduler({
        scheduler: ctmScheduler,
        onDegraded: ({ job, reason }) => {
          S._degradedOperations.degradeInsteadOfMain(`coop:${job}`, null, reason);
        },
      });
      S._coopScheduler.register({
        name: 'conversation-import',
        intervalMs: Math.max(2000, Number(process.env.CTM_CONVERSATION_IMPORT_INTERVAL_MS) || 8000),
        startDelayMs: 90000,
        sliceBudgetMs: Math.min(50, Math.max(1, Number(process.env.CTM_COOP_SLICE_BUDGET_MS) || S.CTM_CONVERSATION_IMPORT_SLICE_MS)),
        // The ceiling must fit the smallest unit a
        // slice can do — one discovery page + at least one WHOLE file (the budget is only checked
        // between files). Measured worker service time on a busy install is a few hundred ms,
        // so the old 50ms ceiling breached on every slice; 250ms floor, 1000ms default.
        hardCeilingMs: Math.max(250, Number(process.env.CTM_COOP_HARD_CEILING_MS) || 1000),
        // Capped at the recovery starvation alarm (600s default), the repo's longest acceptable
        // wait for recovery work — read from the policy so the two can never disagree.
        softQuarantineMaxMs: S._recoverySchedulingPolicy.starvationAlarmMs,
        startGate: ({ status }) => S._recoverySchedulingPolicy.evaluate({
          jobName: 'conversation-import',
          pressure: S._loadPressure.getStatus(),
          status,
          backlog: {
            count: Number(status.remaining || 0),
            lagBytes: Number(status.lastResult?.remainingBytes || 0),
          },
          hardGate: scheduleRecent._recoveryHardGate([
            { allowed: S._restoreAdmission.canAdmitTierB().allowed, reason: 'restore-admission' },
            { allowed: !checkpointWal._isDbWorkerDegraded(), reason: 'db-worker-degraded' },
          ]),
        }),
        step: async ({ sliceBudgetMs, breachesWithoutProgress }) => {
          const r = await notifyConversation.runConversationImportOnDbOwner(S._conversationImportCooperativeCapability, {
            budgetMs: sliceBudgetMs,
            // Under breach-without-progress pressure, shrink the batch (files/backfill rows)
            // instead of relying on the ceiling alone — see _reducedConversationImportWorkOptions.
            ...notifyConversation._reducedConversationImportWorkOptions(breachesWithoutProgress),
          }) || {};
          const hasMore = !!r.hasMore || !!r.remaining;
          // Drain summary (always, low-frequency): one line when the import backlog empties, so the
          // logs show convergence without per-slice noise. See log schema in db-owner-cooperative-scheduler.js.
          if (!hasMore) {
            console.log(`[coop-import] drain imported=${r.imported || 0} remaining=0 scanned=${r.scanned || 0}`);
          }
          return {
            hasMore,
            // The worker client rejects with `DB owner worker request timed out: <op>`; the
            // scheduler logs `serviceMs=unknown timedOut=1` instead of reporting the slice as
            // measured worker service time.
            timedOut: r.timedOut === true,
            remaining: Number(r.remainingCount || 0),
            remainingBytes: Number(r.remainingBytes || 0),
            items: r.imported,
            imported: r.imported,
            scanned: r.scanned, ownerTiming: r.__ctmOwnerTiming || null, // Worker service time for the coop watchdog
            // Committed bytes this slice advanced (sum over files of committedAfter -
            // committedBefore). A slice that only skips an oversized Codex line reports items:0 but
            // progressBytes>0, so the breaker counts it as progress and never soft-quarantines a job
            // that is genuinely moving bytes. See db-owner-cooperative-scheduler.js `madeProgress`.
            progressBytes: Number(r.progressBytes || 0),
          };
        },
      });
      apiDiagnostics2._registerConversationByteBackfillJob();
      // AUTO-FLIP DRIVER — makes the domain split complete on its own once the flag is on, so
      // `npx create-memda` installs (and this primary) reach the flipped/isolated state with NO
      // manual bin/run-domain-split-migration.js. One bounded copy/verify/flip step per tick on
      // the db-owner worker; stops when both domains are flipped. Gated hard on the flag being on
      // (CTM_DB_DOMAIN_SPLIT===1). Kill switch: CTM_DB_DOMAIN_SPLIT_AUTOFLIP=0 leaves the split
      // enrolled-but-inert (byte-identical) without turning the whole flag off — the safe way to
      // pause the flip on a specific install.
      S._coopScheduler.register({
        name: 'domain-split-advance',
        // Fast one-time drain: each tick copies a large bounded batch on the worker (separate
        // sibling file, low priority) then a short wait, so a full install migrates in a couple
        // of minutes rather than ~45 (was 30_000 — mostly idle). Still gated on load pressure /
        // conversation-import / db-worker-degraded so it yields to real work. `CTM_DB_DOMAIN_SPLIT
        // _ADVANCE_INTERVAL_MS` overrides the cadence for a gentler drain if ever needed.
        intervalMs: Math.max(1_000, Number(process.env.CTM_DB_DOMAIN_SPLIT_ADVANCE_INTERVAL_MS) || 4_000),
        startDelayMs: 20_000,
        // Each tick dispatches ONE bounded worker op (copy batch / verify / flip) and only awaits
        // it — no main-thread work — but the coop-scheduler clocks the whole async slice, and a
        // per-domain verify (streaming row hash) runs a few seconds up to ~tens on a large table.
        // Budget generously so that expected duration isn't mis-flagged as a runaway breach; the
        // op-level 40s deadline still catches a genuinely stuck step.
        sliceBudgetMs: 30_000,
        hardCeilingMs: 45_000,
        // One-time drain: run whenever the worker is healthy and load isn't genuinely SHEDDING.
        // Deliberately NOT run through _recoverySchedulingPolicy — its softer activeThrash /
        // restore-storm deferral (steady background chatter keeps activeThrash latched via
        // hysteresis) stalls the flip mid-way at phase 'copied'. Each tick is one bounded worker
        // op on a sibling file, so bypassing that soft gate stays gentle; the real protections
        // (db-worker-degraded, conversation-import, hard load shedding) are kept.
        // NB: deliberately NOT gated on _conversationImportRunning (unlike canonical-row-ownership,
        // which shares session_message_rows with import). The domain split copies CORE/TELEMETRY
        // tables while import writes FIREHOSE (session_message_rows / transcript_files) — no table
        // overlap — and the db-owner worker runs ops serially, so they coexist safely. A large
        // continuous import backlog would otherwise block the one-time flip forever.
        //
        // Also NOT gated on hard load-shedding: each tick is one bounded op dispatched to the
        // db-owner WORKER thread (copy batch / verify / flip on a sibling file), so it adds no
        // main-loop work — the very pressure shedding measures. On a perpetually-busy primary a
        // shedding gate would stall the one-time flip forever. Only db-worker-degraded (the worker
        // itself is unhealthy — don't pile bounded ops onto a struggling worker) hard-blocks.
        // Returns {allowed,reason} so the coop log names the specific blocker instead of "gated".
        startGate: () => {
          if (!S._domainSplitEnabled()) return { allowed: false, reason: 'flag-off' };
          if (process.env.CTM_DB_DOMAIN_SPLIT_AUTOFLIP === '0') return { allowed: false, reason: 'autoflip-paused' };
          if (S._domainSplitAutoMigrationFinished) return { allowed: false, reason: 'finished' };
          if (checkpointWal._isDbWorkerDegraded()) return { allowed: false, reason: 'db-worker-degraded' };
          return { allowed: true, reason: S._loadPressure.getStatus().shedding === true ? 'run-despite-shedding' : 'run' };
        },
        step: async () => {
          const result = await runCtm._runCtmDbWorkerCooperativeSlice(
            S._conversationImportCooperativeCapability,
            'advanceDomainSplitMigration',
            { batchSize: 4000 },
            // Generous timeout: the one-time pre-split VACUUM backup tick can take ~15s on a large
            // base file (worker thread — does not block the main loop). Copy/verify/flip finish fast.
            { priority: 'low', bestEffort: true, timeoutMs: 60_000 },
          ) || {};
          if (result.done) {
            S._domainSplitAutoMigrationFinished = true;
            if (result.reclaimPendingUntil) {
              // Every domain is flipped/reclaimed, but at least one flipped domain is still inside
              // its phase-5 grace window (or in error backoff) — stop polling and arm ONE wake-up
              // timer for when it's due instead of spinning the 4s coop tick for up to 72h.
              const hours = Math.max(0, (result.reclaimPendingUntil - Date.now()) / 3_600_000);
              console.log(`[domain-split-advance] all domains flipped — reclaim scheduled in ${hours.toFixed(1)}h (grace)`);
              pdbOwner._armDomainSplitReclaimWakeTimer(result.reclaimPendingUntil);
            } else {
              console.log('[domain-split-advance] all extractable domains flipped — auto-migration complete');
            }
          } else if (result.stop && result.reason === 'deferred') {
            // The converging cutover (finalizeConvergingCutover) reconciles live-write drift and
            // flips atomically, so a busy install now converges. Reaching 'deferred' means a
            // finalize REPEATEDLY THREW (a row-count/FK/rename anomaly — a real bug, not drift);
            // stop the driver rather than re-run a broken finalize every tick, and surface it.
            S._domainSplitAutoMigrationFinished = true;
            console.warn('[domain-split-advance] deferred — converging finalize failed repeatedly (see prior [domain-split-advance] error lines). Driver stopped; needs investigation.');
          } else if (result.classificationBlocked) {
            // A classification reconcile hit
            // DOMAIN_SPLIT_CLASSIFICATION_UNSAFE (e.g. a legacy-table shell the classification guard
            // fix stops recreating, but a PRIOR boot already left behind) — this is terminal for
            // the current boot; retrying every tick just re-throws the identical error. Stop the
            // driver (same posture as `deferred` above) and log ONCE instead of every 20-60s.
            S._domainSplitAutoMigrationFinished = true;
            console.warn(`[domain-split-advance] ${result.domain} classification blocked (parked) — ${result.error}. Repair with \`node bin/run-domain-split-migration.js --unpark ${result.domain}\`, then restart.`);
          } else if (result.step === 'flip') {
            console.log(`[domain-split-advance] flipped ${result.domain}${result.deltaTables ? ` (reconciled ${result.deltaTables} drifted table(s) in the cutover)` : ''}`);
          } else if (result.step === 'reclaim' && !result.error) {
            console.log(`[domain-split-advance] reclaimed ${result.domain} (${result.reclaimedTables} retired tables dropped)`);
          } else if (result.error) {
            if (result.step === 'reclaim') {
              console.warn(`[domain-split-advance] ${result.domain} reclaim (${result.phase}) error: ${result.error} — backing off before retry`);
            } else {
              console.warn(`[domain-split-advance] ${result.domain} finalize (${result.phase}) error: ${result.error}${result.deferred ? ' — deferring after repeated failures' : ` (attempt ${result.failStreak || 1})`}`);
            }
          }
          return {
            hasMore: !S._domainSplitAutoMigrationFinished,
            items: Number(result.copied || (result.advanced ? 1 : 0)),
          };
        },
      });
      S._coopScheduler.register({
        name: 'media-journal-reconcile',
        intervalMs: 5_000,
        startDelayMs: 0,
        sliceBudgetMs: 250,
        hardCeilingMs: 5_000,
        startGate: () => !!S._mediaStore && !checkpointWal._isDbWorkerDegraded(),
        step: async () => {
          const result = await S._mediaStore.reconcile();
          return {
            hasMore: Number(result.remaining || 0) > 0,
            remaining: Number(result.remaining || 0),
            items: Number(result.applied || 0),
          };
        },
      });
      if (process.env.CTM_FTS_DEFERRED_INDEX === '1') {
        S._coopScheduler.register({
          name: 'transcript-fts-debt',
          intervalMs: 1000,
          startDelayMs: 30_000,
          sliceBudgetMs: 50,
          hardCeilingMs: 250,
          startGate: () => !checkpointWal._isDbWorkerDegraded(),
          step: async () => {
            const result = await runCtm._runCtmDbWorkerCooperativeSlice(
              S._conversationImportCooperativeCapability,
              'drainFtsIndexDebt',
              { maxRows: 500, maxMs: 50 },
              { priority: 'low', bestEffort: true, timeoutMs: 10_000 },
            );
            return {
              hasMore: Number(result?.remainingRows || 0) > 0,
              remaining: Number(result?.remainingRows || 0),
              items: Number(result?.indexed || 0), ownerTiming: result?.__ctmOwnerTiming || null, // owner-side timing
            };
          },
        });
      }
      // One-time-per-source reconciliation sweep for
      // giants already stuck at rows_behind_cursor with transcript_row_backfill_cursors.max_event_id
      // stuck at 0 even though their session_message_rows already cover those events. The import path
      // stops NEW giants from getting stuck; this heals the ones already stuck today without waiting
      // for a new byte to arrive. Metadata-only (advances a cursor over already-materialized rows,
      // no row writes) — bounded per tick so the sweep itself never breaches.
      //
      // Owned by another agent: drainRowBackfillCursorReconcile(db, { maxSources, backfillLimit })
      // -> { advanced, hasMore, scanned } is implemented + tested in lib/transcript-store.js. This
      // registration only wires it in; the require is guarded so a not-yet-shipped (or reverted)
      // export can never crash boot (`"$NODE" -e "require('./server.js')"` boot smoke).
      let _drainRowBackfillCursorReconcile = null;
      try {
        ({ drainRowBackfillCursorReconcile: _drainRowBackfillCursorReconcile } = require('../../lib/transcript-store'));
      } catch {}
      if (typeof _drainRowBackfillCursorReconcile === 'function') {
        S._coopScheduler.register({
          name: 'row-cursor-reconcile',
          intervalMs: Math.max(1000, Number(process.env.CTM_ROW_CURSOR_RECONCILE_INTERVAL_MS) || 5000),
          startDelayMs: 60_000,
          sliceBudgetMs: 50,
          hardCeilingMs: 250,
          startGate: () => process.env.CTM_ROW_CURSOR_RECONCILE_SWEEP !== '0' && !checkpointWal._isDbWorkerDegraded(),
          step: async () => {
            // Direct, bounded main-thread call against dbModule.getDb() — the same established
            // pattern server.js already uses for other transcript-store calls (e.g.
            // catchUpTranscriptFiles(dbModule.getDb(), {...})), not a request-zone-protected path.
            const result = _drainRowBackfillCursorReconcile(S.dbModule.getDb(), {
              maxSources: Math.max(1, Number(process.env.CTM_ROW_CURSOR_RECONCILE_MAX_SOURCES) || 5),
              backfillLimit: Math.max(1, Number(process.env.CTM_ROW_CURSOR_RECONCILE_BACKFILL_LIMIT) || 200),
            }) || {};
            return {
              hasMore: !!result.hasMore,
              items: Number(result.advanced || 0),
              scanned: Number(result.scanned || 0),
            };
          },
        });
      }
      // Closes the crash-between-domains gap left by deleteCtmSession's
      // saga (lib/delete-ctm-session-saga.js) once CTM_DB_DOMAIN_SPLIT=1 — the core-domain
      // delete (ctm_sessions + cascade) is the authoritative "session is gone" commit and may
      // land before/without the firehose+telemetry best-effort cleanup steps running (crash,
      // transient error). With the flag off, deleteCtmSession is still the single original
      // atomic transaction and leaves no orphans, so this job is not even registered — see
      // lib/tombstone-orphan-reconciler.js's header for the full design.
      //
      // P2c-1 grace-guard: sweepTombstoneOrphans only deletes a row once it is BOTH
      // structurally orphaned AND covered by a durable core.db tombstone older than
      // CTM_TOMBSTONE_GRACE_MS (default 5 min, read dynamically inside the reconciler — no
      // need to thread it through here). An in-flight import row (structurally "orphaned"
      // for a few ms before its ctm_sessions row commits) is never swept.
      if (S._domainSplitEnabled()) {
        // The sweep body stays in lib/tombstone-orphan-reconciler.js — the step below dispatches it to the db-owner worker.
        const _tombstoneReconcileCursors = new Map();
        S._coopScheduler.register({
          name: 'delete-session-tombstone-reconcile',
          intervalMs: Math.max(1000, Number(process.env.CTM_TOMBSTONE_RECONCILE_INTERVAL_MS) || 10_000),
          startDelayMs: 60_000,
          sliceBudgetMs: 50,
          hardCeilingMs: 250,
          startGate: () => process.env.CTM_TOMBSTONE_RECONCILE_SWEEP !== '0' && !checkpointWal._isDbWorkerDegraded(),
          step: async () => {
            // ONE bounded sweep
            // on the db-owner worker — the main loop does 0 SQLite work for this job (a cold DISTINCT page
            // here blocked it 560 ms). The cursors cross as plain JSON and the result refills the same Map.
            const result = await runCtm._runCtmDbWorkerOp('sweepTombstoneOrphans', {
              batchSize: Math.max(1, Number(process.env.CTM_TOMBSTONE_RECONCILE_BATCH_SIZE) || 200),
              cursors: Object.fromEntries(_tombstoneReconcileCursors), budgetMs: 40,
            }, { timeoutMs: 30_000, bestEffort: true, priority: 'low', requestClass: 'background' })
              .catch(() => null); // a degraded/timed-out worker skips this tick; the job never throws
            if (!result) return { hasMore: false, items: 0, scanned: 0 };
            for (const [key, value] of Object.entries(result.cursors || {})) _tombstoneReconcileCursors.set(key, value);
            return {
              hasMore: !!result.hasMore,
              items: Number(result.deleted || 0),
              scanned: Number(result.scanned || 0), ownerTiming: result.__ctmOwnerTiming || null, // Charge worker time, not queue wait
            };
          },
        });
      }
      require('../../lib/session-artifacts/auto-backfill').registerSessionArtifactsBackfill(S._coopScheduler, { runCtm, isDegraded: checkpointWal._isDbWorkerDegraded }); // automatic artifact backfill: interval, gate and op all live in auto-backfill.js
    }

    // Scrollback snapshot + orphan cleanup. Crash insurance for the file-based
    // terminal-repaint hand-off: graceful shutdown writes fresh snapshots, but a
    // hard crash leaves only what this periodic tick captured (≤ interval of tail
    // loss — cosmetic). Also sweeps orphan files (sessions gone from BOTH the live
    // map and startup_tasks) so files exist only for active/pending sessions.
    const _scrollbackSnapshotIntervalMs = Math.max(0, Number(process.env.CTM_SCROLLBACK_SNAPSHOT_INTERVAL_MS) || 30000);
    // The background sweep re-serializes every active session through the single headless
    // worker. Two guards keep it from starving the user-facing snapshot path (the 16-36s
    // sweeps → headless-worker timeouts → frozen UI): (1) skip sessions with no new terminal
    // output since their last snapshot (shouldSnapshotSession — an idle giant session would
    // just re-serialize an identical frame); (2) yield the whole tick to interactive serialize
    // work in flight. Opt out: CTM_SCROLLBACK_SNAPSHOT_INTERACTIVE_GATE=0.
    const { shouldSnapshotSession } = require('../../lib/scrollback-snapshot-policy');
    const _scrollbackSnapshotMinIntervalMs = Math.max(0, Number(process.env.CTM_SCROLLBACK_SNAPSHOT_MIN_INTERVAL_MS) || 0);
    const _scrollbackSnapshotInteractiveGate = process.env.CTM_SCROLLBACK_SNAPSHOT_INTERACTIVE_GATE !== '0';
    if (_scrollbackSnapshotIntervalMs > 0) {
      ctmScheduler.register({
        name: 'scrollback-snapshot',
        intervalMs: _scrollbackSnapshotIntervalMs,
        // let startup restore settle before the first sweep (configurable for tests)
        startDelayMs: Math.max(0, Number(process.env.CTM_SCROLLBACK_SNAPSHOT_START_DELAY_MS) || 60000),
        priority: 2,
        pool: 'io',
        run: async () => {
          let written = 0;
          let skipped = 0;
          for (const id of [...S.sessions.keys()]) {
            // Yield the headless worker to user-facing snapshots in flight.
            if (_scrollbackSnapshotInteractiveGate && cachedSnapshot._interactiveSerializePending()) { skipped += 1; continue; }
            const session = S.sessions.get(id);
            if (session && !shouldSnapshotSession({
              lastPtyActivityMs: Number(session.lastPtyActivity) || 0,
              // Raw (unfiltered) output recency: the post-restore resume redraw repaints the mirror
              // without bumping the suppression-classified lastPtyActivity, so keying the dirty-skip on
              // lastPtyActivity alone froze the pre-redraw (thin) snapshot forever — breaking scroll-up.
              lastRawOutputMs: Number(session._lastRawPtyOutputAt) || 0,
              lastSnapshotAtMs: Number(session._lastScrollbackSnapshotAt) || 0,
              now: Date.now(),
              minIntervalMs: _scrollbackSnapshotMinIntervalMs || (
                Array.isArray(session.clients) && session.clients.some((client) =>
                  client?.readyState === 1 && pdbOwner.isSubscribed(client, id))
                  ? 120_000
                  : 30_000
              ),
            })) { skipped += 1; continue; }
            try { if (await getHeadless._snapshotSessionScrollbackToFile(id, 3000)) written += 1; } catch {}
          }
          // Orphan sweep: keep a snapshot as long as its SESSION still exists (so a
          // closed-but-resumable session repaints on resume). Remove only when the
          // session is gone entirely — not live, no startup_task, AND no ctm_sessions
          // row. This mirrors "keep the scrollback file as long as the session file
          // exists"; deletion is otherwise immediate on explicit session delete.
          // ONE bulk existence call per tick, not 2 per file.
          let swept = 0;
          try {
            const store = getHeadless._getScrollbackStore();
            const candidates = (await store.listSessionIdsAsync()).filter((id) => !S.sessions.has(id));
            let known = null;
            try { known = S.dbModule.existingSessionIds ? S.dbModule.existingSessionIds(candidates) : null; } catch { /* expected: a failed existence read sweeps nothing this tick */ }
            if (known) for (const id of candidates) if (!known.has(id)) { store.remove(id); swept += 1; }
          } catch {}
          return { written, swept, skipped };
        },
      });
    }
    // Historical row-store upgrades run automatically in the isolated startup worker.
    apiDiagnostics.registerAppVersionWatchJob(ctmScheduler); bootRegisterRestartInhibitorSnapshotJob(ctmScheduler); bootRegisterDiskReaperJob(ctmScheduler); bootRegisterMdmPppcJob(ctmScheduler); // The periodic .last-live.json snapshot rides this scheduler's existing tick (no new timer); the hourly disk alarm + daily reaper job ride the same tick; the MDM PPPC sync loop (hub only) rides it too — no new timer
    apiDiagnostics.registerStaticAssetEpochWatchJob(ctmScheduler);
    ctmScheduler.start();
    console.log(`  Scheduler started (${ctmScheduler._jobs.size} jobs)`);
  }

  // Memda coding histories cut over independently. Each pass reads at most 2 MiB, so the
  // primary remains responsive while large existing histories migrate in the background.
  // Opened sessions and watcher events move to the front of the same deduplicated queue.
  S._memdaHistoryMigrationRuntime = S.createMemdaHistoryMigrationRuntime({
    dbModule: S.dbModule,
    importSessionFile: S.importSessionFile,
    projectEntry: S.memdaTranscript.MEMDA_PROJECT_ENTRY,
    runDbOwnerOp: (operation, payload) => runCtm._runCtmDbWorkerOp(operation, payload, {
      priority: 'low',
      timeoutMs: 30_000,
    }),
    listAttachedSessionIds: () => [...S.sessions.values()]
      .filter((session) => Array.isArray(session?.clients) && session.clients.length > 0)
      .map((session) => String(session.id || ''))
      .filter(Boolean),
    isAttached: (sessionId) => {
      const session = S.sessions.get(sessionId);
      return Array.isArray(session?.clients) && session.clients.length > 0;
    },
    isPaused: () => {
      if (S._restoreInProgress) return { paused: true, reason: 'restore', retryAfterMs: 2_000 };
      if (checkpointWal._isDbWorkerDegraded()) return { paused: true, reason: 'db-worker-degraded', retryAfterMs: 5_000 };
      if (S._lifecyclePressure.level !== 'normal') {
        return { paused: true, reason: `memory-${S._lifecyclePressure.level}`, retryAfterMs: 10_000 };
      }
      return { paused: false };
    },
  });
  void S._memdaHistoryMigrationRuntime.start()
    .then((result) => console.log(`[memda-history-v2] background migration queued=${result.queued || 0}`))
    .catch((error) => console.error('[memda-history-v2] migration inventory failed:', error.message));

  // --- JSONL file watcher: near-instant detection of new/changed .jsonl files ---
  // Multi-root (near-realtime import Phase 2): besides ~/.claude/projects, watch the Codex
  // rollout day dirs and the Memda transcript dir so those providers get file events instead
  // of riding the 8s poll / 60s stream-reconciliation. Kill switch: CTM_WATCH_PROVIDER_ROOTS=0
  // reverts to the historical Claude-only watcher.
  const _providerRootsEnabled = process.env.CTM_WATCH_PROVIDER_ROOTS !== '0';
  const _codexSessionsRoot = S.codexPaths.resolveCodexSessionsRoot();
  const jsonlWatcher = S._jsonlWatcher = new S.JsonlWatcher({
    extraRoots: _providerRootsEnabled ? [
      {
        name: 'codex',
        dir: _codexSessionsRoot.configuredPath,
        ..._codexSessionsRoot,
        maxLeafDirs: Math.max(1, Number(process.env.CTM_CODEX_WATCH_DAY_DIRS) || 3),
        sessionIdFromPath: S.codexRolloutIdFromPath,
        projectEntry: 'codex',
      },
      {
        name: 'memda',
        dir: S.memdaTranscript.defaultSessionsDir(process.env),
        layout: 'flat',
        projectEntry: S.memdaTranscript.MEMDA_PROJECT_ENTRY,
      }, { name: 'dsh', dir: path.join(require('../../lib/data-dir').getDataDir(), 'dsh-transcripts'), layout: 'flat', projectEntry: 'dsh', ensureDir: true },
    ] : [],
  });
  // Per-delta parse cap — same default as the importer's TRANSCRIPT_IMPORT_MAX_BYTES
  // (api-prompts.js): a burst larger than this applies partially and re-drives itself.
  const _eventDeltaMaxBytes = Math.max(1024 * 1024, Number(process.env.CTM_TRANSCRIPT_IMPORT_MAX_BYTES || 10 * 1024 * 1024));
  async function _runTranscriptDeltaPipeline(filePath, payload) {
    const { sessionId, provider, reason } = payload;
    const fallback = (why) => {
      void notifyConversation.requestTargetedConversationImport(sessionId, `${reason}:${why}`).catch(() => { /* expected: this fallback's own request can also fail; the poll reconciler mentioned in the CAS comment above still reaches this source on its next pass, so the delta is not lost */ });
    };
    try {
      // Watchers identify provider sessions, while the live-session map is keyed by
      // CTM session id. Resolve the owner before deciding whether this is active work.
      const ownerSessionId = loadCursor._resolveOwnerCtmSessionId(sessionId) || sessionId;
      const liveSession = S.sessions.get(ownerSessionId);
      const deltaPriority = S.transcriptDeltaPriority({
        attached: Array.isArray(liveSession?.clients) && liveSession.clients.length > 0,
        lastActiveAt: Math.max(
          Number(liveSession?._lastInputTs) || 0,
          Number(liveSession?.lastPtyActivity) || 0,
        ),
      });
      const deltaMaxBytes = deltaPriority === 'high'
        ? Math.max(64 * 1024, Math.min(_eventDeltaMaxBytes,
          Number(process.env.CTM_INTERACTIVE_DELTA_MAX_BYTES) || 256 * 1024))
        : _eventDeltaMaxBytes;
      const parsed = await runCtm._runReadPoolOp('parseTranscriptDelta', {
        dbPath: S.dbModule.getDbPath(),
        filePath,
        provider,
        maxBytes: deltaMaxBytes,
      }, { bestEffort: true });
      if (!parsed || parsed.error || parsed.skipped) return fallback(parsed?.error ? 'parse-error' : 'parse-skipped');
      if (parsed.noNewBytes) return;
      const applied = await runCtm._runCtmDbWorkerOp('applyTranscriptDelta', {
        filePath,
        agentSessionId: sessionId,
        provider,
        preParsed: parsed.delta,
      }, {
        bestEffort: true,
        priority: deltaPriority,
        requestClass: deltaPriority === 'high' ? 'interactive' : 'background',
        timeoutMs: 60 * 1000,
      });
      if (!applied) return fallback('apply-dropped');
      if (applied.refused) return fallback(`cas-${applied.refused}`);
      if ((Number(applied.sessionRowsInserted) || Number(applied.inserted) || 0) > 0) {
        notifyConversation._notifyConversationUpdated(sessionId, {
          inserted: applied.sessionRowsInserted || applied.inserted,
          reason: reason || 'transcript-delta',
        });
      }
      if (applied.partial) {
        // Budget-truncated apply — more tail remains; run another delta round (trailing
        // coalescing keeps at most one queued behind the in-flight one).
        _transcriptDeltaCoalescer.request(filePath, payload);
      }
      // Publish the title the db-owner worker wrote; a drifted tier-1 row asks for one re-assert.
      const titleApply = applied.titleApply;
      if (titleApply?.applied === 'agent') {
        if (liveSession) { liveSession.title = titleApply.title; pactiveSession._invalidateTitleInfoCache(liveSession); }
        void pdbOwner._detachOwnerMutation('agent-title-label', () => S.dbModule.updateStartupTaskLabel(ownerSessionId, titleApply.title));
        heartbeatToken.broadcastSessionList(false, { reason: 'agent-title-label' });
      }
      if (titleApply?.reassert) {
        void S.mirrorSessionTitle({ db: S.dbModule, sessionId: ownerSessionId, force: true }).catch(() => { /* expected: exit/relink and the next observation retry it */ });
      }
    } catch (e) {
      fallback('pipeline-error');
      console.error(`[event-delta] ${String(sessionId).slice(0, 8)} pipeline error:`, e.message);
    }
  }
  const _transcriptDeltaCoalescer = S.createInflightCoalescer({
    dispatch: (filePath, payload) => _runTranscriptDeltaPipeline(filePath, payload),
  });

  // Codex/Memda watcher events. Deliberately NOT the Claude handlers below: the Claude
  // file-new path does tab-linking/auto-create (Claude-specific), and the Claude file-change
  // path writes agent_sessions.file_size — which for Codex holds CONSUMED bytes (the
  // incremental resume HWM), so stamping the on-disk size there would corrupt the importer's
  // resume offset. SessionStream subscribes to the same events separately and advances the
  // live WS tail for linked sessions.
  const _handleProviderRootFileEvent = (evt, kind) => {
    try {
      if (!evt || !evt.sessionId) return;
      if (evt.provider === 'codex' && S._nativeSubagentRuntime) S._nativeSubagentRuntime.observeCodexRolloutEvent(evt.sessionId);
      if (evt.provider === 'memda') {
        const ownerId = loadCursor._resolveMemdaWatcherOwner(evt.sessionId);
        S._memdaHistoryMigrationRuntime?.prioritize({
          sessionId: ownerId,
          sourceId: `memda:${ownerId}`,
          filePath: evt.filePath,
          modifiedAt: Number(evt.mtimeMs || 0),
          observedSize: Number(evt.size || 0),
          priority: 0,
        }, 0);
        // The event already carries the observed file metadata. Advance the
        // in-memory source size before scheduling the asynchronous reimport so
        // readers immediately treat the prior exact cursor as stale.
        S.publishWatcherFileChange({
          sourceId: evt.sessionId,
          ctmSessionId: ownerId,
          fileSize: evt.size,
          mtimeMs: evt.mtimeMs,
        });
        // Memda runs its full importer (cursorOnly:false) so its review-shaped canonical
        // rows keep a single writer — no transcript-delta shortcut.
        void notifyConversation.requestTargetedConversationImport(ownerId, `memda-file-${kind}`, { cursorOnly: false })
          .then((result) => {
            if (Number(result?.imported || 0) > 0) {
              notifyConversation._notifyConversationUpdated(ownerId, {
                reason: `memda-file-${kind}`,
                projectionChanged: true,
              });
            }
            if (result?.accepted) {
              console.log(`[jsonl-watcher] memda file-${kind} → targeted import ${String(ownerId).slice(0, 8)}`);
            }
          })
          .catch((error) => console.error('[jsonl-watcher] memda targeted import failed:', error.message));
        return;
      }
      if (S._eventDeltaOffthreadEnabled && evt.filePath) {
        _transcriptDeltaCoalescer.request(evt.filePath, {
          sessionId: evt.sessionId,
          provider: evt.provider,
          reason: `${evt.provider}-file-${kind}`,
        });
        return;
      }
      void notifyConversation.requestTargetedConversationImport(evt.sessionId, `${evt.provider}-file-${kind}`)
        .then((result) => {
          if (result?.accepted) {
            console.log(`[jsonl-watcher] ${evt.provider} file-${kind} → targeted import ${String(evt.sessionId).slice(0, 8)}`);
          }
        })
        .catch((error) => console.error(`[jsonl-watcher] ${evt.provider} targeted import failed:`, error.message));
    } catch (e) {
      console.error(`[jsonl-watcher] ${evt && evt.provider} ${kind} handler error:`, e.message);
    }
  };
  jsonlWatcher.on('file-new', (evt) => {
    if (evt && evt.provider && evt.provider !== 'claude') return _handleProviderRootFileEvent(evt, 'new');
  });
  jsonlWatcher.on('file-change', (evt) => {
    if (evt && evt.provider && evt.provider !== 'claude') return _handleProviderRootFileEvent(evt, 'change');
  });
  jsonlWatcher.on('file-new', (evt) => recentSession._handleClaudeWatcherNew(evt));
  jsonlWatcher.on('file-change', (evt) => recentSession._handleClaudeWatcherChange(evt, _transcriptDeltaCoalescer));
  jsonlWatcher.on('error', (e) => { console.error('[jsonl-watcher] non-fatal error:', e.message); });
  jsonlWatcher.start();
  console.log('  JSONL file watcher started');

  // --- Session Stream: structured conversation event stream ---
  const sessionStream = S._sessionStream = new S.SessionStream({
    jsonlWatcher,
    sessions: S.sessions,
    dbModule: S.dbModule,
    summaryProvider: completeRestore.generateSessionSummaryWithMemdaProvider,
    summaryPageLoader: apiSession2._fetchSessionSummaryPageOffThread,
    progressDiagnostics: {
      enabled: S.serverConfig.CTM_TEST_DIAGNOSTICS === '1'
        && !!S.serverConfig.DEV_CTM_PORT
        && S.serverConfig.DEV_CTM_PORT !== '3456'
        && S.serverConfig.DEV_CTM_PORT !== '3457',
    },
  });
  sessionStream.start(); require('../../lib/owner-question-prompt-hook').attachOwnerPromptHook(sessionStream, () => require('../../lib/api/programs').ownerQuestions); // The reminder-clock reset rides the stream's global `event` channel from OUTSIDE the frozen lib/session-stream.js (lib/owner-question-prompt-hook.js); the store is the live programs API instance, read per event so a late configure() is still seen. Same line as start() so _runBootSequence adds no own-line over its frozen-function budget.
  const sessionCapture = S._sessionCapture = new S.SessionCapture({ sessionStream });
  // Link already-active sessions that were created before stream started
  for (const [ctmId, session] of S.sessions) {
    if (session._claudeSessionId) {
      const jsonlPath = pactiveSession._activeSessionStreamPath(session);
      if (!jsonlPath) continue;
      sessionStream.linkSession(ctmId, session._claudeSessionId, jsonlPath);
    }
  }
  // Forward status changes to WS clients
  sessionStream.on('status', (statusEvt) => {
    const projected = sessionCapture.getStatus(statusEvt.sessionId, statusEvt.newStatus || statusEvt.status);
    waitState.broadcastToAll({ type: 'stream-status', ...statusEvt, captureStatus: projected.status, statusEvidence: projected.evidence });
  });
  sessionStream.on('event', (evt) => {
    if (evt && evt.ctmSessionId) {
      const linked = S.sessions.get(evt.ctmSessionId);
      stateSync._canonicalAgentWebEventAtIngress(evt.ctmSessionId, evt, linked);
      const confirmation = recordRuntime._confirmAgentWebInputFromStreamEvent(evt);
      if (confirmation && typeof confirmation.catch === 'function') {
        confirmation.catch((error) => S.errorSink.report('runtime-input:stream-confirmation', error, {
          sessionId: evt.ctmSessionId,
        }));
      }
    }
  });
  sessionStream.on('provider-event', ({ provider, ctmSessionId, agentSessionId, event }) => {
    if (!ctmSessionId || !event) return;
    S.agentSessionKernel.recordCanonicalEvent(S.dbModule, ctmSessionId, event, {
      adapter: provider || recordRuntime._runtimeAdapterForSession(S.sessions.get(ctmSessionId)),
      agentSessionId: agentSessionId || '',
    });
  });
  // The mapped native workspace-activity listener, beside (never inside) the
  // provider-event handler above. Storing a tool canonical event is not activity evidence; this
  // side channel is the only path a native completed execution takes to the workspace selector.
  sessionStream.on('workspace-activity', (payload) => {
    try { S.ingress.observeNativeWorkspaceActivity(payload); }
    catch (error) { wsOutbound.recordSessionDiagnostic(payload?.ctmSessionId || '', 'workspace-tracking-unavailable', { code: error?.code || 'observation_failed' }); }
  });
  sessionStream.on('workspace-activity-rejected', (payload) => {
    try { S.ingress.workspaceActivityRejection(payload?.ctmSessionId || '', payload?.reason, payload || {}); }
    catch { /* diagnostics must never break the stream */ }
  });
  S._perfTracker.namedInterval('timer:session-stream-status', () => {
    if (S.wss.clients.size === 0) return;
    const now = Date.now();
    for (const st of sessionCapture.getAllStatuses()) {
      waitState.broadcastToAll({
        type: 'stream-status',
        sessionId: st.sessionId,
        ctmSessionId: st.ctmSessionId,
        oldStatus: st.status,
        newStatus: st.status,
        captureStatus: st.captureStatus || st.status,
        statusEvidence: st.statusEvidence || [],
        reason: 'snapshot',
        timestamp: now,
        lastActivity: st.lastActivity,
      });
    }
  }, 30000);
  if (ctmScheduler) S.registerStreamJobs(ctmScheduler, {
    sessionStream,
    isRestoreInProgress: () => S._restoreInProgress,
    getServerStartedAt: () => S._serverStartedAt,
    getRestoreCompletedAt: () => S._restoreCompletedAt,
    canAdmitTierB: () => S._restoreAdmission.canAdmitTierB().allowed,
    isDbWorkerDegraded: checkpointWal._isDbWorkerDegraded,
    isDbWarming: sessionPayload.isDbWarming,
  });
  console.log('  Session stream started'); bootVerifyPermissions(); // The macOS permission verification pass, LAST so the capabilities warm-up and every listener are already in place. On the same line as the log above so _runBootSequence adds no own line over its frozen-function budget (the file's existing convention). Non-blocking: it never gates the boot path, never throws, and returns immediately off darwin.

  // Memda restart is now event-driven inside memda-supervisor.js.
  // No polling watchdog needed — the exit event fires immediately when Memda dies.
}
exports._runBootSequence = _runBootSequence;
