const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const notifyConversation = require('./09-notify-conversation');
const checkpointWal = require('./10-checkpoint-wal');
const golivePreflight = require('./12-golive-preflight');
const recordLifecycle = require('./26-record-lifecycle');
const phandleKill = require('./39-handle-kill');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');
const apiInstance = require('./48-api-instance');
const computeWorktree = require('./51-compute-worktree');
const apiDiagnostics2 = require('./59-api-diagnostics-2');
const populationHistoryStore = require('../../lib/storage/population-history-store');
// The journal compaction sweep's release gate (lib/core-db-retention.js) and its single-op
// driver (lib/storage/population-history-compaction.js). The scheduler below only WIRES them to the
// same timer the outbox drain rides; the rule and the cursor loop live in those two modules.
const { retentionReleased } = require('../../lib/core-db-retention');
const { runCompactionBatchSweep } = require('../../lib/storage/population-history-compaction');
// The ONE definition of the node-local setting that stores the effective pool
// capability set under, imported rather than re-literalled, exactly as lib/population-history.js
// imports its capability NAME.
const { POOL_CAPABILITIES_SETTING } = require('../../lib/sync-transcript-file');
const fs = require('fs');
// The fatal exit door closes
// the DB too, so it sets the same shutdown latch before doing so (see server/parts/10-checkpoint-wal.js).
const { markShuttingDown } = require('../../lib/shutdown-latch');
const _TRANSIENT_BURST_WINDOW_MS = 5000;
const _TRANSIENT_BURST_LIMIT = 25;

// The sweep's working-tree scan is policy-gated — first sight, noted activity, or the backstop — instead of every tick
// Refresh only the session's selected worktree. This never rewrites the
// provider's launch/resume cwd and does not infer activity from terminal text.
async function refreshSessionBranch(id, session) {
  if (!session || !session.cwd) return false;
  const result = await S._workspaceTrackingRuntime.refresh(session);
  return result.changed;
}

// Fast single-session recheck (used on turn-finish) so a drift surfaces in
// seconds instead of waiting for the 30s sweep.
async function refreshSessionBranchById(id) {
  const session = S.getSession(id);
  if (!session) return; S._workTreeSweepPolicy.noteActivity(session.cwd); // A finished turn / cwd change / native activity earns the folder exactly one working-tree scan (the same events that force a workspace probe, above)
  let changed = false;
  try { changed = await refreshSessionBranch(id, session); } catch (error) { wsOutbound.recordSessionDiagnostic(id, 'workspace-tracking-unavailable', { code: error?.code || 'refresh_failed' }); }
  if (changed) {
    heartbeatToken.broadcastSessionList(false, { reason: 'branch-refresh' });
    computeWorktree._invalidateInventoryCache();
  }
  // A finished turn is also the most likely moment new commits / dirty files
  // landed, so refresh THIS session's dirty/commit badge now (lean single-worktree
  // query) instead of letting it sit stale until the next 30s sweep.
  try { await phandleKill._refreshOneSessionWorktreeStatus(session); } catch {}
}
function _scheduleBranchRecheck(id, delayMs = 1500) {
  if (!id) return;
  if (S._branchRecheckTimers.has(id)) return;
  const t = setTimeout(() => {
    S._branchRecheckTimers.delete(id);
    refreshSessionBranchById(id).catch(() => {});
  }, delayMs);
  if (typeof t.unref === 'function') t.unref();
  S._branchRecheckTimers.set(id, t);
}

// The explicit small hosted-session discriminator.
// A session is hosted iff its ptyProcess is a HostedPtyAdapter (the
// session-host manager's own instanceof check, same class for both dedicated and pooled
// hosts -- see lib/session-host-manager.js's `lifecycleStatus`). Kept separate from that
// diagnostic-only method so this teardown path never depends on its bounded content-free
// shape.
function _sessionIsHosted(session) {
  return !!(session && session.ptyProcess instanceof S.HostedPtyAdapter);
}

