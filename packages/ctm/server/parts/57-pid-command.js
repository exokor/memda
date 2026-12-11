const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const checkpointWal = require('./10-checkpoint-wal');
const recordRuntime = require('./14-record-runtime');
const scheduleRecent = require('./17-schedule-recent');
const loadMessages = require('./23-load-messages');
const stateSync = require('./27-state-sync');
const waitState = require('./30-wait-state');
const resolveMemda = require('./31-resolve-memda');
const apiResume = require('./34-api-resume');
const pactiveSession = require('./42-active-session');
const sessionPayload = require('./44-session-payload');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');
const apiInstance = require('./48-api-instance');
const papiCapabilities = require('./50-api-capabilities');
const prestoreTask = require('./53-restore-task');
const createHost = require('./56-create-host');
const hostAdoptionMetrics = require('../../lib/host-adoption-metrics'); // recordRestoreRevive, the revive id+reason recorder the restore loop shares with 55-set-deferred
// Open the
// boot-restore window where the server's restore module loads (the module-load anchor, on the
// server entry, so a unit test that requires the relay without booting a server never
// has a window), and close it where the restore finishes: the empty-restore branch, or the end of the restore
// loop (every startup task has had its adopt attempted). The relay (server/init/14.js) is created after this part is required, so its drain always
// runs inside the window.
const bootRestore = require('../../lib/boot-restore-state');
bootRestore.markBootRestoreStarted();
const path = require('path');
const os = require('os');
const RESTORE_MISSING_STARTUP_TASK_DIAGNOSTIC_CAP = 20;
const RECONCILE_PROBE_CONCURRENCY = 4;



// Registry pids are untrusted; verify the process command asynchronously before signalling.
function _pidCommandLooksLikeSessionHost(pid) {
  return new Promise((resolve) => {
    S.execFileCb('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }, (err, stdout) => {
      if (err) { resolve(false); return; }
      resolve(/session-host-process(\.js)?|session-host-pool-process(\.js)?/.test(String(stdout || '')));
    });
  });
}

// Best-effort orphan-host shutdown: prefer its socket; use verified-pid SIGTERM as fallback.
async function _shutdownOrphanHost(record) {
  // Ownership + pid-reuse refusal, decided and logged by lib/host-registry.js.
  const refusal = await require('../../lib/host-registry').refuseUnprovenHostSignal(record, require('../../lib/data-dir').getDataDir(), { checkStart: true });
  if (refusal) return refusal;
  if (S._ownerRecovery.protectsHost(record.hostId)) return false;
  S.sessionHostManager.expectHostExit(record.hostId);
  const net = require('node:net'); const { encodeFrame } = require('../../lib/host-control-protocol');
  const msg = record.kind === 'pool' ? { type: 'shutdown-all', intent: 'user' } : { type: 'shutdown', intent: 'user' };
  await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (settled) return; settled = true; resolve(result); };
    let conn;
    try { conn = net.createConnection(record.socketPath); }
    catch { finish(false); return; }
    const timer = setTimeout(() => { try { conn.destroy(); } catch { /* expected: already gone */ } finish(false); }, 300);
    conn.on('connect', () => {
      try { conn.write(encodeFrame(msg), () => { clearTimeout(timer); conn.destroy(); finish(true); }); }
      catch { clearTimeout(timer); finish(false); }
    });
    conn.on('error', () => { clearTimeout(timer); finish(false); });
  });
  if (await S.waitForProcessExit(record.pid, { isAlive: S._isProcessAlive, timeoutMs: 1500 })) return true;
  const verified = await _pidCommandLooksLikeSessionHost(record.pid);
  if (!verified) {
    console.warn(`[boot-reconcile] orphan-host force termination skipped -- pid ${record.pid} for hostId=${record.hostId} does not verify as a session-host process`);
    return false;
  }
  try { process.kill(record.pid, 'SIGTERM'); } catch { /* expected: already gone */ }
  if (await S.waitForProcessExit(record.pid, { isAlive: S._isProcessAlive, timeoutMs: 2000 })) return true;
  try { process.kill(record.pid, 'SIGKILL'); } catch { /* expected: already gone */ }
  return S.waitForProcessExit(record.pid, { isAlive: S._isProcessAlive, timeoutMs: 1000 });
}
function _evacuateStalledHostSafe(v) { S._evacuateStalledHost(v.hostId, v).catch((e) => S.errorSink.report('host-evacuate', e, { hostId: v.hostId })); }

// The 8-char session ids a
// removed host carried, as one log field. A guarded restart's preflight listed a session under
// `willAdopt`, the boot then found its host `stale-record` and revived the session instead --
// and the only line about it named the HOST (`stale host pool-1512308 ... reason=stale-record`),
// never the sessions that lost their home, so nothing could be joined against the ledger's
// `revived` count. Pure and exported so the format is pinned without booting a host.
function _formatCarriedSessionIds(sessionIds) {
  if (!Array.isArray(sessionIds) || !sessionIds.length) return '';
  return sessionIds.map((id) => String(id == null ? '' : id).slice(0, 8)).filter(Boolean).join(',');
}

