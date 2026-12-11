const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const recordLifecycle = require('./26-record-lifecycle');
const fireResume = require('./33-fire-resume');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');
const prestoreTask = require('./53-restore-task');
const startDeferred = require('./54-start-deferred');
const _RESTORE_PROJECTS_INDEX_TTL_MS = 30000;
const _RESTORE_IDENTITY_CACHE_TTL_MS = 30000;
const HOST_DEATH_COALESCE_MS = 2000;



// Factory (not a bare function) so tests can drive it with a mocked sessions map, a recording
// `startDeferredRestore`, a captured broadcast/log and a fake timer -- no server process, no PTY.
function createHostDeathDrain(deps) {
  const d = deps || {};
  const sessionsMap = d.sessions;
  const startDeferredRestore = d.startDeferredRestore || (() => true);
  const broadcast = d.broadcast || (() => {});
  const log = d.log || (() => {});
  const orderIds = d.orderIds || ((ids) => (Array.isArray(ids) ? ids.slice() : []));
  const selectIds = d.selectIds || ((ordered) => (Array.isArray(ordered) ? ordered.slice() : []));
  const priorityIds = d.priorityIds || (() => []);
  const bootPolicy = d.bootPolicy || (() => ({ enabled: true, mode: 'priority', limit: 1 }));
  const coalesceMs = Number.isFinite(d.coalesceMs) ? d.coalesceMs : HOST_DEATH_COALESCE_MS;
  const setTimer = d.setTimer || setTimeout;
  const clearTimer = d.clearTimer || clearTimeout;
  const now = d.now || Date.now;
  // hostId -> { ids:Set, reason, spawnerPid, at, timer, drained }
  const groups = new Map();

  function noteExit(evt = {}) {
    const hostId = String(evt.hostId || '');
    if (!hostId) return null;
    let group = groups.get(hostId);
    if (!group) {
      group = {
        ids: new Set(),
        reason: String(evt.reason || ''),
        spawnerPid: evt.spawnerPid ?? null,
        at: now(),
        timer: null,
        drained: false,
      };
      groups.set(hostId, group);
      // One coalesce timer per host. unref'd: a pending group must never keep the loop alive.
      // The returned promise is what a test's fake timer awaits; a failure inside the drain is
      // reported on the same line shape and leaves the sessions deferred for the next attempt.
      group.timer = setTimer(
        () => { group.timer = null; return runDrain(hostId, { all: false }).catch((error) => { log(`[adopted-host-dead] drain failed host=${hostId}: ${error?.message || error}`); }); },
        coalesceMs,
      );
      if (group.timer && typeof group.timer.unref === 'function') group.timer.unref();
    }
    const sessionId = String(evt.sessionId || '');
    if (sessionId) group.ids.add(sessionId);
    if (evt.spawnerPid != null && group.spawnerPid == null) group.spawnerPid = evt.spawnerPid;
    if (evt.reason && !group.reason) group.reason = String(evt.reason);
    return group;
  }

  // Sessions of `hostId` that are still deferred-restore placeholders (a user click, or an earlier
  // drain pass, may already have brought some back live -- those are not re-started).
  function stillDeferred(ids) {
    const out = [];
    for (const id of ids) {
      const session = sessionsMap && sessionsMap.get(id);
      if (session && session._restoreDeferred && !session._restoreStarting && !session._exited) out.push(id);
    }
    return out;
  }

  async function runDrain(hostId, opts = {}) {
    const group = groups.get(hostId);
    if (!group) return { hostId, resumed: [], remaining: [], sessionIds: [], sessionCount: 0 };
    if (group.timer) { clearTimer(group.timer); group.timer = null; }
    const all = opts.all === true;
    const ids = [...group.ids];
    const reason = group.reason || 'unknown';
    const spawner = group.spawnerPid == null ? 'unknown' : String(group.spawnerPid);
    const at = group.at;
    // The explicit control (`all:true`) targets every still-deferred session of the host; the
    // automatic coalesced pass targets exactly what this host death deferred.
    const candidates = all ? stillDeferred(ids) : ids;
    const priority = priorityIds();
    const ordered = orderIds(candidates, priority);
    const policy = all ? { ...bootPolicy(), all: true } : bootPolicy();
    const selected = selectIds(ordered, priority, policy);
    const resumed = [];
    for (const id of selected) {
      const session = sessionsMap && sessionsMap.get(id);
      if (!session) continue;
      let started = false;
      try {
        started = await startDeferredRestore(session, { source: 'host-death', hostId });
      } catch (error) {
        started = false;
        // A failed start leaves the session deferred; the remaining set below still reports it.
        log(`[adopted-host-dead] resume failed host=${hostId} session=${String(id).slice(0, 8)}: ${error?.message || error}`);
      }
      if (started !== false) resumed.push(id);
    }
    const remaining = candidates.filter((id) => !resumed.includes(id));
    group.drained = true;
    if (!all) {
      // Exactly one line and exactly one frame per host death (the manual drain answers over HTTP).
      log(`[adopted-host-dead] host=${hostId} sessions=${ids.length} reason=${reason} spawner=${spawner}`);
      broadcast({
        type: 'host-dead',
        hostId,
        at,
        reason,
        sessionIds: ids,
        sessionCount: ids.length,
        resumed,
      });
    } else {
      // The user-driven drain answers EVERY viewer, not only the tab that clicked (phone =
      // desktop parity): the same death (same hostId|at fingerprint, so a dismissal still
      // holds) goes out again with `resumed` = every id of the group that is no longer
      // deferred -- auto-drained, revived by a tab click meanwhile, or started just now.
      broadcast({
        type: 'host-dead',
        hostId,
        at,
        reason,
        sessionIds: ids,
        sessionCount: ids.length,
        resumed: ids.filter((id) => !remaining.includes(id)),
      });
    }
    return { hostId, resumed, remaining, sessionIds: ids, sessionCount: ids.length, reason, at };
  }

  // POST /api/sessions/resume-deferred { hostId }: drain every still-deferred session of the host,
  // bypassing the boot cap (policy.all) but never the boot ORDER.
  function resumeDeferred(hostId) {
    const id = String(hostId || '');
    if (!id || !groups.has(id)) return Promise.resolve({ hostId: id, resumed: [], remaining: [], sessionIds: [], sessionCount: 0 });
    return runDrain(id, { all: true });
  }

  return {
    noteExit,
    runDrain,
    resumeDeferred,
    hasHost: (hostId) => groups.has(String(hostId || '')),
    pendingCount: () => groups.size,
    _groups: groups,
  };
}