async function _quiesceSessionsForProcessExit(reason = 'shutdown') {
  // Shed shadow mirroring for the whole teardown so the DB-owner-worker close +
  // WAL checkpoint below aren't fighting the shadow firehose on the main loop.
  // Shared by both the SIGTERM and API-restart teardown paths.
  wsOutbound._setShadowSuppressed(true, `teardown:${reason}`);
  const waitMs = Math.max(0, Number(process.env.CTM_SESSION_SHUTDOWN_DRAIN_MS || 250));
  // Every process exit (restart AND SIGTERM shutdown) leaves hosted sessions'
  // processes running (the detached host lingers; the next boot adopts it). Only per-session
  // actions (tab close, park, user stop) kill a session. Non-hosted sessions ignore intent.
  const preserveHosted = reason === 'restart' || reason === 'shutdown';
  for (const [, session] of S.sessions) {
    if (!session) continue;
    // Same persistence as the park path -- the last
    // footprint sample the sweep cache had, written through before this session's
    // process is torn down for shutdown.
    try {
      S.dbModule.updateSessionLastFootprint(session.id, session.footprintMB == null ? null : session.footprintMB);
    } catch (error) {
      // REPORT: best-effort diagnostic write -- must never block shutdown teardown.
      S.errorSink.report(`${reason}:persist-last-footprint`, error, { sessionId: session.id });
    }
    // Do NOT mislabel a hosted session we are deliberately preserving across a
    // restart as intentionally killed -- that flag is read by the next boot's exit-vs-
    // crash classification, and this session's process never actually died here.
    if (!(preserveHosted && _sessionIsHosted(session))) {
      session._intentionalKill = true;
    }
    if (session._restartTimer) {
      clearTimeout(session._restartTimer);
      session._restartTimer = null;
    }
    try { if (typeof session._drainPtyData === 'function') session._drainPtyData(true); } catch (e) {
      console.error(`[${reason}] PTY drain failed for ${session.id || 'unknown'}:`, e.message);
    }
    try { if (typeof session._flushHeadlessFeed === 'function') session._flushHeadlessFeed(); } catch (e) {
      console.error(`[${reason}] headless feed flush failed for ${session.id || 'unknown'}:`, e.message);
    }
    try { if (typeof session._flushScrollbackToDb === 'function') session._flushScrollbackToDb(); } catch (e) {
      console.error(`[${reason}] scrollback flush failed for ${session.id || 'unknown'}:`, e.message);
    }
  }
  // Clean-provider-exit mode signals the whole process group (not just the
  // pty's leader pid), then actually WAITS (bounded by a shared grace window) for
  // each provider to confirm exit before falling through to a SIGKILL sweep for
  // whatever's left -- closing the race where a dying provider's last buffered
  // write lands after teardown has already moved on. `enabled()` false makes the
  // module a no-op and returns mode:'legacy', so this falls through to the exact
  // original bare-kill + flat-sleep loop, unchanged.
  const providerExitResult = await S.quiesceProviderProcesses(S.sessions, {
    signalGroup: recordLifecycle._signalLifecycleProcessGroup,
    waitForExit: recordLifecycle._waitForLifecycleExit,
    intent: preserveHosted ? 'restart' : 'shutdown',
    isHostedSession: _sessionIsHosted,
  });
  if (providerExitResult.mode === 'legacy') {
    for (const [, session] of S.sessions) {
      // Same hosted-preservation guard as the clean-exit path above -- the legacy
      // (CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT=0) fallback must not undo it.
      if (preserveHosted && _sessionIsHosted(session)) continue;
      try { S._killSessionProcess(session, 'ctm_shutdown'); } catch {}
    }
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  for (const [, session] of S.sessions) {
    try { if (typeof session._drainPtyData === 'function') session._drainPtyData(true); } catch {}
    try { if (typeof session._flushScrollbackToDb === 'function') session._flushScrollbackToDb(); } catch {}
  } if (preserveHosted) S._restartOutcomeTruth.recordLingerEntered({ sessions: S.sessions.values(), isHosted: _sessionIsHosted, hostIdForSession: (id) => S.sessionHostManager.hostIdForSession(id), recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, errorSink: S.errorSink }); // One site for restart AND SIGTERM
  // Flush each active rollout-history session's resident mirror scrollback into
  // the archive BEFORE the final snapshot below serializes it -- such a session
  // (useRolloutHistory) serializes at scrollback:0 (viewport-only; see
  // _serializeSessionSnapshot), so without this the durable snapshot silently loses
  // whatever the mirror was holding beyond the archive's already-flushed tail.
  // Runs AFTER quiesceProviderProcesses
  // above (providers have already exited or been signaled) and BEFORE
  // _snapshotAllActiveSessionsToFiles, per the seam contract: flush-tail must be the
  // LAST thing that touches a mirror's archive cursor before the snapshot reads it.
  // Bounded by a single total budget (Promise.race) so a stuck/slow pooled child can
  // never hang shutdown -- on timeout the snapshot below still runs, just without the
  // tail benefit for whatever session didn't finish in time.
  try {
    const tailBudgetMs = Math.max(0, Number(process.env.CTM_SHUTDOWN_TAIL_FLUSH_BUDGET_MS) || 4000);
    await Promise.race([
      (async () => {
        for (const [sessionId] of S.sessions) {
          // This change deleted the
          // rollout-history-only flush-tail step (_flushSessionTailBeforeDeath) that used to
          // run ahead of this call -- that helper was dangling (deleted by the runtime reset
          // merge). Restoring it is out of scope for this change; this persist-to-disk call
          // is unaffected and still runs for every session on shutdown.
          // eslint-disable-next-line no-await-in-loop -- bounded overall by the race above; sequential keeps each pool child's op queue from being flooded
          try { await restoreIdentity._flushSessionArchiveForTopup(sessionId, tailBudgetMs); } catch { /* expected: best-effort -- a single session's refusal/timeout must not skip the rest, and this persists the flush-tail rows (and any other still-pending rows) to disk before the worker dies */ }
        }
      })(),
      new Promise((resolve) => { const t = setTimeout(resolve, tailBudgetMs); if (t && typeof t.unref === 'function') t.unref(); }),
    ]);
  } catch (e) {
    console.error(`[${reason}] tail flush failed:`, e.message);
  }
  // Persist each active session's terminal buffer to its snapshot file — the
  // graceful-restart hand-off that the next startup repaints from. The headless
  // worker is still alive here (the caller terminates it AFTER quiesce returns).
  // Bounded by a total deadline so a slow worker can never hang shutdown.
  try {
    const budgetMs = Math.max(1000, Number(process.env.CTM_SCROLLBACK_SHUTDOWN_SNAPSHOT_BUDGET_MS) || 8000);
    await Promise.race([
      getHeadless._snapshotAllActiveSessionsToFiles(3000),
      new Promise((resolve) => { const t = setTimeout(resolve, budgetMs); if (t && typeof t.unref === 'function') t.unref(); }),
    ]);
  } catch (e) {
    console.error(`[${reason}] scrollback snapshot failed:`, e.message);
  }
}

// --- Graceful Shutdown ---
// `signal` ('SIGTERM'/'SIGINT', passed by Node) is recorded in the clean-shutdown marker's reason.
function shutdown(signal) {
  if (S._isShuttingDown) return;
  console.log('\n  Shutting down...');
  S._isShuttingDown = true;
  try { S._microsoftOwnerRuntime?.dispose(); } catch {}
  S.runtimeGoalContinuationDispatcher.close();
  clearInterval(S.runtimeInteractionExpiryTimer);
  S._memdaHistoryMigrationRuntime?.close();
  S._imageUploadCanary.stop();
  // A signal shutdown (SIGTERM/SIGINT) is
  // also a stop — the self-restart watchdog's probe timer must not fire into a process that is going
  // down. S._selfRestartWatchdog is set only by a boot that ran the watchdog (WATCH=0, a dev/test role
  // without CTM_SELF_RESTART_DEV=1, and a boot that never bound a listener all leave it unset), so the
  // reference is guarded the way this tree already guards conditionally-present S state; stop() is
  // idempotent, and a stop that throws reports through the same sink as every other teardown step
  // instead of blocking the exit path.
  try {
    if (typeof S._selfRestartWatchdog !== 'undefined') S._selfRestartWatchdog.stop?.();
  } catch (error) { S.errorSink.report('shutdown:self-restart-watchdog-stop', error); }
  // This call used to reference a registry that no longer exists
  // (`_atomicActivationWorkerRequests` / `createBoundedWorkerRequestRegistry` are gone from the
  // tree), so every graceful shutdown threw an uncaught ReferenceError here and skipped every
  // later step in this function (idle-analysis shutdown, sdNotify.stopping, the launchd
  // recovery-helper spawn, WS/HTTP shutdown, scheduler/session-stream/watcher stops, all of
  // it). Restoring the registry is a feature restoration out of scope; deleting the fossil call
  // is what lets the rest of shutdown() run.
  const idleAnalysisShutdown = S.quiesceRecentlyIdleAnalysisScheduler(S._recentlyIdleAnalysisScheduler, {
    timeoutMs: Math.max(100, Number(S.serverConfig.CTM_SESSION_ANALYSIS_SHUTDOWN_MS) || 5000),
  });
  S.sdNotify.stopping('CTM shutting down');
  // SIGTERM here usually means launchd `bootout` (e.g. a plist reload), NOT a KeepAlive
  // respawn — and shutdown() exits 0, so KeepAlive (SuccessfulExit=false) won't bring us back.
  // A bare bootout with no follow-up bootstrap therefore leaves the service unloaded and dead
  // (observed). Spawn the detached recovery helper FIRST (before the async teardown, so it runs
  // even if cleanup hangs): if CTM doesn't come back within the grace window it re-bootstraps +
  // kickstarts the job. Gated to the launchd instance and suppressed by the no-respawn sentinel
  // (intentional uninstall/stop); on a clean reload it just sees health return and exits.
  try {
    if (S.isLaunchdManagedPrimary() && !fs.existsSync(S.noRespawnSentinelPath())) {
      golivePreflight._spawnDetachedRestartKickstart();
    }
  } catch (e) {
    try { console.error('[shutdown] recovery-helper spawn failed:', e.message); } catch {}
  }
  // A SIGTERM
  // shutdown is NOT a planned restart — the control links THIS process dialed close with 'CTM
  // shutdown' and no `server-restarting` frame, exactly like the browser sockets above. Folded into
  // the existing `wsShutdown` await below. Lazy require for the same lib/** cycle reason as
  // `liveControlLinkIds` (lib/remote-machine-link.js -> lib/remote-machine-create.js); never throws.
  const wsShutdown = Promise.all([
    apiDiagnostics2._closeWebSocketClientsForRestart('shutdown'),
    (() => {
      try { return require('../../lib/remote-machine-link').closeOutboundLinksForShutdown({ code: 1012, reason: 'CTM shutdown' }); } catch (error) {
        S.errorSink.report('shutdown:close-outbound-links', error);
        return Promise.resolve();
      }
    })(),
  ]).then(([ws]) => ws);
  const httpShutdown = apiDiagnostics2._stopAcceptingHttpRequests('shutdown');
  // Stop scheduler, session stream, and file watcher first
  let schedulerShutdown = null;
  try { if (S._ctmScheduler) schedulerShutdown = S._ctmScheduler.shutdown().catch(() => {}); } catch {}
  try { if (S._sessionCapture) S._sessionCapture.detach(); } catch {}
  try { if (S._sessionStream) S._sessionStream.stop(); } catch {}
  // Process exits next: skip fs.watch close() (libuv fsevents.c:888, ~155 ms/handle).
  try { if (S._jsonlWatcher) S._jsonlWatcher.stop({ closeHandles: false }); } catch {}
  try { S._tailscaleCertificateSupervisor.stop(); } catch {}
  // The LAN listener stops beside the other listener stops, released through
  // the pairing window that now owns its lifetime (lib/lan-pairing-window.js). Fire-and-forget on
  // purpose — it owns no shared resource and its stop() never rejects (it destroys its own sockets
  // and closes its own servers), so it must never be able to hold up process exit.
  try { S._lanPairingWindow?.close(); } catch {}
  setTimeout(async () => {
    try { if (schedulerShutdown) await schedulerShutdown; } catch {}
    try { await wsShutdown; } catch {}
    try { await httpShutdown; } catch {}
    const idleAnalysisResult = await idleAnalysisShutdown;
    if (idleAnalysisResult.timedOut) console.warn('[shutdown] idle session analysis did not quiesce before deadline');
    // Follow-up: the usage-ledger worker is its own writer (it owns <dataDir>/usage.db) -- the
    // media store, browser broker and main DB closed below are not its resources -- so stop this
    // independent writer FIRST, before that teardown. A failed stop is reported (never swallowed)
    // and the existing shutdown policy is unchanged.
    try { await S.usageLedgerRuntime.currentUsageLedger()?.stop(); } catch (error) { S.errorSink.report('shutdown:usage-ledger-stop', error); }
    // Pre-shutdown sweep: one last chance to catch a startup_tasks row that never landed
    // (or was lost) BEFORE the sessions map is quiesced/torn down below — the moment a missing
    // row would otherwise go from "silently missing" to "gone for good at the next boot."
    // Bounded so a stuck DB can never hang shutdown.
    try {
      await Promise.race([
        pdbOwner.reconcileMissingStartupTasks('pre-shutdown'),
        new Promise((resolve) => { const t = setTimeout(resolve, 3000); if (t && typeof t.unref === 'function') t.unref(); }),
      ]);
    } catch (e) { console.error('[shutdown] startup-task pre-shutdown sweep failed:', e.message); }
    // Drain any memda-transcript appends still queued on their per-file async
    // chain before the process exits -- fs.promises.appendFile now runs off the main thread
    // per stream part, so a record enqueued just before shutdown must be flushed here or it's
    // lost. Bounded the same way as the startup-task sweep above: never hang shutdown.
    try {
      await Promise.race([
        S.memdaTranscript.flushAll(),
        new Promise((resolve) => { const t = setTimeout(resolve, 3000); if (t && typeof t.unref === 'function') t.unref(); }),
      ]);
    } catch (e) { console.error('[shutdown] memda-transcript flush failed:', e.message); }
    let inFlight;
    try { inFlight = golivePreflight._collectInFlightSessionsForShutdown(); } catch { inFlight = undefined; /* expected: exit must never be blocked; marker omits inFlight */ }
    await _quiesceSessionsForProcessExit('shutdown');
    try { await S.headlessWorker.terminate({ intent: 'restart' }); } catch {} // hosts linger through SIGTERM
    S._ctmDbClosingForProcessExit = true;
    await wsOutbound._flushSessionDiagnosticsForExit({ phase: 'shutdown' });
    try { await S._mainDbCensus.flushRequestGuardPersistence(); } catch {}
    await checkpointWal._closeMediaStore();
    // Shutdown releases publication ownership (hint counters, write evidence,
    // pending watermarks) — nothing may hold an unbounded queue of un-published draft callbacks
    // across a process lifetime.
    if (S._draftPublication) S._draftPublication.dispose();
    if (S._imageWriteProofs) S._imageWriteProofs.dispose();
    try { await S._desktopIndex.stop(); } catch {}
    const dbExit = await checkpointWal._closeDbForProcessExit('shutdown');
    // A graceful signal stop is a clean exit, marked after the DB close; fatal/SIGKILL stay unmarked.
    const reason = `shutdown:${typeof signal === 'string' && signal ? signal : 'unknown'}`;
    S._restartLedger.writeCleanShutdownMarker({ exitCode: 0, reason, oldPid: process.pid, dbClose: S._dbCloseOutcome(dbExit), inFlight });
    try { await S.managedBrowserBroker.close(); } catch (e) { console.error('[shutdown] managed browser close failed:', e.message); }
    // Close every hub-bridge MCP client — the Playwright gateway client and any
    // chrome-devtools-mcp child this process spawned. Bounded the same way as the browser close: a
    // wedged client must never hold shutdown open.
    try { await S.hubBridgeMcp.closeAll(); } catch (e) { console.error('[shutdown] hub-bridge MCP close failed:', e.message); }
    // Stop the trusted-pool mesh — clear its 30 s tick and release every CONTROL link
    // IT opened (a link opened for a viewer or a create is somebody else's and is left alone).
    try { S.hubBridgeMesh.stop(); } catch (e) { console.error('[shutdown] hub-bridge mesh stop failed:', e.message); }
    // Stop the bounded population runtime — clear its round timer and
    // drop every admission/ACK. The round budget is deliberately NOT reset (a restart loop must not
    // become a renewal loop), and nothing here touches the mesh/hosted/memory loops.
    try { S.populationRuntime.stop(); } catch (e) { console.error('[shutdown] population runtime stop failed:', e.message); }
    // Stop the pool uplink's 30 s tick and its dial loop — the module is on `S` only
    // when boot started it (a CTM_POOL_UPLINK=0 boot, or a failed start, leaves nothing to stop).
    try { S.poolUplink && S.poolUplink.stop(); } catch (e) { console.error('[shutdown] pool uplink stop failed:', e.message); }
    try { S.boxReplica && S.boxReplica.stop(); } catch (e) { console.error('[shutdown] box replica stop failed:', e.message); }
    // Stop the hub-role lifecycle controller
    // — the ONLY stop it owns. It holds no timer, listener, socket or link, so this cannot close a
    // link, a viewer socket or a local PTY; the controller simply refuses every later pass.
    try { S.hubRoleLifecycle.stop(); } catch (e) { console.error('[shutdown] hub-role lifecycle stop failed:', e.message); }
    try { await S.runtimeGoalStore.close?.(); } catch (e) { console.error('[shutdown] runtime goal store close failed:', e.message); }
    // Kill Memda child so it doesn't outlive us (detached + unref'd = orphan
    // risk). This is now actually AWAITED — stopForProcessExit()'s
    // killAll() waits up to childExitWaitMs (MEMDA_CHILD_EXIT_WAIT_MS,
    // default 16000ms, slightly above memda's own
    // MEMDA_SHUTDOWN_DEADLINE_MS=15000 staged-drain deadline — see
    // packages/agent/lib/teardown-stages.js) before escalating to SIGKILL, so a
    // memda that is legitimately mid-drain gets to actually finish instead
    // of being orphaned by CTM exiting out from under it (orphans
    // came from exactly this race). The old code fired this off
    // fire-and-forget and raced it against a flat 3000ms timer that almost
    // always won — this timer must stay comfortably ABOVE the memda wait or
    // it reintroduces that same race; it is a last resort for the rest of
    // this teardown hanging somewhere else, not a substitute for the wait.
    const memdaExitSafetyNetMs = (S.memdaSupervisor.childExitWaitMs || 16000) + 5000;
    // SIGKILL the watch child before ANY of this function's
    // exit calls. shutdown() is the second exit door; the third (the teardown-deadline expiry) goes
    // through _exitForLaunchdRestart. No IPC, no wait.
    const killWatchChildForExit = () => {
      try { S._watchWorkerClient.getDefaultWatchClient().killForExit(); } catch { /* expected: exit must never be blocked */ }
    };
    const memdaExitSafetyNetTimer = setTimeout(() => { const outcome = S._dbCloseOutcome(dbExit); killWatchChildForExit(); if (outcome !== 'clean') { console.error(`[shutdown] db close ${outcome}; exiting by SIGKILL`); process.kill(process.pid, 'SIGKILL'); } else process.exit(0); }, memdaExitSafetyNetMs);
    if (typeof memdaExitSafetyNetTimer.unref === 'function') memdaExitSafetyNetTimer.unref();
    await S.memdaSupervisor.stopForProcessExit('shutdown').catch(() => { /* expected: teardown can fail or hang past the safety-net timer above; process.exit(0) on the next line (or the safety-net timer) still terminates the process, so a failed Memda teardown doesn't block shutdown */ });
    killWatchChildForExit(); // The final exit decision must not join a watch worker
    const shutdownDbClose = S._dbCloseOutcome(dbExit); if (shutdownDbClose !== 'clean') { console.error(`[shutdown] db close ${shutdownDbClose}; exiting by SIGKILL`); process.kill(process.pid, 'SIGKILL'); } else process.exit(0);
  }, 50);
}
async function _runFatalShutdownSteps(options = {}) {
  const report = typeof options.report === 'function' ? options.report : () => {};
  // Whoever runs this chain under a deadline reads the step in flight through
  // onStep, so an expiry log names the step that hung instead of a silent gap.
  const onStep = typeof options.onStep === 'function' ? options.onStep : () => {};
  const fatalDetails = { severity: 'error', bypassRateLimit: true };
  const reportFatal = (scope, error) => {
    try { report(scope, error, fatalDetails); } catch { /* expected: fatal cleanup must survive reporter failure */ }
  };
  const markStep = (scope) => {
    try { onStep(scope); } catch { /* expected: naming the step in flight is diagnostics only; it must never fail the shutdown */ }
  };
  try {
    let idleResult = null;
    markStep('fatal-shutdown:idle-analysis');
    try {
      idleResult = await options.idleAnalysisShutdown;
    } catch (error) {
      reportFatal('fatal-shutdown:idle-analysis', error);
    }
    if (idleResult?.timedOut && typeof options.warn === 'function') {
      try { options.warn('[fatal-shutdown] idle session analysis did not quiesce before deadline'); } catch {}
    }
    const steps = [
      ['fatal-shutdown:usage-ledger-stop', options.stopUsageLedger],
      ['fatal-shutdown:diagnostic-flush', options.flushDiagnostics],
      ['fatal-shutdown:request-guard-flush', options.flushRequestGuard],
      ['fatal-shutdown:owner-write-drain', options.drainOwnerWrites],
      ['fatal-shutdown:wal-checkpoint', options.checkpointWal],
      ['fatal-shutdown:db-close', options.closeDb],
    ];
    for (const [scope, run] of steps) {
      if (typeof run !== 'function') continue;
      markStep(scope);
      try { await run(); } catch (error) { reportFatal(scope, error); }
    }
  } catch (error) {
    reportFatal('fatal-shutdown:chain', error);
  } finally {
    try {
      if (typeof options.exit === 'function') options.exit(options.code);
    } catch (error) {
      reportFatal('fatal-shutdown:exit', error);
    }
  }
}

// The fatal path used to end in process.exit(1) with no overall
// deadline over its steps. Node's process.exit() joins worker threads synchronously, so a worker
// parked in a native call (libsql-js#249) can turn the exit into a long wedge, which is why SIGKILL
// is the fallback. The restart door (12-golive-preflight.js) has ended this way before; this is the
// same door plus the one deadline the fatal chain never had.
const FATAL_SHUTDOWN_DEADLINE_MS = 10_000;

// killForExit() on the watch child is best effort -- the kernel reclaims it -- and SIGKILL is
// the only exit that does not wait for a worker thread or an fs.watch handle close.
function _fatalExitDoor() {
  try { S._watchWorkerClient.getDefaultWatchClient().killForExit(); } catch { /* expected: a missing or already-gone watch child must never block the exit */ }
  process.kill(process.pid, 'SIGKILL');
}

// Run the fatal steps under ONE overall deadline. Whether the steps finish or the deadline
// expires, the exit door is taken exactly once -- the steps' own `exit` option stays part of their
// contract for every other caller, but here it is a no-op so this door is the only exit.
// `deadlineMs`, `exitDoor` and `currentStep` are injectable so the deadline is testable without
// killing the test runner.
function _runFatalShutdownWithDeadline(stepsOptions = {}, options = {}) {
  const deadlineMs = Number(options.deadlineMs) > 0 ? Number(options.deadlineMs) : FATAL_SHUTDOWN_DEADLINE_MS;
  const exitDoor = typeof options.exitDoor === 'function' ? options.exitDoor : _fatalExitDoor;
  const currentStep = typeof options.currentStep === 'function' ? options.currentStep : () => null;
  let exited = false;
  const exitOnce = () => {
    if (exited) return;
    exited = true;
    try {
      exitDoor();
    } catch (error) {
      // REPORT: the door is the last thing this process does. A door that throws is logged and
      // swallowed -- rethrowing here would leave the process alive on the one path that must end it.
      try { console.error('[FATAL] exit door failed:', error && error.message); } catch { /* expected: logging must never block the exit */ }
    }
  };
  return S._withTeardownDeadline(() => _runFatalShutdownSteps({ ...stepsOptions, exit: () => {} }), {
    deadlineMs,
    currentStep,
    onExpire: ({ step }) => {
      try { console.error(`[FATAL] shutdown deadline ${deadlineMs}ms expired in step "${step}"`); } catch { /* expected: logging must never block the exit */ }
    },
  }).finally(exitOnce);
}

// One pre-step of the fatal door: a throw is REPORTed and swallowed, so the door always reaches the
// teardown chain and its SIGKILL deadline instead of escaping the uncaughtException handler.
function _fatalPreStep(name, fn) {
  try {
    return fn();
  } catch (error) {
    try { console.error(`[FATAL] pre-step ${name} failed:`, error); } catch { /* expected: logging must never block the exit */ }
    return undefined;
  }
}

function _fatalShutdown(code, label, detail) {
  if (S._fatalExiting) return;
  S._fatalExiting = true;
  // The original error is logged FIRST (a crash pair): this runs inside the
  // process 'uncaughtException' handler, and a handler that throws makes Node print only the
  // handler's own error and exit 7 -- the exception that started the shutdown is then lost. Every
  // pre-step below is guarded for the same reason.
  try { console.error(label, detail); } catch { /* expected: logging must never block the exit */ }
  _fatalPreStep('runtimeGoalContinuationDispatcher.close', () => S.runtimeGoalContinuationDispatcher.close());
  _fatalPreStep('memdaHistoryMigrationRuntime.close', () => S._memdaHistoryMigrationRuntime?.close());
  const idleAnalysisShutdown = _fatalPreStep('quiesceRecentlyIdleAnalysisScheduler', () => S.quiesceRecentlyIdleAnalysisScheduler(S._recentlyIdleAnalysisScheduler, {
    timeoutMs: Math.max(100, Number(S.serverConfig.CTM_SESSION_ANALYSIS_SHUTDOWN_MS) || 5000),
  }));
  try { S.sdNotify.stopping('CTM fatal shutdown'); } catch {}
  // One deadline over the whole chain, and the SIGKILL door -- Node's own exit() joins
  // worker threads and is never on this path.
  let fatalStep = null;
  void _runFatalShutdownWithDeadline({
    code,
    idleAnalysisShutdown,
    stopUsageLedger: () => S.usageLedgerRuntime.currentUsageLedger()?.stop(),
    flushDiagnostics: () => wsOutbound._flushSessionDiagnosticsForExit({ phase: 'fatal', fatal: true }),
    flushRequestGuard: () => S._mainDbCensus.flushRequestGuardPersistence(),
    drainOwnerWrites: () => S.dbModule.drainOwnerWrites({ timeoutMs: 1000 }),
    checkpointWal: () => runCtm._runCtmDbWorkerOp(
      'checkpointWal',
      { mode: 'PASSIVE', cause: 'fatal-shutdown' },
      {
        timeoutMs: 1000,
        priority: 'high',
        requestClass: 'maintenance',
      },
    ),
    closeDb: async () => {
      // The fatal door closes the DB too — latch first so no sweep/dial starts while teardown runs.
      markShuttingDown();
      await S.managedBrowserBroker.close();
      await S.runtimeGoalStore.close?.();
      S.dbModule.closeDb({ checkpointMode: 'NONE' });
    },
    report: S.errorSink.report,
    warn: console.warn,
    onStep: (scope) => { fatalStep = scope; },
  }, {
    deadlineMs: FATAL_SHUTDOWN_DEADLINE_MS,
    currentStep: () => fatalStep,
  });
}
function _isTransientError(err) {
  return !!(err && (err.errno === -11 || err.code === 'EAGAIN' || err.code === 'EPIPE'));
}
// Returns true if it tripped the breaker (process is now exiting).
function _recordTransientAndMaybeDie(err) {
  const now = Date.now();
  S._transientTimes.push(now);
  while (S._transientTimes.length && now - S._transientTimes[0] > _TRANSIENT_BURST_WINDOW_MS) {
    S._transientTimes.shift();
  }
  if (S._transientTimes.length > _TRANSIENT_BURST_LIMIT) {
    _fatalShutdown(
      1,
      `[FATAL] ${S._transientTimes.length} transient errors within ${_TRANSIENT_BURST_WINDOW_MS}ms ` +
      `(${(err && (err.code || err.errno)) || 'unknown'}) — hot error loop, exiting instead of spinning:`,
      err && (err.syscall || '')
    );
    return true;
  }
  return false;
}

function _startSdWatchdog() {
  if (S._sdWatchdogTimer) return;
  const intervalMs = S.sdNotify.watchdogIntervalMs(process.env);
  if (!intervalMs) return;
  S._sdWatchdogTimer = S._perfTracker.namedInterval('timer:sd-watchdog', () => {
    S.sdNotify.watchdog();
  }, intervalMs);
  if (typeof S._sdWatchdogTimer.unref === 'function') S._sdWatchdogTimer.unref();
}

function _startHostedSyncWorker() {
  if (S._hostedSyncWorker) return;
  try {
    // ONE options object, TWO consumers: the worker below and the fleet demand-probe
    // context registered just after it. Both need the same db, per-target credential, population
    // runtime and live control-link reader, so a second literal here would be a copy that could drift.
    const options = {
      env: process.env,
      db: S.dbModule, storageBrand: S._controlSnapshot,
      fetch: (url, init) => require('../../lib/peer-row-fetch').peerRowFetch(url, init), // row-pinned (self-signed LAN rows)
      // The machine probe's credential is chosen PER TARGET — the shared pool secret for
      // a pool member, the legacy env bearer for a box that never joined. The builder is injected
      // from here because lib/remote-machine-create.js requires lib/hosted-sync-worker.js (for
      // parseSyncPeers), so the worker requiring it back would close a lib/** dependency cycle
      // (dependency-lint ceiling 0).
      peerHeadersFor: (instanceId) => require('../../lib/remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {},
      // The machines this hub
      // holds a LIVE, READY control link to (its own outbound dials) are a third live source for the
      // SESSION scope, so a one-way fleet — where box→hub population interest never arrives and
      // `admittedPeerIds` stays `[]` — still gets probed and its health refreshed. Injected from here
      // for the same cycle reason as `peerHeadersFor` above: lib/remote-machine-link.js →
      // lib/remote-machine-create.js → lib/hosted-sync-worker.js, so the worker requiring it back
      // would close a lib/** dependency cycle (dependency-lint ceiling 0). Read lazily per call.
      liveControlLinkIds: () => require('../../lib/remote-machine-link').listLinks()
        .filter((l) => l && l.kind === 'control' && l.ready === true && !l.closed).map((l) => l.machineInstanceId).filter(Boolean),
      // The owner-set access-hub
      // bit is the SESSION scope's fourth-source gate beside `coordinator`. It is durable, owner-committed
      // state (lib/hub-role.js `currentHubRole().enabled`) — never a locally invented "I am a hub" — and
      // it is read lazily, so an owner enabling/disabling the hub applies from the next sweep. Threaded
      // through the SAME `options` object the demand-probe context (`createFleetDemandProbeContext`) is
      // built from, so the ambient sweep and the demand probe agree on the roster. Fails closed: a throw
      // or a non-`true` answer reads as "not a hub" (see `_coordinatorRoster`).
      isAccessHub: () => require('../../lib/hub-role').currentHubRole().enabled === true,
      // The machine
      // sweep's empty-scope alarm sink. The registry records `machine-sweep-scope-empty` through the
      // session diagnostics channel (the same wsOutbound.recordSessionDiagnostic the hosted-worker
      // teardown path above uses), and the empty session id names it as a hub-wide, not per-session,
      // observation. Injected here because the registry must not require server code.
      recordDiagnostic: (event, details) => wsOutbound.recordSessionDiagnostic('', event, details),
      // The boot timeline's
      // sweep witness — the resolved SESSION-scope size, once per sweep. Read from the worker (not
      // recomputed here) so the mark names exactly the scope the catalog leg was handed.
      onScope: (n) => { if (n > 0 && S.bootReach) S.bootReach.mark('sweep-scope-nonempty', `n=${n}`); },
      // The ACTUAL bounded population runtime. The sweep's ambient engines
      // (probe/catalog/fleet/brain) are scoped to its admitted peers, so a fleet of N hubs cannot
      // multiply background population work — and an unconfigured runtime admits nobody (zero work).
      population: () => S.populationRuntime,
      // The ACTUAL population data producer, read lazily like the two getters
      // around it (init/13 configures S.populationData either side of this start). Injected from here
      // so the worker names it EXPLICITLY: only an explicitly injected producer is start()/stop()ed by
      // the worker's own lifecycle, which is what fences an upload already in flight when the worker
      // stops. The worker still ticks nobody unless the runtime above reports a configured population.
      populationData: () => S.populationData,
      // The ACTUAL linear-history driver, read
      // lazily like the two getters around it. Injected from here so the worker names it EXPLICITLY —
      // only an explicitly injected producer is start()/stop()ed by the worker's own lifecycle, which
      // is what fences a page already in flight when the worker stops. It is ticked on the SAME
      // cadence as the native producer, in both loop variants, and only while the runtime above
      // reports a configured population (an unconfigured box does ZERO new history work).
      populationHistory: () => S.populationHistory,
      // Exception: the OLD bidirectional env loop may still run for an EXPLICIT
      // `CTM_SYNC_PEERS` entry — but ONLY on a GENUINELY known legacy node, i.e. the owner's own read
      // ACTUALLY completed and answered `configured: false, assignment: null`. An unreadable/malformed/
      // throwing cache proves nothing and admits nobody, a configured population is still superseded
      // FIRST (the worker checks that before this exception), and this is not a roster/trust-all
      // fallback: no env flag, no network field, no general registry permission.
      allowLegacySync: () => {
        try {
          const configuration = S.populationConfiguration;
          if (!configuration || typeof configuration.configurationStateKnown !== 'function'
            || typeof configuration.currentPopulationConfiguration !== 'function') return false;
          if (configuration.configurationStateKnown() !== true) return false;
          const view = configuration.currentPopulationConfiguration();
          return !!view && view.configured === false && view.assignment === null;
        } catch {
          return false; // expected: an unreadable configuration is never a licence for the old feed
        }
      },
      // The hub-role lifecycle reconciler
      // rides THIS worker's existing cadence — one pass per tick, in BOTH the peers loop and the
      // machines-only loop, even when the ambient scope is empty — so a restart resumes a durable
      // promoting/degraded/draining operation with no second timer and no per-machine loop. Injected
      // lazily (the boot ladder registers the controller below/above this start), and a failure is
      // reported as `machines.hubRole`, never folded into the sync verdict.
      reconcileHubRole: () => S.hubRoleLifecycle,
      // This machine's own minted id for the sweep's roster pull (a member never writes
      // its own row). Injected from here for the same cycle reason; read lazily so it is the id the
      // boot ladder actually minted, not a pre-DB guess.
      selfInstanceId: () => S._instanceIdentityAccess.getInstanceIdentity({ required: false })?.instanceId || '',
    };
    // The fleet
    // demand probe — the ONE on-demand machine sweep a fleet session list runs before it fans out, so
    // a member row learned with `health: 'unknown'`, or one whose stored url is this hub's own
    // `.localhost` ssh forward, is refreshed by the node that is about to dial it. Registered HERE,
    // from the SAME injected fields the ambient sweep uses (`lib/hosted-sync-worker.js`
    // `createFleetDemandProbeContext` reuses that sweep's own deps builder and session scope), and
    // held by the leaf lib/fleet-demand-probe.js, which lib/fleet-session-lists.js#resolveFleetDeps
    // reads lazily per request — a lib/** edge that closes no cycle (dependency-lint ceiling 0).
    require('../../lib/fleet-demand-probe').configureProduction(
      require('../../lib/hosted-sync-worker').createFleetDemandProbeContext(options),
    );
    const worker = S.startHostedSyncWorker(options);
    S._hostedSyncWorker = worker;
    // Late-bind the readiness kick to THIS worker's own catalog leg. The
    // boot-reach object was created in init/12.js (before this start); from here on, a cache settle,
    // an admission or a role/assignment write runs the sweep's catalog leg only, at the moment it
    // becomes true instead of at the next 15 s tick.
    if (S.bootReach) S.bootReach.setRefresher((reason) => worker.refreshCatalogsNow(reason));
    if (worker.started) console.log(`[sync] hosted sync worker started for ${worker.peers.length} peer(s)`);
  } catch (err) {
    console.error('[sync] hosted sync worker failed to start:', err.message);
  }
}

function _hostedSyncWorkerStatus() {
  try {
    if (!S._hostedSyncWorker) return { started: false };
    return typeof S._hostedSyncWorker.status === 'function' ? S._hostedSyncWorker.status() : S._hostedSyncWorker;
  } catch (err) {
    return { started: false, error: err.message || String(err) };
  }
}
// The configured-box outbox DRAIN is driven here, not inside
// pruneSyncOutbox's own owner call. Each batch is its own `runDbMutation` (db/init/02.js
// `drainSyncOutboxBatch`), and the loop yields the writer between batches with `setImmediate`. An
// unfinished sweep is resumed by a short unref'd timer, never by waiting the full 24 h. See
// lib/core-db-retention.js `drainSyncOutboxBatch`, which owns the PK-range DELETE.
const DRAIN_SWEEP_BUDGET_MS = 60 * 1000;
const DRAIN_RESUME_DELAY_MS = 5 * 60 * 1000;
const DRAIN_BATCH_ROWS_START = 50;
const DRAIN_BATCH_ROWS_MIN = 5;
const DRAIN_BATCH_ROWS_MAX = 200;

/**
 * ONE drain batch, dispatched on the LOW lane so an
 * interactive write always outranks a queued drain batch. `drainSyncOutboxBatch` is a `runDbMutation`
 * action, and `lib/db-owner-worker-client.js` takes the lane from the DISPATCH options (`priority:
 * 'low'`), not from the action name — the client Proxy's per-action `actionOptions` table
 * (server/parts/06-run-ctm.js) has no entry for it, so its default would be 'high'. `_runCtmDbWorkerOp`
 * is the same choke point every other part dispatches through, so this is the production path, not a
 * parallel one. When no owner worker is armed (in-process/local mode) the client Proxy runs the action
 * synchronously against the local handle, so fall back to it rather than leaving the sweep unrun.
 */
async function _drainSyncOutboxBatchLowLane(options) {
  try {
    return await runCtm._runCtmDbWorkerOp(
      'runDbMutation',
      { action: 'drainSyncOutboxBatch', args: [options] },
      { priority: 'low', requestClass: 'background' },
    );
  } catch (err) {
    if (err && err.code === 'CTM_DB_OWNER_WORKER_DISABLED') {
      // No owner worker: the client Proxy's local synchronous path runs the same bounded action.
      return S.dbModule.drainSyncOutboxBatch(options);
    }
    throw err; // RETHROW: any other failure is the caller's to report, not to route around
  }
}

/**
 * Drive the drain over `(0, cutoffSeq]`, one owner call per batch, until the range is
 * exhausted or DRAIN_SWEEP_BUDGET_MS of wall time is spent. `batchRows` adapts to the measured batch
 * time (>250 ms halves, <50 ms doubles) so one owner call stays short. Returns `{ done, ... }` — the
 * caller reschedules when `done` is false.
 */
async function _drainSyncOutboxSweep(cutoffSeq) {
  const startedAt = Date.now();
  const throughSeq = Math.max(0, Math.trunc(Number(cutoffSeq) || 0));
  let fromSeq = 0;
  let batchRows = DRAIN_BATCH_ROWS_START;
  let totalDeleted = 0;
  let batches = 0;
  let done = throughSeq <= 0;
  while (!done && Date.now() - startedAt < DRAIN_SWEEP_BUDGET_MS) {
    const batchStart = Date.now();
    const result = await _drainSyncOutboxBatchLowLane({ fromSeq, throughSeq, batchRows });
    const elapsed = Date.now() - batchStart;
    const deleted = Number(result?.deleted || 0);
    totalDeleted += deleted;
    batches += 1;
    fromSeq = Number(result?.nextFromSeq ?? throughSeq);
    done = result?.done === true || deleted === 0;
    if (elapsed > 250) batchRows = Math.max(DRAIN_BATCH_ROWS_MIN, Math.floor(batchRows / 2));
    else if (elapsed < 50) batchRows = Math.min(DRAIN_BATCH_ROWS_MAX, batchRows * 2);
    if (!done) await new Promise((resolve) => setImmediate(resolve));
  }
  const elapsedMs = Date.now() - startedAt;
  console.log(`[sync] outbox drain sweep: rows=${totalDeleted} batches=${batches} elapsed=${elapsedMs}ms done=${done}`);
  return { done, deleted: totalDeleted, batches, elapsedMs };
}

/** Resume an unfinished sweep after DRAIN_RESUME_DELAY_MS (unref'd), not in 24 h. */
function _scheduleSyncOutboxDrainResume(run) {
  if (S._syncOutboxDrainResumeTimer) clearTimeout(S._syncOutboxDrainResumeTimer);
  S._syncOutboxDrainResumeTimer = setTimeout(() => {
    S._syncOutboxDrainResumeTimer = null;
    void run();
  }, DRAIN_RESUME_DELAY_MS);
  if (typeof S._syncOutboxDrainResumeTimer.unref === 'function') S._syncOutboxDrainResumeTimer.unref();
}

// The population-history journal's COMPACTION sweep rides the SAME
// refresh timer as the outbox drain above, but behind the ONE release hold lib/core-db-retention.js
// owns (CORE_DB_RETENTION_RELEASED, still false). Each batch is its OWN owner call
// (`compactPopulationHistoryBatch`, db/init/02.js), dispatched on the LOW lane, with `setImmediate`
// between calls and a resume cursor — so no single call holds the core writer, and an unfinished sweep
// resumes on a short unref'd timer instead of waiting the full 24 h interval.
const COMPACTION_SWEEP_BUDGET_MS = 60 * 1000;
const COMPACTION_RESUME_DELAY_MS = 5 * 60 * 1000;
const COMPACTION_BATCH_ROWS = 50;
// The source list is ONE bounded read of the journal's own source-cursor table, hard-capped so a
// pathological pool can never make one sweep unbounded.
const COMPACTION_MAX_SOURCES = 64;

/**
 * ONE compaction batch, dispatched on the LOW lane exactly as the drain batch is — the
 * lane is chosen at DISPATCH time (`priority: 'low'`), so an interactive write always outranks a
 * queued maintenance batch. With no owner worker armed the client Proxy runs the same bounded action
 * synchronously against the local handle, so fall back to it rather than leaving the sweep unrun.
 */
async function _compactPopulationHistoryBatchLowLane(args) {
  try {
    return await runCtm._runCtmDbWorkerOp(
      'runDbMutation',
      { action: 'compactPopulationHistoryBatch', args: [args] },
      { priority: 'low', requestClass: 'background' },
    );
  } catch (err) {
    if (err && err.code === 'CTM_DB_OWNER_WORKER_DISABLED') {
      return S.dbModule.compactPopulationHistoryBatch(args);
    }
    throw err; // RETHROW: any other failure is the caller's to report, not to route around
  }
}

/** This pool's journal sources, ONE bounded read (the same handle the store owner writes). */
function _populationHistoryCompactionSources(poolId) {
  try {
    return S.dbModule.dbFor('population_history_entries').prepare(
      'SELECT source_instance_id FROM population_history_sources WHERE pool_id = ? ORDER BY source_instance_id LIMIT ?',
    ).all(String(poolId), COMPACTION_MAX_SOURCES).map((row) => String(row.source_instance_id || '')).filter(Boolean);
  } catch {
    return []; // expected: the journal schema may not exist yet on an unconfigured box — no sources
  }
}

/**
 * The three inputs `compactionGate` needs — the EFFECTIVE pool capability set, the roster
 * (the value stored by `persistPoolCapabilities`) plus the population configuration's cached
 * assignment/self (no IO). Anything missing, malformed or throwing yields a shape the DRIVER refuses
 * (`capabilities: null`, `roster: null` or `self: ''`), so an unreadable source fails CLOSED — a
 * member that may not be able to read a gapped journal must never have its rows compacted.
 */
function _populationHistoryCompactionGateInputs() {
  // Same key, same parse and same fail-closed direction as the retired `poolSupports` reader used to
  // (lib/sync-transcript-file.js, deleted with the transcript copy): ONE node-local setting, an
  // unreadable value reads as "no capabilities". The KEY comes from that module because it is still
  // the writer's home; nothing here ships a transcript.
  let capabilities = null;
  try { capabilities = S.dbModule?.getSetting?.(POOL_CAPABILITIES_SETTING, null); } catch { capabilities = null; /* expected: an unreadable setting is "no capabilities" */ }
  if (typeof capabilities === 'string') {
    try { capabilities = JSON.parse(capabilities); } catch { capabilities = null; /* expected: a legacy raw string that is not JSON is "no capabilities" */ }
  }
  // `null` (not `[]`) when unreadable: an empty array would still name nothing, so the driver's
  // `Array.isArray` guard is what fails closed — a roster that could not be read is "not capable".
  let roster = null;
  try {
    const assignment = S.populationConfiguration?.currentPopulationConfiguration?.()?.assignment || null;
    if (assignment && Array.isArray(assignment.coordinatorIds)) roster = assignment.coordinatorIds.map((id) => String(id));
  } catch { roster = null; /* expected: no pool file yet — the driver then refuses */ }
  let self = '';
  try { self = String(S.populationConfiguration?.selfInstanceId?.() || ''); } catch { self = ''; /* expected: no identity yet — the driver then refuses */ }
  return { capabilities: Array.isArray(capabilities) ? capabilities : null, roster, self };
}

/**
 * Run one compaction sweep over this pool's sources, one owner call per batch, resuming from
 * the stored cursor. Gated by the ONE release hold: while `CORE_DB_RETENTION_RELEASED` is false this
 * returns WITHOUT dispatching any op (and deletes nothing). Returns the driver's outcome.
 */
async function _runPopulationHistoryCompactionSweep() {
  // The gate FIRST: nothing below this line runs — not even a source read — while the hold is set.
  if (!retentionReleased()) return { ok: true, deleted: 0, batches: 0, done: true, skipped: 'retention_not_released' };
  let poolId = '';
  try { poolId = String(S.populationConfiguration?.activePoolId?.() || ''); } catch { poolId = ''; /* expected: no pool file yet */ }
  if (!poolId) return { ok: true, deleted: 0, batches: 0, done: true, skipped: 'no_pool' };
  const sources = _populationHistoryCompactionSources(poolId);
  // The capability gate. A pool whose effective set does not advertise `history_gaps_v1`
  // (or whose capability source could not be read) is refused here, before any dispatch.
  const gateInputs = _populationHistoryCompactionGateInputs();
  const outcome = await runCompactionBatchSweep({
    dispatch: _compactPopulationHistoryBatchLowLane,
    poolId,
    sources,
    resumeFrom: S._populationHistoryCompactionCursor || null,
    budgetMs: COMPACTION_SWEEP_BUDGET_MS,
    batchRows: COMPACTION_BATCH_ROWS,
    released: true, // the gate above already proved the hold is clear; the op re-checks it too
    capabilities: gateInputs.capabilities === null ? undefined : gateInputs.capabilities,
    roster: gateInputs.roster,
    self: gateInputs.self,
  });
  S._populationHistoryCompactionCursor = outcome.resumeFrom || null;
  if (outcome.deleted || outcome.batches) {
    console.log(`[sync] population history compaction sweep: rows=${outcome.deleted} batches=${outcome.batches} done=${outcome.done}`);
  }
  return outcome;
}

/** Resume an unfinished compaction sweep after COMPACTION_RESUME_DELAY_MS (unref'd). */
function _schedulePopulationHistoryCompactionResume(run) {
  if (S._populationHistoryCompactionResumeTimer) clearTimeout(S._populationHistoryCompactionResumeTimer);
  S._populationHistoryCompactionResumeTimer = setTimeout(() => {
    S._populationHistoryCompactionResumeTimer = null;
    void run();
  }, COMPACTION_RESUME_DELAY_MS);
  if (typeof S._populationHistoryCompactionResumeTimer.unref === 'function') S._populationHistoryCompactionResumeTimer.unref();
}

function _scheduleSyncOutboxReconciliation() {
  // Same "peers configured" gate as db.js's _syncFeatureEnabled and the worker
  // start gate — CTM_HYBRID_SYNC_ENABLED is retired (no raw read of it anywhere outside docs).
  //
  // The gate stays on the legacy RECONCILE (with no peer there is nothing to
  // reconcile), but the two RETENTION sweeps below are the whole point of this timer and must run on
  // EVERY box — including one with no peer configured, where `sync_outbox` would otherwise grow
  // unbounded with nothing ever deleted. So the bound takes effect at the next restart with
  // no config change. Each sweep decides for itself whether it has work: `pruneSyncOutbox` falls back
  // to its content-based floor when no consumer watermark exists, and
  // `prunePopulationHistoryRetention` reports a refusal instead of guessing.
  const hasPeers = !!S.parseSyncPeers(process.env).length;
  const run = async () => {
    if (hasPeers) {
      try {
        await S.dbModule.reconcileSyncOutbox?.({
          limit: Math.max(1, Number(process.env.CTM_SYNC_RECONCILE_LIMIT) || 500),
        });
      } catch (err) {
        console.error('[sync] outbox reconciliation failed:', err.message || String(err));
      }
    }
    let retention = null;
    try {
      retention = await S.dbModule.pruneSyncOutbox?.();
    } catch (err) {
      console.error('[sync] outbox retention failed:', err.message || String(err));
    }
    // pruneSyncOutbox only REPORTS the drain (it no longer deletes inside its own owner call).
    // Drive it here — one short owner call per batch, yielding the writer between batches — and
    // reschedule a follow-up sweep (unref'd) when the wall budget runs out before the range is done.
    if (retention && retention.drainPending) {
      try {
        const outcome = await _drainSyncOutboxSweep(retention.drainCutoffSeq);
        if (!outcome.done) _scheduleSyncOutboxDrainResume(run);
      } catch (err) {
        // A batch dispatched at `requestClass: 'background'` is REFUSED while the box is shedding load
        // (lib/load-pressure.js `canRunDbOwnerProducer`), which is the normal, transient state on the
        // loaded box this sweep exists to protect — so a failed sweep is retried on the same unref'd
        // timer rather than left to the 24 h interval. Every other cause is retried the same way; a
        // permanent one costs one owner call per DRAIN_RESUME_DELAY_MS, never a hot loop.
        console.error('[sync] outbox drain failed:', err.message || String(err));
        _scheduleSyncOutboxDrainResume(run);
      }
    }
    // The linear history journal's bound rides the same timer, reached through the store module
    // directly: it is not on the db module's exported surface (db/init/02.js's allowlist is not this
    // lane's to edit — reported instead). Its own try/catch, so a failure on one never silences the
    // other, and a refusal is REPORTED rather than silently growing the table.
    try {
      const outcome = populationHistoryStore.prunePopulationHistoryRetention(
        S.dbModule.dbFor('population_history_entries'), {},
      );
      if (outcome && outcome.skipped) {
        console.warn(`[sync] population history retention: ${outcome.skipped} (${outcome.reason || 'no reason given'})`);
      }
    } catch (err) {
      console.error('[sync] population history retention failed:', err.message || String(err));
    }
    // The journal COMPACTION sweep rides the SAME timer. It is held behind the one release
    // constant (its own gate, above) and reuses the same rule; the REFUSING prefix prune above stays
    // as a guard (a prefix delete is never done), so the two never overlap on the same rows. A failed
    // sweep is retried on the same unref'd resume timer, never a hot loop — same reasoning as the drain.
    try {
      const outcome = await _runPopulationHistoryCompactionSweep();
      if (outcome && !outcome.done && outcome.resumeFrom) _schedulePopulationHistoryCompactionResume(run);
    } catch (err) {
      console.error('[sync] population history compaction failed:', err.message || String(err));
      _schedulePopulationHistoryCompactionResume(run);
    }
  };
  if (!S._syncOutboxReconcileTimer) {
    S._syncOutboxReconcileTimer = setTimeout(run, Math.max(1000, Number(process.env.CTM_SYNC_RECONCILE_BOOT_DELAY_MS) || 30000));
    if (typeof S._syncOutboxReconcileTimer.unref === 'function') S._syncOutboxReconcileTimer.unref();
  }
  if (!S._syncOutboxReconcileInterval) {
    S._syncOutboxReconcileInterval = S._perfTracker.namedInterval('timer:sync-outbox-reconcile', run, Math.max(60 * 1000, Number(process.env.CTM_SYNC_RECONCILE_INTERVAL_MS) || 24 * 60 * 60 * 1000));
    if (typeof S._syncOutboxReconcileInterval.unref === 'function') S._syncOutboxReconcileInterval.unref();
  }
}

function _healthBuildInfo() {
  return S.readBuildInfo({ env: process.env });
}

function _sendLivez(res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    status: 'live',
    uptime: Math.floor((Date.now() - S._ctmStartTime) / 1000),
    build: _healthBuildInfo(),
  }));
}