async function _reconcileSurvivingHostsForRestore(startupTasks) {
  const aliveHostIndex = new Map();
  const hostRecordsById = new Map(); const threadpoolByHostId = new Map(); // Adopted hosts' state-reply threadpool snapshots, keyed by hostId
  // sessionId -> why the host that carried it was removed. Every session whose host
  // did not survive (stale record, unprobeable pid, orphan, crash cap) is named here, and the
  // restore loop reads it to say WHY the session it revived has no live host. Probe-derived
  // `matching` ids are truth; an orphan record's own `sessionIds` is only the registry HINT.
  const killedSessionReasons = new Map();
  const dataDir = require('../../lib/data-dir').getDataDir();
  // Crash cap: >= 3 unexpected host deaths inside the trailing 10-
  // minute window means the topology itself is unhealthy right now -- skip
  // adoption for this WHOLE boot (every task falls through to its existing
  // eager/defer/revive classification) rather than re-discovering and
  // re-adopting the same flapping host. Automatic, no flag: the next boot
  // re-evaluates the (pruned) window and adopts normally once it clears.
  try {
    const deaths = await S._readHostCrashes(dataDir);
    if (S._isHostCrashCapTripped(deaths, Date.now())) {
      S._hostAdoptionRollup.recordCrashCapTripped(deaths.length);
      // Lingering hosts are shut down FIRST (two CLIs on one transcript is worse than churn).
      console.warn(`  [boot-reconcile] host crash cap tripped (${deaths.length} unexpected host death(s) in the trailing window) — using the revive tier for every session this boot; shutting down lingering hosts first`);
      try {
        const killedRecords = await S._restartOutcomeTruth.killHostsForCrashCap({ records: await S._listHostRecords(dataDir), rollup: S._hostAdoptionRollup, isAlive: S._isProcessAlive, shutdownHost: _shutdownOrphanHost,
          removeRecord: (r) => S._removeHostRecordFile(dataDir, r.hostId), skip: (r) => r.serverBootId === S._serverBootId || S.sessionHostManager.ownsHostId(r.hostId), errorSink: S.errorSink });
        for (const r of killedRecords) for (const sessionId of (Array.isArray(r.sessionIds) ? r.sessionIds : [])) killedSessionReasons.set(String(sessionId), 'crash-cap');
      } catch (e) { S.errorSink.report('boot-reconcile:crash-cap-kill', e); }
      S._restartOutcomeTruth.recordCrashCapRows({ recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, startupTasks, deaths }); return { aliveHostIndex, hostRecordsById, threadpoolByHostId, killedSessionReasons };
    }
  } catch (e) {
    S.errorSink.report('boot-reconcile:read-host-crashes', e);
  }
  let records;
  try {
    records = await S._listHostRecords(dataDir);
  } catch (e) {
    S.errorSink.report('boot-reconcile:list-host-records', e);
    return { aliveHostIndex, hostRecordsById, threadpoolByHostId, killedSessionReasons };
  }
  if (!records.length) return { aliveHostIndex, hostRecordsById, threadpoolByHostId, killedSessionReasons };
  const startupSessionIds = new Set(startupTasks.map((t) => t.session_id));
  const aliveHosts = []; // { record, matching } per probed-alive host; indexed AFTER all probes, hostId order
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= records.length) return;
      const record = records[i];
      // A record can be THIS very boot's own freshly-prewarmed pool -- it writes
      // sessionIds:[] on 'ready', which trivially satisfies the orphan sweep's no-intersection test
      // below. Never sweep our own host: check serverBootId against this boot's own _serverBootId
      // (adoptHost always rewrites it to the adopting boot's id) and whether the manager owns it.
      if (record.serverBootId === S._serverBootId || S.sessionHostManager.ownsHostId(record.hostId)) {
        continue;
      }
      // Ownership is also an ADOPTION gate -- a copied record whose pid is alive
      // with matching session ids would be adopted with no kill path involved. Never dial it.
      if (!require('../../lib/host-registry').isOwnedHostRecord(record, dataDir)) {
        console.log(`[boot-reconcile] foreign host record ${record.hostId} (pid=${record.pid}) — not ours; not dialing, not adopting, removing record`);
        try { await S._removeHostRecordFile(dataDir, record.hostId); } catch (e) { S.errorSink.report('boot-reconcile:remove-host-record', e); }
        try { await S._unlinkSocketIfWithinRegistry(dataDir, record.socketPath); } catch (e) { S.errorSink.report('boot-reconcile:unlink-socket', e, { hostId: record.hostId }); }
        continue;
      }
      let matching = []; let probed = { alive: false, reason: 'dial-error' };
      try { // ONE stall-credited dial; adoptHost reuses its live connection.
        const dialed = await S.sessionHostManager.dialHostState(record);
        // fix: membership from the probe's ACTUAL running state, never the
        // registry hint -- a stale record.sessionIds must not claim another host's session.
        matching = dialed.ok ? S._hostReconcileMembership.runningSessionIds(dialed.state).filter((id) => startupSessionIds.has(id)) : [];
        probed = dialed.ok ? { alive: true, reason: dialed.decision.reason, upgrade: dialed.decision.upgrade, hostClosureHash: dialed.decision.hostClosureHash, diskClosureHash: dialed.decision.diskClosureHash, state: dialed.state } : { alive: false, reason: dialed.reason };
      } catch (e) { S.errorSink.report('boot-reconcile:probe', e, { hostId: record.hostId }); }
      if (!probed.alive) {
        // A failed probe does not mean the pid is dead (a protocol mismatch on a live host
        // fails it too) and abandoning a live host makes the revive tier spawn a SECOND CLI: shut it down first, unless refused.
        const killReason = S._restartOutcomeTruth.recordReconcileNonAdopt({ rollup: S._hostAdoptionRollup, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, record, matching, probeReason: probed.reason, pidAlive: S._isProcessAlive(record.pid) });
        // These are the sessions this removed host was running (probe truth) -- name
        // them in the line and remember why, so the revive below can report the reason by name.
        const carriedIds = _formatCarriedSessionIds(matching) || 'none';
        for (const sessionId of matching) killedSessionReasons.set(String(sessionId), killReason);
        if (S._isProcessAlive(record.pid)) {
          // A refusal is logged by _shutdownOrphanHost itself, so this must not describe it as "shutting it down".
          const shutdownOutcome = await _shutdownOrphanHost(record);
          if (shutdownOutcome === 'foreign' || shutdownOutcome === 'pid-reused') console.log(`  [boot-reconcile] host ${record.hostId} (pid=${record.pid}) — ${shutdownOutcome}: not signalling; carried sessions=${carriedIds}; removing registry record`);
          else console.log(`  [boot-reconcile] host ${record.hostId} (pid=${record.pid}) failed to probe alive reason=${killReason} carried sessions=${carriedIds} but its pid is still alive — shutting it down before resuming matching sessions`);
        } else {
          console.log(`  [boot-reconcile] stale host ${record.hostId} (pid=${record.pid}) reason=${killReason} carried sessions=${carriedIds} — removing registry record`);
        }
        try { await S._removeHostRecordFile(dataDir, record.hostId); }
        catch (e) { S.errorSink.report('boot-reconcile:remove-host-record', e); }
        // `record.socketPath` is as untrusted as `record.pid` -- the unlink is confined.
        try { await S._unlinkSocketIfWithinRegistry(dataDir, record.socketPath); }
        catch (e) { S.errorSink.report('boot-reconcile:unlink-socket', e, { hostId: record.hostId }); }
        continue;
      }
      if (!matching.length) {
        // Nothing matched, by definition, so the record's own `sessionIds` hint is
        // the only list this host carries -- the sessions it claims to be running. It is a hint
        // (A stale record must not claim another host's session), so it is logged as the
        // evidence it is and only used as the reason for sessions this boot then revives.
        const ownIds = Array.isArray(record.sessionIds) ? record.sessionIds : [];
        for (const sessionId of ownIds) if (!killedSessionReasons.has(String(sessionId))) killedSessionReasons.set(String(sessionId), 'orphan-host');
        console.log(`  [boot-reconcile] orphan host ${record.hostId} (pid=${record.pid}) reason=orphan-host carried sessions=${_formatCarriedSessionIds(ownIds) || 'none'} — no matching startup tasks, shutting down`); S._hostAdoptionRollup.recordHostKilled(record.hostId, 'orphan-host'); S.sessionHostManager.releasePreDialed(record.hostId);
        await _shutdownOrphanHost(record);
        try { await S._removeHostRecordFile(dataDir, record.hostId); }
        catch (e) { S.errorSink.report('boot-reconcile:remove-host-record', e); }
        continue;
      }
      if (probed.reason === 'upgrade-pending') {
        console.log(`  [boot-reconcile] host ${record.hostId} runs different code (closure hash ${String(probed.hostClosureHash || '').slice(0, 8)}≠${String(probed.diskClosureHash || '').slice(0, 8)}) — adopting now; handoff to new code after restore`);
        for (const sessionId of matching) wsOutbound.recordSessionDiagnostic(sessionId, 'host-upgrade-pending', { hostId: record.hostId, upgrade: probed.upgrade });
      }
      hostRecordsById.set(record.hostId, record); threadpoolByHostId.set(record.hostId, probed.state && probed.state.threadpool); // The boot-time stall reading, absent on an older host
      aliveHosts.push({ record, matching });
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(RECONCILE_PROBE_CONCURRENCY, records.length) },
    worker,
  ));
  // Index AFTER all probes (ascending hostId: deterministic regardless of probe
  // order; a duplicate owner is only reported, never overwritten or shut down).
  S._hostReconcileMembership.indexAliveHosts(aliveHostIndex, aliveHosts, (sessionId, { keptHostId, otherHostId }) => {
    wsOutbound.recordSessionDiagnostic(sessionId, 'host-adopt-duplicate-owner', { keptHostId, otherHostId });
    console.warn(`  [boot-reconcile] session ${sessionId} runs on BOTH host ${keptHostId} and host ${otherHostId} -- keeping ${keptHostId} primary, ${otherHostId} an untried alternate`);
  });
  if (aliveHostIndex.size) {
    console.log(`  [boot-reconcile] ${aliveHostIndex.size} session(s) have a surviving host — will adopt instead of respawning`);
  }
  return { aliveHostIndex, hostRecordsById, threadpoolByHostId, killedSessionReasons };
}

// One-line stamp for restore/adopt/placeholder sites (idempotent; no row = untouched).
function _stampWorkerMarkers(session) {
  return S.stampWorkerMarkersForId(session, { getWorkerSession: (id) => S.dbModule.getWorkerSession(id) });
}

