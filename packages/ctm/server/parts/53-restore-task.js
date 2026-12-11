const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const getHeadless = require('./08-get-headless');
const markServer = require('./19-mark-server');
const stateSync = require('./27-state-sync');
const terminalTail = require('./28-terminal-tail');
const waitState = require('./30-wait-state');
const cachedSnapshot = require('./35-cached-snapshot');
const executeGeometry = require('./37-execute-geometry');
const phandleKill = require('./39-handle-kill');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');
const createHost = require('./56-create-host');
const pidCommand = require('./57-pid-command');
const fs = require('fs');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
const path = require('path');
const crypto = require('crypto');
const leadRouteAdoptFailure = require('../../lib/session-create/lead-route-adopt-failure');
// The one Claude project-dir
// encoder (lib/resume-cwd.js, shared with the resume preflight) — used at the adoption site
// below so an adopted Claude PTY is a live usage-ledger root after a CTM restart.
const { claudeProjectDirForCwd } = require('../../lib/resume-cwd');
const ADOPT_CONCURRENCY_LIMIT = 4;



// Session restore is deferred to after server.listen so the HTTP server
// becomes responsive immediately. Restore the user's likely target sessions
// first, then pace the remaining background PTY spawns so provider startup
// bursts do not starve WS connections, HTTP requests, or browser reconnects.
function _restoreTaskPriorityIds() {
  const ids = [];
  const push = (id) => {
    const clean = String(id || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  try { push(S.dbModule.getSetting('ui_active_session', '')); } catch {}
  try {
    const tabOrder = S.dbModule.getSetting('ui_tab_order', []);
    if (Array.isArray(tabOrder)) {
      for (const id of tabOrder) push(id);
    }
  } catch {}
  return ids;
}

function _orderStartupTasksForRestore(tasks) {
  const list = Array.isArray(tasks) ? tasks.slice() : [];
  const priority = new Map();
  _restoreTaskPriorityIds().forEach((id, idx) => priority.set(id, idx));
  if (!priority.size) return list;
  return list.sort((a, b) => {
    const ai = priority.has(a?.session_id) ? priority.get(a.session_id) : Number.MAX_SAFE_INTEGER;
    const bi = priority.has(b?.session_id) ? priority.get(b.session_id) : Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return 0;
  });
}

function _restoreSpawnGapMs(restoredCount) {
  return restoredCount < S.RESTORE_FAST_SESSION_COUNT
    ? S.RESTORE_FOREGROUND_SPAWN_GAP_MS
    : S.RESTORE_BACKGROUND_SPAWN_GAP_MS;
}

function _startupTaskRestoreCwd(task) {
  const fallback = task?.cwd || S.serverConfig.HOME || '';
  if (!task?.session_id) return fallback;
  let hostedBindings = [];
  try {
    const identity = S.dbModule.getOrCreateInstanceIdentity?.({ fallbackInstanceId: S.serverConfig.CTM_INSTANCE_ID || '', hostname: S.HOSTNAME, port: S.PORT });
    hostedBindings = S.dbModule.listHostedWorkspaceBindings?.(identity?.instance_id || '') || [];
  } catch {}
  try {
    const mapping = S.hostedWorkspaceBindings.resolveWorkspaceForPath(fallback, hostedBindings);
    if (mapping) {
      S.dbModule.updateStartupTaskWorkspaceMapping?.(task.session_id, mapping);
    }
  } catch {}
  try {
    const remapped = S.hostedWorkspaceBindings.remapMissingCwd(fallback, {
      logicalId: task.workspace_logical_id,
      relPath: task.workspace_rel_path,
    }, hostedBindings);
    if (remapped.ok && remapped.reason === 'workspace_binding') {
      try {
        S.dbModule.repointStartupTaskWorkspace?.(task.session_id, {
          cwd: remapped.path,
          logicalId: remapped.logicalId,
          relPath: remapped.relPath,
        });
      } catch {}
      wsOutbound.recordSessionDiagnostic(task.session_id, 'workspace-binding-remap', {
        from: fallback,
        to: remapped.path,
        logicalId: remapped.logicalId,
        relPath: remapped.relPath,
      });
      return remapped.path;
    }
    if (!remapped.ok && remapped.reason !== 'original_exists') {
      wsOutbound.recordSessionDiagnostic(task.session_id, 'workspace-binding-needs-repoint', {
        cwd: fallback,
        logicalId: task.workspace_logical_id || '',
        reason: remapped.reason,
      });
    }
  } catch (e) {
    console.error('[restore] hosted workspace cwd remap error:', e.message);
  }
  try {
    const binding = S.resolveSessionWorkspaceBinding({
      id: task.session_id,
      cwd: task.cwd,
      worktree_path: task.worktree_path,
      branch: task.branch,
    }, {
      identity: phandleKill._sessionWorkspaceIdentity({ id: task.session_id }),
      worktrees: [],
    });
    // At cold boot NO session is active yet (this is a deferred restore — the tab isn't open).
    // Statting a worktree on a network/NFS/external volume here is what fires the macOS
    // "network volume" TCC prompt every restart. Skip the existsSync for non-local paths and
    // trust the stored path; the existence check happens later when the user actually opens
    // the tab (an intentional access that persists with one Allow / Full Disk Access).
    if (binding?.worktreePath) {
      const relativeCwd = path.relative(path.resolve(binding.worktreePath), path.resolve(fallback));
      const cwdIsInsideWorktree = relativeCwd === ''
        || (relativeCwd !== '..' && !relativeCwd.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeCwd));
      if (cwdIsInsideWorktree) return fallback;
      if (S.macCaps.isPathOnNonLocalVolume(binding.worktreePath)) return binding.worktreePath;
      if (fs.existsSync(binding.worktreePath)) return binding.worktreePath;
    }
  } catch (e) {
    console.error('[restore] workspace binding cwd resolution error:', e.message);
  }
  return fallback;
}

function _createDeferredRestoreSession(task, restoreArgs, restoreAgentType, options = {}) {
  if (!task?.session_id || S.sessions.has(task.session_id)) return null;
  const createdAt = S.parseSessionStartMs(task.created_at) || Date.now();
  const restoreCwd = options.restoreCwd || _startupTaskRestoreCwd(task);
  const isNativeMemda = task.type === 'memda';
  const agentType = isNativeMemda
    ? 'memda'
    : (restoreAgentType || S.detectAgentType(task.cmd || '') || 'shell');
  const chatSessionId = isNativeMemda ? (task.chat_session_id || S.memdaTranscript.resolveSessionTranscriptId(task.session_id, '', { roots: [S.MEMDA_SESSIONS_DIR] })) : null;
  let restoreSnapshotGrid = null;
  if (!isNativeMemda) {
    try {
      const resumeTarget = S.extractResumeTarget(agentType, Array.isArray(restoreArgs) ? restoreArgs : []);
      const rec = options.restoreSnapshot || restoreIdentity._readScrollbackSnapshotForRestore(
        task.session_id,
        resumeTarget?.sessionId || '',
        'deferred-placeholder-grid',
      );
      if (rec && Number(rec.cols) > 0 && Number(rec.rows) > 0) {
        restoreSnapshotGrid = { cols: Number(rec.cols), rows: Number(rec.rows) };
      }
    } catch { restoreSnapshotGrid = null; }
  }
  const memdaRestoreSeed = isNativeMemda && S.MEMDA_ACTIVITY_RECENCY_ENABLED
    ? S.memdaActivityRecency.durableActivitySeed({
      isRestore: true,
      task,
      transcriptLastEventAt: task._memdaTranscriptLastEventAt,
      lastMessageAt: task.last_message_at,
    })
    : null;
  const session = {
    id: task.session_id,
    type: isNativeMemda ? 'memda' : (task.type || 'pty'),
    label: task.label,
    cmd: task.cmd,
    args: restoreArgs,
    cwd: restoreCwd,
    pid: null,
    ptyProcess: null,
    clients: [],
    createdAt: memdaRestoreSeed ? memdaRestoreSeed.createdAtMs : createdAt,
    _ctmOriginalCreatedAt: memdaRestoreSeed ? memdaRestoreSeed.createdAtMs : createdAt,
    _createdAtDurable: memdaRestoreSeed ? memdaRestoreSeed.createdAtDurable : true,
    lastActivity: memdaRestoreSeed ? memdaRestoreSeed.lastActivityMs : createdAt,
    lastPtyActivity: 0,
    _ptyCols: restoreSnapshotGrid?.cols || 120,
    _ptyRows: restoreSnapshotGrid?.rows || 30,
    _restoreSnapshotCols: restoreSnapshotGrid?.cols || 0,
    _restoreSnapshotRows: restoreSnapshotGrid?.rows || 0,
    model_id: task.model_id,
    model_provider: task.model_provider || null,
    model_registry_id: task.model_registry_id || '',
    model_provider_id: task.model_provider_id || '',
    _attentionDismissedAt: completeRestore._attentionMarkerMs(task.attention_dismissed_at || task.attentionDismissedAt, Date.now(), null, 'attentionDismissedAt'),
    _attentionDismissedInputAt: completeRestore._attentionMarkerMs(task.attention_dismissed_input_at || task.attentionDismissedInputAt, Date.now(), null, 'attentionDismissedInputAt'),
    _lastUserPromptInputAt: completeRestore._attentionMarkerMs(task.last_user_prompt_input_at || task.lastUserPromptInputAt, Date.now(), null, 'lastUserPromptInputAt'),
    lastMeaningfulActivityAt: memdaRestoreSeed
      ? memdaRestoreSeed.lastMeaningfulActivityAtMs
      : Math.max(0, Number(task.last_meaningful_activity_at || task.lastMeaningfulActivityAt || createdAt) || createdAt),
    _lastMemdaDurableEventAt: memdaRestoreSeed?.durableEventAtMs || 0,
    _lifecyclePinned: !!(task.lifecycle_pinned || task.lifecyclePinned),
    _lifecycleState: task._parkReason || task.park_reason ? 'parked' : 'deferred',
    _parkedAt: Number(task._parkedAt || task.parked_at || 0) || 0,
    _parkReason: String(task._parkReason || task.park_reason || ''),
    branch: task.branch || null,
    worktree_path: task.worktree_path || (restoreCwd !== task.cwd ? restoreCwd : null),
    _providerId: completeRestore._providerIdFromCmd(task.cmd || ''),
    _launchPlanGeneration: S.resolveResumeGeneration(
      options.generation,
      task._launchPlanGeneration,
      task.launch_plan_generation,
    ),
    agentType,
    agentSessionId: chatSessionId,
    chatSessionId,
    _restoreInterruption: task._restoreInterruption || null,
    _restoreInterruptionClearedAt: 0,
    agentMode: isNativeMemda ? (task.agent_mode || task.agentMode || 'coding') : null,
    agentKind: isNativeMemda ? (task.agent_kind || task.agentKind || 'memda-coding') : null,
    taskType: isNativeMemda ? (task.task_type || task.taskType || 'coding') : null,
    _restoreDeferred: true,
    _restoreDeferredAt: Date.now(),
    _restoredFromStartup: true,
    _restoreTask: { ...task, cwd: restoreCwd, args: restoreArgs }, ...(task.type === 'dsh' && task.chat_session_id ? { transport: 'acp', agentSessionId: task.chat_session_id, jsonlPath: S.dshTranscriptPathFor(task.chat_session_id) } : {}), // A restored dsh session is a CHILDLESS placeholder -- boot spawns nothing -- so it still needs the `acp` transport (the prompt lane, not the PTY path, owns its turns) and its transcript path, which is what the boot sweep reads to close an interrupted turn.
  };
  completeRestore._setSessionAttentionFields(session, {});
  completeRestore._markRestoreInterruptionWaiting(session, Date.now(), 'deferred-placeholder');
  S.sessions.set(task.session_id, session);
  // Announce liveness to any socket the restore-window verdict
  // retained for this id, then push its visibility unconditionally.
  S._announceRestoredSessionLive(session, 'deferred-placeholder');
  return session;
}

function _acquireAdoptSlot() {
  if (S._adoptActiveCount < ADOPT_CONCURRENCY_LIMIT) {
    S._adoptActiveCount += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => S._adoptWaiters.push(resolve));
}
function _releaseAdoptSlot() {
  const next = S._adoptWaiters.shift();
  if (next) next();
  else S._adoptActiveCount = Math.max(0, S._adoptActiveCount - 1);
}

// Seed the Codex thread binding from the restore choice the loop already resolved.
// Returns true when it bound; never overwrites an existing _claudeSessionId.
function _seedCodexBindingFromRestoreChoice(session, choice, projectDir = '') {
  if (!session || !choice || choice.source !== 'agent_sessions' || !choice.agentSessionId) return false;
  if (session._claudeSessionId) return false;
  session._claudeSessionId = choice.agentSessionId;
  session._providerResumeId = choice.resumeSessionId && choice.resumeSessionId !== choice.agentSessionId ? choice.resumeSessionId : '';
  session._claudeProjectDir = projectDir || null;
  if (choice.row && choice.row.model_source && !session.model_source) { session.model_source = String(choice.row.model_source); session.model_observed_at = Number(choice.row.model_observed_at) || 0; }
  console.log(`[codex-link] ${String(session.id || '').slice(0, 8)} → ${String(choice.agentSessionId).slice(0, 13)} source=restore-choice`);
  return true;
}

async function _adoptStartupTaskSession(task, record, aliveHostIndex, tried) {
  const id = String(task?.session_id || '');
  if (!id || S.sessions.has(id)) return null;
  tried ||= new Set();
  await _acquireAdoptSlot();
  const startedAt = Date.now();
  let capturedAdoptionSession = null;
  let capturedAdoptionAdapter = null;
  try {
    // Fix: LOOP over every live host that reported this session (tried
    // tracks each hostId) rather than recursing -- one adopt slot is held for the
    // whole alternate chain, so a miss can't deadlock _acquireAdoptSlot.
    let adopted; let entry;
    while (true) {
      tried.add(String(record?.hostId || ''));
      let dial = S._adoptedHostDials.get(record.hostId);
      // Only the FIRST task to see this host's dial fail
      // should shut it down -- siblings hit the SAME cached rejected `dial`.
      const isFirstDialAttempt = !dial;
      if (!dial) {
        dial = S._hostAdoptDial.adoptHostWithRetry(S.sessionHostManager, record);
        // Keep the REJECTED promise
        // cached -- deleting only re-armed a fresh dial per sibling task; the cached
        // rejection fails every later task sharing this host FAST.
        S._adoptedHostDials.set(record.hostId, dial);
      }
      try {
        adopted = await dial;
      } catch (dialError) {
        // Invariant: never spawn a revive-tier CLI onto a transcript a live host still owns. adoptHostWithRetry
        // already retried once (protects a merely-busy host), so a live host is shut down for ANY reason; the reason is kept in the row.
        const dialReason = S._hostAdoptDial.classifyDialFailure(dialError);
        const pidAlive = S._isProcessAlive(record.pid);
        wsOutbound.recordSessionDiagnostic(id, 'host-adopt-failed', { reason: dialReason, hostKilled: pidAlive && isFirstDialAttempt, detail: String(dialError?.message || dialError).slice(0, 200) });
        if (pidAlive && isFirstDialAttempt) await pidCommand._shutdownOrphanHost(record);
        try { await S._removeHostRecordFile(require('../../lib/data-dir').getDataDir(), record.hostId); }
        catch (e) { S.errorSink.report('boot-adopt:remove-host-record', e); }
        // Purge this hostId's entries so sibling tasks stop classifying 'adopt'
        // against the dead host. dropHost promotes a LEFT alternate to primary, so the
        // REAL owner can still adopt; only no-alternate entries are deleted.
        if (aliveHostIndex && typeof aliveHostIndex.entries === 'function') {
          for (const [sid, ent] of Array.from(aliveHostIndex.entries())) if (ent?.record?.hostId === record.hostId && !ent.alternates?.length) aliveHostIndex.delete(sid);
          S._hostReconcileMembership.dropHost(aliveHostIndex, record.hostId);
        }
        return null;
      }
      if (adopted.unadoptableSessionIds.includes(id)) {
        if (S._ownerRecovery.protectsSession(id)) return null;
        // This ONE session has no current-format headless mirror -- retire it, never the pool.
        await S.sessionHostManager.shutdownSession(record.hostId, id);
        wsOutbound.recordSessionDiagnostic(id, 'host-session-retired', { reason: 'headless-unavailable', hostId: record.hostId });
        return null;
      }
      entry = adopted.adapters.get(id);
      if (!entry) {
        // Task-level miss: this ONE session isn't in the host's live state anymore -- the
        // host and its OTHER adopted sessions are fine; do not touch the registry record.
        wsOutbound.recordSessionDiagnostic(id, 'host-adopt-failed', { reason: 'session-not-in-host-state' });
        // Fix: a stale hint can point at the WRONG host while the real owner
        // lives on -- try every other live host that reported this session first.
        const alternate = S._hostReconcileMembership.nextAlternate(aliveHostIndex, id, tried);
        if (alternate) { record = alternate; continue; }
        // See the dial-failure catch above -- outcome recording moves to the
        // restore loop's call site (it knows which fallback classification ran).
        return null;
      }
      break; } // while: only a task-level miss continues with the next untried alternate
    const { adapter } = entry;
    const reservation = S.createPtyStartupReservation(adapter, {
      onHandlerError: (error) => wsOutbound._reportWorkerIpc('pty-startup-handler', error, id),
    });
    const restoreCwd = _startupTaskRestoreCwd(task);
    const isNativeMemda = task.type === 'memda';
    const agentType = isNativeMemda ? 'memda' : (S.detectAgentType(task.cmd || '') || 'shell');
    const chatSessionId = isNativeMemda ? (task.chat_session_id || S.memdaTranscript.resolveSessionTranscriptId(id, '', { roots: [S.MEMDA_SESSIONS_DIR] })) : null;
    const now = Date.now();
    const createdAtMs = S.parseSessionStartMs(task.created_at) || now;

    // Resolve the STORED grid the
    // SAME way _createDeferredRestoreSession does (server.js:70293-70306), instead of
    // forcing a 120x30 default -- a live TUI must not get an arbitrary SIGWINCH at boot.
    let restoreSnapshotGrid = null;
    if (!isNativeMemda) {
      try {
        const resumeTarget = S.extractResumeTarget(agentType, Array.isArray(task.args) ? task.args : []);
        const rec = restoreIdentity._readScrollbackSnapshotForRestore(id, resumeTarget?.sessionId || '', 'adopted-session-grid');
        if (rec && Number(rec.cols) > 0 && Number(rec.rows) > 0) {
          restoreSnapshotGrid = { cols: Number(rec.cols), rows: Number(rec.rows) };
        }
      } catch { restoreSnapshotGrid = null; }
    }
    const adoptedModelGeneration = Number.isSafeInteger(adapter.modelProcessGeneration) && adapter.modelProcessGeneration > 0
      ? adapter.modelProcessGeneration : null;
    const adoptedRecipe = require('../../lib/model-execution-recipe-metadata').modelExecutionRecipeMetadata(
      adapter.modelExecutionRecipe, { sessionId: id, processGeneration: adoptedModelGeneration }).modelExecutionRecipe || null;
    const adoptedThreadId = adoptedRecipe?.providerThreadId || null;
    const adoptedStorageRoots = require('../../lib/host-handoff').modelStorageRootsMetadata(adapter.modelStorageRoots).modelStorageRoots || {};
    const adoptedHome = adoptedStorageRoots.HOME || S.serverConfig.HOME || null;
    const adoptedSessionsDir = adoptedStorageRoots.CTM_CODEX_SESSIONS_DIR
      || require('../../lib/env-flags').strFlag('CTM_CODEX_SESSIONS_DIR', '');
    // Startup task state is the durable pre-commit source launch recipe. A surviving candidate
    // process receipt must not replace it with target args during source recovery.
    let transitionSourceLaunchContext = {
      executablePath: task.cmd || '', args: Array.isArray(task.args) ? [...task.args] : [],
      workingDirectory: restoreCwd || '', homeDir: S.serverConfig.HOME || homeDirectory() || null,
      codexHome: process.env.CODEX_HOME || ((S.serverConfig.HOME || homeDirectory())
        ? path.join(S.serverConfig.HOME || homeDirectory(), '.codex') : null),
    };

    const session = {
      id,
      type: isNativeMemda ? 'memda' : (task.type || 'pty'),
      label: task.label,
      cmd: task.cmd,
      args: Array.isArray(task.args) ? task.args : [],
      cwd: restoreCwd,
      pid: adapter.pid,
      ptyProcess: adapter,
      clients: [],
      createdAt: createdAtMs, _ctmOriginalCreatedAt: createdAtMs,
      _modelProcessGeneration: adoptedModelGeneration ?? (Number.isSafeInteger(adapter.modelProcessGeneration) && adapter.modelProcessGeneration >= 0 ? adapter.modelProcessGeneration : undefined),
      ...(adoptedRecipe ? { _modelExecutionRecipe: adoptedRecipe } : {}),
      _launchEnvOverrides: adoptedStorageRoots, // placeholder: DERIVED after _stampWorkerMarkers
      _modelTransitionLaunchContext: {
        executablePath: task.cmd, args: Array.isArray(task.args) ? [...task.args] : [], workingDirectory: restoreCwd,
        providerThreadId: adoptedThreadId,
        processGeneration: adoptedModelGeneration,
        homeDir: adoptedHome,
        codexHome: adoptedStorageRoots.CODEX_HOME || (adoptedHome ? path.join(adoptedHome, '.codex') : null),
        nativeStorageRootConfiguredPath: adoptedStorageRoots.CTM_CODEX_SESSIONS_DIR
          || adoptedSessionsDir
          || ((adoptedStorageRoots.CODEX_HOME || adoptedHome)
            ? path.join(adoptedStorageRoots.CODEX_HOME || path.join(adoptedHome, '.codex'), 'sessions') : null),
        nativeStorageRootReceipt: agentType === 'codex' ? S.codexPaths.codexSessionsRootReceipt({
          homeDir: adoptedHome,
          codexHomePath: adoptedStorageRoots.CODEX_HOME || (adoptedHome ? path.join(adoptedHome, '.codex') : null),
          sessionsDir: adoptedSessionsDir || undefined,
        }) : null,
        // The launch-time config.toml receipt rides the host recipe; a host spawned before it did
        // carries none, and its lead switch keeps refusing until the session is relaunched.
        nativeConfigReceipt: adoptedRecipe?.nativeConfigReceipt || { state: 'unknown' },
      },
      // Restores seed activity clocks from the task, not "now" -- matches
      // _createDeferredRestoreSession (70328-70329) / handleCreate's restore branch;
      // an adopted session's activity history predates this boot.
      lastActivity: createdAtMs,
      lastPtyActivity: 0,
      // Keep the host's OWN current grid unless a stored grid resolves --
      // resized below (once) only when it differs from what the host reports now.
      _ptyCols: restoreSnapshotGrid?.cols || adapter.cols || 120,
      _ptyRows: restoreSnapshotGrid?.rows || adapter.rows || 30,
      model_id: task.model_id,
      model_provider: task.model_provider || null,
      // Durable task fields every other restore path
      // carries -- copied verbatim from _createDeferredRestoreSession's field set
      // (server.js:70337-70351) building from the SAME task row.
      model_registry_id: task.model_registry_id || '',
      model_provider_id: task.model_provider_id || '',
      _attentionDismissedAt: completeRestore._attentionMarkerMs(task.attention_dismissed_at || task.attentionDismissedAt, Date.now(), null, 'attentionDismissedAt'),
      _attentionDismissedInputAt: completeRestore._attentionMarkerMs(task.attention_dismissed_input_at || task.attentionDismissedInputAt, Date.now(), null, 'attentionDismissedInputAt'),
      _lastUserPromptInputAt: completeRestore._attentionMarkerMs(task.last_user_prompt_input_at || task.lastUserPromptInputAt, Date.now(), null, 'lastUserPromptInputAt'),
      lastMeaningfulActivityAt: Math.max(0, Number(task.last_meaningful_activity_at || task.lastMeaningfulActivityAt || createdAtMs) || createdAtMs),
      _lifecyclePinned: !!(task.lifecycle_pinned || task.lifecyclePinned),
      // Adopted sessions are LIVE right now (a real running PTY), unlike the deferred-
      // placeholder path's task._parkReason-driven 'parked'/'deferred' split.
      _lifecycleState: 'live',
      branch: task.branch || null,
      worktree_path: task.worktree_path || (restoreCwd !== task.cwd ? restoreCwd : null),
      _providerId: completeRestore._providerIdFromCmd(task.cmd || ''),
      _launchPlanGeneration: adoptedRecipe?.processGeneration || S.resolveResumeGeneration(task._launchPlanGeneration, task.launch_plan_generation),
      agentType,
      agentSessionId: chatSessionId || (agentType === 'codex' ? adoptedThreadId : null),
      ...(agentType === 'codex' && adoptedThreadId ? { _providerResumeId: adoptedThreadId } : {}),
      ...(agentType === 'claude' && adoptedThreadId ? { _claudeSessionId: adoptedThreadId, _claudeProjectDir: restoreCwd ? claudeProjectDirForCwd(restoreCwd) : null } : {}),
      chatSessionId,
      // Adoption's whole point: this is NOT a resume -- no _resumeLoading, no --resume
      // args, no resume state machine. _restoredFromStartup mirrors every other
      // startup-restored session for UI/lifecycle purposes only.
      _restoredFromStartup: true,
      _restoreTask: { ...task, cwd: restoreCwd },
      _hostPid: adapter.hostPid || null,
      _terminalOutputEpoch: crypto.randomUUID(),
    };
    // Same attention-field normalization every other create/restore path runs
    // (handleCreate:46878, _createDeferredRestoreSession:70371) -- without this, a
    // "Needs You" the user dismissed before restart would resurrect on the adopted tab.
    completeRestore._setSessionAttentionFields(session, {});
    pidCommand._stampWorkerMarkers(session);
    const { deriveAdoptedLaunchEnvironment, LAUNCH_ENV_RULE } = require('../../lib/adopted-launch-environment'); // The host record decides; the receipt only cross-checks; never 'unknown' here
    const adoptedLaunchEnv = deriveAdoptedLaunchEnvironment({ launchEnvironment: adapter.launchEnvironment, modelStorageRoots: adoptedStorageRoots, recipe: adoptedRecipe, agentRole: session.agentRole, agentType });
    session._launchEnvOverrides = adoptedLaunchEnv.overrides; session._launchEnvOverridesCaptureState = adoptedLaunchEnv.state; session._launchEnvUnavailableReason = adoptedLaunchEnv.reason;
    wsOutbound.recordSessionDiagnostic(id, 'launch-env-adopted', { state: adoptedLaunchEnv.state, source: adoptedLaunchEnv.source, reason: adoptedLaunchEnv.reason, fromRule: adoptedLaunchEnv.fromRule, rule: LAUNCH_ENV_RULE, mismatch: adoptedLaunchEnv.mismatch });
    S.sessions.set(id, session);
    // This process was NOT spawned by this box, so it has no spawn stamp — read the
    // bundle the RUNNING process actually carries, once, from its own argv. 'unknown' is honest
    // (not drifted) and is recorded so a missing ps answer is visible.
    session.agentBundleTreeHash = await stateSync._readAppliedTreeFromProcess(adapter.pid);
    if (session.agentBundleTreeHash === 'unknown') wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-applied-unknown', { pid: Number(adapter.pid) || 0 }); /* The same ONE-read shape for the compaction policy a Claude lead carried across the CTM restart — `_adoptStartupTaskSession` is at its own-line ceiling, so this shares the line. 'unknown' (the read failed) is never drift; a worker or a non-Claude process has no policy to record. */ if (agentType === 'claude' && session.agentRole !== 'worker') { const pol = await stateSync._readAppliedLeadPolicyFromProcess(adapter.pid); require('../../lib/lead-session-policy').rememberAppliedPolicy(id, pol === 'unknown' ? 'unknown' : { ...pol, source: 'adopted-proc', at: Date.now() }); wsOutbound.recordSessionDiagnostic(id, 'lead-policy-applied', pol === 'unknown' ? { window: null, mcp_background_ms: null, arm: null, ticket_id: null, source: 'adopted-unknown', spawn: 'adopt' } : { window: pol.window, mcp_background_ms: pol.mcpBackgroundMs, arm: null, ticket_id: null, source: 'adopted-proc', spawn: 'adopt' }); }
    capturedAdoptionSession = session;
    capturedAdoptionAdapter = adapter;
    // Adopt route ownership only from the host's validated child receipt. A pending routed target
    // is replayed from its exact staged token + awaiting journal; task args and model counters are
    // not ownership evidence.
    const routeLaunch = require('../../lib/session-create/lead-route-launch');
    const actualOwnerIsCurrent = routeLaunch.currentHostedLeadOwnerValidator({ sessionId: id,
      expectedRecipe: adoptedRecipe, session, adapter,
      getCurrentSession: (sessionId) => S.sessions.get(sessionId), sessionHostManager: S.sessionHostManager,
      startupReservation: reservation });
    const actualRecipe = adoptedRecipe ? routeLaunch.actualLeadRouteOwner(id, adoptedRecipe, actualOwnerIsCurrent) : null, leadAdopt = leadRouteAdoptFailure.beginAdoption(actualRecipe); // The recipe and the adoption-failure recorder it reports through travel together; this function is at its own-line ceiling, so the binding shares the line
    let adoptedLeadRoute = null;
    let transition = null;
    if (actualRecipe?.transitionId) {
      try { transition = S.dbModule.getCodingModelTransition(actualRecipe.transitionId) || null; }
      catch (error) { wsOutbound.recordSessionDiagnostic(id, 'lead-transition-adoption-read-failed', { message: String(error?.message || error).slice(0, 200) }); }
    }
    try {
      const pendingForSession = await S.dbModule.getActiveCodingModelTransitionForSession?.(id) || null;
      if (pendingForSession) transition = pendingForSession;
    } catch (error) { wsOutbound.recordSessionDiagnostic(id, 'lead-transition-pending-read-failed', { message: String(error?.message || error).slice(0, 200) }); }
    const transitionOwner = require('../../lib/lead-model-restore-reconciliation').classifyBootTransitionOwner({
      transition, actualRecipe,
    });
    const durableSourceRecipe = transition?.source_recipe || transition?.sourceRecipe || null;
    if (durableSourceRecipe) {
      transitionSourceLaunchContext = { ...transitionSourceLaunchContext,
        providerThreadId: durableSourceRecipe.providerThreadId || '',
        processGeneration: Number(durableSourceRecipe.processGeneration || 0) };
    }
    const reconcileTransition = async (reason) => {
      if (!transition) return;
      let stagedToken = null;
      if (transition.target_recipe?.routeId) {
        try { stagedToken = S.dbModule.getCodingModelTransitionStagedToken({ ctmSessionId: id,
          transitionId: transition.transition_id, generation: transition.target_generation }); } catch {}
      }
      const result = await S.leadModelSwitch.reconcileUnownedTransition({ sessionId: id, transition,
        stagedToken, reason });
      if (!result.ok) wsOutbound.recordSessionDiagnostic(id, 'lead-transition-reconciliation-failed', { reason: result.reason || reason });
    };
    if (transitionOwner === 'awaiting-target') {
      const targetRecipe = transition.target_recipe;
      const staged = targetRecipe.routeId ? S.dbModule.getCodingModelTransitionStagedToken({
        ctmSessionId: id, transitionId: transition.transition_id, generation: transition.target_generation,
      }) : null;
      adoptedLeadRoute = targetRecipe.routeId
        ? await routeLaunch.adoptStagedLeadRouteForSession(id, undefined, {
          actual: actualRecipe, transition, staged,
        }) : null;
      if (!targetRecipe.routeId || adoptedLeadRoute) {
        const pending = S.leadModelSwitch.adoptAwaitingTransition({ sessionId: id, transition,
          actual: actualRecipe, routeOwnership: adoptedLeadRoute?.ownership || null,
          sourceLaunchContext: transitionSourceLaunchContext });
        if (!pending.ok) {
          if (adoptedLeadRoute?.ownership) await routeLaunch.revokeLeadRouteForSessionAsync(id, adoptedLeadRoute.ownership);
          adoptedLeadRoute = null;
          await S.leadModelSwitch.recoverUnownedTransition({ sessionId: id, transition, actual: actualRecipe,
            sourceLaunchContext: transitionSourceLaunchContext });
          await reconcileTransition('awaiting_target_adoption_failed');
        }
      } else {
        wsOutbound.recordSessionDiagnostic(id, 'lead-transition-adoption-refused', { reason: 'staged_target_token_mismatch' });
        await S.leadModelSwitch.recoverUnownedTransition({ sessionId: id, transition, actual: actualRecipe,
          sourceLaunchContext: transitionSourceLaunchContext });
        await reconcileTransition('staged_target_token_mismatch');
      }
    } else if (transitionOwner === 'source-owner' && transition) {
      await reconcileTransition('source_owner_survived_without_target_commit');
      adoptedLeadRoute = await routeLaunch.adoptLeadRouteForSession(id, undefined, leadAdopt.recipe);
    } else if (transitionOwner === 'committed-target') {
      adoptedLeadRoute = await routeLaunch.adoptLeadRouteForSession(id, undefined, leadAdopt.recipe);
    } else if (transitionOwner === 'orphan-target' && transition) {
      wsOutbound.recordSessionDiagnostic(id, 'lead-transition-adoption-refused', { reason: 'target_receipt_without_awaiting_owner' });
      await S.leadModelSwitch.recoverUnownedTransition({ sessionId: id, transition, actual: actualRecipe,
        sourceLaunchContext: transitionSourceLaunchContext });
      await reconcileTransition('target_receipt_without_awaiting_owner');
    } else if (actualRecipe && !actualRecipe.transitionId && !transition) {
      adoptedLeadRoute = await routeLaunch.adoptLeadRouteForSession(id, undefined, leadAdopt.recipe);
    } else if (actualRecipe?.transitionId) {
      wsOutbound.recordSessionDiagnostic(id, 'lead-transition-adoption-refused', { reason: 'host_receipt_has_no_journal_owner' });
      await reconcileTransition('host_receipt_has_no_journal_owner');
    } else if (transition) {
      wsOutbound.recordSessionDiagnostic(id, 'lead-transition-adoption-refused', { reason: 'host_receipt_missing' });
      await reconcileTransition('host_receipt_missing');
    }
    let outputBuf = '';
    let outputFlushTimer = null;
    let sbSeq = 0;
    let sbPending = [];
    let sbTimer = null;
    function flushScrollback() {
      sbTimer = null;
      if (!sbPending.length) return;
      const written = sbPending;
      sbPending = [];
      getHeadless._appendScrollbackOnDbOwner(id, written);
    }
    session._flushScrollbackToDb = flushScrollback;
    function flushOutput() {
      if (outputFlushTimer) clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
      if (!outputBuf) return;
      const batch = outputBuf;
      outputBuf = '';
      sbPending.push({ seq: sbSeq++, data: batch });
      if (!sbTimer) sbTimer = setTimeout(flushScrollback, 1000);
      if (session._hasSecondaryViewers) executeGeometry._scheduleSecondaryPush(session, id, 'output');
    }
    session._flushHeadlessFeed = () => {};

    const ptyDataHandler = (data) => {
      S._wheelRttSampler.onOutput(id);
      const nowMs = Date.now();
      const rawTerminalData = String(data || '');
      // See the matching comment at the attached onData handler above.
      if (session.agentRole === 'worker') {
        session._workerTurnCounter ||= new S.WorkerTurnCounter({ agent: session._workerAgent });
        if (session._workerTurnCounter.feed(rawTerminalData)) session._workerTurnCount = session._workerTurnCounter.count;
        S.delegateWorker.scheduleWorkerObservation(session.id, session);
      }
      const terminalData = S.formatWorkerTerminalOutput(session, rawTerminalData);
      waitState._noteTerminalBell(id, session, terminalData); // The adopt path sends the same bell hint as the primary and attached paths
      const detectionData = completeRestore._samplePtyDetectionData(terminalData);
      const activeChunk = completeRestore._isActivePtyChunk(session, detectionData);
      const statusOnlyChunk = completeRestore._isStatusOnlyPtyChunk(session, detectionData);
      const busyStatusChunk = completeRestore._isBusyStatusPtyChunk(session, detectionData);
      const busyStatusEvidenceChunk = busyStatusChunk
        || completeRestore._hasBufferedBusyStatusPtyEvidence(session, detectionData, nowMs);
      const waitingForInput = completeRestore._isServerWaitingForInput(id, session);
      const suppressedUiRefreshChunk = completeRestore._suppressCtmUiRefreshActivity(session, statusOnlyChunk);
      const restoreActivitySuppressed = S.restoreRuntime.restoreActivitySuppressed(session, nowMs);
      const suppressedInputEchoChunk = completeRestore._isPtyUserInputEchoActivitySuppressed(session, detectionData, {
        statusOnlyChunk,
        busyStatusChunk,
      });
      const { runtimeActivityChunk } = S.ptyRuntimeActivityDecision({
        activeChunk,
        statusOnlyChunk,
        busyStatusChunk,
        waitingForInput,
        suppressedUiRefreshChunk,
        suppressedInputEchoChunk,
        restoreActivitySuppressed,
      });
      if (busyStatusEvidenceChunk && !restoreActivitySuppressed && !suppressedInputEchoChunk) {
        completeRestore._markProviderBusyStatusEvidence(
          id,
          session,
          nowMs,
          suppressedUiRefreshChunk ? 'adopted-pty-ui-refresh' : 'adopted-pty'
        );
      }
      if (!restoreActivitySuppressed) {
        completeRestore._markCodexBackgroundTerminalEvidence(session, detectionData, nowMs);
        completeRestore._markCodexSpinnerEvidence(id, session, detectionData, nowMs);
      }
      S._recordPtyChunkStatus(session, detectionData, {
        now: nowMs, waitingForInput, suppressedUiRefreshChunk, suppressedInputEchoChunk, restoreActivitySuppressed,
      });
      if (runtimeActivityChunk) {
        session.lastActivity = nowMs;
        session.lastPtyActivity = nowMs;
        heartbeatToken._markHeartbeatDirty(session);
        if (session._activeTurnOpen) {
          markServer._markServerSessionTurnEvidence(session, nowMs, 'adopted-pty-activity', { ledger: false });
        }
      }
      outputBuf += terminalData;
      if (!outputFlushTimer) outputFlushTimer = setTimeout(flushOutput, S.terminalOutputFlushDelay(terminalData, session));
      S.queueEngine.feedOutput(id, detectionData);
      S.checkAutoApproval(id, session, detectionData);
      S.idleNotify.checkIdleNotify(id, session, detectionData);
    };

    // Mirror handleCreate's real
    // exit-path decision (server.js:49470-49596) instead of unconditionally destroying
    // + retiring on ANY exit. A crash (OOM, exit 1, ...) must convert the session into
    // a resumable deferred placeholder, exactly like every other hosted session's crash
    // path -- adoption's whole payoff is defeated if a LATER crash permanently deletes
    // the very tab it just saved. Trimmed of handleCreate's codex-detect/approval-
    // transition-snapshot/auto-restart-via---resume concerns, which never apply here
    // (adoption never ran a resume attempt, never spawned via --resume, and must not
    // start doing so on exit either).
    // Installed BEFORE `onCurrent` assigns `session._leadRouteTokenOwnership`, so the
    // capture comes from the VALIDATED adoption result, never from a post-install session read; the trusted
    // branch is this process's own spawn branch (both live in native-lead-server-wiring.js).
    const exitLeadOwner = require('../../lib/session-create/native-lead-server-wiring').captureExitLeadOwner(session);
    const leadRouteCleanup = require('../../lib/session-create/native-lead-server-wiring').createLeadRouteCleanupForSession({ session, sessionId: id, ownership: adoptedLeadRoute?.ownership || session._leadRouteTokenOwnership || null, hosted: () => getHeadless._useSessionHostProcessForPty() === true });
    const onPtyExit = async (exitEvent) => {
      const { exitCode, signal, exitSource } = exitEvent || {};
      S.sessionInputAuthority.observeProvider({ sessionId: id, status: 'exited' }); if (typeof S.ownerHold === 'object' && S.ownerHold) S.ownerHold.release(id, 'exit'); // An exit ends the hold -- the session is gone, so nothing is left queued for a session that will never take delivery again; appended to the existing statement so this file's split-plan ranges still pair
      if (session.agentRole === 'worker') ptyDataHandler('\n');
      if (outputFlushTimer) { clearTimeout(outputFlushTimer); flushOutput(); }
      if (sbTimer) { clearTimeout(sbTimer); flushScrollback(); }
      if (S.claimParkExit(session, { exitCode, signal })) return;
      // The create-path exit handler stamps a worker's terminal
      // row and arms its retirement here; the adopted path skipped it, so a worker that
      // survived a restart never got terminal_at/terminal_status and was never hidden. Same
      // spot in the sequence (before the shutdown early-return, before _destroySession). No
      // admission report here on purpose: a survivor retired at boot is not a worker ending
      // on its route (admission keys only off provider 429/quota endings, never on counts).
      if (session.agentRole === 'worker' && (session._workerToken || session._workerProxyHeld)) {
        S.delegateWorker.releaseWorkerCredential(session, S.oauthProxySupervisor);
      } else if (session.agentRole !== 'worker') {
        await require('../../lib/session-create/native-lead-lifetime').runLeadRouteLifetimeCleanup(leadRouteCleanup, exitEvent, { reason: 'adopted-pty-exit' });
        // Drop the exited lead from the pick table (inline require: may run before the module-level const).
        require('../../lib/session-create/subagent-pick-table').forget(session.id, exitLeadOwner)
          .catch(() => { /* expected: subagent-pick-table forget never rejects -- it reports its own failures */ });
      }
      // ONE exit writer -- `recordSessionExit`
      // stamps _exitCode/_exitSignal/_exitHostClosed AND _processExited/_exitSource, so a null-code
      // exit (a handed-off PTY) can never read as "still running" again. Reached through
      // delegateWorker, the same surface as releaseWorkerCredential/retireWorkerOnExit beside it.
      S.delegateWorker.recordSessionExit(session, { exitCode, signal, exitEvent });
      S.delegateWorker.retireWorkerOnExit(session);
      if (S._isShuttingDown) return;

      const exitPersistence = S.sessionExitPersistenceDecision({
        intentionalKill: !!session._intentionalKill,
        exitCode,
        signal, exitSource,
        isResumable: S.canResumeAgent(agentType), hostClosed: exitEvent?.hostClosed === true, agentType,
        resumeContext: S.resumeExitContext(session), deferOnAbnormalExit: S.sessionPolicy(session).deferOnAbnormalExit,
      });

      if (exitPersistence.action === 'defer') {
        // Keep the CTM identity and startup recipe as a deferred placeholder -- same
        // shape as handleCreate's defer branch (server.js:49493-49528), minus the
        // resume-block bookkeeping (an adopted session never attempted a resume, so
        // there is no resume failure to mark).
        await getHeadless._destroySession(id, 'process-teardown', { deleteSession: false, retireRuntime: false })
          .catch((error) => wsOutbound._reportWorkerIpc('destroy-after-cancel', error, id));
        session.pid = null;
        session.ptyProcess = null;
        session._restoreDeferred = true;
        session._restoreDeferredAt = Date.now();
        session._restoreStarting = false;
        session._lifecycleState = 'deferred';
        markServer._markServerSessionTurnClosed(session, Date.now(), 'session-exit'); // PROCESS_EXIT, never a dead wait
        session._exitPersistenceReason = exitPersistence.reason;
        session._restoreTask = {
          session_id: id,
          label: session.title || session.label,
          cmd: session.cmd,
          args: Array.isArray(session.args) ? session.args.slice() : [],
          cwd: session.cwd,
          model_id: session.model_id,
          model_provider: session.model_provider,
          created_at: session._ctmOriginalCreatedAt || session.createdAt,
          branch: session.branch,
          worktree_path: session.worktree_path,
        };
        S.queueEngine.onSessionExit(id);
        S.cleanAutoApprovalBuffer(id);
        waitState.cleanIdleNotify(id);
        try { S.statusHooks.unregisterSession(id); } catch { /* non-fatal */ }
        // Tell the attached tab this live defer happened, and, when the
        // exit is a dead-host declaration, record the evidence that answers "was the host actually
        // dead or only unreachable?". `exitEvent` is this handler's parameter.
        const deferSource = S.liveDeferSource(exitEvent);
        if (deferSource === 'host-death') {
          const ev = S.hostDeathEvidence(exitEvent);
          wsOutbound.recordSessionDiagnostic(id, 'host-death-deferred', ev);
          console.log(`[lifecycle] host-death id=${String(id).slice(0, 8)} agent=${agentType} reason=${ev.reason} retired=${ev.hostRetired} pidAlive=${ev.hostPidAliveAtDeclare} action=defer`);
        }
        cachedSnapshot._announceLiveDefer(session, id, deferSource);
        heartbeatToken.broadcastSessionList(true, { reason: 'session-live-defer' });
        // This defer came from a HOST DEATH (the manager's terminal path, lib/adopted-host-redial.js
        // _declareHostDead, emits hostClosed:true for every adapter of the dead host) -- so the loss
        // must not be silent. Group the exits per hostId, then ONE line + ONE frame + a drain through
        // the boot restore selector. The host id is the adapter's routing id; sessions sharing it are
        // one event. Never the attached-path crash auto-restart (×N relaunch storm).
        if (exitEvent && exitEvent.hostClosed === true) {
          const hostId = String((adapter && adapter._hostId) || '');
          S._hostDeathDrain.noteExit({
            hostId,
            sessionId: id,
            reason: exitEvent.reason,
            spawnerPid: createHost._hostDeathSpawnerPid(hostId),
          });
        }
        return;
      }

      // Normal/clean exit -- mirrors handleCreate's completeNormalExit (server.js:
      // 49532-49564): tell attached clients, emit session:exited, retire the startup
      // task (only on a genuinely intentional close), then tear down.
      markServer._markServerSessionTurnClosed(session, Date.now(), 'session-exit');
      const exitPayload = JSON.stringify({ type: 'exit', id, exitCode, signal, resumeAttempt: false, ...(session._userCloseAccepted ? { intentional: true } : {}) });
      // This mirrors handleCreate's completeNormalExit, so it carries the same recipient set --
      // `clients` (the frame-fanout set) UNION the sockets that viewed this session and left the view
      // (lib/ws/lifecycle.js `_retainExitVerdictRecipient`). Addressed to `clients` alone, a session that
      // exits while its tab is not the active view tells nobody, and the client then disposes the row
      // instead of showing `Exited`.
      const exitRecipients = new Set([
        ...(Array.isArray(session.clients) ? session.clients : []),
        ...(Array.isArray(session._exitVerdictClients) ? session._exitVerdictClients : []),
      ]);
      for (const client of exitRecipients) {
        if (client.readyState === 1) wsOutbound._wsSend(client, exitPayload);
      }
      S.sessionEvents.emit('session:exited', { id, exitCode, signal, intentional: !!session._intentionalKill });
      if (session._intentionalKill) {
        await getHeadless._retireStartupTaskBeforeExitAck(id, 'session-exit').catch(() => {});
      } else {
        getHeadless._retireStartupTaskOnDbOwner(id, 'adopted-session-exit', { exitingSession: session }).catch(() => {});
      }
      // Fence the teardown on the session object this exit captured; a same-id
      // successor (a resume/adopt that landed inside the exit window) owns the id now and must not be
      // torn down or cleaned up by its predecessor. Object identity is the token (read through the
      // predicate that reads `sessions` the same way `_destroySession` does).
      const superseded = !getHeadless._sessionStillNamedBy(id, session);
      await getHeadless._destroySession(id, 'process-teardown', { ...(S.isWorkerSessionObj(session) ? { deleteSession: false } : {}), expectSession: session })
        .catch((error) => wsOutbound._reportWorkerIpc('destroy-after-cancel', error, id));
      if (superseded) return;
      S.agentSessionKernel.forgetSession(id);
      S.sessionDiagnostics.clear(id);
      getHeadless._clearScrollbackOnDbOwner(id).catch(() => {});
      S.queueEngine.onSessionExit(id);
      S.cleanAutoApprovalBuffer(id);
      waitState.cleanIdleNotify(id);
      try { S.statusHooks.unregisterSession(id); } catch { /* non-fatal */ }
      heartbeatToken.broadcastSessionList(true, { reason: 'session-exit' });
    };

    const adoptionFinalized = await routeLaunch.finalizeHostedAdoption({ sessionId: id, session,
      getCurrentSession: S.getSession,
      removeCapturedSession: (sessionId, expectedSession) => {
        if (S.getSession(sessionId) !== expectedSession) return false;
        return S.sessions.delete(sessionId);
      },
      startupReservation: reservation, isCurrentOwner: actualOwnerIsCurrent,
      ownership: adoptedLeadRoute?.ownership || null,
      // The native claim travels as an OPAQUE capture; finalizeHostedAdoption attaches it inside
      // its own current-owner boundary (before `onCurrent` attaches the reservation) or drops it whole.
      lifetimeClaim: adoptedLeadRoute?.lifetimeClaim || null,
      onCurrent: () => {
        // `adoptLeadRouteForSession` returned NULL here — but a null result is only "this session
        // never had a route" when its durable `session_lead_token` row is ABSENT. The row existed and the
        // proxy refused its token (the tombstone a crashed restart chain leaves behind), and the
        // out-parameter on `leadAdopt.recipe` is what tells the two apart: it fires only after the row read.
        // Flag the session (the relaunch sweep reads `_leadRouteAdoptFailed`) and record ONE
        // diagnostic. The host adoption itself still succeeds — the terminal stays live, nothing is parked,
        // killed or relaunched here — and this runs only on the validated current-owner boundary, so
        // a session CTM did not keep is never flagged.
        const leadRouteAdoptFailed = leadRouteAdoptFailure.markAdoptFailed({
          session, sessionId: id, adopted: adoptedLeadRoute, recorder: leadAdopt.recorder,
          recordDiagnostic: wsOutbound.recordSessionDiagnostic,
        });
        session.lead_route = adoptedLeadRoute?.route_id
          ? { route_id: adoptedLeadRoute.route_id, model: adoptedLeadRoute.model } : null;
        session._leadRouteTokenOwnership = adoptedLeadRoute?.ownership || null;
        session.subagent_pick = require('../../lib/session-create/subagent-pick-table').adoptPersistedLaunch(id, {
          mirror: S.dbModule.delegatePrefMirror, recordDiagnostic: wsOutbound.recordSessionDiagnostic,
          ownerContext: actualRecipe ? {
            processGeneration: actualRecipe.processGeneration, harness: actualRecipe.harness,
            providerThreadId: actualRecipe.providerThreadId || null,
          } : null,
          isCurrentOwner: actualOwnerIsCurrent,
        }).projection;
        // Resize only inside the captured-host finalization boundary; an id-only lookup after
        // an adoption await could otherwise resize a replacement TUI for this session id.
        if (restoreSnapshotGrid && (adapter.cols !== restoreSnapshotGrid.cols || adapter.rows !== restoreSnapshotGrid.rows)) {
          try {
            adapter.resize(restoreSnapshotGrid.cols, restoreSnapshotGrid.rows);
            session._ptyCols = restoreSnapshotGrid.cols;
            session._ptyRows = restoreSnapshotGrid.rows;
            wsOutbound.recordSessionDiagnostic(id, 'pty-resize-applied', S.buildPtyResizeAppliedDetail({ site: 'restore-task-adopt', cols: restoreSnapshotGrid.cols, rows: restoreSnapshotGrid.rows })); // whole-surface geometry convergence
          } catch (error) { S.errorSink.report('boot-adopt:resize', error, { sessionId: id }); }
        }
        // Attach and wire synchronously inside the final owner check. Everything that announces
        // readiness is sequenced after successful attachment to this still-current captured host.
        reservation.attach({ onData: ptyDataHandler, onExit: onPtyExit });
        session._ptyLifecycleAttached = true;
        terminalTail.setupQueueForSession(id);
        S._codingSessionModelRuntime.registerAdoptedOwner(session, { adapter, isCurrentOwner: actualOwnerIsCurrent }); S._statusBindings.observeAdoptedTerminal(session);
        S._announceRestoredSessionLive(session, 'adopted');
        require('../../lib/session-create/subagent-pick-table').refreshLive()
          .catch(() => { /* expected: subagent-pick-table refreshLive never rejects -- it reports its own failures */ });
        S.sessionInputAuthority.observeProvider({ sessionId: id, status: 'ready' });
        S.statusHooks.registerSession(id, {
          providerId: session._providerId,
          cwd: session.cwd,
          branch: session.branch,
          tabTitle: session.title || session.label,
        });
        const reattachMs = Date.now() - startedAt;
        wsOutbound.recordSessionDiagnostic(id, 'host-adopted', { reattachMs, hostId: record.hostId });
        // This mirror survived the restart untouched, so drop the stale normal-buffer
        // residue a full-screen Claude carries (fire-and-forget; never blocks adoption).
        scrubMirrorNormalResidue(session, id);
        // A flagged session says so on the resume line (unflagged ones keep it byte-identical).
        console.log(leadRouteAdoptFailure.resumeLine({ sessionId: id, reattachMs, failure: leadRouteAdoptFailed }));
        S._recordHostAdoptionOutcome('adopted', reattachMs);
      } });
    if (!adoptionFinalized) return;
    return session;
  } catch (error) {
    S.errorSink.report('boot-adopt:adopt', error, { sessionId: id });
    wsOutbound.recordSessionDiagnostic(id, 'host-adopt-failed', { reason: String(error?.message || error).slice(0, 200) });
    // See the dial-failure catch above -- outcome recording moves to the
    // restore loop's call site.
    // All session deletion must synchronously begin atomic activation cancellation
    // (tests/terminal-activation-atomic-server-wiring.test.js) — deleting the map
    // entry directly here would leak any activation record a fast client minted
    // against the half-adopted session before this catch ran.
    await require('../../lib/session-create/lead-route-launch').runCleanupForCapturedHostedSession({
      sessionId: id, session: capturedAdoptionSession, adapter: capturedAdoptionAdapter,
      getCurrentSession: S.getSession, sessionHostManager: S.sessionHostManager,
      cleanup: () => getHeadless._destroySession(id, 'host-adopt-failed')
        .catch((cleanupError) => wsOutbound._reportWorkerIpc('destroy-after-adopt-failure', cleanupError, id)),
    });
    return null;
  } finally {
    _releaseAdoptSlot();
  }
}

// An adopted same-build host keeps its mirrors alive, so a full-screen Claude's stale normal-buffer residue (old
// copies of its picture, the `⏵⏵ auto mode on` line, blank padding) survives every CTM restart. Ask that
// session's mirror -- over the SAME channel `serialize` uses (server/parts/08-get-headless.js) -- to drop
// it in place, then record the outcome. Fire-and-forget with a 10 s timeout: adoption must never block on,
// or fail from, the scrub.
function scrubMirrorNormalResidue(session, sessionId) {
  const agentType = session.agentType || S.detectAgentType(session.cmd || '');
  if (agentType !== 'claude') return; // only a full-screen Claude keeps an alternate screen to scrub under
  const worker = S.headlessWorker;
  if (!worker || typeof worker.postMessage !== 'function') return;
  const requestId = `scrub-normal-${String(sessionId).slice(0, 8)}-${Date.now().toString(36)}`;
  let done = false;
  let timer = null;
  const onMsg = (resp) => {
    if (!resp || resp.type !== 'scrub-normal-under-alt-result' || resp.requestId !== requestId) return;
    finish({ scrubbed: !!resp.scrubbed, reason: resp.reason || null, normalPrefixBytesDropped: Number(resp.normalPrefixBytesDropped) || 0 });
  };
  const finish = (detail) => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    try { worker.off('message', onMsg); } catch { /* expected: the transport may already be torn down during shutdown */ }
    wsOutbound.recordSessionDiagnostic(sessionId, 'mirror-normal-residue-scrubbed', detail);
    // The mirror's picture changed under the cached snapshot: re-serialize on the next bootstrap.
    if (detail.scrubbed) session._cachedSnapshotDirty = true;
  };
  timer = setTimeout(() => finish({ scrubbed: false, reason: 'timeout', normalPrefixBytesDropped: 0 }), 10000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  worker.on('message', onMsg);
  try {
    worker.postMessage({ type: 'scrub-normal-under-alt', sessionId, requestId });
  } catch (error) {
    finish({ scrubbed: false, reason: `post-failed:${String(error?.message || error).slice(0, 80)}`, normalPrefixBytesDropped: 0 });
  }
}
exports._restoreTaskPriorityIds = _restoreTaskPriorityIds;
exports._orderStartupTasksForRestore = _orderStartupTasksForRestore;
exports._restoreSpawnGapMs = _restoreSpawnGapMs;
exports._startupTaskRestoreCwd = _startupTaskRestoreCwd;
exports._createDeferredRestoreSession = _createDeferredRestoreSession;
exports._acquireAdoptSlot = _acquireAdoptSlot;
exports._releaseAdoptSlot = _releaseAdoptSlot;
exports._seedCodexBindingFromRestoreChoice = _seedCodexBindingFromRestoreChoice;
exports._adoptStartupTaskSession = _adoptStartupTaskSession;