async function _sendReadyz(res) {
  try {
    const [ctx, conversationImport] = await Promise.all([
      apiInstance._buildHostedRuntimeContext(),
      notifyConversation._readConversationImportDiagnosticsOffThread('', { timeoutMs: 500 }),
    ]);
    const ready = !S._isShuttingDown && !!ctx.hostedReadiness?.ok && !!ctx.instance?.ctm?.running;
    const coopJobs = S._coopScheduler?.statusReport?.() || [];
    const quarantinedJobs = coopJobs.filter((job) => job.quarantined).map((job) => job.name);
    const starvedJobs = coopJobs
      .filter((job) => Number(job.lastStarvationAt || 0) > Number(job.lastProductiveAt || 0))
      .map((job) => job.name);
    const parkedCount = Number(conversationImport?.aggregate?.reindexParkedSources || 0);
    const integrityViolations = Number(conversationImport?.aggregate?.integrityAudit?.violations || 0);
    const projectionStatus = quarantinedJobs.length > 0 || parkedCount > 0 || integrityViolations > 0
      ? 'degraded'
      : (starvedJobs.length > 0 ? 'warning' : 'ok');
    const projectionReasons = [
      ...quarantinedJobs.map((job) => `${job}: quarantined`),
      ...starvedJobs.map((job) => `${job}: starved`),
      ...(parkedCount > 0 ? [`${parkedCount} reindex debt session(s) parked`] : []),
      ...(integrityViolations > 0 ? [`${integrityViolations} conversation integrity audit violation(s)`] : []),
    ];
    res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: ready,
      status: S._isShuttingDown ? 'draining' : (ready ? 'ready' : 'not_ready'),
      draining: S._isShuttingDown,
      build: _healthBuildInfo(),
      details: {
        conversationImport: conversationImport?.aggregate || {
          unavailable: true,
          reason: conversationImport?.reason || 'diagnostics_unavailable',
        },
        // Surface the ctm-db-worker's existing publication backoff (previously invisible
        // outside logs) plus the new OOM batch-halving state, so an operator can see WHY
        // harvest/publication is slow/behind without grepping for "[ctm-db-worker]".
        ctmDbWorker: {
          degraded: checkpointWal._isDbWorkerDegraded(),
          publicationBackoff: S._conversationUpdateOutboxBackoff.getStatus(),
          publicationState: S._conversationUpdateOutboxState,
          oomBackoff: S._dbWorkerOomBackoff.getStatus(),
          batchSizes: {
            harvestMaxFiles: S._dbWorkerOomBackoff.getBatchSize(
              'harvestMaxFiles', Number(S.serverConfig.CTM_HARVEST_MAX_FILES_PER_RUN) || 2, 1,
            ),
            pendingUpdatesLimit: S._dbWorkerOomBackoff.getBatchSize(
              'pendingUpdatesLimit', Number(S.serverConfig.CTM_PENDING_CONVERSATION_UPDATES_LIMIT) || 100, 10,
            ),
          },
        },
        conversationProjection: {
          status: projectionStatus,
          reasons: projectionReasons,
          quarantinedJobs,
          starvedJobs,
          parkedSessions: parkedCount,
          integrityAudit: conversationImport?.aggregate?.integrityAudit || null,
          coopJobs,
        },
      },
      checks: (ctx.hostedReadiness?.checks || []).map((check) => ({
        id: check.id,
        status: check.status,
      })).concat([{ id: 'conversation_projection', status: projectionStatus }]),
    }));
  } catch (e) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: false,
      status: S._isShuttingDown ? 'draining' : 'not_ready',
      draining: S._isShuttingDown,
      error: e.message || 'readiness_failed',
      build: _healthBuildInfo(),
    }));
  }
}