// Re-arm worker-only in-memory markers once after the restore loop, from durable worker rows.
function _reloadWorkerSessionMarkersAtBoot() {
  // Is Codex usable under this instance's CODEX_HOME? One line; never fatal to boot.
  try {
    const v = require('../../lib/codex-sandbox-home').assessCodexSandboxHome();
    console.log(`[codex-sandbox] ${v.usable ? 'usable' : 'UNUSABLE'} reason=${v.reason} codex_home=${v.codexHome} user_codex_dir=${v.userCodexDir}${v.userCodexTarget ? ' -> ' + v.userCodexTarget : ''}`);
  } catch (error) { console.error('[restore] codex-sandbox assessment failed:', error.message); }
  let restoredQuotaHolds = 0;
  try { restoredQuotaHolds = S.delegateWorker.restoreQuotaHoldsAtBoot(); }
  catch (error) { console.error('[restore] worker quota hold reload failed:', error.message); }
  if (restoredQuotaHolds > 0) console.log(`  [restore] restored ${restoredQuotaHolds} latest worker quota hold(s) by route.`);
  try { require('../../lib/session-create/worker-notices').rebuildFromDb({ dbModule: S.dbModule }); }
  catch (error) { console.error('[restore] worker notice rebuild failed:', error.message); }
  let rows = [];
  try {
    rows = S.dbModule.listLiveWorkerSessions() || [];
  } catch (error) {
    console.error('[restore] listLiveWorkerSessions failed:', error.message);
    rows = [];
  }
  let reloaded = 0, lost = 0, spared = 0;
  for (const row of rows) {
    const session = S.sessions.get(row.ctm_session_id);
    if (!session || session._restoreDeferred) { if (S.delegateWorker.retireLostWorker(row, { bootStartedAtMs: S._serverStartedAt })) lost++; continue; } // process did not survive: stamp terminal
    S.stampRestoredWorkerMarkers(session, row);
    if (session._workerToken) spared++; // A token holder is not a survivor; count it as kept
    S.delegateWorker.retireSurvivingWorker(session, row).catch((e) => console.warn('[restore] survivor decision failed', row.ctm_session_id, e && e.message));
    reloaded++;
  }
  if (reloaded > 0) console.log(`  [restore] re-armed ${reloaded} worker session marker(s) from worker_sessions.`);
  if (lost > 0) console.log(`  [restore] retired ${lost} worker row(s) whose process did not survive restart`);
  if (spared > 0) console.log(`  [restore] kept ${spared} worker(s) created by this process during restore (live proxy token)`);
  // Re-arm every pending retirement timer
  // from its ALREADY-PERSISTED hide_at (never recomputed off the current retainMs) -- a
  // restart between a worker going terminal and its hide firing must fire at the ORIGINAL
  // hide_at, not a re-based one. Runs from this SAME restore-complete hook, after the marker
  // reload just above (both read worker_sessions once, at boot, bounded by live session count).
  let rearmed = 0;
  try {
    rearmed = S.delegateWorker.reloadRetirementsAtBoot();
  } catch (error) {
    console.error('[restore] reloadRetirementsAtBoot failed:', error.message);
  }
  if (rearmed > 0) console.log(`  [restore] re-armed ${rearmed} worker retirement timer(s) from worker_sessions.hide_at.`);
  // Sweep the roots of workers
  // that are no longer live. Re-read AFTER the retire pass; a failed read SKIPS the sweep, because an
  // empty list would mean "no worker is live" and remove every surviving worker's root.
  let liveAfterPass = null;
  try { liveAfterPass = S.dbModule.listLiveWorkerSessions() || []; }
  catch (error) { console.error('[restore] worker tmp sweep skipped, listLiveWorkerSessions failed:', error.message); }
  if (liveAfterPass) require('../../lib/session-create/worker-boot-retire').sweepWorkerTmpRootsAfterBoot({ rows: liveAfterPass });
}

// Why a re-arm exists at all: the owner worker's
// statement lock is fail-fast by design and the dispatcher retries a write-lock-busy op only 3x with
// ~60 ms backoff, so an op that lands while the main thread holds `transaction:immediate` rejects in
// about a second. The call site was moved after the restore loop drains for exactly that reason; this
// single 60 s re-arm covers a burst that outlives the loop (a slow adoption write, a busy disk).
// Bounded: attempt 2 is the last one, there is no loop, and the latch above is not consulted again.
async function _linkDerivedClaudeTranscriptsOnce(attempt = 1) {
  if (attempt === 1) {
    if (S._derivedTranscriptLinkBackfillStarted) return;
    S._derivedTranscriptLinkBackfillStarted = true;
  }
  try {
    const r = await runCtm._runCtmDbWorkerOp(
      'linkDerivedClaudeTranscripts',
      { limit: 500, homeDir: os.homedir(), claudeConfigDir: S.serverConfig.CLAUDE_CONFIG_DIR || '' },
      { timeoutMs: 60 * 1000 },
    );
    console.log(`[transcript-link] backfill checked=${r.checked} linked=${r.linked} missing=${r.missing} mismatched=${r.mismatched} unreadable=${r.unreadable} ms=${r.ms}`);
  } catch (e) {
    const writeLockBusy = !!e && (e.code === 'SQLITE_WRITE_LOCK_BUSY' || e.code === 'SQLITE_BUSY' || /write lock busy/i.test(String(e.message || '')));
    if (!writeLockBusy) {
      console.warn(`[transcript-link] backfill failed: ${e && e.message}`);
      return;
    }
    if (attempt >= 2) {
      console.warn(`[transcript-link] backfill deferred (attempt 2/2, giving up): ${e && e.message}`);
      return;
    }
    console.warn(`[transcript-link] backfill deferred (attempt 1/2, retry in 60s): ${e && e.message}`);
    const retry = setTimeout(() => { void _linkDerivedClaudeTranscriptsOnce(2); }, 60 * 1000);
    if (retry && typeof retry.unref === 'function') retry.unref();
  }
}