// The spawner pid is the pid that forked the host process -- the causality-group owner a block
// terminates. The host registry record only carries it when the writer knew it; when it is absent
// the line says `unknown` rather than inventing a pid. Never throws, never blocks the exit path.
function _hostDeathSpawnerPid(hostId) {
  try {
    const record = S.sessionHostManager && typeof S.sessionHostManager.hostRecordForId === 'function'
      ? S.sessionHostManager.hostRecordForId(String(hostId || ''))
      : null;
    const pid = Number(record?.spawnerPid);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    /* expected: a missing/closed host record or a manager without the lookup just omits the spawner pid */
  }
  return null;
}
function _remainingDeferredRestoreCount() {
  let count = 0;
  for (const s of S.sessions.values()) {
    if (s && s._restoreDeferred && !s._restoreStarting && !s._exited) count++;
  }
  return count;
}
function _kickPendingAutoResumeDeferred(reason = 'client-connect') {
  if (!S._pendingAutoResumeDeferredSource || S._pendingAutoResumeDeferredTimer) return;
  const source = S._pendingAutoResumeDeferredSource;
  S._pendingAutoResumeDeferredSource = '';
  S._pendingAutoResumeDeferredTimer = setTimeout(() => {
    S._pendingAutoResumeDeferredTimer = null;
    _autoResumeDeferredSessions(source || reason || 'auto-resume');
  }, 250);
  if (S._pendingAutoResumeDeferredTimer && typeof S._pendingAutoResumeDeferredTimer.unref === 'function') {
    S._pendingAutoResumeDeferredTimer.unref();
  }
}
function _clearRestoreResumeCaches() {
  S._restoreIdentityCache = null;
  if (S._restoreResumeCacheCleanupTimer) {
    clearTimeout(S._restoreResumeCacheCleanupTimer);
    S._restoreResumeCacheCleanupTimer = null;
  }
}
/**
 * Is this session id a
 * NON-ENDED program LANE's session? A lane is an agent nobody is watching, so it skips the "no client
 * connected" auto-resume gate AND the MRU top-K diet. The predicate is the program store's OWN row (the
 * same `program_lanes.ctm_session_id` every lane reader uses), read through the programs domain handle.
 * Fail-soft: no table / no handle / a read error reads as "not a lane" (today's behaviour).
 */