// --- Hooks API & Executor ---
function apiListHooks(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(S.dbModule.listHooks()));
}

function apiCreateHook(req, res) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 65536) req.destroy(); });
  req.on('end', async () => {
    try {
      const { event, action_type, action_config, filter } = JSON.parse(body);
      if (!event || !action_type) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'event and action_type required' }));
      }
      const validEvents = ['session:created', 'session:exited', 'session:output', 'session:crashed', 'session:restarted', 'session:attached', 'session:detached', 'session:idle', 'session:waiting', 'session:renamed'];
      if (!validEvents.includes(event)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid event. Valid: ' + validEvents.join(', ') }));
      }
      const validActions = ['webhook', 'ws-notify', 'log'];
      if (!validActions.includes(action_type)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid action_type. Valid: ' + validActions.join(', ') }));
      }
      const id = await S.dbModule.createHook(event, action_type, action_config || {}, filter);
      _rebuildHookListeners();
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, event, action_type }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

async function apiDeleteHook(req, res) {
  const id = parseInt(req.url.split('/').pop(), 10);
  if (!id) { res.writeHead(400); return res.end('Invalid hook id'); }
  await S.dbModule.deleteHook(id);
  _rebuildHookListeners();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ deleted: id }));
}
function _rebuildHookListeners() {
  if (S._hookListenerCleanup) { S._hookListenerCleanup(); S._hookListenerCleanup = null; }
  const hooks = S.dbModule.listHooks().filter(h => h.enabled);
  if (!hooks.length) return;
  const byEvent = {};
  for (const h of hooks) {
    if (!byEvent[h.event]) byEvent[h.event] = [];
    byEvent[h.event].push(h);
  }
  const listeners = [];
  for (const [event, eventHooks] of Object.entries(byEvent)) {
    // Block webhook and ws-notify for high-frequency output events (would spam/DoS)
    const filtered = event === 'session:output'
      ? eventHooks.filter(h => h.action_type === 'log')
      : eventHooks;
    if (!filtered.length) continue;
    const listener = (data) => {
      for (const hook of filtered) {
        try { _executeHook(hook, data); } catch {}
      }
    };
    S.sessionEvents.on(event, listener);
    listeners.push({ event, listener });
  }
  S._hookListenerCleanup = () => {
    for (const { event, listener } of listeners) {
      S.sessionEvents.off(event, listener);
    }
  };
}