async function _restoreSessionsAsync() {
  await S._ownerRecovery.beforeRestore();
  S._hostAdoptionRollup.markRestoreStarted(); S._restoreAdmission.markTierAActive('restore-start');
  // Permanent restore-head timing (no flag) — the counterpart of the
  // existing `[launch-plan] maintenance timings` line, so a boot that never reaches the
  // "Restoring N session(s)..." log below still names which head step it stalled on.
  let _relinkAuditMs = -1, _relinkRepairMs = -1, _listStartupTasksMs = -1;
  let _memdaBackfillMs = -1, _hydrateEventsMs = -1;
  const _listStartupTasksStartedAt = Date.now();
  let _startupTasks = prestoreTask._orderStartupTasksForRestore(
    await S.hiddenWorkerReconcile.loadAndRetireHiddenWorkerTasks({
      listTasks: () => S.dbModule.listStartupTasks(),
      listHiddenIds: () => S.dbModule.listHiddenWorkerStartupTaskIds().filter((id) => !S._ownerRecovery.protectsSession(id)),
      retire: (id, label) => getHeadless._retireStartupTaskOnDbOwner(id, label),
    })
  );
  _listStartupTasksMs = Date.now() - _listStartupTasksStartedAt;
  S._restoreWindowVerdict.fillRestorePendingIds(_startupTasks.map((t) => t.session_id));
  let _restoreAliveHostIndex = new Map(), _restoreHostRecordsById = new Map(), _restoreThreadpoolByHostId = new Map(), _restoreKilledSessionReasons = new Map(); // sessionId -> why the host that carried it was removed (fed to recordRestoreRevive below; the destructuring default below covers a reconciler/stub that predates the field)
  const _earlyAdopted = new Set(); const _earlyAdoptStartedAt = Date.now();
  if (_startupTasks.length) {
    try {
      ({ aliveHostIndex: _restoreAliveHostIndex, hostRecordsById: _restoreHostRecordsById, threadpoolByHostId: _restoreThreadpoolByHostId, killedSessionReasons: _restoreKilledSessionReasons = new Map() } = await _reconcileSurvivingHostsForRestore(_startupTasks));
    } catch (e) { S.errorSink.report('boot-reconcile:reconcile', e); }
    await Promise.all(_startupTasks.filter((t) => _restoreAliveHostIndex.has(t.session_id)).map((t) => prestoreTask._adoptStartupTaskSession(t, _restoreAliveHostIndex.get(t.session_id).record, _restoreAliveHostIndex)
      .then((adopted) => { if (adopted) _earlyAdopted.add(t.session_id); }, (e) => S.errorSink.report('boot-adopt:restore-early', e, { sessionId: t.session_id }))));
    console.log(`  [restore] adopted ${_earlyAdopted.size}/${_restoreAliveHostIndex.size} hosted sessions in ${Date.now() - _earlyAdoptStartedAt} ms before the restore preamble`);
    // The adoption pass is the one moment adopted sessions APPEAR, and an adopted
    // process is exactly the one whose argv predates the hub's current tree. Fire-and-forget: the
    // restore loop below must not wait on a relaunch decision.
    void stateSync._reconcileAgentBundleDrift({ trigger: 'boot' });
  }
  await S._ownerRecovery.afterAdopt();
  // A worker's startup task is adopt-only -- CTM never relaunches a worker.
  {
    _startupTasks = await S.hiddenWorkerReconcile.retireUnadoptedWorkerTasks({
      tasks: _startupTasks, adoptedIds: _earlyAdopted,
      listWorkerIds: () => S.dbModule.listWorkerStartupTaskIds().filter((id) => !S._ownerRecovery.protectsSession(id)),
      retire: (id, label) => getHeadless._retireStartupTaskOnDbOwner(id, label),
      isLiveHere: (id) => { const s = S.sessions.get(id); return !!(s && typeof s._workerToken === 'string' && s._workerToken); }, // This process delegated it, so it is live here, not a survivor
      log: console.log,
    });
    S._restoreWindowVerdict.fillRestorePendingIds(_startupTasks.map((t) => t.session_id)); // full replace: retired ids are no longer pending
  }
  // Fire-and-forget — this refresh is maintenance-only (CLI/codex-config
  // rollout index warmup), not a dependency of the restore loop below. Awaiting it here means
  // the entire restore loop (and the very first "Restoring N session(s)" line) waits on a
  // refresh that can take up to its own internal timeout before the loop even starts.
  pdbOwner._refreshLaunchReadiness().catch((error) => {
    console.warn(`[launch-plan] boot readiness refresh deferred: ${error.message}`);
  });
  try {
    // Audit OFF-thread (full scan + per-agent cold-JSONL reads) so it doesn't freeze the loop
    // at the top of restore; repairSafeRelinkSwaps applies only the small repair writes on main.
    const _relinkAuditStartedAt = Date.now();
    const _relinkAudit = await scheduleRecent._auditRelinkOffThread();
    _relinkAuditMs = Date.now() - _relinkAuditStartedAt;
    // Off-thread only: a null audit means the read pool was wedged/unavailable. Skip (defer) the
    // repair rather than calling repairSafeRelinkSwaps(db, null), which would re-run the full audit
    // ON THE MAIN LOOP and re-freeze the restore. The next restore/integrity cycle re-attempts it.
    if (_relinkAudit) {
      const _relinkRepairStartedAt = Date.now();
      const repair = await S.applyRelinkRepairBatches(_relinkAudit, {
        maxTabs: S.DB_OWNER_PAYLOAD_LIMITS.relinkAuditTabs,
        apply: (audit) => runCtm._runCtmDbWorkerOp(
          'applySafeRelinkRepairs',
          { audit },
          { timeoutMs: 30 * 1000 },
        ),
      });
      _relinkRepairMs = Date.now() - _relinkRepairStartedAt;
      if (repair.fixed > 0) {
        console.log(`  Repaired ${repair.fixed} Codex relink swap(s) before restore.`);
        for (const action of (repair.actions || []).slice(0, 4)) {
          console.log(`    ${action}`);
        }
      }
    } else {
      console.log('  [restore] relink audit unavailable off-thread — deferring repair to next cycle (never main).');
    }
  } catch (e) {
    console.error('[restore] Codex relink swap repair error:', e.message);
  }

  if (S.MEMDA_ACTIVITY_RECENCY_ENABLED) {
    try {
      const transcripts = _startupTasks
        .filter((task) => task.type === 'memda' && !Number(task.last_meaningful_activity_at || 0))
        .map((task) => ({
          sessionId: task.session_id,
          jsonlPath: resolveMemda._memdaTranscriptPathForSession(
            task.session_id,
            task.chat_session_id || '',
          ),
        }));
      if (transcripts.length) {
        const _memdaBackfillStartedAt = Date.now();
        const backfill = await runCtm._runCtmDbWorkerOp('backfillMemdaStartupTaskActivity', {
          transcripts,
        }, { timeoutMs: 15_000 });
        _memdaBackfillMs = Date.now() - _memdaBackfillStartedAt;
        if (Number(backfill?.updated || 0) > 0) {
          console.log(`  Backfilled durable activity for ${backfill.updated} Memda session(s).`);
          _startupTasks = prestoreTask._orderStartupTasksForRestore(S.hiddenWorkerReconcile.keepKnownStartupTasks(_startupTasks, S.dbModule.listStartupTasks()));
          // Re-fill after the list is replaced, not merged -- a task dropped by
          // the refresh must not linger as a phantom pending id.
          S._restoreWindowVerdict.fillRestorePendingIds(_startupTasks.filter((t) => !_earlyAdopted.has(t.session_id)).map((t) => t.session_id));
        }
      }
    } catch (error) {
      console.warn(`[memda-recency] boot backfill deferred: ${error.message}`);
    }
  }
  // Cache the boot-time expected count once, before the restore loop can register
  // anything — this is the "M" in the Overview's "Restoring sessions — N of M" banner.
  S._standupExpectedSessionCount = _startupTasks.length;

  // Restore-side backstop:
  // listStartupTasks() above is restore's SOLE input. A ctm_sessions row touched since the
  // previous boot with no startup_tasks row and a live-looking transcript is invisible to restore
  // and silently absent from the tab list. This does NOT
  // resurrect anything (deliberately out of scope); it only makes the
  // loss VISIBLE: a one-line console notice plus a durable diagnostic per affected session, so
  // "my tab disappeared" has evidence instead of nothing. `ctm_last_boot_at` is our own
  // best-effort marker of "the process was last known to be running at this instant" — not a
  // true clean-shutdown timestamp (a crash never gets to write one), which is exactly why this
  // check matters: it is precisely the crash/silent-failure case a clean-shutdown marker would
  // miss entirely.
  try {
    const previousBootAt = String(S.dbModule.getSetting?.('ctm_last_boot_at') || '');
    // A cutoff is REQUIRED, not optional. Without one the query degenerates to "every session
    // that ever existed and has no startup task" — on a long-lived instance that is most
    // sessions, i.e. every normally-closed tab in the instance's history. That would print a
    // frightening (and false) notice and write many synchronous main-thread diagnostic
    // INSERT+sweep triples during restore, which is exactly the kind of boot-time main-loop
    // stall the rest of this codebase spends so much effort eliminating. The first boot after
    // this shipped simply has no baseline: plant the marker below and start reporting next boot.
    const missingStartupTask = previousBootAt
      ? (S.dbModule.findSessionsMissingStartupTask?.(previousBootAt) || [])
      : [];
    if (missingStartupTask.length) {
      console.log(`  [restore] ${missingStartupTask.length} session(s) had no startup task — see diagnostics`);
      // Bounded regardless of the cutoff: a pathological boot (clock skew, a marker that never
      // advanced) must not turn this observability aid into the stall it is meant to expose.
      // The console line above always reports the TRUE total; only the durable rows are capped.
      for (const s of missingStartupTask.slice(0, RESTORE_MISSING_STARTUP_TASK_DIAGNOSTIC_CAP)) {
        try {
          S.dbModule.addSessionDiagnostic?.(s.sessionId, 'restore-missing-startup-task', {
            title: s.title, updatedAt: s.updatedAt, agentSessionId: s.agentSessionId, previousBootAt,
            totalMissing: missingStartupTask.length,
          });
        } catch {}
      }
    }
  } catch (e) {
    console.error('[restore] missing-startup-task backstop check failed:', e.message);
  }
  try { void pdbOwner._detachOwnerMutation('record-boot-marker', () => S.dbModule.setSetting('ctm_last_boot_at', new Date().toISOString())); } catch {}

  for (const task of _startupTasks) apiInstance._cacheSessionOwnershipProjection(task.session_id, task);
  const _hydrateEventsStartedAt = Date.now();
  await runCtm._hydrateCanonicalAgentEventCaches(_startupTasks.map((task) => task.session_id));
  _hydrateEventsMs = Date.now() - _hydrateEventsStartedAt;
  for (const task of _startupTasks) {
    recordRuntime._recordRuntimeSessionLifecycle(task, 'restoring', {
      epoch: S._serverStartedAt,
      timestamp: S._serverStartedAt,
      reason: 'startup_restore',
    });
  }
  console.log(`  [restore] head timings relinkAuditMs=${_relinkAuditMs} relinkRepairMs=${_relinkRepairMs} listStartupTasksMs=${_listStartupTasksMs} startupTasks=${_startupTasks.length} memdaBackfillMs=${_memdaBackfillMs} hydrateEventsMs=${_hydrateEventsMs}`);
  if (!_startupTasks.length) {
    S._restoreInProgress = false; bootRestore.markBootRestoreHeadDone(); // Nothing to adopt, the window is over
    S._restoreCompletedAt = Date.now();
    S._restoreAdmission.markTierADrained('restore-empty');
    checkpointWal._schedulePostRestoreHarvest();
    // No sessions to restore — clear scrollback identities from prior crashes.
    // (scrollback_log itself was dropped in schema v10; scrollback snapshot files
    // are reaped by the scrollback-snapshot job's orphan sweep.)
    try { await S.dbModule.clearScrollbackIdentities(); } catch {}
    wsOutbound._resumeShadowAfterBoot('no-sessions'); // nothing to restore — resume mirroring now
    _reloadWorkerSessionMarkersAtBoot(); // once per boot in either branch (quota holds, worker markers, lead notices)
    // A boot with nothing to restore still ledgers its
    // restore_complete row -- the model proxy's adopt/handoff/spawn outcome is per RESTART, not per
    // session -- written after the proxy's adoption decision (waitForHealth awaits it, bounded 2 s) so
    // adoption.proxy names what happened, never the in-flight fallback. Not awaited: boot never waits on it.
    S.oauthProxySupervisor.waitForHealth().catch(() => { /* expected: waitForHealth rejects only on an aborted signal and none is passed; the row is ledgered either way */ }).then(() => S._restartOutcomeTruth.appendRestoreCompleteLedger({ build: S._bootBuildSha, summary: S._hostAdoptionMetricsSummary, errorSink: S.errorSink }));
    waitState.broadcastToAll({ type: 'server-ready' });
    return;
  }
  S._restoreInProgress = true;
  console.log(`  Restoring ${_startupTasks.length} session(s)...`);
  // Prebuild the ~/.claude/projects index ONCE before the
  // restore loop starts (the initial pass's Claude branch reads it too), so no
  // per-session synchronous fs scan runs during restore. Awaited here so the
  // index is ready before the first handleCreate(_isRestore) call.
  try { await sessionPayload._prebuildRestoreProjectsIndex(); }
  catch (e) { console.error('[restore-index] prebuild failed:', e.message); }
  // Prebuild the ~/.codex/sessions rollout index once (async tree walk) so the codex
  // sessions in the loop resolve their rollout by Map hit instead of each doing a full
  // synchronous readdirSync walk + 512KB metadata read fan-out on main. Failure = no index →
  // the legacy walk still works (slower, not wrong).
  if (_startupTasks.some((t) => (t.cmd ? S.detectAgentType(t.cmd) : null) === 'codex')) {
    try { await S.prebuildCodexRolloutIndex(); }
    catch (e) { console.error('[restore-index] codex rollout prebuild failed:', e.message); }
  }
  let idx = 0;
  function scheduleRestoreNext(delayOverrideMs) {
    const delay = Number.isFinite(Number(delayOverrideMs)) ? Number(delayOverrideMs) : prestoreTask._restoreSpawnGapMs(idx);
    const timer = setTimeout(restoreNext, Math.max(0, delay));
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  const restoreNext = S._perfWrap('restore:next-session', async function restoreNext() {
    if (idx >= _startupTasks.length) {
      // All sessions restored — invalidate cache and broadcast complete list
      S._restoreInProgress = false; bootRestore.markBootRestoreHeadDone(); // Every adopt attempted
      // Any id still pending here had its startup task skipped/failed before
      // ever reaching a `sessions.set` -- tell its retained sockets the terminal
      // session-not-found (retryable stays true so a manual Retry still works) and clear
      // both structures so nothing lingers past this restore's lifetime.
      S._restoreWindowVerdict.clearAtRestoreEnd();
      S._restoreCompletedAt = Date.now();
      S._restoreAdmission.markTierADrained('restore-complete');
      checkpointWal._schedulePostRestoreHarvest();
      _reloadWorkerSessionMarkersAtBoot();
      scheduleRecent._invalidateRecentSessionsCache();
      heartbeatToken.broadcastSessionList(true, { reason: 'restore-complete' });
      waitState.broadcastToAll({ type: 'server-ready' });
      console.log(`  All ${_startupTasks.length} session(s) restored.`);
      // Every startup task that will
      // ever look up an in-flight/resolved adoption dial has now been through the loop
      // -- the resolved promises (holding adapter Maps) have no more readers, so free
      // them instead of holding them for the rest of the process lifetime.
      S._adoptedHostDials.clear(); S.sessionHostManager.releasePreDialed(); // drop never-adopted parked dials
      // Boot storm is over — resume steady-state shadow mirroring. (Staggered
      // auto-resume below runs shadowed; only the restore loop itself was the
      // suppressed window.)
      wsOutbound._resumeShadowAfterBoot('restore-complete');
      // Worker transcript link: one bounded, idempotent pass that links every Claude row whose
      // transcript exists at the derived path. Placed here — after the loop drained, not in the boot
      // write burst — because the owner worker's statement lock is fail-fast: dispatching it while the
      // main thread holds back-to-back `transaction:immediate` writes (0.8-4.8 s each during restore)
      // makes the op reject in ~1 s, and the once-latch would then skip it for the whole boot. The
      // helper re-arms once if a burst still outlives the loop. Fire-and-forget: nothing waits on it.
      // typeof guard, not a missing dependency: the restore-loop tests evaluate this function in a vm
      // sandbox whose curated globals do not include the helper, and an unguarded call would throw there.
      // Same reason as `typeof _markStreamBehind === 'function'` above.
      if (typeof _linkDerivedClaudeTranscriptsOnce === 'function') void _linkDerivedClaudeTranscriptsOnce();
      // Force one real sampler snapshot
      // before draining so the warm-drain budget's pressure/free/inactive reflect the
      // ACTUAL host state at the exact moment deferred sessions would auto-resume,
      // instead of the sampler's pre-first-sweep 'unknown'/empty default (otherwise sessions
      // can auto-resume with no host reading behind that decision at all). Reuses the existing
      // sampler -- no second one.
      try { await stateSync._sampleLifecycleResources({ force: true }); }
      catch (error) { S.errorSink.report('restore:warm-drain-pre-sample', error); }
      // Bring deferred placeholders back to life by themselves (staggered).
      createHost._autoResumeDeferredSessions('post-restore-auto-resume'); S._hostHandoffOrchestrator.runUpgradePendingHandoffs({ manager: S.sessionHostManager, rollup: S._hostAdoptionRollup, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, hostHealth: S.hostHealth, errorSink: S.errorSink, skipHostIds: S.evacuateStalledAdoptedHosts({ hostHealth: S.hostHealth, evacuateStalledHost: S._evacuateStalledHost, threadpoolByHostId: _restoreThreadpoolByHostId, ownsHostId: (id) => [...S.sessionHostManager.hosts.values()].some((a) => a._hostId === id && !a.closed) }) }).finally(() => S.oauthProxySupervisor.waitForHealth().catch(() => { /* expected: waitForHealth rejects only on an aborted signal and none is passed; the row is ledgered either way */ }).then(() => S._restartOutcomeTruth.appendRestoreCompleteLedger({ build: S._bootBuildSha, summary: S._hostAdoptionMetricsSummary, errorSink: S.errorSink }))) // After the proxy's adoption decision, same as the empty branch; // upgrade-pending hosts hand off after the loop
      // Clean orphan scrollback identities — entries for sessions no longer in
      // startup_tasks (e.g. a hard crash where pty.onExit cleanup didn't run).
      // (scrollback_log was dropped in schema v10; snapshot files are reaped by the
      // scrollback-snapshot job's orphan sweep.)
      try { await S.dbModule.cleanupOrphanScrollbackIdentities(); }
      catch (e) { console.error('[ctm] orphan scrollback-identity cleanup error:', e.message); }
      return;
    }
    const t = _startupTasks[idx++];
    let restoreArgs = t.args;
    let restoreChoice = null; let restoreProjectDir = ''; let restoreChoiceLinked = false;
    let restoreTask = t;
    try {
      const restoreAgentType = t.cmd ? S.detectAgentType(t.cmd) : null;
      if (S.canResumeAgent(restoreAgentType)) {
        try {
          // OpenCode's ses_… id is pinned by the async sweep, which may not have run before this
          // restore. Pin it now (best-effort) so the row exists for selectRestoreAgentSession.
          if (S.normalizeAgentType(restoreAgentType) === 'opencode') {
            try { S.ensureOpencodeSessionPinned(t.session_id); } catch {}
          }
          const { choice, cwdChoice } = await S._mainTranscriptReads.prepareRestoreSelection(t, restoreAgentType);
          restoreArgs = choice.args;
          for (const invalidAgentSessionId of choice.invalidAgentSessionIds || []) {
            try {
              const cleared = await S.dbModule.deleteAgentSessionForCtm(t.session_id, invalidAgentSessionId);
              console.log(`    ↳ ${cleared?.kept ? 'keeping (stored conversation)' : 'dropping'} invalid Codex agent row for ${t.session_id.slice(0,8)} → ${String(invalidAgentSessionId).slice(0,8)}`);
              if (!cleared?.kept) S.rowCursorRegistry.remove(invalidAgentSessionId);
            } catch (e) { console.error('[restore] clear invalid codex agent row error:', e.message); }
          }
          if (choice.source === 'agent_sessions' && choice.agentSessionId) {
            // The SELECTED canonical/alias pair is copied onto the task before
            // any later spread, so the file_size/cwd/worktree copies below preserve it and the
            // linker receives the selection directly instead of re-deriving it from a durable
            // startup-pointer write. Never reconstructed from that write.
            if (restoreAgentType === 'codex') {
              restoreTask = { ...restoreTask, _codexRestoreTarget: {
                agentSessionId: choice.agentSessionId, resumeSessionId: choice.resumeSessionId,
              } };
            }
            if (Number.isFinite(Number(choice.row?.file_size))) {
              restoreTask = { ...restoreTask, file_size: Math.max(0, Number(choice.row.file_size)) };
            }
            if (cwdChoice.changed && cwdChoice.cwd) {
              restoreTask = { ...restoreTask, cwd: cwdChoice.cwd, worktree_path: papiCapabilities._startupWorktreePathForCwd(cwdChoice.cwd) };
              await S.dbModule.updateStartupTaskCwd(t.session_id, cwdChoice.cwd);
              console.log(`    ↳ healed ${S.normalizeAgentType(restoreAgentType) || restoreAgentType || 'agent'} resume cwd: ${t.session_id.slice(0,8)} ${t.cwd} -> ${cwdChoice.cwd}`);
            }
            const resolvedAgentProjectDir = loadMessages._projectDirFromAgentRow(choice.row, t.agent_project_dir || t.claude_project_dir || '');
            // Adoption ran before this loop from the raw task row (no agent id there); give the
            // live adopted session the id the restore just resolved, or model-sync has no thread.
            restoreChoice = choice; restoreProjectDir = resolvedAgentProjectDir;
            // The restore choice proves the provider-thread
            // IDENTITY only -- the live stream's own current link is the authority on the SOURCE.
            // Computed once, after the cwd await above, so the linker decision below observes the
            // same instant.
            restoreChoiceLinked = Boolean(pactiveSession._linkedNativeSourcePath(t.session_id, choice.agentSessionId));
            // The fast path is a claim about IDENTITY, not only about a source
            // file. An adopted live session that already asserts a different canonical id, or a
            // different nonempty alias, is not this selection even when a rollout for the selected
            // canonical happens to be linked -- publishing the startup pointer here and skipping
            // the linker would bypass the conflict refusal `ensure` applies. Dropping the fast path
            // lets that existing refusal stop this restore instead of silently re-pointing the tab.
            if (restoreAgentType === 'codex' && restoreChoiceLinked) {
              const conflict = S._liveSessionConflictsWithSelectedCodexIdentity(S.sessions.get(t.session_id), choice);
              if (conflict) {
                restoreChoiceLinked = false;
                console.warn(`    ↳ selected Codex identity refused for ${t.session_id.slice(0,8)}: ${conflict}`);
              }
            }
            // A Codex selection whose source still has to be prepared must
            // NOT publish the generic startup pointer first. That write is queued through
            // _detachOwnerMutation, so it can land DURING the exact preparation and invalidate
            // the raw-task snapshot the linker fences on -- turning this same restore into a
            // stale no-op. The linker's own post-owner/post-fence publication owns it instead.
            // The already-linked exact-source fast path (and every other provider) keeps its
            // existing initial persistence.
            if (restoreAgentType !== 'codex' || restoreChoiceLinked) {
              loadMessages._persistStartupTaskAgentResume(t.session_id, {
                agentType: restoreAgentType,
                agentSessionId: choice.agentSessionId,
                resumeSessionId: choice.resumeSessionId,
                agentProjectDir: resolvedAgentProjectDir,
                args: choice.args,
              });
            }
            if (_earlyAdopted.has(t.session_id)) prestoreTask._seedCodexBindingFromRestoreChoice(S.sessions.get(t.session_id), choice, resolvedAgentProjectDir);
            console.log(`    ↳ restoring from agent_sessions: ${t.session_id.slice(0,8)} → ${choice.agentSessionId.slice(0,8)}`);
          }
        } catch (e) { console.error('[restore] agent_sessions restore lookup error:', e.message); }
      }
      // The restore choice proves the provider-thread
      // IDENTITY only (see _seedCodexBindingFromRestoreChoice) -- it cannot prove a source FILE.
      // The live stream's own current link is the authority, so the expensive off-thread
      // resolver is skipped ONLY when this exact CTM <-> provider pair is ALREADY linked;
      // otherwise the existing resolver/link path runs with its existing
      // stale/unavailable/blocked/not_found handling. No filename/project-dir synthesis, no
      // synchronous FS, no extra resolver or timer.
      if (restoreAgentType === 'codex' && !restoreChoiceLinked) {
        // The selected pair travels as an argument, never through the detached
        // startup-pointer write.
        const codexLink = await loadMessages._ensureCodexThreadLinkOffThread(t.session_id, 'restore-codex',
          { selectedIdentity: restoreTask._codexRestoreTarget || null });
        if (codexLink?.status === 'stale') {
          scheduleRestoreNext(S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS);
          return;
        }
        if (codexLink?.status === 'unavailable') {
          restoreTask = { ...restoreTask, _codexLinkDeferred: true };
          // The placeholder keeps the copied selected target on its retained
          // restore task -- so the deferred retry re-prepares the SAME canonical/alias pair --
          // and is seeded from the restore choice exactly like the normal deferred placeholder.
          // A declined constructor (the session is already live) leaves nothing to seed.
          const _codexUnavailablePlaceholder = prestoreTask._createDeferredRestoreSession(restoreTask, restoreArgs, restoreAgentType);
          if (_codexUnavailablePlaceholder) {
            _stampWorkerMarkers(_codexUnavailablePlaceholder); // Boot loop only (never a request zone)
            prestoreTask._seedCodexBindingFromRestoreChoice(_codexUnavailablePlaceholder, restoreChoice, restoreProjectDir);
          }
          recordRuntime._recordRuntimeSessionLifecycle(t, 'degraded', {
            adapter: 'codex',
            epoch: S._serverStartedAt,
            reason: 'codex_link_unavailable',
            detail: codexLink.reason || 'Codex thread resolution is temporarily unavailable.',
            retryable: true,
          });
          console.warn(
            `    ↳ deferred Codex restore for ${t.session_id.slice(0, 8)} until thread resolution recovers`
          );
          heartbeatToken._broadcastRestoreSessionList({
            restored: Math.min(idx, _startupTasks.length),
            total: _startupTasks.length,
            lastSessionId: t.session_id,
            deferred: true,
            reason: 'codex-link-unavailable',
          });
          scheduleRestoreNext(S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS);
          return;
        }
        if (codexLink?.blocked) {
          console.log(
            `    ↳ skipped Codex restore for ${t.session_id.slice(0,8)}: ` +
            `${codexLink.agentSessionId.slice(0,8)} already belongs to ${String(codexLink.ownerCtmSessionId || '').slice(0,8)}`
          );
          try {
            S.telemetry.track('session_identity_restore_blocked', {
              agent_type: 'codex',
              session_id: t.session_id.slice(0, 8),
              existing: String(codexLink.ownerCtmSessionId || '').slice(0, 8),
              source: 'restore-codex',
            });
          } catch {}
          recordRuntime._recordRuntimeSessionLifecycle(t, 'degraded', {
            adapter: 'codex',
            epoch: S._serverStartedAt,
            reason: 'codex_thread_owned_by_other_ctm',
            detail: 'The saved Codex thread is already attached to another CTM session.',
            retryable: false,
          });
          heartbeatToken._broadcastRestoreSessionList({
            restored: Math.min(idx, _startupTasks.length),
            total: _startupTasks.length,
            lastSessionId: t.session_id,
            skipped: true,
          });
          // No PTY is spawned on this path — charge the cheap placeholder gap, not the
          // real-spawn RESTORE_BACKGROUND_SPAWN_GAP_MS.
          scheduleRestoreNext(S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS);
          return;
        }
        if (codexLink?.agentSessionId) {
          // Rebuild the launch args only from a resolution that still IS the selected
          // target. Anything else keeps the selection's own args -- never another conversation's.
          const selectedTarget = restoreTask._codexRestoreTarget || null;
          const choice = S._codexLinkMatchesSelectedIdentity(codexLink, selectedTarget)
            ? S.resolveCodexLinkRestoreArgs(codexLink, S.getResumeSpec) : null;
          if (!choice && selectedTarget) {
            console.warn(`    ↳ refusing non-selected Codex resolution for ${t.session_id.slice(0,8)}: ${String(codexLink.agentSessionId).slice(0,8)}`);
          }
          restoreArgs = choice ? choice.args : restoreArgs;
          if (choice) {
            if (Number.isFinite(Number(codexLink.fileSize))) {
              restoreTask = { ...restoreTask, file_size: Math.max(0, Number(codexLink.fileSize)) };
            }
            loadMessages._persistStartupTaskAgentResume(t.session_id, {
              agentType: 'codex',
              agentSessionId: choice.agentSessionId,
              resumeSessionId: choice.resumeSessionId,
              agentProjectDir: codexLink.rolloutPath ? path.dirname(codexLink.rolloutPath) : (t.agent_project_dir || t.claude_project_dir || ''),
              args: choice.args,
            });
          }
          console.log(`    ↳ recovered Codex link from provider store: ${t.session_id.slice(0,8)} → ${codexLink.agentSessionId.slice(0,8)}`);
        }
      }
      try {
        // The tail read is off-thread; only the cheap path-resolution SELECT and the
        // pure decision run on main. See _detectRestoreInterruptionOffThread.
        const restoreInterruption = S.gateRestoreInterruption(await scheduleRecent._detectRestoreInterruptionOffThread({
          // detectRestoreInterruption reads agent_sessions (CORE) — flip-aware handle so the
          // path-resolution SELECT still finds the row after a core flip (it moves to core.db).
          db: S.dbModule.getDomainDb('core'),
          task: { ...restoreTask, ctm_session_id: t.session_id },
          agentType: restoreAgentType,
          now: Date.now(),
        }), { marker: S._prevBootShutdownMarker, sessionId: t.session_id, now: Date.now(), staleMs: S.RESTORE_INTERRUPTION_STALE_MS });
        if (restoreInterruption?.suppressedBy) {
          console.log(`    ↳ restore interruption suppressed for ${t.session_id.slice(0,8)}: ${restoreInterruption.reason} (${restoreInterruption.suppressedBy})`);
          wsOutbound.recordSessionDiagnostic(t.session_id, 'restore-interruption-suppressed', {
            reason: restoreInterruption.reason || '',
            suppressedBy: restoreInterruption.suppressedBy,
            lastEventKind: restoreInterruption.lastEventKind || '',
            lastEventTimestamp: restoreInterruption.lastEventTimestamp || '',
          });
        } else if (restoreInterruption?.interrupted) {
          restoreTask = { ...restoreTask, _restoreInterruption: restoreInterruption };
          console.log(`    ↳ restore interruption detected for ${t.session_id.slice(0,8)}: ${restoreInterruption.reason}`);
          wsOutbound.recordSessionDiagnostic(t.session_id, 'restore-interruption-detected', {
            reason: restoreInterruption.reason || '',
            lastEventKind: restoreInterruption.lastEventKind || '',
            lastEventTimestamp: restoreInterruption.lastEventTimestamp || '',
            jsonlPath: restoreInterruption.jsonlPath || '',
          });
        }
      } catch (e) {
        console.error('[restore] interruption detection error:', e.message);
      }
      let _restoreClassification = S.classifyStartupTaskRestore(restoreTask, idx, S.RESTORE_FAST_SESSION_COUNT, _restoreAliveHostIndex, { primary: S._isPrimaryInstance });
      if (_restoreClassification === 'adopt') {
        const _aliveEntry = _restoreAliveHostIndex.get(t.session_id);
        const _adoptedSession = _earlyAdopted.has(t.session_id) ? S.sessions.get(t.session_id) : _aliveEntry
          ? await prestoreTask._adoptStartupTaskSession(restoreTask, _aliveEntry.record, _restoreAliveHostIndex).catch((e) => {
            S.errorSink.report('boot-adopt:restore-loop', e, { sessionId: t.session_id });
            return null;
          })
          : null;
        if (_adoptedSession) {
          prestoreTask._seedCodexBindingFromRestoreChoice(_adoptedSession, restoreChoice, restoreProjectDir);
          console.log(`    ✓ ${t.label || t.session_id.slice(0, 8)} (adopted surviving host)`);
          heartbeatToken._broadcastRestoreSessionList({
            restored: Math.min(idx, _startupTasks.length),
            total: _startupTasks.length,
            lastSessionId: t.session_id,
          });
          // Adoption is I/O-light (a socket reconnect, not a synchronous PTY-spawn
          // critical section) -- pace it like the cheap defer/placeholder path, not
          // like a real spawn's RESTORE_BACKGROUND_SPAWN_GAP_MS. Otherwise every
          // background-tier task that happens to have a surviving host inherits the
          // slow real-spawn pacing for no reason, serializing what should be a fast
          // reattach loop behind the same ~3s-per-task gap real PTY spawns need.
          scheduleRestoreNext(S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS);
          return;
        }
        // Adoption failed (dial timeout, protocol error, missing snapshot, adapter
        // error) -- the tab must never be dead: fall through to today's eager/defer
        // classification for this exact task, as if no host had ever been found.
        _restoreClassification = S.classifyStartupTaskRestore(restoreTask, idx, S.RESTORE_FAST_SESSION_COUNT, null, { primary: S._isPrimaryInstance });
        // Only an EAGER fallback is an actual revive-tier
        // spawn -- a 'defer' fallback is a placeholder, no process runs, so it must
        // not inflate the 'revived' metric (see lib/host-adoption-metrics.js).
        S._restartOutcomeTruth.recordAdoptFallback({ recordOutcome: S._recordHostAdoptionOutcome, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, sessionId: t.session_id, classification: _restoreClassification, restoreTask });
      }
      if (S._ownerRecovery.protectsSession(t.session_id)) _restoreClassification = 'defer';
      if (_restoreClassification === 'defer') {
        const _deferredPlaceholder = prestoreTask._createDeferredRestoreSession(restoreTask, restoreArgs, restoreAgentType);
        _stampWorkerMarkers(_deferredPlaceholder); // Boot loop only (never a request zone)
        prestoreTask._seedCodexBindingFromRestoreChoice(_deferredPlaceholder, restoreChoice, restoreProjectDir);
        console.log(`    ↳ deferred PTY restore for ${t.label || t.session_id.slice(0, 8)} until first activation/input`);
        heartbeatToken._broadcastRestoreSessionList({
          restored: Math.min(idx, _startupTasks.length),
          total: _startupTasks.length,
          lastSessionId: t.session_id,
          deferred: true,
        });
        scheduleRestoreNext(S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS);
        return;
      }
      await apiResume.handleCreatePrepared(null, {
        id: restoreTask.session_id, label: restoreTask.label, cmd: restoreTask.cmd,
        args: restoreArgs, cwd: restoreTask.cwd, model_id: restoreTask.model_id,
        agentType: restoreTask.type === 'memda' ? 'memda' : undefined,
        chatSessionId: restoreTask.chat_session_id || undefined,
        attention_dismissed_at: restoreTask.attention_dismissed_at || 0,
        attention_dismissed_input_at: restoreTask.attention_dismissed_input_at || 0,
        last_user_prompt_input_at: restoreTask.last_user_prompt_input_at || 0,
        last_meaningful_activity_at: restoreTask.last_meaningful_activity_at || restoreTask.lastMeaningfulActivityAt || 0,
        created_at: restoreTask.created_at || 0,
        _restoreInterruption: restoreTask._restoreInterruption || null,
        _ctmOriginalCreatedAt: S.parseSessionStartMs(restoreTask.created_at) || undefined,
        _isRestore: true, // Skip addStartupTask — row already exists with correct created_at
      });
      if (!S.sessions.has(t.session_id)) {
        recordRuntime._recordRuntimeSessionLifecycle(t, 'degraded', { epoch: S._serverStartedAt, reason: 'restore_create_rejected', detail: 'The terminal process was not created during startup restore.', retryable: true });
        // The create was rejected before any PTY spawn — charge the placeholder gap.
        scheduleRestoreNext(S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS);
        return;
      }
      S._announceRestoredSessionLive(S.sessions.get(t.session_id), 'revived');
      if (S._restartOutcomeTruth.recordEagerRevive({ recordOutcome: S._recordHostAdoptionOutcome, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, sessionId: t.session_id, restoreTask })) hostAdoptionMetrics.recordRestoreRevive(S._hostAdoptionRollup, t.session_id, { killedReason: _restoreKilledSessionReasons.get(t.session_id), reviveReason: restoreTask._reviveReason, hadSurvivingHost: _restoreAliveHostIndex.has(t.session_id) }); // The revived id + why (reason + prose in lib/host-adoption-metrics.js recordRestoreRevive; gated so the id can never name a session the counter did not count)
      // Restore persisted scrollback from previous run into headless terminal.
      // Fire-and-forget: the heavy load+join+regex runs on the DB-owner worker
      // thread so this startup loop never blocks the event loop on it.
      restoreIdentity._queueRestoredScrollbackForSession(t.session_id, idx)
        .then((restoredChunks) => {
          if (restoredChunks) console.log(`      (queued ${restoredChunks} scrollback chunks for background terminal hydration)`);
        })
        .catch((e) => console.error('[ctm] restore scrollback queue error:', e.message));
      console.log(`    ✓ ${t.label || t.session_id.slice(0, 8)}`);
      heartbeatToken._broadcastRestoreSessionList({
        restored: Math.min(idx, _startupTasks.length),
        total: _startupTasks.length,
        lastSessionId: t.session_id,
      });
    } catch (e) {
      void pdbOwner._detachOwnerMutation('restore-startup-task-fallback', () => S.dbModule.addStartupTask(
        restoreTask.session_id, restoreTask.label, restoreTask.cmd, restoreArgs, restoreTask.cwd,
        restoreTask.model_id, restoreTask.type, restoreTask.chat_session_id,
      ));
      console.log(`    ✗ ${t.label}: ${e.message}`);
      recordRuntime._recordRuntimeSessionLifecycle(t, 'degraded', {
        epoch: S._serverStartedAt,
        reason: 'startup_restore_failed',
        detail: e.message,
        retryable: true,
      });
      heartbeatToken._broadcastRestoreSessionList({
        restored: Math.min(idx, _startupTasks.length),
        total: _startupTasks.length,
        lastSessionId: t.session_id,
        error: e.message,
      });
    }
    // Stagger session spawns — yield the event loop between PTY spawns so
    // WS connections, HTTP requests, and headless terminal processing aren't starved.
    // The RESTORE_BACKGROUND_SPAWN_GAP_MS gap is legal only after a real PTY spawn — a
    // Memda native restore (agentType 'memda', no .pty) or a failed/rejected create must not
    // pay the same ~3s-per-task pacing a real PTY-spawn critical section needs.
    const created = S.sessions.get(t.session_id);
    const spawnedPty = !!(created && created.ptyProcess && created.type !== 'memda');
    scheduleRestoreNext(spawnedPty ? undefined : S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS);
  });
  restoreNext();
}
exports._pidCommandLooksLikeSessionHost = _pidCommandLooksLikeSessionHost;
exports._shutdownOrphanHost = _shutdownOrphanHost;
exports._evacuateStalledHostSafe = _evacuateStalledHostSafe;
exports._formatCarriedSessionIds = _formatCarriedSessionIds;
exports._reconcileSurvivingHostsForRestore = _reconcileSurvivingHostsForRestore;
exports._stampWorkerMarkers = _stampWorkerMarkers;
exports._reloadWorkerSessionMarkersAtBoot = _reloadWorkerSessionMarkersAtBoot;
exports._linkDerivedClaudeTranscriptsOnce = _linkDerivedClaudeTranscriptsOnce;
exports._restoreSessionsAsync = _restoreSessionsAsync;