function _isProgramLaneSessionId(sessionId) {
  const id = String(sessionId || '');
  if (!id) return false;
  try {
    const db = typeof S.dbModule.dbFor === 'function' ? S.dbModule.dbFor('programs') : null;
    if (!db) return false;
    return !!db.prepare('SELECT 1 FROM program_lanes WHERE ctm_session_id = ? AND ended_json IS NULL LIMIT 1').get(id);
  } catch { return false; /* expected: no program_lanes table → not a lane */ }
}
function _scheduleRestoreResumeCacheCleanup() {
  if (S._restoreResumeCacheCleanupTimer) return;
  const ttlMs = Math.max(_RESTORE_PROJECTS_INDEX_TTL_MS, _RESTORE_IDENTITY_CACHE_TTL_MS) + 1000;
  S._restoreResumeCacheCleanupTimer = setTimeout(() => {
    S._restoreResumeCacheCleanupTimer = null;
    _clearRestoreResumeCaches();
  }, ttlMs);
  if (S._restoreResumeCacheCleanupTimer && typeof S._restoreResumeCacheCleanupTimer.unref === 'function') {
    S._restoreResumeCacheCleanupTimer.unref();
  }
}
function _autoResumeDeferredSessions(source = 'auto-resume') {
  const deferredIds = [];
  const priorityIds = prestoreTask._restoreTaskPriorityIds();
  const mruIds = new Set(
    [...S.sessions.values()]
      .filter((session) => fireResume._sessionEligibleForAutoResumeDrain(session, fireResume.isSessionResumeBlocked))
      .sort((a, b) => Number(b.lastMeaningfulActivityAt || b.createdAt || 0)
        - Number(a.lastMeaningfulActivityAt || a.createdAt || 0))
      .slice(0, S.RESUME_DRAIN_MRU_TOP_K)
      .map((session) => String(session.id || '')),
  );
  // A program LANE session
  // is EXEMPT from the MRU top-K diet — a lane is an agent nobody watches, so the top-K recency cut
  // must not starve it. Adding every eligible lane id to the set is exactly `isMru: true` for the diet.
  for (const session of S.sessions.values()) {
    if (_isProgramLaneSessionId(session.id)) mruIds.add(String(session.id || ''));
  }
  for (const s of S.sessions.values()) {
    // resume_blocked sessions never enter the proactive drain list — a boot with N blocked
    // sessions must not schedule N background resumes; explicit user action still reaches them.
    if (!fireResume._sessionEligibleForAutoResumeDrain(s, fireResume.isSessionResumeBlocked)) continue;
    const diet = fireResume._resumeDrainDietForSession(s, mruIds);
    if (!diet.eligible) {
      const skipKey = `${diet.reason}:${diet.idleHours}:${diet.bytes}`;
      if (s._resumeDrainLastSkipKey !== skipKey) {
        s._resumeDrainLastSkipKey = skipKey;
        wsOutbound.recordSessionDiagnostic(s.id, 'resume-drain-skipped', {
          reason: diet.reason,
          idleHours: diet.idleHours,
          bytes: diet.bytes,
        });
        // Beside the existing diag; the latch keeps a long diet to one skip.
        recordLifecycle._noteWakeSkip(s, 'DrainPressureSkipped');
      }
      continue;
    }
    s._resumeDrainLastSkipKey = '';
    deferredIds.push(s.id);
  }
  if (!deferredIds.length) { _clearRestoreResumeCaches(); return; }
  // Activation-first ordering. Hydrate the tab the user is
  // actually looking at (saved ui_active_session pref, then the saved tab
  // order) FIRST, before background tabs. Concurrency stays 1 (serial
  // resumeNext chain) and the RESTORE_BACKGROUND_SPAWN_GAP_MS gap is unchanged;
  // we only change the order ids are drained. The existing "skip already-
  // started" guard still lets a user-clicked tab jump the queue.
  //
  // Explicit all/wide numeric
  // modes can still admit many sessions. resolveAutoResumePolicy bounds the SAME
  // most-recent-first order (reused via orderAutoResumeDeferredIds, not re-sorted)
  // by a footprint budget + host pressure.
  const orderedDeferredIds = S.orderAutoResumeDeferredIds(deferredIds, priorityIds);
  const warmDrainCandidates = orderedDeferredIds.map((id) => {
    const s = S.sessions.get(id);
    let lastFootprintMB = null;
    try { lastFootprintMB = S.dbModule.getSessionLastFootprint(id); }
    catch { /* expected: missing/unreadable footprint just falls back to DEFAULT_SESSION_FOOTPRINT_MB */ }
    return {
      id,
      lastActiveAt: Number(s?.lastMeaningfulActivityAt || s?.createdAt || 0),
      lastFootprintMB,
    };
  });
  const warmDrainSnapshot = S._sessionResourceSampler.snapshot || {};
  const warmDrainHost = warmDrainSnapshot.host || {};
  // A never-yet-sampled snapshot (sampledAt === 0, pressure === 'unknown') must fail OPEN
  // to 'normal', not closed -- 'unknown' is "no real reading" the same way a null host
  // free/inactive is, not evidence of pressure. Only an ACTUAL warn/critical reading gates.
  const warmDrainPressure = (warmDrainSnapshot.pressure === 'warn' || warmDrainSnapshot.pressure === 'critical')
    ? warmDrainSnapshot.pressure
    : 'normal';
  const warmDrain = S.resolveAutoResumePolicy(process.env, {
    hostFreeMB: Number.isFinite(warmDrainHost.freeBytes) ? warmDrainHost.freeBytes / (1024 * 1024) : null,
    hostInactiveMB: Number.isFinite(warmDrainHost.inactiveBytes) ? warmDrainHost.inactiveBytes / (1024 * 1024) : null,
    pressure: warmDrainPressure,
    candidates: warmDrainCandidates,
  });
  const resumeIds = warmDrain.selected;
  // A session skipped this pass stays a lazy placeholder as before, but
  // now carries WHY -- surfaced on its eventual activation log (grep deferredForMin).
  // The warm-drain policy skip (budget/pressure/limit) also reaches wakeSkips.
  for (const skip of warmDrain.skipped) {
    const s = S.sessions.get(skip.id);
    if (s) s._resumeDrainSkipReason = skip.reason;
    recordLifecycle._noteWakeSkip(s, 'DrainPressureSkipped');
  }
  for (const id of resumeIds) {
    const s = S.sessions.get(id);
    if (s) s._resumeDrainSkipReason = '';
  }
  if (deferredIds.length) {
    const reasonCounts = { budget: 0, pressure: 0, limit: 0 };
    for (const skip of warmDrain.skipped) {
      if (Object.prototype.hasOwnProperty.call(reasonCounts, skip.reason)) reasonCounts[skip.reason] += 1;
    }
    const reasonParts = ['budget', 'pressure', 'limit']
      .filter((key) => reasonCounts[key] > 0)
      .map((key) => `${key}=${reasonCounts[key]}`);
    const byReason = reasonParts.length ? reasonParts.join(' ') : 'none';
    console.log(
      `  Auto-resuming ${resumeIds.length} of ${deferredIds.length} deferred (budget ${warmDrain.budgetMB} MB, ` +
      `skipped ${warmDrain.skipped.length}: ${byReason})`
    );
  }
  if (!resumeIds.length) {
    _scheduleRestoreResumeCacheCleanup();
    return;
  }
  if (S.wss.clients.size === 0 && !resumeIds.some((id) => _isProgramLaneSessionId(id))) {
    S._pendingAutoResumeDeferredSource = source;
    console.log(`  Deferring auto-resume of ${resumeIds.length} deferred session(s) until a client connects...`);
    _scheduleRestoreResumeCacheCleanup();
    return;
  }

  // Precompute every per-session restore metadata read for this
  // pass in ONE batched worker round-trip. We include both the CTM tab id and
  // (when resumable) the resume-target id parsed from the task args, because
  // handleCreate's resolveSession() keys on the resume target while the
  // title/scrollback/latest-agent reads key on the tab id. extractResumeTarget
  // is a pure args parse (no DB), so building this list is cheap.
  const cacheIds = [];
  for (const id of resumeIds) {
    cacheIds.push(id);
    const s = S.sessions.get(id);
    const task = s && s._restoreTask;
    if (!task) continue;
    try {
      const agentType = S.detectAgentType(task.cmd || '');
      const args = Array.isArray(task.args) ? task.args : (Array.isArray(s.args) ? s.args : []);
      const resumeTarget = S.extractResumeTarget(agentType, args);
      if (resumeTarget && resumeTarget.sessionId) cacheIds.push(String(resumeTarget.sessionId));
    } catch { /* best effort — read-through fallback covers misses */ }
  }

  // Drain in batches of RESTORE_RESUME_BATCH_SIZE: each tick resumes up to K
  // placeholders (awaited sequentially — the synchronous PTY-spawn critical sections
  // serialize on the loop anyway) and emits ONE coalesced session-list broadcast per
  // batch instead of one per session (the old 1-at-a-time drain rebuilt every session's
  // payload per resume — O(N^2)). The inter-batch gap stays RESTORE_BACKGROUND_SPAWN_GAP_MS;
  // a user-clicked tab is skipped via the per-id re-check. BATCH_SIZE=1 == legacy cadence.
  const _scheduleResumeGap = (fn, meta = {}) => {
    let delay = S.RESTORE_BACKGROUND_SPAWN_GAP_MS;
    if (
      meta
      && meta.phase === 'batch'
      && Number(meta.resumedInBatch) > 0
      && S.RESTORE_RESUME_BATCH_BUDGET_MS > 0
      && S.RESTORE_RESUME_SLOW_BATCH_GAP_MAX_MS > 0
    ) {
      const overBudgetMs = Math.max(0, Number(meta.elapsedMs || 0) - S.RESTORE_RESUME_BATCH_BUDGET_MS);
      if (overBudgetMs > 0) {
        delay += Math.min(
          S.RESTORE_RESUME_SLOW_BATCH_GAP_MAX_MS,
          Math.ceil(overBudgetMs * S.RESTORE_RESUME_SLOW_BATCH_GAP_MULTIPLIER)
        );
      }
    }
    const timer = setTimeout(fn, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  // Kick off after the identity-cache prebuild (one worker round-trip) settles; if it
  // fails it leaves the cache null and every handleCreate read-through falls back live.
  restoreIdentity._prebuildRestoreIdentityCache(cacheIds)
    .catch((e) => { console.error('[restore-identity-cache] prebuild error:', e.message); })
    .finally(() => {
      S.drainDeferredInBatches({
        ids: resumeIds,
        batchSize: S.RESTORE_RESUME_BATCH_SIZE,
        batchBudgetMs: S.RESTORE_RESUME_BATCH_BUDGET_MS,
        getSession: (id) => S.sessions.get(id),
        canResume: (s) => fireResume._sessionEligibleForAutoResumeDrain(s, fireResume.isSessionResumeBlocked),
        startSession: (s) => startDeferred._startDeferredRestoreSession(s, {
          cols: s._ptyCols || 120,
          rows: s._ptyRows || 30,
          source: 'auto-resume',
          activationTrigger: source,
          clientKind: 'api',
          coalesceBroadcast: true, // batch emits a single list refresh per tick
        }),
        onError: (id, e) => console.error(`[auto-resume] ${String(id).slice(0, 8)} error: ${e.message}`),
        onSkip: recordLifecycle._restoreWakeSkipSink, // DrainPaused, once per pause transition
        broadcast: () => heartbeatToken.broadcastSessionList(true, { reason: 'auto-resume-broadcast' }),
        scheduleGap: _scheduleResumeGap,
        // Yield the whole drain to an in-flight interactive activation.
        isDrainPaused: () => S.RESUME_DRAIN_PAUSE_FOR_INTERACTIVE_ENABLED && S.hasActiveInteractiveActivation(),
        // Within each batch window, bring up small sessions before large ones.
        // Best-effort size lookup — a miss (0) just falls back to the window's existing
        // MRU/priority order for that id, never blocks or throws.
        getTranscriptSize: (id) => restoreIdentity._deferredResumeTranscriptSizeHint(id),
        onComplete: () => {
          console.log('  Background auto-resume complete.');
          // Drop restore caches immediately only when every placeholder is drained.
          // In bounded mode, keep them for their short TTL so the next user-clicked
          // deferred tab can still avoid live project/session metadata scans.
          const remaining = _remainingDeferredRestoreCount();
          if (remaining > 0) {
            console.log(`  ${remaining} deferred session(s) remain lazy after bounded auto-resume.`);
            _scheduleRestoreResumeCacheCleanup();
          } else {
            _clearRestoreResumeCaches();
          }
        },
      });
    });
}
exports.createHostDeathDrain = createHostDeathDrain;
exports._hostDeathSpawnerPid = _hostDeathSpawnerPid;
exports._remainingDeferredRestoreCount = _remainingDeferredRestoreCount;
exports._kickPendingAutoResumeDeferred = _kickPendingAutoResumeDeferred;
exports._clearRestoreResumeCaches = _clearRestoreResumeCaches;
exports._scheduleRestoreResumeCacheCleanup = _scheduleRestoreResumeCacheCleanup;
exports._autoResumeDeferredSessions = _autoResumeDeferredSessions;