function _executeHook(hook, data) {
  const config = typeof hook.action_config === 'string' ? JSON.parse(hook.action_config) : hook.action_config;
  switch (hook.action_type) {
    case 'log':
      console.log('[hook:' + hook.event + ']', JSON.stringify(data));
      break;
    case 'ws-notify': {
      const payload = JSON.stringify({ type: 'hook', event: hook.event, data });
      for (const [, session] of S.sessions) {
        for (const client of session.clients) {
          if (client.readyState === 1) wsOutbound._wsSend(client, payload);
        }
      }
      break;
    }
    case 'webhook': {
      const url = config.url;
      if (!url) return;
      fetch(url, {
        method: config.method || 'POST',
        headers: { 'Content-Type': 'application/json', ...(config.headers || {}) },
        body: JSON.stringify({ event: hook.event, data, timestamp: new Date().toISOString() }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
      break;
    }
  }
}

// EVERY GET path that reports whether
// Memda is up — /api/services/status, /api/instance/manifest, /api/instance/sync-status and the
// hosted runtime context behind /readyz, setup-status and friends — passes { snapshot: true } and
// gets the supervisor's cached status (revalidated with kill(pid, 0), single-flight on a miss)
// instead of running kill-authority discovery — a whole-table `ps` — on every request. The default
// getStatus() is left to the paths that need fresh ownership: kill and repair (lib/memda-repair.js)
// and the memda-bridge unavailable context (getMemdaSupervisorStatus), which is a failure path.
async function _getMemdaStatusSafe({ snapshot = false } = {}) {
  let memdaStatus;
  try {
    memdaStatus = snapshot
      ? await S.memdaSupervisor.getStatusSnapshot()
      : await S.memdaSupervisor.getStatus();
  } catch (err) {
    memdaStatus = { running: false, pid: null, error: err.message };
  }
  return memdaStatus;
}

// A re-entrant manifest build: the build reads caches whose refreshes can (through plugins and
// seams) build the manifest again. A re-entered build is answered with the last COMPLETE manifest
// (or a throw every caller already catches), never a second nested build; the first re-entry logs
// its stack once, so the cycle is named.
let _manifestBuildDepth = 0;
let _lastBuiltManifest = null;
let _manifestReentryLogged = false;
function _buildInstanceManifest(memdaStatus, ctmUptime) {
  if (_manifestBuildDepth > 0) {
    if (!_manifestReentryLogged) {
      _manifestReentryLogged = true;
      const limit = Error.stackTraceLimit;
      try {
        Error.stackTraceLimit = 120;
        console.error('[instance-manifest] re-entered while building (served the last manifest):', new Error('manifest re-entry').stack);
      } catch { /* expected: diagnostics must never break the build */ } finally { Error.stackTraceLimit = limit; }
    }
    if (_lastBuiltManifest) return _lastBuiltManifest;
    throw new Error('instance manifest re-entered before the first build completed');
  }
  _manifestBuildDepth += 1;
  try {
    _lastBuiltManifest = _buildInstanceManifestOnce(memdaStatus, ctmUptime);
    return _lastBuiltManifest;
  } finally {
    _manifestBuildDepth -= 1;
  }
}

function _buildInstanceManifestOnce(memdaStatus, ctmUptime) {
  const manifest = require('../../lib/instance-manifest-runtime').buildServerInstanceManifest({
    db: S.dbModule,
    serverConfig: S.serverConfig,
    configDir: S.CONFIG_DIR,
    host: S.HOST,
    bindPolicy: S.BIND_POLICY,
    hostname: S.HOSTNAME,
    build: _healthBuildInfo(),
    port: S.PORT,
    memdaPort: S.MEMDA_PORT,
    pid: process.pid,
    uptimeSeconds: ctmUptime,
    memdaStatus,
    allowedOrigins: S.parseAllowedOrigins(S.serverConfig.CTM_ALLOWED_ORIGINS || ''),
    goliveSummary: S._goliveManifestSummaryCache,
    golivePlan: S._golivePlanCache,
    observedOrigin: S._lastMicrosoftTunnelOrigin,
    nowMs: Date.now(),
    // The machine-owned settings come from the in-memory cache (lib/machine-self.js),
    // never a DB read on the manifest/ETag path.
    machineSelf: require('../../lib/machine-self').current(),
    // The additive hub
    // block, from the CACHED role (lib/hub-role.js) — never a DB read on the manifest/ETag path. The
    // runtime forwards it to the pure builder (lib/instance-manifest.js#normalizeHubRoleBlock), and
    // the deployment `role`/`primary` fields above keep their own meaning.
    hubRole: _hubRoleForManifest(),
  });
  // The manifest a peer's probe reads carries THIS process's incarnation, next to
  // `ctm.pid` (additive — an old peer ignores it). It is the proof the sweep uses to tell the
  // announcing process from a NEW one: see lib/machine-planned-restart.js#stepPlannedRestart. Set on
  // the built manifest because the pure builder (lib/instance-manifest.js) takes a fixed field set.
  manifest.ctm.incarnation = require('../../lib/process-incarnation').INCARNATION;
  return manifest;
}

/**
 * The additive hub block's inputs — the CACHED role (lib/hub-role.js) plus the
 * two runtime observations, when the boot ladder has registered them: the lifecycle's OBSERVED
 * readiness (`{state, ready, reason, observedAt}`) and the data producer's readiness snapshot. Both are
 * reads of ALREADY-CACHED singletons — no DB, no I/O, no timer, no new fetch — and the pure manifest
 * builder (lib/instance-manifest.js#normalizeHubRoleBlock) keeps only the four whitelisted fields, so
 * no actor, operation id, request id, vector, payload or secret can reach the manifest.
 *
 * A snapshot that is missing or unreadable is simply ABSENT: the block then keeps its exact legacy
 * shape instead of claiming a readiness it cannot prove.
 */
function _hubRoleForManifest() {
  const role = require('../../lib/hub-role').currentHubRole();
  const observed = _hubObservedSnapshot();
  const data = _hubDataSnapshot();
  const phoneOrigin = _phoneOriginFact();
  const phoneUrlReadiness = _phoneUrlReadiness();
  return {
    ...role,
    ...(observed ? { observed } : {}),
    ...(data ? { data } : {}),
    ...(phoneOrigin ? { phoneOrigin } : {}),
    ...(phoneUrlReadiness ? { phoneOriginReadiness: phoneUrlReadiness } : {}),
  };
}

/**
 * THIS machine's phone-URL READINESS fact — "can this box hold the phone
 * URL?" (`{ready, reason, checkedAt}`), the answer the switch preflight reads about a TARGET and every
 * hub renders on the standby's card. It is built by the readiness module from ALREADY-CACHED
 * singletons (the follow feature flag and the relay policy the follow last read — lib/phone-url-
 * readiness.js#localPhoneUrlReadiness), so there is no DB read, no I/O and no timer on the manifest
 * path, exactly like `_phoneOriginFact` beside it. `null` (pre-boot / an unreadable module) publishes
 * nothing, and the pure builder (lib/instance-manifest.js#normalizeHubRoleBlock) bounds whatever is
 * handed over.
 */
function _phoneUrlReadiness() {
  try {
    return require('../../lib/phone-url-readiness').localPhoneUrlReadiness(Date.now());
  } catch {
    return null; // expected: pre-boot / an unreadable readiness module claims nothing about the phone URL
  }
}

/**
 * The phone-origin follow's verdict as the compact FLEET FACT, so the fact
 * is published in the manifest's additive `hub` block and every hub can render the coordinator's card
 * without a new transport. Both reads are of the process's ALREADY-CACHED singletons — the follow
 * instance its own module publishes at boot (lib/phone-origin-follow.js#setActiveFollow) and the
 * memoized instance identity — so there is no DB read, no I/O, no timer and no fetch on the manifest
 * path. `null` (no follow wired yet, or it has never ticked) publishes nothing, and the pure builder
 * (lib/instance-manifest.js#normalizeHubRoleBlock) bounds whatever is handed over.
 */
function _phoneOriginFact() {
  try {
    const follow = require('../../lib/phone-origin-follow');
    const identity = require('../../lib/instance-identity-access').getInstanceIdentity({ required: false });
    return follow.phoneOriginFact(follow.activePhoneOriginStatus(), Date.now(), (identity && identity.instanceId) || '');
  } catch {
    return null; // expected: pre-boot / an unreadable follow claims nothing about the phone URL
  }
}

/** The lifecycle's last OBSERVED readiness, or null (no controller yet / unreadable). */
function _hubObservedSnapshot() {
  try {
    const lifecycle = S.hubRoleLifecycle;
    const snapshot = lifecycle && typeof lifecycle.snapshot === 'function' ? lifecycle.snapshot() : null;
    const observed = snapshot && snapshot.observed;
    return observed && typeof observed === 'object' ? observed : null;
  } catch {
    return null; // expected: pre-boot / an unreadable controller claims nothing
  }
}

/**
 * The COMBINED data readiness snapshot, or null. Handed over VERBATIM on purpose: the pure builder
 * normalizes `{ready, reason, mode, observedAt}` and reads the COMBINED `observedAt` (the MIN of the
 * two producers' last REAL observations, `null` until both have one) rather than either getter's wall
 * clock, so a read that observed nothing cannot churn the manifest ETag.
 *
 * This is the combined answer over the native producer AND
 * the linear history driver. Publishing the native half alone would let a box whose history feed is
 * still catching up (or has moved to a different assignment digest) advertise `ready: true`, which is
 * exactly the false fleet-complete claim the combiner exists to prevent.
 */
function _hubDataSnapshot() {
  try {
    if (typeof S.populationDataReadiness === 'function') return S.populationDataReadiness();
    const producer = S.populationData;
    return producer && typeof producer.snapshot === 'function' ? producer.snapshot() : null;
  } catch {
    return null; // expected: an unreadable readiness getter claims nothing
  }
}
exports.refreshSessionBranch = refreshSessionBranch;
exports.refreshSessionBranchById = refreshSessionBranchById;
exports._scheduleBranchRecheck = _scheduleBranchRecheck;
exports._sessionIsHosted = _sessionIsHosted;
exports._quiesceSessionsForProcessExit = _quiesceSessionsForProcessExit;
exports.shutdown = shutdown;
exports._runFatalShutdownSteps = _runFatalShutdownSteps;
exports._fatalShutdown = _fatalShutdown;
exports._fatalExitDoor = _fatalExitDoor;
exports._runFatalShutdownWithDeadline = _runFatalShutdownWithDeadline;
exports.FATAL_SHUTDOWN_DEADLINE_MS = FATAL_SHUTDOWN_DEADLINE_MS;
exports._isTransientError = _isTransientError;
exports._recordTransientAndMaybeDie = _recordTransientAndMaybeDie;
exports._startSdWatchdog = _startSdWatchdog;
exports._startHostedSyncWorker = _startHostedSyncWorker;
exports._hostedSyncWorkerStatus = _hostedSyncWorkerStatus;
exports._scheduleSyncOutboxReconciliation = _scheduleSyncOutboxReconciliation;
// Exported so the gate wiring is testable without booting the whole
// scheduler — the reader and the sweep both fail closed, and tests must be able to prove it.
exports._populationHistoryCompactionGateInputs = _populationHistoryCompactionGateInputs;
exports._runPopulationHistoryCompactionSweep = _runPopulationHistoryCompactionSweep;
exports._healthBuildInfo = _healthBuildInfo;
exports._sendLivez = _sendLivez;
exports._sendReadyz = _sendReadyz;
exports.apiListHooks = apiListHooks;
exports.apiCreateHook = apiCreateHook;
exports.apiDeleteHook = apiDeleteHook;
exports._rebuildHookListeners = _rebuildHookListeners;
exports._executeHook = _executeHook;
exports._getMemdaStatusSafe = _getMemdaStatusSafe;
exports._buildInstanceManifest = _buildInstanceManifest;
exports._hubRoleForManifest = _hubRoleForManifest;
exports._phoneOriginFact = _phoneOriginFact;
exports._phoneUrlReadiness = _phoneUrlReadiness;
